'use strict';

// Windows and Linux paths of the hook, simulated on any OS: test-overrides.json picks
// the platform's UI commands, and stubs stand in for powershell.exe, zenity, kdialog, notify-send.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { hookHome, decision, eventually, assertScratch } = require('./hook-helpers');
const { uiCommands, findTools } = require('../hook/token-alert');

const SESSION = 'sess-parent-1';
const ALLOW = 'button returned:Allow, gave up:false';
const STOP = 'button returned:Stop, gave up:false';
const HOSTILE = `"'; $(touch /tmp/x) \`id\` & del C:\\* <b>x</b> %PATH% $env:USERNAME\n"end tell`;

test('Windows: the dialog is a WScript.Shell popup; text travels in environment variables', () => {
  const h = hookHome({ platform: 'win32' });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_REPEAT_CREDITS: 50 });
  const r = h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  assert.equal(r.stdout, '', 'Yes allows');
  const [call] = h.calls().filter((c) => c.dialog);
  assert.equal(call.tool, 'powershell.exe');
  assert.deepEqual(call.args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
  assert.match(call.args[5], /\$w\.Popup\(\$env:SPEND_GUARD_TEXT, \[int\]\$env:SPEND_GUARD_TIMEOUT, \$env:SPEND_GUARD_TITLE/);
  assert.doesNotMatch(call.args.join(' '), /AI credits/, 'no message text in the command line');
  assert.match(call.env.SPEND_GUARD_TEXT, /Today's usage is 500 AI credits/);
  assert.match(call.env.SPEND_GUARD_TEXT, /First button \(Yes\): Allow \$0\.50 more today\nSecond button \(No, default\): Stop$/);
  assert.equal(call.env.SPEND_GUARD_TIMEOUT, '60');
  assert.equal(call.env.SPEND_GUARD_FLAGS, '4404');
  assert.match(String(h.stateFile('allow-day')), /\|550\|100:50\n$/);
});

test('Windows: No and a timed-out popup both stop', () => {
  const h = hookHome({ platform: 'win32' });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP }).stdout)?.permissionDecision, 'deny');
  const g = hookHome({ platform: 'win32' });
  g.addUsage(SESSION, 500);
  g.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  assert.equal(decision(g.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW, STUB_GAVE_UP: '1' }).stdout)?.permissionDecision, 'deny');
});

test('Windows: notifications are balloon tips, popups are timed WScript popups', async () => {
  const h = hookHome({ platform: 'win32' });
  h.addUsage(SESSION, 1000, { effort: 'max' }); // 52% of the month: one popup, plus the max-effort notice
  h.run('agentStop', { sessionId: SESSION });
  const text = await eventually(() => h.uiCalls(), /ShowBalloonTip[\s\S]*---[\s\S]*Popup|Popup[\s\S]*---[\s\S]*ShowBalloonTip/);
  assert.match(text, /ShowBalloonTip/);
  const alert = h.calls().find((c) => c.env.SPEND_GUARD_KIND === 'alert');
  assert.equal(alert?.env.SPEND_GUARD_TITLE, 'Copilot: 50% of monthly AI credits used');
  assert.equal(alert?.env.SPEND_GUARD_TIMEOUT, '300');
  const notice = h.calls().find((c) => c.env.SPEND_GUARD_KIND === 'notify');
  assert.equal(notice?.env.SPEND_GUARD_TITLE, 'Copilot: reasoning effort is MAX');
});

test('Linux: zenity asks, with markup off and the text as its own argument', () => {
  const h = hookHome({ platform: 'linux' });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_REPEAT_CREDITS: 50 });
  assert.equal(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW }).stdout, '');
  const [call] = h.calls().filter((c) => c.dialog);
  assert.equal(call.tool, 'zenity');
  assert.ok(call.args.includes('--no-markup'));
  assert.ok(call.args.includes('--default-cancel'), 'WIN-20: Enter presses Stop');
  assert.equal(call.args[call.args.indexOf('--ok-label') + 1], 'Allow $0.50 more in this session');
  assert.equal(call.args[call.args.indexOf('--timeout') + 1], '60');
  assert.match(call.args[call.args.indexOf('--text') + 1], /^This session has used 500 AI credits/);
});

