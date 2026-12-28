#!/usr/bin/env node
'use strict';

/**
 * Cross-browser desktop rendering checks for the Zebra Stripes table fixture.
 *
 * Opt-in visual regression harness. NOT part of `npm test`; run explicitly:
 *
 *   npm run visual:check                       # both available engines
 *   npm run visual:check -- --engine chrome
 *   npm run visual:check -- --engine firefox
 *   npm run visual:check -- --screenshots
 *
 * No npm dependencies. Chrome is driven via the DevTools Protocol (CDP) over a
 * local WebSocket; Firefox is driven via geckodriver over W3C WebDriver (HTTP +
 * fetch). Both engines evaluate the same in-page probe against the real fixture
 * (tests/fixtures/table-rendering/index.html, which links the actual
 * content.css) and return computed-style measurements; Node asserts against
 * expected invariants. Computed-style assertions are preferred over golden
 * screenshots; screenshots are opt-in artifacts under gitignored dist/.
 *
 * After the fixture phase each engine also runs the standalone interactive
 * demo (demo/index.html), which boots the shipped shared/config.js, content.js
 * and content.css inside an about:srcdoc preview realm. The demo phase is a
 * separate navigation with its own checks: it verifies that the real runtime
 * applies the demo's simulated settings and that outer controls reach the
 * preview. The fixture's own checks are unaffected and stay independent.
 *
 * Browser/driver discovery (env overrides):
 *   CHROME_PATH         Chrome/Chromium binary (default: google-chrome)
 *   FIREFOX_PATH         Firefox binary (default: firefox)
 *   GECKODRIVER_PATH      geckodriver binary (default: geckodriver on PATH)
 *   GECKODRIVER_PORT      geckodriver WebDriver port (default: ephemeral free port)
 *
 * Known engine difference (documented in docs/visual-regression.md):
 *   Pointer hover is reliable in headless Chrome via CDP mouse events but is
 *   flaky in headless Firefox via the W3C actions API. When hover does not
 *   trigger in Firefox, the harness records the limitation and relies on the
 *   deterministic :focus-within check instead. This is an evidenced limitation,
 *   not a silently weakened assertion.
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'table-rendering', 'index.html');
const DEMO = path.join(ROOT, 'demo', 'index.html');
const DIST = path.join(ROOT, 'dist', 'visual-checks');

/**
 * Expected semantic cue colors, mirroring tests/fixtures/table-rendering/index.html.
 * The extension paints its tint as a background-image overlay and never touches
 * the row/cell background-color, so these computed colors survive the tint in
 * every state. Values are fixture-specific; see docs/visual-regression.md.
 */
const SEMANTIC_CUE_COLORS = {
  light: {
    'status-warning': 'rgb(255, 248, 197)',
    'status-success': 'rgb(218, 251, 225)',
    'status-error': 'rgb(255, 235, 233)',
    'is-selected': 'rgb(221, 244, 255)',
  },
  dark: {
    'status-warning': 'rgb(59, 45, 19)',
    'status-success': 'rgb(18, 38, 30)',
    'status-error': 'rgb(49, 22, 26)',
    'is-selected': 'rgb(18, 29, 47)',
  },
};

/** Tables the probe must locate; a missing target is a loud failure. */
const REQUIRED_TABLES = [
  'ordinary', 'filtered', 'native', 'status', 'selected',
  'grid', 'grid13', 'customDark', 'customLight',
  'panelDark', 'panelLight', 'uniform', 'focus', 'outside',
];

// ── CLI args ──────────────────────────────────────────────────────────────────

/** Each option maps to a small handler; keeps parseArgs complexity flat. */
const CLI_OPTIONS = {
  '--engine': (args, valueFor) => {
    const v = valueFor();
    if (v !== 'chrome' && v !== 'firefox') fail(`unknown engine: ${v}`);
    args.engines = [v];
  },
  '--screenshots': (args) => { args.screenshots = true; },
  '--no-demo': (args) => { args.demo = false; },
  '--screenshot-dir': (args, valueFor) => { args.screenshotDir = valueFor(); },
  '--chrome': (args, valueFor) => { process.env.CHROME_PATH = valueFor(); },
  '--firefox': (args, valueFor) => { process.env.FIREFOX_PATH = valueFor(); },
  '--geckodriver': (args, valueFor) => { process.env.GECKODRIVER_PATH = valueFor(); },
  '--geckodriver-port': (args, valueFor) => { process.env.GECKODRIVER_PORT = valueFor(); },
  '--help': () => { printHelp(); process.exit(0); },
  '-h': () => { printHelp(); process.exit(0); },
};

function parseArgs(argv) {
  const args = {
    engines: process.env.VISUAL_CHECK_ENGINES
      ? process.env.VISUAL_CHECK_ENGINES.split(',').map(s => s.trim()).filter(Boolean)
      : ['chrome', 'firefox'],
    screenshots: process.env.VISUAL_CHECK_SCREENSHOTS === '1',
    demo: process.env.VISUAL_CHECK_DEMO !== '0',
    screenshotDir: null,
  };
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    const handler = Object.hasOwn(CLI_OPTIONS, a) ? CLI_OPTIONS[a] : null;
    if (!handler) fail(`unknown option: ${a}`);
    // Lazy value accessor: handlers that need a value call it; the option name
    // is baked in so the error message stays accurate.
    const valueFor = () => {
      const value = argv[++i];
      if (!value || value.startsWith('--')) fail(`${a} requires a value`);
      return value;
    };
    handler(args, valueFor);
  }
  if (args.engines.length === 0) fail('select at least one engine');
  return args;
}

function printHelp() {
  process.stdout.write(`
Usage: npm run visual:check [-- <options>]

  --engine chrome|firefox   Run a single engine (default: both available)
  --screenshots             Capture PNG screenshots to dist/visual-checks/
  --no-demo                 Skip the standalone demo phase (demo/index.html)
  --screenshot-dir <path>    Override screenshot output directory
  --chrome <path>            Override Chrome binary
  --firefox <path>            Override Firefox binary
  --geckodriver <path>        Override geckodriver binary
  --geckodriver-port <port>   Override geckodriver WebDriver port (default: ephemeral)

Env: CHROME_PATH, FIREFOX_PATH, GECKODRIVER_PATH, GECKODRIVER_PORT,
     VISUAL_CHECK_ENGINES, VISUAL_CHECK_SCREENSHOTS, VISUAL_CHECK_DEMO

Prerequisites: Chrome (system), Firefox (system), geckodriver (PATH or env).
No npm dependencies. No automatic binary downloads.
`);
}

// ── Tool discovery ─────────────────────────────────────────────────────────────
// Pure-JS PATH search (no `which`/`where` subprocess). Works on Linux, macOS,
// and Windows; honors PATHEXT on Windows.

function which(cmd) {
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const dir of paths) {
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) return full;
      } catch { /* keep searching */ }
    }
  }
  return null;
}

/** Fatal harness error. Thrown (not process.exit) so runEngine's finally can clean up. */
class VisualCheckError extends Error {
  constructor(msg) { super(msg); this.name = 'VisualCheckError'; }
}

function fail(msg) { throw new VisualCheckError(msg); }

function resolveTool(envName, defaultCmd) {
  const env = process.env[envName];
  if (env) {
    if (!fs.existsSync(env)) fail(`${envName} points to a missing file: ${env}`);
    return env;
  }
  const found = which(defaultCmd);
  if (!found) fail(`"${defaultCmd}" not found on PATH. Set ${envName}=<path> or install it.`);
  return found;
}

