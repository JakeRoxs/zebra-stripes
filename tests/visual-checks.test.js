'use strict';

/**
 * Unit tests for scripts/visual-checks.js.
 *
 * The visual harness is a standalone browser CLI (opt-in, not part of
 * `npm test`). These tests import it as a library via the require.main
 * entrypoint guard and exercise only the pure seams it exports — no browser
 * binary, geckodriver, or Chrome DevTools process is ever launched.
 *
 * Covered: CLI parsing, bounded poll semantics, fixture-integrity failure,
 * the assertion registry (runChecks), the extracted verification paths
 * (countTinted, verifyRestorationStates, verifyHover, reportResults), and the
 * standalone demo phase seams (demoReady, countDemoTinted, verifyDemo,
 * probeForDemo).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const VC_PATH = require.resolve('../scripts/visual-checks.js');
const VC = require(VC_PATH);
const {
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
  verifyDemo,
  countDemoTinted,
  demoReady,
  probeForDemo,
  ZSConfig,
  VisualCheckError,
  REQUIRED_TABLES,
} = require(VC_PATH);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A minimal, complete baseline snapshot that passes every assertion. */
function baselineState(overrides = {}) {
  const base = {
    theme: 'light',
    disabled: false,
    vars: {
      '--zs-even-alpha': 'rgba(0, 0, 0, 0.035)',
      '--zs-hover-alpha': 'rgba(0, 0, 0, 0.08)',
    },
    tables: {
      ordinary: {
        found: true,
        rows: [
          { fid: 'r1', parity: 'even', display: 'table-row', bgImage: 'linear-gradient(to right, rgba(0,0,0,0.035) 0%, rgba(0,0,0,0.035) 100%)', bgColor: 'rgb(255, 255, 255)', outlineColor: 'rgba(0,0,0,0)', outlineWidth: '0px' },
          { fid: 'r2', parity: 'odd', display: 'table-row', bgImage: 'none', bgColor: 'rgb(255, 255, 255)', outlineColor: 'rgba(0,0,0,0)', outlineWidth: '0px' },
          { fid: 'r3', parity: 'even', display: 'table-row', bgImage: 'linear-gradient(to right, rgba(0,0,0,0.035) 0%, rgba(0,0,0,0.035) 100%)', bgColor: 'rgb(255, 255, 255)', outlineColor: 'rgba(0,0,0,0)', outlineWidth: '0px' },
        ],
      },
      filtered: { found: true, tbodies: [[{ fid: 'f1', parity: 'even', display: 'table-row' }, { fid: 'f2', parity: 'odd', display: 'table-row' }]] },
      native: { found: true, nativeStripes: 'true', rows: [] },
      status: { found: true, rows: [
        { parity: 'even', cue: 'status-warning', tdBg: 'rgb(255, 248, 197)', tdColor: 'rgb(0,0,0)' },
        { parity: 'odd', cue: 'status-success', tdBg: 'rgb(218, 251, 225)', tdColor: 'rgb(0,0,0)' },
        { parity: 'even', cue: 'status-error', tdBg: 'rgb(255, 235, 233)', tdColor: 'rgb(0,0,0)' },
      ] },
      selected: { found: true, selBg: 'rgb(221, 244, 255)', selColor: 'rgb(0,0,0)' },
      grid: { found: true, label: 'Contribution activity', rows: [{ fid: 'g1', parity: null, display: 'table-row' }] },
      grid13: { found: true, label: 'Service health by region', rows: [{ fid: 'g2', parity: null, display: 'table-row' }] },
      customDark: { found: true, tint: 'rgb(255, 255, 255)' },
      customLight: { found: true, tint: 'rgb(0, 0, 0)' },
      panelDark: { found: true, tint: 'rgb(255, 255, 255)' },
      panelLight: { found: true, tint: 'rgb(0, 0, 0)' },
      uniform: { found: true, nativeStripes: null },
      focus: { found: true, rows: [{ fid: 'x1', parity: 'even', display: 'table-row' }] },
      outside: { found: true, rows: [{ fid: 'o1', parity: null, display: 'table-row' }] },
    },
    hover: null,
    focus: null,
  };
  return deepMerge(base, overrides);
}

