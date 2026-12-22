// @ts-check
'use strict';

/**
 * Builds the extension's own history database from sources the Copilot CLI session store
 * does not cover:
 *  - Copilot CLI sessions that exist only as ~/.copilot/session-state/<id>/events.jsonl
 *    (older sessions that were never written to session-store.db). These carry exact cost.
 *  - VS Code Copilot Chat sessions (workspaceStorage/<hash>/chatSessions). These carry
 *    prompt/output tokens per request but no cost.
 * The Copilot store is only read; everything is written to a separate file, rebuilt in full.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { runQuery, SQLITE3 } = require('./usage');

const SCHEMA = `
CREATE TABLE extra_usage (
  session_id TEXT, turn_index INTEGER, model TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
  reasoning_tokens INTEGER, total_nano_aiu INTEGER, request_multiplier REAL,
  duration_ms INTEGER, time_to_first_token_ms REAL, initiator TEXT, api_endpoint TEXT,
  reasoning_effort TEXT, finish_reason TEXT, content_filter_triggered INTEGER,
  token_details_json TEXT, agent_id TEXT, created_at TEXT
);
CREATE INDEX extra_usage_created ON extra_usage(created_at);
CREATE TABLE extra_sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, branch TEXT, summary TEXT, created_at TEXT);
CREATE TABLE extra_turns (session_id TEXT, turn_index INTEGER, user_message TEXT, timestamp TEXT);
CREATE TABLE vscode_requests (
  session_id TEXT, request_id TEXT, created_at TEXT, model TEXT, details TEXT, multiplier REAL,
  prompt_tokens INTEGER, output_tokens INTEGER, tool_rounds INTEGER, elapsed_ms INTEGER,
  agent TEXT, workspace TEXT, title TEXT
);
CREATE INDEX vscode_requests_created ON vscode_requests(created_at);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
`;

// C0 control characters other than tab, line feed and carriage return. NUL in particular once let
// imported text break out of a string literal in the sqlite3 shell (SEC-1).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Renders a value as an SQL literal. Strings become hex blobs cast to text, so no quote, newline,
 * NUL or leading dot in imported text can change how the sqlite3 shell reads the script.
 * @param {unknown} v
 */
function sql(v) {
  if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  const text = String(v).replace(CONTROL_CHARS, '');
  return text ? `CAST(X'${Buffer.from(text, 'utf8').toString('hex')}' AS TEXT)` : "''";
}

/**
 * @param {string} table
 * @param {Record<string, unknown>} row
 */
function insert(table, row) {
  return `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(sql).join(', ')});`;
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
 * An ISO-8601 time from a timestamp (string or epoch ms), or null when it is not a valid date.
 * @param {unknown} t
 */
function isoOrNull(t) {
  if (t === null || t === undefined || t === '') return null;
  const d = new Date(/** @type {any} */ (t));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * Reads a JSONL file line by line, skipping lines that do not parse.
 * @param {string} file
 * @param {(obj: any) => void} onObject
 */
async function readJsonl(file, onObject) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    try {
      onObject(JSON.parse(line));
    } catch {
      // A session being written can end in a partial line.
    }
  }
}

/**
 * Usage of Copilot CLI sessions that are not in session-store.db.
 * @param {string} copilotDir
 * @param {Set<string>} knownSessions
 * @param {string[]} out SQL statements are appended here.
 */
