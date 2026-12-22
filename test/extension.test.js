'use strict';

// Wiring of extension.js against a stub of the `vscode` module and stubbed queries.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const fs = require('fs');
const path = require('path');
const { ROOT, tempDir } = require('./helpers');

const SKIP = process.platform === 'darwin' ? false : 'the extension activates on macOS only';

const home = tempDir();
const storage = path.join(home, 'storage');
const db = path.join(home, 'session-store.db');
process.env.COPILOT_HOME = home;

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
    createOutputChannel: () => ({ info: (/** @type {string} */ m) => logged.push(`info ${m}`), error: (/** @type {string} */ m) => logged.push(`error ${m}`), show() {}, dispose() {} }),
    showWarningMessage: async (/** @type {string} */ m, /** @type {any[]} */ ...choices) => { warnings.push({ m, choices }); return undefined; },
    showInformationMessage: async () => undefined,
    showErrorMessage: async () => undefined,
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
    getConfiguration: () => ({ inspect: (/** @type {string} */ k) => ({ globalValue: settings[k] }), update: async (/** @type {string} */ k, /** @type {any} */ v) => { settings[k] = v; } }),
    onDidChangeConfiguration: (/** @type {Function} */ f) => { configListener = f; return { dispose() {} }; },
  },
  commands: { registerCommand: (/** @type {string} */ n, /** @type {Function} */ f) => { commands[n] = f; return { dispose() {} }; }, executeCommand: async () => {} },
};

const load = /** @type {any} */ (Module)._load;
/** @type {any} */ (Module)._load = function (/** @type {string} */ req, /** @type {any[]} */ ...rest) { return req === 'vscode' ? vscode : load.call(this, req, ...rest); };

const usage = require('../usage');
const historyModule = require('../history');
const lifecycle = require('../hook-lifecycle');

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

test('extension wiring', { skip: SKIP }, async (t) => {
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
    const r = lifecycle.installHook({ root: ROOT, copilotHome: home, platform: 'darwin', requiredBins: [] });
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
    assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, platform: 'darwin', requiredBins: [] }).ok, true);
    fs.rmSync(lifecycle.hookPaths(home).script);
    warnings.length = 0;
    await commands['copilotMeter.refresh']();
    const w = warnings.find((x) => /cannot start/.test(x.m));
    assert.ok(w, 'a warning is shown');
    assert.match(w.m, /blocks every tool call/);
    assert.deepEqual(w.choices, ['Install hook again', 'Remove hook', 'Later']);
    assert.equal(lifecycle.installHook({ root: ROOT, copilotHome: home, platform: 'darwin', requiredBins: [] }).ok, true);
  });

  for (const s of context.subscriptions) s.dispose();
});
