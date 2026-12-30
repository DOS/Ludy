<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: unified public org subdomains (`<orgSlug>.ludy.vn` / `.so`)

Operational runbook for issue [#13922](https://github.com/DOS/Ludy/issues/13922) (`Step 2`). Design reference: [public-org-subdomain.md](../plan/public-org-subdomain.md). Builds on [split-app-api.md](split-app-api.md) and [deploy.md](deploy.md).

Self-hosted `docker compose up` deployments leave `PUBLIC_SUBDOMAIN_BASE`, `PUBLIC_SUBDOMAIN_ALIASES`, `VITE_PUBLIC_SUBDOMAIN_BASE`, and `VITE_PUBLIC_SUBDOMAIN_MAP` unset. With those unset, every existing `/-/...` and `/careers/<orgSlug>` path keeps working with zero wildcard DNS, zero Cloudflare Workers, and zero DOS Cloud dependencies.

## 1. Pre-deploy collision check SQL (mandatory before migration)

Before deploying `20270614070000_ludy_kernel_reserve_subdomain_slugs.sql` (which adds the 9 newly reserved slugs to `ludy_kernel.is_reserved_org_slug`), run this read-only query against the target database:

```sql
SELECT org_id, slug, status
FROM ludy_kernel.tenant
WHERE pg_catalog.lower(pg_catalog.btrim(slug)) IN (
  'beta', 'billing', 'cdn', 'cloud', 'dev', 'mail', 'staging', 'test', 'ws'
);
```

- **Zero rows:** proceed to deploy the migration.
- **Any rows returned:** notify the affected org owner and rename the slug via `kernel.org.rename_slug` before updating or re-provisioning that org. Existing rows remain intact because `tenant_slug_guard` fires only on `INSERT` or `UPDATE OF slug`.

The paired migration `20270614080000_ludy_projects_roadmap_default_board.sql` adds the default-board resolver used by `/roadmap` (sentinel `-`). Both migrations are already on `dev` from Step 1 (PR `#13935`).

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
- `VITE_PUBLIC_SUBDOMAIN_MAP` pairs exact `http(s)` app origins with a bare DNS suffix (`<appOrigin>=<subdomainBase>`). Unmapped origins fall back to `VITE_PUBLIC_SUBDOMAIN_BASE`, and when both are unset every share-link helper falls back to `<origin><fallbackPath>`.
- For GitHub prebuilt Vercel deploys, update `VERCEL_PUBLIC_ENV_PROD_JSON` (and beta if testing on beta) per [vercel-prebuilt.md](vercel-prebuilt.md).

## 3. Cloudflare wildcard DNS and Worker edge routing contract

The edge Worker lives in the private Ludy Cloud / infrastructure layer (never in this AGPL repo) and routes only customer org subdomains (`*.ludy.vn`, `*.ludy.so`). Existing `app.*`, `api.*`, `www.*`, and other reserved hosts keep routing directly as today and must bypass the Worker.

### 3.1 DNS and SSL

1. Add proxied wildcard DNS records (orange cloud) in Cloudflare:
   - `*.ludy.vn` (pointed at the Worker / placeholder `AAAA 100::` when bound by Worker route).
   - `*.ludy.so` (same pattern).
2. Confirm Universal SSL covers `*.ludy.vn` and `*.ludy.so` (single-label wildcard; nested subdomains such as `a.b.ludy.vn` are not supported and must be rejected).
3. Bind Worker routes explicitly (or add exclusion routes) so system hosts (`app.ludy.vn`, `api.ludy.vn`, `www.ludy.vn`, `app.ludy.so`, `api.ludy.so`, `www.ludy.so`, `status.*`, `docs.*`, `mail.*`, `beta.*`, `staging.*`, `dev.*`) never pass through the org-subdomain Worker.

### 3.2 Mandatory Worker request-handling rules

Reuse `parseOrgSubdomainHost` and `mapOrgSubdomainPath` from `@ludy/kernel-contract` (or mirror them exactly):

1. **Authoritative host only:** Parse `new URL(request.url).hostname.toLowerCase()`. Never trust client-supplied `x-forwarded-host`, `forwarded`, or custom `x-ludy-org` headers. Strip any incoming `x-forwarded-host`, `forwarded`, and `x-ludy-org` headers before forwarding upstream.
2. **Strict single-label validation:** Reject nested subdomains (`a.b.ludy.vn`), punycode / double hyphens (`--` / `xn--`), ports, whitespace, control/format characters, trailing dots, and reserved slugs in `RESERVED_ORG_SLUGS`. Return opaque `404` on failure.
3. **Host-slug / path-slug binding on public API routes:** Proxy only `/api/config` (exact match) and the 5 allowlisted org-bound public `/api/*` prefixes, enforcing `hostSlug === pathSlug` (reject any mismatch with opaque `404`):
   - `/api/projects/public-roadmap/<orgSlug>/<boardSlug>` (plus `otp/request`, `otp/verify`, `ideas`, `votes` on concrete board slugs only; sentinel `-` is `GET`-only)
   - `/api/booking/<orgSlug>/<type>`
   - `/api/hr/careers/<orgSlug>` (and `/<uuid>/apply`; allow 10 MB CV multipart upload bodies)
   - `/api/help-center/<orgSlug>` (and `/inquiry`, `/articles/<articleSlug>`, `/articles/<articleSlug>/vote`)
   - `/api/sign/public-hub/<orgSlug>`
4. **SPA and asset routes:**
   - Rewrite `/roadmap` -> `/-/roadmap/<orgSlug>` (default board), `/roadmap/<boardSlug>` -> `/-/roadmap/<orgSlug>/<boardSlug>`, `/book/<type>` -> `/-/b/<orgSlug>/<type>`, `/careers` -> `/careers/<orgSlug>`, `/help` -> `/-/help/<orgSlug>`, `/help/<articleSlug>` -> `/-/help/<orgSlug>/<articleSlug>`, and `/sign` -> `/-/sign/p/<orgSlug>`.
   - Proxy `/assets/*` and `/favicon.svg` from `APP_URL`.
   - Return opaque `404` for everything else, including `/`, `/bio` (deferred until org-scoped), `/login`, `/settings`, `/api/rpc`, `/auth/v1/*`, `/mcp`, and `/o/*`.
5. **Rewrite `/roadmap` default-board `302` redirect:** When a request to `/roadmap` (including `?embed=1` or other query params) returns upstream `302 Location: /-/roadmap/<orgSlug>/<boardSlug>[?<query>]` from the kernel, rewrite `Location` back to the same-origin pretty path `/roadmap/<boardSlug>[?<query>]` (preserving the query string verbatim) so the browser address bar never jumps to `/-/roadmap/...`.
6. **Dynamic `?embed=1` CSP forwarding:** Static `apps/app/vercel.json` emits `frame-ancestors 'none'` and `X-Frame-Options: DENY`. For `?embed=1` requests on `/roadmap`, `/roadmap/<boardSlug>`, `/help`, and `/help/<articleSlug>`, fetch the HTML response from the kernel origin (`PUBLIC_URL`) instead of static Vercel so the kernel's per-org CSP `frame-ancestors https://...` allowlist is computed dynamically.
   - Forward the kernel's `Content-Security-Policy` header.
   - Drop `X-Frame-Options` **only** when the kernel response contains a validated `frame-ancestors https://...` directive.
   - For non-embed requests (or when the kernel emits `frame-ancestors 'none'`), keep `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
7. **Security headers:** Preserve `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `X-Robots-Tag: noindex, nofollow` (matching kernel responses on public/embed routes).
8. **Client IP preservation (`TRUSTED_PROXY_HOPS`):** Because `apps/kernel/src/http.ts` keys public rate limits (OTP, inquiry, bookings, careers) on `clientIp(c, config.TRUSTED_PROXY_HOPS)`, forward the verified client IP chain matching your upstream load balancer hop count (`TRUSTED_PROXY_HOPS`) and overwrite or sanitize untrusted client-supplied proxy headers at the edge so callers cannot spoof IPs or collapse every user onto one Worker IP.
9. **Host-only cookies:** Never rewrite or add a `Domain=` attribute on `Set-Cookie`. Workspace sessions stay origin-scoped on `app.ludy.vn` / `app.ludy.so` (`localStorage` / `sessionStorage`) and are never sent to `<orgSlug>.ludy.vn`.

## 4. Rollout order

1. **Pre-deploy SQL check:** Run the Section 1 query on the target DB and resolve any collisions.
2. **Backend deploy (no UI link switch yet):** Ship Step 1 migrations and API release with `PUBLIC_SUBDOMAIN_BASE` and `PUBLIC_SUBDOMAIN_ALIASES` configured (e.g. `ludy.vn` and `ludy.so`). Existing `/-/...` links stay 100% live.
3. **Edge Worker + wildcard DNS:** Deploy the Cloudflare Worker and wildcard DNS records (`*.ludy.vn`, `*.ludy.so`), confirming `app.*` and `api.*` bypass the Worker.
4. **Edge smoke test (before flipping UI env vars):** Verify a test org `<testOrg>` over HTTPS:
   - `https://<testOrg>.ludy.vn/roadmap` (redirects `302` to `/roadmap/<defaultBoard>` with pretty `Location`, or opaque `404` when no board is enabled)
   - `https://<testOrg>.ludy.vn/roadmap/<boardSlug>` and `?embed=1`
   - `https://<testOrg>.ludy.vn/book/<type>`
   - `https://<testOrg>.ludy.vn/careers`
   - `https://<testOrg>.ludy.vn/help` and `?embed=1`
   - `https://<testOrg>.ludy.vn/sign` (if eSign hub enabled)
   - Repeat on `https://<testOrg>.ludy.so/...` if dual-domain is enabled.
5. **Turn on UI share-link env vars:** Set `VITE_PUBLIC_SUBDOMAIN_BASE=ludy.vn` and `VITE_PUBLIC_SUBDOMAIN_MAP=https://app.ludy.vn=ludy.vn,https://app.ludy.so=ludy.so` in the web build environment and trigger a fresh Production build/deploy of `apps/app`.

### Rollback

- To revert UI share links immediately: remove `VITE_PUBLIC_SUBDOMAIN_BASE` and `VITE_PUBLIC_SUBDOMAIN_MAP` from the web build environment and redeploy `apps/app`. All copy-link buttons revert to `<origin>/-/...` and `/careers/<orgSlug>`.
- To pause edge routing: disable the Worker wildcard route in Cloudflare. Existing `app.ludy.vn/-/...` links keep working with zero data loss or migration rollback.

## 5. Live QA checklist

Run against a real test org after rollout (record screenshots/evidence before marking `#13922` done):

- [ ] **Responsive Light/Dark UX (`1440px` and `375px`):** Open `/roadmap`, `/roadmap/<boardSlug>`, `/book/<type>`, `/careers`, `/help`, `/help/<articleSlug>`, and `?embed=1` on both desktop (`1440px`) and phone (`375px`) in Light and Dark mode; confirm no overflow, broken assets, or console/CORS errors.
- [ ] **Default-board redirect:** Request `GET https://<testOrg>.ludy.vn/roadmap?embed=1` without following redirects; confirm `302 Location: /roadmap/<defaultBoardSlug>?embed=1` (never `/-/roadmap/...`).
- [ ] **Embed CSP:** Confirm `?embed=1` on an org with an allowlisted parent origin returns `Content-Security-Policy: ... frame-ancestors https://...` and omits `X-Frame-Options`; confirm non-embed and unallowlisted orgs return `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
- [ ] **Cookie and auth isolation:** Sign in on `https://app.ludy.vn`, then open `https://<testOrg>.ludy.vn/roadmap` in the same browser profile; verify in DevTools Network/Application that no `app.ludy.vn` auth token or cookie is sent or readable on `<testOrg>.ludy.vn`, and no `Set-Cookie` carries a `Domain=` attribute.
- [ ] **Opaque `404` on non-public and unsafe paths:** Verify opaque `404` on `/login`, `/settings`, `/api/rpc`, `/auth/v1/user`, `/mcp`, `/bio`, unknown org slug, reserved slug (`billing.ludy.vn/roadmap`), and nested subdomain (`a.b.ludy.vn/roadmap`).
- [ ] **Host-spoofing and cross-org API binding:** Send requests to `https://<orgA>.ludy.vn/roadmap` with forged `X-Forwarded-Host: <orgB>.ludy.vn` and `X-Ludy-Org: <orgB>` (must serve `<orgA>` only), and `GET https://<orgA>.ludy.vn/api/projects/public-roadmap/<orgB>/<boardSlug>` (must return opaque `404`).
- [ ] **Share-link helpers:** Confirm copy-link and embed-snippet buttons in Roadmap, Bookings, Careers, and Help Center output `https://<orgSlug>.<base>/...` (preserving `?embed=1` and `?deal=...`). Verify self-host default still outputs `/-/...` and `/careers/<orgSlug>`.
- [ ] **Client IP / rate-limit check:** Confirm public API requests preserve distinct client IPs matching `TRUSTED_PROXY_HOPS` rather than collapsing onto one shared Worker address.

## 6. Phase 2 boundary: Custom Domains (Cloudflare for SaaS)

Custom customer domains (for example `feedback.company.com`, `roadmap.company.com`, or `help.company.com`) are a separate follow-on issue and are **not** part of `#13922`:

- **Private Ludy Cloud layer:** Owns Cloudflare for SaaS Custom Hostnames provisioning, DCV/TXT verification polling, SSL status, billing quota checks, and the authoritative `hostname -> (orgSlug, portalKind)` edge KV/D1 map read by the Worker.
- **AGPL open-source boundary:** This repository never calls Cloudflare APIs, holds Cloudflare tokens, or depends on DOS Cloud services.
- **Shared security invariants:** Custom hostnames stay scoped strictly to one verified `(org_id, portal_kind)` pair, keep cookies strictly host-only, and return opaque `404` for workspace login, `/api/rpc`, OAuth, MCP, and every other tenant's `/api/*` paths.
