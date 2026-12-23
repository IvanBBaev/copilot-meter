// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Single definition of every setting: drives the defaults read by the extension, the Settings
 * form in the details view, validation of values coming back from that form, and the
 * `contributes.configuration` block of package.json (scripts/sync-settings.js).
 */

/**
 * @typedef {Object} SettingDef
 * @property {string} key Name under the `copilotMeter.` section.
 * @property {string} group Heading in the Settings form.
 * @property {'number'|'boolean'|'enum'|'string'} type
 * @property {any} default
 * @property {string} label Short label in the form.
 * @property {string} description
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]
 * @property {boolean} [integer] Whole numbers only.
 * @property {Array<{ value: string, label: string }>} [options] For enums.
 */

const PERIOD_OPTIONS = [
  { value: 'month', label: 'This month' },
  { value: 'week', label: 'Last 7 days' },
  { value: 'day', label: 'Today' },
  { value: 'hour', label: 'Last hour (burn rate)' },
  { value: 'session', label: 'Live session' },
];

/** @type {SettingDef[]} */
const SETTINGS = [
  // Budget
  { key: 'includedCredits', group: 'Budget', type: 'number', default: 1900, min: 1, step: 100, label: 'Included in your plan (AI credits per month)', description: 'AI credits your Copilot plan includes per user per month. Used as your budget while "My monthly budget" is 0.' },
  { key: 'monthlyBudgetUsd', group: 'Budget', type: 'number', default: 0, min: 0, max: 1000000, step: 5, label: 'My monthly budget (USD, 0 = what the plan includes)', description: 'The monthly amount in dollars that the colours, lamps, alerts and forecast compare against. 0 uses the amount your plan includes.' },
  { key: 'usdPerCredit', group: 'Budget', type: 'number', default: 0.01, min: 0.0001, step: 0.001, label: 'Price per AI credit (USD)', description: 'Price of one AI credit in USD. Your budget and hard stops are set in dollars, so changing the price changes how many credits they allow.' },
  { key: 'workdays', group: 'Budget', type: 'number', default: 21, min: 1, max: 31, step: 1, integer: true, label: 'Working days per month', description: 'Used to derive the daily budget from the monthly budget.' },
  { key: 'billingCycleStartDay', group: 'Budget', type: 'number', default: 1, min: 1, max: 28, step: 1, integer: true, label: 'Billing cycle starts on day', description: 'Day of the month on which the billing month starts. "This month", the forecast and the monthly hard stop follow it.' },

  // Status bar
  { key: 'statusBarPeriod', group: 'Status bar', type: 'enum', default: 'month', options: PERIOD_OPTIONS, label: 'Main amount', description: 'Which total the status bar shows.' },
  { key: 'statusBarSecondPeriod', group: 'Status bar', type: 'enum', default: 'none', options: [{ value: 'none', label: 'None' }, ...PERIOD_OPTIONS], label: 'Second amount', description: 'An optional second total shown before the main one, e.g. today next to the month.' },
  { key: 'colorBy', group: 'Status bar', type: 'enum', default: 'month', options: [{ value: 'month', label: 'Monthly budget' }, { value: 'day', label: 'Daily budget' }, { value: 'off', label: 'No colour' }], label: 'Colour follows', description: 'Which budget turns the status bar item yellow and red.' },
  { key: 'warningAtPercent', group: 'Status bar', type: 'number', default: 75, min: 1, step: 5, label: 'Yellow at (% of budget)', description: 'Percent of the chosen budget at which the item turns yellow.' },
  { key: 'errorAtPercent', group: 'Status bar', type: 'number', default: 100, min: 1, step: 5, label: 'Red at (% of budget)', description: 'Percent of the chosen budget at which the item turns red.' },
  { key: 'statusBarLamps', group: 'Status bar', type: 'boolean', default: true, label: 'Show warning lamps', description: 'Four lamps left of the amount: budget (green, yellow, red), expensive settings in the live session, hard stops (off, armed, paused, reached) and live session. When off, a pulse icon marks a live session.' },

  // Alerts in VS Code
  { key: 'notifyThresholds', group: 'Alerts in VS Code', type: 'boolean', default: true, label: 'Warn about the monthly budget', description: 'Show a VS Code warning when 75% and when 100% of the monthly budget is used.' },
  { key: 'notifyDaily', group: 'Alerts in VS Code', type: 'boolean', default: false, label: 'Warn about the daily budget too', description: 'With the monthly warning on, also warn at 100%, 200%, 500% and 1000% of the daily budget.' },
  { key: 'warnOnMaxEffort', group: 'Alerts in VS Code', type: 'boolean', default: false, label: 'Warn when a session runs on max effort', description: 'Show a VS Code warning, once per session, when the live session uses reasoning effort "max".' },
  { key: 'notifyContext', group: 'Alerts in VS Code', type: 'boolean', default: false, label: 'Warn when a session has a large context', description: 'Show a VS Code warning, once per session, when a call of the live session reaches the large-context size (copilotMeter.warnContextTokens).' },
  { key: 'warnContextTokens', group: 'Alerts in VS Code', type: 'number', default: 400000, min: 0, step: 50000, integer: true, label: 'Large context from (tokens, 0 = off)', description: 'From this many tokens of context per call the lamp and the tooltip mark the live session as expensive, and the large-context warning is shown when it is on. 0 turns all of this off.' },

  // Copilot CLI hook
  { key: 'hookSystemAlerts', group: 'Copilot CLI hook', type: 'boolean', default: false, label: 'Also show system notifications', description: 'Let the Copilot CLI hook show system notifications, and ask in a system dialog when a hard stop is reached, also while VS Code is closed. When off, alerts and the question appear only in VS Code: while it is closed there are no alerts, and a call over a limit is blocked at once.' },
  { key: 'hookPopups', group: 'Copilot CLI hook', type: 'boolean', default: true, label: 'System notifications: budget thresholds', description: 'With system notifications on, the hook shows one when a monthly or daily budget threshold is crossed. It uses more levels than the alerts in VS Code, starting at 50% of the month.' },
  { key: 'hookMaxEffortNotice', group: 'Copilot CLI hook', type: 'boolean', default: true, label: 'System notifications: max effort', description: 'With system notifications on, the hook notifies once per session that reasoning effort is "max".' },
  { key: 'hookSessionSummary', group: 'Copilot CLI hook', type: 'boolean', default: false, label: 'Show the cost when a session ends', description: 'Show what a Copilot CLI session cost when it ends, in VS Code or, with system notifications on, as a system notification. Needs the hook.' },

  // Hard stops: the hook denies tool calls, which ends the agent's run. Off unless enabled.
  { key: 'hardStopEnabled', group: 'Hard stops (Copilot CLI hook)', type: 'boolean', default: false, label: 'Enable hard stops', description: 'Let the hook block Copilot CLI prompts and tool calls once a limit below is reached. This includes "Copilot" sessions in VS Code. Blocking tool calls of Local agent sessions in VS Code is experimental and needs the VS Code setting chat.useHooks. After Stop, the session stays blocked until you send it a new prompt, which asks again, or you raise the limit, pause hard stops, or the period resets. Hard stops guard against runaway cost; they are not a security control against an agent that runs as your user.' },
  { key: 'hardStopPromptUsd', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 0, min: 0, max: 1000000, step: 1, label: 'Stop a prompt at (USD, 0 = off)', description: 'Block further tool calls in a Copilot CLI session once your last prompt, with the sub-agents it started, has cost this many dollars. Your next prompt starts from zero. Applies to "Copilot" sessions in VS Code too, but not to Local agent sessions, whose cost per call is not known. The hook receives it in AI credits at the price per credit.' },
  { key: 'hardStopSessionUsd', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 0, min: 0, max: 1000000, step: 1, label: 'Stop a session at (USD, 0 = off)', description: 'Block further tool calls in a Copilot CLI session once it has cost this many dollars. Applies to "Copilot" sessions in VS Code too, but not to Local agent sessions. The hook receives it in AI credits at the price per credit.' },
  { key: 'hardStopDailyUsd', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 0, min: 0, max: 1000000, step: 1, label: 'Stop for the day at (USD, 0 = off)', description: 'Block tool calls in every session once today\'s usage has cost this many dollars, including Local agent sessions in VS Code where VS Code recorded a cost.' },
  { key: 'hardStopMonthlyUsd', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 0, min: 0, max: 1000000, step: 5, label: 'Stop for the month at (USD, 0 = off)', description: 'Block tool calls in every session once this billing month\'s usage has cost this many dollars, including Local agent sessions in VS Code where VS Code recorded a cost.' },
  { key: 'hardStopAskToContinue', group: 'Hard stops (Copilot CLI hook)', type: 'boolean', default: true, label: 'Ask whether to continue', description: 'When a limit is reached, hold the tool call and ask in a VS Code dialog: Stop, Continue this session or Continue all sessions. Continuing lifts only the limit that was reached; a prompt limit can be lifted for the current prompt only, and max effort for this session only. No answer within 60 seconds counts as Stop. With system notifications on, a system dialog asks instead: Stop or Allow more. When off, the call is blocked without asking.' },
  { key: 'hardStopRepeatUsd', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 20, min: 0, max: 100000, step: 5, label: 'Ask again after (USD, 0 = rest of the period)', description: 'How much more can be spent after you choose to continue, before you are asked again. 0 lifts the limit until the prompt or session ends or the day or billing month resets.' },
  { key: 'hardStopFailClosed', group: 'Hard stops (Copilot CLI hook)', type: 'boolean', default: true, label: 'Block when usage cannot be read', description: 'When hard stops are on and the hook cannot read the Copilot usage database (missing, locked, changed format), block tool calls. Prompts are always let through in that case. Turn this off to allow tool calls too. Either way the failure is logged and notified.' },
  { key: 'hardStopMaxEffort', group: 'Hard stops (Copilot CLI hook)', type: 'boolean', default: false, label: 'Block sessions running on max effort', description: 'Block tool calls in a Copilot CLI session whose latest model call used reasoning effort "max".' },

  // Details view
  { key: 'defaultDetailsPeriod', group: 'Details view', type: 'enum', default: 'month', options: [{ value: 'today', label: 'Today' }, { value: 'week', label: 'Last 7 days' }, { value: 'month', label: 'This month' }, { value: '30d', label: 'Last 30 days' }, { value: 'all', label: 'All time' }], label: 'Opens with period', description: 'Period the details view opens with.' },
  { key: 'hidePrompts', group: 'Details view', type: 'boolean', default: false, label: 'Hide prompt and session text', description: 'Replace prompt text and session summaries with placeholders, for screen sharing.' },
  { key: 'showVscodeChat', group: 'Details view', type: 'boolean', default: true, label: 'Show the Local agent sessions section', description: 'Show token usage of Local agent sessions in VS Code, and its cost where VS Code recorded one. That cost counts toward the budget also when the section is hidden.' },

  // Data: kept in the form, because the no-store panel points here.
  { key: 'dbPath', group: 'Data', type: 'string', default: '', label: 'Path to session-store.db', description: 'Absolute path to the Copilot CLI session-store.db (~ is allowed). Empty uses $COPILOT_HOME or ~/.copilot. Only the user setting is read.' },
];

