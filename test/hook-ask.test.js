'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { tempDir } = require('./helpers');
const ask = require('../hook-ask');

const NOW = 1_800_000_000_000;
const SEC = NOW / 1000;
const ID = 'abcdef0123456789-1';

function setup() {
  const dir = tempDir();
  const stateDir = path.join(dir, 'token-alert', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const put = (/** @type {Record<string, any>} */ over = {}, id = ID) => fs.writeFileSync(path.join(stateDir, `vscode-ask-${id}.json`), JSON.stringify({ id, at: SEC, expires: SEC + 60, text: 'Limit reached', allow: 'Allow $20 more', ...over }));
  const answer = (id = ID) => JSON.parse(fs.readFileSync(path.join(stateDir, `vscode-answer-${id}.json`), 'utf8'));
  return { dir, stateDir, alertDir: path.join(dir, 'alerts'), put, answer };
}

test('hard-stop question: one window asks, the focused one first', () => {
  const s = setup();
  s.put();
  const isAlive = () => true;
  const [a, b, c] = [1, 2, 3].map((pid) => new ask.AskWatcher({ pid, isAlive }));
  const poll = (/** @type {any} */ w, /** @type {boolean} */ focused, ms = 0) => w.poll({ stateDir: s.stateDir, alertDir: s.alertDir, focused, now: NOW + ms }).map((/** @type {any} */ x) => x.id);
  assert.deepEqual(poll(a, false), [], 'an unfocused window waits');
  assert.deepEqual(poll(b, true), [ID]);
  assert.deepEqual(poll(b, true, 2000), [], 'once');
  assert.deepEqual(poll(a, false, 6000), [], 'another window has it');
  s.put({}, 'second-question-01');
  assert.deepEqual(poll(c, false, 6000), []);
  assert.deepEqual(poll(c, false, 10000), ['second-question-01'], 'no window is focused: ask after four seconds');
});

test('HS-4: a question moves to another window when the one showing it is closed, or when the user is elsewhere', () => {
  const s = setup();
  s.put();
  /** @type {Set<number>} */
  const closed = new Set();
  const [a, b, c] = [1, 2, 3].map((pid) => new ask.AskWatcher({ pid, isAlive: (p) => !closed.has(p) }));
  const poll = (/** @type {any} */ w, /** @type {boolean} */ focused, /** @type {number} */ ms) => w.poll({ stateDir: s.stateDir, alertDir: s.alertDir, focused, now: NOW + ms }).length;
  assert.deepEqual([poll(b, false, 0), poll(c, false, 0), poll(a, true, 0)], [0, 0, 1]);
  for (let ms = 2000; ms <= 20000; ms += 2000) assert.deepEqual([poll(a, false, ms), poll(b, false, ms)], [0, 0], 'the lease is renewed');
  closed.add(1);
  assert.equal(poll(b, false, 22000), 1, 'its window is gone: another one takes over at once');
  assert.equal(poll(c, false, 24000), 0);
  assert.equal(poll(c, false, 31000), 1, 'a window that hangs loses the lease');
  const d = new ask.AskWatcher({ pid: 4, isAlive: () => true });
  assert.equal(poll(d, true, 32000), 1, 'the focused window shows it in any case');
  assert.equal(poll(d, true, 34000), 0, 'once');
  ask.answerAsk(s.stateDir, ID, 'stop', NOW + 35000);
  for (const w of [c, d]) assert.equal(poll(w, true, 36000), 0);
  assert.deepEqual(fs.readdirSync(s.alertDir), [], 'the lease is removed');
});

test('hard-stop question: the answer is written once, whole, and only while the question is open', () => {
  const s = setup();
  s.put();
  assert.equal(ask.answerAsk(s.stateDir, ID, 'allow', NOW), true);
  assert.deepEqual(s.answer(), { id: ID, answer: 'allow' });
  assert.equal(ask.answerAsk(s.stateDir, ID, 'stop', NOW), false, 'already answered');
  assert.deepEqual(s.answer(), { id: ID, answer: 'allow' });
  assert.deepEqual(ask.openAsks(s.stateDir, NOW), []);
  s.put({}, 'second-question-01');
  assert.equal(ask.answerAsk(s.stateDir, 'second-question-01', 'allow', NOW + 61000), false, 'expired');
  assert.equal(ask.answerAsk(s.stateDir, '../../etc/passwd-0000', 'allow', NOW), false);
  assert.deepEqual(fs.readdirSync(s.stateDir).sort(), [`vscode-answer-${ID}.json`, `vscode-ask-${ID}.json`, 'vscode-ask-second-question-01.json'], 'no temp files left');
});

test('hard-stop question: malformed questions are ignored, texts are plain', () => {
  const s = setup();
  for (const bad of [{ id: 'other-question-001' }, { text: 1 }, { text: ' ' }, { allow: '' }, { allow: 'Stop' }, { at: SEC + 120 }, { expires: SEC }, { expires: SEC + 3600 }, { expires: '9' }, { text: 'x'.repeat(5000) }]) {
    s.put(bad);
    assert.equal(ask.readAsk(s.stateDir, ID, NOW), null, JSON.stringify(bad).slice(0, 50));
  }
  s.put({ text: 'a\n[b](command:x)\x1b', allow: 'Allow\nmore' });
  const a = ask.readAsk(s.stateDir, ID, NOW);
  assert.deepEqual([a?.text, a?.allow], ['a [b] (command:x)', 'Allow more']);
  for (const [folder, want] of [[undefined, ''], [7, ''], ['a\n\x1bb', 'a b'], ['x'.repeat(300), 'x'.repeat(120)]]) {
    s.put({ folder });
    assert.equal(ask.readAsk(s.stateDir, ID, NOW)?.folder, want, 'an older hook sends none; a bad one does not hide the question');
  }
});

test('heartbeat: every ten seconds, and only next to an installed hook', () => {
  const s = setup();
  const w = new ask.AskWatcher();
  const beat = () => fs.readFileSync(path.join(s.stateDir, 'vscode-alive'), 'utf8').trim();
  const o = { stateDir: s.stateDir, alertDir: s.alertDir, focused: true };
  w.poll({ ...o, now: NOW });
  w.poll({ ...o, now: NOW + 8000 });
  assert.equal(beat(), String(SEC));
  w.poll({ ...o, now: NOW + 10000 });
  assert.equal(beat(), String(SEC + 10));
  const none = path.join(s.dir, 'missing', 'state');
  assert.deepEqual(new ask.AskWatcher().poll({ ...o, stateDir: none, now: NOW }), []);
  assert.equal(fs.existsSync(path.dirname(none)), false);
});

test('heartbeat: written by the first poll after the hook is installed, not ten seconds later', () => {
  const s = setup();
  const stateDir = path.join(s.dir, 'later', 'state');
  const w = new ask.AskWatcher();
  const o = { stateDir, alertDir: s.alertDir, focused: true };
  w.poll({ ...o, now: NOW });
  fs.mkdirSync(path.dirname(stateDir));
  w.poll({ ...o, now: NOW + ask.POLL_MS });
  assert.equal(fs.readFileSync(path.join(stateDir, 'vscode-alive'), 'utf8').trim(), String(SEC + ask.POLL_MS / 1000));
});

test('the dialog has the reason, the amounts and what continuing means in paragraphs of their own', () => {
  const base = { id: ID, at: SEC, expires: SEC + 60, both: false };
  const day = ask.dialogOf({ ...base, text: "Today's usage is 550 AI credits ($5.50). Limit: 200 ($2.00). Session $1.00 · today $5.50 · month $5.50.", allow: 'Allow $20.00 more today' });
  const p = day.detail.split('\n\n');
  assert.deepEqual(p.slice(0, 2), ["Today's usage is 550 AI credits ($5.50). Limit: 200 ($2.00).", 'Session $1.00 · today $5.50 · month $5.50.']);
  assert.match(p[2], /^If you continue, this dialog comes back after another \$20\.00 of usage today\. No answer by .+ stops Copilot\.$/);
  assert.deepEqual(day.buttons.map((b) => [b.title, b.answer]), [['Stop', 'stop'], ['Continue all sessions', 'allow']]);
  const named = ask.dialogOf({ ...base, folder: 'copilot-meter', text: "Today's usage is 550 AI credits ($5.50). Limit: 200 ($2.00). Session $1.00 · today $5.50 · month $5.50.", allow: 'Allow $20.00 more today' });
  assert.deepEqual(named, { ...day, detail: day.detail.replace('month $5.50.', 'month $5.50.\nFolder: copilot-meter') }, 'the folder is the only difference');
  const label = (/** @type {string} */ allow) => { const d = ask.dialogOf({ ...base, text: 'x', allow }); return [d.buttons[1].title, d.detail.split('\n\n')[1].split(' No answer')[0]]; };
  assert.deepEqual(label('Allow $5.00 more in this session'), ['Continue this session', 'If you continue, this dialog comes back after another $5.00 of usage.']);
  assert.deepEqual(label('Allow for the rest of this month'), ['Continue all sessions', 'If you continue, this limit is off for the rest of this month.']);
  assert.deepEqual(label('Allow max effort in this session'), ['Continue this session', 'If you continue, max effort is allowed in this session.']);
  assert.deepEqual(ask.dialogOf({ ...base, text: 'x', allow: 'Allow $5.00 more today', both: true }).buttons.map((b) => b.answer), ['stop', 'allow-session', 'allow-all']);
  assert.deepEqual(ask.dialogOf({ ...base, text: 'x', allow: 'Allow max effort in this session', both: true }).buttons.map((b) => b.answer), ['stop', 'allow'], 'never for all sessions');
  assert.deepEqual(label('Allow $5.00 more for this prompt'), ['Continue this session', 'If you continue, this dialog comes back after another $5.00 of usage for this prompt. Your next prompt starts from zero.']);
  assert.deepEqual(label('Allow for the rest of this prompt'), ['Continue this session', 'If you continue, this limit is off for the rest of this prompt.']);
  assert.deepEqual(ask.dialogOf({ ...base, text: 'x', allow: 'Allow for the rest of this prompt', both: true }).buttons.map((b) => b.answer), ['stop', 'allow']);
});

test('a question whose answer the hook is just taking away is not open again', () => {
  const s = setup();
  s.put();
  assert.equal(ask.answerAsk(s.stateDir, ID, 'stop', NOW), true);
  const { existsSync } = fs;
  try {
    // The hook removes both files between the reading of the question and the look for its answer.
    fs.existsSync = (/** @type {any} */ f) => {
      for (const n of ['ask', 'answer']) fs.rmSync(path.join(s.stateDir, `vscode-${n}-${ID}.json`), { force: true });
      return existsSync(f);
    };
    assert.equal(ask.readAsk(s.stateDir, ID, NOW), null);
  } finally {
    fs.existsSync = existsSync;
  }
});
