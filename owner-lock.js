// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * A lock file that elects one VS Code window as the owner of a periodic job (the history rebuild).
 * The file holds the owner's pid and the time of its last heartbeat. Another window takes it over
 * when the owner's process is gone or its heartbeat is older than `staleMs`. No VS Code API here.
 *
 * Two windows that find a stale lock at the same moment can both believe they took it; the next
 * heartbeat re-reads the file and the one whose pid is not in it steps down. The job itself must
 * tolerate that short overlap (the history rebuild does: temp files are per pid, swapped in by
 * rename).
 */

const fs = require('fs');
const path = require('path');

/**
 * @typedef {Object} LockInfo
 * @property {number} pid
 * @property {number} at Epoch milliseconds of the last heartbeat.
 */

/**
 * @param {string} file
 * @returns {LockInfo | null}
 */
function readLock(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (v && Number.isInteger(v.pid) && v.pid > 0 && Number.isFinite(v.at)) return { pid: v.pid, at: v.at };
  } catch {
    // Missing, half-written or garbage: treated as no owner.
  }
  return null;
}

/**
 * Whether a process with this pid exists. EPERM means it exists but belongs to another user.
 * @param {number} pid
 */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/**
 * Runs a file operation again when it fails because another process has the file open: Windows
 * refuses to replace or delete such a file (another window reading the lock, a virus scanner).
 * @param {() => void} op
 */
function retryBusy(op) {
  for (let attempt = 0; ; attempt++) {
    try {
      return op();
    } catch (err) {
      const code = String(/** @type {NodeJS.ErrnoException} */ (err).code);
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/**
 * @param {string} file
 * @param {LockInfo} info
 */
function writeLock(file, info) {
  const tmp = `${file}.${info.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(info));
    retryBusy(() => fs.renameSync(tmp, file));
  } catch (err) {
    try {
      retryBusy(() => fs.rmSync(tmp, { force: true }));
    } catch {
      // Report why the lock was not written, not this.
    }
    throw err;
  }
}

/**
 * Takes the lock, renews it when this process already holds it, or takes over a stale one.
 * @param {string} file
 * @param {{ staleMs: number, pid?: number, now?: number, isAlive?: (pid: number) => boolean }} opts
 * @returns {boolean} True when this process owns the lock afterwards.
 */
function acquireLock(file, opts) {
  const pid = opts.pid ?? process.pid;
  const now = opts.now ?? Date.now();
  const isAlive = opts.isAlive ?? pidAlive;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, JSON.stringify({ pid, at: now }), { flag: 'wx' });
    return true;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') return false;
  }
  const cur = readLock(file);
  const stale = !cur || (cur.pid !== pid && (now - cur.at > opts.staleMs || !isAlive(cur.pid)));
  if (cur && cur.pid !== pid && !stale) return false;
  try {
    writeLock(file, { pid, at: now });
  } catch {
    return false;
  }
  const after = readLock(file);
  return !!after && after.pid === pid;
}

/**
 * Removes the lock if this process holds it.
 * @param {string} file
 * @param {number} [pid]
 */
function releaseLock(file, pid = process.pid) {
  const cur = readLock(file);
  if (cur && cur.pid === pid) retryBusy(() => fs.rmSync(file, { force: true }));
}

module.exports = { acquireLock, releaseLock, readLock, pidAlive };
