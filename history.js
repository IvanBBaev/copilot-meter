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
const { pipeline } = require('node:stream/promises');
const { runQuery } = require('./usage');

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

/** @param {unknown} v */
function sql(v) {
  // Structured columns are serialized explicitly. Malformed objects in scalar
  // fields must not abort a streamed import when they cannot convert to text.
  if (typeof v === 'object' || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  // The sqlite3 shell treats NUL as the end of the SQL input line.
  return `'${String(v).replace(/\0/g, '\uFFFD').replace(/'/g, "''")}'`;
}

/**
 * @param {string} table
 * @param {Record<string, unknown>} row
 */
function insert(table, row) {
  return `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(sql).join(', ')});`;
}

/**
 * Reads a JSONL file line by line, skipping lines that do not parse.
 * @param {string} file
 */
async function* readJsonl(file) {
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  try {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        // A session being written can end in a partial line.
        continue;
      }
      if (record && typeof record === 'object') yield record;
    }
  } finally {
    input.destroy();
  }
}

/**
 * Only an omitted field inherits the session setting.
 * @param {unknown} value
 * @param {string|null} fallback
 */
function archivedEffort(value, fallback) {
  if (value === undefined) return fallback;
  return typeof value === 'string' ? value.trim() || null : null;
}

/**
 * Usage of Copilot CLI sessions that are not in session-store.db.
 * @param {string} copilotDir
 * @param {Set<string>} knownSessions
 * @param {HistoryStats} stats
 */
