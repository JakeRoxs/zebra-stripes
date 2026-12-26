// The config normalization layer (STORAGE_KEY, DEFAULT_PRESET, clamp,
// normalizePreset, normalizeSiteOverride, normalizeConfig) lives in
// shared/config.js, loaded before this script. Access it via the ZSConfig
// namespace to avoid redeclaring shared globals.

// content.css is injected at document_start, before the async storage read
// below resolves. Gate striping behind data-zs-disabled set synchronously at
// load time (fail closed): disabled pages never display extension styling,
// and applyPreset removes the flag only once stored config confirms the site
// is enabled. On a storage failure the flag stays set, so the safe default
// is "no stripes" rather than a flash.
document.documentElement.dataset.zsDisabled = "true";

// Candidate generation lives in shared/config.js so the popup and the runtime
// derive the same ordered host list; this thin wrapper preserves the existing
// content-script API surface and test coverage.
function getHostCandidates(hostname) {
  return ZSConfig.getHostCandidates(hostname);
}

/**
 * Thin wrapper over the shared resolver, kept for the existing test and API
 * surface. The shared `ZSConfig.resolveSiteOverride` is the single source of
 * truth for exact-then-parent host resolution; this only unwraps the override
 * object the runtime consumes.
 */
function resolveSiteOverrideForHost(config, hostname) {
  return ZSConfig.resolveSiteOverride(config, hostname)?.override ?? null;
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
  // Clear any per-table tint so a later re-enable samples fresh surfaces.
  clearSurfaceTints();
  // Tear down the visible-row parity engines (todo 007) so a later
  // re-enable re-discovers tables and reassigns parity from scratch.
  teardownParity();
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

  // Sample table surfaces once per preset application so the tint polarity
  // matches the real custom surface (todo 006). Guarded against missing DOM
  // APIs; the CSS `var(--zs-tint, var(--zs-text))` fallback covers failures.
  refreshSurfaceTints();

  // Register the visible-row parity engines (todo 007). Tables are discovered
  // by a scoped query; per-table observers recompute only the affected table.
  registerParity();
}

// ---------------------------------------------------------------------------
// Adaptive surface tint (todo 006)
//
// content.css mixes the tint from `var(--zs-tint, var(--zs-text))`. When no
// table was sampled, `--zs-tint` is unset and the CSS falls back to the
// site/theme foreground color — the pure-CSS path remains robust without JS.
// When a table IS sampled, we write a polarity-correct tint (white on dark
// surfaces, black on light surfaces) so the tint always contrasts with the
// actual surface, including custom themes whose colors are unknown to the
// extension.
//
// Sampling is scoped to tables under a main landmark — native <main> or
// accessible [role="main"] (todo 009) — never a document-wide scan — and
// runs once per theme change, not on a timer.
// ---------------------------------------------------------------------------

// One shared selector contract for todo 009: tables under either landmark
// kind are striped; tables outside any main landmark and interactive
// role="grid" tables are never touched. content.css mirrors this exactly
// (pinned by tests/content-css.test.js); tests pin the same strings here.
const MAIN_LANDMARKS = ['main', '[role="main"]'];
const MAIN_LANDMARK_SELECTOR = MAIN_LANDMARKS.join(', ');
const SURFACE_SELECTOR = MAIN_LANDMARKS
  .map((landmark) => `${landmark} table:not([role="grid"])`)
  .join(', ');
/** Rows owned by the table itself; nested-table rows are excluded. */
const OWNED_ROWS_SELECTOR = ':scope > tbody > tr';

/**
 * Parse a computed `rgb()/rgba()` string; returns null when unparseable.
 * Uses RegExp.exec (SonarLint S6594) instead of String.match; same behavior.
 */
const RGB_COLOR_PATTERN = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/;
function parseRgb(text) {
  const m = RGB_COLOR_PATTERN.exec(String(text || ""));
  if (!m) {
    return null;
  }
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

/** WCAG relative luminance of an sRGB color (0 = black, 1 = white). */
function luminance(color) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(color.r) + 0.7152 * lin(color.g) + 0.0722 * lin(color.b);
}

/** Pick a tint color that contrasts with the sampled surface. */
function tintForLuminance(lum) {
  return lum < 0.5 ? "rgb(255, 255, 255)" : "rgb(0, 0, 0)";
}

/**
 * Alpha at or above this counts as an opaque surface; translucent layers are
 * skipped and the ancestor walk continues.
 */
const OPAQUE_ALPHA = 0.95;

/** DOM node type for an element node (Node.ELEMENT_NODE). */
const ELEMENT_NODE = 1;

