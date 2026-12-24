// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
// node:test reporter for GitHub Actions: lists the failed tests as annotations, which can be read on
// the page of a run without opening its logs. GitHub shows ten per step, so after the first few, which
// also survive a job that is cancelled, several share one. The slowest files are listed as a notice.
'use strict';

const path = require('path');

const SINGLE = 5;
const PER_ANNOTATION = 8;
const escape = (/** @type {string} */ s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** @param {AsyncIterable<{ type: string, data: any }>} events */
module.exports = async function* ciReporter(events) {
  /** @type {string[]} */
  const failed = [];
  /** @type {Map<string, number>} */
  const ms = new Map();
  for await (const { type, data } of events) {
    const file = data?.file ? path.basename(data.file) : '';
    if ((type === 'test:pass' || type === 'test:fail') && data.nesting === 0) ms.set(file, (ms.get(file) || 0) + (data.details?.duration_ms || 0));
    if (type !== 'test:fail') continue;
    const error = data.details?.error;
    if (error?.failureType === 'subtestsFailed') continue; // the subtest is listed itself
    const text = String(error?.cause?.message ?? error?.cause ?? error?.message ?? '').slice(0, 600);
    failed.push(`${file}:${data.line ?? ''} ${data.name}\n${text}`);
    if (failed.length <= SINGLE) yield `::error title=Failed test::${escape(failed[failed.length - 1])}\n`;
  }
  for (let i = SINGLE; i < failed.length; i += PER_ANNOTATION) {
    yield `::error title=Failed tests ${i + 1}-${Math.min(i + PER_ANNOTATION, failed.length)} of ${failed.length}::${escape(failed.slice(i, i + PER_ANNOTATION).join('\n\n'))}\n`;
  }
  const slow = [...ms].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([f, t]) => `${f} ${Math.round(t / 1000)} s`);
  yield `::notice title=Slowest test files::${escape(slow.join(', '))}\n`;
};
