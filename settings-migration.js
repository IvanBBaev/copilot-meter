// @ts-check
'use strict';

/**
 * Dollars in the settings, credits in the hook (UX-10). The budget and the hard-stop limits are
 * stored in USD (`monthlyBudgetUsd`, `hardStop*Usd`); what the plan includes stays a plan fact in AI
 * credits (`includedCredits`). Everything downstream (usage.js, status.js, view.js, the hook's
 * config.env) keeps working in credits: deriveConfig adds the credit values to the configuration
 * once, at the boundary where settings are read.
 *
 * The 0.5.x credit settings are moved once by migrationUpdates and, until then, still honoured.
 */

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

/** @param {unknown} v @returns {number | null} A finite, non-negative number, or null. */
function amount(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * USD to AI credits; 0 when no price is set (a dollar limit cannot be converted).
 * @param {number} usd
 * @param {number} usdPerCredit
 */
function usdToCredits(usd, usdPerCredit) {
  return usdPerCredit > 0 ? round6(usd / usdPerCredit) : 0;
}

/**
 * Adds the credit values the rest of the extension and the hook use, changing `values` in place.
 * - `monthlyBudget`: the budget in credits: `monthlyBudgetUsd` converted, or `includedCredits` when
 *   that is 0 (or no price is set).
 * - `hardStop{Session,Daily,Monthly}Credits`: each USD limit converted.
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
 * The one-time move of the 0.5.x settings: new values first, then the old keys removed (undefined),
 * so an interrupted migration never loses a limit. Credit limits stay where they are while no price
 * per credit is set, because they cannot be expressed in dollars; deriveConfig keeps applying them.
 * @param {Record<string, unknown>} user User values of the legacy and the new keys, by key.
 * @param {number} usdPerCredit The effective price per credit.
 * @returns {Array<{ key: string, value: any }>}
 */
function migrationUpdates(user, usdPerCredit) {
  /** @type {Array<{ key: string, value: any }>} */
  const writes = [];
  /** @type {Array<{ key: string, value: any }>} */
  const removals = [];
  if (user.monthlyBudget !== undefined) {
    const old = amount(user.monthlyBudget);
    if (user.includedCredits === undefined && old !== null && old >= 1) writes.push({ key: 'includedCredits', value: old });
    removals.push({ key: 'monthlyBudget', value: undefined });
  }
  for (const [usdKey, creditKey] of LIMITS) {
    if (user[creditKey] === undefined) continue;
    const old = amount(user[creditKey]);
    if (old !== null && old > 0) {
      if (!(usdPerCredit > 0)) continue;
      if (user[usdKey] === undefined) writes.push({ key: usdKey, value: round6(old * usdPerCredit) });
    }
    removals.push({ key: creditKey, value: undefined });
  }
  for (const key of DROPPED) if (user[key] !== undefined) removals.push({ key, value: undefined });
  return [...writes, ...removals];
}

/**
 * Every setting at its default, with the derived credit values: the configuration of a new user.
 * @returns {Record<string, any>}
 */
function defaultValues() {
  const { ALL_SETTINGS } = require('./settings');
  return deriveConfig(Object.fromEntries(ALL_SETTINGS.map((d) => [d.key, d.default])), new Set(), {});
}

module.exports = { LIMITS, deriveConfig, migrationUpdates, usdToCredits, defaultValues };
