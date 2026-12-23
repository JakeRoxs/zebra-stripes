'use strict';

/**
 * Focused regression guard for the table-row selectors in content.css.
 *
 * Interactive ARIA grids are often tables whose cells carry their own
 * semantic colors and layout. Generic `main table tbody tr` rules override
 * those, so every table-row selector must exclude `role="grid"` tables.
 *
 * These tests parse the shipped stylesheet as text — no DOM, no third-party
 * parser, no new dependencies — and fail if a contribution-calendar-unsafe
 * row selector is reintroduced.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CSS_PATH = path.join(ROOT, 'content.css');

/** ARIA role whose table-owned colors/layout must be left intact. */
const EXCLUDED_ROLE = 'grid';
/** The exact exclusion fragment each table-row selector must carry. */
const EXCLUSION = `table:not([role="${EXCLUDED_ROLE}"]) tbody tr`;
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
  return ruleSelectors(css).filter((sel) => /\btbody\s+tr\b/.test(sel));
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

  const unsafe = selectors.filter((sel) => !sel.includes(EXCLUSION));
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
  // Odd/even striping and hover highlighting must still be present for tables
  // that are NOT the contribution calendar.
  for (const fragment of [
    `:not([role="${EXCLUDED_ROLE}"]) tbody tr:nth-child(odd)`,
    `:not([role="${EXCLUDED_ROLE}"]) tbody tr:nth-child(even)`,
    `:not([role="${EXCLUDED_ROLE}"]) tbody tr:nth-child(odd):hover`,
    `:not([role="${EXCLUDED_ROLE}"]) tbody tr:nth-child(even):hover`,
  ]) {
    assert.ok(css.includes(fragment), `missing row selector: ${fragment}`);
  }
  // Cells must stay covered too, not just rows.
  assert.ok(
    css.includes(`tbody tr:nth-child(odd) > :is(td, th)`) ||
      css.includes(`tbody tr:nth-child(odd):hover > :is(td, th)`),
    'direct td/th rules must remain',
  );
});

test('the adaptive color-mix block excludes interactive grids too', () => {
  // The @supports fallback and the adaptive block must both carry the
  // exclusion; guarding only one path would still break the calendar.
  const css = readCss();
  const supportsStart = css.indexOf('@supports');
  assert.ok(supportsStart !== -1, 'the adaptive color-mix block must exist');

  const block = css.slice(supportsStart);
  const selectors = ruleSelectors(block).filter((sel) => /\btbody\s+tr\b/.test(sel));
  assert.ok(selectors.length > 0, 'the adaptive block must still style table rows');
  for (const sel of selectors) {
    assert.ok(
      sel.includes(EXCLUSION),
      `adaptive rule missing the exclusion: ${sel}`,
    );
  }
});
