// @ts-check
'use strict';

/**
 * Activation and wiring: VS Code items, timers, commands, the webview panel and its messages.
 * What the items and the view show is computed in status.js and view.js, which do not need VS Code.
 */

const vscode = require('vscode');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { runQuery, getSummary, getDetails, computeStatus, toBudget, billingCycle, PERIOD_LABELS } = require('./usage');
const { buildHistory } = require('./history');
const db = require('./db');
const paths = require('./paths');
const { SETTINGS, validateSetting, reconcileSettings } = require('./settings');
const lifecycle = require('./hook-lifecycle');
const { acquireLock, releaseLock } = require('./owner-lock');
const { usd, tokens, highestLevel, MONTH_LEVELS, DAY_LEVELS } = require('./format');
const status = require('./status');
const { readOverrides } = require('./hook-state');
const view = require('./view');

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
  // $COPILOT_HOME or ~/.copilot by default; a relative dbPath is ignored (paths.js).
  return { ...values, dbPathRaw: values.dbPath, dbPath: paths.resolveDbPath(values.dbPath) };
}

/** @param {unknown} err */
const errText = (err) => String(err instanceof Error ? err.message : err).split('\n')[0].slice(0, 300);

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  // Everything below reads SQLite through node:sqlite, which older VS Code runtimes lack.
  if (!db.available()) {
    const message = db.unavailableMessage();
    const explain = () => vscode.window.showErrorMessage(message);
    for (const id of ['copilotMeter.refresh', 'copilotMeter.rebuildHistory', 'copilotMeter.showDetails']) {
      context.subscriptions.push(vscode.commands.registerCommand(id, explain));
    }
    explain();
    return;
  }
  const log = vscode.window.createOutputChannel('Copilot Spend Guard', { log: true });
  let cfg = readConfig();
  let item = createItem();
  let lamps = createLamps();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {vscode.WebviewPanel | undefined} */
  let panel;
  /** The panel's document was just (re)assigned; its first 'ready' needs no second render. */
  let panelFresh = false;
  /** @type {Period} */
  let panelPeriod = cfg.defaultDetailsPeriod;
  let refreshing = false;
  /** A refresh was asked for while one was running (for example by a settings change). */
  let refreshAgain = false;
  /** What the item showed after the last successful refresh, kept on screen when a refresh fails. */
  /** @type {(import('./status').ItemModel & { at: number }) | null} */
  let lastGood = null;
  /** The last refresh error written to the log, so a repeating failure is logged once. */
  let lastLoggedError = '';
  const historyPath = path.join(context.globalStorageUri.fsPath, 'history.db');
  // The running product's User directory: right for Insiders, VSCodium, Cursor and --user-data-dir (EXT-9).
  const vscodeUserDir = paths.userDirFromGlobalStorage(context.globalStorageUri.fsPath);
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
  const hookProblem = () => status.hookProblem(hook, otherHomes, copilotHome());

  /** @param {string} what @param {unknown} [err] */
  function logError(what, err) {
    log.error(err === undefined ? what : `${what}: ${errText(err)}`);
  }

  /** @param {number} until Epoch seconds, 0 to resume. */
  async function setPause(until) {
    try {
      lifecycle.writePause(pauseFile, until);
    } catch (err) {
      logError('Could not save the pause', err);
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
      logError('Could not write the hook config', err);
    }
  }

  function checkHook() {
    try {
      hook = lifecycle.hookStatus({ root: __dirname, copilotHome: copilotHome() });
      otherHomes = lifecycle.otherInstalls(copilotHome(), [process.env.COPILOT_HOME || '', path.join(os.homedir(), '.copilot')]);
    } catch (err) {
      hook = null;
      otherHomes = [];
      logError('Could not check the hook', err);
    }
  }

  /**
   * Offers to install or update the hook when hard stops are on and it is missing or outdated, and
   * always when its registration cannot start (Copilot CLI then blocks every tool call).
   */
  function offerHookInstall() {
    const problem = hookProblem();
    if (!hook || !problem || !problem.fix || (!cfg.hardStopEnabled && !hook.blocking)) return;
    const key = `${hook.state}:${hook.installedVersion}:${hook.bundledVersion}:${hook.home}`;
    if (offeredFor === key) return;
    offeredFor = key;
    if (Date.now() < Number(context.globalState.get(HOOK_OFFER_SNOOZE_KEY, 0))) return;
    const action = hook.blocking ? 'Install hook again' : problem.fix === 'install' ? 'Install hook' : 'Update hook';
    const lead = hook.blocking ? 'The Copilot CLI hook cannot start.' : problem.fix === 'install' ? 'Hard stops are on, but nothing enforces them.' : 'Hard stops are on, but the Copilot CLI hook is outdated.';
    const choices = hook.blocking ? [action, 'Remove hook', 'Later'] : [action, 'Later'];
    vscode.window.showWarningMessage(`Copilot Spend Guard: ${lead} ${problem.text}`, ...choices).then(async (/** @type {string|undefined} */ a) => {
      if (a === action) await installHookCommand();
      else if (a === 'Remove hook') await removeHookCommand();
      else if (a === 'Later') await context.globalState.update(HOOK_OFFER_SNOOZE_KEY, Date.now() + 24 * 3600 * 1000);
    });
  }

  async function installHookCommand() {
    const home = copilotHome();
    // The hook runs on this extension host's own runtime: VS Code's Electron with
    // ELECTRON_RUN_AS_NODE=1, which has node:sqlite, so no separate Node.js install is needed. A
    // runtime recorded earlier (copilot-meter install-hook --runtime) that still works is kept.
    const r = lifecycle.installHook({ root: __dirname, copilotHome: home, impl: 'keep', runtime: lifecycle.ownRuntime() });
    if (!r.ok) {
      logError(`Hook install failed: ${r.message}`);
      vscode.window.showErrorMessage(`Copilot Spend Guard: ${r.message}`);
      return;
    }
    syncHookConfig();
    checkHook();
    await refresh();
    await renderSafe();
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
      logError('Could not remove the hook', err);
      vscode.window.showErrorMessage(`Copilot Spend Guard: could not remove the hook: ${errText(err)}`);
      return;
    }
    checkHook();
    await refresh();
    await renderSafe();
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

  /**
   * With importHistory off, nothing imported is shown and history.db is deleted. Called on every
   * tick too: a rebuild that was running in some window when the setting changed swaps its file in
   * afterwards.
   */
  function dropHistory() {
    historyStats = null;
    historyError = '';
    try {
      releaseLock(historyLock);
    } catch {
      // Not ours.
    }
    for (const f of [historyPath, `${historyPath}-wal`, `${historyPath}-shm`, `${historyPath}-journal`]) {
      try {
        if (fs.existsSync(f)) {
          fs.rmSync(f, { force: true });
          if (f === historyPath) log.info(`Import of older sessions is off: deleted ${historyPath}`);
        }
      } catch (err) {
        logError(`Could not delete ${f}`, err);
      }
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
      historyStats = await buildHistory({ dbPath: cfg.dbPath, copilotDir: path.dirname(cfg.dbPath), outPath: historyPath, vscodeUserDir });
      historyError = '';
      log.info(`History rebuilt: ${historyStats.cliCalls} older Copilot CLI calls, ${historyStats.vscodeRequests} VS Code Chat requests, ${historyStats.skipped} skipped`);
    } catch (err) {
      // Only the first line: SQLite errors can quote the statement that failed.
      historyError = errText(err).slice(0, 200);
      logError('History rebuild failed', err);
    } finally {
      rebuilding = false;
    }
    // Turned off while the rebuild ran: do not keep (or show) what it produced.
    if (!cfg.importHistory) dropHistory();
    await refresh();
    await renderSafe();
  }

  function createItem() {
    const it = vscode.window.createStatusBarItem('copilotMeter.cost', vscode.StatusBarAlignment.Right, cfg.statusBarPriority);
    it.name = 'Copilot Spend Guard';
    it.command = 'copilotMeter.showDetails';
    it.text = '$(sync~spin)';
    it.accessibilityInformation = { label: 'Copilot Spend Guard: loading usage' };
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
   * @param {import('./status').LampModel} m
   */
  function setLamp(it, m) {
    it.text = `$(${m.icon})`;
    it.color = m.color ? LAMP_COLORS[m.color] : undefined;
    it.tooltip = m.tooltip;
    it.accessibilityInformation = { label: m.label };
    it.command = m.command;
    it.show();
  }

  function hideLamps() {
    for (const it of Object.values(lamps)) it.hide();
  }

  /** @param {import('./status').ItemModel} m */
  function setItem(m) {
    item.text = m.text;
    const md = new vscode.MarkdownString(m.tooltip, true);
    // Only the log command may run from the tooltip; everything from the databases is escaped.
    md.isTrusted = { enabledCommands: ['copilotMeter.showLog'] };
    item.tooltip = md;
    item.accessibilityInformation = { label: m.label };
    item.backgroundColor = m.background ? new vscode.ThemeColor(m.background) : undefined;
  }

  /**
   * @param {import('./usage').Summary} summary
   * @param {import('./usage').Status} st
   * @param {boolean} live
   */
  function updateLamps(summary, st, live) {
    if (!cfg.statusBarLamps) return hideLamps();
    const sid = summary.lastSession ? summary.lastSession.id : '';
    const overrides = cfg.hardStopEnabled
      ? readOverrides(lifecycle.hookPaths(copilotHome()).state, sid, { cycleStartDay: cfg.billingCycleStartDay })
      : undefined;
    const m = status.lampStates({ summary, status: st, cfg, live, pausedUntil: pausedUntil(), hook, problem: hookProblem(), overrides });
    setLamp(lamps.budget, m.budget);
    setLamp(lamps.effort, m.effort);
    setLamp(lamps.stop, m.stop);
    setLamp(lamps.live, m.live);
  }

  async function refresh() {
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    try {
      do {
        refreshAgain = false;
        await refreshOnce();
      } while (refreshAgain);
    } finally {
      refreshing = false;
    }
  }

  async function refreshOnce() {
    checkHook();
    syncHookConfig(true);
    offerHookInstall();
    if (!fs.existsSync(cfg.dbPath)) {
      lastGood = null;
      setItem(status.noStoreItem(cfg.dbPath));
      hideLamps();
      return;
    }
    try {
      const summary = await getSummary(cfg.dbPath, history(), queryOpts());
      const st = computeStatus(summary, toBudget(cfg));
      const live = status.isLive(summary);
      /** @type {import('./status').ItemModel} */
      const m = {
        text: status.statusText(summary, cfg, live),
        tooltip: status.tooltipMarkdown(summary, st, cfg, live),
        label: status.statusLabel(summary, st, cfg, live),
        background: status.statusBackground(st),
      };
      setItem(m);
      lastGood = { ...m, at: Date.now() };
      if (lastLoggedError) log.info('Reading the usage data works again.');
      lastLoggedError = '';
      updateLamps(summary, st, live);

      if (cfg.notifyThresholds) notifyThresholds(summary, st);
      const last = summary.lastSession;
      if (live && last) warnAboutSession(last);
    } catch (err) {
      const message = status.explainError(err);
      if (errText(err) !== lastLoggedError) {
        lastLoggedError = errText(err);
        logError(`Could not read the usage data from ${cfg.dbPath}`, err);
      }
      // The last good amount and lamps stay; the item is marked and the tooltip says why.
      setItem(status.failedItem(lastGood, message));
    }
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
   * @param {import('./usage').Status} st
   */
  function notifyThresholds(summary, st) {
    const now = new Date();
    const cycleStart = billingCycle(cfg.billingCycleStartDay, now).start;
    const monthKey = `month-${cycleStart.getFullYear()}-${cycleStart.getMonth() + 1}-${cycleStart.getDate()}`;
    const dayKey = `day-${now.toDateString()}`;
    const m = highestLevel(st.monthPct, MONTH_LEVELS);
    const d = highestLevel(st.dayPct, DAY_LEVELS);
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

  /** @returns {import('./view').ViewModel} What the view shows without querying the databases. */
  function baseModel() {
    return { cfg, hook: status.hookView(hook, hookProblem()), pausedUntil: pausedUntil(), history: cfg.importHistory ? historyStats : null, historyError: cfg.importHistory ? historyError : '' };
  }

  /** @returns {Promise<import('./view').ViewModel>} */
  async function viewModel() {
    if (!fs.existsSync(cfg.dbPath)) return { ...baseModel(), noStore: true };
    if (cfg.importHistory && !historyStats) await loadHistoryStats();
    const [summary, details] = await Promise.all([getSummary(cfg.dbPath, history(), queryOpts()), getDetails(cfg.dbPath, panelPeriod, history(), queryOpts())]);
    return { ...baseModel(), summary, status: computeStatus(summary, toBudget(cfg)), details };
  }

  /**
   * Renders the panel: the whole document the first time (and after VS Code discarded a hidden
   * one), afterwards only the changing parts by message, so scroll, focus and typing survive.
   * @param {boolean} [full]
   */
  async function renderSafe(full = false) {
    const p = panel;
    if (!p || !p.visible) return;
    try {
      const m = await viewModel();
      if (panel !== p) return;
      if (full) {
        panelFresh = true;
        p.webview.html = view.detailsHtml(m);
      } else {
        await p.webview.postMessage({ type: 'update', ...view.detailsParts(m) });
      }
    } catch (err) {
      logError('Could not render the details view', err);
      if (panel !== p) return;
      const error = status.explainError(err);
      try {
        if (full) {
          panelFresh = true;
          p.webview.html = view.detailsHtml({ ...baseModel(), error });
        } else {
          await p.webview.postMessage({ type: 'error', data: view.errorData(error) });
        }
      } catch {
        // Disposed meanwhile.
      }
    }
  }

  /** @param {any} msg */
  async function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'ready':
        // A fresh document already shows current data; a restored one (after being hidden) does not.
        if (panelFresh) panelFresh = false;
        else await renderSafe();
        return;
      case 'period':
        if (Object.prototype.hasOwnProperty.call(PERIOD_LABELS, msg.value)) panelPeriod = msg.value;
        await renderSafe();
        return;
      case 'rebuild':
        await rebuildHistory(true);
        await renderSafe();
        return;
      case 'installHook':
        await installHookCommand();
        return;
      case 'removeHook':
        await removeHookCommand();
        return;
      case 'showLog':
        log.show(true);
        return;
      case 'setting': {
        const checked = validateSetting(String(msg.key), msg.value);
        // The configuration listener re-reads the settings and updates the view.
        if (checked.ok) await vscode.workspace.getConfiguration('copilotMeter').update(String(msg.key), checked.value, vscode.ConfigurationTarget.Global);
        else await renderSafe();
        return;
      }
      case 'resetSettings': {
        const ok = await vscode.window.showWarningMessage(
          'Reset every Copilot Spend Guard setting to its default? This includes budgets, hard-stop limits and the session store path.',
          { modal: true }, 'Reset all');
        if (ok !== 'Reset all') return;
        const c = vscode.workspace.getConfiguration('copilotMeter');
        for (const def of SETTINGS) await c.update(def.key, undefined, vscode.ConfigurationTarget.Global);
        return;
      }
      case 'openSettings':
        vscode.commands.executeCommand('workbench.action.openSettings', '@ext:ivanbbaev.copilot-meter');
        return;
      case 'pauseHardStops': {
        const minutes = Math.min(1440, Math.max(0, Number(msg.minutes) || 0));
        await setPause(minutes > 0 ? Math.floor(Date.now() / 1000) + minutes * 60 : 0);
        syncHookConfig();
        await renderSafe();
        refresh();
        return;
      }
      case 'refresh':
        await renderSafe();
        refresh();
        return;
      default:
    }
  }

  async function showDetails() {
    if (panel) {
      panel.reveal();
      return;
    }
    // Every opening starts on the configured period.
    panelPeriod = cfg.defaultDetailsPeriod;
    const p = vscode.window.createWebviewPanel('copilotMeter.details', 'Copilot Spend Guard', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: false,
      localResourceRoots: [],
    });
    panel = p;
    p.onDidDispose(() => {
      if (panel === p) panel = undefined;
    });
    p.webview.onDidReceiveMessage((msg) => (panel === p ? onMessage(msg).catch((err) => logError('Details view action failed', err)) : undefined));
    await renderSafe(true);
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      // Heartbeat of the history lock (or a takeover when its owner is gone).
      if (cfg.importHistory) ownsHistory();
      else dropHistory();
      refresh();
    }, cfg.refreshSeconds * 1000);
    if (historyTimer) clearInterval(historyTimer);
    historyTimer = setInterval(() => rebuildHistory(), cfg.historyRebuildMinutes * 60 * 1000);
  }

  context.subscriptions.push(
    log,
    vscode.commands.registerCommand('copilotMeter.refresh', refresh),
    vscode.commands.registerCommand('copilotMeter.rebuildHistory', () => rebuildHistory(true)),
    vscode.commands.registerCommand('copilotMeter.installHook', installHookCommand),
    vscode.commands.registerCommand('copilotMeter.removeHook', removeHookCommand),
    vscode.commands.registerCommand('copilotMeter.showDetails', showDetails),
    vscode.commands.registerCommand('copilotMeter.showLog', () => log.show(true)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('copilotMeter')) return;
      const prev = cfg;
      cfg = readConfig();
      // Priority is fixed at creation, so the item must be recreated to move it.
      if (cfg.statusBarPriority !== prev.statusBarPriority) {
        item.dispose();
        item = createItem();
        for (const it of Object.values(lamps)) it.dispose();
        lamps = createLamps();
        if (lastGood) setItem(lastGood);
      }
      if (cfg.defaultDetailsPeriod !== prev.defaultDetailsPeriod) panelPeriod = cfg.defaultDetailsPeriod;
      const storeChanged = cfg.dbPath !== prev.dbPath;
      // Values from another store, or from before the budget changed, must not come back on a failure.
      lastGood = null;
      if (storeChanged) {
        log.info(`Session store is now ${cfg.dbPath}`);
        historyStats = null;
        historyError = '';
        warnedMaxEffort.clear();
        warnedContext.clear();
      }
      syncHookConfig();
      offeredFor = '';
      schedule();
      if (!cfg.importHistory) {
        if (prev.importHistory) dropHistory();
        refresh();
      } else if (!prev.importHistory || storeChanged) {
        // Import right away instead of at the next rebuild tick; rebuildHistory refreshes after.
        refresh();
        rebuildHistory();
      } else {
        refresh();
      }
      renderSafe();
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
  if (!cfg.importHistory) dropHistory();
}

/** Ends the SQLite worker thread (db.js). */
function deactivate() {
  return db.shutdown();
}

module.exports = { activate, deactivate, readConfig };
