'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { ROOT, tempDir, sqlite } = require('./helpers');
const { BASH_OK } = require('./hook-helpers');
const { billingCycle } = require('../usage');
const { parseOptions, parseDay, periodStart, readHookConfig, budgetFrom, parseReportArgs, clip, formatSummary } = require('../cli-report');
const { parseWatchArgs, watchLine } = require('../cli-watch');
const { runChecks } = require('../cli-doctor');

const CLI = path.join(ROOT, 'bin', 'cli.js');

// The tables and columns the CLI and usage.js read, as Copilot CLI creates them (schema version 11).
const STORE_SCHEMA = `
CREATE TABLE schema_version (version INTEGER NOT NULL);
INSERT INTO schema_version VALUES (11);
CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, host_type TEXT, branch TEXT, summary TEXT,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
  user_message TEXT, assistant_response TEXT, timestamp TEXT DEFAULT (datetime('now')));
CREATE TABLE assistant_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER, agent_id TEXT,
  model TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
  reasoning_tokens INTEGER, total_nano_aiu INTEGER, request_multiplier REAL, duration_ms INTEGER,
  time_to_first_token_ms INTEGER, initiator TEXT, api_endpoint TEXT, reasoning_effort TEXT, finish_reason TEXT,
  content_filter_triggered INTEGER, token_details_json TEXT, created_at TEXT DEFAULT (datetime('now')));
`;

const SECRET_SUMMARY = 'Refactor the secret payroll module';
const SECRET_CWD = '/Users/someone/work/secret-project';

