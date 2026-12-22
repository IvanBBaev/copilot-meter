'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultValues } = require('../settings-migration');
const { menuItems } = require('../quickpick');

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
/** @param {Record<string, any>} [cfgOver] @param {Record<string, any>} [over] */
const menu = (cfgOver = {}, over = {}) => menuItems({ cfg: { ...defaultValues(), ...cfgOver }, pausedUntil: 0, now: NOW, hookFix: '', hookInstalled: true, hasExport: false, ...over });
/** @param {any[]} items */
const actions = (items) => items.map((i) => `${i.action}${i.minutes ? `:${i.minutes}` : ''}`);

test('4.5: hard stops off: details, hook, budget, setup', () => {
  assert.deepEqual(actions(menu()), ['details', 'hook', 'budget', 'setup']);
  assert.match(menu()[2].description || '', /\$19\.00 per month \(what the plan includes\)/);
  assert.match(menu({ monthlyBudgetUsd: 50 })[2].description || '', /^\$50\.00 per month$/);
});

test('4.5: hard stops on: pause 1h / 4h / 24h, or resume while paused', () => {
  assert.deepEqual(actions(menu({ hardStopEnabled: true })).slice(1, 4), ['pause:60', 'pause:240', 'pause:1440']);
  const paused = menu({ hardStopEnabled: true }, { pausedUntil: NOW / 1000 + 600 });
  assert.equal(paused[1].action, 'resume');
  assert.match(paused[1].description || '', /Paused until/);
  assert.equal(menu({ hardStopEnabled: true }, { pausedUntil: NOW / 1000 - 1 })[1].action, 'pause', 'an expired pause');
});

test('4.5: the hook item follows its state; export only when the command exists', () => {
  assert.match(menu({}, { hookFix: 'install', hookInstalled: false }).find((i) => i.action === 'hook')?.label || '', /Install/);
  assert.match(menu({}, { hookFix: 'update' }).find((i) => i.action === 'hook')?.label || '', /Update/);
  assert.equal(menu().some((i) => i.action === 'export'), false);
  assert.equal(menu({}, { hasExport: true }).at(-1)?.action, 'export');
});
