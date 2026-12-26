'use strict';

/**
 * Focused regression guard for the table-row selectors in content.css.
 *
 * Four invariants must hold at all times:
 *
 * 1. Interactive ARIA grids are excluded. Every table-row selector must
 *    carry `table:not([role="grid"])`; a bare `table tbody tr` rewrite
 *    would tint the contribution calendar and destroy its per-cell colors.
 *
 * 2. Parity comes from `data-zs-parity="odd"|"even"` attributes written by
 *    content.js (todo 007), not CSS `nth-child()`. nth-child counts hidden
 *    rows, so a client-side filter can leave adjacent visible rows with
 *    identical stripes; the runtime attribute parity guarantees visible
 *    rows always alternate. No row selector may regress to nth-child.
 *
 * 3. Semantic row colors survive. Striping is a translucent gradient
 *    overlay painted via `background-image`. It never modifies the row's
 *    `background-color`, so site-set row colors (warning, success, error,
 *    selected) are preserved and merely tinted — not replaced. Odd rows
 *    are intentionally unstyled so the site's native background shows.
 *    If an opaque `background-color` rule or an odd-row clearing rule
 *    ever reappears, semantic cues are destroyed.
 *
 * 4. No cell-level painters. Striping is painted on the *row*, never on
 *    `td`/`th` cells. An opaque semantic cell background simply hides the
 *    translucent row tint — the cue wins over the stripe, which is the
 *    intended trade (todo 005).
 *
 * These tests parse the shipped stylesheet as text — no DOM, no third-party
 * parser, no new dependencies — and fail if any invariant is broken.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CSS_PATH = path.join(ROOT, 'content.css');

/** ARIA role whose table-owned colors/layout must be left intact. */
const EXCLUDED_ROLE = 'grid';
/** Fragment every table-row selector must carry (grid exclusion). */
const GRID_EXCLUSION = `table:not([role="${EXCLUDED_ROLE}"]) tbody`;
/** Fragment a naive rewrite would emit instead of the exclusion above. */
const UNEXCLUDED_FRAGMENT = 'table tbody tr';

/** Strip CSS comments so selector text can be compared literally. */
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Minimal CSS rule extractor. Tracks brace depth so nested rules inside
 * @supports are found; at-rule prelude text is filtered out by its leading
 * '@'. Declarations live inside braces and are never treated as selectors.
 */
function ruleSelectors(css) {
  const out = [];
  let depth = 0;
  let buf = '';
  for (const ch of css) {
    if (ch === '{') {
      depth += 1;
      const sel = buf.trim();
      if (sel && !sel.startsWith('@')) out.push(sel);
      buf = '';
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      buf = '';
      continue;
    }
    buf += ch;
  }
  return out;
}