async function importCliSessions(copilotDir, knownSessions, out) {
  const stateDir = path.join(copilotDir, 'session-state');
  if (!fs.existsSync(stateDir)) return { sessions: 0, calls: 0, skipped: 0 };
  let sessions = 0;
  let calls = 0;
  let skipped = 0;
  for (const id of fs.readdirSync(stateDir)) {
    const file = path.join(stateDir, id, 'events.jsonl');
    if (knownSessions.has(id) || !isFile(file)) continue;
    // One unreadable session must not cost the others their import (QA-7).
    /** @type {string[]} */
    const own = [];
    try {
      let turn = -1;
      /** @type {string|null} */
      let effort = null;
      /** @type {string|null} */
      let firstPrompt = null;
      /** @type {Record<string, any>|null} */
      let start = null;
      let sessionCalls = 0;
      await readJsonl(file, (ev) => {
        const d = ev.data || {};
        switch (ev.type) {
          case 'session.start':
            start = { cwd: d.context?.cwd, gitRoot: d.context?.gitRoot, branch: d.context?.branch, startTime: d.startTime };
            effort = d.reasoningEffort || effort;
            break;
          case 'session.model_change':
            effort = d.reasoningEffort || effort;
            break;
          case 'user.message': {
            turn += 1;
            const text = typeof d.content === 'string' ? d.content : '';
            if (!firstPrompt && text) firstPrompt = text;
            own.push(insert('extra_turns', { session_id: id, turn_index: turn, user_message: text.slice(0, 400), timestamp: isoOrNull(ev.timestamp) }));
            break;
          }
          case 'session.usage_record': {
            const u = d.usage || {};
            const cu = u.copilotUsage || {};
            own.push(insert('extra_usage', {
              session_id: id,
              turn_index: Math.max(turn, 0),
              model: u.model,
              input_tokens: u.inputTokens,
              output_tokens: u.outputTokens,
              cache_read_tokens: u.cacheReadTokens,
              cache_write_tokens: u.cacheWriteTokens,
              reasoning_tokens: u.reasoningTokens,
              total_nano_aiu: cu.totalNanoAiu,
              request_multiplier: u.cost,
              duration_ms: u.duration,
              time_to_first_token_ms: u.timeToFirstTokenMs,
              initiator: u.initiator,
              api_endpoint: u.apiEndpoint,
              reasoning_effort: u.reasoningEffort || effort,
              finish_reason: u.finishReason,
              content_filter_triggered: u.contentFilterTriggered ? 1 : 0,
              token_details_json: cu.tokenDetails ? JSON.stringify(cu.tokenDetails) : null,
              agent_id: d.agentId || null,
              created_at: isoOrNull(ev.timestamp),
            }));
            sessionCalls += 1;
            break;
          }
          default:
        }
      });
      if (sessionCalls === 0) continue;
      // TypeScript does not see the assignment inside the readJsonl callback and narrows start to null.
      const s = /** @type {Record<string, any>|null} */ (start) || {};
      own.push(insert('extra_sessions', {
        id,
        cwd: s.cwd || null,
        // session-store.db only fills repository for GitHub remotes and otherwise groups by cwd; match that.
        repository: null,
        branch: s.branch || null,
        summary: firstPrompt ? String(firstPrompt).slice(0, 100) : null,
        created_at: isoOrNull(s.startTime),
      }));
      out.push(...own);
      sessions += 1;
      calls += sessionCalls;
    } catch {
      skipped += 1;
    }
  }
  return { sessions, calls, skipped };
}

/**
 * A path segment of a chat-session operation: a property name or an array index. Names that reach
 * the prototype chain are refused (SEC-12).
 * @param {unknown} k
 */
function isSafeKey(k) {
  if (typeof k === 'number') return Number.isInteger(k) && k >= 0 && k < 1e6;
  return typeof k === 'string' && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
}

/**
 * Replays a VS Code chat session file: a .json snapshot, or a .jsonl log of
 * {kind 0: snapshot, kind 1: set at path k, kind 2: splice into the array at path k from index i}.
 * @param {string} file
 */
async function loadChatSession(file) {
  if (file.endsWith('.json')) return JSON.parse(fs.readFileSync(file, 'utf8'));
  /** @type {any} */
  let state = null;
  await readJsonl(file, (op) => {
    if (op.kind === 0) {
      state = op.v;
      return;
    }
    if (!state || typeof state !== 'object' || !Array.isArray(op.k) || op.k.length === 0 || op.k.length > 32) return;
    if (!op.k.every(isSafeKey)) return;
    let target = state;
    for (let i = 0; i < op.k.length - 1; i++) {
      if (target[op.k[i]] === undefined) target[op.k[i]] = typeof op.k[i + 1] === 'number' ? [] : {};
      target = target[op.k[i]];
      if (target === null || typeof target !== 'object') return;
    }
    const last = op.k[op.k.length - 1];
    if (op.kind === 1) {
      target[last] = op.v;
    } else if (op.kind === 2) {
      if (!Array.isArray(target[last])) target[last] = [];
      const arr = target[last];
      if (typeof op.i === 'number') arr.length = Math.min(arr.length, op.i);
      if (Array.isArray(op.v)) arr.push(...op.v);
    } else if (op.kind === 3) {
      delete target[last];
    }
  });
  return state;
}

/**
 * Token usage of VS Code Copilot Chat requests.
 * @param {string} vscodeUserDir e.g. ~/Library/Application Support/Code/User
 * @param {string[]} out SQL statements are appended here.
 */
