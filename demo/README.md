# Interactive demo

A standalone page that lets a visitor try Zebra Stripes without installing it.
It is **not** part of the extension and is never staged into `dist/` or
packaged into a store ZIP.

Deployment to GitHub Pages is tracked separately (todo 018).

## Why an `about:srcdoc` iframe

The demo is published over HTTPS, so the extension's content-script patterns
(`https://*/*`, `http://*/*`) would match the outer page and inject
`content.js` and `content.css` into it. The manifest sets no
`match_about_blank`, and `about:srcdoc` is not a navigable URL, so the
extension never enters the preview realm.

Inside that realm the demo loads the **real** `shared/config.js`, `content.js`,
and `content.css` by relative path from the repository root. Nothing is mirrored
or reimplemented: the shipped runtime renders the preview, which is the whole
point. The realm has no extension ID and no `chrome.runtime`; it is a plain
document that merely looks like one.

## Simulated storage

`demo/lib/demo-storage.js` is a pure implementation of the slice of
`chrome.storage.sync` that `content.js` touches (`get`, `set`, `onChanged`).
The preview realm installs it as `window.chrome.storage` before `content.js`
runs, so the runtime cannot tell the difference.

The outer page persists the demo's settings under `zs-demo:settings` in
`localStorage`. That namespace is deliberately distinct from the extension's
real `zsConfigV1` key, so a visitor's actual settings are never read, written,
or clobbered. The preview realm never touches `localStorage` itself; all state
flows through `postMessage` frames tagged `source: "zs-demo"`.

## Files

| File | Role |
|---|---|
| `index.html` | Outer page: controls, readout, preview frame |
| `demo.css` | Demo chrome styling (`--demo-*` namespace) |
| `demo.js` | Settings model, persistence, postMessage bridge |
| `preview.js` | Preview realm bootstrap: storage shim, theme, filtering |
| `lib/demo-storage.js` | Simulated `chrome.storage.sync` + wire protocol |
| `lib/preview-template.js` | Deterministic preview document generator |

## Controls

Enable toggle, even-row tint (0–30%), hover-row tint (0–40%, floored at
even + 4%), hover outline, and a Light/Dark/System theme selector. Changes are
pushed to the preview realm and acknowledged back, so the readout reports what
the runtime actually applied rather than what was requested.

## Tests

`tests/demo.test.js` covers the pure logic in-process (no DOM, no browser) and
asserts the source contracts: real extension files referenced rather than a
mirror, demo-only localStorage namespace, `about:srcdoc` preview, no new npm
dependencies, and no redeclared shared-config globals.