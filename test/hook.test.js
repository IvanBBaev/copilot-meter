'use strict';

// Behaviour of the Copilot CLI hook, run as Copilot CLI runs it. Both implementations must behave
// the same: every case runs against the Node.js hook (hook/token-alert.js, started by token-alert.sh
// with the recorded runtime) and against the bash hook (hook/token-alert.sh alone).

const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { localDay } = require('../hook-state');
const { hookHome, decision, eventually, waitFor, assertScratch, BASH_OK, DatabaseSync } = require('./hook-helpers');

// One hook per file, so that the two run at the same time: hook-bash.test.js loads this file for bash.
const BASH_FILE = require.main !== module;
/** The bash hook runs on macOS and Linux with /usr/bin/sqlite3. */
const IMPLS = /** @type {Array<'bash' | 'node'>} */ (BASH_FILE ? ['bash'] : ['node']);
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
/** A test that is not repeated for each hook. */
const once = BASH_FILE ? () => {} : nodeTest;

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

// Sub-agents of sub-agents, with the payloads Copilot CLI's runtime 1.0.125 sends: a tool call has the
// agent's id as sessionId and agentId; subagentStart of a nested one has an internal id as sessionId.
const CHAIN = ['0958c03e-0000-4000-8000-000000000001', '0958c03e-0000-4000-8000-000000000002', '0958c03e-0000-4000-8000-000000000003'];
const parentOf = (/** @type {number} */ depth) => (depth === 1 ? SESSION : CHAIN[depth - 2]);
const agentCall = (/** @type {number} */ depth, more = {}) => ({
  sessionId: CHAIN[depth - 1], timestamp: Date.now(), cwd: '/work/repo', toolCallId: 'call_1', toolName: 'bash', toolArgs: { command: 'ls' },
  agentId: CHAIN[depth - 1], agentType: 'general-purpose', parentAgentId: parentOf(depth), ...more,
});
const agentStart = (/** @type {number} */ depth) => ({
  sessionId: depth === 1 ? SESSION : `8dc8268c-0000-4000-8000-00000000000${depth}`, timestamp: Date.now(), cwd: '/work/repo', transcriptPath: '',
  agentName: 'general-purpose', agentId: CHAIN[depth - 1], agentType: 'general-purpose', parentAgentId: parentOf(depth),
});
/** A session at 500 credits with sub-agents three deep, and a busy unrelated session in the same folder. */
function nestedHome(/** @type {'bash'|'node'} */ impl, /** @type {Record<string, string|number>} */ config = {}) {
  const h = hookHome({ impl });
  for (const id of [SESSION, 'sess-unrelated']) h.addSession(id, '/work/repo');
  h.addUsage(SESSION, 500);
  h.addUsage('sess-unrelated', 9000, { effort: 'max' });
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0, ...config });
  return h;
}
const mapped = (/** @type {ReturnType<typeof hookHome>} */ h, /** @type {number} */ depth) => h.stateFile(`agent-${CHAIN[depth - 1]}`);
const reasonOf = (/** @type {{ stdout: string }} */ r) => decision(r.stdout)?.permissionDecisionReason || '';

test('nested sub-agents, 2 and 3 deep: the session limit, a held Stop and Allow are those of the session', (impl) => {
  const h = nestedHome(impl, { HARD_STOP_ASK: 1, HARD_STOP_REPEAT_CREDITS: 50 });
  for (const depth of [1, 2, 3]) {
    h.run('subagentStart', agentStart(depth));
    assert.equal(mapped(h, depth), `${SESSION}\n${parentOf(depth)}\n`);
  }
  assert.match(reasonOf(h.run('preToolUse', agentCall(3), { STUB_ANSWER: STOP })), /This session has used 500 AI credits.*The user chose Stop/);
  assert.notEqual(h.stateFile(`stopped-${SESSION}`), null, 'recorded for the session');
  for (const depth of [2, 3]) {
    h.expireCache();
    assert.match(reasonOf(h.run('preToolUse', agentCall(depth), { STUB_ANSWER: ALLOW })), /The user chose Stop/);
  }
  assert.equal(h.dialogs(), 1, 'a held Stop asks nobody again');
  assert.equal(h.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' }, { STUB_ANSWER: ALLOW }).stdout, '');
  h.expireCache();
  assert.equal(h.run('preToolUse', agentCall(2), { STUB_ANSWER: STOP }).stdout, '');
  assert.equal(h.stateFile(`allow-session-${SESSION}`), '550|100:50\n');
  assert.equal(h.run('preToolUse', agentCall(3), { STUB_ANSWER: STOP }).stdout, '', 'the Allow counts at every depth');
  assert.equal(h.dialogs(), 2);
  h.addUsage(SESSION, 60, { agent: CHAIN[2] });
  h.expireCache();
  assert.match(reasonOf(h.run('preToolUse', agentCall(3), { STUB_ANSWER: STOP })), /has used 560/, 'and ends for all of them');
});

test('nested sub-agents: max effort is the agent\'s own, and allowed for the session', (impl) => {
  const h = nestedHome(impl, { HARD_STOP_SESSION: 0, HARD_STOP_MAX_EFFORT: 1 });
  for (const depth of [1, 2, 3]) h.run('subagentStart', agentStart(depth));
  h.addUsage(SESSION, 1, { agent: CHAIN[1], effort: 'max' });
  assert.match(reasonOf(h.run('preToolUse', agentCall(2))), /reasoning effort max/);
  assert.equal(h.run('preToolUse', agentCall(3)).stdout, '', 'another agent, on high');
  h.addUsage(SESSION, 1, { agent: CHAIN[2], effort: 'max' });
  h.expireCache();
  assert.match(reasonOf(h.run('preToolUse', agentCall(3))), /reasoning effort max/);
  fs.writeFileSync(path.join(h.state, `allow-effort-${SESSION}`), '1\n');
  h.expireCache();
  assert.match(reasonOf(h.run('preToolUse', agentCall(3))), /reasoning effort max/, 'no lift while asking is off');
  h.config({ HARD_STOP: 1, HARD_STOP_MAX_EFFORT: 1 });
  assert.equal(h.run('preToolUse', agentCall(3), { STUB_ANSWER: STOP }).stdout, '');
});

test('nested sub-agents: a tool call before subagentStart, and after an ancestor has ended', (impl) => {
  const h = nestedHome(impl);
  h.run('subagentStart', agentStart(1));
  assert.match(reasonOf(h.run('preToolUse', agentCall(2))), /has used 500/, 'its own start was not seen');
  assert.equal(mapped(h, 2), `${SESSION}\n${CHAIN[0]}\n`, 'remembered');
  h.run('subagentStop', { ...agentStart(1), agentId: CHAIN[0] });
  assert.equal(mapped(h, 1), null);
  h.expireCache();
  assert.match(reasonOf(h.run('preToolUse', agentCall(2))), /has used 500/, 'a background agent outlives its parent');
  h.run('subagentStart', agentStart(3));
  assert.match(reasonOf(h.run('preToolUse', agentCall(3))), /has used 500/);

  // No start was seen at all: the store's rows of the parent carry the session.
  const late = nestedHome(impl);
  late.addUsage(SESSION, 1, { agent: CHAIN[1] });
  assert.match(reasonOf(late.run('preToolUse', agentCall(3))), /has used 501/);
  assert.equal(mapped(late, 3), `${SESSION}\n${CHAIN[1]}\n`);
});

test('nested sub-agents: map files of the earlier version, with the wrong parent, are corrected', (impl) => {
  const h = nestedHome(impl);
  fs.mkdirSync(h.state, { recursive: true });
  fs.writeFileSync(path.join(h.state, `agent-${CHAIN[0]}`), `${SESSION}\n`);
  for (const d of [2, 3]) fs.writeFileSync(path.join(h.state, `agent-${CHAIN[d - 1]}`), `${agentStart(d).sessionId}\n`);
  // Depth 3 first: its parent's file is still wrong, so the store has to tell.
  h.addUsage(SESSION, 1, { agent: CHAIN[1] });
  assert.match(reasonOf(h.run('preToolUse', agentCall(3))), /has used 501/);
  assert.match(reasonOf(h.run('preToolUse', agentCall(2))), /has used 501/);
  for (const d of [2, 3]) assert.equal(mapped(h, d), `${SESSION}\n${parentOf(d)}\n`);

  // A start below a wrong file inherits it; it is corrected as soon as the parent's file is.
  const g = nestedHome(impl);
  g.run('subagentStart', agentStart(1));
  fs.writeFileSync(path.join(g.state, `agent-${CHAIN[1]}`), `${agentStart(2).sessionId}\n`);
  g.run('subagentStart', agentStart(3));
  g.run('preToolUse', agentCall(2));
  assert.match(reasonOf(g.run('preToolUse', agentCall(3))), /has used 500/);
});

test('nested sub-agents: an unknown parent or a cycle ends, and is never measured against another session', (impl) => {
  const h = nestedHome(impl);
  for (const [depth, more] of /** @type {[number, object][]} */ ([[3, {}], [2, { parentAgentId: CHAIN[1] }]])) {
    const r = h.run('preToolUse', agentCall(depth, more));
    assert.deepEqual([r.status, r.stdout], [0, ''], 'only the day and month limits');
  }
  fs.writeFileSync(path.join(h.state, `agent-${CHAIN[0]}`), `${CHAIN[2]}\n${CHAIN[2]}\n`);
  fs.writeFileSync(path.join(h.state, `agent-${CHAIN[1]}`), `${CHAIN[0]}\n${CHAIN[0]}\n`);
  h.expireCache();
  h.run('subagentStart', agentStart(3));
  for (const depth of [2, 3]) assert.deepEqual([h.run('preToolUse', agentCall(depth)).stdout], ['']);
  assert.doesNotMatch(h.log(), /measured against|error:/);
  assert.equal(h.log().match(new RegExp(`sub-agent ${CHAIN[2]}: the store has no session`, 'g'))?.length, 1, 'logged once');
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0, HARD_STOP_DAY: 200 });
  h.expireCache();
  assert.match(reasonOf(h.run('preToolUse', agentCall(3))), /Today's usage/);
  // The store learns the agent's session: the cycle no longer matters.
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  h.addUsage(SESSION, 1, { agent: CHAIN[2] });
  h.expireCache();
  assert.match(reasonOf(h.run('preToolUse', agentCall(3))), /has used 501/);
});

test('nested sub-agents: parentAgentId counts at the top level of an agent\'s own call only', (impl) => {
  const h = nestedHome(impl);
  // Written by the model, or about someone else.
  h.run('preToolUse', { sessionId: 'sess-unrelated', toolArgs: { agentId: 'sess-unrelated', parentAgentId: SESSION } });
  h.run('preToolUse', { sessionId: 'sess-unrelated', agentId: CHAIN[0], parentAgentId: SESSION });
  assert.equal(h.stateFile('agent-sess-unrelated'), null);
  h.run('subagentStart', agentStart(1));
  h.run('sessionEnd', { sessionId: CHAIN[0] });
  fs.writeFileSync(path.join(h.state, `stopped-${SESSION}`), '');
  h.run('sessionEnd', { sessionId: CHAIN[0] });
  assert.notEqual(h.stateFile(`stopped-${SESSION}`), null, 'the end of a sub-agent does not clear the session\'s Stop');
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

  h.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' }, env);
  assert.equal(h.dialogs(), 2, 'the user prompt asks again');
  h.run('preToolUse', { sessionId: SESSION }, env);
  assert.equal(h.dialogs(), 2, 'and its tool calls do not');
});

test('HS-4: an unanswered dialog blocks like Stop, but is not called the user\'s choice', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const d = decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW, STUB_GAVE_UP: '1' }).stdout);
  assert.equal(d?.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /Nobody answered the confirmation question in time\. Do not retry/);
  assert.equal(h.stateFile(`stopped-${SESSION}`), 'unanswered\n');
  assert.match(h.log(), /hard stop: no answer, stopped \(day, session /);
  h.expireCache();
  const again = decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW }).stdout);
  assert.deepEqual(again, d, 'held, with the same words');
  assert.equal(h.dialogs(), 1, 'and not asked again before the next prompt');
  h.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' });
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP }).stdout)?.permissionDecision, 'deny');
  assert.equal(h.stateFile(`stopped-${SESSION}`), '', 'a chosen Stop');
  assert.match(h.log(), /hard stop: stopped \(day, session /);
});

test('SEC-8 / UX-2: Allow lifts only the reached limit, by the configured step', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500, { effort: 'max' });
  // Day limit 100, step 50 credits; max-effort block also on.
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_REPEAT_CREDITS: 50 });
  const r = h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW });
  assert.equal(r.stdout, '', 'allowed');
  assert.match(h.uiCalls(), /Allow \$0\.50 more today/);
  const [day, next, terms] = String(h.stateFile('allow-day')).trim().split('|');
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(next, '550');
  assert.equal(terms, '100:50', 'the limit and the step it was given for');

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
  assert.match(String(h.stateFile('allow-month')), /^\d{4}-\d{2}-\d{2}\|999999999999\|[0-9.]+:0\n$/);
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

