'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildHistory } = require('../history');
const { getDetails, runQuery } = require('../usage');

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-chat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const chats = path.join(dir, 'globalStorage', 'emptyWindowChatSessions');
  fs.mkdirSync(chats, { recursive: true });
  const dbPath = path.join(dir, 'store.db');
  const outPath = path.join(dir, 'history.db');
  const rebuild = () => buildHistory({ dbPath, outPath, copilotDir: dir, vscodeUserDir: dir });
  function createStore() {
    execFileSync('sqlite3', [dbPath], { input: `
      ATTACH '${outPath.replace(/'/g, "''")}' AS h;
      CREATE TABLE assistant_usage_events AS SELECT 0 AS id, * FROM h.extra_usage WHERE 0;
      CREATE TABLE sessions AS SELECT * FROM h.extra_sessions WHERE 0;
      CREATE TABLE turns AS SELECT * FROM h.extra_turns WHERE 0;
      CREATE TABLE session_files(session_id, tool_name, first_seen_at);
      CREATE TABLE session_refs(ref_type, created_at);
    ` });
  }
  return { chats, dbPath, outPath, rebuild, createStore };
}

test('bad timestamps do not interrupt chat imports or assign tokens to a guessed day', async (t) => {
  const f = fixture(t);
  const timestamps = [0, 'not a date', null, 1e17, true, '2001-01-10T12:00:00Z'];
  const requests = timestamps.map((timestamp, i) => ({
    timestamp, requestId: String(i), result: { metadata: { promptTokens: 10, outputTokens: 2 } },
  }));
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({ sessionId: 'one', requests }));
  assert.equal((await f.rebuild()).vscodeRequests, 6);
  f.createStore();
  const dates = await runQuery(f.outPath, 'SELECT created_at FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(dates.map((row) => row.created_at), [
    '1970-01-01T00:00:00.000Z', null, null, null, null, '2001-01-10T12:00:00.000Z',
  ]);
  const all = (await getDetails(f.dbPath, 'all', f.outPath)).vscode;
  assert.equal(all.totals.requests, 6);
  assert.equal(all.byWorkspace[0].promptTokens, 60);
  assert.equal(all.byModel[0].outputTokens, 12);
  assert.equal(all.daily.length, 2);
  assert.equal((await getDetails(f.dbPath, 'today', f.outPath)).vscode.totals.requests, 0);
});

test('calendar overflow and numeric strings do not invent days for imported usage', async (t) => {
  const f = fixture(t);
  const times = ['2025-02-29T10:00:00Z', '2024-04-31T23:15:00-03:00', '0', '12',
    '2023-02', '2023-2-29', '2023/02/29', '2024-02-29T23:59:59-05:00'];
  const requests = times.map((timestamp) => ({ timestamp, result: { metadata: { promptTokens: 7 } } }));
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({ sessionId: 'one', requests }));
  const dir = path.join(path.dirname(f.outPath), 'session-state', 'calendar');
  fs.mkdirSync(dir, { recursive: true });
  const events = times.map((timestamp) => JSON.stringify({
    type: 'session.usage_record', timestamp, data: { usage: { copilotUsage: { totalNanoAiu: 1e9 } } },
  }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.join('\n'));
  await f.rebuild();
  f.createStore();
  const all = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(all.totals.credits, times.length);
  assert.equal(all.vscode.totals.promptTokens, 7 * times.length);
  for (const data of [all, all.vscode]) {
    assert.equal(data.daily.length, 1);
    assert.equal(data.totals.firstAt, '2024-03-01T04:59:59.000Z');
    assert.equal(data.totals.lastAt, data.totals.firstAt);
  }
});

test('overlapping snapshots and journals count each identified request once per session', async (t) => {
  const f = fixture(t);
  /** @param {string|null} requestId @param {number} promptTokens */
  const request = (requestId, promptTokens) => ({
    requestId, timestamp: 1000, result: { metadata: { promptTokens } },
  });
  const snapshot = { sessionId: 'one', requests: [request('shared', 10), request('old', 1)] };
  const journal = [
    { kind: 0, v: { sessionId: 'one', requests: [request('shared', 12)] } },
    { kind: 2, k: ['requests'], i: 1, v: [request('new', 2), request(null, 3), request(null, 4)] },
  ];
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), journal.map((op) => JSON.stringify(op)).join('\n'));
  fs.writeFileSync(path.join(f.chats, 'two.json'), JSON.stringify({
    sessionId: 'two', requests: [request('shared', 5)],
  }));
  const stats = await f.rebuild();
  assert.equal(stats.vscodeSessions, 2);
  assert.equal(stats.vscodeRequests, 6);
  const rows = await runQuery(f.outPath, 'SELECT session_id, SUM(prompt_tokens) AS tokens FROM vscode_requests GROUP BY session_id ORDER BY session_id');
  assert.deepEqual(rows, [{ session_id: 'one', tokens: 22 }, { session_id: 'two', tokens: 5 }]);
});

test('unidentified sessions with matching filenames stay independent across workspaces', async (t) => {
  const f = fixture(t);
  for (const workspace of ['left', 'right']) {
    const dir = path.join(path.dirname(f.outPath), 'workspaceStorage', workspace, 'chatSessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'same.json'), JSON.stringify({
      requests: [{ requestId: 'one', result: { metadata: { promptTokens: 7 } } }],
    }));
  }
  const stats = await f.rebuild();
  assert.equal(stats.vscodeSessions, 2);
  assert.equal(stats.vscodeRequests, 2);
  f.createStore();
  assert.equal((await getDetails(f.dbPath, 'all', f.outPath)).vscode.totals.sessions, 2);
});

test('embedded null characters do not break a rebuild or truncate the rest of a title', async (t) => {
  const f = fixture(t);
  const requests = ['first', 'second'].map((requestId) => ({
    requestId, result: { metadata: { promptTokens: 7 } },
  }));
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({
    sessionId: 'one', customTitle: "What's\0next?\0", requests,
  }));
  assert.equal((await f.rebuild()).vscodeRequests, 2);
  const rows = await runQuery(f.outPath, 'SELECT DISTINCT title FROM vscode_requests');
  assert.deepEqual(rows, [{ title: "What's\uFFFDnext?\uFFFD" }]);
});

test('detail percentiles use the median and nearest-rank p95 of each non-null sample', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const details = () => getDetails(f.dbPath, 'all', f.outPath);
  assert.deepEqual((await details()).percentiles, {
    durationP50: null, durationP95: null, ttftP95: null, contextP50: null, contextP95: null,
  });
  execFileSync('sqlite3', [f.dbPath], { input: `
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 21)
    INSERT INTO assistant_usage_events
      (id, session_id, created_at, duration_ms, input_tokens, time_to_first_token_ms)
    SELECT n, 'sample', '2026-01-02T03:04:05Z',
      CASE WHEN n <= 20 THEN n END, n * 100, CASE WHEN n > 1 THEN n END FROM seq;
  ` });
  assert.deepEqual((await details()).percentiles, {
    durationP50: 10.5, durationP95: 19, ttftP95: 20, contextP50: 1100, contextP95: 2000,
  });
});

test('missing token counts in a journal do not hide measured snapshot usage', async (t) => {
  const f = fixture(t);
  const snapshot = { sessionId: 'one', requests: [
    { requestId: 'shared', result: { metadata: { promptTokens: 32, outputTokens: 8 } } },
  ] };
  const journal = { sessionId: 'one', requests: [
    { requestId: 'shared', result: { metadata: { promptTokens: null, outputTokens: null } } },
    { requestId: 'bad', result: { metadata: { promptTokens: -50, outputTokens: 0.5 } } },
    { requestId: 'zero', result: { metadata: { promptTokens: 0, outputTokens: null } } },
    { requestId: 'partial', result: { metadata: { promptTokens: -10, outputTokens: '4' } } },
  ] };
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), JSON.stringify({ kind: 0, v: journal }));
  await f.rebuild();
  const rows = await runQuery(f.outPath, 'SELECT request_id, prompt_tokens, output_tokens FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows, [
    { request_id: 'partial', prompt_tokens: null, output_tokens: 4 },
    { request_id: 'shared', prompt_tokens: 32, output_tokens: 8 },
    { request_id: 'zero', prompt_tokens: 0, output_tokens: null },
  ]);
});

test('unmeasured context keeps its cost without triggering a large-context warning', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, created_at, input_tokens, total_nano_aiu) VALUES
      (1, 'sample', '2026-01-02T03:04:05Z', NULL, 8000000000),
      (2, 'sample', '2026-01-02T03:04:06Z', 0, 1000000000),
      (3, 'sample', '2026-01-02T03:04:07Z', 400000, 1000000000);
  ` });
  const details = await getDetails(f.dbPath, 'all', f.outPath);
  assert.doesNotMatch(require('../usage').insights(details).join(' '), /400K/);
  assert.deepEqual(details.byContext.map(({ bucket, credits }) => [bucket, credits]), [[0, 8], [1, 1], [5, 1]]);
});

test('the initiator breakdown combines missing and empty labels before averaging context', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, created_at, initiator, input_tokens, total_nano_aiu) VALUES
      (1, 'sample', '2026-01-02T03:04:05Z', NULL, 10, 2000000000),
      (2, 'sample', '2026-01-02T03:04:06Z', '', 20, 1000000000),
      (3, 'sample', '2026-01-02T03:04:07Z', 'user', 40, 1000000000);
  ` });
  const details = await getDetails(f.dbPath, 'all', f.outPath);
  assert.deepEqual(details.byInitiator, [
    { initiator: '(unknown)', calls: 2, pricedCalls: 2, credits: 3, avgContext: 15 },
    { initiator: 'user', calls: 1, pricedCalls: 1, credits: 1, avgContext: 40 },
  ]);
});

