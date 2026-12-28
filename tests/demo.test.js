'use strict';

/**
 * Tests for the standalone interactive demo (todo 017).
 *
 * Two groups:
 *
 *   1. Pure logic in demo/lib/*.js, exercised in-process with hand-rolled
 *      fakes. No DOM, no browser, no new dependencies.
 *   2. Source contracts: the demo must reference the *real* extension files
 *      rather than a mirror, must namespace its localStorage keys, and must
 *      render the preview in an `about:srcdoc` iframe so an installed
 *      extension cannot double-apply.
 *
 * Only node:test and node:assert/strict.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DEMO = path.join(ROOT, 'demo');
const LIB = path.join(DEMO, 'lib');

/** Load a classic-script module fresh so tests cannot observe cached mutation. */
function load(rel) {
  const full = path.join(ROOT, ...rel.split('/'));
  delete require.cache[require.resolve(full)];
  return require(full);
}

const cfg = load('shared/config.js');
const storage = load('demo/lib/demo-storage.js');
const template = load('demo/lib/preview-template.js');

const read = (rel) => fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8');

// ---------------------------------------------------------------------------
// Simulated storage adapter
// ---------------------------------------------------------------------------

test('demo storage namespaces every key under the demo prefix', () => {
  assert.equal(storage.PREFIX, 'zs-demo:');
  assert.equal(storage.storageKey('settings'), 'zs-demo:settings');
  // Must not collide with the extension's real storage key.
  assert.notEqual(storage.storageKey('settings'), cfg.STORAGE_KEY);
  assert.equal(cfg.STORAGE_KEY, 'zsConfigV1');
});

test('normalizeSettings falls back to documented defaults', () => {
  const settings = storage.normalizeSettings({}, cfg);
  assert.deepEqual(settings, {
    enabled: true,
    evenMix: cfg.DEFAULT_PRESET.evenMix,
    hoverMix: cfg.DEFAULT_PRESET.hoverMix,
    hoverOutline: cfg.DEFAULT_PRESET.hoverOutline,
    theme: 'system',
  });
});

test('normalizeSettings clamps and rounds like the popup range inputs', () => {
  const settings = storage.normalizeSettings(
    { evenMix: '99', hoverMix: -5, enabled: 'yes', theme: 'neon' },
    cfg,
  );
  assert.equal(settings.evenMix, 30);
  assert.equal(settings.hoverMix, 0);
  // Non-boolean `enabled` falls back rather than coercing truthiness.
  assert.equal(settings.enabled, true);
  assert.equal(settings.theme, 'system');
});

test('normalizeSettings drops unknown fields', () => {
  const settings = storage.normalizeSettings({ evenMix: 12, bogus: 'x' }, cfg);
  assert.equal('bogus' in settings, false);
});

test('settingsToExtensionConfig projects onto the extension config model', () => {
  const config = storage.settingsToExtensionConfig(
    { enabled: true, evenMix: 10, hoverMix: 14, hoverOutline: false, theme: 'dark' },
    cfg,
  );
  assert.equal(config.globalEnabled, true);
  assert.deepEqual(config.default, { evenMix: 10, hoverMix: 14, hoverOutline: false });
  assert.deepEqual(config.sites, {});
  // `theme` is demo-local and must not leak into what the runtime sees.
  assert.equal('theme' in config, false);
});

test('extensionConfigToSettings is the inverse projection', () => {
  const projected = storage.settingsToExtensionConfig(
    { enabled: false, evenMix: 20, hoverMix: 24, hoverOutline: true },
    cfg,
  );
  const back = storage.extensionConfigToSettings(projected, cfg);
  assert.equal(back.enabled, false);
  assert.equal(back.evenMix, 20);
  assert.equal(back.hoverMix, 24);
  assert.equal(back.hoverOutline, true);
});

test('resolveTheme honors explicit choices and the OS preference', () => {
  assert.equal(storage.resolveTheme('light', true), 'light');
  assert.equal(storage.resolveTheme('dark', false), 'dark');
  assert.equal(storage.resolveTheme('system', true), 'dark');
  assert.equal(storage.resolveTheme('system', false), 'light');
  // Unknown values degrade to the light path rather than throwing.
  assert.equal(storage.resolveTheme(undefined, false), 'light');
});

