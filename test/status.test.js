'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultValues } = require('../settings-migration');
const { computeStatus, toBudget } = require('../usage');
const { untilTime } = require('../format');
const s = require('../status');
const { noOverrides } = require('../hook-state');

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);

/** @param {Record<string, any>} [over] */
function cfg(over = {}) {
  /** @type {Record<string, any>} */
  const c = {};
  Object.assign(c, defaultValues());
  return { ...c, dbPathRaw: '', dbPath: '/tmp/x/session-store.db', ...over };
}

/** @param {Record<string, any>} [over] @param {Record<string, any> | null} [last] */
function summary(over = {}, last = {}) {
  return {
    monthCredits: 950, weekCredits: 300, dayCredits: 120, hourCredits: 15, monthCalls: 10, dayCalls: 3,
    lastSession: last === null ? null : { id: 'sess-1', lastAt: new Date(NOW - 30000).toISOString(), summary: null, cwd: null, credits: 42, calls: 7, effort: 'high', model: 'gpt', contextTokens: 120000, ...last },
    ...over,
  };
}

const okHook = /** @type {any} */ ({ state: 'ok', working: true, reason: 'The Copilot CLI hook (version 4) is installed in /h/hooks.', home: '/h', installedVersion: 4, bundledVersion: 4, lastOk: 0, lastError: 0, errorText: '' });

test('isLive: within two minutes of the latest model call', () => {
  assert.equal(s.isLive(summary(), NOW), true);
  assert.equal(s.isLive(summary({}, { lastAt: new Date(NOW - 3 * 60000).toISOString() }), NOW), false);
  assert.equal(s.isLive(summary({}, { lastAt: 'garbage' }), NOW), false);
  assert.equal(s.isLive(summary({}, null), NOW), false);
});

test('statusText: the main amount for each period, the second amount and the pulse', () => {
  const sum = summary();
  const expected = { month: '$9.50', week: '$3.00', day: '$1.20', hour: '$0.15', session: '$0.42' };
  for (const [period, text] of Object.entries(expected)) assert.equal(s.statusText(sum, cfg({ statusBarPeriod: period }), true), text, period);
  assert.equal(s.statusText(sum, cfg({ statusBarPeriod: 'session' }), false), '$0.00', 'no live session: 0');
  assert.equal(s.statusText(sum, cfg({ statusBarSecondPeriod: 'day' }), false), '$1.20 · $9.50');
  assert.equal(s.statusText(sum, cfg({ statusBarSecondPeriod: 'month' }), false), '$9.50', 'same as the main period: shown once');
  assert.equal(s.statusText(sum, cfg({ statusBarLamps: false }), true), '$(pulse) $9.50');
  assert.equal(s.statusText(sum, cfg({ statusBarLamps: true }), true), '$9.50', 'the lamps replace the pulse');
  assert.equal(s.statusText(summary({ monthCredits: 123456 }), cfg(), false), '$1,235', 'cents dropped from $100');
});

test('statusBackground follows the budget level; colorBy off never colours', () => {
  const c = cfg();
  const level = (/** @type {number} */ month, /** @type {Record<string, any>} */ over = {}) => computeStatus(summary({ monthCredits: month }), toBudget({ ...c, ...over }), new Date(NOW));
  assert.equal(s.statusBackground(level(100)), undefined);
  assert.equal(s.statusBackground(level(1425)), 'statusBarItem.warningBackground', '75%');
  assert.equal(s.statusBackground(level(1900)), 'statusBarItem.errorBackground', '100%');
  assert.equal(s.statusBackground(level(5000, { colorBy: 'off' })), undefined);
});

