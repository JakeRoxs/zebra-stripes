'use strict';

/**
 * Explicit allowlist of files that make up the Zebra Stripes Chrome MV3
 * extension, plus validators that keep that list honest.
 *
 * The list is fixed on purpose. A generic crawler over manifest strings could
 * package arbitrary local JSON/text files and silently miss future path
 * forms. Instead the build fails loudly when the manifest or popup.html drift
 * away from this list.
 *
 * Validation is intentionally narrow. It inspects only the manifest fields
 * that carry local file paths (icons, action.default_icon,
 * action.default_popup, content_scripts[].js/.css) plus src/href attributes
 * in popup.html. No other manifest key is examined, and no future manifest
 * schema is assumed.
 */

const fs = require('node:fs');
const path = require('node:path');

const MANIFEST_NAME = 'manifest.json';

/** Every file staged into dist/chrome, in a stable order. */
const EXTENSION_FILES = [
  'manifest.json',
  'shared/config.js',
  'content.js',
  'content.css',
  'popup.html',
  'popup.js',
  'popup.css',
  'icons/zebra-stripes16.png',
  'icons/zebra-stripes32.png',
  'icons/zebra-stripes48.png',
  'icons/zebra-stripes128.png',
];

const ALLOWED = new Set(EXTENSION_FILES);

/**
 * Deterministic comparator for sorted reference lists. Preserves the default
 * Array#sort() semantics (lexicographic UTF-16 code-unit order) so staged
 * output stays byte-stable across platforms and Node versions. An explicit
 * comparator is required (SonarQube S2871); locale-aware sorting would
 * introduce locale-dependent ordering we do not want here.
 */
function compareRefs(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Collect local file paths referenced by the specific manifest fields that
 * carry them. Does not inspect any other manifest key.
 */
function collectManifestRefs(manifest) {
  const refs = new Set();
  const add = (v) => {
    if (typeof v === 'string' && v.trim()) refs.add(v.trim());
  };

  for (const size of Object.values(manifest.icons ?? {})) add(size);
  for (const size of Object.values(manifest.action?.default_icon ?? {})) add(size);
  add(manifest.action?.default_popup);

  for (const script of manifest.content_scripts ?? []) {
    for (const js of script.js ?? []) add(js);
    for (const css of script.css ?? []) add(css);
  }

  return [...refs].sort(compareRefs);
}

/**
 * Validate the manifest against the allowlist.
 * Returns the references, drawn from the fields above, not covered by it.
 */
function findUnknownManifestRefs(manifest) {
  return collectManifestRefs(manifest).filter((ref) => {
    const normalized = ref.replaceAll('\\', '/').replace(/^\.\/+/, '');
    return !ALLOWED.has(normalized);
  });
}

/**
 * Extract local file references from popup.html via src/href attributes only.
 * Used to detect drift, never to drive the file list.
 */
function extractHtmlRefs(html) {
  const refs = new Set();
  const re = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  for (const match of html.matchAll(re)) {
    const base = match[1].split(/[?#]/)[0].trim();
    if (!base) continue;
    if (base.startsWith('#') || base.startsWith('//')) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(base)) continue;
    refs.add(base.replaceAll('\\', '/'));
  }
  return [...refs].sort(compareRefs);
}

/**
 * Validate that every source file in the allowlist is a regular file that
 * resolves inside the repository root. Rejects symlinks and junctions so a
 * linked asset cannot cause the build to copy from outside the workspace.
 *
 * @returns {string[]} human-readable problems, empty when clean
 */
function validateSourceFiles(root) {
  const problems = [];
  const rootReal = fs.realpathSync(root);

  for (const rel of EXTENSION_FILES) {
    const abs = path.join(root, ...rel.split('/'));
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      problems.push(`${rel}: not found`);
      continue;
    }
    if (stat.isSymbolicLink()) {
      problems.push(`${rel}: symlink or junction, not a regular file`);
      continue;
    }
    if (!stat.isFile()) {
      problems.push(`${rel}: not a regular file`);
      continue;
    }
    const real = fs.realpathSync(abs);
    if (!real.startsWith(rootReal + path.sep) && real !== rootReal) {
      problems.push(`${rel}: resolves outside the repository root (${real})`);
    }
  }

  return problems;
}

/**
 * Validate the dist target directory before it is wiped.
 *
 * Rejects:
 *  - a target that is itself a symlink or junction
 *  - a symlinked or junctioned parent directory
 *  - a target or parent whose realpath escapes the repository root
 *  - a misnamed or root-level target
 *
 * Any inspection error other than "does not exist" fails closed: the build
 * refuses to wipe rather than proceeding on an unverified path.
 *
 * @returns {{ problems: string[], target: string }}
 */
function validateTarget(root, target, expectedName = 'chrome') {
  const problems = [];
  const resolvedTarget = path.resolve(target);
  const resolvedRoot = path.resolve(root);
  const rootReal = fs.realpathSync(root);

  if (resolvedTarget === resolvedRoot) {
    problems.push('target resolves to the repository root');
  }
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    problems.push(`target escapes the repository root: ${resolvedTarget}`);
  }
  if (path.basename(resolvedTarget) !== expectedName) {
    problems.push(`unexpected target directory name: ${path.basename(resolvedTarget)}`);
  }

  /**
   * Inspect one path component. ENOENT is acceptable because the path is
   * created on a successful build; every other error fails closed.
   */
  const inspect = (p, label) => {
    let stat;
    try {
      stat = fs.lstatSync(p);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      problems.push(`${label} could not be inspected: ${err?.message ?? ''}`);
      return;
    }
    if (stat.isSymbolicLink()) {
      problems.push(`${label} is a symlink or junction: ${p}`);
    }
    let real;
    try {
      real = fs.realpathSync(p);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      problems.push(`${label} could not be resolved: ${err?.message ?? ''}`);
      return;
    }
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      problems.push(`${label} resolves outside the repository root: ${real}`);
    }
  };

  inspect(resolvedTarget, 'target');
  inspect(path.dirname(resolvedTarget), 'dist parent');

  return { problems, target: resolvedTarget };
}

