'use strict';

// Both halves together: the real hook scripts on one side, the modules the extension uses on the
// other (hook-lifecycle.js writes config.env, hook-ask.js answers, alerts.js reads the notices).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers');
const { hookHome, decision, waitFor, BASH_OK } = require('./hook-helpers');
const lifecycle = require('../hook-lifecycle');
const alerts = require('../alerts');
const { AskWatcher, answerAsk, dialogOf } = require('../hook-ask');
const { chatSpend } = require('../chat-budget');
const { readOverrides } = require('../hook-state');
const { defaultValues } = require('../settings-migration');

const CHAT = '3f2b8c1e-0000-4000-8000-00000000c4a7';
const chatCall = {
  timestamp: new Date().toISOString(), hook_event_name: 'PreToolUse', session_id: CHAT,
  tool_name: 'run_in_terminal', tool_input: { command: 'ls' }, tool_use_id: 'call_1',
};
const cliCall = { sessionId: 'cli-1', timestamp: Date.now(), cwd: '/tmp', toolName: 'bash', toolArgs: '{}' };

/**
 * A hook configured by the extension's own code: default settings, hard stop at 100 credits a day.
 * @param {'node'|'bash'} impl @param {number} chatDay @param {Record<string, any>} [over]
 */
function setup(impl, chatDay, over = {}) {
  const h = hookHome({ impl });
  const cfg = { ...defaultValues(), hardStopEnabled: true, hardStopDailyCredits: 100, ...over };
  const chat = chatSpend(/** @type {any} */ ({ chatMonthCredits: chatDay, chatDayCredits: chatDay }), new Date());
  assert.equal(lifecycle.writeHookConfigFile(h.home, lifecycle.hookConfigText(cfg, 0, chat)), 'written');
  return { h, cfg, alertDir: tempDir(), watcher: new AskWatcher() };
}

/** What VS Code Chat acts on: only hookSpecificOutput. @param {string} stdout */
const chatDecision = (stdout) => decision(stdout)?.hookSpecificOutput?.permissionDecision;