/**
 * Computed style for one node, resolved from the document's window with the
 * window as the receiver.
 *
 * `getComputedStyle` is a Window method — Document does not expose it — and
 * it throws on anything that is not an Element. Every computed-style read in
 * this script goes through here so the receiver and the Element-only contract
 * are handled in one place. Returns `undefined` when no window is available
 * (headless harnesses, detached documents), so callers fall back to their
 * CSS-only paths instead of guessing.
 */
function computedStyleOf(doc, node) {
  const win = doc?.defaultView;
  if (!node || typeof win?.getComputedStyle !== 'function') {
    return undefined;
  }
  return win.getComputedStyle(node);
}

/** True when the document's window can compute styles, as a real page can. */
function canComputeStyles(doc) {
  return typeof doc?.defaultView?.getComputedStyle === 'function';
}

/**
 * Effective custom surface for a row: walk the row and its ancestors toward
 * documentElement and return the nearest opaque computed background-color.
 * Transparent rows commonly sit inside a themed panel (e.g. a dark card on a
 * light page) whose background the row itself never declares; sampling only
 * the row would miss it. Returns null when no opaque ancestor exists.
 *
 * The walk stops at the Document node: `getComputedStyle` accepts Elements
 * only, so the root element is the last node sampled.
 */
function nearestOpaqueBackground(doc, row) {
  let node = row;
  let depth = 0;
  while (node && depth < 64) {
    if (node.nodeType !== ELEMENT_NODE) {
      break; // reached Document / DocumentFragment: no computed style
    }
    depth += 1;
    const cs = computedStyleOf(doc, node);
    const bg = parseRgb(cs?.backgroundColor);
    if (bg && bg.a >= OPAQUE_ALPHA) {
      return bg;
    }
    node = node.parentElement ?? node.parentNode;
  }
  return null;
}

/**
 * Sample one table's owned rows and return the tint that contrasts with the
 * effective surface, plus the number of rows found. `rowCount: 0` means the
 * table was empty at sample time; callers use that to leave the table
 * unmarked so it is resampled once rows appear later.
 */
function sampleTableTint(doc, table) {
  let rows;
  try {
    rows = table.querySelectorAll?.(OWNED_ROWS_SELECTOR) ?? [];
  } catch {
    // Browser without :scope support: fall back to a descendant query and
    // rely on the ownership guard below to skip nested-table rows.
    rows = table.querySelectorAll?.("tbody tr") ?? [];
  }
  const rowCount = rows.length;
  for (const row of rows) {
    // Ownership guard: skip rows that belong to a nested table.
    if (typeof row.closest === "function" && row.closest("table") !== table) {
      continue;
    }
    const bg = nearestOpaqueBackground(doc, row);
    if (!bg) {
      continue; // no opaque surface anywhere: fall back to CSS
    }
    return { tint: tintForLuminance(luminance(bg)), rowCount };
  }
  return { tint: null, rowCount };
}

/**
 * Sample one table's effective surface and write `--zs-tint` on it. Returns
 * `{ tint, rowCount }`; `tint` is null when the CSS fallback
 * (`var(--zs-text)`) applies. Without a window there is nothing to sample, so
 * the caller falls back to the stylesheet default.
 */
function sampleTableSurface(doc, table) {
  if (!canComputeStyles(doc)) {
    return { tint: null, rowCount: 0 };
  }
  const sampled = sampleTableTint(doc, table);
  if (sampled.tint) {
    table.style?.setProperty?.("--zs-tint", sampled.tint);
  } else {
    table.style?.removeProperty?.("--zs-tint");
  }
  return sampled;
}

/**
 * Sample the effective surface of each non-grid table's first *owned* row and
 * set `--zs-tint` on that table. The scoped selector (`:scope > tbody >
 * tr`) plus a closest-table guard excludes nested-table rows: an outer table
 * must never inherit its tint from an inner table's semantic cue color.
 * Tables with no known opaque surface anywhere in the ancestor chain keep the
 * CSS fallback (`var(--zs-text)`), so the site/theme foreground still drives
 * the tint when the real surface is unknown.
 *
 * Registered tables are marked `tintSampled` only when they had rows at sample
 * time, so a table discovered empty (or discovered after this sweep) is
 * resampled by the parity engine once rows exist.
 */
function refreshSurfaceTints() {
  const doc = globalThis.document;
  if (!doc || typeof doc.querySelectorAll !== "function") {
    return;
  }
  if (doc.documentElement?.dataset?.zsDisabled === "true") {
    return; // disabled pages never sample; CSS gate already blocks styling
  }

  let tables;
  try {
    tables = doc.querySelectorAll(SURFACE_SELECTOR);
  } catch {
    return;
  }
  if (!tables || tables.length === 0) {
    return;
  }

  for (const table of tables) {
    const { rowCount } = sampleTableSurface(doc, table);
    const entry = parityTables.get(table);
    if (entry) {
      entry.tintSampled = rowCount > 0;
    }
  }
}

