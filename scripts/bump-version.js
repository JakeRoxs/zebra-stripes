#!/usr/bin/env node
'use strict';

/**
 * Bump the Zebra Stripes extension version in both package.json and
 * manifest.json.
 *
 * Version contract (same as scripts/package-release.ps1): a numeric dotted
 * version matching ^\d+(\.\d+)*$. package.json and manifest.json versions
 * must be identical; a mismatch, malformed version, or invalid bump kind
 * aborts before either file is written.
 *
 * Usage: node scripts/bump-version.js <patch|minor|major> [--root <dir>]
 *
 *   --root  Repository root containing package.json and manifest.json.
 *            Defaults to the parent of this script. Used by the fixture
 *            tests so the real repository is never mutated.
 *
 * No external dependencies.
 */

const fs = require('node:fs');
const path = require('node:path');

const VERSION_RE = /^\d+(\.\d+)*$/;
const BUMPS = ['patch', 'minor', 'major'];
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const JSON_SUFFIX = '\n';

/** Parse a numeric dotted version into components; null if malformed. */
function parseVersion(text) {
  if (typeof text !== 'string' || !VERSION_RE.test(text)) return null;
  return text.split('.').map(Number);
}

/** Bump a parsed version array in place and return the new version string. */
function nextVersion(parts, bump) {
  const [major = 0, minor = 0, patch = 0] = parts;
  const out = [major, minor, patch];
  if (bump === 'patch') out[2] += 1;
  else if (bump === 'minor') {
    out[1] += 1;
    out[2] = 0;
  } else if (bump === 'major') {
    out[0] += 1;
    out[1] = 0;
    out[2] = 0;
  }
  return out.join('.');
}

/**
 * Validate the fixture, compute the new version, and write both files.
 * If the manifest write fails after package.json was written, package.json
 * is restored to its original bytes so the two files never diverge silently.
 *
 * @param {string} root repository root
 * @param {'patch'|'minor'|'major'} bump
 * @returns {{ ok: boolean, problems: string[], previous: string|null, next: string|null }}
 */
function bumpVersion(root, bump) {
  const pkgPath = path.join(root, 'package.json');
  const manifestPath = path.join(root, 'manifest.json');

  let pkg, manifest;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return { ok: false, problems: [`package.json: unreadable or invalid JSON (${err.message})`], previous: null, next: null };
  }
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, problems: [`manifest.json: unreadable or invalid JSON (${err.message})`], previous: null, next: null };
  }

  if (!BUMPS.includes(bump)) {
    return { ok: false, problems: [`bump kind "${bump}" is not one of ${BUMPS.join(', ')}`], previous: null, next: null };
  }

  const pkgParts = parseVersion(pkg.version);
  const manifestParts = parseVersion(manifest.version);
  if (!pkgParts) {
    return { ok: false, problems: [`package.json: version '${pkg.version}' is not a dotted numeric version`], previous: null, next: null };
  }
  if (!manifestParts) {
    return { ok: false, problems: [`manifest.json: version '${manifest.version}' is not a dotted numeric version`], previous: null, next: null };
  }
  if (pkg.version !== manifest.version) {
    return {
      ok: false,
      problems: [
        `package.json version '${pkg.version}' does not match manifest.json version '${manifest.version}'`,
      ],
      previous: null,
      next: null,
    };
  }

  const previous = pkg.version;
  const next = nextVersion(pkgParts, bump);

  // Rewrite both files; on manifest failure, roll back package.json.
  pkg.version = next;
  const pkgBytes = JSON.stringify(pkg, null, 2) + JSON_SUFFIX;
  const pkgBytesOriginal = JSON.stringify(
    { ...pkg, version: previous },
    null,
    2,
  ) + JSON_SUFFIX;
  manifest.version = next;
  const manifestBytes = JSON.stringify(manifest, null, 2) + JSON_SUFFIX;

  try {
    fs.writeFileSync(pkgPath, pkgBytes);
    try {
      fs.writeFileSync(manifestPath, manifestBytes);
    } catch (err) {
      // Roll back so a write failure cannot leave divergence.
      fs.writeFileSync(pkgPath, pkgBytesOriginal);
      return {
        ok: false,
        problems: [`manifest.json: write failed (${err.message}); package.json was restored`],
        previous,
        next: null,
      };
    }
  } catch (err) {
    return { ok: false, problems: [`write failed (${err.message}); nothing was changed`], previous, next: null };
  }

  return { ok: true, problems: [], previous, next };
}

function parseArgs(argv) {
  const bump = argv[0];
  if (!bump || !BUMPS.includes(bump)) {
    process.stderr.write(`bump-version: usage: bump-version <${BUMPS.join('|')}> [--root <dir>]\n`);
    return { bump: null };
  }
  const i = argv.indexOf('--root');
  if (i === -1) return { bump, root: DEFAULT_ROOT };
  const value = argv[i + 1];
  if (!value || value.startsWith('--')) {
    process.stderr.write('bump-version: --root requires a directory argument\n');
    return { bump: null };
  }
  const root = path.resolve(value);
  const rest = argv.filter((a, idx) => idx !== i && idx !== i + 1);
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== bump)) {
    process.stderr.write('bump-version: unexpected extra arguments\n');
    return { bump: null };
  }
  return { bump, root };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.bump) {
    const result = bumpVersion(args.root, args.bump);
    if (!result.ok) {
      process.stderr.write('bump-version:\n' + result.problems.map((p) => `  - ${p}`).join('\n') + '\n');
      process.exitCode = 1;
    } else {
      process.stdout.write(`bump-version: ${result.previous} -> ${result.next}\n`);
    }
  } else {
    process.exitCode = 1;
  }
}

module.exports = { bumpVersion, parseVersion, nextVersion, BUMPS, VERSION_RE };
