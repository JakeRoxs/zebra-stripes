'use strict';

/**
 * Tests for scripts/dev-workflow.js.
 *
 * Two layers of coverage:
 *
 * 1. In-process unit tests (below). `scripts/dev-workflow.js` exports
 *    `createDevWorkflow()`, which accepts injected collaborators — root, child
 *    process spawner, version bumper, and output streams — so every branch is
 *    exercised directly, with no subprocess and no mutation of the real
 *    repository.
 * 2. CLI integration tests. These spawn a byte-identical copy of the script in
 *    a temporary `<tmp>/scripts/` directory; the copy's __dirname makes ROOT
 *    resolve to the fixture root. A guard test asserts the copy stays
 *    identical to the repository file so silent drift is caught.
 *
 * No external dependencies.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..');
const REPO_SCRIPT = path.join(REPO_ROOT, 'scripts', 'dev-workflow.js');
const REPO_BUMP = path.join(REPO_ROOT, 'scripts', 'bump-version.js');
const { createDevWorkflow, DevWorkflowError, BUMPS } = require(REPO_SCRIPT);

/** Hashes of the repository scripts, captured at load for the drift guard. */
const REPO_SCRIPT_SHA = crypto.createHash('sha256').update(fs.readFileSync(REPO_SCRIPT)).digest('hex');
const REPO_BUMP_SHA = crypto.createHash('sha256').update(fs.readFileSync(REPO_BUMP)).digest('hex');

/** Real source files, snapshotted at load to prove the tests never mutate them. */
const REAL_PKG_BYTES = fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8');
const REAL_MANIFEST_BYTES = fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8');

/** Version used by every fixture; never the real repository version. */
const FIXTURE_VERSION = '1.2.3';
const FIXTURE_NEXT = '1.2.4';

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Build an isolated fixture root containing a copy of dev-workflow.js, the
 * bump-version.js it requires, a stub build.js, and a source manifest plus
 * package.json at FIXTURE_VERSION.
 *
 * @param {object} [overrides] per-target dist overrides, e.g. { chrome: '9.9.9', firefox: null }
 */
function makeFixture(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zebra-devworkflow-'));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });

  // Byte-identical copies of the scripts under test.
  fs.copyFileSync(REPO_SCRIPT, path.join(root, 'scripts', 'dev-workflow.js'));
  fs.copyFileSync(REPO_BUMP, path.join(root, 'scripts', 'bump-version.js'));

  // Stub build.js: records its argv and writes a dist manifest at the
  // fixture's current source version so the verify step can pass.
  fs.writeFileSync(
    path.join(root, 'scripts', 'build.js'),
    `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const target = process.argv.includes('--target')
  ? process.argv[process.argv.indexOf('--target') + 1]
  : 'chrome';
fs.appendFileSync(
  path.join(ROOT, 'build-calls.jsonl'),
  JSON.stringify({ target, argv: process.argv.slice(2) }) + '\\n',
);
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
fs.mkdirSync(path.join(ROOT, 'dist', target), { recursive: true });
fs.writeFileSync(
  path.join(ROOT, 'dist', target, 'manifest.json'),
  JSON.stringify({ manifest_version: 3, name: 'Zebra Stripes', version }, null, 2) + '\\n',
);
process.stdout.write('stub build ok: ' + target + '\\n');
`,
  );

  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify(
      { name: 'zebra-stripes', version: FIXTURE_VERSION, private: true, license: 'MIT' },
      null,
      2,
    ) + '\n',
  );
  fs.writeFileSync(
    path.join(root, 'manifest.json'),
    JSON.stringify(
      { manifest_version: 3, name: 'Zebra Stripes', version: FIXTURE_VERSION },
      null,
      2,
    ) + '\n',
  );

  // Seed both dist targets at the fixture version by default.
  for (const target of ['chrome', 'firefox']) {
    const version = Object.prototype.hasOwnProperty.call(overrides, target)
      ? overrides[target]
      : FIXTURE_VERSION;
    if (version === null) continue; // missing dist manifest
    const dir = path.join(root, 'dist', target);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ manifest_version: 3, name: 'Zebra Stripes', version }, null, 2) + '\n',
    );
  }

  return {
    root,
    script: path.join(root, 'scripts', 'dev-workflow.js'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function readJson(root, name) {
  return JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
}

function snapshot(root) {
  return {
    pkg: fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
    manifest: fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'),
  };
}

/** Run a dev-workflow copy (or the real script) and capture its result. */
function run(scriptPath, args, cwd) {
  const proc = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    cwd: cwd ?? path.dirname(path.dirname(scriptPath)),
  });
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

const USAGE = /usage: node scripts\/dev-workflow\.js <build\|verify\|bump-and-build patch\|minor\|major>/;

// ---------------------------------------------------------------------------
// In-process unit tests
// ---------------------------------------------------------------------------

/** Fake output streams that record writes instead of hitting the terminal. */
function fakeStreams() {
  const stdout = [];
  const stderr = [];
  return {
    stdout: { write: (text) => stdout.push(String(text)) },
    stderr: { write: (text) => stderr.push(String(text)) },
    stdoutText: () => stdout.join(''),
    stderrText: () => stderr.join(''),
  };
}

/**
 * Fake spawner that mimics the repo's scripts/build.js: it records each call
 * and writes a dist manifest at the fixture's current source version so the
 * verify step can pass. Override `status` or `error` to simulate a failure.
 */
function fakeBuildRunner(root, { status = 0, error = null } = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (!error && status === 0) {
      const target = args.includes('--target') ? args[args.indexOf('--target') + 1] : 'chrome';
      const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
      fs.mkdirSync(path.join(root, 'dist', target), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'dist', target, 'manifest.json'),
        JSON.stringify({ manifest_version: 3, name: 'Zebra Stripes', version }, null, 2) + '\n',
      );
    }
    return { status, error };
  };
  return { spawn, calls };
}

