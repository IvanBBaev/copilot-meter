// @ts-check
'use strict';

const vscode = require('vscode');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { createHash } = require('node:crypto');
const { budgetPercent, formatBudgetPercent, formatSpentCredits, formatCredits, pricingNote, getSummary, getDetails, computeStatus, billingCycle, insights, isLiveCall, PERIOD_LABELS } = require('./usage');
const { buildHistory } = require('./history');
const { SETTINGS, validateSetting, hookConfigText } = require('./settings');

/** @typedef {import('./usage').Period} Period */

/**
 * Every setting from settings.js by key, plus the resolved database path.
 * @typedef {Record<string, any> & import('./usage').Budget & { dbPath: string }} Config
 */

/** @returns {Config} */
function readConfig() {
  const c = vscode.workspace.getConfiguration('copilotMeter');
  /** @type {Record<string, any>} */
  const values = {};
  for (const def of SETTINGS) {
    const checked = validateSetting(def.key, c.get(def.key, def.default));
    values[def.key] = checked.ok ? checked.value : def.default;
  }
  const rawDb = values.dbPath || path.join(process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'session-store.db');
  return {
    ...values, monthlyBudget: values.monthlyBudget, workdays: values.workdays,
    dbPathRaw: values.dbPath, dbPath: rawDb.startsWith('~') ? path.join(os.homedir(), rawDb.slice(1)) : rawDb,
  };
}

/**
 * Writes the settings the Copilot CLI hook shares with the extension to config.env next to the
 * hook script. Only numeric values are written; the hook ignores every other line.
 * @param {Config} cfg
 * @param {number} pausedUntil Epoch seconds until which hard stops are paused (0 = not paused).
 */
function writeHookConfig(cfg, pausedUntil) {
  const dir = path.join(path.dirname(cfg.dbPath), 'hooks', 'token-alert');
  if (!fs.existsSync(dir)) return;
  const text = hookConfigText(cfg, pausedUntil);
  try {
    fs.writeFileSync(path.join(dir, 'config.env'), `${text}\n`);
  } catch (err) {
    console.error('Copilot Spend Guard: could not write the hook config', err);
  }
}

const usdFull = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const dec1 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

/**
 * @param {number|null} credits
 * @param {Config} cfg
 * @param {boolean} [compact] Drop cents once the amount reaches $100.
 */
function usd(credits, cfg, compact = false) {
  if (credits === null) return '—';
  const value = Number(credits || 0) * cfg.usdPerCredit;
  return compact && value >= 100 ? usdWhole.format(value) : usdFull.format(value);
}

/**
 * @param {import('./usage').Summary} summary
 * @param {string} period
 * @param {string} value
 */
function coveredCost(summary, period, value) {
  const coverage = summary.pricing?.[period];
  if (coverage === 'unknown') return '—';
  return coverage === 'partial' ? value + ' (partial)' : value;
}

/**
 * Prefix a formatted percentage with "at least " when the period's pricing is
 * partial, because the underlying spend is only a lower bound.
 * @param {import('./usage').Summary} summary
 * @param {string} period
 * @param {string} pct
 * @returns {string}
 */
function coveredPercent(summary, period, pct) {
  return summary.pricing?.[period] === 'partial' ? 'at least ' + pct : pct;
}

/** @param {import('./usage').Summary} summary */
function incompleteMonth(summary) {
  return summary.pricing?.month === 'partial' || summary.pricing?.month === 'unknown';
}

/** @param {number|null|undefined} n */
function tokens(n) {
  if (n == null) return '—';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}K`;
  return int.format(n);
}

/** @param {number} ms */
function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${int.format(ms)} ms`;
  if (ms < 60000) return `${dec1.format(ms / 1000)} s`;
  if (ms < 3600000) return `${dec1.format(ms / 60000)} min`;
  return `${dec1.format(ms / 3600000)} h`;
}

/** @param {unknown} s */
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
}