/**
 * Internal tuning: contributed (VS Code Settings and settings.json) and read like the others, but
 * not shown in the Settings form of the details view (UX-11).
 * @type {SettingDef[]}
 */
const ADVANCED_SETTINGS = [
  { key: 'refreshSeconds', group: 'Advanced', type: 'number', default: 30, min: 5, max: 3600, step: 5, integer: true, label: 'Refresh every (seconds)', description: 'How often the usage data is read again, including the cost of Local agent sessions in VS Code for the budget and limits.' },
  { key: 'hookThrottleSeconds', group: 'Advanced', type: 'number', default: 60, min: 5, max: 3600, step: 5, integer: true, label: 'Check at most every (seconds)', description: 'Minimum time between two budget checks the Copilot CLI hook makes after tool calls.' },
  { key: 'topN', group: 'Advanced', type: 'number', default: 15, min: 5, max: 200, step: 5, integer: true, label: 'Rows in "most expensive" tables', description: 'How many sessions, prompts and repositories the "most expensive" tables list.' },
  { key: 'importHistory', group: 'Advanced', type: 'boolean', default: true, label: 'Import older sessions and Local chats', description: 'Import Copilot CLI sessions that exist only as events.jsonl, and requests of Local agent sessions in VS Code, into the extension\'s own history database. Off deletes that database and the saved cost of chat requests, and the cost of these sessions then no longer counts toward the budget and limits.' },
  { key: 'historyRebuildMinutes', group: 'Advanced', type: 'number', default: 15, min: 1, max: 1440, step: 5, integer: true, label: 'Re-import every (minutes)', description: 'How often the history database is rebuilt. The details view and exports read older sessions and Local agent sessions in VS Code from it. The budget and limits take only sessions kept as logs from it; the cost of Local sessions there does not wait for it.' },
];

