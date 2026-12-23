'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildHistory, buildHistoryInline, loadChatSession } = require('../history');
const { getDetails } = require('../usage');
const { tempDir, query, createStore, writeSessionEvents, usageRecord, ROOT } = require('./helpers');

const usage = { type: 'session.usage_record', timestamp: '2026-12-01T10:00:00.000Z', data: { usage: { model: 'm', copilotUsage: { totalNanoAiu: 5e9 } } } };

/** @param {string} dir */
const opts = (dir) => ({ dbPath: path.join(dir, 'missing.db'), copilotDir: dir, outPath: path.join(dir, 'out', 'history.db'), vscodeUserDir: path.join(dir, 'vscode') });

test('SEC-1: no module of the data layer starts a process', () => {
  for (const f of ['usage.js', 'history.js', 'db.js', 'worker.js', 'paths.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /child_process|['"](\/usr\/bin\/)?sqlite3['"]/, f);
  }
});

test('SEC-1: text that once ran sqlite3 dot-commands is stored as data', async () => {
  const dir = tempDir();
  const marker = path.join(dir, 'PWNED');
  const evil = `;\n.shell touch ${marker}\n-- ${'p'.repeat(40)}\u0000`;
  writeSessionEvents(dir, 'sess-a', [
    { type: 'user.message', timestamp: '2026-12-01T09:59:00.000Z', data: { content: evil } },
    usage,
  ]);
  writeSessionEvents(dir, 'sess-b', [
    { type: 'user.message', timestamp: '2026-12-01T09:59:00.000Z', data: { content: 'ends in NUL\u0000' } },
    { type: 'user.message', timestamp: '2026-12-01T09:59:30.000Z', data: { content: `;\n.shell touch ${marker}` } },
    usage,
  ]);
  const o = opts(dir);
  const stats = await buildHistory(o);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(stats.cliSessions, 2);
  const stored = query(o.outPath, "SELECT user_message FROM extra_turns WHERE session_id = 'sess-a'");
  assert.equal(stored[0].user_message, evil.replace('\u0000', ''));
  assert.equal(query(o.outPath, "SELECT COUNT(*) AS n FROM extra_turns WHERE session_id = 'sess-b'")[0].n, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(o.outPath)), ['history.db'], 'no temp file left');
});

test('quotes, newlines, NUL and unicode survive the import', async () => {
  const dir = tempDir();
  const text = "it's \"quoted\"\nline two\r\n\ttab — ünïcødé 🚀 '); DROP TABLE x; --";
  writeSessionEvents(dir, 'sess-q', [{ type: 'user.message', timestamp: '2026-12-01T09:59:00.000Z', data: { content: `${text}\u0000\u0007` } }, usage]);
  const o = opts(dir);
  await buildHistory(o);
  const rows = query(o.outPath, 'SELECT user_message, (SELECT summary FROM extra_sessions) AS summary FROM extra_turns');
  assert.equal(rows[0].user_message, text, 'control characters other than tab and newlines are dropped');
  assert.equal(rows[0].summary, `${text}\u0000\u0007`.slice(0, 100).replace(/[\u0000\u0007]/g, ''));
  assert.deepEqual(query(o.outPath, "SELECT name FROM sqlite_master WHERE name = 'x'"), [], 'no statement was injected');
});

test('SEC-12: chat-session replay cannot pollute Object.prototype', async () => {
  const dir = tempDir();
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ kind: 0, v: { requests: [] } }),
    JSON.stringify({ kind: 1, k: ['__proto__', 'polluted'], v: 'yes' }),
    JSON.stringify({ kind: 1, k: ['constructor', 'prototype', 'polluted2'], v: 'yes' }),
    JSON.stringify({ kind: 1, k: ['customTitle'], v: 'ok' }),
  ].join('\n'));
  const state = await loadChatSession(file);
  // @ts-ignore
  assert.equal(({}).polluted, undefined);
  // @ts-ignore
  assert.equal(({}).polluted2, undefined);
  assert.equal(state.customTitle, 'ok');
});

