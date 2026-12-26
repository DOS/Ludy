// SPDX-License-Identifier: AGPL-3.0-only
// Fail-closed CI path scoping classifier for ci.yml and e2e.yml (#13169).
//
// Profiles (ONLY for pull_request targeting a non-release branch, from a non-protected head branch, with zero
// protected-path changes):
//   - docs_only: every changed file is plain docs not read by code (parity with tools/ci/docs-only.mjs).
//   - web_only: every changed file is under apps/web/** (non-protected, safe path, no Dockerfile/binary).
//     Runs static/typecheck/unit/knip + Marketing site matrix; skips DB shards, backend Docker/extension, Playwright e2e.
//   - app_ui_only: every changed file is under apps/app/** or e2e/** (non-protected, safe path, no Dockerfile/binary).
//     Runs static/typecheck/unit/knip + Playwright e2e; skips DB shards, backend Docker/extension, Marketing site.
//   - full: everything else (push, merge_group, workflow_dispatch, schedule, PR targeting main/release, PR from
//     dev/main/release, any protected path, empty/failed diff, malformed path, or any unclassified/mixed path).
//
// Workflows run the base branch's copy of this file alongside HEAD^1's docs-only.mjs and protected-paths.mjs in
// $RUNNER_TEMP, never the PR's own copy, so a PR cannot widen its own fast path.
//
// Usage:
//   node <copy of ci-scope.mjs>    writes scope, docs_only, run_db, run_backend, run_app, run_web, run_e2e, run_docker
//                                  to $GITHUB_OUTPUT (or prints JSON when --json is passed)
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDocPath, markdownReadsByCode } from './docs-only.mjs';
import { classify as classifyProtectedPaths } from './protected-paths.mjs';

const FULL_CI_BASE_REFS = new Set(['main', 'release']);
const PROTECTED_HEADS = new Set(['dev', 'main', 'release']);

// Allow plain workspace path characters including Next.js route groups/dynamic segments `()`, `[]` and TanStack Router `$`.
// Control chars, whitespace, quotes, backslashes, colons, empty segments, `.`, `..`, and `node_modules` fail closed.
const SAFE_PATH_RE = /^[\w./()$[\]-]+$/;
const DISALLOWED_SCOPED_FILE_RE = /(?:^|\/)Dockerfile(?:\.|$)|\.dockerfile$|\.(?:wasm|node|so|dylib|dll|exe)$/i;
const APP_UI_ALLOWED_EXT_RE = /\.(?:ts|tsx|css)$/i;
const DISALLOWED_GIT_MODES = new Set(['120000', '160000']);

// Runtime/helper files under apps/app/ or e2e/ imported (directly or transitively) by *.db.test.ts suites.
// Any change here MUST run the database shards (full CI). tools/test/ci-scope.test.ts enforces this list against
// the live import graph of every *.db.test.ts file so new cross-boundary imports cannot silently skip db shards.
export const DB_TEST_SCOPED_DEPS = [
  /^apps\/app\/src\/lib\/(?:bank-statement|social-import|xlsx)\.ts$/,
  /^e2e\/fake-tax-portal\//,
];

/**
 * @typedef {'full' | 'docs_only' | 'web_only' | 'app_ui_only'} CiScopeName
 * @typedef {{
 *   scope: CiScopeName,
 *   docs_only: boolean,
 *   run_db: boolean,
 *   run_backend: boolean,
 *   run_app: boolean,
 *   run_web: boolean,
 *   run_e2e: boolean,
 *   run_docker: boolean,
 *   reason: string,
 * }} CiScopeResult
 */

/** @param {string} reason @returns {CiScopeResult} */
function fullResult(reason) {
  return {
    scope: 'full',
    docs_only: false,
    run_db: true,
    run_backend: true,
    run_app: true,
    run_web: true,
    run_e2e: true,
    run_docker: true,
    reason,
  };
}

/** @param {string} reason @returns {CiScopeResult} */
function docsOnlyResult(reason) {
  return {
    scope: 'docs_only',
    docs_only: true,
    run_db: false,
    run_backend: false,
    run_app: false,
    run_web: false,
    run_e2e: false,
    run_docker: false,
    reason,
  };
}

/** @param {string} reason @returns {CiScopeResult} */
function webOnlyResult(reason) {
  return {
    scope: 'web_only',
    docs_only: false,
    run_db: false,
    run_backend: false,
    run_app: false,
    run_web: true,
    run_e2e: false,
    run_docker: false,
    reason,
  };
}

/** @param {string} reason @returns {CiScopeResult} */
function appUiOnlyResult(reason) {
  return {
    scope: 'app_ui_only',
    docs_only: false,
    run_db: false,
    run_backend: false,
    run_app: true,
    run_web: false,
    run_e2e: true,
    run_docker: false,
    reason,
  };
}

