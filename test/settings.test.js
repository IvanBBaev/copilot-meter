'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ALL_SETTINGS, validateSetting, contributedProperties } = require('../settings');

test('SEC-2: every setting is application-scoped', () => {
  for (const [key, p] of Object.entries(contributedProperties())) assert.equal(p.scope, 'application', key);
});

test('package.json matches settings.js (run npm run sync-settings)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(pkg.contributes.configuration.properties, contributedProperties());
});

test('EXT-3: timers have an upper bound', () => {
  for (const key of ['refreshSeconds', 'historyRebuildMinutes', 'hookThrottleSeconds']) {
    const def = ALL_SETTINGS.find((s) => s.key === key);
    assert.ok(def && def.max !== undefined, key);
    assert.equal(validateSetting(key, def.max + 1).ok, false, key);
  }
  assert.equal(validateSetting('refreshSeconds', 2 ** 40).ok, false);
});

test('validateSetting rejects unknown keys and wrong types', () => {
  assert.equal(validateSetting('nope', 1).ok, false);
  assert.equal(validateSetting('hardStopEnabled', 'true').ok, false);
  assert.equal(validateSetting('statusBarPeriod', 'year').ok, false);
  assert.deepEqual(validateSetting('includedCredits', '2000'), { ok: true, value: 2000 });
});

test('QA-12: validateSetting is strict about types and whole numbers', () => {
  const { reconcileSettings } = require('../settings');
  assert.equal(validateSetting('includedCredits', true).ok, false);
  assert.equal(validateSetting('monthlyBudgetUsd', [20]).ok, false);
  assert.equal(validateSetting('hardStopSessionUsd', ' ').ok, false);
  assert.deepEqual(['.25', '2e-3', '5.', '+1'].map((v) => validateSetting('hardStopSessionUsd', v)), [0.25, 0.002, 5, 1].map((value) => ({ ok: true, value })));
  for (const v of ['', '.', '1e', '0x10', '1,5', '5 usd', 'NaN', '1e999']) assert.equal(validateSetting('hardStopSessionUsd', v).ok, false, v);
  assert.equal(validateSetting('billingCycleStartDay', 15.5).ok, false);
  assert.equal(validateSetting('hookThrottleSeconds', 7.5).ok, false);
  assert.equal(validateSetting('refreshSeconds', 1e12).ok, false);
  assert.deepEqual(validateSetting('usdPerCredit', 0.0125), { ok: true, value: 0.0125 });
  assert.deepEqual(reconcileSettings({ warningAtPercent: 120, errorAtPercent: 100 }), { warningAtPercent: 100, errorAtPercent: 100 });
});