/** Ask the OS for a free loopback port, then release it for geckodriver. */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function fixtureUrl() { return pathToFileURL(FIXTURE).href; }

/**
 * Bounded retry pollers for engine/driver startup. Implemented as bounded
 * recursion so no `await` sits syntactically inside a loop; the attempt bound
 * (max 200) caps stack depth and each await unwinds before the next frame is
 * created. Semantics are identical to the original for-loops: `tries` total
 * checks, `pollAfterDelay` delays before every check (Chrome's DevTools URL
 * poll), `pollWithDelay` checks immediately and delays only between failures
 * (all other startup and navigation polls).
 */
async function pollAfterDelay(check, tries, delayMs, attempt = 0) {
  if (attempt >= tries) return false;
  await sleep(delayMs);
  const value = await check();
  if (value) return value;
  return pollAfterDelay(check, tries, delayMs, attempt + 1);
}

async function pollWithDelay(check, tries, delayMs, attempt = 0) {
  if (attempt >= tries) return false;
  const value = await check();
  if (value) return value;
  await sleep(delayMs);
  return pollWithDelay(check, tries, delayMs, attempt + 1);
}

/** fetch with an abort timeout so a wedged driver cannot hang the run forever. */
function fetchWithTimeout(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(url, { ...opts, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

// ── In-page probe (shared by both engines) ───────────────────────────────────
// Function body evaluated in the page; returns a JSON-serializable object.
// For geckodriver it is the script body (top-level `return` is valid);
// for CDP it is wrapped in an IIFE expression.

// String.raw: the body is regex/source text; raw keeps `\s` and friends
// literal so no double-escaping is needed.
const PROBE_BODY = String.raw`
  const root = document.documentElement;
  const q = (sel) => document.querySelector(sel);
  const qa = (sel) => Array.from(document.querySelectorAll(sel));
  const cs = (el, prop) => getComputedStyle(el).getPropertyValue(prop).trim();

  /** Landmark-scoped caption lookup (the extension's surface selector). */
  function tableByCaption(text) {
    return qa('main table, [role="main"] table').find(t => {
      const cap = t.querySelector('caption');
      return cap && cap.textContent.includes(text);
    });
  }

  /** Document-wide caption lookup — for tables outside both landmarks. */
  function tableByCaptionAnywhere(text) {
    return qa('table').find(t => {
      const cap = t.querySelector('caption');
      return cap && cap.textContent.includes(text);
    });
  }

  function rowInfo(row) {
    const s = getComputedStyle(row);
    return {
      fid: row.dataset.fid || null,
      parity: row.dataset.zsParity || null,
      display: s.display,
      bgImage: s.backgroundImage,
      bgColor: s.backgroundColor,
      outlineColor: s.outlineColor,
      outlineWidth: s.outlineWidth,
    };
  }

  function tintTable(table) {
    if (!table) return null;
    return table.style.getPropertyValue('--zs-tint') || null;
  }

  function nativeStripes(tbody) {
    return tbody ? (tbody.dataset.zsNativeStripes || null) : null;
  }

  const result = {
    theme: root.dataset.zsTheme || null,
    disabled: root.dataset.zsDisabled === 'true',
    vars: {},
    tables: {},
    hover: null,
    focus: null,
  };

  const varNames = ['--zs-even-alpha', '--zs-hover-alpha', '--zs-hover-even-alpha',
    '--zs-even-mix', '--zs-hover-mix', '--zs-hover-even-mix',
    '--zs-outline-alpha-odd', '--zs-outline-alpha-even',
    '--zs-outline-mix-odd', '--zs-outline-mix-even'];
  for (const v of varNames) result.vars[v] = cs(root, v);

  // Example 1: ordinary table — parity alternation + base tint.
  const t1 = tableByCaption('Deployments by region');
  result.tables.ordinary = {
    found: !!t1,
    rows: t1 ? Array.from(t1.querySelectorAll('tbody > tr')).map(rowInfo) : [],
  };

  // Example 2: filtered table — visible-row parity.
  const t2 = q('#filtered-table');
  result.tables.filtered = {
    found: !!t2,
    tbodies: t2 ? Array.from(t2.querySelectorAll('tbody'))
      .map(tb => Array.from(tb.querySelectorAll(':scope > tr')).map(rowInfo)) : [],
  };

  // Example 4: native zebra stripes (site-zebra) — detector marker.
  const t4 = tableByCaption('Monthly spend');
  result.tables.native = t4 ? {
    found: true,
    nativeStripes: nativeStripes(t4.querySelector('tbody')),
    rows: t4.querySelector('tbody')
      ? Array.from(t4.querySelector('tbody').querySelectorAll(':scope > tr')).map(rowInfo)
      : [],
  } : { found: false, nativeStripes: null, rows: [] };

  // Example 6: status-colored rows — semantic cue preservation.
  const t6 = tableByCaption('Incident queue');
  result.tables.status = t6 ? {
    found: true,
    rows: Array.from(t6.querySelectorAll('tbody > tr')).map(r => {
      const td = r.querySelector('td');
      const s = td ? getComputedStyle(td) : null;
      const cue = r.className.split(/\s+/).find(c => c.startsWith('status-')) || null;
      return {
        parity: r.dataset.zsParity || null,
        cue,
        tdBg: s ? s.backgroundColor : null,
        tdColor: s ? s.color : null,
      };
    }),
  } : { found: false, rows: [] };

  // Example 7: selected row — selection cue preservation.
  const t7 = tableByCaption('Select a row to compare');
  if (t7) {
    const sel = t7.querySelector('tr.is-selected td');
    const s = sel ? getComputedStyle(sel) : null;
    result.tables.selected = {
      found: true,
      selBg: s ? s.backgroundColor : null,
      selColor: s ? s.color : null,
    };
  } else {
    result.tables.selected = { found: false, selBg: null, selColor: null };
  }

  // Example 8: interactive ARIA grid under native <main> — must be untouched.
  const t8 = q('table[role="grid"][aria-label="Contribution activity"]');
  result.tables.grid = {
    found: !!t8,
    label: t8 ? t8.getAttribute('aria-label') : null,
    rows: t8 ? Array.from(t8.querySelectorAll('tbody > tr')).map(rowInfo) : [],
  };

  // Example 13: interactive ARIA grid under [role="main"] — must be untouched.
  const t13 = q('table[role="grid"][aria-label="Service health by region"]');
  result.tables.grid13 = {
    found: !!t13,
    label: t13 ? t13.getAttribute('aria-label') : null,
    rows: t13 ? Array.from(t13.querySelectorAll('tbody > tr')).map(rowInfo) : [],
  };

  // Example 9: custom surface tables — tint polarity follows surface, not theme.
  const t9dark = q('.custom-surface-dark');
  const t9light = q('.custom-surface-light');
  result.tables.customDark = { found: !!t9dark, tint: tintTable(t9dark) };
  result.tables.customLight = { found: !!t9light, tint: tintTable(t9light) };

  // Example 10: parent panels — ancestor walk for opaque surface.
  const t10dark = q('.panel-dark table');
  const t10light = q('.panel-light table');
  result.tables.panelDark = { found: !!t10dark, tint: tintTable(t10dark) };
  result.tables.panelLight = { found: !!t10light, tint: tintTable(t10light) };

  // Example 11: uniform table control — no native stripes marker.
  const t11 = tableByCaption('Uniform row backgrounds');
  result.tables.uniform = {
    found: !!t11,
    nativeStripes: t11 ? nativeStripes(t11.querySelector('tbody')) : null,
  };

  // Example 15: keyboard focus row highlighting — focus-within.
  const t15 = tableByCaption('Deployments with per-row actions');
  result.tables.focus = {
    found: !!t15,
    rows: t15 ? Array.from(t15.querySelectorAll('tbody > tr')).map(rowInfo) : [],
  };

  // Example 14: layout table outside both landmarks — must be untouched.
  // Document-wide lookup: this table is a sibling of <main> and the
  // [role="main"] landmark, so the landmark-scoped helper never sees it.
  const t14 = tableByCaptionAnywhere('Site navigation');
  result.tables.outside = {
    found: !!t14,
    rows: t14 ? Array.from(t14.querySelectorAll('tbody > tr')).map(rowInfo) : [],
  };

  // Hover state: Node sets data-vc-hover on a row and dispatches a real mouse
  // move (Chrome) before this probe runs. We read back that row's computed
  // style; the orchestrator compares it against the baseline to detect whether
  // hover actually triggered.
  const hoverRow = q('[data-vc-hover="1"]');
  if (hoverRow) result.hover = rowInfo(hoverRow);

  // Focus state: Node sets data-vc-focus and focuses a child link; the row's
  // :focus-within effect is read back here.
  const focusRow = q('[data-vc-focus="1"]');
  if (focusRow) result.focus = rowInfo(focusRow);

  return result;
`;

function probeForCDP() { return `(function(){ ${PROBE_BODY} })()`; }
function probeForGecko() { return PROBE_BODY; }
function probeFor(engine) { return engine === 'chrome' ? probeForCDP() : probeForGecko(); }

// ── Chrome CDP driver ─────────────────────────────────────────────────────────

class ChromeDriver {
  constructor(binary, options = {}) {
    this.binary = binary;
    this.options = options;
    this.proc = null;
    this.ws = null;
    this.idc = 0;
    this.pending = new Map();
    this.profileDir = null;
  }

  async start() {
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-chrome-'));
    const extensionFlags = this.options.extensionPath
      ? [`--disable-extensions-except=${this.options.extensionPath}`, `--load-extension=${this.options.extensionPath}`]
      : ['--disable-extensions'];
    this.proc = spawn(this.binary, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--user-data-dir=${this.profileDir}`, '--remote-debugging-port=0',
      '--no-first-run', '--no-default-browser-check', '--allow-file-access-from-files',
      ...extensionFlags, ...(this.options.args || []),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let wsUrl = null;
    this.proc.stderr.on('data', d => {
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(String(d));
      if (m) wsUrl = m[1];
    });

    // The stderr listener assigns wsUrl asynchronously; the poll reads it each
    // iteration rather than relying on a loop-local variable.
    const ready = await pollAfterDelay(async () => {
      if (this.proc.exitCode !== null) fail('Chrome exited before DevTools was ready');
      return wsUrl;
    }, 200, 200);
    if (!ready) fail('Chrome did not print a DevTools listening URL');

    const host = wsUrl.replace(/^ws:\/\/([^/]+).*/, '$1');
    const pageWs = await pollWithDelay(async () => {
      try {
        const list = await (await fetchWithTimeout(`http://${host}/json/list`)).json();
        return list.find(t => t.type === 'page')?.webSocketDebuggerUrl;
      } catch { /* retry */ }
      return undefined;
    }, 60, 250);
    if (!pageWs) fail('No page target found in Chrome DevTools');

    this.ws = new WebSocket(pageWs);
    this.ws.onmessage = e => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        p(msg);
      }
    };
    await new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.ws.close();
        rej(new Error('Chrome DevTools WebSocket did not open within 15 seconds'));
      }, 15000);
      this.ws.onopen = () => { clearTimeout(timer); res(); };
      this.ws.onerror = e => { clearTimeout(timer); rej(new Error(`WS error: ${e.message || 'unknown'}`)); };
    });
  }

  async send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.idc;
      this.pending.set(id, m => m.error ? reject(new Error(`${method}: ${JSON.stringify(m.error)}`)) : resolve(m.result));
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async navigate(url) {
    await this.send('Page.enable');
    await this.send('Page.navigate', { url });
    const loaded = await pollWithDelay(async () => {
      const r = await this.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      return r.result.value === 'complete';
    }, 200, 150);
    if (!loaded) fail('Chrome page did not finish loading');
  }

  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
  }

  async screenshot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`Evaluate error: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  }

  async setHover(rect) {
    // Two-step move: headless Chrome hit-testing requires the pointer to enter
    // the element from outside; a single synthetic jump does not set :hover.
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
    await sleep(80);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
    await sleep(300);
  }

  async clearHover() {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
    await sleep(150);
  }

  async stop() {
    if (this.ws) { try { this.ws.close(); } catch { /* ignore */ } }
    if (this.proc?.exitCode === null) this.proc.kill('SIGTERM');
    if (this.profileDir) {
      try { fs.rmSync(this.profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// ── Firefox geckodriver driver ─────────────────────────────────────────────────

class FirefoxDriver {
  constructor(binary, geckoPath, port) {
    this.binary = binary;
    this.geckoPath = geckoPath;
    this.port = port;
    this.proc = null;
    this.sessionId = null;
  }

  async start() {
    this.proc = spawn(this.geckoPath, ['--port', String(this.port), '--host', '127.0.0.1'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc.stderr.on('data', d => process.stderr.write(`[gecko] ${d}`));
    const ready = await pollWithDelay(async () => {
      try {
        const r = await fetchWithTimeout(`http://127.0.0.1:${this.port}/status`);
        return r.ok;
      } catch { /* retry */ }
      return false;
    }, 120, 250);
    if (!ready) fail(`geckodriver did not become ready on port ${this.port}`);
  }

  async post(path, body) {
    const r = await fetchWithTimeout(`http://127.0.0.1:${this.port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(`${path}: ${JSON.stringify(j)}`);
    return j.value;
  }

  async get(path) {
    const r = await fetchWithTimeout(`http://127.0.0.1:${this.port}${path}`);
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(`${path}: ${JSON.stringify(j)}`);
    return j.value;
  }

  async createSession() {
    // moz:firefoxOptions.args forces headless; geckodriver otherwise defaults
    // to a headed Firefox, which fails on headless machines and opens a window.
    const sess = await this.post('/session', {
      capabilities: {
        alwaysMatch: { browserName: 'firefox', 'moz:firefoxOptions': { args: ['--headless'] } },
        firstMatch: [{}],
      },
    });
    this.sessionId = sess.sessionId;
  }

  async navigate(url) {
    await this.post(`/session/${this.sessionId}/url`, { url });
    const loaded = await pollWithDelay(async () => {
      const v = await this.evaluate('return document.readyState;');
      return v === 'complete';
    }, 120, 200);
    if (!loaded) fail('Firefox page did not finish loading');
  }

  /**
   * Unified evaluate interface matching ChromeDriver.evaluate. geckodriver
   * execute/sync takes a function *body*, so bare expression scripts (IIFEs)
   * must be wrapped in `return (...)`. The probe body (starts with `const`)
   * is passed through as-is since it already contains its own `return`.
   */
  async evaluate(script) {
    const trimmed = script.trimStart();
    const body = trimmed.startsWith('(') ? `return (${trimmed});` : script;
    return this.post(`/session/${this.sessionId}/execute/sync`, { script: body, args: [] });
  }

  async setHover(rect) {
    // Two-step pointer move (neutral point -> row). Headless Firefox hover is
    // flaky; on failure the caller falls back to the deterministic
    // focus-within check (documented limitation).
    try {
      await this.post(`/session/${this.sessionId}/actions`, {
        actions: [{
          type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', duration: 0, x: 10, y: 10 },
            { type: 'pointerMove', duration: 0, x: rect.x, y: rect.y },
          ],
        }],
      });
      await sleep(300);
    } catch { /* hover unreliable in headless Firefox */ }
  }

  async clearHover() {
    try {
      await this.post(`/session/${this.sessionId}/actions`, {
        actions: [{
          type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
          actions: [{ type: 'pointerMove', duration: 0, x: 10, y: 10 }],
        }],
      });
      await sleep(150);
    } catch { /* ignore */ }
  }

  async screenshot(file) {
    const v = await this.get(`/session/${this.sessionId}/screenshot`);
    fs.writeFileSync(file, Buffer.from(v, 'base64'));
  }

  async stop() {
    if (this.sessionId) {
      try { await fetchWithTimeout(`http://127.0.0.1:${this.port}/session/${this.sessionId}`, { method: 'DELETE' }); } catch { /* ignore */ }
    }
    if (this.proc?.exitCode === null) this.proc.kill('SIGTERM');
  }
}