/**
 * Validate the shape of a checked-in Firefox overlay config
 * (config/firefox.json). Only the browser_specific_settings.gecko and
 * browser_specific_settings.gecko_android overlays are inspected; any other
 * keys are ignored and never copied into the artifact.
 *
 * The contract is deliberately narrow, matching this project only:
 *  - gecko.id: an email-shaped extension ID (<= 80 chars) or a brace-wrapped
 *    UUID
 *  - gecko.strict_min_version: a dotted numeric version string, no whitespace
 *  - gecko.data_collection_permissions.required: exactly ["none"]
 *  - gecko_android: an object declaring Android compatibility (required by
 *    AMO); its optional strict_min_version must be a dotted numeric version
 *    string, no whitespace
 *
 * @returns {string[]} problems, empty when the overlay is valid
 */
const FIREFOX_ID_MAX_LENGTH = 80;
const EMAIL_SHAPED_ID = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const BRACE_UUID = /^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;
const DOTTED_NUMERIC = /^\d+(\.\d+)*$/;

/** Prefix every overlay diagnostic so it names the checked-in config file. */
function firefoxProblem(message) {
  return `config/firefox.json: ${message}`;
}

/** Validate gecko.id against the AMO contract. Returns a problem message or null. */
function validateGeckoId(id) {
  if (!id) return 'gecko.id must be a non-empty string';
  if (id.length > FIREFOX_ID_MAX_LENGTH) return `gecko.id must be at most ${FIREFOX_ID_MAX_LENGTH} characters`;
  if (!EMAIL_SHAPED_ID.test(id) && !BRACE_UUID.test(id)) {
    return 'gecko.id must be an email-shaped extension ID or a brace-wrapped UUID';
  }
  return null;
}

/** Validate a dotted numeric version string. Returns a problem message or null. */
function validateDottedVersion(version, field) {
  if (!version || !DOTTED_NUMERIC.test(version)) {
    return `${field} must be a dotted numeric version string with no whitespace`;
  }
  return null;
}