/** Remove `--zs-tint` from every sampled table (used by clearPreset). */
function clearSurfaceTints() {
  const doc = globalThis.document;
  if (!doc || typeof doc.querySelectorAll !== "function") {
    return;
  }
  let tables;
  try {
    tables = doc.querySelectorAll(SURFACE_SELECTOR);
  } catch {
    return;
  }
  for (const table of tables ?? []) {
    table.style?.removeProperty?.("--zs-tint");
  }
}

/**
 * Re-run native-stripes detection across every registered table. Called from
 * the coalesced theme refresh so markers track live color changes; parity
 * itself is idempotent, so re-running the full table recompute is safe.
 */
function refreshNativeStripes() {
  const doc = globalThis.document;
  if (!canComputeStyles(doc)) {
    return;
  }
  for (const table of parityTables.keys()) {
    computeTableParity(doc, table);
  }
}

// Coalesce theme changes into a single scoped refresh; no polling, no timer
// loop — only mutations that actually change the theme schedule a refresh.
let surfaceRefreshTimer = null;
function scheduleSurfaceRefresh() {
  if (surfaceRefreshTimer !== null) {
    return;
  }
  surfaceRefreshTimer = setTimeout(() => {
    surfaceRefreshTimer = null;
    refreshSurfaceTints();
    refreshNativeStripes();
  }, 100);
}

// ---------------------------------------------------------------------------
// Native zebra detection (todo 008)
//
// A table whose visible rows already alternate between two clearly distinct
// opaque colors is preserving the site's own striping. The extension keeps
// assigning parity (so hover/outline stay active) but CSS suppresses the base
// even-row tint on marked tbodies via `tbody:not([data-zs-native-stripes])`.
//
// Detection samples at most the first 8 visible owned rows per tbody and uses
// the effective surface (nearestOpaqueBackground) — never the extension's own
// tint, which is painted via background-image only. The parity groups used
// for sampling mirror the visible-position parity the engine assigns, so a
// filter that hides a row shifts which rows count toward each mode.
//
// Heuristic limitations (documented, not inferred):
// - A table with fewer than 4 eligible opaque samples, or fewer than 2
//   samples in either parity group, is never detected.
// - One off-mode row (selected/semantic cue) is tolerated; two are not.
// - Native stripes expressed as gradients rather than opaque background
//   colors are invisible to the sampler.
// ---------------------------------------------------------------------------

const NATIVE_STRIPES_ATTRIBUTE = 'data-zs-native-stripes';
const NATIVE_SAMPLE_CAP = 8;
const NATIVE_MIN_SAMPLES = 4;
const NATIVE_MIN_PER_GROUP = 2;
const NATIVE_COLOR_DELTA = 16;
const NATIVE_MAX_OUTLIERS = 1;

function colorKey(bg) {
  return `${bg.r},${bg.g},${bg.b}`;
}

/** Most frequent color key in a sample list; null when empty. Ties: first. */
function modalColorKey(list) {
  const counts = new Map();
  let best = null;
  let bestCount = 0;
  for (const bg of list) {
    const key = colorKey(bg);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > bestCount) {
      bestCount = count;
      best = key;
    }
  }
  return best;
}

/**
 * True when one tbody's visible rows show clearly alternating native
 * striping: two modal opaque colors, at least 16 apart on any channel, with
 * at most one outlier across both parity groups.
 */
function detectNativeStripes(doc, group) {
  const samples = [];
  for (let i = 0; i < Math.min(group.length, NATIVE_SAMPLE_CAP); i += 1) {
    const bg = nearestOpaqueBackground(doc, group[i]);
    if (!bg) {
      continue; // transparent row: not an eligible sample
    }
    samples.push({ parity: i % 2 === 0 ? 'odd' : 'even', color: bg });
  }
  if (samples.length < NATIVE_MIN_SAMPLES) {
    return false;
  }
  const odd = samples.filter((s) => s.parity === 'odd').map((s) => s.color);
  const even = samples.filter((s) => s.parity === 'even').map((s) => s.color);
  if (odd.length < NATIVE_MIN_PER_GROUP || even.length < NATIVE_MIN_PER_GROUP) {
    return false;
  }
  const oddModal = modalColorKey(odd);
  const evenModal = modalColorKey(even);
  if (!oddModal || !evenModal) {
    return false;
  }
  let outliers = 0;
  for (const s of samples) {
    const expected = s.parity === 'odd' ? oddModal : evenModal;
    if (colorKey(s.color) !== expected) {
      outliers += 1;
    }
  }
  if (outliers > NATIVE_MAX_OUTLIERS) {
    return false;
  }
  const a = parseRgb(`rgb(${oddModal})`);
  const b = parseRgb(`rgb(${evenModal})`);
  if (!a || !b) {
    return false;
  }
  const delta = Math.max(
    Math.abs(a.r - b.r),
    Math.abs(a.g - b.g),
    Math.abs(a.b - b.b),
  );
  return delta >= NATIVE_COLOR_DELTA;
}

