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

// Mirror of the shared todo 009 selector contract in content.js. The scoped
// selector covers tables under either landmark kind and excludes interactive
// role="grid" tables; the landmark selector is used for landmark discovery.
// If content.js drifts, the query-assertion tests below fail here.
const SURFACE_SELECTOR = 'main table:not([role="grid"]), [role="main"] table:not([role="grid"])';
const LANDMARK_SELECTOR = 'main, [role="main"]';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Minimal documentElement stand-in: dataset + style.setProperty only. */
function makeRoot() {
  const props = new Map();
  return {
    nodeType: 1,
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
 * Fake table for the todo 006 surface sampler. Each table has a per-table
 * style props map and rows whose computed background colors come from the
 * table's spec. `bgColor` null models a transparent row (unknown surface).
 */
/**
 * Fake table for the todo 006 surface sampler and todo 007 parity engine.
 *
 * - `ownRows` are rows the table owns (`:scope > tbody > tr`).
 * - `nestedRows` are rows owned by a nested table that a descendant query
 *   (`tbody tr`) would still return — the ownership guard must skip these.
 * - `bgColor` is the computed background color of the table's own rows;
 *   `nestedBgColor` is the inner table's opaque cue color.
 * - `panelBg` (optional) models a themed parent panel: every owned row gets
 *   a `parentElement` chain up to the panel. The sampler must walk ancestors
 *   to find the effective surface when rows are transparent.
 * - `rows` (optional count, default 1) creates that many owned rows.
 * - `group` on a row spec assigns it to a numbered `<tbody>`; parity restarts
 *   per tbody (todo 007).
 * - Visibility modeling for todo 007: `hidden` (hidden attribute),
 *   `display` (inline display), and `className` containing `zs-hidden`
 *   (class-based display:none) all map to computed display:none in the fake
 *   getComputedStyle.
 * - `parityWrites` records every data-zs-parity write so tests can assert
 *   writes happen only when the value changes.
 * - `nativeWrites` records every data-zs-native-stripes write on a tbody so
 *   tests can assert marker lifecycle (todo 008).
 */
function makeFakeTable(bgColor, opts = {}) {
  const props = new Map();
  const table = {
    props,
    style: {
      props,
      setProperty(name, value) {
        props.set(name, String(value));
      },
      removeProperty(name) {
        props.delete(name);
      },
      get(name) {
        return props.get(name);
      },
    },
    ownRows: [],
    nestedRows: [],
    rowQueries: [],
    parityWrites: [],
    nativeWrites: [],
    tbodies: [],
    role: opts.role ?? null,
    querySelectorAll(sel) {
      table.rowQueries.push(sel);
      if (sel === ':scope > tbody > tr') {
        return table.ownRows;
      }
      if (sel === 'tbody tr') {
        return [...table.ownRows, ...table.nestedRows];
      }
      return [];
    },
  };
  table.bgColor = bgColor;
  table.nestedBgColor = opts.nestedBgColor ?? null;
  const panel = opts.panelBg ? { nodeType: 1, bgColor: opts.panelBg, parentElement: table } : null;
  table.panel = panel;
  table.parentElement = panel;
  table.addOwnRow = (rowOpts = {}) => {
    const groupIndex = rowOpts.group ?? 0;
    let tbody = table.tbodies[groupIndex];
    if (!tbody) {
      tbody = {
        nodeName: 'TBODY',
        nodeType: 1,
        parentElement: panel ?? table,
        bgColor: 'rgba(0, 0, 0, 0)',
        attrs: new Map(),
        setAttribute(name, value) {
          this.attrs.set(name, String(value));
          table.nativeWrites.push({ tbody: this, name, value: String(value) });
        },
        removeAttribute(name) {
          this.attrs.delete(name);
          table.nativeWrites.push({ tbody: this, name, value: null });
        },
        getAttribute(name) {
          return this.attrs.get(name) ?? null;
        },
      };
      table.tbodies[groupIndex] = tbody;
    }
    const row = {
      nodeName: 'TR',
      nodeType: 1,
      table,
      tbody,
      parentElement: tbody,
      className: rowOpts.className ?? '',
      hidden: rowOpts.hidden ?? false,
      inlineDisplay: rowOpts.display ?? '',
      bgColor: rowOpts.bgColor ?? null,
      attrs: new Map(),
      getAttribute(name) {
        return this.attrs.get(name) ?? null;
      },
      setAttribute(name, value) {
        this.attrs.set(name, String(value));
        table.parityWrites.push({ row: this, name, value: String(value) });
      },
      removeAttribute(name) {
        this.attrs.delete(name);
      },
      closest(sel) {
        return sel === 'table' && table.ownsRow !== false ? table : null;
      },
    };
    table.ownRows.push(row);
    return row;
  };
  for (let i = 0; i < (opts.rows ?? 1); i += 1) {
    table.addOwnRow();
  }
  table.ownsRow = true;
  return table;
}

/** Attach a nested table's opaque cue row to an outer table's fake. */
function addNestedRow(outer, inner) {
  outer.nestedRows.push({
    table: inner,
    closest(sel) {
      return sel === 'table' ? inner : null;
    },
  });
}

/**
 * Install fake globals and capture console.error. Returns the env handle so
 * tests can inspect listeners, read calls, and toggle failure behavior.
 *
 * With opts.delayStorage the fake chrome.storage.sync.get never invokes the
 * callback until the test calls env.resolvePending(); this models a slow or
 * unavailable storage backend and lets tests assert the fail-closed gate set
 * synchronously by content.js before any storage read resolves.
 *
 * With opts.tables the fake document answers querySelectorAll for the scoped
 * surface selector with the given fake tables, and getComputedStyle returns
 * each table's configured background color (todo 006 sampler).
 */
function makeEnv(storedConfig, opts = {}) {
  const root = makeRoot();
  const env = {
    root,
    listeners: [],
    getCalls: [],
    syncResult: storedConfig,
    throwOnGet: Boolean(opts.throwOnGet),
    delayStorage: Boolean(opts.delayStorage),
    pendingGet: null,
    queries: [],
    resolvePending() {
      if (!env.pendingGet) {
        throw new Error('no pending storage read to resolve');
      }
      const cb = env.pendingGet;
      env.pendingGet = null;
      if (env.throwOnGet) {
        throw new Error('storage read failed');
      }
      cb({ [STORAGE_KEY]: env.syncResult });
    },
  };

  const tables = opts.tables ?? null;
  env.tables = tables;
  env.currentMain = opts.main === null ? null : (opts.main ?? { tagName: 'MAIN' });
  env.landmarks = opts.landmarks ?? null;
  env.mutationObservers = [];
  env.domListeners = [];
  env.mainQueries = [];
  // `getComputedStyle` is a Window method; the real Document does not expose
  // it. The mock mirrors that: content.js must resolve it from
  // document.defaultView and call it with the window as receiver.
  env.styleCalls = [];
  const fakeWindow = {
    getComputedStyle(el) {
      env.styleCalls.push(el);
      // Rows carry their color via `.table`; panel nodes carry it directly.
      const bg = el?.bgColor ?? el?.table?.bgColor ?? 'rgba(0, 0, 0, 0)';
      // Todo 007 visibility modeling: the hidden attribute, an inline
      // display:none, and a class-based display:none all map to computed
      // display:none, which is the only signal the runtime consults.
      let display = '';
      if (el?.hidden) {
        display = 'none';
      } else if (el?.inlineDisplay) {
        display = el.inlineDisplay;
      } else if (typeof el?.className === 'string' && el.className.split(/\s+/).includes('zs-hidden')) {
        display = 'none';
      }
      return { backgroundColor: bg, display };
    },
  };
  env.fakeWindow = fakeWindow;
  const fakeBody = opts.body === null ? null : (opts.body ?? { dataset: {}, style: { props: new Map() } });
  env.document_body = fakeBody;
  globalThis.document = {
    documentElement: root,
    body: fakeBody,
    readyState: 'complete',
    defaultView: fakeWindow,
    querySelectorAll(sel) {
      env.queries.push(sel);
      if (env.tables && sel === SURFACE_SELECTOR) {
        // The scoped contract excludes interactive ARIA grids (todo 007)
        // and tables outside any main landmark (todo 009).
        return env.tables.filter((t) => t.role !== 'grid' && t.inLandmark !== false);
      }
      if (sel === LANDMARK_SELECTOR) {
        return env.landmarks ?? (env.currentMain ? [env.currentMain] : []);
      }
      return [];
    },
    querySelector(sel) {
      env.mainQueries.push(sel);
      if (sel === 'main') {
        return env.currentMain; // null models "main not present"
      }
      return null;
    },
    addEventListener(type, fn, options) {
      env.domListeners.push({ type, fn, once: options?.once === true });
    },
    /** Test helper: dispatch the captured DOMContentLoaded listener(s). */
    dispatchDOMContentLoaded() {
      const pending = env.domListeners.filter((l) => l.type === 'DOMContentLoaded');
      env.domListeners = env.domListeners.filter((l) => l.type !== 'DOMContentLoaded' || !l.once);
      for (const { fn } of pending) fn();
    },
  };
  globalThis.location = { hostname: opts.hostname ?? 'github.com' };
  globalThis.ZSConfig = require(CONFIG_PATH);

  // Fake MutationObserver that records observed targets/filters so tests can
  // assert which theme signals are watched and fire callbacks by hand.
  globalThis.MutationObserver = class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      env.mutationObservers.push(this);
    }
    observe(target, options) {
      this.target = target;
      this.options = options;
    }
    disconnect() {
      this.disconnected = true;
    }
    fire(records = [{}]) {
      if (this.disconnected) {
        return; // a disconnected observer must not deliver callbacks
      }
      this.callback(records, this);
    }
  };

  const mqRegistry = new Map();
  globalThis.matchMedia = (query) => {
    if (!mqRegistry.has(query)) {
      mqRegistry.set(query, {
        media: query,
        matches: false,
        listeners: [],
        addEventListener(type, fn) {
          this.listeners.push({ type, fn });
        },
        dispatch() {
          for (const { fn } of this.listeners) fn({ matches: true });
        },
      });
    }
    return mqRegistry.get(query);
  };

  globalThis.chrome = {
    storage: {
      sync: {
        get(keys, cb) {
          env.getCalls.push(keys);
          if (env.delayStorage) {
            env.pendingGet = cb;
            return;
          }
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
 * The returned env carries `.mod` — the CommonJS exports of that exact
 * module instance — so tests can drive internal closures (e.g.
 * scheduleSurfaceRefresh) without a second require.
 */
async function loadContentScript(storedConfig, opts = {}) {
  const env = makeEnv(storedConfig, opts);
  delete require.cache[require.resolve(CONTENT_PATH)];
  env.mod = require(CONTENT_PATH);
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

test('a parent override with enabled:false disables a subdomain (todo 012)', async () => {
  const env = await loadContentScript(
    { sites: { 'github.com': { enabled: false, evenMix: 25 } } },
    { hostname: 'sub.github.com' },
  );
  // The parent's enabled:false must win over the global gate; the child host
  // inherits the disabled state rather than falling back to the default.
  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.get('--zs-even-mix'), '0%');
});

test('an exact host override beats a parent override (todo 012)', async () => {
  const env = await loadContentScript(
    {
      sites: {
        'github.com': { enabled: false, evenMix: 5 },
        'sub.github.com': { enabled: true, evenMix: 25 },
      },
    },
    { hostname: 'sub.github.com' },
  );
  assert.equal(env.root.dataset.zsDisabled, undefined);
  assert.equal(env.root.style.props.get('--zs-even-mix'), '25%');
});

test('resolveSiteOverrideForHost delegates to the shared resolver (todo 012)', () => {
  makeEnv(undefined);
  delete require.cache[require.resolve(CONTENT_PATH)];
  const content = require(CONTENT_PATH);
  const cfg = require(CONFIG_PATH);

  const config = cfg.normalizeConfig({
    sites: { 'github.com': { enabled: false, evenMix: 20 } },
  });

  // The content script's wrapper must return exactly what the shared resolver
  // reports, so the popup and the runtime can never disagree.
  const shared = cfg.resolveSiteOverride(config, 'sub.github.com');
  assert.deepEqual(content.resolveSiteOverrideForHost(config, 'sub.github.com'), shared.override);
  assert.equal(content.resolveSiteOverrideForHost(config, 'sub.github.com').enabled, false);
  assert.equal(content.resolveSiteOverrideForHost(config, 'nowhere.example'), null);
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

test('a rejected initial read logs a diagnostic and keeps the fail-closed gate', async () => {
  capturedErrors.length = 0;
  const env = await loadContentScript(undefined, { throwOnGet: true });

  assert.equal(capturedErrors.length, 1);
  assert.equal(capturedErrors[0][0], DIAGNOSTIC_PREFIX);
  assert.equal(env.root.style.props.size, 0, 'no CSS properties written');
  // Fail closed: with no resolved config the gate stays set so disabled pages
  // never display extension styling while storage is unresolved.
  assert.equal(env.root.dataset.zsDisabled, 'true');
});

// ---------------------------------------------------------------------------
// Delayed storage: fail-closed gate (todo 003)
// ---------------------------------------------------------------------------

test('gate is set synchronously at load, before any storage read resolves', async () => {
  const env = makeEnv(undefined, { delayStorage: true });
  delete require.cache[require.resolve(CONTENT_PATH)];
  require(CONTENT_PATH);

  // No microtask flush yet: the read is pending and nothing has been applied.
  assert.equal(env.getCalls.length, 1, 'read must have been issued');
  assert.ok(env.pendingGet, 'storage read must still be pending');
  assert.equal(env.root.dataset.zsDisabled, 'true', 'fail-closed gate must be set at load');
  assert.equal(env.root.style.props.size, 0, 'no preset properties may be written before resolution');
});

test('globally disabled page with delayed storage never shows extension styling', async () => {
  const env = await loadContentScript({ globalEnabled: false }, { delayStorage: true });

  // Before resolution: gate set, no styling properties written.
  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.size, 0);

  env.resolvePending();
  await flush();

  // After resolution: still disabled, gate and zeroed values consistent.
  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.get('--zs-even-mix'), '0%');
  assert.equal(env.root.style.props.get('--zs-even-alpha'), '0');
});

test('site-disabled page with delayed storage never shows extension styling', async () => {
  const env = await loadContentScript(
    { sites: { 'github.com': { enabled: false } } },
    { delayStorage: true },
  );

  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.size, 0);

  env.resolvePending();
  await flush();

  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.get('--zs-even-mix'), '0%');
});

test('enabled page with delayed storage applies the preset only after resolution', async () => {
  const env = await loadContentScript(undefined, { delayStorage: true });

  // Tradeoff: enabled pages also wait for resolution, but the window is a
  // single async storage read — the stripe flash on disabled pages is
  // eliminated entirely.
  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(env.root.style.props.size, 0);

  env.resolvePending();
  await flush();

  assert.equal(env.root.dataset.zsDisabled, undefined);
  assert.equal(env.root.style.props.get('--zs-even-mix'), '8%');
  assert.equal(env.root.style.props.get('--zs-hover-mix'), '16%');
});

test('site preset with delayed storage applies after resolution', async () => {
  const env = await loadContentScript(
    { sites: { 'github.com': { enabled: true, evenMix: 25 } } },
    { delayStorage: true },
  );

  assert.equal(env.root.dataset.zsDisabled, 'true');
  env.resolvePending();
  await flush();

  assert.equal(env.root.dataset.zsDisabled, undefined);
  assert.equal(env.root.style.props.get('--zs-even-mix'), '25%');
});

test('live toggle from disabled to enabled applies styling without reload', async () => {
  const env = await loadContentScript({ globalEnabled: false });
  assert.equal(env.root.dataset.zsDisabled, 'true');

  env.syncResult = undefined; // default preset
  fireChange(env, { [STORAGE_KEY]: { newValue: undefined } }, 'sync');
  await flush();

  assert.equal(env.root.dataset.zsDisabled, undefined, 'gate must be lifted on enable');
  assert.equal(env.root.style.props.get('--zs-even-mix'), '8%');
});

// ---------------------------------------------------------------------------
// Adaptive surface sampler (todo 006)
// ---------------------------------------------------------------------------

test('sampler writes a white tint for a dark custom surface', async () => {
  const dark = makeFakeTable('rgb(20, 24, 31)'); // luminance < 0.5
  const env = await loadContentScript(undefined, { tables: [dark] });
  assert.equal(dark.props.get('--zs-tint'), 'rgb(255, 255, 255)');
});

test('sampler writes a black tint for a light custom surface', async () => {
  const light = makeFakeTable('rgb(246, 248, 250)'); // luminance >= 0.5
  const env = await loadContentScript(undefined, { tables: [light] });
  assert.equal(light.props.get('--zs-tint'), 'rgb(0, 0, 0)');
});

test('sampler skips tables whose rows are fully transparent', async () => {
  const transparent = makeFakeTable('rgba(0, 0, 0, 0)');
  const env = await loadContentScript(undefined, { tables: [transparent] });
  assert.equal(transparent.props.get('--zs-tint'), undefined,
    'unknown surface must fall back to the CSS var(--zs-text) chain');
});

// --- Parent panel surfaces (dark panel on light page, light panel on dark page) ---

test('transparent rows inside an opaque dark panel get a white tint', async () => {
  // Common custom-theme pattern: the page is light, but the table sits in a
  // dark card. Rows themselves declare no background; the panel does.
  const table = makeFakeTable('rgba(0, 0, 0, 0)', { panelBg: 'rgb(21, 27, 35)' });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get('--zs-tint'), 'rgb(255, 255, 255)');
});

test('transparent rows inside an opaque light panel get a black tint', async () => {
  const table = makeFakeTable('rgba(0, 0, 0, 0)', { panelBg: 'rgb(246, 248, 250)' });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get('--zs-tint'), 'rgb(0, 0, 0)');
});

test('translucent panel layers are skipped; nearest opaque surface wins', async () => {
  // Row has a faint translucent tint (not opaque); the panel behind it is
  // the real surface. The walk must continue past translucent layers.
  const table = makeFakeTable('rgba(0, 0, 0, 0.2)', { panelBg: 'rgb(21, 27, 35)' });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get('--zs-tint'), 'rgb(255, 255, 255)');
});

