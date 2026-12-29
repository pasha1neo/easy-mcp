#!/usr/bin/env python3
"""
Easy MCP - Antigravity CLI (agy) helper.

Called by agy.js as:  python3 agy_helper.py <command>   (JSON params on stdin)
Prints one JSON object to stdout: {"ok": true, "result": ...} or {"ok": false, "error": "..."}.

Design (verified against agy 1.6.5 with a remote-control daemon):
  * Reads come from the CLI conversation DB (read-only) and from `agy acp`
    `session/load`, which replays a conversation's messages.
  * Work is started through the shared remote-control server: an interactive
    `agy --server ... -i "<message>"` client runs in a pseudo-terminal only
    until the daemon picks the turn up, then detaches. The turn keeps running
    in the daemon and is visible on antigravity.google.com.
  * Nothing here talks to the daemon's private loopback API.
"""
import fcntl
import glob
import json
import os
import pty
import re
import select
import shutil
import signal
import sqlite3
import struct
import subprocess
import sys
import termios
import time

HOME = os.path.expanduser("~")
CLI_DIR = os.path.join(HOME, ".gemini", "antigravity-cli")
DB_PATH = os.path.join(CLI_DIR, "conversation_summaries.db")


def agy_bin():
    env = os.environ.get("AGY_BIN")
    if env:
        return env
    found = shutil.which("agy")
    if found:
        return found
    return os.path.join(HOME, ".local", "bin", "agy")


def agy_env():
    env = dict(os.environ)
    uid = os.getuid()
    env.setdefault("XDG_RUNTIME_DIR", "/run/user/%d" % uid)
    env.setdefault("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/%d/bus" % uid)
    env["TERM"] = env.get("TERM") or "xterm-256color"
    if env["TERM"] == "dumb":
        env["TERM"] = "xterm-256color"
    return env


# ---------------------------------------------------------------------------
# DB helpers (read-only)
# ---------------------------------------------------------------------------

def db_query(sql, args=()):
    if not os.path.exists(DB_PATH):
        raise RuntimeError("Conversation DB not found: %s (is Antigravity CLI installed and used?)" % DB_PATH)
    con = sqlite3.connect("file:%s?mode=ro" % DB_PATH, uri=True, timeout=5)
    con.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in con.execute(sql, args).fetchall()]
    finally:
        con.close()


def uri_to_path(uri):
    if uri.startswith("file://"):
        return uri[len("file://"):]
    return uri


def parse_workspaces(raw):
    try:
        return [uri_to_path(u) for u in json.loads(raw or "[]")]
    except Exception:
        return []


def short_status(row):
    st = (row.get("status") or "").replace("CASCADE_RUN_STATUS_", "").lower()
    if row.get("has_waiting_steps"):
        return "waiting"
    if st == "running" or row.get("not_fully_idle"):
        return "running"
    return st or "unknown"


def list_projects():
    rows = db_query(
        "SELECT project_id, workspace_uris, COUNT(*) AS chats, MAX(last_modified_time) AS last "
        "FROM conversation_summaries WHERE IFNULL(non_top_level,0)=0 "
        "GROUP BY project_id, workspace_uris ORDER BY last DESC"
    )
    out = []
    for r in rows:
        ws = parse_workspaces(r["workspace_uris"])
        out.append({
            "project_id": r["project_id"],
            "name": os.path.basename(ws[0].rstrip("/")) if ws else r["project_id"],
            "workspaces": ws,
            "chats": r["chats"],
            "last_activity": (r["last"] or "")[:19],
        })
    return out


def resolve_project(query):
    """Accept a project id, folder name or folder path. Return the project dict."""
    if not query:
        raise RuntimeError("project is required (id, folder name or path); call agy_projects first")
    q = str(query).strip().rstrip("/")
    projects = list_projects()
    exact = [p for p in projects if p["project_id"] == q]
    if exact:
        return exact[0]
    by_path = [p for p in projects if any(w.rstrip("/") == q for w in p["workspaces"])]
    if by_path:
        return by_path[0]
    by_name = [p for p in projects if p["name"].lower() == q.lower()]
    if len(by_name) == 1:
        return by_name[0]
    if len(by_name) > 1:
        raise RuntimeError("Ambiguous project %r: %s" % (q, ", ".join(p["project_id"] for p in by_name)))
    if os.path.isabs(q) and os.path.isdir(q):
        # Folder with no conversations yet: agy will create/attach the project by folder.
        return {"project_id": None, "name": os.path.basename(q), "workspaces": [q], "chats": 0}
    raise RuntimeError("Unknown project %r. Known: %s" % (q, ", ".join("%s (%s)" % (p["name"], p["project_id"]) for p in projects)))


