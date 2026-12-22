'use strict';

// Behaviour of the Copilot CLI hook, run as Copilot CLI runs it. Both implementations must behave
// the same: every case runs against the Node.js hook (hook/token-alert.js, started by token-alert.sh
// with the recorded runtime) and against the bash hook (hook/token-alert.sh alone).

const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { hookHome, decision, eventually, waitFor, assertScratch, BASH_OK } = require('./hook-helpers');

/** The bash hook runs on macOS and Linux with /usr/bin/sqlite3. */
const IMPLS = /** @type {const} */ (['bash', 'node']);
/**
 * @param {string} name
 * @param {{ skip?: string | false } | ((impl: 'bash' | 'node') => unknown)} a
 * @param {(impl: 'bash' | 'node') => unknown} [b]
 */
const test = (name, a, b) => {
  const fn = typeof a === 'function' ? a : /** @type {(impl: 'bash' | 'node') => unknown} */ (b);
  const opts = typeof a === 'function' ? {} : a;
  for (const impl of IMPLS) {
    const skip = opts.skip || (impl === 'bash' && !BASH_OK ? 'the bash hook needs /bin/bash and /usr/bin/sqlite3' : false);
    nodeTest(`${impl}: ${name}`, { skip }, async () => { await fn(impl); });
  }
};

const SESSION = 'sess-parent-1';
const AGENT = 'agent-child-1';
const ALLOW = 'button returned:Allow, gave up:false';
const STOP = 'button returned:Stop, gave up:false';
const unix = process.platform !== 'win32';

test('hard stops off: preToolUse allows without output', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 0, HARD_STOP_SESSION: 100 });
  const r = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('session limit denies with valid JSON when asking is off', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(r.status, 0);
  const d = decision(r.stdout);
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /This session has used 500 AI credits \(\$5\.00\)\. Limit: 100 \(\$1\.00\)\./);
  assert.doesNotMatch(d.permissionDecisionReason, /settings|dialog/, 'the model is not told where the switch is');
  assert.match(await eventually(() => h.uiCalls(), /as critical/), /as critical/, 'a critical alert');
  h.expireCache();
  h.run('preToolUse', { sessionId: SESSION });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.calls().length, 1, 'the alert is shown once per session');
});

test('the payload of Copilot CLI\'s native hook runner is understood', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const payload = `{"sessionId":"${SESSION}","timestamp":1797960068288.0,"cwd":"/tmp","toolName":"bash","toolArgs":{"command":"echo \\"sessionId\\":\\"x\\""}}`;
  assert.equal(decision(h.run('preToolUse', payload).stdout)?.permissionDecision, 'deny');
});

test('the session id comes from the top-level payload field only', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  // A nested sessionId in the tool arguments must not move the call to another (cheap) session.
  const nested = { sessionId: SESSION, toolName: 'bash', toolArgs: { sessionId: 'sess-cheap-9', session_id: 'sess-cheap-9' } };
  assert.equal(decision(h.run('preToolUse', nested).stdout)?.permissionDecision, 'deny');
  h.expireCache();
  // session_id is read when sessionId is absent.
  assert.equal(decision(h.run('preToolUse', { session_id: SESSION }).stdout)?.permissionDecision, 'deny');
  h.expireCache();
  // No top-level id: only nested ones, or text that is not JSON, give no session at all.
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { toolArgs: { sessionId: SESSION } });
  assert.equal(r.stdout, '');
  const broken = h.run('preToolUse', `garbage "sessionId":"${SESSION}"`);
  assert.equal(broken.status, 0);
  assert.equal(broken.stdout, '');
});

test('a sub-agent nobody mapped is measured against the latest session in its folder', (impl) => {
  const h = hookHome({ impl });
  h.addSession(SESSION, '/work/repo');
  h.addSession('sess-elsewhere-3', '/work/other');
  h.addUsage(SESSION, 500);
  h.addUsage('sess-elsewhere-3', 1);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  // The hook was installed mid-session: no subagentStart was seen and the sub-agent has no calls yet.
  const r = h.run('preToolUse', { sessionId: 'agent-unmapped-7', cwd: '/work/repo' });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.match(h.log(), /unknown id agent-unmapped-7: measured against session sess-parent-1/);
  // A new main session (in the sessions table) is not measured against another one.
  h.addSession('sess-new-4', '/work/repo');
  assert.equal(h.run('preToolUse', { sessionId: 'sess-new-4', cwd: '/work/repo' }).stdout, '');
});

