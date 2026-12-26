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

/**
 * Deterministic comparator for sorted lists, preserving the default
 * Array#sort() semantics (lexicographic UTF-16 code-unit order) so staged
 * output stays byte-stable across platforms and Node versions. An explicit
 * comparator is required (S2871): locale-aware sorting would introduce
 * locale-dependent ordering we do not want when validating file identities.
 */
function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

/** Reject a second --tag occurrence, preserving the duplicate-flag diagnostic. */
function assertTagAbsent(tag) {
  if (tag !== null) fail('duplicate --tag');
}

/** Validate the value after a bare `--tag` flag. */
function explicitTagValue(value) {
  if (!value || value.startsWith('--')) fail('--tag requires a version argument');
  return value;
}

/** Validate the value after a `--tag=<value>` flag. */
function inlineTagValue(arg) {
  const tag = arg.slice('--tag='.length);
  if (!tag) fail('--tag requires a version argument');
  return tag;
}

function parseArgs(argv) {
  let tag = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tag') {
      assertTagAbsent(tag);
      tag = explicitTagValue(argv[i + 1]);
      i++;
    } else if (a.startsWith('--tag=')) {
      assertTagAbsent(tag);
      tag = inlineTagValue(a);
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

function readVersion(file, root = ROOT) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, file), 'utf8');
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

/** manifest.json is authoritative; package.json must agree or the run stops. */
function resolveVersion(root = ROOT) {
  const manifestVersion = readVersion('manifest.json', root);
  const packageVersion = readVersion('package.json', root);
  if (packageVersion !== manifestVersion) {
    fail(
      `package.json version '${packageVersion}' does not match manifest.json version '${manifestVersion}'`,
    );
  }
  return manifestVersion;
}

/** The tag, if given, must match the manifest version exactly. */
function checkTag(tag, version) {
  if (tag === null) return;
  const expected = `v${version}`;
  if (tag !== expected) {
    fail(
      `--tag '${tag}' does not match manifest.json/package.json version '${version}' (expected '${expected}')`,
    );
  }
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
  return out;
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
function publishZip(zipPath, zipData, root = ROOT) {
  const dir = path.dirname(zipPath);
  const { problems } = validateTarget(root, dir, 'release');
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

/** Preflight every output path (targets, release dir, each archive) before any write. */
function preflightOutputs(version, root = ROOT) {
  for (const target of TARGETS) {
    const targetDir = path.join(root, 'dist', target);
    const { problems } = validateTarget(root, targetDir, target);
    if (problems.length > 0) {
      fail(`dist/${target} validation failed:\n  - ${problems.join('\n  - ')}`);
    }
  }
  const releaseDir = path.join(root, 'dist', 'release');
  const { problems } = validateTarget(root, releaseDir, 'release');
  if (problems.length > 0) {
    fail(`dist/release validation failed:\n  - ${problems.join('\n  - ')}`);
  }
  for (const target of TARGETS) {
    const zipPath = path.join(releaseDir, `zebra-stripes-${target}-${version}.zip`);
    inspectZipDest(zipPath);
  }
}

// ---------------------------------------------------------------------------
// Build and payload verification
// ---------------------------------------------------------------------------

function buildAllTargets(root = ROOT) {
  for (const target of TARGETS) {
    process.stdout.write(`package-release: building dist/${target}\n`);
    const result = build(root, target);
    if (result.problems.length > 0) {
      fail(`build failed for ${target}:\n  - ${result.problems.join('\n  - ')}`);
    }
  }
}

/** Verify the staged payload against the fixed allowlist. */
function verifyStagedPayloads(root = ROOT) {
  const expected = [...EXTENSION_FILES].sort(compareStrings);
  for (const target of TARGETS) {
    const dir = path.join(root, 'dist', target);
    const actual = listFiles(dir).sort(compareStrings);
    if (actual.join('|') !== expected.join('|')) {
      fail(
        `dist payload drift for ${target}: expected [${expected.join(', ')}] got [${actual.join(', ')}]`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Archiving and reporting
// ---------------------------------------------------------------------------

function readLicense(root = ROOT) {
  const licensePath = path.join(root, 'LICENSE');
  try {
    return fs.readFileSync(licensePath);
  } catch {
    fail('LICENSE is missing from the repository root; it is required at the archive root');
  }
}

/**
 * Create archives: exact allowlist entries plus LICENSE at the archive root.
 * The staged manifest already carries the Firefox overlay; the chrome
 * manifest is byte-identical to the repository source. Entry order is the
 * fixed allowlist order, not sorted, so ZIP order is stable.
 */
function zipAllTargets(version, root = ROOT) {
  const releaseDir = path.join(root, 'dist', 'release');
  const licenseData = readLicense(root);
  const written = [];
  for (const target of TARGETS) {
    const stagedDir = path.join(root, 'dist', target);
    const entries = [];
    for (const rel of EXTENSION_FILES) {
      entries.push({ name: rel, data: fs.readFileSync(path.join(stagedDir, ...rel.split('/'))) });
    }
    entries.push({ name: 'LICENSE', data: licenseData });

    const zipPath = path.join(releaseDir, `zebra-stripes-${target}-${version}.zip`);
    const zipData = createZip(entries);
    publishZip(zipPath, zipData, root);
    written.push({ name: path.basename(zipPath), size: zipData.length });
  }
  return written;
}

function report(written, version) {
  for (const { name, size } of written) {
    process.stdout.write(`package-release: wrote ${name} (${size} bytes)\n`);
  }
  process.stdout.write(`package-release: packaged ${version} for ${TARGETS.join(' and ')}\n`);
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv.slice(2));
  const version = resolveVersion();
  checkTag(args.tag, version);
  process.stdout.write(`package-release: version ${version}\n`);
  preflightOutputs(version);
  buildAllTargets();
  verifyStagedPayloads();
  const written = zipAllTargets(version);
  report(written, version);
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

/**
 * Run only when invoked directly (`node scripts/package-release.js`). When
 * required as a module the helpers below are exported for unit tests and
 * nothing runs.
 */
if (require.main === module) {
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
}

module.exports = {
  PackagingError,
  fail,
  compareStrings,
  parseArgs,
  readVersion,
  resolveVersion,
  checkTag,
  listFiles,
  inspectZipDest,
  publishZip,
  preflightOutputs,
  buildAllTargets,
  verifyStagedPayloads,
  readLicense,
  zipAllTargets,
  report,
};
