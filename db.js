// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * SQLite access through the runtime's built-in node:sqlite, so nothing depends on a `sqlite3`
 * binary (Windows has none, and one found through PATH could be planted: SEC-13) and values are
 * bound as parameters, never pasted into SQL text (SEC-1).
 *
 * node:sqlite is synchronous. Callers on the extension host go through runTask(), which hands the
 * work to one long-lived worker thread, so a slow query never blocks the editor.
 */

const path = require('path');

const BUSY_TIMEOUT_MS = 3000;
const TASK_TIMEOUT_MS = 120000;
// Verified with VS Code 1.149 (Node.js 24.22); the oldest VS Code that ships node:sqlite is not pinned down yet.
const MIN_VERSION_TEXT = 'Node.js 22.13 or newer: update VS Code, or run the CLI with a current Node.js';

/** @type {any} */
let sqliteModule;

/**
 * Loads node:sqlite without printing its ExperimentalWarning (Node 22).
 * @returns {{ DatabaseSync: new (file: string, options?: Record<string, any>) => any }}
 */
function sqlite() {
  if (sqliteModule) return sqliteModule;
  const emit = process.emitWarning;
  process.emitWarning = /** @type {any} */ (function filtered(/** @type {any} */ warning, /** @type {any[]} */ ...rest) {
    const text = String(warning && warning.message ? warning.message : warning);
    if (/SQLite/i.test(text)) return;
    return emit.call(process, warning, ...rest);
  });
  try {
    // Through a variable: older @types/node do not declare the module.
    const name = 'node:sqlite';
    sqliteModule = require(name);
  } catch {
    throw new Error(`Copilot Spend Guard needs the built-in SQLite module (node:sqlite), which this runtime (Node.js ${process.versions.node}) does not provide. It needs ${MIN_VERSION_TEXT}.`);
  } finally {
    process.emitWarning = emit;
  }
  return sqliteModule;
}

/**
 * Whether node:sqlite can be loaded in this runtime.
 * @returns {boolean}
 */
function available() {
  try {
    sqlite();
    return true;
  } catch {
    return false;
  }
}

/** The message to show when node:sqlite is missing. */
function unavailableMessage() {
  try {
    sqlite();
    return '';
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Opens a database for reading only. Views and triggers in the file cannot call functions with
 * side effects (trusted_schema = OFF), which matters because dbPath is user-configurable.
 * @param {string} file
 */
function openReadOnly(file) {
  const { DatabaseSync } = sqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA trusted_schema = OFF;`);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/**
 * Creates or opens a database file for writing.
 * @param {string} file
 */
function openWritable(file) {
  const { DatabaseSync } = sqlite();
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA trusted_schema = OFF;`);
  return db;
}

/**
 * A value SQLite can bind: undefined and non-finite numbers become NULL, booleans 0/1, objects
 * their JSON text.
 * @param {unknown} v
 * @returns {null | number | string | bigint}
 */
function bindable(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint' || typeof v === 'string') return v;
  try {
    return JSON.stringify(v) ?? null;
  } catch {
    return null;
  }
}

/**
 * Rows as plain objects: node:sqlite returns null-prototype objects, which structured clone and
 * deepEqual treat differently from literals.
 * @param {any[]} rows
 * @returns {Array<Record<string, any>>}
 */
function plain(rows) {
  return rows.map((r) => ({ ...r }));
}

// ---------------------------------------------------------------------------------------------
// Worker thread

/** @type {import('worker_threads').Worker | null} */
let worker = null;
let nextId = 1;
/** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: NodeJS.Timeout, task: string }>} */
const pending = new Map();
/** Set when a worker cannot be started here; tasks then run on the calling thread. */
let inlineOnly = process.env.COPILOT_METER_INLINE_DB === '1';

/**
 * Runs a task on the calling thread (tests, and runtimes without worker_threads).
 * @param {string} task
 * @param {Record<string, any>} args
 */
async function runInline(task, args) {
  return require('./worker').runTaskInline(task, args);
}

/** @param {Error} err */
function failAll(err) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer);
    pending.delete(id);
    p.reject(err);
  }
}

function getWorker() {
  if (worker) return worker;
  const { Worker } = require('worker_threads');
  const w = new Worker(path.join(__dirname, 'worker.js'));
  w.unref();
  w.on('message', (/** @type {any} */ msg) => {
    const p = msg && pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || `the ${p.task} task failed`));
    if (pending.size === 0) w.unref();
  });
  w.on('error', (err) => {
    if (worker === w) worker = null;
    failAll(err instanceof Error ? err : new Error(String(err)));
  });
  w.on('exit', (code) => {
    if (worker === w) worker = null;
    failAll(new Error(`the database worker stopped (exit code ${code})`));
  });
  worker = w;
  return w;
}

/**
 * Runs a named task (see worker.js) off the calling thread.
 * @param {string} task
 * @param {Record<string, any>} args Must be structured-cloneable.
 * @returns {Promise<any>}
 */
function runTask(task, args) {
  if (inlineOnly) return runInline(task, args);
  /** @type {import('worker_threads').Worker} */
  let w;
  try {
    w = getWorker();
  } catch {
    inlineOnly = true;
    return runInline(task, args);
  }
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Copilot Spend Guard: the ${task} task timed out after ${TASK_TIMEOUT_MS / 1000} s`));
      // A synchronous query cannot be interrupted; replace the worker so later tasks are not stuck behind it.
      if (worker === w) worker = null;
      w.terminate();
    }, TASK_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer, task });
    w.ref();
    w.postMessage({ id, task, args });
  });
}

/** Stops the worker thread (extension deactivation). */
async function shutdown() {
  const w = worker;
  worker = null;
  if (w) await w.terminate();
}

module.exports = {
  available, unavailableMessage, openReadOnly, openWritable, bindable, plain, runTask, shutdown,
  BUSY_TIMEOUT_MS,
};