test('an unmapped sub-agent without a session in its folder still meets the day and month limits', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  assert.equal(h.run('preToolUse', { sessionId: 'agent-unmapped-8', cwd: '/nowhere' }).stdout, '', 'no session limit to apply');
  assert.match(h.log(), /unknown id agent-unmapped-8: no session found for its folder; only the day and month limits apply/);
  assert.equal(h.log().match(/unknown id agent-unmapped-8/g)?.length, 1, 'logged once');
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_DAY: 200, HARD_STOP_ASK: 0 });
  h.expireCache();
  assert.equal(decision(h.run('preToolUse', { sessionId: 'agent-unmapped-8' }).stdout)?.permissionDecision, 'deny');
  assert.equal(h.log().match(/unknown id agent-unmapped-8/g)?.length, 1, 'still logged once');
  assert.equal(fs.existsSync(path.join(h.state, 'sess-agent-unmapped-8.json')), false, 'no session total is kept for it');
});

test('no environment variable replaces the dialog programs', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  // The variables of the 0.5.x test hook change nothing.
  const elsewhere = path.join(h.home, 'decoy');
  fs.mkdirSync(elsewhere);
  const r = h.run('preToolUse', { sessionId: SESSION }, { COPILOT_METER_TEST_BIN: elsewhere, COPILOT_METER_TEST_PLATFORM: 'linux' });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  const { findTools } = require('../hook/token-alert');
  fs.writeFileSync(path.join(elsewhere, 'osascript.js'), '');
  const tools = findTools('darwin', { COPILOT_METER_TEST_BIN: elsewhere });
  assert.ok(!tools.osascript || tools.osascript === '/usr/bin/osascript');
});

test('HOOK-1: a sub-agent id is resolved to its session through agent_id', (impl) => {
  const h = hookHome({ impl });
  for (let i = 0; i < 3; i++) h.addUsage(SESSION, 100, { agent: AGENT });
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 200, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { sessionId: AGENT });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.equal(h.stateFile(`agent-${AGENT}`)?.trim(), SESSION);
});

test('HOOK-1: subagentStart maps a sub-agent that has no model calls yet', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 300);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 200, HARD_STOP_ASK: 0 });
  h.run('subagentStart', { sessionId: SESSION, agentId: AGENT, agentName: 'general-purpose' });
  const r = h.run('preToolUse', { sessionId: AGENT });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  h.run('subagentStop', { sessionId: SESSION, agentId: AGENT });
  assert.equal(fs.existsSync(path.join(h.state, `agent-${AGENT}`)), false);
});

test('HOOK-1: max effort of a sub-agent is its own latest call', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 1, { effort: 'high' });
  h.addUsage(SESSION, 1, { agent: AGENT, effort: 'max' });
  h.config({ HARD_STOP: 1, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_ASK: 0 });
  assert.equal(decision(h.run('preToolUse', { sessionId: AGENT }).stdout)?.permissionDecision, 'deny');
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '', 'the main agent runs on high');
  // A later main-agent call on max is seen through the incremental session totals.
  h.addUsage(SESSION, 1, { effort: 'max' });
  h.expireCache();
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
});

test('HOOK-7: Stop holds until the next user prompt, without a new dialog', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const env = { STUB_ANSWER: STOP };
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }, env).stdout)?.permissionDecision, 'deny');
  assert.equal(h.dialogs(), 1);
  h.expireCache();
  const again = decision(h.run('preToolUse', { sessionId: SESSION }, env).stdout);
  assert.equal(again?.permissionDecision, 'deny');
  assert.match(again.permissionDecisionReason, /The user chose Stop/);
  assert.equal(h.dialogs(), 1, 'no second dialog');

  h.run('userPromptSubmitted', { sessionId: SESSION, agentId: AGENT, prompt: 'from a sub-agent' });
  h.expireCache();
  h.run('preToolUse', { sessionId: SESSION }, env);
  assert.equal(h.dialogs(), 1, 'a sub-agent prompt does not release the Stop');

  h.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' });
  h.run('preToolUse', { sessionId: SESSION }, env);
  assert.equal(h.dialogs(), 2, 'asks again after the user prompt');
});

test('an unanswered dialog counts as Stop', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const d = decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW, STUB_GAVE_UP: '1' }).stdout);
  assert.equal(d?.permissionDecision, 'deny');
  assert.equal(fs.existsSync(path.join(h.state, `stopped-${SESSION}`)), true);
});

