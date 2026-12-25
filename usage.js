// @ts-check
'use strict';

/**
 * Data layer: reads per-call AI-credit usage that Copilot CLI records in its local
 * session store (~/.copilot/session-store.db). Kept free of the vscode API so it can be
 * exercised with plain node.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// total_nano_aiu is in billionths of an AI credit; this matches the per-token prices
// stored in token_details_json for each call.
const NANO_PER_CREDIT = 1e9;
// SQLite truncates division when both operands are integers.
const CR = `/ ${NANO_PER_CREDIT}.0`;
// SQLite trim() only removes spaces by default. Match JavaScript String.trim()
// when deciding whether a call has a session, without changing valid IDs.
const SQL_WHITESPACE = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';

// SQLite treats zone-less timestamps as UTC. JavaScript needs an explicit zone.
const UTC_FORMAT = "'%Y-%m-%dT%H:%M:%fZ'";
/** @param {string} column */
const timeRange = (column) => `strftime(${UTC_FORMAT}, MIN(julianday(${column}))) AS firstAt,
        strftime(${UTC_FORMAT}, MAX(julianday(${column}))) AS lastAt`;

/** @typedef {'today'|'week'|'month'|'30d'|'all'} Period */

/** @type {Record<Period, string>} */
const PERIOD_LABELS = { today: 'Today', week: 'Last 7 days', month: 'This month', '30d': 'Last 30 days', all: 'All time' };

// Convert local calendar boundaries to UTC before comparing instants in SQLite.
/** @type {Record<Period, string|null>} */
const PERIOD_MODIFIERS = {
  today: `'start of day'`,
  week: `'-6 days', 'start of day'`,
  month: `'start of month'`,
  '30d': `'-29 days', 'start of day'`,
  all: null,
};

/**
 * Start and end of the billing month that contains `now`, in local time.
 * @param {number} [startDay] Day of the month the billing cycle starts on (1-28).
 * @param {Date} [now]
 * @returns {{ start: Date, end: Date }}
 */
function billingCycle(startDay = 1, now = new Date()) {
  const day = Math.min(28, Math.max(1, Math.floor(Number(startDay) || 1)));
  const monthOffset = now.getDate() >= day ? 0 : -1;
  return {
    start: new Date(now.getFullYear(), now.getMonth() + monthOffset, day),
    end: new Date(now.getFullYear(), now.getMonth() + monthOffset + 1, day),
  };
}

/**
 * SQL expression for the start of a period.
 * @param {Period} period
 * @param {number} [cycleStartDay] Billing cycle start day; only affects "month".
 */
function sinceExpr(period, cycleStartDay = 1) {
  if (period === 'month' && cycleStartDay > 1) {
    return `'${billingCycle(cycleStartDay).start.toISOString().slice(0, 19)}'`;
  }
  const mods = PERIOD_MODIFIERS[period];
  return mods === null || mods === undefined ? `''` : `strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime', ${mods}, 'utc')`;
}

/** Normalize labels before grouping and filtering, never opaque identifiers.
 * @param {string} column A fixed SQL column reference.
 */
function usageLabel(column) {
  return `NULLIF(trim(${column}, ${SQL_WHITESPACE}), '')`;
}

const USAGE_COLUMNS = [
  'session_id', 'turn_index', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'reasoning_tokens', 'total_nano_aiu', 'request_multiplier', 'duration_ms', 'time_to_first_token_ms', 'initiator',
  'api_endpoint', 'reasoning_effort', 'finish_reason', 'content_filter_triggered', 'token_details_json', 'agent_id', 'created_at',
].map(column => ['model', 'initiator', 'reasoning_effort', 'finish_reason'].includes(column)
  ? `${usageLabel(column)} AS ${column}` : column).join(', ');

/**
 * sqlite3 -cmd arguments that define the unified temp views the queries use:
 * ev (model calls), ses (sessions), trn (user prompts), vsc (VS Code Chat requests).
 * Without a history database the views cover the Copilot store alone.
 * @param {string} dbPath
 * @param {string|undefined} historyPath
 * @returns {string[]}
 */
