'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir, query } = require('./helpers');
const { buildHistoryInline } = require('../history');
const { readChatNow, readChatNowInline } = require('../chat-live');
const { chatSpend } = require('../chat-budget');
const { openWritable } = require('../db');

const NOW = new Date(2026, 11, 22, 12).getTime();
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function setup() {
  const dir = tempDir();
  const chats = path.join(dir, 'User', 'workspaceStorage', 'h1', 'chatSessions');
  fs.mkdirSync(chats, { recursive: true });
  const o = { vscodeUserDir: path.join(dir, 'User'), ledgerPath: path.join(dir, 'storage', 'chat-spend.json'), dbPath: path.join(dir, 'session-store.db'), historyPath: '', cycleStartDay: 1, now: NOW };
  const file = (/** @type {string} */ id) => path.join(chats, `${id}.jsonl`);
  const req = (/** @type {string} */ requestId, /** @type {number} */ timestamp, /** @type {number | null} */ credits) => ({ requestId, timestamp, message: { text: 'secret prompt' }, result: credits === null ? {} : { details: `Model • ${credits} credits` } });
  const write = (/** @type {string} */ id, /** @type {any[]} */ requests) => fs.writeFileSync(file(id), `${JSON.stringify({ kind: 0, v: { sessionId: id, requests } })}\n`);
  const append = (/** @type {string} */ id, /** @type {any} */ r) => fs.appendFileSync(file(id), `${JSON.stringify({ kind: 2, k: ['requests'], v: [r] })}\n`);
  const figures = async (/** @type {Record<string, any>} */ over = {}) => {
    const r = await readChatNowInline({ ...o, ...over });
    return [r.chatMonthCredits, r.chatWeekCredits, r.chatDayCredits, r.chatHourCredits];
  };
  return { dir, o, file, req, write, append, figures };
}

test('HS-1: a request is counted as soon as its chat file changes, in every period it falls in', async () => {
  const s = setup();
  s.write('c1', [s.req('a', NOW - HOUR / 2, 10), s.req('b', NOW - 5 * HOUR, 20), s.req('c', NOW - 3 * DAY, 40), s.req('d', NOW - 15 * DAY, 80), s.req('e', NOW - 40 * DAY, 160), s.req('running', NOW, null)]);
  assert.deepEqual(await s.figures(), [150, 70, 30, 10]);
  s.append('c1', s.req('f', NOW - 1000, 5000));
  assert.deepEqual(await s.figures(), [5150, 5070, 5030, 5010]);
  assert.deepEqual(await s.figures({ cycleStartDay: 10 }), [5070, 5070, 5030, 5010], 'the billing month can start later');
});

test('HS-1: unchanged files, and files older than the period, are not read again', async () => {
  const s = setup();
  s.write('c1', [s.req('a', NOW, 10)]);
  s.write('old', [s.req('z', NOW, 999)]);
  const at = new Date(NOW - 60 * DAY);
  fs.utimesSync(s.file('old'), at, at);
  assert.equal((await s.figures())[0], 10);
  // Same size and time, other content: only a second read would notice.
  const st = fs.statSync(s.file('c1'));
  fs.writeFileSync(s.file('c1'), fs.readFileSync(s.file('c1'), 'utf8').replace('10 credits', '99 credits'));
  fs.utimesSync(s.file('c1'), st.atime, st.mtime);
  assert.equal(fs.statSync(s.file('c1')).mtimeMs === st.mtimeMs ? (await s.figures())[0] : 10, 10);
});

test('HS-2: without a readable Copilot CLI store chat is still counted; CLI sessions are left out when there is one', async () => {
  const s = setup();
  s.write('c1', [s.req('a', NOW, 10)]);
  s.write('cli', [s.req('b', NOW, 100)]);
  assert.equal((await s.figures())[2], 110, 'no store');
  fs.writeFileSync(s.o.dbPath, 'not a database');
  assert.equal((await s.figures())[2], 110, 'damaged store');
  fs.rmSync(s.o.dbPath);
  const conn = openWritable(s.o.dbPath);
  conn.exec("CREATE TABLE sessions (id TEXT); INSERT INTO sessions VALUES ('cli'); CREATE TABLE assistant_usage_events (renamed TEXT)");
  conn.close();
  assert.equal((await s.figures())[2], 10, 'a renamed column elsewhere does not matter');
});