test('HOOK-6 / D2: unreadable usage denies by default, logs, and allows with fail-closed off', async (impl) => {
  const h = hookHome({ impl });
  fs.writeFileSync(h.db, 'this is not a database');
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1, HARD_STOP_FAIL_CLOSED: 0 });
  const open = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(open.stdout, '');
  assert.equal(open.status, 0);
  assert.match(h.log(), /error: usage query failed/);
  assert.match(await eventually(() => h.uiCalls(), /Hard stops are not enforced/), /Hard stops are not enforced/);

  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1 });
  const closed = decision(h.run('preToolUse', { sessionId: SESSION }).stdout);
  assert.equal(closed?.permissionDecision, 'deny');
  assert.match(closed.permissionDecisionReason, /cannot read Copilot usage.*pause hard stops/);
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
  assert.match(r.stdout, /^Hard stops: prompt 0 · session 2\.5 · day 0 · month 0 credits \(0 = off\)$/m);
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
  // The denial names config.env, which is in another scratch home for each.
  const denial = (/** @type {ReturnType<typeof hookHome>} */ h) => h.run('preToolUse', { sessionId: SESSION }).stdout.replace(/'[^' ]*config\.env'/, 'CONFIG');
  assert.match(denial(n), /CONFIG/);
  assert.equal(denial(b), denial(n));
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
  assert.match(d.permissionDecisionReason, /Nobody answered the confirmation question in time/);
  assert.equal(h.dialogs(), 1, 'not asked again in the same turn');
  assert.match(h.log(), /was ended before an answer; recorded as Stop/);
  assert.equal(h.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' }, { STUB_ANSWER: ALLOW }).stdout, '');
  assert.equal(h.dialogs(), 2);
  assert.equal(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP }).stdout, '');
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

test('WIN-12: a prompt sent after the hook was killed answers it: the prompt asks', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  const mine = deadLock(h, 'day', SESSION);
  const other = deadLock(h, 'month', 'sess-other');
  assert.equal(h.run('userPromptSubmitted', { sessionId: SESSION, prompt: 'go on' }, { STUB_ANSWER: ALLOW }).stdout, '');
  assert.equal(fs.existsSync(mine), false);
  assert.equal(fs.existsSync(other), true, 'another session\'s lock stays');
  assert.doesNotMatch(h.log(), /recorded as Stop/);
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
  h.config({ SYSTEM_ALERTS: 0, HARD_STOP: 1, HARD_STOP_DAY: 1, HARD_STOP_FAIL_CLOSED: 0 });
  // The text names the store, so a copilot home with such a name carries the characters into it.
  const names = [unix ? 'a "q" \\ b\tдом 😀' : "a 'q' дом 😀", 'ж'.repeat(120), `x${'ж'.repeat(120)}`, `xx${'😀'.repeat(60)}`];
  for (const name of names) {
    const home = path.join(h.home, name);
    const dir = path.join(home, 'hooks', 'token-alert');
    // Not cpSync: on Windows, Node.js 22 gets a folder name with non-ASCII characters wrong.
    for (const f of fs.readdirSync(h.hookDir, { recursive: true, withFileTypes: true }).filter((x) => x.isFile())) {
      const to = path.join(dir, path.relative(h.hookDir, path.join(f.parentPath, f.name)));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(f.parentPath, f.name), to);
    }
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

// ---------------------------------------------------------------------------------------------
// The hard-stop question inside VS Code (TOKEN_ALERT_SYSTEM_ALERTS=0)

const nowSec = () => Math.floor(Date.now() / 1000);
/** A hook home over its session limit, with the question in VS Code. */
function vscodeHome(/** @type {'bash'|'node'} */ impl, /** @type {Record<string, string|number>} */ config = {}) {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ SYSTEM_ALERTS: 0, HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_REPEAT_CREDITS: 50, HARD_STOP_ASK_TIMEOUT: 60, ...config });
  fs.mkdirSync(h.state, { recursive: true });
  alive(h);
  return h;
}
const alive = (/** @type {ReturnType<typeof hookHome>} */ h, /** @type {string|number} */ value = nowSec()) => fs.writeFileSync(path.join(h.state, 'vscode-alive'), `${value}\n`);
const asks = (/** @type {ReturnType<typeof hookHome>} */ h) => fs.readdirSync(h.state).filter((f) => /^vscode-ask-.*\.json$/.test(f));
/** Waits for `n` open questions and returns them. */
async function questions(/** @type {ReturnType<typeof hookHome>} */ h, n = 1) {
  await waitFor(() => asks(h).length >= n, 'the question in VS Code');
  return asks(h).map((f) => JSON.parse(fs.readFileSync(path.join(h.state, f), 'utf8')));
}
/** Writes an answer file as VS Code does: temp file, then rename. */
function answer(/** @type {ReturnType<typeof hookHome>} */ h, /** @type {string} */ id, /** @type {unknown} */ body) {
  const f = path.join(h.state, `vscode-answer-${id}.json`);
  fs.writeFileSync(`${f}.t`, typeof body === 'string' ? body : JSON.stringify(body));
  fs.renameSync(`${f}.t`, f);
}
/** No question or answer file is left, and no system dialog was opened. */
function assertClean(/** @type {ReturnType<typeof hookHome>} */ h) {
  assert.deepEqual(fs.readdirSync(h.state).filter((f) => /^vscode-(ask|answer)-|\.lock$/.test(f)), []);
  assert.equal(h.calls().length, 0);
}
const stopped = (/** @type {ReturnType<typeof hookHome>} */ h) => h.stateFile(`stopped-${SESSION}`) !== null;

test('VS Code question: contents, and Allow for this session lifts the limit by the step', async (impl) => {
  const h = vscodeHome(impl);
  const run = h.start('preToolUse', { sessionId: SESSION, toolArgs: { command: 'SECRET-PROMPT' } });
  const [q] = await questions(h);
  assert.deepEqual(Object.keys(q), ['id', 'at', 'expires', 'text', 'allow', 'both']);
  assert.equal(q.both, true);
  assert.match(q.id, /^[A-Za-z0-9-]{16,64}$/);
  assert.equal(asks(h)[0], `vscode-ask-${q.id}.json`);
  assert.ok(Number.isInteger(q.at) && Math.abs(nowSec() - q.at) < 10);
  assert.equal(q.expires, q.at + 60);
  assert.equal(q.text, 'This session has used 500 AI credits ($5.00). Limit: 100 ($1.00). Session $5.00 · today $5.00 · month $5.00.');
  assert.equal(q.allow, 'Allow $0.50 more in this session');
  answer(h, q.id, { id: q.id, answer: 'allow-session' });
  const r = await run.done;
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.equal(h.stateFile('allow-session-all'), null);
  assert.equal(h.stateFile(`allow-session-${SESSION}`), '550|100:50\n');
  assertClean(h);
});

test('VS Code question: Stop denies and holds until the next prompt', async (impl) => {
  const h = vscodeHome(impl);
  const run = h.start('preToolUse', { sessionId: SESSION });
  const [q] = await questions(h);
  answer(h, q.id, { answer: 'stop', id: q.id });
  assert.match(decision((await run.done).stdout).permissionDecisionReason, /The user chose Stop/);
  assert.ok(stopped(h));
  h.expireCache();
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
  assertClean(h);
});

test('VS Code question: no answer, and answers that are not valid, end as Stop when it expires', async (impl) => {
  /** @type {Record<string, (h: ReturnType<typeof hookHome>, id: string) => void>} */
  const cases = {
    'no answer': () => {},
    'not JSON': (h, id) => answer(h, id, 'allow'),
    'wrong id': (h, id) => answer(h, id, { id: `${id}0`, answer: 'allow-all' }),
    'no id': (h, id) => answer(h, id, { answer: 'allow-all' }),
    'other value': (h, id) => answer(h, id, { id, answer: 'Allow-all' }),
    'allow, which does not say for whom': (h, id) => answer(h, id, { id, answer: 'allow' }),
    'not a string': (h, id) => answer(h, id, { id, answer: ['allow-all'] }),
    'an array': (h, id) => answer(h, id, [{ id, answer: 'allow-all' }]),
    'too large': (h, id) => answer(h, id, { id, answer: 'allow-all', pad: 'x'.repeat(5000) }),
    'SQL': (h, id) => answer(h, id, `{"id":"${id}","answer":"x'), ('allow-all"}`),
    'a folder': (h, id) => fs.mkdirSync(path.join(h.state, `vscode-answer-${id}.json`)),
  };
  if (unix) {
    cases['a symlink'] = (h, id) => {
      const target = path.join(h.home, 'answer.json');
      fs.writeFileSync(target, JSON.stringify({ id, answer: 'allow-all' }));
      fs.symlinkSync(target, path.join(h.state, `vscode-answer-${id}.json`));
    };
  }
  await Promise.all(Object.entries(cases).map(async ([name, write]) => {
    const h = vscodeHome(impl, { HARD_STOP_ASK_TIMEOUT: 5 });
    const run = h.start('preToolUse', { sessionId: SESSION });
    const [q] = await questions(h);
    write(h, q.id);
    const r = await run.done;
    assert.equal(r.status, 0, name);
    assert.ok(Date.now() / 1000 >= q.expires, `${name}: waits until it expires`);
    assert.match(decision(r.stdout)?.permissionDecisionReason || '', /Nobody answered the confirmation question in time/, name);
    assert.ok(stopped(h), name);
    assertClean(h);
    if (name === 'a symlink') assert.ok(fs.existsSync(path.join(h.home, 'answer.json')), 'the target is not removed');
  }));
});

test('VS Code question: a valid answer that replaces a malformed one counts', async (impl) => {
  const h = vscodeHome(impl);
  const run = h.start('preToolUse', { sessionId: SESSION });
  const [q] = await questions(h);
  answer(h, q.id, '{"id":');
  await new Promise((r) => setTimeout(r, 700));
  answer(h, q.id, { id: q.id, answer: 'allow-all' });
  assert.equal((await run.done).stdout, '');
});

test('VS Code not open: denied at once without a question or a recorded Stop', async (impl) => {
  /** @type {Record<string, (h: ReturnType<typeof hookHome>) => void>} */
  const cases = {
    missing: (h) => fs.rmSync(path.join(h.state, 'vscode-alive')),
    malformed: (h) => alive(h, 'yes'),
    empty: (h) => fs.writeFileSync(path.join(h.state, 'vscode-alive'), ''),
    stale: (h) => alive(h, nowSec() - 40),
    future: (h) => alive(h, nowSec() + 60),
  };
  if (unix) {
    cases['a symlink'] = (h) => {
      const f = path.join(h.state, 'vscode-alive');
      fs.renameSync(f, path.join(h.home, 'alive'));
      fs.symlinkSync(path.join(h.home, 'alive'), f);
    };
  }
  for (const [name, breakIt] of Object.entries(cases)) {
    const h = vscodeHome(impl);
    breakIt(h);
    const started = Date.now();
    const r = h.run('preToolUse', { sessionId: SESSION });
    assert.ok(Date.now() - started < 4000, `${name}: no wait`);
    const d = decision(r.stdout);
    assert.equal(d?.permissionDecision, 'deny', name);
    assert.match(d.permissionDecisionReason, /VS Code is not open.*open VS Code to allow more/, name);
    assert.doesNotMatch(d.permissionDecisionReason, /user chose/);
    assert.equal(stopped(h), false, name);
    assert.ok(readNotice(h, 'hard-stop'), 'a notice for when VS Code opens');
    assertClean(h);
  }
  // A clock a few seconds apart is fine, and the question comes once VS Code is open.
  const h = vscodeHome(impl);
  alive(h, nowSec() + 3);
  const run = h.start('preToolUse', { sessionId: SESSION });
  const [q] = await questions(h);
  answer(h, q.id, { id: q.id, answer: 'allow-all' });
  assert.equal((await run.done).stdout, '');
});

test('VS Code question: VS Code that closes meanwhile ends the wait, without a recorded Stop', async (impl) => {
  for (const close of [(/** @type {ReturnType<typeof hookHome>} */ h) => alive(h, nowSec() - 31), (/** @type {ReturnType<typeof hookHome>} */ h) => fs.rmSync(path.join(h.state, 'vscode-alive'))]) {
    const h = vscodeHome(impl);
    const run = h.start('preToolUse', { sessionId: SESSION });
    await questions(h);
    const started = Date.now();
    close(h);
    const d = decision((await run.done).stdout);
    assert.ok(Date.now() - started < 6000);
    assert.match(d?.permissionDecisionReason || '', /VS Code is not open/);
    assert.equal(stopped(h), false);
    assertClean(h);
  }
});

