'use strict';

// Wiring of extension.js against a stub of the `vscode` module and stubbed queries.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const fs = require('fs');
const path = require('path');
const { ROOT, sqlite, tempDir } = require('./helpers');
const { acquireLock, releaseLock } = require('../owner-lock');

const home = tempDir();
const storage = path.join(home, 'storage');
const db = path.join(home, 'session-store.db');
process.env.COPILOT_HOME = home;
// The extension also looks for a hook in ~/.copilot: never the real one.
process.env.HOME = process.env.USERPROFILE = path.join(home, 'user');

/** @type {Record<string, any>} */
const settings = {};
/** @type {Record<string, Function>} */
const commands = {};
/** @type {any[]} */
const items = [];
/** @type {string[]} */
const logged = [];
/** @type {Array<{ m: string, choices: any[] }>} */
const warnings = [];
/** @type {any} */
let panel = null;
/** @type {Function} */
let configListener = () => {};
/** Answers for showQuickPick (by item action or label) and showInputBox, in order. */
/** @type {Array<string | undefined>} */
const answers = [];
/** @type {any[][]} */
const picked = [];
/** @param {any[]} list */
const pickNext = (list) => {
  picked.push(list);
  const a = answers.shift();
  return list.find((i) => i.action === a || i.id === a || i.label === a);
};
const typeNext = () => answers.shift();

