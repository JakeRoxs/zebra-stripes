'use strict';

/**
 * Runtime-behavior tests for popup.js.
 *
 * popup.js is a classic Chrome popup script loaded after shared/config.js.
 * At load time it runs `init()`: it reads chrome.storage.sync, queries the
 * active tab, populates the form, and wires save handlers. These tests require
 * popup.js in process (so native V8 coverage records it), install isolated
 * Node globals for document/chrome/Blob/URL/window before each require, and
 * assert on observable state: the fake form elements and the fake storage
 * writes.
 *
 * Slider input is coalesced: each event queues the latest form state and arms
 * a short debounce; a single worker persists the newest queued state and
 * skips identical snapshots. Storage failures surface through
 * chrome.runtime.lastError and must reject, not silently succeed.
 *
 * No third-party dependencies and no DOM implementation: the globals are
 * hand-rolled fakes, which keeps the suite deterministic and dependency-free.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const POPUP_PATH = path.join(ROOT, 'popup.js');
const CONFIG_PATH = path.join(ROOT, 'shared', 'config.js');

const STORAGE_KEY = 'zsConfigV1';
const INIT_ERROR_PREFIX = 'Zebra Stripes popup: failed to initialize';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Fake element with the properties popup.js touches. */
function makeElement(id, props = {}) {
  return {
    id,
    checked: false,
    value: '',
    disabled: false,
    textContent: '',
    files: null,
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    dispatch(type, event = {}) {
      const results = [];
      for (const fn of this.listeners[type] || []) {
        results.push(fn(event));
      }
      return Promise.all(results);
    },
    click() {
      this.dispatch('click');
    },
    remove() {
      this.removed = true;
    },
    dataset: {},
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    style: {
      properties: {},
      setProperty(name, value) {
        this.properties[name] = String(value);
      },
      getPropertyValue(name) {
        return this.properties[name] ?? '';
      },
    },
    ...props,
  };
}

/**
 * Build the isolated fake environment popup.js needs and install it on
 * globalThis. Returns a handle so tests can inspect reads, writes, and
 * dispatched events.
 */
function makeEnv(storedConfig, opts = {}) {
  const ids = [
    'globalEnabled', 'siteActive', 'defaultEven', 'defaultHover',
    'defaultEvenValue', 'defaultHoverValue', 'siteEnabled', 'siteEven',
    'siteHover', 'siteEvenValue', 'siteHoverValue', 'defaultOutline',
    'siteOutline', 'defaultHoverHint', 'siteHoverHint', 'siteLabel', 'preview',
    'previewStatus', 'toggleSite', 'resetSite', 'exportConfig', 'importConfig',
    'importFile', 'resetAll', 'status',
  ];
  const elements = new Map();
  for (const id of ids) {
    elements.set(id, makeElement(id));
  }
  // Match the initial HTML state for checkboxes that start checked.
  for (const id of ['globalEnabled', 'defaultOutline', 'siteOutline']) {
    elements.get(id).checked = true;
  }

  const env = {
    elements,
    getEl(id) {
      return elements.get(id);
    },
    getCalls: [],
    setCalls: [],
    syncResult: storedConfig,
    throwOnGet: Boolean(opts.throwOnGet),
    failGet: Boolean(opts.failGet),
    failSet: Boolean(opts.failSet),
    lastError: opts.lastError ?? null,
    gateGetRemaining: opts.gateGet ?? 0,
    gateSetRemaining: opts.gateSet ?? 0,
    gatedGets: [],
    gatedSets: [],
    windowListeners: {},
    documentListeners: {},
    hidden: false,
    tabUrl: 'tabUrl' in opts ? opts.tabUrl : 'https://github.com/some/repo',
    consoleErrors: [],
  };

  globalThis.ZSConfig = require(CONFIG_PATH);

  // Mirrors chrome.runtime.lastError semantics: populated for the duration of
  // the callback and cleared when it returns. popup.js must read it inside the
  // callback, not after the promise settles.
  function runSyncCb(cb, args, failed) {
    chrome.runtime.lastError = failed ? { message: env.lastError ?? 'storage error' } : null;
    try {
      cb(...args);
    } finally {
      chrome.runtime.lastError = null;
    }
  }

  globalThis.document = {
    getElementById(id) {
      return elements.get(id) ?? null;
    },
    createElement() {
      return makeElement('anchor', { href: '', download: '', removed: false });
    },
    body: {
      appendChild(node) {
        env.lastAppended = node;
      },
    },
    get hidden() {
      return env.hidden;
    },
    addEventListener(type, fn) {
      (env.documentListeners[type] ||= []).push(fn);
    },
  };

  globalThis.chrome = {
    storage: {
      sync: {
        get(keys, cb) {
          env.getCalls.push(keys);
          if (env.throwOnGet) {
            throw new Error('storage read failed');
          }
          if (env.gateGetRemaining > 0) {
            env.gateGetRemaining -= 1;
            env.gatedGets.push({ keys, cb });
            return;
          }
          runSyncCb(cb, [{ [STORAGE_KEY]: env.syncResult }], env.failGet);
        },
        set(value, cb) {
          env.setCalls.push(value);
          if (env.gateSetRemaining > 0) {
            env.gateSetRemaining -= 1;
            env.gatedSets.push({ value, cb });
            return;
          }
          runSyncCb(cb, [], env.failSet);
        },
      },
    },
    runtime: { lastError: null },
    tabs: {
      query(query, cb) {
        env.lastQuery = query;
        cb(env.tabUrl ? [{ url: env.tabUrl }] : []);
      },
    },
  };

  globalThis.window = {
    addEventListener(type, fn) {
      (env.windowListeners[type] ||= []).push(fn);
    },
  };

  /** Invoke gated storage callbacks popup.js is currently waiting on. */
  env.releaseGets = () => {
    const pending = env.gatedGets.splice(0);
    for (const { cb } of pending) {
      runSyncCb(cb, [{ [STORAGE_KEY]: env.syncResult }], env.failGet);
    }
    return pending.length;
  };

  env.releaseSets = () => {
    const pending = env.gatedSets.splice(0);
    for (const { cb } of pending) {
      runSyncCb(cb, [], env.failSet);
    }
    return pending.length;
  };

  globalThis.Blob = class Blob {
    constructor(parts, options = {}) {
      this.parts = parts;
      this.type = options.type;
    }
  };

  globalThis.URL = class URL {
    static createObjectURL(blob) {
      env.lastBlob = blob;
      return 'blob:fake';
    }
    static revokeObjectURL() {}
    constructor(input) {
      // Minimal URL parse: enough for getCurrentHost's protocol/hostname
      // check. Invalid input throws, matching the real URL constructor.
      const match = /^([a-z]+):\/\/([^/?#]*)/i.exec(String(input));
      if (!match) {
        throw new TypeError(`Invalid URL: ${input}`);
      }
      this.protocol = `${match[1]}:`;
      this.hostname = match[2].split('/')[0];
    }
  };

  return env;
}

/** Capture console.error into the env handle; restored by the after hook. */
const originalConsoleError = console.error;
let capturedEnv = null;
console.error = (...args) => {
  if (capturedEnv) {
    capturedEnv.consoleErrors.push(args);
  }
};
after(() => {
  console.error = originalConsoleError;
});

/**
 * Require popup.js fresh with isolated globals installed. popup.js runs its
 * top-level init() on require, so flush microtasks before returning.
 */
async function loadPopup(storedConfig, opts = {}) {
  const env = makeEnv(storedConfig, opts);
  capturedEnv = env;
  delete require.cache[require.resolve(POPUP_PATH)];
  require(POPUP_PATH);
  await flush();
  return env;
}

/** Drain the microtask/setImmediate queues so async init settles. */
async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Fire an event on a fake element (awaiting the async handler). */
async function fire(env, id, type, event = {}) {
  await env.getEl(id).dispatch(type, event);
  await settleSave(env);
}

/**
 * Drain the save debounce so assertions see the write the input queued.
 * popup.js coalesces rapid input into one persisted write; without this the
 * assertions would race the debounce timer.
 */
async function settleSave(env) {
  const { flushPendingSave } = require(POPUP_PATH);
  await flushPendingSave();
  await flush();
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

test('init reads storage once and populates the form from stored config', async () => {
  const env = await loadPopup({
    globalEnabled: false,
    default: { evenMix: 20, hoverMix: 24, hoverOutline: false },
    sites: { 'github.com': { enabled: true, evenMix: 12 } },
  });

  assert.deepEqual(env.getCalls, [[STORAGE_KEY]]);
  assert.equal(env.getEl('globalEnabled').checked, false);
  assert.equal(env.getEl('defaultEven').value, '20');
  assert.equal(env.getEl('defaultHover').value, '24');
  assert.equal(env.getEl('defaultOutline').checked, false);
  assert.equal(env.getEl('defaultEvenValue').textContent, '20');
  assert.equal(env.getEl('defaultHoverValue').textContent, '24');
  assert.equal(env.getEl('siteLabel').textContent, 'Current host: github.com (exact override)');
  assert.equal(env.getEl('siteEnabled').checked, true);
  assert.equal(env.getEl('siteActive').checked, true);
  assert.equal(env.getEl('siteEven').value, '12');
  assert.equal(env.getEl('siteEnabled').disabled, false);
  assert.equal(env.getEl('resetSite').disabled, false);
});

test('init applies defaults when storage is empty', async () => {
  const env = await loadPopup(undefined);

  assert.equal(env.getEl('globalEnabled').checked, true);
  assert.equal(env.getEl('defaultEven').value, '8');
  assert.equal(env.getEl('defaultHover').value, '16');
  assert.equal(env.getEl('defaultOutline').checked, true);
  assert.equal(
    env.getEl('siteLabel').textContent,
    'Current host: github.com (no override, using default settings)',
  );
});

test('init disables site controls when the active tab has no http(s) URL', async () => {
  const env = await loadPopup(undefined, { tabUrl: 'chrome://newtab/' });

  assert.equal(env.getEl('siteLabel').textContent, 'Current host: unavailable');
  assert.equal(env.getEl('siteEnabled').disabled, true);
  assert.equal(env.getEl('resetSite').disabled, true);
  assert.equal(env.getEl('siteActive').checked, true);
});

test('init disables site controls when the tab query returns nothing', async () => {
  const env = await loadPopup(undefined, { tabUrl: null });

  assert.equal(env.getEl('siteLabel').textContent, 'Current host: unavailable');
  assert.equal(env.getEl('siteEnabled').disabled, true);
});

test('a failed storage read logs a diagnostic and shows the failure status', async () => {
  const env = await loadPopup(undefined, { throwOnGet: true });

  assert.equal(env.consoleErrors.length, 1);
  assert.equal(env.consoleErrors[0][0], INIT_ERROR_PREFIX);
  assert.equal(env.consoleErrors[0][1].message, 'storage read failed');
  assert.equal(env.getEl('status').textContent, 'Settings failed to load');
});

// ---------------------------------------------------------------------------
// Input updates and debounced save
// ---------------------------------------------------------------------------

test('changing the default even mix saves the normalized config', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('defaultEven');
  el.value = '15';

  await fire(env, 'defaultEven', 'input');

  assert.equal(env.getEl('defaultEvenValue').textContent, '15');
  assert.equal(env.getEl('status').textContent, 'Saved');
  assert.equal(env.setCalls.length, 1);
  assert.deepEqual(env.setCalls[0], {
    [STORAGE_KEY]: {
      globalEnabled: true,
      default: { evenMix: 15, hoverMix: 19, hoverOutline: true },
      sites: {},
    },
  });
});

test('clamped input values are normalized before saving', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('defaultEven');
  el.value = '99'; // above the 0-30 range

  await fire(env, 'defaultEven', 'input');

  assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 30);
  assert.equal(env.setCalls[0][STORAGE_KEY].default.hoverMix, 34);
});

