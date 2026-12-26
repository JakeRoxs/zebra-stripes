#!/usr/bin/env node
'use strict';

/**
 * Zebra Stripes dev workflow: build both extension targets, verify that the
 * built manifests agree with the source versions, and optionally bump the
 * version first.
 *
 * Usage: node scripts/dev-workflow.js <build|verify|bump-and-build patch|minor|major>
 *
 * The script is importable as a module. `createDevWorkflow()` accepts injected
 * collaborators (root, child-process spawner, version bumper, and output
 * streams) so the branches can be exercised in-process without spawning the
 * CLI or mutating the real repository. The CLI entrypoint below is the only
 * thing that runs on `require.main`.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { bumpVersion, BUMPS } = require('./bump-version.js');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const TARGETS = [
  { label: 'Chrome', directory: 'chrome', args: [] },
  { label: 'Firefox', directory: 'firefox', args: ['--target', 'firefox'] },
];

/** Raised by every failure path; carries the exit code and output stream. */
class DevWorkflowError extends Error {
  constructor(message, { stream = 'stderr', code = 1 } = {}) {
    super(message);
    this.name = 'DevWorkflowError';
    this.stream = stream;
    this.code = code;
  }
}

/**
 * Abort the run with a user-facing message. Shared by every failure path so
 * the message, stream, and exit code stay identical regardless of the
 * collaborators the workflow was built with.
 *
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  throw new DevWorkflowError(message);
}

/** Collaborators the workflow depends on; each can be overridden in tests. */
const DEFAULT_DEPS = {
  root: DEFAULT_ROOT,
  spawn: spawnSync,
  bumpVersion,
  execPath: process.execPath,
  stdout: process.stdout,
};

/**
 * Build a workflow bound to the given collaborators.
 *
 * @param {object} [overrides] partial {@link DEFAULT_DEPS} replacement
 * @returns {{ run: (argv: string[]) => void, deps: object, targets: typeof TARGETS }}
 */
function createDevWorkflow(overrides = {}) {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const { root, spawn, bumpVersion: bump, execPath, stdout } = deps;
  const writeOut = (text) => stdout.write(text);

  function readVersion(file) {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).version;
    } catch (error) {
      fail(`${file}: could not read version (${error.message})`);
    }
  }

  function runBuild(target) {
    const result = spawn(
      execPath,
      [path.join(root, 'scripts', 'build.js'), ...target.args],
      { cwd: root, stdio: 'inherit' },
    );
    if (result.error) fail(`${target.label} build could not start (${result.error.message})`);
    if (result.status !== 0) fail(`${target.label} build failed (exit ${result.status})`);
  }

  function verifyBuilds() {
    const sourceVersion = readVersion('manifest.json');
    const packageVersion = readVersion('package.json');
    if (sourceVersion !== packageVersion) {
      fail(`source versions differ: manifest.json=${sourceVersion}, package.json=${packageVersion}`);
    }

    for (const target of TARGETS) {
      const manifestPath = path.join(root, 'dist', target.directory, 'manifest.json');
      let builtVersion;
      try {
        builtVersion = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version;
      } catch (error) {
        fail(`${manifestPath}: missing or invalid build manifest (${error.message})`);
      }
      if (builtVersion !== sourceVersion) {
        fail(`${target.label} output is stale: source=${sourceVersion}, dist=${builtVersion}`);
      }
      writeOut(`✓ ${target.label} v${builtVersion} → dist/${target.directory}\n`);
    }
    writeOut(`✓ All versions synchronized at v${sourceVersion}\n`);
  }

  function buildBoth() {
    for (const target of TARGETS) runBuild(target);
    verifyBuilds();
    writeOut('Ready to reload the extension in your browser.\n');
  }

  function run(argv) {
    const [command, bumpKind] = argv;
    if (command === 'build' && argv.length === 1) {
      buildBoth();
      return;
    }
    if (command === 'verify' && argv.length === 1) {
      verifyBuilds();
      return;
    }
    if (command === 'bump-and-build' && BUMPS.includes(bumpKind) && argv.length === 2) {
      const result = bump(root, bumpKind);
      if (!result.ok) fail(result.problems.join('; '));
      writeOut(`Version bumped: ${result.previous} → ${result.next}\n`);
      buildBoth();
      return;
    }
    fail('usage: node scripts/dev-workflow.js <build|verify|bump-and-build patch|minor|major>');
  }

  return { run, verifyBuilds, buildBoth, deps, targets: TARGETS };
}

/**
 * Run the workflow with default collaborators. Throws {@link DevWorkflowError}
 * on failure; the caller decides how to render it.
 *
 * @param {string[]} argv
 * @param {object} [overrides]
 */
function runDevWorkflow(argv, overrides) {
  return createDevWorkflow(overrides).run(argv);
}

if (require.main === module) {
  try {
    runDevWorkflow(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof DevWorkflowError)) throw error;
    process[error.stream].write(`dev-workflow: ${error.message}\n`);
    process.exitCode = error.code;
  }
}

module.exports = {
  createDevWorkflow,
  runDevWorkflow,
  DevWorkflowError,
  DEFAULT_DEPS,
  DEFAULT_ROOT,
  TARGETS,
  BUMPS,
};