test('SEC-8 / UX-2: Allow lifts only the reached limit, by the configured step', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500, { effort: 'max' });
  // Day limit 100, step 50 credits; max-effort block also on.
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_REPEAT_CREDITS: 50 });
  const r = h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  assert.equal(r.stdout, '', 'allowed');
  assert.match(h.uiCalls(), /Allow \$0\.50 more today/);
  const [day, next] = String(h.stateFile('allow-day')).trim().split('|');
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(next, '550.00');

  // The day override does not lift the max-effort block: the next check asks about effort.
  h.expireCache();
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP });
  assert.equal(h.dialogs(), 2);
  assert.match(h.uiCalls().split('---').at(-2) || '', /reasoning effort max/);
});

test('Allow expires once the step is spent', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_REPEAT_CREDITS: 50 });
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  h.expireCache();
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '', 'still inside the step');
  h.addUsage(SESSION, 60);
  h.expireCache();
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP });
  assert.equal(h.dialogs(), 2, 'asks again after the step');
  assert.match(h.uiCalls(), /Allow \$0\.50 more in this session/);
});

test('a step of 0 allows for the rest of the period', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_MONTH: 100, HARD_STOP_REPEAT_CREDITS: 0 });
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  assert.match(h.uiCalls(), /Allow for the rest of this month/);
  assert.match(String(h.stateFile('allow-month')), /^\d{4}-\d{2}\|999999999999\n$/);
});

test('A session override does not apply to another session', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.addUsage('sess-other', 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  const r = h.run('preToolUse', { sessionId: 'sess-other' }, { STUB_ANSWER: STOP });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.equal(h.dialogs(), 2);
});

test('HOOK-6 / D2: unreadable usage allows by default, logs, and denies with fail-closed', async (impl) => {
  const h = hookHome({ impl });
  fs.writeFileSync(h.db, 'this is not a database');
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1 });
  const open = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(open.stdout, '');
  assert.equal(open.status, 0);
  assert.match(h.log(), /error: usage query failed/);
  assert.match(await eventually(() => h.uiCalls(), /Hard stops are not enforced/), /Hard stops are not enforced/);

  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1, HARD_STOP_FAIL_CLOSED: 1 });
  const closed = decision(h.run('preToolUse', { sessionId: SESSION }).stdout);
  assert.equal(closed?.permissionDecision, 'deny');
  assert.match(closed.permissionDecisionReason, /cannot read Copilot usage/);
});

test('a missing session store is reported, and fail-closed denies', (impl) => {
  const h = hookHome({ impl });
  fs.rmSync(h.db);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1, HARD_STOP_FAIL_CLOSED: 1 });
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
  assert.match(h.log(), /error: session store not readable/);
});

test('report fails loudly when usage cannot be read', (impl) => {
  const h = hookHome({ impl });
  fs.writeFileSync(h.db, 'garbage');
  const r = h.run('report');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage query failed/);
});

test('SEC-9 / HOOK-12: state files and environment values are not evaluated', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5);
  const marker = path.join(h.home, 'pwned');
  fs.mkdirSync(h.state, { recursive: true });
  fs.writeFileSync(path.join(h.state, `last-check-${SESSION}`), `now[$(touch ${marker})]`);
  h.run('postToolUse', { sessionId: SESSION });
  h.run('preToolUse', { sessionId: SESSION }, { TOKEN_ALERT_HARD_STOP: '1', TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL: `now[$(touch ${marker})]` });
  h.run('report', {}, { TOKEN_ALERT_MONTHLY_BUDGET: `1; system("touch ${marker}")` });
  assert.equal(fs.existsSync(marker), false);
});

test('SEC-9: the dialog timeout is a validated number', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP, TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT: '5\ndo shell script "id"' });
  assert.match(h.uiCalls(), /giving up after 60/);
  assert.doesNotMatch(h.uiCalls(), /do shell script/);
});

test('SEC-3: a line appended to config.env cannot override the first one', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 }, 'TOKEN_ALERT_HARD_STOP=0\n');
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
});

test('config.env wins over TOKEN_ALERT_* environment variables', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }, { TOKEN_ALERT_HARD_STOP: '0' }).stdout)?.permissionDecision, 'deny');
});

test('HOOK-9: a config.env without a final newline, or with CRLF line ends, is read in full', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  fs.writeFileSync(path.join(h.hookDir, 'config.env'), 'TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_ASK=0\nTOKEN_ALERT_HARD_STOP_MONTH=100');
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
  const w = hookHome({ impl });
  w.addUsage(SESSION, 500);
  fs.writeFileSync(path.join(w.hookDir, 'config.env'), 'TOKEN_ALERT_HARD_STOP=1\r\nTOKEN_ALERT_HARD_STOP_ASK=0\r\nTOKEN_ALERT_HARD_STOP_MONTH=100\r\n');
  assert.equal(decision(w.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
});

test('pause: hard stops paused until a future time allow the call', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0, HARD_STOP_PAUSED_UNTIL: Math.floor(Date.now() / 1000) + 600 });
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '');
});

