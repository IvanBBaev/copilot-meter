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

// --- The Node.js implementation ------------------------------------------------------------

const BUNDLED_NODE_SCRIPT = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.js'), 'utf8');
const installNode = (/** @type {string} */ home, nodePath = process.execPath) =>
  lifecycle.installHook({ root: ROOT, copilotHome: home, platform: 'darwin', requiredBins: [], impl: 'node', nodePath });
const darwinOnly = { skip: process.platform === 'darwin' ? false : 'the token-alert hook runs on macOS only' };

/**
 * Runs the command Copilot CLI would run for `event`, from the installed registration, with bash.
 * @param {ReturnType<typeof hookHome>} h @param {string} event @param {object} payload @param {Record<string, string>} [env]
 */
function runRegistered(h, event, payload, env = {}) {
  const reg = JSON.parse(fs.readFileSync(lifecycle.hookPaths(h.home).json, 'utf8'));
  const cmd = reg.hooks[event][0].bash;
  const r = spawnSync('/bin/bash', ['-c', cmd], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 60000,
    env: { ...h.env(env), COPILOT_HOOK_DIR: lifecycle.hookPaths(h.home).hooksDir },
  });
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr };
}

test('both hook scripts declare the same version', () => {
  assert.equal(lifecycle.scriptVersion(BUNDLED_NODE_SCRIPT), BUNDLED_VERSION);
  assert.equal(BUNDLED_VERSION, 4);
});

test('install --node: both scripts, a registration that records the absolute node, status ok', () => {
  const home = tempDir();
  const r = installNode(home);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.impl, 'node');
  assert.match(r.message, /Node\.js hook, run with /);
  const p = lifecycle.hookPaths(home);
  assert.equal(fs.readFileSync(p.nodeScript, 'utf8'), BUNDLED_NODE_SCRIPT);
  assert.equal(fs.readFileSync(p.script, 'utf8'), BUNDLED_SCRIPT, 'the bash script is the fallback');
  const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  assert.deepEqual(Object.keys(reg.hooks), Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.json'), 'utf8')).hooks));
  for (const [event, [h]] of Object.entries(reg.hooks)) {
    assert.ok(h.bash.includes(`exec ${lifecycle.shellQuote(process.execPath)} "$COPILOT_HOOK_DIR/token-alert/token-alert.js" ${event};`), h.bash);
  }
  const s = status(home);
  assert.equal(s.state, 'ok', s.reason);
  assert.equal(s.impl, 'node');
  assert.equal(s.nodePath, process.execPath);
  assert.equal(s.installedVersion, BUNDLED_VERSION);
});