test('VS Code question: SIGTERM while waiting is Stop and removes the files', { skip: !unix && 'no POSIX signals on Windows' }, async (impl) => {
  const h = vscodeHome(impl);
  const run = h.start('preToolUse', { sessionId: SESSION });
  const [q] = await questions(h);
  answer(h, q.id, '{}');
  run.child.kill('SIGTERM');
  const r = await run.done;
  assert.equal(r.status, 0);
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.ok(stopped(h));
  assertClean(h);
});

test('VS Code question: two sessions ask at once, each gets its own answer', async (impl) => {
  const h = vscodeHome(impl);
  h.addUsage('sess-other', 700);
  const a = h.start('preToolUse', { sessionId: SESSION });
  const b = h.start('preToolUse', { sessionId: 'sess-other' });
  const qs = await questions(h, 2);
  assert.notEqual(qs[0].id, qs[1].id);
  for (const q of qs) answer(h, q.id, { id: q.id, answer: q.text.includes('used 700') ? 'allow-session' : 'stop' });
  assert.equal(decision((await a.done).stdout)?.permissionDecision, 'deny');
  assert.equal((await b.done).stdout, '');
  assertClean(h);
});

test('VS Code question: a limit shared by two sessions is asked once', async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_SESSION: 0, HARD_STOP_DAY: 100 });
  const a = h.start('preToolUse', { sessionId: SESSION });
  const [q] = await questions(h);
  const b = h.start('preToolUse', { sessionId: 'sess-other' });
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(asks(h).length, 1);
  answer(h, q.id, { id: q.id, answer: 'allow-all' });
  assert.deepEqual([(await a.done).stdout, (await b.done).stdout], ['', '']);
  assertClean(h);
});

test('VS Code question: files of killed hooks are removed, those of a running hook stay', async (impl) => {
  const h = vscodeHome(impl);
  const old = new Date(Date.now() - 200000);
  for (const f of ['vscode-ask-dead0000dead0000.json', 'vscode-answer-dead0000dead0000.json']) {
    fs.writeFileSync(path.join(h.state, f), '{}');
    fs.utimesSync(path.join(h.state, f), old, old);
  }
  fs.writeFileSync(path.join(h.state, 'vscode-ask-live0000live0000.json'), '{}');
  const run = h.start('preToolUse', { sessionId: SESSION });
  const own = () => asks(h).find((f) => !/dead0000|live0000/.test(f)) || '';
  await waitFor(() => own() !== '', 'the question in VS Code');
  const mine = own();
  const { id } = JSON.parse(fs.readFileSync(path.join(h.state, mine), 'utf8'));
  answer(h, id, { id, answer: 'stop' });
  await run.done;
  assert.deepEqual(fs.readdirSync(h.state).filter((f) => /^vscode-(ask|answer)-/.test(f)), ['vscode-ask-live0000live0000.json']);
});

test('UX-7: the question names the folder of the session, as plain text of limited length, and never its summary', async (impl) => {
  const h = vscodeHome(impl);
  h.addSession(SESSION, '/work/from-store');
  const run = h.start('preToolUse', { sessionId: SESSION, cwd: '/work/Проект "a\\b" it\'s/' });
  const [q] = await questions(h);
  assert.equal(q.folder, 'Проект "a\\b" it\'s');
  assert.equal(q.text, 'This session has used 500 AI credits ($5.00). Limit: 100 ($1.00). Session $5.00 · today $5.00 · month $5.00.');
  answer(h, q.id, { id: q.id, answer: 'stop' });
  await run.done;

  const s = vscodeHome(impl, { SYSTEM_ALERTS: 1 });
  for (const [cwd, line] of /** @type {Array<[string|undefined, string]>} */ ([
    ['/work/copilot-meter', '\nFolder: copilot-meter'],
    [`/work/${'ж'.repeat(61)}`, `\nFolder: ${'ж'.repeat(57)}...`],
    [undefined, ''], ['/', ''], ['/work/a\nb', ''], ['/work/a\x1bb', ''], ['/work/a\u0085b', ''], ['/work/a\u202eb', ''], ['/work/<b>x', ''],
  ])) {
    fs.rmSync(path.join(s.state, `allow-session-${SESSION}`), { force: true });
    s.expireCache();
    assert.equal(s.run('preToolUse', { sessionId: SESSION, cwd }, { STUB_ANSWER: ALLOW }).stdout, '');
    const message = s.calls().filter((c) => c.dialog).at(-1)?.args[3];
    assert.equal(message, `This session has used 500 AI credits ($5.00). Limit: 100 ($1.00).\n\nSession $5.00 · today $5.00 · month $5.00.${line}\n\nAllowing applies to this session only. No answer in 60 seconds stops this session.`, JSON.stringify(cwd));
  }
});

test('system alerts on: the system dialog asks, whether VS Code is open or not', (impl) => {
  const h = vscodeHome(impl, { SYSTEM_ALERTS: 1 });
  assert.equal(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW }).stdout, '');
  assert.equal(h.dialogs(), 1);
});

// ---------------------------------------------------------------------------------------------
// Copilot Chat credits (TOKEN_ALERT_CHAT_*)

/** YYYYMMDD of a local date. */
const ymd = (/** @type {Date} */ d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
const dayAt = (/** @type {number} */ delta) => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta);
};
const amounts = (/** @type {string} */ report) => [/^Today: +([\d,]+) credits/m.exec(report)?.[1], /^Month: +([\d,]+) \//m.exec(report)?.[1]];

test('chat credits count toward the day and month limits and are shown in the reason', (impl) => {
  for (const [scope, re] of /** @type {[string, RegExp][]} */ ([['DAY', /Today's usage is 120 AI credits \(\$1\.20\)\. Limit: 100/], ['MONTH', /This month's usage is 340 AI credits \(\$3\.40\)\. Limit: 100/]])) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 90);
    h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_SESSION: 100, [`HARD_STOP_${scope}`]: 100, CHAT_DAY: 30.25, CHAT_MONTH: 250.25, CHAT_DATE: ymd(dayAt(0)) });
    const reason = decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecisionReason || '';
    assert.match(reason, re, 'the session limit is not affected');
  }
});

test('chat credits count toward the alert levels', async (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 1);
  h.config({ MONTHLY_BUDGET: 1000, CHAT_DAY: 0, CHAT_MONTH: 760, CHAT_DATE: ymd(dayAt(0)) });
  h.run('agentStop', { sessionId: SESSION });
  assert.match(await eventually(() => h.uiCalls(), /75% of monthly/), /75% of monthly[\s\S]*Month: {3}761 \/ 1,000/);
});

test('chat credits: the day only today, the month only in this billing cycle and not in the future', (impl) => {
  const today = new Date();
  // Cycle start days that make today, yesterday or tomorrow a cycle's first day (1 to 28 only).
  const cases = /** @type {[number, Date, string, string][]} */ ([
    [1, dayAt(0), '15', '105'],
    [1, dayAt(1), '5', '5'],
    [1, new Date(today.getFullYear(), today.getMonth(), 1), today.getDate() === 1 ? '15' : '5', '105'],
    [1, new Date(today.getFullYear(), today.getMonth(), 0), '5', '5'],
    [1, new Date(today.getFullYear() - 1, today.getMonth(), today.getDate()), '5', '5'],
  ]);
  const y = dayAt(-1);
  if (today.getDate() <= 28) cases.push([today.getDate(), dayAt(0), '15', '105'], [today.getDate(), y, '5', '5']);
  if (y.getDate() <= 28) cases.push([y.getDate(), y, '5', '105'], [y.getDate(), dayAt(-2), '5', '5']);
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5);
  for (const [start, date, day, month] of cases) {
    h.config({ CYCLE_START_DAY: start, CHAT_DAY: 10, CHAT_MONTH: 100, CHAT_DATE: ymd(date) });
    assert.deepEqual(amounts(h.run('report').stdout), [day, month], `cycle day ${start}, written ${ymd(date)}`);
  }
});

test('chat credits: missing and invalid values count as 0', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5);
  const date = ymd(dayAt(0));
  for (const v of /** @type {Record<string, string>[]} */ ([
    { CHAT_DAY: '10', CHAT_MONTH: '100' },
    { CHAT_DAY: '10', CHAT_MONTH: '100', CHAT_DATE: `${date}0` },
    { CHAT_DAY: '10', CHAT_MONTH: '100', CHAT_DATE: `${date}.0` },
    { CHAT_DAY: '10', CHAT_MONTH: '100', CHAT_DATE: `${date.slice(0, 6)}00` },
    { CHAT_DAY: '10', CHAT_MONTH: '100', CHAT_DATE: '20260231' },
    { CHAT_DAY: '-10', CHAT_MONTH: '1e3', CHAT_DATE: date },
    { CHAT_DAY: '10;1', CHAT_MONTH: '1234567890123456', CHAT_DATE: date },
    { CHAT_DAY: '0x10', CHAT_MONTH: '1.0000000001', CHAT_DATE: date },
  ])) {
    h.config(v);
    assert.deepEqual(amounts(h.run('report').stdout), ['5', '5'], JSON.stringify(v));
    // The same values from the environment, where nothing filters them first.
    h.config({});
    const env = Object.fromEntries(Object.entries(v).map(([k, x]) => [`TOKEN_ALERT_${k}`, x]));
    assert.deepEqual(amounts(h.run('report', {}, env).stdout), ['5', '5'], `environment ${JSON.stringify(v)}`);
  }
});

// ---------------------------------------------------------------------------------------------
// VS Code Chat as the host. Payloads as VS Code 1.151.1 builds them ([ChatHookService]): snake_case
// names, hook_event_name, no sessionId.

const CHAT = '3f0c1a52-6a7e-4c1b-9d57-0c9a5b1f2e11';
/** @param {string} name @param {object} [extra] */
const chatPayload = (name, extra = {}) => ({
  timestamp: new Date().toISOString(), hook_event_name: name, session_id: CHAT, transcript_path: `/tmp/ws/transcripts/${CHAT}.jsonl`, ...extra,
});
const chatTool = (/** @type {object} */ extra = {}) => chatPayload('PreToolUse', { tool_name: 'run_in_terminal', tool_input: { command: 'ls', sessionId: SESSION }, tool_use_id: 'call_1', ...extra });

/** What VS Code Chat does with a hook result (its rules, reduced to what the hook can trigger). */
function chatReads(/** @type {{ status: number|null, stdout: string }} */ r) {
  if (r.status === 2) return 'blocked by exit code';
  if (r.status !== 0) return 'warning';
  if (!r.stdout) return 'allow';
  const o = JSON.parse(r.stdout);
  if (o.stopReason !== undefined || o.continue === false) return 'chat aborted';
  const h = o.hookSpecificOutput;
  if (!h || (h.hookEventName && h.hookEventName !== 'PreToolUse')) return 'allow';
  return h.permissionDecision === 'deny' ? `deny: ${h.permissionDecisionReason}` : 'allow';
}

test('chat: the day and month limits deny in the form each host reads', (impl) => {
  for (const scope of ['DAY', 'MONTH']) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 80);
    h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, [`HARD_STOP_${scope}`]: 100, CHAT_DAY: 30, CHAT_MONTH: 30, CHAT_DATE: ymd(dayAt(0)) });
    const r = h.run('preToolUse', chatTool());
    assert.match(chatReads(r), /^deny: Copilot Spend Guard hard stop: .* usage is 110 AI credits \(\$1\.10\)\. Limit: 100/);
    const o = JSON.parse(r.stdout);
    assert.deepEqual(o.hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: o.permissionDecisionReason });
    assert.equal(o.permissionDecision, 'deny');
    assert.equal(chatReads(h.run('preToolUse', chatTool())), `deny: ${o.permissionDecisionReason}`, 'from the decision cache too');
    // Copilot CLI's own output is unchanged.
    assert.deepEqual(Object.keys(JSON.parse(h.run('preToolUse', { sessionId: SESSION }).stdout)), ['permissionDecision', 'permissionDecisionReason']);
  }
});

test('chat: below the limits the call is allowed without output', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 50);
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_DAY: 100, HARD_STOP_FAIL_CLOSED: 1 });
  const r = h.run('preToolUse', chatTool());
  assert.deepEqual([r.status, r.stdout], [0, '']);
});

test('chat: a session is never measured against a Copilot CLI session, and that is logged once', (impl) => {
  const h = hookHome({ impl });
  h.addSession(SESSION, '/work/repo');
  h.addUsage(SESSION, 500, { effort: 'max' });
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_SESSION: 100, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_FAIL_CLOSED: 1 });
  for (let i = 0; i < 2; i++) {
    assert.equal(h.run('preToolUse', chatTool({ cwd: '/work/repo' })).stdout, '');
    h.expireCache();
  }
  assert.equal(h.log().match(/the session and max-effort limit cannot be checked for chat/g)?.length, 1);
  assert.doesNotMatch(h.log(), /measured against|error:/);
  assert.equal(h.stateFile('last-error'), null, 'not a health problem');
});

