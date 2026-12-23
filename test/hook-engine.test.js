'use strict';

// Config parsing, calendar maths, incremental totals, throttling and warnings of the hook.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { hookHome, decision, eventually } = require('./hook-helpers');
const { parseConfig, settings, periods, chatCredits, num, usdOf } = require('../hook/token-alert');

const SESSION = 'sess-parent-1';
const AGENT = 'agent-child-1';

test('parseConfig keeps the first numeric TOKEN_ALERT_ line per name', () => {
  const c = parseConfig('TOKEN_ALERT_A=1\r\nTOKEN_ALERT_A=2\nTOKEN_ALERT_B=x\nOTHER=1\nTOKEN_ALERT_C=1.5\n# TOKEN_ALERT_D=1\nTOKEN_ALERT_E=1e3');
  assert.deepEqual(c, { TOKEN_ALERT_A: '1', TOKEN_ALERT_C: '1.5' });
});

test('settings validate and clamp every value', () => {
  const s = settings({}, { TOKEN_ALERT_WORKDAYS: '99', TOKEN_ALERT_CYCLE_START_DAY: '0', TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT: '2', TOKEN_ALERT_MONTHLY_BUDGET: '0', TOKEN_ALERT_THROTTLE_SEC: '30.9', TOKEN_ALERT_POPUPS: '' });
  assert.equal(s.workdays, 31, 'clamped to the maximum');
  assert.equal(s.cycleDay, 1, 'below the minimum: default');
  assert.equal(s.askTimeout, 60, 'below the minimum: default');
  assert.equal(s.monthlyBudget, 1900, 'zero budget: default');
  assert.equal(s.throttleSec, 30, 'fraction cut off');
  assert.equal(s.popups, true, 'empty: default');
  assert.equal(s.hardStop, false);
  assert.equal(s.repeat, 2000);
});

test('periods: billing cycle starting on the 15th', () => {
  const p = periods(new Date(2026, 2, 5, 10, 0, 0), 15); // 5 March
  assert.equal(p.cycleKey, '2026-02-15');
  assert.equal(p.monthStart, new Date(2026, 1, 15).toISOString().slice(0, 19));
  assert.equal(p.dayStart, new Date(2026, 2, 5).toISOString().slice(0, 19));
  assert.equal(p.today, '2026-03-05');
  assert.equal(p.daysInMonth, 28);
  assert.equal(p.dayOfCycle, 19);
  const q = periods(new Date(2026, 11, 22, 23, 59), 1);
  assert.equal(q.cycleKey, '2026-12-01');
  assert.equal(q.dayOfCycle, 22);
  assert.equal(q.daysInMonth, 31);
});

test('chatCredits: boundaries of a cycle that starts on the 15th, across a year and with dates that do not exist', () => {
  const at = (/** @type {Date} */ now, /** @type {string} */ chatDate) => {
    const c = chatCredits({ chatMonth: 100, chatDay: 10, chatDate }, periods(now, 15));
    return [c.month, c.day];
  };
  const jan = new Date(2027, 0, 5, 12); // cycle 15 December to 14 January
  assert.deepEqual(at(jan, '20261214'), [0, 0], 'the day before the cycle');
  assert.deepEqual(at(jan, '20261215'), [100, 0], 'its first day');
  assert.deepEqual(at(jan, '20270105'), [100, 10], 'today');
  assert.deepEqual(at(jan, '20270106'), [0, 0], 'the future');
  assert.deepEqual(at(new Date(2027, 0, 15, 0, 0, 1), '20270114'), [0, 0], 'a new cycle has begun');
  assert.deepEqual(at(new Date(2027, 2, 5), '20270230'), [0, 0], '30 February');
  for (const bad of ['', '2027015', '2027-01-05', '202701050', '20271305']) assert.deepEqual(at(jan, bad), [0, 0], bad);
});

test('number formatting matches the bash hook', () => {
  assert.equal(num(1234567.4), '1,234,567');
  assert.equal(usdOf(123456.789, 0.01), '$1,234.57');
  assert.equal(usdOf(50, 0.01), '$0.50');
});

