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
4. GitHub environments `vercel-beta` (branch `dev`) and `vercel-production` (branches `main` and `release`, with required reviewers), each with the secret `VERCEL_TOKEN`. The `release` branch must be protected against direct pushes. The team and project ids in `VERCEL_PREBUILT_PROJECTS_JSON` show in the public run logs; they are not secrets.
5. Dry run: run the workflow by hand on `dev` with `build_only` on and both apps; both builds must pass.
6. Beta: set `VERCEL_PREBUILT_BETA_ENABLED=true`, push to `dev`, check the deploy summary and the preview.
7. Production (owner's approval in the coordinator's chat): set `VERCEL_PREBUILT_PROD_ENABLED=true`, and set `DEPLOY_APP_URL` (for example `https://app.<domain>`) on the `pilot` GitHub environment so `deploy.yml` verifies the served bundle's `VITE_BUILD` against `/version` after `release-branch.yml` finishes instead of skipping that check. Check the landing page after the next push to `main` and the app (its `/version` reload check included) after the next release.
8. Only after 6 and 7 pass: turn off Vercel's Git builds (`git.deploymentEnabled` in `apps/web/vercel.json` and `apps/app/vercel.json`) in a separate PR, so a push is not built twice.

## Roll back

Set `VERCEL_PREBUILT_BETA_ENABLED` and `VERCEL_PREBUILT_PROD_ENABLED` to `false` (and turn Vercel's Git builds back on if step 8 ran). A bad deploy is rolled back in Vercel by promoting the previous deployment.