test('top session prompts and files respect the selected period across midnight', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu) VALUES
      (1, 'sample', '2001-01-02T03:04:05Z', 2000000000),
      (2, 'sample', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 1000000000);
    INSERT INTO turns VALUES ('sample', 0, 'old', '2001-01-02 03:04:05'),
      ('sample', 1, 'new', datetime('now')), ('sample', 2, '', datetime('now'));
    INSERT INTO session_files VALUES ('sample', 'edit', '2001-01-02 03:04:05'),
      ('sample', 'edit', datetime('now'));
  ` });
  for (const period of /** @type {const} */ (['today', 'all'])) {
    const details = await getDetails(f.dbPath, period, f.outPath);
    const session = details.topSessions[0];
    const expected = period === 'today' ? 1 : 2;
    assert.equal(session.calls, expected);
    assert.equal(session.prompts, expected);
    assert.equal(session.files, expected);
    assert.equal(session.prompts, details.totals.prompts);
    assert.equal(session.files, details.files[0].files);
  }
});

test('token breakdown skips unusable metadata without dropping calls or fractional batch costs', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, created_at, token_details_json) VALUES
      (1, 'sample', '2026-01-02T03:04:05Z', 'invalid'),
      (2, 'sample', '2026-01-02T03:04:06Z', '["unknown",null,{},{"tokenType":"input","tokenCount":3,"costPerBatch":5,"batchSize":2}]'),
      (3, 'sample', '2026-01-02T03:04:07Z', '{"note":"not an array"}');
  ` });
  const details = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(details.totals.calls, 3);
  assert.deepEqual(details.byTokenType, [{ tokenType: 'input', tokens: 3, credits: 7.5e-9 }]);
});

test('integer nano-credit totals preserve fractional credits in summaries and breakdowns', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu)
    VALUES (1, 'sample', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 125000000);
  ` });
  const summary = await require('../usage').getSummary(f.dbPath, f.outPath);
  assert.equal(summary.hourCredits, 0.125);
  assert.equal(summary.lastSession?.credits, 0.125);
  const details = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(details.totals.credits, 0.125);
  assert.equal(details.byModel[0].credits, 0.125);
  assert.equal(details.topSessions[0].credits, 0.125);
});

test('output speed uses matching token and elapsed-time measurements', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events
      (id, session_id, created_at, output_tokens, duration_ms, time_to_first_token_ms) VALUES
      (1, 'sample', '2026-01-02T03:04:05Z', 30, 1200, 200),
      (2, 'sample', '2026-01-02T03:04:06Z', 30, 2000, NULL),
      (3, 'sample', '2026-01-02T03:04:07Z', 500, NULL, NULL),
      (4, 'sample', '2026-01-02T03:04:08Z', NULL, 4000, 100),
      (5, 'sample', '2026-01-02T03:04:09Z', 100, 100, 200);
  ` });
  const { totals } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(totals.calls, 5);
  assert.equal(totals.outputTokens, 660);
  assert.equal(totals.outputTokensPerSec, 20);
  execFileSync('sqlite3', [f.dbPath, 'DELETE FROM assistant_usage_events WHERE id <= 2']);
  assert.equal((await getDetails(f.dbPath, 'all', f.outPath)).totals.outputTokensPerSec, null);
});

test('calendar breakdowns agree across local midnight and count each monthly session once', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO assistant_usage_events (session_id, created_at, total_nano_aiu, input_tokens, output_tokens) VALUES
      ('first', datetime('2025-01-05 23:59:59', 'utc'), 1000000000, 10, 4),
      ('first', datetime('2025-01-06 00:00:00', 'utc'), 0, 12, 3),
      ('second', datetime('2025-01-06 00:30:00', 'utc'), NULL, 3, 1),
      (' ', datetime('2025-02-02 23:30:00', 'utc'), 2000000000, NULL, NULL);
  `]);
  const d = await getDetails(f.dbPath, 'all', f.outPath);
  assert.deepEqual(d.hourly.map(r => [r.hour, r.calls, r.credits]), [[0, 2, 0], [23, 2, 3]]);
  assert.deepEqual(d.weekday.map(r => [r.weekday, r.days]), [[0, 2], [1, 1]]);
  assert.deepEqual(d.daily.map(r => [r.day, r.sessions]), [['2025-02-02', 0], ['2025-01-06', 2], ['2025-01-05', 1]]);
  assert.deepEqual(d.monthly.map(r => [r.month, r.sessions, r.activeDays, r.inputTokens, r.outputTokens]),
    [['2025-02', 0, 1, null, null], ['2025-01', 2, 2, 25, 8]]);
});

test('Monday-based weeks stay together across both ISO year boundaries', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    WITH dates(day) AS (VALUES ('2018-12-31'), ('2019-01-01'), ('2020-12-31'), ('2021-01-03'), ('2021-01-04'))
    INSERT INTO assistant_usage_events (session_id, created_at, total_nano_aiu)
    SELECT 'sample', strftime('%Y-%m-%dT%H:%M:%SZ', day || ' 12:00:00', 'utc'), 500000000 FROM dates;
  ` });
  const { weekly } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.deepEqual(weekly, [
    { week: '2021-W01', fromDay: '2021-01-04', calls: 1, pricedCalls: 1, credits: 0.5 },
    { week: '2020-W53', fromDay: '2020-12-31', calls: 2, pricedCalls: 2, credits: 1 },
    { week: '2019-W01', fromDay: '2018-12-31', calls: 2, pricedCalls: 2, credits: 1 },
  ]);
});

test('usage breakdowns count measured zero separately from missing prices', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath, `
    WITH prices(cost) AS (VALUES (1000000000), (0), (NULL))
    INSERT INTO assistant_usage_events (session_id, created_at, total_nano_aiu, turn_index, input_tokens)
    SELECT 'sample', datetime('2026-01-05 12:00:00', 'utc'), cost, 1, 420000 FROM prices;
  `]);
  const d = await getDetails(f.dbPath, 'all', f.outPath);
  const notes = require('../usage').insights(d).join(' ');
  assert.match(notes, /420K tokens/);
  assert.doesNotMatch(notes, /100% of the cost/);
  execFileSync('sqlite3', [f.dbPath, 'UPDATE assistant_usage_events SET total_nano_aiu = 0 WHERE total_nano_aiu IS NULL']);
  const complete = await getDetails(f.dbPath, 'all', f.outPath);
  assert.match(require('../usage').insights(complete).join(' '), /100% of the cost/);
  for (const rows of [d.hourly, d.weekday, d.daily, d.weekly, d.monthly, d.byInitiator,
    d.byModel, d.byEffort, d.byFinish, d.byRepo, d.byContext, d.topPrompts]) {
    assert.deepEqual(rows.map(r => [r.calls, r.pricedCalls, r.credits]), [[3, 2, 1]]);
  }
});

test('undated CLI usage contributes to lifetime spending without inflating the current budget', async (t) => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.outPath), 'session-state', 'archived');
  fs.mkdirSync(dir, { recursive: true });
  const events = ['not a date', null, Date.now() + 86400000, '2001-01-02T01:00:00+02:00'].flatMap((timestamp) => [
    { type: 'user.message', timestamp, data: { content: 'Example' } },
    { type: 'session.usage_record', timestamp, data: { usage: { copilotUsage: { totalNanoAiu: 1e9 } } } },
  ]);
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n'));
  await f.rebuild();
  f.createStore();
  const summary = await require('../usage').getSummary(f.dbPath, f.outPath);
  assert.equal(summary.monthCredits, 0);
  const today = await getDetails(f.dbPath, 'today', f.outPath);
  assert.equal(today.totals.calls, 0);
  assert.equal(today.totals.prompts, 0);
  const all = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(all.totals.firstAt, '2001-01-01T23:00:00.000Z');
  assert.equal(all.totals.credits, 4);
  assert.equal(all.byRepo[0].calls, 4);
  assert.equal(all.topSessions[0].prompts, 4);
  assert.equal(all.totals.prompts, 4);
  for (const rows of [all.hourly, all.weekday, all.daily, all.weekly, all.monthly]) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].calls, 1);
  }
});

test('invalid chat timings do not skew average response time or drop measured requests', async (t) => {
  const f = fixture(t);
  const requests = [0, -1, 'unknown', 12.5].map((totalElapsed, i) => ({
    requestId: String(i), elapsedMs: i === 1 ? 20.5 : null,
    result: { metadata: { promptTokens: 1 }, timings: { totalElapsed } },
  }));
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({ sessionId: 'one', requests }));
  await f.rebuild();
  f.createStore();
  const { totals } = (await getDetails(f.dbPath, 'all', f.outPath)).vscode;
  assert.equal(totals.requests, 4);
  assert.equal(totals.avgElapsedMs, 11);
});

