'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir, hookHome, decision } = require('./helpers');
const { BASH_OK } = require('./hook-helpers');
const alerts = require('../alerts');
const lifecycle = require('../hook-lifecycle');
const { readHookConfig } = require('../cli-report');
const { defaultValues, deriveConfig } = require('../settings-migration');
const { cycleKey, localDay } = require('../hook-state');

const NOW = new Date(2026, 11, 22, 12, 0, 0);
const cfg = { monthlyBudget: 1900, usdPerCredit: 0.01, workdays: 21, billingCycleStartDay: 1, notifyThresholds: true, notifyDaily: true, notifyContext: true, warnOnMaxEffort: true, warnContextTokens: 400000, hookPopups: true, hookMaxEffortNotice: true, hookThrottleSeconds: 60, hardStopEnabled: false };
const none = { month: 0, day: 0 };

test('4.6: the monthly ladder is 75 and 100%', () => {
  assert.deepEqual([0, 49.9, 50, 74, 75, 89, 90, 99.9, 100, 149, 150, 199, 200, 1234].map(alerts.monthLevel), [0, 0, 0, 0, 75, 75, 75, 75, 100, 100, 100, 100, 100, 100]);
  assert.equal(alerts.monthLevel(NaN), 0);
});

test('4.6: the daily ladder is 100/200/500/1000 and stops there', () => {
  assert.deepEqual([0, 99, 100, 250, 500, 999, 1000, 2222, 50000].map(alerts.dayLevel), [0, 0, 100, 200, 500, 500, 1000, 1000, 1000]);
});

test('4.6: $20 a day against a $0.90 daily budget alerts at most four times that day', () => {
  let shown = { ...none };
  let count = 0;
  for (let pct = 0; pct <= 2222; pct += 10) {
    const a = alerts.decideBudgetAlert({ monthPct: 10, dayPct: pct, shown, hook: null, snoozed: false });
    if (a) {
      count++;
      shown = { ...shown, day: a.level };
    }
  }
  assert.equal(count, 4);
});

test('4.6: decideBudgetAlert prefers the monthly level, covers the day, respects hook and snooze', () => {
  assert.deepEqual(alerts.decideBudgetAlert({ monthPct: 80, dayPct: 210, shown: none, hook: null, snoozed: false }), { kind: 'month', level: 75, dayLevel: 200 });
  assert.deepEqual(alerts.decideBudgetAlert({ monthPct: 80, dayPct: 210, shown: { month: 75, day: 0 }, hook: null, snoozed: false }), { kind: 'day', level: 200, dayLevel: 200 });
  assert.equal(alerts.decideBudgetAlert({ monthPct: 80, dayPct: 210, shown: { month: 75, day: 200 }, hook: null, snoozed: false }), null);
  // The hook popped up for 75% (or higher, with its own ladder): no second alert in VS Code.
  assert.equal(alerts.decideBudgetAlert({ monthPct: 80, dayPct: 50, shown: none, hook: { month: 75, day: 0 }, snoozed: false }), null);
  assert.equal(alerts.decideBudgetAlert({ monthPct: 160, dayPct: 50, shown: none, hook: { month: 200, day: 0 }, snoozed: false }), null);
  assert.deepEqual(alerts.decideBudgetAlert({ monthPct: 105, dayPct: 50, shown: none, hook: { month: 75, day: 0 }, snoozed: false }), { kind: 'month', level: 100, dayLevel: 0 });
  assert.equal(alerts.decideBudgetAlert({ monthPct: 95, dayPct: 500, shown: none, hook: null, snoozed: true }), null);
});

