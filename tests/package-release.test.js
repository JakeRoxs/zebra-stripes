'use strict';

/**
 * Focused verification for scripts/package-release.ps1.
 *
 * The positive paths run the real script against the repository and assert
 * on the produced release archives: exact entry sets, LICENSE at the archive
 * root, and the browser-specific manifest overlays preserved. The negative
 * path runs the script against an isolated temp fixture so the repository
 * itself is never mutated on failure.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'package-release.ps1');
const RELEASE = path.join(ROOT, 'dist', 'release');

/** Exact archive contents: the staged allowlist plus LICENSE at the root. */
const EXPECTED_ENTRIES = [
  'LICENSE',
  'content.css',
  'content.js',
  'icons/zebra-stripes.png',
  'manifest.json',
  'popup.css',
  'popup.html',
  'popup.js',
].sort();

const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const VERSION = MANIFEST.version;

const PWSH = process.platform === 'win32' ? 'pwsh.exe' : 'pwsh';

function havePwsh() {
  const proc = spawnSync(PWSH, ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' });
  return proc.status === 0;
}

function runPackager(args = [], cwd = ROOT) {
  return spawnSync(PWSH, ['-NoProfile', '-File', SCRIPT, ...args], {
    encoding: 'utf8',
    cwd,
    timeout: 300_000,
  });
}

/** List zip entry names via pwsh and .NET compression (no new deps). */
function listEntries(zipPath) {
  const p = zipPath.replace(/\\/g, '/');
  const code =
    "Add-Type -AssemblyName System.IO.Compression.FileSystem;" +
    `$z=[System.IO.Compression.ZipFile]::OpenRead('${p}');` +
    'try { $z.Entries.FullName } finally { $z.Dispose() }';
  const proc = spawnSync(PWSH, ['-NoProfile', '-Command', code], { encoding: 'utf8' });
  assert.equal(proc.status, 0, `listing ${path.basename(zipPath)} failed: ${proc.stderr}`);
  return proc.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

/** Read one entry's text content out of a zip via pwsh. */
function readZipEntry(zipPath, name) {
  const p = zipPath.replace(/\\/g, '/');
  const code =
    "Add-Type -AssemblyName System.IO.Compression.FileSystem;" +
    `$z=[System.IO.Compression.ZipFile]::OpenRead('${p}');` +
    `try { $e = $z.Entries | Where-Object FullName -eq '${name}';` +
    'if (-not $e) { exit 2 }' +
    ' $sr = New-Object System.IO.StreamReader($e.Open());' +
    ' $t = $sr.ReadToEnd(); $sr.Close(); [Console]::Out.Write($t) } finally { $z.Dispose() }';
  const proc = spawnSync(PWSH, ['-NoProfile', '-Command', code], { encoding: 'utf8' });
  assert.equal(proc.status, 0, `reading ${name} from ${path.basename(zipPath)} failed: ${proc.stderr}`);
  return proc.stdout;
}

function snapshot(dir) {
  const files = [];
  const hashes = {};
  const walk = (d, prefix) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(d, entry.name), rel);
      else {
        files.push(rel);
        hashes[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(d, rel.split('/').join(path.sep)))).digest('hex');
      }
    }
  };
  walk(dir, '');
  return { files: files.sort(), hashes };
}

test('package-release.ps1 packages both browser targets with LICENSE at the archive root', (t) => {
  if (!havePwsh()) {
    t.skip('pwsh not available on this host');
    return;
  }

  const proc = runPackager();
  assert.equal(proc.status, 0, `packaging failed (exit ${proc.status}): ${proc.stderr}`);

  for (const target of ['chrome', 'firefox']) {
    const zip = path.join(RELEASE, `zebra-stripes-${target}-${VERSION}.zip`);
    assert.ok(fs.existsSync(zip), `${path.basename(zip)} must exist`);
    assert.deepEqual(
      listEntries(zip),
      EXPECTED_ENTRIES,
      `${target} archive must contain exactly the staged allowlist plus LICENSE`,
    );
  }

  // The chrome manifest inside the archive is byte-identical to the
  // repository source; the firefox manifest carries the gecko overlay.
  const chromeZip = path.join(RELEASE, `zebra-stripes-chrome-${VERSION}.zip`);
  const firefoxZip = path.join(RELEASE, `zebra-stripes-firefox-${VERSION}.zip`);

  assert.equal(
    readZipEntry(chromeZip, 'manifest.json'),
    fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'),
    'chrome archive manifest must be byte-identical to the repository source',
  );
  const firefoxManifest = JSON.parse(readZipEntry(firefoxZip, 'manifest.json'));
  assert.equal(
    firefoxManifest.browser_specific_settings.gecko.id,
    'zebra-stripes@extensions.invalid',
    'firefox archive must preserve the checked-in gecko overlay',
  );

  // No signing or store metadata leaked into either archive.
  for (const zip of [chromeZip, firefoxZip]) {
    assert.ok(
      !listEntries(zip).some((e) => /\.(pem|sig|crx|xpi)$/.test(e)),
      'no signing/store artifacts may appear in release archives',
    );
  }
});

test('tag mismatch fails before building and preserves prior release artifacts', (t) => {
  if (!havePwsh()) {
    t.skip('pwsh not available on this host');
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zebra-release-test-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'package-release.ps1'));
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(MANIFEST, null, 2));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(PKG, null, 2));

    // Prior artifacts from an earlier release must survive the mismatch.
    const rel = path.join(root, 'dist', 'release');
    fs.mkdirSync(rel, { recursive: true });
    for (const target of ['chrome', 'firefox']) {
      fs.writeFileSync(
        path.join(rel, `zebra-stripes-${target}-0.0.1.zip`),
        `prior ${target} archive`,
      );
    }
    const before = snapshot(rel);

    const proc = spawnSync(
      PWSH,
      ['-NoProfile', '-File', path.join(root, 'scripts', 'package-release.ps1'), '-Tag', 'v9.9.9'],
      { encoding: 'utf8', cwd: root },
    );
    assert.equal(proc.status, 1, `expected exit 1, got ${proc.status}: ${proc.stdout}`);
    assert.match(proc.stderr, /v9\.9\.9/, 'stderr must name the supplied tag');
    assert.match(proc.stderr, /v0\.2\.5/, 'stderr must name the expected tag from the manifest');

    // No build or write happened: the seeded artifacts are untouched and
    // no version-named archive was created.
    assert.deepEqual(snapshot(rel), before, 'prior release artifacts must be untouched');
    assert.ok(
      !fs.readdirSync(rel).some((f) => f.includes(VERSION)),
      'no archive for the mismatched run may be written',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});