test('future live-store rows cannot inflate current periods or hide a recent session', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu) VALUES
      (1, 'recent', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), 1000000000),
      (2, 'recent', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+1 day'), 2000000000),
      (3, 'future', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+2 days'), 3000000000);
    INSERT INTO turns SELECT session_id, 0, 'prompt', created_at FROM assistant_usage_events;
    INSERT INTO session_files SELECT session_id, 'edit', created_at FROM assistant_usage_events;
    INSERT INTO session_refs SELECT 'issue', created_at FROM assistant_usage_events;
  ` });
  const summary = await require('../usage').getSummary(f.dbPath, f.outPath);
  assert.equal(summary.hourCredits, 1);
  assert.equal(summary.lastSession?.id, 'recent');
  assert.equal(summary.lastSession?.calls, 1);
  assert.equal(summary.lastSession?.credits, 1);
  const current = await getDetails(f.dbPath, 'week', f.outPath);
  assert.equal(current.totals.credits, 1);
  assert.equal(current.totals.prompts, 1);
  assert.equal(current.files[0].files, 1);
  assert.equal(current.refs[0].count, 1);
  const lifetime = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(lifetime.totals.credits, 6);
  assert.equal(lifetime.daily.length, 1);
});

test('a clock rollback keeps previously imported chats out of current reports and dated charts', async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const requests = [now, now].map((timestamp, index) => ({
    requestId: String(index), timestamp, result: { metadata: { promptTokens: index + 1 } },
  }));
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({ sessionId: 'one', requests }));
  await f.rebuild();
  f.createStore();
  // Simulate a history built before the system clock was corrected.
  execFileSync('sqlite3', [f.outPath, `
    UPDATE vscode_requests SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+2 days') WHERE request_id = '1';
  `]);
  const current = (await getDetails(f.dbPath, 'week', f.outPath)).vscode;
  assert.equal(current.totals.requests, 1);
  assert.equal(current.byModel[0].promptTokens, 1);
  assert.equal(current.byWorkspace[0].requests, 1);
  assert.equal(current.daily.length, 1);
  const lifetime = (await getDetails(f.dbPath, 'all', f.outPath)).vscode;
  assert.equal(lifetime.totals.requests, 2);
  assert.deepEqual(lifetime.daily, current.daily);
});

test('hidden chat skips all four chat queries and preserves CLI usage', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({
    sessionId: 'one', requests: [{ result: { metadata: { promptTokens: 10 } } }],
  }));
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath, "INSERT INTO assistant_usage_events (session_id, total_nano_aiu) VALUES ('cli', 1000000000)"]);
  let reads = 0;
  const isCurrent = () => { reads++; return true; };
  const visible = await getDetails(f.dbPath, 'all', f.outPath, { isCurrent });
  const full = reads;
  reads = 0;
  const hidden = await getDetails(f.dbPath, 'all', f.outPath, { isCurrent, includeChat: false });
  assert.equal(visible.vscode.totals.promptTokens, 10);
  assert.equal(hidden.totals.credits, 1);
  assert.equal(reads, full - 4);
  assert.deepEqual(hidden.vscode, { totals: {}, byModel: [], byWorkspace: [], daily: [] });
});

test('concurrent rebuilds use independent staging files', async (t) => {
  const f = fixture(t);
  const builds = await Promise.all([f.rebuild(), f.rebuild(), f.rebuild()]);
  const rows = await runQuery(f.outPath, "SELECT value FROM meta WHERE key = 'stats'");
  assert.ok(builds.some((stats) => JSON.stringify(stats) === rows[0].value));
});

test('failed replacement leaves no temporary database', async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.outPath);
  const root = path.dirname(f.outPath);
  const before = fs.readdirSync(root);
  await assert.rejects(f.rebuild(), { code: /^(EISDIR|ENOTDIR|EPERM|EACCES)$/ });
  assert.deepEqual(fs.readdirSync(root), before);
});

test('early sqlite3 exit rejects the rebuild without losing the previous history', {
  skip: process.platform === 'win32',
}, async (t) => {
  const f = fixture(t);
  await f.rebuild();
  const previous = fs.readFileSync(f.outPath);
  const dir = path.dirname(f.outPath);
  fs.writeFileSync(path.join(dir, 'sqlite3'), '#!/bin/sh\necho "cannot open database" >&2\nexit 1\n', { mode: 0o755 });
  // Exceed the pipe buffer so sqlite3 closes stdin with a write still pending.
  fs.writeFileSync(path.join(f.chats, 'large.json'), JSON.stringify({
    sessionId: 'one', customTitle: 'x'.repeat(2 ** 21), requests: [{ result: { metadata: { promptTokens: 1 } } }],
  }));
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = dir;
    await assert.rejects(f.rebuild(), /cannot open database/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
  assert.ok(fs.readFileSync(f.outPath).equals(previous));
});

test('summary and detail include the same instant at local midnight across timestamp formats', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    WITH boundary AS (SELECT datetime('now', 'localtime', 'start of day', 'utc') AS start)
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu)
    SELECT 1, 'sample', start, 1000000000 FROM boundary
    UNION ALL SELECT 2, 'sample', strftime('%Y-%m-%dT%H:%M:%S', start, '+1 hour') || '+01:00', 2000000000 FROM boundary
    UNION ALL SELECT 3, 'sample', strftime('%Y-%m-%dT%H:%M:%S', start, '+59 minutes') || '+01:00', 4000000000 FROM boundary;
  ` });
  const summary = await require('../usage').getSummary(f.dbPath, f.outPath);
  const today = await getDetails(f.dbPath, 'today', f.outPath);
  assert.equal(today.totals.credits, 3);
  assert.equal(summary.dayCredits, today.totals.credits);
  assert.equal(summary.dayCalls, 2);
});

