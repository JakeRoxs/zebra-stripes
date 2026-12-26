#!/usr/bin/env node
'use strict';

/**
 * Stage the Zebra Stripes Manifest V3 extension into dist/<target>.
 *
 * No external dependencies and no bundler. The staged directory is the
 * extension source itself, so it can be loaded unpacked in the target
 * browser as-is; it is not signed for Firefox. The file list is a fixed
 * allowlist; validators reject drift and unsafe paths before any output is
 * wiped.
 *
 * Targets:
 *   chrome   (default) The root manifest.json is authoritative and copied
 *            byte-identical into the output.
 *   firefox  The root manifest.json is still authoritative; the staged
 *            manifest adds browser_specific_settings.gecko and
 *            .gecko_android, merged structurally from the checked-in
 *            overlay config/firefox.json. The overlay itself is never
 *            copied into either artifact. Validation of the overlay
 *            happens before any output is wiped, so a missing or invalid
 *            overlay leaves prior output intact.
 *
 * Each target is staged into its own directory; building one target never
 * touches the other.
 *
 * Usage: node scripts/build.js [--root <dir>] [--target chrome|firefox]
 *
 *   --root    Repository root to build from. Defaults to the parent of this
 *             script (the repository root). Used by the isolated fixture
 *             tests.
 *   --target  Browser target to stage. Defaults to "chrome".
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  EXTENSION_FILES,
  MANIFEST_NAME,
  findUnknownManifestRefs,
  extractHtmlRefs,
  validateSourceFiles,
  validateTarget,
  validateFirefoxOverlayConfig,
  mergeFirefoxOverlay,
} = require('./lib/extension-files.js');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const TARGETS = ['chrome', 'firefox'];
const DEFAULT_TARGET = 'chrome';
const FIREFOX_OVERLAY_REL = ['config', 'firefox.json'];

function fail(message) {
  process.stderr.write(`build: ${message}\n`);
  process.exitCode = 1;
  return null;
}

function parseRoot(argv) {
  const i = argv.indexOf('--root');
  if (i === -1) return DEFAULT_ROOT;
  const value = argv[i + 1];
  if (!value || value.startsWith('--')) {
    process.stderr.write('build: --root requires a directory argument\n');
    process.exitCode = 1;
    return null;
  }
  return path.resolve(value);
}

function parseTarget(argv) {
  const i = argv.indexOf('--target');
  if (i === -1) return DEFAULT_TARGET;
  const value = argv[i + 1];
  if (!value || !TARGETS.includes(value)) {
    process.stderr.write(`build: --target must be one of ${TARGETS.join(', ')}\n`);
    process.exitCode = 1;
    return null;
  }
  return value;
}

/**
 * Load and structurally validate the Firefox overlay config.
 * @returns {{ problems: string[], browserSpecificSettings: object|null }}
 */
function readFirefoxOverlay(root) {
  const overlayPath = path.join(root, ...FIREFOX_OVERLAY_REL);
  let text;
  try {
    text = fs.readFileSync(overlayPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        problems: ['config/firefox.json: not found (required for the firefox target)'],
        browserSpecificSettings: null,
      };
    }
    return {
      problems: [`config/firefox.json: could not be read (${err?.message ?? ''})`],
      browserSpecificSettings: null,
    };
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch (err) {
    return {
      problems: [`config/firefox.json: invalid JSON (${err.message})`],
      browserSpecificSettings: null,
    };
  }
  const problems = validateFirefoxOverlayConfig(config);
  if (problems.length > 0) return { problems, browserSpecificSettings: null };
  return { problems: [], browserSpecificSettings: config.browser_specific_settings };
}

/**
 * Run every validation gate. Nothing is written or deleted until all pass.
 * @returns {{ problems: string[], manifest: object|null, browserSpecificSettings: object|null }}
 */
