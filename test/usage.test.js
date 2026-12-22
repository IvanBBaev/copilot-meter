'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeStatus, toBudget } = require('../usage');
const { SETTINGS } = require('../settings');

const defaults = Object.fromEntries(SETTINGS.map((s) => [s.key, s.default]));

test('QA-1: the forecast follows the billing cycle start day', () => {
  // Day 8 of a cycle that started on 15 November; 150 credits so far; the cycle has 31 days.
  const now = new Date(2026, 11, 22, 12, 0, 0);
  const summary = /** @type {any} */ ({ monthCredits: 150, dayCredits: 0 });
  const status = computeStatus(summary, toBudget({ ...defaults, billingCycleStartDay: 15 }), now);
  assert.equal(Math.round(status.forecastCredits), Math.round((150 / 8) * 31));
});

test('toBudget maps every field computeStatus reads', () => {
  const b = toBudget({ ...defaults, billingCycleStartDay: 9, colorBy: 'day', warningAtPercent: 60, errorAtPercent: 90 });
  assert.deepEqual(b, { monthlyBudget: 1900, workdays: 21, cycleStartDay: 9, colorBy: 'day', warningAtPercent: 60, errorAtPercent: 90 });
});
