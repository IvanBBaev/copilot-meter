'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

function fixture() {
  const commands = new Map();
  /** @type {Map<string, unknown>} */
  const config = new Map([['importHistory', false]]);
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
      getConfiguration: () => ({ get: (/** @type {string} */ key, /** @type {unknown} */ fallback) => config.get(key) ?? fallback }),
      onDidChangeConfiguration(/** @type {Function} */ listener) { commands.set('configuration', listener); },
    },
    window: {
      createStatusBarItem: () => ({ show() {}, hide() {} }),
      createWebviewPanel: () => ({ webview, onDidDispose() {} }),
      onDidChangeWindowState() {},
    },
  };
  const usage = {
    ...require('../usage'),
    insights: () => [],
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
    process: { platform: 'darwin', env: {} }, setInterval() {}, setTimeout() {}, clearInterval() {},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension'), 'utf8'), sandbox);
  sandbox.module.exports.activate({ subscriptions: [], globalStorageUri: { fsPath: '/fixture' }, globalState: new Map() });

  return { commands, config, pending, webview };
}

/** @param {Record<string, unknown>} [overrides] */
async function renderDetails(overrides = {}) {
  const { commands, pending, webview } = fixture();
  const opened = commands.get('copilotMeter.showDetails')();
  pending[0].resolve({
    period: 'month', totals: {}, percentiles: {}, vscode: {}, refs: [], files: [],
    byTokenType: [], byInitiator: [], byEffort: [], byModel: [], byContext: [], byFinish: [],
    byRepo: [], topSessions: [], topPrompts: [], hourly: [], weekday: [], daily: [], weekly: [], monthly: [],
    ...overrides,
  });
  await opened;
  assert.match(webview.html, /<!DOCTYPE html>/);
  return webview.html;
}

test('period cost and both premium request sections retain fractional amounts', async () => {
  const html = await renderDetails({
    totals: { credits: 0.05, premiumRequests: 0.25 },
    byModel: [{ model: 'sample', multiplier: 0.25 }],
    vscode: {
      totals: { requests: 1, premiumRequests: 0.125 },
      byModel: [{ model: 'sample', multiplier: 0.125 }], byWorkspace: [], daily: [],
    },
  });
  assert.ok(html.includes('>0.05 credits</div>'));
  for (const amount of ['0.25', '0.125']) {
    assert.ok(html.includes('Premium requests</div><div class="v">' + amount + '</div>'));
    assert.ok(html.includes('>×' + amount + '</td>'));
  }
});

test('missing timing samples stay distinct from measured zero durations', async () => {
  const html = await renderDetails({
    totals: { avgDurationMs: null, avgTtftMs: 0 },
    percentiles: { durationP50: null, durationP95: null, ttftP95: 0 },
    topPrompts: [{ prompt: 'Undated prompt', calls: 1, firstAt: null, lastAt: null }],
    vscode: { totals: { requests: 1, avgElapsedMs: null }, byModel: [], byWorkspace: [], daily: [] },
  });
  assert.ok(html.includes('Latency</div><div class="v">—</div><div class="s">p50 — · p95 —'));
  assert.ok(html.includes('Time to first token</div><div class="v">0 ms</div>'));
  assert.ok(html.includes('Avg response time</div><div class="v">—</div>'));
  assert.ok(html.includes('Undated prompt</td><td></td><td class="n">1</td><td>—</td>'));
});

test('numeric controls require explicit values and accept their defaults', async () => {
  const html = await renderDetails();
  for (const def of require('../settings').SETTINGS.filter((item) => item.type === 'number')) {
    const tag = html.match(new RegExp('<input type="number" id="set-' + def.key + '"[^>]*>'))?.[0];
    assert.ok(tag, def.key);
    const step = tag.match(/step="([^"]+)"/)?.[1];
    if (step !== 'any') {
      const count = (def.default - (def.min ?? def.default)) / Number(step);
      assert.ok(Math.abs(count - Math.round(count)) < 1e-8, def.key);
    }
    assert.match(tag, /\brequired\b/, def.key);
  }
});

test('only the latest details request can render a result or error', async () => {
  const { commands, pending, webview } = fixture();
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

for (const [key, value] of Object.entries({ hidePrompts: true, dbPath: '/fixture/other.db' })) {
  test(`changing ${key} clears visible prompts before a slow refresh`, async () => {
    const { commands, config, pending, webview } = fixture();
    const previous = commands.get('copilotMeter.showDetails')();
    webview.html = '<p>Previous prompt</p>';
    config.set(key, value);
    commands.get('configuration')({ affectsConfiguration: () => true });
    assert.equal(pending.length, 2);
    assert.doesNotMatch(webview.html, /Previous prompt/);
    pending[0].reject('Previous prompt');
    await previous;
    assert.doesNotMatch(webview.html, /Previous prompt/);
    pending[1].reject('Store unavailable');
  });
}
