'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const stats = require('../stats');
const usage = require('../usage');
const hook = require('../hook/token-alert');
const { budgetFrom, periodStart } = require('../cli-report');
const { query } = require('./helpers');

const { billingCycle, cycleDays, computeStatus, toBudget, forecast, insights, isoWeek, calendarDaysBetween } = stats;

/**
 * Runs fn with process.env.TZ set to tz (Node re-reads TZ when it changes) and restores it.
 * @template T
 * @param {string} tz
 * @param {() => T} fn
 * @returns {T}
 */
function withTZ(tz, fn) {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
}

/** Local date-time; month is 1-based. @param {number} y @param {number} m @param {number} d */
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min);
const daysInMonth = (/** @type {number} */ y, /** @type {number} */ m) => new Date(y, m, 0).getDate();

/**
 * The hook's day arithmetic (hook/token-alert.sh, "Linear projection"), ported literally:
 * dom = day of month - (start - 1), wrapped by the length of the month that contains
 * (today - (start - 1) days).
 * @param {number} startDay @param {number} y @param {number} m @param {number} d
 */
function hookModel(startDay, y, m, d) {
  const shift = startDay - 1;
  const shifted = new Date(y, m - 1, d - shift, 12);
  const dim = daysInMonth(shifted.getFullYear(), shifted.getMonth() + 1);
  let dom = d - shift;
  if (dom < 1) dom += dim;
  return { dom, dim };
}

const BUDGET = { monthlyBudget: 1900, workdays: 21 };

test('usage.js re-exports the functions moved to stats.js', () => {
  assert.equal(usage.computeStatus, stats.computeStatus);
  assert.equal(usage.billingCycle, stats.billingCycle);
  assert.equal(usage.insights, stats.insights);
});

// ---------------------------------------------------------------- QA-1 / roadmap 0.11

test('QA-1: toBudget maps billingCycleStartDay to cycleStartDay', () => {
  const b = toBudget({ monthlyBudget: 1900, workdays: 21, billingCycleStartDay: 15, colorBy: 'day', warningAtPercent: 80, errorAtPercent: 95 });
  assert.deepEqual(b, { monthlyBudget: 1900, workdays: 21, cycleStartDay: 15, colorBy: 'day', warningAtPercent: 80, errorAtPercent: 95 });
});

test('QA-1: the extension config honours the cycle start day in the forecast', () => {
  const cfg = { monthlyBudget: 1900, workdays: 21, billingCycleStartDay: 15, colorBy: 'month' };
  const now = at(2026, 12, 22, 18);
  const s = computeStatus({ monthCredits: 150, dayCredits: 0, weekCredits: 150 }, toBudget(cfg), now);
  assert.equal(s.cycleDay, 8); // 15 December is day 1
  assert.equal(s.cycleLength, 31);
  const day1 = computeStatus({ monthCredits: 150, dayCredits: 0 }, toBudget({ ...cfg, billingCycleStartDay: 1 }), now);
  assert.equal(day1.cycleDay, 22);
  assert.notEqual(s.forecastCredits, day1.forecastCredits);
});

test('QA-1: every computeStatus call in extension.js passes toBudget(cfg)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
  const calls = src.match(/computeStatus\([^)]*\)?[^)]*\)/g) || [];
  assert.ok(calls.length >= 2, 'expected the status bar and the details view to call computeStatus');
  for (const c of calls) assert.match(c, /computeStatus\(\s*\w+\s*,\s*toBudget\(cfg\)/, c);
});

// ---------------------------------------------------------------- billing cycle (DATA-11, QA-16)

