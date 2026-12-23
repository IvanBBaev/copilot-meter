'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

test('only the latest details request can render a result or error', async () => {
  const commands = new Map();
  /** @type {Array<{period: string, resolve: (value: unknown) => void, reject: (error: string) => void}>} */
  const pending = [];
  const webview = {
    html: '',
    onDidReceiveMessage(/** @type {Function} */ listener) { commands.set('message', listener); },
  };
  const vscode = {
    ThemeColor: class {}, StatusBarAlignment: {}, ViewColumn: {},
    commands: { registerCommand: commands.set.bind(commands) },
    workspace: {
      getConfiguration: () => ({ get: (/** @type {string} */ key, /** @type {unknown} */ fallback) => fallback }),
      onDidChangeConfiguration() {},
    },
    window: {
      createStatusBarItem: () => ({ show() {}, hide() {} }),
      createWebviewPanel: () => ({ webview, onDidDispose() {} }),
      onDidChangeWindowState() {},
    },
  };
  const usage = {
    PERIOD_LABELS: require('../usage').PERIOD_LABELS,
    getSummary: async () => ({}),
    getDetails: (/** @type {string} */ db, /** @type {string} */ period) =>
      new Promise((resolve, reject) => pending.push({ period, resolve, reject })),
  };
  // Exercise the extension's message handler without starting VS Code or touching a store.
  const modules = new Map(Object.entries({
    vscode, './usage': usage, './history': {}, './settings': require('../settings'),
    fs: { existsSync: () => false }, path: require('node:path'), os: { homedir: () => '/fixture' },
  }));
  const sandbox = {
    module: { exports: /** @type {any} */ ({}) }, require: modules.get.bind(modules),
    process: { platform: 'darwin', env: {} }, setInterval() {}, setTimeout() {},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension'), 'utf8'), sandbox);
  sandbox.module.exports.activate({ subscriptions: [], globalStorageUri: { fsPath: '/fixture' }, globalState: new Map() });

  const previous = commands.get('copilotMeter.showDetails')();
  const changed = commands.get('message')({ type: 'period', value: 'today' });
  const latest = commands.get('message')({ type: 'refresh' });
  assert.deepEqual(pending.map((query) => query.period), ['month', 'today', 'today']);
  pending[2].reject('Today failed');
  await latest;
  assert.match(webview.html, /Today failed/);
  pending[1].resolve({});
  await changed;
  assert.match(webview.html, /Today failed/);
  pending[0].reject('Month failed');
  await previous;
  assert.match(webview.html, /Today failed/);
});
