// @ts-check
'use strict';

/**
 * Install, update, removal and health of the Copilot CLI token-alert hook on macOS, Windows and
 * Linux, and the config.env it reads. Shared by the VS Code extension and bin/cli.js; no VS Code
 * API here, so it can be tested with node:test.
 *
 * Layout under a Copilot CLI home (default $COPILOT_HOME or ~/.copilot):
 *   hooks/token-alert.json            the registration Copilot CLI reads, written last
 *   hooks/token-alert/token-alert.js  the hook (Node.js implementation, every platform)
 *   hooks/token-alert/token-alert.sh  the bash implementation (macOS, Linux); it starts
 *                                     token-alert.js with the recorded runtime when there is one,
 *                                     and runs the hook itself when there is none
 *   hooks/token-alert/runtime         absolute runtime path (line 1) and "node" | "electron" (line 2);
 *                                     absent for the bash hook (`install-hook --bash`)
 *   hooks/token-alert/config.env      settings, written by the extension (kept on install)
 *   hooks/token-alert/state/          hook state, health files and alerts.log (kept on install)
 *
 * The two implementations behave the same and share config.env and state/, so either can take
 * over from the other at any time. The Node.js hook needs a runtime with node:sqlite: Node >= 22.13,
 * or VS Code's Electron started with ELECTRON_RUN_AS_NODE=1. The extension installs it with its own
 * runtime (process.execPath); the CLI searches for one (runtimeCandidates). The bash hook needs
 * /usr/bin/sqlite3.
 *
 * Some Copilot CLI versions (1.0.67 was tested) set no environment variable for the hooks
 * directory, so the registration holds absolute paths resolved at install time. It uses "exec" (no shell, so a signal reaches the hook itself): on macOS and Linux
 * /bin/bash runs token-alert.sh, which `exec`s the recorded runtime, or, when that runtime has gone
 * away, enforces the same limits in bash; on Windows the runtime runs token-alert.js directly,
 * because starting PowerShell for every tool call costs hundreds of milliseconds.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

/** An error newer than the last successful check counts as "failing" for this long. */
const FAILING_WINDOW_SEC = 24 * 3600;

/** A file the test harness writes into a scratch hook folder; install removes any it finds. */
const TEST_OVERRIDES = 'test-overrides.json';

/** Binaries the bash hook calls by absolute path (it shows no dialogs without them, but still runs). */
const REQUIRED_BINS = ['/usr/bin/sqlite3'];

/** The shell that runs token-alert.sh on macOS and Linux. */
const BASH = '/bin/bash';

/**
 * @typedef {{ path: string, kind?: 'node' | 'electron' }} Runtime
 * @typedef {{ ok: boolean, path: string, kind: 'node' | 'electron', node: string | null, electron: string | null, sqlite: boolean, error?: string }} RuntimeCheck
 * @typedef {{ ok: boolean, ms: number, error?: string }} SelfTest
 */

/** The Copilot CLI home the CLI uses when COPILOT_HOME is not set. */
function defaultCopilotHome() {
  return process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
}

/**
 * Where the hook lives under a Copilot CLI home.
 * @param {string} copilotHome
 */
function hookPaths(copilotHome) {
  const hooksDir = path.join(copilotHome, 'hooks');
  const dir = path.join(hooksDir, 'token-alert');
  const state = path.join(dir, 'state');
  return {
    home: copilotHome,
    hooksDir,
    json: path.join(hooksDir, 'token-alert.json'),
    dir,
    /** The bash implementation, which also starts the Node.js one (macOS, Linux). */
    script: path.join(dir, 'token-alert.sh'),
    nodeScript: path.join(dir, 'token-alert.js'),
    runtimeFile: path.join(dir, 'runtime'),
    config: path.join(dir, 'config.env'),
    state,
    lastOk: path.join(state, 'last-ok'),
    lastError: path.join(state, 'last-error'),
    log: path.join(state, 'alerts.log'),
  };
}

/**
 * The hook files shipped with this package.
 * @param {string} root Package root (the folder that holds hook/).
 */
function bundledPaths(root) {
  return {
    script: path.join(root, 'hook', 'token-alert.sh'),
    nodeScript: path.join(root, 'hook', 'token-alert.js'),
    /** Template of the registration: event names and timeouts. */
    json: path.join(root, 'hook', 'token-alert.json'),
  };
}

/**
 * HOOK_VERSION of a hook script: `const HOOK_VERSION = <n>;` in token-alert.js, `HOOK_VERSION=<n>`
 * in token-alert.sh. 0 when there is none (0.5.0 and earlier).
 * @param {string | Buffer} text
 */
function scriptVersion(text) {
  const s = String(text);
  const m = /^const HOOK_VERSION = (\d{1,6});/m.exec(s) || /^HOOK_VERSION=(\d{1,6})\s*$/m.exec(s);
  return m ? Number(m[1]) : 0;
}

/** @param {string | Buffer} data */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** @param {string} file @returns {Buffer | null} */
function readOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/** @param {string} p */
function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * A file's first line as a whole number of seconds, or 0.
 * @param {string} file
 */