test('4.6: messages are signed with the product name and give amounts in dollars', () => {
  const summary = { monthCredits: 1425, dayCredits: 120 };
  const st = { dayBudget: 1900 / 21, forecastCredits: 3100 };
  const m = alerts.budgetMessage({ kind: 'month', level: 75, dayLevel: 0 }, summary, st, cfg, NOW);
  assert.equal(m, 'Copilot Spend Guard: 75% of your monthly budget. $14.25 of $19.00 used, 10 days left. Forecast: $31.00. Today: $1.20.');
  const early = alerts.budgetMessage({ kind: 'month', level: 75, dayLevel: 0 }, summary, { ...st, forecastInsufficientData: true }, cfg, NOW);
  assert.match(early, /10 days left\. Today: \$1\.20\.$/, 'no forecast from too few days');
  const d = alerts.budgetMessage({ kind: 'day', level: 100, dayLevel: 100 }, summary, st, cfg, NOW);
  assert.match(d, /^Copilot Spend Guard: 100% of today's budget\. \$1\.20 of \$0\.90 today; this month \$14\.25 of \$19\.00\.$/);
});

test('4.6: budget alerts offer Details, pausing hard stops only when relevant, and Snooze today', () => {
  assert.deepEqual(alerts.budgetActions({ hardStopEnabled: false }, 0, NOW.getTime()), ['Details', 'Snooze today']);
  assert.deepEqual(alerts.budgetActions({ hardStopEnabled: true }, 0, NOW.getTime()), ['Details', 'Pause hard stops for 1 hour', 'Snooze today']);
  assert.deepEqual(alerts.budgetActions({ hardStopEnabled: true }, NOW.getTime() / 1000 + 60, NOW.getTime()), ['Details', 'Snooze today']);
});

test('4.6: hook levels are read from the hook state and validated', () => {
  const state = tempDir();
  const month = path.join(state, `month-${cycleKey(1, NOW)}`);
  const day = path.join(state, `day-${localDay(NOW)}`);
  assert.deepEqual(alerts.readHookLevels(state, { now: NOW }), none);
  fs.writeFileSync(month, '150\n');
  fs.writeFileSync(day, '200.0\n');
  assert.deepEqual(alerts.readHookLevels(state, { now: NOW }), { month: 150, day: 200 });
  fs.writeFileSync(month, 'rm -rf\n');
  fs.rmSync(day);
  fs.mkdirSync(day);
  assert.deepEqual(alerts.readHookLevels(state, { now: NOW }), none);
  fs.rmSync(month);
  // Creating a symlink needs extra rights on Windows.
  if (process.platform !== 'win32') {
    fs.symlinkSync('/etc/hosts', month);
    assert.equal(alerts.readHookLevels(state, { now: NOW }).month, 0);
  }
  fs.writeFileSync(path.join(state, 'max-sess-1'), '');
  assert.equal(alerts.hookNotifiedEffort(state, 'sess-1'), true);
  assert.equal(alerts.hookNotifiedEffort(state, '../sess-1'), false);
  fs.writeFileSync(path.join(state, `max-.${Buffer.from('Sess-1').toString('hex')}`), '');
  assert.equal(alerts.hookNotifiedEffort(state, 'Sess-1'), true, 'the hook encodes ids with capitals');
});

test('EXT-6: a marker is claimed by exactly one caller', () => {
  const dir = path.join(tempDir(), 'alerts');
  assert.equal(alerts.claim(dir, 'month-2026-12-75'), true);
  assert.equal(alerts.claim(dir, 'month-2026-12-75'), false);
  alerts.claim(dir, 'month-2026-12-100');
  alerts.claim(dir, 'month-2026-11-150');
  alerts.claim(dir, 'day-2026-12-22-200');
  assert.deepEqual(alerts.shownLevels(dir, { month: 'month-2026-12-', day: 'day-2026-12-22-' }), { month: 100, day: 200 });
});

test('Grace delays an alert by the given time', () => {
  const g = new alerts.Grace();
  assert.equal(g.due('k', 1000, 0), true);
  assert.equal(g.due('k', 1000, 5000), false);
  assert.equal(g.due('k', 5999, 5000), false);
  assert.equal(g.due('k', 6000, 5000), true);
});

/** @param {Record<string, any>} over */
function input(over) {
  const dir = path.join(tempDir(), 'alerts');
  return {
    dir, stateDir: '', live: true, pausedUntil: 0, grace: new alerts.Grace(), now: NOW, cfg,
    summary: { monthCredits: 1500, weekCredits: 0, dayCredits: 100, hourCredits: 0, monthCalls: 1, dayCalls: 1, lastSession: { id: 'sess-1', lastAt: NOW.toISOString(), summary: null, cwd: null, credits: 1, calls: 1, effort: 'max', model: 'm', contextTokens: 500000 } },
    status: { dayBudget: 1900 / 21, dayPct: 110, monthPct: 79, forecastCredits: 2000, overBudgetCredits: 0, level: 'warning' },
    ...over,
  };
}

test('4.6/EXT-6: collect shows each alert once across windows and reloads', () => {
  const a = /** @type {any} */ (input({}));
  const first = alerts.collect(a);
  assert.deepEqual(first.map((n) => n.kind), ['month', 'effort', 'context']);
  assert.ok(first.every((n) => n.text.startsWith('Copilot Spend Guard: ')));
  // Another window (fresh memory, same folder) and a second tick: nothing again.
  assert.deepEqual(alerts.collect({ ...a, grace: new alerts.Grace() }), []);
  assert.deepEqual(alerts.collect(a), []);
  // The monthly alert covered today's 100%; the next daily level comes on its own.
  assert.deepEqual(alerts.collect({ ...a, status: { ...a.status, dayPct: 230 } }).map((n) => n.kind), ['day']);
});

test('4.6: with the hook popping up, VS Code waits and then stays silent for what the hook showed', () => {
  const state = tempDir();
  const a = /** @type {any} */ (input({ stateDir: state, summary: { ...input({}).summary, lastSession: { ...input({}).summary.lastSession, contextTokens: 0 } } }));
  // First sighting: wait for the hook's next check.
  assert.deepEqual(alerts.collect(a), []);
  // The hook shows 75% and the max-effort notice meanwhile.
  fs.writeFileSync(path.join(state, `month-${cycleKey(1, NOW)}`), '75\n');
  fs.writeFileSync(path.join(state, `day-${localDay(NOW)}`), '100\n');
  fs.writeFileSync(path.join(state, 'max-sess-1'), '');
  const later = new Date(NOW.getTime() + 120000);
  assert.deepEqual(alerts.collect({ ...a, now: later }), []);
  // 100% is reached and the hook stays silent (popups off in its config, or no tool call): VS Code speaks after the grace.
  const b = { ...a, status: { ...a.status, monthPct: 101 } };
  assert.deepEqual(alerts.collect({ ...b, now: later }), []);
  const out = alerts.collect({ ...b, now: new Date(later.getTime() + 91000) });
  assert.deepEqual(out.map((n) => [n.kind, n.text.slice(0, 34)]), [['month', 'Copilot Spend Guard: 100% of your ']]);
});

test('4.6: hookPopups off makes VS Code the only channel for budget alerts', () => {
  const state = tempDir();
  fs.writeFileSync(path.join(state, `month-${cycleKey(1, NOW)}`), '75\n');
  const a = /** @type {any} */ (input({ stateDir: state, live: false, cfg: { ...cfg, hookPopups: false } }));
  assert.deepEqual(alerts.collect(a).map((n) => n.kind), ['month']);
});

test('4.6: Snooze today silences budget alerts in every window until midnight', () => {
  const a = /** @type {any} */ (input({ live: false }));
  alerts.snoozeToday(a.dir, NOW);
  assert.equal(alerts.isSnoozed(a.dir, NOW), true);
  assert.deepEqual(alerts.collect(a), []);
  const tomorrow = new Date(2026, 11, 23, 9, 0, 0);
  assert.equal(alerts.isSnoozed(a.dir, tomorrow), false);
  // The month level still due shows the next day; yesterday's snooze file is pruned.
  assert.deepEqual(alerts.collect({ ...a, now: tomorrow }).map((n) => n.kind), ['month']);
  assert.equal(fs.existsSync(path.join(a.dir, `snooze-${localDay(NOW)}`)), false);
});

test('EXT-6: markers older than 40 days are pruned once a day', () => {
  const dir = path.join(tempDir(), 'alerts');
  alerts.claim(dir, 'month-2026-10-50');
  alerts.claim(dir, 'effort-sess-9');
  const old = new Date(NOW.getTime() - 41 * 86400000);
  fs.utimesSync(path.join(dir, 'month-2026-10-50'), old, old);
  alerts.prune(dir, NOW);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`cleaned-${localDay(NOW)}`, 'effort-sess-9']);
});