test('Linux: kdialog is used when zenity is missing', () => {
  const h = hookHome({ platform: 'linux', tools: ['kdialog', 'notify-send'] });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP }).stdout)?.permissionDecision, 'deny');
  assert.equal(h.calls().find((c) => c.dialog)?.tool, 'kdialog');
});

test('Linux without a dialog program behaves as "ask off" and logs it', async () => {
  const h = hookHome({ platform: 'linux', tools: ['notify-send'] });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  const d = decision(h.run('preToolUse', { sessionId: SESSION }).stdout);
  assert.equal(d?.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /Stop working and tell the user/);
  assert.match(h.log(), /no dialog program for linux/);
  const text = await eventually(() => h.uiCalls(), /notify-send/);
  assert.match(text, /--urgency critical/);
});

test('Linux without a desktop session shows nothing and still enforces', () => {
  const h = hookHome({ platform: 'linux' });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  const d = decision(h.run('preToolUse', { sessionId: SESSION }, { DISPLAY: '', WAYLAND_DISPLAY: '' }).stdout);
  assert.equal(d?.permissionDecision, 'deny');
  assert.equal(h.calls().length, 0);
});

test('UI commands never splice text into a script', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const ui = uiCommands(platform, { osascript: '/usr/bin/osascript', powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', zenity: '/usr/bin/zenity', notifySend: '/usr/bin/notify-send' });
    const cmds = [
      ui.notify(HOSTILE, HOSTILE),
      ui.alert(HOSTILE, HOSTILE, true),
      ui.dialog({ title: HOSTILE, message: HOSTILE, allowLabel: HOSTILE, timeoutSec: 60 }),
    ];
    for (const c of cmds) {
      assert.ok(c, platform);
      if (platform === 'darwin') {
        assert.equal(c.args[0], '-e');
        assert.doesNotMatch(c.args[1], /touch|del C:/, 'the AppleScript is constant');
        assert.ok(c.args.slice(2).includes(HOSTILE), 'text is an argv item');
      } else if (platform === 'win32') {
        assert.doesNotMatch(c.args.join(' '), /touch|del C:/, 'no text on the PowerShell command line');
        assert.ok(Object.values(c.env || {}).some((v) => v.includes(HOSTILE)), 'text is an environment variable');
      } else {
        for (const a of c.args) assert.ok(a === HOSTILE || a === HOSTILE.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') || !/touch/.test(a), 'whole arguments only');
      }
    }
  }
  const body = uiCommands('linux', { notifySend: '/usr/bin/notify-send' }).notify('t', '<b>&</b>');
  assert.equal(body?.args.at(-1), '&lt;b&gt;&amp;&lt;/b&gt;', 'notify-send body markup is escaped');
});

test('UI tools come from fixed system paths, never from PATH', () => {
  const mac = findTools('darwin', { PATH: '/tmp/evil' });
  assert.ok(!mac.osascript || mac.osascript === '/usr/bin/osascript');
  const win = findTools('win32', { SystemRoot: 'D:\\Win', PATH: 'C:\\evil' });
  assert.equal(win.powershell, process.platform === 'win32' ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' : undefined, 'D:\\Win does not exist here');
  assert.deepEqual(findTools('linux', { PATH: '/tmp/evil' }), {}, 'no desktop session');
});

/** Records every child_process.spawn of the hook and of the processes it starts. */
function spySpawn(/** @type {ReturnType<typeof hookHome>} */ h) {
  const file = path.join(h.home, 'spy.js');
  const out = path.join(h.home, 'spawns.jsonl');
  fs.writeFileSync(file, `const cp = require('child_process'); const spawn = cp.spawn;
cp.spawn = (f, a, o) => { require('fs').appendFileSync(${JSON.stringify(out)}, JSON.stringify({ args: a, detached: !!o.detached, windowsHide: o.windowsHide }) + '\\n'); return spawn(f, a, o); };\n`);
  return {
    env: { NODE_OPTIONS: `--require ${file.replace(/\\/g, '/')}` },
    /** @returns {{ args: string[], detached: boolean, windowsHide: boolean }[]} */
    spawns: () => (fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
  };
}

test('WIN-1: on Windows a detached runtime relays to PowerShell, which is not detached itself', async () => {
  const h = hookHome({ platform: 'win32' });
  h.addUsage(SESSION, 1000);
  const spy = spySpawn(h);
  h.run('agentStop', { sessionId: SESSION }, spy.env);
  assert.match(await eventually(() => h.uiCalls(), /50% of monthly/), /Popup[\s\S]*50% of monthly/);
  const [relay, ps, ...rest] = spy.spawns();
  assert.deepEqual(relay, { args: [fs.realpathSync(h.paths.nodeScript), '__ui'], detached: true, windowsHide: true });
  assert.equal(path.basename(ps.args[0]), 'powershell.exe.js');
  assert.deepEqual([ps.detached, ps.windowsHide], [false, true]);
  assert.equal(rest.length, 0);
});

test('WIN-1: macOS and Linux start the program directly', async () => {
  for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
    const h = hookHome({ platform });
    h.addUsage(SESSION, 1000);
    const spy = spySpawn(h);
    h.run('agentStop', { sessionId: SESSION }, spy.env);
    await eventually(() => h.uiCalls(), /50% of monthly/);
    assert.equal(spy.spawns().length, 1);
    assert.ok(!spy.spawns()[0].args.includes('__ui'));
  }
});

test('WIN-1: the relay logs a PowerShell that fails', async () => {
  const h = hookHome({ platform: 'win32' });
  h.addUsage(SESSION, 1000);
  fs.writeFileSync(path.join(h.home, 'bin', 'powershell.exe.js'), 'process.exit(3);\n');
  h.run('agentStop', { sessionId: SESSION });
  assert.match(await eventually(() => h.log(), /not shown/), /popup not shown: PowerShell failed \(exit code 3\)/);
});

test('WIN-1: __ui reads no stdin and touches no state', () => {
  const h = hookHome({ platform: 'win32' });
  for (const kind of ['notify', 'alert', 'dialog', '']) {
    const env = h.env({ SPEND_GUARD_KIND: kind, SPEND_GUARD_TITLE: 't', SPEND_GUARD_TEXT: 'x' });
    assertScratch(h.home, h.hookDir, env);
    // An open stdin pipe that never ends would block a hook event.
    const r = spawnSync(process.execPath, ['-e', `const c = require('child_process').spawn(process.execPath, [${JSON.stringify(h.paths.nodeScript)}, '__ui'], { stdio: ['pipe', 'inherit', 'inherit'] }); c.on('close', (s) => process.exit(s));`], { env, encoding: 'utf8', timeout: 20000 });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], kind);
  }
  assert.deepEqual(h.calls().map((c) => c.env.SPEND_GUARD_KIND), ['notify', 'alert'], 'only notifications and popups are relayed');
  assert.equal(fs.existsSync(h.state), false);
});

