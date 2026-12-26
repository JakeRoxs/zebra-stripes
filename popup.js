// The config normalization layer (STORAGE_KEY, DEFAULT_PRESET, clamp,
// normalizePreset, normalizeSiteOverride, normalizeConfig) lives in
// shared/config.js, loaded before this script. Access it via the ZSConfig
// namespace to avoid redeclaring shared globals.

const SAVE_DEBOUNCE_MS = 150;

let currentHost = "";
let activeEls = null;
/**
 * The last config read from storage (or written by this popup). Kept so the
 * preview and toggle can resolve the override that would apply *after* the
 * form's current siteEnabled state, including parent-domain inheritance.
 */
let currentConfig = null;

// Save pipeline state. Rapid slider input queues the latest form state; a
// single worker persists it so only one storage write is ever in flight.
// `lastPersistedSnapshot` is the guard that stops the worker from rewriting
// an identical config over and over.
let saveTimer = null;
let statusTimer = null;
let pendingSave = null;
let saveWorkerPromise = null;
let lastPersistedSnapshot = null;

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
    defaultHoverHint: document.getElementById("defaultHoverHint"),
    siteHoverHint: document.getElementById("siteHoverHint"),
    siteLabel: document.getElementById("siteLabel"),
    preview: document.getElementById("preview"),
    previewStatus: document.getElementById("previewStatus"),
    toggleSite: document.getElementById("toggleSite"),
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

/** Write a range value only when it actually differs. */
function setRangeValue(el, value) {
  if (!el) {
    return;
  }
  const next = String(value);
  if (el.value !== next) {
    el.value = next;
  }
}

/**
 * Update one hover control's native `min` and hint text.
 *
 * Deliberately never touches `.value`: the caller decides when the value is
 * written relative to the new min. A native range clamps an assigned value
 * against the `min` in effect at the moment of assignment, so a stale min
 * would silently eat an incoming value that the next sync could never restore.
 *
 * The hint is only rewritten when the text actually changes, so a steady drag
 * does not hammer the DOM.
 */
function syncHoverFloor(evenEl, hoverEl, hintEl) {
  if (!hoverEl) {
    return;
  }

  const floor = ZSConfig.hoverFloor(evenEl ? evenEl.value : undefined);
  const min = String(floor);
  if (hoverEl.min !== min) {
    hoverEl.min = min;
  }

  if (hintEl) {
    const text =
      `Hover tint floor: ${floor}% (even-row tint plus ` +
      `${ZSConfig.HOVER_FLOOR_OFFSET} percentage points).`;
    if (hintEl.textContent !== text) {
      hintEl.textContent = text;
    }
  }
}

/**
 * Apply a normalized preset to one even/hover pair.
 *
 * Order matters. Set the even mix first, sync the hover `min` from it, and only
 * then write the hover value. Assigning the hover value before the min is
 * updated lets a high-to-low transition (reset, import, or an inherited
 * override being replaced) clamp the incoming value against a floor that is
 * about to be lowered.
 */
function applyPresetPair(evenEl, hoverEl, hintEl, preset) {
  if (!hoverEl || !preset) {
    return;
  }
  setRangeValue(evenEl, preset.evenMix);
  syncHoverFloor(evenEl, hoverEl, hintEl);
  setRangeValue(hoverEl, preset.hoverMix);
}

/**
 * Drag-time clamp. The min is already current here, so a value below the floor
 * is the user's own drag and gets pulled back up.
 */
function clampHoverValue(hoverEl, floor) {
  const current = Number(hoverEl.value);
  if (Number.isFinite(current) && current < floor) {
    hoverEl.value = String(floor);
  }
}

function syncHoverBounds(els) {
  for (const [evenEl, hoverEl, hintEl] of [
    [els.defaultEven, els.defaultHover, els.defaultHoverHint],
    [els.siteEven, els.siteHover, els.siteHoverHint],
  ]) {
    if (!hoverEl) {
      continue;
    }
    syncHoverFloor(evenEl, hoverEl, hintEl);
    clampHoverValue(hoverEl, ZSConfig.hoverFloor(evenEl ? evenEl.value : undefined));
  }
}

function setSiteControlsEnabled(els, enabled) {
  els.siteEven.disabled = !enabled;
  els.siteHover.disabled = !enabled;
  els.siteOutline.disabled = !enabled;
}

/** The global default preset as currently shown in the form. */
function formDefaultPreset(els) {
  return ZSConfig.normalizePreset({
    evenMix: els.defaultEven.value,
    hoverMix: els.defaultHover.value,
    hoverOutline: els.defaultOutline.checked,
  });
}

