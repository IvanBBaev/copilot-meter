'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir, hookHome } = require('./helpers');
const { readOverrides, cycleKey, localDay, noOverrides } = require('../hook-state');

const { BASH_OK } = require('./hook-helpers');
const SESSION = 'sess-parent-1';
const ALLOW = 'button returned:Allow, gave up:false';
const STOP = 'button returned:Stop, gave up:false';

test('cycleKey follows the hook: YYYY-MM of the month the billing cycle started in', () => {
  assert.equal(cycleKey(1, new Date(2026, 11, 1)), '2026-12');
  assert.equal(cycleKey(15, new Date(2026, 11, 22)), '2026-12');
  assert.equal(cycleKey(15, new Date(2026, 11, 14)), '2026-11');
  assert.equal(cycleKey(15, new Date(2026, 0, 3)), '2025-12');
  assert.equal(cycleKey(28, new Date(2026, 2, 1)), '2026-02');
  assert.equal(cycleKey(0, new Date(2026, 5, 1)), '2026-06', 'out-of-range start day is clamped like the hook');
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
});

test('readOverrides: missing directory or no files means no overrides', () => {
  assert.deepEqual(readOverrides(path.join(tempDir(), 'nope'), SESSION), noOverrides());
  assert.deepEqual(readOverrides('', SESSION), noOverrides());
});

test('readOverrides reads valid files and scopes them to the session, day and cycle', () => {
  const dir = tempDir();
  const now = new Date(2026, 11, 22, 10);
  fs.writeFileSync(path.join(dir, `allow-session-${SESSION}`), '550.00\n');
  fs.writeFileSync(path.join(dir, `allow-effort-${SESSION}`), '1\n');
  fs.writeFileSync(path.join(dir, `stopped-${SESSION}`), '');
  fs.writeFileSync(path.join(dir, 'allow-day'), '2026-12-22|120.50\n');
  fs.writeFileSync(path.join(dir, 'allow-month'), '2026-12|999999999999\n');
  assert.deepEqual(readOverrides(dir, SESSION, { now, cycleStartDay: 1 }), { ...noOverrides(), session: 550, day: 120.5, month: 999999999999, effort: true, stopped: true });
  // Another session sees only the shared overrides.
  assert.deepEqual(readOverrides(dir, 'sess-other', { now, cycleStartDay: 1 }), { ...noOverrides(), day: 120.5, month: 999999999999 });
  // Yesterday's day override and another cycle's month override do not apply.
  const next = readOverrides(dir, SESSION, { now: new Date(2027, 0, 2, 10), cycleStartDay: 1 });
  assert.equal(next.day, null);
  assert.equal(next.month, null);
});

test('readOverrides: of a lift for the session and one for all, the higher counts', () => {
  const dir = tempDir();
  const now = new Date(2026, 11, 22, 10);
  const put = (/** @type {string} */ name, /** @type {string} */ text) => fs.writeFileSync(path.join(dir, name), `${text}\n`);
  put(`allow-session-${SESSION}`, '550.00');
  put('allow-session-all', '2026-12-22|700.00');
  put(`allow-day-${SESSION}`, '2026-12-22|300.00');
  put('allow-day', '2026-12-22|200.00');
  put(`allow-month-${SESSION}`, '2026-12|900.00');
  assert.deepEqual(readOverrides(dir, SESSION, { now }), { ...noOverrides(), session: 700, sessionAll: true, day: 300, dayOnlyHere: true, month: 900, monthOnlyHere: true });
  assert.deepEqual(readOverrides(dir, 'sess-other', { now }), { ...noOverrides(), session: 700, sessionAll: true, day: 200 });
  assert.deepEqual(readOverrides(dir, '', { now }), { ...noOverrides(), day: 200 });
  // The lift for all sessions ends with the day, the one for this session does not.
  assert.deepEqual(readOverrides(dir, SESSION, { now: new Date(2026, 11, 23) }), { ...noOverrides(), session: 550, month: 900, monthOnlyHere: true });
  put('allow-day', '2026-12-22|300.00');
  put('allow-session-all', '2026-12-22|1e9');
  put(`allow-month-${SESSION}`, '2026-11|900.00');
  assert.deepEqual(readOverrides(dir, SESSION, { now }), { ...noOverrides(), session: 550, day: 300 });
});

test('readOverrides ignores malformed content, unsafe ids, directories and symlinks', () => {
  const dir = tempDir();
  const now = new Date(2026, 11, 22);
  fs.writeFileSync(path.join(dir, `allow-session-${SESSION}`), '$(touch /tmp/x)\n');
  fs.writeFileSync(path.join(dir, 'allow-day'), '2026-12-22|1e9\n');
  fs.writeFileSync(path.join(dir, 'allow-month'), '2026-12\n');
  fs.mkdirSync(path.join(dir, `stopped-${SESSION}`));
  fs.writeFileSync(path.join(dir, 'target'), '1\n');
  fs.symlinkSync(path.join(dir, 'target'), path.join(dir, `allow-effort-${SESSION}`));
  assert.deepEqual(readOverrides(dir, SESSION, { now }), noOverrides());
  // A session id that could leave the directory is not used at all.
  fs.writeFileSync(path.join(dir, 'allow-session-..'), '5\n');
  assert.equal(readOverrides(dir, '../x', { now }).session, null);
  assert.equal(readOverrides(dir, '', { now }).stopped, false);
  // Oversized files are not read.
  fs.writeFileSync(path.join(dir, 'allow-day'), `2026-12-22|1${'0'.repeat(400)}\n`);
  assert.equal(readOverrides(dir, SESSION, { now }).day, null);
});

for (const impl of /** @type {const} */ (['node', 'bash'])) {
  test(`contract (${impl} hook): what the hook writes after Allow and Stop is what readOverrides reads`, { skip: impl === 'bash' && !BASH_OK && 'the bash hook needs /bin/bash and /usr/bin/sqlite3' }, () => {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 500);
    h.config({ HARD_STOP: 1, HARD_STOP_MONTH: 100, HARD_STOP_REPEAT_CREDITS: 50, CYCLE_START_DAY: 15 });
    assert.equal(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW }).stdout, '', 'allowed');
    assert.equal(readOverrides(h.state, SESSION, { cycleStartDay: 15 }).month, 550);
  
    const d = hookHome({ impl });
    d.addUsage(SESSION, 500);
    d.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_REPEAT_CREDITS: 0 });
    d.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
    assert.equal(readOverrides(d.state, SESSION).day, 999999999999, 'repeat 0 lifts the limit for the rest of the day');
  
    const s = hookHome({ impl });
    s.addUsage(SESSION, 500);
    s.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
    s.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP });
    assert.equal(readOverrides(s.state, SESSION).stopped, true);
    s.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' });
    assert.equal(readOverrides(s.state, SESSION).stopped, false, 'a new prompt releases the Stop');
  });
}
