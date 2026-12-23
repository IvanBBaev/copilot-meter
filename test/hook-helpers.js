// @ts-check
'use strict';

/**
 * Test harness for the hook: a scratch COPILOT_HOME with a session store, the hook installed by
 * hook-lifecycle.js, and stub UI programs. impl 'node' (default) records this Node as the runtime;
 * impl 'bash' installs the bash hook alone (no runtime). The hook is started exactly as Copilot CLI
 * starts it, from the "exec" / "args" of the registration it wrote: on macOS and Linux that is
 * /bin/bash token-alert.sh, which starts token-alert.js when a runtime is recorded.
 *
 * The stubs are one Node script copied as osascript.js, powershell.exe.js, zenity.js, kdialog.js
 * and notify-send.js into a bin/ folder that test-overrides.json in the scratch hook folder names,
 * plus (macOS, Linux) an executable of the same name without .js that runs it, for the bash hook.
 * The Node hook runs *.js stubs under its own runtime. Neither implementation reads the stub folder
 * from the environment, and no real dialog or notification is ever shown, on any platform. Every
 * run checks that guard first (assertScratch).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { ROOT, tempDir } = require('./helpers');
const lifecycle = require('../hook-lifecycle');


const emit = process.emitWarning;
process.emitWarning = /** @type {any} */ (() => {});
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = emit;

const USAGE_SCHEMA = `
CREATE TABLE assistant_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER, agent_id TEXT,
  model TEXT, total_nano_aiu INTEGER, reasoning_effort TEXT, token_details_json TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX idx_assistant_usage_events_session ON assistant_usage_events(session_id, id);
CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, branch TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
`;

// Records its call, then answers like the real program would. STUB_ANSWER uses the osascript
// format ("button returned:Allow, gave up:false"); STUB_GAVE_UP=1 simulates a timed-out dialog.
const STUB = `'use strict';
const fs = require('fs');
const path = require('path');
const tool = path.basename(__filename).replace(/\\.js$/, '');
const env = {};
for (const k of Object.keys(process.env)) if (k.startsWith('SPEND_GUARD_')) env[k] = process.env[k];
const args = process.argv.slice(2);
const dialog = tool === 'osascript' ? args.join(' ').includes('display dialog')
  : tool === 'powershell.exe' ? env.SPEND_GUARD_KIND === 'dialog'
  : tool === 'zenity' ? args.includes('--question')
  : tool === 'kdialog' ? args.includes('--warningyesno') : false;
fs.appendFileSync(process.env.STUB_CALLS, JSON.stringify({ tool, args, env, dialog }) + '\\n');
if (!dialog) process.exit(0);
const allow = /button returned:Allow/.test(process.env.STUB_ANSWER || '');
const gaveUp = process.env.STUB_GAVE_UP === '1';
setTimeout(() => {
  if (tool === 'osascript') process.stdout.write((gaveUp ? 'button returned:, gave up:true' : process.env.STUB_ANSWER || 'button returned:Stop, gave up:false') + '\\n');
  else if (tool === 'powershell.exe') process.stdout.write(gaveUp ? '-1' : allow ? '6' : '7');
  else process.exitCode = gaveUp ? 5 : allow ? 0 : 1;
}, Number(process.env.STUB_SLEEP || 0) * 1000);
`;

/**
 * @typedef {{ tool: string, args: string[], env: Record<string, string>, dialog: boolean }} StubCall
 */

const REAL_COPILOT_HOME = path.resolve(os.homedir(), '.copilot');

/**
 * Refuses to start the hook unless it runs in a scratch home with stubbed UI programs: never
 * against the real ~/.copilot, never with real dialogs or notifications.
 * @param {string} home @param {string} hookDir @param {Record<string, string>} env
 */
function assertScratch(home, hookDir, env) {
  const h = env.COPILOT_HOME;
  if (!h) throw new Error('test harness: COPILOT_HOME is not set');
  const resolved = path.resolve(h);
  if (resolved === REAL_COPILOT_HOME || resolved.startsWith(`${REAL_COPILOT_HOME}${path.sep}`)) throw new Error(`test harness: COPILOT_HOME points at the real ${REAL_COPILOT_HOME}`);
  if (resolved !== path.resolve(home)) throw new Error('test harness: COPILOT_HOME is not the scratch home');
  if (!path.resolve(hookDir).startsWith(`${path.resolve(home)}${path.sep}`)) throw new Error('test harness: the hook is not inside the scratch home');
  const o = JSON.parse(fs.readFileSync(path.join(hookDir, lifecycle.TEST_OVERRIDES), 'utf8'));
  if (!o.bin || !fs.existsSync(o.bin)) throw new Error('test harness: the UI programs are not stubbed');
}

