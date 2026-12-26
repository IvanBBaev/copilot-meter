// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * `copilot-meter report`: option parsing, the hook's config.env, and the cost report with its
 * period and breakdown options. Shared helpers for the other CLI commands live here too. No VS Code
 * API; reads the Copilot CLI session store read-only through usage.js.
 */

const fs = require('fs');
const { getSummary, computeStatus, billingCycle, runQuery, utcTime, untilExpr, sessionId, label, NANO_PER_CREDIT } = require('./usage');
const { withChat, chatFromConfig } = require('./chat-budget');
const { budgetPercent } = require('./stats');
const { num, int, credits, percent, usd, periodPercent, incompleteMonth, pricingNote } = require('./format');

/** @typedef {import('./usage').Summary} Summary */

const PERIODS = /** @type {const} */ (['today', 'week', 'month', '30d', 'all']);
const GROUPS = /** @type {const} */ (['model', 'repo', 'effort', 'day', 'session']);

/** @typedef {typeof PERIODS[number]} ReportPeriod */
/** @typedef {typeof GROUPS[number]} ReportGroup */

/** @type {Record<ReportPeriod, string>} */
const PERIOD_TITLES = { today: 'Today', week: 'Last 7 days', month: 'This billing month', '30d': 'Last 30 days', all: 'All time' };

/** @type {Record<ReportGroup, string>} */
const GROUP_TITLES = { model: 'Model', repo: 'Repository', effort: 'Effort', day: 'Day', session: 'Session' };

/**
 * Parses `--name value`, `--name=value` and boolean `--flag` options.
 * @param {string[]} args
 * @param {Record<string, 'string' | 'boolean'>} spec Option names without the leading dashes.
 * @returns {{ ok: true, options: Record<string, string | boolean> } | { ok: false, error: string }}
 */
function parseOptions(args, spec) {
  /** @type {Record<string, string | boolean>} */
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const m = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/.exec(arg);
    if (!m || !(m[1] in spec)) return { ok: false, error: `Unknown option: ${arg}` };
    const [, name, inline] = m;
    if (spec[name] === 'boolean') {
      if (inline !== undefined) return { ok: false, error: `--${name} takes no value` };
      options[name] = true;
      continue;
    }
    const value = inline !== undefined ? inline : args[++i];
    if (value === undefined || value === '' || (inline === undefined && value.startsWith('--'))) {
      return { ok: false, error: `--${name} needs a value` };
    }
    options[name] = value;
  }
  return { ok: true, options };
}

/**
 * Settings names the hook reads from config.env (see hook-lifecycle.js hookConfigText).
 */
const KNOWN_CONFIG_KEYS = new Set([
  'TOKEN_ALERT_MONTHLY_BUDGET', 'TOKEN_ALERT_USD_PER_CREDIT', 'TOKEN_ALERT_WORKDAYS', 'TOKEN_ALERT_CYCLE_START_DAY',
  'TOKEN_ALERT_THROTTLE_SEC', 'TOKEN_ALERT_SYSTEM_ALERTS', 'TOKEN_ALERT_POPUPS', 'TOKEN_ALERT_MAX_EFFORT_NOTICE', 'TOKEN_ALERT_SESSION_SUMMARY',
  'TOKEN_ALERT_HARD_STOP', 'TOKEN_ALERT_HARD_STOP_PROMPT', 'TOKEN_ALERT_HARD_STOP_SESSION', 'TOKEN_ALERT_HARD_STOP_DAY', 'TOKEN_ALERT_HARD_STOP_MONTH',
  'TOKEN_ALERT_HARD_STOP_MAX_EFFORT', 'TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL', 'TOKEN_ALERT_HARD_STOP_ASK',
  'TOKEN_ALERT_HARD_STOP_ASK_TIMEOUT', 'TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS', 'TOKEN_ALERT_HARD_STOP_FAIL_CLOSED',
  'TOKEN_ALERT_CHAT_MONTH', 'TOKEN_ALERT_CHAT_DAY', 'TOKEN_ALERT_CHAT_DATE',
]);

