// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Budget and session alerts shown in VS Code: which level to announce, whether the Copilot CLI hook
 * has already announced it, the wording and the buttons. No dependency on the `vscode` module.
 *
 * One alert, one channel:
 * - Every window shares <storage>/alerts. A level or session is claimed by creating a marker file
 *   exclusively ('wx'), so exactly one window shows it, once, also after a reload.
 * - With system notifications off (hookSystemAlerts, the default) the hook shows nothing itself: VS
 *   Code alerts at once, and shows what only the hook knows from <hook dir>/state/vscode-notice-*.json.
 * - When the hook pops up budget alerts (or the max-effort notice) itself, the levels it recorded in
 *   <hook dir>/state/month-<cycle> and day-<YYYY-MM-DD> (and max-<sid>) count as shown. The state
 *   is only read here, and validated the way hook-state.js validates the hook's override files. A
 *   new level waits one hook check interval first, so the hook gets the chance to speak first.
 * - "Snooze today" silences budget alerts until local midnight in every window.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { usd, periodUsd, incompleteMonth, tokens, plainText } = require('./format');
const { cycleKey, localDay, stateId, ID_RE } = require('./hook-state');
const { billingCycle } = require('./usage');

/** The name every message is signed with. */
const PRODUCT = 'Copilot Meter';

/** Percent of the monthly budget. Few on purpose: an alert that comes often is not read. */
const MONTH_STEPS = [75, 100];
/** Percent of the daily budget: these levels only; beyond 1000 % another alert says nothing new. */
const DAY_STEPS = [100, 200, 500, 1000];

const ACTION_DETAILS = 'Details';
const ACTION_PAUSE = 'Pause hard stops for 1 hour';
const ACTION_SNOOZE = 'Snooze today';

/** What the hook leaves for VS Code to say, and how long it is worth saying (ms). */
const NOTICE_KINDS = /** @type {const} */ ({ 'not-enforced': 12 * 3600000, 'hard-stop': 12 * 3600000, 'session-end': 3600000 });

const LEVEL_RE = /^[0-9]{1,9}(\.[0-9]{1,9})?$/;
const DAY_MS = 86400000;

/**
 * The highest monthly level reached, 0 below the first.
 * @param {number} pct
 */
function monthLevel(pct) {
  const p = Number(pct);
  if (!Number.isFinite(p) || p < MONTH_STEPS[0]) return 0;
  let hit = 0;
  for (const l of MONTH_STEPS) if (p >= l) hit = l;
  return hit;
}

/**
 * The highest daily level reached, 0 below the first.
 * @param {number} pct
 */
function dayLevel(pct) {
  const p = Number(pct);
  let hit = 0;
  if (!Number.isFinite(p)) return hit;
  for (const l of DAY_STEPS) if (p >= l) hit = l;
  return hit;
}

/**
 * @typedef {Object} Levels
 * @property {number} month
 * @property {number} day
 */

/**
 * @typedef {Object} BudgetAlert
 * @property {'month'|'day'} kind
 * @property {number} level The level announced.
 * @property {number} dayLevel The daily level reached; a monthly alert covers it too.
 */

/**
 * Decides which budget alert, if any, is due. Pure.
 * @param {{ monthPct: number, dayPct: number, shown: Levels, hook: Levels | null, snoozed: boolean }} input
 *   shown: highest levels VS Code already showed this period (any window).
 *   hook: highest levels the hook recorded, or null when the hook does not pop up budget alerts.
 * @returns {BudgetAlert | null}
 */
function decideBudgetAlert(input) {
  if (input.snoozed) return null;
  const m = monthLevel(input.monthPct);
  const d = dayLevel(input.dayPct);
  const seenMonth = Math.max(input.shown.month, input.hook ? input.hook.month : 0);
  const seenDay = Math.max(input.shown.day, input.hook ? input.hook.day : 0);
  // One alert covers both: the monthly one names today's spend as well.
  if (m > seenMonth) return { kind: 'month', level: m, dayLevel: d };
  if (d > seenDay) return { kind: 'day', level: d, dayLevel: d };
  return null;
}

/**
 * Remembers when a pending alert was first due, so it is shown only after `graceMs`.
 * Per window and in memory: the marker file still decides which window shows it.
 */
