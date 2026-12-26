'use strict';

/**
 * Unit tests for the shared configuration normalization model in
 * shared/config.js.
 *
 * shared/config.js is the single implementation of config normalization used
 * by both content.js and popup.js. It is loaded as a classic browser script,
 * but it also exports itself via CommonJS when required directly (guarded by
 * `typeof module !== 'undefined'`), which lets these tests exercise the pure
 * normalization logic in-process without a browser or DOM.
 *
 * No third-party dependencies; only node:test and node:assert/strict.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const CONFIG_PATH = path.join(__dirname, '..', 'shared', 'config.js');

/** Load the module fresh so tests cannot observe cached mutation. */
function loadConfig() {
  delete require.cache[require.resolve(CONFIG_PATH)];
  return require(CONFIG_PATH);
}

const cfg = loadConfig();

// ---------------------------------------------------------------------------
// Module surface
// ---------------------------------------------------------------------------

test('exports the full ZSConfig namespace', () => {
  assert.equal(typeof cfg, 'object');
  for (const key of [
    'STORAGE_KEY',
    'DEFAULT_PRESET',
    'clamp',
    'normalizePreset',
    'normalizeSiteOverride',
    'normalizeConfig',
    'resolveSiteOverride',
  ]) {
    assert.ok(key in cfg, `ZSConfig must export ${key}`);
  }
  assert.equal(typeof cfg.clamp, 'function');
  assert.equal(typeof cfg.normalizePreset, 'function');
  assert.equal(typeof cfg.normalizeSiteOverride, 'function');
  assert.equal(typeof cfg.normalizeConfig, 'function');
  assert.equal(typeof cfg.resolveSiteOverride, 'function');
});

test('STORAGE_KEY is the stable chrome.storage.sync key', () => {
  assert.equal(cfg.STORAGE_KEY, 'zsConfigV1');
});

test('DEFAULT_PRESET matches the documented defaults', () => {
  assert.deepEqual(cfg.DEFAULT_PRESET, {
    evenMix: 8,
    hoverMix: 16,
    hoverOutline: true,
  });
});

// ---------------------------------------------------------------------------
// clamp
// ---------------------------------------------------------------------------

test('clamp returns the value unchanged inside the range', () => {
  assert.equal(cfg.clamp(5, 0, 10), 5);
  assert.equal(cfg.clamp(0, 0, 10), 0);
  assert.equal(cfg.clamp(10, 0, 10), 10);
});

test('clamp pins below-min and above-max values to the bounds', () => {
  assert.equal(cfg.clamp(-3, 0, 10), 0);
  assert.equal(cfg.clamp(42, 0, 10), 10);
});

test('clamp coerces non-numeric input via Number()', () => {
  assert.equal(cfg.clamp('7', 0, 10), 7);
  // Number('abc') is NaN; Math.min/max with NaN yields NaN.
  assert.ok(Number.isNaN(cfg.clamp('abc', 0, 10)));
});

// ---------------------------------------------------------------------------
// normalizePreset
// ---------------------------------------------------------------------------

test('normalizePreset(undefined) returns the defaults', () => {
  assert.deepEqual(cfg.normalizePreset(undefined), cfg.DEFAULT_PRESET);
});

test('normalizePreset({}) returns the defaults', () => {
  assert.deepEqual(cfg.normalizePreset({}), cfg.DEFAULT_PRESET);
});

test('normalizePreset coerces string numbers', () => {
  const out = cfg.normalizePreset({ evenMix: '12', hoverMix: '20' });
  assert.equal(out.evenMix, 12);
  assert.equal(out.hoverMix, 20);
});

test('normalizePreset falls back to defaults for null/undefined fields', () => {
  const out = cfg.normalizePreset({ evenMix: null, hoverMix: undefined });
  assert.equal(out.evenMix, cfg.DEFAULT_PRESET.evenMix);
  assert.equal(out.hoverMix, cfg.DEFAULT_PRESET.hoverMix);
});

test('normalizePreset clamps evenMix to [0, 30]', () => {
  assert.equal(cfg.normalizePreset({ evenMix: -5 }).evenMix, 0);
  assert.equal(cfg.normalizePreset({ evenMix: 99 }).evenMix, 30);
  assert.equal(cfg.normalizePreset({ evenMix: 30 }).evenMix, 30);
});

test('normalizePreset clamps hoverMix to [0, 40]', () => {
  // A negative hoverMix clamps to 0, but the hover invariant then raises it
  // back to evenMix + 4 (default evenMix 8 -> 12).
  assert.equal(cfg.normalizePreset({ hoverMix: -1 }).hoverMix, 12);
  assert.equal(cfg.normalizePreset({ hoverMix: 999 }).hoverMix, 40);
});

