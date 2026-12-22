'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildHistory, loadChatSession, sql } = require('../history');
const { tempDir, sqlite } = require('./helpers');

/** @param {string} dir @param {string} id @param {object[]} events */
function writeSession(dir, id, events) {
  const d = path.join(dir, 'session-state', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

const usage = { type: 'session.usage_record', timestamp: '2026-12-01T10:00:00.000Z', data: { usage: { model: 'm', copilotUsage: { totalNanoAiu: 5e9 } } } };

test('SEC-1: a NUL byte in imported text cannot run sqlite3 dot-commands', async () => {
  const dir = tempDir();
  const marker = path.join(dir, 'PWNED');
  const evil = `;\n.shell touch ${marker}\n-- ${'p'.repeat(40)}\u0000`;
  writeSession(dir, 'sess-a', [
    { type: 'user.message', timestamp: '2026-12-01T09:59:00.000Z', data: { content: evil } },
    usage,
  ]);
  writeSession(dir, 'sess-b', [
    { type: 'user.message', timestamp: '2026-12-01T09:59:00.000Z', data: { content: 'ends in NUL\u0000' } },
    { type: 'user.message', timestamp: '2026-12-01T09:59:30.000Z', data: { content: `;\n.shell touch ${marker}` } },
    usage,
  ]);
  const out = path.join(dir, 'out', 'history.db');
  const stats = await buildHistory({ dbPath: path.join(dir, 'missing.db'), copilotDir: dir, outPath: out, vscodeUserDir: path.join(dir, 'vscode') });
  assert.equal(fs.existsSync(marker), false);
  assert.equal(stats.cliSessions, 2);
  const stored = JSON.parse(sqlite(out, ".mode json\nSELECT user_message FROM extra_turns WHERE session_id = 'sess-a';"));
  assert.equal(stored[0].user_message, evil.replace('\u0000', ''));
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['history.db'], 'no temp file left');
});

test('quotes, newlines and unicode survive the import', async () => {
  const dir = tempDir();
  const text = "it's \"quoted\"\nline two — ünïcødé 🚀 '); DROP TABLE x; --";
  writeSession(dir, 'sess-q', [{ type: 'user.message', timestamp: '2026-12-01T09:59:00.000Z', data: { content: text } }, usage]);
  const out = path.join(dir, 'history.db');
  await buildHistory({ dbPath: path.join(dir, 'missing.db'), copilotDir: dir, outPath: out, vscodeUserDir: path.join(dir, 'vscode') });
  const rows = JSON.parse(sqlite(out, '.mode json\nSELECT user_message, (SELECT summary FROM extra_sessions) AS summary FROM extra_turns;'));
  assert.equal(rows[0].user_message, text);
  assert.equal(rows[0].summary, text.slice(0, 100));
});

test('sql() never emits a quoted string literal', () => {
  assert.equal(sql(null), 'NULL');
  assert.equal(sql(3), '3');
  assert.equal(sql(''), "''");
  assert.equal(sql("a'b"), "CAST(X'612762' AS TEXT)");
  assert.equal(sql('\u0000'), "''");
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
  writeSession(dir, 'sess-good', [usage]);
  fs.mkdirSync(path.join(dir, 'session-state', 'sess-dir', 'events.jsonl'), { recursive: true });
  const ws = path.join(dir, 'vscode', 'workspaceStorage', 'h1', 'chatSessions');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'badts.json'), JSON.stringify({ sessionId: 'v2', requests: [{ requestId: 'r1', timestamp: 'not-a-date', result: { metadata: { promptTokens: 1 } } }] }));
  fs.writeFileSync(path.join(ws, 'nul.json'), JSON.stringify({ sessionId: 'v3', requests: [{ requestId: 'r\u0000nul', timestamp: 1766400000000, result: { metadata: { promptTokens: 7 } } }] }));
  fs.writeFileSync(path.join(ws, 'broken.json'), '{ not json');
  const out = path.join(dir, 'history.db');
  const stats = await buildHistory({ dbPath: path.join(dir, 'missing.db'), copilotDir: dir, outPath: out, vscodeUserDir: path.join(dir, 'vscode') });
  assert.equal(stats.cliSessions, 1);
  assert.equal(stats.vscodeRequests, 2);
  assert.equal(stats.skipped, 1, 'the unparsable chat file');
  const rows = JSON.parse(sqlite(out, '.mode json\nSELECT request_id, created_at FROM vscode_requests ORDER BY request_id;'));
  assert.deepEqual(rows, [{ request_id: 'r1', created_at: null }, { request_id: 'rnul', created_at: '2025-12-22T10:40:00.000Z' }]);
});
