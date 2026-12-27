// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * The session drill-down (command copilotMeter.showSession): prompt timeline with cost per turn,
 * context growth and compactions, sub-agent runs, cache rebuilds and tools of one Copilot CLI
 * session. The HTML is built here from analytics.getSessionDrill; every value from the databases
 * or events.jsonl is escaped or coerced to a number. The `vscode` API is passed in, not required,
 * so this module runs under node:test.
 *
 * Command argument: `copilotMeter.showSession` takes an optional session id, either as a string or
 * as `{ sessionId: string }`, so other views can link to a session (a command URI such as
 * `command:copilotMeter.showSession?["<id>"]`). Without one, or with an invalid one, it offers a
 * quick pick of recent and most expensive sessions.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { num, int, dec1, credits, usd, tokens, duration, firstCodePoints, escapeHtml, localTime } = require('./format');
const analytics = require('./analytics');

const e = escapeHtml;

/** @param {unknown} value @param {number} max @param {string} label */
function bar(value, max, label) {
  const v = num(value);
  const pct = max > 0 && v > 0 ? Math.min(100, Math.max(1, Math.round((v / max) * 100))) : 0;
  const l = e(label);
  return `<td class="bar"><span class="b w${pct}" role="img" aria-label="${l}" title="${l}"></span></td>`;
}

/** @param {string[]} head A leading "#" right-aligns the column; '' is the bar column. @param {string[]} rows @param {string} [empty] */
function table(head, rows, empty = 'Nothing recorded.') {
  if (!rows.length) return `<p class="muted">${e(empty)}</p>`;
  const th = head.map((h) => (h === '' ? '<th scope="col"><span class="sr">Bar</span></th>'
    : h.startsWith('#') ? `<th scope="col" class="n">${e(h.slice(1))}</th>` : `<th scope="col">${e(h)}</th>`));
  return `<table><tr>${th.join('')}</tr>${rows.join('')}</table>`;
}

