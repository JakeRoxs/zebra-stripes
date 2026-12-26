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

  /**
   * The hover tint is never weaker than the even-row tint plus this many
   * percentage points. popup.js mirrors the resulting floor onto the native
   * range control's `min` so the browser clamps the thumb during a drag
   * instead of the value snapping back once a debounced save reflects the
   * normalized preset.
   */
  const HOVER_FLOOR_OFFSET = 4;

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  // Match the popup's step="1" ranges so the content script applies the
  // same percentage the user sees, even for fractional imports.
  function toWholePercent(value, min, max, fallback) {
    const numeric = Number(value ?? fallback);
    return Number.isFinite(numeric) ? clamp(Math.round(numeric), min, max) : fallback;
  }

  /**
   * The minimum hover tint the runtime will ever apply for a given even-row
   * tint. Shares `toWholePercent` with normalizePreset so the popup's native
   * range `min` can never disagree with what gets persisted, for any input
   * including nullish and non-finite values.
   */
  function hoverFloor(evenMix) {
    const base = toWholePercent(evenMix, 0, 30, DEFAULT_PRESET.evenMix);
    return clamp(base + HOVER_FLOOR_OFFSET, 0, 40);
  }

  function normalizePreset(input) {
    const evenMix = toWholePercent(input?.evenMix, 0, 30, DEFAULT_PRESET.evenMix);
    const hoverBase = toWholePercent(input?.hoverMix, 0, 40, DEFAULT_PRESET.hoverMix);
    const hoverMix = Math.max(hoverFloor(evenMix), hoverBase);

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

  /**
   * Hostname candidates from nearest to farthest: the exact host first, then
   * each shorter parent suffix. Single-label hosts have no parents.
   */
  function getHostCandidates(hostname) {
    const host = String(hostname || "").toLowerCase();
    if (!host) {
      return [];
    }

    const parts = host.split(".").filter(Boolean);
    if (parts.length <= 1) {
      return [host];
    }

    const candidates = [host];
    for (let i = 1; i < parts.length - 1; i += 1) {
      candidates.push(parts.slice(i).join("."));
    }

    return candidates;
  }

  /**
   * Resolve the site override that actually applies to `hostname`.
   *
   * This is the single source of truth shared by the content script and the
   * popup so both agree on which domain's settings are in effect. An exact
   * host match wins; otherwise the nearest parent suffix with an override is
   * used, and parent overrides (including `enabled: false`) apply to child
   * hosts. Returns `null` when no candidate has an override.
   *
   * @returns {{ host: string, override: object, exact: boolean } | null}
   */
  function resolveSiteOverride(config, hostname) {
    const host = String(hostname || "").toLowerCase();
    if (!host) {
      return null;
    }

    const sites = config?.sites ?? {};
    for (const candidate of getHostCandidates(host)) {
      const override = sites[candidate];
      if (override) {
        return { host: candidate, override, exact: candidate === host };
      }
    }

    return null;
  }

  return {
    STORAGE_KEY,
    DEFAULT_PRESET,
    HOVER_FLOOR_OFFSET,
    clamp,
    hoverFloor,
    normalizePreset,
    normalizeSiteOverride,
    normalizeConfig,
    getHostCandidates,
    resolveSiteOverride,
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
