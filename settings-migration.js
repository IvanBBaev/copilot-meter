// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Dollars in the settings, credits in the hook (UX-10). The budget and the hard-stop limits are
 * stored in USD (`monthlyBudgetUsd`, `hardStop*Usd`); what the plan includes stays a plan fact in AI
 * credits (`includedCredits`). Everything downstream (usage.js, status.js, view.js, the hook's
 * config.env) keeps working in credits: deriveConfig adds the credit values to the configuration
 * once, at the boundary where settings are read.
 *
 * The 0.5.x credit settings are copied by migrationUpdates and honoured only until then: once a key
 * has been copied (copiedKeys) it is ignored, because VS Code removes a setting that is put back to
 * its default, and a limit turned off that way must not return. The old keys are not deleted in this release: a window still running 0.5.x, a synced machine or a
 * downgrade reads them, and would write limits of 0 (hard stops off) for the hook if they were gone.
 */

const { validateSetting } = require('./settings');

/** Pairs of [new USD key, credit key used downstream and by 0.5.x]. */
const LIMITS = /** @type {const} */ ([
  ['hardStopSessionUsd', 'hardStopSessionCredits'],
  ['hardStopDailyUsd', 'hardStopDailyCredits'],
  ['hardStopMonthlyUsd', 'hardStopMonthlyCredits'],
]);

/** Settings that are only removed. */
const DROPPED = ['showLiveIndicator', 'statusBarPriority'];

/** Rounds away binary noise such as 0.07 / 0.01 = 7.000000000000001. */
const round6 = (/** @type {number} */ n) => Math.round(n * 1e6) / 1e6;

/**
 * A 0.5.x value by the 0.5.x rules: a finite, non-negative number or a numeric string, else null.
 * @param {unknown} v
 * @returns {number | null}
 */
function amount(v) {
  if (typeof v !== 'number' && !(typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v))) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** @param {string} key @param {unknown} v True when `v` is a usable user value of the setting. */
const isSet = (key, v) => v !== undefined && validateSetting(key, v).ok;

/**
 * USD to AI credits; 0 when no price is set (a dollar limit cannot be converted). A positive amount
 * never becomes 0, which would mean "no limit" or "no repeat".
 * @param {number} usd
 * @param {number} usdPerCredit
 */
function usdToCredits(usd, usdPerCredit) {
  return usd > 0 && usdPerCredit > 0 ? Math.max(1e-6, round6(usd / usdPerCredit)) : 0;
}

/**
 * Adds the credit values the rest of the extension and the hook use, changing `values` in place.
 * - `monthlyBudget`: the budget in credits: `monthlyBudgetUsd` converted, or `includedCredits` when
 *   that is 0 (or no price is set).
 * - `hardStop{Prompt,Session,Daily,Monthly}Credits`: each USD limit converted.
 * A 0.5.x credit setting that has not been migrated yet still applies when its replacement is unset.
 * @param {Record<string, any>} values Validated values of every setting (user value or default).
 * @param {Set<string>} userSet Keys that have a user value.
 * @param {Record<string, unknown>} legacy User values of the 0.5.x settings, by key.
 * @returns {Record<string, any>}
 */
function deriveConfig(values, userSet, legacy) {
  const price = Number(values.usdPerCredit) > 0 ? Number(values.usdPerCredit) : 0;
  const oldBudget = amount(legacy.monthlyBudget);
  if (!userSet.has('includedCredits') && oldBudget !== null && oldBudget >= 1) values.includedCredits = oldBudget;
  const budgetUsd = Number(values.monthlyBudgetUsd) || 0;
  values.monthlyBudget = budgetUsd > 0 && price > 0 ? usdToCredits(budgetUsd, price) : Number(values.includedCredits);
  values.hardStopPromptCredits = usdToCredits(Number(values.hardStopPromptUsd) || 0, price); // had no 0.5.x setting
  for (const [usdKey, creditKey] of LIMITS) {
    const old = amount(legacy[creditKey]);
    if (!userSet.has(usdKey) && old !== null) {
      values[creditKey] = old;
      values[usdKey] = round6(old * price);
    } else {
      values[creditKey] = usdToCredits(Number(values[usdKey]) || 0, price);
    }
  }
  return values;
}

/**
 * Copies the 0.5.x credit settings to their replacements and clears the dropped display settings.
 * The credit settings themselves stay (see above). A limit that has no valid dollar equivalent (no
 * price, or above the maximum) is not written; deriveConfig keeps applying the credit value. An
 * invalid value in the new key counts as unset.
 * @param {Record<string, unknown>} user User values of the legacy and the new keys, by key.
 * @param {number} usdPerCredit The effective price per credit.
 * @returns {Array<{ key: string, value: any }>}
 */
function migrationUpdates(user, usdPerCredit) {
  /** @type {Array<{ key: string, value: any }>} */
  const writes = [];
  const oldBudget = amount(user.monthlyBudget);
  if (!isSet('includedCredits', user.includedCredits) && oldBudget !== null && oldBudget >= 1) writes.push({ key: 'includedCredits', value: oldBudget });
  for (const [usdKey, creditKey] of LIMITS) {
    const old = amount(user[creditKey]);
    if (old === null || old === 0 || !(usdPerCredit > 0) || isSet(usdKey, user[usdKey])) continue;
    const value = round6(old * usdPerCredit);
    if (value > 0 && isSet(usdKey, value)) writes.push({ key: usdKey, value });
  }
  for (const key of DROPPED) if (user[key] !== undefined) writes.push({ key, value: undefined });
  return writes;
}

/**
 * The 0.5.x keys that need no more attention: their replacement holds a valid value, or did before.
 * A key without an old value is dropped from the list, so a later downgrade starts afresh.
 * @param {Record<string, unknown>} user User values of the legacy and the new keys, by key.
 * @param {readonly string[]} before The keys recorded so far.
 * @returns {string[]}
 */
function copiedKeys(user, before) {
  return [['includedCredits', 'monthlyBudget'], ...LIMITS]
    .filter(([key, old]) => user[old] !== undefined && (before.includes(old) || isSet(key, user[key])))
    .map(([, old]) => old);
}

/**
 * Every setting at its default, with the derived credit values: the configuration of a new user.
 * @returns {Record<string, any>}
 */
function defaultValues() {
  const { ALL_SETTINGS } = require('./settings');
  return deriveConfig(Object.fromEntries(ALL_SETTINGS.map((d) => [d.key, d.default])), new Set(), {});
}

module.exports = { LIMITS, deriveConfig, migrationUpdates, copiedKeys, usdToCredits, defaultValues };
