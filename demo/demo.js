'use strict';

/**
 * Outer-page controller for the interactive demo.
 *
 * Owns the settings model, the localStorage persistence, and the postMessage
 * bridge to the preview realm. It never touches the extension's real
 * `chrome.storage`; the only key it writes is `zs-demo:settings`, which is
 * namespaced so a visitor's actual extension settings are untouched.
 *
 * The preview realm is the authority on what the runtime applied. This page
 * pushes a config, waits for `demo:config-ack`, and then reports the effective
 * preset back from what the realm acknowledged — not from what was requested.
 */

(function controller() {
  const api = ZSDemoStorage;
  const template = ZSDemoPreviewTemplate;

  const els = {
    enabled: document.getElementById('demo-enabled'),
    even: document.getElementById('demo-even'),
    hover: document.getElementById('demo-hover'),
    outline: document.getElementById('demo-outline'),
    theme: document.getElementById('demo-theme'),
    reset: document.getElementById('demo-reset'),
    readout: document.getElementById('demo-readout'),
    status: document.getElementById('demo-status'),
    frame: document.getElementById('demo-preview'),
    hoverHint: document.getElementById('demo-hover-hint'),
    evenValue: document.getElementById('demo-even-value'),
    hoverValue: document.getElementById('demo-hover-value'),
  };

  // Guarded after `els` so the failure path can report through the status
  // element without touching a binding that is still in its TDZ.
  if (!api || !template) {
    if (els.status) els.status.textContent = 'Demo libraries failed to load.';
    return;
  }

  const STORAGE_KEY = api.storageKey('settings');

  /** In-flight config pushes, keyed by generation so stale acks are dropped. */
  let generation = 0;
  let pendingAck = null;
  /** Trailing debounce so a slider drag does not flood postMessage/localStorage. */
  let pushTimer = null;
  const PUSH_DEBOUNCE_MS = 60;

  function setStatus(text) {
    if (els.status) els.status.textContent = text;
  }

  function readStored() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeStored(settings) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Storage full or blocked; the demo still works for this visit.
    }
  }

  function currentSettings() {
    return api.normalizeSettings(readStored() ?? api.DEFAULT_SETTINGS, ZSConfig);
  }

  function prefersDark() {
    return globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
  }

  /** Sync the hover range's `min` with the even-row floor, as popup.js does. */
  function syncHoverFloor(settings) {
    const floor = ZSConfig.hoverFloor(settings.evenMix);
    if (els.hover) els.hover.min = String(floor);
    if (els.hoverHint) {
      els.hoverHint.textContent = `At least ${floor}% while even rows are ${settings.evenMix}%.`;
    }
    return floor;
  }

  function renderControls(settings) {
    if (els.enabled) els.enabled.checked = settings.enabled;
    if (els.even) els.even.value = String(settings.evenMix);
    if (els.evenValue) els.evenValue.textContent = `${settings.evenMix}%`;
    syncHoverFloor(settings);
    if (els.hover) els.hover.value = String(settings.hoverMix);
    if (els.hoverValue) els.hoverValue.textContent = `${settings.hoverMix}%`;
    if (els.outline) els.outline.checked = settings.hoverOutline;
    if (els.theme) els.theme.value = settings.theme;
    setControlsEnabled(settings.enabled);
  }

  function setControlsEnabled(enabled) {
    for (const el of [els.even, els.hover, els.outline]) {
      if (el) el.disabled = !enabled;
    }
  }

  function collectFromControls() {
    return api.normalizeSettings(
      {
        enabled: els.enabled?.checked ?? true,
        evenMix: els.even?.value,
        hoverMix: els.hover?.value,
        hoverOutline: els.outline?.checked ?? true,
        theme: els.theme?.value ?? 'system',
      },
      ZSConfig,
    );
  }

  function renderReadout(settings, acked) {
    if (!els.readout) return;
    const outline = settings.hoverOutline ? 'on' : 'off';
    const state = settings.enabled ? 'enabled' : 'disabled';
    els.readout.textContent =
      `Zebra Stripes is ${state}. Even row tint ${settings.evenMix}%, ` +
      `hover tint ${settings.hoverMix}%, hover outline ${outline}.` +
      (acked ? ' Applied by the runtime.' : ' Applying…');
  }

  function pushConfig() {
    // Read the live controls rather than the persisted blob, so a drag is
    // reflected immediately instead of waiting for the next storage write.
    const settings = collectFromControls();
    writeStored(settings);
    renderControls(settings);
    renderReadout(settings, false);
    const config = api.settingsToExtensionConfig(settings, ZSConfig);
    generation += 1;
    pendingAck = generation;
    els.frame?.contentWindow?.postMessage(
      api.encodeMessage(api.MESSAGE_TYPES.CONFIG, config),
      '*',
    );
    pushTheme(settings);
  }

  function pushTheme(settings) {
    const resolved = api.resolveTheme(settings.theme, prefersDark());
    els.frame?.contentWindow?.postMessage(
      api.encodeMessage(api.MESSAGE_TYPES.THEME, { theme: resolved }),
      '*',
    );
    // The outer page mirrors the resolved theme so its own chrome matches.
    document.documentElement.dataset.zsTheme = resolved;
  }

  function onMessage(event) {
    const frameWindow = els.frame?.contentWindow;
    if (!frameWindow || event.source !== frameWindow) return;
    const message = api.decodeMessage(event.data);
    if (!message) return;
    if (message.type === api.MESSAGE_TYPES.READY) {
      pushConfig();
    } else if (message.type === api.MESSAGE_TYPES.CONFIG_ACK) {
      if (pendingAck === generation) {
        pendingAck = null;
        renderReadout(currentSettings(), true);
        setStatus('Preview synced with the extension runtime.');
      }
    } else if (message.type === api.MESSAGE_TYPES.ERROR) {
      setStatus(`Preview error: ${message.payload.message}`);
    }
  }

  /** Debounced entry point bound to control events. */
  function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushConfig, PUSH_DEBOUNCE_MS);
  }

  function bind() {
    for (const el of [els.enabled, els.even, els.hover, els.outline, els.theme]) {
      el?.addEventListener('change', schedulePush);
      el?.addEventListener('input', schedulePush);
    }
    els.reset?.addEventListener('click', () => {
      writeStored(api.DEFAULT_SETTINGS);
      renderControls(api.DEFAULT_SETTINGS);
      pushConfig();
    });
    window.addEventListener('message', onMessage);
    globalThis.matchMedia?.('(prefers-color-scheme: dark)')
      ?.addEventListener?.('change', () => pushTheme(collectFromControls()));
  }

  function boot() {
    const settings = currentSettings();
    renderControls(settings);
    renderReadout(settings, false);
    bind();
    // Build the preview realm from the template so the real content.js and
    // content.css are referenced by relative path, not copied. The realm is
    // rebuilt only on a hard reload; live changes go through postMessage.
    const resolvedTheme = api.resolveTheme(settings.theme, prefersDark());
    if (els.frame) {
      els.frame.srcdoc = template.renderPreviewDocument({
        config: api.settingsToExtensionConfig(settings, ZSConfig),
        theme: resolvedTheme,
      });
      els.frame.addEventListener('load', pushConfig);
    }
    document.documentElement.dataset.zsTheme = resolvedTheme;
    // The iframe may already be loaded; push immediately as well.
    pushConfig();
  }

  boot();
})();