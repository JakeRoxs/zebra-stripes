<h1 align="center">
  <img src="icons/zebra-stripes128.png" width="72" height="72" alt="" />
  Zebra Stripes
</h1>

Zebra Stripes is a small browser extension that makes tables easier to read by
adding subtle, alternating row colors to tables inside a page's `<main>`
element. The stripes are tinted from the site's own theme colors, so they blend
in instead of clashing with the page.

The extension is available on the [Chrome Web Store](https://chromewebstore.google.com/detail/zebra-stripes/kibpfhmgnhfbkpbfcjieknjemfemkmmc).
A Firefox build is also available for temporary testing and can be packaged
for submission to [Mozilla Add-ons](https://addons.mozilla.org/).

## Features
[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2FJakeRoxs%2Fzebra-stripes.svg?type=shield)](https://app.fossa.com/projects/git%2Bgithub.com%2FJakeRoxs%2Fzebra-stripes?ref=badge_shield)


- Alternating row colors for table body rows, tinted from the page's own
  theme so striping stays subtle.
- Hover highlight on table rows, with an optional hover outline.
- One global on/off switch, plus per-site overrides you control from the
  extension popup.
- Settings saved in your browser's extension storage, with JSON export and
  import so you can move your settings between machines or profiles, and a full
  reset from the popup.

## Installing in Chrome

1. Open the extension page on the
   [Chrome Web Store](https://chromewebstore.google.com/detail/zebra-stripes/kibpfhmgnhfbkpbfcjieknjemfemkmmc).
2. Click **Add to Chrome** and confirm.
3. Pin the extension to your toolbar so the popup is easy to reach.

## Installing in Firefox

If Mozilla approves it, Zebra Stripes will be available from its
[Mozilla Add-ons listing](https://addons.mozilla.org/en-US/firefox/addon/zebra-stripes-ext/).
Until then, maintainers can build and load it temporarily using the instructions
below. The build targets desktop Firefox 140+ and Firefox for Android 142+ and
has been smoke-tested on Firefox for Android (Fennec 162.0.0).

## Using the extension

Open the popup from the toolbar icon to configure:

- **Enable Zebra Stripes** — turns striping on or off globally.
- **Even row variation** — how strongly even rows are tinted (0–30%).
- **Hover variation** — how strongly a hovered row is tinted (0–40%).
- **Hover row outline** — adds a subtle outline to hovered rows.
- **This site** — per-host overrides that beat the defaults above; use **Reset
  this site to default** to clear them.

Changes apply live, without reloading the page.

## Limitations

- Stripes apply only to tables inside a page's `<main>` element. Tables outside
  `<main>` are not styled.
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


[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2FJakeRoxs%2Fzebra-stripes.svg?type=large)](https://app.fossa.com/projects/git%2Bgithub.com%2FJakeRoxs%2Fzebra-stripes?ref=badge_large)

## For maintainers

From the repository root on Linux or Windows, use Node.js 24 or later (with
npm). No `npm install` or separate compilation step is needed.

```bash
npm run build
npm run build:firefox
npm test
```

These builds stage Chrome in `dist/chrome` and Firefox in `dist/firefox`.
The build and test commands are also available in VS Code under **Terminal →
Run Task**. CI tests and packages both browser targets on Linux and Windows.

To build both browser targets and create unsigned ZIPs in `dist/release/`,
run:

```bash
npm run package
```

Use `npm run release:prepare` to run tests before packaging. All of these
commands work with Node.js and npm alone.

Loading the Chrome build for development: open `chrome://extensions`, enable
**Developer mode**, click **Load unpacked**, and select the `dist/chrome`
directory.

To temporarily load the Firefox build, open
`about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and
select `dist/firefox/manifest.json`. Firefox removes temporary add-ons on
restart. Firefox-specific build settings come from `config/firefox.json`.

For Firefox for Android, connect a device with USB debugging enabled and turn
on **Remote debugging via USB** in Firefox's Developer Tools settings. With
`adb` installed and the device authorized (`adb devices` shows it), run:

```
npx --yes web-ext run --source-dir dist/firefox --target firefox-android --android-device emulator-5554 --firefox-apk org.mozilla.firefox
```

Replace `emulator-5554` with your device's serial from `adb devices`. Use the
Android Firefox package installed on the device in `--firefox-apk` (for
example, `org.mozilla.fennec_fdroid` for Fennec F-Droid). This installs a
temporary test add-on; it is not the AMO release package.

## Releasing and store submissions

Releases are packaged automatically by GitHub Actions. The repository produces
**unsigned** ZIP archives that are uploaded to the Chrome Web Store and Mozilla
Add-ons by hand; signing for Firefox happens on Mozilla's side after AMO
submission.

### Manual release runs

Once the [`Release`](.github/workflows/release.yml) workflow is on the default
branch, a maintainer with write access can open **Actions → Release → Run
workflow** to prepare both store ZIPs as a **draft GitHub Release**:

- **Use workflow from**: choose `main` or another branch you want to build.
- **tag**: leave blank to build the selected commit and infer `v<version>` from
  `package.json`. The version must also match `manifest.json`. Enter an
  existing tag (for example `v0.2.6`) to build that tag instead.
- **prerelease**: optional, defaults to unchecked. When checked, the draft is
  flagged as a prerelease for when it is eventually published.

A manual run never publishes; it always prepares a draft. If **tag** is blank,
the inferred tag is created on the tested commit when missing. The tag may be
visible, but the release stays private until you publish the draft. The workflow
fails rather than moving an existing tag or replacing release assets.

After the run succeeds, download `zebra-stripes-release` from the workflow run's
**Artifacts** section — extract that download and use the two inner
`zebra-stripes-chrome-<version>.zip` and `zebra-stripes-firefox-<version>.zip`
files, not the outer artifact ZIP — or download the assets attached to the draft
Release. Either copy works for store upload; publishing the draft is not
required. When you want the draft public, open it in GitHub and publish it (as a
prerelease if the prerelease box was checked).

Pushing a `v*` tag still runs the tests, builds the ZIPs, and creates a published
GitHub Release with those same ZIPs attached. Whenever you supply a tag, it must
match the version in the tagged `manifest.json` and `package.json` exactly.

### Uploading to the stores

- **Chrome Web Store**: upload `zebra-stripes-chrome-<version>.zip` through the
  Chrome Developer Dashboard.
- **Mozilla Add-ons (AMO)**: upload `zebra-stripes-firefox-<version>.zip`. Mozilla
  signs the package after review; the ZIP produced by this repository is unsigned.

Before submitting an update, commit a version higher than the version currently
listed in the store. The `package.json` and `manifest.json` versions must remain
synchronized; the packager and workflows reject any mismatch. `node scripts/bump-version.js patch`
updates both files together.

Official documentation:

- [Publish in the Chrome Web Store](https://developer.chrome.com/docs/webstore/publish)
- [Submitting an add-on](https://extensionworkshop.com/documentation/publish/submitting-an-add-on/)
- [Signing and distribution overview](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)