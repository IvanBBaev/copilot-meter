'use strict';

// Install, update, removal and health of the hook (hook-lifecycle.js), always in a scratch home.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { ROOT, tempDir } = require('./helpers');
const { hookHome, waitFor, BASH_OK } = require('./hook-helpers');
const lifecycle = require('../hook-lifecycle');
const status_ = require('../status');

const unix = process.platform !== 'win32';
const NODE = { path: process.execPath, kind: /** @type {'node'} */ ('node') };
const BUNDLED_SCRIPT = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.js'), 'utf8');
const BUNDLED_VERSION = lifecycle.scriptVersion(BUNDLED_SCRIPT);
/** @param {string} home @param {{ selfTest?: boolean, format?: 'exec' | 'shell' }} [o] */
const install = (home, o = {}) => lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: NODE, selfTest: o.selfTest ?? false, format: o.format });
/** @param {string} home @param {Partial<Parameters<typeof lifecycle.hookStatus>[0]>} [o] */
const status = (home, o = {}) => lifecycle.hookStatus({ root: ROOT, copilotHome: home, now: Math.floor(Date.now() / 1000), ...o });

test('the bundled hook declares a version newer than the bash hook of 0.5.x', () => {
  assert.ok(BUNDLED_VERSION >= 4);
  assert.equal(lifecycle.scriptVersion('#!/bin/bash\nHOOK_VERSION=3\n'), 3);
  assert.equal(lifecycle.scriptVersion('no version'), 0);
});

test('install writes the hook, the runtime and an exec registration with absolute paths; reports ok', () => {
  const home = tempDir();
  const r = install(home, { selfTest: true });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.selfTest?.ok, true);
  assert.equal(r.version, BUNDLED_VERSION);
  assert.equal(r.runtime?.node, process.version);
  const p = lifecycle.hookPaths(home);
  assert.equal(fs.readFileSync(p.nodeScript, 'utf8'), BUNDLED_SCRIPT);
  assert.equal(fs.readFileSync(p.runtimeFile, 'utf8'), `${process.execPath}\nnode\n`);
  const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  assert.deepEqual(Object.keys(reg.hooks), ['preToolUse', 'postToolUse', 'agentStop', 'sessionEnd', 'subagentStart', 'subagentStop', 'userPromptSubmitted']);
  assert.equal(reg.hooks.preToolUse[0].timeoutSec, 120);
  assert.doesNotMatch(JSON.stringify(reg), /COPILOT_HOOK_DIR|\{\{/);
  if (unix) {
    assert.deepEqual(reg.hooks.preToolUse[0], { type: 'command', exec: '/bin/bash', args: [p.script, 'preToolUse'], timeoutSec: 120 });
    assert.equal(fs.readFileSync(p.script, 'utf8'), fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8'), 'the bash hook is installed next to it');
    assert.ok(fs.statSync(p.script).mode & 0o100, 'token-alert.sh is executable');
  } else {
    assert.deepEqual(reg.hooks.preToolUse[0], { type: 'command', exec: process.execPath, args: [p.nodeScript, 'preToolUse'], timeoutSec: 120 });
  }
  assert.deepEqual(fs.readdirSync(p.dir).filter((f) => f.endsWith('.tmp')), [], 'no temp files left');
  const s = status(home, { checkRuntime: true, selfTest: true });
  assert.equal(s.state, 'ok', s.reason);
  assert.equal(s.working, true);
  assert.equal(s.installedVersion, BUNDLED_VERSION);
  assert.equal(s.runtimeCheck?.ok, true);
  assert.equal(s.selfTest?.ok, true);
});

test('install keeps state/ and config.env, removes a test override file, and updates an outdated script', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.mkdirSync(p.state, { recursive: true });
  fs.writeFileSync(path.join(p.state, 'month-2026-12'), '50\n');
  fs.writeFileSync(p.config, 'TOKEN_ALERT_HARD_STOP=1\n');
  fs.writeFileSync(path.join(p.dir, lifecycle.TEST_OVERRIDES), '{"bin":"/tmp"}');
  fs.writeFileSync(p.nodeScript, BUNDLED_SCRIPT.replace(/^const HOOK_VERSION = \d+;/m, 'const HOOK_VERSION = 2;'));
  assert.equal(status(home).state, 'outdated');
  assert.match(status(home).reason, /version 2; this extension ships version/);
  assert.equal(install(home).ok, true);
  assert.equal(status(home).state, 'ok');
  assert.equal(status(home).hardStopsOn, true);
  assert.equal(fs.readFileSync(p.config, 'utf8'), 'TOKEN_ALERT_HARD_STOP=1\n');
  assert.ok(fs.existsSync(path.join(p.state, 'month-2026-12')));
  assert.equal(fs.existsSync(path.join(p.dir, lifecycle.TEST_OVERRIDES)), false, 'a real install never honours test stubs');
});

test('install without a usable runtime writes nothing', () => {
  const home = tempDir();
  const r = lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: { path: path.join(home, 'missing-node') } });
  assert.equal(r.ok, false);
  assert.match(r.message, /No runtime with node:sqlite/);
  assert.equal(fs.existsSync(lifecycle.hookPaths(home).json), false, 'nothing registered');
  assert.equal(fs.existsSync(lifecycle.hookPaths(home).dir), false);
});