test('statusLabel reads amounts and state in words', () => {
  const sum = summary();
  const st = computeStatus(sum, toBudget(cfg()), new Date(NOW));
  const label = s.statusLabel(sum, st, cfg({ statusBarSecondPeriod: 'day' }), true);
  assert.match(label, /\$1\.20 today, \$9\.50 this month/);
  assert.match(label, /50 percent of the monthly budget used/);
  assert.match(label, /session is running/);
  assert.doesNotMatch(label, /\$\(/, 'no icon syntax');
});

test('tooltip: rows, escaping of database text, and the context warning follows warnContextTokens (QA-20, UX-17)', () => {
  const c = cfg();
  const sum = summary({}, { model: 'evil *model* [x](command:foo)', contextTokens: 250000 });
  const st = computeStatus(sum, toBudget(c), new Date(NOW));
  const md = s.tooltipMarkdown(sum, st, c, true);
  for (const row of ['Last hour', 'Today', 'Last 7 days', 'This month', 'Remaining', 'Forecast', '$(pulse) Live session']) assert.ok(md.includes(row), row);
  assert.ok(md.includes('evil \\*model\\* \\[x\\]\\(command:foo\\)'), 'markdown in the model name is escaped');
  assert.doesNotMatch(md, /Context of/, 'default 400K: 250K is not warned about');
  assert.match(s.tooltipMarkdown(sum, st, cfg({ warnContextTokens: 200000 }), true), /Context of 250K tokens is above your 200K warning/);
  const big = summary({}, { contextTokens: 900000 });
  assert.doesNotMatch(s.tooltipMarkdown(big, st, cfg({ warnContextTokens: 0 }), true), /Context of/, '0 turns the warning off');
  const over = summary({ monthCredits: 2500 });
  assert.match(s.tooltipMarkdown(over, computeStatus(over, toBudget(c), new Date(NOW)), c, false), /\| Over budget \| \$6\.00/);
  assert.match(s.tooltipMarkdown(summary({}, null), st, c, false), /_Click for actions and all metrics_$/);
});

test('hookProblem: missing, outdated, failing, elsewhere, ok', () => {
  assert.deepEqual(s.hookProblem(null, [], '/h'), { level: 'error', text: 'The Copilot CLI hook could not be checked.', fix: '' });
  const missing = s.hookProblem({ ...okHook, state: 'missing', reason: 'Not installed.' }, ['/other'], '/h');
  assert.equal(missing?.fix, 'install');
  assert.match(missing?.text || '', /installed in \/other, but settings are written to \/h/);
  assert.deepEqual(s.hookProblem({ ...okHook, state: 'outdated', reason: 'Old.' }, [], '/h'), { level: 'warning', text: 'Old.', fix: 'update' });
  assert.deepEqual(s.hookProblem({ ...okHook, state: 'failing', reason: 'Broken.' }, [], '/h'), { level: 'error', text: 'Broken.', fix: '' });
  assert.equal(s.hookProblem(okHook, ['/other'], '/h')?.level, 'warning');
  assert.equal(s.hookProblem(okHook, [], '/h'), null);
  assert.deepEqual(s.hookView(okHook, null), { installed: true, fix: '', level: 'ok', text: okHook.reason });
});

/** @param {Record<string, any>} c @param {Record<string, any>} [o] */
const lamps = (c, o = {}) => {
  const sum = o.summary || summary();
  return s.lampStates({ summary: sum, status: computeStatus(sum, toBudget(c), new Date(NOW)), cfg: c, live: o.live ?? true, now: NOW, pausedUntil: o.pausedUntil || 0, hook: o.hook === undefined ? okHook : o.hook, problem: o.problem || null, overrides: o.overrides, overridesFor: o.overridesFor });
};

test('lamps: budget colour, expensive settings, live session, labels', () => {
  const l = lamps(cfg());
  assert.equal(l.budget.color, 'ok');
  assert.equal(l.effort.color, 'off');
  assert.equal(l.live.color, 'live');
  assert.equal(l.stop.color, 'off');
  assert.equal(l.stop.tooltip, 'Hard stops are off');
  for (const m of Object.values(l)) assert.ok(m.label.length > m.tooltip.length && m.label.includes(m.tooltip), 'label carries the tooltip');
  const hot = lamps(cfg({ warnContextTokens: 100000 }), { summary: summary({ monthCredits: 1500 }, { effort: 'max' }) });
  assert.equal(hot.budget.color, 'warning');
  assert.match(hot.budget.label, /above the yellow limit/);
  assert.equal(hot.effort.color, 'warning');
  assert.match(hot.effort.tooltip, /reasoning effort is max, the most expensive setting; context is 120K tokens per call/);
  const idle = lamps(cfg(), { live: false });
  assert.equal(idle.live.color, 'off');
  assert.equal(idle.effort.color, 'off', 'a finished session has no expensive settings lamp');
});

/** Three live sessions; the latest is the cheap one. */
const several = () => {
  const sum = summary();
  const other = (/** @type {Record<string, any>} */ o) => ({ ...sum.lastSession, ...o });
  return { ...sum, liveSessions: [sum.lastSession, other({ id: 'sess-2', credits: 500, calls: 20, effort: 'max' }), other({ id: 'sess-3', credits: 8, calls: 3, contextTokens: 900000 })] };
};

test('DATA-14: the lamps and the hover cover every live session', () => {
  const sum = /** @type {any} */ (several());
  const l = lamps(cfg(), { summary: sum });
  assert.equal(l.live.tooltip, '3 live sessions: $5.50 · 30 calls');
  assert.equal(l.effort.color, 'warning');
  assert.equal(l.effort.tooltip, 'Live sessions: reasoning effort is max in 1 of 3 sessions, the most expensive setting; context is 900K tokens per call in 1 of 3 sessions');
  const st = computeStatus(sum, toBudget(cfg()), new Date(NOW));
  const md = s.tooltipMarkdown(sum, st, cfg(), true);
  assert.match(md, /\| \$\(pulse\) 3 live sessions \| \$5\.50 \| 550 \| 30 calls \|\n\| of it the latest \| \$0\.42 /);
  assert.match(md, /Live sessions: reasoning effort is max in 1 of 3 sessions/);
  const idle = s.tooltipMarkdown(sum, st, cfg(), false);
  assert.match(idle, /\| Last session \|/);
  assert.doesNotMatch(idle, /live sessions/i);
});

test('DATA-14: the session limit and the max-effort block are checked for every live session, each with its own lifts', () => {
  const on = cfg({ hardStopEnabled: true, hardStopSessionCredits: 100, hardStopMaxEffort: true });
  const sum = several();
  const reached = lamps(on, { summary: sum, overridesFor: () => noOverrides() });
  assert.equal(reached.stop.color, 'error');
  assert.match(reached.stop.tooltip, /reached \(another session, max effort in another session\)/);
  const lifted = lamps(on, { summary: sum, overridesFor: (/** @type {string} */ id) => ({ ...noOverrides(), session: id === 'sess-2' ? 2500 : null, effort: true }) });
  assert.equal(lifted.stop.color, 'warning');
  assert.match(lifted.stop.tooltip, /another session, allowed by Continue; max effort in another session, allowed by Continue/);
  assert.match(lamps(on, { summary: sum }).stop.tooltip, /armed/, 'no lifts known: only the latest session is judged');
});

test('DATA-2: the hover shows the forecast range, or that there is not enough data', () => {
  const sum = summary();
  const row = (/** @type {Date} */ now) => /\| Forecast .*/.exec(s.tooltipMarkdown(sum, computeStatus(sum, toBudget(cfg()), now), cfg(), false))?.[0];
  assert.match(String(row(new Date(2026, 11, 22, 12))), /^\| Forecast \| \$[\d.]+ \| [\d,]+ \| at month end, range \$[\d.]+ to \$[\d.]+ \|$/);
  assert.equal(row(new Date(2026, 11, 2, 12)), '| Forecast | — | — | not enough data yet |');
});

test('stop lamp: armed, paused, reached, and every hook health state', () => {
  const on = cfg({ hardStopEnabled: true, hardStopDailyCredits: 100 });
  const armed = lamps(cfg({ hardStopEnabled: true, hardStopDailyCredits: 5000 }));
  assert.equal(armed.stop.color, '');
  assert.match(armed.stop.tooltip, /armed \(Copilot CLI hook version 4\)/);
  const reached = lamps(on);
  assert.equal(reached.stop.color, 'error');
  assert.match(reached.stop.tooltip, /Hard stop reached \(daily\): Copilot CLI asks before the next prompt or tool call/);
  assert.match(lamps({ ...on, hardStopAskToContinue: false }).stop.tooltip, /blocks the next prompt or tool call/);
  const paused = lamps(on, { pausedUntil: NOW / 1000 + 3600 });
  assert.equal(paused.stop.color, 'warning');
  assert.equal(paused.stop.icon, 'debug-pause', 'paused differs by shape, not only colour');
  assert.match(paused.stop.tooltip, /paused until/);
  const noon = new Date(2026, 8, 15, 12).getTime();
  assert.equal(untilTime(noon / 1000 + 60, noon), new Date(noon + 60_000).toLocaleTimeString());
  assert.equal(untilTime(noon / 1000 + 86400, noon), new Date(noon + 86400_000).toLocaleString(), 'another day is named');

  const missing = lamps(on, { problem: { level: 'error', text: 'Not installed.', fix: 'install' } });
  assert.equal(missing.stop.color, 'error');
  assert.equal(missing.stop.command, 'copilotMeter.installHook');
  assert.equal(missing.stop.tooltip, 'Hard stops are not enforced: Not installed. Click to install the hook.');
  assert.match(missing.stop.label, /not enforced/);
  const failing = lamps(on, { problem: { level: 'error', text: 'Could not check usage.', fix: '' } });
  assert.equal(failing.stop.command, 'copilotMeter.showDetails');
  assert.match(failing.stop.tooltip, /not enforced: Could not check usage\.$/);
  const outdated = lamps(cfg({ hardStopEnabled: true, hardStopDailyCredits: 5000 }), { problem: { level: 'warning', text: 'Old.', fix: 'update' } });
  assert.equal(outdated.stop.color, 'warning');
  assert.match(outdated.stop.tooltip, /armed .*\. Warning: Old\. Click to update the hook\./);
  const unchecked = lamps(on, { hook: null, problem: s.hookProblem(null, [], '/h') });
  assert.match(unchecked.stop.tooltip, /could not be checked/);
  const off = lamps(cfg(), { problem: { level: 'error', text: 'Not installed.', fix: 'install' } });
  assert.equal(off.stop.color, 'off', 'hook problems do not matter while hard stops are off');
  assert.equal(off.stop.command, 'copilotMeter.showDetails');
});

test('Bug A: a limit lifted by "Allow" shows "allowed until", not red', () => {
  const on = cfg({ hardStopEnabled: true, hardStopDailyCredits: 100, hardStopSessionCredits: 40, hardStopMonthlyCredits: 900 });
  const all = { ...noOverrides(), session: 92, day: 170, month: 999999999999 };
  const l = lamps(on, { overrides: all });
  assert.equal(l.stop.color, 'warning');
  assert.equal(l.stop.tooltip, 'Hard stop reached (session, allowed until $0.92 in this session; daily, allowed until $1.70 today; monthly, allowed for the rest of this billing month)');
  // Only one limit lifted: the other still blocks.
  const partly = lamps(on, { overrides: { ...noOverrides(), day: 170 } });
  assert.equal(partly.stop.color, 'error');
  assert.match(partly.stop.tooltip, /reached \(session, monthly\).*Lifted: daily, allowed until \$1\.70 today/);
  // The allowance is spent: red again.
  assert.equal(lamps(on, { overrides: { ...all, day: 110 } }).stop.color, 'error');
  // Max effort lifted for the session.
  const scoped = lamps(on, { overrides: { ...all, sessionAll: true, dayOnlyHere: true, monthOnlyHere: true } });
  assert.match(scoped.stop.tooltip, /session, allowed .*in every session/);
  assert.match(scoped.stop.tooltip, /daily, allowed [^;]*, in this session only/);
  assert.match(scoped.stop.tooltip, /monthly, allowed [^;)]*, in this session only/);
  const effort = lamps(cfg({ hardStopEnabled: true, hardStopMaxEffort: true }), { summary: summary({}, { effort: 'max' }), overrides: { ...noOverrides(), effort: true } });
  assert.equal(effort.stop.color, 'warning');
  assert.match(effort.stop.tooltip, /max effort, allowed in this session/);
});