async function* importCliSessions(copilotDir, knownSessions, stats) {
  const stateDir = path.join(copilotDir, 'session-state');
  if (!fs.existsSync(stateDir)) return;
  for (const id of fs.readdirSync(stateDir)) {
    const file = path.join(stateDir, id, 'events.jsonl');
    if (knownSessions.has(id) || !fs.existsSync(file)) continue;

    // Keep only turns before the first usage record. Sessions without calls stay out.
    /** @type {string[]} */
    const pendingTurns = [];
    let turn = -1;
    /** @type {string|null} */
    let effort = null;
    /** @type {string|null} */
    let firstPrompt = null;
    /** @type {{cwd?: string, branch?: string, startTime?: string}} */
    let start = {};
    let sessionCalls = 0;
    for await (const ev of readJsonl(file)) {
      const d = ev.data || {};
      switch (ev.type) {
        case 'session.start':
          start = { cwd: d.context?.cwd, branch: d.context?.branch, startTime: d.startTime };
          effort = archivedEffort(d.reasoningEffort, null);
          break;
        case 'session.model_change':
          effort = archivedEffort(d.reasoningEffort, effort);
          break;
        case 'user.message': {
          turn += 1;
          // Preserve the turn index for billing, but trim before shortening the
          // display text so indentation cannot hide the first real prompt.
          const text = typeof d.content === 'string' ? d.content.trim() : '';
          if (!firstPrompt && text) firstPrompt = text;
          const statement = insert('extra_turns', { session_id: id, turn_index: turn, user_message: text.slice(0, 400), timestamp: eventTimestamp(ev.timestamp) });
          if (sessionCalls) yield statement;
          else pendingTurns.push(statement);
          break;
        }
        case 'session.usage_record': {
          const u = d.usage || {};
          const cu = u.copilotUsage || {};
          if (!sessionCalls) {
            yield* pendingTurns;
            pendingTurns.length = 0;
          }
          yield insert('extra_usage', {
            session_id: id,
            turn_index: turn < 0 ? null : turn,
            model: modelLabel(u.model),
            input_tokens: wholeMeasurement(u.inputTokens),
            output_tokens: wholeMeasurement(u.outputTokens),
            cache_read_tokens: wholeMeasurement(u.cacheReadTokens),
            cache_write_tokens: wholeMeasurement(u.cacheWriteTokens),
            reasoning_tokens: wholeMeasurement(u.reasoningTokens),
            total_nano_aiu: wholeMeasurement(cu.totalNanoAiu),
            request_multiplier: measurement(u.cost),
            duration_ms: measurement(u.duration),
            time_to_first_token_ms: measurement(u.timeToFirstTokenMs),
            initiator: u.initiator,
            api_endpoint: u.apiEndpoint,
            reasoning_effort: archivedEffort(u.reasoningEffort, effort),
            finish_reason: u.finishReason,
            content_filter_triggered: [true, 1, 'true', '1'].includes(u.contentFilterTriggered) ? 1 : 0,
            token_details_json: cu.tokenDetails ? JSON.stringify(cu.tokenDetails) : null,
            agent_id: d.agentId || null,
            created_at: eventTimestamp(ev.timestamp),
          });
          sessionCalls += 1;
          break;
        }
        default:
      }
    }
    if (sessionCalls === 0) continue;
    yield insert('extra_sessions', {
      id,
      cwd: start.cwd || null,
      // session-store.db only fills repository for GitHub remotes and otherwise groups by cwd; match that.
      repository: null,
      branch: start.branch || null,
      summary: firstPrompt ? String(firstPrompt).slice(0, 100) : null,
      created_at: eventTimestamp(start.startTime),
    });
    stats.cliSessions++;
    stats.cliCalls += sessionCalls;
  }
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
  /** @param {any} op */
  function apply(op) {
    if (op.kind === 0) {
      if (op.v && typeof op.v === 'object' && !Array.isArray(op.v)) state = op.v;
      return;
    }
    if (!state || !Array.isArray(op.k) || !op.k.length || ![1, 2, 3].includes(op.kind)) return;
    if (op.kind === 1 && !Object.hasOwn(op, 'v')) return;
    for (const key of op.k) {
      if (typeof key !== 'string' && !(Number.isSafeInteger(key) && key >= 0)) return;
      if (key === '__proto__') return;
    }
    // Validate before touching the destination. An omitted index appends,
    // and an index without a replacement list is a truncation.
    if (op.kind === 2) {
      if (op.v !== undefined && !Array.isArray(op.v)) return;
      if (op.i !== undefined && (!Number.isSafeInteger(op.i) || op.i < 0)) return;
    }
    let target = state;
    for (let i = 0; i < op.k.length; i++) {
      if (!target || typeof target !== 'object') return;
      const key = op.k[i];
      // JSON arrays have indexed entries only. In particular, assigning to
      // "length" would silently truncate requests outside a splice operation.
      if (Array.isArray(target) && (!/^(0|[1-9][0-9]*)$/.test(String(key)) || Number(key) >= 0xffffffff)) return;
      if (i === op.k.length - 1) break;
      if (!Object.hasOwn(target, key)) {
        if (op.kind === 3) return;
        target[key] = typeof op.k[i + 1] === 'number' ? [] : {};
      }
      target = target[key];
    }
    const last = op.k[op.k.length - 1];
    if (op.kind === 1) {
      target[last] = op.v;
    } else if (op.kind === 2) {
      if (!Object.hasOwn(target, last) || !Array.isArray(target[last])) target[last] = [];
      const arr = target[last];
      if (typeof op.i === 'number') arr.length = Math.min(arr.length, op.i);
      // A spread call can exceed the engine's argument limit after truncation.
      if (Array.isArray(op.v)) {
        for (const item of op.v) arr.push(item);
      }
    } else if (op.kind === 3) {
      delete target[last];
    }
  }
  for await (const op of readJsonl(file)) {
    try {
      apply(op);
    } catch {
      // Ignore a malformed edit without losing subsequent records.
    }
  }
  return state;
}

/** @param {unknown} value */
function eventTimestamp(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string') {
    // Date treats short numeric strings as months or years and rolls invalid
    // days into the next month. A bare year-month would silently become the
    // first of that month. Check the source date before applying its offset.
    const text = value.trim();
    if (/^[+-]?\d+(?:\.\d+)?$/.test(text) || /^\d{4}[-/]\d{1,2}$/.test(text)) return null;
    const day = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?!\d)/.exec(text);
    if (day) {
      const [y, m, d] = [day[1], day[3], day[4]].map(Number);
      const midnight = new Date(0);
      midnight.setUTCFullYear(y, m - 1, d);
      if (midnight.getUTCFullYear() !== y || midnight.getUTCMonth() !== m - 1
        || midnight.getUTCDate() !== d) return null;
    }
  }
  const date = new Date(value);
  // Clock skew must not charge a future event to every current period.
  // A later rebuild restores the original time once it has passed.
  return date.getTime() <= Date.now() ? date.toISOString() : null;
}

