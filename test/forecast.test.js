'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { computeStatus } = require('../usage');

process.env.TZ = 'Europe/Sofia';

/**
 * @param {string} localTime
 * @param {number} credits
 * @param {{cycleStartDay?: number, billingCycleStartDay?: number}} [options]
 */
function forecast(localTime, credits, options = {}) {
  return computeStatus(
    { monthCredits: credits, weekCredits: 1, dayCredits: 1, hourCredits: 0, monthCalls: 1, dayCalls: 1, lastSession: null },
    { monthlyBudget: 100, workdays: 20, ...options },
    new Date(localTime)
  ).forecastCredits;
}

test('VS Code and CLI use the same billing cycle across New Year', () => {
  for (const options of [{ billingCycleStartDay: 20 }, { cycleStartDay: 20 }]) {
    assert.equal(forecast('2027-01-03T12:00:00', 15, options), 31);
    assert.equal(forecast('2027-01-20T00:00:00', 1, options), 31);
  }
});

test('the next billing day starts exactly at local midnight', () => {
  assert.equal(forecast('2026-12-21T23:59:59', 21), 31);
  assert.equal(forecast('2026-12-22T00:00:00', 22), 31);
});

test('short and long days do not change the local day count', () => {
  assert.equal(forecast('2026-03-30T00:15:00', 30), 31);
  assert.equal(forecast('2026-10-25T23:45:00', 25), 31);
});

test('a cycle starting in February respects leap years', () => {
  assert.equal(forecast('2028-03-01T12:00:00', 3, { cycleStartDay: 28 }), 29);
  assert.equal(forecast('2027-03-01T12:00:00', 2, { cycleStartDay: 28 }), 28);
});

test('live status excludes future, invalid and expired call times', () => {
  const { isLiveCall } = require('../usage');
  const now = Date.parse('2026-12-23T12:00:00Z');
  assert.equal(isLiveCall('2026-12-23T12:00:00.001Z', now), false);
  assert.equal(isLiveCall('2026-12-23T12:00:00Z', now), true);
  assert.equal(isLiveCall('2026-12-23T11:58:00.001Z', now), true);
  assert.equal(isLiveCall('2026-12-23T11:58:00Z', now), false);
  assert.equal(isLiveCall('invalid', now), false);
});

test('billing cycle settings only accept whole calendar days', () => {
  const { contributedProperties, validateSetting } = require('../settings');
  assert.equal(validateSetting('billingCycleStartDay', 12.5).ok, false);
  assert.deepEqual(validateSetting('billingCycleStartDay', '28'), { ok: true, value: 28 });
  assert.equal(contributedProperties()['copilotMeter.billingCycleStartDay'].type, 'integer');
});

test('credit labels keep small amounts and round recurring daily shares', () => {
  const { formatCredits } = require('../usage');
  assert.equal(formatCredits(0.000000001), '0.000000001');
  assert.equal(formatCredits(1900 / 21), '90.4762');
  assert.equal(formatCredits(1900), '1,900');
});

test('budget warnings include the exact threshold but not the preceding nano-credit', () => {
  const summary = { monthCredits: 901.8, weekCredits: 0, dayCredits: 37.65, hourCredits: 0,
    monthCalls: 1, dayCalls: 1, lastSession: null };
  const day = { monthlyBudget: 1004, workdays: 20, colorBy: /** @type {const} */ ('day') };
  assert.equal(computeStatus(summary, day).dayPct, 75);
  assert.equal(computeStatus(summary, day).level, 'warning');
  assert.equal(computeStatus({ ...summary, dayCredits: 37.649999999 }, day).level, 'ok');
  const month = { monthlyBudget: 1002, workdays: 21, errorAtPercent: 90 };
  assert.equal(computeStatus(summary, month).monthPct, 90);
  assert.equal(computeStatus(summary, month).level, 'error');
  assert.equal(computeStatus({ ...summary, monthCredits: 901.799999999 }, month).level, 'warning');
});