test('fixture default white card: transparent rows sample the card as light', async () => {
  // The fixture's .example cards are white in light theme; a transparent
  // table inside them must produce a black tint (light surface), not fall
  // back to the page foreground color.
  const table = makeFakeTable('rgba(0, 0, 0, 0)', { panelBg: 'rgb(255, 255, 255)' });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get('--zs-tint'), 'rgb(0, 0, 0)');
});

test('nearestOpaqueBackground walks ancestors and stops at first opaque layer', () => {
  const { nearestOpaqueBackground } = require(contentExports());
  const doc = {
    defaultView: {
      getComputedStyle(el) {
        return { backgroundColor: el.bgColor ?? 'rgba(0, 0, 0, 0)' };
      },
    },
  };
  // row (transparent) -> wrapper (translucent) -> panel (opaque dark)
  const panel = { nodeType: 1, bgColor: 'rgb(10, 10, 10)' };
  const wrapper = { nodeType: 1, bgColor: 'rgba(255, 255, 255, 0.4)', parentElement: panel };
  const row = { nodeType: 1, bgColor: 'rgba(0, 0, 0, 0)', parentElement: wrapper };

  const found = nearestOpaqueBackground(doc, row);
  assert.deepEqual(found, { r: 10, g: 10, b: 10, a: 1 });
});

