#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { bumpVersion, BUMPS } = require('./bump-version.js');

const ROOT = path.resolve(__dirname, '..');
const TARGETS = [
  { label: 'Chrome', directory: 'chrome', args: [] },
  { label: 'Firefox', directory: 'firefox', args: ['--target', 'firefox'] },
];

function fail(message) {
  process.stderr.write(`dev-workflow: ${message}\n`);
  process.exit(1);
}

function readVersion(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8')).version;
  } catch (error) {
    fail(`${file}: could not read version (${error.message})`);
  }
}

function runBuild(target) {
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'build.js'), ...target.args],
    { cwd: ROOT, stdio: 'inherit' },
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
    const manifestPath = path.join(ROOT, 'dist', target.directory, 'manifest.json');
    let builtVersion;
    try {
      builtVersion = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version;
    } catch (error) {
      fail(`${manifestPath}: missing or invalid build manifest (${error.message})`);
    }
    if (builtVersion !== sourceVersion) {
      fail(`${target.label} output is stale: source=${sourceVersion}, dist=${builtVersion}`);
    }
    process.stdout.write(`✓ ${target.label} v${builtVersion} → dist/${target.directory}\n`);
  }
  process.stdout.write(`✓ All versions synchronized at v${sourceVersion}\n`);
}

function buildBoth() {
  for (const target of TARGETS) runBuild(target);
  verifyBuilds();
  process.stdout.write('Ready to reload the extension in your browser.\n');
}

function main(argv) {
  const [command, bump] = argv;
  if (command === 'build' && argv.length === 1) {
    buildBoth();
    return;
  }
  if (command === 'verify' && argv.length === 1) {
    verifyBuilds();
    return;
  }
  if (command === 'bump-and-build' && BUMPS.includes(bump) && argv.length === 2) {
    const result = bumpVersion(ROOT, bump);
    if (!result.ok) fail(result.problems.join('; '));
    process.stdout.write(`Version bumped: ${result.previous} → ${result.next}\n`);
    buildBoth();
    return;
  }
  fail('usage: node scripts/dev-workflow.js <build|verify|bump-and-build patch|minor|major>');
}

main(process.argv.slice(2));