test('Bug A: "stopped" while the user chose Stop, also after the session stops being live', () => {
  const on = cfg({ hardStopEnabled: true, hardStopSessionCredits: 40 });
  const stopped = { ...noOverrides(), stopped: true };
  const l = lamps(on, { live: false, overrides: stopped });
  assert.equal(l.stop.color, 'error');
  assert.match(l.stop.tooltip, /Hard stop stopped the session \(session\): you chose Stop.*send it a new prompt to be asked again/);
  assert.match(l.stop.label, /hard stop lamp, stopped/);
  // A Stop holds only while a limit blocks (the hook checks it after finding a reached limit).
  assert.match(lamps(cfg({ hardStopEnabled: true, hardStopSessionCredits: 100 }), { overrides: stopped }).stop.tooltip, /armed/);
  // Without the stop file a finished session's limit is not reported (it is not live).
  assert.match(lamps(on, { live: false }).stop.tooltip, /armed/);
  const st = s.hardStopState({ cfg: on, summary: summary(), live: true, now: NOW, overrides: stopped });
  assert.deepEqual([st.state, st.blocking], ['stopped', ['session']]);
});

test('noStoreItem and failedItem: empty and error states of the item (UX-12, EXT-8)', () => {
  const empty = s.noStoreItem('/Users/me/.copilot/session-store.db');
  assert.equal(empty.text, '$(spend-guard-dollar) Set up');
  assert.match(empty.label, /no Copilot CLI data yet/);

  const first = s.failedItem(null, 'Busy.', NOW);
  assert.equal(first.text, '$(warning) Copilot Meter');
  assert.match(first.tooltip, /Could not read the usage data.*Busy\\\./);
  assert.match(first.tooltip, /command:copilotMeter\.showLog/);

  const good = { text: '$9.50', tooltip: 'TABLE', label: 'Copilot Meter: $9.50 this month.', background: 'statusBarItem.warningBackground', at: NOW - 60000 };
  const kept = s.failedItem(good, 'Busy.', NOW);
  assert.equal(kept.text, '$9.50 $(warning)', 'the last good amount stays');
  assert.equal(kept.background, good.background);
  assert.match(kept.tooltip, /Showing the values from .*TABLE$/s);
  assert.match(kept.label, /last refresh failed: Busy\./);
});