test('HOOK-5: a lock left by a dead process is taken over at once', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const lock = path.join(h.state, 'ask-day.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner'), '999999 0123456789abcdef\n');
  const started = Date.now();
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP });
  assert.ok(Date.now() - started < 5000, 'no wait for a stale lock');
  assert.equal(h.dialogs(), 1);
  assert.equal(fs.existsSync(lock), false, 'lock released');
});

test('a lock whose pid now belongs to an unrelated live process is taken over once its heartbeat is stale', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const lock = path.join(h.state, 'ask-day.lock');
  fs.mkdirSync(lock, { recursive: true });
  const owner = path.join(lock, 'owner');
  // The pid of this test process: alive, but not the hook that left the lock.
  fs.writeFileSync(owner, `${process.pid} 0123456789abcdef\n`);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(owner, old, old);
  const started = Date.now();
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP });
  assert.ok(Date.now() - started < 5000, 'no wait for an abandoned lock');
  assert.equal(h.dialogs(), 1);
  assert.equal(fs.existsSync(lock), false, 'lock released');
});

test('a live lock owner keeps its lock while it renews the heartbeat', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  // The dialog stays open past the stale limit (15 s) of a lock that is not renewed.
  const asker = h.start('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW, STUB_SLEEP: '18' });
  await waitFor(() => h.dialogs() > 0, 'the dialog to open');
  const waiter = h.start('preToolUse', { sessionId: 'sess-other-2' }, { STUB_ANSWER: STOP });
  const [a, w] = await Promise.all([asker.done, waiter.done]);
  assert.equal(h.dialogs(), 1, 'the waiter did not take the lock over');
  assert.equal(a.stdout, '');
  assert.equal(w.stdout, '', 'the waiter is allowed by the day override it waited for');
});

test('HOOK-4: a sub-agent waiting on its session\'s dialog gets that answer', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  h.run('subagentStart', { sessionId: SESSION, agentId: AGENT });
  const asker = h.start('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW, STUB_SLEEP: '2' });
  await waitFor(() => h.dialogs() > 0, 'the dialog to open');
  const waiter = h.start('preToolUse', { sessionId: AGENT }, { STUB_ANSWER: STOP });
  const a = await asker.done;
  const w = await waiter.done;
  assert.equal(a.stdout, '');
  assert.equal(w.stdout, '', 'the waiter is allowed by the answer it waited for');
  assert.equal(h.dialogs(), 1);
});

test('HOOK-5: SIGTERM during the dialog counts as Stop and releases the lock', { skip: !unix && 'no POSIX signals on Windows' }, async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const run = h.start('preToolUse', { sessionId: SESSION }, { STUB_SLEEP: '20' });
  await waitFor(() => h.dialogs() > 0, 'the dialog to open');
  run.child.kill('SIGTERM');
  const started = Date.now();
  const r = await run.done;
  assert.ok(Date.now() - started < 3000, 'reacts to SIGTERM while the dialog is open');
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.equal(fs.existsSync(path.join(h.state, 'ask-day.lock')), false);
  assert.equal(fs.existsSync(path.join(h.state, `stopped-${SESSION}`)), true);
});

test('HOOK-11: report does not wait for stdin', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5);
  const { spawn } = require('child_process');
  assertScratch(h.home, h.hookDir, h.env());
  const p = spawn(...h.command('report'), { env: h.env() });
  let out = '';
  p.stdout.on('data', (c) => {
    out += c;
  });
  const started = Date.now();
  const status = await new Promise((r) => p.on('close', r));
  assert.ok(Date.now() - started < 3000);
  assert.equal(status, 0);
  assert.match(out, /Month:   5 \/ 1,900 credits \(\$0\.05\)/);
});

test('sessionEnd removes the session\'s override and stop files', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5);
  fs.mkdirSync(h.state, { recursive: true });
  const files = [`stopped-${SESSION}`, `allow-session-${SESSION}`, `allow-effort-${SESSION}`, `last-check-${SESSION}`];
  for (const f of files) fs.writeFileSync(path.join(h.state, f), '1\n');
  h.config({ SESSION_SUMMARY: 0 });
  h.run('sessionEnd', { sessionId: SESSION });
  for (const f of files) assert.equal(fs.existsSync(path.join(h.state, f)), false, f);
  assert.equal(fs.existsSync(path.join(h.state, `sess-${SESSION}.json`)), false);
});

