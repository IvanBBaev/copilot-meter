// @ts-check
'use strict';

/*
 * Copilot CLI usage alert, Node.js implementation. Behaves exactly like token-alert.sh (same events,
 * config.env, state files, dialogs and messages), so either one can be installed over the other and
 * keeps the state. Self-contained: no npm dependencies, Node.js 18 or later.
 *
 * Usage:
 *   node token-alert.js <event>   (from the hook, event JSON on stdin) where <event> is one of
 *                                 preToolUse postToolUse agentStop sessionEnd
 *                                 subagentStart subagentStop userPromptSubmitted
 *   node token-alert.js report    (print a cost summary to the terminal)
 *   node token-alert.js popup     (show the cost summary as a popup now)
 *
 * Usage is read with the built-in node:sqlite (Node.js 22.13 or later) and bound parameters; on older
 * Node.js it falls back to /usr/bin/sqlite3 -safe -readonly. Both open the database read-only with a
 * two-second busy timeout.
 *
 * Dialogs and notifications go through `ui` below, the only platform-specific part. It is
 * implemented for macOS (osascript). Elsewhere notifications are skipped and a reached limit is
 * denied without asking (as with "ask to continue" off): a missing dialog never blocks on its own.
 *
 * Hard stops are a guard-rail against runaway cost, not a security boundary: an agent that runs
 * as the same user can edit this script, its config and its state.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const HOOK_VERSION = 4;

const STARTED = Date.now();

// Fixed system paths: a repository-controlled PATH entry must not answer for sqlite3 or osascript.
// COPILOT_METER_TEST_BIN lets the test suite put stubs (osascript) first.
const BIN_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
if (process.env.COPILOT_METER_TEST_BIN) BIN_DIRS.unshift(process.env.COPILOT_METER_TEST_BIN);
process.env.PATH = BIN_DIRS.join(':');

/** @param {string} name @returns {string} Absolute path of an executable on the fixed PATH, or ''. */
function findBin(name) {
  for (const dir of BIN_DIRS) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // Not here.
    }
  }
  return '';
}

const COPILOT_DIR = process.env.COPILOT_HOME || path.join(process.env.HOME || os.homedir(), '.copilot');
const DB = path.join(COPILOT_DIR, 'session-store.db');
const SELF_DIR = __dirname;
const STATE_DIR = path.join(SELF_DIR, 'state');
const LOG = path.join(STATE_DIR, 'alerts.log');

/**
 * Splits a line at the first separator the way bash `IFS=<sep> read -r a b` does: b is the rest of
 * the line, without one trailing separator.
 * @param {string} line @param {string} sep
 */
function splitFirst(line, sep) {
  const i = line.indexOf(sep);
  if (i < 0) return [line, ''];
  let rest = line.slice(i + 1);
  if (rest.endsWith(sep) && !rest.endsWith(sep + sep)) rest = rest.slice(0, -1);
  return [line.slice(0, i), rest];
}

/** @param {string} file @returns {string | null} The file's first line, or null when it cannot be read. */
function firstLine(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n')[0];
  } catch {
    return null;
  }
}