test('explainError turns common failures into sentences and keeps only one line', () => {
  assert.match(s.explainError(new Error('Parse error: no such table: main.assistant_usage_events')), /layout this version does not know/);
  assert.match(s.explainError('Error: database is locked'), /busy/);
  assert.equal(s.explainError(new Error('first line\nSELECT secret FROM x')), 'first line');
  assert.equal(s.explainError(''), 'Unknown error.');
});

test('a call dated in the future is not a live session', () => {
  assert.equal(s.isLive(summary({}, { lastAt: new Date(NOW + 60000).toISOString() }), NOW), false);
});

test('budget percentages are completed per cent, and small amounts keep their fraction', () => {
  const sum = summary({ monthCredits: 1899.9, dayCredits: 0.0004, hourCredits: 1.25 });
  const st = computeStatus(sum, toBudget(cfg()), new Date(NOW));
  const md = s.tooltipMarkdown(sum, st, cfg(), true);
  assert.match(md, /\| This month \| \$19\.00 \| 1,899\.9 \| 99% of 1,900 \|/);
  assert.match(md, /\| Today \| \$0\.00 \| 0\.0004 \|/);
  assert.match(md, /\| Last hour \| \$0\.01 \| 1\.25 \|/);
  assert.match(s.statusLabel(sum, st, cfg(), true), / 99 percent of/);
});