def get_conversation(cid):
    rows = db_query(
        "SELECT conversation_id, title, status, step_count, project_id, workspace_uris, last_modified_time, "
        "has_waiting_steps, not_fully_idle, preview FROM conversation_summaries WHERE conversation_id=?",
        (cid,),
    )
    if not rows:
        raise RuntimeError("Unknown session id: %s" % cid)
    return rows[0]


def session_view(r, with_preview=False):
    ws = parse_workspaces(r.get("workspace_uris"))
    v = {
        "id": r["conversation_id"],
        "title": r.get("title") or "",
        "status": short_status(r),
        "steps": r.get("step_count"),
        "project_id": r.get("project_id"),
        "folder": ws[0] if ws else "",
        "updated": (r.get("last_modified_time") or "")[:19],
    }
    if with_preview:
        v["preview"] = (r.get("preview") or "")[:300]
    return v


# ---------------------------------------------------------------------------
# Commands: read
# ---------------------------------------------------------------------------

def cmd_projects(p):
    return list_projects()


def cmd_sessions(p):
    where = ["IFNULL(non_top_level,0)=0", "IFNULL(killed,0)=0"]
    args = []
    if p.get("project"):
        proj = resolve_project(p["project"])
        if proj["project_id"]:
            where.append("project_id=?")
            args.append(proj["project_id"])
    if p.get("search"):
        where.append("(title LIKE ? OR preview LIKE ?)")
        s = "%" + str(p["search"]) + "%"
        args += [s, s]
    limit = max(1, min(int(p.get("limit") or 20), 100))
    rows = db_query(
        "SELECT conversation_id, title, status, step_count, project_id, workspace_uris, last_modified_time, "
        "has_waiting_steps, not_fully_idle, preview FROM conversation_summaries WHERE %s "
        "ORDER BY last_modified_time DESC LIMIT %d" % (" AND ".join(where), limit * 3),
        args,
    )
    out = [session_view(r) for r in rows]
    if p.get("status"):
        out = [s for s in out if s["status"] == p["status"]]
    return out[:limit]


def acp_load_messages(cid, cwd):
    """Replay a conversation through `agy acp` session/load and return [(role, text)]."""
    proc = subprocess.Popen(
        [agy_bin(), "acp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        cwd=cwd if cwd and os.path.isdir(cwd) else HOME, env=agy_env(),
    )

    def send(i, method, params):
        proc.stdin.write((json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params}) + "\n").encode())
        proc.stdin.flush()

    def until(i, timeout):
        end = time.time() + timeout
        notes = []
        while time.time() < end:
            r, _, _ = select.select([proc.stdout], [], [], 0.5)
            if not r:
                continue
            line = proc.stdout.readline()
            if not line:
                break
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if m.get("id") == i and "method" not in m:
                return m, notes
            notes.append(m)
        return None, notes

    try:
        send(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}})
        r, _ = until(1, 30)
        if not r or "error" in r:
            raise RuntimeError("agy acp initialize failed: %s" % (r or "timeout"))
        send(2, "session/load", {"sessionId": cid, "cwd": cwd or HOME, "mcpServers": []})
        r, notes = until(2, 60)
        if not r or "error" in r:
            raise RuntimeError("agy acp session/load failed: %s" % (r.get("error") if r else "timeout"))
    finally:
        try:
            proc.terminate()
            proc.wait(5)
        except Exception:
            proc.kill()

    msgs = []
    for n in notes:
        u = (n.get("params") or {}).get("update") or {}
        kind = u.get("sessionUpdate")
        c = u.get("content")
        if kind not in ("user_message_chunk", "agent_message_chunk"):
            continue
        if not (isinstance(c, dict) and c.get("type") == "text"):
            continue
        role = "user" if kind == "user_message_chunk" else "agent"
        if msgs and msgs[-1][0] == role:
            msgs[-1][1] += c["text"]
        else:
            msgs.append([role, c["text"]])
    return msgs


def cmd_read(p):
    cid = p.get("session_id")
    if not cid:
        raise RuntimeError("session_id is required")
    row = get_conversation(cid)
    ws = parse_workspaces(row.get("workspace_uris"))
    msgs = acp_load_messages(cid, ws[0] if ws else HOME)
    last = max(1, min(int(p.get("last") or 1), 50))
    include_user = bool(p.get("include_user"))
    max_chars = max(500, min(int(p.get("max_chars") or 12000), 100000))
    picked = msgs if include_user else [m for m in msgs if m[0] == "agent"]
    picked = picked[-last:] if not include_user else picked[-(last * 2):]
    text_parts = []
    budget = max_chars
    for role, text in reversed(picked):
        chunk = "### %s\n%s" % (role, text.strip())
        if len(chunk) > budget:
            chunk = chunk[:budget] + "\n...[truncated]"
        text_parts.append(chunk)
        budget -= len(chunk)
        if budget <= 0:
            break
    return {
        "session": session_view(row),
        "total_messages": len(msgs),
        "messages": "\n\n".join(reversed(text_parts)) or "(no messages)",
    }