// ── Assertion checks (run against every state snapshot) ───────────────────────

const checks = [];
function check(name, fn) { checks.push({ name, fn }); }

check('theme vars present', (r) => {
  if (!r.vars['--zs-even-alpha']) throw new Error('--zs-even-alpha missing');
  if (!r.vars['--zs-hover-alpha']) throw new Error('--zs-hover-alpha missing');
});

check('ordinary table: even rows have gradient tint', (r) => {
  const t = r.tables.ordinary;
  if (!t.found || r.disabled) return;
  const even = t.rows.filter(row => row.parity === 'even');
  if (even.length === 0) throw new Error('no even-parity rows');
  if (!even.some(row => row.bgImage && row.bgImage !== 'none')) {
    throw new Error('even rows have no gradient tint');
  }
});

check('ordinary table: odd rows have no base tint', (r) => {
  const t = r.tables.ordinary;
  if (!t.found || r.disabled || r.hover) return;
  const odd = t.rows.filter(row => row.parity === 'odd');
  if (odd.length === 0) return;
  if (odd.some(row => row.bgImage && row.bgImage !== 'none')) {
    throw new Error('odd rows have a base tint');
  }
});

check('ordinary table: parity alternates', (r) => {
  const t = r.tables.ordinary;
  if (!t.found || r.disabled) return; // disabled gate clears parity markers
  const parities = t.rows.map(row => row.parity);
  if (parities.length < 2) return;
  for (let i = 1; i < parities.length; i++) {
    if (parities[i] === parities[i - 1]) {
      throw new Error(`parity did not alternate at index ${i}: ${parities[i - 1]}`);
    }
  }
});

