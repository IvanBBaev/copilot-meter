// SPDX-License-Identifier: GPL-3.0-only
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
 *   hooks/token-alert/token-alert.cmd the Windows launcher: starts token-alert.js, and lets the
 *                                     tool call through when its runtime is gone
 *   hooks/token-alert/runtime         absolute runtime path (line 1) and "node" | "electron" (line 2);
 *                                     absent for the bash hook (`install-hook --bash`)
 *   hooks/token-alert/config.env      settings, written by the extension (kept on install)
 *   hooks/token-alert/state/          hook state, health files and alerts.log (kept on install)
 *
 * A Copilot session keeps the registration it started with, and Copilot CLI denies every tool call
 * whose hook command cannot start. So removal leaves scripts of the same names that do nothing
 * (STUBS), for the sessions that are still open; nothing else of the hook stays.
 *
 * The two implementations behave the same and share config.env and state/, so either can take
 * over from the other at any time. The Node.js hook needs a runtime with node:sqlite: Node >= 22.13,
 * or VS Code's Electron started with ELECTRON_RUN_AS_NODE=1. The extension installs it with its own
 * runtime (process.execPath); the CLI searches for one (runtimeCandidates). The bash hook needs
 * /usr/bin/sqlite3.
 *
 * Some Copilot CLI versions (1.0.67 was tested) set no environment variable for the hooks
 * directory, so the registration holds absolute paths resolved at install time.
 *
 * Two programs read it: Copilot CLI (also behind "Copilot" sessions in VS Code) and the Local agent
 * of VS Code Chat. The second (read in VS Code 1.151) takes only shell commands and drops an entry
 * with "exec"; Copilot CLI refuses an entry with "exec" and any shell command. So the entries use
 * "bash" on macOS and Linux and "powershell" on Windows, one entry per event: each program runs it
 * once. bash runs token-alert.sh, which starts the recorded runtime, or, when that has gone away,
 * enforces the same limits itself. PowerShell runs token-alert.cmd. The launchers exist because
 * Copilot CLI denies every tool call when the command fails, and the recorded runtime can
 * disappear. For the same reason Windows without PowerShell 7, which Copilot CLI starts for
 * "powershell", keeps an "exec" entry (cmd.exe and token-alert.cmd), and preToolUse has a second,
 * "powershell" entry for VS Code's Local agent alone: see VSCODE_ONLY and CHAT_STOP_EXPIRES.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const paths = require('./paths');
const { usdToCredits } = require('./settings-migration');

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

/** The Copilot CLI home: $COPILOT_HOME ("~" expanded, a relative value ignored) or ~/.copilot. */
function defaultCopilotHome() {
  return paths.copilotDir();
}

/**
 * Whether a Copilot CLI home belongs to a WSL distribution seen from Windows. A hook installed there
 * from Windows would name Windows programs, which Copilot CLI inside WSL cannot start as such.
 * @param {string} copilotHome
 * @param {string} [platform]
 */