/** Fake version bumper that records calls and returns a fixed result. */
function fakeBumper(result) {
  const calls = [];
  const bumpVersion = (root, kind) => {
    calls.push({ root, kind });
    return result;
  };
  return { bumpVersion, calls };
}

/** Build a workflow bound to a fixture root and fake collaborators. */
function workflow(root, overrides = {}) {
  const streams = fakeStreams();
  const deps = { root, stdout: streams.stdout, ...overrides };
  const wf = createDevWorkflow(deps);
  return { wf, ...deps, ...streams };
}

/** Assert the workflow failed with the expected message and exit code. */
function assertFails(fn, message, code = 1, stream = 'stderr') {
  assert.throws(
    fn,
    (error) => {
      assert.ok(error instanceof DevWorkflowError, `expected DevWorkflowError, got ${error}`);
      assert.match(error.message, message);
      assert.equal(error.code, code);
      assert.equal(error.stream, stream);
      return true;
    },
  );
}

test('requiring the module does not run the CLI', () => {
  // The require at the top of this file proves the entrypoint guard works;
  // this test documents the intent explicitly.
  const mod = require(REPO_SCRIPT);
  assert.equal(typeof mod.createDevWorkflow, 'function');
  assert.equal(typeof mod.runDevWorkflow, 'function');
  assert.deepEqual(mod.BUMPS, BUMPS);
});

test('build builds both targets and reports the synchronized version', () => {
  const f = makeFixture();
  try {
    const runner = fakeBuildRunner(f.root);
    const { wf, stdoutText } = workflow(f.root, { spawn: runner.spawn });
    wf.run(['build']);

    assert.deepEqual(
      runner.calls.map((c) => c.args),
      [
        [path.join(f.root, 'scripts', 'build.js')],
        [path.join(f.root, 'scripts', 'build.js'), '--target', 'firefox'],
      ],
    );
    for (const call of runner.calls) {
      assert.equal(call.opts.cwd, f.root);
      assert.equal(call.opts.stdio, 'inherit');
    }
    assert.match(stdoutText(), /Chrome v1\.2\.3 → dist\/chrome/);
    assert.match(stdoutText(), /Firefox v1\.2\.3 → dist\/firefox/);
    assert.match(stdoutText(), /All versions synchronized at v1\.2\.3/);
    assert.match(stdoutText(), /Ready to reload the extension in your browser\./);
  } finally {
    f.cleanup();
  }
});

test('build passes the target args through to the build script', () => {
  const f = makeFixture();
  try {
    const runner = fakeBuildRunner(f.root);
    const { wf } = workflow(f.root, { spawn: runner.spawn });
    wf.run(['build']);
    assert.deepEqual(
      runner.calls.map((c) => c.args),
      [
        [path.join(f.root, 'scripts', 'build.js')],
        [path.join(f.root, 'scripts', 'build.js'), '--target', 'firefox'],
      ],
    );
  } finally {
    f.cleanup();
  }
});

