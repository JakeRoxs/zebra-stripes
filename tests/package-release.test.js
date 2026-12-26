'use strict';

/**
 * Node-only verification for scripts/package-release.js.
 *
 * Each test runs a copy of the repository in an isolated temp root, because the
 * packager resolves ROOT from its own script location. Archives are read by a
 * small independent ZIP inspector on node:zlib that shares no code with
 * scripts/lib/zip.js, so a packaging bug cannot hide behind a shared reader.
 * No npm dependencies.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { createZip } = require('../scripts/lib/zip.js');

const ROOT = path.join(__dirname, '..');
const TARGETS = ['chrome', 'firefox'];
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const VERSION = MANIFEST.version;
const OVERLAY = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'firefox.json'), 'utf8'))
  .browser_specific_settings;
const REAL_PKG = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
const REAL_MANIFEST = fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8');

/** Exact archive contents: the staged allowlist plus LICENSE at the root. */
const EXPECTED_ENTRIES = [
  'LICENSE', 'manifest.json', 'popup.css', 'popup.html', 'popup.js', 'shared/config.js',
  'content.css', 'content.js', 'icons/zebra-stripes16.png', 'icons/zebra-stripes32.png',
  'icons/zebra-stripes48.png', 'icons/zebra-stripes128.png',
].sort();

/** Fixtures and helpers */

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Sorted `rel hash` list of a directory tree; a missing dir is empty. */
function hashTree(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (d, prefix) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
      else out.push(`${rel} ${sha256(path.join(dir, ...rel.split('/'))).slice(0, 12)}`);
    }
  };
  walk(dir, '');
  return out.sort();
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Copy the repository into a temp root; the packager's ROOT resolves there. */
function makeRepoCopy() {
  const root = mkTmp('zebra-release-');
  const rels = [...EXPECTED_ENTRIES, 'package.json', 'config/firefox.json'];
  for (const rel of rels) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(path.join(ROOT, ...rel.split('/')), abs);
  }
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  return root;
}

/** Seed prior release artifacts so a failed run must preserve them. */
function seedPriorArtifacts(root) {
  const rel = path.join(root, 'dist', 'release');
  fs.mkdirSync(rel, { recursive: true });
  for (const target of TARGETS) {
    fs.writeFileSync(path.join(rel, `zebra-stripes-${target}-0.0.1.zip`), `prior ${target}`);
  }
  return rel;
}

function runPackager(root, args = []) {
  const proc = spawnSync(process.execPath,
    [path.join(root, 'scripts', 'package-release.js'), ...args],
    { encoding: 'utf8', cwd: root, timeout: 300_000 });
  return { status: proc.status, stderr: proc.stderr ?? '' };
}

/** Create a symlink/junction; false when the platform cannot (caller skips). */
function trySymlink(from, to, kind) {
  const effective = process.platform === 'win32' && kind === 'dir' ? 'junction' : kind;
  try {
    fs.symlinkSync(to, from, effective);
    return true;
  } catch (err) {
    const code = err?.code ?? '';
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(code)) return false;
    throw err;
  }
}

/** Read-only ZIP inspector */

const ZIP_LOCAL = 0x04034b50;
const ZIP_CD = 0x02014b50;
const ZIP_EOCD = 0x06054b50;