test('chat: a payload in this form from a session in the store is Copilot CLI\'s and keeps its session limit', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_SESSION: 100 });
  assert.match(chatReads(h.run('preToolUse', chatTool({ session_id: SESSION }))), /^deny: .*This session has used 500/);
});

test('chat: without a Copilot CLI store the chat credits alone are compared; an unreadable store still fails closed', (impl) => {
  const h = hookHome({ impl });
  fs.rmSync(h.db);
  const base = { HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_DAY: 100, HARD_STOP_FAIL_CLOSED: 1, CHAT_MONTH: 50, CHAT_DATE: ymd(dayAt(0)) };
  h.config({ ...base, CHAT_DAY: 50 });
  assert.equal(h.run('preToolUse', chatTool()).stdout, '');
  assert.equal(h.stateFile('last-error'), null);
  h.config({ ...base, CHAT_DAY: 150.5 });
  h.expireCache();
  assert.match(chatReads(h.run('preToolUse', chatTool())), /^deny: .*Today's usage is 150 AI credits/);
  assert.equal(fs.existsSync(h.db), false, 'no store is created');
  // Copilot CLI's own call without a store is a failure, as before.
  assert.match(h.run('preToolUse', { sessionId: SESSION }).stdout, /cannot read Copilot usage/);
  fs.writeFileSync(h.db, 'garbage');
  h.expireCache();
  assert.match(chatReads(h.run('preToolUse', chatTool())), /^deny: .*cannot read Copilot usage/);
});

test('chat: an unreadable payload is denied in both forms when a limit applies', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_DAY: 100 });
  assert.match(chatReads(h.run('preToolUse', 'not json')), /^deny: /);
});

test('chat: apart from a prompt over a limit, no other event prints anything or fails, also when usage cannot be read', async (impl) => {
  const events = /** @type {[string, object][]} */ ([
    ['agentStop', chatPayload('Stop', { stop_hook_active: false })],
    ['subagentStart', chatPayload('SubagentStart', { agent_id: 'call_2', agent_type: 'default' })],
    ['subagentStop', chatPayload('SubagentStop', { agent_id: 'call_2', agent_type: 'default', stop_hook_active: false })],
    ['userPromptSubmitted', chatPayload('UserPromptSubmit', { prompt: 'hi' })],
    ['postToolUse', chatPayload('PostToolUse', { tool_name: 'x', tool_input: {}, tool_response: 'y', tool_use_id: 'call_1' })],
    ['sessionEnd', chatPayload('SessionEnd')],
  ]);
  for (const broken of [false, true]) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 1000);
    if (broken) fs.writeFileSync(h.db, 'garbage');
    h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1, HARD_STOP_ASK: 0, HARD_STOP_FAIL_CLOSED: 1, THROTTLE_SEC: 0 });
    for (const [event, payload] of events) {
      const r = h.run(event, payload);
      assert.equal(r.status, 0);
      if (event === 'userPromptSubmitted' && !broken) assert.equal(decision(r.stdout)?.decision, 'block');
      else assert.equal(r.stdout, '', `${event} ${broken}`);
    }
    if (!broken) {
      const text = await eventually(() => h.uiCalls(), /50% of monthly/);
      assert.match(text, /50% of monthly/);
      assert.doesNotMatch(text, /session cost|Session:/, 'no session numbers for a chat');
    }
  }
});

test('chat: the question in VS Code works, with Stop and Allow kept per chat session', async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_SESSION: 0, HARD_STOP_DAY: 100 });
  let run = h.start('preToolUse', chatTool());
  let [q] = await questions(h);
  assert.equal(q.text, "Today's usage is 500 AI credits ($5.00). Limit: 100 ($1.00). Today $5.00 · month $5.00.");
  assert.match(fs.readFileSync(path.join(h.state, 'ask-day.lock', 'owner'), 'utf8'), new RegExp(` ${CHAT}\n$`));
  answer(h, q.id, { id: q.id, answer: 'stop' });
  assert.match(chatReads(await run.done), /^deny: .*The user chose Stop/);
  assert.notEqual(h.stateFile(`stopped-${CHAT}`), null);
  assert.equal(stopped(h), false, 'the CLI session is not stopped');
  h.expireCache();
  assert.match(chatReads(h.run('preToolUse', chatTool())), /The user chose Stop/);
  run = h.start('userPromptSubmitted', chatPayload('UserPromptSubmit', { prompt: 'go on' }));
  [q] = await questions(h);
  answer(h, q.id, { id: q.id, answer: 'allow-all' });
  assert.equal((await run.done).stdout, '');
  assert.match(String(h.stateFile('allow-day')), /\|550\|100:50\n$/);
  assert.equal(h.run('preToolUse', chatTool()).stdout, '');
  assertClean(h);
});

/** Makes the recorded Stop of a session `minutes` old. */
const ageStop = (/** @type {ReturnType<typeof hookHome>} */ h, /** @type {string} */ sid, /** @type {number} */ minutes) => {
  const t = new Date(Date.now() - minutes * 60000);
  fs.utimesSync(path.join(h.state, `stopped-${sid}`), t, t);
};

once('HS-3: where the hook never sees a chat prompt, a Stop in chat ends after 5 minutes and the question returns', async () => {
  const h = vscodeHome('node', { HARD_STOP_SESSION: 0, HARD_STOP_DAY: 100 });
  const env = { TOKEN_ALERT_CHAT_STOP_EXPIRES: '1' };
  for (const session_id of [CHAT, undefined]) {
    const sid = session_id || 'none';
    let run = h.start('preToolUse', chatTool({ session_id }), env);
    let [q] = await questions(h);
    answer(h, q.id, { id: q.id, answer: 'stop' });
    assert.match(chatReads(await run.done), /^deny: .*The user chose Stop\. .* The user can be asked again 5 minutes later\.$/);
    ageStop(h, sid, 4.5);
    h.expireCache();
    assert.match(chatReads(h.run('preToolUse', chatTool({ session_id }), env)), /^deny: .*The user chose Stop/, 'still held');
    ageStop(h, sid, 5.1);
    h.expireCache();
    alive(h);
    run = h.start('preToolUse', chatTool({ session_id }), env);
    [q] = await questions(h);
    assert.equal(h.stateFile(`stopped-${sid}`), null);
    answer(h, q.id, { id: q.id, answer: 'stop' });
    assert.match(chatReads(await run.done), /^deny: /, 'an ended Stop asks; it never allows by itself');
    assert.match(h.log(), new RegExp(`the Stop in chat ${session_id || '\\(no id\\)'} ended after 5 minutes`));
    h.expireCache();
  }
  assertClean(h);
});

test('HS-3: everywhere else a Stop waits for the next prompt, however old it is', (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_DAY: 100 });
  for (const sid of [CHAT, SESSION]) {
    fs.writeFileSync(path.join(h.state, `stopped-${sid}`), '');
    ageStop(h, sid, 600);
  }
  // The variable is for the Local agent's command: a Copilot CLI payload does not heed it.
  assert.match(decision(h.run('preToolUse', { sessionId: SESSION }, { TOKEN_ALERT_CHAT_STOP_EXPIRES: '1' }).stdout)?.permissionDecisionReason, /The user chose Stop.*tell the user\.$/);
  assert.match(chatReads(h.run('preToolUse', chatTool())), /^deny: .*The user chose Stop.*tell the user\.$/);
  assert.ok(stopped(h) && h.stateFile(`stopped-${CHAT}`) !== null);
  assert.deepEqual(asks(h), []);
});

test('HS-10: a call that waited for another question and has no time left to ask says so', async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_SESSION: 0, HARD_STOP_DAY: 100, HARD_STOP_ASK_TIMEOUT: 90 });
  const first = h.start('preToolUse', { sessionId: SESSION });
  const [q] = await questions(h);
  const second = h.start('preToolUse', { sessionId: 'sess-other' });
  const beat = setInterval(() => alive(h), 2000);
  await new Promise((r) => setTimeout(r, (110 - 90 + 2) * 1000));
  answer(h, q.id, { id: q.id, answer: 'stop' });
  assert.match(decision((await first.done).stdout)?.permissionDecisionReason, /The user chose Stop/);
  const d = decision((await second.done).stdout);
  clearInterval(beat);
  assert.equal(d?.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /There was no time left to ask the user during this call\. Stop working and tell the user\.$/);
  assert.equal(h.stateFile('stopped-sess-other'), null, 'nothing is recorded: the next call asks');
  h.expireCache();
  alive(h);
  const next = h.start('preToolUse', { sessionId: 'sess-other' });
  const [again] = await questions(h);
  answer(h, again.id, { id: again.id, answer: 'allow-session' });
  assert.equal((await next.done).stdout, '');
  assertClean(h);
});

test('chat: a tool call without a session id is limited too, and a prompt lifts its Stop', async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_DAY: 100 });
  const run = h.start('preToolUse', chatTool({ session_id: undefined }));
  const [q] = await questions(h);
  answer(h, q.id, { id: q.id, answer: 'stop' });
  await run.done;
  assert.notEqual(h.stateFile('stopped-none'), null);
  assert.equal(h.stateFile('last-error'), null);
  assert.equal((await answered(h, h.start('userPromptSubmitted', chatPayload('UserPromptSubmit', { session_id: undefined, prompt: 'go on' })), 'allow')).stdout, '');
  assert.equal(h.stateFile('stopped-none'), null);
});

test('chat: SIGTERM (VS Code\'s timeout or cancel) while asking is a deny with exit 0', { skip: !unix && 'no POSIX signals on Windows' }, async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_DAY: 100 });
  const run = h.start('preToolUse', chatTool());
  await questions(h);
  run.child.kill('SIGTERM');
  assert.match(chatReads(await run.done), /^deny: .*Nobody answered the confirmation question in time/);
  assertClean(h);
});

/** Answers the one open question of a run that was started, and returns the run's result. */
async function answered(/** @type {ReturnType<typeof hookHome>} */ h, /** @type {ReturnType<ReturnType<typeof hookHome>['start']>} */ run, /** @type {string} */ value) {
  const [q] = await questions(h);
  answer(h, q.id, { id: q.id, answer: value });
  return { q, ...(await run.done) };
}
const today = () => localDay(new Date());
const month = () => `${today().slice(0, 7)}-01`; // the first day of the billing cycle

test('VS Code question: "this session" lifts the day or month limit for the asking session only', async (impl) => {
  for (const [limit, file, key, label] of [['DAY', 'allow-day', today(), 'Allow $0.50 more today'], ['MONTH', 'allow-month', month(), 'Allow $0.50 more this month']]) {
    const h = vscodeHome(impl, { HARD_STOP_SESSION: 0, [`HARD_STOP_${limit}`]: 100 });
    const r = await answered(h, h.start('preToolUse', { sessionId: SESSION }), 'allow-session');
    assert.equal(r.q.allow, label);
    assert.equal(r.q.both, true);
    assert.deepEqual([r.status, r.stdout], [0, '']);
    assert.equal(h.stateFile(`${file}-${SESSION}`), `${key}|550|100:50\n`);
    assert.equal(h.stateFile(file), null);
    assert.match(h.log(), /allowed \((day|month), session [^)]*\): Allow .* \(this session\)/);
    h.expireCache();
    assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '', 'the lift holds');
    // Another session is still limited, and is asked itself.
    alive(h);
    const other = await answered(h, h.start('preToolUse', { sessionId: 'sess-other' }), 'stop');
    assert.equal(decision(other.stdout)?.permissionDecision, 'deny');
    // The step is used up: asked again, and "all sessions" then covers the other one too.
    h.addUsage(SESSION, 60);
    h.expireCache();
    alive(h);
    assert.equal((await answered(h, h.start('preToolUse', { sessionId: SESSION }), 'allow-all')).stdout, '');
    assert.equal(h.stateFile(file), `${key}|610|100:50\n`);
    h.expireCache();
    assert.equal(h.run('preToolUse', { sessionId: 'sess-other' }).stdout, '');
    // The lift of an ended session goes, the shared one stays.
    h.run('sessionEnd', { sessionId: SESSION });
    assert.equal(h.stateFile(`${file}-${SESSION}`), null);
    assert.equal(h.stateFile(file), `${key}|610|100:50\n`);
    assertClean(h);
  }
});