test('nearestOpaqueBackground returns null when no opaque ancestor exists', () => {
  const { nearestOpaqueBackground } = require(contentExports());
  const doc = {
    defaultView: {
      getComputedStyle(el) {
        return { backgroundColor: el.bgColor ?? 'rgba(0, 0, 0, 0)' };
      },
    },
  };
  const row = { nodeType: 1, bgColor: 'rgba(0, 0, 0, 0)' };
  assert.equal(nearestOpaqueBackground(doc, row), null);
});

test('nearestOpaqueBackground stops at the Document node and never styles it', () => {
  // getComputedStyle accepts Elements only. The walk must stop at the root
  // element instead of reaching Document (nodeType 9), which would throw in
  // a real browser.
  const { nearestOpaqueBackground } = require(contentExports());
  const styled = [];
  const doc = {
    defaultView: {
      getComputedStyle(el) {
        styled.push(el);
        return { backgroundColor: 'rgba(0, 0, 0, 0)' };
      },
    },
  };
  const root = { nodeType: 1, bgColor: 'rgba(0, 0, 0, 0)' };
  const documentNode = { nodeType: 9, parentElement: null, parentNode: null };
  root.parentElement = null;
  root.parentNode = documentNode;
  const row = { nodeType: 1, bgColor: 'rgba(0, 0, 0, 0)', parentElement: root };

  assert.equal(nearestOpaqueBackground(doc, row), null);
  assert.ok(styled.includes(root), 'root element must be sampled');
  assert.ok(!styled.includes(documentNode), 'Document node must never be styled');
});

test('nearestOpaqueBackground returns null when the window cannot compute styles', () => {
  // No defaultView (headless harness / detached document): the sampler must
  // fall back to the stylesheet default rather than throw or guess.
  const { nearestOpaqueBackground } = require(contentExports());
  const row = { nodeType: 1, bgColor: 'rgb(10, 10, 10)' };
  assert.equal(nearestOpaqueBackground({ defaultView: null }, row), null);
  assert.equal(nearestOpaqueBackground(undefined, row), null);
});

// --- Computed-style resolution (regression: document.getComputedStyle) ---

test('computedStyleOf resolves from document.defaultView with the window as receiver', () => {
  const { computedStyleOf } = require(contentExports());
  let receiver = null;
  const win = {
    getComputedStyle(el) {
      receiver = this;
      return { backgroundColor: 'rgb(1, 2, 3)' };
    },
  };
  const node = { nodeType: 1 };
  const out = computedStyleOf({ defaultView: win }, node);
  assert.equal(receiver, win, 'getComputedStyle must be invoked with the window as receiver');
  assert.deepEqual(out, { backgroundColor: 'rgb(1, 2, 3)' });
});

test('computedStyleOf returns undefined when no window is available', () => {
  const { computedStyleOf } = require(contentExports());
  assert.equal(computedStyleOf({}, { nodeType: 1 }), undefined);
  assert.equal(computedStyleOf(undefined, { nodeType: 1 }), undefined);
  assert.equal(computedStyleOf({ defaultView: { getComputedStyle() {} } }, null), undefined);
});

test('canComputeStyles mirrors the real browser capability check', () => {
  const { canComputeStyles } = require(contentExports());
  assert.equal(canComputeStyles({ defaultView: { getComputedStyle() {} } }), true);
  assert.equal(canComputeStyles({}), false);
  assert.equal(canComputeStyles(undefined), false);
  assert.equal(canComputeStyles({ defaultView: null }), false);
});

test('parity engine runs when the document exposes defaultView.getComputedStyle', async () => {
  // Regression: content.js previously gated on `doc.getComputedStyle`, which
  // Document never exposed, so computeTableParity returned early and no row
  // ever received a data-zs-parity marker. The mock now matches the browser.
  const table = makeFakeTable('rgba(0, 0, 0, 0)', { rows: 4 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.ok(env.styleCalls.length > 0, 'the window mock must have been consulted');
  const parities = table.ownRows.map((r) => r.attrs.get('data-zs-parity'));
  assert.deepEqual(parities, ['odd', 'even', 'odd', 'even']);
});

test('late-discovered empty table is sampled once rows appear', async () => {
  // A table discovered before its rows exist must not be marked as sampled;
  // the first parity recompute with rows present resamples its surface.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 0 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get('--zs-tint'), undefined, 'empty table is not tinted yet');

  table.addOwnRow();
  env.mod.computeTableParity(globalThis.document, table);
  await flush();
  assert.equal(table.props.get('--zs-tint'), 'rgb(255, 255, 255)',
    'the table must be resampled once it has rows');
});

test('refreshSurfaceTints resamples the polarity on every sweep', async () => {
  // The per-table `tintSampled` flag only suppresses redundant sampling in
  // computeTableParity; a theme sweep always re-reads the surface so a stale
  // polarity is never reused.
  const table = makeFakeTable('rgb(250, 250, 250)');
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get('--zs-tint'), 'rgb(0, 0, 0)');

  // Flip the surface color the way a theme change would, then refresh.
  table.ownRows[0].bgColor = 'rgb(20, 24, 31)';
  env.mod.refreshSurfaceTints();
  assert.equal(table.props.get('--zs-tint'), 'rgb(255, 255, 255)',
    'a theme change must resample the polarity, not reuse the stale tint');

  table.ownRows.length = 0;
  env.mod.refreshSurfaceTints();
  assert.equal(table.props.has('--zs-tint'), false);
  table.addOwnRow();
  env.mod.computeTableParity(globalThis.document, table);
  assert.equal(table.props.get('--zs-tint'), 'rgb(0, 0, 0)',
    'a table emptied during a theme change must be sampled when repopulated');
});

// --- Nested table ownership (review fix 1) ---

test('outer table does not sample a nested table\'s opaque cue row', async () => {
  // Outer table: transparent own rows (surface unknown). Nested inner table:
  // opaque dark warning cue. The descendant query would return the nested
  // row; the ownership guard must skip it so the outer table is NOT tinted
  // from the inner cue color.
  const inner = makeFakeTable('rgb(59, 45, 19)'); // opaque dark warning cue
  const outer = makeFakeTable('rgba(0, 0, 0, 0)');
  addNestedRow(outer, inner);

  const env = await loadContentScript(undefined, { tables: [outer, inner] });
  assert.equal(inner.props.get('--zs-tint'), 'rgb(255, 255, 255)',
    'inner table samples its own opaque cue row');
  assert.equal(outer.props.get('--zs-tint'), undefined,
    'outer table must not inherit the nested cue color');
});

test('ownership guard skips nested rows when :scope is unsupported', async () => {
  // Simulate an old browser: `:scope > tbody > tr` throws, content.js falls
  // back to the descendant query and must skip nested rows via closest().
  const inner = makeFakeTable('rgb(59, 45, 19)');
  const outer = makeFakeTable('rgba(0, 0, 0, 0)');
  outer.querySelectorAll = (sel) => {
    outer.rowQueries.push(sel);
    if (sel === ':scope > tbody > tr') {
      throw new Error('unsupported selector');
    }
    return [...outer.ownRows, ...outer.nestedRows];
  };
  addNestedRow(outer, inner);

  const env = await loadContentScript(undefined, { tables: [outer, inner] });
  assert.ok(outer.rowQueries.includes('tbody tr'), 'fallback query must run');
  assert.equal(inner.props.get('--zs-tint'), 'rgb(255, 255, 255)');
  assert.equal(outer.props.get('--zs-tint'), undefined,
    'guard must exclude the nested opaque row from the outer sample');
});

// --- Theme-change observer coverage (review fix 2) ---

test('root data-color-mode mutation triggers exactly one scoped refresh', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)');
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = env.queries.length;

  // Fire the root observer as GitHub's theme toggle would.
  const rootObserver = env.mutationObservers.find((o) => o.target === env.root);
  assert.ok(rootObserver, 'root observer must be registered');
  rootObserver.fire([{ type: 'attributes', attributeName: 'data-color-mode' }]);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(env.queries.length, before + 1, 'exactly one scoped refresh');
  assert.equal(table.props.get('--zs-tint'), 'rgb(255, 255, 255)');
});