for (const impl of /** @type {const} */ (['node', 'bash'])) {
  const t = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) => test(`${impl}: ${name}`, { skip: impl === 'bash' && !BASH_OK && 'needs /bin/bash and /usr/bin/sqlite3' }, fn);

  t('chat cost just under the daily limit does not reach it', () => {
    for (const [credits, want] of /** @type {const} */ ([[99.6, undefined], [99.999999999, undefined], [100, 'deny']])) {
      const { h } = setup(impl, credits, { hardStopAskToContinue: false });
      assert.equal(chatDecision(h.run('preToolUse', chatCall).stdout), want, String(credits));
    }
    return Promise.resolve();
  });

  t('chat cost alone reaches the daily limit; VS Code asks, and the answer decides', async () => {
    for (const [answer, chat, cli] of /** @type {const} */ ([['stop', 'deny', 'deny'], ['allow-session', undefined, undefined], ['allow-all', undefined, undefined]])) {
      for (const [payload, want] of /** @type {const} */ ([[chatCall, chat], [cliCall, cli]])) {
        const s = setup(impl, 150);
        s.h.addUsage('cli-1', 1);
        const poll = () => s.watcher.poll({ stateDir: s.h.state, alertDir: s.alertDir, focused: true, now: Date.now() });
        assert.deepEqual(poll(), [], 'only the heartbeat');
        const run = s.h.start('preToolUse', payload);
        /** @type {ReturnType<typeof poll>} */
        let asks = [];
        await waitFor(() => (asks = poll()).length > 0, 'the question');
        assert.equal(asks.length, 1);
        assert.match(asks[0].allow, /^Allow \$/);
        assert.equal(answerAsk(s.h.state, asks[0].id, /** @type {any} */ (answer), Date.now()), true);
        const r = await run.done;
        assert.equal(r.status, 0);
        assert.equal(payload === chatCall ? chatDecision(r.stdout) : decision(r.stdout)?.permissionDecision, want, `${answer}: ${r.stdout}`);
        assert.equal(s.h.dialogs(), 0, 'no system dialog');
        assert.deepEqual(fs.readdirSync(s.h.state).filter((f) => /^vscode-(ask|answer)-/.test(f)), [], 'both files are gone');
      }
    }
  });

  t('the daily limit: "this session" lifts it for the asking session only, "all sessions" for every session', async () => {
    for (const [title, otherAsked] of /** @type {const} */ ([['Continue this session', true], ['Continue all sessions', false]])) {
      const s = setup(impl, 150);
      s.h.addUsage('cli-1', 1);
      s.h.addUsage('cli-2', 1);
      const poll = () => s.watcher.poll({ stateDir: s.h.state, alertDir: s.alertDir, focused: true, now: Date.now() });
      /** Runs a call; answers its question, if there is one, with the button. @param {string} sid @param {string} button */
      const call = async (sid, button) => {
        const run = s.h.start('preToolUse', { ...cliCall, sessionId: sid });
        let finished = false;
        run.done.then(() => { finished = true; });
        let asked = false;
        await waitFor(() => {
          for (const a of poll()) {
            asked = true;
            const d = dialogOf(a);
            assert.deepEqual(d.buttons.map((b) => b.title), ['Stop', 'Continue this session', 'Continue all sessions']);
            const b = d.buttons.find((x) => x.title === button);
            assert.equal(answerAsk(s.h.state, a.id, b ? b.answer : 'stop', Date.now()), true);
          }
          return finished;
        }, 'the hook');
        return { asked, denied: decision((await run.done).stdout)?.permissionDecision === 'deny' };
      };
      assert.deepEqual(await call('cli-1', title), { asked: true, denied: false });
      s.h.expireCache();
      assert.deepEqual(await call('cli-1', 'Stop'), { asked: false, denied: false }, 'not asked again');
      assert.deepEqual(await call('cli-2', 'Stop'), { asked: otherAsked, denied: otherAsked }, title);
      const o = readOverrides(s.h.state, 'cli-1', {});
      assert.ok(Number(o.day) > 150, 'the lamp sees the lift');
      assert.equal(Number(readOverrides(s.h.state, 'cli-2', {}).day) > 150, !otherAsked);
    }
  });

  t('below the limit a chat call runs without a question', async () => {
    const s = setup(impl, 50);
    s.h.addUsage('cli-1', 1);
    s.watcher.poll({ stateDir: s.h.state, alertDir: s.alertDir, focused: true, now: Date.now() });
    const r = s.h.run('preToolUse', chatCall);
    assert.deepEqual([r.status, r.stdout], [0, '']);
  });

  t('without a VS Code window both are denied at once, and alerts.js can read the notice', async () => {
    const s = setup(impl, 150);
    s.h.addUsage('cli-1', 1);
    const from = Date.now();
    assert.equal(chatDecision(s.h.run('preToolUse', chatCall).stdout), 'deny');
    assert.equal(decision(s.h.run('preToolUse', cliCall).stdout)?.permissionDecision, 'deny');
    assert.ok(Date.now() - from < 20000, 'nobody was waited for');
    const n = alerts.readHookNotice(s.h.state, 'hard-stop', Date.now());
    assert.ok(n && n.text.length > 10, String(s.h.stateFile('vscode-notice-hard-stop.json')));
    assert.equal(s.h.calls().length, 0, 'no system notification');
  });

  t('the end of a session leaves its cost for VS Code and shows nothing itself', async () => {
    const s = setup(impl, 0, { hookSessionSummary: true });
    s.h.addUsage('cli-1', 250);
    s.h.run('sessionEnd', { sessionId: 'cli-1', timestamp: Date.now(), cwd: '/tmp', reason: 'complete' });
    const n = alerts.readHookNotice(s.h.state, 'session-end', Date.now());
    assert.match(String(n && n.text), /\$2\.50/);
    assert.equal(s.h.calls().length, 0);
  });

  t('usage that cannot be read: a chat call is denied when hard stops fail closed', async () => {
    for (const [closed, want] of /** @type {const} */ ([[true, 'deny'], [false, undefined]])) {
      const s = setup(impl, 0, { hardStopFailClosed: closed });
      fs.writeFileSync(path.join(s.h.home, 'session-store.db'), 'not a database');
      assert.equal(chatDecision(s.h.run('preToolUse', chatCall).stdout), want, `fail closed: ${closed}`);
    }
  });
}
