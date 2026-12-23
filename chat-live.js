// @ts-check
'use strict';

/**
 * What VS Code Chat cost up to now, for the budget and the hook's limits. The history database is
 * rebuilt every few minutes only, and usage.getSummary needs a readable Copilot CLI store; a limit
 * can wait for neither. This reads the chat files themselves, and only those that changed since the
 * last call. It runs on the database worker thread, which keeps what it read.
 *
 * Money spent stays spent: requests are also kept in a small ledger (id, time and credits, no
 * text), so deleting a chat or undoing a request does not lower the budget figures.
 *
 * VS Code writes a chat about once a minute, and the cost of a request is known only when VS Code
 * records it, probably when the request ends. A long request therefore counts late.
 */

const fs = require('fs');
const path = require('path');
const db = require('./db');
const { listChatFiles, loadChatSession, chatCredits, isForkedCopy, isoOrNull } = require('./history');
const { billingCycle } = require('./usage');

/** Longer than any billing month, so that a change of its start day finds the older requests. */
const LEDGER_DAYS = 62;

/** @typedef {{ session: string, at: number, credits: number }} Entry at in epoch ms. */
/** @typedef {Map<string, Entry>} Entries By session and request id. */

/**
 * @typedef {Object} ChatNow
 * @property {number} at Epoch ms of the clock reading that every figure here is based on.
 * @property {number} chatMonthCredits
 * @property {number} chatWeekCredits
 * @property {number} chatDayCredits
 * @property {number} chatHourCredits
 * @property {number} unread Chat files and folders that could not be read; their earlier figures are used.
 */

/** @type {Map<string, { stamp: string, entries: Entries }>} */
const files = new Map();

/**
 * The requests of a chat session that have a time and a recorded cost.
 * @param {any} state From loadChatSession.
 * @param {string} file
 * @returns {Entries}
 */
function costs(state, file) {
  /** @type {Entries} */
  const out = new Map();
  // The same id history.js stores, so that both leave out the same sessions.
  const session = String(state?.sessionId || path.basename(file));
  for (const r of Array.isArray(state?.requests) ? state.requests : []) {
    const credits = chatCredits(r);
    const at = Date.parse(isoOrNull(r?.timestamp) || '');
    if (!credits || !Number.isFinite(at) || isForkedCopy(r)) continue;
    out.set(JSON.stringify([session, r.requestId || at]), { session, at, credits });
  }
  return out;
}

/**
 * @param {string} file
 * @returns {Entries} Empty when there is no usable ledger.
 */
function readLedger(file) {
  /** @type {Entries} */
  const out = new Map();
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [key, e] of Object.entries(v.requests)) {
      const session = JSON.parse(key)[0];
      if (typeof session === 'string' && Array.isArray(e) && Number.isFinite(e[0]) && Number.isFinite(e[1]) && e[1] > 0) out.set(key, { session, at: e[0], credits: e[1] });
    }
  } catch {
    // None yet, or damaged: it is written again from the chat files.
  }
  return out;
}

/**
 * @param {string} file
 * @param {Entries} entries
 */
function writeLedger(file, entries) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ requests: Object.fromEntries([...entries].map(([k, e]) => [k, [e.at, e.credits]])) }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // The figures of this call are right without it, and the next call writes it.
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * The given sessions that are also Copilot CLI sessions: their cost is in the CLI figures. A
 * database that is missing or unreadable knows none, so their cost counts rather than vanishes.
 * @param {Set<string>} ids
 * @param {string} dbPath
 * @param {string} historyPath
 * @returns {Set<string>}
 */