test('normalizePreset enforces the hover invariant hoverMix >= evenMix + 4', () => {
  // evenMix at the top of its range still leaves room: 30 + 4 = 34 <= 40.
  const out = cfg.normalizePreset({ evenMix: 30, hoverMix: 16 });
  assert.equal(out.evenMix, 30);
  assert.ok(out.hoverMix >= out.evenMix + 4);
  assert.equal(out.hoverMix, 34);

  // A hoverMix below evenMix + 4 is raised to satisfy the invariant.
  const raised = cfg.normalizePreset({ evenMix: 10, hoverMix: 2 });
  assert.equal(raised.hoverMix, 14);

  // The invariant holds for every evenMix in range, including the max.
  for (let evenMix = 0; evenMix <= 30; evenMix += 7) {
    const r = cfg.normalizePreset({ evenMix, hoverMix: 0 });
    assert.ok(r.hoverMix >= r.evenMix + 4, `hoverMix must exceed evenMix + 4 (evenMix=${evenMix})`);
  }
});

test('normalizePreset hoverOutline is true unless explicitly false', () => {
  assert.equal(cfg.normalizePreset({}).hoverOutline, true);
  assert.equal(cfg.normalizePreset({ hoverOutline: true }).hoverOutline, true);
  assert.equal(cfg.normalizePreset({ hoverOutline: 'yes' }).hoverOutline, true);
  assert.equal(cfg.normalizePreset({ hoverOutline: 0 }).hoverOutline, true);
  assert.equal(cfg.normalizePreset({ hoverOutline: false }).hoverOutline, false);
});

test('normalizePreset does not mutate the input object', () => {
  const input = { evenMix: '12', hoverMix: 5 };
  cfg.normalizePreset(input);
  assert.deepEqual(input, { evenMix: '12', hoverMix: 5 });
});

// ---------------------------------------------------------------------------
// normalizeSiteOverride
// ---------------------------------------------------------------------------

test('normalizeSiteOverride enables by default and normalizes the preset', () => {
  const out = cfg.normalizeSiteOverride({ evenMix: 20 });
  assert.equal(out.enabled, true);
  assert.equal(out.evenMix, 20);
  assert.ok(out.hoverMix >= out.evenMix + 4);
});

test('normalizeSiteOverride disables only on explicit false', () => {
  assert.equal(cfg.normalizeSiteOverride({ enabled: false }).enabled, false);
  assert.equal(cfg.normalizeSiteOverride({ enabled: 'false' }).enabled, true);
  assert.equal(cfg.normalizeSiteOverride({}).enabled, true);
});

test('normalizeSiteOverride(undefined) returns the defaults with enabled true', () => {
  assert.deepEqual(cfg.normalizeSiteOverride(undefined), {
    enabled: true,
    ...cfg.DEFAULT_PRESET,
  });
});

// ---------------------------------------------------------------------------
// normalizeConfig
// ---------------------------------------------------------------------------

test('normalizeConfig(undefined) returns the full default config', () => {
  assert.deepEqual(cfg.normalizeConfig(undefined), {
    globalEnabled: true,
    default: cfg.DEFAULT_PRESET,
    sites: {},
  });
});

test('normalizeConfig disables global only on explicit false', () => {
  assert.equal(cfg.normalizeConfig({ globalEnabled: false }).globalEnabled, false);
  assert.equal(cfg.normalizeConfig({ globalEnabled: 'false' }).globalEnabled, true);
  assert.equal(cfg.normalizeConfig({ globalEnabled: 0 }).globalEnabled, true);
});

test('normalizeConfig lowercases site host keys', () => {
  const out = cfg.normalizeConfig({ sites: { 'GitHub.COM': { evenMix: 10 } } });
  assert.ok('github.com' in out.sites);
  assert.ok(!('GitHub.COM' in out.sites));
  assert.equal(out.sites['github.com'].evenMix, 10);
});

test('normalizeConfig discards empty host keys and normalizes the rest', () => {
  // Object.entries stringifies numeric keys, so the only key the filter
  // (`host && typeof host === 'string'`) discards is the empty string.
  const out = cfg.normalizeConfig({
    sites: {
      '': { evenMix: 5 },
      '   ': { evenMix: 5 },
      42: { evenMix: 5 },
      'valid.example.com': { evenMix: 5 },
    },
  });
  assert.ok(!('' in out.sites), 'empty host key must be discarded');
  assert.ok('42' in out.sites, 'stringified numeric host key must be kept');
  assert.ok('valid.example.com' in out.sites);
});

test('normalizeConfig normalizes each site override independently', () => {
  const out = cfg.normalizeConfig({
    sites: {
      'a.example.com': { evenMix: 30, hoverMix: 16 },
      'b.example.com': { enabled: false, evenMix: 4 },
    },
  });
  assert.equal(out.sites['a.example.com'].evenMix, 30);
  assert.ok(out.sites['a.example.com'].hoverMix >= 34);
  assert.equal(out.sites['b.example.com'].enabled, false);
  assert.equal(out.sites['b.example.com'].evenMix, 4);
});

test('normalizeConfig ignores a non-object sites value', () => {
  const out = cfg.normalizeConfig({ sites: 'not-an-object' });
  assert.deepEqual(out.sites, {});
});