test('toggling the global checkbox saves with globalEnabled false', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('globalEnabled');
  el.checked = false;

  await fire(env, 'globalEnabled', 'change');

  assert.equal(env.setCalls[0][STORAGE_KEY].globalEnabled, false);
  assert.equal(env.getEl('status').textContent, 'Saved');
});

// ---------------------------------------------------------------------------
// Hover range floor
//
// The runtime never applies a hover tint weaker than evenMix + 4, so the
// native range `min` must track that floor. Otherwise a drag below the floor
// is silently clamped on the next debounced save and the thumb snaps back
// under the user's finger.
// ---------------------------------------------------------------------------

test('the default hover range min tracks the even mix floor', async () => {
  const env = await loadPopup(undefined);

  assert.equal(env.getEl('defaultHover').min, '12');
  assert.equal(env.getEl('defaultHoverHint').textContent,
    'Hover tint floor: 12% (even-row tint plus 4 percentage points).');
});

test('the per-site hover range min tracks the site even mix floor', async () => {
  const env = await loadPopup({
    sites: { 'github.com': { enabled: true, evenMix: 20, hoverMix: 24 } },
  });

  assert.equal(env.getEl('siteEven').value, '20');
  assert.equal(env.getEl('siteHover').min, '24');
  assert.equal(env.getEl('siteHoverHint').textContent,
    'Hover tint floor: 24% (even-row tint plus 4 percentage points).');
});

test('raising the even mix raises the hover floor and clamps the value', async () => {
  const env = await loadPopup(undefined);
  const even = env.getEl('defaultEven');
  const hover = env.getEl('defaultHover');

  even.value = '20';
  await fire(env, 'defaultEven', 'input');

  assert.equal(hover.min, '24');
  assert.equal(hover.value, '24', 'a value below the new floor is clamped');
  assert.equal(env.getEl('defaultHoverValue').textContent, '24');
  assert.equal(env.setCalls.at(-1)[STORAGE_KEY].default.hoverMix, 24);
});

test('lowering the even mix lowers the hover floor without moving the value', async () => {
  const env = await loadPopup({ default: { evenMix: 20, hoverMix: 30 } });
  const even = env.getEl('defaultEven');
  const hover = env.getEl('defaultHover');

  even.value = '10';
  await fire(env, 'defaultEven', 'input');

  assert.equal(hover.min, '14');
  assert.equal(hover.value, '30', 'the user value is above the floor and stays put');
});

test('the hover floor is clamped to the 0-40 range at both ends', async () => {
  const env = await loadPopup(undefined);
  const even = env.getEl('defaultEven');
  const hover = env.getEl('defaultHover');

  even.value = '0';
  await fire(env, 'defaultEven', 'input');
  assert.equal(hover.min, '4');

  even.value = '99';
  await fire(env, 'defaultEven', 'input');
  assert.equal(hover.min, '34');
  assert.equal(env.setCalls.at(-1)[STORAGE_KEY].default.evenMix, 30);
  assert.equal(env.setCalls.at(-1)[STORAGE_KEY].default.hoverMix, 34);
  assert.equal(env.getEl('defaultEvenValue').textContent, '30',
    'the reflected save normalizes the out-of-range even mix');
});

test('an inherited override sets the site hover floor from the parent preset', async () => {
  const env = await loadPopup(
    { sites: { 'github.com': { enabled: true, evenMix: 25, hoverMix: 29 } } },
    { tabUrl: 'https://sub.github.com/' },
  );

  assert.equal(env.getEl('siteEnabled').checked, false, 'inherited is display-only');
  assert.equal(env.getEl('siteEven').value, '25');
  assert.equal(env.getEl('siteHover').value, '29');
  assert.equal(env.getEl('siteHover').min, '29');
});

test('a disabled site override still shows the resolved hover floor', async () => {
  const env = await loadPopup({
    sites: { 'github.com': { enabled: true, evenMix: 20, hoverMix: 24 } },
  });

  env.getEl('siteEnabled').checked = false;
  await fire(env, 'siteEnabled', 'change');

  assert.equal(env.getEl('siteHover').disabled, true);
  assert.equal(env.getEl('siteHover').min, '12', 'falls back to the default preset floor');
  assert.equal(env.getEl('siteHover').value, '16');
});

test('the hover floor updates synchronously, before the debounced save', async () => {
  const env = await loadPopup(undefined);
  const even = env.getEl('defaultEven');
  const hover = env.getEl('defaultHover');

  even.value = '15';
  dispatchRaw(env, 'defaultEven', 'input');

  assert.equal(env.setCalls.length, 0, 'no write yet');
  assert.equal(hover.min, '19');
  assert.equal(hover.value, '19', 'clamped on the input event, not after the save');
  assert.equal(env.getEl('defaultHoverValue').textContent, '19');

  await settleSave(env);
});

test('a drag below the floor does not snap back after the save reflects', async () => {
  const env = await loadPopup(undefined);
  const hover = env.getEl('defaultHover');

  // User drags to 5; the floor is 12, so the form clamps to 12 immediately.
  hover.value = '5';
  dispatchRaw(env, 'defaultHover', 'input');
  assert.equal(hover.value, '12');

  await settleSave(env);

  assert.equal(env.setCalls.length, 1);
  assert.equal(env.setCalls[0][STORAGE_KEY].default.hoverMix, 12);
  assert.equal(hover.value, '12', 'the reflected save matches the already-clamped form');

  // The user resumes dragging to 3, still below the floor. The reflected save
  // must not rewrite the thumb a second time.
  hover.value = '3';
  dispatchRaw(env, 'defaultHover', 'input');
  assert.equal(hover.value, '12');
  await settleSave(env);

  assert.equal(env.setCalls.length, 1, 'identical floored snapshot is not re-written');
  assert.equal(hover.value, '12', 'no snapback write after the async save');
});

test('reset all restores the default hover floor and hint', async () => {
  const env = await loadPopup({ default: { evenMix: 25, hoverMix: 29 } });
  const hover = env.getEl('defaultHover');
  let value = hover.value;
  // Emulate the native range setter's immediate clamp against the current min.
  Object.defineProperty(hover, 'value', {
    get: () => value,
    set(next) { value = String(Math.max(Number(next), Number(hover.min))); },
  });

  env.getEl('resetAll').click();
  await flush();

  assert.equal(hover.min, '12');
  assert.equal(hover.value, '16', 'the previous minimum must not clamp the reset value');
  assert.equal(env.getEl('defaultHoverHint').textContent,
    'Hover tint floor: 12% (even-row tint plus 4 percentage points).');
  assert.equal(env.getEl('siteHover').min, '12');
});

test('importing a config updates the hover floors', async () => {
  const env = await loadPopup(undefined);

  env.getEl('importFile').files = [{
    text: async () => JSON.stringify({
      globalEnabled: true,
      default: { evenMix: 18, hoverMix: 22 },
      sites: {},
    }),
  }];
  await fire(env, 'importFile', 'change');

  assert.equal(env.getEl('defaultEven').value, '18');
  assert.equal(env.getEl('defaultHover').min, '22');
  assert.equal(env.getEl('defaultHover').value, '22');
  assert.equal(env.getEl('defaultHoverHint').textContent,
    'Hover tint floor: 22% (even-row tint plus 4 percentage points).');
});