test('VS Code question: "all sessions" raises the session limit of every session, today only', async (impl) => {
  const h = vscodeHome(impl);
  h.addUsage('sess-other', 540);
  h.addUsage('sess-big', 560);
  assert.equal((await answered(h, h.start('preToolUse', { sessionId: SESSION }), 'allow-all')).stdout, '');
  assert.equal(h.stateFile('allow-session-all'), `${today()}|550|100:50\n`);
  assert.equal(h.stateFile(`allow-session-${SESSION}`), null);
  assert.equal(h.run('preToolUse', { sessionId: 'sess-other' }).stdout, '', 'below the raised limit');
  alive(h);
  assert.equal(decision((await answered(h, h.start('preToolUse', { sessionId: 'sess-big' }), 'stop')).stdout)?.permissionDecision, 'deny', 'above it');
  h.run('sessionEnd', { sessionId: SESSION });
  assert.equal(h.stateFile('allow-session-all'), `${today()}|550|100:50\n`, 'outlives the session that allowed it');
  assertClean(h);
});

test('lifts: only a valid file for this period counts, the most permissive one wins, limits stay separate', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  fs.mkdirSync(h.state, { recursive: true });
  const limits = { SESSION: ['allow-session-all', `allow-session-${SESSION}`], DAY: ['allow-day', `allow-day-${SESSION}`], MONTH: ['allow-month', `allow-month-${SESSION}`] };
  for (const [limit, [shared, own]] of Object.entries(limits)) {
    h.config({ HARD_STOP: 1, [`HARD_STOP_${limit}`]: 100 });
    const key = limit === 'MONTH' ? month() : today();
    const line = (/** @type {string} */ name, /** @type {string|number} */ v) => (name === `allow-session-${SESSION}` ? `${v}\n` : `${key}|${v}\n`);
    /** @param {Record<string, string>} files */
    const allows = (files) => {
      for (const f of Object.values(limits).flat()) fs.rmSync(path.join(h.state, f), { force: true });
      for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(h.state, f), text);
      fs.rmSync(path.join(h.state, `stopped-${SESSION}`), { force: true });
      h.expireCache();
      return h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP }).stdout === '';
    };
    assert.equal(allows({}), false, limit);
    for (const name of [shared, own]) {
      assert.equal(allows({ [name]: line(name, 501) }), true, name);
      assert.equal(allows({ [name]: line(name, 500) }), false, `${name}: used up`);
      if (name.includes('session-sess')) continue;
      for (const bad of [`2020-01-01|999\n`, `${key}\n`, `${key}|\n`, `${key}|1e9\n`, `${key}|-1\n`, '999\n', '']) assert.equal(allows({ [name]: bad }), false, `${name}: ${bad}`);
    }
    assert.equal(allows({ [shared]: line(shared, 400), [own]: line(own, 600) }), true, `${limit}: own is higher`);
    assert.equal(allows({ [shared]: line(shared, 600), [own]: line(own, 400) }), true, `${limit}: shared is higher`);
    const others = Object.entries(limits).filter(([l]) => l !== limit).flatMap(([l, names]) => names.map((n) => [n, n === `allow-session-${SESSION}` ? '999\n' : `${l === 'MONTH' ? month() : today()}|999\n`]));
    assert.equal(allows(Object.fromEntries(others)), false, `${limit}: the lifts of other limits do not count`);
    assert.equal(allows({ [`${limit === 'SESSION' ? 'allow-session' : shared}-sess-other`]: line(own, 999) }), false, `${limit}: another session's lift does not count`);
  }
});

test('VS Code question: max effort is never offered for all sessions', async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_SESSION: 0, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_ASK_TIMEOUT: 5 });
  h.addUsage(SESSION, 1, { effort: 'max' });
  const run = h.start('preToolUse', { sessionId: SESSION });
  const [q] = await questions(h);
  assert.equal(q.allow, 'Allow max effort in this session');
  assert.equal('both' in q, false);
  answer(h, q.id, { id: q.id, answer: 'allow-all' });
  assert.match(decision((await run.done).stdout)?.permissionDecisionReason, /Nobody answered/);
  assert.deepEqual(fs.readdirSync(h.state).filter((f) => f.startsWith('allow-')), []);
  alive(h);
  assert.equal((await answered(h, h.start('userPromptSubmitted', { sessionId: SESSION }), 'allow')).stdout, '');
  assert.deepEqual(fs.readdirSync(h.state).filter((f) => f.startsWith('allow-')), [`allow-effort-${SESSION}`]);
});

test('VS Code question: "all sessions" answers the open session-limit questions of the others', async (impl) => {
  const h = vscodeHome(impl);
  h.addUsage('sess-other', 520);
  const a = h.start('preToolUse', { sessionId: SESSION });
  const b = h.start('preToolUse', { sessionId: 'sess-other' });
  const q = (await questions(h, 2)).find((x) => x.text.includes('used 500'));
  answer(h, q.id, { id: q.id, answer: 'allow-all' });
  assert.deepEqual([(await a.done).stdout, (await b.done).stdout], ['', '']);
  assertClean(h);
});

test('VS Code question: a session that waited is asked itself when the first one allowed only itself', async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_SESSION: 0, HARD_STOP_DAY: 100 });
  const a = h.start('preToolUse', { sessionId: SESSION });
  const [q] = await questions(h);
  const b = h.start('preToolUse', { sessionId: 'sess-other' });
  await new Promise((r) => setTimeout(r, 500));
  answer(h, q.id, { id: q.id, answer: 'allow-session' });
  assert.equal((await a.done).stdout, '');
  assert.equal(decision((await answered(h, b, 'stop')).stdout)?.permissionDecision, 'deny');
  assertClean(h);
});

test('VS Code question: a sub-agent\'s "this session" is its root session, a chat\'s is the chat', async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_SESSION: 0, HARD_STOP_DAY: 100 });
  h.run('subagentStart', { sessionId: SESSION, agentId: 'agent-1', agentName: 'x' });
  fs.writeFileSync(path.join(h.state, 'agent-agent-1'), `${SESSION}\n${SESSION}\n`);
  assert.equal((await answered(h, h.start('preToolUse', { sessionId: 'agent-1', agentId: 'agent-1', parentAgentId: SESSION }), 'allow-session')).stdout, '');
  assert.notEqual(h.stateFile(`allow-day-${SESSION}`), null);
  assert.equal(h.stateFile('allow-day-agent-1'), null);
  alive(h);
  assert.equal((await answered(h, h.start('preToolUse', chatTool()), 'allow-session')).stdout, '');
  assert.notEqual(h.stateFile(`allow-day-${CHAT}`), null);
  // Without a session id there is nothing to tie "this session" to.
  alive(h);
  const r = await answered(h, h.start('preToolUse', chatTool({ session_id: undefined })), 'allow');
  assert.equal('both' in r.q, false);
  assert.equal(r.stdout, '');
  assert.equal(h.stateFile('allow-day-none'), null);
  assert.notEqual(h.stateFile('allow-day'), null);
  assertClean(h);
});

