// SPDX-License-Identifier: AGPL-3.0-only
// Prebuilt Vercel deploys split in two stages (#9120). Stage 1 builds `.vercel/output` on a build runner with no Vercel
// token and no server secret: only validated public build variables (NEXT_PUBLIC_* for the landing page, VITE_* for the
// app) and a synthetic `.vercel/project.json`. Stage 2 runs inside a protected GitHub Environment that holds the token,
// unpacks the archive with the strict reader below (no path or symlink escapes, no dotenv files, no special entries) and
// checks it was built for this app, commit, branch and target before `vercel deploy --prebuilt`.
//
// Nothing here names a hosting account: the Vercel team and project ids and the domains come from the repository variable
// VERCEL_PREBUILT_PROJECTS_JSON, so a fork or a self-hoster without it gets a refusal, never a deploy.
//
// Usage (each prints one JSON line; exit 2 on a refusal):
//   node tools/deploy/vercel-prebuilt.mjs plan --ref <branch> --sha <sha> [--before <sha>] [--apps all|web,app]
//        [--build-only true|false] [--force true|false] [--github-output <file>]
//   node tools/deploy/vercel-prebuilt.mjs prepare-build --app <app> --ref <branch> --sha <sha> --deploy-target <t>
//        --deployable true|false [--github-env <file>]
//   node tools/deploy/vercel-prebuilt.mjs pack --app <app> --archive <file.tar.gz>
//   node tools/deploy/vercel-prebuilt.mjs validate-deploy --app <app> --ref <branch> --sha <sha> --archive <file>
//        [--github-output <file>]
//   node tools/deploy/vercel-prebuilt.mjs check-order --app <app> --ref <branch> --sha <sha> --target <t>
//        [--host <host>] [--event <event>] [--github-output <file>] [--step-summary <file>]
//   node tools/deploy/vercel-prebuilt.mjs start-deploy --app <app> --ref <branch> --sha <sha> --target <t>
//        [--host <host>] [--github-output <file>]
//   node tools/deploy/vercel-prebuilt.mjs finish-deploy --deployment-id <id> --app <app> --ref <branch> --sha <sha>
//        --target <t> --state success|failure [--host <host>]
//   node tools/deploy/vercel-prebuilt.mjs record-deploy --app <app> --ref <branch> --sha <sha> --target <t>
//        [--url <url>] [--host <host>]
//   node tools/deploy/vercel-prebuilt.mjs check-freshness --app <app> --branch <branch> --host <host>
//        [--max-lag-seconds <n>] [--step-summary <file>]
// Environment: VERCEL_PREBUILT_PROJECTS_JSON (all except pack/check-freshness), VERCEL_PREBUILT_BETA_ENABLED /
// VERCEL_PREBUILT_PROD_ENABLED (plan), VERCEL_PUBLIC_ENV_JSON (prepare-build), VERCEL_TOKEN (check-order),
// GITHUB_TOKEN / GITHUB_REPOSITORY (plan, check-order, record-deploy, check-freshness). The repository root is cwd.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGzip, gunzipSync } from 'node:zlib';

export const ZERO_SHA = '0'.repeat(40);
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TEAM_RE = /^team_[A-Za-z0-9]{8,64}$/;
const PROJECT_RE = /^prj_[A-Za-z0-9]{8,64}$/;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const VALUE_MAX = 2048;

// The two Vercel projects. `targets` maps a branch to the deploy target it may reach: the landing page goes to
// Production from main, the app only from `release`, which release-branch.yml moves to a v* tag (#2261). `watch` lists
// the paths whose change rebuilds the app on a push; it fails open to every app when the diff cannot be read.
const COMMON_WATCH = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', 'tsconfig*.json'];
export const APPS = Object.freeze({
  web: Object.freeze({
    name: 'web',
    filter: '@ludy/web',
    rootDirectory: 'apps/web',
    framework: 'nextjs',
    standalone: true,
    envKey: /^NEXT_PUBLIC_[A-Z0-9_]{1,64}$/,
    targets: Object.freeze({ dev: 'preview', main: 'production' }),
    requiredProduction: [],
    watch: ['apps/web/**', ...COMMON_WATCH],
  }),
  app: Object.freeze({
    name: 'app',
    filter: '@ludy/app',
    rootDirectory: 'apps/app',
    framework: 'vite',
    standalone: false,
    envKey: /^VITE_(?!BUILD$)[A-Z0-9_]{1,64}$/,
    targets: Object.freeze({ dev: 'preview', release: 'production' }),
    requiredProduction: ['VITE_API_URL'],
    watch: ['apps/app/**', 'packages/**', 'modules/**', ...COMMON_WATCH],
  }),
});

// Prefixes of credentials that never belong in a public build variable (a defensive check on the variable's values).
const SECRET_PREFIXES = [
  'sb_secret_',
  'sbp_',
  'sk_live_',
  'sk_test_',
  'rk_live_',
  'rk_test_',
  'whsec_',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'vcp_',
  'xoxb-',
  'xoxp-',
  'AKIA',
  '-----BEGIN ',
];

// Dotenv templates a traced Next.js function may carry; any other `.env*` entry refuses the artifact.
const DOTENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);

// A JWT whose role is not `anon` (a Supabase service_role key, say) never belongs in a public build variable.
function privilegedJwt(value) {
  const parts = value.split('.');
  if (parts.length !== 3 || !value.startsWith('eyJ')) return false;
  try {
    const claims = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'));
    return !(claims && typeof claims === 'object' && claims.role === 'anon');
  } catch {
    return true;
  }
}

export class Refusal extends Error {}
/** @returns {never} */
function refuse(message) {
  throw new Refusal(message);
}

export function parseBool(value) {
  if (typeof value === 'boolean') return value;
  const v = String(value ?? '')
    .trim()
    .toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off', ''].includes(v)) return false;
  return refuse(`not a boolean: ${JSON.stringify(value)}`);
}

/** @typedef {(typeof APPS)[keyof typeof APPS]} AppSpec */

/**
 * @param {unknown} raw
 * @returns {AppSpec[]}
 */
export function parseApps(raw) {
  const text = String(raw ?? '').trim();
  if (text === '' || text.toLowerCase() === 'all') return Object.values(APPS);
  const names = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  const unknown = names.filter((n) => !Object.hasOwn(APPS, n));
  if (unknown.length) refuse(`unknown app(s): ${unknown.join(', ')} (expected ${Object.keys(APPS).join(', ')})`);
  return names.map((n) => APPS[/** @type {keyof typeof APPS} */ (n)]);
}

function plainObject(value, context) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) refuse(`${context} must be a JSON object`);
  return value;
}

function onlyKeys(obj, allowed, context) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) refuse(`${context} has unknown key(s): ${extra.join(', ')}`);
}

// VERCEL_PREBUILT_PROJECTS_JSON: {"orgId":"team_…","web":{"projectId":"prj_…","productionDomain":"…","previewAlias":"…"},
// "app":{…}}. The domains are optional: the production one is smoke-checked after a deploy, the preview alias is pointed
// at each preview deploy.
export function parseProjects(raw) {
  if (!String(raw ?? '').trim()) refuse('VERCEL_PREBUILT_PROJECTS_JSON is not set');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return refuse('VERCEL_PREBUILT_PROJECTS_JSON is not valid JSON');
  }
  plainObject(parsed, 'VERCEL_PREBUILT_PROJECTS_JSON');
  onlyKeys(parsed, ['orgId', ...Object.keys(APPS)], 'VERCEL_PREBUILT_PROJECTS_JSON');
  if (typeof parsed.orgId !== 'string' || !TEAM_RE.test(parsed.orgId)) refuse('VERCEL_PREBUILT_PROJECTS_JSON.orgId is not a Vercel team id');
  /** @type {{ orgId: string, apps: Record<string, { projectId: string, productionDomain: string, previewAlias: string }> }} */
  const projects = { orgId: parsed.orgId, apps: {} };
  for (const name of Object.keys(APPS)) {
    if (!Object.hasOwn(parsed, name)) continue;
    const ctx = `VERCEL_PREBUILT_PROJECTS_JSON.${name}`;
    const entry = plainObject(parsed[name], ctx);
    onlyKeys(entry, ['projectId', 'productionDomain', 'previewAlias'], ctx);
    if (typeof entry.projectId !== 'string' || !PROJECT_RE.test(entry.projectId)) refuse(`${ctx}.projectId is not a Vercel project id`);
    for (const key of ['productionDomain', 'previewAlias']) {
      if (entry[key] !== undefined && (typeof entry[key] !== 'string' || !HOST_RE.test(entry[key]))) refuse(`${ctx}.${key} is not a host name`);
    }
    projects.apps[name] = {
      projectId: entry.projectId,
      productionDomain: entry.productionDomain ?? '',
      previewAlias: entry.previewAlias ?? '',
    };
  }
  const productionDomains = new Set(Object.values(projects.apps).map((a) => a.productionDomain).filter(Boolean));
  for (const [name, app] of Object.entries(projects.apps)) {
    if (app.previewAlias && productionDomains.has(app.previewAlias)) refuse(`VERCEL_PREBUILT_PROJECTS_JSON.${name}.previewAlias is a production domain`);
  }
  return projects;
}

