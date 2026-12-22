'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { tempDir } = require('./helpers');
const { acquireLock, releaseLock, readLock, pidAlive } = require('../owner-lock');

const STALE = 30 * 60 * 1000;
const alive = () => true;

test('the first window takes the lock, a second one does not', () => {
  const file = path.join(tempDir(), 'storage', 'history.lock');
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 101, now: 1000, isAlive: alive }), true);
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 202, now: 2000, isAlive: alive }), false);
  assert.deepEqual(readLock(file), { pid: 101, at: 1000 });
});

test('the owner renews its heartbeat', () => {
  const file = path.join(tempDir(), 'history.lock');
  acquireLock(file, { staleMs: STALE, pid: 101, now: 1000, isAlive: alive });
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 101, now: 5000, isAlive: alive }), true);
  assert.equal(readLock(file)?.at, 5000);
  // Renewed, so not stale for the other window yet.
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 202, now: 5000 + STALE - 1, isAlive: alive }), false);
});

test('a stale heartbeat is taken over, and the old owner steps down', () => {
  const file = path.join(tempDir(), 'history.lock');
  acquireLock(file, { staleMs: STALE, pid: 101, now: 1000, isAlive: alive });
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 202, now: 1000 + STALE + 1, isAlive: alive }), true);
  assert.equal(readLock(file)?.pid, 202);
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 101, now: 1000 + STALE + 2, isAlive: alive }), false);
});

test('a dead owner is taken over at once', () => {
  const file = path.join(tempDir(), 'history.lock');
  acquireLock(file, { staleMs: STALE, pid: 101, now: 1000, isAlive: alive });
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 202, now: 1001, isAlive: (pid) => pid !== 101 }), true);
});

test('a garbage or empty lock file is taken over', () => {
  const file = path.join(tempDir(), 'history.lock');
  fs.writeFileSync(file, '{"pid":');
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 202, now: 1, isAlive: alive }), true);
  fs.writeFileSync(file, '');
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 303, now: 2, isAlive: alive }), true);
  assert.equal(readLock(file)?.pid, 303);
});

test('release removes only an own lock', () => {
  const file = path.join(tempDir(), 'history.lock');
  acquireLock(file, { staleMs: STALE, pid: 101, now: 1, isAlive: alive });
  releaseLock(file, 202);
  assert.equal(readLock(file)?.pid, 101);
  releaseLock(file, 101);
  assert.equal(fs.existsSync(file), false);
  releaseLock(file, 101);
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 202, now: 2, isAlive: alive }), true);
});

test('pidAlive: this process yes, an exited child no', () => {
  assert.equal(pidAlive(process.pid), true);
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  assert.equal(pidAlive(Number(child.stdout)), false);
});

test('real pids: a lock of an exited process is taken over with the default liveness check', () => {
  const file = path.join(tempDir(), 'history.lock');
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(file, JSON.stringify({ pid: Number(child.stdout), at: Date.now() }));
  assert.equal(acquireLock(file, { staleMs: STALE }), true);
  assert.equal(readLock(file)?.pid, process.pid);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp')), []);
});

test('WIN-13: a renewal retries a busy lock file; when it stays busy, no temp file is left', (t) => {
  const file = path.join(tempDir(), 'history.lock');
  acquireLock(file, { staleMs: STALE, pid: 101, now: 1000, isAlive: alive });
  const rename = fs.renameSync;
  let left = 3;
  const m = t.mock.method(fs, 'renameSync', (/** @type {string} */ a, /** @type {string} */ b) => {
    if (left-- > 0) throw Object.assign(new Error('busy'), { code: left ? 'EPERM' : 'EBUSY' });
    rename(a, b);
  });
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 101, now: 5000, isAlive: alive }), true);
  assert.equal(readLock(file)?.at, 5000);
  left = Infinity;
  assert.equal(acquireLock(file, { staleMs: STALE, pid: 101, now: 9000, isAlive: alive }), false);
  assert.ok(m.mock.callCount() < 15, 'gives up');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['history.lock']);
  assert.deepEqual(readLock(file), { pid: 101, at: 5000 }, 'the old lock stays');
});
