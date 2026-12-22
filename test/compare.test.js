'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { tempDir, sqlite } = require('./helpers');
const { getComparison, previousWindow } = require('../compare');

test('6.7: the previous window is as long as the selected period so far', () => {
  const now = new Date(2026, 11, 22, 15, 0);
  const t = previousWindow('today', now);
  assert.deepEqual([t?.start, t?.end, t?.fullEnd], [new Date(2026, 11, 21), new Date(2026, 11, 21, 15, 0), new Date(2026, 11, 22)]);
  const w = previousWindow('week', now);
  assert.deepEqual([w?.start, w?.end, w?.fullEnd], [new Date(2026, 11, 9), new Date(2026, 11, 15, 15, 0), null]);
  const d30 = previousWindow('30d', now);
  assert.deepEqual(d30?.start, new Date(2026, 9, 24));
  const m = previousWindow('month', now, 15);
  assert.deepEqual([m?.start, m?.end, m?.fullEnd], [new Date(2026, 10, 15), new Date(2026, 10, 22, 15, 0), new Date(2026, 11, 15)]);
  // Previous month shorter than the elapsed part: the window stops where the current one starts.
  const mar = previousWindow('month', new Date(2026, 2, 31, 12), 1);
  assert.deepEqual(mar?.end, new Date(2026, 2, 1));
  assert.equal(previousWindow('all', now), null);
});

test('6.7: getComparison sums the window and the whole previous period', async () => {
  const db = path.join(tempDir(), 'session-store.db');
  sqlite(db, `
    CREATE TABLE assistant_usage_events (session_id TEXT, turn_index INTEGER, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
      cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, total_nano_aiu INTEGER, request_multiplier REAL,
      duration_ms INTEGER, time_to_first_token_ms INTEGER, initiator TEXT, api_endpoint TEXT, reasoning_effort TEXT, finish_reason TEXT,
      content_filter_triggered INTEGER, token_details_json TEXT, agent_id TEXT, created_at TEXT);
    CREATE TABLE sessions (id TEXT, cwd TEXT, repository TEXT, branch TEXT, summary TEXT);
    CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, timestamp TEXT);`);
  const now = new Date(2026, 11, 22, 15, 0);
  const at = (/** @type {Date} */ d) => d.toISOString();
  const add = (/** @type {string} */ sid, /** @type {number} */ credits, /** @type {Date} */ d) =>
    sqlite(db, `INSERT INTO assistant_usage_events (session_id, total_nano_aiu, created_at) VALUES ('${sid}', ${credits * 1e9}, '${at(d)}');`);
  add('a', 5, new Date(2026, 11, 21, 9)); // yesterday morning: in the window
  add('b', 7, new Date(2026, 11, 21, 18)); // yesterday evening: whole day only
  add('c', 100, new Date(2026, 11, 22, 9)); // today: not the previous period
  add('d', 11, new Date(2026, 11, 20, 23)); // before yesterday
  const c = await getComparison(db, 'today', '', { now });
  assert.ok(c);
  assert.deepEqual(c.previous, { credits: 5, calls: 1, sessions: 1 });
  assert.deepEqual(c.previousFull, { credits: 12, calls: 2, sessions: 2, label: 'all of yesterday' });
  assert.equal(c.label, 'yesterday at this time');
  const wk = await getComparison(db, 'week', '', { now });
  assert.equal(wk?.previousFull, null);
  assert.equal(await getComparison(db, 'all', '', { now }), null);
});