function projectOf(projects, spec) {
  const project = projects.apps[spec.name];
  if (!project) refuse(`VERCEL_PREBUILT_PROJECTS_JSON has no entry for ${spec.name}`);
  return project;
}

export function targetFor(spec, ref) {
  const branch = ref.startsWith('refs/heads/') ? ref.slice(11) : null;
  return branch && Object.hasOwn(spec.targets, branch) ? spec.targets[branch] : null;
}

export function environmentFor(target) {
  return target === 'production' ? 'vercel-production' : 'vercel-beta';
}

export function deploymentTask(app, target) {
  return `deploy:vercel-prebuilt:${app}:${target}`;
}

export function branchFromRef(ref) {
  return ref.startsWith('refs/heads/') ? ref.slice(11) : null;
}

function specMatches(spec, file) {
  if (spec.endsWith('/**')) return file === spec.slice(0, -3) || file.startsWith(spec.slice(0, -2));
  if (spec.includes('*')) {
    const re = new RegExp(`^${spec.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
    return re.test(file);
  }
  return file === spec;
}

/**
 * @param {string[]} files
 * @param {AppSpec[]} candidates
 * @returns {AppSpec[]}
 */
export function appsTouchedBy(files, candidates) {
  return candidates.filter((spec) => files.some((f) => spec.watch.some((w) => specMatches(w, f))));
}

function ensureCommitPresent(sha) {
  if (!SHA_RE.test(sha)) return false;
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    try {
      execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', sha], { stdio: 'ignore' });
      execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
}

function changedFiles(before, sha) {
  try {
    let base = '';
    if (before && before !== ZERO_SHA && SHA_RE.test(before)) base = before;
    else if (SHA_RE.test(sha)) base = `${sha}^`;
    if (!base) return null;
    if (base === sha) return [];
    if (SHA_RE.test(base) && !ensureCommitPresent(base)) return null;
    execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], { stdio: 'ignore' });
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, sha], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return out.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

// Which apps to build and which of them to deploy. A deploy needs the branch to map to a target for that app and the
// opt-in switch of that target on; anything else is built only (a dry run), never deployed.
// When `lastDeployedShas` is provided (keyed by app name: 40-char SHA, null when no prior deploy is recorded, or
// undefined when lookup failed), each app is diffed against its own last successfully deployed commit so a failed or
// skipped deploy is never forgotten on a subsequent unrelated push (#11932).
/**
 * @param {{
 *   event: string,
 *   ref: string,
 *   sha: string,
 *   before?: string,
 *   apps?: string,
 *   buildOnly?: string | boolean,
 *   force?: string | boolean,
 *   betaEnabled?: string | boolean,
 *   prodEnabled?: string | boolean,
 *   projects: ReturnType<typeof parseProjects>,
 *   files?: string[] | null | undefined,
 *   lastDeployedShas?: Record<string, string | null | undefined> | undefined,
 *   changedFilesFor?: (before: string, sha: string) => string[] | null,
 * }} params
 */
export function plan({
  event,
  ref,
  sha,
  before = '',
  apps = 'all',
  buildOnly = 'false',
  force = 'false',
  betaEnabled = 'false',
  prodEnabled = 'false',
  projects,
  files = undefined,
  lastDeployedShas = undefined,
  changedFilesFor = changedFiles,
}) {
  if (!SHA_RE.test(sha)) refuse(`not a commit sha: ${JSON.stringify(sha)}`);
  const dryRun = parseBool(buildOnly);
  let selected = parseApps(apps);
  // A move of `release` is a new backend release: the app is rebuilt whatever changed, so its bundle's build id
  // (VITE_BUILD) matches the API's /version.
  const filterByDiff = !(event === 'workflow_dispatch' && parseBool(force)) && ref !== 'refs/heads/release';
  if (filterByDiff) {
    if (files !== undefined) {
      if (files === null) console.error('::warning::could not read the pushed diff; building every selected app');
      else selected = appsTouchedBy(files, selected);
    } else {
      /** @type {Map<string, string[] | null>} */
      const diffCache = new Map();
      const diffFrom = (base) => {
        const key = base || '__parent__';
        if (!diffCache.has(key)) diffCache.set(key, changedFilesFor(base, sha));
        return diffCache.get(key) ?? null;
      };
      selected = selected.filter((spec) => {
        if (!targetFor(spec, ref) && event !== 'workflow_dispatch') return false;
        const hasEntry = lastDeployedShas !== undefined && Object.hasOwn(lastDeployedShas, spec.name);
        const lastSha = hasEntry ? lastDeployedShas[spec.name] : null;
        if (hasEntry && lastSha === undefined) {
          console.error(`::warning::could not look up last successful deploy for ${spec.name}; building it`);
          return true;
        }
        if (typeof lastSha === 'string' && SHA_RE.test(lastSha)) {
          if (lastSha === sha) return false;
          const changed = diffFrom(lastSha);
          if (changed === null) {
            console.error(`::warning::could not diff ${spec.name} against last deployed commit ${lastSha}; building it`);
            return true;
          }
          return appsTouchedBy(changed, [spec]).length > 0;
        }
        // When GitHub deployment history was queried and has no successful record yet (null), build the app so the
        // first successful deploy establishes a baseline instead of risking a silent skip after a bootstrap failure.
        if (hasEntry && lastSha === null) {
          console.error(`::notice::no recorded successful deploy for ${spec.name} yet; building it to establish a baseline`);
          return true;
        }
        const changed = diffFrom(before);
        if (changed === null) {
          console.error(`::warning::could not read the pushed diff for ${spec.name}; building it`);
          return true;
        }
        return appsTouchedBy(changed, [spec]).length > 0;
      });
    }
  }
  const enabled = { preview: parseBool(betaEnabled), production: parseBool(prodEnabled) };
  const entries = [];
  for (const spec of selected) {
    const target = targetFor(spec, ref);
    // A push never builds an app its branch does not deploy (the app on main): only a dispatch dry-runs it.
    if (!target && event !== 'workflow_dispatch') continue;
    const deployable = !dryRun && target !== null && enabled[target];
    if (!deployable && event !== 'workflow_dispatch') continue;
    projectOf(projects, spec);
    const deployTarget = target ?? 'preview';
    entries.push({ app: spec.name, filter: spec.filter, deploy_target: deployTarget, deployable, environment: environmentFor(deployTarget) });
  }
  const deploys = entries.filter((e) => e.deployable);
  return {
    build_matrix: JSON.stringify({ include: entries }),
    deploy_matrix: JSON.stringify({ include: deploys }),
    has_builds: entries.length ? 'true' : 'false',
    has_deploys: deploys.length ? 'true' : 'false',
  };
}

// Pure ancestor-guard decision (#11932): never overwrite a newer live commit with an older ancestor commit,
// except when `allowRollback` is true (an intentional rollback where `release` HEAD itself moved to `sha`).
// `relation` is GitHub Compare API's status for `sha...liveSha` (where base=sha, head=liveSha):
// - 'ahead':     liveSha is strictly ahead of sha => sha is a strict ancestor of liveSha => skip (unless allowRollback)
// - 'identical': liveSha === sha                  => verify-only on push (re-runs smoke + record), deploy on dispatch
// - 'behind':    liveSha is behind sha            => sha is newer than liveSha => deploy
// - 'diverged':  branches diverged                => deploy
// - 'unknown':   liveSha not found in repo (404)  => deploy
/**
 * @param {{
 *   sha: string,
 *   liveSha: string | null | undefined,
 *   relation: string,
 *   allowSameSha?: boolean,
 *   allowRollback?: boolean,
 *   releaseHeadSha?: string | null | undefined,
 * }} params
 */
export function decideDeployOrder({ sha, liveSha, relation, allowSameSha = false, allowRollback = false, releaseHeadSha = null }) {
  if (!SHA_RE.test(sha)) refuse(`not a commit sha: ${JSON.stringify(sha)}`);
  if (releaseHeadSha && SHA_RE.test(releaseHeadSha) && releaseHeadSha !== sha) {
    return { deploy: false, action: 'skip', reason: 'not-release-head' };
  }
  if (!liveSha) return { deploy: true, action: 'deploy', reason: 'no-live-deployment' };
  if (!SHA_RE.test(liveSha)) refuse(`live commit is not a sha: ${JSON.stringify(liveSha)}`);
  if (liveSha === sha || relation === 'identical') {
    return allowSameSha
      ? { deploy: true, action: 'deploy', reason: 'same-sha-allowed' }
      : { deploy: false, action: 'verify-only', reason: 'already-live' };
  }
  if (relation === 'ahead') {
    return allowRollback
      ? { deploy: true, action: 'deploy', reason: 'release-branch-rollback' }
      : { deploy: false, action: 'skip', reason: 'ancestor-of-live' };
  }
  if (relation === 'behind') return { deploy: true, action: 'deploy', reason: 'newer-than-live' };
  if (relation === 'diverged') return { deploy: true, action: 'deploy', reason: 'diverged-from-live' };
  if (relation === 'unknown') return { deploy: true, action: 'deploy', reason: 'live-commit-unknown' };
  return refuse(`unexpected commit comparison relation: ${JSON.stringify(relation)}`);
}

export function watchPathspecs(spec) {
  return spec.watch.map((pattern) => {
    if (pattern.endsWith('/**')) return pattern.slice(0, -3);
    if (pattern.includes('*')) return `:(glob)${pattern}`;
    return pattern;
  });
}

/**
 * Computes exact undeployed files and the oldest first-parent commit touching `spec` in `deployedSha..branchHeadSha`
 * using local git (no GitHub Compare 250-commit or 300-file truncation limits).
 * @param {{
 *   spec: AppSpec,
 *   deployedSha: string,
 *   branchHeadSha: string,
 *   nowEpochSeconds?: number,
 *   exec?: (cmd: string, args: string[], opts?: object) => string,
 * }} params
 */
export function gitFreshnessDiff({
  spec,
  deployedSha,
  branchHeadSha,
  nowEpochSeconds = Math.floor(Date.now() / 1000),
  exec = /** @type {(cmd: string, args: string[], opts?: object) => string} */ (/** @type {unknown} */ (execFileSync)),
}) {
  const diffOut = exec('git', ['diff', '--name-only', '--no-renames', '-z', deployedSha, branchHeadSha], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const undeployedFiles = diffOut.split('\0').filter(Boolean);
  if (appsTouchedBy(undeployedFiles, [spec]).length === 0) {
    return { undeployedFiles, oldestUndeployedTouchAgeSeconds: null };
  }
  const logOut = exec(
    'git',
    ['log', '--first-parent', '--reverse', '--format=%H\t%ct', `${deployedSha}..${branchHeadSha}`, '--', ...watchPathspecs(spec)],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const firstLine = logOut.split('\n').find((line) => line.trim() !== '');
  if (!firstLine) {
    return { undeployedFiles, oldestUndeployedTouchAgeSeconds: 0 };
  }
  const [, rawEpoch = ''] = firstLine.split('\t');
  const commitEpoch = Number.parseInt(rawEpoch, 10);
  const age = Number.isFinite(commitEpoch) ? Math.max(0, nowEpochSeconds - commitEpoch) : 0;
  return { undeployedFiles, oldestUndeployedTouchAgeSeconds: age };
}

const IN_FLIGHT_STATES = new Set(['in_progress', 'queued', 'pending', 'unknown']);
export const DEFAULT_IN_FLIGHT_TIMEOUT_SECONDS = 1200; // 15m deploy job timeout + 5m margin

/**
 * Pure helper: returns true when the newest deployment attempt should be treated as failed by freshness monitoring.
 * In-flight attempts (`in_progress`, `queued`, `pending`, or newly created with no status yet) are allowed while
 * younger than `inFlightTimeoutSeconds`, and treated as failed once expired.
 * @param {{ state: string | null | undefined, ageSeconds?: number | null, inFlightTimeoutSeconds?: number }} params
 */
export function isAttemptFailed({ state, ageSeconds = null, inFlightTimeoutSeconds = DEFAULT_IN_FLIGHT_TIMEOUT_SECONDS }) {
  if (!state || state === 'success') return false;
  if (IN_FLIGHT_STATES.has(state)) {
    return ageSeconds !== null && ageSeconds > inFlightTimeoutSeconds;
  }
  return true;
}

/**
 * Pure freshness evaluation for a web/app target (#11932): fails when the live host is unreachable, the newest deploy
 * attempt for this app failed or timed out in flight, the latest completed non-cancelled push deploy failed (without
 * this app already at branch HEAD or having no undeployed changes), or an undeployed change touching the app has waited
 * longer than `maxLagSeconds` (default 2 hours).
 * @param {{
 *   app: string,
 *   branch: string,
 *   host: string,
 *   httpOk: boolean,
 *   httpStatus?: number,
 *   lastAttemptFailed?: boolean,
 *   latestAttemptState?: string | null,
 *   latestAttemptAgeSeconds?: number | null,
 *   inFlightTimeoutSeconds?: number,
 *   latestPushRun?: { id: number, conclusion: string | null, htmlUrl?: string, startedAt?: string, updatedAt?: string } | null,
 *   lastDeployedAt?: string | null,
 *   deployedSha?: string | null,
 *   branchHeadSha?: string,
 *   undeployedFiles?: string[] | null,
 *   oldestUndeployedTouchAgeSeconds?: number | null,
 *   tooFarBehind?: boolean,
 *   maxLagSeconds?: number,
 * }} params
 */
export function evaluateFreshness({
  app,
  branch,
  host,
  httpOk,
  httpStatus = 0,
  lastAttemptFailed = false,
  latestAttemptState = null,
  latestAttemptAgeSeconds = null,
  inFlightTimeoutSeconds = DEFAULT_IN_FLIGHT_TIMEOUT_SECONDS,
  latestPushRun = null,
  lastDeployedAt = null,
  deployedSha = null,
  branchHeadSha = '',
  undeployedFiles = null,
  oldestUndeployedTouchAgeSeconds = null,
  tooFarBehind = false,
  maxLagSeconds = 7200,
}) {
  const spec = parseApps(app)[0];
  if (!httpOk) {
    return {
      ok: false,
      reason: 'host-unreachable',
      message: `${host} returned HTTP ${httpStatus || 'error'} (expected 2xx)`,
    };
  }
  const attemptFailed =
    latestAttemptState !== null
      ? isAttemptFailed({ state: latestAttemptState, ageSeconds: latestAttemptAgeSeconds, inFlightTimeoutSeconds })
      : lastAttemptFailed;
  if (attemptFailed) {
    return {
      ok: false,
      reason: 'latest-deploy-failed',
      message: `${host} (${spec.name} on ${branch}) latest deployment attempt did not succeed (state: ${latestAttemptState ?? 'failed'})`,
    };
  }
  if (deployedSha && branchHeadSha && deployedSha === branchHeadSha) {
    return {
      ok: true,
      reason: 'up-to-date',
      message: `${host} (${spec.name}) last recorded deploy matches ${branch} HEAD ${branchHeadSha.slice(0, 8)}`,
    };
  }
  if (deployedSha && !tooFarBehind && Array.isArray(undeployedFiles) && appsTouchedBy(undeployedFiles, [spec]).length === 0) {
    return {
      ok: true,
      reason: 'no-app-changes',
      message: `${host} (${spec.name}) at ${deployedSha.slice(0, 8)} has no undeployed changes on ${branch}`,
    };
  }
  if (latestPushRun && latestPushRun.conclusion && !['success', 'cancelled', 'skipped'].includes(latestPushRun.conclusion)) {
    const pushTime = Date.parse(latestPushRun.startedAt || latestPushRun.updatedAt || '');
    const recoveryTime = lastDeployedAt ? Date.parse(lastDeployedAt) : Number.NaN;
    const recoveredByDeploy = Number.isFinite(pushTime) && Number.isFinite(recoveryTime) && recoveryTime >= pushTime;
    if (!recoveredByDeploy) {
      return {
        ok: false,
        reason: 'latest-deploy-failed',
        message: `deploy-vercel-prebuilt latest push run on ${branch} concluded with ${latestPushRun.conclusion} (${latestPushRun.htmlUrl || `run ${latestPushRun.id}`})`,
      };
    }
  }
  if (!deployedSha) {
    return {
      ok: true,
      reason: 'no-deployment-recorded-yet',
      message: `${host} is reachable (HTTP ${httpStatus}); no recorded prebuilt deployment yet for ${spec.name} on ${branch}`,
    };
  }
  if (tooFarBehind) {
    return {
      ok: false,
      reason: 'stale-deployment',
      message: `${host} (${spec.name}) at ${deployedSha.slice(0, 8)} is too far behind ${branch} HEAD ${branchHeadSha.slice(0, 8)}`,
    };
  }
  if (oldestUndeployedTouchAgeSeconds !== null && oldestUndeployedTouchAgeSeconds > maxLagSeconds) {
    return {
      ok: false,
      reason: 'stale-deployment',
      message: `${host} (${spec.name}) at ${deployedSha.slice(0, 8)} lags ${branch} by ${oldestUndeployedTouchAgeSeconds}s (> ${maxLagSeconds}s)`,
    };
  }
  return {
    ok: true,
    reason: 'within-grace-window',
    message: `${host} (${spec.name}) at ${deployedSha.slice(0, 8)} is within ${maxLagSeconds}s grace window of ${branch}`,
  };
}

// Walks the first-parent commit chain from `headSha` back toward `baseSha` using the commits array returned by GitHub
// Compare API. On merge-based branches like `main`, this yields only the merge commits on `main` (their committer dates
// reflect when changes landed on `main`, not when commits were authored days earlier on `dev`).
export function firstParentCommits(commits, headSha, baseSha) {
  if (!Array.isArray(commits) || commits.length === 0) return [];
  const bySha = new Map();
  for (const c of commits) {
    if (c && typeof c.sha === 'string') bySha.set(c.sha, c);
  }
  const chain = [];
  const visited = new Set();
  let cur = bySha.get(headSha) ?? commits[commits.length - 1];
  while (cur && cur.sha !== baseSha && !visited.has(cur.sha)) {
    visited.add(cur.sha);
    chain.push(cur);
    const firstParent = cur.parents?.[0]?.sha;
    if (!firstParent || firstParent === baseSha) break;
    cur = bySha.get(firstParent);
  }
  chain.reverse(); // oldest to newest
  return chain;
}

// Returns true when a deployment's status list (newest-first from GitHub API) indicates it succeeded, even if GitHub
// later appended an `inactive` status when another deployment ran in the same environment.
export function deploymentSucceeded(statuses) {
  if (!Array.isArray(statuses) || statuses.length === 0) return false;
  const latestActive = statuses.find((s) => s && s.state !== 'inactive');
  return latestActive?.state === 'success';
}

// The public build variables of one app from VERCEL_PUBLIC_ENV_BETA_JSON / _PROD_JSON ({"web":{…},"app":{…}}).
export function publicEnv(spec, raw, target, deployable) {
  const result = {};
  if (String(raw ?? '').trim()) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return refuse('the public build env variable is not valid JSON');
    }
    plainObject(parsed, 'the public build env');
    onlyKeys(parsed, Object.keys(APPS), 'the public build env');
    if (Object.hasOwn(parsed, spec.name)) {
      const block = plainObject(parsed[spec.name], `the public build env of ${spec.name}`);
      for (const [key, value] of Object.entries(block)) {
        if (!spec.envKey.test(key)) refuse(`${spec.name}: ${key} is not a public build variable of this app`);
        if (typeof value !== 'string') refuse(`${spec.name}: ${key} must be a string`);
        if (/[\r\n\0]/.test(value) || value.length > VALUE_MAX) refuse(`${spec.name}: ${key} has a newline, a NUL or is too long`);
        if (SECRET_PREFIXES.some((p) => value.trim().startsWith(p)) || privilegedJwt(value.trim())) refuse(`${spec.name}: ${key} looks like a credential and is refused`);
        result[key] = value;
      }
    }
  }
  if (deployable && target === 'production') {
    const missing = spec.requiredProduction.filter((k) => !result[k]?.trim());
    if (missing.length) refuse(`${spec.name}: the production build needs ${missing.join(', ')}`);
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

export function syntheticProject(projects, spec) {
  const project = projectOf(projects, spec);
  return {
    orgId: projects.orgId,
    projectId: project.projectId,
    settings: {
      framework: spec.framework,
      rootDirectory: spec.rootDirectory,
      installCommand: ':',
      buildCommand: null,
      outputDirectory: null,
      nodeVersion: '26.x',
      sourceFilesOutsideRootDirectory: true,
    },
  };
}

function appendKv(file, values) {
  if (!file) return;
  const lines = Object.entries(values).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /[\r\n]/.test(String(v))) refuse(`unsafe output ${k}`);
    return `${k}=${v}\n`;
  });
  appendFileSync(file, lines.join(''));
}

export function prepareBuild({ root, app, ref, sha, deployTarget, deployable, projects, rawPublicEnv }) {
  const spec = parseApps(app)[0];
  if (!SHA_RE.test(sha)) refuse(`not a commit sha: ${JSON.stringify(sha)}`);
  if (!['preview', 'production'].includes(deployTarget)) refuse(`unknown deploy target ${deployTarget}`);
  const canDeploy = parseBool(deployable);
  if (canDeploy && targetFor(spec, ref) !== deployTarget) refuse(`${spec.name} cannot deploy to ${deployTarget} from ${ref}`);
  const env = publicEnv(spec, rawPublicEnv, deployTarget, canDeploy);
  const project = syntheticProject(projects, spec);
  const dir = path.join(root, '.vercel');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'project.json'), `${JSON.stringify(project, null, 2)}\n`);
  const metadata = {
    schemaVersion: 1,
    app: spec.name,
    orgId: projects.orgId,
    projectId: project.projectId,
    sha,
    ref,
    deployTarget,
    deployable: canDeploy,
    publicEnvKeys: Object.keys(env),
  };
  writeFileSync(path.join(dir, 'prebuilt-metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`);
  // The app's bundle carries its commit on a production build, which the reload check compares with the API's /version.
  const build = spec.name === 'app' && deployTarget === 'production' ? { VITE_BUILD: sha } : {};
  return {
    VERCEL_ENV: deployTarget,
    VERCEL_ORG_ID: projects.orgId,
    VERCEL_PROJECT_ID: project.projectId,
    VERCEL_GIT_COMMIT_SHA: sha,
    VERCEL_GIT_COMMIT_REF: ref,
    ...build,
    ...env,
  };
}

// A dotenv entry is refused unless it is a regular template file inside output/ (relative to .vercel/).
export function forbiddenDotenv(parts, regularFile) {
  const name = parts[parts.length - 1] ?? '';
  if (!name.startsWith('.env')) return false;
  if (!regularFile || !DOTENV_TEMPLATES.has(name)) return true;
  return parts.length < 2 || parts[0] !== 'output';
}

// ---- tar (ustar with pax path records), written and read here so the reader that checks is the one that extracts ----

const BLOCK = 512;

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function header({ name, type, size = 0, mode, linkname = '' }) {
  const buf = Buffer.alloc(BLOCK);
  buf.write(name, 0, 100, 'utf8');
  buf.write(octal(mode, 8), 100, 'ascii');
  buf.write(octal(0, 8), 108, 'ascii');
  buf.write(octal(0, 8), 116, 'ascii');
  buf.write(octal(size, 12), 124, 'ascii');
  buf.write(octal(0, 12), 136, 'ascii');
  buf.write('        ', 148, 'ascii');
  buf.write(type, 156, 'ascii');
  buf.write(linkname, 157, 100, 'utf8');
  buf.write('ustar\0', 257, 'ascii');
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of buf) sum += b;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return buf;
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(`${len}${body}`) !== len) len += 1;
  return `${len}${body}`;
}