test('session and prompt ranges order mixed timestamps by instant and report UTC', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, turn_index, created_at, total_nano_aiu) VALUES
      (1, 'sample', 0, '2025-12-10T12:30:00.125+02:00', 1000000000),
      (2, 'sample', 0, '2025-12-10 11:15:00.250', 1000000000);
  ` });
  const first = '2025-12-10T10:30:00.125Z';
  const last = '2025-12-10T11:15:00.250Z';
  const details = await getDetails(f.dbPath, 'all', f.outPath);
  for (const range of [details.totals, details.topSessions[0], details.topPrompts[0]]) {
    assert.equal(range.firstAt, first);
    assert.equal(range.lastAt, last);
  }
  const summary = await require('../usage').getSummary(f.dbPath, f.outPath);
  assert.equal(summary.lastSession?.lastAt, last);
});

test('archived calls before the first prompt count only towards session spend', async (t) => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.outPath), 'session-state', 'sample');
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const events = [
    { type: 'session.usage_record', timestamp, data: { usage: { copilotUsage: { totalNanoAiu: 2000000000 } } } },
    { type: 'user.message', timestamp, data: { content: 'First request' } },
    { type: 'session.usage_record', timestamp, data: { usage: { copilotUsage: { totalNanoAiu: 1000000000 } } } },
  ];
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n'));
  await f.rebuild();
  f.createStore();
  const details = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(details.topSessions[0].credits, 3);
  assert.equal(details.topPrompts.length, 1);
  assert.equal(details.topPrompts[0].prompt, 'First request');
  assert.equal(details.topPrompts[0].credits, 1);
  assert.equal(details.topPrompts[0].calls, 1);
});

test('partial journal measurements retain the other token count from the same snapshot request', async (t) => {
  const f = fixture(t);
  const snapshot = { sessionId: 'one', requests: [
    { requestId: 'a', result: { metadata: { promptTokens: 10, outputTokens: 7 } } },
    { requestId: 'b', result: { metadata: { promptTokens: 20, outputTokens: 4 } } },
  ] };
  const journal = { sessionId: 'one', requests: [
    { requestId: 'a', result: { metadata: { promptTokens: 0 } } },
    { requestId: 'b', result: { metadata: { outputTokens: 8 } } },
  ] };
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), JSON.stringify({ kind: 0, v: journal }));
  assert.equal((await f.rebuild()).vscodeRequests, 2);
  const rows = await runQuery(f.outPath, 'SELECT request_id, prompt_tokens, output_tokens FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows, [
    { request_id: 'a', prompt_tokens: 0, output_tokens: 7 },
    { request_id: 'b', prompt_tokens: 20, output_tokens: 8 },
  ]);
});

test('a missing journal timestamp can use the matching snapshot without moving dated requests', async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const old = Date.UTC(2001, 0, 1);
  const requests = ['missing', 'dated', 'future'].map((requestId) => ({
    requestId, timestamp: now, result: { metadata: { promptTokens: 10 } },
  }));
  const snapshot = { sessionId: 'one', requests };
  const journal = { sessionId: 'one', requests: [
    { requestId: 'missing', result: { metadata: { promptTokens: 12 } } },
    { ...requests[1], timestamp: old },
    { ...requests[2], timestamp: now + 86400000 },
  ] };
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), JSON.stringify({ kind: 0, v: journal }));
  await f.rebuild();
  f.createStore();
  const recent = (await getDetails(f.dbPath, 'week', f.outPath)).vscode;
  assert.equal(recent.totals.requests, 1);
  assert.equal(recent.totals.promptTokens, 12);
  const all = (await getDetails(f.dbPath, 'all', f.outPath)).vscode;
  assert.equal(all.totals.requests, 3);
  assert.equal(all.daily.length, 2);
});

test('large journal splices retain every entry and later edits', async (t) => {
  const f = fixture(t);
  const file = path.join(f.chats, 'large.jsonl');
  const count = 200000;
  const ops = [
    { kind: 0, v: { requests: [{ requestId: 'keep' }, { requestId: 'replace' }] } },
    { kind: 2, k: ['requests'], i: 1, v: Array(count).fill(null) },
    { kind: 1, k: ['requests', count], v: { requestId: 'last' } },
  ];
  fs.writeFileSync(file, ops.map((op) => JSON.stringify(op)).join('\n'));
  const state = await require('../history').loadChatSession(file);
  assert.equal(state.requests.length, count + 1);
  assert.equal(state.requests[0].requestId, 'keep');
  assert.equal(state.requests[1], null);
  assert.equal(state.requests[count].requestId, 'last');
});

test('archived CLI effort distinguishes omitted values from explicit resets', async (t) => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.outPath), 'session-state', 'effort');
  fs.mkdirSync(dir, { recursive: true });
  const call = (fields = {}) => ({
    type: 'session.usage_record',
    data: { usage: { ...fields, copilotUsage: { totalNanoAiu: 1e9 } } },
  });
  const events = [
    { type: 'session.start', data: { reasoningEffort: 'max' } },
    call(), call({ reasoningEffort: null }), call({ reasoningEffort: ' high ' }),
    { type: 'session.model_change', data: {} },
    call(),
    { type: 'session.model_change', data: { reasoningEffort: null } },
    call(), call({ reasoningEffort: ['max'] }), call({ reasoningEffort: '  ' }),
  ];
  const timestamp = new Date().toISOString();
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map(e => JSON.stringify({ ...e, timestamp })).join('\n'));
  await f.rebuild();
  f.createStore();
  const { totals, byEffort } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(totals.credits, 7);
  assert.deepEqual(byEffort.map(r => [r.effort, r.credits]), [['(none)', 4], ['max', 2], ['high', 1]]);
});

test('malformed archived CLI charges cannot change spend or premium requests', async (t) => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.outPath), 'session-state', 'billing');
  fs.mkdirSync(dir, { recursive: true });
  const samples = [
    ['1500000000', '0.5'], [0, 0], ['3000000000bad', -1], [true, '10bad'],
    [[2000000000], true], [-1000000000, [4]], [0.5, 'unknown'], [null, 1],
  ];
  const events = samples.map(([totalNanoAiu, cost]) => JSON.stringify({
    type: 'session.usage_record', timestamp: new Date().toISOString(),
    data: { usage: { initiator: 'user', model: 'sample', cost, inputTokens: 10, copilotUsage: { totalNanoAiu } } },
  }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.join('\n'));
  await f.rebuild();
  f.createStore();
  const { totals, byModel } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(totals.calls, samples.length);
  assert.equal(totals.inputTokens, 10 * samples.length);
  assert.equal(totals.credits, 1.5);
  assert.equal(totals.premiumRequests, 1.5);
  assert.equal(totals.missingMultipliers, 5);
  assert.equal(byModel[0].multiplier, 0.5);
  assert.equal(byModel[0].missingMultipliers, 5);
});

test('invalid archived CLI measurements do not skew totals or discard recorded spend', async (t) => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.outPath), 'session-state', 'sample');
  fs.mkdirSync(dir, { recursive: true });
  const samples = [
    { inputTokens: '100', outputTokens: 10, duration: 200, timeToFirstTokenMs: '50.5', cacheReadTokens: 30 },
    { inputTokens: 'unknown', outputTokens: -5, duration: -100, timeToFirstTokenMs: false, cacheReadTokens: '2bad' },
  ];
  const events = samples.map((sample) => JSON.stringify({
    type: 'session.usage_record', timestamp: new Date().toISOString(),
    data: { usage: { ...sample, copilotUsage: { totalNanoAiu: 1000000000 } } },
  }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.join('\n'));
  await f.rebuild();
  f.createStore();
  const { totals, percentiles } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(totals.calls, 2);
  assert.equal(totals.credits, 2);
  assert.equal(totals.avgContext, 100);
  assert.equal(totals.outputTokens, 10);
  assert.equal(totals.cacheReadTokens, 30);
  assert.equal(totals.avgDurationMs, 200);
  assert.equal(totals.avgTtftMs, 50.5);
  assert.equal(percentiles.contextP95, 100);
  assert.equal(percentiles.durationP50, 200);
});

test('CLI reports fall back to day one for invalid billing days', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const root = path.dirname(f.dbPath);
  fs.renameSync(f.dbPath, path.join(root, 'session-store.db'));
  const config = path.join(root, 'hooks', 'token-alert');
  fs.mkdirSync(config, { recursive: true });
  for (const [raw, expected] of [['12.5', 1], ['29', 1], ['010', 10]]) {
    fs.writeFileSync(path.join(config, 'config.env'), 'TOKEN_ALERT_CYCLE_START_DAY=' + raw + '\n');
    const result = execFileSync(process.execPath, [path.join(__dirname, '../bin/cli.js'), 'report', '--json'], {
      env: { ...process.env, COPILOT_HOME: root }, encoding: 'utf8',
    });
    assert.equal(JSON.parse(result).budget.cycleStartDay, expected);
  }
});

test('CLI reports use hook budget precedence and reject malformed amounts', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const root = path.dirname(f.dbPath);
  fs.renameSync(f.dbPath, path.join(root, 'session-store.db'));
  const config = path.join(root, 'hooks', 'token-alert');
  fs.mkdirSync(config, { recursive: true });
  const report = () => JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, '../bin/cli.js'), 'report', '--json',
  ], {
    env: {
      PATH: process.env.PATH, COPILOT_HOME: root, TOKEN_ALERT_MONTHLY_BUDGET: '2400',
      TOKEN_ALERT_USD_PER_CREDIT: '0.03', TOKEN_ALERT_WORKDAYS: '20', TOKEN_ALERT_CYCLE_START_DAY: '8',
    },
    encoding: 'utf8',
  })).budget;
  assert.deepEqual(report(), { monthlyBudget: 2400, usdPerCredit: 0.03, workdays: 20, cycleStartDay: 8 });
  fs.writeFileSync(path.join(config, 'config.env'), [
    'TOKEN_ALERT_MONTHLY_BUDGET=1000', 'TOKEN_ALERT_USD_PER_CREDIT=0',
    'TOKEN_ALERT_USD_PER_CREDIT=0..5', 'TOKEN_ALERT_WORKDAYS=..', 'TOKEN_ALERT_CYCLE_START_DAY=12',
  ].join('\r\n'));
  assert.deepEqual(report(), { monthlyBudget: 1000, usdPerCredit: 0, workdays: 20, cycleStartDay: 12 });
});

test('CLI reports retain identical spend across all four time windows', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const root = path.dirname(f.dbPath);
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu)
    VALUES (1, 'sample', datetime('now'), 1999999999);
  `]);
  fs.renameSync(f.dbPath, path.join(root, 'session-store.db'));
  const result = execFileSync(process.execPath, [path.join(__dirname, '../bin/cli.js'), 'report'], {
    env: { ...process.env, COPILOT_HOME: root }, encoding: 'utf8',
  });
  assert.equal(result.split('1.999999999').length - 1, 4);
});

test('CLI reports retain fractional daily budgets and spend', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const root = path.dirname(f.dbPath);
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu)
    VALUES (1, 'sample', datetime('now'), 50000000);
  `]);
  fs.renameSync(f.dbPath, path.join(root, 'session-store.db'));
  const config = path.join(root, 'hooks', 'token-alert');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'config.env'), 'TOKEN_ALERT_MONTHLY_BUDGET=1\nTOKEN_ALERT_WORKDAYS=20\n');
  const result = execFileSync(process.execPath, [path.join(__dirname, '../bin/cli.js'), 'report'], {
    env: { ...process.env, COPILOT_HOME: root }, encoding: 'utf8',
  });
  assert.match(result, /Today .*0\.05 credits · 100% of the 0\.05-credit daily budget/);
});

test('invalid token breakdown rows cannot reduce spend or invent token types', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const valid = { tokenType: 'output', tokenCount: 6, costPerBatch: 2.5, batchSize: 3 };
  const rows = [
    valid,
    { ...valid, tokenCount: -2 },
    { ...valid, tokenCount: true },
    { ...valid, tokenCount: 1.5 },
    { ...valid, costPerBatch: -1 },
    { ...valid, batchSize: 0 },
    { ...valid, batchSize: '4bad' },
    { ...valid, costPerBatch: Number.MAX_VALUE },
    { ...valid, tokenCount: 1e17 },
  ];
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, total_nano_aiu, token_details_json) VALUES
      (1, 'sample', 5, '${JSON.stringify(rows)}'),
      (2, 'sample', 7, '${JSON.stringify({ unrelated: { ...valid, tokenType: 'input' } })}');
  ` });
  const details = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(details.totals.calls, 2);
  assert.equal(details.totals.credits, 12e-9);
  assert.deepEqual(details.byTokenType, [{ tokenType: 'output', tokens: 6, credits: 5e-9 }]);
});