check('filtered table: visible rows alternate parity', (r) => {
  const t = r.tables.filtered;
  if (!t.found) return;
  for (const rows of t.tbodies) {
    const visible = rows.filter(row => row.parity);
    if (visible.length < 2) continue;
    for (let i = 1; i < visible.length; i++) {
      if (visible[i].parity === visible[i - 1].parity) {
        throw new Error(`filtered table parity did not alternate: ${visible[i - 1].parity}`);
      }
    }
  }
});

check('filtered table: hidden rows carry no parity', (r) => {
  const t = r.tables.filtered;
  if (!t.found) return;
  for (const rows of t.tbodies) {
    for (const row of rows) {
      if (row.display === 'none' && row.parity) {
        throw new Error(`hidden row ${row.fid || '(unknown)'} carries parity ${row.parity}`);
      }
    }
  }
});

check('native stripes: site-zebra tbody is marked', (r) => {
  const t = r.tables.native;
  if (!t.found || r.disabled) return;
  if (t.nativeStripes !== 'true') throw new Error(`site-zebra not marked (got ${t.nativeStripes})`);
});

check('native stripes: marked even rows keep site background', (r) => {
  const t = r.tables.native;
  if (!t.found || t.nativeStripes !== 'true' || r.disabled || r.hover) return;
  const even = t.rows.filter(row => row.parity === 'even');
  if (even.length === 0) return;
  if (even.some(row => row.bgImage && row.bgImage !== 'none')) {
    throw new Error('native-striped even rows got the extension tint');
  }
});

check('status rows: semantic cue colors preserved', (r) => {
  const t = r.tables.status;
  if (!t.found) return;
  const theme = r.theme === 'dark' ? 'dark' : 'light';
  const expected = SEMANTIC_CUE_COLORS[theme];
  const cueRows = t.rows.filter(row => row.cue && expected[row.cue]);
  if (cueRows.length === 0) throw new Error('no recognized status-cue rows');
  for (const row of cueRows) {
    if (row.tdBg !== expected[row.cue]) {
      throw new Error(`status cue "${row.cue}" background is "${row.tdBg}", expected "${expected[row.cue]}"`);
    }
  }
  const kinds = new Set(cueRows.map(x => x.cue));
  for (const k of ['status-warning', 'status-success', 'status-error']) {
    if (!kinds.has(k)) throw new Error(`missing ${k} status row`);
  }
});

check('selected row: selection cue background preserved', (r) => {
  const t = r.tables.selected;
  if (!t.found) return;
  const theme = r.theme === 'dark' ? 'dark' : 'light';
  const want = SEMANTIC_CUE_COLORS[theme]['is-selected'];
  if (t.selBg !== want) {
    throw new Error(`selected row background is "${t.selBg}", expected "${want}"`);
  }
});

check('grid exclusion: no parity markers on grid rows', (r) => {
  for (const key of ['grid', 'grid13']) {
    const t = r.tables[key];
    if (!t.found) continue;
    const marked = t.rows.filter(row => row.parity);
    if (marked.length > 0) throw new Error(`${key} grid table has ${marked.length} parity-marked rows`);
  }
});

check('grid exclusion: no tint on grid rows', (r) => {
  for (const key of ['grid', 'grid13']) {
    const t = r.tables[key];
    if (!t.found) continue;
    const tinted = t.rows.filter(row => row.bgImage && row.bgImage !== 'none');
    if (tinted.length > 0) throw new Error(`${key} grid table has ${tinted.length} tinted rows`);
  }
});

check('custom surface dark: white tint (polarity follows surface)', (r) => {
  const t = r.tables.customDark;
  if (!t.found || r.disabled) return;
  if (t.tint !== 'rgb(255, 255, 255)') {
    throw new Error(`custom-surface-dark tint is "${t.tint}", expected rgb(255, 255, 255)`);
  }
});

check('custom surface light: black tint (polarity follows surface)', (r) => {
  const t = r.tables.customLight;
  if (!t.found || r.disabled) return;
  if (t.tint !== 'rgb(0, 0, 0)') {
    throw new Error(`custom-surface-light tint is "${t.tint}", expected rgb(0, 0, 0)`);
  }
});

check('panel dark: white tint from ancestor panel', (r) => {
  const t = r.tables.panelDark;
  if (!t.found || r.disabled) return;
  if (t.tint !== 'rgb(255, 255, 255)') {
    throw new Error(`panel-dark tint is "${t.tint}", expected rgb(255, 255, 255)`);
  }
});

