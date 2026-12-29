'use strict';

/*
 * Antigravity CLI (agy) tools for Easy MCP — pure JS, zero dependencies.
 *
 * Works locally on Linux/WSL (Bun or Node 22+) or against a remote host over
 * SSH when --agy-ssh / EASY_MCP_AGY_SSH is set.
 *
 * How it talks to agy:
 *   - Reads (projects, sessions, wait): read-only SQLite query against
 *     ~/.gemini/antigravity-cli/conversation_summaries.db (bun:sqlite or node:sqlite).
 *   - Transcripts (agy_read): JSON-RPC `session/load` over `agy acp` stdio.
 *   - Starts/sends (agy_new_session, agy_send): `agy --server ... -i` inside
 *     `script -qefc ... /dev/null` (standard Linux/WSL PTY), detached once the
 *     shared remote-control daemon picks up the turn.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function defaultAgyBin(cfg) {
  return cfg.agyBin || process.env.AGY_BIN || '/root/.local/bin/agy';
}

function defaultBunBin(cfg) {
  return cfg.bunBin || process.env.BUN_BIN || '/root/.bun/bin/bun';
}

function localEnv() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return {
    ...process.env,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${uid}/bus`,
    TERM: (!process.env.TERM || process.env.TERM === 'dumb') ? 'xterm-256color' : process.env.TERM
  };
}

function remoteEnvPrefix() {
  return 'UID_N=$(id -u); export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_N}" DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$UID_N/bus}" TERM=xterm-256color; ';
}

function runShell(remoteScript, cfg, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let child;
    if (cfg.sshHost) {
      child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', cfg.sshHost, remoteEnvPrefix() + remoteScript], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } else {
      child = spawn('bash', ['-lc', remoteScript], {
        env: localEnv(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    }
    let out = '';
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      reject(new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { if (err.length < 16384) err += d.toString('utf8'); });
    child.on('error', e => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

// ---------------------------------------------------------------------------
// Read-only SQLite access (bun:sqlite or node:sqlite, local or over SSH)
// ---------------------------------------------------------------------------

function openLocalDb(dbPath) {
  try {
    const { Database } = require('bun:sqlite');
    const db = new Database(dbPath, { readonly: true });
    return {
      all: (sql, params) => db.query(sql).all(...params),
      close: () => db.close()
    };
  } catch {}
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    return {
      all: (sql, params) => db.prepare(sql).all(...params),
      close: () => db.close()
    };
  } catch {}
  throw new Error('No built-in SQLite driver found (use Bun or Node 22.5+)');
}

async function dbQuery(sql, params = [], cfg = {}) {
  if (!cfg.sshHost) {
    const dbPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');
    if (!fs.existsSync(dbPath)) throw new Error(`Conversation DB not found: ${dbPath}`);
    const db = openLocalDb(dbPath);
    try { return db.all(sql, params); } finally { db.close(); }
  }
  const payload = Buffer.from(JSON.stringify({ sql, params }), 'utf8').toString('base64');
  const js = [
    `const { sql, params } = JSON.parse(Buffer.from(${JSON.stringify(payload)}, 'base64').toString('utf8'));`,
    `const dbPath = process.env.HOME + '/.gemini/antigravity-cli/conversation_summaries.db';`,
    `let rows;`,
    `try { const { Database } = require('bun:sqlite'); const db = new Database(dbPath, { readonly: true }); rows = db.query(sql).all(...params); db.close(); }`,
    `catch { const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(dbPath, { readOnly: true }); rows = db.prepare(sql).all(...params); db.close(); }`,
    `console.log(JSON.stringify(rows));`
  ].join(' ');
  const bun = defaultBunBin(cfg);
  const cmd = `( [ -x ${shQuote(bun)} ] && ${shQuote(bun)} -e ${shQuote(js)} ) || ( command -v bun >/dev/null && bun -e ${shQuote(js)} ) || node -e ${shQuote(js)}`;
  const r = await runShell(cmd, cfg, 20000);
  if (r.code !== 0) throw new Error((r.err || r.out || `DB query failed (exit ${r.code})`).trim());
  const lines = r.out.trim().split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1] || '[]');
}

function uriToPath(uri) {
  return String(uri || '').startsWith('file://') ? String(uri).slice(7) : String(uri || '');
}

function parseWorkspaces(raw) {
  try { return (JSON.parse(raw || '[]') || []).map(uriToPath); } catch { return []; }
}

function shortStatus(row) {
  const st = String(row.status || '').replace('CASCADE_RUN_STATUS_', '').toLowerCase();
  if (row.has_waiting_steps) return 'waiting';
  if (st === 'running' || row.not_fully_idle) return 'running';
  return st || 'unknown';
}

function sessionView(r, withPreview = false) {
  const ws = parseWorkspaces(r.workspace_uris);
  const v = {
    id: r.conversation_id,
    title: r.title || '',
    status: shortStatus(r),
    steps: r.step_count,
    project_id: r.project_id,
    folder: ws[0] || '',
    updated: String(r.last_modified_time || '').slice(0, 19)
  };
  if (withPreview) v.preview = String(r.preview || '').slice(0, 300);
  return v;
}

async function listProjects(cfg) {
  const rows = await dbQuery(
    'SELECT project_id, workspace_uris, COUNT(*) AS chats, MAX(last_modified_time) AS last ' +
    'FROM conversation_summaries WHERE IFNULL(non_top_level,0)=0 ' +
    'GROUP BY project_id, workspace_uris ORDER BY last DESC',
    [], cfg
  );
  return rows.map(r => {
    const ws = parseWorkspaces(r.workspace_uris);
    return {
      project_id: r.project_id,
      name: ws[0] ? path.posix.basename(ws[0].replace(/\/+$/, '')) : r.project_id,
      workspaces: ws,
      chats: r.chats,
      last_activity: String(r.last || '').slice(0, 19)
    };
  });
}

async function resolveProject(query, cfg) {
  if (!query) throw new Error('project is required (id, folder name or path); call agy_projects first');
  const q = String(query).trim().replace(/\/+$/, '');
  const projects = await listProjects(cfg);
  const exact = projects.find(p => p.project_id === q);
  if (exact) return exact;
  const byPath = projects.find(p => p.workspaces.some(w => w.replace(/\/+$/, '') === q));
  if (byPath) return byPath;
  const byName = projects.filter(p => p.name.toLowerCase() === q.toLowerCase());
  const realByName = byName.filter(p => p.project_id !== 'default-cli-project' && p.project_id !== 'outside-of-project');
  if (realByName.length === 1) return realByName[0];
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) throw new Error(`Ambiguous project "${q}": ${byName.map(p => p.project_id).join(', ')}`);
  if (q.startsWith('/')) return { project_id: null, name: path.posix.basename(q), workspaces: [q], chats: 0 };
  throw new Error(`Unknown project "${q}". Known: ${projects.map(p => `${p.name} (${p.project_id})`).join(', ')}`);
}

async function getConversation(cid, cfg) {
  const rows = await dbQuery(
    'SELECT conversation_id, title, status, step_count, project_id, workspace_uris, last_modified_time, ' +
    'has_waiting_steps, not_fully_idle, preview FROM conversation_summaries WHERE conversation_id=?',
    [cid], cfg
  );
  if (!rows.length) throw new Error(`Unknown session id: ${cid}`);
  return rows[0];
}

// ---------------------------------------------------------------------------
// ACP session/load for reading full conversation messages
// ---------------------------------------------------------------------------

function acpLoadMessages(cid, cwd, cfg) {
  return new Promise((resolve, reject) => {
    const agy = defaultAgyBin(cfg);
    let child;
    if (cfg.sshHost) {
      const remote = `${remoteEnvPrefix()}cd ${shQuote(cwd || '$HOME')} 2>/dev/null || cd "$HOME"; exec ${shQuote(agy)} acp`;
      child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', cfg.sshHost, remote], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore']
      });
    } else {
      child = spawn(agy, ['acp'], {
        cwd: (cwd && fs.existsSync(cwd)) ? cwd : os.homedir(),
        env: localEnv(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore']
      });
    }

    let buf = '';
    const notes = [];
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('agy acp session/load timed out')), 75000);
    const send = (obj) => { child.stdin.write(JSON.stringify(obj) + '\n'); };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1 && !msg.method) {
          if (msg.error) return finish(new Error(`agy acp initialize failed: ${JSON.stringify(msg.error)}`));
          send({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: cid, cwd: cwd || '/root', mcpServers: [] } });
        } else if (msg.id === 2 && !msg.method) {
          if (msg.error) return finish(new Error(`agy acp session/load failed: ${JSON.stringify(msg.error)}`));
          const msgs = [];
          for (const n of notes) {
            const u = (n.params && n.params.update) || {};
            const kind = u.sessionUpdate;
            const c = u.content;
            if (kind !== 'user_message_chunk' && kind !== 'agent_message_chunk') continue;
            if (!c || c.type !== 'text') continue;
            const role = kind === 'user_message_chunk' ? 'user' : 'agent';
            if (msgs.length && msgs[msgs.length - 1][0] === role) msgs[msgs.length - 1][1] += c.text;
            else msgs.push([role, c.text]);
          }
          return finish(null, msgs);
        } else {
          notes.push(msg);
        }
      }
    });
    child.on('error', e => finish(e));
    child.on('close', () => finish(new Error('agy acp exited before completing session/load')));

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
  });
}

// ---------------------------------------------------------------------------
// PTY runner via `script` (no Python, no native deps)
// ---------------------------------------------------------------------------

function cleanTui(raw) {
  const text = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[@-Z\\-_]/g, '');
  return text.split(/\r?\n/).map(l => l.trimEnd()).filter(Boolean).slice(-15).join('\n');
}

function commonFlags(args) {
  const flags = [];
  if (args.effort) {
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(args.effort)) throw new Error('effort must be low|medium|high|xhigh|max');
    flags.push('--effort', args.effort);
  }
  if (args.model) {
    if (!/^[\w .()\-]+$/.test(args.model)) throw new Error('invalid model name');
    flags.push('--model', args.model);
  }
  if (args.mode) {
    if (!['accept-edits', 'plan', 'auto'].includes(args.mode)) throw new Error('mode must be accept-edits|plan|auto');
    flags.push('--mode', args.mode);
  }
  return flags;
}

function checkMessage(args) {
  const msg = String(args.message || '');
  if (!msg.trim()) throw new Error('message is required');
  if (msg.length > 20000) throw new Error('message is too long (max 20000 chars)');
  return msg;
}

async function runTuiUntil(agyArgs, cwd, stopWhen, timeoutMs, cfg) {
  const agy = defaultAgyBin(cfg);
  const innerCmd = [agy, ...agyArgs].map(shQuote).join(' ');
  const wrapped = `cd ${shQuote(cwd || '$HOME')} 2>/dev/null || cd "$HOME"; script -qefc ${shQuote(`stty cols 120 rows 35 2>/dev/null; exec ${innerCmd}`)} /dev/null`;

  let child;
  if (cfg.sshHost) {
    child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', cfg.sshHost, remoteEnvPrefix() + wrapped], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } else {
    child = spawn('bash', ['-lc', wrapped], {
      env: localEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  }

  let tail = '';
  let exited = false;
  child.stdout.on('data', d => { tail = (tail + d.toString('utf8')).slice(-4000); });
  child.stderr.on('data', d => { tail = (tail + d.toString('utf8')).slice(-4000); });
  child.on('close', () => { exited = true; });

  const start = Date.now();
  let result = null;
  try {
    while (Date.now() - start < timeoutMs) {
      result = await stopWhen();
      if (result || exited) break;
      await new Promise(r => setTimeout(r, 1000));
    }
  } finally {
    // Closing the TUI client detaches it; the turn keeps running inside the daemon.
    try { child.kill('SIGHUP'); } catch {}
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 400);
  }
  return { result, tail };
}

// ---------------------------------------------------------------------------
// Skills discovery
// ---------------------------------------------------------------------------

function parseFrontmatter(text) {
  const m = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const meta = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const km = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (km) {
      key = km[1];
      const val = km[2].trim();
      meta[key] = ['>-', '>', '|', '|-'].includes(val) ? '' : val.replace(/^['"]|['"]$/g, '');
    } else if (key && /^[ \t]/.test(line)) {
      meta[key] = (meta[key] + ' ' + line.trim()).trim();
    }
  }
  return meta;
}

async function listSkills(projectArg, cfg) {
  let wsDirs = [];
  if (projectArg) {
    const proj = await resolveProject(projectArg, cfg);
    wsDirs = proj.workspaces || [];
  }
  const js = [
    `const fs = require('fs'), path = require('path');`,
    `const home = process.env.HOME;`,
    `const wsDirs = ${JSON.stringify(wsDirs)};`,
    `const bases = [`,
    `  ['user', path.join(home, '.gemini/config/skills')],`,
    `  ['user', path.join(home, '.agents/skills')],`,
    `  ['builtin', path.join(home, '.gemini/antigravity-cli/builtin/skills')],`,
    `  ...wsDirs.map(w => ['project', path.join(w, '.agents/skills')])`,
    `];`,
    `const seen = {};`,
    `for (const [scope, dir] of bases) {`,
    `  if (!fs.existsSync(dir)) continue;`,
    `  for (const entry of fs.readdirSync(dir)) {`,
    `    const f = path.join(dir, entry, 'SKILL.md');`,
    `    if (!fs.existsSync(f)) continue;`,
    `    const head = fs.readFileSync(f, 'utf8').slice(0, 4000);`,
    `    const m = head.match(/^---\\s*\\r?\\n([\\s\\S]*?)\\r?\\n---/);`,
    `    let name = entry, desc = '';`,
    `    if (m) {`,
    `      const nm = m[1].match(/^name:\\s*(.+)$/m); if (nm) name = nm[1].trim().replace(/^['"]|['"]$/g, '');`,
    `      const dm = m[1].match(/^description:\\s*(.+)$/m); if (dm) desc = dm[1].trim().replace(/^['"]|['"]$/g, '');`,
    `    }`,
    `    if (!seen[name]) seen[name] = { command: '/' + name, scope, description: desc.slice(0, 240) };`,
    `  }`,
    `}`,
    `console.log(JSON.stringify(Object.values(seen)));`
  ].join(' ');

  if (!cfg.sshHost) {
    const home = os.homedir();
    const bases = [
      ['user', path.join(home, '.gemini', 'config', 'skills')],
      ['user', path.join(home, '.agents', 'skills')],
      ['builtin', path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills')],
      ...wsDirs.map(w => ['project', path.join(w, '.agents', 'skills')])
    ];
    const seen = {};
    for (const [scope, dir] of bases) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        const f = path.join(dir, entry, 'SKILL.md');
        if (!fs.existsSync(f)) continue;
        const meta = parseFrontmatter(fs.readFileSync(f, 'utf8').slice(0, 4000));
        const name = meta.name || entry;
        if (!seen[name]) seen[name] = { command: '/' + name, scope, description: (meta.description || '').slice(0, 240) };
      }
    }
    return {
      usage: 'Start the message with the command, e.g. "/plan add login page". Built-in CLI commands like /plan, /goal and /browser also work.',
      skills: Object.values(seen)
    };
  }
  const bun = defaultBunBin(cfg);
  const cmd = `( [ -x ${shQuote(bun)} ] && ${shQuote(bun)} -e ${shQuote(js)} ) || node -e ${shQuote(js)}`;
  const r = await runShell(cmd, cfg, 20000);
  if (r.code !== 0) throw new Error((r.err || r.out || 'Failed to list skills').trim());
  const lines = r.out.trim().split(/\r?\n/);
  return {
    usage: 'Start the message with the command, e.g. "/plan add login page". Built-in CLI commands like /plan, /goal and /browser also work.',
    skills: JSON.parse(lines[lines.length - 1] || '[]')
  };
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

function fmt(res) {
  return typeof res === 'string' ? res : JSON.stringify(res, null, 2);
}

function createAgyTools(getConfig) {
  const cfg = () => (getConfig ? getConfig() : {});

  return [
    {
      name: 'agy_status',
      agy: 'read',
      description: 'Show Antigravity CLI (agy) version, shared remote-control daemon status, instance name, and signed-in account.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        const c = cfg();
        const agy = shQuote(defaultAgyBin(c));
        const [ver, srv, rc, acc] = await Promise.all([
          runShell(`${agy} --version`, c, 15000),
          runShell(`${agy} server status`, c, 15000),
          runShell(`${agy} remote-control status`, c, 15000),
          runShell(`${agy} login --status`, c, 15000)
        ]);
        return fmt({
          agy: defaultAgyBin(c),
          version: (ver.out + ver.err).trim(),
          server: (srv.out + srv.err).trim(),
          remote_control: (rc.out + rc.err).trim(),
          account: (acc.out + acc.err).trim()
        });
      }
    },
    {
      name: 'agy_projects',
      agy: 'read',
      description: 'List Antigravity projects (project_id, folder name, workspace paths, chat count, last activity).',
      inputSchema: { type: 'object', properties: {} },
      run: async () => fmt(await listProjects(cfg()))
    },
    {
      name: 'agy_sessions',
      agy: 'read',
      description: 'List Antigravity conversations with status (running, waiting, idle), step count, and project. Use to monitor progress.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Optional project_id, folder name, or path' },
          status: { type: 'string', enum: ['running', 'waiting', 'idle'], description: 'Optional status filter' },
          search: { type: 'string', description: 'Optional substring search in title/preview' },
          limit: { type: 'number', description: 'Max sessions to return (default 20, max 100)' }
        }
      },
      run: async (args) => {
        const c = cfg();
        const where = ['IFNULL(non_top_level,0)=0', 'IFNULL(killed,0)=0'];
        const params = [];
        if (args.project) {
          const proj = await resolveProject(args.project, c);
          if (proj.project_id) { where.push('project_id=?'); params.push(proj.project_id); }
        }
        if (args.search) {
          where.push('(title LIKE ? OR preview LIKE ?)');
          const s = `%${args.search}%`;
          params.push(s, s);
        }
        const limit = Math.max(1, Math.min(Number(args.limit) || 20, 100));
        const rows = await dbQuery(
          `SELECT conversation_id, title, status, step_count, project_id, workspace_uris, last_modified_time, ` +
          `has_waiting_steps, not_fully_idle, preview FROM conversation_summaries WHERE ${where.join(' AND ')} ` +
          `ORDER BY last_modified_time DESC LIMIT ${limit * 3}`,
          params, c
        );
        let out = rows.map(r => sessionView(r));
        if (args.status) out = out.filter(s => s.status === args.status);
        return fmt(out.slice(0, limit));
      }
    },
    {
      name: 'agy_read',
      agy: 'read',
      description: 'Read messages/reports from an Antigravity session (replays history via agy acp).',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Conversation/session UUID' },
          last: { type: 'number', description: 'Number of latest agent responses to return (default 1)' },
          include_user: { type: 'boolean', description: 'Include user messages alongside agent responses (default false)' },
          max_chars: { type: 'number', description: 'Max characters to return (default 12000)' }
        },
        required: ['session_id']
      },
      run: async (args) => {
        const c = cfg();
        if (!args.session_id) throw new Error('session_id is required');
        const row = await getConversation(args.session_id, c);
        const ws = parseWorkspaces(row.workspace_uris);
        const msgs = await acpLoadMessages(args.session_id, ws[0] || '/root', c);
        const last = Math.max(1, Math.min(Number(args.last) || 1, 50));
        const maxChars = Math.max(500, Math.min(Number(args.max_chars) || 12000, 100000));
        const filtered = args.include_user ? msgs : msgs.filter(m => m[0] === 'agent');
        const picked = args.include_user ? filtered.slice(-(last * 2)) : filtered.slice(-last);
        const parts = [];
        let budget = maxChars;
        for (let i = picked.length - 1; i >= 0; i--) {
          let chunk = `### ${picked[i][0]}\n${picked[i][1].trim()}`;
          if (chunk.length > budget) chunk = chunk.slice(0, budget) + '\n...[truncated]';
          parts.push(chunk);
          budget -= chunk.length;
          if (budget <= 0) break;
        }
        return fmt({
          session: sessionView(row),
          total_messages: msgs.length,
          messages: parts.reverse().join('\n\n') || '(no messages)'
        });
      }
    },
    {
      name: 'agy_skills',
      agy: 'read',
      description: 'List available Antigravity /skills and commands (global and project-scoped).',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Optional project_id, folder name, or path to include project skills' }
        }
      },
      run: async (args) => fmt(await listSkills(args.project, cfg()))
    },
    {
      name: 'agy_new_session',
      agy: 'write',
      description: 'Start a new Antigravity session on the shared remote-control server (visible on antigravity.google.com) and send the initial message. Supports /skill commands at the start of message.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID, folder name, or absolute folder path (call agy_projects first)' },
          message: { type: 'string', description: 'Initial prompt (may start with a /skill command, e.g. "/plan ...")' },
          effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
          model: { type: 'string' },
          mode: { type: 'string', enum: ['accept-edits', 'plan', 'auto'] },
          wait: { type: 'boolean', description: 'If true, wait up to wait_timeout_s for the turn to finish (default false)' },
          wait_timeout_s: { type: 'number', description: 'Max seconds to wait when wait=true (default 60)' }
        },
        required: ['project', 'message']
      },
      run: async (args) => {
        const c = cfg();
        const msg = checkMessage(args);
        const proj = await resolveProject(args.project, c);
        const cwd = proj.workspaces[0] || '/root';
        const agyArgs = ['--server'];
        if (proj.project_id) agyArgs.push('--project', proj.project_id);
        agyArgs.push(...commonFlags(args), '-i', msg);

        const known = new Set((await dbQuery('SELECT conversation_id FROM conversation_summaries', [], c)).map(r => r.conversation_id));
        const { result: cid, tail } = await runTuiUntil(agyArgs, cwd, async () => {
          const rows = await dbQuery('SELECT conversation_id, project_id FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 20', [], c);
          for (const r of rows) {
            if (!known.has(r.conversation_id) && (!proj.project_id || r.project_id === proj.project_id)) return r.conversation_id;
          }
          return null;
        }, 60000, c);
        if (!cid) throw new Error('The session did not start within 60s. Is the remote-control daemon running? TUI said:\n' + cleanTui(tail));
        const started = { session_id: cid, project: proj.name, project_id: proj.project_id, started: true };
        if (args.wait) {
          const waited = await waitSession(cid, args.wait_timeout_s || 60, c);
          return fmt({ ...started, ...waited });
        }
        return fmt(started);
      }
    },
    {
      name: 'agy_send',
      agy: 'write',
      description: 'Send a follow-up message to an existing Antigravity session on the shared remote-control server.',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Existing conversation/session UUID' },
          message: { type: 'string', description: 'Message to send (may start with a /skill command)' },
          effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
          model: { type: 'string' },
          mode: { type: 'string', enum: ['accept-edits', 'plan', 'auto'] },
          wait: { type: 'boolean', description: 'If true, wait for the turn to finish (default false)' },
          wait_timeout_s: { type: 'number', description: 'Max seconds to wait when wait=true (default 60)' }
        },
        required: ['session_id', 'message']
      },
      run: async (args) => {
        const c = cfg();
        const msg = checkMessage(args);
        if (!args.session_id) throw new Error('session_id is required');
        const row = await getConversation(args.session_id, c);
        if (shortStatus(row) === 'running') throw new Error('Session is still running; call agy_wait first, then send.');
        const ws = parseWorkspaces(row.workspace_uris);
        const steps0 = row.step_count || 0;
        const agyArgs = ['--server', '--conversation', args.session_id, ...commonFlags(args), '-i', msg];

        const { result, tail } = await runTuiUntil(agyArgs, ws[0] || '/root', async () => {
          const r = await getConversation(args.session_id, c);
          return ((r.step_count || 0) > steps0 || shortStatus(r) === 'running') ? r : null;
        }, 60000, c);
        if (!result) throw new Error('The message was not picked up within 60s. TUI said:\n' + cleanTui(tail));
        const sent = { session_id: args.session_id, sent: true };
        if (args.wait) {
          const waited = await waitSession(args.session_id, args.wait_timeout_s || 60, c);
          return fmt({ ...sent, ...waited });
        }
        return fmt(sent);
      }
    },
    {
      name: 'agy_wait',
      agy: 'read',
      description: 'Wait until an Antigravity session finishes its current turn (idle) or asks for input/approval (waiting).',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Conversation/session UUID' },
          timeout_s: { type: 'number', description: 'Max seconds to wait (default 60, max 600)' }
        },
        required: ['session_id']
      },
      run: async (args) => {
        if (!args.session_id) throw new Error('session_id is required');
        return fmt(await waitSession(args.session_id, args.timeout_s || 60, cfg()));
      }
    },
    {
      name: 'agy_restart',
      agy: 'write',
      description: 'Restart the agy remote-control daemon (stop && start) to reload MCP servers or apply CLI updates. Refuses if any chat has active or waiting turns unless force=true.',
      inputSchema: {
        type: 'object',
        properties: {
          force: { type: 'boolean', description: 'Force restart even if active/waiting chats are detected (default false)' },
          name: { type: 'string', description: 'Optional instance name to pass to `agy remote-control start --name`' }
        }
      },
      run: async (args) => {
        const c = cfg();
        const agy = shQuote(defaultAgyBin(c));
        const force = Boolean(args.force);

        if (!force) {
          const srv = await runShell(`${agy} server status`, c, 15000);
          const srvText = (srv.out + srv.err).trim();
          const m = srvText.match(/Active turns:\s*(\d+)/i);
          const activeTurns = m ? Number(m[1]) : 0;

          let busyRows = [];
          try {
            busyRows = await dbQuery(
              "SELECT conversation_id, title, status, has_waiting_steps, not_fully_idle " +
              "FROM conversation_summaries WHERE IFNULL(non_top_level,0)=0 AND IFNULL(killed,0)=0 " +
              "AND (status='CASCADE_RUN_STATUS_RUNNING' OR IFNULL(not_fully_idle,0)=1 OR IFNULL(has_waiting_steps,0)=1) " +
              "ORDER BY last_modified_time DESC LIMIT 10",
              [], c
            );
          } catch {}

          if (activeTurns > 0 || busyRows.length > 0) {
            return fmt({
              restarted: false,
              reason: 'Active or waiting tasks detected. Wait for them to finish or pass force=true.',
              active_turns: activeTurns,
              busy_sessions: busyRows.map(r => ({
                id: r.conversation_id,
                title: r.title || '',
                status: shortStatus(r)
              }))
            });
          }
        }

        const nameFlag = args.name ? ` --name ${shQuote(String(args.name).trim())}` : '';
        const res = await runShell(`${agy} remote-control stop; sleep 1; ${agy} remote-control start${nameFlag}`, c, 30000);
        await new Promise(r => setTimeout(r, 2000));
        const [srvAfter, rcAfter] = await Promise.all([
          runShell(`${agy} server status`, c, 15000),
          runShell(`${agy} remote-control status`, c, 15000)
        ]);
        return fmt({
          restarted: res.code === 0,
          exit_code: res.code,
          output: (res.out + res.err).trim(),
          server: (srvAfter.out + srvAfter.err).trim(),
          remote_control: (rcAfter.out + rcAfter.err).trim()
        });
      }
    }
  ];
}

async function waitSession(cid, timeoutS, c) {
  const timeoutMs = Math.max(1, Math.min(Number(timeoutS) || 60, 600)) * 1000;
  const start = Date.now();
  let settled = 0;
  let row = await getConversation(cid, c);
  while (Date.now() - start < timeoutMs) {
    row = await getConversation(cid, c);
    const st = shortStatus(row);
    if (st === 'waiting') break;
    settled = st !== 'running' ? settled + 1 : 0;
    if (settled >= 2) break;
    await new Promise(r => setTimeout(r, 2000));
  }
  const view = sessionView(row, true);
  view.done = view.status !== 'running';
  view.waited_s = Math.round((Date.now() - start) / 100) / 10;
  if (view.status === 'waiting') {
    view.hint = 'The agent is waiting for approval or an answer. Answer it with agy_send or on antigravity.google.com.';
  } else if (!view.done) {
    view.hint = 'Still running. Call agy_wait again.';
  }
  return view;
}

module.exports = { createAgyTools };
