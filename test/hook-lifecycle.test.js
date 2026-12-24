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

test('install writes the hook, the runtime and a shell registration with absolute paths; reports ok', () => {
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
  assert.equal(reg.hooks.userPromptSubmitted[0].timeoutSec, 120);
  assert.doesNotMatch(JSON.stringify(reg), /COPILOT_HOOK_DIR|\{\{/);
  if (unix) {
    assert.deepEqual(reg.hooks.preToolUse[0], { type: 'command', bash: `exec /bin/bash ${lifecycle.shellQuote(p.script)} preToolUse`, timeoutSec: 120 });
    assert.equal(fs.readFileSync(p.script, 'utf8'), fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8'), 'the bash hook is installed next to it');
    assert.ok(fs.statSync(p.script).mode & 0o100, 'token-alert.sh is executable');
  } else {
    assert.match(reg.hooks.preToolUse[0].powershell || reg.hooks.preToolUse[0].args.join(' '), /token-alert\.cmd'? preToolUse/);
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

  if (!unix) return; // 0.5.x ran on macOS only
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
  fs.writeFileSync(p.nodeScript, BUNDLED_SCRIPT.replace(/^const HOOK_VERSION = \d+;\r?\n/m, ''));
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
  fs.mkdirSync(p.state, { recursive: true });
  const r = lifecycle.uninstallHook({ copilotHome: home });
  assert.equal(r.existed, true);
  assert.match(r.leftover, /delete that folder once they are closed/);
  assert.equal(fs.existsSync(p.json), false);
  const left = process.platform === 'win32' ? ['token-alert.cmd', 'token-alert.js'] : ['token-alert.js', 'token-alert.sh'];
  assert.deepEqual(fs.readdirSync(p.dir).sort(), left, 'only what sessions that are still open call');
  const st = status(home);
  assert.equal(st.state, 'missing');
  assert.equal(st.installedVersion, 0);
  assert.match(st.reason, /is not installed in .*delete that folder once they are closed/);
  assert.equal(lifecycle.writeHookConfigFile(home, 'x\n'), 'no-hook');
  assert.equal(fs.existsSync(p.config), false);
  // Again: nothing to remove, and the scripts stay.
  fs.mkdirSync(p.state);
  const again = lifecycle.uninstallHook({ copilotHome: home });
  assert.deepEqual([again.existed, again.leftover], [false, r.leftover]);
  assert.deepEqual(fs.readdirSync(p.dir).sort(), left);
  // A new install replaces them.
  install(home);
  assert.equal(status(home).state, 'ok');
  // A home that never had the hook gets nothing.
  const empty = tempDir();
  assert.deepEqual(lifecycle.uninstallHook({ copilotHome: empty }), { existed: false, hooksDir: path.join(empty, 'hooks'), leftover: '' });
  assert.deepEqual(fs.readdirSync(empty), []);
});

for (const impl of /** @type {const} */ (['node', 'bash'])) {
  test(`removal (${impl} hook): a session that is still open keeps its tool calls`, { skip: impl === 'bash' && !BASH_OK && 'needs /bin/bash and /usr/bin/sqlite3' }, () => {
    const h = hookHome({ impl });
    h.addUsage('s', 500);
    h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0, HARD_STOP_FAIL_CLOSED: 1 });
    // The harness keeps the registration it read at the start, as an open session does.
    const commands = ['preToolUse', 'postToolUse', 'agentStop', 'sessionEnd', 'subagentStart', 'subagentStop', 'userPromptSubmitted'].map((e) => h.command(e));
    const [file, args] = commands[0];
    const input = JSON.stringify({ sessionId: 's', pad: 'x'.repeat(300000) });
    const run = (/** @type {string} */ f, /** @type {string[]} */ a) => spawnSync(f, a, { input, encoding: 'utf8', env: h.env() });
    assert.match(run(file, args).stdout, /deny/);
    lifecycle.uninstallHook({ copilotHome: h.home });
    for (const [f, a] of [...commands, /** @type {[string, string[]]} */ ([process.execPath, [h.paths.nodeScript, 'preToolUse']])]) {
      const r = run(f, a);
      assert.deepEqual([r.status, r.stdout, r.stderr, r.error], [0, '', '', undefined], a.join(' '));
    }
    assert.equal(fs.existsSync(h.state), false, 'nothing is written');
  });
}

test('removal on Windows leaves a launcher and a script that do nothing; in a WSL home, the shell script', (t) => {
  const home = tempDir();
  const p = lifecycle.hookPaths(home);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.json, '{}');
  lifecycle.uninstallHook({ copilotHome: home, platform: 'win32' });
  assert.deepEqual(fs.readdirSync(p.dir).sort(), ['token-alert.cmd', 'token-alert.js']);
  const cmd = fs.readFileSync(p.launcher, 'latin1');
  assert.match(cmd, /^[\r\n\x20-\x7e]*$/);
  assert.equal(/[^\r]\n/.test(cmd), false, 'CRLF');
  assert.match(cmd, /\r\nexit \/b 0\r\n$/);
  const wsl = tempDir();
  fs.mkdirSync(lifecycle.hookPaths(wsl).dir, { recursive: true });
  t.mock.method(require('../paths'), 'isWslPath', () => true);
  lifecycle.uninstallHook({ copilotHome: wsl, platform: 'win32' });
  assert.deepEqual(fs.readdirSync(lifecycle.hookPaths(wsl).dir), ['token-alert.sh']);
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

  // Unreadable usage: denied, or allowed with fail-closed off (first line wins, CRLF line ends).
  fs.writeFileSync(h.db, 'not a database');
  h.expireCache();
  assert.equal(JSON.parse(h.run('preToolUse', { sessionId: 'sess-gone-1' }).stdout).permissionDecision, 'deny');
  h.config({ HARD_STOP: 1, HARD_STOP_FAIL_CLOSED: 0 });
  assert.equal(h.run('preToolUse', { sessionId: 'sess-gone-1' }).stdout, '');
  fs.writeFileSync(path.join(h.hookDir, 'config.env'), 'TOKEN_ALERT_HARD_STOP=1\r\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=1\r\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=0\r\n');
  assert.equal(JSON.parse(h.run('preToolUse', { sessionId: 'sess-gone-1' }).stdout).permissionDecision, 'deny');
  assert.equal(h.run('report').status, 1);
});

// --- Windows. Nothing here proves how cmd.exe itself behaves, except the last test, which runs on
// Windows only; the others check the command line by construction.

/** How libuv (and so Node.js) turns an argument into a part of the Windows command line. @param {string} a */
const winArg = (a) => (a && !/[ \t"]/.test(a) ? a : `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`);
const CODE = "C:\\Users\\Ann O'Neil\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe";
/** @param {string} hookDir @param {{ path: string, kind: 'node' | 'electron' }} [runtime] @param {'exec' | 'shell'} [format] @returns {any} */
const winEntry = (hookDir, runtime = { path: CODE, kind: 'electron' }, format = 'exec') =>
  lifecycle.buildRegistration({ root: ROOT, hookDir, runtime, platform: 'win32', format }).hooks.preToolUse[0];

test('WIN-2: the Windows registration starts the launcher through cmd.exe, the runtime travels in env', () => {
  const hookDir = "C:\\Users\\Ann O'Neil\\.copilot\\hooks\\token-alert";
  const e = winEntry(hookDir);
  assert.match(e.exec, /^[A-Za-z]:\\.*\\System32\\cmd\.exe$/i);
  assert.deepEqual({ ...e, exec: '' }, {
    type: 'command',
    exec: '',
    args: ['/d', '/v:off', '/c', 'call', `${hookDir}\\token-alert.cmd`, 'preToolUse'],
    env: { TOKEN_ALERT_RUNTIME: CODE, ELECTRON_RUN_AS_NODE: '1' },
    timeoutSec: 120,
  });
  assert.deepEqual(winEntry(hookDir, { path: 'C:\\Program Files\\nodejs\\node.exe', kind: 'node' }).env, { TOKEN_ALERT_RUNTIME: 'C:\\Program Files\\nodejs\\node.exe' });
});

test('WIN-2: the cmd.exe command line holds no character cmd.exe would act on, for unusual user names', () => {
  /** @type {Array<[string, boolean]>} */
  const users = [
    ['me', true], ['Ann Lee', true], ["O'Neil", true], ['Иван', true], ['Jörg Müller', true], ['me@corp', true], ['wow!', true],
    ['R & D', true], ['a (b)', true],
    // Not quoted by the caller, or expanded by cmd.exe even inside quotes: no launcher.
    ['R&D', false], ['a(b)', false], ['100%', false], ['%PATH% x', false], ['a ^ b', false],
  ];
  for (const [user, launched] of users) {
    const hookDir = `C:\\Users\\${user}\\.copilot\\hooks\\token-alert`;
    // The runtime's path never matters: it is not on the command line.
    const e = winEntry(hookDir, { path: 'D:\\R&D %PATH% ^\\node.exe', kind: 'node' });
    if (!launched) {
      assert.deepEqual([e.exec, e.args], ['D:\\R&D %PATH% ^\\node.exe', [`${hookDir}\\token-alert.js`, 'preToolUse']], user);
      assert.equal('env' in e, false);
      continue;
    }
    const line = e.args.map(winArg).join(' ');
    const command = line.slice(line.indexOf('/c ') + 3);
    assert.match(command, /^call /, 'does not start with a quote, which cmd /c could strip');
    assert.doesNotMatch(command.replace(/"[^"]*"/g, ''), /[&|<>^%()]/, `${user}: no special character outside quotes`);
    assert.doesNotMatch(command, /[%^]/, user);
    assert.ok(command.includes(winArg(`${hookDir}\\token-alert.cmd`)));
  }
});

test('Windows: the PowerShell command runs the launcher, and pipes a runtime it starts directly', () => {
  assert.equal(
    winEntry("C:\\Users\\Ann O'Neil\\hooks", undefined, 'shell').powershell,
    "$env:TOKEN_ALERT_RUNTIME = 'C:\\Users\\Ann O''Neil\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'; $env:ELECTRON_RUN_AS_NODE = '1'; $input | & 'C:\\Users\\Ann O''Neil\\hooks\\token-alert.cmd' preToolUse; exit 0",
  );
  assert.equal(
    winEntry('C:\\R&D', { path: 'C:\\Code.exe', kind: 'electron' }, 'shell').powershell,
    "$env:ELECTRON_RUN_AS_NODE = '1'; $input | & 'C:\\Code.exe' 'C:\\R&D\\token-alert.js' preToolUse | Write-Output; exit 0",
  );
});

test('Windows: paths in the PowerShell command are single-quoted words, whatever they contain', () => {
  for (const user of ['Ann Lee', "O'Neil", 'Ann O\u2019Neil', '$env x', '$(calc) x', 'a`b', 'R & D', '100% x', 'Иван', 'a;b c', 'a"b']) {
    const hookDir = `C:\\Users\\${user}\\hooks`;
    const runtime = `C:\\Users\\${user}\\node.exe`;
    const command = winEntry(hookDir, { path: runtime, kind: 'node' }, 'shell').powershell;
    // PowerShell's rule: any of ' and U+2018-201B opens and closes; two in a row are one character.
    /** @type {string[]} */
    const words = [];
    const rest = command.replace(/['\u2018-\u201b]((?:[^'\u2018-\u201b]|(['\u2018-\u201b])\2)*)['\u2018-\u201b]/g, (/** @type {string} */ _m, /** @type {string} */ w) => {
      words.push(w.replace(/(['\u2018-\u201b])\1/g, '$1'));
      return 'WORD';
    });
    if (/\.cmd/.test(command)) {
      assert.deepEqual(words, [runtime, `${hookDir}\\token-alert.cmd`], user);
      assert.equal(rest, '$env:TOKEN_ALERT_RUNTIME = WORD; $input | & WORD preToolUse; exit 0', user);
    } else {
      assert.deepEqual(words, [runtime, `${hookDir}\\token-alert.js`], user);
      assert.equal(rest, '$input | & WORD WORD preToolUse | Write-Output; exit 0', user);
    }
  }
});

test('the self-test of a Windows PowerShell hook runs it as Copilot CLI and as VS Code Chat do', () => {
  const home = tempDir();
  assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: NODE, platform: 'win32', pwsh: true, selfTest: false }).ok, true);
  /** @type {any[]} */
  const calls = [];
  const enoent = () => ({ error: Object.assign(new Error('spawn pwsh.exe ENOENT'), { code: 'ENOENT' }), status: null });
  const missing = lifecycle.selfTest(home, { platform: 'win32', spawn: enoent });
  assert.match(String(missing.error), /PowerShell 7 \(pwsh\.exe\).*was not found/);
  assert.equal(lifecycle.selfTest(home, { platform: 'win32', spawn: (file, args, o) => { calls.push([file, args, o]); return { status: 0 }; } }).ok, true);
  assert.deepEqual(calls.map((c) => path.win32.basename(c[0])), ['pwsh.exe', 'powershell.exe']);
  for (const c of calls) assert.match(c[1].at(-1), /token-alert\.cmd' subagentStop; exit 0$/);
  assert.equal(JSON.parse(calls[1][2].input).hook_event_name, 'SubagentStop');
  let n = 0;
  const second = lifecycle.selfTest(home, { platform: 'win32', spawn: () => ({ status: n++ }) });
  assert.match(String(second.error), /exit 1 \(started as a Local agent session does\)/);
});

test('VS Code Chat takes a command from every registration but "exec"; no entry holds both kinds', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    const reg = lifecycle.buildRegistration({ root: ROOT, hookDir: '/h', runtime: NODE, platform });
    for (const [event, entries] of Object.entries(reg.hooks)) {
      assert.equal(entries.length, 1, 'one entry: the hook runs once per event');
      const e = /** @type {any} */ (entries[0]);
      assert.equal('exec' in e, false);
      assert.equal(lifecycle.vscodeCommand(e, platform), platform === 'win32' ? e.powershell : e.bash);
      assert.match(lifecycle.vscodeCommand(e, platform), new RegExp(event));
    }
  }
  assert.equal(lifecycle.vscodeCommand(winEntry('C:\\h'), 'win32'), '', 'exec only: dropped');
  assert.equal(lifecycle.vscodeCommand({ type: 'command', powershell: 'x' }, 'darwin'), '');
});

test('an exec registration of an earlier version is outdated and upgraded', { skip: !unix && 'POSIX registration' }, () => {
  const home = tempDir();
  install(home);
  const p = lifecycle.hookPaths(home);
  const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
  for (const [event, entries] of Object.entries(reg.hooks)) entries[0] = { type: 'command', exec: '/bin/bash', args: [p.script, event], timeoutSec: entries[0].timeoutSec };
  fs.writeFileSync(p.json, JSON.stringify(reg));
  const s = status(home);
  assert.equal(s.state, 'outdated');
  assert.equal(s.blocking, false);
  assert.match(s.reason, /"exec", which Local agent sessions in VS Code ignore/);
  fs.renameSync(p.script, `${p.script}.bak`);
  assert.equal(status(home).blocking, true, 'its launcher is still checked');
  assert.equal(install(home).ok, true);
  assert.equal(status(home).state, 'ok');
});

test('Windows: PowerShell 7 decides between a PowerShell and an exec registration', () => {
  for (const pwsh of [true, false]) {
    withWindowsInstall(({ home, p }) => {
      const e = JSON.parse(fs.readFileSync(p.json, 'utf8')).hooks.preToolUse[0];
      assert.equal('powershell' in e, pwsh);
      const now = status(home, { platform: 'win32', pwsh });
      assert.equal(now.state, 'ok', now.reason);
      assert.equal(/Local agent sessions in VS Code the hook runs only before tool calls/.test(now.reason), !pwsh);
      const changed = status(home, { platform: 'win32', pwsh: !pwsh });
      assert.equal(changed.state, 'outdated');
      assert.match(changed.reason, pwsh ? /can block every tool call/ : /Local agent sessions in VS Code ignore/);
    }, pwsh);
  }
});

test('Windows without PowerShell 7: a second preToolUse entry that only the Local agent of VS Code runs', () => {
  for (const [hookDir, kind] of /** @type {const} */ ([['C:\\Users\\Ivan B\\hooks', 'electron'], ['C:\\R&D\\hooks', 'node'], ["C:\\it's 100%\\\u0418\u0432\u0430\u043d $x `y`", 'node']])) {
    const opts = { root: ROOT, hookDir, runtime: { path: 'D:\\bin\\rt.exe', kind }, platform: 'win32' };
    const exec = /** @type {Record<string, any[]>} */ (lifecycle.buildRegistration({ ...opts, format: 'exec' }).hooks);
    const shell = /** @type {Record<string, any[]>} */ (lifecycle.buildRegistration(opts).hooks);
    for (const [event, entries] of Object.entries(exec)) {
      assert.equal(entries.length, event === 'preToolUse' ? 2 : 1, event);
      assert.deepEqual(['exec' in entries[0], 'matcher' in entries[0], lifecycle.vscodeCommand(entries[0], 'win32')], [true, false, ''], 'for Copilot CLI alone');
    }
    const only = exec.preToolUse[1];
    // Copilot CLI refuses "exec" next to a shell key, and runs a "windows" command itself.
    assert.deepEqual(only, { type: 'command', matcher: lifecycle.VSCODE_ONLY, powershell: `$env:TOKEN_ALERT_CHAT_STOP_EXPIRES = '1'; ${shell.preToolUse[0].powershell}`, timeoutSec: 120 });
    assert.equal(JSON.stringify([exec, shell]).split('TOKEN_ALERT_CHAT_STOP_EXPIRES').length, 2, 'HS-3: in no other command, so a Stop elsewhere waits for the next prompt');
    assert.equal(lifecycle.vscodeCommand(only, 'win32'), only.powershell);
    assert.doesNotMatch(only.powershell, /&&|\|\||\?\?|\?\./, 'no syntax that Windows PowerShell 5.1 lacks');
    // Copilot CLI matches the whole name of a tool.
    for (const tool of ['bash', 'powershell', 'view', 'edit', 'task', 'github-mcp-server-search_code']) assert.doesNotMatch(tool, new RegExp(`^(?:${only.matcher})$`));
  }
  for (const platform of ['darwin', 'linux']) {
    const reg = lifecycle.buildRegistration({ root: ROOT, hookDir: '/h', runtime: NODE, platform, format: 'exec' });
    assert.equal(reg.hooks.preToolUse.length, 1, platform);
  }
});

test('Windows without PowerShell 7: an exec registration without the second entry is outdated; the self-test runs both', () => {
  withWindowsInstall(({ home, p, install: again }) => {
    const win = () => status(home, { platform: 'win32', pwsh: false });
    const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
    reg.hooks.preToolUse.pop();
    fs.writeFileSync(p.json, JSON.stringify(reg));
    assert.deepEqual([win().state, win().blocking], ['outdated', false]);
    again();
    const old = JSON.parse(fs.readFileSync(p.json, 'utf8'));
    old.hooks.preToolUse[1].powershell = old.hooks.preToolUse[1].powershell.replace(/^\$env:TOKEN_ALERT_CHAT_STOP_EXPIRES = '1'; /, '');
    fs.writeFileSync(p.json, JSON.stringify(old));
    assert.equal(win().state, 'outdated', 'HS-3: the entry of an earlier version, where a Stop in chat never ends');
    again();
    assert.equal(win().state, 'ok', win().reason);

    /** @type {any[][]} */
    const calls = [];
    assert.equal(lifecycle.selfTest(home, { platform: 'win32', spawn: (...a) => { calls.push(a); return { status: 0 }; } }).ok, true);
    assert.deepEqual(calls.map((c) => path.win32.basename(c[0])), ['cmd.exe', 'powershell.exe']);
    assert.match(calls[1][1].at(-1), /token-alert\.cmd' subagentStop; exit 0$/, 'not preToolUse, which could deny or alert');
    let n = 0;
    assert.match(String(lifecycle.selfTest(home, { platform: 'win32', spawn: () => ({ status: n++ }) }).error), /exit 1 \(started as a Local agent session does\)/);
  });
});

test('the registered command runs in both shells from a home with special characters', { skip: !unix && 'POSIX shells' }, () => {
  for (const name of ['with space', "it's", '$HOME $(false)', '`false`', 'R&D; x', '100%PATH%', 'Иван "x"', 'a\\b!*?']) {
    const home = path.join(tempDir(), name);
    const r = install(home, { selfTest: true });
    assert.equal(r.ok, true, `${name}: ${r.message}`);
    assert.equal(status(home, { selfTest: true }).state, 'ok', name);
    fs.writeFileSync(lifecycle.hookPaths(home).script, '#!/bin/bash\n[ "$0" = "$HOOK_EXPECT" ] && [ "$1" = preToolUse ] && cat\n');
    const command = JSON.parse(fs.readFileSync(lifecycle.hookPaths(home).json, 'utf8')).hooks.preToolUse[0].bash;
    for (const sh of ['/bin/bash', '/bin/sh']) {
      const x = spawnSync(sh, ['-c', command], { input: 'payload', encoding: 'utf8', env: { ...process.env, HOOK_EXPECT: lifecycle.hookPaths(home).script } });
      assert.deepEqual([x.status, x.stdout], [0, 'payload'], `${sh} ${name}: ${x.stderr}`);
    }
  }
});

test('WIN-2: the self-test fails when the launcher exits 0 without having run the hook', () => {
  const home = tempDir();
  assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: NODE, platform: 'win32', selfTest: false }).ok, true);
  const p = lifecycle.hookPaths(home);
  fs.mkdirSync(p.state, { recursive: true });
  for (const mark of ['runtime-missing', 'runtime-failed']) {
    const r = lifecycle.selfTest(home, { platform: 'win32', spawn: () => { fs.writeFileSync(path.join(p.state, mark), 'see the file time\r\n'); return { status: 0 }; } });
    assert.match(String(r.error), /missing or failed, so the hook did not run/, mark);
    fs.rmSync(path.join(p.state, mark));
  }
});

/**
 * An install as on Windows, with every path it registers pointing at a real file of this machine.
 * @param {(o: { home: string, exe: string, cmd: string, p: ReturnType<typeof lifecycle.hookPaths>, install: () => void, edit: (f: (entry: any) => void) => void }) => void} fn
 * @param {boolean} [pwsh] PowerShell 7 is there.
 */
function withWindowsInstall(fn, pwsh = false) {
  const dir = tempDir();
  const home = path.join(dir, 'Home');
  const exe = path.join(dir, 'node.exe');
  const cmd = path.join(dir, 'System32', 'cmd.exe');
  if (unix) fs.symlinkSync(process.execPath, exe);
  else fs.copyFileSync(process.execPath, exe);
  fs.mkdirSync(path.dirname(cmd));
  fs.writeFileSync(cmd, '');
  const p = lifecycle.hookPaths(home);
  /** @param {(entry: any) => void} f */
  const edit = (f) => {
    const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
    for (const e of Object.values(reg.hooks).flat()) if (!e.matcher) f(e);
    fs.writeFileSync(p.json, JSON.stringify(reg));
  };
  const before = process.env.SystemRoot;
  const doInstall = () => {
    // The real node.exe does not start without the real SystemRoot: install with it, then name dir.
    process.env.SystemRoot = unix ? dir : before;
    const r = lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: { path: exe, kind: 'node' }, platform: 'win32', pwsh, selfTest: false });
    process.env.SystemRoot = dir;
    assert.equal(r.ok, true, r.message);
    if (!unix) {
      const inJson = (/** @type {string} */ s) => JSON.stringify(s).slice(1, -1);
      fs.writeFileSync(p.json, fs.readFileSync(p.json, 'utf8').split(inJson(path.join(String(before), 'System32'))).join(inJson(path.join(dir, 'System32'))));
    }
    // On a POSIX test machine the win32 paths have backslashes: name the real files instead.
    if (unix) {
      const reg = JSON.parse(fs.readFileSync(p.json, 'utf8'));
      for (const e of reg.hooks.preToolUse) if (e.matcher) e.powershell = e.powershell.replace(/\\/g, '/');
      fs.writeFileSync(p.json, JSON.stringify(reg));
    }
    if (unix && pwsh) edit((e) => { e.powershell = e.powershell.replace(/\\/g, '/'); });
    else if (unix) edit((e) => { e.exec = e.exec.replace(/\\/g, '/'); e.args = e.args.map((/** @type {string} */ a) => a.replace(/\\/g, '/')); });
  };
  try {
    doInstall();
    fn({ home, exe, cmd, p, install: doInstall, edit });
  } finally {
    if (before === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = before;
  }
}

/** Renames a program that has just run: Windows can keep it busy for a moment. */
function moveExe(/** @type {string} */ from, /** @type {string} */ to) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i === 50 || !['EBUSY', 'EPERM', 'EACCES'].includes(/** @type {NodeJS.ErrnoException} */ (e).code || '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

test('WIN-2: status knows the Windows launcher: ok, runtime gone is outdated, launcher or cmd.exe gone blocks', () => {
  withWindowsInstall(({ home, exe, cmd, p, install: again }) => {
    const win = () => status(home, { platform: 'win32', pwsh: false });
    assert.equal(win().state, 'ok', win().reason);
    const text = fs.readFileSync(p.launcher, 'latin1');
    assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, 'CRLF only');
    assert.equal(fs.existsSync(p.script), false, 'no bash script on Windows');

    fs.writeFileSync(p.launcher, `${text}rem edit\r\n`);
    assert.equal(win().state, 'outdated');
    assert.match(win().reason, /launcher .* differs/);

    again();
    fs.mkdirSync(p.state, { recursive: true });
    fs.writeFileSync(path.join(p.state, 'runtime-failed'), 'see the file time\r\n');
    assert.equal(win().state, 'outdated');
    assert.match(win().reason, /failed to run the hook .*, so the hook did not run/);
    again();
    assert.equal(win().state, 'ok', 'installing again forgets it');

    moveExe(exe, `${exe}.bak`);
    assert.equal(win().state, 'outdated', 'the launcher lets tool calls through');
    assert.equal(win().blocking, false);
    assert.match(win().reason, /is gone, so the hook does not run/);
    moveExe(`${exe}.bak`, exe);

    fs.rmSync(p.launcher);
    assert.equal(win().state, 'failing');
    assert.equal(win().blocking, true);
    assert.match(win().reason, /token-alert\.cmd, is missing\. Copilot CLI blocks/);
    again();
    fs.rmSync(cmd);
    assert.equal(win().blocking, true);
    assert.match(win().reason, /cmd\.exe, is missing/);
  });
});

test('WIN-9: status accepts a registration that spells the same Windows paths differently', () => {
  withWindowsInstall(({ home, edit }) => {
    // The launcher path keeps its case: the file must exist on a case-sensitive test machine too.
    edit((e) => { e.env.TOKEN_ALERT_RUNTIME = e.env.TOKEN_ALERT_RUNTIME.toUpperCase().replace(/\//g, '\\'); });
    assert.equal(status(home, { platform: 'win32', pwsh: false }).state, 'ok', status(home, { platform: 'win32', pwsh: false }).reason);
    edit((e) => { e.timeoutSec = 1; });
    assert.equal(status(home, { platform: 'win32', pwsh: false }).state, 'outdated');
  });
});

test('WIN-8: a WSL home gets no Windows command, only an explanation', () => {
  // As a relative name on POSIX, so everything stays in the scratch folder.
  const cwd = process.cwd();
  process.chdir(tempDir());
  try {
    const home = '\\\\wsl.localhost\\Ubuntu\\home\\me\\.copilot';
    if (unix) {
      const win = () => status(home, { platform: 'win32', pwsh: false });
      assert.equal(win().state, 'missing');
      assert.match(win().reason, /run `copilot-meter install-hook` inside WSL/);
      for (const impl of /** @type {const} */ (['node', 'keep'])) {
        const r = lifecycle.installHook({ root: ROOT, copilotHome: home, impl, runtime: NODE, platform: 'win32', selfTest: false });
        assert.equal(r.ok, false);
        assert.match(r.message, /not installed .* inside WSL/);
      }
      assert.deepEqual(fs.readdirSync('.'), [], 'nothing written');

      // Installed inside WSL: its Linux paths are not judged from Windows.
      assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: NODE, platform: 'linux', selfTest: false }).ok, true);
      assert.equal(win().state, 'ok', win().reason);
      assert.match(win().reason, /installed inside WSL/);
      const p = lifecycle.hookPaths(home);
      fs.mkdirSync(p.state, { recursive: true });
      fs.writeFileSync(p.lastError, `${Math.floor(Date.now() / 1000)}\n`);
      assert.equal(win().state, 'failing', 'its health files are read');
      assert.equal(win().blocking, false);
      fs.writeFileSync(p.script, '#!/bin/bash\nHOOK_VERSION=3\n');
      assert.equal(win().state, 'outdated');

      // Written by an earlier version from Windows.
      fs.writeFileSync(p.json, JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: 'command', exec: 'C:\\VS Code\\Code.exe', args: ['x'] }] } }));
      assert.equal(win().state, 'failing');
      assert.equal(win().blocking, true);
      assert.match(win().reason, /Remove the hook/);
    } else {
      assert.equal(lifecycle.isWslHome(home), true);
    }
    assert.equal(lifecycle.isWslHome(home, 'linux'), false);
    assert.equal(lifecycle.isWslHome('C:\\Users\\me\\.copilot', 'win32'), false);
  } finally {
    process.chdir(cwd);
  }
});

