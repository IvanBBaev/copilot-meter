'use strict';

// Windows and Linux paths of the hook, simulated on any OS: test-overrides.json picks
// the platform's UI commands, and stubs stand in for powershell.exe, zenity, kdialog, notify-send.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHome, decision, eventually } = require('./hook-helpers');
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
  assert.match(call.env.SPEND_GUARD_TEXT, /Yes: Allow \$0\.50 more today\nNo: Stop/);
  assert.equal(call.env.SPEND_GUARD_TIMEOUT, '60');
  assert.equal(call.env.SPEND_GUARD_FLAGS, '4404');
  assert.match(String(h.stateFile('allow-day')), /\|550\.00\n$/);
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
  assert.equal(win.powershell, undefined, 'D:\\Win does not exist here');
  assert.deepEqual(findTools('linux', { PATH: '/tmp/evil' }), {}, 'no desktop session');
});