function pad(size) {
  return Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
}

// The blocks of one entry: a pax header first when the name or link target does not fit ustar's 100 bytes.
export function entryBlocks(entry) {
  const blocks = [];
  const long = Buffer.byteLength(entry.name) > 99 || Buffer.byteLength(entry.linkname ?? '') > 99;
  if (long) {
    const records = Buffer.from(paxRecord('path', entry.name) + (entry.linkname ? paxRecord('linkpath', entry.linkname) : ''));
    blocks.push(header({ name: 'PaxHeader', type: 'x', size: records.length, mode: 0o644 }), records, pad(records.length));
  }
  const data = entry.type === '0' ? entry.data : undefined;
  const size = data ? data.length : 0;
  blocks.push(header({ name: long ? entry.name.slice(0, 99) : entry.name, type: entry.type, size, mode: entry.mode, linkname: long ? '' : (entry.linkname ?? '') }));
  if (data) blocks.push(data, pad(size));
  return blocks;
}

export function tarBuffer(entries) {
  return Buffer.concat([...entries.flatMap(entryBlocks), Buffer.alloc(BLOCK * 2)]);
}

// The entries under root/.vercel, in a stable order, as tar descriptors (file data is read when written).
function collect(root) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    const st = lstatSync(abs);
    const parts = rel.split('/').slice(1);
    if (st.isSymbolicLink()) {
      if (forbiddenDotenv(parts, false)) refuse(`dotenv entry in the artifact: ${rel}`);
      out.push({ name: rel, type: '2', mode: 0o777, linkname: readlinkSync(abs) });
    } else if (st.isDirectory()) {
      out.push({ name: `${rel}/`, type: '5', mode: 0o755 });
      for (const child of readdirSync(abs).sort()) walk(`${rel}/${child}`);
    } else if (st.isFile()) {
      if (forbiddenDotenv(parts, true)) refuse(`dotenv file in the artifact: ${rel}`);
      out.push({ name: rel, type: '0', mode: st.mode & 0o111 ? 0o755 : 0o644, abs });
    } else {
      refuse(`special file in the artifact: ${rel}`);
    }
  };
  walk('.vercel');
  return out;
}