def parse_frontmatter(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            head = f.read(4000)
    except OSError:
        return None
    m = re.match(r"^---\s*\n(.*?)\n---", head, re.S)
    if not m:
        return None
    meta = {}
    key = None
    for line in m.group(1).splitlines():
        km = re.match(r"^([A-Za-z_-]+):\s*(.*)$", line)
        if km:
            key = km.group(1)
            val = km.group(2).strip()
            meta[key] = "" if val in (">-", ">", "|", "|-") else val.strip("'\"")
        elif key and line.startswith((" ", "\t")):
            meta[key] = (meta[key] + " " + line.strip()).strip()
    return meta


def cmd_skills(p):
    roots = [
        ("user", os.path.join(HOME, ".gemini", "config", "skills", "*", "SKILL.md")),
        ("plugin", os.path.join(HOME, ".gemini", "config", "plugins", "*", "skills", "*", "SKILL.md")),
        ("builtin", os.path.join(CLI_DIR, "builtin", "skills", "*", "SKILL.md")),
        ("user", os.path.join(HOME, ".agents", "skills", "*", "SKILL.md")),
    ]
    if p.get("project"):
        proj = resolve_project(p["project"])
        for w in proj["workspaces"]:
            roots.append(("project", os.path.join(w, ".agents", "skills", "*", "SKILL.md")))
    seen = {}
    for scope, pattern in roots:
        for path in sorted(glob.glob(pattern)):
            meta = parse_frontmatter(path) or {}
            name = meta.get("name") or os.path.basename(os.path.dirname(path))
            if name in seen:
                continue
            seen[name] = {"command": "/" + name, "scope": scope, "description": (meta.get("description") or "")[:240]}
    return {
        "usage": "Start the message with the command, e.g. \"/plan add login page\". Built-in CLI commands like /plan, /goal and /browser also work.",
        "skills": list(seen.values()),
    }


def cmd_status(p):
    bin_ = agy_bin()
    env = agy_env()

    def run(args):
        try:
            r = subprocess.run([bin_] + args, capture_output=True, text=True, timeout=20, env=env)
            return (r.stdout + r.stderr).strip()
        except Exception as e:  # noqa: BLE001
            return "error: %s" % e

    return {
        "agy": bin_,
        "version": run(["--version"]),
        "server": run(["server", "status"]),
        "remote_control": run(["remote-control", "status"]),
        "account": run(["login", "--status"]),
    }


# ---------------------------------------------------------------------------
# Commands: write (through the shared remote-control server)
# ---------------------------------------------------------------------------

def run_tui_until(argv, cwd, stop_when, timeout):
    """Run an interactive agy client in a PTY until stop_when() returns a value, then detach."""
    pid, fd = pty.fork()
    if pid == 0:  # child
        try:
            os.chdir(cwd)
        except OSError:
            os.chdir(HOME)
        os.execve(argv[0], argv, agy_env())
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 35, 120, 0, 0))
    start = time.time()
    tail = b""
    result = None
    exited = False
    try:
        while time.time() - start < timeout:
            r, _, _ = select.select([fd], [], [], 0.5)
            if r:
                try:
                    data = os.read(fd, 65536)
                except OSError:
                    exited = True
                    data = b""
                if not data:
                    exited = True
                tail = (tail + data)[-4000:]
            result = stop_when()
            if result or exited:
                break
    finally:
        # Closing the client only detaches it: the turn keeps running in the daemon.
        for sig in (signal.SIGHUP, signal.SIGKILL):
            try:
                os.kill(pid, sig)
            except OSError:
                pass
            time.sleep(0.3)
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass
        try:
            os.close(fd)
        except OSError:
            pass
    return result, tail


def clean_tui(raw):
    text = raw.decode("utf-8", errors="ignore")
    text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[@-Z\\-_]", "", text)
    lines = [l.rstrip() for l in text.splitlines() if l.strip()]
    return "\n".join(lines[-15:])