/**
 * True only for a clean repo-relative path with no traversal, control chars, whitespace, or node_modules segment.
 * @param {unknown} path
 * @returns {boolean}
 */
export function isSafeScopedPath(path) {
  if (typeof path !== 'string' || path.length === 0 || !SAFE_PATH_RE.test(path)) return false;
  const segments = path.split('/');
  return !segments.some((seg) => seg === '' || seg === '.' || seg === '..' || seg === 'node_modules');
}

/** @param {string} path @returns {boolean} */
function isWebScopedPath(path) {
  return isSafeScopedPath(path) && path.startsWith('apps/web/') && !DISALLOWED_SCOPED_FILE_RE.test(path);
}

/** @param {string} path @returns {boolean} */
function isAppUiScopedPath(path) {
  if (!isSafeScopedPath(path) || DISALLOWED_SCOPED_FILE_RE.test(path)) return false;
  if (!APP_UI_ALLOWED_EXT_RE.test(path)) return false;
  if (DB_TEST_SCOPED_DEPS.some((re) => re.test(path))) return false;
  // Restrict apps/app/ to src/ and test/ (and source extensions .ts/.tsx/.css) so apps/app/public/**, binary
  // assets (e.g. ?url imports), and Vite/build configs (bundled into the kernel container image and checked by
  // kernel-image T12) always run full CI; restrict e2e/ to test specs and helpers so e2e/fake-tax-portal/**,
  // e2e/fake-model/**, and compose files always run full CI.
  return (
    path.startsWith('apps/app/src/') ||
    path.startsWith('apps/app/test/') ||
    path.startsWith('e2e/tests/') ||
    path.startsWith('e2e/tests-ai/') ||
    path.startsWith('e2e/lib/')
  );
}

/** @param {unknown} ref @returns {boolean} */
function isFullCiBaseRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) return true;
  return FULL_CI_BASE_REFS.has(ref) || ref.startsWith('release/');
}

/** @param {unknown} ref @returns {boolean} */
function isProtectedHeadRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) return true;
  return PROTECTED_HEADS.has(ref) || ref.startsWith('release/');
}

/**
 * Pure fail-closed CI scope classification.
 * @param {{
 *   eventName?: unknown,
 *   baseRef?: unknown,
 *   headRef?: unknown,
 *   files?: unknown,
 *   codeReadPrefixes?: string[] | undefined,
 * }} input
 * @returns {CiScopeResult}
 */
export function classifyCiScope(input) {
  if (!input || typeof input !== 'object') {
    return fullResult('missing classification input; running full matrix');
  }
  const { eventName, baseRef, headRef, files, codeReadPrefixes = [] } = input;

  if (eventName !== 'pull_request') {
    return fullResult('non-pull_request event always runs the full matrix');
  }
  if (isFullCiBaseRef(baseRef)) {
    return fullResult('pull request targeting main, release, or an unset base branch always runs the full matrix');
  }
  if (isProtectedHeadRef(headRef)) {
    return fullResult('pull request from a protected or empty head branch always runs the full matrix');
  }
  if (!Array.isArray(files) || files.length === 0) {
    return fullResult('no changed files found; running full matrix');
  }
  if (!files.every((p) => isSafeScopedPath(p))) {
    return fullResult('changed files include an unsafe or malformed path; running full matrix');
  }

  /** @type {string[]} */
  const safeFiles = files;

  const protectedHits = classifyProtectedPaths(safeFiles);
  if (protectedHits.length > 0) {
    return fullResult(`${protectedHits.length} of ${safeFiles.length} changed file(s) match protected paths; running full matrix`);
  }

  if (safeFiles.every((p) => isDocPath(p))) {
    if (!Array.isArray(codeReadPrefixes)) {
      return fullResult('invalid code-read prefix list; running full matrix');
    }
    const readByCode = safeFiles.filter((p) => codeReadPrefixes.some((prefix) => p === prefix || p.startsWith(prefix))).length;
    if (readByCode > 0) {
      return fullResult(`${readByCode} of ${safeFiles.length} changed doc file(s) are read by code; running full matrix`);
    }
    return docsOnlyResult(`all ${safeFiles.length} changed file(s) are docs`);
  }

  if (safeFiles.every((p) => isWebScopedPath(p))) {
    return webOnlyResult(`all ${safeFiles.length} changed file(s) are under apps/web/`);
  }

  if (safeFiles.every((p) => isAppUiScopedPath(p))) {
    return appUiOnlyResult(`all ${safeFiles.length} changed file(s) are under apps/app/ or e2e/`);
  }

  return fullResult(`${safeFiles.length} changed file(s) span backend, shared, or unclassified paths; running full matrix`);
}

