// Re-check open pull requests after the base branch moves (issue #251). GitHub does not re-run pull_request checks
// when the base branch changes, so a PR whose new migration was newer than main when its checks ran can fall behind
// while it waits. After every push to the base, this lists the open PRs into it, finds those that add a migration
// that is no longer newer than the base's newest, and re-runs their "Docs check" workflow run. Its Migration order
// step compares against the live base branch, so the required check fails until the author renames the file.
// A re-run replays the workflow file of the original run, so a run from before the Migration order step existed
// would pass again; for those, and when a re-run is refused or a run does not finish in time, the script creates a
// failing "Docs check" check run on the PR head instead, so the required check still blocks the merge.
//
// Trusted code only: the workflow runs this from the base branch on push. PR heads are fetched as git objects and
// read with ls-tree/diff; they are never checked out or executed. Needs GH_TOKEN with actions: write (re-run),
// checks: write (the fallback check run) and pull-requests: read (list), and the full history of the base
// (fetch-depth: 0) for merge bases.
//
// Usage: node tools/ci/migration-recheck.mjs [--dry-run] <base-branch> [base-ref]
//   <base-branch> selects the open PRs (for example main); [base-ref] is the tree to compare with (default HEAD,
//   the pushed commit). --dry-run reports without sending anything. Exits 1 when a PR that fell behind could get
//   neither a re-run nor the fallback check run, so a broken re-check shows up on the push.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { addedMigrations, findStale, git, migrationPaths } from './migration-order.mjs';

const WORKFLOW = 'docs-check.yml';
const ORDER_STEP = 'Migration order';
const REQUIRED_CHECK = 'Docs check'; // the job name, a required check on main
const FALLBACK_TITLE = 'Migration order (base moved)';
const POLL_MS = 20_000;
// Docs check runs still going get up to six minutes in total (the job itself times out at five).
const WAIT_TOTAL_MS = 6 * 60_000;

// Pure: the PRs whose added migrations are not newer than the base's newest.
// `prs` is [{ number, sha, added: [paths] }]; returns [{ number, sha, newest, stale: [paths] }].
export function stalePrs(basePaths, prs) {
  return prs
    .map(({ number, sha, added }) => ({ number, sha, ...findStale(basePaths, added) }))
    .filter((pr) => pr.stale.length > 0);
}

// Pure: what to do with a stale PR's latest Docs check run for its head commit (undefined when there is none).
export function rerunDecision(run) {
  if (!run) return { action: 'skip', reason: 'no Docs check run for the head commit yet; its first run reads the live base' };
  if (run.status !== 'completed') return { action: 'wait', reason: `Docs check run ${run.id} is ${run.status}` };
  if (run.conclusion === 'failure') return { action: 'skip', reason: `Docs check run ${run.id} already fails, so the merge is blocked` };
  if (run.conclusion === 'action_required') return { action: 'skip', reason: `Docs check run ${run.id} waits for a maintainer to approve it` };
  return { action: 'rerun', reason: `Docs check run ${run.id} ended ${run.conclusion}` };
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8' }).trim();
}

function openPrs(repo, baseBranch, runGh = gh) {
  const out = runGh(['api', '--paginate', `repos/${repo}/pulls?state=open&base=${encodeURIComponent(baseBranch)}&per_page=100`, '--jq', '.[] | "\\(.number) \\(.head.sha)"']);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [number, sha] = line.split(' ');
      if (!/^\d+$/.test(number) || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`unexpected PR line: ${line}`);
      return { number: Number(number), sha };
    });
}

function latestRun(repo, sha, runGh = gh) {
  const out = runGh(['api', `repos/${repo}/actions/workflows/${WORKFLOW}/runs?event=pull_request&head_sha=${sha}&per_page=1`, '--jq', '.workflow_runs[0] // empty | {id, status, conclusion}']);
  return out ? JSON.parse(out) : undefined;
}

// Whether the run's job has the Migration order step: 'yes', 'no', or 'unknown' when the job recorded no steps
// (for example a run cancelled before it started), in which case a re-run is worth trying.
function orderStep(repo, runId, runGh = gh) {
  return runGh(['api', `repos/${repo}/actions/runs/${runId}/jobs`, '--jq', `[.jobs[].steps[]?.name] | if length == 0 then "unknown" elif any(. == "${ORDER_STEP}") then "yes" else "no" end`]);
}

