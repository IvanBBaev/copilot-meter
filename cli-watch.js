// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * `copilot-meter watch`: one compact line with the live session, today, the billing month and the
 * burn rate of the last hour, refreshed every few seconds until Ctrl-C. On a terminal the line is
 * rewritten in place; otherwise (a pipe or a file) each refresh is a new line and nothing is cleared.
 */

const fs = require('fs');
const { computeStatus } = require('./usage');
const { isLive } = require('./status');
const { usd, periodUsd, periodPercent, pricingNote, int } = require('./format');
const { parseOptions, readHookConfig, budgetFrom, budgetSummary, clip } = require('./cli-report');

/** @typedef {import('./usage').Summary} Summary */
/** @typedef {import('./cli-report').CliBudget} CliBudget */

const DEFAULT_INTERVAL = 10;
const MIN_INTERVAL = 1;
const MAX_INTERVAL = 3600;

/** @param {Date} d */
function clock(d) {
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * The watch line. The percentage is rounded down: 100% means that the budget is used up. A session
 * whose calls have no recorded cost shows a dash, not $0.00.
 * @param {Summary} summary
 * @param {CliBudget} budget
 * @param {Date} [now]
 */
function watchLine(summary, budget, now = new Date()) {
  const status = computeStatus(summary, budget, now);
  const last = summary.lastSession;
  const session = last
    ? `session ${usd(last.credits, budget)} (${int(last.calls)} call${last.calls === 1 ? '' : 's'}${isLive(summary, now.getTime()) ? ', live' : ''})${pricingNote(last) ? ' partial' : ''}`
    : 'session -';
  return [
    clock(now),
    session,
    `today ${periodUsd(summary, 'day', budget)}`,
    `month ${periodUsd(summary, 'month', budget)} (${periodPercent(summary, 'month', status.monthPct)})`,
    `last hour ${periodUsd(summary, 'hour', budget)}/h`,
  ].join('  ·  ');
}

/**
 * Validates --interval.
 * @param {string[]} args
 * @returns {{ ok: true, interval: number } | { ok: false, error: string }}
 */
function parseWatchArgs(args) {
  const parsed = parseOptions(args, { interval: 'string' });
  if (!parsed.ok) return parsed;
  const text = parsed.options.interval;
  if (text === undefined) return { ok: true, interval: DEFAULT_INTERVAL };
  const n = Number(text);
  if (!/^\d+$/.test(String(text)) || n < MIN_INTERVAL || n > MAX_INTERVAL) {
    return { ok: false, error: `--interval must be a whole number of seconds from ${MIN_INTERVAL} to ${MAX_INTERVAL}` };
  }
  return { ok: true, interval: n };
}

/**
 * Runs `watch` until SIGINT or SIGTERM. Resolves with the exit code.
 * @param {string[]} args
 * @param {{ db: string, configFile: string, stdout?: NodeJS.WriteStream, err?: (s: string) => void }} ctx
 * @returns {Promise<number>}
 */
function runWatch(args, ctx) {
  const stdout = ctx.stdout || process.stdout;
  const err = ctx.err || ((s) => console.error(s));
  const parsed = parseWatchArgs(args);
  if (!parsed.ok) {
    err(`${parsed.error}\nUsage: copilot-meter watch [--interval N]`);
    return Promise.resolve(2);
  }
  if (!fs.existsSync(ctx.db)) {
    err(`Copilot CLI session store not found: ${ctx.db}`);
    return Promise.resolve(1);
  }
  const tty = !!stdout.isTTY;
  let written = false;

  /** @param {string} line */
  const show = (line) => {
    const width = tty && stdout.columns ? stdout.columns - 1 : 0;
    const text = width > 0 ? clip(line, width) : line;
    // On a terminal: back to the start of the line and clear it. Elsewhere: plain lines.
    stdout.write(tty ? `\r\x1b[2K${text}` : `${text}\n`);
    written = true;
  };

  return new Promise((resolve) => {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    let stopped = false;
    let busy = false;

    const tick = async () => {
      if (busy || stopped) return;
      busy = true;
      try {
        // config.env is re-read so a budget changed in VS Code shows on the next line.
        const { values } = readHookConfig(ctx.configFile);
        const budget = budgetFrom(values);
        const summary = await budgetSummary(ctx.db, values, budget);
        if (!stopped) show(watchLine(summary, budget));
      } catch (e) {
        if (!stopped) show(`${clock(new Date())}  error: ${clip(e instanceof Error ? e.message : String(e), 200)}`);
      } finally {
        busy = false;
      }
    };

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      if (tty && written) stdout.write('\n');
      resolve(0);
    };

    // The reader went away (`watch | head -1`): stop quietly. Stays attached for writes in flight.
    stdout.on('error', stop);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    timer = setInterval(tick, parsed.interval * 1000);
    tick();
  });
}

module.exports = { runWatch, watchLine, parseWatchArgs, DEFAULT_INTERVAL, MIN_INTERVAL, MAX_INTERVAL };
