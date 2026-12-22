'use strict';

// Manifest and packaging checks that need no VS Code and no network.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

test('manifest supports every platform and states the runtime floors', () => {
  assert.equal(pkg.os, undefined, 'package.json "os" blocks installs on other platforms');
  assert.equal(pkg.cpu, undefined);
  // node:sqlite without a flag: Node 22.13.0 / 23.4.0. VS Code 1.101 is the first release on
  // Electron 35 (Node 22.15.1) in its extension host.
  assert.equal(pkg.engines.vscode, '^1.101.0');
  assert.equal(pkg.engines.node, '^22.13.0 || >=23.4.0');
  assert.deepEqual(pkg.extensionKind, ['ui']);
  assert.doesNotMatch(JSON.stringify(pkg.scripts), /--target|darwin/, 'one universal VSIX');
  assert.equal(pkg.devDependencies['@types/vscode'], pkg.engines.vscode.replace(/^\^/, ''), 'vsce refuses @types/vscode newer than engines.vscode');
});

test('the Node running the tests can load node:sqlite without a flag', () => {
  const r = spawnSync(process.execPath, ['-e', "require('node:sqlite')"], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  assert.equal(r.status, 0, r.stderr);
});

const NEVER = [/^test\//, /^hook\/state\//, /^hook\/config\.env$/, /^hook\/test-overrides\.json$/, /^docs\//, /^scripts\//, /^\.github\//, /^dist\//, /(^|\/)WORKLOG\.md$/, /(^|\/)CLAUDE(\.local)?\.md$/, /^\.claude\//, /^node_modules\//];

/**
 * Local files an entry point needs: relative require() targets and new Worker() scripts, followed
 * recursively, and files read out of hook/ with path.join(root, 'hook', '<name>').
 * @param {string} entry Project-relative path.
 * @param {Set<string>} [seen]
 */
function needs(entry, seen = new Set()) {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  if (!/\.(c|m)?js$/.test(entry)) return seen;
  const src = fs.readFileSync(path.join(ROOT, entry), 'utf8');
  const dir = path.posix.dirname(entry);
  /** @param {string} rel */
  const follow = (rel) => {
    let target = path.posix.normalize(path.posix.join(dir, rel));
    if (!fs.existsSync(path.join(ROOT, target)) && fs.existsSync(path.join(ROOT, `${target}.js`))) target += '.js';
    needs(target, seen);
  };
  for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) follow(m[1]);
  for (const m of src.matchAll(/path\.join\(\s*__dirname\s*,\s*['"]([\w.-]+\.js)['"]\s*\)/g)) follow(`./${m[1]}`);
  for (const m of src.matchAll(/path\.join\(\s*(?:ROOT|root)\s*,\s*['"]hook['"]\s*,\s*['"]([^'"]+)['"]\s*\)/g)) needs(`hook/${m[1]}`, seen);
  return seen;
}

/** Copies the project (without .git, node_modules, dist) into a temp dir, with files the hook writes. */
function projectCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-guard-pack-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(ROOT, dir, { recursive: true, filter: (src) => !/[\\/](\.git|node_modules|dist|\.claude)$/.test(src) });
  fs.mkdirSync(path.join(dir, 'hook', 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'hook', 'state', 'alerts.log'), 'x\n');
  fs.writeFileSync(path.join(dir, 'hook', 'config.env'), 'TOKEN_ALERT_HARD_STOP=1\n');
  return dir;
}

/** @param {string} cwd @returns {string[]} */
function npmPackFiles(cwd) {
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts'];
  const npmCli = process.env.npm_execpath;
  const r = npmCli && /\.(c|m)?js$/.test(npmCli)
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8' })
    : spawnSync('npm', args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.slice(r.stdout.indexOf('[')))[0].files.map((/** @type {{ path: string }} */ f) => f.path.replace(/\\/g, '/')).sort();
}

/**
 * The runtime modules each entry point needs, and the hook files the installer copies.
 * @param {boolean} [cli] Include the command line, which the npm package ships and package.sh does not.
 */
function runtimeClosure(cli = true) {
  const bins = !cli ? [] : typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin);
  const entries = [path.posix.normalize(pkg.main), ...bins.map((b) => path.posix.normalize(/** @type {string} */ (b))), 'hook/token-alert.js'];
  /** @type {Set<string>} */
  const all = new Set();
  for (const e of entries) for (const f of needs(e)) all.add(f);
  return [...all].sort();
}

test('every runtime module is shipped, and nothing that is not', () => {
  const files = npmPackFiles(projectCopy());
  for (const f of files) for (const re of NEVER) assert.doesNotMatch(f, re, `package must not contain ${f}`);
  const closure = runtimeClosure();
  for (const f of ['db.js', 'worker.js', 'paths.js', 'stats.js', 'hook-lifecycle.js', 'hook/token-alert.js', 'hook/token-alert.sh', 'hook/token-alert.json']) {
    assert.ok(closure.includes(f), `${f} is not reached from an entry point: the check below would not cover it`);
  }
  for (const f of closure) assert.ok(files.includes(f), `${f} is needed at runtime but not in package.json "files"`);
  for (const f of ['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md', pkg.icon]) assert.ok(files.includes(f), f);
  for (const icon of Object.values(pkg.contributes.icons || {})) {
    const font = path.posix.normalize(/** @type {any} */ (icon).default.fontPath);
    assert.ok(files.includes(font), `icon font ${font} is not shipped`);
  }
  // Every shipped .js file is something an entry point loads (no stray modules).
  for (const f of files.filter((x) => x.endsWith('.js'))) assert.ok(closure.includes(f), `${f} is shipped but nothing loads it`);
});

test('scripts/package.sh copies the same runtime files as "files"', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'scripts', 'package.sh'), 'utf8');
  for (const f of runtimeClosure(false)) assert.match(sh, new RegExp(`\\$ROOT/${f.replace(/[.]/g, '\\.')}"`), `package.sh does not copy ${f}`);
});