const REQUIRED = ['project.json', 'prebuilt-metadata.json', 'output/config.json'];
// What the archive may hold at the top of .vercel/ (the CLI may also leave a README.txt).
const TOP_LEVEL = new Set(['project.json', 'prebuilt-metadata.json', 'output', 'README.txt']);

export async function pack({ root, app, archive }) {
  const spec = parseApps(app)[0];
  for (const rel of REQUIRED) {
    const abs = path.join(root, '.vercel', rel);
    if (!existsSync(abs) || !lstatSync(abs).isFile()) refuse(`missing .vercel/${rel}`);
  }
  const metadata = JSON.parse(readFileSync(path.join(root, '.vercel', 'prebuilt-metadata.json'), 'utf8'));
  if (metadata.app !== spec.name) refuse('prebuilt-metadata.json names another app');
  const entries = collect(root);
  mkdirSync(path.dirname(archive), { recursive: true });
  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(archive);
  gzip.pipe(out);
  const write = async (chunk) => {
    if (!gzip.write(chunk)) await once(gzip, 'drain');
  };
  for (const entry of entries) {
    const data = entry.type === '0' ? readFileSync(entry.abs) : undefined;
    for (const block of entryBlocks({ ...entry, data })) await write(block);
  }
  await write(Buffer.alloc(BLOCK * 2));
  gzip.end();
  await once(out, 'close');
  return { app: spec.name, entries: entries.length };
}