test('WIN-9: the CLI and the extension treat "~" and a relative COPILOT_HOME the same way', () => {
  const before = process.env.COPILOT_HOME;
  try {
    for (const v of ['~/cop', 'relative/dir', path.join(tempDir(), 'c')]) {
      process.env.COPILOT_HOME = v;
      assert.equal(lifecycle.defaultCopilotHome(), path.dirname(require('../paths').resolveDbPath('')), v);
      assert.ok(path.isAbsolute(lifecycle.defaultCopilotHome()));
    }
  } finally {
    if (before === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = before;
  }
});

test('WIN-9: otherInstalls does not report the same Windows folder in another spelling', () => {
  const home = tempDir();
  install(home);
  assert.deepEqual(lifecycle.otherInstalls(home.toUpperCase(), [home], 'win32'), []);
  assert.deepEqual(lifecycle.otherInstalls(`${home}-x`, [home, home.toUpperCase()], 'win32'), [home]);
});

test('WIN-10: a per-shell fnm link is recorded as the real file, other links are kept', () => {
  const dir = fs.realpathSync.native(tempDir());
  const real = path.join(dir, 'node-versions', 'v22');
  const exe = path.basename(process.execPath);
  fs.mkdirSync(real, { recursive: true });
  if (unix) fs.writeFileSync(path.join(real, exe), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  else fs.copyFileSync(process.execPath, path.join(real, exe));
  fs.mkdirSync(path.join(dir, 'fnm_multishells'));
  fs.symlinkSync(real, path.join(dir, 'fnm_multishells', '123_456'), 'junction');
  fs.symlinkSync(real, path.join(dir, 'nodejs'), 'junction');
  const shell = path.join(dir, 'fnm_multishells', '123_456', exe);
  assert.equal(lifecycle.stableRuntimePath(shell, 'win32'), path.join(real, exe));
  assert.equal(lifecycle.stableRuntimePath(path.join(dir, 'nodejs', exe), 'win32'), path.join(dir, 'nodejs', exe));
  assert.equal(lifecycle.stableRuntimePath('C:\\x\\fnm_multishells\\gone\\node.exe', 'win32'), 'C:\\x\\fnm_multishells\\gone\\node.exe');
  const home = tempDir();
  const r = lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: { path: shell }, selfTest: false });
  assert.equal(r.nodePath, path.join(real, exe), r.message);
  assert.equal(lifecycle.recordedRuntime(home)?.path, path.join(real, exe));
});