test('HS-9: a deleted chat, an undone request and a restart keep what was spent; the ledger has no text', async () => {
  const s = setup();
  s.write('c1', [s.req('a', NOW, 10), s.req('b', NOW, 20)]);
  s.write('c2', [s.req('a', NOW, 5)]);
  assert.equal((await s.figures())[2], 35);
  s.write('c1', [s.req('a', NOW, 12)]);
  fs.rmSync(s.file('c2'));
  assert.equal((await s.figures())[2], 37, 'a corrected amount replaces the earlier one');
  const text = fs.readFileSync(s.o.ledgerPath, 'utf8');
  assert.doesNotMatch(text, /secret|Model/);
  // A new worker knows only the ledger.
  const r = await readChatNow({ ...s.o });
  assert.equal(r.chatDayCredits, 37);
  assert.equal((await s.figures({ now: NOW + DAY }))[2], 0, 'the next day starts at zero');
  await s.figures({ now: NOW + 70 * DAY });
  assert.deepEqual(JSON.parse(fs.readFileSync(s.o.ledgerPath, 'utf8')).requests, {}, 'old requests are dropped');
  fs.writeFileSync(s.o.ledgerPath, '{"requests":{"x":[1,2],"[\\"c\\",1]":"y"}}');
  assert.equal((await s.figures())[2], 12, 'a damaged ledger is rebuilt from the chats');
});

test('an unreadable chat file keeps its last known cost and is reported', async () => {
  const s = setup();
  const file = s.file('c1').replace(/l$/, '');
  fs.writeFileSync(file, JSON.stringify({ sessionId: 'c1', requests: [s.req('a', NOW, 10)] }));
  await s.figures();
  fs.writeFileSync(file, '{"sessionId":"c1","requ');
  const r = await readChatNowInline(s.o);
  assert.deepEqual([r.chatDayCredits, r.unread], [10, 1]);
});

test('HS-8: the date passed to the hook is of the same clock reading as the amounts', async () => {
  const s = setup();
  const late = new Date(2026, 11, 22, 23, 59, 59, 900).getTime();
  s.write('c1', [s.req('a', late - HOUR, 900)]);
  const r = await readChatNowInline({ ...s.o, now: late });
  assert.deepEqual(chatSpend(/** @type {any} */ (r), new Date(r.at)), { month: 900, day: 900, date: 20261222 });
});

test('review 2: requests copied by "Fork Conversation" are not counted again', async () => {
  const s = setup();
  const done = (/** @type {any} */ r, ms = 60000) => ({ ...r, modelState: { value: 1, completedAt: r.timestamp + ms } });
  s.write('orig', [done(s.req('a', NOW - 3 * DAY, 1000))]);
  s.write('fork', [done(s.req('n1', NOW - 5000, 1000), 0), done(s.req('n2', NOW - 1000, 7))]);
  assert.deepEqual(await s.figures(), [1007, 1007, 7, 7]);
  const out = path.join(s.dir, 'history.db');
  await buildHistoryInline({ dbPath: s.o.dbPath, copilotDir: s.dir, outPath: out, vscodeUserDir: s.o.vscodeUserDir });
  assert.deepEqual(query(out, 'SELECT SUM(credits) AS c, COUNT(*) AS n FROM vscode_requests'), [{ c: 1007, n: 2 }]);
});

test('review 5: a chat that exists in two places counts once, live and in the history', async () => {
  const s = setup();
  s.write('c1', [s.req('a', NOW, 10)]);
  const empty = path.join(s.o.vscodeUserDir, 'globalStorage', 'emptyWindowChatSessions');
  fs.mkdirSync(empty, { recursive: true });
  fs.copyFileSync(s.file('c1'), path.join(empty, 'c1.jsonl'));
  assert.equal((await s.figures())[2], 10);
  const out = path.join(s.dir, 'history.db');
  await buildHistoryInline({ dbPath: s.o.dbPath, copilotDir: s.dir, outPath: out, vscodeUserDir: s.o.vscodeUserDir });
  assert.deepEqual(query(out, 'SELECT SUM(credits) AS c FROM vscode_requests'), [{ c: 10 }]);
});