function viewArgs(dbPath, historyPath) {
  const h = !!historyPath && fs.existsSync(historyPath);
  const stmts = [];
  if (h) stmts.push(`ATTACH '${String(historyPath).replace(/'/g, "''")}' AS h`);
  // The shared history file can still belong to the previous CLI store until a rebuild.
  const sameStore = `EXISTS (SELECT 1 FROM h.meta WHERE key = 'cliStore' AND value = '${path.resolve(dbPath).replace(/'/g, "''")}')`;
  // The CLI can persist a previously imported session between history rebuilds.
  // Match buildHistory's usage ownership, but prefer live metadata independently.
  const archivedUsage = h ? `
    UNION ALL SELECT ${USAGE_COLUMNS}, rowid AS event_id FROM h.extra_usage
    WHERE ${sameStore} AND session_id NOT IN (
      SELECT session_id FROM main.assistant_usage_events WHERE session_id IS NOT NULL
    )` : '';
  const archivedSessions = h ? `
    UNION ALL SELECT id, cwd, repository, branch, summary FROM h.extra_sessions AS a
    WHERE ${sameStore} AND NOT EXISTS (SELECT 1 FROM main.sessions AS s WHERE s.id = a.id)` : '';
  const archivedTurns = h ? `
    UNION ALL SELECT session_id, turn_index, user_message, timestamp FROM h.extra_turns AS a
    WHERE ${sameStore} AND NOT EXISTS (
      SELECT 1 FROM main.turns AS t WHERE t.session_id = a.session_id AND t.turn_index = a.turn_index
    )` : '';
  stmts.push(`CREATE TEMP VIEW ev AS SELECT ${USAGE_COLUMNS}, id AS event_id FROM main.assistant_usage_events${archivedUsage}`);
  stmts.push(`CREATE TEMP VIEW ses AS SELECT id, cwd, repository, branch, summary FROM main.sessions${archivedSessions}`);
  stmts.push(`CREATE TEMP VIEW trn AS SELECT session_id, turn_index, user_message, timestamp FROM main.turns${archivedTurns}`);
  stmts.push(h
    ? 'CREATE TEMP VIEW vsc AS SELECT * FROM h.vscode_requests'
    : 'CREATE TEMP TABLE vsc (session_id TEXT, request_id TEXT, created_at TEXT, model TEXT, details TEXT, multiplier REAL, prompt_tokens INTEGER, output_tokens INTEGER, tool_rounds INTEGER, elapsed_ms INTEGER, agent TEXT, workspace TEXT, title TEXT)');
  return stmts.flatMap((s) => ['-cmd', s]);
}

/**
 * Runs one SQL statement against the database in read-only mode.
 * @param {string} dbPath Absolute path to session-store.db.
 * @param {string} sql A single SELECT statement.
 * @param {string} [historyPath] The extension's history database; when given, the views ev/ses/trn/vsc are available.
 * @returns {Promise<Array<Record<string, any>>>} Result rows.
 */
