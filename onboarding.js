// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * First-run setup (UX-3): what the plan includes, a personal budget in dollars, optional hard stops
 * in dollars, and the Copilot CLI hook. A sequence of quick picks and input boxes behind a small UI
 * interface, so the flow runs under node:test without VS Code. The result is a set of setting
 * updates; extension.js writes them and installs the hook.
 */

const { int } = require('./format');

const dollarFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number} v */
const dollars = (v) => dollarFmt.format(Number.isFinite(v) ? v : 0);

/**
 * Plan presets in AI credits per user per month. Only the value the README documents is listed;
 * other plans must be checked against GitHub's published plans before they are added here.
 */
const PLAN_PRESETS = [{ label: 'Copilot Business', credits: 1900 }];

/** Keys that show the user has configured the budget or hard stops already (also in 0.5.x). */
const CONFIGURED_KEYS = ['includedCredits', 'monthlyBudgetUsd', 'hardStopEnabled', 'monthlyBudget', 'hardStopSessionCredits', 'hardStopDailyCredits', 'hardStopMonthlyCredits', 'hardStopPromptUsd', 'hardStopSessionUsd', 'hardStopDailyUsd', 'hardStopMonthlyUsd'];

/** globalState key: the first-run offer was shown (or not needed). */
const SETUP_OFFERED_KEY = 'setupOffered';

/**
 * @typedef {Object} PickItem
 * @property {string} label
 * @property {string} [description]
 * @property {string} [detail]
 * @property {string} id
 * @property {number} [value]
 */

/**
 * The parts of the VS Code window API the flow uses.
 * @typedef {Object} SetupUi
 * @property {(items: PickItem[], options: { title: string, placeHolder: string }) => Thenable<PickItem | undefined>} pick
 * @property {(options: { title: string, prompt: string, value: string, validateInput: (text: string) => string | undefined }) => Thenable<string | undefined>} input
 */

/**
 * @typedef {Object} SetupResult
 * @property {Record<string, any>} updates Setting values that differ from the current ones.
 * @property {boolean} installHook
 * @property {string} summary One sentence for the confirmation message.
 */

/**
 * A dollar or credit amount as typed: "$1,250.50", "20", " 7.5 ".
 * @param {string} text
 * @returns {number | null}
 */
