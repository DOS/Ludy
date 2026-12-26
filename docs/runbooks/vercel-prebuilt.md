# Runbook: prebuilt Vercel deploys

The landing page (`apps/web`, Next.js) and the hosted app (`apps/app`, Vite) can be built on a GitHub Actions runner and deployed with `vercel deploy --prebuilt`, so Vercel's paid build minutes are not used. Issue [#9120](https://github.com/DOS/Ludy/issues/9120). The pieces:

- `.github/workflows/deploy-vercel-prebuilt.yml` runs on a push to `dev`, `main` or `release`, or by hand. It never runs on a pull request.
- `tools/deploy/vercel-prebuilt.mjs` plans which apps build and deploy, writes the synthetic `.vercel/project.json`, packs the output and checks the archive before a deploy. Its tests are `tools/test/vercel-prebuilt.test.ts`.

Until the repository variables below are set, the workflow does nothing on a push, and Vercel's Git builds (`apps/*/vercel.json`) keep deploying as before. A self-hosted Ludy needs none of this.

## Two stages

| Stage | Runner | Holds | Does |
|---|---|---|---|
| Build | `vars.DOS_CI_RUNNER`, else GitHub-hosted | no secret at all | installs the app, runs `vercel build`, packs `.vercel/` |
| Deploy | GitHub-hosted, in environment `vercel-beta` or `vercel-production` | `VERCEL_TOKEN` | checks the archive, runs `vercel deploy --prebuilt`, smoke-checks the domain |

The deploy stage refuses an archive with a path or symlink leaving `.vercel/`, a hard link, device or other special entry, a setuid file, a dotenv file (only a regular `.env.example`, `.env.sample` or `.env.template` inside `output/` passes), or metadata for another app, project, commit, branch or target.

## Which branch deploys where

| Branch | Landing page (`web`) | App (`app`) | Needs |
|---|---|---|---|
| `dev` | preview | preview | `VERCEL_PREBUILT_BETA_ENABLED=true` |
| `main` | Production | not built | `VERCEL_PREBUILT_PROD_ENABLED=true` |
| `release` | not built | Production | `VERCEL_PREBUILT_PROD_ENABLED=true` |

`release` is moved by `release-branch.yml` to a `v*` tag, so the app still reaches Production only with a release. A push made with the default `GITHUB_TOKEN` starts no `on: push` workflow, so when `VERCEL_PREBUILT_PROD_ENABLED=true` and `release-branch.yml` falls back to `GITHUB_TOKEN` (no GitHub App token configured), `release-branch.yml` explicitly dispatches `deploy-vercel-prebuilt.yml` on `release` (`apps=app`, `build_only=false`, `force=true`), waits for it to finish, links the run in its summary, and fails if the deploy fails or times out. When the GitHub App token is configured, its push already triggers `deploy-vercel-prebuilt.yml` via `on: push`, so the explicit dispatch is skipped to avoid a double deploy. This applies to both normal `v*` releases and manual rollbacks through `release-branch.yml`.

A manual run defaults to `build_only` (a dry run on any branch). It deploys only on a branch from the table with that branch's switch on.

## Setup (coordinator, with the owner's approval)

