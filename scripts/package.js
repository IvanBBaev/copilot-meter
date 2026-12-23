// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
// Builds a .vsix without vsce: a VSIX is a zip with a content-types file, a manifest and the
// extension under extension/. The files are the ones package.json "files" names, as in the
// published package. Runs on every platform: no bash, no zip program.
// Usage: node scripts/package.js [--install] [--out <file>]
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CONTENT_TYPES = /** @type {Record<string, string>} */ ({
  '.json': 'application/json', '.js': 'application/javascript', '.md': 'text/markdown', '.png': 'image/png',
  '.woff': 'font/woff', '.sh': 'text/plain', '.cmd': 'text/plain', '': 'text/plain', '.vsixmanifest': 'text/xml',
});

/** @param {unknown} s */
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Every file below `rel`, or `rel` itself, as project-relative paths with forward slashes.
 * @param {string} rel
 * @returns {string[]}
 */
function expand(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.statSync(full).isDirectory()) return [rel];
  return fs.readdirSync(full).sort().flatMap((name) => expand(path.posix.join(rel, name)));
}

/**
 * A zip archive of the entries, deflated.
 * @param {Array<{ name: string, data: Buffer, mode: number }>} entries
 * @returns {Buffer}
 */
function zip(entries) {
  /** @type {Buffer[]} */
  const parts = [];
  /** @type {Buffer[]} */
  const directory = [];
  let offset = 0;
  for (const { name, data, mode } of entries) {
    const file = Buffer.from(name, 'utf8');
    const packed = zlib.deflateRawSync(data);
    // Shared by the local header and the directory: version 2.0, UTF-8 names, deflate, 1980-01-01.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(zlib.crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(file.length, 22);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), common, file, packed);
    // Made by Unix (3), so that the file mode below counts; then comment, disk, attributes, offset.
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02\x14\x03', 'latin1'), common, tail, file);
    offset += 4 + common.length + file.length + packed.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const out = path.resolve(outAt >= 0 && args[outAt + 1] ? args[outAt + 1] : path.join(ROOT, 'dist', `${pkg.name}-${pkg.version}.vsix`));

const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${Object.entries(CONTENT_TYPES).map(([ext, type]) => `  <Default Extension="${ext}" ContentType="${type}"/>`).join('\n')}
</Types>
`;

const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(pkg.name)}" Version="${xml(pkg.version)}" Publisher="${xml(pkg.publisher)}" />
    <DisplayName>${xml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(pkg.description)}</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
`;

// npm always adds package.json; "files" names the rest. A listed file that is missing throws here.
const files = ['package.json', ...pkg.files.flatMap((/** @type {string} */ f) => expand(path.posix.normalize(f).replace(/\/$/, '')))];
for (const f of files) if (!(path.extname(f) in CONTENT_TYPES)) throw new Error(`No content type for ${f}`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, zip([
  { name: '[Content_Types].xml', data: Buffer.from(contentTypes), mode: 0o644 },
  { name: 'extension.vsixmanifest', data: Buffer.from(manifest), mode: 0o644 },
  ...files.map((f) => ({ name: `extension/${f}`, data: fs.readFileSync(path.join(ROOT, f)), mode: f.endsWith('.sh') ? 0o755 : 0o644 })),
]));
console.log(`Built ${out}`);

if (args.includes('--install')) {
  // On Windows "code" is a .cmd file, which only a shell can start.
  const r = process.platform === 'win32'
    ? spawnSync(`code --install-extension "${out}" --force`, { stdio: 'inherit', shell: true })
    : spawnSync('code', ['--install-extension', out, '--force'], { stdio: 'inherit' });
  if (r.error) console.error(`Could not run "code": ${r.error.message}`);
  process.exitCode = r.status ?? 1;
}
