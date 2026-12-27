'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultValues } = require('../settings-migration');
const { computeStatus, toBudget } = require('../usage');
const view = require('../view');

const EVIL = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'&';
const NOW = Date.UTC(2026, 11, 22, 12);

/** @param {Record<string, any>} [over] */
function cfg(over = {}) {
  /** @type {Record<string, any>} */
  const c = {};
  Object.assign(c, defaultValues());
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
  const p = view.detailsParts(/** @type {any} */ (model({}, cfg({ monthlyBudgetUsd: 25, dbPathRaw: '~/c/session-store.db' }))));
  assert.equal(p.values.monthlyBudgetUsd, 25);
  assert.equal(p.values.dbPath, '~/c/session-store.db', 'the raw setting, not the resolved path');
  assert.deepEqual(p.changed.sort(), ['dbPath', 'monthlyBudgetUsd']);
  assert.match(p.pause, /data-pause="60"/);
  assert.match(view.detailsParts(/** @type {any} */ (model({ pausedUntil: NOW / 1000 + 60 }))).pause, /Resume now/);
  for (const k of ['header', 'data', 'hookWarn', 'pause']) assert.equal(typeof /** @type {any} */ (p)[k], 'string');
  // The page script is valid JavaScript.
  assert.doesNotThrow(() => new Function(view.SCRIPT));
});

/** A details object with plain values for the layout tests. */
function plainDetails(period = 'month') {
  const d = /** @type {any} */ (hostileDetails(period));
  d.daily = [{ day: '2026-12-21', credits: 200, calls: 9 }, { day: '2026-12-01', credits: 50, calls: 2 }];
  d.hourly = [{ hour: 9, credits: 40, calls: 3 }];
  d.monthly = [{ month: '2026-12', credits: 950, calls: 30 }, { month: '2026-11', credits: 2100, calls: 50 }];
  return d;
}
const liveSummary = { ...summary, lastSession: { id: 's', lastAt: new Date(NOW - 30000).toISOString(), summary: `LIVE${EVIL}`, cwd: '/r/proj', credits: 42, calls: 7, effort: 'max', model: 'm1', contextTokens: 500000 } };

test('live and top session summaries keep whole characters at the display limit', () => {
  const live = 'a'.repeat(159) + '😀';
  const top = 'b'.repeat(109) + '🚀';
  const details = plainDetails();
  details.topSessions[0].summary = top + 'extra';
  const summary = { ...liveSummary, lastSession: { ...liveSummary.lastSession, summary: live + 'extra' } };
  const html = markup(view.detailsHtml(/** @type {any} */ (model({ summary, details })), 'n'));
  for (const prefix of [live, top]) {
    assert.ok(html.includes(prefix));
    assert.ok(!html.includes(prefix + 'extra'));
  }
});

test('4.3: live session, budget, period, insights, charts, breakdowns, then settings', () => {
  const html = markup(view.detailsHtml(/** @type {any} */ (model({ summary: liveSummary, details: plainDetails() })), 'n'));
  const order = ['Live Copilot CLI session', 'class="budget"', 'role="toolbar"', 'Spend over time', '>Breakdown<', 'Most expensive sessions', 'id="more-metrics"', '<details id="settings">'];
  const at = order.map((s) => html.indexOf(s));
  at.forEach((i, k) => assert.ok(i > 0, `${order[k]} is present`));
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in this order');
  assert.ok(html.indexOf('</main>') < html.indexOf('<details id="settings">'), 'settings below the report');
  assert.match(html, /data-action="showSettings"/);
  assert.match(html, /Your budget: /, 'the header calls monthlyBudget a budget');
  assert.match(html, /effort max <span class="flag">expensive<\/span>/);
  assert.match(html, /context 500K tokens <span class="flag">large<\/span>/);
  assert.match(html, /LIVE&lt;script/);
  // Performance tiles moved behind "More metrics".
  assert.ok(html.indexOf('Time to first token') > html.indexOf('id="more-metrics"'));
});

test('2.7: the live panel counts the other live sessions', () => {
  const s = { ...liveSummary, liveSessions: [liveSummary.lastSession, { ...liveSummary.lastSession, id: 's2', credits: 158 }, { ...liveSummary.lastSession, id: 's3', credits: 42 }] };
  assert.match(markup(view.detailsHtml(/** @type {any} */ (model({ summary: s, details: plainDetails() })), 'n')), /2 more live sessions, \$2(\.00)?/);
});