test('root inline style mutation triggers exactly one scoped refresh', async () => {
  const table = makeFakeTable('rgb(250, 250, 250)');
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = env.queries.length;

  const rootObserver = env.mutationObservers.find((o) => o.target === env.root);
  rootObserver.fire([{ type: 'attributes', attributeName: 'style' }]);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(env.queries.length, before + 1);
});

test('body class mutation triggers exactly one scoped refresh', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)');
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = env.queries.length;

  const bodyObserver = env.mutationObservers.find((o) => o.target === env.document_body);
  assert.ok(bodyObserver, 'body observer must be registered');
  bodyObserver.fire([{ type: 'attributes', attributeName: 'class' }]);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(env.queries.length, before + 1);
});

// --- Late body attachment at document_start (review gap) ---

test('absent body at init defers to a one-shot DOMContentLoaded hook', async () => {
  const env = await loadContentScript(undefined, { tables: [], body: null });
  // No body observer yet; a once-listener is registered instead.
  const bodyObservers = env.mutationObservers.filter((o) => o.target === env.document_body);
  assert.equal(bodyObservers.length, 0, 'no body observer may exist before parsing');
  const hooks = env.domListeners.filter((l) => l.type === 'DOMContentLoaded');
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].once, true, 'hook must be one-shot');

  // Body parses late; the hook fires and installs the observer.
  env.document_body = { dataset: {}, style: { props: new Map() } };
  globalThis.document.body = env.document_body;
  globalThis.document.dispatchDOMContentLoaded();

  const lateObserver = env.mutationObservers.find((o) => o.target === env.document_body);
  assert.ok(lateObserver, 'body observer must be installed after late DOMContentLoaded');
});

test('late body observer watches theme attributes plus inline style', async () => {
  const env = await loadContentScript(undefined, { tables: [], body: null });
  env.document_body = { dataset: {}, style: { props: new Map() } };
  globalThis.document.body = env.document_body;
  globalThis.document.dispatchDOMContentLoaded();

  const lateObserver = env.mutationObservers.find((o) => o.target === env.document_body);
  for (const attr of [...['class', 'data-zs-theme', 'data-theme', 'data-color-mode'], 'style']) {
    assert.ok(lateObserver.options.attributeFilter.includes(attr),
      `late body filter missing ${attr}`);
  }
});

test('body inline style mutation triggers exactly one coalesced scoped refresh', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)');
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = env.queries.length;

  const bodyObserver = env.mutationObservers.find((o) => o.target === env.document_body);
  for (let i = 0; i < 4; i += 1) {
    bodyObserver.fire([{ type: 'attributes', attributeName: 'style' }]);
  }

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(env.queries.length, before + 1, 'body style burst must coalesce to one refresh');
});

test('repeated DOMContentLoaded does not install duplicate body observers', async () => {
  const env = await loadContentScript(undefined, { tables: [], body: null });
  env.document_body = { dataset: {}, style: { props: new Map() } };
  globalThis.document.body = env.document_body;
  globalThis.document.dispatchDOMContentLoaded();
  globalThis.document.dispatchDOMContentLoaded(); // second fire (e.g. real browsers can re-dispatch)

  const bodyObservers = env.mutationObservers.filter((o) => o.target === env.document_body);
  assert.equal(bodyObservers.length, 1, 'exactly one body observer despite repeated fires');
});

test('root and body observers watch the full theme attribute set', async () => {
  const env = await loadContentScript(undefined, { tables: [] });
  const rootObserver = env.mutationObservers.find((o) => o.target === env.root);
  const bodyObserver = env.mutationObservers.find((o) => o.target === env.document_body);
  for (const attr of ['class', 'data-zs-theme', 'data-theme', 'data-color-mode']) {
    assert.ok(rootObserver.options.attributeFilter.includes(attr),
      `root filter missing ${attr}`);
    assert.ok(bodyObserver.options.attributeFilter.includes(attr),
      `body filter missing ${attr}`);
  }
  assert.ok(rootObserver.options.attributeFilter.includes('style'),
    'root must also watch inline style');
});

test('rapid theme mutations coalesce into a single refresh', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)');
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = env.queries.length;

  const rootObserver = env.mutationObservers.find((o) => o.target === env.root);
  for (let i = 0; i < 5; i += 1) {
    rootObserver.fire([{ type: 'attributes', attributeName: 'class' }]);
  }

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(env.queries.length, before + 1, 'debounce must coalesce bursts');
});

test('matchMedia scheme change still triggers a scoped refresh', async () => {
  const table = makeFakeTable('rgb(250, 250, 250)');
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = env.queries.length;

  globalThis.matchMedia('(prefers-color-scheme: dark)').dispatch();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(env.queries.length, before + 1);
});

test('sampling is scoped to non-grid tables under main, never document-wide', async () => {
  const t1 = makeFakeTable('rgb(20, 24, 31)');
  const t2 = makeFakeTable('rgb(250, 250, 250)');
  const env = await loadContentScript(undefined, { tables: [t1, t2] });
  // Only the scoped selectors are ever queried (surface sampler + parity
  // discovery + landmark scan); no document-wide scans.
  assert.ok(
    env.queries.length > 0 &&
      env.queries.every((q) => q === SURFACE_SELECTOR || q === LANDMARK_SELECTOR),
    `unexpected query: ${env.queries.join(', ')}`,
  );
  assert.equal(t1.props.get('--zs-tint'), 'rgb(255, 255, 255)');
  assert.equal(t2.props.get('--zs-tint'), 'rgb(0, 0, 0)');
});

test('disabled pages never sample surfaces', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)');
  const env = await loadContentScript({ globalEnabled: false }, { tables: [table] });
  assert.equal(env.root.dataset.zsDisabled, 'true');
  assert.equal(table.props.get('--zs-tint'), undefined, 'gate blocks the sampler');
  // clearPreset still issues the scoped clear query, but never samples.
  assert.deepEqual(env.queries, [SURFACE_SELECTOR]);
});

test('clearPreset removes stale per-table tints', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)');
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get('--zs-tint'), 'rgb(255, 255, 255)');

  // Site becomes disabled -> clearPreset must drop the tint so a later
  // re-enable samples fresh surfaces instead of reusing the stale polarity.
  env.syncResult = { globalEnabled: false };
  fireChange(env, { [STORAGE_KEY]: { newValue: { globalEnabled: false } } }, 'sync');
  await flush();

  assert.equal(table.props.get('--zs-tint'), undefined);
});

test('live theme change re-samples only the scoped tables', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)');
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get('--zs-tint'), 'rgb(255, 255, 255)');

  // Simulate a live theme flip: the site's custom surface turns light.
  table.bgColor = 'rgb(250, 250, 250)';
  env.mod.scheduleSurfaceRefresh(); // the mutation observer callback
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(table.props.get('--zs-tint'), 'rgb(0, 0, 0)',
    'theme change must refresh tint polarity without a document-wide rescan');
  // Initial scoped queries (surface sampler + parity discovery) plus the
  // landmark scan (todo 009) and one theme refresh; no repeated polling.
  assert.equal(env.queries.length, 4);
});