test('the hook never calls jq; the Node.js hook needs no sqlite3, awk or bash', (impl) => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'hook', impl === 'node' ? 'token-alert.js' : 'token-alert.sh'), 'utf8').replace(/^\s*(#|\/\/|\*).*$/gm, '');
  assert.doesNotMatch(text, /\bjq\b/);
  if (impl === 'node') assert.doesNotMatch(text, /\b(sqlite3|awk|bash)\b/);
  // The shipped scripts read no test switch from the environment (bypass: an always-Allow stub).
  assert.doesNotMatch(text, /COPILOT_METER_TEST/);
});

test('report: digit grouping, dollars, and printf rounding (an exact tie goes to even)', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 1244.5);
  h.addUsage(SESSION, 122212);
  h.config({ MONTHLY_BUDGET: 100000, USD_PER_CREDIT: 0.125, HARD_STOP: 1, HARD_STOP_SESSION: 2.5 });
  const r = h.run('report');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Month: {3}123,456 \/ 100,000 credits \(\$15,432\.06\) — 123%$/m);
  assert.match(r.stdout, /^Hard stops: session 2\.5 · day 0 · month 0 credits \(0 = off\)$/m);
});

test('HOOK-8: with nothing enabled, postToolUse and agentStop exit before any query', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5000, { effort: 'max' });
  h.config({ POPUPS: 0, MAX_EFFORT_NOTICE: 0, HARD_STOP: 0, THROTTLE_SEC: 0 });
  h.run('postToolUse', { sessionId: SESSION });
  h.run('agentStop', { sessionId: SESSION });
  for (const f of ['last-check', `last-check-${SESSION}`, 'last-ok']) assert.equal(fs.existsSync(path.join(h.state, f)), false, f);
  assert.equal(h.log(), '');

  h.config({ POPUPS: 0, MAX_EFFORT_NOTICE: 1, HARD_STOP: 0, THROTTLE_SEC: 0 });
  h.run('agentStop', { sessionId: SESSION });
  assert.ok(fs.existsSync(path.join(h.state, 'last-ok')), 'one notice enabled: the check runs');
  assert.ok(fs.existsSync(path.join(h.state, `max-${SESSION}`)));
});

test('both implementations print the same report and decisions', (impl) => {
  if (impl === 'bash' || !BASH_OK) return;
  const n = hookHome({ impl: 'node' });
  const b = hookHome({ impl: 'bash' });
  for (const h of [n, b]) {
    h.addUsage(SESSION, 1234.5, { effort: 'max' });
    h.addUsage('sess-other', 10);
    h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0, MONTHLY_BUDGET: 1000 });
  }
  assert.equal(b.run('report').stdout, n.run('report').stdout);
  assert.equal(b.run('preToolUse', { sessionId: SESSION }).stdout, n.run('preToolUse', { sessionId: SESSION }).stdout);
});

// ---------------------------------------------------------------------------------------------
// Dialogs that did not run, killed hooks, budget markers

/** Replaces the stub UI programs by ones that record the call and fail without an answer. */
function breakUi(/** @type {ReturnType<typeof hookHome>} */ h, code = 3) {
  const bin = path.join(h.home, 'bin');
  for (const f of fs.readdirSync(bin).filter((n) => n.endsWith('.js'))) {
    fs.writeFileSync(path.join(bin, f), `require('fs').appendFileSync(process.env.STUB_CALLS, JSON.stringify({ tool: ${JSON.stringify(f)}, args: process.argv.slice(2), env: {}, dialog: true }) + '\\n');\nprocess.exit(${code});\n`);
  }
}

for (const platform of /** @type {const} */ (['darwin', 'linux'])) {
  test(`WIN-6: a dialog that fails to run blocks the call, but is not recorded as Stop (${platform})`, (impl) => {
    const h = hookHome({ impl, platform });
    h.addUsage(SESSION, 500);
    h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
    breakUi(h);
    const d = decision(h.run('preToolUse', { sessionId: SESSION }).stdout);
    assert.equal(d?.permissionDecision, 'deny');
    assert.match(d.permissionDecisionReason, /The confirmation dialog could not be shown\. Stop working and tell the user\.$/);
    assert.doesNotMatch(d.permissionDecisionReason, /user chose/);
    assert.equal(h.stateFile(`stopped-${SESSION}`), null);
    assert.match(h.log(), /the dialog could not be shown \(exit code 3\)/);
    assert.equal(fs.existsSync(path.join(h.state, `ask-${SESSION}.lock`)), false, 'lock released');
    // Still blocked on the next call, and an answer is accepted once the dialog works again.
    h.expireCache();
    assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
  });
}