test('cache hit measurements use matched calls while preserving independent token totals', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (input_tokens, cache_read_tokens)
    VALUES (100, 30), (50, 0), (20, NULL), (NULL, 300), (10, 11), (0, 0);
  ` });
  const { totals } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(totals.inputTokens, 180);
  assert.equal(totals.cacheReadTokens, 341);
  assert.equal(totals.cacheMeasuredInput, 150);
  assert.equal(totals.cacheMeasuredReads, 30);
});

test('partial chat journals retain snapshot metrics without replacing zero values', async (t) => {
  const f = fixture(t);
  const snapshot = { sessionId: 'one', requests: ['a', 'b', 'c'].map(requestId => ({
    requestId, result: { details: 'Sample • 0.25x', timings: { totalElapsed: 50 },
      metadata: { promptTokens: 10, resolvedModel: 'sample', toolCallRounds: [{}] } },
  })) };
  const journal = { sessionId: 'one', requests: [
    { requestId: 'a', result: { metadata: { outputTokens: 7 } } },
    { requestId: 'b', result: { details: 'Other • 0x', timings: { totalElapsed: 0 },
      metadata: { outputTokens: 4, resolvedModel: 'other', toolCallRounds: [] } } },
    { requestId: 'c', result: { metadata: { outputTokens: 2, resolvedModel: 'retry', toolCallRounds: [] } } },
  ] };
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), JSON.stringify({ kind: 0, v: journal }));
  assert.equal((await f.rebuild()).vscodeRequests, 3);
  f.createStore();
  const { totals } = (await getDetails(f.dbPath, 'all', f.outPath)).vscode;
  assert.equal(totals.premiumRequests, 0.25);
  assert.equal(totals.missingMultipliers, 1);
  assert.equal(totals.avgElapsedMs, 25);
  assert.equal(totals.toolRounds, 1);
  const rows = await runQuery(f.outPath, 'SELECT model, details, multiplier FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows, [
    { model: 'sample', details: 'Sample • 0.25x', multiplier: 0.25 },
    { model: 'other', details: 'Other • 0x', multiplier: 0 },
    { model: 'retry', details: null, multiplier: null },
  ]);
});

test('chat pricing accepts explicit multipliers without extracting digits from malformed suffixes', async (t) => {
  const f = fixture(t);
  const values = ['Sample • 0.25x', 'Sample · 0.5×', '0x', 'Sample • -3x', '1e2x', '0,5x',
    'Sample2x', '1.2.3x', '9'.repeat(320) + 'x', 'Sample • .5x'];
  const requests = values.map((details, i) => ({
    requestId: String(i), result: { details, metadata: { promptTokens: 1 } },
  }));
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({ sessionId: 'one', requests }));
  assert.equal((await f.rebuild()).vscodeRequests, values.length);
  const rows = await runQuery(f.outPath, 'SELECT multiplier FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows.map(row => row.multiplier), [0.25, 0.5, 0, null, null, null, null, null, null, 0.5]);
});

test('hourly cost pairs recorded charges with positive durations, including free calls', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (total_nano_aiu, duration_ms)
    VALUES (100000000000, 1800000), (0, 1800000), (NULL, 3600000),
           (300000000000, NULL), (200000000000, 0);
  ` });
  const { totals } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(totals.credits, 600);
  assert.equal(totals.totalDurationMs, 7200000);
  assert.equal(totals.timedCredits, 100);
  assert.equal(totals.pricedDurationMs, 3600000);
});

test('sparse journal edits count only recorded requests and surviving tool rounds', async (t) => {
  const f = fixture(t);
  const rounds = ['requests', 0, 'result', 'metadata', 'toolCallRounds'];
  const ops = [
    { kind: 0, v: { sessionId: 'one', requests: [
      { requestId: 'first', result: { metadata: { promptTokens: 1, toolCallRounds: [{}, {}] } } },
    ] } },
    { kind: 3, k: [...rounds, 0] },
    { kind: 1, k: [...rounds, 50000], v: {} },
    { kind: 1, k: ['requests', 100000], v: {
      requestId: 'later', result: { metadata: { promptTokens: 2, toolCallRounds: [{}] } },
    } },
    { kind: 3, k: ['requests', 100000, 'result', 'metadata', 'toolCallRounds', 0] },
  ];
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), ops.map(op => JSON.stringify(op)).join('\n'));
  await f.rebuild();
  const rows = await runQuery(f.outPath, 'SELECT request_id, tool_rounds FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows, [{ request_id: 'first', tool_rounds: 2 }, { request_id: 'later', tool_rounds: 0 }]);
});

test('chat tool rounds average only requests with a recorded list, including empty lists', async (t) => {
  const f = fixture(t);
  const requests = [undefined, [], [{}, {}, {}]].map((toolCallRounds, i) => ({
    requestId: String(i), result: { metadata: { promptTokens: 1, toolCallRounds } },
  }));
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({ sessionId: 'one', requests }));
  await f.rebuild();
  f.createStore();
  const totals = (await getDetails(f.dbPath, 'all', f.outPath)).vscode.totals;
  assert.equal(totals.requests, 3);
  assert.equal(totals.toolRounds, 3);
  assert.equal(totals.toolRoundSamples, 2);
});

test('unmeasured token totals stay distinct from measured zero in both stores', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({
    sessionId: 'one', requests: [{ requestId: 'a', result: { metadata: { outputTokens: 0 } } }],
  }));
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (session_id, input_tokens, output_tokens, cache_write_tokens)
    VALUES ('one', NULL, 0, 0);
  ` });
  const { totals, vscode } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(totals.inputTokens, null);
  assert.equal(totals.outputTokens, 0);
  assert.equal(totals.cacheWriteTokens, 0);
  assert.equal(totals.cacheReadTokens, null);
  assert.equal(totals.reasoningTokens, null);
  assert.equal(vscode.totals.promptTokens, null);
  assert.equal(vscode.totals.outputTokens, 0);
});

test('invalid journal edits cannot truncate measured chat requests or displace later edits', async (t) => {
  const f = fixture(t);
  const file = path.join(f.chats, 'one.jsonl');
  const ops = [
    { kind: 0, v: { sessionId: 'one', requests: [
      { requestId: 'first', result: { metadata: { promptTokens: 10 } } },
      { requestId: 'second', result: { metadata: { promptTokens: 20 } } },
    ] } },
    { kind: 0 },
    { kind: 1, k: ['requests'] },
    { kind: 2, k: ['requests'], i: 0, v: { invalid: true } },
    { kind: 2, k: ['requests'], i: '0', v: [{ requestId: 'extra', result: { metadata: { promptTokens: 50 } } }] },
    { kind: 1, k: ['requests', 1, 'result', 'metadata', 'outputTokens'], v: 5 },
  ];
  fs.writeFileSync(file, ops.map(op => JSON.stringify(op)).join('\n'));
  await f.rebuild();
  const rows = await runQuery(f.outPath, 'SELECT request_id, prompt_tokens, output_tokens FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows, [
    { request_id: 'first', prompt_tokens: 10, output_tokens: null },
    { request_id: 'second', prompt_tokens: 20, output_tokens: 5 },
  ]);
});

test('journal replay supports append, truncation and deletion without creating absent parents', async (t) => {
  const f = fixture(t);
  const file = path.join(f.chats, 'one.jsonl');
  const ops = [
    { kind: 0, v: { requests: [{ requestId: 'keep', draft: true }, { requestId: 'old' }] } },
    { kind: 2, k: ['requests'], i: 1 },
    { kind: 2, k: ['requests'], v: [{ requestId: 'new' }] },
    { kind: 3, k: ['requests', 0, 'draft'] },
    { kind: 3, k: ['absent', 'field'] },
    { kind: 1, k: ['requests', 1, 'result', 'metadata', 'outputTokens'], v: 0 },
  ];
  fs.writeFileSync(file, ops.map(op => JSON.stringify(op)).join('\n'));
  assert.deepEqual(await require('../history').loadChatSession(file), { requests: [
    { requestId: 'keep' }, { requestId: 'new', result: { metadata: { outputTokens: 0 } } },
  ] });
});

test('unattributed calls contribute spend without inventing a session or prompt', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, turn_index, created_at, total_nano_aiu) VALUES
      (1, 'known', 0, datetime('now', '-10 seconds'), 1000000000),
      (2, '  ', 0, datetime('now', '-5 seconds'), 2000000000),
      (3, NULL, 0, datetime('now'), 3000000000),
      (4, char(9, 10, 13, 32), 0, datetime('now'), 4000000000),
      (5, char(160, 8195), 0, datetime('now'), 5000000000);
  ` });
  const summary = await require('../usage').getSummary(f.dbPath, f.outPath);
  assert.equal(summary.hourCredits, 15);
  assert.equal(summary.lastSession?.id, 'known');
  const details = await getDetails(f.dbPath, 'all', f.outPath, { topN: 1 });
  assert.equal(details.totals.calls, 5);
  assert.equal(details.totals.credits, 15);
  assert.equal(details.totals.sessions, 1);
  assert.equal(details.byRepo[0].sessions, 1);
  assert.equal(details.topSessions[0].id, 'known');
  assert.equal(details.topPrompts[0].sid, 'known');
});