/** Parse a release archive; the EOCD is the final 22 bytes (no comment). */
function parseZip(buf) {
  const eocd = buf.length - 22;
  if (eocd < 0 || buf.readUInt32LE(eocd) !== ZIP_EOCD) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const end = p + buf.readUInt32LE(eocd + 12);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== ZIP_CD) throw new Error('bad central directory signature');
    const nl = buf.readUInt16LE(p + 28);
    entries.push({
      name: buf.toString('utf8', p + 46, p + 46 + nl),
      method: buf.readUInt16LE(p + 10),
      crc: buf.readUInt32LE(p + 16),
      compSize: buf.readUInt32LE(p + 20),
      plainSize: buf.readUInt32LE(p + 24),
      offset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  if (p !== end) throw new Error('central directory size mismatch');
  return entries;
}

/** Read one entry, verifying uncompressed size and CRC-32. */
function readEntry(buf, e) {
  const p = e.offset;
  if (buf.readUInt32LE(p) !== ZIP_LOCAL) throw new Error('bad local file header');
  const s = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const raw = buf.subarray(s, s + e.compSize);
  let data;
  if (e.method === 0) data = raw;
  else if (e.method === 8) data = zlib.inflateRawSync(raw);
  else throw new Error(`unsupported compression method ${e.method}`);
  if (data.length !== e.plainSize) throw new Error(`size mismatch for ${e.name}`);
  if (zlib.crc32(data) !== e.crc) throw new Error(`CRC mismatch for ${e.name}`);
  return data;
}

function listEntries(zipPath) {
  return parseZip(fs.readFileSync(zipPath)).map((e) => e.name).sort();
}

function readZipEntry(zipPath, name) {
  const buf = fs.readFileSync(zipPath);
  const e = parseZip(buf).find((x) => x.name === name);
  if (!e) throw new Error(`entry not found: ${name}`);
  return readEntry(buf, e).toString('utf8');
}

/** Packaging happy path */

test('packages both targets with the exact allowlist, LICENSE, and overlay', () => {
  const root = makeRepoCopy();
  try {
    const proc = runPackager(root);
    assert.equal(proc.status, 0, `packaging failed (exit ${proc.status}): ${proc.stderr}`);

    const release = path.join(root, 'dist', 'release');
    for (const target of TARGETS) {
      const zip = path.join(release, `zebra-stripes-${target}-${VERSION}.zip`);
      assert.ok(fs.existsSync(zip), `${target} archive must exist`);
      assert.deepEqual(listEntries(zip), EXPECTED_ENTRIES,
        `${target} archive must contain exactly the staged allowlist plus LICENSE`);
    }

    const chromeZip = path.join(release, `zebra-stripes-chrome-${VERSION}.zip`);
    const firefoxZip = path.join(release, `zebra-stripes-firefox-${VERSION}.zip`);

    // The chrome manifest is byte-identical to the repository source; the
    // firefox manifest carries the checked-in gecko overlay.
    assert.equal(readZipEntry(chromeZip, 'manifest.json'),
      fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'),
      'chrome archive manifest must be byte-identical to the repository source');
    const firefoxManifest = JSON.parse(readZipEntry(firefoxZip, 'manifest.json'));
    assert.equal(firefoxManifest.browser_specific_settings.gecko.id, OVERLAY.gecko.id,
      'firefox archive must preserve the checked-in gecko overlay');
    assert.deepEqual(firefoxManifest.browser_specific_settings.gecko_android, OVERLAY.gecko_android,
      'firefox archive must preserve the Android overlay');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an exact --tag v<version> is accepted', () => {
  const root = makeRepoCopy();
  try {
    const proc = runPackager(root, ['--tag', `v${VERSION}`]);
    assert.equal(proc.status, 0, `exact tag must be accepted, got: ${proc.stderr}`);
    for (const target of TARGETS) {
      const zip = path.join(root, 'dist', 'release', `zebra-stripes-${target}-${VERSION}.zip`);
      assert.ok(fs.existsSync(zip), `${target} archive must exist for an exact tag`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an exact --tag=v<version> equals form is accepted', () => {
  const root = makeRepoCopy();
  try {
    const proc = runPackager(root, [`--tag=v${VERSION}`]);
    assert.equal(proc.status, 0, `equals-form tag must be accepted, got: ${proc.stderr}`);
    for (const target of TARGETS) {
      const zip = path.join(root, 'dist', 'release', `zebra-stripes-${target}-${VERSION}.zip`);
      assert.ok(fs.existsSync(zip), `${target} archive must exist for an equals-form tag`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Preflight: table-driven failures before any build or write */

const PREFLIGHT_CASES = [
  { name: 'a mismatched tag', args: ['--tag', 'v9.9.9'],
    stderr: /--tag 'v9\.9\.9' does not match/ },
  { name: 'a tag missing the v prefix', args: ['--tag', VERSION],
    stderr: /does not match manifest\.json\/package\.json version/ },
  { name: 'a diverged package.json version', args: [],
    stderr: /package\.json version '9\.9\.9' does not match manifest\.json version/,
    mutate: (root) => {
      const p = path.join(root, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
      pkg.version = '9.9.9';
      fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n');
    } },
  { name: 'a non-numeric manifest version', args: [],
    stderr: /manifest\.json: version '\d+\.\d+\.\d+-beta' is not a dotted numeric version/,
    mutate: (root) => {
      const p = path.join(root, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(p, 'utf8'));
      manifest.version = `${VERSION}-beta`;
      fs.writeFileSync(p, JSON.stringify(manifest, null, 2) + '\n');
    } },
  { name: 'a missing manifest.json', args: [],
    stderr: /manifest\.json: could not be read/,
    mutate: (root) => fs.rmSync(path.join(root, 'manifest.json')) },
  { name: 'a --tag with no value', args: ['--tag'],
    stderr: /--tag requires a version argument/ },
  { name: 'an empty --tag= value', args: ['--tag='],
    stderr: /--tag requires a version argument/ },
  { name: 'a duplicate --tag', args: ['--tag', 'v1.0.0', '--tag', 'v1.0.0'],
    stderr: /duplicate --tag/ },
  { name: 'an unknown trailing argument', args: ['--bogus'],
    stderr: /unknown argument: --bogus/ },
];

for (const c of PREFLIGHT_CASES) {
  test(`preflight rejects ${c.name}`, () => {
    const root = makeRepoCopy();
    try {
      c.mutate?.(root);
      const rel = seedPriorArtifacts(root);
      const before = hashTree(path.join(root, 'dist'));

      const proc = runPackager(root, c.args);
      assert.equal(proc.status, 1, `must exit 1, got ${proc.status}: ${proc.stderr}`);
      assert.match(proc.stderr, c.stderr);
      assert.deepEqual(hashTree(path.join(root, 'dist')), before,
        'no build or write may happen before the contract is satisfied');
      assert.ok(!fs.readdirSync(rel).some((f) => f.includes(VERSION)),
        'no archive for the rejected version may be written');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('preflight validates both browser targets', (t) => {
  const root = makeRepoCopy();
  const outside = mkTmp('zebra-release-outside-');
  try {
    // chrome stays clean; only firefox is linked, so the loop must reach it.
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    if (!trySymlink(path.join(root, 'dist', 'firefox'), outside, 'dir')) {
      t.skip('platform cannot create directory symlinks');
      return;
    }
    const proc = runPackager(root);
    assert.equal(proc.status, 1, `must be rejected, got: ${proc.stderr}`);
    assert.match(proc.stderr, /dist\/firefox validation failed/,
      'the firefox target must be named, proving chrome passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

/** Output safety: symlinks and junctions */

test('dist/release symlinked outside the repository root is rejected', (t) => {
  const root = makeRepoCopy();
  const outside = mkTmp('zebra-release-outside-');
  try {
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    if (!trySymlink(path.join(root, 'dist', 'release'), outside, 'dir')) {
      t.skip('platform cannot create directory symlinks');
      return;
    }
    const proc = runPackager(root);
    assert.equal(proc.status, 1, `a linked release directory must be rejected, got: ${proc.stderr}`);
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing may be written through the link');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a symlinked release archive is rejected without writing through it', (t) => {
  const root = makeRepoCopy();
  const outside = mkTmp('zebra-release-outside-');
  try {
    const targetFile = path.join(outside, 'precious.zip');
    fs.writeFileSync(targetFile, 'do not overwrite');
    const rel = path.join(root, 'dist', 'release');
    fs.mkdirSync(rel, { recursive: true });
    const zipName = `zebra-stripes-chrome-${VERSION}.zip`;
    if (!trySymlink(path.join(rel, zipName), targetFile, 'file')) {
      t.skip('platform cannot create file symlinks');
      return;
    }
    const proc = runPackager(root);
    assert.equal(proc.status, 1, `the linked archive must be rejected, got: ${proc.stderr}`);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), 'do not overwrite',
      'the symlink target outside the root must never be written through');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

/** Direct zip writer guard */

test('createZip rejects non-Buffer entry data with a TypeError', () => {
  assert.throws(
    () => createZip([{ name: 'a.txt', data: 'plain string' }]),
    (err) => err instanceof TypeError && /must have Buffer data/.test(err.message)
  );
});

/** Guard */

test('the real repository package.json and manifest.json were not mutated', () => {
  assert.equal(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'), REAL_PKG,
    'no test may rewrite the real package.json');
  assert.equal(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'), REAL_MANIFEST,
    'no test may rewrite the real manifest.json');
});
