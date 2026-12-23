// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Read-only view of the overrides the token-alert hook keeps in <hook dir>/state after the user
 * answers its hard-stop dialog (hook/token-alert.sh, preToolUse):
 *
 *   allow-session-<sid>  <credits>|<terms>               session limit lifted while the session is below <credits>
 *   allow-session-all    <YYYY-MM-DD>|<credits>|<terms>  the same for every session, that day
 *   allow-day            <YYYY-MM-DD>|<credits>|<terms>  daily limit lifted that day, all sessions
 *   allow-day-<sid>      <YYYY-MM-DD>|<credits>|<terms>  daily limit lifted that day, that session
 *   allow-month          <cycle key>|<credits>|<terms>   monthly limit lifted that billing cycle, all sessions
 *   allow-month-<sid>    <cycle key>|<credits>|<terms>   monthly limit lifted that billing cycle, that session
 *   allow-prompt-<sid>   <prompt>|<credits>|<terms>      prompt limit lifted for that prompt of that session
 *   prompt-<sid>         <prompt>                        when the user sent the session's current prompt, UTC
 *   over-prompt-<sid>    <prompt>|<credits>|<terms>      what that prompt had cost when it was over the prompt limit
 *   allow-effort-<sid>   1                               max-effort block lifted for that session
 *   stopped-<sid>        (empty) or "unanswered"         the user chose Stop, or nobody answered in time; both
 *                                                        block the same and are held until the next prompt
 *
 * <terms> is "<limit>:<repeat>" as they were when the user answered (absent in lifts of earlier
 * versions). A lift counts only while config.env next to the state folder still has these values, and
 * only while asking is on. <sid> in a file name is stateId of the session.
 *
 * Everything is validated the way the hook validates it; anything else counts as absent. When a lift
 * for the session and one for all sessions apply, the higher threshold counts, as in the hook.
 */

const fs = require('fs');
const path = require('path');
const { parseConfig } = require('./hook/token-alert');

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const NUM_RE = /^[0-9]{1,15}(\.[0-9]{1,9})?$/;
/** The session in a file name, as the hook writes it (stateId in hook/token-alert.js). @param {string} id */
const stateId = (id) => (/[A-Z]|^(all|none|day|month)$|^notified-/.test(id) ? `.${Buffer.from(id).toString('hex')}` : id);
/** The hook writes this threshold when "Allow" lifts a limit for the rest of its period. */
const FOREVER_CREDITS = 999999999999;

/**
 * @typedef {Object} HookOverrides
 * @property {number | null} session Credits below which the session limit is lifted.
 * @property {number | null} day Credits below which today's limit is lifted.
 * @property {number | null} month Credits below which this billing month's limit is lifted.
 * @property {number | null} prompt Credits below which the prompt limit is lifted for the current prompt.
 * @property {number | null} promptOver What the current prompt had cost when the hook last found it over its limit.
 * @property {boolean} sessionAll `session` comes from the lift for every session today.
 * @property {boolean} dayOnlyHere `day` holds for this session only; the others are still limited.
 * @property {boolean} monthOnlyHere `month` holds for this session only.
 * @property {boolean} effort The max-effort block is lifted for the session.
 * @property {boolean} stopped The session is stopped: the user chose Stop or did not answer in time.
 */

/** @returns {HookOverrides} */
function noOverrides() {
  return { session: null, day: null, month: null, prompt: null, promptOver: null, sessionAll: false, dayOnlyHere: false, monthOnlyHere: false, effort: false, stopped: false };
}

/** @param {number} n */
const pad = (n) => String(n).padStart(2, '0');

/**
 * The local calendar day as the hook writes it (sqlite date('now', 'localtime')).
 * @param {Date} now
 */
function localDay(now) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * The billing month key as the hook writes it: the local date, YYYY-MM-DD, on which the current
 * billing cycle started.
 * @param {number} cycleStartDay
 * @param {Date} now
 */