/** The per-site preset as currently shown in the form. */
function formSitePreset(els) {
  return ZSConfig.normalizePreset({
    evenMix: els.siteEven.value,
    hoverMix: els.siteHover.value,
    hoverOutline: els.siteOutline.checked,
  });
}

/**
 * Sync the disabled/enabled state of the per-site controls.
 *
 * The per-site mix fields are only editable when the user has deliberately
 * checked "Use override for this host"; an inherited parent override is
 * display-only, so its values are shown but not editable.
 */
function refreshSiteUiState(els) {
  const hasHost = Boolean(currentHost);
  const siteOverrideEnabled = hasHost && Boolean(els.siteEnabled.checked);
  els.siteEnabled.disabled = !hasHost;
  els.siteActive.disabled = !siteOverrideEnabled;
  setSiteControlsEnabled(els, siteOverrideEnabled && Boolean(els.siteActive.checked));
  if (els.toggleSite) {
    els.toggleSite.disabled = !hasHost;
  }
}

/**
 * The config the popup would persist if the user saved right now: the last
 * stored config with the form's current state applied. The preview and the
 * one-click toggle resolve against this so they reflect unsaved edits — in
 * particular unchecking "Use override for this host", which must immediately
 * fall back to the inherited parent override or the default preset.
 *
 * Fields the caller did not supply are left at their stored values, so a
 * partially-specified element set still resolves correctly.
 */
function projectFormConfig(els) {
  const config = currentConfig
    ? JSON.parse(JSON.stringify(currentConfig))
    : ZSConfig.normalizeConfig({});

  if (!els?.globalEnabled) {
    return config;
  }
  config.globalEnabled = Boolean(els.globalEnabled.checked);

  if (els.defaultEven && els.defaultHover && els.defaultOutline) {
    config.default = formDefaultPreset(els);
  }

  if (!currentHost) {
    return config;
  }

  // A partially-specified element set cannot be projected; leave sites alone.
  if (!els.siteEnabled) {
    return config;
  }

  // Unchecking "Use override for this host" must immediately drop the exact
  // override so the resolver falls back to the inherited parent or the
  // default preset.
  if (!els.siteEnabled.checked) {
    delete config.sites[currentHost];
    return config;
  }

  if (els.siteActive && els.siteEven && els.siteHover && els.siteOutline) {
    config.sites[currentHost] = {
      enabled: Boolean(els.siteActive.checked),
      ...formSitePreset(els),
    };
    return config;
  }

  // Only the enable checkbox is known: keep the stored preset and flip the
  // enabled flag rather than inventing mix values.
  const stored = config.sites[currentHost];
  if (els.siteActive && stored) {
    config.sites[currentHost] = { ...stored, enabled: Boolean(els.siteActive.checked) };
    return config;
  }

  delete config.sites[currentHost];
  return config;
}

/**
 * The override that actually applies to the current host right now.
 *
 * When the user has checked "Use override for this host" the form's own
 * per-site values are authoritative. Otherwise the popup falls back to the
 * shared exact-then-parent resolver over the config the form would persist,
 * so an inherited parent override is reflected even though the form shows it
 * as display-only.
 *
 * Returns `{ source, host, enabled }` where source is "exact", "inherited",
 * or "none".
 */
function resolveSiteState(els) {
  if (!currentHost) {
    return { source: "none", host: "", enabled: true };
  }

  const resolution = ZSConfig.resolveSiteOverride(projectFormConfig(els), currentHost);
  if (!resolution) {
    return { source: "none", host: "", enabled: true };
  }

  return {
    source: resolution.exact ? "exact" : "inherited",
    host: resolution.host,
    enabled: resolution.override.enabled !== false,
  };
}

/** Whether the current host is effectively enabled, independent of the global gate. */
function siteSettingActive(els) {
  return resolveSiteState(els).enabled;
}

/** The preset the preview and toggle must seed from for the current state. */
function sitePresetFor(els, state) {
  if (state.source === "none") {
    return formDefaultPreset(els);
  }
  if (state.source === "inherited") {
    // The inherited override is display-only; show its own preset rather than
    // whatever the disabled form fields happen to hold from an earlier edit.
    const resolution = ZSConfig.resolveSiteOverride(projectFormConfig(els), currentHost);
    if (resolution && !resolution.exact) {
      return ZSConfig.normalizePreset(resolution.override);
    }
  }
  return formSitePreset(els);
}