/** A temp COPILOT_HOME with a session store. */
function home() {
  const dir = tempDir('copilot-meter-cli-');
  const db = path.join(dir, 'session-store.db');
  sqlite(db, STORE_SCHEMA);
  const h = {
    dir,
    db,
    hookDir: path.join(dir, 'hooks', 'token-alert'),
    /** @param {string} id @param {{ repository?: string, cwd?: string, summary?: string }} s */
    session(id, s) {
      const q = (/** @type {string|undefined} */ v) => (v === undefined ? 'NULL' : `'${v.replace(/'/g, "''")}'`);
      sqlite(db, `INSERT INTO sessions (id, cwd, repository, summary) VALUES (${q(id)}, ${q(s.cwd)}, ${q(s.repository)}, ${q(s.summary)});`);
    },
    /** @param {string} session @param {number} credits @param {{ model?: string, effort?: string, at?: Date }} [o] */
    usage(session, credits, o = {}) {
      sqlite(db, `INSERT INTO assistant_usage_events (session_id, model, total_nano_aiu, reasoning_effort, input_tokens, created_at)
        VALUES ('${session}', '${o.model || 'claude-sonnet'}', ${Math.round(credits * 1e9)}, '${o.effort || 'high'}', 1000,
        '${(o.at || new Date(Date.now() - 60000)).toISOString()}');`);
    },
    /** @param {string} text */
    config(text) {
      fs.mkdirSync(h.hookDir, { recursive: true });
      fs.writeFileSync(path.join(h.hookDir, 'config.env'), text);
    },
    env() {
      return { PATH: process.env.PATH || '/usr/bin:/bin', HOME: dir, USERPROFILE: dir, COPILOT_HOME: dir, LANG: 'en_US.UTF-8', ...(process.env.TZ ? { TZ: process.env.TZ } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
    },
    /** @param {...string} args */
    run(...args) {
      const r = spawnSync(process.execPath, [CLI, ...args], { env: h.env(), encoding: 'utf8', timeout: 60000 });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    /** @param {...string} args */
    json(...args) {
      const r = h.run(...args);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    },
  };
  return h;
}

/** A store with two sessions in two repositories and two models. */
function populated() {
  const h = home();
  h.session('s1', { repository: 'acme/api', cwd: SECRET_CWD, summary: SECRET_SUMMARY });
  h.session('s2', { cwd: SECRET_CWD, summary: 'Other work' });
  h.usage('s1', 30, { model: 'claude-opus', effort: 'max' });
  h.usage('s1', 10, { model: 'claude-sonnet' });
  h.usage('s2', 5, { model: 'claude-sonnet', effort: 'medium' });
  return h;
}

test('parseOptions accepts --name value, --name=value and flags, and rejects the rest', () => {
  const spec = /** @type {const} */ ({ period: 'string', json: 'boolean' });
  assert.deepEqual(parseOptions(['--period', 'week', '--json'], spec), { ok: true, options: { period: 'week', json: true } });
  assert.deepEqual(parseOptions(['--period=all'], spec), { ok: true, options: { period: 'all' } });
  assert.equal(parseOptions(['--period'], spec).ok, false);
  assert.equal(parseOptions(['--period', '--json'], spec).ok, false);
  assert.equal(parseOptions(['--json=1'], spec).ok, false);
  assert.equal(parseOptions(['--nope'], spec).ok, false);
  assert.equal(parseOptions(['week'], spec).ok, false);
});

test('parseDay accepts real dates only; periodStart follows the billing cycle', () => {
  assert.equal(parseDay('2026-02-30'), null);
  assert.equal(parseDay('2026-2-3'), null);
  assert.equal(parseDay('2026-12-01')?.getTime(), new Date(2026, 11, 1).getTime());
  const now = new Date(2026, 11, 22, 15, 30);
  assert.equal(periodStart('today', 1, now)?.getTime(), new Date(2026, 11, 22).getTime());
  assert.equal(periodStart('week', 1, now)?.getTime(), new Date(2026, 11, 16).getTime());
  assert.equal(periodStart('30d', 1, now)?.getTime(), new Date(2026, 10, 23).getTime());
  assert.equal(periodStart('month', 1, now)?.getTime(), new Date(2026, 11, 1).getTime());
  assert.equal(periodStart('month', 25, now)?.getTime(), new Date(2026, 10, 25).getTime());
  assert.equal(periodStart('all', 1, now), null);
});

test('report options are validated; --since alone means all time from that day', () => {
  assert.equal(parseReportArgs(['--period', 'year']).ok, false);
  assert.equal(parseReportArgs(['--by', 'branch']).ok, false);
  assert.equal(parseReportArgs(['--since', 'yesterday']).ok, false);
  const r = parseReportArgs(['--since', '2026-12-01']);
  assert.ok(r.ok);
  assert.equal(r.value.request.period, 'all');
  assert.equal(r.value.request.by, 'model');
  assert.equal(r.value.detailed, true);
  const plain = parseReportArgs(['--json']);
  assert.ok(plain.ok);
  assert.equal(plain.value.detailed, false);
});

test('config.env is read like the hook reads it: first line wins, other lines are ignored', () => {
  const h = home();
  h.config('TOKEN_ALERT_MONTHLY_BUDGET=500\nTOKEN_ALERT_MONTHLY_BUDGET=9\n# comment\nTOKEN_ALERT_WORKDAYS=abc\nTOKEN_ALERT_FOO=1\n\n');
  const cfg = readHookConfig(path.join(h.hookDir, 'config.env'));
  assert.equal(cfg.values.TOKEN_ALERT_MONTHLY_BUDGET, 500);
  assert.deepEqual(cfg.ignoredLines, [4]);
  assert.deepEqual(cfg.unknownKeys, ['TOKEN_ALERT_FOO']);
  assert.deepEqual(budgetFrom(cfg.values), { monthlyBudget: 500, usdPerCredit: 0.01, workdays: 21, cycleStartDay: 1 });
  assert.deepEqual(budgetFrom(cfg.values, { TOKEN_ALERT_MONTHLY_BUDGET: '900', TOKEN_ALERT_WORKDAYS: '20.5', TOKEN_ALERT_CYCLE_START_DAY: 'x' }),
    { monthlyBudget: 500, usdPerCredit: 0.01, workdays: 20, cycleStartDay: 1 }, 'config.env, then the environment, then the default, as in the hook');
});

test('help lists report, doctor and watch with their options', () => {
  const h = home();
  const r = h.run('--help');
  assert.equal(r.status, 0);
  for (const s of ['--period today|week|month|30d|all', '--by model|repo|effort|day|session', '--since YYYY-MM-DD', 'doctor', 'watch [--interval N]']) {
    assert.ok(r.stdout.includes(s), s);
  }
});

test('report without options prints the summary; --json leaves out the summary and cwd unless --verbose (SEC-10)', () => {
  const h = populated();
  const text = h.run('report');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /This month\s+\$0\.45/);
  assert.match(text.stdout, /Last session/);

  const plain = h.run('report', '--json');
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!plain.stdout.includes(SECRET_SUMMARY.slice(0, 10)) && !plain.stdout.includes('Other work'), 'no summary');
  assert.ok(!plain.stdout.includes('secret-project'), 'no cwd');
  const j = JSON.parse(plain.stdout);
  assert.equal(j.summary.lastSession.id, 's2');
  assert.ok(!('summary' in j.summary.lastSession) && !('cwd' in j.summary.lastSession));

  const verbose = h.json('report', '--json', '--verbose');
  assert.ok(j.summary.liveSessions.length > 0);
  for (const l of j.summary.liveSessions) assert.ok(!('summary' in l) && !('cwd' in l), 'SEC-10: live sessions are redacted too');
  assert.equal(verbose.summary.lastSession.summary, 'Other work');
  assert.equal(verbose.summary.lastSession.cwd, SECRET_CWD);
});

test('DATA-2: the summary shows the forecast range, or that there is not enough data', () => {
  const summary = /** @type {any} */ ({ monthCredits: 700, weekCredits: 300, dayCredits: 50, hourCredits: 0, lastSession: null });
  const line = (/** @type {Date} */ now) => /^Forecast.*/m.exec(formatSummary(summary, budgetFrom({}), now))?.[0];
  assert.match(String(line(new Date(2026, 11, 22, 12))), /^Forecast +\$[\d.]+  at the current pace, range \$[\d.]+ to \$[\d.]+$/);
  assert.match(String(line(new Date(2026, 11, 2, 12))), /^Forecast +-  not enough data yet$/);
});

test('report --by model prints a table sorted by cost with a total', () => {
  const h = populated();
  const r = h.run('report', '--period', 'all', '--by', 'model');
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  assert.match(lines[0], /^All time \(all recorded usage\), by model/);
  assert.match(lines[2], /^Model\s+Cost\s+Credits\s+Share\s+Calls\s+Sessions$/);
  assert.match(lines[4], /^claude-opus\s+\$0\.30\s+30\s+67%\s+1\s+1$/);
  assert.match(lines[5], /^claude-sonnet\s+\$0\.15\s+15\s+33%\s+2\s+2$/);
  assert.match(r.stdout, /Total \$0\.45 · 45 credits · 3 calls · 2 sessions/);
});

test('report --by effort and --by repo; the working directory is used only with --verbose', () => {
  const h = populated();
  const effort = h.json('report', '--by', 'effort', '--json');
  assert.deepEqual(effort.rows.map((/** @type {any} */ r) => [r.key, r.credits]), [['max', 30], ['high', 10], ['medium', 5]]);
  assert.equal(effort.period, 'month');

  const repo = h.run('report', '--by', 'repo', '--json');
  assert.equal(repo.status, 0, repo.stderr);
  assert.ok(!repo.stdout.includes('secret-project'));
  assert.deepEqual(JSON.parse(repo.stdout).rows.map((/** @type {any} */ r) => r.key), ['acme/api', '(no repository)']);
  const repoVerbose = h.json('report', '--by', 'repo', '--json', '--verbose');
  assert.deepEqual(repoVerbose.rows.map((/** @type {any} */ r) => r.key), ['acme/api', SECRET_CWD]);
});

test('report --by session hides summaries unless --verbose', () => {
  const h = populated();
  const plain = h.run('report', '--by', 'session', '--json');
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!plain.stdout.includes(SECRET_SUMMARY) && !plain.stdout.includes('secret-project'));
  const rows = JSON.parse(plain.stdout).rows;
  assert.deepEqual(rows.map((/** @type {any} */ r) => [r.key, r.calls, r.credits]), [['s1', 2, 40], ['s2', 1, 5]]);
  assert.ok(Math.abs(rows[0].usd - 0.4) < 1e-9);

  const table = h.run('report', '--by', 'session');
  assert.ok(!table.stdout.includes(SECRET_SUMMARY));
  const verbose = h.run('report', '--by', 'session', '--verbose');
  assert.match(verbose.stdout, /Summary/);
  assert.ok(verbose.stdout.includes(SECRET_SUMMARY));
  const verboseJson = h.json('report', '--by', 'session', '--json', '--verbose');
  assert.equal(verboseJson.rows[0].summary, SECRET_SUMMARY);
  assert.equal(verboseJson.rows[0].cwd, SECRET_CWD);
});

