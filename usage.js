// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Data layer: reads per-call AI-credit usage that Copilot CLI records in its local
 * session store (session-store.db in the Copilot directory). Kept free of the vscode API so it
 * can be exercised with plain node.
 *
 * The store is read with node:sqlite (db.js), read-only, one connection per batch of
 * statements. getSummary and getDetails run on a worker thread; the *Sync variants are what the
 * worker calls.
 */

const fs = require('fs');
const path = require('path');
const db = require('./db');
const { computeStatus, toBudget, billingCycle, insights, isoWeek } = require('./stats');
/** @typedef {import('./stats').Budget} Budget */
/** @typedef {import('./stats').Status} Status */

// total_nano_aiu is in billionths of an AI credit; this matches the per-token prices
// stored in token_details_json for each call.
const NANO_PER_CREDIT = 1e9;
// A REAL divisor. With an integer one SQLite divides integers and drops the fraction of every
// credit figure (DATA-10, QA-5).
const CR = '/ 1e9';

// A session counts as live while its latest model call is this recent.
const LIVE_WINDOW_MS = 2 * 60 * 1000;
// Rows from the end of the store searched for the latest and the live sessions. Copilot CLI adds a
// row when a call completes, so this is far more than fits in the window.
const RECENT_ROWS = 5000;

/** @typedef {'today'|'week'|'month'|'30d'|'all'} Period */

/** @type {Record<Period, string>} */
const PERIOD_LABELS = { today: 'Today', week: 'Last 7 days', month: 'This month', '30d': 'Last 30 days', all: 'All time' };

// Local time comes from JavaScript everywhere, as in the hook, never from SQLite's 'localtime': that
// asks the C runtime, which on Windows does not know the zone names TZ can hold (WIN-18).

/**
 * SQL expression for the start of a period: a local midnight converted to UTC ISO-8601, because
 * created_at is stored as "2026-12-18T12:54:43.579Z" and compared as a string.
 * @param {Period} period
 * @param {number} [cycleStartDay] Billing cycle start day; only affects "month".
 * @param {Date} [now]
 */
function sinceExpr(period, cycleStartDay = 1, now = new Date()) {
  if (period === 'all') return `''`;
  const daysBack = (/** @type {number} */ n) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n);
  const start = period === 'month' ? billingCycle(cycleStartDay, now).start : daysBack(period === 'week' ? 6 : period === '30d' ? 29 : 0);
  return `'${start.toISOString().slice(0, 19)}'`;
}

/**
 * SQL literal for the end of every period: now. A later record comes from a wrong clock. The "~"
 * sorts after every fraction, so the whole current second is included.
 * @param {Date} [now]
 */
function untilExpr(now = new Date()) {
  return `'${now.toISOString().slice(0, 19)}~'`;
}

/**
 * SQL expression for a stored time as UTC ISO-8601, which compares as text and which JavaScript
 * reads as UTC. SQLite's own datetime('now') default has neither "T" nor zone. NULL when it is not a time.
 * @param {string} column
 */
function utcTime(column) {
  return `CASE WHEN ${column} GLOB '????-??-??T??:??:??*Z' THEN ${column} ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ${column}) END`;
}

// Calls without a session count in every total but belong to no session or prompt. trim() alone
// removes only spaces; these are the characters String.trim() removes.
const BLANKS = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';
/** SQL expression for a label calls are grouped by: without the blanks around it, NULL when nothing is left. @param {string} column */
const label = (column) => `NULLIF(trim(${column}, ${BLANKS}), '')`;
const LABEL_COLUMNS = ['model', 'initiator', 'reasoning_effort', 'finish_reason'];
/** SQL expression for a session id, NULL when it is blank. @param {string} column */
const sessionId = (column) => `CASE WHEN trim(${column}, ${BLANKS}) <> '' THEN ${column} END`;

const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');

/**
 * A stored UTC time as local "YYYY-MM-DD HH:MM:SS", or null when it is not a time.
 * @param {unknown} utc
 */