/** Deterministic label for the one-click current-site toggle. */
function updateToggleLabel(els) {
  if (!els.toggleSite) {
    return;
  }
  const label = siteSettingActive(els)
    ? "Turn off for this site"
    : "Turn on for this site";
  if (els.toggleSite.textContent !== label) {
    els.toggleSite.textContent = label;
  }
}

/**
 * One-click disable/re-enable of Zebra Stripes for the current host.
 *
 * A click promotes the host to an exact override carrying the inverse of its
 * currently effective enabled state, seeded from the preset already displayed
 * in the form so nothing the user can see changes. This covers inherited
 * parent overrides as well as exact ones and the no-override default case.
 * globalEnabled, the default preset, and every other host are never modified;
 * the change flows through the normal coalesced save pipeline. When
 * globalEnabled is off the local site setting can still be changed, but
 * global styling remains off.
 */
function handleToggleSiteClick(els) {
  if (!currentHost) {
    return;
  }
  const state = resolveSiteState(els);
  const preset = sitePresetFor(els, state);
  els.siteEnabled.checked = true;
  els.siteActive.checked = !state.enabled;
  applyPresetPair(els.siteEven, els.siteHover, els.siteHoverHint, preset);
  els.siteOutline.checked = preset.hoverOutline !== false;
  syncHoverBounds(els);
  updateValueLabels(els);
  refreshSiteUiState(els);
  updateSiteSourceLabel(els);
  updateToggleLabel(els);
  applyPreview(els);
  requestSave(els);
}

// ---------------------------------------------------------------------------
// Live preview
//
// The four preview rows mirror what content.css paints for a table: an even
// row tint, a stronger hover tint, and a per-parity hover outline. The popup
// reflects the *effective* preset — the site override when one is enabled and
// active, otherwise the global default — so the preview never disagrees with
// what the extension will actually apply.
//
// Values are written as CSS custom properties on #preview rather than
// re-rendering rows, which keeps the preview cheap and lets the stylesheet
// own the tint/outline math. When stripes are off (global toggle unchecked, or
// a site override explicitly inactive) every mix drops to 0% and the state
// attribute tells the CSS to render the preview inert.
// ---------------------------------------------------------------------------

function computePreviewState(els) {
  const state = resolveSiteState(els);

  if (!els.globalEnabled.checked) {
    // The global gate wins, but the resolved source domain is still reported
    // so the status never implies the values belong to the current host.
    return {
      active: false,
      source: "default",
      reason: "global",
      host: state.host,
      inherited: state.source === "inherited",
    };
  }
  if (state.source === "none") {
    return { active: true, source: "default", reason: "default" };
  }

  const inherited = state.source === "inherited";
  if (!state.enabled) {
    return { active: false, source: "site", reason: "site-inactive", host: state.host, inherited };
  }
  return { active: true, source: "site", reason: "site", host: state.host, inherited };
}

function previewPreset(els, state) {
  // Accept the legacy string source as well as the full preview state object.
  const resolved = typeof state === "string" ? { source: state } : state;
  if (resolved.source === "site") {
    // The preview state carries its own reason/host/inherited fields rather
    // than the resolver's source vocabulary; translate so sitePresetFor picks
    // the inherited override's own preset instead of the disabled form fields.
    return sitePresetFor(els, {
      source: resolved.inherited ? "inherited" : "exact",
      host: resolved.host,
    });
  }
  return formDefaultPreset(els);
}

/** Mirror content.js applyPreset so the preview matches the painted result. */
function previewMixValues(preset, active) {
  // Inert preview: every mix drops to zero so the stylesheet cannot paint a
  // tint the runtime would never apply.
  if (!active) {
    return {
      "--pv-even-mix": "0%",
      "--pv-hover-mix": "0%",
      "--pv-hover-even-mix": "0%",
      "--pv-outline-mix-odd": "0%",
      "--pv-outline-mix-even": "0%",
    };
  }

  const evenMix = ZSConfig.clamp(Number(preset.evenMix), 0, 30);
  const hoverMix = ZSConfig.clamp(Number(preset.hoverMix), 0, 40);
  const hoverEvenMix = ZSConfig.clamp(Math.max(hoverMix, evenMix + 8), 0, 40);
  const outlineOn = preset.hoverOutline !== false;

  return {
    "--pv-even-mix": `${evenMix}%`,
    "--pv-hover-mix": `${hoverMix}%`,
    "--pv-hover-even-mix": `${hoverEvenMix}%`,
    "--pv-outline-mix-odd": outlineOn ? "22%" : "0%",
    "--pv-outline-mix-even": outlineOn ? "26%" : "0%",
  };
}

