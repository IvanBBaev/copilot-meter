'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeStatus, toBudget } = require('../usage');
const { cycleDays, forecast } = require('../stats');
const { defaultValues } = require('../settings-migration');

const defaults = defaultValues();

test('QA-1: the forecast follows the billing cycle start day', () => {
  // Day 8 of a cycle that started on 15 December; 150 credits so far.
  const now = new Date(2026, 11, 22, 12, 0, 0);
  const summary = /** @type {any} */ ({ monthCredits: 150, dayCredits: 0 });
  const status = computeStatus(summary, toBudget({ ...defaults, billingCycleStartDay: 15 }), now);
  const c = cycleDays(15, now);
  assert.equal(status.cycleDay, 8);
  assert.equal(status.cycleLength, 31);
  assert.equal(status.forecastCredits, forecast(summary, c).point);
  const fromFirst = computeStatus(summary, toBudget({ ...defaults, billingCycleStartDay: 1 }), now);
  assert.equal(fromFirst.cycleDay, 22);
  assert.notEqual(status.forecastCredits, fromFirst.forecastCredits);
});

test('toBudget maps every field computeStatus reads', () => {
  const b = toBudget({ ...defaults, billingCycleStartDay: 9, colorBy: 'day', warningAtPercent: 60, errorAtPercent: 90 });
  assert.deepEqual(b, { monthlyBudget: 1900, workdays: 21, cycleStartDay: 9, colorBy: 'day', warningAtPercent: 60, errorAtPercent: 90 });
});

// ---------------------------------------------------------------------------------------------
// Queries against fixture stores (node:sqlite; no sqlite3 binary involved).

const fs = require('fs');
const path = require('path');
const usage = require('../usage');
const { getSummary, getDetails, runQuery, summarySync, detailsSync } = usage;
const { buildHistory } = require('../history');
const { tempDir, createStore, writeSessionEvents, usageRecord, openDb, insertRows } = require('./helpers');

