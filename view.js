// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * The details view: the HTML document, the parts the page script patches in on refresh, and the
 * page script itself. Every value from the databases is escaped or coerced to a number here.
 * No dependency on the `vscode` module.
 */

const crypto = require('crypto');
const path = require('path');
const { num, int, dec1, credits, percent, usd, periodUsd, periodPercent, incompleteMonth, fullyPriced, pricingNote, groupUsd, tokens, duration, firstCodePoints, escapeHtml, localTime, untilTime } = require('./format');
const { insights, billingCycle, PERIOD_LABELS } = require('./usage');
const { budgetPercent } = require('./stats');
const { rowsWithChat } = require('./chat-budget');
const { isLive, liveSessions } = require('./status');
const { SETTINGS } = require('./settings');

/** @typedef {import('./status').HookView} HookView */

const CONTEXT_BUCKETS = { 0: '(unknown)', 1: '< 50K', 2: '50K – 100K', 3: '100K – 200K', 4: '200K – 400K', 5: '≥ 400K' };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TOKEN_TYPES = new Map([['input', 'Input (uncached)'], ['cache_read', 'Cache read'], ['cache_write', 'Cache write'], ['output', 'Output']]);
// Which tables the filter box narrows; each filterable table names its kind.
const FILTER_SCOPES = { all: 'All tables', repo: 'Repositories', model: 'Models', session: 'Sessions', prompt: 'Prompts', day: 'Days' };
const PERIOD_PHRASES = { today: 'today', week: 'in the last 7 days', month: 'this month', '30d': 'in the last 30 days', all: 'yet' };

/**
 * Everything the view shows.
 * @typedef {Object} ViewModel
 * @property {Record<string, any>} cfg
 * @property {HookView} hook
 * @property {number} pausedUntil Epoch seconds until which hard stops are paused.
 * @property {number} [now] Epoch ms.
 * @property {boolean} [noStore] The Copilot CLI session store does not exist.
 * @property {boolean} [loading] The data has not been read yet: a placeholder instead of it.
 * @property {string} [error] Reading the usage data failed: shown instead of the data.
 * @property {import('./usage').Summary} [summary]
 * @property {import('./usage').Status} [status]
 * @property {import('./usage').Details} [details]
 * @property {import('./compare').Comparison | null} [comparison] The previous period, for the comparison line.
 * @property {import('./history').HistoryStats | null} [history]
 * @property {string} [historyError] Why the last history rebuild failed, if it did.
 */

/**
 * The parts of the page that change on refresh; the page script patches them in place, so
 * scroll position, focus and half-typed values in the settings form survive.
 * @typedef {Object} ViewParts
 * @property {string} header
 * @property {string} data
 * @property {string} hookWarn
 * @property {string} pause
 * @property {Record<string, any>} values Current value of every setting in the form.
 * @property {string[]} changed Keys whose value differs from the default.
 */

function newNonce() {
  return crypto.randomBytes(16).toString('base64');
}

/**
 * Inline single-hue bar. The width is a class (w0 … w100) so the CSP needs no inline styles;
 * the label carries the exact value for screen readers and on hover.
 * @param {unknown} value
 * @param {number} max
 * @param {string} label
 */
function bar(value, max, label) {
  const v = num(value);
  const pct = max > 0 && v > 0 ? Math.min(100, Math.max(1, Math.round((v / max) * 100))) : 0;
  const l = escapeHtml(label);
  return `<td class="bar"><span class="b w${pct}" role="img" aria-label="${l}" title="${l}"></span></td>`;
}

/**
 * A table in a horizontally scrolling box.
 * @param {string[]} head Column titles; a leading "#" right-aligns the column, '' is the bar column.
 * @param {string[]} rows Pre-rendered <tr> rows.
 * @param {keyof typeof FILTER_SCOPES} [filter] The filter box narrows the rows of this kind of table.
 */
function table(head, rows, filter) {
  if (!rows.length) return '<p class="muted">No data for this period.</p>';
  const th = head.map((h) => {
    if (h === '') return '<th scope="col"><span class="sr">Bar</span></th>';
    return h.startsWith('#') ? `<th scope="col" class="n">${escapeHtml(h.slice(1))}</th>` : `<th scope="col">${escapeHtml(h)}</th>`;
  });
  const f = filter && filter !== 'all' ? ` data-filter="${filter}"` : '';
  return `<div class="tbl"${f}><table><thead><tr>${th.join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>${f ? '<p class="muted nomatch" hidden>No rows match the filter.</p>' : ''}</div>`;
}

/**
 * The scale of each table's bars. One reader per render: it goes through a table once, not once per row.
 * @returns {(rows: Array<Record<string, any>>, key?: string) => number}
 */
function scales() {
  /** @type {Map<Array<Record<string, any>>, number>} */
  const seen = new Map();
  return (rows, key = 'credits') => {
    let max = seen.get(rows);
    if (max === undefined) {
      max = rows.reduce((a, r) => Math.max(a, num(r[key])), 0);
      seen.set(rows, max);
    }
    return max;
  };
}

/**
 * @param {string} label
 * @param {string} value Already escaped.
 * @param {string} sub Already escaped.
 * @param {'' | 'warn' | 'bad'} [cls]
 */