class Grace {
  constructor() {
    /** @type {Map<string, number>} */
    this.first = new Map();
  }

  /**
   * @param {string} key
   * @param {number} now Epoch ms.
   * @param {number} graceMs
   */
  due(key, now, graceMs) {
    if (graceMs <= 0) return true;
    const since = this.first.get(key);
    if (since === undefined) {
      this.first.set(key, now);
      // Keep the map small: only keys of the last hour matter.
      for (const [k, t] of this.first) if (now - t > 3600000) this.first.delete(k);
      return false;
    }
    return now - since >= graceMs;
  }
}

/**
 * The buttons of a budget alert. Pausing is offered only while hard stops are on and not paused.
 * @param {{ hardStopEnabled?: boolean }} cfg
 * @param {number} pausedUntil Epoch seconds.
 * @param {number} now Epoch ms.
 */
function budgetActions(cfg, pausedUntil, now) {
  const actions = [ACTION_DETAILS];
  if (cfg.hardStopEnabled && !(pausedUntil * 1000 > now)) actions.push(ACTION_PAUSE);
  actions.push(ACTION_SNOOZE);
  return actions;
}

/**
 * The text of a budget alert.
 * @param {BudgetAlert} alert
 * @param {{ monthCredits: number, dayCredits: number, pricing?: Record<string, string> }} summary
 * @param {{ dayBudget: number, forecastCredits: number, forecastInsufficientData?: boolean }} st
 * @param {Record<string, any>} cfg
 * @param {Date} now
 */
function budgetMessage(alert, summary, st, cfg, now) {
  const $ = (/** @type {number} */ c) => usd(c, cfg, true);
  const spent = (/** @type {string} */ period) => periodUsd(summary, period, cfg, true);
  const atLeast = (/** @type {'month' | 'day'} */ period) => (summary.pricing?.[period] === 'partial' ? 'at least ' : '');
  if (alert.kind === 'month') {
    const end = billingCycle(cfg.billingCycleStartDay, now).end;
    const left = Math.max(0, Math.ceil((end.getTime() - now.getTime()) / DAY_MS));
    const days = `${left} day${left === 1 ? '' : 's'} left`;
    return `${PRODUCT}: ${atLeast('month')}${alert.level}% of your monthly budget. ${spent('month')} of ${$(cfg.monthlyBudget)} used, ${days}. ${st.forecastInsufficientData || incompleteMonth(summary) ? '' : `Forecast: ${$(st.forecastCredits)}. `}Today: ${spent('day')}.`;
  }
  return `${PRODUCT}: ${atLeast('day')}${alert.level}% of today's budget. ${spent('day')} of ${$(st.dayBudget)} today; this month ${spent('month')} of ${$(cfg.monthlyBudget)}.`;
}

/** @param {string} file */
function firstLine(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 64) return null;
    return fs.readFileSync(file, 'utf8').split('\n')[0].trim();
  } catch {
    return null;
  }
}