const close = (/** @type {number} */ a, /** @type {number} */ b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('an empty store gives zeros, not NaN or a rejection', async () => {
  const dbPath = createStore(tempDir());
  const s = await getSummary(dbPath);
  assert.deepEqual(s, { monthCredits: 0, weekCredits: 0, dayCredits: 0, hourCredits: 0, monthCalls: 0, dayCalls: 0, chatMonthCredits: 0, chatWeekCredits: 0, chatDayCredits: 0, chatHourCredits: 0, importedMonthCredits: 0, importedDayCredits: 0, pricing: { month: 'complete', week: 'complete', day: 'complete', hour: 'complete' }, lastSession: null, liveSessions: [] });
  const d = await getDetails(dbPath, 'all');
  assert.equal(d.totals.calls, 0);
  assert.equal(d.totals.credits, 0);
  assert.deepEqual(d.errors, []);
});

test('QA-5 / DATA-10: credits keep their fraction everywhere', async () => {
  const dbPath = createStore(tempDir(), {
    events: [{
      session_id: 's1', turn_index: 0, credits: 1.5, input_tokens: 1000, initiator: 'user',
      token_details_json: JSON.stringify([{ tokenType: 'input', tokenCount: 3, costPerBatch: 5e8, batchSize: 1 }]),
    }],
    sessions: [{ id: 's1', cwd: '/w/one' }],
    turns: [{ session_id: 's1', turn_index: 0, user_message: 'hi', timestamp: new Date().toISOString() }],
  });
  const s = await getSummary(dbPath);
  for (const k of /** @type {const} */ (['monthCredits', 'weekCredits', 'dayCredits', 'hourCredits'])) close(s[k], 1.5);
  assert.ok(s.lastSession);
  close(Number(s.lastSession.credits), 1.5);
  assert.equal(s.lastSession.calls, 1);
  for (const period of /** @type {const} */ (['today', 'week', 'month', '30d', 'all'])) {
    const d = await getDetails(dbPath, period);
    close(d.totals.credits, 1.5);
    close(d.byModel[0].credits, 1.5);
    close(d.topSessions[0].credits, 1.5);
    close(d.topPrompts[0].credits, 1.5);
    close(d.byTokenType[0].credits, 1.5);
  }
});

test('getSummary and getDetails numbers on a mixed store', async () => {
  const today = new Date().toISOString();
  const old = '2020-01-15T12:00:00.000Z';
  const dbPath = createStore(tempDir(), {
    events: [
      { session_id: 'a', turn_index: 0, credits: 2, input_tokens: 10000, duration_ms: 100, reasoning_effort: 'high', initiator: 'user', created_at: today },
      { session_id: 'a', turn_index: 0, credits: 3, input_tokens: 120000, duration_ms: 300, reasoning_effort: 'max', initiator: 'agent', created_at: today },
      { session_id: 'b', turn_index: 1, credits: 0.25, input_tokens: 450000, duration_ms: 200, reasoning_effort: 'high', initiator: 'user', created_at: old },
    ],
    sessions: [{ id: 'a', cwd: '/w/a', repository: 'org/a' }, { id: 'b', cwd: '/w/b' }],
    turns: [{ session_id: 'a', turn_index: 0, user_message: 'p1', timestamp: today }, { session_id: 'b', turn_index: 1, user_message: 'p2', timestamp: old }],
    files: [{ session_id: 'a', file_path: 'x', tool_name: 'edit', first_seen_at: today }],
    refs: [{ session_id: 'a', ref_type: 'commit', ref_value: 'abc', created_at: today }],
  });
  const s = await getSummary(dbPath);
  close(s.dayCredits, 5);
  assert.equal(s.dayCalls, 2);
  assert.equal(s.lastSession?.id, 'a', 'the latest call by time, not by row id');
  close(Number(s.lastSession?.credits), 5);

  const all = await getDetails(dbPath, 'all');
  assert.deepEqual(all.errors, []);
  assert.equal(all.totals.calls, 3);
  close(all.totals.credits, 5.25);
  assert.equal(all.totals.sessions, 2);
  assert.equal(all.totals.prompts, 2);
  assert.equal(all.percentiles.durationP50, 200);
  assert.equal(all.percentiles.contextP95, 450000);
  assert.deepEqual(all.byContext.map((r) => [r.bucket, r.calls]), [[1, 1], [3, 1], [5, 1]]);
  assert.deepEqual(all.byRepo.map((r) => [r.repo, r.calls]), [['org/a', 2], ['/w/b', 1]]);
  assert.equal(all.topSessions[0].id, 'a');
  assert.equal(all.topSessions[0].effort, 'max');
  assert.equal(all.topSessions[0].files, 1);
  assert.equal(all.topSessions[0].prompts, 1);
  assert.deepEqual(all.files, [{ tool: 'edit', files: 1 }]);
  assert.deepEqual(all.refs, [{ refType: 'commit', count: 1 }]);
  assert.equal(all.monthly.length, 2);

  const day = await getDetails(dbPath, 'today');
  assert.equal(day.totals.calls, 2);
  close(day.totals.credits, 5);
  assert.equal(day.totals.prompts, 1);
});

test('QA-13: token_details_json of an unexpected shape does not fail the view', async () => {
  const td = (/** @type {unknown} */ v) => (typeof v === 'string' ? v : JSON.stringify(v));
  const dbPath = createStore(tempDir(), {
    events: [
      { session_id: 's', credits: 1, token_details_json: td({ tokenType: 'input', tokenCount: 10 }) },
      { session_id: 's', credits: 1, token_details_json: td([1, 'two', null, [3]]) },
      { session_id: 's', credits: 1, token_details_json: '[{"tokenType":"input",' },
      { session_id: 's', credits: 1, token_details_json: 'not json at all' },
      { session_id: 's', credits: 1, token_details_json: td([{ tokenType: 'output', tokenCount: 2, costPerBatch: 1e9, batchSize: 2 }, { tokenType: 'output', tokenCount: '4', costPerBatch: '1e9', batchSize: 0 }]) },
      { session_id: 's', credits: 1, token_details_json: td([{ tokenCount: 1, costPerBatch: 'x', batchSize: 1 }]) },
      { session_id: 's', credits: 1 },
    ],
  });
  const d = await getDetails(dbPath, 'all');
  assert.deepEqual(d.errors, []);
  assert.equal(d.totals.calls, 7);
  assert.deepEqual(d.byTokenType, [
    { tokenType: 'output', tokens: 2, credits: 1 },
  ]);
});

test('QA-14: a call without a context size is not counted as "> 400K"', async () => {
  const dbPath = createStore(tempDir(), {
    events: [
      { session_id: 's', credits: 1, input_tokens: 1000 },
      { session_id: 's', credits: 2, input_tokens: null },
      { session_id: 's', input_tokens: null },
    ],
  });
  const d = await getDetails(dbPath, 'all');
  assert.deepEqual(d.byContext.map((r) => [r.bucket, r.calls, r.credits]), [[0, 2, 2], [1, 1, 1]]);
  assert.equal(d.totals.maxContext, 1000);
  assert.equal(d.percentiles.contextP95, 1000);
  close(d.totals.credits, 3);
});

test('DATA-14: getSummary lists every session with a call in the last two minutes', async () => {
  const ago = (/** @type {number} */ sec) => new Date(Date.now() - sec * 1000).toISOString();
  const dbPath = createStore(tempDir(), {
    events: [
      { session_id: 'old', credits: 1, created_at: ago(600) },
      { session_id: 'a', credits: 2, created_at: ago(500) },
      { session_id: 'a', credits: 3, reasoning_effort: 'max', input_tokens: 7, created_at: ago(30) },
      { session_id: 'b', credits: 4, created_at: ago(10) },
    ],
    sessions: [{ id: 'a', cwd: '/w/a' }],
  });
  const s = await getSummary(dbPath);
  assert.equal(s.lastSession?.id, 'b');
  assert.deepEqual(s.liveSessions?.map((l) => [l.id, l.credits, l.calls, l.effort, l.contextTokens, l.cwd]), [['b', 4, 1, null, null, null], ['a', 5, 2, 'max', 7, '/w/a']]);
  const idle = await getSummary(createStore(tempDir(), { events: [{ session_id: 'old', credits: 1, created_at: ago(600) }] }));
  assert.equal(idle.lastSession?.id, 'old');
  assert.deepEqual(idle.liveSessions, []);
});

test('DATA-12: prompts are the turns with a call in the period; calls per prompt has a median', async () => {
  const today = new Date().toISOString();
  const old = '2020-01-15T12:00:00.000Z';
  const calls = (/** @type {number} */ turn, /** @type {number} */ n, at = today) => Array.from({ length: n }, () => ({ session_id: 's', turn_index: turn, credits: 1, created_at: at }));
  const turn = (/** @type {number} */ i, /** @type {string} */ timestamp) => ({ session_id: 's', turn_index: i, user_message: 'p', timestamp });
  const dbPath = createStore(tempDir(), {
    events: [...calls(0, 1, old), ...calls(1, 1), ...calls(2, 2), ...calls(3, 30)],
    // Turn 0 ended today although its call is old; turn 4 made no call.
    turns: [turn(0, today), turn(1, today), turn(2, today), turn(3, today), turn(4, today)],
  });
  const d = await getDetails(dbPath, 'today');
  assert.equal(d.totals.prompts, 3);
  assert.equal(d.topSessions[0].prompts, 3);
  assert.deepEqual([d.percentiles.callsPerPromptP50, d.percentiles.callsPerPromptP90], [2, 30]);
  assert.match(usage.insights(d).join('\n'), /The median prompt triggers 2 model calls; one prompt in ten triggers 30 or more/);
});

test('DATA-4: busy time counts parallel calls once', async () => {
  const at = (/** @type {number} */ sec) => new Date(Date.UTC(2026, 11, 1, 12, 0, sec)).toISOString();
  const dbPath = createStore(tempDir(), {
    events: [
      { session_id: 's', duration_ms: 10000, created_at: at(10) }, // 0-10 s
      { session_id: 's', duration_ms: 2000, created_at: at(6) }, // 4-6 s, inside the first
      { session_id: 's', duration_ms: 7000, created_at: at(15) }, // 8-15 s
      { session_id: 's', duration_ms: 5000, created_at: at(40) }, // 35-40 s
      { session_id: 's', duration_ms: null, created_at: at(50) },
    ],
  });
  const { totals } = await getDetails(dbPath, 'all');
  assert.equal(totals.totalDurationMs, 24000);
  assert.equal(totals.busyMs, 20000);
});

test('DATA-3: cold starts are the calls that read under 10% of their input from the cache', async () => {
  const dbPath = createStore(tempDir(), {
    events: [
      { session_id: 's', credits: 5, input_tokens: 1000, cache_read_tokens: 0 },
      { session_id: 's', credits: 2, input_tokens: 1000, cache_read_tokens: 99 },
      { session_id: 's', credits: 1, input_tokens: 1000, cache_read_tokens: 100 },
      { session_id: 's', credits: 1, input_tokens: 1000, cache_read_tokens: null },
      { session_id: 's', credits: 1, input_tokens: null, cache_read_tokens: 0 },
    ],
  });
  assert.deepEqual((await getDetails(dbPath, 'all')).coldStarts, { calls: 2, credits: 7 });
});

test('DATA-13: a week across New Year is one row with its ISO number', async () => {
  const noon = (/** @type {number} */ y, /** @type {number} */ m, /** @type {number} */ d) => ({ session_id: 's', credits: 1, created_at: new Date(y, m - 1, d, 12).toISOString() });
  const dbPath = createStore(tempDir(), { events: [noon(2020, 12, 14), noon(2020, 12, 30), noon(2021, 1, 3), noon(2021, 1, 4)] });
  const d = await getDetails(dbPath, 'all');
  assert.deepEqual(d.weekly.map((r) => [r.week, r.fromDay, r.calls]), [['2021-W01', '2021-01-04', 1], ['2020-W53', '2020-12-30', 2], ['2020-W51', '2020-12-14', 1]]);
});

/**
 * QA-6 fixture: session s1 is fully in the store (1 credit); s2 has rows in sessions and turns
 * but its usage only in events.jsonl (100 credits); s9 exists only in events.jsonl (100 credits).
 */
async function overlapFixture() {
  const dir = tempDir();
  const now = new Date().toISOString();
  const dbPath = createStore(dir, {
    events: [{ session_id: 's1', turn_index: 0, credits: 1, created_at: now }],
    sessions: [{ id: 's1', cwd: '/w/e1' }, { id: 's2', cwd: '/w/e2', summary: 'in sessions table' }],
    turns: [{ session_id: 's1', turn_index: 0, user_message: 'p s1', timestamp: now }, { session_id: 's2', turn_index: 0, user_message: 'p s2', timestamp: now }],
  });
  const start = (/** @type {string} */ cwd) => ({ type: 'session.start', timestamp: now, data: { context: { cwd } } });
  const msg = (/** @type {string} */ t) => ({ type: 'user.message', timestamp: now, data: { content: t } });
  writeSessionEvents(dir, 's2', [start('/w/e2-jsonl'), msg("it's a \"prompt\""), usageRecord(100, {}, now)]);
  writeSessionEvents(dir, 's9', [start('/w/only-jsonl'), msg('only in jsonl'), usageRecord(100, {}, now)]);
  const historyPath = path.join(dir, 'history.db');
  await buildHistory({ dbPath, copilotDir: dir, outPath: historyPath, vscodeUserDir: path.join(dir, 'vscode') });
  return { dir, dbPath, historyPath };
}

test('QA-6: a session in both the store and the history is counted and joined once', async () => {
  const { dbPath, historyPath } = await overlapFixture();
  const d = await getDetails(dbPath, 'today', historyPath);
  assert.deepEqual(d.errors, []);
  assert.equal(d.totals.calls, 3);
  close(d.totals.credits, 201);
  assert.equal(d.totals.sessions, 3);
  assert.equal(d.totals.prompts, 3, 's1 and s2 from the store, s9 from the history');
  close(d.byRepo.reduce((a, r) => a + r.credits, 0), 201);
  assert.equal(d.byRepo.reduce((a, r) => a + r.calls, 0), 3);
  assert.deepEqual(d.topSessions.map((r) => r.id).sort(), ['s1', 's2', 's9']);
  assert.equal(d.topSessions.find((r) => r.id === 's2')?.summary, 'in sessions table');
  assert.equal(d.topPrompts.length, 3);
  const s = await getSummary(dbPath, historyPath);
  close(s.dayCredits, 201);
});

test('QA-6: a session the store gains after the history was built is not counted twice', async () => {
  const { dbPath, historyPath } = await overlapFixture();
  const conn = openDb(dbPath);
  conn.prepare('INSERT INTO assistant_usage_events (session_id, model, total_nano_aiu, created_at) VALUES (?, ?, ?, ?)').run('s9', 'm', 100e9, new Date().toISOString());
  conn.close();
  const d = await getDetails(dbPath, 'all', historyPath);
  close(d.totals.credits, 201);
  assert.equal(d.totals.calls, 3);
});

test('schema guard: a missing column or table is named in the error', async () => {
  const noCost = createStore(tempDir(), {
    schema: `CREATE TABLE schema_version (version INTEGER); INSERT INTO schema_version VALUES (12);
      CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, created_at TEXT);
      CREATE TABLE sessions (id TEXT, cwd TEXT, repository TEXT, branch TEXT, summary TEXT);`,
  });
  await assert.rejects(getSummary(noCost), (err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /schema version 12/);
    assert.match(err.message, /assistant_usage_events\.total_nano_aiu/);
    assert.match(err.message, /table turns/);
    return true;
  });
  await assert.rejects(getDetails(noCost, 'all'), /assistant_usage_events\.model/);
});

