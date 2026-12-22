'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');

/** Scratch directories of this test process, removed when it exits. */
const scratch = new Set();
process.on('exit', () => {
  // A detached stub (a background notification) may still be writing, and Windows refuses to delete
  // a file that is open: retry briefly. A leftover temp folder is no reason to fail the test file.
  for (const dir of scratch) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch (err) {
      console.warn(`Could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
});

/** A fresh temp directory, removed when the process exits. */
function tempDir(prefix = 'spend-guard-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.add(dir);
  return dir;
}

// ---------------------------------------------------------------------------------------------
// Fixture databases through node:sqlite (no sqlite3 binary needed, so these run on every platform).

/** @param {string} file */
function openDb(file) {
  return require('../db').openWritable(file);
}

/**
 * Runs SQL statements against a database file (created when missing).
 * @param {string} file
 * @param {string} sql
 */
function sqlite(file, sql) {
  const conn = openDb(file);
  try {
    conn.exec(sql);
  } finally {
    conn.close();
  }
}

/**
 * Rows of a SELECT against a database file, as plain objects.
 * @param {string} file
 * @param {string} sql
 * @param {...any} params
 */
function query(file, sql, ...params) {
  const conn = require('../db').openReadOnly(file);
  try {
    return conn.prepare(sql).all(...params).map((/** @type {any} */ r) => ({ ...r }));
  } finally {
    conn.close();
  }
}

/** The tables and columns of a Copilot CLI session store (schema version 11) that the extension reads. */
const STORE_TABLES = `
CREATE TABLE schema_version (version INTEGER NOT NULL);
INSERT INTO schema_version VALUES (11);
CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, host_type TEXT, branch TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL, user_message TEXT, assistant_response TEXT, timestamp TEXT, UNIQUE(session_id, turn_index));
CREATE INDEX idx_turns_session ON turns(session_id);
CREATE TABLE assistant_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER, agent_id TEXT, parent_tool_call_id TEXT,
  model TEXT, copilot_usage_model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
  cache_write_tokens INTEGER, reasoning_tokens INTEGER, total_nano_aiu INTEGER, request_multiplier REAL, duration_ms INTEGER,
  time_to_first_token_ms INTEGER, output_ttft_ms REAL, inter_token_latency_ms INTEGER, initiator TEXT, api_endpoint TEXT,
  reasoning_effort TEXT, finish_reason TEXT, content_filter_triggered INTEGER, token_details_json TEXT, created_at TEXT, event_id TEXT
);
CREATE INDEX idx_assistant_usage_events_session ON assistant_usage_events(session_id, id);
CREATE TABLE session_files (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, file_path TEXT, tool_name TEXT, turn_index INTEGER, first_seen_at TEXT);
CREATE TABLE session_refs (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ref_type TEXT, ref_value TEXT, turn_index INTEGER, created_at TEXT);
`;

/**
 * @typedef {Object} StoreFixture
 * @property {Array<Record<string, any>>} [events] assistant_usage_events rows; `credits` is converted to total_nano_aiu.
 * @property {Array<Record<string, any>>} [sessions]
 * @property {Array<Record<string, any>>} [turns]
 * @property {Array<Record<string, any>>} [files]
 * @property {Array<Record<string, any>>} [refs]
 * @property {string} [schema] Replaces the default schema (for schema-guard tests).
 */

/**
 * Writes rows with bound parameters.
 * @param {any} conn
 * @param {string} table
 * @param {Array<Record<string, any>>} rows
 */
function insertRows(conn, table, rows) {
  for (const row of rows) {
    const cols = Object.keys(row);
    conn.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...cols.map((c) => (row[c] === undefined ? null : row[c])));
  }
}

/**
 * A session-store.db in `dir` with the given rows.
 * @param {string} dir
 * @param {StoreFixture} [f]
 * @returns {string} The database path.
 */
function createStore(dir, f = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session-store.db');
  const conn = openDb(file);
  try {
    conn.exec(f.schema || STORE_TABLES);
    const now = new Date().toISOString();
    insertRows(conn, 'assistant_usage_events', (f.events || []).map((e) => {
      const { credits, ...rest } = e;
      return { model: 'm', created_at: now, ...(credits === undefined ? {} : { total_nano_aiu: Math.round(credits * 1e9) }), ...rest };
    }));
    insertRows(conn, 'sessions', f.sessions || []);
    insertRows(conn, 'turns', f.turns || []);
    insertRows(conn, 'session_files', f.files || []);
    insertRows(conn, 'session_refs', f.refs || []);
  } finally {
    conn.close();
  }
  return file;
}

/**
 * Writes a Copilot CLI session-state/<id>/events.jsonl.
 * @param {string} copilotDir
 * @param {string} id
 * @param {Array<object|string>} events Objects are written as JSON lines, strings as they are.
 */
function writeSessionEvents(copilotDir, id, events) {
  const d = path.join(copilotDir, 'session-state', id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'events.jsonl'), events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
}

/**
 * An events.jsonl usage record.
 * @param {number} credits
 * @param {Record<string, any>} [usage] Extra fields of data.usage.
 * @param {string} [timestamp]
 */
function usageRecord(credits, usage = {}, timestamp = new Date().toISOString()) {
  return { type: 'session.usage_record', timestamp, data: { usage: { model: 'm', inputTokens: 1000, copilotUsage: { totalNanoAiu: Math.round(credits * 1e9) }, ...usage } } };
}

/**
 * The hook harness lives in hook-helpers.js (it needs this module); these forward to it so tests
 * can take everything from here.
 * @param {Parameters<typeof import('./hook-helpers').hookHome>} args
 */
function hookHome(...args) {
  return require('./hook-helpers').hookHome(...args);
}
/** @param {string} stdout */
function decision(stdout) {
  return require('./hook-helpers').decision(stdout);
}

module.exports = {
  ROOT, tempDir,
  openDb, sqlite, query, createStore, insertRows, writeSessionEvents, usageRecord, STORE_TABLES,
  hookHome, decision,
};
