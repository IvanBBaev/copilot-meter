'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildHistory } = require('../history');
const { getDetails, getSummary, runQuery } = require('../usage');

test('live usage takes precedence over imported history without multiplying session and turn rows', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-meter-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'store.db');
  const outPath = path.join(dir, 'history.db');
  const opts = { dbPath, outPath, copilotDir: dir, vscodeUserDir: path.join(dir, 'empty') };
  const timestamp = new Date().toISOString();
  for (const id of ['late', 'archive']) {
    const folder = path.join(dir, 'session-state', id);
    fs.mkdirSync(folder, { recursive: true });
    const events = [
      { type: 'session.start', timestamp, data: { context: { cwd: '/sample', branch: 'main' } } },
      { type: 'user.message', timestamp, data: { content: 'Imported' } },
      { type: 'session.usage_record', timestamp, data: { usage: { copilotUsage: { totalNanoAiu: 1e9 } } } },
    ];
    fs.writeFileSync(path.join(folder, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n'));
  }

  await buildHistory(opts);
  /** @param {string} sql */
  const write = (sql) => execFileSync('sqlite3', [dbPath], { input: sql });
  write(`
    ATTACH '${outPath.replace(/'/g, "''")}' AS h;
    CREATE TABLE assistant_usage_events AS SELECT 0 AS id, * FROM h.extra_usage WHERE 0;
    CREATE TABLE sessions AS SELECT * FROM h.extra_sessions WHERE 0;
    CREATE TABLE turns AS SELECT * FROM h.extra_turns WHERE 0;
    INSERT INTO sessions (id, summary) VALUES ('late', 'Live');
    INSERT INTO turns (session_id, turn_index, user_message) VALUES ('late', 0, 'Live prompt');
  `);
  const query = `SELECT e.session_id, s.summary, t.user_message, e.total_nano_aiu
    FROM ev e JOIN ses s ON s.id = e.session_id
    JOIN trn t ON t.session_id = e.session_id AND t.turn_index = e.turn_index
    ORDER BY e.session_id, e.total_nano_aiu`;
  const imported = { session_id: 'archive', summary: 'Imported', user_message: 'Imported', total_nano_aiu: 1e9 };
  const live = { session_id: 'late', summary: 'Live', user_message: 'Live prompt', total_nano_aiu: 1e9 };
  assert.deepEqual(await runQuery(dbPath, query, outPath), [imported, live]);

  // A configuration change can point the extension at another store before the next rebuild.
  const other = path.join(dir, "another user's store.db");
  fs.copyFileSync(dbPath, other);
  const counts = 'SELECT (SELECT COUNT(*) FROM ev) AS calls, (SELECT COUNT(*) FROM ses) AS sessions, (SELECT COUNT(*) FROM trn) AS turns';
  assert.deepEqual(await runQuery(other, counts, outPath), [{ calls: 0, sessions: 1, turns: 1 }]);

  // The CLI can flush its events between two periodic imports.
  write(`INSERT INTO assistant_usage_events (id, session_id, turn_index, total_nano_aiu, created_at)
    VALUES (1, 'late', 0, 2000000000, '${timestamp}'), (2, 'late', 0, 3000000000, '${timestamp}')`);
  const expected = [imported, { ...live, total_nano_aiu: 2e9 }, { ...live, total_nano_aiu: 3e9 }];
  assert.deepEqual(await runQuery(dbPath, query, outPath), expected);
  assert.deepEqual(await runQuery(dbPath, query, ''), expected.slice(1));
  assert.deepEqual(await runQuery(dbPath, "SELECT cwd, branch FROM ses WHERE id = 'archive'", outPath),
    [{ cwd: '/sample', branch: 'main' }]);
  const summary = await getSummary(dbPath, outPath);
  assert.equal(summary.lastSession?.credits, 5);
  assert.equal(summary.lastSession?.calls, 2);
  assert.equal((await buildHistory(opts)).cliSessions, 1);
  assert.deepEqual(await runQuery(dbPath, query, outPath), expected);
});

test('a session without usage leaves no orphaned prompt in the history database', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-incomplete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'session-state', 'pending');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'events.jsonl');
  const timestamp = new Date().toISOString();
  const opts = { dbPath: path.join(dir, 'store.db'), outPath: path.join(dir, 'history.db'),
    copilotDir: dir, vscodeUserDir: dir };
  fs.writeFileSync(file, JSON.stringify({ type: 'user.message', timestamp, data: { content: 'Pending' } }));
  const query = 'SELECT user_message FROM extra_turns';
  assert.equal((await buildHistory(opts)).cliSessions, 0);
  assert.deepEqual(await runQuery(opts.outPath, query), []);

  fs.appendFileSync(file, '\n' + JSON.stringify({ type: 'session.usage_record', timestamp,
    data: { usage: { copilotUsage: { totalNanoAiu: 1e9 } } } }));
  assert.equal((await buildHistory(opts)).cliSessions, 1);
  assert.deepEqual(await runQuery(opts.outPath, query), [{ user_message: 'Pending' }]);
});

test('late writes do not replace the latest live session or its reasoning effort', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-late-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'store.db');
  const outPath = path.join(dir, 'history.db');
  await buildHistory({ dbPath, outPath, copilotDir: dir, vscodeUserDir: dir });
  execFileSync('sqlite3', [dbPath], { input: `
    ATTACH '${outPath.replace(/'/g, "''")}' AS h;
    CREATE TABLE assistant_usage_events AS SELECT 0 AS id, * FROM h.extra_usage WHERE 0;
    CREATE TABLE sessions AS SELECT * FROM h.extra_sessions WHERE 0;
    CREATE TABLE turns AS SELECT * FROM h.extra_turns WHERE 0;
    CREATE TABLE session_files(session_id, tool_name, first_seen_at);
    CREATE TABLE session_refs(ref_type, created_at);
    INSERT INTO assistant_usage_events (id, session_id, created_at, reasoning_effort, total_nano_aiu) VALUES
      (1, 'current', '2026-01-02T03:04:05.001Z', 'low', 1000000000),
      (2, 'current', '2026-01-02T03:04:05.001Z', 'high', 2000000000),
      (3, 'current', '2026-01-02T03:04:05.000Z', 'max', 3000000000),
      (4, 'old', '2026-01-01T10:00:00.000Z', 'max', 4000000000);
  ` });
  const { lastSession } = await getSummary(dbPath, outPath);
  assert.equal(lastSession?.id, 'current');
  assert.equal(lastSession?.effort, 'high');
  assert.equal(lastSession?.credits, 6);
  assert.equal(lastSession?.calls, 3);
  const { topSessions } = await getDetails(dbPath, 'all', outPath);
  assert.equal(topSessions[0].effort, 'high');
});