function readEpoch(file) {
  try {
    const m = /^(\d{1,15})(\.\d+)?\s*$/.exec(fs.readFileSync(file, 'utf8').split('\n')[0]);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

/**
 * The last "error: ..." line of the hook's log, read from its tail only.
 * @param {string} log
 */
function lastLoggedError(log) {
  let fd;
  try {
    fd = fs.openSync(log, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 8192);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').filter((l) => / error: /.test(l));
    const last = lines[lines.length - 1] || '';
    return last.replace(/^\S+ \S+ error: /, '').replace(/\r$/, '').slice(0, 200);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------------------------
// Runtimes

/** @param {string} p @returns {'node' | 'electron'} */
function guessKind(p) {
  return /^node(\.exe)?$/i.test(path.basename(p)) ? 'node' : 'electron';
}

// Prints what the runtime offers. ELECTRON_RUN_AS_NODE is always set for the probe, so an Electron
// binary never starts its app; plain Node ignores the variable.
const PROBE =
  "let s=false,e='';try{const w=process.emitWarning;process.emitWarning=()=>{};try{s=typeof require('node:sqlite').DatabaseSync==='function'}finally{process.emitWarning=w}}catch(x){e=String(x&&x.message||x)}" +
  'process.stdout.write(JSON.stringify({node:process.version,electron:process.versions.electron||null,sqlite:s,error:e}))';

/**
 * Starts the runtime once and checks that it can run the hook (node:sqlite present).
 * @param {Runtime} runtime
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {RuntimeCheck}
 */
function checkRuntime(runtime, opts = {}) {
  /** @type {RuntimeCheck} */
  const base = { ok: false, path: runtime.path, kind: runtime.kind || guessKind(runtime.path), node: null, electron: null, sqlite: false };
  if (!path.isAbsolute(runtime.path)) return { ...base, error: 'the runtime path must be absolute' };
  if (!isFile(runtime.path)) return { ...base, error: 'not found' };
  const r = spawnSync(runtime.path, ['-e', PROBE], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: opts.timeoutMs || 15000,
    windowsHide: true,
  });
  if (r.error) return { ...base, error: r.error.message };
  /** @type {any} */
  let info;
  try {
    info = JSON.parse(String(r.stdout).trim());
  } catch {
    return { ...base, error: `unexpected output (exit ${r.status})` };
  }
  /** @type {'node' | 'electron'} */
  const kind = info.electron ? 'electron' : 'node';
  const ok = info.sqlite === true;
  return {
    ok,
    path: runtime.path,
    kind,
    node: typeof info.node === 'string' ? info.node : null,
    electron: info.electron || null,
    sqlite: ok,
    ...(ok ? {} : { error: `node:sqlite is not available (needs Node >= 22.13)${info.error ? `: ${info.error}` : ''}` }),
  };
}

/**
 * A runtime path that survives an update of its package: a snap's numbered revision folder
 * becomes "current" (the revision folder is removed by a later refresh).
 * @param {string} file
 * @param {string} [platform]
 */
function stableRuntimePath(file, platform = process.platform) {
  if (platform !== 'linux') return file;
  const m = /^\/snap\/([^/]+)\/\d+\/(.+)$/.exec(file);
  if (!m) return file;
  const current = `/snap/${m[1]}/current/${m[2]}`;
  return isFile(current) ? current : file;
}

/**
 * The runtime the extension host itself runs on: VS Code's Electron (run as Node) or, under a
 * plain Node test runner, that Node.
 * @returns {Runtime}
 */
function ownRuntime() {
  return { path: stableRuntimePath(process.execPath), kind: process.versions.electron ? 'electron' : 'node' };
}

/**
 * Runtimes worth trying, best first: the current process (the extension host, or a new enough
 * Node), VS Code's own Electron, then every node on PATH.
 * @param {{ platform?: string, env?: Record<string, string | undefined>, execPath?: string, versions?: Record<string, string | undefined> }} [o]
 * @returns {Runtime[]}
 */
function runtimeCandidates(o = {}) {
  const platform = o.platform || process.platform;
  const env = o.env || process.env;
  const execPath = o.execPath || process.execPath;
  const versions = o.versions || process.versions;
  const p = platform === 'win32' ? path.win32 : path.posix;
  /** @type {Runtime[]} */
  const out = [];
  const add = (/** @type {string | undefined} */ file, /** @type {'node' | 'electron'} */ kind) => {
    if (file && !out.some((r) => r.path === file)) out.push({ path: file, kind });
  };
  if (versions.electron) add(execPath, 'electron');
  else if (/^node(\.exe)?$/i.test(p.basename(execPath))) add(execPath, 'node');

  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'darwin') {
    for (const app of ['Visual Studio Code.app', 'Visual Studio Code - Insiders.app']) {
      for (const root of ['/Applications', p.join(home, 'Applications')]) {
        add(p.join(root, app, 'Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)'), 'electron');
      }
    }
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA || p.join(home, 'AppData', 'Local');
    const pf = [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean);
    for (const [dir, exe] of [['Microsoft VS Code', 'Code.exe'], ['Microsoft VS Code Insiders', 'Code - Insiders.exe']]) {
      add(p.join(local, 'Programs', dir, exe), 'electron');
      for (const root of pf) add(p.join(/** @type {string} */ (root), dir, exe), 'electron');
    }
  } else {
    for (const f of ['/usr/share/code/code', '/usr/lib/code/code', '/opt/visual-studio-code/code', '/snap/code/current/usr/share/code/code', '/usr/share/code-insiders/code-insiders']) {
      add(f, 'electron');
    }
  }
  const sep = platform === 'win32' ? ';' : ':';
  for (const dir of String(env.PATH || env.Path || '').split(sep)) {
    if (dir && p.isAbsolute(dir)) add(p.join(dir, platform === 'win32' ? 'node.exe' : 'node'), 'node');
  }
  return out;
}

/**
 * The first candidate that can run the hook.
 * @param {Parameters<typeof runtimeCandidates>[0]} [o]
 * @returns {{ runtime: RuntimeCheck | null, tried: RuntimeCheck[] }}
 */
function findRuntime(o) {
  /** @type {RuntimeCheck[]} */
  const tried = [];
  for (const c of runtimeCandidates(o)) {
    if (!isFile(c.path)) continue;
    const r = checkRuntime(c);
    tried.push(r);
    if (r.ok) return { runtime: r, tried };
  }
  return { runtime: null, tried };
}

/**
 * The runtime recorded by the last install, or null.
 * @param {string} copilotHome
 * @returns {Runtime | null}
 */
function recordedRuntime(copilotHome) {
  const text = readOrNull(hookPaths(copilotHome).runtimeFile);
  if (!text) return null;
  const [file, kind] = String(text).split('\n').map((s) => s.replace(/\r$/, ''));
  if (!file) return null;
  return { path: file, kind: kind === 'node' ? 'node' : 'electron' };
}

// ---------------------------------------------------------------------------------------------
// Registration

/**
 * Event names and timeouts, from the template hook/token-alert.json.
 * @param {string} root
 * @returns {Array<[string, number]>}
 */
function hookEvents(root) {
  const t = JSON.parse(fs.readFileSync(bundledPaths(root).json, 'utf8'));
  return Object.entries(t.hooks).map(([event, entries]) => [event, Number(/** @type {any} */ (entries)[0].timeoutSec) || 10]);
}

/** A POSIX shell word. */
const shellQuote = (/** @type {string} */ s) => `'${s.replace(/'/g, "'\\''")}'`;
/** A PowerShell single-quoted string. */
const psQuote = (/** @type {string} */ s) => `'${s.replace(/'/g, "''")}'`;

/**
 * The registration Copilot CLI reads. format "exec" (default) runs without a shell; "shell" uses
 * the bash / powershell keys, for Copilot CLI versions without "exec".
 * @param {{ root: string, hookDir: string, runtime?: Runtime, platform?: string, format?: 'exec' | 'shell' }} o
 *   runtime: needed on Windows only, where the registration starts it; on macOS and Linux
 *   token-alert.sh reads the recorded runtime itself.
 */
function buildRegistration(o) {
  const platform = o.platform || process.platform;
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const script = p.join(o.hookDir, 'token-alert.js');
  const bashScript = p.join(o.hookDir, 'token-alert.sh');
  if (win && !o.runtime) throw new Error('buildRegistration: Windows needs the runtime');
  const rt = o.runtime || { path: '', kind: 'node' };
  const electron = (rt.kind || guessKind(rt.path)) === 'electron';
  /** @type {Record<string, object[]>} */
  const hooks = {};
  for (const [event, timeoutSec] of hookEvents(o.root)) {
    /** @type {Record<string, unknown>} */
    let entry;
    if (o.format === 'shell') {
      entry = win
        ? { type: 'command', powershell: `${electron ? "$env:ELECTRON_RUN_AS_NODE = '1'; " : ''}& ${psQuote(rt.path)} ${psQuote(script)} ${event}` }
        : { type: 'command', bash: `exec ${BASH} ${shellQuote(bashScript)} ${event}` };
    } else {
      entry = win
        ? { type: 'command', exec: rt.path, args: [script, event], ...(electron ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {}) }
        : { type: 'command', exec: BASH, args: [bashScript, event] };
    }
    hooks[event] = [{ ...entry, timeoutSec }];
  }
  return { version: 1, hooks };
}

// ---------------------------------------------------------------------------------------------
// Status

/**
 * @typedef {'missing' | 'outdated' | 'newer' | 'failing' | 'ok'} HookState
 * @typedef {'bash' | 'node'} HookImpl
 *
 * @typedef {Object} HookStatus
 * @property {HookState} state
 * @property {boolean} working True when the hook is installed, matches this package (or is newer) and is not failing.
 * @property {string} reason One sentence for tooltips and notifications.
 * @property {string} home Copilot CLI home that was checked.
 * @property {HookImpl} impl Which implementation runs: 'node' when a runtime is recorded, else 'bash'.
 * @property {string} nodePath The recorded runtime ('' for the bash hook).
 * @property {number} installedVersion HOOK_VERSION of the installed script (0 = none or older than 0.5.1).
 * @property {number} bundledVersion
 * @property {Runtime | null} runtime The recorded runtime, if any.
 * @property {RuntimeCheck | null} runtimeCheck Set when opts.checkRuntime started the runtime.
 * @property {SelfTest | null} selfTest Set when opts.selfTest ran the registered command.
 * @property {number} lastOk Epoch seconds of the last successful usage check, 0 = never.
 * @property {number} lastError Epoch seconds of the last logged failure, 0 = never.
 * @property {string} errorText The last logged error, if any.
 * @property {boolean} hardStopsOn config.env next to the hook turns hard stops on.
 * @property {boolean} blocking The installed preToolUse registration cannot start (its program or
 *   script is gone), so Copilot CLI denies every tool call until the hook is installed again or
 *   removed. state is 'failing' then.
 */

/**
 * Compares the installed hook with the bundled one and reads its health files. Works for either
 * implementation: a recorded runtime means the Node.js hook runs. Cheap by default (file reads
 * only); checkRuntime starts the recorded runtime once (~20-60 ms), selfTest runs the registered
 * subagentStop command once.
 * @param {{ root: string, copilotHome: string, now?: number, platform?: string, checkRuntime?: boolean, selfTest?: boolean }} opts now in epoch seconds.
 * @returns {HookStatus}
 */
function hookStatus(opts) {
  const p = hookPaths(opts.copilotHome);
  const b = bundledPaths(opts.root);
  const platform = opts.platform || process.platform;
  const win = platform === 'win32';
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const config = String(readOrNull(p.config) || '');
  // The hook's rule: the first line with a numeric value wins.
  const hardStopLine = config.split('\n').map((l) => l.replace(/\r$/, '')).find((l) => /^TOKEN_ALERT_HARD_STOP=[0-9]+(\.[0-9]+)?$/.test(l));
  const hardStopsOn = hardStopLine === 'TOKEN_ALERT_HARD_STOP=1';
  const runtime = recordedRuntime(opts.copilotHome);
  /** @type {HookImpl} */
  const impl = runtime || win ? 'node' : 'bash';
  const label = impl === 'node' ? 'Node.js' : 'bash';
  const bundledScript = fs.readFileSync(impl === 'node' ? b.nodeScript : b.script);
  const bundledVersion = scriptVersion(bundledScript);
  /** @type {Partial<HookStatus>} */
  let extra = { hardStopsOn, impl, nodePath: runtime ? runtime.path : '', runtime };
  /** @param {HookState} state @param {string} reason @returns {HookStatus} */
  const result = (state, reason) => ({
    state, reason, working: state === 'ok' || state === 'newer', home: opts.copilotHome, impl, nodePath: '',
    installedVersion: 0, bundledVersion, runtime: null, runtimeCheck: null, selfTest: null, lastOk: 0, lastError: 0, errorText: '', hardStopsOn: false, blocking: false,
    ...extra,
  });

  const scriptPath = impl === 'node' ? p.nodeScript : p.script;
  const script = readOrNull(scriptPath);
  const registrationText = readOrNull(p.json);
  /** @type {any} */
  let registered = null;
  try {
    registered = registrationText ? JSON.parse(String(registrationText)) : null;
  } catch {
    // Unreadable: treated as missing.
  }
  const anyScript = script || readOrNull(p.script) || readOrNull(p.nodeScript);

  if (!anyScript && !registered) return result('missing', `The Copilot CLI hook is not installed in ${p.hooksDir}.`);
  if (!registered) return result('missing', `The hook script is in ${p.dir}, but ${p.json} that registers it with Copilot CLI is missing or unreadable.`);
  // Before anything else: Copilot CLI denies a preToolUse call whose command cannot start.
  const gone = unstartable(registered, platform);
  if (gone) {
    extra = { ...extra, blocking: true };
    return result('failing', `${gone} Copilot CLI blocks every tool call until the hook is installed again or removed.`);
  }
  if (!script) return result('missing', `The Copilot CLI hook is registered in ${p.json}, but its script ${scriptPath} is missing.`);

  const installedVersion = scriptVersion(script);
  extra = { ...extra, installedVersion, lastOk: readEpoch(p.lastOk), lastError: readEpoch(p.lastError) };

  if (installedVersion > bundledVersion) {
    // Installed from a newer copilot-meter package: do not offer to downgrade it.
    return result('newer', `The installed hook (version ${installedVersion}) is newer than the one in this extension (version ${bundledVersion}).`);
  }
  if (sha256(script) !== sha256(bundledScript)) {
    return result('outdated', installedVersion < bundledVersion
      ? `The installed hook is version ${installedVersion || 'unknown'}; this extension ships version ${bundledVersion}.`
      : `The installed hook script differs from the one this extension ships (version ${bundledVersion}).`);
  }
  if (!win) {
    // token-alert.sh is the hook itself (bash) or what starts the Node.js hook and stands in for it.
    const what = impl === 'node' ? `The bash fallback ${p.script} of the Node.js hook` : `The hook script ${p.script}`;
    const sh = readOrNull(p.script);
    if (!sh || sha256(sh) !== sha256(fs.readFileSync(b.script))) {
      return result('outdated', `${what} is missing or differs from the one this extension ships.`);
    }
    let mode = 0;
    try {
      mode = fs.statSync(p.script).mode;
    } catch {
      // Read a moment ago; treat as not executable.
    }
    if (!(mode & 0o100)) return result('outdated', `${what} is not executable.`);
  }
  if (/\$COPILOT_HOOK_DIR/.test(String(registrationText))) {
    return result('outdated', `${p.json} uses $COPILOT_HOOK_DIR, which some Copilot CLI versions do not set; tool calls can fail there. Install the hook again.`);
  }
  if (win && !runtime) return result('outdated', `No runtime is recorded for the hook in ${p.runtimeFile}. Install the hook again.`);
  const want = (/** @type {'exec' | 'shell'} */ format) => JSON.stringify(buildRegistration({ root: opts.root, hookDir: p.dir, runtime: runtime || undefined, platform, format }));
  const actual = JSON.stringify(registered);
  if (actual !== want('exec') && actual !== want('shell')) {
    return result('outdated', `${p.json} does not match the hook registration this extension writes.`);
  }
  if (runtime && !isFile(runtime.path)) {
    return result('outdated', win
      ? `The hook's runtime ${runtime.path} is gone, so the hook cannot run. Install the hook again.`
      : `The hook's runtime ${runtime.path} is gone, so the hook runs its bash version. Install the hook again.`);
  }
  const runtimeFailed = runtime && !win ? readEpoch(path.join(p.state, 'runtime-failed')) : 0;
  if (runtimeFailed && now - runtimeFailed <= FAILING_WINDOW_SEC) {
    return result('outdated', `The hook's runtime ${runtime?.path} failed to run the hook at ${new Date(runtimeFailed * 1000).toLocaleString()}, so the bash version ran instead. Install the hook again.`);
  }
  if (opts.checkRuntime && runtime) {
    const runtimeCheck = checkRuntime(runtime);
    extra = { ...extra, runtimeCheck };
    if (!runtimeCheck.ok) return result('outdated', `The hook's runtime ${runtime.path} cannot run the hook: ${runtimeCheck.error}. Install the hook again.`);
  }
  if (opts.selfTest) {
    const st = selfTest(opts.copilotHome);
    extra = { ...extra, selfTest: st };
    if (!st.ok) return result('failing', `The installed hook does not run: ${st.error}`);
  }

  const { lastOk = 0, lastError = 0 } = extra;
  if (lastError > lastOk && now - lastError <= FAILING_WINDOW_SEC) {
    const errorText = lastLoggedError(p.log);
    extra = { ...extra, errorText };
    const at = new Date(lastError * 1000).toLocaleString();
    return result('failing', `The hook could not check usage at ${at}${errorText ? `: ${errorText}` : ''}. No successful check since.`);
  }
  return result('ok', `The Copilot CLI hook (version ${installedVersion}, ${label}) is installed in ${p.hooksDir}.`);
}

/**
 * Why the installed preToolUse registration cannot start, or '' when it can (or the paths cannot
 * be read off it). File checks only, from the registration on disk, not from what this version
 * would write: the program an `exec` entry names, the script it is given, or the single-quoted
 * program and script of a `bash` / `powershell` entry as buildRegistration writes them.
 * @param {any} registered
 * @param {string} platform
 * @returns {string}
 */
function unstartable(registered, platform) {
  const win = platform === 'win32';
  const entries = registered?.hooks?.preToolUse;
  if (!Array.isArray(entries)) return '';
  /** @param {string} f */
  const runnable = (f) => {
    if (!isFile(f)) return false;
    if (win) return true;
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  /** @param {string} f */
  const concrete = (f) => typeof f === 'string' && f !== '' && !/\$|%/.test(f) && (path.isAbsolute(f) || path.win32.isAbsolute(f));
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    /** @type {string[]} */
    let paths = [];
    if (typeof e.exec === 'string') {
      paths = [e.exec, ...(Array.isArray(e.args) && typeof e.args[0] === 'string' ? [e.args[0]] : [])];
    } else if (win && typeof e.powershell === 'string') {
      const m = /& '((?:[^']|'')*)' '((?:[^']|'')*)'/.exec(e.powershell);
      if (m) paths = [m[1], m[2]].map((x) => x.replace(/''/g, "'"));
    } else if (!win && typeof e.bash === 'string') {
      const m = /^exec (\/\S+) '((?:[^']|'\\'')*)'/.exec(e.bash);
      if (m) paths = [m[1], m[2].replace(/'\\''/g, "'")];
    }
    const [program, script] = paths;
    if (concrete(program) && !runnable(program)) return `The program the hook registration starts, ${program}, is missing or not executable.`;
    if (script !== undefined && concrete(script) && !isFile(script)) return `The script the hook registration starts, ${script}, is missing.`;
  }
  return '';
}

/**
 * Runs the registered subagentStop command once with an empty payload, exactly as Copilot CLI
 * would: proves that the registration, token-alert.sh, the runtime and the script fit together.
 * subagentStop without an agent id changes nothing and shows nothing.
 * @param {string} copilotHome
 * @returns {SelfTest}
 */
function selfTest(copilotHome) {
  const p = hookPaths(copilotHome);
  /** @type {any} */
  let reg;
  try {
    reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  } catch (err) {
    return { ok: false, ms: 0, error: `registration unreadable: ${err instanceof Error ? err.message : err}` };
  }
  const e = reg?.hooks?.subagentStop?.[0];
  if (!e || (typeof e.exec !== 'string' && typeof e.bash !== 'string' && typeof e.powershell !== 'string')) {
    return { ok: false, ms: 0, error: 'registration has no subagentStop command' };
  }
  const started = Date.now();
  let r;
  if (typeof e.exec === 'string') {
    r = spawnSync(e.exec, Array.isArray(e.args) ? e.args : [], { input: '{}', env: { ...process.env, ...(e.env || {}) }, encoding: 'utf8', timeout: 15000, windowsHide: true });
  } else if (process.platform === 'win32') {
    r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', e.powershell], { input: '{}', encoding: 'utf8', timeout: 15000, windowsHide: true });
  } else {
    r = spawnSync('/bin/sh', ['-c', e.bash], { input: '{}', encoding: 'utf8', timeout: 15000 });
  }
  const ms = Date.now() - started;
  if (r.error) return { ok: false, ms, error: r.error.message };
  if (r.status !== 0) return { ok: false, ms, error: `exit ${r.status}${r.stderr ? `: ${String(r.stderr).trim().slice(0, 300)}` : ''}` };
  // token-alert.sh stands in for a recorded runtime that fails, and notes it here.
  if (readEpoch(path.join(p.state, 'runtime-failed')) >= Math.floor(started / 1000)) {
    return { ok: false, ms, error: 'the recorded runtime failed, so the bash version of the hook ran instead' };
  }
  return { ok: true, ms };
}

/**
 * Copilot CLI homes other than `copilotHome` where the hook is registered. config.env is written
 * next to the hook in `copilotHome` only, so a hook found elsewhere runs on its defaults.
 * @param {string} copilotHome
 * @param {string[]} candidates
 */
function otherInstalls(copilotHome, candidates) {
  const self = path.resolve(copilotHome);
  const seen = new Set([self]);
  /** @type {string[]} */
  const found = [];
  for (const c of candidates) {
    if (!c) continue;
    const home = path.resolve(c);
    if (seen.has(home)) continue;
    seen.add(home);
    if (fs.existsSync(hookPaths(home).json)) found.push(home);
  }
  return found;
}

// ---------------------------------------------------------------------------------------------
// Install and removal

/** @param {number} ms */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Writes through a temp name and a rename: a hook that is running keeps reading the old file, and
 * a new session never sees a half-written one. On Windows a rename onto a file another process
 * holds open fails for a moment; it is retried briefly.
 * @param {string} to
 * @param {string | Buffer} data
 * @param {number} mode
 */
function writeAtomic(to, data, mode) {
  const tmp = `${to}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.chmodSync(tmp, mode);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, to);
        break;
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if (attempt >= 10 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
        sleepSync(100);
      }
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * @typedef {Object} InstallResult
 * @property {boolean} ok
 * @property {string} message One sentence for the CLI and notifications.
 * @property {string} hooksDir
 * @property {HookImpl} impl The implementation that was (or would have been) installed.
 * @property {string} nodePath The runtime the Node.js hook runs with ('' for the bash hook).
 * @property {RuntimeCheck | null} runtime The runtime the hook was (or would have been) installed with.
 * @property {RuntimeCheck[]} tried Every runtime that was checked.
 * @property {number} version HOOK_VERSION that was installed.
 * @property {number} previousVersion HOOK_VERSION that was there before (0 = none).
 * @property {SelfTest | null} selfTest
 */

/**
 * Installs or updates the hook. state/ and config.env are kept. Both scripts are copied (on
 * Windows only token-alert.js); files first, registration last, so a session that starts in
 * between never finds a hook whose command does not exist yet.
 * @param {{ root: string, copilotHome: string, impl?: HookImpl | 'keep', runtime?: Runtime, platform?: string, format?: 'exec' | 'shell', selfTest?: boolean, requiredBins?: string[] }} opts
 *   impl: 'node' (default) runs token-alert.js with `runtime` (the extension passes its own),
 *   or with the first of runtimeCandidates() that works; 'bash' runs token-alert.sh alone (macOS
 *   and Linux; needs requiredBins, default /usr/bin/sqlite3); 'keep' keeps a recorded runtime that
 *   still works and otherwise installs as 'node' (the extension's update: a runtime chosen with
 *   the CLI stays). selfTest (default true) runs the registered command once afterwards.
 * @returns {InstallResult}
 */
function installHook(opts) {
  const p = hookPaths(opts.copilotHome);
  const b = bundledPaths(opts.root);
  const platform = opts.platform || process.platform;
  const win = platform === 'win32';
  const previousVersion = scriptVersion(readOrNull(p.nodeScript) || readOrNull(p.script) || '');
  const version = scriptVersion(fs.readFileSync(b.nodeScript));
  const want = opts.impl || 'node';
  /** @type {RuntimeCheck | null} */
  let runtime = null;
  /** @type {RuntimeCheck[]} */
  let tried = [];
  /** @param {HookImpl} impl */
  const base = (impl) => ({ hooksDir: p.hooksDir, impl, nodePath: runtime && runtime.ok ? runtime.path : '', runtime, tried, version, previousVersion, selfTest: null });

  if (want === 'bash') {
    if (win) return { ...base('bash'), ok: false, message: 'The bash hook does not run on Windows; install the Node.js hook.' };
    for (const bin of opts.requiredBins ?? REQUIRED_BINS) {
      if (!isFile(bin)) return { ...base('bash'), ok: false, message: `The bash hook needs ${bin}, which was not found.` };
    }
  } else {
    const recorded = want === 'keep' ? recordedRuntime(opts.copilotHome) : null;
    const kept = recorded ? checkRuntime(recorded) : null;
    if (kept && kept.ok) {
      runtime = kept;
      tried = [kept];
    } else if (opts.runtime) {
      runtime = checkRuntime(opts.runtime);
      tried = kept ? [kept, runtime] : [runtime];
    } else {
      const found = findRuntime({ platform });
      runtime = found.runtime;
      tried = kept ? [kept, ...found.tried] : found.tried;
    }
    if (!runtime || !runtime.ok) {
      const last = tried[tried.length - 1];
      const why = last && last.error ? ` (${last.path}: ${last.error})` : '';
      const alt = win ? '' : ' Or install the bash hook (copilot-meter install-hook --bash).';
      return { ...base('node'), ok: false, message: `No runtime with node:sqlite was found${why}. Install Node.js 22.13 or later, or VS Code 1.101 or later, or pass the runtime path.${alt}` };
    }
  }
  /** @type {HookImpl} */
  const impl = runtime ? 'node' : 'bash';
  const done = base(impl);
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    fs.rmSync(path.join(p.dir, TEST_OVERRIDES), { force: true });
    writeAtomic(p.nodeScript, fs.readFileSync(b.nodeScript), 0o644);
    if (!win) writeAtomic(p.script, fs.readFileSync(b.script), 0o755);
    else fs.rmSync(p.script, { force: true });
    if (runtime) writeAtomic(p.runtimeFile, `${runtime.path}\n${runtime.kind}\n`, 0o644);
    else fs.rmSync(p.runtimeFile, { force: true });
    // A failure of the runtime recorded before says nothing about this one.
    for (const f of ['runtime-failed', 'runtime-failed-logged', 'runtime-missing']) fs.rmSync(path.join(p.state, f), { force: true });
    const reg = buildRegistration({ root: opts.root, hookDir: p.dir, runtime: runtime || undefined, platform, format: opts.format });
    writeAtomic(p.json, `${JSON.stringify(reg, null, 2)}\n`, 0o644);
  } catch (err) {
    return { ...done, ok: false, message: `Could not install the hook into ${p.hooksDir}: ${err instanceof Error ? err.message : err}` };
  }
  const how = runtime ? `Node.js hook, run with ${runtime.path}` : 'bash hook';
  const message = `Installed the token-alert hook (version ${version}, ${how}) into ${p.hooksDir}.`;
  if (opts.selfTest !== false && platform === process.platform) {
    const st = selfTest(opts.copilotHome);
    if (!st.ok) return { ...done, ok: false, selfTest: st, message: `The hook was installed into ${p.hooksDir} but does not run: ${st.error}` };
    return { ...done, ok: true, selfTest: st, message };
  }
  return { ...done, ok: true, message };
}

/**
 * Removes the hook, its state/ and config.env. Registration first, so no session finds a
 * registered hook without its script.
 * @param {{ copilotHome: string }} opts
 * @returns {{ existed: boolean, hooksDir: string }}
 */
function uninstallHook(opts) {
  const p = hookPaths(opts.copilotHome);
  const existed = fs.existsSync(p.json) || fs.existsSync(p.dir);
  fs.rmSync(p.json, { force: true });
  fs.rmSync(p.dir, { recursive: true, force: true });
  return { existed, hooksDir: p.hooksDir };
}

// ---------------------------------------------------------------------------------------------
// config.env and the shared pause

/**
 * A number as the hook's config reader accepts it: plain digits with an optional fraction, never
 * exponent notation.
 * @param {unknown} v
 */
function plainNumber(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '0';
  const clamped = Math.min(n, 1e15);
  return Number.isInteger(clamped) ? String(clamped) : clamped.toFixed(9).replace(/\.?0+$/, '');
}

/**
 * The text of config.env for the given settings. Only numeric values are written; the hook
 * ignores every other line.
 * @param {Record<string, any>} cfg Settings by key (see settings.js).
 * @param {number} pausedUntil Epoch seconds until which hard stops are paused (0 = not paused).
 * @param {{ month: number, day: number, date: number }} [chat] VS Code Chat spend (chat-budget.js).
 */
function hookConfigText(cfg, pausedUntil, chat = { month: 0, day: 0, date: 0 }) {
  const flag = (/** @type {boolean} */ v) => (v ? 1 : 0);
  const lines = {
    TOKEN_ALERT_MONTHLY_BUDGET: cfg.monthlyBudget,
    TOKEN_ALERT_USD_PER_CREDIT: cfg.usdPerCredit,
    TOKEN_ALERT_WORKDAYS: cfg.workdays,
    TOKEN_ALERT_CYCLE_START_DAY: cfg.billingCycleStartDay,
    TOKEN_ALERT_THROTTLE_SEC: Math.round(cfg.hookThrottleSeconds),
    TOKEN_ALERT_SYSTEM_ALERTS: flag(cfg.hookSystemAlerts),
    TOKEN_ALERT_POPUPS: flag(cfg.hookPopups),
    TOKEN_ALERT_MAX_EFFORT_NOTICE: flag(cfg.hookMaxEffortNotice),
    TOKEN_ALERT_SESSION_SUMMARY: flag(cfg.hookSessionSummary),
    TOKEN_ALERT_HARD_STOP: flag(cfg.hardStopEnabled),
    TOKEN_ALERT_HARD_STOP_SESSION: cfg.hardStopSessionCredits,
    TOKEN_ALERT_HARD_STOP_DAY: cfg.hardStopDailyCredits,
    TOKEN_ALERT_HARD_STOP_MONTH: cfg.hardStopMonthlyCredits,
    TOKEN_ALERT_HARD_STOP_MAX_EFFORT: flag(cfg.hardStopMaxEffort),
    TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL: Math.floor(pausedUntil),
    TOKEN_ALERT_HARD_STOP_ASK: flag(cfg.hardStopAskToContinue),
    TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS: cfg.usdPerCredit > 0 ? Math.round(cfg.hardStopRepeatUsd / cfg.usdPerCredit) : 0,
    TOKEN_ALERT_HARD_STOP_FAIL_CLOSED: flag(cfg.hardStopFailClosed),
    TOKEN_ALERT_CHAT_MONTH: chat.month,
    TOKEN_ALERT_CHAT_DAY: chat.day,
    TOKEN_ALERT_CHAT_DATE: chat.date,
  };
  return `${Object.entries(lines).map(([k, v]) => `${k}=${plainNumber(v)}`).join('\n')}\n`;
}

/**
 * Writes config.env next to an installed hook when its content differs, through a temp file and a
 * rename so a hook never reads a half-written file. Does nothing when the hook is not installed.
 * @param {string} copilotHome
 * @param {string} text
 * @returns {'written' | 'unchanged' | 'no-hook'}
 */
function writeHookConfigFile(copilotHome, text) {
  const p = hookPaths(copilotHome);
  if (!fs.existsSync(p.dir)) return 'no-hook';
  try {
    if (fs.readFileSync(p.config, 'utf8') === text) return 'unchanged';
  } catch {
    // Missing: write it.
  }
  writeAtomic(p.config, text, 0o600);
  return 'written';
}

/**
 * The hard-stop pause, shared by every VS Code window through one file in the extension's global
 * storage. Each window used to keep its own copy in memory and could write a stale value back.
 * @param {string} file
 * @returns {number | null} Epoch seconds (0 = not paused), or null when the file does not exist.
 */
function readPause(file) {
  try {
    const m = /^(\d{1,15})\s*$/.exec(fs.readFileSync(file, 'utf8'));
    return m ? Number(m[1]) : 0;
  } catch {
    return null;
  }
}

/**
 * @param {string} file
 * @param {number} until Epoch seconds, 0 to resume.
 */
function writePause(file, until) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${Math.max(0, Math.floor(until))}\n`, 0o644);
}

module.exports = {
  FAILING_WINDOW_SEC,
  TEST_OVERRIDES,
  REQUIRED_BINS,
  BASH,
  shellQuote,
  defaultCopilotHome,
  hookPaths,
  bundledPaths,
  scriptVersion,
  hookEvents,
  runtimeCandidates,
  checkRuntime,
  findRuntime,
  ownRuntime,
  stableRuntimePath,
  recordedRuntime,
  buildRegistration,
  hookStatus,
  selfTest,
  otherInstalls,
  installHook,
  uninstallHook,
  plainNumber,
  hookConfigText,
  writeHookConfigFile,
  readPause,
  writePause,
};