// Pure: the summary of the fallback check run for a stale PR whose Docs check cannot be re-run usefully.
export function staleSummary(pr) {
  const files = pr.stale.map((path) => `- ${path}`).join('\n');
  return `These migrations are not newer than ${pr.newest}, the newest on the base branch:\n\n${files}\n\nRename each to a version above that (git mv) and push; the new push runs the Docs check again.`;
}

// Whether the newest "Docs check" check run on the commit is already this script's failing fallback, so later pushes
// to main do not stack more copies of it.
function hasFallback(repo, sha, runGh = gh) {
  const query = `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(REQUIRED_CHECK)}&filter=latest`;
  const jq = `[.check_runs[] | select(.app.slug == "github-actions")] | sort_by(.started_at) | last | (.conclusion == "failure" and .output.title == "${FALLBACK_TITLE}")`;
  return runGh(['api', query, '--jq', jq]) === 'true';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function errorText(error) {
  if (!error || typeof error !== 'object') return String(error ?? '');
  const parts = [];
  if ('stderr' in error && error.stderr) parts.push(String(error.stderr));
  if ('message' in error && error.message) parts.push(String(error.message));
  return parts.join('\n');
}

function isMissingRemoteRef(error) {
  return /couldn't find remote ref/i.test(errorText(error));
}

function firstErrorLine(error) {
  const stderr = error && typeof error === 'object' && 'stderr' in error && error.stderr ? String(error.stderr).trim() : '';
  if (stderr) return stderr.split('\n')[0];
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.split('\n')[0] || 'unknown error';
}

/**
 * Fetches pull/<n>/head refs for open PRs. Tries a single batch fetch first and falls back to
 * per-PR fetches when the batch fails (for example when one just-opened PR has no remote ref yet).
 * Missing remote refs are recorded in `unavailable` (non-fatal); any other git fetch failure is
 * recorded in `fetchErrors` so the caller still checks remaining PRs but fails the job loudly.
 *
 * @param {Array<{ number: number }>} prs
 * @param {(args: string[]) => string[]} [runGit]
 * @returns {{ unavailable: Set<number>, fetchErrors: Map<number, string> }}
 */
export function fetchPrHeads(prs, runGit = git) {
  const unavailable = new Set();
  const fetchErrors = new Map();
  if (prs.length === 0) return { unavailable, fetchErrors };
  const refspec = (number) => `+refs/pull/${number}/head:refs/remotes/pull/${number}/head`;
  try {
    runGit(['fetch', '--no-tags', '--quiet', 'origin', ...prs.map(({ number }) => refspec(number))]);
    return { unavailable, fetchErrors };
  } catch (error) {
    if (prs.length === 1) {
      if (isMissingRemoteRef(error)) unavailable.add(prs[0].number);
      else fetchErrors.set(prs[0].number, firstErrorLine(error));
      return { unavailable, fetchErrors };
    }
  }
  for (const { number } of prs) {
    try {
      runGit(['fetch', '--no-tags', '--quiet', 'origin', refspec(number)]);
    } catch (error) {
      if (isMissingRemoteRef(error)) unavailable.add(number);
      else fetchErrors.set(number, firstErrorLine(error));
    }
  }
  return { unavailable, fetchErrors };
}

/**
 * @param {{
 *   baseBranch: string,
 *   baseRef?: string,
 *   repo: string,
 *   dryRun?: boolean,
 *   runUrl?: string,
 *   runGit?: (args: string[]) => string[],
 *   runGh?: (args: string[]) => string,
 *   listBaseMigrations?: (ref: string) => string[],
 *   listAddedMigrations?: (since: string, head: string) => string[],
 *   sleepFn?: (ms: number) => Promise<void>,
 *   now?: () => number,
 * }} options
 */
export async function runRecheck({
  baseBranch,
  baseRef = 'HEAD',
  repo,
  dryRun = false,
  runUrl,
  runGit = git,
  runGh = gh,
  listBaseMigrations = migrationPaths,
  listAddedMigrations = addedMigrations,
  sleepFn = sleep,
  now = Date.now,
}) {
  const prs = openPrs(repo, baseBranch, runGh);
  const { unavailable, fetchErrors } = fetchPrHeads(prs, runGit);
  const withAdded = [];
  const skipped = [];
  for (const { number, sha } of prs) {
    if (unavailable.has(number)) {
      skipped.push(`- PR #${number}: head ref unavailable; skipped.`);
      continue;
    }
    if (fetchErrors.has(number)) {
      skipped.push(`- PR #${number}: fetch FAILED: ${fetchErrors.get(number)}; skipped.`);
      continue;
    }
    const ref = `refs/remotes/pull/${number}/head`;
    let headSha;
    try {
      headSha = runGit(['rev-parse', '--verify', ref])[0];
    } catch {
      skipped.push(`- PR #${number}: head ref unavailable; skipped.`);
      continue;
    }
    if (!headSha) {
      skipped.push(`- PR #${number}: head ref unavailable; skipped.`);
      continue;
    }
    // The head moved after the PR list was read: that push gets its own Docs check run against the live base.
    if (headSha !== sha) continue;
    let since;
    try {
      since = runGit(['merge-base', baseRef, ref])[0];
    } catch {
      skipped.push(`- PR #${number}: no merge base with ${baseBranch}; skipped.`);
      continue;
    }
    if (!since) {
      skipped.push(`- PR #${number}: no merge base with ${baseBranch}; skipped.`);
      continue;
    }
    withAdded.push({ number, sha, added: listAddedMigrations(since, ref) });
  }

  const stale = stalePrs(listBaseMigrations(baseRef), withAdded);
  const lines = [`${prs.length} open PR(s) into ${baseBranch}; ${stale.length} add a migration that is not newer than ${baseBranch}.`, ...skipped];
  let failed = fetchErrors.size > 0;
  const deadline = now() + WAIT_TOTAL_MS;
  // One POST; returns whether it went through (always true in a dry run) and a note for the summary.
  const post = (args, what) => {
    if (dryRun) return [true, `; dry run, no ${what} sent`];
    try {
      runGh(['api', '-X', 'POST', ...args]);
      return [true, `; ${what} sent`];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return [false, `; ${what} FAILED: ${message.split('\n')[0]}`];
    }
  };
  for (const pr of stale) {
    let run = latestRun(repo, pr.sha, runGh);
    let decision = rerunDecision(run);
    while (decision.action === 'wait' && now() < deadline) {
      await sleepFn(POLL_MS);
      run = latestRun(repo, pr.sha, runGh);
      decision = rerunDecision(run);
    }
    let note = decision.reason;
    let needFallback = false;
    if (decision.action === 'wait') {
      note += ' and did not finish in time';
      needFallback = true;
    } else if (decision.action === 'rerun' && orderStep(repo, run.id, runGh) === 'no') {
      note += `, but it predates the ${ORDER_STEP} step, so a re-run would pass again`;
      needFallback = true;
    } else if (decision.action === 'rerun') {
      const [ok, text] = post([`repos/${repo}/actions/runs/${run.id}/rerun`], 're-run request');
      note += text;
      needFallback = !ok;
    }
    // Fallback when the Docs check run cannot be made to fail: a failing check run under the same required name on
    // the PR head. GITHUB_TOKEN creates it as the GitHub Actions app, the app the required check is bound to.
    if (needFallback && hasFallback(repo, pr.sha, runGh)) {
      note += `; the failing "${REQUIRED_CHECK}" check run from an earlier re-check is still there`;
    } else if (needFallback) {
      const fields = [`name=${REQUIRED_CHECK}`, `head_sha=${pr.sha}`, 'status=completed', 'conclusion=failure', `output[title]=${FALLBACK_TITLE}`, `output[summary]=${staleSummary(pr)}`, ...(runUrl ? [`details_url=${runUrl}`] : [])];
      const [ok, text] = post([`repos/${repo}/check-runs`, ...fields.flatMap((field) => ['-f', field])], `failing "${REQUIRED_CHECK}" check run`);
      note += text;
      if (!ok) failed = true;
    }
    lines.push(`- PR #${pr.number}: ${pr.stale.join(', ')} not newer than ${pr.newest}. ${note}.`);
  }

  return { lines, failed, skipped, stale };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args[0] === '--dry-run';
  const [baseBranch, baseRef = 'HEAD'] = dryRun ? args.slice(1) : args;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!baseBranch || !repo) throw new Error('usage: GITHUB_REPOSITORY=owner/repo node tools/ci/migration-recheck.mjs [--dry-run] <base-branch> [base-ref]');

  const runUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined;
  const { lines, failed } = await runRecheck({ baseBranch, baseRef, repo, dryRun, runUrl });

  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Migration re-check\n\n${lines.join('\n')}\n`);
  if (failed) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