function field(buf, start, length) {
  const end = buf.indexOf(0, start);
  return buf.toString('utf8', start, end === -1 || end > start + length ? start + length : end);
}

function parseOctal(buf, start, length, what) {
  const text = field(buf, start, length).trim();
  if (!/^[0-7]*$/.test(text)) refuse(`tar ${what} is not octal`);
  return text === '' ? 0 : Number.parseInt(text, 8);
}

function parsePax(data) {
  const out = {};
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space === -1) refuse('malformed pax record');
    const len = Number.parseInt(data.toString('ascii', i, space), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || i + len > data.length || data[i + len - 1] !== 0x0a) refuse('malformed pax record');
    const record = data.toString('utf8', space + 1, i + len - 1);
    const eq = record.indexOf('=');
    if (eq <= 0) refuse('malformed pax record');
    const key = record.slice(0, eq);
    if (key !== 'path' && key !== 'linkpath') refuse(`unexpected pax key ${key}`);
    out[key] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

// Reads a gzipped tar made by pack(). Only directories, regular files, symlinks and the pax path records pack() writes are
// accepted; anything else (hard links, devices, FIFOs, GNU long names, global headers) refuses the archive.
export function readTar(gz, maxBytes = 3 * 1024 ** 3) {
  const buf = gunzipSync(gz, { maxOutputLength: maxBytes });
  const entries = [];
  let offset = 0;
  let pax = null;
  for (;;) {
    if (offset + BLOCK > buf.length) refuse('truncated tar archive');
    const block = buf.subarray(offset, offset + BLOCK);
    if (block.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i];
    if (parseOctal(block, 148, 8, 'checksum') !== sum) refuse('tar header checksum mismatch');
    const type = String.fromCharCode(block[156] || 0x30);
    const size = parseOctal(block, 124, 12, 'size');
    const mode = parseOctal(block, 100, 8, 'mode');
    const dataStart = offset + BLOCK;
    if (dataStart + size > buf.length) refuse('truncated tar entry');
    const data = buf.subarray(dataStart, dataStart + size);
    offset = dataStart + size + ((BLOCK - (size % BLOCK)) % BLOCK);
    if (type === 'x') {
      if (pax) refuse('two pax headers in a row');
      pax = parsePax(data);
      continue;
    }
    if (!['0', '5', '2'].includes(type)) refuse(`unsupported tar entry type ${JSON.stringify(type)}`);
    if (type !== '0' && size !== 0) refuse('a non-file tar entry carries data');
    const name = pax?.path ?? field(block, 0, 100);
    const linkname = pax?.linkpath ?? field(block, 157, 100);
    pax = null;
    entries.push({ name, type, mode, linkname, data });
  }
  if (pax) refuse('a pax header with no entry');
  return entries;
}

function inside(rootAbs, target) {
  return target === rootAbs || target.startsWith(`${rootAbs}${path.sep}`);
}

// Unpacks the archive into root/.vercel after checking every entry; the directory is emptied first.
export function safeExtract(gz, root) {
  const entries = readTar(gz);
  const dir = path.join(root, '.vercel');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  const base = realpathSync.native(dir);
  const seen = new Set();
  const symlinks = new Set();
  for (const entry of entries) {
    const raw = entry.name;
    if (!raw || raw.includes('\\') || raw.includes('\0') || raw.startsWith('/')) refuse(`unsafe tar path ${JSON.stringify(raw)}`);
    const segments = raw.replace(/\/+$/, '').split('/');
    if (segments.some((s) => s === '..' || s === '.' || s === '')) refuse(`unsafe tar path ${JSON.stringify(raw)}`);
    if (segments[0] !== '.vercel') refuse(`tar entry outside .vercel/: ${raw}`);
    if (entry.mode & 0o7000) refuse(`setuid, setgid or sticky entry: ${raw}`);
    const rel = segments.slice(1);
    if (rel.length === 0) {
      if (entry.type !== '5') refuse('.vercel is not a directory in the archive');
      continue;
    }
    if (!TOP_LEVEL.has(rel[0] ?? '')) refuse(`unexpected entry at the top of .vercel/: ${raw}`);
    const key = rel.join('/');
    if (seen.has(key)) refuse(`duplicate tar entry ${raw}`);
    seen.add(key);
    for (let i = 1; i < rel.length; i += 1) {
      if (symlinks.has(rel.slice(0, i).join('/'))) refuse(`tar entry under a symlink: ${raw}`);
    }
    for (let i = 0; i < rel.length; i += 1) {
      const last = i === rel.length - 1;
      if (forbiddenDotenv(rel.slice(0, i + 1), last && entry.type === '0')) refuse(`dotenv entry in the artifact: ${raw}`);
    }
    const dest = path.join(base, ...rel);
    if (!inside(base, dest)) refuse(`tar entry escapes .vercel/: ${raw}`);
    if (entry.type === '5') {
      mkdirSync(dest, { recursive: true, mode: 0o755 });
    } else if (entry.type === '0') {
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
      writeFileSync(dest, entry.data, { flag: 'wx', mode: entry.mode & 0o111 ? 0o755 : 0o644 });
    } else {
      const link = entry.linkname;
      if (!link || link.startsWith('/') || link.includes('\\') || link.includes('\0')) refuse(`unsafe symlink target ${raw} -> ${link}`);
      if (!inside(base, path.resolve(path.dirname(dest), link))) refuse(`symlink escapes .vercel/: ${raw} -> ${link}`);
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
      symlinkSync(link, dest);
      symlinks.add(key);
    }
  }
  verifyTree(base);
  return entries.length;
}

// A second look at what landed on disk: every symlink, followed to its end, stays inside .vercel/.
function verifyTree(base) {
  const walk = (abs) => {
    for (const name of readdirSync(abs)) {
      const child = path.join(abs, name);
      const st = lstatSync(child);
      if (st.isSymbolicLink()) {
        let target;
        try {
          target = realpathSync.native(child);
        } catch {
          refuse(`dangling symlink in the artifact: ${path.relative(base, child)}`);
        }
        if (!inside(base, target)) refuse(`symlink escapes .vercel/: ${path.relative(base, child)}`);
      } else if (st.isDirectory()) {
        walk(child);
      }
    }
  };
  walk(base);
}

function readJson(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return refuse(`${path.basename(file)} is not valid JSON`);
  }
  return plainObject(parsed, path.basename(file));
}