test('WIN-12: a hook killed while it asks counts as Stop, until the next prompt', { skip: !unix && 'kills by pid; the takeover itself is tested below' }, async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const run = h.start('preToolUse', { sessionId: SESSION }, { STUB_SLEEP: '3' });
  await waitFor(() => h.dialogs() > 0, 'the dialog to open');
  process.kill(Number(fs.readFileSync(path.join(h.state, 'ask-day.lock', 'owner'), 'utf8').split(' ')[0]), 'SIGKILL');
  await run.done;
  h.expireCache();
  const d = decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW }).stdout);
  assert.equal(d?.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /The user chose Stop/);
  assert.equal(h.dialogs(), 1, 'not asked again in the same turn');
  assert.match(h.log(), /was ended before an answer; recorded as Stop/);
  h.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' });
  assert.equal(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW }).stdout, '');
  assert.equal(h.dialogs(), 2);
});

/** A dialog lock whose owner is dead. */
function deadLock(/** @type {ReturnType<typeof hookHome>} */ h, /** @type {string} */ name, /** @type {string} */ sid) {
  const lock = path.join(h.state, `ask-${name}.lock`);
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner'), `999999 0123456789abcdef ${sid}\n`);
  return lock;
}

test('WIN-12: a dead owner of a shared lock is recorded for its own session only', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  deadLock(h, 'day', SESSION);
  assert.equal(h.run('preToolUse', { sessionId: 'sess-other' }, { STUB_ANSWER: ALLOW }).stdout, '', 'the other session is asked');
  assert.equal(h.dialogs(), 1);
  assert.notEqual(h.stateFile(`stopped-${SESSION}`), null);
  assert.equal(h.stateFile('stopped-sess-other'), null);
});

test('WIN-12: a prompt sent after the hook was killed answers it: the next call asks', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const mine = deadLock(h, 'day', SESSION);
  const other = deadLock(h, 'month', 'sess-other');
  h.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' });
  assert.equal(fs.existsSync(mine), false);
  assert.equal(fs.existsSync(other), true, 'another session\'s lock stays');
  assert.equal(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW }).stdout, '');
  assert.equal(h.dialogs(), 1);
});

/** Name of the state file that starts with `prefix`. */
const stateName = (/** @type {ReturnType<typeof hookHome>} */ h, /** @type {string} */ prefix) => fs.readdirSync(h.state).find((f) => f.startsWith(prefix)) || '';

test('P4-6: levels recorded for another budget do not silence the new one', async (impl) => {
  const h = hookHome({ impl, platform: 'darwin' });
  h.addUsage(SESSION, 950);
  h.config({ MONTHLY_BUDGET: 1000, MAX_EFFORT_NOTICE: 0 });
  h.run('agentStop', { sessionId: SESSION });
  assert.match(await eventually(() => h.uiCalls(), /90% of monthly/), /90% of monthly/);
  const month = stateName(h, 'month-');
  // VS Code reads line 1 of a file of at most 64 bytes as the level.
  assert.equal(h.stateFile(month), '90\nbudget 1000\n');
  h.config({ MONTHLY_BUDGET: 1800, MAX_EFFORT_NOTICE: 0 });
  h.run('agentStop', { sessionId: SESSION });
  assert.match(await eventually(() => h.uiCalls(), /50% of monthly/), /Copilot: 50% of monthly/);
  assert.equal(h.stateFile(month), '50\nbudget 1800\n');
  h.run('agentStop', { sessionId: SESSION });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.calls().length, 2, 'once per level and budget');
});

test('P4-6: a marker of an earlier version (level only) still counts', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 950);
  h.config({ MONTHLY_BUDGET: 1000, WORKDAYS: 1, MAX_EFFORT_NOTICE: 0 });
  h.run('agentStop', { sessionId: SESSION });
  const month = stateName(h, 'month-');
  fs.writeFileSync(path.join(h.state, month), '90\n');
  await eventually(() => h.uiCalls(), /90% of monthly/);
  h.run('agentStop', { sessionId: SESSION });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(h.calls().length, 1);
});