function describePreviewSource(state) {
  // An inherited override is not this host's own setting, so the preview
  // names the domain it actually comes from. This applies even when the
  // global gate is off: the status must not imply the values belong to the
  // current host.
  const suffix = state.inherited ? ` (inherited from ${state.host})` : "";

  if (state.reason === "global") {
    return `Zebra Stripes is off${suffix}`;
  }
  if (state.source !== "site") {
    return "Previewing default settings";
  }

  return state.reason === "site-inactive"
    ? `Off for ${currentHost}${suffix}`
    : `Previewing ${currentHost}${suffix}`;
}

function previewAriaLabel(state, preset) {
  if (!state.active) {
    return `Preview of table row striping. Stripes are currently off. ${describePreviewSource(state)}`;
  }
  const outline = preset.hoverOutline !== false ? "on" : "off";
  return (
    `Preview of table row striping. Even row tint ${ZSConfig.clamp(Number(preset.evenMix), 0, 30)} percent, ` +
    `hover tint ${ZSConfig.clamp(Number(preset.hoverMix), 0, 40)} percent, hover outline ${outline}. ` +
    describePreviewSource(state)
  );
}

function applyPreview(els) {
  const preview = els.preview;
  const status = els.previewStatus;
  if (!preview || !status) {
    return;
  }

  const state = computePreviewState(els);
  const preset = previewPreset(els, state);
  preview.dataset.previewState = state.active ? "active" : "off";

  if (preview.style?.setProperty) {
    for (const [property, value] of Object.entries(previewMixValues(preset, state.active))) {
      preview.style.setProperty(property, value);
    }
  }

  status.textContent = describePreviewSource(state);
  preview.setAttribute("aria-label", previewAriaLabel(state, preset));
}

// ---------------------------------------------------------------------------
// Storage adapters
//
// chrome.storage.sync callback APIs report failures through
// chrome.runtime.lastError rather than throwing, so both adapters must inspect
// it inside the callback and reject; otherwise a failed read/write would look
// like success and the popup would claim "Saved" for data that never landed.
// ---------------------------------------------------------------------------

function storageFailure(message) {
  const lastError = chrome.runtime?.lastError;
  const detail = lastError?.message || message;
  return new Error(detail);
}

function readConfig() {
  return new Promise((resolve, reject) => {
    chrome.storage.sync.get([ZSConfig.STORAGE_KEY], (result) => {
      const lastError = chrome.runtime?.lastError;
      if (lastError) {
        reject(storageFailure("Settings read failed"));
        return;
      }
      currentConfig = ZSConfig.normalizeConfig(result?.[ZSConfig.STORAGE_KEY]);
      resolve(currentConfig);
    });
  });
}

