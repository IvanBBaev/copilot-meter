// @ts-check
'use strict';

const vscode = require('vscode');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { runQuery, getSummary, getDetails, computeStatus, toBudget, billingCycle, insights, PERIOD_LABELS } = require('./usage');
const { buildHistory } = require('./history');
const { SETTINGS, validateSetting, reconcileSettings } = require('./settings');
const lifecycle = require('./hook-lifecycle');
const { acquireLock, releaseLock } = require('./owner-lock');

// A session counts as live while its latest model call is this recent.
const LIVE_WINDOW_MS = 2 * 60 * 1000;

/** @typedef {import('./usage').Period} Period */

/**
 * Every setting from settings.js by key, plus the resolved database path.
 * @typedef {Record<string, any> & { dbPath: string }} Config
 */

/**
 * Reads only the user (global) value of every setting. Workspace values are ignored even where
 * VS Code would apply them, so a repository cannot change budgets, hard stops or the data path.
 * @returns {Config}
 */
function readConfig() {
  const c = vscode.workspace.getConfiguration('copilotMeter');
  /** @type {Record<string, any>} */
  const values = {};
  for (const def of SETTINGS) {
    const info = c.inspect(def.key);
    const raw = info && info.globalValue !== undefined ? info.globalValue : def.default;
    const checked = validateSetting(def.key, raw);
    values[def.key] = checked.ok ? checked.value : def.default;
  }
  reconcileSettings(values);
  const fallback = path.join(process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'session-store.db');
  let db = values.dbPath ? String(values.dbPath) : fallback;
  if (db === '~' || db.startsWith('~/')) db = path.join(os.homedir(), db.slice(1));
  // A relative path would resolve against whatever folder VS Code was started in.
  if (!path.isAbsolute(db)) db = fallback;
  return { ...values, dbPathRaw: values.dbPath, dbPath: path.normalize(db) };
}

const usdFull = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const dec1 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

/**
 * @param {number} credits
 * @param {Config} cfg
 * @param {boolean} [compact] Drop cents once the amount reaches $100.
 */
function usd(credits, cfg, compact = false) {
  const value = Number(credits || 0) * cfg.usdPerCredit;
  return compact && value >= 100 ? usdWhole.format(value) : usdFull.format(value);
}