check('panel light: black tint from ancestor panel', (r) => {
  const t = r.tables.panelLight;
  if (!t.found || r.disabled) return;
  if (t.tint !== 'rgb(0, 0, 0)') {
    throw new Error(`panel-light tint is "${t.tint}", expected rgb(0, 0, 0)`);
  }
});

check('uniform table: no native stripes marker', (r) => {
  const t = r.tables.uniform;
  if (!t.found) return;
  if (t.nativeStripes === 'true') throw new Error('uniform table was marked native-striped (over-trigger)');
});

check('focus example: rows carry parity markers', (r) => {
  const t = r.tables.focus;
  if (!t.found || r.disabled) return;
  if (!t.rows.some(row => row.parity)) throw new Error('focus example table has no parity markers');
});

check('outside landmarks: layout table has no parity', (r) => {
  const t = r.tables.outside;
  if (!t.found) return;
  const marked = t.rows.filter(row => row.parity);
  if (marked.length > 0) throw new Error(`layout table outside landmarks has ${marked.length} parity markers`);
});

check('focus-within: focused row gains tint (skipped when disabled)', (r) => {
  if (!r.focus || r.disabled) return;
  if (!r.focus.bgImage || r.focus.bgImage === 'none') {
    throw new Error('focus-within row has no tint');
  }
});

check('disabled gate: tints cleared while disabled', (r) => {
  if (!r.disabled) return;
  const t = r.tables.ordinary;
  if (!t.found) return;
  const tinted = t.rows.filter(row => row.bgImage && row.bgImage !== 'none');
  if (tinted.length > 0) throw new Error(`${tinted.length} rows still tinted while disabled`);
});

function runChecks(result) {
  let pass = 0, failCount = 0;
  const failures = [];
  for (const { name, fn } of checks) {
    try { fn(result); pass++; } catch (e) { failCount++; failures.push({ name, msg: e.message }); }
  }
  return { pass, failCount, failures };
}

/**
 * Fixture-integrity guard: every required table must be located in the baseline
 * snapshot. Without this, a renamed/removed fixture yields "all checks pass"
 * because every per-table check early-returns on `!t.found`.
 */
function assertFixtureIntegrity(baseline) {
  const missing = REQUIRED_TABLES.filter(k => !baseline.tables[k]?.found);
  if (missing.length > 0) {
    throw new VisualCheckError(`fixture integrity: missing required tables: ${missing.join(', ')}`);
  }
}

// ── Orchestration ─────────────────────────────────────────────────────────────

let activeDriver = null;

/**
 * Content-script smoke test: the interactive fixture simulates parity, so the
 * real content.js is checked separately on runtime.html. Sequential retries;
 * each attempt waits for the previous one to settle.
 */
async function waitForContentScript(driver, label) {
  const striped = `(() => {
    const error = document.documentElement.dataset.runtimeError;
    if (error) throw new Error(error);
    const row = document.getElementById('runtime-even');
    return row?.dataset.zsParity === 'even' &&
      getComputedStyle(row).backgroundImage.includes('gradient');
  })()`;
  const ready = await pollAfterDelay(() => driver.evaluate(striped), 30, 100);
  if (!ready) fail(`${label}: content.js did not stripe the second visible row`);
  process.stdout.write('  content script smoke test passed\n');
}

/** Applies a fixture toggle (theme select or disabled checkbox) and waits. */
async function applyFixtureToggle(driver, script, settleMs = 300) {
  await driver.evaluate(script);
  await sleep(settleMs);
}

/**
 * Drives the fixture through every state the harness asserts on and returns
 * all snapshots. Order matters: markers are cleared between states so later
 * probes do not report stale data.
 */
async function collectStates(driver, engine, args) {
  const snapDir = args.screenshotDir || DIST;
  const snapStamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snap = async (name) => {
    if (!args.screenshots) return;
    fs.mkdirSync(snapDir, { recursive: true });
    const file = path.join(snapDir, `${engine}-${name}-${snapStamp}.png`);
    await driver.screenshot(file);
    process.stdout.write(`  screenshot: ${file}\n`);
  };

  // 1. Baseline: light theme, no hover/focus markers.
  const baseline = await driver.evaluate(probeFor(engine));
  assertFixtureIntegrity(baseline);
  await snap('light');

  // 2. Focus-within: mark + focus a child link in the focus example table.
  await driver.evaluate(`
    (() => {
      const t = Array.from(document.querySelectorAll('main table, [role="main"] table'))
        .find(t => { const c = t.querySelector('caption'); return c && c.textContent.includes('Deployments with per-row actions'); });
      if (!t) return;
      const row = t.querySelector('tbody > tr');
      if (!row) return;
      row.dataset.vcFocus = '1';
      const link = row.querySelector('a');
      if (link) link.focus();
    })()
  `);
  await sleep(150);
  const focusState = await driver.evaluate(probeFor(engine));
  // Clear the marker so later state probes do not report a stale focus row
  // (it would otherwise leak into screenshots and the hover/dark states).
  await driver.evaluate(`document.querySelectorAll('[data-vc-focus="1"]').forEach(el => el.removeAttribute('data-vc-focus'))`);
  await sleep(50);

  // 3. Hover: mark an even row and dispatch a real mouse move.
  const hoverRectJson = await driver.evaluate(`
    (() => {
      const t = Array.from(document.querySelectorAll('main table, [role="main"] table'))
        .find(t => { const c = t.querySelector('caption'); return c && c.textContent.includes('Deployments by region'); });
      if (!t) return null;
      const row = t.querySelector('tbody > tr[data-zs-parity="even"]');
      if (!row) return null;
      row.scrollIntoView({ block: 'center' });
      row.dataset.vcHover = '1';
      const rect = row.getBoundingClientRect();
      return JSON.stringify({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
    })()
  `);
  let hoverState = baseline;
  let hoverTriggered = false;
  if (hoverRectJson) {
    const rect = JSON.parse(hoverRectJson);
    await driver.setHover(rect);
    hoverState = await driver.evaluate(probeFor(engine));
    // Compare the marked row's bgImage against a baseline even row's bgImage.
    const marked = hoverState.hover;
    const baseEven = baseline.tables.ordinary.rows.find(r2 => r2.parity === 'even');
    hoverTriggered = !!(marked && baseEven && marked.bgImage !== baseEven.bgImage);
    await driver.clearHover();
    // Clear the marker so later state probes do not report a stale hover row.
    await driver.evaluate(`document.querySelectorAll('[data-vc-hover="1"]').forEach(el => el.removeAttribute('data-vc-hover'))`);
  }

  // 4. Dark theme.
  await applyFixtureToggle(driver, `
    (() => { const s = document.querySelector('#theme'); s.value = 'dark'; s.dispatchEvent(new Event('change', { bubbles: true })); })()
  `);
  const darkState = await driver.evaluate(probeFor(engine));
  await snap('dark');

  // 5. Theme restoration: back to light.
  await applyFixtureToggle(driver, `
    (() => { const s = document.querySelector('#theme'); s.value = 'light'; s.dispatchEvent(new Event('change', { bubbles: true })); })()
  `);
  const restoredState = await driver.evaluate(probeFor(engine));

  // 6. Disabled gate.
  await applyFixtureToggle(driver, `
    (() => { const c = document.querySelector('#disabled'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); })()
  `);
  const disabledState = await driver.evaluate(probeFor(engine));
  await snap('disabled');

  // 7. Standard-style restoration: re-enable.
  await applyFixtureToggle(driver, `
    (() => { const c = document.querySelector('#disabled'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); })()
  `);
  const reEnabledState = await driver.evaluate(probeFor(engine));
  await snap('re-enabled');

  return {
    baseline, focusState, hoverState, hoverTriggered, hoverRectJson,
    darkState, restoredState, disabledState, reEnabledState,
  };
}