test('report --by day lists days in order; --since drops earlier usage', () => {
  const h = home();
  const day = (/** @type {number} */ back) => new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() - back, 12);
  h.usage('a', 1, { at: day(40) });
  h.usage('a', 2, { at: day(3) });
  h.usage('b', 4, { at: day(1) });
  const local = (/** @type {Date} */ d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const all = h.json('report', '--period', 'all', '--by', 'day', '--json');
  assert.deepEqual(all.rows.map((/** @type {any} */ r) => r.key), [local(day(40)), local(day(3)), local(day(1))]);
  const recent = h.json('report', '--period', '30d', '--by', 'day', '--json');
  assert.equal(recent.totals.credits, 6);

  const since = h.json('report', '--since', local(day(2)), '--by', 'day', '--json');
  assert.deepEqual(since.rows.map((/** @type {any} */ r) => r.key), [local(day(1))]);
  assert.equal(since.from, new Date(day(2).getFullYear(), day(2).getMonth(), day(2).getDate()).toISOString());
  // With --period the later start wins.
  const both = h.json('report', '--period', 'all', '--since', local(day(5)), '--json');
  assert.equal(both.totals.credits, 6);

  const bad = h.run('report', '--since', '2026-13-01');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--since must be a date/);
});

test('report --period month follows TOKEN_ALERT_CYCLE_START_DAY', () => {
  const h = home();
  const start = billingCycle(15).start;
  h.usage('a', 7, { at: new Date(start.getTime() - 3600 * 1000) });
  h.usage('a', 3, { at: new Date(Math.max(start.getTime() + 60000, Date.now() - 60000)) });
  h.config('TOKEN_ALERT_CYCLE_START_DAY=15\nTOKEN_ALERT_USD_PER_CREDIT=0.04\n');
  const r = h.json('report', '--period', 'month', '--json');
  assert.equal(r.from, start.toISOString());
  assert.equal(r.totals.credits, 3);
  assert.ok(Math.abs(r.totals.usd - 0.12) < 1e-9);
  assert.equal(r.budget.cycleStartDay, 15);
  const text = h.run('report', '--period', 'month');
  assert.match(text.stdout, /This billing month/);
  assert.match(text.stdout, /0% of the 1,900-credit monthly budget/);
});

