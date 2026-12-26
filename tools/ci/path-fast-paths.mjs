// SPDX-License-Identifier: AGPL-3.0-only
// Base-controlled path fast-paths for ci.yml and e2e.yml (#11457), following the exact security model of tools/ci/docs-only.mjs:
//   - skip_web: a pull request that touches no apps/web/**, root workspace manifest/lockfile, Dockerfile build inputs, or
//     marketing CI workflow/script files skips the 4 Marketing site jobs in ci.yml while every other job still runs in full.
//   - invariant_only: a Step 0 pull request that touches ONLY **/test/invariant/** (never agent policy files) skips the
//     Playwright shards and AI stack in e2e.yml while protected.yml, ci.yml, docs-check and gitleaks still run in full.
//
// Fail closed: a push, a pull request from dev, main or release (its head is a commit a deploy checks), a checkout that is not
// the two-parent merge commit GitHub made, a failed or empty diff, or any malformed path sets both outputs to false so the
// full matrix runs. It never fails the job itself: an error means "run everything", not "red".
//
// The workflows run the base branch's copy of this file (git show HEAD^1:tools/ci/path-fast-paths.mjs), never the PR's, so a
// PR cannot widen a fast path for itself; a base without it runs the full matrix.
//
// Usage (in the `changes` job of ci.yml and e2e.yml, on a checkout of the merge commit with fetch-depth 2):
//   node <copy of path-fast-paths.mjs>    writes skip_web=true|false and invariant_only=true|false to $GITHUB_OUTPUT
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// A protected branch as a pull request's head: its commits are the ones deploy.yml checks the required gates on.
const PROTECTED_HEADS = new Set(['dev', 'main', 'release']);

// Paths whose change can affect the Marketing site build, Playwright a11y/perf checks, or its CI wiring.
const WEB_AFFECTING = [
  /^apps\/web(?:\/|$)/,
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.dockerignore|tsconfig\.base\.json)$/,
  /^(?:apps\/)?\.gitattributes$/, // git checkout attributes covering apps/web
  /^patches(?:\/|$)/, // apps/web/Dockerfile copies patches/ for pnpm patchedDependencies
  /^tools\/install-git-hooks\.mjs$/, // apps/web/Dockerfile copies the root prepare script
  /^\.github\/workflows\/ci\.yml$/,
  /^tools\/ci\/(?:docker-hub-mirror\.sh|path-fast-paths\.mjs|docs-only\.mjs|ci-scope\.mjs)$/,
];

// A path with no control characters, whitespace, backslashes, leading/trailing slashes, or dot-segments.
function hasSafeSegments(path) {
  if (typeof path !== 'string' || path.length === 0) return false;
  if (/[\x00-\x1f\x7f\s\\]/.test(path)) return false;
  return !path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

// Fail closed: any malformed path is treated as affecting the marketing site (returns true -> do not skip).
export function affectsWeb(path) {
  if (!hasSafeSegments(path)) return true;
  return WEB_AFFECTING.some((re) => re.test(path));
}

// True only for a non-empty list in which no changed path affects the marketing site.
export function canSkipWeb(paths) {
  return Array.isArray(paths) && paths.length > 0 && paths.every((p) => !affectsWeb(p));
}

// Strict allowlist for Step 0 invariant-test-only PRs: only plain path characters under a workspace package's or root
// test/invariant/ directory, never agent policy Markdown files.
export function isInvariantTestPath(path) {
  if (typeof path !== 'string' || !/^[\w./-]+$/.test(path)) return false;
  if (path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return false;
  if (/\.md$/i.test(path)) return false;
  return /^(?:(?:apps|packages|modules)\/[\w.-]+\/)?test\/invariant\/[\w./-]+$/.test(path);
}

// True only for a non-empty list in which every changed path is an invariant test file.
export function isInvariantOnly(paths) {
  return Array.isArray(paths) && paths.length > 0 && paths.every(isInvariantTestPath);
}

function git(args, cwd) {
  // git's own messages never reach the log (stderr ignored): only the counts this file prints do.
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

// The paths a pull request changes: its merge commit against the first parent (the base it merges into). --no-renames lists
// both sides of a rename, so moving a file out of apps/web/ or into test/invariant/ cannot bypass a check.
function changedPaths() {
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/);
  if (parents.length !== 3) throw new Error(`HEAD is not a two-parent merge commit (${parents.length - 1} parents)`);
  return git(['diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD']).split('\0').filter((p) => p !== '');
}

export function decide(eventName, headRef, list = changedPaths) {
  if (eventName !== 'pull_request') {
    const reason = `event ${eventName || '<none>'} always runs the full matrix`;
    return { skipWeb: false, invariantOnly: false, webReason: reason, invariantReason: reason };
  }
  if (typeof headRef !== 'string' || headRef === '' || PROTECTED_HEADS.has(headRef) || headRef.startsWith('release/')) {
    const reason = 'a pull request from a protected branch (or with no head branch) always runs the full matrix';
    return { skipWeb: false, invariantOnly: false, webReason: reason, invariantReason: reason };
  }
  let paths;
  try {
    paths = list();
  } catch (error) {
    const reason = `could not list the changed files (${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'})`;
    return { skipWeb: false, invariantOnly: false, webReason: reason, invariantReason: reason };
  }
  if (!Array.isArray(paths) || paths.length === 0) {
    const reason = 'no changed files found';
    return { skipWeb: false, invariantOnly: false, webReason: reason, invariantReason: reason };
  }
  const webTouching = paths.filter(affectsWeb).length;
  const skipWeb = webTouching === 0;
  const webReason = skipWeb
    ? `none of ${paths.length} changed file(s) affect the marketing site`
    : `${webTouching} of ${paths.length} changed file(s) affect the marketing site`;

  const nonInvariant = paths.filter((p) => !isInvariantTestPath(p)).length;
  const invariantOnly = nonInvariant === 0;
  const invariantReason = invariantOnly
    ? `all ${paths.length} changed file(s) are under test/invariant/`
    : `${nonInvariant} of ${paths.length} changed file(s) are outside test/invariant/`;

  return { skipWeb, invariantOnly, webReason, invariantReason };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let result;
  try {
    result = decide(process.env.GITHUB_EVENT_NAME ?? '', process.env.HEAD_REF ?? '');
  } catch {
    result = { skipWeb: false, invariantOnly: false, webReason: 'unexpected error', invariantReason: 'unexpected error' };
  }
  // Counts only, never a path: a file name is PR-controlled text and must not reach the log as a workflow command (#1786).
  console.log(`skip_web=${result.skipWeb}: ${result.webReason}`);
  console.log(`invariant_only=${result.invariantOnly}: ${result.invariantReason}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `skip_web=${result.skipWeb}\ninvariant_only=${result.invariantOnly}\n`);
  }
}
