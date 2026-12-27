'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir, sqlite, createStore } = require('./helpers');
const ex = require('../export');

const NOW = new Date(2026, 11, 22, 12, 0, 0);
const cfg = { usdPerCredit: 0.01, monthlyBudget: 1900, billingCycleStartDay: 1, topN: 15, hidePrompts: false };

test('6.5: CSV fields are quoted per RFC 4180 and formulas are defused', () => {
  assert.equal(ex.csvCell('plain'), 'plain');
  assert.equal(ex.csvCell('a,b'), '"a,b"');
  assert.equal(ex.csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(ex.csvCell('two\nlines'), '"two\nlines"');
  assert.equal(ex.csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(ex.csvCell('-1+2'), "'-1+2");
  assert.equal(ex.csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(ex.csvCell(-1.5), '-1.5');
  assert.equal(ex.csvCell(null), '');
  assert.equal(ex.csvCell(NaN), '');
  assert.equal(ex.toCsv([{ key: 'a', header: 'A' }, { key: 'b', header: 'B, b' }], [{ a: 1, b: 'x' }, { a: 2 }]), 'A,"B, b"\r\n1,x\r\n2,\r\n');
});

test('CSV protects formula prefixes after whitespace without trimming the original field', () => {
  for (const text of ['  =1', ' +2', '\uFEFF-3', '\u00A0@name']) {
    assert.equal(ex.csvCell(text), "'" + text);
  }
  assert.equal(ex.csvCell('\n=1'), "\"'\n=1\"");
  assert.equal(ex.csvCell('  release-1'), '  release-1');
  assert.equal(ex.csvCell(''), '');
  assert.equal(ex.csvCell(-2), '-2');
});

test('6.5: the per-call CSV adds the dollar amount and has no text columns beyond model, repo and branch', () => {
  const csv = ex.callsCsv([{ createdAt: '2026-12-22T10:00:00.000Z', sessionId: 's1', model: 'gpt', credits: 12.5, repo: 'org/repo' }], cfg);
  const [head, row] = csv.split('\r\n');
  assert.equal(head.split(',').length, ex.CALL_COLUMNS.length);
  assert.doesNotMatch(head, /prompt|summary/i);
  assert.match(row, /^2026-12-22T10:00:00\.000Z,s1,,org\/repo,,gpt,,,,,,,,12\.5,0\.125,$/);
});

test('6.5: Markdown tables escape cell text and align numbers right', () => {
  assert.equal(ex.mdCell('a|b\nc *d*'), 'a\\|b c \\*d\\*');
  assert.equal(ex.mdTable(['Name', '#Cost'], [['x', '$1.00']]), '| Name | Cost |\n| --- | ---: |\n| x | $1.00 |\n');
  assert.equal(ex.mdTable(['Name'], []), '_No data._\n');
});

const details = {
  period: 'month',
  totals: { calls: 10, credits: 500, sessions: 2, prompts: 3, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 50 },
  byModel: [{ model: 'claude|x', calls: 10, credits: 500 }],
  byEffort: [{ effort: 'max', calls: 10, credits: 500 }],
  byInitiator: [], byRepo: [{ repo: 'org/repo', sessions: 2, calls: 10, credits: 500 }],
  topSessions: [{ id: 's1', cwd: '/Users/me/proj', summary: 'SECRET SUMMARY', calls: 10, credits: 500, lastAt: '2026-12-22T10:00:00Z' }],
  topPrompts: [{ sid: 's1', turn: 2, prompt: 'SECRET PROMPT', calls: 4, credits: 300 }],
  daily: [{ day: '2026-12-22', calls: 10, sessions: 2, credits: 500 }],
};
const range = ex.periodRange('month', 1, NOW);

test('SEC-10: no prompt text or session summary unless asked for', () => {
  const ctx = { title: 'Report', label: 'This month', range, cfg, includePrompts: false, now: NOW };
  const md = ex.markdownReport(details, ctx);
  const json = ex.toJson(details, ctx);
  for (const out of [md, json]) assert.doesNotMatch(out, /SECRET/);
  assert.equal(JSON.parse(json).includesPromptText, false);
  assert.match(md, /Prompt text is not included/);
  // The input is not changed.
  assert.equal(details.topPrompts[0].prompt, 'SECRET PROMPT');
  const withText = ex.markdownReport(details, { ...ctx, includePrompts: true });
  assert.match(withText, /SECRET PROMPT/);
  assert.match(withText, /SECRET SUMMARY/);
});

test('Markdown excerpts preserve the last code point at both character limits', () => {
  const prompt = 'p'.repeat(159) + '🌍';
  const summary = 's'.repeat(109) + '🚀';
  const md = ex.markdownReport({
    ...details,
    topSessions: [{ ...details.topSessions[0], summary: summary + 'omitted' }],
    topPrompts: [{ ...details.topPrompts[0], prompt: prompt + 'omitted' }],
  }, { title: 'Report', label: 'This month', range, cfg, includePrompts: true, now: NOW });
  assert.ok(md.includes(prompt));
  assert.ok(md.includes(summary));
  assert.doesNotMatch(md, /omitted/);
});

test('6.5: the Markdown report has a summary, budget and breakdown tables', () => {
  const md = ex.markdownReport(details, { title: 'Copilot Meter: monthly report', label: 'This billing month', range, cfg, includePrompts: false, now: NOW, budget: { budgetCredits: 1900, usedPct: 26.3, forecastCredits: 700, overCredits: 0 } });
  assert.match(md, /^# Copilot Meter: monthly report\n/);
  assert.match(md, /This billing month: 2026\\-12\\-01 to 2026\\-12\\-22/);
  assert.match(md, /\| Cost \| \$5\.00 \|/);
  assert.match(md, /\| Budget used \| 26% \|/);
  assert.match(md, /\| Forecast to the end of the cycle \| \$7\.00 \|/);
  assert.doesNotMatch(md, /Over budget/);
  assert.match(md, /\| claude\\\|x \| 10 \| \$5\.00 \| 100% \|/);
  assert.match(md, /\| s1 \| proj \| 10 \| \$5\.00 \| 2026\\-12\\-22 10:00 \|/);
});

test('6.5: periods and billing cycles', () => {
  assert.deepEqual(ex.periodRange('today', 1, NOW), { start: new Date(2026, 11, 22), end: null });
  assert.deepEqual(ex.periodRange('week', 1, NOW), { start: new Date(2026, 11, 16), end: null });
  assert.deepEqual(ex.periodRange('all', 1, NOW), { start: null, end: null });
  assert.deepEqual(ex.periodRange('month', 15, NOW), { start: new Date(2026, 11, 15), end: null });
  assert.deepEqual(ex.cycleRange('previous', 1, NOW), { start: new Date(2026, 10, 1), end: new Date(2026, 11, 1) });
  assert.deepEqual(ex.cycleRange('previous', 15, NOW), { start: new Date(2026, 10, 15), end: new Date(2026, 11, 15) });
  assert.equal(ex.rangeLabel(ex.cycleRange('previous', 1, NOW), NOW), '2026-11-01 to 2026-11-30');
  assert.equal(ex.rangeSql({ start: null, end: null }), '1');
  assert.match(ex.rangeSql(ex.cycleRange('previous', 1, NOW)), /^e\.created_at >= '\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d' AND e\.created_at < '/);
  assert.equal(ex.defaultFileName('month', 'csv', NOW), 'copilot-spend-month-2026-12-22.csv');
  assert.equal(ex.defaultFileName('report', 'md', new Date(2026, 10, 1)), 'copilot-spend-report-2026-11.md');
});

/** A session store with the tables and columns the export queries read. */
function store() {
  const db = path.join(tempDir(), 'session-store.db');
  const iso = (/** @type {Date} */ d) => d.toISOString();
  const nov = iso(new Date(2026, 10, 10, 12));
  const dec = iso(new Date(2026, 11, 20, 12));
  sqlite(db, `
CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, turn_index INTEGER, model TEXT, input_tokens INTEGER,
  output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, total_nano_aiu INTEGER,
  request_multiplier REAL, duration_ms INTEGER, time_to_first_token_ms INTEGER, initiator TEXT, api_endpoint TEXT, reasoning_effort TEXT,
  finish_reason TEXT, content_filter_triggered INTEGER, token_details_json TEXT, agent_id TEXT, created_at TEXT);
CREATE TABLE sessions (id TEXT, cwd TEXT, repository TEXT, branch TEXT, summary TEXT);
CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, timestamp TEXT);
INSERT INTO sessions VALUES ('s-nov', '/w/a', 'org/a', 'main', 'Nov work'), ('s-dec', '/w/b', '', 'dev', 'Dec work');
INSERT INTO turns VALUES ('s-nov', 0, 'fix, the "bug"', '${nov}'), ('s-dec', 0, 'add tests', '${dec}');
INSERT INTO assistant_usage_events (session_id, turn_index, model, input_tokens, output_tokens, total_nano_aiu, initiator, reasoning_effort, created_at) VALUES
  ('s-nov', 0, 'm1', 100, 10, 2000000000, 'user', 'high', '${nov}'),
  ('s-nov', 0, 'm1', 200, 20, 3000000000, 'agent', 'high', '${nov}'),
  ('s-dec', 0, '=cmd', 300, 30, 7000000000, 'user', 'max', '${dec}');
`);
  return db;
}

test('6.5: queryRange reports the previous billing cycle only', async () => {
  const db = store();
  const d = await ex.queryRange(db, '', ex.cycleRange('previous', 1, NOW), 15);
  assert.equal(d.totals.calls, 2);
  assert.equal(d.totals.credits, 5);
  assert.equal(d.totals.prompts, 1);
  // A prompt sent just before the period whose calls fall into it counts, as in the details view.
  sqlite(db, `UPDATE turns SET timestamp = '${new Date(2026, 9, 31, 23, 59).toISOString()}' WHERE session_id = 's-nov'`);
  assert.equal((await ex.queryRange(db, '', ex.cycleRange('previous', 1, NOW), 15)).totals.prompts, 1);
  assert.deepEqual(d.byModel.map((r) => [r.model, r.credits]), [['m1', 5]]);
  assert.deepEqual(d.byRepo.map((r) => r.repo), ['org/a']);
  assert.equal(d.topSessions[0].summary, 'Nov work');
  assert.equal(d.topPrompts[0].prompt, 'fix, the "bug"');
  assert.deepEqual(d.daily.map((r) => r.day), ['2026-11-10']);
  const md = ex.markdownReport(d, { title: 't', label: 'Previous billing month', range: ex.cycleRange('previous', 1, NOW), cfg, includePrompts: false, now: NOW });
  assert.doesNotMatch(md, /Nov work|fix, the/);
});

test('6.5: queryCalls returns one row per call in the range, ready for the CSV', async () => {
  const db = store();
  const all = await ex.queryCalls(db, '', { start: null, end: null });
  assert.equal(all.length, 3);
  const dec = await ex.queryCalls(db, '', ex.periodRange('month', 1, NOW));
  assert.equal(dec.length, 1);
  assert.equal(dec[0].repo, 'b', 'the folder name, not its path (P4-10)');
  const csv = ex.callsCsv(dec, cfg);
  assert.match(csv, /,dev,'=cmd,user,max,300,/);
  assert.doesNotMatch(csv, /add tests|Dec work/);
});

/** A stub of the VS Code UI that answers the quick picks in order. */
function fakeVscode(/** @type {string[]} */ picks, /** @type {string | undefined} */ saveTo) {
  const shown = /** @type {any[]} */ ([]);
  return {
    shown,
    Uri: { file: (/** @type {string} */ p) => ({ fsPath: p }) },
    window: {
      showQuickPick: async (/** @type {any[]} */ items, /** @type {any} */ opts) => {
        shown.push({ items: items.map((i) => i.label), opts });
        const want = picks.shift();
        return items.find((i) => i.label === want);
      },
      showSaveDialog: async (/** @type {any} */ opts) => { shown.push({ save: opts.defaultUri.fsPath }); return saveTo ? { fsPath: saveTo } : undefined; },
      showInformationMessage: async (/** @type {string} */ m) => { shown.push({ info: m }); return undefined; },
      showErrorMessage: async (/** @type {string} */ m) => { shown.push({ error: m }); return undefined; },
    },
    commands: { executeCommand: async () => {} },
  };
}

test('6.5: the export command writes the chosen format to the chosen file', async () => {
  const db = store();
  const out = path.join(tempDir(), 'calls.csv');
  const vs = fakeVscode(['All time', 'CSV'], out);
  await ex.exportCommand(vs, { cfg: { ...cfg, dbPath: db }, historyPath: '', logError: () => {}, now: NOW });
  assert.equal(fs.readFileSync(out, 'utf8').split('\r\n').length, 5);
  if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.ok(vs.shown.some((s) => s.info && s.info.includes(out)));

  // The previous cycle's report, without prompts by default; hidePrompts skips the question.
  const md = path.join(tempDir(), 'report.md');
  const vs2 = fakeVscode(['Monthly report: previous billing month'], md);
  await ex.exportCommand(vs2, { cfg: { ...cfg, hidePrompts: true, dbPath: db }, historyPath: '', logError: () => {}, now: NOW });
  assert.equal(vs2.shown.filter((s) => s.items).length, 1);
  assert.ok(vs2.shown.some((s) => s.save && s.save.endsWith('copilot-spend-report-2026-11.md')));
  const text = fs.readFileSync(md, 'utf8');
  assert.match(text, /monthly report/);
  assert.match(text, /\| Budget used \| 0\.2% \|/);
  assert.doesNotMatch(text, /Nov work|fix, the/);

  // Cancelling the save dialog writes nothing.
  const vs3 = fakeVscode(['Today', 'JSON', 'Without prompt text'], undefined);
  await ex.exportCommand(vs3, { cfg: { ...cfg, dbPath: db }, historyPath: '', logError: () => {}, now: NOW });
  assert.ok(!vs3.shown.some((s) => s.info || s.error));
});

test('workspace URIs export only the folder, without authority, query or fragment', () => {
  const remote = 'vscode-remote://ssh-remote+box/home/person/project?view=/private/state#fragment';
  assert.equal(ex.folderName(remote), 'project');
  assert.equal(ex.folderName('file:///Users/person/My%20Repo?ref=test'), 'My Repo');
  assert.equal(ex.folderName('file:///%55sers/person#view'), '~');
  assert.equal(ex.folderName('vscode-remote://ssh-remote+box/'), '');
  assert.equal(ex.folderName('https://example.test?view=local'), '');
  assert.equal(ex.folderName('file:///home/person/%zz'), '');
  assert.equal(ex.folderName('/work/notes#1'), 'notes#1');
  const input = { byRepo: [{ repo: remote }], topSessions: [{ cwd: remote, workspace: remote }] };
  assert.deepEqual(ex.sanitizeDetails(input, false), {
    byRepo: [{ repo: 'project' }],
    topSessions: [{ cwd: 'project', workspace: 'project' }],
  });
  assert.equal(input.byRepo[0].repo, remote);
});

test('P4-10: exports hold folder names, never paths or the user name', () => {
  assert.equal(ex.folderName('/Users/jane.doe/secret-client'), 'secret-client');
  assert.equal(ex.folderName('/Users/jane.doe'), '~');
  assert.equal(ex.folderName('C:\\Users\\jane.doe\\'), '~');
  assert.equal(ex.folderName('C:\\src\\app'), 'app');
  assert.equal(ex.folderName('org/repo'), 'org/repo');
  for (const p of ['c:\\users\\jane', '/users/jane', '/c/Users/jane', '/mnt/c/Users/jane', '\\\\srv\\home\\jane', '/Volumes/Data/Users/jane', 'vscode-remote://ssh-remote+box/home/jane']) assert.equal(ex.folderName(p), '~', p);
  assert.equal(ex.folderName('vscode-remote://ssh-remote+box/home/jane/x'), 'x');
  assert.equal(ex.hideHomes('see /Users/jane/x, C:\\Users\\jane\\y and /mnt/c/users/jane; https://x.com/home/page'), 'see ~/x, ~\\y and ~; https://x.com/home/page');
  assert.equal(ex.folderName(null), '');
  const d = { ...details, byRepo: [{ repo: '/Users/jane.doe/secret-client', sessions: 1, calls: 1, credits: 1 }], topPrompts: [{ sid: 's', turn: 1, prompt: 'read /Users/jane.doe/x', calls: 1, credits: 1 }], topSessions: [{ id: 's', cwd: '/Users/jane.doe', summary: 'in /Users/jane.doe/y', calls: 1, credits: 1 }], vscode: { byWorkspace: [{ workspace: '/Users/jane.doe/w' }] } };
  for (const includePrompts of [false, true]) {
    const ctx = { title: 't', label: 'l', range, cfg, includePrompts, now: NOW };
    for (const out of [ex.toJson(d, ctx), ex.markdownReport(d, ctx)]) assert.doesNotMatch(out, /jane\.doe|Users/);
  }
  assert.equal(d.topSessions[0].cwd, '/Users/jane.doe', 'the input is not changed');
});

test('P4-2: fractions of a credit survive the CSV and the monthly report', async () => {
  const db = store();
  sqlite(db, 'DELETE FROM assistant_usage_events WHERE id > (SELECT MIN(id) FROM assistant_usage_events); UPDATE assistant_usage_events SET total_nano_aiu = 900000000;');
  const all = { start: null, end: null };
  assert.deepEqual((await ex.queryCalls(db, '', all)).map((r) => r.credits), [0.9]);
  const r = await ex.queryRange(db, '', all, 5);
  for (const v of [r.totals.credits, r.byModel[0].credits, r.byRepo[0].credits, r.topSessions[0].credits, r.daily[0].credits]) assert.equal(v, 0.9);
});

test('the monthly report counts VS Code Chat of the cycle, except sessions the CLI store has', async () => {
  const db = store();
  const nov = ex.cycleRange('previous', 1, NOW);
  assert.equal(await ex.chatInRange(db, '', nov), 0);
  const history = path.join(tempDir(), 'history.db');
  const at = (/** @type {number} */ month) => new Date(2026, month, 12, 12).toISOString();
  sqlite(history, `CREATE TABLE extra_usage AS SELECT 1 AS none WHERE 0;
    CREATE TABLE vscode_requests (session_id TEXT, request_id TEXT, created_at TEXT, model TEXT, details TEXT, multiplier REAL, prompt_tokens INTEGER, output_tokens INTEGER, tool_rounds INTEGER, elapsed_ms INTEGER, agent TEXT, workspace TEXT, title TEXT);`);
  for (const c of ['session_id', 'turn_index', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'total_nano_aiu', 'request_multiplier', 'duration_ms', 'time_to_first_token_ms', 'initiator', 'api_endpoint', 'reasoning_effort', 'finish_reason', 'content_filter_triggered', 'token_details_json', 'agent_id', 'created_at']) sqlite(history, `ALTER TABLE extra_usage ADD COLUMN ${c}`);
  sqlite(history, 'CREATE TABLE extra_sessions (id, cwd, repository, branch); CREATE TABLE extra_turns (session_id, turn_index, timestamp);');
  assert.equal(await ex.chatInRange(db, history, nov), 0, 'imported before the cost was read');
  sqlite(history, `ALTER TABLE vscode_requests ADD COLUMN credits REAL;
    INSERT INTO vscode_requests (session_id, created_at, credits) VALUES ('c1', '${at(10)}', 8), ('c1', '${at(10)}', NULL), ('s-nov', '${at(10)}', 100), ('c2', '${at(11)}', 1000);`);
  assert.equal(await ex.chatInRange(db, history, nov), 8);
  const d = await ex.queryRange(db, '', nov, 15);
  const md = ex.markdownReport(d, { title: 't', label: 'l', range: nov, cfg, includePrompts: false, now: NOW, budget: { budgetCredits: 1900, usedPct: 1, overCredits: 0, chatCredits: 8 } });
  assert.match(md, /Local chat, counted in the budget \| \$0\.08/);
});

test('exports keep unrecorded figures apart from zero and leave future calls out of open periods', async () => {
  const db = createStore(tempDir(), {
    events: [
      { session_id: 'a', turn_index: 0, model: 'm1', credits: 5, input_tokens: 10, created_at: new Date(2026, 10, 10, 12).toISOString() },
      { session_id: 'a', turn_index: 1, model: 'm2', created_at: new Date(2026, 10, 11, 12).toISOString() },
      { session_id: '  ', turn_index: 0, model: 'm1', credits: 1, created_at: new Date(2026, 10, 12, 12).toISOString().replace('T', ' ').replace('Z', '') },
      { session_id: 'b', turn_index: 0, model: 'm1', credits: 9, created_at: new Date(2026, 11, 22, 15).toISOString() },
    ],
  });
  const range = ex.cycleRange('previous', 1, NOW);
  const d = await ex.queryRange(db, '', range, 15);
  assert.deepEqual([d.totals.calls, d.totals.pricedCalls, d.totals.credits, d.totals.sessions, d.totals.prompts, d.totals.outputTokens], [3, 2, 6, 1, 2, null]);
  assert.deepEqual(d.topSessions.map((r) => r.id), ['a'], 'calls without a session are no session');
  assert.deepEqual(d.daily.map((r) => r.day), ['2026-11-12', '2026-11-11', '2026-11-10']);
  const md = ex.markdownReport(d, { title: 't', label: 'l', range, cfg, includePrompts: false, now: NOW, budget: { budgetCredits: 1900, usedPct: 99.96, overCredits: 0 } });
  assert.match(md, /\| Calls without a recorded cost \| 1 \|/);
  assert.match(md, /\| m2 \| 1 \| — \| — \|/);
  assert.match(md, /\| Output tokens \| — \|/);
  assert.match(md, /\| Budget used \| 99% \|/);

  assert.deepEqual(await ex.queryCalls(db, '', ex.periodRange('month', 1, NOW), NOW), []);
  assert.equal((await ex.queryCalls(db, '', { start: null, end: null }, NOW)).length, 4);
  const row = ex.callsCsv(await ex.queryCalls(db, '', { start: new Date(2026, 10, 11), end: new Date(2026, 10, 12) }), cfg).split('\r\n')[1];
  assert.match(row, /,,,\d*$/, 'no price: credits and dollars are empty');
});