function writeConfig(config) {
  return new Promise((resolve, reject) => {
    chrome.storage.sync.set({ [ZSConfig.STORAGE_KEY]: config }, () => {
      const lastError = chrome.runtime?.lastError;
      if (lastError) {
        reject(storageFailure("Settings write failed"));
        return;
      }
      currentConfig = config;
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

function formSnapshot(state) {
  return JSON.stringify(state);
}

function scheduleStatusClear(els) {
  if (statusTimer) {
    clearTimeout(statusTimer);
  }

  statusTimer = setTimeout(() => {
    els.status.textContent = "";
  }, 900);
}

function setStatus(els, message) {
  els.status.textContent = message;
  scheduleStatusClear(els);
}

function reportStorageError(els, error, message = "Could not save settings") {
  console.error("Zebra Stripes popup: storage operation failed", error);
  // A storage failure is a persistent condition, not a transient notice: it
  // stays on screen until the user makes another change or a write succeeds.
  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  els.status.textContent = message;
}

// ---------------------------------------------------------------------------
// Commit lock
//
// Import and reset are multi-step commits: a debounced slider save can fire
// *after* the commit's storage write and restore the pre-commit form state,
// silently reverting what the user just imported or reset. While a commit is
// in flight the popup sets `document.body.inert` (blocking real interaction in
// the browser) and `requestSave` drops any newly queued form state, so a stale
// debounce timer can never land over the commit. Restored in `finally`.
// ---------------------------------------------------------------------------

function beginCommit(els) {
  // A file read can finish while a reset is still committing.
  if (document.body.inert) {
    setStatus(els, "Settings are being updated. Try again shortly.");
    return false;
  }
  document.body.inert = true;
  return true;
}

function endCommit() {
  document.body.inert = false;
}

// ---------------------------------------------------------------------------
// Coalesced save pipeline
//
// Every input event records the latest form state and (re)arms a short
// debounce timer. When the timer fires — or when the popup is being torn
// down — the worker persists the newest queued state. Because the worker
// re-reads `pendingSave` on each pass, a newer edit that lands while a write
// is in flight replaces the stale one instead of being overwritten by it.
// ---------------------------------------------------------------------------

function applyFormStateToConfig(config, state) {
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

  return config;
}

function reflectSavedState(els, state) {
  applyPresetPair(els.defaultEven, els.defaultHover, els.defaultHoverHint, state.default);
  applyPresetPair(els.siteEven, els.siteHover, els.siteHoverHint, state.site);
  updateValueLabels(els);
}

function requestSave(els) {
  // A commit (import/reset) is in flight: drop newly queued form state so a
  // stale debounce timer cannot overwrite the committed config. Already-queued
  // state is drained by the commit's own flush, not dropped here.
  if (document.body.inert) {
    return;
  }

  pendingSave = getFormState(els);

  if (saveTimer) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    runSaveWorker(els).catch((error) => {
      console.error("Zebra Stripes popup: save worker failed", error);
    });
  }, SAVE_DEBOUNCE_MS);
}

function runSaveWorker(els) {
  if (saveWorkerPromise) {
    return saveWorkerPromise;
  }

  saveWorkerPromise = (async () => {
    try {
      while (pendingSave) {
        const state = pendingSave;
        pendingSave = null;
        const snapshot = formSnapshot(state);

        // Nothing changed since the last successful write; skip the round trip.
        if (snapshot === lastPersistedSnapshot) {
          continue;
        }

        let config;
        try {
          config = await readConfig();
        } catch (error) {
          reportStorageError(els, error);
          break;
        }

        // Stale-write guard: a newer edit arrived while we were reading, so
        // persisting this state would clobber it. Drop it and loop again.
        if (pendingSave && formSnapshot(pendingSave) !== snapshot) {
          continue;
        }

        applyFormStateToConfig(config, state);

        try {
          await writeConfig(config);
        } catch (error) {
          reportStorageError(els, error);
          break;
        }

        lastPersistedSnapshot = snapshot;
        if (!pendingSave) {
          reflectSavedState(els, state);
          setStatus(els, "Saved");
        }
      }
    } finally {
      saveWorkerPromise = null;
    }
  })();

  return saveWorkerPromise;
}

/**
 * Persist any queued state immediately, bypassing the debounce. Used on
 * popup teardown so the last edit is not lost when the document goes away.
 */
async function flushPendingSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!activeEls) {
    return;
  }
  if (saveWorkerPromise) {
    await saveWorkerPromise;
  }
  if (pendingSave) {
    await runSaveWorker(activeEls);
  }
}

function handlePopupClose() {
  flushPendingSave().catch((error) => {
    console.error("Zebra Stripes popup: teardown flush failed", error);
  });
}

function wirePopupCloseHandlers() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return;
  }
  window.addEventListener("pagehide", handlePopupClose);
  if (typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        handlePopupClose();
      }
    });
  }
}

// ---------------------------------------------------------------------------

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
  await flushPendingSave();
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

// ---------------------------------------------------------------------------
// Import validation
//
// ZSConfig.normalizeConfig is intentionally permissive: it coerces with
// Number() and treats every missing field as a default. That is the right
// contract for the extension's own stored data, which we write ourselves, but
// it is the wrong contract for an arbitrary file the user hands us. A corrupt
// or hand-edited export would silently collapse to defaults, and a stray "NaN"
// string would land in storage as 0.
//
// validateImportedConfig is the strict gate for untrusted files. Its errors
// become actionable status text; nothing is written and the form is not
// repopulated until the file validates. Only after validation does the cleaned
// shape reach normalizeConfig, so existing clamping of finite out-of-range
// values (evenMix 0-30, hoverMix 0-40) is preserved.
// ---------------------------------------------------------------------------

const IMPORT_SCHEMA = 1;
const MAX_HOST_KEY_LENGTH = 253;
const HOST_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;

