'use strict';

/**
 * Deterministic proof that the table-rendering fixture is a development tool
 * and never ships in a store package.
 *
 * The exclusion mechanism is the fixed allowlist in scripts/lib/extension-files.js:
 * the build copies only listed entries, and the packager zips only the staged
 * payload plus LICENSE. This test pins that contract so a future change that
 * broadens the allowlist to include development assets fails loudly here rather
 * than silently growing every release artifact.
 *
 * No npm dependencies. The ZIP reader is independent of scripts/lib/zip.js so a
 * packaging bug cannot hide behind a shared reader.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TARGETS = ['chrome', 'firefox'];
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const VERSION = MANIFEST.version;

const FIXTURE_REL = 'tests/fixtures/table-rendering/index.html';
const FIXTURE_DIR = 'tests/fixtures';
const DOC_REL = 'docs/table-rendering-fixture.md';

/** Exact archive contents: the staged allowlist plus LICENSE at the root. */
const EXPECTED_ENTRIES = [
  'LICENSE', 'manifest.json', 'popup.css', 'popup.html', 'popup.js', 'shared/config.js',
  'content.css', 'content.js', 'icons/zebra-stripes16.png', 'icons/zebra-stripes32.png',
  'icons/zebra-stripes48.png', 'icons/zebra-stripes128.png',
].sort();

const { build } = require('../scripts/build.js');
const { EXTENSION_FILES } = require('../scripts/lib/extension-files.js');

function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Copy the repository into a temp root and additionally seed the fixture tree,
 * so the packager is exercised against a checkout that really contains it.
 */
function makeRepoCopyWithFixture() {
  const root = mkTmp('zebra-fixture-pack-');
  const rels = [...EXPECTED_ENTRIES, 'package.json', 'config/firefox.json', FIXTURE_REL];
  for (const rel of rels) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(path.join(ROOT, ...rel.split('/')), abs);
  }
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  return root;
}

function runPackager(root) {
  const proc = spawnSync(process.execPath,
    [path.join(root, 'scripts', 'package-release.js')],
    { encoding: 'utf8', cwd: root, timeout: 300_000 });
  return { status: proc.status, stderr: proc.stderr ?? '' };
}

/** Minimal independent ZIP central-directory reader: entry names only. */
function listZipEntries(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const eocd = buf.length - 22;
  assert.ok(eocd >= 0 && buf.readUInt32LE(eocd) === 0x06054b50, `${zipPath}: not a zip archive`);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, `${zipPath}: bad central directory signature`);
    const nl = buf.readUInt16LE(p + 28);
    names.push(buf.toString('utf8', p + 46, p + 46 + nl));
    p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return names.sort();
}

test('the table-rendering fixture exists at its documented path', () => {
  const abs = path.join(ROOT, ...FIXTURE_REL.split('/'));
  assert.ok(fs.existsSync(abs), `${FIXTURE_REL} must exist`);
  assert.ok(fs.statSync(abs).isFile(), `${FIXTURE_REL} must be a regular file`);
  const html = fs.readFileSync(abs, 'utf8');
  assert.match(html, /content\.css/, 'fixture must link the real content.css');
  assert.match(html, /data-zs-theme/, 'fixture must support both light and dark themes');
  assert.match(html, /row-status-warning/, 'fixture must include a row-level semantic cue');
  for (const label of [
    'Ordinary table', 'Filtered table', 'Nested tables', 'Table with existing site striping',
    'Sticky header', 'Status-colored rows', 'Selected row', 'Interactive ARIA grid',
    'Custom surface tables', 'Parent panel surfaces', 'Uniform table (control)',
    'Table inside a role="main" landmark', 'Interactive ARIA grid inside role="main"',
    'Layout table outside the landmarks', 'Keyboard focus row highlighting',
  ]) {
    assert.ok(html.includes(label), `fixture must include the "${label}" example`);
  }
});