test('QA-7: one bad record does not abort the rebuild', async () => {
  const dir = tempDir();
  writeSessionEvents(dir, 'sess-good', [usage]);
  fs.mkdirSync(path.join(dir, 'session-state', 'sess-dir', 'events.jsonl'), { recursive: true });
  const ws = path.join(dir, 'vscode', 'workspaceStorage', 'h1', 'chatSessions');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'badts.json'), JSON.stringify({ sessionId: 'v2', requests: [{ requestId: 'r1', timestamp: 'not-a-date', result: { metadata: { promptTokens: 1 } } }] }));
  fs.writeFileSync(path.join(ws, 'nul.json'), JSON.stringify({ sessionId: 'v3', requests: [{ requestId: 'r\u0000nul', timestamp: 1766400000000, result: { metadata: { promptTokens: 7 } } }] }));
  fs.writeFileSync(path.join(ws, 'broken.json'), '{ not json');
  const o = opts(dir);
  const stats = await buildHistory(o);
  assert.equal(stats.cliSessions, 1);
  assert.equal(stats.vscodeRequests, 2);
  assert.equal(stats.skipped, 1, 'the unparsable chat file');
  const rows = query(o.outPath, 'SELECT request_id, created_at FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows, [{ request_id: 'r1', created_at: null }, { request_id: 'rnul', created_at: '2025-12-22T10:40:00.000Z' }]);
});

test('session folders whose names differ only by a control character do not fail the rebuild', { skip: process.platform === 'win32' ? 'Windows file names cannot hold control characters' : false }, async () => {
  const dir = tempDir();
  writeSessionEvents(dir, 'sess-twin', [usage]);
  writeSessionEvents(dir, 'sess-twin\u0001', [usage]);
  writeSessionEvents(dir, 'sess-\u0007twin', [usage]);
  const o = opts(dir);
  const stats = await buildHistory(o);
  assert.equal(stats.cliSessions, 1);
  assert.equal(stats.skipped, 2, 'the two folders with control characters');
  assert.deepEqual(query(o.outPath, 'SELECT id FROM extra_sessions'), [{ id: 'sess-twin' }]);
});

test('QA-7: odd field types and broken lines in events.jsonl are imported or skipped, never fatal', async () => {
  const dir = tempDir();
  writeSessionEvents(dir, 'sess-odd', [
    '{"type":"user.message","data":{"content":"partial li',
    { type: 'user.message', timestamp: 12345678901234567890, data: { content: { not: 'a string' } } },
    usageRecord(2, { model: { nested: true }, inputTokens: 'many', cost: Infinity, finishReason: ['stop'] }, 'garbage'),
    usageRecord(1.25),
    'null',
    '42',
  ]);
  const o = opts(dir);
  const stats = await buildHistory(o);
  assert.equal(stats.cliSessions, 1);
  assert.equal(stats.cliCalls, 2);
  const rows = query(o.outPath, 'SELECT model, input_tokens, request_multiplier, created_at, total_nano_aiu FROM extra_usage ORDER BY total_nano_aiu');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].model, '{"nested":true}');
  assert.equal(rows[1].request_multiplier, null);
  assert.equal(rows[1].created_at, null);
});

test('workspace URIs from workspace.json become local paths', async () => {
  const dir = tempDir();
  const ws = path.join(dir, 'vscode', 'workspaceStorage', 'h1');
  fs.mkdirSync(path.join(ws, 'chatSessions'), { recursive: true });
  const folder = process.platform === 'win32' ? 'file:///c%3A/src/my%20app' : 'file:///Users/me/my%20app';
  fs.writeFileSync(path.join(ws, 'workspace.json'), JSON.stringify({ folder }));
  fs.writeFileSync(path.join(ws, 'chatSessions', 's.json'), JSON.stringify({ sessionId: 'v1', requests: [{ requestId: 'r1', timestamp: 1766400000000, result: { metadata: { promptTokens: 3, outputTokens: 4 } } }] }));
  const o = opts(dir);
  await buildHistory(o);
  const expected = process.platform === 'win32' ? 'c:\\src\\my app' : '/Users/me/my app';
  assert.deepEqual(query(o.outPath, 'SELECT workspace FROM vscode_requests'), [{ workspace: expected }]);
});

test('a rebuild replaces the previous history database', async () => {
  const dir = tempDir();
  writeSessionEvents(dir, 's1', [usageRecord(1)]);
  const o = opts(dir);
  await buildHistory(o);
  writeSessionEvents(dir, 's2', [usageRecord(2)]);
  const stats = await buildHistoryInline(o);
  assert.equal(stats.cliSessions, 2);
  assert.equal(query(o.outPath, 'SELECT COUNT(*) AS n FROM extra_usage')[0].n, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(o.outPath)), ['history.db']);
});