test('WIN-13, WIN-14: a busy file is retried, a failed write leaves no temp file, removal retries', (t) => {
  const file = path.join(tempDir(), 'pause');
  const rename = fs.renameSync;
  let left = 2;
  const busy = () => Object.assign(new Error('busy'), { code: 'EPERM' });
  const m = t.mock.method(fs, 'renameSync', (/** @type {string} */ a, /** @type {string} */ b) => {
    if (left-- > 0) throw busy();
    rename(a, b);
  });
  lifecycle.writePause(file, 5);
  assert.equal(lifecycle.readPause(file), 5);
  m.mock.mockImplementation(() => { throw Object.assign(new Error('no'), { code: 'ENOSPC' }); });
  assert.throws(() => lifecycle.writePause(file, 6), /no/);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['pause']);
  m.mock.restore();

  fs.mkdirSync(lifecycle.hookPaths(path.dirname(file)).state, { recursive: true });
  const rm = t.mock.method(fs, 'rmSync', () => {});
  lifecycle.uninstallHook({ copilotHome: path.dirname(file) });
  assert.equal(rm.mock.callCount(), 2);
  for (const c of rm.mock.calls) assert.ok(Number(/** @type {any} */ (c.arguments[1]).maxRetries) >= 5);
});

test('WIN-2: token-alert.cmd is plain ASCII, always exits 0 and quotes every path', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.cmd'), 'latin1');
  assert.match(raw, /^[\r\n\x20-\x7e]*$/);
  const lines = raw.split(/\r?\n/).filter((l) => !/^rem /.test(l));
  const code = lines.join('\n');
  for (const [, n] of code.matchAll(/exit \/b (\S+)/g)) assert.equal(n, '0');
  assert.equal(lines.filter(Boolean).at(-1), 'exit /b 0');
  for (const [, label] of code.matchAll(/goto (\w+)/g)) assert.ok(lines.includes(`:${label}`), label);
  for (const l of lines) assert.doesNotMatch(l.replace(/"[^"]*"/g, ''), /%~dp0|%TOKEN_ALERT_RUNTIME%|%SystemRoot%/, l);
  const deny = JSON.parse(String(/^echo (\{.*\})$/m.exec(code)?.[1]));
  assert.equal(deny.permissionDecision, 'deny');
  assert.deepEqual(deny.hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny.permissionDecisionReason }, 'the form VS Code Chat reads');
  assert.doesNotMatch(String(/^echo (\{.*\})$/m.exec(code)?.[1]), /[&|<>^%!]/);
});