test('the fixture mirrors the todo 006 adaptive surface sampler', () => {
  const abs = path.join(ROOT, ...FIXTURE_REL.split('/'));
  const html = fs.readFileSync(abs, 'utf8');
  // The inline sampler must use the same scoped selector and polarity rules
  // as content.js; drift here means the fixture no longer demonstrates the
  // real runtime behavior.
  assert.match(html, /main table:not\(\[role="grid"\]\)/,
    'fixture sampler must use the same scoped surface selector as content.js');
  assert.match(html, /lum < 0\.5/,
    'fixture sampler must keep the WCAG luminance polarity threshold');
  assert.match(html, /--zs-tint/,
    'fixture sampler must write the adaptive tint variable');
  // Ancestor walk: custom panels put the opaque background on a parent
  // container while table rows stay transparent; the sampler must find the
  // nearest opaque ancestor surface rather than giving up on the row. The
  // threshold mirrors the runtime OPAQUE_ALPHA constant.
  assert.match(html, /node\.parentElement/,
    'fixture sampler must walk ancestors to the effective surface');
  assert.match(html, /OPAQUE_ALPHA = 0\.95/,
    'fixture sampler must mirror the runtime opacity threshold constant');
  assert.match(html, /bg\.a >= OPAQUE_ALPHA/,
    'fixture sampler must apply the runtime threshold during the ancestor walk');
  // Custom opaque surfaces must be represented in both polarities, both as
  // row-level backgrounds (example 9) and parent panels with transparent
  // rows (example 10).
  assert.match(html, /custom-surface-dark/,
    'fixture must include a dark custom surface table');
  assert.match(html, /custom-surface-light/,
    'fixture must include a light custom surface table');
  assert.match(html, /panel-dark/,
    'fixture must include a dark parent panel with transparent rows');
  assert.match(html, /panel-light/,
    'fixture must include a light parent panel with transparent rows');
  // Panels carry fixed foreground colors so their text stays readable
  // regardless of the page theme.
  assert.match(html, /\.panel-dark\s*\{[^}]*color: #e6edf3/,
    'dark panel must keep a fixed light foreground for readability');
  assert.match(html, /\.panel-dark thead th\s*\{[^}]*background: #1c2333;[^}]*color: #e6edf3/,
    'dark-panel table headers must use a dark surface and light text');
  assert.match(html, /\.panel-dark caption\s*\{[^}]*color: #c9d1d9/,
    'dark-panel caption must use a readable light foreground');
  assert.match(html, /\.panel-light\s*\{[^}]*color: #1f2328/,
    'light panel must keep a fixed dark foreground for readability');
  // Nested-table ownership guard and scoped column headers (SonarLint S5256).
  assert.match(html, /row\.closest\('table'\) !== table/,
    'fixture sampler must skip nested-table rows');
  assert.equal((html.match(/<th scope="col">Dependency<\/th>/g) || []).length, 2,
    'both nested inner tables must have scoped column headers');
});

test('the fixture mirrors the todo 007 visible-row parity engine', () => {
  const abs = path.join(ROOT, ...FIXTURE_REL.split('/'));
  const html = fs.readFileSync(abs, 'utf8');
  // The fixture must pin the same parity marker and logic the runtime uses;
  // drift here means the fixture no longer demonstrates the real behavior.
  assert.ok(html.includes('data-zs-parity'),
    'fixture must mirror the visible-row parity marker');
  assert.ok(html.includes('visible-row parity'),
    'fixture must name the visible-row parity engine');
  assert.ok(html.includes("display === 'none'"),
    'fixture parity must skip rows whose computed display is none');
  assert.ok(html.includes('visibleIndex'),
    'fixture must track visible position for parity assignment');
  assert.ok(html.includes(':scope > tbody'),
    'fixture must reset parity independently per tbody');
  // Row-level observation scope: the runtime observes class/style/hidden
  // mutations on owned <tr> elements only, so docs and fixture must not
  // imply ancestor-level filtering is supported.
  const doc = fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');
  assert.ok(doc.includes('owned `<tr>` elements only'),
    'doc must state the row-level observation scope');
  assert.ok(html.includes('mutates a single row'),
    'fixture note must state the row-level scope');
});

