// @ts-check
'use strict';

/**
 * Read-only view of the overrides the token-alert hook keeps in <hook dir>/state after the user
 * answers its hard-stop dialog (hook/token-alert.sh, preToolUse):
 *
 *   allow-session-<sid>  <credits>               session limit lifted while the session is below <credits>
 *   allow-session-all    <YYYY-MM-DD>|<credits>  the same for every session, that day
 *   allow-day            <YYYY-MM-DD>|<credits>  daily limit lifted that day, all sessions
 *   allow-day-<sid>      <YYYY-MM-DD>|<credits>  daily limit lifted that day, that session
 *   allow-month          <cycle key>|<credits>   monthly limit lifted that billing month, all sessions
 *   allow-month-<sid>    <cycle key>|<credits>   monthly limit lifted that billing month, that session
 *   allow-effort-<sid>   1                       max-effort block lifted for that session
 *   stopped-<sid>        (empty) or "unanswered" the user chose Stop, or nobody answered in time; both
 *                                                block the same and are held until the next prompt
 *
 * Everything is validated the way the hook validates it; anything else counts as absent. When a lift
 * for the session and one for all sessions apply, the higher threshold counts, as in the hook.
 */

const fs = require('fs');
const path = require('path');

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const NUM_RE = /^[0-9]{1,15}(\.[0-9]{1,9})?$/;
/** The hook writes this threshold when "Allow" lifts a limit for the rest of its period. */
const FOREVER_CREDITS = 999999999999;

/**
 * @typedef {Object} HookOverrides
 * @property {number | null} session Credits below which the session limit is lifted.
 * @property {number | null} day Credits below which today's limit is lifted.
 * @property {number | null} month Credits below which this billing month's limit is lifted.
 * @property {boolean} sessionAll `session` comes from the lift for every session today.
 * @property {boolean} dayOnlyHere `day` holds for this session only; the others are still limited.
 * @property {boolean} monthOnlyHere `month` holds for this session only.
 * @property {boolean} effort The max-effort block is lifted for the session.
 * @property {boolean} stopped The session is stopped: the user chose Stop or did not answer in time.
 */

/** @returns {HookOverrides} */
function noOverrides() {
  return { session: null, day: null, month: null, sessionAll: false, dayOnlyHere: false, monthOnlyHere: false, effort: false, stopped: false };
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
 * The billing month key as the hook writes it: YYYY-MM of the local date (cycle start day - 1)
 * days ago, which is the month in which the current billing cycle started.
 * @param {number} cycleStartDay
 * @param {Date} now
 */
function cycleKey(cycleStartDay, now) {
  const day = Math.min(28, Math.max(1, Math.floor(Number(cycleStartDay) || 1)));
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (day - 1));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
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
 * @param {string | null} line
 * @param {string} key The expected period key before the '|'.
 */
function keyed(line, key) {
  if (line === null) return null;
  const i = line.indexOf('|');
  if (i < 0 || line.slice(0, i) !== key) return null;
  const v = line.slice(i + 1);
  return NUM_RE.test(v) ? Number(v) : null;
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
  const id = typeof sid === 'string' && ID_RE.test(sid) ? sid : '';
  const today = localDay(now);
  const cycle = cycleKey(opts.cycleStartDay ?? 1, now);
  const lift = (/** @type {string} */ name, /** @type {string} */ key) => keyed(firstLine(path.join(stateDir, name)), key);
  const day = lift('allow-day', today);
  const month = lift('allow-month', cycle);
  if (id) {
    const s = firstLine(path.join(stateDir, `allow-session-${id}`));
    const own = s !== null && NUM_RE.test(s) ? Number(s) : null;
    out.session = higher(own, lift('allow-session-all', today));
    out.sessionAll = out.session !== own;
    out.day = higher(day, lift(`allow-day-${id}`, today));
    out.dayOnlyHere = out.day !== day;
    out.month = higher(month, lift(`allow-month-${id}`, cycle));
    out.monthOnlyHere = out.month !== month;
    out.effort = isFile(path.join(stateDir, `allow-effort-${id}`));
    out.stopped = isFile(path.join(stateDir, `stopped-${id}`));
  } else {
    out.day = day;
    out.month = month;
  }
  return out;
}

module.exports = { readOverrides, noOverrides, cycleKey, localDay, FOREVER_CREDITS, ID_RE };