test('optional store tables only empty their own breakdowns', async () => {
  const schema = (await import('./helpers.js')).STORE_TABLES.replace(/CREATE TABLE session_files[^;]*;/, '');
  const dbPath = createStore(tempDir(), { schema, events: [{ session_id: 's', credits: 1 }] });
  const d = await getDetails(dbPath, 'all');
  assert.equal(d.totals.calls, 1);
  assert.deepEqual(d.files, []);
  assert.equal(d.topSessions[0].files, 0);
  assert.equal(d.errors.length, 1);
  assert.match(d.errors[0], /table session_files/);
});

test('a missing store, a file that is not a database, and a broken history file', async () => {
  const dir = tempDir();
  await assert.rejects(getSummary(path.join(dir, 'nope.db')), /not found/);
  const junk = path.join(dir, 'junk.db');
  fs.writeFileSync(junk, 'this is not a database'.repeat(100));
  await assert.rejects(getSummary(junk), /Copilot CLI session store/);
  const dbPath = createStore(path.join(dir, 'ok'), { events: [{ session_id: 's', credits: 2 }] });
  const s = await getSummary(dbPath, junk);
  close(s.dayCredits, 2);
});

test('the store is opened read-only', async () => {
  const dbPath = createStore(tempDir(), { events: [{ session_id: 's', credits: 1 }] });
  await assert.rejects(runQuery(dbPath, "INSERT INTO assistant_usage_events (session_id) VALUES ('x')"), /readonly|read-only/i);
  assert.deepEqual(await runQuery(dbPath, 'SELECT COUNT(*) AS n FROM assistant_usage_events'), [{ n: 1 }]);
});