test('CLI budget progress matches hook percentages immediately below a threshold', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const root = path.dirname(f.dbPath);
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu)
    VALUES (1, 'sample', datetime('now'), 4999999999);
  `]);
  fs.renameSync(f.dbPath, path.join(root, 'session-store.db'));
  const result = execFileSync(process.execPath, [path.join(__dirname, '../bin/cli.js'), 'report'], {
    env: { ...process.env, COPILOT_HOME: root, TOKEN_ALERT_MONTHLY_BUDGET: '100', TOKEN_ALERT_WORKDAYS: '20' },
    encoding: 'utf8',
  });
  assert.match(result, /Today .*4\.999999999 credits · 99% of the 5-credit daily budget/);
  assert.match(result, /This month .*4%/);
});

test('content-filter totals count only affirmative flags in archived and live calls', async (t) => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.dbPath), 'session-state', 'archived');
  fs.mkdirSync(dir, { recursive: true });
  const events = [true, 1, 'true', '1', false, 0, 'false', '0', 2, -1, null, {}, 'unknown'].map(contentFilterTriggered => ({
    type: 'session.usage_record', timestamp: new Date().toISOString(),
    data: { usage: { contentFilterTriggered } },
  }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n'));
  await f.rebuild();
  f.createStore();
  const totals = async () => (await getDetails(f.dbPath, 'all', f.outPath)).totals;
  assert.equal((await totals()).contentFilterHits, 4);
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO assistant_usage_events (session_id, created_at, content_filter_triggered)
    VALUES ('live', datetime('now'), 1), ('live', datetime('now'), 0),
      ('live', datetime('now'), 7), ('live', datetime('now'), -1),
      ('live', datetime('now'), 'true'), ('live', datetime('now'), 'false');
  `]);
  const combined = await totals();
  assert.equal(combined.calls, events.length + 6);
  assert.equal(combined.contentFilterHits, 6);
});

test('blank or malformed chat IDs cannot merge independent sessions or requests', async (t) => {
  const f = fixture(t);
  const sessions = ['  ', '  ', {}, {}, 'valid'];
  const requests = ['\t', '\t', {}, 'bad\0id', 'stable', 'stable'].map(requestId => ({
    requestId, result: { metadata: { promptTokens: 7 } },
  }));
  sessions.forEach((sessionId, i) => {
    fs.writeFileSync(path.join(f.chats, i + '.json'), JSON.stringify({ sessionId, requests }));
  });
  const stats = await f.rebuild();
  assert.equal(stats.vscodeSessions, 5);
  assert.equal(stats.vscodeRequests, 25);
  f.createStore();
  const { totals } = (await getDetails(f.dbPath, 'all', f.outPath)).vscode;
  assert.equal(totals.sessions, 5);
  assert.equal(totals.promptTokens, 175);
  assert.deepEqual(await runQuery(f.outPath, 'SELECT COUNT(request_id) AS identified FROM vscode_requests'), [{ identified: 5 }]);
});

test('padded call categories agree across live and archived totals, groups and latest effort', async (t) => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.outPath), 'session-state', 'archived');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({
    type: 'session.usage_record', timestamp: new Date().toISOString(),
    data: { usage: { initiator: '\tuser\u00a0', cost: 0.5, finishReason: 'stop ', reasoningEffort: 'max' } },
  }));
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO assistant_usage_events
      (id, session_id, created_at, initiator, request_multiplier, reasoning_effort, finish_reason) VALUES
      (1, 'live', datetime('now'), 'user', 1, 'max', 'stop'),
      (2, 'live', datetime('now'), ' user ', NULL, 'max', 'stop'),
      (3, 'live', datetime('now'), 'compaction' || char(9), 10, char(8195) || 'max ', ' stop');
  `]);
  const d = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(d.totals.premiumRequests, 1.5);
  assert.equal(d.totals.missingMultipliers, 1);
  assert.equal(d.totals.compactions, 1);
  assert.equal(d.byModel[0].multiplier, 0.75);
  assert.equal(d.byModel[0].missingMultipliers, 1);
  assert.equal(d.byInitiator.find(r => r.initiator === 'user')?.calls, 3);
  assert.deepEqual(d.byEffort.map(r => [r.effort, r.calls]), [['max', 4]]);
  assert.deepEqual(d.byFinish.map(r => [r.finishReason, r.calls]), [['stop', 4]]);
  assert.equal(d.topSessions.find(r => r.id === 'live')?.effort, 'max');
  const summary = await require('../usage').getSummary(f.dbPath, f.outPath);
  assert.equal(summary.lastSession?.effort, 'max');
});

test('missing premium multipliers remain unknown without counting non-user calls', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify({
    requests: [{ result: { metadata: { promptTokens: 1 } } }],
  }));
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO assistant_usage_events (session_id, created_at, initiator, request_multiplier)
    VALUES ('live', datetime('now'), 'user', NULL), ('live', datetime('now'), 'agent', 2),
      ('live', datetime('now'), 'agent', NULL);
  `]);
  const { totals, vscode, byModel } = await getDetails(f.dbPath, 'all', f.outPath);
  for (const row of [byModel[0], vscode.byModel[0]]) {
    assert.equal(row.multiplier, null);
    assert.equal(row.missingMultipliers, 1);
  }
  for (const row of [totals, vscode.totals]) {
    assert.equal(row.premiumRequests, null);
    assert.equal(row.missingMultipliers, 1);
  }
});

test('journal times govern dated reports even when only the snapshot has tokens', async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const requests = ['old', 'future'].map(requestId => ({
    requestId, timestamp: now, result: { metadata: { promptTokens: 10 } },
  }));
  const journal = { sessionId: 'original', requests: [
    { requestId: 'old', timestamp: Date.UTC(2001, 0, 1) },
    { requestId: 'future', timestamp: now + 86400000 },
    { requestId: 'unmeasured', timestamp: now },
  ] };
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), JSON.stringify({ kind: 0, v: journal }));
  for (const sessionId of ['original', 'other']) {
    fs.writeFileSync(path.join(f.chats, sessionId + '.json'), JSON.stringify({ sessionId, requests }));
  }
  const stats = await f.rebuild();
  assert.equal(stats.vscodeRequests, 4);
  f.createStore();
  const recent = (await getDetails(f.dbPath, 'week', f.outPath)).vscode;
  assert.equal(recent.totals.requests, 2);
  assert.equal(recent.totals.promptTokens, 20);
  const all = (await getDetails(f.dbPath, 'all', f.outPath)).vscode;
  assert.equal(all.totals.promptTokens, 40);
  assert.equal(all.daily.length, 2);
});

