// The config normalization layer (STORAGE_KEY, DEFAULT_PRESET, clamp,
// normalizePreset, normalizeSiteOverride, normalizeConfig) lives in
// shared/config.js, loaded before this script. Access it via the ZSConfig
// namespace to avoid redeclaring shared globals.

let currentHost = "";
let saveTimer = null;

function getElements() {
  return {
    globalEnabled: document.getElementById("globalEnabled"),
    siteActive: document.getElementById("siteActive"),
    defaultEven: document.getElementById("defaultEven"),
    defaultHover: document.getElementById("defaultHover"),
    defaultEvenValue: document.getElementById("defaultEvenValue"),
    defaultHoverValue: document.getElementById("defaultHoverValue"),
    siteEnabled: document.getElementById("siteEnabled"),
    siteEven: document.getElementById("siteEven"),
    siteHover: document.getElementById("siteHover"),
    siteEvenValue: document.getElementById("siteEvenValue"),
    siteHoverValue: document.getElementById("siteHoverValue"),
    defaultOutline: document.getElementById("defaultOutline"),
    siteOutline: document.getElementById("siteOutline"),
    siteLabel: document.getElementById("siteLabel"),
    resetSite: document.getElementById("resetSite"),
    exportConfig: document.getElementById("exportConfig"),
    importConfig: document.getElementById("importConfig"),
    importFile: document.getElementById("importFile"),
    resetAll: document.getElementById("resetAll"),
    status: document.getElementById("status"),
  };
}

function updateValueLabels(els) {
  els.defaultEvenValue.textContent = String(els.defaultEven.value);
  els.defaultHoverValue.textContent = String(els.defaultHover.value);
  els.siteEvenValue.textContent = String(els.siteEven.value);
  els.siteHoverValue.textContent = String(els.siteHover.value);
}

function setSiteControlsEnabled(els, enabled) {
  els.siteEven.disabled = !enabled;
  els.siteHover.disabled = !enabled;
  els.siteOutline.disabled = !enabled;
}

function refreshSiteUiState(els) {
  const hasHost = Boolean(currentHost);
  const siteOverrideEnabled = hasHost && Boolean(els.siteEnabled.checked);
  const siteIsActive = siteOverrideEnabled && Boolean(els.siteActive.checked);
  els.siteEnabled.disabled = !hasHost;
  els.siteActive.disabled = !siteOverrideEnabled;
  setSiteControlsEnabled(els, siteIsActive);
}

function readConfig() {
  return new Promise((resolve) => {
    chrome.storage.sync.get([ZSConfig.STORAGE_KEY], (result) => {
      resolve(ZSConfig.normalizeConfig(result?.[ZSConfig.STORAGE_KEY]));
    });
  });
}

function writeConfig(config) {
  return new Promise((resolve) => {
    chrome.storage.sync.set({ [ZSConfig.STORAGE_KEY]: config }, () => {
      resolve();
    });
  });
}

async function getCurrentHost() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const urlString = tabs?.[0]?.url;
      if (!urlString) {
        resolve("");
        return;
      }

      try {
        const url = new URL(urlString);
        if (url.protocol === "http:" || url.protocol === "https:") {
          resolve(url.hostname.toLowerCase());
          return;
        }
      } catch {
        resolve("");
        return;
      }

      resolve("");
    });
  });
}

function getFormState(els) {
  return {
    globalEnabled: Boolean(els.globalEnabled.checked),
    siteActive: Boolean(els.siteActive.checked),
    default: ZSConfig.normalizePreset({
      evenMix: els.defaultEven.value,
      hoverMix: els.defaultHover.value,
      hoverOutline: els.defaultOutline.checked,
    }),
    siteEnabled: Boolean(els.siteEnabled.checked),
    site: ZSConfig.normalizePreset({
      evenMix: els.siteEven.value,
      hoverMix: els.siteHover.value,
      hoverOutline: els.siteOutline.checked,
    }),
  };
}

function scheduleStatusClear(els) {
  if (saveTimer) {
    clearTimeout(saveTimer);
  }

  saveTimer = setTimeout(() => {
    els.status.textContent = "";
  }, 900);
}

function setStatus(els, message) {
  els.status.textContent = message;
  scheduleStatusClear(els);
}

function downloadTextFile(filename, content) {
  const blob = new Blob([content], { type: "application/json" });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objectUrl);
}

async function exportConfigToFile(els) {
  const config = await readConfig();
  const payload = {
    schema: 1,
    exportedAt: new Date().toISOString(),
    config,
  };
  const timestamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const filename = `zebra-stripes-settings-${timestamp}.json`;
  downloadTextFile(filename, `${JSON.stringify(payload, null, 2)}\n`);
  setStatus(els, "Exported settings");
}

function parseImportedConfig(text) {
  const raw = JSON.parse(text);

  if (raw && typeof raw === "object" && raw.config) {
    return ZSConfig.normalizeConfig(raw.config);
  }

  return ZSConfig.normalizeConfig(raw);
}

async function readSelectedFile(file) {
  return file.text();
}

async function importConfigFromFile(els, file) {
  if (!file) {
    return;
  }

  try {
    const text = await readSelectedFile(file);
    const importedConfig = parseImportedConfig(text);
    await writeConfig(importedConfig);
    populateForm(els, importedConfig, currentHost);
    setStatus(els, "Imported settings");
  } catch {
    setStatus(els, "Import failed: invalid JSON file");
  }
}

