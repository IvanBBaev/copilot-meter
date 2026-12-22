'use strict';

const nodeTest = require('node:test');

// The hook targets macOS (BSD date, osascript, /usr/bin/sqlite3): skip its tests elsewhere instead of failing.
const SKIP = process.platform === 'darwin' ? false : 'the token-alert hook runs on macOS only';
/** @param {string} name @param {() => unknown} fn */
const test = (name, fn) => nodeTest(name, { skip: SKIP }, fn);
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { hookHome, decision, tempDir } = require('./helpers');

const SESSION = 'sess-parent-1';
const AGENT = 'agent-child-1';
const ALLOW = 'button returned:Allow, gave up:false';
const STOP = 'button returned:Stop, gave up:false';

test('hard stops off: preToolUse allows without output', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 0, HARD_STOP_SESSION: 100 });
  const r = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('session limit denies with valid JSON when asking is off (no jq needed)', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(r.status, 0);
  const d = decision(r.stdout);
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /This session has used 500 AI credits/);
  assert.doesNotMatch(d.permissionDecisionReason, /settings|dialog/, 'the model is not told where the switch is');
});

test('HOOK-1: a sub-agent id is resolved to its session through agent_id', () => {
  const h = hookHome();
  for (let i = 0; i < 3; i++) h.addUsage(SESSION, 100, { agent: AGENT });
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 200, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { sessionId: AGENT });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.equal(fs.readFileSync(path.join(h.state, `agent-${AGENT}`), 'utf8').trim(), SESSION);
});

test('HOOK-1: subagentStart maps a sub-agent that has no model calls yet', () => {
  const h = hookHome();
  h.addUsage(SESSION, 300);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 200, HARD_STOP_ASK: 0 });
  h.run('subagentStart', { sessionId: SESSION, agentId: AGENT, agentName: 'general-purpose' });
  const r = h.run('preToolUse', { sessionId: AGENT });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  h.run('subagentStop', { sessionId: SESSION, agentId: AGENT });
  assert.equal(fs.existsSync(path.join(h.state, `agent-${AGENT}`)), false);
});

test('HOOK-1: max effort of a sub-agent is its own latest call', () => {
  const h = hookHome();
  h.addUsage(SESSION, 1, { effort: 'high' });
  h.addUsage(SESSION, 1, { agent: AGENT, effort: 'max' });
  h.config({ HARD_STOP: 1, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_ASK: 0 });
  assert.equal(decision(h.run('preToolUse', { sessionId: AGENT }).stdout)?.permissionDecision, 'deny');
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '', 'the main agent runs on high');
});

test('HOOK-7: Stop holds until the next user prompt, without a new dialog', () => {
  const h = hookHome();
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

test('SEC-8 / UX-2: Allow lifts only the reached limit, by the configured step', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500, { effort: 'max' });
  // Day limit 100, step 50 credits; max-effort block also on.
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_REPEAT_CREDITS: 50 });
  const r = h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  assert.equal(r.stdout, '', 'allowed');
  assert.match(h.osascriptCalls(), /Allow \$0\.50 more today/);
  const [day, next] = fs.readFileSync(path.join(h.state, 'allow-day'), 'utf8').trim().split('|');
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(next, '550.00');

  // The day override does not lift the max-effort block: the next check asks about effort.
  h.expireCache();
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP });
  assert.equal(h.dialogs(), 2);
  assert.match(h.osascriptCalls().split('---').at(-2) || '', /reasoning effort max/);
});

test('Allow expires once the step is spent', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_REPEAT_CREDITS: 50 });
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  h.expireCache();
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '', 'still inside the step');
  h.addUsage(SESSION, 60);
  h.expireCache();
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP });
  assert.equal(h.dialogs(), 2, 'asks again after the step');
  assert.match(h.osascriptCalls(), /Allow \$0\.50 more in this session/);
});

test('A session override does not apply to another session', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.addUsage('sess-other', 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  const r = h.run('preToolUse', { sessionId: 'sess-other' }, { STUB_ANSWER: STOP });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.equal(h.dialogs(), 2);
});

/** Background notifications reach the stub a moment after the hook exits. */
async function eventually(/** @type {() => string} */ read, /** @type {RegExp} */ re) {
  for (let i = 0; i < 40 && !re.test(read()); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(read(), re);
}

test('HOOK-6 / D2: unreadable usage allows by default, logs, and denies with fail-closed', async () => {
  const h = hookHome();
  fs.writeFileSync(h.db, 'this is not a database');
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1 });
  const open = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(open.stdout, '');
  assert.match(h.log(), /error: usage query failed/);
  await eventually(() => h.osascriptCalls(), /Hard stops are not enforced/);

  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1, HARD_STOP_FAIL_CLOSED: 1 });
  const closed = decision(h.run('preToolUse', { sessionId: SESSION }).stdout);
  assert.equal(closed?.permissionDecision, 'deny');
  assert.match(closed.permissionDecisionReason, /cannot read Copilot usage/);
});