/** @param {unknown} value */
function measurement(value) {
  const n = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/** @param {unknown} value */
function wholeMeasurement(value) {
  const count = measurement(value);
  return Number.isSafeInteger(count) ? count : null;
}

/** @param {unknown} value */
function chatId(value) {
  return typeof value === 'string' && value.trim() && !value.includes('\0') ? value : null;
}

/** @param {unknown} value */
function modelLabel(value) {
  return typeof value === 'string' ? value.trim() || null : null;
}

/** @param {unknown} a @param {unknown} b */
function compatibleModels(a, b) {
  return a == null || b == null || a === b;
}

/** @typedef {{ at: string|null, model: string|null }} JournalTime */

/** @typedef {{ prompt_tokens: number|null, output_tokens: number|null } & Record<string, unknown>} ChatRow */

/**
 * Token usage of VS Code Copilot Chat requests.
 * @param {string} vscodeUserDir e.g. ~/Library/Application Support/Code/User
 */
async function importVscodeChat(vscodeUserDir) {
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

  /** @type {ChatRow[]} */
  const rows = [];
  // Prefer replayed journal records, retaining snapshot-only requests.
  files.sort((a, b) => Number(b.file.endsWith('.jsonl')) - Number(a.file.endsWith('.jsonl')));
  /** @type {Map<string, Map<string, ChatRow>>} */
  const sessions = new Map();
  // A journal can retain the request date without its measurements. Keep those
  // dates apart from measured sessions so they cannot create empty usage rows.
  /** @type {Map<string, Map<string, JournalTime>>} */
  const journalTimes = new Map();
  for (const { file, workspace } of files) {
    let state;
    try {
      state = await loadChatSession(file);
    } catch {
      continue;
    }
    const reqs = Array.isArray(state?.requests) ? state.requests : [];
    // No stable id: keep files separate even when two workspaces use the same filename.
    const stableSession = chatId(state?.sessionId);
    const sessionId = stableSession ?? `anonymous:${sessions.size}:${path.basename(file)}`;
    /** @type {Map<string, ChatRow>} */
    const seen = sessions.get(sessionId) ?? new Map();
    /** @type {Map<string, JournalTime>} */
    const times = journalTimes.get(sessionId) ?? new Map();
    const journal = file.endsWith('.jsonl');
    // Indexed journal edits and deletions can leave holes. Visit only stored
    // entries so a distant index does not force a scan through every gap.
    for (const index of Object.keys(reqs)) {
      const r = reqs[Number(index)];
      const m = r?.result?.metadata || {};
      const promptTokens = wholeMeasurement(m.promptTokens);
      const outputTokens = wholeMeasurement(m.outputTokens);
      // Without a stable request id even identical token counts can be separate calls.
      const id = chatId(r?.requestId);
      const model = modelLabel(m.resolvedModel) ?? modelLabel(r?.modelId);
      if (promptTokens === null && outputTokens === null) {
        if (journal && stableSession && id && r.timestamp != null && !times.has(id)) {
          const at = eventTimestamp(r.timestamp);
          times.set(id, { at, model });
          journalTimes.set(sessionId, times);
          const existing = seen.get(id);
          if (existing && existing.created_at === undefined && compatibleModels(existing.model, model)) {
            existing.created_at = at;
          }
        }
        continue;
      }
      const details = r?.result?.details || null;
      // Only a standalone multiplier is pricing. A trailing fragment of a model
      // name, negative amount or malformed decimal must not create spend.
      const mult = typeof details === 'string'
        ? /(?:^|[\s•·])(\d+(?:\.\d+)?|\.\d+)[x×]\s*$/.exec(details) : null;
      const time = id ? times.get(id) : undefined;
      const row = {
        session_id: sessionId,
        request_id: id,
        created_at: time && compatibleModels(time.model, model) && (!journal || r.timestamp == null)
          ? time.at
          : r.timestamp == null ? undefined : eventTimestamp(r.timestamp),
        model,
        details,
        multiplier: mult ? measurement(Number(mult[1])) : null,
        prompt_tokens: promptTokens,
        output_tokens: outputTokens,
        tool_rounds: Array.isArray(m.toolCallRounds) ? Object.keys(m.toolCallRounds).length : null,
        elapsed_ms: measurement(r.result?.timings?.totalElapsed) ?? measurement(r.elapsedMs),
        agent: m.agentId || null,
        workspace,
        title: state.customTitle || null,
      };
      const previous = id && seen.get(id);
      if (previous) {
        // A retry can reuse a request ID on a different model. Only fill
        // missing token counts when the model identities do not conflict.
        if (compatibleModels(previous.model, row.model)) {
          previous.prompt_tokens ??= promptTokens;
          previous.output_tokens ??= outputTokens;
          // Only missing dates can be filled. A future date is deliberately null.
          if (previous.created_at === undefined) previous.created_at = row.created_at;
        }
        previous.model ??= row.model;
        // Do not attribute timing or pricing to a retry on another model.
        if (previous.model === row.model) {
          previous.elapsed_ms ??= row.elapsed_ms;
          previous.tool_rounds ??= row.tool_rounds;
          if (previous.details == null) {
            previous.details = row.details;
            previous.multiplier = row.multiplier;
          }
        }
        continue;
      }
      rows.push(row);
      if (id) seen.set(id, row);
      sessions.set(sessionId, seen);
    }
  }
  return { sessions: sessions.size, requests: rows.length, rows };
}

/**
 * Stream CLI sessions before collecting chat rows for deduplication.
 * Split large statements as bytes to preserve Unicode across chunk boundaries.
 * @param {Parameters<typeof buildHistory>[0]} opts
 * @param {Set<string>} known
 * @param {HistoryStats} stats
 */
async function* historySql(opts, known, stats) {
  yield `PRAGMA journal_mode = OFF;\n${SCHEMA}\nBEGIN;\n`;
  /** @param {string} statement */
  function* line(statement) {
    const bytes = Buffer.from(statement + '\n');
    for (let i = 0; i < bytes.length; i += 65536) yield bytes.subarray(i, i + 65536);
  }
  for await (const statement of importCliSessions(opts.copilotDir, known, stats)) yield* line(statement);
  const vscodeUserDir = opts.vscodeUserDir || path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User');
  const vsc = await importVscodeChat(vscodeUserDir);
  for (const row of vsc.rows) yield* line(insert('vscode_requests', row));
  stats.vscodeSessions = vsc.sessions;
  stats.vscodeRequests = vsc.requests;
  stats.builtAt = new Date().toISOString();
  yield* line(insert('meta', { key: 'stats', value: JSON.stringify(stats) }));
  yield* line(insert('meta', { key: 'cliStore', value: path.resolve(opts.dbPath) }));
  yield 'COMMIT;\n';
}

/**
 * @param {string} dbFile
 * @param {AsyncIterable<string | Buffer>} script
 */
function execScript(dbFile, script) {
  return new Promise((resolve, reject) => {
    const p = spawn('sqlite3', [dbFile], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c) => { err += c; });
    p.on('error', reject);
    // Wait for close so an early pipe failure does not hide SQLite's diagnostic.
    const written = pipeline(script, p.stdin).catch(error => error);
    p.on('close', async (code) => {
      const writeError = await written;
      if (err || code !== 0) reject(new Error(err || `sqlite3 exited ${code}`));
      else if (writeError) reject(writeError);
      else resolve(undefined);
    });
  });
}