test('the one-click site toggle reseeds the hover floor from its preset', async () => {
  const env = await loadPopup({
    sites: { 'github.com': { enabled: true, evenMix: 25, hoverMix: 29 } },
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  assert.equal(env.getEl('siteEven').value, '25');
  assert.equal(env.getEl('siteHover').value, '29');
  assert.equal(env.getEl('siteHover').min, '29');
});

test('setStatus schedules a timer that clears the status after 900ms', async () => {
  const env = await loadPopup(undefined);
  const { scheduleStatusClear, setStatus } = require(POPUP_PATH);
  const mock = require('node:test').mock;

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const els = { status: env.getEl('status') };
    setStatus(els, 'Temporary');
    assert.equal(els.status.textContent, 'Temporary');

    // Re-scheduling clears the previous timer; only the latest survives.
    setStatus(els, 'Latest');
    mock.timers.tick(899);
    assert.equal(els.status.textContent, 'Latest');
    mock.timers.tick(1);
    assert.equal(els.status.textContent, '');

    // scheduleStatusClear is idempotent and safe to call directly.
    scheduleStatusClear(els);
    mock.timers.tick(900);
    assert.equal(els.status.textContent, '');
  } finally {
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------------------
// Site override toggles
// ---------------------------------------------------------------------------

test('enabling a site override writes the host override', async () => {
  const env = await loadPopup(undefined);
  const siteEnabled = env.getEl('siteEnabled');
  siteEnabled.checked = true;
  const siteEven = env.getEl('siteEven');
  siteEven.value = '25';

  await fire(env, 'siteEnabled', 'change');

  assert.deepEqual(env.setCalls.at(-1), {
    [STORAGE_KEY]: {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16, hoverOutline: true },
      sites: { 'github.com': { enabled: true, evenMix: 25, hoverMix: 29, hoverOutline: true } },
    },
  });
});

test('disabling a site override deletes the host entry', async () => {
  const env = await loadPopup({
    sites: { 'github.com': { enabled: true, evenMix: 25 } },
  });
  const siteEnabled = env.getEl('siteEnabled');
  siteEnabled.checked = false;

  await fire(env, 'siteEnabled', 'change');

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.deepEqual(saved.sites, {});
});

test('unchecking siteActive saves the override with enabled false', async () => {
  const env = await loadPopup({
    sites: { 'github.com': { enabled: true } },
  });
  const siteActive = env.getEl('siteActive');
  siteActive.checked = false;

  await fire(env, 'siteActive', 'change');

  assert.equal(env.setCalls.at(-1)[STORAGE_KEY].sites['github.com'].enabled, false);
});

test('site controls stay disabled when there is no host override context', async () => {
  const env = await loadPopup(undefined, { tabUrl: 'chrome://newtab/' });
  const { refreshSiteUiState } = require(POPUP_PATH);

  // Without a host, siteEnabled must stay disabled even if checked.
  const els = {
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
  };
  els.siteEnabled.checked = true;
  refreshSiteUiState(els);
  assert.equal(els.siteEnabled.disabled, true);
  assert.equal(els.siteActive.disabled, true);
  assert.equal(els.siteEven.disabled, true);
});

// ---------------------------------------------------------------------------
// Reset buttons
// ---------------------------------------------------------------------------

test('resetSite deletes only the current host override', async () => {
  const env = await loadPopup({
    sites: {
      'github.com': { enabled: true, evenMix: 25 },
      'example.com': { enabled: true, evenMix: 10 },
    },
  });
  env.getEl('resetSite').click();
  await flush();

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.deepEqual(Object.keys(saved.sites), ['example.com']);
  assert.equal(env.getEl('status').textContent, 'Reset this site to default');
});

test('resetSite without a host shows an informational status and does not write', async () => {
  const env = await loadPopup(undefined, { tabUrl: 'chrome://newtab/' });
  env.getEl('resetSite').click();
  await flush();

  assert.equal(env.getEl('status').textContent, 'No site override available here');
  assert.equal(env.setCalls.length, 0);
});

test('resetAll writes the factory default config', async () => {
  const env = await loadPopup({
    globalEnabled: false,
    default: { evenMix: 30, hoverMix: 40 },
    sites: { 'github.com': { enabled: true } },
  });
  env.getEl('resetAll').click();
  await flush();

  assert.deepEqual(env.setCalls.at(-1), {
    [STORAGE_KEY]: {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16, hoverOutline: true },
      sites: {},
    },
  });
  assert.equal(env.getEl('status').textContent, 'Reset all settings');
  assert.equal(env.getEl('globalEnabled').checked, true);
});

test('resetAll runs after a queued slider edit and its value remains reset', async () => {
  const env = await loadPopup(undefined);
  const slider = env.getEl('defaultEven');
  slider.value = '23';
  dispatchRaw(env, 'defaultEven', 'input');

  // Reset is the later user action; it must not be overwritten when the
  // slider debounce would otherwise fire after resetAll's storage write.
  env.getEl('resetAll').click();
  await flush();
  await settleSave(env);

  assert.equal(env.setCalls.length, 2);
  assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 23);
  assert.equal(env.setCalls[1][STORAGE_KEY].default.evenMix, 8);
  assert.equal(env.getEl('defaultEven').value, '8');
});

// ---------------------------------------------------------------------------
// One-click current-site toggle (todo 011)
//
// A single accessible button disables/re-enables Zebra Stripes for the
// current host by writing the current-host site override. It must never
// touch globalEnabled, the default preset, or any other host.
// ---------------------------------------------------------------------------

test('the toggle button is disabled when the tab has no http(s) host and never writes', async () => {
  const env = await loadPopup(undefined, { tabUrl: 'chrome://newtab/' });

  assert.equal(env.getEl('toggleSite').disabled, true);
  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  assert.equal(env.setCalls.length, 0, 'unavailable tab must not create an override');
  assert.equal(env.getEl('siteEnabled').disabled, true);
});

test('the toggle label tracks local site settings independently of the global gate', async () => {
  // No override, global on: site is effectively active -> offer "Turn off".
  const active = await loadPopup(undefined);
  assert.equal(active.getEl('toggleSite').textContent, 'Turn off for this site');

  // No override follows the site's default local state even when the global
  // gate is off; the button still edits the per-site setting only.
  const off = await loadPopup({ globalEnabled: false });
  assert.equal(off.getEl('toggleSite').textContent, 'Turn off for this site');

  // Existing disabled override with global on -> still "Turn on".
  const disabledOverride = await loadPopup({
    sites: { 'github.com': { enabled: false, evenMix: 20 } },
  });
  assert.equal(disabledOverride.getEl('toggleSite').textContent, 'Turn on for this site');

  // The site's local state is still labeled correctly under global-off.
  const globallyOffDisabledOverride = await loadPopup({
    globalEnabled: false,
    sites: { 'github.com': { enabled: false, evenMix: 20 } },
  });
  assert.equal(globallyOffDisabledOverride.getEl('toggleSite').textContent, 'Turn on for this site');
});

test('disabling from no override seeds the current-host override from the displayed effective settings', async () => {
  const env = await loadPopup({
    default: { evenMix: 12, hoverMix: 18, hoverOutline: false },
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  assert.deepEqual(env.setCalls.at(-1), {
    [STORAGE_KEY]: {
      globalEnabled: true,
      default: { evenMix: 12, hoverMix: 18, hoverOutline: false },
      sites: {
        'github.com': { enabled: false, evenMix: 12, hoverMix: 18, hoverOutline: false },
      },
    },
  });
  assert.equal(env.getEl('status').textContent, 'Saved');
  assert.equal(env.getEl('toggleSite').textContent, 'Turn on for this site');
});

test('disabling with an existing override preserves its mix values', async () => {
  const env = await loadPopup({
    sites: { 'github.com': { enabled: true, evenMix: 25, hoverMix: 30, hoverOutline: false } },
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.deepEqual(saved.sites['github.com'], {
    enabled: false,
    evenMix: 25,
    hoverMix: 30,
    hoverOutline: false,
  });
  assert.equal(saved.globalEnabled, true);
});

test('re-enabling a disabled override flips enabled back without changing mix values', async () => {
  const env = await loadPopup({
    sites: { 'github.com': { enabled: false, evenMix: 25, hoverMix: 30, hoverOutline: false } },
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.deepEqual(saved.sites['github.com'], {
    enabled: true,
    evenMix: 25,
    hoverMix: 30,
    hoverOutline: false,
  });
  assert.equal(env.getEl('toggleSite').textContent, 'Turn off for this site');
});

test('the toggle does not modify globalEnabled, the default preset, or other hosts', async () => {
  const env = await loadPopup({
    globalEnabled: true,
    default: { evenMix: 9, hoverMix: 13 },
    sites: {
      'github.com': { enabled: true, evenMix: 25 },
      'example.com': { enabled: true, evenMix: 10 },
    },
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.equal(saved.globalEnabled, true);
  assert.deepEqual(saved.default, { evenMix: 9, hoverMix: 13, hoverOutline: true });
  assert.deepEqual(saved.sites['example.com'], { enabled: true, evenMix: 10, hoverMix: 16, hoverOutline: true });
  assert.deepEqual(Object.keys(saved.sites).sort(), ['example.com', 'github.com']);
});

test('with globalEnabled off the toggle can disable the host without turning global styling on', async () => {
  const env = await loadPopup({
    globalEnabled: false,
    default: { evenMix: 12, hoverMix: 18 },
    sites: {},
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.equal(saved.globalEnabled, false, 'globalEnabled must not change');
  assert.equal(saved.sites['github.com'].enabled, false, 'one click disables this host locally');
  assert.deepEqual(saved.sites['github.com'], {
    enabled: false,
    evenMix: 12,
    hoverMix: 18,
    hoverOutline: true,
  });
  assert.equal(env.getEl('globalEnabled').checked, false);
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
  assert.equal(env.getEl('previewStatus').textContent, 'Zebra Stripes is off');
  assert.equal(env.getEl('toggleSite').textContent, 'Turn on for this site');
});

test('with globalEnabled off the toggle can re-enable a local override without global styling', async () => {
  const env = await loadPopup({
    globalEnabled: false,
    sites: { 'github.com': { enabled: false, evenMix: 25, hoverMix: 30, hoverOutline: false } },
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.equal(saved.globalEnabled, false, 'globalEnabled must remain off');
  assert.deepEqual(saved.sites['github.com'], {
    enabled: true,
    evenMix: 25,
    hoverMix: 30,
    hoverOutline: false,
  });
  assert.equal(env.getEl('toggleSite').textContent, 'Turn off for this site');
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
});

test('with globalEnabled off an active local override can still be disabled', async () => {
  const env = await loadPopup({
    globalEnabled: false,
    sites: { 'github.com': { enabled: true, evenMix: 25, hoverMix: 30, hoverOutline: false } },
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.equal(saved.globalEnabled, false);
  assert.deepEqual(saved.sites['github.com'], {
    enabled: false,
    evenMix: 25,
    hoverMix: 30,
    hoverOutline: false,
  });
  assert.equal(env.getEl('toggleSite').textContent, 'Turn on for this site');
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
});

test('the toggle updates the preview immediately for disable and re-enable', async () => {
  const env = await loadPopup({
    sites: { 'github.com': { enabled: true, evenMix: 20, hoverMix: 30 } },
  });

  // Disable: preview must go inert with the site-inactive reason.
  env.getEl('toggleSite').click();
  await flush();
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
  assert.equal(env.getEl('previewStatus').textContent, 'Off for github.com');

  // Re-enable: preview must become active again with the preserved mixes.
  env.getEl('toggleSite').click();
  await flush();
  assert.equal(env.getEl('preview').dataset.previewState, 'active');
  assert.equal(env.getEl('previewStatus').textContent, 'Previewing github.com');
  assert.equal(env.getEl('preview').style.properties['--pv-even-mix'], '20%');
  await settleSave(env);
});

test('repeated toggle clicks are deterministic and coalesce into one write', async () => {
  const env = await loadPopup(undefined);
  const { flushPendingSave } = require(POPUP_PATH);

  env.getEl('toggleSite').click();
  env.getEl('toggleSite').click();
  env.getEl('toggleSite').click();
  await flushPendingSave();
  await flush();

  // Three clicks from the same effective state land on the same target:
  // off -> on -> off. One write of the final state, not three.
  assert.equal(env.setCalls.length, 1);
  assert.equal(env.setCalls[0][STORAGE_KEY].sites['github.com'].enabled, false);
  assert.equal(env.getEl('toggleSite').textContent, 'Turn on for this site');
});

test('toggle then reset removes only the current-host override', async () => {
  const env = await loadPopup({
    sites: {
      'github.com': { enabled: true, evenMix: 25 },
      'example.com': { enabled: true, evenMix: 10 },
    },
  });

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);
  env.getEl('resetSite').click();
  await flush();

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.deepEqual(Object.keys(saved.sites), ['example.com']);
  assert.equal(env.getEl('toggleSite').textContent, 'Turn off for this site');
});

// ---------------------------------------------------------------------------
// Inherited site settings (todo 012)
//
// content.js resolves overrides from the exact host through parent-domain
// candidates. The popup must show the same effective preset and source domain,
// and must not silently convert an inherited setting into an exact-host
// override just by displaying it.
// ---------------------------------------------------------------------------

test('an inherited parent override is shown as display-only with its source', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: { 'github.com': { enabled: true, evenMix: 20 } },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  const { resolveSiteState } = require(POPUP_PATH);
  const els = {
    globalEnabled: env.getEl('globalEnabled'),
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
    defaultEven: env.getEl('defaultEven'),
    defaultHover: env.getEl('defaultHover'),
    defaultOutline: env.getEl('defaultOutline'),
  };

  assert.equal(
    env.getEl('siteLabel').textContent,
    'Current host: sub.github.com (inherited from github.com)',
  );
  // Display-only: the user has not deliberately created an exact override.
  assert.equal(env.getEl('siteEnabled').checked, false);
  assert.equal(env.getEl('siteEnabled').disabled, false);
  assert.equal(env.getEl('siteActive').disabled, true);
  assert.equal(env.getEl('siteEven').disabled, true);

  // The form still shows the inherited values, not the popup defaults.
  assert.equal(env.getEl('siteEven').value, '20');
  assert.equal(resolveSiteState(els).source, 'inherited');
  assert.equal(resolveSiteState(els).host, 'github.com');
  assert.equal(env.getEl('previewStatus').textContent, 'Previewing sub.github.com (inherited from github.com)');
});

test('an inherited disabled parent override renders the preview inert', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: { 'github.com': { enabled: false, evenMix: 20 } },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  assert.equal(env.getEl('siteLabel').textContent, 'Current host: sub.github.com (inherited from github.com)');
  assert.equal(env.getEl('siteActive').checked, false);
  assert.equal(env.getEl('siteActive').disabled, true);
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
  assert.equal(env.getEl('previewStatus').textContent, 'Off for sub.github.com (inherited from github.com)');
  assert.equal(env.getEl('toggleSite').textContent, 'Turn on for this site');
});

test('checking the exact override promotes inherited values and refreshes the source label', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: { 'github.com': { enabled: true, evenMix: 20, hoverMix: 24, hoverOutline: false } },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  env.getEl('siteEnabled').checked = true;
  await fire(env, 'siteEnabled', 'change');
  await settleSave(env);

  assert.equal(env.getEl('siteLabel').textContent, 'Current host: sub.github.com (exact override)');
  assert.deepEqual(env.setCalls.at(-1)[STORAGE_KEY].sites['sub.github.com'], {
    enabled: true,
    evenMix: 20,
    hoverMix: 24,
    hoverOutline: false,
  });
});

test('an exact override beats a parent override for the same host', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: {
        'github.com': { enabled: false, evenMix: 5 },
        'sub.github.com': { enabled: true, evenMix: 25 },
      },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  assert.equal(env.getEl('siteLabel').textContent, 'Current host: sub.github.com (exact override)');
  assert.equal(env.getEl('siteEnabled').checked, true);
  assert.equal(env.getEl('siteActive').checked, true);
  assert.equal(env.getEl('siteEven').value, '25');
  assert.equal(env.getEl('previewStatus').textContent, 'Previewing sub.github.com');
});

test('a host with no override of its own falls back to the default preset', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 12, hoverMix: 18 },
      sites: {},
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  assert.equal(
    env.getEl('siteLabel').textContent,
    'Current host: sub.github.com (no override, using default settings)',
  );
  assert.equal(env.getEl('siteEnabled').checked, false);
  assert.equal(env.getEl('siteActive').checked, true);
  assert.equal(env.getEl('siteActive').disabled, true);
  assert.equal(env.getEl('siteEven').value, '12');
  assert.equal(env.getEl('previewStatus').textContent, 'Previewing default settings');
});

test('unchecking the exact override immediately falls back to the parent', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: {
        'github.com': { enabled: true, evenMix: 20 },
        'sub.github.com': { enabled: true, evenMix: 25 },
      },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  assert.equal(env.getEl('siteLabel').textContent, 'Current host: sub.github.com (exact override)');

  const siteEnabled = env.getEl('siteEnabled');
  siteEnabled.checked = false;
  await fire(env, 'siteEnabled', 'change');

  // The exact override is gone; the parent override is now effective and the
  // popup repopulates from the shared resolver.
  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.deepEqual(Object.keys(saved.sites), ['github.com']);
  assert.equal(env.getEl('siteEven').value, '20');
  assert.equal(env.getEl('siteEnabled').checked, false);
  assert.equal(env.getEl('siteActive').disabled, true);
  assert.equal(
    env.getEl('siteLabel').textContent,
    'Current host: sub.github.com (inherited from github.com)',
  );
});

test('reset from an exact override reveals the inherited parent', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: {
        'github.com': { enabled: true, evenMix: 20 },
        'sub.github.com': { enabled: true, evenMix: 25 },
      },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  env.getEl('resetSite').click();
  await flush();

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.deepEqual(Object.keys(saved.sites), ['github.com']);
  assert.equal(env.getEl('status').textContent, 'Reset this site; inheriting from github.com');
  assert.equal(
    env.getEl('siteLabel').textContent,
    'Current host: sub.github.com (inherited from github.com)',
  );
  assert.equal(env.getEl('siteEnabled').checked, false);
  assert.equal(env.getEl('siteEven').value, '20');
});

test('reset with only an inherited override does not write and reports it', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: { 'github.com': { enabled: true, evenMix: 20 } },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  env.getEl('resetSite').click();
  await flush();

  assert.equal(env.setCalls.length, 0, 'no exact override exists to delete');
  assert.equal(env.getEl('status').textContent, 'Already inheriting from github.com');
  assert.equal(env.getEl('siteEnabled').checked, false);
});

test('the toggle promotes an inherited setting into an exact override', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: {
        'github.com': { enabled: false, evenMix: 20, hoverMix: 24, hoverOutline: false },
        'example.com': { enabled: true, evenMix: 10 },
      },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  assert.equal(env.getEl('toggleSite').textContent, 'Turn on for this site');
  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  // Seeded from the displayed inherited preset, with the inverse enabled flag.
  assert.deepEqual(saved.sites['sub.github.com'], {
    enabled: true,
    evenMix: 20,
    hoverMix: 24,
    hoverOutline: false,
  });
  // Only the current host changed.
  assert.deepEqual(saved.sites['github.com'], {
    enabled: false,
    evenMix: 20,
    hoverMix: 24,
    hoverOutline: false,
  });
  assert.deepEqual(saved.sites['example.com'], { enabled: true, evenMix: 10, hoverMix: 16, hoverOutline: true });
  assert.deepEqual(Object.keys(saved.sites).sort(), ['example.com', 'github.com', 'sub.github.com']);
  assert.equal(saved.default.evenMix, 8);
  assert.equal(saved.globalEnabled, true);
  assert.equal(env.getEl('siteLabel').textContent, 'Current host: sub.github.com (exact override)');
});

test('the toggle can turn an inherited-enabled host off', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: { 'github.com': { enabled: true, evenMix: 20 } },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  assert.equal(env.getEl('toggleSite').textContent, 'Turn off for this site');
  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.deepEqual(saved.sites['sub.github.com'], {
    enabled: false,
    evenMix: 20,
    hoverMix: 24,
    hoverOutline: true,
  });
  assert.deepEqual(Object.keys(saved.sites), ['github.com', 'sub.github.com']);
});

test('the toggle works from a host with no override at all', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 12, hoverMix: 18, hoverOutline: false },
      sites: {},
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  assert.deepEqual(env.setCalls.at(-1)[STORAGE_KEY].sites, {
    'sub.github.com': { enabled: false, evenMix: 12, hoverMix: 18, hoverOutline: false },
  });
});

test('global-off keeps the inherited override display-only and the preview off', async () => {
  const env = await loadPopup(
    {
      globalEnabled: false,
      default: { evenMix: 8, hoverMix: 16 },
      sites: { 'github.com': { enabled: false, evenMix: 20 } },
    },
    { tabUrl: 'https://sub.github.com/x' },
  );

  assert.equal(env.getEl('globalEnabled').checked, false);
  assert.equal(env.getEl('siteEnabled').checked, false);
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
  assert.equal(
    env.getEl('previewStatus').textContent,
    'Zebra Stripes is off (inherited from github.com)',
  );

  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.equal(saved.globalEnabled, false, 'globalEnabled must not change');
  assert.deepEqual(saved.sites['sub.github.com'], {
    enabled: true,
    evenMix: 20,
    hoverMix: 24,
    hoverOutline: true,
  });
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
  assert.equal(env.getEl('toggleSite').textContent, 'Turn off for this site');
});

test('the unavailable-tab path is unchanged by inherited resolution', async () => {
  const env = await loadPopup(
    {
      globalEnabled: true,
      default: { evenMix: 9, hoverMix: 14 },
      sites: { 'github.com': { enabled: true, evenMix: 30 } },
    },
    { tabUrl: 'chrome://newtab/' },
  );

  assert.equal(env.getEl('siteLabel').textContent, 'Current host: unavailable');
  assert.equal(env.getEl('siteEnabled').disabled, true);
  assert.equal(env.getEl('resetSite').disabled, true);
  assert.equal(env.getEl('toggleSite').disabled, true);
  assert.equal(env.getEl('previewStatus').textContent, 'Previewing default settings');
  assert.equal(env.getEl('preview').style.properties['--pv-even-mix'], '9%');

  env.getEl('resetSite').click();
  env.getEl('toggleSite').click();
  await flush();
  await settleSave(env);
  assert.equal(env.setCalls.length, 0, 'unavailable tab must not write');
});

test('popup resolution matches the content script resolution for the same config', async () => {
  const config = {
    globalEnabled: true,
    default: { evenMix: 8, hoverMix: 16, hoverOutline: true },
    sites: { 'github.com': { enabled: false, evenMix: 20 } },
  };
  const env = await loadPopup(config, { tabUrl: 'https://sub.github.com/x' });
  const { resolveSiteState } = require(POPUP_PATH);
  const cfg = require(CONFIG_PATH);

  const els = {
    globalEnabled: env.getEl('globalEnabled'),
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
    defaultEven: env.getEl('defaultEven'),
    defaultHover: env.getEl('defaultHover'),
    defaultOutline: env.getEl('defaultOutline'),
  };

  const state = resolveSiteState(els);
  const shared = cfg.resolveSiteOverride(cfg.normalizeConfig(config), 'sub.github.com');

  assert.equal(state.source, shared.exact ? 'exact' : 'inherited');
  assert.equal(state.host, shared.host);
  assert.equal(state.enabled, shared.override.enabled !== false);
  assert.equal(
    Number(env.getEl('siteEven').value),
    cfg.normalizeSiteOverride(shared.override).evenMix,
  );
  assert.equal(
    /(^|[^a-z0-9.-])github\.com([^a-z0-9.-]|$)/i.test(env.getEl('previewStatus').textContent),
    true,
    'the inherited source domain must be named',
  );
});

// ---------------------------------------------------------------------------
// Export / import
// ---------------------------------------------------------------------------

test('export writes a schema-1 JSON payload and sets the status', async () => {
  const env = await loadPopup({ globalEnabled: false });
  env.getEl('exportConfig').click();
  await flush();

  assert.ok(env.lastBlob, 'a blob must be created');
  assert.equal(env.lastBlob.type, 'application/json');
  const payload = JSON.parse(env.lastBlob.parts[0]);
  assert.equal(payload.schema, 1);
  assert.equal(payload.config.globalEnabled, false);
  assert.ok(payload.exportedAt);
  assert.equal(env.getEl('status').textContent, 'Exported settings');
  assert.equal(env.lastAppended.download.startsWith('zebra-stripes-settings-'), true);
});

test('import of a valid config file writes and repopulates the form', async () => {
  const env = await loadPopup(undefined);
  const file = { text: async () => JSON.stringify({ globalEnabled: false, default: { evenMix: 12 } }) };
  env.getEl('importFile').files = [file];

  await fire(env, 'importFile', 'change');

  assert.deepEqual(env.setCalls.at(-1), {
    [STORAGE_KEY]: {
      globalEnabled: false,
      default: { evenMix: 12, hoverMix: 16, hoverOutline: true },
      sites: {},
    },
  });
  assert.equal(env.getEl('globalEnabled').checked, false);
  assert.equal(env.getEl('status').textContent, 'Imported settings');
});

test('import of a raw config object normalizes it', async () => {
  const env = await loadPopup(undefined);
  // A raw object without a `.config` field goes straight through
  // normalizeConfig; unrecognized preset fields fall back to defaults.
  const file = { text: async () => JSON.stringify({ globalEnabled: false }) };
  env.getEl('importFile').files = [file];

  await fire(env, 'importFile', 'change');

  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.equal(saved.globalEnabled, false);
  assert.equal(saved.default.evenMix, 8);
});

test('import waits for slider edits that arrive while the file is read', async () => {
  const env = await loadPopup(undefined);
  let resolveFileText;
  env.getEl('importFile').files = [{
    text: () => new Promise((resolve) => {
      resolveFileText = resolve;
    }),
  }];

  const importPromise = dispatchRaw(env, 'importFile', 'change');
  await flush();

  env.getEl('defaultEven').value = '21';
  dispatchRaw(env, 'defaultEven', 'input');
  resolveFileText(JSON.stringify({
    globalEnabled: false,
    default: { evenMix: 12, hoverMix: 16 },
  }));

  await importPromise;
  await flush();

  assert.equal(env.setCalls.length, 2);
  assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 21);
  assert.equal(env.setCalls[1][STORAGE_KEY].globalEnabled, false);
  assert.equal(env.setCalls[1][STORAGE_KEY].default.evenMix, 12);
});

