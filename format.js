// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Formatting and escaping helpers shared by the status bar, the tooltip and the details view.
 * No dependency on the `vscode` module, so they can be tested with node:test.
 */

const usdFull = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const intFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const dec1Fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const dec4Fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const dec9Fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 9 });
/** Shown for a figure nothing recorded; 0 is a measured zero. */
const NONE = '—';

/**
 * A finite number from a value read from SQLite (dynamically typed) or a setting; 0 otherwise.
 * @param {unknown} v
 */
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** @param {unknown} n */
function int(n) {
  return intFmt.format(num(n));
}

/** @param {unknown} n */
function dec1(n) {
  return dec1Fmt.format(num(n));
}

/**
 * An amount in credits or a model multiplier with its fraction: 0.0004 credits are not 0.
 * @param {unknown} n
 */
function credits(n) {
  if (n === null || n === undefined) return NONE;
  return (Math.abs(num(n)) < 1 ? dec9Fmt : dec4Fmt).format(num(n));
}

/**
 * A percentage of a budget in completed whole per cent, as the hook counts it: 99.9 is not 100 yet.
 * @param {unknown} p
 */
function percent(p) {
  return intFmt.format(Math.floor(num(p)));
}

/**
 * @param {unknown} credits
 * @param {{ usdPerCredit?: number } & Record<string, any>} cfg
 * @param {boolean} [compact] Drop cents once the amount reaches $100.
 */
function usd(credits, cfg, compact = false) {
  if (credits === null || credits === undefined) return NONE;
  const value = num(credits) * num(cfg.usdPerCredit);
  return compact && value >= 100 ? usdWhole.format(value) : usdFull.format(value);
}

// Spend is known only as far as calls have a recorded price. summary.pricing says so per period:
// 'complete' (also when it is absent), 'partial' or 'unknown' (calls, but not one price).

/**
 * The cost of a summary period, marked when it is only part of the spend.
 * @param {Record<string, any>} summary
 * @param {string} period month, week, day or hour
 * @param {{ usdPerCredit?: number } & Record<string, any>} cfg
 * @param {boolean} [compact]
 */
function periodUsd(summary, period, cfg, compact = false) {
  const coverage = summary.pricing?.[period];
  if (coverage === 'unknown') return NONE;
  return `${usd(num(summary[`${period}Credits`]), cfg, compact)}${coverage === 'partial' ? ' (partial)' : ''}`;
}

/**
 * A percentage of the budget with its sign: a lower bound when prices are missing.
 * @param {Record<string, any>} summary
 * @param {string} period
 * @param {unknown} pct
 */
function periodPercent(summary, period, pct) {
  const coverage = summary.pricing?.[period];
  if (coverage === 'unknown') return NONE;
  return `${coverage === 'partial' ? 'at least ' : ''}${percent(pct)}%`;
}

/** Whether the month lacks prices, so that what remains and the forecast are not known. @param {Record<string, any>} summary */
function incompleteMonth(summary) {
  return summary.pricing?.month === 'partial' || summary.pricing?.month === 'unknown';
}

/** Whether every call of a group has a price. @param {Record<string, any>} row calls, pricedCalls, credits */
function fullyPriced({ credits, pricedCalls, calls }) {
  return credits != null && (pricedCalls == null || num(pricedCalls) >= num(calls));
}

/** How much of a group's cost is recorded, when it is only a part. @param {Record<string, any>} row */
function pricingNote({ credits, pricedCalls, calls }) {
  return credits == null || fullyPriced({ credits, pricedCalls, calls }) ? '' : ` · partial cost (${int(pricedCalls)} of ${int(calls)} calls priced)`;
}

/** The cost of a group of calls and how much of it is recorded. @param {Record<string, any>} row @param {Record<string, any>} cfg */
function groupUsd({ credits, pricedCalls, calls }, cfg) {
  return usd(credits, cfg) + pricingNote({ credits, pricedCalls, calls });
}

/** @param {unknown} n */
function tokens(n) {
  if (n === null || n === undefined) return NONE;
  const v = num(n);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return intFmt.format(v);
}

/** @param {unknown} ms */
function duration(ms) {
  const v = ms === null || ms === undefined ? NaN : Number(ms);
  if (!Number.isFinite(v) || v < 0) return NONE;
  if (v < 1000) return `${intFmt.format(v)} ms`;
  if (v < 60000) return `${dec1Fmt.format(v / 1000)} s`;
  if (v < 3600000) return `${dec1Fmt.format(v / 60000)} min`;
  return `${dec1Fmt.format(v / 3600000)} h`;
}

/** @param {unknown} s */
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
}

/** @param {unknown} s */
function escapeMd(s) {
  return String(s ?? '').replace(/[\\`*_{}\[\]()#+\-.!|<>$~]/g, '\\$&');
}

/** @param {unknown} iso */
function localTime(iso) {
  if (!iso) return '—';
  const d = new Date(String(iso));
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

/** The end of a pause: the time, with the date unless it is today. @param {number} epochSec @param {number} [now] */
function untilTime(epochSec, now = Date.now()) {
  const d = new Date(epochSec * 1000);
  return d.toDateString() === new Date(now).toDateString() ? d.toLocaleTimeString() : d.toLocaleString();
}

// Percent-of-budget levels for the in-editor warnings.
const MONTH_LEVELS = [50, 75, 90, 100, 150, 200, 300, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
const DAY_LEVELS = [100, 200, 300, 500, 1000, 2000, 5000, 10000, 20000, 50000];

/**
 * @param {number} pct
 * @param {number[]} levels
 */
function highestLevel(pct, levels) {
  let hit = 0;
  for (const l of levels) if (pct >= l) hit = l;
  return hit;
}

/**
 * Text from another process for a notification: one line, no control characters, and no
 * "[label](target)", which VS Code would turn into a link.
 * @param {string} s
 * @param {number} max
 */
function plainText(s, max) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\]\(/g, '] (').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * A bounded prefix that keeps surrogate pairs intact.
 * @param {string} text
 * @param {number} limit
 */
function firstCodePoints(text, limit) {
  if (text.length <= limit) return text;
  let end = 0;
  let count = 0;
  for (const ch of text) {
    if (count === limit) break;
    end += ch.length;
    count++;
  }
  return text.slice(0, end);
}

module.exports = {
  firstCodePoints, plainText, num, int, dec1, credits, percent, usd, periodUsd, periodPercent, incompleteMonth, fullyPriced, pricingNote, groupUsd, tokens, duration, escapeHtml, escapeMd, localTime, untilTime, highestLevel, MONTH_LEVELS, DAY_LEVELS };
