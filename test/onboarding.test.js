'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultValues } = require('../settings-migration');
const o = require('../onboarding');

/**
 * A scripted UI: each answer is a pick id or a typed text; undefined is Escape.
 * @param {Array<string | undefined>} answers
 */
function scripted(answers) {
  /** @type {Array<{ kind: string, title: string, items?: any[], prompt?: string, value?: string, validate?: Function }>} */
  const seen = [];
  const next = () => {
    if (!answers.length) throw new Error('the flow asked more than the script answers');
    return answers.shift();
  };
  /** @type {import('../onboarding').SetupUi} */
  const ui = {
    pick: async (items, opt) => {
      seen.push({ kind: 'pick', title: opt.title, items });
      const a = next();
      return a === undefined ? undefined : items.find((i) => i.id === a || i.label === a);
    },
    input: async (opt) => {
      seen.push({ kind: 'input', title: opt.title, prompt: opt.prompt, value: opt.value, validate: opt.validateInput });
      return next();
    },
  };
  return { ui, seen };
}

test('parseAmount and the validator accept typed dollars and reject the rest', () => {
  assert.equal(o.parseAmount('$1,250.50'), 1250.5);
  assert.equal(o.parseAmount(' 20 '), 20);
  assert.equal(o.parseAmount('-5'), null);
  assert.equal(o.parseAmount('abc'), null);
  assert.equal(o.parseAmount(''), null);
  const v = o.amountValidator({ max: 100 });
  assert.equal(v('50'), undefined);
  assert.match(String(v('0')), /above 0/);
  assert.match(String(v('101')), /at most 100/);
  assert.equal(o.amountValidator({ allowZero: true })('0'), undefined);
});

test('4.1: shown once, and not to users who configured a budget or hard stops', () => {
  assert.equal(o.shouldOfferSetup(false, new Set()), true);
  assert.equal(o.shouldOfferSetup(true, new Set()), false);
  assert.equal(o.shouldOfferSetup(false, new Set(['monthlyBudget'])), false, 'a 0.5.x budget');
  assert.equal(o.shouldOfferSetup(false, new Set(['hardStopEnabled'])), false);
  assert.equal(o.shouldOfferSetup(false, new Set(['statusBarPeriod'])), true, 'unrelated settings do not count');
});

test('5.4: the setup names a prompt limit it does not ask for, and keeps hard stops on for it', async () => {
  const cfg = { ...defaultValues(), hardStopEnabled: true, hardStopPromptUsd: 3 };
  const { ui, seen } = scripted(['preset', 'included', 'on', '0', '0', '0']);
  const r = await o.runSetup(ui, { cfg, hookFix: '' });
  assert.ok(r);
  assert.equal(r.updates.hardStopEnabled, undefined, 'still on');
  assert.match(r.summary, /Hard stops on \(prompt \$3\.00, session off, day off, month off\)/);
  assert.ok(seen.some((s) => s.items?.some((/** @type {any} */ i) => i.description === 'prompt $3.00, session off, day off, month off')));
});

test('4.1: plan preset, own budget, hard stops in dollars and the hook', async () => {
  const { ui, seen } = scripted(['preset', 'custom', '$60', 'on', '5', '20', '60', 'yes']);
  const r = await o.runSetup(ui, { cfg: defaultValues(), hookFix: 'install' });
  assert.ok(r);
  assert.deepEqual(r.updates, { monthlyBudgetUsd: 60, hardStopEnabled: true, hardStopSessionUsd: 5, hardStopDailyUsd: 20, hardStopMonthlyUsd: 60 }, 'only values that change; the preset equals the default');
  assert.equal(r.installHook, true);
  assert.match(r.summary, /Budget \$60\.00 per month \(6,000 AI credits\)\. Hard stops on \(session \$5\.00, day \$20\.00, month \$60\.00\)\./);
  assert.equal(seen[0].title, 'Copilot Spend Guard setup (1/4): your plan');
  assert.match(seen[0].items?.[0].description, /1,900 AI credits per month \(\$19\.00\)/);
  assert.equal(seen[2].value, '19', 'the budget box starts at what the plan includes');
  assert.equal(seen[6].value, '60', 'the monthly limit starts at the budget');
});

test('4.1: another plan amount, stay within it, no hard stops, hook already fine', async () => {
  const { ui, seen } = scripted(['custom', '3900', 'included', 'off']);
  const r = await o.runSetup(ui, { cfg: defaultValues(), hookFix: '' });
  assert.ok(r);
  assert.deepEqual(r.updates, { includedCredits: 3900 });
  assert.equal(r.installHook, false);
  assert.equal(seen.length, 4, 'no hook step');
  assert.match(seen[0].title, /\(1\/3\)/);
  assert.match(r.summary, /Budget \$39\.00 per month .*Hard stops off\./);
});

test('4.1: Escape at any step changes nothing', async () => {
  for (let n = 0; n < 8; n++) {
    /** @type {Array<string | undefined>} */
    const answers = ['preset', 'custom', '60', 'on', '5', '20', '60', 'yes'];
    answers[n] = undefined;
    const { ui } = scripted(answers.slice(0, n + 1));
    assert.equal(await o.runSetup(ui, { cfg: defaultValues(), hookFix: 'install' }), null, `step ${n}`);
  }
});

test('4.1: a re-run offers to keep current values; all limits 0 leaves hard stops off', async () => {
  const cfg = { ...defaultValues(), includedCredits: 2500, monthlyBudgetUsd: 40, hardStopEnabled: true, hardStopDailyUsd: 10 };
  const keep = scripted(['Keep the current amount', 'keep', 'keep']);
  const r = await o.runSetup(keep.ui, { cfg, hookFix: '' });
  assert.deepEqual(r && r.updates, {});
  assert.equal(keep.seen[0].items?.[0].label, 'Keep the current amount');
  assert.match(keep.seen[2].items?.[0].description, /day \$10\.00/);
  const zero = scripted(['Keep the current amount', 'keep', 'on', '0', '0', '0']);
  const z = await o.runSetup(zero.ui, { cfg, hookFix: '' });
  assert.equal(z && z.updates.hardStopEnabled, false);
});

test('4.1: declining the hook with hard stops on says what is missing', async () => {
  const { ui } = scripted(['preset', 'included', 'on', '5', '0', '0', 'no']);
  const r = await o.runSetup(ui, { cfg: defaultValues(), hookFix: 'install' });
  assert.match(r ? r.summary : '', /Hard stops need the Copilot CLI hook/);
});

test('4.1: without a price per credit, no dollar budget or hard stops are offered', async () => {
  const { ui, seen } = scripted(['preset', 'included', 'off']);
  await o.runSetup(ui, { cfg: { ...defaultValues(), usdPerCredit: 0 }, hookFix: '' });
  assert.deepEqual(seen[1].items?.map((i) => i.id), ['included']);
  assert.deepEqual(seen[2].items?.map((i) => i.id), ['off']);
});
