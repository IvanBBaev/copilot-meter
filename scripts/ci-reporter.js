// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
// node:test reporter for GitHub Actions: lists the failed tests as annotations, which can be read on
// the page of a run without opening its logs. GitHub shows ten per step, so several share one.
'use strict';

const path = require('path');

const PER_ANNOTATION = 5;
const escape = (/** @type {string} */ s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** @param {AsyncIterable<{ type: string, data: any }>} events */
module.exports = async function* ciReporter(events) {
  /** @type {string[]} */
  const failed = [];
  for await (const { type, data } of events) {
    if (type !== 'test:fail') continue;
    const error = data.details?.error;
    if (error?.failureType === 'subtestsFailed') continue; // the subtest is listed itself
    const text = String(error?.cause?.message ?? error?.cause ?? error?.message ?? '').slice(0, 600);
    failed.push(`${data.file ? path.basename(data.file) : ''}:${data.line ?? ''} ${data.name}\n${text}`);
  }
  for (let i = 0; i < failed.length; i += PER_ANNOTATION) {
    yield `::error title=Failed tests ${i + 1}-${Math.min(i + PER_ANNOTATION, failed.length)} of ${failed.length}::${escape(failed.slice(i, i + PER_ANNOTATION).join('\n\n'))}\n`;
  }
};
