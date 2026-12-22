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
 *   copilot-meter report [--period P] [--by G] [--since YYYY-MM-DD] [--json] [--verbose]
 *                                  cost summary, or a period broken down by model, repo, effort, day or session
 *   copilot-meter doctor [--json]  check the environment, the session store, the hook and config.env
 *   copilot-meter watch [--interval N]
 *                                  a live line: session, today, month, burn rate, every N seconds
 */

const fs = require('fs');
const path = require('path');
const lifecycle = require('../hook-lifecycle');
const { runReport } = require('../cli-report');
const { runDoctor } = require('../cli-doctor');
const { runWatch } = require('../cli-watch');

const ROOT = path.join(__dirname, '..');
const COPILOT_DIR = lifecycle.defaultCopilotHome();
const { hooksDir: HOOKS_DIR, dir: HOOK_DIR, config: CONFIG_FILE } = lifecycle.hookPaths(COPILOT_DIR);
const DB = path.join(COPILOT_DIR, 'session-store.db');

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
  copilot-meter report [--json] [--verbose]
                                 Print the cost of Copilot CLI usage (last hour, today, week,
                                 billing month, forecast, last session)
  copilot-meter report [--period today|week|month|30d|all] [--by model|repo|effort|day|session]
                       [--since YYYY-MM-DD] [--json] [--verbose]
                                 A table of one period broken down by one dimension (default:
                                 --period month --by model). "month" is the billing month;
                                 --since alone reports from that day on, with --period the later
                                 start wins. --verbose adds session summaries (the start of the
                                 first prompt) and working directories, which --json leaves out
  copilot-meter doctor [--json]  Check Node.js, sqlite3, osascript, the session store, the hook and
                                 config.env; exits with 1 when something is broken
  copilot-meter watch [--interval N]
                                 Print a live line (session, today, month, last hour) every N
                                 seconds (default 10, 1 to 3600); Ctrl-C stops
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
      process.exitCode = await runReport(rest, { db: DB, configFile: CONFIG_FILE });
      break;
    case 'doctor':
      process.exitCode = await runDoctor(rest, { root: ROOT, copilotHome: COPILOT_DIR });
      break;
    case 'watch':
      process.exitCode = await runWatch(rest, { db: DB, configFile: CONFIG_FILE });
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