These are production and credential steps: a worker never runs them ([contributing](../contributing.md#production-secret-and-credential-steps)).

1. Runner: GitHub cannot limit a runner group by event, so once this public repository is on the `dos-ci` group, any workflow that names its label could use it. Before setting `DOS_CI_RUNNER` (without it the build runs GitHub-hosted):
   - set the group to "Selected workflows" and pin it to `DOS/Ludy/.github/workflows/deploy-vercel-prebuilt.yml@refs/heads/dev`, `@refs/heads/main` and `@refs/heads/release`, so no pull request or other workflow reaches it;
   - use ephemeral runners, so one job cannot leave a poisoned toolcache or global npm package for the next;
   - require approval for workflows from all outside collaborators;
   - keep no Vercel CLI login or other credential on the runner host.
   Then set the repository variable `DOS_CI_RUNNER` to the group's label.
2. Repository variable `VERCEL_PREBUILT_PROJECTS_JSON` (ids are not secrets, but they stay out of the repository):
   `{"orgId":"team_…","web":{"projectId":"prj_…","productionDomain":"<landing domain>","previewAlias":"<optional beta host>"},"app":{"projectId":"prj_…","productionDomain":"<app domain>"}}`
3. Repository variables `VERCEL_PUBLIC_ENV_BETA_JSON` and `VERCEL_PUBLIC_ENV_PROD_JSON`: `{"web":{"NEXT_PUBLIC_…":"…"},"app":{"VITE_API_URL":"…", …}}`, copied from the Vercel projects' public build variables. Only `NEXT_PUBLIC_*` for `web` and `VITE_*` (not `VITE_BUILD`, which the workflow sets to the commit on an app Production build) for `app` are accepted. A Production app build needs `VITE_API_URL`.
4. GitHub environments `vercel-beta` (branch `dev`) and `vercel-production` (branches `main` and `release`, without required reviewers so automated `main`/`release` deploys and the release pre-flight token check run non-interactively; Production releases remain gated on maintainer-only `v*` tags and branch protection), each with the secret `VERCEL_TOKEN`. The `release` branch must be protected against direct pushes. The team and project ids in `VERCEL_PREBUILT_PROJECTS_JSON` show in the public run logs; they are not secrets.
5. Dry run: run the workflow by hand on `dev` with `build_only` on and both apps; both builds must pass.
6. Beta: set `VERCEL_PREBUILT_BETA_ENABLED=true`, push to `dev`, check the deploy summary and the preview.
7. Production (owner's approval in the coordinator's chat): set `VERCEL_PREBUILT_PROD_ENABLED=true`, and set `DEPLOY_APP_URL` (for example `https://app.<domain>`) on the `pilot` GitHub environment so `deploy.yml` verifies the served bundle's `VITE_BUILD` against `/version` after `release-branch.yml` finishes instead of skipping that check. Check the landing page after the next push to `main` and the app (its `/version` reload check included) after the next release.
8. Only after 6 and 7 pass: turn off Vercel's Git builds (`git.deploymentEnabled` in `apps/web/vercel.json` and `apps/app/vercel.json`) in a separate PR, so a push is not built twice.

## Pre-flight token gate before releases

Before a `v*` Production release builds images or rolls the pilot backend, `.github/workflows/deploy.yml` runs `vercel-preflight` (when `VERCEL_PREBUILT_PROD_ENABLED=true`), which dispatches `.github/workflows/release-branch.yml` on `main` with `preflight_only=true`. Its `vercel-token-preflight` job runs inside the `vercel-production` environment, calls `GET https://api.vercel.com/v2/user` with `VERCEL_TOKEN` (never echoing the token), and when `VERCEL_PREBUILT_PROJECTS_JSON` is configured also verifies read access to the `app` project under the configured team (`GET /v6/deployments?projectId=...&teamId=...&limit=1`). If `VERCEL_TOKEN` is missing, expired, wrong-scoped, or rejected by Vercel, the release fails immediately before any backend deploy or DB migration runs. Manual runs of `release-branch.yml` also pass through `vercel-token-preflight` before moving `release`.

## `VERCEL_TOKEN` creation and rotation (coordinator, with the owner's approval)

**Never copy a `vercel` CLI OAuth token from `auth.json` into `VERCEL_TOKEN`.** CLI OAuth tokens minted by `vercel login` expire after roughly 8 to 10 hours and fail `deploy-vercel-prebuilt.yml` with `HTTP 403` (`"invalidToken": true`).

Use a dedicated, long-lived, team-scoped Vercel Access Token for CI. Because creating and updating secrets is a credential step, a worker never runs these commands directly ([contributing](../contributing.md#production-secret-and-credential-steps)); the coordinator executes them only after the owner approves in chat.

1. Sign in to Vercel (owner one-time sign-in if needed) and open [https://vercel.com/account/settings/tokens](https://vercel.com/account/settings/tokens).
2. Create a new Access Token:
   - **Name:** `ludy-ci-prebuilt-deploy-YYYY-MM`
   - **Scope:** select the team that owns the `web` and `app` Vercel projects (never a broader personal scope than needed)
   - **Expiration:** `1 year`
3. Copy the token once and store it as the `VERCEL_TOKEN` environment secret in **both** GitHub Environments:
   - `vercel-beta` (used by `dev` preview deploys)
   - `vercel-production` (used by `main` and `release` Production deploys and the release pre-flight check)
4. Verify the new token is accepted by Vercel (`GET https://api.vercel.com/v2/user` returns HTTP `200`, never logging the token), and record its creation date, expiry date, and renewal reminder date (30 days before expiry) in the table below via a PR.
5. Re-run the latest failed `deploy-vercel-prebuilt.yml` run on `dev` (or dispatch it on `dev` with `apps=all`, `build_only=false`, `force=true`) and confirm both `web` and `app` deploy cleanly.

### Token expiry log

| Environment(s) | Token name | Scope | Rotated / Created (UTC) | Expires (UTC) | Renew by (UTC) | Notes |
|---|---|---|---|---|---|---|
| `vercel-production`, `vercel-beta` | `ludy-ci-prebuilt-2026-12` (Classic Personal Access Token) | `MetaDOS` | `2026-12-25` | `2027-12-25` | `2027-12-11` (calendar reminder 14 days prior) | Rotated under [#12650](https://github.com/DOS/Ludy/issues/12650). Verified green: `deploy-vercel-prebuilt.yml` on `dev` (`#51740334007`), `main` (`#51783176065`), `release` (`#51786756275`), and `deploy.yml` pre-flight check passed on `v0.3.98` and `v0.3.99`. |

## Roll back

Set `VERCEL_PREBUILT_BETA_ENABLED` and `VERCEL_PREBUILT_PROD_ENABLED` to `false` (and turn Vercel's Git builds back on if step 8 ran). A bad deploy is rolled back in Vercel by promoting the previous deployment.
