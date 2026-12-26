// SPDX-License-Identifier: GPL-3.0-only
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
const { getSummary, getDetails, computeStatus, toBudget, billingCycle, PERIOD_LABELS } = require('./usage');
const { getComparison } = require('./compare');
const { buildHistory } = require('./history');
const db = require('./db');
const paths = require('./paths');
const { ALL_SETTINGS, LEGACY_SETTINGS, validateSetting, reconcileSettings } = require('./settings');
const { deriveConfig, migrationUpdates, copiedKeys } = require('./settings-migration');
const onboarding = require('./onboarding');
const quickpick = require('./quickpick');
const lifecycle = require('./hook-lifecycle');
const { acquireLock, releaseLock } = require('./owner-lock');
const { usd, num } = require('./format');
const status = require('./status');
const { readOverrides } = require('./hook-state');
const view = require('./view');
const alerts = require('./alerts');
const exporter = require('./export');
const { readHookConfig } = require('./cli-report');
const hookAsk = require('./hook-ask');
const { withChat, chatSpend, updateChatLines, dateNumber } = require('./chat-budget');
const { readChatNow } = require('./chat-live');
const { createSessionCommand } = require('./session-view');

/** @typedef {import('./usage').Period} Period */

/**
 * Every setting from settings.js by key, plus the resolved database path.
 * @typedef {Record<string, any> & { dbPath: string }} Config
 */

/**
 * Reads only the user (global) value of every setting. Workspace values are ignored even where
 * VS Code would apply them, so a repository cannot change budgets, hard stops or the data path.
 * @param {readonly string[]} [copied] 0.5.x keys already copied to their replacement; they are ignored.
 * @returns {Config}
 */
function readConfig(copied = []) {
  const c = vscode.workspace.getConfiguration('copilotMeter');
  /** @type {Record<string, any>} */
  const values = {};
  /** @type {Set<string>} */
  const userSet = new Set();
  for (const def of ALL_SETTINGS) {
    const info = c.inspect(def.key);
    const raw = info && info.globalValue !== undefined ? info.globalValue : def.default;
    const checked = validateSetting(def.key, raw);
    values[def.key] = checked.ok ? checked.value : def.default;
    if (checked.ok && info && info.globalValue !== undefined) userSet.add(def.key);
  }
  reconcileSettings(values);
  // Budget and hard-stop limits are stored in dollars; the credit values used downstream are derived.
  const legacy = legacyValues(c);
  for (const def of LEGACY_SETTINGS) {
    // Only a removed replacement means "back to the default"; an invalid one must not lift a limit.
    if (copied.includes(def.key) && c.inspect(def.replacedBy)?.globalValue === undefined) delete legacy[def.key];
  }
  deriveConfig(values, userSet, legacy);
  // $COPILOT_HOME or ~/.copilot by default; a relative dbPath is ignored (paths.js).
  return { ...values, dbPathRaw: values.dbPath, dbPath: paths.resolveDbPath(values.dbPath) };
}

/**
 * User values of the 0.5.x settings that were replaced or dropped.
 * @param {vscode.WorkspaceConfiguration} c
 * @returns {Record<string, unknown>}
 */
function legacyValues(c) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const def of LEGACY_SETTINGS) {
    const info = c.inspect(def.key);
    if (info && info.globalValue !== undefined) out[def.key] = info.globalValue;
  }
  return out;
}

/**
 * The chat spend a window wrote to config.env earlier; zeros when there is none.
 * @param {string} file
 */
function chatInFile(file) {
  const v = readHookConfig(file).values;
  return { month: v.TOKEN_ALERT_CHAT_MONTH || 0, day: v.TOKEN_ALERT_CHAT_DAY || 0, date: v.TOKEN_ALERT_CHAT_DATE || 0 };
}

/**
 * True when config.env is missing, allows more than the hard-stop settings, or was written by a
 * window that still runs 0.5.x: that one leaves out TOKEN_ALERT_SYSTEM_ALERTS, and the hook then
 * takes system notifications and dialogs as on (HS-5).
 * @param {string} file
 * @param {Record<string, any>} cfg
 * @param {number} pausedUntil The pause set in VS Code, epoch seconds.
 */
function hookConfigNeedsRepair(file, cfg, pausedUntil) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT';
  }
  if (!/^TOKEN_ALERT_SYSTEM_ALERTS=/m.test(text)) return true;
  if (!cfg.hardStopEnabled) return false;
  const isOn = (/** @type {string} */ name) => new RegExp(`^TOKEN_ALERT_${name}=1$`, 'm').test(text);
  if (!isOn('HARD_STOP') || (!cfg.hardStopAskToContinue && isOn('HARD_STOP_ASK'))
    || (cfg.hardStopFailClosed && !isOn('HARD_STOP_FAIL_CLOSED')) || (cfg.hardStopMaxEffort && !isOn('HARD_STOP_MAX_EFFORT'))) return true;
  const pause = /^TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=([0-9]+)$/m.exec(text);
  if (pause && Number(pause[1]) > Math.max(pausedUntil, Date.now() / 1000)) return true;
  return [['PROMPT', cfg.hardStopPromptCredits], ['SESSION', cfg.hardStopSessionCredits], ['DAY', cfg.hardStopDailyCredits], ['MONTH', cfg.hardStopMonthlyCredits]].some(([name, limit]) => {
    const m = new RegExp(`^TOKEN_ALERT_HARD_STOP_${name}=([0-9.]+)$`, 'm').exec(text);
    const inFile = m ? Number(m[1]) : 0;
    return limit > 0 && (!(inFile > 0) || inFile > limit + 1e-6);
  });
}

/** Fixed position: just left of the Language Mode / Copilot icon group. */
const STATUS_BAR_PRIORITY = 100.11;

/** @param {unknown} err */
const errText = (err) => String(err instanceof Error ? err.message : err).split('\n')[0].slice(0, 300);