test('external import invalidates the previous save snapshot', async () => {
  const env = await loadPopup(undefined);
  const els = {
    globalEnabled: env.getEl('globalEnabled'),
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
    defaultEven: env.getEl('defaultEven'),
    defaultHover: env.getEl('defaultHover'),
    defaultOutline: env.getEl('defaultOutline'),
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
  };

  els.globalEnabled.checked = false;
  els.siteEnabled.checked = true;
  els.siteActive.checked = false;
  els.defaultEven.value = '15';
  els.defaultHover.value = '19';
  els.siteEven.value = '12';
  els.siteHover.value = '16';
  await fire(env, 'globalEnabled', 'change');
  assert.equal(env.setCalls.length, 1);

  env.getEl('importFile').files = [{
    text: async () => JSON.stringify({
      globalEnabled: true,
      default: { evenMix: 8, hoverMix: 16 },
      sites: {},
    }),
  }];
  await fire(env, 'importFile', 'change');
  assert.equal(env.setCalls.length, 2);

  els.globalEnabled.checked = false;
  els.siteEnabled.checked = true;
  els.siteActive.checked = false;
  els.defaultEven.value = '15';
  els.defaultHover.value = '19';
  els.siteEven.value = '12';
  els.siteHover.value = '16';
  await fire(env, 'defaultEven', 'input');

  assert.equal(env.setCalls.length, 3, 'a state saved before import must be writable again after import');
  assert.equal(env.setCalls[2][STORAGE_KEY].default.evenMix, 15);
});

