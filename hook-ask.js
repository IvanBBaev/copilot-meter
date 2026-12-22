// @ts-check
'use strict';

/**
 * The hard-stop question in VS Code. At a limit the Copilot CLI hook holds the tool call, leaves
 * the question in <hook dir>/state/vscode-ask-<id>.json and waits for vscode-answer-<id>.json. It
 * asks only while state/vscode-alive is fresh, so this module also writes that heartbeat. No
 * answer, or one the hook does not understand, is Stop. No dependency on the `vscode` module.
 *
 * The question is written by another process: only a small regular file with the expected fields
 * counts, and its texts are shown as plain text.
 */

const fs = require('fs');
const path = require('path');
const { plainText } = require('./format');
const { acquireLock, releaseLock } = require('./owner-lock');

const POLL_MS = 2000;
const HEARTBEAT_MS = 10000;
/** An unfocused window leaves the question to the focused one for this long. */
const UNFOCUSED_WAIT_MS = 4000;
/** A window that has not renewed its lease for this long no longer shows the question. */
const LEASE_MS = 8000;
/** The longest a question may stay open; the hook waits about a minute. */
const MAX_OPEN_SEC = 600;
const STOP = 'Stop';

const ASK_RE = /^vscode-ask-([A-Za-z0-9-]{16,64})\.json$/;

/** @typedef {{ id: string, at: number, expires: number, text: string, allow: string }} Ask */

/**
 * Writes a complete file under its final name in one step, so the hook never reads half of it.
 * @param {string} file
 * @param {string} text
 * @param {boolean} exclusive Fail with EEXIST when the file exists.
 */
function writeWhole(file, text, exclusive) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    if (exclusive) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Tells the hook that a VS Code window can answer. Does nothing when the hook is not installed.
 * @param {string} stateDir
 * @param {number} now Epoch ms.
 */
function heartbeat(stateDir, now) {
  if (!fs.existsSync(path.dirname(stateDir))) return;
  fs.mkdirSync(stateDir, { recursive: true });
  writeWhole(path.join(stateDir, 'vscode-alive'), `${Math.floor(now / 1000)}\n`, false);
}

/**
 * One open question, or null when it is malformed, expired or already answered.
 * @param {string} stateDir
 * @param {string} id
 * @param {number} now Epoch ms.
 * @returns {Ask | null}
 */
function readAsk(stateDir, id, now) {
  const name = `vscode-ask-${id}.json`;
  if (!ASK_RE.test(name)) return null;
  let v;
  try {
    const file = path.join(stateDir, name);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 4096) return null;
    v = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || v.id !== id || typeof v.text !== 'string' || typeof v.allow !== 'string') return null;
  if (!Number.isSafeInteger(v.at) || !Number.isSafeInteger(v.expires)) return null;
  const sec = now / 1000;
  if (v.at > sec + 60 || v.expires <= sec || v.expires > sec + MAX_OPEN_SEC) return null;
  const text = plainText(v.text, 500);
  const allow = plainText(v.allow, 60);
  if (!text || !allow || allow === STOP || fs.existsSync(path.join(stateDir, `vscode-answer-${id}.json`))) return null;
  return { id, at: v.at, expires: v.expires, text, allow };
}

/**
 * Every open question, oldest first.
 * @param {string} stateDir
 * @param {number} now Epoch ms.
 * @returns {Ask[]}
 */
function openAsks(stateDir, now) {
  let names;
  try {
    names = fs.readdirSync(stateDir);
  } catch {
    return [];
  }
  return names.map((n) => ASK_RE.exec(n)).map((m) => (m ? readAsk(stateDir, m[1], now) : null))
    .filter((a) => a !== null).sort((a, b) => a.at - b.at);
}

/**
 * Leaves the answer for the hook, unless the question is gone, expired or answered.
 * @param {string} stateDir
 * @param {string} id
 * @param {'stop' | 'allow'} answer
 * @param {number} now Epoch ms.
 * @returns {boolean} True when this call answered.
 */
function answerAsk(stateDir, id, answer, now) {
  if (!readAsk(stateDir, id, now)) return false;
  try {
    writeWhole(path.join(stateDir, `vscode-answer-${id}.json`), JSON.stringify({ id, answer }), true);
    return true;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') return false;
    throw err;
  }
}

/**
 * One window's side of the exchange: the heartbeat, and which questions this window shows. The
 * window that shows a question holds a lease on it and renews it with every poll. When that window
 * is closed or reloaded the lease lapses and another one shows the question. A focused window shows
 * it in any case: the user is there, and the first answer counts.
 */
class AskWatcher {
  /** @param {{ pid?: number, isAlive?: (pid: number) => boolean }} [owner] For tests; this process by default. */
  constructor(owner = {}) {
    this.owner = owner;
    this.lastBeat = 0;
    /** When this window first saw each open question, and whether it has shown it. */
    /** @type {Map<string, { first: number, shown: boolean }>} */
    this.seen = new Map();
  }

  /**
   * @param {{ stateDir: string, alertDir: string, focused: boolean, now: number }} o
   * @returns {Ask[]} The questions this window must show now.
   */
  poll(o) {
    if (Math.abs(o.now - this.lastBeat) >= HEARTBEAT_MS) {
      heartbeat(o.stateDir, o.now);
      this.lastBeat = o.now;
    }
    const lease = (/** @type {string} */ id) => path.join(o.alertDir, `ask-${id}`);
    const open = openAsks(o.stateDir, o.now);
    for (const id of this.seen.keys()) {
      if (open.some((a) => a.id === id)) continue;
      this.seen.delete(id);
      releaseLock(lease(id), this.owner.pid);
    }
    return open.filter((a) => {
      const s = this.seen.get(a.id) || { first: o.now, shown: false };
      this.seen.set(a.id, s);
      if (!s.shown && !o.focused && o.now - s.first < UNFOCUSED_WAIT_MS) return false;
      const mine = acquireLock(lease(a.id), { ...this.owner, staleMs: LEASE_MS, now: o.now });
      if (s.shown || (!mine && !o.focused)) return false;
      s.shown = true;
      return true;
    });
  }
}

module.exports = { POLL_MS, STOP, heartbeat, readAsk, openAsks, answerAsk, AskWatcher };