function runQuery(dbPath, sql, historyPath) {
  const args = ['-json', '-readonly', ...(historyPath !== undefined ? viewArgs(dbPath, historyPath) : []), dbPath, sql];
  return new Promise((resolve, reject) => {
    execFile('sqlite3', args, { maxBuffer: 32 * 1024 * 1024, timeout: 30000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message).trim()));
        return;
      }
      const text = stdout.trim();
      try {
        resolve(text ? JSON.parse(text) : []);
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

/**
 * @typedef {Object} LastSession
 * @property {string} id
 * @property {string} lastAt UTC ISO timestamp of the session's latest model call.
 * @property {string|null} summary
 * @property {string|null} cwd
 * @property {number|null} credits Null when no call has a recorded price.
 * @property {number} calls
 * @property {number} pricedCalls Calls with a recorded price, including zero.
 * @property {string|null} effort Reasoning effort of the latest call.
 * @property {string|null} model Model of the latest call.
 * @property {number|null} contextTokens Input tokens of the latest call (current context size).
 */

/**
 * @typedef {Object} Summary
 * @property {number} monthCredits
 * @property {number} weekCredits Last 7 local days, today included.
 * @property {number} dayCredits
 * @property {number} hourCredits Last 60 minutes (burn rate per hour).
 * @property {number} monthCalls
 * @property {number} dayCalls
 * @property {Record<string, 'unknown'|'partial'|'complete'>} [pricing] Coverage of the numeric spend totals.
 * @property {LastSession|null} lastSession
 */

/**
 * Totals for the status bar: day, last hour, week, month, plus the most recently active session.
 * @param {string} dbPath Absolute path to session-store.db.
 * @param {string} [historyPath] The extension's history database ('' when none).
 * @param {QueryOptions} [opts]
 * @returns {Promise<Summary>}
 */
async function getSummary(dbPath, historyPath = '', opts = {}) {
  const [totalsRows, lastRows] = await Promise.all([
    runQuery(
      dbPath,
      `WITH b AS (
        SELECT julianday(${sinceExpr('month', opts.cycleStartDay)}) AS m, julianday(${sinceExpr('week')}) AS w, julianday(${sinceExpr('today')}) AS d,
               julianday('now', '-1 hour') AS h
      )
      SELECT
        ${['month', 'week', 'day', 'hour'].map(period => {
          const within = `julianday(e.created_at) >= b.${period[0]}`;
          return `SUM(e.total_nano_aiu) FILTER (WHERE ${within}) ${CR} AS ${period}Credits,
                  COUNT(*) FILTER (WHERE e.total_nano_aiu IS NULL AND ${within}) AS ${period}Missing`;
        }).join(',\n        ')},
        COALESCE(SUM(CASE WHEN julianday(e.created_at) >= b.m THEN 1 END), 0) AS monthCalls,
        COALESCE(SUM(CASE WHEN julianday(e.created_at) >= b.d THEN 1 END), 0) AS dayCalls
      FROM ev e, b
      WHERE julianday(e.created_at) BETWEEN min(b.m, b.w) AND julianday('now')`,
      historyPath
    ),
    runQuery(
      dbPath,
      `WITH l AS (SELECT session_id, created_at, reasoning_effort, model, input_tokens
                  FROM assistant_usage_events WHERE trim(session_id, ${SQL_WHITESPACE}) <> '' AND julianday(created_at) <= julianday('now')
                  ORDER BY julianday(created_at) DESC, id DESC LIMIT 1),
           costs AS (
             SELECT SUM(e.total_nano_aiu) ${CR} AS credits, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls
             FROM ev e JOIN l ON e.session_id = l.session_id WHERE julianday(e.created_at) <= julianday('now'))
      SELECT l.session_id AS id, strftime(${UTC_FORMAT}, l.created_at) AS lastAt, s.summary AS summary, s.cwd AS cwd,
        costs.credits, costs.calls, costs.pricedCalls,
        ${usageLabel('l.reasoning_effort')} AS effort, ${usageLabel('l.model')} AS model, l.input_tokens AS contextTokens
      FROM l CROSS JOIN costs LEFT JOIN ses s ON s.id = l.session_id`,
      historyPath
    ),
  ]);
  const t = totalsRows[0] || {};
  // Keep the numeric totals for budget checks. An empty window has zero spend,
  // while a window containing only unpriced calls has no known cost.
  /** @param {string} period */
  const coverage = (period) => !t[period + 'Missing'] ? 'complete'
    : t[period + 'Credits'] == null ? 'unknown' : 'partial';
  return {
    pricing: { month: coverage('month'), week: coverage('week'), day: coverage('day'), hour: coverage('hour') },
    monthCredits: Number(t.monthCredits || 0),
    weekCredits: Number(t.weekCredits || 0),
    dayCredits: Number(t.dayCredits || 0),
    hourCredits: Number(t.hourCredits || 0),
    monthCalls: Number(t.monthCalls || 0),
    dayCalls: Number(t.dayCalls || 0),
    lastSession: lastRows[0] ? /** @type {LastSession} */ (lastRows[0]) : null,
  };
}

/**
 * @typedef {Object} Details
 * @property {Period} period
 * @property {Record<string, any>} totals Calls, credits, tokens, latency, sessions, prompts and activity.
 * @property {Record<string, any>} percentiles p50/p95 of latency and context size.
 * @property {Array<Record<string, any>>} byTokenType Cost split into input / cache read / cache write / output.
 * @property {Array<Record<string, any>>} byInitiator user / agent / sub-agent / compaction.
 * @property {Array<Record<string, any>>} byEffort
 * @property {Array<Record<string, any>>} byModel
 * @property {Array<Record<string, any>>} byFinish Finish reasons.
 * @property {Array<Record<string, any>>} byContext Calls bucketed by context size.
 * @property {Array<Record<string, any>>} byRepo
 * @property {Array<Record<string, any>>} topSessions
 * @property {Array<Record<string, any>>} topPrompts Most expensive user prompts (turns).
 * @property {Array<Record<string, any>>} hourly Local hour of day.
 * @property {Array<Record<string, any>>} weekday Local day of week.
 * @property {Array<Record<string, any>>} daily
 * @property {Array<Record<string, any>>} weekly
 * @property {Array<Record<string, any>>} files session_files by tool.
 * @property {Array<Record<string, any>>} refs Commits / PRs / issues referenced by sessions.
 * @property {Array<Record<string, any>>} monthly Per calendar month.
 * @property {{ totals: Record<string, any>, byModel: Array<Record<string, any>>, daily: Array<Record<string, any>>, byWorkspace: Array<Record<string, any>> }} vscode VS Code Chat token statistics.
 */

// Each breakdown starts a separate SQLite process. Share slots across overlapping
// panels, leaving the small status-bar reads independent of this queue.
let availableReaders = 3;
/** @type {Array<() => void>} */
const waitingReaders = [];

/**
 * Every breakdown for the details view, scoped to a period.
 * @param {string} dbPath Absolute path to session-store.db.
 * @param {Period} period
 * @param {string} [historyPath] The extension's history database ('' when none).
 * @param {QueryOptions} [opts]
 * @returns {Promise<Details>}
 */
async function getDetails(dbPath, period, historyPath = '', opts = {}) {
  const P = `p AS (SELECT ${sinceExpr(period, opts.cycleStartDay)} AS s)`;
  const TOP = Math.min(200, Math.max(1, Math.floor(Number(opts.topN) || 15)));
  // Lifetime spending includes undated calls. Time charts only use dated measurements.
  /** @param {string} column */
  const inPeriod = (column) => `julianday(${column}) BETWEEN julianday(p.s) AND julianday('now')`;
  /** @param {string} column */
  const dated = (column) => period === 'all' ? `julianday(${column}) <= julianday('now')` : inPeriod(column);
  const datedFilter = dated('e.created_at');
  const callFilter = period === 'all' ? '1' : datedFilter;
  const promptText = `NULLIF(trim(t.user_message, ${SQL_WHITESPACE}), '')`;
  const promptFilter = `${promptText} IS NOT NULL AND ${period === 'all' ? '1' : inPeriod('t.timestamp')}`;
  const fileFilter = period === 'all' ? 'f.first_seen_at IS NOT NULL' : inPeriod('f.first_seen_at');
  const refFilter = period === 'all' ? 'r.created_at IS NOT NULL' : inPeriod('r.created_at');
  const E = `ev e, p WHERE ${callFilter}`;
  // Unattributed calls still count towards spend, but cannot identify a session or turn.
  const identified = `trim(e.session_id, ${SQL_WHITESPACE}) <> ''`;
  const sessionCount = `COUNT(DISTINCT e.session_id) FILTER (WHERE ${identified})`;
  const calendarTotals = `COUNT(*) AS calls, COUNT(total_nano_aiu) AS pricedCalls, SUM(total_nano_aiu) ${CR} AS credits`;
  const datedCalls = `ev e, p WHERE ${datedFilter}`;
  // Both sums must describe the same calls. Use full duration when first-token timing is absent.
  const generationMs = '(e.duration_ms - COALESCE(e.time_to_first_token_ms, 0))';
  const pricedTime = 'FILTER (WHERE e.duration_ms > 0 AND e.total_nano_aiu >= 0)';
  const cacheSample = 'FILTER (WHERE e.input_tokens > 0 AND e.cache_read_tokens BETWEEN 0 AND e.input_tokens)';
  const timedOutput = `FILTER (WHERE e.output_tokens >= 0 AND COALESCE(e.time_to_first_token_ms, 0) >= 0 AND ${generationMs} > 0)`;
  // Undated chat requests belong to lifetime totals, never to a particular day.
  const datedChats = `vsc v, p WHERE ${dated('v.created_at')}`;
  const chats = period === 'all' ? 'vsc v' : datedChats;
  let failed = false;
  const q = async (/** @type {string} */ sql) => {
    if (availableReaders > 0) availableReaders--;
    else await new Promise((resolve) => waitingReaders.push(() => resolve(undefined)));
    try {
      if (failed) return [];
      if (opts.isCurrent && !opts.isCurrent()) throw new Error('Details request superseded.');
      return await runQuery(dbPath, sql, historyPath);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const next = waitingReaders.shift();
      if (next) next();
      else availableReaders++;
    }
  };

  const chatQuery = opts.includeChat === false ? () => Promise.resolve([]) : q;

  const [
    totals, percentiles, byTokenType, byInitiator, byEffort, byModel, byFinish, byContext,
    byRepo, topSessions, topPrompts, calendar, files, refs, prompts,
    vscTotals, vscByModel, vscDaily, vscByWorkspace,
  ] = await Promise.all([
    q(`WITH ${P} SELECT
        COUNT(*) AS calls,
        COALESCE(SUM(e.total_nano_aiu), 0) ${CR} AS credits,
        SUM(e.input_tokens) AS inputTokens,
        SUM(e.output_tokens) AS outputTokens,
        SUM(e.cache_read_tokens) AS cacheReadTokens,
        SUM(e.input_tokens) ${cacheSample} AS cacheMeasuredInput,
        SUM(e.cache_read_tokens) ${cacheSample} AS cacheMeasuredReads,
        SUM(e.cache_write_tokens) AS cacheWriteTokens,
        SUM(e.reasoning_tokens) AS reasoningTokens,
        ${sessionCount} AS sessions,
        COUNT(e.total_nano_aiu) AS pricedCalls,
        CASE WHEN COUNT(*) FILTER (WHERE ${identified} AND e.total_nano_aiu IS NULL) = 0
          THEN SUM(e.total_nano_aiu) FILTER (WHERE ${identified}) ${CR} END AS sessionCredits,
        AVG(e.input_tokens) AS avgContext,
        MAX(e.input_tokens) AS maxContext,
        AVG(e.duration_ms) AS avgDurationMs,
        AVG(e.time_to_first_token_ms) AS avgTtftMs,
        SUM(e.duration_ms) AS totalDurationMs,
        SUM(e.duration_ms) ${pricedTime} AS pricedDurationMs,
        SUM(e.total_nano_aiu) ${pricedTime} ${CR} AS timedCredits,
        SUM(e.output_tokens) ${timedOutput} * 1000.0 / SUM(${generationMs}) ${timedOutput} AS outputTokensPerSec,
        SUM(CASE WHEN e.initiator = 'user' THEN e.request_multiplier END) AS premiumRequests,
        COUNT(CASE WHEN e.initiator = 'user' AND e.request_multiplier IS NULL THEN 1 END) AS missingMultipliers,
        COALESCE(SUM(CASE WHEN e.initiator = 'compaction' THEN 1 END), 0) AS compactions,
        COUNT(CASE WHEN e.content_filter_triggered IN (1, '1', 'true') THEN 1 END) AS contentFilterHits,
        ${timeRange('e.created_at')}
      FROM ${E}`),
    q(`WITH ${P},
        -- Median averages the middle pair for even counts. P95 uses zero-based ceil(0.95 * n) - 1.
        f AS (SELECT e.duration_ms AS d, e.input_tokens AS i, e.time_to_first_token_ms AS t FROM ${E})
      SELECT
        (SELECT AVG(d) FROM (SELECT d FROM f WHERE d IS NOT NULL ORDER BY d
          LIMIT (SELECT 2 - COUNT(d) % 2 FROM f) OFFSET (SELECT (COUNT(d) - 1) / 2 FROM f))) AS durationP50,
        (SELECT d FROM f WHERE d IS NOT NULL ORDER BY d LIMIT 1 OFFSET (SELECT (95 * COUNT(d) - 1) / 100 FROM f)) AS durationP95,
        (SELECT t FROM f WHERE t IS NOT NULL ORDER BY t LIMIT 1 OFFSET (SELECT (95 * COUNT(t) - 1) / 100 FROM f)) AS ttftP95,
        (SELECT AVG(i) FROM (SELECT i FROM f WHERE i IS NOT NULL ORDER BY i
          LIMIT (SELECT 2 - COUNT(i) % 2 FROM f) OFFSET (SELECT (COUNT(i) - 1) / 2 FROM f))) AS contextP50,
        (SELECT i FROM f WHERE i IS NOT NULL ORDER BY i LIMIT 1 OFFSET (SELECT (95 * COUNT(i) - 1) / 100 FROM f)) AS contextP95`),
    q(`WITH ${P}, parts AS (
        SELECT trim(json_extract(j.value, '$.tokenType'), ${SQL_WHITESPACE}) AS tokenType,
          json_extract(j.value, '$.tokenCount') AS amount,
          json_extract(j.value, '$.costPerBatch') AS price,
          json_extract(j.value, '$.batchSize') AS batch
        FROM ev e JOIN p CROSS JOIN json_each(CASE WHEN json_valid(e.token_details_json) THEN e.token_details_json END) j
        -- Array keys are integers. Check JSON types before SQLite coerces booleans or text.
        WHERE ${callFilter} AND typeof(j.key) = 'integer' AND j.type = 'object'
          AND json_type(j.value, '$.tokenType') = 'text'
          AND json_type(j.value, '$.tokenCount') IN ('integer', 'real')
          AND json_type(j.value, '$.costPerBatch') IN ('integer', 'real')
          AND json_type(j.value, '$.batchSize') IN ('integer', 'real'))
      SELECT tokenType, SUM(amount) AS tokens, SUM(1.0 * amount * price / batch) ${CR} AS credits
      FROM parts WHERE tokenType <> '' AND amount BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER} AND amount = CAST(amount AS INTEGER)
        AND batch BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER} AND batch = CAST(batch AS INTEGER)
        AND price >= 0 AND 1.0 * amount * price <= ${Number.MAX_VALUE}
      GROUP BY tokenType ORDER BY credits DESC`),
    q(`WITH ${P} SELECT COALESCE(e.initiator, '(unknown)') AS initiator, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits, AVG(e.input_tokens) AS avgContext
      FROM ${E} GROUP BY 1 ORDER BY credits DESC`),
    q(`WITH ${P} SELECT COALESCE(e.reasoning_effort, '(none)') AS effort, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits, AVG(e.input_tokens) AS avgContext,
        SUM(e.reasoning_tokens) AS reasoningTokens
      FROM ${E} GROUP BY effort ORDER BY credits DESC`),
    q(`WITH ${P} SELECT COALESCE(e.model, '(unknown)') AS model,
        COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits,
        SUM(e.input_tokens) AS inputTokens, SUM(e.cache_read_tokens) AS cacheReadTokens,
        SUM(e.output_tokens) AS outputTokens, SUM(e.reasoning_tokens) AS reasoningTokens,
        AVG(e.request_multiplier) FILTER (WHERE e.initiator = 'user') AS multiplier,
        COUNT(*) FILTER (WHERE e.initiator = 'user' AND e.request_multiplier IS NULL) AS missingMultipliers,
        AVG(e.duration_ms) AS avgDurationMs
      FROM ${E} GROUP BY 1 ORDER BY credits DESC`),
    q(`WITH ${P} SELECT COALESCE(e.finish_reason, '(none)') AS finishReason, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits
      FROM ${E} GROUP BY finishReason ORDER BY calls DESC`),
    q(`WITH ${P} SELECT
        CASE WHEN e.input_tokens IS NULL THEN 0 WHEN e.input_tokens < 50000 THEN 1 WHEN e.input_tokens < 100000 THEN 2
             WHEN e.input_tokens < 200000 THEN 3 WHEN e.input_tokens < 400000 THEN 4 ELSE 5 END AS bucket,
        COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits, AVG(e.total_nano_aiu) ${CR} AS avgCredits
      FROM ${E} GROUP BY bucket ORDER BY bucket`),
    q(`WITH ${P} SELECT COALESCE(NULLIF(s.repository, ''), s.cwd, '(unknown)') AS repo,
        ${sessionCount} AS sessions, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits
      FROM ev e JOIN p LEFT JOIN ses s ON s.id = e.session_id
      WHERE ${callFilter} GROUP BY repo ORDER BY credits DESC LIMIT ${TOP}`),
    q(`WITH ${P}, top AS (
        SELECT e.session_id AS id, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits,
               ${timeRange('e.created_at')}, MAX(e.input_tokens) AS maxContext
        FROM ${E} AND ${identified} GROUP BY e.session_id ORDER BY credits DESC LIMIT ${TOP})
      SELECT top.*, s.summary AS summary, s.cwd AS cwd, s.branch AS branch,
        (SELECT COUNT(*) FROM trn t WHERE t.session_id = top.id
          AND ${promptFilter}) AS prompts,
        (SELECT COUNT(*) FROM session_files f WHERE f.session_id = top.id
          AND ${fileFilter}) AS files,
        (SELECT reasoning_effort FROM ev x WHERE x.session_id = top.id AND julianday(x.created_at) <= julianday('now') ORDER BY julianday(x.created_at) DESC, x.event_id DESC LIMIT 1) AS effort
      FROM top CROSS JOIN p LEFT JOIN ses s ON s.id = top.id ORDER BY top.credits DESC`),
    q(`WITH ${P}, top AS (
        SELECT e.session_id AS sid, e.turn_index AS turn, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits,
               ${timeRange('e.created_at')}
        FROM ${E} AND ${identified} AND e.turn_index IS NOT NULL GROUP BY e.session_id, e.turn_index ORDER BY credits DESC LIMIT ${TOP})
      SELECT top.*, substr(${promptText}, 1, 160) AS prompt, s.cwd AS cwd
      FROM top LEFT JOIN trn t ON t.session_id = top.sid AND t.turn_index = top.turn
      LEFT JOIN ses s ON s.id = top.sid ORDER BY top.credits DESC`),
    // macOS localtime conversion is expensive. Share one conversion per call
    // and one consistent read across the five calendar breakdowns.
    q(`WITH ${P}, local AS MATERIALIZED (
        SELECT datetime(e.created_at, 'localtime') AS stamp, e.session_id, e.total_nano_aiu,
               e.input_tokens, e.output_tokens FROM ${datedCalls}
      ), days AS NOT MATERIALIZED (
        SELECT *, substr(stamp, 1, 10) AS day FROM local
      ), weeks AS (
        -- The Thursday determines the ISO week-year, even without %G and %V.
        SELECT day, total_nano_aiu, date(day, '-3 days', 'weekday 4') AS thursday FROM days
      ), buckets AS (
        SELECT 'hour' AS kind, CAST(substr(stamp, 12, 2) AS INT) AS label,
          ${calendarTotals}, NULL AS sessions, NULL AS inputTokens, NULL AS outputTokens,
          NULL AS activeDays, NULL AS fromDay FROM local GROUP BY label
        UNION ALL
        SELECT 'weekday', CAST(strftime('%w', day) AS INT), ${calendarTotals},
          NULL, NULL, NULL, COUNT(DISTINCT day), NULL FROM days GROUP BY 2
        UNION ALL
        SELECT * FROM (
          SELECT 'day', day, ${calendarTotals}, ${sessionCount}, SUM(input_tokens), SUM(output_tokens),
            NULL, NULL FROM days e GROUP BY day ORDER BY day DESC LIMIT 3700
        )
        UNION ALL
        SELECT * FROM (
          SELECT 'week', strftime('%Y-W', thursday) || printf('%02d', 1 + (strftime('%j', thursday) - 1) / 7),
            ${calendarTotals}, NULL, NULL, NULL, NULL, MIN(day) FROM weeks GROUP BY 2 ORDER BY 2 DESC LIMIT 520
        )
        UNION ALL
        SELECT 'month', substr(day, 1, 7), ${calendarTotals}, ${sessionCount}, SUM(input_tokens),
          SUM(output_tokens), COUNT(DISTINCT day), NULL FROM days e GROUP BY 2
      )
      SELECT * FROM buckets ORDER BY kind, label DESC`),
    q(`WITH ${P} SELECT COALESCE(f.tool_name, '(unknown)') AS tool, COUNT(*) AS files
      FROM session_files f, p WHERE ${fileFilter} GROUP BY tool ORDER BY files DESC`),
    q(`WITH ${P} SELECT r.ref_type AS refType, COUNT(*) AS count
      FROM session_refs r, p WHERE ${refFilter} GROUP BY refType ORDER BY count DESC`),
    // Keep the prompt count independent of usage. For averages, match both
    // sides in the selected period and count each active turn only once.
    q(`WITH ${P}, submitted AS (
        SELECT t.session_id, t.turn_index FROM trn t, p WHERE ${promptFilter}
      ), matched AS (
        SELECT COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS priced, SUM(e.total_nano_aiu) AS cost
        FROM ev e JOIN (SELECT DISTINCT session_id, turn_index FROM submitted) t
          ON t.session_id = e.session_id AND t.turn_index = e.turn_index
        CROSS JOIN p WHERE ${callFilter} AND ${identified}
        GROUP BY e.session_id, e.turn_index
      )
      SELECT (SELECT COUNT(*) FROM submitted) AS prompts, COUNT(*) AS matchedPrompts,
        COALESCE(SUM(calls), 0) AS promptCalls,
        CASE WHEN SUM(priced) = SUM(calls) THEN SUM(cost) ${CR} END AS promptCredits FROM matched`),
    chatQuery(`WITH ${P} SELECT COUNT(*) AS requests, COUNT(DISTINCT v.session_id) AS sessions,
        SUM(v.prompt_tokens) AS promptTokens, SUM(v.output_tokens) AS outputTokens,
        COALESCE(SUM(v.tool_rounds), 0) AS toolRounds, COUNT(v.tool_rounds) AS toolRoundSamples,
        SUM(v.multiplier) AS premiumRequests, COUNT(*) - COUNT(v.multiplier) AS missingMultipliers,
        AVG(v.prompt_tokens) AS avgPrompt, AVG(v.elapsed_ms) AS avgElapsedMs, ${timeRange('v.created_at')}
      FROM ${chats}`),
    chatQuery(`WITH ${P} SELECT COALESCE(${usageLabel('v.model')}, '(unknown)') AS model,
        COUNT(*) AS requests, SUM(v.prompt_tokens) AS promptTokens,
        SUM(v.output_tokens) AS outputTokens, AVG(v.multiplier) AS multiplier, SUM(v.multiplier) AS premiumRequests,
        COUNT(*) - COUNT(v.multiplier) AS missingMultipliers
      FROM ${chats} GROUP BY 1 ORDER BY promptTokens DESC`),
    chatQuery(`WITH ${P} SELECT date(v.created_at, 'localtime') AS day, COUNT(*) AS requests, SUM(v.prompt_tokens) AS promptTokens,
        SUM(v.output_tokens) AS outputTokens
      FROM ${datedChats} GROUP BY day ORDER BY day DESC LIMIT 3700`),
    chatQuery(`WITH ${P} SELECT COALESCE(NULLIF(v.workspace, ''), '(unknown)') AS workspace, COUNT(*) AS requests,
        COUNT(DISTINCT v.session_id) AS sessions, SUM(v.prompt_tokens) AS promptTokens, SUM(v.output_tokens) AS outputTokens
      FROM ${chats} GROUP BY 1 ORDER BY promptTokens DESC LIMIT ${TOP}`),
  ]);

  const hourly = [], weekday = [], daily = [], weekly = [], monthly = [];
  for (const { kind, label, sessions, inputTokens, outputTokens, activeDays, fromDay, ...totals } of calendar) {
    switch (kind) {
      case 'hour': hourly.push({ hour: label, ...totals }); break;
      case 'weekday': weekday.push({ weekday: label, days: activeDays, ...totals }); break;
      case 'day':
        daily.push({ day: label, sessions, inputTokens, outputTokens, ...totals });
        break;
      case 'week':
        weekly.push({ week: label, fromDay, ...totals });
        break;
      case 'month': monthly.push({ month: label, activeDays, sessions, inputTokens, outputTokens, ...totals }); break;
    }
  }
  hourly.reverse();
  weekday.reverse();

  return {
    period,
    totals: { ...(totals[0] || {}), ...prompts[0] },
    percentiles: percentiles[0] || {},
    byTokenType, byInitiator, byEffort, byModel, byFinish, byContext, byRepo,
    topSessions, topPrompts, hourly, weekday, daily, weekly, files, refs, monthly,
    vscode: { totals: vscTotals[0] || {}, byModel: vscByModel, daily: vscDaily, byWorkspace: vscByWorkspace },
  };
}

/**
 * @typedef {Object} QueryOptions
 * @property {boolean} [includeChat] Read VS Code Chat breakdowns unless explicitly hidden.
 * @property {() => boolean} [isCurrent] Skip queued detail reads when the view changes.
 * @property {number} [cycleStartDay] Billing cycle start day (1-28).
 * @property {number} [topN] Rows in the "top" tables.
 */

/**
 * @typedef {Object} Budget
 * @property {number} monthlyBudget Included AI credits per month.
 * @property {number} workdays Working days used to derive the daily budget.
 * @property {number} [cycleStartDay] CLI billing cycle start day (1-28).
 * @property {number} [billingCycleStartDay] VS Code billing cycle start day (1-28).
 * @property {'month'|'day'|'off'} [colorBy] Which budget drives the warning level.
 * @property {number} [warningAtPercent]
 * @property {number} [errorAtPercent]
 */

/**
 * @typedef {Object} Status
 * @property {number} dayBudget
 * @property {number} dayPct
 * @property {number} monthPct
 * @property {number} forecastCredits Linear projection of this month's spend to month end.
 * @property {number} overBudgetCredits Credits above the monthly budget (0 when within).
 * @property {'ok'|'warning'|'error'} level
 */

/**
 * @param {number} spent
 * @param {number} monthlyBudget
 * @param {number} [periods] Workdays for a daily share, one for a full month.
 */
function budgetPercent(spent, monthlyBudget, periods = 1) {
  if (monthlyBudget <= 0 || periods <= 0) return 0;
  // Divide last in the store's native units to preserve exact thresholds.
  const monthlyNano = Math.round(monthlyBudget * NANO_PER_CREDIT);
  const nano = Math.round(spent * NANO_PER_CREDIT);
  if (monthlyNano / NANO_PER_CREDIT === monthlyBudget && nano / NANO_PER_CREDIT === spent) {
    return nano * periods * 100 / monthlyNano;
  }
  return spent * periods * 100 / monthlyBudget;
}

/**
 * Compares spend with the budget.
 * @param {Summary} summary
 * @param {Budget} budget
 * @param {Date} [now]
 * @returns {Status}
 */
function computeStatus(summary, budget, now = new Date()) {
  const dayBudget = budget.monthlyBudget / budget.workdays;
  const dayPct = budgetPercent(summary.dayCredits, budget.monthlyBudget, budget.workdays);
  const monthPct = budgetPercent(summary.monthCredits, budget.monthlyBudget);
  const cycle = billingCycle(budget.billingCycleStartDay ?? budget.cycleStartDay, now);
  // Count local calendar dates, including today, even across 23- and 25-hour days.
  /** @param {Date} date */
  const dayNumber = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
  const firstDay = dayNumber(cycle.start);
  const daysElapsed = dayNumber(now) - firstDay + 1;
  const daysInCycle = dayNumber(cycle.end) - firstDay;
  const forecastCredits = (summary.monthCredits / daysElapsed) * daysInCycle;
  const overBudgetCredits = Math.max(0, summary.monthCredits - budget.monthlyBudget);

  /** @type {'ok'|'warning'|'error'} */
  let level = 'ok';
  const colorBy = budget.colorBy || 'month';
  if (colorBy !== 'off') {
    const pct = colorBy === 'day' ? dayPct : monthPct;
    if (pct >= (budget.errorAtPercent ?? 100)) {
      level = 'error';
    } else if (pct >= (budget.warningAtPercent ?? 75)) {
      level = 'warning';
    }
  }
  return { dayBudget, dayPct, monthPct, forecastCredits, overBudgetCredits, level };
}

/**
 * Plain-language observations about what drives the cost, for the details view.
 * @param {Details} d
 * @returns {string[]}
 */
function insights(d) {
  const total = Number(d.totals.credits || 0);
  if (total <= 0) return [];
  const complete = d.totals.pricedCalls == null || d.totals.pricedCalls === d.totals.calls;
  const out = [];
  /** @param {number} c */
  const pct = (c) => Math.round((c / total) * 100);

  const max = d.byEffort.find((r) => r.effort === 'max');
  if (complete && max && pct(max.credits) >= 30) {
    out.push(`Reasoning effort "max" accounts for ${pct(max.credits)}% of the cost. Using High or Auto for routine work cuts this the most.`);
  }
  const sub = d.byInitiator.find((r) => r.initiator === 'sub-agent');
  if (complete && sub && pct(sub.credits) >= 30) {
    out.push(`Sub-agents account for ${pct(sub.credits)}% of the cost (${Math.round(sub.calls).toLocaleString('en-US')} calls). Each sub-agent call resends its own context; fewer or narrower sub-agents save the most here.`);
  }
  const write = d.byTokenType.find((r) => r.tokenType === 'cache_write');
  if (complete && write && pct(write.credits) >= 25) {
    out.push(`Cache writes are ${pct(write.credits)}% of the cost: the context keeps changing, so the prompt cache is rebuilt often. Stable instructions and fewer context switches help.`);
  }
  const avgCtx = Number(d.totals.avgContext || 0);
  if (avgCtx >= 150000) {
    out.push(`The average call sends ${Math.round(avgCtx / 1000)}K tokens of context. Starting new sessions for new tasks, or /compact, keeps every later call cheaper.`);
  }
  const prompts = Number(d.totals.matchedPrompts || 0);
  if (prompts > 0) {
    const callsPerPrompt = Number(d.totals.promptCalls || 0) / prompts;
    if (callsPerPrompt >= 20) {
      out.push(`Each prompt triggers ${Math.round(callsPerPrompt)} model calls on average. Long autonomous runs are where the cost accumulates.`);
    }
  }
  const big = d.byContext.find((r) => r.bucket === 5);
  if (complete && big && pct(big.credits) >= 30) {
    out.push(`Calls with at least 400K tokens of context are ${pct(big.credits)}% of the cost.`);
  }
  return out;
}

// A session counts as live while its latest model call is this recent.
const LIVE_WINDOW_MS = 2 * 60 * 1000;

/** @param {string} lastAt */
function isLiveCall(lastAt, now = Date.now()) {
  const age = now - Date.parse(lastAt);
  return age >= 0 && age < LIVE_WINDOW_MS;
}

const credits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const smallCredits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 9 });

/** @param {number} amount */
function formatCredits(amount) {
  return (Math.abs(amount) < 1 ? smallCredits : credits).format(amount);
}

// The hook reports completed whole percentages. Rounding up can imply a
// budget warning or stop before the corresponding threshold has been met.
const wholeNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
/** @param {number} percent */
function formatBudgetPercent(percent) {
  return wholeNumber.format(Math.floor(percent));
}

/** @param {number} amount Actual spend, measured in nano-credits. */
function formatSpentCredits(amount) {
  return smallCredits.format(amount);
}

/** @param {number} priced @param {number} calls */
function pricingNote(priced, calls) {
  return priced > 0 && priced < calls
    ? ` · partial cost (${wholeNumber.format(priced)} of ${wholeNumber.format(calls)} calls priced)`
    : '';
}

module.exports = { pricingNote, budgetPercent, formatBudgetPercent, formatSpentCredits, formatCredits, isLiveCall, runQuery, getSummary, getDetails, computeStatus, billingCycle, insights, PERIOD_LABELS, NANO_PER_CREDIT };