test('DATA-2, DATA-4: no forecast from too few days; active hours count parallel calls once', () => {
  const d = plainDetails();
  Object.assign(d.totals, { credits: 200, timedCredits: 200, busyMs: 3600000, pricedBusyMs: 3600000, totalDurationMs: 4 * 3600000 });
  const m = model({ details: d });
  const html = markup(view.detailsHtml(/** @type {any} */ ({ ...m, status: { ...m.status, forecastInsufficientData: true, forecastCredits: 99900 } }), 'n'));
  assert.match(html, /not enough data for a forecast yet/);
  assert.doesNotMatch(html, /\$999/);
  assert.match(html, /Cost per active hour[^]{0,80}\$2(\.00)?</);
});

test('4.3: no live panel without a recent call; hidePrompts hides the live summary', () => {
  const old = { ...liveSummary, lastSession: { ...liveSummary.lastSession, lastAt: new Date(NOW - 3600000).toISOString() } };
  assert.doesNotMatch(view.detailsHtml(/** @type {any} */ (model({ summary: old, details: plainDetails() })), 'n'), /Live Copilot CLI session/);
  const hidden = markup(view.detailsHtml(/** @type {any} */ (model({ summary: liveSummary, details: plainDetails() }, cfg({ hidePrompts: true }))), 'n'));
  assert.match(hidden, /Live Copilot CLI session/);
  assert.doesNotMatch(hidden, /LIVE/);
});

test('4.4: daily chart with the daily budget line and a cumulative chart for this month', () => {
  const html = markup(view.detailsHtml(/** @type {any} */ (model({ details: plainDetails() })), 'n'));
  assert.match(html, /<svg class="chart" viewBox="0 0 720 220" role="img" aria-labelledby="ch-daily-t ch-daily-d"><title id="ch-daily-t">Daily spend<\/title><desc id="ch-daily-d">/);
  assert.match(html, /Daily budget \$0\.90/);
  assert.match(html, /<line class="ref"/);
  assert.match(html, /aria-labelledby="ch-cum-t ch-cum-d"/);
  assert.match(html, /<polyline class="cum"/);
  assert.match(html, /class="pace"/);
  assert.match(html, /Budget \$19\.00/);
  assert.match(html, /<title>Dec 21: \$2\.00 · 221% of the daily budget · 9 calls<\/title>/);
  assert.match(html, /<details class="astable" id="tbl-daily" data-keep><summary>Show as table<\/summary>/);
  assert.doesNotMatch(html, /NaN|undefined|Infinity/);
});

test('4.4: today charts hours, all time charts months against the monthly budget, other periods no cumulative chart', () => {
  const today = markup(view.detailsHtml(/** @type {any} */ (model({ details: plainDetails('today') })), 'n'));
  assert.match(today, /Spend by hour today/);
  assert.doesNotMatch(today, /ch-daily|ch-cum/);
  const all = markup(view.detailsHtml(/** @type {any} */ (model({ details: plainDetails('all') })), 'n'));
  assert.match(all, /Spend per calendar month/);
  assert.match(all, /Monthly budget \$19\.00/);
  assert.match(all, /Nov 2026/);
  const week = markup(view.detailsHtml(/** @type {any} */ (model({ details: plainDetails('week') })), 'n'));
  assert.match(week, /ch-daily/);
  assert.doesNotMatch(week, /ch-cum/);
  for (const h of [today, all, week]) assert.doesNotMatch(h, /NaN|Infinity/);
});

test('4.4: chart helpers: round dollar ticks, period days, bars without inline styles', () => {
  assert.deepEqual(view.ticks(950, 0.01), { top: 1000, list: [0, 250, 500, 750, 1000] });
  assert.deepEqual(view.ticks(0, 0.01).list, [0, 1]);
  assert.equal(view.ticks(130, 0).top, 150);
  const month = view.periodDays('month', new Date(2026, 11, 22, 12), 15);
  assert.equal(month.keys[0], '2026-12-15');
  assert.equal(month.keys.length, 31);
  assert.equal(month.keys[month.todayIdx], '2026-12-22');
  const week = view.periodDays('week', new Date(2026, 0, 3, 12), 1);
  assert.deepEqual([week.keys[0], week.keys[6], week.todayIdx], ['2025-12-28', '2026-01-03', 6]);
  const svg = view.barChart({ id: 'x', title: 'T <b>', desc: 'D', price: 0.01, fmt: String, ref: { value: 5, label: 'Ref <i>' },
    points: [{ label: 'a', value: 10, tip: 'tip <s>' }, { label: 'b', value: 0, tip: '' }] });
  assert.match(svg, /T &lt;b&gt;/);
  assert.match(svg, /tip &lt;s&gt;/);
  assert.match(svg, /Ref &lt;i&gt;/);
  assert.equal((svg.match(/class="col"/g) || []).length, 1, 'no column for a zero');
  assert.doesNotMatch(svg, /style=/);
});

