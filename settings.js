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
 * @property {boolean} [integer]
 * @property {number} [step]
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
  { key: 'monthlyBudget', group: 'Budget', type: 'number', default: 1900, min: 1, label: 'Monthly budget (AI credits)', description: 'AI credits included per user per month.' },
  { key: 'usdPerCredit', group: 'Budget', type: 'number', default: 0.01, min: 0, label: 'Price per AI credit (USD)', description: 'Price of one AI credit in USD.' },
  { key: 'workdays', group: 'Budget', type: 'number', default: 21, min: 1, max: 31, step: 1, label: 'Working days per month', description: 'Used to derive the daily budget from the monthly budget.' },
  { key: 'billingCycleStartDay', group: 'Budget', type: 'number', integer: true, default: 1, min: 1, max: 28, step: 1, label: 'Billing cycle starts on day', description: 'Day of the month on which the billing month starts. "This month" and the forecast follow it.' },

  // Status bar
  { key: 'statusBarPeriod', group: 'Status bar', type: 'enum', default: 'month', options: PERIOD_OPTIONS, label: 'Main amount', description: 'Which total the status bar shows.' },
  { key: 'statusBarSecondPeriod', group: 'Status bar', type: 'enum', default: 'none', options: [{ value: 'none', label: 'None' }, ...PERIOD_OPTIONS], label: 'Second amount', description: 'An optional second total shown before the main one, e.g. today next to the month.' },
  { key: 'colorBy', group: 'Status bar', type: 'enum', default: 'month', options: [{ value: 'month', label: 'Monthly budget' }, { value: 'day', label: 'Daily budget' }, { value: 'off', label: 'No colour' }], label: 'Colour follows', description: 'Which budget turns the status bar item yellow and red.' },
  { key: 'warningAtPercent', group: 'Status bar', type: 'number', default: 75, min: 1, label: 'Yellow at (% of budget)', description: 'Percent of the chosen budget at which the item turns yellow.' },
  { key: 'errorAtPercent', group: 'Status bar', type: 'number', default: 100, min: 1, label: 'Red at (% of budget)', description: 'Percent of the chosen budget at which the item turns red.' },
  { key: 'statusBarLamps', group: 'Status bar', type: 'boolean', default: true, label: 'Show warning lamps', description: 'Four lamps left of the amount: budget (green, yellow, red), expensive settings in the live session, hard stops (off, armed, paused, reached) and live session. Replaces the pulse icon.' },
  { key: 'showLiveIndicator', group: 'Status bar', type: 'boolean', default: true, label: 'Pulse icon while a session is running', description: 'Show a pulse icon while a Copilot CLI session is making model calls.' },
  { key: 'refreshSeconds', group: 'Status bar', type: 'number', default: 30, min: 5, step: 5, label: 'Refresh every (seconds)', description: 'How often the status bar re-reads the usage data.' },
  { key: 'statusBarPriority', group: 'Status bar', type: 'number', default: 100.11, step: 0.01, label: 'Position (priority)', description: '100.11 places the item just left of the Language Mode / Copilot icon group; a higher value moves it left.' },

  // Alerts in VS Code
  { key: 'notifyThresholds', group: 'Alerts in VS Code', type: 'boolean', default: false, label: 'Warn when budget thresholds are crossed', description: 'Show a VS Code warning when a monthly or daily budget threshold is crossed. The Copilot CLI hook shows its own popups.' },
  { key: 'warnOnMaxEffort', group: 'Alerts in VS Code', type: 'boolean', default: true, label: 'Warn when a session runs on max effort', description: 'Show a VS Code warning, once per session, when the live session uses reasoning effort "max".' },
  { key: 'warnContextTokens', group: 'Alerts in VS Code', type: 'number', default: 400000, min: 0, step: 50000, label: 'Warn when context exceeds (tokens, 0 = off)', description: 'Show a VS Code warning, once per session, when the live session sends more than this many tokens of context per call.' },

  // Copilot CLI hook
  { key: 'hookPopups', group: 'Copilot CLI hook', type: 'boolean', default: true, label: 'Budget popups', description: 'The token-alert hook shows a popup when a budget threshold is crossed.' },
  { key: 'hookMaxEffortNotice', group: 'Copilot CLI hook', type: 'boolean', default: true, label: 'Max-effort notification', description: 'The token-alert hook notifies once per session that reasoning effort is "max".' },
  { key: 'hookSessionSummary', group: 'Copilot CLI hook', type: 'boolean', default: true, label: 'Cost notification when a session ends', description: 'The token-alert hook shows what the session cost when it ends.' },
  { key: 'hookThrottleSeconds', group: 'Copilot CLI hook', type: 'number', default: 60, min: 5, step: 5, label: 'Check at most every (seconds)', description: 'Minimum time between two budget checks made after tool calls.' },

  // Hard stops: the hook denies tool calls, which ends the agent's run. Off unless enabled.
  { key: 'hardStopEnabled', group: 'Hard stops (Copilot CLI hook)', type: 'boolean', default: false, label: 'Enable hard stops', description: 'Let the token-alert hook block Copilot CLI tool calls once a limit below is reached. A blocked session cannot continue working until the limit is raised, hard stops are paused, or the period resets.' },
  { key: 'hardStopSessionCredits', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 0, min: 0, label: 'Stop a session at (AI credits, 0 = off)', description: 'Block further tool calls in a session once it has used this many AI credits.' },
  { key: 'hardStopDailyCredits', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 0, min: 0, label: 'Stop for the day at (AI credits, 0 = off)', description: 'Block tool calls in every session once today\'s usage reaches this many AI credits.' },
  { key: 'hardStopMonthlyCredits', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 0, min: 0, label: 'Stop for the month at (AI credits, 0 = off)', description: 'Block tool calls in every session once this billing month\'s usage reaches this many AI credits.' },
  { key: 'hardStopAskToContinue', group: 'Hard stops (Copilot CLI hook)', type: 'boolean', default: true, label: 'Ask whether to continue', description: 'When a limit is reached, hold the tool call and show a dialog with Stop / Continue this session / Continue all sessions. No answer within 60 seconds stops. When off, the call is blocked without asking.' },
  { key: 'hardStopRepeatUsd', group: 'Hard stops (Copilot CLI hook)', type: 'number', default: 1000, min: 0, label: 'After Continue, ask again every (USD, 0 = never)', description: 'After you choose Continue, the dialog comes back each time this much more has been spent.' },
  { key: 'hardStopMaxEffort', group: 'Hard stops (Copilot CLI hook)', type: 'boolean', default: false, label: 'Block sessions running on max effort', description: 'Block tool calls in a session whose latest model call used reasoning effort "max".' },

  // Details view
  { key: 'defaultDetailsPeriod', group: 'Details view', type: 'enum', default: 'month', options: [{ value: 'today', label: 'Today' }, { value: 'week', label: 'Last 7 days' }, { value: 'month', label: 'This month' }, { value: '30d', label: 'Last 30 days' }, { value: 'all', label: 'All time' }], label: 'Opens with period', description: 'Period the details view opens with.' },
  { key: 'topN', group: 'Details view', type: 'number', default: 15, min: 5, max: 200, step: 5, label: 'Rows in "most expensive" tables', description: 'How many sessions, prompts and repositories the "most expensive" tables list.' },
  { key: 'hidePrompts', group: 'Details view', type: 'boolean', default: false, label: 'Hide prompt and session text', description: 'Replace prompt text and session summaries with placeholders, for screen sharing.' },
  { key: 'showVscodeChat', group: 'Details view', type: 'boolean', default: true, label: 'Show the VS Code Copilot Chat section', description: 'Show token usage of Copilot Chat in VS Code (no cost is recorded for it).' },

  // Data
  { key: 'importHistory', group: 'Data', type: 'boolean', default: true, label: 'Import older sessions and VS Code Chat', description: 'Import Copilot CLI sessions that exist only as events.jsonl, and VS Code Chat requests, into the extension\'s own history database.' },
  { key: 'historyRebuildMinutes', group: 'Data', type: 'number', default: 15, min: 1, label: 'Re-import every (minutes)', description: 'How often the history database is rebuilt.' },
  { key: 'dbPath', group: 'Data', type: 'string', default: '', label: 'Path to session-store.db', description: 'Path to the Copilot CLI session-store.db. Empty uses $COPILOT_HOME or ~/.copilot.' },
];