/**
 * @typedef {Object} HistoryStats
 * @property {number} cliSessions Older CLI sessions imported from events.jsonl.
 * @property {number} cliCalls
 * @property {number} vscodeSessions
 * @property {number} vscodeRequests
 * @property {string} builtAt
 */

/**
 * Rebuilds the history database in full and swaps it in atomically.
 * @param {{ dbPath: string, copilotDir: string, outPath: string, vscodeUserDir?: string }} opts
 * @returns {Promise<HistoryStats>}
 */
async function buildHistory(opts) {
  const known = new Set(
    fs.existsSync(opts.dbPath)
      ? (await runQuery(opts.dbPath, 'SELECT DISTINCT session_id AS id FROM assistant_usage_events')).map((r) => r.id)
      : []
  );

  /** @type {HistoryStats} */
  const stats = { cliSessions: 0, cliCalls: 0, vscodeSessions: 0, vscodeRequests: 0, builtAt: '' };

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  // Keep each build on the destination filesystem for an atomic rename.
  const staging = fs.mkdtempSync(`${opts.outPath}.tmp-`);
  try {
    const tmp = path.join(staging, 'history.db');
    await execScript(tmp, historySql(opts, known, stats));
    fs.renameSync(tmp, opts.outPath);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return stats;
}

module.exports = { buildHistory, loadChatSession };