/**
 * @typedef {Object} HookConfig
 * @property {boolean} exists
 * @property {Record<string, number>} values Accepted TOKEN_ALERT_* values; the first line for a name wins, as in the hook.
 * @property {number[]} ignoredLines 1-based numbers of non-blank lines the hook ignores.
 * @property {string[]} unknownKeys Well-formed TOKEN_ALERT_* names the hook does not read.
 * @property {string} error Read error other than a missing file.
 */

/**
 * Reads config.env the way the hook does: only `TOKEN_ALERT_<NAME>=<number>` lines count.
 * @param {string} file
 * @returns {HookConfig}
 */
function readHookConfig(file) {
  /** @type {HookConfig} */
  const cfg = { exists: false, values: {}, ignoredLines: [], unknownKeys: [], error: '' };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code !== 'ENOENT') cfg.error = code || String(err);
    return cfg;
  }
  cfg.exists = true;
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || line.trim().startsWith('#')) return;
    const eq = line.indexOf('=');
    const name = eq < 0 ? line : line.slice(0, eq);
    const value = eq < 0 ? '' : line.slice(eq + 1);
    if (!/^TOKEN_ALERT_[A-Z_]+$/.test(name) || !/^[0-9]+(\.[0-9]+)?$/.test(value)) {
      cfg.ignoredLines.push(i + 1);
      return;
    }
    if (!KNOWN_CONFIG_KEYS.has(name) && !cfg.unknownKeys.includes(name)) cfg.unknownKeys.push(name);
    if (!(name in cfg.values)) cfg.values[name] = Number(value);
  });
  return cfg;
}

/**
 * @typedef {Object} CliBudget
 * @property {number} monthlyBudget
 * @property {number} usdPerCredit
 * @property {number} workdays
 * @property {number} cycleStartDay
 */

/**
 * The budget shared with the hook: config.env, then the environment, then the hook's defaults.
 * @param {Record<string, number>} values
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {CliBudget}
 */
function budgetFrom(values, env = process.env) {
  /** @param {string} name @param {number} fallback */
  const get = (name, fallback) => values[name] ?? (/^[0-9]+(\.[0-9]+)?$/.test(env[name] || '') ? Number(env[name]) : fallback);
  const day = Math.floor(get('TOKEN_ALERT_CYCLE_START_DAY', 1));
  return {
    monthlyBudget: get('TOKEN_ALERT_MONTHLY_BUDGET', 1900) || 1900,
    usdPerCredit: get('TOKEN_ALERT_USD_PER_CREDIT', 0.01),
    workdays: Math.min(31, Math.floor(get('TOKEN_ALERT_WORKDAYS', 21)) || 21),
    cycleStartDay: Math.min(28, Math.max(1, day)),
  };
}

/**
 * Local midnight of a YYYY-MM-DD date, or null when it is not a real date.
 * @param {string} text
 */
function parseDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const date = new Date(y, mo, d);
  return date.getFullYear() === y && date.getMonth() === mo && date.getDate() === d ? date : null;
}

/**
 * Local start of a report period, or null for all time. "month" is the billing month.
 * @param {ReportPeriod} period
 * @param {number} cycleStartDay
 * @param {Date} [now]
 * @returns {Date | null}
 */
function periodStart(period, cycleStartDay, now = new Date()) {
  const midnight = (/** @type {number} */ daysBack) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
  switch (period) {
    case 'today': return midnight(0);
    case 'week': return midnight(6);
    case '30d': return midnight(29);
    case 'month': return billingCycle(cycleStartDay, now).start;
    default: return null;
  }
}

/**
 * A UTC timestamp in the form created_at is compared with ("2026-12-18T12:54:43").
 * @param {Date} d
 */
function sqlTime(d) {
  return d.toISOString().slice(0, 19);
}

/**
 * @typedef {Object} ReportRequest
 * @property {ReportPeriod} period
 * @property {ReportGroup} by
 * @property {Date | null} since Start chosen with --since (local midnight).
 * @property {boolean} verbose Include session summaries and working directories.
 */

