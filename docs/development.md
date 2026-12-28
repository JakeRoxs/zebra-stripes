# Development guide

Detailed, environment-specific setup for building, testing, and validating Zebra
Stripes. The [README](../README.md#for-maintainers) keeps the short list of
prerequisites and core commands; this guide covers the platform-specific steps,
temporary browser installation, visual validation, and release packaging.

For the release and store-submission process see the
[maintainer release guide](releasing.md). For what `content.css` actually
renders see the [table rendering fixture guide](table-rendering-fixture.md). For
the automated cross-browser harness see the
[visual regression guide](visual-regression.md).

## Requirements

- **Node.js 24 or later**, with npm. `package.json` declares
  `engines.node >= 24`; CI pins Node 24 for both the verify matrix and the
  SonarQube scan.
- No `npm install`, no lockfile, no bundler, and no transpile step. Every
  script in `scripts/` uses only built-in Node APIs.
- Any shell will do. The commands below are the same on Linux, macOS, and
  Windows; CI runs them under bash on all platforms.

## Build and test

From the repository root:

```bash
npm run build           # stages Chrome in dist/chrome
npm run build:firefox   # stages Firefox in dist/firefox
npm test                # node --test tests/*.test.js
```

`npm test` runs the full unit suite. It does **not** run the browser rendering
harness; that is opt-in (see [Visual validation](#visual-validation)).

To build both targets and confirm the staged manifests agree with the source
version:

```bash
node scripts/dev-workflow.js build
```

To check existing output without rebuilding:

```bash
node scripts/dev-workflow.js verify
```

To bump the version and build in one step:

```bash
node scripts/dev-workflow.js bump-and-build patch   # or minor, major
```

`scripts/bump-version.js` updates `package.json` and `manifest.json` together,
so they stay in sync. The release workflow validates that both files match; a
mismatch fails the run rather than producing a half-versioned archive.

`npm run package` builds both targets and creates their unsigned ZIPs. It does
not run tests; use `npm run release:prepare` for `npm test && npm run package`.

## Loading the extension locally

### Chrome

Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**,
and select the `dist/chrome` directory.

### Firefox on desktop

Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**,
and select `dist/firefox/manifest.json`.

Firefox removes temporary add-ons on restart, so you will need to reload after
each browser restart. Note that the **Temporary Extensions** card in
`about:debugging` is only the debugger entry; it is not the extension's toolbar
menu. In a normal tab, open Firefox's **Extensions** (puzzle-piece) menu, use the
menu beside **Zebra Stripes** to choose **Pin to Toolbar**, then click the pinned
icon to open the popup.

Firefox-specific build settings come from `config/firefox.json`, which the build
merges into the staged manifest as `browser_specific_settings`. The overlay
itself is never copied into either artifact.

### Firefox installed as a Flatpak

Prefer loading the packaged Firefox ZIP instead of the manifest file. The
Flatpak file portal may expose the selected manifest without its sibling popup
and icon assets, so the extension loads but its popup and icons are missing.

```bash
npm run package
```

Then in **Load Temporary Add-on**, select
`dist/release/zebra-stripes-firefox-<version>.zip`.

### Firefox for Android (Fennec)

Connect a device with USB debugging enabled and turn on **Remote debugging via
USB** in Firefox's Developer Tools settings. With `adb` installed and the device
authorized (`adb devices` shows it), run:

```bash
npx --yes web-ext run \
  --source-dir dist/firefox \
  --target firefox-android \
  --android-device emulator-5554 \
  --firefox-apk org.mozilla.firefox
```

- Replace `emulator-5554` with your device's serial from `adb devices`.
- Use the Android Firefox package installed on the device in `--firefox-apk`
  (for example, `org.mozilla.fennec_fdroid` for Fennec F-Droid).
- This installs a temporary test add-on. It is not the AMO release package, so
  it does not represent what users will install.
- `web-ext` is not a repository dependency. `npx --yes` fetches it on demand,
  which requires network access the first time.

## Visual validation

```bash
npm run visual:check                     # both available engines
npm run visual:check -- --engine chrome
npm run visual:check -- --engine firefox
npm run visual:check -- --screenshots
```

Pass flags after `--` so npm forwards them to the script. `--help` prints the
full option list. Explicit command-line options take precedence over environment
defaults, so `--engine chrome` overrides `VISUAL_CHECK_ENGINES`.

Prerequisites are discovered on `PATH`; nothing is downloaded:

| Tool | Default | Override |
|------|---------|----------|
| Chrome / Chromium | `google-chrome` | `CHROME_PATH` env or `--chrome <path>` |
| Firefox | `firefox` | `FIREFOX_PATH` env or `--firefox <path>` |
| geckodriver | `geckodriver` | `GECKODRIVER_PATH` env or `--geckodriver <path>` |

geckodriver is only needed for the Firefox engine. When a tool is missing the
harness prints the exact env var or flag to set.

The harness drives the [table rendering fixture](table-rendering-fixture.md) in
real Chrome and Firefox engines and asserts computed styles against the
extension's documented rendering contract. Only extension storage is simulated;
the real `shared/config.js`, `content.js`, and `content.css` are loaded.

To regenerate the README before/after composite and popup image, run
`npm run readme:screenshots`. This builds Chrome, verifies all four render
states against the real content script, and writes `docs/assets/*.png`. Set
`CHROME_PATH` to a Chromium binary that permits `--load-extension` if the
default Chrome install blocks command-line unpacked extensions.

Because the fixture assigns its own row markers, a passing fixture run does not
prove the packaged content script works. Before submitting either build, load it
in a clean browser profile and run the
[installed extension smoke test](visual-regression.md#installed-extension-smoke-test).
For mobile support, repeat the
[Firefox for Android manual smoke checklist](visual-regression.md#manual-smoke-checklist-firefox-for-android)
on a physical device or running emulator.

## Packaging and release submission

```bash
npm run package
```

This runs the tests, builds both targets, and writes unsigned ZIPs to
`dist/release/`:

- `zebra-stripes-chrome-<version>.zip`
- `zebra-stripes-firefox-<version>.zip`

Signing for Firefox happens on Mozilla's side after AMO submission. The
repository never signs; it produces unsigned archives for manual upload.

Before submitting, commit a version higher than the version currently listed in
the store. Do not assume the live store version; check the store listing first.

For the full manual release workflow, artifact names, tag contract, and store
upload steps, see the [maintainer release guide](releasing.md).

## Caveats

- **Stripes apply only inside landmarks.** Tables outside a page's `<main>`
  element or an accessible `[role="main"]` landmark are never touched.
  Interactive `role="grid"` tables are excluded under both landmark forms.
- **HTTP and HTTPS only.** The content script and stylesheet do not run on
  `chrome://`, `file://`, or other schemes.
- **Temporary Firefox add-ons do not survive restarts.** Re-load after each
  restart, or load the packaged ZIP for Flatpak installs.
- **The fixture is a development tool.** It is never staged into `dist/` or
  packaged into a store ZIP. `scripts/lib/extension-files.js` holds a fixed
  allowlist and `tests/fixture-packaging.test.js` fails loudly if the allowlist
  is broadened to include development assets.
- **Visual checks are opt-in.** Not part of `npm test`, CI, or the release
  pipeline unless invoked explicitly.
- **Pointer hover is flaky in headless Firefox.** The harness falls back to a
  deterministic `:focus-within` check and prints a `NOTE`. Pointer hover remains
  covered by the Chrome engine and the manual Android checklist.
- **Native zebra detection is a heuristic.** A table that alternates two opaque
  colors for unrelated reasons can be marked, and gradient or cell-only striping
  is not detected at all.
- **Screenshots are not auto-cleaned.** `--screenshots` writes PNGs to
  `dist/visual-checks/` (gitignored). Delete them between runs when they pile up.
- **Release ZIPs are unsigned.** Firefox signing happens on AMO after submission;
  Chrome signing is not part of this repository.

## Safety and cleanup

- **Builds write only under `dist/`.** `dist/` and `coverage/` are gitignored.
  The visual harness also creates a short-lived temporary browser profile that
  it removes on exit.
- **The packager re-checks its destination immediately before writing.** It
  refuses symlink and junction targets, rejects non-regular files, and writes
  through a same-directory temp file plus rename, so a failed write leaves the
  prior archive intact rather than destroying it.
- **Version bumps touch two files.** `package.json` and `manifest.json` are
  updated together and must match; the release workflow fails on mismatch.
- **No secrets or credentials in the repository.** No `.pem`, `.env`, or token
  files are tracked; `.gitignore` excludes `*.pem`, `.env*`, and `node_modules/`.
- **Browser validation starts temporary browser processes.** The visual
  harness stops them and removes its temporary Chrome profile on exit,
  including on `SIGINT`.
- **Clean up temporary add-ons** in `about:debugging` when you are done
  iterating; Firefox also removes them automatically on restart.