test('verify reads versions from the injected root, not the repository', () => {
  const f = makeFixture();
  try {
    const { wf, stdoutText } = workflow(f.root);
    wf.run(['verify']);
    assert.match(stdoutText(), /All versions synchronized at v1\.2\.3/);
    // Sanity: the fixture version differs from the real repository version.
    assert.notEqual(readJson(f.root, 'package.json').version, JSON.parse(REAL_PKG_BYTES).version);
  } finally {
    f.cleanup();
  }
});

test('build reports a spawn error and names the target', () => {
  const f = makeFixture();
  try {
    const { wf } = workflow(f.root, {
      spawn: () => ({ status: null, error: new Error('ENOENT') }),
    });
    assertFails(() => wf.run(['build']), /Chrome build could not start \(ENOENT\)/);
  } finally {
    f.cleanup();
  }
});

test('build reports a nonzero build exit status', () => {
  const f = makeFixture();
  try {
    const { wf } = workflow(f.root, { spawn: () => ({ status: 2, error: null }) });
    assertFails(() => wf.run(['build']), /Chrome build failed \(exit 2\)/);
  } finally {
    f.cleanup();
  }
});

test('build reports the firefox build failure with its label', () => {
  const f = makeFixture();
  try {
    const { wf } = workflow(f.root, {
      spawn: (cmd, args) => ({
        status: args.includes('--target') ? 3 : 0,
        error: null,
      }),
    });
    assertFails(() => wf.run(['build']), /Firefox build failed \(exit 3\)/);
  } finally {
    f.cleanup();
  }
});

test('bump-and-build bumps and then builds both targets', () => {
  const f = makeFixture();
  try {
    const runner = fakeBuildRunner(f.root);
    const bumper = fakeBumper({ ok: true, problems: [], previous: FIXTURE_VERSION, next: FIXTURE_NEXT });
    const { wf, stdoutText } = workflow(f.root, { spawn: runner.spawn, bumpVersion: bumper.bumpVersion });
    wf.run(['bump-and-build', 'patch']);

    assert.deepEqual(bumper.calls, [{ root: f.root, kind: 'patch' }]);
    assert.match(stdoutText(), /Version bumped: 1\.2\.3 → 1\.2\.4/);
    assert.match(stdoutText(), /All versions synchronized at v1\.2\.3/);
    assert.match(stdoutText(), /Ready to reload the extension in your browser\./);
    assert.equal(runner.calls.length, 2);
  } finally {
    f.cleanup();
  }
});

test('bump-and-build surfaces bumper problems joined with semicolons', () => {
  const f = makeFixture();
  try {
    const runner = fakeBuildRunner(f.root);
    const bumper = fakeBumper({
      ok: false,
      problems: ["package.json version '1.2.3' does not match", 'manifest.json: unreadable'],
      previous: null,
      next: null,
    });
    const { wf } = workflow(f.root, { spawn: runner.spawn, bumpVersion: bumper.bumpVersion });
    assertFails(() => wf.run(['bump-and-build', 'minor']), /does not match; manifest\.json: unreadable/);
    assert.equal(runner.calls.length, 0, 'a failed bump must not invoke the build');
  } finally {
    f.cleanup();
  }
});

test('bump-and-build accepts each supported bump kind', () => {
  for (const kind of BUMPS) {
    const f = makeFixture();
    try {
      const bumper = fakeBumper({ ok: true, problems: [], previous: '1.2.3', next: '9.9.9' });
      const { wf } = workflow(f.root, {
        spawn: () => ({ status: 0, error: null }),
        bumpVersion: bumper.bumpVersion,
      });
      wf.run(['bump-and-build', kind]);
      assert.deepEqual(bumper.calls, [{ root: f.root, kind }]);
    } finally {
      f.cleanup();
    }
  }
});

test('verify fails when the source manifest is unreadable', () => {
  const f = makeFixture();
  try {
    fs.rmSync(path.join(f.root, 'manifest.json'));
    const { wf } = workflow(f.root);
    assertFails(() => wf.run(['verify']), /manifest\.json: could not read version/);
  } finally {
    f.cleanup();
  }
});

test('verify fails when package.json and manifest.json disagree', () => {
  const f = makeFixture();
  try {
    const pkg = readJson(f.root, 'package.json');
    pkg.version = '9.9.9';
    fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    const { wf } = workflow(f.root);
    assertFails(
      () => wf.run(['verify']),
      /source versions differ: manifest\.json=1\.2\.3, package\.json=9\.9\.9/,
    );
  } finally {
    f.cleanup();
  }
});