test('message protocol round-trips and rejects foreign frames', () => {
  const frame = storage.encodeMessage(storage.MESSAGE_TYPES.CONFIG, { a: 1 });
  assert.equal(frame.source, 'zs-demo');
  assert.equal(frame.type, 'demo:config');
  assert.deepEqual(storage.decodeMessage(frame), { type: 'demo:config', payload: { a: 1 } });

  // Foreign sender, unknown type, and non-object payload are all rejected.
  assert.equal(storage.decodeMessage({ source: 'other', type: 'demo:config', payload: {} }), null);
  assert.equal(storage.decodeMessage({ source: 'zs-demo', type: 'nope', payload: {} }), null);
  assert.equal(storage.decodeMessage({ source: 'zs-demo', type: 'demo:config', payload: 'x' }), null);
  assert.equal(storage.decodeMessage(null), null);
});

test('simulated storage get resolves asynchronously and only for known keys', async () => {
  const store = storage.createSimulatedStorage({ config: cfg });
  const seen = [];
  store.sync.get([cfg.STORAGE_KEY, 'unknown'], (result) => seen.push(result));
  assert.equal(seen.length, 0, 'get must not resolve synchronously');
  await Promise.resolve();
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]), [cfg.STORAGE_KEY]);
});

test('simulated storage set normalizes, notifies, and mirrors to the parent', () => {
  const posted = [];
  const store = storage.createSimulatedStorage({
    config: cfg,
    post: (frame) => posted.push(frame),
  });
  const changes = [];
  store.onChanged.addListener((c) => changes.push(c));

  store.sync.set({ [cfg.STORAGE_KEY]: { globalEnabled: true, default: { evenMix: 999 } } });

  assert.equal(store.getConfig().default.evenMix, 30, 'set must clamp through normalizeConfig');
  assert.equal(changes.length, 1);
  assert.equal(changes[0][cfg.STORAGE_KEY].newValue.default.evenMix, 30);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'demo:config');
  assert.equal(posted[0].payload.evenMix, 30);
});

test('simulated storage onChanged supports add/remove/has and snapshots listeners', () => {
  const store = storage.createSimulatedStorage({ config: cfg });
  const listener = () => {};
  store.onChanged.addListener(listener);
  assert.equal(store.onChanged.getListenerCount(), 1);
  assert.equal(store.onChanged.hasListener(listener), true);
  store.onChanged.removeListener(listener);
  assert.equal(store.onChanged.getListenerCount(), 0);
  assert.equal(store.onChanged.hasListener(listener), false);
  // Non-callable registrations are ignored rather than corrupting the list.
  store.onChanged.addListener('nope');
  assert.equal(store.onChanged.getListenerCount(), 0);
});

test('applyRemoteConfig returns the normalized config in effect', () => {
  const store = storage.createSimulatedStorage({ config: cfg });
  const applied = store.applyRemoteConfig({ globalEnabled: false, default: { evenMix: 5 } });
  assert.equal(applied.globalEnabled, false);
  assert.equal(applied.default.evenMix, 5);
  assert.equal(store.getConfig().default.evenMix, 5);
});

test('createSimulatedStorage fails loudly without ZSConfig', () => {
  assert.throws(() => storage.createSimulatedStorage({}), /ZSConfig/);
});

// ---------------------------------------------------------------------------
// Preview template
// ---------------------------------------------------------------------------

test('preview template references the real extension files, not a mirror', () => {
  const html = template.renderPreviewDocument({
    config: storage.settingsToExtensionConfig({}, cfg),
    theme: 'light',
  });
  for (const asset of Object.values(template.ASSETS)) {
    assert.ok(html.includes(asset), `preview must reference ${asset}`);
  }
  // The real runtime files must resolve inside the repository.
  for (const rel of ['shared/config.js', 'content.js', 'content.css']) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} must exist at the repo root`);
  }
});

test('preview template embeds the config and resolved theme', () => {
  const config = storage.settingsToExtensionConfig(
    { enabled: true, evenMix: 11, hoverMix: 15, hoverOutline: true },
    cfg,
  );
  const html = template.renderPreviewDocument({ config, theme: 'dark' });
  assert.match(html, /data-zs-theme="dark"/);
  assert.ok(html.includes(JSON.stringify(config)));
  // The realm reads the config from a JSON script element, not a global.
  assert.match(html, /<script id="zs-demo-config" type="application\/json">/);
});

test('preview template renders the example tables the demo promises', () => {
  const html = template.renderPreviewDocument({
    config: storage.settingsToExtensionConfig({}, cfg),
    theme: 'light',
  });
  // Filtering, semantic colors, and native striping must all be present.
  assert.match(html, /id="zs-filter-rows"/);
  assert.match(html, /zs-status-warning|zs-status-open/);
  assert.match(html, /class="zs-native"/);
  assert.ok(html.includes('main'), 'tables must sit inside a main landmark');
});

test('escapeHtml neutralizes markup in generated content', () => {
  assert.equal(template.escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
});

test('renderPreviewDocument requires a config', () => {
  assert.throws(() => template.renderPreviewDocument({ theme: 'light' }), /config is required/);
});

// ---------------------------------------------------------------------------
// Source contracts
// ---------------------------------------------------------------------------

test('demo ships the files it declares', () => {
  for (const rel of [
    'demo/index.html',
    'demo/demo.css',
    'demo/demo.js',
    'demo/preview.js',
    'demo/lib/demo-storage.js',
    'demo/lib/preview-template.js',
    'demo/README.md',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} must exist`);
  }
});

