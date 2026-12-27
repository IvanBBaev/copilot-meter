'use strict';

// Roadmap 6.1–6.4: the analytics queries and the session view, against a fixture session store.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const a = require('../analytics');
const sv = require('../session-view');
const { ROOT, tempDir, sqlite, createStore } = require('./helpers');

// The columns of Copilot CLI's session store (schema version 11) that the queries read.
const SCHEMA = `
CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, host_type TEXT, branch TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, user_message TEXT, assistant_response TEXT, timestamp TEXT);
CREATE TABLE checkpoints (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, checkpoint_number INTEGER NOT NULL, title TEXT, overview TEXT, created_at TEXT);
CREATE TABLE session_files (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, file_path TEXT NOT NULL, tool_name TEXT, turn_index INTEGER, first_seen_at TEXT);
CREATE TABLE assistant_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER, agent_id TEXT, parent_tool_call_id TEXT,
  model TEXT NOT NULL, copilot_usage_model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
  cache_write_tokens INTEGER, reasoning_tokens INTEGER, total_nano_aiu INTEGER, request_multiplier REAL, duration_ms INTEGER,
  time_to_first_token_ms INTEGER, output_ttft_ms REAL, inter_token_latency_ms INTEGER, initiator TEXT, api_endpoint TEXT,
  reasoning_effort TEXT, finish_reason TEXT, content_filter_triggered INTEGER, token_details_json TEXT, created_at TEXT, event_id TEXT
);
`;

// Nano-AIU per token: input 1e6, cache read 1e5, cache write 1.25e6, output 5e6 (batch of 1e6 tokens).
const PRICE = { input: 1e6, cache_read: 1e5, cache_write: 1.25e6, output: 5e6 };
const details = (/** @type {{ input?: number, cr?: number, cw?: number, out?: number }} */ t) => /** @type {Array<[keyof typeof PRICE, number]>} */ ([
  ['input', t.input || 0], ['cache_read', t.cr || 0], ['cache_write', t.cw || 0], ['output', t.out || 0],
]).map(([type, count]) => ({ batchSize: 1e6, costPerBatch: PRICE[type] * 1e6, tokenCount: count, tokenType: type, model: 'm' }));