test('a denial that nobody can lift from VS Code names a command that turns hard stops off', { skip: !unix && 'runs a POSIX command' }, (impl) => {
  for (const [config, env] of /** @type {Array<[Record<string, number>, Record<string, string>]>} */ ([[{ SYSTEM_ALERTS: 0 }, {}], [{ HARD_STOP_ASK: 0 }, {}]])) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 500);
    h.config({ MONTHLY_BUDGET: 1234, HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_PAUSED_UNTIL: 0, ...config });
    const reason = decision(h.run('preToolUse', { sessionId: SESSION }, env).stdout)?.permissionDecisionReason;
    const m = /in a terminal \(do not run it yourself\): `([^`]+)` Stop working and tell the user\.$/.exec(reason);
    assert.ok(m, reason);
    const r = require('child_process').spawnSync('/bin/sh', ['-c', m[1]], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    // At once, for the session that is open: the cached denial does not outlive it.
    assert.equal(h.run('preToolUse', { sessionId: SESSION }, env).stdout, '');
    assert.match(fs.readFileSync(h.paths.config, 'utf8'), /^TOKEN_ALERT_MONTHLY_BUDGET=1234\nTOKEN_ALERT_HARD_STOP=0\nTOKEN_ALERT_HARD_STOP_SESSION=100\n/);
  }
  // Turned on by the environment: editing config.env would not help, so no command is named.
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  assert.doesNotMatch(decision(h.run('preToolUse', { sessionId: SESSION }, { TOKEN_ALERT_HARD_STOP: '1' }).stdout)?.permissionDecisionReason, /terminal/);
});

once('on Windows that command is one for PowerShell', () => {
  const h = hookHome({ impl: 'node', platform: 'win32' });
  h.addUsage(SESSION, 500);
  h.config({ SYSTEM_ALERTS: 0, HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  const reason = decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecisionReason;
  assert.match(reason, /with this command in PowerShell \(do not run it yourself\): `\(Get-Content -LiteralPath '[^']+config\.env'\) -replace '\^TOKEN_ALERT_HARD_STOP=\.\*', 'TOKEN_ALERT_HARD_STOP=0' \| Set-Content -LiteralPath '[^']+config\.env'` Stop/);
});

// uutils coreutils (Ubuntu 26.04): mkdir can report success to several processes for one folder.
once('bash: a lock has one owner even when mkdir succeeds for several processes', { skip: process.platform === 'win32' }, () => {
  const h = hookHome({ impl: 'bash' });
  const script = fs.readFileSync(path.join(h.hookDir, 'token-alert.sh'), 'utf8');
  const makeLock = /^make_lock\(\) \{\n[\s\S]*?^\}\n/m.exec(script);
  assert.ok(makeLock);
  const lock = path.join(h.state, 'ask-day.lock');
  const r = spawnSync('/bin/bash', ['-c', `mkdir() { command mkdir -p "$@"; }\n${makeLock[0]}make_lock "$1" first; echo $?; make_lock "$1" second; echo $?`, 'bash', lock], { encoding: 'utf8' });
  assert.equal(r.stdout, '0\n1\n');
  assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), 'first\n');
});

test('session-end notices: sessions that end together share one notice, each with its cost', async (impl) => {
  const h = hookHome({ impl });
  for (const [s, c] of /** @type {Array<[string, number]>} */ ([['one', 100], ['two', 200], ['three', 300]])) h.addUsage(s, c);
  h.config({ SYSTEM_ALERTS: 0 });
  const file = path.join(h.state, 'vscode-notice-session-end.json');
  h.run('sessionEnd', { sessionId: 'one' });
  const first = readNotice(h, 'session-end');
  assert.match(first.text, /^Copilot session cost: 100 credits \(\$1\.00\)\. Today 600 cr/);
  // At the same time, as when a window with several sessions is closed.
  await Promise.all(['two', 'three'].map((sessionId) => h.start('sessionEnd', { sessionId }).done));
  const all = readNotice(h, 'session-end');
  assert.ok(/^Copilot session costs: 100 credits \(\$1\.00\); (200 credits \(\$2\.00\); 300 credits \(\$3\.00\)|300 credits \(\$3\.00\); 200 credits \(\$2\.00\))\. Today 600 cr/.test(all.text), [all.text, fs.readdirSync(h.state).join(' '), h.log().slice(-300)].join('\n'));
  assert.ok(all.at >= first.at + 2, 'VS Code shows each "at" once, so it grows with every write');
  assert.deepEqual(fs.readdirSync(h.state).filter((f) => f.endsWith('.lock')), []);
  // Too long: the oldest costs go, never the newest or the totals.
  for (let i = 0; i < 4; i++) {
    fs.writeFileSync(file, `${JSON.stringify({ at: nowSec(), kind: 'session-end', text: `Copilot session costs: ${Array(9).fill('100 credits ($1.00)').join('; ')}. Today 600 cr` })}\n`);
    h.run('sessionEnd', { sessionId: 'two' });
  }
  const long = readNotice(h, 'session-end');
  assert.match(long.text, /100 credits \(\$1\.00\); 200 credits \(\$2\.00\)\. Today 600 cr .*\)$/);
  // An older notice, or something else in the file, is replaced.
  for (const text of [JSON.stringify({ at: nowSec() - 120, kind: 'session-end', text: all.text }), JSON.stringify({ at: nowSec(), kind: 'session-end', text: 'Other' }), '{', '']) {
    fs.writeFileSync(file, `${text}\n`);
    h.run('sessionEnd', { sessionId: 'two' });
    assert.match(readNotice(h, 'session-end').text, /^Copilot session cost: 200 credits \(\$2\.00\)\. Today/);
  }
});

// ---------------------------------------------------------------------------------------------
// Exact amounts, event times, and decisions that must not outlive the settings behind them

/** Decision of a preToolUse call: 'allow' or 'deny'. */
const gate = (/** @type {ReturnType<typeof hookHome>} */ h, sid = SESSION, /** @type {Record<string, string>} */ env = { STUB_ANSWER: STOP }) =>
  decision(h.run('preToolUse', { sessionId: sid }, env).stdout)?.permissionDecision || 'allow';
const DAY_MS = 86400000;

test('exact amounts: a limit is reached at the full amount, not when rounding gets there', (impl) => {
  for (const limit of ['SESSION', 'DAY', 'MONTH']) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 0.999999999);
    h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, [`HARD_STOP_${limit}`]: 1 });
    assert.equal(gate(h), 'allow', limit);
    h.addUsage(SESSION, 0.000000001);
    h.expireCache();
    assert.equal(gate(h), 'deny', limit);
  }
});

test('exact amounts: Allow continues from the exact spend', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 1.000000001);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 1, HARD_STOP_REPEAT_CREDITS: 1 });
  assert.equal(gate(h, SESSION, { STUB_ANSWER: ALLOW }), 'allow');
  assert.match(String(h.stateFile(`allow-session-${SESSION}`)), /^2\.000000001\|/);
});

test('exact amounts: budget levels and percentages never round up, exact ones count', (impl) => {
  /** @param {number} credits @param {number} budget @param {number} workdays */
  const reached = (credits, budget, workdays) => {
    const h = hookHome({ impl });
    h.addUsage(SESSION, credits);
    h.config({ MONTHLY_BUDGET: budget, WORKDAYS: workdays, POPUPS: 1, MAX_EFFORT_NOTICE: 0 });
    h.run('agentStop', { sessionId: SESSION });
    return { log: (h.log().match(/(month|day) \d+% reached/g) || []).join(), report: h.run('report').stdout };
  };
  assert.equal(reached(90, 1900, 21).log, '', 'the daily budget is 90.476, not 90');
  assert.equal(reached(90.48, 1900, 21).log, 'day 100% reached');
  assert.equal(reached(499.999, 1000, 1).log, '', '49.9999%');
  assert.equal(reached(500, 1000, 1).log, 'month 50% reached');
  // 1.07 has no exact binary form: 100% of it must still be 100%.
  assert.match(reached(1.07, 1.07, 1).report, /100% of daily budget 1\.07, .*\n.* — 100%/);
  assert.match(reached(1.069999999, 1.07, 1).report, / 99% of daily budget 1\.07, .*\n.* — 99%/);
  assert.equal(reached(0.535, 1.07, 2).log, 'month 50% reached');
});

test('small amounts and fractional limits are not shown as 0 or as another number', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 0.05);
  h.config({ MONTHLY_BUDGET: 1, WORKDAYS: 20 });
  assert.match(h.run('report').stdout, /^Today: {3}0\.05 credits \(\$0\.00\) — 100% of daily budget 0\.05, 1 calls\nMonth: {3}0\.05 \/ 1 credits \(\$0\.00\) — 5%/);
  h.addUsage(SESSION, 2);
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_SESSION: 1.5 });
  assert.match(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecisionReason, /has used 2 AI credits \(\$0\.02\)\. Limit: 1\.5 \(/);
});

test('a row written late does not replace the latest effort, also when it is read later', (impl) => {
  const h = hookHome({ impl });
  const at = (/** @type {number} */ ago) => new Date(Date.now() - ago).toISOString();
  h.addUsage(SESSION, 1, { effort: 'high', at: at(1000) });
  h.addUsage(SESSION, 1, { effort: 'max', at: at(60000) });
  h.config({ HARD_STOP: 1, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_ASK: 0 });
  assert.equal(gate(h), 'allow');
  h.addUsage(SESSION, 1, { effort: 'max', at: at(50000) });
  h.expireCache();
  assert.equal(gate(h), 'allow');
  // The same second with and without a fraction: .5 is the later one.
  const t = Math.floor(Date.now() / 1000) * 1000 - 500;
  h.addUsage(SESSION, 1, { effort: 'high', at: new Date(t).toISOString() });
  h.addUsage(SESSION, 1, { effort: 'max', at: new Date(t - 500).toISOString().replace('.000Z', 'Z') });
  h.expireCache();
  assert.equal(gate(h), 'allow');
  h.addUsage(SESSION, 1, { effort: 'max' });
  h.expireCache();
  assert.equal(gate(h), 'deny');
});

test('calls dated in the future count when their time comes, not before', async (impl) => {
  for (const limit of ['SESSION', 'DAY', 'MONTH']) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 1);
    h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, [`HARD_STOP_${limit}`]: 100 });
    assert.equal(gate(h), 'allow');
    for (const days of [1, 40]) h.addUsage(SESSION, 500, { at: new Date(Date.now() + days * DAY_MS).toISOString(), effort: 'max' });
    h.expireCache();
    assert.equal(gate(h), 'allow', limit);
    if (limit !== 'SESSION') continue;
    h.addUsage(SESSION, 500, { at: new Date(Date.now() + 2500).toISOString() });
    h.addUsage(SESSION, 1);
    h.expireCache();
    assert.equal(gate(h), 'allow');
    await new Promise((r) => setTimeout(r, 2600));
    h.expireCache();
    assert.equal(gate(h), 'deny', 'now it is a past call');
  }
});

test('period bounds are compared as times: every timestamp format of SQLite counts', (impl) => {
  const h = hookHome({ impl });
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const sql = (/** @type {number} */ ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  h.addUsage(SESSION, 5, { at: sql(midnight.getTime()) });
  h.addUsage(SESSION, 7, { at: sql(midnight.getTime() - 1000) });
  h.addUsage(SESSION, 20, { at: `${new Date(midnight.getTime() + 3600000).toISOString().slice(0, 19)}+01:00` });
  h.addUsage(SESSION, 40, { at: `${new Date(midnight.getTime() + 3540000).toISOString().slice(0, 19)}+01:00` });
  assert.match(h.run('report').stdout, /^Today: {3}25 credits .* 2 calls$/m);
});

test('the store is read at its literal path, whatever characters the home has', (impl) => {
  const h = hookHome({ impl, prefix: unix ? 'home #1?%20 -' : 'home #1%20 -' });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_MONTH: 100 });
  assert.equal(gate(h), 'deny');
  assert.equal(h.stateFile('last-error'), null);
});

test('another billing day is another cycle: its warning and its lift are its own', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  // Two of these cycles start in the same calendar month.
  for (const day of [2, 3, 4, 4]) {
    h.config({ MONTHLY_BUDGET: 1000, WORKDAYS: 1, MAX_EFFORT_NOTICE: 0, CYCLE_START_DAY: day });
    h.run('agentStop', { sessionId: SESSION });
  }
  assert.equal(h.log().match(/month 50% reached/g)?.length, 3);
  for (const [day, expected] of /** @type {const} */ ([[2, 'allow'], [3, 'deny']])) {
    h.config({ HARD_STOP: 1, HARD_STOP_MONTH: 100, CYCLE_START_DAY: day });
    assert.equal(gate(h, SESSION, { STUB_ANSWER: day === 2 ? ALLOW : STOP }), expected);
  }
});

test('a changed limit counts at once, not when the cached decision expires', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  for (const [limit, expected] of /** @type {const} */ ([[1000, 'allow'], [100, 'deny'], [1000, 'allow']])) {
    h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_SESSION: limit });
    assert.equal(gate(h), expected, String(limit));
  }
});

test('a lift belongs to the limit it was given for, and ends when asking is turned off', (impl) => {
  /** @type {[string, Record<string, number>[]][]} */
  const cases = [
    ['SESSION', [{ HARD_STOP_SESSION: 50 }, { HARD_STOP_REPEAT_CREDITS: 10 }, { HARD_STOP_ASK: 0 }]],
    ['DAY', [{ HARD_STOP_DAY: 50 }, { HARD_STOP_ASK: 0 }]],
    ['MONTH', [{ HARD_STOP_MONTH: 50 }]],
  ];
  for (const [limit, changes] of cases) {
    for (const change of changes) {
      const h = hookHome({ impl });
      h.addUsage(SESSION, 500);
      const config = { HARD_STOP: 1, [`HARD_STOP_${limit}`]: 100, HARD_STOP_REPEAT_CREDITS: 50 };
      h.config(config);
      assert.equal(gate(h, SESSION, { STUB_ANSWER: ALLOW }), 'allow');
      h.expireCache();
      assert.equal(gate(h), 'allow', 'the lift holds');
      h.config({ ...config, ...change });
      assert.equal(gate(h), 'deny', `${limit} ${JSON.stringify(change)}`);
    }
  }
});

test('Allow in one session ends the cached denials of the others', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_REPEAT_CREDITS: 50 });
  assert.equal(gate(h), 'deny');
  assert.equal(gate(h, 'sess-other', { STUB_ANSWER: ALLOW }), 'allow');
  assert.equal(gate(h), 'allow', 'without waiting for the cache');
});

test('a clock set back does not prolong a cached decision or silence checks and errors', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 1000);
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_SESSION: 5000, MAX_EFFORT_NOTICE: 0 });
  assert.equal(gate(h), 'allow');
  const cache = path.join(h.state, `hard-${SESSION}`);
  fs.writeFileSync(cache, fs.readFileSync(cache, 'utf8').replace(/^\d+/, String(nowSec() + 200)));
  h.addUsage(SESSION, 5000);
  assert.equal(gate(h), 'deny');
  const future = `${nowSec() + 3600}\n`;
  fs.writeFileSync(path.join(h.state, `last-check-${SESSION}`), future);
  h.run('postToolUse', { sessionId: SESSION });
  assert.match(h.log(), /month 300% reached/);
  fs.writeFileSync(path.join(h.state, 'last-error'), future);
  fs.writeFileSync(h.db, 'garbage');
  h.run('postToolUse', { sessionId: 'sess-other' });
  assert.match(h.log(), /error: usage query failed/);
});

test('session ids that differ in case, or that are names the hook uses itself, share no state', (impl) => {
  const h = hookHome({ impl });
  const ids = ['Sample', 'all', 'none', 'day'];
  for (const id of ['sample', ...ids]) h.addUsage(id, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_REPEAT_CREDITS: 50 });
  assert.equal(gate(h, 'Sample', { STUB_ANSWER: ALLOW }), 'allow');
  assert.equal(gate(h, 'Sample'), 'allow');
  assert.equal(gate(h, 'sample'), 'deny');
  const line = `${today()}|999999999999\n`;
  fs.writeFileSync(path.join(h.state, 'allow-session-all'), line);
  assert.equal(gate(h, 'all'), 'allow');
  h.run('sessionEnd', { sessionId: 'all' });
  assert.equal(h.stateFile('allow-session-all'), line, 'the lift for every session is not the state of a session named all');
  // The cached decision of a session named none is not that of a call without an id.
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_ASK: 0 });
  fs.writeFileSync(path.join(h.state, 'allow-day-none'), line);
  gate(h, 'none');
  assert.equal(decision(h.run('preToolUse', {}).stdout)?.permissionDecision, 'deny');
});

for (const broken of ['missing', 'unreadable']) {
  test(`the end of a session drops its state also when the store is ${broken}`, (impl) => {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 500);
    h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
    assert.equal(gate(h, SESSION, { STUB_ANSWER: ALLOW }), 'allow');
    assert.notEqual(h.stateFile(`allow-session-${SESSION}`), null);
    fs.rmSync(h.db);
    if (broken === 'unreadable') fs.writeFileSync(h.db, 'garbage');
    h.run('sessionEnd', { sessionId: SESSION });
    assert.equal(h.stateFile(`allow-session-${SESSION}`), null);
    assert.equal(h.stateFile(`hard-${SESSION}`), null);
  });
}

test('a monthly warning does not lower the daily level already shown', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ MONTHLY_BUDGET: 1000, WORKDAYS: 2, MAX_EFFORT_NOTICE: 0 });
  fs.mkdirSync(h.state, { recursive: true });
  const day = path.join(h.state, `day-${today()}`);
  fs.writeFileSync(day, '300\nbudget 500\n');
  h.run('agentStop', { sessionId: SESSION });
  assert.match(h.log(), /month 50% reached/);
  assert.equal(fs.readFileSync(day, 'utf8'), '300\nbudget 500\n');
});

test('the report names the date on which a pause ends', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 5);
  const until = new Date(Date.now() + DAY_MS);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 10, HARD_STOP_PAUSED_UNTIL: Math.floor(until.getTime() / 1000) });
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  assert.ok(h.run('report').stdout.endsWith(`Hard stops: paused until ${localDay(until)} ${p(until.getHours())}:${p(until.getMinutes())}`));
});

test('zero-padded whole numbers in the configuration are decimal', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 1000);
  h.config({ CYCLE_START_DAY: '010', MAX_EFFORT_NOTICE: 0, THROTTLE_SEC: '0060' });
  fs.mkdirSync(h.state, { recursive: true });
  fs.writeFileSync(path.join(h.state, `last-check-${SESSION}`), `${nowSec() - 9}\n`);
  h.run('postToolUse', { sessionId: SESSION });
  assert.equal(h.log(), '', 'throttled');
  h.run('agentStop', { sessionId: SESSION });
  assert.match(stateName(h, 'month-'), /-10$/);
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_SESSION: 1, HARD_STOP_PAUSED_UNTIL: `0${nowSec() + 600}.0` });
  assert.equal(gate(h), 'allow');
  h.config({ HARD_STOP: 1, HARD_STOP_ASK: 0, HARD_STOP_SESSION: 1, HARD_STOP_PAUSED_UNTIL: '00008.0' });
  assert.equal(gate(h), 'deny');
});

// ---------------------------------------------------------------------------------------------
// Roadmap 5.1: a prompt over a limit is held before it costs anything

const prompt = (/** @type {string} */ text = 'go on', /** @type {object} */ extra = {}) => ({ sessionId: SESSION, timestamp: 1, cwd: '/tmp/demo', prompt: text, ...extra });
/** The text the user sees for a blocked prompt. */
const blocked = (/** @type {{ status: number|null, stdout: string }} */ r) => {
  assert.equal(r.status, 0);
  const d = decision(r.stdout);
  assert.deepEqual(Object.keys(d || {}), ['decision', 'reason'], r.stdout);
  assert.equal(d.decision, 'block');
  return d.reason;
};
const DAY_REACHED = "Copilot Spend Guard: Today's usage is 500 AI credits ($5.00). Limit: 100 ($1.00). This prompt was not sent.";

test('5.1: Stop blocks the prompt, and the next prompt asks again', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  for (const n of [1, 2]) {
    assert.equal(blocked(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP })), `${DAY_REACHED} You chose Stop. Send it again to be asked again.`);
    assert.equal(h.dialogs(), n);
    assert.equal(h.stateFile(`stopped-${SESSION}`), '');
  }
  assert.match(decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: ALLOW }).stdout).permissionDecisionReason, /The user chose Stop/);
  assert.equal(h.dialogs(), 2, 'a tool call still running does not ask');
});

test('5.1: Allow lets the prompt through; its tool calls ask only after the next step', (impl) => {
  for (const [limit, x] of /** @type {const} */ ([['SESSION', 'session'], ['DAY', 'day'], ['MONTH', 'month']])) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 500);
    h.config({ HARD_STOP: 1, [`HARD_STOP_${limit}`]: 100, HARD_STOP_REPEAT_CREDITS: 50 });
    assert.equal(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: ALLOW }).stdout, '');
    assert.equal(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP }).stdout, '');
    h.expireCache();
    assert.equal(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP }).stdout, '', x);
    assert.equal(h.dialogs(), 1);
    h.addUsage(SESSION, 60);
    assert.match(blocked(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP })), /560 AI credits/);
    assert.equal(h.dialogs(), 2);
  }
});

test('5.1: a prompt below the limit passes, and its first tool call is checked afresh', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 90);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_ASK: 0 });
  assert.equal(h.run('userPromptSubmitted', prompt()).stdout, '');
  h.addUsage(SESSION, 20);
  assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny');
});

test('5.1: no answer blocks the prompt', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  assert.equal(blocked(h.run('userPromptSubmitted', prompt(), { STUB_GAVE_UP: '1' })), `${DAY_REACHED} Nobody answered the question in time. Send it again to be asked again.`);
  assert.equal(h.stateFile(`stopped-${SESSION}`), 'unanswered\n');
});

test('5.1: SIGTERM while a prompt asks blocks it', { skip: !unix && 'no POSIX signals on Windows' }, async (impl) => {
  const h = vscodeHome(impl);
  const run = h.start('userPromptSubmitted', prompt());
  await questions(h);
  run.child.kill('SIGTERM');
  assert.match(blocked(await run.done), /Nobody answered the question in time/);
  assert.equal(h.stateFile(`stopped-${SESSION}`), 'unanswered\n');
  assertClean(h);
});

test('5.1: with asking off the prompt is blocked with the way out', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_ASK: 0 });
  const text = blocked(h.run('userPromptSubmitted', prompt()));
  assert.ok(text.startsWith(`${DAY_REACHED} To go on, raise the limit, or pause hard stops from the Copilot Spend Guard item in the VS Code status bar. If you no longer use Copilot Spend Guard in VS Code, turn hard stops off with this command in a terminal: \``), text);
  assert.doesNotMatch(text, /do not run it yourself|tell the user/);
  assert.equal(h.dialogs(), 0);
  assert.equal(h.stateFile(`stopped-${SESSION}`), null);
});