// ---------------------------------------------------------------------------
// Visible-row parity (todo 007)
// ---------------------------------------------------------------------------

const PARITY_ATTR = 'data-zs-parity';

function parityOf(table) {
  return table.ownRows.map((row) => row.getAttribute(PARITY_ATTR));
}

function tableObserver(env, table) {
  const observer = env.mutationObservers.find((o) => o.target === table);
  assert.ok(observer, `observer for table must be registered`);
  return observer;
}

async function settle(ms = 150) {
  await new Promise((r) => setTimeout(r, ms));
}

test('parity alternates odd/even across the visible rows of a tbody', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 4 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd', 'even']);
});

test('hidden-attribute rows are skipped so visible neighbors still alternate', async () => {
  // The core todo 007 regression: CSS nth-child counted hidden rows, so the
  // visible rows r0 and r2 (children 1 and 3) would both land on odd and
  // share a stripe. Attribute parity keeps them alternating.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 4 });
  table.ownRows[1].hidden = true;
  await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', null, 'even', 'odd']);
});

test('hiding a row clears its stale parity marker; revealing recomputes', async () => {
  // Review correction 1: a row that was visible (and assigned parity) and
  // then hidden must lose its marker, otherwise CSS keeps matching it. The
  // remaining visible rows must alternate; on reveal, parity is recomputed.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd']);

  table.ownRows[1].hidden = true;
  tableObserver(env, table).fire([
    { type: 'attributes', attributeName: 'hidden', target: table.ownRows[1] },
  ]);
  await settle();
  assert.deepEqual(parityOf(table), ['odd', null, 'even'],
    'hidden row marker cleared; visible neighbors alternate');

  table.ownRows[1].hidden = false;
  tableObserver(env, table).fire([
    { type: 'attributes', attributeName: 'hidden', target: table.ownRows[1] },
  ]);
  await settle();
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd'],
    'revealed row is recomputed back into the alternation');
});

test('inline display:none rows are skipped', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  table.ownRows[1].inlineDisplay = 'none';
  await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', null, 'even']);
});

test('class-based display:none rows are skipped', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  table.ownRows[1].className = 'zs-hidden';
  await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', null, 'even']);
});

test('class-based display:none on a row still schedules a recompute', async () => {
  // Review correction 3: row-level class mutations must keep scheduling;
  // the filter only drops non-row targets.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd']);

  table.ownRows[1].className = 'zs-hidden';
  tableObserver(env, table).fire([
    { type: 'attributes', attributeName: 'class', target: table.ownRows[1] },
  ]);
  await settle();
  assert.deepEqual(parityOf(table), ['odd', null, 'even']);
});

test('visibility:hidden rows keep their parity slot (still occupy layout)', async () => {
  // visibility:hidden is not display:none; the row remains in layout and
  // must keep counting toward parity.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  table.ownRows[1].className = 'zs-invisible'; // modeled as visible in layout
  table.ownRows[1].visibilityHidden = true;
  await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd']);
});

test('revealing a hidden row recomputes parity through the table observer', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  table.ownRows[1].hidden = true;
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', null, 'even']);

  // Site filter is cleared: the hidden attribute is removed. The row-level
  // observer (attributeFilter includes `hidden`) fires and recomputes.
  table.ownRows[1].hidden = false;
  tableObserver(env, table).fire([
    { type: 'attributes', attributeName: 'hidden', target: table.ownRows[1] },
  ]);
  await settle();
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd']);
});

test('multiple tbodies restart parity independently', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 4 });
  table.addOwnRow({ group: 1 });
  table.addOwnRow({ group: 1 });
  await loadContentScript(undefined, { tables: [table] });
  // Group 0: rows 0-3; group 1: rows 4-5. Each restarts at odd.
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd', 'even', 'odd', 'even']);
});

test('row insertion recomputes parity through the table observer', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', 'even']);

  table.addOwnRow();
  tableObserver(env, table).fire([{ type: 'childList', target: table }]);
  await settle();
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd']);
});

test('row removal recomputes parity through the table observer', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd']);

  table.ownRows.splice(1, 1); // remove the middle row
  tableObserver(env, table).fire([{ type: 'childList', target: table }]);
  await settle();
  // Remaining visible rows r0 and r2 must still alternate.
  assert.deepEqual(parityOf(table), ['odd', 'even']);
});

test('nested-table mutations do not recompute the outer table', async () => {
  const inner = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const outer = makeFakeTable('rgb(250, 250, 250)', { rows: 2 });
  addNestedRow(outer, inner);
  const env = await loadContentScript(undefined, { tables: [outer, inner] });

  // A class mutation on a nested row must not trigger the outer table's
  // recompute (onTableMutations skips records outside the table).
  const before = outer.rowQueries.length;
  tableObserver(env, outer).fire([
    { type: 'attributes', attributeName: 'class', target: inner.ownRows[0] },
  ]);
  await settle();
  assert.equal(outer.rowQueries.length, before, 'outer table must not recompute');
});

test('irrelevant cell mutation does not recompute parity', async () => {
  // Review correction 3: attribute churn on cells (td/th) cannot affect row
  // parity; the observer filter must drop it without a scoped query.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = table.rowQueries.length;
  tableObserver(env, table).fire([
    { type: 'attributes', attributeName: 'class', target: { nodeName: 'TD', closest: () => table } },
  ]);
  await settle();
  assert.equal(table.rowQueries.length, before,
    'cell-level churn must not schedule a parity recompute');
});

test('bursts of row mutations coalesce into one parity recompute', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = table.rowQueries.length;
  const observer = tableObserver(env, table);
  // One visibility toggle, then a burst: the first record schedules, the
  // rest coalesce against the pending timer.
  table.ownRows[0].hidden = true;
  for (let i = 0; i < 5; i += 1) {
    observer.fire([{ type: 'attributes', attributeName: 'class', target: table.ownRows[0] }]);
  }
  await settle();
  assert.equal(table.rowQueries.length, before + 1,
    'coalesced burst must produce exactly one recompute');
});

test('parity writes happen only when the value changes', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.parityWrites.length, 3, 'one write per row on first assignment');

  // Recompute with unchanged parity: setRowParity must skip identical writes.
  const before = table.parityWrites.length;
  env.mod.computeTableParity(globalThis.document, table);
  assert.equal(table.parityWrites.length, before, 'no redundant parity writes');

  // A real change must write again.
  table.ownRows[0].hidden = true;
  env.mod.computeTableParity(globalThis.document, table);
  assert.ok(
    table.parityWrites.length > before,
    'a changed parity must be written',
  );
});

test('only the mutated table recomputes (per-table scoping)', async () => {
  const t1 = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const t2 = makeFakeTable('rgb(250, 250, 250)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [t1, t2] });
  const before1 = t1.rowQueries.length;
  const before2 = t2.rowQueries.length;

  t1.ownRows[0].hidden = true; // visibility toggle on t1 only
  tableObserver(env, t1).fire([
    { type: 'attributes', attributeName: 'hidden', target: t1.ownRows[0] },
  ]);
  await settle();
  assert.equal(t1.rowQueries.length, before1 + 1);
  assert.equal(t2.rowQueries.length, before2, 'untouched table must not recompute');
});

test('row attribute mutation with unchanged visibility does not recompute', async () => {
  // Review correction 2: class/style churn on a row whose computed display
  // did not change must not schedule a full-table parity pass.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = table.rowQueries.length;
  tableObserver(env, table).fire([
    { type: 'attributes', attributeName: 'class', target: table.ownRows[0] },
  ]);
  await settle();
  assert.equal(table.rowQueries.length, before,
    'unchanged visibility must not schedule a recompute');
});

test('unchanged record must not swallow a later visibility toggle in the batch', async () => {
  // MutationObserver delivers batches; an unchanged row's record must not
  // abort the callback before a later record's real display toggle is seen.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd']);
  const before = table.rowQueries.length;

  table.ownRows[1].hidden = true; // row 1 toggles hidden; row 0 stays visible
  tableObserver(env, table).fire([
    { type: 'attributes', attributeName: 'class', target: table.ownRows[0] }, // unchanged
    { type: 'attributes', attributeName: 'hidden', target: table.ownRows[1] }, // toggled
  ]);
  await settle();
  assert.equal(table.rowQueries.length, before + 1,
    'exactly one recompute despite the unchanged leading record');
  assert.deepEqual(parityOf(table), ['odd', null, 'even'],
    'parity must reflect the toggled row');
});

test('row visibility change still schedules a recompute', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 3 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const before = table.rowQueries.length;
  table.ownRows[1].hidden = true;
  tableObserver(env, table).fire([
    { type: 'attributes', attributeName: 'hidden', target: table.ownRows[1] },
  ]);
  await settle();
  assert.equal(table.rowQueries.length, before + 1);
  assert.deepEqual(parityOf(table), ['odd', null, 'even']);
});

