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

test('cycleKey follows the hook: the date the billing cycle started', () => {
  assert.equal(cycleKey(1, new Date(2026, 11, 1)), '2026-12-01');
  assert.equal(cycleKey(15, new Date(2026, 11, 22)), '2026-12-15');
  assert.equal(cycleKey(15, new Date(2026, 11, 14)), '2026-11-15');
  assert.equal(cycleKey(15, new Date(2026, 0, 3)), '2025-12-15');
  assert.equal(cycleKey(28, new Date(2026, 2, 1)), '2026-02-28');
  assert.equal(cycleKey(0, new Date(2026, 5, 1)), '2026-06-01', 'out-of-range start day is clamped like the hook');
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
  fs.writeFileSync(path.join(dir, 'allow-month'), '2026-12-01|999999999999\n');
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
  put(`allow-month-${SESSION}`, '2026-12-01|900.00');
  assert.deepEqual(readOverrides(dir, SESSION, { now }), { ...noOverrides(), session: 700, sessionAll: true, day: 300, dayOnlyHere: true, month: 900, monthOnlyHere: true });
  assert.deepEqual(readOverrides(dir, 'sess-other', { now }), { ...noOverrides(), session: 700, sessionAll: true, day: 200 });
  assert.deepEqual(readOverrides(dir, '', { now }), { ...noOverrides(), day: 200 });
  // The lift for all sessions ends with the day, the one for this session does not.
  assert.deepEqual(readOverrides(dir, SESSION, { now: new Date(2026, 11, 23) }), { ...noOverrides(), session: 550, month: 900, monthOnlyHere: true });
  put('allow-day', '2026-12-22|300.00');
  put('allow-session-all', '2026-12-22|1e9');
  put(`allow-month-${SESSION}`, '2026-11-01|900.00');
  assert.deepEqual(readOverrides(dir, SESSION, { now }), { ...noOverrides(), session: 550, day: 300 });
});

test('5.4: readOverrides: a prompt over its limit and its lift count for that prompt and that limit only', () => {
  const hook = tempDir();
  const dir = path.join(hook, 'state');
  fs.mkdirSync(dir);
  const put = (/** @type {string} */ name, /** @type {string} */ text) => fs.writeFileSync(path.join(dir, `${name}-${SESSION}`), `${text}\n`);
  const config = (/** @type {number} */ limit, ask = 1) => fs.writeFileSync(path.join(hook, 'config.env'), `TOKEN_ALERT_HARD_STOP_PROMPT=${limit}\nTOKEN_ALERT_HARD_STOP_REPEAT_CREDITS=50\nTOKEN_ALERT_HARD_STOP_ASK=${ask}\n`);
  const at = '2026-12-22T10:00:00.000Z';
  config(100);
  put('over-prompt', `${at}|150|100:50`);
  assert.deepEqual(readOverrides(dir, SESSION), noOverrides(), 'no prompt is known');
  put('prompt', at);
  assert.deepEqual(readOverrides(dir, SESSION), { ...noOverrides(), promptOver: 150 });
  put('allow-prompt', `${at}|200|100:50`);
  assert.deepEqual(readOverrides(dir, SESSION), { ...noOverrides(), promptOver: 150, prompt: 200 });
  assert.deepEqual(readOverrides(dir, 'sess-other'), noOverrides());
  config(100, 0);
  assert.deepEqual(readOverrides(dir, SESSION), { ...noOverrides(), promptOver: 150 }, 'with asking off the prompt is blocked, not lifted');
  config(400);
  assert.deepEqual(readOverrides(dir, SESSION), noOverrides(), 'another limit');
  config(100);
  put('prompt', '2026-12-22T10:05:00.000Z');
  assert.deepEqual(readOverrides(dir, SESSION), noOverrides(), 'the next prompt');
});

test('readOverrides ignores malformed content, unsafe ids, directories and symlinks', () => {
  const dir = tempDir();
  const now = new Date(2026, 11, 22);
  fs.writeFileSync(path.join(dir, `allow-session-${SESSION}`), '$(touch /tmp/x)\n');
  fs.writeFileSync(path.join(dir, 'allow-day'), '2026-12-22|1e9\n');
  fs.writeFileSync(path.join(dir, 'allow-month'), '2026-12-01\n');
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

test('readOverrides: a lift counts only for the settings it was given for, and only while asking is on', () => {
  const hook = tempDir();
  const dir = path.join(hook, 'state');
  fs.mkdirSync(dir);
  const now = new Date(2026, 11, 22, 10);
  fs.writeFileSync(path.join(dir, `allow-session-${SESSION}`), '550|100:50\n');
  fs.writeFileSync(path.join(dir, 'allow-day'), '2026-12-22|600|0.5:50\n');
  fs.writeFileSync(path.join(dir, `stopped-${SESSION}`), '');
  const read = (/** @type {string} */ config) => {
    fs.writeFileSync(path.join(hook, 'config.env'), config.split(' ').map((l) => `TOKEN_ALERT_HARD_STOP_${l}`).join('\n'));
    const o = readOverrides(dir, SESSION, { now });
    return [o.session, o.day, o.stopped];
  };
  assert.deepEqual(read('SESSION=100 DAY=0.50 REPEAT_CREDITS=50.0 ASK=1'), [550, 600, true]);
  assert.deepEqual(read('SESSION=101 DAY=0.5 REPEAT_CREDITS=50 ASK=1'), [null, 600, true]);
  assert.deepEqual(read('SESSION=100 DAY=0.5 REPEAT_CREDITS=51 ASK=1'), [null, null, true]);
  assert.deepEqual(read('SESSION=100 DAY=0.5 REPEAT_CREDITS=50 ASK=0'), [null, null, true]);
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
    s.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' }, { STUB_ANSWER: ALLOW });
    assert.equal(readOverrides(s.state, SESSION).stopped, false, 'a new prompt that is allowed releases the Stop');

    // Ids that need another file name than themselves.
    for (const id of ['Sample-1', 'all', 'notified-x']) {
      const u = hookHome({ impl });
      u.addUsage(id, 500);
      u.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_REPEAT_CREDITS: 50 });
      u.run('preToolUse', { sessionId: id }, { STUB_ANSWER: ALLOW });
      assert.equal(readOverrides(u.state, id).session, 550, id);
      assert.equal(readOverrides(u.state, id.toLowerCase() === id ? 'other' : id.toLowerCase()).session, null, id);
    }
  });
}
