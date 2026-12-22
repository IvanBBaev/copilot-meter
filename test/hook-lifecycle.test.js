'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { ROOT, tempDir, hookHome } = require('./helpers');
const lifecycle = require('../hook-lifecycle');

const BUNDLED_SCRIPT = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8');
const BUNDLED_VERSION = lifecycle.scriptVersion(BUNDLED_SCRIPT);
const install = (/** @type {string} */ home) => lifecycle.installHook({ root: ROOT, copilotHome: home, platform: 'darwin', requiredBins: [] });
const status = (/** @type {string} */ home, now = Math.floor(Date.now() / 1000)) => lifecycle.hookStatus({ root: ROOT, copilotHome: home, now });

test('the bundled hook declares a version', () => {
  assert.ok(BUNDLED_VERSION >= 3);
});

test('install copies the script (executable) and the registration, and reports ok', () => {
  const home = tempDir();
  const r = install(home);
  assert.equal(r.ok, true, r.message);
  const p = lifecycle.hookPaths(home);
  assert.equal(fs.readFileSync(p.script, 'utf8'), BUNDLED_SCRIPT);
  assert.ok(fs.statSync(p.script).mode & 0o100, 'script is executable');
  assert.deepEqual(JSON.parse(fs.readFileSync(p.json, 'utf8')), JSON.parse(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.json'), 'utf8')));
  assert.deepEqual(fs.readdirSync(p.dir).filter((f) => f.endsWith('.tmp')), [], 'no temp files left');
  const s = status(home);
  assert.equal(s.state, 'ok');
  assert.equal(s.working, true);
  assert.equal(s.installedVersion, BUNDLED_VERSION);
});

test('install keeps state/ and config.env; update replaces an outdated script', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.mkdirSync(p.state, { recursive: true });
  fs.writeFileSync(path.join(p.state, 'month-2026-12'), '50\n');
  fs.writeFileSync(p.config, 'TOKEN_ALERT_HARD_STOP=1\n');
  fs.writeFileSync(p.script, BUNDLED_SCRIPT.replace(/^HOOK_VERSION=\d+$/m, 'HOOK_VERSION=2'), { mode: 0o755 });
  assert.equal(status(home).state, 'outdated');
  assert.match(status(home).reason, /version 2; this extension ships version/);
  assert.equal(install(home).ok, true);
  assert.equal(status(home).state, 'ok');
  assert.equal(fs.readFileSync(p.config, 'utf8'), 'TOKEN_ALERT_HARD_STOP=1\n');
  assert.ok(fs.existsSync(path.join(p.state, 'month-2026-12')));
});

test('install refuses other platforms and missing binaries', () => {
  const home = tempDir();
  const linux = lifecycle.installHook({ root: ROOT, copilotHome: home, platform: 'linux' });
  assert.equal(linux.ok, false);
  assert.match(linux.message, /macOS only/);
  const nobin = lifecycle.installHook({ root: ROOT, copilotHome: home, platform: 'darwin', requiredBins: [path.join(home, 'no-such-sqlite3')] });
  assert.equal(nobin.ok, false);
  assert.match(nobin.message, /needs .*no-such-sqlite3/);
  assert.equal(fs.existsSync(lifecycle.hookPaths(home).json), false, 'nothing registered');
});

test('status: missing in its three forms', () => {
  const home = tempDir();
  assert.equal(status(home).state, 'missing');
  assert.equal(status(home).working, false);
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.rmSync(p.script);
  assert.equal(status(home).state, 'missing');
  assert.match(status(home).reason, /script .* is missing/);
  install(home);
  fs.rmSync(p.json);
  assert.equal(status(home).state, 'missing');
  assert.match(status(home).reason, /registers it/);
});

test('status: a script from before HOOK_VERSION, a modified script, a changed registration, no exec bit', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.script, BUNDLED_SCRIPT.replace(/^HOOK_VERSION=\d+\n/m, ''));
  assert.equal(status(home).state, 'outdated');
  assert.equal(status(home).installedVersion, 0);
  fs.writeFileSync(p.script, `${BUNDLED_SCRIPT}\n# local edit\n`);
  assert.equal(status(home).state, 'outdated');
  assert.match(status(home).reason, /differs/);
  install(home);
  const json = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  delete json.hooks.preToolUse;
  fs.writeFileSync(p.json, JSON.stringify(json));
  assert.equal(status(home).state, 'outdated');
  assert.match(status(home).reason, /registration/);
  install(home);
  fs.chmodSync(p.script, 0o644);
  assert.equal(status(home).state, 'outdated');
  assert.match(status(home).reason, /not executable/);
});