test('sessions already in the store are not imported again', async () => {
  const dir = tempDir();
  const dbPath = createStore(dir, { events: [{ session_id: 'in-store', credits: 1 }] });
  writeSessionEvents(dir, 'in-store', [usageRecord(1)]);
  writeSessionEvents(dir, 'only-jsonl', [usageRecord(3)]);
  const o = { ...opts(dir), dbPath };
  const stats = await buildHistory(o);
  assert.equal(stats.cliSessions, 1);
  const d = await getDetails(dbPath, 'all', o.outPath);
  assert.equal(d.totals.credits, 4);
});

// ---------------------------------------------------------------------------------------------
// Cost of VS Code Chat requests, sub-agent turns, compactions and repeated events.

const T = '2026-12-01T10:00:00.000Z';

/**
 * Writes one VS Code Chat session file.
 * @param {string} dir
 * @param {Array<Record<string, any>>} requests
 */
function writeChat(dir, requests) {
  const ws = path.join(dir, 'vscode', 'workspaceStorage', 'h1', 'chatSessions');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 's.json'), JSON.stringify({ sessionId: 'v1', requests }));
}

/**
 * @param {number} credits
 * @param {Record<string, any>} [data]
 * @param {Record<string, any>} [used] Extra fields of compactionTokensUsed.
 */
const compaction = (credits, data = {}, used = {}) => ({
  type: 'session.compaction_complete', timestamp: T,
  data: { success: true, compactionTokensUsed: { model: 'm', inputTokens: 700, outputTokens: 70, duration: 9, copilotUsage: { totalNanoAiu: credits * 1e9 }, ...used }, ...data },
});

/**
 * Imports one session's events and returns its usage rows.
 * @param {Array<object|string>} events
 * @returns {Promise<{ o: ReturnType<typeof opts>, stats: import('../history').HistoryStats, rows: Array<Record<string, any>> }>}
 */
async function importEvents(events) {
  const dir = tempDir();
  writeSessionEvents(dir, 's', events);
  const o = opts(dir);
  const stats = await buildHistory(o);
  return { o, stats, rows: query(o.outPath, 'SELECT turn_index, initiator, agent_id, total_nano_aiu / 1e9 AS credits FROM extra_usage ORDER BY rowid') };
}

test('DATA-1: the credits in the details text are parsed strictly, NULL when not recognised', async () => {
  /** @type {Array<[unknown, number|null, number|null]>} details, credits, multiplier */
  const cases = [
    ['Model 4.5 • 19.0 credits', 19, null],
    ['Model 4.5 • 1 credit', 1, null],
    ['Model • 1,234.5 credits', 1234.5, null],
    ['Model • 1,234,567 credits', 1234567, null],
    ['Model • 0 credits', 0, null],
    ['12.25 credits', 12.25, null],
    ['Model • 0.9x', null, 0.9],
    ['Model • 3x', null, 3],
    ['Model 5 credits', null, null],
    ['Model • 1,5 credits', null, null],
    ['Model • 12,34 credits', null, null],
    ['Model • 1.2.3 credits', null, null],
    ['Model • 1. credits', null, null],
    ['Model • -3 credits', null, null],
    ['Model • about 5 credits', null, null],
    ['Model • credits', null, null],
    ['Model • 5 credits left', null, null],
    ['Model', null, null],
    ['', null, null],
    [undefined, null, null],
    [{ credits: 5 }, null, null],
    [7, null, null],
  ];
  const dir = tempDir();
  writeChat(dir, cases.map(([details], i) => ({ requestId: `r${String(i).padStart(2, '0')}`, timestamp: 1766400000000, result: { details, metadata: { promptTokens: 1 } } })));
  const o = opts(dir);
  await buildHistory(o);
  /** @type {Array<Record<string, any>>} */
  const rows = query(o.outPath, 'SELECT credits, multiplier FROM vscode_requests ORDER BY request_id');
  assert.deepEqual(rows.map((r, i) => [cases[i][0], r.credits, r.multiplier]), cases);
});