/** Counts tinted rows in the ordinary table (0 when the table is missing). */
function countTinted(state) {
  return state.tables.ordinary?.rows?.filter(r2 => r2.bgImage && r2.bgImage !== 'none').length ?? 0;
}

/**
 * Shared pass/fail recorder for the pure verification functions. Each recorded
 * assertion contributes exactly one to pass or failCount; failures are pushed
 * onto the caller's array. Used by verifyRestorationStates and verifyDemo so
 * their contract stays identical.
 */
function createRecorder(failures) {
  let pass = 0, failCount = 0;
  return {
    record(ok, message) {
      if (ok) { pass++; return; }
      failures.push(message);
      failCount++;
    },
    tally() { return { pass, failCount }; },
  };
}

/**
 * Verifies the fixture toggles and theme restoration actually took effect.
 * Each check contributes exactly one to pass or failCount. Pure: no driver I/O.
 */
function verifyRestorationStates(states, failures) {
  const { baseline, darkState, disabledState, reEnabledState } = states;
  const { record, tally } = createRecorder(failures);

  // Confirm the fixture controls actually reached the expected states; the
  // disabled-only check would otherwise pass vacuously if the toggle broke.
  record(disabledState.disabled,
    '  [disabled gate] fixture toggle did not activate the disabled state');
  record(!reEnabledState.disabled,
    '  [re-enabled] fixture toggle did not restore the enabled state');

  // Theme restoration: tint polarity must not change with theme.
  record(darkState.tables.customDark?.tint === baseline.tables.customDark?.tint,
    `  [theme restoration] custom-surface-dark tint changed: ${baseline.tables.customDark?.tint} -> ${darkState.tables.customDark?.tint}`);
  record(darkState.tables.customLight?.tint === baseline.tables.customLight?.tint,
    `  [theme restoration] custom-surface-light tint changed: ${baseline.tables.customLight?.tint} -> ${darkState.tables.customLight?.tint}`);

  // Standard-style restoration: re-enabled tint count must match baseline.
  record(countTinted(reEnabledState) === countTinted(baseline),
    `  [standard-style restoration] tinted row count changed after disable/re-enable: ${countTinted(baseline)} -> ${countTinted(reEnabledState)}`);

  return tally();
}

/**
 * Hover verification. Chrome must trigger pointer hover; Firefox records the
 * documented limitation instead of failing. Returns the failCount delta.
 */
function verifyHover(engine, states, failures) {
  const { hoverRectJson, hoverTriggered, hoverState } = states;
  if (hoverRectJson && !hoverTriggered) {
    if (engine === 'chrome') {
      failures.push('  [hover] pointer hover did not trigger in headless Chrome (unexpected)');
      return 1;
    }
    process.stdout.write('  NOTE: pointer hover did not trigger in headless Firefox; the deterministic :focus-within check is used instead (documented limitation).\n');
    return 0;
  }
  if (hoverTriggered) {
    // Assert the hovered row gained a gradient tint.
    const marked = hoverState.hover;
    if (!marked.bgImage || marked.bgImage === 'none') {
      failures.push('  [hover] hovered row has no gradient tint');
      return 1;
    }
  }
  return 0;
}

// ── Standalone demo phase ───────────────────────────────────────────────────────
// demo/index.html boots the shipped shared/config.js, content.js and content.css
// inside an about:srcdoc preview realm. The demo persists its simulated
// settings under `zs-demo:settings` (never the extension's `zsConfigV1`), so
// this phase exercises the real runtime against the demo's own config model.
// It is a separate navigation with its own checks; the fixture phase above is
// unaffected.

/** Single source of truth for the demo's expected rendered values. */
const ZSConfig = require(path.join(ROOT, 'shared', 'config.js'));

/** Even-row tint the harness drives the demo slider to, to prove propagation. */
const DEMO_SLIDER_EVEN = 20;

// Plain template literal: the demo body contains no backslash escapes, so
// String.raw would be pointless here (the fixture probe above needs it).
const DEMO_PROBE_BODY = `
  const frame = document.getElementById('demo-preview');
  const doc = frame ? frame.contentDocument : null;
  const win = frame ? frame.contentWindow : null;
  const root = doc ? doc.documentElement : null;

  const result = {
    found: !!frame,
    status: null,
    readout: null,
    controls: {},
    preview: { found: false, parity: [], tinted: [] },
  };

  const statusEl = document.getElementById('demo-status');
  const readoutEl = document.getElementById('demo-readout');
  if (statusEl) result.status = statusEl.textContent;
  if (readoutEl) result.readout = readoutEl.textContent;

  for (const [key, id] of Object.entries({
    enabled: 'demo-enabled', even: 'demo-even', hover: 'demo-hover',
    outline: 'demo-outline', theme: 'demo-theme',
  })) {
    const el = document.getElementById(id);
    if (!el) continue;
    result.controls[key] = el.type === 'checkbox' ? el.checked : el.value;
  }

  if (doc && root && win) {
    const p = result.preview;
    p.found = true;
    p.theme = root.dataset.zsTheme || null;
    p.disabled = root.dataset.zsDisabled === 'true';
    p.vars = {};
    for (const v of ['--zs-even-mix', '--zs-hover-mix', '--zs-hover-even-mix',
                     '--zs-even-alpha', '--zs-hover-alpha', '--zs-hover-even-alpha']) {
      p.vars[v] = win.getComputedStyle(root).getPropertyValue(v).trim();
    }

    const table = doc.querySelector('main table');
    const tbody = table ? table.querySelector('tbody') : null;
    if (tbody) {
      const rows = Array.from(tbody.children).filter(el => el.tagName === 'TR');
      const visible = rows.filter(r => win.getComputedStyle(r).display !== 'none');
      p.parity = visible.map(r => r.dataset.zsParity || null);
      p.tinted = visible.map(r => {
        const bg = win.getComputedStyle(r).backgroundImage;
        return !!(bg && bg !== 'none');
      });
      p.nativeStripes = tbody.dataset.zsNativeStripes || null;
    }
  }

  return result;
`;

function probeForDemo(engine) {
  return engine === 'chrome' ? `(function(){ ${DEMO_PROBE_BODY} })()` : DEMO_PROBE_BODY;
}

function demoUrl() { return pathToFileURL(DEMO).href; }

/** True once the preview realm has booted the runtime and assigned parity. */
function demoReady(snapshot) {
  const p = snapshot?.preview;
  return !!(p?.found && !p.disabled && Array.isArray(p.parity) &&
    p.parity.length >= 2 && p.parity.every(v => v === 'odd' || v === 'even'));
}

/** Counts gradient-tinted rows in the demo preview (0 when absent). */
function countDemoTinted(state) {
  return state?.preview?.tinted?.filter(Boolean).length ?? 0;
}