async function resetSiteToDefault(els) {
  if (!currentHost) {
    setStatus(els, "No site override available here");
    return;
  }

  const config = await readConfig();
  delete config.sites[currentHost];
  await writeConfig(config);
  populateForm(els, config, currentHost);
  setStatus(els, "Reset this site to default");
}

async function resetAllSettings(els) {
  const resetConfig = ZSConfig.normalizeConfig({
    globalEnabled: true,
    default: ZSConfig.DEFAULT_PRESET,
    sites: {},
  });
  await writeConfig(resetConfig);
  populateForm(els, resetConfig, currentHost);
  setStatus(els, "Reset all settings");
}

async function saveFromForm(els) {
  const state = getFormState(els);
  const config = await readConfig();

  els.defaultEven.value = String(state.default.evenMix);
  els.defaultHover.value = String(state.default.hoverMix);
  els.siteEven.value = String(state.site.evenMix);
  els.siteHover.value = String(state.site.hoverMix);
  updateValueLabels(els);

  config.globalEnabled = state.globalEnabled;
  config.default = state.default;

  if (currentHost) {
    if (state.siteEnabled) {
      config.sites[currentHost] = {
        enabled: state.siteActive,
        ...state.site,
      };
    } else {
      delete config.sites[currentHost];
    }
  }

  await writeConfig(config);
  setStatus(els, "Saved");
}

function wireSaveHandlers(els) {
  const onInput = async () => {
    updateValueLabels(els);
    refreshSiteUiState(els);
    await saveFromForm(els);
  };

  els.globalEnabled.addEventListener("change", onInput);
  els.siteActive.addEventListener("change", onInput);
  els.defaultEven.addEventListener("input", onInput);
  els.defaultHover.addEventListener("input", onInput);
  els.siteEnabled.addEventListener("change", onInput);
  els.siteEven.addEventListener("input", onInput);
  els.siteHover.addEventListener("input", onInput);
  els.defaultOutline.addEventListener("change", onInput);
  els.siteOutline.addEventListener("change", onInput);

  els.resetSite.addEventListener("click", async () => {
    await resetSiteToDefault(els);
  });

  els.exportConfig.addEventListener("click", async () => {
    await exportConfigToFile(els);
  });

  els.importConfig.addEventListener("click", () => {
    els.importFile.value = "";
    els.importFile.click();
  });

  els.importFile.addEventListener("change", async () => {
    const file = els.importFile.files?.[0] || null;
    await importConfigFromFile(els, file);
  });

  els.resetAll.addEventListener("click", async () => {
    await resetAllSettings(els);
  });
}

function populateForm(els, config, host) {
  currentHost = host;
  els.globalEnabled.checked = config.globalEnabled !== false;
  els.siteLabel.textContent = host ? `Current host: ${host}` : "Current host: unavailable";

  els.defaultEven.value = String(config.default.evenMix);
  els.defaultHover.value = String(config.default.hoverMix);
  els.defaultOutline.checked = config.default.hoverOutline !== false;

  const siteOverride = host ? config.sites[host] : null;
  const siteEnabled = Boolean(siteOverride);
  const siteIsActive = siteEnabled ? siteOverride.enabled !== false : true;
  const effectiveSitePreset = ZSConfig.normalizePreset(siteOverride ?? config.default);

  els.siteActive.checked = siteIsActive;
  els.siteEnabled.checked = siteEnabled;
  els.siteEven.value = String(effectiveSitePreset.evenMix);
  els.siteHover.value = String(effectiveSitePreset.hoverMix);
  els.siteOutline.checked = effectiveSitePreset.hoverOutline !== false;

  if (host) {
    els.siteEnabled.disabled = false;
    els.resetSite.disabled = false;
  } else {
    els.siteActive.checked = true;
    els.siteEnabled.checked = false;
    els.siteEnabled.disabled = true;
    els.resetSite.disabled = true;
  }

  refreshSiteUiState(els);
  updateValueLabels(els);
}

async function init() {
  const els = getElements();
  const [config, host] = await Promise.all([readConfig(), getCurrentHost()]);

  populateForm(els, config, host);
  wireSaveHandlers(els);
}

init().catch((error) => {
  console.error("Zebra Stripes popup: failed to initialize", error);
  const status = document.getElementById("status");
  if (status) {
    status.textContent = "Settings failed to load";
  }
});

// Classic Chrome popup script: the browser has no module system, so this
// hook is inert there (`module` is undefined). Under Node (CommonJS) it lets
// the test suite require this file directly so native V8 coverage can record
// it; the exported helpers are the same closures the classic path uses.
// NOTE: requiring this file runs `init()` at load time, so the test harness
// must install fake document/chrome globals first and flush microtasks.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getElements,
    updateValueLabels,
    setSiteControlsEnabled,
    refreshSiteUiState,
    readConfig,
    writeConfig,
    getCurrentHost,
    getFormState,
    scheduleStatusClear,
    setStatus,
    downloadTextFile,
    exportConfigToFile,
    parseImportedConfig,
    readSelectedFile,
    importConfigFromFile,
    resetSiteToDefault,
    resetAllSettings,
    saveFromForm,
    wireSaveHandlers,
    populateForm,
    init,
  };
}
