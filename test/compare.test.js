'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tempDir, sqlite, createStore } = require('./helpers');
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
  const db = createStore(tempDir());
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

test('calls without a session count in the comparison but are no session', async () => {
  const at = new Date(2026, 11, 21, 9).toISOString();
  const db = createStore(tempDir(), { events: [{ session_id: 'a', credits: 1, created_at: at }, { session_id: ' ', credits: 2, created_at: at }] });
  const c = await getComparison(db, 'today', '', { now: new Date(2026, 11, 22, 15, 0) });
  assert.deepEqual(c?.previous, { credits: 3, calls: 2, sessions: 1 });
});
