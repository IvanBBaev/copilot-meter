// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * The menu behind a click on the status bar amount (coverage 4.5): details, pause or resume hard
 * stops, install or update the hook, set the budget, the setup, and export when that command is
 * registered. Plain data; extension.js shows it and runs the chosen action.
 */

const { untilTime } = require('./format');
const { dollars } = require('./onboarding');

/** Pause lengths offered, in minutes (the details view offers the same). */
const PAUSE_CHOICES = [
  { minutes: 60, label: '1 hour' },
  { minutes: 240, label: '4 hours' },
  { minutes: 1440, label: '24 hours' },
];

/** Registered by another module when export exists; listed only then. */
const EXPORT_COMMAND = 'copilotMeter.export';

/** @typedef {'details' | 'pause' | 'resume' | 'setup' | 'hook' | 'budget' | 'export'} MenuAction */

/**
 * @typedef {Object} MenuItem
 * @property {string} label
 * @property {string} [description]
 * @property {MenuAction} action
 * @property {number} [minutes] For 'pause'.
 */

/**
 * @param {{ cfg: Record<string, any>, pausedUntil: number, now?: number, hookFix: 'install' | 'update' | '',
 *   hookInstalled: boolean, hasExport: boolean }} o pausedUntil in epoch seconds, now in epoch ms.
 * @returns {MenuItem[]}
 */
function menuItems(o) {
  const { cfg } = o;
  const now = o.now ?? Date.now();
  const price = Number(cfg.usdPerCredit) || 0;
  /** @type {MenuItem[]} */
  const items = [{ label: '$(graph) Show details', description: 'All metrics, sessions and settings', action: 'details' }];

  // With hard stops off there is nothing to pause; "Open setup" below turns them on.
  if (cfg.hardStopEnabled && Number(o.pausedUntil) * 1000 > now) {
    items.push({ label: '$(debug-start) Resume hard stops', description: `Paused until ${untilTime(Number(o.pausedUntil))}`, action: 'resume' });
  } else if (cfg.hardStopEnabled) {
    for (const p of PAUSE_CHOICES) items.push({ label: `$(debug-pause) Pause hard stops for ${p.label}`, action: 'pause', minutes: p.minutes });
  }

  if (o.hookFix === 'install') items.push({ label: '$(plug) Install the Copilot CLI hook', description: 'Needed for hard stops in Copilot CLI', action: 'hook' });
  else if (o.hookFix === 'update') items.push({ label: '$(sync) Update the Copilot CLI hook', description: 'The installed hook is outdated', action: 'hook' });
  else items.push({ label: '$(plug) Reinstall the Copilot CLI hook', description: o.hookInstalled ? 'Installed' : '', action: 'hook' });

  const budgetUsd = Number(cfg.monthlyBudgetUsd) > 0 ? Number(cfg.monthlyBudgetUsd) : Number(cfg.includedCredits) * price;
  items.push({ label: '$(edit) Set monthly budget…', description: `${dollars(budgetUsd)} per month${Number(cfg.monthlyBudgetUsd) > 0 ? '' : ' (what the plan includes)'}`, action: 'budget' });
  items.push({ label: '$(gear) Open setup…', description: cfg.hardStopEnabled ? 'Plan, budget, hard stops and hook' : 'Plan, budget, hook, and hard stops (off)', action: 'setup' });
  if (o.hasExport) items.push({ label: '$(export) Export usage…', action: 'export' });
  return items;
}

module.exports = { PAUSE_CHOICES, EXPORT_COMMAND, menuItems };
