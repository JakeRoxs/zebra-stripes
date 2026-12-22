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
  const evenMix = clamp(Number(preset.evenMix), 0, 30);
  const hoverMix = clamp(Number(preset.hoverMix), 0, 40);
  const hoverEvenMix = clamp(Math.max(hoverMix, evenMix + 8), 0, 40);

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
    chrome.storage.sync.get([STORAGE_KEY], (result) => {
      resolve(normalizeConfig(result?.[STORAGE_KEY]));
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

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync") {
    return;
  }

  if (changes[STORAGE_KEY]) {
    refreshFromStorage();
  }
});

refreshFromStorage();