/** @param {string} label @param {string} value Escaped. @param {string} sub Escaped. */
function tile(label, value, sub) {
  return `<div class="tile"><div class="l">${e(label)}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;
}

/** @param {Array<Record<string, any>>} rows @param {string} key */
const maxOf = (rows, key) => Math.max(0, ...rows.map((r) => num(r[key])));

/** @param {unknown} a @param {unknown} b ISO timestamps. */
const span = (a, b) => {
  const ms = Date.parse(String(b)) - Date.parse(String(a));
  return Number.isFinite(ms) && ms >= 0 ? duration(ms) : '—';
};

/**
 * Context growth of the main agent as an inline SVG line (no inline styles: presentation
 * attributes and classes only). x is time, y is input tokens; compactions are vertical marks.
 * @param {Array<{ at: string, inputTokens: number }>} points
 * @param {Array<{ at: string }>} compactions
 */
function contextChart(points, compactions) {
  const pts = points.map((p) => ({ t: Date.parse(p.at), v: num(p.inputTokens) })).filter((p) => Number.isFinite(p.t));
  if (pts.length < 2) return '<p class="muted">Not enough main-agent calls to draw the context.</p>';
  const W = 1000;
  const H = 200;
  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  const vmax = Math.max(1, ...pts.map((p) => p.v));
  const x = (/** @type {number} */ t) => (t1 > t0 ? ((t - t0) / (t1 - t0)) * W : 0).toFixed(1);
  const y = (/** @type {number} */ v) => (H - (v / vmax) * (H - 10)).toFixed(1);
  const line = pts.map((p) => `${x(p.t)},${y(p.v)}`).join(' ');
  const marks = compactions
    .map((c) => Date.parse(c.at))
    .filter((t) => Number.isFinite(t) && t >= t0 && t <= t1)
    .map((t) => `<line class="cmark" x1="${x(t)}" x2="${x(t)}" y1="0" y2="${H}"></line>`).join('');
  const label = `Context per main-agent call, peak ${tokens(vmax)} tokens${compactions.length ? `, ${compactions.length} compactions marked` : ''}`;
  return `<svg class="ctx" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${e(label)}">
    <title>${e(label)}</title>${marks}<polyline class="cline" points="${line}"></polyline></svg>
    <div class="axis muted"><span>${e(localTime(points[0].at))}</span><span>peak ${tokens(vmax)}</span><span>${e(localTime(points[points.length - 1].at))}</span></div>`;
}

/**
 * @typedef {Object} SessionViewModel
 * @property {Record<string, any>} cfg
 * @property {import('./analytics').SessionDrill} [drill]
 * @property {string} [error]
 * @property {boolean} [loading]
 * @property {string} [sessionId]
 */

/** @param {SessionViewModel} m */
function bodyHtml(m) {
  const { cfg } = m;
  if (m.error) {
    return `<section class="empty" role="alert"><h2>Could not read this session</h2><p>${e(m.error)}</p>
      <p><button data-action="refresh">Retry</button> <button data-action="pick">Other session…</button></p></section>`;
  }
  if (m.loading || !m.drill) return `<p class="muted" role="status">Reading session ${e(m.sessionId || '')}…</p>`;
  const d = m.drill;
  const s = d.session;
  const hidden = !!cfg.hidePrompts;
  /** @param {unknown} c */
  const $ = (c) => e(usd(c, cfg));
  const total = num(s.credits);
  /** @param {unknown} c */
  const share = (c) => (c != null && total > 0 && num(s.pricedCalls ?? s.calls) >= num(s.calls) ? `${((num(c) / total) * 100).toFixed(1)}%` : '—');
  const names = new Map(d.subagents.map((r) => [r.agentId, r.displayName || r.name]));
  /** @param {string|null} agentId */
  const who = (agentId) => (agentId ? (names.get(agentId) || `sub-agent ${agentId.slice(0, 8)}`) : 'main agent');

  const title = hidden ? '(hidden)' : firstCodePoints(String(s.summary || ''), 160) || '(no summary)';
  const where = [path.basename(String(s.cwd || '')), s.branch ? String(s.branch) : ''].filter(Boolean).join(' · ');
  const head = `<h1>${e(title)}</h1>
    <div class="muted">Session <code>${e(s.id)}</code>${where ? ` · ${e(where)}` : ''}${s.firstAt ? ` · ${e(localTime(s.firstAt))} – ${e(localTime(s.lastAt))}` : ''}</div>
    <div class="toolbar"><button data-action="refresh">Refresh</button><button data-action="pick">Other session…</button></div>`;
  if (num(s.calls) === 0 && !d.turns.length) {
    return `${head}<section class="empty" role="status"><p>No model calls are recorded for this session.</p></section>`;
  }

  const ev = d.events;
  const prompts = num(s.prompts);
  const c = d.cache;
  const calls = num(s.calls);
  const priced = num(s.pricedCalls ?? calls);
  const compCredits = d.compactions.length && d.compactions.every((x) => x.credits == null) ? null : d.compactions.reduce((a, x) => a + num(x.credits), 0);
  const tiles = [
    tile('Cost', $(s.credits), priced === calls ? `${credits(total)} credits` : priced ? `partial: ${int(priced)} of ${int(calls)} calls priced` : 'no cost recorded'),
    tile('Model calls', int(s.calls), `${int(s.subCalls)} by sub-agents`),
    tile('Prompts', int(prompts), prompts && priced === calls ? `${$(total / prompts)} per prompt` : ''),
    tile('Sub-agents', int(d.subagents.length), `${$(s.subCredits)} · ${share(s.subCredits)} of the cost`),
    tile('Peak context', tokens(s.maxContext), 'main agent, input tokens per call'),
    tile('Compactions', int(s.compactions), `${$(compCredits)}`),
    tile('Cache rebuilds', int(c.rebuilds), `after idle > ${dec1(c.idleMinutes)} min · ${$(c.excessCredits)} above cache reads`),
    ev ? tile('Tool definitions', tokens(ev.toolDefinitions.avgTokens), `tokens per call · ~${$(ev.toolDefinitions.estCredits)} in all`) : '',
  ].join('');

  const maxTurn = maxOf(d.turns, 'credits');
  const timeline = table(['#Turn', 'Started', 'Prompt', '#Calls', '#Sub-agents', '#Peak context', '#Sub-agent cost', '#Cost', '#Share', ''],
    d.turns.map((t) => `<tr><td class="n">${t.turn === null ? '—' : int(t.turn)}</td><td>${e(localTime(t.startedAt))}</td>
      <td class="wrap">${hidden ? '<span class="muted">(hidden)</span>' : t.prompt ? e(t.prompt) : '<span class="muted">(no prompt recorded)</span>'}${t.compactions ? ` <span class="tag">${int(t.compactions)} compaction${t.compactions > 1 ? 's' : ''}</span>` : ''}</td>
      <td class="n">${int(t.calls)}</td><td class="n">${int(t.subagents)}</td><td class="n">${tokens(t.maxContext)}</td>
      <td class="n">${$(t.subCredits)}</td><td class="n">${$(t.credits)}</td><td class="n">${share(t.credits)}</td>${bar(t.credits, maxTurn, usd(t.credits, cfg))}</tr>`),
    'No prompts recorded.');

  const compactions = table(['When', '#Turn', '#Context before', '#Context after', '#Cost', 'Checkpoint'],
    d.compactions.map((x) => `<tr><td>${e(localTime(x.at))}</td><td class="n">${x.turn === null ? '—' : int(x.turn)}</td>
      <td class="n">${x.before === null ? '—' : tokens(x.before)}</td><td class="n">${x.after === null ? '—' : tokens(x.after)}</td>
      <td class="n">${$(x.credits)}</td><td class="wrap">${hidden ? '<span class="muted">(hidden)</span>' : e(x.title || '—')}</td></tr>`),
    'No compactions in this session.');

  const maxType = maxOf(d.byAgentType, 'credits');
  const byType = table(['Agent', '#Runs', '#Calls', '#Avg per run', '#Most expensive run', '#Cost', '#Share', ''],
    d.byAgentType.map((r) => `<tr><td>${e(r.name)}</td><td class="n">${int(r.runs)}</td><td class="n">${int(r.calls)}</td>
      <td class="n">${$(r.avgCredits)}</td><td class="n">${$(r.maxCredits)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxType, usd(r.credits, cfg))}</tr>`),
    'This session started no sub-agents.');
  const runs = d.subagents.slice(0, 50);
  const maxRun = maxOf(runs, 'credits');
  const runTable = table(['Run', 'Model', '#Turn', '#Calls', '#Peak context', 'Ran for', '#Cost', ''],
    runs.map((r) => `<tr><td title="${e(`${r.agentId}${r.parentToolCallId ? ` · tool call ${r.parentToolCallId}` : ''}`)}">${e(r.displayName || r.name || `(unnamed) ${r.agentId.slice(0, 8)}`)}</td>
      <td>${e(r.models)}</td><td class="n">${r.turnIndex === null ? '—' : int(r.turnIndex)}</td><td class="n">${int(r.calls)}</td>
      <td class="n">${tokens(r.maxContext)}</td><td>${span(r.firstAt, r.lastAt)}</td><td class="n">${$(r.credits)}</td>${bar(r.credits, maxRun, usd(r.credits, cfg))}</tr>`), '');

  const cacheTable = table(['When', 'Agent', '#Turn', '#Idle before', '#Cache write', '#Write cost', '#Above cache reads'],
    c.top.slice(0, 30).map((r) => `<tr><td>${e(localTime(r.at))}</td><td>${e(who(r.agentId))}</td><td class="n">${r.turnIndex === null ? '—' : int(r.turnIndex)}</td>
      <td class="n">${duration(r.gapMinutes * 60000)}</td><td class="n">${tokens(r.cacheWriteTokens)}</td><td class="n">${$(r.writeCredits)}</td><td class="n">${$(r.excessCredits)}</td></tr>`),
    `No cache rebuilds after an idle gap of more than ${dec1(c.idleMinutes)} minutes.`);
  const gapTable = c.rebuilds ? table(['Idle gap', '#Rebuilds', '#Above cache reads'],
    c.byGap.map((g) => `<tr><td>${e(g.bucket)}</td><td class="n">${int(g.rebuilds)}</td><td class="n">${$(g.excessCredits)}</td></tr>`)) : '';

  let toolsHtml;
  if (!ev) {
    toolsHtml = '<p class="muted">Copilot CLI kept no events.jsonl for this session, so tool executions, tool definitions and agent names are not available. The session store does not record them.</p>';
  } else {
    const maxTool = maxOf(ev.tools, 'estCredits');
    const td = ev.toolDefinitions;
    toolsHtml = `${table(['Tool', '#Runs', '#Failed', '#Time', '#Result tokens', '#Est. context cost', ''],
      ev.tools.map((t) => `<tr><td>${e(t.tool)}</td><td class="n">${int(t.executions)}</td><td class="n">${int(t.failures)}</td><td class="n">${duration(t.durationMs)}</td>
        <td class="n">${tokens(t.resultTokens)}</td><td class="n">~${$(t.estCredits)}</td>${bar(t.estCredits, maxTool, usd(t.estCredits, cfg))}</tr>`), 'No tool executions recorded.')}
      <p>Tool definitions: ${td.callsWithData ? `${tokens(td.avgTokens)} tokens on average (up to ${tokens(td.maxTokens)}, ${int(td.maxTools)} tools) sent with each of ${int(td.callsWithData)} calls, about ${$(td.estCredits)}, ${td.credits > 0 ? `${((td.estCredits / td.credits) * 100).toFixed(1)}%` : '—'} of those calls' cost.` : 'not recorded by this Copilot CLI version.'}</p>
      <p class="muted">Estimates. A tool result is priced as a cache write on the next call of the agent that ran it and as cached input on every later call, until a compaction (main agent) or the end of the sub-agent; Copilot may drop results sooner, so long-lived results are overstated. Tool definitions are priced as cache reads when the call read that many tokens from the cache, else as cache writes or uncached input, at each call's own prices. Exact amounts are only the per-call totals.</p>`;
  }

  /** @param {string} h @param {string} body */
  const section = (h, body) => `<section><h2>${e(h)}</h2>${body}</section>`;
  return `${head}
  <div class="tiles">${tiles}</div>
  ${section('Prompt timeline: cost per turn', timeline)}
  ${section('Context growth (main agent)', `${contextChart(d.context, d.compactions)}<p class="muted">${int(d.contextPoints)} main-agent calls${d.contextPoints > d.context.length ? `, drawn as ${int(d.context.length)} points (largest of each stretch)` : ''}. Sub-agents have their own context.</p>${compactions}`)}
  <div class="grid2">
  ${section('Sub-agents by type', byType)}
  ${section('Most expensive sub-agent runs', runTable || '<p class="muted">—</p>')}
  </div>
  ${section('Cache rebuilds after idle gaps', `<p>${int(c.rebuilds)} calls wrote ${tokens(c.rebuildTokens)} tokens to the cache after more than ${dec1(c.idleMinutes)} idle minutes: ${$(c.rebuildCredits)}, of which ${$(c.excessCredits)} above what cache reads of the same tokens cost. All cache writes in this session: ${$(c.totalWriteCredits)}. Cold starts (first call of the session or of a sub-agent): ${int(c.coldStarts)}, ${$(c.coldStartCredits)}.</p>
    <div class="grid2"><div>${gapTable}</div><div></div></div>${cacheTable}
    <p class="muted">The idle gap is the start of a call minus the end of the same agent's previous call. A warm call would still have written its few new tokens, so the amount above cache reads is a slight overestimate.</p>`)}
  ${section('Tools', toolsHtml)}
  <p class="muted">Amounts are Copilot's per-call totals (total_nano_aiu) at ${e(usd(1, cfg))} per AI credit, except where marked as estimates.</p>`;
}

