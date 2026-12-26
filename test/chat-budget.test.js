'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withChat, rowsWithChat, chatSpend, chatFromConfig, updateChatLines } = require('../chat-budget');
const { hookConfigText } = require('../hook-lifecycle');
const { defaultValues } = require('../settings-migration');

const NOW = new Date(2026, 11, 22, 12);
const cli = /** @type {any} */ ({ monthCredits: 100, weekCredits: 50, dayCredits: 10, hourCredits: 1, monthCalls: 5, dayCalls: 1, lastSession: null });

test('chat cost is added to every period; without it nothing changes', () => {
  const s = withChat({ ...cli, chatMonthCredits: 40.4, chatWeekCredits: 20, chatDayCredits: 5, chatHourCredits: 2 });
  assert.deepEqual([s.monthCredits, s.weekCredits, s.dayCredits, s.hourCredits, s.monthCalls], [140.4, 70, 15, 3, 5]);
  const none = withChat(cli);
  assert.deepEqual([none.monthCredits, none.dayCredits, none.chatMonthCredits], [100, 10, 0]);
  assert.equal(withChat({ ...cli, chatMonthCredits: null, chatDayCredits: -3 }).monthCredits, 100);
});

test('charts: chat days join the CLI rows, also on days without CLI calls', () => {
  const daily = [{ day: '2026-12-22', calls: 2, credits: 10 }, { day: '2026-12-20', calls: 1, credits: 5 }];
  const chat = [{ day: '2026-12-22', credits: 3 }, { day: '2026-12-21', credits: 4 }, { day: '2026-12-20', credits: null }];
  assert.deepEqual(rowsWithChat(daily, chat, 'day').map((r) => [r.day, r.credits, r.chatCredits, r.calls]), [['2026-12-22', 13, 3, 2], ['2026-12-21', 4, 4, 0], ['2026-12-20', 5, 0, 1]]);
  assert.deepEqual(rowsWithChat([{ month: '2026-12', calls: 3, credits: 15 }], chat, 'month').map((r) => [r.month, r.credits]), [['2026-12', 22]]);
});

test('config.env: chat values are exact, written together, and only when they grow or the day changes', () => {
  const spend = chatSpend({ ...cli, chatMonthCredits: 40.4, chatDayCredits: 5.6 }, NOW);
  assert.deepEqual(spend, { month: 40.4, day: 5.6, date: 20261222 });
  const base = hookConfigText(defaultValues(), 0);
  assert.equal(updateChatLines(base, { month: 0, day: 0, date: 20261222 }), null, 'nothing to say');
  const text = /** @type {string} */ (updateChatLines(base, spend));
  assert.match(text, /\nTOKEN_ALERT_CHAT_MONTH=40\.4\nTOKEN_ALERT_CHAT_DAY=5\.6\nTOKEN_ALERT_CHAT_DATE=20261222\n$/);
  assert.equal(text.split('\n').length, base.split('\n').length, 'the other lines stay');
  assert.equal(updateChatLines(text, spend), null);
  assert.equal(updateChatLines(text, { ...spend, month: 30 }), null, 'another editor with less history');
  assert.match(String(updateChatLines(base, chatSpend({ ...cli, chatDayCredits: 1e-7 }, NOW))), /DAY=0\.0000001\n/, 'no exponent: the hook would ignore it');
  assert.match(String(updateChatLines(text, { month: 41, day: 0, date: 20261223 })), /DAY=0\n/, 'a new day');
});

test('the CLI counts chat by the rules of the hook', () => {
  const v = { TOKEN_ALERT_CHAT_MONTH: 40, TOKEN_ALERT_CHAT_DAY: 6, TOKEN_ALERT_CHAT_DATE: 20261222 };
  assert.deepEqual(chatFromConfig(v, NOW, 1), { month: 40, day: 6 });
  assert.deepEqual(chatFromConfig(v, new Date(2026, 11, 23), 1), { month: 40, day: 0 });
  assert.deepEqual(chatFromConfig(v, new Date(2027, 0, 1), 1), { month: 0, day: 0 });
  assert.deepEqual(chatFromConfig(v, new Date(2027, 0, 1), 15), { month: 40, day: 0 });
  assert.deepEqual(chatFromConfig({}, NOW, 1), { month: 0, day: 0 });
});

test('a recorded chat cost makes a period without CLI prices partly known', () => {
  const base = { monthCredits: 0, weekCredits: 0, dayCredits: 0, hourCredits: 0, monthCalls: 1, dayCalls: 1, lastSession: null };
  const pricing = /** @type {const} */ ({ month: 'unknown', week: 'complete', day: 'unknown', hour: 'unknown' });
  const s = withChat(/** @type {any} */ ({ ...base, pricing, chatMonthCredits: 5, chatWeekCredits: 5 }));
  assert.deepEqual(s.pricing, { month: 'partial', week: 'complete', day: 'unknown', hour: 'unknown' });
  assert.equal(pricing.month, 'unknown', 'the input is not changed');
});