test('6.7: the comparison line and tile deltas say the change in words', () => {
  const comparison = { period: 'month', label: 'the same point of the previous billing month', from: '2026-11-01T00:00:00.000Z', to: '2026-11-22T12:00:00.000Z',
    previous: { credits: 100, calls: 10, sessions: 2 }, previousFull: { credits: 300, calls: 20, sessions: 4, label: 'the whole previous billing month' } };
  const html = markup(view.detailsHtml(/** @type {any} */ (model({ details: plainDetails(), comparison })), 'n'));
  assert.match(html, /Compared with the same point of the previous billing month/);
  assert.match(html, /▲ 20% more than then/, '120 credits against 100');
  assert.match(html, /The whole previous billing month: \$3\.00/);
  assert.match(html, /▲ 200% more than before/, '30 calls against 10');
  // A comparison for another period (a stale one) is not shown.
  assert.doesNotMatch(view.detailsHtml(/** @type {any} */ (model({ details: plainDetails('week'), comparison })), 'n'), /Compared with/);
  assert.match(view.deltaHtml(50, 100, 'x'), /class="delta down">▼ 50% less than x/);
  assert.match(view.deltaHtml(100, 100.4, 'x'), /about the same as x/);
  assert.match(view.deltaHtml(5, 0, 'before'), /new: nothing before</);
  assert.equal(view.deltaHtml(0, 0, 'x'), '');
});

test('6.7: filterable tables, a filter box and name cells that set the filter', () => {
  const html = markup(view.detailsHtml(/** @type {any} */ (model({ details: plainDetails() })), 'n'));
  assert.match(html, /<input type="search" id="flt"/);
  assert.match(html, /<select id="flt-scope"/);
  for (const scope of ['repo', 'model', 'session', 'prompt', 'day']) assert.match(html, new RegExp(`class="tbl" data-filter="${scope}"`));
  assert.match(html, /<button class="link" data-set-filter="&lt;script&gt;alert\(1\)&lt;\/script&gt;&lt;img src=x onerror=alert\(2\)&gt;&quot;&#39;&amp;" data-scope="model"/);
  assert.match(view.table(['A'], ['<tr></tr>'], 'repo'), /<p class="muted nomatch" hidden>/);
  assert.doesNotMatch(view.table(['A'], ['<tr></tr>']), /data-filter|nomatch/);
  // The page script handles the filter and keeps disclosures open across updates.
  for (const s of ['applyFilter', 'setFilter', 'applyOpen', "'showSettings'", "'clearFilter'"]) assert.ok(view.SCRIPT.includes(s), s);
});

test('2.1: VS Code Chat cost is shown apart: partial, complete, not recorded, never $0', () => {
  const render = (/** @type {Record<string, any>} */ over) => {
    const details = hostileDetails();
    const cost = { credits: 810.3, requestsWithCost: 64, requestsWithoutCost: 453 };
    details.vscode = /** @type {any} */ ({
      totals: { requests: 517, sessions: 3, promptTokens: 10, ...cost, ...over },
      byModel: [{ model: 'partial', requests: 517, promptTokens: 5, ...cost }, { model: 'none', requests: 2, promptTokens: 5, credits: null, requestsWithCost: 0, requestsWithoutCost: 2 }],
      byWorkspace: [{ workspace: '/w/full', sessions: 1, requests: 4, promptTokens: 5, credits: 100, requestsWithCost: 4, requestsWithoutCost: 0 }],
      daily: [{ day: '2026-12-01', requests: 1, promptTokens: 5 }],
    });
    return markup(view.detailsHtml(/** @type {any} */ (model({ details }, cfg({ usdPerCredit: 0.01 }))), 'n'));
  };
  const row = (/** @type {string} */ html, /** @type {string} */ name) => (html.match(/<tr[ >].*?<\/tr>/gs) || []).find((r) => r.includes(name)) || '';
  const html = render({});
  assert.match(html, /Recorded cost<\/div><div class="v">\$8\.10<\/div><div class="s">recorded for 64 of 517 requests · counted in the budget above/);
  assert.match(row(html, '>partial<'), /\$8\.10 <span class="muted">\(64 of 517 requests\)/);
  assert.match(row(html, '>none<'), /<td class="n">not recorded<\/td>/);
  assert.match(row(html, '>full<'), /^<tr data-match="\/w\/full">/, 'the filter also matches the full path');
  assert.match(row(html, '>full<'), /<td class="n">\$1\.00<\/td>/);
  assert.match(row(html, '2026-12-01'), /not recorded/, 'a usage.js without the cost fields');
  assert.match(render({ credits: null, requestsWithCost: 0, requestsWithoutCost: 517 }), /<div class="v">not recorded<\/div><div class="s">VS Code recorded no cost/);
  assert.doesNotMatch(html, /tokens only|does not record cost/);
  const without = markup(view.detailsHtml(/** @type {any} */ (model({}, cfg({ showVscodeChat: false, usdPerCredit: 0.01 }))), 'n'));
  assert.doesNotMatch(without, /Recorded cost/);
});