function cycleKey(cycleStartDay, now) {
  const day = Math.min(28, Math.max(1, Math.floor(Number(cycleStartDay) || 1)));
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (day - 1));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(day)}`;
}

/**
 * First line of a small regular file, or null.
 * @param {string} file
 */
function firstLine(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 256) return null;
    return fs.readFileSync(file, 'utf8').split('\n')[0];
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
 * The hook's configuration next to its state folder; nothing when it cannot be read.
 * @param {string} stateDir
 * @returns {Record<string, string>}
 */
function hookConfig(stateDir) {
  try {
    return parseConfig(fs.readFileSync(path.join(stateDir, '..', 'config.env'), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * The threshold in a lift, or null when it does not count.
 * @param {string | null} line
 * @param {string} key The expected period before the first '|', '' when the file has none.
 * @param {string | undefined} limit The configured limit, undefined when unknown.
 * @param {string | undefined} repeat
 */
function threshold(line, key, limit, repeat) {
  const parts = (line ?? '').split('|');
  if (key && parts.shift() !== key) return null;
  const [v, terms] = parts;
  if (!NUM_RE.test(v)) return null;
  if (terms && limit !== undefined && repeat !== undefined) {
    const [l, r] = terms.split(':').map(Number);
    if (l !== Number(limit) || r !== Number(repeat)) return null;
  }
  return Number(v);
}

/** The higher of two thresholds. @param {number | null} a @param {number | null} b */
const higher = (a, b) => (a === null || (b !== null && b > a) ? b : a);

/**
 * @param {string} stateDir <hook dir>/state
 * @param {string | null | undefined} sid Session id of the session the lamp describes; '' or invalid skips the per-session files.
 * @param {{ now?: Date, cycleStartDay?: number }} [opts]
 * @returns {HookOverrides}
 */
function readOverrides(stateDir, sid, opts = {}) {
  const now = opts.now || new Date();
  const out = noOverrides();
  if (!stateDir) return out;
  const id = typeof sid === 'string' && ID_RE.test(sid) ? stateId(sid) : '';
  if (id) out.stopped = isFile(path.join(stateDir, `stopped-${id}`));
  const cfg = hookConfig(stateDir);
  const lift = (/** @type {string} */ name, /** @type {string} */ key, /** @type {'PROMPT'|'SESSION'|'DAY'|'MONTH'} */ limit) =>
    threshold(firstLine(path.join(stateDir, name)), key, cfg[`TOKEN_ALERT_HARD_STOP_${limit}`], cfg.TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS);
  const prompt = id ? firstLine(path.join(stateDir, `prompt-${id}`)) : null;
  if (prompt) out.promptOver = lift(`over-prompt-${id}`, prompt, 'PROMPT');
  if (cfg.TOKEN_ALERT_HARD_STOP_ASK === '0') return out; // the hook then honours no lift
  const today = localDay(now);
  const cycle = cycleKey(opts.cycleStartDay ?? 1, now);
  const day = lift('allow-day', today, 'DAY');
  const month = lift('allow-month', cycle, 'MONTH');
  if (id) {
    if (prompt) out.prompt = lift(`allow-prompt-${id}`, prompt, 'PROMPT');
    const own = lift(`allow-session-${id}`, '', 'SESSION');
    out.session = higher(own, lift('allow-session-all', today, 'SESSION'));
    out.sessionAll = out.session !== own;
    out.day = higher(day, lift(`allow-day-${id}`, today, 'DAY'));
    out.dayOnlyHere = out.day !== day;
    out.month = higher(month, lift(`allow-month-${id}`, cycle, 'MONTH'));
    out.monthOnlyHere = out.month !== month;
    out.effort = isFile(path.join(stateDir, `allow-effort-${id}`));
  } else {
    out.day = day;
    out.month = month;
  }
  return out;
}

module.exports = { readOverrides, noOverrides, cycleKey, localDay, stateId, FOREVER_CREDITS, ID_RE };