// Stage 2's check before a deploy: the artifact is safe and was built for exactly this app, project, commit, branch and target.
export function validateDeploy({ root, app, ref, sha, archive, projects }) {
  const spec = parseApps(app)[0];
  const target = targetFor(spec, ref);
  if (!target) refuse(`${spec.name} does not deploy from ${ref}`);
  if (!SHA_RE.test(sha)) refuse(`not a commit sha: ${JSON.stringify(sha)}`);
  safeExtract(readFileSync(archive), root);
  const dir = path.join(root, '.vercel');
  for (const rel of REQUIRED) {
    const abs = path.join(dir, rel);
    if (!existsSync(abs) || !lstatSync(abs).isFile()) refuse(`missing .vercel/${rel}`);
  }
  const project = readJson(path.join(dir, 'project.json'));
  if (JSON.stringify(project) !== JSON.stringify(syntheticProject(projects, spec))) refuse('.vercel/project.json is not the expected project');
  const metadata = readJson(path.join(dir, 'prebuilt-metadata.json'));
  const expected = { app: spec.name, orgId: projects.orgId, projectId: projectOf(projects, spec).projectId, sha, ref, deployTarget: target, deployable: true };
  for (const [key, value] of Object.entries(expected)) {
    if (metadata[key] !== value) refuse(`artifact ${key} is ${JSON.stringify(metadata[key])}, expected ${JSON.stringify(value)}`);
  }
  const hosts = projectOf(projects, spec);
  return {
    deploy_target: target,
    smoke_host: target === 'production' ? hosts.productionDomain : hosts.previewAlias,
    preview_alias: target === 'preview' ? hosts.previewAlias : '',
  };
}

// ---- GitHub & Vercel API helpers for deploy ordering, deployment state and freshness (#11932) ----

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function validateRepo(repo) {
  if (!REPO_RE.test(repo ?? '')) refuse(`invalid GITHUB_REPOSITORY: ${JSON.stringify(repo)}`);
  return repo;
}

async function fetchJsonWithRetry(url, options = {}, { allowNotFound = false, failOnAuth = false } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(15_000) });
      if (allowNotFound && res.status === 404) return { status: 404, data: null };
      if (failOnAuth && (res.status === 401 || res.status === 403)) {
        const text = await res.text().catch(() => '');
        const err = new Error(`authentication rejected (HTTP ${res.status}): ${text.slice(0, 200)}`);
        err.nonRetryable = true;
        throw err;
      }
      if (res.ok) {
        const data = res.status === 204 ? null : await res.json();
        return { status: res.status, data };
      }
      const text = await res.text().catch(() => '');
      const retryable = res.status === 429 || res.status >= 500;
      const err = new Error(`HTTP ${res.status} from ${url.split('?')[0]}: ${text.slice(0, 200)}`);
      if (!retryable) err.nonRetryable = true;
      lastError = err;
      if (!retryable || attempt === 3) throw err;
    } catch (error) {
      lastError = error;
      if (attempt === 3 || error?.nonRetryable) throw error;
    }
    await sleep(500 * attempt);
  }
  throw lastError;
}

async function githubApi(repo, apiPath, { token, method = 'GET', body, allowNotFound = false } = {}) {
  validateRepo(repo);
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ludy-vercel-prebuilt',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body ? { 'Content-Type': 'application/json' } : {}),
  };
  return fetchJsonWithRetry(
    `https://api.github.com/repos/${repo}${apiPath}`,
    { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) },
    { allowNotFound },
  );
}

export async function findLastDeployedRecord({ repo, token, app, target }) {
  const env = environmentFor(target);
  const task = deploymentTask(app, target);
  const { data: deployments } = await githubApi(
    repo,
    `/deployments?environment=${encodeURIComponent(env)}&task=${encodeURIComponent(task)}&per_page=10`,
    { token },
  );
  if (!Array.isArray(deployments) || deployments.length === 0) return null;
  let latestAttemptState = null;
  let latestAttemptAgeSeconds = null;
  let latestAttemptFailed = false;
  for (let i = 0; i < deployments.length; i += 1) {
    const dep = deployments[i];
    if (!dep || typeof dep.id !== 'number') continue;
    const { data: statuses } = await githubApi(repo, `/deployments/${dep.id}/statuses?per_page=10`, { token });
    const latestActive = Array.isArray(statuses) ? statuses.find((s) => s && s.state !== 'inactive') : null;
    const succeeded = deploymentSucceeded(statuses);
    if (i === 0) {
      latestAttemptState = latestActive?.state ?? 'unknown';
      const ts = Date.parse(latestActive?.updated_at || latestActive?.created_at || dep.updated_at || dep.created_at || '');
      latestAttemptAgeSeconds = Number.isFinite(ts) ? Math.max(0, Math.floor((Date.now() - ts) / 1000)) : null;
      if (!succeeded) {
        latestAttemptFailed = true;
        continue;
      }
    }
    if (!succeeded) continue;
    const payloadSha = typeof dep.payload?.sha === 'string' ? dep.payload.sha : '';
    const sha = SHA_RE.test(payloadSha) ? payloadSha : typeof dep.sha === 'string' && SHA_RE.test(dep.sha) ? dep.sha : '';
    if (!sha) continue;
    const successStatus = statuses.find((s) => s?.state === 'success');
    return {
      sha,
      createdAt: successStatus?.created_at || dep.created_at || null,
      latestAttemptState,
      latestAttemptAgeSeconds,
      latestAttemptFailed,
    };
  }
  return latestAttemptFailed
    ? { sha: null, createdAt: null, latestAttemptState, latestAttemptAgeSeconds, latestAttemptFailed: true }
    : null;
}

export async function findLastDeployedSha({ repo, token, app, target }) {
  const record = await findLastDeployedRecord({ repo, token, app, target });
  return record?.sha ?? null;
}

async function fetchLiveVercelSha({ token, orgId, projectId, target, host }) {
  if (!token) refuse('VERCEL_TOKEN is not set');
  const headers = { Authorization: `Bearer ${token}`, 'User-Agent': 'ludy-vercel-prebuilt' };
  if (host) {
    if (!HOST_RE.test(host)) refuse(`not a host name: ${JSON.stringify(host)}`);
    const { status, data } = await fetchJsonWithRetry(
      `https://api.vercel.com/v13/deployments/${encodeURIComponent(host)}?teamId=${encodeURIComponent(orgId)}`,
      { headers },
      { allowNotFound: true, failOnAuth: true },
    );
    if (status === 404 || !data || typeof data !== 'object') return null;
    if (data.projectId && data.projectId !== projectId) return null;
    const sha = data.meta?.githubCommitSha;
    return typeof sha === 'string' && SHA_RE.test(sha) ? sha : null;
  }
  if (target === 'production') {
    const { data } = await fetchJsonWithRetry(
      `https://api.vercel.com/v6/deployments?projectId=${encodeURIComponent(projectId)}&teamId=${encodeURIComponent(orgId)}&target=production&state=READY&limit=1`,
      { headers },
      { failOnAuth: true },
    );
    const sha = data?.deployments?.[0]?.meta?.githubCommitSha;
    return typeof sha === 'string' && SHA_RE.test(sha) ? sha : null;
  }
  return null;
}

async function compareCommitsGithub({ repo, token, baseSha, headSha }) {
  const { status, data } = await githubApi(repo, `/compare/${baseSha}...${headSha}`, { token, allowNotFound: true });
  if (status === 404 || !data || typeof data.status !== 'string') return 'unknown';
  return data.status;
}

async function checkOrder({ app, ref, sha, target, host, event, projects, repo, githubToken, vercelToken, stepSummary }) {
  const spec = parseApps(app)[0];
  if (targetFor(spec, ref) !== target) refuse(`${spec.name} cannot deploy to ${target} from ${ref}`);
  if (!SHA_RE.test(sha)) refuse(`not a commit sha: ${JSON.stringify(sha)}`);
  const project = projectOf(projects, spec);
  let liveSha = await fetchLiveVercelSha({ token: vercelToken, orgId: projects.orgId, projectId: project.projectId, target, host });
  if (!liveSha && repo && githubToken) {
    liveSha = await findLastDeployedSha({ repo, token: githubToken, app: spec.name, target });
  }
  let relation = 'unknown';
  if (liveSha && liveSha !== sha && repo && githubToken) {
    relation = await compareCommitsGithub({ repo, token: githubToken, baseSha: sha, headSha: liveSha });
  } else if (liveSha === sha) {
    relation = 'identical';
  }
  // On `release`, only the current `refs/heads/release` HEAD may deploy: this allows intentional rollbacks when
  // release-branch.yml moves `release` back to an older tag, and prevents a re-run of an older newer-tag workflow from
  // overwriting a rollback.
  let releaseHeadSha = null;
  let allowRollback = false;
  if (ref === 'refs/heads/release' && repo && githubToken) {
    const { data: releaseHead } = await githubApi(repo, '/commits/release', { token: githubToken, allowNotFound: true });
    if (typeof releaseHead?.sha === 'string' && SHA_RE.test(releaseHead.sha)) {
      releaseHeadSha = releaseHead.sha;
      if (releaseHeadSha === sha) allowRollback = true;
    }
  }
  const decision = decideDeployOrder({
    sha,
    liveSha,
    relation,
    allowSameSha: event === 'workflow_dispatch',
    allowRollback,
    releaseHeadSha,
  });
  if (!decision.deploy) {
    const verb = decision.action === 'verify-only' ? 'Already live (verifying and recording)' : 'Skipping deploy';
    const msg = `${verb} for ${spec.name} (${target}) at ${sha.slice(0, 8)}: ${decision.reason} (live commit ${liveSha?.slice(0, 8) ?? 'unknown'})`;
    console.error(`::notice::${msg}`);
    if (stepSummary) {
      appendFileSync(stepSummary, `### ${spec.name} (${target}) - ${decision.action}\n- ${msg}\n`);
    }
  }
  return {
    should_deploy: decision.deploy ? 'true' : 'false',
    action: decision.action,
    skip_reason: decision.deploy ? '' : decision.reason,
    live_sha: liveSha ?? '',
  };
}