/** The value and note of a tile. @param {string} html @param {string} label */
const tileText = (html, label) => {
  const m = html.match(new RegExp(`<div class="l">${label}[^]*?<div class="v">([^<]*)</div><div class="s">([^]*?)</div>`));
  return m ? [m[1], m[2]] : null;
};

test('figures no call recorded show a dash; partial ones say how much they cover', () => {
  const render = (/** @type {Record<string, any>} */ totals, /** @type {Record<string, any>} */ more = {}) => {
    const d = plainDetails();
    Object.assign(d, more);
    d.totals = { credits: 60, calls: 30, pricedCalls: 20, prompts: 4, promptCalls: 24, sessions: 2, firstAt: '', lastAt: '', ...totals };
    return markup(view.detailsHtml(/** @type {any} */ (model({ details: d }, cfg({ usdPerCredit: 0.01 }))), 'n'));
  };
  const partial = render({ promptCredits: 48, sessionCredits: 50, cacheMeasuredInput: 1000, cacheMeasuredReads: 250, cacheReadTokens: 900, inputTokens: 1000, missingMultipliers: 2, premiumRequests: 1.33 });
  assert.deepEqual(tileText(partial, 'Cost'), ['$0.60', 'partial: 20 of 30 calls priced']);
  assert.deepEqual(tileText(partial, 'Cost per prompt'), ['$0.12', '$0.03 per priced call']);
  assert.deepEqual(tileText(partial, 'Cost per session'), ['$0.25', '']);
  assert.deepEqual(tileText(partial, 'Prompts'), ['4', '6 calls per prompt']);
  assert.deepEqual(tileText(partial, 'Cache hit rate'), ['25%', '250 of 1K input tokens']);
  assert.deepEqual(tileText(partial, 'Premium requests'), ['1.33', 'partial: 2 without a multiplier']);

  const row = { calls: 3, credits: null, tokens: null, avgContext: null };
  const none = render({ credits: 0, pricedCalls: 0, promptCredits: null, sessionCredits: null, premiumRequests: null, avgDurationMs: null, outputTokensPerSec: null }, {
    byInitiator: [{ ...row, initiator: 'user' }], weekday: [{ ...row, weekday: 1, days: 1 }], daily: [{ ...row, day: '2026-12-21', sessions: 1 }],
    byModel: [{ ...row, model: 'm', multiplier: 0.33 }], topPrompts: [{ ...row, sid: 's', turn: 1, firstAt: null, lastAt: null }],
  });
  assert.deepEqual(tileText(none, 'Cost'), ['—', 'no cost recorded']);
  for (const label of ['Cost per prompt', 'Cost per session', 'Cache hit rate', 'Cost per active hour', 'Latency', 'Output speed', 'Premium requests']) assert.equal(tileText(none, label)?.[0], '—', label);
  assert.match(none, /<td>user<\/td><td class="n">3<\/td><td class="n">—<\/td><td class="n">—<\/td><td class="n">—<\/td>/);
  assert.match(none, /<td>Monday<\/td><td class="n">1<\/td><td class="n">3<\/td><td class="n">—<\/td><td class="n">—<\/td>/);
  assert.match(none, /<td>2026-12-21<\/td>(<td class="n">[^<]*<\/td>){4}<td class="n">—<\/td><td class="n">—<\/td>/);
  assert.match(none, /Dec 21: — · 3 calls/, 'the chart');
  assert.match(none, /×0\.33/);
  assert.match(none, /<td class="n">3<\/td><td>—<\/td><td class="n">—<\/td><\/tr>/, 'a prompt without times');
});