function isWslHome(copilotHome, platform = process.platform) {
  if (platform !== 'win32') return false;
  if (paths.isWslPath(copilotHome)) return true;
  try {
    // A mapped drive or a link into WSL.
    return paths.isWslPath(fs.realpathSync.native(copilotHome));
  } catch {
    return false;
  }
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
    /** What the registration starts on Windows. */
    launcher: path.join(dir, 'token-alert.cmd'),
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
    launcher: path.join(root, 'hook', 'token-alert.cmd'),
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
 * When a launcher last wrote a mark file: its content (token-alert.sh), or the file's own time
 * (token-alert.cmd has no epoch clock). 0 when there is none.
 * @param {string} file
 */
function markedAt(file) {
  const at = readEpoch(file);
  if (at) return at;
  try {
    return Math.floor(fs.statSync(file).mtimeMs / 1000);
  } catch {
    return 0;
  }
}

/** The launcher as installed: always with CRLF, which cmd.exe needs to find its labels. @param {string} file */
function launcherText(file) {
  return Buffer.from(fs.readFileSync(file, 'latin1').replace(/\r?\n/g, '\r\n'), 'latin1');
}

/** In every script that removal leaves behind; no hook script contains it. */
const STUB_MARK = 'copilot-spend-guard: hook removed';
const STUB_WHY = 'This does nothing. Copilot sessions that were open when the hook was removed still call it. Delete this folder once they are closed.';

/** What removal leaves under each script name: reads the payload, allows, exits 0. ASCII only. */
const STUBS = {
  'token-alert.sh': `#!/bin/bash\n# ${STUB_MARK}\n# ${STUB_WHY}\n[ -t 0 ] || /bin/cat >/dev/null 2>&1\nexit 0\n`,
  'token-alert.js': `// ${STUB_MARK}\n// ${STUB_WHY}\nprocess.stdin.on('error', () => {}).resume();\n`,
  'token-alert.cmd': `@echo off\r\nrem ${STUB_MARK}\r\nrem ${STUB_WHY}\r\n"%SystemRoot%\\System32\\findstr.exe" "^" >nul 2>nul\r\nexit /b 0\r\n`,
};

/** A hook script, or null when it is missing or only what removal leaves. @param {string} file */
function readScript(file) {
  const text = readOrNull(file);
  return text && !text.includes(STUB_MARK) ? text : null;
}

/**
 * Whether the hook was removed from this home and only the scripts for open sessions are left. The
 * folder exists then, but nothing in it reads config.env or state/.
 * @param {string} copilotHome
 */
function hookRemoved(copilotHome) {
  const p = hookPaths(copilotHome);
  const scripts = [p.script, p.nodeScript, p.launcher];
  return !fs.existsSync(p.json) && scripts.some((f) => readOrNull(f)) && !scripts.some((f) => readScript(f));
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
    ...(ok ? {} : { error: `node:sqlite is not available (needs Node.js 22.13 or later, on the 23 line 23.4 or later)${info.error ? `: ${info.error}` : ''}` }),
  };
}

/**
 * A runtime path that survives an update of its package: a snap's numbered revision folder
 * becomes "current" (the revision folder is removed by a later refresh). fnm puts a link per shell
 * on PATH (fnm_multishells/<id>) that goes away with the shell: the real file is used instead.
 * Lasting links (nvm-windows' nodejs folder, Homebrew) are kept.
 * @param {string} file
 * @param {string} [platform]
 */
