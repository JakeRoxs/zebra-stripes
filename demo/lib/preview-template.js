'use strict';

/**
 * Deterministic generator for the preview realm's document.
 *
 * The preview runs in an `about:srcdoc` iframe. `about:srcdoc` is not a
 * navigable URL and matches none of the extension's content-script patterns
 * (which are http and https only), and the manifest sets no
 * `match_about_blank`, so the installed extension never injects into it.
 * Everything the extension would do is done here instead: the real
 * `shared/config.js`, `content.js`, and `content.css` are loaded by relative
 * path, and the simulated storage adapter supplies the config.
 *
 * Pure string function — no DOM, no network, no clock. tests/demo.test.js
 * pins the emitted contract.
 */

const ZSDemoPreviewTemplate = (() => {
  /**
   * Relative asset paths. The preview realm is an `about:srcdoc` document, so
   * its base URL is inherited from the parent page at `demo/index.html`; all
   * paths below resolve one level up from `demo/`.
   */
  const ASSETS = Object.freeze({
    CONFIG: '../shared/config.js',
    STORAGE: 'lib/demo-storage.js',
    BOOT: 'preview.js',
    CONTENT: '../content.js',
    CSS: '../content.css',
  });

  /**
   * Escape text for safe inclusion in HTML text content and attribute
   * values. Only the five HTML-significant characters are handled; the
   * generator emits no user-supplied free text, so this is a belt-and-braces
   * guard rather than a general sanitizer.
   */
  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Render the ticket table rows. `rows` is an array of objects with
   * `id`, `summary`, `priority`, and `status`.
   */
  function renderRows(rows) {
    return rows
      .map((row) => {
        const cells = [
          `<td class="zs-ticket-id">${escapeHtml(row.id)}</td>`,
          `<td>${escapeHtml(row.summary)}</td>`,
          `<td><span class="zs-prio zs-prio-${escapeHtml(row.priority)}">${escapeHtml(row.priority)}</span></td>`,
          `<td><span class="zs-status zs-status-${escapeHtml(row.status)}">${escapeHtml(row.status)}</span></td>`,
        ];
        return `      <tr>${cells.join('')}</tr>`;
      })
      .join('\n');
  }

  /**
   * Build the full preview document.
   *
   * @param {object} options
   * @param {object} options.config the normalized extension config to embed
   * @param {'light'|'dark'} options.theme resolved theme for the preview realm
   */
  function renderPreviewDocument(options = {}) {
    const config = options.config;
    const theme = options.theme === 'dark' ? 'dark' : 'light';
    if (!config || typeof config !== 'object') {
      throw new Error('ZSDemoPreviewTemplate: config is required');
    }

    const configJson = JSON.stringify(config);
    const rows = [
      { id: 'ZS-1041', summary: 'Login loop after SSO redirect', priority: 'high', status: 'open' },
      { id: 'ZS-1042', summary: 'Invoice PDF missing page numbers', priority: 'low', status: 'open' },
      { id: 'ZS-1043', summary: 'Webhook retries not backoff', priority: 'high', status: 'progress' },
      { id: 'ZS-1044', summary: 'Dark mode contrast on charts', priority: 'medium', status: 'open' },
      { id: 'ZS-1045', summary: 'Export drops trailing newline', priority: 'low', status: 'done' },
      { id: 'ZS-1046', summary: 'Rate limit headers absent', priority: 'medium', status: 'progress' },
      { id: 'ZS-1047', summary: 'Stale cache after config change', priority: 'high', status: 'open' },
      { id: 'ZS-1048', summary: 'Mobile toolbar overlaps table', priority: 'medium', status: 'open' },
    ];

    return `<!doctype html>
<html lang="en" data-zs-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zebra Stripes preview</title>
<link rel="stylesheet" href="${ASSETS.CSS}">
<script id="zs-demo-config" type="application/json">${configJson}</script>
<script src="${ASSETS.CONFIG}"></script>
<script src="${ASSETS.STORAGE}"></script>
<script src="${ASSETS.BOOT}"></script>
<script src="${ASSETS.CONTENT}"></script>
<style>
  /* Site chrome only. Nothing here is part of the extension; the extension's
     own styling comes from the linked content.css. */
  :root {
    --site-bg: #f6f8fa;
    --site-fg: #1f2328;
    --site-muted: #59636e;
    --site-border: #d1d9e0;
    --site-card: #ffffff;
    --site-accent: #0969da;
  }
  :root[data-zs-theme="dark"] {
    --site-bg: #0d1117;
    --site-fg: #e6edf3;
    --site-muted: #9198a1;
    --site-border: #3d444d;
    --site-card: #151b23;
    --site-accent: #4493f8;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0 1rem 2rem;
    background: var(--site-bg);
    color: var(--site-fg);
    font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  main { max-width: 46rem; margin: 0 auto; }
  h1 { font-size: 1.15rem; margin: 1.25rem 0 .25rem; }
  p.note { margin: 0 0 .85rem; color: var(--site-muted); font-size: .8125rem; }
  table { border-collapse: collapse; width: 100%; font-size: .875rem; }
  caption { text-align: left; padding-bottom: .5rem; color: var(--site-muted); font-size: .8125rem; }
  th, td { padding: .45rem .6rem; text-align: left; border-bottom: 1px solid var(--site-border); }
  thead th { background: var(--site-card); font-weight: 600; }
  .zs-ticket-id { font-variant-numeric: tabular-nums; color: var(--site-muted); }
  .zs-prio, .zs-status {
    display: inline-block;
    padding: .1rem .45rem;
    border-radius: 999px;
    font-size: .75rem;
    border: 1px solid var(--site-border);
  }
  .zs-status-open { background: #ddf4ff; color: #0550ae; }
  .zs-status-progress { background: #fff8c5; color: #4d2d00; }
  .zs-status-done { background: #dafbe1; color: #1a7f37; }
  :root[data-zs-theme="dark"] .zs-status-open { background: #121d2f; color: #79c0ff; }
  :root[data-zs-theme="dark"] .zs-status-progress { background: #3b2d13; color: #f2cc60; }
  :root[data-zs-theme="dark"] .zs-status-done { background: #12261e; color: #6fdd8b; }
  .zs-prio-high { border-color: #cf222e; color: #cf222e; }
  .zs-prio-medium { border-color: #9a6700; color: #9a6700; }
  .zs-prio-low { border-color: var(--site-muted); color: var(--site-muted); }
  h2 { font-size: 1rem; margin: 1.75rem 0 .15rem; }
  .zs-filter { display: block; margin-bottom: .5rem; }
  .zs-filter input {
    width: 100%;
    max-width: 18rem;
    padding: .35rem .5rem;
    border: 1px solid var(--site-border);
    border-radius: 6px;
    background: var(--site-card);
    color: var(--site-fg);
    font: inherit;
    font-size: .8125rem;
  }
  /* Site-owned striping. Explicit two-color alternation in both themes so the
     runtime detector has an unambiguous signal to sample. */
  .zs-native tbody tr:nth-child(odd) { background: #ffffff; }
  .zs-native tbody tr:nth-child(even) { background: #eaeff5; }
  :root[data-zs-theme="dark"] .zs-native tbody tr:nth-child(odd) { background: #151b23; }
  :root[data-zs-theme="dark"] .zs-native tbody tr:nth-child(even) { background: #303945; }
  @media (max-width: 30rem) {
    th, td { padding: .35rem .4rem; }
    .zs-prio, .zs-status { font-size: .6875rem; }
  }
</style>
</head>
<body>
<main>
  <h1>Support tickets</h1>
  <p class="note">Rendered by the extension's real <code>content.js</code> and
  <code>content.css</code>, not a mirror.</p>
  <table>
    <caption>Open tickets</caption>
    <thead>
      <tr><th scope="col">ID</th><th scope="col">Summary</th><th scope="col">Priority</th><th scope="col">Status</th></tr>
    </thead>
    <tbody id="zs-ticket-rows">
${renderRows(rows)}
    </tbody>
  </table>

  <h2>Filtered view</h2>
  <p class="note">The site hides rows client-side; visible rows must still
  alternate, which is why parity comes from a runtime attribute rather than
  <code>nth-child()</code>.</p>
  <label class="zs-filter">
    <input type="search" id="zs-filter-input" placeholder="Filter by status">
  </label>
  <table>
    <caption>Filtered tickets</caption>
    <thead>
      <tr><th scope="col">ID</th><th scope="col">Summary</th><th scope="col">Status</th></tr>
    </thead>
    <tbody id="zs-filter-rows">
${renderRows(rows.map((row) => ({ ...row, summary: row.summary })))}
    </tbody>
  </table>

  <h2>Site's own striping</h2>
  <p class="note">This table carries its own alternating background colors.
  The extension detects the signal and suppresses its base tint so the site's
  stripes survive; hover tint and outline still apply.</p>
  <table class="zs-native">
    <caption>Site-striped tickets</caption>
    <thead>
      <tr><th scope="col">ID</th><th scope="col">Summary</th><th scope="col">Status</th></tr>
    </thead>
    <tbody>
${renderRows(rows.map((row) => ({ ...row, summary: row.summary })))}
    </tbody>
  </table>
</main>
</body>
</html>`;
  }

  return { ASSETS, escapeHtml, renderRows, renderPreviewDocument };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ZSDemoPreviewTemplate;
}