/** Polls the demo probe until `predicate` holds; fails loudly otherwise. */
async function waitForDemo(engine, driver, label, predicate, tries = 80, delayMs = 150) {
  const value = await pollWithDelay(
    async () => {
      const snapshot = await driver.evaluate(probeForDemo(engine));
      return predicate(snapshot) ? snapshot : false;
    },
    tries, delayMs,
  );
  if (!value) fail(`${label}: demo preview did not reach the expected state`);
  return value;
}

/**
 * Pure demo verification. Mirrors the same record()/failCount contract as
 * verifyRestorationStates: each assertion contributes exactly one to pass or
 * failCount. No driver I/O, so it is unit-testable on its own.
 */
function verifyDemo(states, failures) {
  const { baseline, sliderState, disabledState, reEnabledState } = states;
  const p = baseline?.preview;
  const { record, tally } = createRecorder(failures);

  if (!p?.found) {
    record(false, '  [demo] preview iframe was not found');
    return tally();
  }

  const want = ZSConfig.normalizePreset(ZSConfig.DEFAULT_PRESET);
  const pct = (v) => Number(String(v ?? '').replace('%', ''));

  record(!p.disabled, '  [demo] preview booted with the disabled gate set');
  record(p.parity.length >= 2, '  [demo] preview has fewer than two visible rows');

  let alternates = p.parity.length >= 2;
  for (let i = 1; i < p.parity.length; i++) {
    if (p.parity[i] === p.parity[i - 1]) alternates = false;
  }
  record(alternates, `  [demo] preview visible rows did not alternate parity: ${p.parity.join(', ')}`);

  const evenIdx = p.parity.map((v, i) => (v === 'even' ? i : -1)).filter(i => i >= 0);
  const oddIdx = p.parity.map((v, i) => (v === 'odd' ? i : -1)).filter(i => i >= 0);
  record(evenIdx.length > 0 && evenIdx.every(i => p.tinted[i]),
    '  [demo] even-parity rows are not tinted');
  record(oddIdx.every(i => !p.tinted[i]),
    '  [demo] odd-parity rows are tinted');

  record(p.vars['--zs-even-mix'] === `${want.evenMix}%`,
    `  [demo] rendered --zs-even-mix is "${p.vars['--zs-even-mix']}", expected "${want.evenMix}%"`);
  record(p.vars['--zs-hover-mix'] === `${want.hoverMix}%`,
    `  [demo] rendered --zs-hover-mix is "${p.vars['--zs-hover-mix']}", expected "${want.hoverMix}%"`);

  // Outer control -> preview propagation, plus the hover floor the runtime
  // must never go below for the newly selected even-row tint.
  const nextEven = DEMO_SLIDER_EVEN;
  const floor = ZSConfig.hoverFloor(nextEven);
  record(sliderState?.preview?.vars?.['--zs-even-mix'] === `${nextEven}%`,
    `  [demo] slider change did not reach the preview: "${sliderState?.preview?.vars?.['--zs-even-mix']}"`);
  record(pct(sliderState?.preview?.vars?.['--zs-hover-mix']) === floor,
    `  [demo] hover floor mismatch after slider change: "${sliderState?.preview?.vars?.['--zs-hover-mix']}", expected ${floor}%`);

  record(disabledState?.preview?.disabled === true,
    '  [demo] disable toggle did not reach the preview');
  const markedWhileDisabled = (disabledState?.preview?.parity ?? []).filter(v => v != null).length;
  record(markedWhileDisabled === 0,
    `  [demo] ${markedWhileDisabled} rows kept parity markers while disabled`);
  record(countDemoTinted(disabledState) === 0,
    `  [demo] ${countDemoTinted(disabledState)} rows stayed tinted while disabled`);

  record(reEnabledState?.preview?.disabled === false,
    '  [demo] re-enable did not clear the disabled gate');
  record(countDemoTinted(reEnabledState) === countDemoTinted(baseline),
    `  [demo] tinted row count changed after disable/re-enable: ${countDemoTinted(baseline)} -> ${countDemoTinted(reEnabledState)}`);

  return tally();
}