test('the worker and the calling thread give the same answer', async () => {
  const { dbPath, historyPath } = await overlapFixture();
  assert.deepEqual(await getSummary(dbPath, historyPath), summarySync(dbPath, historyPath));
  const viaWorker = await getDetails(dbPath, 'all', historyPath, { topN: 5 });
  assert.deepEqual(viaWorker, detailsSync(dbPath, 'all', historyPath, { topN: 5 }));
});

test('an unknown period is refused', async () => {
  const dbPath = createStore(tempDir());
  await assert.rejects(getDetails(dbPath, /** @type {any} */ ('decade')), /Unknown period/);
});

test('WIN-18: periods and local days follow JavaScript time, also where the C runtime reads TZ differently', () => {
  // A zone only one of the two understands: on Windows the C runtime knows no zone names, elsewhere
  // JavaScript does not know this POSIX form (UTC+9).
  const prev = process.env.TZ;
  process.env.TZ = process.platform === 'win32' ? 'Asia/Tokyo' : '<+09>-9';
  try {
    const now = new Date();
    const midnight = (/** @type {number} */ daysBack) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack).getTime();
    const event = (/** @type {number} */ ms, /** @type {number} */ credits) => ({ session_id: 's', credits, created_at: new Date(ms).toISOString() });
    const dbPath = createStore(tempDir(), {
      events: [event(midnight(0), 1), event(midnight(0) - 1000, 2), event(midnight(6), 4), event(midnight(6) - 1000, 8), event(midnight(29), 16), event(midnight(29) - 1000, 32)],
    });
    close(summarySync(dbPath).dayCredits, 1);
    close(summarySync(dbPath).weekCredits, 7);
    close(detailsSync(dbPath, 'today').totals.credits, 1);
    close(detailsSync(dbPath, 'week').totals.credits, 7);
    close(detailsSync(dbPath, '30d').totals.credits, 31);
    const d = detailsSync(dbPath, 'week');
    const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
    const day = (/** @type {number} */ ms) => { const t = new Date(ms); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
    assert.deepEqual(d.daily.map((r) => [r.day, r.credits]), [[day(midnight(0)), 1], [day(midnight(0) - 1000), 2], [day(midnight(6)), 4]]);
    assert.deepEqual(d.hourly.map((r) => [r.hour, r.credits]), [[0, 5], [23, 2]]);
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
});

/** A store with one 1-credit call, and a history with four VS Code Chat requests in two workspaces. */
async function chatFixture() {
  const dir = tempDir();
  const dbPath = createStore(dir, { events: [{ session_id: 's1', credits: 1 }] });
  const now = Date.now();
  const old = Date.parse('2020-01-15T12:00:00.000Z');
  const req = (/** @type {string} */ id, /** @type {string} */ model, /** @type {string} */ cost, /** @type {number} */ timestamp) => (
    { requestId: id, timestamp, result: { details: `${model} • ${cost}`, metadata: { resolvedModel: model, promptTokens: 10, outputTokens: 1 } } });
  /** @type {Array<[string, object[]]>} */
  const workspaces = [
    ['one', [req('r1', 'a', '1,000.5 credits', now), req('r2', 'a', '0.9x', now), req('r3', 'b', '2 credits', now)]],
    ['two', [req('r4', 'c', '1x', old)]],
  ];
  for (const [name, requests] of workspaces) {
    const ws = path.join(dir, 'vscode', 'workspaceStorage', name);
    fs.mkdirSync(path.join(ws, 'chatSessions'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'workspace.json'), JSON.stringify({ folder: `file:///c%3A/w/${name}` }));
    fs.writeFileSync(path.join(ws, 'chatSessions', 's.json'), JSON.stringify({ sessionId: name, requests }));
  }
  const historyPath = path.join(dir, 'history.db');
  await buildHistory({ dbPath, copilotDir: dir, outPath: historyPath, vscodeUserDir: path.join(dir, 'vscode') });
  return { dbPath, historyPath };
}

/** @param {Record<string, any>} r */
const chatCost = (r) => [r.credits, r.requestsWithCost, r.requestsWithoutCost];

test('DATA-1: VS Code Chat credits by model, day and workspace, apart from the CLI totals', async () => {
  const { dbPath, historyPath } = await chatFixture();
  const d = await getDetails(dbPath, 'all', historyPath);
  assert.deepEqual(d.errors, []);
  assert.deepEqual(chatCost(d.vscode.totals), [1002.5, 2, 2]);
  assert.deepEqual(Object.fromEntries(d.vscode.byModel.map((r) => [r.model, chatCost(r)])), { a: [1000.5, 1, 1], b: [2, 1, 0], c: [null, 0, 1] });
  assert.deepEqual(d.vscode.daily.map(chatCost), [[1002.5, 2, 1], [null, 0, 1]]);
  assert.deepEqual(d.vscode.byWorkspace.map(chatCost), [[1002.5, 2, 1], [null, 0, 1]]);
  assert.deepEqual(chatCost((await getDetails(dbPath, 'today', historyPath)).vscode.totals), [1002.5, 2, 1]);
  close(d.totals.credits, 1);
  close((await getSummary(dbPath, historyPath)).monthCredits, 1);
  assert.deepEqual(chatCost((await getDetails(dbPath, 'all')).vscode.totals), [null, 0, 0], 'no history database');
});

test('DATA-1: a history database without the credits column still answers every query', async () => {
  const { dbPath, historyPath } = await chatFixture();
  const conn = openDb(historyPath);
  conn.exec('ALTER TABLE vscode_requests DROP COLUMN credits');
  conn.close();
  const d = await getDetails(dbPath, 'all', historyPath);
  assert.deepEqual(d.errors, []);
  assert.equal(d.vscode.totals.requests, 4);
  assert.deepEqual(chatCost(d.vscode.totals), [null, 0, 4]);
  assert.deepEqual(await runQuery(dbPath, 'SELECT COUNT(*) AS n, COUNT(credits) AS c FROM vsc', historyPath), [{ n: 4, c: 0 }]);
});

/**
 * A history database holding only the given VS Code Chat requests, and CLI usage rows.
 * @param {string} dir
 * @param {Array<{ session?: string, at: number, credits: number|null }>} requests
 * @param {string[]} [importedSessions] CLI sessions imported from events.jsonl.
 */
async function chatHistory(dir, requests, importedSessions = []) {
  const historyPath = path.join(dir, 'history.db');
  await buildHistory({ dbPath: path.join(dir, 'session-store.db'), copilotDir: path.join(dir, 'none'), outPath: historyPath, vscodeUserDir: path.join(dir, 'none') });
  const conn = openDb(historyPath);
  insertRows(conn, 'vscode_requests', requests.map((r) => ({ session_id: r.session || 'chat', created_at: new Date(r.at).toISOString(), credits: r.credits })));
  insertRows(conn, 'extra_usage', importedSessions.map((id) => ({ session_id: id, total_nano_aiu: 1e9, created_at: new Date().toISOString() })));
  conn.close();
  return historyPath;
}

/** @param {import('../usage').Summary} s */
const chatFigures = (s) => [s.chatMonthCredits, s.chatWeekCredits, s.chatDayCredits, s.chatHourCredits];

test('getSummary: chat credits cover exactly the windows of the CLI credits, for every cycle start day', async () => {
  const now = new Date();
  const midnight = (/** @type {number} */ daysBack) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack).getTime();
  for (const cycleStartDay of [1, now.getDate() > 28 ? 28 : now.getDate(), 15, 28]) {
    const cycle = usage.billingCycle(cycleStartDay, now).start.getTime();
    // Each boundary: the first instant inside and the last second outside. Powers of two name the rows in a sum.
    // The hour boundary moves with the clock, so its rows keep a minute's distance.
    const times = [cycle, cycle - 1000, midnight(6), midnight(6) - 1000, midnight(0), midnight(0) - 1000, now.getTime() - 59 * 60000, now.getTime() - 61 * 60000];
    const dir = tempDir();
    const dbPath = createStore(dir, { events: times.map((t, i) => ({ session_id: 'cli', credits: 2 ** i, created_at: new Date(t).toISOString() })) });
    const historyPath = await chatHistory(dir, times.map((at, i) => ({ at, credits: 2 ** i })));
    const s = await getSummary(dbPath, historyPath, { cycleStartDay });
    const sum = (/** @type {number} */ from) => times.reduce((a, t, i) => a + (t >= from ? 2 ** i : 0), 0);
    assert.deepEqual(chatFigures(s), [sum(cycle), sum(midnight(6)), sum(midnight(0)), sum(now.getTime() - 3600000)], `cycle day ${cycleStartDay}`);
    assert.deepEqual(chatFigures(s), [s.monthCredits, s.weekCredits, s.dayCredits, s.hourCredits], `cycle day ${cycleStartDay}`);
  }
});

