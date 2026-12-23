// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * `copilot-meter doctor`: checks what the meter and the hook depend on and says what is wrong.
 * Read-only: it opens the session store read-only (db.js), only reads hook files, and starts the
 * hook's recorded runtime once to see that it works. Runs on macOS, Windows and Linux.
 */

const fs = require('fs');
const path = require('path');
const lifecycle = require('./hook-lifecycle');
const sqlite = require('./db');
const { checkSchema } = require('./usage');
const { findTools, uiCommands } = require('./hook/token-alert');
const { readHookConfig, budgetFrom, clip } = require('./cli-report');

/** @typedef {'ok' | 'warn' | 'fail' | 'info'} CheckLevel */
/** @typedef {{ name: string, level: CheckLevel, detail: string }} Check */

/** The newest schema version of the Copilot store this code was tested with. A newer one still works while checkSchema passes. */
const TESTED_SCHEMA = 11;

/** @type {Record<string, string>} */
const PLATFORMS = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

/** @param {unknown} err */
const reason = (err) => clip(err instanceof Error ? err.message : String(err), 200);

/** @param {string} file */
function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The last `count` error lines of the hook's log, read from its tail. Log lines hold no prompt
 * text; they are shortened all the same.
 * @param {string} log
 * @param {number} [count]
 * @returns {string[]}
 */