test('EXT-6: the levels of 0.5.x in globalState become markers and the keys are dropped', () => {
  const dir = path.join(tempDir(), 'alerts');
  const legacy = alerts.migrateLegacy(dir, [['month-2026-12-1', 150], [`day-${NOW.toDateString()}`, 300], ['day-Mon Nov 02 2026', 100], ['hardStopPausedUntil', 5]], NOW, 1, 1900);
  assert.deepEqual(legacy, ['month-2026-12-1', `day-${NOW.toDateString()}`, 'day-Mon Nov 02 2026']);
  assert.deepEqual(alerts.shownLevels(dir, { month: `month-${cycleKey(1, NOW)}-b1900-`, day: `day-${localDay(NOW)}-b1900-` }), { month: 100, day: 200 });
});

test('P4-5: the max-effort notice the hook showed does not come back after the session ends', () => {
  const state = tempDir();
  const a = /** @type {any} */ (input({ stateDir: state, cfg: { ...cfg, notifyThresholds: false, warnContextTokens: 0 } }));
  fs.writeFileSync(path.join(state, 'max-sess-1'), '');
  assert.deepEqual(alerts.collect(a), []);
  fs.rmSync(path.join(state, 'max-sess-1'));
  // An unfocused window only notes it (extension.js); the alert must not follow either.
  const b = /** @type {any} */ (input({ stateDir: state, cfg: { ...cfg, notifyThresholds: false, warnContextTokens: 0 } }));
  fs.writeFileSync(path.join(state, 'max-sess-1'), '');
  alerts.noteHookEffort(b.dir, state, b.summary, b.cfg, true);
  fs.rmSync(path.join(state, 'max-sess-1'));
  for (const s of [5, 100]) assert.deepEqual(alerts.collect({ ...b, now: new Date(NOW.getTime() + s * 1000) }), []);
  for (const s of [30, 95, 125]) assert.deepEqual(alerts.collect({ ...a, now: new Date(NOW.getTime() + s * 1000) }), []);
});