test('a slider edit during an in-flight import write cannot restore the pre-import config', async () => {
  // The verified race: the import's storage write is delayed (gated below) and
  // a slider drag lands during that window. Without the commit lock the stale
  // debounce timer fires after the import write and restores the pre-import
  // globalEnabled, even though the popup shows the imported value.
  const env = await loadPopup({ globalEnabled: true });
  env.gateSetRemaining = 1;

  const file = { text: async () => JSON.stringify({ globalEnabled: false }) };
  env.getEl('importFile').files = [file];

  const importPromise = dispatchRaw(env, 'importFile', 'change');
  await flush();
  assert.equal(env.gatedSets.length, 1, 'the import write is in flight');
  assert.equal(
    globalThis.document.body.inert,
    true,
    'the commit lock must be active while the import write is pending',
  );

  // The user drags a control while the import write is delayed. The form still
  // shows the pre-import state, so this is exactly the stale snapshot that must
  // not reach storage.
  env.getEl('globalEnabled').checked = true;
  env.getEl('defaultEven').value = '23';
  dispatchRaw(env, 'globalEnabled', 'change');
  dispatchRaw(env, 'defaultEven', 'input');
  await flush();

  env.releaseSets();
  await importPromise;
  await flush();
  await settleSave(env);

  assert.equal(
    env.setCalls.length,
    1,
    'the suppressed edit must not produce a second write over the import',
  );
  assert.equal(env.setCalls[0][STORAGE_KEY].globalEnabled, false);
  assert.equal(
    globalThis.document.body.inert,
    false,
    'the commit lock must be released once the import commits',
  );
});

test('a delayed file read cannot start a second commit during reset', async () => {
  const env = await loadPopup(undefined);
  let finishRead;
  env.getEl('importFile').files = [{
    text: () => new Promise(resolve => { finishRead = resolve; }),
  }];
  const importing = dispatchRaw(env, 'importFile', 'change');
  await flush();
  env.gateSetRemaining = 1;
  const resetting = dispatchRaw(env, 'resetAll', 'click');
  await flush();
  finishRead('{"globalEnabled":false}');
  await importing;
  assert.equal(env.setCalls.length, 1);
  assert.equal(document.body.inert, true);
  assert.match(env.getEl('status').textContent, /Try again/);
  env.releaseSets();
  await resetting;
  assert.equal(document.body.inert, false);
});

test('import of invalid JSON shows the failure status without writing', async () => {
  const env = await loadPopup(undefined);
  const file = { text: async () => '{not json' };
  env.getEl('importFile').files = [file];

  await fire(env, 'importFile', 'change');

  assert.equal(env.getEl('status').textContent, 'Import failed: invalid JSON file');
  assert.equal(env.setCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Import validation (todo 002)
//
// Malformed exports must be rejected with an actionable message before any
// storage write, rather than silently normalizing to defaults or NaN.
// ---------------------------------------------------------------------------

/** Import a document from a fake file and return the resulting status text. */
async function importDocument(env, document) {
  env.getEl('importFile').files = [{ text: async () => document }];
  await fire(env, 'importFile', 'change');
  return env.getEl('status').textContent;
}

test('import of a schema-1 export wrapper writes the nested config', async () => {
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({
    schema: 1,
    exportedAt: '2026-12-25T00:00:00.000Z',
    config: {
      globalEnabled: false,
      default: { evenMix: 12, hoverMix: 18, hoverOutline: false },
      sites: { 'example.com': { enabled: true, evenMix: 20 } },
    },
  }));

  assert.equal(status, 'Imported settings');
  assert.deepEqual(env.setCalls.at(-1), {
    [STORAGE_KEY]: {
      globalEnabled: false,
      default: { evenMix: 12, hoverMix: 18, hoverOutline: false },
      sites: { 'example.com': { enabled: true, evenMix: 20, hoverMix: 24, hoverOutline: true } },
    },
  });
});

test('import clamps finite out-of-range mix values instead of rejecting them', async () => {
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({
    globalEnabled: true,
    default: { evenMix: 99, hoverMix: 999 },
    sites: {},
  }));

  assert.equal(status, 'Imported settings');
  assert.deepEqual(env.setCalls.at(-1)[STORAGE_KEY].default, {
    evenMix: 30,
    hoverMix: 40,
    hoverOutline: true,
  });
});

test('import accepts numeric strings for mix values', async () => {
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({
    globalEnabled: true,
    default: { evenMix: '15', hoverMix: '19' },
    sites: {},
  }));

  assert.equal(status, 'Imported settings');
  assert.deepEqual(env.setCalls.at(-1)[STORAGE_KEY].default, {
    evenMix: 15,
    hoverMix: 19,
    hoverOutline: true,
  });
});

test('import rejects nonfinite mix values with an actionable message', async () => {
  for (const bad of ['NaN', 'Infinity', '', '   ', 'abc', null, true]) {
    const env = await loadPopup(undefined);
    const status = await importDocument(env, JSON.stringify({
      globalEnabled: true,
      default: { evenMix: bad },
      sites: {},
    }));

    assert.match(status, /^Import failed: evenMix for default must be a finite number/, `bad value ${String(bad)}`);
    assert.equal(env.setCalls.length, 0, 'no storage write on invalid mix value');
  }
});

test('import rejects a NaN string that would otherwise normalize to 0', async () => {
  // Number('NaN') is NaN and Number('') is 0; both are silently wrong, so
  // validation must catch them before normalizeConfig ever sees them.
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({
    globalEnabled: true,
    default: { evenMix: 'NaN', hoverMix: '' },
    sites: {},
  }));

  assert.match(status, /evenMix for default must be a finite number/);
  assert.equal(env.setCalls.length, 0);
});

test('import rejects invalid site host keys', async () => {
  for (const bad of ['', '   ', 'not a hostname', 'host/name']) {
    const env = await loadPopup(undefined);
    const status = await importDocument(env, JSON.stringify({
      globalEnabled: true,
      default: { evenMix: 8 },
      sites: { [bad]: { enabled: true, evenMix: 10 } },
    }));

    assert.match(status, /site name .* is not a valid hostname/, `bad host ${JSON.stringify(bad)}`);
    assert.equal(env.setCalls.length, 0, 'no storage write on invalid host key');
  }
});

test('import accepts site host keys emitted by URL.hostname', async () => {
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({
    globalEnabled: true,
    default: { evenMix: 8 },
    sites: {
      '[::1]': { enabled: true, evenMix: 20 },
      'example.com.': { enabled: true, evenMix: 21 },
      'my_app.local': { enabled: true, evenMix: 22 },
    },
  }));

  assert.equal(status, 'Imported settings');
  const saved = env.setCalls.at(-1)[STORAGE_KEY];
  assert.equal(saved.sites['[::1]'].evenMix, 20);
  assert.equal(saved.sites['example.com.'].evenMix, 21);
  assert.equal(saved.sites['my_app.local'].evenMix, 22);
});

test('import rejects site keys that collide after case folding', async () => {
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({
    globalEnabled: true,
    default: { evenMix: 8 },
    sites: {
      'Example.COM': { enabled: true },
      'example.com': { enabled: false },
    },
  }));

  assert.match(status, /duplicate site name/);
  assert.equal(env.setCalls.length, 0, 'no storage write on colliding host keys');
});

