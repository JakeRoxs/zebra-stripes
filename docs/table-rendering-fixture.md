# Table rendering fixture

A local HTML page that renders the fifteen table shapes the extension touches, so
maintainers can see what `content.css` actually produces instead of reasoning
about selectors. CSS selector tests prove the rules exist; they cannot show the
resulting pixels.

The fixture is a development tool. It is **not** part of the extension and is
never staged into `dist/` or packaged into a store ZIP.

## Opening it

The fixture lives at `tests/fixtures/table-rendering/index.html` and links the
repository's real `content.css` by relative path (`../../../content.css`). Open
it directly in a browser — no server, build step, Node, or extension install is
required:

```
xdg-open tests/fixtures/table-rendering/index.html    # Linux
open tests/fixtures/table-rendering/index.html         # macOS
start tests/fixtures/table-rendering/index.html        # Windows
```

It must stay inside the repository tree for the relative stylesheet link to
resolve. Copying the folder on its own will render unstyled.

The page carries controls that mirror `content.js` `applyPreset()`:

- **Theme** — switch between light and dark to check both color schemes.
- **Even row variation** / **Hover variation** — clamped the same way as the
  extension (even 0–30%, hover 0–40%, hover-even = max(hover, even + 8)).
- **Hover row outline** — on/off, matching the `hoverOutline` setting.
- **Simulate disabled site** — sets `data-zs-disabled="true"` and zeroes every
  `--zs-*` variable, reproducing the fail-closed state before storage resolves.
- **Custom surface tint** — the fixture JS mirrors content.js's todo 006
  surface sampler: it reads each table's computed row background and writes
  `--zs-tint` (white on dark surfaces, black on light). Tables whose rows are
  transparent keep the CSS fallback `var(--zs-text)`. Toggle the theme and
  watch the tint polarity flip with the surface, not the page. Example 9
  demonstrates this with two tables carrying custom opaque row backgrounds:
  the dark-surface table must show a white tint and the light-surface table
  a black tint, and the polarity must not change when the page theme changes.
  Example 10 demonstrates the ancestor-walk path: rows are fully transparent
  and the opaque surface sits on a parent panel, so the sampler walks up from
  each row to the nearest computed background with near-full opacity
  (mirroring the runtime `OPAQUE_ALPHA` threshold) before choosing polarity.
- **Visible-row parity** — the fixture JS mirrors content.js's todo 007
  parity engine: visible rows receive `data-zs-parity="odd"|"even"` by
  visible position within each `<tbody>`; hidden rows carry no parity
  attribute. Example 2 demonstrates filtering with toggles for hidden
  attribute, inline style, and class-based hiding.