test('5.1: a dialog that cannot be shown blocks the prompt with the way out', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  breakUi(h);
  assert.equal(blocked(h.run('userPromptSubmitted', prompt())), `${DAY_REACHED} The question could not be shown. To go on, raise the limit, or pause hard stops from the Copilot Spend Guard item in the VS Code status bar.`);
});

test('5.1: VS Code asks at the prompt; while it is closed the block says how to go on', async (impl) => {
  const h = vscodeHome(impl);
  const r = await answered(h, h.start('userPromptSubmitted', prompt()), 'allow-session');
  assert.equal(r.q.folder, 'demo');
  assert.equal(r.stdout, '');
  assert.equal(h.run('preToolUse', { sessionId: SESSION }).stdout, '');
  assertClean(h);
  const closed = vscodeHome(impl);
  alive(closed, nowSec() - 60);
  const text = blocked(closed.run('userPromptSubmitted', prompt()));
  assert.match(text, /This prompt was not sent\. VS Code is not open, so nobody could be asked\. Open VS Code and send it again\. If you no longer use .* turn hard stops off with this command/);
  if (unix) {
    const command = String(/`(.*)`/.exec(text)?.[1]);
    require('child_process').execFileSync('/bin/bash', ['-c', command]);
    assert.equal(closed.run('userPromptSubmitted', prompt()).stdout, '', 'the command lets the next prompt through');
  }
});

test('5.1: usage that cannot be read, no store, a pause and hard stops off let the prompt through', (impl) => {
  const limit = { HARD_STOP: 1, HARD_STOP_DAY: 100, HARD_STOP_ASK: 0, HARD_STOP_FAIL_CLOSED: 1 };
  const make = (/** @type {Record<string, number>} */ config) => {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 500);
    h.config(config);
    return h;
  };
  const broken = make(limit);
  fs.writeFileSync(broken.db, 'garbage');
  assert.equal(broken.run('userPromptSubmitted', prompt()).stdout, '');
  assert.match(broken.log(), /error: /);
  assert.equal(decision(broken.run('preToolUse', { sessionId: SESSION }).stdout)?.permissionDecision, 'deny', 'the tool calls stay guarded');
  const none = make({ ...limit, CHAT_DAY: 500, CHAT_MONTH: 500, CHAT_DATE: Number(ymd(dayAt(0))) });
  fs.rmSync(none.db);
  for (const p of [prompt(), chatPayload('UserPromptSubmit', { prompt: 'hi' })]) assert.equal(none.run('userPromptSubmitted', p).stdout, '');
  assert.equal(none.stateFile('last-error'), null, 'and it is no error');
  for (const [k, v] of /** @type {[string, number][]} */ ([['HARD_STOP', 0], ['HARD_STOP_PAUSED_UNTIL', nowSec() + 600]])) assert.equal(make({ ...limit, [k]: v }).run('userPromptSubmitted', prompt()).stdout, '');
});

test('5.1: prompts of sub-agents and of the host itself neither ask nor release a Stop', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.addUsage(SESSION, 1, { agent: 'agent-stored-1' });
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  blocked(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP }));
  h.run('subagentStart', { sessionId: SESSION, agentId: AGENT });
  for (const p of [
    prompt('do it', { agentId: AGENT, parentAgentId: SESSION }),
    prompt('do it', { sessionId: AGENT }),
    prompt('do it', { sessionId: 'agent-stored-1' }),
    prompt('<system_notification>\nAgent "x" is idle.\n</system_notification>'),
    prompt('[Terminal 1a-2b notification: command completed with exit code 0.]\nTerminal output:\n'),
    prompt('You have not yet marked the task as complete using the task_complete tool. If you were'),
    prompt('This is an internal autopilot control message, not an end-user request.'),
  ]) assert.equal(h.run('userPromptSubmitted', p, { STUB_ANSWER: STOP }).stdout, '', JSON.stringify(p));
  assert.equal(h.dialogs(), 1);
  assert.equal(h.stateFile(`stopped-${SESSION}`), '');
});

test('5.1: a slash command passes and releases the Stop; a path at the start is a prompt', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  blocked(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP }));
  for (const text of ['/model', '/compact now', '/plugin:do\nit']) assert.equal(h.run('userPromptSubmitted', prompt(text), { STUB_ANSWER: STOP }).stdout, '', text);
  assert.equal(h.stateFile(`stopped-${SESSION}`), null);
  assert.equal(h.dialogs(), 1);
  for (const text of ['/usr/bin is full', '/ what', "it's /model | \"x\""]) blocked(h.run('userPromptSubmitted', prompt(text), { STUB_ANSWER: STOP }));
  assert.equal(h.dialogs(), 4);
});

test('5.1: max effort blocks one prompt; after a switch with /model the next one passes', (impl) => {
  for (const ask of [0, 1]) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 1, { effort: 'max' });
    h.config({ HARD_STOP: 1, HARD_STOP_MAX_EFFORT: 1, HARD_STOP_ASK: ask });
    const text = blocked(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP }));
    assert.match(text, /The last call of this session ran on reasoning effort max, which is blocked\. Switch to High or Auto with \/model\. This prompt was not sent\./);
    assert.match(text, /end it again after the switch/);
    assert.equal(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP }).stdout, '');
    assert.equal(decision(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP }).stdout)?.permissionDecision, 'deny', 'still on max: the tool call is held');
    h.addUsage(SESSION, 1, { effort: 'max' });
    blocked(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP }));
    h.addUsage(SESSION, 1, { effort: 'high' });
    assert.equal(h.run('userPromptSubmitted', prompt(), { STUB_ANSWER: STOP }).stdout, '');
  }
});

test('5.1: a prompt and a tool call at the same time share one question', async (impl) => {
  const h = vscodeHome(impl);
  const a = h.start('userPromptSubmitted', prompt());
  const [q] = await questions(h);
  const b = h.start('preToolUse', { sessionId: SESSION });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(asks(h).length, 1);
  answer(h, q.id, { id: q.id, answer: 'stop' });
  assert.match(blocked(await a.done), /You chose Stop/);
  assert.match(decision((await b.done).stdout)?.permissionDecisionReason, /The user chose Stop/);
  assertClean(h);
});

test('5.1: VS Code\'s Local agent gets the same block', (impl) => {
  const h = hookHome({ impl });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_DAY: 100 });
  assert.equal(blocked(h.run('userPromptSubmitted', chatPayload('UserPromptSubmit', { prompt: 'hi' }), { STUB_ANSWER: STOP })), `${DAY_REACHED} You chose Stop. Send it again to be asked again.`);
  assert.equal(h.stateFile(`stopped-${CHAT}`), '');
});

const promptHome = (/** @type {'bash'|'node'} */ impl, /** @type {Record<string, string|number>} */ config = {}) => {
  const h = hookHome({ impl });
  h.config({ HARD_STOP: 1, HARD_STOP_PROMPT: 100, HARD_STOP_REPEAT_CREDITS: 50, ...config });
  return h;
};
/** The reason of the next tool call's denial, '' when it is allowed; asked again, not taken from the cache. */
const promptGate = (/** @type {ReturnType<typeof hookHome>} */ h, /** @type {Record<string, string>} */ env = { STUB_ANSWER: STOP }, sid = SESSION) => {
  h.expireCache();
  return reasonOf(h.run('preToolUse', { sessionId: sid }, env));
};
const agoIso = (/** @type {number} */ sec) => new Date(Date.now() - sec * 1000).toISOString();
const NOT_MARKED = /nothing tells when its current prompt began; the prompt limit applies from the next prompt/g;

test('5.4: the prompt limit counts from the user\'s last prompt, sub-agents included', (impl) => {
  const h = promptHome(impl);
  h.addUsage(SESSION, 900);
  assert.equal(h.run('userPromptSubmitted', prompt()).stdout, '');
  assert.equal(promptGate(h), '', 'an earlier prompt does not count');
  h.addUsage(SESSION, 60);
  assert.equal(promptGate(h), '');
  h.addUsage(SESSION, 40, { agent: AGENT });
  h.addUsage('sess-other', 5000);
  assert.match(promptGate(h), /^Copilot Spend Guard hard stop: The current prompt has used 100 AI credits \(\$1\.00\)\. Limit: 100 \(\$1\.00\)\. The user chose Stop\./);
  assert.equal(h.dialogs(), 1);
  assert.match(promptGate(h), /The user chose Stop/, 'Stop holds');
  assert.equal(h.dialogs(), 1);
  // A sub-agent of the session is held by the same limit.
  h.run('subagentStart', { sessionId: SESSION, agentId: AGENT });
  assert.match(promptGate(h, { STUB_ANSWER: STOP }, AGENT), /current prompt has used .* The user chose Stop/);

  // The next prompt passes, and starts from zero.
  assert.equal(h.run('userPromptSubmitted', prompt('try another way')).stdout, '');
  assert.equal(promptGate(h), '');
  assert.equal(h.dialogs(), 1);
});