/** @param {string} file */
function isFile(file) {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The budget levels the hook recorded for this billing month and today. Read-only; anything that
 * is not a regular small file holding a number counts as 0.
 * @param {string} stateDir <hook dir>/state
 * @param {{ now: Date, cycleStartDay?: number, since?: number }} opts since: epoch ms; levels recorded earlier count as 0.
 * @returns {Levels}
 */
function readHookLevels(stateDir, opts) {
  /** @param {string} name */
  const level = (name) => {
    const file = path.join(stateDir, name);
    const line = firstLine(file);
    if (line !== null && opts.since) {
      try {
        if (fs.statSync(file).mtimeMs < opts.since) return 0;
      } catch {
        return 0;
      }
    }
    return line !== null && LEVEL_RE.test(line) ? Math.floor(Number(line)) : 0;
  };
  return {
    month: level(`month-${cycleKey(opts.cycleStartDay ?? 1, opts.now)}`),
    day: level(`day-${localDay(opts.now)}`),
  };
}

/**
 * True when the hook has shown its max-effort notice for the session.
 * @param {string} stateDir
 * @param {string} sid
 */
function hookNotifiedEffort(stateDir, sid) {
  return ID_RE.test(sid) && isFile(path.join(stateDir, `max-${stateId(sid)}`));
}

/**
 * Part of the marker names that keeps the alerts of another session store apart: '' for the default
 * store, else a short hash, because the path itself can name the user.
 * @param {Record<string, any>} cfg
 */
function storeKey(cfg) {
  return cfg.dbPathRaw ? `s${crypto.createHash('sha256').update(path.resolve(String(cfg.dbPath))).digest('hex').slice(0, 12)}-` : '';
}

/**
 * Marker names: a billing month or day key and the budget, followed by the level. Levels are
 * percentages, so those shown for one budget say nothing about another.
 * @param {Date} now
 * @param {number} cycleStartDay
 * @param {number} budget Monthly budget in credits.
 * @param {string} store From storeKey.
 */
function periodPrefixes(now, cycleStartDay, budget, store) {
  const b = `b${Math.round(Number(budget) || 0)}`;
  return { month: `month-${cycleKey(cycleStartDay, now)}-${store}${b}-`, day: `day-${localDay(now)}-${store}${b}-` };
}

/**
 * When the budget last changed (epoch ms), 0 when it has not since it was first seen. The hook
 * records levels without the budget, so those written before a change do not count.
 * @param {string} dir
 * @param {number} budget
 * @param {number} now Epoch ms.
 */
function budgetSince(dir, budget, now) {
  const file = path.join(dir, 'budget');
  const b = Math.round(Number(budget) || 0);
  const m = /^(\d+) (\d+)$/.exec(firstLine(file) || '');
  if (m && Number(m[1]) === b) return Number(m[2]);
  const since = m ? now : 0;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `${b} ${since}\n`);
  } catch {
    // Not writable: the hook's levels count as before.
    return 0;
  }
  return since;
}

/**
 * Highest level among markers that start with each prefix.
 * @param {string} dir
 * @param {{ month: string, day: string }} prefixes
 * @returns {Levels}
 */
function shownLevels(dir, prefixes) {
  const out = { month: 0, day: 0 };
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    for (const kind of /** @type {const} */ (['month', 'day'])) {
      const p = prefixes[kind];
      if (!n.startsWith(p)) continue;
      const rest = n.slice(p.length);
      if (/^[0-9]{1,9}$/.test(rest)) out[kind] = Math.max(out[kind], Number(rest));
    }
  }
  return out;
}

/** Markers this window claimed but could not write. */
/** @type {Set<string>} */
const unwritten = new Set();

/**
 * Creates a marker exclusively. True when this call created it (this window shows the alert).
 * When the folder cannot be written, the alert is shown rather than lost, once per window.
 * @param {string} dir
 * @param {string} name
 */
function claim(dir, name) {
  const file = path.join(dir, name);
  if (unwritten.has(file)) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, '', { flag: 'wx' });
    return true;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') return false;
    unwritten.add(file);
    return true;
  }
}

/**
 * @param {string} dir
 * @param {Date} now
 */
function isSnoozed(dir, now) {
  return isFile(path.join(dir, `snooze-${localDay(now)}`));
}

/**
 * Silences budget alerts in every window until local midnight.
 * @param {string} dir
 * @param {Date} now
 */
function snoozeToday(dir, now) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `snooze-${localDay(now)}`), '');
}

/**
 * Once a day, removes markers older than `maxAgeDays`.
 * @param {string} dir
 * @param {Date} now
 * @param {number} [maxAgeDays]
 */
function prune(dir, now, maxAgeDays = 40) {
  const stamp = `cleaned-${localDay(now)}`;
  if (!claim(dir, stamp)) return;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (n === stamp || n === 'budget') continue;
    const file = path.join(dir, n);
    try {
      const st = fs.lstatSync(file);
      if (n.startsWith('cleaned-') || n.startsWith('snooze-') ? n.slice(n.indexOf('-') + 1) < localDay(now) : now.getTime() - st.mtimeMs > maxAgeDays * DAY_MS) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // Removed by another window meanwhile.
    }
  }
}

/**
 * Carries the levels 0.5.x kept in globalState (`month-<y>-<m>-<d>` of the cycle start,
 * `day-<Date.toDateString()>`) over to markers, so an upgrade does not repeat today's alert.
 * Returns the legacy keys, all of which the caller deletes.
 * @param {string} dir
 * @param {Array<[string, number]>} entries globalState keys and values.
 * @param {Date} now
 * @param {number} cycleStartDay
 * @param {number} budget Monthly budget in credits.
 * @param {string} [store] From storeKey.
 */