test('DATA-1: copilotCredits is used when the text has no cost, and a cost without tokens is kept', async () => {
  const dir = tempDir();
  const metadata = { promptTokens: 1 };
  writeChat(dir, [
    { requestId: 'a', copilotCredits: 19.04, result: { details: 'M • 19.0 credits', metadata } },
    { requestId: 'b', copilotCredits: 36.5 },
    { requestId: 'c', result: { details: 'M • 58.9 credits', metadata: {} } },
    { requestId: 'd', copilotCredits: -1, result: { metadata } },
    { requestId: 'e', copilotCredits: '5', result: { metadata } },
    { requestId: 'f', result: { details: 'M • 2x', metadata: {} } },
  ]);
  const o = opts(dir);
  await buildHistory(o);
  assert.deepEqual(query(o.outPath, 'SELECT request_id AS id, credits, prompt_tokens AS p FROM vscode_requests ORDER BY id'), [
    { id: 'a', credits: 19, p: 1 }, { id: 'b', credits: 36.5, p: null }, { id: 'c', credits: 58.9, p: null },
    { id: 'd', credits: null, p: 1 }, { id: 'e', credits: null, p: 1 },
  ]);
});

test('DATA-6: a prompt sent to a sub-agent does not advance the turn', async () => {
  const user = (/** @type {string} */ content) => ({ type: 'user.message', timestamp: T, data: { content } });
  const { o, rows } = await importEvents([
    user('one'), usageRecord(1),
    { ...user('for the sub-agent'), agentId: 'ag1' }, { ...usageRecord(2, { initiator: 'sub-agent' }), agentId: 'ag1' },
    user('two'), usageRecord(3),
  ]);
  assert.deepEqual(rows.map((r) => [r.turn_index, r.agent_id, r.credits]), [[0, null, 1], [0, 'ag1', 2], [1, null, 3]]);
  assert.deepEqual(query(o.outPath, 'SELECT turn_index AS i, user_message AS m FROM extra_turns ORDER BY i'), [{ i: 0, m: 'one' }, { i: 1, m: 'two' }]);
});

test('DATA-7: usage of a compaction is imported as a call with initiator compaction', async () => {
  const { o, stats, rows } = await importEvents([
    { type: 'user.message', timestamp: T, data: { content: 'one' } },
    usageRecord(1, { initiator: 'user' }),
    compaction(34.5),
    { type: 'session.compaction_complete', timestamp: T, data: { success: false } },
    { type: 'session.compaction_complete', timestamp: T, data: { compactionTokensUsed: { inputTokens: 'odd' } } },
  ]);
  assert.equal(stats.cliCalls, 2);
  assert.deepEqual(rows.map((r) => [r.turn_index, r.initiator, r.credits]), [[0, 'user', 1], [0, 'compaction', 34.5]]);
  assert.deepEqual(query(o.outPath, "SELECT model, input_tokens AS i, output_tokens AS o, duration_ms AS d, created_at AS t FROM extra_usage WHERE initiator = 'compaction'"), [{ model: 'm', i: 700, o: 70, d: 9, t: T }]);
});

test('DATA-7: a compaction that also has a usage record is counted once', async () => {
  const same = { inputTokens: 700, outputTokens: 70 };
  const { rows } = await importEvents([
    // By request id, the record written first; its rounded cost differs.
    usageRecord(5.1, { initiator: 'agent', serviceRequestId: 'req-1' }), compaction(5, { serviceRequestId: 'req-1' }),
    // By amounts, the record written last.
    compaction(6), usageRecord(6, { ...same, initiator: 'agent' }),
    // Two equal compactions, one record: the second is a call of its own.
    compaction(7), compaction(7), usageRecord(7, same),
    // Same cost, other tokens: an unrelated call.
    compaction(8), usageRecord(8, { initiator: 'agent' }),
  ]);
  const by = (/** @type {number} */ c) => rows.filter((r) => Math.floor(r.credits) === c).map((r) => r.initiator).sort();
  assert.deepEqual([5, 6, 7, 8].map(by), [['compaction'], ['compaction'], ['compaction', 'compaction'], ['agent', 'compaction']]);
});

test('DATA-8: repeated events and repeated imports give the same rows', async () => {
  const events = [
    { id: 'e1', type: 'user.message', timestamp: T, data: { content: 'one' } },
    { id: 'e2', ...usageRecord(1, {}, T) },
    { id: 'e3', ...compaction(2) },
  ];
  const { o, stats, rows } = await importEvents([...events, ...events, { id: 'e4', ...usageRecord(1, {}, T) }]);
  assert.equal(stats.cliCalls, 3, 'equal calls with different event ids are both kept');
  assert.deepEqual(rows.map((r) => [r.turn_index, r.credits]), [[0, 1], [0, 1], [0, 2]]);
  assert.equal(query(o.outPath, 'SELECT COUNT(*) AS n FROM extra_turns')[0].n, 1);
  const dump = () => ['extra_usage', 'extra_turns', 'extra_sessions'].map((t) => query(o.outPath, `SELECT * FROM ${t} ORDER BY rowid`));
  const first = dump();
  await buildHistory(o);
  assert.deepEqual(dump(), first);
});