/**
 * Set/remove the native-stripes marker on a tbody. The marker attribute is
 * not in the parity observer's filter, so writing it never re-triggers the
 * engine (no self-trigger loop).
 */
function setNativeStripesMarker(table, tbody, detected) {
  const entry = parityTables.get(table);
  if (!entry) {
    return;
  }
  if (typeof tbody?.setAttribute !== 'function' || typeof tbody?.removeAttribute !== 'function') {
    return;
  }
  if (detected) {
    if (!entry.nativeStripes.has(tbody)) {
      entry.nativeStripes.add(tbody);
      tbody.setAttribute(NATIVE_STRIPES_ATTRIBUTE, 'true');
    }
    return;
  }
  if (entry.nativeStripes.delete(tbody)) {
    tbody.removeAttribute(NATIVE_STRIPES_ATTRIBUTE);
  }
}

/** Remove every native-stripes marker for one table (removal/teardown). */
function clearNativeStripesFor(table) {
  const entry = parityTables.get(table);
  if (!entry) {
    return;
  }
  for (const tbody of entry.nativeStripes) {
    tbody.removeAttribute?.(NATIVE_STRIPES_ATTRIBUTE);
  }
  entry.nativeStripes.clear();
}

// ---------------------------------------------------------------------------
// Visible-row parity (todo 007)
//
// CSS `nth-child()` counts hidden rows, so a client-side filter can leave
// adjacent visible rows with identical stripes. Instead, the runtime assigns
// `data-zs-parity="odd"|"even"` to each *visible* owned body row, in
// document order, independently per `<tbody>` (matching the nth-child reset
// semantics the stylesheet previously used). content.css then styles rows by
// this attribute, so hidden rows never disturb visible parity.
//
// Visibility is the computed `display !== "none"`, which covers the `hidden`
// attribute, inline `display:none`, and class-based `display:none`. Rows
// hidden via `visibility:hidden` or zero opacity still occupy layout and
// keep their parity slot. CSS-only visibility changes without a DOM
// mutation are out of scope (documented in the fixture).
//
// Observers are registered only while styling is enabled. Each table gets a
// subtree observer for row attributes (`class`, `style`, `hidden`) and
// childList changes; only the affected table is recomputed, coalesced.
// Table insertion/removal is discovered by a scoped query on the main
// landmarks (native <main> and [role="main"], todo 009), never a
// document-wide scan. Parity writes go to `data-zs-parity`, which is not
// in any observed attribute filter, so there is no self-trigger loop.
// ---------------------------------------------------------------------------

const PARITY_ATTRIBUTE = 'data-zs-parity';
const PARITY_ROW_ATTRIBUTES = ['class', 'style', 'hidden'];
const PARITY_COALESCE_MS = 100;

/** table -> { observer, timer, nativeStripes } for tables under parity styling. */
const parityTables = new Map();
/** row -> last observed computed display, for visibility-toggle detection. */
const parityVisibility = new WeakMap();
let parityDiscoveryTimer = null;
/** childList-only observers on main's ancestor chain (bounded, no subtree). */
let parityChainObservers = [];
/** childList+subtree observers on each current landmark (table-level discovery). */
let parityLandmarkObservers = [];
/** Currently tracked main landmarks (native <main> and [role="main"]). */
let parityLandmarks = new Set();
let parityBootstrapObserver = null;
let parityRegistered = false;

/**
 * Current main landmarks: every native <main> and every accessible
 * [role="main"] element (todo 009). querySelectorAll dedupes elements that
 * match both landmark forms (e.g. `<main role="main">`), so a nested or
 * overlapping landmark never yields duplicate entries.
 */
function findMainLandmarks() {
  const doc = globalThis.document;
  try {
    return [...(doc.querySelectorAll?.(MAIN_LANDMARK_SELECTOR) ?? [])];
  } catch {
    return [];
  }
}

/** Set-equality for landmark lists (order-independent). */
function sameLandmarks(next, current) {
  if (next.length !== current.size) {
    return false;
  }
  const set = new Set(next);
  for (const el of current) {
    if (!set.has(el)) {
      return false;
    }
  }
  return true;
}