/** @param {unknown} v */
const lit = (v) => (v === undefined || v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/**
 * @param {{ s: string, turn?: number, agent?: string, parent?: string, at: string, dur?: number, cr?: number, cw?: number, out?: number, initiator?: string }} c
 */
function callSql(c) {
  const out = c.out ?? 100;
  const cr = c.cr || 0;
  const cw = c.cw || 0;
  const nano = cr * PRICE.cache_read + cw * PRICE.cache_write + out * PRICE.output;
  const initiator = c.initiator || (c.agent ? 'sub-agent' : 'agent');
  return `INSERT INTO assistant_usage_events (session_id, turn_index, agent_id, parent_tool_call_id, model, input_tokens, output_tokens,
    cache_read_tokens, cache_write_tokens, reasoning_tokens, total_nano_aiu, duration_ms, initiator, token_details_json, created_at)
    VALUES (${lit(c.s)}, ${lit(c.turn)}, ${lit(c.agent)}, ${lit(c.parent)}, 'm', ${cr + cw}, ${out}, ${cr}, ${cw}, 0, ${nano},
    ${c.dur ?? 1000}, ${lit(initiator)}, ${lit(JSON.stringify(details({ cr, cw, out })))}, ${lit(c.at)});`;
}

const S1 = 'sess-1111';
const S2 = 'sess-2222';

function fixture() {
  const dir = tempDir();
  const db = path.join(dir, 'session-store.db');
  const D = '2026-12-01T';
  sqlite(db, [
    SCHEMA,
    `INSERT INTO sessions (id, cwd, branch, summary) VALUES ('${S1}', '/work/alpha', 'main', 'Summary <one>'), ('${S2}', '/work/beta', NULL, 'Summary two');`,
    `INSERT INTO turns (session_id, turn_index, user_message, timestamp) VALUES
      ('${S1}', 0, 'first <script>alert(1)</script> prompt', '${D}10:05:00.000Z'),
      ('${S1}', 1, 'second prompt', '${D}10:30:00.000Z'),
      ('${S1}', 2, 'third prompt, no calls', '${D}10:40:00.000Z'),
      ('${S2}', 0, 'other session', '2026-12-02T09:05:00.000Z');`,
    `INSERT INTO checkpoints (session_id, checkpoint_number, title, created_at) VALUES ('${S1}', 1, 'Checkpoint one', '${D}10:21:00.500Z');`,
    // Session 1, turn 0: main agent (cold start, then warm) and sub-agent agent-x (cold start, then warm).
    callSql({ s: S1, turn: 0, at: `${D}10:00:10.000Z`, dur: 2000, cw: 1000, initiator: 'user' }),
    callSql({ s: S1, turn: 0, at: `${D}10:00:20.000Z`, cr: 1000, cw: 500 }),
    callSql({ s: S1, turn: 0, agent: 'agent-x', at: `${D}10:00:30.000Z`, cw: 800 }),
    callSql({ s: S1, turn: 0, agent: 'agent-x', at: `${D}10:00:40.000Z`, cr: 800, cw: 100 }),
    // Turn 1: 20 minutes idle, so the main agent rebuilds its cache; then a compaction and a warm call.
    callSql({ s: S1, turn: 1, at: `${D}10:20:21.000Z`, dur: 1000, cw: 2000, initiator: 'user' }),
    callSql({ s: S1, turn: 1, at: `${D}10:21:00.000Z`, cr: 2000, initiator: 'compaction' }),
    callSql({ s: S1, turn: 1, at: `${D}10:22:00.000Z`, cw: 300 }),
    // Session 2: one main call and sub-agent agent-y, whose start is recorded as parent_tool_call_id.
    callSql({ s: S2, turn: 0, at: '2026-12-02T09:00:00.000Z', cw: 500, initiator: 'user' }),
    callSql({ s: S2, turn: 0, agent: 'agent-y', parent: 'tc-9', at: '2026-12-02T09:00:30.000Z', cw: 400 }),
    callSql({ s: S2, turn: 0, agent: 'agent-y', parent: 'tc-9', at: '2026-12-02T09:01:00.000Z', cr: 400 }),
  ].join('\n'));
  // events.jsonl for session 1 only: the agent name, one tool run, a usage record with tool definitions.
  const ev = path.join(dir, 'session-state', S1);
  fs.mkdirSync(ev, { recursive: true });
  fs.writeFileSync(path.join(ev, 'events.jsonl'), [
    { type: 'tool.execution_start', timestamp: `${D}10:00:25.000Z`, data: { toolCallId: 'tc-1', toolName: 'task' } },
    { type: 'subagent.started', agentId: 'agent-x', timestamp: `${D}10:00:26.000Z`, data: { toolCallId: 'tc-1', agentName: 'explore', agentDisplayName: 'Explore <agent>', agentType: 'explore' } },
    { type: 'session.usage_record', timestamp: `${D}10:00:30.000Z`, agentId: 'agent-x', data: { usage: { cacheReadTokens: 0, cacheWriteTokens: 800, toolTokenCount: 400, availableToolCount: 12, copilotUsage: { totalNanoAiu: 1.5e9, tokenDetails: details({ cw: 800, out: 100 }) } } } },
    { type: 'subagent.completed', agentId: 'agent-x', timestamp: `${D}10:00:41.000Z`, data: { toolCallId: 'tc-1', agentName: 'explore', totalToolCalls: 0, durationMs: 15000 } },
    { type: 'tool.execution_complete', timestamp: `${D}10:00:42.000Z`, data: { toolCallId: 'tc-1', success: true, toolTelemetry: { metrics: { result_token_count: 50 } } } },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n{"type":"session.usage_record", "trunc');
  return { dir, db };
}

const fx = fixture();
const close = (/** @type {number | null} */ actual, /** @type {number} */ expected, msg = '') => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${msg} ${actual} != ${expected}`);

test('6.1: cost per sub-agent run, with names from events.jsonl and parent tool call ids', async () => {
  const runs = await a.getSubagentRuns(fx.db, { copilotDir: fx.dir });
  assert.equal(runs.length, 2);
  const [x, y] = runs;
  assert.equal(x.agentId, 'agent-x');
  assert.equal(x.sessionId, S1);
  close(x.credits, 2.205, 'agent-x');
  assert.equal(x.calls, 2);
  assert.equal(x.name, 'explore');
  assert.equal(x.displayName, 'Explore <agent>');
  assert.equal(x.parentToolCallId, 'tc-1', 'from subagent.started when the store has none');
  assert.equal(x.turnIndex, 0);
  assert.equal(x.maxContext, 900);
  assert.equal(x.cacheWriteTokens, 900);
  assert.equal(y.agentId, 'agent-y');
  close(y.credits, 1.54, 'agent-y');
  assert.equal(y.name, null);
  assert.equal(y.parentToolCallId, 'tc-9', 'from the store');

  const byType = a.costByAgentType(runs);
  assert.deepEqual(byType.map((r) => [r.name, r.runs, r.calls]), [['explore', 1, 2], ['(name not recorded)', 1, 2]]);
  close(byType[0].avgCredits, 2.205);

  const since = await a.getSubagentRuns(fx.db, { since: '2026-12-02T00:00:00' });
  assert.deepEqual(since.map((r) => r.agentId), ['agent-y']);
  const one = await a.getSubagentRuns(fx.db, { sessionId: S1 });
  assert.deepEqual(one.map((r) => [r.agentId, r.name]), [['agent-x', null]], 'no names without copilotDir');

  const split = await a.getAgentSplit(fx.db);
  const by = Object.fromEntries(split.map((r) => [r.who, r]));
  assert.equal(by['sub-agent'].calls, 4);
  assert.equal(by['sub-agent'].runs, 2);
  close(by['sub-agent'].credits, 3.745);
  assert.equal(by.main.calls, 5);
  close(by.main.credits, 7.975);
  close(by.compaction.credits, 0.7);
});

test('6.4: cache rebuilds after idle gaps, priced from each call\'s token details', async () => {
  const c = await a.getCacheRebuilds(fx.db, { sessionId: S1 });
  assert.equal(c.idleMinutes, 5);
  assert.equal(c.calls, 6, 'compactions are left out');
  assert.equal(c.rebuilds, 1);
  assert.equal(c.rebuildTokens, 2000);
  close(c.rebuildCredits, 2.5);
  close(c.excessCredits, 2.3, '2000 tokens at write minus read price');
  assert.equal(c.coldStarts, 2, 'first call of the main agent and of agent-x');
  close(c.coldStartCredits, 2.25);
  close(c.totalWriteCredits, 5.875);
  assert.deepEqual(c.byGap.map((g) => g.rebuilds), [1, 0, 0]);
  assert.equal(c.top.length, 1);
  const r = c.top[0];
  assert.equal(r.agentId, null);
  assert.equal(r.turnIndex, 1);
  close(r.gapMinutes, 20, 'start of the call minus the end of the previous one');
  close(r.credits, 3);

  const lax = await a.getCacheRebuilds(fx.db, { sessionId: S1, idleMinutes: 30 });
  assert.equal(lax.rebuilds, 0);
  assert.equal(lax.coldStarts, 2);

  const all = await a.getCacheRebuilds(fx.db);
  assert.equal(all.calls, 9);
  assert.equal(all.coldStarts, 4);
  // The window still sees calls before the lower bound: 10:20 has its predecessor at 10:00.
  const late = await a.getCacheRebuilds(fx.db, { since: '2026-12-01T10:20:00' });
  assert.equal(late.rebuilds, 1);
  assert.equal(late.coldStarts, 2, 'session 2 only');
});

test('6.3: session drill-down: prompt timeline, cost per turn, context growth, compactions', async () => {
  const d = await a.getSessionDrill(fx.db, S1, { copilotDir: fx.dir });
  close(d.session.credits, 9.755);
  assert.equal(d.session.calls, 7);
  assert.equal(d.session.subCalls, 2);
  close(d.session.subCredits, 2.205);
  assert.equal(d.session.compactions, 1);
  assert.equal(d.session.maxContext, 2000, 'compaction input is not context growth');
  assert.equal(d.session.prompts, 3);
  assert.equal(d.session.summary, 'Summary <one>');

  assert.deepEqual(d.turns.map((t) => [t.turn, t.calls, t.subagents, t.compactions, t.maxContext]), [[0, 4, 1, 0, 1500], [1, 3, 0, 1, 2000], [2, 0, 0, 0, null]]);
  close(d.turns[0].credits, 5.18);
  close(d.turns[0].subCredits, 2.205);
  close(d.turns[1].credits, 4.575);
  assert.equal(d.turns[0].startedAt, '2026-12-01T10:00:10.000Z', 'first call, not the prompt\'s completion time');
  assert.equal(d.turns[2].prompt, 'third prompt, no calls');

  assert.deepEqual(d.context.map((p) => p.inputTokens), [1000, 1500, 2000, 300]);
  assert.equal(d.contextPoints, 4);
  assert.equal(d.compactions.length, 1);
  assert.deepEqual({ ...d.compactions[0] }, { at: '2026-12-01T10:21:00.000Z', turn: 1, credits: 0.7, inputTokens: 2000, before: 2000, after: 300, title: 'Checkpoint one' });

  assert.equal(d.subagents.length, 1);
  assert.equal(d.byAgentType[0].name, 'explore');
  assert.equal(d.cache.rebuilds, 1);
  assert.ok(d.events, 'events.jsonl read; the truncated last line is skipped');
  assert.deepEqual(d.events.tools.map((t) => [t.tool, t.executions, t.resultTokens, t.durationMs]), [['task', 1, 50, 17000]]);
  assert.equal(d.events.toolDefinitions.callsWithData, 1);
  close(d.events.toolDefinitions.estCredits, 0.5, '400 tokens written to the cache (cold call)');

  const other = await a.getSessionDrill(fx.db, S2, { copilotDir: fx.dir });
  assert.equal(other.events, null, 'no events.jsonl');
  assert.equal(other.subagents[0].name, null);

  await assert.rejects(a.getSessionDrill(fx.db, '../../etc'), /Invalid session id/);
  await assert.rejects(a.getSessionDrill(fx.db, "x' OR 1=1 --"), /Invalid session id/);
});

test('listSessions: recent first, and most expensive first', async () => {
  const l = await a.listSessions(fx.db);
  assert.deepEqual(l.recent.map((s) => s.id), [S2, S1]);
  assert.deepEqual(l.top.map((s) => s.id), [S1, S2]);
  close(l.top[0].credits, 9.755);
  assert.equal(l.top[0].cwd, '/work/alpha');
});

test('6.2: tool results and tool definitions, priced per call', () => {
  const P = (/** @type {any} */ t) => details(t);
  const usage = (/** @type {Record<string, any>} */ u, /** @type {string} */ agentId = '') => ({ type: 'session.usage_record', ...(agentId ? { agentId } : {}), data: { usage: u } });
  const r = a.analyzeEvents([
    usage({ cacheReadTokens: 0, cacheWriteTokens: 20000, toolTokenCount: 10000, availableToolCount: 50, copilotUsage: { totalNanoAiu: 3e10, tokenDetails: P({ cw: 20000 }) } }),
    { type: 'tool.execution_start', timestamp: '2026-12-01T10:00:00.000Z', data: { toolCallId: 'a', toolName: 'view' } },
    { type: 'tool.execution_complete', timestamp: '2026-12-01T10:00:02.000Z', data: { toolCallId: 'a', success: true, toolTelemetry: { metrics: { result_token_count: 1000 } } } },
    { type: 'tool.execution_start', timestamp: '2026-12-01T10:00:03.000Z', data: { toolCallId: 'b', toolName: 'bash' } },
    { type: 'tool.execution_complete', timestamp: '2026-12-01T10:00:08.000Z', data: { toolCallId: 'b', success: false, toolTelemetry: { metrics: { result_token_count: 500 } } } },
    // Next call: the new results are written to the cache.
    usage({ cacheReadTokens: 20000, cacheWriteTokens: 1500, toolTokenCount: 10000, copilotUsage: { totalNanoAiu: 5e9, tokenDetails: P({ cr: 20000, cw: 1500 }) } }),
    // Then carried as cache reads.
    usage({ cacheReadTokens: 21500, cacheWriteTokens: 0, toolTokenCount: 10000, copilotUsage: { totalNanoAiu: 4e9, tokenDetails: P({ cr: 21500 }) } }),
    { type: 'session.compaction_complete', data: { success: true } },
    usage({ cacheReadTokens: 5000, cacheWriteTokens: 0, copilotUsage: { totalNanoAiu: 1e9, tokenDetails: P({ cr: 5000 }) } }),
    // A sub-agent has its own context.
    { type: 'subagent.started', agentId: 'ag1', data: { agentName: 'explore', toolCallId: 'tc-s' } },
    { type: 'tool.execution_start', agentId: 'ag1', timestamp: '2026-12-01T10:01:00.000Z', data: { toolCallId: 'c', toolName: 'grep' } },
    { type: 'tool.execution_complete', agentId: 'ag1', timestamp: '2026-12-01T10:01:01.000Z', data: { toolCallId: 'c', success: true, toolTelemetry: { metrics: { result_token_count: 200 } } } },
    usage({ cacheReadTokens: 0, cacheWriteTokens: 3000, copilotUsage: { totalNanoAiu: 2e9, tokenDetails: P({ cw: 3000 }) } }, 'ag1'),
    { type: 'subagent.completed', agentId: 'ag1', data: { totalToolCalls: 1, durationMs: 5000 } },
    { type: 'tool.execution_complete', data: { toolCallId: 'never-started' } },
  ]);
  const t = Object.fromEntries(r.tools.map((x) => [x.tool, x]));
  close(t.view.estCredits, 1.25 + 0.1, 'written once, read once, dropped at the compaction');
  close(t.bash.estCredits, 0.625 + 0.05);
  close(t.grep.estCredits, 0.25);
  assert.deepEqual([t.view.executions, t.view.failures, t.view.durationMs, t.view.resultTokens], [1, 0, 2000, 1000]);
  assert.deepEqual([t.bash.failures, t.bash.durationMs], [1, 5000]);
  assert.equal(t['(unknown)'].executions, 1);
  assert.deepEqual(r.tools.map((x) => x.tool), ['view', 'bash', 'grep', '(unknown)']);

  const d = r.toolDefinitions;
  assert.equal(d.calls, 5);
  assert.equal(d.callsWithData, 3);
  assert.equal(d.avgTokens, 10000);
  assert.equal(d.maxTools, 50);
  close(d.estCredits, 12.5 + 1 + 1, 'a cache write on the cold call, cache reads after');
  close(d.credits, 39);
  close(r.usageCredits, 42);
  assert.deepEqual({ ...r.agents.get('ag1') }, { name: 'explore', displayName: null, agentType: null, model: null, toolCallId: 'tc-s', totalToolCalls: 1, durationMs: 5000 });
});

test('SQL values are hex literals; bad bounds are refused', async () => {
  assert.equal(a.sqlText("a'b"), "CAST(X'612762' AS TEXT)");
  assert.equal(a.sqlText('\u0000'), "''");
  assert.equal(a.isSessionId('abc-123_x.y'), true);
  assert.equal(a.isSessionId('a/b'), false);
  assert.equal(a.isSessionId('a..b'), false);
  await assert.rejects(a.getSubagentRuns(fx.db, { since: "'; DROP TABLE x; --" }), /Invalid lower bound/);
});

test('downsample keeps the peak of each stretch', () => {
  const pts = Array.from({ length: 10 }, (_, i) => ({ inputTokens: i === 3 ? 99 : i }));
  assert.deepEqual(a.downsample(pts, 5).map((p) => p.inputTokens), [1, 99, 5, 7, 9]);
  assert.equal(a.downsample(pts, 20).length, 10);
});

test('session picker and drill-down keep complete Unicode characters at their limits', async () => {
  const cfg = { usdPerCredit: 0.01, hidePrompts: false };
  const prefix = 'a'.repeat(79) + '😀';
  const summary = prefix + 'b'.repeat(79) + '🚀';
  const items = sv.sessionPickItems({ recent: [{ id: S1, summary }], top: [] }, cfg, -1);
  assert.equal(items[1].label, prefix);
  const drill = await a.getSessionDrill(fx.db, S1, { copilotDir: fx.dir });
  const session = { ...drill.session, summary: summary + 'extra' };
  const html = sv.sessionHtml({ cfg, drill: { ...drill, session } }, 'N');
  assert.ok(html.includes(summary));
  assert.ok(!html.includes(summary + 'extra'));
});

test('session view: escaped, CSP with nonces, no inline styles, hidePrompts', async () => {
  const drill = await a.getSessionDrill(fx.db, S1, { copilotDir: fx.dir });
  const cfg = { usdPerCredit: 0.01, hidePrompts: false };
  const html = sv.sessionHtml({ cfg, drill }, 'NONCE');
  assert.match(html, /default-src 'none'; style-src 'nonce-NONCE'; script-src 'nonce-NONCE';/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /first &lt;script&gt;alert\(1\)&lt;\/script&gt; prompt/);
  assert.match(html, /Summary &lt;one&gt;/);
  assert.match(html, /Explore &lt;agent&gt;/);
  assert.doesNotMatch(html, /\sstyle=/, 'no inline style attributes');
  assert.equal((html.match(/<script/g) || []).length, 1);
  assert.match(html, /<polyline class="cline"/);
  assert.match(html, /Checkpoint one/);
  assert.match(html, /\$0\.10/, 'session cost: 9.755 credits');

  const hidden = sv.sessionHtml({ cfg: { ...cfg, hidePrompts: true }, drill }, 'N');
  assert.doesNotMatch(hidden, /first &lt;script|second prompt|Summary &lt;one|Checkpoint one/);

  const noEvents = sv.sessionHtml({ cfg, drill: await a.getSessionDrill(fx.db, S2, { copilotDir: fx.dir }) }, 'N');
  assert.match(noEvents, /kept no events\.jsonl/);
  assert.match(sv.sessionHtml({ cfg, error: '<bad>' }, 'N'), /&lt;bad&gt;/);
});

test('copilotMeter.showSession: argument, quick pick, hardened panel, package.json', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.contributes.commands.some((/** @type {any} */ c) => c.command === 'copilotMeter.showSession'));
  for (const f of ['analytics.js', 'session-view.js']) {
    assert.ok(pkg.files.includes(f), `${f} is shipped`);
  }
  assert.equal(pkg.scripts.check, 'node scripts/check-syntax.js', 'checks every .js file, so no list to keep');
  assert.match(fs.readFileSync(path.join(ROOT, 'extension.js'), 'utf8'), /registerCommand\('copilotMeter\.showSession'/);

  /** @type {any} */
  let panel = null;
  /** @type {any[]} */
  const picks = [];
  let pickAnswer = /** @type {any} */ (undefined);
  const vscode = /** @type {any} */ ({
    ViewColumn: { Active: -1 },
    QuickPickItemKind: { Separator: -1 },
    window: {
      showInformationMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showQuickPick: async (/** @type {any[]} */ items) => { picks.push(items); return pickAnswer ? items.find((i) => i.sessionId === pickAnswer) : undefined; },
      createWebviewPanel: (/** @type {string} */ _id, /** @type {string} */ _t, /** @type {any} */ _c, /** @type {any} */ options) => {
        panel = { options, html: '', title: '', revealed: 0, webview: { set html(v) { panel.html = v; }, get html() { return panel.html; }, onDidReceiveMessage(/** @type {Function} */ f) { panel.receive = f; } }, onDidDispose(/** @type {Function} */ f) { panel.dispose = f; }, reveal() { panel.revealed += 1; } };
        return panel;
      },
    },
  });
  let hidePrompts = false;
  const show = sv.createSessionCommand({ vscode, getConfig: () => ({ dbPath: fx.db, usdPerCredit: 0.01, hidePrompts }), getHistoryPath: () => '' });

  await show(S1);
  assert.equal(picks.length, 0, 'an id argument skips the quick pick');
  assert.deepEqual(panel.options.localResourceRoots, []);
  assert.equal(panel.options.enableScripts, true);
  assert.equal(panel.title, 'Session sess-111');
  assert.match(panel.html, /second prompt/);
  hidePrompts = true;
  await show.update();
  assert.doesNotMatch(panel.html, /second prompt/, 'P4-9: an open panel follows hidePrompts');
  hidePrompts = false;
  const slow = show.update();
  hidePrompts = true;
  await Promise.all([slow, show.update()]);
  assert.doesNotMatch(panel.html, /second prompt/, 'P4-15: an earlier render does not overwrite a later one');
  hidePrompts = false;

  await show({ sessionId: S2 });
  assert.equal(panel.revealed, 1, 'the panel is reused');
  assert.match(panel.html, /other session/);

  await show('../not-an-id');
  assert.equal(picks.length, 1, 'an invalid id opens the quick pick');
  const labels = picks[0].map((/** @type {any} */ i) => i.label);
  assert.deepEqual(labels, ['Recent', 'Summary two', 'Summary <one>']);
  assert.match(panel.html, /other session/, 'cancelled: nothing changes');

  pickAnswer = S1;
  await panel.receive({ type: 'pick' });
  assert.match(panel.html, /second prompt/);
  await panel.receive({ type: 'refresh' });
  assert.match(panel.html, /second prompt/);

  const items = sv.sessionPickItems({ recent: [{ id: S1, summary: 's', credits: 1, calls: 2, lastAt: '' }], top: [{ id: S1 }, { id: S2, summary: 't', credits: 5, calls: 1, lastAt: '', cwd: '/x/y' }] }, { usdPerCredit: 0.01, hidePrompts: true }, -1);
  assert.deepEqual(items.map((i) => i.label), ['Recent', 'Session sess-111', 'Most expensive', 'Session sess-222']);
  assert.match(String(items[3].detail), /· y ·/);
});

test('calls without a price or a session: a dash in the session view, no session in the list', async () => {
  const db = createStore(tempDir(), {
    events: [
      { session_id: 'free', turn_index: 0, credits: 0, created_at: '2026-12-01T10:00:00Z' },
      { session_id: 'none', turn_index: 0, created_at: '2026-12-01T11:00:00Z' },
      { session_id: 'none', turn_index: 0, agent_id: 'x', created_at: '2026-12-01T11:01:00Z' },
      { session_id: ' ', credits: 3, created_at: '2026-12-01T12:00:00Z' },
    ],
  });
  const l = await a.listSessions(db);
  assert.deepEqual(l.recent.map((s) => [s.id, s.credits]), [['none', null], ['free', 0]]);
  const drill = await a.getSessionDrill(db, 'none');
  assert.equal(drill.session.credits, null);
  assert.equal(drill.turns[0].credits, null);
  assert.deepEqual(drill.byAgentType.map((r) => [r.credits, r.avgCredits, r.maxCredits]), [[null, null, null]]);
  const cfg = { usdPerCredit: 0.01 };
  assert.match(sv.sessionHtml({ cfg, drill }, 'N'), /Cost<\/div><div class="v">—<\/div><div class="s">no cost recorded/);
  assert.match(sv.sessionHtml({ cfg, drill: await a.getSessionDrill(db, 'free') }, 'N'), /Cost<\/div><div class="v">\$0\.00</);
  assert.match(sv.sessionPickItems(l, cfg, -1)[1].description || '', /^— · 2 calls/);
});