const WIDTHS = Array.from({ length: 101 }, (_, i) => `.w${i}{width:${i}%}`).join('');

const STYLE = `
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 20px 28px; max-width: 1400px; }
  h1 { font-size: 1.3em; margin: 16px 0 2px; } h2 { font-size: 1.05em; margin: 26px 0 8px; }
  .muted { color: var(--vscode-descriptionForeground); }
  .sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 12px 0 4px; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; padding: 4px 12px; border-radius: 3px; cursor: pointer; font: inherit; }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; margin-top: 10px; }
  .tile { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px 12px; }
  .tile .l, .tile .s { color: var(--vscode-descriptionForeground); font-size: .9em; }
  .tile .v { font-size: 1.45em; font-weight: 600; font-variant-numeric: tabular-nums; margin: 2px 0; }
  .empty { margin: 14px 0; padding: 10px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(520px, 1fr)); gap: 0 28px; }
  table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); white-space: nowrap; vertical-align: top; }
  td.wrap { white-space: normal; min-width: 260px; }
  th { color: var(--vscode-descriptionForeground); font-weight: 500; } .n { text-align: right; }
  td.bar { width: 18%; min-width: 80px; }
  td.bar .b { display: block; height: 8px; margin-top: 5px; border-radius: 0 4px 4px 0; background: var(--vscode-charts-blue, var(--vscode-focusBorder)); }
  tr:hover td { background: var(--vscode-list-hoverBackground); }
  .tag { font-size: .8em; padding: 0 4px; border-radius: 3px; border: 1px solid var(--vscode-charts-orange, currentColor); color: var(--vscode-charts-orange, inherit); }
  svg.ctx { width: 100%; height: 200px; display: block; border-bottom: 1px solid var(--vscode-panel-border); }
  .cline { fill: none; stroke: var(--vscode-charts-blue, var(--vscode-focusBorder)); stroke-width: 2; vector-effect: non-scaling-stroke; }
  .cmark { stroke: var(--vscode-charts-orange, var(--vscode-editorWarning-foreground)); stroke-width: 1; stroke-dasharray: 4 3; vector-effect: non-scaling-stroke; }
  .axis { display: flex; justify-content: space-between; font-size: .85em; margin-top: 2px; }
  ${WIDTHS}
`;