const vscode = {
  StatusBarAlignment: { Right: 2 },
  ConfigurationTarget: { Global: 1 },
  ViewColumn: { Active: -1 },
  ThemeColor: class { constructor(/** @type {string} */ id) { this.id = id; } },
  MarkdownString: class { constructor(/** @type {string} */ v = '') { this.value = v; } },
  window: {
    createStatusBarItem(/** @type {string} */ id) {
      const it = { id, visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
      items.push(it);
      return it;
    },
    createOutputChannel: () => ({ warn: (/** @type {string} */ m) => logged.push(`warn ${m}`), info: (/** @type {string} */ m) => logged.push(`info ${m}`), error: (/** @type {string} */ m) => logged.push(`error ${m}`), show() {}, dispose() {} }),
    showWarningMessage: async (/** @type {string} */ m, /** @type {any[]} */ ...choices) => { warnings.push({ m, choices }); return undefined; },
    showInformationMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    showQuickPick: async (/** @type {any[]} */ list) => pickNext(list),
    showInputBox: async () => typeNext(),
    onDidChangeWindowState: () => ({ dispose() {} }),
    createWebviewPanel(/** @type {string} */ _id, /** @type {string} */ _title, /** @type {any} */ _col, /** @type {any} */ options) {
      /** @type {Function[]} */
      const dispose = [];
      panel = {
        options, visible: true, posted: /** @type {any[]} */ ([]), html: '',
        webview: { set html(v) { panel.html = v; }, get html() { return panel.html; }, onDidReceiveMessage(/** @type {Function} */ f) { panel.receive = f; }, postMessage: async (/** @type {any} */ m) => { panel.posted.push(m); return true; } },
        onDidDispose(/** @type {Function} */ f) { dispose.push(f); },
        reveal() {},
        dispose() { dispose.forEach((f) => f()); },
      };
      return panel;
    },
  },
  workspace: {
    getConfiguration: () => ({ inspect: (/** @type {string} */ k) => ({ globalValue: settings[k] }), get: (/** @type {string} */ k) => settings[k], update: async (/** @type {string} */ k, /** @type {any} */ v) => { settings[k] = v; } }),
    onDidChangeConfiguration: (/** @type {Function} */ f) => { configListener = f; return { dispose() {} }; },
  },
  commands: { registerCommand: (/** @type {string} */ n, /** @type {Function} */ f) => { commands[n] = f; return { dispose() {} }; }, executeCommand: async () => {} },
};

const load = /** @type {any} */ (Module)._load;
/** @type {any} */ (Module)._load = function (/** @type {string} */ req, /** @type {any[]} */ ...rest) { return req === 'vscode' ? vscode : load.call(this, req, ...rest); };

const usage = require('../usage');
const historyModule = require('../history');
const lifecycle = require('../hook-lifecycle');
const { num } = require('../format');

/** @type {any} */
let nextSummary = null;
/** @type {Error | null} */
let failWith = null;
/** @type {Array<{ period: string, history: string }>} */
const detailCalls = [];
/** @type {string[]} */
const summaryHistory = [];
usage.getSummary = async (/** @type {string} */ _db, /** @type {string} */ historyPath = '') => {
  summaryHistory.push(historyPath);
  if (failWith) throw failWith;
  return nextSummary;
};
usage.getDetails = async (/** @type {string} */ _db, /** @type {any} */ period, /** @type {string} */ historyPath = '') => {
  detailCalls.push({ period, history: historyPath });
  return /** @type {any} */ (new Proxy({ period, totals: { calls: 1, credits: 1 }, percentiles: {}, vscode: { totals: {}, byModel: [], byWorkspace: [], daily: [] } }, { get: (t, k) => (k in t ? /** @type {any} */ (t)[k] : []) }));
};
/** @type {any[]} */
const historyCalls = [];
historyModule.buildHistory = async (/** @type {any} */ opts) => { historyCalls.push(opts); return { cliSessions: 0, cliCalls: 0, vscodeSessions: 0, vscodeRequests: 0, skipped: 0, builtAt: new Date().toISOString() }; };

/** The chat figures come from nextSummary; an Error makes the read fail. */
/** @type {Error | null} */
let chatFails = null;
let chatAt = 0;
let chatUnread = 0;
require('../chat-live').readChatNow = async () => {
  if (chatFails) throw chatFails;
  const s = nextSummary || {};
  return { at: chatAt || Date.now(), chatMonthCredits: s.chatMonthCredits || 0, chatWeekCredits: s.chatWeekCredits || 0, chatDayCredits: s.chatDayCredits || 0, chatHourCredits: s.chatHourCredits || 0, unread: chatUnread };
};

// extension.js keeps the functions it required: go through this object, so a test can replace one.
/** @type {Record<string, any>} */
const calls = { getSummary: usage.getSummary, getDetails: usage.getDetails, buildHistory: historyModule.buildHistory };
usage.getSummary = (/** @type {any[]} */ ...a) => calls.getSummary(...a);
usage.getDetails = (/** @type {any[]} */ ...a) => calls.getDetails(...a);
historyModule.buildHistory = (/** @type {any[]} */ ...a) => calls.buildHistory(...a);

const ext = require('../extension');
const state = new Map();
const context = /** @type {any} */ ({
  subscriptions: [],
  globalStorageUri: { fsPath: storage },
  globalState: { get: (/** @type {string} */ k, /** @type {any} */ d) => (state.has(k) ? state.get(k) : d), update: async (/** @type {string} */ k, /** @type {any} */ v) => { state.set(k, v); } },
});

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const item = () => items.find((i) => i.id === 'copilotMeter.cost');
const lamp = (/** @type {string} */ id) => items.filter((i) => i.id === `copilotMeter.lamp.${id}`).at(-1);
const summary = (/** @type {Record<string, any>} */ over = {}) => ({
  monthCredits: 950, weekCredits: 300, dayCredits: 120, hourCredits: 15, monthCalls: 10, dayCalls: 3,
  lastSession: { id: 'sess-1', lastAt: new Date().toISOString(), summary: null, cwd: null, credits: 42, calls: 7, effort: 'high', model: 'm', contextTokens: 1000 },
  ...over,
});
/** @param {Record<string, any>} values */
async function setSettings(values) {
  Object.assign(settings, values);
  configListener({ affectsConfiguration: () => true });
  await tick(100);
}

test('extension wiring', async (t) => {
  // No session store yet.
  ext.activate(context);
  await tick();
  assert.equal(item().text, '$(spend-guard-dollar) Set up');
  assert.match(item().accessibilityInformation.label, /no Copilot CLI data yet/);

  fs.writeFileSync(db, '');
  nextSummary = summary();

  await t.test('status bar text, accessibility labels and lamps', async () => {
    await commands['copilotMeter.refresh']();
    assert.equal(item().text, '$9.50');
    assert.match(item().accessibilityInformation.label, /\$9\.50 this month/);
    assert.equal(lamp('budget').visible, true);
    assert.match(lamp('stop').accessibilityInformation.label, /hard stop lamp, off/);
  });

  await t.test('3.5: a failed refresh keeps the last good amount and logs once', async () => {
    failWith = new Error('database is locked');
    await commands['copilotMeter.refresh']();
    await commands['copilotMeter.refresh']();
    assert.equal(item().text, '$9.50 $(warning)');
    assert.match(item().tooltip.value, /busy/);
    assert.equal(lamp('budget').visible, true, 'lamps stay');
    assert.equal(logged.filter((l) => l.startsWith('error') && l.includes('database is locked')).length, 1);
    failWith = null;
    await commands['copilotMeter.refresh']();
    assert.equal(item().text, '$9.50');
    assert.ok(logged.some((l) => l.includes('works again')));
  });

  await t.test('Bug A: the stop lamp reads the hook\'s "Allow" override', async () => {
    const r = lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: lifecycle.ownRuntime() });
    assert.equal(r.ok, true, r.message);
    const st = lifecycle.hookPaths(home).state;
    fs.mkdirSync(st, { recursive: true });
    await setSettings({ hardStopEnabled: true, hardStopDailyCredits: 100 });
    await commands['copilotMeter.refresh']();
    assert.equal(lamp('stop').color.id, 'charts.red');
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    fs.writeFileSync(path.join(st, 'allow-day'), `${today}|170.00\n`);
    await commands['copilotMeter.refresh']();
    assert.equal(lamp('stop').color.id, 'charts.yellow');
    assert.match(lamp('stop').tooltip, /allowed until \$1\.70 today/);
    fs.writeFileSync(path.join(st, 'allow-day'), `${today}|110.00\n`);
    fs.writeFileSync(path.join(st, 'stopped-sess-1'), '');
    await commands['copilotMeter.refresh']();
    assert.equal(lamp('stop').color.id, 'charts.red');
    assert.match(lamp('stop').tooltip, /you chose Stop/);
    await setSettings({ hardStopEnabled: false });
  });

  await t.test('2.7: another live session is checked against the session limit with its own permission', async () => {
    const st = lifecycle.hookPaths(home).state;
    const live = (/** @type {string} */ id, /** @type {number} */ credits) => ({ ...summary().lastSession, id, credits, lastAt: new Date().toISOString() });
    nextSummary = summary({ lastSession: live('sess-new', 1), liveSessions: [live('sess-new', 1), live('sess-big', 500)] });
    await setSettings({ hardStopEnabled: true, hardStopDailyCredits: undefined, hardStopSessionUsd: 2 });
    await commands['copilotMeter.refresh']();
    assert.equal(lamp('stop').color.id, 'charts.red');
    fs.writeFileSync(path.join(st, 'allow-session-sess-big'), '900\n');
    await commands['copilotMeter.refresh']();
    assert.equal(lamp('stop').color.id, 'charts.yellow');
    fs.rmSync(path.join(st, 'allow-session-sess-big'));
    await setSettings({ hardStopEnabled: false, hardStopSessionUsd: undefined });
    nextSummary = summary();
  });

  await t.test('Bug B: the hover warns at warnContextTokens', async () => {
    nextSummary = summary({ lastSession: { ...summary().lastSession, contextTokens: 250000 } });
    await setSettings({ warnContextTokens: 200000 });
    await commands['copilotMeter.refresh']();
    assert.match(item().tooltip.value, /above your 200K warning/);
    await setSettings({ warnContextTokens: 0 });
    await commands['copilotMeter.refresh']();
    assert.doesNotMatch(item().tooltip.value, /warning:/);
    nextSummary = summary();
  });

  await t.test('details view: hardened webview, updates by message, defaultDetailsPeriod', async () => {
    await setSettings({ defaultDetailsPeriod: 'today' });
    await commands['copilotMeter.showDetails']();
    assert.deepEqual(panel.options.localResourceRoots, []);
    assert.equal(panel.options.enableScripts, true);
    assert.match(panel.html, /style-src 'nonce-/);
    assert.equal(detailCalls.at(-1)?.period, 'today', 'opens with the configured period');
    const posted = panel.posted.length;
    await panel.receive({ type: 'ready' });
    assert.equal(panel.posted.length, posted, 'a fresh document is not rendered twice');
    const html = panel.html;
    await panel.receive({ type: 'period', value: 'week' });
    assert.equal(panel.html, html, 'the document is not replaced');
    assert.equal(panel.posted.at(-1).type, 'update');
    assert.match(panel.posted.at(-1).data, /aria-pressed="true" data-period="week"/);
    await panel.receive({ type: 'period', value: '<bogus>' });
    assert.equal(detailCalls.at(-1)?.period, 'week', 'unknown periods are ignored');
    // A document restored after being hidden asks for data.
    await panel.receive({ type: 'ready' });
    assert.equal(panel.posted.at(-1).type, 'update');
    // A failed query keeps the form: only the data part becomes an error.
    failWith = new Error('no such table: assistant_usage_events');
    await panel.receive({ type: 'refresh' });
    failWith = null;
    assert.equal(panel.posted.at(-1).type, 'error');
    assert.match(panel.posted.at(-1).data, /layout this version does not know/);
    await tick();
    panel.dispose();
    await setSettings({ defaultDetailsPeriod: 'all' });
    await commands['copilotMeter.showDetails']();
    assert.equal(detailCalls.at(-1)?.period, 'all');
    panel.dispose();
  });

  await t.test('2.9: turning importHistory off hides imported data and deletes history.db', async () => {
    const historyDb = path.join(storage, 'history.db');
    fs.mkdirSync(storage, { recursive: true });
    fs.writeFileSync(historyDb, 'x');
    fs.writeFileSync(`${historyDb}-wal`, 'x');
    await setSettings({ importHistory: false });
    assert.equal(fs.existsSync(historyDb), false);
    assert.equal(fs.existsSync(`${historyDb}-wal`), false);
    await commands['copilotMeter.refresh']();
    assert.equal(summaryHistory.at(-1), '', 'queries no longer use the history database');
    await setSettings({ importHistory: true });
    await commands['copilotMeter.refresh']();
    assert.equal(summaryHistory.at(-1), historyDb);
  });

  await t.test('a window that did not rebuild the history reads its statistics', async () => {
    const historyDb = path.join(storage, 'history.db');
    const lock = path.join(storage, 'history.lock');
    await setSettings({ importHistory: false });
    assert.equal(acquireLock(lock, { pid: process.ppid, staleMs: 60000 }), true, 'another window owns the rebuild');
    await setSettings({ importHistory: true });
    sqlite(historyDb, `CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('stats', '${JSON.stringify({ cliCalls: 5, cliSessions: 1, vscodeRequests: 0, vscodeSessions: 0, skipped: 0, builtAt: '' })}');`);
    await commands['copilotMeter.showDetails']();
    assert.match(panel.html, /History: 5 older/);
    panel.dispose();
    fs.rmSync(historyDb);
    releaseLock(lock, process.ppid);
  });

  await t.test('2.9: a dbPath change is picked up at once', async () => {
    const other = tempDir();
    await setSettings({ dbPath: path.join(other, 'session-store.db') });
    assert.equal(item().text, '$(spend-guard-dollar) Set up');
    assert.ok(logged.some((l) => l.includes(`Session store is now ${path.join(other, 'session-store.db')}`)));
    await setSettings({ dbPath: '' });
    assert.equal(item().text, '$9.50');
  });

  await t.test('EXT-9: rebuildHistory reads VS Code chats from the user folder of globalStorageUri', async () => {
    historyCalls.length = 0;
    await commands['copilotMeter.rebuildHistory']();
    await tick();
    assert.ok(historyCalls.length > 0, 'buildHistory was called');
    assert.equal(historyCalls.at(-1).vscodeUserDir, require('../paths').userDirFromGlobalStorage(storage));
  });

  await t.test('a hook registration that cannot start is offered for reinstall, even with hard stops off', async () => {
    await setSettings({ hardStopEnabled: false });
    assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: lifecycle.ownRuntime() }).ok, true);
    const installed = lifecycle.hookPaths(home);
    fs.rmSync(process.platform === 'win32' ? installed.launcher : installed.script);
    warnings.length = 0;
    await commands['copilotMeter.refresh']();
    const w = warnings.find((x) => /cannot start/.test(x.m));
    assert.ok(w, 'a warning is shown');
    assert.match(w.m, /blocks every tool call/);
    assert.deepEqual(w.choices, ['Install hook again', 'Remove hook', 'Later']);
    assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: lifecycle.ownRuntime() }).ok, true);
  });

  await t.test('4.1/4.5: the amount opens the quick actions; setup, budget and pause write settings', async () => {
    assert.equal(item().command, 'copilotMeter.quickActions');
    assert.equal(state.get('setupOffered'), true, 'the first-run offer is shown once');
    answers.push('budget', '42');
    await commands['copilotMeter.quickActions']();
    assert.equal(settings.monthlyBudgetUsd, 42);
    await setSettings({}); // The stub does not fire the configuration listener by itself.
    assert.equal(picked[picked.length - 1].some((/** @type {any} */ i) => i.action === 'export'), false, 'no export command registered');
    answers.push('preset', 'keep', 'on', '5', '0', '0', 'no');
    await commands['copilotMeter.setup']();
    answers.length = 0;
    await setSettings({});
    assert.equal(settings.hardStopEnabled, true);
    assert.equal(settings.hardStopSessionUsd, 5);
    const env = fs.readFileSync(lifecycle.hookPaths(home).config, 'utf8');
    assert.match(env, /^TOKEN_ALERT_HARD_STOP_SESSION=500$/m, 'the hook gets credits');
    assert.match(env, /^TOKEN_ALERT_MONTHLY_BUDGET=4200$/m);
    answers.push('pause');
    await commands['copilotMeter.quickActions']();
    assert.ok(Number(fs.readFileSync(path.join(storage, 'hard-stop-pause'), 'utf8')) > Date.now() / 1000 + 3000, 'paused for an hour');
    answers.push('resume');
    await commands['copilotMeter.quickActions']();
    assert.equal(Number(fs.readFileSync(path.join(storage, 'hard-stop-pause'), 'utf8')), 0);
    await setSettings({ hardStopEnabled: false, hardStopSessionUsd: undefined, monthlyBudgetUsd: undefined });
  });

  await t.test('P4-1/P4-3: the refresh repairs limits a 0.5.x window loosened; a price of 0 keeps them', async () => {
    const file = lifecycle.hookPaths(home).config;
    const day = () => (/^TOKEN_ALERT_HARD_STOP_DAY=(.*)$/m.exec(fs.readFileSync(file, 'utf8')) || [])[1];
    const put = (/** @type {number} */ n) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^TOKEN_ALERT_HARD_STOP_DAY=.*$/m, `TOKEN_ALERT_HARD_STOP_DAY=${n}`));
    await setSettings({ hardStopEnabled: true, hardStopDailyUsd: 20 });
    assert.equal(day(), '2000');
    for (const looser of [0, 5000]) {
      put(looser);
      await commands['copilotMeter.refresh']();
      assert.equal(day(), '2000', `${looser} is looser than the setting`);
    }
    await setSettings({ hardStopPromptUsd: 3 });
    const promptLimit = () => (/^TOKEN_ALERT_HARD_STOP_PROMPT=(.*)$/m.exec(fs.readFileSync(file, 'utf8')) || [])[1];
    assert.equal(promptLimit(), '300');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^TOKEN_ALERT_HARD_STOP_PROMPT=.*$/m, 'TOKEN_ALERT_HARD_STOP_PROMPT=0'));
    await commands['copilotMeter.refresh']();
    assert.equal(promptLimit(), '300', 'the prompt limit is repaired too');
    await setSettings({ hardStopPromptUsd: undefined });
    put(1500);
    await commands['copilotMeter.refresh']();
    assert.equal(day(), '1500', 'a stricter limit of another editor is left alone');
    // A pause that was not set in VS Code, as an agent could write it.
    const pause = () => (/^TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=(.*)$/m.exec(fs.readFileSync(file, 'utf8')) || [])[1];
    const honest = pause();
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=.*$/m, 'TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=9999999999'));
    logged.length = 0;
    await commands['copilotMeter.refresh']();
    assert.equal(pause(), honest, 'the forged pause is gone');
    assert.ok(logged.some((m) => /^warn .*matches the settings again/.test(m)), logged.join('\n'));
    await setSettings({ usdPerCredit: 0 });
    assert.equal(day(), '2000');
    await setSettings({ usdPerCredit: undefined, hardStopEnabled: false, hardStopDailyUsd: undefined });
  });

  await t.test('P4-13: a limit reset in VS Code Settings does not bring the 0.5.x limit back', async () => {
    const day = () => (/^TOKEN_ALERT_HARD_STOP_DAY=(.*)$/m.exec(fs.readFileSync(lifecycle.hookPaths(home).config, 'utf8')) || [])[1];
    // Earlier subtests copied this key; without an old value that is forgotten.
    await setSettings({ hardStopDailyCredits: undefined, hardStopDailyUsd: undefined });
    await setSettings({ hardStopEnabled: true, hardStopDailyCredits: 2000, hardStopDailyUsd: undefined });
    assert.equal(day(), '2000', 'not copied yet: the old limit applies');
    await setSettings({ hardStopDailyUsd: 20 });
    assert.deepEqual(state.get('copiedSettings'), ['hardStopDailyCredits']);
    await setSettings({ hardStopDailyUsd: -1 });
    assert.equal(day(), '2000', 'an invalid value does not lift the limit');
    // Typing 0 in the Settings editor removes the key.
    await setSettings({ hardStopDailyUsd: undefined });
    assert.equal(day(), '0');
    await commands['copilotMeter.refresh']();
    assert.equal(day(), '0');
    await setSettings({ hardStopEnabled: false, hardStopDailyCredits: undefined });
    assert.deepEqual(state.get('copiedSettings'), [], 'forgotten with the old value');
  });

  await t.test('system notifications are off by default; the hook\'s messages show in VS Code', async () => {
    const paths = lifecycle.hookPaths(home);
    await setSettings({ hookSessionSummary: true });
    assert.match(fs.readFileSync(paths.config, 'utf8'), /^TOKEN_ALERT_SYSTEM_ALERTS=0$/m);
    /** @type {string[]} */
    const shown = [];
    const { showInformationMessage, showWarningMessage } = vscode.window;
    vscode.window.showInformationMessage = async (/** @type {any[]} */ ...a) => { shown.push(`info ${a[0]}`); return undefined; };
    vscode.window.showWarningMessage = async (/** @type {any[]} */ ...a) => { shown.push(`warn ${a[0]}`); return undefined; };
    const at = Math.floor(Date.now() / 1000);
    for (const kind of ['session-end', 'hard-stop']) fs.writeFileSync(path.join(paths.state, `vscode-notice-${kind}.json`), JSON.stringify({ at, kind, text: `T ${kind}` }));
    await commands['copilotMeter.refresh']();
    await commands['copilotMeter.refresh']();
    assert.deepEqual(shown.filter((s) => / T /.test(s)).sort(), ['info Copilot Meter: T session-end', 'warn Copilot Meter: T hard-stop']);
    Object.assign(vscode.window, { showInformationMessage, showWarningMessage });
    await setSettings({ hookSystemAlerts: true });
    assert.match(fs.readFileSync(paths.config, 'utf8'), /^TOKEN_ALERT_SYSTEM_ALERTS=1$/m);
    await setSettings({ hookSystemAlerts: undefined, hookSessionSummary: undefined });
  });

  await t.test('VS Code Chat counts toward the budget and reaches the hook', async () => {
    const paths = lifecycle.hookPaths(home);
    nextSummary = summary({ chatMonthCredits: 50, chatDayCredits: 30 });
    await commands['copilotMeter.refresh']();
    assert.equal(item().text, '$10.00');
    assert.match(item().tooltip.value, /Local chat \| \$0\.50/);
    const env = () => fs.readFileSync(paths.config, 'utf8');
    assert.match(env(), /^TOKEN_ALERT_CHAT_MONTH=50$/m);
    await setSettings({ workdays: 20 });
    assert.match(env(), /^TOKEN_ALERT_WORKDAYS=20$/m);
    assert.match(env(), /^TOKEN_ALERT_CHAT_DAY=30$/m, 'a settings change keeps the chat values');
    nextSummary = summary({ chatMonthCredits: 40, chatDayCredits: 30 });
    await setSettings({ workdays: undefined, billingCycleStartDay: 15 });
    assert.match(env(), /^TOKEN_ALERT_CHAT_MONTH=40$/m, 'a new billing month may hold less');
    nextSummary = summary();
    await setSettings({ billingCycleStartDay: undefined });
  });

  await t.test('HS-7: sessions kept only as events.jsonl reach the hook, and are not added to the budget twice', async () => {
    const value = (/** @type {string} */ k) => (new RegExp(`^TOKEN_ALERT_CHAT_${k}=(.*)$`, 'm').exec(fs.readFileSync(lifecycle.hookPaths(home).config, 'utf8')) || [])[1];
    const before = { month: Number(value('MONTH')), day: Number(value('DAY')) };
    nextSummary = summary({ chatMonthCredits: before.month + 100, chatDayCredits: before.day + 100, importedMonthCredits: 20, importedDayCredits: 10 });
    await commands['copilotMeter.refresh']();
    assert.deepEqual([value('MONTH'), value('DAY')], [String(before.month + 120), String(before.day + 110)]);
    assert.equal(item().text, `$${((num(summary().monthCredits) + before.month + 100) / 100).toFixed(2)}`);
    nextSummary = summary();
    await commands['copilotMeter.refresh']();
  });

  await t.test('HS-2: chat reaches the hook without a Copilot CLI store and when the store cannot be read', async () => {
    const chatDay = () => (/^TOKEN_ALERT_CHAT_DAY=(.*)$/m.exec(fs.readFileSync(lifecycle.hookPaths(home).config, 'utf8')) || [])[1];
    fs.renameSync(db, `${db}.away`);
    nextSummary = summary({ chatMonthCredits: 5000, chatDayCredits: 5000 });
    await commands['copilotMeter.refresh']();
    assert.equal(chatDay(), '5000');
    fs.renameSync(`${db}.away`, db);
    failWith = new Error('no such column: model');
    nextSummary = summary({ chatMonthCredits: 6000, chatDayCredits: 6000 });
    await commands['copilotMeter.refresh']();
    failWith = null;
    assert.equal(chatDay(), '6000');
  });

  await t.test('review 1: when the usage cannot be read, the stop lamp no longer says armed and the hook is heard', async () => {
    const paths = lifecycle.hookPaths(home);
    nextSummary = summary();
    await setSettings({ hardStopEnabled: true, hardStopDailyUsd: 100 });
    assert.match(lamp('stop').tooltip, /^Hard stops are armed/);
    const at = Math.floor(Date.now() / 1000);
    fs.rmSync(path.join(paths.state, 'last-ok'), { force: true });
    fs.writeFileSync(path.join(paths.state, 'vscode-notice-not-enforced.json'), JSON.stringify({ at, kind: 'not-enforced', text: 'Hard stops are not enforced.' }));
    warnings.length = 0;
    failWith = new Error('no such column: model');
    await commands['copilotMeter.refresh']();
    assert.match(lamp('stop').tooltip, /Warning: The usage cannot be read, so Copilot may be blocked until it can be read again/);
    assert.equal(lamp('stop').color.id, 'charts.yellow');
    assert.equal(warnings.filter((w) => /Hard stops are not enforced/.test(w.m)).length, 1);
    // The hook failed as well. It blocks then, unless that is turned off.
    fs.writeFileSync(path.join(paths.state, 'last-error'), `${at}\n`);
    await commands['copilotMeter.refresh']();
    assert.match(lamp('stop').tooltip, /^Hard stops are armed.*Warning: Copilot may be blocked until the usage can be read again\. The hook could not check usage/);
    await setSettings({ hardStopFailClosed: false });
    assert.match(lamp('stop').tooltip, /^Hard stops are not enforced: The hook could not check usage/);
    await setSettings({ hardStopFailClosed: undefined });
    fs.rmSync(path.join(paths.state, 'last-error'));
    failWith = null;
    await commands['copilotMeter.refresh']();
    assert.match(lamp('stop').tooltip, /^Hard stops are armed/);
    await setSettings({ hardStopEnabled: false, hardStopDailyUsd: undefined });
  });

  await t.test('review 3: without a Copilot CLI store the cost of Local chats has an amount, lamps and alerts', async () => {
    fs.renameSync(db, `${db}.away`);
    nextSummary = summary({ chatMonthCredits: 5000, chatDayCredits: 5000 });
    await setSettings({ hardStopEnabled: true, hardStopDailyUsd: 1 });
    assert.equal(item().text, '$50.00');
    assert.match(lamp('stop').tooltip, /^Hard stop reached \(daily\)/);
    nextSummary = summary();
    await commands['copilotMeter.refresh']();
    assert.match(item().text, /Set up/, 'no usage at all');
    assert.equal(lamp('stop').visible, false);
    fs.renameSync(`${db}.away`, db);
    await setSettings({ hardStopEnabled: false, hardStopDailyUsd: undefined });
  });

  await t.test('review 6: chat files that stay unreadable are reported by the lamp', async () => {
    await setSettings({ hardStopEnabled: true, hardStopDailyUsd: 100 });
    chatUnread = 1;
    await commands['copilotMeter.refresh']();
    assert.match(lamp('stop').tooltip, /^Hard stops are armed[^]*as of/, 'one read can hit a write in progress');
    for (let n = 0; n < 2; n++) await commands['copilotMeter.refresh']();
    assert.match(lamp('stop').tooltip, /Warning: Some Local chat files cannot be read/);
    chatUnread = 0;
    await setSettings({ hardStopEnabled: false, hardStopDailyUsd: undefined });
    assert.doesNotMatch(lamp('stop').tooltip, /cannot be read/);
  });

  await t.test('review 11: chat figures of an earlier day are not counted as today\'s', async () => {
    nextSummary = summary({ chatMonthCredits: 700, chatDayCredits: 700 });
    chatAt = Date.now() - 24 * 3600 * 1000;
    await setSettings({ statusBarPeriod: 'day' });
    chatAt = 0;
    chatFails = new Error('still failing');
    await commands['copilotMeter.refresh']();
    chatFails = null;
    assert.equal(item().text, '$1.20');
    nextSummary = summary();
    await setSettings({ statusBarPeriod: undefined });
  });

  await t.test('HS-9: turning importHistory off takes chat out of the limits at once', async () => {
    const file = lifecycle.hookPaths(home).config;
    fs.writeFileSync(path.join(storage, 'chat-spend.json'), '{}');
    await setSettings({ importHistory: false });
    assert.match(fs.readFileSync(file, 'utf8'), /^TOKEN_ALERT_CHAT_MONTH=0\nTOKEN_ALERT_CHAT_DAY=0$/m);
    assert.equal(fs.existsSync(path.join(storage, 'chat-spend.json')), false);
    assert.equal(item().text, '$9.50');
    // Review 8: amounts left by an earlier start of VS Code do not come back either.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^TOKEN_ALERT_CHAT_MONTH=.*$/m, 'TOKEN_ALERT_CHAT_MONTH=5000'));
    await setSettings({ workdays: 20 });
    assert.match(fs.readFileSync(file, 'utf8'), /^TOKEN_ALERT_CHAT_MONTH=0$/m);
    nextSummary = summary();
    await setSettings({ importHistory: undefined, workdays: undefined });
  });

  await t.test('an "Allow" is compared with totals that include VS Code Chat, and the lamp tells the age of the chat cost', async () => {
    const stateDir = lifecycle.hookPaths(home).state;
    fs.mkdirSync(stateDir, { recursive: true });
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    fs.writeFileSync(path.join(stateDir, 'allow-day'), `${day}|300\n`);
    // An earlier subtest left a Stop for sess-1.
    const other = { lastSession: { ...summary().lastSession, id: 'sess-2' } };
    // 120 credits of Copilot CLI and 100, then 200, of chat; limit 200, lifted until 300.
    nextSummary = summary({ chatMonthCredits: 100, chatDayCredits: 100, ...other });
    await setSettings({ hardStopEnabled: true, hardStopDailyUsd: 2 });
    assert.match(lamp('stop').tooltip, /Hard stop reached \(daily, allowed until \$3\.00 today\)/);
    nextSummary = summary({ chatMonthCredits: 200, chatDayCredits: 200, ...other });
    await commands['copilotMeter.refresh']();
    assert.match(lamp('stop').tooltip, /Hard stop reached \(daily\): .*Local chat cost as of /);
    fs.rmSync(path.join(stateDir, 'allow-day'));
    nextSummary = summary(other);
    chatAt = Date.now() - 11 * 60 * 1000;
    await commands['copilotMeter.refresh']();
    chatAt = 0;
    chatFails = new Error('disk error');
    await commands['copilotMeter.refresh']();
    await commands['copilotMeter.refresh']();
    chatFails = null;
    assert.match(lamp('stop').tooltip, /Local chat cost could not be read since/);
    assert.equal(lamp('stop').color.id, 'charts.yellow');
    assert.equal(logged.filter((l) => /disk error/.test(l)).length, 1, 'logged once');
    nextSummary = summary();
    await setSettings({ hardStopEnabled: false, hardStopDailyUsd: undefined });
  });

  await t.test('HS-5: the refresh repairs a config.env written by a 0.5.x window', async () => {
    const file = lifecycle.hookPaths(home).config;
    const drop = (/** @type {RegExp} */ re, by = '') => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(re, by));
    drop(/^TOKEN_ALERT_SYSTEM_ALERTS=.*\n/m);
    await commands['copilotMeter.refresh']();
    assert.match(fs.readFileSync(file, 'utf8'), /^TOKEN_ALERT_SYSTEM_ALERTS=0$/m, 'also with hard stops off');
    await setSettings({ hardStopEnabled: true, hardStopAskToContinue: false });
    for (const [line, looser] of [['HARD_STOP=1', 'HARD_STOP=0'], ['HARD_STOP_ASK=0', 'HARD_STOP_ASK=1']]) {
      drop(new RegExp(`^TOKEN_ALERT_${line}$`, 'm'), `TOKEN_ALERT_${looser}`);
      await commands['copilotMeter.refresh']();
      assert.match(fs.readFileSync(file, 'utf8'), new RegExp(`^TOKEN_ALERT_${line}$`, 'm'));
    }
    await setSettings({ hardStopEnabled: false, hardStopAskToContinue: undefined });
    drop(/^TOKEN_ALERT_SYSTEM_ALERTS=0$/m, 'TOKEN_ALERT_SYSTEM_ALERTS=1');
    await commands['copilotMeter.refresh']();
    assert.match(fs.readFileSync(file, 'utf8'), /^TOKEN_ALERT_SYSTEM_ALERTS=1$/m, 'another editor\'s choice is left alone');
    await setSettings({});
  });

  await t.test('HS-6: an outdated hook is offered for update with hard stops off, unless system notifications are wanted', async () => {
    assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: lifecycle.ownRuntime() }).ok, true);
    const { script, nodeScript } = lifecycle.hookPaths(home);
    for (const f of [script, nodeScript]) if (fs.existsSync(f)) fs.appendFileSync(f, '\n');
    const offers = () => warnings.filter((w) => /hook is outdated/.test(w.m));
    warnings.length = 0;
    await setSettings({ hookSystemAlerts: true });
    assert.equal(offers().length, 0);
    await setSettings({ hookSystemAlerts: undefined });
    assert.equal(offers().length, 1);
    assert.match(offers()[0].m, /alerts may still appear as system notifications/);
    await setSettings({ hardStopEnabled: true });
    assert.match(offers()[1].m, /Local agent sessions may not be stopped or counted/);
    await setSettings({ hardStopEnabled: false });
    assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, runtime: lifecycle.ownRuntime() }).ok, true);
  });

  await t.test('HS-11: the stop lamp says when the workspace is not trusted', async () => {
    await setSettings({ hardStopEnabled: true });
    /** @type {any} */ (vscode.workspace).isTrusted = false;
    await commands['copilotMeter.refresh']();
    assert.match(lamp('stop').tooltip, /not trusted, so Local agent sessions do not run the hook/);
    delete /** @type {any} */ (vscode.workspace).isTrusted;
    await setSettings({ hardStopEnabled: false });
  });

  await t.test('a hard-stop question is asked in VS Code and answered through the state folder', async () => {
    const paths = lifecycle.hookPaths(home);
    await setSettings({ hardStopEnabled: true, hardStopDailyUsd: 20 });
    const { showWarningMessage } = vscode.window;
    /** @type {any[]} */
    const asked = [];
    let click = true;
    vscode.window.showWarningMessage = async (/** @type {any[]} */ ...a) => { if (!a[1]?.modal) return undefined; asked.push(a); return click ? a[3] : undefined; };
    const at = Math.floor(Date.now() / 1000);
    const put = (/** @type {string} */ q) => fs.writeFileSync(path.join(paths.state, `vscode-ask-${q}.json`), JSON.stringify({ id: q, at, expires: at + 60, text: 'Daily limit reached', allow: 'Allow $20 more' }));
    const answerFile = (/** @type {string} */ q) => path.join(paths.state, `vscode-answer-${q}.json`);
    const answered = async (/** @type {string} */ q) => {
      for (const end = Date.now() + 10000; Date.now() < end && !fs.existsSync(answerFile(q));) await tick(50);
      return JSON.parse(fs.readFileSync(answerFile(q), 'utf8'));
    };
    const id = 'question-from-the-hook';
    put(id);
    assert.deepEqual(await answered(id), { id, answer: 'allow' });
    assert.equal(asked.length, 1);
    const [title, options, ...buttons] = asked[0];
    assert.deepEqual([title, options.modal], ['Copilot Meter: hard stop', true]);
    assert.match(options.detail, /^Daily limit reached\n\nNo answer by .+ stops Copilot\.$/);
    assert.deepEqual(buttons, [{ title: 'Stop' }, { title: 'Allow $20 more' }], 'Stop is the default button, so Enter does not continue');
    assert.ok(Date.now() / 1000 - Number(fs.readFileSync(path.join(paths.state, 'vscode-alive'), 'utf8')) < 30);
    click = false;
    put('question-that-is-closed');
    assert.equal((await answered('question-that-is-closed')).answer, 'stop', 'closing it is Stop');
    // With system notifications on the hook asks itself, so nothing here may tell it to wait.
    await setSettings({ hookSystemAlerts: true });
    fs.rmSync(path.join(paths.state, 'vscode-alive'));
    put('question-for-the-system');
    await tick(2500);
    assert.equal(asked.length, 2);
    assert.equal(fs.existsSync(path.join(paths.state, 'vscode-alive')), false);
    vscode.window.showWarningMessage = showWarningMessage;
    await setSettings({ hookSystemAlerts: undefined, hardStopEnabled: false, hardStopDailyUsd: undefined });
  });

  await t.test('the stop lamp says when chat.useHooks is off', async () => {
    assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, ...(process.platform === 'win32' ? { runtime: lifecycle.ownRuntime() } : { platform: 'darwin' }) }).ok, true);
    await setSettings({ hardStopEnabled: true });
    settings.useHooks = false;
    await commands['copilotMeter.refresh']();
    assert.match(lamp('stop').tooltip, /chat\.useHooks is off, so agent sessions in VS Code do not run the hook/);
    delete settings.useHooks;
    await commands['copilotMeter.refresh']();
    assert.doesNotMatch(lamp('stop').tooltip, /useHooks/);
    await setSettings({ hardStopEnabled: false });
  });

  await t.test('WIN-8: a hook problem in a WSL home is explained without an install offer', async () => {
    const isWslHome = lifecycle.isWslHome;
    await setSettings({ hardStopEnabled: true });
    lifecycle.uninstallHook({ copilotHome: home });
    try {
      warnings.length = 0;
      lifecycle.isWslHome = () => true;
      await commands['copilotMeter.refresh']();
      assert.equal(warnings.some((x) => /nothing enforces them/.test(x.m)), false);
      lifecycle.isWslHome = isWslHome;
      await commands['copilotMeter.refresh']();
      assert.equal(warnings.some((x) => /nothing enforces them/.test(x.m)), true, 'offered for any other home');
    } finally {
      lifecycle.isWslHome = isWslHome;
      await setSettings({ hardStopEnabled: false });
    }
  });

  /** Makes the next call of a stubbed function wait; `release` lets it go on with its result. */
  const hold = (/** @type {string} */ name, /** @type {(result: any) => any} */ change = (r) => r) => {
    const original = calls[name];
    let release = () => {};
    const gate = new Promise((r) => { release = () => r(undefined); });
    calls[name] = async (/** @type {any[]} */ ...args) => {
      calls[name] = original;
      const result = await original(...args);
      await gate;
      return change(result);
    };
    return release;
  };

  await t.test('a store changed during a history rebuild is imported next, and the old result is not shown', async () => {
    const other = tempDir();
    const otherDb = path.join(other, 'session-store.db');
    fs.writeFileSync(otherDb, '');
    historyCalls.length = 0;
    const release = hold('buildHistory', (r) => ({ ...r, cliCalls: 777 }));
    const first = commands['copilotMeter.rebuildHistory']();
    await tick();
    await setSettings({ dbPath: otherDb });
    assert.deepEqual(historyCalls.map((c) => c.dbPath), [db]);
    release();
    await first;
    await tick();
    assert.deepEqual(historyCalls.map((c) => c.dbPath), [db, otherDb]);
    await commands['copilotMeter.showDetails']();
    assert.doesNotMatch(panel.html, /777 older/);
    panel.dispose();
    await setSettings({ dbPath: '' });
  });

  await t.test('figures of the old source are cleared while the new one is being read', async () => {
    const release = hold('getSummary');
    const pending = setSettings({ importHistory: false });
    await tick();
    assert.equal(item().text, '$(sync~spin)');
    release();
    await pending;
    await tick();
    assert.notEqual(item().text, '$(sync~spin)');
    await setSettings({ importHistory: true });
  });

  await t.test('only the latest period is shown, and periods clicked past are not even read', async () => {
    await commands['copilotMeter.showDetails']();
    const release = hold('getDetails');
    panel.posted.length = 0;
    detailCalls.length = 0;
    const clicks = ['week', '30d', 'today'].map((value) => panel.receive({ type: 'period', value }));
    await tick();
    release();
    await Promise.all(clicks);
    assert.deepEqual(detailCalls.map((c) => c.period), ['week', 'today']);
    assert.equal(panel.posted.length, 1);
    assert.match(panel.posted[0].data, /aria-pressed="true" data-period="today"/);
    panel.dispose();
  });

  await t.test('text and sections turned off leave the panel at once, also while it is hidden', async () => {
    const details = calls.getDetails;
    calls.getDetails = async (/** @type {any[]} */ ...args) => {
      const d = await details(...args);
      return /** @type {any} */ (new Proxy(d, { get: (x, k) => (k === 'topPrompts' ? [{ sid: 's', turn: 0, calls: 1, credits: 1, prompt: 'SECRET-PROMPT' }] : x[k]) }));
    };
    try {
      await commands['copilotMeter.showDetails']();
      assert.match(panel.html, /SECRET-PROMPT/);
      assert.match(panel.html, /Local agent sessions in VS Code <span/);
      // VS Code restores a hidden panel from its last document.
      panel.visible = false;
      await setSettings({ hidePrompts: true });
      assert.doesNotMatch(panel.html, /SECRET-PROMPT/);
      panel.visible = true;
      await panel.receive({ type: 'ready' });
      assert.match(panel.posted.at(-1).data, /\(hidden · turn 0\)/);
      panel.dispose();

      await setSettings({ hidePrompts: undefined });
      for (const off of [{ hidePrompts: true }, { showVscodeChat: false }, { importHistory: false }]) {
        await commands['copilotMeter.showDetails']();
        const before = panel.html;
        const release = hold('getDetails');
        Object.assign(settings, off);
        configListener({ affectsConfiguration: () => true });
        assert.notEqual(panel.html, before, JSON.stringify(off));
        assert.doesNotMatch(panel.html, /SECRET-PROMPT/);
        release();
        await tick();
        assert.equal(panel.posted.at(-1).type, 'update');
        panel.dispose();
        await setSettings(Object.fromEntries(Object.keys(off).map((k) => [k, undefined])));
      }
    } finally {
      calls.getDetails = details;
    }
  });

  await t.test('a refresh asked for during another one is waited for; figures of old settings are dropped', async () => {
    const release = hold('getSummary', () => summary({ monthCredits: 11100 }));
    const first = commands['copilotMeter.refresh']();
    await tick();
    const second = commands['copilotMeter.refresh']();
    let done = false;
    second.then(() => { done = true; });
    await tick();
    assert.equal(done, false);
    release();
    await Promise.all([first, second]);
    assert.equal(item().text, '$9.50');

    const seen = /** @type {string[]} */ ([]);
    let text = item().text;
    Object.defineProperty(item(), 'text', { configurable: true, get: () => text, set: (v) => { text = v; seen.push(v); } });
    const late = hold('getSummary', () => summary({ monthCredits: 22200 }));
    commands['copilotMeter.refresh']();
    await tick();
    Object.assign(settings, { usdPerCredit: 0.02 });
    configListener({ affectsConfiguration: () => true });
    late();
    await tick(100);
    assert.deepEqual([...new Set(seen)], ['$19.00'], 'never the held figures at the new price');
    await setSettings({ usdPerCredit: undefined });
  });

  await t.test('Reset all applies the defaults once, also when one setting cannot be written', async () => {
    await setSettings({ topN: 50, hardStopEnabled: true });
    await commands['copilotMeter.showDetails']();
    const getConfiguration = vscode.workspace.getConfiguration;
    const { showWarningMessage, showErrorMessage } = vscode.window;
    const errors = /** @type {string[]} */ ([]);
    let reads = 0;
    vscode.workspace.getConfiguration = /** @type {any} */ (() => ({ ...getConfiguration(), update: async (/** @type {string} */ k, /** @type {any} */ v) => {
      if (k === 'topN') throw new Error('read-only settings');
      settings[k] = v;
      configListener({ affectsConfiguration: () => true });
    } }));
    vscode.window.showWarningMessage = async () => /** @type {any} */ ('Reset all');
    vscode.window.showErrorMessage = /** @type {any} */ (async (/** @type {string} */ m) => { errors.push(m); return undefined; });
    const { getSummary } = calls;
    calls.getSummary = async (/** @type {any[]} */ ...args) => { reads++; return getSummary(...args); };
    try {
      await panel.receive({ type: 'resetSettings' });
      await tick(100);
      assert.equal(settings.hardStopEnabled, undefined);
      assert.ok(reads <= 3, `${reads} reads of the usage`);
      assert.deepEqual(errors.map((m) => /could not be reset: topN/.test(m)), [true]);
      assert.match(lamp('stop').accessibilityInformation.label, /hard stop lamp, off/);
    } finally {
      Object.assign(vscode.window, { showWarningMessage, showErrorMessage });
      vscode.workspace.getConfiguration = getConfiguration;
      calls.getSummary = getSummary;
      panel.dispose();
      await setSettings({ topN: undefined });
    }
  });

  await t.test('after the extension is disposed nothing more is read or shown', async () => {
    await commands['copilotMeter.showDetails']();
    let closed = false;
    panel.onDidDispose(() => { closed = true; });
    const release = hold('getSummary', () => summary({ monthCredits: 33300 }));
    const releaseBuild = hold('buildHistory');
    const pending = [commands['copilotMeter.refresh'](), commands['copilotMeter.rebuildHistory']()];
    await tick();
    const before = item().text;
    for (const s of context.subscriptions) s.dispose();
    const reads = summaryHistory.length;
    release();
    releaseBuild();
    await Promise.all(pending);
    await tick();
    assert.equal(closed, true);
    assert.equal(item().text, before);
    assert.equal(summaryHistory.length, reads);
  });
});