test('WIN-6: PowerShell that gives no answer blocks the call without recording Stop', () => {
  const h = hookHome({ platform: 'win32' });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  fs.writeFileSync(path.join(h.home, 'bin', 'powershell.exe.js'), 'process.exit(1);\n');
  const d = decision(h.run('preToolUse', { sessionId: SESSION }).stdout);
  assert.equal(d?.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /The confirmation dialog could not be shown/);
  assert.equal(h.stateFile(`stopped-${SESSION}`), null);
});

test('WIN-6: which outputs are an answer, per program', () => {
  const o = { title: 't', message: 'm', allowLabel: 'Allow', timeoutSec: 60 };
  const win = uiCommands('win32', { powershell: 'p' }).dialog(o);
  assert.deepEqual(['6', '7', '-1', '', '1'].map((s) => win?.answer(s, 0)), ['allow', 'stop', 'unanswered', 'failed', 'failed']);
  const mac = uiCommands('darwin', { osascript: 'o' }).dialog(o);
  assert.deepEqual([ALLOW, STOP, 'button returned:, gave up:true', ''].map((s) => mac?.answer(s, 0)), ['allow', 'stop', 'unanswered', 'failed']);
  const zen = uiCommands('linux', { zenity: 'z' }).dialog(o);
  assert.deepEqual([0, 1, 5, 255, null].map((c) => zen?.answer('', c)), ['allow', 'stop', 'unanswered', 'failed', 'failed']);
  const kde = uiCommands('linux', { kdialog: 'k' }).dialog(o);
  assert.deepEqual([0, 1, 2, 254, null].map((c) => kde?.answer('', c)), ['allow', 'stop', 'stop', 'failed', 'failed']);
});