const SCRIPT = `
  const vscode = acquireVsCodeApi();
  document.addEventListener('click', (ev) => {
    const b = ev.target instanceof Element ? ev.target.closest('button[data-action]') : null;
    if (b) vscode.postMessage({ type: b.dataset.action });
  });
`;

/**
 * The whole document.
 * @param {SessionViewModel} m
 * @param {string} [nonce]
 */
function sessionHtml(m, nonce = crypto.randomBytes(16).toString('base64')) {
  const n = e(nonce);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${n}'; script-src 'nonce-${n}';">
<style nonce="${n}">${STYLE}</style></head><body>
  <main>${bodyHtml(m)}</main>
  <script nonce="${n}">${SCRIPT}</script>
</body></html>`;
}

/**
 * Quick pick entries: recent sessions, then the most expensive ones not already listed.
 * @param {{ recent: Array<Record<string, any>>, top: Array<Record<string, any>> }} list
 * @param {Record<string, any>} cfg
 * @param {number} separatorKind vscode.QuickPickItemKind.Separator
 * @returns {Array<{ label: string, description?: string, detail?: string, sessionId?: string, kind?: number }>}
 */
function sessionPickItems(list, cfg, separatorKind) {
  /** @param {Record<string, any>} s */
  const item = (s) => ({
    label: cfg.hidePrompts ? `Session ${String(s.id).slice(0, 8)}` : (firstCodePoints(String(s.summary || ''), 80) || `Session ${String(s.id).slice(0, 8)}`),
    description: `${usd(s.credits, cfg)} · ${int(s.calls)} calls`,
    detail: `${localTime(s.lastAt)}${s.cwd ? ` · ${path.basename(String(s.cwd))}` : ''} · ${s.id}`,
    sessionId: String(s.id),
  });
  const seen = new Set(list.recent.map((s) => String(s.id)));
  const top = list.top.filter((s) => !seen.has(String(s.id)));
  return [
    ...(list.recent.length ? [{ label: 'Recent', kind: separatorKind }, ...list.recent.map(item)] : []),
    ...(top.length ? [{ label: 'Most expensive', kind: separatorKind }, ...top.map(item)] : []),
  ];
}

/**
 * The handler of copilotMeter.showSession.
 * @param {{
 *   vscode: typeof import('vscode'),
 *   getConfig: () => Record<string, any> & { dbPath: string },
 *   getHistoryPath: () => string,
 *   logError?: (what: string, err?: unknown) => void,
 * }} deps
 * @returns {((arg?: unknown) => Promise<void>) & { update: () => Promise<void>, dispose: () => void }} update() renders an open panel again, dispose() closes it.
 */
function createSessionCommand({ vscode, getConfig, getHistoryPath, logError = () => {} }) {
  /** @type {import('vscode').WebviewPanel | undefined} */
  let panel;
  let currentId = '';
  /** Only the latest render may write: an earlier, slower one read older settings. */
  let renders = 0;
  /** @param {unknown} err */
  const message = (err) => String(err instanceof Error ? err.message : err).split('\n')[0].slice(0, 300);

  async function pick() {
    const cfg = getConfig();
    let list;
    try {
      list = await analytics.listSessions(cfg.dbPath, { historyPath: getHistoryPath(), limit: 20 });
    } catch (err) {
      logError('Could not list sessions', err);
      vscode.window.showErrorMessage(`Copilot Meter: could not list sessions: ${message(err)}`);
      return '';
    }
    const items = sessionPickItems(list, cfg, vscode.QuickPickItemKind ? vscode.QuickPickItemKind.Separator : -1);
    if (!items.some((i) => i.sessionId)) {
      vscode.window.showInformationMessage('Copilot Meter: no Copilot CLI session with usage yet.');
      return '';
    }
    const choice = await vscode.window.showQuickPick(/** @type {any[]} */ (items), { placeHolder: 'Copilot CLI session to analyse', matchOnDescription: true, matchOnDetail: true });
    return choice && typeof choice.sessionId === 'string' ? choice.sessionId : '';
  }

  async function render() {
    const p = panel;
    const id = currentId;
    if (!p) return;
    const turn = ++renders;
    const cfg = getConfig();
    p.title = `Session ${id.slice(0, 8)}`;
    p.webview.html = sessionHtml({ cfg, loading: true, sessionId: id });
    try {
      const drill = await analytics.getSessionDrill(cfg.dbPath, id, { historyPath: getHistoryPath(), copilotDir: path.dirname(cfg.dbPath) });
      if (panel !== p || turn !== renders) return;
      p.webview.html = sessionHtml({ cfg, drill });
    } catch (err) {
      logError('Could not read the session', err);
      if (panel === p && turn === renders) p.webview.html = sessionHtml({ cfg, error: message(err) });
    }
  }

  /** @param {any} msg */
  async function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'refresh') await render();
    else if (msg.type === 'pick') {
      const id = await pick();
      if (id) {
        currentId = id;
        await render();
      }
    }
  }

  /** @param {unknown} [arg] */
  async function showSession(arg) {
    const cfg = getConfig();
    if (!fs.existsSync(cfg.dbPath)) {
      vscode.window.showInformationMessage('Copilot Meter: there is no Copilot CLI session store yet.');
      return;
    }
    const raw = typeof arg === 'string' ? arg
      : arg && typeof arg === 'object' && typeof (/** @type {any} */ (arg)).sessionId === 'string' ? (/** @type {any} */ (arg)).sessionId : '';
    let id = raw && analytics.isSessionId(raw) ? raw : '';
    if (!id) id = await pick();
    if (!id) return;
    currentId = id;
    if (!panel) {
      const p = vscode.window.createWebviewPanel('copilotMeter.session', 'Session', vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [],
      });
      panel = p;
      p.onDidDispose(() => {
        if (panel === p) panel = undefined;
      });
      p.webview.onDidReceiveMessage((msg) => (panel === p ? onMessage(msg).catch((err) => logError('Session view action failed', err)) : undefined));
    } else {
      panel.reveal();
    }
    await render();
  }
  return Object.assign(showSession, { update: render, dispose: () => { if (panel) panel.dispose(); } });
}

module.exports = { sessionHtml, sessionPickItems, createSessionCommand, contextChart, SCRIPT };