test('report: bad options exit with 2, a missing store with 1', () => {
  const h = home();
  assert.equal(h.run('report', '--period', 'year').status, 2);
  assert.equal(h.run('report', '--by').status, 2);
  assert.equal(h.run('report', '--bogus').status, 2);
  fs.rmSync(h.db);
  const r = h.run('report', '--period', 'week');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /session store not found/);
});

test('report on an empty period says so', () => {
  const h = home();
  const r = h.run('report', '--period', 'today');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /No Copilot CLI usage in this period/);
});

test('doctor: a healthy home passes and names the hook implementation and schema version', () => {
  const h = populated();
  const install = h.run('install-hook');
  assert.equal(install.status, 0, install.stderr);
  h.config('TOKEN_ALERT_MONTHLY_BUDGET=1900\nTOKEN_ALERT_CYCLE_START_DAY=1\n');
  const r = h.run('doctor');
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /\[ok  \] Node\.js\s+\d+\.\S+ with node:sqlite/);
  assert.doesNotMatch(r.stdout, /\] sqlite3 /, 'only the bash hook needs the sqlite3 program');
  assert.match(r.stdout, /\[ok  \] Schema version\s+11/);
  assert.match(r.stdout, /\[ok  \] Usage table\s+3 model calls/);
  assert.match(r.stdout, /\[ok  \] Hook\s+ok \[node /);
  assert.match(r.stdout, /\[ok  \] config\.env\s+budget 1900 credits/);
  assert.match(r.stdout, /Everything looks fine|No problems/);

  if (!BASH_OK) return;
  const bash = h.run('install-hook', '--bash');
  assert.equal(bash.status, 0, bash.stderr);
  const j = JSON.parse(h.run('doctor', '--json').stdout);
  const hook = j.checks.find((/** @type {any} */ c) => c.name === 'Hook');
  assert.equal(hook.level, 'ok');
  assert.match(hook.detail, /\[bash\]/);
  assert.equal(j.checks.find((/** @type {any} */ c) => c.name === 'sqlite3').level, 'ok');
});

