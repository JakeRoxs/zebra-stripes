# Cross-browser rendering checks (visual regression)

A repeatable, dependency-free desktop harness that drives the table-rendering
fixture (`tests/fixtures/table-rendering/index.html`, which
links the real `content.css`) in real Chrome and Firefox engines and asserts
computed styles against the extension's documented rendering contract.

Before the interactive fixture, each engine loads `runtime.html` with the
real `shared/config.js`, `content.js` and `content.css`. Only extension storage
is simulated. This preflight requires a gradient on the second visible row
after a hidden row. It runs separately from the fixture assertion counts.

This is **opt-in**: it is not part of `npm test` and is never run by CI or the
release pipeline unless invoked explicitly. It exists to catch rendering
regressions that mocked-DOM unit tests cannot see.

## Invocation

```sh
npm run visual:check                 # fixture and demo, both available engines
npm run visual:check -- --engine chrome
npm run visual:check -- --engine firefox
npm run visual:check -- --screenshots
npm run visual:check -- --no-demo    # fixture only
```

Pass flags after `--` so npm forwards them to the script. `--help` prints the
full option list. Explicit command-line options take precedence over environment
defaults (for example, `--engine chrome` overrides `VISUAL_CHECK_ENGINES`).

## Prerequisites

No npm dependencies and no automatic binary downloads. The harness requires:

| Tool | Default | Override |
|------|---------|----------|
| Chrome / Chromium | `google-chrome` on PATH | `CHROME_PATH` env or `--chrome <path>` |
| Firefox | `firefox` on PATH | `FIREFOX_PATH` env or `--firefox <path>` |
| geckodriver | `geckodriver` on PATH | `GECKODRIVER_PATH` env or `--geckodriver <path>` |

geckodriver is only required for the Firefox engine; a Chrome-only run does not
need it. The harness fails with a clear message (and the exact env var / flag to
set) when a tool is missing. It never downloads anything.

### Platform support

Tool discovery is a pure-JS `PATH` search implemented in the harness (no
`which`/`where` subprocess), so it works on Linux, macOS, and Windows. On
Windows it honors `PATHEXT`. The fixture URL is built with Node's
`pathToFileURL`, including Windows drive paths and URL-escaped characters.
The prerequisite is that the browser/driver binaries are reachable.

The geckodriver WebDriver port is **ephemeral by default** (the OS picks a free
loopback port). Override with `--geckodriver-port <port>` or `GECKODRIVER_PORT`
when a fixed port is needed. There is no hardcoded port, so a collision cannot
silently hang the run.

### Node version

`package.json` declares `engines.node >= 24` (project-wide). The harness uses
only APIs available on Node 22 (global `fetch`, `WebSocket`, `AbortController`,
`net`), so it runs on the current runtime (Node 22.23.4). The engines field is
not a harness constraint.

Drive mechanism:

- **Chrome**: launched headless (`--headless=new`) with a fresh temporary
  profile, discovered via its DevTools WebSocket, and driven over the Chrome
  DevTools Protocol (CDP) using Node's built-in `WebSocket`. Clean process and
  profile cleanup on exit; the endpoint is loopback-only.
- **Firefox**: launched **headless** through `geckodriver` over W3C WebDriver
  (HTTP + `fetch`). Headless is forced via the `moz:firefoxOptions.args`
  capability (`--headless`); geckodriver otherwise defaults to headed. The
  session is created, the fixture is loaded from a `file://` URL, and the
  session is torn down with `DELETE /session/<id>`.

Both engines evaluate the **same in-page probe** against the fixture and return
computed-style measurements; Node compares them against expected invariants.
Computed-style assertions are preferred over golden screenshots.

## What it checks

The fixture phase evaluates **21 checks against 7 state snapshots** (light theme,
focus-within, hover, dark theme, theme restored, disabled gate, re-enabled),
printed as **147 evaluations**. Five cross-snapshot/state assertions are also
counted separately (disabled/re-enabled control state, two theme-polarity
comparisons, and tint-count restoration), so the fixture phase reports
**152 pass**.
Many per-snapshot checks early-return for a given snapshot by design — e.g. the
hover tint only applies to the hover snapshot and the disabled-gate check only
to the disabled snapshot. The 147 figure is the evaluation count, not the
number of distinct rendering invariants. A separate **fixture-integrity guard**
runs once per engine against the baseline snapshot and fails loudly if any
required table is missing (see below).