test('import rejects a malformed site override', async () => {
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({
    globalEnabled: true,
    default: { evenMix: 8 },
    sites: { 'example.com': 'enabled' },
  }));

  assert.match(status, /site override for "example\.com" must be an object/);
  assert.equal(env.setCalls.length, 0);
});

test('import rejects a bad enabled flag on a site override', async () => {
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({
    globalEnabled: true,
    default: { evenMix: 8 },
    sites: { 'example.com': { enabled: 'yes' } },
  }));

  assert.match(status, /enabled for site override for "example\.com" must be true or false/);
  assert.equal(env.setCalls.length, 0);
});

test('import rejects wrong types at the top level', async () => {
  const cases = [
    ['{not json', /^Import failed: invalid JSON file$/],
    ['null', /the file is not a settings object/],
    ['42', /the file is not a settings object/],
    ['"settings"', /the file is not a settings object/],
    ['[]', /the file is not a settings object/],
    [JSON.stringify({ globalEnabled: 'yes' }), /globalEnabled for the config must be true or false/],
    [JSON.stringify({ default: [1, 2] }), /default must be an object/],
    [JSON.stringify({ sites: 'example.com' }), /sites must be an object/],
    [JSON.stringify({ default: { hoverOutline: 'on' } }), /hoverOutline for default must be true or false/],
    [JSON.stringify({ globalEnabled: {} }), /globalEnabled for the config must be true or false/],
  ];

  for (const [document, pattern] of cases) {
    const env = await loadPopup(undefined);
    const status = await importDocument(env, document);

    assert.match(status, pattern, document);
    assert.equal(env.setCalls.length, 0, `no storage write for ${document}`);
  }
});

test('import rejects unsupported export schema versions', async () => {
  for (const schema of [2, 0, '1', null]) {
    const env = await loadPopup(undefined);
    const status = await importDocument(env, JSON.stringify({
      schema,
      config: { globalEnabled: false, default: { evenMix: 12 } },
    }));

    assert.match(status, /unsupported export schema version/, `schema ${String(schema)}`);
    assert.equal(env.setCalls.length, 0, 'no storage write on unsupported schema');
  }
});

test('import of a schema-1 wrapper with no config object is rejected', async () => {
  const env = await loadPopup(undefined);
  const status = await importDocument(env, JSON.stringify({ schema: 1 }));

  assert.match(status, /the export is missing its config object/);
  assert.equal(env.setCalls.length, 0);
});

test('import of a file that cannot be read reports a read failure', async () => {
  const env = await loadPopup(undefined);
  env.getEl('importFile').files = [{ text: async () => { throw new Error('disk offline'); } }];

  await fire(env, 'importFile', 'change');

  assert.equal(env.getEl('status').textContent, 'Import failed: could not read the settings file');
  assert.equal(env.setCalls.length, 0);
});

test('failed imports leave the form and stored settings untouched', async () => {
  const env = await loadPopup({
    globalEnabled: true,
    default: { evenMix: 12, hoverMix: 16, hoverOutline: true },
    sites: {},
  });

  await importDocument(env, JSON.stringify({ globalEnabled: 'yes' }));

  // The form still reflects the previously stored config; nothing repopulated.
  assert.equal(env.getEl('globalEnabled').checked, true);
  assert.equal(env.getEl('defaultEven').value, '12');
  assert.match(env.getEl('status').textContent, /^Import failed: globalEnabled for the config must be true or false/);
});

test('validateImportedConfig rejects a raw config with unknown-typed fields only', () => {
  const { validateImportedConfig, ImportValidationError } = require(POPUP_PATH);

  // Unknown fields are ignored; recognized fields must still be well-typed.
  assert.deepEqual(validateImportedConfig({ unknown: 'x', globalEnabled: true }), { globalEnabled: true });
  assert.throws(
    () => validateImportedConfig({ default: { evenMix: 'nope' } }),
    (error) => error instanceof ImportValidationError && /evenMix for default must be a finite number/.test(error.message),
  );
});

test('validateImportedConfig returns only recognized fields for a valid raw config', () => {
  const { validateImportedConfig } = require(POPUP_PATH);
  assert.deepEqual(validateImportedConfig({
    globalEnabled: false,
    default: { evenMix: 10, hoverMix: 14, hoverOutline: false },
    sites: { 'Example.COM': { enabled: true } },
    legacyField: { anything: true },
  }), {
    globalEnabled: false,
    default: { evenMix: 10, hoverMix: 14, hoverOutline: false },
    sites: { 'Example.COM': { enabled: true } },
  });
});

test('import with no selected file is a no-op', async () => {
  const env = await loadPopup(undefined);
  await fire(env, 'importFile', 'change');
  assert.equal(env.setCalls.length, 0);
  assert.equal(env.getEl('status').textContent, '');
});

// ---------------------------------------------------------------------------
// Coalesced saves: debounce, staleness guard, and popup teardown
// ---------------------------------------------------------------------------

/** Dispatch without awaiting the save debounce (raw event). */
function dispatchRaw(env, id, type, event = {}) {
  return env.getEl(id).dispatch(type, event);
}

test('rapid slider input coalesces into a single write of the latest value', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('defaultEven');

  el.value = '10';
  dispatchRaw(env, 'defaultEven', 'input');
  el.value = '20';
  dispatchRaw(env, 'defaultEven', 'input');
  el.value = '30';
  dispatchRaw(env, 'defaultEven', 'input');

  await settleSave(env);

  assert.equal(env.setCalls.length, 1, 'only the latest queued state is persisted');
  assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 30);
  assert.equal(env.getEl('status').textContent, 'Saved');
});

test('labels update synchronously while the save is still debounced', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('defaultEven');
  el.value = '21';
  dispatchRaw(env, 'defaultEven', 'input');

  // No storage write yet; the label must already reflect the new value.
  assert.equal(env.setCalls.length, 0);
  assert.equal(env.getEl('defaultEvenValue').textContent, '21');

  await settleSave(env);
});

test('an unchanged form state does not trigger another storage write', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('defaultEven');

  el.value = '15';
  dispatchRaw(env, 'defaultEven', 'input');
  await settleSave(env);
  assert.equal(env.setCalls.length, 1);

  dispatchRaw(env, 'defaultEven', 'input');
  await settleSave(env);
  assert.equal(env.setCalls.length, 1, 'identical snapshot must be skipped');
});

test('the save is deferred by the debounce window, then written', async () => {
  const env = await loadPopup(undefined);
  const { SAVE_DEBOUNCE_MS } = require(POPUP_PATH);
  const mock = require('node:test').mock;

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const el = env.getEl('defaultEven');
    el.value = '15';
    dispatchRaw(env, 'defaultEven', 'input');

    mock.timers.tick(SAVE_DEBOUNCE_MS - 1);
    assert.equal(env.setCalls.length, 0, 'no write before the debounce elapses');

    mock.timers.tick(1);
    await flush();
    assert.equal(env.setCalls.length, 1);
    assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 15);
    assert.equal(env.getEl('status').textContent, 'Saved');
  } finally {
    mock.timers.reset();
  }
});

test('a newer edit replaces a stale write still in flight', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('defaultEven');

  // Gate only the save worker's read; init already ran during load.
  env.gateGetRemaining = 1;

  el.value = '10';
  dispatchRaw(env, 'defaultEven', 'input');

  const { flushPendingSave } = require(POPUP_PATH);
  const worker = flushPendingSave();
  await flush();
  assert.equal(env.setCalls.length, 0, 'worker is blocked on the gated read');

  // A newer edit lands while the stale read is pending.
  el.value = '20';
  dispatchRaw(env, 'defaultEven', 'input');

  env.releaseGets();
  await worker;
  await flush();

  assert.equal(env.setCalls.length, 1);
  assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 20, 'stale value must not win');

  // Clear the debounce timer armed by the second edit.
  await settleSave(env);
});

test('tearing down the popup flushes the queued save instead of dropping it', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('defaultEven');
  el.value = '17';
  dispatchRaw(env, 'defaultEven', 'input');

  const handlers = env.windowListeners.pagehide ?? [];
  assert.ok(handlers.length > 0, 'pagehide handler must be registered');
  for (const fn of handlers) fn();
  await flush();

  assert.equal(env.setCalls.length, 1);
  assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 17);
});

test('hiding the popup flushes pending saves', async () => {
  const env = await loadPopup(undefined);
  const el = env.getEl('defaultEven');
  el.value = '19';
  dispatchRaw(env, 'defaultEven', 'input');

  env.hidden = true;
  const handlers = env.documentListeners.visibilitychange ?? [];
  assert.ok(handlers.length > 0, 'visibilitychange handler must be registered on document');
  for (const fn of handlers) fn();
  await flush();

  assert.equal(env.setCalls.length, 1);
  assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 19);
});

test('popup teardown waits for an in-flight save and persists the latest queued value', async () => {
  const env = await loadPopup(undefined);
  env.gateSetRemaining = 1;
  const el = env.getEl('defaultEven');

  el.value = '17';
  dispatchRaw(env, 'defaultEven', 'input');
  const firstFlush = require(POPUP_PATH).flushPendingSave();
  await flush();
  assert.equal(env.gatedSets.length, 1, 'first write is in flight');

  el.value = '23';
  dispatchRaw(env, 'defaultEven', 'input');
  const teardownFlush = require(POPUP_PATH).flushPendingSave();
  let teardownFinished = false;
  teardownFlush.then(() => {
    teardownFinished = true;
  });
  await flush();
  assert.equal(teardownFinished, false, 'teardown waits for the current worker');

  env.releaseSets();
  await Promise.all([firstFlush, teardownFlush]);

  assert.equal(env.setCalls.length, 2);
  assert.equal(env.setCalls[0][STORAGE_KEY].default.evenMix, 17);
  assert.equal(env.setCalls[1][STORAGE_KEY].default.evenMix, 23);
  assert.equal(env.getEl('defaultEven').value, '23');
});

// ---------------------------------------------------------------------------
// Storage failure propagation and recovery
// ---------------------------------------------------------------------------

test('readConfig rejects when chrome.runtime reports a read failure', async () => {
  const env = await loadPopup(undefined);
  const { readConfig } = require(POPUP_PATH);
  env.failGet = true;
  env.lastError = 'quota exceeded';

  await assert.rejects(readConfig(), /quota exceeded/);
});

test('writeConfig rejects when chrome.runtime reports a write failure', async () => {
  const env = await loadPopup(undefined);
  const { writeConfig } = require(POPUP_PATH);
  env.failSet = true;
  env.lastError = 'quota exceeded';

  await assert.rejects(writeConfig({}), /quota exceeded/);
});

test('a failed save shows a failure status, not Saved', async () => {
  const env = await loadPopup(undefined, { failSet: true, lastError: 'quota exceeded' });
  const el = env.getEl('defaultEven');
  el.value = '15';

  await fire(env, 'defaultEven', 'input');

  assert.equal(env.getEl('status').textContent, 'Could not save settings');
  assert.equal(env.setCalls.length, 1);
  assert.equal(env.consoleErrors.length, 1);
  assert.match(env.consoleErrors[0][1].message, /quota exceeded/);
});

