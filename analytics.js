// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Deeper cost analysis: sub-agent runs, tools, a per-session drill-down and cache rebuilds after
 * idle gaps. No dependency on the `vscode` module.
 *
 * Two sources:
 * - The Copilot CLI session store (plus the history database), through runQuery and its temp views
 *   ev / ses / trn. Every amount there is Copilot's own total_nano_aiu: exact.
 * - A session's session-state/<id>/events.jsonl, when Copilot CLI kept one. Only it records agent
 *   names, tool executions and the size of the tool definitions sent with every call. The store
 *   has none of these, so the tool figures exist only for sessions with an events.jsonl, and the
 *   tool costs below are estimates (see analyzeEvents).
 *
 * Every SQL value that does not come from this file is passed as a hex literal (sqlText), never as
 * a quoted string, and session ids are checked before they reach SQL or a file path.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { runQuery, sessionId: cleanSession } = require('./usage');

const NANO = 1e9;
/** Minutes without a call after which a cache write counts as a rebuild; Copilot's shortest cache TTL is 5 minutes. */
const DEFAULT_IDLE_MINUTES = 5;
/** events.jsonl files above this size are not parsed. */
const MAX_EVENTS_BYTES = 1024 * 1024 * 1024;
/** Points kept in the context-growth series. */
const MAX_SERIES_POINTS = 240;

/** @param {string} id */
function isSessionId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes('..');
}

/**
 * A SQL text literal that cannot break out of its position: hex-encoded, NUL bytes dropped.
 * @param {string} s
 */
function sqlText(s) {
  const hex = Buffer.from(String(s).replace(/\u0000/g, ''), 'utf8').toString('hex');
  return hex ? `CAST(X'${hex}' AS TEXT)` : "''";
}

/**
 * Normalises a UTC lower bound ("2026-12-01T00:00:00" or a full ISO string) or throws.
 * @param {string|undefined} since
 */
function sinceLiteral(since) {
  if (!since) return "''";
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z?)?$/.test(since)) throw new Error(`Invalid lower bound: ${since}`);
  return sqlText(since);
}

/** @param {unknown} v */
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
/** Like n, but null for a figure no call recorded. @param {unknown} v */
const known = (v) => (v === null || v === undefined ? null : n(v));

/**
 * @typedef {Object} Scope
 * @property {string} [historyPath] The extension's history database ('' or omitted: the store only).
 * @property {string} [since] UTC lower bound on created_at.
 * @property {string} [sessionId] Only this session.
 */

/** @param {Scope} scope @param {string} [alias] */
function where(scope, alias = 'e') {
  const parts = [`${alias}.created_at >= ${sinceLiteral(scope.since)}`];
  if (scope.sessionId !== undefined) {
    if (!isSessionId(scope.sessionId)) throw new Error('Invalid session id');
    parts.push(`${alias}.session_id = ${sqlText(scope.sessionId)}`);
  }
  return parts.join(' AND ');
}

/** @param {string} dbPath @param {string} sql @param {Scope} scope */
const q = (dbPath, sql, scope) => runQuery(dbPath, sql, scope.historyPath || '');

// ---------------------------------------------------------------------------------------------
// 6.1 Sub-agent runs
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} SubagentRun One sub-agent: every call with the same session_id and agent_id.
 * @property {string} sessionId
 * @property {string} agentId
 * @property {string|null} parentToolCallId The tool call that started it, when the store records it.
 * @property {string|null} name Agent name from events.jsonl (subagent.started), when known.
 * @property {string|null} displayName
 * @property {string|null} agentType
 * @property {string} models Distinct models, comma-separated.
 * @property {number|null} turnIndex The prompt (turn) during which the run started.
 * @property {number} calls
 * @property {number|null} credits null when no call has a recorded price; the token figures likewise.
 * @property {number|null} inputTokens
 * @property {number|null} outputTokens
 * @property {number|null} cacheReadTokens
 * @property {number|null} cacheWriteTokens
 * @property {number|null} maxContext
 * @property {string} firstAt
 * @property {string} lastAt
 */

/**
 * Cost per sub-agent run, most expensive first. Agent names are added from events.jsonl when
 * `copilotDir` is given and the session kept one; the store only has the agent_id (a UUID).
 * @param {string} dbPath
 * @param {Scope & { limit?: number, copilotDir?: string }} [scope]
 * @returns {Promise<SubagentRun[]>}
 */