/** Validate gecko.data_collection_permissions. Returns a problem message or null. */
function validateDataCollectionPermissions(dcp) {
  if (!dcp || typeof dcp !== 'object' || Array.isArray(dcp)) {
    return 'gecko.data_collection_permissions must be an object';
  }
  if (!Array.isArray(dcp.required) || dcp.required.length !== 1 || dcp.required[0] !== 'none') {
    return 'gecko.data_collection_permissions.required must be exactly ["none"]';
  }
  return null;
}

// AMO reads gecko_android to treat an extension as Android compatible.
// It must be present; its strict_min_version is optional but must be valid
// when given.
/** Validate browser_specific_settings.gecko_android. Returns a problem message or null. */
function validateGeckoAndroid(android) {
  if (android === undefined || android === null) {
    return 'missing browser_specific_settings.gecko_android object (required for Android compatibility)';
  }
  if (typeof android !== 'object' || Array.isArray(android)) {
    return 'browser_specific_settings.gecko_android must be an object';
  }
  if (android.strict_min_version !== undefined) {
    const version = typeof android.strict_min_version === 'string' ? android.strict_min_version : '';
    return validateDottedVersion(version, 'gecko_android.strict_min_version');
  }
  return null;
}

function validateFirefoxOverlayConfig(config) {
  const problems = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return [firefoxProblem('must be a JSON object')];
  }
  const bss = config.browser_specific_settings;
  if (!bss || typeof bss !== 'object' || Array.isArray(bss)) {
    return [firefoxProblem('missing browser_specific_settings object')];
  }
  const gecko = bss.gecko;
  if (!gecko || typeof gecko !== 'object' || Array.isArray(gecko)) {
    return [firefoxProblem('missing browser_specific_settings.gecko object')];
  }

  const geckoIdProblem = validateGeckoId(typeof gecko.id === 'string' ? gecko.id.trim() : '');
  if (geckoIdProblem) problems.push(firefoxProblem(geckoIdProblem));

  const minVersionProblem = validateDottedVersion(
    typeof gecko.strict_min_version === 'string' ? gecko.strict_min_version : '',
    'gecko.strict_min_version',
  );
  if (minVersionProblem) problems.push(firefoxProblem(minVersionProblem));

  const dcpProblem = validateDataCollectionPermissions(gecko.data_collection_permissions);
  if (dcpProblem) problems.push(firefoxProblem(dcpProblem));

  const androidProblem = validateGeckoAndroid(bss.gecko_android);
  if (androidProblem) problems.push(firefoxProblem(androidProblem));

  return problems;
}

/**
 * Structurally merge a validated overlay into a manifest object. The overlay
 * wins on conflict; arrays are replaced wholesale, never merged. Only the
 * browser_specific_settings.gecko and browser_specific_settings.gecko_android
 * sections are touched; data_collection_permissions stays under gecko only.
 *
 * @param {object} manifest the root manifest to merge into
 * @param {object} browserSpecificSettings the validated overlay's
 *   browser_specific_settings section
 */
function mergeFirefoxOverlay(manifest, browserSpecificSettings) {
  const merged = { ...manifest };
  const base = merged.browser_specific_settings ?? {};
  const geckoOverlay = browserSpecificSettings.gecko ?? {};
  const androidOverlay = browserSpecificSettings.gecko_android ?? {};
  merged.browser_specific_settings = {
    ...base,
    gecko: {
      ...(typeof base.gecko === 'object' && base.gecko !== null ? base.gecko : {}),
      ...geckoOverlay,
    },
    gecko_android: {
      ...(typeof base.gecko_android === 'object' && base.gecko_android !== null ? base.gecko_android : {}),
      ...androidOverlay,
    },
  };
  return merged;
}

module.exports = {
  EXTENSION_FILES,
  MANIFEST_NAME,
  collectManifestRefs,
  extractHtmlRefs,
  findUnknownManifestRefs,
  validateSourceFiles,
  validateTarget,
  validateFirefoxOverlayConfig,
  mergeFirefoxOverlay,
};
