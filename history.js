// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Builds the extension's own history database from sources the Copilot CLI session store
 * does not cover:
 *  - Copilot CLI sessions that exist only as ~/.copilot/session-state/<id>/events.jsonl
 *    (older sessions that were never written to session-store.db). These carry exact cost.
 *  - VS Code Copilot Chat sessions (workspaceStorage/<hash>/chatSessions). These carry
 *    prompt/output tokens per request and, since June 2026, its cost in AI credits.
 * The Copilot store is only read; everything is written to a separate file, rebuilt in full with
 * node:sqlite prepared statements (every value is a bound parameter, so imported text can never
 * change a statement: SEC-1). buildHistory runs on the database worker thread.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');
const db = require('./db');
const paths = require('./paths');

// No text of a prompt or answer is stored (SEC-10): sessions in Copilot's own store show theirs from there.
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
CREATE INDEX extra_usage_session ON extra_usage(session_id);
CREATE TABLE extra_sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, branch TEXT, created_at TEXT);
CREATE TABLE extra_turns (session_id TEXT, turn_index INTEGER, timestamp TEXT);
CREATE INDEX extra_turns_session ON extra_turns(session_id, turn_index);
CREATE TABLE vscode_requests (
  session_id TEXT, request_id TEXT, created_at TEXT, model TEXT, details TEXT, multiplier REAL,
  prompt_tokens INTEGER, output_tokens INTEGER, tool_rounds INTEGER, elapsed_ms INTEGER,
  agent TEXT, workspace TEXT, title TEXT, credits REAL
);
CREATE INDEX vscode_requests_created ON vscode_requests(created_at);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
`;

// C0 control characters other than tab, line feed and carriage return. Values are bound, so they
// are no risk to the database; they are dropped because SQLite's text functions stop at NUL and
// the details view has no use for them.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** @typedef {{ table: string, row: Record<string, unknown> }} Row */

/**
 * A value as it is stored: strings without control characters, numbers only when finite.
 * @param {unknown} v
 */
function clean(v) {
  if (typeof v === 'string') return v.replace(CONTROL_CHARS, '');
  if (typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined) return db.bindable(v);
  // Imported JSON can hold anything where a scalar is expected; keep it as text.
  return db.bindable(typeof v === 'object' ? v : String(v));
}

/**
 * @param {string} table
 * @param {Record<string, unknown>} row
 * @returns {Row}
 */
function insert(table, row) {
  return { table, row };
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
  if (typeof t !== 'number' && typeof t !== 'string') return null;
  if (typeof t === 'string') {
    // Date reads "12" as a month and rolls 31 April over to 1 May; neither is what was recorded.
    // A bare year and month would become the first of that month.
    if (/^\s*[+-]?[\d.]+\s*$/.test(t) || /^\s*\d{4}[-/]\d{1,2}\s*$/.test(t)) return null;
    const day = /^\s*(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?!\d)/.exec(t);
    if (day) {
      const [y, m, d] = [day[1], day[3], day[4]].map(Number);
      const midnight = new Date(0);
      midnight.setUTCFullYear(y, m - 1, d);
      if (midnight.getUTCFullYear() !== y || midnight.getUTCMonth() !== m - 1 || midnight.getUTCDate() !== d) return null;
    }
  }
  const d = new Date(t);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * The time to store: null for one in the future, which would count in every current period. A
 * later rebuild stores it once it has passed.
 * @param {string|null|undefined} iso From isoOrNull.
 */
function pastOrNull(iso) {
  return iso && Date.parse(iso) <= Date.now() ? iso : null;
}

/**
 * A recorded amount: a number, or its plain decimal text, that is not negative. Anything else is
 * unknown; SQLite would read "3bad" as 3 and let a negative amount lower a total.
 * @param {unknown} v
 */
function measurement(v) {
  const n = typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/** @param {unknown} v A token count: a whole measurement. */
function tokenCount(v) {
  const n = measurement(v);
  return Number.isSafeInteger(n) ? n : null;
}

/** A model name without the blanks around it, or null when it is none. @param {unknown} v */
function modelLabel(v) {
  return typeof v === 'string' ? v.trim() || null : null;
}

/**
 * A recorded reasoning effort. Only one that is left out inherits the session's; null, a blank or
 * anything but text means that none is set.
 * @param {unknown} v
 * @param {string|null} inherited
 */
function effortOf(v, inherited) {
  if (v === undefined) return inherited;
  return typeof v === 'string' ? v.trim() || null : null;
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

/** @typedef {{ row: Record<string, unknown>, ids: unknown[] }} Call A usage row and the request ids it was reported under. */

/**
 * The usage row of a session.compaction_complete event, or null when it reports no usage. The
 * columns match the rows the Copilot store itself writes for a compaction.
 * @param {string} sessionId
 * @param {number} turn
 * @param {any} ev
 * @returns {Call|null}
 */
function compactionCall(sessionId, turn, ev) {
  const d = ev.data || {};
  const u = d.compactionTokensUsed;
  if (!u || typeof u !== 'object') return null;
  const cu = u.copilotUsage || {};
  if ([cu.totalNanoAiu, u.inputTokens, u.outputTokens].every((v) => measurement(v) === null)) return null;
  return {
    ids: [d.requestId, d.serviceRequestId],
    row: {
      session_id: sessionId,
      turn_index: turn < 0 ? null : turn,
      model: modelLabel(u.model),
      input_tokens: tokenCount(u.inputTokens),
      output_tokens: tokenCount(u.outputTokens),
      cache_read_tokens: tokenCount(u.cacheReadTokens),
      cache_write_tokens: tokenCount(u.cacheWriteTokens),
      total_nano_aiu: measurement(cu.totalNanoAiu),
      duration_ms: measurement(u.duration),
      initiator: 'compaction',
      token_details_json: cu.tokenDetails ? JSON.stringify(cu.tokenDetails) : null,
      agent_id: ev.agentId || d.agentId || null,
      created_at: pastOrNull(isoOrNull(ev.timestamp)),
    },
  };
}

/**
 * Adds the compactions to a session's calls. One that also has a usage record (same request id,
 * or the same cost and token counts) stays a single call: the record is kept, as a compaction.
 * @param {Call[]} calls
 * @param {Call[]} compactions
 */
function mergeCompactions(calls, compactions) {
  /** @type {Set<Call>} */
  const taken = new Set();
  /** @type {Call[]} */
  const added = [];
  for (const c of compactions) {
    const free = calls.filter((r) => !taken.has(r));
    const record = free.find((r) => r.ids.some((id) => id && c.ids.includes(id)))
      || free.find((r) => ['total_nano_aiu', 'input_tokens', 'output_tokens'].every((k) => r.row[k] === c.row[k]));
    if (record) {
      taken.add(record);
      record.row.initiator = 'compaction';
    } else {
      added.push(c);
    }
  }
  return [...calls, ...added];
}

/**
 * Usage of Copilot CLI sessions that are not in session-store.db.
 * @param {string} copilotDir
 * @param {Set<string>} knownSessions
 * @param {Row[]} out Rows are appended here.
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
    // A folder name with control characters is no Copilot session id. clean() would strip them,
    // so two such folders could collide on one id: leave them out instead.
    if (id.replace(CONTROL_CHARS, '') !== id) {
      skipped += 1;
      continue;
    }
    // One unreadable session must not cost the others their import (QA-7).
    /** @type {Row[]} */
    const own = [];
    try {
      let turn = -1;
      /** @type {string|null} */
      let effort = null;
      /** @type {string|null} */
      /** @type {Record<string, any>|null} */
      let start = null;
      /** @type {Call[]} */
      const records = [];
      /** @type {Call[]} */
      const compactions = [];
      /** @type {Set<string>} */
      const seen = new Set();
      await readJsonl(file, (ev) => {
        // An event written to the log twice is one event (DATA-8).
        if (typeof ev.id === 'string' && ev.id) {
          if (seen.has(ev.id)) return;
          seen.add(ev.id);
        }
        const d = ev.data || {};
        switch (ev.type) {
          case 'session.start':
            start = { cwd: d.context?.cwd, gitRoot: d.context?.gitRoot, branch: d.context?.branch, startTime: d.startTime };
            effort = effortOf(d.reasoningEffort, null);
            break;
          case 'session.model_change':
            effort = effortOf(d.reasoningEffort, effort);
            break;
          case 'user.message': {
            // A prompt sent to a sub-agent belongs to the user's current turn (DATA-6).
            if (ev.agentId || d.agentId) break;
            turn += 1;
            own.push(insert('extra_turns', { session_id: id, turn_index: turn, timestamp: pastOrNull(isoOrNull(ev.timestamp)) }));
            break;
          }
          case 'session.usage_record': {
            const u = d.usage || {};
            const cu = u.copilotUsage || {};
            records.push({ ids: [u.serviceRequestId, u.providerCallId, u.apiCallId], row: {
              session_id: id,
              turn_index: turn < 0 ? null : turn,
              model: modelLabel(u.model),
              input_tokens: tokenCount(u.inputTokens),
              output_tokens: tokenCount(u.outputTokens),
              cache_read_tokens: tokenCount(u.cacheReadTokens),
              cache_write_tokens: tokenCount(u.cacheWriteTokens),
              reasoning_tokens: tokenCount(u.reasoningTokens),
              total_nano_aiu: measurement(cu.totalNanoAiu),
              request_multiplier: measurement(u.cost),
              duration_ms: measurement(u.duration),
              time_to_first_token_ms: measurement(u.timeToFirstTokenMs),
              initiator: u.initiator,
              api_endpoint: u.apiEndpoint,
              reasoning_effort: effortOf(u.reasoningEffort, effort),
              finish_reason: u.finishReason,
              content_filter_triggered: [true, 1, 'true', '1'].includes(u.contentFilterTriggered) ? 1 : 0,
              token_details_json: cu.tokenDetails ? JSON.stringify(cu.tokenDetails) : null,
              agent_id: ev.agentId || d.agentId || null,
              created_at: pastOrNull(isoOrNull(ev.timestamp)),
            } });
            break;
          }
          case 'session.compaction_complete': {
            const c = compactionCall(id, turn, ev);
            if (c) compactions.push(c);
            break;
          }
          default:
        }
      });
      const merged = mergeCompactions(records, compactions);
      if (merged.length === 0) continue;
      own.push(...merged.map((c) => insert('extra_usage', c.row)));
      // TypeScript does not see the assignment inside the readJsonl callback and narrows start to null.
      const s = /** @type {Record<string, any>|null} */ (start) || {};
      own.push(insert('extra_sessions', {
        id,
        cwd: s.cwd || null,
        // session-store.db only fills repository for GitHub remotes and otherwise groups by cwd; match that.
        repository: null,
        branch: s.branch || null,
        created_at: pastOrNull(isoOrNull(s.startTime)),
      }));
      out.push(...own);
      sessions += 1;
      calls += merged.length;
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
      if (op.v && typeof op.v === 'object' && !Array.isArray(op.v)) state = op.v;
      return;
    }
    // An edit is checked in full before it changes anything: half of a malformed one can cut off
    // measured requests.
    if (!state || ![1, 2, 3].includes(op.kind) || !Array.isArray(op.k) || op.k.length === 0 || op.k.length > 32) return;
    if (!op.k.every(isSafeKey)) return;
    if (op.kind === 1 && !Object.hasOwn(op, 'v')) return;
    // Without an index the values are appended; without values the array is only cut.
    if (op.kind === 2 && ((op.v !== undefined && !Array.isArray(op.v)) || (op.i !== undefined && !(Number.isSafeInteger(op.i) && op.i >= 0)))) return;
    let target = state;
    // An array has entries only: setting its "length" would cut off measured requests.
    const isEntry = (/** @type {any} */ of, /** @type {string|number} */ k) => !Array.isArray(of) || (/^(0|[1-9]\d*)$/.test(String(k)) && Number(k) < 1e6);
    for (let i = 0; i < op.k.length - 1; i++) {
      if (!isEntry(target, op.k[i])) return;
      if (!Object.hasOwn(target, op.k[i])) {
        if (op.kind === 3) return;
        target[op.k[i]] = typeof op.k[i + 1] === 'number' ? [] : {};
      }
      target = target[op.k[i]];
      if (target === null || typeof target !== 'object') return;
    }
    const last = op.k[op.k.length - 1];
    if (!isEntry(target, last)) return;
    if (op.kind === 1) {
      target[last] = op.v;
    } else if (op.kind === 2) {
      if (!Object.hasOwn(target, last) || !Array.isArray(target[last])) target[last] = [];
      const arr = target[last];
      if (op.i !== undefined) arr.length = Math.min(arr.length, op.i);
      // Not push(...op.v): a long list exceeds the engine's argument limit after the cut above.
      for (const item of op.v || []) arr.push(item);
    } else if (op.kind === 3) {
      delete target[last];
    }
  });
  return state;
}

// "model • 19.0 credits": the amount is a whole field of its own, with "," only between groups of
// three digits. Anything else ("1,5 credits", "-3 credits", "about 5 credits") is not guessed at.
const CREDITS_TEXT = /(?:^|•)\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s+credits?\s*$/i;

/**
 * The cost of a VS Code Chat request in AI credits, or null when none is recorded: the amount in
 * the details text, else the number VS Code keeps in copilotCredits (some requests have only that).
 * @param {any} r
 * @returns {number|null}
 */
function chatCredits(r) {
  const details = r?.result?.details;
  const m = typeof details === 'string' ? CREDITS_TEXT.exec(details) : null;
  if (m) return Number(m[1].replace(/,/g, '') + (m[2] || ''));
  const n = r?.copilotCredits;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Whether a request was copied into its chat by "Fork Conversation". VS Code gives the copies new
 * ids and the time of the fork, both as start and as completion; a real request takes time.
 * Its cost was already counted in the original chat.
 * @param {any} r
 */
function isForkedCopy(r) {
  return typeof r?.timestamp === 'number' && r.modelState?.completedAt === r.timestamp;
}

/**
 * Every VS Code Chat session file with the folder of its workspace, journals (.jsonl) before the
 * older snapshots (.json): mergeChats lets the first file decide. A folder that cannot be read does
 * not cost the others their files.
 * @param {string} vscodeUserDir e.g. %APPDATA%\Code\User or ~/.config/Code/User
 * @param {(err: unknown) => void} [onUnreadable] Called once per unreadable folder.
 */
function listChatFiles(vscodeUserDir, onUnreadable = () => {}) {
  /** @type {Array<{file: string, workspace: string}>} */
  const files = [];
  /** @param {string} dir @returns {string[]} */
  const list = (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') onUnreadable(err);
      return [];
    }
  };
  const wsRoot = path.join(vscodeUserDir, 'workspaceStorage');
  for (const hash of list(wsRoot)) {
    const dir = path.join(wsRoot, hash, 'chatSessions');
    const names = list(dir).filter((f) => /\.jsonl?$/.test(f));
    if (!names.length) continue;
    let workspace = '';
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(wsRoot, hash, 'workspace.json'), 'utf8'));
      workspace = paths.uriToPath(meta.folder || meta.workspace || '');
    } catch {
      // No workspace.json: leave the folder blank.
    }
    for (const f of names) files.push({ file: path.join(dir, f), workspace });
  }
  const empty = path.join(vscodeUserDir, 'globalStorage', 'emptyWindowChatSessions');
  for (const f of list(empty)) if (/\.jsonl?$/.test(f)) files.push({ file: path.join(empty, f), workspace: '(no folder)' });
  return files.sort((a, b) => Number(b.file.endsWith('.jsonl')) - Number(a.file.endsWith('.jsonl')));
}

/** @param {unknown} v A session or request id that can identify something, or null. */
function chatId(v) {
  return typeof v === 'string' && v.trim() ? v : null;
}

// Only a multiplier that stands alone is one: not the end of a model name, of "-3x" or of "1.2.3x".
const MULTIPLIER_TEXT = /(?:^|[\s•·])(\d+(?:\.\d+)?|\.\d+)[x×]\s*$/;

/**
 * The requests of one chat session file, as vscode_requests rows by a key that is the same in every
 * file that holds the request. chat-live.js uses the same rows, so that both give the same amounts.
 * created_at is undefined when no time is recorded and null when the recorded one is not valid.
 * @param {any} state From loadChatSession.
 * @param {string} file
 * @param {string} [workspace]
 * @returns {Array<[string, Record<string, any>]>}
 */
function chatRows(state, file, workspace = '') {
  const named = chatId(state?.sessionId);
  // Without an id of its own a chat is told apart by its path: file names repeat across workspaces.
  // An id with control characters would be stored without them and could equal another one.
  const session = named && clean(named) === named ? named
    : `anonymous:${crypto.createHash('sha256').update(file.replace(/\.jsonl?$/, '')).digest('hex').slice(0, 16)}`;
  /** @type {Map<string, number>} */
  const repeats = new Map();
  /** @type {Array<[string, Record<string, any>]>} */
  const rows = [];
  for (const r of Array.isArray(state?.requests) ? state.requests : []) {
    if (!r || typeof r !== 'object' || isForkedCopy(r)) continue;
    const m = r.result?.metadata || {};
    const id = chatId(r.requestId);
    let key = JSON.stringify([session, id ?? r.timestamp ?? null]);
    if (!id) {
      // Equal requests without an id are separate calls: number them.
      const n = repeats.get(key) || 0;
      repeats.set(key, n + 1);
      if (n) key = JSON.stringify([session, r.timestamp ?? null, n]);
    }
    const details = r.result?.details || null;
    const mult = typeof details === 'string' ? MULTIPLIER_TEXT.exec(details) : null;
    rows.push([key, {
      session_id: session,
      request_id: id,
      created_at: r.timestamp === null || r.timestamp === undefined ? undefined : isoOrNull(r.timestamp),
      model: modelLabel(m.resolvedModel) ?? modelLabel(r.modelId),
      details,
      multiplier: mult ? measurement(Number(mult[1])) : null,
      prompt_tokens: tokenCount(m.promptTokens),
      output_tokens: tokenCount(m.outputTokens),
      tool_rounds: Array.isArray(m.toolCallRounds) ? Object.keys(m.toolCallRounds).length : null,
      elapsed_ms: measurement(r.result?.timings?.totalElapsed) ?? measurement(r.elapsedMs),
      agent: m.agentId || null,
      workspace,
      credits: chatCredits(r),
    }]);
  }
  return rows;
}

/**
 * Whether a request has usage to count. Some, failed ones among them, have a cost but no tokens.
 * @param {Record<string, any>} row
 */
const isMeasured = (row) => row.prompt_tokens !== null || row.output_tokens !== null || row.credits !== null;

/**
 * One row per request from the rows of all chat files. A chat can be in several: a snapshot next to
 * its journal, or an empty window and the folder it was moved to. The first file decides and the
 * others fill in what it lacks. Requests without any usage are left out.
 * @param {Array<Array<[string, Record<string, any>]>>} files From chatRows, in the order of listChatFiles.
 * @returns {Map<string, Record<string, any>>}
 */
function mergeChats(files) {
  /** @type {Map<string, Record<string, any>>} */
  const merged = new Map();
  for (const [key, row] of files.flat()) {
    const first = merged.get(key);
    if (!first) {
      merged.set(key, { ...row });
      continue;
    }
    // A retry can reuse the id on another model, at another time.
    const sameModel = first.model === null || row.model === null || first.model === row.model;
    if (!isMeasured(first)) {
      const createdAt = first.created_at === undefined || (!sameModel && isMeasured(row)) ? row.created_at : first.created_at;
      if (first.created_at === undefined || isMeasured(row)) Object.assign(first, row, { created_at: createdAt });
      continue;
    }
    if (sameModel && first.created_at === undefined) first.created_at = row.created_at;
    // What was charged was spent, whichever model answered in the end.
    first.credits ??= row.credits;
    // Everything else describes the answer of one model.
    if (!sameModel) continue;
    first.prompt_tokens ??= row.prompt_tokens;
    first.output_tokens ??= row.output_tokens;
    first.model ??= row.model;
    if (first.model !== row.model) continue;
    first.elapsed_ms ??= row.elapsed_ms;
    first.tool_rounds ??= row.tool_rounds;
    if (first.details === null) Object.assign(first, { details: row.details, multiplier: row.multiplier });
  }
  for (const [key, row] of merged) if (!isMeasured(row)) merged.delete(key);
  return merged;
}

/**
 * Token usage and cost of VS Code Copilot Chat requests.
 * @param {string} vscodeUserDir
 * @param {Row[]} out Rows are appended here.
 */
async function importVscodeChat(vscodeUserDir, out) {
  let skipped = 0;
  /** @type {Array<Array<[string, Record<string, any>]>>} */
  const files = [];
  for (const { file, workspace } of listChatFiles(vscodeUserDir, () => { skipped += 1; })) {
    try {
      if (isFile(file)) files.push(chatRows(await loadChatSession(file), file, workspace));
    } catch {
      skipped += 1;
    }
  }
  const rows = [...mergeChats(files).values()];
  for (const row of rows) out.push(insert('vscode_requests', { ...row, created_at: pastOrNull(row.created_at) }));
  return { sessions: new Set(rows.map((r) => r.session_id)).size, requests: rows.length, skipped };
}

/**
 * Writes the rows to a new database file with prepared statements in one transaction. A row
 * that SQLite refuses is left out and counted; it does not cost the others their import (QA-7).
 * @param {string} file
 * @param {Row[]} rows
 * @param {(skipped: number) => Row} finalRow Written last, once the number of refused rows is known.
 * @returns {number} Rows left out.
 */
function writeDatabase(file, rows, finalRow) {
  const conn = db.openWritable(file);
  try {
    // It holds prompt text, and home folders are readable by other users on some systems.
    fs.chmodSync(file, 0o600);
    conn.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
    conn.exec(SCHEMA);
    /** @type {Map<string, any>} */
    const statements = new Map();
    /** @param {Row} r */
    const run = (r) => {
      const columns = Object.keys(r.row);
      const key = `${r.table}(${columns.join(',')})`;
      let stmt = statements.get(key);
      if (!stmt) {
        // Table and column names come from this file, never from imported data.
        stmt = conn.prepare(`INSERT INTO ${r.table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
        statements.set(key, stmt);
      }
      stmt.run(...columns.map((c) => clean(r.row[c])));
    };
    let skipped = 0;
    conn.exec('BEGIN');
    for (const r of rows) {
      try {
        run(r);
      } catch {
        skipped += 1;
      }
    }
    run(finalRow(skipped));
    conn.exec('COMMIT');
    return skipped;
  } finally {
    conn.close();
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Moves the new file over the old one. On Windows a rename onto a file another process has open
 * (a reader in a second VS Code window) fails for a moment; retry for a few seconds.
 * @param {string} from
 * @param {string} to
 */
async function replaceFile(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (attempt >= 15 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      await sleep(200);
    }
  }
}

