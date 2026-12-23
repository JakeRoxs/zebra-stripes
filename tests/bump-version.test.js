'use strict';

/**
 * Tests for scripts/bump-version.js.
 *
 * All tests run against temporary fixtures; the real repository files are
 * never read or mutated by these tests (except for the final guard that
 * confirms the real manifest/package were untouched).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { bumpVersion, parseVersion, nextVersion, BUMPS } = require('../scripts/bump-version.js');
const SCRIPT = path.join(__dirname, '..', 'scripts', 'bump-version.js');
const REPO_ROOT = path.join(__dirname, '..');

const PKG = {
  name: 'zebra-stripes',
  version: '0.2.5',
  private: true,
  license: 'MIT',
  engines: { node: '>=24' },
};
const MANIFEST = {
  manifest_version: 3,
  name: 'Zebra Stripes',
  version: '0.2.5',
  description: 'Adds alternating row colors to tables',
};

function makeFixture(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zebra-bump-'));
  const pkg = { ...PKG, ...overrides.pkg };
  const manifest = { ...MANIFEST, ...overrides.manifest };
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { root, pkg, manifest, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function readJson(root, name) {
  return JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
}

// --- Pure helpers -----------------------------------------------------------

test('parseVersion accepts the numeric dotted contract and rejects malformed input', () => {
  assert.deepEqual(parseVersion('0.2.5'), [0, 2, 5]);
  assert.deepEqual(parseVersion('1.0'), [1, 0]);
  assert.deepEqual(parseVersion('10.0.1'), [10, 0, 1]);
  assert.equal(parseVersion('v0.2.5'), null);
  assert.equal(parseVersion('0.2.5-beta'), null);
  assert.equal(parseVersion('0.2. 5'), null);
  assert.equal(parseVersion(''), null);
  assert.equal(parseVersion(42), null);
});

test('nextVersion computes patch/minor/major from a version', () => {
  assert.equal(nextVersion([0, 2, 5], 'patch'), '0.2.6');
  assert.equal(nextVersion([0, 2, 5], 'minor'), '0.3.0');
  assert.equal(nextVersion([0, 2, 5], 'major'), '1.0.0');
  assert.equal(nextVersion([1, 9, 9], 'patch'), '1.9.10');
  assert.equal(nextVersion([0, 0, 0], 'minor'), '0.1.0');
});

// --- Happy path ------------------------------------------------------------

test('patch bump updates both files consistently', () => {
  const f = makeFixture();
  try {
    const result = bumpVersion(f.root, 'patch');
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(result.previous, '0.2.5');
    assert.equal(result.next, '0.2.6');
    assert.equal(readJson(f.root, 'package.json').version, '0.2.6');
    assert.equal(readJson(f.root, 'manifest.json').version, '0.2.6');
  } finally {
    f.cleanup();
  }
});

test('minor bump resets patch to zero', () => {
  const f = makeFixture();
  try {
    const result = bumpVersion(f.root, 'minor');
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(readJson(f.root, 'package.json').version, '0.3.0');
    assert.equal(readJson(f.root, 'manifest.json').version, '0.3.0');
  } finally {
    f.cleanup();
  }
});

test('major bump resets minor and patch to zero', () => {
  const f = makeFixture();
  try {
    const result = bumpVersion(f.root, 'major');
    assert.equal(result.ok, true, result.problems.join('; '));
    assert.equal(readJson(f.root, 'package.json').version, '1.0.0');
    assert.equal(readJson(f.root, 'manifest.json').version, '1.0.0');
  } finally {
    f.cleanup();
  }
});

test('bump preserves unrelated package.json fields and manifest structure', () => {
  const f = makeFixture();
  try {
    bumpVersion(f.root, 'patch');
    const pkg = readJson(f.root, 'package.json');
    assert.deepEqual(pkg, { ...PKG, version: '0.2.6' });
    const manifest = readJson(f.root, 'manifest.json');
    assert.deepEqual(manifest, { ...MANIFEST, version: '0.2.6' });
  } finally {
    f.cleanup();
  }
});

// --- Rejection paths: nothing is written ------------------------------------

test('mismatched versions between package.json and manifest.json are rejected', () => {
  const f = makeFixture({ manifest: { version: '0.2.6' } });
  try {
    const result = bumpVersion(f.root, 'patch');
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /does not match/);
    assert.equal(readJson(f.root, 'package.json').version, '0.2.5');
    assert.equal(readJson(f.root, 'manifest.json').version, '0.2.6');
  } finally {
    f.cleanup();
  }
});

test('malformed versions in either file are rejected before writing', () => {
  for (const bad of ['v0.2.5', '0.2.5-beta', '0.2. 5', '']) {
    const f = makeFixture({ pkg: { version: bad } });
    try {
      const result = bumpVersion(f.root, 'patch');
      assert.equal(result.ok, false, `version '${bad}' must be rejected`);
      assert.match(result.problems.join('\n'), /not a dotted numeric version/);
      assert.equal(readJson(f.root, 'package.json').version, bad);
      assert.equal(readJson(f.root, 'manifest.json').version, '0.2.5');
    } finally {
      f.cleanup();
    }
  }
});

test('unsupported bump kinds are rejected and nothing is written', () => {
  const f = makeFixture();
  try {
    const result = bumpVersion(f.root, 'micro');
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /not one of/);
    assert.equal(readJson(f.root, 'package.json').version, '0.2.5');
    assert.equal(readJson(f.root, 'manifest.json').version, '0.2.5');
  } finally {
    f.cleanup();
  }
});

test('a missing or unreadable file is reported as a problem', () => {
  const f = makeFixture();
  try {
    fs.rmSync(path.join(f.root, 'manifest.json'));
    const result = bumpVersion(f.root, 'patch');
    assert.equal(result.ok, false);
    assert.match(result.problems.join('\n'), /manifest\.json/);
    assert.equal(readJson(f.root, 'package.json').version, '0.2.5');
  } finally {
    f.cleanup();
  }
});

test('write failure rolls back package.json so the files never diverge', () => {
  const f = makeFixture();
  try {
    const manifestPath = path.join(f.root, 'manifest.json');
    const realWrite = fs.writeFileSync;
    let failedManifest = false;
    fs.writeFileSync = function (file, data, opts) {
      if (file === manifestPath && !failedManifest) {
        failedManifest = true;
        throw new Error('simulated disk failure');
      }
      return realWrite.call(this, file, data, opts);
    };
    try {
      const result = bumpVersion(f.root, 'patch');
      assert.equal(result.ok, false);
      assert.match(result.problems.join('\n'), /write failed/);
      // package.json must be restored to its pre-bump contents.
      assert.equal(readJson(f.root, 'package.json').version, '0.2.5');
      assert.deepEqual(readJson(f.root, 'manifest.json'), { ...MANIFEST });
    } finally {
      fs.writeFileSync = realWrite;
    }
  } finally {
    f.cleanup();
  }
});

// --- CLI -------------------------------------------------------------------

function runCli(args, root) {
  const proc = spawnSync(process.execPath, [SCRIPT, ...args, ...(root ? ['--root', root] : [])], {
    encoding: 'utf8',
  });
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

test('CLI rejects a missing or unsupported bump kind', () => {
  for (const args of [[], ['micro']]) {
    const result = runCli(args, path.join(os.tmpdir(), 'unused'));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /usage:|not one of/);
  }
});

test('CLI bumps from a valid fixture root and reports the transition', () => {
  const f = makeFixture();
  try {
    const result = runCli(['patch'], f.root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /0\.2\.5 -> 0\.2\.6/);
    assert.equal(readJson(f.root, 'package.json').version, '0.2.6');
    assert.equal(readJson(f.root, 'manifest.json').version, '0.2.6');
  } finally {
    f.cleanup();
  }
});

// --- Guard: the real repository is never touched ---------------------------
//
// Snapshot the real files once at module load; the guard test then verifies
// byte-identical contents after all fixture tests have run. This proves the
// fixture tests never write to the real package.json/manifest.json without
// baking in any particular version number, so it stays valid as the repo
// version changes.

const REAL_PKG_BYTES = fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8');
const REAL_MANIFEST_BYTES = fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8');

test('the real repository package.json and manifest.json were not mutated', () => {
  const pkgAfter = fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8');
  const manifestAfter = fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8');
  assert.equal(pkgAfter, REAL_PKG_BYTES, 'fixture tests must not rewrite the real package.json');
  assert.equal(manifestAfter, REAL_MANIFEST_BYTES, 'fixture tests must not rewrite the real manifest.json');
  const pkg = JSON.parse(REAL_PKG_BYTES);
  const manifest = JSON.parse(REAL_MANIFEST_BYTES);
  assert.equal(pkg.version, manifest.version, 'real package.json and manifest.json versions must agree');
  assert.ok(
    parseVersion(pkg.version) !== null,
    `real package.json version must be a dotted numeric version: ${pkg.version}`
  );
});

test('BUMPS exports the accepted kinds', () => {
  assert.deepEqual(BUMPS, ['patch', 'minor', 'major']);
});