test('getSummary: chat requests without a recorded cost count as 0, fractions are kept', async () => {
  const dir = tempDir();
  const dbPath = createStore(dir, { events: [{ session_id: 'cli', credits: 3 }] });
  const at = Date.now();
  const some = await getSummary(dbPath, await chatHistory(dir, [{ at, credits: null }, { at, credits: 1.25 }, { at, credits: 0 }]));
  assert.deepEqual(chatFigures(some), [1.25, 1.25, 1.25, 1.25]);
  close(some.monthCredits, 3);
  assert.deepEqual(chatFigures(await getSummary(dbPath, await chatHistory(dir, [{ at, credits: null }]))), [0, 0, 0, 0]);
});

test('getSummary: a chat session that is also a CLI session is not counted twice', async () => {
  const dir = tempDir();
  const dbPath = createStore(dir, { events: [{ session_id: 'used', credits: 10 }], sessions: [{ id: 'listed' }] });
  const at = Date.now();
  const historyPath = await chatHistory(dir, ['used', 'listed', 'imported', 'chat'].map((session, i) => ({ session, at, credits: 2 ** i })), ['imported']);
  const s = await getSummary(dbPath, historyPath);
  assert.deepEqual(chatFigures(s), [8, 8, 8, 8]);
  close(s.monthCredits, 11);
  // Nor in the details, which add the chat cost of each day to the CLI rows. The requests stay listed.
  const { vscode: v, errors } = await getDetails(dbPath, 'all', historyPath);
  assert.deepEqual(errors, []);
  for (const r of [v.totals, v.daily[0], v.byModel[0], v.byWorkspace[0]]) assert.deepEqual([r.requests, ...chatCost(r)], [4, 8, 4, 0]);
});

test('HS-7: getSummary names the part of the CLI figures that the store does not have', async () => {
  const dir = tempDir();
  const now = new Date();
  const cycleStartDay = Math.min(28, now.getDate());
  const cycle = usage.billingCycle(cycleStartDay, now).start.getTime();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dbPath = createStore(dir, { events: [{ session_id: 'both', credits: 5 }] });
  const historyPath = await chatHistory(dir, [{ session: 'only-log', at: now.getTime(), credits: 64 }, { at: now.getTime(), credits: 2 }]);
  const conn = openDb(historyPath);
  const row = (/** @type {string} */ id, /** @type {number} */ credits, /** @type {number} */ at) => ({ session_id: id, total_nano_aiu: credits * 1e9, created_at: new Date(at).toISOString() });
  insertRows(conn, 'extra_usage', [
    row('only-log', 700, now.getTime()), row('only-log', 7.5, midnight), row('only-log', 1000, Math.min(midnight, cycle) - 1000),
    row('both', 5, now.getTime()), // the store has gained this session since the import
  ]);
  conn.close();
  const s = await getSummary(dbPath, historyPath, { cycleStartDay });
  close(Number(s.importedDayCredits), 707.5);
  close(Number(s.importedMonthCredits), 707.5);
  close(s.dayCredits, 712.5);
  assert.equal(s.chatDayCredits, 2, 'and its chat twin is in neither part twice');
  // What the hook can see (the store) plus what it is told (chat and imported) is what VS Code shows.
  const store = await getSummary(dbPath);
  close(store.dayCredits + Number(s.chatDayCredits) + Number(s.importedDayCredits), s.dayCredits + Number(s.chatDayCredits));
  assert.deepEqual([store.importedMonthCredits, store.importedDayCredits], [0, 0]);
});

test('getSummary: chat credits are 0 without a usable history database', async () => {
  const dir = tempDir();
  const dbPath = createStore(dir, { events: [{ session_id: 'cli', credits: 3 }] });
  const historyPath = await chatHistory(dir, [{ at: Date.now(), credits: 5 }]);
  assert.deepEqual(chatFigures(await getSummary(dbPath, historyPath)), [5, 5, 5, 5]);
  const junk = path.join(dir, 'junk.db');
  fs.writeFileSync(junk, 'not a database, only text'.repeat(100));
  for (const file of [undefined, '', path.join(dir, 'missing.db'), junk]) {
    const s = await getSummary(dbPath, file);
    assert.deepEqual(chatFigures(s), [0, 0, 0, 0], String(file));
    close(s.monthCredits, 3);
  }
  const conn = openDb(historyPath);
  conn.exec('ALTER TABLE vscode_requests DROP COLUMN credits');
  conn.close();
  assert.deepEqual(chatFigures(await getSummary(dbPath, historyPath)), [0, 0, 0, 0], 'a history built before the credits column');
});