function tile(label, value, sub, cls = '') {
  // Colour is not the only signal: warn and bad tiles also say so in words.
  const flag = cls === 'bad' ? ' <span class="flag">over</span>' : cls === 'warn' ? ' <span class="flag">high</span>' : '';
  return `<div class="tile ${cls}"><div class="l">${escapeHtml(label)}${flag}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;
}

/**
 * Recorded cost of a group of VS Code Chat requests. VS Code records it for some requests only, so
 * a group without any says "not recorded" (never $0) and a partial one says how much it covers.
 * @param {Record<string, any>} r credits, requestsWithCost, requestsWithoutCost
 * @param {Record<string, any>} cfg
 * @returns {{ cost: string, coverage: string }} Escaped HTML; coverage is '' when the cost is complete.
 */
function chatCost(r, cfg) {
  const known = num(r.requestsWithCost);
  if (known === 0 || r.credits == null) return { cost: 'not recorded', coverage: '' };
  const missing = num(r.requestsWithoutCost);
  return { cost: escapeHtml(usd(r.credits, cfg)), coverage: missing > 0 ? `${int(known)} of ${int(known + missing)}` : '' };
}

/** @param {HookView} hookInfo */
function hookLine(hookInfo) {
  const buttons = [
    !hookInfo.installed || hookInfo.fix ? `<button data-hook="install">${hookInfo.fix === 'update' ? 'Update hook' : 'Install hook'}</button>` : '',
    hookInfo.installed ? '<button data-hook="remove">Remove hook</button>' : '',
  ].join(' ');
  const role = hookInfo.level === 'ok' ? '' : ' role="status"';
  return `<div class="hookline ${hookInfo.level}"${role}>Copilot CLI hook: ${escapeHtml(hookInfo.text)} ${buttons}</div>`;
}

/** @param {ViewModel} m */
function headerHtml(m) {
  const { cfg } = m;
  const budget = num(cfg.monthlyBudget);
  const dayBudget = m.status ? m.status.dayBudget : budget / Math.max(1, num(cfg.workdays));
  return `<div class="muted">Your budget: ${escapeHtml(usd(budget, cfg))} a month (${credits(budget)} AI credits at ${escapeHtml(usd(1, cfg))} each) · daily budget ${escapeHtml(usd(dayBudget, cfg))}
    <button class="link" data-action="showSettings">Change</button></div>
  ${hookLine(m.hook)}`;
}

/** @param {number} pausedUntil @param {number} now Epoch ms. */
function pauseHtml(pausedUntil, now) {
  return num(pausedUntil) * 1000 > now
    ? `Hard stops are paused until ${escapeHtml(untilTime(num(pausedUntil)))}. <button data-pause="0">Resume now</button>`
    : 'Pause hard stops for <button data-pause="60">1 hour</button> <button data-pause="240">4 hours</button> <button data-pause="1440">24 hours</button>';
}

/** @param {HookView} hookInfo */
function hookWarnHtml(hookInfo) {
  return hookInfo.level !== 'ok' ? `<div class="hint hookwarn ${hookInfo.level}">These settings need a working Copilot CLI hook. ${escapeHtml(hookInfo.text)}</div>` : '';
}

/**
 * @param {Record<string, any>} cfg
 * @returns {{ values: Record<string, any>, changed: string[] }}
 */
function settingValues(cfg) {
  /** @type {Record<string, any>} */
  const values = {};
  const changed = [];
  for (const def of SETTINGS) {
    const value = cfg[def.key === 'dbPath' ? 'dbPathRaw' : def.key];
    values[def.key] = value;
    if (JSON.stringify(value) !== JSON.stringify(def.default)) changed.push(def.key);
  }
  return { values, changed };
}

/** @param {ViewModel} m */
function settingsHtml(m) {
  const { values, changed } = settingValues(m.cfg);
  /** @param {import('./settings').SettingDef} def */
  const control = (def) => {
    const value = values[def.key];
    const id = `set-${def.key}`;
    const key = escapeHtml(def.key);
    let input;
    if (def.type === 'boolean') {
      input = `<input type="checkbox" id="${id}" data-key="${key}" data-type="boolean" ${value ? 'checked' : ''}>`;
    } else if (def.type === 'enum') {
      input = `<select id="${id}" data-key="${key}" data-type="enum">${(def.options || []).map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}</select>`;
    } else if (def.type === 'number') {
      input = `<input type="number" id="${id}" data-key="${key}" data-type="number" required value="${escapeHtml(value)}" ${def.min !== undefined ? `min="${num(def.min)}"` : ''} ${def.max !== undefined ? `max="${num(def.max)}"` : ''} step="any" data-step="${num(def.step ?? 1)}">`;
    } else {
      input = `<input type="text" id="${id}" data-key="${key}" data-type="string" value="${escapeHtml(value)}" placeholder="default">`;
    }
    const dot = `<span class="dot" data-dot="${key}" title="Changed from the default"${changed.includes(def.key) ? '' : ' hidden'}>●<span class="sr"> changed</span></span>`;
    return `<div class="set ${def.type === 'boolean' ? 'check' : ''}" title="${escapeHtml(def.description)}">
      <label for="${id}">${escapeHtml(def.label)} ${dot}</label>${input}
      <div class="hint">${escapeHtml(def.description)}</div></div>`;
  };
  const groups = [...new Set(SETTINGS.map((def) => def.group))];
  return `<details id="settings"><summary>Settings</summary>
    <div class="setgroups">${groups.map((g) => `<fieldset><legend>${escapeHtml(g)}</legend>
      ${SETTINGS.filter((def) => def.group === g).map(control).join('')}
      ${g.includes('Copilot CLI hook') ? `<div class="hookwarn-slot">${hookWarnHtml(m.hook)}</div>` : ''}
      ${g.startsWith('Hard stops') ? `<div class="pause" id="pause">${pauseHtml(m.pausedUntil, m.now ?? Date.now())}</div>` : ''}</fieldset>`).join('')}</div>
    <div class="toolbar"><button data-action="openSettings">Open in VS Code Settings</button><button data-action="resetSettings">Reset all to defaults</button>
      <span class="muted">Changes apply immediately and are saved in your user settings. Hook settings reach Copilot CLI on its next tool call.</span></div>
  </details>`;
}

/** @param {Record<string, any>} cfg */
function noStoreHtml(cfg) {
  return `<section class="empty" role="status">
    <h2>No Copilot CLI data yet</h2>
    <p>Copilot Meter shows what GitHub Copilot CLI costs you, from the session store Copilot CLI keeps on this computer.
      That store does not exist yet: <code>${escapeHtml(cfg.dbPath)}</code>.</p>
    <p>It appears after your first Copilot CLI session. If Copilot CLI uses another folder (COPILOT_HOME), set
      <em>Data › Path to session-store.db</em> under Settings below.</p>
    <p>The cost of Local agent sessions in VS Code appears in the status bar; this view needs Copilot CLI data.</p>
    <p><button data-action="refresh">Check again</button></p>
  </section>`;
}

/**
 * The data part when reading it failed; the header and the settings form stay usable.
 * @param {string} message
 */
function errorData(message) {
  return `<section class="empty error" role="alert">
    <h2>Copilot Meter could not read the usage data</h2>
    <p>${escapeHtml(message)}</p>
    <p><button data-action="refresh">Retry</button> <button data-action="showLog">Show log</button></p>
  </section>`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** @param {number} n */
const pad2 = (n) => String(n).padStart(2, '0');
/** Local calendar day as SQLite's date(…, 'localtime') writes it. @param {Date} d */
const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
/** @param {string} key 'YYYY-MM-DD' */
const dayLabel = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1] || ''} ${Number(key.slice(8, 10))}`;
/** @param {string} key 'YYYY-MM' */
const monthLabel = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1] || key} ${key.slice(0, 4)}`;
/** @param {number} n */
const f1 = (n) => (Math.round(n * 10) / 10).toString();

/**
 * Axis ticks that are round in dollars (or in credits when the price is 0).
 * @param {number} maxCredits
 * @param {number} price USD per credit.
 * @returns {{ top: number, list: number[] }} In credits.
 */
function ticks(maxCredits, price) {
  const unit = price > 0 ? price : 1;
  const maxU = Math.max(0, maxCredits) * unit;
  const raw = maxU / 4 || unit;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((f) => f * p >= raw - 1e-12) || 10) * p;
  const count = Math.max(1, Math.ceil(maxU / step - 1e-9));
  return { top: (step * count) / unit, list: Array.from({ length: count + 1 }, (_, i) => (step * i) / unit) };
}

/**
 * @typedef {Object} ChartPoint
 * @property {string} label Axis label (generated or escaped on output).
 * @property {number} value Credits.
 * @property {string} tip Hover text.
 * @property {boolean} [future] A day of the period that has not happened yet.
 */

const CW = 720;
const CH = 220;
const PAD = { l: 58, r: 14, t: 16, b: 26 };

/** Indices that get an x-axis label: the ends and about eight in between. @param {number} n */
function labelIndices(n) {
  const k = Math.max(1, Math.ceil(n / 8));
  const out = [];
  for (let i = 0; i < n; i += k) if (n - 1 - i >= k * 0.75 || i === 0) out.push(i);
  if (n > 1) out.push(n - 1);
  return out;
}

/**
 * Grid, y-axis labels and x-axis labels shared by both charts.
 * @param {number[]} tickList Credits.
 * @param {(c: number) => number} y
 * @param {(c: number, whole: boolean) => string} fmt
 * @param {ChartPoint[]} points
 * @param {(i: number) => number} xCenter
 * @param {number} price
 */
function axes(tickList, y, fmt, points, xCenter, price) {
  // One style per axis: whole dollars when every tick is one, cents otherwise.
  const whole = tickList.every((t) => Math.abs(t * price - Math.round(t * price)) < 1e-6);
  const grid = tickList.map((t) => `<line class="grid" x1="${PAD.l}" x2="${CW - PAD.r}" y1="${f1(y(t))}" y2="${f1(y(t))}"/><text class="ax" x="${PAD.l - 6}" y="${f1(y(t) + 4)}" text-anchor="end">${escapeHtml(fmt(t, whole))}</text>`).join('');
  const xl = labelIndices(points.length).map((i) => `<text class="ax" x="${f1(xCenter(i))}" y="${CH - 8}" text-anchor="middle">${escapeHtml(points[i].label)}</text>`).join('');
  return grid + xl;
}

/**
 * Accessible SVG wrapper: role img, title and desc; the hover titles inside are for mouse users.
 * @param {string} id @param {string} title @param {string} desc @param {string} body
 */
function svg(id, title, desc, body) {
  return `<svg class="chart" viewBox="0 0 ${CW} ${CH}" role="img" aria-labelledby="${id}-t ${id}-d"><title id="${id}-t">${escapeHtml(title)}</title><desc id="${id}-d">${escapeHtml(desc)}</desc>${body}</svg>`;
}

/**
 * Columns per day (or hour, or month), with an optional dashed reference line (the budget pace).
 * @param {{ id: string, title: string, desc: string, points: ChartPoint[], ref?: { value: number, label: string } | null, price: number, fmt: (c: number, whole: boolean) => string }} o
 */
function barChart(o) {
  const n = Math.max(1, o.points.length);
  const ref = o.ref && o.ref.value > 0 ? o.ref : null;
  const { top, list } = ticks(Math.max(ref ? ref.value : 0, ...o.points.map((p) => p.value)), o.price);
  const plotW = CW - PAD.l - PAD.r;
  const plotH = CH - PAD.t - PAD.b;
  const base = PAD.t + plotH;
  const y = (/** @type {number} */ c) => base - (top > 0 ? (Math.max(0, c) / top) * plotH : 0);
  const slot = plotW / n;
  const bw = Math.max(1, Math.min(24, slot * 0.7, slot - 2));
  const xCenter = (/** @type {number} */ i) => PAD.l + i * slot + slot / 2;
  const marks = o.points.map((p, i) => {
    const x = xCenter(i) - bw / 2;
    const yt = y(p.value);
    const h = base - yt;
    let shape = '';
    if (p.value > 0) {
      const r = Math.min(4, bw / 2, h);
      shape = `<path class="col" d="M${f1(x)},${f1(base)}V${f1(yt + r)}Q${f1(x)},${f1(yt)} ${f1(x + r)},${f1(yt)}H${f1(x + bw - r)}Q${f1(x + bw)},${f1(yt)} ${f1(x + bw)},${f1(yt + r)}V${f1(base)}Z"/>`;
    }
    return `<g class="pt${p.future ? ' future' : ''}"><title>${escapeHtml(p.tip)}</title><rect class="hit" x="${f1(PAD.l + i * slot)}" y="${PAD.t}" width="${f1(slot)}" height="${plotH}"/>${shape}</g>`;
  }).join('');
  const refLine = ref
    ? `<line class="ref" x1="${PAD.l}" x2="${CW - PAD.r}" y1="${f1(y(ref.value))}" y2="${f1(y(ref.value))}"/><text class="refl" x="${CW - PAD.r}" y="${f1(y(ref.value) - 5)}" text-anchor="end">${escapeHtml(ref.label)}</text>`
    : '';
  const baseLine = `<line class="axis" x1="${PAD.l}" x2="${CW - PAD.r}" y1="${base}" y2="${base}"/>`;
  return svg(o.id, o.title, o.desc, axes(list, y, o.fmt, o.points, xCenter, o.price) + marks + baseLine + refLine);
}

/**
 * Spend so far in the billing month against the budget: cumulative line, forecast to the cycle
 * end, the even pace from zero to the budget, and the budget itself.
 * @param {{ id: string, title: string, desc: string, points: ChartPoint[], todayIdx: number, budget: number, forecast: number, price: number, fmt: (c: number, whole: boolean) => string, money: (c: number) => string }} o
 */
function cumulativeChart(o) {
  const n = Math.max(1, o.points.length);
  const cum = [];
  let run = 0;
  for (let i = 0; i <= o.todayIdx && i < n; i++) {
    run += o.points[i].value;
    cum.push(run);
  }
  const last = cum.length ? cum[cum.length - 1] : 0;
  const { top, list } = ticks(Math.max(o.budget, o.forecast, last), o.price);
  const plotW = CW - PAD.l - PAD.r;
  const plotH = CH - PAD.t - PAD.b;
  const base = PAD.t + plotH;
  const y = (/** @type {number} */ c) => base - (top > 0 ? (Math.max(0, c) / top) * plotH : 0);
  const slot = plotW / n;
  // A day's cumulative value sits at the end of that day.
  const xEnd = (/** @type {number} */ i) => PAD.l + (i + 1) * slot;
  const xCenter = (/** @type {number} */ i) => PAD.l + i * slot + slot / 2;
  const right = CW - PAD.r;
  const pts = [`${PAD.l},${f1(base)}`, ...cum.map((c, i) => `${f1(xEnd(i))},${f1(y(c))}`)].join(' ');
  const lx = cum.length ? xEnd(cum.length - 1) : PAD.l;
  const ly = y(last);
  const pace = o.budget > 0 ? `<line class="pace" x1="${PAD.l}" y1="${f1(base)}" x2="${right}" y2="${f1(y(o.budget))}"/>` : '';
  const budgetLine = o.budget > 0
    ? `<line class="ref" x1="${PAD.l}" x2="${right}" y1="${f1(y(o.budget))}" y2="${f1(y(o.budget))}"/><text class="refl" x="${PAD.l + 6}" y="${f1(y(o.budget) - 5)}">Budget ${escapeHtml(o.money(o.budget))}</text>`
    : '';
  const forecast = cum.length && cum.length < n && o.forecast > 0
    ? `<line class="fc" x1="${f1(lx)}" y1="${f1(ly)}" x2="${right}" y2="${f1(y(o.forecast))}"/><text class="vl" x="${right}" y="${f1(y(o.forecast) - 7)}" text-anchor="end">Forecast ${escapeHtml(o.money(o.forecast))}</text>`
    : '';
  const nearRight = lx > right - 90;
  const endLabel = cum.length
    ? `<circle class="dot" cx="${f1(lx)}" cy="${f1(ly)}" r="4"/><text class="vl" x="${f1(nearRight ? lx - 8 : lx + 8)}" y="${f1(ly + 16)}" text-anchor="${nearRight ? 'end' : 'start'}">${escapeHtml(o.money(last))}</text>`
    : '';
  const hits = o.points.map((p, i) => `<g class="pt${p.future ? ' future' : ''}"><title>${escapeHtml(p.tip)}</title><rect class="hit" x="${f1(PAD.l + i * slot)}" y="${PAD.t}" width="${f1(slot)}" height="${plotH}"/><line class="guide" x1="${f1(xEnd(i))}" x2="${f1(xEnd(i))}" y1="${PAD.t}" y2="${f1(base)}"/></g>`).join('');
  const baseLine = `<line class="axis" x1="${PAD.l}" x2="${right}" y1="${base}" y2="${base}"/>`;
  return svg(o.id, o.title, o.desc, axes(list, y, o.fmt, o.points, xCenter, o.price) + hits + baseLine + pace + budgetLine + forecast
    + `<polyline class="cum" points="${pts}"/>` + endLabel);
}

/** A small key for line styles. @param {Array<[string, string]>} items [class, label] */
function legend(items) {
  return `<div class="legend">${items.map(([cls, label]) => `<span><svg width="22" height="10" aria-hidden="true"><line class="${cls}" x1="1" x2="21" y1="5" y2="5"/></svg>${escapeHtml(label)}</span>`).join('')}</div>`;
}

/**
 * Days of the selected period, in order, as SQLite's local date keys.
 * @param {string} period
 * @param {Date} now
 * @param {number} cycleStartDay
 * @returns {{ keys: string[], todayIdx: number }}
 */
function periodDays(period, now, cycleStartDay) {
  /** @type {Date} */
  let start;
  let count;
  if (period === 'month') {
    const c = billingCycle(cycleStartDay, now);
    start = c.start;
    count = Math.round((c.end.getTime() - c.start.getTime()) / 86400000);
  } else {
    count = period === 'week' ? 7 : 30;
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (count - 1));
  }
  const keys = Array.from({ length: count }, (_, i) => dayKey(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)));
  return { keys, todayIdx: keys.indexOf(dayKey(now)) };
}

/**
 * A chart's text alternative: the plotted values as a table, collapsed under the chart.
 * @param {string} id @param {string[]} head @param {string[]} rows
 */
function asTable(id, head, rows) {
  return `<details class="astable" id="${id}" data-keep><summary>Show as table</summary>${table(head, rows)}</details>`;
}

/**
 * The "Spend over time" section for the selected period.
 * @param {ViewModel} m
 */
function spendCharts(m) {
  const { cfg } = m;
  const d = /** @type {import('./usage').Details} */ (m.details);
  const st = /** @type {import('./usage').Status} */ (m.status);
  const summary = /** @type {import('./usage').Summary} */ (m.summary);
  const now = new Date(m.now ?? Date.now());
  const price = num(cfg.usdPerCredit);
  const money = (/** @type {number} */ c) => usd(c, cfg);
  const fmt = (/** @type {number} */ c, /** @type {boolean} */ whole) => (price <= 0 ? int(c) : whole ? `$${int(c * price)}` : usd(c, cfg));
  const e = escapeHtml;
  const dayBudget = num(st.dayBudget);
  const budget = num(cfg.monthlyBudget);
  /** Cost of a chart row: 0 without calls, '—' when its calls have no price. @param {Record<string, any> | undefined} r */
  const cost = (r) => (r ? groupUsd(r, cfg) : usd(0, cfg));
  const parts = [];
  const chatNote = d.vscode.daily.some((r) => num(r.credits) > 0)
    ? `<p class="muted">${d.period === 'today' ? 'Without Local chat, whose cost is known per day only.' : 'Cost includes Local chat where VS Code recorded it; calls are Copilot CLI only.'}</p>` : '';

  if (d.period === 'today') {
    const byHour = new Map(d.hourly.map((r) => [num(r.hour), r]));
    const nowHour = now.getHours();
    const points = Array.from({ length: 24 }, (_, h) => {
      const r = byHour.get(h);
      const v = r ? num(r.credits) : 0;
      return { label: `${pad2(h)}:00`, value: v, future: h > nowHour, tip: `${pad2(h)}:00–${pad2(h)}:59: ${cost(r)} · ${int(r ? r.calls : 0)} calls` };
    });
    const peak = points.reduce((a, b) => (b.value > a.value ? b : a), points[0]);
    parts.push(`<figure><figcaption>Spend by hour today</figcaption>${barChart({ id: 'ch-hour', title: 'Spend by hour today', desc: `${money(points.reduce((a, p) => a + p.value, 0))} today; the most expensive hour was ${peak.label} with ${money(peak.value)}.`, points, price, fmt })}
      ${asTable('tbl-hour', ['Hour', '#Calls', '#Cost'], points.filter((p) => p.value > 0).map((p) => `<tr><td>${e(p.label)}</td><td class="n">${int(byHour.get(Number(p.label.slice(0, 2)))?.calls)}</td><td class="n">${e(cost(byHour.get(Number(p.label.slice(0, 2)))))}</td></tr>`))}</figure>`);
    return parts.join('') + chatNote;
  }

  if (d.period === 'all') {
    const rows = rowsWithChat(d.monthly, d.vscode.daily, 'month').filter((r) => /^\d{4}-\d{2}$/.test(String(r.month))).slice(0, 60).reverse();
    if (!rows.length) return '';
    const points = rows.map((r) => ({ label: monthLabel(String(r.month)), value: num(r.credits), tip: `${monthLabel(String(r.month))}: ${cost(r)} · ${budget > 0 && fullyPriced(r) ? `${percent(budgetPercent(num(r.credits), budget))}% of the monthly budget · ` : ''}${int(r.calls)} calls` }));
    const over = points.filter((p) => budget > 0 && p.value > budget).length;
    parts.push(`<figure><figcaption>Spend per calendar month</figcaption>${barChart({ id: 'ch-month', title: 'Spend per calendar month', desc: `${points.length} months from ${points[0].label} to ${points[points.length - 1].label}; ${over} above the monthly budget of ${money(budget)}.`, points, ref: { value: budget, label: `Monthly budget ${money(budget)}` }, price, fmt })}
      ${asTable('tbl-month', ['Month', '#Calls', '#Cost', '#vs budget'], points.map((p, i) => `<tr><td>${e(p.label)}</td><td class="n">${int(rows[i].calls)}</td><td class="n">${e(cost(rows[i]))}</td><td class="n">${budget > 0 && fullyPriced(rows[i]) ? `${percent(budgetPercent(p.value, budget))}%` : '—'}</td></tr>`).reverse())}</figure>`);
    return parts.join('') + chatNote;
  }

  const { keys, todayIdx } = periodDays(d.period, now, num(cfg.billingCycleStartDay) || 1);
  const byDay = new Map(rowsWithChat(d.daily, d.vscode.daily, 'day').map((r) => [String(r.day), r]));
  const lastIdx = todayIdx >= 0 ? todayIdx : keys.length - 1;
  /** @type {ChartPoint[]} */
  const points = keys.map((k, i) => {
    const r = byDay.get(k);
    const v = r ? num(r.credits) : 0;
    const vs = dayBudget > 0 && !(r && !fullyPriced(r)) ? ` · ${percent(budgetPercent(v, budget, num(cfg.workdays)))}% of the daily budget` : '';
    return { label: dayLabel(k), value: v, future: i > lastIdx, tip: i > lastIdx ? `${dayLabel(k)}: not yet` : `${dayLabel(k)}: ${cost(r)}${vs} · ${int(r ? r.calls : 0)} calls` };
  });
  const past = points.slice(0, lastIdx + 1);
  const total = past.reduce((a, p) => a + p.value, 0);
  const peak = past.reduce((a, b) => (b.value > a.value ? b : a), past[0] || points[0]);
  const overDays = past.filter((p) => dayBudget > 0 && p.value > dayBudget).length;
  parts.push(`<figure><figcaption>Daily spend</figcaption>${barChart({
    id: 'ch-daily', title: 'Daily spend',
    desc: `${money(total)} from ${points[0].label} to ${past[past.length - 1].label}; highest ${money(peak.value)} on ${peak.label}; ${overDays} of ${past.length} days above the daily budget of ${money(dayBudget)}.`,
    points, ref: { value: dayBudget, label: `Daily budget ${money(dayBudget)}` }, price, fmt,
  })}
    ${asTable('tbl-daily', ['Day', '#Calls', '#Cost', '#vs daily budget'], past.map((p, i) => ({ p, r: byDay.get(keys[i]) })).filter((x) => x.p.value > 0).reverse()
    .map(({ p, r }) => `<tr><td>${e(p.label)}</td><td class="n">${int(r ? r.calls : 0)}</td><td class="n">${e(cost(r))}</td><td class="n">${dayBudget > 0 && (!r || fullyPriced(r)) ? `${percent(budgetPercent(p.value, budget, num(cfg.workdays)))}%` : '—'}</td></tr>`))}</figure>`);

  if (d.period === 'month') {
    let run = 0;
    const n = points.length;
    const cumPoints = points.map((p, i) => {
      run += i <= lastIdx ? p.value : 0;
      const pace = budget * ((i + 1) / n);
      return { ...p, tip: i > lastIdx ? `${p.label}: even pace ${money(pace)}` : `${p.label}: ${money(run)} so far (${money(p.value)} that day) · even pace ${money(pace)}` };
    });
    const incomplete = incompleteMonth(summary);
    const forecast = incomplete || st.forecastInsufficientData ? 0 : num(st.forecastCredits);
    const month = num(summary.monthCredits);
    const ahead = month - budget * ((lastIdx + 1) / n);
    parts.push(`<figure><figcaption>This billing month against the budget</figcaption>
      ${legend([['cum', 'Spent so far'], ['fc', 'Forecast'], ['pace', 'Even pace to the budget'], ['ref', 'Budget']])}
      ${cumulativeChart({
    id: 'ch-cum', title: 'This billing month against the budget',
    desc: incomplete ? `${periodUsd(summary, 'month', cfg)} spent by ${points[lastIdx].label}; some calls have no recorded price, so there is no forecast. The budget is ${money(budget)}.`
      : `${money(month)} spent by ${points[lastIdx].label}, ${money(Math.abs(ahead))} ${ahead > 0 ? 'ahead of' : 'behind'} the even pace; ${forecast > 0 ? `forecast ${money(forecast)} at the end of the cycle against` : 'not enough data for a forecast yet;'} a budget of ${money(budget)}.`,
    points: cumPoints, todayIdx: lastIdx, budget, forecast, price, fmt, money,
  })}
      ${asTable('tbl-cum', ['Day', '#Spent that day', '#Spent so far', '#Even pace'], cumPoints.slice(0, lastIdx + 1).map((p, i) => {
    const so = points.slice(0, i + 1).reduce((a, q) => a + q.value, 0);
    return `<tr><td>${e(p.label)}</td><td class="n">${e(money(p.value))}</td><td class="n">${e(money(so))}</td><td class="n">${e(money(budget * ((i + 1) / n)))}</td></tr>`;
  }).reverse())}</figure>`);
  }
  return parts.join('') + chatNote;
}

/**
 * The live Copilot CLI session, if one is making model calls.
 * @param {ViewModel} m
 */
function liveHtml(m) {
  const { cfg, summary } = m;
  if (!summary || !summary.lastSession || !isLive(summary, m.now ?? Date.now())) return '';
  const l = summary.lastSession;
  const e = escapeHtml;
  const ctxWarn = num(cfg.warnContextTokens) > 0 && num(l.contextTokens) >= num(cfg.warnContextTokens);
  const what = cfg.hidePrompts ? '<span class="muted">(hidden)</span>' : e(firstCodePoints(String(l.summary || ''), 160));
  const facts = [
    `${int(l.calls)} model calls${pricingNote(l)}`,
    l.model ? e(l.model) : '',
    l.effort ? `effort ${e(l.effort)}${l.effort === 'max' ? ' <span class="flag">expensive</span>' : ''}` : '',
    `context ${tokens(l.contextTokens)} tokens${ctxWarn ? ' <span class="flag">large</span>' : ''}`,
    l.cwd ? e(path.basename(String(l.cwd))) : '',
    `last call ${e(localTime(l.lastAt))}`,
  ].filter(Boolean);
  const others = liveSessions(summary, true).slice(1);
  if (others.length) facts.push(`${int(others.length)} more live session${others.length === 1 ? '' : 's'}, ${e(usd(others.reduce((a, o) => a + num(o.credits), 0), cfg))}`);
  return `<section class="live" aria-labelledby="h-live"><h2 id="h-live"><span class="pulse" aria-hidden="true">●</span> Live Copilot CLI session</h2>
    <div class="liverow"><span class="amount">${e(usd(l.credits, cfg))}</span><span>${facts.join(' · ')}</span></div>
    ${what ? `<div class="muted">${what}</div>` : ''}</section>`;
}

/**
 * "Am I OK?": the month against the budget, then today, remaining, forecast and pace.
 * @param {ViewModel} m
 */
function budgetHtml(m) {
  const { cfg } = m;
  const summary = /** @type {import('./usage').Summary} */ (m.summary);
  const status = /** @type {import('./usage').Status} */ (m.status);
  const e = escapeHtml;
  const $ = (/** @type {unknown} */ c) => e(usd(c, cfg));
  const now = new Date(m.now ?? Date.now());
  const budget = num(cfg.monthlyBudget);
  const month = num(summary.monthCredits);
  // Too few working days so far: no forecast instead of a wrong one.
  const incomplete = incompleteMonth(summary);
  const forecast = incomplete || status.forecastInsufficientData ? 0 : num(status.forecastCredits);
  const noForecast = incomplete ? 'no forecast: some calls have no recorded price' : 'not enough data for a forecast yet';
  const spent = periodUsd(summary, 'month', cfg);
  const used = periodPercent(summary, 'month', status.monthPct);
  const dayBudget = num(status.dayBudget);
  const cycle = billingCycle(num(cfg.billingCycleStartDay) || 1, now);
  const daysLeft = Math.max(1, Math.ceil((cycle.end.getTime() - now.getTime()) / 86400000));
  const over = num(status.overBudgetCredits) > 0;
  const pct = num(status.monthPct);
  const fill = Math.min(100, Math.max(0, pct));
  const fpos = budget > 0 ? Math.min(100, (forecast / budget) * 100) : 0;
  const ends = dayLabel(dayKey(new Date(cycle.end.getTime() - 1)));
  const meterText = `${spent} of ${usd(budget, cfg)} this billing month (${used}) · ${forecast > 0 ? `forecast ${usd(forecast, cfg)} by ${ends}` : noForecast}`;
  const meter = `<div class="meter"><svg width="100%" height="16" role="img" aria-label="${e(meterText)}">
      <rect class="m-track" x="0" y="4" width="100%" height="8" rx="4"/>
      ${fill > 0 ? `<rect class="m-fill${over ? ' over' : ''}" x="0" y="4" width="${f1(fill)}%" height="8" rx="4"/>` : ''}
      ${forecast > 0 ? `<line class="m-fc" x1="${f1(fpos)}%" x2="${f1(fpos)}%" y1="0" y2="16"/>` : ''}</svg>
    <div class="meter-l"><span><strong>${e(spent)}</strong> of ${$(budget)} this billing month (${used})${over ? ' <span class="flag bad">over budget</span>' : ''}</span>
      <span class="muted">${forecast > 0 ? `┊ forecast ${$(forecast)} by ${e(ends)}` : noForecast}</span></div></div>`;
  /** @param {string} key */
  const chatPart = (key) => {
    const c = num(/** @type {Record<string, any>} */ (summary)[key]);
    return c > 0 ? `<br>${$(c)} of it Local chat` : '';
  };
  /** @type {'' | 'warn' | 'bad'} */
  const levelCls = status.level === 'error' ? 'bad' : status.level === 'warning' ? 'warn' : '';
  const tiles = [
    tile('This month', e(spent), `${summary.pricing?.month === 'unknown' ? 'no recorded prices' : `${credits(month)} / ${credits(budget)} credits · ${used}`}${chatPart('chatMonthCredits')}`, levelCls),
    tile('Today', e(periodUsd(summary, 'day', cfg)), `${summary.pricing?.day === 'unknown' ? 'no recorded prices' : `${periodPercent(summary, 'day', status.dayPct)} of the ${$(dayBudget)} daily budget`}${chatPart('chatDayCredits')}`, num(status.dayPct) >= 100 ? 'warn' : ''),
    over
      ? tile('Over budget', $(status.overBudgetCredits), incomplete ? 'or more, above your monthly budget' : 'above your monthly budget', 'bad')
      : incomplete ? tile('Remaining', '—', 'some calls have no recorded price') : tile('Remaining', $(budget - month), `${credits(budget - month)} credits left · ${int(daysLeft)} days to go`),
    tile('Per day left', over || incomplete ? '—' : $((budget - month) / daysLeft), over ? 'the budget is used up' : incomplete ? 'some calls have no recorded price' : `to stay within the budget until ${e(ends)}`),
    forecast > 0
      ? tile('Forecast', $(forecast), `month end, range ${$(status.forecastLowCredits)} to ${$(status.forecastHighCredits)}`, forecast > budget ? 'warn' : '')
      : tile('Forecast', '—', incomplete ? 'some calls have no recorded price' : 'not enough data yet'),
    tile('Last hour', e(periodUsd(summary, 'hour', cfg)), summary.pricing?.hour === 'unknown' ? 'no recorded prices' : 'burn rate per hour'),
  ].join('');
  return `<section class="budget" aria-label="Budget">${meter}<div class="tiles">${tiles}</div></section>`;
}

/**
 * The change against the previous window, in words; the arrow and colour only repeat them.
 * @param {number} cur @param {number} prev @param {string} what
 */
function deltaHtml(cur, prev, what) {
  if (prev <= 0 && cur <= 0) return '';
  if (prev <= 0) return `<span class="delta up">▲ new: nothing ${escapeHtml(what)}</span>`;
  const pct = ((cur - prev) / prev) * 100;
  if (Math.abs(pct) < 1) return `<span class="delta">about the same as ${escapeHtml(what)}</span>`;
  return pct > 0
    ? `<span class="delta up">▲ ${int(pct)}% more than ${escapeHtml(what)}</span>`
    : `<span class="delta down">▼ ${int(-pct)}% less than ${escapeHtml(what)}</span>`;
}

/** @param {string} iso */
function shortTime(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * @param {ViewModel} m
 * @returns {string}
 */
function dataHtml(m) {
  const { cfg } = m;
  if (m.error) return errorData(m.error);
  if (m.loading) return '<p class="muted" role="status">Reading the usage data…</p>';
  if (m.noStore || !m.summary || !m.status || !m.details) return noStoreHtml(cfg);
  const { summary, status, details: d } = m;
  const t = d.totals;
  const total = num(t.credits);
  const budget = num(cfg.monthlyBudget);
  const maxOf = scales();
  /** Part of the budget a day or month used. @param {Record<string, any>} r @param {number} [periods] */
  const ofBudget = (r, periods = 1) => (!fullyPriced(r) || budget <= 0 || periods <= 0 ? '—' : `${percent(budgetPercent(num(r.credits), budget, periods))}%`);
  /** @param {unknown} c */
  const $ = (c) => escapeHtml(usd(c, cfg));
  /** @param {unknown} c */
  const share = (c) => (c != null && total > 0 && priced >= calls ? `${((num(c) / total) * 100).toFixed(1)}%` : '—');
  const e = escapeHtml;

  const prompts = num(t.prompts);
  const calls = num(t.calls);
  const sessions = num(t.sessions);
  const cacheHit = num(t.cacheMeasuredInput) > 0 ? `${dec1((num(t.cacheMeasuredReads) / num(t.cacheMeasuredInput)) * 100)}%` : '';
  const activeHours = num(t.pricedBusyMs) / 3600000;
  // Averages use only the calls that belong to a prompt or session and have a price.
  const priced = num(t.pricedCalls ?? calls);
  const costNote = priced === calls ? `${credits(total)} credits` : priced ? `partial: ${int(priced)} of ${int(calls)} calls priced` : 'no cost recorded';
  /** @param {unknown} sum @param {number} count */
  const average = (sum, count) => (sum != null && count > 0 ? $(num(sum) / count) : '—');
  /** @param {Record<string, any>} r @param {string} note */
  const premium = (r, note) => {
    const missing = num(r.missingMultipliers);
    return tile('Premium requests', credits(r.premiumRequests), r.premiumRequests == null ? 'no multipliers recorded' : missing ? `partial: ${int(missing)} without a multiplier` : note);
  };
  /** Average multiplier of a model and how many requests have none. @param {Record<string, any>} r */
  const mult = (r) => (r.multiplier == null ? '—' : `×${credits(r.multiplier)}${num(r.missingMultipliers) ? ` · ${int(r.missingMultipliers)} missing` : ''}`);
  const refsBy = Object.fromEntries(d.refs.map((r) => [String(r.refType), num(r.count)]));
  const filesBy = Object.fromEntries(d.files.map((r) => [String(r.tool), num(r.files)]));

  const periodButtons = Object.entries(PERIOD_LABELS)
    .map(([k, label]) => `<button class="${k === d.period ? 'on' : ''}" aria-pressed="${k === d.period}" data-period="${e(k)}">${e(label)}</button>`).join('');
  const toolbar = `<div class="toolbar" role="toolbar" aria-label="Period">${periodButtons}<button data-action="refresh">Refresh</button>
    <span class="muted">${e(PERIOD_LABELS[d.period] || d.period)}${t.firstAt ? ` · data from ${e(localTime(t.firstAt))} to ${e(localTime(t.lastAt))}` : ''}</span></div>`;

  // 6.7: the selected period so far against as long a stretch of the previous one.
  const c = m.comparison && m.comparison.period === d.period ? m.comparison : null;
  const compareLine = c
    ? `<p class="compare">Compared with ${e(c.label)} (${e(shortTime(c.from))} – ${e(shortTime(c.to))}): <strong>${$(c.previous.credits)}</strong>, ${int(c.previous.calls)} calls, ${int(c.previous.sessions)} sessions.
      ${deltaHtml(total, c.previous.credits, 'then')}${c.previousFull ? ` <span class="muted">· ${e(c.previousFull.label[0].toUpperCase() + c.previousFull.label.slice(1))}: ${$(c.previousFull.credits)}.</span>` : ''}</p>`
    : '';

  let periodHtml;
  if (calls === 0) {
    const lastAt = summary.lastSession ? summary.lastSession.lastAt : '';
    const phrase = PERIOD_PHRASES[/** @type {keyof typeof PERIOD_PHRASES} */ (d.period)] || '';
    periodHtml = `<section class="empty" role="status"><p>No Copilot CLI usage ${e(phrase)}.${lastAt ? ` Last activity: ${e(localTime(lastAt))}.` : ''}</p>
      ${d.period !== 'all' && lastAt ? '<p><button data-period="all">Show all time</button></p>' : ''}</section>`;
  } else {
    const vscodeTotal = num(d.vscode.totals?.credits);
    const keyTiles = [
      ...(vscodeTotal > 0 ? [tile('Cost with Local chat', $(total + vscodeTotal), `${$(total)} Copilot CLI + ${$(vscodeTotal)} chat`)] : []),
      tile(vscodeTotal > 0 ? 'Copilot CLI cost' : 'Cost', calls && !priced ? '—' : $(total), `${costNote}${c ? `<br>${deltaHtml(total, c.previous.credits, 'before')}` : ''}`),
      tile('Model calls', int(calls), `${int(sessions)} sessions${c ? `<br>${deltaHtml(calls, c.previous.calls, 'before')}` : ''}`),
      tile('Prompts', int(prompts), prompts ? `${dec1(num(t.promptCalls ?? calls) / prompts)} calls per prompt` : ''),
      tile('Cost per prompt', average(t.promptCredits, prompts), priced ? `${$(total / priced)} per ${priced < calls ? 'priced ' : ''}call` : ''),
      tile('Cost per session', average(t.sessionCredits, sessions), ''),
      tile('Cache hit rate', cacheHit || '—', cacheHit ? `${tokens(t.cacheMeasuredReads)} of ${tokens(t.cacheMeasuredInput)} input tokens` : 'not recorded'),
      tile('Avg context', tokens(t.avgContext), `p50 ${tokens(d.percentiles.contextP50)} · p95 ${tokens(d.percentiles.contextP95)} · max ${tokens(t.maxContext)}`, num(t.avgContext) >= 150000 ? 'warn' : ''),
    ].join('');
    const moreTiles = [
      tile('Cost per active hour', activeHours > 0 ? $(num(t.timedCredits) / activeHours) : '—', activeHours > 0 ? `${dec1(activeHours)} h with a priced model call running` : 'not recorded'),
      tile('Tokens in / out', `${tokens(t.inputTokens)} / ${tokens(t.outputTokens)}`, `${tokens(t.reasoningTokens)} reasoning · ${tokens(t.cacheWriteTokens)} cache write`),
      tile('Latency', duration(t.avgDurationMs), `p50 ${duration(d.percentiles.durationP50)} · p95 ${duration(d.percentiles.durationP95)}`),
      tile('Time to first token', duration(t.avgTtftMs), `p95 ${duration(d.percentiles.ttftP95)}`),
      tile('Output speed', t.outputTokensPerSec == null ? '—' : `${int(t.outputTokensPerSec)} tok/s`, 'output tokens per generating second'),
      premium(t, 'legacy-billing equivalent (prompts × multiplier)'),
      tile('Compactions', int(t.compactions), `${int(t.contentFilterHits)} content-filter hits`),
      tile('Files', int(Object.values(filesBy).reduce((a, b) => a + b, 0)), Object.entries(filesBy).map(([k, v]) => `${int(v)} ${e(k)}`).join(' · ')),
      tile('Commits / PRs / issues', `${int(refsBy.commit)} / ${int(refsBy.pr)} / ${int(refsBy.issue)}`, 'referenced by sessions'),
    ].join('');

    const notes = insights(d);
    /** @param {unknown} h */
    const hour = (h) => `${String(num(h)).padStart(2, '0')}:00`;
    const hidden = !!cfg.hidePrompts;
    /** A name cell that filters the tables by its value. @param {unknown} v @param {string} scope */
    const pick = (v, scope) => `<td><button class="link" data-set-filter="${e(v)}" data-scope="${scope}" title="Show only rows that contain this">${e(v)}</button></td>`;

    const breakdowns = [
      ['Where the cost goes: token type', table(['Token type', '#Tokens', '#Cost', '#Share', ''],
        d.byTokenType.map((r) => `<tr><td>${e(TOKEN_TYPES.get(r.tokenType) ?? r.tokenType)}</td><td class="n">${tokens(r.tokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byTokenType), usd(r.credits, cfg))}</tr>`))],
      ['Who made the calls', table(['Initiator', '#Calls', '#Avg context', '#Cost', '#Share', ''],
        d.byInitiator.map((r) => `<tr><td>${e(r.initiator)}</td><td class="n">${int(r.calls)}</td><td class="n">${tokens(r.avgContext)}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byInitiator), groupUsd(r, cfg))}</tr>`))],
      ['Reasoning effort', table(['Effort', '#Calls', '#Avg context', '#Reasoning tokens', '#Cost', '#Share', ''],
        d.byEffort.map((r) => `<tr><td>${e(r.effort)}</td><td class="n">${int(r.calls)}</td><td class="n">${tokens(r.avgContext)}</td><td class="n">${tokens(r.reasoningTokens)}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byEffort), groupUsd(r, cfg))}</tr>`))],
      ['Repositories', table(['Repository / folder', '#Sessions', '#Calls', '#Cost', '#Share', ''],
        d.byRepo.map((r) => `<tr>${pick(r.repo, 'repo')}<td class="n">${int(r.sessions)}</td><td class="n">${int(r.calls)}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byRepo), groupUsd(r, cfg))}</tr>`), 'repo')],
    ];
    const wide = [
      ['Models', table(['Model', '#Calls', '#Avg user multiplier', '#Input', '#Cache read', '#Output', '#Avg latency', '#Cost', '#Share', ''],
        d.byModel.map((r) => `<tr>${pick(r.model, 'model')}<td class="n">${int(r.calls)}</td><td class="n">${mult(r)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${tokens(r.cacheReadTokens)}</td><td class="n">${tokens(r.outputTokens)}</td><td class="n">${duration(r.avgDurationMs)}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byModel), groupUsd(r, cfg))}</tr>`), 'model')],
      ['Most expensive sessions', table(['Session', 'Folder', '#Prompts', '#Calls', '#Files', '#Max context', 'Effort', '#Cost', 'Last call'],
        d.topSessions.map((r) => `<tr><td class="wrap" title="${e(r.id)}">${hidden ? '<span class="muted">(hidden)</span>' : e(firstCodePoints(String(r.summary || r.id || ''), 110))}</td><td>${e(path.basename(String(r.cwd || '')))}</td><td class="n">${int(r.prompts)}</td><td class="n">${int(r.calls)}</td><td class="n">${int(r.files)}</td><td class="n">${tokens(r.maxContext)}</td><td>${e(r.effort || '—')}</td><td class="n">${e(groupUsd(r, cfg))}</td><td>${e(localTime(r.lastAt))}</td></tr>`), 'session')],
      ['Most expensive prompts', table(['Prompt', 'Folder', '#Calls', 'Ran for', '#Cost'],
        d.topPrompts.map((r) => `<tr><td class="wrap" title="${e(`${r.sid} · turn ${int(r.turn)}`)}">${hidden ? `<span class="muted">(hidden · turn ${int(r.turn)})</span>` : e(r.prompt || `(turn ${int(r.turn)})`)}</td><td>${e(path.basename(String(r.cwd || '')))}</td><td class="n">${int(r.calls)}</td><td>${duration(Date.parse(String(r.lastAt)) - Date.parse(String(r.firstAt)))}</td><td class="n">${e(groupUsd(r, cfg))}</td></tr>`), 'prompt')],
    ];
    const more = [
      ['Context size per call', table(['Context', '#Calls', '#Avg cost per call', '#Cost', '#Share', ''],
        d.byContext.map((r) => `<tr><td>${CONTEXT_BUCKETS[/** @type {keyof typeof CONTEXT_BUCKETS} */ (num(r.bucket))] || '—'}</td><td class="n">${int(r.calls)}</td><td class="n">${fullyPriced(r) ? $(r.avgCredits) : '—'}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byContext), groupUsd(r, cfg))}</tr>`))],
      ['Finish reasons', table(['Reason', '#Calls', '#Cost', '#Share'],
        d.byFinish.map((r) => `<tr><td>${e(r.finishReason)}</td><td class="n">${int(r.calls)}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${share(r.credits)}</td></tr>`))],
      ['Hour of day', table(['Hour', '#Calls', '#Cost', ''],
        d.hourly.map((r) => `<tr><td>${hour(r.hour)}</td><td class="n">${int(r.calls)}</td><td class="n">${e(groupUsd(r, cfg))}</td>${bar(r.credits, maxOf(d.hourly), `${hour(r.hour)} · ${groupUsd(r, cfg)}`)}</tr>`))],
      ['Day of week', table(['Day', '#Days', '#Calls', '#Cost', '#Avg per day', ''],
        d.weekday.map((r) => `<tr><td>${WEEKDAYS[num(r.weekday)] || '—'}</td><td class="n">${int(r.days)}</td><td class="n">${int(r.calls)}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${average(fullyPriced(r) ? r.credits : null, Math.max(1, num(r.days)))}</td>${bar(r.credits, maxOf(d.weekday), groupUsd(r, cfg))}</tr>`))],
      ['Daily', table(['Day', '#Sessions', '#Calls', '#Input', '#Output', '#Cost', '#vs daily budget', ''],
        d.daily.map((r) => `<tr><td>${e(r.day)}</td><td class="n">${int(r.sessions)}</td><td class="n">${int(r.calls)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${tokens(r.outputTokens)}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${ofBudget(r, num(cfg.workdays))}</td>${bar(r.credits, maxOf(d.daily), `${r.day} · ${groupUsd(r, cfg)}`)}</tr>`), 'day')],
      ['Weekly', table(['Week', 'From', '#Calls', '#Cost', ''],
        d.weekly.map((r) => `<tr><td>${e(r.week)}</td><td>${e(r.fromDay)}</td><td class="n">${int(r.calls)}</td><td class="n">${e(groupUsd(r, cfg))}</td>${bar(r.credits, maxOf(d.weekly), groupUsd(r, cfg))}</tr>`))],
      ['Monthly', table(['Month', '#Active days', '#Sessions', '#Calls', '#Input', '#Cost', '#vs budget', ''],
        d.monthly.map((r) => `<tr><td>${e(r.month)}</td><td class="n">${int(r.activeDays)}</td><td class="n">${int(r.sessions)}</td><td class="n">${int(r.calls)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${e(groupUsd(r, cfg))}</td><td class="n">${ofBudget(r)}</td>${bar(r.credits, maxOf(d.monthly), `${r.month} · ${groupUsd(r, cfg)}`)}</tr>`))],
    ];
    /** @param {string[][]} list */
    const render = (list) => list.map(([h, body]) => `<section><h2>${e(h)}</h2>${body}</section>`).join('');
    const filterBar = `<div class="filterbar" role="search">
      <label for="flt">Filter tables</label>
      <input type="search" id="flt" placeholder="Repository, model, session or prompt text" autocomplete="off" spellcheck="false">
      <select id="flt-scope" aria-label="Tables to filter">${Object.entries(FILTER_SCOPES).map(([k, label]) => `<option value="${k}">${e(label)}</option>`).join('')}</select>
      <button data-action="clearFilter">Clear</button>
      <span id="flt-count" class="muted" aria-live="polite"></span></div>`;
    const charts = spendCharts(m);
    periodHtml = `<div class="tiles">${keyTiles}</div>
  ${notes.length ? `<section class="insights" aria-labelledby="h-ins"><h2 id="h-ins">What drives the cost</h2><ul>${notes.map((n) => `<li>${e(n)}</li>`).join('')}</ul></section>` : ''}
  ${charts ? `<section class="charts" aria-labelledby="h-time"><h2 id="h-time">Spend over time</h2><div class="chartgrid">${charts}</div></section>` : ''}
  <h2 class="big">Breakdown</h2>
  ${filterBar}
  <div class="grid2">${render(breakdowns)}</div>
  ${render(wide)}
  <details class="more" id="more-metrics" data-keep><summary>More metrics</summary>
    <div class="tiles">${moreTiles}</div>
    <div class="grid2">${render(more)}</div>
  </details>
  ${Array.isArray(d.errors) && d.errors.length ? `<p class="muted" role="status"><strong>Some breakdowns could not be computed:</strong> ${e(d.errors.join(' · '))}</p>` : ''}`;
  }

  // VS Code records a cost for some chat requests only. It counts toward the budget (chat-budget.js);
  // the breakdowns by model, repository and so on stay Copilot CLI only.
  const v = d.vscode;
  const vt = v.totals || {};
  const toolSamples = num(vt.toolRoundSamples ?? vt.requests);
  const chatTotal = chatCost(vt, cfg);
  const chatCostSub = num(vt.requestsWithCost) === 0
    ? 'VS Code recorded no cost for these requests'
    : `${chatTotal.coverage ? `recorded for ${chatTotal.coverage} requests` : 'recorded for every request'} · counted in the budget above`;
  /** @param {Record<string, any>} r */
  const chatCell = (r) => {
    const c = chatCost(r, cfg);
    return `<td class="n">${c.cost}${c.coverage ? ` <span class="muted">(${c.coverage} requests)</span>` : ''}</td>`;
  };
  const vscodeHtml = !cfg.importHistory && num(vt.requests) === 0
    ? '<p class="muted">Turn on copilotMeter.importHistory to see Local chat usage.</p>'
    : num(vt.requests) === 0
    ? '<p class="muted">No Local chat requests with token data in this period.</p>'
    : `<div class="tiles">
        ${tile('Requests', int(vt.requests), `${int(vt.sessions)} chat sessions`)}
        ${tile('Recorded cost', chatTotal.cost, chatCostSub)}
        ${tile('Prompt tokens', tokens(vt.promptTokens), `avg ${tokens(vt.avgPrompt)} per request`)}
        ${tile('Output tokens', tokens(vt.outputTokens), '')}
        ${tile('Tool rounds', vt.toolRounds == null ? '—' : int(vt.toolRounds), toolSamples ? `${dec1(num(vt.toolRounds) / toolSamples)} per request${toolSamples < num(vt.requests) ? `, recorded for ${int(toolSamples)} of ${int(vt.requests)}` : ''}` : 'not recorded')}
        ${premium(vt, 'sum of the model multipliers shown per request')}
        ${tile('Avg response time', duration(vt.avgElapsedMs), `${e(localTime(vt.firstAt))} – ${e(localTime(vt.lastAt))}`)}
      </div>
      <div class="grid2">
        <section><h2>Local chat by model</h2>${table(['Model', '#Requests', '#Avg multiplier', '#Prompt tokens', '#Output', '#Recorded cost', ''],
          v.byModel.map((r) => `<tr><td>${e(r.model)}</td><td class="n">${int(r.requests)}</td><td class="n">${mult(r)}</td><td class="n">${tokens(r.promptTokens)}</td><td class="n">${tokens(r.outputTokens)}</td>${chatCell(r)}${bar(r.promptTokens, maxOf(v.byModel, 'promptTokens'), `${tokens(r.promptTokens)} prompt tokens`)}</tr>`), 'model')}</section>
        <section><h2>Local chat by workspace</h2>${table(['Workspace', '#Sessions', '#Requests', '#Prompt tokens', '#Recorded cost', ''],
          v.byWorkspace.map((r) => `<tr data-match="${e(r.workspace)}"><td>${e(path.basename(String(r.workspace || '')) || r.workspace)}</td><td class="n">${int(r.sessions)}</td><td class="n">${int(r.requests)}</td><td class="n">${tokens(r.promptTokens)}</td>${chatCell(r)}${bar(r.promptTokens, maxOf(v.byWorkspace, 'promptTokens'), `${tokens(r.promptTokens)} prompt tokens`)}</tr>`), 'repo')}</section>
        <section><h2>Local chat by day</h2>${table(['Day', '#Requests', '#Prompt tokens', '#Output', '#Recorded cost', ''],
          v.daily.map((r) => `<tr><td>${e(r.day)}</td><td class="n">${int(r.requests)}</td><td class="n">${tokens(r.promptTokens)}</td><td class="n">${tokens(r.outputTokens)}</td>${chatCell(r)}${bar(r.promptTokens, maxOf(v.daily, 'promptTokens'), `${r.day} · ${tokens(r.promptTokens)}`)}</tr>`), 'day')}</section>
      </div>`;

  const history = cfg.importHistory ? m.history || null : null;
  const historyError = cfg.importHistory ? m.historyError || '' : '';
  const historyNote = !cfg.importHistory
    ? 'Importing older sessions is off (copilotMeter.importHistory in VS Code Settings).'
    : (history
      ? `History: ${int(history.cliCalls)} older Copilot CLI calls from ${int(history.cliSessions)} sessions found only in session-state/events.jsonl${cfg.showVscodeChat ? `, and ${int(history.vscodeRequests)} Local chat requests from ${int(history.vscodeSessions)} sessions` : ''}; rebuilt ${e(localTime(history.builtAt))}.${num(history.skipped) ? ` ${int(history.skipped)} unreadable records were left out.` : ''}`
      : historyError ? '' : 'History of older sessions is being imported…')
      + (historyError ? ` <strong>The last history import failed:</strong> ${e(historyError)}` : '');

  return `${liveHtml(m)}
  ${budgetHtml(m)}
  ${toolbar}
  ${compareLine}
  ${periodHtml}
  ${cfg.showVscodeChat ? `<h2 class="big">Local agent sessions in VS Code <span class="muted">(counted in your budget; the breakdowns above are Copilot CLI only)</span></h2>
  ${vscodeHtml}` : ''}
  <p class="muted">Sources: Copilot CLI session store (${e(cfg.dbPath)})${cfg.importHistory ? ', Copilot CLI session-state/*/events.jsonl and VS Code chatSessions' : ''}. ${historyNote}
    Dollar amounts assume ${e(usd(1, cfg))} per AI credit and 10⁹ nano-AIU per credit. ${cfg.importHistory ? '<button data-action="rebuild">Re-import history</button>' : ''}</p>`;
}

/**
 * @param {ViewModel} m
 * @returns {ViewParts}
 */
function detailsParts(m) {
  const now = m.now ?? Date.now();
  return {
    header: headerHtml(m),
    data: dataHtml(m),
    hookWarn: hookWarnHtml(m.hook),
    pause: pauseHtml(m.pausedUntil, now),
    ...settingValues(m.cfg),
  };
}

const WIDTHS = Array.from({ length: 101 }, (_, i) => `.w${i}{width:${i}%}`).join('');

const STYLE = `
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 20px 28px; max-width: 1400px; }
  body.busy #data { opacity: .6; }
  h1 { font-size: 1.35em; margin: 16px 0 2px; } h2 { font-size: 1.05em; margin: 26px 0 8px; }
  h2.big { font-size: 1.2em; margin-top: 36px; padding-top: 14px; border-top: 1px solid var(--vscode-panel-border); }
  .muted { color: var(--vscode-descriptionForeground); }
  .sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 14px 0 4px; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; padding: 4px 12px; border-radius: 3px; cursor: pointer; font: inherit; }
  button.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; margin-top: 10px; }
  .tile { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px 12px; }
  .tile .l { color: var(--vscode-descriptionForeground); font-size: .9em; }
  .tile .v { font-size: 1.45em; font-weight: 600; font-variant-numeric: tabular-nums; margin: 2px 0; }
  .tile .s { color: var(--vscode-descriptionForeground); font-size: .85em; }
  .tile.bad { border-color: var(--vscode-errorForeground); } .tile.bad .v, .tile.bad .flag { color: var(--vscode-errorForeground); }
  .tile.warn { border-color: var(--vscode-editorWarning-foreground); }
  .insights { margin: 14px 0 0; padding: 4px 14px 8px; border-left: 3px solid var(--vscode-charts-blue, var(--vscode-focusBorder)); background: var(--vscode-textBlockQuote-background); }
  .insights h2 { margin: 6px 0 4px; } .insights ul { margin: 0; padding-left: 18px; } .insights li { margin: 3px 0; }
  .live { margin: 12px 0 0; padding: 8px 14px 10px; border: 1px solid var(--vscode-charts-blue, var(--vscode-focusBorder)); border-radius: 6px; }
  .live h2 { margin: 2px 0 6px; font-size: 1em; } .live .pulse { color: var(--vscode-charts-blue, var(--vscode-focusBorder)); }
  .liverow { display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: baseline; }
  .liverow .amount { font-size: 1.45em; font-weight: 600; font-variant-numeric: tabular-nums; }
  .flag { font-size: .8em; text-transform: uppercase; letter-spacing: .04em; padding: 0 4px; border-radius: 3px; border: 1px solid currentColor; color: var(--vscode-editorWarning-foreground); }
  .flag.bad { color: var(--vscode-errorForeground); }
  .budget { margin-top: 14px; }
  .meter svg { display: block; overflow: visible; }
  .m-track { fill: var(--vscode-panel-border); } .m-fill { fill: var(--vscode-charts-blue, var(--vscode-focusBorder)); } .m-fill.over { fill: var(--vscode-errorForeground); }
  .m-fc { stroke: var(--vscode-foreground); stroke-width: 2; }
  .meter-l { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; font-variant-numeric: tabular-nums; }
  .compare { margin: 6px 0 0; }
  .delta { white-space: nowrap; } .delta.up { color: var(--vscode-editorWarning-foreground); } .delta.down { color: var(--vscode-testing-iconPassed, var(--vscode-charts-green)); }
  .chartgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 8px 28px; }
  figure { margin: 0; min-width: 0; } figcaption { font-weight: 600; margin: 4px 0 2px; }
  svg.chart { display: block; width: 100%; height: auto; max-width: 900px; font-family: var(--vscode-font-family); font-size: 13px; font-variant-numeric: tabular-nums; }
  .chart .grid { stroke: var(--vscode-panel-border); stroke-width: 1; } .chart .axis { stroke: var(--vscode-descriptionForeground); stroke-width: 1; }
  .chart .ax { fill: var(--vscode-descriptionForeground); }
  .chart .col { fill: var(--vscode-charts-blue, var(--vscode-focusBorder)); }
  .chart .hit { fill: transparent; } .chart .pt:hover .hit { fill: var(--vscode-list-hoverBackground); }
  .chart .guide { stroke: var(--vscode-descriptionForeground); stroke-width: 1; visibility: hidden; } .chart .pt:hover .guide { visibility: visible; }
  .chart .future:hover .hit { fill: transparent; }
  .ref { stroke: var(--vscode-descriptionForeground); stroke-width: 1.5; stroke-dasharray: 6 4; fill: none; }
  .pace { stroke: var(--vscode-descriptionForeground); stroke-width: 1.5; stroke-dasharray: 2 3; fill: none; }
  .cum { stroke: var(--vscode-charts-blue, var(--vscode-focusBorder)); stroke-width: 2; fill: none; stroke-linejoin: round; stroke-linecap: round; }
  .fc { stroke: var(--vscode-charts-blue, var(--vscode-focusBorder)); stroke-width: 2; stroke-dasharray: 5 4; fill: none; }
  .chart .dot { fill: var(--vscode-charts-blue, var(--vscode-focusBorder)); stroke: var(--vscode-editor-background); stroke-width: 2; }
  .chart .refl, .chart .vl { fill: var(--vscode-foreground); paint-order: stroke; stroke: var(--vscode-editor-background); stroke-width: 3px; stroke-linejoin: round; }
  .chart .refl { fill: var(--vscode-descriptionForeground); }
  .chart .cum, .chart .fc, .chart .dot, .chart .ref, .chart .pace, .chart .refl, .chart .vl { pointer-events: none; }
  .legend { display: flex; flex-wrap: wrap; gap: 2px 14px; font-size: .9em; color: var(--vscode-descriptionForeground); }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  details.astable, details.more { margin: 4px 0 0; } details.astable > summary, details.more > summary { cursor: pointer; color: var(--vscode-textLink-foreground); }
  details.more { margin-top: 24px; } details.more > summary { font-weight: 600; font-size: 1.05em; }
  .filterbar { display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; margin: 6px 0 0; }
  .filterbar input, .filterbar select { font: inherit; padding: 3px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 3px; }
  .filterbar input { width: 300px; max-width: 100%; }
  .filterbar input:focus, .filterbar select:focus { outline: 1px solid var(--vscode-focusBorder); }
  button.link { background: none; color: var(--vscode-textLink-foreground); padding: 0; text-align: left; }
  button.link:hover { text-decoration: underline; }
  .tbl { overflow-x: auto; }
  tr[hidden] { display: none; }
  .empty { margin: 14px 0; padding: 10px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  .empty h2 { margin-top: 4px; } .empty.error { border-color: var(--vscode-errorForeground); }
  details#settings { margin: 12px 0 4px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 8px 14px; }
  details#settings > summary { cursor: pointer; font-weight: 600; }
  .setgroups { display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 12px; margin-top: 10px; }
  fieldset { border: 1px solid var(--vscode-panel-border); border-radius: 6px; margin: 0; padding: 8px 12px 10px; min-width: 0; }
  legend { padding: 0 6px; font-weight: 600; }
  .set { display: grid; grid-template-columns: 1fr 130px; gap: 2px 10px; align-items: center; margin: 7px 0; }
  .set.check { grid-template-columns: 1fr auto; }
  .set .hint { grid-column: 1 / -1; color: var(--vscode-descriptionForeground); font-size: .85em; }
  .set input[type=number], .set input[type=text], .set select { width: 100%; box-sizing: border-box; font: inherit; padding: 3px 6px;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 3px; }
  .set input:invalid { border-color: var(--vscode-errorForeground); }
  .dot { color: var(--vscode-charts-blue, var(--vscode-focusBorder)); font-size: .8em; }
  .dot[hidden] { display: none; }
  .hookline { margin: 8px 0 0; } .hookline.error, .hookwarn.error { color: var(--vscode-errorForeground); }
  .hookline.warning, .hookwarn.warning { color: var(--vscode-editorWarning-foreground); }
  .pause { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--vscode-panel-border); }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(520px, 1fr)); gap: 0 28px; }
  table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); white-space: nowrap; }
  td.wrap { white-space: normal; min-width: 260px; }
  th { color: var(--vscode-descriptionForeground); font-weight: 500; } .n { text-align: right; }
  td.bar { width: 22%; min-width: 80px; }
  td.bar .b { display: block; height: 8px; border-radius: 0 4px 4px 0; background: var(--vscode-charts-blue, var(--vscode-focusBorder)); }
  tr:hover td { background: var(--vscode-list-hoverBackground); }
  ${WIDTHS}