test('billingCycle: start days 1, 15, 28 and normalisation of odd input', () => {
  for (const tz of ['UTC', 'Europe/Sofia']) {
    withTZ(tz, () => {
      assert.deepEqual(billingCycle(1, at(2026, 3, 1, 0, 0)), { start: at(2026, 3, 1, 0), end: at(2026, 4, 1, 0) });
      assert.deepEqual(billingCycle(15, at(2026, 3, 14, 23, 59)), { start: at(2026, 2, 15, 0), end: at(2026, 3, 15, 0) });
      assert.deepEqual(billingCycle(15, at(2026, 3, 15, 0, 0)), { start: at(2026, 3, 15, 0), end: at(2026, 4, 15, 0) });
      assert.deepEqual(billingCycle(28, at(2027, 1, 5)), { start: at(2026, 12, 28, 0), end: at(2027, 1, 28, 0) });
      // Leap February.
      assert.equal(cycleDays(28, at(2028, 3, 10)).length, 29);
      assert.equal(cycleDays(1, at(2028, 2, 29)).length, 29);
      assert.equal(cycleDays(1, at(2027, 2, 28)).length, 28);
      for (const odd of [0, -3, 'x', NaN, undefined, 1.9]) assert.deepEqual(billingCycle(/** @type {any} */ (odd), at(2026, 5, 9)), billingCycle(1, at(2026, 5, 9)), String(odd));
      assert.deepEqual(billingCycle('15', at(2026, 5, 9)), billingCycle(15, at(2026, 5, 9)));
      assert.deepEqual(billingCycle(31, at(2026, 5, 9)), billingCycle(28, at(2026, 5, 9)));
    });
  }
});

test('cycleDays: first and last day of a cycle, month lengths 28-31', () => {
  for (const tz of ['UTC', 'Europe/Sofia']) {
    withTZ(tz, () => {
      for (const [y, m, len] of [[2027, 2, 28], [2028, 2, 29], [2026, 4, 30], [2026, 12, 31]]) {
        const first = cycleDays(1, at(y, m, 1, 0, 0));
        assert.equal(first.day, 1);
        assert.equal(first.length, len);
        assert.equal(first.remaining, len - 1);
        const last = cycleDays(1, at(y, m, len, 23, 59));
        assert.equal(last.day, len);
        assert.equal(last.remaining, 0);
      }
      // Day 15: the last day is the 14th of the next month.
      const c = cycleDays(15, at(2026, 3, 14, 23, 30));
      assert.equal(c.day, 28);
      assert.equal(c.length, 28);
      assert.equal(calendarDaysBetween(at(2026, 3, 29, 0, 30), at(2026, 3, 30, 0, 30)), 1);
    });
  }
});

test('QA-16: day counts across the Europe/Sofia DST changes follow the calendar', () => {
  withTZ('Europe/Sofia', () => {
    // Autumn change on 25 October 2026: no hour of the 26th counts as the 27th.
    assert.equal(cycleDays(1, at(2026, 10, 26, 22, 30)).day, 26);
    assert.equal(cycleDays(1, at(2026, 10, 26, 23, 30)).day, 26);
    // Spring change on 29 March 2026: the first hour of the 30th is the 30th.
    assert.equal(cycleDays(1, at(2026, 3, 30, 0, 30)).day, 30);
    assert.equal(cycleDays(1, at(2026, 3, 30, 1, 30)).day, 30);
    // DATA-11 example: cycle day 28, 30 March 2026 00:30 is day 3 (28, 29, 30 March).
    assert.equal(cycleDays(28, at(2026, 3, 30, 0, 30)).day, 3);
    const s = { monthCredits: 100, dayCredits: 0, weekCredits: 100 };
    assert.equal(computeStatus(s, BUDGET, at(2026, 10, 26, 22, 30)).forecastCredits, computeStatus(s, BUDGET, at(2026, 10, 26, 23, 30)).forecastCredits);
    assert.equal(computeStatus(s, BUDGET, at(2026, 3, 30, 0, 30)).forecastCredits, computeStatus(s, BUDGET, at(2026, 3, 30, 1, 30)).forecastCredits);
  });
});