async function getSubagentRuns(dbPath, scope = {}) {
  const limit = Math.min(100000, Math.max(1, Math.floor(n(scope.limit) || 100000)));
  const rows = await q(dbPath, `SELECT e.session_id AS sessionId, e.agent_id AS agentId,
      group_concat(DISTINCT e.model) AS models, MIN(e.turn_index) AS turnIndex, COUNT(*) AS calls,
      SUM(e.total_nano_aiu) / ${NANO}.0 AS credits,
      SUM(e.input_tokens) AS inputTokens, SUM(e.output_tokens) AS outputTokens,
      SUM(e.cache_read_tokens) AS cacheReadTokens, SUM(e.cache_write_tokens) AS cacheWriteTokens,
      MAX(e.input_tokens) AS maxContext, MIN(e.created_at) AS firstAt, MAX(e.created_at) AS lastAt
    FROM ev e WHERE e.agent_id IS NOT NULL AND e.agent_id <> '' AND ${where(scope)}
    GROUP BY e.session_id, e.agent_id ORDER BY credits DESC, firstAt LIMIT ${limit}`, scope);

  // parent_tool_call_id is not in the ev view (the history database has no such column) and is
  // empty in the stores seen so far; read it from the store alone, and do without it on a store
  // that predates the column.
  /** @type {Map<string, string>} */
  const parents = new Map();
  try {
    const p = await runQuery(dbPath, `SELECT e.session_id AS s, e.agent_id AS a, MAX(e.parent_tool_call_id) AS p
      FROM main.assistant_usage_events e WHERE e.parent_tool_call_id IS NOT NULL AND e.parent_tool_call_id <> ''
        AND e.agent_id IS NOT NULL AND ${where(scope)} GROUP BY 1, 2`);
    for (const r of p) parents.set(`${r.s}\u0000${r.a}`, String(r.p));
  } catch {
    // No such column.
  }

  const names = scope.copilotDir ? await loadAgentNames(scope.copilotDir, [...new Set(rows.map((r) => String(r.sessionId)))]) : new Map();
  return rows.map((r) => {
    const info = names.get(String(r.agentId));
    const parent = parents.get(`${r.sessionId}\u0000${r.agentId}`) || null;
    return {
      sessionId: String(r.sessionId),
      agentId: String(r.agentId),
      parentToolCallId: parent || (info && info.toolCallId) || null,
      name: info ? info.name : null,
      displayName: info ? info.displayName : null,
      agentType: info ? info.agentType : null,
      models: String(r.models || ''),
      turnIndex: r.turnIndex === null || r.turnIndex === undefined ? null : n(r.turnIndex),
      calls: n(r.calls),
      credits: known(r.credits),
      inputTokens: known(r.inputTokens),
      outputTokens: known(r.outputTokens),
      cacheReadTokens: known(r.cacheReadTokens),
      cacheWriteTokens: known(r.cacheWriteTokens),
      maxContext: known(r.maxContext),
      firstAt: String(r.firstAt || ''),
      lastAt: String(r.lastAt || ''),
    };
  });
}

/**
 * @typedef {Object} AgentTypeRow
 * @property {string} name Agent name, or "(name not recorded)" for runs without an events.jsonl entry.
 * @property {number} runs
 * @property {number} calls
 * @property {number|null} credits null when no run has a recorded price; avgCredits and maxCredits likewise.
 * @property {number|null} avgCredits Per run with a price.
 * @property {number|null} maxCredits Most expensive single run.
 */

/**
 * Groups sub-agent runs by agent name (6.1, cost by sub-agent type).
 * @param {SubagentRun[]} runs
 * @returns {AgentTypeRow[]}
 */
function costByAgentType(runs) {
  /** @type {Map<string, AgentTypeRow & { priced: number }>} */
  const by = new Map();
  for (const r of runs) {
    const name = r.name || '(name not recorded)';
    const row = by.get(name) || { name, runs: 0, calls: 0, credits: null, avgCredits: null, maxCredits: null, priced: 0 };
    row.runs += 1;
    row.calls += r.calls;
    if (r.credits !== null) {
      row.priced += 1;
      row.credits = n(row.credits) + r.credits;
      row.maxCredits = Math.max(n(row.maxCredits), r.credits);
    }
    by.set(name, row);
  }
  return [...by.values()].map(({ priced, ...r }) => ({ ...r, avgCredits: r.credits === null ? null : r.credits / priced })).sort((a, b) => n(b.credits) - n(a.credits));
}

/**
 * Main agent against sub-agents in a scope: calls, credits and the number of runs.
 * @param {string} dbPath
 * @param {Scope} [scope]
 */
async function getAgentSplit(dbPath, scope = {}) {
  const rows = await q(dbPath, `SELECT
      CASE WHEN e.agent_id IS NOT NULL AND e.agent_id <> '' THEN 'sub-agent' WHEN e.initiator = 'compaction' THEN 'compaction' ELSE 'main' END AS who,
      COUNT(*) AS calls, SUM(e.total_nano_aiu) / ${NANO}.0 AS credits,
      COUNT(DISTINCT CASE WHEN e.agent_id <> '' THEN e.session_id || ' ' || e.agent_id END) AS runs
    FROM ev e WHERE ${where(scope)} GROUP BY who ORDER BY credits DESC`, scope);
  return rows.map((r) => ({ who: String(r.who), calls: n(r.calls), credits: known(r.credits), runs: n(r.runs) }));
}

// ---------------------------------------------------------------------------------------------
// 6.4 Cache rebuilds after idle gaps
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} CacheRebuild
 * @property {string} sessionId
 * @property {string|null} agentId null for the main agent.
 * @property {number|null} turnIndex
 * @property {string} at created_at of the call (the end of the call).
 * @property {number} gapMinutes Idle time before the call: its start minus the end of the previous call of the same agent.
 * @property {number} cacheWriteTokens
 * @property {number} cacheReadTokens
 * @property {number|null} credits Full cost of the call; null without a recorded price.
 * @property {number} writeCredits What the cache write of this call cost.
 * @property {number} excessCredits writeCredits minus the same tokens at the cache-read price.
 */