test('HOOK-2: totals are incremental: a cache hit reads only rows past the last id', () => {
  const h = hookHome();
  h.addUsage(SESSION, 50);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_ASK: 0 });
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '');
  const t1 = JSON.parse(String(h.stateFile('totals.json')));
  assert.equal(t1.lastId, 1);
  assert.equal(t1.day, 50e9);
  const s1 = JSON.parse(String(h.stateFile(`sess-${SESSION}.json`)));
  assert.equal(s1.calls, 1);

  h.addUsage(SESSION, 60);
  h.addUsage('sess-other', 1);
  h.expireCache();
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
  const t2 = JSON.parse(String(h.stateFile('totals.json')));
  assert.equal(t2.lastId, 3);
  assert.equal(t2.day, 111e9);
  assert.equal(t2.dayCalls, 3);
  const s2 = JSON.parse(String(h.stateFile(`sess-${SESSION}.json`)));
  assert.deepEqual([s2.calls, s2.credits, s2.lastId], [2, 110e9, 3]);
});

test('totals are rebuilt when the day changes or the store shrinks', () => {
  const h = hookHome();
  h.addUsage(SESSION, 150);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_ASK: 0 });
  fs.mkdirSync(h.state, { recursive: true });
  // A cache from yesterday that claims nothing was spent.
  fs.writeFileSync(path.join(h.state, 'totals.json'), JSON.stringify({ v: 1, monthStart: 'x', dayStart: 'y', lastId: 1, month: 0, day: 0, dayCalls: 0 }));
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
  // A cache ahead of the store (store replaced): rebuilt too.
  const t = JSON.parse(String(h.stateFile('totals.json')));
  fs.writeFileSync(path.join(h.state, 'totals.json'), JSON.stringify({ ...t, lastId: 99, day: 0, month: 0 }));
  fs.writeFileSync(path.join(h.state, `sess-${SESSION}.json`), JSON.stringify({ v: 1, lastId: 99, credits: 0, calls: 0, efforts: {} }));
  h.expireCache();
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
  assert.equal(JSON.parse(String(h.stateFile('totals.json'))).lastId, 1);
});

test('rows before the billing month and before today do not count', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500, { at: '2000-01-01T00:00:00.000Z' });
  h.addUsage(SESSION, 5);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_MONTH: 100, HARD_STOP_ASK: 0 });
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '');
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  h.expireCache();
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny', 'the session counts all its rows');
});

test('HOOK-8: preToolUse with hard stops off never opens the store', () => {
  const h = hookHome();
  fs.writeFileSync(h.db, 'garbage');
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '');
  assert.equal(h.log(), '', 'nothing logged: the store was not read');
  assert.equal(h.stateFile('totals.json'), null);
});

test('warnings off: postToolUse and agentStop skip the store', () => {
  const h = hookHome();
  fs.writeFileSync(h.db, 'garbage');
  h.config({ POPUPS: 0, MAX_EFFORT_NOTICE: 0, SESSION_SUMMARY: 0 });
  h.run('postToolUse', { sessionId: SESSION });
  h.run('agentStop', { sessionId: SESSION });
  assert.doesNotMatch(h.log(), /error/);
});

test('postToolUse is throttled per session; a sub-agent\'s agentStop shares the throttle', () => {
  const h = hookHome();
  fs.writeFileSync(h.db, 'garbage'); // every real check logs an error (at most once a minute)
  const checks = () => fs.readdirSync(h.state).filter((f) => f.startsWith('last-check-')).sort();
  h.run('postToolUse', { sessionId: SESSION });
  assert.deepEqual(checks(), [`last-check-${SESSION}`]);
  const first = h.stateFile(`last-check-${SESSION}`);
  h.run('subagentStart', { sessionId: SESSION, agentId: AGENT });
  h.run('agentStop', { sessionId: AGENT });
  h.run('postToolUse', { sessionId: AGENT });
  assert.deepEqual(checks(), [`last-check-${SESSION}`], 'the sub-agent maps to its session');
  assert.equal(h.stateFile(`last-check-${SESSION}`), first);
  h.run('postToolUse', { sessionId: 'sess-other' });
  assert.deepEqual(checks(), ['last-check-sess-other', `last-check-${SESSION}`]);
});