test('normalizeConfig does not mutate the input config', () => {
  const input = {
    globalEnabled: false,
    default: { evenMix: '99' },
    sites: { 'Example.COM': { evenMix: 50 } },
  };
  const snapshot = JSON.parse(JSON.stringify(input));
  cfg.normalizeConfig(input);
  assert.deepEqual(input, snapshot);
});

test('normalizeConfig output is fully serializable (no functions or cycles)', () => {
  const out = cfg.normalizeConfig({ sites: { 'x.example': {} } });
  const round = JSON.parse(JSON.stringify(out));
  assert.deepEqual(round, out);
});

// ---------------------------------------------------------------------------
// resolveSiteOverride (todo 012)
//
// The single source of truth for which domain's override applies to a host.
// Both the content script and the popup resolve through this, so they can
// never disagree about the effective preset.
// ---------------------------------------------------------------------------

test('resolveSiteOverride returns null when no candidate has an override', () => {
  const config = cfg.normalizeConfig({ sites: { 'other.com': { evenMix: 10 } } });
  assert.equal(cfg.resolveSiteOverride(config, 'github.com'), null);
  assert.equal(cfg.resolveSiteOverride(config, ''), null);
  assert.equal(cfg.resolveSiteOverride(undefined, 'github.com'), null);
});

test('resolveSiteOverride prefers the exact host over any parent suffix', () => {
  const config = cfg.normalizeConfig({
    sites: {
      'github.com': { evenMix: 10 },
      'sub.github.com': { evenMix: 25 },
    },
  });
  const out = cfg.resolveSiteOverride(config, 'sub.github.com');
  assert.equal(out.host, 'sub.github.com');
  assert.equal(out.exact, true);
  assert.equal(out.override.evenMix, 25);
});

test('resolveSiteOverride falls back to the nearest parent suffix', () => {
  const config = cfg.normalizeConfig({ sites: { 'github.com': { evenMix: 25 } } });
  const out = cfg.resolveSiteOverride(config, 'sub.github.com');
  assert.equal(out.host, 'github.com');
  assert.equal(out.exact, false);
  assert.equal(out.override.evenMix, 25);
});

test('resolveSiteOverride walks multiple suffix levels, nearest first', () => {
  const config = cfg.normalizeConfig({
    sites: { 'c.d': { evenMix: 1 }, 'b.c.d': { evenMix: 2 } },
  });
  const out = cfg.resolveSiteOverride(config, 'a.b.c.d');
  assert.equal(out.host, 'b.c.d');
  assert.equal(out.exact, false);
  assert.equal(out.override.evenMix, 2);
});

test('resolveSiteOverride applies a parent override with enabled:false', () => {
  const config = cfg.normalizeConfig({
    sites: { 'github.com': { enabled: false, evenMix: 25 } },
  });
  const out = cfg.resolveSiteOverride(config, 'sub.github.com');
  assert.equal(out.host, 'github.com');
  assert.equal(out.exact, false);
  assert.equal(out.override.enabled, false);
});

test('resolveSiteOverride folds host case like normalizeConfig does', () => {
  const config = cfg.normalizeConfig({ sites: { 'GITHUB.COM': { evenMix: 25 } } });
  const out = cfg.resolveSiteOverride(config, 'Sub.GitHub.COM');
  assert.equal(out.host, 'github.com');
  assert.equal(out.exact, false);
  assert.equal(out.override.evenMix, 25);
});

test('resolveSiteOverride returns a single-label host as an exact match', () => {
  const config = cfg.normalizeConfig({ sites: { localhost: { evenMix: 5 } } });
  const out = cfg.resolveSiteOverride(config, 'localhost');
  assert.equal(out.host, 'localhost');
  assert.equal(out.exact, true);
});

test('resolveSiteOverride does not mutate the config or the hostname', () => {
  const config = cfg.normalizeConfig({ sites: { 'github.com': { evenMix: 25 } } });
  const snapshot = JSON.parse(JSON.stringify(config));
  cfg.resolveSiteOverride(config, 'sub.github.com');
  assert.deepEqual(config, snapshot);
});

// ---------------------------------------------------------------------------
// Classic-script compatibility guard
// ---------------------------------------------------------------------------

test('the CommonJS export is guarded so classic scripts are unaffected', () => {
  // The export must only fire when `module` exists. In the browser realm
  // `typeof module` is 'undefined', so the guard short-circuits and the file
  // remains a pure classic script that only introduces the ZSConfig global.
  const fs = require('node:fs');
  const source = fs.readFileSync(CONFIG_PATH, 'utf8');
  assert.ok(
    source.includes("typeof module !== 'undefined'"),
    'shared/config.js must guard its CommonJS export with a typeof check',
  );
  assert.ok(
    source.includes('module.exports = ZSConfig'),
    'shared/config.js must assign ZSConfig to module.exports',
  );
});