function localTime(utc) {
  if (typeof utc !== 'string') return null;
  const d = new Date(/(Z|[+-]\d\d:\d\d)$/.test(utc) ? utc : `${utc.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const USAGE_COLUMN_LIST = [
  'session_id', 'turn_index', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'reasoning_tokens', 'total_nano_aiu', 'request_multiplier', 'duration_ms', 'time_to_first_token_ms', 'initiator',
  'api_endpoint', 'reasoning_effort', 'finish_reason', 'content_filter_triggered', 'token_details_json', 'agent_id', 'created_at',
];
// Everything but the JSON column, which is most of the table's size and only the token-type split reads.
const PERIOD_COLUMNS = USAGE_COLUMN_LIST.filter((c) => c !== 'token_details_json')
  .map((c) => (c === 'session_id' ? `${sessionId(c)} AS ${c}` : c)).join(', ');
// The columns of the view ev: times in one form, labels without blanks around them.
const EV_COLUMNS = USAGE_COLUMN_LIST.map((c) => (c === 'created_at' ? `${utcTime(c)} AS ${c}` : LABEL_COLUMNS.includes(c) ? `${label(c)} AS ${c}` : c)).join(', ');

const VSC_COLUMN_LIST = [
  'session_id', 'request_id', 'created_at', 'model', 'details', 'multiplier', 'prompt_tokens', 'output_tokens',
  'tool_rounds', 'elapsed_ms', 'agent', 'workspace', 'title',
];

// Added to vscode_requests later: a history database built before that lacks it until the next
// rebuild, and the vsc view then gives NULL ("not recorded").
const VSC_CREDITS = 'credits';

/**
 * Tables and columns of the Copilot store that every query depends on. The store's format is
 * undocumented, so it is checked on every open: a change then produces a message naming what is
 * missing instead of wrong numbers.
 * @type {Record<string, string[]>}
 */
const STORE_SCHEMA = {
  assistant_usage_events: ['id', ...USAGE_COLUMN_LIST],
  sessions: ['id', 'cwd', 'repository', 'branch', 'summary'],
  turns: ['session_id', 'turn_index', 'user_message', 'timestamp'],
};

/**
 * Store tables only some breakdowns of the details view use; without them those breakdowns are
 * empty and the view says why.
 * @type {Record<string, string[]>}
 */
const OPTIONAL_STORE_SCHEMA = {
  session_files: ['session_id', 'tool_name', 'first_seen_at'],
  session_refs: ['ref_type', 'created_at'],
};

/** Tables of the extension's own history database (history.js). */
const HISTORY_SCHEMA = {
  extra_usage: USAGE_COLUMN_LIST,
  extra_sessions: ['id', 'cwd', 'repository', 'branch'],
  extra_turns: ['session_id', 'turn_index', 'timestamp'],
  vscode_requests: VSC_COLUMN_LIST,
};

/**
 * "table.column" (or "table") for every required piece that is missing.
 * @param {any} conn
 * @param {Record<string, string[]>} required
 * @param {string} [schema] Database name: main or an attached one.
 * @returns {string[]}
 */
function missingSchema(conn, required, schema = 'main') {
  const stmt = conn.prepare('SELECT name FROM pragma_table_info(?, ?)');
  /** @type {string[]} */
  const missing = [];
  for (const [table, columns] of Object.entries(required)) {
    const have = new Set(stmt.all(table, schema).map((/** @type {any} */ r) => r.name));
    if (have.size === 0) missing.push(`table ${table}`);
    else for (const c of columns) if (!have.has(c)) missing.push(`${table}.${c}`);
  }
  return missing;
}

/**
 * schema_version of the store, or '?' when it has none.
 * @param {any} conn
 */
function schemaVersion(conn) {
  try {
    const row = conn.prepare('SELECT MAX(version) AS v FROM main.schema_version').get();
    return row && row.v !== null && row.v !== undefined ? String(row.v) : '?';
  } catch {
    return '?';
  }
}

/**
 * Throws when the store lacks a table or column the queries use (schema guard).
 * @param {any} conn An open connection to the store.
 * @param {string} [dbPath] For the message.
 */
function checkSchema(conn, dbPath = '') {
  const missing = missingSchema(conn, STORE_SCHEMA);
  if (missing.length) {
    throw new Error(`The Copilot CLI session store${dbPath ? ` (${dbPath})` : ''} has schema version ${schemaVersion(conn)}, which this version of Copilot Meter cannot read: missing ${missing.join(', ')}.`);
  }
}

/** @param {string} file */
function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Attaches the history database as "h" when it exists and has the expected tables. A missing,
 * unreadable or outdated history file is skipped: the store alone still gives correct totals.
 * @param {any} conn
 * @param {string} historyPath
 * @returns {boolean}
 */
function attachHistory(conn, historyPath) {
  if (!historyPath || !isFile(historyPath)) return false;
  try {
    conn.prepare('ATTACH DATABASE ? AS h').run(historyPath);
  } catch {
    return false;
  }
  try {
    if (missingSchema(conn, HISTORY_SCHEMA, 'h').length === 0) return true;
  } catch {
    // Not a database: detach below.
  }
  try {
    conn.exec('DETACH DATABASE h');
  } catch {
    // Nothing attached.
  }
  return false;
}

/**
 * Whether the attached history database was built for another Copilot CLI store. After a change of
 * the store setting it is, until the next rebuild; its CLI sessions are then not this store's.
 * @param {any} conn
 * @param {string} dbPath
 */
function isOtherStore(conn, dbPath) {
  try {
    return !!conn.prepare("SELECT 1 FROM h.meta WHERE key = 'cliStore' AND value <> ?").get(path.resolve(dbPath));
  } catch {
    return false;
  }
}

/**
 * Defines the unified temp views the queries use: ev (model calls), ses (sessions),
 * trn (user prompts), vsc (VS Code Chat requests). Without a history database the views cover
 * the Copilot store alone. History rows are added only for sessions the store does not have, so a
 * session present in both is never counted or joined twice (QA-6), even when the store gained it
 * after the history was built.
 * @param {any} conn
 * @param {string} historyPath
 * @param {string} dbPath
 */
function createViews(conn, historyPath, dbPath) {
  const h = attachHistory(conn, historyPath);
  const cli = h && !isOtherStore(conn, dbPath);
  // Node 23.4 has node:sqlite but not function(), added in 22.13 and 23.5.
  if (typeof conn.function === 'function') conn.function('local_time', { deterministic: true }, localTime);
  conn.exec(`CREATE TEMP VIEW ev AS SELECT ${EV_COLUMNS} FROM main.assistant_usage_events${cli
    ? ` UNION ALL SELECT ${EV_COLUMNS} FROM h.extra_usage x
        WHERE NOT EXISTS (SELECT 1 FROM main.assistant_usage_events m WHERE m.session_id = x.session_id)` : ''}`);
  conn.exec(`CREATE TEMP VIEW ses AS SELECT id, cwd, repository, branch, summary FROM main.sessions${cli
    ? ` UNION ALL SELECT id, cwd, repository, branch, NULL FROM h.extra_sessions x
        WHERE NOT EXISTS (SELECT 1 FROM main.sessions m WHERE m.id = x.id)` : ''}`);
  conn.exec(`CREATE TEMP VIEW trn AS SELECT session_id, turn_index, user_message, timestamp FROM main.turns${cli
    ? ` UNION ALL SELECT session_id, turn_index, NULL, timestamp FROM h.extra_turns x
        WHERE NOT EXISTS (SELECT 1 FROM main.turns m WHERE m.session_id = x.session_id)` : ''}`);
  // A chat session that is also a CLI session, in the store or imported from its events.jsonl, costs
  // 0 here: its cost is in ev, and the views that add chat to the CLI figures would count it twice.
  const credits = h && missingSchema(conn, { vscode_requests: [VSC_CREDITS] }, 'h').length === 0
    ? `CASE WHEN ${VSC_CREDITS} IS NOT NULL AND session_id IN (SELECT id FROM main.sessions
        UNION SELECT session_id FROM main.assistant_usage_events${cli ? ' UNION SELECT session_id FROM h.extra_usage' : ''})
        THEN 0 ELSE ${VSC_CREDITS} END AS ${VSC_CREDITS}`
    : `NULL AS ${VSC_CREDITS}`;
  conn.exec(h
    ? `CREATE TEMP VIEW vsc AS SELECT ${VSC_COLUMN_LIST.join(', ')}, ${credits} FROM h.vscode_requests`
    : 'CREATE TEMP TABLE vsc (session_id TEXT, request_id TEXT, created_at TEXT, model TEXT, details TEXT, multiplier REAL, prompt_tokens INTEGER, output_tokens INTEGER, tool_rounds INTEGER, elapsed_ms INTEGER, agent TEXT, workspace TEXT, title TEXT, credits REAL)');
  return h;
}

/**
 * Opens the store read-only, checks its schema, optionally defines the views, runs `fn` and
 * closes the connection.
 * @template T
 * @param {string} dbPath
 * @param {string|undefined} historyPath undefined: no views; '' or a path: views (with history when it exists).
 * @param {(conn: any, hasHistory: boolean) => T} fn Gets the connection and whether the history database is attached as "h".
 * @returns {T}
 */
function withStore(dbPath, historyPath, fn) {
  if (!isFile(dbPath)) throw new Error(`Copilot CLI session store not found: ${dbPath}`);
  let conn;
  try {
    conn = db.openReadOnly(dbPath);
  } catch (err) {
    throw new Error(`Could not open the Copilot CLI session store ${dbPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    try {
      checkSchema(conn, dbPath);
    } catch (err) {
      // "file is not a database" and similar surface on the first statement.
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg.startsWith('The Copilot CLI session store') ? msg : `Could not read the Copilot CLI session store ${dbPath}: ${msg}`);
    }
    const hasHistory = historyPath !== undefined ? createViews(conn, historyPath, dbPath) : false;
    return fn(conn, hasHistory);
  } finally {
    conn.close();
  }
}