test('doctor: every supported platform passes, with the dialog programs the hook would use there', () => {
  const h = home();
  const bin = path.join(h.dir, 'bin');
  fs.mkdirSync(bin);
  const check = (/** @type {string} */ platform, /** @type {string} */ name) => {
    const c = runChecks({ root: ROOT, copilotHome: h.dir, platform, env: { DISPLAY: ':0' }, uiBin: bin }).find((x) => x.name === name);
    assert.ok(c, name);
    return c;
  };
  for (const [platform, label] of [['darwin', 'macOS'], ['win32', 'Windows'], ['linux', 'Linux']]) {
    assert.deepEqual(check(platform, 'Platform'), { name: 'Platform', level: 'ok', detail: label });
    assert.equal(check(platform, 'Dialogs').level, 'warn', `${platform} without dialog programs`);
  }
  assert.equal(check('aix', 'Platform').level, 'warn');
  fs.writeFileSync(path.join(bin, 'notify-send'), '');
  assert.match(check('linux', 'Dialogs').detail, /notify-send; no zenity or kdialog, or no desktop session: hard stops block without asking$/);
  for (const f of ['osascript', 'powershell.exe', 'kdialog']) fs.writeFileSync(path.join(bin, f), '');
  for (const platform of ['darwin', 'win32', 'linux']) assert.equal(check(platform, 'Dialogs').level, 'ok', platform);
});

test('doctor: a store with an unknown layout fails and names what is missing', () => {
  const h = home();
  sqlite(h.db, 'DROP TABLE turns;');
  const r = h.run('doctor');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /\[FAIL\] Usage table\s+.*missing table turns/);
  sqlite(h.db, 'DROP TABLE assistant_usage_events;');
  assert.match(h.run('doctor').stdout, /\[FAIL\] Usage table\s+assistant_usage_events is missing/);
  fs.writeFileSync(h.db, 'not a database, but long enough to be read as one'.repeat(20));
  assert.match(h.run('doctor').stdout, /\[FAIL\] Session store\s+cannot be opened/);
});

test('doctor: a schema version newer than the tested one is noted, not a problem', () => {
  const h = populated();
  const before = h.run('report', '--json').stdout;
  sqlite(h.db, 'UPDATE schema_version SET version = 12; ALTER TABLE assistant_usage_events ADD COLUMN added_later TEXT;');
  assert.equal(JSON.parse(h.run('report', '--json').stdout).summary.monthCredits, JSON.parse(before).summary.monthCredits, 'the report still works');
  const r = h.run('doctor');
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /\[ {4}\] Schema version\s+12, newer than 11, the last one tested; the usage table check below says whether it can be read/);
  assert.match(r.stdout, /\[ok  \] Usage table\s+3 model calls/);
});

test('doctor: a missing store fails; a missing hook and config.env only warn', () => {
  const h = home();
  const ok = h.run('doctor');
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /\[warn\] Hook\s+missing/);
  fs.rmSync(h.db);
  const r = h.run('doctor');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /\[FAIL\] Session store\s+not found/);
  assert.match(r.stdout, /1 problem found/);
});

test('doctor: a failing hook fails and shows the last five errors; bad config.env lines warn', () => {
  const h = populated();
  assert.equal(h.run('install-hook').status, 0);
  const state = path.join(h.hookDir, 'state');
  fs.mkdirSync(state, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(state, 'last-ok'), `${now - 600}\n`);
  fs.writeFileSync(path.join(state, 'last-error'), `${now - 60}\n`);
  const log = [];
  for (let i = 1; i <= 7; i++) log.push(`2026-12-22 10:0${i}:00 error: usage query failed #${i}`);
  log.splice(3, 0, '2026-12-22 10:03:30 month 50% reached: 950 credits');
  fs.writeFileSync(path.join(state, 'alerts.log'), `${log.join('\n')}\n`);
  h.config('TOKEN_ALERT_MONTHLY_BUDGET=1900\nTOKEN_ALERT_CYCLE_START_DAY=31\nnot a setting\n');

  const r = h.run('doctor');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /\[FAIL\] Hook\s+failing \[node /);
  assert.match(r.stdout, /\[warn\] config\.env\s+line 3 ignored.*TOKEN_ALERT_CYCLE_START_DAY is outside 1-28/);
  assert.ok(!r.stdout.includes('failed #2'), 'only the last five errors');
  for (let i = 3; i <= 7; i++) assert.ok(r.stdout.includes(`usage query failed #${i}`), `error ${i}`);
  assert.ok(!r.stdout.includes('950 credits'), 'only error lines');

  h.config('TOKEN_ALERT_HARD_STOP=1\n');
  assert.match(h.run('doctor').stdout, /hard stops are on but no limit is set/);
  h.config('TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_PROMPT=100\n');
  assert.match(h.run('doctor').stdout, /\[ok  \] config\.env/, 'a prompt limit is a limit');
});

