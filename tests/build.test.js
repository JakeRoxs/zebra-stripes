'use strict';

/**
 * Build verification for the Zebra Stripes Chrome staging build.
 *
 * Positive paths run the real build against the repository and assert on the
 * resulting dist/chrome directory: the exact expected file set, byte-identical
 * copies, a valid MV3 manifest, no unrelated repository files, deterministic
 * output, and rejection of unsafe source/target paths.
 *
 * Negative paths run the real CLI in an isolated temp fixture so the repository
 * itself is never mutated. Only the fixture manifest is altered.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const {
  build,
  validate,
  report,
  parseRoot,
  parseTarget,
  readFirefoxOverlay,
  DEFAULT_ROOT: ROOT,
  DEFAULT_TARGET,
  TARGETS,
  TARGET_NAME,
} = require('../scripts/build.js');
const {
  EXTENSION_FILES,
  collectManifestRefs,
  extractHtmlRefs,
  findUnknownManifestRefs,
  validateSourceFiles,
  validateTarget,
  validateFirefoxOverlayConfig,
  mergeFirefoxOverlay,
} = require('../scripts/lib/extension-files.js');

const DIST = path.join(ROOT, 'dist', TARGET_NAME);
const BUILD_SCRIPT = path.join(ROOT, 'scripts', 'build.js');

function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFiles(path.join(dir, entry.name), rel));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readManifest() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
}

function snapshot(dir) {
  const files = listFiles(dir);
  const hashes = Object.fromEntries(files.map((f) => [f, sha256(path.join(dir, ...f.split('/')))]));
  return { files, hashes };
}

function snapshotDist() {
  return snapshot(DIST);
}

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zebra-test-'));
}

/**
 * Copy the seven extension files into an isolated fixture root so the CLI can
 * be exercised without touching the repository.
 */
function makeFixture() {
  const root = mkTmp();
  for (const rel of EXTENSION_FILES) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(path.join(ROOT, ...rel.split('/')), abs);
  }
  return root;
}

