'use strict';

/**
 * Shared configuration model for the Zebra Stripes extension.
 *
 * This is the single implementation of the config normalization layer used by
 * both the content script (content.js) and the extension popup (popup.js).
 * It is loaded as a classic script before its consumers:
 *
 *   - manifest.json content_scripts.js: ["shared/config.js", "content.js"]
 *   - popup.html: <script src="shared/config.js"></script> before popup.js
 *
 * Classic script semantics apply: top-level `const`/`function` declarations
 * here create global bindings visible to every later classic script in the
 * same realm. Consumers must NOT redeclare any of these names; a duplicate
 * top-level `const` across classic scripts is a SyntaxError. All access goes
 * through the `ZSConfig` namespace object so there is exactly one global name
 * this module introduces.
 */

const ZSConfig = (() => {
  const STORAGE_KEY = "zsConfigV1";

  const DEFAULT_PRESET = {
    evenMix: 8,
    hoverMix: 16,
    hoverOutline: true,
  };

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function normalizePreset(input) {
    const evenMix = clamp(Number(input?.evenMix ?? DEFAULT_PRESET.evenMix), 0, 30);
    const hoverBase = clamp(Number(input?.hoverMix ?? DEFAULT_PRESET.hoverMix), 0, 40);
    const hoverMix = Math.max(clamp(evenMix + 4, 0, 40), hoverBase);

    const hoverOutline = input?.hoverOutline !== false;

    return {
      evenMix,
      hoverMix,
      hoverOutline,
    };
  }

  function normalizeSiteOverride(input) {
    const preset = normalizePreset(input);
    return {
      enabled: input?.enabled !== false,
      ...preset,
    };
  }

  function normalizeConfig(input) {
    const next = {
      globalEnabled: input?.globalEnabled !== false,
      default: normalizePreset(input?.default ?? DEFAULT_PRESET),
      sites: {},
    };

    if (input?.sites && typeof input.sites === "object") {
      for (const [host, siteOverride] of Object.entries(input.sites)) {
        if (host && typeof host === "string") {
          next.sites[host.toLowerCase()] = normalizeSiteOverride(siteOverride);
        }
      }
    }

    return next;
  }

  return {
    STORAGE_KEY,
    DEFAULT_PRESET,
    clamp,
    normalizePreset,
    normalizeSiteOverride,
    normalizeConfig,
  };
})();

/**
 * CommonJS export for Node-based unit tests (tests/config.test.js).
 *
 * This file is loaded as a classic script in the browser before its
 * consumers; in that realm `module` does not exist, so the guard below is
 * inert and classic-script semantics are preserved. The export is only
 * meaningful when this file is required directly by the Node test process.
 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = ZSConfig;
}
