'use strict';

// Node.js-specific parts of hook/token-alert.js. The shared behaviour runs against both
// implementations in hook.test.js.

const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, hookHome, decision } = require('./helpers');
const { scriptVersion } = require('../hook-lifecycle');

const SKIP = process.platform === 'darwin' ? false : 'the token-alert hook runs on macOS only';
/** @param {string} name @param {() => unknown} fn */
const test = (name, fn) => nodeTest(name, { skip: SKIP }, fn);

const HAS_NODE_SQLITE = (() => {
  try {
    const name = 'node:sqlite';
    require(name);
    return true;
  } catch {
    return false;
  }
})();
const SESSION = 'sess-node-1';

/** A Node.js hook home whose sqlite3 is a stub that records each call and runs the real one. */
function withSqliteStub() {
  const h = hookHome({ impl: 'node' });
  const calls = path.join(h.home, 'sqlite3-calls');
  fs.writeFileSync(path.join(h.home, 'bin', 'sqlite3'), `#!/bin/bash\necho call >> "${calls}"\nexec /usr/bin/sqlite3 "$@"\n`, { mode: 0o755 });
  const count = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0);
  return { h, count };
}

test('both implementations declare the same HOOK_VERSION', () => {
  const sh = scriptVersion(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8'));
  const js = scriptVersion(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.js'), 'utf8'));
  assert.ok(sh >= 4);
  assert.equal(js, sh);
});

test(`usage is read with ${HAS_NODE_SQLITE ? 'node:sqlite (no sqlite3 process)' : 'the sqlite3 fallback, as this Node.js has no node:sqlite'}`, () => {
  const { h, count } = withSqliteStub();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.equal(count(), HAS_NODE_SQLITE ? 0 : 1);
  assert.equal(r.stderr, '', 'no ExperimentalWarning or other noise on stderr');
});

test('the sqlite3 fallback gives the same results as node:sqlite', () => {
  const { h, count } = withSqliteStub();
  h.addUsage(SESSION, 1234.5, { effort: 'max' });
  h.addUsage('sess-other', 10);
  const viaDefault = h.run('report', { sessionId: SESSION });
  const viaCli = h.run('report', { sessionId: SESSION }, { COPILOT_METER_TEST_SQLITE: 'cli' });
  assert.equal(viaCli.status, 0, viaCli.stderr);
  assert.ok(count() >= 1, 'the fallback ran sqlite3');
  assert.equal(viaCli.stdout, viaDefault.stdout);
  // 1,244.50 credits: printf rounds an exact tie to even, as awk does in the bash hook.
  assert.match(viaCli.stdout, /Month: {3}1,244 \/ 1,900 credits \(\$12\.45\)/);
});

test('the sqlite3 fallback opens the database read-only and in safe mode', () => {
  const { h } = withSqliteStub();
  const args = path.join(h.home, 'sqlite3-args');
  fs.writeFileSync(path.join(h.home, 'bin', 'sqlite3'), `#!/bin/bash\nprintf '%s\\n' "$@" > "${args}"\nexec /usr/bin/sqlite3 "$@"\n`, { mode: 0o755 });
  h.addUsage(SESSION, 5);
  assert.equal(h.run('report', {}, { COPILOT_METER_TEST_SQLITE: 'cli' }).status, 0);
  const argv = fs.readFileSync(args, 'utf8').split('\n');
  assert.ok(argv.includes('-safe') && argv.includes('-readonly'));
  assert.ok(argv.includes('.timeout 2000'));
});

test('a corrupt database fails open on both query paths and is logged', () => {
  for (const mode of ['', 'cli']) {
    const h = hookHome({ impl: 'node' });
    fs.writeFileSync(h.db, 'not a database');
    h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1 });
    const r = h.run('preToolUse', { sessionId: SESSION }, mode ? { COPILOT_METER_TEST_SQLITE: mode } : {});
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '', `allowed (${mode || 'default'})`);
    assert.match(h.log(), /error: usage query failed: .*not a database/);
  }
});

test('the database is not modified by the hook', () => {
  const h = hookHome({ impl: 'node' });
  h.addUsage(SESSION, 5);
  const before = fs.readFileSync(h.db);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 1, HARD_STOP_ASK: 0 });
  h.run('preToolUse', { sessionId: SESSION });
  h.run('postToolUse', { sessionId: SESSION }, { COPILOT_METER_TEST_SQLITE: 'cli' });
  assert.deepEqual(fs.readFileSync(h.db), before);
});