/** @param {number} n */
function tokens(n) {
  n = Number(n || 0);
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}K`;
  return int.format(n);
}

/** @param {number} ms */
function duration(ms) {
  ms = Number(ms || 0);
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
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {vscode.WebviewPanel | undefined} */
  let panel;
  /** @type {Period} */
  let panelPeriod = cfg.defaultDetailsPeriod;
  let refreshing = false;
  const historyPath = path.join(context.globalStorageUri.fsPath, 'history.db');
  /** @type {import('./history').HistoryStats | null} */
  let historyStats = null;
  /** Message of the last failed rebuild, shown in the details view until a rebuild succeeds. */
  let historyError = '';
  let rebuilding = false;
  /** @type {NodeJS.Timeout | undefined} */
  let historyTimer;
  /** Sessions already warned about, so each warning shows once per session. */
  const warnedMaxEffort = new Set();
  const warnedContext = new Set();
  const storageDir = context.globalStorageUri.fsPath;
  // The pause is shared by every window through a file; globalState holds the value of 0.5.x.
  const PAUSE_KEY = 'hardStopPausedUntil';
  const pauseFile = path.join(storageDir, 'hard-stop-pause');
  const historyLock = path.join(storageDir, 'history.lock');
  const HOOK_OFFER_SNOOZE_KEY = 'hookOfferSnoozedUntil';
  /** Read fresh every time: another window may have paused or resumed. */
  const pausedUntil = () => {
    const shared = lifecycle.readPause(pauseFile);
    return shared !== null ? shared : Number(context.globalState.get(PAUSE_KEY, 0)) || 0;
  };
  const history = () => (cfg.importHistory ? historyPath : '');
  const queryOpts = () => ({ cycleStartDay: cfg.billingCycleStartDay, topN: cfg.topN });
  /** The Copilot CLI home whose hook receives config.env: the folder of the session store. */
  const copilotHome = () => path.dirname(cfg.dbPath);
  /** @type {import('./hook-lifecycle').HookStatus | null} */
  let hook = null;
  /** Other Copilot CLI homes with the hook installed; they receive no settings. */
  /** @type {string[]} */
  let otherHomes = [];
  /** The hook state the install offer was last shown for in this window. */
  let offeredFor = '';

  /** @param {number} until Epoch seconds, 0 to resume. */
  async function setPause(until) {
    try {
      lifecycle.writePause(pauseFile, until);
    } catch (err) {
      console.error('Copilot Spend Guard: could not save the pause', err instanceof Error ? err.message : err);
    }
    await context.globalState.update(PAUSE_KEY, until);
  }

  /**
   * Writes config.env next to the installed hook when its content changes. The pause is re-read
   * just before, so a window never writes back a pause state it has not seen.
   * @param {boolean} [onlyIfMissing] Periodic calls only create a missing file (hook installed
   *   while VS Code runs); a window that has not yet seen a settings change must not undo it.
   */
  function syncHookConfig(onlyIfMissing = false) {
    const home = copilotHome();
    if (onlyIfMissing && fs.existsSync(lifecycle.hookPaths(home).config)) return;
    try {
      lifecycle.writeHookConfigFile(home, lifecycle.hookConfigText(cfg, pausedUntil()));
    } catch (err) {
      console.error('Copilot Spend Guard: could not write the hook config', err instanceof Error ? err.message : err);
    }
  }

  function checkHook() {
    try {
      hook = lifecycle.hookStatus({ root: __dirname, copilotHome: copilotHome() });
      otherHomes = lifecycle.otherInstalls(copilotHome(), [process.env.COPILOT_HOME || '', path.join(os.homedir(), '.copilot')]);
    } catch (err) {
      hook = null;
      otherHomes = [];
      console.error('Copilot Spend Guard: could not check the hook', err instanceof Error ? err.message : err);
    }
  }

  /**
   * What stands between the hard-stop settings and a hook that enforces them, or '' when nothing.
   * @returns {{ level: 'error' | 'warning', text: string, fix: 'install' | 'update' | '' } | null}
   */
  function hookProblem() {
    if (!hook) return { level: 'error', text: 'The Copilot CLI hook could not be checked.', fix: '' };
    if (hook.state === 'missing') {
      const elsewhere = otherHomes.length
        ? ` It is installed in ${otherHomes.join(', ')}, but settings are written to ${copilotHome()} (copilotMeter.dbPath or COPILOT_HOME), so that copy runs on its defaults.`
        : '';
      return { level: 'error', text: `${hook.reason}${elsewhere}`, fix: 'install' };
    }
    if (hook.state === 'outdated') return { level: 'warning', text: hook.reason, fix: 'update' };
    if (hook.state === 'failing') return { level: 'error', text: hook.reason, fix: '' };
    if (otherHomes.length) {
      return { level: 'warning', text: `The hook is also installed in ${otherHomes.join(', ')}, which gets no settings from VS Code (they are written to ${copilotHome()}). Copilot CLI sessions that use that folder run on the hook's defaults.`, fix: '' };
    }
    return null;
  }

  /** @returns {HookView} */
  function hookView() {
    const problem = hookProblem();
    return {
      installed: !!hook && hook.state !== 'missing',
      fix: problem ? problem.fix : '',
      level: problem ? problem.level : 'ok',
      text: problem ? problem.text : hook ? hook.reason : '',
    };
  }

  /** Offers to install or update the hook when hard stops are on and it is missing or outdated. */
  function offerHookInstall() {
    const problem = hookProblem();
    if (!cfg.hardStopEnabled || !hook || !problem || !problem.fix) return;
    const key = `${hook.state}:${hook.installedVersion}:${hook.bundledVersion}:${hook.home}`;
    if (offeredFor === key) return;
    offeredFor = key;
    if (Date.now() < Number(context.globalState.get(HOOK_OFFER_SNOOZE_KEY, 0))) return;
    const action = problem.fix === 'install' ? 'Install hook' : 'Update hook';
    const lead = problem.fix === 'install' ? 'Hard stops are on, but nothing enforces them.' : 'Hard stops are on, but the Copilot CLI hook is outdated.';
    vscode.window.showWarningMessage(`Copilot Spend Guard: ${lead} ${problem.text}`, action, 'Later').then(async (/** @type {string|undefined} */ a) => {
      if (a === action) await installHookCommand();
      else if (a === 'Later') await context.globalState.update(HOOK_OFFER_SNOOZE_KEY, Date.now() + 24 * 3600 * 1000);
    });
  }

  async function installHookCommand() {
    const home = copilotHome();
    const r = lifecycle.installHook({ root: __dirname, copilotHome: home });
    if (!r.ok) {
      vscode.window.showErrorMessage(`Copilot Spend Guard: ${r.message}`);
      return;
    }
    syncHookConfig();
    checkHook();
    await refresh();
    if (panel) await renderSafe(panel);
    // A custom copilotMeter.dbPath puts the hook where only sessions with that COPILOT_HOME find it.
    const elsewhere = path.resolve(home) !== path.resolve(lifecycle.defaultCopilotHome())
      ? ` Copilot CLI uses it only in sessions started with COPILOT_HOME=${home}.`
      : '';
    vscode.window.showInformationMessage(`Copilot Spend Guard: hook installed in ${r.hooksDir}. It takes effect in the next Copilot CLI session; run /env there to confirm.${elsewhere}`);
  }

  async function removeHookCommand() {
    const home = copilotHome();
    const paths = lifecycle.hookPaths(home);
    if (!fs.existsSync(paths.json) && !fs.existsSync(paths.dir)) {
      vscode.window.showInformationMessage(`Copilot Spend Guard: the Copilot CLI hook is not installed in ${paths.hooksDir}.`);
      return;
    }
    const consequence = cfg.hardStopEnabled ? ' Hard stops, budget popups and session summaries in Copilot CLI stop working.' : ' Budget popups and session summaries in Copilot CLI stop.';
    const ok = await vscode.window.showWarningMessage(
      `Remove the Copilot CLI hook from ${paths.hooksDir}? Its state and config.env are removed too.${consequence}`,
      { modal: true }, 'Remove hook');
    if (ok !== 'Remove hook') return;
    try {
      lifecycle.uninstallHook({ copilotHome: home });
    } catch (err) {
      vscode.window.showErrorMessage(`Copilot Spend Guard: could not remove the hook: ${err instanceof Error ? err.message : err}`);
      return;
    }
    checkHook();
    await refresh();
    if (panel) await renderSafe(panel);
    vscode.window.showInformationMessage(`Copilot Spend Guard: removed the hook from ${paths.hooksDir}.`);
  }

  /**
   * True when this window owns the history rebuild. The owner renews the lock (heartbeat) on every
   * call; another window takes it over when the owner's process is gone or has not renewed it for
   * two rebuild intervals.
   */
  function ownsHistory() {
    if (!cfg.importHistory) {
      releaseLock(historyLock);
      return false;
    }
    try {
      return acquireLock(historyLock, { staleMs: 2 * cfg.historyRebuildMinutes * 60 * 1000 });
    } catch {
      return false;
    }
  }

  /** Reads the statistics another window's rebuild stored in history.db. */
  async function loadHistoryStats() {
    if (!cfg.importHistory || !fs.existsSync(historyPath)) return;
    try {
      const rows = await runQuery(historyPath, "SELECT value FROM meta WHERE key = 'stats'");
      if (rows[0] && typeof rows[0].value === 'string') historyStats = JSON.parse(rows[0].value);
    } catch {
      // Being swapped in, or from an older version: keep what we have.
    }
  }

  /**
   * Rebuilds the history database. The periodic call runs only in the window that owns the lock;
   * the others re-read the statistics. `force` is the user's explicit request.
   * @param {boolean} [force]
   */
  async function rebuildHistory(force = false) {
    if (rebuilding || !cfg.importHistory) return;
    if (!force && !ownsHistory()) {
      await loadHistoryStats();
      return;
    }
    rebuilding = true;
    try {
      historyStats = await buildHistory({ dbPath: cfg.dbPath, copilotDir: path.dirname(cfg.dbPath), outPath: historyPath });
      historyError = '';
      await refresh();
      if (panel) await renderSafe(panel);
    } catch (err) {
      historyError = String(err instanceof Error ? err.message : err).split('\n')[0].slice(0, 200);
      if (panel) await renderSafe(panel);
      // Only the first line: sqlite3 errors can quote the statement that failed.
      console.error('Copilot Spend Guard: history rebuild failed:', String(err instanceof Error ? err.message : err).split('\n')[0].slice(0, 200));
    } finally {
      rebuilding = false;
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
      `Budget: ${int.format(status.monthPct)}% of the month used (${usd(summary.monthCredits, cfg)}), ${int.format(status.dayPct)}% of today's share`);

    const costly = [];
    if (last && last.effort === 'max') costly.push('reasoning effort is max, the most expensive setting');
    if (last && cfg.warnContextTokens > 0 && Number(last.contextTokens) >= cfg.warnContextTokens) costly.push(`context is ${tokens(last.contextTokens)} tokens per call`);
    setLamp(lamps.effort, 'spend-guard-warning', costly.length ? LAMP_COLORS.warning : LAMP_COLORS.off,
      costly.length ? `Live session: ${costly.join('; ')}` : 'No expensive settings in the live session');

    const paused = pausedUntil() * 1000 > Date.now();
    const reached = [];
    if (cfg.hardStopEnabled) {
      if (last && cfg.hardStopSessionCredits > 0 && last.credits >= cfg.hardStopSessionCredits) reached.push('session');
      if (cfg.hardStopDailyCredits > 0 && summary.dayCredits >= cfg.hardStopDailyCredits) reached.push('daily');
      if (cfg.hardStopMonthlyCredits > 0 && summary.monthCredits >= cfg.hardStopMonthlyCredits) reached.push('monthly');
      if (last && cfg.hardStopMaxEffort && last.effort === 'max') reached.push('max effort');
    }
    // "Armed" only when a current, healthy hook is installed where config.env is written.
    const problem = cfg.hardStopEnabled ? hookProblem() : null;
    const fixHint = problem && problem.fix ? ` Click to ${problem.fix} the hook.` : '';
    lamps.stop.command = problem && problem.fix ? 'copilotMeter.installHook' : 'copilotMeter.showDetails';
    const stateText = paused ? `Hard stops paused until ${new Date(pausedUntil() * 1000).toLocaleTimeString()}`
      : reached.length ? `Hard stop reached (${reached.join(', ')}): Copilot CLI asks before the next tool call`
        : `Hard stops are armed (Copilot CLI hook version ${hook ? hook.installedVersion : '?'})`;
    setLamp(lamps.stop, 'spend-guard-stop',
      !cfg.hardStopEnabled ? LAMP_COLORS.off
        : problem && problem.level === 'error' ? LAMP_COLORS.error
          : reached.length && !paused ? LAMP_COLORS.error
            : problem || paused ? LAMP_COLORS.warning : undefined,
      !cfg.hardStopEnabled ? 'Hard stops are off'
        : problem && problem.level === 'error' ? `Hard stops are not enforced: ${problem.text}${fixHint}`
          : problem ? `${stateText}. Warning: ${problem.text}${fixHint}`
            : stateText);

    setLamp(lamps.live, 'spend-guard-clock', last ? LAMP_COLORS.live : LAMP_COLORS.off,
      last ? `Live session: ${usd(last.credits, cfg)} · ${int.format(last.calls)} calls` : 'No Copilot CLI session running');
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      checkHook();
      syncHookConfig(true);
      offerHookInstall();
      if (!fs.existsSync(cfg.dbPath)) {
        item.text = '$—';
        item.tooltip = `Copilot CLI session store not found: ${cfg.dbPath}`;
        item.backgroundColor = undefined;
        hideLamps();
        return;
      }
      const summary = await getSummary(cfg.dbPath, history(), queryOpts());
      const status = computeStatus(summary, toBudget(cfg));
      const last = summary.lastSession;
      const live = !!last && Date.now() - new Date(last.lastAt).getTime() < LIVE_WINDOW_MS;

      /** @type {Record<string, number>} */
      const byPeriod = {
        month: summary.monthCredits,
        week: summary.weekCredits,
        day: summary.dayCredits,
        hour: summary.hourCredits,
        session: live && last ? last.credits : 0,
      };
      const second = cfg.statusBarSecondPeriod !== 'none' && cfg.statusBarSecondPeriod !== cfg.statusBarPeriod
        ? `${usd(byPeriod[cfg.statusBarSecondPeriod] ?? 0, cfg, true)} · `
        : '';
      item.text = `${live && cfg.showLiveIndicator && !cfg.statusBarLamps ? '$(pulse) ' : ''}${second}${usd(byPeriod[cfg.statusBarPeriod] ?? summary.monthCredits, cfg, true)}`;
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
      item.text = '$ ⚠';
      item.tooltip = `Copilot Spend Guard: ${err instanceof Error ? err.message : String(err)}`;
      item.backgroundColor = undefined;
      hideLamps();
    } finally {
      refreshing = false;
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
    md.appendMarkdown(`**Copilot Spend Guard** · ${escapeMd(usd(1, cfg))}/credit · ${int.format(cfg.monthlyBudget)} credits/month\n\n`);
    md.appendMarkdown('| | Cost | Credits | |\n|---|---:|---:|---|\n');
    md.appendMarkdown(`| Last hour | ${usd(summary.hourCredits, cfg)} | ${int.format(summary.hourCredits)} | burn rate per hour |\n`);
    md.appendMarkdown(`| Today | ${usd(summary.dayCredits, cfg)} | ${int.format(summary.dayCredits)} | ${int.format(status.dayPct)}% of ${int.format(status.dayBudget)}/day |\n`);
    md.appendMarkdown(`| Last 7 days | ${usd(summary.weekCredits, cfg)} | ${int.format(summary.weekCredits)} | |\n`);
    md.appendMarkdown(`| This month | ${usd(summary.monthCredits, cfg)} | ${int.format(summary.monthCredits)} | ${int.format(status.monthPct)}% of ${int.format(cfg.monthlyBudget)} |\n`);
    if (status.overBudgetCredits > 0) {
      md.appendMarkdown(`| Over budget | ${usd(status.overBudgetCredits, cfg)} | ${int.format(status.overBudgetCredits)} | above your included share |\n`);
    } else {
      md.appendMarkdown(`| Remaining | ${usd(cfg.monthlyBudget - summary.monthCredits, cfg)} | ${int.format(cfg.monthlyBudget - summary.monthCredits)} | this month |\n`);
    }
    md.appendMarkdown(`| Forecast | ${usd(status.forecastCredits, cfg)} | ${int.format(status.forecastCredits)} | at month end |\n`);
    if (last) {
      md.appendMarkdown(`| ${live ? '$(pulse) Live session' : 'Last session'} | ${usd(last.credits, cfg)} | ${int.format(last.credits)} | ${int.format(last.calls)} calls |\n`);
      md.appendMarkdown(`\n${escapeMd(last.model || '?')} · effort **${escapeMd(last.effort || '—')}** · context ${tokens(last.contextTokens)} · ${escapeMd(localTime(last.lastAt))}`);
      if (last.effort === 'max') md.appendMarkdown('\n\n$(warning) Max reasoning effort is the most expensive setting.');
      if (Number(last.contextTokens) >= 400000) md.appendMarkdown('\n\n$(warning) Context above 400K tokens: every call in this session is expensive.');
    }
    md.appendMarkdown('\n\n_Click for all metrics_');
    return md;
  }

  /** @param {import('./usage').LastSession} last */
  function warnAboutSession(last) {
    if (cfg.warnOnMaxEffort && last.effort === 'max' && !warnedMaxEffort.has(last.id)) {
      warnedMaxEffort.add(last.id);
      vscode.window.showWarningMessage('Copilot: the running session uses reasoning effort "max", the most expensive setting. Consider High or Auto.');
    }
    if (cfg.warnContextTokens > 0 && Number(last.contextTokens) >= cfg.warnContextTokens && !warnedContext.has(last.id)) {
      warnedContext.add(last.id);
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
    const monthKey = `month-${cycleStart.getFullYear()}-${cycleStart.getMonth() + 1}-${cycleStart.getDate()}`;
    const dayKey = `day-${now.toDateString()}`;
    const m = highestLevel(status.monthPct, MONTH_LEVELS);
    const d = highestLevel(status.dayPct, DAY_LEVELS);
    const mPrev = context.globalState.get(monthKey, 0);
    const dPrev = context.globalState.get(dayKey, 0);
    const openDetails = (/** @type {string|undefined} */ a) => a && vscode.commands.executeCommand('copilotMeter.showDetails');
    if (m > mPrev) {
      context.globalState.update(monthKey, m);
      context.globalState.update(dayKey, d);
      vscode.window.showWarningMessage(`Copilot: ${m}% of the monthly AI credits used — ${usd(summary.monthCredits, cfg)} this month, ${usd(summary.dayCredits, cfg)} today.`, 'Details').then(openDetails);
    } else if (d > dPrev) {
      context.globalState.update(dayKey, d);
      vscode.window.showWarningMessage(`Copilot: ${d}% of today's budget used — ${usd(summary.dayCredits, cfg)} today.`, 'Details').then(openDetails);
    }
  }

  /** @param {vscode.WebviewPanel} p */
  async function renderPanel(p) {
    if (cfg.importHistory && !historyStats) await loadHistoryStats();
    const [summary, details] = await Promise.all([getSummary(cfg.dbPath, history(), queryOpts()), getDetails(cfg.dbPath, panelPeriod, history(), queryOpts())]);
    p.webview.html = detailsHtml(summary, computeStatus(summary, toBudget(cfg)), details, cfg, cfg.importHistory ? historyStats : null, pausedUntil(), cfg.importHistory ? historyError : '', hookView());
  }

  async function showDetails() {
    if (panel) {
      panel.reveal();
    } else {
      panel = vscode.window.createWebviewPanel('copilotMeter.details', 'Copilot Spend Guard', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: false });
      panel.onDidDispose(() => { panel = undefined; });
      panel.webview.onDidReceiveMessage(async (msg) => {
        if (msg && msg.type === 'period' && Object.prototype.hasOwnProperty.call(PERIOD_LABELS, msg.value)) panelPeriod = msg.value;
        if (msg && msg.type === 'rebuild') {
          await rebuildHistory(true);
          return;
        }
        if (msg && msg.type === 'installHook') {
          await installHookCommand();
          return;
        }
        if (msg && msg.type === 'removeHook') {
          await removeHookCommand();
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
          for (const def of SETTINGS) await c.update(def.key, undefined, vscode.ConfigurationTarget.Global);
          return;
        }
        if (msg && msg.type === 'openSettings') {
          vscode.commands.executeCommand('workbench.action.openSettings', '@ext:ivanbbaev.copilot-meter');
          return;
        }
        if (msg && msg.type === 'pauseHardStops') {
          const minutes = Math.min(1440, Math.max(0, Number(msg.minutes) || 0));
          await setPause(minutes > 0 ? Math.floor(Date.now() / 1000) + minutes * 60 : 0);
          syncHookConfig();
        }
        if (panel) await renderSafe(panel);
        refresh();
      });
    }
    await renderSafe(panel);
  }

  /** @param {vscode.WebviewPanel} p */
  async function renderSafe(p) {
    try {
      await renderPanel(p);
    } catch (err) {
      p.webview.html = `<body><p>${escapeHtml(err instanceof Error ? err.message : err)}</p></body>`;
    }
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      // Heartbeat of the history lock (or a takeover when its owner is gone).
      if (cfg.importHistory) ownsHistory();
      refresh();
    }, cfg.refreshSeconds * 1000);
    if (historyTimer) clearInterval(historyTimer);
    historyTimer = setInterval(() => rebuildHistory(), cfg.historyRebuildMinutes * 60 * 1000);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('copilotMeter.refresh', refresh),
    vscode.commands.registerCommand('copilotMeter.rebuildHistory', () => rebuildHistory(true)),
    vscode.commands.registerCommand('copilotMeter.installHook', installHookCommand),
    vscode.commands.registerCommand('copilotMeter.removeHook', removeHookCommand),
    vscode.commands.registerCommand('copilotMeter.showDetails', showDetails),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('copilotMeter')) return;
      const prevPriority = cfg.statusBarPriority;
      cfg = readConfig();
      // Priority is fixed at creation, so the item must be recreated to move it.
      if (cfg.statusBarPriority !== prevPriority) {
        item.dispose();
        item = createItem();
        for (const it of Object.values(lamps)) it.dispose();
        lamps = createLamps();
      }
      syncHookConfig();
      offeredFor = '';
      schedule();
      refresh();
      if (panel) renderSafe(panel);
    }),
    vscode.window.onDidChangeWindowState((s) => { if (s.focused) refresh(); }),
    { dispose: () => {
      if (timer) clearInterval(timer);
      if (historyTimer) clearInterval(historyTimer);
      item.dispose();
      for (const it of Object.values(lamps)) it.dispose();
      try { releaseLock(historyLock); } catch { /* another window takes over when the lock goes stale */ }
    } }
  );

  schedule();
  refresh();
  // Parsing older sessions takes a second or two; keep it off the startup path.
  // Only the window that wins the history lock rebuilds; the others read history.db.
  setTimeout(() => rebuildHistory(), 5000);
  syncHookConfig();
}