function parseAmount(text) {
  const t = String(text ?? '').trim().replace(/^\$\s*/, '').replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/**
 * @param {{ min?: number, max?: number, allowZero?: boolean }} o
 * @returns {(text: string) => string | undefined}
 */
function amountValidator(o) {
  return (text) => {
    const n = parseAmount(text);
    if (n === null) return 'Type a number, for example 25 or 12.50.';
    if (!o.allowZero && n <= 0) return 'Type an amount above 0.';
    if (o.max !== undefined && n > o.max) return `Type at most ${int(o.max)}.`;
    return undefined;
  };
}

/** @param {number} n Shown in an input box: no thousands separators, at most 2 decimals. */
const plain = (n) => String(Math.round((Number(n) || 0) * 100) / 100);

/**
 * True when the first-run offer should be shown: never shown before, and the user has not set a
 * budget, plan amount or hard stops (a 0.5.x user upgrading is not asked).
 * @param {boolean} offeredBefore
 * @param {Set<string>} userSet Keys with a user value, including 0.5.x ones.
 */
function shouldOfferSetup(offeredBefore, userSet) {
  return !offeredBefore && !CONFIGURED_KEYS.some((k) => userSet.has(k));
}

/**
 * The input box for "My monthly budget", shared by the setup and the Set Budget command.
 * @param {Record<string, any>} cfg
 * @param {string} title
 */
function budgetInput(cfg, title) {
  const price = Number(cfg.usdPerCredit) || 0;
  const current = Number(cfg.monthlyBudgetUsd) > 0 ? Number(cfg.monthlyBudgetUsd) : Number(cfg.includedCredits) * price;
  return {
    title,
    prompt: `Your monthly budget in US dollars (0 = what the plan includes). Colours, lamps and alerts compare against it. It is converted to AI credits at ${dollars(price)} per credit (copilotMeter.usdPerCredit).`,
    value: plain(current),
    validateInput: amountValidator({ allowZero: true, max: 1000000 }),
  };
}

/**
 * Runs the setup. Escape at any step cancels it and nothing changes (null).
 * @param {SetupUi} ui
 * @param {{ cfg: Record<string, any>, hookFix: 'install' | 'update' | '' }} ctx
 * @returns {Promise<SetupResult | null>}
 */
async function runSetup(ui, ctx) {
  const { cfg } = ctx;
  const price = Number(cfg.usdPerCredit) || 0;
  const steps = ctx.hookFix ? 4 : 3;
  const title = (/** @type {number} */ n, /** @type {string} */ what) => `Copilot Spend Guard setup (${n}/${steps}): ${what}`;
  /** @type {Record<string, any>} */
  const chosen = {};

  // 1. What the plan includes.
  const currentIncluded = Number(cfg.includedCredits);
  /** @type {PickItem[]} */
  const planItems = PLAN_PRESETS.map((p) => ({ id: 'preset', value: p.credits, label: p.label, description: `${int(p.credits)} AI credits per month (${dollars(p.credits * price)})` }));
  if (!PLAN_PRESETS.some((p) => p.credits === currentIncluded)) {
    planItems.unshift({ id: 'preset', value: currentIncluded, label: 'Keep the current amount', description: `${int(currentIncluded)} AI credits per month (${dollars(currentIncluded * price)})` });
  }
  planItems.push({ id: 'custom', label: 'Another amount…', description: 'Type the AI credits your plan includes per month' });
  const plan = await ui.pick(planItems, { title: title(1, 'your plan'), placeHolder: 'How many AI credits does your Copilot plan include per user per month?' });
  if (!plan) return null;
  let included = Number(plan.value);
  if (plan.id === 'custom') {
    const text = await ui.input({
      title: title(1, 'your plan'),
      prompt: `AI credits included per user per month. At ${dollars(price)} per credit, 1,000 credits are ${dollars(1000 * price)}.`,
      value: plain(currentIncluded),
      validateInput: amountValidator({ max: 100000000 }),
    });
    if (text === undefined) return null;
    included = /** @type {number} */ (parseAmount(text));
  }
  chosen.includedCredits = included;

  // 2. My budget, in dollars.
  const currentBudget = Number(cfg.monthlyBudgetUsd) || 0;
  /** @type {PickItem[]} */
  const budgetItems = [{ id: 'included', value: 0, label: 'Stay within what the plan includes', description: `${dollars(included * price)} per month` }];
  if (price > 0) {
    if (currentBudget > 0) budgetItems.unshift({ id: 'keep', value: currentBudget, label: 'Keep my budget', description: `${dollars(currentBudget)} per month` });
    budgetItems.push({ id: 'custom', label: 'I expect to go over: set my own monthly budget…', description: 'In dollars' });
  }
  const budget = await ui.pick(budgetItems, { title: title(2, 'your budget'), placeHolder: 'What should the colours, lamps and alerts compare your spending against?' });
  if (!budget) return null;
  let budgetUsd = Number(budget.value) || 0;
  if (budget.id === 'custom') {
    const text = await ui.input(budgetInput({ ...cfg, includedCredits: included }, title(2, 'your budget')));
    if (text === undefined) return null;
    budgetUsd = /** @type {number} */ (parseAmount(text));
  }
  chosen.monthlyBudgetUsd = budgetUsd;
  const effectiveBudgetUsd = budgetUsd > 0 ? budgetUsd : included * price;

  // 3. Hard stops, in dollars.
  /** @type {PickItem[]} */
  const stopItems = [
    { id: 'off', label: 'No hard stops', description: 'Show costs and alerts only' },
  ];
  if (price > 0) stopItems.push({ id: 'on', label: 'Stop Copilot CLI at limits I set…', description: 'Session, daily and monthly limits in dollars', detail: 'The Copilot CLI hook blocks tool calls at a limit and asks whether to continue. A guard against runaway cost, not a security control.' });
  if (cfg.hardStopEnabled) stopItems.unshift({ id: 'keep', label: 'Keep my hard stops', description: limitsText(cfg.hardStopSessionUsd, cfg.hardStopDailyUsd, cfg.hardStopMonthlyUsd, cfg.hardStopPromptUsd) });
  const stops = await ui.pick(stopItems, { title: title(3, 'hard stops'), placeHolder: 'Should Spend Guard stop Copilot CLI when a limit is reached?' });
  if (!stops) return null;
  if (stops.id === 'off') chosen.hardStopEnabled = false;
  if (stops.id === 'on') {
    const limits = [
      { key: 'hardStopSessionUsd', what: 'one session', fallback: 0 },
      { key: 'hardStopDailyUsd', what: 'one day, all sessions', fallback: 0 },
      { key: 'hardStopMonthlyUsd', what: 'the billing month, all sessions', fallback: effectiveBudgetUsd },
    ];
    for (const l of limits) {
      const current = Number(cfg[l.key]) || 0;
      const text = await ui.input({
        title: title(3, 'hard stops'),
        prompt: `Stop at this many dollars in ${l.what}. 0 = no limit.`,
        value: plain(current > 0 ? current : l.fallback),
        validateInput: amountValidator({ allowZero: true, max: 1000000 }),
      });
      if (text === undefined) return null;
      chosen[l.key] = /** @type {number} */ (parseAmount(text));
    }
    // Enabled with every limit at 0 would show "armed" while nothing can be reached.
    chosen.hardStopEnabled = limits.some((l) => chosen[l.key] > 0) || Number(cfg.hardStopPromptUsd) > 0 || !!cfg.hardStopMaxEffort;
  }

  // 4. The hook, only when it is missing or outdated.
  let installHook = false;
  if (ctx.hookFix) {
    const verb = ctx.hookFix === 'install' ? 'Install' : 'Update';
    const hook = await ui.pick([
      { id: 'yes', label: `${verb} the Copilot CLI hook`, description: 'Recommended', detail: 'Needed for hard stops and for the cost at the end of a session. Takes effect in the next Copilot CLI session.' },
      { id: 'no', label: 'Not now', description: 'The status bar works without it' },
    ], { title: title(4, 'Copilot CLI hook'), placeHolder: `${verb} the hook in ~/.copilot/hooks?` });
    if (!hook) return null;
    installHook = hook.id === 'yes';
  }

  /** @type {Record<string, any>} */
  const updates = {};
  for (const [k, v] of Object.entries(chosen)) if (cfg[k] !== v) updates[k] = v;
  const enabled = chosen.hardStopEnabled ?? !!cfg.hardStopEnabled;
  const stopText = enabled
    ? `Hard stops on (${limitsText(chosen.hardStopSessionUsd ?? cfg.hardStopSessionUsd, chosen.hardStopDailyUsd ?? cfg.hardStopDailyUsd, chosen.hardStopMonthlyUsd ?? cfg.hardStopMonthlyUsd, cfg.hardStopPromptUsd)}).`
    : 'Hard stops off.';
  const credits = price > 0 ? ` (${int(effectiveBudgetUsd / price)} AI credits)` : '';
  const hookWarn = enabled && ctx.hookFix && !installHook ? ' Hard stops need the Copilot CLI hook: install it from the status bar menu.' : '';
  return { updates, installHook, summary: `Budget ${dollars(effectiveBudgetUsd)} per month${credits}. ${stopText}${hookWarn}` };
}

/**
 * "session $5.00, day $20.00, month off". The setup does not ask for the prompt limit: it is named only when set.
 * @param {unknown} session @param {unknown} day @param {unknown} month @param {unknown} [prompt]
 */
function limitsText(session, day, month, prompt) {
  /** @param {unknown} v */
  const f = (v) => (Number(v) > 0 ? dollars(Number(v)) : 'off');
  return `${Number(prompt) > 0 ? `prompt ${f(prompt)}, ` : ''}session ${f(session)}, day ${f(day)}, month ${f(month)}`;
}

module.exports = { PLAN_PRESETS, SETUP_OFFERED_KEY, CONFIGURED_KEYS, dollars, parseAmount, amountValidator, shouldOfferSetup, budgetInput, runSetup, limitsText };