async function startDeploy({ app, ref, sha, target, host, repo, token }) {
  const spec = parseApps(app)[0];
  if (targetFor(spec, ref) !== target) refuse(`${spec.name} cannot deploy to ${target} from ${ref}`);
  if (!SHA_RE.test(sha)) refuse(`not a commit sha: ${JSON.stringify(sha)}`);
  const branch = branchFromRef(ref);
  if (!branch) refuse(`ref is not a branch: ${JSON.stringify(ref)}`);
  const env = environmentFor(target);
  const task = deploymentTask(spec.name, target);
  const shortSha = sha.slice(0, 8);
  const { data: dep } = await githubApi(repo, '/deployments', {
    token,
    method: 'POST',
    body: {
      ref: branch,
      task,
      environment: env,
      auto_merge: false,
      required_contexts: [],
      payload: { app: spec.name, target, sha, ref, host: host || '' },
      description: `Prebuilt Vercel deploy (${spec.name}, ${target}) at ${shortSha}`,
    },
  });
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const runId = process.env.GITHUB_RUN_ID || '';
  await githubApi(repo, `/deployments/${dep.id}/statuses`, {
    token,
    method: 'POST',
    body: {
      state: 'in_progress',
      environment: env,
      auto_inactive: false,
      production_environment: target === 'production',
      description: `Deploying ${spec.name} (${target}) at ${shortSha}`,
      ...(runId ? { log_url: `${serverUrl}/${repo}/actions/runs/${runId}` } : {}),
    },
  });
  return { deployment_id: String(dep.id) };
}

async function finishDeploy({ deploymentId, app, ref, sha, target, state, host, repo, token, vercelToken, projects }) {
  const spec = parseApps(app)[0];
  if (targetFor(spec, ref) !== target) refuse(`${spec.name} cannot deploy to ${target} from ${ref}`);
  if (!SHA_RE.test(sha)) refuse(`not a commit sha: ${JSON.stringify(sha)}`);
  if (!['success', 'failure'].includes(state)) refuse(`unexpected deployment state: ${JSON.stringify(state)}`);
  const depId = Number.parseInt(String(deploymentId), 10);
  if (!Number.isSafeInteger(depId) || depId <= 0) refuse(`invalid deployment id: ${JSON.stringify(deploymentId)}`);
  if (state === 'success' && vercelToken && projects && host) {
    const project = projectOf(projects, spec);
    let liveSha = null;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      liveSha = await fetchLiveVercelSha({ token: vercelToken, orgId: projects.orgId, projectId: project.projectId, target, host });
      if (liveSha === sha) break;
      if (attempt < 6) await sleep(3000);
    }
    if (liveSha !== sha) {
      refuse(`${host} is serving ${liveSha ?? 'unknown'} instead of deployed commit ${sha}`);
    }
  }
  const env = environmentFor(target);
  const shortSha = sha.slice(0, 8);
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const runId = process.env.GITHUB_RUN_ID || '';
  const statusBody = {
    state,
    environment: env,
    auto_inactive: false,
    production_environment: target === 'production',
    description: state === 'success' ? `Deployed ${spec.name} (${target}) at ${shortSha}` : `Failed deploy of ${spec.name} (${target}) at ${shortSha}`,
    ...(state === 'success' && host && HOST_RE.test(host) ? { environment_url: `https://${host}` } : {}),
    ...(runId ? { log_url: `${serverUrl}/${repo}/actions/runs/${runId}` } : {}),
  };
  await githubApi(repo, `/deployments/${depId}/statuses`, { token, method: 'POST', body: statusBody });
  return { deployment_id: depId, state, sha, app: spec.name, target, environment: env };
}

async function recordDeploy({ app, ref, sha, target, url, host, repo, token, vercelToken, projects }) {
  const spec = parseApps(app)[0];
  if (targetFor(spec, ref) !== target) refuse(`${spec.name} cannot deploy to ${target} from ${ref}`);
  if (!SHA_RE.test(sha)) refuse(`not a commit sha: ${JSON.stringify(sha)}`);
  const branch = branchFromRef(ref);
  if (!branch) refuse(`ref is not a branch: ${JSON.stringify(ref)}`);
  // When VERCEL_TOKEN and projects config are provided with a host, confirm Vercel actually serves `sha` on that host
  // before recording success (guards against Instant Rollback or stalled domain assignment).
  if (vercelToken && projects && host) {
    const project = projectOf(projects, spec);
    let liveSha = null;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      liveSha = await fetchLiveVercelSha({ token: vercelToken, orgId: projects.orgId, projectId: project.projectId, target, host });
      if (liveSha === sha) break;
      if (attempt < 6) await sleep(3000);
    }
    if (liveSha !== sha) {
      refuse(`${host} is serving ${liveSha ?? 'unknown'} instead of deployed commit ${sha}`);
    }
  }
  const env = environmentFor(target);
  const task = deploymentTask(spec.name, target);
  const shortSha = sha.slice(0, 8);
  const { data: dep } = await githubApi(repo, '/deployments', {
    token,
    method: 'POST',
    body: {
      ref: branch,
      task,
      environment: env,
      auto_merge: false,
      required_contexts: [],
      payload: { app: spec.name, target, sha, ref, host: host || '', url: url || '' },
      description: `Prebuilt Vercel deploy (${spec.name}, ${target}) at ${shortSha}`,
    },
  });
  const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const runId = process.env.GITHUB_RUN_ID || '';
  const statusBody = {
    state: 'success',
    environment: env,
    auto_inactive: false,
    production_environment: target === 'production',
    description: `Deployed ${spec.name} (${target}) at ${shortSha}`,
    ...(host && HOST_RE.test(host) ? { environment_url: `https://${host}` } : {}),
    ...(runId ? { log_url: `${serverUrl}/${repo}/actions/runs/${runId}` } : {}),
  };
  await githubApi(repo, `/deployments/${dep.id}/statuses`, { token, method: 'POST', body: statusBody });
  return { deployment_id: dep.id, sha, app: spec.name, target, environment: env };
}