async function importVscodeChat(vscodeUserDir, out) {
  /** @type {Array<{file: string, workspace: string}>} */
  const files = [];
  const wsRoot = path.join(vscodeUserDir, 'workspaceStorage');
  if (fs.existsSync(wsRoot)) {
    for (const hash of fs.readdirSync(wsRoot)) {
      const dir = path.join(wsRoot, hash, 'chatSessions');
      if (!fs.existsSync(dir)) continue;
      let workspace = '';
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(wsRoot, hash, 'workspace.json'), 'utf8'));
        workspace = decodeURIComponent(String(meta.folder || meta.workspace || '').replace(/^file:\/\//, ''));
      } catch {
        // No workspace.json: leave the folder blank.
      }
      for (const f of fs.readdirSync(dir)) if (/\.jsonl?$/.test(f)) files.push({ file: path.join(dir, f), workspace });
    }
  }
  const empty = path.join(vscodeUserDir, 'globalStorage', 'emptyWindowChatSessions');
  if (fs.existsSync(empty)) {
    for (const f of fs.readdirSync(empty)) if (/\.jsonl?$/.test(f)) files.push({ file: path.join(empty, f), workspace: '(no folder)' });
  }

  let requests = 0;
  let sessions = 0;
  let skipped = 0;
  for (const { file, workspace } of files) {
    let state;
    try {
      if (!isFile(file)) continue;
      state = await loadChatSession(file);
    } catch {
      skipped += 1;
      continue;
    }
    const reqs = Array.isArray(state?.requests) ? state.requests : [];
    let counted = 0;
    for (const r of reqs) {
      const m = r?.result?.metadata || {};
      if (m.promptTokens === undefined && m.outputTokens === undefined) continue;
      try {
        const details = r?.result?.details || null;
        const mult = details ? /([\d.]+)x\s*$/.exec(String(details)) : null;
        out.push(insert('vscode_requests', {
          session_id: state.sessionId || path.basename(file),
          request_id: r.requestId || null,
          created_at: isoOrNull(r.timestamp),
          model: m.resolvedModel || r.modelId || null,
          details,
          multiplier: mult ? Number(mult[1]) : null,
          prompt_tokens: m.promptTokens ?? null,
          output_tokens: m.outputTokens ?? null,
          tool_rounds: Array.isArray(m.toolCallRounds) ? m.toolCallRounds.length : null,
          elapsed_ms: r?.result?.timings?.totalElapsed ?? r.elapsedMs ?? null,
          agent: m.agentId || null,
          workspace,
          title: state.customTitle || null,
        }));
        counted += 1;
      } catch {
        skipped += 1;
      }
    }
    if (counted) {
      sessions += 1;
      requests += counted;
    }
  }
  return { sessions, requests, skipped };
}

/**
 * @param {string} dbFile
 * @param {string} script
 */
function execScript(dbFile, script) {
  return new Promise((resolve, reject) => {
    // -safe refuses .shell, .system, .load and file functions; -bail stops at the first error.
    const p = spawn(SQLITE3, ['-safe', '-bail', dbFile], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c) => { err += c; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 && !err ? resolve(undefined) : reject(new Error(err || `sqlite3 exited ${code}`))));
    p.stdin.end(script);
  });
}

/**
 * Removes temp files that an earlier, interrupted build (any process) left next to the output.
 * @param {string} outPath
 */
function removeStaleTemps(outPath) {
  const dir = path.dirname(outPath);
  const prefix = `${path.basename(outPath)}.`;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const file = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > 10 * 60 * 1000) fs.rmSync(file, { force: true });
    } catch {
      // Gone already.
    }
  }
}

/**
 * @typedef {Object} HistoryStats
 * @property {number} cliSessions Older CLI sessions imported from events.jsonl.
 * @property {number} cliCalls
 * @property {number} vscodeSessions
 * @property {number} vscodeRequests
 * @property {number} skipped Sessions or requests that could not be read and were left out.
 * @property {string} builtAt
 */

/**
 * Rebuilds the history database in full and swaps it in atomically.
 * @param {{ dbPath: string, copilotDir: string, outPath: string, vscodeUserDir?: string }} opts
 * @returns {Promise<HistoryStats>}
 */
async function buildHistory(opts) {
  const vscodeUserDir = opts.vscodeUserDir || path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User');
  const known = new Set(
    fs.existsSync(opts.dbPath)
      ? (await runQuery(opts.dbPath, 'SELECT DISTINCT session_id AS id FROM assistant_usage_events')).map((r) => r.id)
      : []
  );

  /** @type {string[]} */
  const stmts = [];
  const cli = await importCliSessions(opts.copilotDir, known, stmts);
  const vsc = await importVscodeChat(vscodeUserDir, stmts);
  const builtAt = new Date().toISOString();
  /** @type {HistoryStats} */
  const stats = { cliSessions: cli.sessions, cliCalls: cli.calls, vscodeSessions: vsc.sessions, vscodeRequests: vsc.requests, skipped: cli.skipped + vsc.skipped, builtAt };
  stmts.push(insert('meta', { key: 'stats', value: JSON.stringify(stats) }));

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  removeStaleTemps(opts.outPath);
  const tmp = `${opts.outPath}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  try {
    await execScript(tmp, `PRAGMA journal_mode = OFF;\n${SCHEMA}\nBEGIN;\n${stmts.join('\n')}\nCOMMIT;\n`);
    fs.renameSync(tmp, opts.outPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return stats;
}

module.exports = { buildHistory, loadChatSession, sql };
