'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSetting } = require('../settings');

test('numeric settings reject values that would silently coerce to a different limit', () => {
  for (const value of [false, true, [], [10], {}, { toString: null }, null, '', '  ', '0x10', '0b1', '1e999']) {
    assert.deepEqual(validateSetting('hardStopDailyCredits', value), { ok: false });
  }
});

test('numeric settings retain explicit zero, fractional and exponent values', () => {
  for (const value of [0, '0', '.25', ' 1.5 ', '2e-3']) {
    assert.deepEqual(validateSetting('hardStopDailyCredits', value), { ok: true, value: Number(value) });
  }
});
