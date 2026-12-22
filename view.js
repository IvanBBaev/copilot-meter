// @ts-check
'use strict';

/**
 * The details view: the HTML document, the parts the page script patches in on refresh, and the
 * page script itself. Every value from the databases is escaped or coerced to a number here.
 * No dependency on the `vscode` module.
 */

const crypto = require('crypto');
const path = require('path');
const { num, int, dec1, usd, tokens, duration, escapeHtml, localTime } = require('./format');
const { insights, PERIOD_LABELS } = require('./usage');
const { SETTINGS } = require('./settings');

/** @typedef {import('./status').HookView} HookView */

const CONTEXT_BUCKETS = { 0: '(unknown)', 1: '< 50K', 2: '50K – 100K', 3: '100K – 200K', 4: '200K – 400K', 5: '> 400K' };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TOKEN_TYPES = { input: 'Input (uncached)', cache_read: 'Cache read', cache_write: 'Cache write', output: 'Output' };
const PERIOD_PHRASES = { today: 'today', week: 'in the last 7 days', month: 'this month', '30d': 'in the last 30 days', all: 'yet' };

/**
 * Everything the view shows.
 * @typedef {Object} ViewModel
 * @property {Record<string, any>} cfg
 * @property {HookView} hook
 * @property {number} pausedUntil Epoch seconds until which hard stops are paused.
 * @property {number} [now] Epoch ms.
 * @property {boolean} [noStore] The Copilot CLI session store does not exist.
 * @property {string} [error] Reading the usage data failed: shown instead of the data.
 * @property {import('./usage').Summary} [summary]
 * @property {import('./usage').Status} [status]
 * @property {import('./usage').Details} [details]
 * @property {import('./history').HistoryStats | null} [history]
 * @property {string} [historyError] Why the last history rebuild failed, if it did.
 */

/**
 * The parts of the page that change on refresh; the page script patches them in place, so
 * scroll position, focus and half-typed values in the settings form survive.
 * @typedef {Object} ViewParts
 * @property {string} header
 * @property {string} data
 * @property {string} hookWarn
 * @property {string} pause
 * @property {Record<string, any>} values Current value of every setting in the form.
 * @property {string[]} changed Keys whose value differs from the default.
 */

function newNonce() {
  return crypto.randomBytes(16).toString('base64');
}

/**
 * Inline single-hue bar. The width is a class (w0 … w100) so the CSP needs no inline styles;
 * the label carries the exact value for screen readers and on hover.
 * @param {unknown} value
 * @param {number} max
 * @param {string} label
 */
function bar(value, max, label) {
  const v = num(value);
  const pct = max > 0 && v > 0 ? Math.min(100, Math.max(1, Math.round((v / max) * 100))) : 0;
  const l = escapeHtml(label);
  return `<td class="bar"><span class="b w${pct}" role="img" aria-label="${l}" title="${l}"></span></td>`;
}

/**
 * @param {string[]} head Column titles; a leading "#" right-aligns the column, '' is the bar column.
 * @param {string[]} rows Pre-rendered <tr> rows.
 */
function table(head, rows) {
  if (!rows.length) return '<p class="muted">No data for this period.</p>';
  const th = head.map((h) => {
    if (h === '') return '<th scope="col"><span class="sr">Bar</span></th>';
    return h.startsWith('#') ? `<th scope="col" class="n">${escapeHtml(h.slice(1))}</th>` : `<th scope="col">${escapeHtml(h)}</th>`;
  });
  return `<table><tr>${th.join('')}</tr>${rows.join('')}</table>`;
}

/** @param {Array<Record<string, any>>} rows @param {string} [key] */
const maxOf = (rows, key = 'credits') => Math.max(0, ...rows.map((r) => num(r[key])));

/**
 * @param {string} label
 * @param {string} value Already escaped.
 * @param {string} sub Already escaped.
 * @param {'' | 'warn' | 'bad'} [cls]
 */
