// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Period comparison for the details view: the selected period so far against the same length of
 * time at the start of the previous period ("this month so far" against the first as many days of
 * the previous billing month). getDetails only reads the selected period, so this is its own query.
 * No dependency on the `vscode` module.
 */

const { runQuery, billingCycle, sessionId, NANO_PER_CREDIT } = require('./usage');

/** @typedef {import('./usage').Period} Period */

/**
 * @typedef {Object} PeriodTotals
 * @property {number} credits
 * @property {number} calls
 * @property {number} sessions
 */

/**
 * @typedef {Object} Comparison
 * @property {Period} period
 * @property {string} label What the previous window is, e.g. "the 7 days before".
 * @property {string} from Start of the previous window, UTC ISO.
 * @property {string} to End of the previous window (exclusive), UTC ISO.
 * @property {PeriodTotals} previous The previous window, as long as the selected period so far.
 * @property {(PeriodTotals & { label: string }) | null} previousFull The whole previous period, when it is longer than the window (today, month).
 */

/**
 * Local midnight `days` days after the day of `d`.
 * @param {Date} d
 * @param {number} days
 */
function midnight(d, days = 0) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
}

/**
 * The previous window for a period, or null for "all".
 * @param {Period} period
 * @param {Date} now
 * @param {number} [cycleStartDay]
 * @returns {{ start: Date, end: Date, fullEnd: Date | null, label: string, fullLabel: string } | null}
 */
function previousWindow(period, now, cycleStartDay = 1) {
  /** @type {Date} */
  let curStart;
  /** @type {Date} */
  let prevStart;
  let label;
  let fullLabel = '';
  let full = false;
  if (period === 'today') {
    curStart = midnight(now);
    prevStart = midnight(now, -1);
    label = 'yesterday at this time';
    fullLabel = 'all of yesterday';
    full = true;
  } else if (period === 'week' || period === '30d') {
    const n = period === 'week' ? 7 : 30;
    curStart = midnight(now, -(n - 1));
    prevStart = midnight(now, -(2 * n - 1));
    label = `the ${n} days before`;
  } else if (period === 'month') {
    const cycle = billingCycle(cycleStartDay, now);
    curStart = cycle.start;
    prevStart = billingCycle(cycleStartDay, new Date(cycle.start.getTime() - 1)).start;
    label = 'the same point of the previous billing month';
    fullLabel = 'the whole previous billing month';
    full = true;
  } else {
    return null;
  }
  const elapsed = Math.max(0, now.getTime() - curStart.getTime());
  const end = new Date(Math.min(curStart.getTime(), prevStart.getTime() + elapsed));
  return { start: prevStart, end, fullEnd: full ? curStart : null, label, fullLabel };
}

/** @param {Date} d SQL literal of a UTC timestamp, comparable with created_at as text. */
function ts(d) {
  const s = d.toISOString().slice(0, 19);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(s)) throw new Error(`Bad timestamp ${s}`);
  return `'${s}'`;
}

/** @param {Record<string, any> | undefined} row @param {string} prefix @returns {PeriodTotals} */
function totalsOf(row, prefix) {
  const n = (/** @type {string} */ k) => {
    const v = Number(row ? row[prefix + k] : 0);
    return Number.isFinite(v) ? v : 0;
  };
  return { credits: n('Credits'), calls: n('Calls'), sessions: n('Sessions') };
}

/**
 * Totals of the previous window for the selected period. Resolves to null for "all".
 * @param {string} dbPath
 * @param {Period} period
 * @param {string} [historyPath] As for getDetails: '' covers the Copilot store alone.
 * @param {{ cycleStartDay?: number, now?: Date }} [opts]
 * @returns {Promise<Comparison | null>}
 */
async function getComparison(dbPath, period, historyPath = '', opts = {}) {
  const w = previousWindow(period, opts.now || new Date(), opts.cycleStartDay);
  if (!w) return null;
  const A = ts(w.start);
  const B = ts(w.end);
  const C = ts(w.fullEnd || w.end);
  const inWin = `e.created_at >= ${A} AND e.created_at < ${B}`;
  const rows = await runQuery(dbPath, `SELECT
      COALESCE(SUM(CASE WHEN ${inWin} THEN e.total_nano_aiu END), 0) / ${NANO_PER_CREDIT}.0 AS winCredits,
      COUNT(CASE WHEN ${inWin} THEN 1 END) AS winCalls,
      COUNT(DISTINCT CASE WHEN ${inWin} THEN ${sessionId('e.session_id')} END) AS winSessions,
      COALESCE(SUM(e.total_nano_aiu), 0) / ${NANO_PER_CREDIT}.0 AS fullCredits,
      COUNT(*) AS fullCalls,
      COUNT(DISTINCT ${sessionId('e.session_id')}) AS fullSessions
    FROM ev e WHERE e.created_at >= ${A} AND e.created_at < ${C}`, historyPath);
  return {
    period,
    label: w.label,
    from: w.start.toISOString(),
    to: w.end.toISOString(),
    previous: totalsOf(rows[0], 'win'),
    previousFull: w.fullEnd ? { ...totalsOf(rows[0], 'full'), label: w.fullLabel } : null,
  };
}

module.exports = { getComparison, previousWindow };