// ---------------------------------------------------------------------------------------------
// Partial, missing and out-of-range measurements.

/** @param {Array<Record<string, any>>} events @param {import('./helpers').StoreFixture} [more] */
const storeOf = (events, more = {}) => createStore(tempDir(), { events, ...more });
const ahead = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString();

test('percentiles: the median averages the middle pair, p95 is the nearest rank', () => {
  const of = (/** @type {number[]} */ values) => detailsSync(storeOf(values.map((v) => ({ session_id: 's', duration_ms: v, input_tokens: v, time_to_first_token_ms: v }))), 'all').percentiles;
  assert.equal(of([100, 300]).durationP50, 200);
  assert.equal(of([100, 300]).contextP50, 200);
  assert.equal(of([1, 2, 30]).durationP50, 2);
  const twenty = of(Array.from({ length: 20 }, (_, i) => i + 1));
  assert.deepEqual([twenty.durationP95, twenty.contextP95, twenty.ttftP95], [19, 19, 19]);
  assert.equal(of([]).durationP50, null);
});

test('exactly 400,000 tokens of context is in the largest bucket', () => {
  const d = detailsSync(storeOf([{ session_id: 's', credits: 1, input_tokens: 399999 }, { session_id: 's', credits: 1, input_tokens: 400000 }]), 'all');
  assert.deepEqual(d.byContext.map((r) => [r.bucket, r.calls]), [[4, 1], [5, 1]]);
});

test('missing and empty initiators are one row', () => {
  const d = detailsSync(storeOf([{ session_id: 's', credits: 1, initiator: null }, { session_id: 's', credits: 2, initiator: '' }]), 'all');
  assert.deepEqual(d.byInitiator.map((r) => [r.initiator, r.calls, r.credits]), [['(unknown)', 2, 3]]);
});

test('the files of a session are those of the period, like its calls', () => {
  const now = new Date().toISOString();
  const dbPath = storeOf([{ session_id: 's', credits: 1 }], { files: [
    { session_id: 's', file_path: 'a', tool_name: 'edit', first_seen_at: now },
    { session_id: 's', file_path: 'b', tool_name: 'edit', first_seen_at: '2020-01-01 10:00:00' },
  ] });
  assert.equal(detailsSync(dbPath, 'today').topSessions[0].files, 1);
  assert.equal(detailsSync(dbPath, 'all').topSessions[0].files, 2);
});

test('output speed, cache hits and cost per hour pair the figures of the same calls', () => {
  const s = { session_id: 's' };
  const t = detailsSync(storeOf([
    { ...s, credits: 2, duration_ms: 3000, time_to_first_token_ms: 1000, output_tokens: 100, input_tokens: 1000, cache_read_tokens: 500 },
    { ...s, credits: 50, duration_ms: null, output_tokens: 9000, input_tokens: 1000, cache_read_tokens: null },
    { ...s, duration_ms: 60000, output_tokens: null, input_tokens: null, cache_read_tokens: 700, created_at: new Date(Date.now() - 3600e3).toISOString() },
  ]), 'all').totals;
  assert.equal(t.outputTokensPerSec, 50);
  assert.deepEqual([t.cacheMeasuredReads, t.cacheMeasuredInput], [500, 1000]);
  assert.equal(t.timedCredits, 2);
  assert.deepEqual([t.busyMs, t.pricedBusyMs], [63000, 3000]);
  const none = detailsSync(storeOf([{ ...s, credits: 1, output_tokens: 5 }]), 'all').totals;
  assert.equal(none.outputTokensPerSec, null);
  assert.equal(none.cacheMeasuredInput, null);
});

test('what no call recorded is null, not zero; a recorded zero stays zero', () => {
  const none = detailsSync(storeOf([{ session_id: 's', initiator: 'user' }]), 'all');
  for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'premiumRequests']) assert.equal(none.totals[k], null, k);
  assert.equal(none.totals.missingMultipliers, 1);
  assert.deepEqual([none.totals.calls, none.totals.pricedCalls, none.totals.credits], [1, 0, 0]);
  for (const rows of [none.byModel, none.byInitiator, none.byEffort, none.byFinish, none.byContext, none.byRepo, none.topSessions, none.hourly, none.weekday, none.daily, none.weekly, none.monthly]) assert.equal(rows[0].credits, null);
  const zero = detailsSync(storeOf([{ session_id: 's', initiator: 'user', credits: 0, input_tokens: 0, output_tokens: 0, request_multiplier: 0 }]), 'all');
  assert.deepEqual([zero.totals.inputTokens, zero.totals.outputTokens, zero.totals.premiumRequests, zero.totals.missingMultipliers, zero.totals.pricedCalls, zero.byModel[0].credits], [0, 0, 0, 0, 1, 0]);
  const last = summarySync(storeOf([{ session_id: 's' }])).lastSession;
  assert.deepEqual([last?.credits, last?.contextTokens], [null, null]);
});

test('averages per prompt and per session use only the calls that have one, and only complete costs', () => {
  const s = { session_id: 's', turn_index: 0 };
  const events = [{ ...s, credits: 2 }, { ...s, credits: 4 }, { session_id: 's', turn_index: null, credits: 100 }, { session_id: ' ', turn_index: 1, credits: 1000 }];
  const t = detailsSync(storeOf(events), 'all').totals;
  assert.deepEqual([t.credits, t.prompts, t.promptCalls, t.promptCredits, t.sessions, t.sessionCredits], [1106, 1, 2, 6, 1, 106]);
  const partial = detailsSync(storeOf([...events, s]), 'all').totals;
  assert.deepEqual([partial.promptCredits, partial.sessionCredits, partial.credits, partial.pricedCalls], [null, null, 1106, 4]);
});