/** Every setting the extension reads: the form's and the advanced ones. */
const ALL_SETTINGS = [...SETTINGS, ...ADVANCED_SETTINGS];

/**
 * Settings of 0.5.x that are no longer used. They stay contributed, marked deprecated (VS Code hides
 * them unless set), so settings-migration.js can read them.
 * @typedef {Object} LegacySettingDef
 * @property {string} key
 * @property {'number'|'boolean'} type
 * @property {any} default
 * @property {string} replacedBy The new key, or '' when the setting was dropped.
 * @property {string} deprecationMessage
 */

/** @type {LegacySettingDef[]} */
const LEGACY_SETTINGS = [
  { key: 'monthlyBudget', type: 'number', default: 1900, replacedBy: 'includedCredits', deprecationMessage: 'Replaced by copilotMeter.includedCredits (what the plan includes) and copilotMeter.monthlyBudgetUsd (your budget in dollars). Copied automatically; ignored once includedCredits is set.' },
  { key: 'hardStopSessionCredits', type: 'number', default: 0, replacedBy: 'hardStopSessionUsd', deprecationMessage: 'Replaced by copilotMeter.hardStopSessionUsd (dollars). Copied automatically; ignored once that is set.' },
  { key: 'hardStopDailyCredits', type: 'number', default: 0, replacedBy: 'hardStopDailyUsd', deprecationMessage: 'Replaced by copilotMeter.hardStopDailyUsd (dollars). Copied automatically; ignored once that is set.' },
  { key: 'hardStopMonthlyCredits', type: 'number', default: 0, replacedBy: 'hardStopMonthlyUsd', deprecationMessage: 'Replaced by copilotMeter.hardStopMonthlyUsd (dollars). Copied automatically; ignored once that is set.' },
  { key: 'showLiveIndicator', type: 'boolean', default: true, replacedBy: '', deprecationMessage: 'No longer used: with the lamps off, a pulse icon always marks a live session.' },
  { key: 'statusBarPriority', type: 'number', default: 100.11, replacedBy: '', deprecationMessage: 'No longer used: the item always sits just left of the Language Mode / Copilot icons.' },
];

