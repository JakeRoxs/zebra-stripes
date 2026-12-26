# Releasing and store submissions

Releases are packaged automatically by GitHub Actions. The repository produces
**unsigned** ZIP archives that are uploaded to the Chrome Web Store and Mozilla
Add-ons by hand; signing for Firefox happens on Mozilla's side after AMO
submission.

## Manual release runs

Once the [`Release`](../.github/workflows/release.yml) workflow is on the default
branch, a maintainer with write access can open **Actions → Release → Run
workflow** to prepare both store ZIPs as a **draft GitHub Release**:

- **Use workflow from**: choose `main` or another branch you want to build.
- **tag**: leave blank to build the selected commit and infer `v<version>` from
  `package.json`. The version must also match `manifest.json`. Enter an
  existing tag (for example `v1.0.0`) to build that tag instead.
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