test('WIN-2: on Windows, the registered commands run, allows without a runtime and denies with fail closed', { skip: unix && 'needs cmd.exe' }, () => {
  for (const name of ['plain', 'with space', 'R & D', 'R&D', '100% x', 'Иван']) {
    const home = path.join(tempDir(), name);
    for (const pwsh of [true, false]) {
      const r = lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: NODE, pwsh });
      assert.equal(r.ok, true, `${name}: ${r.message}`);
    }
    const p = lifecycle.hookPaths(home);
    const e = JSON.parse(fs.readFileSync(p.json, 'utf8')).hooks.preToolUse[0];
    if (!/cmd\.exe$/i.test(e.exec)) continue; // registered without the launcher
    const run = (/** @type {string} */ runtime) => {
      const x = spawnSync(e.exec, e.args, { input: '{}', encoding: 'utf8', env: { ...process.env, ...e.env, TOKEN_ALERT_RUNTIME: runtime } });
      assert.equal(x.status, 0, `${name}: ${x.stderr}`);
      return x.stdout;
    };
    const gone = path.join(home, 'gone', 'node.exe');
    const now = Math.floor(Date.now() / 1000);
    assert.equal(run(gone), '', `${name}: allowed`);
    assert.ok(fs.existsSync(path.join(p.state, 'runtime-missing')));
    /** @type {Array<[string, boolean]>} */
    const cases = [
      ['TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=1\n', true],
      ['TOKEN_ALERT_HARD_STOP=1\r\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=1\r\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=0\r\n', true],
      ['TOKEN_ALERT_HARD_STOP=1\n', true],
      ['TOKEN_ALERT_HARD_STOP=0\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=1\n', false],
      ['TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=0\n', false],
      [`TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=${now + 3600}\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=1\n`, false],
      [`TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=${now - 3600}\nTOKEN_ALERT_HARD_STOP_FAIL_CLOSED=1\n`, true],
    ];
    for (const [config, denied] of cases) {
      fs.writeFileSync(p.config, config);
      const out = run(gone);
      assert.equal(out ? JSON.parse(out).permissionDecision : '', denied ? 'deny' : '', `${name}: ${config}`);
    }
    // A program that starts and fails.
    assert.equal(JSON.parse(run(path.join(String(process.env.SystemRoot), 'System32', 'where.exe'))).permissionDecision, 'deny');
    assert.ok(fs.existsSync(path.join(p.state, 'runtime-failed')));
  }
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
    hardStopPromptCredits: 250, hardStopSessionCredits: 500, hardStopDailyCredits: 0, hardStopMonthlyCredits: 0, hardStopMaxEffort: false,
    hardStopAskToContinue: true, hardStopRepeatUsd: 20, hardStopFailClosed: false,
  };
  const text = lifecycle.hookConfigText(cfg, 0);
  for (const line of text.trim().split('\n')) assert.match(line, /^TOKEN_ALERT_[A-Z_]+=[0-9]+(\.[0-9]+)?$/, line);
  assert.match(text, /TOKEN_ALERT_MONTHLY_BUDGET=1000000000000000\n/);
  assert.match(text, /TOKEN_ALERT_USD_PER_CREDIT=0\.0000001\n/);
  assert.match(text, /TOKEN_ALERT_HARD_STOP_PROMPT=250\n/);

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
  assert.equal(BUNDLED_VERSION, 10);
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
  assert.match(s.reason, /version 10, Node\.js/);
});

