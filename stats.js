// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Pure budget and statistics logic: billing cycle, calendar arithmetic, budget status, forecast,
 * ISO weeks and the plain-language insights. No I/O and no vscode API, so the extension, the CLI
 * and (later) a Node port of the hook can share one implementation, and it can be tested with
 * fixed dates.
 *
 * All calendar maths works on local calendar dates (year, month, day), never on elapsed
 * milliseconds, so daylight-saving changes cannot shift a day count.
 */

const DAY_MS = 86400000;

/**
 * Number of the local calendar day of `d` on a continuous scale (days since 1970-01-01 as a
 * calendar date). Differences between two values are exact calendar-day differences, whatever
 * the time of day or a daylight-saving change in between.
 * @param {Date} d
 * @returns {number}
 */
function dayNumber(d) {
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

/**
 * Calendar days from the local date of `a` to the local date of `b` (0 when the same day).
 * @param {Date} a
 * @param {Date} b
 * @returns {number}
 */
function calendarDaysBetween(a, b) {
  return dayNumber(b) - dayNumber(a);
}

/**
 * Whether the local date of `d` is a working day (Monday to Friday).
 * @param {Date} d
 */
function isWorkday(d) {
  const w = d.getDay();
  return w >= 1 && w <= 5;
}

/**
 * Monday-to-Friday days in the half-open range of calendar day numbers [from, to).
 * @param {number} from Value of dayNumber().
 * @param {number} to Value of dayNumber().
 * @returns {number}
 */
function workdaysInRange(from, to) {
  let n = 0;
  for (let k = from; k < to; k++) {
    // 1970-01-01 (day 0) was a Thursday: (k + 4) % 7 is the weekday, 0 = Sunday.
    const w = (((k + 4) % 7) + 7) % 7;
    if (w >= 1 && w <= 5) n++;
  }
  return n;
}

/**
 * Normalises a billing cycle start day to an integer 1-28 (1 for anything unusable).
 * @param {unknown} startDay
 */
function normalizeStartDay(startDay) {
  return Math.min(28, Math.max(1, Math.floor(Number(startDay) || 1)));
}

/**
 * Start and end of the billing month that contains `now`, in local time. The start is local
 * midnight of the start day; the end is local midnight of the start day one month later
 * (exclusive).
 * @param {number|string} [startDay] Day of the month the billing cycle starts on (1-28).
 * @param {Date} [now]
 * @returns {{ start: Date, end: Date }}
 */
function billingCycle(startDay = 1, now = new Date()) {
  const day = normalizeStartDay(startDay);
  const monthOffset = now.getDate() >= day ? 0 : -1;
  return {
    start: new Date(now.getFullYear(), now.getMonth() + monthOffset, day),
    end: new Date(now.getFullYear(), now.getMonth() + monthOffset + 1, day),
  };
}

/**
 * @typedef {Object} CycleDays
 * @property {Date} start Local midnight of the cycle's first day.
 * @property {Date} end Local midnight of the next cycle's first day (exclusive).
 * @property {number} length Calendar days in the cycle (28-31).
 * @property {number} day 1-based calendar day of `now` within the cycle (1 on the first day, `length` on the last).
 * @property {number} remaining Calendar days after today until the cycle ends (0 on the last day).
 * @property {number} workdays Monday-to-Friday days in the whole cycle.
 * @property {number} workdaysBefore Working days in the cycle strictly before today.
 * @property {boolean} todayIsWorkday
 * @property {number} workdaysAfter Working days in the cycle strictly after today.
 */

/**
 * Calendar-day position of `now` in its billing cycle. Counts by calendar date, which is the
 * rule the hook uses (day of month minus the start day, wrapped by the month length), so both
 * agree at every hour including the days after a daylight-saving change.
 * @param {number|string} [startDay]
 * @param {Date} [now]
 * @returns {CycleDays}
 */
function cycleDays(startDay = 1, now = new Date()) {
  const { start, end } = billingCycle(startDay, now);
  const s = dayNumber(start);
  const e = dayNumber(end);
  const t = dayNumber(now);
  return {
    start,
    end,
    length: e - s,
    day: t - s + 1,
    remaining: e - t - 1,
    workdays: workdaysInRange(s, e),
    workdaysBefore: workdaysInRange(s, t),
    todayIsWorkday: isWorkday(now),
    workdaysAfter: workdaysInRange(t + 1, e),
  };
}

/**
 * ISO 8601 week of the local date of `d`: weeks start on Monday and week 1 is the week with the
 * year's first Thursday, so 28 December 2026 - 3 January 2027 is one week, 2026-W53. The label
 * has the same form as SQLite's strftime('%G-W%V').
 * @param {Date} d
 * @returns {{ year: number, week: number, label: string }}
 */
function isoWeek(d) {
  const day = dayNumber(d);
  const weekday = (((day + 4) % 7) + 7) % 7 || 7; // 1 = Monday ... 7 = Sunday
  const thursday = day + 4 - weekday;
  const year = new Date(thursday * DAY_MS).getUTCFullYear();
  const jan1 = Math.round(Date.UTC(year, 0, 1) / DAY_MS);
  const week = Math.floor((thursday - jan1) / 7) + 1;
  return { year, week, label: `${year}-W${String(week).padStart(2, '0')}` };
}

/**
 * @typedef {Object} Budget
 * @property {number} monthlyBudget Included AI credits per month.
 * @property {number} workdays Working days used to derive the daily budget.
 * @property {number} [cycleStartDay] Billing cycle start day (1-28).
 * @property {'month'|'day'|'off'} [colorBy] Which budget drives the warning level.
 * @property {number} [warningAtPercent]
 * @property {number} [errorAtPercent]
 */

/**
 * Builds the Budget that computeStatus() reads from the extension's configuration, whose key for
 * the cycle start day is billingCycleStartDay (QA-1).
 * @param {Record<string, any>} cfg Extension configuration (keys as in package.json) or an object that already uses cycleStartDay.
 * @returns {Budget}
 */
function toBudget(cfg) {
  const colorBy = cfg.colorBy === 'day' || cfg.colorBy === 'off' ? cfg.colorBy : 'month';
  return {
    monthlyBudget: Number(cfg.monthlyBudget),
    workdays: Number(cfg.workdays),
    cycleStartDay: normalizeStartDay(cfg.billingCycleStartDay ?? cfg.cycleStartDay),
    colorBy,
    warningAtPercent: cfg.warningAtPercent === undefined ? undefined : Number(cfg.warningAtPercent),
    errorAtPercent: cfg.errorAtPercent === undefined ? undefined : Number(cfg.errorAtPercent),
  };
}

/**
 * @typedef {Object} Status
 * @property {number} dayBudget Monthly budget / workdays setting, unrounded (round only for display).
 * @property {number} dayPct
 * @property {number} monthPct
 * @property {number} forecastCredits Point forecast of this cycle's spend at its end (working-day estimator, see forecast()).
 * @property {number} forecastLowCredits Low end of the forecast range (never below the spend so far).
 * @property {number} forecastHighCredits High end of the forecast range.
 * @property {boolean} forecastInsufficientData True while fewer than two working days of the cycle are complete; show the spend to date and "not enough data" rather than the forecast.
 * @property {number} overBudgetCredits Credits above the monthly budget (0 when within).
 * @property {number} cycleDay 1-based calendar day of the billing cycle.
 * @property {number} cycleLength Calendar days in the billing cycle.
 * @property {number} workdaysInCycle Monday-to-Friday days in the billing cycle.
 * @property {number} workdaysElapsed Working days of the cycle completed before today.
 * @property {number} workdaysRemaining Working days left in the cycle, today included when it is one.
 * @property {'ok'|'warning'|'error'} level
 */

/** Coefficient of variation assumed for one working day's spend when sizing the forecast range. */
const FORECAST_DAILY_CV = 1;
/** Fewer complete working days than this in the cycle mark the forecast as insufficient data. */
const FORECAST_MIN_WORKDAYS = 2;

/** @param {unknown} v */
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * @typedef {Object} Forecast
 * @property {number} point
 * @property {number} low
 * @property {number} high
 * @property {boolean} insufficientData
 */

/**
 * Forecast of the billing cycle's total spend.
 *
 * Estimator (working-day run rate, DATA-2):
 * - `before` = spend in the cycle before today, `today` = spend today so far.
 * - `Wc` = working days (Mon-Fri) of the cycle completed before today, `Wf` = working days after
 *   today, `Wt` = 1 when today is a working day.
 * - `rate` = `before / Wc`: credits per completed working day. Weekend spend is included in the
 *   numerator, so it is spread over the working days and projected forward in the same proportion.
 * - point = `before + expectedToday + rate * Wf`, where `expectedToday` is `max(today, rate)` on a
 *   working day and `today` otherwise. The current day is never counted as complete, and a
 *   weekend neither shrinks nor inflates the projection: on Saturday, Sunday and Monday morning
 *   `rate` and `Wf` are the same as on Friday evening for a user who does not work weekends.
 * - Before the first working day completes, `rate` falls back to the spend to date and the result
 *   is flagged `insufficientData` (also with one complete working day).
 *
 * Range: the point forecast above and the same formula with a trailing seven-day rate
 * (`(weekCredits - today)` over the working days among the six days before today, when
 * `weekCredits` is given), widened by one standard deviation of the remaining spend under an
 * assumed coefficient of variation of FORECAST_DAILY_CV per working day:
 * `sd = rate * CV * sqrt(Wr^2 / Wc + Wr)` with `Wr = Wf + Wt` (uncertainty of the rate plus the
 * day-to-day noise of the days still to come). The range is a heuristic band, not a calibrated
 * interval; low is never below the spend so far.
 *
 * @param {{ monthCredits: number, dayCredits: number, weekCredits?: number }} summary
 * @param {CycleDays} c
 * @returns {Forecast}
 */
function forecast(summary, c) {
  const spent = Math.max(0, num(summary.monthCredits));
  const today = Math.min(spent, Math.max(0, num(summary.dayCredits)));
  const before = spent - today;
  const Wc = c.workdaysBefore;
  const Wt = c.todayIsWorkday ? 1 : 0;
  const Wf = c.workdaysAfter;
  const insufficientData = Wc < FORECAST_MIN_WORKDAYS;

  /** @param {number} rate */
  const project = (rate) => before + (Wt ? Math.max(today, rate) : today) + rate * Wf;
  const rate = Wc > 0 ? before / Wc : spent;
  const point = project(rate);

  const points = [point];
  if (summary.weekCredits !== undefined && Number.isFinite(Number(summary.weekCredits))) {
    const prior6 = Math.max(0, Number(summary.weekCredits) - today);
    const t = dayNumber(c.start) + c.day - 1;
    const wd6 = workdaysInRange(t - 6, t);
    if (wd6 > 0) points.push(project(prior6 / wd6));
  }
  const Wr = Wf + Wt;
  const sd = rate * FORECAST_DAILY_CV * Math.sqrt((Wr * Wr) / Math.max(1, Wc) + Wr);
  return {
    point,
    low: Math.max(spent, Math.min(...points) - sd),
    high: Math.max(spent, Math.max(...points) + sd),
    insufficientData,
  };
}

const NANO = 1e9;

/**
 * Percent of a budget spent; 0 without a budget. Divides last, in the store's native units, so a
 * spend of exactly 75% of the budget is 75 and not 74.99999999999999.
 * @param {number} spent Credits.
 * @param {number} monthlyBudget Credits.
 * @param {number} [periods] Parts the monthly budget is divided into: the workdays for a daily budget.
 */
function budgetPercent(spent, monthlyBudget, periods = 1) {
  if (!(monthlyBudget > 0 && periods > 0)) return 0;
  const budgetNano = Math.round(monthlyBudget * NANO);
  const spentNano = Math.round(spent * NANO);
  if (budgetNano / NANO === monthlyBudget && spentNano / NANO === spent) return (spentNano * periods * 100) / budgetNano;
  return (spent * periods * 100) / monthlyBudget;
}

/**
 * Compares spend with the budget. Percentages are unrounded and compared with >=, so a level is
 * reached exactly at its threshold and not before. Zero, negative or unusable budgets and
 * workdays give 0% instead of a division by zero.
 * @param {{ monthCredits: number, dayCredits: number, weekCredits?: number }} summary
 * @param {Budget} budget
 * @param {Date} [now]
 * @returns {Status}
 */
function computeStatus(summary, budget, now = new Date()) {
  const monthlyBudget = num(budget.monthlyBudget);
  const workdays = num(budget.workdays);
  const monthCredits = num(summary.monthCredits);
  const dayCredits = num(summary.dayCredits);
  const dayBudget = monthlyBudget > 0 && workdays > 0 ? monthlyBudget / workdays : 0;
  const dayPct = budgetPercent(dayCredits, monthlyBudget, workdays);
  const monthPct = budgetPercent(monthCredits, monthlyBudget);
  const c = cycleDays(budget.cycleStartDay, now);
  const f = forecast(summary, c);
  const overBudgetCredits = Math.max(0, monthCredits - Math.max(0, monthlyBudget));

  /** @type {'ok'|'warning'|'error'} */
  let level = 'ok';
  const colorBy = budget.colorBy || 'month';
  if (colorBy !== 'off') {
    const pct = colorBy === 'day' ? dayPct : monthPct;
    if (pct >= (budget.errorAtPercent ?? 100)) {
      level = 'error';
    } else if (pct >= (budget.warningAtPercent ?? 75)) {
      level = 'warning';
    }
  }
  return {
    dayBudget,
    dayPct,
    monthPct,
    forecastCredits: f.point,
    forecastLowCredits: f.low,
    forecastHighCredits: f.high,
    forecastInsufficientData: f.insufficientData,
    overBudgetCredits,
    cycleDay: c.day,
    cycleLength: c.length,
    workdaysInCycle: c.workdays,
    workdaysElapsed: c.workdaysBefore,
    workdaysRemaining: c.workdaysAfter + (c.todayIsWorkday ? 1 : 0),
    level,
  };
}

/**
 * Plain-language observations about where the cost is, for the details view. A pure function of
 * the Details object. Every sentence states only what the cited figures show: shares of cost are
 * shares, not causes, and advice is worded as "may".
 *
 * The calls-per-prompt percentiles and `coldStarts` are optional: the sentence that needs them is
 * skipped or reworded without them.
 * @param {import('./usage').Details} d
 * @returns {string[]}
 */
function insights(d) {
  const totals = d.totals || {};
  const total = num(totals.credits);
  if (total <= 0) return [];
  // A share of an incomplete total would be wrong, and so would advice built on it.
  const complete = totals.pricedCalls == null || num(totals.pricedCalls) >= num(totals.calls);
  /** @type {string[]} */
  const out = [];
  /** @param {unknown} c */
  const pct = (c) => Math.round((num(c) / total) * 100);
  /** @param {unknown} n */
  const int = (n) => Math.round(num(n)).toLocaleString('en-US');
  /** @param {unknown} t */
  const kTokens = (t) => `${Math.round(num(t) / 1000)}K`;
  const byEffort = d.byEffort || [];
  const byInitiator = d.byInitiator || [];
  const byTokenType = d.byTokenType || [];
  const byContext = d.byContext || [];

  const max = byEffort.find((r) => r.effort === 'max');
  if (complete && max && pct(max.credits) >= 30) {
    let s = `Calls at reasoning effort "max" account for ${pct(max.credits)}% of the cost (${int(max.calls)} calls). This is their share of the spend, not what a lower effort would save.`;
    const output = byTokenType.find((r) => r.tokenType === 'output');
    if (output && num(output.tokens) > 0 && num(max.reasoningTokens) > 0) {
      const reasoningCredits = num(max.reasoningTokens) * (num(output.credits) / num(output.tokens));
      s += ` Their reasoning tokens, priced at the output rate, are ${pct(reasoningCredits)}% of the cost.`;
    }
    const others = byEffort.filter((r) => r.effort !== 'max' && num(r.calls) > 0);
    const otherCalls = others.reduce((a, r) => a + num(r.calls), 0);
    if (otherCalls > 0 && num(max.avgContext) > 0) {
      const otherCtx = others.reduce((a, r) => a + num(r.avgContext) * num(r.calls), 0) / otherCalls;
      if (otherCtx > 0) s += ` They also average ${kTokens(max.avgContext)} tokens of context against ${kTokens(otherCtx)} for other calls, so part of the gap is context size.`;
    }
    out.push(s);
  }

  const sub = byInitiator.find((r) => r.initiator === 'sub-agent');
  if (complete && sub && pct(sub.credits) >= 30) {
    out.push(`Sub-agent calls account for ${pct(sub.credits)}% of the cost (${int(sub.calls)} calls). Fewer or narrower sub-agents may reduce it.`);
  }

  const write = byTokenType.find((r) => r.tokenType === 'cache_write');
  if (complete && write && pct(write.credits) >= 25) {
    let s = `Cache writes are ${pct(write.credits)}% of the cost.`;
    const inputTokens = num(totals.inputTokens);
    if (inputTokens > 0 && num(write.tokens) > 0) {
      s = `Cache writes are ${pct(write.credits)}% of the cost for ${Math.round((num(write.tokens) / inputTokens) * 100)}% of the input tokens.`;
    }
    const cold = d.coldStarts;
    if (cold && num(cold.calls) > 0) {
      s += ` ${int(cold.calls)} calls that read less than 10% of their input from the cache (a new sub-agent or an expired cache) account for ${pct(cold.credits)}% of the cost.`;
    }
    out.push(s);
  }

  const avgCtx = num(totals.avgContext);
  if (avgCtx >= 150000) {
    out.push(`The average call sends ${kTokens(avgCtx)} tokens of context. Starting new sessions for new tasks, or /compact, makes later calls smaller.`);
  }

  const prompts = num(totals.prompts);
  const p = d.percentiles || {};
  const p50 = num(p.callsPerPromptP50);
  const p90 = num(p.callsPerPromptP90);
  if (p50 > 0) {
    if (p50 >= 20 || p90 >= 20) {
      const tail = p90 > 0 ? `; one prompt in ten triggers ${int(p90)} or more` : '';
      out.push(`The median prompt triggers ${int(p50)} model calls${tail}. Long autonomous runs are where calls accumulate.`);
    }
  } else if (prompts > 0) {
    const mean = num(totals.promptCalls ?? totals.calls) / prompts;
    if (mean >= 20) {
      out.push(`Prompts trigger ${int(mean)} model calls on average (the mean; a few long runs can raise it well above a typical prompt).`);
    }
  }

  const big = byContext.find((r) => r.bucket === 5);
  if (complete && big && pct(big.credits) >= 30) {
    out.push(`Calls with at least 400K tokens of context are ${pct(big.credits)}% of the cost.`);
  }
  return out;
}

module.exports = {
  DAY_MS,
  FORECAST_DAILY_CV,
  FORECAST_MIN_WORKDAYS,
  dayNumber,
  calendarDaysBetween,
  isWorkday,
  workdaysInRange,
  billingCycle,
  cycleDays,
  isoWeek,
  toBudget,
  forecast,
  budgetPercent,
  computeStatus,
  insights,
};