/**
 * @typedef {Object} ReportRow
 * @property {string} key
 * @property {number} calls
 * @property {number} sessions
 * @property {number | null} credits null when none of the calls has a recorded price.
 * @property {number} pricedCalls Calls with a recorded price.
 * @property {number | null} share Percent of the period's credits; null when some of its calls have no price.
 * @property {string} firstAt
 * @property {string} lastAt
 * @property {string} [summary] Session summary (start of the first prompt), only with --verbose.
 * @property {string} [cwd] Session working directory, only with --verbose.
 */

/**
 * @typedef {Object} PeriodReport
 * @property {ReportPeriod} period
 * @property {ReportGroup} by
 * @property {string | null} since The --since date, ISO 8601 (null = not given).
 * @property {string | null} from Start of the report, ISO 8601 (null = all time).
 * @property {string} to
 * @property {{ calls: number, sessions: number, credits: number | null, pricedCalls: number }} totals
 * @property {ReportRow[]} rows
 */

/**
 * Usage in a period, grouped by one dimension.
 * @param {string} db
 * @param {ReportRequest} req
 * @param {CliBudget} budget
 * @param {Date} [now]
 * @returns {Promise<PeriodReport>}
 */
async function periodReport(db, req, budget, now = new Date()) {
  // usage.js checks the store's tables on every open, so sessions exists here.
  const starts = [periodStart(req.period, budget.cycleStartDay, now), req.since].filter((d) => d !== null);
  const from = starts.length ? new Date(Math.max(...starts.map((d) => /** @type {Date} */ (d).getTime()))) : null;
  const at = utcTime('e.created_at');
  const sid = sessionId('e.session_id');
  const where = from ? `WHERE ${at} >= '${sqlTime(from)}' AND ${at} <= ${untilExpr(now)}` : '';
  const join = 'LEFT JOIN sessions s ON s.id = e.session_id';
  const cwdFallback = req.verbose ? 's.cwd, ' : '';

  /** @type {Record<ReportGroup, string>} */
  const keys = {
    model: `COALESCE(${label('e.model')}, '(unknown)')`,
    effort: `COALESCE(${label('e.reasoning_effort')}, '(none)')`,
    day: `COALESCE(date(${at}, 'localtime'), '(no date)')`,
    session: `COALESCE(${sid}, '(no session)')`,
    repo: `COALESCE(NULLIF(s.repository, ''), ${cwdFallback}'(no repository)')`,
  };
  const extra = req.by === 'session' && req.verbose ? ', MAX(s.summary) AS summary, MAX(s.cwd) AS cwd' : '';
  const order = req.by === 'day' ? 'key' : 'credits DESC, key';

  const [rows, totals] = await Promise.all([
    runQuery(db, `SELECT ${keys[req.by]} AS key, COUNT(*) AS calls, COUNT(DISTINCT ${sid}) AS sessions,
        SUM(e.total_nano_aiu) / ${NANO_PER_CREDIT}.0 AS credits, COUNT(e.total_nano_aiu) AS pricedCalls,
        MIN(${at}) AS firstAt, MAX(${at}) AS lastAt${extra}
      FROM assistant_usage_events e ${req.by === 'repo' || extra ? join : ''} ${where}
      GROUP BY key ORDER BY ${order}`),
    runQuery(db, `SELECT COUNT(*) AS calls, COUNT(DISTINCT ${sid}) AS sessions,
        SUM(e.total_nano_aiu) / ${NANO_PER_CREDIT}.0 AS credits, COUNT(e.total_nano_aiu) AS pricedCalls
      FROM assistant_usage_events e ${where}`),
  ]);
  const t = totals[0] || {};
  const total = num(t.credits);
  const complete = num(t.pricedCalls) >= num(t.calls);
  return {
    period: req.period,
    by: req.by,
    since: req.since ? req.since.toISOString() : null,
    from: from ? from.toISOString() : null,
    to: now.toISOString(),
    totals: { calls: num(t.calls), sessions: num(t.sessions), credits: num(t.calls) && !num(t.pricedCalls) ? null : total, pricedCalls: num(t.pricedCalls) },
    rows: rows.map((r) => {
      /** @type {ReportRow} */
      const row = {
        key: String(r.key ?? ''),
        calls: num(r.calls),
        sessions: num(r.sessions),
        credits: r.credits == null ? null : num(r.credits),
        pricedCalls: num(r.pricedCalls),
        share: !complete ? null : total > 0 ? (num(r.credits) / total) * 100 : 0,
        firstAt: String(r.firstAt ?? ''),
        lastAt: String(r.lastAt ?? ''),
      };
      if (extra) {
        row.summary = r.summary == null ? '' : String(r.summary);
        row.cwd = r.cwd == null ? '' : String(r.cwd);
      }
      return row;
    }),
  };
}