test('P4-6: a changed budget starts its own ladder, for VS Code and for the levels of the hook', () => {
  const at = (/** @type {number} */ monthPct, /** @type {number} */ monthlyBudget, over = {}) => /** @type {any} */ ({ ...base, cfg: { ...cfg, monthlyBudget }, status: { ...base.status, dayPct: 0, monthPct }, ...over });
  let base = /** @type {any} */ (input({ live: false }));
  assert.equal(alerts.collect(at(105, 1900)).length, 1);
  assert.equal(alerts.collect(at(40, 10000)).length, 0);
  assert.equal(alerts.collect(at(75, 10000)).length, 1);
  assert.equal(alerts.collect(at(76, 10000)).length, 0, 'once');
  // The hook recorded 100% of the old budget.
  const state = tempDir();
  const file = path.join(state, `month-${cycleKey(1, NOW)}`);
  fs.writeFileSync(file, '100\n');
  const before = new Date(NOW.getTime() - 60000);
  fs.utimesSync(file, before, before);
  base = /** @type {any} */ (input({ live: false, stateDir: state }));
  const later = (/** @type {number} */ s) => ({ now: new Date(NOW.getTime() + s * 1000) });
  alerts.collect(at(100, 1900));
  assert.equal(alerts.collect(at(100, 1900, later(200))).length, 0, 'the hook showed it');
  alerts.collect(at(75, 10000, later(210)));
  assert.equal(alerts.collect(at(75, 10000, later(310))).length, 1, 'the old level does not silence the new budget');
});