test('5.4: only a prompt the user wrote starts from zero', (impl) => {
  const h = promptHome(impl);
  h.run('userPromptSubmitted', prompt());
  h.addUsage(SESSION, 150);
  h.run('userPromptSubmitted', prompt('<system_notification>\nAgent "x" has completed.\n</system_notification>'));
  h.run('userPromptSubmitted', prompt('/compact'));
  h.run('userPromptSubmitted', prompt('do this', { agentId: AGENT }));
  assert.match(promptGate(h), /The current prompt has used 150 AI credits/);
});

test('5.4: Allow lifts the limit for this prompt by the step; the next prompt has the plain limit', (impl) => {
  const h = promptHome(impl);
  h.run('userPromptSubmitted', prompt());
  h.addUsage(SESSION, 120);
  assert.equal(promptGate(h, { STUB_ANSWER: ALLOW }), '');
  const start = (h.stateFile(`prompt-${SESSION}`) || '').trim();
  assert.match(start, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(h.stateFile(`allow-prompt-${SESSION}`), `${start}|170|100:50\n`);
  assert.equal(h.stateFile(`over-prompt-${SESSION}`), `${start}|120|100:50\n`);
  assert.match(h.uiCalls(), /Allow \$0\.50 more for this prompt/);
  assert.match(h.uiCalls(), /Allowing applies to the current prompt only\./);
  h.addUsage(SESSION, 49);
  assert.equal(promptGate(h), '');
  h.addUsage(SESSION, 1);
  assert.match(promptGate(h), /has used 170 AI credits/, 'the step is spent');
  h.run('userPromptSubmitted', prompt());
  h.addUsage(SESSION, 100);
  assert.match(promptGate(h), /has used 100 AI credits/, 'the lift was for the earlier prompt');
});

test('5.4: VS Code asks without "all sessions"', async (impl) => {
  const h = vscodeHome(impl, { HARD_STOP_SESSION: 0, HARD_STOP_PROMPT: 100, HARD_STOP_REPEAT_CREDITS: 0 });
  h.run('userPromptSubmitted', prompt());
  h.addUsage(SESSION, 120);
  const r = await answered(h, h.start('preToolUse', { sessionId: SESSION }), 'allow');
  assert.equal(r.q.allow, 'Allow for the rest of this prompt');
  assert.equal('both' in r.q, false);
  assert.deepEqual([r.status, r.stdout], [0, '']);
  assert.match(h.stateFile(`allow-prompt-${SESSION}`) || '', /\|999999999999\|100:0\n$/);
  h.addUsage(SESSION, 5000);
  assert.equal(promptGate(h), '');
  assertClean(h);
});

test('5.4: without a known prompt the latest call the user started counts, and only that', (impl) => {
  const h = promptHome(impl);
  h.addUsage(SESSION, 500, { initiator: 'user', at: agoIso(300) });
  h.addUsage(SESSION, 70, { initiator: 'agent', at: agoIso(100) });
  h.addUsage(SESSION, 60, { initiator: 'user', at: agoIso(200) }); // stored late: placed by its time
  h.addUsage(SESSION, 5, { initiator: 'user', agent: AGENT, at: agoIso(50) });
  assert.match(promptGate(h), /The current prompt has used 135 AI credits/);
  assert.equal((h.log().match(NOT_MARKED) || []).length, 0);
});

test('5.4: when nothing tells where the prompt began, the limit does not block and that is logged once', (impl) => {
  for (const initiator of ['', 'agent']) { // no such column; no such call
    const h = promptHome(impl);
    h.addUsage(SESSION, 500, initiator ? { initiator } : {});
    assert.equal(promptGate(h), '');
    assert.equal(promptGate(h), '');
    assert.equal((h.log().match(NOT_MARKED) || []).length, 1);
    assert.equal(h.stateFile('last-error'), null, 'not a failure to read usage');
    h.run('userPromptSubmitted', prompt());
    h.addUsage(SESSION, 101);
    assert.match(promptGate(h), /The current prompt has used 101 AI credits/);
  }
});

test('5.4: other limits come first, and a lifted one does not hide the prompt limit, or the reverse', (impl) => {
  const h = promptHome(impl, { HARD_STOP_SESSION: 100, HARD_STOP_MAX_EFFORT: 1 });
  h.run('userPromptSubmitted', prompt());
  h.addUsage(SESSION, 120, { effort: 'max' });
  assert.equal(promptGate(h, { STUB_ANSWER: ALLOW }), '');
  assert.match(h.log(), /allowed \(session, /);
  assert.equal(promptGate(h, { STUB_ANSWER: ALLOW }), '');
  assert.match(h.log(), /allowed \(prompt, /);
  assert.match(promptGate(h), /reasoning effort max/);
});

test('5.4: a changed prompt limit counts at once; 0 is off', (impl) => {
  const h = promptHome(impl, { HARD_STOP_PROMPT: 0 });
  h.run('userPromptSubmitted', prompt());
  h.addUsage(SESSION, 120);
  const gateNow = () => reasonOf(h.run('preToolUse', { sessionId: SESSION }, { STUB_ANSWER: STOP }));
  assert.equal(gateNow(), '');
  h.config({ HARD_STOP: 1, HARD_STOP_PROMPT: 100 });
  assert.match(gateNow(), /The current prompt has used 120/, 'the prompt was marked while the limit was off');
  h.config({ HARD_STOP: 1, HARD_STOP_PROMPT: 130 });
  assert.equal(gateNow(), '');
});

test('5.4: a chat is not measured against the prompt limit, and sessionEnd drops the prompt\'s files', (impl) => {
  const c = promptHome(impl, { HARD_STOP_SESSION: 100, HARD_STOP_MAX_EFFORT: 1 });
  c.run('userPromptSubmitted', chatPayload('UserPromptSubmit', { prompt: 'go' }));
  assert.equal(c.run('preToolUse', chatTool()).stdout, '');
  assert.match(c.log(), /the prompt, session and max-effort limit cannot be checked for chat/);

  const h = promptHome(impl);
  h.run('userPromptSubmitted', prompt());
  h.addUsage(SESSION, 120);
  promptGate(h, { STUB_ANSWER: ALLOW });
  h.run('sessionEnd', { sessionId: SESSION });
  for (const f of ['prompt', 'over-prompt', 'allow-prompt']) assert.equal(h.stateFile(`${f}-${SESSION}`), null, f);
});

const sql = (/** @type {ReturnType<typeof hookHome>} */ h, /** @type {string} */ text) => {
  const c = new DatabaseSync(h.db);
  c.exec(text);
  c.close();
};
const dropColumns = (/** @type {ReturnType<typeof hookHome>} */ h, /** @type {string[]} */ ...names) => names.forEach((n) => sql(h, `ALTER TABLE assistant_usage_events DROP COLUMN ${n}`));
const LACKS = /the store lacks/g;

test('a store without reasoning_effort: only the max-effort limit is off, and that is logged once per session', (impl) => {
  const h = hookHome({ impl });
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_MAX_EFFORT: 1 });
  h.addUsage(SESSION, 60, { effort: 'max' });
  assert.match(promptGate(h), /reasoning effort max/);
  h.run('userPromptSubmitted', prompt('/model'));
  dropColumns(h, 'reasoning_effort');
  assert.equal(promptGate(h), '', 'also when the effort was read before');
  sql(h, `INSERT INTO assistant_usage_events (session_id, agent_id, total_nano_aiu) VALUES ('${SESSION}', '${AGENT}', 50000000000)`);
  assert.match(promptGate(h), /This session has used 110 AI credits/);
  // The sub-agent is still found by its calls.
  assert.match(promptGate(h, { STUB_ANSWER: STOP }, AGENT), /This session has used 110 AI credits/);
  assert.match(h.log(), new RegExp(`session ${SESSION}: the store lacks reasoning_effort: the max-effort limit is off$`, 'm'));
  assert.equal((h.log().match(LACKS) || []).length, 1);
  assert.equal(h.stateFile('last-error'), null);
  assert.match(h.run('report').stdout, /^Today: +110 credits/m);
});

test('a store without agent_id: the spending limits hold, for mapped sub-agents too', (impl) => {
  const h = promptHome(impl, { HARD_STOP_SESSION: 1000, HARD_STOP_MAX_EFFORT: 1 });
  h.addUsage(SESSION, 150, { effort: 'max', initiator: 'user' });
  dropColumns(h, 'agent_id');
  assert.equal(promptGate(h), '', 'whose call was on max effort, and which one the user started, is not known');
  h.run('subagentStart', { sessionId: SESSION, agentId: AGENT });
  assert.equal(promptGate(h, { STUB_ANSWER: STOP }, AGENT), '');
  h.run('userPromptSubmitted', prompt());
  sql(h, `INSERT INTO assistant_usage_events (session_id, total_nano_aiu, created_at) VALUES ('${SESSION}', 101000000000, '${new Date().toISOString()}')`);
  assert.match(promptGate(h), /The current prompt has used 101 AI credits/);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 200 });
  assert.match(promptGate(h, { STUB_ANSWER: STOP }, AGENT), /This session has used 251 AI credits/);
  assert.match(h.log(), new RegExp(`session ${SESSION}: the store lacks agent_id: the max-effort limit is off, and the calls of a sub-agent do not tell its session$`, 'm'));
  assert.equal((h.log().match(LACKS) || []).length, 1);
  assert.equal(h.stateFile('last-error'), null);

  // An unknown id cannot be looked up by its calls, and that is no failure either.
  assert.equal(promptGate(h, { STUB_ANSWER: STOP }, 'agent-unmapped-9'), '');
  assert.equal(h.stateFile('last-error'), null);
});

test('a store without its sessions table: a sub-agent is still measured against its parent', (impl) => {
  const h = hookHome({ impl });
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  h.addUsage(SESSION, 150);
  sql(h, 'DROP TABLE sessions');
  dropColumns(h, 'agent_id', 'reasoning_effort');
  fs.mkdirSync(h.state, { recursive: true });
  fs.writeFileSync(path.join(h.state, `agent-${AGENT}`), 'sess-wrong\n'); // of an earlier version
  h.expireCache();
  assert.match(reasonOf(h.run('preToolUse', { sessionId: AGENT, agentId: AGENT, parentAgentId: SESSION }, { STUB_ANSWER: STOP })), /This session has used 150 AI credits/);
  assert.match(h.log(), /the store lacks agent_id and reasoning_effort: /);
});

test('a store without the cost, the time, the session or the id of a call cannot be read', (impl) => {
  for (const name of ['total_nano_aiu', 'created_at', 'session_id', 'id']) {
    const h = hookHome({ impl });
    h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1000 });
    h.addUsage(SESSION, 5);
    sql(h, `DROP INDEX idx_assistant_usage_events_session; ALTER TABLE assistant_usage_events RENAME COLUMN ${name} TO other`);
    assert.match(reasonOf(h.run('preToolUse', { sessionId: SESSION })), /cannot read Copilot usage/, name);
    assert.match(h.log(), /usage query failed: /, name);
  }
});

test('a store replaced by a longer one is counted from the start', (impl) => {
  const h = hookHome({ impl });
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 150 });
  for (let i = 0; i < 3; i++) h.addUsage(SESSION, 10, { effort: 'max' });
  assert.equal(promptGate(h), '');
  // The new store has passed the last id the hook remembers.
  sql(h, "DELETE FROM assistant_usage_events; DELETE FROM sqlite_sequence WHERE name = 'assistant_usage_events'");
  for (let i = 0; i < 4; i++) h.addUsage(SESSION, 40, { at: new Date(Date.now() - 5000 + i).toISOString() });
  const report = () => h.run('report').stdout;
  assert.match(report(), /^Today: +160 credits .* 4 calls$/m);
  assert.match(report(), /^Session|^Month: +160 /m);
  assert.match(promptGate(h), /This session has used 160 AI credits/);
  // And one that has exactly as many calls.
  sql(h, "DELETE FROM assistant_usage_events; DELETE FROM sqlite_sequence WHERE name = 'assistant_usage_events'");
  for (let i = 0; i < 4; i++) h.addUsage(SESSION, 50, { at: new Date(Date.now() - 3000 + i).toISOString() });
  assert.match(report(), /^Today: +200 credits/m);
});