/**
 * @typedef {Object} CacheAnalysis
 * @property {number} idleMinutes
 * @property {number} calls Calls in scope (compactions excluded).
 * @property {number} rebuilds Calls after an idle gap longer than idleMinutes that wrote to the cache.
 * @property {number} rebuildTokens
 * @property {number} rebuildCredits Cache-write cost of those calls.
 * @property {number} excessCredits What those writes cost above cache reads of the same tokens.
 * @property {number} coldStarts First call of a session or sub-agent that wrote to the cache.
 * @property {number} coldStartCredits
 * @property {number} totalWriteCredits Cache-write cost of every call in scope.
 * @property {Array<{ bucket: string, rebuilds: number, excessCredits: number }>} byGap
 * @property {CacheRebuild[]} top Most expensive rebuilds first.
 */

/**
 * Cost of rebuilding the prompt cache after idle gaps (6.4).
 *
 * Calls are ordered per agent (session_id, agent_id) by created_at, which Copilot writes when a
 * call completes; the idle gap is the call's start (created_at - duration_ms) minus the previous
 * call's end. A call after a gap longer than `idleMinutes` that writes to the cache is a rebuild.
 * Its cache-write cost is priced from that call's own token_details_json. "Excess" assumes a warm
 * cache would have served the same tokens as cache reads; the few tokens a warm call would have
 * written anyway are included, so excess is a slight overestimate.
 * The first call of each agent is a cold start, reported apart: no idle gap caused it.
 * Calls before `since` are seen, so the first call in a period still has its predecessor.
 * @param {string} dbPath
 * @param {Scope & { idleMinutes?: number, limit?: number }} [scope]
 * @returns {Promise<CacheAnalysis>}
 */
async function getCacheRebuilds(dbPath, scope = {}) {
  const idleMinutes = Math.max(0, n(scope.idleMinutes ?? DEFAULT_IDLE_MINUTES));
  const limit = Math.min(1000, Math.max(1, Math.floor(n(scope.limit) || 50)));
  const sessionOnly = scope.sessionId !== undefined ? ` AND ${where({ sessionId: scope.sessionId })}` : '';
  const price = (/** @type {string} */ type) => `(SELECT json_extract(j.value, '$.costPerBatch') * 1.0 / json_extract(j.value, '$.batchSize')
      FROM json_each(CASE WHEN json_valid(h.token_details_json) THEN h.token_details_json ELSE '[]' END) j
      WHERE json_extract(j.value, '$.tokenType') = '${type}' LIMIT 1)`;
  const IDLE = idleMinutes * 60000;
  const cte = `WITH f AS (
      SELECT e.session_id, NULLIF(e.agent_id, '') AS agent_id, e.turn_index, e.created_at, e.duration_ms,
             COALESCE(e.cache_read_tokens, 0) AS cr, COALESCE(e.cache_write_tokens, 0) AS cw, e.total_nano_aiu, e.token_details_json
      FROM ev e WHERE e.initiator IS NOT 'compaction'${sessionOnly}),
    g AS (SELECT f.*, LAG(f.created_at) OVER (PARTITION BY f.session_id, COALESCE(f.agent_id, '') ORDER BY f.created_at) AS prev_at FROM f),
    h AS (SELECT g.*, CASE WHEN g.prev_at IS NULL THEN NULL
            ELSE ROUND((julianday(g.created_at) - julianday(g.prev_at)) * 86400000.0) - COALESCE(g.duration_ms, 0) END AS gap_ms
          FROM g WHERE g.created_at >= ${sinceLiteral(scope.since)})`;
  const [totals, rows] = await Promise.all([
    q(dbPath, `${cte} SELECT COUNT(*) AS calls, COALESCE(SUM(CASE WHEN h.cw > 0 THEN h.cw * ${price('cache_write')} END), 0) AS writeNano FROM h`, scope),
    // Only the calls that can be a rebuild or a cold start: a few per cent of all calls.
    q(dbPath, `${cte} SELECT h.session_id AS sessionId, h.agent_id AS agentId, h.turn_index AS turnIndex, h.created_at AS at,
        h.gap_ms AS gapMs, h.cr AS cacheReadTokens, h.cw AS cacheWriteTokens, h.total_nano_aiu AS nano,
        CASE WHEN h.gap_ms IS NULL THEN 'cold' ELSE 'rebuild' END AS kind,
        ${price('cache_write')} AS wPrice, ${price('cache_read')} AS rPrice
      FROM h WHERE h.cw > 0 AND (h.gap_ms IS NULL OR h.gap_ms > ${IDLE})`, scope),
  ]);

  /** @type {CacheAnalysis} */
  const out = {
    idleMinutes, calls: n(totals[0] && totals[0].calls), rebuilds: 0, rebuildTokens: 0, rebuildCredits: 0, excessCredits: 0,
    coldStarts: 0, coldStartCredits: 0, totalWriteCredits: n(totals[0] && totals[0].writeNano) / NANO, byGap: [], top: [],
  };
  const buckets = [
    { bucket: `${idleMinutes}–30 min`, max: 30, rebuilds: 0, excessCredits: 0 },
    { bucket: '30 min – 2 h', max: 120, rebuilds: 0, excessCredits: 0 },
    { bucket: '> 2 h', max: Infinity, rebuilds: 0, excessCredits: 0 },
  ];
  /** @type {CacheRebuild[]} */
  const all = [];
  for (const r of rows) {
    const cw = n(r.cacheWriteTokens);
    if (r.kind === 'cold') {
      out.coldStarts += 1;
      out.coldStartCredits += (cw * n(r.wPrice)) / NANO;
    } else if (r.kind === 'rebuild') {
      const writeCredits = (cw * n(r.wPrice)) / NANO;
      const excessCredits = Math.max(0, (cw * (n(r.wPrice) - n(r.rPrice))) / NANO);
      const gapMinutes = n(r.gapMs) / 60000;
      out.rebuilds += 1;
      out.rebuildTokens += cw;
      out.rebuildCredits += writeCredits;
      out.excessCredits += excessCredits;
      const b = buckets.find((x) => gapMinutes <= x.max) || buckets[buckets.length - 1];
      b.rebuilds += 1;
      b.excessCredits += excessCredits;
      all.push({
        sessionId: String(r.sessionId), agentId: r.agentId ? String(r.agentId) : null,
        turnIndex: r.turnIndex === null || r.turnIndex === undefined ? null : n(r.turnIndex),
        at: String(r.at), gapMinutes, cacheWriteTokens: cw, cacheReadTokens: n(r.cacheReadTokens),
        credits: r.nano == null ? null : n(r.nano) / NANO, writeCredits, excessCredits,
      });
    }
  }
  out.byGap = buckets.map(({ bucket, rebuilds, excessCredits }) => ({ bucket, rebuilds, excessCredits }));
  out.top = all.sort((a, b) => b.excessCredits - a.excessCredits).slice(0, limit);
  return out;
}