test('a session without a recorded price or context shows a dash, not zero', () => {
  const sum = summary({}, { credits: null, contextTokens: null });
  const st = computeStatus(sum, toBudget(cfg()), new Date(NOW));
  const md = s.tooltipMarkdown(sum, st, cfg(), true);
  assert.match(md, /Live session \| — \| — \| 7 calls/);
  assert.match(md, /context — /);
  assert.match(lamps(cfg(), { summary: sum }).live.tooltip, /Live session: — · 7 calls/);
});

test('5.4: a prompt over its limit shows as reached, lifted or stopped; the store alone does not tell', () => {
  const on = cfg({ hardStopEnabled: true, hardStopPromptCredits: 30, usdPerCredit: 0.01 });
  const over = { ...noOverrides(), promptOver: 35 };
  assert.match(lamps(on).stop.tooltip, /armed/);
  const red = lamps(on, { overrides: over }).stop;
  assert.equal(red.color, 'error');
  assert.equal(red.tooltip, 'Hard stop reached (prompt): Copilot CLI asks before the next tool call');
  const lifted = lamps(on, { overrides: { ...over, prompt: 55 } }).stop;
  assert.equal(lifted.color, 'warning');
  assert.equal(lifted.tooltip, 'Hard stop reached (prompt, allowed until $0.55 for this prompt)');
  assert.equal(lamps(on, { overrides: { ...over, promptOver: 56, prompt: 55 } }).stop.color, 'error', 'the lift is spent');
  const stopped = lamps(on, { live: false, overrides: { ...over, stopped: true } }).stop;
  assert.equal(stopped.color, 'error');
  assert.equal(stopped.tooltip, 'Hard stop stopped the session (prompt): you chose Stop or did not answer in time, so Copilot CLI blocks tool calls until you send this session a new prompt');
  assert.match(lamps(cfg({ hardStopEnabled: true, hardStopSessionCredits: 1000 }), { overrides: over }).stop.tooltip, /armed/, 'the limit was turned off meanwhile');
});

