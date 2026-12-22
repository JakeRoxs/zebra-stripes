# Zebra Stripes

Zebra Stripes is a browser extension that adds alternating row colors to
tables inside a page's `<main>` element. Its settings popup has global defaults and
per-site overrides, plus JSON export/import of settings.

The extension targets **Chrome** and **desktop Firefox 140 or later**, using
Manifest V3 and sharing the same source and assets. The Chrome version is
available on the [Chrome Web Store](https://chromewebstore.google.com/detail/zebra-stripes/kibpfhmgnhfbkpbfcjieknjemfemkmmc).
The Firefox build is available for local testing and is not listed on Mozilla
Add-ons.

## Features

- Alternating row colors for `<table>` body rows, tinted from the site's own
  theme colors so striping stays subtle on each page.
- Hover row highlight and optional hover outline.
- Global on/off and per-host overrides, configurable from the extension popup.
- Settings stored in the browser's extension storage; export and import to a JSON file,
  plus full reset from the popup.

## Browser permissions

- **Site access:** the content script runs on HTTP and HTTPS pages to apply
  the table styles.
- **Tabs:** the popup reads the active tab's hostname to choose its override.
- **Storage:** The browser stores the extension's defaults and per-site settings.
  Exported settings can include hostnames; review the file before sharing it.

## Requirements

- Node.js 24 LTS (npm included).
- Chrome or desktop Firefox 140+ for local testing.

## Build

```bash
npm run build          # stages Chrome into dist/chrome
npm run build:firefox  # stages Firefox into dist/firefox
npm test              # checks both targets
```

No dependency installation is needed. Chrome keeps the root manifest
unchanged; Firefox adds the Gecko settings from `config/firefox.json`.

## Installing in Chrome (development)

1. Run `npm run build` to produce `dist/chrome/`.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `dist/chrome` folder.
5. Pin the extension to the toolbar for easy access.

To iterate on changes, select **Reload** on the extension card after each
rebuild, then refresh the test page.

## Installing in Firefox (development)

1. Run `npm run build:firefox`.
2. Open `about:debugging#/runtime/this-firefox` in Firefox.
3. Select **Load Temporary Add-on** and choose `dist/firefox/manifest.json`.
4. Open Zebra Stripes from the toolbar's Extensions menu.

Temporary add-ons are removed when Firefox restarts. After rebuilding, use
**Reload** on the add-on card and refresh the test page. If striping is missing,
check that the extension has permission to run on the page. Firefox for Android
is not a build target.

## Release packages

Run the tests and package both extensions locally with PowerShell 7:

```sh
npm test
pwsh -NoProfile -File ./scripts/package-release.ps1
```

The script builds both targets and creates `dist/release/zebra-stripes-chrome-<version>.zip`
and `dist/release/zebra-stripes-firefox-<version>.zip`. Each archive contains
`manifest.json` and `LICENSE` at its root.

On GitHub, CI runs tests and uploads both ZIPs for pull requests and pushes
to `main`. It skips dependency caching because the project has no package
dependencies or lockfile. For a GitHub release, update `version` in both
`manifest.json` and `package.json`; pushing a matching tag such as `v0.2.5`
builds and attaches the two ZIPs to a GitHub Release. Do not reuse published
version tags.

GitHub Actions does not submit to either browser store. For regular Firefox
installs, submit the Firefox ZIP through the
[AMO Developer Hub](https://addons.mozilla.org/developers/) to get it signed
before distribution. See Mozilla's
[signing and distribution guide](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/).
An unsigned ZIP is for temporary testing, not end-user installation.

## Smoke test

After loading the extension in either browser:

1. Open an HTTP or HTTPS page with an HTML table inside `<main>`.
2. Confirm even rows show a subtle tint and odd rows keep the site's base color.
3. Hover a row: it should highlight; the outline appears when enabled.
4. Open the Zebra Stripes popup: adjust "Even row variation" and watch the
   change apply live without reloading the page.
5. Toggle a per-site override on and off; verify the site reverts to the global
   default when the override is removed.
6. Close and reopen the popup, then refresh the page and confirm the change persists.
7. Use **Export settings** to save a JSON file, then **Import settings** with
   that file on another machine/profile and confirm settings transfer.
8. Confirm the extension works on `http://` pages, not just HTTPS.

## Repository layout

```
.
├── manifest.json          Chrome MV3 manifest (source of truth for version)
├── popup.html             Extension popup UI
├── popup.js               Popup logic (settings read/write, storage)
├── popup.css              Popup styles
├── content.js             Injected script applying striping from stored config
├── content.css            Table striping styles (theme-aware color-mix)
├── icons/                 Extension icons (PNG, referenced by manifest)
├── config/firefox.json    Firefox-only manifest settings
├── scripts/               Build tooling
├── tests/                 Packaging checks
├── dist/                  Generated build output (gitignored)
└── docs/todos/            Local task tracker (ignored via docs/todos/.gitignore)
```

Both builds reference the same root source and assets. Settings sync is
handled by the browser, not by a Zebra Stripes server. Use JSON export/import
to move settings between browsers. Keep the Firefox add-on ID in
`config/firefox.json` stable: Firefox uses it for signing and settings sync.

## Roadmap

| Item | Status |
|------|--------|
| Chrome MV3 extension and local build | Available |
| Firefox desktop build | Available for temporary installation |
| GitHub checks and tagged release ZIPs | Configured |

## License

Zebra Stripes is licensed under the [MIT License](LICENSE).