test('session and prompt averages only include calls attributed to their denominators', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO turns (session_id, turn_index, user_message, timestamp)
    VALUES ('known', 0, 'old', '2001-01-01'), ('known', 1, 'active', datetime('now')),
           ('known', 2, 'pending', datetime('now'));
    INSERT INTO assistant_usage_events (session_id, turn_index, created_at, total_nano_aiu)
    VALUES ('known', 0, datetime('now'), 1000000000), ('known', 1, datetime('now'), 2000000000),
           ('known', 1, datetime('now'), 3000000000), ('known', NULL, datetime('now'), 4000000000),
           (NULL, 1, datetime('now'), 5000000000), (' ', 1, datetime('now'), 6000000000);
  `]);
  const { totals } = await getDetails(f.dbPath, 'week', f.outPath);
  assert.equal(totals.credits, 21);
  assert.equal(totals.sessions, 1);
  assert.equal(totals.sessionCredits, 10);
  assert.equal(totals.prompts, 2);
  assert.equal(totals.matchedPrompts, 1);
  assert.equal(totals.promptCalls, 2);
  assert.equal(totals.promptCredits, 5);
});

test('streamed CLI sessions keep turns around usage and omit sessions without calls', async (t) => {
  const f = fixture(t);
  const root = path.dirname(f.dbPath);
  const before = { type: 'user.message', data: { content: 'Before' } };
  const after = { type: 'user.message', data: { content: 'After' } };
  const call = { type: 'session.usage_record', data: { usage: { model: { toString: null }, inputTokens: 10 } } };
  for (const [id, events] of Object.entries({ empty: [before], active: [before, call, after, call] })) {
    const dir = path.join(root, 'session-state', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n{');
  }
  const stats = await f.rebuild();
  assert.equal(stats.cliSessions, 1);
  assert.equal(stats.cliCalls, 2);
  assert.deepEqual(await runQuery(f.outPath, 'SELECT user_message FROM extra_turns ORDER BY turn_index'),
    [{ user_message: 'Before' }, { user_message: 'After' }]);
  assert.deepEqual(await runQuery(f.outPath, 'SELECT turn_index, input_tokens, model FROM extra_usage ORDER BY turn_index'),
    [0, 1].map(turn_index => ({ turn_index, input_tokens: 10, model: null })));
});

test('history writes a large import incrementally and preserves every Unicode title', async (t) => {
  const f = fixture(t);
  const title = "Diver's log 🌊".repeat(32);
  const requests = Array.from({ length: 600 }, (_, i) => ({
    requestId: String(i), result: { metadata: { promptTokens: 1 } },
  }));
  fs.writeFileSync(path.join(f.chats, 'many.json'), JSON.stringify({ sessionId: 'one', customTitle: title, requests }));

  const longTitle = '🌊'.repeat(20000);
  fs.writeFileSync(path.join(f.chats, 'long.json'), JSON.stringify({
    sessionId: 'two', customTitle: longTitle, requests: requests.slice(0, 1),
  }));

  const root = path.dirname(f.dbPath);
  for (const id of ['one', 'two', 'three']) {
    const dir = path.join(root, 'session-state', id);
    fs.mkdirSync(dir, { recursive: true });
    const usage = JSON.stringify({ type: 'session.usage_record', data: { usage: { model: longTitle } } });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), (usage + '\n').repeat(6));
  }
  let opened = 0;
  let ended = 0;
  let endedAtFirstUsage = -1;
  let openedAtFirstUsage = 0;
  // Observe input chunks on their way to the real SQLite child process.
  let largest = 0;
  const sandbox = {
    Buffer, module: { exports: /** @type {typeof import('../history')} */ ({}) },
    require(/** @type {string} */ name) {
      if (name === './usage') return require('../usage');
      if (name === 'fs') return {
        ...fs,
        createReadStream(/** @type {string} */ file, /** @type {object} */ options) {
          opened++;
          const stream = fs.createReadStream(file, options);
          stream.once('end', () => { ended++; });
          return stream;
        },
      };
      if (name !== 'child_process') return require(name);
      return {
        spawn(/** @type {string} */ command, /** @type {string[]} */ args) {
          const child = require('node:child_process').spawn(command, args);
          const input = new (require('node:stream').PassThrough)({ highWaterMark: 1024 });
          input.on('data', chunk => {
            largest = Math.max(largest, chunk.length);
            if (!openedAtFirstUsage && chunk.includes('INSERT INTO extra_usage')) {
              openedAtFirstUsage = opened;
              endedAtFirstUsage = ended;
            }
          });
          input.pipe(child.stdin);
          return { stdin: input, stderr: child.stderr, on: child.on.bind(child) };
        },
      };
    },
  };
  require('node:vm').runInNewContext(fs.readFileSync(require.resolve('../history'), 'utf8'), sandbox);
  const stats = await sandbox.module.exports.buildHistory({ dbPath: f.dbPath, copilotDir: root, outPath: f.outPath, vscodeUserDir: root });
  const result = await runQuery(f.outPath, 'SELECT title, COUNT(*) AS n FROM vscode_requests GROUP BY title ORDER BY n DESC');
  assert.deepEqual(result, [{ title, n: requests.length }, { title: longTitle, n: 1 }]);
  assert.equal(stats.cliSessions, 3);
  assert.equal(stats.cliCalls, 18);
  assert.equal(endedAtFirstUsage, 0, 'write usage before reaching the end of the first session');
  assert.equal(openedAtFirstUsage, 1, 'write the first CLI session before reading the rest');
  assert.deepEqual(await runQuery(f.outPath, 'SELECT DISTINCT model FROM extra_usage'), [{ model: longTitle }]);
  assert.ok(largest <= 65536, 'largest write: ' + largest);
});

test('unpriced calls keep activity counts without lowering cost averages', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO turns (session_id, turn_index, user_message) VALUES ('known', 1, 'sample');
    INSERT INTO assistant_usage_events (session_id, turn_index, total_nano_aiu)
    VALUES ('known', 1, 2000000000), ('known', 1, NULL), ('other', 2, 0), (NULL, 0, NULL);
  ` });
  const { totals } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(totals.calls, 4);
  assert.equal(totals.credits, 2);
  assert.equal(totals.pricedCalls, 2);
  assert.equal(totals.sessions, 2);
  assert.equal(totals.sessionCredits, null);
  assert.equal(totals.promptCalls, 2);
  assert.equal(totals.promptCredits, null);
  execFileSync('sqlite3', [f.dbPath, 'UPDATE assistant_usage_events SET total_nano_aiu = 0 WHERE session_id IS NOT NULL AND total_nano_aiu IS NULL']);
  const priced = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(priced.totals.sessionCredits, 2);
  assert.equal(priced.totals.promptCredits, 2);
});

test('CLI reports distinguish unpriced, free, partial and empty time windows', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const root = path.dirname(f.dbPath);
  const db = path.join(root, 'session-store.db');
  fs.renameSync(f.dbPath, db);
  const report = () => execFileSync(process.execPath, [path.join(__dirname, '../bin/cli.js'), 'report'], {
    env: { ...process.env, COPILOT_HOME: root }, encoding: 'utf8',
  });
  const reportJson = () => JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '../bin/cli.js'), 'report', '--json'], {
    env: { ...process.env, COPILOT_HOME: root }, encoding: 'utf8',
  }));
  assert.match(report(), /Last hour\s+\$0\.00\s+0 credits/);
  assert.equal(typeof reportJson().status.forecastCredits, 'number');
  execFileSync('sqlite3', [db, `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu)
    VALUES (1, 'sample', datetime('now'), NULL);
  `]);
  const missing = report();
  for (const label of ['Last hour', 'Today', 'Last 7 days', 'This month', 'Forecast']) {
    assert.match(missing.split('\n').find(line => line.startsWith(label)) ?? '', /—\s+No recorded prices/);
  }
  const unpriced = reportJson();
  assert.equal(unpriced.summary.pricing?.month, 'unknown');
  assert.equal(unpriced.status.forecastCredits, null);
  execFileSync('sqlite3', [db, `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu)
    VALUES (2, 'sample', datetime('now'), 0);
  `]);
  const partialText = report();
  assert.match(partialText, /Last hour\s+\$0\.00\s+0 credits \(partial\)/);
  assert.match(partialText, /Today\s+.*· at least 0% of the .*daily budget \(partial\)/);
  assert.match(partialText, /This month\s+.*· at least 0% \(partial\)/);
  const partial = reportJson();
  assert.equal(partial.summary.pricing?.month, 'partial');
  assert.equal(partial.status.forecastCredits, null);
  execFileSync('sqlite3', [db, 'UPDATE assistant_usage_events SET total_nano_aiu = 0']);
  const completeText = report();
  assert.doesNotMatch(completeText, /partial|No recorded prices/);
  assert.doesNotMatch(completeText, /at least/);
  const complete = reportJson();
  assert.equal(complete.summary.pricing?.month, 'complete');
  assert.equal(typeof complete.status.forecastCredits, 'number');
  execFileSync('sqlite3', [db, `
    UPDATE assistant_usage_events SET created_at = datetime('now', '-2 hours'), total_nano_aiu = NULL WHERE id = 1;
  `]);
  const { pricing } = await require('../usage').getSummary(db);
  assert.equal(pricing?.hour, 'complete');
  assert.equal(pricing?.week, 'partial');
});

test('session totals flag missing prices while counting measured zero as priced', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const root = path.dirname(f.dbPath);
  const db = path.join(root, 'session-store.db');
  fs.renameSync(f.dbPath, db);
  execFileSync('sqlite3', [db, `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu) VALUES
      (1, 'sample', datetime('now'), 1000000000),
      (2, 'sample', datetime('now'), 0),
      (3, 'sample', datetime('now'), NULL),
      (4, 'sample', datetime('now', '+1 day'), 1000000000);
  `]);
  const report = execFileSync(process.execPath, [path.join(__dirname, '../bin/cli.js'), 'report'], {
    env: { ...process.env, COPILOT_HOME: root }, encoding: 'utf8',
  });
  assert.match(report, /Last session\s+\$0\.01\s+3 calls · partial cost \(2 of 3 calls priced\)/);
  const { topSessions } = await getDetails(db, 'week', f.outPath);
  assert.equal(topSessions[0].pricedCalls, 2);
  assert.equal(topSessions[0].credits, 1);
});

test('CLI reports an unpriced last session separately from a free one', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const root = path.dirname(f.dbPath);
  const db = path.join(root, 'session-store.db');
  fs.renameSync(f.dbPath, db);
  execFileSync('sqlite3', [db, `
    INSERT INTO assistant_usage_events (id, session_id, created_at, total_nano_aiu)
    VALUES (1, 'sample', datetime('now'), NULL);
  `]);
  const report = () => execFileSync(process.execPath, [path.join(__dirname, '../bin/cli.js'), 'report'], {
    env: { ...process.env, COPILOT_HOME: root }, encoding: 'utf8',
  });
  assert.match(report(), /Last session\s+—\s+1 call ·/);
  execFileSync('sqlite3', [db, 'UPDATE assistant_usage_events SET total_nano_aiu = 0']);
  assert.match(report(), /Last session\s+\$0\.00\s+1 call ·/);
});

test('a source error after streaming CLI usage preserves the previous history', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  const previous = fs.readFileSync(f.outPath);
  const root = path.dirname(f.outPath);
  const dir = path.join(root, 'session-state', 'one');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ type: 'session.usage_record' }));
  fs.writeFileSync(path.join(root, 'workspaceStorage'), 'not a directory');
  const before = fs.readdirSync(root);
  await assert.rejects(f.rebuild(), { code: 'ENOTDIR' });
  assert.deepEqual(fs.readFileSync(f.outPath), previous);
  assert.deepEqual(fs.readdirSync(root), before);
});

