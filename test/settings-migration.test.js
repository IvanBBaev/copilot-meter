'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { SETTINGS, LEGACY_SETTINGS, validateSetting } = require('../settings');
const { deriveConfig, migrationUpdates, copiedKeys, defaultValues } = require('../settings-migration');
const { hookConfigText } = require('../hook-lifecycle');

/** @param {Record<string, any>} [over] */
const values = (over = {}) => ({ ...defaultValues(), ...over });

test('4.2: the defaults keep the 0.5.x budget: 1,900 credits, no limits', () => {
  const v = defaultValues();
  assert.equal(v.monthlyBudget, 1900);
  assert.equal(v.hardStopSessionCredits, 0);
  assert.equal(v.hardStopDailyCredits, 0);
  assert.equal(v.hardStopMonthlyCredits, 0);
});

test('a small or fractional amount in dollars is not rounded to another one, and never to 0', () => {
  const repeat = (/** @type {number} */ usd, /** @type {number} */ price) => /REPEAT_CREDITS=(.*)/.exec(hookConfigText(values({ hardStopRepeatUsd: usd, usdPerCredit: price }), 0))?.[1];
  assert.equal(repeat(0.004, 0.01), '0.4');
  assert.equal(repeat(0.015, 0.01), '1.5');
  assert.equal(repeat(1.07, 0.01), '107', 'no binary noise');
  assert.equal(repeat(0.0000001, 1), '0.000001');
  assert.equal(repeat(0, 0.01), '0', 'the rest of the period');
  const v = deriveConfig(values({ usdPerCredit: 1000, hardStopDailyUsd: 0.0001 }), new Set(['hardStopDailyUsd']), {});
  assert.equal(v.hardStopDailyCredits, 0.000001, 'a tiny limit is not "off"');
});

test('4.2: budget and limits in dollars become credits at the price per credit', () => {
  const v = deriveConfig(values({ monthlyBudgetUsd: 50, hardStopSessionUsd: 0.07, hardStopDailyUsd: 20, hardStopMonthlyUsd: 300 }), new Set(['monthlyBudgetUsd', 'hardStopSessionUsd', 'hardStopDailyUsd', 'hardStopMonthlyUsd']), {});
  assert.equal(v.monthlyBudget, 5000);
  assert.equal(deriveConfig(values({ hardStopPromptUsd: 3 }), new Set(['hardStopPromptUsd']), {}).hardStopPromptCredits, 300);
  assert.equal(v.hardStopSessionCredits, 7, 'no binary noise such as 7.000000000000001');
  assert.equal(v.hardStopDailyCredits, 2000);
  assert.equal(v.hardStopMonthlyCredits, 30000);
  // Another price.
  const w = deriveConfig(values({ usdPerCredit: 0.04, hardStopDailyUsd: 2 }), new Set(['hardStopDailyUsd']), {});
  assert.equal(w.hardStopDailyCredits, 50);
});

test('4.2: a budget of 0 dollars follows what the plan includes', () => {
  assert.equal(deriveConfig(values({ includedCredits: 3900 }), new Set(['includedCredits']), {}).monthlyBudget, 3900);
  assert.equal(deriveConfig(values({ includedCredits: 3900, monthlyBudgetUsd: 10, usdPerCredit: 0 }), new Set(), {}).monthlyBudget, 3900, 'no price: the dollar budget cannot be converted');
});

test('4.2: unmigrated 0.5.x credit settings still apply until their replacement is set', () => {
  const v = deriveConfig(values(), new Set(), { monthlyBudget: 2500, hardStopDailyCredits: 100 });
  assert.equal(v.includedCredits, 2500);
  assert.equal(v.monthlyBudget, 2500);
  assert.equal(v.hardStopDailyCredits, 100);
  assert.equal(v.hardStopDailyUsd, 1, 'shown in dollars');
  const set = deriveConfig(values({ hardStopDailyUsd: 3 }), new Set(['hardStopDailyUsd']), { hardStopDailyCredits: 100 });
  assert.equal(set.hardStopDailyCredits, 300, 'the dollar setting wins');
  const free = deriveConfig(values({ usdPerCredit: 0 }), new Set(), { hardStopSessionCredits: 40 });
  assert.equal(free.hardStopSessionCredits, 40, 'with no price the credit limit is kept, not dropped');
});

test('4.2: the hook still receives credits in config.env', () => {
  const v = deriveConfig(values({ monthlyBudgetUsd: 25, hardStopEnabled: true, hardStopSessionUsd: 5, hardStopDailyUsd: 20, hardStopMonthlyUsd: 100 }), new Set(['monthlyBudgetUsd', 'hardStopSessionUsd', 'hardStopDailyUsd', 'hardStopMonthlyUsd']), {});
  const env = hookConfigText(v, 0);
  assert.match(env, /^TOKEN_ALERT_MONTHLY_BUDGET=2500$/m);
  assert.match(env, /^TOKEN_ALERT_HARD_STOP_SESSION=500$/m);
  assert.match(env, /^TOKEN_ALERT_HARD_STOP_DAY=2000$/m);
  assert.match(env, /^TOKEN_ALERT_HARD_STOP_MONTH=10000$/m);
});

