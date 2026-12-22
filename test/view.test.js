'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SETTINGS } = require('../settings');
const { computeStatus, toBudget } = require('../usage');
const view = require('../view');

const EVIL = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'&';
const NOW = Date.UTC(2026, 11, 22, 12);

/** @param {Record<string, any>} [over] */
function cfg(over = {}) {
  /** @type {Record<string, any>} */
  const c = {};
  for (const def of SETTINGS) c[def.key] = def.default;
  return { ...c, dbPathRaw: '', dbPath: '/tmp/x/session-store.db', ...over };
}

const summary = { monthCredits: 950, weekCredits: 300, dayCredits: 120, hourCredits: 15, monthCalls: 10, dayCalls: 3, lastSession: null };

/** Details in which every text field from the databases is hostile and numbers arrive as text. */
function hostileDetails(period = 'month') {
  const row = { credits: '12', calls: '3', tokens: 1000, avgContext: 5000, reasoningTokens: 10, inputTokens: 100, cacheReadTokens: 10, outputTokens: 5, avgDurationMs: 1200 };
  return {
    period,
    totals: { credits: 120, calls: 30, prompts: 4, sessions: 2, inputTokens: 1000, cacheReadTokens: 400, outputTokens: 10, avgContext: 5000, firstAt: EVIL, lastAt: EVIL },
    percentiles: {},
    byTokenType: [{ ...row, tokenType: EVIL }],
    byInitiator: [{ ...row, initiator: EVIL }],
    byEffort: [{ ...row, effort: EVIL }],
    byModel: [{ ...row, model: EVIL, multiplier: EVIL }],
    byFinish: [{ ...row, finishReason: EVIL }],
    byContext: [{ ...row, bucket: EVIL, avgCredits: 1 }],
    byRepo: [{ ...row, repo: EVIL, sessions: 1 }],
    topSessions: [{ ...row, id: EVIL, summary: `SUMMARY${EVIL}`, cwd: `/a/${EVIL}`, prompts: 1, files: 1, maxContext: 1, effort: EVIL, lastAt: EVIL }],
    topPrompts: [{ ...row, sid: EVIL, turn: `7<b>${EVIL}`, prompt: `PROMPT${EVIL}`, cwd: EVIL, firstAt: EVIL, lastAt: EVIL }],
    hourly: [{ ...row, hour: EVIL }],
    weekday: [{ ...row, weekday: EVIL, days: 1 }],
    daily: [{ ...row, day: EVIL, sessions: 1 }],
    weekly: [{ ...row, week: EVIL, fromDay: EVIL }],
    monthly: [{ ...row, month: EVIL, activeDays: 1, sessions: 1 }],
    files: [{ tool: EVIL, files: '2' }],
    refs: [{ refType: EVIL, count: 1 }],
    vscode: {
      totals: { requests: 2, sessions: 1, promptTokens: 10, firstAt: EVIL, lastAt: EVIL },
      byModel: [{ model: EVIL, requests: 1, promptTokens: 5, multiplier: 1 }],
      byWorkspace: [{ workspace: `/w/${EVIL}`, sessions: 1, requests: 1, promptTokens: 5 }],
      daily: [{ day: EVIL, requests: 1, promptTokens: 5 }],
    },
  };
}

const hook = { installed: true, fix: /** @type {''} */ (''), level: /** @type {'ok'} */ ('ok'), text: `Hook ${EVIL}` };

/** @param {Record<string, any>} [over] @param {Record<string, any>} [c] */
function model(over = {}, c = cfg()) {
  return { cfg: c, hook, pausedUntil: 0, now: NOW, summary, status: computeStatus(summary, toBudget(c), new Date(NOW)), details: /** @type {any} */ (hostileDetails()), history: null, historyError: EVIL, ...over };
}

/** Markup outside the script block, where injected HTML would land. */
const markup = (/** @type {string} */ html) => html.replace(/<script nonce="[^"]*">[\s\S]*?<\/script>/, '');