test('SEC-10: history.db keeps no more text than the views show, and only its owner can read it', async () => {
  const dir = tempDir();
  writeSessionEvents(dir, 'sess-p', [{ type: 'user.message', timestamp: '2026-12-01T09:59:00.000Z', data: { content: `\u0007🚀${'p'.repeat(1000)}` } }, usage]);
  const o = opts(dir);
  const chats = path.join(o.vscodeUserDir, 'workspaceStorage', 'w', 'chatSessions');
  fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(path.join(chats, 's.json'), JSON.stringify({ sessionId: 'v1', customTitle: 'SECRET TITLE', requests: [{ requestId: 'r1', timestamp: 1766400000000, result: { metadata: { promptTokens: 3 } } }] }));
  await buildHistory(o);
  assert.equal(query(o.outPath, 'SELECT user_message AS m FROM extra_turns')[0].m, `🚀${'p'.repeat(299)}`, '300 characters as SQLite counts them, like the session view');
  assert.deepEqual(query(o.outPath, 'SELECT session_id AS id, title FROM vscode_requests'), [{ id: 'v1', title: null }]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(o.outPath).mode & 0o777, 0o600);
});

// ---------------------------------------------------------------------------------------------
// Replaying chat journals.

/**
 * @param {any[]} ops
 * @returns {Promise<any>} The replayed state.
 */
function replay(ops) {
  const file = path.join(tempDir(), 's.jsonl');
  fs.writeFileSync(file, ops.map((op) => JSON.stringify(op)).join('\n'));
  return loadChatSession(file);
}

test('a journal splice larger than an argument list keeps every entry', async () => {
  const count = 200000;
  const state = await replay([
    { kind: 0, v: { requests: [{ requestId: 'keep' }, { requestId: 'replace' }] } },
    { kind: 2, k: ['requests'], i: 1, v: Array(count).fill(null) },
    { kind: 1, k: ['requests', count], v: { requestId: 'last' } },
  ]);
  assert.equal(state.requests.length, count + 1);
  assert.deepEqual([state.requests[0], state.requests[1], state.requests[count]], [{ requestId: 'keep' }, null, { requestId: 'last' }]);
});

test('malformed journal edits change nothing; valid ones append, truncate and delete', async () => {
  const start = { kind: 0, v: { requests: [{ requestId: 'a', draft: true }, { requestId: 'b' }] } };
  /** @type {any[]} */
  const malformed = [
    { kind: 0 }, { kind: 0, v: [] }, { kind: 0, v: 'text' },
    { kind: 1, k: ['requests'] },
    { kind: 2, k: ['requests'], i: 0, v: { not: 'a list' } }, { kind: 2, k: ['requests'], i: '0', v: [{}] },
    { kind: 2, k: ['requests'], i: -1, v: [{}] }, { kind: 2, k: ['requests'], i: 0.5, v: [{}] },
    { kind: 3, k: ['absent', 'field'] }, { kind: 9, k: ['new', 'field'], v: 1 },
  ];
  for (const op of malformed) assert.deepEqual(await replay([start, op]), start.v, JSON.stringify(op));
  assert.deepEqual(await replay([start,
    { kind: 2, k: ['requests'], i: 1 },
    { kind: 2, k: ['requests'], v: [{ requestId: 'c' }] },
    { kind: 3, k: ['requests', 0, 'draft'] },
    { kind: 1, k: ['requests', 1, 'result', 'metadata', 'outputTokens'], v: 0 },
  ]), { requests: [{ requestId: 'a' }, { requestId: 'c', result: { metadata: { outputTokens: 0 } } }] });
});

// ---------------------------------------------------------------------------------------------
// Times and measurements that are not what they should be.

