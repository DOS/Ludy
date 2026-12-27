<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Customer Support Help Center (Trung tâm trợ giúp)

> Plan for [#13306](https://github.com/DOS/Ludy/issues/13306) (Slice 1), [#13307](https://github.com/DOS/Ludy/issues/13307) (Slice 2), and [#13308](https://github.com/DOS/Ludy/issues/13308) (Slice 3). Owner decision 2026-12-27: all three slices approved, with the `"Trợ giúp"` / `"Help Center"` menu item placed directly under `"Hộp thư"` (`social/inbox`) in the CRM sub-sidebar. Design and security contract for the open-source AGPL Ludy repo (runs on `docker compose up` with zero DOS-only services).

## 1. Goal and Product Fit

Vietnamese one-person companies and SMEs answer the same support questions every week across Zalo, Facebook, email, and their website (returns, warranty, shipping, and payment methods). Today, support reps retype those answers or paste external links outside Ludy.

Customer Support Help Center adds a zero-setup, 1-click public FAQ portal inside the CRM app (`crm` module):

- **Fit:** Serves a recurring weekly/monthly SME customer support workflow (publishing FAQ policies, answering repetitive support questions, and deflecting common inquiries).
- **Smallest slice (zero setup):** Uses `ludy_kernel.tenant.slug` automatically at `/-/help/<org-slug>`, ships 4 editable starter Vietnamese FAQ templates (Chính sách đổi trả, Bảo hành, Giao hàng, Thanh toán), and enables in one click with sensible defaults.
- **AI-off deterministic core:** Publishing collections/articles, public portal browsing, accent-insensitive Vietnamese search, helpful/unhelpful voting, Inbox quick-insert, and Slice 3 website escalation all work 100% with AI turned off.
- **Vy single-interface rule:** Per [AGENTS.md](../../AGENTS.md) and owner decisions 2026-11-10 / 2026-12-12, Vy (`gm`) remains the only user-facing conversational Q&A and task-dispatch interface across Ludy. Operational coworker Dy performs grounded citation retrieval in Slice 2 (`ludy_help_articles_search`) inside existing `ludy_conversation_reply` proposals; Help Center adds zero `"Hỏi Dy"` buttons, coworker chat drawers, or chat switchers.

## 2. Three-Slice Roadmap

| Slice | Issue | Scope | Key Security Gate |
|---|---|---|---|
| **Slice 1** | [#13306](https://github.com/DOS/Ludy/issues/13306) | Core Help Center admin (`/$slug/help-center`), 4 VN starter FAQs, public FAQ portal (`/-/help/$orgSlug`, `/-/help/$orgSlug/$articleSlug`), accent-insensitive Vietnamese search, helpful/unhelpful votes, deterministic Inbox quick-insert picker | Step 0 pre-registrations in `rls-matrix`, `org-app-public-definers`, `route-coverage`, `app-gate-routes`, and `tools/ci/protected-paths.mjs`; uniform opaque 404 when disabled, missing, or `crm` off/unentitled |
| **Slice 2** | [#13307](https://github.com/DOS/Ludy/issues/13307) | Dy MCP read (`crm.mcp.help_articles` -> `ludy_help_articles_search`) for grounded citations in `ludy_conversation_reply` proposals; metered 1-click `"Đề xuất bài FAQ từ hội thoại này"` Inbox draft extraction with PII scrubbing | Separate Step 0 pre-registration in `mcp-scope.db.test.ts` (`CRM_READS` -> `REACHABLE`); owner/admin company grants only; `tainted: true`, `<= 10` rows, `<= 2000` char excerpts, zero PII, human approval mandatory |
| **Slice 3** | [#13308](https://github.com/DOS/Ludy/issues/13308) | Embeddable Help Center mode (`/-/help/$orgSlug?embed=1`) with strict `embed_allowed_origins` `frame-ancestors` CSP + copyable launcher snippet; website escalation form posting to `web_inquiry` virtual Inbox channel | Separate Step 0 pre-registration for `POST /api/help-center/:orgSlug/inquiry` and its public definer; `bio_inquiry_guard` hardening (`sender_unverified = true`, `party_id = NULL`, PDPL consent, HMAC challenge, per-IP/org rate limits, `isAutomated` bot drop) |

## 3. Navigation, UX, and Rendering

- **CRM sub-sidebar placement:** Add `"Trợ giúp"` / `"Help Center"` (`/$slug/help-center`) directly under `"Hộp thư"` (`social/inbox`) in `packages/kernel-contract/src/screens.ts` and `apps/app/src/lib/apps.ts` (`ITEM_ORDER.crm: ['social/inbox', 'help-center', 'contacts', 'deals', 'bookings']`).
- **Admin workspace (`/$slug/help-center`):**
  - 1-click enable/disable toggle, public URL preview (`/-/help/<org-slug>`) with copy button, portal title/subtitle/support email/optional booking event type settings, and 1-click seed button for 4 starter Vietnamese FAQ templates.
  - Collection CRUD (create, edit, reorder `position`, archive) and Markdown article editor (title, slug, summary, `body_md`, collection assignment, `draft` / `published` / `archived` status, helpfulness counters).
  - Responsive layout tested at desktop (`1440px`) and mobile (`375px`) with >= 44px touch targets and full keyboard/focus accessibility.
- **Public FAQ portal (`/-/help/$orgSlug` and `/-/help/$orgSlug/$articleSlug`):**
  - Renders Markdown safely using the existing React Markdown renderer (`apps/app/src/lib/markdown.tsx`, `<Markdown />`): zero raw HTML parsing, Trusted Types compliant, external links use `rel="noopener noreferrer nofollow"` and `referrerPolicy="no-referrer"`.
  - Accent-insensitive Vietnamese search (matches both accented and unaccented queries against published title, summary, and body).
  - Single-click helpful / unhelpful feedback buttons (`POST /api/help-center/:orgSlug/articles/:articleSlug/vote`).
- **Inbox quick-insert (Slice 1, AI-off):**
  - `"Chèn bài trợ giúp"` button inside the Customer Inbox reply composer (`apps/app/src/components/inbox/*`) opens a searchable picker over published Help Center articles and inserts the article title + canonical public URL directly into the reply textarea without calling any LLM.

## 4. Data Model and Tenancy Contract (`ludy_crm`)

Slice 1 adds three tenant tables in `supabase/migrations/<14-digit UTC>_ludy_crm_help_center.sql`. Every table carries `org_id uuid NOT NULL`, `PRIMARY KEY (org_id, id)`, RLS via `ludy_kernel.apply_tenant_rls`, `org_id`-led composite foreign keys backed by indexes, `timestamptz` timestamps only, and `ludy_kernel.org_purge` cleanup coverage. All writes go exclusively through `Runtime.execute()` (`packages/kernel-runtime`).

### 4.1 `ludy_crm.help_center_settings` (1 row per org)

| Column | Type / Constraint | Notes |
|---|---|---|
| `org_id` | `uuid NOT NULL` | Tenant scope, `PRIMARY KEY (org_id, id)`, `UNIQUE (org_id)` |
| `id` | `uuid NOT NULL` | Row identifier |
| `enabled` | `boolean NOT NULL DEFAULT false` | Public portal gate; off by default until owner/admin enables |
| `title` | `text NOT NULL DEFAULT 'Trung tâm trợ giúp'` | Portal heading shown on `/-/help/:orgSlug` |
| `subtitle` | `text NOT NULL DEFAULT ''` | Optional short subtitle |
| `support_email` | `text` | Optional public support contact email |
| `booking_event_type_id` | `uuid` | Optional composite FK `(org_id, booking_event_type_id)` to `ludy_crm.event_type (org_id, id)` |
| `embed_enabled` | `boolean NOT NULL DEFAULT false` | Slice 3 iframe embed toggle (kept false in Slice 1) |
| `embed_allowed_origins` | `text[] NOT NULL DEFAULT '{}'::text[]` | Slice 3 strict `https://<host>[:port]` origin allowlist |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT now()` | Audit timestamps |

### 4.2 `ludy_crm.help_collection`

| Column | Type / Constraint | Notes |
|---|---|---|
| `org_id`, `id` | `uuid NOT NULL` | `PRIMARY KEY (org_id, id)` |
| `slug` | `text NOT NULL` | `UNIQUE (org_id, slug)`, URL-safe lowercase slug regex |
| `title` | `text NOT NULL` | Collection display title |
| `description` | `text NOT NULL DEFAULT ''` | Optional short description |
| `position` | `integer NOT NULL DEFAULT 0` | Display ordering |
| `archived_at` | `timestamptz` | Soft archive timestamp; archived collections never appear publicly |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT now()` | Audit timestamps |

### 4.3 `ludy_crm.help_article`

| Column | Type / Constraint | Notes |
|---|---|---|
| `org_id`, `id` | `uuid NOT NULL` | `PRIMARY KEY (org_id, id)` |
| `collection_id` | `uuid` | Composite FK `(org_id, collection_id)` to `ludy_crm.help_collection (org_id, id)` (backed by `(org_id, collection_id)` index) |
| `slug` | `text NOT NULL` | `UNIQUE (org_id, slug)`, URL-safe lowercase slug regex |
| `title` | `text NOT NULL` | Article heading |
| `summary` | `text NOT NULL DEFAULT ''` | Short excerpt shown in search results and cards |
| `body_md` | `text NOT NULL DEFAULT ''` | Markdown body rendered safely via `<Markdown />` |
| `status` | `text NOT NULL DEFAULT 'draft'` | `CHECK (status IN ('draft', 'published', 'archived'))` |
| `position` | `integer NOT NULL DEFAULT 0` | Ordering within collection |
| `helpful_yes` | `integer NOT NULL DEFAULT 0` | `CHECK (helpful_yes >= 0)` |
| `helpful_no` | `integer NOT NULL DEFAULT 0` | `CHECK (helpful_no >= 0)` |
| `published_at` | `timestamptz` | Set when published |
| `updated_by` | `uuid` | Internal author/editor id; never returned by any public definer |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT now()` | Audit timestamps |

## 5. Public Edge and Security Contract

- **App-switch and billing entitlement gate (ADR-0053):**
  - Extend `ludy_crm.public_page_org(p_kind text, p_key text)` with branch `p_kind = 'help_center'`: validates `length(p_key) <= 60` and slug regex, checks `ludy_kernel.tenant.status = 'active'`, `ludy_kernel.org_app_on(t.org_id, 'crm')`, and `ludy_crm.help_center_settings.enabled = true`.
  - Every public handler in `apps/kernel/src/help-center-public.ts` calls `publicPageAllowed(runtime, { module: 'crm', kind: 'help_center' }, orgSlug)` (which invokes `ludy_crm.public_page_org` and `runtime.appEntitled(orgId, 'crm')`) before querying or voting, returning a uniform opaque `404` when disabled, unentitled, missing, or off.
- **Narrow `SECURITY DEFINER` SQL functions:**
  - Every definer sets `search_path = pg_catalog, pg_temp`, runs `REVOKE ALL` from `PUBLIC` and all `ludy_%` / `crove_%` roles, and `GRANT EXECUTE` strictly to `ludy_app`.
  - Each definer enforces `ludy_kernel.org_app_on(org_id, 'crm')`, `tenant.status = 'active'`, and `help_center_settings.enabled = true` directly in SQL, and never returns `org_id`, drafts, archived collections/articles, or `updated_by` PII:
    1. `ludy_crm.help_center_public_list(text, text)` (`org_slug`, `query`)
    2. `ludy_crm.help_center_public_article(text, text)` (`org_slug`, `article_slug`)
    3. `ludy_crm.help_article_public_vote(text, text, boolean)` (`org_slug`, `article_slug`, `helpful`)
- **HTTP edge (`apps/kernel/src/help-center-public.ts`, protected path):**
  - `GET /api/help-center/:orgSlug`: returns portal settings summary, active collections, and published articles (filtered by optional `?q=` accent-insensitive search), rate-limited per IP, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex`, strict `PUBLIC_PAGE_CSP`.
  - `GET /api/help-center/:orgSlug/articles/:articleSlug`: returns one published article from a non-archived collection (or uniform opaque `404` for drafts, archived items, disabled portals, or unknown slugs), same rate limits and security headers.
  - `POST /api/help-center/:orgSlug/articles/:articleSlug/vote`: JSON body `{ helpful: boolean }` with small body cap, per-IP and per-org/article rate limits, drops automated/bot traffic via `isAutomated(userAgent)` from `apps/kernel/src/public-edge.ts` without incrementing counters, and returns uniform opaque `404` when ineligible.

## 6. Slice 2 (Dy Citations and Metered FAQ Draft Extraction) and Slice 3 (Embed + `web_inquiry`)

- **Slice 2 (`#13307`):**
  - Pre-registers `crm.mcp.help_articles:ludy.read` in `apps/kernel/test/invariant/mcp-scope.db.test.ts` (`CRM_READS` -> `REACHABLE`) in its own Step 0 PR.
  - Exposes `ludy_help_articles_search` through `apps/kernel/src/mcp-endpoint.ts` strictly for `owner`/`admin` company grants with `ludy.read`, returning published articles only when Help Center is enabled, every org-authored string marked `tainted: true`, sanitized via `plainLine`/`plainText`, bounded (`<= 10` rows, excerpt `<= 2000` chars), zero PII, with canonical URL `${PUBLIC_URL}/-/help/${orgSlug}/${articleSlug}`.
  - Updates Dy instructions so `ludy_conversation_reply` proposals cite verified Help Center links; human approval remains mandatory before any outbound customer message is sent.
  - Adds `"Đề xuất bài FAQ từ hội thoại này"` in Customer Inbox routed through `packages/agent` and the AI budget meter (`AiMeter`), hidden/disabled when AI is off, scrubbing customer PII (names, phones, emails, order IDs) and creating a `status = 'draft'` article via `Runtime.execute()` for human review and explicit publish.
- **Slice 3 (`#13308`):**
  - Pre-registers `POST /api/help-center/:orgSlug/inquiry` and its public definer in a dedicated Step 0 PR before Slice 3 implementation.
  - Enables `/-/help/$orgSlug?embed=1` with dynamic `frame-ancestors` CSP restricted strictly to `help_center_settings.embed_allowed_origins` (`https://<host>[:port]` validation matching `projects-public-roadmap.ts` / `email-signup.ts`; emits `frame-ancestors 'none'` when `embed_enabled = false` or allowlist is empty).
  - Escalates unresolved visitor searches into the CRM Customer Inbox under virtual channel `provider = 'web_inquiry'` with `bio_inquiry_guard` hardening (`sender_unverified = true`, `party_id = NULL`, mandatory Vietnam PDPL consent checkbox, strict body caps, per-IP and per-org `WindowRateLimiter`, zero-CAPTCHA HMAC challenge via `apps/kernel/src/public-edge.ts`, `isAutomated` bot drop, and `publicPageAllowed` opaque `404` when off). Never echoes existing customer or thread data back to the unauthenticated visitor.

## 7. Step 0 Invariant Pre-Registrations (Slice 1)

Because CI runs `Invariant suite (from base)` on every protected-path PR ([docs/security/invariant-suite.md](../security/invariant-suite.md)), Slice 1 lands in two steps:

1. **Step 0 PR (spec + purely additive pre-registrations on `dev`, `Refs #13306`):**
   - `apps/kernel/test/invariant/rls-matrix.db.test.ts`: `PENDING_TABLES` (alphabetically sorted) and `ROW_FACTORIES` for `ludy_crm.help_article`, `ludy_crm.help_center_settings` (`noInsertControl` for `UNIQUE (org_id)`), and `ludy_crm.help_collection`.
   - `apps/kernel/test/invariant/org-app-public-definers.db.test.ts`: `PENDING_CHECKED` entries (`app: 'crm'`, `mode: 'direct'`, `entitlement: 'public_page_gate'`, `callerFile: 'help-center-public.ts'`) for `ludy_crm.help_center_public_list(text,text)`, `ludy_crm.help_center_public_article(text,text)`, and `ludy_crm.help_article_public_vote(text,text,boolean)`.
   - `apps/kernel/test/invariant/route-coverage.test.ts` and `apps/kernel/test/invariant/app-gate-routes.test.ts`: `PENDING` and `CLASSES` (`app: 'pending'`, `gate: 'pending'`) for `/api/help-center/:orgSlug`, `/api/help-center/:orgSlug/articles/:articleSlug`, and `/api/help-center/:orgSlug/articles/:articleSlug/vote`, plus once-registered HTTP method pins (GET-only for list/article, POST-only for vote).
   - `tools/ci/protected-paths.mjs` and `tools/test/protected-paths.test.ts`: register `apps/kernel/src/help-center-public.ts` under `public-link capability resolver` so `public-edge-drift.test.ts` passes from base on Slice 1.
   - `docs/security/invariant-suite.md`: record the Step 0 pre-registration and list `help-center-public.ts` in the full protected paths summary.
2. **Step 1 PR (Slice 1 implementation on `dev`, `Refs #13306`):**
   - Lands migration, `modules/crm` commands/queries, `packages/kernel-contract` types/screens, `apps/kernel/src/help-center-public.ts` + `http.ts` mounts, CRM admin UI, public FAQ pages, Inbox quick-insert picker, DB/invariant/UI tests, and graduates all Step 0 pending entries into active checks.
