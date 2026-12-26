#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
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
 *   copilot-meter report [--period P] [--by G] [--since YYYY-MM-DD] [--json] [--verbose]
 *                                  cost summary, or a period broken down by model, repo, effort, day or session
 *   copilot-meter doctor [--json]  check the environment, the session store, the hook and config.env
 *   copilot-meter watch [--interval N]
 *                                  a live line: session, today, month, burn rate, every N seconds
 */

const fs = require('fs');
const path = require('path');
const lifecycle = require('../hook-lifecycle');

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
                                 (the Node.js hook, run with this Node.js when it has node:sqlite,
                                 else with VS Code's runtime or another node found on PATH)
      --runtime <path>           Run the hook with this Node (>= 22.13) or VS Code executable
      --bash                     Install the bash hook instead (macOS, Linux; needs no Node.js)
      --shell                    Windows: register a PowerShell command even when PowerShell 7
                                 is not found (the default when it is, and on macOS and Linux)
  copilot-meter uninstall-hook   Remove the hook
  copilot-meter hook-status [--json]  Check that the hook is installed, current and runs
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
  copilot-meter doctor [--json]  Check Node.js, node:sqlite, the dialog programs, the session store,
                                 the hook and config.env; exits with 1 when something is broken
  copilot-meter watch [--interval N]
                                 Print a live line (session, today, month, last hour) every N
                                 seconds (default 10, 1 to 3600); Ctrl-C stops
  copilot-meter --version

The hook warns when budget thresholds are crossed (in VS Code when the extension is installed) and can enforce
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
    format: args.includes('--shell') ? 'shell' : undefined,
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
  if (r.leftover) console.log(r.leftover);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  // Before anything runs: asking how a command works must not install or remove the hook.
  if (['install-hook', 'uninstall-hook', 'hook-status', 'report', 'doctor', 'watch'].includes(cmd) && (rest.includes('--help') || rest.includes('-h'))) return help();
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
    // Loaded per command: install-hook and hook-status must work on a Node.js without node:sqlite.
    case 'report':
      process.exitCode = await require('../cli-report').runReport(rest, { db: DB, configFile: CONFIG_FILE });
      break;
    case 'doctor':
      process.exitCode = await require('../cli-doctor').runDoctor(rest, { root: ROOT, copilotHome: COPILOT_DIR });
      break;
    case 'watch':
      process.exitCode = await require('../cli-watch').runWatch(rest, { db: DB, configFile: CONFIG_FILE });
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