test('threshold popups fire once per level, with the summary', async () => {
  const h = hookHome();
  h.addUsage(SESSION, 1000); // 52.6% of 1,900
  h.config({ MAX_EFFORT_NOTICE: 0 });
  h.run('agentStop', { sessionId: SESSION });
  const text = await eventually(() => h.uiCalls(), /50% of monthly AI credits used/);
  assert.match(text, /Copilot: 50% of monthly AI credits used/);
  assert.match(text, /Month:   1,000 \/ 1,900 credits \(\$10\.00\) — 52%/);
  assert.match(text, /Session: 1,000 credits \(\$10\.00\), 1 calls, effort high/);
  assert.match(h.log(), /month 50% reached: 1000\.00 credits/);
  h.run('agentStop', { sessionId: SESSION });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.calls().length, 1, 'no second popup for the same level');
  h.addUsage(SESSION, 500); // 78.9%
  h.run('agentStop', { sessionId: SESSION });
  assert.match(await eventually(() => h.uiCalls(), /75%/), /Copilot: 75% of monthly AI credits used/);
});

test('max-effort notice once per session; sessionEnd summary notification', async () => {
  const h = hookHome();
  h.addUsage(SESSION, 1, { effort: 'max' });
  h.run('agentStop', { sessionId: SESSION });
  h.run('agentStop', { sessionId: SESSION });
  await eventually(() => h.uiCalls(), /reasoning effort is MAX/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.calls().filter((c) => c.args.includes('Copilot: reasoning effort is MAX')).length, 1);
  h.run('sessionEnd', { sessionId: SESSION });
  assert.match(await eventually(() => h.uiCalls(), /session cost/), /Copilot session cost: 1 credits \(\$0\.01\)/);
  assert.equal(h.stateFile(`max-${SESSION}`), null);
});

test('report prints the summary, including hard-stop settings and a pause', () => {
  const h = hookHome();
  h.addUsage(SESSION, 5);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 10, HARD_STOP_PAUSED_UNTIL: Math.floor(Date.now() / 1000) + 3600 });
  const r = h.run('report');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^Today:   5 credits \(\$0\.05\) — 5% of daily budget 90\.4762, 1 calls$/m);
  assert.doesNotMatch(r.stdout, /Forecast/, 'only the extension and the command line forecast');
  assert.match(r.stdout, /^Hard stops: paused until \d{4}-\d\d-\d\d \d\d:\d\d$/m);
});

test('popup shows the summary as an alert', async () => {
  const h = hookHome();
  h.addUsage(SESSION, 5);
  assert.equal(h.run('popup').status, 0);
  assert.match(await eventually(() => h.uiCalls(), /Copilot usage/), /display alert[\s\S]*Copilot usage[\s\S]*Month:/);
});

test('daily cleanup drops old state, files of 0.5.0 and trims the log', () => {
  const h = hookHome();
  h.addUsage(SESSION, 1);
  fs.mkdirSync(h.state, { recursive: true });
  const old = new Date(Date.now() - 50 * 86400000);
  for (const f of ['day-2000-01-01', 'sess-old.json', 'agent-old', 'keep-me']) {
    fs.writeFileSync(path.join(h.state, f), '1\n');
    fs.utimesSync(path.join(h.state, f), old, old);
  }
  fs.writeFileSync(path.join(h.state, 'allow-all'), '1\n');
  fs.writeFileSync(path.join(h.state, 'alerts.log'), 'x\n'.repeat(2500));
  h.run('agentStop', { sessionId: SESSION });
  const left = fs.readdirSync(h.state);
  for (const f of ['day-2000-01-01', 'sess-old.json', 'agent-old', 'allow-all']) assert.ok(!left.includes(f), f);
  assert.ok(left.includes('keep-me'));
  assert.ok(left.some((f) => f.startsWith('cleaned-')));
  assert.ok(h.log().split('\n').length <= 1001);
});

test('an unexpected payload never fails the hook', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  for (const p of ['', 'not json', '[]', '{"sessionId":42}', `{"sessionId":"${'a'.repeat(65)}"}`, '{"sessionId":"../../etc"}']) {
    const r = h.run('preToolUse', p);
    assert.equal(r.status, 0, p);
  }
  assert.equal(fs.readdirSync(h.state).some((f) => f.includes('..') || f.includes('etc')), false);
});