function parityOwnedRows(table) {
  try {
    return table.querySelectorAll?.(':scope > tbody > tr') ?? [];
  } catch {
    // Browser without :scope support: descendant query plus ownership guard.
    return [...(table.querySelectorAll?.('tbody tr') ?? [])].filter(
      (row) => typeof row.closest === 'function' ? row.closest('table') === table : true,
    );
  }
}

function parityVisible(display) {
  if (display == null) {
    return false; // fail closed: visibility cannot be determined
  }
  return display !== 'none';
}

/** Write parity only when it actually changed (no redundant attribute churn). */
function setRowParity(row, parity) {
  if (typeof row.setAttribute !== 'function') {
    return;
  }
  if (row.getAttribute?.(PARITY_ATTRIBUTE) === parity) {
    return;
  }
  row.setAttribute(PARITY_ATTRIBUTE, parity);
}

function clearRowParity(row) {
  if (typeof row.removeAttribute !== 'function') {
    return;
  }
  if (row.getAttribute?.(PARITY_ATTRIBUTE) == null) {
    return;
  }
  row.removeAttribute(PARITY_ATTRIBUTE);
}

/**
 * Assign alternating parity to the visible owned rows of one table, grouped
 * per `<tbody>` in document order. Hidden rows are skipped entirely, so the
 * visible sequence always alternates even when the DOM contains hidden rows.
 * A row that became hidden has its stale parity marker cleared, so CSS does
 * not keep matching an attribute on an invisible row until the next
 * recompute.
 */
function computeTableParity(doc, table) {
  if (!canComputeStyles(doc)) {
    return; // no window: CSS fallback path only
  }
  const rows = parityOwnedRows(table);
  // A table discovered after the tint sweep (SPA route swap, dynamic insert)
  // was never sampled. Sample it here, once; tables that are still empty stay
  // unmarked so they resample when rows appear later.
  const entry = parityTables.get(table);
  if (entry && rows.length > 0 && !entry.tintSampled) {
    sampleTableSurface(doc, table);
    entry.tintSampled = true;
  }
  const groups = [];
  const byParent = new Map();
  for (const row of rows) {
    // Cache the computed display so the row-attribute observer can detect
    // actual visibility toggles without rescanning the whole table.
    const display = computedStyleOf(doc, row)?.display;
    parityVisibility.set(row, display);
    if (!parityVisible(display)) {
      clearRowParity(row);
      continue;
    }
    const parent = row.parentElement;
    let group = byParent.get(parent);
    if (!group) {
      group = [];
      byParent.set(parent, group);
      groups.push(group);
    }
    group.push(row);
  }
  for (const group of groups) {
    group.forEach((row, index) => setRowParity(row, index % 2 === 0 ? 'odd' : 'even'));
    // Todo 008: detect clear native striping per tbody and mark it so CSS
    // suppresses only the extension's base even-row tint (hover/outline
    // rules stay active for marked and unmarked tbodies alike).
    const tbody = group[0]?.parentElement;
    if (tbody) {
      setNativeStripesMarker(table, tbody, detectNativeStripes(doc, group));
    }
  }
}

/** Coalesced per-table recompute; one pending update per table at most. */
function scheduleTableParity(table) {
  const entry = parityTables.get(table);
  if (entry?.timer !== null) {
    return;
  }
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (parityTables.get(table) === entry) {
      computeTableParity(globalThis.document, table);
    }
  }, PARITY_COALESCE_MS);
}

/** True when a mutation target is an owned body row of this table. */
function isOwnedRow(target, table) {
  return target?.nodeName === 'TR' && target.closest?.('table') === table;
}

/** True when an attribute mutation can change an owned row's visibility.
 * Updates the cached display only when it actually changed.
 */
function attributeRecordAffectsParity(doc, record, table) {
  const row = record.target;
  if (!isOwnedRow(row, table)) {
    return false; // cell churn or foreign row: cannot affect this parity
  }
  const display = computedStyleOf(doc, row)?.display;
  if (display == null) {
    return true; // cannot determine: fail closed
  }
  if (display === parityVisibility.get(row)) {
    return false; // visibility unchanged: keep scanning the batch
  }
  parityVisibility.set(row, display);
  return true;
}

/**
 * True when a childList mutation touches this table's own structure: the
 * table itself, one of its own tbodies, or an owned row/tbody being added
 * or removed. Nested-table rows belong to the nested table (isolated by
 * `closest('table')`), so mutations there never reach this table.
 */
