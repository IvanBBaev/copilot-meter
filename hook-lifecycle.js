// @ts-check
'use strict';

/**
 * Install, update, removal and health of the Copilot CLI token-alert hook, and the config.env it
 * reads. Shared by the VS Code extension and bin/cli.js; no VS Code API here, so it can be tested
 * with node:test.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

/** Binaries the hook calls by absolute path. */
const REQUIRED_BINS = ['/usr/bin/sqlite3', '/usr/bin/osascript'];

/** An error newer than the last successful check counts as "failing" for this long. */
const FAILING_WINDOW_SEC = 24 * 3600;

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
    script: path.join(dir, 'token-alert.sh'),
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
  return { script: path.join(root, 'hook', 'token-alert.sh'), json: path.join(root, 'hook', 'token-alert.json') };
}

/**
 * HOOK_VERSION=<n> from a hook script, or 0 when there is none (0.5.0 and earlier).
 * @param {string | Buffer} text
 */
function scriptVersion(text) {
  const m = /^HOOK_VERSION=(\d{1,6})\s*$/m.exec(String(text));
  return m ? Number(m[1]) : 0;
}

/** @param {string | Buffer} data */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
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
    return last.replace(/^\S+ \S+ error: /, '').slice(0, 200);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * @typedef {'missing' | 'outdated' | 'newer' | 'failing' | 'ok'} HookState
 *
 * @typedef {Object} HookStatus
 * @property {HookState} state
 * @property {boolean} working True when the hook is installed, matches this package (or is newer) and is not failing.
 * @property {string} reason One sentence for tooltips and notifications.
 * @property {string} home Copilot CLI home that was checked.
 * @property {number} installedVersion HOOK_VERSION of the installed script (0 = none or older than 0.5.1).
 * @property {number} bundledVersion
 * @property {number} lastOk Epoch seconds of the last successful usage check, 0 = never.
 * @property {number} lastError Epoch seconds of the last logged failure, 0 = never.
 * @property {string} errorText The last logged error, if any.
 */

/**
 * Compares the installed hook with the bundled one and reads its health files.
 * @param {{ root: string, copilotHome: string, now?: number }} opts now in epoch seconds.
 * @returns {HookStatus}
 */