/** Whether the bash implementation can run here (macOS, Linux with /usr/bin/sqlite3). */
const BASH_OK = process.platform !== 'win32' && fs.existsSync('/bin/bash') && fs.existsSync('/usr/bin/sqlite3');

/**
 * @param {{ impl?: 'node'|'bash', platform?: 'darwin'|'win32'|'linux', tools?: string[], format?: 'exec'|'shell', prefix?: string }} [o]
 *   impl: which implementation runs (default node). platform simulates that platform's UI
 *   commands (test-overrides.json). It defaults to darwin, not to the host, so that the shared
 *   tests see the same dialogs everywhere; hook-platforms.test.js covers the others. tools limits the stub programs that exist (default: all).
 *   prefix starts the name of the scratch home.
 */
function hookHome(o = {}) {
  const impl = o.impl || 'node';
  const platform = o.platform || 'darwin';
  if (impl === 'bash' && !BASH_OK) throw new Error('test harness: the bash hook needs /bin/bash and /usr/bin/sqlite3');
  const home = tempDir(o.prefix);
  const db = path.join(home, 'session-store.db');
  const d = new DatabaseSync(db);
  d.exec(USAGE_SCHEMA);
  d.close();
  const r = impl === 'bash'
    ? lifecycle.installHook({ root: ROOT, copilotHome: home, impl: 'bash', selfTest: false, format: o.format })
    : lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: { path: process.execPath, kind: 'node' }, selfTest: false, format: o.format });
  if (!r.ok) throw new Error(r.message);
  const paths = lifecycle.hookPaths(home);
  const hookDir = paths.dir;
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  for (const t of o.tools || ['osascript', 'powershell.exe', 'zenity', 'kdialog', 'notify-send']) {
    fs.writeFileSync(path.join(bin, `${t}.js`), STUB);
    if (process.platform !== 'win32') {
      const q = (/** @type {string} */ s) => `'${s.replace(/'/g, "'\\''")}'`;
      fs.writeFileSync(path.join(bin, t), `#!/bin/sh\nexec ${q(process.execPath)} ${q(path.join(bin, `${t}.js`))} "$@"\n`, { mode: 0o755 });
    }
  }
  // Written after the install, which deletes any such file.
  fs.writeFileSync(path.join(hookDir, lifecycle.TEST_OVERRIDES), JSON.stringify({ bin, platform }));
  const calls = path.join(home, 'stub-calls.jsonl');
  const reg = JSON.parse(fs.readFileSync(paths.json, 'utf8'));

  /** The command Copilot CLI would run for an event; report / popup run token-alert.sh by hand. */
  const command = (/** @type {string} */ event) => {
    const e = reg.hooks[event]?.[0];
    if (e && e.exec) return { file: e.exec, args: e.args, env: e.env || {} };
    if (process.platform === 'win32') return { file: process.execPath, args: [path.join(hookDir, 'token-alert.js'), event], env: {} };
    if (e && e.bash) return { file: '/bin/bash', args: ['-c', e.bash], env: {} };
    return { file: '/bin/bash', args: [path.join(hookDir, 'token-alert.sh'), event], env: {} };
  };

  const h = {
    impl,
    /** The script that runs: token-alert.js for the Node.js hook, token-alert.sh for bash. */
    script: impl === 'bash' ? paths.script : paths.nodeScript,
    /** Program and arguments that run the hook with `event`. @param {string} event @returns {[string, string[]]} */
    command(event) {
      const c = command(event);
      return [c.file, c.args];
    },
    home,
    db,
    hookDir,
    paths,
    registration: reg,
    state: path.join(hookDir, 'state'),
    /** @param {string} session @param {number} credits @param {{ agent?: string, effort?: string, at?: string, initiator?: string }} [x] */
    addUsage(session, credits, x = {}) {
      const c = new DatabaseSync(db);
      // The column is optional in the store: it is there from the first row that needs it.
      if (x.initiator && !c.prepare("SELECT 1 FROM pragma_table_info('assistant_usage_events') WHERE name = 'initiator'").get()) c.exec('ALTER TABLE assistant_usage_events ADD COLUMN initiator TEXT');
      c.prepare('INSERT INTO assistant_usage_events (session_id, agent_id, model, total_nano_aiu, reasoning_effort, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(session, x.agent ?? null, 'm', Math.round(credits * 1e9), x.effort || 'high', x.at || new Date().toISOString());
      if (x.initiator) c.prepare('UPDATE assistant_usage_events SET initiator = ? WHERE id = last_insert_rowid()').run(x.initiator);
      c.close();
    },
    /** A row in the sessions table, as Copilot CLI writes it when a session starts. */
    addSession(/** @type {string} */ id, /** @type {string} */ cwd) {
      const c = new DatabaseSync(db);
      c.prepare('INSERT INTO sessions (id, cwd, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, cwd, new Date().toISOString(), new Date().toISOString());
      c.close();
    },
    /** @param {Record<string, string|number>} values @param {string} [extra] */
    config(values, extra = '') {
      const text = Object.entries(values).map(([k, v]) => `TOKEN_ALERT_${k}=${v}`).join('\n');
      fs.writeFileSync(path.join(hookDir, 'config.env'), `${text}\n${extra}`);
    },
    env(/** @type {Record<string, string>} */ extra = {}) {
      /** @type {Record<string, string>} */
      const env = { HOME: home, USERPROFILE: home, COPILOT_HOME: home, STUB_CALLS: calls, PATH: process.platform === 'win32' ? String(process.env.PATH) : '/usr/bin:/bin', LANG: 'en_US.UTF-8' };
      // TZ: the tests compute days and cycles in the zone the hook must use too.
      for (const k of ['SystemRoot', 'TEMP', 'TMP', 'TZ']) if (process.env[k]) env[k] = String(process.env[k]);
      if (platform === 'linux') env.DISPLAY = ':0';
      return { ...env, ...extra };
    },
    /** @param {string} event @param {object|string} [payload] @param {Record<string, string>} [env] */
    run(event, payload = {}, env = {}) {
      const c = command(event);
      const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const fullEnv = { ...h.env(env), ...c.env };
      assertScratch(home, hookDir, fullEnv);
      const res = spawnSync(c.file, c.args, { input, env: fullEnv, encoding: 'utf8', timeout: 60000 });
      return { status: res.status, stdout: String(res.stdout).trim(), stderr: String(res.stderr) };
    },
    /** Starts the hook without waiting; resolves with its result. */
    start(/** @type {string} */ event, /** @type {object} */ payload, /** @type {Record<string, string>} */ env = {}) {
      const c = command(event);
      const fullEnv = { ...h.env(env), ...c.env };
      assertScratch(home, hookDir, fullEnv);
      const p = spawn(c.file, c.args, { env: fullEnv });
      let stdout = '';
      p.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      p.stdin.end(JSON.stringify(payload));
      /** @type {Promise<{ status: number|null, stdout: string }>} */
      const done = new Promise((resolve) => p.on('close', (status) => resolve({ status, stdout: stdout.trim() })));
      return { child: p, done };
    },
    /** @returns {StubCall[]} */
    calls() {
      if (!fs.existsSync(calls)) return [];
      return fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    dialogs() {
      return h.calls().filter((c) => c.dialog).length;
    },
    /** Every stub call as text (arguments and SPEND_GUARD_* values), separated by "---". */
    uiCalls() {
      return h.calls().map((c) => `${[c.tool, ...c.args, ...Object.values(c.env)].join(' ')}\n---\n`).join('');
    },
    /** The calls of the macOS dialog program only. */
    osascriptCalls() {
      return h.calls().filter((c) => c.tool === 'osascript').map((c) => `${[c.tool, ...c.args].join(' ')}\n---\n`).join('');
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
    /** @param {string} name */
    stateFile(name) {
      const f = path.join(h.state, name);
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    },
  };
  return h;
}

/** @param {string} stdout */
function decision(stdout) {
  if (!stdout) return null;
  return JSON.parse(stdout);
}

/**
 * Polls until `ready` is true, or fails after `ms`. For "the dialog is open now" instead of a
 * fixed wait that a slow machine overruns.
 * @param {() => boolean} ready @param {string} what @param {number} [ms]
 */
async function waitFor(ready, what, ms = 15000) {
  const until = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Background notifications reach the stub a moment after the hook exits. */
async function eventually(/** @type {() => string} */ read, /** @type {RegExp} */ re) {
  for (let i = 0; i < 60 && !re.test(read()); i++) await new Promise((r) => setTimeout(r, 50));
  return read();
}

module.exports = { hookHome, decision, eventually, waitFor, assertScratch, BASH_OK, USAGE_SCHEMA, DatabaseSync };