function tile(label, value, sub, cls = '') {
  // Colour is not the only signal: warn and bad tiles also say so in words.
  const flag = cls === 'bad' ? ' <span class="flag">over</span>' : cls === 'warn' ? ' <span class="flag">high</span>' : '';
  return `<div class="tile ${cls}"><div class="l">${escapeHtml(label)}${flag}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;
}

/** @param {HookView} hookInfo */
function hookLine(hookInfo) {
  const buttons = [
    !hookInfo.installed || hookInfo.fix ? `<button data-hook="install">${hookInfo.fix === 'update' ? 'Update hook' : 'Install hook'}</button>` : '',
    hookInfo.installed ? '<button data-hook="remove">Remove hook</button>' : '',
  ].join(' ');
  const role = hookInfo.level === 'ok' ? '' : ' role="status"';
  return `<div class="hookline ${hookInfo.level}"${role}>Copilot CLI hook: ${escapeHtml(hookInfo.text)} ${buttons}</div>`;
}

/** @param {ViewModel} m */
function headerHtml(m) {
  const { cfg } = m;
  const dayBudget = m.status ? m.status.dayBudget : num(cfg.monthlyBudget) / Math.max(1, num(cfg.workdays));
  return `<div class="muted">${escapeHtml(usd(1, cfg))} per AI credit · ${int(cfg.monthlyBudget)} credits included per month · daily budget ${int(dayBudget)} credits</div>
  ${hookLine(m.hook)}`;
}

/** @param {number} pausedUntil @param {number} now Epoch ms. */
function pauseHtml(pausedUntil, now) {
  return num(pausedUntil) * 1000 > now
    ? `Hard stops are paused until ${escapeHtml(new Date(num(pausedUntil) * 1000).toLocaleTimeString())}. <button data-pause="0">Resume now</button>`
    : 'Pause hard stops for <button data-pause="60">1 hour</button> <button data-pause="240">4 hours</button> <button data-pause="1440">24 hours</button>';
}

/** @param {HookView} hookInfo */
function hookWarnHtml(hookInfo) {
  return hookInfo.level !== 'ok' ? `<div class="hint hookwarn ${hookInfo.level}">These settings need a working Copilot CLI hook. ${escapeHtml(hookInfo.text)}</div>` : '';
}

/**
 * @param {Record<string, any>} cfg
 * @returns {{ values: Record<string, any>, changed: string[] }}
 */
function settingValues(cfg) {
  /** @type {Record<string, any>} */
  const values = {};
  const changed = [];
  for (const def of SETTINGS) {
    const value = cfg[def.key === 'dbPath' ? 'dbPathRaw' : def.key];
    values[def.key] = value;
    if (JSON.stringify(value) !== JSON.stringify(def.default)) changed.push(def.key);
  }
  return { values, changed };
}

/** @param {ViewModel} m */
function settingsHtml(m) {
  const { values, changed } = settingValues(m.cfg);
  /** @param {import('./settings').SettingDef} def */
  const control = (def) => {
    const value = values[def.key];
    const id = `set-${def.key}`;
    const key = escapeHtml(def.key);
    let input;
    if (def.type === 'boolean') {
      input = `<input type="checkbox" id="${id}" data-key="${key}" data-type="boolean" ${value ? 'checked' : ''}>`;
    } else if (def.type === 'enum') {
      input = `<select id="${id}" data-key="${key}" data-type="enum">${(def.options || []).map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}</select>`;
    } else if (def.type === 'number') {
      input = `<input type="number" id="${id}" data-key="${key}" data-type="number" value="${escapeHtml(value)}" ${def.min !== undefined ? `min="${num(def.min)}"` : ''} ${def.max !== undefined ? `max="${num(def.max)}"` : ''} step="any" data-step="${num(def.step ?? 1)}">`;
    } else {
      input = `<input type="text" id="${id}" data-key="${key}" data-type="string" value="${escapeHtml(value)}" placeholder="default">`;
    }
    const dot = `<span class="dot" data-dot="${key}" title="Changed from the default"${changed.includes(def.key) ? '' : ' hidden'}>●<span class="sr"> changed</span></span>`;
    return `<div class="set ${def.type === 'boolean' ? 'check' : ''}" title="${escapeHtml(def.description)}">
      <label for="${id}">${escapeHtml(def.label)} ${dot}</label>${input}
      <div class="hint">${escapeHtml(def.description)}</div></div>`;
  };
  const groups = [...new Set(SETTINGS.map((def) => def.group))];
  return `<details id="settings"><summary>Settings</summary>
    <div class="setgroups">${groups.map((g) => `<fieldset><legend>${escapeHtml(g)}</legend>
      ${SETTINGS.filter((def) => def.group === g).map(control).join('')}
      ${g.includes('Copilot CLI hook') ? `<div class="hookwarn-slot">${hookWarnHtml(m.hook)}</div>` : ''}
      ${g.startsWith('Hard stops') ? `<div class="pause" id="pause">${pauseHtml(m.pausedUntil, m.now ?? Date.now())}</div>` : ''}</fieldset>`).join('')}</div>
    <div class="toolbar"><button data-action="openSettings">Open in VS Code Settings</button><button data-action="resetSettings">Reset all to defaults</button>
      <span class="muted">Changes apply immediately and are saved in your user settings. Hook settings reach Copilot CLI on its next tool call.</span></div>
  </details>`;
}

/** @param {Record<string, any>} cfg */
function noStoreHtml(cfg) {
  return `<section class="empty" role="status">
    <h2>No Copilot CLI data yet</h2>
    <p>Copilot Spend Guard shows what GitHub Copilot CLI costs you, from the session store Copilot CLI keeps on this Mac.
      That store does not exist yet: <code>${escapeHtml(cfg.dbPath)}</code>.</p>
    <p>It appears after your first Copilot CLI session. If Copilot CLI uses another folder (COPILOT_HOME), set
      <em>Data › Session store path</em> under Settings above.</p>
    <p><button data-action="refresh">Check again</button></p>
  </section>`;
}

/**
 * The data part when reading it failed; the header and the settings form stay usable.
 * @param {string} message
 */
function errorData(message) {
  return `<section class="empty error" role="alert">
    <h2>Spend Guard could not read the usage data</h2>
    <p>${escapeHtml(message)}</p>
    <p><button data-action="refresh">Retry</button> <button data-action="showLog">Show log</button></p>
  </section>`;
}

/**
 * @param {ViewModel} m
 * @returns {string}
 */
function dataHtml(m) {
  const { cfg } = m;
  if (m.error) return errorData(m.error);
  if (m.noStore || !m.summary || !m.status || !m.details) return noStoreHtml(cfg);
  const { summary, status, details: d } = m;
  const t = d.totals;
  const total = num(t.credits);
  const budget = num(cfg.monthlyBudget);
  const month = num(summary.monthCredits);
  const dayBudget = num(status.dayBudget);
  /** @param {unknown} c */
  const $ = (c) => escapeHtml(usd(c, cfg));
  /** @param {unknown} c */
  const share = (c) => (total > 0 ? `${((num(c) / total) * 100).toFixed(1)}%` : '—');
  /** @param {unknown} s */
  const e = escapeHtml;

  const prompts = num(t.prompts);
  const calls = num(t.calls);
  const sessions = num(t.sessions);
  const cacheHit = num(t.inputTokens) > 0 ? (num(t.cacheReadTokens) / num(t.inputTokens)) * 100 : 0;
  const activeHours = num(t.totalDurationMs) / 3600000;
  const refsBy = Object.fromEntries(d.refs.map((r) => [String(r.refType), num(r.count)]));
  const filesBy = Object.fromEntries(d.files.map((r) => [String(r.tool), num(r.files)]));
  /** @type {'' | 'warn' | 'bad'} */
  const levelCls = status.level === 'error' ? 'bad' : status.level === 'warning' ? 'warn' : '';

  // Always-on budget row, independent of the selected period.
  const budgetTiles = [
    tile('Last hour', $(summary.hourCredits), 'burn rate per hour'),
    tile('Today', $(summary.dayCredits), `${int(status.dayPct)}% of the ${int(dayBudget)}-credit daily budget`, num(status.dayPct) >= 100 ? 'warn' : ''),
    tile('This month', $(month), `${int(month)} / ${int(budget)} credits · ${int(status.monthPct)}%`, levelCls),
    num(status.overBudgetCredits) > 0
      ? tile('Over budget', $(status.overBudgetCredits), 'above your included share of the pooled credits', 'bad')
      : tile('Remaining', $(budget - month), `${int(budget - month)} credits left this month`),
    tile('Forecast', $(status.forecastCredits), 'month end at the current pace', num(status.forecastCredits) > budget ? 'warn' : ''),
  ].join('');

  const periodButtons = Object.entries(PERIOD_LABELS)
    .map(([k, label]) => `<button class="${k === d.period ? 'on' : ''}" aria-pressed="${k === d.period}" data-period="${e(k)}">${e(label)}</button>`).join('');
  const toolbar = `<div class="toolbar" role="toolbar" aria-label="Period">${periodButtons}<button data-action="refresh">Refresh</button>
    <span class="muted">${e(PERIOD_LABELS[d.period] || d.period)}${t.firstAt ? ` · data from ${e(localTime(t.firstAt))} to ${e(localTime(t.lastAt))}` : ''}</span></div>`;

  let periodHtml;
  if (calls === 0) {
    const lastAt = summary.lastSession ? summary.lastSession.lastAt : '';
    const phrase = PERIOD_PHRASES[/** @type {keyof typeof PERIOD_PHRASES} */ (d.period)] || '';
    periodHtml = `<section class="empty" role="status"><p>No Copilot CLI usage ${e(phrase)}.${lastAt ? ` Last activity: ${e(localTime(lastAt))}.` : ''}</p>
      ${d.period !== 'all' && lastAt ? '<p><button data-period="all">Show all time</button></p>' : ''}</section>`;
  } else {
    const periodTiles = [
      tile('Cost', $(total), `${int(total)} credits`),
      tile('Model calls', int(calls), `${int(sessions)} sessions`),
      tile('Prompts', int(prompts), prompts ? `${dec1(calls / prompts)} calls per prompt` : ''),
      tile('Cost per prompt', prompts ? $(total / prompts) : '—', calls ? `${$(total / calls)} per call` : ''),
      tile('Cost per session', sessions ? $(total / sessions) : '—', ''),
      tile('Cost per active hour', activeHours > 0 ? $(total / activeHours) : '—', `${dec1(activeHours)} h of model time`),
      tile('Cache hit rate', `${dec1(cacheHit)}%`, `${tokens(t.cacheReadTokens)} of ${tokens(t.inputTokens)} input tokens`),
      tile('Avg context', tokens(t.avgContext), `p50 ${tokens(d.percentiles.contextP50)} · p95 ${tokens(d.percentiles.contextP95)} · max ${tokens(t.maxContext)}`, num(t.avgContext) >= 150000 ? 'warn' : ''),
      tile('Tokens in / out', `${tokens(t.inputTokens)} / ${tokens(t.outputTokens)}`, `${tokens(t.reasoningTokens)} reasoning · ${tokens(t.cacheWriteTokens)} cache write`),
      tile('Latency', duration(t.avgDurationMs), `p50 ${duration(d.percentiles.durationP50)} · p95 ${duration(d.percentiles.durationP95)}`),
      tile('Time to first token', duration(t.avgTtftMs), `p95 ${duration(d.percentiles.ttftP95)}`),
      tile('Output speed', `${int(t.outputTokensPerSec)} tok/s`, 'output tokens per generating second'),
      tile('Premium requests', int(t.premiumRequests), 'legacy-billing equivalent (prompts × multiplier)'),
      tile('Compactions', int(t.compactions), `${int(t.contentFilterHits)} content-filter hits`),
      tile('Files', int(Object.values(filesBy).reduce((a, b) => a + b, 0)), Object.entries(filesBy).map(([k, v]) => `${int(v)} ${e(k)}`).join(' · ')),
      tile('Commits / PRs / issues', `${int(refsBy.commit)} / ${int(refsBy.pr)} / ${int(refsBy.issue)}`, 'referenced by sessions'),
    ].join('');

    const notes = insights(d);
    /** @param {unknown} h */
    const hour = (h) => `${String(num(h)).padStart(2, '0')}:00`;
    /** @param {unknown} m */
    const mult = (m) => (m == null ? '—' : `×${dec1(m)}`);
    const hidden = !!cfg.hidePrompts;

    const sections = [
      ['Where the cost goes: token type', table(['Token type', '#Tokens', '#Cost', '#Share', ''],
        d.byTokenType.map((r) => `<tr><td>${e(TOKEN_TYPES[/** @type {keyof typeof TOKEN_TYPES} */ (r.tokenType)] || r.tokenType)}</td><td class="n">${tokens(r.tokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byTokenType), usd(r.credits, cfg))}</tr>`))],
      ['Who made the calls', table(['Initiator', '#Calls', '#Avg context', '#Cost', '#Share', ''],
        d.byInitiator.map((r) => `<tr><td>${e(r.initiator)}</td><td class="n">${int(r.calls)}</td><td class="n">${tokens(r.avgContext)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byInitiator), usd(r.credits, cfg))}</tr>`))],
      ['Reasoning effort', table(['Effort', '#Calls', '#Avg context', '#Reasoning tokens', '#Cost', '#Share', ''],
        d.byEffort.map((r) => `<tr><td>${e(r.effort)}</td><td class="n">${int(r.calls)}</td><td class="n">${tokens(r.avgContext)}</td><td class="n">${tokens(r.reasoningTokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byEffort), usd(r.credits, cfg))}</tr>`))],
      ['Models', table(['Model', '#Calls', '#Multiplier', '#Input', '#Cache read', '#Output', '#Avg latency', '#Cost', '#Share', ''],
        d.byModel.map((r) => `<tr><td>${e(r.model)}</td><td class="n">${int(r.calls)}</td><td class="n">${mult(r.multiplier)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${tokens(r.cacheReadTokens)}</td><td class="n">${tokens(r.outputTokens)}</td><td class="n">${duration(r.avgDurationMs)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byModel), usd(r.credits, cfg))}</tr>`))],
      ['Context size per call', table(['Context', '#Calls', '#Avg cost per call', '#Cost', '#Share', ''],
        d.byContext.map((r) => `<tr><td>${CONTEXT_BUCKETS[/** @type {keyof typeof CONTEXT_BUCKETS} */ (num(r.bucket))] || '—'}</td><td class="n">${int(r.calls)}</td><td class="n">${$(r.avgCredits)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byContext), usd(r.credits, cfg))}</tr>`))],
      ['Finish reasons', table(['Reason', '#Calls', '#Cost', '#Share'],
        d.byFinish.map((r) => `<tr><td>${e(r.finishReason)}</td><td class="n">${int(r.calls)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td></tr>`))],
      ['Repositories', table(['Repository / folder', '#Sessions', '#Calls', '#Cost', '#Share', ''],
        d.byRepo.map((r) => `<tr><td>${e(r.repo)}</td><td class="n">${int(r.sessions)}</td><td class="n">${int(r.calls)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byRepo), usd(r.credits, cfg))}</tr>`))],
      ['Most expensive sessions', table(['Session', 'Folder', '#Prompts', '#Calls', '#Files', '#Max context', 'Effort', '#Cost', 'Last call'],
        d.topSessions.map((r) => `<tr><td class="wrap" title="${e(r.id)}">${hidden ? '<span class="muted">(hidden)</span>' : e(String(r.summary || r.id || '').slice(0, 110))}</td><td>${e(path.basename(String(r.cwd || '')))}</td><td class="n">${int(r.prompts)}</td><td class="n">${int(r.calls)}</td><td class="n">${int(r.files)}</td><td class="n">${tokens(r.maxContext)}</td><td>${e(r.effort || '—')}</td><td class="n">${$(r.credits)}</td><td>${e(localTime(r.lastAt))}</td></tr>`))],
      ['Most expensive prompts', table(['Prompt', 'Folder', '#Calls', 'Ran for', '#Cost'],
        d.topPrompts.map((r) => `<tr><td class="wrap" title="${e(`${r.sid} · turn ${int(r.turn)}`)}">${hidden ? `<span class="muted">(hidden · turn ${int(r.turn)})</span>` : e(r.prompt || `(turn ${int(r.turn)})`)}</td><td>${e(path.basename(String(r.cwd || '')))}</td><td class="n">${int(r.calls)}</td><td>${duration(new Date(String(r.lastAt)).getTime() - new Date(String(r.firstAt)).getTime())}</td><td class="n">${$(r.credits)}</td></tr>`))],
      ['Hour of day', table(['Hour', '#Calls', '#Cost', ''],
        d.hourly.map((r) => `<tr><td>${hour(r.hour)}</td><td class="n">${int(r.calls)}</td><td class="n">${$(r.credits)}</td>${bar(r.credits, maxOf(d.hourly), `${hour(r.hour)} · ${usd(r.credits, cfg)}`)}</tr>`))],
      ['Day of week', table(['Day', '#Days', '#Calls', '#Cost', '#Avg per day', ''],
        d.weekday.map((r) => `<tr><td>${WEEKDAYS[num(r.weekday)] || '—'}</td><td class="n">${int(r.days)}</td><td class="n">${int(r.calls)}</td><td class="n">${$(r.credits)}</td><td class="n">${$(num(r.credits) / Math.max(1, num(r.days)))}</td>${bar(r.credits, maxOf(d.weekday), usd(r.credits, cfg))}</tr>`))],
      ['Daily', table(['Day', '#Sessions', '#Calls', '#Input', '#Output', '#Cost', '#vs daily budget', ''],
        d.daily.map((r) => `<tr><td>${e(r.day)}</td><td class="n">${int(r.sessions)}</td><td class="n">${int(r.calls)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${tokens(r.outputTokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${dayBudget > 0 ? `${int((num(r.credits) / dayBudget) * 100)}%` : '—'}</td>${bar(r.credits, maxOf(d.daily), `${r.day} · ${usd(r.credits, cfg)}`)}</tr>`))],
      ['Weekly', table(['Week', 'From', '#Calls', '#Cost', ''],
        d.weekly.map((r) => `<tr><td>${e(r.week)}</td><td>${e(r.fromDay)}</td><td class="n">${int(r.calls)}</td><td class="n">${$(r.credits)}</td>${bar(r.credits, maxOf(d.weekly), usd(r.credits, cfg))}</tr>`))],
      ['Monthly', table(['Month', '#Active days', '#Sessions', '#Calls', '#Input', '#Cost', '#vs budget', ''],
        d.monthly.map((r) => `<tr><td>${e(r.month)}</td><td class="n">${int(r.activeDays)}</td><td class="n">${int(r.sessions)}</td><td class="n">${int(r.calls)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${budget > 0 ? `${int((num(r.credits) / budget) * 100)}%` : '—'}</td>${bar(r.credits, maxOf(d.monthly), `${r.month} · ${usd(r.credits, cfg)}`)}</tr>`))],
    ];
    /** @param {string[][]} list */
    const render = (list) => list.map(([h, body]) => `<section><h2>${e(h)}</h2>${body}</section>`).join('');
    periodHtml = `<div class="tiles">${periodTiles}</div>
  ${notes.length ? `<ul class="insights">${notes.map((n) => `<li>${e(n)}</li>`).join('')}</ul>` : ''}
  <div class="grid2">${render(sections.slice(0, 7))}</div>
  ${render(sections.slice(7, 9))}
  <div class="grid2">${render(sections.slice(9))}</div>
  ${Array.isArray(d.errors) && d.errors.length ? `<p class="muted" role="status"><strong>Some breakdowns could not be computed:</strong> ${e(d.errors.join(' · '))}</p>` : ''}`;
  }

  // VS Code Chat records tokens per request but no cost, so it gets its own section without dollars.
  const v = d.vscode;
  const vt = v.totals || {};
  const vscodeHtml = num(vt.requests) === 0
    ? '<p class="muted">No VS Code Chat requests with token data in this period.</p>'
    : `<div class="tiles">
        ${tile('Requests', int(vt.requests), `${int(vt.sessions)} chat sessions`)}
        ${tile('Prompt tokens', tokens(vt.promptTokens), `avg ${tokens(vt.avgPrompt)} per request`)}
        ${tile('Output tokens', tokens(vt.outputTokens), '')}
        ${tile('Tool rounds', int(vt.toolRounds), `${dec1(num(vt.toolRounds) / Math.max(1, num(vt.requests)))} per request`)}
        ${tile('Premium requests', dec1(vt.premiumRequests), 'sum of the model multipliers shown per request')}
        ${tile('Avg response time', duration(vt.avgElapsedMs), `${e(localTime(vt.firstAt))} – ${e(localTime(vt.lastAt))}`)}
      </div>
      <div class="grid2">
        <section><h2>VS Code Chat by model</h2>${table(['Model', '#Requests', '#Multiplier', '#Prompt tokens', '#Output', ''],
          v.byModel.map((r) => `<tr><td>${e(r.model)}</td><td class="n">${int(r.requests)}</td><td class="n">${r.multiplier == null ? '—' : `×${dec1(r.multiplier)}`}</td><td class="n">${tokens(r.promptTokens)}</td><td class="n">${tokens(r.outputTokens)}</td>${bar(r.promptTokens, maxOf(v.byModel, 'promptTokens'), `${tokens(r.promptTokens)} prompt tokens`)}</tr>`))}</section>
        <section><h2>VS Code Chat by workspace</h2>${table(['Workspace', '#Sessions', '#Requests', '#Prompt tokens', ''],
          v.byWorkspace.map((r) => `<tr><td>${e(path.basename(String(r.workspace || '')) || r.workspace)}</td><td class="n">${int(r.sessions)}</td><td class="n">${int(r.requests)}</td><td class="n">${tokens(r.promptTokens)}</td>${bar(r.promptTokens, maxOf(v.byWorkspace, 'promptTokens'), `${tokens(r.promptTokens)} prompt tokens`)}</tr>`))}</section>
        <section><h2>VS Code Chat by day</h2>${table(['Day', '#Requests', '#Prompt tokens', '#Output', ''],
          v.daily.map((r) => `<tr><td>${e(r.day)}</td><td class="n">${int(r.requests)}</td><td class="n">${tokens(r.promptTokens)}</td><td class="n">${tokens(r.outputTokens)}</td>${bar(r.promptTokens, maxOf(v.daily, 'promptTokens'), `${r.day} · ${tokens(r.promptTokens)}`)}</tr>`))}</section>
      </div>`;

  const history = cfg.importHistory ? m.history || null : null;
  const historyError = cfg.importHistory ? m.historyError || '' : '';
  const historyNote = !cfg.importHistory
    ? 'Importing older sessions is off (Data › Import history).'
    : (history
      ? `History: ${int(history.cliCalls)} older Copilot CLI calls from ${int(history.cliSessions)} sessions found only in session-state/events.jsonl, and ${int(history.vscodeRequests)} VS Code Chat requests from ${int(history.vscodeSessions)} sessions; rebuilt ${e(localTime(history.builtAt))}.${num(history.skipped) ? ` ${int(history.skipped)} unreadable records were left out.` : ''}`
      : historyError ? '' : 'History of older sessions is being imported…')
      + (historyError ? ` <strong>The last history import failed:</strong> ${e(historyError)}` : '');

  return `<div class="tiles">${budgetTiles}</div>
  ${toolbar}
  ${periodHtml}
  ${cfg.showVscodeChat ? `<h2 class="big">VS Code Copilot Chat <span class="muted">(tokens only: VS Code does not record cost)</span></h2>
  ${vscodeHtml}` : ''}
  <p class="muted">Sources: Copilot CLI session store (${e(cfg.dbPath)})${cfg.importHistory ? ', Copilot CLI session-state/*/events.jsonl and VS Code chatSessions' : ''}. ${historyNote}
    Dollar amounts assume ${e(usd(1, cfg))} per AI credit and 10⁹ nano-AIU per credit. ${cfg.importHistory ? '<button data-action="rebuild">Re-import history</button>' : ''}</p>`;
}

/**
 * @param {ViewModel} m
 * @returns {ViewParts}
 */
function detailsParts(m) {
  const now = m.now ?? Date.now();
  return {
    header: headerHtml(m),
    data: dataHtml(m),
    hookWarn: hookWarnHtml(m.hook),
    pause: pauseHtml(m.pausedUntil, now),
    ...settingValues(m.cfg),
  };
}

const WIDTHS = Array.from({ length: 101 }, (_, i) => `.w${i}{width:${i}%}`).join('');

const STYLE = `
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 20px 28px; max-width: 1400px; }
  body.busy #data { opacity: .6; }
  h1 { font-size: 1.35em; margin: 16px 0 2px; } h2 { font-size: 1.05em; margin: 26px 0 8px; }
  h2.big { font-size: 1.2em; margin-top: 36px; padding-top: 14px; border-top: 1px solid var(--vscode-panel-border); }
  .muted { color: var(--vscode-descriptionForeground); }
  .sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 14px 0 4px; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; padding: 4px 12px; border-radius: 3px; cursor: pointer; font: inherit; }
  button.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; margin-top: 10px; }
  .tile { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px 12px; }
  .tile .l { color: var(--vscode-descriptionForeground); font-size: .9em; }
  .tile .v { font-size: 1.45em; font-weight: 600; font-variant-numeric: tabular-nums; margin: 2px 0; }
  .tile .s { color: var(--vscode-descriptionForeground); font-size: .85em; }
  .tile .flag { font-size: .8em; text-transform: uppercase; letter-spacing: .04em; padding: 0 4px; border-radius: 3px; border: 1px solid currentColor; }
  .tile.bad { border-color: var(--vscode-errorForeground); } .tile.bad .v, .tile.bad .flag { color: var(--vscode-errorForeground); }
  .tile.warn { border-color: var(--vscode-editorWarning-foreground); } .tile.warn .flag { color: var(--vscode-editorWarning-foreground); }
  .insights { margin: 12px 0 0; padding: 10px 14px 10px 30px; border-left: 3px solid var(--vscode-editorWarning-foreground); background: var(--vscode-textBlockQuote-background); }
  .insights li { margin: 3px 0; }
  .empty { margin: 14px 0; padding: 10px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  .empty h2 { margin-top: 4px; } .empty.error { border-color: var(--vscode-errorForeground); }
  details#settings { margin: 12px 0 4px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 8px 14px; }
  details#settings > summary { cursor: pointer; font-weight: 600; }
  .setgroups { display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 12px; margin-top: 10px; }
  fieldset { border: 1px solid var(--vscode-panel-border); border-radius: 6px; margin: 0; padding: 8px 12px 10px; min-width: 0; }
  legend { padding: 0 6px; font-weight: 600; }
  .set { display: grid; grid-template-columns: 1fr 130px; gap: 2px 10px; align-items: center; margin: 7px 0; }
  .set.check { grid-template-columns: 1fr auto; }
  .set .hint { grid-column: 1 / -1; color: var(--vscode-descriptionForeground); font-size: .85em; }
  .set input[type=number], .set input[type=text], .set select { width: 100%; box-sizing: border-box; font: inherit; padding: 3px 6px;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 3px; }
  .set input:invalid { border-color: var(--vscode-errorForeground); }
  .dot { color: var(--vscode-charts-blue, var(--vscode-focusBorder)); font-size: .8em; }
  .dot[hidden] { display: none; }
  .hookline { margin: 8px 0 0; } .hookline.error, .hookwarn.error { color: var(--vscode-errorForeground); }
  .hookline.warning, .hookwarn.warning { color: var(--vscode-editorWarning-foreground); }
  .pause { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--vscode-panel-border); }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(520px, 1fr)); gap: 0 28px; }
  table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); white-space: nowrap; }
  td.wrap { white-space: normal; min-width: 260px; }
  th { color: var(--vscode-descriptionForeground); font-weight: 500; } .n { text-align: right; }
  td.bar { width: 22%; min-width: 80px; }
  td.bar .b { display: block; height: 8px; border-radius: 0 4px 4px 0; background: var(--vscode-charts-blue, var(--vscode-focusBorder)); }
  tr:hover td { background: var(--vscode-list-hoverBackground); }
  ${WIDTHS}