function lastErrors(log, count = 5) {
  let fd;
  try {
    fd = fs.openSync(log, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8').split('\n').filter((l) => / error: /.test(l)).slice(-count).map((l) => clip(l, 200));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Session store checks: found, readable, schema version, usage table, everything else the queries
 * read. Uses its own connection: usage.js refuses a store with missing tables as a whole.
 * @param {string} db
 * @returns {Check[]}
 */
function storeChecks(db) {
  if (!fs.existsSync(db)) {
    return [{ name: 'Session store', level: 'fail', detail: `not found: ${db} (run Copilot CLI once, or set COPILOT_HOME)` }];
  }
  try {
    fs.accessSync(db, fs.constants.R_OK);
  } catch {
    return [{ name: 'Session store', level: 'fail', detail: `not readable: ${db}` }];
  }
  let conn;
  try {
    conn = sqlite.openReadOnly(db);
    const tables = new Set(conn.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((/** @type {any} */ r) => String(r.name)));
    /** @type {Check[]} */
    const checks = [{ name: 'Session store', level: 'ok', detail: db }];
    if (tables.has('schema_version')) {
      try {
        const v = conn.prepare('SELECT MAX(version) AS v FROM schema_version').get()?.v;
        if (v > TESTED_SCHEMA) checks.push({ name: 'Schema version', level: 'info', detail: `${v}, newer than ${TESTED_SCHEMA}, the last one tested; the usage table check below says whether it can be read` });
        else checks.push({ name: 'Schema version', level: v == null ? 'warn' : 'ok', detail: v == null ? 'schema_version is empty' : String(v) });
      } catch (err) {
        checks.push({ name: 'Schema version', level: 'warn', detail: reason(err) });
      }
    } else {
      checks.push({ name: 'Schema version', level: 'warn', detail: 'no schema_version table (unknown Copilot CLI version)' });
    }
    if (!tables.has('assistant_usage_events')) {
      checks.push({ name: 'Usage table', level: 'fail', detail: 'assistant_usage_events is missing: this Copilot CLI does not record per-call usage' });
      return checks;
    }
    try {
      checkSchema(conn);
    } catch (err) {
      checks.push({ name: 'Usage table', level: 'fail', detail: reason(err) });
      return checks;
    }
    const row = conn.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS last FROM assistant_usage_events').get();
    const n = Number(row.n || 0);
    checks.push({ name: 'Usage table', level: 'ok', detail: n ? `${n} model calls, the last at ${new Date(String(row.last)).toLocaleString()}` : 'no model calls recorded yet' });
    return checks;
  } catch (err) {
    return [{ name: 'Session store', level: 'fail', detail: `cannot be opened: ${reason(err)}` }];
  } finally {
    if (conn) conn.close();
  }
}

/**
 * Whether the hook can show its notifications and the hard-stop dialog here, with the programs it
 * would use itself.
 * @param {string} platform
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [bin] Folder that replaces the system locations (tests).
 * @returns {Check}
 */
function uiCheck(platform, env, bin) {
  const ui = uiCommands(platform, findTools(platform, env, bin));
  const dialog = ui.dialog({ title: '', message: '', allowLabel: '', timeoutSec: 1 });
  const notify = ui.notify('', '');
  const found = [...new Set([dialog, notify].filter((c) => c !== null).map((c) => c.file))].join(', ');
  if (dialog && notify) return { name: 'Dialogs', level: 'ok', detail: found };
  const missing = [dialog ? '' : 'hard stops block without asking', notify ? '' : 'the hook cannot show notifications'].filter(Boolean).join('; ');
  const need = platform === 'darwin' ? '/usr/bin/osascript not found' : platform === 'win32' ? 'Windows PowerShell not found' : `${dialog ? '' : 'no zenity or kdialog'}${dialog || notify ? '' : ', '}${notify ? '' : 'no notify-send'}, or no desktop session`;
  return { name: 'Dialogs', level: 'warn', detail: `${found ? `${found}; ` : ''}${need}: ${missing}` };
}

/**
 * config.env checks: present, every line understood, values in range.
 * @param {string} file
 * @param {boolean} hookDirExists
 * @returns {Check[]}
 */
function configChecks(file, hookDirExists) {
  const cfg = readHookConfig(file);
  if (cfg.error) return [{ name: 'config.env', level: 'fail', detail: `${file} cannot be read (${cfg.error})` }];
  if (!cfg.exists) {
    return [{ name: 'config.env', level: hookDirExists ? 'warn' : 'info', detail: `${file} not found: the hook and report use the defaults (the VS Code extension writes it)` }];
  }
  const problems = [];
  if (cfg.ignoredLines.length) problems.push(`line ${cfg.ignoredLines.join(', ')} ignored (not TOKEN_ALERT_<NAME>=<number>)`);
  if (cfg.unknownKeys.length) problems.push(`unknown ${cfg.unknownKeys.join(', ')}`);
  const v = cfg.values;
  if ('TOKEN_ALERT_MONTHLY_BUDGET' in v && !(v.TOKEN_ALERT_MONTHLY_BUDGET > 0)) problems.push('TOKEN_ALERT_MONTHLY_BUDGET is 0, the default is used');
  if ('TOKEN_ALERT_WORKDAYS' in v && !(v.TOKEN_ALERT_WORKDAYS >= 1 && v.TOKEN_ALERT_WORKDAYS <= 31)) problems.push('TOKEN_ALERT_WORKDAYS is outside 1-31');
  if ('TOKEN_ALERT_CYCLE_START_DAY' in v && !(v.TOKEN_ALERT_CYCLE_START_DAY >= 1 && v.TOKEN_ALERT_CYCLE_START_DAY <= 28)) problems.push('TOKEN_ALERT_CYCLE_START_DAY is outside 1-28');
  if (v.TOKEN_ALERT_HARD_STOP === 1 && !v.TOKEN_ALERT_HARD_STOP_PROMPT && !v.TOKEN_ALERT_HARD_STOP_SESSION && !v.TOKEN_ALERT_HARD_STOP_DAY && !v.TOKEN_ALERT_HARD_STOP_MONTH && v.TOKEN_ALERT_HARD_STOP_MAX_EFFORT !== 1) {
    problems.push('hard stops are on but no limit is set');
  }
  const b = budgetFrom(v);
  const summary = `budget ${b.monthlyBudget} credits, $${b.usdPerCredit}/credit, ${b.workdays} workdays, cycle starts on day ${b.cycleStartDay}`;
  return [{ name: 'config.env', level: problems.length ? 'warn' : 'ok', detail: problems.length ? `${problems.join('; ')} (${summary})` : summary }];
}

/**
 * Every check, in display order.
 * @param {{ root: string, copilotHome: string, platform?: string, env?: NodeJS.ProcessEnv, uiBin?: string }} o
 *   platform, env and uiBin replace the running system's in tests of the environment checks.
 * @returns {Check[]}
 */
function runChecks(o) {
  const platform = o.platform || process.platform;
  const p = lifecycle.hookPaths(o.copilotHome);
  /** @type {Check[]} */
  const checks = [];

  checks.push({ name: 'Platform', level: PLATFORMS[platform] ? 'ok' : 'warn', detail: PLATFORMS[platform] || `${platform}: only macOS, Windows and Linux are supported` });
  const sqliteOk = sqlite.available();
  checks.push({ name: 'Node.js', level: sqliteOk ? 'ok' : 'fail', detail: `${process.versions.node}${sqliteOk ? ' with node:sqlite' : ' has no node:sqlite: 22.13 or later (or 23.4 or later) needed'}` });
  checks.push(uiCheck(platform, o.env || process.env, o.uiBin));
  checks.push({ name: 'Copilot CLI home', level: 'info', detail: o.copilotHome });

  if (sqliteOk) {
    checks.push(...storeChecks(path.join(o.copilotHome, 'session-store.db')));
  } else {
    checks.push({ name: 'Session store', level: 'fail', detail: 'not checked: node:sqlite is missing' });
  }

  const hook = lifecycle.hookStatus({ root: o.root, copilotHome: o.copilotHome, checkRuntime: true });
  /** @type {Record<string, CheckLevel>} */
  const hookLevel = { ok: 'ok', newer: 'ok', missing: 'warn', outdated: 'warn', failing: 'fail' };
  const impl = hook.state === 'missing' ? '' : ` [${hook.impl === 'node' ? `node${hook.nodePath ? ` ${hook.nodePath}` : ''}` : 'bash'}]`;
  checks.push({ name: 'Hook', level: hookLevel[hook.state], detail: `${hook.state}${impl}: ${hook.reason}` });
  if (hook.state !== 'missing') {
    // The bash hook, unlike the Node.js one, reads the store with the sqlite3 program.
    if (hook.impl === 'bash') {
      for (const bin of lifecycle.REQUIRED_BINS) checks.push({ name: path.basename(bin), level: isFile(bin) ? 'ok' : 'fail', detail: isFile(bin) ? bin : `${bin} not found: the bash hook cannot read usage` });
    }
    const at = (/** @type {number} */ s) => (s ? new Date(s * 1000).toLocaleString() : 'never');
    checks.push({ name: 'Hook checks', level: 'info', detail: `last successful ${at(hook.lastOk)}, last error ${at(hook.lastError)}` });
  }

  checks.push(...configChecks(p.config, fs.existsSync(p.dir) && !lifecycle.hookRemoved(o.copilotHome)));

  const errors = lastErrors(p.log);
  if (errors.length) checks.push({ name: 'Recent hook errors', level: 'info', detail: errors.join('\n') });
  return checks;
}

/** @type {Record<CheckLevel, string>} */
const MARK = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', info: '    ' };

/**
 * @param {Check[]} checks
 */
function formatChecks(checks) {
  const width = Math.max(...checks.map((c) => c.name.length));
  const pad = ' '.repeat(width + 9);
  const lines = checks.map((c) => {
    const [first, ...rest] = c.detail.split('\n');
    return [`[${MARK[c.level]}] ${c.name.padEnd(width)}  ${first}`, ...rest.map((l) => `${pad}${l}`)].join('\n');
  });
  const fails = checks.filter((c) => c.level === 'fail').length;
  const warns = checks.filter((c) => c.level === 'warn').length;
  lines.push('', fails ? `${fails} problem${fails > 1 ? 's' : ''} found${warns ? `, ${warns} warning${warns > 1 ? 's' : ''}` : ''}.` : warns ? `No problems, ${warns} warning${warns > 1 ? 's' : ''}.` : 'Everything looks fine.');
  return lines.join('\n');
}

/**
 * Runs `doctor`. Returns the exit code: 1 when a check failed.
 * @param {string[]} args
 * @param {{ root: string, copilotHome: string, out?: (s: string) => void, err?: (s: string) => void }} ctx
 */
async function runDoctor(args, ctx) {
  const out = ctx.out || ((s) => console.log(s));
  const err = ctx.err || ((s) => console.error(s));
  const json = args.includes('--json');
  const unknown = args.filter((a) => a !== '--json');
  if (unknown.length) {
    err(`Unknown option for doctor: ${unknown.join(' ')}`);
    return 2;
  }
  const checks = runChecks({ root: ctx.root, copilotHome: ctx.copilotHome });
  out(json ? JSON.stringify({ checks }, null, 2) : formatChecks(checks));
  return checks.some((c) => c.level === 'fail') ? 1 : 0;
}

module.exports = { runChecks, uiCheck, formatChecks, runDoctor, lastErrors, configChecks };