test('the registered command runs the Node.js hook; SIGTERM reaches it through token-alert.sh', { skip: !unix && 'POSIX signals' }, async () => {
  const h = hookHome({ impl: 'node' });
  assert.match(h.registration.hooks.preToolUse[0].bash, /^exec \/bin\/bash /);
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
  assert.match(done.stdout, /Nobody answered the confirmation question in time/);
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
  const nobin = lifecycle.installHook({ root: ROOT, copilotHome: home, impl: 'bash', platform: 'darwin', requiredBins: [path.join(home, 'no-such-sqlite3')], selfTest: false });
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

test('status: an earlier Windows install (runtime registered directly): outdated, and blocking once the runtime is gone', () => {
  withWindowsInstall(({ home, exe, p, install: again, edit }) => {
    const direct = () => {
      again();
      fs.rmSync(p.launcher);
      edit((e) => { e.exec = exe; e.args = [p.nodeScript, e.args.at(-1)]; delete e.env; });
    };
    const win = () => status(home, { platform: 'win32', pwsh: false });
    direct();
    assert.equal(win().state, 'outdated', 'offered as an update');
    assert.equal(win().blocking, false);
    // The script it is given, read from the registration on disk.
    fs.rmSync(p.nodeScript);
    assert.match(win().reason, /token-alert\.js, is missing\. Copilot CLI blocks/);
    direct();
    moveExe(exe, `${exe}.bak`);
    assert.equal(win().state, 'failing');
    assert.equal(win().blocking, true);
    assert.match(win().reason, /node\.exe, is missing or not executable\. Copilot CLI blocks every tool call/);
    moveExe(`${exe}.bak`, exe);
    again();
    assert.equal(win().state, 'ok', 'installing again upgrades it to the launcher');
    // A registration this version would not write is still checked by the paths it names.
    fs.writeFileSync(p.json, JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: 'command', exec: path.join(home, 'gone.exe'), args: [], timeoutSec: 120 }] } }));
    assert.equal(win().blocking, true);
  });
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

  // Unreadable usage: denied; allowed only with fail-closed off.
  fs.writeFileSync(h.db, 'not a database');
  h.config({ HARD_STOP: 1, HARD_STOP_FAIL_CLOSED: 0 });
  h.expireCache();
  assert.deepEqual([h.run('preToolUse', { sessionId: 'sess-fail-1' }).status, h.run('preToolUse', { sessionId: 'sess-fail-1' }).stdout], [0, '']);
  h.config({ HARD_STOP: 1 });
  h.expireCache();
  const closed = h.run('preToolUse', { sessionId: 'sess-fail-1' });
  assert.equal(closed.status, 0);
  assert.equal(JSON.parse(closed.stdout).permissionDecision, 'deny');

  // Installing again forgets the failure.
  assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: h.home, runtime: NODE, selfTest: false }).ok, true);
  assert.equal(fs.existsSync(path.join(h.state, 'runtime-failed')), false);
});

test('the hook\'s own dialog deadline stays below the timeoutSec of the events that ask (a hook timeout allows the call)', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.json'), 'utf8'));
  const timeoutSec = Math.min(reg.hooks.preToolUse[0].timeoutSec, reg.hooks.userPromptSubmitted[0].timeoutSec);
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