test('past days and months use completed per cent of the budget, in the table and in the chart', () => {
  const d = plainDetails('all');
  d.monthly = [{ month: '2026-11', credits: 1899.9, calls: 1 }, { month: '2026-10', credits: 901.8, calls: 1 }];
  const html = (/** @type {number} */ monthlyBudget) => markup(view.detailsHtml(/** @type {any} */ (model({ details: d }, cfg({ monthlyBudget }))), 'n')).split('Spend over time')[1].split('</main>')[0];
  assert.doesNotMatch(html(1900), /\b100%/);
  assert.equal((html(1900).match(/\b99%/g) || []).length, 3, 'chart, its table and the monthly table');
  assert.equal((html(1002).match(/\b90%/g) || []).length, 3);
});

test('chat averages cover the requests that recorded the figure', () => {
  const d = plainDetails();
  d.vscode.totals = { requests: 10, sessions: 1, promptTokens: null, toolRounds: 6, toolRoundSamples: 4, premiumRequests: 0.33, missingMultipliers: 0 };
  const html = markup(view.detailsHtml(/** @type {any} */ (model({ details: d })), 'n'));
  assert.deepEqual(tileText(html, 'Tool rounds'), ['6', '1.5 per request, recorded for 4 of 10']);
  assert.deepEqual(tileText(html, 'Prompt tokens'), ['—', 'avg — per request']);
  assert.match(html, /<div class="v">0\.33<\/div><div class="s">sum of the model multipliers/);
});

test('the live context is flagged from the limit on, as in the tooltip', () => {
  const s = { ...liveSummary, lastSession: { ...liveSummary.lastSession, contextTokens: 400000 } };
  assert.match(markup(view.detailsHtml(/** @type {any} */ (model({ summary: s, details: plainDetails() }, cfg({ warnContextTokens: 400000 }))), 'n')), /context 400K tokens <span class="flag">large/);
});

test('the scale of a table is computed once, not once per row', () => {
  let reads = 0;
  const d = plainDetails();
  d.topSessions = [];
  d.byRepo = Array.from({ length: 200 }, (_, i) => ({ repo: `r${i}`, sessions: 1, calls: 1, get credits() { reads += 1; return i; } }));
  view.detailsHtml(/** @type {any} */ (model({ details: d })), 'n');
  assert.ok(reads <= 200 * 8, `${reads} reads for 200 rows`);
});

test('missing prices: partial groups say so and get no share, average or per cent of the budget', () => {
  const d = plainDetails();
  const row = { calls: 3, pricedCalls: 2, credits: 10 };
  Object.assign(d, {
    totals: { ...d.totals, credits: 10, calls: 3, pricedCalls: 2 },
    byTokenType: [{ tokenType: 'constructor', tokens: 5, credits: 1 }],
    byInitiator: [{ ...row, initiator: 'user' }], weekday: [{ ...row, weekday: 1, days: 1 }], daily: [{ ...row, day: '2026-12-21', sessions: 1 }],
    byModel: [{ ...row, model: 'm', multiplier: 0.5, missingMultipliers: 2 }],
  });
  const sum = { ...summary, pricing: { month: 'partial', week: 'complete', day: 'complete', hour: 'unknown' } };
  const html = markup(view.detailsHtml(/** @type {any} */ (model({ details: d, summary: sum }, cfg({ usdPerCredit: 0.01 }))), 'n'));
  const partial = '\\$0\\.10 · partial cost \\(2 of 3 calls priced\\)';
  assert.match(html, new RegExp(`<td>user</td><td class="n">3</td><td class="n">—</td><td class="n">${partial}</td><td class="n">—</td>`));
  assert.match(html, new RegExp(`<td>Monday</td><td class="n">1</td><td class="n">3</td><td class="n">${partial}</td><td class="n">—</td>`));
  assert.match(html, new RegExp(`Dec 21: ${partial} · 3 calls`), 'the chart, without a per cent');
  assert.match(html, /<td>constructor<\/td>/);
  assert.match(html, /×0\.5 · 2 missing/);
  assert.match(tileText(html, 'This month')?.[1] || '', /at least 50%/);
  for (const label of ['Remaining', 'Per day left', 'Forecast']) assert.deepEqual(tileText(html, label), ['—', 'some calls have no recorded price'], label);
  assert.deepEqual(tileText(html, 'Last hour'), ['—', 'no recorded prices']);
});