test('P4-7: with an unwritable marker folder an alert shows once per window, not on every refresh', () => {
  const blocked = path.join(tempDir(), 'file');
  fs.writeFileSync(blocked, '');
  const a = /** @type {any} */ (input({ live: false, dir: path.join(blocked, 'alerts') }));
  assert.equal(alerts.collect(a).length, 1);
  assert.equal(alerts.collect(a).length, 0);
});

test('hookSystemAlerts off: VS Code alerts at once and ignores what the hook recorded', () => {
  const state = tempDir();
  fs.writeFileSync(path.join(state, `month-${cycleKey(1, NOW)}`), '100\n');
  fs.writeFileSync(path.join(state, 'max-sess-1'), '');
  const a = /** @type {any} */ (input({ stateDir: state, cfg: { ...cfg, hookSystemAlerts: false } }));
  assert.deepEqual(alerts.collect(a).map((n) => n.kind), ['month', 'effort', 'context']);
});

test('by default only the monthly budget is announced; the daily one, the context and the effort are opt-in', () => {
  const { defaultValues } = require('../settings-migration');
  const a = /** @type {any} */ (input({ cfg: { ...cfg, ...defaultValues(), monthlyBudget: 1900 } }));
  assert.deepEqual(alerts.collect(a).map((n) => n.kind), ['month']);
  assert.deepEqual(alerts.collect({ ...a, status: { ...a.status, dayPct: 5000 } }), []);
});

test('a "not enforced" message is dropped once the hook has read the usage again', () => {
  const state = tempDir();
  const at = Math.floor(NOW.getTime() / 1000);
  fs.writeFileSync(path.join(state, 'vscode-notice-not-enforced.json'), JSON.stringify({ at, kind: 'not-enforced', text: 'x' }));
  const a = /** @type {any} */ (input({ noticeDir: state, live: false, cfg: { ...cfg, notifyThresholds: false, hookSystemAlerts: false } }));
  fs.writeFileSync(path.join(state, 'last-ok'), `${at + 5}\n`);
  assert.deepEqual(alerts.collect(a), []);
  fs.writeFileSync(path.join(state, 'last-ok'), `${at - 5}\n`);
  assert.equal(alerts.collect(a).length, 1);
});

test('messages of the hook show once across windows, only with system alerts off', () => {
  const state = tempDir();
  const at = Math.floor(NOW.getTime() / 1000);
  const put = (/** @type {string} */ kind, over = {}) => fs.writeFileSync(path.join(state, `vscode-notice-${kind}.json`), JSON.stringify({ at, kind, text: `text of ${kind}`, ...over }));
  put('not-enforced');
  put('hard-stop', { text: 'Copilot Spend Guard: stopped' });
  put('session-end');
  const quiet = { ...cfg, notifyThresholds: false, warnOnMaxEffort: false, warnContextTokens: 0, hookSystemAlerts: false };
  const a = /** @type {any} */ (input({ noticeDir: state, live: false, cfg: quiet }));
  assert.deepEqual(alerts.collect({ ...a, cfg: { ...quiet, hookSystemAlerts: true } }), [], 'the hook shows them itself');
  assert.deepEqual(alerts.collect({ ...a, cfg: { ...quiet, hookSessionSummary: false } }).map((n) => n.text), ['Copilot Spend Guard: text of not-enforced', 'Copilot Spend Guard: stopped']);
  assert.deepEqual(alerts.collect({ ...a, grace: new alerts.Grace() }).map((n) => n.kind), ['session-end']);
  assert.deepEqual(alerts.collect(a), []);
  put('hard-stop', { at: at + 30 });
  assert.deepEqual(alerts.collect(a).map((n) => n.kind), ['hard-stop'], 'a new time is a new message');
});