/**
 * Runs one SELECT statement against the store, read-only, on the calling thread.
 * @param {string} dbPath
 * @param {string} sql
 * @param {string} [historyPath] When given (even ''), the views ev/ses/trn/vsc are available.
 * @returns {Array<Record<string, any>>}
 */
function querySync(dbPath, sql, historyPath) {
  return withStore(dbPath, historyPath, (conn) => db.plain(conn.prepare(sql).all()));
}

/**
 * Runs one SELECT statement against the database in read-only mode, off the calling thread.
 * @param {string} dbPath Absolute path to session-store.db.
 * @param {string} sql A single SELECT statement.
 * @param {string} [historyPath] The extension's history database; when given, the views ev/ses/trn/vsc are available.
 * @returns {Promise<Array<Record<string, any>>>} Result rows.
 */
function runQuery(dbPath, sql, historyPath) {
  return db.runTask('query', { dbPath, sql, historyPath });
}

/**
 * @typedef {Object} LastSession
 * @property {string} id
 * @property {string} lastAt UTC ISO timestamp of the session's latest model call.
 * @property {string|null} summary
 * @property {string|null} cwd
 * @property {number|null} credits null when no call has a recorded price.
 * @property {number} calls
 * @property {number} [pricedCalls] Calls with a recorded price, zero included. getSummary sets it.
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
 * @property {Record<'month'|'week'|'day'|'hour', 'complete'|'partial'|'unknown'>} [pricing] Whether every call of the period has a
 *   recorded price, some have or none has. A period without calls is complete. getSummary sets it.
 * @property {number} [chatMonthCredits] Recorded cost of VS Code Chat requests over the same time as monthCredits, which
 *   does not include it. 0 when none is recorded or there is no usable history database. getSummary sets all four.
 * @property {number} [chatWeekCredits]
 * @property {number} [chatDayCredits]
 * @property {number} [chatHourCredits]
 * @property {number} [importedMonthCredits] The part of monthCredits that comes from Copilot CLI sessions kept only as
 *   events.jsonl. The store does not have it, so the hook and the CLI report cannot see it themselves: whoever
 *   passes them the chat cost must add this to it. getSummary sets both; 0 without a usable history database.
 * @property {number} [importedDayCredits] The same part of dayCredits.
 * @property {LastSession|null} lastSession
 * @property {LastSession[]} [liveSessions] Every session with a model call in the last LIVE_WINDOW_MS, latest first. getSummary sets it.
 */

const NO_CHAT_CREDITS = { chatMonthCredits: 0, chatWeekCredits: 0, chatDayCredits: 0, chatHourCredits: 0 };

/**
 * Recorded VS Code Chat credits per time window of the summary. A chat session whose id is also a
 * CLI session adds nothing: the view vsc gives it a cost of 0. A history database that fails here
 * costs only these figures.
 * @param {any} conn A connection with the history database attached.
 * @param {string} bounds The common table expression b (m, w, d, h, until) with the window starts and their common end.
 */
function chatCredits(conn, bounds) {
  try {
    const c = conn.prepare(`WITH ${bounds}
      SELECT
        COALESCE(SUM(CASE WHEN v.created_at >= b.m THEN v.credits END), 0) AS chatMonthCredits,
        COALESCE(SUM(CASE WHEN v.created_at >= b.w THEN v.credits END), 0) AS chatWeekCredits,
        COALESCE(SUM(CASE WHEN v.created_at >= b.d THEN v.credits END), 0) AS chatDayCredits,
        COALESCE(SUM(CASE WHEN v.created_at >= b.h THEN v.credits END), 0) AS chatHourCredits
      FROM b CROSS JOIN vsc v
      WHERE v.created_at >= min(b.m, b.w) AND v.created_at <= b.until AND v.credits IS NOT NULL`).get();
    return { ...NO_CHAT_CREDITS, ...c };
  } catch {
    return NO_CHAT_CREDITS;
  }
}

/**
 * The part of the CLI month and day figures that the view ev takes from the history database.
 * @param {any} conn A connection with the history database attached.
 * @param {string} bounds As for chatCredits.
 */
function importedCredits(conn, bounds) {
  const r = conn.prepare(`WITH ${bounds}
    SELECT
      COALESCE(SUM(CASE WHEN x.created_at >= b.m THEN x.total_nano_aiu END), 0) ${CR} AS importedMonthCredits,
      COALESCE(SUM(CASE WHEN x.created_at >= b.d THEN x.total_nano_aiu END), 0) ${CR} AS importedDayCredits
    FROM b CROSS JOIN h.extra_usage x
    WHERE x.created_at >= min(b.m, b.d) AND x.created_at <= b.until
      AND NOT EXISTS (SELECT 1 FROM main.assistant_usage_events m WHERE m.session_id = x.session_id)`).get() || {};
  return { importedMonthCredits: Number(r.importedMonthCredits || 0), importedDayCredits: Number(r.importedDayCredits || 0) };
}

