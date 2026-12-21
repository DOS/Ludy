# Global Mode v1 (`ludy.so`): Specification

> **Status: Accepted (Owner Decision 2026-12-21).** Date: 2026-12-21.
> Tracking issues: [#11155](https://github.com/DOS/Ludy/issues/11155) (Slice 1), [#11156](https://github.com/DOS/Ludy/issues/11156) (Slice 2), [#11157](https://github.com/DOS/Ludy/issues/11157) (Slice 3), [#11158](https://github.com/DOS/Ludy/issues/11158) (Slice 4).
> Line: `line:platform`, `priority:P1`.
>
> Builds on [scope.md](../product/scope.md) (OPC/SME AI-first gate, amended 2026-12-21), [DESIGN.md](../../DESIGN.md) (Section 1.1 Vy-only conversational interface), and [deploy.md](../runbooks/deploy.md).
> Vietnamese version: [global-mode-v1.vi.md](global-mode-v1.vi.md).

---

## 1. Goal, OPC/SME Fit, and Non-Goals

### 1.1 Product Goal

Unlock **Global Mode v1** (`ludy.so`, `app.ludy.so`, `api.ludy.so`) alongside Vietnam-first Mode (`ludy.vn`, `app.ludy.vn`, `api.ludy.vn`) from a single open-source codebase and deployment.

- **Vietnam Mode (`localization_pack = 'vn'`):** Zero regressions. Existing organizations stay `country_code = 'VN'`, `localization_pack = 'vn'`, and `base_currency = 'VND'`, with full Vietnam statutory accounting, e-invoicing, tax filings, and BHXH/PIT payroll intact.
- **Global Mode (`localization_pack = 'global'`):** International solo founders and SMEs get all operational apps (Vy, Messenger, Teamwork, CRM, Marketing, eSign, Analytics) plus Core Multi-Currency Finance and Core HR, with Vietnam-only statutory tax/payroll filings hidden until country-specific localization packs are built on customer demand.

### 1.2 OPC/SME AI-First Scope Gate

| Gate | Requirement | How Global Mode v1 passes |
| --- | --- | --- |
| **1. Fit** | Serves a task an OPC or SME does at least monthly | Lets international OPCs and SMEs run daily operations, multi-currency finance, and core HR without Vietnam-only statutory friction. |
| **2. Smallest useful slice** | One person can use it with defaults and no setup | Visiting `app.ludy.so` (or `?region=global`) pre-selects Global + USD with no Vietnam tax code (MST) or VAT period prompt; one founder can start immediately. |
| **3. AI part named** | Explicit AI coworker behavior, works with AI off | Vy receives `countryCode`, `localizationPack`, and `baseCurrency` in org context so Vy speaks in the org's currency and does not cite Vietnam tax circulars to Global orgs. Every model call stays metered; the entire core works with AI off. |
| **4. Human approval** | Person approves money, messages, and spend | Unchanged. All writes go through `Runtime.execute()`, AI output remains tainted, and humans approve financial postings, outbound messages, and spend. |
| **5. Proportionate security** | Tenancy, RLS, auth, and AGPL self-host preserved | Strict `org_id` + RLS tenancy, strict origin allowlists (`APP_URL_ALIASES` + `CORS_ALLOWED_ORIGINS` boot guard), canonical `PUBLIC_URL` OAuth/MCP issuer stability, and zero DOS-only runtime dependency in `docker compose up`. |

### 1.3 Explicit Non-Goals

- **No non-Vietnam statutory tax/payroll packs in v1:** Do not build US IRS, EU VAT, UK HMRC, or Singapore IRAS tax filings in v1. Country-specific localization packs will be added later on real customer demand.
- **No multi-entity consolidation or separate global backend:** Global Mode and Vietnam Mode share one kernel, one database schema, one web app build, and one marketing app.
- **No new AI chat drawers or coworker assistants:** Vy remains the single user-facing conversational Q&A and task-dispatch interface (`DESIGN.md` Section 1.1).
- **No unapproved Production mutations:** Code PRs never mutate Cloudflare DNS, Vercel domains/env vars, Cloud Run domain mappings, or DOS ID OAuth redirect URIs directly.

---

## 2. Delivery Slices

Global Mode v1 is split into four sequential/parallelizable vertical slices, each tracked by a dedicated GitHub issue:

### Slice 1: Org Locale, Localization Pack, and Base Currency Onboarding ([#11155](https://github.com/DOS/Ludy/issues/11155))

- **Schema migration:** Idempotent forward migration on `ludy_kernel.tenant` adding:
  - `country_code text NOT NULL DEFAULT 'VN'` with `CHECK (country_code ~ '^[A-Z]{2}$')` (ISO 3166-1 alpha-2 uppercase).
  - `localization_pack text NOT NULL DEFAULT 'vn'` with `CHECK (localization_pack IN ('vn', 'global'))`.
  - All existing organizations default cleanly to `country_code = 'VN'`, `localization_pack = 'vn'`, and `base_currency = 'VND'`.
  - Any touched SQL function sets `search_path = pg_catalog, pg_temp`.
- **Database types & kernel contracts:** Expose `countryCode`, `localizationPack`, and `baseCurrency` in `packages/db/src/schema.ts`, `packages/db/src/generated/database.ts`, `packages/db/test/check-unions.db.test.ts`, `packages/kernel-contract`, `kernel.org.create`, `kernel.org.update`, `my_orgs`, and session bootstrap DTOs. Validate `baseCurrency` against `ludy_kernel.currency` / contract allowlist.
- **Onboarding & Org Settings UI (`apps/app`):**
  - Allow choosing Region/Pack (Vietnam vs Global / International), Country, and Base Currency (USD, EUR, GBP, SGD, AUD, JPY, VND, and other supported currencies).
  - When `localizationPack === 'global'`, hide and do not require Vietnam tax code (MST) or VAT filing period prompts during org creation or settings.
  - When arriving on `app.ludy.so` or with `?region=global`, pre-select Global + USD by default while still allowing the user to switch to Vietnam.
  - Enforce owner/admin RBAC on `kernel.org.update`, accessible controls (>= 44px touch targets on mobile), and full `en` + `vi` i18n coverage.

### Slice 2: Authoritative Localization UI Gating & Mobile Currency Formatting ([#11156](https://github.com/DOS/Ludy/issues/11156))

Depends on Slice 1 (`#11155`) merging to `dev`.

- **Single source of truth:** Add and export authoritative `isVietnamPack(org)` and `isGlobalPack(org)` helpers in `@ludy/kernel-contract`.
- **Operational apps (100% active for Global orgs):** Vy, Messenger, Teamwork (Projects, Tasks, Notes, Meetings, Calendar), CRM, Marketing (Social, Ads, Email), eSign, Analytics.
- **Finance gating (`localizationPack === 'global'`):**
  - Keep Core Multi-Currency Finance active: Overview, Bank & Cash, Invoices/Sales, Bills/Purchases, Expenses, Contacts/Parties, Multi-Currency FX & Revaluation, Budgets, Cashflow, Core Ledger/Reports.
  - Hide Vietnam-only statutory tabs and widgets: VAT/GTGT returns, PIT/TNCN, CIT/TNDN, FCT/Contractor tax, GDT/CQT e-Invoice, TT58/TT99/TT133 statutory packs, Vietnam Tax Calendar, VietQR/Tingee collection, MISA AMIS sync.
  - Guard direct URL navigation to Vietnam-only statutory routes with a clean empty/unavailable state for Global orgs.
  - Show a concise, non-intrusive informational note stating that Core Multi-Currency Finance is active and local tax packs will be added per country on demand.
- **HR gating (`localizationPack === 'global'`):**
  - Keep Core People Ops active: Directory, Leave, Attendance, Contracts/eSign, Expense Claims, Goals.
  - Hide Vietnam-only BHXH/PIT statutory payroll filing views and Vietnam-only holiday defaults.
- **Today Brief & Vy context:**
  - Suppress Vietnam tax deadline cards (`missing_invoice_reminder_day`, VAT/PIT deadlines) for Global orgs.
  - Inject `countryCode`, `localizationPack`, and `baseCurrency` into Vy org context so Vy uses the org's base currency and avoids citing Vietnam tax circulars to Global orgs.
- **Mobile (`apps/mobile`):** Format organization currency displays using `baseCurrency` instead of hardcoded `VND` where applicable.
- **Vietnam parity:** Vietnam orgs (`localizationPack === 'vn'`) keep 100% identical navigation, features, and statutory workflows.

### Slice 3: Host-Aware Marketing Site (`ludy.so` vs `ludy.vn`) ([#11157](https://github.com/DOS/Ludy/issues/11157))

- **Host detection (`apps/web/src/proxy.ts` and `apps/web/src/lib/language.ts`):** Inspect `host` / `x-forwarded-host` to resolve edition (`global` vs `vn`):
  - On `ludy.so` and `www.ludy.so`: default language to English (`en`) unless the visitor explicitly selects `?lang=vi` (persisted via `ludy-lang` cookie).
  - On `ludy.vn`, `www.ludy.vn`, and localhost: keep existing Vietnamese-first / `Accept-Language` behavior.
- **Positioning copy & CTAs:**
  - `ludy.so` serves Global positioning copy (AI-native Business OS for solo founders and small businesses worldwide, Core Multi-Currency Finance, all operational apps, without Vietnam-only hero claims such as TT133, General Department of Taxation, or "in Vietnam") with primary sign-in / get-started CTAs pointing to `https://app.ludy.so`.
  - `ludy.vn` keeps full Vietnam positioning (TT99/TT133, e-Invoice, tax compliance) with primary CTAs pointing to `https://app.ludy.vn`.
- **Compliance & caching invariants:**
  - Chrome Web Store compliance: `/privacy`, `/terms`, and `/support` MUST continue serving directly on both `ludy.vn` and `ludy.so` with zero redirects.
  - Add `Host` (and `X-Forwarded-Host` where applicable) to `Vary` headers whenever response output depends on host so CDN/edge caches never cross-contaminate `ludy.vn` and `ludy.so`.
  - Canonical, metadata, and OpenGraph URLs match the active host. Lighthouse Performance and axe Accessibility CI checks remain green.

### Slice 4: Dual-Domain `app.ludy.so` + `api.ludy.so` Support & Deploy Runbook ([#11158](https://github.com/DOS/Ludy/issues/11158))

- **Frontend API origin map (`apps/app/src/lib/api-base.ts`):**
  - Support optional build-time `VITE_API_URL_ALIASES` (for example, `https://app.ludy.so=https://api.ludy.so`) with fallback to `VITE_API_URL`.
  - Strictly validate every key and value as an origin-only `http(s)` URL (no path, query, fragment, or userinfo) and fail fast at load on malformed config.
  - When `window.location.origin` matches an entry in `VITE_API_URL_ALIASES`, route API requests to the mapped API origin; otherwise fall back to `VITE_API_URL`.
- **Kernel origin allowlist & boot guard (`apps/kernel/src/config.ts`, `apps/kernel/src/http.ts`, `apps/kernel/src/auth*.ts`):**
  - Add `APP_URL_ALIASES` (comma-separated strict origin-only URLs; `https://` required on public deployments).
  - Boot guard: on public deployments, every origin in `APP_URL_ALIASES` MUST also appear in `CORS_ALLOWED_ORIGINS` (matching the existing `APP_URL` invariant); invalid or non-CORS aliases fail boot immediately.
  - Accept `APP_URL` and `APP_URL_ALIASES` for browser session/CSRF origin checks, OAuth login return-to redirects, and invite/magic-link origin validation while rejecting arbitrary unlisted origins.
  - Keep `PUBLIC_URL` (`https://api.ludy.vn`) as the single canonical OAuth/MCP issuer and webhook base URL so existing webhooks, MCP tokens, and OAuth clients do not break.
- **Production deploy runbook (`docs/runbooks/deploy.md`):** Document exact steps for Cloudflare DNS, Vercel `app.ludy.so` custom domain and `VITE_API_URL_ALIASES`, Cloud Run / Cloudflare `api.ludy.so` mapping, kernel `CORS_ALLOWED_ORIGINS` + `APP_URL_ALIASES`, and DOS ID OAuth redirect URI updates.

---

## 3. AI Behavior (Vy) and Degradation

- **Context awareness:** Vy receives `countryCode`, `localizationPack`, and `baseCurrency` in its org context (wired in Slices 1 and 2). For Global orgs, Vy formats monetary examples and summaries in `baseCurrency`, focuses on operational apps plus Core Multi-Currency Finance and Core HR, and does not cite Vietnam statutory tax circulars (TT99, TT133, CQT, BHXH) unless explicitly asked.
- **Single conversational interface:** No new coworker chat panels, no `"Ask <coworker>"` buttons, and no assistant labels on operational coworkers (`Ly`, `Uy`, `Dy`, `My`, `Ty`).
- **AI off / budget exhausted:** All Global Mode flows (onboarding, org settings, multi-currency finance, core HR, dual-domain auth, marketing site) work deterministically with AI disabled or out of budget. No new unmetered model calls are introduced.

---

## 4. Security, Tenancy, and Compatibility Invariants

- **Tenancy & RLS:** `country_code`, `localization_pack`, and `base_currency` live on `ludy_kernel.tenant`, protected by existing tenant isolation, `Runtime.execute()` write path, and owner/admin RBAC on `kernel.org.update`.
- **Origin & CSRF hardening:** No wildcard origins, no prefix-matching bypasses, and no unvalidated redirect hosts. Both `VITE_API_URL_ALIASES` and `APP_URL_ALIASES` require exact origin-only URLs and fail closed on boot/load.
- **Canonical issuer stability:** Keeping `PUBLIC_URL` (`https://api.ludy.vn`) as the sole canonical OAuth/MCP issuer and webhook origin preserves backwards compatibility for all existing integrations.
- **Cache isolation:** `Vary: Host` (and `X-Forwarded-Host` where applicable) prevents edge cache bleed between `ludy.vn` and `ludy.so`.
- **Open-source self-hosting:** `docker compose up` works with zero DOS services; `VITE_API_URL_ALIASES` and `APP_URL_ALIASES` are optional and default cleanly when unset.

---

## 5. Production Gate and Rollout Sequence

1. **Merge Slices 1 to 4 into `dev`:** Each slice ships as its own PR targeting `dev` with full CI verification (including Migrations and hardening, Database tests, Invariant suite from base, and Marketing site axe/Lighthouse checks where applicable).
2. **Verify on `beta`:** Confirm both Vietnam (`ludy.vn` / `app.ludy.vn`) and Global (`ludy.so` / `app.ludy.so`) flows end to end before promotion.
3. **Owner-approved Production runbook (mandatory gate):** Any live Production infrastructure change requires explicit owner approval of the exact runbook step list in the coordinator chat before execution:
   - Cloudflare DNS records for `ludy.so`, `app.ludy.so`, and `api.ludy.so`.
   - Vercel custom domain bindings and `VITE_API_URL_ALIASES` environment configuration.
   - Cloud Run / Cloudflare domain mapping for `api.ludy.so` and kernel env vars (`APP_URL_ALIASES`, `CORS_ALLOWED_ORIGINS`).
   - DOS ID OAuth redirect URI allowlist updates.
4. **Promote `dev -> main` and tag release:** Only after Production verification of all four slices are `#11155`, `#11156`, `#11157`, and `#11158` marked done.