/**
 * Validates a value coming from the Settings form.
 * @param {string} key
 * @param {unknown} value
 * @returns {{ ok: true, value: any } | { ok: false }}
 */
function validateSetting(key, value) {
  const def = SETTINGS.find((s) => s.key === key);
  if (!def) return { ok: false };
  switch (def.type) {
    case 'boolean':
      return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
    case 'number': {
      if (typeof value !== 'number' &&
          (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) {
        return { ok: false };
      }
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
 * The `contributes.configuration.properties` block for package.json.
 * @returns {Record<string, any>}
 */
function contributedProperties() {
  /** @type {Record<string, any>} */
  const props = {};
  for (const s of SETTINGS) {
    /** @type {Record<string, any>} */
    const p = { type: s.type === 'enum' ? 'string' : s.type, default: s.default, description: s.description };
    if (s.integer) p.type = 'integer';
    if (s.type === 'enum' && s.options) {
      p.enum = s.options.map((o) => o.value);
      p.enumItemLabels = s.options.map((o) => o.label);
    }
    if (s.min !== undefined) p.minimum = s.min;
    if (s.max !== undefined) p.maximum = s.max;
    props[`copilotMeter.${s.key}`] = p;
  }
  return props;
}

/**
 * Divide the configured decimal amounts exactly before rounding up to nano-credits.
 * Floating-point division can otherwise turn a 107-credit step into 107.000000001.
 * @param {number} usd
 * @param {number} price
 */
function repeatCredits(usd, price) {
  if (!(usd > 0 && price > 0)) return '0';
  /** @param {number} value */
  function decimal(value) {
    const [digits, exponent] = value.toExponential().split('e');
    const coefficient = digits.replace('.', '');
    return { units: BigInt(coefficient), power: Number(exponent) - coefficient.length + 1 };
  }
  const amount = decimal(usd);
  const rate = decimal(price);
  const shift = amount.power - rate.power + 9;
  const numerator = amount.units * 10n ** BigInt(Math.max(0, shift));
  const denominator = rate.units * 10n ** BigInt(Math.max(0, -shift));
  const nano = ((numerator + denominator - 1n) / denominator).toString().padStart(10, '0');
  return (nano.slice(0, -9) + '.' + nano.slice(-9)).replace(/\.?0+$/, '');
}

/**
 * Numeric settings shared with the CLI hook.
 * @param {Record<string, any>} cfg
 * @param {number} pausedUntil
 */
function hookConfigText(cfg, pausedUntil) {
  const flag = (/** @type {boolean} */ v) => (v ? 1 : 0);
  const lines = {
    TOKEN_ALERT_MONTHLY_BUDGET: cfg.monthlyBudget,
    TOKEN_ALERT_USD_PER_CREDIT: cfg.usdPerCredit,
    TOKEN_ALERT_WORKDAYS: cfg.workdays,
    TOKEN_ALERT_CYCLE_START_DAY: cfg.billingCycleStartDay,
    TOKEN_ALERT_THROTTLE_SEC: cfg.hookThrottleSeconds,
    TOKEN_ALERT_POPUPS: flag(cfg.hookPopups),
    TOKEN_ALERT_MAX_EFFORT_NOTICE: flag(cfg.hookMaxEffortNotice),
    TOKEN_ALERT_SESSION_SUMMARY: flag(cfg.hookSessionSummary),
    TOKEN_ALERT_HARD_STOP: flag(cfg.hardStopEnabled),
    TOKEN_ALERT_HARD_STOP_SESSION: cfg.hardStopSessionCredits,
    TOKEN_ALERT_HARD_STOP_DAY: cfg.hardStopDailyCredits,
    TOKEN_ALERT_HARD_STOP_MONTH: cfg.hardStopMonthlyCredits,
    TOKEN_ALERT_HARD_STOP_MAX_EFFORT: flag(cfg.hardStopMaxEffort),
    TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL: Math.floor(pausedUntil),
    TOKEN_ALERT_HARD_STOP_ASK: flag(cfg.hardStopAskToContinue),
  };
  // The hook accepts decimal literals only, including for values below 1e-6.
  const decimal = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 20 });
  const config = Object.entries(lines).map(([k, v]) => `${k}=${decimal.format(Number(v) || 0)}`);
  config.push('TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS=' + repeatCredits(cfg.hardStopRepeatUsd, cfg.usdPerCredit));
  return config.join('\n');
}

module.exports = { SETTINGS, hookConfigText, validateSetting, contributedProperties };