test('status: a newer installed hook is not offered for a downgrade and counts as working', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.script, BUNDLED_SCRIPT.replace(/^HOOK_VERSION=\d+$/m, `HOOK_VERSION=${BUNDLED_VERSION + 1}`));
  const s = status(home);
  assert.equal(s.state, 'newer');
  assert.equal(s.working, true);
});

test('status: failing when the last error is newer than the last successful check', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.mkdirSync(p.state, { recursive: true });
  const now = 1_800_000_000;
  fs.writeFileSync(p.lastOk, `${now - 600}\n`);
  fs.writeFileSync(p.lastError, `${now - 60}\n`);
  fs.writeFileSync(p.log, '2026-12-22 10:00:00 month 50% reached\n2026-12-22 10:01:00 error: usage query failed: database is locked\n');
  const s = status(home, now);
  assert.equal(s.state, 'failing');
  assert.equal(s.working, false);
  assert.equal(s.errorText, 'usage query failed: database is locked');
  assert.match(s.reason, /database is locked/);

  fs.writeFileSync(p.lastOk, `${now - 30}\n`);
  assert.equal(status(home, now).state, 'ok', 'a later success clears it');
  fs.writeFileSync(p.lastOk, `${now - 60}\n`);
  assert.equal(status(home, now).state, 'ok', 'same second (no-session warning of a successful check) is not a failure');
  fs.rmSync(p.lastOk);
  assert.equal(status(home, now).state, 'failing', 'error and never a success');
  assert.equal(status(home, now + lifecycle.FAILING_WINDOW_SEC + 120).state, 'ok', 'an old error alone is not "failing"');
  fs.writeFileSync(p.lastError, 'garbage\n');
  assert.equal(status(home, now).state, 'ok', 'unreadable health files are ignored');
});

test('the hook writes state/last-ok on a successful check and not when the usage query fails', () => {
  const h = hookHome();
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 1000, HARD_STOP_ASK: 0 });
  h.addUsage('sess-health-1', 5);
  const r = h.run('preToolUse', { sessionId: 'sess-health-1' });
  assert.equal(r.status, 0);
  const ok = Number(fs.readFileSync(path.join(h.state, 'last-ok'), 'utf8'));
  assert.ok(Math.abs(ok - Date.now() / 1000) < 30, 'epoch seconds');
  assert.deepEqual(fs.readdirSync(h.state).filter((f) => f.startsWith('last-ok.')), [], 'written through a temp file');

  fs.rmSync(path.join(h.state, 'last-ok'));
  fs.rmSync(h.db);
  fs.writeFileSync(h.db, 'not a database');
  h.expireCache();
  h.run('preToolUse', { sessionId: 'sess-health-1' });
  assert.equal(fs.existsSync(path.join(h.state, 'last-ok')), false);
  assert.ok(fs.existsSync(path.join(h.state, 'last-error')));

  // A copy of the hook in a hooks/ layout reads as failing through hookStatus.
  const home = h.home;
  fs.copyFileSync(path.join(ROOT, 'hook', 'token-alert.json'), lifecycle.hookPaths(home).json);
  assert.equal(lifecycle.hookStatus({ root: ROOT, copilotHome: home }).state, 'failing');
});