function hookStatus(opts) {
  const p = hookPaths(opts.copilotHome);
  const b = bundledPaths(opts.root);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const bundledScript = fs.readFileSync(b.script);
  const bundledVersion = scriptVersion(bundledScript);
  /** @param {HookState} state @param {string} reason @param {Partial<HookStatus>} [extra] */
  const result = (state, reason, extra = {}) => ({
    state, reason, working: state === 'ok' || state === 'newer', home: opts.copilotHome,
    installedVersion: 0, bundledVersion, lastOk: 0, lastError: 0, errorText: '', ...extra,
  });

  /** @type {Buffer | null} */
  let script = null;
  try {
    script = fs.readFileSync(p.script);
  } catch {
    // Not installed.
  }
  let registered = null;
  try {
    registered = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  } catch {
    // Missing or unreadable.
  }
  if (!script && !registered) return result('missing', `The Copilot CLI hook is not installed in ${p.hooksDir}.`);
  if (!script) return result('missing', `The Copilot CLI hook is registered in ${p.json}, but its script ${p.script} is missing.`);
  if (!registered) return result('missing', `The hook script is in ${p.dir}, but ${p.json} that registers it with Copilot CLI is missing or unreadable.`);

  const installedVersion = scriptVersion(script);
  const lastOk = readEpoch(p.lastOk);
  const lastError = readEpoch(p.lastError);
  const extra = { installedVersion, lastOk, lastError };

  let mode = 0;
  try {
    mode = fs.statSync(p.script).mode;
  } catch {
    // Read a moment ago; treat as not executable.
  }
  if (!(mode & 0o100)) return result('outdated', `The hook script ${p.script} is not executable.`, extra);

  const bundledJson = JSON.parse(fs.readFileSync(b.json, 'utf8'));
  if (installedVersion > bundledVersion) {
    // Installed from a newer copilot-meter package: do not offer to downgrade it.
    return result('newer', `The installed hook (version ${installedVersion}) is newer than the one in this extension (version ${bundledVersion}).`, extra);
  }
  if (sha256(script) !== sha256(bundledScript)) {
    return result('outdated', installedVersion < bundledVersion
      ? `The installed hook is version ${installedVersion || 'unknown'}; this extension ships version ${bundledVersion}.`
      : `The installed hook script differs from the one this extension ships (version ${bundledVersion}).`, extra);
  }
  if (JSON.stringify(registered) !== JSON.stringify(bundledJson)) {
    return result('outdated', `${p.json} does not match the hook registration this extension ships.`, extra);
  }

  if (lastError > lastOk && now - lastError <= FAILING_WINDOW_SEC) {
    const errorText = lastLoggedError(p.log);
    const at = new Date(lastError * 1000).toLocaleString();
    return result('failing', `The hook could not check usage at ${at}${errorText ? `: ${errorText}` : ''}. No successful check since.`, { ...extra, errorText });
  }
  return result('ok', `The Copilot CLI hook (version ${installedVersion}) is installed in ${p.hooksDir}.`, extra);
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

/**
 * Copies a file through a temp name and a rename: a hook that is running keeps reading the old
 * script, and a new session never sees a half-copied one.
 * @param {string} from
 * @param {string} to
 * @param {number} mode
 */
function copyAtomic(from, to, mode) {
  const tmp = `${to}.${process.pid}.tmp`;
  try {
    fs.copyFileSync(from, tmp);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, to);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Installs or updates the hook. state/ and config.env are kept.
 * @param {{ root: string, copilotHome: string, platform?: string, requiredBins?: string[] }} opts
 * @returns {{ ok: boolean, message: string, hooksDir: string }}
 */
function installHook(opts) {
  const p = hookPaths(opts.copilotHome);
  const b = bundledPaths(opts.root);
  if ((opts.platform ?? process.platform) !== 'darwin') {
    return { ok: false, hooksDir: p.hooksDir, message: 'The token-alert hook uses macOS notifications (osascript) and runs on macOS only.' };
  }
  for (const bin of opts.requiredBins ?? REQUIRED_BINS) {
    if (!fs.existsSync(bin)) return { ok: false, hooksDir: p.hooksDir, message: `The token-alert hook needs ${bin}, which was not found.` };
  }
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    // Script first, registration last: a session that starts in between must not find a hook
    // whose command does not exist yet.
    copyAtomic(b.script, p.script, 0o755);
    copyAtomic(b.json, p.json, 0o644);
  } catch (err) {
    return { ok: false, hooksDir: p.hooksDir, message: `Could not install the hook into ${p.hooksDir}: ${err instanceof Error ? err.message : err}` };
  }
  return { ok: true, hooksDir: p.hooksDir, message: `Installed the token-alert hook into ${p.hooksDir}.` };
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
 */
function hookConfigText(cfg, pausedUntil) {
  const flag = (/** @type {boolean} */ v) => (v ? 1 : 0);
  const lines = {
    TOKEN_ALERT_MONTHLY_BUDGET: cfg.monthlyBudget,
    TOKEN_ALERT_USD_PER_CREDIT: cfg.usdPerCredit,
    TOKEN_ALERT_WORKDAYS: cfg.workdays,
    TOKEN_ALERT_CYCLE_START_DAY: cfg.billingCycleStartDay,
    TOKEN_ALERT_THROTTLE_SEC: Math.round(cfg.hookThrottleSeconds),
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
  const tmp = `${p.config}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, p.config);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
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
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${Math.max(0, Math.floor(until))}\n`);
  fs.renameSync(tmp, file);
}

module.exports = {
  REQUIRED_BINS,
  FAILING_WINDOW_SEC,
  defaultCopilotHome,
  hookPaths,
  scriptVersion,
  hookStatus,
  otherInstalls,
  installHook,
  uninstallHook,
  plainNumber,
  hookConfigText,
  writeHookConfigFile,
  readPause,
  writePause,
};