function isValidHostKey(host) {
  if (host.length === 0 || host.length > MAX_HOST_KEY_LENGTH) {
    return false;
  }

  if (HOST_KEY_PATTERN.test(host)) {
    return true;
  }
  if (/\s|[/?#@]/.test(host)) {
    return false;
  }

  // URL.hostname, which the popup uses for site keys, returns bracketed IPv6
  // literals and preserves valid URL hostnames such as trailing-dot names and
  // underscores. Accept those exact host forms without allowing ports/paths.
  try {
    return new URL(`http://${host}/`).hostname.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

class ImportValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ImportValidationError";
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeValue(value) {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "an array";
  }
  if (typeof value === "object") {
    return "an object";
  }
  if (typeof value === "string") {
    return `"${value.slice(0, 20)}"`;
  }
  return String(value);
}

function describeSchema(value) {
  if (typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  return describeValue(value);
}

/** Accept a real finite number or a numeric string; reject NaN/Infinity/blank. */
function requireFiniteNumber(value, field, label) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed !== "" && Number.isFinite(Number(trimmed))) {
      return Number(trimmed);
    }
  }
  throw new ImportValidationError(`${field} for ${label} must be a finite number, got ${describeValue(value)}`);
}

function requireBoolean(value, field, label) {
  if (typeof value === "boolean") {
    return value;
  }
  throw new ImportValidationError(`${field} for ${label} must be true or false, got ${describeValue(value)}`);
}

/**
 * Validate one preset block (default settings or a site override). Unknown
 * fields are ignored; recognized fields must be well-typed or omitted.
 */
function validatePreset(input, label) {
  if (input === undefined) {
    return undefined;
  }
  if (!isPlainObject(input)) {
    throw new ImportValidationError(`${label} must be an object, got ${describeValue(input)}`);
  }

  const preset = {};
  for (const field of ["evenMix", "hoverMix"]) {
    if (input[field] !== undefined) {
      preset[field] = requireFiniteNumber(input[field], field, label);
    }
  }
  if (input.hoverOutline !== undefined) {
    preset.hoverOutline = requireBoolean(input.hoverOutline, "hoverOutline", label);
  }
  return preset;
}

function validateSiteOverride(input, host) {
  const label = `site override for "${host}"`;
  if (!isPlainObject(input)) {
    throw new ImportValidationError(`${label} must be an object, got ${describeValue(input)}`);
  }
  const preset = validatePreset(input, label);
  if (input.enabled !== undefined) {
    preset.enabled = requireBoolean(input.enabled, "enabled", label);
  }
  return preset;
}

function validateSites(input) {
  if (!isPlainObject(input)) {
    throw new ImportValidationError(`sites must be an object, got ${describeValue(input)}`);
  }

  const sites = {};
  const seenHosts = new Set();
  for (const [rawHost, override] of Object.entries(input)) {
    const host = rawHost.trim();
    if (!isValidHostKey(host)) {
      throw new ImportValidationError(`site name "${rawHost}" is not a valid hostname`);
    }
    const normalizedHost = host.toLowerCase();
    if (seenHosts.has(normalizedHost)) {
      throw new ImportValidationError(`duplicate site name "${rawHost}" (differs only in case)`);
    }
    seenHosts.add(normalizedHost);
    sites[host] = validateSiteOverride(override, host);
  }
  return sites;
}

/**
 * Strictly validate an imported document and return only the recognized,
 * well-typed fields so normalizeConfig sees the same shape it would for our
 * own exports. Throws ImportValidationError with a user-actionable message.
 */
function validateImportedConfig(raw) {
  if (!isPlainObject(raw)) {
    throw new ImportValidationError(`the file is not a settings object, got ${describeValue(raw)}`);
  }

  let source = raw;
  if (Object.hasOwn(raw, "schema")) {
    if (raw.schema !== IMPORT_SCHEMA) {
      throw new ImportValidationError(`unsupported export schema version ${describeSchema(raw.schema)}`);
    }
    if (!isPlainObject(raw.config)) {
      throw new ImportValidationError("the export is missing its config object");
    }
    source = raw.config;
  }

  const validated = {};
  if (source.globalEnabled !== undefined) {
    validated.globalEnabled = requireBoolean(source.globalEnabled, "globalEnabled", "the config");
  }
  const preset = validatePreset(source.default, "default");
  if (preset !== undefined) {
    validated.default = preset;
  }
  if (source.sites !== undefined) {
    validated.sites = validateSites(source.sites);
  }
  return validated;
}

function parseImportedConfig(text) {
  const raw = JSON.parse(text);
  return ZSConfig.normalizeConfig(validateImportedConfig(raw));
}