/** Every selector that paints a table body row or one of its cells. */
function rowSelectors(css) {
  return ruleSelectors(css).filter((sel) => /\btbody\b[^{]*\btr\b/.test(sel));
}

function readCss() {
  return stripComments(fs.readFileSync(CSS_PATH, 'utf8'));
}

test('content.css exists and is readable', () => {
  assert.ok(fs.existsSync(CSS_PATH), 'content.css must exist');
  assert.ok(readCss().trim().length > 0, 'content.css must not be empty');
});

test('every table-row selector excludes interactive ARIA grids', () => {
  const selectors = rowSelectors(readCss());
  assert.ok(
    selectors.length > 0,
    'the stylesheet must still contain table-row selectors to guard',
  );

  const unsafe = selectors.filter((sel) => !sel.includes(GRID_EXCLUSION));
  assert.equal(
    unsafe.length,
    0,
    `row selectors missing :not([role="${EXCLUDED_ROLE}"]) must not be reintroduced:\n  ${unsafe.join('\n  ')}`,
  );

  // Belt and braces: the bare fragment must not appear anywhere in the file,
  // which catches a rewrite that drops the exclusion silently.
  assert.ok(
    !readCss().includes(UNEXCLUDED_FRAGMENT),
    'a bare "table tbody tr" selector must not exist; use the exclusion fragment',
  );
});

test('row selectors cover both native main and accessible role=main landmarks (todo 009)', () => {
  // The shared selector contract must stripe tables under either landmark
  // kind. A rewrite that drops one landmark form would silently stop
  // striping half of the accessible main containers on the web.
  const css = readCss();
  const rowRules = rowSelectors(css);
  assert.ok(rowRules.length > 0, 'row rules must exist');
  for (const sel of rowRules) {
    assert.ok(
      sel.includes('main table:not([role="grid"])'),
      `row selector must cover the native main landmark: ${sel}`,
    );
    assert.ok(
      sel.includes('[role="main"] table:not([role="grid"])'),
      `row selector must cover the accessible role=main landmark: ${sel}`,
    );
  }
});

test('the exclusion uses the semantic grid role rather than a site-specific class', () => {
  const css = readCss();
  // The exception is expressed once per row selector as a class negation.
  assert.ok(
    css.includes(`:not([role="${EXCLUDED_ROLE}"])`),
    `the stylesheet must exclude tables with role="${EXCLUDED_ROLE}"`,
  );
  // No host sniffing: the stylesheet is host-independent.
  for (const host of ['github.com', 'githubusercontent.com', 'github']) {
    assert.ok(
      !css.toLowerCase().includes(host),
      `content.css must not reference "${host}"; the exclusion is class-based`,
    );
  }
});

test('ordinary tables remain striped (no regression toward blanket removal)', () => {
  const css = readCss();
  // Even-row striping and hover highlighting must still be present for tables
  // that are NOT the contribution calendar. Odd rows are intentionally
  // unstyled (native site background), so only even/hover selectors are
  // required. Parity comes from the runtime-written data-zs-parity attribute
  // (todo 007), not CSS nth-child. The base even-row rule additionally
  // excludes tbodies the runtime marked as natively striped (todo 008).
  for (const fragment of [
    `:not([role="${EXCLUDED_ROLE}"]) tbody:not([data-zs-native-stripes="true"]) tr[data-zs-parity="even"]`,
    `:not([role="${EXCLUDED_ROLE}"]) tbody tr[data-zs-parity="odd"]:hover`,
    `:not([role="${EXCLUDED_ROLE}"]) tbody tr[data-zs-parity="even"]:hover`,
  ]) {
    assert.ok(css.includes(fragment), `missing row selector: ${fragment}`);
  }
});

test('the base even-row stripe excludes runtime-marked native tbodies', () => {
  // Todo 008: when the runtime detects clear native striping it writes
  // data-zs-native-stripes="true" on the tbody. Only the BASE even-row tint
  // may exclude those tbodies; hover tint and outline must stay active for
  // marked and unmarked tbodies alike so interaction feedback is uniform.
  const css = readCss();
  const baseEvenRules = ruleSelectors(css).filter(
    (sel) => sel.includes('data-zs-parity="even"') && !sel.includes(':hover'),
  );
  assert.ok(baseEvenRules.length > 0, 'base even-row rules must exist');
  for (const sel of baseEvenRules) {
    assert.ok(
      sel.includes('tbody:not([data-zs-native-stripes="true"])'),
      `base even-row rule must exclude native-marked tbodies: ${sel}`,
    );
  }

  const hoverRules = ruleSelectors(css).filter((sel) => sel.includes(':hover'));
  for (const sel of hoverRules) {
    assert.ok(
      !sel.includes('data-zs-native-stripes'),
      `hover/outline rules must stay active for native-marked tbodies: ${sel}`,
    );
  }
});

test('row striping uses runtime parity attributes, not CSS nth-child', () => {
  // nth-child() counts hidden rows, so a client-side filter can leave
  // adjacent visible rows with identical stripes. content.js writes
  // data-zs-parity on visible rows; the stylesheet must target that
  // attribute. A regression back to nth-child would reintroduce the bug.
  const css = readCss();
  const rowRules = rowSelectors(css);
  assert.ok(rowRules.length > 0, 'row rules must exist');
  for (const sel of rowRules) {
    assert.ok(
      sel.includes('data-zs-parity="even"') || sel.includes('data-zs-parity="odd"'),
      `row selector must target the runtime parity attribute: ${sel}`,
    );
    assert.ok(
      !sel.includes('nth-child'),
      `row selector must not use nth-child parity: ${sel}`,
    );
  }
});

test('no odd-row clearing — site row background-color is never removed', () => {
  // A `background-color: unset` (or any background-color) rule on odd rows
  // would clear semantic colors set directly on <tr> by the site. The tint
  // is painted via background-image gradient overlay only; background-color
  // on rows must not be touched at all.
  const css = readCss();
  const oddRowRules = ruleSelectors(css).filter(
    (sel) => /\btbody\s+tr\b/.test(sel) && sel.includes('data-zs-parity="odd"') && !sel.includes(':hover'),
  );
  for (const sel of oddRowRules) {
    assert.ok(
      !/background-color\s*:/.test(css.slice(css.indexOf(sel), css.indexOf(sel) + 400)),
      `odd-row rule must not set background-color: ${sel}`,
    );
  }
  assert.ok(
    !css.includes('background-color: unset'),
    'no rule may clear a row\'s background-color with unset',
  );
});

test('row tints use background-image overlay, not background-color', () => {
  // The translucent tint must be painted as a gradient overlay so the
  // row's own background-color (including semantic cue colors) is preserved
  // and merely composited under the tint — not replaced.
  const css = readCss();
  const rowRules = rowSelectors(css);
  for (const sel of rowRules) {
    const ruleStart = css.indexOf(sel);
    const ruleBody = css.slice(ruleStart, css.indexOf('}', ruleStart));
    assert.ok(
      !/background-color\s*:/.test(ruleBody),
      `row rule must not set background-color (use background-image gradient): ${sel}`,
    );
    assert.ok(
      /background-image\s*:\s*linear-gradient\(/.test(ruleBody),
      `row rule must paint the tint via background-image linear-gradient: ${sel}`,
    );
  }
});

test('striping is painted on rows only — no td/th cell rules', () => {
  // Semantic cue colors (warning, success, error, selected) are set on
  // cells by the site. If the extension paints a background on those same
  // cells with !important, the cue is replaced rather than merely tinted.
  // Row-level translucent tinting hides behind opaque cell backgrounds,
  // preserving the cue while still striping tables with transparent cells.
  const selectors = rowSelectors(readCss());
  const cellPainters = selectors.filter((sel) => /\b(td|th)\b/.test(sel));
  assert.equal(
    cellPainters.length,
    0,
    `cell-level rules must not paint backgrounds; semantic cue colors must survive:\n  ${cellPainters.join('\n  ')}`,
  );
});

test('no site-specific semantic classes are sniffed', () => {
  // The stylesheet must be host-independent: it cannot enumerate every site's
  // semantic class names. Detection is structural (row vs. cell), not lexical.
  const css = readCss().toLowerCase();
  for (const cls of ['status-warning', 'status-success', 'status-error', 'is-selected']) {
    assert.ok(
      !css.includes(cls),
      `content.css must not sniff semantic class "${cls}"`,
    );
  }
});

test('the adaptive color-mix block excludes interactive grids too', () => {
  // The @supports fallback and the adaptive block must both carry the
  // exclusion; guarding only one path would still break the calendar.
  const css = readCss();
  const supportsStart = css.indexOf('@supports');
  assert.ok(supportsStart !== -1, 'the adaptive color-mix block must exist');

  const block = css.slice(supportsStart);
  const selectors = ruleSelectors(block).filter((sel) => /\btbody\b[^{]*\btr\b/.test(sel));
  assert.ok(selectors.length > 0, 'the adaptive block must still style table rows');
  for (const sel of selectors) {
    assert.ok(
      sel.includes(GRID_EXCLUSION),
      `adaptive rule missing the exclusion: ${sel}`,
    );
  }
});

test('row tints are translucent so semantic row colors composite through', () => {
  const css = readCss();

  // Base fallback path must use translucent rgba in the gradient, not an
  // opaque color.
  assert.ok(
    css.includes('rgba(127, 127, 127, var(--zs-even-alpha))'),
    'base even-row tint must be translucent rgba',
  );

  // Adaptive path must mix with transparent so the tint composites over
  // whatever background exists, not just the page canvas color. The tint
  // color itself is `var(--zs-tint, var(--zs-text))`: content.js writes
  // --zs-tint per table from the sampled surface (todo 006); when unset the
  // chain falls back to the theme foreground so the stylesheet stays robust
  // without JS.
  assert.ok(
    css.includes('color-mix(in srgb, var(--zs-tint, var(--zs-text)) var(--zs-even-mix), transparent)'),
    'adaptive tint must mix with transparent, not the opaque surface',
  );

  // Every adaptive tint must carry the --zs-text fallback; a bare
  // var(--zs-tint) would render nothing on pages where the sampler never ran.
  assert.ok(
    !css.includes('color-mix(in srgb, var(--zs-tint) '),
    'adaptive tint must fall back to var(--zs-text) when --zs-tint is unset',
  );

  // The opaque surface variable must not appear in the adaptive block;
  // only the outline color may reference it.
  const supportsStart = css.indexOf('@supports');
  const block = css.slice(supportsStart);
  assert.ok(
    !block.includes('var(--zs-surface)'),
    'adaptive block must not reference the opaque surface color',
  );
});

test('disabled-site gating is intact', () => {
  // Every row-level tint rule must be gated behind the disabled-site
  // attribute so the fail-closed flash-prevention state (todo 003) still
  // works when content.js zeroes the variables.
  const css = readCss();
  const rowRules = rowSelectors(css);
  assert.ok(rowRules.length > 0, 'row rules must exist to gate');
  for (const sel of rowRules) {
    assert.ok(
      sel.includes(':not([data-zs-disabled="true"])'),
      `row rule missing disabled-site gate: ${sel}`,
    );
  }
});
