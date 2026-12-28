<h1 align="center">
  <img src="icons/zebra-stripes128.png" width="72" height="72" alt="" />
  Zebra Stripes
</h1>

[![Chrome Web Store — Add to Chrome][chrome-badge]][chrome-store]
[![Firefox Add-ons — Add to Firefox][firefox-badge]][firefox-store]

[![Extension version](https://img.shields.io/github/package-json/v/JakeRoxs/zebra-stripes?label=extension&color=blue)](https://github.com/JakeRoxs/zebra-stripes/releases)
[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2FJakeRoxs%2Fzebra-stripes.svg?type=shield)](https://app.fossa.com/projects/git%2Bgithub.com%2FJakeRoxs%2Fzebra-stripes?ref=badge_shield)

Zebra Stripes is a small browser extension that makes tables easier to read by
adding subtle, alternating row colors to tables inside a page's `<main>` element
or an accessible `[role="main"]` landmark. The stripes are tinted from the
site's own theme colors, so they blend in instead of clashing with the page.

It started as a small quality-of-life improvement for a colleague who preferred
alternating row colors when working with large tables. That idea grew into a
theme-aware extension with per-site settings.

Try the [interactive demo](https://jakeroxs.github.io/zebra-stripes/) without
installing the extension.

<p align="center">
  <a href="docs/assets/before-after.png"><img src="docs/assets/before-after.png" width="900" alt="The same ticket table in light and dark themes, with striping disabled on the left and enabled on the right." /></a>
</p>

<p align="center">
  <img src="docs/assets/settings-popup.png" width="320" alt="Zebra Stripes settings popup with global controls, tint sliders, preview, and per-site options." />
</p>

## Features

- Alternating row colors for table body rows, tinted from the page's own
  theme so striping stays subtle.
- Hover highlight on table rows, with an optional hover outline.
- One global on/off switch, plus per-site overrides you control from the
  extension popup.
- Settings saved in your browser's extension storage, with JSON export and
  import so you can move your settings between machines or profiles, and a full
  reset from the popup.

## Installing in Chrome

1. Open [Zebra Stripes on Chrome Web Store][chrome-store].
2. Click **Add to Chrome** and confirm.

## Installing in Firefox

1. Open [Zebra Stripes on Firefox Add-ons][firefox-store].
2. Select **Add to Firefox** and confirm.

The extension supports desktop Firefox 140+ and Firefox for Android 142+.

## Using the extension

Open the popup from the toolbar icon to configure:

- **Enable Zebra Stripes** — turns striping on or off globally.
- **Even row variation** — how strongly even rows are tinted (0–30%).
- **Hover variation** — how strongly a hovered row is tinted. At least 4 points
  above the even row variation, up to 40%.
- **Hover row outline** — adds a subtle outline to hovered rows.
- **This site** — per-host overrides that beat the defaults above; use **Reset
  this site to default** to clear them.

Changes apply live, without reloading the page.

## Limitations

- Stripes apply only to tables inside a page's `<main>` element or an accessible
  `[role="main"]` landmark. Tables outside those landmarks and interactive
  `role="grid"` tables are not styled.
- The extension runs only on `http://` and `https://` pages. It does not affect
  other pages (for example `chrome://` or `file://` pages).

## Privacy and permissions

Zebra Stripes has no service or account of its own and does not send page
content to a Zebra Stripes server. Your browser may sync extension settings
using its built-in sync service.

- **Site access:** its content script and stylesheet run on HTTP and HTTPS pages
  to apply table styles. They don't send page content to a Zebra Stripes server.
- **Tabs:** the popup reads the current tab's hostname so it can show and apply
  the per-site override.
- **Storage:** your settings are stored in your browser's extension storage.
  If you use Chrome with a synced account, settings may sync across your
  signed-in devices; they are otherwise browser-profile-specific.
- **Exports:** exported JSON files can include hostnames from your per-site
  overrides. Review a file before sharing it.

## License

Zebra Stripes is licensed under the [MIT License](LICENSE).

---

## For maintainers

```bash
npm run build           # Chrome
npm run build:firefox   # Firefox
npm test
npm run visual:check
npm run package
npm run readme:screenshots
```

Requires Node.js 24+ and npm; no `npm install` is needed. Builds stage into
`dist/`, tests run with Node's built-in test runner, and `npm run package`
creates unsigned store ZIPs. Regenerate the README images with
`npm run readme:screenshots` (set `CHROME_PATH` if your Chrome binary does not
allow temporary unpacked extensions).

See the [development guide](docs/development.md) for detailed browser setup,
Firefox Flatpak/Fennec testing, visual validation, and packaging. The
[release guide](docs/releasing.md) covers store submissions.

[chrome-badge]: https://img.shields.io/badge/Chrome%20Web%20Store-Add%20to%20Chrome-1A73E8?style=for-the-badge&logo=googlechrome&logoColor=white
[chrome-store]: https://chromewebstore.google.com/detail/zebra-stripes/kibpfhmgnhfbkpbfcjieknjemfemkmmc
[firefox-badge]: https://img.shields.io/badge/Firefox%20Add--ons-Add%20to%20Firefox-B73514?style=for-the-badge&logo=firefoxbrowser&logoColor=white
[firefox-store]: https://addons.mozilla.org/en-US/firefox/addon/zebra-stripes-ext/