// ---------------------------------------------------------------------------------------------
// 6.3 Session drill-down
// ---------------------------------------------------------------------------------------------

/**
 * Recent and most expensive sessions, for a picker.
 * @param {string} dbPath
 * @param {{ historyPath?: string, limit?: number }} [opts]
 */
async function listSessions(dbPath, opts = {}) {
  const limit = Math.min(200, Math.max(1, Math.floor(n(opts.limit) || 15)));
  const base = `WITH s AS (SELECT e.session_id AS id, COUNT(*) AS calls, SUM(e.total_nano_aiu) / ${NANO}.0 AS credits,
      MIN(e.created_at) AS firstAt, MAX(e.created_at) AS lastAt FROM ev e WHERE ${cleanSession('e.session_id')} IS NOT NULL GROUP BY e.session_id)
    SELECT s.*, (SELECT x.summary FROM ses x WHERE x.id = s.id LIMIT 1) AS summary,
      (SELECT x.cwd FROM ses x WHERE x.id = s.id LIMIT 1) AS cwd FROM s`;
  const scope = { historyPath: opts.historyPath };
  const [recent, top] = await Promise.all([
    q(dbPath, `${base} ORDER BY s.lastAt DESC LIMIT ${limit}`, scope),
    q(dbPath, `${base} ORDER BY s.credits DESC LIMIT ${limit}`, scope),
  ]);
  /** @param {Record<string, any>} r */
  const map = (r) => ({ id: String(r.id), calls: n(r.calls), credits: known(r.credits), firstAt: String(r.firstAt || ''), lastAt: String(r.lastAt || ''), summary: r.summary == null ? null : String(r.summary), cwd: r.cwd == null ? null : String(r.cwd) });
  return { recent: recent.map(map), top: top.map(map) };
}

/**
 * @typedef {Object} TurnRow
 * @property {number|null} turn turn_index; null for calls the store did not file under a turn.
 * @property {string|null} prompt First 300 characters of the user prompt, when recorded.
 * @property {string} startedAt First model call of the turn (or the prompt's timestamp without calls).
 * @property {string} endedAt Last model call of the turn.
 * @property {number} calls
 * @property {number|null} credits null when no call has a recorded price.
 * @property {number} subCalls Calls made by sub-agents.
 * @property {number|null} subCredits
 * @property {number} subagents Distinct sub-agent runs.
 * @property {number} compactions
 * @property {number|null} maxContext Largest main-agent input of the turn.
 * @property {number|null} cacheWriteTokens
 */

/**
 * @typedef {Object} CompactionRow
 * @property {string} at
 * @property {number|null} turn
 * @property {number|null} credits What the compaction call cost.
 * @property {number|null} inputTokens Input of the compaction call.
 * @property {number|null} before Main-agent context of the last call before it.
 * @property {number|null} after Main-agent context of the first call after it.
 * @property {string|null} title Title of the matching checkpoint in the store.
 */

/**
 * @typedef {Object} SessionDrill
 * @property {Record<string, any>} session id, summary, cwd, repository, branch and the totals.
 * @property {TurnRow[]} turns In order.
 * @property {Array<{ at: string, inputTokens: number, turn: number|null }>} context Main-agent input tokens per call (downsampled to the per-bucket maximum).
 * @property {number} contextPoints Main-agent calls before downsampling.
 * @property {CompactionRow[]} compactions
 * @property {SubagentRun[]} subagents
 * @property {AgentTypeRow[]} byAgentType
 * @property {CacheAnalysis} cache
 * @property {EventAnalysis|null} events Tool figures from events.jsonl; null without one.
 */

/**
 * Everything the session view shows (6.3).
 * @param {string} dbPath
 * @param {string} sessionId
 * @param {{ historyPath?: string, copilotDir?: string, idleMinutes?: number }} [opts]
 * @returns {Promise<SessionDrill>}
 */