/** Run the real build CLI against a fixture root and capture its result. */
function runBuildCli(root, target = DEFAULT_TARGET) {
  const proc = spawnSync(
    process.execPath,
    [BUILD_SCRIPT, '--root', root, '--target', target],
    { encoding: 'utf8' },
  );
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

test('allowlist covers every manifest reference and popup.html reference', () => {
  const manifest = readManifest();
  assert.deepEqual(
    findUnknownManifestRefs(manifest),
    [],
    'every manifest file reference is in the build allowlist',
  );

  const htmlRefs = extractHtmlRefs(fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8'));
  for (const ref of htmlRefs) {
    assert.ok(
      EXTENSION_FILES.includes(ref),
      `popup.html reference "${ref}" is not in the build allowlist`,
    );
  }
});

test('collectManifestRefs extracts the expected references', () => {
  const refs = collectManifestRefs(readManifest());
  assert.deepEqual(refs, [
    'content.css',
    'content.js',
    'icons/zebra-stripes128.png',
    'icons/zebra-stripes16.png',
    'icons/zebra-stripes32.png',
    'icons/zebra-stripes48.png',
    'popup.html',
    'shared/config.js',
  ]);
});

test('reference sorting is deterministic UTF-16 code-unit order', () => {
  // S2871 regression guard: the comparator must preserve the default
  // Array#sort() semantics, not a locale-aware order. In code-unit order
  // 'Z' (0x5A) sorts before 'a' (0x61) and 'z' (0x7A) sorts last.
  const manifest = { content_scripts: [{ js: ['zebra.js', 'Zebra.js', 'apple.js'] }] };
  const refs = collectManifestRefs(manifest);
  assert.deepEqual(refs, ['Zebra.js', 'apple.js', 'zebra.js']);
});

test('backslash-normalized references are matched against the allowlist', () => {
  // S7781 regression guard: replaceAll('\\', '/') must normalize Windows-
  // style separators identically to the previous global regex.
  const known = findUnknownManifestRefs({ action: { default_popup: 'icons\\zebra-stripes16.png' } });
  assert.deepEqual(known, [], 'normalized known reference must not be flagged');

  const drifted = findUnknownManifestRefs({ action: { default_popup: 'content\\js' } });
  assert.deepEqual(drifted, ['content\\js'], 'normalized unknown reference must still be flagged');
});

test('validateTarget fails closed when the inspection error has no code', () => {
  // S6582 regression guard: `err?.code === 'ENOENT'` must not tolerate a
  // thrown error that lacks a code property; only ENOENT is acceptable.
  const tmp = mkTmp();
  try {
    const root = path.join(tmp, 'repo');
    fs.mkdirSync(root, { recursive: true });
    const target = path.join(root, 'dist', 'chrome');

    const realLstat = fs.lstatSync;
    try {
      fs.lstatSync = () => {
        throw new Error('boom');
      };
      const { problems } = validateTarget(root, target);
      assert.ok(
        problems.some((p) => p.includes('could not be inspected')),
        `codeless inspection error must fail closed, got: ${problems.join('; ')}`,
      );
    } finally {
      fs.lstatSync = realLstat;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('every declared icon size maps to a file with matching pixel dimensions', () => {
  // AMO validator rejects a declared size whose file has different pixel
  // dimensions. Read the PNG IHDR directly (no deps) and compare.
  const manifest = readManifest();
  const declared = { ...manifest.icons, ...manifest.action.default_icon };
  for (const [size, rel] of Object.entries(declared)) {
    const abs = path.join(ROOT, ...rel.split('/'));
    assert.ok(fs.existsSync(abs), `${rel} must exist for declared size ${size}`);
    const header = fs.readFileSync(abs).subarray(0, 24);
    // PNG IHDR: width at bytes 16-19, height at 20-23, big-endian.
    assert.equal(header.readUInt32BE(16), Number(size), `${rel} width must be ${size}px`);
    assert.equal(header.readUInt32BE(20), Number(size), `${rel} height must be ${size}px`);
  }
});

test('build stages exactly the expected files and nothing else', () => {
  const result = build();
  assert.deepEqual(result.problems, [], 'no validation problems');
  assert.deepEqual(listFiles(DIST), EXTENSION_FILES.slice().sort());
});

test('staged files are byte-identical to the repository source', () => {
  build();
  for (const rel of EXTENSION_FILES) {
    assert.equal(
      sha256(path.join(ROOT, ...rel.split('/'))),
      sha256(path.join(DIST, ...rel.split('/'))),
      `${rel} content mismatch`,
    );
  }
});

test('staged manifest is valid and declares Manifest V3', () => {
  build();
  const manifestPath = path.join(DIST, 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'manifest.json present');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
  assert.equal(manifest.name, 'Zebra Stripes');
  assert.deepEqual(manifest.permissions, ['storage', 'activeTab']);
});

test('every manifest-referenced path exists in the staged output', () => {
  build();
  const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));
  for (const ref of collectManifestRefs(manifest)) {
    assert.ok(
      fs.existsSync(path.join(DIST, ref)),
      `manifest reference "${ref}" is missing from dist/chrome`,
    );
  }
});

test('unrelated repository files are excluded from the build', () => {
  build();
  const actual = new Set(listFiles(DIST));
  const topLevel = new Set(listFiles(DIST).map((f) => f.split('/')[0]));

  // Unreferenced icon present in the repository but not in the manifest: the
  // original 1000x1000 master icon is kept as source but never staged.
  assert.ok(!actual.has('icons/zebra-stripes.png'), 'unreferenced master icon must be excluded');
  // Build tooling and metadata must not leak into the staged extension.
  for (const excluded of ['package.json', 'package-lock.json']) {
    assert.ok(!actual.has(excluded), `${excluded} must be excluded`);
  }
  for (const dir of ['docs', 'scripts', 'tests', 'node_modules', '.git']) {
    assert.ok(!topLevel.has(dir), `${dir}/ must not appear in dist/chrome`);
  }
});

test('build is deterministic across repeated runs', () => {
  build();
  const first = snapshotDist();
  build();
  assert.deepEqual(first, snapshotDist(), 'repeated builds must produce identical output');
});

test('no stale or stray files survive repeated builds', () => {
  const root = makeFixture();
  try {
    // Seed a scratch file that a previous layout would have left behind.
    const stale = path.join(root, 'dist', 'chrome', 'stale-leftover.txt');
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, 'left over from a prior layout');
    assert.ok(fs.existsSync(stale), 'stale file seeded');

    const result = runBuildCli(root);
    assert.equal(result.status, 0, `build should succeed, got: ${result.stderr}`);
    assert.ok(
      !fs.existsSync(stale),
      'the stale scratch file must be removed by the next build',
    );
    assert.deepEqual(listFiles(path.join(root, 'dist', 'chrome')), EXTENSION_FILES.slice().sort());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unknown manifest reference fails the CLI build and retains prior output', () => {
  const root = makeFixture();
  try {
    const dist = path.join(root, 'dist', 'chrome');

    // Establish a good prior build so there is output to preserve.
    const good = runBuildCli(root);
    assert.equal(good.status, 0, `initial build should succeed, got: ${good.stderr}`);
    const before = snapshot(dist);
    assert.equal(before.files.length, EXTENSION_FILES.length);

    // Mutate only the fixture manifest to introduce a drifted reference.
    const manifestPath = path.join(root, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.action.default_popup = 'popup-legacy.html';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const bad = runBuildCli(root);
    assert.equal(bad.status, 1, 'drifted manifest must exit nonzero');
    assert.match(bad.stderr, /popup-legacy\.html/, 'stderr must name the offending reference');
    assert.match(bad.stderr, /not in the build allowlist/, 'stderr must state the reason');
    assert.ok(
      !bad.stdout.includes('staged'),
      'no staging summary should be printed for a failed build',
    );

    // The prior output must survive byte-for-byte.
    assert.deepEqual(snapshot(dist), before, 'failed build must not touch dist/chrome');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('symlinked source asset is rejected before any wipe', () => {
  const tmp = mkTmp();
  try {
    const realRoot = path.join(tmp, 'real');
    fs.mkdirSync(realRoot, { recursive: true });
    for (const rel of EXTENSION_FILES) {
      const abs = path.join(realRoot, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'stub');
    }

    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'zebra-stripes16.png'), 'evil');

    fs.rmSync(path.join(realRoot, 'icons'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(realRoot, 'icons'), 'junction');

    const problems = validateSourceFiles(realRoot);
    assert.ok(
      problems.some((p) => p.includes('icons/zebra-stripes16.png')),
      `linked asset must be reported, got: ${problems.join('; ')}`,
    );
    assert.ok(
      problems.some((p) => p.includes('symlink') || p.includes('outside the repository root')),
      `reported reason must name the escape, got: ${problems.join('; ')}`,
    );

    // A clean root passes.
    const clean = mkTmp();
    try {
      for (const rel of EXTENSION_FILES) {
        const abs = path.join(clean, ...rel.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, 'stub');
      }
      assert.deepEqual(validateSourceFiles(clean), [], 'clean root passes validation');
    } finally {
      fs.rmSync(clean, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateTarget rejects escaping and misnamed targets', () => {
  const tmp = mkTmp();
  try {
    const root = path.join(tmp, 'repo');
    fs.mkdirSync(root, { recursive: true });

    // Wrong basename.
    assert.ok(
      validateTarget(root, path.join(root, 'firefox')).problems.length > 0,
      'wrong target name is rejected',
    );
    // Target equal to root.
    assert.ok(validateTarget(root, root).problems.length > 0, 'root target is rejected');
    // Target escaping root.
    assert.ok(
      validateTarget(root, path.join(tmp, 'elsewhere', 'chrome')).problems.length > 0,
      'escaping target is rejected',
    );
    // Valid target.
    assert.deepEqual(validateTarget(root, path.join(root, 'dist', 'chrome')).problems, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateTarget rejects a symlinked dist parent', () => {
  const tmp = mkTmp();
  try {
    const root = path.join(tmp, 'repo');
    fs.mkdirSync(root, { recursive: true });

    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'dist'), 'junction');

    const { problems } = validateTarget(root, path.join(root, 'dist', 'chrome'));
    assert.ok(
      problems.some((p) => p.includes('symlink')),
      `symlinked dist parent must be reported, got: ${problems.join('; ')}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateTarget rejects a symlinked target directory itself', () => {
  const tmp = mkTmp();
  try {
    const root = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });

    // The target itself, not its parent, is a junction pointing outside.
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'important.txt'), 'do not wipe');
    fs.symlinkSync(outside, path.join(root, 'dist', 'chrome'), 'junction');

    const { problems } = validateTarget(root, path.join(root, 'dist', 'chrome'));
    assert.ok(
      problems.some((p) => p.startsWith('target is a symlink or junction')),
      `linked target must be reported, got: ${problems.join('; ')}`,
    );
    assert.ok(
      problems.some((p) => p.includes('resolves outside the repository root')),
      `linked target escape must be reported, got: ${problems.join('; ')}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateTarget fails closed on inspection errors other than missing', () => {
  const tmp = mkTmp();
  try {
    const root = path.join(tmp, 'repo');
    fs.mkdirSync(root, { recursive: true });
    const target = path.join(root, 'dist', 'chrome');

    // Baseline: no problems when inspection succeeds.
    assert.deepEqual(validateTarget(root, target).problems, []);

    const realLstat = fs.lstatSync;
    try {
      fs.lstatSync = () => {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      };
      const { problems } = validateTarget(root, target);
      assert.ok(
        problems.some((p) => p.includes('could not be inspected')),
        `non-ENOENT inspection error must fail closed, got: ${problems.join('; ')}`,
      );
    } finally {
      fs.lstatSync = realLstat;
    }

    // A missing target is acceptable; it is created on a successful build.
    assert.deepEqual(validateTarget(root, target).problems, [], 'ENOENT is tolerated');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Firefox target
// ---------------------------------------------------------------------------

/** Deterministic synthetic overlay used by fixture tests. */
const FIREFOX_GECKO = {
  id: 'zebra-stripes-test@example.com',
  strict_min_version: '140.0',
  data_collection_permissions: { required: ['none'] },
};

/** Firefox for Android declares its own minimum version separately. */
const FIREFOX_GECKO_ANDROID = { strict_min_version: '140.0' };

/** The full browser_specific_settings overlay written into fixtures. */
const FIREFOX_OVERLAY = {
  gecko: FIREFOX_GECKO,
  gecko_android: FIREFOX_GECKO_ANDROID,
};

/** Fixture root with a synthetic valid Firefox overlay config. */
function makeFirefoxFixture(overlay = FIREFOX_OVERLAY) {
  const root = makeFixture();
  const dir = path.join(root, 'config');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'firefox.json'),
    JSON.stringify({ browser_specific_settings: overlay }, null, 2),
  );
  return root;
}

test('validateFirefoxOverlayConfig accepts the contract shape and rejects bad shapes', () => {
  assert.deepEqual(validateFirefoxOverlayConfig({ browser_specific_settings: FIREFOX_OVERLAY }), []);
  // Brace-wrapped UUID ids are also accepted.
  assert.deepEqual(
    validateFirefoxOverlayConfig({
      browser_specific_settings: {
        ...FIREFOX_OVERLAY,
        gecko: { ...FIREFOX_GECKO, id: '{6f2c1a4b-9d3e-4f70-8b1a-2c5d6e7f8a90}' },
      },
    }),
    [],
  );
  // gecko_android may omit strict_min_version; AMO only requires the object.
  assert.deepEqual(
    validateFirefoxOverlayConfig({ browser_specific_settings: { gecko: FIREFOX_GECKO, gecko_android: {} } }),
    [],
  );

  const badShapes = [
    null,
    [],
    'string',
    { browser_specific_settings: 'no' },
    { browser_specific_settings: {} },
    { browser_specific_settings: { gecko: null } },
    // Missing gecko_android: AMO treats the extension as desktop-only.
    { browser_specific_settings: { gecko: FIREFOX_GECKO } },
    // Wrong type for gecko_android.
    { browser_specific_settings: { gecko: FIREFOX_GECKO, gecko_android: 'yes' } },
    { browser_specific_settings: { gecko: FIREFOX_GECKO, gecko_android: [] } },
    // Empty and unknown ids.
    { browser_specific_settings: { gecko: { id: '' } } },
    { browser_specific_settings: { gecko: { id: 42 } } },
    { browser_specific_settings: { gecko: { id: 'not-an-email' } } },
    { browser_specific_settings: { gecko: { id: 'a@b' } } },
    { browser_specific_settings: { gecko: { id: 'x'.repeat(81) + '@y.com' } } },
    // Version contract.
    { browser_specific_settings: { gecko: { id: 'x@y.com', strict_min_version: 140 } } },
    { browser_specific_settings: { gecko: { id: 'x@y.com', strict_min_version: 'not-a-version' } } },
    { browser_specific_settings: { gecko: { id: 'x@y.com', strict_min_version: '140. 0' } } },
    { browser_specific_settings: { gecko: { id: 'x@y.com', strict_min_version: '' } } },
    // Android version contract.
    { browser_specific_settings: { gecko: FIREFOX_GECKO, gecko_android: { strict_min_version: 140 } } },
    { browser_specific_settings: { gecko: FIREFOX_GECKO, gecko_android: { strict_min_version: '140. 0' } } },
    { browser_specific_settings: { gecko: FIREFOX_GECKO, gecko_android: { strict_min_version: '' } } },
    // Data collection contract: exactly ["none"].
    { browser_specific_settings: { gecko: { id: 'x@y.com', strict_min_version: '140.0' } } },
    {
      browser_specific_settings: {
        gecko: { id: 'x@y.com', strict_min_version: '140.0', data_collection_permissions: 'none' },
      },
    },
    {
      browser_specific_settings: {
        gecko: { id: 'x@y.com', strict_min_version: '140.0', data_collection_permissions: { required: 'none' } },
      },
    },
    {
      browser_specific_settings: {
        gecko: { id: 'x@y.com', strict_min_version: '140.0', data_collection_permissions: { required: [] } },
      },
    },
    {
      browser_specific_settings: {
        gecko: { id: 'x@y.com', strict_min_version: '140.0', data_collection_permissions: { required: ['none', 'websites'] } },
      },
    },
    {
      browser_specific_settings: {
        gecko: { id: 'x@y.com', strict_min_version: '140.0', data_collection_permissions: { required: [1] } },
      },
    },
  ];
  for (const bad of badShapes) {
    assert.ok(
      validateFirefoxOverlayConfig(bad).length > 0,
      `bad shape must be rejected: ${JSON.stringify(bad)}`,
    );
  }
});

test('validateFirefoxOverlayConfig reports each gecko_android problem distinctly', () => {
  const missing = validateFirefoxOverlayConfig({ browser_specific_settings: { gecko: FIREFOX_GECKO } });
  assert.ok(
    missing.some((p) => p.includes('gecko_android')),
    `missing gecko_android must be named, got: ${missing.join('; ')}`,
  );
  const badVersion = validateFirefoxOverlayConfig({
    browser_specific_settings: { gecko: FIREFOX_GECKO, gecko_android: { strict_min_version: '140. 0' } },
  });
  assert.ok(
    badVersion.some((p) => p.includes('gecko_android.strict_min_version')),
    `bad Android version must be named, got: ${badVersion.join('; ')}`,
  );
});

test('mergeFirefoxOverlay adds the gecko and gecko_android overlays and never mutates the input', () => {
  const manifest = { manifest_version: 3, name: 'Zebra Stripes' };
  const merged = mergeFirefoxOverlay(manifest, FIREFOX_OVERLAY);
  assert.deepEqual(merged, {
    manifest_version: 3,
    name: 'Zebra Stripes',
    browser_specific_settings: FIREFOX_OVERLAY,
  });
  assert.deepEqual(manifest, { manifest_version: 3, name: 'Zebra Stripes' }, 'input must not be mutated');

  // data_collection_permissions must not be duplicated onto gecko_android.
  assert.ok(!('data_collection_permissions' in merged.browser_specific_settings.gecko_android));
});

test('firefox build stages exactly the expected files', () => {
  const root = makeFirefoxFixture();
  try {
    const result = runBuildCli(root, 'firefox');
    assert.equal(result.status, 0, `firefox build should succeed, got: ${result.stderr}`);
    assert.ok(
      result.stdout.includes('dist/firefox'),
      'stdout must name the firefox target directory',
    );
    assert.deepEqual(
      listFiles(path.join(root, 'dist', 'firefox')),
      EXTENSION_FILES.slice().sort(),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('firefox staged manifest differs from the root manifest only by the overlay', () => {
  const root = makeFirefoxFixture();
  try {
    const result = runBuildCli(root, 'firefox');
    assert.equal(result.status, 0, result.stderr);
    const repoManifest = JSON.parse(
      fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'),
    );
    const staged = JSON.parse(
      fs.readFileSync(path.join(root, 'dist', 'firefox', 'manifest.json'), 'utf8'),
    );
    assert.deepEqual(staged, {
      ...repoManifest,
      browser_specific_settings: FIREFOX_OVERLAY,
    });
    // The overlay config file itself must not leak into the artifact.
    assert.ok(
      !listFiles(path.join(root, 'dist', 'firefox')).includes('config/firefox.json'),
      'config/firefox.json must never be staged',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared runtime files are byte-identical across chrome and firefox outputs', () => {
  const root = makeFirefoxFixture();
  try {
    assert.equal(runBuildCli(root, 'chrome').status, 0);
    assert.equal(runBuildCli(root, 'firefox').status, 0);

    const chromeFiles = listFiles(path.join(root, 'dist', 'chrome'));
    const firefoxFiles = listFiles(path.join(root, 'dist', 'firefox'));
    assert.deepEqual(chromeFiles, firefoxFiles, 'both targets stage the same file set');

    for (const rel of chromeFiles) {
      if (rel === 'manifest.json') continue; // overlay applies only here
      assert.equal(
        sha256(path.join(root, 'dist', 'chrome', ...rel.split('/'))),
        sha256(path.join(root, 'dist', 'firefox', ...rel.split('/'))),
        `${rel} must be byte-identical across targets`,
      );
    }

    // Chrome manifest stays byte-identical to the repository source.
    assert.equal(
      sha256(path.join(root, 'manifest.json')),
      sha256(path.join(root, 'dist', 'chrome', 'manifest.json')),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('targets are isolated: a firefox build does not touch dist/chrome', () => {
  const root = makeFirefoxFixture();
  try {
    assert.equal(runBuildCli(root, 'chrome').status, 0);
    const chromeBefore = snapshot(path.join(root, 'dist', 'chrome'));

    assert.equal(runBuildCli(root, 'firefox').status, 0);
    assert.deepEqual(
      snapshot(path.join(root, 'dist', 'chrome')),
      chromeBefore,
      'dist/chrome must survive a firefox build byte-for-byte',
    );

    // And the reverse.
    const firefoxBefore = snapshot(path.join(root, 'dist', 'firefox'));
    assert.equal(runBuildCli(root, 'chrome').status, 0);
    assert.deepEqual(
      snapshot(path.join(root, 'dist', 'firefox')),
      firefoxBefore,
      'dist/firefox must survive a chrome build byte-for-byte',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing firefox overlay fails validation before any wipe', () => {
  const root = makeFixture(); // no config/firefox.json
  try {
    // Establish prior firefox output that must survive the failed build.
    const seedDir = path.join(root, 'dist', 'firefox');
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'prior-output.txt'), 'previous firefox build');
    const before = snapshot(seedDir);

    const result = runBuildCli(root, 'firefox');
    assert.equal(result.status, 1, 'missing overlay must exit nonzero');
    assert.match(result.stderr, /config\/firefox\.json/, 'stderr must name the overlay config');
    assert.match(result.stderr, /not found/, 'stderr must state the reason');
    assert.ok(!result.stdout.includes('staged'), 'no staging summary for a failed build');
    assert.deepEqual(snapshot(seedDir), before, 'prior dist/firefox must be untouched');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('invalid firefox overlay fails validation before any wipe', () => {
  const root = makeFirefoxFixture({ gecko: { id: '', strict_min_version: '140.0' }, gecko_android: FIREFOX_GECKO_ANDROID });
  try {
    const seedDir = path.join(root, 'dist', 'firefox');
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'prior-output.txt'), 'previous firefox build');
    const before = snapshot(seedDir);

    const result = runBuildCli(root, 'firefox');
    assert.equal(result.status, 1, 'invalid overlay must exit nonzero');
    assert.match(result.stderr, /gecko\.id/, 'stderr must name the offending field');
    assert.ok(!result.stdout.includes('staged'), 'no staging summary for a failed build');
    assert.deepEqual(snapshot(seedDir), before, 'prior dist/firefox must be untouched');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('invalid gecko_android strict_min_version fails validation before any wipe', () => {
  // AMO reads gecko_android to decide Android compatibility; a bad Android
  // minimum version must be caught before any output is wiped.
  const root = makeFirefoxFixture({
    gecko: FIREFOX_GECKO,
    gecko_android: { strict_min_version: '140. 0' },
  });
  try {
    const seedDir = path.join(root, 'dist', 'firefox');
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'prior-output.txt'), 'previous firefox build');
    const before = snapshot(seedDir);

    const result = runBuildCli(root, 'firefox');
    assert.equal(result.status, 1, 'invalid gecko_android version must exit nonzero');
    assert.match(result.stderr, /gecko_android\.strict_min_version/, 'stderr must name the offending field');
    assert.ok(!result.stdout.includes('staged'), 'no staging summary for a failed build');
    assert.deepEqual(snapshot(seedDir), before, 'prior dist/firefox must be untouched');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing gecko_android overlay fails validation before any wipe', () => {
  const root = makeFirefoxFixture({ gecko: FIREFOX_GECKO });
  try {
    const seedDir = path.join(root, 'dist', 'firefox');
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'prior-output.txt'), 'previous firefox build');
    const before = snapshot(seedDir);

    const result = runBuildCli(root, 'firefox');
    assert.equal(result.status, 1, 'missing gecko_android must exit nonzero');
    assert.match(result.stderr, /gecko_android/, 'stderr must name the offending section');
    assert.ok(!result.stdout.includes('staged'), 'no staging summary for a failed build');
    assert.deepEqual(snapshot(seedDir), before, 'prior dist/firefox must be untouched');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unknown --target is rejected', () => {
  const root = makeFixture();
  try {
    const proc = spawnSync(process.execPath, [BUILD_SCRIPT, '--root', root, '--target', 'opera'], {
      encoding: 'utf8',
    });
    assert.equal(proc.status, 1);
    assert.match(proc.stderr, /--target must be one of/);
    assert.ok(!proc.stdout.includes('staged'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('repository firefox build stages the checked-in overlay into dist/firefox', () => {
  // Exercises the real repository, not a fixture. The overlay config is
  // required and checked in; deleting it must fail this test.
  const overlayPath = path.join(ROOT, 'config', 'firefox.json');
  assert.ok(fs.existsSync(overlayPath), 'config/firefox.json must be checked in');

  const distFirefoxFolder = path.join(ROOT, 'dist', 'firefox');
  const result = runBuildCli(ROOT, 'firefox');
  assert.equal(result.status, 0, `repo firefox build should succeed, got: ${result.stderr}`);
  assert.deepEqual(listFiles(distFirefoxFolder), EXTENSION_FILES.slice().sort());

  const repoManifest = readManifest();
  const overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8')).browser_specific_settings;
  const staged = JSON.parse(fs.readFileSync(path.join(distFirefoxFolder, 'manifest.json'), 'utf8'));
  assert.deepEqual(staged, { ...repoManifest, browser_specific_settings: overlay });

  // Shared runtime byte identity against the repository chrome output.
  assert.equal(runBuildCli(ROOT, 'chrome').status, 0);
  for (const rel of EXTENSION_FILES) {
    if (rel === 'manifest.json') continue;
    assert.equal(
      sha256(path.join(ROOT, 'dist', 'chrome', ...rel.split('/'))),
      sha256(path.join(distFirefoxFolder, ...rel.split('/'))),
      `${rel} must be byte-identical across repo targets`,
    );
  }
});

test('repo chrome build remains unchanged with the firefox target present', () => {
  assert.equal(TARGET_NAME, 'chrome', 'default target must remain chrome');
  assert.deepEqual(TARGETS, ['chrome', 'firefox']);
  const result = build();
  assert.deepEqual(result.problems, []);
  assert.equal(result.target, 'chrome');
  assert.equal(sha256(path.join(ROOT, 'manifest.json')), sha256(path.join(DIST, 'manifest.json')));
});

test('checked-in firefox overlay declares gecko_android and chrome output omits it', () => {
  // The first AMO release must declare Android compatibility so AMO does not
  // treat the extension as desktop-only; device testing is not claimed here.
  const overlay = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'firefox.json'), 'utf8')).browser_specific_settings;
  assert.equal(overlay.gecko.id, 'zebra-stripes@jakesws.xyz');
  assert.equal(overlay.gecko.strict_min_version, '140.0');
  assert.deepEqual(overlay.gecko.data_collection_permissions, { required: ['none'] });
  assert.deepEqual(overlay.gecko_android, { strict_min_version: '142.0' });
  assert.ok(
    !('data_collection_permissions' in overlay.gecko_android),
    'data_collection_permissions belongs to gecko only',
  );

  // The chrome target must stay byte-identical and carry no overlay metadata.
  assert.deepEqual(build().problems, []);
  const chromeManifest = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));
  assert.deepEqual(chromeManifest, readManifest(), 'chrome manifest must equal the root manifest');
});

// ---------------------------------------------------------------------------
// In-process failure paths
//
// The CLI failure paths are exercised in-process (not through spawnSync) so
// that coverage instrumentation sees them. Each test captures stderr and
// restores process.exitCode so a failed build does not poison the runner.
// ---------------------------------------------------------------------------

/**
 * Run build() in-process against a fixture root, capturing its stderr output
 * and neutralizing the process.exitCode side effect of fail().
 */
function buildInProcess(root, target) {
  const realWrite = process.stderr.write;
  const realExitCode = process.exitCode;
  let stderr = '';
  try {
    process.stderr.write = (chunk) => {
      stderr += String(chunk);
      return true;
    };
    const result = build(root, target);
    return { result, stderr };
  } finally {
    process.stderr.write = realWrite;
    process.exitCode = realExitCode;
  }
}

test('parseRoot accepts a directory and rejects a missing or flag-shaped value', () => {
  assert.equal(parseRoot([]), ROOT, 'no --root falls back to the repository root');

  const tmp = mkTmp();
  try {
    const dir = path.join(tmp, 'repo');
    fs.mkdirSync(dir);
    assert.equal(parseRoot(['--root', dir]), dir, 'an explicit directory is used as given');

    // `--root` with no following argument.
    const realWrite = process.stderr.write;
    const realExitCode = process.exitCode;
    try {
      process.stderr.write = () => true;
      assert.equal(parseRoot(['--root']), null, '--root with no value must fail');
      assert.equal(process.exitCode, 1, 'a malformed --root must set the exit code');
    } finally {
      process.stderr.write = realWrite;
      process.exitCode = realExitCode;
    }

    // `--root --target chrome`: the next token is a flag, not a directory.
    try {
      process.stderr.write = () => true;
      process.exitCode = 0;
      assert.equal(parseRoot(['--root', '--target', 'chrome']), null);
      assert.equal(process.exitCode, 1);
    } finally {
      process.stderr.write = realWrite;
      process.exitCode = realExitCode;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseTarget accepts known targets and rejects unknown or missing values', () => {
  assert.equal(parseTarget([]), 'chrome', 'no --target falls back to the default');
  assert.equal(parseTarget(['--target', 'chrome']), 'chrome');
  assert.equal(parseTarget(['--target', 'firefox']), 'firefox');

  const realWrite = process.stderr.write;
  const realExitCode = process.exitCode;
  try {
    process.stderr.write = () => true;
    process.exitCode = 0;
    assert.equal(parseTarget(['--target']), null, '--target with no value must fail');
    assert.equal(process.exitCode, 1);

    process.exitCode = 0;
    assert.equal(parseTarget(['--target', 'safari']), null, 'an unknown target must fail');
    assert.equal(process.exitCode, 1);
  } finally {
    process.stderr.write = realWrite;
    process.exitCode = realExitCode;
  }
});

test('readFirefoxOverlay reports a read error other than ENOENT', () => {
  // config/firefox.json exists but is a directory, so readFileSync throws
  // EISDIR rather than ENOENT; the "could not be read" branch must fire.
  const root = mkTmp();
  try {
    fs.mkdirSync(path.join(root, 'config'), { recursive: true });
    fs.mkdirSync(path.join(root, 'config', 'firefox.json'));

    const { problems, browserSpecificSettings } = readFirefoxOverlay(root);
    assert.equal(problems.length, 1, `expected exactly one problem, got: ${problems.join('; ')}`);
    assert.match(problems[0], /config\/firefox\.json: could not be read/);
    assert.equal(browserSpecificSettings, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readFirefoxOverlay reports invalid JSON in the overlay config', () => {
  const root = mkTmp();
  try {
    fs.mkdirSync(path.join(root, 'config'), { recursive: true });
    fs.writeFileSync(path.join(root, 'config', 'firefox.json'), '{ not json');

    const { problems, browserSpecificSettings } = readFirefoxOverlay(root);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /config\/firefox\.json: invalid JSON/);
    assert.equal(browserSpecificSettings, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validate reports an unreadable manifest.json before any wipe', () => {
  const root = makeFixture();
  try {
    // Replace the manifest with unparseable content.
    fs.writeFileSync(path.join(root, 'manifest.json'), '{ broken');

    const { problems, manifest } = validate(root, 'chrome');
    assert.equal(problems.length, 1, `only the manifest problem should be reported, got: ${problems.join('; ')}`);
    assert.match(problems[0], /^manifest\.json: unreadable or invalid JSON/);
    assert.equal(manifest, null, 'no manifest is returned when it cannot be parsed');

    // The build must refuse to wipe dist/chrome.
    const seedDir = path.join(root, 'dist', 'chrome');
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'prior-output.txt'), 'previous build');
    const before = snapshot(seedDir);

    const { result, stderr } = buildInProcess(root, 'chrome');
    assert.deepEqual(result.problems, problems);
    assert.equal(result.target, 'chrome');
    assert.match(stderr, /validation failed, dist\/chrome was not touched/);
    assert.deepEqual(snapshot(seedDir), before, 'a broken manifest must not wipe prior output');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validate rejects a manifest that is not MV3', () => {
  const root = makeFixture();
  try {
    const manifestPath = path.join(root, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.manifest_version = 2;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const { problems } = validate(root, 'chrome');
    assert.equal(problems.length, 1, `only the version problem should be reported, got: ${problems.join('; ')}`);
    assert.match(problems[0], /manifest\.json: manifest_version is 2, expected 3/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validate rejects a popup.html reference outside the allowlist', () => {
  const root = makeFixture();
  try {
    fs.writeFileSync(path.join(root, 'popup.html'), '<html><script src="popup-legacy.js"></script></html>');

    const { problems } = validate(root, 'chrome');
    assert.equal(problems.length, 1, `only the popup reference should be reported, got: ${problems.join('; ')}`);
    assert.match(problems[0], /popup\.html references "popup-legacy\.js" which is not in the build allowlist/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validate reports a missing popup.html', () => {
  const root = makeFixture();
  try {
    fs.rmSync(path.join(root, 'popup.html'));

    const { problems } = validate(root, 'chrome');
    assert.ok(
      problems.some((p) => p === 'popup.html: not found'),
      `missing popup.html must be reported, got: ${problems.join('; ')}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build rejects an unknown target without validating anything', () => {
  const root = makeFixture();
  try {
    const { result, stderr } = buildInProcess(root, 'safari');
    assert.deepEqual(result, { written: [], removed: [], problems: ['unknown target'], target: 'safari' });
    assert.match(stderr, /unknown target "safari"; expected one of chrome, firefox/);
    // No dist directory should have been created for the bogus target.
    assert.ok(!fs.existsSync(path.join(root, 'dist', 'safari')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build refuses to wipe when dist target validation fails', () => {
  // Source validation must pass first, so start from a complete fixture and
  // then break only the dist target.
  const tmp = mkTmp();
  try {
    const root = makeFixture();
    try {
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'important.txt'), 'do not wipe');
      // dist is a junction pointing outside the repository root: validateTarget
      // must reject it before build() wipes anything.
      fs.symlinkSync(outside, path.join(root, 'dist'), 'junction');

      const { result, stderr } = buildInProcess(root, 'chrome');
      assert.ok(
        result.problems.length > 0,
        `target validation must fail, got: ${result.problems.join('; ')}`,
      );
      assert.equal(result.target, 'chrome');
      assert.deepEqual(result.written, []);
      assert.match(stderr, /dist target validation failed/);
      assert.equal(
        fs.readFileSync(path.join(outside, 'important.txt'), 'utf8'),
        'do not wipe',
        'the symlinked dist parent must survive a failed target validation',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('report prints a staging summary only for a clean build', () => {
  const realWrite = process.stdout.write;
  let stdout = '';
  try {
    process.stdout.write = (chunk) => {
      stdout += String(chunk);
      return true;
    };

    report({ written: ['manifest.json', 'content.js'], removed: [], problems: [], target: 'chrome' });
    assert.match(stdout, /build: staged 2 file\(s\) into dist\/chrome/);
    assert.match(stdout, /  manifest\.json\n  content\.js\n/);

    stdout = '';
    report({ written: [], removed: [], problems: ['unknown target'], target: 'chrome' });
    assert.equal(stdout, '', 'a failed build must not print a staging summary');
  } finally {
    process.stdout.write = realWrite;
  }
});