test('4.2/P4-1: migration writes the replacements and keeps the old credit keys', () => {
  const user = { monthlyBudget: 2500, hardStopSessionCredits: 500, hardStopDailyCredits: 0, hardStopMonthlyCredits: 3333, statusBarPriority: 200, showLiveIndicator: false };
  const u = migrationUpdates(user, 0.01);
  assert.deepEqual(u, [
    { key: 'includedCredits', value: 2500 },
    { key: 'hardStopSessionUsd', value: 5 },
    { key: 'hardStopMonthlyUsd', value: 33.33 },
    { key: 'showLiveIndicator', value: undefined },
    { key: 'statusBarPriority', value: undefined },
  ]);
  // A second run (every activation) has nothing left to do.
  const after = Object.fromEntries(Object.entries({ ...user, ...Object.fromEntries(u.map((w) => [w.key, w.value])) }).filter(([, v]) => v !== undefined));
  assert.deepEqual(migrationUpdates(after, 0.01), []);
});

test('4.2: migration never overwrites a valid new value, an explicit 0 included', () => {
  assert.deepEqual(migrationUpdates({ monthlyBudget: 2500, includedCredits: 1000, hardStopDailyCredits: 100, hardStopDailyUsd: 7 }, 0.01), []);
  assert.deepEqual(migrationUpdates({ hardStopDailyCredits: 100, hardStopDailyUsd: 0 }, 0.01), []);
  assert.deepEqual(migrationUpdates({ hardStopDailyCredits: 100 }, 0), [], 'nothing to express in dollars: left for deriveConfig');
  assert.deepEqual(migrationUpdates({}, 0.01), [], 'nothing to do on a clean install');
});

test('P4-4: strings, oversized limits and invalid new values never lose a limit', () => {
  assert.deepEqual(migrationUpdates({ hardStopDailyCredits: '2000' }, 0.01), [{ key: 'hardStopDailyUsd', value: 20 }]);
  assert.equal(deriveConfig(values(), new Set(), { hardStopDailyCredits: '2000' }).hardStopDailyCredits, 2000);
  assert.deepEqual(migrationUpdates({ hardStopMonthlyCredits: 300000 }, 5), [], 'above the dollar maximum');
  assert.equal(deriveConfig(values({ usdPerCredit: 5 }), new Set(), { hardStopMonthlyCredits: 300000 }).hardStopMonthlyCredits, 300000);
  assert.deepEqual(migrationUpdates({ hardStopDailyCredits: 100, hardStopDailyUsd: -1 }, 0.01), [{ key: 'hardStopDailyUsd', value: 1 }]);
  for (const bad of ['', 'abc', '-5', true, null, NaN]) assert.deepEqual(migrationUpdates({ hardStopDailyCredits: bad }, 0.01), []);
});

test('P4-3: a price of 0 is not a valid setting, so it cannot turn dollar limits off', () => {
  assert.equal(validateSetting('usdPerCredit', 0).ok, false);
  assert.equal(validateSetting('usdPerCredit', 0.0001).ok, true);
});

test('4.8: removed and replaced settings are deprecated in package.json and gone from the form', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const props = pkg.contributes.configuration.properties;
  for (const l of LEGACY_SETTINGS) {
    assert.ok(props[`copilotMeter.${l.key}`].deprecationMessage, l.key);
    assert.equal(SETTINGS.some((s) => s.key === l.key), false, l.key);
  }
  for (const key of ['refreshSeconds', 'hookThrottleSeconds', 'historyRebuildMinutes', 'topN', 'importHistory']) {
    assert.equal(SETTINGS.some((s) => s.key === key), false, `${key} is not in the form`);
    assert.ok(props[`copilotMeter.${key}`], `${key} stays a VS Code setting`);
  }
  for (const def of SETTINGS) assert.doesNotMatch(def.label, /AI credits, 0 = off/, `${def.key}: limits are typed in dollars`);
});

test('P4-13: copied keys are remembered while the old value exists; uncopied ones are not', () => {
  assert.deepEqual(copiedKeys({ monthlyBudget: 2500, includedCredits: 2500, hardStopDailyCredits: 100, hardStopMonthlyCredits: 9e9 }, []), ['monthlyBudget']);
  assert.deepEqual(copiedKeys({ hardStopDailyCredits: 100 }, ['hardStopDailyCredits', 'monthlyBudget']), ['hardStopDailyCredits']);
  assert.deepEqual(copiedKeys({ hardStopDailyCredits: 100, hardStopDailyUsd: -1 }, []), []);
});