/**
 * Removes the prompt-derived summary and the working directory from a summary (SEC-10).
 * @param {Summary} summary
 * @returns {Summary}
 */
function redactSummary(summary) {
  const strip = (/** @type {import('./usage').LastSession} */ { summary: _s, cwd: _c, ...rest }) => /** @type {any} */ (rest);
  return {
    ...summary,
    lastSession: summary.lastSession && strip(summary.lastSession),
    ...(summary.liveSessions ? { liveSessions: summary.liveSessions.map(strip) } : {}),
  };
}

/**
 * Renders rows as a plain-text table.
 * @param {string[]} headers
 * @param {string[][]} rows
 * @param {('l' | 'r')[]} align
 */
function table(headers, rows, align) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (/** @type {string[]} */ cells) => cells
    .map((c, i) => (align[i] === 'r' ? c.padStart(widths[i]) : c.padEnd(widths[i])))
    .join('  ')
    .trimEnd();
  return [line(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}

/**
 * One line of text without control characters (a session title must not drive the terminal),
 * shortened to `max` Unicode code points including the ellipsis.
 * @param {string} s
 * @param {number} max
 */
function clip(s, max) {
  // eslint-disable-next-line no-control-regex
  const flat = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (flat.length <= max) return flat;
  let end = 0;
  let count = 0;
  for (const ch of flat) {
    if (++count > max) return `${flat.slice(0, end)}…`;
    if (count < max) end += ch.length;
  }
  return flat;
}

/** @param {string} iso */
function shortTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * The period report as text.
 * @param {PeriodReport} r
 * @param {CliBudget} budget
 * @param {boolean} verbose
 */
function formatPeriodReport(r, budget, verbose) {
  const range = r.from ? `since ${shortTime(r.from)}` : 'all recorded usage';
  const out = [`${PERIOD_TITLES[r.period]} (${range}), by ${r.by}`, ''];
  if (!r.rows.length) {
    out.push('No Copilot CLI usage in this period.');
    return out.join('\n');
  }
  const session = r.by === 'session';
  const headers = [GROUP_TITLES[r.by], 'Cost', 'Credits', 'Share', 'Calls', session ? 'Last call' : 'Sessions'];
  const align = /** @type {('l' | 'r')[]} */ (['l', 'r', 'r', 'r', 'r', session ? 'l' : 'r']);
  if (session && verbose) {
    headers.push('Summary');
    align.push('l');
  }
  const rows = r.rows.map((row) => {
    const cells = [
      clip(row.key, 48), `${usd(row.credits, budget)}${pricingNote(row) ? ' (partial)' : ''}`, credits(row.credits), row.share === null ? '—' : `${Math.round(row.share)}%`, int(row.calls),
      session ? shortTime(row.lastAt) : int(row.sessions),
    ];
    if (session && verbose) cells.push(clip(row.summary || '', 60));
    return cells;
  });
  out.push(table(headers, rows, align));
  out.push('');
  const t = r.totals;
  let total = `Total ${usd(t.credits, budget)} · ${credits(t.credits)} credits · ${int(t.calls)} calls · ${int(t.sessions)} sessions`;
  if (t.pricedCalls < t.calls) total += ` · ${int(t.calls - t.pricedCalls)} calls without a recorded cost`;
  if (r.period === 'month' && !r.since && budget.monthlyBudget > 0) {
    total += ` · ${t.credits === null ? '—' : `${t.pricedCalls < t.calls ? 'at least ' : ''}${percent(budgetPercent(num(t.credits), budget.monthlyBudget))}%`} of the ${credits(budget.monthlyBudget)}-credit monthly budget`;
  }
  out.push(total);
  return out.join('\n');
}

/**
 * The default report: last hour, today, last 7 days, billing month, forecast and the last session.
 * @param {Summary} summary
 * @param {CliBudget} budget
 * @param {Date} [now]
 */
function formatSummary(summary, budget, now = new Date()) {
  const chat = /** @type {any} */ (summary);
  const status = computeStatus(summary, budget, now);
  const u = (/** @type {number} */ c) => usd(c, budget).padStart(12);
  /** @param {string} title @param {'hour' | 'day' | 'week' | 'month'} period @param {string} note */
  const line = (title, period, note) => {
    const coverage = summary.pricing?.[period];
    const text = coverage === 'unknown' ? 'no recorded prices' : `${credits(num(summary[`${period}Credits`]))}${note}${coverage === 'partial' ? ' (partial)' : ''}`;
    return `${title.padEnd(12)}${(coverage === 'unknown' ? '—' : usd(summary[`${period}Credits`], budget)).padStart(12)}  ${text}`;
  };
  const lines = [
    line('Last hour', 'hour', ' credits'),
    line('Today', 'day', ` credits · ${periodPercent(summary, 'day', status.dayPct)} of the ${credits(status.dayBudget)}-credit daily budget`),
    line('Last 7 days', 'week', ' credits'),
    line('This month', 'month', ` / ${credits(budget.monthlyBudget)} credits · ${periodPercent(summary, 'month', status.monthPct)}`),
    incompleteMonth(summary)
      ? `Forecast    ${'—'.padStart(12)}  some calls of this month have no recorded price`
      : status.forecastInsufficientData
      ? `Forecast    ${'-'.padStart(12)}  not enough data yet`
      : `Forecast    ${u(status.forecastCredits)}  at the current pace, range ${usd(status.forecastLowCredits, budget)} to ${usd(status.forecastHighCredits, budget)}`,
  ];
  if (chat.chatMonthCredits > 0 || chat.chatDayCredits > 0) {
    lines.push(`Today and this month include usage that is not in the Copilot CLI store (Local chats in VS Code, and CLI sessions kept only as logs), as VS Code last reported it: ${usd(chat.chatDayCredits, budget)} today, ${usd(chat.chatMonthCredits, budget)} this month.`);
  }
  const last = summary.lastSession;
  if (last) {
    lines.push(`Last session ${usd(last.credits, budget).padStart(11)}  ${int(last.calls)} calls${pricingNote(last)} · ${clip(String(last.model || '?'), 60)} · effort ${clip(String(last.effort || '-'), 20)} · ${new Date(last.lastAt).toLocaleString()}`);
  }
  return lines.join('\n');
}

/**
 * The totals the budget is compared with, by the hook's rule: Copilot CLI from the store, plus what
 * the store does not have of today and this month and the extension left in config.env
 * (TOKEN_ALERT_CHAT_*): VS Code Chat, and CLI sessions that exist only as events.jsonl.
 * @param {string} db
 * @param {Record<string, number>} values config.env values.
 * @param {CliBudget} budget
 */
async function budgetSummary(db, values, budget) {
  const chat = chatFromConfig(values, new Date(), budget.cycleStartDay);
  const cli = await getSummary(db, '', { cycleStartDay: budget.cycleStartDay });
  return withChat(/** @type {any} */ ({ ...cli, chatMonthCredits: chat.month, chatDayCredits: chat.day }));
}

const REPORT_OPTIONS = /** @type {const} */ ({ period: 'string', by: 'string', since: 'string', json: 'boolean', verbose: 'boolean' });

/**
 * @typedef {Object} ReportArgs
 * @property {boolean} detailed True when --period, --by or --since was given.
 * @property {ReportRequest} request
 * @property {boolean} json
 */

/**
 * Validates the report options.
 * @param {string[]} args
 * @returns {{ ok: true, value: ReportArgs } | { ok: false, error: string }}
 */
function parseReportArgs(args) {
  const parsed = parseOptions(args, REPORT_OPTIONS);
  if (!parsed.ok) return parsed;
  const o = parsed.options;
  const period = /** @type {string | undefined} */ (o.period);
  const by = /** @type {string | undefined} */ (o.by);
  const sinceText = /** @type {string | undefined} */ (o.since);
  if (period !== undefined && !PERIODS.includes(/** @type {any} */ (period))) {
    return { ok: false, error: `--period must be one of ${PERIODS.join(', ')}` };
  }
  if (by !== undefined && !GROUPS.includes(/** @type {any} */ (by))) {
    return { ok: false, error: `--by must be one of ${GROUPS.join(', ')}` };
  }
  const since = sinceText === undefined ? null : parseDay(sinceText);
  if (sinceText !== undefined && !since) return { ok: false, error: '--since must be a date as YYYY-MM-DD' };
  return {
    ok: true,
    value: {
      detailed: period !== undefined || by !== undefined || since !== null,
      // --since alone covers everything from that day; with --period the later start wins.
      request: {
        period: /** @type {ReportPeriod} */ (period || (since ? 'all' : 'month')),
        by: /** @type {ReportGroup} */ (by || 'model'),
        since,
        verbose: !!o.verbose,
      },
      json: !!o.json,
    },
  };
}

/**
 * Runs `report`. Returns the exit code.
 * @param {string[]} args
 * @param {{ db: string, configFile: string, out?: (s: string) => void, err?: (s: string) => void }} ctx
 */
async function runReport(args, ctx) {
  const out = ctx.out || ((s) => console.log(s));
  const err = ctx.err || ((s) => console.error(s));
  const parsed = parseReportArgs(args);
  if (!parsed.ok) {
    err(`${parsed.error}\nUsage: copilot-meter report [--period today|week|month|30d|all] [--by model|repo|effort|day|session] [--since YYYY-MM-DD] [--json] [--verbose]`);
    return 2;
  }
  if (!fs.existsSync(ctx.db)) {
    err(`Copilot CLI session store not found: ${ctx.db}`);
    return 1;
  }
  const { request, json, detailed } = parsed.value;
  const { values } = readHookConfig(ctx.configFile);
  const budget = budgetFrom(values);

  if (detailed) {
    const r = await periodReport(ctx.db, request, budget);
    if (json) {
      const dollars = (/** @type {number | null} */ c) => (c === null ? null : c * budget.usdPerCredit);
      const rows = r.rows.map((row) => ({ ...row, usd: dollars(row.credits) }));
      out(JSON.stringify({ budget, ...r, totals: { ...r.totals, usd: dollars(r.totals.credits) }, rows }, null, 2));
    } else {
      out(formatPeriodReport(r, budget, request.verbose));
    }
    return 0;
  }

  const summary = await budgetSummary(ctx.db, values, budget);
  if (json) {
    const st = computeStatus(summary, budget);
    const status = incompleteMonth(summary) ? { ...st, forecastCredits: null, forecastLowCredits: null, forecastHighCredits: null } : st;
    out(JSON.stringify({ budget, summary: request.verbose ? summary : redactSummary(summary), status }, null, 2));
  } else {
    out(formatSummary(summary, budget));
  }
  return 0;
}

module.exports = {
  budgetSummary,
  PERIODS,
  GROUPS,
  parseOptions,
  readHookConfig,
  budgetFrom,
  parseDay,
  periodStart,
  periodReport,
  redactSummary,
  table,
  clip,
  shortTime,
  formatPeriodReport,
  formatSummary,
  parseReportArgs,
  runReport,
};