`;

// The page script. Runs in the webview; it only posts messages and patches the parts it receives.
const SCRIPT = `
  const vscode = acquireVsCodeApi();
  const state = vscode.getState() || {};
  const save = (patch) => { Object.assign(state, patch); vscode.setState(state); };
  const byId = (id) => document.getElementById(id);
  const settings = byId('settings');
  const busy = (on) => { document.body.classList.toggle('busy', on); document.body.setAttribute('aria-busy', on ? 'true' : 'false'); };
  settings.open = !!state.settingsOpen;
  settings.addEventListener('toggle', () => save({ settingsOpen: settings.open }));
  if (state.scrollY) window.scrollTo(0, state.scrollY);
  let scrollTimer;
  window.addEventListener('scroll', () => { clearTimeout(scrollTimer); scrollTimer = setTimeout(() => save({ scrollY: window.scrollY }), 200); });

  // Filter box: narrows the rows of the filterable tables, in the page only (6.7).
  const applyFilter = () => {
    const input = byId('flt');
    const scopeEl = byId('flt-scope');
    if (!input || !scopeEl) return;
    const text = state.filter || '';
    const scope = state.filterScope || 'all';
    if (input.value !== text) input.value = text;
    if (scopeEl.value !== scope) scopeEl.value = scope;
    const q = text.trim().toLowerCase();
    let shown = 0;
    let total = 0;
    document.querySelectorAll('#data .tbl[data-filter]').forEach((box) => {
      const active = q !== '' && (scope === 'all' || box.dataset.filter === scope);
      let visible = 0;
      box.querySelectorAll('tbody tr').forEach((tr) => {
        const hit = !active || (tr.textContent + ' ' + (tr.dataset.match || '')).toLowerCase().includes(q);
        tr.hidden = !hit;
        if (hit) visible++;
        if (active) { total++; if (hit) shown++; }
      });
      const note = box.querySelector('.nomatch');
      if (note) note.hidden = visible > 0;
    });
    const count = byId('flt-count');
    if (count) count.textContent = q ? shown + ' of ' + total + ' rows match' : '';
  };
  const setFilter = (text, scope) => {
    save({ filter: text, filterScope: scope || state.filterScope || 'all' });
    applyFilter();
  };
  document.addEventListener('input', (e) => {
    if (e.target instanceof HTMLInputElement && e.target.id === 'flt') setFilter(e.target.value);
  });
  document.addEventListener('change', (e) => {
    if (e.target instanceof HTMLSelectElement && e.target.id === 'flt-scope') setFilter(state.filter || '', e.target.value);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && e.target instanceof HTMLInputElement && e.target.id === 'flt') setFilter('');
  });
  // Disclosures inside the data part keep their state across updates and restores.
  const openIds = new Set(state.open || []);
  const applyOpen = () => document.querySelectorAll('#data details[data-keep][id]').forEach((el) => { el.open = openIds.has(el.id); });
  document.addEventListener('toggle', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLDetailsElement) || !el.id || !el.hasAttribute('data-keep')) return;
    if (el.open) openIds.add(el.id); else openIds.delete(el.id);
    save({ open: [...openIds] });
  }, true);
  applyOpen();
  applyFilter();

  document.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button') : null;
    if (!b) return;
    if (b.dataset.setFilter !== undefined) {
      setFilter(b.dataset.setFilter, b.dataset.scope);
      const input = byId('flt');
      if (input) input.focus();
    } else if (b.dataset.action === 'clearFilter') {
      setFilter('', 'all');
    } else if (b.dataset.action === 'showSettings') {
      settings.open = true;
      save({ settingsOpen: true });
      settings.scrollIntoView({ block: 'start' });
      settings.querySelector('summary').focus();
    } else if (b.dataset.period) {
      busy(true);
      vscode.postMessage({ type: 'period', value: b.dataset.period });
    } else if (b.dataset.pause !== undefined) {
      vscode.postMessage({ type: 'pauseHardStops', minutes: Number(b.dataset.pause) });
    } else if (b.dataset.hook) {
      vscode.postMessage({ type: b.dataset.hook === 'remove' ? 'removeHook' : 'installHook' });
    } else if (b.dataset.action) {
      if (b.dataset.action === 'refresh' || b.dataset.action === 'rebuild') busy(true);
      vscode.postMessage({ type: b.dataset.action });
    }
  });

  settings.querySelectorAll('[data-key]').forEach((el) => el.addEventListener('change', () => {
    if (!el.checkValidity()) {
      el.reportValidity();
      return;
    }
    const value = el.dataset.type === 'boolean' ? el.checked : el.value;
    vscode.postMessage({ type: 'setting', key: el.dataset.key, value });
  }));
  // step="any" lets every valid value through; the arrow keys still move by the setting's step.
  settings.querySelectorAll('input[data-step]').forEach((el) => el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const step = Number(el.dataset.step) || 1;
    let v = (Number(el.value) || 0) + (e.key === 'ArrowUp' ? step : -step);
    if (el.min !== '') v = Math.max(Number(el.min), v);
    if (el.max !== '') v = Math.min(Number(el.max), v);
    el.value = String(Math.round(v * 1e9) / 1e9);
    el.dispatchEvent(new Event('change'));
  }));

  // A selector that finds the focused control again after its part of the page was replaced.
  const focusSelector = (el) => {
    if (!el || !['data', 'header', 'pause'].some((id) => byId(id) && byId(id).contains(el))) return '';
    if (el.id) return '#' + CSS.escape(el.id);
    if (el.tagName === 'SUMMARY' && el.parentElement.id) return '#' + CSS.escape(el.parentElement.id) + ' > summary';
    const attrs = ['data-period', 'data-action', 'data-pause', 'data-hook', 'data-set-filter', 'data-scope'].filter((a) => el.hasAttribute(a));
    return attrs.map((a) => '[' + a + '="' + CSS.escape(el.getAttribute(a)) + '"]').join('');
  };

  window.addEventListener('message', (event) => {
    const m = event.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'update') {
      // The focused control keeps focus, the filter box also its caret.
      const active = document.activeElement;
      const keep = focusSelector(active);
      const caret = active instanceof HTMLInputElement ? [active.selectionStart, active.selectionEnd] : null;
      byId('header').innerHTML = m.header;
      byId('data').innerHTML = m.data;
      applyOpen();
      applyFilter();
      const pause = byId('pause');
      if (pause) pause.innerHTML = m.pause;
      document.querySelectorAll('.hookwarn-slot').forEach((el) => { el.innerHTML = m.hookWarn; });
      const again = keep ? document.querySelector(keep) : null;
      if (again) {
        again.focus({ preventScroll: true });
        if (caret && again instanceof HTMLInputElement) try { again.setSelectionRange(caret[0], caret[1]); } catch (err) { /* not a text input */ }
      }
      // The control being edited keeps what the user is typing.
      settings.querySelectorAll('[data-key]').forEach((el) => {
        const key = el.dataset.key;
        if (!(key in m.values) || el === document.activeElement) return;
        const v = m.values[key];
        if (el.type === 'checkbox') el.checked = !!v;
        else el.value = v === null || v === undefined ? '' : String(v);
      });
      settings.querySelectorAll('[data-dot]').forEach((el) => { el.hidden = !m.changed.includes(el.dataset.dot); });
      busy(false);
    } else if (m.type === 'error') {
      byId('data').innerHTML = m.data;
      applyOpen();
      busy(false);
    }
  });
  vscode.postMessage({ type: 'ready' });
`;

/**
 * The whole document. Later refreshes send detailsParts() by postMessage instead.
 * @param {ViewModel} m
 * @param {string} [nonce]
 */
function detailsHtml(m, nonce = newNonce()) {
  const n = escapeHtml(nonce);
  const p = detailsParts(m);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${n}'; script-src 'nonce-${n}';">
<style nonce="${n}">${STYLE}</style></head><body aria-busy="false">
  <h1>Copilot Meter</h1>
  <div id="header">${p.header}</div>
  <main id="data">${p.data}</main>
  ${settingsHtml(m)}
  <script nonce="${n}">${SCRIPT}</script>
</body></html>`;
}

module.exports = { detailsHtml, detailsParts, errorData, newNonce, bar, table, tile, ticks, barChart, cumulativeChart, periodDays, deltaHtml, SCRIPT };