/**
 * getSummary on the calling thread (the worker's entry point).
 * @param {string} dbPath
 * @param {string} [historyPath]
 * @param {QueryOptions} [opts]
 * @returns {Summary}
 */
function summarySync(dbPath, historyPath = '', opts = {}) {
  const now = new Date();
  // Shared by the CLI and the chat figures, so that both cover exactly the same time.
  const bounds = `b AS (
        SELECT ${sinceExpr('month', opts.cycleStartDay, now)} AS m, ${sinceExpr('week', 1, now)} AS w, ${sinceExpr('today', 1, now)} AS d,
               '${new Date(now.getTime() - 3600 * 1000).toISOString().slice(0, 19)}' AS h, ${untilExpr(now)} AS until
      )`;
  return withStore(dbPath, historyPath || '', (conn, hasHistory) => {
    const t = /** @type {Record<string, any>} */ (conn.prepare(`WITH ${bounds}
      SELECT
        COALESCE(SUM(CASE WHEN e.created_at >= b.m THEN e.total_nano_aiu END), 0) ${CR} AS monthCredits,
        COALESCE(SUM(CASE WHEN e.created_at >= b.w THEN e.total_nano_aiu END), 0) ${CR} AS weekCredits,
        COALESCE(SUM(CASE WHEN e.created_at >= b.d THEN e.total_nano_aiu END), 0) ${CR} AS dayCredits,
        COALESCE(SUM(CASE WHEN e.created_at >= b.h THEN e.total_nano_aiu END), 0) ${CR} AS hourCredits,
        ${['m', 'w', 'd', 'h'].map((k) => `COUNT(CASE WHEN e.created_at >= b.${k} AND e.total_nano_aiu IS NULL THEN 1 END) AS ${k}Missing,
        COUNT(CASE WHEN e.created_at >= b.${k} THEN e.total_nano_aiu END) AS ${k}Priced`).join(',\n        ')},
        COALESCE(SUM(CASE WHEN e.created_at >= b.m THEN 1 END), 0) AS monthCalls,
        COALESCE(SUM(CASE WHEN e.created_at >= b.d THEN 1 END), 0) AS dayCalls
      FROM ev e, b
      WHERE e.created_at >= min(b.m, b.w) AND e.created_at <= b.until`).get() || {});
    // The latest call is in the store, and the views take no history rows for a session the store
    // has, so the base table (and its session index) gives the same answer as ev, much faster.
    const liveSince = new Date(now.getTime() - LIVE_WINDOW_MS).toISOString();
    const recent = conn.prepare(`WITH c AS (SELECT id AS row, session_id, ${utcTime('created_at')} AS at FROM main.assistant_usage_events
          WHERE id > (SELECT MAX(id) FROM main.assistant_usage_events) - ${RECENT_ROWS} AND ${sessionId('session_id')} IS NOT NULL),
        l AS (SELECT * FROM (SELECT * FROM c WHERE at <= ${untilExpr(now)} ORDER BY at DESC, row DESC LIMIT 1)
          UNION SELECT row, session_id, at FROM (SELECT c.*, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY at DESC, row DESC) AS n
            FROM c WHERE at >= '${liveSince}' AND at <= ${untilExpr(now)}) WHERE n = 1)
      SELECT l.session_id AS id, l.at AS lastAt, s.summary AS summary, s.cwd AS cwd,
        (SELECT SUM(total_nano_aiu) FROM main.assistant_usage_events WHERE session_id = l.session_id) ${CR} AS credits,
        (SELECT COUNT(*) FROM main.assistant_usage_events WHERE session_id = l.session_id) AS calls,
        (SELECT COUNT(total_nano_aiu) FROM main.assistant_usage_events WHERE session_id = l.session_id) AS pricedCalls,
        ${label('u.reasoning_effort')} AS effort, ${label('u.model')} AS model, u.input_tokens AS contextTokens
      FROM l JOIN main.assistant_usage_events u ON u.id = l.row LEFT JOIN ses s ON s.id = l.session_id
      ORDER BY l.at DESC, l.row DESC`).all().map((/** @type {any} */ l) => /** @type {LastSession} */ ({ ...l }));
    /** @param {string} k */
    const coverage = (k) => (!t[`${k}Missing`] ? 'complete' : t[`${k}Priced`] ? 'partial' : 'unknown');
    return {
      pricing: { month: coverage('m'), week: coverage('w'), day: coverage('d'), hour: coverage('h') },
      monthCredits: Number(t.monthCredits || 0),
      weekCredits: Number(t.weekCredits || 0),
      dayCredits: Number(t.dayCredits || 0),
      hourCredits: Number(t.hourCredits || 0),
      monthCalls: Number(t.monthCalls || 0),
      dayCalls: Number(t.dayCalls || 0),
      ...(hasHistory ? chatCredits(conn, bounds) : NO_CHAT_CREDITS),
      ...(hasHistory && !isOtherStore(conn, dbPath) ? importedCredits(conn, bounds) : { importedMonthCredits: 0, importedDayCredits: 0 }),
      lastSession: recent[0] || null,
      liveSessions: recent.filter((/** @type {LastSession} */ l) => l.lastAt >= liveSince),
    };
  });
}

/**
 * Totals for the status bar: day, last hour, week, month, plus the most recently active session.
 * The chat* figures need historyPath; every other figure is Copilot CLI usage only.
 * @param {string} dbPath Absolute path to session-store.db.
 * @param {string} [historyPath] The extension's history database ('' when none).
 * @param {QueryOptions} [opts]
 * @returns {Promise<Summary>}
 */
function getSummary(dbPath, historyPath = '', opts = {}) {
  return db.runTask('summary', { dbPath, historyPath, opts: { ...opts } });
}

