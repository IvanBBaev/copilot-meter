'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

/** @param {Record<string, unknown>} [settings] @param {Record<string, unknown>} [summary] */
function fixture(settings = {}, summary = undefined, getSummary = async () => summary ?? {}) {
  /** @type {string[]} */
  const warnings = [];
  const state = new Map();
  const globalState = {
    get: (/** @type {string} */ key, /** @type {unknown} */ fallback) => state.get(key) ?? fallback,
    update: async (/** @type {string} */ key, /** @type {unknown} */ value) => { state.set(key, value); },
  };
  const commands = new Map();
  const items = new Map();
  /** @type {Map<Function, number>} */
  const timers = new Map();
  const schedule = (/** @type {Function} */ run, /** @type {number} */ delay) => {
    timers.set(run, delay);
    return run;
  };
  /** @type {Map<string, unknown>} */
  const config = new Map([['importHistory', false]]);
  for (const [key, value] of Object.entries(settings)) config.set(key, value);
  /** @type {Array<{period: string, includeChat?: boolean, isCurrent: () => boolean, resolve: (value: unknown) => void, reject: (error: string) => void}>} */
  const pending = [];
  const webview = {
    disposed: false,
    html: '',
    onDidReceiveMessage(/** @type {Function} */ listener) { commands.set('message', listener); },
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 }, ThemeColor: class {}, StatusBarAlignment: {}, ViewColumn: {},
    MarkdownString: class {
      value = '';
      appendMarkdown(/** @type {string} */ text) { this.value += text; }
    },
    commands: {
      registerCommand(/** @type {string} */ name, /** @type {Function} */ run) { commands.set(name, run); },
    },
    workspace: {
      getConfiguration: () => ({
        get: (/** @type {string} */ key, /** @type {unknown} */ fallback) => config.get(key) ?? fallback,
        update: async (/** @type {string} */ key, /** @type {unknown} */ value) => {
          if (value === undefined ? config.delete(key) : config.set(key, value)) {
            commands.get('configuration')({ affectsConfiguration: () => true });
          }
        },
      }),
      onDidChangeConfiguration(/** @type {Function} */ listener) { commands.set('configuration', listener); },
    },
    window: {
      async showWarningMessage(/** @type {string} */ text) { warnings.push(text); },
      createStatusBarItem(/** @type {string} */ id) {
        const item = { visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
        items.set(id, item);
        return item;
      },
      createWebviewPanel: () => ({
        webview, reveal() {},
        onDidDispose(/** @type {Function} */ listener) { commands.set('closePanel', listener); },
        dispose() { webview.disposed = true; },
      }),
      onDidChangeWindowState() {},
    },
  };
  const usage = {
    ...require('../usage'),
    insights: () => [],
    getSummary,
    getDetails: (/** @type {string} */ db, /** @type {string} */ period, /** @type {string} */ path,
      /** @type {{isCurrent: () => boolean, includeChat?: boolean}} */ opts) =>
      new Promise((resolve, reject) => pending.push({ period, includeChat: opts.includeChat, isCurrent: opts.isCurrent, resolve, reject })),
  };
  // Exercise the extension's message handler without starting VS Code or touching a store.
  const history = { buildHistory: async (/** @type {{dbPath: string}} */ _opts) => ({ cliCalls: 1, cliSessions: 1, vscodeRequests: 1, vscodeSessions: 1, builtAt: new Date().toISOString() }) };
  /** @type {Map<string, string>} */
  const hookFiles = new Map();
  const modules = new Map(Object.entries({
    vscode, './usage': usage, './history': { buildHistory: (/** @type {{dbPath: string}} */ opts) => history.buildHistory(opts) }, './settings': require('../settings'),
    fs: {
      existsSync: (/** @type {string} */ file) => !!summary && file.endsWith('session-store.db') || hookFiles.has(file),
      writeFileSync: hookFiles.set.bind(hookFiles),
    },
    'node:crypto': require('node:crypto'), path: require('node:path'), os: { homedir: () => '/fixture' },
  }));
  const sandbox = {
    module: { exports: /** @type {any} */ ({}) }, require: modules.get.bind(modules),
    process: { platform: 'darwin', env: {} }, setInterval: schedule, setTimeout: schedule,
    clearInterval: timers.delete.bind(timers), clearTimeout: timers.delete.bind(timers),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension'), 'utf8'), sandbox);
  /** @type {Array<{dispose(): void} | undefined>} */
  const subscriptions = [];
  sandbox.module.exports.activate({ subscriptions, globalStorageUri: { fsPath: '/fixture' }, globalState });

  return { hookFiles, history, warnings, state, commands, config, pending, webview, timers, subscriptions, items };
}

test('the hard-stop lamp describes the configured action and distinguishes an empty policy', async () => {
  const { commands, items, config } = fixture({ hardStopEnabled: true, hardStopDailyCredits: 1,
    hardStopAskToContinue: false }, { dayCredits: 1, monthCredits: 1 });
  const tip = () => items.get('copilotMeter.lamp.stop').tooltip;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.match(tip(), /daily.*block without asking/i);
  config.set('hardStopAskToContinue', true);
  commands.get('configuration')({ affectsConfiguration: () => true });
  await settle();
  assert.match(tip(), /daily.*ask whether to continue/i);
  config.set('hardStopDailyCredits', 0);
  commands.get('configuration')({ affectsConfiguration: () => true });
  await settle();
  assert.match(tip(), /no limits/i);
  config.set('hardStopMaxEffort', true);
  commands.get('configuration')({ affectsConfiguration: () => true });
  await settle();
  assert.match(tip(), /armed/i);
});

test('refresh repeats at the configured interval and rescheduling cancels the previous timer', () => {
  const { commands, config, timers } = fixture();
  const refresh = [...timers].find(([, delay]) => delay === 30000);
  assert.ok(refresh);
  timers.delete(refresh[0]);
  refresh[0]();
  assert.ok([...timers.values()].includes(30000));
  config.set('refreshSeconds', 45);
  commands.get('configuration')({ affectsConfiguration: () => true });
  assert.deepEqual([...timers.values()].sort((a, b) => a - b), [5000, 45000]);
});

test('long refresh intervals never overflow into a one-millisecond timer', () => {
  const month = 30 * 24 * 60;
  const { timers, subscriptions } = fixture({
    refreshSeconds: month * 60, importHistory: true, historyRebuildMinutes: month,
  });
  const max = 2147483647;
  assert.ok([...timers.values()].every((delay) => delay > 0 && delay <= max));
  const chunks = [...timers].filter(([, delay]) => delay === max);
  assert.equal(chunks.length, 2);
  for (const [run] of chunks) {
    timers.delete(run);
    run();
  }
  assert.deepEqual([...timers.values()].sort((a, b) => a - b), [5000, month * 60000 - max, month * 60000 - max]);
  for (const item of subscriptions) item?.dispose();
  assert.equal(timers.size, 0);
});

/** @param {Record<string, unknown>} [overrides] */
async function renderDetails(overrides = {}) {
  const { commands, pending, webview } = fixture();
  const opened = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData(overrides));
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

test('model multiplier averages flag missing user and chat measurements', async () => {
  const html = await renderDetails({
    byModel: [{ model: 'cli', calls: 5, multiplier: 0, missingMultipliers: 1 }],
    vscode: {
      totals: { requests: 3 },
      byModel: [{ model: 'chat', requests: 3, multiplier: 0.25, missingMultipliers: 2 }],
      byWorkspace: [], daily: [],
    },
  });
  assert.ok(html.includes('Avg user multiplier'));
  assert.ok(html.includes('>×0 · 1 missing</td>'));
  assert.ok(html.includes('>×0.25 · 2 missing</td>'));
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
  assert.deepEqual(pending.map(query => query.isCurrent()), [false, false, true]);
  pending[2].reject('Today failed');
  await latest;
  assert.equal(pending[2].isCurrent(), false);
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

for (const [key, value] of Object.entries({ dbPath: '/other/session-store.db', importHistory: false })) {
  test(`changing ${key} clears old spend and lamps before a slow summary completes`, async () => {
    const old = { monthCredits: 200, dayCredits: 200, lastSession: {
      id: 'one', model: 'PreviousModel', lastAt: new Date().toISOString(), calls: 1, credits: 200,
    } };
    /** @type {Array<(value: Record<string, unknown>) => void>} */
    const reads = [];
    const { commands, config, items } = fixture({
      monthlyBudget: 100, statusBarPeriod: 'month', statusBarLamps: true, importHistory: true,
    }, {}, () => new Promise(resolve => reads.push(resolve)));
    const settle = () => new Promise(resolve => setImmediate(resolve));
    reads[0](old);
    await settle();
    const cost = items.get('copilotMeter.cost');
    const live = items.get('copilotMeter.lamp.live');
    assert.match(cost.tooltip.value, /PreviousModel/);
    assert.ok(cost.backgroundColor);
    assert.equal(live.visible, true);
    const refresh = commands.get('copilotMeter.refresh')();
    config.set(key, value);
    commands.get('configuration')({ affectsConfiguration: () => true });
    assert.equal(cost.text, '$(sync~spin)');
    assert.equal(cost.tooltip, undefined);
    assert.equal(cost.backgroundColor, undefined);
    assert.equal(live.visible, false);
    reads[1](old);
    await settle();
    assert.equal(cost.tooltip, undefined);
    assert.equal(live.visible, false);
    reads[2]({ monthCredits: 1, dayCredits: 1 });
    await refresh;
    assert.equal(cost.text, '$0.01');
    assert.doesNotMatch(cost.tooltip.value, /PreviousModel/);
    assert.equal(live.visible, true);
  });
}

test('overlapping manual refreshes await a single fresh query after the current read', async () => {
  /** @type {Array<(value: Record<string, number>) => void>} */
  const reads = [];
  const { commands, items } = fixture({}, {}, () => new Promise(resolve => reads.push(resolve)));
  const refresh = commands.get('copilotMeter.refresh');
  let done = false;
  const requests = Promise.all([refresh(), refresh()]).then(() => { done = true; });
  assert.equal(reads.length, 1);
  reads[0]({ dayCredits: 1, monthCredits: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 2);
  assert.equal(done, false);
  const oldCost = items.get('copilotMeter.cost').text;
  reads[1]({ dayCredits: 20, monthCredits: 20 });
  await requests;
  assert.notEqual(items.get('copilotMeter.cost').text, oldCost);
  assert.equal(reads.length, 2);
});

test('a slow read skips timer ticks and disposal cancels queued refreshes', async () => {
  /** @type {Array<(value: Record<string, number>) => void>} */
  const reads = [];
  const { commands, items, timers, subscriptions } = fixture({}, {}, () => new Promise(resolve => reads.push(resolve)));
  const tick = [...timers].find(([, delay]) => delay === 30000);
  assert.ok(tick);
  tick[0]();
  reads[0]({ dayCredits: 1, monthCredits: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 1);
  const oldCost = items.get('copilotMeter.cost').text;
  const refresh = commands.get('copilotMeter.refresh');
  const requests = Promise.all([refresh(), refresh()]);
  for (const item of subscriptions) item?.dispose();
  reads[1]({ dayCredits: 20, monthCredits: 20 });
  await requests;
  assert.equal(reads.length, 2);
  assert.equal(items.get('copilotMeter.cost').text, oldCost);
});

test('budget and session warnings are independent per store, including when switching back', async () => {
  const { config, commands, warnings, state } = fixture({
    notifyThresholds: true, monthlyBudget: 100, warnOnMaxEffort: true, warnContextTokens: 10,
  }, { dayCredits: 10, monthCredits: 80, lastSession: {
    id: 'shared', effort: 'max', contextTokens: 20, lastAt: new Date().toISOString(),
  } });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.equal(warnings.length, 3);
  for (const store of ['/second/session-store.db', '', '/second/./session-store.db']) {
    config.set('dbPath', store);
    commands.get('configuration')({ affectsConfiguration: () => true });
    await settle();
    assert.equal(warnings.length, 6);
  }
  assert.doesNotMatch(JSON.stringify([...state]), /second|fixture|session-store/);
});

test('threshold warnings show the actual covered percent, not the threshold', async () => {
  const monthly = fixture({ notifyThresholds: true, monthlyBudget: 100, workdays: 20 }, { dayCredits: 1, monthCredits: 80 });
  const daily = fixture(
    { notifyThresholds: true, monthlyBudget: 100, workdays: 20 },
    { dayCredits: 8, monthCredits: 20, pricing: { day: 'partial', month: 'partial' } },
  );

  await new Promise((resolve) => setImmediate(resolve));

  assert.match(monthly.warnings[0], /^Copilot: 80% of the monthly AI credits used/);
  assert.match(daily.warnings[0], /^Copilot: at least 160% of today's budget used/);
});

test('a new monthly warning preserves the highest daily warning after a correction', async () => {
  const summary = { dayCredits: 10, monthCredits: 20 };
  const { commands, warnings } = fixture({ notifyThresholds: true, monthlyBudget: 100, workdays: 20 }, summary);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warnings.length, 1);
  summary.monthCredits = 60;
  summary.dayCredits = 1;
  await commands.get('copilotMeter.refresh')();
  assert.equal(warnings.length, 2);
  summary.dayCredits = 10;
  await commands.get('copilotMeter.refresh')();
  assert.equal(warnings.length, 2);
});

test('cache rate distinguishes missing measurements from measured misses', async () => {
  const totals = { inputTokens: 180, cacheReadTokens: 341, cacheMeasuredInput: 150, cacheMeasuredReads: 30 };
  const rendered = async (/** @type {Record<string, unknown>} */ data) =>
    (await renderDetails({ totals: data })).match(/Cache hit rate<\/div><div class="v">([^<]+)/)?.[1];
  assert.match(await rendered(totals) ?? '', /^20(?:\.0)?%$/);
  assert.match(await rendered({ ...totals, cacheMeasuredReads: 0 }) ?? '', /^0(?:\.0)?%$/);
  assert.equal(await rendered({ cacheMeasuredInput: null, cacheMeasuredReads: null }), '—');
});

test('context tooltip, lamp and notification honor the same configured threshold', async () => {
  for (const [limit, count, warn] of /** @type {Array<[number, number|null, boolean]>} */ ([
    [0, 500000, false], [600000, 500000, false], [50000, 50000, true],
    [50000, 49999, false], [50000, null, false], [50000, 0, false],
  ])) {
    const { items, warnings } = fixture({ warnContextTokens: limit }, {
      lastSession: { id: 'one', lastAt: new Date().toISOString(), contextTokens: count },
    });
    await new Promise(resolve => setImmediate(resolve));
    const text = items.get('copilotMeter.cost').tooltip.value;
    assert.equal(text.includes('$(warning)'), warn, JSON.stringify({ limit, count }));
    assert.equal(items.get('copilotMeter.lamp.effort').tooltip.includes('context is'), warn);
    assert.equal(warnings.length, Number(warn));
    if (count === null) assert.match(text, /context —/);
    if (count === 0) assert.match(text, /context 0/);
  }
});

test('active hour cost excludes calls without matching duration and price', async () => {
  const totals = { credits: 600, totalDurationMs: 7200000, timedCredits: 100, pricedDurationMs: 3600000 };
  const rendered = async (/** @type {Record<string, unknown>} */ data) =>
    (await renderDetails({ totals: data })).match(/Cost per active hour<\/div><div class="v">([^<]+)/)?.[1];
  assert.equal(await rendered(totals), '$1.00');
  assert.equal(await rendered({ ...totals, timedCredits: 0 }), '$0.00');
  assert.equal(await rendered({ ...totals, pricedDurationMs: null, timedCredits: null }), '—');
});

test('tool rounds show measured averages and distinguish missing lists from empty ones', async () => {
  const render = (/** @type {number} */ toolRounds, /** @type {number} */ toolRoundSamples) =>
    renderDetails({ vscode: { totals: { requests: 3, toolRounds, toolRoundSamples },
      byModel: [], byWorkspace: [], daily: [] } });
  assert.ok((await render(3, 2)).includes('Tool rounds</div><div class="v">3</div><div class="s">1.5 per measured request'));
  assert.ok((await render(0, 0)).includes('Tool rounds</div><div class="v">—</div>'));
  assert.ok((await render(0, 1)).includes('Tool rounds</div><div class="v">0</div>'));
});

test('missing context and token counts display a dash while measured zero remains visible', async () => {
  const html = await renderDetails({
    totals: { calls: 1, inputTokens: null, outputTokens: 0, avgContext: null, maxContext: null },
    percentiles: { contextP50: null, contextP95: null },
    vscode: { totals: { requests: 1, promptTokens: null, avgPrompt: null, outputTokens: 0 },
      byModel: [], byWorkspace: [], daily: [] },
  });
  assert.ok(html.includes('Avg context</div><div class="v">—</div><div class="s">p50 — · p95 — · max —'));
  assert.ok(html.includes('Tokens in / out</div><div class="v">— / 0</div>'));
  assert.ok(html.includes('Prompt tokens</div><div class="v">—</div>'));
  assert.ok(html.includes('Output tokens</div><div class="v">0</div>'));
});

/** @param {Record<string, unknown>} [overrides] */
function detailsData(overrides = {}) {
  return {
    period: 'month', totals: {}, percentiles: {}, vscode: {}, refs: [], files: [],
    byTokenType: [], byInitiator: [], byEffort: [], byModel: [], byContext: [], byFinish: [],
    byRepo: [], topSessions: [], topPrompts: [], hourly: [], weekday: [], daily: [], weekly: [], monthly: [],
    ...overrides,
  };
}

test('disabled history offers no inactive rebuild button or pending import message', async () => {
  const html = await renderDetails();
  assert.doesNotMatch(html, /id="rebuild"|is being imported|session-state\/\*/);
  assert.match(html, /History import is disabled/);
  assert.match(html, /Enable history import to see VS Code Chat usage/);
  assert.doesNotMatch(html, /No VS Code Chat requests/);
});

test('hiding VS Code Chat also hides rebuilt chat counts and skips the breakdowns', async () => {
  const { commands, config, pending, webview } = fixture({ importHistory: true });
  await commands.get('copilotMeter.rebuildHistory')();
  const first = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await first;
  assert.ok(webview.html.includes('VS Code Chat requests from'));
  config.set('showVscodeChat', false);
  commands.get('configuration')({ affectsConfiguration: () => true });
  pending[1].resolve(detailsData());
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(webview.html.includes('older Copilot CLI calls'));
  assert.ok(!webview.html.includes('VS Code Chat requests from'));
  assert.equal(pending[1].includeChat, false);
});

test('failed history import leaves a retry available and clears the error after success', async () => {
  const { commands, pending, webview, history } = fixture({ importHistory: true });
  const opened = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await opened;
  const succeed = history.buildHistory;
  history.buildHistory = async () => { throw new Error('private fixture path'); };
  const retry = async () => {
    const action = commands.get('message')({ type: 'rebuild' });
    await new Promise(resolve => setImmediate(resolve));
    pending.at(-1)?.resolve(detailsData());
    await action;
  };
  await retry();
  assert.match(webview.html, /History import failed/);
  assert.match(webview.html, /id="rebuild"/);
  assert.doesNotMatch(webview.html, /private fixture path|is being imported/);
  history.buildHistory = succeed;
  await retry();
  assert.doesNotMatch(webview.html, /History import failed/);
  assert.match(webview.html, /rebuilt/);
});

test('chart bars stay empty for zero and missing data while retaining tiny positive values', async () => {
  const values = [1000, 0, null, 0.1];
  const html = await renderDetails({
    byModel: values.map(credits => ({ model: 'sample', credits })),
    vscode: { totals: { requests: 4 }, byWorkspace: [], daily: [],
      byModel: values.map(promptTokens => ({ model: 'sample', promptTokens })) },
  });
  const widths = Array.from(html.matchAll(/<td class="bar"[^>]*><span style="width:([\d.]+)%"/g), match => Number(match[1]));
  assert.deepEqual(widths, [100, 0, 0, 0.5, 100, 0, 0, 0.5]);
});

test('each chart scale is computed once per table even for long histories', async () => {
  let costReads = 0;
  let tokenReads = 0;
  const daily = Array.from({ length: 100 }, (_, i) => ({
    day: String(i), get credits() { costReads++; return i; },
  }));
  const chatDays = daily.map(({ day }) => ({
    day, get promptTokens() { tokenReads++; return Number(day); },
  }));
  await renderDetails({ daily, vscode: { totals: { requests: 100 }, daily: chatDays, byModel: [], byWorkspace: [] } });
  assert.ok(costReads < daily.length * 10, String(costReads));
  assert.ok(tokenReads < chatDays.length * 10, String(tokenReads));
});

test('the same spend keeps nano-credit precision in every period and session', async () => {
  const credits = 1.999999999;
  const { items, commands } = fixture({ monthlyBudget: 2, workdays: 1 }, {
    hourCredits: credits, dayCredits: credits, weekCredits: credits, monthCredits: credits,
    lastSession: { id: 'one', lastAt: new Date().toISOString(), credits, calls: 1, contextTokens: 10 },
  });
  await commands.get('copilotMeter.refresh')();
  const tip = items.get('copilotMeter.cost').tooltip.value;
  for (const period of ['Last hour', 'Today', 'Last 7 days', 'This month', 'Live session']) {
    assert.ok(tip.includes(period + ' | $0.02 | 1.999999999 |'), period);
  }
  const html = await renderDetails({ totals: { credits } });
  assert.ok(html.includes('>1.999999999 credits</div>'));
});

test('budget labels never announce the next whole percentage before it is reached', async () => {
  const { items, commands, pending, webview } = fixture({ monthlyBudget: 100, workdays: 20 },
    { monthCredits: 74.99, dayCredits: 4.999 });
  const opened = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await opened;
  assert.match(items.get('copilotMeter.lamp.budget').tooltip, /74% of the month.*99% of today/);
  const tip = items.get('copilotMeter.cost').tooltip.value;
  assert.match(tip, /99% of 5\/day/);
  assert.match(tip, /74% of 100/);
  assert.ok(webview.html.includes('99% of the 5-credit daily budget'));
  assert.ok(webview.html.includes('74.99 / 100 credits · 74%'));
});

test('partial day pricing marks only the daily budget percentages as lower bounds', async () => {
  const { items, commands, pending, webview } = fixture({ monthlyBudget: 100, workdays: 20 }, {
    monthCredits: 74.99, dayCredits: 4.999, pricing: { day: 'partial', month: 'complete' },
  });
  const opened = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await opened;
  const tip = items.get('copilotMeter.cost').tooltip.value;
  assert.match(tip, /\| Today \| [^|]+ \(partial\) \|/);
  assert.match(tip, /\| at least 99% of 5\/day \|/);
  assert.match(tip, /\| 74% of 100 \|/);
  assert.ok(!tip.includes('at least 74%'));
  assert.ok(webview.html.includes('at least 99% of the 5-credit daily budget'));
  assert.ok(webview.html.includes('74.99 / 100 credits · 74%'));
  assert.ok(!webview.html.includes('at least 74%'));
  assert.doesNotMatch(items.get('copilotMeter.lamp.budget').tooltip, /at least/);
});

test('partial month pricing marks only the monthly budget percentages as lower bounds', async () => {
  const { items, commands, pending, webview } = fixture({ monthlyBudget: 100, workdays: 20 }, {
    monthCredits: 74.99, dayCredits: 4.999, pricing: { day: 'complete', month: 'partial' },
  });
  const opened = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await opened;
  const tip = items.get('copilotMeter.cost').tooltip.value;
  assert.match(tip, /\| This month \| [^|]+ \(partial\) \|/);
  assert.match(tip, /\| at least 74% of 100 \|/);
  assert.match(tip, /\| 99% of 5\/day \|/);
  assert.ok(!tip.includes('at least 99%'));
  assert.ok(webview.html.includes('74.99 / 100 credits · at least 74%'));
  assert.ok(webview.html.includes('99% of the 5-credit daily budget'));
  assert.ok(!webview.html.includes('at least 99%'));
  assert.doesNotMatch(items.get('copilotMeter.lamp.budget').tooltip, /at least/);
});

test('premium requests distinguish unavailable pricing from a measured zero and flag partial totals', async () => {
  const html = await renderDetails({
    totals: { premiumRequests: null, missingMultipliers: 1 },
    vscode: { totals: { requests: 3, premiumRequests: 0, missingMultipliers: 2 }, byModel: [], byWorkspace: [], daily: [] },
  });
  assert.ok(html.includes('Premium requests</div><div class="v">—</div>'));
  assert.ok(html.includes('Premium requests</div><div class="v">0</div>'));
  assert.ok(html.includes('Partial total · 2 missing multipliers'));
});

test('unattributed spend stays in period totals without inflating prompt or session averages', async () => {
  const html = await renderDetails({ totals: {
    credits: 21, calls: 6, sessions: 1, sessionCredits: 10, prompts: 2,
    matchedPrompts: 1, promptCalls: 2, promptCredits: 5,
  } });
  assert.ok(html.includes('Cost</div><div class="v">$0.21</div>'));
  assert.ok(html.includes('Cost per session</div><div class="v">$0.10</div>'));
  assert.ok(html.includes('Cost per prompt</div><div class="v">$0.05</div>'));
  assert.ok(html.includes('2 calls per prompt · 1 matched'));
});

test('deactivation prevents a pending details query from repopulating the panel', async () => {
  const { commands, subscriptions, pending, webview } = fixture();
  const opened = commands.get('copilotMeter.showDetails')();
  for (const item of subscriptions) item?.dispose();
  pending[0].resolve(detailsData());
  await opened;
  assert.equal(webview.html.length, 0);
  assert.equal(webview.disposed, true);
});

for (const deactivate of [false, true]) {
  test(`a queued history rebuild after a store change ${deactivate ? 'stops on deactivation' : 'runs while active'}`, async () => {
    const { commands, config, history, subscriptions } = fixture({ importHistory: true });
    const build = history.buildHistory;
    let runs = 0;
    history.buildHistory = async (opts) => {
      runs++;
      return build(opts);
    };
    const first = commands.get('copilotMeter.rebuildHistory')();
    config.set('dbPath', '/other/session-store.db');
    commands.get('configuration')({ affectsConfiguration: () => true });
    if (deactivate) for (const item of subscriptions) item?.dispose();
    await first;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runs, deactivate ? 1 : 2);
  });
}

for (const key of ['showVscodeChat', 'importHistory']) {
  test(`turning off ${key} clears previously rendered workspace names before the next read`, async () => {
    const { commands, config, pending, webview } = fixture({ importHistory: true });
    const first = commands.get('copilotMeter.showDetails')();
    pending[0].resolve(detailsData({ vscode: {
      totals: { requests: 1 }, byWorkspace: [{ workspace: 'SampleWorkspace', requests: 1 }],
      byModel: [], daily: [],
    } }));
    await first;
    assert.match(webview.html, /SampleWorkspace/);
    config.set(key, false);
    commands.get('configuration')({ affectsConfiguration: () => true });
    assert.equal(pending.length, 2);
    assert.equal(webview.html.includes('SampleWorkspace'), false);
    pending[1].resolve(detailsData());
    await new Promise(resolve => setImmediate(resolve));
    assert.doesNotMatch(webview.html, /SampleWorkspace/);
  });
}

test('a pause stays with the original store during an asynchronous configuration change', async () => {
  const { commands, config, pending, hookFiles, state } = fixture({ dbPath: '/one/session-store.db' });
  for (const root of ['/one', '/two']) hookFiles.set(root + '/hooks/token-alert', '');
  const open = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await open;
  const change = (/** @type {string} */ root) => {
    config.set('dbPath', root + '/session-store.db');
    commands.get('configuration')({ affectsConfiguration: () => true });
  };
  const pause = commands.get('message')({ type: 'pauseHardStops', minutes: 60 });
  change('/two');
  await new Promise(resolve => setImmediate(resolve));
  for (const read of pending) read.resolve(detailsData());
  await pause;
  const written = (/** @type {string} */ root) => hookFiles.get(root + '/hooks/token-alert/config.env') ?? '';
  assert.match(written('/two'), /^TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=0$/m);
  assert.match(written('/one'), /^TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=[1-9]\d+$/m);
  change('/one');
  assert.match(written('/one'), /^TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=[1-9]\d+$/m);
  assert.ok([...state.keys()].every(key => !key.includes('/one')));
  pending.at(-1)?.resolve(detailsData());
});

test('a late pause cannot overwrite a shared hook directory after switching database files', async () => {
  const { commands, config, pending, hookFiles } = fixture({ dbPath: '/one/previous.db' });
  hookFiles.set('/one/hooks/token-alert', '');
  const open = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await open;
  const pause = commands.get('message')({ type: 'pauseHardStops', minutes: 60 });
  config.set('dbPath', '/one/current.db');
  commands.get('configuration')({ affectsConfiguration: () => true });
  await pause;
  assert.match(hookFiles.get('/one/hooks/token-alert/config.env') ?? '', /^TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=0$/m);
  pending.at(-1)?.resolve(detailsData());
});

test('a 24-hour pause shows the local expiry date in the lamp and settings', async () => {
  const { commands, items, pending, state, webview } = fixture({
    hardStopEnabled: true, hardStopDailyCredits: 1,
  }, { dayCredits: 1, monthCredits: 1 });
  const open = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await open;
  const pause = commands.get('message')({ type: 'pauseHardStops', minutes: 1440 });
  await new Promise(resolve => setImmediate(resolve));
  pending[1].resolve(detailsData());
  await pause;
  await commands.get('copilotMeter.refresh')();
  const key = [...state.keys()].find(k => k.endsWith('-hardStopPausedUntil'));
  const expiry = new Date(state.get(key) * 1000).toLocaleString();
  assert.ok(webview.html.includes('paused until ' + expiry));
  assert.ok(items.get('copilotMeter.lamp.stop').tooltip.includes('paused until ' + expiry));
});

test('a summary failure cancels queued breakdown reads for that panel', async () => {
  const { commands, pending, webview } = fixture({}, undefined, async () => {
    throw new Error('Summary unavailable');
  });
  await commands.get('copilotMeter.showDetails')();
  assert.match(webview.html, /Summary unavailable/);
  assert.equal(pending[0].isCurrent(), false);
  pending[0].resolve(detailsData());
});

test('each new details panel uses the current default while a reveal keeps the selected period', async () => {
  const { commands, config, pending } = fixture();
  const open = commands.get('copilotMeter.showDetails');
  config.set('defaultDetailsPeriod', 'week');
  commands.get('configuration')({ affectsConfiguration: () => true });
  const first = open();
  const changed = commands.get('message')({ type: 'period', value: 'today' });
  config.set('defaultDetailsPeriod', '30d');
  commands.get('configuration')({ affectsConfiguration: () => true });
  const reveal = open();
  commands.get('closePanel')();
  const reopened = open();
  assert.deepEqual(pending.map(read => read.period), ['week', 'today', 'today', 'today', '30d']);
  for (const read of pending) read.resolve(detailsData());
  await Promise.all([first, changed, reveal, reopened]);
});

test('partial cost uses priced calls and distinguishes unavailable spend from zero', async () => {
  const partial = await renderDetails({ totals: { calls: 4, pricedCalls: 2, credits: 2 } });
  assert.ok(partial.includes('Partial total · 2 of 4 calls priced'));
  assert.ok(partial.includes('$0.01 per priced call'));
  const unknown = await renderDetails({ totals: { calls: 1, pricedCalls: 0, credits: 0 } });
  assert.ok(unknown.includes('Cost</div><div class="v">—</div>'));
  assert.ok(unknown.includes('No costs recorded'));
  const free = await renderDetails({ totals: { calls: 1, pricedCalls: 1, credits: 0 } });
  assert.ok(free.includes('Cost</div><div class="v">$0.00</div>'));
});

test('detail rows keep missing prices distinct from zero and floor historical budget labels', async () => {
  const { commands, pending, webview } = fixture({ monthlyBudget: 100, workdays: 20 });
  const opened = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData({
    totals: { calls: 4, credits: 3 },
    byFinish: [{ finishReason: 'unpriced', calls: 1, credits: null }, { finishReason: 'free', calls: 1, credits: 0 }],
    daily: [{ day: 'day-one', credits: 4.999 }, { day: 'day-two', credits: null }],
    monthly: [{ month: 'month-one', credits: 74.99 }, { month: 'month-two', credits: null }],
    weekday: [{ weekday: 1, calls: 1, days: 1, credits: null }],
  }));
  await opened;
  const row = (/** @type {string} */ label) => webview.html.split('<tr>').find(s => s.startsWith('<td>' + label + '</td>'))?.split('</tr>')[0] ?? '';
  assert.match(row('day-one'), />99%<\/td>/);
  assert.match(row('month-one'), />74%<\/td>/);
  assert.match(row('free'), /\$0\.00.*0\.0%/);
  for (const label of ['unpriced', 'day-two', 'month-two', 'Monday']) {
    assert.match(row(label), /—<\/td><td class="n">—<\/td>/);
    assert.doesNotMatch(row(label), /\$0\.00|>0%|>0\.0%/);
  }
});

test('partial breakdowns show subtotals without full cost shares or context averages', async () => {
  const sample = { calls: 3, pricedCalls: 2, credits: 200 };
  const html = await renderDetails({
    totals: sample,
    byInitiator: [{ ...sample, initiator: 'user' }],
    byEffort: [{ ...sample, effort: 'max' }],
    byModel: [{ ...sample, model: 'sample' }],
    byFinish: [{ ...sample, finishReason: 'stop' }],
    byContext: [{ ...sample, bucket: 5, avgCredits: 100 }],
    byRepo: [{ ...sample, repo: 'sample' }],
    topPrompts: [{ ...sample, turn: 1, sid: 'sample' }],
  });
  const rows = html.split('<tr>').map(r => r.split('</tr>')[0]).filter(r => r.includes('partial cost'));
  assert.equal(rows.length, 7);
  for (const row of rows) {
    assert.ok(row.includes('$2.00 · partial cost (2 of 3 calls priced)'));
    assert.doesNotMatch(row, />100\.0%|\$1\.00/);
  }
});

test('renderDetails shows partial cost in chart tooltips', async () => {
  const html = await renderDetails({
    byModel: [{ model: 'demo', calls: 3, pricedCalls: 2, credits: 200 }],
    daily: [{ day: 'example-day', calls: 3, pricedCalls: 2, credits: 200 }],
  });

  assert.ok(html.includes('title="$2.00 · partial cost (2 of 3 calls priced)"'));
  assert.ok(html.includes('title="example-day · $2.00 · partial cost (2 of 3 calls priced)"'));
});

test('incomplete calendar costs cannot imply full daily averages or budget percentages', async () => {
  const sample = { calls: 3, pricedCalls: 2, credits: 200 };
  const html = await renderDetails({
    hourly: [{ ...sample, hour: 12 }],
    weekday: [{ ...sample, weekday: 1, days: 2 }],
    daily: [{ ...sample, day: 'partial-day' }],
    weekly: [{ ...sample, week: 'partial-week', fromDay: 'start' }],
    monthly: [{ ...sample, month: 'partial-month' }],
  });
  const partial = html.split('<tr>').map(r => r.split('</tr>')[0]).filter(r => r.includes('2 of 3 calls priced'));
  assert.equal(partial.length, 5);
  for (const row of partial) {
    assert.ok(row.includes('$2.00'));
    assert.doesNotMatch(row, /\$1\.00|>\d+%<\/td>/);
  }
});

test('period pricing coverage follows each window and hides unsupported forecasts', async () => {
  const { items, commands, pending, webview } = fixture({ statusBarPeriod: 'month', statusBarSecondPeriod: 'hour' }, {
    hourCredits: 0, dayCredits: 0, monthCredits: 1, weekCredits: 1,
    pricing: { month: 'partial', day: 'unknown', hour: 'unknown', week: 'partial' },
  });
  const opened = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await opened;
  const item = items.get('copilotMeter.cost');
  assert.equal(item.text, '— · $0.01 (partial)');
  assert.ok(item.tooltip.value.includes('| Today | — | — | No recorded prices |'));
  assert.ok(item.tooltip.value.includes('| Last 7 days | $0.01 (partial)'));
  assert.ok(webview.html.includes('Incomplete monthly pricing'));
  assert.ok(webview.html.includes('No recorded prices'));
});

test('partial session costs are labelled in the status bar, tooltip and session table', async () => {
  const lastSession = {
    id: 'one', lastAt: new Date().toISOString(), credits: 1, calls: 3, pricedCalls: 2, contextTokens: 10,
  };
  const { items, commands } = fixture({ statusBarPeriod: 'session' }, {
    dayCredits: 1, monthCredits: 1, lastSession,
  });
  await commands.get('copilotMeter.refresh')();
  const item = items.get('copilotMeter.cost');
  assert.equal(item.text, '$0.01 (partial)');
  assert.ok(item.tooltip.value.includes('2 of 3 calls priced'));
  const html = await renderDetails({ topSessions: [lastSession] });
  assert.ok(html.includes('2 of 3 calls priced'));
});

test('unpriced live sessions never borrow the monthly amount or imply zero spend', async () => {
  for (const credits of [null, 0]) {
    const { items, commands, config } = fixture({ statusBarPeriod: 'session' }, {
      dayCredits: 1, monthCredits: 100,
      lastSession: { id: 'one', lastAt: new Date().toISOString(), credits, calls: 1, contextTokens: 10 },
    });
    await commands.get('copilotMeter.refresh')();
    const item = items.get('copilotMeter.cost');
    const amount = credits === null ? '—' : '$0.00';
    assert.equal(item.text, amount);
    assert.ok(item.tooltip.value.includes('Live session | ' + amount + ' | ' + (credits === null ? '—' : '0') + ' |'));
    config.set('statusBarPeriod', 'month');
    config.set('statusBarSecondPeriod', 'session');
    commands.get('configuration')({ affectsConfiguration: () => true });
    await commands.get('copilotMeter.refresh')();
    assert.equal(item.text, amount + ' · $1.00');
  }
});

test('resetting settings reads only the final store and skips intermediate details queries', async () => {
  const { commands, history, pending, config } = fixture({
    dbPath: '/old/session-store.db', hidePrompts: true, monthlyBudget: 40, topN: 12,
  });
  const build = history.buildHistory;
  /** @type {string[]} */
  const stores = [];
  history.buildHistory = async (opts) => {
    stores.push(opts.dbPath);
    return build(opts);
  };
  const open = commands.get('copilotMeter.showDetails')();
  pending[0].resolve(detailsData());
  await open;
  await commands.get('message')({ type: 'resetSettings' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(stores, ['/fixture/.copilot/session-store.db']);
  assert.equal(config.size, 0);
  // One initial view, one configuration change, one completed history import.
  assert.equal(pending.length, 3);
  for (const read of pending) read.resolve(detailsData());
});

test('a failed settings reset applies completed writes and resumes configuration updates', async () => {
  const { commands, config, pending, warnings, webview } = fixture({ dbPath: '/old/session-store.db' });
  const open = commands.get('copilotMeter.showDetails')();
  const remove = config.delete.bind(config);
  config.delete = (key) => {
    if (key !== 'dbPath') throw new Error('write failed');
    return remove(key);
  };
  const reset = commands.get('message')({ type: 'resetSettings' });
  assert.equal(pending[0].isCurrent(), false);
  assert.match(webview.html, /Resetting settings/);
  pending[0].resolve(detailsData());
  await Promise.all([open, reset]);
  assert.match(warnings[0], /could not reset/);
  assert.equal(config.has('dbPath'), false);
  assert.equal(config.get('importHistory'), false);
  assert.equal(pending.length, 2);
  config.set('topN', 12);
  commands.get('configuration')({ affectsConfiguration: () => true });
  assert.equal(pending.length, 3);
  for (const read of pending) read.resolve(detailsData());
});

test('token breakdown displays unknown categories literally alongside friendly labels', async () => {
  const byTokenType = ['constructor', 'toString', 'custom & new', 'input'].map(tokenType => ({
    tokenType, tokens: 1, credits: 1,
  }));
  const html = await renderDetails({ byTokenType });
  for (const label of ['constructor', 'toString', 'custom &amp; new', 'Input (uncached)']) {
    assert.ok(html.includes('<td>' + label + '</td>'), label);
  }
});