function childListRecordAffectsParity(record, table) {
  const target = record.target;
  if (target === table) {
    return true;
  }
  if (target?.nodeName === 'TBODY' && target.closest?.('table') === table) {
    return true;
  }
  const nodes = [...(record.addedNodes ?? []), ...(record.removedNodes ?? [])];
  return nodes.some((n) =>
    (n?.nodeName === 'TR' || n?.nodeName === 'TBODY') && n.closest?.('table') === table);
}

/**
 * Decide whether a table's observer callback should schedule a recompute.
 *
 * Attribute mutations matter only when they can change an owned row's
 * visibility: the `hidden` attribute, an inline `style` display change, or a
 * class-based display:none — all on the row itself. Cell-level churn (td/th
 * classes, styles) is ignored; it cannot affect row parity.
 *
 * ChildList mutations matter only when they can change owned-row or tbody
 * structure: the table itself, one of its own tbodies, or an owned row /
 * tbody being added or removed. Nested-table rows belong to the nested table
 * (isolated by `closest('table')`), so mutations there never reach this
 * table's recompute.
 */
function onTableMutations(records, table) {
  const doc = globalThis.document;
  for (const record of records) {
    if (!record) {
      continue;
    }
    if (record.type === 'attributes') {
      if (attributeRecordAffectsParity(doc, record, table)) {
        scheduleTableParity(table);
        return;
      }
      continue;
    }
    if (record.type === 'childList' && childListRecordAffectsParity(record, table)) {
      scheduleTableParity(table);
      return;
    }
  }
}

function registerTableObserver(table) {
  const entry = { observer: null, timer: null, nativeStripes: new Set(), tintSampled: false };
  try {
    entry.observer = new MutationObserver((records) => onTableMutations(records, table));
    entry.observer.observe(table, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: PARITY_ROW_ATTRIBUTES,
    });
  } catch {
    // MutationObserver unavailable: parity still applies at registration
    // time; later mutations fall back to the next preset application.
    entry.observer = null;
  }
  parityTables.set(table, entry);
  computeTableParity(globalThis.document, table);
}

/** Scoped discovery of eligible tables under the main landmarks; never document-wide. */
function discoverParityTables() {
  const doc = globalThis.document;
  if (!doc?.querySelectorAll) {
    return;
  }
  if (doc.documentElement?.dataset?.zsDisabled === 'true') {
    return; // disabled pages never register parity observers
  }
  let tables;
  try {
    tables = doc.querySelectorAll(SURFACE_SELECTOR);
  } catch {
    return;
  }
  const current = new Set(tables ?? []);
  for (const table of current) {
    if (!parityTables.has(table)) {
      registerTableObserver(table);
    }
  }
  // Direct iteration: the body only deletes the entry being visited, so
  // Map iteration semantics (a deleted entry is skipped) never drop a
  // live table.
  for (const [table, entry] of parityTables) {
    if (!current.has(table)) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      entry.observer?.disconnect?.();
      clearNativeStripesFor(table);
      parityTables.delete(table);
      for (const row of parityOwnedRows(table)) {
        clearRowParity(row);
      }
    }
  }
}

function scheduleDiscovery() {
  if (parityDiscoveryTimer !== null) {
    return;
  }
  parityDiscoveryTimer = setTimeout(() => {
    parityDiscoveryTimer = null;
    discoverParityTables();
  }, PARITY_COALESCE_MS);
}

/**
 * True when a changed node represents or contains an eligible table. A table
 * inserted/removed inside a freshly added/removed wrapper container (e.g. a
 * section) is still recognized, so discovery fires for wrapped changes too.
 */
function nodeMayContainTable(node) {
  if (!node) {
    return false;
  }
  if (node.nodeName === 'TABLE') {
    return true;
  }
  if (typeof node.matches === 'function' && node.matches('table')) {
    return true;
  }
  if (typeof node.querySelector === 'function' && node.querySelector('table')) {
    return true;
  }
  return false;
}

/**
 * Watch each current main landmark and its ancestor chain for table-level
 * insertion/removal and for landmark replacement (todo 009: native <main>
 * and [role="main"]). Chain observers are childList-only (no subtree, no
 * attributes) and bounded to the landmarks' ancestors up to documentElement
 * — table discovery is constrained by SURFACE_SELECTOR, but landmark-set
 * membership is rechecked with a document query after ancestor childList
 * changes. Table queries are scheduled only for likely table changes or a
 * changed landmark set.
 */
function onMainMutations(records) {
  for (const record of records) {
    if (record?.type !== 'childList') {
      continue;
    }
    for (const node of [...(record.addedNodes ?? []), ...(record.removedNodes ?? [])]) {
      // A directly-changed table/main, or a wrapper container that
      // represents/contains one, all trigger a scoped discovery.
      if (node?.nodeName === 'TABLE' || node?.nodeName === 'MAIN' || nodeMayContainTable(node)) {
        scheduleDiscovery();
        return;
      }
    }
  }
}

