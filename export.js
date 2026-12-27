// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Export of usage data: one row per model call as CSV, the details view's breakdowns as JSON, a
 * readable Markdown report, and the monthly report for the current or previous billing cycle.
 *
 * Prompt text and session summaries are never exported by default. They can be included as
 * excerpts (the first 160 characters, as in the details view) only when hidePrompts is off and the
 * user picks it. The CSV has no text columns besides model, repository and branch.
 *
 * The formatters are pure; the queries use usage.runQuery; exportCommand drives the VS Code UI
 * through the `vscode` object it is given, so this module does not load `vscode` itself.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const usage = require('./usage');
const { budgetPercent } = require('./stats');
const { withChat } = require('./chat-budget');
const { num, usd, groupUsd, incompleteMonth, credits, percent, escapeMd, firstCodePoints } = require('./format');
const { PRODUCT } = require('./alerts');

const DAY_MS = 86400000;
/** Rows fetched per query for the CSV, well below runQuery's output buffer. */
const PAGE = 20000;

/** @typedef {import('./usage').Period} Period */
/** @typedef {{ start: Date | null, end: Date | null }} Range */
/** @typedef {'csv'|'json'|'md'} Format */

/** @param {number} n */
const pad = (n) => String(n).padStart(2, '0');
/** @param {Date} d Local calendar date as YYYY-MM-DD. */
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * Local-time bounds of a details-view period, as getDetails uses them.
 * @param {Period} period
 * @param {number} cycleStartDay
 * @param {Date} now
 * @returns {Range}
 */
function periodRange(period, cycleStartDay, now) {
  const day = (/** @type {number} */ back) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
  switch (period) {
    case 'today': return { start: day(0), end: null };
    case 'week': return { start: day(6), end: null };
    case '30d': return { start: day(29), end: null };
    case 'month': return { start: usage.billingCycle(cycleStartDay, now).start, end: null };
    default: return { start: null, end: null };
  }
}

/**
 * The current or the previous billing cycle.
 * @param {'current'|'previous'} which
 * @param {number} cycleStartDay
 * @param {Date} now
 * @returns {{ start: Date, end: Date }}
 */
function cycleRange(which, cycleStartDay, now) {
  const cur = usage.billingCycle(cycleStartDay, now);
  if (which === 'current') return cur;
  return usage.billingCycle(cycleStartDay, new Date(cur.start.getTime() - DAY_MS));
}

/**
 * "2026-12-01 to 2026-12-31" (the end is exclusive, so the last day shown is the day before).
 * @param {Range} r
 * @param {Date} now
 */
function rangeLabel(r, now) {
  const from = r.start ? ymd(r.start) : 'the first recorded call';
  const to = r.end ? ymd(new Date(r.end.getFullYear(), r.end.getMonth(), r.end.getDate() - 1)) : ymd(now);
  return `${from} to ${to}`;
}

/**
 * SQL condition on e.created_at, which is stored as UTC ISO-8601 and compared as a string. A period
 * without an end runs up to now, as in the details view: calls dated later are only in "All time".
 * @param {Range} r
 * @param {Date} [now]
 */
function rangeSql(r, now = new Date()) {
  /** @param {Date} d */
  const iso = (d) => {
    const s = d.toISOString().slice(0, 19);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(s)) throw new Error('Invalid date');
    return `'${s}'`;
  };
  const parts = [];
  if (r.start) parts.push(`e.created_at >= ${iso(r.start)}`);
  if (r.end) parts.push(`e.created_at < ${iso(r.end)}`);
  else if (r.start) parts.push(`e.created_at <= ${usage.untilExpr(now)}`);
  return parts.length ? parts.join(' AND ') : '1';
}

// ---------------------------------------------------------------- CSV

/**
 * One CSV field (RFC 4180). Text that a spreadsheet would run as a formula gets a leading quote.
 * @param {unknown} v
 */
function csvCell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  let s = String(v);
  // Some importers discard leading whitespace before interpreting a formula.
  if (/^[\t\r\n]/.test(s) || /^[=+\-@]/.test(s.trimStart())) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * @param {Array<{ key: string, header: string }>} columns
 * @param {Array<Record<string, any>>} rows
 */
