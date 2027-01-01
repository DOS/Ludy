<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: the web app and the API on two origins

By default Ludy serves its web app and its API from one origin (`docker compose up`: the kernel answers `/api` and serves the app's files). A hosted deployment can split them: the app is built as static files and served from a static host (Vercel) at `app.<domain>`, and the API runs on its own host at `api.<domain>`. The browser then calls the API directly. Issue #2261, [plan Decision 22](../plan/crove-os-kernel.md). This runbook is the generic mechanics, for any operator. The steps for one operator's DNS, hosting accounts and secret store belong in that operator's private deployment layer, not here.

Nothing changes for self-host: with `APP_URL`, `CORS_ALLOWED_ORIGINS` and `VITE_API_URL` unset, every call is a same-origin path and the kernel sends no CORS header.

## The three settings

| Setting | Where | Meaning |
|---|---|---|
| `VITE_API_URL` | the app's **build** (`apps/app`) | The API's origin, such as `https://api.example.com`. Unset or empty: calls stay same-origin. Anything but an http(s) origin stops the app at load. |
| `CORS_ALLOWED_ORIGINS` | the API | The exact origins whose pages may call the API from a browser: the app's origin. Never `*`; https only (http for `localhost`); no path or trailing slash; at most 10. Unset: no CORS header at all. |
| `APP_URL` | the API and the worker | Where people open the app: an origin only (no path, query or trailing slash). It must be listed in `CORS_ALLOWED_ORIGINS` when it is another origin than `PUBLIC_URL` (the API refuses to start otherwise). Unset: `PUBLIC_URL`. |

Credentials are bearer tokens in the `Authorization` header, and the invalidation stream opens with a one-time ticket in its address. No cookie is set or read, so no `SameSite` setting is involved, and the API never sends `Access-Control-Allow-Credentials`. An origin off the list gets no CORS header, so the browser refuses to hand it any answer; a preflight (`OPTIONS`) from it ends with an empty `204`. The API answers preflights before the rate limit and the session check, since a preflight carries no token.

## Which link uses which address

The rule: a link that opens a screen of the app uses `APP_URL`; what the API itself serves uses `PUBLIC_URL`.

| Link | Address |
|---|---|
| Invite, notification, digest, report and booking mail; chat alerts; events in calendar feeds | `APP_URL` |
| The OAuth return addresses of channels, ads, calendars and meeting platforms (`/channels/oauth/<provider>/callback`, `/calendar/oauth/<provider>/callback`, `/meetings/oauth/<platform>/callback`) are **pages of the app**: register them at the provider under `APP_URL` | `APP_URL` |
| Supabase Auth's site URL and redirect allow list (bundled Auth: `GOTRUE_SITE_URL`, set from `APP_URL` by `docker-compose.yml`) | `APP_URL` |
| The sign-in endpoint `/auth/v1` (`PUBLIC_AUTH_URL`, else `PUBLIC_URL/auth/v1`), mail and bank-feed webhooks, `/api/inbound/email`, the status page, link-in-bio pages (`/b/<slug>`), calendar feed files (`/cal/<file>`), Social short links (`/l/<code>`) | `PUBLIC_URL` |
| The bucket's CORS rule for presigned transfers (`S3_PRESIGNED_URLS=true`) | the **app's** origin: browsers upload from there. When the Ludy browser extension uploads meeting media via presigned URL, the request comes from its `chrome-extension://<id>` origin, so allow that origin too (see [apps/extension/README.md](../../apps/extension/README.md)) |

## The release ships both together

The app and the API must be the same build, or a bundle may call a route its API does not have yet.

- **The app builds from a release, never from a plain merge to `main`.** The static host's Production Branch is `release`. The workflow `.github/workflows/release-branch.yml` points `release` at a tag `v*` that is on a commit of `main` and has green CI. As a second guard, `apps/app/vercel.json` runs `tools/vercel/ignore-build.mjs`, which skips a Production build of any other branch. Pushing a tag alone does not move `release` ahead of the API: `.github/workflows/deploy.yml` dispatches `release-branch.yml` on `main` only after the `pilot` deploy (and its smoke test) succeeds, waits for it to finish, and checks that `release` points at the deployed tag commit.
- **Build identification and stale-chunk reload:** The bundle carries its commit (`VITE_BUILD`, else Vercel's `VERCEL_GIT_COMMIT_SHA` on a Production build; a Preview carries none) and displays it in Settings > About; the API reports its own on `GET /version` (`LUDY_BUILD`, the release commit). Periodic `/version` polling and the reload banner were removed (#14198): HTML routes return `Cache-Control: no-cache, no-store, must-revalidate` so a normal refresh loads the latest bundle, and a failed lazy chunk load triggers a bounded silent reload (boot and `AppErrorPage` share the 30-second `ludy-boot-chunk-reload` guard in `sessionStorage`, and TanStack's `lazyRouteComponent` may perform its own one-time reload first under `tanstack_router_reload:<message>`). Already-open tabs are no longer notified of an app/API build mismatch.
- **Order of a release:** roll the API and the worker first (worker before API, as in [deploy.md](deploy.md)) and check them, then `.github/workflows/deploy.yml` runs `release-branch` automatically with the same tag so the app is deployed (failing the deploy run if `release-branch` fails or `release` does not point at the tag commit). When `VERCEL_PREBUILT_PROD_ENABLED=true` and `release-branch.yml` pushes with `GITHUB_TOKEN` (no GitHub App configured), `release-branch.yml` explicitly dispatches `.github/workflows/deploy-vercel-prebuilt.yml` on `release` (`apps=app`, `build_only=false`, `force=true`), waits for it to finish, links the run in its summary, and fails if the deploy fails or times out; when the GitHub App token is configured, its push triggers `deploy-vercel-prebuilt.yml` directly so no duplicate dispatch runs. Set `DEPLOY_APP_URL` on the `pilot` GitHub environment (for example `https://app.example.com`) so `deploy.yml`'s `Sync release branch` job verifies the served bundle's `VITE_BUILD` against `/version` after `release-branch` finishes and fails on drift (leaving `DEPLOY_APP_URL` unset skips this live verification with a notice). A tab open during rollout keeps running its loaded bundle until the user refreshes or hits a stale lazy chunk (which triggers a bounded silent reload). **A rollback moves both back:** roll the API back (`deploy.yml` action `rollback`), then run `release-branch` by hand (`gh workflow run release-branch.yml --ref main -f tag=vX.Y.Z`) with the earlier tag (or re-deploy that earlier `v*` tag directly with `action=deploy`, which moves `release` automatically); `release-branch` also redeploys the web app for that earlier tag.
- **Protect the pointer.** Create the GitHub environment `release` and restrict deployment branches and tags to `main` only (the workflow runs only from `main` and uses that environment), so workflow edits on feature or pull-request branches can never reach its secret or move `release`. Limit who may create `v*` tags to maintainers.
  - **Why `GITHUB_TOKEN` fails on workflow diffs:** GitHub blocks the default `github-actions[bot]` `GITHUB_TOKEN` from requesting `workflows: write`. Whenever the commit range between the previous `release` target and the new `main` tag adds or changes any file under `.github/workflows/*`, GitHub rejects the force-push (`without workflows permission`).
  - **Dedicated single-repo GitHub App:** To push `release` across `.github/workflows/*` changes with least privilege:
    1. Create a dedicated GitHub App in the repository owner's account or organization with repository permissions **`Contents: Read and write`** and **`Workflows: Read and write`** ONLY (no other repository or organization permissions), and install it **only on this repository**.
    2. Store `RELEASE_BRANCH_APP_CLIENT_ID` (environment variable) and `RELEASE_BRANCH_APP_PRIVATE_KEY` (environment secret) in the GitHub **`release` environment ONLY** (never at repository or organization level).
    3. Keep the `release` environment's deployment branches/tags restricted to `main` only, and do **not** grant the App bypass privileges on `main`'s branch protection or rulesets, or on the `v*` tag ruleset.
    4. Allow this App (and `github-actions[bot]` if keeping the fallback) to force-push `refs/heads/release` in the `release` branch ruleset.
  - **Fallback behavior:** If both `RELEASE_BRANCH_APP_CLIENT_ID` and `RELEASE_BRANCH_APP_PRIVATE_KEY` are unset, `release-branch.yml` falls back to `GITHUB_TOKEN` (which works for releases whose commit range touches no `.github/workflows/*` files, and fails with setup instructions if a workflow diff is present). Because pushes made with `GITHUB_TOKEN` do not trigger `on: push` workflows, `release-branch.yml` explicitly dispatches and awaits `deploy-vercel-prebuilt.yml` on `release` when `VERCEL_PREBUILT_PROD_ENABLED=true`. Setting only one of the two App credentials fails the run before minting or pushing.

## The static host: `apps/app/vercel.json` and the build environment

The repository names no deployment's address. Set these in the static host's project environment (Vercel: Project Settings, Environment Variables, for Production); they are public addresses baked into the bundle, never secrets:

| Variable | Meaning |
|---|---|
| `VITE_API_URL` | The API's origin (required for a split; unset builds the same-origin app). |
| `VITE_AUTH_URL` | Supabase Auth's URL when it is not the API's (its origin is allowed in the policy below). Default: the API's origin. |
| `VITE_HOSTED_LOGIN_ORIGIN` | The origin of the identity provider's hosted login token endpoint (`AUTH_HOSTED_LOGIN_TOKEN_URL`, [the contract](../contracts/hosted-login.md)), which the browser calls; its CORS rule must allow the app's origin. |
| `VITE_STORAGE_ORIGIN` | The bucket's public origin (`S3_PUBLIC_ENDPOINT`) when files go to and from it by presigned URL. R2 and any `S3_PRESIGNED_URLS=false` setup need none. The bucket's CORS rule must allow the app's origin. |
| `VITE_TURNSTILE` | `true` when the booking page shows Cloudflare Turnstile (`TURNSTILE_SITE_KEY`). |
| `VITE_GOOGLE_PICKER` | `true` when the API has `MEETINGS_GOOGLE_PICKER_API_KEY` and `MEETINGS_GOOGLE_PICKER_APP_ID` (Google Picker for Meet audio, #3174). The page's meta policy is baked at build time: set it together with the API's two values, or the button shows and Google's scripts are blocked. |

- **The Content-Security-Policy is built from them.** `apps/app/vite-csp.ts` adds a `<meta http-equiv="Content-Security-Policy">` to the built page (default-src, script-src, style-src, img-src, connect-src with the API, Auth and bucket origins, frame-src and the Trusted Types allowlist); with `VITE_API_URL` unset it adds nothing and the kernel's own header governs. The origin-free directives (`frame-ancestors`, `object-src`, `base-uri`, `form-action`, `require-trusted-types-for`) are a header in `apps/app/vercel.json`, which a `<meta>` policy cannot carry. A browser applies both; `tools/test/vercel-split.test.ts` keeps the two together equal to the policy the kernel sends for the same origins.
- **Previews.** A Preview deployment calls whatever `VITE_API_URL` its environment holds. Leave it unset for Previews (they then call their own origin, where no API answers) or point it at a non-production API that lists the Preview's origin in `CORS_ALLOWED_ORIGINS`; the production API refuses an origin it does not list, so a Preview cannot use it.
- The other headers are those the kernel sends with the app: `Referrer-Policy: no-referrer`, `X-Content-Type-Options`, `X-Frame-Options` and `Strict-Transport-Security`.
- Every path but `/assets/*` and `/favicon.svg` is rewritten to `index.html`, as the kernel does for deep links.
- **Authorization codes in the host's logs.** A provider's OAuth return address is a page of the app, so the one-time `code` in its query string reaches the static host and appears in its access logs (and nowhere in the API's). The code is single-use and expires within minutes, and the app posts it to the API at once; keep the host's log retention short and its log access to the operator.

## Behind a cloud load balancer

- **`TRUSTED_PROXY_HOPS`** counts the proxies that append to `X-Forwarded-For`. Behind Google's external Application Load Balancer, Cloud Run sees two (the balancer and Google's front end), so set `2`; with `1` or `0` every client shares one address, and so one rate-limit and email budget ([pilot-readiness.md](pilot-readiness.md)). `pnpm pilot:check --url` shows the effect on a real request.
- **`LUDY_API_REPLICAS`** (integer `1..100`, default `1`) sets how many API replicas share traffic behind the load balancer. Each in-process `DraftBudget` (AI drafts, summaries, translations, asks, briefs and coworker suggestions) sizes its per-user and per-org per-minute budgets by `1 / LUDY_API_REPLICAS` (`Math.max(1, Math.floor(limit / LUDY_API_REPLICAS))`), keeping per-minute draft caps from multiplying across replicas without extra DB round-trips or cross-replica lease locks. Because each replica keeps a floor of 1 call per minute, when `LUDY_API_REPLICAS` exceeds a bucket's single-replica limit (for example 10 replicas on a 6/user/min bucket), aggregate throughput across all replicas can reach up to `LUDY_API_REPLICAS` calls per minute. The 1-in-flight concurrency lock also remains per replica, and hard AI spend limits remain enforced cross-replica in Postgres `AiMeter` (`meter.admit`).
- **`APP_URL` goes to every process that builds a link: the API and the worker** (mail and chat alerts are sent by the worker). `CORS_ALLOWED_ORIGINS` is the API's alone.
- **Protection rules must still let the workflow push.** The branch rule or ruleset on `release` must allow the dedicated release-branch GitHub App (and `github-actions[bot]` for fallback / non-workflow releases) to force-push `refs/heads/release`, without giving that App bypass privileges on `main`'s branch protection or rulesets, or on the `v*` tag ruleset. The tag rule on `v*` must limit who creates tags without blocking the maintainers who run the release. After setting both, run `release-branch` once and check that `release` moved.

## Checks

- `pnpm pilot:check` (with the API's `.env`) fails a split with no matching CORS entry, a wildcard, a path, a non-https `APP_URL`, or a list that names an origin the app does not serve from. With `--url https://api.<domain>` it also sends two preflights as a browser would: one from the app's origin (must be answered with that origin) and one from a stranger (must get no CORS header).
- Open the app, sign in, open a screen, upload a file and watch the live updates: the network tab shows no CORS error, `/api/stream` stays open.
- Tag a release and check the bar: with the API on a newer build than the page, the page shows "reload".