function validate(root, target) {
  const problems = [];

  // 1. Manifest must parse and be MV3.
  const manifestPath = path.join(root, MANIFEST_NAME);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { problems: [`manifest.json: unreadable or invalid JSON (${err.message})`], manifest: null };
  }
  if (manifest.manifest_version !== 3) {
    problems.push(`manifest.json: manifest_version is ${manifest.manifest_version}, expected 3`);
  }

  // 2. Every manifest file reference must be covered by the allowlist.
  for (const ref of findUnknownManifestRefs(manifest)) {
    problems.push(`manifest.json references "${ref}" which is not in the build allowlist`);
  }

  // 3. popup.html must not reference files outside the allowlist.
  const popupPath = path.join(root, 'popup.html');
  if (fs.existsSync(popupPath)) {
    for (const ref of extractHtmlRefs(fs.readFileSync(popupPath, 'utf8'))) {
      if (!EXTENSION_FILES.includes(ref)) {
        problems.push(`popup.html references "${ref}" which is not in the build allowlist`);
      }
    }
  } else {
    problems.push('popup.html: not found');
  }

  // 4. Every allowlisted file must be a regular, in-root file.
  problems.push(...validateSourceFiles(root));

  // 5. The Firefox overlay must exist and be structurally valid. Checked
  //    before any wipe so a bad overlay preserves prior output.
  let browserSpecificSettings = null;
  if (target === 'firefox') {
    const overlay = readFirefoxOverlay(root);
    problems.push(...overlay.problems);
    browserSpecificSettings = overlay.browserSpecificSettings;
  }

  return { problems, manifest, browserSpecificSettings };
}

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/**
 * @param {string} root repository root
 * @param {string} target one of TARGETS
 */
function build(root = DEFAULT_ROOT, target = DEFAULT_TARGET) {
  if (!TARGETS.includes(target)) {
    fail(`unknown target "${target}"; expected one of ${TARGETS.join(', ')}`);
    return { written: [], removed: [], problems: ['unknown target'], target };
  }

  const { problems: sourceProblems, manifest, browserSpecificSettings } = validate(root, target);
  if (sourceProblems.length > 0) {
    fail(
      `validation failed, dist/${target} was not touched:\n` +
        sourceProblems.map((p) => `  - ${p}`).join('\n') +
        '\n',
    );
    return { written: [], removed: [], problems: sourceProblems, target };
  }

  const targetDir = path.join(root, 'dist', target);
  const { problems: targetProblems, target: resolvedTarget } = validateTarget(root, targetDir, target);
  if (targetProblems.length > 0) {
    fail(
      `dist target validation failed:\n` +
        targetProblems.map((p) => `  - ${p}`).join('\n') +
        '\n',
    );
    return { written: [], removed: [], problems: targetProblems, target };
  }

  // Replace the target wholesale so stale output from a prior layout cannot
  // survive. Only dist/<target> is touched; sibling browser targets are not.
  fs.rmSync(resolvedTarget, { recursive: true, force: true });
  fs.mkdirSync(resolvedTarget, { recursive: true });

  const written = [];
  for (const rel of EXTENSION_FILES) {
    const src = path.join(root, ...rel.split('/'));
    const dst = path.join(resolvedTarget, ...rel.split('/'));
    if (rel === MANIFEST_NAME && target === 'firefox') {
      // Root manifest is still authoritative; the overlay only adds the
      // browser_specific_settings.gecko and .gecko_android sections. Chrome
      // output remains byte-identical to the source.
      const merged = mergeFirefoxOverlay(manifest, browserSpecificSettings);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, JSON.stringify(merged, null, 2) + '\n');
    } else {
      copyFile(src, dst);
    }
    written.push(rel);
  }

  return { written, removed: [], problems: [], target };
}

function report(result) {
  if (result.problems.length > 0) return;
  process.stdout.write(
    `build: staged ${result.written.length} file(s) into dist/${result.target}\n` +
      result.written.map((f) => `  ${f}`).join('\n') +
      '\n',
  );
}

if (require.main === module) {
  const root = parseRoot(process.argv.slice(2));
  if (root !== null) {
    const target = parseTarget(process.argv.slice(2));
    if (target !== null) {
      const result = build(root, target);
      report(result);
      if (result.problems.length > 0) process.exitCode = 1;
    }
  }
}

module.exports = {
  build,
  report,
  validate,
  /** Exported for in-process unit tests of the CLI argument parsers. */
  parseRoot,
  parseTarget,
  /** Exported for in-process unit tests of the overlay config reader. */
  readFirefoxOverlay,
  DEFAULT_ROOT,
  DEFAULT_TARGET,
  TARGETS,
  TARGET_NAME: DEFAULT_TARGET,
};