test('checkRuntime: this Node has node:sqlite; a missing or relative path is refused', () => {
  const r = lifecycle.checkRuntime(NODE);
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'node');
  assert.equal(r.node, process.version);
  assert.equal(lifecycle.checkRuntime({ path: path.join(tempDir(), 'node') }).ok, false);
  assert.match(String(lifecycle.checkRuntime({ path: 'node' }).error), /absolute/);
});

test('checkRuntime: a runtime without node:sqlite is refused', { skip: !unix && 'needs a POSIX script' }, () => {
  const fake = path.join(tempDir(), 'node');
  fs.writeFileSync(fake, '#!/bin/sh\necho \'{"node":"v12.22.0","electron":null,"sqlite":false,"error":"no such module"}\'\n', { mode: 0o755 });
  const r = lifecycle.checkRuntime({ path: fake });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /node:sqlite is not available/);
});

test('status: missing in its forms, and the bash hook of 0.5.x is outdated', () => {
  const home = tempDir();
  assert.equal(status(home).state, 'missing');
  assert.equal(status(home).working, false);
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.rmSync(p.nodeScript);
  assert.equal(status(home).state, 'missing');
  assert.match(status(home).reason, /script .* is missing/);
  install(home);
  fs.rmSync(p.json);
  assert.equal(status(home).state, 'missing');
  assert.match(status(home).reason, /registers it/);

  const old = tempDir();
  const q = lifecycle.hookPaths(old);
  fs.mkdirSync(q.dir, { recursive: true });
  fs.writeFileSync(q.script, '#!/bin/bash\nHOOK_VERSION=3\n', { mode: 0o755 });
  fs.writeFileSync(q.json, JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: 'command', bash: '"$COPILOT_HOOK_DIR/token-alert/token-alert.sh" preToolUse' }] } }));
  const s = status(old);
  assert.equal(s.state, 'outdated');
  assert.equal(s.installedVersion, 3);
  assert.equal(s.impl, 'bash');
  assert.match(s.reason, /version 3; this extension ships version/);
});

test('status: a modified script, a changed registration, $COPILOT_HOOK_DIR, no runtime, no exec bit', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.nodeScript, BUNDLED_SCRIPT.replace(/^const HOOK_VERSION = \d+;\n/m, ''));
  assert.equal(status(home).state, 'outdated');
  assert.equal(status(home).installedVersion, 0);
  fs.writeFileSync(p.nodeScript, `${BUNDLED_SCRIPT}\n// local edit\n`);
  assert.equal(status(home).state, 'outdated');
  assert.match(status(home).reason, /differs/);
  install(home);
  const json = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  delete json.hooks.preToolUse;
  fs.writeFileSync(p.json, JSON.stringify(json));
  assert.equal(status(home).state, 'outdated');
  assert.match(status(home).reason, /registration/);
  fs.writeFileSync(p.json, JSON.stringify({ version: 1, hooks: { preToolUse: [{ bash: '"$COPILOT_HOOK_DIR/x" preToolUse' }] } }));
  assert.match(status(home).reason, /COPILOT_HOOK_DIR/);
  install(home);
  fs.rmSync(p.runtimeFile);
  if (unix) assert.equal(status(home).impl, 'bash', 'no runtime: the bash hook runs');
  else assert.match(status(home).reason, /No runtime is recorded/);
  install(home);
  fs.writeFileSync(p.runtimeFile, `${path.join(home, 'gone', 'node')}\nnode\n`);
  const gone = status(home);
  assert.equal(gone.state, 'outdated', 'the registration still fits on POSIX, the runtime does not');
  if (unix) assert.match(gone.reason, /is gone, so the hook runs its bash version/);
  if (unix) {
    install(home);
    fs.chmodSync(p.script, 0o644);
    assert.match(status(home).reason, /not executable/);
  }
});

