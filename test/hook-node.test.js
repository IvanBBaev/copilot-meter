'use strict';

// Implementation-specific parts of the two hooks. The shared behaviour runs against both
// implementations in hook.test.js.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, hookHome, decision } = require('./helpers');
const { spawn } = require('child_process');
const { BASH_OK, waitFor, assertScratch } = require('./hook-helpers');
const { scriptVersion } = require('../hook-lifecycle');

/** @param {string} name @param {() => void | Promise<void>} fn */
const test = (name, fn) => nodeTest(name, fn);
const bashOnly = { skip: BASH_OK ? false : 'the bash hook needs /bin/bash and /usr/bin/sqlite3' };
const SESSION = 'sess-node-1';

/** A hook home whose bin/ holds a sqlite3 stub that records each call (it is never on the hook's PATH). */
function withSqliteStub(/** @type {'node' | 'bash'} */ impl = 'node') {
  const h = hookHome({ impl });
  const calls = path.join(h.home, 'sqlite3-calls');
  fs.writeFileSync(path.join(h.home, 'bin', 'sqlite3'), `#!/bin/sh\necho call >> "${calls}"\nexec /usr/bin/sqlite3 "$@"\n`, { mode: 0o755 });
  const count = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0);
  return { h, count };
}

test('both implementations declare the same HOOK_VERSION', () => {
  const sh = scriptVersion(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8'));
  const js = scriptVersion(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.js'), 'utf8'));
  assert.ok(sh >= 4);
  assert.equal(js, sh);
});

test('the Node.js hook reads usage with node:sqlite (no sqlite3 process, no noise on stderr)', () => {
  const { h, count } = withSqliteStub();
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_ASK: 0 });
  const r = h.run('preToolUse', { sessionId: SESSION });
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.equal(count(), 0);
  assert.equal(r.stderr, '', 'no ExperimentalWarning or other noise on stderr');
});

nodeTest('the bash hook gives the same report as the Node.js hook; 1,244.50 credits round to even', { ...bashOnly }, () => {
  const out = /** @type {Record<string, string>} */ ({});
  for (const impl of /** @type {const} */ (['node', 'bash'])) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 1234.5, { effort: 'max' });
    h.addUsage('sess-other', 10);
    const r = h.run('report', { sessionId: SESSION });
    assert.equal(r.status, 0, r.stderr);
    out[impl] = r.stdout;
  }
  assert.equal(out.bash, out.node);
  // printf rounds an exact tie to even, as awk does in the bash hook.
  assert.match(out.node, /Month: {3}1,244 \/ 1,900 credits \(\$12\.45\)/);
});

nodeTest('the bash hook opens the database read-only and in safe mode, with a busy timeout', { ...bashOnly }, () => {
  const text = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8');
  const calls = text.split('\n').filter((l) => /"\$SQLITE" .*"\$DB"/.test(l));
  assert.ok(calls.length >= 2, 'usage and session lookups');
  for (const l of calls) {
    assert.match(l, /-safe -readonly/);
    assert.match(l, /-cmd '\.timeout 2000'/);
  }
  // The payload parser has no database at all.
  assert.match(text, /"\$SQLITE" -safe -batch -noheader -list -separator '\|' :memory:/);
});

test('a corrupt database is logged in both implementations and denies, or allows with fail-closed off', () => {
  for (const impl of BASH_OK ? /** @type {const} */ (['node', 'bash']) : /** @type {const} */ (['node'])) {
    const h = hookHome({ impl });
    fs.writeFileSync(h.db, 'not a database');
    h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1 });
    const closed = h.run('preToolUse', { sessionId: SESSION });
    assert.equal(closed.status, 0);
    assert.equal(JSON.parse(closed.stdout).permissionDecision, 'deny', `denied (${impl})`);
    assert.match(h.log(), /error: usage query failed: .*not a database/);
    h.config({ HARD_STOP: 1, HARD_STOP_DAY: 1, HARD_STOP_FAIL_CLOSED: 0 });
    const open = h.run('preToolUse', { sessionId: SESSION });
    assert.deepEqual([open.status, open.stdout], [0, ''], `allowed (${impl})`);
  }
});

test('the database is not modified by either hook', () => {
  for (const impl of BASH_OK ? /** @type {const} */ (['node', 'bash']) : /** @type {const} */ (['node'])) {
    const h = hookHome({ impl });
    h.addUsage(SESSION, 5);
    const before = fs.readFileSync(h.db);
    h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 1, HARD_STOP_ASK: 0 });
    h.run('preToolUse', { sessionId: SESSION });
    h.run('postToolUse', { sessionId: SESSION });
    assert.deepEqual(fs.readFileSync(h.db), before, impl);
  }
});

// Copilot CLI denies a preToolUse call whose hook exits non-zero, so token-alert.js ends every
// hook event with 0, whatever happens.

/**
 * Runs token-alert.js directly (not through token-alert.sh) with `preload` loaded first.
 * @param {ReturnType<typeof hookHome>} h @param {string} event @param {string} [preload] @param {Record<string, string>} [env]
 */
function startNode(h, event, preload = '', env = {}) {
  const fullEnv = h.env(env);
  assertScratch(h.home, h.hookDir, fullEnv);
  const args = [...(preload ? ['-r', preload] : []), h.paths.nodeScript, event];
  const child = spawn(process.execPath, args, { env: fullEnv });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  /** @type {Promise<{ status: number|null, signal: string|null, stdout: string, stderr: string }>} */
  const done = new Promise((resolve) => child.on('close', (status, signal) => resolve({ status, signal, stdout: stdout.trim(), stderr })));
  return { child, done };
}