After the fixture, a separate **14-check demo phase** opens `demo/index.html`
in the same browser engine. It verifies the real runtime booted inside the
`about:srcdoc` preview, visible-row parity and tint polarity, rendered default
mixes, slider-to-preview propagation and hover floor, the disabled gate and
cleared markers, and tint restoration after re-enabling. It does not alter the
fixture snapshots or expected values. The default clean total is therefore
**166 pass** (152 fixture + 14 demo); use `--no-demo` or
`VISUAL_CHECK_DEMO=0` to run the fixture phase only.

- **Theme variables** are present on `:root` (`--zs-even-alpha`,
  `--zs-hover-alpha`, and the rest).
- **Ordinary table**: even rows carry a gradient tint; odd rows do not; parity
  alternates odd/even down the table.
- **Filtered table** (example 2): visible rows alternate parity; rows hidden via
  `display: none` carry no `data-zs-parity` marker.
- **Native zebra stripes** (example 4, `.site-zebra`): the `<tbody>` is marked
  `data-zs-native-stripes="true"` and its even rows keep the site's own
  background (the extension's base tint is excluded for marked tbodies).
- **Uniform table control** (example 11): *not* marked native-striped (the
  detector does not over-trigger).
- **Status / semantic colors** (example 6): the specific warning/success/error
  cue background colors are asserted per theme (the extension's tint is a
  background-image overlay and never touches the cell background-color, so the
  cue colors survive). Expected values mirror the fixture CSS; see
  `SEMANTIC_CUE_COLORS` in the harness.
- **Selected row** (example 7): the selection cue background is asserted to the
  fixture's `is-selected` color for the active theme.
- **role="grid" exclusion** (examples 8 **and** 13): both interactive grids
  (`Contribution activity` under native `<main>`, `Service health by region`
  under `[role="main"]`) are probed; grid rows carry no parity markers and no
  tint.
- **Custom-surface tint polarity** (example 9): the dark-surface table gets a
  white tint (`rgb(255, 255, 255)`) and the light-surface table a black tint
  (`rgb(0, 0, 0)`) — polarity follows the sampled surface, never the page theme.
- **Parent panels** (example 10): the sampler walks ancestors to the opaque
  panel surface and derives the correct polarity.
- **Outside-landmark layout table** (example 14): no parity markers (scope did
  not leak). This table lives outside both landmarks, so the probe uses a
  **document-wide** caption lookup for it, not the landmark-scoped helper.
- **Keyboard focus** (example 15): the focused row gains the hover tint via
  `:focus-within` (deterministic substitute for pointer hover). The
  `data-vc-focus` marker is cleared after the focus snapshot so it does not leak
  into later states or screenshots.
- **Disabled gate**: when `data-zs-disabled="true"`, all row tints are cleared.
- **Theme restoration**: toggling the theme back does not change tint polarity.
- **Standard-style restoration**: after disable/re-enable, the tinted row count
  returns to the baseline value.

### Fixture integrity

Every required table must be located in the baseline snapshot. A renamed,
removed, or broken fixture fails loudly with the missing table names rather
than silently passing "147/147". Required tables: `ordinary`, `filtered`,
`native`, `status`, `selected`, `grid`, `grid13`, `customDark`, `customLight`,
`panelDark`, `panelLight`, `uniform`, `focus`, `outside`.

## Known engine difference: pointer hover

Pointer hover is **reliable in headless Chrome** (the harness dispatches a
two-step synthetic mouse move so the pointer enters the row from outside; a
single jump does not set `:hover`). It is **flaky in headless Firefox** via the
W3C actions API — the pointer move frequently does not register as a hover.

The harness therefore:

1. Attempts pointer hover in both engines.
2. In Chrome, asserts the hovered row gained a gradient tint (a hard failure if
   it did not).
3. In Firefox, if hover did not trigger, it prints a `NOTE` recording the
   limitation and relies on the deterministic `:focus-within` check instead.

This is an **evidenced limitation, not a silently weakened assertion**: the
focus-within row tint is asserted in every Firefox state snapshot. Pointer hover
remains covered by the Chrome engine and by the manual Android smoke checklist
below.

## Cleanup and error paths

`fail()` throws a `VisualCheckError` rather than calling `process.exit`, so
`runEngine`'s `finally` block always runs `driver.stop()`: the browser process
is killed, the session is deleted, and Chrome's temporary profile directory is
removed. `main().catch` prints the message and exits 1. A best-effort `SIGINT`
handler kills the active driver on Ctrl-C. geckodriver's own profile directory
is managed by geckodriver on session delete.

## Screenshots

Opt-in via `--screenshots` or `VISUAL_CHECK_SCREENSHOTS=1`. PNGs are written to
`dist/visual-checks/` (gitignored) or `--screenshot-dir <path>`. Binary artifacts
are never committed; `dist/` is in `.gitignore`. Screenshots are not auto-cleaned
between runs.

## Versions tested

Recorded at the start of every run:

```
Node v22.23.4
Chrome Google Chrome 159.0.8154.112
Firefox Mozilla Firefox 162.0.2
geckodriver geckodriver 0.36.0 (a3d508507022 2025-02-24 15:57 +0000)
```

On the recorded run, both engines passed the content-script preflight and
reported **166 pass, 0 fail** (152 fixture + 14 demo). The fixture-integrity
guard passed for both engines (147 per-snapshot evaluations plus 5
cross-snapshot/state assertions).

> Set `GECKODRIVER_PATH` if geckodriver is not on `PATH`. A Chrome-only run
> needs no geckodriver.

## Installed extension smoke test

The fixture assigns its own row markers, so passing the fixture checks does
not prove that the packaged content script works. Before submitting either
build, load it in a clean browser profile (see the [README](../README.md#for-maintainers)).
Serve this plain HTML over local HTTP, without the fixture or any scripts:

```html
<!doctype html>
<main>
  <table><tbody>
    <tr><td>First</td></tr>
    <tr><td>Second</td></tr>
    <tr><td>Third</td></tr>
  </tbody></table>
</main>
```

With site access enabled, the second row should have `data-zs-parity="even"`
and a gradient background. Hide the second row with `display: none` in the
inspector and verify that the stripe moves to the third row. Toggle the
extension off and on from the popup and verify that the stripes disappear
and return without a reload. Repeat on Android when validating mobile support.

## Firefox Android smoke test

Manual smoke test performed 2026-12-26 in Fennec F-Droid on a Pixel 10 Pro
(Android 17 / API 37, Fennec `org.mozilla.fennec_fdroid` 162.0.1). Installed the
packaged Firefox 1.0.0 build temporarily with `web-ext` 10.10.0 and opened a
plain, standalone HTTP page containing only a three-row table and a button to
hide the second row (not the rendering fixture).

Observed on the installed extension: the second row was visibly tinted with
the first and third rows untinted; after hiding the second row, the third row
became tinted. The popup opened in Fennec, displayed the current host and the
12% hover floor, and dragging the hover control to the left stopped at 12%.
Turning the global setting off removed the tint from the currently loaded
page. The browser chrome used a dark theme while the standalone test page
remained light; this run did not exercise a dark page surface or all semantic
row-color combinations.

Not exercised: keyboard navigation, focus departure, or a broader set of
real-site layouts.

### Manual smoke checklist (Firefox for Android)

Perform these on a physical Android device or a running emulator with Firefox
for Android installed. Load the fixture by serving the repo over `http://`
(e.g. `python3 -m http.server`) and opening
`/tests/fixtures/table-rendering/index.html`, or copy the fixture onto the device.

1. **Alternating stripes visible without hovering.** Confirm even rows are tinted
   and odd rows are not, in both light and dark theme.
2. **Toggle theme** (Light/Dark select). Confirm the tint polarity on custom
   surfaces (examples 9 and 10) does **not** change — it follows the surface,
   not the theme.
3. **Tap a row.** Confirm the hovered/tapped row gains the tint and outline
   (touch hover). Confirm the highlight does not erase the selected row's cue
   (example 7) or a status cue (example 6).
4. **Keyboard focus** (if a keyboard is attached): tab between rows; confirm the
   highlight follows focus and disappears when focus leaves the table.
5. **Filter toggle** (example 2 controls): hide/show a row; confirm the remaining
   visible rows still alternate parity (no two adjacent visible rows share a
   stripe).
6. **Disabled-site gate**: enable "Simulate disabled site"; confirm all tints and
   outlines disappear, then disable it and confirm they return.
7. **role="grid" exclusion** (examples 8 and 13): confirm the interactive grids
   render exactly as authored — no tint, no outline, no parity markers.
8. **Native zebra stripes** (example 4, `.site-zebra`): confirm the site's own
   two-color alternation survives and the extension does not double-tone it.
9. **Semantic colors**: confirm warning/success/error cell backgrounds and the
   selected-row cue stay legible over the translucent tint in both themes.
10. **Screenshot** the fixture in light and dark for the release record.

For future runs, record the device model, Android version, Firefox for Android
version, and any differences from desktop in the release validation record.
