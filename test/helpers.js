'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');

/** A fresh temp directory, removed when the process exits. */
function tempDir(prefix = 'spend-guard-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  // The hook's detached popups can still write here while the directory is removed (ENOTEMPTY).
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

/** @param {string} db @param {string} sql */
function sqlite(db, sql) {
  const r = spawnSync('/usr/bin/sqlite3', [db], { input: sql, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

const USAGE_SCHEMA = `
CREATE TABLE assistant_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER, agent_id TEXT,
  model TEXT, total_nano_aiu INTEGER, reasoning_effort TEXT, token_details_json TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX idx_assistant_usage_events_session ON assistant_usage_events(session_id, id);
`;

/**
 * A COPILOT_HOME with a session store, the hook (bash or Node.js) installed under hooks/token-alert and a stub
 * osascript that records its arguments and answers with $STUB_ANSWER after $STUB_SLEEP seconds.
 */
function hookHome(/** @type {{ impl?: 'bash' | 'node' }} */ { impl = 'bash' } = {}) {
  const home = tempDir();
  const db = path.join(home, 'session-store.db');
  sqlite(db, USAGE_SCHEMA);
  const hookDir = path.join(home, 'hooks', 'token-alert');
  fs.mkdirSync(hookDir, { recursive: true });
  const file = impl === 'node' ? 'token-alert.js' : 'token-alert.sh';
  const script = path.join(hookDir, file);
  fs.copyFileSync(path.join(ROOT, 'hook', file), script);
  fs.chmodSync(script, 0o755);
  // The Node.js hook runs on the Node.js that runs the tests, as the registration records it.
  /** @type {[string, string[]]} */
  const command = impl === 'node' ? [process.execPath, [script]] : [script, []];
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const calls = path.join(home, 'osascript-calls');
  fs.writeFileSync(path.join(bin, 'osascript'), `#!/bin/bash
printf '%s\\n---\\n' "$*" >> "${calls}"
case "$*" in *"display dialog"*) sleep "\${STUB_SLEEP:-0}"; printf '%s\\n' "\${STUB_ANSWER:-button returned:Stop, gave up:false}" ;; esac
`, { mode: 0o755 });

  const h = {
    impl,
    home,
    db,
    hookDir,
    script,
    /** Program and arguments that run the hook with `event`. @param {string} event @returns {[string, string[]]} */
    command(event) {
      return [command[0], [...command[1], event]];
    },
    state: path.join(hookDir, 'state'),
    /** @param {string} session @param {number} credits @param {{ agent?: string, effort?: string, at?: string }} [o] */
    addUsage(session, credits, o = {}) {
      const q = (/** @type {string|undefined} */ v) => (v === undefined ? 'NULL' : `'${v.replace(/'/g, "''")}'`);
      sqlite(db, `INSERT INTO assistant_usage_events (session_id, agent_id, model, total_nano_aiu, reasoning_effort, created_at)
        VALUES (${q(session)}, ${q(o.agent)}, 'm', ${Math.round(credits * 1e9)}, ${q(o.effort || 'high')}, ${q(o.at || new Date().toISOString())});`);
    },
    /** @param {Record<string, string|number>} values @param {string} [extra] */
    config(values, extra = '') {
      const text = Object.entries(values).map(([k, v]) => `TOKEN_ALERT_${k}=${v}`).join('\n');
      fs.writeFileSync(path.join(hookDir, 'config.env'), `${text}\n${extra}`);
    },
    env(/** @type {Record<string, string>} */ extra = {}) {
      return { HOME: home, COPILOT_HOME: home, COPILOT_METER_TEST_BIN: bin, LANG: 'en_US.UTF-8', ...extra };
    },
    /** @param {string} event @param {object|string} [payload] @param {Record<string, string>} [env] */
    run(event, payload = {}, env = {}) {
      const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const r = spawnSync(...h.command(event), { input, env: h.env(env), encoding: 'utf8', timeout: 60000 });
      return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr };
    },
    /** Starts the hook without waiting; resolves with its result. */
    start(/** @type {string} */ event, /** @type {object} */ payload, /** @type {Record<string, string>} */ env = {}) {
      const p = spawn(...h.command(event), { env: h.env(env) });
      let stdout = '';
      p.stdout.on('data', (c) => { stdout += c; });
      p.stdin.end(JSON.stringify(payload));
      const done = new Promise((resolve) => p.on('close', (status) => resolve({ status, stdout: stdout.trim() })));
      return { child: p, done };
    },
    dialogs() {
      if (!fs.existsSync(calls)) return 0;
      return fs.readFileSync(calls, 'utf8').split('---').filter((c) => c.includes('display dialog')).length;
    },
    /** Resolves when a dialog is open; a fixed delay is too short on a busy machine. */
    async dialogOpen(timeoutMs = 15000) {
      const end = Date.now() + timeoutMs;
      while (h.dialogs() === 0) {
        if (Date.now() > end) throw new Error('The hook opened no dialog');
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    osascriptCalls() {
      return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
    },
    /** Forgets the 15-second decision cache, as if the next call came later. */
    expireCache() {
      if (!fs.existsSync(h.state)) return;
      for (const f of fs.readdirSync(h.state)) if (f.startsWith('hard-') && !f.startsWith('hard-notified-')) fs.rmSync(path.join(h.state, f));
    },
    log() {
      const f = path.join(h.state, 'alerts.log');
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    },
  };
  return h;
}

/** @param {string} stdout */
function decision(stdout) {
  if (!stdout) return null;
  return JSON.parse(stdout);
}

module.exports = { ROOT, tempDir, sqlite, hookHome, decision };