def common_flags(p):
    flags = []
    effort = p.get("effort")
    if effort:
        if effort not in ("low", "medium", "high", "xhigh", "max"):
            raise RuntimeError("effort must be one of low, medium, high, xhigh, max")
        flags += ["--effort", effort]
    model = p.get("model")
    if model:
        if not re.match(r"^[\w .()\-]+$", model):
            raise RuntimeError("invalid model name")
        flags += ["--model", model]
    mode = p.get("mode")
    if mode:
        if mode not in ("accept-edits", "plan", "auto"):
            raise RuntimeError("mode must be one of accept-edits, plan, auto")
        flags += ["--mode", mode]
    return flags


def check_message(p):
    msg = p.get("message")
    if not msg or not str(msg).strip():
        raise RuntimeError("message is required")
    msg = str(msg)
    if len(msg) > 20000:
        raise RuntimeError("message is too long (max 20000 chars)")
    return msg


def cmd_new_session(p):
    msg = check_message(p)
    proj = resolve_project(p.get("project"))
    cwd = proj["workspaces"][0] if proj["workspaces"] else HOME
    argv = [agy_bin(), "--server"]
    if proj["project_id"]:
        argv += ["--project", proj["project_id"]]
    argv += common_flags(p) + ["-i", msg]
    known = {r["conversation_id"] for r in db_query("SELECT conversation_id FROM conversation_summaries")}

    def found():
        rows = db_query(
            "SELECT conversation_id, project_id FROM conversation_summaries "
            "ORDER BY last_modified_time DESC LIMIT 20"
        )
        for r in rows:
            if r["conversation_id"] not in known and (not proj["project_id"] or r["project_id"] == proj["project_id"]):
                return r["conversation_id"]
        return None

    cid, tail = run_tui_until(argv, cwd, found, float(p.get("start_timeout") or 60))
    if not cid:
        raise RuntimeError("The session did not start within the timeout. Is the remote-control daemon running? TUI said:\n" + clean_tui(tail))
    return {"session_id": cid, "project": proj["name"], "project_id": proj["project_id"], "started": True}


def cmd_send(p):
    msg = check_message(p)
    cid = p.get("session_id")
    if not cid:
        raise RuntimeError("session_id is required")
    row = get_conversation(cid)
    if short_status(row) == "running":
        raise RuntimeError("Session is still running; call agy_wait first, then send.")
    ws = parse_workspaces(row.get("workspace_uris"))
    steps0 = row.get("step_count") or 0
    argv = [agy_bin(), "--server", "--conversation", cid] + common_flags(p) + ["-i", msg]

    def grew():
        r = get_conversation(cid)
        return r if (r.get("step_count") or 0) > steps0 or short_status(r) == "running" else None

    r, tail = run_tui_until(argv, ws[0] if ws else HOME, grew, float(p.get("start_timeout") or 60))
    if not r:
        raise RuntimeError("The message was not picked up within the timeout. TUI said:\n" + clean_tui(tail))
    return {"session_id": cid, "sent": True}


def cmd_wait(p):
    cid = p.get("session_id")
    if not cid:
        raise RuntimeError("session_id is required")
    timeout = max(1, min(float(p.get("timeout_s") or 60), 600))
    start = time.time()
    settled = 0
    row = get_conversation(cid)
    while time.time() - start < timeout:
        row = get_conversation(cid)
        st = short_status(row)
        if st == "waiting":
            break
        settled = settled + 1 if st != "running" else 0
        if settled >= 2:
            break
        time.sleep(2)
    view = session_view(row, with_preview=True)
    view["done"] = view["status"] not in ("running",)
    view["waited_s"] = round(time.time() - start, 1)
    if view["status"] == "waiting":
        view["hint"] = "The agent is waiting for approval or an answer. Answer it with agy_send or on antigravity.google.com."
    elif not view["done"]:
        view["hint"] = "Still running. Call agy_wait again."
    return view


COMMANDS = {
    "status": cmd_status,
    "projects": cmd_projects,
    "sessions": cmd_sessions,
    "read": cmd_read,
    "skills": cmd_skills,
    "new_session": cmd_new_session,
    "send": cmd_send,
    "wait": cmd_wait,
}


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        print(json.dumps({"ok": False, "error": "usage: agy_helper.py <%s>" % "|".join(COMMANDS)}))
        return 2
    try:
        if len(sys.argv) >= 4 and sys.argv[2] == "--params-b64":
            import base64
            raw = base64.b64decode(sys.argv[3]).decode("utf-8")
        else:
            raw = sys.stdin.read() if not sys.stdin.isatty() else ""
        params = json.loads(raw) if raw.strip() else {}
        result = COMMANDS[sys.argv[1]](params)
        print(json.dumps({"ok": True, "result": result}, ensure_ascii=False))
        return 0
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    sys.exit(main())