test('a call without a session id counts in the totals, but is no session', () => {
  const now = Date.now();
  const at = (/** @type {number} */ sec) => new Date(now - sec * 1000).toISOString();
  const dbPath = storeOf([
    { session_id: 's', turn_index: 0, credits: 1, created_at: at(20) },
    { session_id: '', turn_index: 0, credits: 5, created_at: at(10) },
    { session_id: '\t\u00a0 ', turn_index: 0, credits: 7, created_at: at(5) },
  ]);
  const d = detailsSync(dbPath, 'all');
  assert.deepEqual([d.totals.calls, d.totals.credits, d.totals.sessions, d.totals.prompts], [3, 13, 1, 1]);
  assert.deepEqual(d.topSessions.map((r) => r.id), ['s']);
  assert.deepEqual(d.topPrompts.map((r) => r.sid), ['s']);
  assert.deepEqual([d.byRepo[0].sessions, d.daily[0].sessions, d.monthly[0].sessions], [1, 1, 1]);
  const s = summarySync(dbPath);
  assert.equal(s.lastSession?.id, 's');
  assert.deepEqual(s.liveSessions?.map((l) => l.id), ['s']);
  assert.equal(s.monthCredits >= 13, true);
});

test('records dated in the future count in no period, and never as the live session', async () => {
  const dir = tempDir();
  const dbPath = createStore(dir, { events: [{ session_id: 's', credits: 1 }, { session_id: 'future', credits: 10, created_at: ahead() }] });
  const historyPath = await chatHistory(dir, [{ at: Date.now(), credits: 2 }, { at: Date.parse(ahead()), credits: 20 }]);
  const conn = openDb(historyPath);
  insertRows(conn, 'extra_usage', [{ session_id: 'log', total_nano_aiu: 30e9, created_at: ahead() }]);
  conn.close();
  const s = summarySync(dbPath, historyPath);
  assert.deepEqual([s.monthCredits, s.weekCredits, s.dayCredits, s.hourCredits, s.monthCalls, s.importedMonthCredits], [1, 1, 1, 1, 1, 0]);
  assert.deepEqual(chatFigures(s), [2, 2, 2, 2]);
  assert.equal(s.lastSession?.id, 's');
  assert.deepEqual(s.liveSessions?.map((l) => l.id), ['s']);
  for (const period of /** @type {const} */ (['today', 'week', 'month', '30d'])) {
    const d = detailsSync(dbPath, period, historyPath);
    assert.deepEqual([d.totals.credits, d.vscode.totals.credits, d.vscode.daily.length], [1, 2, 1], period);
  }
  // All time keeps what was spent, but no day has it yet.
  const all = detailsSync(dbPath, 'all', historyPath);
  assert.equal(all.totals.credits, 41);
  assert.deepEqual([all.daily, all.hourly, all.weekday, all.weekly, all.monthly].map((rows) => rows.reduce((a, r) => a + r.credits, 0)), [1, 1, 1, 1, 1]);
  assert.deepEqual([all.vscode.totals.credits, all.vscode.daily.reduce((a, r) => a + r.credits, 0)], [22, 2]);
});