test('grids are excluded from parity styling', async () => {
  const grid = makeFakeTable('rgb(20, 24, 31)', { rows: 2, role: 'grid' });
  const plain = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [plain, grid] });
  assert.deepEqual(parityOf(plain), ['odd', 'even']);
  assert.deepEqual(parityOf(grid), [null, null], 'role="grid" tables stay untouched');
  assert.ok(env.mutationObservers.every((o) => o.target !== grid),
    'no parity observer may be registered for a grid');
});

test('non-table DOM churn inside main does not trigger discovery', async () => {
  const env = await loadContentScript(undefined, { tables: [] });
  const mainObserver = env.mutationObservers.find((o) => o.target?.tagName === 'MAIN');
  const before = env.queries.length;
  mainObserver.fire([
    { type: 'childList', target: mainObserver.target, addedNodes: [{ nodeName: 'DIV' }] },
  ]);
  await settle();
  assert.equal(env.queries.length, before,
    'only table-level changes may schedule a scoped discovery query');
});

test('table inserted inside a new wrapper container is discovered', async () => {
  // Review correction 2: a table wrapped in a freshly added section must
  // still trigger discovery; the wrapper is inspected for a table inside.
  const env = await loadContentScript(undefined, { tables: [] });
  const before = env.queries.length;
  const mainObserver = env.mutationObservers.find((o) => o.target?.tagName === 'MAIN');
  mainObserver.fire([
    {
      type: 'childList',
      target: mainObserver.target,
      addedNodes: [{ nodeName: 'SECTION', querySelector: () => ({ nodeName: 'TABLE' }) }],
    },
  ]);
  await settle();
  assert.equal(env.queries.length, before + 1,
    'wrapped table insertion must trigger exactly one scoped discovery');
});

test('table removed inside a removed wrapper container is discovered', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const observer = tableObserver(env, table);
  env.tables = [];
  const mainObserver = env.mutationObservers.find((o) => o.target?.tagName === 'MAIN');
  mainObserver.fire([
    {
      type: 'childList',
      target: mainObserver.target,
      removedNodes: [{ nodeName: 'SECTION', querySelector: () => ({ nodeName: 'TABLE' }) }],
    },
  ]);
  await settle();
  assert.equal(observer.disconnected, true,
    'wrapped removal must disconnect the parity observer');
  assert.deepEqual(parityOf(table), [null, null],
    'parity attributes must be stripped on wrapped removal');
});

test('main replacement rebinds the discovery chain', async () => {
  // Review correction 1: an SPA that swaps <main> must not leave the
  // discovery observer attached to the detached node.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const oldMain = env.currentMain;
  const oldMainObserver = env.mutationObservers.find(
    (o) => o.target === oldMain && o.options?.subtree,
  );
  const oldChainObserver = env.mutationObservers.find(
    (o) => o.target === oldMain && o.options?.childList && !o.options?.subtree,
  );
  assert.ok(oldMainObserver, 'main observer must be attached to the initial main');
  assert.ok(oldChainObserver, 'chain observer must be attached to the initial main');

  // SPA replaces <main>: new element, old one detached. Any chain mutation
  // detects the swap and rebinds.
  const newMain = { tagName: 'MAIN', parentElement: env.document_body };
  env.currentMain = newMain;
  oldMain.parentElement = null;
  oldChainObserver.fire([{ type: 'childList' }]);
  await settle();

  assert.equal(oldChainObserver.disconnected, true,
    'stale chain observer must disconnect on replacement');
  assert.equal(oldMainObserver.disconnected, true,
    'stale main observer must disconnect on replacement');
  const newMainObserver = env.mutationObservers
    .filter((o) => o.target === newMain && o.options?.subtree)
    .pop();
  assert.ok(newMainObserver, 'main observer must rebind to the replacement main');
  assert.equal(newMainObserver.disconnected, undefined);
  assert.deepEqual(parityOf(table), ['odd', 'even'],
    'parity must stay current after the chain rebinds');
});

test('late main creation attaches the discovery chain', async () => {
  // Bootstrap: main absent at registration, appears later (SPA route).
  const env = await loadContentScript(undefined, { tables: [], main: null });
  const bootstrap = env.mutationObservers.find(
    (o) => o.target === env.root && o.options?.childList && !o.options?.attributes,
  );
  assert.ok(bootstrap, 'bootstrap observer must watch documentElement childList');

  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  env.tables = [table];
  env.currentMain = { tagName: 'MAIN', parentElement: env.document_body };
  bootstrap.fire([{ type: 'childList', target: env.root, addedNodes: [{ nodeName: 'MAIN' }] }]);
  await settle();
  assert.equal(bootstrap.disconnected, true,
    'bootstrap must disconnect once main is found');
  assert.deepEqual(parityOf(table), ['odd', 'even'],
    'tables must receive parity after late main creation');
});

test('late nested main under a wrapper is detected by bootstrap', async () => {
  // Review correction 1: <main> is normally nested under <body>/wrappers, so
  // the bootstrap must observe subtree and only query when a changed node
  // may contain main.
  const env = await loadContentScript(undefined, { tables: [], main: null });
  const bootstrap = env.mutationObservers.find(
    (o) => o.target === env.root && o.options?.childList && !o.options?.attributes,
  );
  assert.ok(bootstrap, 'bootstrap observer must be installed');
  assert.ok(bootstrap.options?.subtree,
    'bootstrap must observe subtree to find a main nested under body');

  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  env.tables = [table];
  env.currentMain = { tagName: 'MAIN', parentElement: env.document_body };
  bootstrap.fire([
    {
      type: 'childList',
      target: env.document_body,
      addedNodes: [{ nodeName: 'DIV', querySelector: () => ({ nodeName: 'MAIN' }) }],
    },
  ]);
  await settle();
  assert.equal(bootstrap.disconnected, true,
    'bootstrap must disconnect once a nested main is found');
  assert.deepEqual(parityOf(table), ['odd', 'even'],
    'tables under a late nested main must receive parity');
});

test('bootstrap ignores ordinary churn without querying for landmarks', async () => {
  const env = await loadContentScript(undefined, { tables: [], main: null });
  const bootstrap = env.mutationObservers.find(
    (o) => o.target === env.root && o.options?.childList && !o.options?.attributes,
  );
  // registerParity's landmark scan already queried once; churn must add none.
  const baseline = env.queries.length;
  bootstrap.fire([
    { type: 'childList', target: env.document_body, addedNodes: [{ nodeName: 'DIV' }] },
  ]);
  await settle();
  assert.equal(bootstrap.disconnected, undefined,
    'ordinary churn must not disconnect or attach the chain');
  assert.equal(env.queries.length, baseline,
    'bootstrap must not query for landmarks unless a changed node may contain one');
});

test('table insertion under main is discovered and parity-styled', async () => {
  const env = await loadContentScript(undefined, { tables: [] });
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  env.tables = [table];

  // The main-observer callback coalesces into one scoped discovery query.
  const mainObserver = env.mutationObservers.find((o) => o.target?.tagName === 'MAIN');
  assert.ok(mainObserver, 'main discovery observer must be registered');
  mainObserver.fire([{ type: 'childList', target: mainObserver.target, addedNodes: [{ nodeName: 'TABLE' }] }]);
  await settle();
  assert.deepEqual(parityOf(table), ['odd', 'even']);
});

test('table removal under main disconnects its parity observer', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const observer = tableObserver(env, table);
  assert.equal(observer.disconnected, undefined);

  env.tables = [];
  const mainObserver = env.mutationObservers.find((o) => o.target?.tagName === 'MAIN');
  mainObserver.fire([
    { type: 'childList', target: mainObserver.target, removedNodes: [{ nodeName: 'TABLE' }] },
  ]);
  await settle();
  assert.equal(observer.disconnected, true, 'removed table observer must disconnect');
  assert.deepEqual(parityOf(table), [null, null], 'parity attributes must be stripped');
});

test('leaving landmark scope clears native-stripe markers', async () => {
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 239, 245)',
    'rgb(255, 255, 255)', 'rgb(234, 239, 245)',
    'rgb(255, 255, 255)', 'rgb(234, 239, 245)',
  ]);
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), 'true');

  env.tables = [];
  env.mod.discoverParityTables();

  assert.equal(nativeMarker(table.tbodies[0]), null,
    'native-stripe markers must be removed when the table leaves landmark scope');
  assert.deepEqual(parityOf(table), [null, null, null, null, null, null]);
});