function stableRuntimePath(file, platform = process.platform) {
  if (/[\\/]fnm_multishells[\\/]/i.test(file)) {
    try {
      return fs.realpathSync.native(file);
    } catch {
      return file;
    }
  }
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
/** A PowerShell single-quoted string. PowerShell ends one at a typographic quote, too. */
const psQuote = (/** @type {string} */ s) => `'${s.replace(/['\u2018-\u201b]/g, '$&$&')}'`;

/** A program in System32 by absolute path. @param {string[]} parts */
function system32(...parts) {
  const root = process.env.SystemRoot || '';
  return path.win32.join(path.win32.isAbsolute(root) ? root : 'C:\\Windows', 'System32', ...parts);
}

/**
 * The matcher of an entry meant for VS Code's Local agent alone. Copilot CLI (1.0.125 was tested)
 * runs an entry with a matcher only for the tools whose whole name it matches, and no tool has this
 * name; the Local agent (read in VS Code 1.151) ignores matchers. For preToolUse only: Copilot CLI
 * ignores the matcher of events without a tool. The entry uses "powershell", not "windows": Copilot
 * CLI 1.0.125 takes "windows" as a command of its own, and 1.0.67 does not know it.
 */
const VSCODE_ONLY = 'token-alert-vscode-local-agent-only';
/**
 * Set by that entry's command. The Local agent has no userPromptSubmitted command in such a
 * registration, so a new prompt cannot lift a Stop chosen in chat: the hook lets it end after a few
 * minutes instead (stopHeld in token-alert.js).
 */
const CHAT_STOP_EXPIRES = "$env:TOKEN_ALERT_CHAT_STOP_EXPIRES = '1'; ";

/** Whether PowerShell 7, which Copilot CLI starts for a "powershell" hook, is on PATH. */
function hasPwsh() {
  return String(process.env.PATH || '').split(';').some((dir) => {
    try {
      // lstat: the Microsoft Store version is a link that cannot be followed.
      return dir !== '' && !fs.lstatSync(path.win32.join(dir, 'pwsh.exe')).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * The command VS Code's Local agent takes from a hook entry, by the rules of its parser ('' = it
 * drops the entry).
 * @param {any} entry
 * @param {string} platform
 * @returns {string}
 */
function vscodeCommand(entry, platform) {
  if (!entry || entry.type !== 'command') return '';
  const keys = platform === 'win32' ? ['windows', 'powershell'] : [platform === 'darwin' ? 'osx' : 'linux', 'bash'];
  for (const k of [...keys, 'command']) if (typeof entry[k] === 'string' && entry[k]) return entry[k];
  return '';
}

/**
 * Whether `cmd.exe /c call <launcher> <event>` finds the launcher. Whoever starts the process puts
 * quotes around an argument only when it holds white space, so in a path without any, characters
 * such as & would end the command. `call` expands %NAME% and doubles ^ even inside quotes.
 * @param {string} launcher
 */
function cmdCanCall(launcher) {
  if (/[%^"]/.test(launcher)) return false;
  return /[ \t]/.test(launcher) || !/[&|<>(),;=]/.test(launcher);
}

/**
 * The registration Copilot CLI and VS Code Chat read. format "shell" (default) uses the bash /
 * powershell keys; "exec" is for Windows without PowerShell 7 (see the top of this file), where
 * preToolUse has a second entry that only VS Code's Local agent runs (VSCODE_ONLY). A Windows
 * home whose path cmd.exe cannot take (cmdCanCall) is registered without the launcher: the runtime
 * runs token-alert.js directly.
 * @param {{ root: string, hookDir: string, runtime?: Runtime, platform?: string, format?: 'exec' | 'shell' }} o
 *   runtime: needed on Windows only, where the registration names it; on macOS and Linux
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
  const launcher = p.join(o.hookDir, 'token-alert.cmd');
  const launch = win && cmdCanCall(launcher);
  // The runtime travels in the environment: cmd.exe never parses its path.
  const env = { ...(launch ? { TOKEN_ALERT_RUNTIME: rt.path } : {}), ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
  const psEnv = Object.entries(env).map(([k, v]) => `$env:${k} = ${psQuote(v)}; `).join('');
  /** @type {Record<string, object[]>} */
  const hooks = {};
  for (const [event, timeoutSec] of hookEvents(o.root)) {
    // The program inherits stdin. Passed on with "$input |", the UTF-8 payload is decoded in the
    // console's code page first, which breaks every folder name and prompt that is not ASCII; only
    // using $input makes PowerShell read stdin at all. PowerShell does not wait for a GUI program
    // (Code.exe) unless its output is piped; cmd.exe does. Only then is it piped: PowerShell waits for
    // the end of the pipe, which a popup the hook leaves behind holds open until it is closed.
    // exit 0: a failure to start anything must not deny the tool call.
    const powershell = `${psEnv}& ${launch ? `${psQuote(launcher)} ${event}` : `${psQuote(rt.path)} ${psQuote(script)} ${event}${electron ? ' | Write-Output' : ''}`}; exit 0`;
    /** @type {Record<string, unknown>} */
    let entry;
    if (o.format !== 'exec') {
      entry = win
        ? { type: 'command', powershell }
        : { type: 'command', bash: `exec ${BASH} ${shellQuote(bashScript)} ${event}` };
    } else {
      entry = win
        ? { type: 'command', ...(launch ? { exec: system32('cmd.exe'), args: ['/d', '/v:off', '/c', 'call', launcher, event] } : { exec: rt.path, args: [script, event] }), ...(Object.keys(env).length ? { env } : {}) }
        : { type: 'command', exec: BASH, args: [bashScript, event] };
    }
    hooks[event] = [{ ...entry, timeoutSec }];
    if (win && o.format === 'exec' && event === 'preToolUse') hooks[event].push({ type: 'command', matcher: VSCODE_ONLY, powershell: CHAT_STOP_EXPIRES + powershell, timeoutSec });
  }
  return { version: 1, hooks };
}

/**
 * Whether two registrations are the same. On Windows, text is compared without regard to case or
 * the kind of slash: the same folder can be spelled in several ways.
 * @param {any} a
 * @param {any} b
 * @param {boolean} win
 * @returns {boolean}
 */
function sameRegistration(a, b, win) {
  if (typeof a === 'string' && typeof b === 'string') {
    const key = (/** @type {string} */ s) => (win ? s.replace(/\//g, '\\').toLowerCase() : s);
    return key(a) === key(b);
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return a === b;
  const keys = Object.keys(a);
  return Array.isArray(a) === Array.isArray(b) && keys.length === Object.keys(b).length
    && keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameRegistration(a[k], b[k], win));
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
 * @param {{ root: string, copilotHome: string, now?: number, platform?: string, checkRuntime?: boolean, selfTest?: boolean, pwsh?: boolean }} opts now in epoch seconds.
 *   pwsh: whether PowerShell 7 is there (default: looked up on PATH; Windows only).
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
  const script = readScript(scriptPath);
  const registrationText = readOrNull(p.json);
  /** @type {any} */
  let registered = null;
  try {
    registered = registrationText ? JSON.parse(String(registrationText)) : null;
  } catch {
    // Unreadable: treated as missing.
  }
  const anyScript = script || readScript(p.script) || readScript(p.nodeScript);
  /** The health files, for a hook with nothing else wrong. @param {string} okReason */
  const health = (okReason) => {
    const { lastOk = 0, lastError = 0 } = extra;
    if (lastError > lastOk && now - lastError <= FAILING_WINDOW_SEC) {
      const errorText = lastLoggedError(p.log);
      extra = { ...extra, errorText };
      const at = new Date(lastError * 1000).toLocaleString();
      return result('failing', `The hook could not check usage at ${at}${errorText ? `: ${errorText}` : ''}. No successful check since.`);
    }
    return result('ok', okReason);
  };

  if (isWslHome(opts.copilotHome, platform)) {
    // The hook there is a Linux one: its paths mean nothing here, so only its files are compared.
    if (!registered || !anyScript) return result('missing', `The Copilot CLI hook is not installed in ${p.hooksDir}. ${WSL_HINT}`);
    if (namesWindowsProgram(registered)) {
      extra = { ...extra, blocking: true };
      return result('failing', `${p.json} starts a Windows program, but Copilot CLI in this home runs inside WSL, where that can block every tool call. Remove the hook. ${WSL_HINT}`);
    }
    const linuxScript = readOrNull(p.script) || anyScript;
    const installedVersion = scriptVersion(linuxScript);
    extra = { ...extra, impl: runtime ? 'node' : 'bash', installedVersion, lastOk: readEpoch(p.lastOk), lastError: readEpoch(p.lastError) };
    if (installedVersion < bundledVersion) return result('outdated', `The hook installed inside WSL is version ${installedVersion || 'unknown'}; this extension ships version ${bundledVersion}. ${WSL_HINT}`);
    return health(`The Copilot CLI hook (version ${installedVersion}) is installed inside WSL in ${p.hooksDir}. Run \`copilot-meter hook-status\` there to check that it starts.`);
  }

  if (!anyScript && !registered) return result('missing', `The Copilot CLI hook is not installed in ${p.hooksDir}.${hookRemoved(opts.copilotHome) ? ` ${leftoverText(p.dir)}` : ''}`);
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
  } else {
    const launcher = readOrNull(p.launcher);
    if (!launcher || sha256(launcher) !== sha256(launcherText(b.launcher))) {
      return result('outdated', `The launcher ${p.launcher} of the hook is missing or differs from the one this extension ships. Install the hook again.`);
    }
  }
  if (/\$COPILOT_HOOK_DIR/.test(String(registrationText))) {
    return result('outdated', `${p.json} uses $COPILOT_HOOK_DIR, which some Copilot CLI versions do not set; tool calls can fail there. Install the hook again.`);
  }
  if (win && !runtime) return result('outdated', `No runtime is recorded for the hook in ${p.runtimeFile}. Install the hook again.`);
  const matches = (/** @type {'exec' | 'shell'} */ format) =>
    sameRegistration(registered, buildRegistration({ root: opts.root, hookDir: p.dir, runtime: runtime || undefined, platform, format }), win);
  const shell = matches('shell');
  const pwsh = !win || (opts.pwsh ?? hasPwsh());
  if (shell && !pwsh) {
    return result('outdated', `${p.json} registers a PowerShell command, but PowerShell 7 (pwsh.exe) was not found; without it Copilot CLI can block every tool call. Install PowerShell 7, or install the hook again.`);
  }
  if (!shell && pwsh && Object.values(registered.hooks || {}).flat().some((/** @type {any} */ e) => e && typeof e.exec === 'string')) {
    return result('outdated', `${p.json} registers the hook with "exec", which Local agent sessions in VS Code ignore: there the hook runs before tool calls at most, or not at all. Install the hook again.`);
  }
  if (!shell && !(win && matches('exec'))) {
    return result('outdated', `${p.json} does not match the hook registration this extension writes.`);
  }
  if (runtime && !isFile(runtime.path)) {
    return result('outdated', win
      ? `The hook's runtime ${runtime.path} is gone, so the hook does not run: no warnings, and no hard stops unless they fail closed. Install the hook again.`
      : `The hook's runtime ${runtime.path} is gone, so the hook runs its bash version. Install the hook again.`);
  }
  const runtimeFailed = runtime ? markedAt(path.join(p.state, 'runtime-failed')) : 0;
  if (runtimeFailed && now - runtimeFailed <= FAILING_WINDOW_SEC) {
    return result('outdated', `The hook's runtime ${runtime?.path} failed to run the hook at ${new Date(runtimeFailed * 1000).toLocaleString()}, so ${win ? 'the hook did not run' : 'the bash version ran instead'}. Install the hook again.`);
  }
  if (opts.checkRuntime && runtime) {
    const runtimeCheck = checkRuntime(runtime);
    extra = { ...extra, runtimeCheck };
    if (!runtimeCheck.ok) return result('outdated', `The hook's runtime ${runtime.path} cannot run the hook: ${runtimeCheck.error}. Install the hook again.`);
  }
  if (opts.selfTest) {
    const st = selfTest(opts.copilotHome, { platform });
    extra = { ...extra, selfTest: st };
    if (!st.ok) return result('failing', `The installed hook does not run: ${st.error}`);
  }

  return health(`The Copilot CLI hook (version ${installedVersion}, ${label}) is installed in ${p.hooksDir}.${shell ? '' : ` ${NO_PWSH}`}`);
}

/** The limit of an "exec" registration. */
const NO_PWSH = 'PowerShell 7 (pwsh.exe) was not found, so in Local agent sessions in VS Code the hook runs only before tool calls (hard stops work); for the other events install PowerShell 7 and then the hook again.';

/** What to do about a home inside WSL. */
const WSL_HINT = 'This Copilot CLI home is inside WSL, where the hook cannot be installed from Windows: run `copilot-meter install-hook` inside WSL.';

/**
 * Whether a registration names a Windows program (a drive or UNC path, an .exe, PowerShell only).
 * @param {any} registered
 */
function namesWindowsProgram(registered) {
  return Object.values(registered?.hooks || {}).flat().some((/** @type {any} */ e) => e && typeof e === 'object'
    && (typeof e.exec === 'string' ? /^[A-Za-z]:|^\\\\|\.exe$/i.test(e.exec) : typeof e.powershell === 'string' && typeof e.bash !== 'string'));
}

/**
 * Why the installed preToolUse registration cannot start, or '' when it can (or the paths cannot
 * be read off it). File checks only, from the registration on disk, not from what this version
 * would write: the program an `exec` entry names, the script it is given (the launcher after
 * `call` for cmd.exe), or the single-quoted program and script of a `bash` / `powershell` entry as
 * buildRegistration writes them.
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
    // An entry Copilot CLI never starts cannot block it.
    if (!e || typeof e !== 'object' || e.matcher === VSCODE_ONLY) continue;
    /** @type {string[]} */
    let files = [];
    if (typeof e.exec === 'string') {
      const args = Array.isArray(e.args) ? e.args : [];
      const arg = args[win ? args.indexOf('call') + 1 : 0];
      files = [e.exec, ...(typeof arg === 'string' ? [arg] : [])];
    } else if (win && typeof e.powershell === 'string') {
      const m = /& '((?:[^']|'')*)'(?: '((?:[^']|'')*)')?/.exec(e.powershell);
      if (m) files = m.slice(1).filter((x) => x !== undefined).map((x) => x.replace(/(['\u2018-\u201b])\1/g, '$1'));
    } else if (!win && typeof e.bash === 'string') {
      const m = /^exec (\/\S+) '((?:[^']|'\\'')*)'/.exec(e.bash);
      if (m) files = [m[1], m[2].replace(/'\\''/g, "'")];
    }
    const [program, script] = files;
    if (concrete(program) && !runnable(program)) return `The program the hook registration starts, ${program}, is missing or not executable.`;
    if (script !== undefined && concrete(script) && !isFile(script)) return `The script the hook registration starts, ${script}, is missing.`;
  }
  return '';
}

/**
 * Runs the registered subagentStop command as Copilot CLI would and, when there is a command for
 * VS Code's Local agent, that one as the Local agent would (its shell, its payload): proves that the registration, the
 * launcher, the runtime and the script fit together. subagentStop without an agent id changes
 * nothing and shows nothing. What VS Code itself does with the result is not covered.
 * @param {string} copilotHome
 * @param {{ platform?: string, spawn?: (file: string, args: string[], options: object) => { error?: Error, status: number | null, stderr?: any } }} [o]
 * @returns {SelfTest}
 */
function selfTest(copilotHome, o = {}) {
  const win = (o.platform || process.platform) === 'win32';
  const spawn = o.spawn || spawnSync;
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
  const cliPayload = '{}';
  const started = Date.now();
  /** @type {Array<{ file: string, args: string[], input: string, as: string }>} */
  const runs = [];
  /** @param {string} command */
  const asVscode = (command) => ({
    ...(win
      ? { file: system32('WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-NoLogo', '-Command', command] }
      : { file: '/bin/sh', args: ['-c', command] }),
    input: JSON.stringify({ timestamp: new Date().toISOString(), hook_event_name: 'SubagentStop', session_id: 'self-test', cwd: copilotHome }),
    as: ' (started as a Local agent session does)',
  });
  if (typeof e.exec === 'string') {
    runs.push({ file: e.exec, args: Array.isArray(e.args) ? e.args : [], input: cliPayload, as: '' });
    const only = win && Array.isArray(reg.hooks.preToolUse) && reg.hooks.preToolUse.find((/** @type {any} */ x) => x?.matcher === VSCODE_ONLY);
    // Its own event could deny or alert: run the same command for subagentStop.
    if (only) runs.push(asVscode(String(only.powershell).replace(/ preToolUse(?=(?: \| Write-Output)?; exit 0$)/, ' subagentStop')));
  } else {
    const command = vscodeCommand(e, o.platform || process.platform);
    if (!command) return { ok: false, ms: 0, error: 'the registration has no command for this system' };
    if (win) {
      runs.push({ file: 'pwsh.exe', args: ['-NoProfile', '-NonInteractive', '-Command', e.powershell], input: cliPayload, as: '' });
    } else {
      runs.push({ file: BASH, args: ['-c', e.bash], input: cliPayload, as: '' });
    }
    runs.push(asVscode(command));
  }
  let ms = 0;
  for (const run of runs) {
    const r = spawn(run.file, run.args, { input: run.input, env: { ...process.env, ...(e.env || {}) }, encoding: 'utf8', timeout: 15000, windowsHide: true });
    const took = Date.now() - started;
    if (!ms) ms = took;
    /** @param {string} error */
    const fail = (error) => ({ ok: false, ms: took, error: `${error}${run.as}` });
    if (r.error) {
      const noPwsh = run.file === 'pwsh.exe' && /** @type {NodeJS.ErrnoException} */ (r.error).code === 'ENOENT';
      return fail(noPwsh ? 'PowerShell 7 (pwsh.exe), which Copilot CLI needs for a PowerShell hook, was not found. Install it, or install the hook without --shell.' : r.error.message);
    }
    if (r.status !== 0) return fail(`exit ${r.status}${r.stderr ? `: ${String(r.stderr).trim().slice(0, 300)}` : ''}`);
    // The launcher exits 0 when the recorded runtime does not run the hook, and notes it here.
    const since = Math.floor(started / 1000);
    if (win && ['runtime-failed', 'runtime-missing'].some((f) => markedAt(path.join(p.state, f)) >= since)) {
      return fail('the recorded runtime is missing or failed, so the hook did not run');
    }
    if (markedAt(path.join(p.state, 'runtime-failed')) >= since) {
      return fail('the recorded runtime failed, so the bash version of the hook ran instead');
    }
  }
  return { ok: true, ms };
}

/**
 * Copilot CLI homes other than `copilotHome` where the hook is registered. config.env is written
 * next to the hook in `copilotHome` only, so a hook found elsewhere runs on its defaults.
 * @param {string} copilotHome
 * @param {string[]} candidates
 * @param {string} [platform]
 */
function otherInstalls(copilotHome, candidates, platform = process.platform) {
  const seen = [copilotHome];
  /** @type {string[]} */
  const found = [];
  for (const c of candidates) {
    if (!c) continue;
    if (seen.some((s) => paths.samePath(s, c, platform))) continue;
    seen.push(c);
    const home = path.resolve(c);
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

/** Windows refuses to delete a file another process has open: try again for a moment (0.75 s in all). */
const REMOVE = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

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
    try {
      fs.rmSync(tmp, REMOVE);
    } catch {
      // Report why the file was not written, not this.
    }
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
 * Windows token-alert.js and its launcher token-alert.cmd); files first, registration last, so a session that starts in
 * between never finds a hook whose command does not exist yet.
 * @param {{ root: string, copilotHome: string, impl?: HookImpl | 'keep', runtime?: Runtime, platform?: string, format?: 'exec' | 'shell', selfTest?: boolean, requiredBins?: string[], pwsh?: boolean }} opts
 *   format: default "shell", or "exec" on Windows without PowerShell 7 (pwsh: whether it is there).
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

  if (isWslHome(opts.copilotHome, platform)) {
    return { ...base(want === 'bash' ? 'bash' : 'node'), ok: false, message: `The hook was not installed into ${p.hooksDir}. ${WSL_HINT}` };
  }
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
    runtime = { ...runtime, path: stableRuntimePath(runtime.path, platform) };
  }
  /** @type {HookImpl} */
  const impl = runtime ? 'node' : 'bash';
  const done = base(impl);
  const format = opts.format || (win && !(opts.pwsh ?? hasPwsh()) ? 'exec' : 'shell');
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    fs.rmSync(path.join(p.dir, TEST_OVERRIDES), { force: true });
    writeAtomic(p.nodeScript, fs.readFileSync(b.nodeScript), 0o644);
    if (!win) writeAtomic(p.script, fs.readFileSync(b.script), 0o755);
    else {
      writeAtomic(p.launcher, launcherText(b.launcher), 0o644);
      fs.rmSync(p.script, { force: true });
    }
    if (runtime) writeAtomic(p.runtimeFile, `${runtime.path}\n${runtime.kind}\n`, 0o644);
    else fs.rmSync(p.runtimeFile, { force: true });
    // A failure of the runtime recorded before says nothing about this one.
    for (const f of ['runtime-failed', 'runtime-failed-logged', 'runtime-missing']) fs.rmSync(path.join(p.state, f), { force: true });
    const reg = buildRegistration({ root: opts.root, hookDir: p.dir, runtime: runtime || undefined, platform, format });
    writeAtomic(p.json, `${JSON.stringify(reg, null, 2)}\n`, 0o644);
  } catch (err) {
    return { ...done, ok: false, message: `Could not install the hook into ${p.hooksDir}: ${err instanceof Error ? err.message : err}` };
  }
  const how = runtime ? `Node.js hook, run with ${runtime.path}` : 'bash hook';
  const message = `Installed the token-alert hook (version ${version}, ${how}) into ${p.hooksDir}.${format === 'exec' && win ? ` ${NO_PWSH}` : ''}`;
  if (opts.selfTest !== false && platform === process.platform) {
    const st = selfTest(opts.copilotHome, { platform });
    if (!st.ok) return { ...done, ok: false, selfTest: st, message: `The hook was installed into ${p.hooksDir} but does not run: ${st.error}` };
    return { ...done, ok: true, selfTest: st, message };
  }
  return { ...done, ok: true, message };
}

/** Why the folder of a removed hook is still there, and when it can go. @param {string} dir */
const leftoverText = (dir) => `${dir} keeps a script that does nothing, for Copilot sessions that were open when the hook was removed; delete that folder once they are closed.`;

/**
 * Removes the hook, its state/ and config.env. Registration first, so no new session finds the hook.
 * The scripts are replaced, never missing: a session that is still open runs them before every tool
 * call, and one that cannot start denies the call (see STUBS).
 * @param {{ copilotHome: string, platform?: string }} opts
 * @returns {{ existed: boolean, hooksDir: string, leftover: string }}
 *   existed: a hook was there. leftover: one sentence about the folder that stays, '' when none does.
 */
function uninstallHook(opts) {
  const p = hookPaths(opts.copilotHome);
  const platform = opts.platform || process.platform;
  const existed = !hookRemoved(opts.copilotHome);
  if (!fs.existsSync(p.json) && !fs.existsSync(p.dir)) return { existed: false, hooksDir: p.hooksDir, leftover: '' };
  fs.rmSync(p.json, REMOVE);
  const keep = platform === 'win32' && !isWslHome(opts.copilotHome, platform) ? ['token-alert.cmd', 'token-alert.js'] : ['token-alert.sh'];
  fs.mkdirSync(p.dir, { recursive: true });
  for (const [name, text] of Object.entries(STUBS)) {
    const file = path.join(p.dir, name);
    if (keep.includes(name) || fs.existsSync(file)) writeAtomic(file, text, 0o755);
  }
  for (const name of fs.readdirSync(p.dir)) if (!(name in STUBS)) fs.rmSync(path.join(p.dir, name), REMOVE);
  return { existed, hooksDir: p.hooksDir, leftover: leftoverText(p.dir) };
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
    TOKEN_ALERT_HARD_STOP_PROMPT: cfg.hardStopPromptCredits,
    TOKEN_ALERT_HARD_STOP_SESSION: cfg.hardStopSessionCredits,
    TOKEN_ALERT_HARD_STOP_DAY: cfg.hardStopDailyCredits,
    TOKEN_ALERT_HARD_STOP_MONTH: cfg.hardStopMonthlyCredits,
    TOKEN_ALERT_HARD_STOP_MAX_EFFORT: flag(cfg.hardStopMaxEffort),
    TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL: Math.floor(pausedUntil),
    TOKEN_ALERT_HARD_STOP_ASK: flag(cfg.hardStopAskToContinue),
    TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS: usdToCredits(cfg.hardStopRepeatUsd, cfg.usdPerCredit),
    TOKEN_ALERT_HARD_STOP_FAIL_CLOSED: flag(cfg.hardStopFailClosed),
    TOKEN_ALERT_CHAT_MONTH: chat.month,
    TOKEN_ALERT_CHAT_DAY: chat.day,
    TOKEN_ALERT_CHAT_DATE: chat.date,
  };
  return `${Object.entries(lines).map(([k, v]) => `${k}=${plainNumber(v)}`).join('\n')}\n`;
}

/**
 * Writes config.env next to an installed hook when its content differs, through a temp file and a
 * rename so a hook never reads a half-written file. Does nothing when the hook is not installed or
 * was removed (hookRemoved).
 * @param {string} copilotHome
 * @param {string} text
 * @returns {'written' | 'unchanged' | 'no-hook'}
 */
function writeHookConfigFile(copilotHome, text) {
  const p = hookPaths(copilotHome);
  if (!fs.existsSync(p.dir) || hookRemoved(copilotHome)) return 'no-hook';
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
  VSCODE_ONLY,
  vscodeCommand,
  defaultCopilotHome,
  isWslHome,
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
  hookRemoved,
  plainNumber,
  hookConfigText,
  writeHookConfigFile,
  readPause,
  writePause,
};