test('outer page loads the shared config before the demo libraries', () => {
  const html = read('demo/index.html');
  const order = ['../shared/config.js', 'lib/demo-storage.js', 'lib/preview-template.js', 'demo.js']
    .map((src) => html.indexOf(src));
  for (const index of order) assert.notEqual(index, -1, 'script must be referenced');
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'scripts must load in dependency order');
});

test('outer page does not load the extension stylesheet', () => {
  // The extension's CSS must only apply inside the preview realm, never to
  // the demo chrome. demo.css carries the outer page's own palette.
  const html = read('demo/index.html');
  assert.match(html, /<link rel="stylesheet" href="demo\.css">/);
  assert.equal(html.includes('../content.css'), false);
});

test('demo chrome uses its own variable namespace', () => {
  const css = read('demo/demo.css');
  assert.match(css, /--demo-/);
  // The extension's variables are loaded from the root stylesheet, not
  // redefined by the demo chrome.
  assert.equal(/--zs-even-mix\s*:/.test(css), false);
});

test('demo persists only under its own localStorage namespace', () => {
  const js = read('demo/demo.js');
  assert.match(js, /api\.storageKey\('settings'\)/);
  assert.match(js, /localStorage\.setItem\(STORAGE_KEY/);
  // No direct write to the extension's storage key.
  assert.equal(js.includes('zsConfigV1'), false);
});

test('preview realm is about:srcdoc and not double-applied', () => {
  const js = read('demo/demo.js');
  assert.match(js, /els\.frame\.srcdoc = template\.renderPreviewDocument/);
  // No navigational src URL that an installed extension could match.
  assert.equal(/src\s*=\s*["']https?:\/\//.test(read('demo/index.html')), false);
  const manifest = JSON.parse(read('manifest.json'));
  const patterns = manifest.content_scripts.flatMap((s) => s.matches ?? []);
  for (const pattern of patterns) {
    assert.ok(!pattern.startsWith('about:'), `pattern ${pattern} must not match about: URLs`);
  }
  assert.equal(manifest.content_scripts[0].match_about_blank, undefined);
});

test('preview realm bootstraps the simulated storage before content.js', () => {
  const js = read('demo/preview.js');
  assert.match(js, /globalThis\.chrome = \{/);
  assert.match(js, /sync: storage\.sync/);
  assert.match(js, /onChanged: storage\.onChanged/);
  // The realm must not reach for a real extension identity.
  assert.equal(js.includes('chrome.runtime.id'), false);
});

test('preview realm defers DOM wiring until the body is parsed', () => {
  // The realm's script tags live in <head>, so getElementById returns null
  // until DOMContentLoaded. Wiring must be deferred, not run eagerly.
  const js = read('demo/preview.js');
  assert.match(js, /document\.readyState === 'loading'/);
  assert.match(js, /DOMContentLoaded/);
});

test('outer page reads live controls, not the persisted blob', () => {
  // A drag must reach the realm immediately; reading localStorage instead
  // would lag one write behind the user's input.
  const js = read('demo/demo.js');
  assert.match(js, /function pushConfig\(\) \{[\s\S]*?collectFromControls\(\)/);
});

test('demo adds no new dependencies', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});

test('demo is not staged into the extension artifact', () => {
  const { EXTENSION_FILES } = load('scripts/lib/extension-files.js');
  for (const file of EXTENSION_FILES) {
    assert.ok(!file.startsWith('demo/'), `${file} must not be a demo file`);
  }
});

test('demo files do not redeclare shared config globals', () => {
  // Classic-script semantics: a duplicate top-level const across scripts is
  // a SyntaxError. The demo modules introduce exactly one new global each.
  for (const rel of ['demo/lib/demo-storage.js', 'demo/lib/preview-template.js']) {
    const js = read(rel);
    const declared = [...js.matchAll(/^const (ZS\w+) =/gm)].map((m) => m[1]);
    assert.equal(declared.length, 1, `${rel} must declare exactly one global`);
    assert.notEqual(declared[0], 'ZSConfig');
  }
});