async function getSessionDrill(dbPath, sessionId, opts = {}) {
  if (!isSessionId(sessionId)) throw new Error('Invalid session id');
  const scope = { historyPath: opts.historyPath, sessionId };
  const S = sqlText(sessionId);
  const MAIN = `(e.agent_id IS NULL OR e.agent_id = '') AND e.initiator IS NOT 'compaction'`;
  const [head, turns, prompts, series, compactions, subagents, cache, checkpoints] = await Promise.all([
    q(dbPath, `SELECT COUNT(*) AS calls, SUM(e.total_nano_aiu) / ${NANO}.0 AS credits, COUNT(e.total_nano_aiu) AS pricedCalls,
        MIN(e.created_at) AS firstAt, MAX(e.created_at) AS lastAt,
        COALESCE(SUM(CASE WHEN e.agent_id <> '' THEN 1 END), 0) AS subCalls,
        SUM(CASE WHEN e.agent_id <> '' THEN e.total_nano_aiu END) / ${NANO}.0 AS subCredits,
        COALESCE(SUM(e.initiator = 'compaction'), 0) AS compactions,
        MAX(CASE WHEN ${MAIN} THEN e.input_tokens END) AS maxContext,
        SUM(e.input_tokens) AS inputTokens, SUM(e.cache_read_tokens) AS cacheReadTokens,
        SUM(e.cache_write_tokens) AS cacheWriteTokens, SUM(e.output_tokens) AS outputTokens,
        (SELECT x.summary FROM ses x WHERE x.id = ${S} LIMIT 1) AS summary,
        (SELECT x.cwd FROM ses x WHERE x.id = ${S} LIMIT 1) AS cwd,
        (SELECT x.repository FROM ses x WHERE x.id = ${S} LIMIT 1) AS repository,
        (SELECT x.branch FROM ses x WHERE x.id = ${S} LIMIT 1) AS branch
      FROM ev e WHERE e.session_id = ${S}`, scope),
    q(dbPath, `SELECT e.turn_index AS turn, MIN(e.created_at) AS startedAt, MAX(e.created_at) AS endedAt, COUNT(*) AS calls,
        SUM(e.total_nano_aiu) / ${NANO}.0 AS credits,
        COALESCE(SUM(CASE WHEN e.agent_id <> '' THEN 1 END), 0) AS subCalls,
        SUM(CASE WHEN e.agent_id <> '' THEN e.total_nano_aiu END) / ${NANO}.0 AS subCredits,
        COUNT(DISTINCT NULLIF(e.agent_id, '')) AS subagents,
        COALESCE(SUM(e.initiator = 'compaction'), 0) AS compactions,
        MAX(CASE WHEN ${MAIN} THEN e.input_tokens END) AS maxContext,
        SUM(e.cache_write_tokens) AS cacheWriteTokens
      FROM ev e WHERE e.session_id = ${S} GROUP BY e.turn_index ORDER BY e.turn_index IS NULL, e.turn_index`, scope),
    q(dbPath, `SELECT t.turn_index AS turn, substr(t.user_message, 1, 300) AS prompt, t.timestamp AS at
      FROM trn t WHERE t.session_id = ${S} ORDER BY t.turn_index`, scope),
    q(dbPath, `SELECT e.created_at AS at, e.input_tokens AS inputTokens, e.turn_index AS turn
      FROM ev e WHERE e.session_id = ${S} AND ${MAIN} AND e.input_tokens IS NOT NULL ORDER BY e.created_at`, scope),
    q(dbPath, `SELECT c.created_at AS at, c.turn_index AS turn, c.total_nano_aiu / ${NANO}.0 AS credits, c.input_tokens AS inputTokens,
        (SELECT e.input_tokens FROM ev e WHERE e.session_id = ${S} AND ${MAIN} AND e.created_at < c.created_at ORDER BY e.created_at DESC LIMIT 1) AS before,
        (SELECT e.input_tokens FROM ev e WHERE e.session_id = ${S} AND ${MAIN} AND e.created_at > c.created_at ORDER BY e.created_at LIMIT 1) AS after
      FROM ev c WHERE c.session_id = ${S} AND c.initiator = 'compaction' ORDER BY c.created_at`, scope),
    getSubagentRuns(dbPath, { ...scope, copilotDir: opts.copilotDir }),
    getCacheRebuilds(dbPath, { ...scope, idleMinutes: opts.idleMinutes, limit: 200 }),
    // Compaction checkpoints are in the store only, and an older store may not have the table.
    runQuery(dbPath, `SELECT checkpoint_number AS n, title, created_at AS at FROM checkpoints WHERE session_id = ${S} ORDER BY checkpoint_number`).catch(() => []),
  ]);

  const h = head[0] || {};
  /** @type {Map<number, { prompt: string|null, at: string }>} */
  const promptBy = new Map(prompts.map((p) => [n(p.turn), { prompt: p.prompt == null ? null : String(p.prompt), at: String(p.at || '') }]));
  /** @type {TurnRow[]} */
  const turnRows = turns.map((t) => {
    const turn = t.turn === null || t.turn === undefined ? null : n(t.turn);
    const p = turn === null ? undefined : promptBy.get(turn);
    return {
      turn, prompt: p ? p.prompt : null, startedAt: String(t.startedAt || ''), endedAt: String(t.endedAt || ''),
      calls: n(t.calls), credits: known(t.credits), subCalls: n(t.subCalls), subCredits: t.subCalls ? known(t.subCredits) : 0, subagents: n(t.subagents),
      compactions: n(t.compactions), maxContext: known(t.maxContext), cacheWriteTokens: known(t.cacheWriteTokens),
    };
  });
  // Prompts that made no model call still belong on the timeline.
  const seen = new Set(turnRows.map((t) => t.turn));
  for (const [turn, p] of promptBy) {
    if (!seen.has(turn) && p.prompt) {
      turnRows.push({ turn, prompt: p.prompt, startedAt: p.at, endedAt: p.at, calls: 0, credits: 0, subCalls: 0, subCredits: 0, subagents: 0, compactions: 0, maxContext: null, cacheWriteTokens: 0 });
    }
  }
  turnRows.sort((a, b) => (a.turn === null ? 1 : b.turn === null ? -1 : a.turn - b.turn));

  // Copilot writes checkpoint N within a second of the Nth compaction; the time check keeps a
  // missing checkpoint from shifting every later title.
  const titles = new Map(checkpoints.map((c) => [n(c.n), { title: c.title == null ? null : String(c.title), at: Date.parse(String(c.at || '').replace(' ', 'T')) }]));
  /** @param {number} i @param {string} at */
  const titleFor = (i, at) => {
    const c = titles.get(i + 1);
    return c && Math.abs(c.at - Date.parse(at)) <= 10 * 60000 ? c.title : null;
  };
  const events = opts.copilotDir ? await analyzeSessionEvents(eventsPath(opts.copilotDir, sessionId)) : null;
  const subRuns = subagents;
  if (events) {
    // Names for history sessions or anything loadAgentNames did not see.
    for (const r of subRuns) {
      const a = events.agents.get(r.agentId);
      if (a && !r.name) Object.assign(r, { name: a.name, displayName: a.displayName, agentType: a.agentType, parentToolCallId: r.parentToolCallId || a.toolCallId });
    }
  }
  return {
    session: {
      id: sessionId, summary: h.summary ?? null, cwd: h.cwd ?? null, repository: h.repository ?? null, branch: h.branch ?? null,
      calls: n(h.calls), pricedCalls: n(h.pricedCalls), credits: known(h.credits), firstAt: String(h.firstAt || ''), lastAt: String(h.lastAt || ''),
      subCalls: n(h.subCalls), subCredits: h.subCalls ? known(h.subCredits) : 0, compactions: n(h.compactions), maxContext: known(h.maxContext),
      inputTokens: known(h.inputTokens), cacheReadTokens: known(h.cacheReadTokens), cacheWriteTokens: known(h.cacheWriteTokens), outputTokens: known(h.outputTokens),
      prompts: prompts.filter((p) => p.prompt).length,
    },
    turns: turnRows,
    context: downsample(series.map((r) => ({ at: String(r.at), inputTokens: n(r.inputTokens), turn: r.turn === null || r.turn === undefined ? null : n(r.turn) })), MAX_SERIES_POINTS),
    contextPoints: series.length,
    compactions: compactions.map((c, i) => ({
      at: String(c.at), turn: c.turn == null ? null : n(c.turn), credits: known(c.credits), inputTokens: known(c.inputTokens),
      before: c.before == null ? null : n(c.before), after: c.after == null ? null : n(c.after),
      title: titleFor(i, String(c.at)),
    })),
    subagents: subRuns,
    byAgentType: costByAgentType(subRuns),
    cache,
    events,
  };
}

