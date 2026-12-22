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
const { getSummary, computeStatus } = require('../usage');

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

/**
 * Copies a file through a temp name and a rename: a hook that is running keeps reading the old
 * script, and a new session never sees a half-copied one.
 * @param {string} from
 * @param {string} to
 * @param {number} mode
 */
function copyAtomic(from, to, mode) {
  const tmp = `${to}.${process.pid}.tmp`;
  fs.copyFileSync(from, tmp);
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, to);
}

function installHook() {
  if (process.platform !== 'darwin') {
    console.error('The token-alert hook uses macOS notifications (osascript) and runs on macOS only.');
    process.exitCode = 1;
    return;
  }
  for (const bin of ['/usr/bin/sqlite3', '/usr/bin/osascript']) {
    if (!fs.existsSync(bin)) {
      console.error(`The token-alert hook needs ${bin}, which was not found.`);
      process.exitCode = 1;
      return;
    }
  }
  fs.mkdirSync(HOOK_DIR, { recursive: true });
  // Script first, registration last: a session that starts in between must not find a hook
  // whose command does not exist yet.
  copyAtomic(path.join(ROOT, 'hook', 'token-alert.sh'), path.join(HOOK_DIR, 'token-alert.sh'), 0o755);
  copyAtomic(path.join(ROOT, 'hook', 'token-alert.json'), HOOK_JSON, 0o644);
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
 * Budget settings shared with the hook, from config.env when present.
 * @returns {{ monthlyBudget: number, usdPerCredit: number, workdays: number, cycleStartDay: number }}
 */
function readBudget() {
  /** @type {Record<string, number>} */
  const env = {};
  try {
    for (const line of fs.readFileSync(path.join(HOOK_DIR, 'config.env'), 'utf8').split('\n')) {
      const m = /^(TOKEN_ALERT_[A-Z_]+)=([0-9.]+)$/.exec(line.trim());
      if (m) env[m[1]] = Number(m[2]);
    }
  } catch {
    // No config.env: defaults.
  }
  return {
    monthlyBudget: env.TOKEN_ALERT_MONTHLY_BUDGET || 1900,
    usdPerCredit: env.TOKEN_ALERT_USD_PER_CREDIT ?? 0.01,
    workdays: env.TOKEN_ALERT_WORKDAYS || 21,
    cycleStartDay: env.TOKEN_ALERT_CYCLE_START_DAY || 1,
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
    console.log(JSON.stringify({ budget, summary, status }, null, 2));
    return;
  }
  console.log(`Last hour   ${usd(summary.hourCredits).padStart(12)}  ${n(summary.hourCredits)} credits`);
  console.log(`Today       ${usd(summary.dayCredits).padStart(12)}  ${n(summary.dayCredits)} credits · ${n(status.dayPct)}% of the ${n(status.dayBudget)}-credit daily budget`);
  console.log(`Last 7 days ${usd(summary.weekCredits).padStart(12)}  ${n(summary.weekCredits)} credits`);
  console.log(`This month  ${usd(summary.monthCredits).padStart(12)}  ${n(summary.monthCredits)} / ${n(budget.monthlyBudget)} credits · ${n(status.monthPct)}%`);
  console.log(`Forecast    ${usd(status.forecastCredits).padStart(12)}  at the current pace`);
  const last = summary.lastSession;
  if (last) {
    console.log(`Last session ${usd(last.credits).padStart(11)}  ${n(last.calls)} calls · ${last.model || '?'} · effort ${last.effort || '-'} · ${new Date(last.lastAt).toLocaleString()}`);
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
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