test('review 6: one unreadable folder does not cost the other chats', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs POSIX permissions' : false }, async () => {
  const s = setup();
  s.write('c1', [s.req('a', NOW, 10)]);
  const locked = path.join(s.o.vscodeUserDir, 'workspaceStorage', 'h2', 'chatSessions');
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0);
  try {
    const r = await readChatNowInline(s.o);
    assert.deepEqual([r.chatDayCredits, r.unread], [10, 1]);
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('a request dated after now counts only once that time has come; an impossible date never', async () => {
  const s = setup();
  s.write('c1', [s.req('a', NOW, 10), s.req('ahead', NOW + 2 * HOUR, 100), s.req('bad', /** @type {any} */ ('2026-11-31T10:00:00Z'), 1000)]);
  assert.deepEqual(await s.figures(), [10, 10, 10, 10]);
  assert.deepEqual(await s.figures({ now: NOW + 3 * HOUR }), [110, 110, 110, 100]);
});

test('a chat in a snapshot and a journal costs the same live and in the history', async () => {
  const s = setup();
  const snapshot = (/** @type {string} */ id, /** @type {any[]} */ requests) => fs.writeFileSync(s.file(id).replace(/l$/, ''), JSON.stringify({ sessionId: id, requests }));
  const earlier = NOW - 3 * DAY;
  // The journal's cost and time win; what it lacks comes from the snapshot, also after another model answered.
  snapshot('c1', [s.req('a', NOW - 1000, 1), s.req('b', NOW - 1000, 20), s.req('c', NOW - 1000, 40), { ...s.req('d', NOW - 1000, 80), modelId: 'x' }, s.req('gone', NOW - 1000, 160)]);
  s.write('c1', [s.req('a', NOW - 1000, 5), s.req('b', earlier, null), { ...s.req('c', NOW, 0), timestamp: undefined }, { ...s.req('d', NOW - 1000, null), modelId: 'y', result: { metadata: { promptTokens: 1 } } }]);
  // Equal requests without an id are separate ones.
  s.write('c2', [{ ...s.req('', NOW - 1000, 320) }, { ...s.req('', NOW - 1000, 320) }]);
  const month = 5 + 20 + 80 + 160 + 640;
  assert.deepEqual(await s.figures(), [month, month, month - 20, month - 20]);
  assert.deepEqual(await s.figures(), [month, month, month - 20, month - 20], 'a second read of unchanged files gives the same');
  const out = path.join(s.dir, 'history.db');
  await buildHistoryInline({ dbPath: s.o.dbPath, copilotDir: s.dir, outPath: out, vscodeUserDir: s.o.vscodeUserDir });
  assert.deepEqual(query(out, `SELECT SUM(credits) AS all_, SUM(CASE WHEN created_at < '${new Date(NOW - DAY).toISOString()}' THEN credits END) AS early FROM vscode_requests`), [{ all_: month, early: 20 }]);
});

test('a session imported for another Copilot CLI store does not hide the cost of its chat', async () => {
  const s = setup();
  s.write('c1', [s.req('a', NOW, 10)]);
  const historyPath = path.join(s.dir, 'history.db');
  const conn = openWritable(historyPath);
  conn.exec("CREATE TABLE extra_usage (session_id TEXT); INSERT INTO extra_usage VALUES ('c1'); CREATE TABLE meta (key TEXT, value TEXT)");
  assert.equal((await s.figures({ historyPath }))[2], 0, 'built before the store was recorded');
  conn.prepare("INSERT INTO meta VALUES ('cliStore', ?)").run(path.resolve(s.o.dbPath));
  assert.equal((await s.figures({ historyPath }))[2], 0, 'the same store');
  assert.equal((await s.figures({ historyPath, dbPath: path.join(s.dir, 'other', 'session-store.db') }))[2], 10);
  conn.close();
});