function describeImportError(error) {
  if (error instanceof ImportValidationError) {
    return error.message;
  }
  if (error instanceof SyntaxError) {
    return "invalid JSON file";
  }
  return "could not read the settings file";
}

async function readSelectedFile(file) {
  return file.text();
}

async function importConfigFromFile(els, file) {
  if (!file) {
    return;
  }

  let importedConfig;
  try {
    await flushPendingSave();
    const text = await readSelectedFile(file);
    importedConfig = parseImportedConfig(text);
  } catch (error) {
    // Malformed files get an actionable message naming the offending field;
    // a JSON parse failure stays distinct. Nothing has been written yet, so
    // stored settings and the form are untouched.
    console.error("Zebra Stripes popup: import failed", error);
    setStatus(els, `Import failed: ${describeImportError(error)}`);
    return;
  }

  // The commit lock starts here, after parsing: edits made while the file was
  // being read are already queued and drained below, but once the import is
  // validated no further form edit may queue a save that would fire over the
  // write and restore the pre-import state.
  if (!beginCommit(els)) return;
  try {
    // The file read may take long enough for another slider edit to arrive.
    // Drain that snapshot immediately before applying the imported config so
    // it cannot fire afterward and overwrite the import.
    await flushPendingSave();
    await writeConfig(importedConfig);

    lastPersistedSnapshot = null;
    populateForm(els, importedConfig, currentHost);
    setStatus(els, "Imported settings");
  } catch (error) {
    reportStorageError(els, error);
  } finally {
    endCommit();
  }
}

async function resetSiteToDefault(els) {
  if (!currentHost) {
    setStatus(els, "No site override available here");
    return;
  }

  // The reset is a commit: lock it end to end (flush included) so a slider
  // edit landing mid-reset cannot queue a stale save that fires afterward and
  // restores the override the user just deleted.
  if (!beginCommit(els)) return;
  try {
    await flushPendingSave();

    let config;
    try {
      config = await readConfig();
    } catch (error) {
      reportStorageError(els, error);
      return;
    }

    // Reset removes only an exact override for this host. Anything inherited
    // from a parent domain is left alone; the resolver then re-resolves and the
    // parent override becomes effective again.
    const resolution = ZSConfig.resolveSiteOverride(config, currentHost);
    if (!resolution?.exact) {
      currentConfig = config;
      populateForm(els, config, currentHost);
      setStatus(
        els,
        resolution
          ? `Already inheriting from ${resolution.host}`
          : "No override for this site",
      );
      return;
    }

    delete config.sites[currentHost];

    try {
      await writeConfig(config);
    } catch (error) {
      reportStorageError(els, error);
      return;
    }

    currentConfig = config;
    lastPersistedSnapshot = null;
    populateForm(els, config, currentHost);
    const inherited = ZSConfig.resolveSiteOverride(config, currentHost);
    setStatus(
      els,
      inherited
        ? `Reset this site; inheriting from ${inherited.host}`
        : "Reset this site to default",
    );
  } finally {
    endCommit();
  }
}

async function resetAllSettings(els) {
  // Same commit lock as resetSiteToDefault and import: the reset must be the
  // last write to land, not the first.
  if (!beginCommit(els)) return;
  try {
    await flushPendingSave();

    const resetConfig = ZSConfig.normalizeConfig({
      globalEnabled: true,
      default: ZSConfig.DEFAULT_PRESET,
      sites: {},
    });

    try {
      await writeConfig(resetConfig);
    } catch (error) {
      reportStorageError(els, error);
      return;
    }

    lastPersistedSnapshot = null;
    populateForm(els, resetConfig, currentHost);
    setStatus(els, "Reset all settings");
  } finally {
    endCommit();
  }
}

/**
 * When the exact override is unchecked, the per-site fields fall back to
 * display-only status. Mirror the resolved inherited (or default) preset into
 * them so the form never shows values the runtime would not apply.
 */
function syncSiteFieldsFromResolution(els) {
  const state = resolveSiteState(els);
  if (state.source === "exact") {
    return;
  }
  const preset = sitePresetFor(els, state);
  applyPresetPair(els.siteEven, els.siteHover, els.siteHoverHint, preset);
  els.siteOutline.checked = preset.hoverOutline !== false;
  els.siteActive.checked = state.enabled;
}

