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