test('verify fails on a missing or invalid dist manifest', () => {
  for (const [target, content] of [
    ['chrome', null],
    ['firefox', '{ not json'],
  ]) {
    const f = makeFixture();
    try {
      const dir = path.join(f.root, 'dist', target);
      if (content === null) fs.rmSync(dir, { recursive: true, force: true });
      else fs.writeFileSync(path.join(dir, 'manifest.json'), content);

      const { wf } = workflow(f.root);
      assertFails(() => wf.run(['verify']), /missing or invalid build manifest/);
    } finally {
      f.cleanup();
    }
  }
});

test('verify reports stale output with both source and dist versions', () => {
  const f = makeFixture({ chrome: '1.2.2' });
  try {
    const { wf, stdoutText } = workflow(f.root);
    assertFails(() => wf.run(['verify']), /Chrome output is stale: source=1\.2\.3, dist=1\.2\.2/);
    assert.equal(stdoutText(), '', 'a failed verify must not print success lines');
  } finally {
    f.cleanup();
  }
});

test('verify stops at the first failing target', () => {
  const f = makeFixture({ chrome: '1.2.2', firefox: '1.2.1' });
  try {
    const { wf } = workflow(f.root);
    assertFails(() => wf.run(['verify']), /Chrome output is stale/);
  } finally {
    f.cleanup();
  }
});

test('verify never writes to the fixture source files', () => {
  const f = makeFixture({ firefox: null });
  try {
    const before = snapshot(f.root);
    const { wf } = workflow(f.root);
    assertFails(() => wf.run(['verify']), /missing or invalid build manifest/);
    assert.deepEqual(snapshot(f.root), before, 'verify must be read-only');
  } finally {
    f.cleanup();
  }
});

test('unknown or missing commands fall through to the usage message', () => {
  const cases = [[], ['frobnicate'], ['BUILD'], ['verify', 'extra'], ['build', 'extra']];
  for (const args of cases) {
    const f = makeFixture();
    try {
      const { wf } = workflow(f.root);
      assertFails(() => wf.run(args), USAGE);
    } finally {
      f.cleanup();
    }
  }
});

test('bump-and-build rejects a bump kind the bumper does not accept', () => {
  for (const args of [['bump-and-build'], ['bump-and-build', 'micro'], ['bump-and-build', 'PATCH'], ['bump-and-build', 'patch', 'extra']]) {
    const f = makeFixture();
    try {
      const bumper = fakeBumper({ ok: true, problems: [], previous: FIXTURE_VERSION, next: FIXTURE_NEXT });
      const { wf } = workflow(f.root, { bumpVersion: bumper.bumpVersion });
      assertFails(() => wf.run(args), USAGE);
      assert.equal(bumper.calls.length, 0, 'an invalid bump kind must not reach the bumper');
    } finally {
      f.cleanup();
    }
  }
});

test('failures ignore injected collaborators and always use the shared error contract', () => {
  // `fail` is a module-level helper, so every failure path throws the same
  // DevWorkflowError contract regardless of what was injected. A regression
  // here would let one path report a different stream or exit code.
  const f = makeFixture();
  try {
    for (const overrides of [
      { stdout: { write() {} } },
      { stderr: { write() {} }, stdout: { write() {} } },
      { stdout: () => { throw new Error('unused'); } },
    ]) {
      const { wf } = workflow(f.root, overrides);
      assertFails(() => wf.run(['nonsense']), USAGE, 1, 'stderr');
    }
    // Same contract for a path that reads injected files.
    const { wf } = workflow(f.root);
    assertFails(() => wf.run(['verify', 'extra']), USAGE, 1, 'stderr');
  } finally {
    f.cleanup();
  }
});