/**
 * At most `max` points: each bucket keeps its largest value, so peaks before a compaction survive.
 * @template {{ inputTokens: number }} T
 * @param {T[]} points
 * @param {number} max
 * @returns {T[]}
 */
function downsample(points, max) {
  if (points.length <= max) return points;
  const out = [];
  const size = points.length / max;
  for (let i = 0; i < max; i++) {
    const slice = points.slice(Math.floor(i * size), Math.floor((i + 1) * size));
    if (!slice.length) continue;
    out.push(slice.reduce((a, b) => (b.inputTokens > a.inputTokens ? b : a)));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// events.jsonl: agent names (6.1), tools and tool definitions (6.2)
// ---------------------------------------------------------------------------------------------

/** @param {string} copilotDir @param {string} sessionId */
function eventsPath(copilotDir, sessionId) {
  if (!isSessionId(sessionId)) throw new Error('Invalid session id');
  return path.join(copilotDir, 'session-state', sessionId, 'events.jsonl');
}

/**
 * Reads the lines of an events.jsonl whose type is in `types`, in order. Lines are filtered by
 * substring before they are parsed: tool results make most lines large.
 * @param {string} file
 * @param {string[]} types
 * @returns {Promise<any[]>}
 */
async function readEvents(file, types) {
  const marks = types.map((t) => `"${t}"`);
  const wanted = new Set(types);
  const out = [];
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!marks.some((m) => line.includes(m))) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object' && wanted.has(ev.type)) out.push(ev);
    } catch {
      // A partly written last line.
    }
  }
  return out;
}

/** @typedef {{ name: string|null, displayName: string|null, agentType: string|null, model: string|null, toolCallId: string|null, totalToolCalls: number|null, durationMs: number|null }} AgentInfo */

