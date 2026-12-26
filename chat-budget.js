// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * VS Code Chat in the budget. The cost VS Code records for Copilot Chat requests counts toward the
 * budget, the alerts and the daily and monthly hard stops together with Copilot CLI. usage.js
 * reports the two apart; they are added here, once, and the parts stay available for display.
 */

const { num } = require('./format');
const { billingCycle } = require('./usage');
const { plainNumber } = require('./hook-lifecycle');

/** @typedef {import('./usage').Summary} Summary */
/** @typedef {{ month: number, day: number, date: number }} ChatSpend Credits to nine decimals, as the hook reads them, and the local date as YYYYMMDD. */

/** @param {Date} d Local date as the number YYYYMMDD. */
const dateNumber = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();

/**
 * The summary with chat cost added to every period. chat*Credits keep the part that is chat.
 * @param {Summary} summary From usage.getSummary: Copilot CLI only.
 * @returns {Summary & { chatMonthCredits: number, chatWeekCredits: number, chatDayCredits: number, chatHourCredits: number }}
 */
function withChat(summary) {
  const s = /** @type {Record<string, any>} */ (summary);
  const chat = (/** @type {string} */ k) => Math.max(0, num(s[k]));
  const [m, w, d, h] = ['chatMonthCredits', 'chatWeekCredits', 'chatDayCredits', 'chatHourCredits'].map(chat);
  // A recorded chat cost makes a period with only unpriced CLI calls partly known.
  const pricing = summary.pricing && { ...summary.pricing };
  if (pricing) for (const [period, c] of /** @type {const} */ ([['month', m], ['week', w], ['day', d], ['hour', h]])) if (c > 0 && pricing[period] === 'unknown') pricing[period] = 'partial';
  return {
    ...summary,
    ...(pricing ? { pricing } : {}),
    monthCredits: num(summary.monthCredits) + m, weekCredits: num(summary.weekCredits) + w,
    dayCredits: num(summary.dayCredits) + d, hourCredits: num(summary.hourCredits) + h,
    chatMonthCredits: m, chatWeekCredits: w, chatDayCredits: d, chatHourCredits: h,
  };
}

/**
 * Details rows per day or calendar month with the chat cost of the same days added.
 * @param {Array<Record<string, any>>} rows d.daily or d.monthly
 * @param {Array<Record<string, any>>} chatDaily d.vscode.daily
 * @param {'day' | 'month'} key
 * @returns {Array<Record<string, any>>} Newest first, as given; chatCredits is the chat part.
 */
function rowsWithChat(rows, chatDaily, key) {
  /** @type {Map<string, Record<string, any>>} */
  const by = new Map(rows.map((r) => [String(r[key]), { ...r, chatCredits: 0 }]));
  for (const c of chatDaily || []) {
    const credits = num(c.credits);
    if (credits <= 0) continue;
    const k = String(c.day).slice(0, key === 'day' ? 10 : 7);
    const r = by.get(k) || { [key]: k, calls: 0, sessions: 0, credits: 0, chatCredits: 0 };
    by.set(k, { ...r, credits: num(r.credits) + credits, chatCredits: r.chatCredits + credits });
  }
  return [...by.values()].sort((a, b) => String(b[key]).localeCompare(String(a[key])));
}

/**
 * What the hook is told about cost it cannot read itself: chat, and Copilot CLI sessions that exist
 * only as events.jsonl. The latter are already part of monthCredits and dayCredits, so withChat
 * must not add them. Never rounded to whole credits: that could reach a limit the spend has not reached.
 * @param {Summary} summary
 * @param {Date} now
 * @returns {ChatSpend}
 */
function chatSpend(summary, now) {
  const s = withChat(summary);
  const exact = (/** @type {number} */ n) => Number(n.toFixed(9));
  return {
    month: exact(s.chatMonthCredits + Math.max(0, num(summary.importedMonthCredits))),
    day: exact(s.chatDayCredits + Math.max(0, num(summary.importedDayCredits))),
    date: dateNumber(now),
  };
}

/**
 * The chat spend recorded in config.env, by the hook's rules: the day counts only on its date, the
 * month only in the billing cycle of that date.
 * @param {Record<string, number>} values TOKEN_ALERT_* values.
 * @param {Date} now
 * @param {number} cycleStartDay
 * @returns {{ month: number, day: number }}
 */
function chatFromConfig(values, now, cycleStartDay) {
  const date = num(values.TOKEN_ALERT_CHAT_DATE);
  const today = dateNumber(now);
  const since = dateNumber(billingCycle(cycleStartDay, now).start);
  return {
    month: date >= since && date <= today ? num(values.TOKEN_ALERT_CHAT_MONTH) : 0,
    day: date === today ? num(values.TOKEN_ALERT_CHAT_DAY) : 0,
  };
}

/**
 * config.env with new chat values, or null when the ones there still do. On the same day they only
 * grow, so two editors with different chat histories do not keep overwriting each other.
 * @param {string} text
 * @param {ChatSpend} chat
 * @returns {string | null}
 */
function updateChatLines(text, chat) {
  const old = (/** @type {string} */ k) => {
    const m = new RegExp(`^TOKEN_ALERT_CHAT_${k}=([0-9.]+)$`, 'm').exec(text);
    return m ? Number(m[1]) : 0;
  };
  const same = old('DATE') === chat.date;
  if (same && chat.month <= old('MONTH') && chat.day <= old('DAY')) return null;
  if (!same && !chat.month && !chat.day && !old('MONTH') && !old('DAY')) return null;
  const next = { MONTH: same ? Math.max(chat.month, old('MONTH')) : chat.month, DAY: same ? Math.max(chat.day, old('DAY')) : chat.day, DATE: chat.date };
  const rest = text.split('\n').filter((l) => l && !l.startsWith('TOKEN_ALERT_CHAT_'));
  return `${[...rest, ...Object.entries(next).map(([k, v]) => `TOKEN_ALERT_CHAT_${k}=${plainNumber(v)}`)].join('\n')}\n`;
}

module.exports = { withChat, rowsWithChat, chatSpend, chatFromConfig, updateChatLines, dateNumber };