/** Drives the demo through boot, slider change, disable, and re-enable. */
async function runDemoPhase(driver, engine, args) {
  const label = engine === 'chrome' ? 'Chrome' : 'Firefox';
  await driver.navigate(demoUrl());
  // The preview iframe is lazily loaded; bring it into view so it boots.
  await driver.evaluate(`(() => { const f = document.getElementById('demo-preview'); if (f) f.scrollIntoView(); })()`);
  const ready = await waitForDemo(engine, driver, `${label} demo boot`, demoReady);
  process.stdout.write('  demo: runtime booted and applied the default preset\n');

  const baseline = ready;

  // Slider change: even-row tint 8% -> DEMO_SLIDER_EVEN%.
  await driver.evaluate(`(() => {
    const el = document.getElementById('demo-even');
    el.value = '${DEMO_SLIDER_EVEN}';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const sliderState = await waitForDemo(
    engine, driver, `${label} demo slider`,
    (s) => s.preview.vars['--zs-even-mix'] === `${DEMO_SLIDER_EVEN}%`,
  );

  // Disable gate.
  await driver.evaluate(`(() => {
    const el = document.getElementById('demo-enabled');
    el.checked = false;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const disabledState = await waitForDemo(
    engine, driver, `${label} demo disable`,
    (s) => s.preview.disabled === true,
  );

  // Standard-style restoration: re-enable.
  await driver.evaluate(`(() => {
    const el = document.getElementById('demo-enabled');
    el.checked = true;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const reEnabledState = await waitForDemo(
    engine, driver, `${label} demo re-enable`,
    (s) => s.preview.disabled === false && s.preview.vars['--zs-even-mix'] === `${DEMO_SLIDER_EVEN}%`,
  );

  return { baseline, sliderState, disabledState, reEnabledState };
}

/** Prints the demo phase summary. Pure reporting over verifyDemo. */
function reportDemo(states) {
  const failures = [];
  const { pass, failCount } = verifyDemo(states, failures);
  process.stdout.write(`  demo checks: ${pass} pass, ${failCount} fail\n`);
  if (failures.length > 0) process.stdout.write(`  demo failures:\n${failures.join('\n')}\n`);
  return { pass, failCount, failures };
}

/**
 * Runs every assertion against every captured state and prints the summary.
 * Pure: no driver interaction, so it can be unit-tested independently.
 */
function reportResults(engine, states) {
  const { baseline, focusState, hoverState, darkState, restoredState, disabledState, reEnabledState } = states;

  const allStates = [
    ['baseline (light)', baseline], ['focus-within', focusState], ['hover', hoverState],
    ['dark theme', darkState], ['theme restored', restoredState],
    ['disabled gate', disabledState], ['re-enabled', reEnabledState],
  ];
  let pass = 0, failCount = 0;
  const failures = [];
  for (const [stateName, state] of allStates) {
    const result = runChecks(state);
    pass += result.pass;
    failCount += result.failCount;
    for (const f of result.failures) failures.push(`  [${stateName}] ${f.name}: ${f.msg}`);
  }

  const restoration = verifyRestorationStates(states, failures);
  pass += restoration.pass;
  failCount += restoration.failCount;
  failCount += verifyHover(engine, states, failures);

  process.stdout.write(`  checks: ${pass} pass, ${failCount} fail\n`);
  if (failures.length > 0) process.stdout.write(`  failures:\n${failures.join('\n')}\n`);
  return { pass, failCount, failures };
}

async function runEngine(engine, args) {
  const label = engine === 'chrome' ? 'Chrome' : 'Firefox';
  process.stdout.write(`\n=== ${label} ===\n`);

  let port = null;
  if (engine === 'firefox') {
    port = process.env.GECKODRIVER_PORT ? Number(process.env.GECKODRIVER_PORT) : await findFreePort();
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail(`invalid geckodriver port: ${process.env.GECKODRIVER_PORT}`);
    }
  }

  const driver = engine === 'chrome'
    ? new ChromeDriver(chromePath)
    : new FirefoxDriver(firefoxPath, geckoPath, port);
  activeDriver = driver;

  try {
    await driver.start();
    if (engine === 'firefox') await driver.createSession();
    // The interactive fixture simulates parity. Check the actual content
    // script separately so its browser API calls cannot regress unnoticed.
    await driver.navigate(new URL('runtime.html', fixtureUrl()).href);
    await waitForContentScript(driver, label);
    await driver.navigate(fixtureUrl());
    const states = await collectStates(driver, engine, args);
    const fixture = reportResults(engine, states);
    if (args.demo) {
      const demoStates = await runDemoPhase(driver, engine, args);
      const demo = reportDemo(demoStates);
      return {
        pass: fixture.pass + demo.pass,
        failCount: fixture.failCount + demo.failCount,
      };
    }
    return fixture;
  } finally {
    await driver.stop();
    activeDriver = null;
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

let chromePath, firefoxPath, geckoPath;

/**
 * Runs engines strictly one at a time, in order. Recursive rather than a loop
 * so no `await` sits inside a loop; each engine still fully starts, runs, and
 * stops its own browser/driver process before the next one begins.
 */
async function runEngines(engines, args, index = 0) {
  if (index >= engines.length) return false;
  const { failCount } = await runEngine(engines[index], args);
  const rest = await runEngines(engines, args, index + 1);
  return failCount > 0 || rest;
}

async function main() {
  if (process.env.README_SCREENSHOTS === '1') {
    await generateReadmeScreenshots();
    return;
  }

  const args = parseArgs(process.argv.slice(2));
  for (const engine of args.engines) {
    if (engine !== 'chrome' && engine !== 'firefox') fail(`unknown engine: ${engine}`);
  }
  chromePath = args.engines.includes('chrome') ? resolveTool('CHROME_PATH', 'google-chrome') : null;
  firefoxPath = args.engines.includes('firefox') ? resolveTool('FIREFOX_PATH', 'firefox') : null;
  // Firefox and geckodriver are resolved only for the Firefox engine, so a
  // Chrome-only run needs neither Firefox binary nor geckodriver.
  if (args.engines.includes('firefox')) geckoPath = resolveTool('GECKODRIVER_PATH', 'geckodriver');

  process.stdout.write(`visual-checks: ${versions()}\n`);
  process.stdout.write(`fixture: ${FIXTURE}\n`);
  if (args.demo) process.stdout.write(`demo: ${DEMO}\n`);

  const anyFail = await runEngines(args.engines, args);

  process.stdout.write(`\n${anyFail ? 'FAILURES detected' : 'All checks passed'}\n`);
  process.exit(anyFail ? 1 : 0);
}

async function generateReadmeScreenshots() {
  const extensionPath = path.join(ROOT, 'dist', 'chrome');
  if (!fs.existsSync(path.join(extensionPath, 'manifest.json'))) {
    fail('Chrome build is missing; run `npm run build` first.');
  }
  const chrome = resolveTool('CHROME_PATH', 'google-chrome');
  const output = path.join(ROOT, 'docs', 'assets');
  fs.mkdirSync(output, { recursive: true });

  const fixture = new ChromeDriver(chrome);
  try {
    await fixture.start();
    await fixture.setViewport(1440, 900);
    await fixture.navigate(pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'readme-visuals.html')).href);
    const states = await fixture.evaluate(`(() => [...document.querySelectorAll('iframe')].map(frame => {
      const doc = frame.contentDocument;
      if (!doc?.querySelector('#second')) return { loaded: false };
      const even = doc.querySelector('#second');
      const disabled = frame.dataset.enabled === 'false';
      return { loaded: true, disabled, gate: doc.documentElement.dataset.zsDisabled,
        parity: even.dataset.zsParity, image: getComputedStyle(even).backgroundImage };
    }))()`);
    const ready = states.length === 4 && states.every(state => state.loaded && (
      state.disabled ? state.gate === 'true' :
        state.parity === 'even' && state.image.includes('gradient')
    ));
    if (!ready) fail(`screenshot fixture state mismatch: ${JSON.stringify(states)}`);
    const composite = path.join(output, 'before-after.png');
    await fixture.screenshot(composite);
    process.stdout.write(`Wrote ${path.relative(ROOT, composite)}\n`);
  } finally {
    await fixture.stop();
  }

  const popup = new ChromeDriver(chrome, { extensionPath });
  try {
    await popup.start();
    await popup.setViewport(400, 850);
    const id = crypto.createHash('sha256').update(extensionPath).digest('hex')
      .slice(0, 32).replace(/./g, digit => String.fromCodePoint(97 + Number.parseInt(digit, 16)));
    await popup.navigate(`chrome-extension://${id}/popup.html`);
    if (await popup.evaluate('document.title') !== 'Zebra Stripes') {
      fail('Chrome blocked the unpacked extension popup. Set CHROME_PATH to a Chromium binary that permits --load-extension.');
    }
    const screenshot = path.join(output, 'settings-popup.png');
    await popup.screenshot(screenshot);
    process.stdout.write(`Wrote ${path.relative(ROOT, screenshot)}\n`);
  } finally {
    await popup.stop();
  }
}

function versions() {
  const out = [`Node ${process.version}`];
  for (const [label, cmd] of [['Chrome', chromePath], ['Firefox', firefoxPath], ['geckodriver', geckoPath]]) {
    if (!cmd) continue;
    try {
      const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 10000 });
      const v = (r.stdout || r.stderr || '').split('\n')[0].trim();
      if (v) out.push(`${label} ${v}`);
    } catch { /* ignore */ }
  }
  return out.join(' | ');
}

// ── Entrypoint guard ──────────────────────────────────────────────────────────
// Running as the main module launches the harness and installs the Ctrl-C
// cleanup; importing it as a library (e.g., from tests/visual-checks.test.js)
// must only expose the pure seams below — no browser spawn, no process exit.

if (require.main === module) {
  // Best-effort cleanup on Ctrl-C: kill the active browser/driver
  // synchronously. The OS reaps it on process exit; the full async stop()
  // cannot run in a signal handler.
  process.on('SIGINT', () => {
    if (activeDriver?.proc?.exitCode === null) {
      try { activeDriver.proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
    process.exit(130);
  });

  main().catch(e => {
    if (e instanceof VisualCheckError) {
      process.stderr.write(`\nvisual-checks: ${e.message}\n`);
    } else {
      process.stderr.write(`\nvisual-checks: fatal: ${e.stack || e.message}\n`);
    }
    process.exit(1);
  });
}

// Stable, pure test seams: no driver I/O and no browser binaries required.
module.exports = {
  parseArgs,
  pollAfterDelay,
  pollWithDelay,
  runChecks,
  assertFixtureIntegrity,
  countTinted,
  verifyRestorationStates,
  verifyHover,
  reportResults,
  probeFor,
  // Standalone demo phase seams
  verifyDemo,
  countDemoTinted,
  demoReady,
  probeForDemo,
  ZSConfig,
  VisualCheckError,
  REQUIRED_TABLES,
};