test('status: a shell registration (--shell) is accepted', () => {
  const home = tempDir();
  install(home, { format: 'shell' });
  assert.equal(status(home).state, 'ok', status(home).reason);
});

test('status: a newer installed hook is not offered for a downgrade and counts as working', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.nodeScript, BUNDLED_SCRIPT.replace(/^const HOOK_VERSION = \d+;/m, `const HOOK_VERSION = ${BUNDLED_VERSION + 1};`));
  const s = status(home);
  assert.equal(s.state, 'newer');
  assert.equal(s.working, true);
});

test('status: failing when the last error is newer than the last successful check, or the self-test fails', () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  fs.mkdirSync(p.state, { recursive: true });
  const now = 1_800_000_000;
  fs.writeFileSync(p.lastOk, `${now - 600}\n`);
  fs.writeFileSync(p.lastError, `${now - 60}\n`);
  fs.writeFileSync(p.log, '2026-12-22 10:00:00 month 50% reached\n2026-12-22 10:01:00 error: usage query failed: database is locked\r\n');
  const s = status(home, { now });
  assert.equal(s.state, 'failing');
  assert.equal(s.working, false);
  assert.equal(s.errorText, 'usage query failed: database is locked');
  assert.match(s.reason, /database is locked/);

  fs.writeFileSync(p.lastOk, `${now - 30}\n`);
  assert.equal(status(home, { now }).state, 'ok', 'a later success clears it');
  fs.writeFileSync(p.lastOk, `${now - 60}\n`);
  assert.equal(status(home, { now }).state, 'ok', 'same second (no-session warning of a successful check) is not a failure');
  fs.rmSync(p.lastOk);
  assert.equal(status(home, { now }).state, 'failing', 'error and never a success');
  assert.equal(status(home, { now: now + lifecycle.FAILING_WINDOW_SEC + 120 }).state, 'ok', 'an old error alone is not "failing"');
  fs.writeFileSync(p.lastError, 'garbage\n');
  assert.equal(status(home, { now }).state, 'ok', 'unreadable health files are ignored');

  // A runtime that exists but does not run the hook: the self-test reports it.
  install(home);
  if (unix) {
    const broken = path.join(home, 'broken-node');
    fs.writeFileSync(broken, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    fs.writeFileSync(p.runtimeFile, `${broken}\nnode\n`);
    const st = status(home, { selfTest: true });
    assert.equal(st.state, 'failing');
    assert.match(st.reason, /does not run/);
  }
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
  assert.equal(lifecycle.hookStatus({ root: ROOT, copilotHome: h.home }).state, 'failing');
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
  assert.equal(status(home).state, 'missing');
});

