#!/usr/bin/env node
'use strict';

/**
 * Dependency-free local release packaging for the Zebra Stripes extension.
 *
 * Runs the existing build API for both browser targets, then zips each
 * staged payload plus the repository LICENSE into
 * dist/release/zebra-stripes-<target>-<version>.zip.
 *
 * No external dependencies: the build API is the only build step, and
 * compression uses node:zlib. Run with Node.js >= 24.
 *
 * Version contract: the version in manifest.json is authoritative and must
 * equal package.json. An optional --tag v<version> must match that version
 * exactly; a mismatch fails before any build or write happens.
 *
 * Output safety: dist/release is inspected for symlink/junction before any
 * write. Replacement of an existing archive is exact-path only, never a
 * broad delete. The staged payload is re-checked against the fixed allowlist
 * after the builds so only the exact runtime payload is zipped.
 *
 * The archives are unsigned, unpacked extension payloads. No store or
 * signing metadata is produced.
 *
 * Usage: node scripts/package-release.js [--tag v<version>]
 */

const fs = require('node:fs');
const path = require('node:path');
const { build, TARGETS } = require('./build.js');
const { EXTENSION_FILES, validateTarget } = require('./lib/extension-files.js');
const { createZip } = require('./lib/zip.js');

const ROOT = path.resolve(__dirname, '..');
const VERSION_RE = /^\d+(\.\d+)*$/;

class PackagingError extends Error {}

function fail(message) {
  throw new PackagingError(message);
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  let tag = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tag') {
      if (tag !== null) fail('duplicate --tag');
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) fail('--tag requires a version argument');
      tag = v;
      i++;
    } else if (a.startsWith('--tag=')) {
      if (tag !== null) fail('duplicate --tag');
      tag = a.slice('--tag='.length);
      if (!tag) fail('--tag requires a version argument');
    } else {
      rest.push(a);
    }
  }
  if (rest.length > 0) fail(`unknown argument: ${rest[0]}`);
  return { tag };
}

// ---------------------------------------------------------------------------
// Version contract
// ---------------------------------------------------------------------------