const CONTEXT_BUCKETS = { 1: '< 50K', 2: '50K – 100K', 3: '100K – 200K', 4: '200K – 400K', 5: '> 400K' };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TOKEN_TYPES = { input: 'Input (uncached)', cache_read: 'Cache read', cache_write: 'Cache write', output: 'Output' };

/**
 * The hook's state as the details view shows it.
 * @typedef {Object} HookView
 * @property {boolean} installed
 * @property {'install' | 'update' | ''} fix
 * @property {'ok' | 'warning' | 'error'} level
 * @property {string} text
 */

/**
 * @param {import('./usage').Summary} summary
 * @param {import('./usage').Status} status
 * @param {import('./usage').Details} d
 * @param {Config} cfg
 * @param {import('./history').HistoryStats | null} history
 * @param {number} pausedUntil Epoch seconds until which hard stops are paused.
 * @param {string} [historyError] Why the last history rebuild failed, if it did.
 * @param {HookView} [hookInfo]
 */
function detailsHtml(summary, status, d, cfg, history, pausedUntil, historyError = '', hookInfo = { installed: false, fix: '', level: 'ok', text: '' }) {
  const nonce = Math.random().toString(36).slice(2);
  const t = d.totals;
  const total = Number(t.credits || 0);
  /** @param {number} c */
  const $ = (c) => escapeHtml(usd(c, cfg));
  /** @param {number} c */
  const share = (c) => (total > 0 ? `${((Number(c) / total) * 100).toFixed(1)}%` : '—');

  /**
   * Inline single-hue bar; the hover title carries the exact values.
   * @param {number} value
   * @param {number} max
   * @param {string} title
   */
  const bar = (value, max, title) =>
    `<td class="bar" title="${escapeHtml(title)}"><span style="width:${max > 0 ? Math.max(0.5, (Number(value) / max) * 100).toFixed(1) : 0}%"></span></td>`;

  /**
   * @param {string[]} head Column titles; a leading "#" right-aligns the column.
   * @param {string[]} rows Pre-rendered <tr> rows.
   */
  const table = (head, rows) =>
    rows.length
      ? `<table><tr>${head.map((h) => (h.startsWith('#') ? `<th class="n">${h.slice(1)}</th>` : `<th>${h}</th>`)).join('')}</tr>${rows.join('')}</table>`
      : '<p class="muted">No data for this period.</p>';

  const maxOf = (/** @type {Array<Record<string, any>>} */ rows) => Math.max(0, ...rows.map((r) => Number(r.credits || 0)));

  const prompts = Number(t.prompts || 0);
  const calls = Number(t.calls || 0);
  const cacheHit = Number(t.inputTokens) > 0 ? (Number(t.cacheReadTokens) / Number(t.inputTokens)) * 100 : 0;
  const activeHours = Number(t.totalDurationMs || 0) / 3600000;
  const refsBy = Object.fromEntries(d.refs.map((r) => [r.refType, r.count]));
  const filesBy = Object.fromEntries(d.files.map((r) => [r.tool, r.files]));
  const levelCls = status.level === 'error' ? 'bad' : status.level === 'warning' ? 'warn' : '';

  const tile = (/** @type {string} */ label, /** @type {string} */ value, /** @type {string} */ sub, cls = '') =>
    `<div class="tile ${cls}"><div class="l">${label}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;

  // Always-on budget row, independent of the selected period.
  const budgetTiles = [
    tile('Last hour', $(summary.hourCredits), 'burn rate per hour'),
    tile('Today', $(summary.dayCredits), `${int.format(status.dayPct)}% of the ${int.format(status.dayBudget)}-credit daily budget`, status.dayPct >= 100 ? 'warn' : ''),
    tile('This month', $(summary.monthCredits), `${int.format(summary.monthCredits)} / ${int.format(cfg.monthlyBudget)} credits · ${int.format(status.monthPct)}%`, levelCls),
    status.overBudgetCredits > 0
      ? tile('Over budget', $(status.overBudgetCredits), 'above your included share of the pooled credits', 'bad')
      : tile('Remaining', $(cfg.monthlyBudget - summary.monthCredits), `${int.format(cfg.monthlyBudget - summary.monthCredits)} credits left this month`),
    tile('Forecast', $(status.forecastCredits), 'month end at the current pace', status.forecastCredits > cfg.monthlyBudget ? 'warn' : ''),
  ].join('');

  const periodTiles = [
    tile('Cost', $(total), `${int.format(total)} credits`),
    tile('Model calls', int.format(calls), `${int.format(t.sessions || 0)} sessions`),
    tile('Prompts', int.format(prompts), prompts ? `${dec1.format(calls / prompts)} calls per prompt` : ''),
    tile('Cost per prompt', prompts ? $(total / prompts) : '—', calls ? `${$(total / calls)} per call` : ''),
    tile('Cost per session', t.sessions ? $(total / Number(t.sessions)) : '—', ''),
    tile('Cost per active hour', activeHours > 0 ? $(total / activeHours) : '—', `${dec1.format(activeHours)} h of model time`),
    tile('Cache hit rate', `${dec1.format(cacheHit)}%`, `${tokens(t.cacheReadTokens)} of ${tokens(t.inputTokens)} input tokens`),
    tile('Avg context', tokens(t.avgContext), `p50 ${tokens(d.percentiles.contextP50)} · p95 ${tokens(d.percentiles.contextP95)} · max ${tokens(t.maxContext)}`, Number(t.avgContext) >= 150000 ? 'warn' : ''),
    tile('Tokens in / out', `${tokens(t.inputTokens)} / ${tokens(t.outputTokens)}`, `${tokens(t.reasoningTokens)} reasoning · ${tokens(t.cacheWriteTokens)} cache write`),
    tile('Latency', duration(t.avgDurationMs), `p50 ${duration(d.percentiles.durationP50)} · p95 ${duration(d.percentiles.durationP95)}`),
    tile('Time to first token', duration(t.avgTtftMs), `p95 ${duration(d.percentiles.ttftP95)}`),
    tile('Output speed', `${int.format(t.outputTokensPerSec || 0)} tok/s`, 'output tokens per generating second'),
    tile('Premium requests', int.format(t.premiumRequests || 0), 'legacy-billing equivalent (prompts × multiplier)'),
    tile('Compactions', int.format(t.compactions || 0), `${int.format(t.contentFilterHits || 0)} content-filter hits`),
    tile('Files', int.format(Object.values(filesBy).reduce((a, b) => a + Number(b), 0)), Object.entries(filesBy).map(([k, v]) => `${int.format(v)} ${escapeHtml(k)}`).join(' · ')),
    tile('Commits / PRs / issues', `${int.format(refsBy.commit || 0)} / ${int.format(refsBy.pr || 0)} / ${int.format(refsBy.issue || 0)}`, 'referenced by sessions'),
  ].join('');

  const notes = insights(d);

  const sections = [
    ['Where the cost goes: token type', table(['Token type', '#Tokens', '#Cost', '#Share', ''],
      d.byTokenType.map((r) => `<tr><td>${escapeHtml(TOKEN_TYPES[/** @type {keyof typeof TOKEN_TYPES} */ (r.tokenType)] || r.tokenType)}</td><td class="n">${tokens(r.tokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byTokenType), usd(r.credits, cfg))}</tr>`))],
    ['Who made the calls', table(['Initiator', '#Calls', '#Avg context', '#Cost', '#Share', ''],
      d.byInitiator.map((r) => `<tr><td>${escapeHtml(r.initiator)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${tokens(r.avgContext)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byInitiator), usd(r.credits, cfg))}</tr>`))],
    ['Reasoning effort', table(['Effort', '#Calls', '#Avg context', '#Reasoning tokens', '#Cost', '#Share', ''],
      d.byEffort.map((r) => `<tr><td>${escapeHtml(r.effort)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${tokens(r.avgContext)}</td><td class="n">${tokens(r.reasoningTokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byEffort), usd(r.credits, cfg))}</tr>`))],
    ['Models', table(['Model', '#Calls', '#Multiplier', '#Input', '#Cache read', '#Output', '#Avg latency', '#Cost', '#Share', ''],
      d.byModel.map((r) => `<tr><td>${escapeHtml(r.model)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${r.multiplier == null ? '—' : `×${dec1.format(r.multiplier)}`}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${tokens(r.cacheReadTokens)}</td><td class="n">${tokens(r.outputTokens)}</td><td class="n">${duration(r.avgDurationMs)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byModel), usd(r.credits, cfg))}</tr>`))],
    ['Context size per call', table(['Context', '#Calls', '#Avg cost per call', '#Cost', '#Share', ''],
      d.byContext.map((r) => `<tr><td>${CONTEXT_BUCKETS[/** @type {keyof typeof CONTEXT_BUCKETS} */ (r.bucket)]}</td><td class="n">${int.format(r.calls)}</td><td class="n">${$(r.avgCredits)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byContext), usd(r.credits, cfg))}</tr>`))],
    ['Finish reasons', table(['Reason', '#Calls', '#Cost', '#Share'],
      d.byFinish.map((r) => `<tr><td>${escapeHtml(r.finishReason)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td></tr>`))],
    ['Repositories', table(['Repository / folder', '#Sessions', '#Calls', '#Cost', '#Share', ''],
      d.byRepo.map((r) => `<tr><td>${escapeHtml(r.repo)}</td><td class="n">${int.format(r.sessions)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${$(r.credits)}</td><td class="n">${share(r.credits)}</td>${bar(r.credits, maxOf(d.byRepo), usd(r.credits, cfg))}</tr>`))],
    ['Most expensive sessions', table(['Session', 'Folder', '#Prompts', '#Calls', '#Files', '#Max context', 'Effort', '#Cost', 'Last call'],
      d.topSessions.map((r) => `<tr><td class="wrap" title="${escapeHtml(r.id)}">${cfg.hidePrompts ? '<span class="muted">(hidden)</span>' : escapeHtml((r.summary || r.id).slice(0, 110))}</td><td>${escapeHtml(path.basename(r.cwd || ''))}</td><td class="n">${int.format(r.prompts)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${int.format(r.files)}</td><td class="n">${tokens(r.maxContext)}</td><td>${escapeHtml(r.effort || '—')}</td><td class="n">${$(r.credits)}</td><td>${escapeHtml(localTime(r.lastAt))}</td></tr>`))],
    ['Most expensive prompts', table(['Prompt', 'Folder', '#Calls', 'Ran for', '#Cost'],
      d.topPrompts.map((r) => `<tr><td class="wrap" title="${escapeHtml(`${r.sid} · turn ${r.turn}`)}">${cfg.hidePrompts ? `<span class="muted">(hidden · turn ${r.turn})</span>` : escapeHtml(r.prompt || `(turn ${r.turn})`)}</td><td>${escapeHtml(path.basename(r.cwd || ''))}</td><td class="n">${int.format(r.calls)}</td><td>${duration(new Date(r.lastAt).getTime() - new Date(r.firstAt).getTime())}</td><td class="n">${$(r.credits)}</td></tr>`))],
    ['Hour of day', table(['Hour', '#Calls', '#Cost', ''],
      d.hourly.map((r) => `<tr><td>${String(r.hour).padStart(2, '0')}:00</td><td class="n">${int.format(r.calls)}</td><td class="n">${$(r.credits)}</td>${bar(r.credits, maxOf(d.hourly), `${String(r.hour).padStart(2, '0')}:00 · ${usd(r.credits, cfg)}`)}</tr>`))],
    ['Day of week', table(['Day', '#Days', '#Calls', '#Cost', '#Avg per day', ''],
      d.weekday.map((r) => `<tr><td>${WEEKDAYS[r.weekday]}</td><td class="n">${int.format(r.days)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${$(r.credits)}</td><td class="n">${$(Number(r.credits) / Math.max(1, Number(r.days)))}</td>${bar(r.credits, maxOf(d.weekday), usd(r.credits, cfg))}</tr>`))],
    ['Daily', table(['Day', '#Sessions', '#Calls', '#Input', '#Output', '#Cost', '#vs daily budget', ''],
      d.daily.map((r) => `<tr><td>${escapeHtml(r.day)}</td><td class="n">${int.format(r.sessions)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${tokens(r.outputTokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${int.format((Number(r.credits) / status.dayBudget) * 100)}%</td>${bar(r.credits, maxOf(d.daily), `${r.day} · ${usd(r.credits, cfg)}`)}</tr>`))],
    ['Weekly', table(['Week', 'From', '#Calls', '#Cost', ''],
      d.weekly.map((r) => `<tr><td>${escapeHtml(r.week)}</td><td>${escapeHtml(r.fromDay)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${$(r.credits)}</td>${bar(r.credits, maxOf(d.weekly), usd(r.credits, cfg))}</tr>`))],
    ['Monthly', table(['Month', '#Active days', '#Sessions', '#Calls', '#Input', '#Cost', '#vs budget', ''],
      d.monthly.map((r) => `<tr><td>${escapeHtml(r.month)}</td><td class="n">${int.format(r.activeDays)}</td><td class="n">${int.format(r.sessions)}</td><td class="n">${int.format(r.calls)}</td><td class="n">${tokens(r.inputTokens)}</td><td class="n">${$(r.credits)}</td><td class="n">${int.format((Number(r.credits) / cfg.monthlyBudget) * 100)}%</td>${bar(r.credits, maxOf(d.monthly), `${r.month} · ${usd(r.credits, cfg)}`)}</tr>`))],
  ];

  // VS Code Chat records tokens per request but no cost, so it gets its own section without dollars.
  const v = d.vscode;
  const vt = v.totals || {};
  const maxTok = (/** @type {Array<Record<string, any>>} */ rows) => Math.max(0, ...rows.map((r) => Number(r.promptTokens || 0)));
  const vscodeHtml = Number(vt.requests || 0) === 0
    ? '<p class="muted">No VS Code Chat requests with token data in this period.</p>'
    : `<div class="tiles">
        ${tile('Requests', int.format(vt.requests), `${int.format(vt.sessions)} chat sessions`)}
        ${tile('Prompt tokens', tokens(vt.promptTokens), `avg ${tokens(vt.avgPrompt)} per request`)}
        ${tile('Output tokens', tokens(vt.outputTokens), '')}
        ${tile('Tool rounds', int.format(vt.toolRounds), `${dec1.format(Number(vt.toolRounds) / Math.max(1, Number(vt.requests)))} per request`)}
        ${tile('Premium requests', dec1.format(vt.premiumRequests || 0), 'sum of the model multipliers shown per request')}
        ${tile('Avg response time', duration(vt.avgElapsedMs), `${escapeHtml(localTime(vt.firstAt))} – ${escapeHtml(localTime(vt.lastAt))}`)}
      </div>
      <div class="grid2">
        <section><h2>VS Code Chat by model</h2>${table(['Model', '#Requests', '#Multiplier', '#Prompt tokens', '#Output', ''],
          v.byModel.map((r) => `<tr><td>${escapeHtml(r.model)}</td><td class="n">${int.format(r.requests)}</td><td class="n">${r.multiplier == null ? '—' : `×${dec1.format(r.multiplier)}`}</td><td class="n">${tokens(r.promptTokens)}</td><td class="n">${tokens(r.outputTokens)}</td>${bar(r.promptTokens, maxTok(v.byModel), `${tokens(r.promptTokens)} prompt tokens`)}</tr>`))}</section>
        <section><h2>VS Code Chat by workspace</h2>${table(['Workspace', '#Sessions', '#Requests', '#Prompt tokens', ''],
          v.byWorkspace.map((r) => `<tr><td>${escapeHtml(path.basename(r.workspace) || r.workspace)}</td><td class="n">${int.format(r.sessions)}</td><td class="n">${int.format(r.requests)}</td><td class="n">${tokens(r.promptTokens)}</td>${bar(r.promptTokens, maxTok(v.byWorkspace), `${tokens(r.promptTokens)} prompt tokens`)}</tr>`))}</section>
        <section><h2>VS Code Chat by day</h2>${table(['Day', '#Requests', '#Prompt tokens', '#Output', ''],
          v.daily.map((r) => `<tr><td>${escapeHtml(r.day)}</td><td class="n">${int.format(r.requests)}</td><td class="n">${tokens(r.promptTokens)}</td><td class="n">${tokens(r.outputTokens)}</td>${bar(r.promptTokens, maxTok(v.daily), `${r.day} · ${tokens(r.promptTokens)}`)}</tr>`))}</section>
      </div>`;

  const historyNote = (history
    ? `History: ${int.format(history.cliCalls)} older Copilot CLI calls from ${int.format(history.cliSessions)} sessions found only in session-state/events.jsonl, and ${int.format(history.vscodeRequests)} VS Code Chat requests from ${int.format(history.vscodeSessions)} sessions; rebuilt ${escapeHtml(localTime(history.builtAt))}.${history.skipped ? ` ${int.format(history.skipped)} unreadable records were left out.` : ''}`
    : historyError ? '' : 'History of older sessions is being imported…')
    + (historyError ? ` <strong>The last history import failed:</strong> ${escapeHtml(historyError)}` : '');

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
      input = `<input type="number" id="${id}" data-key="${def.key}" data-type="number" value="${escapeHtml(value)}" ${def.min !== undefined ? `min="${def.min}"` : ''} ${def.max !== undefined ? `max="${def.max}"` : ''} step="any" data-step="${def.step ?? 1}">`;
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
    ? `<div class="pause">Hard stops are paused until ${escapeHtml(new Date(pausedUntil * 1000).toLocaleTimeString())}. <button data-pause="0">Resume now</button></div>`
    : `<div class="pause">Pause hard stops for <button data-pause="60">1 hour</button> <button data-pause="240">4 hours</button> <button data-pause="1440">24 hours</button></div>`;
  const settingsHtml = `<details id="settings"><summary>Settings</summary>
    <div class="setgroups">${groups.map((g) => `<fieldset><legend>${escapeHtml(g)}</legend>
      ${SETTINGS.filter((def) => def.group === g).map(control).join('')}
      ${g.includes('Copilot CLI hook') && hookInfo.level !== 'ok' ? `<div class="hint hookwarn ${hookInfo.level}">These settings need a working Copilot CLI hook. ${escapeHtml(hookInfo.text)}</div>` : ''}
      ${g.startsWith('Hard stops') ? pauseHtml : ''}</fieldset>`).join('')}</div>
    <div class="toolbar"><button id="openSettings">Open in VS Code Settings</button><button id="resetSettings">Reset all to defaults</button>
      <span class="muted">Changes apply immediately and are saved in your user settings. Hook settings reach Copilot CLI on its next tool call.</span></div>
  </details>`;

  const hookButtons = [
    !hookInfo.installed || hookInfo.fix ? `<button data-hook="install">${hookInfo.fix === 'update' ? 'Update hook' : 'Install hook'}</button>` : '',
    hookInfo.installed ? '<button data-hook="remove">Remove hook</button>' : '',
  ].join(' ');
  const hookHtml = `<div class="hookline ${hookInfo.level}">Copilot CLI hook: ${escapeHtml(hookInfo.text)} ${hookButtons}</div>`;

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
  .hookline { margin: 8px 0 0; } .hookline.error, .hookwarn.error { color: var(--vscode-errorForeground); }
  .hookline.warning, .hookwarn.warning { color: var(--vscode-editorWarning-foreground); }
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
  <div class="muted">${escapeHtml(usd(1, cfg))} per AI credit · ${int.format(cfg.monthlyBudget)} credits included per month · daily budget ${int.format(status.dayBudget)} credits</div>
  ${hookHtml}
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

  <p class="muted">Sources: Copilot CLI session store (${escapeHtml(cfg.dbPath)}), Copilot CLI session-state/*/events.jsonl and VS Code chatSessions. ${historyNote}
    Dollar amounts assume ${escapeHtml(usd(1, cfg))} per AI credit and 10⁹ nano-AIU per credit. <button id="rebuild">Re-import history</button></p>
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
    settings.querySelectorAll('[data-pause]').forEach((b) => b.addEventListener('click', () => vscode.postMessage({ type: 'pauseHardStops', minutes: Number(b.dataset.pause) })));
    document.querySelectorAll('[data-hook]').forEach((b) => b.addEventListener('click', () => vscode.postMessage({ type: b.dataset.hook === 'remove' ? 'removeHook' : 'installHook' })));
    document.getElementById('openSettings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
    document.getElementById('resetSettings').addEventListener('click', () => vscode.postMessage({ type: 'resetSettings' }));
    document.getElementById('rebuild').addEventListener('click', () => {
      document.body.style.opacity = '0.6';
      vscode.postMessage({ type: 'rebuild' });
    });
  </script>
</body></html>`;
}

function deactivate() {}

module.exports = { activate, deactivate };