/**
 * Validates a value coming from the Settings form.
 * @param {string} key
 * @param {unknown} value
 * @returns {{ ok: true, value: any } | { ok: false }}
 */
function validateSetting(key, value) {
  const def = ALL_SETTINGS.find((s) => s.key === key);
  if (!def) return { ok: false };
  switch (def.type) {
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
    case 'number': {
      // A number, or a numeric string from the form; never a boolean, array or blank string.
      // Every form of a decimal number that a number field gives is read: .25, 2e-3.
      if (typeof value !== 'number' && !(typeof value === 'string' && /^\s*[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?\s*$/i.test(value))) return { ok: false };
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false };
      if (def.integer && !Number.isInteger(n)) return { ok: false };
      if (def.min !== undefined && n < def.min) return { ok: false };
      if (def.max !== undefined && n > def.max) return { ok: false };
      return { ok: true, value: n };
    }
    case 'enum':
      return (def.options || []).some((o) => o.value === value) ? { ok: true, value } : { ok: false };
    default:
      return typeof value === 'string' ? { ok: true, value: value.trim() } : { ok: false };
  }
}

/**
 * Rules between settings: yellow cannot start above red.
 * @param {Record<string, any>} values Validated values, changed in place.
 */
function reconcileSettings(values) {
  if (values.warningAtPercent > values.errorAtPercent) values.warningAtPercent = values.errorAtPercent;
  return values;
}

/**
 * The `contributes.configuration.properties` block for package.json.
 * @returns {Record<string, any>}
 */
function contributedProperties() {
  /** @type {Record<string, any>} */
  const props = {};
  for (const s of ALL_SETTINGS) {
    /** @type {Record<string, any>} */
    // Application scope: a workspace's .vscode/settings.json must not change budgets, hard stops or
    // the data path, which are machine-wide and also drive the Copilot CLI hook (SEC-2).
    const p = { type: s.type === 'enum' ? 'string' : s.type, default: s.default, description: s.description, scope: 'application' };
    if (s.type === 'enum' && s.options) {
      p.enum = s.options.map((o) => o.value);
      p.enumItemLabels = s.options.map((o) => o.label);
    }
    if (s.min !== undefined) p.minimum = s.min;
    if (s.max !== undefined) p.maximum = s.max;
    if (s.integer) p.type = 'integer';
    props[`copilotMeter.${s.key}`] = p;
  }
  for (const s of LEGACY_SETTINGS) {
    props[`copilotMeter.${s.key}`] = { type: s.type, default: s.default, description: s.deprecationMessage, scope: 'application', deprecationMessage: s.deprecationMessage };
  }
  return props;
}

module.exports = { SETTINGS, ADVANCED_SETTINGS, ALL_SETTINGS, LEGACY_SETTINGS, validateSetting, reconcileSettings, contributedProperties };
