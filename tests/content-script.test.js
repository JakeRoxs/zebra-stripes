'use strict';

/**
 * Runtime-behavior tests for content.js.
 *
 * content.js is a classic Chrome content script loaded after shared/config.js.
 * At load time it registers a chrome.storage.sync.onChanged listener and
 * immediately performs an initial refresh. These tests require content.js in
 * process (so native V8 coverage records it), install isolated Node globals
 * for document/chrome/location/ZSConfig before each require, and assert on
 * observable state: the CSS custom properties written to the document root
 * and the diagnostic console.error output.
 *
 * No third-party dependencies and no DOM implementation: the globals are
 * hand-rolled fakes, which keeps the suite deterministic and dependency-free.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CONTENT_PATH = path.join(ROOT, 'content.js');
const CONFIG_PATH = path.join(ROOT, 'shared', 'config.js');

const STORAGE_KEY = 'zsConfigV1';
const DIAGNOSTIC_PREFIX = 'Zebra Stripes: failed to refresh from chrome.storage.sync';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Minimal documentElement stand-in: dataset + style.setProperty only. */
function makeRoot() {
  const props = new Map();
  return {
    dataset: {},
    style: {
      props,
      setProperty(name, value) {
        props.set(name, String(value));
      },
      get(name) {
        return props.get(name);
      },
    },
  };
}

/**
 * Install fake globals and capture console.error. Returns the env handle so
 * tests can inspect listeners, read calls, and toggle failure behavior.
 */
function makeEnv(storedConfig, opts = {}) {
  const root = makeRoot();
  const env = {
    root,
    listeners: [],
    getCalls: [],
    syncResult: storedConfig,
    throwOnGet: Boolean(opts.throwOnGet),
  };

  globalThis.document = { documentElement: root };
  globalThis.location = { hostname: opts.hostname ?? 'github.com' };
  globalThis.ZSConfig = require(CONFIG_PATH);

  globalThis.chrome = {
    storage: {
      sync: {
        get(keys, cb) {
          env.getCalls.push(keys);
          if (env.throwOnGet) {
            throw new Error('storage read failed');
          }
          cb({ [STORAGE_KEY]: env.syncResult });
        },
      },
      onChanged: {
        addListener(fn) {
          env.listeners.push(fn);
        },
      },
    },
  };

  return env;
}

/** Capture console.error into an array; restored by the after hook. */
const capturedErrors = [];
const originalConsoleError = console.error;
console.error = (...args) => {
  capturedErrors.push(args);
};
after(() => {
  console.error = originalConsoleError;
});

/**
 * Require content.js fresh with isolated globals installed. content.js runs
 * its top-level refresh on require, so flush microtasks before returning.
 */
async function loadContentScript(storedConfig, opts = {}) {
  const env = makeEnv(storedConfig, opts);
  delete require.cache[require.resolve(CONTENT_PATH)];
  require(CONTENT_PATH);
  await flush();
  return env;
}

/** Drain the microtask/setImmediate queues so async refresh settles. */
async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Fire the registered storage-change listener. */
function fireChange(env, changes, areaName = 'sync') {
  assert.equal(env.listeners.length, 1, 'exactly one listener must be registered');
  env.listeners[0](changes, areaName);
}

// ---------------------------------------------------------------------------
// Load-time behavior
// ---------------------------------------------------------------------------

test('registers exactly one storage listener and performs one initial read', async () => {
  const env = await loadContentScript(undefined);
  assert.equal(env.listeners.length, 1);
  assert.deepEqual(env.getCalls, [[STORAGE_KEY]]);
});

test('initial load applies the default preset', async () => {
  const env = await loadContentScript(undefined);
  const { props } = env.root.style;
  assert.equal(env.root.dataset.zsDisabled, undefined);
  assert.equal(props.get('--zs-even-mix'), '8%');
  assert.equal(props.get('--zs-hover-mix'), '16%');
  assert.equal(props.get('--zs-hover-even-mix'), '16%');
  assert.equal(props.get('--zs-even-alpha'), '0.08');
  assert.equal(props.get('--zs-hover-alpha'), '0.16');
  assert.equal(props.get('--zs-hover-even-alpha'), '0.16');
  assert.equal(props.get('--zs-outline-alpha-odd'), '0.28');
  assert.equal(props.get('--zs-outline-alpha-even'), '0.32');
  assert.equal(props.get('--zs-outline-mix-odd'), '22%');
  assert.equal(props.get('--zs-outline-mix-even'), '26%');
});

test('initial load clears the preset when globalEnabled is false', async () => {
  const env = await loadContentScript({ globalEnabled: false });
  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.get('--zs-even-mix'), '0%');
  assert.equal(env.root.style.props.get('--zs-even-alpha'), '0');
});

// ---------------------------------------------------------------------------
// Site override resolution
// ---------------------------------------------------------------------------