/** Copilot CLI usage when it has no session store: Local chats can still have a cost. */
const NO_CLI_USAGE = Object.freeze({ monthCredits: 0, weekCredits: 0, dayCredits: 0, hourCredits: 0, monthCalls: 0, dayCalls: 0, lastSession: null });
/** Reads in a row with an unreadable chat file before it is reported; one can be a write in progress. */
const UNREAD_READS = 3;

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  // Everything below reads SQLite through node:sqlite, which older VS Code runtimes lack.
  if (!db.available()) {
    const message = db.unavailableMessage();
    const explain = () => vscode.window.showErrorMessage(message);
    for (const id of ['copilotMeter.refresh', 'copilotMeter.rebuildHistory', 'copilotMeter.showDetails', 'copilotMeter.showSession', 'copilotMeter.quickActions', 'copilotMeter.setup', 'copilotMeter.setBudget', 'copilotMeter.pauseHardStops', 'copilotMeter.resumeHardStops', 'copilotMeter.export']) {
      context.subscriptions.push(vscode.commands.registerCommand(id, explain));
    }
    explain();
    return;
  }
  const log = vscode.window.createOutputChannel('Copilot Meter', { log: true });
  const COPIED_KEY = 'copiedSettings';
  /** @returns {string[]} */
  const copied = () => {
    const v = /** @type {unknown} */ (context.globalState.get(COPIED_KEY));
    return Array.isArray(v) ? v.map(String) : [];
  };
  let cfg = readConfig(copied());
  const item = createItem();
  const lamps = createLamps();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {vscode.WebviewPanel | undefined} */
  let panel;
  /** Set by dispose(): work that was still running then must not touch anything any more. */
  let disposed = false;
  /** The panel has a document that can be updated by message. */
  let panelLoaded = false;
  /** Every request to render counts up; only the latest one is shown. */
  let renders = 0;
  /** @type {Promise<void> | null} */
  let rendering = null;
  /** While several settings are written: their change events are answered once, at the end. */
  let writingSettings = false;
  /** The panel's document was just (re)assigned; its first 'ready' needs no second render. */
  let panelFresh = false;
  /** @type {Period} */
  let panelPeriod = cfg.defaultDetailsPeriod;
  /** @type {Promise<void> | null} */
  let refreshing = null;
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
  const storageDir = context.globalStorageUri.fsPath;
  /** Markers shared by every window, so each alert shows once, in one window (alerts.js). */
  const alertDir = path.join(storageDir, 'alerts');
  const alertGrace = new alerts.Grace();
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
  /** Cost of sessions kept only as events.jsonl, as of a local date; the hook cannot read it. */
  let imported = { importedMonthCredits: 0, importedDayCredits: 0, date: 0 };
  /** What VS Code Chat cost, for the hook; known after the first refresh. */
  let chat = { month: 0, day: 0, date: 0 };
  /** The latest successful read of the chat files; null before it and with importHistory off. */
  /** @type {import('./chat-live').ChatNow | null} */
  let chatNow = null;
  let lastChatError = '';
  /** Chat reads in a row that left out a file or folder. */
  let unreadReads = 0;
  /** What the lamps showed after the last successful refresh. */
  /** @type {{ summary: import('./usage').Summary, st: import('./usage').Status, live: boolean } | null} */
  let lastUsage = null;
  /** @type {Promise<void> | null} */
  let firstChatRead = null;
  /** Requests with a cost, kept so that deleting a chat does not lower the budget figures. */
  const chatLedger = path.join(storageDir, 'chat-spend.json');
  const askWatcher = new hookAsk.AskWatcher();
  let lastAskError = '';
  const hookProblem = () => {
    const problem = status.hookProblem(hook, otherHomes, copilotHome());
    if (!problem && hook && hook.working && vscode.workspace.isTrusted === false) {
      return { level: /** @type {const} */ ('warning'), text: 'This workspace is not trusted, so Local agent sessions do not run the hook here; Copilot CLI does.', fix: /** @type {const} */ ('') };
    }
    if (!problem && hook && hook.working && vscode.workspace.getConfiguration('chat').get('useHooks') === false) {
      return { level: /** @type {const} */ ('warning'), text: 'The VS Code setting chat.useHooks is off, so agent sessions in VS Code do not run the hook; Copilot CLI in a terminal does.', fix: /** @type {const} */ ('') };
    }
    // Installing from Windows into a WSL home is refused: explain, but offer no button for it.
    return problem && lifecycle.isWslHome(copilotHome()) ? { ...problem, fix: /** @type {const} */ ('') } : problem;
  };

  /** @param {string} what @param {unknown} [err] */
  function logError(what, err) {
    if (disposed) return;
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
   * @param {boolean} [periodic] Periodic calls only create a missing file (hook installed while
   *   VS Code runs) or tighten limits that are looser than the settings, which a window running
   *   0.5.x can leave behind. Only tightening keeps two editors with different settings from
   *   overwriting each other on every refresh.
   */
  function syncHookConfig(periodic = false) {
    const home = copilotHome();
    try {
      // Re-read: this window may not have seen the latest settings change yet.
      const current = periodic ? readConfig(copied()) : cfg;
      if (periodic && !hookConfigNeedsRepair(lifecycle.hookPaths(home).config, current, pausedUntil())) return;
      // Before the first refresh the chat values are not known: keep the ones in the file.
      // With the import off they do not count, whatever an earlier start of VS Code left there.
      const known = !current.importHistory ? { month: 0, day: 0, date: dateNumber(new Date()) } : chat.date ? chat : chatInFile(lifecycle.hookPaths(home).config);
      const text = lifecycle.hookConfigText(current, pausedUntil(), known);
      const wrote = lifecycle.writeHookConfigFile(home, text);
      if (periodic && wrote === 'written') log.warn('config.env was missing or allowed more than the settings, for example after an edit by another program. It now matches the settings again.');
    } catch (err) {
      logError('Could not write the hook config', err);
    }
  }

  /**
   * Remembers the cost of sessions that the hook cannot see (only in events.jsonl) and passes it on.
   * @param {import('./usage').Summary} cliSummary
   * @param {Date} asOf Read before the query: across midnight the amounts are then ignored, not misdated.
   */
  function noteImported(cliSummary, asOf) {
    if (dateNumber(asOf) !== dateNumber(new Date())) return;
    imported = { importedMonthCredits: num(cliSummary.importedMonthCredits), importedDayCredits: num(cliSummary.importedDayCredits), date: dateNumber(asOf) };
    if (chatNow && dateNumber(new Date(chatNow.at)) === imported.date) syncChatSpend(chatNow);
  }

  /**
   * Tells the hook what VS Code Chat cost, which it cannot read itself. Only these values are
   * changed in an existing config.env, and only when they grew or the day changed. The date is of
   * the clock reading the amounts are based on, so midnight cannot come between them (HS-8).
   * @param {import('./chat-live').ChatNow} read
   */
  function syncChatSpend(read) {
    const now = new Date(read.at);
    chat = chatSpend(/** @type {any} */ ({ ...read, ...(imported.date === dateNumber(now) ? imported : {}) }), now);
    const home = copilotHome();
    try {
      const file = lifecycle.hookPaths(home).config;
      const text = fs.existsSync(file) ? updateChatLines(fs.readFileSync(file, 'utf8'), chat) : null;
      if (text !== null) lifecycle.writeHookConfigFile(home, text);
    } catch (err) {
      logError('Could not write the chat cost for the hook', err);
    }
  }

  /**
   * Reads the cost of VS Code Chat and passes it to the hook. Independent of the Copilot CLI store,
   * which may be missing or unreadable while chat still spends (HS-2).
   */
  async function readChat() {
    if (!cfg.importHistory) return;
    const { dbPath, billingCycleStartDay } = cfg;
    try {
      const read = await readChatNow({ vscodeUserDir, ledgerPath: chatLedger, dbPath, historyPath, cycleStartDay: billingCycleStartDay });
      // The settings changed meanwhile: these figures are for the old ones.
      if (disposed || !cfg.importHistory || cfg.dbPath !== dbPath || cfg.billingCycleStartDay !== billingCycleStartDay) return;
      chatNow = read;
      lastChatError = '';
      unreadReads = read.unread ? unreadReads + 1 : 0;
      syncChatSpend(read);
    } catch (err) {
      if (errText(err) !== lastChatError) logError('Could not read the cost of VS Code Chat', err);
      lastChatError = errText(err);
    }
  }

  /**
   * The summary with chat in every period: from the chat files, or from the history database until
   * they have been read once.
   * @param {import('./usage').Summary} cliSummary
   */
  function withChatNow(cliSummary) {
    if (!cfg.importHistory) return withChat({ ...cliSummary, chatMonthCredits: 0, chatWeekCredits: 0, chatDayCredits: 0, chatHourCredits: 0 });
    if (!chatNow) return withChat(cliSummary);
    const { at, chatMonthCredits, chatWeekCredits, chatDayCredits, chatHourCredits } = chatNow;
    // Reads can fail for hours: figures of an earlier day or billing month are not today's.
    const now = new Date();
    const today = dateNumber(new Date(at)) === dateNumber(now);
    const thisMonth = at >= billingCycle(cfg.billingCycleStartDay, now).start.getTime();
    return withChat({ ...cliSummary, chatMonthCredits: thisMonth ? chatMonthCredits : 0, chatWeekCredits, chatDayCredits: today ? chatDayCredits : 0, chatHourCredits: today ? chatHourCredits : 0 });
  }

  /**
   * Why the hard stops may not hold, for the lamp: a problem of the hook, usage that cannot be
   * read, or Local chats that are not counted.
   * @param {string} [unreadable] Why the usage could not be read just now.
   * @returns {import('./status').HookProblem | null}
   */
  function limitProblem(unreadable = '') {
    const problem = hookProblem();
    const warn = (/** @type {string} */ text) => ({ level: /** @type {const} */ ('warning'), text, fix: /** @type {const} */ ('') });
    // Failed checks of a hook that blocks in that case: Copilot is stopped, not unlimited.
    if (problem && hook && hook.state === 'failing' && !hook.blocking && hook.lastError > hook.lastOk && cfg.hardStopFailClosed) return warn(`Copilot may be blocked until the usage can be read again. ${problem.text}`);
    if (problem && problem.level === 'error') return problem;
    if (unreadable) return warn(`The usage cannot be read, so Copilot ${cfg.hardStopFailClosed ? 'may be blocked until it can be read again' : 'may not be stopped at a limit'}. ${unreadable}`);
    if (problem || !cfg.importHistory) return problem;
    if (!chatNow && lastChatError) return warn(`The cost of Local chats could not be read, so it does not count: ${lastChatError}`);
    if (unreadReads >= UNREAD_READS) return warn('Some Local chat files cannot be read, so new requests in them do not count.');
    return null;
  }

  /**
   * Shows the hook's hard-stop questions and returns the answers. Closing a question is Stop.
   */
  function pollAsks() {
    if (cfg.hookSystemAlerts || !cfg.hardStopEnabled || !cfg.hardStopAskToContinue) return;
    const stateDir = lifecycle.hookPaths(copilotHome()).state;
    let asks;
    try {
      const focused = !vscode.window.state || vscode.window.state.focused;
      asks = askWatcher.poll({ stateDir, alertDir, focused, now: Date.now() });
      lastAskError = '';
    } catch (err) {
      // Every two seconds: log a repeating failure once.
      if (errText(err) !== lastAskError) logError('Could not check for hard-stop questions', err);
      lastAskError = errText(err);
      return;
    }
    for (const a of asks) {
      // A dialog in the middle of the window: a notification is easily missed while the hook waits.
      const d = hookAsk.dialogOf(a);
      // Stop is first and has no isCloseAffordance: VS Code would then focus the first Continue, and
      // Enter would go past the limit. VS Code adds a Cancel button, which is Stop as well.
      const buttons = d.buttons.map((b) => ({ title: b.title }));
      vscode.window.showWarningMessage(d.title, { modal: true, detail: d.detail }, ...buttons).then((/** @type {vscode.MessageItem|undefined} */ choice) => {
        const answer = d.buttons.find((b) => b.title === choice?.title)?.answer || 'stop';
        const allowed = answer !== 'stop';
        const sent = hookAsk.answerAsk(stateDir, a.id, answer, Date.now());
        if (!sent && allowed) {
          vscode.window.showWarningMessage(`${alerts.PRODUCT}: the question had expired or was already answered, so this choice was not used. If Copilot was stopped, send a new prompt to be asked again, or pause hard stops from the status bar menu.`);
        }
        refresh();
      }).then(undefined, (/** @type {unknown} */ err) => logError('Could not answer the hard-stop question', err));
    }
  }

  function checkHook() {
    try {
      hook = lifecycle.hookStatus({ root: __dirname, copilotHome: copilotHome() });
      otherHomes = lifecycle.otherInstalls(copilotHome(), [lifecycle.defaultCopilotHome(), path.join(os.homedir(), '.copilot')]);
    } catch (err) {
      hook = null;
      otherHomes = [];
      logError('Could not check the hook', err);
    }
  }

  /**
   * Offers to install or update the hook when hard stops are on and it is missing or outdated, when
   * an outdated one may still show system notifications that are off in the settings (HS-6), and
   * always when its registration cannot start (Copilot CLI then blocks every tool call).
   */
  function offerHookInstall() {
    const problem = hookProblem();
    const outdated = !!hook && hook.state === 'outdated';
    if (!hook || !problem || !problem.fix || (!cfg.hardStopEnabled && !hook.blocking && !(outdated && !cfg.hookSystemAlerts))) return;
    const key = `${hook.state}:${hook.installedVersion}:${hook.bundledVersion}:${hook.home}`;
    if (offeredFor === key) return;
    offeredFor = key;
    if (Date.now() < Number(context.globalState.get(HOOK_OFFER_SNOOZE_KEY, 0))) return;
    const action = hook.blocking ? 'Install hook again' : problem.fix === 'install' ? 'Install hook' : 'Update hook';
    const lead = hook.blocking ? 'The Copilot CLI hook cannot start.' : problem.fix === 'install' ? 'Hard stops are on, but nothing enforces them.'
      : cfg.hardStopEnabled ? 'Hard stops are on, but the Copilot CLI hook is outdated. Until you update it, Local agent sessions may not be stopped or counted, and alerts may still appear as system notifications.'
        : 'The Copilot CLI hook is outdated. Until you update it, its alerts may still appear as system notifications.';
    const choices = hook.blocking ? [action, 'Remove hook', 'Later'] : [action, 'Later'];
    vscode.window.showWarningMessage(`Copilot Meter: ${lead} ${problem.text}`, ...choices).then(async (/** @type {string|undefined} */ a) => {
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
      vscode.window.showErrorMessage(`Copilot Meter: ${r.message}`);
      return;
    }
    syncHookConfig();
    checkHook();
    await refresh();
    await renderSafe();
    // A custom copilotMeter.dbPath puts the hook where only sessions with that COPILOT_HOME find it.
    const elsewhere = !paths.samePath(home, lifecycle.defaultCopilotHome())
      ? ` Copilot CLI uses it only in sessions started with COPILOT_HOME=${home}, and the Local agent in VS Code reads only ~/.copilot/hooks.`
      : '';
    vscode.window.showInformationMessage(`Copilot Meter: hook installed in ${r.hooksDir}. It takes effect in the next Copilot CLI session; run /env there to confirm.${elsewhere}`);
  }

  async function removeHookCommand() {
    const home = copilotHome();
    const paths = lifecycle.hookPaths(home);
    if (lifecycle.hookRemoved(home) || (!fs.existsSync(paths.json) && !fs.existsSync(paths.dir))) {
      vscode.window.showInformationMessage(`Copilot Meter: the Copilot CLI hook is not installed in ${paths.hooksDir}.`);
      return;
    }
    const consequence = cfg.hardStopEnabled ? ' Hard stops and the cost at the end of a session stop working.' : ' The cost at the end of a session is no longer shown.';
    const ok = await vscode.window.showWarningMessage(
      `Remove the Copilot CLI hook from ${paths.hooksDir}? Its state and config.env are removed too.${consequence}`,
      { modal: true }, 'Remove hook');
    if (ok !== 'Remove hook') return;
    let leftover = '';
    try {
      leftover = lifecycle.uninstallHook({ copilotHome: home }).leftover;
    } catch (err) {
      logError('Could not remove the hook', err);
      vscode.window.showErrorMessage(`Copilot Meter: could not remove the hook: ${errText(err)}`);
      return;
    }
    checkHook();
    await refresh();
    await renderSafe();
    vscode.window.showInformationMessage(`Copilot Meter: removed the hook from ${paths.hooksDir}.${leftover ? ` ${leftover}` : ''}`);
  }

  // Setup, budget, pause and the status bar menu (roadmap 4.1, 4.5). The flows live in
  // onboarding.js and quickpick.js; these functions only connect them to VS Code.

  /** @returns {import('./onboarding').SetupUi} */
  function setupUi() {
    return {
      pick: (items, options) => vscode.window.showQuickPick(items, { ...options, ignoreFocusOut: true, matchOnDescription: true }),
      input: (options) => vscode.window.showInputBox({ ...options, ignoreFocusOut: true }),
    };
  }

  /** @param {Record<string, any>} updates User settings to write. */
  async function writeSettings(updates) {
    const c = vscode.workspace.getConfiguration('copilotMeter');
    /** @type {string[]} */
    const failed = [];
    // One change event per setting: act on the final values, not on every mix of old and new ones.
    writingSettings = true;
    try {
      for (const [k, v] of Object.entries(updates)) {
        try {
          await c.update(k, v, vscode.ConfigurationTarget.Global);
        } catch (err) {
          failed.push(k);
          logError(`Could not write the setting ${k}`, err);
        }
      }
    } finally {
      writingSettings = false;
    }
    if (!disposed) applySettings();
    return failed;
  }

  /** @param {string[]} failed @param {string} what */
  function reportUnwritten(failed, what) {
    if (failed.length) vscode.window.showErrorMessage(`Copilot Meter: some settings could not be ${what}: ${failed.join(', ')}. See the log for details.`);
  }

  async function setupCommand() {
    await context.globalState.update(onboarding.SETUP_OFFERED_KEY, true);
    checkHook();
    const problem = hookProblem();
    const result = await onboarding.runSetup(setupUi(), { cfg, hookFix: problem ? problem.fix : '' });
    if (!result) return;
    const failed = await writeSettings(result.updates);
    if (failed.length) return reportUnwritten(failed, 'saved');
    if (result.installHook) await installHookCommand();
    vscode.window.showInformationMessage(`Copilot Meter: ${result.summary}`);
  }

  async function setBudgetCommand() {
    if (!(cfg.usdPerCredit > 0)) {
      vscode.window.showWarningMessage('Copilot Meter: set a price per AI credit (copilotMeter.usdPerCredit) above 0 before a budget in dollars.');
      return;
    }
    const text = await vscode.window.showInputBox({ ...onboarding.budgetInput(cfg, 'Copilot Meter: monthly budget'), ignoreFocusOut: true });
    if (text === undefined) return;
    reportUnwritten(await writeSettings({ monthlyBudgetUsd: onboarding.parseAmount(text) }), 'saved');
  }

  /** @param {number} minutes 0 resumes. */
  async function pauseHardStops(minutes) {
    const m = Math.min(1440, Math.max(0, Number(minutes) || 0));
    await setPause(m > 0 ? Math.floor(Date.now() / 1000) + m * 60 : 0);
    syncHookConfig();
    await renderSafe();
    refresh();
  }

  async function pauseCommand() {
    if (!cfg.hardStopEnabled) {
      vscode.window.showInformationMessage('Copilot Meter: hard stops are off, so there is nothing to pause.');
      return;
    }
    const choice = await vscode.window.showQuickPick(quickpick.PAUSE_CHOICES.map((p) => ({ label: p.label, minutes: p.minutes })), { title: 'Copilot Meter: pause hard stops', placeHolder: 'Copilot CLI is not stopped at any limit for' });
    if (choice) await pauseHardStops(choice.minutes);
  }

  /** @param {string} id */
  async function hasCommand(id) {
    try {
      return (await vscode.commands.getCommands(true)).includes(id);
    } catch {
      return false;
    }
  }

  async function quickActionsCommand() {
    const problem = hookProblem();
    const items = quickpick.menuItems({
      cfg,
      pausedUntil: pausedUntil(),
      hookFix: problem ? problem.fix : '',
      hookInstalled: !!hook && hook.state !== 'missing',
      hasExport: await hasCommand(quickpick.EXPORT_COMMAND),
    });
    const choice = await vscode.window.showQuickPick(items, { title: 'Copilot Meter', placeHolder: 'Choose an action' });
    if (!choice) return;
    switch (choice.action) {
      case 'details': return showDetails();
      case 'pause': return pauseHardStops(choice.minutes || 0);
      case 'resume': return pauseHardStops(0);
      case 'hook': return installHookCommand();
      case 'budget': return setBudgetCommand();
      case 'setup': return setupCommand();
      case 'export': return vscode.commands.executeCommand(quickpick.EXPORT_COMMAND);
      default:
    }
  }

  /** Offers the setup once per installation; not to users who already configured a budget or hard stops. */
  function offerSetup() {
    if (context.globalState.get(onboarding.SETUP_OFFERED_KEY, false)) return;
    const c = vscode.workspace.getConfiguration('copilotMeter');
    const userSet = new Set(onboarding.CONFIGURED_KEYS.filter((k) => {
      const info = c.inspect(k);
      return !!info && info.globalValue !== undefined;
    }));
    const offer = onboarding.shouldOfferSetup(false, userSet);
    context.globalState.update(onboarding.SETUP_OFFERED_KEY, true);
    if (!offer) return;
    const keep = `Use plan default: ${usd(cfg.includedCredits, cfg)}`;
    vscode.window.showInformationMessage('Copilot Meter needs one number to be useful: how much Copilot CLI usage per month is OK for you?', 'Set up', keep)
      .then((/** @type {string|undefined} */ a) => (a === 'Set up' ? setupCommand() : undefined))
      .then(undefined, (/** @type {unknown} */ err) => logError('Setup failed', err));
  }

  /** Copies the 0.5.x credit settings to their dollar replacements and clears dropped ones (4.2, 4.8). */
  async function migrateSettings() {
    const c = vscode.workspace.getConfiguration('copilotMeter');
    const user = migrationInput();
    for (const def of LEGACY_SETTINGS) if (copied().includes(def.key) && user[def.replacedBy] === undefined) delete user[def.key];
    const updates = migrationUpdates(user, cfg.usdPerCredit);
    for (const u of updates) await c.update(u.key, u.value, vscode.ConfigurationTarget.Global);
    if (updates.length) log.info(`Copied settings of an earlier version: ${updates.map((u) => `${u.key}${u.value === undefined ? ' (removed)' : ` = ${u.value}`}`).join(', ')}`);
    await noteCopied();
  }

  /** Records which 0.5.x settings have a replacement, so they do not apply again when that is reset. */
  async function noteCopied() {
    const before = copied();
    const now = copiedKeys(migrationInput(), before);
    if (now.join() !== before.join()) await context.globalState.update(COPIED_KEY, now);
  }

  /** User values of the 0.5.x settings and their replacements. */
  function migrationInput() {
    const c = vscode.workspace.getConfiguration('copilotMeter');
    /** @type {Record<string, unknown>} */
    const user = {};
    for (const key of LEGACY_SETTINGS.flatMap((d) => [d.key, d.replacedBy]).filter(Boolean)) {
      const info = c.inspect(key);
      if (info && info.globalValue !== undefined) user[key] = info.globalValue;
    }
    return user;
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
    chatNow = null;
    try {
      releaseLock(historyLock);
    } catch {
      // Not ours.
    }
    for (const f of [historyPath, `${historyPath}-wal`, `${historyPath}-shm`, `${historyPath}-journal`, chatLedger]) {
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
      // Not runQuery: that expects the Copilot store and rejects this file.
      const conn = db.openReadOnly(historyPath);
      try {
        const row = conn.prepare("SELECT value FROM meta WHERE key = 'stats'").get();
        if (row && typeof row.value === 'string') historyStats = JSON.parse(row.value);
      } finally {
        conn.close();
      }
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
    if (disposed || rebuilding || !cfg.importHistory) return;
    if (!force && !ownsHistory()) {
      await loadHistoryStats();
      return;
    }
    rebuilding = true;
    const { dbPath } = cfg;
    try {
      const built = await buildHistory({ dbPath, copilotDir: path.dirname(dbPath), outPath: historyPath, vscodeUserDir });
      if (!disposed && cfg.dbPath === dbPath) {
        historyStats = built;
        historyError = '';
        log.info(`History rebuilt: ${built.cliCalls} older Copilot CLI calls, ${built.vscodeRequests} Local chat requests, ${built.skipped} skipped`);
      }
    } catch (err) {
      // Only the first line: SQLite errors can quote the statement that failed.
      if (cfg.dbPath === dbPath) historyError = errText(err).slice(0, 200);
      logError('History rebuild failed', err);
    } finally {
      rebuilding = false;
    }
    if (disposed) return;
    // The store changed meanwhile: what was built is for the old one. The user's request, or this
    // window's turn, now goes to the new one.
    if (cfg.dbPath !== dbPath && cfg.importHistory) return rebuildHistory(force);
    // Turned off while the rebuild ran: do not keep (or show) what it produced.
    if (!cfg.importHistory) dropHistory();
    await refresh();
    await renderSafe();
  }

  function createItem() {
    const it = vscode.window.createStatusBarItem('copilotMeter.cost', vscode.StatusBarAlignment.Right, STATUS_BAR_PRIORITY);
    it.name = 'Copilot Meter';
    it.command = 'copilotMeter.quickActions';
    it.text = '$(sync~spin)';
    it.accessibilityInformation = { label: 'Copilot Meter: loading usage' };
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
      const it = vscode.window.createStatusBarItem(`copilotMeter.lamp.${id}`, vscode.StatusBarAlignment.Right, STATUS_BAR_PRIORITY + offset);
      it.name = `Copilot Meter: ${name}`;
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
   * @param {string} [unreadable] Why the usage could not be read; summary is then the last known one.
   */
  function updateLamps(summary, st, live, unreadable = '') {
    if (!cfg.statusBarLamps) return hideLamps();
    const sid = summary.lastSession ? summary.lastSession.id : '';
    const overridesFor = (/** @type {string} */ id) => readOverrides(lifecycle.hookPaths(copilotHome()).state, id, { cycleStartDay: cfg.billingCycleStartDay });
    const overrides = cfg.hardStopEnabled ? overridesFor(sid) : undefined;
    const m = status.lampStates({ summary, status: st, cfg, live, pausedUntil: pausedUntil(), hook, problem: limitProblem(unreadable), overrides, overridesFor: cfg.hardStopEnabled ? overridesFor : undefined, chatAt: cfg.importHistory && chatNow ? chatNow.at : 0 });
    setLamp(lamps.budget, m.budget);
    setLamp(lamps.effort, m.effort);
    setLamp(lamps.stop, m.stop);
    setLamp(lamps.live, m.live);
  }

  /** Resolves when the figures shown are as new as this call, also when a refresh was running. */
  function refresh() {
    if (disposed) return Promise.resolve();
    refreshAgain = true;
    if (!refreshing) {
      refreshing = (async () => {
        try {
          while (refreshAgain && !disposed) {
            refreshAgain = false;
            await refreshOnce();
          }
        } finally {
          refreshing = null;
        }
      })();
    }
    return refreshing;
  }

  async function refreshOnce() {
    checkHook();
    syncHookConfig(true);
    offerHookInstall();
    // The first read can take seconds with many chats; the amount does not wait for it.
    if (chatNow || !cfg.importHistory) await readChat();
    else if (!firstChatRead) {
      firstChatRead = readChat().finally(() => { firstChatRead = null; });
      firstChatRead.then(() => { if (chatNow) refresh(); });
    }
    // A settings change asks for another refresh, so what was read for the old ones is dropped.
    const source = cfg;
    if (disposed) return;
    const hasStore = fs.existsSync(cfg.dbPath);
    if (!hasStore && !(cfg.importHistory && chatNow && chatNow.chatMonthCredits > 0)) {
      lastGood = null;
      lastUsage = null;
      const m = status.noStoreItem(cfg.dbPath);
      if (process.platform === 'win32') m.tooltip += '\n\nCopilot CLI used inside WSL keeps its data in the Linux home, which this extension does not support.';
      setItem(m);
      hideLamps();
      showHookMessages();
      return;
    }
    try {
      const asOf = new Date();
      const cliSummary = hasStore ? await getSummary(cfg.dbPath, history(), queryOpts()) : { ...NO_CLI_USAGE };
      if (disposed || cfg !== source) return;
      noteImported(cliSummary, asOf);
      const summary = withChatNow(cliSummary);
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
      lastUsage = { summary, st, live };
      updateLamps(summary, st, live);

      showAlerts(summary, st, live);
    } catch (err) {
      if (disposed || cfg !== source) return;
      const message = status.explainError(err);
      if (errText(err) !== lastLoggedError) {
        lastLoggedError = errText(err);
        logError(`Could not read the usage data from ${cfg.dbPath}`, err);
      }
      // The last good amount stays, marked, and the tooltip says why. The stop lamp must not go on
      // saying "armed": the hook reads the same store and may let everything through.
      setItem(status.failedItem(lastGood, message));
      const u = lastUsage || noUsage();
      updateLamps(u.summary, u.st, u.live, message);
      if (!lastUsage) for (const it of [lamps.budget, lamps.effort, lamps.live]) it.hide();
      showHookMessages();
    }
  }

  function noUsage() {
    const summary = { ...NO_CLI_USAGE };
    return { summary, st: computeStatus(summary, toBudget(cfg)), live: false };
  }

  /** What the hook left to say, when there are no usage figures to go with it. */
  function showHookMessages() {
    const u = noUsage();
    showAlerts(u.summary, u.st, u.live, { ...cfg, notifyThresholds: false });
  }

  /**
   * Budget and session alerts. Only the focused window asks; alerts.collect claims each alert for
   * one window and skips what the Copilot CLI hook has already shown.
   * @param {import('./usage').Summary} summary
   * @param {import('./usage').Status} st
   * @param {boolean} live
   * @param {Config} [use]
   */
  function showAlerts(summary, st, live, use = cfg) {
    // A budget alert is shown once: not before the Local chats have been read for the first time.
    const c = use.importHistory && !chatNow && !lastChatError ? { ...use, notifyThresholds: false } : use;
    let notices;
    try {
      const stateDir = hook && hook.working && hook.home === copilotHome() ? lifecycle.hookPaths(copilotHome()).state : '';
      // Before the focus check: the hook's marker is gone once the session has ended.
      alerts.noteHookEffort(alertDir, stateDir, summary, cfg, live);
      if (vscode.window.state && !vscode.window.state.focused) return;
      notices = alerts.collect({ dir: alertDir, stateDir, noticeDir: lifecycle.hookPaths(copilotHome()).state, summary, status: st, cfg: c, live, pausedUntil: pausedUntil(), grace: alertGrace });
    } catch (err) {
      logError('Could not check the alerts', err);
      return;
    }
    for (const n of notices) {
      const show = n.kind === 'session-end' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
      show(n.text, ...n.actions).then(async (/** @type {string|undefined} */ a) => {
        if (a === alerts.ACTION_DETAILS) await showDetails();
        else if (a === alerts.ACTION_SNOOZE) alerts.snoozeToday(alertDir, new Date());
        else if (a === alerts.ACTION_PAUSE) {
          await setPause(Math.floor(Date.now() / 1000) + 3600);
          syncHookConfig();
          refresh();
        }
      }).then(undefined, (/** @type {unknown} */ err) => logError('Alert action failed', err));
    }
  }

  /** Threshold levels of 0.5.x lived in globalState, one key per day and never removed. */
  function migrateAlertState() {
    const keys = typeof context.globalState.keys === 'function' ? context.globalState.keys() : [];
    try {
      const legacy = alerts.migrateLegacy(alertDir, keys.map((k) => [k, Number(context.globalState.get(k, 0))]), new Date(), cfg.billingCycleStartDay, cfg.monthlyBudget, alerts.storeKey(cfg));
      for (const k of legacy) context.globalState.update(k, undefined);
    } catch (err) {
      logError('Could not migrate the alert state', err);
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
    // The comparison is extra: if its query fails the view still shows the period.
    const comparison = getComparison(cfg.dbPath, panelPeriod, history(), { cycleStartDay: cfg.billingCycleStartDay }).catch((err) => {
      logError('Could not compare with the previous period', err);
      return null;
    });
    const [cliSummary, details] = await Promise.all([getSummary(cfg.dbPath, history(), queryOpts()), getDetails(cfg.dbPath, panelPeriod, history(), queryOpts())]);
    const summary = withChatNow(cliSummary);
    return { ...baseModel(), summary, status: computeStatus(summary, toBudget(cfg)), details, comparison: await comparison };
  }

  /**
   * Renders the panel: the whole document the first time, afterwards only the changing parts by
   * message, so scroll, focus and typing survive. Requests made while one is running become one
   * more render: what the user has already clicked past is neither read nor shown.
   */
  function renderSafe() {
    renders++;
    if (!rendering) {
      rendering = (async () => {
        try {
          let turn;
          do {
            turn = renders;
            await renderOnce(turn);
          } while (turn !== renders);
        } finally {
          rendering = null;
        }
      })();
    }
    return rendering;
  }

  /** @param {number} turn */
  async function renderOnce(turn) {
    const p = panel;
    if (!p || !p.visible) return;
    const current = () => panel === p && turn === renders;
    /** @type {import('./view').ViewModel} */
    let m;
    try {
      m = await viewModel();
    } catch (err) {
      if (!current()) return;
      logError('Could not render the details view', err);
      m = { ...baseModel(), error: status.explainError(err) };
    }
    if (!current()) return;
    try {
      if (!panelLoaded) {
        panelFresh = true;
        setDocument(p, m);
      } else if (m.error) await p.webview.postMessage({ type: 'error', data: view.errorData(m.error) });
      else await p.webview.postMessage({ type: 'update', ...view.detailsParts(m) });
    } catch (err) {
      // Closed meanwhile, or the page could not be built.
      if (panel === p) logError('Could not show the details view', err);
    }
  }

  /** @param {vscode.WebviewPanel} p @param {import('./view').ViewModel} m */
  function setDocument(p, m) {
    p.webview.html = view.detailsHtml(m);
    panelLoaded = true;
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
          'Reset every Copilot Meter setting to its default? This includes budgets, hard-stop limits and the session store path, and turns hard stops off.',
          { modal: true }, 'Reset all');
        if (ok !== 'Reset all') return;
        reportUnwritten(await writeSettings(Object.fromEntries([...ALL_SETTINGS, ...LEGACY_SETTINGS].map((def) => [def.key, undefined]))), 'reset');
        return;
      }
      case 'openSettings':
        vscode.commands.executeCommand('workbench.action.openSettings', '@ext:ivanbbaev.copilot-meter');
        return;
      case 'pauseHardStops':
        await pauseHardStops(Number(msg.minutes) || 0);
        return;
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
    const p = vscode.window.createWebviewPanel('copilotMeter.details', 'Copilot Meter', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: false,
      localResourceRoots: [],
    });
    panel = p;
    panelLoaded = false;
    p.onDidDispose(() => {
      if (panel === p) panel = undefined;
    });
    p.webview.onDidReceiveMessage((msg) => (panel === p ? onMessage(msg).catch((err) => logError('Details view action failed', err)) : undefined));
    await renderSafe();
  }

  /** Reads the settings again and brings everything in line with them. */
  function applySettings() {
    const prev = cfg;
    cfg = readConfig(copied());
    noteCopied().catch((err) => logError('Could not record the copied settings', err));
    if (cfg.defaultDetailsPeriod !== prev.defaultDetailsPeriod) panelPeriod = cfg.defaultDetailsPeriod;
    const storeChanged = cfg.dbPath !== prev.dbPath;
    // Values from another store, or from before the budget changed, must not come back on a failure.
    lastGood = null;
    lastUsage = null;
    if (storeChanged) {
      log.info(`Session store is now ${cfg.dbPath}`);
      historyStats = null;
      historyError = '';
    }
    // The read of the new source can wait behind one of the old source: do not show old figures meanwhile.
    if (storeChanged || cfg.importHistory !== prev.importHistory) {
      setItem({ text: '$(sync~spin)', tooltip: 'Copilot Meter: loading usage', label: 'Copilot Meter: loading usage', background: undefined });
      hideLamps();
    }
    // The month's chat cost belongs to the old billing month; the refresh below adds the new one.
    if (cfg.billingCycleStartDay !== prev.billingCycleStartDay) chat = { ...chat, month: 0 };
    // Chat no longer counts: the amounts in config.env would otherwise block until midnight (HS-9).
    if (!cfg.importHistory && prev.importHistory) chat = { month: 0, day: 0, date: dateNumber(new Date()) };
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
    // The panel's document still holds what may no longer be shown, and VS Code brings a hidden panel
    // back from it: replace it now, before anything is read. Its 'ready' asks for the data.
    if (panel && (storeChanged || (cfg.hidePrompts && !prev.hidePrompts) || (!cfg.showVscodeChat && prev.showVscodeChat) || (!cfg.importHistory && prev.importHistory))) {
      panelFresh = false;
      setDocument(panel, { ...baseModel(), loading: true });
    }
    renderSafe();
    // An open session panel follows hidePrompts and the price too.
    if (prev.hidePrompts !== cfg.hidePrompts || prev.usdPerCredit !== cfg.usdPerCredit || storeChanged) showSession.update().catch((err) => logError('Could not update the session view', err));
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

  const showSession = createSessionCommand({ vscode, getConfig: () => cfg, getHistoryPath: history, logError });
  // Parsing older sessions takes a second or two; keep it off the startup path.
  // Only the window that wins the history lock rebuilds; the others read history.db.
  const startTimer = setTimeout(() => rebuildHistory(), 5000);
  context.subscriptions.push(
    log,
    vscode.commands.registerCommand('copilotMeter.refresh', refresh),
    vscode.commands.registerCommand('copilotMeter.rebuildHistory', () => rebuildHistory(true)),
    vscode.commands.registerCommand('copilotMeter.installHook', installHookCommand),
    vscode.commands.registerCommand('copilotMeter.removeHook', removeHookCommand),
    vscode.commands.registerCommand('copilotMeter.showDetails', showDetails),
    // Optional argument: a session id (string or { sessionId }); without one a quick pick opens.
    vscode.commands.registerCommand('copilotMeter.showSession', showSession),
    vscode.commands.registerCommand('copilotMeter.showLog', () => log.show(true)),
    vscode.commands.registerCommand('copilotMeter.quickActions', quickActionsCommand),
    vscode.commands.registerCommand('copilotMeter.setup', setupCommand),
    vscode.commands.registerCommand('copilotMeter.setBudget', setBudgetCommand),
    vscode.commands.registerCommand('copilotMeter.pauseHardStops', pauseCommand),
    vscode.commands.registerCommand('copilotMeter.resumeHardStops', () => pauseHardStops(0)),
    vscode.commands.registerCommand('copilotMeter.export', () => exporter.exportCommand(vscode, { cfg, historyPath: history(), logError })),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('copilotMeter') && !writingSettings) applySettings();
    }),
    vscode.window.onDidChangeWindowState((s) => { if (s.focused) refresh(); }),
    { dispose: () => {
      disposed = true;
      clearTimeout(startTimer);
      if (panel) panel.dispose();
      showSession.dispose();
      if (timer) clearInterval(timer);
      if (historyTimer) clearInterval(historyTimer);
      item.dispose();
      for (const it of Object.values(lamps)) it.dispose();
      try { releaseLock(historyLock); } catch { /* another window takes over when the lock goes stale */ }
    } }
  );

  migrateAlertState();
  schedule();
  const askTimer = setInterval(pollAsks, hookAsk.POLL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(askTimer) });
  pollAsks();
  refresh();
  syncHookConfig();
  if (!cfg.importHistory) dropHistory();
  migrateSettings().catch((err) => logError('Could not move the settings of an earlier version', err)).then(offerSetup);
}

/** Ends the SQLite worker thread (db.js). */
function deactivate() {
  return db.shutdown();
}

module.exports = { activate, deactivate, readConfig };