test('runDevWorkflow is a thin wrapper over createDevWorkflow', () => {
  const f = makeFixture({ firefox: null });
  try {
    const { runDevWorkflow } = require(REPO_SCRIPT);
    const streams = fakeStreams();
    assert.throws(
      () => runDevWorkflow(['verify'], { root: f.root, stdout: streams.stdout }),
      (error) => error instanceof DevWorkflowError,
    );
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Usage rejection: real repository script, invalid argv only, no fs writes
// ---------------------------------------------------------------------------

test('real script rejects unknown or missing commands with a usage message', () => {
  for (const args of [[], ['frobnicate'], ['BUILD'], ['verify', 'extra'], ['build', 'extra']]) {
    const result = run(REPO_SCRIPT, args);
    assert.equal(result.status, 1, `argv ${JSON.stringify(args)} must exit 1`);
    assert.match(result.stderr, USAGE, `argv ${JSON.stringify(args)} must print usage`);
    assert.equal(result.stdout, '', `argv ${JSON.stringify(args)} must not print to stdout`);
  }
});

test('real script rejects bump-and-build with a missing or invalid bump kind', () => {
  for (const args of [
    ['bump-and-build'],
    ['bump-and-build', 'micro'],
    ['bump-and-build', 'PATCH'],
    ['bump-and-build', 'patch', 'extra'],
    ['bump-and-build', 'patch', 'minor'],
  ]) {
    const result = run(REPO_SCRIPT, args);
    assert.equal(result.status, 1, `argv ${JSON.stringify(args)} must exit 1`);
    assert.match(result.stderr, USAGE, `argv ${JSON.stringify(args)} must print usage`);
    assert.equal(result.stdout, '', `argv ${JSON.stringify(args)} must not print to stdout`);
  }
});

test('real script rejects valid commands with trailing arguments', () => {
  // `verify foo` and `build foo` fall through to the usage branch because
  // argv.length must be exactly 1. This is a real hazard: a typo'd extra
  // token silently becomes a build instead of an error.
  for (const args of [['verify', 'foo'], ['build', 'foo']]) {
    const result = run(REPO_SCRIPT, args);
    assert.equal(result.status, 1, `argv ${JSON.stringify(args)} must exit 1`);
    assert.match(result.stderr, USAGE);
  }
});

// ---------------------------------------------------------------------------
// verify: fixture-driven, read-only
// ---------------------------------------------------------------------------

test('verify passes when every version matches the source', () => {
  const f = makeFixture();
  try {
    const result = run(f.script, ['verify']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Chrome v1\.2\.3 → dist\/chrome/);
    assert.match(result.stdout, /Firefox v1\.2\.3 → dist\/firefox/);
    assert.match(result.stdout, /All versions synchronized at v1\.2\.3/);
    assert.equal(result.stderr, '');
  } finally {
    f.cleanup();
  }
});

test('verify fails and names the target when a dist manifest is missing', () => {
  const f = makeFixture({ firefox: null });
  try {
    const result = run(f.script, ['verify']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /missing or invalid build manifest/);
    assert.match(result.stderr, /dist[\\/]firefox[\\/]manifest\.json/);
    assert.doesNotMatch(result.stderr, /Chrome/);
  } finally {
    f.cleanup();
  }
});

test('verify fails when a dist manifest is not valid JSON', () => {
  const f = makeFixture();
  try {
    const p = path.join(f.root, 'dist', 'chrome', 'manifest.json');
    fs.writeFileSync(p, '{ not json');
    const result = run(f.script, ['verify']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /missing or invalid build manifest/);
    assert.match(result.stderr, /dist[\\/]chrome[\\/]manifest\.json/);
  } finally {
    f.cleanup();
  }
});

test('verify reports stale output with both source and dist versions', () => {
  const f = makeFixture({ chrome: '1.2.2' });
  try {
    const result = run(f.script, ['verify']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Chrome output is stale: source=1\.2\.3, dist=1\.2\.2/);
    assert.equal(result.stdout, '', 'a failed verify must not print success lines');
  } finally {
    f.cleanup();
  }
});

test('verify fails when package.json and manifest.json disagree', () => {
  const f = makeFixture();
  try {
    const pkg = readJson(f.root, 'package.json');
    pkg.version = '9.9.9';
    fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

    const result = run(f.script, ['verify']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /source versions differ: manifest\.json=1\.2\.3, package\.json=9\.9\.9/);
    // Dist staleness is never reached; the source check short-circuits.
    assert.doesNotMatch(result.stderr, /stale/);
  } finally {
    f.cleanup();
  }
});

test('verify fails when the source manifest.json is unreadable', () => {
  const f = makeFixture();
  try {
    fs.rmSync(path.join(f.root, 'manifest.json'));
    const result = run(f.script, ['verify']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /manifest\.json: could not read version/);
  } finally {
    f.cleanup();
  }
});

test('verify never writes to the fixture source files', () => {
  const f = makeFixture({ firefox: null });
  try {
    const before = snapshot(f.root);
    const result = run(f.script, ['verify']);
    assert.equal(result.status, 1);
    assert.deepEqual(snapshot(f.root), before, 'verify must be read-only');
  } finally {
    f.cleanup();
  }
});

test('verify stops at the first failing target and does not report later ones', () => {
  const f = makeFixture({ chrome: '1.2.2', firefox: '1.2.1' });
  try {
    const result = run(f.script, ['verify']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Chrome output is stale/);
    // fail() exits immediately, so Firefox is never inspected.
    assert.doesNotMatch(result.stderr, /Firefox output is stale/);
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// bump-and-build: fixture-driven, exercises the real bump + stub build
// ---------------------------------------------------------------------------

test('bump-and-build bumps the fixture and builds both targets', () => {
  const f = makeFixture();
  try {
    const result = run(f.script, ['bump-and-build', 'patch']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Version bumped: 1\.2\.3 → 1\.2\.4/);
    assert.match(result.stdout, /All versions synchronized at v1\.2\.4/);
    assert.equal(readJson(f.root, 'package.json').version, FIXTURE_NEXT);
    assert.equal(readJson(f.root, 'manifest.json').version, FIXTURE_NEXT);
    assert.equal(readJson(f.root, 'dist/chrome/manifest.json').version, FIXTURE_NEXT);
    assert.equal(readJson(f.root, 'dist/firefox/manifest.json').version, FIXTURE_NEXT);

    const calls = fs
      .readFileSync(path.join(f.root, 'build-calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.deepEqual(calls, [
      { target: 'chrome', argv: [] },
      { target: 'firefox', argv: ['--target', 'firefox'] },
    ]);
  } finally {
    f.cleanup();
  }
});

test('bump-and-build rejects a bump kind the bumper does not accept', () => {
  const f = makeFixture();
  try {
    const result = run(f.script, ['bump-and-build', 'micro']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, USAGE);
    assert.equal(readJson(f.root, 'package.json').version, FIXTURE_VERSION);
    assert.equal(readJson(f.root, 'manifest.json').version, FIXTURE_VERSION);
  } finally {
    f.cleanup();
  }
});

test('bump-and-build surfaces a bumper failure without building', () => {
  const f = makeFixture();
  try {
    // Diverge the source files so bumpVersion refuses to write.
    const pkg = readJson(f.root, 'package.json');
    pkg.version = '0.2.5';
    fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

    const result = run(f.script, ['bump-and-build', 'patch']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /does not match/);
    assert.ok(
      !fs.existsSync(path.join(f.root, 'build-calls.jsonl')),
      'a failed bump must not invoke the build',
    );
  } finally {
    f.cleanup();
  }
});

test('bump-and-build reports a build failure and exits nonzero', () => {
  const f = makeFixture();
  try {
    // Replace the stub with one that exits nonzero, as a real build failure would.
    fs.writeFileSync(
      path.join(f.root, 'scripts', 'build.js'),
      "'use strict';\nprocess.stderr.write('stub build blew up\\n');\nprocess.exit(2);\n",
    );

    const result = run(f.script, ['bump-and-build', 'patch']);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Version bumped: 1\.2\.3 → 1\.2\.4/);
    assert.match(result.stderr, /Chrome build failed \(exit 2\)/);
    // The bump already happened, so the source files are now diverged from
    // the un-built dist output; a subsequent verify must catch that.
    assert.equal(readJson(f.root, 'package.json').version, FIXTURE_NEXT);
    const verify = run(f.script, ['verify']);
    assert.equal(verify.status, 1);
    assert.match(verify.stderr, /Chrome output is stale: source=1\.2\.4, dist=1\.2\.3/);
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

test('the fixture copy of dev-workflow.js is byte-identical to the repository script', () => {
  // Without this, every fixture test could silently exercise a stale copy.
  const f = makeFixture();
  try {
    assert.equal(
      sha256(path.join(f.root, 'scripts', 'dev-workflow.js')),
      REPO_SCRIPT_SHA,
      'fixture copy of dev-workflow.js must match scripts/dev-workflow.js',
    );
    assert.equal(
      sha256(path.join(f.root, 'scripts', 'bump-version.js')),
      REPO_BUMP_SHA,
      'fixture copy of bump-version.js must match the repository',
    );
  } finally {
    f.cleanup();
  }
});

test('the real repository package.json and manifest.json were not mutated', () => {
  // The usage-rejection tests spawn the real script; this proves none of them
  // reached a write path. Byte comparison keeps it valid as the version changes.
  assert.equal(
    fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
    REAL_PKG_BYTES,
    'no test may rewrite the real package.json',
  );
  assert.equal(
    fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'),
    REAL_MANIFEST_BYTES,
    'no test may rewrite the real manifest.json',
  );
});