test('hard stops without any limit are not called armed', () => {
  const none = { hardStopEnabled: true, hardStopPromptCredits: 0, hardStopSessionCredits: 0, hardStopDailyCredits: 0, hardStopMonthlyCredits: 0, hardStopMaxEffort: false };
  const l = lamps(cfg(none)).stop;
  assert.equal(l.color, 'off');
  assert.equal(l.tooltip, 'Hard stops are on, but no limit is set');
  assert.match(lamps(cfg({ ...none, hardStopMaxEffort: true })).stop.tooltip, /armed/);
  assert.match(lamps(cfg({ ...none, hardStopPromptCredits: 5 })).stop.tooltip, /armed/);
  assert.match(lamps(cfg(none), { problem: { level: 'error', text: 'Not installed.', fix: 'install' } }).stop.tooltip, /not enforced/);
});

test('missing prices: amounts are partial, percentages a lower bound, and there is no forecast', () => {
  const c = cfg({ statusBarSecondPeriod: 'day' });
  const sum = summary({ pricing: { month: 'partial', week: 'complete', day: 'unknown', hour: 'complete' } }, { pricedCalls: 5 });
  const st = computeStatus(sum, toBudget(c), new Date(NOW));
  assert.equal(s.statusText(sum, c, true), '— · $9.50 (partial)');
  assert.equal(s.statusText(sum, cfg({ statusBarPeriod: 'session' }), true), '$0.42 (partial)');
  assert.equal(s.statusText(summary({}, { credits: null }), cfg({ statusBarPeriod: 'session' }), true), '—');
  assert.match(s.statusLabel(sum, st, c, true), /At least 50 percent/);
  const md = s.tooltipMarkdown(sum, st, c, true);
  assert.match(md, /\| Today \| — \| — \| no recorded prices \|/);
  assert.match(md, /\| This month \| \$9\.50 \(partial\) \| 950 \| at least 50% of/);
  assert.match(md, /\| Remaining \| — \|.*\n\| Forecast \| — \|/);
  assert.match(md, /7 calls · partial cost \(5 of 7 calls priced\)/);
  const lamps = s.lampStates({ summary: sum, status: st, cfg: c, live: true, now: NOW, hook: okHook, problem: null });
  assert.match(lamps.budget.tooltip, /at least 50% of the month used .*recorded costs only/);
  assert.match(lamps.live.tooltip, /partial cost/);
});