/**
 * @typedef {Object} Details
 * @property {Period} period
 * @property {Record<string, any>} totals Calls, credits, tokens, latency, sessions, prompts and activity. totalDurationMs is
 *   model time, which counts parallel calls each; busyMs is the time with at least one call running, pricedBusyMs the same
 *   for the calls behind timedCredits. credits covers pricedCalls of the calls. A figure no call recorded is null, not 0,
 *   and so are the credits of a breakdown row without a priced call; every row has its own pricedCalls. promptCredits (of promptCalls) and sessionCredits
 *   are the cost of the calls that belong to a prompt or session, null unless all of those are priced.
 * @property {Record<string, any>} percentiles p50/p95 of latency and context size, p50/p90 of model calls per prompt.
 * @property {{ calls: number, credits: number }} [coldStarts] Calls that read less than 10% of their input from the prompt cache.
 * @property {Array<Record<string, any>>} byTokenType Cost split into input / cache read / cache write / output.
 * @property {Array<Record<string, any>>} byInitiator user / agent / sub-agent / compaction.
 * @property {Array<Record<string, any>>} byEffort
 * @property {Array<Record<string, any>>} byModel
 * @property {Array<Record<string, any>>} byFinish Finish reasons.
 * @property {Array<Record<string, any>>} byContext Calls bucketed by context size (0 = unknown).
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
 * @property {{ totals: Record<string, any>, byModel: Array<Record<string, any>>, daily: Array<Record<string, any>>, byWorkspace: Array<Record<string, any>> }} vscode
 *   VS Code Chat. Its cost is separate from the CLI figures above and never added to them. totals and
 *   every row of byModel, daily and byWorkspace have credits (number, or null when no request in the
 *   group has a recorded cost), requestsWithCost and requestsWithoutCost. The cost of a chat session
 *   that is also a CLI session is left out of credits: it is in the CLI figures.
 * @property {string[]} errors Breakdowns that could not be computed, with the reason; the others are still returned.
 */

/**
 * SQL for the reasoning effort of a session's latest call (all time). Store sessions use the
 * store's (session_id, id) index; the views take history rows only for sessions the store lacks.
 * @param {string} idExpr
 * @param {boolean} hasHistory
 */
function latestEffortSql(idExpr, hasHistory) {
  const store = `(SELECT ${label('x.reasoning_effort')} FROM main.assistant_usage_events x WHERE x.session_id = ${idExpr} ORDER BY x.id DESC LIMIT 1)`;
  if (!hasHistory) return store;
  return `CASE WHEN EXISTS (SELECT 1 FROM main.assistant_usage_events m WHERE m.session_id = ${idExpr}) THEN ${store}
    ELSE (SELECT ${label('x.reasoning_effort')} FROM h.extra_usage x WHERE x.session_id = ${idExpr} ORDER BY x.created_at DESC LIMIT 1) END`;
}

/**
 * A number from a dynamically typed value: numeric text counts, anything else is 0.
 * @param {unknown} v
 */