test('a failed save retains the user\'s last known form values', async () => {
  const env = await loadPopup(undefined, { failSet: true, lastError: 'quota exceeded' });
  const el = env.getEl('defaultEven');
  el.value = '15';

  await fire(env, 'defaultEven', 'input');

  // The form must not be repopulated from the stale stored config.
  assert.equal(el.value, '15');
  assert.equal(env.getEl('defaultEvenValue').textContent, '15');
});

test('a later successful save recovers and reports Saved again', async () => {
  const env = await loadPopup(undefined, { failSet: true, lastError: 'quota exceeded' });
  const el = env.getEl('defaultEven');

  el.value = '15';
  await fire(env, 'defaultEven', 'input');
  assert.equal(env.getEl('status').textContent, 'Could not save settings');

  env.failSet = false;
  env.lastError = null;
  el.value = '20';
  await fire(env, 'defaultEven', 'input');

  assert.equal(env.getEl('status').textContent, 'Saved');
  assert.equal(env.setCalls.at(-1)[STORAGE_KEY].default.evenMix, 20);
});

test('a failed init read shows the load-failure status', async () => {
  const env = await loadPopup(undefined, { failGet: true, lastError: 'quota exceeded' });

  assert.equal(env.getEl('status').textContent, 'Settings failed to load');
  assert.equal(env.consoleErrors.length, 1);
  assert.match(env.consoleErrors[0][1].message, /quota exceeded/);
});

test('a failed import write reports the storage failure, not the JSON error', async () => {
  const env = await loadPopup(undefined, { failSet: true, lastError: 'quota exceeded' });
  const file = { text: async () => JSON.stringify({ globalEnabled: false }) };
  env.getEl('importFile').files = [file];

  await fire(env, 'importFile', 'change');

  assert.equal(env.getEl('status').textContent, 'Could not save settings');
});

test('a failed reset-all write reports the storage failure', async () => {
  const env = await loadPopup(undefined, { failSet: true, lastError: 'quota exceeded' });
  env.getEl('resetAll').click();
  await flush();

  assert.equal(env.getEl('status').textContent, 'Could not save settings');
});

test('a failed import write releases the commit lock so later edits save again', async () => {
  // The lock is released in `finally`, not only on success: a failed commit
  // must not leave the popup unable to persist anything ever again.
  const env = await loadPopup(undefined, { failSet: true, lastError: 'quota exceeded' });
  const file = { text: async () => JSON.stringify({ globalEnabled: false }) };
  env.getEl('importFile').files = [file];

  await fire(env, 'importFile', 'change');

  assert.equal(env.getEl('status').textContent, 'Could not save settings');
  assert.ok(!globalThis.document.body.inert, 'the failed commit must release the lock');

  env.failSet = false;
  env.lastError = null;
  const el = env.getEl('defaultEven');
  el.value = '15';
  await fire(env, 'defaultEven', 'input');

  assert.equal(env.getEl('status').textContent, 'Saved');
  assert.equal(env.setCalls.at(-1)[STORAGE_KEY].default.evenMix, 15);
});

test('a failed reset-all write releases the commit lock so later edits save again', async () => {
  const env = await loadPopup(undefined, { failSet: true, lastError: 'quota exceeded' });
  env.getEl('resetAll').click();
  await flush();

  assert.equal(env.getEl('status').textContent, 'Could not save settings');
  assert.ok(!globalThis.document.body.inert, 'the failed commit must release the lock');

  env.failSet = false;
  env.lastError = null;
  const el = env.getEl('defaultEven');
  el.value = '12';
  await fire(env, 'defaultEven', 'input');

  assert.equal(env.getEl('status').textContent, 'Saved');
  assert.equal(env.setCalls.at(-1)[STORAGE_KEY].default.evenMix, 12);
});

test('a failed export read reports the export failure', async () => {
  const env = await loadPopup(undefined);
  env.failGet = true;
  env.lastError = 'quota exceeded';
  env.getEl('exportConfig').click();
  await flush();

  assert.equal(env.getEl('status').textContent, 'Could not export settings');
  assert.equal(env.lastBlob, undefined, 'no file may be downloaded on failure');
});

// ---------------------------------------------------------------------------
// Unit coverage of the exported helpers (CommonJS hook only)
// ---------------------------------------------------------------------------

test('parseImportedConfig accepts wrapped and raw configs', () => {
  const { parseImportedConfig } = require(POPUP_PATH);
  const wrapped = parseImportedConfig(
    JSON.stringify({ schema: 1, config: { globalEnabled: false, default: { evenMix: 10 } } }),
  );
  assert.equal(wrapped.globalEnabled, false);
  assert.equal(wrapped.default.evenMix, 10);
  // A raw object without a `.config` field goes straight through
  // normalizeConfig as a full config; unrecognized fields fall back to
  // the default preset.
  const raw = parseImportedConfig(JSON.stringify({ evenMix: 5 }));
  assert.equal(raw.default.evenMix, 8);
});

test('getCurrentHost resolves the hostname for http(s) URLs', async () => {
  const env = await loadPopup(undefined);
  const { getCurrentHost } = require(POPUP_PATH);
  env.tabUrl = 'https://Example.COM/path';
  assert.equal(await getCurrentHost(), 'example.com');
  env.tabUrl = 'http://a.b';
  assert.equal(await getCurrentHost(), 'a.b');
});

test('getCurrentHost resolves "" for non-http URLs and missing tabs', async () => {
  const env = await loadPopup(undefined);
  const { getCurrentHost } = require(POPUP_PATH);
  env.tabUrl = 'chrome://settings';
  assert.equal(await getCurrentHost(), '');
  env.tabUrl = 'not a url';
  assert.equal(await getCurrentHost(), '');
  env.tabUrl = null;
  assert.equal(await getCurrentHost(), '');
});

test('clicking Import settings clears the file input and opens the picker', async () => {
  const env = await loadPopup(undefined);
  const importFile = env.getEl('importFile');
  importFile.value = 'stale.json';
  let clicked = false;
  importFile.click = () => {
    clicked = true;
  };

  env.getEl('importConfig').click();
  await flush();

  assert.equal(importFile.value, '');
  assert.equal(clicked, true);
});

test('readConfig and writeConfig round-trip through the fake storage', async () => {
  const env = await loadPopup(undefined);
  const { readConfig, writeConfig } = require(POPUP_PATH);
  env.syncResult = { globalEnabled: true, default: { evenMix: 9 } };
  const config = await readConfig();
  assert.equal(config.default.evenMix, 9);
  await writeConfig(config);
  assert.equal(env.setCalls.at(-1)[STORAGE_KEY], config);
});

test('downloadTextFile appends and removes the anchor', async () => {
  const env = await loadPopup(undefined);
  const { downloadTextFile } = require(POPUP_PATH);
  downloadTextFile('test.json', '{}');
  assert.equal(env.lastAppended.download, 'test.json');
  assert.equal(env.lastAppended.removed, true, 'anchor must be removed after click');
  assert.ok(env.lastBlob);
});

test('setSiteControlsEnabled and updateValueLabels mutate the fake elements', async () => {
  const env = await loadPopup(undefined);
  const { setSiteControlsEnabled, updateValueLabels } = require(POPUP_PATH);
  const els = {
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
    defaultEven: env.getEl('defaultEven'),
    defaultHover: env.getEl('defaultHover'),
    defaultEvenValue: env.getEl('defaultEvenValue'),
    defaultHoverValue: env.getEl('defaultHoverValue'),
    siteEvenValue: env.getEl('siteEvenValue'),
    siteHoverValue: env.getEl('siteHoverValue'),
  };
  setSiteControlsEnabled(els, false);
  assert.equal(els.siteEven.disabled, true);
  assert.equal(els.siteHover.disabled, true);
  assert.equal(els.siteOutline.disabled, true);
  els.defaultEven.value = '7';
  updateValueLabels(els);
  assert.equal(els.defaultEvenValue.textContent, '7');
});

test('populateForm reflects a host override and the unavailable state', async () => {
  const env = await loadPopup(undefined);
  const { populateForm, refreshSiteUiState } = require(POPUP_PATH);
  const els = {
    globalEnabled: env.getEl('globalEnabled'),
    siteActive: env.getEl('siteActive'),
    defaultEven: env.getEl('defaultEven'),
    defaultHover: env.getEl('defaultHover'),
    defaultOutline: env.getEl('defaultOutline'),
    siteEnabled: env.getEl('siteEnabled'),
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
    siteLabel: env.getEl('siteLabel'),
    resetSite: env.getEl('resetSite'),
    defaultEvenValue: env.getEl('defaultEvenValue'),
    defaultHoverValue: env.getEl('defaultHoverValue'),
    siteEvenValue: env.getEl('siteEvenValue'),
    siteHoverValue: env.getEl('siteHoverValue'),
  };
  populateForm(els, { globalEnabled: true, default: { evenMix: 8, hoverMix: 16, hoverOutline: true }, sites: { 'github.com': { enabled: true, evenMix: 20 } } }, 'github.com');
  assert.equal(els.siteEnabled.checked, true);
  assert.equal(els.siteEven.value, '20');
  assert.equal(els.siteLabel.textContent, 'Current host: github.com (exact override)');

  populateForm(els, { globalEnabled: true, default: { evenMix: 8, hoverMix: 16, hoverOutline: true }, sites: {} }, '');
  assert.equal(els.siteEnabled.checked, false);
  assert.equal(els.siteEnabled.disabled, true);
  assert.equal(els.resetSite.disabled, true);
  assert.equal(els.siteLabel.textContent, 'Current host: unavailable');
  refreshSiteUiState(els);
  assert.equal(els.siteActive.disabled, true);
});

// ---------------------------------------------------------------------------
// Live preview (todo 010)
//
// The preview mirrors the effective preset for the active site: the site
// override when it is enabled and active, otherwise the global default. It
// updates on every form event, not just on the debounced save.
// ---------------------------------------------------------------------------

/** Read the preview's inline custom properties as a plain object. */
function previewVars(env) {
  return { ...env.getEl('preview').style.properties };
}

test('preview shows the stored override as inert when it is disabled', async () => {
  const env = await loadPopup({
    globalEnabled: true,
    default: { evenMix: 12, hoverMix: 24, hoverOutline: true },
    sites: { 'github.com': { enabled: false, evenMix: 30, hoverMix: 40 } },
  });

  const { computePreviewState } = require(POPUP_PATH);
  const state = computePreviewState({
    globalEnabled: env.getEl('globalEnabled'),
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
  });

  assert.equal(state.source, 'site');
  assert.equal(state.active, false);
  assert.equal(state.reason, 'site-inactive');
  assert.equal(env.getEl('previewStatus').textContent, 'Off for github.com');
});

