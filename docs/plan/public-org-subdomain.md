# Unified Public Org Subdomain (`<orgSlug>.ludy.vn` / `.so`) and Custom Domains

> Design note for issue [#13922](https://github.com/DOS/Ludy/issues/13922) (`line:projects`, `line:crm-marketing`, `priority:P1`, label `web`), 2026-12-30. Owner JOY approved Phase 1 (`<orgSlug>.ludy.vn` / `.so`) and Phase 2 (Custom Domains like `feedback.company.com` via Cloudflare for SaaS) on 2026-12-30. Builds on [projects-public-roadmap.md](projects-public-roadmap.md), [ADR-0057](../adr/0057-projects-public-roadmap-ideas-voting-changelog.md), and the OPC/SME scope gate in [scope.md](../product/scope.md).

## 1. Scope, goals, and AGPL boundary

### 1.1 Goals (Phase 1)

Give every organization a single, clean, customer-facing portal subdomain `<orgSlug>.<PUBLIC_SUBDOMAIN_BASE>` (for example `dos.ludy.vn` or `dos.ludy.so`) matching Frill, Canny, and Cal.com UX:

- Serve org-scoped public portals under pretty paths while preserving the pretty URL in the browser address bar:
  - Public Roadmap (`/roadmap` and `/roadmap/<boardSlug>`)
  - Public Bookings (`/book/<type>`)
  - Public Careers (`/careers`)
  - Public Help Center (`/help` and `/help/<articleSlug>`)
  - Public eSign Template Hub (`/sign` and `/sign/<templateId>`)
  - Optional portal index or redirect on `/` (opaque 404 when no public portal is enabled)
- Keep all existing path-based public URLs (`/-/roadmap/<orgSlug>/<boardSlug>`, `/-/b/<orgSlug>/<type>`, `/careers/<orgSlug>`, `/-/help/<orgSlug>`, `/-/sign/p/<orgSlug>`, and all token-based `/-/...` links) 100% functional so already-shared links never break.
- Keep `PUBLIC_SUBDOMAIN_BASE` strictly optional. When unset (the default in `docker compose up`), zero wildcard DNS, zero Cloudflare Workers, and zero DOS Cloud services are required.

### 1.2 Non-goals (Phase 1)

- **Custom customer domains (`feedback.company.com`):** Deferred to Phase 2 in the private Ludy Cloud layer via Cloudflare for SaaS (Custom Hostnames).
- **Authenticated workspace traffic on org subdomains:** Login, workspace SPA screens (`/o/<slug>/...` or `/<slug>/...`), OAuth callbacks, MCP endpoints, and `/api/rpc` stay strictly on `app.ludy.vn` (`APP_URL`) and `api.ludy.vn` (`PUBLIC_URL`).
- **Global token-based capability pages:** Links whose sole credential is a URL hash fragment token (`/-/sign#<token>`, `/-/sign/d#<token>`, `/-/sign/verify`, `/-/quote`, `/-/order`, `/-/customer`, `/-/gift`, `/-/feedback`, `/-/review`, `/-/report`, `/-/note`, `/-/wiki`, `/-/portal`, `/-/intake`, `/-/work-order`, `/-/minutes`, `/-/interview`, `/-/preboard`, `/-/doc-upload`, `/-/balance-confirm`, `/kiosk`) remain on `APP_URL` unless a separate issue explicitly scopes them to an org subdomain.
- **AI part:** Not applicable. This is a deterministic routing, slug-protection, and URL-builder layer; AI-off mode works 100%.

### 1.3 OPC/SME scope gate

1. **Fit:** One-person companies and SMEs share roadmap, booking, careers, and help links with customers weekly. A single memorable `<orgSlug>.ludy.vn` address reduces link friction and looks trustworthy without requiring DNS setup.
2. **Smallest slice:** Default works automatically from the existing `ludy_kernel.tenant.slug` once `PUBLIC_SUBDOMAIN_BASE` is configured at deployment level; zero per-org setup screens are required in Phase 1.
3. **AGPL self-host compatibility:** Self-hosted `docker compose up` deployments leave `PUBLIC_SUBDOMAIN_BASE` unset and run identically on `/-/...` and `/careers/...`. Any Cloudflare for SaaS control-plane automation in Phase 2 stays strictly in the private Ludy Cloud repo, never here.

## 2. Inventory of existing public routes (`screens.ts` and `http.ts`)

Audited from [screens.ts](../../packages/kernel-contract/src/screens.ts) and [http.ts](../../apps/kernel/src/http.ts):

### 2.1 Org-scoped public routes (Phase 1 candidates)

| Portal | Existing SPA / HTTP path | Module | Current backend API | Notes |
| --- | --- | --- | --- | --- |
| Public Roadmap | `/-/roadmap/$orgSlug/$boardSlug` (supports `?embed=1`) | `projects` | `/api/projects/public-roadmap/:orgSlug/:boardSlug*` | Dynamic CSP `frame-ancestors` in `http.ts` for `?embed=1` (`resolveRoadmapEmbedFrameAncestors`) |
| Public Bookings | `/-/b/$org/$type` | `crm` | `/api/booking/:org/:type*` | Also supports `#m=<token>` manage fragment and `?deal=<token|uuid>` |
| Public Careers | `/careers/$orgSlug` | `hr` | `/api/hr/careers/:orgSlug*` | Supports CV uploads up to 10 MB |
| Public Help Center | `/-/help/$orgSlug`, `/-/help/$orgSlug/$articleSlug` (supports `?embed=1`) | `crm` | `/api/help-center/:orgSlug*` | Dynamic CSP `frame-ancestors` in `http.ts` for `?embed=1` (`resolveHelpCenterEmbedFrameAncestors`) |
| Public eSign Hub | `/-/sign/p/$orgSlug` | `sign` | `/api/sign/hub/:orgSlug*` | Lists only templates opted into `listed_on_public_hub = true` |
| Bio Page | `/b/:slug` (server-rendered HTML) | `social` | Server-rendered HTML in `http.ts` (`bioView(runtime, slug)`) | **Not org-scoped today:** `bioView` resolves by global bio slug only; requires org verification before subdomain exposure |

### 2.2 Token-based public routes (kept on `APP_URL`)

All remaining `public: true` entries in [screens.ts](../../packages/kernel-contract/src/screens.ts) are credentialed by unguessable path or fragment tokens rather than `orgSlug`, and therefore stay on `APP_URL` in Phase 1:

- Finance: `/-/doc-upload`, `/-/balance-confirm`
- Social: `/-/review`, `/-/report`
- CRM: `/-/quote`, `/-/order`, `/-/customer`, `/-/gift`, `/-/feedback`
- Notes: `/-/note`, `/-/note/$token`, `/-/wiki`, `/-/wiki/$token`
- HR: `/-/interview`, `/-/preboard`, `/kiosk`
- Meetings: `/-/minutes`
- Projects: `/-/portal`, `/-/portal/$token`, `/-/intake`, `/-/intake/$token`, `/-/work-order`
- eSign: `/-/sign`, `/-/sign/d`, `/-/sign/verify`

## 3. Complete URL mapping table (`<orgSlug>.<base>/...`)

When the request host matches `^([a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?)\.<base>$` (where `<base>` is an exact configured base domain such as `ludy.vn` or `ludy.so`, `<orgSlug>` contains no `--`, and `<orgSlug>` is NOT in `RESERVED_ORG_SLUGS`):

| Subdomain path | Internal rewritten target | Behavior & edge cases |
| --- | --- | --- |
| `/` | Optional portal index (or `302` to the single enabled public portal) | Returns opaque `404` when org does not exist, is inactive, or has zero public portals enabled. Step 1 can start with opaque `404` or a minimal server/SPA portal directory. |
| `/roadmap` | `/-/roadmap/<orgSlug>/<defaultBoardSlug>` | **Gap to close in Step 1:** current roadmap API requires `:boardSlug`. Either add a narrow orgless resolver for an org's sole/default enabled board (returning opaque `404` when 0 enabled boards, or a small board switcher when >1), or redirect `/roadmap` to `/roadmap/<defaultBoardSlug>` once resolved. |
| `/roadmap/<boardSlug>` | `/-/roadmap/<orgSlug>/<boardSlug>` | Preserves `?embed=1`, query params (non-token), and `#unsubscribe=<token>` hash fragment (browser retains hash client-side). |
| `/book/<type>` | `/-/b/<orgSlug>/<type>` | Preserves `?deal=...` and `#m=<manageToken>` fragment. |
| `/careers` | `/careers/<orgSlug>` | Preserves query params and opening anchors. |
| `/help` | `/-/help/<orgSlug>` | Preserves `?embed=1` and search query params. |
| `/help/<articleSlug>` | `/-/help/<orgSlug>/<articleSlug>` | Preserves `?embed=1`. |
| `/sign` | `/-/sign/p/<orgSlug>` | Self-service eSign template hub only. Direct signing ceremonies (`/-/sign#<token>`) stay on `APP_URL` unless explicitly mapped later. |
| `/bio` | *(Deferred / conditional)* | **Do not expose blindly until org-checked:** current `app.get('/b/:slug')` in [http.ts](../../apps/kernel/src/http.ts) looks up a globally unique bio slug via `bioView(runtime, slug)` with no `orgSlug` binding. Mapping `<orgSlug>.ludy.vn/bio` safely requires either `/bio/<bioSlug>` verified to belong to `<orgSlug>`, or a per-org primary bio flag added in a follow-up. |
| `/api/projects/public-roadmap/<orgSlug>/<boardSlug>*` | Upstream kernel API (same path) | **Recommended with Cloudflare Worker:** proxy only allowlisted org-matched public API paths so `<orgSlug>` in URL MUST equal `<orgSlug>` from `Host`, preventing cross-org proxying and eliminating wildcard CORS. |
| `/api/booking/<orgSlug>/<type>*` | Upstream kernel API (same path) | Same host-slug === path-slug guard. |
| `/api/hr/careers/<orgSlug>*` | Upstream kernel API (same path) | Same host-slug === path-slug guard (allow 10 MB CV multipart body). |
| `/api/help-center/<orgSlug>*` | Upstream kernel API (same path) | Same host-slug === path-slug guard. |
| `/api/sign/public-hub/<orgSlug>` | Upstream kernel API (same path) | Same host-slug === path-slug guard. |
| `/api/config` | Upstream kernel API (same path) | Exact match only; zero-tenant-data SPA bootstrap config required by `bootApp()`. |
| `/assets/*`, `/favicon.svg` | Static SPA assets from `apps/app` | Served cleanly with immutable caching on `/assets/h/*`. |
| Any other path (`/login`, `/settings`, `/api/rpc`, `/o/...`, `/auth/v1/*`, `/mcp`, etc.) | **Opaque `404`** | Never serve the workspace auth shell, RPC API, OAuth endpoints, or admin routes from an org subdomain. |

### 3.1 Dual-base domain convention (`ludy.vn` and `ludy.so`)

Following `APP_URL_ALIASES` and `PUBLIC_URL_ALIASES` in [config.ts](../../apps/kernel/src/config.ts):

- **Kernel (`apps/kernel/src/config.ts`):** Add optional `PUBLIC_SUBDOMAIN_BASE` (single canonical DNS suffix, e.g. `ludy.vn`, no scheme, no leading dot, no path, no wildcard) and optional `PUBLIC_SUBDOMAIN_ALIASES` (comma-separated additional suffixes, e.g. `ludy.so`). Empty/unset disables subdomain URL generation completely.
- **Web app (`apps/app`):** Because `apps/app` is a Vite SPA configured at build time (`VITE_API_URL`, `VITE_API_URL_ALIASES` in [api-base.ts](../../apps/app/src/lib/api-base.ts)), add optional `VITE_PUBLIC_SUBDOMAIN_BASE` (and optional `VITE_PUBLIC_SUBDOMAIN_MAP` mapping `<appOrigin>=<subdomainBase>`, e.g. `https://app.ludy.vn=ludy.vn,https://app.ludy.so=ludy.so`). When unset, every share-link helper falls back to `window.location.origin` with the existing `/-/...` or `/careers/...` path.

## 4. Edge routing architecture options

### 4.1 Critical constraints discovered in the current repo

1. **Static CSP header in [apps/app/vercel.json](../../apps/app/vercel.json):** `apps/app/vercel.json` sets a global `Content-Security-Policy: ... frame-ancestors 'none'` and `X-Frame-Options: DENY` on `/(.*)`. On a split Vercel deployment, static `vercel.json` headers cannot query `api.ludy.vn` dynamically to emit `frame-ancestors https://...` for `?embed=1` on Roadmap or Help Center.
2. **Exact-origin CORS allowlist in [config.ts](../../apps/kernel/src/config.ts):** `CORS_ALLOWED_ORIGINS` rejects wildcards and caps the number of origins. A browser on `https://dos.ludy.vn` calling `https://api.ludy.vn` directly is cross-origin and would be blocked unless either the edge proxies allowlisted public `/api/*` paths same-origin or the kernel implements a narrowly scoped suffix check for stateless public routes only.
3. **Single-origin self-host mode:** When `apps/kernel` serves `apps/app` itself (`WEB_DIST`), [http.ts](../../apps/kernel/src/http.ts) already computes per-request CSP `frame-ancestors` for `?embed=1` on Roadmap and Help Center and serves API + SPA same-origin.

### 4.2 Options compared

| Criterion | Option A: Vercel Routing Middleware (`*.ludy.vn`) | Option B: Cloudflare Worker (edge router in front of `*.ludy.vn` / `.so`) | Option C: Kernel `http.ts` host-rewrite (optional self-host helper) |
| --- | --- | --- | --- |
| Fits existing DNS | DNS is on Cloudflare; Vercel wildcard domains require ACME DNS-01 or Vercel nameservers | DNS is already on Cloudflare; Universal SSL covers `*.ludy.vn` / `*.ludy.so` immediately | Self-hoster provides reverse proxy + wildcard cert |
| Dynamic `?embed=1` CSP `frame-ancestors` | Hard: `vercel.json` static headers emit `frame-ancestors 'none'` and `X-Frame-Options: DENY` unless served via Edge/proxy | Easy: Worker fetches HTML from `app` origin (or `api` origin for `?embed=1`), keeps/forwards dynamic CSP `frame-ancestors`, and drops `X-Frame-Options` only when validated `frame-ancestors https://` is present | Native: already handled in `http.ts` lines 16389-16405 |
| Same-origin public `/api/*` (zero wildcard CORS) | Requires external rewrites to `api.ludy.vn` with host-slug enforcement | Easy: Worker enforces `hostSlug === pathSlug` and proxies only allowlisted public API prefixes to `api.ludy.vn` | Native: same origin |
| Phase 2 Custom Domains (Cloudflare for SaaS) | Requires a separate Cloudflare layer later anyway | **Same Worker** handles both `*.ludy.vn` / `.so` and Phase 2 Custom Hostnames | Not applicable |
| AGPL self-host compatibility | Cloud-specific (Vercel) | Lives in Ludy Cloud / infra repo, zero dependency for `docker compose up` | Pure Node.js/Hono inside AGPL repo |

### 4.3 Recommendation

1. **Hosted Ludy (`*.ludy.vn`, `*.ludy.so`):** Adopt **Option B (Cloudflare Worker)** as the single edge router for customer org subdomains (never touching `app.ludy.vn` or `api.ludy.vn`, which keep routing directly as today).
   - Serves rewritten SPA HTML from `APP_URL` (for non-embed pages) and `/api/<allowlisted-public-prefix>/<orgSlug>...` same-origin from `PUBLIC_URL` (so zero wildcard CORS is needed).
   - For `?embed=1` on `/roadmap/*` and `/help/*`, proxies the HTML response from the kernel's embed-aware SPA handler (or queries a narrow cached public header endpoint) so dynamic `frame-ancestors https://...` and `X-Frame-Options` removal match [http.ts](../../apps/kernel/src/http.ts) exactly.
   - Reuses the exact same Worker code path in Phase 2 when Cloudflare for SaaS routes `feedback.company.com` to Ludy.
2. **AGPL self-host (`docker compose up`):** Keep `PUBLIC_SUBDOMAIN_BASE` unset by default (`/-/...` paths). Optionally add a small shared pure-TS host-to-path resolver helper in `packages/kernel-contract/src/` so Step 1 can unit-test every rewrite and spoofing rule once, and optionally mount it in [http.ts](../../apps/kernel/src/http.ts) (Option C) for self-hosters who set up their own wildcard DNS + reverse proxy.
3. **Fallback if a Cloudflare Worker is deferred:** Option A (Vercel Routing Middleware) can handle non-embed SPA rewrites while `?embed=1` iframe snippets continue pointing at `api.ludy.vn` (or `PUBLIC_URL`) until the Worker lands.

### 4.4 Host-spoofing and proxy guards

Every layer enforcing org-subdomain routing MUST enforce:

1. **Authoritative host only:** At the Cloudflare Worker edge, parse `new URL(request.url).hostname.toLowerCase()` (never client-supplied `x-forwarded-host`, `forwarded`, or custom `x-org-slug` headers). Strip any incoming `x-forwarded-host` / `x-ludy-org` headers before forwarding upstream.
2. **Exact single-label suffix match:** Require `hostname` to end with `.<base>` for an exact configured base in `[PUBLIC_SUBDOMAIN_BASE, ...PUBLIC_SUBDOMAIN_ALIASES]`. Extract `label = hostname.slice(0, -base.length - 1)`:
   - Reject if `label` contains `.` (blocks `a.b.ludy.vn` and `app.evil.ludy.vn`).
   - Reject if `label` fails `isValidOrgSlugFormat(label)` (`2..48` chars, `^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$`, no `--`, which also blocks punycode `xn--` homographs).
   - Reject if `isReservedOrgSlug(label)` is true.
   - Reject trailing dots, ports, whitespace, control characters, userinfo, `@`, `/`, `\`, `?`, `#`, `,` (matching `HOST_HEADER_FORBIDDEN_RE` in [config.ts](../../apps/kernel/src/config.ts)).
3. **Host-slug / path-slug binding:** For any proxied `/api/*` request, the `:orgSlug` segment in the rewritten API URL MUST be injected from the validated `label`, never trusted from the client path. Requests attempting `/api/projects/public-roadmap/<otherOrg>/...` on `<orgA>.ludy.vn` return opaque `404`.
4. **Client IP preservation (`TRUSTED_PROXY_HOPS`):** Because [http.ts](../../apps/kernel/src/http.ts) strips `SPOOFABLE` headers on the auth proxy and keys rate limits on `clientIp(c, config.TRUSTED_PROXY_HOPS)`, the Worker -> `api.ludy.vn` hop must preserve the verified client IP chain matching the deployment's `TRUSTED_PROXY_HOPS` setting (and never bypass rate limits).
5. **Existing `resolveAllowedApiOrigin` parity:** For any kernel-side host inspection, reuse the strict allowlist pattern in `resolveAllowedApiOrigin` ([config.ts](../../apps/kernel/src/config.ts)) and never echo an arbitrary `Host` or `X-Forwarded-Host` header into redirects, OpenAPI specs, links, or CORS headers.

## 5. Reserved subdomain and org-slug protection

### 5.1 Current repository state

Reserved org-slug enforcement **already exists** in three places:

1. Contract: `RESERVED_ORG_SLUGS` and `isReservedOrgSlug()` in [org-slug.ts](../../packages/kernel-contract/src/org-slug.ts).
2. Database: `ludy_kernel.is_reserved_org_slug(p_slug)` in [20270525200000_ludy_kernel_org_slug_rename.sql](../../supabase/migrations/20270525200000_ludy_kernel_org_slug_rename.sql), enforced by trigger `tenant_slug_guard` (`BEFORE INSERT OR UPDATE OF slug ON ludy_kernel.tenant`) and audited via `tenant_slug_requires_audit`.
3. Zero-dependency mirror: [workspace-window.ts](../../apps/desktop/src/workspace-window.ts) (comments note it mirrors `RESERVED_ORG_SLUGS`).

Existing format constraint `tenant_slug_check` already enforces:

```sql
slug ~ '^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$' AND slug !~ '--'
```

That guarantees valid RFC 1123 single DNS labels of length 2..48, lowercase ASCII alphanumeric with single internal hyphens, and blocks punycode (`xn--...`) prefixes.

### 5.2 Audit against `#13922` reserved subdomain list

Of the 21 system subdomains listed in [#13922](https://github.com/DOS/Ludy/issues/13922):

- **Already blocked (12):** `admin`, `api`, `app`, `assets`, `auth`, `docs`, `help`, `mcp`, `static`, `status`, `support`, `www`.
- **Missing today (9, MUST add in Step 1):** `beta`, `billing`, `cdn`, `cloud`, `dev`, `mail`, `staging`, `test`, `ws`.

Optional infrastructure labels to consider adding in the same Step 1 migration (after owner/Platform PO check): `edge`, `ftp`, `imap`, `mx`, `ns`, `ns1`, `ns2`, `origin`, `pop`, `portal`, `preview`, `roadmap`, `sandbox`, `smtp`, `ssl`, `vpn`, `webmail`.

> **Pre-migration check (Step 1):** Before deploying the forward migration that extends `ludy_kernel.is_reserved_org_slug`, run a read-only check on existing deployments for any row in `ludy_kernel.tenant` whose `slug` matches the 9 newly reserved labels (or optional additions). Any colliding existing org must be notified and renamed via `kernel.org.rename_slug` before enforcement blocks updates; note `tenant_slug_guard` only fires on `INSERT` or `UPDATE OF slug`.

## 6. Security and cookie isolation audit

### 6.1 Workspace auth & session cookies

Audited across [apps/app/src/lib/auth.ts](../../apps/app/src/lib/auth.ts), [apps/kernel/src/http.ts](../../apps/kernel/src/http.ts), [apps/kernel/src/oauth-server.ts](../../apps/kernel/src/oauth-server.ts), [apps/kernel/src/projects-portal.ts](../../apps/kernel/src/projects-portal.ts), and [apps/kernel/src/notes-share-link.ts](../../apps/kernel/src/notes-share-link.ts):

| Credential / cookie | File | Current scoping | Accessible from `<orgSlug>.ludy.vn`? |
| --- | --- | --- | --- |
| Workspace Supabase Auth session | [auth.ts](../../apps/app/src/lib/auth.ts) | `window.localStorage` (`AUTH_STORAGE_KEY`) | **No** (`localStorage` is strictly origin-scoped to `app.ludy.vn`) |
| OAuth / hosted-login PKCE state | [auth.ts](../../apps/app/src/lib/auth.ts) | `window.sessionStorage` | **No** (strictly origin-scoped to `app.ludy.vn`) |
| Projects Client Portal OTP cookie | [projects-portal.ts](../../apps/kernel/src/projects-portal.ts) | `Path=/api/projects/portal; HttpOnly; SameSite=Lax[; Secure]`, no `Domain=` | **No** (host-only on the issuing origin) |
| Note share OTP cookie | [notes-share-link.ts](../../apps/kernel/src/notes-share-link.ts) | `Path=/api/notes/share; HttpOnly; SameSite=Lax[; Secure]`, no `Domain=` | **No** (host-only) |
| Wiki share OTP cookie | [notes-share-link.ts](../../apps/kernel/src/notes-share-link.ts) | `Path=/api/notes/wiki; HttpOnly; SameSite=Lax[; Secure]`, no `Domain=` | **No** (host-only) |
| OAuth 2.1 interaction cookie | [oauth-server.ts](../../apps/kernel/src/oauth-server.ts) | `node-oidc-provider` default (no `domain` configured), strictly first-party on `PUBLIC_URL` | **No** (host-only on `api.ludy.vn`) |
| Roadmap voter claim | [projects-public-roadmap.ts](../../apps/kernel/src/projects-public-roadmap.ts) | Header `ROADMAP_VOTER_HEADER` (`x-ludy-roadmap-voter`), zero cookie, zero query token | Bound via HMAC to `(orgSlug, boardSlug, exp)` |

A repository-wide search across `apps/kernel/src/` and `packages/` found **zero `Domain=` attributes** on any `Set-Cookie` header. Step 1 should add an invariant test asserting that no `Set-Cookie` formatter emits a `Domain=` attribute.

### 6.2 Security headers, opaque 404, and rate limits

All public org subdomain responses MUST preserve:

- **Opaque `404`:** Unknown org slug, inactive tenant, disabled module (`org_app_on = false`), unentitled org, disabled portal/board, or disallowed path all return the same opaque `404` response body and status.
- **Security headers:** `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow` (matching `setRoadmapSecurityHeaders` in [http.ts](../../apps/kernel/src/http.ts), with `noindex` on public embeds and optional indexing policy kept explicit).
- **Strict CSP `frame-ancestors` for `?embed=1`:**
  - Non-embed requests keep `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
  - `?embed=1` on `/roadmap/*` and `/help/*` emits `frame-ancestors <validated https origins>` ONLY when the org's `embed_allowed_origins` list is non-empty and every entry is a strict `https://<host>[:port]` origin (and removes `X-Frame-Options` only in that case).
  - If `embed_allowed_origins` is empty or the org/board is disabled/missing/unentitled, emit `frame-ancestors 'none'`.
- **Rate limits & body caps:** Per-IP, per-board, and per-email limits in `http.ts` (`roadmapEdgeGuard`, `careersEdgeGuard`, `helpCenterListLimit`, `bookingView`, etc.) stay enforced with zero third-party CAPTCHA (`#203`).

### 6.3 HSTS note

[apps/app/vercel.json](../../apps/app/vercel.json) currently emits `Strict-Transport-Security: max-age=15552000; includeSubDomains`. Confirm `includeSubDomains` is intentional for `*.ludy.vn` / `*.ludy.so` (every org subdomain will be HTTPS-only through Cloudflare Universal SSL, which is desirable; avoid setting `preload` until all legacy subdomains are confirmed HTTPS-only).

## 7. Phase 2 boundary: Custom Domains via Cloudflare for SaaS

Phase 2 (separate follow-on issue, NOT implemented in `#13922`) allows SMEs to attach their own hostname (for example `feedback.company.com`, `roadmap.company.com`, or `help.company.com`) while preserving the AGPL open-source boundary:

- **Ludy Cloud (private repo):** Owns the Cloudflare for SaaS API integration (Custom Hostnames provisioning, DCV/TXT verification polling, SSL status, billing quota checks, and the authoritative `hostname -> orgSlug + portalKind` KV/D1 routing map consumed by the edge Worker).
- **Ludy OSS (this AGPL repo):** Remains 100% independent of Cloudflare APIs, API tokens, and DOS Cloud services. It may store an optional display-only or self-hoster-managed field in a future migration if approved, and exports the pure URL/host-matching helpers that do not call Cloudflare.
- **Security invariant shared with Phase 2:** Custom hostnames are treated strictly as untrusted aliases for one verified `(org_id, portal_kind)` pair: never serve workspace login, `/api/rpc`, OAuth, or another tenant's `/api/*` path on a custom domain, and always keep cookies host-only.

## 8. Implementation slices

### Step 0 (this doc)

- Author `docs/plan/public-org-subdomain.md`, run `pnpm docs:check`, and align with Platform PO and Frontend PO.

### Step 1 (Backend, contract, reserved slugs, edge helper & invariants)

1. Extend `RESERVED_ORG_SLUGS` in [org-slug.ts](../../packages/kernel-contract/src/org-slug.ts), mirror in [workspace-window.ts](../../apps/desktop/src/workspace-window.ts), and add a forward SQL migration updating `ludy_kernel.is_reserved_org_slug` with the 9 missing labels (`beta`, `billing`, `cdn`, `cloud`, `dev`, `mail`, `staging`, `test`, `ws`) after checking live tenants for collisions.
2. Add optional `PUBLIC_SUBDOMAIN_BASE` / `PUBLIC_SUBDOMAIN_ALIASES` config keys in [config.ts](../../apps/kernel/src/config.ts) (unset by default in `.env.example` and `docker-compose.yml`).
3. Add pure shared helpers in `packages/kernel-contract/src/` for:
   - `parseOrgSubdomainHost(host, bases)`: strict single-label suffix parser with `HOST_HEADER_FORBIDDEN_RE`, punycode/`--`, and reserved-slug rejection.
   - `mapOrgSubdomainPath(orgSlug, pathname)`: exact table from Section 3.
   - `buildPublicPortalUrl({ origin, orgSlug, subdomainBase, portalPath, fallbackPath })`: returns `https://<orgSlug>.<subdomainBase><portalPath>` when configured, else `<origin><fallbackPath>`.
4. Handle `/roadmap` default-board resolution (either orgless resolver returning the sole/default enabled board or a clean 404 when 0 enabled boards).
5. Add invariant & unit tests under `test/invariant/**` (or `apps/kernel/test/invariant/**`):
   - Host spoofing: nested subdomains (`a.b.ludy.vn`), `xn--` punycode, `@`/`/`/`,`/whitespace, wrong suffix, forged `x-forwarded-host`, host-slug !== path-slug.
   - Reserved slugs: every entry in `RESERVED_ORG_SLUGS` rejected on both contract and PostgreSQL `tenant_slug_guard`.
   - Opaque `404`: unknown/disabled/unentitled orgs and non-public paths (`/login`, `/settings`, `/api/rpc`).
   - Host-only cookies: assert zero `Domain=` attribute on every `Set-Cookie` formatter.
   - `?embed=1` CSP `frame-ancestors` preservation and fallback to `'none'`.

### Step 2 (UI share-link helpers & infra runbook)

1. Wire `buildPublicPortalUrl(...)` into all 4 share-link generators (plus eSign hub if desired):
   - Roadmap: `publicBoardShareUrl` and `publicBoardEmbedSnippet` in [project-roadmap-panel.tsx](../../apps/app/src/components/project-roadmap-panel.tsx)
   - Bookings: `bookingLinkOf` in [booking.ts](../../apps/app/src/lib/booking.ts)
   - Careers: `PublicCareersLinkBar` in [hr-recruiting-stage7f.tsx](../../apps/app/src/components/hr-recruiting-stage7f.tsx)
   - Help Center: `publicHelpCenterUrl`, `publicHelpArticleUrl`, `publicHelpCenterEmbedUrl`, `buildHelpCenterEmbedSnippet` in [help-center-public.ts](../../apps/app/src/lib/help-center-public.ts)
2. Add optional `VITE_PUBLIC_SUBDOMAIN_BASE` / `VITE_PUBLIC_SUBDOMAIN_MAP` build config for `apps/app` (unset on self-host builds).
3. Write the owner-approved infra runbook covering Cloudflare DNS wildcard records (`*.ludy.vn`, `*.ludy.so`), Worker route binding, `PUBLIC_SUBDOMAIN_BASE` / `VITE_PUBLIC_SUBDOMAIN_MAP` rollout, and `1440px` + `375px` Light/Dark live dogfood verification.

## 9. Protected paths touched (from `tools/ci/protected-paths.mjs`)

Audited against [protected-paths.mjs](../../tools/ci/protected-paths.mjs):

- **Protected in Step 0:** None (docs-only `docs/plan/public-org-subdomain.md`).
- **Protected in Step 1:**
  - `supabase/migrations/` (forward migration updating `ludy_kernel.is_reserved_org_slug`)
  - `apps/kernel/src/http.ts` (HTTP edge: host-aware handling, `?embed=1` CSP / CORS if changed)
  - `apps/kernel/src/projects-public-roadmap.ts`, `apps/kernel/src/booking-page.ts`, `apps/kernel/src/hr-careers-http.ts`, `apps/kernel/src/help-center-public.ts` (public-link capability resolvers, only if modified)
  - `apps/kernel/test/invariant/**` / `test/invariant/**` (invariant suite additions)
- **Sensitive (not regex-matched in `protected-paths.mjs`, still review with care):**
  - `packages/kernel-contract/src/org-slug.ts` (`RESERVED_ORG_SLUGS`)
  - `apps/desktop/src/workspace-window.ts` (reserved-slug mirror)
  - `apps/kernel/src/config.ts` (`PUBLIC_SUBDOMAIN_BASE`, `PUBLIC_SUBDOMAIN_ALIASES`)
  - `apps/app/vercel.json` (only if Option A fallback is ever used)