test('a runtime that is gone: token-alert.sh runs the bash hook instead, which still enforces the limits', { skip: !BASH_OK && 'needs /bin/bash and /usr/bin/sqlite3' }, () => {
  // Stubbed UI (hookHome), so the bash fallback can never show a real dialog.
  const h = hookHome({ impl: 'node' });
  fs.writeFileSync(h.paths.runtimeFile, '/nonexistent/node\nnode\n');
  h.addUsage('sess-gone-1', 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { sessionId: 'sess-gone-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).permissionDecision, 'deny', 'the bash fallback enforces the limit');
  assert.match(h.log(), /hook runtime not found: \/nonexistent\/node; the bash hook runs instead/);
  assert.equal(status(h.home).state, 'outdated');

  // Unreadable usage: allowed, or denied with fail-closed (first line wins, CRLF line ends).
  fs.writeFileSync(h.db, 'not a database');
  h.expireCache();
  assert.equal(h.run('preToolUse', { sessionId: 'sess-gone-1' }).stdout, '');
  fs.writeFileSync(path.join(h.hookDir, 'config.env'), 'TOKEN_ALERT_HARD_STOP=1\r\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=1\r\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=0\r\n');
  assert.equal(JSON.parse(h.run('preToolUse', { sessionId: 'sess-gone-1' }).stdout).permissionDecision, 'deny');
  assert.equal(h.run('report').status, 1);
});

test('Windows registration: the runtime runs the hook directly, paths with spaces and quotes', () => {
  const hookDir = "C:\\Users\\Ann O'Neil\\.copilot\\hooks\\token-alert";
  const code = 'C:\\Users\\Ann O\'Neil\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';
  const reg = lifecycle.buildRegistration({ root: ROOT, hookDir, runtime: { path: code, kind: 'electron' }, platform: 'win32' });
  assert.deepEqual(reg.hooks.preToolUse[0], {
    type: 'command',
    exec: code,
    args: [`${hookDir}\\token-alert.js`, 'preToolUse'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    timeoutSec: 120,
  });
  const node = lifecycle.buildRegistration({ root: ROOT, hookDir, runtime: { path: 'C:\\Program Files\\nodejs\\node.exe', kind: 'node' }, platform: 'win32' });
  assert.equal('env' in node.hooks.postToolUse[0], false);
  const shell = lifecycle.buildRegistration({ root: ROOT, hookDir, runtime: { path: code, kind: 'electron' }, platform: 'win32', format: 'shell' });
  assert.equal(
    /** @type {any} */ (shell.hooks.sessionEnd[0]).powershell,
    "$env:ELECTRON_RUN_AS_NODE = '1'; & 'C:\\Users\\Ann O''Neil\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe' 'C:\\Users\\Ann O''Neil\\.copilot\\hooks\\token-alert\\token-alert.js' sessionEnd",
  );
});

test('POSIX shell registration quotes the token-alert.sh path and execs bash', () => {
  const reg = lifecycle.buildRegistration({ root: ROOT, hookDir: "/Users/a b/it's/hooks/token-alert", platform: 'darwin', format: 'shell' });
  const cmd = /** @type {any} */ (reg.hooks.preToolUse[0]).bash;
  assert.equal(cmd, "exec /bin/bash '/Users/a b/it'\\''s/hooks/token-alert/token-alert.sh' preToolUse");
  if (unix) {
    const r = spawnSync('/bin/sh', ['-c', `printf '%s|' ${cmd.replace(/^exec /, '')}`], { encoding: 'utf8' });
    assert.equal(r.stdout, "/bin/bash|/Users/a b/it's/hooks/token-alert/token-alert.sh|preToolUse|");
  }
});

test('runtime candidates: extension host first, then VS Code, then node on PATH', () => {
  const win = lifecycle.runtimeCandidates({
    platform: 'win32',
    execPath: 'C:\\VSCode\\Code.exe',
    versions: { electron: '37.0.0', node: '22.0.0' },
    env: { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', ProgramFiles: 'C:\\Program Files', PATH: 'C:\\nodejs;relative\\dir;C:\\tools' },
  });
  assert.deepEqual(win[0], { path: 'C:\\VSCode\\Code.exe', kind: 'electron' });
  assert.ok(win.some((r) => r.path === 'C:\\Users\\a\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'));
  assert.ok(win.some((r) => r.path === 'C:\\Program Files\\Microsoft VS Code\\Code.exe'));
  assert.deepEqual(win.filter((r) => r.kind === 'node').map((r) => r.path), ['C:\\nodejs\\node.exe', 'C:\\tools\\node.exe'], 'relative PATH entries are skipped');
  const mac = lifecycle.runtimeCandidates({ platform: 'darwin', execPath: '/usr/local/bin/node', versions: { node: '22.13.0' }, env: { HOME: '/Users/a', PATH: '/opt/homebrew/bin' } });
  assert.deepEqual(mac[0], { path: '/usr/local/bin/node', kind: 'node' });
  assert.ok(mac.some((r) => r.path === '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)'));
  const linux = lifecycle.runtimeCandidates({ platform: 'linux', execPath: '/usr/bin/python3', versions: { node: '22.13.0' }, env: { PATH: '/usr/bin' } });
  assert.equal(linux[0].path, '/usr/share/code/code');
  assert.equal(linux.at(-1)?.path, '/usr/bin/node');
});

test('the extension\'s own runtime: Electron run as Node inside VS Code, a snap revision becomes current', () => {
  assert.deepEqual(lifecycle.ownRuntime(), { path: process.execPath, kind: process.versions.electron ? 'electron' : 'node' });
  assert.equal(lifecycle.stableRuntimePath('/snap/code/123/usr/share/code/code', 'darwin'), '/snap/code/123/usr/share/code/code');
  // /snap/code/current does not exist here, so the path is kept.
  assert.equal(lifecycle.stableRuntimePath('/snap/code/123/usr/share/code/code', 'linux'), '/snap/code/123/usr/share/code/code');
});

test('CLI install-hook / hook-status / uninstall-hook use the shared module and honour COPILOT_HOME', () => {
  const home = tempDir();
  const env = { ...process.env, COPILOT_HOME: home };
  const cli = path.join(ROOT, 'bin', 'cli.js');
  let r = spawnSync(process.execPath, [cli, 'install-hook', '--runtime', process.execPath], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Installed the token-alert hook/);
  assert.match(r.stdout, /Self-test passed/);
  assert.equal(status(home).state, 'ok');
  r = spawnSync(process.execPath, [cli, 'hook-status', '--json'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).state, 'ok');
  r = spawnSync(process.execPath, [cli, 'hook-status'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /Self-test: passed/);
  r = spawnSync(process.execPath, [cli, 'install-hook', '--runtime', 'node'], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  r = spawnSync(process.execPath, [cli, 'uninstall-hook'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Removed/);
  assert.equal(status(home).state, 'missing');
  r = spawnSync(process.execPath, [cli, 'hook-status'], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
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
  if (unix) assert.equal(fs.statSync(p.config).mode & 0o777, 0o600);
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

// --- The two implementations -----------------------------------------------------------------

const BUNDLED_BASH_SCRIPT = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8');
/** @param {string} home @param {string} [runtimePath] */
const installNode = (home, runtimePath = process.execPath) =>
  lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: { path: runtimePath, kind: 'node' }, selfTest: false });
/** @param {string} home */
const installBash = (home) => lifecycle.installHook({ root: ROOT, copilotHome: home, impl: 'bash', selfTest: false, requiredBins: [] });
const bashOnly = { skip: BASH_OK ? false : 'the bash hook needs /bin/bash and /usr/bin/sqlite3' };

test('both hook scripts declare the same version', () => {
  assert.equal(lifecycle.scriptVersion(BUNDLED_BASH_SCRIPT), BUNDLED_VERSION);
  assert.equal(BUNDLED_VERSION, 4);
});

test('install --node: both scripts, a recorded runtime, status ok with impl and nodePath', { skip: !unix && 'POSIX layout' }, () => {
  const home = tempDir();
  const r = installNode(home);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.impl, 'node');
  assert.equal(r.nodePath, process.execPath);
  assert.match(r.message, /Node\.js hook, run with /);
  const p = lifecycle.hookPaths(home);
  assert.equal(fs.readFileSync(p.nodeScript, 'utf8'), BUNDLED_SCRIPT);
  assert.equal(fs.readFileSync(p.script, 'utf8'), BUNDLED_BASH_SCRIPT, 'the bash script is the fallback');
  const s = status(home);
  assert.equal(s.state, 'ok', s.reason);
  assert.equal(s.impl, 'node');
  assert.equal(s.nodePath, process.execPath);
  assert.match(s.reason, /version 4, Node\.js/);
});

test('the registered command runs the Node.js hook; SIGTERM reaches it through token-alert.sh', { skip: !unix && 'POSIX signals' }, async () => {
  const h = hookHome({ impl: 'node' });
  assert.equal(h.registration.hooks.preToolUse[0].exec, '/bin/bash');
  h.addUsage('sess-reg-1', 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { sessionId: 'sess-reg-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).permissionDecision, 'deny');
  assert.ok(fs.existsSync(path.join(h.state, 'sess-sess-reg-1.json')), 'the Node.js hook ran (its incremental totals)');

  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  fs.rmSync(path.join(h.state, 'hard-sess-reg-1'));
  const run = h.start('preToolUse', { sessionId: 'sess-reg-1' }, { STUB_SLEEP: '20' });
  await waitFor(() => h.dialogs() > 0, 'the dialog to open');
  run.child.kill('SIGTERM');
  const done = await run.done;
  assert.match(done.stdout, /The user chose Stop/);
  assert.equal(fs.existsSync(path.join(h.state, 'ask-day.lock')), false);
});

test('keep (the extension\'s update) keeps a recorded runtime that works, and replaces one that is gone', { skip: !unix && 'symlinks' }, () => {
  const home = tempDir();
  const dir = tempDir();
  const other = path.join(dir, 'node');
  fs.symlinkSync(process.execPath, other);
  assert.equal(installNode(home, other).ok, true);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.nodeScript, BUNDLED_SCRIPT.replace(/^const HOOK_VERSION = \d+;$/m, 'const HOOK_VERSION = 3;'));
  assert.match(status(home).reason, /version 3; this extension ships version/);
  const keep = lifecycle.installHook({ root: ROOT, copilotHome: home, impl: 'keep', runtime: NODE, selfTest: false });
  assert.equal(keep.ok, true, keep.message);
  assert.equal(status(home).state, 'ok');
  assert.equal(status(home).nodePath, other, 'the runtime chosen with the CLI stays');

  fs.rmSync(other);
  assert.match(status(home).reason, /is gone/);
  const again = lifecycle.installHook({ root: ROOT, copilotHome: home, impl: 'keep', runtime: NODE, selfTest: false });
  assert.equal(again.ok, true, again.message);
  assert.equal(status(home).nodePath, process.execPath);
  assert.equal(status(home).state, 'ok');
});

test('switching between bash and Node.js keeps state/ and config.env', { ...bashOnly }, () => {
  const home = tempDir();
  assert.equal(installBash(home).impl, 'bash');
  const p = lifecycle.hookPaths(home);
  fs.mkdirSync(p.state, { recursive: true });
  fs.writeFileSync(path.join(p.state, 'stopped-sess-1'), '');
  fs.writeFileSync(p.config, 'TOKEN_ALERT_HARD_STOP=1\n');
  assert.equal(status(home).impl, 'bash');
  assert.equal(status(home).state, 'ok', status(home).reason);
  assert.equal(fs.existsSync(p.runtimeFile), false);
  assert.equal(installNode(home).ok, true);
  assert.equal(status(home).impl, 'node');
  assert.ok(fs.existsSync(path.join(p.state, 'stopped-sess-1')));
  assert.equal(installBash(home).impl, 'bash');
  assert.equal(fs.existsSync(p.runtimeFile), false, 'the bash hook records no runtime');
  assert.equal(status(home).state, 'ok');
  assert.ok(fs.existsSync(path.join(p.state, 'stopped-sess-1')));
  assert.equal(fs.readFileSync(p.config, 'utf8'), 'TOKEN_ALERT_HARD_STOP=1\n');
});

test('install --bash refuses Windows and a missing sqlite3', () => {
  const home = tempDir();
  const win = lifecycle.installHook({ root: ROOT, copilotHome: home, impl: 'bash', platform: 'win32', selfTest: false });
  assert.equal(win.ok, false);
  assert.match(win.message, /does not run on Windows/);
  const nobin = lifecycle.installHook({ root: ROOT, copilotHome: home, impl: 'bash', requiredBins: [path.join(home, 'no-such-sqlite3')], selfTest: false });
  assert.equal(nobin.ok, false);
  assert.match(nobin.message, /needs .*no-such-sqlite3/);
  assert.equal(fs.existsSync(lifecycle.hookPaths(home).json), false, 'nothing registered');
});

test('status of the Node.js hook: modified script, newer script, changed registration, broken bash fallback', { skip: !unix && 'POSIX layout' }, () => {
  const home = tempDir();
  installNode(home);
  const p = lifecycle.hookPaths(home);
  fs.writeFileSync(p.nodeScript, `${BUNDLED_SCRIPT}\n// local edit\n`);
  assert.match(status(home).reason, /differs/);
  fs.writeFileSync(p.nodeScript, BUNDLED_SCRIPT.replace(/^const HOOK_VERSION = \d+;$/m, `const HOOK_VERSION = ${BUNDLED_VERSION + 1};`));
  assert.equal(status(home).state, 'newer');
  installNode(home);
  const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  delete reg.hooks.subagentStart;
  fs.writeFileSync(p.json, JSON.stringify(reg));
  assert.match(status(home).reason, /registration/);
  installNode(home);
  fs.writeFileSync(p.script, `${BUNDLED_BASH_SCRIPT}\n# edit\n`, { mode: 0o755 });
  assert.match(status(home).reason, /bash fallback/);
  installNode(home);
  fs.rmSync(p.nodeScript);
  assert.equal(status(home).state, 'missing');
});

test('a runtime path with spaces and quotes runs; a runtime without node:sqlite is refused', { skip: !unix && 'POSIX scripts' }, () => {
  const h = hookHome({ impl: 'node' });
  const dir = path.join(tempDir(), "it's a dir");
  fs.mkdirSync(dir);
  const odd = path.join(dir, 'node');
  fs.symlinkSync(process.execPath, odd);
  fs.writeFileSync(h.paths.runtimeFile, `${odd}\nnode\n`);
  assert.equal(status(h.home).nodePath, odd);
  assert.equal(status(h.home).state, 'ok', status(h.home).reason);
  h.addUsage('sess-q-1', 5);
  const r = h.run('postToolUse', { sessionId: 'sess-q-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(h.state, 'sess-sess-q-1.json')), 'the Node.js hook ran');

  const old = path.join(dir, 'node16');
  fs.writeFileSync(old, '#!/bin/sh\necho \'{"node":"v16.20.2","electron":null,"sqlite":false,"error":"no such module"}\'\n', { mode: 0o755 });
  const refused = installNode(tempDir(), old);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /No runtime with node:sqlite .*node:sqlite is not available/);
  assert.equal(installNode(tempDir(), 'node').ok, false, 'a bare name is not recorded');
});

test('CLI: install-hook installs the Node.js hook, --bash the bash one', { skip: !unix && 'the bash hook' }, () => {
  const home = tempDir();
  const env = { ...process.env, COPILOT_HOME: home };
  const cli = path.join(ROOT, 'bin', 'cli.js');
  const n = spawnSync(process.execPath, [cli, 'install-hook', '--runtime', process.execPath], { env, encoding: 'utf8' });
  assert.equal(n.status, 0, n.stderr);
  assert.match(n.stdout, /Node\.js hook, run with /);
  assert.equal(status(home).impl, 'node');
  assert.equal(status(home).nodePath, process.execPath);
  if (BASH_OK) {
    const b = spawnSync(process.execPath, [cli, 'install-hook', '--bash'], { env, encoding: 'utf8' });
    assert.equal(b.status, 0, b.stderr);
    assert.match(b.stdout, /bash hook/);
    assert.equal(status(home).impl, 'bash');
    assert.equal(status(home).state, 'ok');
  }
  const bad = spawnSync(process.execPath, [cli, 'install-hook', '--python'], { env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown option/);
});

// Copilot CLI (1.0.125, observed) denies a preToolUse call whose command cannot start or exits
// non-zero; a hook timeout and exit 0 without output allow it.

test('status: a registration whose launcher is gone blocks every tool call (macOS): failing, offered for reinstall', { skip: !unix && 'POSIX registration' }, () => {
  const home = tempDir();
  assert.equal(install(home).ok, true);
  const p = lifecycle.hookPaths(home);
  fs.rmSync(p.script);
  const s = status(home, { platform: 'darwin' });
  assert.equal(s.state, 'failing');
  assert.equal(s.blocking, true);
  assert.equal(s.working, false);
  assert.match(s.reason, /token-alert\.sh, is missing\. Copilot CLI blocks every tool call until the hook is installed again or removed/);
  assert.deepEqual(status_.hookProblem(s, [], home), { level: 'error', text: s.reason, fix: 'install' });
  // The shell form names the same launcher.
  assert.equal(install(home, { format: 'shell' }).ok, true);
  fs.rmSync(p.script);
  assert.equal(status(home, { platform: 'darwin' }).blocking, true);
  assert.equal(install(home).ok, true);
  assert.equal(status(home).state, 'ok', 'installing again fixes it');
  assert.equal(status(home).blocking, false);
});

test('status: a registered exec that is gone blocks every tool call (simulated win32)', () => {
  const home = tempDir();
  const dir = tempDir();
  const exe = path.join(dir, 'node.exe');
  const link = () => (unix ? fs.symlinkSync(process.execPath, exe) : fs.copyFileSync(process.execPath, exe));
  link();
  const r = lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: { path: exe, kind: 'node' }, platform: 'win32', selfTest: false });
  assert.equal(r.ok, true, r.message);
  const p = lifecycle.hookPaths(home);
  // On a POSIX test machine the win32 paths written have backslashes: name the real files instead.
  const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  assert.equal(reg.hooks.preToolUse[0].exec, exe);
  for (const entries of Object.values(reg.hooks)) entries[0].args[0] = p.nodeScript;
  fs.writeFileSync(p.json, JSON.stringify(reg));
  assert.equal(status(home, { platform: 'win32' }).blocking, false);
  fs.rmSync(exe);
  const s = status(home, { platform: 'win32' });
  assert.equal(s.state, 'failing');
  assert.equal(s.blocking, true);
  assert.match(s.reason, /node\.exe, is missing or not executable\. Copilot CLI blocks every tool call/);
  // The script it is given, read from the registration on disk.
  link();
  fs.rmSync(p.nodeScript);
  assert.match(status(home, { platform: 'win32' }).reason, /token-alert\.js, is missing\. Copilot CLI blocks/);
  // A registration this version would not write is still checked by the paths it names.
  fs.writeFileSync(p.json, JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: 'command', exec: path.join(dir, 'gone.exe'), args: [], timeoutSec: 120 }] } }));
  assert.equal(status(home, { platform: 'win32' }).blocking, true);
});

test('status: a recorded runtime that is gone behind a working launcher does not block (macOS): outdated', { skip: !unix && 'POSIX registration' }, () => {
  const home = tempDir();
  const dir = tempDir();
  const other = path.join(dir, 'node');
  fs.symlinkSync(process.execPath, other);
  assert.equal(installNode(home, other).ok, true);
  fs.rmSync(other);
  const s = status(home, { platform: 'darwin' });
  assert.equal(s.state, 'outdated');
  assert.equal(s.blocking, false);
  assert.match(s.reason, /is gone, so the hook runs its bash version/);
  assert.equal(status_.hookProblem(s, [], home)?.fix, 'update');
});

test('a recorded runtime that fails to start: token-alert.sh exits 0 and runs the bash hook on the same payload', { skip: !BASH_OK && 'needs /bin/bash and /usr/bin/sqlite3' }, () => {
  const h = hookHome({ impl: 'node' });
  const broken = path.join(h.home, 'broken-node');
  fs.writeFileSync(broken, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  fs.writeFileSync(h.paths.runtimeFile, `${broken}\nnode\n`);
  h.addUsage('sess-fail-1', 5);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const under = h.run('preToolUse', { sessionId: 'sess-fail-1' });
  assert.deepEqual([under.status, under.stdout], [0, ''], 'under the limit: allowed');
  assert.match(h.log(), /hook runtime failed: .*broken-node \(exit status 3\); the bash hook ran instead/);
  h.addUsage('sess-fail-1', 500);
  h.expireCache();
  const over = h.run('preToolUse', { sessionId: 'sess-fail-1' });
  assert.equal(over.status, 0);
  assert.equal(JSON.parse(over.stdout).permissionDecision, 'deny', 'the bash hook read the payload the runtime was given');
  const s = status(h.home);
  assert.equal(s.state, 'outdated');
  assert.equal(s.blocking, false);
  assert.match(s.reason, /failed to run the hook .* the bash version ran instead/);
  assert.equal(h.log().match(/hook runtime failed/g)?.length, 1, 'logged once an hour');

  // Unreadable usage: allowed; denied only with fail-closed.
  fs.writeFileSync(h.db, 'not a database');
  h.expireCache();
  assert.deepEqual([h.run('preToolUse', { sessionId: 'sess-fail-1' }).status, h.run('preToolUse', { sessionId: 'sess-fail-1' }).stdout], [0, '']);
  h.config({ HARD_STOP: 1, HARD_STOP_FAIL_CLOSED: 1 });
  h.expireCache();
  const closed = h.run('preToolUse', { sessionId: 'sess-fail-1' });
  assert.equal(closed.status, 0);
  assert.equal(JSON.parse(closed.stdout).permissionDecision, 'deny');

  // Installing again forgets the failure.
  assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: h.home, runtime: NODE, selfTest: false }).ok, true);
  assert.equal(fs.existsSync(path.join(h.state, 'runtime-failed')), false);
});

test('the hook\'s own dialog deadline stays below the preToolUse timeoutSec (a hook timeout allows the call)', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.json'), 'utf8'));
  const timeoutSec = reg.hooks.preToolUse[0].timeoutSec;
  const { settings: read } = require('../hook/token-alert');
  const ask = (/** @type {string} */ v) => read({}, { TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT: v }).askTimeout;
  const maxAsk = ask('90');
  assert.equal(maxAsk, 90);
  for (const v of ['91', '1000', '1e9']) assert.ok(ask(v) <= maxAsk, `${v} is not accepted as is`);
  const sh = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.js'), 'utf8');
  const budgetJs = Number(/^const HOOK_BUDGET_SEC = (\d+);/m.exec(js)?.[1]);
  const budgetSh = Number(/^HOOK_BUDGET_SEC=(\d+)/m.exec(sh)?.[1]);
  assert.equal(Number(/int HARD_ASK_TIMEOUT 60 5 (\d+)/.exec(sh)?.[1]), maxAsk, 'same maximum in both');
  assert.equal(budgetSh, budgetJs);
  // A dialog opens only while budget - elapsed > askTimeout, and is killed askTimeout + 5 s after
  // it opened: it is gone before budget + 5 s.
  assert.match(js, /if \(!\(HOOK_BUDGET_SEC - this\.elapsed\(\) > cfg\.askTimeout\)\)/);
  assert.match(js, /\(cfg\.askTimeout \+ 5\) \* 1000/);
  assert.match(sh, /\(\( HOOK_BUDGET_SEC - SECONDS > HARD_ASK_TIMEOUT \)\) \|\| deny/);
  assert.match(sh, /sleep \$\(\( HARD_ASK_TIMEOUT \+ 5 \)\)/);
  assert.ok(budgetJs + 5 <= timeoutSec - 5, `${budgetJs} + 5 s leaves a margin below ${timeoutSec} s`);
  assert.ok(maxAsk + 10 < budgetJs, 'the longest dialog fits into the budget');
});
