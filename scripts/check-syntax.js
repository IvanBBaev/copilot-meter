// @ts-check
// Syntax check of every JavaScript file (node --check) and every shell script (bash -n, when bash
// is available) in the project. Cross-platform replacement for a hand-kept list in package.json.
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
const hasBash = spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;
let failed = 0;
let checked = 0;
for (const file of files) {
  const rel = path.relative(ROOT, file);
  /** @type {[string, string[]] | null} */
  let cmd = null;
  if (/\.(c|m)?js$/.test(file)) cmd = [process.execPath, ['--check', file]];
  else if (file.endsWith('.sh') && hasBash) cmd = ['bash', ['-n', file]];
  if (!cmd) continue;
  checked++;
  const r = spawnSync(cmd[0], cmd[1], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed++;
    console.error(`FAIL ${rel}\n${r.stderr || r.stdout}`);
  }
}
if (!hasBash) console.log('bash not found: shell scripts were not checked');
console.log(`${checked} files checked, ${failed} failed`);
process.exit(failed ? 1 : 0);
