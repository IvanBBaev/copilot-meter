// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Database tasks. Started as a worker thread by runTask() in db.js, which posts
 * { id, task, args } and gets { id, ok, result | error } back.
 * runTaskInline() runs the same tasks on the calling thread.
 */

const { parentPort, isMainThread } = require('worker_threads');

/** @type {Record<string, (args: any) => any>} */
const TASKS = {
  summary: (a) => require('./usage').summarySync(a.dbPath, a.historyPath, a.opts),
  details: (a) => require('./usage').detailsSync(a.dbPath, a.period, a.historyPath, a.opts),
  query: (a) => require('./usage').querySync(a.dbPath, a.sql, a.historyPath),
  chat: (a) => require('./chat-live').readChatNowInline(a),
  history: (a) => require('./history').buildHistoryInline(a),
};

/**
 * @param {string} task
 * @param {Record<string, any>} args
 * @returns {Promise<any>}
 */
async function runTaskInline(task, args) {
  const fn = Object.prototype.hasOwnProperty.call(TASKS, task) ? TASKS[task] : undefined;
  if (!fn) throw new Error(`unknown database task: ${task}`);
  return fn(args);
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  // Every database connection is opened, used and closed within one synchronous stretch, so tasks
  // that interleave at their awaits (a history rebuild reading files) never share an open file.
  port.on('message', async (/** @type {any} */ msg) => {
    try {
      const result = await runTaskInline(msg.task, msg.args || {});
      port.postMessage({ id: msg.id, ok: true, result });
    } catch (err) {
      port.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

module.exports = { runTaskInline };