`;

// The page script. Runs in the webview; it only posts messages and patches the parts it receives.
const SCRIPT = `
  const vscode = acquireVsCodeApi();
  const state = vscode.getState() || {};
  const save = (patch) => { Object.assign(state, patch); vscode.setState(state); };
  const byId = (id) => document.getElementById(id);
  const settings = byId('settings');
  const busy = (on) => { document.body.classList.toggle('busy', on); document.body.setAttribute('aria-busy', on ? 'true' : 'false'); };
  settings.open = !!state.settingsOpen;
  settings.addEventListener('toggle', () => save({ settingsOpen: settings.open }));
  if (state.scrollY) window.scrollTo(0, state.scrollY);
  let scrollTimer;
  window.addEventListener('scroll', () => { clearTimeout(scrollTimer); scrollTimer = setTimeout(() => save({ scrollY: window.scrollY }), 200); });

  document.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button') : null;
    if (!b) return;
    if (b.dataset.period) {
      busy(true);
      vscode.postMessage({ type: 'period', value: b.dataset.period });
    } else if (b.dataset.pause !== undefined) {
      vscode.postMessage({ type: 'pauseHardStops', minutes: Number(b.dataset.pause) });
    } else if (b.dataset.hook) {
      vscode.postMessage({ type: b.dataset.hook === 'remove' ? 'removeHook' : 'installHook' });
    } else if (b.dataset.action) {
      if (b.dataset.action === 'refresh' || b.dataset.action === 'rebuild') busy(true);
      vscode.postMessage({ type: b.dataset.action });
    }
  });

  settings.querySelectorAll('[data-key]').forEach((el) => el.addEventListener('change', () => {
    if (!el.checkValidity()) {
      el.reportValidity();
      return;
    }
    const value = el.dataset.type === 'boolean' ? el.checked : el.dataset.type === 'number' ? Number(el.value) : el.value;
    vscode.postMessage({ type: 'setting', key: el.dataset.key, value });
  }));
  // step="any" lets every valid value through; the arrow keys still move by the setting's step.
  settings.querySelectorAll('input[data-step]').forEach((el) => el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const step = Number(el.dataset.step) || 1;
    let v = (Number(el.value) || 0) + (e.key === 'ArrowUp' ? step : -step);
    if (el.min !== '') v = Math.max(Number(el.min), v);
    if (el.max !== '') v = Math.min(Number(el.max), v);
    el.value = String(Math.round(v * 1e9) / 1e9);
    el.dispatchEvent(new Event('change'));
  }));

  window.addEventListener('message', (event) => {
    const m = event.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'update') {
      byId('header').innerHTML = m.header;
      byId('data').innerHTML = m.data;
      const pause = byId('pause');
      if (pause) pause.innerHTML = m.pause;
      document.querySelectorAll('.hookwarn-slot').forEach((el) => { el.innerHTML = m.hookWarn; });
      // The control being edited keeps what the user is typing.
      settings.querySelectorAll('[data-key]').forEach((el) => {
        const key = el.dataset.key;
        if (!(key in m.values) || el === document.activeElement) return;
        const v = m.values[key];
        if (el.type === 'checkbox') el.checked = !!v;
        else el.value = v === null || v === undefined ? '' : String(v);
      });
      settings.querySelectorAll('[data-dot]').forEach((el) => { el.hidden = !m.changed.includes(el.dataset.dot); });
      busy(false);
    } else if (m.type === 'error') {
      byId('data').innerHTML = m.data;
      busy(false);
    }
  });
  vscode.postMessage({ type: 'ready' });
`;

/**
 * The whole document. Later refreshes send detailsParts() by postMessage instead.
 * @param {ViewModel} m
 * @param {string} [nonce]
 */
function detailsHtml(m, nonce = newNonce()) {
  const n = escapeHtml(nonce);
  const p = detailsParts(m);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${n}'; script-src 'nonce-${n}';">
<style nonce="${n}">${STYLE}</style></head><body aria-busy="false">
  <h1>Copilot Spend Guard</h1>
  <div id="header">${p.header}</div>
  ${settingsHtml(m)}
  <main id="data">${p.data}</main>
  <script nonce="${n}">${SCRIPT}</script>
</body></html>`;
}

module.exports = { detailsHtml, detailsParts, errorData, newNonce, bar, table, tile, SCRIPT };