test('the registered Node.js command runs the hook; SIGTERM reaches node (exec)', { ...darwinOnly }, async () => {
  const h = hookHome({ impl: 'node' });
  assert.equal(installNode(h.home).ok, true);
  h.addUsage('sess-reg-1', 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = runRegistered(h, 'preToolUse', { sessionId: 'sess-reg-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).permissionDecision, 'deny');

  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  fs.rmSync(path.join(h.state, 'hard-sess-reg-1'));
  const reg = JSON.parse(fs.readFileSync(lifecycle.hookPaths(h.home).json, 'utf8'));
  const { spawn } = require('child_process');
  const child = spawn('/bin/bash', ['-c', reg.hooks.preToolUse[0].bash], {
    env: { ...h.env({ STUB_SLEEP: '20' }), COPILOT_HOOK_DIR: lifecycle.hookPaths(h.home).hooksDir },
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stdin.end(JSON.stringify({ sessionId: 'sess-reg-1' }));
  await new Promise((res) => setTimeout(res, 1500));
  child.kill('SIGTERM');
  await new Promise((res) => child.on('close', res));
  assert.match(out, /The user chose Stop/);
  assert.equal(fs.existsSync(path.join(h.state, 'ask-day.lock')), false);
});

test('a node binary that is gone: the registration falls back to bash, status says reinstall, keep installs bash', { ...darwinOnly }, () => {
  const h = hookHome({ impl: 'node' });
  const dir = tempDir();
  const fake = path.join(dir, 'node');
  fs.symlinkSync(process.execPath, fake);
  assert.equal(installNode(h.home, fake).ok, true);
  assert.equal(status(h.home).state, 'ok');
  fs.rmSync(fake);
  const s = status(h.home);
  assert.equal(s.state, 'outdated');
  assert.match(s.reason, /is gone, so the hook runs its bash version/);

  h.addUsage('sess-gone-1', 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = runRegistered(h, 'preToolUse', { sessionId: 'sess-gone-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).permissionDecision, 'deny', 'the bash fallback enforces the limit');

  const keep = lifecycle.installHook({ root: ROOT, copilotHome: h.home, platform: 'darwin', requiredBins: [] });
  assert.equal(keep.impl, 'bash');
  assert.equal(status(h.home).state, 'ok');
  assert.equal(status(h.home).impl, 'bash');
});

test('keep (the extension\'s update) keeps a working Node.js install', () => {
  const home = tempDir();
  installNode(home);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.nodeScript, BUNDLED_NODE_SCRIPT.replace(/^const HOOK_VERSION = \d+;$/m, 'const HOOK_VERSION = 3;'));
  assert.equal(status(home).state, 'outdated');
  assert.match(status(home).reason, /version 3; this extension ships version/);
  const r = install(home);
  assert.equal(r.impl, 'node');
  assert.equal(status(home).state, 'ok');
  assert.equal(status(home).nodePath, process.execPath);
});

test('switching between bash and Node.js keeps state/ and config.env', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.mkdirSync(p.state, { recursive: true });
  fs.writeFileSync(path.join(p.state, 'stopped-sess-1'), '');
  fs.writeFileSync(p.config, 'TOKEN_ALERT_HARD_STOP=1\n');
  assert.equal(installNode(home).ok, true);
  assert.equal(status(home).impl, 'node');
  assert.ok(fs.existsSync(path.join(p.state, 'stopped-sess-1')));
  assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, platform: 'darwin', requiredBins: [], impl: 'bash' }).impl, 'bash');
  assert.equal(status(home).impl, 'bash');
  assert.equal(status(home).state, 'ok');
  assert.ok(fs.existsSync(path.join(p.state, 'stopped-sess-1')));
  assert.equal(fs.readFileSync(p.config, 'utf8'), 'TOKEN_ALERT_HARD_STOP=1\n');
});

test('status of the Node.js hook: modified script, newer script, changed registration, broken bash fallback', () => {
  const home = tempDir();
  installNode(home);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.nodeScript, `${BUNDLED_NODE_SCRIPT}\n// local edit\n`);
  assert.match(status(home).reason, /differs/);
  fs.writeFileSync(p.nodeScript, BUNDLED_NODE_SCRIPT.replace(/^const HOOK_VERSION = \d+;$/m, `const HOOK_VERSION = ${BUNDLED_VERSION + 1};`));
  assert.equal(status(home).state, 'newer');
  installNode(home);
  const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  delete reg.hooks.subagentStart;
  fs.writeFileSync(p.json, JSON.stringify(reg));
  assert.match(status(home).reason, /registration/);
  installNode(home);
  fs.writeFileSync(p.script, `${BUNDLED_SCRIPT}\n# edit\n`, { mode: 0o755 });
  assert.match(status(home).reason, /bash fallback/);
  installNode(home);
  fs.rmSync(p.nodeScript);
  assert.equal(status(home).state, 'missing');
});

test('install --node quotes a node path with spaces and quotes, and refuses Node.js before 18', { ...darwinOnly }, () => {
  const h = hookHome({ impl: 'node' });
  const dir = path.join(tempDir(), "it's a dir");
  fs.mkdirSync(dir);
  const odd = path.join(dir, 'node');
  fs.symlinkSync(process.execPath, odd);
  assert.equal(installNode(h.home, odd).ok, true);
  assert.equal(status(h.home).nodePath, odd);
  assert.equal(status(h.home).state, 'ok');
  h.addUsage('sess-q-1', 5);
  const r = runRegistered(h, 'postToolUse', { sessionId: 'sess-q-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(h.state, 'last-ok')), 'the Node.js hook ran');

  const old = path.join(dir, 'node16');
  fs.writeFileSync(old, '#!/bin/bash\necho 16.20.2\n', { mode: 0o755 });
  const refused = installNode(tempDir(), old);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /needs Node\.js 18 or later.*version 16/);
  assert.equal(installNode(tempDir(), 'node').ok, false, 'a bare name is not recorded');
});

test('CLI: install-hook installs the Node.js hook, --bash the bash one', () => {
  const home = tempDir();
  const env = { ...process.env, COPILOT_HOME: home };
  const cli = path.join(ROOT, 'bin', 'cli.js');
  const n = spawnSync(process.execPath, [cli, 'install-hook'], { env, encoding: 'utf8' });
  assert.equal(n.status, 0, n.stderr);
  assert.match(n.stdout, /Node\.js hook, run with /);
  assert.equal(status(home).impl, 'node');
  assert.equal(status(home).nodePath, process.execPath);
  const b = spawnSync(process.execPath, [cli, 'install-hook', '--bash'], { env, encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /bash hook/);
  assert.equal(status(home).impl, 'bash');
  assert.equal(status(home).state, 'ok');
  const bad = spawnSync(process.execPath, [cli, 'install-hook', '--python'], { env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown option/);
});