function toCsv(columns, rows) {
  const lines = [columns.map((c) => csvCell(c.header)).join(',')];
  for (const r of rows) lines.push(columns.map((c) => csvCell(r[c.key])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** Columns of the per-call CSV. No prompt text, no session summary. */
const CALL_COLUMNS = [
  { key: 'createdAt', header: 'Time (UTC)' },
  { key: 'sessionId', header: 'Session' },
  { key: 'turn', header: 'Turn' },
  { key: 'repo', header: 'Repository / folder' },
  { key: 'branch', header: 'Branch' },
  { key: 'model', header: 'Model' },
  { key: 'initiator', header: 'Initiator' },
  { key: 'effort', header: 'Reasoning effort' },
  { key: 'inputTokens', header: 'Input tokens' },
  { key: 'cacheReadTokens', header: 'Cache read tokens' },
  { key: 'cacheWriteTokens', header: 'Cache write tokens' },
  { key: 'outputTokens', header: 'Output tokens' },
  { key: 'reasoningTokens', header: 'Reasoning tokens' },
  { key: 'credits', header: 'AI credits' },
  { key: 'usd', header: 'Cost (USD)' },
  { key: 'durationMs', header: 'Duration (ms)' },
];

/**
 * @param {Array<Record<string, any>>} rows Rows of queryCalls.
 * @param {Record<string, any>} cfg
 */
function callsCsv(rows, cfg) {
  const rate = num(cfg.usdPerCredit);
  return toCsv(CALL_COLUMNS, rows.map((r) => ({ ...r, usd: r.credits == null ? null : Math.round(num(r.credits) * rate * 1e6) / 1e6 })));
}

// ---------------------------------------------------------------- JSON

/** A home folder inside a text: /Users/x, /home/x, C:\Users\x, /mnt/c/Users/x, any letter case. */
const HOME_IN_TEXT = /(?<![\w.-])(?:[A-Za-z]:|\/mnt\/[a-z]|\/[a-z])?[/\\](?:Users|home)[/\\][^/\\\s"'`<>|:;,)\]]+/gi;

/**
 * Text with home folders shortened to "~", so a prompt excerpt does not name the user.
 * @param {unknown} v
 */
function hideHomes(v) {
  return String(v ?? '').split(os.homedir()).join('~').replace(HOME_IN_TEXT, '~');
}

/**
 * Count code points like SQLite substr, after shortening home paths.
 * @param {unknown} value
 * @param {number} limit
 */
function excerpt(value, limit) {
  return firstCodePoints(hideHomes(value), limit);
}

/**
 * The last part of a folder path or URI, so an export does not reveal where it is or the user name;
 * a home folder becomes "~". Repository names ("owner/name") are returned as they are.
 * @param {unknown} v
 */
function folderName(v) {
  let s = String(v ?? '');
  if (/^(?:[A-Za-z][\w+.-]*:\/\/|file:\/)/i.test(s)) {
    // Only the path identifies the folder. Remote authorities and view state are private.
    try {
      s = decodeURIComponent(new URL(s).pathname);
    } catch {
      return '';
    }
    if (!s || s === '/') return '';
  } else if (!/^(?:[/\\~]|[A-Za-z]:[/\\])/.test(s)) return s;
  const parts = s.split(/[/\\]+/).filter(Boolean);
  if (s === os.homedir() || /^(?:users|home)$/i.test(parts[parts.length - 2] || '')) return '~';
  return parts.pop() || s;
}

/**
 * Shortens every folder path in a Details-like object, and the home folders in its texts, in place.
 * @param {any} v
 * @returns {any}
 */
function foldersOnly(v) {
  if (!v || typeof v !== 'object') return v;
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === 'string' && ['repo', 'cwd', 'workspace'].includes(k)) v[k] = folderName(x);
    else if (typeof x === 'string' && ['prompt', 'summary'].includes(k)) v[k] = hideHomes(x);
    else foldersOnly(x);
  }
  return v;
}

/**
 * A copy of a Details-like object without prompt text and session summaries, unless included.
 * @param {Record<string, any>} d
 * @param {boolean} includePrompts
 */
function sanitizeDetails(d, includePrompts) {
  const copy = foldersOnly(JSON.parse(JSON.stringify(d)));
  if (includePrompts) return copy;
  for (const r of copy.topPrompts || []) delete r.prompt;
  for (const r of copy.topSessions || []) delete r.summary;
  return copy;
}

/**
 * @param {Record<string, any>} d Details (or the monthly report's data).
 * @param {{ label: string, range: Range, cfg: Record<string, any>, includePrompts: boolean, now: Date, budget?: Record<string, any> }} ctx
 */
function toJson(d, ctx) {
  return `${JSON.stringify({
    generator: PRODUCT,
    generatedAt: ctx.now.toISOString(),
    period: { label: ctx.label, start: ctx.range.start ? ctx.range.start.toISOString() : null, end: ctx.range.end ? ctx.range.end.toISOString() : null },
    usdPerCredit: num(ctx.cfg.usdPerCredit),
    monthlyBudgetCredits: num(ctx.cfg.monthlyBudget),
    includesPromptText: ctx.includePrompts,
    ...(ctx.budget ? { budget: ctx.budget } : {}),
    ...sanitizeDetails(d, ctx.includePrompts),
  }, null, 2)}\n`;
}

// ---------------------------------------------------------------- Markdown

/**
 * A Markdown table cell: one line, Markdown and the pipe escaped.
 * @param {unknown} v
 */
function mdCell(v) {
  return escapeMd(String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim());
}

/**
 * @param {string[]} headers A leading '#' right-aligns the column (numbers).
 * @param {string[][]} rows Cells already formatted; text cells must come through mdCell.
 */
function mdTable(headers, rows) {
  if (!rows.length) return '_No data._\n';
  const head = headers.map((h) => h.replace(/^#/, ''));
  const align = headers.map((h) => (h.startsWith('#') ? '---:' : '---'));
  return [head, align, ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n') + '\n';
}

/** Completed per cent, one decimal below 10 %. @param {unknown} p */
const pctText = (p) => `${num(p) < 10 ? Math.floor(num(p) * 10) / 10 : percent(p)}%`;

/**
 * @typedef {Object} ReportContext
 * @property {string} title
 * @property {string} label Period name, e.g. "This month".
 * @property {Range} range
 * @property {Record<string, any>} cfg
 * @property {boolean} includePrompts
 * @property {Date} now
 * @property {{ budgetCredits: number, usedPct: number, forecastCredits?: number, overCredits: number, chatCredits?: number, incomplete?: boolean }} [budget] chatCredits: the VS Code Chat part.
 *   incomplete: some calls have no recorded price, so the use is a lower bound.
 */

/**
 * The Markdown report of a Details-like object.
 * @param {Record<string, any>} d
 * @param {ReportContext} ctx
 */
function markdownReport(d, ctx) {
  const { cfg } = ctx;
  const $ = (/** @type {unknown} */ c) => usd(c, cfg);
  const n = (/** @type {unknown} */ v) => Math.round(num(v)).toLocaleString('en-US');
  const tok = (/** @type {unknown} */ v) => (v == null ? '—' : n(v));
  const t = d.totals || {};
  const total = num(t.credits);
  const calls = num(t.calls);
  const priced = num(t.pricedCalls ?? calls);
  const share = (/** @type {unknown} */ c) => (c != null && total > 0 && priced >= calls ? `${Math.round((num(c) / total) * 100)}%` : '—');
  const list = (/** @type {string} */ k) => (Array.isArray(d[k]) ? d[k] : []);
  const out = [];

  out.push(`# ${mdCell(ctx.title)}\n`);
  out.push(`${mdCell(`${ctx.label}: ${rangeLabel(ctx.range, ctx.now)}`)}  \nGenerated by ${PRODUCT} on ${mdCell(ctx.now.toLocaleString('en-US'))}. Amounts in USD at ${mdCell(`$${num(cfg.usdPerCredit)}`)} per AI credit.\n`);

  out.push('## Summary\n');
  const summary = [
    ['Cost', calls && !priced ? '—' : $(total)],
    ['AI credits', calls && !priced ? '—' : credits(total)],
    ['Model calls', n(calls)],
    ...(priced < calls ? [['Calls without a recorded cost', n(calls - priced)]] : []),
    ['Sessions', n(t.sessions)],
    ['Prompts', n(t.prompts)],
    ['Input tokens', tok(t.inputTokens)],
    ['Cache read tokens', tok(t.cacheReadTokens)],
    ['Output tokens', tok(t.outputTokens)],
  ];
  if (ctx.budget) {
    const b = ctx.budget;
    summary.push(['Monthly budget', $(b.budgetCredits)], ['Budget used', `${b.incomplete ? 'at least ' : ''}${pctText(b.usedPct)}`]);
    if (num(b.chatCredits) > 0) summary.push(['Local chat, counted in the budget', $(b.chatCredits)]);
    if (b.forecastCredits !== undefined) summary.push(['Forecast to the end of the cycle', $(b.forecastCredits)]);
    if (num(b.overCredits) > 0) summary.push(['Over budget', $(b.overCredits)]);
  }
  out.push(mdTable(['Measure', '#Value'], summary));

  out.push('## Models\n');
  out.push(mdTable(['Model', '#Calls', '#Cost', '#Share'], list('byModel').map((r) => [mdCell(r.model || '(unknown)'), n(r.calls), groupUsd(r, cfg), share(r.credits)])));
  out.push('## Reasoning effort\n');
  out.push(mdTable(['Effort', '#Calls', '#Cost', '#Share'], list('byEffort').map((r) => [mdCell(r.effort), n(r.calls), groupUsd(r, cfg), share(r.credits)])));
  out.push('## Who made the calls\n');
  out.push(mdTable(['Initiator', '#Calls', '#Cost', '#Share'], list('byInitiator').map((r) => [mdCell(r.initiator), n(r.calls), groupUsd(r, cfg), share(r.credits)])));
  out.push('## Repositories\n');
  out.push(mdTable(['Repository / folder', '#Sessions', '#Calls', '#Cost', '#Share'], list('byRepo').map((r) => [mdCell(folderName(r.repo)), n(r.sessions), n(r.calls), groupUsd(r, cfg), share(r.credits)])));

  out.push('## Most expensive sessions\n');
  const withText = ctx.includePrompts;
  out.push(mdTable(
    ['Session', 'Folder', ...(withText ? ['Summary'] : []), '#Calls', '#Cost', 'Last call (UTC)'],
    list('topSessions').map((r) => [
      mdCell(r.id), mdCell(folderName(r.cwd)),
      ...(withText ? [mdCell(excerpt(r.summary, 110))] : []),
      n(r.calls), groupUsd(r, cfg), mdCell(String(r.lastAt || '').slice(0, 16).replace('T', ' ')),
    ])
  ));
  out.push('## Most expensive prompts\n');
  if (!withText) out.push('Prompt text is not included in this export.\n');
  out.push(mdTable(
    ['Session', '#Turn', ...(withText ? ['Prompt'] : []), '#Calls', '#Cost'],
    list('topPrompts').map((r) => [mdCell(r.sid), n(r.turn), ...(withText ? [mdCell(excerpt(r.prompt, 160))] : []), n(r.calls), groupUsd(r, cfg)])
  ));

  out.push('## Daily\n');
  out.push(mdTable(['Day', '#Calls', '#Sessions', '#Cost'], list('daily').map((r) => [mdCell(r.day), n(r.calls), n(r.sessions), groupUsd(r, cfg)])));
  return out.join('\n');
}

/**
 * Default file name: copilot-spend-month-2026-12-22.csv for a period (dated by the export day),
 * copilot-spend-report-2026-11.md for the monthly report (named by the cycle's first month).
 * @param {string} what Period id, or 'report'.
 * @param {Format} format
 * @param {Date} date Export day, or the cycle start for the report.
 */
function defaultFileName(what, format, date) {
  const stamp = what === 'report' ? ymd(date).slice(0, 7) : ymd(date);
  return `copilot-spend-${what.replace(/[^A-Za-z0-9-]/g, '')}-${stamp}.${format}`;
}

// ---------------------------------------------------------------- Queries

// .0: total_nano_aiu is an INTEGER column, and integer division would drop the fraction of a credit.
const CR = `/ ${usage.NANO_PER_CREDIT}.0`;
// A session can appear in the store and in history.db; take one row per id.
const SES = 'LEFT JOIN (SELECT id, MAX(repository) AS repository, MAX(cwd) AS cwd, MAX(branch) AS branch, MAX(summary) AS summary FROM ses GROUP BY id) s ON s.id = e.session_id';

/**
 * Every model call in the range, oldest first, in pages.
 * @param {string} dbPath
 * @param {string} historyPath
 * @param {Range} range
 * @param {Date} [now]
 */
async function queryCalls(dbPath, historyPath, range, now = new Date()) {
  /** @type {Array<Record<string, any>>} */
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await usage.runQuery(dbPath, `SELECT e.created_at AS createdAt, e.session_id AS sessionId, e.turn_index AS turn,
        COALESCE(NULLIF(s.repository, ''), s.cwd) AS repo, s.branch AS branch, e.model AS model, e.initiator AS initiator,
        e.reasoning_effort AS effort, e.input_tokens AS inputTokens, e.cache_read_tokens AS cacheReadTokens,
        e.cache_write_tokens AS cacheWriteTokens, e.output_tokens AS outputTokens, e.reasoning_tokens AS reasoningTokens,
        e.total_nano_aiu ${CR} AS credits, e.duration_ms AS durationMs
      FROM ev e ${SES} WHERE ${rangeSql(range, now)}
      ORDER BY e.created_at, e.session_id, e.turn_index LIMIT ${PAGE} OFFSET ${offset}`, historyPath);
    for (const r of page) rows.push({ ...r, repo: folderName(r.repo) });
    if (page.length < PAGE) return rows;
  }
}

/** @typedef {Array<Record<string, any>>} Rows */
/**
 * @typedef {Object} RangeReport
 * @property {Record<string, any>} totals
 * @property {Rows} byModel
 * @property {Rows} byEffort
 * @property {Rows} byInitiator
 * @property {Rows} byRepo
 * @property {Rows} topSessions
 * @property {Rows} topPrompts
 * @property {Rows} daily
 */

/**
 * The report's breakdowns for an arbitrary range (getDetails covers only periods up to now).
 * Field names match getDetails.
 * @param {string} dbPath
 * @param {string} historyPath
 * @param {Range} range
 * @param {number} topN
 * @returns {Promise<RangeReport>}
 */
async function queryRange(dbPath, historyPath, range, topN) {
  const W = rangeSql(range);
  // Calls without a session count in the totals but are no session or prompt.
  const SID = usage.sessionId('e.session_id');
  const TOP = Math.min(200, Math.max(1, Math.floor(Number(topN) || 15)));
  const q = (/** @type {string} */ sql) => usage.runQuery(dbPath, sql, historyPath);
  const by = (/** @type {string} */ expr, /** @type {string} */ as) =>
    q(`SELECT ${expr} AS ${as}, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits FROM ev e WHERE ${W} GROUP BY 1 ORDER BY credits DESC`);
  const [totals, prompts, byModel, byEffort, byInitiator, byRepo, topSessions, topPrompts, daily] = await Promise.all([
    q(`SELECT COUNT(*) AS calls, COALESCE(SUM(e.total_nano_aiu), 0) ${CR} AS credits, COUNT(e.total_nano_aiu) AS pricedCalls,
        SUM(e.input_tokens) AS inputTokens, SUM(e.output_tokens) AS outputTokens,
        SUM(e.cache_read_tokens) AS cacheReadTokens, SUM(e.cache_write_tokens) AS cacheWriteTokens,
        SUM(e.reasoning_tokens) AS reasoningTokens, COUNT(DISTINCT ${SID}) AS sessions,
        MIN(e.created_at) AS firstAt, MAX(e.created_at) AS lastAt
      FROM ev e WHERE ${W}`),
    // As in the details view: the turns with a model call in the period.
    q(`SELECT COUNT(*) AS prompts FROM (SELECT 1 FROM ev e WHERE ${W} AND e.turn_index IS NOT NULL AND ${SID} IS NOT NULL GROUP BY e.session_id, e.turn_index)`),
    by("COALESCE(e.model, '(unknown)')", 'model'),
    by("COALESCE(NULLIF(e.reasoning_effort, ''), '(none)')", 'effort'),
    by("COALESCE(NULLIF(e.initiator, ''), '(unknown)')", 'initiator'),
    q(`SELECT COALESCE(NULLIF(s.repository, ''), s.cwd, '(unknown)') AS repo, COUNT(DISTINCT ${SID}) AS sessions,
        COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits
      FROM ev e ${SES} WHERE ${W} GROUP BY repo ORDER BY credits DESC LIMIT ${TOP}`),
    q(`SELECT e.session_id AS id, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits, MIN(e.created_at) AS firstAt,
        MAX(e.created_at) AS lastAt, s.cwd AS cwd, s.summary AS summary
      FROM ev e ${SES} WHERE ${W} AND ${SID} IS NOT NULL GROUP BY e.session_id ORDER BY credits DESC LIMIT ${TOP}`),
    q(`WITH top AS (SELECT e.session_id AS sid, e.turn_index AS turn, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits
        FROM ev e WHERE ${W} AND e.turn_index IS NOT NULL AND ${SID} IS NOT NULL GROUP BY e.session_id, e.turn_index ORDER BY credits DESC LIMIT ${TOP})
      SELECT top.*, (SELECT substr(t.user_message, 1, 160) FROM trn t WHERE t.session_id = top.sid AND t.turn_index = top.turn LIMIT 1) AS prompt
      FROM top ORDER BY top.credits DESC`),
    q(`SELECT date(local_time(e.created_at)) AS day, COUNT(*) AS calls, COUNT(e.total_nano_aiu) AS pricedCalls, SUM(e.total_nano_aiu) ${CR} AS credits,
        COUNT(DISTINCT ${SID}) AS sessions
      FROM ev e WHERE ${W} GROUP BY day ORDER BY day DESC`),
  ]);
  return {
    totals: { ...(totals[0] || {}), prompts: Number(prompts[0]?.prompts || 0) },
    byModel, byEffort, byInitiator, byRepo, topSessions, topPrompts, daily,
  };
}

/**
 * The recorded cost of VS Code Chat in the range, in credits; 0 without imported history or when
 * that history was built before the cost was read.
 * @param {string} dbPath
 * @param {string} historyPath
 * @param {Range} range
 */
async function chatInRange(dbPath, historyPath, range) {
  if (!historyPath) return 0;
  const [col] = await usage.runQuery(dbPath, "SELECT COUNT(*) AS n FROM pragma_table_info('vsc') WHERE name = 'credits'", historyPath);
  if (!Number(col?.n)) return 0;
  const [r] = await usage.runQuery(dbPath, `SELECT SUM(e.credits) AS c FROM vsc e WHERE ${rangeSql(range)}
      AND NOT EXISTS (SELECT 1 FROM main.assistant_usage_events u WHERE u.session_id = e.session_id)`, historyPath);
  return num(r?.c);
}

// ---------------------------------------------------------------- Command

/**
 * @typedef {Object} ExportDeps
 * @property {Record<string, any> & { dbPath: string }} cfg
 * @property {string} historyPath '' when imported history is off.
 * @property {(what: string, err: unknown) => void} logError
 * @property {Date} [now]
 */

/**
 * The export command: what, which format, prompt excerpts or not, where; then writes the file.
 * @param {any} vscode The vscode module.
 * @param {ExportDeps} deps
 */
async function exportCommand(vscode, deps) {
  const { cfg, historyPath } = deps;
  const now = deps.now || new Date();
  if (!fs.existsSync(cfg.dbPath)) {
    vscode.window.showInformationMessage(`${PRODUCT}: there is no Copilot CLI usage to export yet.`);
    return;
  }
  const what = await vscode.window.showQuickPick([
    ...Object.entries(usage.PERIOD_LABELS).map(([id, label]) => ({ label, description: 'CSV, JSON or Markdown', id, cycle: '' })),
    { label: 'Monthly report: this billing month', description: 'Markdown', id: 'month', cycle: 'current' },
    { label: 'Monthly report: previous billing month', description: 'Markdown', id: '', cycle: 'previous' },
  ], { title: `${PRODUCT}: export`, placeHolder: 'What to export' });
  if (!what) return;

  /** @type {Format} */
  let format = 'md';
  if (!what.cycle) {
    const f = await vscode.window.showQuickPick([
      { label: 'CSV', description: 'One row per model call, for spreadsheets', format: 'csv' },
      { label: 'JSON', description: 'Every breakdown of the details view', format: 'json' },
      { label: 'Markdown', description: 'A readable report with tables', format: 'md' },
    ], { title: `${PRODUCT}: export ${what.label}`, placeHolder: 'Format' });
    if (!f) return;
    format = f.format;
  }

  let includePrompts = false;
  if (format !== 'csv' && !cfg.hidePrompts) {
    const p = await vscode.window.showQuickPick([
      { label: 'Without prompt text', description: 'Recommended for sharing', include: false },
      { label: 'With prompt and session excerpts', description: 'First 160 characters of each prompt', include: true },
    ], { title: `${PRODUCT}: export`, placeHolder: 'Prompt text' });
    if (!p) return;
    includePrompts = p.include;
  }

  const cycleStartDay = Number(cfg.billingCycleStartDay) || 1;
  /** @type {Range} */
  let range = periodRange(what.id, cycleStartDay, now);
  if (what.cycle === 'previous') range = cycleRange('previous', cycleStartDay, now);
  const fileName = what.cycle ? defaultFileName('report', format, /** @type {Date} */ (range.start)) : defaultFileName(what.id, format, now);
  const filters = { csv: { CSV: ['csv'] }, json: { JSON: ['json'] }, md: { Markdown: ['md'] } }[format];
  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(os.homedir(), fileName)),
    filters,
    saveLabel: 'Export',
    title: `${PRODUCT}: export ${what.label}`,
  });
  if (!uri) return;

  try {
    let text;
    if (format === 'csv') {
      text = callsCsv(await queryCalls(cfg.dbPath, historyPath, range, now), cfg);
    } else {
      const opts = { cycleStartDay, topN: cfg.topN };
      /** @type {Record<string, any>} */
      let data;
      /** @type {ReportContext['budget']} */
      let budget;
      if (what.cycle === 'previous') {
        data = await queryRange(cfg.dbPath, historyPath, range, cfg.topN);
        const chatCredits = await chatInRange(cfg.dbPath, historyPath, range);
        const used = num(data.totals.credits) + chatCredits;
        budget = { budgetCredits: num(cfg.monthlyBudget), usedPct: budgetPercent(used, num(cfg.monthlyBudget)), overCredits: Math.max(0, used - num(cfg.monthlyBudget)), chatCredits, incomplete: num(data.totals.pricedCalls) < num(data.totals.calls) };
      } else {
        data = await usage.getDetails(cfg.dbPath, what.id, historyPath, opts);
        if (what.cycle) {
          const summary = withChat(await usage.getSummary(cfg.dbPath, historyPath, opts));
          const st = usage.computeStatus(summary, usage.toBudget(cfg), now);
          budget = { budgetCredits: num(cfg.monthlyBudget), usedPct: st.monthPct, ...(st.forecastInsufficientData || incompleteMonth(summary) ? {} : { forecastCredits: st.forecastCredits }), overCredits: st.overBudgetCredits, chatCredits: summary.chatMonthCredits, incomplete: incompleteMonth(summary) };
        }
      }
      const label = what.cycle ? (what.cycle === 'current' ? 'This billing month' : 'Previous billing month') : what.label;
      const ctx = { title: what.cycle ? `${PRODUCT}: monthly report` : `${PRODUCT}: usage report`, label, range, cfg, includePrompts, now, budget };
      text = format === 'json' ? toJson(data, ctx) : markdownReport(data, ctx);
    }
    fs.writeFileSync(uri.fsPath, text, { mode: 0o600 });
    const open = await vscode.window.showInformationMessage(`${PRODUCT}: exported to ${uri.fsPath}.`, 'Open');
    if (open === 'Open') await vscode.commands.executeCommand('vscode.open', uri);
  } catch (err) {
    deps.logError('Export failed', err);
    vscode.window.showErrorMessage(`${PRODUCT}: the export failed. See the log for details.`);
  }
}

module.exports = {
  CALL_COLUMNS, periodRange, cycleRange, rangeLabel, rangeSql, csvCell, toCsv, callsCsv, folderName, hideHomes, sanitizeDetails, toJson,
  mdCell, mdTable, markdownReport, defaultFileName, queryCalls, queryRange, chatInRange, exportCommand,
};