/** Any childList change on the chain: check whether a landmark was replaced. */
function onDiscoveryChainMutation() {
  const current = findMainLandmarks();
  if (current.length === 0) {
    return; // landmarks gone entirely: chain observers stay idle until one returns
  }
  if (!sameLandmarks(current, parityLandmarks)) {
    // SPA replaced or added a landmark: rebind the chain and resync.
    attachDiscoveryChain(current);
    scheduleDiscovery();
  }
}

function attachDiscoveryChain(landmarks) {
  detachDiscoveryChain();
  parityLandmarks = new Set(landmarks);
  const doc = globalThis.document;
  // Chain observers: childList-only on each unique ancestor up to
  // documentElement, used solely to detect landmark replacement (SPA route
  // swaps). Deduped so a nested landmark never double-watches a shared
  // ancestor.
  const chainNodes = new Set();
  for (const landmark of landmarks) {
    // Primary observer: childList+subtree on the landmark for table-level
    // discovery. This is bounded to the landmark subtree, never document-wide.
    try {
      const observer = new MutationObserver(onMainMutations);
      observer.observe(landmark, { childList: true, subtree: true });
      parityLandmarkObservers.push(observer);
    } catch {
      // Observer unavailable: chain observers plus coalesced discovery still
      // detect landmark changes; table discovery falls to the next refresh.
    }
    let node = landmark;
    while (node && node !== doc.documentElement && !chainNodes.has(node)) {
      chainNodes.add(node);
      try {
        const observer = new MutationObserver(onDiscoveryChainMutation);
        observer.observe(node, { childList: true });
        parityChainObservers.push({ observer, node });
      } catch {
        break;
      }
      node = node.parentElement;
    }
  }
}

function detachDiscoveryChain() {
  for (const observer of parityLandmarkObservers) {
    observer?.disconnect?.();
  }
  parityLandmarkObservers = [];
  for (const { observer } of parityChainObservers) {
    observer?.disconnect?.();
  }
  parityChainObservers = [];
  parityLandmarks = new Set();
}

/**
 * Bootstrap for late landmark creation (SPA route that renders the main
 * landmark later): watch documentElement childList+subtree until a main
 * landmark (native <main> or [role="main"]) appears. The callback only
 * queries for landmarks when a changed node may contain one, so ordinary
 * churn costs nothing beyond the cheap filter. The observer disconnects on
 * first detection; it is never re-installed once a landmark exists.
 */
function nodeMayContainMain(node) {
  if (!node) {
    return false;
  }
  if (node.nodeName === 'MAIN') {
    return true;
  }
  if (typeof node.matches === 'function' && node.matches(MAIN_LANDMARK_SELECTOR)) {
    return true;
  }
  if (typeof node.querySelector === 'function' && node.querySelector(MAIN_LANDMARK_SELECTOR)) {
    return true;
  }
  return false;
}

function installMainBootstrap() {
  const doc = globalThis.document;
  if (parityBootstrapObserver || typeof MutationObserver !== 'function') {
    return;
  }
  try {
    parityBootstrapObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record?.type !== 'childList') {
          continue;
        }
        const nodes = [...(record.addedNodes ?? []), ...(record.removedNodes ?? [])];
        if (!nodes.some(nodeMayContainMain)) {
          continue; // ordinary churn: no query
        }
        const landmarks = findMainLandmarks();
        if (landmarks.length > 0) {
          parityBootstrapObserver.disconnect();
          parityBootstrapObserver = null;
          attachDiscoveryChain(landmarks);
          scheduleDiscovery();
          return;
        }
      }
    });
    // subtree:true so a main nested under body/wrapper is detected; the
    // callback filters to changed nodes that may contain main.
    parityBootstrapObserver.observe(doc.documentElement, { childList: true, subtree: true });
  } catch {
    parityBootstrapObserver = null;
  }
}

/**
 * Register parity observers. Called only from applyPreset (styling enabled);
 * teardownParity runs from clearPreset (styling disabled).
 */
function registerParity() {
  const doc = globalThis.document;
  if (parityRegistered || !doc?.documentElement || typeof MutationObserver !== 'function') {
    return;
  }
  parityRegistered = true;
  discoverParityTables();
  const landmarks = findMainLandmarks();
  if (landmarks.length > 0) {
    attachDiscoveryChain(landmarks);
  } else {
    installMainBootstrap();
    doc.addEventListener?.('DOMContentLoaded', () => {
      if (!parityRegistered) {
        return;
      }
      discoverParityTables();
      const lateLandmarks = findMainLandmarks();
      if (lateLandmarks.length > 0) {
        attachDiscoveryChain(lateLandmarks);
      } else {
        installMainBootstrap();
      }
    }, { once: true });
  }
}