function migrateLegacy(dir, entries, now, cycleStartDay, budget, store = '') {
  const start = billingCycle(cycleStartDay, now).start;
  const monthKey = `month-${start.getFullYear()}-${start.getMonth() + 1}-${start.getDate()}`;
  const dayKey = `day-${now.toDateString()}`;
  const prefixes = periodPrefixes(now, cycleStartDay, budget, store);
  /** @type {string[]} */
  const legacy = [];
  for (const [k, v] of entries) {
    if (!/^(month|day)-/.test(k)) continue;
    legacy.push(k);
    const m = k === monthKey ? monthLevel(Number(v)) : 0;
    const d = k === dayKey ? dayLevel(Number(v)) : 0;
    if (m > 0) claim(dir, `${prefixes.month}${m}`);
    if (d > 0) claim(dir, `${prefixes.day}${d}`);
  }
  return legacy;
}

/**
 * @typedef {Object} Notice
 * @property {'month'|'day'|'effort'|'context'|'not-enforced'|'hard-stop'|'session-end'} kind
 * @property {string} text
 * @property {string[]} actions
 */

/**
 * @typedef {Object} CollectInput
 * @property {string} dir Shared marker folder (<storage>/alerts).
 * @property {string} stateDir The hook's state folder; '' when the hook is not working.
 * @property {string} [noticeDir] The state folder to read the hook's messages from, also when the hook is failing.
 * @property {import('./usage').Summary} summary
 * @property {import('./usage').Status} status
 * @property {Record<string, any>} cfg
 * @property {boolean} live A Copilot CLI session is making calls.
 * @property {number} pausedUntil Hard-stop pause, epoch seconds.
 * @property {Grace} grace
 * @property {Date} [now]
 */

/**
 * A message the hook left for VS Code, or null. The file is written by another process, so only a
 * small regular file with the expected fields counts, and its text is shown as plain text.
 * @param {string} stateDir
 * @param {keyof typeof NOTICE_KINDS} kind
 * @param {number} now Epoch ms.
 * @returns {{ at: number, text: string } | null}
 */
function readHookNotice(stateDir, kind, now) {
  let v;
  try {
    const file = path.join(stateDir, `vscode-notice-${kind}.json`);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 4096) return null;
    v = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || v.kind !== kind || typeof v.text !== 'string' || !Number.isSafeInteger(v.at)) return null;
  const age = now - v.at * 1000;
  // A minute of tolerance for a clock that was just adjusted.
  if (age < -60000 || age > NOTICE_KINDS[kind]) return null;
  const text = plainText(v.text, 300);
  return text ? { at: v.at, text } : null;
}

/**
 * The hook's messages not shown in any window yet, each claimed for this one.
 * @param {CollectInput} input
 * @param {number} now Epoch ms.
 * @returns {Notice[]}
 */
function hookNotices(input, now) {
  const { dir, noticeDir, cfg } = input;
  if (!noticeDir || cfg.hookSystemAlerts !== false) return [];
  /** @type {Notice[]} */
  const out = [];
  for (const kind of /** @type {Array<keyof typeof NOTICE_KINDS>} */ (Object.keys(NOTICE_KINDS))) {
    if (kind === 'session-end' && cfg.hookSessionSummary === false) continue;
    const n = readHookNotice(noticeDir, kind, now);
    // The hook has read the usage again since: what it said then is no longer true.
    if (n && kind === 'not-enforced' && Number(firstLine(path.join(noticeDir, 'last-ok'))) > n.at) continue;
    if (!n || !claim(dir, `notice-${kind}-${n.at}`)) continue;
    out.push({ kind, text: n.text.startsWith(PRODUCT) ? n.text : `${PRODUCT}: ${n.text}`, actions: [ACTION_DETAILS] });
  }
  return out;
}

/**
 * Remembers that the hook has shown its max-effort notice. The hook deletes its own marker when the
 * session ends, while VS Code still counts the session as live. Runs in unfocused windows too.
 * @param {string} dir
 * @param {string} stateDir
 * @param {import('./usage').Summary} summary
 * @param {Record<string, any>} cfg
 * @param {boolean} live
 */