function wireSaveHandlers(els) {
  activeEls = els;
  wirePopupCloseHandlers();

  const onInput = () => {
    syncSiteFieldsFromResolution(els);
    // Clamp synchronously so the label and preview reflect the floored value
    // before any async save can write it back.
    syncHoverBounds(els);
    updateValueLabels(els);
    refreshSiteUiState(els);
    updateSiteSourceLabel(els);
    updateToggleLabel(els);
    applyPreview(els);
    requestSave(els);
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

  els.toggleSite.addEventListener("click", () => {
    handleToggleSiteClick(els);
  });

  els.resetSite.addEventListener("click", async () => {
    try {
      await resetSiteToDefault(els);
    } catch (error) {
      reportStorageError(els, error);
    }
  });

  els.exportConfig.addEventListener("click", async () => {
    try {
      await exportConfigToFile(els);
    } catch (error) {
      reportStorageError(els, error, "Could not export settings");
    }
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
    try {
      await resetAllSettings(els);
    } catch (error) {
      reportStorageError(els, error);
    }
  });
}

function populateForm(els, config, host) {
  currentHost = host;
  currentConfig = config;
  els.globalEnabled.checked = config.globalEnabled !== false;

  // Resolve through the shared exact-then-parent resolver so the popup shows
  // the same effective preset the content script applies. An inherited match
  // is display-only: siteEnabled stays unchecked until the user deliberately
  // promotes it to an exact override.
  const resolution = host ? ZSConfig.resolveSiteOverride(config, host) : null;
  const effectiveOverride = resolution?.override ?? null;
  const effectivePreset = ZSConfig.normalizePreset(effectiveOverride ?? config.default);
  const effectiveEnabled = effectiveOverride ? effectiveOverride.enabled !== false : true;

  els.siteLabel.textContent = describeSiteSource(host, resolution);
  els.siteActive.checked = effectiveEnabled;
  els.siteEnabled.checked = Boolean(resolution?.exact);
  applyPresetPair(els.siteEven, els.siteHover, els.siteHoverHint, effectivePreset);
  els.siteOutline.checked = effectivePreset.hoverOutline !== false;

  applyPresetPair(els.defaultEven, els.defaultHover, els.defaultHoverHint, config.default);
  els.defaultOutline.checked = config.default.hoverOutline !== false;

  if (host) {
    els.siteEnabled.disabled = false;
    els.resetSite.disabled = false;
    if (els.toggleSite) {
      els.toggleSite.disabled = false;
    }
  } else {
    els.siteActive.checked = true;
    els.siteEnabled.checked = false;
    els.siteEnabled.disabled = true;
    els.resetSite.disabled = true;
    if (els.toggleSite) {
      els.toggleSite.disabled = true;
    }
  }

  refreshSiteUiState(els);
  syncHoverBounds(els);
  updateValueLabels(els);
  updateToggleLabel(els);
  applyPreview(els);
}

/**
 * Source wording for the current host. "Exact override" is only claimed when
 * the resolved domain is the host itself; an inherited match names the domain
 * it comes from so the popup never implies the values belong to this host.
 */
function describeSiteSource(host, resolution) {
  if (!host) {
    return "Current host: unavailable";
  }
  if (!resolution) {
    return `Current host: ${host} (no override, using default settings)`;
  }
  if (resolution.exact) {
    return `Current host: ${host} (exact override)`;
  }
  return `Current host: ${host} (inherited from ${resolution.host})`;
}

function updateSiteSourceLabel(els) {
  if (!els.siteLabel) {
    return;
  }
  const resolution = currentHost
    ? ZSConfig.resolveSiteOverride(projectFormConfig(els), currentHost)
    : null;
  els.siteLabel.textContent = describeSiteSource(currentHost, resolution);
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
    SAVE_DEBOUNCE_MS,
    getElements,
    updateValueLabels,
    setSiteControlsEnabled,
    refreshSiteUiState,
    siteSettingActive,
    updateToggleLabel,
    handleToggleSiteClick,
    computePreviewState,
    previewPreset,
    previewMixValues,
    describePreviewSource,
    previewAriaLabel,
    applyPreview,
    resolveSiteState,
    projectFormConfig,
    sitePresetFor,
    describeSiteSource,
    readConfig,
    writeConfig,
    getCurrentHost,
    getFormState,
    scheduleStatusClear,
    setStatus,
    downloadTextFile,
    exportConfigToFile,
    parseImportedConfig,
    validateImportedConfig,
    ImportValidationError,
    readSelectedFile,
    importConfigFromFile,
    resetSiteToDefault,
    resetAllSettings,
    wireSaveHandlers,
    populateForm,
    init,
    // Test-only introspection into the coalescing pipeline.
    flushPendingSave,
  };
}