test('disabling removes parity attributes and disconnects observers', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const observer = tableObserver(env, table);

  env.syncResult = { globalEnabled: false };
  fireChange(env, { [STORAGE_KEY]: { newValue: { globalEnabled: false } } }, 'sync');
  await flush();

  assert.deepEqual(parityOf(table), [null, null]);
  assert.equal(observer.disconnected, true);
});

test('re-enabling re-registers parity observers and recomputes', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const firstObserver = tableObserver(env, table);

  env.syncResult = { globalEnabled: false };
  fireChange(env, { [STORAGE_KEY]: { newValue: { globalEnabled: false } } }, 'sync');
  await flush();
  assert.equal(firstObserver.disconnected, true);

  env.syncResult = undefined; // default preset again
  fireChange(env, { [STORAGE_KEY]: { newValue: undefined } }, 'sync');
  await flush();

  const observers = env.mutationObservers.filter((o) => o.target === table);
  const fresh = observers[observers.length - 1];
  assert.notEqual(fresh, firstObserver, 'a new observer must replace the old one');
  assert.equal(fresh.disconnected, undefined);
  assert.deepEqual(parityOf(table), ['odd', 'even']);
});

test('parity attributes are written to rows, never to table or cells', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  await loadContentScript(undefined, { tables: [table] });
  const writes = table.parityWrites;
  assert.equal(writes.length, 2);
  for (const write of writes) {
    assert.equal(write.name, PARITY_ATTR);
    assert.ok(table.ownRows.includes(write.row), 'parity writes target owned rows only');
  }
});

// ---------------------------------------------------------------------------
// Accessible main landmark support (todo 009)
// ---------------------------------------------------------------------------

/** A fake accessible [role="main"] landmark element. */
function makeRoleMain(parentElement = null) {
  return { tagName: 'DIV', role: 'main', parentElement };
}

test('tables under an accessible [role="main"] landmark receive parity (todo 009)', async () => {
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const roleMain = makeRoleMain();
  const env = await loadContentScript(undefined, {
    tables: [table],
    landmarks: [roleMain],
  });
  assert.deepEqual(parityOf(table), ['odd', 'even']);
  assert.equal(table.props.get('--zs-tint'), 'rgb(255, 255, 255)');
  const landmarkObserver = env.mutationObservers
    .filter((o) => o.target === roleMain && o.options?.subtree)
    .pop();
  assert.ok(landmarkObserver, 'discovery observer must bind to the role=main landmark');
});

test('tables outside any main landmark are never touched (todo 009)', async () => {
  // Layout table outside the intended landmark scope: the shared selector
  // contract must exclude it entirely — no parity, no tint, no observer.
  const outside = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  outside.inLandmark = false;
  const env = await loadContentScript(undefined, { tables: [outside] });
  assert.deepEqual(parityOf(outside), [null, null]);
  assert.equal(outside.props.get('--zs-tint'), undefined);
  assert.ok(env.mutationObservers.every((o) => o.target !== outside),
    'no parity observer may be registered for an outside-table');
});

test('role="grid" stays excluded under a [role="main"] landmark too', async () => {
  const grid = makeFakeTable('rgb(20, 24, 31)', { rows: 2, role: 'grid' });
  const plain = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, {
    tables: [plain, grid],
    landmarks: [makeRoleMain()],
  });
  assert.deepEqual(parityOf(plain), ['odd', 'even']);
  assert.deepEqual(parityOf(grid), [null, null], 'interactive grids stay untouched');
  assert.ok(env.mutationObservers.every((o) => o.target !== grid),
    'no parity observer may be registered for a grid');
});

test('overlapping landmarks do not duplicate table processing (todo 009)', async () => {
  // <main><div role="main"><table/></div></main>: the table sits under both
  // landmark scopes. Both landmark observers fire on the same mutation batch,
  // but discovery must coalesce and the table must be registered once.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const nativeMain = { tagName: 'MAIN', parentElement: null };
  const roleMain = makeRoleMain(nativeMain);
  const env = await loadContentScript(undefined, {
    tables: [table],
    landmarks: [nativeMain, roleMain],
  });
  const landmarkObservers = env.mutationObservers.filter(
    (o) => (o.target === nativeMain || o.target === roleMain) && o.options?.subtree,
  );
  assert.equal(landmarkObservers.length, 2,
    'each distinct landmark gets its own discovery observer');

  const before = env.queries.length;
  const record = { type: 'childList', target: roleMain, addedNodes: [{ nodeName: 'TABLE' }] };
  landmarkObservers[0].fire([record]);
  landmarkObservers[1].fire([record]);
  await settle();

  assert.equal(env.queries.length, before + 1,
    'coalesced discovery runs once despite overlapping landmarks');
  assert.equal(env.mutationObservers.filter((o) => o.target === table).length, 1,
    'the table must be registered exactly once');
  assert.deepEqual(parityOf(table), ['odd', 'even']);
});

test('role=main landmark replacement rebinds the discovery chain', async () => {
  // SPA swaps the native <main> for an accessible [role="main"] container;
  // the chain must follow the new landmark and keep parity current.
  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const env = await loadContentScript(undefined, { tables: [table] });
  const nativeMain = env.currentMain;
  const oldChainObserver = env.mutationObservers.find(
    (o) => o.target === nativeMain && o.options?.childList && !o.options?.subtree,
  );
  assert.ok(oldChainObserver, 'chain observer must be attached to the initial main');

  const roleMain = makeRoleMain(env.document_body);
  env.landmarks = [roleMain];
  nativeMain.parentElement = null;
  oldChainObserver.fire([{ type: 'childList' }]);
  await settle();

  assert.equal(oldChainObserver.disconnected, true,
    'stale chain observer must disconnect on landmark replacement');
  const newObserver = env.mutationObservers
    .filter((o) => o.target === roleMain && o.options?.subtree)
    .pop();
  assert.ok(newObserver, 'discovery must rebind to the role=main landmark');
  assert.deepEqual(parityOf(table), ['odd', 'even'],
    'parity must stay current after the chain rebinds');
});

test('late-created [role="main"] landmark is detected by bootstrap', async () => {
  // No landmark at registration; an SPA route later renders a role=main
  // container. nodeMayContainMain must accept it and the bootstrap must
  // bind the discovery chain to it.
  const env = await loadContentScript(undefined, { tables: [], main: null });
  const bootstrap = env.mutationObservers.find(
    (o) => o.target === env.root && o.options?.childList && !o.options?.attributes,
  );
  assert.ok(bootstrap, 'bootstrap observer must be installed');

  const table = makeFakeTable('rgb(20, 24, 31)', { rows: 2 });
  const roleMain = makeRoleMain(env.document_body);
  env.tables = [table];
  env.landmarks = [roleMain];
  bootstrap.fire([
    {
      type: 'childList',
      target: env.document_body,
      addedNodes: [{ nodeName: 'DIV', matches: (sel) => sel === LANDMARK_SELECTOR }],
    },
  ]);
  await settle();

  assert.equal(bootstrap.disconnected, true,
    'bootstrap must disconnect once a role=main landmark is found');
  const landmarkObserver = env.mutationObservers
    .filter((o) => o.target === roleMain && o.options?.subtree)
    .pop();
  assert.ok(landmarkObserver, 'discovery chain must bind to the late role=main landmark');
  assert.deepEqual(parityOf(table), ['odd', 'even'],
    'tables under a late role=main landmark must receive parity');
});

test('landmark scan queries the shared contract, never a broad table scan', async () => {
  const env = await loadContentScript(undefined, { tables: [], main: null });
  // The runtime must query landmarks with the shared contract selector and
  // tables with the scoped surface selector — never a bare "table" scan.
  assert.ok(env.queries.length > 0);
  assert.ok(env.queries.every((q) => q === SURFACE_SELECTOR || q === LANDMARK_SELECTOR),
    `unexpected query: ${env.queries.join(', ')}`);
});

// ---------------------------------------------------------------------------
// Native zebra detection (todo 008)
// ---------------------------------------------------------------------------

const NATIVE_ATTR = 'data-zs-native-stripes';

function nativeMarker(tbody) {
  return tbody.getAttribute(NATIVE_ATTR);
}

/** Alternating rows with explicit per-row colors; returns the table. */
function makeNativeTable(colors, opts = {}) {
  const table = makeFakeTable('rgb(255, 255, 255)', { rows: 0, ...opts });
  for (const color of colors) {
    table.addOwnRow({ bgColor: color });
  }
  return table;
}

