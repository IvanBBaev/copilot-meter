// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
// Syntax check of every JavaScript file (node --check) and every shell script (bash -n, when a
// native bash is available) in the project. Cross-platform replacement for a hand-kept list in package.json.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', 'dist', '.git', '.claude', 'docs']);

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const files = walk(ROOT).sort();

/**
 * Whether "bash" runs here. On Windows only Git Bash, MSYS2 or Cygwin count: the bash.exe of WSL
 * starts a Linux system, or fails when none is installed.
 */
function nativeBash() {
  const r = spawnSync('bash', ['-c', 'uname -s'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 && (process.platform !== 'win32' || /^(MINGW|MSYS|CYGWIN)/.test(r.stdout));
}

const hasBash = nativeBash();
let failed = 0;
let checked = 0;
for (const file of files) {
  const rel = path.relative(ROOT, file);
  /** @type {[string, string[]] | null} */
  let cmd = null;
  if (/\.(c|m)?js$/.test(file)) cmd = [process.execPath, ['--check', file]];
  else if (file.endsWith('.sh') && hasBash) cmd = ['bash', ['-n', rel.split(path.sep).join('/')]];
  if (!cmd) continue;
  checked++;
  const r = spawnSync(cmd[0], cmd[1], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) {
    failed++;
    console.error(`FAIL ${rel}\n${r.stderr || r.stdout}`);
  }
}
if (!hasBash) console.log('no native bash: shell scripts were not checked');
console.log(`${checked} files checked, ${failed} failed`);
process.exit(failed ? 1 : 0);