test('uninstall removes registration, script, state and config', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.config, 'x\n');
  assert.equal(lifecycle.uninstallHook({ copilotHome: home }).existed, true);
  assert.equal(fs.existsSync(p.json), false);
  assert.equal(fs.existsSync(p.dir), false);
  assert.equal(lifecycle.uninstallHook({ copilotHome: home }).existed, false);
});

test('CLI install-hook / uninstall-hook use the shared module and honour COPILOT_HOME', () => {
  const home = tempDir();
  const env = { ...process.env, COPILOT_HOME: home };
  const cli = path.join(ROOT, 'bin', 'cli.js');
  const i = spawnSync(process.execPath, [cli, 'install-hook'], { env, encoding: 'utf8' });
  assert.equal(i.status, 0, i.stderr);
  assert.match(i.stdout, /Installed the token-alert hook into/);
  assert.equal(status(home).state, 'ok');
  const u = spawnSync(process.execPath, [cli, 'uninstall-hook'], { env, encoding: 'utf8' });
  assert.equal(u.status, 0, u.stderr);
  assert.equal(status(home).state, 'missing');
});

test('otherInstalls finds the hook in a Copilot home that receives no config', () => {
  const a = tempDir();
  const b = tempDir();
  install(b);
  assert.deepEqual(lifecycle.otherInstalls(a, [a, b, '', b]), [path.resolve(b)]);
  assert.deepEqual(lifecycle.otherInstalls(b, [b]), []);
});

test('config.env: plain numbers only, written once, unchanged content is not rewritten', () => {
  const home = tempDir();
  const cfg = {
    monthlyBudget: 1e21, usdPerCredit: 1e-7, workdays: 21, billingCycleStartDay: 1, hookThrottleSeconds: 60,
    hookPopups: true, hookMaxEffortNotice: true, hookSessionSummary: true, hardStopEnabled: true,
    hardStopSessionCredits: 500, hardStopDailyCredits: 0, hardStopMonthlyCredits: 0, hardStopMaxEffort: false,
    hardStopAskToContinue: true, hardStopRepeatUsd: 20, hardStopFailClosed: false,
  };
  const text = lifecycle.hookConfigText(cfg, 0);
  for (const line of text.trim().split('\n')) assert.match(line, /^TOKEN_ALERT_[A-Z_]+=[0-9]+(\.[0-9]+)?$/, line);
  assert.match(text, /TOKEN_ALERT_MONTHLY_BUDGET=1000000000000000\n/);
  assert.match(text, /TOKEN_ALERT_USD_PER_CREDIT=0\.0000001\n/);

  assert.equal(lifecycle.writeHookConfigFile(home, text), 'no-hook');
  install(home);
  const p = lifecycle.hookPaths(home);
  assert.equal(lifecycle.writeHookConfigFile(home, text), 'written');
  assert.equal(fs.readFileSync(p.config, 'utf8'), text);
  assert.equal(fs.statSync(p.config).mode & 0o777, 0o600);
  const ino = fs.statSync(p.config).ino;
  assert.equal(lifecycle.writeHookConfigFile(home, text), 'unchanged');
  assert.equal(fs.statSync(p.config).ino, ino, 'not replaced');
  const paused = lifecycle.hookConfigText(cfg, 1_800_000_000);
  assert.equal(lifecycle.writeHookConfigFile(home, paused), 'written');
  assert.match(fs.readFileSync(p.config, 'utf8'), /TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=1800000000\n/);
});

test('pause file: shared value, resume to 0, missing file is null', () => {
  const dir = tempDir();
  const file = path.join(dir, 'sub', 'hard-stop-pause');
  assert.equal(lifecycle.readPause(file), null);
  lifecycle.writePause(file, 1_800_000_000.7);
  assert.equal(lifecycle.readPause(file), 1_800_000_000);
  lifecycle.writePause(file, 0);
  assert.equal(lifecycle.readPause(file), 0);
  fs.writeFileSync(file, 'junk');
  assert.equal(lifecycle.readPause(file), 0);
});