/**
 * Starts `watch`, waits for `lines` lines, sends SIGINT and resolves with the output and exit code.
 * @param {ReturnType<typeof home>} h @param {string[]} args @param {number} lines
 * @returns {Promise<{ status: number | null, stdout: string }>}
 */
function watchFor(h, args, lines) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, 'watch', ...args], { env: h.env() });
    let stdout = '';
    let sent = false;
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      reject(new Error(`watch timed out: ${stdout}`));
    }, 30000);
    p.stdout.on('data', (c) => {
      stdout += c;
      if (!sent && stdout.split('\n').length > lines) {
        sent = true;
        p.kill('SIGINT');
      }
    });
    p.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout });
    });
  });
}

test('watch prints a live line per interval without clearing a non-terminal, and exits cleanly on Ctrl-C', async () => {
  const h = populated();
  const r = await watchFor(h, ['--interval', '1'], 2);
  // Windows has no SIGINT for a child process: kill() ends it at once.
  if (process.platform !== 'win32') assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes('\x1b') && !r.stdout.includes('\r'), 'no terminal control codes');
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.length >= 2);
  // In the first hour of a day or month, the fixture's calls can belong to the one before.
  const early = new Date().getHours() === 0;
  const [today, month] = early ? ['\\$0\\.\\d\\d', '\\$0\\.\\d\\d \\(\\d%\\)'] : ['\\$0\\.45', '\\$0\\.45 \\(2%\\)'];
  assert.match(lines[0], new RegExp(`^\\d\\d:\\d\\d:\\d\\d {2}· {2}session \\$0\\.05 \\(1 call, live\\) {2}· {2}today ${today} {2}· {2}month ${month} {2}· {2}last hour \\$0\\.45\\/h$`));
});

test('watch: 100% only when the budget is used up, and a dash for a session without a recorded cost', () => {
  const line = (/** @type {number} */ month, /** @type {number|null} */ session) => watchLine(/** @type {any} */ ({
    monthCredits: month, weekCredits: 0, dayCredits: 0, hourCredits: 0, monthCalls: 1, dayCalls: 1,
    lastSession: { id: 'sess-1', lastAt: new Date().toISOString(), credits: session, calls: 1 },
  }), budgetFrom({ TOKEN_ALERT_MONTHLY_BUDGET: 100 }));
  assert.match(line(99.6, 0), /\(99%\)/);
  assert.match(line(29, 0), /session \$0\.00 .*\(29%\)/);
  assert.match(line(100, null), /session — .*\(100%\)/);
});

test('P4-11: watch ends quietly when its reader goes away', async () => {
  const h = populated();
  const p = spawn(process.execPath, [CLI, 'watch', '--interval', '1'], { env: h.env() });
  let stderr = '';
  p.stderr.on('data', (c) => { stderr += c; });
  p.stdout.once('data', () => p.stdout.destroy());
  const timer = setTimeout(() => p.kill('SIGKILL'), 20000);
  const status = await new Promise((r) => p.on('close', r));
  clearTimeout(timer);
  assert.equal(status, 0);
  assert.equal(stderr, '');
});

test('P4-11: control characters of session texts do not reach the terminal', () => {
  assert.equal(clip('a\x1b[31mred\x07\x9b2J\nb', 60), 'a [31mred 2J b');
});

test('CLI excerpts count whole Unicode code points including the ellipsis', () => {
  assert.equal(clip('a😀bc', 3), 'a😀…');
  assert.equal(clip('a😀b', 3), 'a😀b');
  assert.equal(clip('😀', 1), '😀');
  assert.equal(clip('😀b', 1), '…');
  assert.equal(clip('a', 0), '');
});

test('watch validates --interval and needs the store', () => {
  assert.deepEqual(parseWatchArgs([]), { ok: true, interval: 10 });
  assert.deepEqual(parseWatchArgs(['--interval=30']), { ok: true, interval: 30 });
  for (const bad of ['0', '3601', '1.5', 'x']) assert.equal(parseWatchArgs(['--interval', bad]).ok, false, bad);
  const h = home();
  const r = h.run('watch', '--interval', '0');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--interval must be/);
  fs.rmSync(h.db);
  assert.equal(h.run('watch').status, 1);
});