/** @type {Map<string, { key: string, agents: Map<string, AgentInfo> }>} */
const nameCache = new Map();

/** @param {string} file */
function fileKey(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= MAX_EVENTS_BYTES ? `${st.size}:${st.mtimeMs}` : null;
  } catch {
    return null;
  }
}

/** @param {any[]} events */
function agentsFrom(events) {
  /** @type {Map<string, AgentInfo>} */
  const agents = new Map();
  /** @param {unknown} v */
  const s = (v) => (typeof v === 'string' && v ? v : null);
  for (const ev of events) {
    const id = s(ev.agentId);
    const d = ev.data || {};
    if (!id) continue;
    const a = agents.get(id) || { name: null, displayName: null, agentType: null, model: null, toolCallId: null, totalToolCalls: null, durationMs: null };
    a.name = s(d.agentName) || a.name;
    a.displayName = s(d.agentDisplayName) || a.displayName;
    a.agentType = s(d.agentType) || a.agentType;
    a.model = s(d.model) || a.model;
    a.toolCallId = s(d.toolCallId) || a.toolCallId;
    if (ev.type === 'subagent.completed') {
      a.totalToolCalls = Number.isFinite(d.totalToolCalls) ? d.totalToolCalls : null;
      a.durationMs = Number.isFinite(d.durationMs) ? d.durationMs : null;
    }
    agents.set(id, a);
  }
  return agents;
}

/**
 * Agent names by agent_id, from the subagent.* events of the given sessions' events.jsonl.
 * Files are re-read only when their size or modification time changes.
 * @param {string} copilotDir
 * @param {string[]} sessionIds
 * @returns {Promise<Map<string, AgentInfo>>}
 */
async function loadAgentNames(copilotDir, sessionIds) {
  /** @type {Map<string, AgentInfo>} */
  const all = new Map();
  for (const sid of sessionIds) {
    if (!isSessionId(sid)) continue;
    const file = eventsPath(copilotDir, sid);
    const key = fileKey(file);
    if (!key) continue;
    let hit = nameCache.get(file);
    if (!hit || hit.key !== key) {
      try {
        hit = { key, agents: agentsFrom(await readEvents(file, ['subagent.started', 'subagent.completed'])) };
        nameCache.set(file, hit);
      } catch {
        continue;
      }
    }
    for (const [id, a] of hit.agents) all.set(id, a);
  }
  return all;
}

/**
 * @typedef {Object} ToolRow
 * @property {string} tool
 * @property {number} executions
 * @property {number} failures
 * @property {number} durationMs Summed wall-clock time from start to completion.
 * @property {number} resultTokens Summed result_token_count (tokens the result added to the context).
 * @property {number} estCredits Estimated cost of carrying those tokens in the context (see analyzeEvents).
 */

/**
 * @typedef {Object} EventAnalysis
 * @property {Map<string, AgentInfo>} agents
 * @property {ToolRow[]} tools Most expensive first.
 * @property {{ calls: number, callsWithData: number, avgTokens: number, maxTokens: number, maxTools: number, estCredits: number, credits: number }} toolDefinitions
 * @property {number} usageCredits Cost of the usage records in the file (compactions excluded: Copilot records them elsewhere).
 */

/**
 * Tool figures from one events.jsonl (6.2). All of them are estimates built on stated assumptions:
 *
 * Tool definitions. Each usage record states toolTokenCount, the tokens of the tool definitions
 * sent with that call. They sit at the start of the prompt, so they are priced as cache reads when
 * the call read at least that many tokens from the cache, else as cache writes when it wrote that
 * many, else as uncached input, at that call's own prices (token details). This is the fixed
 * overhead of every call, larger with many MCP tools.
 *
 * Tool results. A result adds result_token_count tokens to the context of the agent that ran the
 * tool. The next call of that agent writes them to the cache (cache-write price); every later
 * call of the agent carries them, priced at that call's average cached-input price (its cache
 * read and write cost over its cache read and write tokens, so a cold call costs more). The main
 * agent drops them at a compaction; a sub-agent at its end. Copilot may truncate or drop results
 * earlier, so this tends to overstate long-lived results; it ignores the output tokens the model
 * spent deciding to call the tool.
 * @param {string} file
 * @returns {Promise<EventAnalysis|null>} null when the file does not exist or is too large.
 */
async function analyzeSessionEvents(file) {
  if (!fileKey(file)) return null;
  let events;
  try {
    events = await readEvents(file, ['subagent.started', 'subagent.completed', 'tool.execution_start', 'tool.execution_complete', 'session.usage_record', 'session.compaction_complete']);
  } catch {
    return null;
  }
  return analyzeEvents(events);
}

/**
 * The pure part of analyzeSessionEvents, on parsed events in file order.
 * @param {any[]} events
 * @returns {EventAnalysis}
 */