// config.env holds only TOKEN_ALERT_<NAME>=<number> lines; anything else is ignored. The first line
// for a name wins, so a line appended later cannot override what the extension wrote. It takes
// precedence over the environment.
/** @type {Record<string, string | undefined>} */
const settings = { ...process.env };
{
  let text = null;
  try {
    text = fs.readFileSync(path.join(SELF_DIR, 'config.env'), 'utf8');
  } catch {
    // No config.env: environment and defaults.
  }
  if (text !== null) {
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const seen = new Set();
    for (const line of lines) {
      const [name, value] = splitFirst(line, '=');
      if (!/^TOKEN_ALERT_[A-Z_]+$/.test(name) || !/^[0-9]+(\.[0-9]+)?$/.test(value)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      settings[name] = value;
    }
  }
}

/** Whole number (a fraction is cut off), else def; below min gives def, above max gives max. */
function int(/** @type {string} */ key, /** @type {number} */ def, min = -Infinity, max = Infinity) {
  const raw = (settings[key] || '').split('.')[0];
  let v = /^[0-9]{1,15}$/.test(raw) ? Number(raw) : def;
  if (v < min) v = def;
  if (v > max) v = max;
  return v;
}
/** Non-negative decimal number, kept as text, else def. */
function dec(/** @type {string} */ key, /** @type {string} */ def) {
  const v = settings[key] || '';
  return /^[0-9]{1,15}(\.[0-9]{1,9})?$/.test(v) ? v : def;
}
/** 1 or 0; empty or unset gives def. */
function flag(/** @type {string} */ key, /** @type {number} */ def) {
  return (settings[key] || String(def)) === '1' ? 1 : 0;
}

let MONTHLY_BUDGET = dec('TOKEN_ALERT_MONTHLY_BUDGET', '1900');  // included AI credits per month
const USD_PER_CREDIT = dec('TOKEN_ALERT_USD_PER_CREDIT', '0.01');
const WORKDAYS = int('TOKEN_ALERT_WORKDAYS', 21, 1, 31);          // used to derive a daily budget
const CYCLE_DAY = int('TOKEN_ALERT_CYCLE_START_DAY', 1, 1, 28);   // day of month the billing month starts
const THROTTLE_SEC = int('TOKEN_ALERT_THROTTLE_SEC', 60, 0, 86400); // postToolUse fires very often
const POPUPS = flag('TOKEN_ALERT_POPUPS', 1);
const MAX_EFFORT_NOTICE = flag('TOKEN_ALERT_MAX_EFFORT_NOTICE', 1);
const SESSION_SUMMARY = flag('TOKEN_ALERT_SESSION_SUMMARY', 1);
if (!(Number(MONTHLY_BUDGET) > 0)) MONTHLY_BUDGET = '1900';

// Hard stops (all off by default). Limits are in AI credits; 0 disables a limit.
const HARD_STOP = flag('TOKEN_ALERT_HARD_STOP', 0);
const HARD_SESSION = dec('TOKEN_ALERT_HARD_STOP_SESSION', '0');
const HARD_DAY = dec('TOKEN_ALERT_HARD_STOP_DAY', '0');
const HARD_MONTH = dec('TOKEN_ALERT_HARD_STOP_MONTH', '0');
const HARD_MAX_EFFORT = flag('TOKEN_ALERT_HARD_STOP_MAX_EFFORT', 0);
const HARD_PAUSED_UNTIL = int('TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL', 0);   // epoch seconds
const HARD_ASK = flag('TOKEN_ALERT_HARD_STOP_ASK', 1);                    // 1: offer to continue, 0: always block
const HARD_REPEAT = dec('TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS', '2000');  // "Allow more" lifts a limit by this many credits (0 = for the rest of the period)
const HARD_ASK_TIMEOUT = int('TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT', 60, 5, 90); // unanswered dialog counts as Stop
const HARD_FAIL_CLOSED = flag('TOKEN_ALERT_HARD_STOP_FAIL_CLOSED', 0);    // 1: block when usage cannot be read
const HARD_CACHE_SEC = 15;   // preToolUse runs before every tool call
const HOOK_BUDGET_SEC = 110; // preToolUse timeoutSec in the registration is 120

// Percent-of-budget levels that trigger a popup, each once per period.
const MONTH_LEVELS = [50, 75, 90, 100, 150, 200, 300, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
const DAY_LEVELS = [100, 200, 300, 500, 1000, 2000, 5000, 10000, 20000, 50000];

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const NUM_RE = /^[0-9]+(\.[0-9]+)?$/;

const epoch = () => Math.floor(Date.now() / 1000);
const elapsed = () => Math.floor((Date.now() - STARTED) / 1000);

/** Ends the hook. 'exit' handlers (dialog lock) still run. @param {number} code @returns {never} */
function exit(code) {
  process.exit(code);
}

/** @param {string} text */
function out(text) {
  try {
    fs.writeSync(1, text);
  } catch {
    // Nobody reads stdout.
  }
}

/** @param {string} file @param {string} text */
function writeFile(file, text) {
  fs.writeFileSync(file, text);
}
/** Through a temp file and a rename, so a reader never sees a half-written file. */
function writeAtomic(/** @type {string} */ file, /** @type {string} */ text) {
  const tmp = `${file}.${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
const exists = (/** @type {string} */ file) => fs.existsSync(file);
const rm = (/** @type {string[]} */ ...files) => { for (const f of files) fs.rmSync(f, { force: true }); };

const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
function localStamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function log(/** @type {string} */ msg) {
  fs.appendFileSync(LOG, `${localStamp()} ${msg}\n`);
}
/** The file's first line if it is a number, else ''. @param {string} file */
function readNum(file) {
  const v = firstLine(file);
  return v !== null && /^[0-9]{1,15}(\.[0-9]{1,9})?$/.test(v) ? v : '';
}

// ---------------------------------------------------------------------------------------------
// Number formatting, as C printf (awk) does it: exact ties round to even, en_US digit grouping.

/** printf("%.<digits>f", x) @param {number} x @param {number} digits */
function cFixed(x, digits) {
  const s = x.toFixed(digits);
  const exact = x.toFixed(100);
  const dot = exact.indexOf('.');
  const tail = exact.slice(dot + 1 + digits);
  if (/^50*$/.test(tail) && Number(s[s.length - 1]) % 2 === 1) {
    // An exact tie that toFixed rounded up to an odd digit: C keeps the even one below.
    return digits === 0 ? exact.slice(0, dot) : exact.slice(0, dot + 1 + digits);
  }
  return s;
}
/** printf("%'.<digits>f", x) in en_US. */
function grouped(/** @type {number} */ x, /** @type {number} */ digits) {
  const [i, f] = cFixed(x, digits).split('.');
  const g = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return f === undefined ? g : `${g}.${f}`;
}
const usd = (/** @type {string} */ c) => `$${grouped(Number(c) * Number(USD_PER_CREDIT), 2)}`;
const num = (/** @type {string|number} */ n) => grouped(Number(n), 0);
const reached = (/** @type {string} */ a, /** @type {string} */ b) => Number(b) > 0 && Number(a) >= Number(b);
const below = (/** @type {string} */ a, /** @type {string} */ b) => Number(a) < Number(b);

// ---------------------------------------------------------------------------------------------
// Platform: dialogs and notifications. macOS only for now; add other systems here.

/** AppleScript string literal body. */
const esc = (/** @type {string} */ s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

const ui = (() => {
  const osascript = process.platform === 'darwin' ? findBin('osascript') : '';
  /** Runs an AppleScript in the background; it outlives the hook. */
  const detached = (/** @type {string} */ script) => {
    if (!osascript) return;
    try {
      spawn(osascript, ['-e', script], { stdio: 'ignore', detached: true }).unref();
    } catch {
      // Notifications are best effort.
    }
  };
  return {
    /** True when a blocking Stop / Allow dialog can be shown. */
    canAsk: !!osascript,
    /** A notification banner. */
    notify(/** @type {string} */ title, /** @type {string} */ message) {
      detached(`display notification "${esc(message)}" with title "${esc(title)}"`);
    },
    /** A popup that closes itself after five minutes. @param {'warning'|'critical'} kind */
    alert(/** @type {string} */ title, /** @type {string} */ message, kind) {
      detached(`display alert "${esc(title)}" message "${esc(message)}" as ${kind} giving up after 300`);
    },
    /**
     * The hard-stop dialog. Resolves with the chosen button's name ('' for no answer).
     * @param {{ reason: string, spent: string, scopeText: string, button: string, timeout: number }} o
     * @returns {{ answer: Promise<string>, cancel: () => void }}
     */
    ask(o) {
      const script = `display dialog "${esc(o.reason)}" & return & return & "${esc(o.spent)}" & return & return & "${esc(o.scopeText)} No answer in ${o.timeout} seconds stops this session." with title "Copilot Spend Guard: hard stop" buttons {"Stop", "${esc(o.button)}"} default button "Stop" with icon caution giving up after ${o.timeout}`;
      /** @type {import('child_process').ChildProcess | null} */
      let child = null;
      const answer = new Promise((resolve) => {
        let text = '';
        try {
          child = spawn(osascript, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
        } catch {
          resolve('');
          return;
        }
        child.stdout?.on('data', (c) => { text += c; });
        child.on('error', () => resolve(''));
        child.on('close', () => resolve(/button returned:Allow/.test(text) ? 'Allow' : /button returned:Stop/.test(text) ? 'Stop' : ''));
      });
      return { answer, cancel: () => { if (child && child.exitCode === null) child.kill(); } };
    },
  };
})();

// ---------------------------------------------------------------------------------------------
// Usage query.

// Credits for this billing month / local day / session, the effort of the latest model call of this
// agent (sub-agent rows carry agent_id, the main agent's rows have none), and the calendar keys.
// created_at is stored as UTC ISO-8601 ("2026-12-18T12:54:43.579Z"), so bounds are built the same way.
// Shifting back by (cycle day - 1) days before 'start of month' lands on the cycle's start.
// A sub-agent id with no map file is looked up once by agent_id (no index: full scan) and remembered.
const USAGE_SQL = `
    WITH b AS (
      SELECT strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime', :p_back, 'start of month', :p_fwd, 'utc') AS m,
             strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime', 'start of day', 'utc') AS d
    ),
    s AS (
      SELECT CASE
        WHEN :p_raw = '' THEN ''
        WHEN :p_agent <> '' THEN :p_session
        WHEN EXISTS (SELECT 1 FROM assistant_usage_events WHERE session_id = :p_raw) THEN :p_raw
        WHEN :p_lookup = 1 THEN COALESCE((SELECT session_id FROM assistant_usage_events WHERE agent_id = :p_raw ORDER BY id DESC LIMIT 1), :p_raw)
        ELSE :p_raw END AS id
    ),
    a AS (SELECT CASE WHEN s.id <> :p_raw THEN :p_raw ELSE '' END AS id FROM s)
    SELECT
      printf('%.2f', COALESCE(SUM(e.total_nano_aiu), 0) / 1e9) AS month_cr,
      printf('%.2f', COALESCE(SUM(CASE WHEN e.created_at >= b.d THEN e.total_nano_aiu END), 0) / 1e9) AS day_cr,
      printf('%.2f', COALESCE((SELECT SUM(total_nano_aiu) FROM assistant_usage_events WHERE session_id = (SELECT id FROM s)), 0) / 1e9) AS sess_cr,
      (SELECT COUNT(*) FROM assistant_usage_events WHERE session_id = (SELECT id FROM s)) AS sess_calls,
      COALESCE(SUM(CASE WHEN e.created_at >= b.d THEN 1 ELSE 0 END), 0) AS day_calls,
      COALESCE((SELECT NULLIF(reasoning_effort, '') FROM assistant_usage_events
                WHERE session_id = (SELECT id FROM s)
                  AND (CASE WHEN (SELECT id FROM a) = '' THEN agent_id IS NULL ELSE agent_id = (SELECT id FROM a) END)
                ORDER BY id DESC LIMIT 1), '-') AS effort,
      COALESCE(NULLIF((SELECT id FROM s), ''), '-') AS resolved,
      strftime('%Y-%m', 'now', 'localtime', :p_back) AS cycle_key,
      date('now', 'localtime') AS today
    FROM assistant_usage_events e, b
    WHERE e.created_at >= b.m;`;
const COLUMNS = ['month_cr', 'day_cr', 'sess_cr', 'sess_calls', 'day_calls', 'effort', 'resolved', 'cycle_key', 'today'];

/** node:sqlite, or null when this Node.js has none (before 22.13) or the tests ask for the fallback. */
function loadSqlite() {
  if (process.env.COPILOT_METER_TEST_SQLITE === 'cli') return null;
  const emit = process.emitWarning;
  // node:sqlite announces itself as experimental on stderr; that is noise in a hook.
  process.emitWarning = /** @type {any} */ ((/** @type {any} */ w, /** @type {any[]} */ ...rest) => {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type;
    if (type === 'ExperimentalWarning' || (w && w.name === 'ExperimentalWarning')) return;
    emit.call(process, w, ...rest);
  });
  try {
    const name = 'node:sqlite';
    return require(name);
  } catch {
    return null;
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Runs the usage query read-only.
 * @param {Record<string, string | number>} params Ids are validated (ID_RE) before they get here.
 * @returns {{ fields: string[], error: string }}
 */
function queryUsage(params) {
  const sqlite = loadSqlite();
  if (sqlite) {
    /** @type {any} */
    let db = null;
    try {
      db = new sqlite.DatabaseSync(DB, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000; PRAGMA query_only = 1;');
      const row = db.prepare(USAGE_SQL).get(params);
      return { fields: row ? COLUMNS.map((c) => String(row[c])) : [], error: '' };
    } catch (err) {
      return { fields: [], error: String(err instanceof Error ? err.message : err).slice(0, 300).replace(/\n/g, ' ') };
    } finally {
      try {
        if (db) db.close();
      } catch {
        // Already closed.
      }
    }
  }
  // Fallback: the sqlite3 command line. Values are inlined as SQL literals; ids only ever hold
  // [A-Za-z0-9-] and the rest are numbers we built.
  const lit = (/** @type {string | number} */ v) => (typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
  const sql = USAGE_SQL.replace(/:p_(\w+)/g, (_, k) => lit(params[`p_${k}`]));
  const bin = findBin('sqlite3');
  if (!bin) return { fields: [], error: 'sqlite3 not found' };
  const r = spawnSync(bin, ['-safe', '-readonly', '-separator', ' ', '-cmd', '.timeout 2000', DB, sql], { encoding: 'utf8' });
  const error = String(r.stderr || (r.error ? r.error.message : '')).slice(0, 300).replace(/\n/g, ' ');
  const line = String(r.stdout || '').split('\n')[0].trim();
  return { fields: line ? line.split(/\s+/) : [], error };
}

// ---------------------------------------------------------------------------------------------

async function main() {
  const EVENT = process.argv[2] || 'report';
  fs.mkdirSync(STATE_DIR, { recursive: true });

  let payload = '';
  if (EVENT !== 'report' && EVENT !== 'popup' && !process.stdin.isTTY) {
    // Manual commands never wait for stdin.
    try {
      payload = fs.readFileSync(0, 'utf8');
    } catch {
      payload = '';
    }
  }
  /** Value of "KEY":"<id>" in the payload, or ''. Ids are UUID-like; anything else is dropped. */
  const jsonId = (/** @type {string} */ key) => {
    const m = new RegExp(`"${key}"[ \\t\\n\\r\\f\\v]*:[ \\t\\n\\r\\f\\v]*"([A-Za-z0-9-]{1,64})"`).exec(payload);
    return m ? m[1] : '';
  };
  const rawId = jsonId('sessionId') || jsonId('session_id');
  const agentField = jsonId('agentId');
  const now = epoch();

  // Events that only maintain state: no usage query.
  if (EVENT === 'subagentStart') {
    // Sub-agent tool calls carry the agent id as sessionId; remember which session it belongs to.
    if (ID_RE.test(agentField) && ID_RE.test(rawId) && agentField !== rawId) {
      writeAtomic(path.join(STATE_DIR, `agent-${agentField}`), `${rawId}\n`);
    }
    exit(0);
  }
  if (EVENT === 'subagentStop') {
    if (ID_RE.test(agentField)) rm(path.join(STATE_DIR, `agent-${agentField}`), path.join(STATE_DIR, `hard-${agentField}`));
    exit(0);
  }
  if (EVENT === 'userPromptSubmitted') {
    // The user is back at the keyboard: a Stop chosen earlier in this session is answered.
    // Prompts that sub-agents receive carry an agentId and do not count.
    if (!agentField && ID_RE.test(rawId)) rm(path.join(STATE_DIR, `stopped-${rawId}`), path.join(STATE_DIR, `hard-${rawId}`));
    exit(0);
  }
  // Nothing to show or enforce: no usage query (HOOK-8).
  if ((EVENT === 'postToolUse' || EVENT === 'agentStop') && !POPUPS && !MAX_EFFORT_NOTICE && !HARD_STOP) exit(0);

  // Resolve a sub-agent id to its session from the map written on subagentStart.
  let sessionId = rawId;
  let agentId = '';
  if (rawId) {
    const parent = firstLine(path.join(STATE_DIR, `agent-${rawId}`));
    if (parent !== null && ID_RE.test(parent)) {
      sessionId = parent;
      agentId = rawId;
    }
  }

  const jsonStr = (/** @type {string} */ s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\n\r\t]/g, ' ');
  const emitDeny = (/** @type {string} */ reason) => out(`{"permissionDecision":"deny","permissionDecisionReason":"${jsonStr(reason)}"}\n`);

  // Usage could not be read. Log (at most once a minute), notify once an hour while hard stops are on,
  // then allow the call or, with "fail closed", deny it.
  /** @param {string} what @returns {never} */
  const usageFailed = (what) => {
    let last = readNum(path.join(STATE_DIR, 'last-error'));
    if (!last || now - Math.trunc(Number(last)) >= 60) {
      writeFile(path.join(STATE_DIR, 'last-error'), `${now}\n`);
      log(`error: ${what}`);
    }
    if (EVENT === 'preToolUse') {
      last = readNum(path.join(STATE_DIR, 'error-notified'));
      if (!last || now - Math.trunc(Number(last)) >= 3600) {
        writeFile(path.join(STATE_DIR, 'error-notified'), `${now}\n`);
        if (HARD_FAIL_CLOSED) ui.notify('Copilot Spend Guard cannot read usage', `Hard stops block every tool call until usage can be read again. ${what}`);
        else ui.notify('Copilot Spend Guard cannot read usage', `Hard stops are not enforced. ${what}`);
      }
      if (HARD_FAIL_CLOSED) emitDeny('Copilot Spend Guard cannot read Copilot usage, and hard stops are set to block in that case. Stop working and tell the user.');
      exit(0);
    }
    if (EVENT === 'report' || EVENT === 'popup') {
      process.stderr.write(`Copilot Spend Guard: ${what}\n`);
      exit(1);
    }
    exit(0);
  };

  if (EVENT === 'preToolUse') {
    // A preToolUse hook that fails denies the call, so every path here must exit 0.
    if (!HARD_STOP) exit(0);
    if (HARD_PAUSED_UNTIL > now) exit(0);
    const line = firstLine(path.join(STATE_DIR, `hard-${rawId || 'none'}`));
    if (line !== null) {
      const [until, reason] = splitFirst(line, '|');
      if (/^[0-9]{1,15}$/.test(until) && now < Number(until) && Number(until) - now <= 300) {
        if (reason) emitDeny(reason);
        exit(0);
      }
    }
  }

  if (EVENT === 'postToolUse') {
    const stamp = path.join(STATE_DIR, 'last-check');
    const last = readNum(stamp);
    if (last && now - Math.trunc(Number(last)) < THROTTLE_SEC) exit(0);
    writeFile(stamp, `${now}\n`);
  }

  try {
    fs.accessSync(DB, fs.constants.R_OK);
  } catch {
    usageFailed(`session store not readable: ${DB}`);
  }

  const shiftDays = CYCLE_DAY - 1;
  const lookupAgent = rawId && !agentId ? 1 : 0;
  const q = queryUsage({
    p_back: `-${shiftDays} days`, p_fwd: `+${shiftDays} days`,
    p_raw: rawId, p_agent: agentId, p_session: sessionId, p_lookup: lookupAgent,
  });
  const [monthCr = '', dayCr = '', sessCr = '', sessCalls = '', dayCalls = '', effortRaw = '', resolved = '', cycleKey = '', today = ''] = q.fields;
  if (!(NUM_RE.test(monthCr) && NUM_RE.test(dayCr) && NUM_RE.test(sessCr) && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(today))) {
    usageFailed(`usage query failed: ${q.error || 'no result'}`);
  }
  // Health for the extension: time of the last successful usage check (compared with last-error).
  if (EVENT !== 'report' && EVENT !== 'popup') writeAtomic(path.join(STATE_DIR, 'last-ok'), `${now}\n`);
  const effort = /^[a-z-]{1,16}$/.test(effortRaw) ? effortRaw : '-';
  if (resolved !== '-' && ID_RE.test(resolved) && resolved !== rawId) {
    sessionId = resolved;
    agentId = rawId;
    writeFile(path.join(STATE_DIR, `agent-${rawId}`), `${sessionId}\n`);
  }

  if (EVENT === 'preToolUse') await preToolUse();

  async function preToolUse() {
    const sid = sessionId || 'none';
    const cache = path.join(STATE_DIR, `hard-${rawId || 'none'}`);
    const stopped = path.join(STATE_DIR, `stopped-${sid}`);

    // Overrides from "Allow more", each scoped to the limit it lifted:
    //   allow-session-<sid>  <credits>               session limit, while the session is below <credits>
    //   allow-day            <YYYY-MM-DD>|<credits>  daily limit, that day, all sessions
    //   allow-month          <cycle>|<credits>       monthly limit, that billing month, all sessions
    //   allow-effort-<sid>   1                       max-effort block, that session
    const allowed = (/** @type {string} */ scope) => {
      if (scope === 'session') {
        const v = readNum(path.join(STATE_DIR, `allow-session-${sid}`));
        return !!v && below(sessCr, v);
      }
      if (scope === 'effort') return exists(path.join(STATE_DIR, `allow-effort-${sid}`));
      if (scope === 'day' || scope === 'month') {
        const line = firstLine(path.join(STATE_DIR, `allow-${scope}`));
        if (line === null) return false;
        const [k, v] = splitFirst(line, '|');
        return k === (scope === 'day' ? today : cycleKey) && NUM_RE.test(v) && below(scope === 'day' ? dayCr : monthCr, v);
      }
      return false;
    };

    // Every limit is checked on its own, so lifting one never hides another.
    let scope = '';
    let reason = '';
    if (sessionId && reached(sessCr, HARD_SESSION) && !allowed('session')) {
      scope = 'session'; reason = `This session has used ${num(sessCr)} AI credits (${usd(sessCr)}). Limit: ${num(HARD_SESSION)} (${usd(HARD_SESSION)}).`;
    } else if (reached(dayCr, HARD_DAY) && !allowed('day')) {
      scope = 'day'; reason = `Today's usage is ${num(dayCr)} AI credits (${usd(dayCr)}). Limit: ${num(HARD_DAY)} (${usd(HARD_DAY)}).`;
    } else if (reached(monthCr, HARD_MONTH) && !allowed('month')) {
      scope = 'month'; reason = `This month's usage is ${num(monthCr)} AI credits (${usd(monthCr)}). Limit: ${num(HARD_MONTH)} (${usd(HARD_MONTH)}).`;
    } else if (HARD_MAX_EFFORT && effort === 'max' && !allowed('effort')) {
      scope = 'effort'; reason = 'This session runs on reasoning effort max, which is blocked. Switch to High or Auto with /model.';
    }
    if (!sessionId && Number(HARD_SESSION) > 0) {
      const last = readNum(path.join(STATE_DIR, 'last-error'));
      if (!last || now - Math.trunc(Number(last)) >= 60) {
        writeFile(path.join(STATE_DIR, 'last-error'), `${now}\n`);
        log('error: preToolUse without a session id: the session limit cannot apply');
      }
    }

    if (!reason) {
      writeFile(cache, `${now + HARD_CACHE_SEC}|\n`);
      exit(0);
    }

    const spent = `Session ${usd(sessCr)} · today ${usd(dayCr)} · month ${usd(monthCr)}.`;
    /** Model-facing text, and seconds the denial is reused without querying again. @returns {never} */
    const deny = (/** @type {string} */ text, /** @type {number} */ secs) => {
      writeFile(cache, `${epoch() + secs}|${text}\n`);
      emitDeny(text);
      exit(0);
    };
    const msgStopped = `Copilot Spend Guard hard stop: ${reason} The user chose Stop. Do not retry; stop working and tell the user.`;

    // A Stop holds until the user sends the next prompt in this session (or the limit no longer applies).
    if (exists(stopped)) deny(msgStopped, HARD_CACHE_SEC);

    // Without a dialog (asking is off, or this system has none) the call is blocked without asking.
    if (!HARD_ASK || !ui.canAsk) {
      const marker = path.join(STATE_DIR, `hard-notified-${sid}`);
      if (!exists(marker)) {
        writeFile(marker, '');
        log(`hard stop: ${reason}`);
        ui.alert('Copilot Spend Guard: hard stop', `${reason} ${spent}`, 'critical');
      }
      deny(`Copilot Spend Guard hard stop: ${reason} Stop working and tell the user.`, HARD_CACHE_SEC);
    }

    // One dialog per session for session-scoped limits, one for each shared limit. Sub-agents of the
    // session share its lock and wait for the answer. The lock holds the owner's pid; a dead owner's
    // lock is taken over at once.
    const lock = path.join(STATE_DIR, scope === 'session' || scope === 'effort' ? `ask-${sid}.lock` : `ask-${scope}.lock`);
    const takeLock = () => {
      const make = () => {
        try {
          fs.mkdirSync(lock);
        } catch {
          return false;
        }
        writeFile(path.join(lock, 'pid'), `${process.pid}\n`);
        return true;
      };
      if (make()) return true;
      const owner = firstLine(path.join(lock, 'pid')) ?? '';
      if (/^[0-9]+$/.test(owner)) {
        try {
          process.kill(Number(owner), 0);
          return false;
        } catch {
          // Owner gone.
        }
      } else {
        let fresh = false;
        try {
          fresh = Date.now() - fs.statSync(lock).mtimeMs < 60000;
        } catch {
          // Gone in between.
        }
        // No pid after a minute: an owner that died between mkdir and writing the pid.
        if (fresh) return false;
      }
      const stale = `${lock}.stale.${process.pid}`;
      try {
        fs.renameSync(lock, stale);
        fs.rmSync(stale, { recursive: true, force: true });
      } catch {
        // Someone else took it over.
      }
      return make();
    };

    let owned = takeLock();
    if (!owned) {
      // Another process is asking for the same scope: wait for its answer.
      const tick = new Int32Array(new SharedArrayBuffer(4));
      while (elapsed() < HARD_ASK_TIMEOUT + 10) {
        Atomics.wait(tick, 0, 0, 1000);
        if (takeLock()) {
          owned = true;
          break;
        }
      }
    }
    /** @returns {never} */
    const allowNow = () => {
      writeFile(cache, `${epoch() + HARD_CACHE_SEC}|\n`);
      exit(0);
    };
    const msgBusy = `Copilot Spend Guard hard stop: ${reason} A confirmation dialog is open. Stop working and tell the user.`;
    if (!owned) {
      if (allowed(scope)) allowNow();
      if (exists(stopped)) deny(msgStopped, HARD_CACHE_SEC);
      deny(msgBusy, 5);
    }

    /** @type {(() => void) | null} */
    let cancelDialog = null;
    const cleanup = () => {
      if (cancelDialog) cancelDialog();
      fs.rmSync(lock, { recursive: true, force: true });
    };
    process.on('exit', cleanup);
    // Copilot CLI ends a hook that runs too long: take the dialog down and count it as Stop.
    const onSignal = () => {
      process.removeListener('exit', cleanup);
      cleanup();
      writeFile(stopped, '');
      emitDeny(msgStopped);
      exit(0);
    };
    for (const sig of /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP'])) process.on(sig, onSignal);

    // Re-check with the lock held: the dialog that just closed may have answered for this scope.
    if (allowed(scope)) allowNow();
    if (exists(stopped)) deny(msgStopped, HARD_CACHE_SEC);
    // Not enough time left before Copilot CLI's hook timeout to show a full dialog.
    if (!(HOOK_BUDGET_SEC - elapsed() > HARD_ASK_TIMEOUT)) deny(msgBusy, 5);

    const stepCr = HARD_REPEAT;
    const forever = !(Number(stepCr) > 0);
    const more = `${usd(stepCr)} more`;
    /** @type {Record<string, [string, string]>} */
    const texts = {
      session: [`Allow ${more} in this session`, 'Allowing applies to this session only.'],
      day: [`Allow ${more} today`, 'Allowing applies to every session, today only.'],
      month: [`Allow ${more} this month`, 'Allowing applies to every session, this billing month only.'],
      effort: ['Allow max effort in this session', 'Allowing applies to this session only.'],
    };
    let [button, scopeText] = texts[scope];
    if (forever && scope !== 'effort') {
      button = { session: 'Allow for the rest of this session', day: 'Allow for the rest of today', month: 'Allow for the rest of this month' }[scope] || button;
    }
    log(`hard stop asked (${scope}, session ${sid}): ${reason} ${spent}`);
    const dialog = ui.ask({ reason, spent, scopeText, button, timeout: HARD_ASK_TIMEOUT });
    cancelDialog = dialog.cancel;
    const answer = await dialog.answer;
    cancelDialog = null;

    const threshold = (/** @type {string} */ a) => (forever ? '999999999999' : cFixed(Number(a) + Number(stepCr), 2));
    if (answer === 'Allow') {
      if (scope === 'session') writeAtomic(path.join(STATE_DIR, `allow-session-${sid}`), `${threshold(sessCr)}\n`);
      else if (scope === 'day') writeAtomic(path.join(STATE_DIR, 'allow-day'), `${today}|${threshold(dayCr)}\n`);
      else if (scope === 'month') writeAtomic(path.join(STATE_DIR, 'allow-month'), `${cycleKey}|${threshold(monthCr)}\n`);
      else if (scope === 'effort') writeAtomic(path.join(STATE_DIR, `allow-effort-${sid}`), '1\n');
      log(`hard stop: allowed (${scope}, session ${sid}): ${button}`);
      writeFile(cache, `${epoch() + HARD_CACHE_SEC}|\n`);
      exit(0);
    }
    writeFile(stopped, '');
    log(`hard stop: stopped (${scope}, session ${sid})`);
    deny(msgStopped, HARD_CACHE_SEC);
  }

  const pct = (/** @type {string|number} */ a, /** @type {string|number} */ b) => cFixed(Number(b) > 0 ? Number(a) * 100 / Number(b) : 0, 0);
  const dayBudget = cFixed(Number(MONTHLY_BUDGET) / WORKDAYS, 0);
  const monthPct = pct(monthCr, MONTHLY_BUDGET);
  const dayPct = pct(dayCr, dayBudget);

  // Linear projection of this billing month's spend to its end.
  const d = new Date();
  let dom = d.getDate() - shiftDays;
  const back = new Date(d.getFullYear(), d.getMonth(), d.getDate() - shiftDays);
  const dim = new Date(back.getFullYear(), back.getMonth() + 1, 0).getDate();
  if (dom < 1) dom += dim;
  const projCr = cFixed(Number(monthCr) / dom * dim, 0);

  const summary = () => {
    const lines = [
      `Today:   ${num(dayCr)} credits (${usd(dayCr)}) — ${dayPct}% of daily budget ${dayBudget}, ${num(dayCalls)} calls`,
      `Month:   ${num(monthCr)} / ${num(MONTHLY_BUDGET)} credits (${usd(monthCr)}) — ${monthPct}%`,
      `Forecast: ~${num(projCr)} credits (${usd(projCr)}) by month end`,
    ];
    if (sessionId) lines.push(`Session: ${num(sessCr)} credits (${usd(sessCr)}), ${sessCalls} calls, effort ${effort}`);
    if (HARD_STOP) {
      if (HARD_PAUSED_UNTIL > now) {
        const p = new Date(HARD_PAUSED_UNTIL * 1000);
        lines.push(`Hard stops: paused until ${pad(p.getHours())}:${pad(p.getMinutes())}`);
      } else {
        lines.push(`Hard stops: session ${HARD_SESSION} · day ${HARD_DAY} · month ${HARD_MONTH} credits (0 = off)`);
      }
    }
    return lines.join('\n');
  };

  /** The highest level in the list that p has reached, or 0. */
  const highestLevel = (/** @type {number} */ p, /** @type {number[]} */ levels) => levels.reduce((hit, l) => (p >= l ? l : hit), 0);

  if (EVENT === 'report') {
    out(`${summary()}\n`);
    exit(0);
  }
  if (EVENT === 'popup') {
    ui.alert('Copilot usage', summary(), 'warning');
    exit(0);
  }

  const monthKey = path.join(STATE_DIR, `month-${cycleKey}`);
  const dayKey = path.join(STATE_DIR, `day-${today}`);
  const mLevel = highestLevel(Number(monthPct), MONTH_LEVELS);
  const mPrev = Number(readNum(monthKey).split('.')[0] || 0);
  const dLevel = highestLevel(Number(dayPct), DAY_LEVELS);
  const dPrev = Number(readNum(dayKey).split('.')[0] || 0);

  if (mLevel > mPrev) {
    writeFile(monthKey, `${mLevel}\n`);
    writeFile(dayKey, `${dLevel}\n`); // one popup covers both
    log(`month ${mLevel}% reached: ${monthCr} credits`);
    if (POPUPS) ui.alert(`Copilot: ${mLevel}% of monthly AI credits used`, summary(), 'warning');
  } else if (dLevel > dPrev) {
    writeFile(dayKey, `${dLevel}\n`);
    log(`day ${dLevel}% reached: ${dayCr} credits`);
    if (POPUPS) ui.alert(`Copilot: ${dLevel}% of today's budget used`, summary(), 'warning');
  }

  // Max reasoning effort was the main cost driver; remind once per session.
  if (MAX_EFFORT_NOTICE && sessionId && effort === 'max' && !exists(path.join(STATE_DIR, `max-${sessionId}`))) {
    writeFile(path.join(STATE_DIR, `max-${sessionId}`), '');
    ui.notify('Copilot: reasoning effort is MAX', 'This session runs on max effort, the most expensive setting. Consider High or Auto.');
  }

  if (EVENT === 'sessionEnd' && sessionId) {
    if (SESSION_SUMMARY) {
      ui.notify(`Copilot session cost: ${num(sessCr)} credits (${usd(sessCr)})`,
        `Today ${num(dayCr)} cr (${usd(dayCr)}) · Month ${num(monthCr)}/${num(MONTHLY_BUDGET)} (${usd(monthCr)})`);
    }
    rm(...['max', 'hard', 'hard-notified', 'allow-session', 'allow-effort', 'stopped'].map((p) => path.join(STATE_DIR, `${p}-${sessionId}`)));
  }

  // Once a day: drop state files older than 40 days, files of 0.5.0 and earlier, and trim the log.
  if (!exists(path.join(STATE_DIR, `cleaned-${today}`))) {
    const names = fs.readdirSync(STATE_DIR);
    rm(...names.filter((n) => n.startsWith('cleaned-')).map((n) => path.join(STATE_DIR, n)), path.join(STATE_DIR, 'allow-all'));
    writeFile(path.join(STATE_DIR, `cleaned-${today}`), '');
    const prefixes = ['day-', 'hard-', 'max-', 'allow-', 'month-', 'agent-', 'stopped-', '.sqlite-err.', '.answer.'];
    for (const n of names) {
      if (!prefixes.some((p) => n.startsWith(p))) continue;
      const file = path.join(STATE_DIR, n);
      try {
        const st = fs.lstatSync(file);
        // find -mtime +40: more than 40 whole days old.
        if (st.isFile() && Math.floor((Date.now() - st.mtimeMs) / 86400000) > 40) fs.rmSync(file, { force: true });
      } catch {
        // Gone in between.
      }
    }
    try {
      const text = fs.readFileSync(LOG, 'utf8');
      const count = (text.match(/\n/g) || []).length;
      if (count > 2000) {
        const lines = text.split('\n');
        const trailing = text.endsWith('\n');
        if (trailing) lines.pop();
        writeAtomic(LOG, lines.slice(-1000).join('\n') + (trailing ? '\n' : ''));
      }
    } catch {
      // No log yet.
    }
  }

  exit(0);
}

main().catch((err) => {
  // A bug must not deny tool calls (a failing preToolUse hook denies them): log it and allow.
  try {
    fs.appendFileSync(LOG, `${localStamp()} error: hook failed: ${String(err instanceof Error ? err.message : err).replace(/\n/g, ' ').slice(0, 300)}\n`);
  } catch {
    // Nowhere to log.
  }
  exit(0);
});

