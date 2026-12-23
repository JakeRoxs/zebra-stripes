'use strict';

/**
 * Runtime-behavior tests for popup.js.
 *
 * popup.js is a classic Chrome popup script loaded after shared/config.js.
 * At load time it runs `init()`: it reads chrome.storage.sync, queries the
 * active tab, populates the form, and wires save handlers. These tests require
 * popup.js in process (so native V8 coverage records it), install isolated
 * Node globals for document/chrome/Blob/URL before each require, and assert
 * on observable state: the fake form elements and the fake storage writes.
 *
 * No third-party dependencies and no DOM implementation: the globals are
 * hand-rolled fakes, which keeps the suite deterministic and dependency-free.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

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
    'siteOutline', 'siteLabel', 'resetSite', 'exportConfig', 'importConfig',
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
    tabUrl: 'tabUrl' in opts ? opts.tabUrl : 'https://github.com/some/repo',
    consoleErrors: [],
  };

  globalThis.ZSConfig = require(CONFIG_PATH);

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
  };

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
        set(value, cb) {
          env.setCalls.push(value);
          cb();
        },
      },
    },
    tabs: {
      query(query, cb) {
        env.lastQuery = query;
        cb(env.tabUrl ? [{ url: env.tabUrl }] : []);
      },
    },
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
  assert.equal(env.getEl('siteLabel').textContent, 'Current host: github.com');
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
  assert.equal(env.getEl('siteLabel').textContent, 'Current host: github.com');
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

test('import of invalid JSON shows the failure status without writing', async () => {
  const env = await loadPopup(undefined);
  const file = { text: async () => '{not json' };
  env.getEl('importFile').files = [file];

  await fire(env, 'importFile', 'change');

  assert.equal(env.getEl('status').textContent, 'Import failed: invalid JSON file');
  assert.equal(env.setCalls.length, 0);
});

test('import with no selected file is a no-op', async () => {
  const env = await loadPopup(undefined);
  await fire(env, 'importFile', 'change');
  assert.equal(env.setCalls.length, 0);
  assert.equal(env.getEl('status').textContent, '');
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
  assert.equal(els.siteLabel.textContent, 'Current host: github.com');

  populateForm(els, { globalEnabled: true, default: { evenMix: 8, hoverMix: 16, hoverOutline: true }, sites: {} }, '');
  assert.equal(els.siteEnabled.checked, false);
  assert.equal(els.siteEnabled.disabled, true);
  assert.equal(els.resetSite.disabled, true);
  assert.equal(els.siteLabel.textContent, 'Current host: unavailable');
  refreshSiteUiState(els);
  assert.equal(els.siteActive.disabled, true);
});