<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: unified public org subdomains (`<orgSlug>.ludy.vn` / `.so`)

Operational runbook for issue [#13922](https://github.com/DOS/Ludy/issues/13922) (`Step 2`). Design reference: [public-org-subdomain.md](../plan/public-org-subdomain.md). Builds on [split-app-api.md](split-app-api.md), [deploy.md](deploy.md), and [vercel-prebuilt.md](vercel-prebuilt.md).

Self-hosted `docker compose up` deployments leave `PUBLIC_SUBDOMAIN_BASE`, `PUBLIC_SUBDOMAIN_ALIASES`, `VITE_PUBLIC_SUBDOMAIN_BASE`, and `VITE_PUBLIC_SUBDOMAIN_MAP` unset. With those unset, every existing `/-/...` and `/careers/<orgSlug>` path keeps working with zero wildcard DNS, zero Cloudflare Workers, and zero DOS Cloud dependencies.

## 1. Pre-deploy collision check SQL (mandatory before migration)

Before deploying `20270614070000_ludy_kernel_reserve_subdomain_slugs.sql` (which adds the 9 newly reserved slugs to `ludy_kernel.is_reserved_org_slug`), run this read-only query against the target database to find and classify any conflicting rows:

```sql
SELECT
  t.org_id,
  t.slug,
  t.status,
  EXISTS (
    SELECT 1
    FROM ludy_kernel.org_external_link l
    WHERE l.org_id = t.org_id
  ) AS is_externally_synced
FROM ludy_kernel.tenant t
WHERE pg_catalog.lower(pg_catalog.btrim(t.slug)) IN (
  'beta', 'beta-api', 'beta-app', 'billing', 'cdn', 'cloud', 'dev', 'mail', 'preview', 'staging', 'test', 'ws'
)
ORDER BY t.status, t.slug;
```

Handle each classification before proceeding:

- **Zero rows:** proceed to deploy the migration.
- **`status = 'active'` and `is_externally_synced = false`:** notify the org owner and rename the slug via `kernel.org.rename_slug` before updating or re-provisioning that org.
- **`status <> 'active'` (closed/inactive):** `tenant_slug_guard` fires only on `INSERT` or `UPDATE OF slug`; `kernel.org.rename_slug` refuses non-active orgs (`ORG_CLOSED`). Record the row and leave it untouched unless the org is reactivated (in which case rename it before reactivation).
- **`is_externally_synced = true`:** **STOP.** `assertOrgSlugMutable` rejects `kernel.org.rename_slug` with `EXTERNAL_ORG_SLUG_LOCKED`. Escalate to owner JOY and the Platform PO for an approved exception or coordinated external-slug migration plan before enabling subdomain routing for that label.

The paired migration `20270614080000_ludy_projects_roadmap_default_board.sql` adds the default-board resolver used by `/roadmap` (sentinel `-`). Both migrations are already on `dev` from Step 1 (PR `#13935`). The follow-up migration `20270614100000_ludy_kernel_reserve_beta_preview_slugs.sql` (`#13954`) reserves `beta-api`, `beta-app`, and `preview` in `RESERVED_ORG_SLUGS`, `apps/desktop/src/workspace-window.ts`, and `ludy_kernel.is_reserved_org_slug`.

## 2. Environment variables

All four variables are optional public DNS suffixes or origins (never secrets).

| Variable | Where | Default | Example |
| --- | --- | --- | --- |
| `PUBLIC_SUBDOMAIN_BASE` | API (`apps/kernel`) | Unset (disabled) | `ludy.vn` |
| `PUBLIC_SUBDOMAIN_ALIASES` | API (`apps/kernel`) | Empty | `ludy.so` |
| `VITE_PUBLIC_SUBDOMAIN_BASE` | Web build (`apps/app`) | Unset (fallback to `/-/...`) | `ludy.vn` |
| `VITE_PUBLIC_SUBDOMAIN_MAP` | Web build (`apps/app`) | Empty | `https://app.ludy.vn=ludy.vn,https://app.ludy.so=ludy.so` |

Notes:
- `PUBLIC_SUBDOMAIN_BASE` and `VITE_PUBLIC_SUBDOMAIN_BASE` accept a bare DNS suffix only (no scheme, leading/trailing dot, path, port, or wildcard).
- `PUBLIC_SUBDOMAIN_ALIASES` requires `PUBLIC_SUBDOMAIN_BASE` to be set.
- `VITE_PUBLIC_SUBDOMAIN_MAP` pairs exact `http(s)` app origins with a bare DNS suffix (`<appOrigin>=<subdomainBase>`). List the **single canonical `<appOrigin>=<subdomainBase>` pair per environment** (for example production: `https://app.ludy.vn=ludy.vn`, beta: `https://beta-app.ludy.vn=ludy.vn`), because `resolveAppOriginForOrgSubdomain()` reverse-maps the active subdomain suffix to the first matching `<appOrigin>` for `/sign` handoff. When a single multi-domain production build serves multiple domains (for example `app.ludy.vn` and `app.ludy.so`), each distinct subdomain base gets its own single canonical app origin (`https://app.ludy.vn=ludy.vn,https://app.ludy.so=ludy.so`). Unmapped origins fall back to `VITE_PUBLIC_SUBDOMAIN_BASE`, and when both are unset every share-link helper falls back to `<origin><fallbackPath>`.
- When the browser runs on a valid configured org subdomain (`<orgSlug>.<base>`):
  - `resolveApiBase()` in `apps/app/src/lib/api-base.ts` returns `''` (same-origin) even when `VITE_API_URL` is set, so `/api/config` and the 5 public API prefixes route through the Worker without cross-origin CORS failures.
  - `createPublicSubdomainRewrite()` in `apps/app/src/lib/public-portal-url.ts` (wired into `createRouter` in `apps/app/src/router.tsx`) maps pretty paths (`/roadmap/<board>`, `/book/<type>`, `/careers`, `/help`, `/help/<article>`, `/sign`) to internal SPA routes on input and back on output, preserving query strings and `#` fragments. `/sign` is rewritten only when `VITE_PUBLIC_SUBDOMAIN_MAP` lists the matching `<appOrigin>=<subdomainBase>` pair so `sign-public-hub.tsx` hands started signing ceremonies off to `https://<appOrigin>/-/sign#<token>` (where `/api/sign/{view,pdf,submit}` live; `/api/sign/view` and `/api/sign/submit` return `hasCountersigner` and `countersignerRoleLabel` after passcode/OTP gates so cross-origin post-sign receipts do not rely on `sessionStorage`, `#13954`).
  - `loadSourceCatalog()` in `apps/app/src/i18n/catalog-source.browser.ts` maps pretty subdomain pathnames via `resolveSubdomainInternalPathname()` before calling `initialChunksForPath()` so public pages stay on lightweight public locale chunks instead of loading `core`.
- For GitHub prebuilt Vercel deploys, update `VERCEL_PUBLIC_ENV_PROD_JSON` (and `VERCEL_PUBLIC_ENV_BETA_JSON` if testing on beta, using `"https://beta-app.ludy.vn=ludy.vn"` as the single canonical entry in `VITE_PUBLIC_SUBDOMAIN_MAP`) per [vercel-prebuilt.md](vercel-prebuilt.md).

## 3. Cloudflare wildcard DNS and Worker edge routing contract

The edge Worker lives in the private Ludy Cloud / infrastructure layer (never in this AGPL repo) and routes only customer org subdomains (`*.ludy.vn`, `*.ludy.so`). Existing `app.*`, `api.*`, `www.*`, and other reserved hosts keep routing directly as today and must bypass the Worker.

### 3.1 DNS, SSL, and reserved-host exclusions

1. Add proxied wildcard DNS records (orange cloud) in Cloudflare:
   - `*.ludy.vn` (pointed at the Worker / placeholder `AAAA 100::` when bound by Worker route).
   - `*.ludy.so` (same pattern).
2. Confirm Universal SSL covers `*.ludy.vn` and `*.ludy.so` (single-label wildcard; nested subdomains such as `a.b.ludy.vn` are not supported and must be rejected).
3. Exclude all system/reserved and live non-tenant hosts so they bypass the org-subdomain Worker completely (including `app.*`, `api.*`, `beta-app.*`, `beta-api.*`, `preview.*`, `www.*`, `status.*`, `docs.*`, `mail.*`, `beta.*`, `staging.*`, `dev.*`, `cdn.*`, `assets.*`, `static.*`, `auth.*`, `mcp.*`, `ws.*`, `billing.*`, `cloud.*`, `admin.*`, `support.*`, `test.*`, and `help.*`).

### 3.2 Mandatory Worker request-handling rules

Reuse `parseOrgSubdomainHost` and `mapOrgSubdomainPath` from `@ludy/kernel-contract` (or mirror them exactly):

1. **Authoritative host only:** Parse `new URL(request.url).hostname.toLowerCase()`. Never trust client-supplied `x-forwarded-host`, `forwarded`, or custom `x-ludy-org` headers. Strip any incoming `x-forwarded-host`, `forwarded`, and `x-ludy-org` headers before forwarding upstream.
2. **Strict single-label validation:** Reject nested subdomains (`a.b.ludy.vn`), punycode / double hyphens (`--` / `xn--`), ports, whitespace, control/format characters, trailing dots, and reserved slugs in `RESERVED_ORG_SLUGS`. Return opaque `404` on failure.
3. **Host-slug / path-slug binding on public API routes:** Proxy only `/api/config` (exact match) and the 5 allowlisted org-bound public `/api/*` prefixes, enforcing `hostSlug === pathSlug` (reject any mismatch with opaque `404`):
   - `/api/projects/public-roadmap/<orgSlug>/<boardSlug>` (plus `otp/request`, `otp/verify`, `ideas`, `votes` on concrete board slugs only). **Method guard:** explicitly enforce `request.method === 'GET' || request.method === 'HEAD'` for the default-board sentinel `/api/projects/public-roadmap/<orgSlug>/-`, because `mapOrgSubdomainPath` does not inspect the HTTP method.
   - `/api/booking/<orgSlug>/<type>`
   - `/api/hr/careers/<orgSlug>` (and `/<uuid>/apply`; allow 10 MB CV multipart upload bodies)
   - `/api/help-center/<orgSlug>` (and `/inquiry`, `/articles/<articleSlug>`, `/articles/<articleSlug>/vote`)
   - `/api/sign/public-hub/<orgSlug>`
4. **Same-build HTML + asset invariant (critical):** Vite hashes filenames by content in `apps/app/vite.config.ts` (`/assets/h/*`). **Never** serve HTML from one build (for example the kernel Docker image built without `VITE_API_URL`) alongside `/assets/*` from a different build (for example Vercel built with `VITE_API_URL` and `VITE_BUILD`), or browsers will hit 404 JS chunks and render a blank screen. Use one of these two consistent topologies:
   - **Recommended (Option 1 - single build on `PUBLIC_URL`):** Ensure `config.WEB_DIST` on `PUBLIC_URL` is populated from the **exact** release build (`apps/app/dist`), and have the Worker proxy **both** portal HTML and `/assets/*` + `/favicon.svg` from `PUBLIC_URL` (reusing the kernel's native per-request CSP and `302` handlers). Note that `apps/kernel/src/http.ts` mounts the HTML/embed handler only when `existsSync(config.WEB_DIST)` is true.
   - **Alternative (Option 2 - Vercel HTML + assets + kernel policy check):** Proxy both HTML and `/assets/*` + `/favicon.svg` from `APP_URL` (Vercel), **only after** validating org/portal existence and (for `?embed=1`) reading the kernel's validated CSP `frame-ancestors` directive from `PUBLIC_URL` (requiring `WEB_DIST` on `PUBLIC_URL` if calling the kernel HTML route, or a dedicated header check). Apply the validated CSP + `Cross-Origin-Resource-Policy: cross-origin` and remove `X-Frame-Options` only when validated `frame-ancestors https://...` is present.
5. **Existence check before returning HTTP `200` HTML:** Well-formed but non-existent, inactive, disabled, or unentitled org slugs still pass `parseOrgSubdomainHost` and `mapOrgSubdomainPath`. Never blindly return Vercel's SPA `index.html` (`200 OK`). Before returning HTML for `/roadmap/<boardSlug>`, `/book/<type>`, `/careers`, `/help`, `/help/<articleSlug>`, or `/sign`, confirm the matching public kernel endpoint returns `2xx` (return opaque `404` on kernel `404`, and return opaque `404` for `/`, `/bio` deferred until org-scoped, `/login`, `/settings`, `/api/rpc`, `/auth/v1/*`, `/mcp`, and `/o/*`).
6. **`/roadmap` default-board `302` redirect (both embed and non-embed):** Because `apps/app/src/router.tsx` only registers `/-/roadmap/$orgSlug/$boardSlug` (no route without `$boardSlug`), **all** `GET` and `HEAD` requests to `/roadmap` and `/roadmap/` (whether `?embed=1` is present or not) MUST be forwarded to the kernel (`PUBLIC_URL` with `WEB_DIST` populated, target `/-/roadmap/<orgSlug>[?<query>]`) with `redirect: 'manual'`:
   - On upstream `404`: return opaque `404`.
   - On upstream `302`: strictly validate `Location` against `^/-/roadmap/<encodedHostSlug>/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\?.*)?$` (never forward external origins or `//` prefixes). When valid, rewrite `Location` to `/roadmap/<boardSlug>[?<query>]` (preserving query params such as `?embed=1`). When invalid, fail closed with opaque `404`.
7. **Dynamic `?embed=1` CSP and `Cross-Origin-Resource-Policy`:** Static `apps/app/vercel.json` emits `frame-ancestors 'none'` and `X-Frame-Options: DENY`. For `?embed=1` on `/roadmap`, `/roadmap/<boardSlug>`, `/help`, and `/help/<articleSlug>`:
   - Forward the kernel's `Content-Security-Policy` header.
   - **Only** when the kernel's CSP contains a validated `frame-ancestors https://...` directive, drop `X-Frame-Options` **and** forward `Cross-Origin-Resource-Policy: cross-origin` (matching `apps/kernel/src/http.ts`).
   - Otherwise (non-embed requests, empty allowlist, or `frame-ancestors 'none'`), keep `frame-ancestors 'none'`, `X-Frame-Options: DENY`, and `Cross-Origin-Resource-Policy: same-site`.
8. **Security headers and `X-Robots-Tag`:** Preserve `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`. Note that `apps/kernel/src/http.ts` emits `X-Robots-Tag: noindex, nofollow` on `/roadmap` 404 and `?embed=1` Help Center (plus portal/intake/note/wiki/interview/review); set `X-Robots-Tag: noindex, nofollow` explicitly in the Worker on all org-subdomain responses if blanket `noindex` is desired.
9. **Client IP preservation (`TRUSTED_PROXY_HOPS`):** Because `apps/kernel/src/http.ts` keys public rate limits (OTP, inquiry, bookings, careers) on `clientIp(c, config.TRUSTED_PROXY_HOPS)`, forward the verified client IP chain matching your upstream load balancer hop count (`TRUSTED_PROXY_HOPS`) and sanitize/overwrite untrusted client-supplied proxy headers at the edge so callers cannot spoof IPs or collapse every user onto one Worker IP.
10. **Host-only cookies:** Never rewrite or add a `Domain=` attribute on `Set-Cookie`. Workspace sessions stay origin-scoped on `app.ludy.vn` / `app.ludy.so` (`localStorage` / `sessionStorage`) and are never sent to `<orgSlug>.ludy.vn`.

## 4. Production rollout and rollback (owner-approved steps only)

Per `AGENTS.md`, Production, DNS, secret, and credential steps are executed by the coordinator using **only** the exact step list approved by owner JOY in chat, stopping on the first failure.

### 4.1 Rollout sequence

1. **Pre-deploy SQL collision check (read-only):**
   Run the Section 1 query via `psql` against the target database before applying `20270614070000_ludy_kernel_reserve_subdomain_slugs.sql` and `20270614100000_ludy_kernel_reserve_beta_preview_slugs.sql`. Stop if any `is_externally_synced = true` row matches.
2. **Backend deploy (with subdomain env, UI still on `/-/...`):**
   - Set on the API runtime (Cloud Run service or container env, per [deploy.md](deploy.md)):
     ```env
     PUBLIC_SUBDOMAIN_BASE=ludy.vn
     PUBLIC_SUBDOMAIN_ALIASES=ludy.so
     ```
   - Ensure `WEB_DIST` is populated from the matching release build if using Option 1 or kernel `/roadmap` redirects.
   - Deploy the approved `v*` tag via `.github/workflows/deploy.yml` (which runs migrations and syncs `release` via `.github/workflows/release-branch.yml` per [split-app-api.md](split-app-api.md)).
3. **Cloudflare DNS + Worker deploy:**
   - Provision proxied `*.ludy.vn` and `*.ludy.so` records and bind the org-subdomain Worker routes with Section 3.1 exclusions for all reserved hosts (`app.*`, `api.*`, etc.).
   - Verify `app.ludy.vn`, `api.ludy.vn`, `beta-app.ludy.vn`, `beta-api.ludy.vn`, `app.ludy.so`, and `api.ludy.so` still respond identically without hitting the Worker (for example `curl -fsS https://beta-api.ludy.vn/version` and `curl -I -sS https://beta-app.ludy.vn/`).
4. **Edge smoke tests (before enabling UI share-link vars):**
   Replace `<testOrg>`, `<boardSlug>`, and `<type>` with an approved live test org:
   ```bash
   # Default-board redirect (expect 302 with Location: /roadmap/<boardSlug>?embed=1)
   curl -i -sS --max-redirs 0 "https://<testOrg>.ludy.vn/roadmap?embed=1"

   # Non-embed default-board redirect (expect 302 with Location: /roadmap/<boardSlug>)
   curl -i -sS --max-redirs 0 "https://<testOrg>.ludy.vn/roadmap"

   # Public pages return 200; unknown org returns opaque 404
   curl -i -sS "https://<testOrg>.ludy.vn/help" | head -n 20
   curl -i -sS "https://<testOrg>.ludy.vn/careers" | head -n 20
   curl -i -sS "https://<testOrg>.ludy.vn/book/<type>" | head -n 20
   curl -o /dev/null -sS -w "%{http_code}\n" "https://nonexistent-org-check.ludy.vn/help" # expect 404

   # Blocked paths & cross-org API binding (expect 404)
   for p in /login /settings /api/rpc /auth/v1/user /mcp /bio; do
     echo "$p -> $(curl -o /dev/null -sS -w '%{http_code}' "https://<testOrg>.ludy.vn${p}")"
   done
   curl -o /dev/null -sS -w "%{http_code}\n" "https://<testOrg>.ludy.vn/api/projects/public-roadmap/<otherOrg>/<boardSlug>" # expect 404
   ```
   Repeat for `ludy.so` when dual-domain is enabled.
5. **Enable UI share-link build variables (new `release` build):**
   - Update `VERCEL_PUBLIC_ENV_PROD_JSON` (per [vercel-prebuilt.md](vercel-prebuilt.md)) to add to the `app` object (keeping `VITE_API_URL` and `VITE_API_URL_ALIASES` unchanged; list the single canonical `<appOrigin>=<subdomainBase>` per environment, e.g. prod `https://app.ludy.vn=ludy.vn`, beta `https://beta-app.ludy.vn=ludy.vn`):
     ```json
     "VITE_PUBLIC_SUBDOMAIN_BASE": "ludy.vn",
     "VITE_PUBLIC_SUBDOMAIN_MAP": "https://app.ludy.vn=ludy.vn,https://app.ludy.so=ludy.so"
     ```
   - Re-run `.github/workflows/deploy-vercel-prebuilt.yml` on `release` (with `apps=app`, `build_only=false`, `force=true`) so the served bundle includes the new build-time vars.
   - Verify the deployed bundle: open DevTools on `https://app.ludy.vn`, check a Roadmap/Bookings/Careers/Help Center copy-link output starts with `https://<orgSlug>.ludy.vn/`, and confirm `curl -fsS https://api.ludy.vn/version` matches the bundle's `VITE_BUILD`.

### 4.2 Rollback steps

1. **Revert UI share links immediately (zero data loss):** remove `VITE_PUBLIC_SUBDOMAIN_BASE` and `VITE_PUBLIC_SUBDOMAIN_MAP` from `VERCEL_PUBLIC_ENV_PROD_JSON` and re-run `.github/workflows/deploy-vercel-prebuilt.yml` on `release` (`apps=app`, `build_only=false`, `force=true`). All newly copied share links revert to `<origin>/-/...` and `/careers/<orgSlug>` (embed snippets revert to `PUBLIC_URL/-/...`). Under **Option 2** (Worker serving HTML from Vercel), removing these vars also disables `createPublicSubdomainRewrite()` on already-distributed `<orgSlug>.<base>` links even while the Worker remains active; to keep existing links working, either keep a rewrite-capable bundle live or replace the Worker route with explicit redirects first (`?embed=1` must redirect to `PUBLIC_URL/-/...`, never `app.<base>`, because Vercel sends `X-Frame-Options: DENY`).
2. **Pause edge routing (breaks distributed subdomain links):** disabling the org-subdomain Worker routes in Cloudflare immediately breaks any already-distributed `https://<orgSlug>.<base>/...` links (returning DNS/origin errors instead of portal pages). Default rollback therefore stops at step 1 unless the Worker route is replaced with a redirect rule sending non-embed `<orgSlug>.<base>` portal paths to `https://app.<base>/-/...` (and `/careers/<orgSlug>`) and `?embed=1` requests to `PUBLIC_URL/-/...`. Existing `https://app.ludy.vn/-/...` links keep working untouched.
3. **Disable kernel config (optional):** remove `PUBLIC_SUBDOMAIN_BASE` and `PUBLIC_SUBDOMAIN_ALIASES` from the API env and roll the API deployment (no migration rollback required; reserved slugs remain safely enforced).

## 5. Live QA checklist

Run against a real test org after rollout (record screenshots/evidence before marking `#13922` done):

- [ ] **Responsive Light/Dark UX (`1440px` and `375px`):** Open `/roadmap`, `/roadmap/<boardSlug>`, `/book/<type>`, `/careers`, `/help`, `/help/<articleSlug>`, and `?embed=1` on both desktop (`1440px`) and phone (`375px`) in Light and Dark mode; confirm no overflow, broken hashed JS/CSS chunks, or console/CORS errors (verify Network tab shows `/api/config` and public API calls hitting the **same** `<orgSlug>.ludy.vn` origin, never `api.ludy.vn`).
- [ ] **Default-board redirect (embed and non-embed):** Confirm both `GET https://<testOrg>.ludy.vn/roadmap` and `GET https://<testOrg>.ludy.vn/roadmap?embed=1` return `302 Location: /roadmap/<defaultBoardSlug>` (preserving `?embed=1`, never `/-/roadmap/...`).
- [ ] **Embed CSP and CORP:** Confirm `?embed=1` on an org with an allowlisted parent origin returns `Content-Security-Policy: ... frame-ancestors https://...`, `Cross-Origin-Resource-Policy: cross-origin`, and omits `X-Frame-Options`; confirm non-embed and unallowlisted orgs return `frame-ancestors 'none'`, `Cross-Origin-Resource-Policy: same-site`, and `X-Frame-Options: DENY`.
- [ ] **Cookie and auth isolation:** Sign in on `https://app.ludy.vn`, then open `https://<testOrg>.ludy.vn/roadmap` in the same browser profile; verify in DevTools Network/Application that no `app.ludy.vn` auth token or cookie is sent or readable on `<testOrg>.ludy.vn`, and no `Set-Cookie` carries a `Domain=` attribute.
- [ ] **Opaque `404` on non-public, non-existent, and unsafe paths:** Verify opaque `404` on `/login`, `/settings`, `/api/rpc`, `/auth/v1/user`, `/mcp`, `/bio`, non-existent org slug, reserved slug (`billing.ludy.vn/roadmap`), and nested subdomain (`a.b.ludy.vn/roadmap`).
- [ ] **Host-spoofing, method guard, and cross-org API binding:** Send forged `X-Forwarded-Host: <orgB>.ludy.vn` and `X-Ludy-Org: <orgB>` to `https://<orgA>.ludy.vn/roadmap` (must serve `<orgA>` only); verify `POST https://<orgA>.ludy.vn/api/projects/public-roadmap/<orgA>/-/ideas` and `GET https://<orgA>.ludy.vn/api/projects/public-roadmap/<orgB>/<boardSlug>` both return opaque `404`.
- [ ] **Share-link helpers and client-side routing:** Confirm copy-link and embed-snippet buttons in Roadmap, Bookings, Careers, and Help Center output `https://<orgSlug>.<base>/...` (preserving `?embed=1` and `?deal=...`), and navigating directly to those URLs (plus clicking internal Help Center article links) keeps pretty URLs in the address bar. Verify self-host default still outputs `/-/...` and `/careers/<orgSlug>`.
- [ ] **Client IP / rate-limit check:** Confirm public API requests preserve distinct client IPs matching `TRUSTED_PROXY_HOPS` rather than collapsing onto one shared Worker address.

## 6. Phase 2 boundary: Custom Domains (Cloudflare for SaaS)

Custom customer domains (for example `feedback.company.com`, `roadmap.company.com`, or `help.company.com`) are a separate follow-on issue and are **not** part of `#13922`:

- **Private Ludy Cloud layer:** Owns Cloudflare for SaaS Custom Hostnames provisioning, DCV/TXT verification polling, SSL status, billing quota checks, and the authoritative `hostname -> (orgSlug, portalKind)` edge KV/D1 map read by the Worker.
- **AGPL open-source boundary:** This repository never calls Cloudflare APIs, holds Cloudflare tokens, or depends on DOS Cloud services.
- **Shared security invariants:** Custom hostnames stay scoped strictly to one verified `(org_id, portal_kind)` pair, keep cookies strictly host-only, and return opaque `404` for workspace login, `/api/rpc`, OAuth, MCP, and every other tenant's `/api/*` paths.