/** Full states object as collectStates would return, derived from a baseline. */
function fullStates(overrides = {}) {
  const baseline = baselineState(overrides.baseline || {});
  const clone = (o) => structuredClone(o);
  const DARK_CUE = {
    'status-warning': 'rgb(59, 45, 19)',
    'status-success': 'rgb(18, 38, 30)',
    'status-error': 'rgb(49, 22, 26)',
  };
  const dark = clone(baseline);
  dark.theme = 'dark';
  for (const row of dark.tables.status.rows) {
    if (DARK_CUE[row.cue]) row.tdBg = DARK_CUE[row.cue];
  }
  if (dark.tables.selected) dark.tables.selected.selBg = 'rgb(18, 29, 47)';
  return {
    baseline,
    focusState: { ...clone(baseline), focus: { fid: 'x1', parity: 'even', display: 'table-row', bgImage: 'linear-gradient(to right, rgba(0,0,0,0.08) 0%, rgba(0,0,0,0.08) 100%)' } },
    hoverState: clone(baseline),
    hoverTriggered: false,
    hoverRectJson: null,
    darkState: dark,
    restoredState: clone(baseline),
    disabledState: {
      ...clone(baseline),
      disabled: true,
      // The fixture clears tints while disabled; mirror that so the
      // disabled-gate check sees a consistent snapshot.
      tables: {
        ...clone(baseline).tables,
        ordinary: { found: true, rows: clone(baseline).tables.ordinary.rows.map(r => ({ ...r, bgImage: 'none' })) },
      },
    },
    reEnabledState: clone(baseline),
    ...overrides.states,
  };
}