- **Native zebra detection** — the fixture JS mirrors content.js's todo 008
  detector: each `<tbody>` is sampled for a clear two-color alternation, and
  marked `data-zs-native-stripes="true"` only when the signal is unambiguous.
  The extension then suppresses its base stripe tint on marked bodies while
  keeping hover tint and outline active. Examples 4 and 11 demonstrate both
  outcomes; see [Native zebra preservation](#native-zebra-preservation-todo-008)
  for the exact thresholds.

## Examples and expected results

Each section states its own expectation inline. Summary:

| # | Example | Expected |
|---|---------|----------|
| 1 | Ordinary table | Even rows tinted by `--zs-even-mix` against the page surface; odd rows keep the site's native background. Alternation visible without hovering. Also the uniform-table control for todo 008. |
| 2 | Filtered table | Visible rows alternate `data-zs-parity` by visible position; hidden rows carry no parity attribute, so filtering no longer breaks the alternation. **Agendo todo 007.** |
| 3 | Nested tables | Outer and inner tables stripe independently against the same surface; nesting must not collapse into one block. |
| 4 | Pre-striped table | The detector marks the `<tbody>` and the extension suppresses its base stripe tint, so the site's own alternating backgrounds survive in both themes. Hover tint and outline still apply via `data-zs-parity`. **Agendo todo 008.** |
| 5 | Sticky header | `thead` keeps an opaque background; it must not pick up row tint or the hover outline. |
| 6 | Status-colored rows | Cell-level severity colors remain visible over row tints; a row-level warning cue in the nested-table example remains visible under its tint, including on hover and in both themes. |
| 7 | Selected row | The selection cue stays distinguishable from the stripe tint on rest and hover, in both themes. |
| 8 | Interactive ARIA grid | Completely untouched: no row tint, hover tint, or outline. The site's own per-cell colors render as authored. |
| 9 | Custom surface tables | Tables with opaque custom row backgrounds the extension does not know. The fixture's mirrored sampler writes `--zs-tint` with the polarity that contrasts the *surface*, not the page: white tint on the dark-surface table and black tint on the light-surface table, in both themes. |
| 10 | Parent panel surfaces | Tables whose rows are fully transparent; the opaque surface lives on a parent `<div>` panel. The sampler walks each owned row up through its ancestors to the nearest opaque computed background, so the dark-panel table still gets a white tint and the light-panel table a black tint, in both themes. The dark panel, its header row, and caption use fixed contrasting foreground/surface colors so they remain readable in both page themes. |
| 11 | Uniform table (control) | Every row carries the same opaque background, so the todo 008 detector finds no alternating signal. No `data-zs-native-stripes` marker; the extension's base stripe tint applies as normal. This is the control proving detection does not over-trigger. |
| 12 | Table inside a `role="main"` landmark | A plain data table inside an accessible `[role="main"]` landmark that is **not** nested inside the native `<main>`. It must receive the same parity markers and tint as the tables inside native `<main>` — the landmark selector covers both forms. **Agendo todo 009.** |
| 13 | Interactive ARIA grid inside `role="main"` | An interactive grid placed inside the same `[role="main"]` landmark. It must remain completely untouched: landmark eligibility does not pull `role="grid"` tables back in. This is the negative case for todo 009. |
| 14 | Layout table outside the landmarks | A layout-style table in the page chrome, outside both the native `<main>` and any `[role="main"]` landmark. It must stay completely unstyled: no parity markers, no tint, no native-stripe marker. This is the scope-leak control for todo 009. |
| 15 | Keyboard focus row highlighting | Rows carry focusable links and buttons. Keyboard focus highlights the row with the same tint and outline as pointer hover; the highlight follows focus between rows and disappears when focus leaves the table. Focus and pointer hover can overlap on different rows simultaneously. **Agendo todo 013.** |

Example 8 is the visual counterpart to the text-level guard in
`tests/content-css.test.js`, which asserts every table-row selector carries
`table:not([role="grid"])`.

## Parity filtering support

The visible-row parity engine (todo 007) assigns `data-zs-parity="odd"` or
`"even"` to each visible body row, alternating by visible position within each
`<tbody>`. Parity resets independently per `<tbody>`.

The engine's DOM observer watches `class`, `style`, and `hidden` mutations on
owned `<tr>` elements only. A filter must therefore set those directly on each
row it wants to hide; changes anywhere else are invisible to it.

**Supported — set directly on each `<tr>`:**

- The `hidden` attribute
- Inline `style="display:none"`
- A class that sets `display:none` (e.g., `.row-hidden`)

**Not observed:**

- `class`, `style`, or `hidden` changes on a wrapper `<div>`, `<section>`,
  `<table>`, or `<tbody>`. Hiding an ancestor does not alter the per-tbody
  visible parity, but rows may retain their parity markers while the ancestor
  is hidden.
- CSS stylesheet or media-query-only display changes that do not mutate DOM
  attributes. The engine reads computed styles at refresh time but does not
  observe stylesheet mutations.

**Counted as visible** (occupy layout, so they still receive parity):

- `visibility:hidden`
- `opacity:0`

Interactive ARIA grids (`role="grid"`) are excluded from parity entirely.

## Accessible main landmarks (todo 009)

The extension's eligible-table selector covers descendant tables under **either**
landmark form — the native `<main>` element **or** an accessible
`[role="main"]` container — and excludes `table[role="grid"]` under both. Tables
outside both landmark forms are never touched, so layout tables in page chrome
keep their authored appearance.

The fixture demonstrates all three outcomes:

- **Example 12** — a plain data table inside a separate `[role="main"]` landmark
  (deliberately not nested inside the native `<main>`, so the positive case is
  unambiguous). It must receive the same parity markers and tint as the tables
  inside native `<main>`.
- **Example 13** — an interactive `role="grid"` table inside that same landmark.
  It must remain completely untouched; landmark eligibility does not override the
  grid exclusion.
- **Example 14** — a layout table outside both landmarks. It must stay completely
  unstyled; any marker or tint here means the selector scope leaked past the
  landmarks.

The fixture's mirrored scripts use the same combined selector
(`main table:not([role="grid"]), [role="main"] table:not([role="grid"])`) as the
runtime, so the fixture shows exactly what the runtime decides for each landmark
form.

## Keyboard focus row highlighting (todo 013)

The runtime treats `:focus-within` on a row as an alternate trigger for the hover
row treatment: the same stripe/hover tint and outline apply when a row contains
keyboard focus. Example 15 demonstrates the manual checks:

- **Within a row** — tab between the link and the button in a row; the row stays
  highlighted. The highlight follows the focused controls, not the pointer.
- **Between rows** — tab from one row's controls to the next; the highlight
  transfers to the row that now contains focus.
- **Leaving the table** — tab past the table to the focusable link below it; the
  row highlight disappears when focus leaves the table.
- **Overlap with pointer hover** — hover a different row while a row is
  keyboard-focused; both rows are highlighted at once. Neither cue suppresses the
  other.
- **Native focus rings** — the link and button inside a focused row keep their own
  focus indicators over the row tint.
- **Semantic backgrounds** — the row's own background color (including status and
  selection cues) is preserved; the highlight composites over it rather than
  replacing it.