test('detailsHtml escapes every value from the databases (QA case 19, SEC-11)', () => {
  const html = markup(view.detailsHtml(/** @type {any} */ (model()), 'n'));
  assert.doesNotMatch(html, /<script>alert|<img src=x|<b>/);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('SEC-11: with hidePrompts no prompt or summary text, and a hostile turn number is coerced', () => {
  const html = markup(view.detailsHtml(/** @type {any} */ (model({}, cfg({ hidePrompts: true }))), 'n'));
  assert.doesNotMatch(html, /PROMPT|SUMMARY/);
  assert.match(html, /\(hidden · turn 0\)/, 'turn is a number');
  assert.doesNotMatch(html, /<b>/);
});

test('3.7: the CSP has a strong nonce and no unsafe-inline; no inline style attributes', () => {
  const html = view.detailsHtml(/** @type {any} */ (model()));
  const csp = (html.match(/Content-Security-Policy" content="([^"]*)"/) || [])[1] || '';
  const nonce = (csp.match(/script-src 'nonce-([^']+)'/) || [])[1] || '';
  assert.ok(Buffer.from(nonce, 'base64').length === 16, '128-bit nonce');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, new RegExp(`style-src 'nonce-${nonce.replace(/[+/=]/g, '\\$&')}'`));
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.doesNotMatch(html, /\sstyle="/, 'no style attributes');
  assert.equal((html.match(/<style nonce="/g) || []).length, 1);
  assert.equal((html.match(/<script nonce="/g) || []).length, 1);
  assert.notEqual(view.newNonce(), view.newNonce());
});

test('bars: width by class, text alternative, header for the bar column (EXT-11)', () => {
  assert.equal(view.bar(50, 200, 'Half <b>'), '<td class="bar"><span class="b w25" role="img" aria-label="Half &lt;b&gt;" title="Half &lt;b&gt;"></span></td>');
  assert.match(view.bar(0.001, 1000, 'x'), /class="b w1"/, 'a non-zero value is visible');
  assert.match(view.bar(0, 0, 'x'), /class="b w0"/);
  assert.match(view.bar('junk', 10, 'x'), /class="b w0"/);
  const t = view.table(['Name', '#Cost', ''], ['<tr></tr>']);
  assert.match(t, /<th scope="col">Name<\/th><th scope="col" class="n">Cost<\/th><th scope="col"><span class="sr">Bar<\/span><\/th>/);
  assert.match(view.table(['<i>'], ['<tr></tr>']), /&lt;i&gt;/, 'headers are escaped');
});

test('tiles and period buttons do not rely on colour alone (EXT-11, UX-13)', () => {
  assert.match(view.tile('X', '1', '', 'bad'), /<span class="flag">over<\/span>/);
  assert.match(view.tile('X', '1', '', 'warn'), /<span class="flag">high<\/span>/);
  assert.doesNotMatch(view.tile('X', '1', ''), /flag/);
  const html = view.detailsHtml(/** @type {any} */ (model()), 'n');
  assert.match(html, /class="on" aria-pressed="true" data-period="month"/);
  assert.match(html, /aria-pressed="false" data-period="today"/);
});

test('4.9: no session store shows a setup panel and keeps the settings form', () => {
  const html = view.detailsHtml(/** @type {any} */ ({ cfg: cfg(), hook, pausedUntil: 0, noStore: true }), 'n');
  assert.match(html, /No Copilot CLI data yet/);
  assert.match(html, /\/tmp\/x\/session-store\.db/);
  assert.match(html, /<details id="settings">/);
  assert.match(html, /data-key="dbPath"/);
});

test('4.9: a period without usage shows one message instead of empty tables', () => {
  const d = hostileDetails('today');
  d.totals = /** @type {any} */ ({ calls: 0, credits: 0 });
  const html = view.detailsHtml(/** @type {any} */ (model({ details: d, summary: { ...summary, lastSession: { lastAt: '2026-12-18T10:00:00Z' } } })), 'n');
  assert.match(html, /No Copilot CLI usage today\. Last activity: /);
  assert.match(html, /<button data-period="all">Show all time<\/button>/);
  assert.doesNotMatch(html, /Where the cost goes/);
});

test('4.9: read errors and failed imports are shown with a way out', () => {
  const html = view.detailsHtml(/** @type {any} */ (model({ error: `Busy ${EVIL}` })), 'n');
  assert.match(html, /could not read the usage data/);
  assert.match(html, /data-action="refresh">Retry/);
  assert.match(html, /data-action="showLog"/);
  assert.doesNotMatch(markup(html), /<img src=x/);
  assert.match(view.detailsHtml(/** @type {any} */ (model()), 'n'), /The last history import failed:<\/strong> &lt;script/);
});

test('2.9: with importHistory off nothing about imported history is shown', () => {
  const html = view.detailsHtml(/** @type {any} */ (model({ history: { cliCalls: 5, cliSessions: 1, vscodeRequests: 0, vscodeSessions: 0, skipped: 0, builtAt: '' } }, cfg({ importHistory: false }))), 'n');
  assert.match(html, /Importing older sessions is off/);
  assert.doesNotMatch(html, /History: 5 older|last history import failed|Re-import history/);
});

test('detailsParts carries the setting values and changed keys for in-place updates', () => {
  const p = view.detailsParts(/** @type {any} */ (model({}, cfg({ monthlyBudget: 2500, dbPathRaw: '~/c/session-store.db' }))));
  assert.equal(p.values.monthlyBudget, 2500);
  assert.equal(p.values.dbPath, '~/c/session-store.db', 'the raw setting, not the resolved path');
  assert.deepEqual(p.changed.sort(), ['dbPath', 'monthlyBudget']);
  assert.match(p.pause, /data-pause="60"/);
  assert.match(view.detailsParts(/** @type {any} */ (model({ pausedUntil: NOW / 1000 + 60 }))).pause, /Resume now/);
  for (const k of ['header', 'data', 'hookWarn', 'pause']) assert.equal(typeof /** @type {any} */ (p)[k], 'string');
  // The page script is valid JavaScript.
  assert.doesNotThrow(() => new Function(view.SCRIPT));
});