/** @param {string} s */
function escapeMd(s) {
  return String(s).replace(/[\\`*_{}\[\]()#+\-.!|<>]/g, '\\$&');
}

/** @param {string} iso */
function localTime(iso) {
  return iso ? new Date(iso).toLocaleString() : '—';
}

// Percent-of-budget levels for the optional in-editor warnings (the CLI hook shows its own popups).
const MONTH_LEVELS = [50, 75, 90, 100, 150, 200, 300, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
const DAY_LEVELS = [100, 200, 300, 500, 1000, 2000, 5000, 10000, 20000, 50000];

/**
 * @param {number} pct
 * @param {number[]} levels
 */
function highestLevel(pct, levels) {
  let hit = 0;
  for (const l of levels) if (pct >= l) hit = l;
  return hit;
}

/**
 * Node converts intervals above its signed 32-bit limit to one millisecond.
 * Wait in chunks so a monthly rebuild still runs once a month.
 * @param {() => Promise<void>} run
 * @param {number} interval
 */
function repeat(run, interval) {
  /** @type {NodeJS.Timeout} */
  let timer;
  const wait = (remaining = interval) => {
    const delay = Math.min(remaining, 2147483647);
    timer = setTimeout(() => {
      if (remaining > delay) return wait(remaining - delay);
      wait();
      void run();
    }, delay);
  };
  wait();
  return () => clearTimeout(timer);
}

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  // Notifications, the sqlite3 command line and the Copilot/VS Code storage paths used here are macOS ones.
  if (process.platform !== 'darwin') {
    vscode.window.showInformationMessage('Copilot Spend Guard currently supports macOS only.');
    return;
  }
  let cfg = readConfig();
  let item = createItem();
  let lamps = createLamps();
  /** @type {(() => void) | undefined} */
  let stopRefresh;
  /** @type {vscode.WebviewPanel | undefined} */
  let panel;
  /** @type {Period} */
  let panelPeriod;
  let renderVersion = 0;
  let resetting = false;
  /** @type {Promise<void> | undefined} */
  let refreshing;
  let refreshRequested = false;
  let disposed = false;
  const historyPath = path.join(context.globalStorageUri.fsPath, 'history.db');
  /** @type {import('./history').HistoryStats | null} */
  let historyStats = null;
  let rebuilding = false;
  let historyFailed = false;
  /** @type {(() => void) | undefined} */
  let stopHistory;
  // Global state spans workspaces. Avoid storing local database paths in its keys.
  const alertScope = () => createHash('sha256').update(path.resolve(cfg.dbPath)).digest('hex');
  /** Sessions already warned about, so each warning shows once per session. */
  const warnedMaxEffort = new Set();
  const warnedContext = new Set();
  // Legacy unscoped pauses cannot be attributed to a specific store.
  const pauseKey = () => `${alertScope()}-hardStopPausedUntil`;
  const pausedUntil = () => Number(context.globalState.get(pauseKey(), 0));
  /** @param {number|null} count @returns {count is number} */
  function warnContext(count) {
    return count !== null && cfg.warnContextTokens > 0 && count >= cfg.warnContextTokens;
  }
  const history = () => (cfg.importHistory ? historyPath : '');
  const queryOpts = () => ({ cycleStartDay: cfg.billingCycleStartDay, topN: cfg.topN });

  async function rebuildHistory() {
    if (disposed || resetting || rebuilding || !cfg.importHistory) return;
    rebuilding = true;
    const { dbPath } = cfg;
    try {
      const stats = await buildHistory({ dbPath, copilotDir: path.dirname(dbPath), outPath: historyPath });
      if (disposed || cfg.dbPath !== dbPath || !cfg.importHistory) return;
      historyFailed = false;
      historyStats = stats;
      await refresh();
      if (panel) await renderSafe(panel);
    } catch (err) {
      console.error('Copilot Spend Guard: history rebuild failed', err);
      if (!disposed && cfg.dbPath === dbPath && cfg.importHistory) {
        historyFailed = true;
        if (panel) await renderSafe(panel);
      }
    } finally {
      rebuilding = false;
      if (cfg.dbPath !== dbPath && cfg.importHistory) void rebuildHistory();
    }
  }

  function createItem() {
    const it = vscode.window.createStatusBarItem('copilotMeter.cost', vscode.StatusBarAlignment.Right, cfg.statusBarPriority);
    it.name = 'Copilot Spend Guard';
    it.command = 'copilotMeter.showDetails';
    it.text = '$(sync~spin)';
    it.show();
    return it;
  }

  /**
   * Warning lamps left of the amount. Each is its own item because a status bar item has one colour.
   * Priorities sit just above the amount's, so the lamps stay directly to its left.
   */
  function createLamps() {
    /** @param {string} id @param {number} offset @param {string} name */
    const lamp = (id, offset, name) => {
      const it = vscode.window.createStatusBarItem(`copilotMeter.lamp.${id}`, vscode.StatusBarAlignment.Right, cfg.statusBarPriority + offset);
      it.name = `Copilot Spend Guard: ${name}`;
      it.command = 'copilotMeter.showDetails';
      return it;
    };
    return {
      budget: lamp('budget', 0.0004, 'budget'),
      effort: lamp('effort', 0.0003, 'expensive settings'),
      stop: lamp('stop', 0.0002, 'hard stops'),
      live: lamp('live', 0.0001, 'live session'),
    };
  }

  const LAMP_COLORS = {
    ok: new vscode.ThemeColor('charts.green'),
    warning: new vscode.ThemeColor('charts.yellow'),
    error: new vscode.ThemeColor('charts.red'),
    live: new vscode.ThemeColor('charts.blue'),
    off: new vscode.ThemeColor('disabledForeground'),
  };

  /**
   * @param {vscode.StatusBarItem} it
   * @param {string} icon
   * @param {vscode.ThemeColor | undefined} color
   * @param {string} tip
   */
  function setLamp(it, icon, color, tip) {
    it.text = `$(${icon})`;
    it.color = color;
    it.tooltip = tip;
    it.show();
  }

  function hideLamps() {
    for (const it of Object.values(lamps)) it.hide();
  }

  /**
   * @param {import('./usage').Summary} summary
   * @param {import('./usage').Status} status
   * @param {boolean} live
   */
  function updateLamps(summary, status, live) {
    if (!cfg.statusBarLamps) return hideLamps();
    const last = live ? summary.lastSession : null;

    setLamp(lamps.budget, 'spend-guard-dollar', LAMP_COLORS[status.level === 'error' ? 'error' : status.level === 'warning' ? 'warning' : 'ok'],
      incompleteMonth(summary) || summary.pricing?.day === 'unknown' || summary.pricing?.day === 'partial'
        ? 'Budget: some calls have no recorded price. Thresholds use recorded costs only.'
        : `Budget: ${formatBudgetPercent(status.monthPct)}% of the month used (${coveredCost(summary, 'month', usd(summary.monthCredits, cfg))}), ${formatBudgetPercent(status.dayPct)}% of today's share`);

    const costly = [];
    if (last && last.effort === 'max') costly.push('reasoning effort is max, the most expensive setting');
    if (last && warnContext(last.contextTokens)) costly.push(`context is ${tokens(last.contextTokens)} tokens per call`);
    setLamp(lamps.effort, 'spend-guard-warning', costly.length ? LAMP_COLORS.warning : LAMP_COLORS.off,
      costly.length ? `Live session: ${costly.join('; ')}` : 'No expensive settings in the live session');

    const paused = pausedUntil() * 1000 > Date.now();
    const hasLimits = cfg.hardStopSessionCredits > 0 || cfg.hardStopDailyCredits > 0 ||
      cfg.hardStopMonthlyCredits > 0 || cfg.hardStopMaxEffort;
    const action = cfg.hardStopAskToContinue ? 'ask whether to continue' : 'block without asking';
    const reached = [];
    if (cfg.hardStopEnabled) {
      if (last && last.credits != null && cfg.hardStopSessionCredits > 0 && last.credits >= cfg.hardStopSessionCredits) reached.push('session');
      if (cfg.hardStopDailyCredits > 0 && summary.dayCredits >= cfg.hardStopDailyCredits) reached.push('daily');
      if (cfg.hardStopMonthlyCredits > 0 && summary.monthCredits >= cfg.hardStopMonthlyCredits) reached.push('monthly');
      if (last && cfg.hardStopMaxEffort && last.effort === 'max') reached.push('max effort');
    }
    const stopLamp = setLamp.bind(null, lamps.stop, 'spend-guard-stop');
    if (!cfg.hardStopEnabled) stopLamp(LAMP_COLORS.off, 'Hard stops are off');
    else if (!hasLimits) stopLamp(LAMP_COLORS.off, 'Hard stops enabled with no limits configured');
    else if (paused) stopLamp(LAMP_COLORS.warning, `Hard stops paused until ${new Date(pausedUntil() * 1000).toLocaleString()}`);
    else if (reached.length) stopLamp(LAMP_COLORS.error, `Hard stop reached (${reached.join(', ')}). Configured to ${action}.`);
    else stopLamp(undefined, 'Hard stops are armed');

    setLamp(lamps.live, 'spend-guard-clock', last ? LAMP_COLORS.live : LAMP_COLORS.off,
      last ? `Live session: ${usd(last.credits, cfg)} · ${int.format(last.calls)} calls${pricingNote(last.pricedCalls, last.calls)}` : 'No Copilot CLI session running');
  }

  // A manual refresh or completed import can invalidate an in-flight read.
  // Coalesce callers and let them await the follow-up read as well.
  function refresh() {
    refreshRequested = true;
    return refreshing ??= drainRefreshes();
  }

  async function drainRefreshes() {
    try {
      while (refreshRequested && !disposed) {
        refreshRequested = false;
        await refreshOnce();
      }
    } finally {
      refreshing = undefined;
    }
  }

  async function refreshOnce() {
    const source = cfg;
    try {
      if (!fs.existsSync(cfg.dbPath)) {
        item.text = '$—';
        item.tooltip = `Copilot CLI session store not found: ${cfg.dbPath}`;
        item.backgroundColor = undefined;
        hideLamps();
        return;
      }
      const summary = await getSummary(cfg.dbPath, history(), queryOpts());
      if (disposed || source !== cfg) return;
      const status = computeStatus(summary, cfg);
      const last = summary.lastSession;
      const live = !!last && isLiveCall(last.lastAt);

      /** @type {Record<string, number|null>} */
      const byPeriod = {
        month: summary.monthCredits,
        week: summary.weekCredits,
        day: summary.dayCredits,
        hour: summary.hourCredits,
        session: live && last ? last.credits : 0,
      };
      /** @param {string} period */
      const cost = (period) => {
        const partial = period === 'session' && live && last && pricingNote(last.pricedCalls, last.calls);
        return coveredCost(summary, period, usd(byPeriod[period], cfg, true)) + (partial ? ' (partial)' : '');
      };
      const second = cfg.statusBarSecondPeriod !== 'none' && cfg.statusBarSecondPeriod !== cfg.statusBarPeriod
        ? `${cost(cfg.statusBarSecondPeriod)} · `
        : '';
      item.text = `${live && cfg.showLiveIndicator && !cfg.statusBarLamps ? '$(pulse) ' : ''}${second}${cost(cfg.statusBarPeriod)}`;
      item.backgroundColor =
        status.level === 'error'
          ? new vscode.ThemeColor('statusBarItem.errorBackground')
          : status.level === 'warning'
            ? new vscode.ThemeColor('statusBarItem.warningBackground')
            : undefined;
      item.tooltip = tooltip(summary, status, live);
      updateLamps(summary, status, live);

      if (cfg.notifyThresholds) notifyThresholds(summary, status);
      if (live && last) warnAboutSession(last);
    } catch (err) {
      if (disposed || source !== cfg) return;
      item.text = '$ ⚠';
      item.tooltip = `Copilot Spend Guard: ${err instanceof Error ? err.message : String(err)}`;
      item.backgroundColor = undefined;
      hideLamps();
    }
  }

  /**
   * @param {import('./usage').Summary} summary
   * @param {import('./usage').Status} status
   * @param {boolean} live
   */
  function tooltip(summary, status, live) {
    const last = summary.lastSession;
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**Copilot Spend Guard** · ${escapeMd(usd(1, cfg))}/credit · ${formatCredits(cfg.monthlyBudget)} credits/month\n\n`);
    md.appendMarkdown('| | Cost | Credits | |\n|---|---:|---:|---|\n');
    /** @param {string} label @param {string} period @param {number} amount @param {string} note */
    function row(label, period, amount, note) {
      const missing = summary.pricing?.[period] === 'unknown';
      const cost = coveredCost(summary, period, usd(amount, cfg));
      md.appendMarkdown(`| ${label} | ${cost} | ${missing ? '—' : formatSpentCredits(amount)} | ${missing ? 'No recorded prices' : note} |\n`);
    }
    row('Last hour', 'hour', summary.hourCredits, 'burn rate per hour');
    row('Today', 'day', summary.dayCredits, `${coveredPercent(summary, 'day', formatBudgetPercent(status.dayPct) + '%')} of ${formatCredits(status.dayBudget)}/day`);
    row('Last 7 days', 'week', summary.weekCredits, '');
    row('This month', 'month', summary.monthCredits, `${coveredPercent(summary, 'month', formatBudgetPercent(status.monthPct) + '%')} of ${formatCredits(cfg.monthlyBudget)}`);
    if (incompleteMonth(summary)) {
      md.appendMarkdown('| Remaining / forecast | — | — | Incomplete monthly pricing |\n');
    } else {
      if (status.overBudgetCredits > 0) {
        md.appendMarkdown(`| Over budget | ${usd(status.overBudgetCredits, cfg)} | ${formatCredits(status.overBudgetCredits)} | above your included share |\n`);
      } else {
        md.appendMarkdown(`| Remaining | ${usd(cfg.monthlyBudget - summary.monthCredits, cfg)} | ${formatCredits(cfg.monthlyBudget - summary.monthCredits)} | this month |\n`);
      }
      md.appendMarkdown(`| Forecast | ${usd(status.forecastCredits, cfg)} | ${formatCredits(status.forecastCredits)} | at month end |\n`);
    }
    if (last) {
      md.appendMarkdown(`| ${live ? '$(pulse) Live session' : 'Last session'} | ${usd(last.credits, cfg)} | ${last.credits == null ? '—' : formatSpentCredits(last.credits)} | ${int.format(last.calls)} calls${pricingNote(last.pricedCalls, last.calls)} |\n`);
      md.appendMarkdown(`\n${escapeMd(last.model || '?')} · effort **${escapeMd(last.effort || '—')}** · context ${tokens(last.contextTokens)} · ${escapeMd(localTime(last.lastAt))}`);
      if (last.effort === 'max') md.appendMarkdown('\n\n$(warning) Max reasoning effort is the most expensive setting.');
      if (warnContext(last.contextTokens)) md.appendMarkdown(`\n\n$(warning) Context reached the configured threshold of ${int.format(cfg.warnContextTokens)} tokens.`);
    }
    md.appendMarkdown('\n\n_Click for all metrics_');
    return md;
  }

  /** @param {import('./usage').LastSession} last */
  function warnAboutSession(last) {
    const session = `${alertScope()}:${last.id}`;
    if (cfg.warnOnMaxEffort && last.effort === 'max' && !warnedMaxEffort.has(session)) {
      warnedMaxEffort.add(session);
      vscode.window.showWarningMessage('Copilot: the running session uses reasoning effort "max", the most expensive setting. Consider High or Auto.');
    }
    if (warnContext(last.contextTokens) && !warnedContext.has(session)) {
      warnedContext.add(session);
      vscode.window.showWarningMessage(`Copilot: the running session sends ${tokens(last.contextTokens)} tokens of context per call. A new session or /compact makes every later call cheaper.`);
    }
  }

  /**
   * @param {import('./usage').Summary} summary
   * @param {import('./usage').Status} status
   */
  function notifyThresholds(summary, status) {
    const now = new Date();
    const cycleStart = billingCycle(cfg.billingCycleStartDay, now).start;
    const scope = alertScope();
    const monthKey = `${scope}-month-${cycleStart.getFullYear()}-${cycleStart.getMonth() + 1}-${cycleStart.getDate()}`;
    const dayKey = `${scope}-day-${now.toDateString()}`;
    const m = highestLevel(status.monthPct, MONTH_LEVELS);
    const d = highestLevel(status.dayPct, DAY_LEVELS);
    const mPrev = context.globalState.get(monthKey, 0);
    const dPrev = context.globalState.get(dayKey, 0);
    const openDetails = (/** @type {string|undefined} */ a) => !disposed && a && vscode.commands.executeCommand('copilotMeter.showDetails');
    if (m > mPrev) {
      context.globalState.update(monthKey, m);
      if (d > dPrev) context.globalState.update(dayKey, d);
      vscode.window.showWarningMessage(`Copilot: ${coveredPercent(summary, 'month', formatBudgetPercent(status.monthPct) + '%')} of the monthly AI credits used — ${coveredCost(summary, 'month', usd(summary.monthCredits, cfg))} this month, ${coveredCost(summary, 'day', usd(summary.dayCredits, cfg))} today.`, 'Details').then(openDetails);
    } else if (d > dPrev) {
      context.globalState.update(dayKey, d);
      vscode.window.showWarningMessage(`Copilot: ${coveredPercent(summary, 'day', formatBudgetPercent(status.dayPct) + '%')} of today's budget used — ${coveredCost(summary, 'day', usd(summary.dayCredits, cfg))} today.`, 'Details').then(openDetails);
    }
  }

  async function showDetails() {
    if (disposed) return;
    if (panel) {
      panel.reveal();
    } else {
      panelPeriod = cfg.defaultDetailsPeriod;
      panel = vscode.window.createWebviewPanel('copilotMeter.details', 'Copilot Spend Guard', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: false });
      panel.onDidDispose(() => { panel = undefined; });
      panel.webview.onDidReceiveMessage(async (msg) => {
        if (msg && msg.type === 'period' && Object.prototype.hasOwnProperty.call(PERIOD_LABELS, msg.value)) panelPeriod = msg.value;
        if (msg && msg.type === 'rebuild') {
          await rebuildHistory();
          return;
        }
        if (msg && msg.type === 'setting') {
          const checked = validateSetting(String(msg.key), msg.value);
          // The configuration listener re-reads the settings and re-renders the view.
          if (checked.ok) await vscode.workspace.getConfiguration('copilotMeter').update(String(msg.key), checked.value, vscode.ConfigurationTarget.Global);
          else if (panel) await renderSafe(panel);
          return;
        }
        if (msg && msg.type === 'resetSettings') {
          const c = vscode.workspace.getConfiguration('copilotMeter');
          if (resetting || disposed) return;
          resetting = true;
          renderVersion++;
          if (panel) panel.webview.html = '<body><p role="status">Resetting settings…</p></body>';
          try {
            // Clear the store before enabling imports, even if a later write fails.
            await c.update('dbPath', undefined, vscode.ConfigurationTarget.Global);
            for (const def of SETTINGS) {
              if (disposed) return;
              if (def.key !== 'dbPath') await c.update(def.key, undefined, vscode.ConfigurationTarget.Global);
            }
          } catch {
            if (!disposed) void vscode.window.showWarningMessage('Copilot Spend Guard could not reset all settings. Check the remaining values.');
          } finally {
            resetting = false;
            if (!disposed) applyConfiguration();
          }
          return;
        }
        if (msg && msg.type === 'openSettings') {
          vscode.commands.executeCommand('workbench.action.openSettings', '@ext:ivanbbaev.copilot-meter');
          return;
        }
        if (msg && msg.type === 'pauseHardStops') {
          const minutes = Math.min(1440, Math.max(0, Number(msg.minutes) || 0));
          const source = cfg;
          const key = pauseKey();
          await context.globalState.update(key, minutes > 0 ? Math.floor(Date.now() / 1000) + minutes * 60 : 0);
          if (disposed) return;
          if (key !== pauseKey()) {
            // Two database filenames can share one hook directory. Keep the active settings there.
            if (path.dirname(path.resolve(source.dbPath)) !== path.dirname(path.resolve(cfg.dbPath))) {
              writeHookConfig(source, Number(context.globalState.get(key, 0)));
            }
            return;
          }
          writeHookConfig(cfg, pausedUntil());
        }
        if (panel) await renderSafe(panel);
        refresh();
      });
    }
    await renderSafe(panel);
  }

  /** @param {vscode.WebviewPanel} p */
  async function renderSafe(p) {
    if (resetting) return;
    const source = cfg;
    // Period changes and history refreshes can overlap even with the same configuration.
    const version = ++renderVersion;
    const current = () => !disposed && version === renderVersion && source === cfg && panel === p;
    try {
      const [summary, details] = await Promise.all([
        getSummary(cfg.dbPath, history(), queryOpts()),
        getDetails(cfg.dbPath, panelPeriod, history(), { ...queryOpts(), isCurrent: current, includeChat: cfg.importHistory && cfg.showVscodeChat }),
      ]);
      if (!current()) return;
      p.webview.html = detailsHtml(summary, computeStatus(summary, cfg), details, cfg, cfg.importHistory ? historyStats : null, pausedUntil(), historyFailed);
    } catch (err) {
      if (!current()) return;
      // A failed summary also makes the remaining breakdown queries obsolete.
      renderVersion++;
      p.webview.html = `<body><p>${escapeHtml(err instanceof Error ? err.message : err)}</p></body>`;
    }
  }

  function schedule() {
    stopRefresh?.();
    stopHistory?.();
    stopRefresh = repeat(() => refreshing ?? refresh(), cfg.refreshSeconds * 1000);
    stopHistory = cfg.importHistory ? repeat(rebuildHistory, cfg.historyRebuildMinutes * 60000) : undefined;
  }

  function applyConfiguration() {
    const previous = cfg;
    cfg = readConfig();
    const changedStore = cfg.dbPath !== previous.dbPath;
    // Remove hidden data immediately, before the replacement SQLite queries finish.
    if (panel && (changedStore || (!previous.hidePrompts && cfg.hidePrompts) ||
        (previous.showVscodeChat && !cfg.showVscodeChat) || (previous.importHistory && !cfg.importHistory))) {
      panel.webview.html = '<body><p role="status">Loading details…</p></body>';
    }
    if (changedStore || cfg.importHistory !== previous.importHistory) {
      // A replacement read may wait behind an in-flight query from the old source.
      item.text = '$(sync~spin)';
      item.tooltip = undefined;
      item.backgroundColor = undefined;
      hideLamps();
      historyStats = null;
      historyFailed = false;
      if (cfg.importHistory) void rebuildHistory();
    }
    // Priority is fixed at creation, so the item must be recreated to move it.
    if (cfg.statusBarPriority !== previous.statusBarPriority) {
      item.dispose();
      item = createItem();
      for (const it of Object.values(lamps)) it.dispose();
      lamps = createLamps();
    }
    writeHookConfig(cfg, pausedUntil());
    schedule();
    refresh();
    if (panel) renderSafe(panel);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('copilotMeter.refresh', refresh),
    vscode.commands.registerCommand('copilotMeter.rebuildHistory', rebuildHistory),
    vscode.commands.registerCommand('copilotMeter.showDetails', showDetails),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('copilotMeter')) return;
      if (!resetting) applyConfiguration();
    }),
    vscode.window.onDidChangeWindowState((s) => { if (s.focused) refresh(); }),
    { dispose: () => {
      disposed = true;
      stopRefresh?.();
      stopHistory?.();
      clearTimeout(startup);
      panel?.dispose();
      panel = undefined;
      item.dispose();
      for (const it of Object.values(lamps)) it.dispose();
    } }
  );

  schedule();
  refresh();
  // Parsing older sessions takes a second or two; keep it off the startup path.
  const startup = setTimeout(rebuildHistory, 5000);
  writeHookConfig(cfg, pausedUntil());
}

