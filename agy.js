'use strict';

/*
 * Antigravity CLI (agy) tools for Easy MCP.
 *
 * Delegates to agy_helper.py (local python3, or remote over SSH when
 * EASY_MCP_AGY_SSH / --agy-ssh is set). Zero npm dependencies.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const HELPER_PATH = path.join(__dirname, 'agy_helper.py');

function runAgyHelper(command, params = {}, opts = {}) {
  const sshHost = opts.sshHost || process.env.EASY_MCP_AGY_SSH || '';
  const agyBin = opts.agyBin || process.env.AGY_BIN || '';
  const timeoutMs = Math.min(Number(opts.timeoutMs) || 180000, 660000);

  return new Promise((resolve, reject) => {
    let child;
    const payload = JSON.stringify(params || {});

    if (sshHost) {
      const b64 = Buffer.from(payload, 'utf8').toString('base64');
      const envPrefix = agyBin ? `AGY_BIN=${JSON.stringify(agyBin)} ` : '';
      const remoteCmd = `${envPrefix}python3 - ${command} --params-b64 ${b64}`;
      child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', sshHost, remoteCmd], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      fs.createReadStream(HELPER_PATH).pipe(child.stdin);
    } else {
      const env = { ...process.env };
      if (agyBin) env.AGY_BIN = agyBin;
      const py = process.platform === 'win32' ? 'python' : 'python3';
      child = spawn(py, [HELPER_PATH, command], {
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      child.stdin.end(payload);
    }

    let out = '';
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      reject(new Error(`agy_${command} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { if (err.length < 16384) err += d.toString('utf8'); });
    child.on('error', e => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`Failed to launch agy helper: ${e.message}`));
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const trimmed = out.trim();
      if (!trimmed) {
        return reject(new Error(err.trim() || `agy helper exited with code ${code}`));
      }
      // Take the last JSON line in case SSH printed a banner.
      const lines = trimmed.split(/\r?\n/);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        try { parsed = JSON.parse(lines[i]); break; } catch {}
      }
      if (!parsed) {
        return reject(new Error(`Invalid JSON from agy helper: ${trimmed.slice(0, 400)}`));
      }
      if (!parsed.ok) {
        return reject(new Error(parsed.error || `agy_${command} failed`));
      }
      resolve(parsed.result);
    });
  });
}

function fmt(res) {
  return typeof res === 'string' ? res : JSON.stringify(res, null, 2);
}

function createAgyTools(getConfig) {
  const call = (cmd, params, timeoutMs) => {
    const cfg = getConfig ? getConfig() : {};
    return runAgyHelper(cmd, params, { sshHost: cfg.sshHost, agyBin: cfg.agyBin, timeoutMs });
  };

  return [
    {
      name: 'agy_status',
      agy: 'read',
      description: 'Show Antigravity CLI (agy) version, shared remote-control daemon status, instance name, and signed-in account.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => fmt(await call('status', {}, 30000))
    },
    {
      name: 'agy_projects',
      agy: 'read',
      description: 'List Antigravity projects (project_id, folder name, workspace paths, chat count, last activity).',
      inputSchema: { type: 'object', properties: {} },
      run: async () => fmt(await call('projects', {}, 30000))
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
      run: async (args) => fmt(await call('sessions', args, 30000))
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
      run: async (args) => fmt(await call('read', args, 90000))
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
      run: async (args) => fmt(await call('skills', args, 30000))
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
          effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning effort level' },
          model: { type: 'string', description: 'Optional model name' },
          mode: { type: 'string', enum: ['accept-edits', 'plan', 'auto'], description: 'Optional execution mode' },
          wait: { type: 'boolean', description: 'If true, wait up to wait_timeout_s for the turn to finish (default false)' },
          wait_timeout_s: { type: 'number', description: 'Max seconds to wait when wait=true (default 60)' }
        },
        required: ['project', 'message']
      },
      run: async (args) => {
        const started = await call('new_session', args, 90000);
        if (args.wait) {
          const waited = await call('wait', { session_id: started.session_id, timeout_s: args.wait_timeout_s || 60 }, ((args.wait_timeout_s || 60) + 30) * 1000);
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
        const sent = await call('send', args, 90000);
        if (args.wait) {
          const waited = await call('wait', { session_id: args.session_id, timeout_s: args.wait_timeout_s || 60 }, ((args.wait_timeout_s || 60) + 30) * 1000);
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
        const t = Math.min(Number(args.timeout_s) || 60, 600);
        return fmt(await call('wait', { session_id: args.session_id, timeout_s: t }, (t + 30) * 1000));
      }
    }
  ];
}

module.exports = { createAgyTools, runAgyHelper };