function analyzeEvents(events) {
  const agents = agentsFrom(events.filter((e) => e.type === 'subagent.started' || e.type === 'subagent.completed'));
  /** @type {Map<string, { tool: string, start: number }>} */
  const started = new Map();
  /** @type {Map<string, ToolRow & { nano: number }>} */
  const tools = new Map();
  /** Per agent: tokens per tool not yet sent, and tokens per tool carried in the context. */
  /** @type {Map<string, { pending: Map<string, number>, carried: Map<string, number> }>} */
  const ctx = new Map();
  const defs = { calls: 0, callsWithData: 0, sumTokens: 0, maxTokens: 0, maxTools: 0, nano: 0, nanoCalls: 0 };
  let usageNano = 0;

  /** @param {string} agent */
  const ctxOf = (agent) => {
    let c = ctx.get(agent);
    if (!c) ctx.set(agent, (c = { pending: new Map(), carried: new Map() }));
    return c;
  };
  /** @param {string} name */
  const toolRow = (name) => {
    let t = tools.get(name);
    if (!t) tools.set(name, (t = { tool: name, executions: 0, failures: 0, durationMs: 0, resultTokens: 0, estCredits: 0, nano: 0 }));
    return t;
  };
  /** @param {unknown} v */
  const time = (v) => {
    const t = Date.parse(String(v));
    return Number.isFinite(t) ? t : NaN;
  };

  for (const ev of events) {
    const d = ev.data || {};
    const agent = typeof ev.agentId === 'string' && ev.agentId ? ev.agentId : 'main';
    if (ev.type === 'tool.execution_start') {
      if (typeof d.toolCallId === 'string') started.set(d.toolCallId, { tool: typeof d.toolName === 'string' && d.toolName ? d.toolName : '(unknown)', start: time(ev.timestamp) });
    } else if (ev.type === 'tool.execution_complete') {
      const s = typeof d.toolCallId === 'string' ? started.get(d.toolCallId) : undefined;
      const t = toolRow(s ? s.tool : '(unknown)');
      t.executions += 1;
      if (d.success === false) t.failures += 1;
      const end = time(ev.timestamp);
      if (s && Number.isFinite(s.start) && Number.isFinite(end) && end >= s.start) t.durationMs += end - s.start;
      const metrics = (d.toolTelemetry && d.toolTelemetry.metrics) || {};
      const tok = Number(metrics.result_token_count);
      if (Number.isFinite(tok) && tok > 0) {
        t.resultTokens += tok;
        const c = ctxOf(agent);
        c.pending.set(t.tool, (c.pending.get(t.tool) || 0) + tok);
      }
    } else if (ev.type === 'session.usage_record') {
      const u = (d.usage) || {};
      const cu = u.copilotUsage || {};
      const prices = pricesOf(cu.tokenDetails);
      const nano = n(cu.totalNanoAiu);
      usageNano += nano;
      defs.calls += 1;
      const cr = n(u.cacheReadTokens);
      const cw = n(u.cacheWriteTokens);
      const ttc = Number(u.toolTokenCount);
      if (Number.isFinite(ttc) && ttc > 0) {
        defs.callsWithData += 1;
        defs.sumTokens += ttc;
        defs.maxTokens = Math.max(defs.maxTokens, ttc);
        defs.maxTools = Math.max(defs.maxTools, n(u.availableToolCount));
        defs.nanoCalls += nano;
        const unit = cr >= ttc ? prices.cache_read : cw >= ttc ? prices.cache_write : prices.input;
        defs.nano += ttc * unit;
      }
      // Tool results in the context of this agent.
      const c = ctxOf(agent);
      const carriedRate = cr + cw > 0 ? (cr * prices.cache_read + cw * prices.cache_write) / (cr + cw) : prices.input;
      for (const [tool, tok] of c.carried) toolRow(tool).nano += tok * carriedRate;
      for (const [tool, tok] of c.pending) {
        toolRow(tool).nano += tok * (prices.cache_write || prices.input);
        c.carried.set(tool, (c.carried.get(tool) || 0) + tok);
      }
      c.pending.clear();
    } else if (ev.type === 'session.compaction_complete') {
      if (d.success !== false) ctx.delete(agent);
    } else if (ev.type === 'subagent.completed') {
      ctx.delete(agent);
    }
  }

  return {
    agents,
    tools: [...tools.values()]
      .map(({ nano, ...t }) => ({ ...t, estCredits: nano / NANO }))
      .sort((a, b) => b.estCredits - a.estCredits || b.executions - a.executions),
    toolDefinitions: {
      calls: defs.calls,
      callsWithData: defs.callsWithData,
      avgTokens: defs.callsWithData ? defs.sumTokens / defs.callsWithData : 0,
      maxTokens: defs.maxTokens,
      maxTools: defs.maxTools,
      estCredits: defs.nano / NANO,
      credits: defs.nanoCalls / NANO,
    },
    usageCredits: usageNano / NANO,
  };
}

/**
 * Nano-AIU per token for each token type in a call's token details.
 * @param {unknown} details
 */
function pricesOf(details) {
  const p = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  if (!Array.isArray(details)) return p;
  for (const t of details) {
    if (!t || typeof t !== 'object') continue;
    const type = /** @type {keyof typeof p} */ (t.tokenType);
    const batch = Number(t.batchSize);
    const cost = Number(t.costPerBatch);
    if (type in p && p[type] === 0 && batch > 0 && Number.isFinite(cost)) p[type] = cost / batch;
  }
  return p;
}

module.exports = {
  DEFAULT_IDLE_MINUTES,
  isSessionId,
  sqlText,
  getSubagentRuns,
  costByAgentType,
  getAgentSplit,
  getCacheRebuilds,
  listSessions,
  getSessionDrill,
  loadAgentNames,
  analyzeSessionEvents,
  analyzeEvents,
  eventsPath,
  downsample,
};