test('clearly alternating native colors are detected and marked (light)', async () => {
  // Fixture light theme: even rows #eaeff5 against a white surface.
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 239, 245)',
    'rgb(255, 255, 255)', 'rgb(234, 239, 245)',
    'rgb(255, 255, 255)', 'rgb(234, 239, 245)',
  ]);
  await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), 'true',
    'clearly alternating native striping must be detected');
  // Parity is still assigned so hover/outline rules stay active.
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd', 'even', 'odd', 'even']);
});

test('clearly alternating native colors are detected and marked (dark)', async () => {
  // Fixture dark theme: even rows #303945 against a dark surface.
  const table = makeNativeTable([
    'rgb(21, 27, 35)', 'rgb(48, 57, 69)',
    'rgb(21, 27, 35)', 'rgb(48, 57, 69)',
    'rgb(21, 27, 35)', 'rgb(48, 57, 69)',
  ]);
  await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), 'true',
    'dark-theme native striping must be detected too');
});

test('uniform tables stay unmarked and keep extension stripes', async () => {
  const table = makeNativeTable([
    'rgb(246, 248, 250)', 'rgb(246, 248, 250)',
    'rgb(246, 248, 250)', 'rgb(246, 248, 250)',
  ]);
  await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), null,
    'a uniform table must never be marked');
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd', 'even']);
});

test('one selected-row outlier is tolerated', async () => {
  // Row 2 is a semantic/selected cue color; detection must still fire.
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 0, 0)',     'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
  ]);
  await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), 'true',
    'a single outlier row must not defeat detection');
});

test('two outlier rows defeat detection', async () => {
  // Outliers spread across both parity groups so each modal stays unique.
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 0, 0)',     'rgb(0, 255, 0)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
  ]);
  await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), null,
    'two outliers exceed the tolerance and the table must not be marked');
});

test('near-threshold alternation is rejected (delta < 16)', () => {
  const { detectNativeStripes } = require(contentExports());
  // 6 rows alternating two colors 10 apart on every channel — clearly
  // alternating but below the documented 16-per-channel threshold.
  const group = [];
  for (let i = 0; i < 6; i += 1) {
    group.push({
      parentElement: null,
      nodeType: 1,
      bgColor: i % 2 === 0 ? 'rgb(246, 248, 250)' : 'rgb(250, 250, 250)',
    });
  }
  const doc = {
    defaultView: {
      getComputedStyle: (el) => ({ backgroundColor: el.bgColor ?? 'rgba(0, 0, 0, 0)' }),
    },
  };
  assert.equal(detectNativeStripes(doc, group), false,
    'subtle alternation below the documented threshold must not be marked');
});

test('at-threshold alternation is accepted (delta >= 16)', () => {
  const { detectNativeStripes } = require(contentExports());
  // Exactly 16 apart on the red channel.
  const group = [];
  for (let i = 0; i < 6; i += 1) {
    group.push({
      parentElement: null,
      nodeType: 1,
      bgColor: i % 2 === 0 ? 'rgb(246, 248, 250)' : 'rgb(230, 248, 250)',
    });
  }
  const doc = {
    defaultView: {
      getComputedStyle: (el) => ({ backgroundColor: el.bgColor ?? 'rgba(0, 0, 0, 0)' }),
    },
  };
  assert.equal(detectNativeStripes(doc, group), true,
    'alternation at the documented threshold must be marked');
});

test('hidden rows are skipped before sampling', async () => {
  // Hidden rows are excluded from the visible group, so they never enter
  // the detector's samples. Hiding a LAST row keeps the visible alternation
  // intact; hiding a middle row shifts visible parity and can legitimately
  // drop the marker until the filter is cleared (documented limitation:
  // detection mirrors the engine's visible-position parity).
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
  ]);
  table.ownRows[5].hidden = true;
  await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), 'true',
    'a hidden row must not break detection');
  assert.deepEqual(parityOf(table), ['odd', 'even', 'odd', 'even', 'odd', null]);
});

test('sample cap is 8 rows per tbody', async () => {
  // Rows 8-11 carry a third color that would defeat detection if sampled.
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(0, 255, 0)',     'rgb(0, 255, 0)',
    'rgb(0, 255, 0)',     'rgb(0, 255, 0)',
  ]);
  await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), 'true',
    'only the first 8 visible rows may be sampled');
});

test('theme change re-detects: marker removed when striping becomes uniform', async () => {
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
  ]);
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), 'true');

  // Simulate a live theme flip to a uniform surface.
  for (const row of table.ownRows) {
    row.bgColor = 'rgb(246, 248, 250)';
  }
  env.mod.scheduleSurfaceRefresh();
  await settle();
  assert.equal(nativeMarker(table.tbodies[0]), null,
    'the marker must be removed once the table is no longer striped');

  // Flip back to alternating striping.
  for (let i = 0; i < table.ownRows.length; i += 1) {
    table.ownRows[i].bgColor = i % 2 === 0 ? 'rgb(255, 255, 255)' : 'rgb(234, 238, 242)';
  }
  env.mod.scheduleSurfaceRefresh();
  await settle();
  assert.equal(nativeMarker(table.tbodies[0]), 'true',
    'the marker must be re-added when striping returns');
});

test('disabling clears native-stripes markers', async () => {
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
  ]);
  const env = await loadContentScript(undefined, { tables: [table] });
  assert.equal(nativeMarker(table.tbodies[0]), 'true');

  env.syncResult = { globalEnabled: false };
  fireChange(env, { [STORAGE_KEY]: { newValue: { globalEnabled: false } } }, 'sync');
  await flush();

  assert.equal(nativeMarker(table.tbodies[0]), null,
    'teardown must strip the native-stripes marker');
  assert.deepEqual(parityOf(table), [null, null, null, null, null, null]);
});

test('the native marker is not in the parity observer attribute filter', async () => {
  // No self-trigger loop: writing/removing data-zs-native-stripes must not
  // schedule a parity recompute.
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
  ]);
  const env = await loadContentScript(undefined, { tables: [table] });
  const observer = tableObserver(env, table);
  assert.ok(!observer.options.attributeFilter.includes(NATIVE_ATTR),
    'the marker attribute must not be observed');
  const before = table.rowQueries.length;
  observer.fire([{ type: 'attributes', attributeName: NATIVE_ATTR, target: table.tbodies[0] }]);
  await settle();
  assert.equal(table.rowQueries.length, before,
    'a marker write must not schedule a recompute');
});

test('the marker lives on the tbody, never on rows, table, or cells', async () => {
  const table = makeNativeTable([
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
    'rgb(255, 255, 255)', 'rgb(234, 238, 242)',
  ]);
  await loadContentScript(undefined, { tables: [table] });
  assert.equal(table.props.get(NATIVE_ATTR), undefined,
    'the marker must not land on the table');
  for (const row of table.ownRows) {
    assert.equal(row.getAttribute(NATIVE_ATTR), null,
      'the marker must not land on rows');
  }
});

test('visibility cache is a WeakMap so removed rows are collectable', () => {
  // Review correction 2: a strong Map keyed by row would pin dynamically
  // removed rows forever. The WeakMap invariant is asserted here because
  // deterministic GC-based verification is not feasible in this suite.
  const mod = require(contentExports());
  assert.ok(mod.parityVisibility instanceof WeakMap,
    'parityVisibility must be a WeakMap');
  assert.ok(!(mod.parityVisibility instanceof Map),
    'parityVisibility must not be a strong-reference Map');
});

test('parseRgb parses rgb() and rgba() forms and rejects junk', () => {
  const { parseRgb } = require(contentExports());
  assert.deepEqual(parseRgb('rgb(12, 34, 56)'), { r: 12, g: 34, b: 56, a: 1 });
  assert.deepEqual(parseRgb('rgba(12, 34, 56, 0.5)'), { r: 12, g: 34, b: 56, a: 0.5 });
  assert.equal(parseRgb('transparent'), null);
  assert.equal(parseRgb(''), null);
  assert.equal(parseRgb(null), null);
});

test('luminance and tint selection follow WCAG polarity', () => {
  const { luminance, tintForLuminance } = require(contentExports());
  assert.ok(luminance({ r: 0, g: 0, b: 0 }) < 0.01);
  assert.ok(luminance({ r: 255, g: 255, b: 255 }) > 0.99);
  assert.equal(tintForLuminance(0.2), 'rgb(255, 255, 255)');
  assert.equal(tintForLuminance(0.8), 'rgb(0, 0, 0)');
});

function contentExports() {
  makeEnv(undefined); // ensure valid globals for the fresh require
  delete require.cache[require.resolve(CONTENT_PATH)];
  return CONTENT_PATH;
}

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
