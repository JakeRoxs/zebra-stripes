'use strict';

/**
 * Preview realm bootstrap. Runs inside the `about:srcdoc` iframe, before
 * content.js, and does three things:
 *
 *   1. Reads the extension config embedded by the outer page.
 *   2. Installs a `chrome.storage` shim backed by the simulated adapter so
 *      the real content.js finds a storage API it recognizes.
 *   3. Bridges config and theme changes between the outer page and the realm
 *      over postMessage.
 *
 * The realm has no extension ID and no `chrome.runtime`; it is a plain
 * document that merely looks like one. `content.js` cannot tell the
 * difference, which is the point: the demo exercises the shipped runtime,
 * not a mirror of it.
 */

(function boot() {
  const api = ZSDemoStorage;
  if (!api) {
    reportError('ZSDemoStorage did not load before preview.js');
    return;
  }

  const configEl = document.getElementById('zs-demo-config');
  let initialConfig = {};
  try {
    initialConfig = JSON.parse(configEl?.textContent || '{}');
  } catch {
    initialConfig = {};
  }

  // Only the surface content.js touches is shimmed. Anything else the realm
  // asks for is absent, which is the honest failure mode.
  const storage = api.createSimulatedStorage({
    config: ZSConfig,
    initialConfig,
    post: (frame) => parent.postMessage(frame, '*'),
  });

  globalThis.chrome = {
    storage: {
      sync: storage.sync,
      onChanged: storage.onChanged,
    },
  };

  // Announce readiness so the outer page knows it may push the first config.
  parent.postMessage(api.encodeMessage(api.MESSAGE_TYPES.READY), '*');

  // Theme arrives resolved from the outer page; the realm never reads
  // matchMedia itself, so both realms always agree.
  function applyTheme(theme) {
    document.documentElement.dataset.zsTheme = theme === 'dark' ? 'dark' : 'light';
  }

  window.addEventListener('message', (event) => {
    const message = api.decodeMessage(event.data);
    if (!message) return;
    if (message.type === api.MESSAGE_TYPES.CONFIG) {
      storage.applyRemoteConfig(message.payload);
      parent.postMessage(api.encodeMessage(api.MESSAGE_TYPES.CONFIG_ACK), '*');
    } else if (message.type === api.MESSAGE_TYPES.THEME) {
      applyTheme(message.payload.theme);
    }
  });

  // Site behavior: client-side filtering. The runtime must keep visible rows
  // alternating after rows are hidden, which is the whole reason parity is
  // attribute-driven rather than nth-child based.
  //
  // This script tag sits in <head>, so the body is not parsed yet; the
  // wiring is deferred until the DOM exists.
  function wireFilter() {
    const filterInput = document.getElementById('zs-filter-input');
    const filterRows = document.getElementById('zs-filter-rows');
    if (!filterInput || !filterRows) return;
    const applyFilter = () => {
      const needle = filterInput.value.trim().toLowerCase();
      for (const row of filterRows.querySelectorAll('tr')) {
        const text = row.textContent.toLowerCase();
        row.hidden = needle !== '' && !text.includes(needle);
      }
    };
    filterInput.addEventListener('input', applyFilter);
    applyFilter();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireFilter, { once: true });
  } else {
    wireFilter();
  }

  function reportError(message) {
    parent.postMessage(api.encodeMessage(api.MESSAGE_TYPES.ERROR, { message }), '*');
  }

  window.addEventListener('error', (event) => reportError(String(event.message)));
  window.addEventListener('unhandledrejection', (event) => reportError(String(event.reason)));
})();