function readVersion(file) {
  let text;
  try {
    text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  } catch (e) {
    fail(`${file}: could not be read (${e.message})`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    fail(`${file}: invalid JSON (${e.message})`);
  }
  const v = json.version;
  if (!v || typeof v !== 'string') fail(`${file}: missing version`);
  if (!VERSION_RE.test(v)) fail(`${file}: version '${v}' is not a dotted numeric version`);
  return v;
}

// ---------------------------------------------------------------------------
// Output safety
// ---------------------------------------------------------------------------

function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function inspectZipDest(zipPath) {
  let stat;
  try {
    stat = fs.lstatSync(zipPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return; // does not exist yet; fine
    fail(`could not inspect release archive ${zipPath}: ${err?.message ?? ''}`);
  }
  if (stat.isSymbolicLink()) fail(`release archive is a symlink or junction: ${zipPath}`);
  if (!stat.isFile()) fail(`release archive is not a regular file: ${zipPath}`);
}

/**
 * Write on the same filesystem and rename over the destination, so a failed
 * write leaves the prior archive intact.
 */
function publishZip(zipPath, zipData) {
  const dir = path.dirname(zipPath);
  const { problems } = validateTarget(ROOT, dir, 'release');
  if (problems.length) fail(`dist/release validation failed:\n  - ${problems.join('\n  - ')}`);
  fs.mkdirSync(dir, { recursive: true });

  const stagingDir = fs.mkdtempSync(path.join(dir, '.zip-'));
  const tmpPath = path.join(stagingDir, 'archive.zip');
  try {
    fs.writeFileSync(tmpPath, zipData, { flag: 'wx' });
    inspectZipDest(zipPath);
    fs.renameSync(tmpPath, zipPath);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv.slice(2));

  // 1. Version contract: manifest.json is authoritative.
  const manifestVersion = readVersion('manifest.json');
  const packageVersion = readVersion('package.json');
  if (packageVersion !== manifestVersion) {
    fail(
      `package.json version '${packageVersion}' does not match manifest.json version '${manifestVersion}'`,
    );
  }
  const version = manifestVersion;

  // 2. Tag check (before any build or write).
  if (args.tag !== null) {
    const expected = `v${version}`;
    if (args.tag !== expected) {
      fail(
        `--tag '${args.tag}' does not match manifest.json/package.json version '${version}' (expected '${expected}')`,
      );
    }
  }

  process.stdout.write(`package-release: version ${version}\n`);

  // 3. Preflight every output path before any writes.
  for (const target of TARGETS) {
    const targetDir = path.join(ROOT, 'dist', target);
    const { problems } = validateTarget(ROOT, targetDir, target);
    if (problems.length > 0) {
      fail(`dist/${target} validation failed:\n  - ${problems.join('\n  - ')}`);
    }
  }
  const releaseDir = path.join(ROOT, 'dist', 'release');
  const { problems: releaseProblems } = validateTarget(ROOT, releaseDir, 'release');
  if (releaseProblems.length > 0) {
    fail(`dist/release validation failed:\n  - ${releaseProblems.join('\n  - ')}`);
  }
  for (const target of TARGETS) {
    const zipPath = path.join(releaseDir, `zebra-stripes-${target}-${version}.zip`);
    inspectZipDest(zipPath);
  }

  // 4. Build both targets via the existing build API.
  for (const target of TARGETS) {
    process.stdout.write(`package-release: building dist/${target}\n`);
    const result = build(ROOT, target);
    if (result.problems.length > 0) {
      fail(`build failed for ${target}:\n  - ${result.problems.join('\n  - ')}`);
    }
  }

  // 5. Verify the staged payload against the fixed allowlist.
  for (const target of TARGETS) {
    const dir = path.join(ROOT, 'dist', target);
    const actual = listFiles(dir);
    const expected = EXTENSION_FILES.slice().sort();
    if (actual.join('|') !== expected.join('|')) {
      fail(
        `dist payload drift for ${target}: expected [${expected.join(', ')}] got [${actual.join(', ')}]`,
      );
    }
  }

  // 6. Create archives: exact allowlist entries plus LICENSE at the archive
  //    root. The staged manifest already carries the Firefox overlay; the
  //    chrome manifest is byte-identical to the repository source.
  const licensePath = path.join(ROOT, 'LICENSE');
  let licenseData;
  try {
    licenseData = fs.readFileSync(licensePath);
  } catch {
    fail('LICENSE is missing from the repository root; it is required at the archive root');
  }

  const written = [];
  for (const target of TARGETS) {
    const stagedDir = path.join(ROOT, 'dist', target);
    const entries = [];
    for (const rel of EXTENSION_FILES) {
      entries.push({ name: rel, data: fs.readFileSync(path.join(stagedDir, ...rel.split('/'))) });
    }
    entries.push({ name: 'LICENSE', data: licenseData });

    const zipPath = path.join(releaseDir, `zebra-stripes-${target}-${version}.zip`);
    const zipData = createZip(entries);
    publishZip(zipPath, zipData);
    written.push({ name: path.basename(zipPath), size: zipData.length });
  }

  // 7. Report.
  for (const { name, size } of written) {
    process.stdout.write(`package-release: wrote ${name} (${size} bytes)\n`);
  }
  process.stdout.write(`package-release: packaged ${version} for ${TARGETS.join(' and ')}\n`);
}

try {
  main();
} catch (err) {
  if (err instanceof PackagingError) {
    process.stderr.write(`package-release: ${err.message}\n`);
  } else {
    process.stderr.write(`package-release: unexpected error: ${err.stack ?? err.message}\n`);
  }
  process.exitCode = 1;
}