test('site override applies for an exact host match', async () => {
  const env = await loadContentScript({
    sites: { 'github.com': { enabled: true, evenMix: 25 } },
  });
  assert.equal(env.root.style.props.get('--zs-even-mix'), '25%');
  assert.equal(env.root.dataset.zsDisabled, undefined);
});

test('parent-domain override applies to a subdomain (host-candidate resolution)', async () => {
  const env = await loadContentScript(
    { sites: { 'github.com': { enabled: true, evenMix: 25 } } },
    { hostname: 'sub.github.com' },
  );
  assert.equal(env.root.style.props.get('--zs-even-mix'), '25%');
});

test('site override with enabled:false clears the preset despite global enabled', async () => {
  const env = await loadContentScript({
    sites: { 'github.com': { enabled: false } },
  });
  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.get('--zs-even-mix'), '0%');
});

test('site override with enabled:true applies over the default preset', async () => {
  const env = await loadContentScript({
    sites: { 'github.com': { enabled: true, evenMix: 30 } },
  });
  // evenMix 30 differs from the default 8; hoverMix clamps to evenMix+4=34,
  // hoverEvenMix to max(34, 30+8)=38.
  assert.equal(env.root.style.props.get('--zs-even-mix'), '30%');
  assert.equal(env.root.style.props.get('--zs-hover-mix'), '34%');
  assert.equal(env.root.style.props.get('--zs-hover-even-mix'), '38%');
});

// ---------------------------------------------------------------------------
// Storage-change sync
// ---------------------------------------------------------------------------

test('sync-area change to the config key triggers a refresh', async () => {
  const env = await loadContentScript(undefined);
  assert.equal(env.root.style.props.get('--zs-even-mix'), '8%');

  // content.js re-reads storage on change; the fake must reflect the new value.
  env.syncResult = { globalEnabled: false };
  fireChange(env, { [STORAGE_KEY]: { newValue: { globalEnabled: false } } }, 'sync');
  await flush();

  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.get('--zs-even-mix'), '0%');
  assert.equal(env.getCalls.length, 2, 'refresh must re-read storage');
});

test('changes in a non-sync area are ignored', async () => {
  const env = await loadContentScript(undefined);
  fireChange(env, { [STORAGE_KEY]: { newValue: { globalEnabled: false } } }, 'local');
  await flush();

  assert.equal(env.root.style.props.get('--zs-even-mix'), '8%');
  assert.equal(env.getCalls.length, 1, 'no re-read for non-sync areas');
});

test('changes to unrelated keys are ignored', async () => {
  const env = await loadContentScript(undefined);
  fireChange(env, { someOtherKey: { newValue: 1 } }, 'sync');
  await flush();

  assert.equal(env.root.style.props.get('--zs-even-mix'), '8%');
  assert.equal(env.getCalls.length, 1);
});

// ---------------------------------------------------------------------------
// Error handling
// ---------------------------------------------------------------------------

test('a rejected storage read logs a diagnostic and leaves the preset in place', async () => {
  capturedErrors.length = 0;
  const env = await loadContentScript(undefined);
  assert.equal(env.root.style.props.get('--zs-even-mix'), '8%');

  // Simulate the storage backend failing on the next refresh.
  env.throwOnGet = true;
  fireChange(env, { [STORAGE_KEY]: { newValue: { globalEnabled: false } } }, 'sync');
  await flush();

  assert.equal(capturedErrors.length, 1);
  assert.equal(capturedErrors[0][0], DIAGNOSTIC_PREFIX);
  assert.equal(capturedErrors[0][1].message, 'storage read failed');
  // Last successfully applied preset stays in place.
  assert.equal(env.root.style.props.get('--zs-even-mix'), '8%');
  assert.equal(env.root.dataset.zsDisabled, undefined);
});

test('a rejected initial read logs a diagnostic without applying a preset', async () => {
  capturedErrors.length = 0;
  const env = await loadContentScript(undefined, { throwOnGet: true });

  assert.equal(capturedErrors.length, 1);
  assert.equal(capturedErrors[0][0], DIAGNOSTIC_PREFIX);
  assert.equal(env.root.style.props.size, 0, 'no CSS properties written');
  assert.equal(env.root.dataset.zsDisabled, undefined);
});

// ---------------------------------------------------------------------------
// Unit coverage of the exported helpers (CommonJS hook only)
// ---------------------------------------------------------------------------

test('getHostCandidates returns suffix candidates', () => {
  // Self-contained setup: content.js re-executes its top-level code on a
  // fresh require, so install valid globals first.
  makeEnv(undefined);
  delete require.cache[require.resolve(CONTENT_PATH)];
  const { getHostCandidates } = require(CONTENT_PATH);
  assert.deepEqual(getHostCandidates(''), []);
  assert.deepEqual(getHostCandidates('github'), ['github']);
  assert.deepEqual(getHostCandidates('sub.github.com'), ['sub.github.com', 'github.com']);
  assert.deepEqual(getHostCandidates('a.b.c.d'), ['a.b.c.d', 'b.c.d', 'c.d']);
});