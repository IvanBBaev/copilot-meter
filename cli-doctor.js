// @ts-check
'use strict';

/**
 * `copilot-meter doctor`: checks what the meter and the hook depend on and says what is wrong.
 * Read-only: it opens the session store with sqlite3 -readonly and only reads hook files.
 */

const fs = require('fs');
const path = require('path');
const lifecycle = require('./hook-lifecycle');
const { runQuery } = require('./usage');
const { readHookConfig, budgetFrom, clip } = require('./cli-report');

/** @typedef {'ok' | 'warn' | 'fail' | 'info'} CheckLevel */
/** @typedef {{ name: string, level: CheckLevel, detail: string }} Check */

/** @param {string} file */
function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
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
 * Session store checks: found, readable, schema version, usage table.
 * @param {string} db
 * @returns {Promise<Check[]>}
 */
async function storeChecks(db) {
  if (!fs.existsSync(db)) {
    return [{ name: 'Session store', level: 'fail', detail: `not found: ${db} (run Copilot CLI once, or set COPILOT_HOME)` }];
  }
  try {
    fs.accessSync(db, fs.constants.R_OK);
  } catch {
    return [{ name: 'Session store', level: 'fail', detail: `not readable: ${db}` }];
  }
  /** @type {Set<string>} */
  let tables;
  try {
    tables = new Set((await runQuery(db, `SELECT name FROM sqlite_master WHERE type = 'table'`)).map((r) => String(r.name)));
  } catch (err) {
    return [{ name: 'Session store', level: 'fail', detail: `cannot be opened: ${clip(err instanceof Error ? err.message : String(err), 200)}` }];
  }
  /** @type {Check[]} */
  const checks = [{ name: 'Session store', level: 'ok', detail: db }];
  if (tables.has('schema_version')) {
    try {
      const rows = await runQuery(db, 'SELECT MAX(version) AS v FROM schema_version');
      const v = rows[0]?.v;
      checks.push({ name: 'Schema version', level: v == null ? 'warn' : 'ok', detail: v == null ? 'schema_version is empty' : String(v) });
    } catch (err) {
      checks.push({ name: 'Schema version', level: 'warn', detail: clip(err instanceof Error ? err.message : String(err), 200) });
    }
  } else {
    checks.push({ name: 'Schema version', level: 'warn', detail: 'no schema_version table (unknown Copilot CLI version)' });
  }
  if (!tables.has('assistant_usage_events')) {
    checks.push({ name: 'Usage table', level: 'fail', detail: 'assistant_usage_events is missing: this Copilot CLI does not record per-call usage' });
  } else {
    const rows = await runQuery(db, 'SELECT COUNT(*) AS n, MAX(created_at) AS last FROM assistant_usage_events');
    const n = Number(rows[0]?.n || 0);
    checks.push({ name: 'Usage table', level: 'ok', detail: n ? `${n} model calls, the last at ${new Date(String(rows[0].last)).toLocaleString()}` : 'no model calls recorded yet' });
  }
  return checks;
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
  if (v.TOKEN_ALERT_HARD_STOP === 1 && !v.TOKEN_ALERT_HARD_STOP_SESSION && !v.TOKEN_ALERT_HARD_STOP_DAY && !v.TOKEN_ALERT_HARD_STOP_MONTH && v.TOKEN_ALERT_HARD_STOP_MAX_EFFORT !== 1) {
    problems.push('hard stops are on but no limit is set');
  }
  const b = budgetFrom(v);
  const summary = `budget ${b.monthlyBudget} credits, $${b.usdPerCredit}/credit, ${b.workdays} workdays, cycle starts on day ${b.cycleStartDay}`;
  return [{ name: 'config.env', level: problems.length ? 'warn' : 'ok', detail: problems.length ? `${problems.join('; ')} (${summary})` : summary }];
}

/**
 * Every check, in display order.
 * @param {{ root: string, copilotHome: string, platform?: string, nodeVersion?: string, bins?: { sqlite3: string, osascript: string } }} o
 * @returns {Promise<Check[]>}
 */
async function runChecks(o) {
  const platform = o.platform || process.platform;
  const nodeVersion = o.nodeVersion || process.versions.node;
  const bins = o.bins || { sqlite3: '/usr/bin/sqlite3', osascript: '/usr/bin/osascript' };
  const p = lifecycle.hookPaths(o.copilotHome);
  /** @type {Check[]} */
  const checks = [];

  checks.push({ name: 'Platform', level: platform === 'darwin' ? 'ok' : 'warn', detail: platform === 'darwin' ? 'macOS' : `${platform}: only macOS is supported` });
  const major = Number(nodeVersion.split('.')[0]);
  checks.push({ name: 'Node.js', level: major >= lifecycle.MIN_NODE_MAJOR ? 'ok' : 'fail', detail: `${nodeVersion}${major >= lifecycle.MIN_NODE_MAJOR ? '' : ` (${lifecycle.MIN_NODE_MAJOR} or later needed)`}` });
  const sqliteOk = isExecutable(bins.sqlite3);
  checks.push({ name: 'sqlite3', level: sqliteOk ? 'ok' : 'fail', detail: sqliteOk ? bins.sqlite3 : `${bins.sqlite3} not found: usage cannot be read` });
  const osaOk = isExecutable(bins.osascript);
  checks.push({ name: 'osascript', level: osaOk ? 'ok' : 'warn', detail: osaOk ? bins.osascript : `${bins.osascript} not found: the hook cannot show popups or dialogs` });
  checks.push({ name: 'Copilot CLI home', level: 'info', detail: o.copilotHome });

  if (sqliteOk) {
    checks.push(...await storeChecks(path.join(o.copilotHome, 'session-store.db')));
  } else {
    checks.push({ name: 'Session store', level: 'fail', detail: 'not checked: sqlite3 is missing' });
  }

  const hook = lifecycle.hookStatus({ root: o.root, copilotHome: o.copilotHome });
  /** @type {Record<string, CheckLevel>} */
  const hookLevel = { ok: 'ok', newer: 'ok', missing: 'warn', outdated: 'warn', failing: 'fail' };
  const impl = hook.state === 'missing' ? '' : ` [${hook.impl === 'node' ? `node${hook.nodePath ? ` ${hook.nodePath}` : ''}` : 'bash'}]`;
  checks.push({ name: 'Hook', level: hookLevel[hook.state], detail: `${hook.state}${impl}: ${hook.reason}` });
  if (hook.state !== 'missing') {
    const at = (/** @type {number} */ s) => (s ? new Date(s * 1000).toLocaleString() : 'never');
    checks.push({ name: 'Hook checks', level: 'info', detail: `last successful ${at(hook.lastOk)}, last error ${at(hook.lastError)}` });
  }

  checks.push(...configChecks(p.config, fs.existsSync(p.dir)));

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
  const checks = await runChecks({ root: ctx.root, copilotHome: ctx.copilotHome });
  out(json ? JSON.stringify({ checks }, null, 2) : formatChecks(checks));
  return checks.some((c) => c.level === 'fail') ? 1 : 0;
}

module.exports = { runChecks, formatChecks, runDoctor, lastErrors, configChecks };
