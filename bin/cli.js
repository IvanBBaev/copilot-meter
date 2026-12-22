#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * copilot-meter command line: installs the Copilot CLI token-alert hook and prints a cost report.
 *
 *   copilot-meter install-hook [--bash] [--runtime <path>] [--shell]
 *                                  copy the hook into $COPILOT_HOME/hooks (default ~/.copilot/hooks);
 *                                  the Node.js hook, run with a runtime that has node:sqlite, unless --bash
 *   copilot-meter uninstall-hook   remove it (its state/ and config.env are removed too)
 *   copilot-meter hook-status [--json]  is the hook installed, current and able to run
 *   copilot-meter report [--json]  cost today, this month, forecast and the last session
 */

const fs = require('fs');
const path = require('path');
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
                                 (the Node.js hook, run with this Node.js when it has node:sqlite,
                                 else with VS Code's runtime or another node found on PATH)
      --runtime <path>           Run the hook with this Node (>= 22.13) or VS Code executable
      --bash                     Install the bash hook instead (macOS, Linux; needs no Node.js)
      --shell                    Register bash / powershell commands instead of "exec"
                                 (for Copilot CLI versions without "exec" support)
  copilot-meter uninstall-hook   Remove the hook
  copilot-meter hook-status [--json]  Check that the hook is installed, current and runs
  copilot-meter report [--json]  Print the cost of Copilot CLI usage (today, month, forecast)
  copilot-meter --version

The hook warns with desktop notifications when budget thresholds are crossed and can enforce
opt-in hard stops. It runs on macOS, Windows and Linux. The Node.js hook needs a runtime with
node:sqlite: Node.js 22.13 or later, or VS Code 1.101 or later (its Electron runs the hook as
Node); on macOS and Linux the bash hook stands in when that runtime is gone.
Settings live in ${path.join(HOOK_DIR, 'config.env')} and are written by the Copilot Spend
Guard VS Code extension; see the README for the TOKEN_ALERT_* keys.`);
}

/** @param {string[]} args */
function installHook(args) {
  const i = args.indexOf('--runtime');
  const runtimePath = i >= 0 ? args[i + 1] : undefined;
  const unknown = args.filter((a, k) => !['--bash', '--node', '--shell', '--runtime'].includes(a) && !(i >= 0 && k === i + 1));
  if (unknown.length) {
    console.error(`Unknown option for install-hook: ${unknown.join(' ')}`);
    process.exitCode = 1;
    return;
  }
  if (i >= 0 && (!runtimePath || !path.isAbsolute(runtimePath))) {
    console.error('--runtime needs an absolute path.');
    process.exitCode = 1;
    return;
  }
  // This is the npm package: it runs on Node.js, so the Node.js hook is the default.
  const impl = args.includes('--bash') ? 'bash' : 'node';
  const r = lifecycle.installHook({
    root: ROOT,
    copilotHome: COPILOT_DIR,
    impl,
    runtime: runtimePath ? { path: runtimePath } : undefined,
    format: args.includes('--shell') ? 'shell' : 'exec',
  });
  if (!r.ok) {
    console.error(r.message);
    if (impl === 'node' && (!r.runtime || !r.runtime.ok)) for (const t of r.tried) console.error(`  tried ${t.path}: ${t.error || 'not usable'}`);
    process.exitCode = 1;
    return;
  }
  const was = r.previousVersion && r.previousVersion !== r.version ? ` (was version ${r.previousVersion})` : '';
  console.log(`${r.message}${was}`);
  const rt = r.runtime;
  if (rt) console.log(`Runtime: ${rt.path} (${rt.kind === 'electron' ? `Electron ${rt.electron}, ` : ''}Node ${rt.node})`);
  if (r.selfTest) console.log(`Self-test passed in ${r.selfTest.ms} ms.`);
  console.log('Start a new Copilot CLI session and run /env to confirm it is loaded.');
}

/** @param {boolean} asJson */
function hookStatus(asJson) {
  const s = lifecycle.hookStatus({ root: ROOT, copilotHome: COPILOT_DIR, checkRuntime: true, selfTest: true });
  if (asJson) {
    console.log(JSON.stringify(s, null, 2));
  } else {
    console.log(`Hook:       ${s.state} — ${s.reason}`);
    const rc = s.runtimeCheck;
    if (rc) console.log(`Runtime:    ${rc.path}${rc.ok ? ` (Node ${rc.node || '?'}${rc.electron ? `, Electron ${rc.electron}` : ''})` : ` (${rc.error || 'not usable'})`}`);
    else if (s.runtime) console.log(`Runtime:    ${s.runtime.path}`);
    else if (s.state !== 'missing') console.log('Runtime:    none (bash hook)');
    console.log(`Hard stops: ${s.hardStopsOn ? 'on' : 'off'}`);
    if (s.selfTest) console.log(`Self-test: ${s.selfTest.ok ? `passed in ${s.selfTest.ms} ms` : `failed: ${s.selfTest.error}`}`);
    if (s.errorText) console.log(`Last error: ${s.errorText}`);
  }
  if (!s.working) process.exitCode = 1;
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
  // Loaded here: install-hook and hook-status must work on a Node.js without node:sqlite.
  const { getSummary, computeStatus } = require('../usage');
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
    case 'hook-status':
      hookStatus(rest.includes('--json'));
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