function noteHookEffort(dir, stateDir, summary, cfg, live) {
  const sid = summary.lastSession ? String(summary.lastSession.id) : '';
  if (live && stateDir && cfg.hookSystemAlerts !== false && cfg.hookMaxEffortNotice !== false && hookNotifiedEffort(stateDir, sid)) claim(dir, `effort-${sid}`);
}

/**
 * Everything due now, each already claimed for this window. The caller only shows them.
 * @param {CollectInput} input
 * @returns {Notice[]}
 */
function collect(input) {
  const { dir, stateDir, summary, status: st, cfg, grace } = input;
  const now = input.now || new Date();
  const ms = now.getTime();
  const cycleStartDay = Number(cfg.billingCycleStartDay) || 1;
  // The hook checks at most every hookThrottleSeconds after a tool call; give it one interval.
  const graceMs = (Math.max(5, Number(cfg.hookThrottleSeconds) || 60) + 30) * 1000;
  /** @type {Notice[]} */
  const out = [];
  prune(dir, now);
  noteHookEffort(dir, stateDir, summary, cfg, input.live);
  out.push(...hookNotices(input, ms));

  if (cfg.notifyThresholds) {
    const hookBudget = !!stateDir && cfg.hookSystemAlerts !== false && cfg.hookPopups !== false;
    const prefixes = periodPrefixes(now, cycleStartDay, cfg.monthlyBudget, storeKey(cfg));
    const since = budgetSince(dir, cfg.monthlyBudget, ms);
    const alert = decideBudgetAlert({
      monthPct: st.monthPct,
      dayPct: cfg.notifyDaily ? st.dayPct : 0,
      shown: shownLevels(dir, prefixes),
      hook: hookBudget ? readHookLevels(stateDir, { now, cycleStartDay, since }) : null,
      snoozed: isSnoozed(dir, now),
    });
    const key = alert ? `${prefixes[alert.kind]}${alert.level}` : '';
    if (alert && (!hookBudget || grace.due(key, ms, graceMs)) && claim(dir, key)) {
      // Record the daily level too, so the same crossing does not come back as a daily alert.
      if (alert.kind === 'month' && alert.dayLevel > 0) claim(dir, `${prefixes.day}${alert.dayLevel}`);
      out.push({ kind: alert.kind, text: budgetMessage(alert, summary, st, cfg, now), actions: budgetActions(cfg, input.pausedUntil, ms) });
    }
  }

  const last = summary.lastSession;
  const sid = last && typeof last.id === 'string' && ID_RE.test(last.id) ? last.id : '';
  if (input.live && last && sid) {
    if (cfg.warnOnMaxEffort && last.effort === 'max') {
      const hookEffort = !!stateDir && cfg.hookSystemAlerts !== false && cfg.hookMaxEffortNotice !== false;
      const key = `effort-${sid}`;
      const hookSaid = hookEffort && hookNotifiedEffort(stateDir, sid);
      if (!hookSaid && (!hookEffort || grace.due(key, ms, graceMs)) && claim(dir, key)) {
        out.push({ kind: 'effort', text: `${PRODUCT}: this Copilot CLI session runs on reasoning effort "max", the most expensive setting. /model switches to High or Auto.`, actions: [ACTION_DETAILS] });
      }
    }
    const limit = Number(cfg.warnContextTokens) || 0;
    if (cfg.notifyContext && limit > 0 && Number(last.contextTokens) >= limit && claim(dir, `context-${sid}`)) {
      out.push({ kind: 'context', text: `${PRODUCT}: this Copilot CLI session sends ${tokens(last.contextTokens)} tokens of context per call. A new session or /compact makes every later call cheaper.`, actions: [ACTION_DETAILS] });
    }
  }
  return out;
}

module.exports = {
  PRODUCT, MONTH_STEPS, DAY_STEPS, ACTION_DETAILS, ACTION_PAUSE, ACTION_SNOOZE,
  monthLevel, dayLevel, decideBudgetAlert, budgetActions, budgetMessage, Grace,
  storeKey, readHookLevels, readHookNotice, hookNotifiedEffort, noteHookEffort, shownLevels, claim, isSnoozed, snoozeToday, prune, migrateLegacy, collect,
};