const CONTEXT_BUCKETS = { 0: 'Unknown', 1: '< 50K', 2: '50K – 100K', 3: '100K – 200K', 4: '200K – 400K', 5: '≥ 400K' };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TOKEN_TYPES = new Map([
  ['input', 'Input (uncached)'], ['cache_read', 'Cache read'], ['cache_write', 'Cache write'], ['output', 'Output'],
]);

/**
 * @param {import('./usage').Summary} summary
 * @param {import('./usage').Status} status
 * @param {import('./usage').Details} d
 * @param {Config} cfg
 * @param {import('./history').HistoryStats | null} history
 * @param {number} pausedUntil Epoch seconds until which hard stops are paused.
 */
function detailsHtml(summary, status, d, cfg, history, pausedUntil, historyFailed = false) {
  const nonce = Math.random().toString(36).slice(2);
  const t = d.totals;
  const calls = Number(t.calls || 0);
  const priced = Number(t.pricedCalls ?? calls);
  const total = Number(t.credits || 0);
  /** @param {number} c */
  const $ = (c) => escapeHtml(usd(c, cfg));
  /** @param {number} c */
  const share = (c) => (c != null && total > 0 && priced === calls ? `${((Number(c) / total) * 100).toFixed(1)}%` : '—');

  /**
   * Inline single-hue bar; the hover title carries the exact values.
   * @param {number} value
   * @param {number} max
   * @param {string} title
   */
  const bar = (value, max, title) =>
    `<td class="bar" title="${escapeHtml(title)}"><span style="width:${max > 0 && value > 0 ? Math.max(0.5, (Number(value) / max) * 100).toFixed(1) : 0}%"></span></td>`;

  /**
   * @param {string[]} head Column titles; a leading "#" right-aligns the column.
   * @param {string[]} rows Pre-rendered <tr> rows.
   */
  const table = (head, rows) =>
    rows.length
      ? `<table><tr>${head.map((h) => (h.startsWith('#') ? `<th class="n">${h.slice(1)}</th>` : `<th>${h}</th>`)).join('')}</tr>${rows.join('')}</table>`
      : '<p class="muted">No data for this period.</p>';

  /** @param {Record<string, any>} row */
  const groupCostText = (row) => usd(row.credits, cfg) + pricingNote(row.pricedCalls, row.calls);
  /** @param {Record<string, any>} row */
  const groupCost = (row) => escapeHtml(groupCostText(row));
  /** @param {Record<string, any>} row */
  const completeCost = (row) => row.credits != null && (row.pricedCalls == null || row.pricedCalls === row.calls);
  /** @param {Record<string, any>} row */
  const budgetLabel = (row, periods = 1) => !completeCost(row) ? '—'
    : formatBudgetPercent(budgetPercent(row.credits, cfg.monthlyBudget, periods)) + '%';

  // Share each table's scale across its rows for this render only.
  /** @param {'credits'|'promptTokens'} field */
  function maximumFor(field) {
    /** @type {Map<Array<Record<string, any>>, number>} */
    const scales = new Map();
    return (/** @type {Array<Record<string, any>>} */ rows) => {
      const known = scales.get(rows);
      if (known !== undefined) return known;
      const max = rows.reduce((largest, row) => Math.max(largest, Number(row[field] || 0)), 0);
      scales.set(rows, max);
      return max;
    };
  }
  const maxOf = maximumFor('credits');

  const prompts = Number(t.prompts || 0);
  const matched = Number(t.matchedPrompts || 0);
  const cacheHit = Number(t.cacheMeasuredInput) > 0
    ? (Number(t.cacheMeasuredReads) / Number(t.cacheMeasuredInput)) * 100 : null;
  const activeHours = Number(t.pricedDurationMs || 0) / 3600000;
  const refsBy = Object.fromEntries(d.refs.map((r) => [r.refType, r.count]));
  const filesBy = Object.fromEntries(d.files.map((r) => [r.tool, r.files]));
  const levelCls = status.level === 'error' ? 'bad' : status.level === 'warning' ? 'warn' : '';

  const tile = (/** @type {string} */ label, /** @type {string} */ value, /** @type {string} */ sub, cls = '') =>
    `<div class="tile ${cls}"><div class="l">${label}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;

  /** @param {{premiumRequests?: number|null, missingMultipliers?: number}} totals @param {string} description */
  function premiumTile({ premiumRequests, missingMultipliers = 0 }, description) {
    if (premiumRequests == null) return tile('Premium requests', '—', 'No multipliers recorded');
    const note = missingMultipliers
      ? `Partial total · ${int.format(missingMultipliers)} missing multiplier${missingMultipliers === 1 ? '' : 's'}`
      : description;
    return tile('Premium requests', formatCredits(premiumRequests), note);
  }

  // Always-on budget row, independent of the selected period.
  const budgetTiles = [
    tile('Last hour', coveredCost(summary, 'hour', $(summary.hourCredits)), summary.pricing?.hour === 'unknown' ? 'No recorded prices' : 'burn rate per hour'),
    tile('Today', coveredCost(summary, 'day', $(summary.dayCredits)), summary.pricing?.day === 'unknown' ? 'No recorded prices' : `${coveredPercent(summary, 'day', formatBudgetPercent(status.dayPct) + '%')} of the ${formatCredits(status.dayBudget)}-credit daily budget`, status.dayPct >= 100 ? 'warn' : ''),
    tile('This month', coveredCost(summary, 'month', $(summary.monthCredits)), summary.pricing?.month === 'unknown' ? 'No recorded prices' : `${formatSpentCredits(summary.monthCredits)} / ${formatCredits(cfg.monthlyBudget)} credits · ${coveredPercent(summary, 'month', formatBudgetPercent(status.monthPct) + '%')}`, levelCls),
    ...(incompleteMonth(summary) ? [
      tile('Remaining', '—', 'Incomplete monthly pricing'),
      tile('Forecast', '—', 'Incomplete monthly pricing'),
    ] : [
      status.overBudgetCredits > 0
        ? tile('Over budget', $(status.overBudgetCredits), 'above your included share of the pooled credits', 'bad')
        : tile('Remaining', $(cfg.monthlyBudget - summary.monthCredits), `${formatCredits(cfg.monthlyBudget - summary.monthCredits)} credits left this month`),
      tile('Forecast', $(status.forecastCredits), 'month end at the current pace', status.forecastCredits > cfg.monthlyBudget ? 'warn' : ''),
    ]),
  ].join('');

  const costNote = priced === calls ? `${formatSpentCredits(total)} credits`
    : priced ? `Partial total · ${int.format(priced)} of ${int.format(calls)} calls priced` : 'No costs recorded';
  const perCall = priced ? `${$(total / priced)} per ${priced < calls ? 'priced ' : ''}call` : '';
  const periodTiles = [
    tile('Cost', calls && !priced ? '—' : $(total), costNote),
    tile('Model calls', int.format(calls), `${int.format(t.sessions || 0)} sessions`),
    tile('Prompts', int.format(prompts), matched ? `${dec1.format(t.promptCalls / matched)} calls per prompt · ${int.format(matched)} matched` : ''),
    tile('Cost per prompt', matched && t.promptCredits != null ? $(t.promptCredits / matched) : '—', perCall),
    tile('Cost per session', t.sessions && t.sessionCredits != null ? $(t.sessionCredits / Number(t.sessions)) : '—', ''),
    tile('Cost per active hour', activeHours > 0 ? $(t.timedCredits / activeHours) : '—',
      activeHours > 0 ? `${duration(t.pricedDurationMs)} of model time with recorded cost` : 'No paired measurements'),
    tile('Cache hit rate', cacheHit === null ? '—' : `${dec1.format(cacheHit)}%`,
      cacheHit === null ? 'No paired measurements' : `${tokens(t.cacheMeasuredReads)} of ${tokens(t.cacheMeasuredInput)} measured input tokens`),
    tile('Avg context', tokens(t.avgContext), `p50 ${tokens(d.percentiles.contextP50)} · p95 ${tokens(d.percentiles.contextP95)} · max ${tokens(t.maxContext)}`, Number(t.avgContext) >= 150000 ? 'warn' : ''),
    tile('Tokens in / out', `${tokens(t.inputTokens)} / ${tokens(t.outputTokens)}`, `${tokens(t.reasoningTokens)} reasoning · ${tokens(t.cacheWriteTokens)} cache write`),
    tile('Latency', duration(t.avgDurationMs), `p50 ${duration(d.percentiles.durationP50)} · p95 ${duration(d.percentiles.durationP95)}`),
    tile('Time to first token', duration(t.avgTtftMs), `p95 ${duration(d.percentiles.ttftP95)}`),
    tile('Output speed', t.outputTokensPerSec == null ? '—' : `${int.format(t.outputTokensPerSec)} tok/s`, 'output tokens per generating second'),
    premiumTile(t, 'legacy-billing equivalent (prompts × multiplier)'),
    tile('Compactions', int.format(t.compactions || 0), `${int.format(t.contentFilterHits || 0)} content-filter hits`),
    tile('Files', int.format(Object.values(filesBy).reduce((a, b) => a + Number(b), 0)), Object.entries(filesBy).map(([k, v]) => `${int.format(v)} ${escapeHtml(k)}`).join(' · ')),
    tile('Commits / PRs / issues', `${int.format(refsBy.commit || 0)} / ${int.format(refsBy.pr || 0)} / ${int.format(refsBy.issue || 0)}`, 'referenced by sessions'),
  ].join('');

  /** @param {Record<string, any>} row */
  function averageMultiplier(row) {
    if (row.multiplier == null) return '—';
    const note = row.missingMultipliers ? ` · ${int.format(row.missingMultipliers)} missing` : '';
    return `×${formatCredits(row.multiplier)}${note}`;
  }

  const notes = insights(d);

  const sections = [
    ['Where the cost goes: token type', table(['Token type', '#Tokens', '#Cost', '#Share', ''],
      d.byTokenType.map((r) => `<tr><td>${escapeHtml(TOKEN_TYPES.get(r.tokenType) ?? r.tokenType)}</td><td class="n">${tokens(r.tokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byTokenType), usd(r.credits, cfg))}</tr>`))],
    ['Who made the calls', table(['Initiator', '#Calls', '#Avg context', '#Cost', '#Share', ''],
      d.byInitiator.map((r) => `<tr><td>${escapeHtml(r.initiator)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${tokens(r.avgContext)}</td><td class="n">${groupCost(r)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byInitiator), groupCostText(r))}</tr>`))],
    ['Reasoning effort', table(['Effort', '#Calls', '#Avg context', '#Reasoning tokens', '#Cost', '#Share', ''],
      d.byEffort.map((r) => `<tr><td>${escapeHtml(r.effort)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${tokens(r.avgContext)}</td><td class="n">${tokens(r.reasoningTokens)}</td><td class="n">${groupCost(r)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byEffort), groupCostText(r))}</tr>`))],
    ['Models', table(['Model', '#Calls', '#Avg user multiplier', '#Input', '#Cache read', '#Output', '#Avg latency', '#Cost', '#Share', ''],
      d.byModel.map((r) => `<tr><td>${escapeHtml(r.model)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${averageMultiplier(r)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${tokens(r.cacheReadTokens)}</td><td class="n">${tokens(r.outputTokens)}</td><td class="n">${duration(r.avgDurationMs)}</td><td class="n">${groupCost(r)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byModel), groupCostText(r))}</tr>`))],
    ['Context size per call', table(['Context', '#Calls', '#Avg cost per call', '#Cost', '#Share', ''],
      d.byContext.map((r) => `<tr><td>${CONTEXT_BUCKETS[/** @type {keyof typeof CONTEXT_BUCKETS} */ (r.bucket)]}</td><td class="n">${int.format(r.calls)}</td><td class="n">${completeCost(r) ? $(r.avgCredits) : '—'}</td><td class="n">${groupCost(r)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byContext), groupCostText(r))}</tr>`))],
    ['Finish reasons', table(['Reason', '#Calls', '#Cost', '#Share'],
      d.byFinish.map((r) => `<tr><td>${escapeHtml(r.finishReason)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${groupCost(r)}</td><td class="n">${share(r.credits)}</td></tr>`))],
    ['Repositories', table(['Repository / folder', '#Sessions', '#Calls', '#Cost', '#Share', ''],
      d.byRepo.map((r) => `<tr><td>${escapeHtml(r.repo)}</td><td class="n">${int.format(r.sessions)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${groupCost(r)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byRepo), groupCostText(r))}</tr>`))],
    ['Most expensive sessions', table(['Session', 'Folder', '#Prompts', '#Calls', '#Files', '#Max context', 'Effort', '#Cost', 'Last call'],
      d.topSessions.map((r) => `<tr><td class="wrap" title="${escapeHtml(r.id)}">${cfg.hidePrompts ? '<span class="muted">(hidden)</span>' : escapeHtml((r.summary || r.id).slice(0, 110))}</td><td>${escapeHtml(path.basename(r.cwd || ''))}</td><td class="n">${int.format(r.prompts)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${int.format(r.files)}</td><td class="n">${tokens(r.maxContext)}</td><td>${escapeHtml(r.effort || '—')}</td><td class="n">${groupCost(r)}</td><td>${escapeHtml(localTime(r.lastAt))}</td></tr>`))],
    ['Most expensive prompts', table(['Prompt', 'Folder', '#Calls', 'Ran for', '#Cost'],
      d.topPrompts.map((r) => `<tr><td class="wrap" title="${escapeHtml(`${r.sid} · turn ${r.turn}`)}">${cfg.hidePrompts ? `<span class="muted">(hidden · turn ${r.turn})</span>` : escapeHtml(r.prompt || `(turn ${r.turn})`)}</td><td>${escapeHtml(path.basename(r.cwd || ''))}</td><td class="n">${int.format(r.calls)}</td><td>${duration(Date.parse(r.lastAt) - Date.parse(r.firstAt))}</td><td class="n">${groupCost(r)}</td></tr>`))],
    ['Hour of day', table(['Hour', '#Calls', '#Cost', ''],
      d.hourly.map((r) => `<tr><td>${String(r.hour).padStart(2, '0')}:00</td><td class="n">${int.format(r.calls)}</td><td class="n">${groupCost(r)}</td>${bar(r.credits, maxOf(d.hourly), `${String(r.hour).padStart(2, '0')}:00 · ${groupCostText(r)}`)}</tr>`))],
    ['Day of week', table(['Day', '#Days', '#Calls', '#Cost', '#Avg per day', ''],
      d.weekday.map((r) => `<tr><td>${WEEKDAYS[r.weekday]}</td><td class="n">${int.format(r.days)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${groupCost(r)}</td><td class="n">${!completeCost(r) ? '—' : $(Number(r.credits) / Math.max(1, Number(r.days)))}</td>${bar(r.credits, maxOf(d.weekday), groupCostText(r))}</tr>`))],
    ['Daily', table(['Day', '#Sessions', '#Calls', '#Input', '#Output', '#Cost', '#vs daily budget', ''],
      d.daily.map((r) => `<tr><td>${escapeHtml(r.day)}</td><td class="n">${int.format(r.sessions)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${tokens(r.outputTokens)}</td><td class="n">${groupCost(r)}</td><td class="n">${budgetLabel(r, cfg.workdays)}</td>${bar(r.credits, maxOf(d.daily), `${r.day} · ${groupCostText(r)}`)}</tr>`))],
    ['Weekly', table(['Week', 'From', '#Calls', '#Cost', ''],
      d.weekly.map((r) => `<tr><td>${escapeHtml(r.week)}</td><td>${escapeHtml(r.fromDay)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${groupCost(r)}</td>${bar(r.credits, maxOf(d.weekly), groupCostText(r))}</tr>`))],
    ['Monthly', table(['Month', '#Active days', '#Sessions', '#Calls', '#Input', '#Cost', '#vs budget', ''],
      d.monthly.map((r) => `<tr><td>${escapeHtml(r.month)}</td><td class="n">${int.format(r.activeDays)}</td><td class="n">${int.format(r.sessions)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${groupCost(r)}</td><td class="n">${budgetLabel(r)}</td>${bar(r.credits, maxOf(d.monthly), `${r.month} · ${groupCostText(r)}`)}</tr>`))],
  ];

  // VS Code Chat records tokens per request but no cost, so it gets its own section without dollars.
  const v = d.vscode;
  const vt = v.totals || {};
  const toolSamples = Number(vt.toolRoundSamples || 0);
  const maxTok = maximumFor('promptTokens');
  const vscodeHtml = !cfg.importHistory && !vt.requests
    ? '<p class="muted">Enable history import to see VS Code Chat usage.</p>'
    : Number(vt.requests || 0) === 0
    ? '<p class="muted">No VS Code Chat requests with token data in this period.</p>'
    : `<div class="tiles">
        ${tile('Requests', int.format(vt.requests), `${int.format(vt.sessions)} chat sessions`)}
        ${tile('Prompt tokens', tokens(vt.promptTokens), `avg ${tokens(vt.avgPrompt)} per request`)}
        ${tile('Output tokens', tokens(vt.outputTokens), '')}
        ${tile('Tool rounds', toolSamples ? int.format(vt.toolRounds) : '—',
          toolSamples ? `${dec1.format(vt.toolRounds / toolSamples)} per measured request (${int.format(toolSamples)} of ${int.format(vt.requests)})` : 'No recorded tool lists')}
        ${premiumTile(vt, 'sum of the model multipliers shown per request')}
        ${tile('Avg response time', duration(vt.avgElapsedMs), `${escapeHtml(localTime(vt.firstAt))} – ${escapeHtml(localTime(vt.lastAt))}`)}
      </div>
      <div class="grid2">
        <section><h2>VS Code Chat by model</h2>${table(['Model', '#Requests', '#Avg multiplier', '#Prompt tokens', '#Output', ''],
          v.byModel.map((r) => `<tr><td>${escapeHtml(r.model)}</td><td class="n">${int.format(r.requests)}</td><td class="n">${averageMultiplier(r)}</td><td class="n">${tokens(r.promptTokens)}</td><td class="n">${tokens(r.outputTokens)}</td>${bar(r.promptTokens, maxTok(v.byModel), `${tokens(r.promptTokens)} prompt tokens`)}</tr>`))}</section>
        <section><h2>VS Code Chat by workspace</h2>${table(['Workspace', '#Sessions', '#Requests', '#Prompt tokens', ''],
          v.byWorkspace.map((r) => `<tr><td>${escapeHtml(path.basename(r.workspace) || r.workspace)}</td><td class="n">${int.format(r.sessions)}</td><td class="n">${int.format(r.requests)}</td><td class="n">${tokens(r.promptTokens)}</td>${bar(r.promptTokens, maxTok(v.byWorkspace), `${tokens(r.promptTokens)} prompt tokens`)}</tr>`))}</section>
        <section><h2>VS Code Chat by day</h2>${table(['Day', '#Requests', '#Prompt tokens', '#Output', ''],
          v.daily.map((r) => `<tr><td>${escapeHtml(r.day)}</td><td class="n">${int.format(r.requests)}</td><td class="n">${tokens(r.promptTokens)}</td><td class="n">${tokens(r.outputTokens)}</td>${bar(r.promptTokens, maxTok(v.daily), `${r.day} · ${tokens(r.promptTokens)}`)}</tr>`))}</section>
      </div>`;

  const chatNote = history && cfg.showVscodeChat
    ? `, and ${int.format(history.vscodeRequests)} VS Code Chat requests from ${int.format(history.vscodeSessions)} sessions`
    : '';
  const historyNote = !cfg.importHistory
    ? 'History import is disabled.'
    : historyFailed
    ? 'History import failed. Older usage may be incomplete. Select Re-import history to retry.'
    : history
    ? `History: ${int.format(history.cliCalls)} older Copilot CLI calls from ${int.format(history.cliSessions)} sessions found only in session-state/events.jsonl${chatNote}. Rebuilt ${escapeHtml(localTime(history.builtAt))}.`
    : 'History of older sessions is being imported…';

  /** @param {import('./settings').SettingDef} def */
  const control = (def) => {
    const value = cfg[def.key === 'dbPath' ? 'dbPathRaw' : def.key];
    const id = `set-${def.key}`;
    const changed = JSON.stringify(value) !== JSON.stringify(def.default);
    let input;
    if (def.type === 'boolean') {
      input = `<input type="checkbox" id="${id}" data-key="${def.key}" data-type="boolean" ${value ? 'checked' : ''}>`;
    } else if (def.type === 'enum') {
      input = `<select id="${id}" data-key="${def.key}" data-type="enum">${(def.options || []).map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}</select>`;
    } else if (def.type === 'number') {
      input = `<input type="number" id="${id}" data-key="${def.key}" data-type="number" required value="${escapeHtml(value)}" ${def.min !== undefined ? `min="${def.min}"` : ''} ${def.max !== undefined ? `max="${def.max}"` : ''} step="${def.step ?? 'any'}">`;
    } else {
      input = `<input type="text" id="${id}" data-key="${def.key}" data-type="string" value="${escapeHtml(value)}" placeholder="default">`;
    }
    return `<div class="set ${def.type === 'boolean' ? 'check' : ''}" title="${escapeHtml(def.description)}">
      <label for="${id}">${escapeHtml(def.label)}${changed ? ' <span class="dot" title="Changed from the default">●</span>' : ''}</label>${input}
      <div class="hint">${escapeHtml(def.description)}</div></div>`;
  };
  const groups = [...new Set(SETTINGS.map((def) => def.group))];
  const nowSec = Date.now() / 1000;
  const pauseHtml = pausedUntil > nowSec
    ? `<div class="pause">Hard stops are paused until ${escapeHtml(new Date(pausedUntil * 1000).toLocaleString())}. <button data-pause="0">Resume now</button></div>`
    : `<div class="pause">Pause hard stops for <button data-pause="60">1 hour</button> <button data-pause="240">4 hours</button> <button data-pause="1440">24 hours</button></div>`;
  const settingsHtml = `<details id="settings"><summary>Settings</summary>
    <div class="setgroups">${groups.map((g) => `<fieldset><legend>${escapeHtml(g)}</legend>
      ${SETTINGS.filter((def) => def.group === g).map(control).join('')}
      ${g.startsWith('Hard stops') ? pauseHtml : ''}</fieldset>`).join('')}</div>
    <div class="toolbar"><button id="openSettings">Open in VS Code Settings</button><button id="resetSettings">Reset all to defaults</button>
      <span class="muted">Changes apply immediately and are saved in your user settings. Hook settings reach Copilot CLI on its next tool call.</span></div>
  </details>`;

  const periodButtons = Object.entries(PERIOD_LABELS)
    .map(([k, label]) => `<button class="${k === d.period ? 'on' : ''}" data-period="${k}">${label}</button>`).join('');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 20px 28px; max-width: 1400px; }
  h1 { font-size: 1.35em; margin: 16px 0 2px; } h2 { font-size: 1.05em; margin: 26px 0 8px; }
  h2.big { font-size: 1.2em; margin-top: 36px; padding-top: 14px; border-top: 1px solid var(--vscode-panel-border); }
  .muted { color: var(--vscode-descriptionForeground); }
  .toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 14px 0 4px; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; padding: 4px 12px; border-radius: 3px; cursor: pointer; font: inherit; }
  button.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; margin-top: 10px; }
  .tile { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px 12px; }
  .tile .l { color: var(--vscode-descriptionForeground); font-size: .9em; }
  .tile .v { font-size: 1.45em; font-weight: 600; font-variant-numeric: tabular-nums; margin: 2px 0; }
  .tile .s { color: var(--vscode-descriptionForeground); font-size: .85em; }
  .tile.bad { border-color: var(--vscode-errorForeground); } .tile.bad .v { color: var(--vscode-errorForeground); }
  .tile.warn { border-color: var(--vscode-editorWarning-foreground); }
  .insights { margin: 12px 0 0; padding: 10px 14px 10px 30px; border-left: 3px solid var(--vscode-editorWarning-foreground); background: var(--vscode-textBlockQuote-background); }
  .insights li { margin: 3px 0; }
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
  .pause { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--vscode-panel-border); }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(520px, 1fr)); gap: 0 28px; }
  table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); white-space: nowrap; }
  td.wrap { white-space: normal; min-width: 260px; }
  th { color: var(--vscode-descriptionForeground); font-weight: 500; } .n { text-align: right; }
  td.bar { width: 22%; min-width: 80px; }
  td.bar span { display: block; height: 8px; border-radius: 0 4px 4px 0; background: var(--vscode-charts-blue, var(--vscode-focusBorder)); }
  tr:hover td { background: var(--vscode-list-hoverBackground); }
</style></head><body>
  <h1>Copilot Spend Guard</h1>
  <div class="muted">${escapeHtml(usd(1, cfg))} per AI credit · ${formatCredits(cfg.monthlyBudget)} credits included per month · daily budget ${formatCredits(status.dayBudget)} credits</div>
  ${settingsHtml}
  <div class="tiles">${budgetTiles}</div>

  <div class="toolbar">${periodButtons}<button id="refresh">Refresh</button>
    <span class="muted">${escapeHtml(PERIOD_LABELS[d.period])}${t.firstAt ? ` · data from ${escapeHtml(localTime(t.firstAt))} to ${escapeHtml(localTime(t.lastAt))}` : ''}</span></div>
  <div class="tiles">${periodTiles}</div>
  ${notes.length ? `<ul class="insights">${notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>` : ''}

  <div class="grid2">
    ${sections.slice(0, 7).map(([h, body]) => `<section><h2>${h}</h2>${body}</section>`).join('')}
  </div>
  ${sections.slice(7, 9).map(([h, body]) => `<section><h2>${h}</h2>${body}</section>`).join('')}
  <div class="grid2">
    ${sections.slice(9).map(([h, body]) => `<section><h2>${h}</h2>${body}</section>`).join('')}
  </div>

  ${cfg.showVscodeChat ? `<h2 class="big">VS Code Copilot Chat <span class="muted">(tokens only: VS Code does not record cost)</span></h2>
  ${vscodeHtml}` : ''}

  <p class="muted">Sources: Copilot CLI session store (${escapeHtml(cfg.dbPath)})${cfg.importHistory ? ', Copilot CLI session-state/*/events.jsonl and VS Code chatSessions' : ''}. ${historyNote}
    Dollar amounts assume ${escapeHtml(usd(1, cfg))} per AI credit and 10⁹ nano-AIU per credit. ${cfg.importHistory ? '<button id="rebuild">Re-import history</button>' : ''}</p>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('button[data-period]').forEach((b) => b.addEventListener('click', () => {
      document.body.style.opacity = '0.6';
      vscode.postMessage({ type: 'period', value: b.dataset.period });
    }));
    document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
    const settings = document.getElementById('settings');
    settings.open = !!(vscode.getState() || {}).settingsOpen;
    settings.addEventListener('toggle', () => vscode.setState({ settingsOpen: settings.open }));
    settings.querySelectorAll('[data-key]').forEach((el) => el.addEventListener('change', () => {
      if (!el.checkValidity()) return;
      const value = el.dataset.type === 'boolean' ? el.checked : el.value;
      vscode.postMessage({ type: 'setting', key: el.dataset.key, value });
    }));
    settings.querySelectorAll('[data-pause]').forEach((b) => b.addEventListener('click', () => vscode.postMessage({ type: 'pauseHardStops', minutes: Number(b.dataset.pause) })));
    document.getElementById('openSettings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
    document.getElementById('resetSettings').addEventListener('click', () => vscode.postMessage({ type: 'resetSettings' }));
    document.getElementById('rebuild')?.addEventListener('click', (event) => {
      event.currentTarget.disabled = true;
      event.currentTarget.textContent = 'Importing…';
      vscode.postMessage({ type: 'rebuild' });
    });
  </script>
</body></html>`;
}

function deactivate() {}

module.exports = { activate, deactivate };