function cliSessions(ids, dbPath, historyPath) {
  /** @type {Set<string>} */
  const out = new Set();
  if (!ids.size) return out;
  for (const [file, queries] of /** @type {Array<[string, string[]]>} */ ([
    [dbPath, ['SELECT 1 FROM sessions WHERE id = ?', 'SELECT 1 FROM assistant_usage_events WHERE session_id = ? LIMIT 1']],
    [historyPath, ['SELECT 1 FROM extra_usage WHERE session_id = ? LIMIT 1']],
  ])) {
    if (!file || !fs.existsSync(file)) continue;
    let conn;
    try {
      conn = db.openReadOnly(file);
      for (const sql of queries) {
        try {
          const stmt = conn.prepare(sql);
          for (const id of ids) if (stmt.get(id)) out.add(id);
        } catch {
          // Another schema: the other query may still work.
        }
      }
    } catch {
      // Not a database, or locked.
    } finally {
      if (conn) conn.close();
    }
  }
  return out;
}

/**
 * readChatNow on the calling thread (the worker's entry point).
 * @param {{ vscodeUserDir: string, ledgerPath: string, dbPath: string, historyPath: string, cycleStartDay: number, now?: number }} o
 * @returns {Promise<ChatNow>}
 */
async function readChatNowInline(o) {
  const at = o.now ?? Date.now();
  const now = new Date(at);
  const midnight = (/** @type {number} */ daysBack) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack).getTime();
  const since = { month: billingCycle(o.cycleStartDay, now).start.getTime(), week: midnight(6), day: midnight(0), hour: at - 3600 * 1000 };
  const oldest = Math.min(since.month, since.week);

  let unread = 0;
  /** @type {Entries} */
  const found = new Map();
  /** @type {Set<string>} */
  const present = new Set();
  for (const { file } of listChatFiles(o.vscodeUserDir, () => { unread += 1; })) {
    present.add(file);
    let known = files.get(file);
    try {
      // Before reading: what is appended meanwhile changes the stamp for the next call.
      const st = fs.statSync(file);
      // Not written since the period began: it holds no request of the period.
      if (!st.isFile() || st.mtimeMs < oldest) continue;
      const stamp = `${st.size}:${st.mtimeMs}`;
      if (!known || known.stamp !== stamp) {
        known = { stamp, entries: costs(await loadChatSession(file), file) };
        files.set(file, known);
      }
    } catch {
      unread += 1; // Half-written or deleted meanwhile: tried again at the next call.
    }
    // The first file wins, as in history.js: a moved chat exists in two places.
    if (known) for (const [k, e] of known.entries) if (!found.has(k)) found.set(k, e);
  }
  for (const f of files.keys()) if (!present.has(f)) files.delete(f);

  // Every window merges what it read into the ledger; what two of them write at once differs at
  // most until the next call.
  const ledger = readLedger(o.ledgerPath);
  const keepFrom = midnight(LEDGER_DAYS);
  let changed = false;
  for (const [k, e] of ledger) {
    if (e.at < keepFrom) changed = ledger.delete(k);
  }
  for (const [k, e] of found) {
    const old = ledger.get(k);
    if (e.at < keepFrom || (old && old.at === e.at && old.credits === e.credits)) continue;
    ledger.set(k, e);
    changed = true;
  }
  if (changed) writeLedger(o.ledgerPath, ledger);

  // A request dated after now waits in the ledger until its time has come, as in history.js.
  const current = [...ledger.values()].filter((e) => e.at >= oldest && e.at <= at);
  const cli = cliSessions(new Set(current.map((e) => e.session)), o.dbPath, o.historyPath);
  const sum = (/** @type {number} */ from) => current.reduce((s, e) => (e.at >= from && !cli.has(e.session) ? s + e.credits : s), 0);
  return { at, chatMonthCredits: sum(since.month), chatWeekCredits: sum(since.week), chatDayCredits: sum(since.day), chatHourCredits: sum(since.hour), unread };
}

/**
 * The recorded cost of VS Code Chat per period, read from the chat files on the worker thread.
 * @param {Parameters<typeof readChatNowInline>[0]} o
 * @returns {Promise<ChatNow>}
 */
function readChatNow(o) {
  return db.runTask('chat', { ...o });
}

module.exports = { readChatNow, readChatNowInline };
