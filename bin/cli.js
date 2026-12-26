#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * copilot-meter command line: installs the Copilot CLI token-alert hook and prints a cost report.
 *
 *   copilot-meter install-hook     copy the hook into $COPILOT_HOME/hooks (default ~/.copilot/hooks)
 *   copilot-meter uninstall-hook   remove it (its state/ and config.env are removed too)
 *   copilot-meter report [--json]  cost today, this month, forecast and the last session
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { formatBudgetPercent, formatSpentCredits, formatCredits, pricingNote, getSummary, computeStatus } = require('../usage');

const { validateSetting } = require('../settings');

const ROOT = path.join(__dirname, '..');
const COPILOT_DIR = process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
const HOOKS_DIR = path.join(COPILOT_DIR, 'hooks');
const HOOK_JSON = path.join(HOOKS_DIR, 'token-alert.json');
const HOOK_DIR = path.join(HOOKS_DIR, 'token-alert');

function version() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
}

function help() {
  console.log(`copilot-meter ${version()}

Usage:
  copilot-meter install-hook     Install the token-alert hook for Copilot CLI into ${HOOKS_DIR}
  copilot-meter uninstall-hook   Remove the hook
  copilot-meter report [--json]  Print the cost of Copilot CLI usage (today, month, forecast)
  copilot-meter --version

The hook warns with macOS popups when budget thresholds are crossed and can enforce
opt-in hard stops. Settings live in ${path.join(HOOK_DIR, 'config.env')} and are written
by the Copilot Spend Guard VS Code extension; see the README for the TOKEN_ALERT_* keys.`);
}

function installHook() {
  if (process.platform !== 'darwin') {
    console.error('The token-alert hook uses macOS notifications (osascript) and runs on macOS only.');
    process.exitCode = 1;
    return;
  }
  fs.mkdirSync(HOOK_DIR, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'hook', 'token-alert.json'), HOOK_JSON);
  const script = path.join(HOOK_DIR, 'token-alert.sh');
  fs.copyFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), script);
  fs.chmodSync(script, 0o755);
  console.log(`Installed the token-alert hook into ${HOOKS_DIR}.`);
  console.log('Start a new Copilot CLI session and run /env to confirm it is loaded.');
}

function uninstallHook() {
  const existed = fs.existsSync(HOOK_JSON) || fs.existsSync(HOOK_DIR);
  fs.rmSync(HOOK_JSON, { force: true });
  fs.rmSync(HOOK_DIR, { recursive: true, force: true });
  console.log(existed ? `Removed the token-alert hook from ${HOOKS_DIR}.` : 'The token-alert hook was not installed.');
}

/**
 * Match the hook's precedence: decimal config.env entries, environment, defaults.
 * @returns {{ monthlyBudget: number, usdPerCredit: number, workdays: number, cycleStartDay: number }}
 */
function readBudget() {
  /** @type {Record<string, string>} */
  const env = {};
  try {
    for (const line of fs.readFileSync(path.join(HOOK_DIR, 'config.env'), 'utf8').split(/\r?\n/)) {
      const m = /^(TOKEN_ALERT_[A-Z_]+)=([0-9]+(?:\.[0-9]+)?)$/.exec(line);
      if (m) env[m[1]] = m[2];
    }
  } catch {
    // The hook can run with environment settings alone.
  }
  /** @param {string} key @param {string} name @param {number} fallback */
  function amount(key, name, fallback) {
    const checked = validateSetting(key, env[name] ?? process.env[name]);
    return checked.ok ? checked.value : fallback;
  }
  return {
    monthlyBudget: amount('monthlyBudget', 'TOKEN_ALERT_MONTHLY_BUDGET', 1900),
    usdPerCredit: amount('usdPerCredit', 'TOKEN_ALERT_USD_PER_CREDIT', 0.01),
    workdays: amount('workdays', 'TOKEN_ALERT_WORKDAYS', 21),
    cycleStartDay: amount('billingCycleStartDay', 'TOKEN_ALERT_CYCLE_START_DAY', 1),
  };
}

/** @param {boolean} asJson */
async function report(asJson) {
  const db = path.join(COPILOT_DIR, 'session-store.db');
  if (!fs.existsSync(db)) {
    console.error(`Copilot CLI session store not found: ${db}`);
    process.exitCode = 1;
    return;
  }
  const budget = readBudget();
  const summary = await getSummary(db, '', { cycleStartDay: budget.cycleStartDay });
  const status = computeStatus(summary, budget);
  const usd = (/** @type {number} */ c) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(c * budget.usdPerCredit);
  const n = (/** @type {number} */ v) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(v);

  if (asJson) {
    const month = summary.pricing?.month;
    const forecastCredits = month === 'partial' || month === 'unknown' ? null : status.forecastCredits;
    console.log(JSON.stringify({ budget, summary, status: { ...status, forecastCredits } }, null, 2));
    return;
  }
  /** @param {string} label @param {string} period @param {number} amount @param {string} note */
  function line(label, period, amount, note) {
    const coverage = summary.pricing?.[period];
    const missing = coverage === 'unknown';
    const value = missing ? '—' : usd(amount);
    const text = missing ? 'No recorded prices' : note + (coverage === 'partial' ? ' (partial)' : '');
    console.log(`${label.padEnd(12)}${value.padStart(12)}  ${text}`);
  }
  line('Last hour', 'hour', summary.hourCredits, `${formatSpentCredits(summary.hourCredits)} credits`);
  line('Today', 'day', summary.dayCredits, `${formatSpentCredits(summary.dayCredits)} credits · ${summary.pricing?.day === 'partial' ? 'at least ' : ''}${formatBudgetPercent(status.dayPct)}% of the ${formatCredits(status.dayBudget)}-credit daily budget`);
  line('Last 7 days', 'week', summary.weekCredits, `${formatSpentCredits(summary.weekCredits)} credits`);
  line('This month', 'month', summary.monthCredits, `${formatSpentCredits(summary.monthCredits)} / ${formatCredits(budget.monthlyBudget)} credits · ${summary.pricing?.month === 'partial' ? 'at least ' : ''}${formatBudgetPercent(status.monthPct)}%`);
  if (summary.pricing?.month === 'partial') console.log('Forecast               —  Incomplete monthly pricing');
  else line('Forecast', 'month', status.forecastCredits, 'at the current pace');
  const last = summary.lastSession;
  if (last) {
    const cost = last.credits == null ? '—' : usd(last.credits);
    console.log(`Last session ${cost.padStart(11)}  ${n(last.calls)} ${last.calls === 1 ? 'call' : 'calls'}${pricingNote(last.pricedCalls, last.calls)} · ${last.model || '?'} · effort ${last.effort || '-'} · ${new Date(last.lastAt).toLocaleString()}`);
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  // Resolve help before dispatch so asking about a command cannot change files.
  const subcommand = cmd === 'report' || cmd === 'install-hook' || cmd === 'uninstall-hook';
  if (subcommand && (rest.includes('--help') || rest.includes('-h'))) {
    help();
    return;
  }
  switch (cmd) {
    case 'install-hook':
      installHook();
      break;
    case 'uninstall-hook':
      uninstallHook();
      break;
    case 'report':
      await report(rest.includes('--json'));
      break;
    case '--version':
    case '-v':
      console.log(version());
      break;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      help();
      break;
    default:
      console.error(`Unknown command: ${cmd}\n`);
      help();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