/** @param {string[]} args @param {string} [cwd] */
function git(args, cwd) {
  // Suppress git stderr so PR-controlled paths or branch names never reach workflow logs.
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * Parse `git diff --no-ext-diff --raw --no-renames -z` output and fail closed on symlinks (120000),
 * gitlinks/submodules (160000), unexpected rename/copy records, or malformed entries.
 * @param {string} raw
 * @returns {string[]}
 */
export function parseRawDiffZ(raw) {
  if (typeof raw !== 'string') throw new Error('expected raw diff string');
  if (raw === '') return [];
  const fields = raw.split('\0');
  if (fields[fields.length - 1] !== '') throw new Error('unterminated raw diff output');
  fields.pop();
  if (fields.length % 2 !== 0) throw new Error('odd field count in raw diff output');

  /** @type {string[]} */
  const paths = [];
  for (let i = 0; i < fields.length; i += 2) {
    const meta = fields[i] ?? '';
    const filePath = fields[i + 1] ?? '';
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(meta);
    if (!match) throw new Error('unexpected raw diff metadata record');
    const oldMode = match[1] ?? '';
    const newMode = match[2] ?? '';
    const status = match[3] ?? '';
    if (status === 'R' || status === 'C') throw new Error('unexpected rename/copy in --no-renames diff');
    if (DISALLOWED_GIT_MODES.has(oldMode) || DISALLOWED_GIT_MODES.has(newMode)) {
      throw new Error('symlink or gitlink change requires full CI');
    }
    if (!filePath) throw new Error('empty path in raw diff output');
    paths.push(filePath);
  }
  return paths;
}

/**
 * List changed files between HEAD^1 and HEAD on GitHub's two-parent pull request merge commit.
 * Uses `--raw --no-renames -z` so both sides of a rename are listed and symlinks/submodules fail closed.
 * @returns {string[]}
 */
export function changedPaths() {
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/);
  if (parents.length !== 3) throw new Error(`HEAD is not a two-parent merge commit (${parents.length - 1} parents)`);
  const raw = git(['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--raw', '--no-renames', '-z', 'HEAD^1', 'HEAD']);
  return parseRawDiffZ(raw);
}

/**
 * CI entrypoint helper: enforces headRef presence and fail-closed git/code-read error handling.
 * @param {{
 *   eventName?: unknown,
 *   baseRef?: unknown,
 *   headRef?: unknown,
 *   list?: (() => string[]) | undefined,
 *   reads?: (() => string[]) | undefined,
 * }} options
 * @returns {CiScopeResult}
 */
export function decide({
  eventName,
  baseRef,
  headRef,
  list = changedPaths,
  reads = () => [...markdownReadsByCode(process.cwd()).keys()],
}) {
  if (eventName !== 'pull_request') {
    return fullResult('non-pull_request event always runs the full matrix');
  }
  if (isFullCiBaseRef(baseRef)) {
    return fullResult('pull request targeting main, release, or an unset base branch always runs the full matrix');
  }
  if (isProtectedHeadRef(headRef)) {
    return fullResult('pull request from a protected or empty head branch always runs the full matrix');
  }
  let files;
  try {
    files = list();
  } catch {
    return fullResult('could not list changed files; running full matrix');
  }
  if (!Array.isArray(files) || files.length === 0) {
    return fullResult('no changed files found; running full matrix');
  }
  if (!files.every((p) => isSafeScopedPath(p))) {
    return fullResult('changed files include an unsafe or malformed path; running full matrix');
  }

  // Only scan code-read Markdown prefixes when all changed files look like docs, avoiding unnecessary repo walks.
  let codeReadPrefixes = /** @type {string[]} */ ([]);
  if (files.every((p) => isDocPath(p))) {
    try {
      codeReadPrefixes = [...reads()];
    } catch {
      return fullResult('could not scan Markdown paths read by code; running full matrix');
    }
  }

  return classifyCiScope({ eventName, baseRef, headRef, files, codeReadPrefixes });
}

/** @param {CiScopeResult} result @returns {string} */
export function formatGithubOutputs(result) {
  return [
    `scope=${result.scope}`,
    `docs_only=${result.docs_only}`,
    `run_db=${result.run_db}`,
    `run_backend=${result.run_backend}`,
    `run_app=${result.run_app}`,
    `run_web=${result.run_web}`,
    `run_e2e=${result.run_e2e}`,
    `run_docker=${result.run_docker}`,
    '',
  ].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let result;
  try {
    result = decide({
      eventName: process.env.GITHUB_EVENT_NAME ?? '',
      baseRef: process.env.BASE_REF ?? '',
      headRef: process.env.HEAD_REF ?? '',
    });
  } catch {
    result = fullResult('unexpected error; running full matrix');
  }

  // Counts and constant scope names only, never file paths or branch names (#1786).
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result));
  } else {
    console.log(
      `scope=${result.scope} docs_only=${result.docs_only} run_db=${result.run_db} run_backend=${result.run_backend} run_app=${result.run_app} run_web=${result.run_web} run_e2e=${result.run_e2e} run_docker=${result.run_docker}: ${result.reason}`,
    );
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, formatGithubOutputs(result));
  }
}