/** Shallow-ish deep merge for nested test fixtures. */
function deepMerge(target, source) {
  if (!source) return target;
  const out = Array.isArray(target) ? [...target] : { ...target };
  for (const [k, v] of Object.entries(source)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** A demo preview realm snapshot as the demo probe would return it. */
function demoPreview(overrides = {}) {
  return deepMerge({
    found: true,
    theme: 'light',
    disabled: false,
    vars: {
      '--zs-even-mix': '8%',
      '--zs-hover-mix': '16%',
      '--zs-hover-even-mix': '16%',
      '--zs-even-alpha': '0.08',
      '--zs-hover-alpha': '0.16',
      '--zs-hover-even-alpha': '0.16',
    },
    parity: ['odd', 'even', 'odd', 'even', 'odd', 'even', 'odd', 'even'],
    tinted: [false, true, false, true, false, true, false, true],
    nativeStripes: null,
  }, overrides);
}

/** The four demo phase snapshots verifyDemo expects. */
function demoStates(overrides = {}) {
  const wrap = (preview) => ({ found: true, status: null, readout: null, controls: {}, preview });
  const baseline = demoPreview();
  return {
    baseline: wrap(baseline),
    sliderState: wrap(demoPreview({
      vars: { '--zs-even-mix': '20%', '--zs-hover-mix': '24%', '--zs-hover-even-mix': '28%' },
    })),
    disabledState: wrap(demoPreview({
      disabled: true,
      // teardownParity clears the markers, so the probe reports nulls.
      parity: [null, null, null, null, null, null, null, null],
      tinted: [false, false, false, false, false, false, false, false],
      vars: { '--zs-even-mix': '0%', '--zs-hover-mix': '0%', '--zs-hover-even-mix': '0%' },
    })),
    reEnabledState: wrap(demoPreview({
      vars: { '--zs-even-mix': '20%', '--zs-hover-mix': '24%', '--zs-hover-even-mix': '28%' },
    })),
    ...overrides,
  };
}

/** Capture stdout writes for the duration of fn. */
function captureStdout(fn) {
  const writes = [];
  const orig = process.stdout.write;
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  try { fn(); } finally { process.stdout.write = orig; }
  return writes.join('');
}

// ---------------------------------------------------------------------------
// Module surface
// ---------------------------------------------------------------------------

describe('module surface', () => {
  test('exports stable pure seams and no mutable driver internals', () => {
    assert.equal(typeof parseArgs, 'function');
    assert.equal(typeof pollAfterDelay, 'function');
    assert.equal(typeof pollWithDelay, 'function');
    assert.equal(typeof runChecks, 'function');
    assert.equal(typeof assertFixtureIntegrity, 'function');
    assert.equal(typeof countTinted, 'function');
    assert.equal(typeof verifyRestorationStates, 'function');
    assert.equal(typeof verifyHover, 'function');
    assert.equal(typeof reportResults, 'function');
    assert.equal(typeof probeFor, 'function');
    assert.equal(typeof verifyDemo, 'function');
    assert.equal(typeof countDemoTinted, 'function');
    assert.equal(typeof demoReady, 'function');
    assert.equal(typeof probeForDemo, 'function');
    assert.equal(typeof ZSConfig, 'object');
    assert.equal(typeof VisualCheckError, 'function');
    assert.ok(Array.isArray(REQUIRED_TABLES));
    // No driver classes or orchestrator internals leak out.
    assert.equal(VC.ChromeDriver, undefined);
    assert.equal(VC.FirefoxDriver, undefined);
    assert.equal(VC.runEngine, undefined);
    assert.equal(VC.main, undefined);
    assert.equal(VC.runDemoPhase, undefined);
    assert.equal(VC.reportDemo, undefined);
    assert.equal(VC.waitForDemo, undefined);
  });

  test('VisualCheckError is a proper Error subclass with a stable name', () => {
    const err = new VisualCheckError('boom');
    assert.ok(err instanceof Error);
    assert.ok(err instanceof VisualCheckError);
    assert.equal(err.name, 'VisualCheckError');
    assert.equal(err.message, 'boom');
  });
});

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

describe('parseArgs', () => {
  const savedEnv = { ...process.env };
  const restoreEnv = () => {
    for (const k of ['VISUAL_CHECK_ENGINES', 'VISUAL_CHECK_SCREENSHOTS', 'CHROME_PATH', 'FIREFOX_PATH', 'GECKODRIVER_PATH', 'GECKODRIVER_PORT']) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  };

  test('defaults to both engines when env is unset', () => {
    delete process.env.VISUAL_CHECK_ENGINES;
    delete process.env.VISUAL_CHECK_SCREENSHOTS;
    const args = parseArgs([]);
    assert.deepEqual(args.engines, ['chrome', 'firefox']);
    assert.equal(args.screenshots, false);
    assert.equal(args.screenshotDir, null);
    restoreEnv();
  });

  test('VISUAL_CHECK_ENGINES env splits, trims, and filters empties', () => {
    process.env.VISUAL_CHECK_ENGINES = 'chrome, ,firefox';
    const args = parseArgs([]);
    assert.deepEqual(args.engines, ['chrome', 'firefox']);
    restoreEnv();
  });

  test('VISUAL_CHECK_ENGINES with only whitespace yields a failure', () => {
    process.env.VISUAL_CHECK_ENGINES = '  ,  ';
    assert.throws(() => parseArgs([]), /select at least one engine/);
    restoreEnv();
  });

  test('VISUAL_CHECK_SCREENSHOTS=1 enables screenshots', () => {
    process.env.VISUAL_CHECK_SCREENSHOTS = '1';
    const args = parseArgs([]);
    assert.equal(args.screenshots, true);
    restoreEnv();
  });

  test('--engine overrides env engines', () => {
    process.env.VISUAL_CHECK_ENGINES = 'chrome,firefox';
    const args = parseArgs(['--engine', 'chrome']);
    assert.deepEqual(args.engines, ['chrome']);
    restoreEnv();
  });

  test('--engine rejects unknown engine names', () => {
    assert.throws(() => parseArgs(['--engine', 'safari']), /unknown engine: safari/);
    restoreEnv();
  });

  test('--engine without a value fails with the option name in the message', () => {
    assert.throws(() => parseArgs(['--engine']), /--engine requires a value/);
    restoreEnv();
  });

  test('unknown option fails', () => {
    assert.throws(() => parseArgs(['--bogus']), /unknown option: --bogus/);
    restoreEnv();
  });

  test('--screenshots flag sets screenshots', () => {
    const args = parseArgs(['--screenshots']);
    assert.equal(args.screenshots, true);
    restoreEnv();
  });

  test('the demo phase is on by default', () => {
    delete process.env.VISUAL_CHECK_DEMO;
    const args = parseArgs([]);
    assert.equal(args.demo, true);
    restoreEnv();
  });

  test('VISUAL_CHECK_DEMO=0 disables the demo phase', () => {
    process.env.VISUAL_CHECK_DEMO = '0';
    const args = parseArgs([]);
    assert.equal(args.demo, false);
    restoreEnv();
  });

  test('--no-demo disables the demo phase', () => {
    const args = parseArgs(['--no-demo']);
    assert.equal(args.demo, false);
    restoreEnv();
  });

  test('--no-demo takes precedence over VISUAL_CHECK_DEMO=1', () => {
    process.env.VISUAL_CHECK_DEMO = '1';
    const args = parseArgs(['--no-demo']);
    assert.equal(args.demo, false);
    restoreEnv();
  });

  test('--screenshot-dir sets screenshotDir', () => {
    const args = parseArgs(['--screenshot-dir', '/tmp/out']);
    assert.equal(args.screenshotDir, '/tmp/out');
    restoreEnv();
  });

  test('binary path flags map to env overrides without touching args', () => {
    const args = parseArgs(['--chrome', '/usr/bin/chromium', '--firefox', '/usr/bin/firefox',
      '--geckodriver', '/usr/bin/geckodriver', '--geckodriver-port', '4444']);
    assert.equal(process.env.CHROME_PATH, '/usr/bin/chromium');
    assert.equal(process.env.FIREFOX_PATH, '/usr/bin/firefox');
    assert.equal(process.env.GECKODRIVER_PATH, '/usr/bin/geckodriver');
    assert.equal(process.env.GECKODRIVER_PORT, '4444');
    assert.deepEqual(args.engines, ['chrome', 'firefox']);
    restoreEnv();
  });

  test('option values that start with -- are rejected as missing values', () => {
    assert.throws(() => parseArgs(['--screenshot-dir', '--engine', 'chrome']),
      /--screenshot-dir requires a value/);
    restoreEnv();
  });

  test('multiple engines can be selected via repeated flags (last wins)', () => {
    const args = parseArgs(['--engine', 'chrome', '--engine', 'firefox']);
    assert.deepEqual(args.engines, ['firefox']);
    restoreEnv();
  });
});

// ---------------------------------------------------------------------------
// Bounded pollers
// ---------------------------------------------------------------------------

describe('pollAfterDelay', () => {
  test('delays before the first check and returns the truthy value', async () => {
    const order = [];
    const value = await pollAfterDelay(async () => { order.push('check'); return 'found'; }, 3, 1);
    assert.equal(value, 'found');
    assert.equal(order.length, 1);
  });

  test('returns falsy after exhausting tries and runs exactly tries checks', async () => {
    let calls = 0;
    const value = await pollAfterDelay(async () => { calls++; return undefined; }, 3, 1);
    assert.equal(value, false);
    assert.equal(calls, 3);
  });

  test('tries=0 never invokes the check', async () => {
    let calls = 0;
    const value = await pollAfterDelay(async () => { calls++; return 'x'; }, 0, 1);
    assert.equal(value, false);
    assert.equal(calls, 0);
  });

  test('stops early when a middle attempt succeeds', async () => {
    let calls = 0;
    const value = await pollAfterDelay(async () => { calls++; return calls === 2 ? 'ok' : undefined; }, 5, 1);
    assert.equal(value, 'ok');
    assert.equal(calls, 2);
  });

  test('propagates errors from the check', async () => {
    await assert.rejects(
      pollAfterDelay(async () => { throw new Error('probe blew up'); }, 3, 1),
      /probe blew up/,
    );
  });
});

describe('pollWithDelay', () => {
  test('checks immediately and only delays between failures', async () => {
    let calls = 0;
    const t0 = Date.now();
    const value = await pollWithDelay(async () => { calls++; return calls === 1 ? 'found' : undefined; }, 5, 500);
    assert.equal(value, 'found');
    assert.equal(calls, 1);
    assert.ok(Date.now() - t0 < 200, 'no delay when the first check succeeds');
  });

  test('exhausts tries when the check never succeeds', async () => {
    let calls = 0;
    const value = await pollWithDelay(async () => { calls++; return false; }, 3, 1);
    assert.equal(value, false);
    assert.equal(calls, 3);
  });

  test('tries=0 never invokes the check', async () => {
    let calls = 0;
    const value = await pollWithDelay(async () => { calls++; return 'x'; }, 0, 1);
    assert.equal(value, false);
    assert.equal(calls, 0);
  });

  test('propagates errors from the check', async () => {
    await assert.rejects(
      pollWithDelay(async () => { throw new Error('boom'); }, 2, 1),
      /boom/,
    );
  });
});

// ---------------------------------------------------------------------------
// Fixture integrity
// ---------------------------------------------------------------------------

describe('assertFixtureIntegrity', () => {
  test('passes on a complete baseline', () => {
    assert.doesNotThrow(() => assertFixtureIntegrity(baselineState()));
  });

  test('throws a VisualCheckError listing every missing table', () => {
    const broken = baselineState();
    broken.tables.outside.found = false;
    broken.tables.grid.found = false;
    broken.tables.status = { found: false, rows: [] };
    assert.throws(
      () => assertFixtureIntegrity(broken),
      (err) => {
        assert.ok(err instanceof VisualCheckError);
        assert.match(err.message, /fixture integrity: missing required tables/);
        for (const key of ['outside', 'grid', 'status']) {
          assert.ok(err.message.includes(key), `missing table ${key} not listed`);
        }
        return true;
      },
    );
  });

  test('the required table list matches the probe snapshot keys', () => {
    const snapKeys = Object.keys(baselineState().tables);
    for (const key of REQUIRED_TABLES) assert.ok(snapKeys.includes(key), `${key} missing from snapshot`);
  });
});

// ---------------------------------------------------------------------------
// runChecks assertion registry
// ---------------------------------------------------------------------------

describe('runChecks', () => {
  test('a healthy baseline passes every check', () => {
    const r = runChecks(baselineState());
    assert.equal(r.failCount, 0, `failures: ${JSON.stringify(r.failures)}`);
    assert.ok(r.pass > 0);
    assert.equal(r.failures.length, 0);
  });

  test('reports failing check names and messages', () => {
    const broken = baselineState();
    broken.tables.ordinary.rows[1].parity = 'even'; // breaks parity alternation
    const r = runChecks(broken);
    assert.ok(r.failCount >= 1);
    const names = r.failures.map(f => f.name);
    assert.ok(names.includes('ordinary table: parity alternates'), `got: ${names.join(', ')}`);
  });

  test('missing theme vars fail the first check', () => {
    const broken = baselineState();
    broken.vars = {};
    const r = runChecks(broken);
    assert.ok(r.failures.some(f => f.name === 'theme vars present'));
  });

  test('disabled gate: tinted rows while disabled fail the disabled check', () => {
    const broken = baselineState();
    broken.disabled = true; // rows keep their gradient tint
    const r = runChecks(broken);
    assert.ok(r.failures.some(f => f.name === 'disabled gate: tints cleared while disabled'));
  });

  test('grid parity markers fail grid exclusion checks', () => {
    const broken = baselineState();
    broken.tables.grid.rows[0].parity = 'even';
    const r = runChecks(broken);
    assert.ok(r.failures.some(f => f.name === 'grid exclusion: no parity markers on grid rows'));
  });

  test('semantic cue color drift fails the status check with expected value in message', () => {
    const broken = baselineState();
    broken.tables.status.rows[0].tdBg = 'rgb(1, 2, 3)';
    const r = runChecks(broken);
    const f = r.failures.find(x => x.name === 'status rows: semantic cue colors preserved');
    assert.ok(f);
    assert.match(f.msg, /expected "rgb\(255, 248, 197\)"/);
  });

  test('hover state skips base-tint checks (documented hover interaction)', () => {
    const broken = baselineState();
    broken.hover = { fid: 'h', parity: 'even', display: 'table-row', bgImage: 'none' };
    // "odd rows have no base tint" early-returns when hover is present; the
    // parity-alternation check still runs.
    const r = runChecks(broken);
    const skippedNames = r.failures.map(f => f.name);
    assert.ok(!skippedNames.includes('ordinary table: odd rows have no base tint'));
  });
});

// ---------------------------------------------------------------------------
// countTinted
// ---------------------------------------------------------------------------

describe('countTinted', () => {
  test('counts gradient-tinted rows in the ordinary table', () => {
    assert.equal(countTinted(baselineState()), 2);
  });

  test('returns 0 when the ordinary table is missing', () => {
    assert.equal(countTinted({ tables: { ordinary: { found: false, rows: [] } } }), 0);
  });

  test('returns 0 for a state without an ordinary table', () => {
    assert.equal(countTinted({ tables: {} }), 0);
  });
});

// ---------------------------------------------------------------------------
// verifyRestorationStates
// ---------------------------------------------------------------------------

describe('verifyRestorationStates', () => {
  test('healthy states pass all five restoration checks', () => {
    const failures = [];
    const r = verifyRestorationStates(fullStates(), failures);
    assert.equal(r.failCount, 0);
    assert.equal(r.pass, 5);
    assert.deepEqual(failures, []);
  });

  test('disabled toggle that never activated fails with a specific message', () => {
    const failures = [];
    const states = fullStates();
    states.disabledState.disabled = false;
    const r = verifyRestorationStates(states, failures);
    assert.equal(r.failCount, 1);
    assert.match(failures[0], /disabled gate\] fixture toggle did not activate/);
  });

  test('theme restoration tint drift is reported with old and new values', () => {
    const failures = [];
    const states = fullStates();
    states.darkState.tables.customDark.tint = 'rgb(10, 10, 10)';
    const r = verifyRestorationStates(states, failures);
    assert.ok(r.failCount >= 1);
    assert.ok(failures.some(m => /custom-surface-dark tint changed/.test(m)));
    assert.ok(failures.some(m => /rgb\(255, 255, 255\) -> rgb\(10, 10, 10\)/.test(m)));
  });

  test('tint count drift after disable/re-enable is reported', () => {
    const failures = [];
    const states = fullStates();
    states.reEnabledState.tables.ordinary.rows[0].bgImage = 'none'; // one tinted row lost
    const r = verifyRestorationStates(states, failures);
    assert.ok(r.failCount >= 1);
    assert.ok(failures.some(m => /tinted row count changed after disable\/re-enable/.test(m)));
  });

  test('missing tables do not crash verification (optional chaining)', () => {
    const failures = [];
    const states = fullStates();
    states.baseline.tables.customDark = undefined;
    assert.doesNotThrow(() => verifyRestorationStates(states, failures));
  });
});

// ---------------------------------------------------------------------------
// verifyHover
// ---------------------------------------------------------------------------

describe('verifyHover', () => {
  test('hover not triggered in chrome is a hard failure', () => {
    const failures = [];
    const states = fullStates();
    states.hoverRectJson = '{"x":100,"y":100}';
    states.hoverTriggered = false;
    const delta = verifyHover('chrome', states, failures);
    assert.equal(delta, 1);
    assert.ok(failures.some(m => /pointer hover did not trigger in headless Chrome/.test(m)));
  });

  test('hover not triggered in firefox records the documented limitation', () => {
    const failures = [];
    const states = fullStates();
    states.hoverRectJson = '{"x":100,"y":100}';
    states.hoverTriggered = false;
    const out = captureStdout(() => {
      const delta = verifyHover('firefox', states, failures);
      assert.equal(delta, 0);
    });
    assert.match(out, /NOTE: pointer hover did not trigger in headless Firefox/);
    assert.deepEqual(failures, []);
  });

  test('hover triggered without a gradient tint fails', () => {
    const failures = [];
    const states = fullStates();
    states.hoverTriggered = true;
    states.hoverState.hover = { fid: 'h', parity: 'even', display: 'table-row', bgImage: 'none' };
    const delta = verifyHover('chrome', states, failures);
    assert.equal(delta, 1);
    assert.ok(failures.some(m => /hovered row has no gradient tint/.test(m)));
  });

  test('hover triggered with a gradient tint passes silently', () => {
    const failures = [];
    const states = fullStates();
    states.hoverTriggered = true;
    states.hoverState.hover = { fid: 'h', parity: 'even', display: 'table-row', bgImage: 'linear-gradient(to right, rgba(0,0,0,0.08) 0%, rgba(0,0,0,0.08) 100%)' };
    const delta = verifyHover('chrome', states, failures);
    assert.equal(delta, 0);
    assert.deepEqual(failures, []);
  });

  test('no hover rect means nothing to verify', () => {
    const failures = [];
    const states = fullStates(); // hoverRectJson null
    assert.equal(verifyHover('chrome', states, failures), 0);
    assert.deepEqual(failures, []);
  });
});

// ---------------------------------------------------------------------------
// reportResults (integration of the extracted paths)
// ---------------------------------------------------------------------------

describe('reportResults', () => {
  test('healthy states report zero failures and a pass count', () => {
    const states = fullStates();
    const out = captureStdout(() => {
      const r = reportResults('chrome', states);
      assert.equal(r.failCount, 0);
      assert.equal(r.failures.length, 0);
      assert.ok(r.pass > 0);
    });
    assert.match(out, /checks: \d+ pass, 0 fail/);
  });

  test('broken baseline failures are prefixed with the state name', () => {
    const states = fullStates();
    states.baseline.vars = {};
    const out = captureStdout(() => {
      const r = reportResults('chrome', states);
      assert.ok(r.failCount >= 1);
      assert.ok(r.failures.some(m => /\[baseline \(light\)\] theme vars present/.test(m)));
    });
    assert.match(out, /failures:/);
  });

  test('hover failure from chrome engine is included in the aggregate count', () => {
    const states = fullStates();
    states.hoverRectJson = '{"x":1,"y":1}';
    states.hoverTriggered = false;
    captureStdout(() => {
      const r = reportResults('chrome', states);
      assert.ok(r.failures.some(m => /\[hover\] pointer hover did not trigger/.test(m)));
    });
  });

  test('firefox hover limitation does not add a failure', () => {
    const states = fullStates();
    states.hoverRectJson = '{"x":1,"y":1}';
    states.hoverTriggered = false;
    captureStdout(() => {
      const r = reportResults('firefox', states);
      assert.equal(r.failures.length, 0);
      assert.equal(r.failCount, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// Standalone demo phase: pure validation seams
// ---------------------------------------------------------------------------

describe('demoReady', () => {
  test('a booted preview with alternating parity is ready', () => {
    assert.equal(demoReady({ preview: demoPreview() }), true);
  });

  test('a missing preview is not ready', () => {
    assert.equal(demoReady({ preview: { found: false, parity: [], disabled: false } }), false);
  });

  test('a preview still gated disabled is not ready', () => {
    assert.equal(demoReady({ preview: demoPreview({ disabled: true }) }), false);
  });

  test('fewer than two visible rows is not ready', () => {
    assert.equal(demoReady({ preview: demoPreview({ parity: ['odd'] }) }), false);
  });

  test('unassigned parity markers are not ready', () => {
    assert.equal(demoReady({ preview: demoPreview({ parity: [null, null] }) }), false);
  });

  test('a null snapshot is not ready', () => {
    assert.equal(demoReady(null), false);
    assert.equal(demoReady(undefined), false);
  });
});

describe('countDemoTinted', () => {
  test('counts gradient-tinted rows in the demo preview', () => {
    assert.equal(countDemoTinted({ preview: demoPreview() }), 4);
  });

  test('returns 0 when the preview is missing', () => {
    assert.equal(countDemoTinted({ preview: { found: false } }), 0);
  });

  test('returns 0 for a state without a preview', () => {
    assert.equal(countDemoTinted({}), 0);
    assert.equal(countDemoTinted(undefined), 0);
  });
});

describe('verifyDemo', () => {
  test('healthy demo states pass all fourteen checks', () => {
    const failures = [];
    const r = verifyDemo(demoStates(), failures);
    assert.equal(r.failCount, 0, `failures: ${JSON.stringify(failures)}`);
    assert.equal(r.pass, 14);
    assert.deepEqual(failures, []);
  });

  test('a missing preview fails once and short-circuits', () => {
    const failures = [];
    const states = demoStates();
    states.baseline.preview = { found: false, parity: [], tinted: [] };
    const r = verifyDemo(states, failures);
    assert.equal(r.failCount, 1);
    assert.equal(r.pass, 0);
    assert.match(failures[0], /preview iframe was not found/);
  });

  test('booting with the disabled gate set fails the boot check', () => {
    const failures = [];
    const states = demoStates();
    states.baseline.preview.disabled = true;
    const r = verifyDemo(states, failures);
    assert.equal(r.failCount, 1);
    assert.ok(failures.some(m => /booted with the disabled gate set/.test(m)));
  });

  test('parity that does not alternate is reported with the observed sequence', () => {
    const failures = [];
    const states = demoStates();
    states.baseline.preview.parity = ['odd', 'odd', 'even'];
    const r = verifyDemo(states, failures);
    assert.ok(r.failCount >= 1);
    assert.ok(failures.some(m => /did not alternate parity/.test(m)));
    assert.ok(failures.some(m => /odd, odd, even/.test(m)));
  });

  test('an untinted even-parity row fails the tint polarity check', () => {
    const failures = [];
    const states = demoStates();
    states.baseline.preview.tinted[1] = false;
    const r = verifyDemo(states, failures);
    assert.ok(failures.some(m => /even-parity rows are not tinted/.test(m)));
  });

  test('a tinted odd-parity row fails the tint polarity check', () => {
    const failures = [];
    const states = demoStates();
    states.baseline.preview.tinted[0] = true;
    const r = verifyDemo(states, failures);
    assert.ok(failures.some(m => /odd-parity rows are tinted/.test(m)));
  });

  test('rendered even-mix drift reports the configured value', () => {
    const failures = [];
    const states = demoStates();
    states.baseline.preview.vars['--zs-even-mix'] = '9%';
    const r = verifyDemo(states, failures);
    assert.ok(failures.some(m => /rendered --zs-even-mix is "9%"/.test(m)));
    assert.ok(failures.some(m => /expected "8%"/.test(m)));
  });

  test('rendered hover-mix drift reports the configured value', () => {
    const failures = [];
    const states = demoStates();
    states.baseline.preview.vars['--zs-hover-mix'] = '12%';
    const r = verifyDemo(states, failures);
    assert.ok(failures.some(m => /rendered --zs-hover-mix is "12%"/.test(m)));
    assert.ok(failures.some(m => /expected "16%"/.test(m)));
  });

  test('a slider change that never reached the preview is reported', () => {
    const failures = [];
    const states = demoStates();
    states.sliderState.preview.vars['--zs-even-mix'] = '8%';
    const r = verifyDemo(states, failures);
    assert.ok(r.failCount >= 1);
    assert.ok(failures.some(m => /slider change did not reach the preview/.test(m)));
  });

  test('a hover floor below the configured offset is reported', () => {
    const failures = [];
    const states = demoStates();
    // evenMix 20 -> floor 24; a stale 16% render must fail.
    states.sliderState.preview.vars['--zs-hover-mix'] = '16%';
    const r = verifyDemo(states, failures);
    assert.ok(failures.some(m => /hover floor mismatch after slider change/.test(m)));
    assert.ok(failures.some(m => /expected 24%/.test(m)));
  });

  test('the disable toggle that never reached the preview is reported', () => {
    const failures = [];
    const states = demoStates();
    states.disabledState.preview.disabled = false;
    const r = verifyDemo(states, failures);
    assert.ok(failures.some(m => /disable toggle did not reach the preview/.test(m)));
  });

  test('parity markers surviving the disabled gate are reported', () => {
    const failures = [];
    const states = demoStates();
    states.disabledState.preview.parity = ['odd', 'even'];
    states.disabledState.preview.tinted = [false, true];
    const r = verifyDemo(states, failures);
    assert.ok(failures.some(m => /2 rows kept parity markers while disabled/.test(m)));
    assert.ok(failures.some(m => /1 rows stayed tinted while disabled/.test(m)));
  });

  test('re-enable that does not restore the tint count is reported', () => {
    const failures = [];
    const states = demoStates();
    states.reEnabledState.preview.tinted = [false, false, false, false, false, false, false, false];
    const r = verifyDemo(states, failures);
    assert.ok(failures.some(m => /tinted row count changed after disable\/re-enable: 4 -> 0/.test(m)));
  });

  test('missing snapshots do not crash verification (optional chaining)', () => {
    const failures = [];
    const states = demoStates();
    delete states.sliderState;
    assert.doesNotThrow(() => verifyDemo(states, failures));
    assert.ok(failures.length > 0);
  });
});

describe('probeForDemo', () => {
  test('chrome probe is wrapped in an IIFE expression', () => {
    const p = probeForDemo('chrome');
    assert.ok(p.startsWith('(function(){'));
    assert.ok(p.includes("getElementById('demo-preview')"));
  });

  test('firefox probe is a bare script body with top-level return', () => {
    const p = probeForDemo('firefox');
    assert.ok(!p.startsWith('(function(){'));
    assert.ok(p.includes('return result;'));
  });

  test('unknown engine falls back to the gecko body', () => {
    assert.equal(probeForDemo('unknown'), probeForDemo('firefox'));
  });
});

// ---------------------------------------------------------------------------
// probe builders
// ---------------------------------------------------------------------------

describe('probeFor', () => {
  test('chrome probe is wrapped in an IIFE expression', () => {
    const p = probeFor('chrome');
    assert.ok(p.startsWith('(function(){'));
    assert.ok(p.includes('document.documentElement'));
  });

  test('firefox probe is a bare script body with top-level return', () => {
    const p = probeFor('firefox');
    assert.ok(!p.startsWith('(function(){'));
    assert.ok(p.includes('return result;'));
  });

  test('unknown engine falls back to the gecko body', () => {
    assert.equal(probeFor('unknown'), probeFor('firefox'));
  });
});