test('WIN-18: the day starts at local midnight of TZ', (impl) => {
  const h = hookHome({ impl });
  const offset = 14 * 3600000; // Pacific/Kiritimati, UTC+14 all year
  const midnight = Math.floor((Date.now() + offset) / 86400000) * 86400000 - offset;
  h.addUsage(SESSION, 7, { at: new Date(midnight - 1000).toISOString() });
  h.addUsage(SESSION, 5, { at: new Date(midnight).toISOString() });
  assert.match(h.run('report', {}, { TZ: 'Pacific/Kiritimati' }).stdout, /^Today: {3}5 credits/m);
});

// ---------------------------------------------------------------------------------------------
// TOKEN_ALERT_SYSTEM_ALERTS=0: alerts only inside VS Code

/** Parses a notice the way VS Code does, within its limits. */
function readNotice(/** @type {ReturnType<typeof hookHome>} */ h, /** @type {string} */ kind) {
  const text = h.stateFile(`vscode-notice-${kind}.json`);
  if (text === null) return null;
  assert.ok(Buffer.byteLength(text) <= 4096);
  const o = JSON.parse(text);
  assert.deepEqual(Object.keys(o), ['at', 'kind', 'text']);
  assert.equal(o.kind, kind);
  assert.ok(Number.isInteger(o.at) && Math.abs(Date.now() / 1000 - o.at) < 60, 'epoch seconds');
  assert.ok(o.text.length > 0 && o.text.length <= 300, `${o.text.length} characters`);
  assert.doesNotMatch(o.text, /[\u0000-\u001f\u007f-\u009f\ufffd]/);
  return o;
}
const settle = () => new Promise((r) => setTimeout(r, 400));

test('system alerts off: no notification or popup, no "already shown" marker, a session-end notice', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 1000, { effort: 'max' });
  h.config({ SYSTEM_ALERTS: 0, THROTTLE_SEC: 0 });
  h.run('postToolUse', { sessionId: SESSION });
  h.run('agentStop', { sessionId: SESSION });
  assert.equal(readNotice(h, 'session-end'), null);
  h.run('sessionEnd', { sessionId: SESSION });
  const n = readNotice(h, 'session-end');
  assert.match(n.text, /^Copilot session cost: 1,000 credits \(\$10\.00\)\. Today 1,000 cr \(\$10\.00\) · Month 1,000\/1,900 \(\$10\.00\)$/);
  assert.deepEqual(fs.readdirSync(h.state).filter((f) => /^(month|day|max)-/.test(f)), []);
  assert.doesNotMatch(h.log(), /% reached/);
  await settle();
  assert.equal(h.calls().length, 0);
});

test('system alerts off: no session-end notice when the session summary is off', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 1000);
  h.config({ SYSTEM_ALERTS: 0, SESSION_SUMMARY: 0 });
  h.run('sessionEnd', { sessionId: SESSION });
  assert.equal(readNotice(h, 'session-end'), null);
});

test('system alerts: missing, 1 or an invalid value keep today\'s alerts and write no notice', async (impl) => {
  for (const values of /** @type {Record<string, string|number>[]} */ ([{}, { SYSTEM_ALERTS: 1 }, { SYSTEM_ALERTS: 7 }])) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 1000);
    h.config({ HARD_STOP: 1, ...values });
    h.run('sessionEnd', { sessionId: SESSION });
    const text = await eventually(() => h.uiCalls(), /50% of monthly[\s\S]*session cost|session cost[\s\S]*50% of monthly/);
    assert.match(text, /50% of monthly/);
    assert.match(text, /session cost/);
    assert.ok(stateName(h, 'month-'));
    assert.equal(stateName(h, 'vscode-notice-'), '');
  }
});

test('system alerts off: an "ask off" hard stop still denies and leaves one notice per session', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ SYSTEM_ALERTS: 0, HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const payload = { sessionId: SESSION, toolName: 'bash', toolArgs: { command: 'SECRET-PROMPT' }, prompt: 'SECRET-PROMPT' };
  assert.equal(decision(h.run('preToolUse', payload).stdout)?.permissionDecision, 'deny');
  const n = readNotice(h, 'hard-stop');
  assert.equal(n.text, 'Copilot Spend Guard: hard stop. This session has used 500 AI credits ($5.00). Limit: 100 ($1.00). Session $5.00 · today $5.00 · month $5.00.');
  fs.rmSync(path.join(h.state, 'vscode-notice-hard-stop.json'));
  h.expireCache();
  assert.equal(decision(h.run('preToolUse', payload).stdout)?.permissionDecision, 'deny');
  assert.equal(readNotice(h, 'hard-stop'), null, 'not written again for the same session');
  await settle();
  assert.equal(h.calls().length, 0);
});

