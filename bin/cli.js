#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * copilot-meter command line: installs the Copilot CLI token-alert hook and prints a cost report.
 *
 *   copilot-meter install-hook [--bash]
 *                                  copy the hook into $COPILOT_HOME/hooks (default ~/.copilot/hooks);
 *                                  the Node.js hook, run with this node, unless --bash
 *   copilot-meter uninstall-hook   remove it (its state/ and config.env are removed too)
 *   copilot-meter report [--json]  cost today, this month, forecast and the last session
 */

const fs = require('fs');
const path = require('path');
const { getSummary, computeStatus } = require('../usage');
const lifecycle = require('../hook-lifecycle');

const ROOT = path.join(__dirname, '..');
const COPILOT_DIR = lifecycle.defaultCopilotHome();
const { hooksDir: HOOKS_DIR, dir: HOOK_DIR } = lifecycle.hookPaths(COPILOT_DIR);

function version() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
}

function help() {
  console.log(`copilot-meter ${version()}

Usage:
  copilot-meter install-hook     Install the token-alert hook for Copilot CLI into ${HOOKS_DIR}
                                 (the Node.js hook, run with ${process.execPath})
  copilot-meter install-hook --bash
                                 Install the bash hook instead (needs no Node.js)
  copilot-meter uninstall-hook   Remove the hook
  copilot-meter report [--json]  Print the cost of Copilot CLI usage (today, month, forecast)
  copilot-meter --version

The hook warns with macOS popups when budget thresholds are crossed and can enforce
opt-in hard stops. Settings live in ${path.join(HOOK_DIR, 'config.env')} and are written
by the Copilot Spend Guard VS Code extension; see the README for the TOKEN_ALERT_* keys.`);
}

/** @param {string[]} args */
function installHook(args) {
  const unknown = args.filter((a) => a !== '--bash' && a !== '--node');
  if (unknown.length) {
    console.error(`Unknown option for install-hook: ${unknown.join(' ')}`);
    process.exitCode = 1;
    return;
  }
  // This is the npm package: it runs on Node.js, so the Node.js hook is the default.
  const impl = args.includes('--bash') ? 'bash' : 'node';
  const r = lifecycle.installHook({ root: ROOT, copilotHome: COPILOT_DIR, impl, nodePath: process.execPath });
  if (!r.ok) {
    console.error(r.message);
    process.exitCode = 1;
    return;
  }
  console.log(r.message);
  console.log('Start a new Copilot CLI session and run /env to confirm it is loaded.');
}

function uninstallHook() {
  const r = lifecycle.uninstallHook({ copilotHome: COPILOT_DIR });
  console.log(r.existed ? `Removed the token-alert hook from ${r.hooksDir}.` : 'The token-alert hook was not installed.');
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
      installHook(rest);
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