test('report fails loudly when usage cannot be read', () => {
  const h = hookHome();
  fs.writeFileSync(h.db, 'garbage');
  const r = h.run('report');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage query failed/);
});

test('SEC-9 / HOOK-12: state files and environment values are not evaluated', () => {
  const h = hookHome();
  h.addUsage(SESSION, 5);
  const marker = path.join(h.home, 'pwned');
  fs.mkdirSync(h.state, { recursive: true });
  fs.writeFileSync(path.join(h.state, 'last-check'), `now[$(touch ${marker})]`);
  h.run('postToolUse', { sessionId: SESSION });
  h.run('preToolUse', { sessionId: SESSION }, { TOKEN_ALERT_HARD_STOP: '1', TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL: `now[$(touch ${marker})]` });
  h.run('report', {}, { TOKEN_ALERT_MONTHLY_BUDGET: `1; system("touch ${marker}")` });
  assert.equal(fs.existsSync(marker), false);
});

test('SEC-9: the dialog timeout is a validated number', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP, TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT: '5\ndo shell script "id"' });
  assert.match(h.osascriptCalls(), /giving up after 60/);
  assert.doesNotMatch(h.osascriptCalls(), /do shell script/);
});

test('SEC-3: a line appended to config.env cannot override the first one', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 }, 'TOKEN_ALERT_HARD_STOP=0\n');
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
});

test('HOOK-9: a config.env without a final newline is read in full', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  fs.writeFileSync(path.join(h.hookDir, 'config.env'), 'TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_ASK=0\nTOKEN_ALERT_HARD_STOP_MONTH=100');
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
});

test('pause: hard stops paused until a future time allow the call', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0, HARD_STOP_PAUSED_UNTIL: Math.floor(Date.now() / 1000) + 600 });
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '');
});

test('HOOK-5: a lock left by a dead process is taken over at once', () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const lock = path.join(h.state, 'ask-day.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'pid'), '999999\n');
  const started = Date.now();
  h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP });
  assert.ok(Date.now() - started < 5000, 'no wait for a stale lock');
  assert.equal(h.dialogs(), 1);
  assert.equal(fs.existsSync(lock), false, 'lock released');
});

test('HOOK-4: a sub-agent waiting on its session\'s dialog gets that answer', async () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  h.run('subagentStart', { sessionId: SESSION, agentId: AGENT });
  const asker = h.start('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW, STUB_SLEEP: '2' });
  await new Promise((r) => setTimeout(r, 700));
  const waiter = h.run('preToolUse', { sessionId: AGENT }, { STUB_ANSWER: STOP });
  const a = await asker.done;
  assert.equal(a.stdout, '');
  assert.equal(waiter.stdout, '', 'the waiter is allowed by the answer it waited for');
  assert.equal(h.dialogs(), 1);
});

test('HOOK-5: SIGTERM during the dialog counts as Stop and releases the lock', async () => {
  const h = hookHome();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const run = h.start('preToolUse', { sessionId: SESSION }, { STUB_SLEEP: '20' });
  await new Promise((r) => setTimeout(r, 1000));
  run.child.kill('SIGTERM');
  const started = Date.now();
  const r = await run.done;
  assert.ok(Date.now() - started < 3000, 'reacts to SIGTERM while the dialog is open');
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.equal(fs.existsSync(path.join(h.state, 'ask-day.lock')), false);
  assert.equal(fs.existsSync(path.join(h.state, `stopped-${SESSION}`)), true);
});

test('HOOK-11: report does not wait for stdin', async () => {
  const h = hookHome();
  h.addUsage(SESSION, 5);
  const { spawn } = require('child_process');
  const p = spawn(path.join(h.hookDir, 'token-alert.sh'), ['report'], { env: h.env() });
  let out = '';
  p.stdout.on('data', (c) => { out += c; });
  const started = Date.now();
  const status = await new Promise((r) => p.on('close', r));
  assert.ok(Date.now() - started < 3000);
  assert.equal(status, 0);
  assert.match(out, /Month:/);
});

test('sessionEnd removes the session\'s override and stop files', () => {
  const h = hookHome();
  h.addUsage(SESSION, 5);
  fs.mkdirSync(h.state, { recursive: true });
  for (const f of [`stopped-${SESSION}`, `allow-session-${SESSION}`, `allow-effort-${SESSION}`]) fs.writeFileSync(path.join(h.state, f), '1\n');
  h.config({ SESSION_SUMMARY: 0 });
  h.run('sessionEnd', { sessionId: SESSION });
  for (const f of [`stopped-${SESSION}`, `allow-session-${SESSION}`, `allow-effort-${SESSION}`]) assert.equal(fs.existsSync(path.join(h.state, f)), false, f);
});

test('the hook never calls jq', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'hook', 'token-alert.sh'), 'utf8');
  assert.doesNotMatch(text.replace(/^#.*$/gm, ''), /\bjq\b/);
  assert.ok(tempDir());
});