test('model labels are trimmed before matching chat measurements and grouping CLI spend', async (t) => {
  const f = fixture(t);
  const snapshot = { sessionId: 'one', requests: ['a', 'b'].map(requestId => ({
    requestId, result: { details: '2x', metadata: { promptTokens: 10, resolvedModel: 'sample' } },
  })) };
  const journal = { sessionId: 'one', requests: [
    { requestId: 'a', result: { metadata: { resolvedModel: '\tsample\u00a0', outputTokens: 1 } } },
    { requestId: 'b', modelId: ' sample ', result: { metadata: { resolvedModel: '  ', outputTokens: 2 } } },
    { requestId: 'c', result: { metadata: { resolvedModel: '\u2003', outputTokens: 3 } } },
  ] };
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), JSON.stringify({ kind: 0, v: journal }));
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO assistant_usage_events (id, session_id, created_at, model, total_nano_aiu) VALUES
      (1, 'sample', datetime('now'), 'sample', 1000000000),
      (2, 'sample', datetime('now'), NULL, 0),
      (3, 'sample', datetime('now'), char(9), 0),
      (4, 'sample', datetime('now'), ' sample' || char(160), 1000000000);
  `]);
  const { byModel, vscode } = await getDetails(f.dbPath, 'all', f.outPath);
  assert.equal(vscode.totals.promptTokens, 20);
  assert.equal(vscode.totals.premiumRequests, 4);
  assert.deepEqual(vscode.byModel.map(r => [r.model, r.requests]), [['sample', 2], ['(unknown)', 1]]);
  assert.deepEqual(byModel.map(r => [r.model, r.calls, r.credits]), [['sample', 2, 2], ['(unknown)', 2, 0]]);
  const summary = await require('../usage').getSummary(f.dbPath, f.outPath);
  assert.equal(summary.lastSession?.model, 'sample');
});

test('a retry on a different model cannot move measured chat usage into another period', async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const old = Date.UTC(2001, 0, 1);
  const snapshot = { sessionId: 'one', requests: [
    { requestId: 'retry', timestamp: now, result: { metadata: { resolvedModel: 'first', promptTokens: 10 } } },
    { requestId: 'snapshot', timestamp: old, result: { metadata: { resolvedModel: 'first', promptTokens: 20 } } },
    { requestId: 'same', timestamp: now, result: { metadata: { resolvedModel: 'first', promptTokens: 30 } } },
  ] };
  const journal = { sessionId: 'one', requests: [
    { requestId: 'retry', result: { metadata: { resolvedModel: 'second', promptTokens: 12 } } },
    { requestId: 'snapshot', modelId: 'second', timestamp: now },
    { requestId: 'measured', modelId: 'first', result: { metadata: { promptTokens: 7 } } },
    { requestId: 'measured', modelId: 'second', timestamp: now },
    { requestId: 'same', result: { metadata: { resolvedModel: 'first', promptTokens: 32 } } },
  ] };
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), JSON.stringify({ kind: 0, v: journal }));
  await f.rebuild();
  f.createStore();
  const recent = (await getDetails(f.dbPath, 'week', f.outPath)).vscode;
  assert.equal(recent.totals.promptTokens, 32);
  const all = (await getDetails(f.dbPath, 'all', f.outPath)).vscode;
  assert.equal(all.totals.promptTokens, 71);
  assert.equal(all.daily.length, 2);
});

test('a chat retry cannot inherit token counts measured on another model', async (t) => {
  const f = fixture(t);
  const snapshot = { sessionId: 'one', requests: ['a', 'b', 'c', 'd'].map(requestId => ({
    requestId, result: { metadata: { promptTokens: 100, outputTokens: 200,
      resolvedModel: requestId === 'd' ? undefined : 'original' } },
  })) };
  const journal = { sessionId: 'one', requests: [
    { requestId: 'a', result: { metadata: { resolvedModel: 'retry', outputTokens: 0 } } },
    { requestId: 'b', result: { metadata: { resolvedModel: 'retry', promptTokens: 5 } } },
    { requestId: 'c', result: { metadata: { resolvedModel: 'original', outputTokens: 3 } } },
    { requestId: 'd', result: { metadata: { resolvedModel: 'known', outputTokens: 4 } } },
  ] };
  fs.writeFileSync(path.join(f.chats, 'one.json'), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(f.chats, 'one.jsonl'), JSON.stringify({ kind: 0, v: journal }));
  assert.equal((await f.rebuild()).vscodeRequests, 4);
  const rows = await runQuery(f.outPath, 'SELECT model, prompt_tokens, output_tokens FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows, [
    { model: 'retry', prompt_tokens: null, output_tokens: 0 },
    { model: 'retry', prompt_tokens: 5, output_tokens: null },
    { model: 'original', prompt_tokens: 100, output_tokens: 3 },
    { model: 'known', prompt_tokens: 100, output_tokens: 4 },
  ]);
});

test('journal array edits preserve measured requests and allow ordinary object fields', async (t) => {
  const f = fixture(t);
  const file = path.join(f.chats, 'one.jsonl');
  const ops = [
    { kind: 0, v: { sessionId: 'one', requests: [
      { requestId: 'first', result: { metadata: { promptTokens: 10 } } },
    ] } },
    { kind: 1, k: ['requests', 'length'], v: 0 },
    { kind: 1, k: ['requests', '0', 'result', 'metadata', 'length'], v: 7 },
    { kind: 1, k: ['requests', 1], v: { requestId: 'second', result: { metadata: { outputTokens: 4 } } } },
    { kind: 2, k: ['requests', 'length'], v: [] },
    { kind: 2, k: ['requests'], v: [{ requestId: 'third', result: { metadata: { outputTokens: 0 } } }] },
  ];
  fs.writeFileSync(file, ops.map(op => JSON.stringify(op)).join('\n'));
  const state = await require('../history').loadChatSession(file);
  assert.equal(state.requests.length, 3);
  assert.equal(state.requests[0].result.metadata.length, 7);
  assert.equal((await f.rebuild()).vscodeRequests, 3);
});

test('token breakdown groups padded categories and skips empty labels', async (t) => {
  const f = fixture(t);
  await f.rebuild();
  f.createStore();
  const parts = ['cache_write', '\tcache_write\u00a0', '\n\t', '\u2003'].map(tokenType => ({
    tokenType, tokenCount: 2, costPerBatch: 3, batchSize: 2,
  }));
  execFileSync('sqlite3', [f.dbPath], { input: `
    INSERT INTO assistant_usage_events (id, session_id, total_nano_aiu, token_details_json)
    VALUES (1, 'sample', 12, '${JSON.stringify(parts)}');
  ` });
  const details = await getDetails(f.dbPath, 'all', f.outPath);
  assert.deepEqual(details.byTokenType, [{ tokenType: 'cache_write', tokens: 4, credits: 6e-9 }]);
  assert.equal(details.totals.credits, 12e-9);
});

test('blank turns retain spend without skewing prompt averages or hiding the first prompt', async (t) => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.outPath), 'session-state', 'archive');
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const events = ['\t\n\u2003', ' '.repeat(410) + 'First request'].flatMap((content, i) => [
    { type: 'user.message', timestamp, data: { content } },
    { type: 'session.usage_record', timestamp, data: { usage: { copilotUsage: { totalNanoAiu: (i + 1) * 1e9 } } } },
  ]);
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n'));
  await f.rebuild();
  f.createStore();
  execFileSync('sqlite3', [f.dbPath, `
    INSERT INTO turns VALUES ('live', 0, char(9, 160, 10), datetime('now')), ('live', 1, 'Real', datetime('now'));
    INSERT INTO assistant_usage_events (session_id, turn_index, created_at, total_nano_aiu)
    VALUES ('live', 0, datetime('now'), 3000000000), ('live', 1, datetime('now'), 4000000000);
  `]);
  const { totals, topSessions, topPrompts } = await getDetails(f.dbPath, 'week', f.outPath);
  assert.equal(totals.credits, 10);
  assert.equal(totals.prompts, 2);
  assert.equal(totals.matchedPrompts, 2);
  assert.equal(totals.promptCalls, 2);
  assert.equal(totals.promptCredits, 6);
  assert.deepEqual(topSessions.map(row => row.prompts), [1, 1]);
  assert.equal(topSessions.find(row => row.id === 'archive')?.summary, 'First request');
  assert.deepEqual(topPrompts.map(row => row.prompt), ['Real', null, 'First request', null]);
});

test('subcommand help does not require a store or modify the Copilot home', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-help-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cli = path.join(__dirname, '../bin/cli.js');
  const env = { ...process.env, COPILOT_HOME: home };
  const usage = execFileSync(process.execPath, [cli, '--help'], { env, encoding: 'utf8' });
  assert.match(usage, /Usage:/);
  for (const args of [['report', '--json', '--help'], ['report', '-h'], ['install-hook', '--help'], ['uninstall-hook', '-h']]) {
    const output = execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
    assert.equal(output, usage);
    assert.deepEqual(fs.readdirSync(home), []);
  }
});