test('preview reflects the site override when it is enabled and active', async () => {
  const env = await loadPopup({
    globalEnabled: true,
    default: { evenMix: 8, hoverMix: 16 },
    sites: { 'github.com': { enabled: true, evenMix: 20, hoverMix: 30 } },
  });

  const { computePreviewState, previewPreset, previewMixValues } = require(POPUP_PATH);
  const state = computePreviewState({
    globalEnabled: env.getEl('globalEnabled'),
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
  });
  assert.equal(state.source, 'site');
  assert.equal(state.active, true);
  assert.equal(state.reason, 'site');

  const preset = previewPreset(
    {
      siteEven: env.getEl('siteEven'),
      siteHover: env.getEl('siteHover'),
      siteOutline: env.getEl('siteOutline'),
      defaultEven: env.getEl('defaultEven'),
      defaultHover: env.getEl('defaultHover'),
      defaultOutline: env.getEl('defaultOutline'),
    },
    state.source,
  );
  assert.deepEqual(previewMixValues(preset, state.active), {
    '--pv-even-mix': '20%',
    '--pv-hover-mix': '30%',
    '--pv-hover-even-mix': '30%',
    '--pv-outline-mix-odd': '22%',
    '--pv-outline-mix-even': '26%',
  });
  assert.equal(env.getEl('previewStatus').textContent, 'Previewing github.com');
});

test('preview shows the default preset when the site override is unchecked', async () => {
  const env = await loadPopup(undefined, { tabUrl: 'https://github.com/x' });
  const { refreshSiteUiState, computePreviewState } = require(POPUP_PATH);

  const els = {
    globalEnabled: env.getEl('globalEnabled'),
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
    defaultEven: env.getEl('defaultEven'),
    defaultHover: env.getEl('defaultHover'),
    defaultOutline: env.getEl('defaultOutline'),
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
  };
  els.siteEnabled.checked = false;
  refreshSiteUiState(els);

  const state = computePreviewState(els);
  assert.equal(state.source, 'default');
  assert.equal(state.reason, 'default');
  assert.equal(state.active, true);
});

test('preview goes inert when the global toggle is unchecked', async () => {
  const env = await loadPopup(undefined);
  const { applyPreview, computePreviewState } = require(POPUP_PATH);

  const els = {
    globalEnabled: env.getEl('globalEnabled'),
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
    defaultEven: env.getEl('defaultEven'),
    defaultHover: env.getEl('defaultHover'),
    defaultOutline: env.getEl('defaultOutline'),
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
    preview: env.getEl('preview'),
    previewStatus: env.getEl('previewStatus'),
  };
  els.globalEnabled.checked = false;
  applyPreview(els);

  const state = computePreviewState(els);
  assert.equal(state.active, false);
  assert.equal(state.reason, 'global');
  assert.equal(env.getEl('previewStatus').textContent, 'Zebra Stripes is off');

  assert.equal(env.getEl('preview').dataset.previewState, 'off');
  assert.deepEqual(previewVars(env), {
    '--pv-even-mix': '0%',
    '--pv-hover-mix': '0%',
    '--pv-hover-even-mix': '0%',
    '--pv-outline-mix-odd': '0%',
    '--pv-outline-mix-even': '0%',
  });
});

test('preview goes inert when the site override is explicitly inactive', async () => {
  const env = await loadPopup({
    globalEnabled: true,
    sites: { 'github.com': { enabled: true, evenMix: 20 } },
  });
  const { applyPreview, computePreviewState } = require(POPUP_PATH);

  const els = {
    globalEnabled: env.getEl('globalEnabled'),
    siteEnabled: env.getEl('siteEnabled'),
    siteActive: env.getEl('siteActive'),
    defaultEven: env.getEl('defaultEven'),
    defaultHover: env.getEl('defaultHover'),
    defaultOutline: env.getEl('defaultOutline'),
    siteEven: env.getEl('siteEven'),
    siteHover: env.getEl('siteHover'),
    siteOutline: env.getEl('siteOutline'),
    preview: env.getEl('preview'),
    previewStatus: env.getEl('previewStatus'),
  };
  els.siteActive.checked = false;

  const state = computePreviewState(els);
  assert.equal(state.source, 'site');
  assert.equal(state.active, false);
  assert.equal(state.reason, 'site-inactive');

  applyPreview(els);
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
  assert.equal(env.getEl('previewStatus').textContent, 'Off for github.com');
});

test('preview updates on slider input before the debounced save lands', async () => {
  const env = await loadPopup(undefined);
  const { flushPendingSave } = require(POPUP_PATH);

  env.getEl('defaultEven').value = '25';
  await env.getEl('defaultEven').dispatch('input', {});
  // Do not drain the debounce: the preview must already reflect the edit.
  await flush();

  assert.equal(env.getEl('defaultEvenValue').textContent, '25');
  assert.equal(env.getEl('preview').dataset.previewState, 'active');
  assert.equal(env.getEl('preview').style.properties['--pv-even-mix'], '25%');
  assert.equal(env.getEl('previewStatus').textContent, 'Previewing default settings');
  assert.equal(env.setCalls.length, 0, 'preview must not trigger a storage write');
  await flushPendingSave();
});

test('preview updates when the hover outline checkbox changes', async () => {
  const env = await loadPopup(undefined);
  env.getEl('defaultOutline').checked = false;
  await env.getEl('defaultOutline').dispatch('change', {});

  assert.equal(env.getEl('preview').style.properties['--pv-outline-mix-odd'], '0%');
  assert.equal(env.getEl('preview').style.properties['--pv-outline-mix-even'], '0%');
  assert.ok(env.getEl('preview').attributes['aria-label'].includes('hover outline off'));
  await settleSave(env);
});

test('preview aria label describes the effective preset', async () => {
  const env = await loadPopup({
    globalEnabled: true,
    default: { evenMix: 10, hoverMix: 18, hoverOutline: true },
  });
  const label = env.getEl('preview').attributes['aria-label'];
  assert.match(label, /^Preview of table row striping\./);
  assert.match(label, /Even row tint 10 percent/);
  assert.match(label, /hover tint 18 percent/);
  assert.match(label, /hover outline on\./);
  assert.match(label, /Previewing default settings$/);
});

test('preview uses default values when the host is unavailable', async () => {
  const env = await loadPopup(
    { globalEnabled: true, default: { evenMix: 9, hoverMix: 14 }, sites: { 'github.com': { evenMix: 30 } } },
    { tabUrl: 'chrome://newtab/' },
  );
  assert.equal(env.getEl('previewStatus').textContent, 'Previewing default settings');
  assert.equal(env.getEl('preview').style.properties['--pv-even-mix'], '9%');
});

test('preview does not persist anything of its own', async () => {
  const env = await loadPopup({
    globalEnabled: true,
    sites: { 'github.com': { enabled: true, evenMix: 20 } },
  });
  const before = env.setCalls.length;
  env.getEl('siteActive').checked = false;
  await env.getEl('siteActive').dispatch('change', {});
  await settleSave(env);

  // One write for the siteActive change; no extra write from the preview.
  assert.equal(env.setCalls.length, before + 1);
  assert.equal(env.getEl('preview').dataset.previewState, 'off');
});

test('preview mix values clamp and derive hover-even like content.js', () => {
  const { previewMixValues } = require(POPUP_PATH);
  assert.deepEqual(previewMixValues({ evenMix: 3, hoverMix: 5, hoverOutline: true }, true), {
    '--pv-even-mix': '3%',
    '--pv-hover-mix': '5%',
    '--pv-hover-even-mix': '11%',
    '--pv-outline-mix-odd': '22%',
    '--pv-outline-mix-even': '26%',
  });
  assert.deepEqual(previewMixValues({ evenMix: 999, hoverMix: 999, hoverOutline: false }, true), {
    '--pv-even-mix': '30%',
    '--pv-hover-mix': '40%',
    '--pv-hover-even-mix': '40%',
    '--pv-outline-mix-odd': '0%',
    '--pv-outline-mix-even': '0%',
  });
});

// ---------------------------------------------------------------------------
// Static popup.css checks for the preview. The fake DOM cannot compute
// layout, so the stylesheet contract is asserted textually here; browser
// rendering is verified manually.
// ---------------------------------------------------------------------------

const POPUP_CSS = path.join(ROOT, 'popup.css');

test('popup.css defines the preview custom properties consumed by popup.js', () => {
  const css = fs.readFileSync(POPUP_CSS, 'utf8');
  for (const property of [
    '--pv-even-mix',
    '--pv-hover-mix',
    '--pv-hover-even-mix',
    '--pv-outline-mix-odd',
    '--pv-outline-mix-even',
  ]) {
    assert.match(css, new RegExp(`${property.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}:`));
  }
});

test('popup.css zeroes every preview mix when the preview is inert', () => {
  const css = fs.readFileSync(POPUP_CSS, 'utf8');
  const block = /\.preview\[data-preview-state="off"\]\s*\{([^}]*)\}/.exec(css);
  assert.ok(block, 'missing .preview[data-preview-state="off"] rule');
  for (const property of [
    '--pv-even-mix',
    '--pv-hover-mix',
    '--pv-hover-even-mix',
    '--pv-outline-mix-odd',
    '--pv-outline-mix-even',
  ]) {
    assert.match(block[1], new RegExp(`${property}:\\s*0%`));
  }
});

test('popup.css keeps the panel and preview within a narrow popup width', () => {
  const css = fs.readFileSync(POPUP_CSS, 'utf8');
  assert.match(css, /\.panel\s*\{[^}]*box-sizing:\s*border-box/s);
  assert.match(css, /\.panel\s*\{[^}]*max-width:\s*100vw/s);
  assert.match(css, /\.preview\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.preview\s*\{[^}]*overflow:\s*hidden/s);
  assert.doesNotMatch(css, /\.preview\s*\{[^}]*width:\s*\d+px/s);
});

test('popup.css preview tints use theme-aware system colors', () => {
  const css = fs.readFileSync(POPUP_CSS, 'utf8');
  assert.match(css, /--pv-tint:\s*CanvasText;/);
  assert.match(css, /color-mix\(in srgb, var\(--pv-tint\) var\(--pv-even-mix\), transparent\)/);
  assert.match(css, /color-mix\(in srgb, var\(--pv-tint\) var\(--pv-outline-mix-odd\), transparent\)/);
});

test('popup.html exposes stable preview IDs and an accessible description', () => {
  const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  assert.match(html, /id="preview"/);
  assert.match(html, /id="previewStatus"/);
  assert.match(html, /class="preview-row" data-parity="odd"/);
  assert.match(html, /class="preview-row" data-parity="even"/);
  assert.equal((html.match(/class="preview-row"/g) || []).length, 4);
  assert.match(html, /role="img"/);
  assert.match(html, /aria-label="Preview of table row striping"/);
});

test('popup.html exposes the one-click current-site toggle as an accessible button', () => {
  const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  assert.match(html, /<button id="toggleSite" type="button"/);
  // The accessible name is the button's own text; popup.js keeps it in sync.
  assert.match(html, />Turn on for this site<\/button>/);
});