test('messages of the hook are validated and shown as plain text', () => {
  const state = tempDir();
  const ms = NOW.getTime();
  const at = Math.floor(ms / 1000);
  const file = path.join(state, 'vscode-notice-session-end.json');
  const read = (/** @type {any} */ v) => {
    fs.writeFileSync(file, typeof v === 'string' ? v : JSON.stringify({ at, kind: 'session-end', text: 'ok', ...v }));
    return alerts.readHookNotice(state, 'session-end', ms);
  };
  assert.equal(alerts.readHookNotice(state, 'session-end', ms), null, 'no file');
  assert.deepEqual(read({}), { at, text: 'ok' });
  assert.equal(read({ text: 'a\n\x1b[1mb [x](command:evil)' })?.text, 'a [1mb [x] (command:evil)');
  assert.equal(read({ text: 'x'.repeat(1000) })?.text.length, 300);
  for (const bad of ['', '{', 'null', '[]', { kind: 'hard-stop' }, { text: 5 }, { text: ' \n' }, { at: '1' }, { at: 1.5 }, { at: at - 3700 }, { at: at + 120 }, { text: 'x'.repeat(5000) }]) assert.equal(read(bad), null, JSON.stringify(bad).slice(0, 60));
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(alerts.readHookNotice(state, 'session-end', ms), null, 'a directory');
});

for (const impl of /** @type {const} */ (['node', 'bash'])) {
  test(`contract (${impl} hook): dollar settings reach the hook through config.env, and its levels and max-effort marker are read back`, { skip: impl === 'bash' && !BASH_OK && 'the bash hook needs /bin/bash and /usr/bin/sqlite3' }, () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    const h = hookHome({ impl });
    h.addUsage(sid, 1000, { effort: 'max' });
    /** @type {Record<string, any>} */
    const values = { ...defaultValues(), monthlyBudgetUsd: 10, hardStopEnabled: true, hardStopDailyUsd: 5, hardStopAskToContinue: false, hookSystemAlerts: true };
    deriveConfig(values, new Set(['monthlyBudgetUsd', 'hardStopDailyUsd']), {});
    lifecycle.writeHookConfigFile(h.home, lifecycle.hookConfigText(values, 0));
    const cfg = readHookConfig(h.paths.config);
    assert.deepEqual([cfg.ignoredLines, cfg.unknownKeys], [[], []], 'the CLI knows every key that is written');
    assert.equal(decision(h.run('preToolUse', { sessionId: sid }).stdout).permissionDecision, 'deny', '1000 credits are $10, above the $5 limit');
    h.run('agentStop', { sessionId: sid });
    const levels = alerts.readHookLevels(h.state, { now: new Date() });
    assert.equal(levels.month, 100);
    assert.ok(levels.day >= 1000, `day level ${levels.day}`);
    assert.equal(alerts.hookNotifiedEffort(h.state, sid), true);
  });
}

test('budget alerts of one session store do not silence those of another', () => {
  const a = /** @type {any} */ (input({ live: false }));
  const other = { ...a, cfg: { ...cfg, dbPathRaw: '~/secret-name/session-store.db', dbPath: '/home/u/secret-name/session-store.db' } };
  assert.deepEqual(alerts.collect(a).map((n) => n.kind), ['month']);
  assert.deepEqual(alerts.collect(other).map((n) => n.kind), ['month']);
  assert.deepEqual([...alerts.collect(a), ...alerts.collect(other)], [], 'each once');
  assert.doesNotMatch(fs.readdirSync(a.dir).join(' '), /secret-name/, 'marker names do not contain the path');
});
