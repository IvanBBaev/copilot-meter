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