/** Disconnect every parity observer and strip parity attributes (clearPreset). */
function teardownParity() {
  parityRegistered = false;
  if (parityDiscoveryTimer !== null) {
    clearTimeout(parityDiscoveryTimer);
    parityDiscoveryTimer = null;
  }
  detachDiscoveryChain();
  parityBootstrapObserver?.disconnect?.();
  parityBootstrapObserver = null;
  for (const [table, entry] of parityTables) {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
    }
    entry.observer?.disconnect?.();
    clearNativeStripesFor(table);
    for (const row of parityOwnedRows(table)) {
      clearRowParity(row);
    }
  }
  parityTables.clear();
}

// Theme attribute names that indicate a real color-scheme change. Observed on
// both <html> and <body>; our own writes go to `data-zs-disabled` and table
// element styles, so no self-trigger loop. Body inline `style` is included:
// sites frequently carry their whole palette there.
const THEME_ATTRIBUTES = ["class", "data-zs-theme", "data-theme", "data-color-mode"];

let bodyObserverInstalled = false;

/**
 * Observe <body> theme attributes. At document_start <body> is usually not
 * yet parsed, so observeThemeChanges() defers this to a one-shot
 * DOMContentLoaded listener; the installed guard prevents duplicate
 * observers if it fires more than once.
 */
function observeBody() {
  const doc = globalThis.document;
  if (bodyObserverInstalled || !doc?.body || typeof MutationObserver !== "function") {
    return;
  }
  try {
    bodyObserverInstalled = true;
    const bodyObserver = new MutationObserver(scheduleSurfaceRefresh);
    bodyObserver.observe(doc.body, {
      attributes: true,
      attributeFilter: [...THEME_ATTRIBUTES, "style"],
    });
  } catch {
    bodyObserverInstalled = false;
    // Body absent or observer unsupported: root observer still covers
    // html-level theme switches.
  }
}

function observeThemeChanges() {
  const doc = globalThis.document;
  if (!doc?.documentElement || typeof MutationObserver !== "function") {
    return;
  }

  // Root: theme attributes plus root inline `style` (sites sometimes set the
  // whole palette there). Coalesced via scheduleSurfaceRefresh, so even a
  // burst of style writes produces exactly one scoped refresh.
  try {
    const observer = new MutationObserver(scheduleSurfaceRefresh);
    observer.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: [...THEME_ATTRIBUTES, "style"],
    });
  } catch {
    // MutationObserver unavailable (very old browsers): CSS fallback only.
  }

  // Body: many sites carry their theme class/styles on <body>. No childList,
  // no broad scanning — only the theme attributes plus inline style.
  if (doc.body) {
    observeBody();
  } else {
    // Body not parsed yet at document_start: install a one-shot hook.
    doc.addEventListener?.("DOMContentLoaded", observeBody, { once: true });
  }

  // OS-level scheme changes are not DOM mutations; matchMedia covers those.
  if (typeof globalThis.matchMedia === "function") {
    try {
      const mq = globalThis.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener?.("change", scheduleSurfaceRefresh);
    } catch {
      // matchMedia unsupported: rely on DOM mutation observation only.
    }
  }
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

// The content script runs at document_start, before tables exist. Sample
// surfaces once the DOM is ready, then again on every theme change via the
// mutation observer (coalesced, never polled).
if (typeof document !== "undefined" && document.readyState !== "loading") {
  refreshSurfaceTints();
} else {
  document.addEventListener?.("DOMContentLoaded", () => refreshSurfaceTints());
}
observeThemeChanges();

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
    // Adaptive surface tint sampler (Agendo 006)
    parseRgb,
    luminance,
    tintForLuminance,
    computedStyleOf,
    canComputeStyles,
    nearestOpaqueBackground,
    refreshSurfaceTints,
    clearSurfaceTints,
    scheduleSurfaceRefresh,
    observeThemeChanges,
    // Visible-row parity engine (Agendo 007)
    PARITY_ATTRIBUTE,
    parityOwnedRows,
    computeTableParity,
    discoverParityTables,
    registerParity,
    teardownParity,
    parityVisibility, // WeakMap invariant test hook
    // Native zebra detection (Agendo 008)
    NATIVE_STRIPES_ATTRIBUTE,
    detectNativeStripes,
    refreshNativeStripes,
  };
}