test('times without a zone are UTC, and compare with ISO times as instants', () => {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sqlite = (/** @type {number} */ ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const dbPath = storeOf([
    { session_id: 'iso', credits: 1, created_at: new Date(now.getTime() - 60000).toISOString() },
    { session_id: 'plain', credits: 2, created_at: sqlite(now.getTime() - 20000) },
    { session_id: 'edge', credits: 4, created_at: sqlite(midnight) },
    { session_id: 'before', credits: 8, created_at: sqlite(midnight - 1000) },
  ]);
  const inDay = (/** @type {number} */ ms) => ms >= midnight;
  const day = 4 + (inDay(now.getTime() - 60000) ? 1 : 0) + (inDay(now.getTime() - 20000) ? 2 : 0);
  const s = summarySync(dbPath);
  assert.equal(s.dayCredits, day);
  assert.equal(s.lastSession?.id, 'plain');
  assert.equal(s.lastSession?.lastAt, `${sqlite(now.getTime() - 20000).replace(' ', 'T')}.000Z`);
  // Shortly after midnight the other two are live as well.
  assert.deepEqual(s.liveSessions?.slice(0, 2).map((l) => l.id), ['plain', 'iso']);
  assert.equal(detailsSync(dbPath, 'today').totals.credits, day);
  assert.equal(detailsSync(dbPath, 'all').totals.lastAt, s.lastSession?.lastAt);
});

test('undated calls count in all time only, and on no day', () => {
  const dbPath = storeOf([{ session_id: 's', credits: 1 }, { session_id: 's', credits: 2, created_at: null }, { session_id: 's', credits: 4, created_at: 'soon' }]);
  assert.equal(summarySync(dbPath).monthCredits, 1);
  assert.equal(detailsSync(dbPath, 'month').totals.credits, 1);
  const all = detailsSync(dbPath, 'all');
  assert.equal(all.totals.credits, 7);
  assert.deepEqual(all.daily.map((r) => r.credits), [1]);
});

test('the token split leaves out entries with an impossible count, price or batch', () => {
  const part = (/** @type {Record<string, any>} */ over) => ({ tokenType: 'input', tokenCount: 10, costPerBatch: 1e9, batchSize: 10, ...over });
  const bad = [{ tokenCount: -5 }, { tokenCount: 1.5 }, { tokenCount: '7' }, { tokenCount: true }, { costPerBatch: -1 }, { costPerBatch: '1' }, { costPerBatch: null }, { batchSize: 0 }, { batchSize: -1 }, { batchSize: 0.5 }, { tokenType: '' }, { tokenType: null }, { tokenType: 7 }, { costPerBatch: 1e308, tokenCount: 1e15 }];
  const d = detailsSync(storeOf([{ session_id: 's', credits: 1, token_details_json: JSON.stringify([part({}), ...bad.map(part), part({ costPerBatch: 0, tokenCount: 3 })]) }]), 'all');
  assert.deepEqual(d.byTokenType, [{ tokenType: 'input', tokens: 13, credits: 1 }]);
});

test('Local chat: unrecorded tokens, rounds and multipliers are null, and each average has its own sample', async () => {
  const dir = tempDir();
  const dbPath = createStore(dir, { events: [{ session_id: 's', credits: 1 }] });
  const historyPath = await chatHistory(dir, []);
  const add = (/** @type {Array<Record<string, any>>} */ rows) => {
    const conn = openDb(historyPath);
    insertRows(conn, 'vscode_requests', rows.map((r) => ({ session_id: 'c', created_at: new Date().toISOString(), ...r })));
    conn.close();
    return detailsSync(dbPath, 'all', historyPath).vscode;
  };
  const none = add([{}]);
  assert.deepEqual([none.totals.promptTokens, none.totals.outputTokens, none.totals.toolRounds, none.totals.premiumRequests, none.byModel[0].promptTokens, none.daily[0].promptTokens, none.byWorkspace[0].outputTokens], [null, null, null, null, null, null, null]);
  const some = add([{ tool_rounds: 4, multiplier: 0.33, prompt_tokens: 0 }]).totals;
  assert.deepEqual([some.requests, some.toolRounds, some.toolRoundSamples, some.premiumRequests, some.missingMultipliers, some.promptTokens], [2, 4, 1, 0.33, 1, 0]);
});

test('usage without a known time counts in the lifetime totals only', async () => {
  const dir = tempDir();
  const dbPath = createStore(dir);
  const vscodeUserDir = path.join(dir, 'vscode');
  const chats = path.join(vscodeUserDir, 'workspaceStorage', 'w', 'chatSessions');
  fs.mkdirSync(chats, { recursive: true });
  const times = ['not a date', Date.now() + 864e5, '2001-01-10T12:00:00Z'];
  fs.writeFileSync(path.join(chats, 's.json'), JSON.stringify({ sessionId: 'v', requests: times.map((timestamp, i) => ({ requestId: String(i), timestamp, result: { details: 'M • 2 credits', metadata: { promptTokens: 10 } } })) }));
  writeSessionEvents(dir, 'x', times.map((timestamp) => ({ ...usageRecord(1), timestamp })));
  const historyPath = path.join(dir, 'history.db');
  await require('../history').buildHistory({ dbPath, copilotDir: dir, outPath: historyPath, vscodeUserDir });
  const all = await getDetails(dbPath, 'all', historyPath);
  assert.deepEqual([all.totals.calls, all.totals.credits, all.byRepo[0].calls, all.topSessions[0].calls], [3, 3, 3, 3]);
  for (const rows of [all.hourly, all.weekday, all.daily, all.weekly, all.monthly, all.vscode.daily]) assert.deepEqual(rows.map((r) => r.calls ?? r.requests), [1]);
  const v = all.vscode;
  assert.deepEqual([v.totals.requests, v.totals.credits, v.byModel[0].requests, v.byWorkspace[0].requests], [3, 6, 3, 3]);
  const today = await getDetails(dbPath, 'today', historyPath);
  assert.deepEqual([today.totals.calls, today.vscode.totals.requests], [0, 0]);
  assert.equal((await getSummary(dbPath, historyPath)).monthCredits, 0);
});

test('sessions imported for another store are left out until the history is rebuilt', async () => {
  const dir = tempDir();
  const dbPath = createStore(dir);
  const other = createStore(path.join(dir, 'other'));
  writeSessionEvents(dir, 'x', [usageRecord(3)]);
  const historyPath = path.join(dir, 'history.db');
  await require('../history').buildHistory({ dbPath, copilotDir: dir, outPath: historyPath, vscodeUserDir: path.join(dir, 'none') });
  const figures = async (/** @type {string} */ p) => { const s = await getSummary(p, historyPath); return [s.monthCredits, s.importedMonthCredits]; };
  assert.deepEqual(await figures(dbPath), [3, 3]);
  assert.deepEqual(await figures(other), [0, 0]);
});

test('content filter hits count only affirmative flags', async () => {
  const dbPath = createStore(tempDir(), { events: [1, 0, 7, -1, 'true', 'false'].map((f) => ({ session_id: 's', content_filter_triggered: f })) });
  assert.equal((await getDetails(dbPath, 'all')).totals.contentFilterHits, 2);
});

test('labels are grouped without the blanks around them; multipliers average the user requests only', () => {
  const s = { session_id: 's', created_at: new Date(Date.now() - 1000).toISOString() };
  const db = storeOf([
    { ...s, model: 'm', initiator: 'user', request_multiplier: 1, reasoning_effort: 'max', finish_reason: 'stop', credits: 1 },
    { ...s, model: ' m\u00a0', initiator: ' user ', reasoning_effort: 'max', finish_reason: 'stop', credits: 1 },
    { ...s, model: '\t', initiator: 'compaction\t', request_multiplier: 10, reasoning_effort: '\u2003max ', finish_reason: ' stop', credits: 0 },
  ]);
  const d = detailsSync(db, 'all');
  assert.deepEqual(d.byModel.map((r) => [r.model, r.calls, r.multiplier, r.missingMultipliers]), [['m', 2, 1, 1], ['(unknown)', 1, null, 0]]);
  assert.deepEqual(d.byInitiator.map((r) => [r.initiator, r.calls]), [['user', 2], ['compaction', 1]]);
  assert.deepEqual([d.byEffort.length, d.byFinish.length, d.totals.compactions, d.totals.premiumRequests, d.topSessions[0].effort], [1, 1, 1, 1, 'max']);
  const last = summarySync(db).lastSession;
  assert.deepEqual([last?.effort, last?.model], ['max', null]);
});

test('every breakdown says how many of its calls have a price; shares need all of them', () => {
  const s = { session_id: 's', turn_index: 1, input_tokens: 420000, created_at: new Date(Date.now() - 1000).toISOString() };
  const partial = detailsSync(storeOf([{ ...s, credits: 1 }, { ...s, credits: 0 }, s]), 'all');
  for (const rows of [partial.hourly, partial.weekday, partial.daily, partial.weekly, partial.monthly, partial.byInitiator, partial.byModel, partial.byEffort, partial.byFinish, partial.byRepo, partial.byContext, partial.topSessions, partial.topPrompts]) {
    assert.deepEqual(rows.map((r) => [r.calls, r.pricedCalls, r.credits]), [[3, 2, 1]]);
  }
  assert.match(usage.insights(partial).join(' '), /420K tokens/);
  assert.doesNotMatch(usage.insights(partial).join(' '), /% of the cost/);
  assert.match(usage.insights(detailsSync(storeOf([{ ...s, credits: 1 }]), 'all')).join(' '), /100% of the cost/);
});

test('getSummary tells complete, partial and unknown periods apart', () => {
  const at = (/** @type {number} */ ms) => new Date(Date.now() - ms).toISOString();
  const pricing = (/** @type {any[]} */ events) => summarySync(storeOf(events)).pricing;
  const s = { session_id: 's', created_at: at(1000) };
  assert.deepEqual(pricing([]), { month: 'complete', week: 'complete', day: 'complete', hour: 'complete' });
  assert.equal(pricing([s])?.hour, 'unknown');
  assert.equal(pricing([s, { ...s, credits: 0 }])?.hour, 'partial');
  const older = pricing([{ ...s, credits: 0 }, { ...s, created_at: at(26 * 3600000) }]);
  assert.deepEqual([older?.hour, older?.week], ['complete', 'partial']);
  assert.equal(summarySync(storeOf([s, { ...s, credits: 0 }])).lastSession?.pricedCalls, 1);
});
