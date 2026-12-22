'use strict';

// Manifest and packaging checks that need no VS Code and no network.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { ROOT, tempDir } = require('./helpers');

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
  const dir = tempDir('spend-guard-pack-');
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
 * @param {boolean} [cli] Include the command line, which the npm package ships and the VSIX does not.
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
  // The .cmd launcher is named here as well: npm leaves out a listed file that is missing.
  for (const f of ['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'hook/token-alert.cmd', pkg.icon]) assert.ok(files.includes(f), f);
  for (const icon of Object.values(pkg.contributes.icons || {})) {
    const font = path.posix.normalize(/** @type {any} */ (icon).default.fontPath);
    assert.ok(files.includes(font), `icon font ${font} is not shipped`);
  }
  // Every shipped .js file is something an entry point loads (no stray modules).
  for (const f of files.filter((x) => x.endsWith('.js'))) assert.ok(closure.includes(f), `${f} is shipped but nothing loads it`);
});

/**
 * The files in a zip archive, by name.
 * @param {string} file
 * @returns {Map<string, Buffer>}
 */
function unzip(file) {
  const b = fs.readFileSync(file);
  const end = b.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  /** @type {Map<string, Buffer>} */
  const out = new Map();
  let at = b.readUInt32LE(end + 16);
  for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
    const name = b.toString('utf8', at + 46, at + 46 + b.readUInt16LE(at + 28));
    const local = b.readUInt32LE(at + 42);
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const data = zlib.inflateRawSync(b.subarray(start, start + b.readUInt32LE(at + 20)));
    assert.equal(zlib.crc32(data), b.readUInt32LE(at + 16), `checksum of ${name}`);
    out.set(name, data);
    at += 46 + b.readUInt16LE(at + 28) + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  return out;
}

test('npm run package builds a .vsix with the same files as the npm package', () => {
  const out = path.join(tempDir(), 'test.vsix');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'package.js'), '--out', out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const vsix = unzip(out);
  const names = [...vsix.keys()];
  assert.deepEqual(names.filter((f) => !f.startsWith('extension/')), ['[Content_Types].xml', 'extension.vsixmanifest']);
  assert.deepEqual(names.filter((f) => f.startsWith('extension/')).map((f) => f.slice('extension/'.length)).sort(), npmPackFiles(projectCopy()));
  for (const f of ['package.json', 'hook/token-alert.cmd', pkg.icon]) assert.deepEqual(vsix.get(`extension/${f}`), fs.readFileSync(path.join(ROOT, f)), f);
});

test('npm scripts need no POSIX shell', () => {
  for (const [name, script] of Object.entries(pkg.scripts)) assert.doesNotMatch(script, /\bbash\b|\bsh\b|\.sh\b|^\w+=|[$;`']/, name);
});

test('hook/token-alert.cmd is ASCII with CRLF line ends, the shell script LF', () => {
  const cmd = fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.cmd'), 'latin1');
  assert.match(cmd, /^[\t\r\n\x20-\x7e]+$/);
  assert.doesNotMatch(cmd, /(^|[^\r])\n/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'hook', 'token-alert.sh'), 'utf8'), /\r/);
});