test('DATA-11: cycle day and length agree with the hook for every day of 2026-2028 at 00:30 and 23:30', () => {
  for (const tz of ['UTC', 'Europe/Sofia']) {
    withTZ(tz, () => {
      let cases = 0;
      for (const startDay of [1, 15, 28]) {
        for (let t = at(2026, 1, 1); t.getFullYear() < 2029; t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, 12)) {
          const [y, m, d] = [t.getFullYear(), t.getMonth() + 1, t.getDate()];
          const hook = hookModel(startDay, y, m, d);
          for (const [h, min] of [[0, 0], [0, 30], [23, 30], [23, 59]]) {
            const c = cycleDays(startDay, at(y, m, d, h, min));
            assert.equal(c.day, hook.dom, `${tz} start ${startDay} ${y}-${m}-${d} ${h}:${min}`);
            assert.equal(c.length, hook.dim, `${tz} start ${startDay} ${y}-${m}-${d}`);
            cases++;
          }
        }
      }
      assert.equal(cases, 3 * 1096 * 4);
    });
  }
});

test('DATA-11: the hook model matches the hook\'s own BSD date arithmetic', { skip: process.platform !== 'darwin' && 'needs the BSD date of macOS' }, () => {
  /** @type {string[]} */
  const lines = [];
  for (const startDay of [1, 15, 28]) {
    for (let y = 2026; y <= 2028; y++) {
      for (let m = 1; m <= 12; m++) {
        const dim = daysInMonth(y, m);
        for (const d of new Set([1, Math.max(1, startDay - 1), startDay, Math.min(dim, startDay + 1), dim])) lines.push(`${startDay} ${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
      }
    }
  }
  // Mirrors hook/token-alert.sh: dom=$(( 10#$(date +%d) - shift_days )); dim=$(date -v-Nd -v+1m -v1d -v-1d +%d); wrap.
  const script = `while read -r sd ts; do
    shift_days=$(( sd - 1 ))
    dom=$(( 10#$(date -j -f '%Y-%m-%d %H:%M' "$ts 12:00" +%d) - shift_days ))
    dim=$(date -j -v-"$shift_days"d -v+1m -v1d -v-1d -f '%Y-%m-%d %H:%M' "$ts 12:00" +%d)
    dim=$(( 10#$dim ))
    (( dom < 1 )) && dom=$(( dom + dim ))
    echo "$sd $ts $dom $dim"
  done`;
  const r = spawnSync('/bin/bash', ['-c', script], { input: lines.join('\n') + '\n', encoding: 'utf8', env: { ...process.env, TZ: 'Europe/Sofia' } });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim().split('\n');
  assert.equal(out.length, lines.length);
  for (const row of out) {
    const [sd, ts, dom, dim] = row.split(' ');
    const [y, m, d] = ts.split('-').map(Number);
    const c = withTZ('Europe/Sofia', () => cycleDays(Number(sd), at(y, m, d)));
    assert.deepEqual([c.day, c.length], [Number(dom), Number(dim)], row);
  }
});

/** [zone, [year, month, day, hour, minute]] around month ends, New Year, a leap day and both daylight-saving changes. */
const TRICKY = /** @type {Array<[string, [number, number, number, number, number]]>} */ ([
  ['Europe/Sofia', [2026, 3, 29, 2, 30]], ['Europe/Sofia', [2026, 3, 30, 0, 30]], ['Europe/Sofia', [2026, 10, 25, 3, 30]], ['Europe/Sofia', [2026, 10, 26, 23, 30]],
  ['America/Los_Angeles', [2026, 3, 8, 1, 30]], ['Pacific/Kiritimati', [2027, 1, 1, 0, 0]],
  ['UTC', [2028, 2, 29, 23, 59]], ['UTC', [2027, 1, 14, 23, 59]], ['UTC', [2027, 1, 15, 0, 0]],
]);

/** Runs fn for every tricky time in its zone and cycle start days 1, 15 and 28. @param {(now: Date, startDay: number, what: string) => void} fn */
function eachTricky(fn) {
  for (const [tz, [y, m, d, h, min]] of TRICKY) {
    for (const startDay of [1, 15, 28]) withTZ(tz, () => fn(at(y, m, d, h, min), startDay, `${tz} ${y}-${m}-${d} ${h}:${min} start ${startDay}`));
  }
}

test('2.8: the extension, the command line and the Node hook agree on the billing cycle', () => {
  eachTricky((now, startDay, what) => {
    const h = hook.periods(now, startDay);
    const c = cycleDays(toBudget({ billingCycleStartDay: startDay }).cycleStartDay, now);
    assert.equal(h.monthStart, c.start.toISOString().slice(0, 19), what);
    assert.deepEqual([h.dayOfCycle, h.daysInMonth], [c.day, c.length], what);
    assert.deepEqual(periodStart('month', budgetFrom({ TOKEN_ALERT_CYCLE_START_DAY: startDay }).cycleStartDay, now), c.start, what);
  });
});

test('2.8: the extension and the command line agree on the forecast', () => {
  const spend = { monthCredits: 700, dayCredits: 50, weekCredits: 300 };
  eachTricky((now, startDay, what) => {
    const ext = computeStatus(spend, toBudget({ ...BUDGET, billingCycleStartDay: startDay }), now);
    assert.deepEqual(computeStatus(spend, budgetFrom({ TOKEN_ALERT_CYCLE_START_DAY: startDay }), now), { ...ext }, what);
  });
});

// The hook still projects over calendar days (its summary()), so this fails until the hook uses the
// working-day estimator of forecast().
test('2.8: the Node hook agrees on the forecast', { todo: 'the hook has its own calendar-day projection' }, () => {
  const now = at(2026, 12, 7, 9); // Monday
  const p = hook.periods(now, 1);
  const u = { ...p, month: 361.9, day: 0, dayCalls: 0 };
  const cfg = { monthlyBudget: 1900, workdays: 21, hardStop: false };
  const text = hook.Hook.prototype.summary.call(/** @type {any} */ ({ cfg, usd: () => '', sessionId: '' }), /** @type {any} */ (u));
  const expected = computeStatus({ monthCredits: 361.9, dayCredits: 0 }, BUDGET, now).forecastCredits;
  assert.equal(Number((/^Forecast: ~([\d,]+)/m.exec(text) || [])[1]?.replace(/,/g, '')), Math.round(expected));
});

// ---------------------------------------------------------------- daily budget (QA-15)

test('QA-15: the daily budget is unrounded and thresholds use the real value', () => {
  const s = computeStatus({ monthCredits: 0, dayCredits: 90 }, BUDGET, at(2026, 12, 22));
  assert.equal(s.dayBudget, 1900 / 21);
  assert.ok(s.dayPct < 100 && s.dayPct > 99.4);
  const exact = computeStatus({ monthCredits: 1900, dayCredits: 0 }, { ...BUDGET, colorBy: 'month' }, at(2026, 12, 22));
  assert.equal(exact.level, 'error');
  const below = computeStatus({ monthCredits: 1899.99, dayCredits: 0 }, BUDGET, at(2026, 12, 22));
  assert.equal(below.level, 'warning');
  const warnEdge = computeStatus({ monthCredits: 1425, dayCredits: 0 }, BUDGET, at(2026, 12, 22));
  assert.equal(warnEdge.level, 'warning');
  const day = computeStatus({ monthCredits: 0, dayCredits: 1900 / 21 }, { ...BUDGET, colorBy: 'day' }, at(2026, 12, 22));
  assert.equal(day.level, 'error');
});

test('QA-15: zero, tiny and unusable budgets do not divide by zero', () => {
  const now = at(2026, 12, 22);
  const summary = { monthCredits: 5, dayCredits: 5, weekCredits: 5 };
  for (const budget of [
    { monthlyBudget: 0, workdays: 21 },
    { monthlyBudget: 10, workdays: 0 },
    { monthlyBudget: -5, workdays: 21 },
    { monthlyBudget: /** @type {any} */ ('abc'), workdays: /** @type {any} */ (undefined) },
  ]) {
    const s = computeStatus(summary, budget, now);
    for (const k of ['dayBudget', 'dayPct', 'monthPct', 'forecastCredits', 'forecastLowCredits', 'forecastHighCredits', 'overBudgetCredits']) {
      assert.ok(Number.isFinite(/** @type {any} */ (s)[k]), `${JSON.stringify(budget)} ${k}`);
    }
    assert.equal(s.level, 'ok');
  }
  const tiny = computeStatus({ monthCredits: 0, dayCredits: 0.5 }, { monthlyBudget: 10, workdays: 21 }, now);
  assert.equal(tiny.dayBudget, 10 / 21);
  assert.ok(Math.abs(tiny.dayPct - 105) < 1e-9);
  const strings = computeStatus({ monthCredits: 950, dayCredits: 0 }, /** @type {any} */ ({ monthlyBudget: '1900', workdays: '21', cycleStartDay: '15' }), now);
  assert.equal(strings.monthPct, 50);
  assert.equal(strings.cycleDay, 8);
});

// ---------------------------------------------------------------- forecast (DATA-2)

/**
 * Status for an on-plan user in December 2026 (cycle day 1): spends exactly the daily budget on
 * every weekday by 17:00 and nothing at weekends.
 * @param {number} day Day of the month. @param {number} hour
 */
function onPlan(day, hour) {
  const rate = 1900 / 21;
  let month = 0;
  let today = 0;
  let week = 0;
  const now = at(2026, 12, day, hour);
  for (let d = 1; d <= day; d++) {
    const w = at(2026, 12, d).getDay();
    const spend = w >= 1 && w <= 5 && (d < day || hour >= 17) ? rate : 0;
    month += spend;
    if (d === day) today = spend;
    if (d > day - 7) week += spend;
  }
  // The six days before 1 December (in November) had the same pattern.
  for (let d = day - 6; d < 1; d++) {
    const w = at(2026, 12, d).getDay();
    if (w >= 1 && w <= 5) week += rate;
  }
  return computeStatus({ monthCredits: month, dayCredits: today, weekCredits: week }, BUDGET, now);
}

test('DATA-2: an on-plan user gets the same forecast every day, weekends included', () => {
  withTZ('Europe/Sofia', () => {
    const expected = 23 * (1900 / 21); // 23 weekdays in December 2026
    for (let day = 3; day <= 31; day++) {
      for (const hour of [9, 18]) {
        const s = onPlan(day, hour);
        assert.ok(Math.abs(s.forecastCredits - expected) < 1e-6, `Dec ${day} ${hour}:00 -> ${s.forecastCredits}`);
        assert.equal(s.forecastInsufficientData, false, `Dec ${day}`);
        assert.ok(s.forecastLowCredits <= s.forecastCredits && s.forecastCredits <= s.forecastHighCredits);
      }
    }
    // The range narrows as the cycle progresses and closes on the last day.
    const mid = onPlan(15, 18);
    const end = onPlan(31, 18);
    assert.ok(end.forecastHighCredits - end.forecastLowCredits < mid.forecastHighCredits - mid.forecastLowCredits);
    assert.ok(Math.abs(end.forecastHighCredits - expected) < expected * 0.06);
    assert.equal(end.workdaysInCycle, 23);
  });
});

test('DATA-2: Friday evening and Monday morning agree (old rule: 2,805 vs 1,603)', () => {
  const fri = onPlan(4, 18);
  const mon = onPlan(7, 9);
  assert.ok(Math.abs(fri.forecastCredits - mon.forecastCredits) < 1e-6);
});

test('DATA-2: too little data is flagged, and the current day is not counted as complete', () => {
  // Tuesday 1 December 2026 09:00, 10 credits: nothing complete yet.
  const d1 = computeStatus({ monthCredits: 10, dayCredits: 10, weekCredits: 10 }, BUDGET, at(2026, 12, 1, 9));
  assert.equal(d1.forecastInsufficientData, true);
  assert.equal(d1.workdaysElapsed, 0);
  // Wednesday: one complete working day, still flagged. Thursday: two, not flagged.
  assert.equal(computeStatus({ monthCredits: 90, dayCredits: 0 }, BUDGET, at(2026, 12, 2, 9)).forecastInsufficientData, true);
  assert.equal(computeStatus({ monthCredits: 180, dayCredits: 0 }, BUDGET, at(2026, 12, 3, 9)).forecastInsufficientData, false);
  // A cycle that starts on Saturday has no complete working day until Tuesday.
  const sat = computeStatus({ monthCredits: 0, dayCredits: 0 }, { ...BUDGET, cycleStartDay: 1 }, at(2026, 8, 2, 12));
  assert.equal(sat.forecastInsufficientData, true);
  assert.equal(sat.forecastCredits, 0);
  // Spend today above the run rate counts in full; below it, the rest of the day is expected.
  const c = cycleDays(1, at(2026, 12, 10, 12));
  assert.equal(forecast({ monthCredits: 700, dayCredits: 0 }, c).point, 700 + 100 + 100 * c.workdaysAfter);
  assert.equal(forecast({ monthCredits: 1000, dayCredits: 300 }, c).point, 1000 + 100 * c.workdaysAfter);
});

test('DATA-2: the trailing seven-day rate widens the range after a change of pace', () => {
  // 7 working days at 10 credits, then the last 5 at 300 credits: the cycle rate lags the change.
  const now = at(2026, 12, 17, 9); // Thursday, 12 working days complete
  const c = cycleDays(1, now);
  assert.equal(c.workdaysBefore, 12);
  const before = 7 * 10 + 5 * 300;
  const withWeek = forecast({ monthCredits: before, dayCredits: 0, weekCredits: 4 * 300 }, c);
  const without = forecast({ monthCredits: before, dayCredits: 0 }, c);
  assert.equal(withWeek.point, without.point);
  assert.ok(withWeek.high > without.high);
  assert.ok(withWeek.high >= before + 300 * (c.workdaysAfter + 1));
  assert.ok(withWeek.low >= before);
});

test('DATA-2: the forecast is never below the spend so far', () => {
  const s = computeStatus({ monthCredits: 500, dayCredits: 500, weekCredits: 500 }, BUDGET, at(2026, 12, 31, 23));
  assert.ok(s.forecastLowCredits >= 500 && s.forecastCredits >= 500);
});

// ---------------------------------------------------------------- ISO week (DATA-13)

test('DATA-13: isoWeek around New Year and mid-December', () => {
  for (const tz of ['UTC', 'Europe/Sofia', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
    withTZ(tz, () => {
      assert.equal(isoWeek(at(2026, 12, 14)).label, '2026-W51');
      for (let d = 28; d <= 31; d++) assert.equal(isoWeek(at(2026, 12, d, 0, 30)).label, '2026-W53', `Dec ${d}`);
      for (let d = 1; d <= 3; d++) assert.equal(isoWeek(at(2027, 1, d, 23, 30)).label, '2026-W53', `Jan ${d}`);
      assert.equal(isoWeek(at(2027, 1, 4, 0, 0)).label, '2027-W01');
      assert.equal(isoWeek(at(2025, 12, 29)).label, '2026-W01');
      assert.equal(isoWeek(at(2024, 12, 30)).label, '2025-W01');
      assert.equal(isoWeek(at(2021, 1, 3)).label, '2020-W53');
      assert.equal(isoWeek(at(2028, 1, 1)).label, '2027-W52');
      assert.equal(isoWeek(at(2028, 1, 3)).label, '2028-W01');
      assert.deepEqual(isoWeek(at(2026, 7, 1)), { year: 2026, week: 27, label: '2026-W27' });
    });
  }
});

test('DATA-13: isoWeek agrees with SQLite strftime(%G-W%V) for every day of 2025-2028', () => {
  const sql = `WITH RECURSIVE d(x) AS (SELECT '2025-01-01' UNION ALL SELECT date(x, '+1 day') FROM d WHERE x < '2028-12-31')
    SELECT x AS day, strftime('%G-W%V', x) AS label FROM d`;
  // The SQLite in every supported Node knows %G and %V (3.46 or later).
  const rows = query(':memory:', sql);
  assert.equal(rows.length, 4 * 365 + 1);
  for (const { day, label } of rows) {
    const [y, m, d] = day.split('-').map(Number);
    assert.equal(isoWeek(at(y, m, d)).label, label, day);
  }
});

// ---------------------------------------------------------------- insights (DATA-3)

/** A Details object with the shapes insights() reads. */
function details(over = {}) {
  return /** @type {any} */ ({
    totals: { credits: 1000, calls: 6260, prompts: 100, avgContext: 313000, inputTokens: 1e9 },
    percentiles: {},
    byEffort: [
      { effort: 'max', calls: 100, credits: 950, avgContext: 339045, reasoningTokens: 1e6 },
      { effort: 'high', calls: 100, credits: 50, avgContext: 136441, reasoningTokens: 0 },
    ],
    byInitiator: [{ initiator: 'sub-agent', calls: 113235, credits: 720 }],
    byTokenType: [
      { tokenType: 'cache_read', tokens: 6e8, credits: 428 },
      { tokenType: 'cache_write', tokens: 1e8, credits: 386 },
      { tokenType: 'output', tokens: 2e7, credits: 186 },
    ],
    byContext: [{ bucket: 5, calls: 10, credits: 567 }],
    ...over,
  });
}

test('DATA-3: insights state shares, not causes', () => {
  const notes = insights(details());
  const text = notes.join('\n');
  assert.match(text, /reasoning effort "max" account for 95% of the cost \(100 calls\)/);
  assert.match(text, /not what a lower effort would save/);
  // 1e6 reasoning tokens at 186 credits / 2e7 output tokens = 9.3 credits = 1% of 1000.
  assert.match(text, /reasoning tokens, priced at the output rate, are 1% of the cost/);
  assert.match(text, /339K tokens of context against 136K/);
  assert.doesNotMatch(text, /cuts this the most/);
  assert.doesNotMatch(text, /context keeps changing/);
  assert.doesNotMatch(text, /resends its own context/);
  assert.match(text, /Sub-agent calls account for 72% of the cost \(113,235 calls\)\. Fewer or narrower sub-agents may reduce it\./);
  assert.match(text, /Cache writes are 39% of the cost for 10% of the input tokens\.$/m);
  assert.match(text, /average call sends 313K tokens/);
  assert.match(text, /more than 400K tokens of context are 57% of the cost/);
});

test('DATA-3: calls per prompt uses the median when the details provide it', () => {
  const withMedian = insights(details({ percentiles: { callsPerPromptP50: 4, callsPerPromptP90: 107 } })).join('\n');
  assert.match(withMedian, /The median prompt triggers 4 model calls; one prompt in ten triggers 107 or more\./);
  assert.doesNotMatch(withMedian, /on average/);
  const mean = insights(details()).join('\n');
  assert.match(mean, /Prompts trigger 63 model calls on average \(the mean;/);
  // Median and P90 both below the threshold: no sentence.
  assert.doesNotMatch(insights(details({ percentiles: { callsPerPromptP50: 2, callsPerPromptP90: 9 } })).join('\n'), /prompt/i);
});

test('DATA-3: the cold-start note appears only when the details carry cold-start data', () => {
  const text = insights(details({ coldStarts: { calls: 3465, credits: 292 } })).join('\n');
  assert.match(text, /3,465 calls that read less than 10% of their input from the cache \(a new sub-agent or an expired cache\) account for 29% of the cost\./);
});

test('DATA-3: insights is pure and tolerates empty or partial details', () => {
  const d = details();
  const copy = JSON.parse(JSON.stringify(d));
  assert.deepEqual(insights(d), insights(d));
  assert.deepEqual(d, copy);
  assert.deepEqual(insights(/** @type {any} */ ({ totals: {} })), []);
  assert.deepEqual(insights(/** @type {any} */ ({ totals: { credits: 0 } })), []);
  assert.deepEqual(insights(/** @type {any} */ ({ totals: { credits: 10 } })), []);
  const small = insights(details({ byEffort: [{ effort: 'max', calls: 1, credits: 100 }], byInitiator: [], byTokenType: [], byContext: [], totals: { credits: 1000, calls: 10, prompts: 10, avgContext: 1000 } }));
  assert.deepEqual(small, []);
});