test('the summary and watch add the VS Code Chat cost that the extension left in config.env', () => {
  const h = populated();
  const d = new Date();
  const date = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  h.config(`TOKEN_ALERT_CHAT_MONTH=55\nTOKEN_ALERT_CHAT_DAY=20\nTOKEN_ALERT_CHAT_DATE=${date}\n`);
  const r = h.run('report');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /This month\s+\$1\.00/);
  assert.match(r.stdout, /include usage that is not in the Copilot CLI store \(Local chats in VS Code, and CLI sessions kept only as logs\), as VS Code last reported it: \$0\.20 today, \$0\.55 this month/);
  assert.equal(h.json('report', '--json').summary.monthCredits, 100);
  assert.deepEqual(readHookConfig(path.join(h.hookDir, 'config.env')).unknownKeys, []);
});

test('report: unpriced calls, blank sessions, odd timestamps and completed per cent', () => {
  const h = home();
  const now = Date.now();
  h.config('TOKEN_ALERT_MONTHLY_BUDGET=1000\n');
  h.usage('a', 999.9, { at: new Date(now - 1000) });
  h.usage('  ', 0.0004, { at: new Date(now - 1000), model: 'small' });
  h.usage('later', 50, { at: new Date(now + 3 * 86400000) });
  sqlite(h.db, `INSERT INTO assistant_usage_events (session_id, model, total_nano_aiu, created_at) VALUES ('a', 'free?', NULL, '${new Date(now - 1000).toISOString().slice(0, 19).replace('T', ' ')}');`);
  const r = h.json('report', '--period', 'today', '--json');
  assert.deepEqual([r.totals.calls, r.totals.pricedCalls, r.totals.sessions, r.totals.credits], [3, 2, 1, 999.9004]);
  const free = r.rows.find((/** @type {any} */ x) => x.key === 'free?');
  assert.deepEqual([free.credits, free.usd], [null, null]);
  const text = h.run('report', '--period', 'month').stdout;
  assert.match(text, /free\? +— +— +—/);
  assert.match(text, /small +\$0\.00 +0\.0004/);
  assert.match(text, /1 calls without a recorded cost · at least 99% of the 1,000-credit/);
  assert.match(h.run('report').stdout, /This month .* 999\.9004 \/ 1,000 credits · at least 99%/);
  assert.equal(r.rows[0].share, null, 'no share of an incomplete total');
});

test('report: unpriced, partial and complete periods; the JSON has no forecast without all prices', () => {
  const h = home();
  h.usage('s', 0);
  assert.doesNotMatch(h.run('report').stdout, /partial|no recorded prices|at least/);
  assert.equal(typeof h.json('report', '--json').status.forecastCredits, 'number');
  sqlite(h.db, 'UPDATE assistant_usage_events SET total_nano_aiu = NULL');
  const none = h.run('report').stdout;
  for (const label of ['Last hour', 'Today', 'Last 7 days', 'This month']) assert.match(none, new RegExp(`^${label} +— +no recorded prices$`, 'm'));
  assert.equal(h.json('report', '--json').summary.pricing.month, 'unknown');
  h.usage('s', 1);
  const partial = h.run('report').stdout;
  assert.match(partial, /^Today .*at least \d+% of the .*\(partial\)$/m);
  assert.match(partial, /^Forecast +— +some calls/m);
  assert.match(partial, /2 calls · partial cost \(1 of 2 calls priced\)/);
  const st = h.json('report', '--json').status;
  assert.deepEqual([st.forecastCredits, st.forecastLowCredits, st.forecastHighCredits], [null, null, null]);
});

test('--help of a command prints the help and changes nothing', () => {
  const h = home();
  h.config('TOKEN_ALERT_MONTHLY_BUDGET=1000\n');
  for (const cmd of ['install-hook', 'uninstall-hook', 'hook-status', 'report', 'doctor', 'watch']) {
    for (const flag of ['--help', '-h']) {
      const r = h.run(cmd, flag);
      assert.equal(r.status, 0, `${cmd} ${flag}`);
      assert.match(r.stdout, /Usage:/);
    }
  }
  assert.deepEqual(fs.readdirSync(h.hookDir), ['config.env']);
  assert.equal(fs.existsSync(path.join(h.dir, 'hooks', 'token-alert.json')), false);
});