test('system alerts off: the hard-stop question is still asked and its answer holds', async (impl) => {
  for (const [answer, denied] of /** @type {[string, boolean][]} */ ([[ALLOW, false], [STOP, true]])) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 500);
    h.config({ SYSTEM_ALERTS: 0, HARD_STOP: 1, HARD_STOP_SESSION: 100 });
    const d = decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: answer }).stdout);
    assert.equal(d?.permissionDecision === 'deny', denied);
    assert.equal(h.dialogs(), 1);
    assert.equal(stateName(h, 'vscode-notice-'), '');
  }
});

test('system alerts off: unreadable usage leaves a notice at most once an hour, also with fail-closed', async (impl) => {
  for (const failClosed of [0, 1]) {
    const h = hookHome({ impl });
    fs.writeFileSync(h.db, 'this is not a database');
    h.config({ SYSTEM_ALERTS: 0, HARD_STOP: 1, HARD_STOP_DAY: 1, HARD_STOP_FAIL_CLOSED: failClosed });
    const r = h.run('preToolUse', { sessionId: SESSION });
    assert.equal(r.status, 0);
    assert.equal(decision(r.stdout)?.permissionDecision, failClosed ? 'deny' : undefined);
    assert.match(readNotice(h, 'not-enforced').text, failClosed ? /^Copilot Spend Guard cannot read usage\. Hard stops block every tool call/ : /^Copilot Spend Guard cannot read usage\. Hard stops are not enforced\. usage query failed/);
    fs.rmSync(path.join(h.state, 'vscode-notice-not-enforced.json'));
    h.run('preToolUse', { sessionId: SESSION });
    assert.equal(readNotice(h, 'not-enforced'), null);
    await settle();
    assert.equal(h.calls().length, 0);
  }
});

test('system alerts off: quotes, backslashes, control and non-ASCII characters in a notice, cut to 300 characters', (impl) => {
  const h = hookHome({ impl });
  h.config({ SYSTEM_ALERTS: 0, HARD_STOP: 1, HARD_STOP_DAY: 1 });
  // The text names the store, so a copilot home with such a name carries the characters into it.
  const names = [unix ? 'a "q" \\ b\tдом 😀' : "a 'q' дом 😀", 'ж'.repeat(120), `x${'ж'.repeat(120)}`, `xx${'😀'.repeat(60)}`];
  for (const name of names) {
    const home = path.join(h.home, name);
    const dir = path.join(home, 'hooks', 'token-alert');
    fs.cpSync(h.hookDir, dir, { recursive: true });
    const env = h.env({ COPILOT_HOME: home });
    assertScratch(home, dir, env);
    const [file, args] = unix ? ['/bin/bash', [path.join(dir, 'token-alert.sh'), 'preToolUse']] : [process.execPath, [path.join(dir, 'token-alert.js'), 'preToolUse']];
    const r = require('child_process').spawnSync(file, args, { input: JSON.stringify({ sessionId: SESSION }), env, encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout], [0, '']);
    const n = readNotice({ ...h, stateFile: (f) => (fs.existsSync(path.join(dir, 'state', f)) ? fs.readFileSync(path.join(dir, 'state', f), 'utf8') : null) }, 'not-enforced');
    assert.match(n.text, /^Copilot Spend Guard cannot read usage\. Hard stops are not enforced\. session store not readable: /);
    if (name === names[0]) assert.ok(n.text.includes(name.replace('\t', ' ')) || n.text.endsWith('...'), n.text);
  }
});

test('system alerts off: the daily cleanup and sessionEnd keep the notices', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5);
  h.config({ SYSTEM_ALERTS: 0 });
  fs.mkdirSync(h.state, { recursive: true });
  for (const kind of ['not-enforced', 'hard-stop']) fs.writeFileSync(path.join(h.state, `vscode-notice-${kind}.json`), '{}\n');
  h.run('sessionEnd', { sessionId: SESSION });
  assert.ok(stateName(h, 'cleaned-'), 'the cleanup ran');
  assert.deepEqual(fs.readdirSync(h.state).filter((f) => f.startsWith('vscode-notice-')).sort(), ['vscode-notice-hard-stop.json', 'vscode-notice-not-enforced.json', 'vscode-notice-session-end.json']);
});

test('system alerts off: the popup command prints the summary instead', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5);
  h.config({ SYSTEM_ALERTS: 0 });
  const r = h.run('popup');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^Month: {3}5 \/ 1,900 credits/m);
  await settle();
  assert.equal(h.calls().length, 0);
});