`role="grid"` tables (examples 8 and 13) remain excluded, so focus highlighting
never touches them.

## Forced-colors verification (todo 014)

Use the browser's Rendering/DevTools emulation control to switch the
`forced-colors` media feature from `none` to `active`, then back to `none`.
In forced-colors mode, the browser suppresses the extension's gradient row
tints and remaps page text, selection/status surfaces, and focus outlines to
the system palette. Confirm that focused links keep their native indicator and
the row outline stays visible; do not disable the browser's forced-color
adjustments. Switch back to `none` and confirm the original theme colors,
semantic backgrounds, and extension tint/outline return without reloading.

## Native zebra preservation (todo 008)

The detector runs per `<tbody>` of every eligible table (descendant tables under
a native `<main>` or a `[role="main"]` landmark, excluding `role="grid"`). It
samples **at most 8 visible owned rows** and requires **at least 4 samples**
with **at least 2 per parity group**. A `<tbody>` is marked
`data-zs-native-stripes="true"` only when all of the following hold:

- the modal odd-row background and the modal even-row background differ by
  **at least 16 in any RGB channel**;
- **at most 1 row** disagrees with its parity group's modal color (the
  selected-row outlier is tolerated).

When marked, the extension suppresses only its **base stripe tint** on that
`<tbody>`. Parity attributes, hover tint, and the hover outline still apply
through `data-zs-parity`, so hover remains visible on native-striped tables.
Uniform tables are never marked and keep the extension's stripes.

Detection runs on registration, on row mutations, and on coalesced theme
updates. There is **no per-cell polling**.

### Limitations

- Only the **computed row background** is sampled. A table striped via a
  background **gradient** is not detected and will still receive extension
  stripes.
- **Cell-only striping** (color on `<td>` rather than `<tr>`) is not detected.
- The color pattern is a **heuristic**; a table that happens to alternate two
  opaque colors for unrelated reasons can be marked.
- Tables with **fewer than 4 visible rows**, or fewer than 2 rows in either
  parity group, are never marked regardless of their colors.
- Rows whose nearest opaque ancestor surface cannot be resolved contribute no
  sample.

The tint is painted as a background-image, so the sampled computed
`backgroundColor` is the site's own color and is not contaminated by the
extension.

## Reading the fixture

- Compare the same example across **light** and **dark** before accepting a CSS
  change; a tint that works in one theme can disappear in the other.
- Hover every row. The hover tint and outline are the most commonly broken part.
- Tab through example 15's rows. The keyboard focus highlight must track focus
  between rows and disappear when focus leaves the table; hover a different row
  at the same time and confirm both cues stay visible.
- Toggle **Simulate disabled site** and confirm nothing renders — this is the
  flash-prevention state from todo 003.
- Move the sliders to their extremes (0% and 30/40%) to check the fallbacks and
  the `color-mix()` path.

## Packaging exclusion

`scripts/lib/extension-files.js` holds a fixed allowlist; the build copies only
those entries. `tests/fixture-packaging.test.js` asserts deterministically that:

- the fixture exists at its documented path;
- the fixture mirrors the todo 006 adaptive surface sampler (scoped selector,
  WCAG luminance polarity, `OPAQUE_ALPHA` threshold, ancestor walk);
- the fixture mirrors the todo 007 visible-row parity engine (`data-zs-parity`
  marker, visible-position logic, per-tbody reset);
- the fixture mirrors the todo 008 native zebra detector (`data-zs-native-stripes`
  marker, 8-row sample cap, `>=4` samples, `>=2` per parity, `>=16` max channel
  delta, `<=1` outlier);
- the fixture mirrors the todo 009 accessible main landmark selector (both the
  native `<main>` and `[role="main"]` forms, `role="grid"` excluded under both,
  and the positive/negative/outside-landmark fixture cases);
- the fixture mirrors the todo 013 keyboard focus row highlighting (focusable row
  controls, a focusable target outside the table, and the documented focus/leave/
  overlap checks);
- no allowlist entry lives under `tests/`;
- a real build of both targets stages exactly the allowlist and nothing else;
- a full release package built from a repository copy that *contains* the
  fixture produces ZIPs with exactly the allowlist plus `LICENSE`;
- neither `manifest.json` nor `popup.html` references the fixture.

The allowlist is the mechanism, not the test. The test exists so that broadening
the allowlist to include development assets fails loudly.
