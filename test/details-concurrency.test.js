'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

// Count outstanding SQLite processes without spawning them or reading a store.
function fixture() {
  let active = 0;
  let peak = 0;
  let started = 0;
  let calendarReads = 0;
  /** @param {string} command @param {string[]} args @param {unknown} options @param {Function} done */
  function execFile(command, args, options, done) {
    assert.equal(command, 'sqlite3');
    started++;
    if (args.at(-1)?.includes("e.created_at, 'localtime'")) calendarReads++;
    peak = Math.max(peak, ++active);
    setImmediate(() => {
      active--;
      if (args.includes('missing.db')) done(new Error('missing store'), '', '');
      else done(null, '[]', '');
    });
  }
  const sandbox = {
    module: { exports: /** @type {typeof import('../usage')} */ ({}) },
    require: (/** @type {string} */ name) => name === 'child_process' ? { execFile } : require(name),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../usage'), 'utf8'), sandbox);
  return { ...sandbox.module.exports, stats: () => ({ active, peak, started, calendarReads }) };
}

test('overlapping detail views share a bounded SQLite process budget', async () => {
  const { getDetails, stats } = fixture();
  const views = await Promise.all([getDetails('one.db', 'all'), getDetails('two.db', 'today')]);
  assert.deepEqual(views.map(view => view.period), ['all', 'today']);
  assert.ok(stats().started > 30);
  assert.equal(stats().calendarReads, 2);
  assert.equal(stats().active, 0);
  assert.ok(stats().peak <= 3, 'peak SQLite processes: ' + stats().peak);
});

test('a failed view stops launching queries and releases its slots', async () => {
  const { getDetails, stats } = fixture();
  await assert.rejects(getDetails('missing.db', 'all'), /missing store/);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(stats().started <= 3);
  const next = await getDetails('other.db', 'all');
  assert.equal(next.period, 'all');
  assert.equal(stats().active, 0);
  assert.ok(stats().peak <= 3);
});

test('superseded views skip queued reads and leave the next view usable', async () => {
  const { getDetails, stats } = fixture();
  let current = true;
  const old = getDetails('one.db', 'all', '', { isCurrent: () => current });
  current = false;
  await assert.rejects(old, /superseded/i);
  assert.ok(stats().started <= 3);
  const next = await getDetails('one.db', 'week');
  assert.equal(next.period, 'week');
  assert.equal(stats().active, 0);
});