test('impossible, numeric-text and future times are stored as unknown, not as another day', async () => {
  const day = 24 * 3600 * 1000;
  /** @type {Array<[unknown, string|null]>} */
  const cases = [
    ['2025-02-29T10:00:00Z', null], ['2024-04-31T23:15:00-03:00', null], ['0', null], ['12', null], [true, null], [[2024], null],
    ['not a date', null], [1e17, null], [Date.now() + day, null], [new Date(Date.now() + day).toISOString(), null],
    [0, '1970-01-01T00:00:00.000Z'], ['2024-02-29T23:59:59-05:00', '2024-03-01T04:59:59.000Z'],
  ];
  const dir = tempDir();
  writeChat(dir, cases.map(([timestamp], i) => ({ requestId: String(i).padStart(2, '0'), timestamp, result: { metadata: { promptTokens: 7 } } })));
  writeSessionEvents(dir, 's', cases.flatMap(([timestamp]) => [{ type: 'user.message', timestamp, data: { content: 'x' } }, { ...usageRecord(1), timestamp }]));
  const o = opts(dir);
  await buildHistory(o);
  const expected = cases.map(([, stored]) => stored);
  const column = (/** @type {string} */ sql) => query(o.outPath, sql).map((/** @type {any} */ r) => r.t);
  assert.deepEqual(column('SELECT created_at AS t FROM vscode_requests ORDER BY request_id'), expected);
  assert.deepEqual(column('SELECT created_at AS t FROM extra_usage ORDER BY rowid'), expected);
  assert.deepEqual(column('SELECT timestamp AS t FROM extra_turns ORDER BY rowid'), expected);
});

test('malformed token counts, times and charges of a CLI call are unknown and do not lower the spend', async () => {
  const record = (/** @type {unknown} */ totalNanoAiu, /** @type {Record<string, any>} */ u) => ({ type: 'session.usage_record', timestamp: T, data: { usage: { model: 'm', copilotUsage: { totalNanoAiu }, ...u } } });
  const { o } = await importEvents([
    record('1500000000', { inputTokens: '100', outputTokens: 10, cacheReadTokens: 30, duration: 200, timeToFirstTokenMs: '50.5', cost: '0.5' }),
    record(1e9, { inputTokens: 'many', outputTokens: -5, cacheReadTokens: '2bad', reasoningTokens: 0.5, duration: -100, timeToFirstTokenMs: false, cost: -1 }),
    record('3000000000bad', { cost: '10bad' }), record(-1e9, { cost: [4] }), record(true, { cost: true }), record([2e9], {}), record(0, { cost: 0 }),
    compaction(-7, {}, { inputTokens: 5, outputTokens: 'x', duration: 'y' }),
  ]);
  assert.deepEqual(query(o.outPath, `SELECT total_nano_aiu AS n, input_tokens AS i, output_tokens AS o, cache_read_tokens AS c, reasoning_tokens AS r,
    duration_ms AS d, time_to_first_token_ms AS t, request_multiplier AS m FROM extra_usage ORDER BY rowid`), [
    { n: 1.5e9, i: 100, o: 10, c: 30, r: null, d: 200, t: 50.5, m: 0.5 },
    { n: 1e9, i: null, o: null, c: null, r: null, d: null, t: null, m: null },
    ...[null, null, null, null].map((n) => ({ n, i: null, o: null, c: null, r: null, d: null, t: null, m: null })),
    { n: 0, i: null, o: null, c: null, r: null, d: null, t: null, m: 0 },
    { n: null, i: 5, o: null, c: null, r: null, d: null, t: null, m: null },
  ]);
});

test('only an explicit content filter hit is stored as one', async () => {
  const flags = [true, 1, 'true', '1', false, 0, 'false', '0', 2, -1, null, {}, 'unknown'];
  const { o } = await importEvents(flags.map((contentFilterTriggered) => usageRecord(1, { contentFilterTriggered })));
  assert.deepEqual(query(o.outPath, 'SELECT content_filter_triggered AS f FROM extra_usage ORDER BY rowid').map((/** @type {any} */ r) => r.f), flags.map((_, i) => (i < 4 ? 1 : 0)));
});

test('calls before the first prompt belong to the session, not to that prompt', async () => {
  const dir = tempDir();
  writeSessionEvents(dir, 's', [usageRecord(2), compaction(4), { type: 'user.message', timestamp: T, data: { content: 'first' } }, usageRecord(1)]);
  const o = { ...opts(dir), dbPath: createStore(path.join(dir, 'store')) };
  await buildHistory(o);
  const d = await getDetails(o.dbPath, 'all', o.outPath);
  assert.equal(d.topSessions[0].credits, 7);
  assert.deepEqual(d.topPrompts.map((p) => [p.prompt, p.calls, p.credits]), [['first', 1, 1]]);
});