test('WIN-17: SystemRoot is used only when C:\\Windows has no PowerShell', () => {
  const real = fs.statSync;
  const tail = '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  /** @type {string[]} */
  let present = [];
  // A stand-in for the Windows file system.
  /** @type {any} */ (fs).statSync = (/** @type {string} */ f) => ({ isFile: () => present.includes(f) });
  try {
    present = [`C:\\Windows${tail}`, `D:\\evil${tail}`];
    assert.equal(findTools('win32', { SystemRoot: 'D:\\evil' }).powershell, `C:\\Windows${tail}`);
    present = [`D:\\Win${tail}`];
    assert.equal(findTools('win32', { SystemRoot: 'D:\\Win' }).powershell, `D:\\Win${tail}`);
    present = [`evil${tail}`];
    assert.equal(findTools('win32', { SystemRoot: 'evil' }).powershell, undefined, 'no relative folder');
  } finally {
    /** @type {any} */ (fs).statSync = real;
  }
});

test('WIN-19: on Windows the folder of an unmapped sub-agent matches in any case and slash', () => {
  for (const [platform, cwd, denied] of /** @type {['win32'|'darwin', string, boolean][]} */ ([
    ['win32', 'c:/Work/repo/', true], ['win32', 'C:\\Work\\other', false], ['darwin', 'c:/Work/repo/', false],
  ])) {
    const h = hookHome({ platform });
    h.addSession(SESSION, 'C:\\Work\\Repo');
    h.addUsage(SESSION, 500);
    h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
    const d = decision(h.run('preToolUse', { sessionId: 'agent-unmapped-7', cwd }).stdout);
    assert.equal(d?.permissionDecision === 'deny', denied, `${platform} ${cwd}`);
  }
});

test('Windows: a folder name that is not ASCII reaches the hook whole through the registered PowerShell command', { skip: process.platform !== 'win32' }, () => {
  const h = hookHome({ platform: 'win32', format: 'shell' });
  const cwd = 'C:\\work\\Проект — ü 日本';
  h.addSession(SESSION, cwd);
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const command = h.registration.hooks.preToolUse[0].powershell;
  // Copilot CLI starts the first one, the Local agent of VS Code the second.
  for (const [shell, flags] of /** @type {[string, string[]][]} */ ([
    ['pwsh.exe', ['-NoProfile', '-NonInteractive']],
    [path.join(String(process.env.SystemRoot), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-ExecutionPolicy', 'Bypass', '-NoProfile', '-NoLogo']],
  ])) {
    for (const windowsHide of [false, true]) {
      h.expireCache();
      // PowerShell runs a .cmd file only with PATHEXT set: the whole environment, as Copilot CLI passes it.
      const env = /** @type {Record<string, string>} */ ({ ...process.env, ...h.env() });
      assertScratch(h.home, h.hookDir, env);
      const r = spawnSync(shell, [...flags, '-Command', command], { input: JSON.stringify({ sessionId: `agent-unmapped-${windowsHide}`, cwd }), env, encoding: 'utf8', timeout: 60000, windowsHide });
      // The session is found by its folder only when the name arrives undamaged.
      assert.equal(decision(String(r.stdout).trim())?.permissionDecision, 'deny', `${shell} hidden ${windowsHide}: ${r.stdout}${r.stderr}`);
    }
  }
});