for (const kind of ['uncaughtException', 'unhandledRejection']) {
  nodeTest(`preToolUse: an ${kind} while the dialog is open exits 0: allowed, or denied when hard stops fail closed`, async () => {
    for (const failClosed of [0, 1]) {
      const h = hookHome({ impl: 'node' });
      const preload = path.join(h.home, 'boom.js');
      fs.writeFileSync(preload, kind === 'uncaughtException'
        ? "setTimeout(() => { throw new Error('boom'); }, 300);\n"
        : "setTimeout(() => { Promise.reject(new Error('boom')); }, 300);\n");
      h.addUsage(SESSION, 500);
      h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100, HARD_STOP_FAIL_CLOSED: failClosed });
      const run = startNode(h, 'preToolUse', preload, { STUB_SLEEP: '20' });
      run.child.stdin.end(JSON.stringify({ sessionId: SESSION, toolName: 'bash', toolArgs: {} }));
      const r = await run.done;
      assert.deepEqual([r.status, r.signal], [0, null], r.stderr);
      if (failClosed) assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
      else assert.equal(r.stdout, '');
      assert.match(fs.readFileSync(path.join(h.state, 'alerts.log'), 'utf8'), /hook failed: boom/);
    }
  });
}

nodeTest('preToolUse: SIGTERM outside the dialog exits 0 with no decision', { skip: process.platform === 'win32' && 'Windows ends a process without a signal it can handle' }, async () => {
  const h = hookHome({ impl: 'node' });
  h.addUsage(SESSION, 5);
  // Tells when the hook listens for the signal: how long Node.js takes to start varies.
  const ready = path.join(h.home, 'ready');
  const preload = path.join(h.home, 'ready.js');
  fs.writeFileSync(preload, `const { on } = process; process.on = function (e, f) { const r = on.call(this, e, f); if (e === 'SIGTERM') require('fs').writeFileSync(${JSON.stringify(ready)}, ''); return r; };\n`);
  const run = startNode(h, 'preToolUse', preload);
  // Still reading stdin: the signal is handled once the read returns.
  await waitFor(() => fs.existsSync(ready), 'the hook to start');
  run.child.kill('SIGTERM');
  run.child.stdin.end(JSON.stringify({ sessionId: SESSION }));
  const r = await run.done;
  assert.deepEqual([r.status, r.signal, r.stdout], [0, null, '']);
});

nodeTest('preToolUse through token-alert.sh: SIGTERM during the dialog is passed on and answered with Stop, exit 0', { skip: process.platform === 'win32' && 'POSIX launcher' }, async () => {
  const h = hookHome({ impl: 'node' });
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  const run = h.start('preToolUse', { sessionId: SESSION }, { STUB_SLEEP: '20' });
  await waitFor(() => h.dialogs() > 0, 'the dialog to open');
  run.child.kill('SIGTERM');
  const r = await run.done;
  assert.equal(r.status, 0);
  assert.equal(decision(r.stdout)?.permissionDecision, 'deny');
  assert.match(r.stdout, /Nobody answered the confirmation question in time/);
  assert.ok(fs.existsSync(path.join(h.state, `sess-${SESSION}.json`)), 'the Node.js hook answered, not the bash fallback');
  assert.doesNotMatch(h.log(), /hook runtime failed/);
});

nodeTest('preToolUse: an unexpected error while the dialog is open releases the lock and is not recorded as Stop', async () => {
  const h = hookHome({ impl: 'node' });
  const preload = path.join(h.home, 'boom.js');
  fs.writeFileSync(preload, `const t = setInterval(() => { if (require('fs').existsSync(${JSON.stringify(path.join(h.home, 'stub-calls.jsonl'))})) { clearInterval(t); throw new Error('boom'); } }, 20);\n`);
  h.addUsage(SESSION, 500);
  h.config({ HARD_STOP: 1, HARD_STOP_SESSION: 100 });
  const run = startNode(h, 'preToolUse', preload, { STUB_SLEEP: '20' });
  run.child.stdin.end(JSON.stringify({ sessionId: SESSION }));
  assert.equal((await run.done).status, 0);
  assert.equal(fs.existsSync(path.join(h.state, `ask-${SESSION}.lock`)), false);
  assert.equal(h.stateFile(`stopped-${SESSION}`), null);
});

test('WIN-14: folders are removed with retries', () => {
  const { rm } = require('../hook/token-alert');
  const real = fs.rmSync;
  /** @type {any[]} */
  const seen = [];
  fs.rmSync = (_f, o) => { seen.push(o); };
  try {
    rm('a', 'b');
  } finally {
    fs.rmSync = real;
  }
  assert.equal(seen.length, 2);
  for (const o of seen) assert.ok(o.recursive && o.force && o.maxRetries > 0 && o.retryDelay > 0);
});

test('WIN-21: report and its error text are written synchronously, before process.exit', () => {
  const h = hookHome({ impl: 'node' });
  h.addUsage(SESSION, 5);
  // Streams that lose everything stand in for an asynchronous write cut off by process.exit.
  const preload = path.join(h.home, 'lossy.js');
  fs.writeFileSync(preload, 'process.stdout.write = () => true;\nprocess.stderr.write = () => true;\n');
  const { spawnSync } = require('child_process');
  const report = () => {
    assertScratch(h.home, h.hookDir, h.env());
    return spawnSync(process.execPath, ['-r', preload, h.paths.nodeScript, 'report'], { env: h.env(), encoding: 'utf8' });
  };
  assert.match(report().stdout, /^Month: /m);
  fs.writeFileSync(h.db, 'garbage');
  const bad = report();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /usage query failed/);
});