function num(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

/**
 * Nearest-rank percentile of the ascending values, or null when there are none. The median of an
 * even number of values is the mean of the middle two.
 * @param {Float64Array} sorted
 * @param {number} percent 1 to 100, whole.
 */
function percentile(sorted, percent) {
  const n = sorted.length;
  if (!n) return null;
  if (percent === 50) return (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2;
  return sorted[Math.ceil((n * percent) / 100) - 1];
}

/**
 * p50/p95 of latency and context size over the period table pe, in one scan.
 * @param {any} conn
 */
function periodPercentiles(conn) {
  /** @type {number[]} */ const d = [];
  /** @type {number[]} */ const t = [];
  /** @type {number[]} */ const i = [];
  for (const r of conn.prepare('SELECT duration_ms AS d, time_to_first_token_ms AS t, input_tokens AS i FROM pe').iterate()) {
    if (typeof r.d === 'number') d.push(r.d);
    if (typeof r.t === 'number') t.push(r.t);
    if (typeof r.i === 'number') i.push(r.i);
  }
  const sd = Float64Array.from(d).sort();
  const st = Float64Array.from(t).sort();
  const si = Float64Array.from(i).sort();
  return {
    durationP50: percentile(sd, 50), durationP95: percentile(sd, 95), ttftP95: percentile(st, 95),
    contextP50: percentile(si, 50), contextP95: percentile(si, 95),
  };
}

/**
 * Prompts of the period table pe and how many model calls each made. A prompt is a turn with a call
 * in the period, so prompts, calls and cost all cover the same time (DATA-12).
 * @param {any} conn
 */
function promptStats(conn) {
  const calls = Float64Array.from(conn.prepare('SELECT COUNT(*) AS n FROM pe WHERE session_id IS NOT NULL AND turn_index IS NOT NULL GROUP BY session_id, turn_index ORDER BY n').all(),
    (/** @type {any} */ r) => r.n);
  return { prompts: calls.length, callsPerPromptP50: percentile(calls, 50), callsPerPromptP90: percentile(calls, 90) };
}

/**
 * Time during which at least one call of the period table pe was running. Calls of sub-agents
 * overlap, so this is less than the sum of the durations (DATA-4). created_at is the end of a call.
 * @param {any} conn
 * @param {string} [filter] SQL condition on the calls.
 */
function busyMs(conn, filter = '1') {
  /** @type {Array<[number, number]>} */
  const spans = [];
  for (const r of conn.prepare(`SELECT created_at AS t, duration_ms AS d FROM pe WHERE duration_ms > 0 AND ${filter}`).iterate()) {
    const end = Date.parse(r.t);
    if (!Number.isNaN(end)) spans.push([end - num(r.d), end]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let busy = 0;
  let until = -Infinity;
  for (const [start, end] of spans) {
    if (end <= until) continue;
    busy += end - Math.max(start, until);
    until = end;
  }
  return busy;
}

/**
 * Cost split by token type from token_details_json: an array of
 * { tokenType, tokenCount, costPerBatch, batchSize } with prices in nano-AIU per batch. Entries of
 * any other shape, or with an impossible count, price or batch, are skipped (QA-13).
 * @param {any} conn
 * @param {string} filter SQL condition for the calls of the period.
 * @returns {Array<{ tokenType: string, tokens: number, credits: number }>}
 */
function tokenTypeSplit(conn, filter) {
  /** @type {Map<string, { tokenType: string, tokens: number, nano: number }>} */
  const acc = new Map();
  const stmt = conn.prepare(`SELECT token_details_json AS j FROM ev e WHERE ${filter} AND token_details_json IS NOT NULL`);
  for (const r of stmt.iterate()) {
    if (typeof r.j !== 'string') continue;
    let items;
    try {
      items = JSON.parse(r.j);
    } catch {
      continue;
    }
    if (!Array.isArray(items)) continue;
    for (const o of items) {
      if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
      const { tokenType: type, tokenCount: count, costPerBatch: price, batchSize: batch } = o;
      if (typeof type !== 'string' || !type.trim() || !Number.isSafeInteger(count) || count < 0) continue;
      if (!Number.isSafeInteger(batch) || batch < 1 || typeof price !== 'number' || price < 0 || !Number.isFinite(count * price)) continue;
      const name = type.trim();
      let e = acc.get(name);
      if (!e) acc.set(name, (e = { tokenType: name, tokens: 0, nano: 0 }));
      e.tokens += count;
      e.nano += (count * price) / batch;
    }
  }
  return [...acc.values()]
    .map((e) => ({ tokenType: e.tokenType, tokens: e.tokens, credits: e.nano / NANO_PER_CREDIT }))
    .sort((a, b) => b.credits - a.credits);
}

// An average divides two sums over the same calls: those that recorded both figures.
const GENERATING_MS = '(e.duration_ms - COALESCE(e.time_to_first_token_ms, 0))';
const SPEED_KNOWN = `e.output_tokens >= 0 AND COALESCE(e.time_to_first_token_ms, 0) >= 0 AND ${GENERATING_MS} > 0`;
const CACHE_KNOWN = 'e.input_tokens > 0 AND e.cache_read_tokens BETWEEN 0 AND e.input_tokens';
const TIMED_COST = 'e.duration_ms > 0 AND e.total_nano_aiu IS NOT NULL';
/** Calls that belong to a prompt; the others (no session or no turn) must not raise its average cost. */
const IN_PROMPT = 'e.session_id IS NOT NULL AND e.turn_index IS NOT NULL';
/** SQL for the credits of some calls, NULL unless every one of them has a price. @param {string} calls */
const completeCost = (calls) => `CASE WHEN COUNT(CASE WHEN ${calls} AND e.total_nano_aiu IS NULL THEN 1 END) = 0
          THEN SUM(CASE WHEN ${calls} THEN e.total_nano_aiu END) ${CR} END`;

/**
 * getDetails on the calling thread (the worker's entry point).
 * @param {string} dbPath
 * @param {Period} period
 * @param {string} [historyPath]
 * @param {QueryOptions} [opts]
 * @returns {Details}
 */
function detailsSync(dbPath, period, historyPath = '', opts = {}) {
  if (!Object.prototype.hasOwnProperty.call(PERIOD_LABELS, period)) throw new Error(`Unknown period: ${period}`);
  const now = new Date();
  const since = sinceExpr(period, opts.cycleStartDay, now);
  const until = untilExpr(now);
  // All time keeps every record, also those without a usable time or dated in the future.
  const inPeriod = (/** @type {string} */ time) => (period === 'all' ? '1' : `${time} BETWEEN ${since} AND ${until}`);
  const TOP = Math.min(200, Math.max(1, Math.floor(Number(opts.topN) || 15)));

  return withStore(dbPath, historyPath || '', (conn, hasHistory) => {
    /** @type {string[]} */
    const errors = [];
    const missingOptional = missingSchema(conn, OPTIONAL_STORE_SCHEMA);
    const has = (/** @type {string} */ table) => !missingOptional.some((m) => m === `table ${table}` || m.startsWith(`${table}.`));
    if (missingOptional.length) errors.push(`The session store (schema version ${schemaVersion(conn)}) lacks ${missingOptional.join(', ')}; the breakdowns that use it are empty.`);

    // The period's calls, without the large JSON column, scanned once; every breakdown reads this.
    // lt is the local time, converted once instead of in every breakdown; NULL when the call belongs to no day so far.
    conn.exec(`CREATE TEMP TABLE pe AS SELECT ${PERIOD_COLUMNS},
      CASE WHEN created_at <= ${until} THEN local_time(created_at) END AS lt FROM ev WHERE ${inPeriod('created_at')}`);

    /**
     * One breakdown. A failure costs only that breakdown, not the whole view (QA-13).
     * @param {string} name
     * @param {string | (() => Array<Record<string, any>>)} sql A statement, or a function computing the rows.
     * @returns {Array<Record<string, any>>}
     */
    const q = (name, sql) => {
      try {
        return typeof sql === 'function' ? sql() : db.plain(conn.prepare(sql).all());
      } catch (err) {
        errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
    };

    const totals = q('totals', `SELECT
        COUNT(*) AS calls,
        COALESCE(SUM(e.total_nano_aiu), 0) ${CR} AS credits,
        COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.input_tokens) AS inputTokens,
        SUM(e.output_tokens) AS outputTokens,
        SUM(e.cache_read_tokens) AS cacheReadTokens,
        SUM(e.cache_write_tokens) AS cacheWriteTokens,
        SUM(e.reasoning_tokens) AS reasoningTokens,
        SUM(CASE WHEN ${CACHE_KNOWN} THEN e.input_tokens END) AS cacheMeasuredInput,
        SUM(CASE WHEN ${CACHE_KNOWN} THEN e.cache_read_tokens END) AS cacheMeasuredReads,
        COUNT(DISTINCT e.session_id) AS sessions,
        ${completeCost('e.session_id IS NOT NULL')} AS sessionCredits,
        COUNT(CASE WHEN ${IN_PROMPT} THEN 1 END) AS promptCalls,
        ${completeCost(IN_PROMPT)} AS promptCredits,
        AVG(e.input_tokens) AS avgContext,
        MAX(e.input_tokens) AS maxContext,
        AVG(e.duration_ms) AS avgDurationMs,
        AVG(e.time_to_first_token_ms) AS avgTtftMs,
        SUM(e.duration_ms) AS totalDurationMs,
        SUM(CASE WHEN ${SPEED_KNOWN} THEN e.output_tokens END) * 1000.0 / SUM(CASE WHEN ${SPEED_KNOWN} THEN ${GENERATING_MS} END) AS outputTokensPerSec,
        SUM(CASE WHEN ${TIMED_COST} THEN e.total_nano_aiu END) ${CR} AS timedCredits,
        SUM(CASE WHEN e.initiator = 'user' THEN e.request_multiplier END) AS premiumRequests,
        COUNT(CASE WHEN e.initiator = 'user' AND e.request_multiplier IS NULL THEN 1 END) AS missingMultipliers,
        COALESCE(SUM(CASE WHEN e.initiator = 'compaction' THEN 1 END), 0) AS compactions,
        COUNT(CASE WHEN e.content_filter_triggered IN (1, '1', 'true') THEN 1 END) AS contentFilterHits,
        MIN(e.created_at) AS firstAt, MAX(e.created_at) AS lastAt
      FROM pe e`);
    const percentiles = q('percentiles', () => [periodPercentiles(conn)]);
    const prompts = q('prompts', () => [promptStats(conn)])[0] || {};
    const busy = q('busy', () => [{ ms: busyMs(conn), priced: busyMs(conn, 'total_nano_aiu IS NOT NULL') }])[0] || {};
    const coldStarts = q('coldStarts', `SELECT COUNT(*) AS calls, COALESCE(SUM(e.total_nano_aiu), 0) ${CR} AS credits
      FROM pe e WHERE e.input_tokens > 0 AND e.cache_read_tokens < e.input_tokens * 0.1`)[0];
    // Parsed here rather than with json_extract per element, which is four times slower.
    const byTokenType = q('byTokenType', () => tokenTypeSplit(conn, inPeriod('e.created_at')));
    const byInitiator = q('byInitiator', `SELECT COALESCE(e.initiator, '(unknown)') AS initiator, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits, AVG(e.input_tokens) AS avgContext
      FROM pe e GROUP BY 1 ORDER BY credits DESC`);
    const byEffort = q('byEffort', `SELECT COALESCE(e.reasoning_effort, '(none)') AS effort, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits, AVG(e.input_tokens) AS avgContext,
        SUM(e.reasoning_tokens) AS reasoningTokens
      FROM pe e GROUP BY 1 ORDER BY credits DESC`);
    const byModel = q('byModel', `SELECT COALESCE(e.model, '(unknown)') AS model, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits,
        SUM(e.input_tokens) AS inputTokens, SUM(e.cache_read_tokens) AS cacheReadTokens,
        SUM(e.output_tokens) AS outputTokens, SUM(e.reasoning_tokens) AS reasoningTokens,
        AVG(CASE WHEN e.initiator = 'user' THEN e.request_multiplier END) AS multiplier,
        COUNT(CASE WHEN e.initiator = 'user' AND e.request_multiplier IS NULL THEN 1 END) AS missingMultipliers, AVG(e.duration_ms) AS avgDurationMs
      FROM pe e GROUP BY 1 ORDER BY credits DESC`);
    const byFinish = q('byFinish', `SELECT COALESCE(e.finish_reason, '(none)') AS finishReason, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits
      FROM pe e GROUP BY 1 ORDER BY calls DESC`);
    // Bucket 0: no context size recorded, so it is not counted as "> 400K" (QA-14).
    const byContext = q('byContext', `SELECT
        CASE WHEN e.input_tokens IS NULL THEN 0 WHEN e.input_tokens < 50000 THEN 1 WHEN e.input_tokens < 100000 THEN 2
             WHEN e.input_tokens < 200000 THEN 3 WHEN e.input_tokens < 400000 THEN 4 ELSE 5 END AS bucket,
        COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits, AVG(e.total_nano_aiu) ${CR} AS avgCredits
      FROM pe e GROUP BY bucket ORDER BY bucket`);
    const byRepo = q('byRepo', `SELECT COALESCE(NULLIF(s.repository, ''), s.cwd, '(unknown)') AS repo,
        COUNT(DISTINCT e.session_id) AS sessions, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits
      FROM pe e LEFT JOIN ses s ON s.id = e.session_id
      GROUP BY repo ORDER BY credits DESC LIMIT ${TOP}`);
    const topSessions = q('topSessions', `WITH top AS (
        SELECT e.session_id AS id, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits,
               MIN(e.created_at) AS firstAt, MAX(e.created_at) AS lastAt, MAX(e.input_tokens) AS maxContext,
               COUNT(DISTINCT e.turn_index) AS prompts
        FROM pe e WHERE e.session_id IS NOT NULL GROUP BY e.session_id ORDER BY credits DESC LIMIT ${TOP})
      SELECT top.*, s.summary AS summary, s.cwd AS cwd, s.branch AS branch,
        ${has('session_files') ? `(SELECT COUNT(*) FROM main.session_files f WHERE f.session_id = top.id AND ${inPeriod(utcTime('f.first_seen_at'))})` : '0'} AS files,
        ${latestEffortSql('top.id', hasHistory)} AS effort
      FROM top LEFT JOIN ses s ON s.id = top.id ORDER BY top.credits DESC`);
    const topPrompts = q('topPrompts', `WITH top AS (
        SELECT e.session_id AS sid, e.turn_index AS turn, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits,
               MIN(e.created_at) AS firstAt, MAX(e.created_at) AS lastAt
        FROM pe e WHERE ${IN_PROMPT} GROUP BY e.session_id, e.turn_index ORDER BY credits DESC LIMIT ${TOP})
      SELECT top.*,
        (SELECT substr(trim(t.user_message, ${BLANKS}), 1, 160) FROM trn t WHERE t.session_id = top.sid AND t.turn_index = top.turn LIMIT 1) AS prompt,
        (SELECT s.cwd FROM ses s WHERE s.id = top.sid LIMIT 1) AS cwd
      FROM top ORDER BY top.credits DESC`);
    const hourly = q('hourly', `SELECT CAST(strftime('%H', e.lt) AS INT) AS hour, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits
      FROM pe e WHERE e.lt IS NOT NULL GROUP BY hour ORDER BY hour`);
    const weekday = q('weekday', `SELECT CAST(strftime('%w', e.lt) AS INT) AS weekday, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits, COUNT(DISTINCT date(e.lt)) AS days
      FROM pe e WHERE e.lt IS NOT NULL GROUP BY weekday ORDER BY weekday`);
    const daily = q('daily', `SELECT date(e.lt) AS day, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits, SUM(e.input_tokens) AS inputTokens,
        SUM(e.output_tokens) AS outputTokens, COUNT(DISTINCT e.session_id) AS sessions
      FROM pe e WHERE e.lt IS NOT NULL GROUP BY day ORDER BY day DESC LIMIT 3700`);
    // Grouped by the week's Monday, so a week across New Year stays one row (DATA-13).
    const weekly = q('weekly', `SELECT date(e.lt, 'weekday 0', '-6 days') AS week, MIN(date(e.lt)) AS fromDay,
        COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits
      FROM pe e WHERE e.lt IS NOT NULL GROUP BY 1 ORDER BY 1 DESC LIMIT 520`)
      .map((r) => ({ ...r, week: r.week ? isoWeek(new Date(`${r.week}T12:00:00`)).label : null }));
    const files = has('session_files') ? q('files', `SELECT COALESCE(f.tool_name, '(unknown)') AS tool, COUNT(*) AS files
      FROM main.session_files f WHERE ${inPeriod(utcTime('f.first_seen_at'))} GROUP BY tool ORDER BY files DESC`) : [];
    const refs = has('session_refs') ? q('refs', `SELECT r.ref_type AS refType, COUNT(*) AS count
      FROM main.session_refs r WHERE ${inPeriod(utcTime('r.created_at'))} GROUP BY refType ORDER BY count DESC`) : [];
    const monthly = q('monthly', `SELECT strftime('%Y-%m', e.lt) AS month, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.total_nano_aiu) ${CR} AS credits, COUNT(DISTINCT e.session_id) AS sessions,
        COUNT(DISTINCT date(e.lt)) AS activeDays, SUM(e.input_tokens) AS inputTokens, SUM(e.output_tokens) AS outputTokens
      FROM pe e WHERE e.lt IS NOT NULL GROUP BY month ORDER BY month DESC`);
    const vscTotals = q('vscode.totals', `SELECT COUNT(*) AS requests, COUNT(DISTINCT v.session_id) AS sessions,
        SUM(v.prompt_tokens) AS promptTokens, SUM(v.output_tokens) AS outputTokens,
        SUM(v.tool_rounds) AS toolRounds, COUNT(v.tool_rounds) AS toolRoundSamples,
        SUM(v.multiplier) AS premiumRequests, COUNT(*) - COUNT(v.multiplier) AS missingMultipliers,
        AVG(v.prompt_tokens) AS avgPrompt, AVG(v.elapsed_ms) AS avgElapsedMs, MIN(v.created_at) AS firstAt, MAX(v.created_at) AS lastAt,
        SUM(v.credits) AS credits,
        COUNT(v.credits) AS requestsWithCost, COUNT(*) - COUNT(v.credits) AS requestsWithoutCost
      FROM vsc v WHERE ${inPeriod('v.created_at')}`);
    const vscByModel = q('vscode.byModel', `SELECT COALESCE(${label('v.model')}, '(unknown)') AS model, COUNT(*) AS requests, SUM(v.prompt_tokens) AS promptTokens,
        SUM(v.output_tokens) AS outputTokens, AVG(v.multiplier) AS multiplier, SUM(v.multiplier) AS premiumRequests,
        COUNT(*) - COUNT(v.multiplier) AS missingMultipliers,
        SUM(v.credits) AS credits,
        COUNT(v.credits) AS requestsWithCost, COUNT(*) - COUNT(v.credits) AS requestsWithoutCost
      FROM vsc v WHERE ${inPeriod('v.created_at')} GROUP BY 1 ORDER BY promptTokens DESC`);
    const vscDaily = q('vscode.daily', `SELECT date(local_time(v.created_at)) AS day, COUNT(*) AS requests, SUM(v.prompt_tokens) AS promptTokens,
        SUM(v.output_tokens) AS outputTokens,
        SUM(v.credits) AS credits,
        COUNT(v.credits) AS requestsWithCost, COUNT(*) - COUNT(v.credits) AS requestsWithoutCost
      FROM vsc v WHERE v.created_at >= ${since} AND v.created_at <= ${until} GROUP BY day ORDER BY day DESC LIMIT 3700`);
    const vscByWorkspace = q('vscode.byWorkspace', `SELECT COALESCE(NULLIF(v.workspace, ''), '(unknown)') AS workspace, COUNT(*) AS requests,
        COUNT(DISTINCT v.session_id) AS sessions, SUM(v.prompt_tokens) AS promptTokens, SUM(v.output_tokens) AS outputTokens,
        SUM(v.credits) AS credits,
        COUNT(v.credits) AS requestsWithCost, COUNT(*) - COUNT(v.credits) AS requestsWithoutCost
      FROM vsc v WHERE ${inPeriod('v.created_at')} GROUP BY 1 ORDER BY promptTokens DESC LIMIT ${TOP}`);

    return {
      period,
      totals: { ...(totals[0] || {}), prompts: num(prompts.prompts), busyMs: num(busy.ms), pricedBusyMs: num(busy.priced) },
      percentiles: { ...percentiles[0], callsPerPromptP50: prompts.callsPerPromptP50 ?? null, callsPerPromptP90: prompts.callsPerPromptP90 ?? null },
      coldStarts: { calls: num(coldStarts?.calls), credits: num(coldStarts?.credits) },
      byTokenType, byInitiator, byEffort, byModel, byFinish, byContext, byRepo,
      topSessions, topPrompts, hourly, weekday, daily, weekly, files, refs, monthly,
      vscode: { totals: vscTotals[0] || {}, byModel: vscByModel, daily: vscDaily, byWorkspace: vscByWorkspace },
      errors,
    };
  });
}

/**
 * Every breakdown for the details view, scoped to a period.
 * @param {string} dbPath Absolute path to session-store.db.
 * @param {Period} period
 * @param {string} [historyPath] The extension's history database ('' when none).
 * @param {QueryOptions} [opts]
 * @returns {Promise<Details>}
 */
function getDetails(dbPath, period, historyPath = '', opts = {}) {
  return db.runTask('details', { dbPath, period, historyPath, opts: { ...opts } });
}

/**
 * @typedef {Object} QueryOptions
 * @property {number} [cycleStartDay] Billing cycle start day (1-28).
 * @property {number} [topN] Rows in the "top" tables.
 */

module.exports = {
  runQuery, getSummary, getDetails, querySync, summarySync, detailsSync, checkSchema, STORE_SCHEMA, utcTime, untilExpr, sessionId, label,
  computeStatus, toBudget, billingCycle, insights, PERIOD_LABELS, NANO_PER_CREDIT, LIVE_WINDOW_MS,
};