async function checkFreshness({ app, branch, host, maxLagSeconds, repo, token, stepSummary }) {
  const spec = parseApps(app)[0];
  const ref = `refs/heads/${branch}`;
  const target = targetFor(spec, ref);
  if (!target) refuse(`${spec.name} does not deploy from ${ref}`);
  if (!HOST_RE.test(host)) refuse(`not a host name: ${JSON.stringify(host)}`);

  let httpOk = false;
  let httpStatus = 0;
  try {
    const res = await fetch(`https://${host}/`, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache', 'User-Agent': 'ludy-freshness-check' },
      signal: AbortSignal.timeout(15_000),
    });
    httpStatus = res.status;
    httpOk = res.ok;
  } catch {
    httpOk = false;
    httpStatus = 0;
  }

  let latestPushRun = null;
  if (repo && token) {
    const { data: runsData } = await githubApi(
      repo,
      `/actions/workflows/deploy-vercel-prebuilt.yml/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=15`,
      { token },
    );
    const runs = Array.isArray(runsData?.workflow_runs) ? runsData.workflow_runs : [];
    const pushRun = runs.find((r) => r.event === 'push' && r.conclusion !== 'cancelled' && r.conclusion !== 'skipped');
    if (pushRun) {
      latestPushRun = {
        id: pushRun.id,
        conclusion: pushRun.conclusion,
        htmlUrl: pushRun.html_url,
        startedAt: pushRun.run_started_at || pushRun.created_at,
        updatedAt: pushRun.updated_at,
      };
    }
  }

  const lastRecord = repo && token ? await findLastDeployedRecord({ repo, token, app: spec.name, target }) : null;
  const deployedSha = lastRecord?.sha ?? null;
  const lastDeployedAt = lastRecord?.createdAt ?? null;
  const latestAttemptState = lastRecord?.latestAttemptState ?? null;
  const latestAttemptAgeSeconds = lastRecord?.latestAttemptAgeSeconds ?? null;
  let branchHeadSha = '';
  let undeployedFiles = null;
  let oldestUndeployedTouchAgeSeconds = null;
  let tooFarBehind = false;

  if (deployedSha && repo && token) {
    const { data: branchCommit } = await githubApi(repo, `/commits/${encodeURIComponent(branch)}`, { token });
    branchHeadSha = typeof branchCommit?.sha === 'string' ? branchCommit.sha : '';
    if (branchHeadSha && branchHeadSha !== deployedSha) {
      try {
        execFileSync('git', ['fetch', '--no-tags', '--filter=blob:none', 'origin', branch], { stdio: 'ignore' });
        execFileSync('git', ['cat-file', '-e', `${deployedSha}^{commit}`], { stdio: 'ignore' });
        execFileSync('git', ['cat-file', '-e', `${branchHeadSha}^{commit}`], { stdio: 'ignore' });
        const diff = gitFreshnessDiff({ spec, deployedSha, branchHeadSha });
        undeployedFiles = diff.undeployedFiles;
        oldestUndeployedTouchAgeSeconds = diff.oldestUndeployedTouchAgeSeconds;
      } catch {
        tooFarBehind = true;
      }
    }
  }

  const result = evaluateFreshness({
    app: spec.name,
    branch,
    host,
    httpOk,
    httpStatus,
    latestAttemptState,
    latestAttemptAgeSeconds,
    latestPushRun,
    lastDeployedAt,
    deployedSha,
    branchHeadSha,
    undeployedFiles,
    oldestUndeployedTouchAgeSeconds,
    tooFarBehind,
    maxLagSeconds,
  });

  if (stepSummary) {
    appendFileSync(
      stepSummary,
      `### ${host} (${spec.name} on \`${branch}\`): ${result.ok ? 'OK' : 'FAIL'}\n- ${result.message}\n`,
    );
  }
  return result;
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) refuse(`unexpected argument ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) refuse(`${a} needs a value`);
    out[a.slice(2)] = v;
    i += 1;
  }
  return out;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const a = args(rest);
  const root = process.cwd();
  const needsProjects = !['pack', 'start-deploy', 'finish-deploy', 'record-deploy', 'check-freshness'].includes(command ?? '');
  const projects = needsProjects ? parseProjects(process.env.VERCEL_PREBUILT_PROJECTS_JSON) : null;
  if (command === 'plan') {
    const event = process.env.GITHUB_EVENT_NAME ?? 'workflow_dispatch';
    const ref = a.ref ?? '';
    const appsArg = a.apps ?? 'all';
    const force = a.force ?? 'false';
    const repo = process.env.GITHUB_REPOSITORY ?? '';
    const token = process.env.GITHUB_TOKEN ?? '';
    /** @type {Record<string, string | null | undefined> | undefined} */
    let lastDeployedShas;
    if (repo && token && !(event === 'workflow_dispatch' && parseBool(force)) && ref !== 'refs/heads/release') {
      lastDeployedShas = {};
      for (const spec of parseApps(appsArg)) {
        const target = targetFor(spec, ref);
        if (!target) continue;
        try {
          const rec = await findLastDeployedRecord({ repo, token, app: spec.name, target });
          // If the newest deploy attempt did not succeed (e.g. failed smoke check after going live), force a rebuild
          // so even an exact revert of that bad deploy is never skipped.
          lastDeployedShas[spec.name] = rec?.latestAttemptFailed ? undefined : (rec?.sha ?? null);
        } catch (error) {
          console.error(`::warning::could not query last successful deploy for ${spec.name} (${target}): ${error instanceof Error ? error.message : String(error)}`);
          lastDeployedShas[spec.name] = undefined;
        }
      }
    }
    const outputs = plan({
      event,
      ref,
      sha: a.sha ?? '',
      before: a.before ?? '',
      apps: appsArg,
      buildOnly: a['build-only'] ?? 'false',
      force,
      betaEnabled: process.env.VERCEL_PREBUILT_BETA_ENABLED ?? 'false',
      prodEnabled: process.env.VERCEL_PREBUILT_PROD_ENABLED ?? 'false',
      projects,
      lastDeployedShas,
    });
    appendKv(a['github-output'], outputs);
    console.log(JSON.stringify(outputs));
  } else if (command === 'prepare-build') {
    const env = prepareBuild({
      root,
      app: a.app,
      ref: a.ref ?? '',
      sha: a.sha ?? '',
      deployTarget: a['deploy-target'],
      deployable: a.deployable ?? 'false',
      projects,
      rawPublicEnv: process.env.VERCEL_PUBLIC_ENV_JSON ?? '',
    });
    appendKv(a['github-env'], env);
    console.log(JSON.stringify({ app: a.app, keys: Object.keys(env) }));
  } else if (command === 'pack') {
    console.log(JSON.stringify(await pack({ root, app: a.app, archive: path.resolve(a.archive ?? '') })));
  } else if (command === 'validate-deploy') {
    const outputs = validateDeploy({ root, app: a.app, ref: a.ref ?? '', sha: a.sha ?? '', archive: path.resolve(a.archive ?? ''), projects });
    appendKv(a['github-output'], outputs);
    console.log(JSON.stringify(outputs));
  } else if (command === 'check-order') {
    const outputs = await checkOrder({
      app: a.app,
      ref: a.ref ?? '',
      sha: a.sha ?? '',
      target: a.target ?? '',
      host: a.host ?? '',
      event: a.event ?? process.env.GITHUB_EVENT_NAME ?? 'push',
      projects,
      repo: process.env.GITHUB_REPOSITORY ?? '',
      githubToken: process.env.GITHUB_TOKEN ?? '',
      vercelToken: process.env.VERCEL_TOKEN ?? '',
      stepSummary: a['step-summary'] ?? process.env.GITHUB_STEP_SUMMARY ?? '',
    });
    appendKv(a['github-output'], outputs);
    console.log(JSON.stringify(outputs));
  } else if (command === 'start-deploy') {
    const outputs = await startDeploy({
      app: a.app,
      ref: a.ref ?? '',
      sha: a.sha ?? '',
      target: a.target ?? '',
      host: a.host ?? '',
      repo: process.env.GITHUB_REPOSITORY ?? '',
      token: process.env.GITHUB_TOKEN ?? '',
    });
    appendKv(a['github-output'], outputs);
    console.log(JSON.stringify(outputs));
  } else if (command === 'finish-deploy') {
    const out = await finishDeploy({
      deploymentId: a['deployment-id'] ?? '',
      app: a.app,
      ref: a.ref ?? '',
      sha: a.sha ?? '',
      target: a.target ?? '',
      state: a.state ?? '',
      host: a.host ?? '',
      repo: process.env.GITHUB_REPOSITORY ?? '',
      token: process.env.GITHUB_TOKEN ?? '',
      vercelToken: process.env.VERCEL_TOKEN ?? '',
      projects: process.env.VERCEL_PREBUILT_PROJECTS_JSON ? parseProjects(process.env.VERCEL_PREBUILT_PROJECTS_JSON) : null,
    });
    console.log(JSON.stringify(out));
  } else if (command === 'record-deploy') {
    const out = await recordDeploy({
      app: a.app,
      ref: a.ref ?? '',
      sha: a.sha ?? '',
      target: a.target ?? '',
      url: a.url ?? '',
      host: a.host ?? '',
      repo: process.env.GITHUB_REPOSITORY ?? '',
      token: process.env.GITHUB_TOKEN ?? '',
      vercelToken: process.env.VERCEL_TOKEN ?? '',
      projects: process.env.VERCEL_PREBUILT_PROJECTS_JSON ? parseProjects(process.env.VERCEL_PREBUILT_PROJECTS_JSON) : null,
    });
    console.log(JSON.stringify(out));
  } else if (command === 'check-freshness') {
    const maxLag = Number.parseInt(a['max-lag-seconds'] ?? '7200', 10);
    if (!Number.isSafeInteger(maxLag) || maxLag <= 0) refuse(`invalid max-lag-seconds: ${a['max-lag-seconds']}`);
    const result = await checkFreshness({
      app: a.app,
      branch: a.branch ?? '',
      host: a.host ?? '',
      maxLagSeconds: maxLag,
      repo: process.env.GITHUB_REPOSITORY ?? '',
      token: process.env.GITHUB_TOKEN ?? '',
      stepSummary: a['step-summary'] ?? process.env.GITHUB_STEP_SUMMARY ?? '',
    });
    console.log(JSON.stringify(result));
    if (!result.ok) {
      console.error(`::error::${result.message}`);
      process.exit(1);
    }
  } else {
    refuse(`unknown command ${command ?? '(none)'}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    if (error instanceof Refusal) {
      console.error(`::error::${error.message}`);
      process.exit(2);
    }
    throw error;
  });
}