/**
 * Session ids that already have usage rows in the store.
 * @param {string} dbPath
 * @returns {Set<string>}
 */
function knownSessions(dbPath) {
  if (!isFile(dbPath)) return new Set();
  let conn;
  try {
    conn = db.openReadOnly(dbPath);
    return new Set(conn.prepare('SELECT DISTINCT session_id AS id FROM assistant_usage_events').all().map((/** @type {any} */ r) => r.id));
  } catch {
    // An unreadable store: import everything; the views still prefer the store's rows (usage.js).
    return new Set();
  } finally {
    if (conn) conn.close();
  }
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
 * @typedef {Object} HistoryOptions
 * @property {string} dbPath The Copilot CLI session store.
 * @property {string} copilotDir The Copilot CLI directory (holds session-state/).
 * @property {string} outPath The history database to write.
 * @property {string} [vscodeUserDir] The running VS Code product's User directory (paths.userDirFromGlobalStorage).
 */

/**
 * buildHistory on the calling thread (the worker's entry point).
 * @param {HistoryOptions} opts
 * @returns {Promise<HistoryStats>}
 */
async function buildHistoryInline(opts) {
  const vscodeUserDir = opts.vscodeUserDir || paths.vscodeUserDir();
  const known = knownSessions(opts.dbPath);

  /** @type {Row[]} */
  const rows = [];
  const cli = await importCliSessions(opts.copilotDir, known, rows);
  const vsc = await importVscodeChat(vscodeUserDir, rows);
  /** @type {HistoryStats} */
  const stats = { cliSessions: cli.sessions, cliCalls: cli.calls, vscodeSessions: vsc.sessions, vscodeRequests: vsc.requests, skipped: cli.skipped + vsc.skipped, builtAt: new Date().toISOString() };

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  removeStaleTemps(opts.outPath);
  // After a change of the store setting this file is still about the old store until it is rebuilt.
  rows.push(insert('meta', { key: 'cliStore', value: path.resolve(opts.dbPath) }));
  const tmp = `${opts.outPath}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    writeDatabase(tmp, rows, (refused) => {
      stats.skipped += refused;
      return insert('meta', { key: 'stats', value: JSON.stringify(stats) });
    });
    await replaceFile(tmp, opts.outPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return stats;
}

/**
 * Rebuilds the history database in full and swaps it in atomically, on the database worker thread.
 * @param {HistoryOptions} opts
 * @returns {Promise<HistoryStats>}
 */
function buildHistory(opts) {
  return db.runTask('history', { ...opts });
}

module.exports = { buildHistory, buildHistoryInline, loadChatSession, listChatFiles, chatRows, mergeChats };