test('the fixture mirrors the todo 008 native zebra detector', () => {
  const abs = path.join(ROOT, ...FIXTURE_REL.split('/'));
  const html = fs.readFileSync(abs, 'utf8');
  // The detector contract is fixed by the todo; drift in any constant means the
  // fixture no longer demonstrates what the runtime actually decides.
  assert.ok(html.includes('data-zs-native-stripes'),
    'fixture must mirror the native stripe marker attribute');
  assert.match(html, /MAX_SAMPLED_ROWS = 8/,
    'fixture must cap native stripe sampling at 8 rows');
  assert.match(html, /MIN_SAMPLES = 4/,
    'fixture must require at least 4 samples');
  assert.match(html, /MIN_PER_PARITY = 2/,
    'fixture must require at least 2 samples per parity group');
  assert.match(html, /MIN_COLOR_DELTA = 16/,
    'fixture must require a max RGB channel delta of at least 16');
  assert.match(html, /MAX_OUTLIERS = 1/,
    'fixture must tolerate at most 1 outlier row');
  assert.match(html, /outliers <= MAX_OUTLIERS/,
    'fixture must apply the outlier tolerance');
  assert.match(html, /maxChannelDelta\(oddModal, evenModal\) < MIN_COLOR_DELTA/,
    'fixture must compare the modal odd and even colors');
  // The marker is per tbody, not per table.
  assert.match(html, /setMarker\(tbody,/,
    'fixture must set the marker on the tbody element');
  // Uniform tables must stay unmarked: example 11 is the control that proves
  // detection does not over-trigger.
  assert.match(html, /uniform-rows/,
    'fixture must include a uniform-background control table');
  assert.ok(html.includes('Uniform table (control)'),
    'fixture must name the uniform table control example');
  // Docs must state the exact thresholds and the known limitations.
  const doc = fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');
  assert.ok(doc.includes('at most 8 visible owned rows'),
    'doc must state the 8-row sample cap');
  assert.ok(doc.includes('at least 4 samples'),
    'doc must state the minimum sample count');
  assert.ok(doc.includes('at least 2 per parity group'),
    'doc must state the per-parity minimum');
  assert.ok(doc.includes('at least 16 in any RGB channel'),
    'doc must state the color delta threshold');
  assert.ok(doc.includes('at most 1 row'),
    'doc must state the outlier tolerance');
  assert.ok(doc.includes('no per-cell polling'),
    'doc must state that detection is not per-cell polling');
  assert.match(doc, /gradient/i,
    'doc must disclose that gradient striping is not detected');
  assert.match(doc, /heuristic/i,
    'doc must disclose that the color pattern is heuristic');
});

test('the fixture documentation names the todo 013 keyboard focus contract', () => {
  const doc = fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');
  assert.match(doc, /keyboard focus row highlighting/i,
    'doc must name the todo 013 keyboard focus contract');
  assert.ok(doc.includes('todo 013'),
    'doc must reference the todo number');
});

test('the fixture documentation records the todo 014 forced-colors mode-switch check', () => {
  const doc = fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');
  assert.match(doc, /Forced-colors verification \(todo 014\)/i);
  assert.match(doc, /from `none` to `active`, then back to `none`/);
  assert.match(doc, /focused links keep their native indicator/);
  assert.match(doc, /theme colors,\s+semantic backgrounds,\s+and extension tint\/outline return/);
});

test('the fixture mirrors the todo 009 accessible main landmark selector', () => {
  const abs = path.join(ROOT, ...FIXTURE_REL.split('/'));
  const html = fs.readFileSync(abs, 'utf8');
  // The runtime selector contract is: descendant tables under either the native
  // <main> or a [role="main"] landmark, with table[role="grid"] excluded under
  // both. The fixture mirrors the same combined selector in every engine.
  const COMBINED = 'main table:not([role="grid"]), [role="main"] table:not([role="grid"])';
  for (const name of ['SURFACE_SELECTOR', 'NATIVE_SELECTOR', 'PARITY_SELECTOR']) {
    assert.ok(html.includes(`${name} = '${COMBINED}'`),
      `fixture ${name} must cover both landmark forms and exclude role="grid"`);
  }
  // Positive case: a plain table inside a separate [role="main"] landmark, not
  // nested inside the native <main>, so the landmark path is unambiguous.
  assert.match(html, /<div class="landmark-wrap" role="main"/,
    'fixture must include a separate role="main" landmark');
  assert.match(html, /Table inside a role="main" landmark/,
    'fixture must name the role="main" positive example');
  // Negative case 1: an interactive grid inside the landmark stays excluded.
  assert.match(html, /Interactive ARIA grid inside role="main"/,
    'fixture must name the grid-inside-role="main" exclusion example');
  // Negative case 2: a layout table outside both landmarks stays unstyled.
  assert.match(html, /Layout table outside the landmarks/,
    'fixture must name the outside-landmarks scope-leak control');
  // The role="main" landmark must not be nested inside the native <main>;
  // nesting would obscure the positive/negative behavior.
  const mainBlock = html.slice(html.indexOf('<main>'), html.indexOf('</main>'));
  assert.ok(!mainBlock.includes('role="main"'),
    'the fixture role="main" landmark must not be nested inside native <main>');
  // Docs must explain the landmark scope and the three fixture outcomes.
  const doc = fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');
  assert.match(doc, /accessible main landmarks/i,
    'doc must have a section explaining the landmark scope');
  assert.ok(doc.includes('[role="main"]'),
    'doc must name the accessible landmark form');
  assert.ok(doc.includes('outside both landmark forms are never touched'),
    'doc must state that tables outside both landmarks are never touched');
  assert.ok(doc.includes(COMBINED),
    'doc must show the combined selector the fixture mirrors');
});

test('the fixture mirrors the todo 013 keyboard focus row highlighting', () => {
  const abs = path.join(ROOT, ...FIXTURE_REL.split('/'));
  const html = fs.readFileSync(abs, 'utf8');
  // The focus example must name the behavior and contain focusable controls
  // inside rows: at least one link and one button per row.
  assert.match(html, /Keyboard focus row highlighting/,
    'fixture must name the keyboard focus example');
  assert.match(html, /<a href="#focus-outside">View details<\/a>/,
    'focus example must contain focusable links inside rows');
  assert.match(html, /<button type="button">Sync now<\/button>/,
    'focus example must contain focusable buttons inside rows');
  const focusExampleStart = html.indexOf('<!-- 15. Keyboard focus row highlighting');
  const focusExampleEnd = html.indexOf('<!-- Focusable target outside the table', focusExampleStart);
  const focusExample = html.slice(focusExampleStart, focusExampleEnd);
  assert.match(focusExample, /<tr class="row-status-warning">/,
    'focus example must exercise a semantic row background under the focus tint');
  // The focus example must include a focusable target outside the table so the
  // leave check is possible.
  assert.match(html, /id="focus-outside"/,
    'fixture must include a focusable target outside the table');
  // Docs must explain the focus movement, leave, and overlap checks.
  const doc = fs.readFileSync(path.join(ROOT, DOC_REL), 'utf8');
  assert.match(doc, /Keyboard focus row highlighting/i,
    'doc must have a section explaining the keyboard focus behavior');
  assert.ok(doc.includes(':focus-within'),
    'doc must name the focus-within trigger');
  assert.ok(doc.includes('transfers'),
    'doc must explain that the highlight follows focus between rows');
  assert.ok(doc.includes('disappears'),
    'doc must explain that the highlight disappears when focus leaves the table');
  assert.ok(doc.includes('both rows are highlighted'),
    'doc must explain the overlap with pointer hover');
  assert.ok(doc.includes('native focus rings') || doc.includes('Native focus rings'),
    'doc must explain that child focus rings stay visible');
  assert.ok(doc.includes('Semantic backgrounds') || doc.includes('semantic backgrounds'),
    'doc must explain that semantic backgrounds are preserved');
});

test('the fixture documentation exists and names the fixture path', () => {
  const abs = path.join(ROOT, DOC_REL);
  assert.ok(fs.existsSync(abs), `${DOC_REL} must exist`);
  const doc = fs.readFileSync(abs, 'utf8');
  assert.ok(doc.includes(FIXTURE_REL), 'doc must state the fixture path');
  assert.match(doc, /not.*part of the extension|never staged|never ships/i,
    'doc must state the fixture is excluded from packages');
});

test('no allowlist entry lives under tests/ or docs/', () => {
  for (const rel of EXTENSION_FILES) {
    assert.ok(
      !rel.startsWith('tests/') && !rel.startsWith('docs/'),
      `allowlist must not stage development assets, got ${rel}`,
    );
  }
  assert.ok(
    !EXTENSION_FILES.includes(FIXTURE_REL),
    'the fixture must not be in the build allowlist',
  );
});

test('both target builds stage exactly the allowlist with no fixture', () => {
  const root = makeRepoCopyWithFixture();
  try {
    // Build in an isolated temp checkout: Node's test runner executes test files
    // concurrently, and writing the real dist/ here races with build.test.js.
    for (const target of TARGETS) {
      const result = build(root, target);
      assert.deepEqual(result.problems, [], `${target}: no validation problems`);
      const staged = listFiles(path.join(root, 'dist', target));
      assert.deepEqual(staged, EXTENSION_FILES.slice().sort(), `${target}: staged set`);
      for (const rel of staged) {
        assert.ok(!rel.startsWith('tests/'), `${target}: ${rel} must not be staged`);
        assert.ok(!rel.startsWith('docs/'), `${target}: ${rel} must not be staged`);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('release packages built from a checkout containing the fixture exclude it', () => {
  const root = makeRepoCopyWithFixture();
  try {
    // The fixture really is present in the checkout the packager runs against.
    assert.ok(fs.existsSync(path.join(root, ...FIXTURE_REL.split('/'))),
      'temp copy must contain the fixture');

    const proc = runPackager(root);
    assert.equal(proc.status, 0, `packaging failed (exit ${proc.status}): ${proc.stderr}`);

    const release = path.join(root, 'dist', 'release');
    for (const target of TARGETS) {
      const zip = path.join(release, `zebra-stripes-${target}-${VERSION}.zip`);
      assert.ok(fs.existsSync(zip), `${target} archive must exist`);
      const entries = listZipEntries(zip);
      assert.deepEqual(entries, EXPECTED_ENTRIES,
        `${target} archive must contain exactly the allowlist plus LICENSE`);
      for (const entry of entries) {
        assert.ok(!entry.startsWith('tests/'), `${target}: ${entry} must not be packaged`);
        assert.ok(!entry.startsWith('docs/'), `${target}: ${entry} must not be packaged`);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('neither manifest.json nor popup.html references the fixture', () => {
  const manifest = fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8');
  assert.ok(!manifest.includes('table-rendering'), 'manifest must not reference the fixture');
  const popup = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  assert.ok(!popup.includes('table-rendering'), 'popup.html must not reference the fixture');
  assert.ok(!popup.includes(FIXTURE_DIR), 'popup.html must not reference the fixture directory');
});

test('the fixture is tracked repository source, not a packaged asset', () => {
  // The fixture must be committed as development source, not excluded by a
  // gitignore rule that would hide it from reviewers.
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(!gitignore.includes('tests/fixtures'),
    'the fixture must not be gitignored out of the repository');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true, 'the repository must stay private (no npm publish of fixtures)');
});
