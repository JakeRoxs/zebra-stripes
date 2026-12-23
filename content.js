// The config normalization layer (STORAGE_KEY, DEFAULT_PRESET, clamp,
// normalizePreset, normalizeSiteOverride, normalizeConfig) lives in
// shared/config.js, loaded before this script. Access it via the ZSConfig
// namespace to avoid redeclaring shared globals.

function getHostCandidates(hostname) {
  const host = (hostname || "").toLowerCase();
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

function resolveSiteOverrideForHost(config, hostname) {
  const candidates = getHostCandidates(hostname);
  for (const candidate of candidates) {
    if (config.sites[candidate]) {
      return config.sites[candidate];
    }
  }

  return null;
}

function clearPreset() {
  const root = document.documentElement;
  root.dataset.zsDisabled = "true";
  root.style.setProperty("--zs-even-mix", "0%");
  root.style.setProperty("--zs-hover-mix", "0%");
  root.style.setProperty("--zs-hover-even-mix", "0%");
  root.style.setProperty("--zs-even-alpha", "0");
  root.style.setProperty("--zs-hover-alpha", "0");
  root.style.setProperty("--zs-hover-even-alpha", "0");
  root.style.setProperty("--zs-outline-alpha-odd", "0");
  root.style.setProperty("--zs-outline-alpha-even", "0");
  root.style.setProperty("--zs-outline-mix-odd", "0%");
  root.style.setProperty("--zs-outline-mix-even", "0%");
}

function applyPreset(preset) {
  const root = document.documentElement;
  delete root.dataset.zsDisabled;
  const evenMix = ZSConfig.clamp(Number(preset.evenMix), 0, 30);
  const hoverMix = ZSConfig.clamp(Number(preset.hoverMix), 0, 40);
  const hoverEvenMix = ZSConfig.clamp(Math.max(hoverMix, evenMix + 8), 0, 40);

  root.style.setProperty("--zs-even-mix", `${evenMix}%`);
  root.style.setProperty("--zs-hover-mix", `${hoverMix}%`);
  root.style.setProperty("--zs-hover-even-mix", `${hoverEvenMix}%`);
  root.style.setProperty("--zs-even-alpha", `${(evenMix / 100).toFixed(2)}`);
  root.style.setProperty("--zs-hover-alpha", `${(hoverMix / 100).toFixed(2)}`);
  root.style.setProperty("--zs-hover-even-alpha", `${(hoverEvenMix / 100).toFixed(2)}`);

  const outlineOn = preset.hoverOutline !== false;
  root.style.setProperty("--zs-outline-alpha-odd", outlineOn ? "0.28" : "0");
  root.style.setProperty("--zs-outline-alpha-even", outlineOn ? "0.32" : "0");
  root.style.setProperty("--zs-outline-mix-odd", outlineOn ? "22%" : "0%");
  root.style.setProperty("--zs-outline-mix-even", outlineOn ? "26%" : "0%");
}

function readStoredConfig() {
  return new Promise((resolve) => {
    chrome.storage.sync.get([ZSConfig.STORAGE_KEY], (result) => {
      resolve(ZSConfig.normalizeConfig(result?.[ZSConfig.STORAGE_KEY]));
    });
  });
}

async function refreshFromStorage() {
  const config = await readStoredConfig();
  const hostname = globalThis.location.hostname;
  if (!config.globalEnabled) {
    clearPreset();
    return;
  }

  const siteOverride = resolveSiteOverrideForHost(config, hostname);
  if (siteOverride?.enabled === false) {
    clearPreset();
    return;
  }

  const preset = siteOverride ?? config.default;
  applyPreset(preset);
}

// The content script has no UI of its own, so a storage failure cannot be
// surfaced to the user; the last successfully applied preset stays in place
// and the error is logged for diagnostics.
function refreshFromStorageGuarded() {
  refreshFromStorage().catch((error) => {
    console.error("Zebra Stripes: failed to refresh from chrome.storage.sync", error);
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync") {
    return;
  }

  if (changes[ZSConfig.STORAGE_KEY]) {
    refreshFromStorageGuarded();
  }
});

refreshFromStorageGuarded();

// Classic Chrome content script: the browser has no module system, so this
// hook is inert there (`module` is undefined). Under Node (CommonJS) it lets
// the test suite require this file directly so native V8 coverage can record
// it; the exported helpers are the same closures the classic path uses.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getHostCandidates,
    resolveSiteOverrideForHost,
    clearPreset,
    applyPreset,
    readStoredConfig,
    refreshFromStorage,
  };
}
