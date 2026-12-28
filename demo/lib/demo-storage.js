'use strict';

/**
 * Simulated `chrome.storage.sync` for the standalone interactive demo.
 *
 * Why this exists
 * ---------------
 * The demo is published on GitHub Pages over HTTPS, so a visitor who has the
 * extension installed would have it inject `content.js` and `content.css`
 * into the *outer* page. The preview is therefore rendered inside an
 * `about:srcdoc` iframe: `about:` URLs match none of the extension's
 * content-script patterns (which are http and https only) and the manifest
 * sets no `match_about_blank`, so the extension never enters the preview
 * realm. Inside that realm the demo supplies its own storage.
 *
 * This module is the whole fake. It is deliberately pure: no DOM, no
 * postMessage transport, no timers of its own beyond microtasks. The transport
 * lives in `demo/preview.js` (iframe side) and `demo/demo.js` (outer page),
 * which is what lets tests/demo.test.js exercise the logic directly under
 * Node without a browser.
 *
 * Loaded as a classic script after `shared/config.js`, so `ZSConfig` is in
 * scope. The CommonJS export at the bottom serves the Node test suite only;
 * in a browser realm `module` is undefined and the guard is inert.
 */

const ZSDemoStorage = (() => {
  /**
   * Every demo key in `localStorage` is namespaced so a visitor's real
   * extension settings (stored under `zsConfigV1`) are never read, written,
   * or clobbered by the demo.
   */
  const PREFIX = 'zs-demo:';

  /** Tag every postMessage frame so the receiver can reject foreign traffic. */
  const SOURCE = 'zs-demo';

  /**
   * Wire protocol between the outer page and the preview iframe.
   *
   *   demo:ready        iframe -> parent   preview realm finished booting
   *   demo:config        parent -> iframe   new simulated extension config
   *   demo:config-ack    iframe -> parent   config applied and announced
   *   demo:theme         parent -> iframe   resolved light/dark for the preview
   *   demo:error         iframe -> parent   uncaught error inside the preview
   */
  const MESSAGE_TYPES = Object.freeze({
    READY: 'demo:ready',
    CONFIG: 'demo:config',
    CONFIG_ACK: 'demo:config-ack',
    THEME: 'demo:theme',
    ERROR: 'demo:error',
  });

  /** Allowed values for the demo-local theme selector. */
  const THEMES = Object.freeze(['system', 'light', 'dark']);

  /**
   * Demo defaults. `evenMix`/`hoverMix`/`hoverOutline` mirror
   * `ZSConfig.DEFAULT_PRESET` so the preview starts from the same state the
   * extension would; `theme` and `enabled` are demo-local concepts with no
   * counterpart in the extension config model.
   */
  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    evenMix: 8,
    hoverMix: 16,
    hoverOutline: true,
    theme: 'system',
  });

  /**
   * The demo's storage key inside its namespace. Deliberately distinct from
   * `ZSConfig.STORAGE_KEY` (`zsConfigV1`) so the two never collide; the
   * runtime inside the preview reads the *unprefixed* key through the
   * simulated adapter, which is the only place it is ever seen.
   */
  function storageKey(key, prefix = PREFIX) {
    return `${prefix}${key}`;
  }

  /** Deep clone through JSON so tests cannot observe cached mutation. */
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /**
   * Coerce one setting to a usable value. Unknown or malformed input falls
   * back to the documented default rather than throwing, because the demo
   * reads whatever a previous visitor left behind.
   */
  function coerce(field, raw, fallback, config) {
    if (field === 'enabled' || field === 'hoverOutline') {
      if (typeof raw === 'boolean') return raw;
      return fallback;
    }
    if (field === 'theme') {
      return THEMES.includes(raw) ? raw : fallback;
    }
    // evenMix / hoverMix: finite numbers only, rounded like the popup's
    // step="1" range inputs so what the user sees is what gets applied.
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) return fallback;
    const range = field === 'evenMix' ? [0, 30] : [0, 40];
    return config.clamp(Math.round(numeric), range[0], range[1]);
  }

  /**
   * Normalize a raw persisted blob into the demo's settings model.
   *
   * @param {object} raw
   * @param {object} config the `ZSConfig` namespace (injected, not global)
   */
  function normalizeSettings(raw, config) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const settings = {};
    for (const field of Object.keys(DEFAULT_SETTINGS)) {
      settings[field] = coerce(field, source[field], DEFAULT_SETTINGS[field], config);
    }
    return settings;
  }

  /**
   * Project demo settings onto the extension's config model — the exact shape
   * `content.js` expects to find under `zsConfigV1`. The demo has no per-site
   * overrides and no global-off switch beyond `enabled`, so `sites` is always
   * empty and `globalEnabled` tracks `enabled`.
   *
   * `theme` is demo-local and deliberately dropped: it is not part of the
   * extension's config model and must not leak into what the runtime sees.
   */
  function settingsToExtensionConfig(settings, config) {
    const normalized = normalizeSettings(settings, config);
    return {
      globalEnabled: normalized.enabled,
      default: config.normalizePreset({
        evenMix: normalized.evenMix,
        hoverMix: normalized.hoverMix,
        hoverOutline: normalized.hoverOutline,
      }),
      sites: {},
    };
  }

  /**
   * Inverse of `settingsToExtensionConfig`, used by the readout so the demo
   * can state the effective preset as the runtime sees it. `theme` is not
   * recoverable from the extension config and is reported as the default.
   */
  function extensionConfigToSettings(extensionConfig, config) {
    const normalized = config.normalizeConfig(extensionConfig);
    return {
      enabled: normalized.globalEnabled !== false,
      evenMix: normalized.default.evenMix,
      hoverMix: normalized.default.hoverMix,
      hoverOutline: normalized.default.hoverOutline !== false,
      theme: DEFAULT_SETTINGS.theme,
    };
  }

  /**
   * Resolve the demo's `system` theme choice against the OS preference.
   * `prefersDark` is injected rather than read from `matchMedia` so the
   * resolution is a pure function the tests can pin.
   */
  function resolveTheme(theme, prefersDark) {
    if (theme === 'light') return 'light';
    if (theme === 'dark') return 'dark';
    return prefersDark ? 'dark' : 'light';
  }

  // -------------------------------------------------------------------------
  // Message protocol
  // -------------------------------------------------------------------------

  /** Build a wire frame. Payload defaults to an empty object. */
  function encodeMessage(type, payload = {}) {
    return { source: SOURCE, type, payload: payload && typeof payload === 'object' ? clone(payload) : {} };
  }

  /**
   * Validate and decode an incoming frame. Returns null on anything that is
   * not one of our own message types, so the transport can ignore unrelated
   * postMessage traffic (analytics, browser extensions, etc.) without
   * special-casing each sender.
   */
  function decodeMessage(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.source !== SOURCE) return null;
    if (!Object.values(MESSAGE_TYPES).includes(data.type)) return null;
    const payload = data.payload;
    if (payload !== null && payload !== undefined) {
      if (typeof payload !== 'object' || Array.isArray(payload)) return null;
    }
    return { type: data.type, payload: payload && typeof payload === 'object' ? clone(payload) : {} };
  }

  // -------------------------------------------------------------------------
  // Simulated chrome.storage.sync
  // -------------------------------------------------------------------------

  /**
   * Create the fake `chrome` object the preview realm installs.
   *
   * Only the surface `content.js` actually touches is implemented:
   * `storage.sync.get`, `storage.sync.set`, and `storage.onChanged`.
   * `get` resolves asynchronously through a microtask, matching the real
   * API's async callback contract.
   *
   * @param {object} options
   * @param {object} options.config the `ZSConfig` namespace
   * @param {object} [options.initialConfig] seed config
   * @param {function} [options.post] notify the outer page of runtime writes
   */
  function createSimulatedStorage(options = {}) {
    const config = options.config;
    if (!config || typeof config.normalizeConfig !== 'function') {
      throw new Error('ZSDemoStorage: shared/config.js (ZSConfig) must load first');
    }
    const key = config.STORAGE_KEY;
    const post = typeof options.post === 'function' ? options.post : () => {};

    let current = config.normalizeConfig(options.initialConfig ?? {});
    const listeners = [];

    function notify(changes) {
      // Snapshot so a listener that removes itself during dispatch is not
      // skipped, and one added during dispatch is not called in this round.
      for (const listener of [...listeners]) {
        listener(clone(changes), 'sync');
      }
    }

    return {
      sync: {
        get(keys, callback) {
          const wanted = Array.isArray(keys) ? keys : (keys == null ? [key] : [keys]);
          queueMicrotask(() => {
            const result = {};
            for (const wantedKey of wanted) {
              if (wantedKey === key) result[key] = clone(current);
            }
            if (typeof callback === 'function') callback(result);
          });
        },
        set(items, callback) {
          // chrome.storage.sync.set takes a key/value map, so the config is
          // read back out under the storage key rather than used directly.
          const incoming = items?.[key];
          const next = config.normalizeConfig({
            ...clone(current),
            ...(incoming && typeof incoming === 'object' ? incoming : {}),
          });
          const oldValue = current;
          current = next;
          // Mirror back to the outer page so its controls never drift from
          // what the runtime actually applied. The outer page ignores this
          // direction to avoid a feedback loop.
          post({
            source: SOURCE,
            type: MESSAGE_TYPES.CONFIG,
            payload: settingsFromExtensionConfig(next, config),
          });
          notify({ [key]: { oldValue: clone(oldValue), newValue: clone(next) } });
          if (typeof callback === 'function') queueMicrotask(() => callback());
        },
      },
      onChanged: {
        addListener(listener) {
          if (typeof listener === 'function') listeners.push(listener);
        },
        removeListener(listener) {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        },
        hasListener(listener) {
          return listeners.includes(listener);
        },
        /** Test-only introspection hook; not part of the chrome API. */
        getListenerCount() {
          return listeners.length;
        },
      },
      /**
       * Apply a config pushed from the outer page. Returns the normalized
       * config actually in effect so callers can assert on it.
       */
      applyRemoteConfig(nextConfig) {
        const next = config.normalizeConfig(nextConfig);
        const oldValue = current;
        current = next;
        notify({ [key]: { oldValue: clone(oldValue), newValue: clone(next) } });
        return clone(next);
      },
      getConfig() {
        return clone(current);
      },
    };
  }

  /** Public helper used by `set` and by the tests. */
  function settingsFromExtensionConfig(extensionConfig, config) {
    return extensionConfigToSettings(extensionConfig, config);
  }

  return {
    PREFIX,
    SOURCE,
    MESSAGE_TYPES,
    THEMES,
    DEFAULT_SETTINGS,
    storageKey,
    clone,
    normalizeSettings,
    settingsToExtensionConfig,
    extensionConfigToSettings,
    resolveTheme,
    encodeMessage,
    decodeMessage,
    createSimulatedStorage,
    settingsFromExtensionConfig,
  };
})();

/**
 * CommonJS export for Node-based unit tests (tests/demo.test.js). In the
 * browser this file is a classic script and `module` does not exist, so the
 * guard is inert and classic-script semantics are preserved.
 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = ZSDemoStorage;
}