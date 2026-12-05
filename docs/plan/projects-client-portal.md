# Projects Client Portals (`#2603`): Plan

> **Status: Accepted** (owner JOY approved decisions `D-1` to `D-4` as `Option A` on `2026-12-02 15:11+07:00`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7339157337) and [#2603 comment](https://github.com/DOS/Ludy/issues/2603#issuecomment-7339157452)). Date: 2026-12-02. Target milestone: `M3 Paid pilot`, line `line:projects`, `priority:P2`, plan & ADR issue [#2603](https://github.com/DOS/Ludy/issues/2603) (`Step 0` [#5892](https://github.com/DOS/Ludy/issues/5892), `Slice 1` [#5893](https://github.com/DOS/Ludy/issues/5893), and `Slice 2` [#5894](https://github.com/DOS/Ludy/issues/5894)).
>
> Builds on [projects.md](projects.md), [projects-v2.md](projects-v2.md), [projects-public-roadmap.md](projects-public-roadmap.md), [projects-workload.md](projects-workload.md), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0029](../adr/0029-agents-positions-and-org-chart.md), [ADR-0031](../adr/0031-module-enablement.md), [ADR-0034](../adr/0034-outbound-email.md), [ADR-0048](../adr/0048-projects-on-kernel-tasks.md), [ADR-0049](../adr/0049-member-scoped-vy.md), [ADR-0053](../adr/0053-per-org-app-enablement.md), [ADR-0054](../adr/0054-rebrand-internal-crove-identifiers-to-ludy.md), [ADR-0056](../adr/0056-projects-v2-cycles-columns-dependencies-privacy.md), [ADR-0057](../adr/0057-projects-public-roadmap-ideas-voting-changelog.md), [ADR-0061](../adr/0061-projects-workload-and-capacity.md), [DESIGN.md](../../DESIGN.md) (Section 1.1), and [scope.md](../product/scope.md). Governing decision record: [ADR-0062](../adr/0062-projects-client-portal-links.md) (`Accepted`). Vietnamese owner summary: [projects-client-portal.vi.md](projects-client-portal.vi.md).

---

## 1. Goal, OPC/SME Fit (`scope.md`), Distinction from Public Roadmap (`#4397`), and Non-Goals

### 1.1 Product goal

Vietnamese SME creative/marketing agencies, accounting and legal advisory firms, software/implementation boutiques, and solo freelancers running client deliveries inside Ludy Teamwork (`modules/projects`) regularly face one weekly friction: clients keep messaging on Zalo or email asking "how far along is deliverable X?" or "what do you need me to review this week?". Copying screenshots or exporting spreadsheets wastes hours, while inviting clients into the internal workspace risks exposing internal task chatter, staff capacity, hourly rates, private notes, or other clients' work.

`#2603` delivers **Projects Client Portals**: a lean, opt-in per-project client sharing link (`/-/portal/:token`) backed by a strict per-task allowlist (`ludy_projects.portal_task`), human-published client progress updates (`ludy_projects.portal_update`), optional 6-digit email OTP protection for sensitive engagements, optional deliverable feedback/sign-off (`ludy_projects.portal_feedback`), and bounded `Vy` status drafting (`projects.portal_status_draft`).

### 1.2 Explicit distinction from Public Roadmap (`#4397`)

Client Portals (`#2603`) and Public Roadmap ([projects-public-roadmap.md](projects-public-roadmap.md), `#4397`, [ADR-0057](../adr/0057-projects-public-roadmap-ideas-voting-changelog.md)) solve two completely different problems and never share tables or URLs:

| Dimension | Public Roadmap (`#4397`, `ADR-0057`) | Client Portals (`#2603`, `ADR-0062`) |
| --- | --- | --- |
| **Audience & purpose** | Broad product user base: collect public feature ideas, upvotes, 3-stage roadmap, and shipped changelog (`/-/roadmap/:orgSlug/:boardSlug`) | Specific named client of one project: track curated deliverables, due dates, progress updates, and optional sign-off (`/-/portal/:token`) |
| **Addressability** | Guessable org + board slugs (`:orgSlug/:boardSlug`) | Unguessable 256-bit capability token (`43`-char base64url), stored hashed (`token_hash`) with expiry and instant revoke |
| **Private projects (`#2604`)** | Strictly forbidden (`ROADMAP_PRIVATE_PROJECT_FORBIDDEN` refuses linking `visibility = 'private'` projects) | Supported when an authorized project member (`project_visibility` + `le_scope` satisfied) explicitly curates a per-task allowlist |
| **Data source** | Separate `roadmap_item` records synced only by stage | Explicit opt-in `portal_task` allowlist pointing to chosen project tasks with optional `client_title` and `client_summary` overrides |

### 1.3 Explicit non-goals

To preserve OPC/SME simplicity and avoid enterprise bloat or security sprawl, the following are explicitly out of scope:

- **Zero external user accounts or passwords:** Clients never register Ludy accounts, set passwords, or receive workspace `tenant_member` roles.
- **Zero guest seat billing or workspace invites:** Portal links carry zero billing seats and zero access to `/o/$slug/*`.
- **Zero multi-tenant agency consoles, custom CNAME domains, or external SSO/SAML:** Links always serve under Ludy's origin (`/-/portal/:token`) using the org's existing optional branding (`PageBrand`).
- **Zero automatic exposure of whole projects or internal records:** Enabling a portal link exposes zero tasks until a member explicitly adds tasks to `portal_task`, and **never** exposes internal `ludy_kernel.task_comment`, assignees/seats/emails, `member_capacity`, `time_entry` hourly rates or billing logs, `ludy_notes.note`, or non-allowlisted tasks.
- **Zero client task creation or direct status mutation:** Clients never create `ludy_kernel.task` rows, reorder internal boards, or change `ludy_kernel.task.status` directly.

### 1.4 OPC/SME scope gate ([scope.md](../product/scope.md))

| Gate | Requirement | How this plan passes |
| --- | --- | --- |
| **1. Fit** | Weekly or monthly workflow for OPC/SME owners and 3-30 person teams | Sharing project progress and collecting deliverable sign-off from external clients happens weekly in Vietnamese agencies, accounting/legal firms, and solo service practices. Enterprise multi-client portals, custom CNAMEs, SAML/SSO, and paid guest seats stay out of scope. |
| **2. Smallest useful slice** | Works for one person with defaults and zero setup | Zero portal links exist by default. Creating a link takes one click with SME defaults (`30`-day expiry, `allow_client_feedback = false`, `show_due_date = true`, empty `allowed_emails`), and picking tasks from the project populates the client view immediately. |
| **3. AI part named** | Named coworker action per screen, metered under `AI_FEATURES`, 100% AI-off parity | Named coworker `Vy` (`gm` per [DESIGN.md](../../DESIGN.md) Section 1.1) provides `projects.portal_status_draft` (`AI_FEATURES` `'projects'`, `metered(...)`, `tools: []`) to draft a plain-Vietnamese client progress update from allowlisted tasks and client feedback. With AI off or budget spent, link sharing, allowlist curation, OTP verification, feedback, and manual progress updates work 100%. |
| **4. Human approval** | Humans confirm external exposure, feedback replies, and AI drafts | A member explicitly selects every task in `portal_task`, explicitly sets `allow_client_feedback` or `allowed_emails`, explicitly clicks `projects.portal.publish_update` to publish any `Vy` draft, and explicitly replies to client feedback inside Ludy. |
| **5. Proportionate security** | Capability hashing, `SECURITY DEFINER`, RLS, `#2604`, `#285`, fail-closed AI | 256-bit `token_hash` (SHA-256 only), `publicPageAllowed` + `org_app_on`, uniform `404`/`null`, optional 6-digit email OTP (`MACHINERY` `portal_otp`, zero CAPTCHA per `#203`, HttpOnly signed cookie), `#2604` `project_visibility` + `le_scope`, `apply_tenant_rls` + `#285` `agent_write_guard` + `briefing_sealed_closed`, `tainted = true` feedback (`ADR-0018`), and strict `summaryNumbersOutside` / `draftLinksOutside` / injection guards. |

---

## 2. Security, Capability Links, Per-Task Allowlist, and `#2604` Isolation

### 2.1 Capability-token and `publicPageAllowed` pattern (`review-link.ts`, `quote-link.ts`, `minutes-link.ts`)

Client Portals reuse Ludy's proven capability-link architecture (`apps/kernel/src/review-link.ts`, `apps/kernel/src/quote-link.ts`, `apps/kernel/src/minutes-link.ts`, and `apps/kernel/src/public-page-gate.ts`):

1. **256-bit capability token stored only as SHA-256 (`token_hash`):**
   - Link creation (`projects.portal.link.create`) and rotation (`projects.portal.link.rotate`) generate 32 cryptographically random bytes encoded as a **43-character base64url** string (`^[A-Za-z0-9_-]{43}$`).
   - PostgreSQL stores **only** `token_hash` (`pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(token, 'UTF8')), 'hex')`, `^[0-9a-f]{64}$`). The plaintext token is returned in the command result **once** at creation or rotation and is never stored or re-read afterward.
2. **Default 30-day expiry and instant revoke/rotate:**
   - `expires_at timestamptz NOT NULL` defaults to `now() + 30 days` (configurable within bounded `1..365` days).
   - `revoked_at timestamptz` enables instant 1-click revocation (`projects.portal.link.revoke`). Rotating (`projects.portal.link.rotate`) revokes the prior link (or replaces its `token_hash` and resets `expires_at` atomically while preserving curated `portal_task` rows on the portal link ID; keeping rotation on the same `portal_link` row preserves curated tasks and published updates while invalidating the old token immediately).
3. **App enablement and billing gate (`publicPageAllowed`, `ADR-0053`):**
   - `apps/kernel/src/public-page-gate.ts` extends `PublicPageSpec` with `{ module: 'projects'; kind: 'portal_link' }`, calling `SELECT ludy_projects.public_page_org('portal_link', key)` and verifying `runtime.appEntitled(orgId, 'projects')`.
   - `ludy_projects.public_page_org('portal_link', key)` validates the 43-char shape, matches `token_hash`, confirms `tenant.status = 'active'`, `ludy_kernel.org_app_on(t.org_id, 'projects')`, `revoked_at IS NULL`, `expires_at > now()`, and confirms `created_by` remains an active `ludy_kernel.tenant_member` of that org (matching `ludy_meetings.public_page_org` in `20270404140000_ludy_meetings_public_page_org_lookup.sql` so offboarded/removed staff links fail closed).
4. **Uniform `404` / `null` responses and security headers:**
   - All public portal endpoints take `{ token, ... }` in the **`POST` JSON body** (never in query parameters, matching `review-link.ts`, `quote-link.ts`, and `minutes-link.ts`) and return the exact same `404` / `null` for malformed tokens, unknown tokens, revoked links, expired links, disabled `projects` module, unentitled orgs, or removed creators.
   - Public responses set `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, and `frame-ancestors 'none'`.
5. **Rate limits and body size caps:**
   - Edge `RateLimiter` (`apps/kernel/src/http.ts`) enforces **`60/min`** on `POST /api/projects/portal/view`, **`10/min`** on `POST /api/projects/portal/feedback`, **`5/min`** per IP/token and **`3/min`** per email bucket on `POST /api/projects/portal/otp/request`, and **`10/min`** on `POST /api/projects/portal/otp/verify`, paired with DB rolling hourly caps inside `ludy_projects.portal_otp` and strict body size caps (`2 KB` for view/OTP, `8 KB` for feedback).

### 2.2 Optional `allowed_emails` + 6-digit email OTP gate (`MACHINERY` `portal_otp`, zero CAPTCHA `#203`)

- When `portal_link.allowed_emails` is `NULL` (or empty), the 256-bit capability token itself grants read access (and feedback access if `allow_client_feedback = true`).
- When a team sets `allowed_emails` (1 to 10 normalized lowercase valid email addresses):
  1. `POST /api/projects/portal/view` verifies the capability token, sees `requiresOtp: true`, and checks for a valid **`HttpOnly`, `Secure` (over HTTPS), `SameSite=Lax` signed session cookie** bound via HMAC-SHA256 (key derived from `CredentialBroker` / auth secret) to `(portalLinkId, emailHash, exp)` (default 24h TTL, never exceeding `portal_link.expires_at`).
  2. Without a valid session cookie matching one of `portal_link.allowed_emails` (checked against current `allowed_emails` on every request so removing an email from `allowed_emails` revokes their session immediately), `portal/view` returns **only** `{ requiresOtp: true, org, brand, expiresAt }` with **zero** project name, **zero** tasks, **zero** updates, and **zero** feedback.
  3. Client submits their email to `POST /api/projects/portal/otp/request`. Per `#203`, **zero CAPTCHA** is used. To prevent enumerating `allowed_emails`, the endpoint validates token + email syntax, checks `ludy_kernel.mail_suppression` (`scope = 'all'`), enforces per-IP/token/email rate limits, and returns an identical opaque `{ sent: true }` response whether or not the email matches `allowed_emails`; it only generates and mails the 6-digit CSPRNG OTP (via [ADR-0034](../adr/0034-outbound-email.md) `kernel-mail-send`, storing only `otp_sha256` with 10-minute TTL and `attempts = 0` inside `ludy_projects.portal_otp`) when the email is in `allowed_emails` and not suppressed.
  4. Client submits the 6-digit code to `POST /api/projects/portal/otp/verify`. On constant-time SHA-256 match (`attempts < 5`, locked on 5th failed attempt), server marks `verified_at`, mints the HMAC-signed `HttpOnly` cookie scoped to `/api/projects/portal`, and unlocks the view.

### 2.3 Tenant tables and per-task allowlist isolation (`ludy_projects.portal_*`)

All four tenant tables below carry `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE`, `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`, `PRIMARY KEY (org_id, id)`, composite FKs led by `org_id` with supporting btree indexes (`packages/db/test/invariant/conformance.db.test.ts`), `ludy_kernel.apply_tenant_rls(...)`, `briefing_sealed_closed`, and `RESTRICTIVE project_visibility` (`#2604`):

#### 1. `ludy_projects.portal_link` (Slice 1)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation key (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Stable link ID |
| `project_id` | `uuid NOT NULL` | Parent project (`CONSTRAINT portal_link_project_fk FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `label` | `text NOT NULL CHECK (pg_catalog.length(label) BETWEEN 1 AND 120 AND label = pg_catalog.btrim(label))` (`pii`) | Internal/client-facing label (for example `"Acme Corp Q4 Portal"`) |
| `token_hash` | `text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$')` | SHA-256 hex digest of 43-char capability token (`UNIQUE (token_hash)` for fast lookup, `UNIQUE (org_id, project_id, id)` for composite child FKs) |
| `allowed_emails` | `text[]` (`CHECK (allowed_emails IS NULL OR pg_catalog.cardinality(allowed_emails) <= 10)`) (`pii`) | Optional 1..10 email allowlist enabling 6-digit email OTP gate |
| `allow_client_feedback` | `boolean NOT NULL DEFAULT false` | Opt-in toggle enabling client sign-off/comments (Slice 2) |
| `show_due_date` | `boolean NOT NULL DEFAULT true` | Whether allowlisted tasks display `task.due` on the portal |
| `expires_at` | `timestamptz NOT NULL` | Default `now() + 30 days` |
| `revoked_at` | `timestamptz` | Instant revoke timestamp |
| `created_by` | `uuid NOT NULL` | Creator (`CONSTRAINT portal_link_creator_fk FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE`) |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Audit timestamps |

#### 2. `ludy_projects.portal_task` (Slice 1)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation key (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Allowlist entry ID |
| `portal_link_id` | `uuid NOT NULL` | Target portal link (`CONSTRAINT portal_task_link_fk FOREIGN KEY (org_id, project_id, portal_link_id) REFERENCES ludy_projects.portal_link (org_id, project_id, id) ON DELETE CASCADE`) |
| `project_id` | `uuid NOT NULL` | Same project (`CONSTRAINT portal_task_project_fk FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `task_id` | `uuid NOT NULL` | Curated task (`CONSTRAINT portal_task_task_fk FOREIGN KEY (org_id, project_id, task_id) REFERENCES ludy_projects.project_task (org_id, project_id, task_id) ON DELETE CASCADE`) |
| `client_title` | `text CHECK (client_title IS NULL OR (pg_catalog.length(client_title) BETWEEN 1 AND 200 AND client_title = pg_catalog.btrim(client_title)))` (`pii`) | Optional client-friendly title override replacing internal `ludy_kernel.task.title`. Required (non-blank) for a task made from a meeting (a `source_ref` type starting with `meetings.`, or an occurrence of a recurring series of one, which keeps the type in `source_ref.via`): the public view shows such a task only under it and leaves it off the page without one, so the meeting's own wording never reaches the client (#6107). A project saved as a template leaves such tasks out of the snapshot (`meetings.*` `type` or `via`, plus `projects.roadmap_item` tasks supported by a `meetings.meeting` signal, #6163), since a task made from the template would carry no marker and templates are org-wide (`projects.template.list`). The rule also covers (#6123, #6173, #6163): occurrences of a recurring series made before #6121, which a one-off backfill in the migration stamps with the `via` of their origin; a task made from a roadmap item that a meeting signal supports (stamped with `via = 'meetings.meeting'` at conversion in #6173, plus `roadmap_signal` check); and pre-#6121 custom templates cleaned up by `20270501130000_ludy_projects_template_meeting_title_cleanup.sql`, which drops matching meeting-derived steps from `template_tasks` (no provenance marker on `template_tasks`) and stamps `source_ref.via` on pre-cleanup tasks already instantiated from those templates. Accepted limits, for the Projects PO to sign off: (a) an occurrence whose predecessor was deleted cannot be traced to its origin and stays unmarked, and so does a loop of occurrences (neither can come from the app); (d) a task made from a roadmap item converted before #6173 without `via` is held back by the item's meeting signals as they stand when the page is read; (b) pre-#6121 template cleanup relies on `projects.template.create` audit rows (`sourceProjectId`) and live source project tasks: if the audit row is absent, the source project or meeting task was deleted before cleanup, or the step was typed manually (`tasks: [...]`), no provenance link exists; (c) meeting text a person copied into a task by hand carries no provenance at all. For (b) limits and (c) the add and edit forms show the exact title the client will see before the member shares it |
| `client_summary` | `text CHECK (client_summary IS NULL OR pg_catalog.length(client_summary) <= 2000)` (`pii`) | Optional client-facing deliverable note (never exposes internal `task.description`) |
| `sort_order` | `integer NOT NULL DEFAULT 0` | Display ordering inside the portal |
| `added_by` | `uuid` | Member who allowlisted the task |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Timestamps |

- **Unique & index:** `CONSTRAINT portal_task_uq UNIQUE (org_id, portal_link_id, task_id)` and `CONSTRAINT portal_task_link_id_uq UNIQUE (org_id, portal_link_id, id)` plus btree indexes supporting `project_id`, `task_id`, and `(org_id, portal_link_id, sort_order)`.
- **Creator visibility, `#2604` privacy, and `le_scope` enforcement:**
  - Inside `Runtime.execute()` (`projects.portal.link.create`, `projects.portal.task.add`), the command executes in the caller's `ludy_tenant` context. PostgreSQL RLS (`project_visibility` on `ludy_projects.*`, `private_project_scope` + `le_scope` on `ludy_kernel.task`) guarantees a non-member of a `#2604` `private` project or an entity-limited user without access to a task's legal entity is refused with `TASK_NOT_FOUND` / `OUTSIDE_LEGAL_ENTITY` and can never add an invisible task or mint a portal link for an invisible project.
  - Because `ludy_projects.portal_task` carries `project_id` and enforces `RESTRICTIVE project_visibility`, internal reads of `portal_link`, `portal_task`, `portal_feedback`, and `portal_update` stay strictly hidden from non-members of `private` projects (`projects-private.db.test.ts`).
- **Zero internal data leakage in `ludy_projects.portal_link_view` (`SECURITY DEFINER`):**
  - Returns **only**: `org` name, `brand` (`PageBrand | null`), `portalLabel`, `expiresAt`, `allowClientFeedback`, `showDueDate`, curated `tasks` (`id`, `title = COALESCE(pt.client_title, t.title)`, `summary = pt.client_summary`, `status = t.status`, `due = CASE WHEN link.show_due_date THEN t.due ELSE NULL END`), published `updates` (`portal_update` where `status = 'published'`), and `feedback` (`portal_feedback` summary without raw emails).
  - **NEVER** queries or returns `ludy_kernel.task_comment`, `ludy_kernel.task.description`, `ludy_kernel.task.assignee_position_id`, `ludy_kernel.position`, `ludy_kernel.tenant_member` emails/names, `ludy_projects.member_capacity`, `ludy_projects.time_entry`, `ludy_notes.note`, or tasks absent from `portal_task`.

#### 3. `ludy_projects.portal_feedback` (Slice 2)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation key (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Feedback row ID |
| `portal_link_id` | `uuid NOT NULL` | Parent portal link (`FOREIGN KEY (org_id, project_id, portal_link_id) REFERENCES ludy_projects.portal_link (org_id, project_id, id) ON DELETE CASCADE`) |
| `project_id` | `uuid NOT NULL` | Project (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `portal_task_id` | `uuid` | Optional link to a specific allowlisted task (`FOREIGN KEY (org_id, portal_link_id, portal_task_id) REFERENCES ludy_projects.portal_task (org_id, portal_link_id, id) ON DELETE SET NULL (portal_task_id)`) |
| `verdict` | `text NOT NULL CHECK (verdict IN ('approved', 'changes_requested', 'comment'))` | Deliverable sign-off or comment verdict |
| `author_name` | `text NOT NULL CHECK (pg_catalog.length(author_name) BETWEEN 1 AND 100 AND author_name = pg_catalog.btrim(author_name))` (`pii`) | Client display name (zero NUL bytes) |
| `submitter_email_hash` | `text CHECK (submitter_email_hash IS NULL OR submitter_email_hash ~ '^[0-9a-f]{64}$')` | Keyed HMAC-SHA256 when OTP-verified (`NULL` for capability-only links; never returned publicly) |
| `body` | `text CHECK (body IS NULL OR pg_catalog.length(body) <= 2000)` (`pii`) | Bounded NUL-free client note (required when `verdict = 'comment'`) |
| `tainted` | `boolean NOT NULL DEFAULT true CHECK (tainted = true)` | Mandatory taint marker (`ADR-0018`) |
| `reply_body` | `text CHECK (reply_body IS NULL OR pg_catalog.length(reply_body) <= 2000)` (`pii`) | Team reply authored inside Ludy via `Runtime.execute()` |
| `replied_by` | `uuid` | Member who posted the reply |
| `replied_at`, `created_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Timestamps |

- **Zero direct task mutation:** Recording `portal_feedback` **never** updates `ludy_kernel.task.status` or creates `ludy_kernel.task_comment` rows. Internal project members view the tainted feedback in the `"Client Portal"` tab, optionally reply (`projects.portal.feedback.reply`), and decide manually whether to advance a task's status.
- **Anti-spam cap:** Enforce a bounded cap per link (for example `<= 200` feedback entries per `portal_link`, returning `429 PORTAL_FEEDBACK_LIMIT` on overflow, mirroring `review-link.ts`).

#### 4. `ludy_projects.portal_update` (Slice 2)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation key (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Update entry ID |
| `portal_link_id` | `uuid NOT NULL` | Parent portal link (`FOREIGN KEY (org_id, project_id, portal_link_id) REFERENCES ludy_projects.portal_link (org_id, project_id, id) ON DELETE CASCADE`) |
| `project_id` | `uuid NOT NULL` | Project (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `title` | `text NOT NULL CHECK (pg_catalog.length(title) BETWEEN 1 AND 200 AND title = pg_catalog.btrim(title))` (`pii`) | Update headline |
| `body_md` | `text NOT NULL CHECK (pg_catalog.length(body_md) BETWEEN 1 AND 8000)` (`pii`) | Client-facing status update body |
| `status` | `text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published'))` | Only `'published'` rows appear on `/-/portal/:token` |
| `ai_assisted` | `boolean NOT NULL DEFAULT false` | Whether `Vy` (`projects.portal_status_draft`) generated the initial draft |
| `published_at`, `published_by` | `timestamptz`, `uuid` | Populated only on explicit human `projects.portal.publish_update` |
| `created_by`, `created_at`, `updated_at` | `uuid`, `timestamptz` | Author and audit timestamps |

#### 5. `ludy_projects.portal_otp` (`MACHINERY`, Slice 2)

- Matches `ludy_projects.roadmap_otp` (`ADR-0057`) and `ludy_sign.signing_otp`: RLS enabled, `#285` `agent_write_guard` installed, and **zero grants** to `PUBLIC`, `ludy_tenant`, `ludy_app`, `ludy_worker`, or `ludy_definer_tenant`. Only narrow `SECURITY DEFINER` routines owned by the migration runner (`SET search_path = pg_catalog, pg_temp`) access it.
- Columns: `org_id`, `id`, `portal_link_id` (FK to `portal_link`), `email` (`3..254`, erased by PDPL definer and pruned after 24h via `keeping` sweep `runsWhenOff: true`), `email_hash` (`^[0-9a-f]{64}$`), `ip_hash` (`^[0-9a-f]{64}$`), `otp_sha256`, `expires_at` (10-min TTL), `attempts` (`0..5`), `verified_at`, `invalidated_at`, `created_at`.

### 2.4 Full lifecycle & invariant matrix

- **RLS & guards:**
  - `portal_link`, `portal_task`, `portal_feedback`, `portal_update`: `ludy_kernel.apply_tenant_rls` (`tenant_isolation` + `#285` `agent_write_guard`), `briefing_sealed_closed` (`AS RESTRICTIVE FOR ALL TO ludy_tenant`), `project_visibility` (`AS RESTRICTIVE FOR ALL TO ludy_tenant`, `#2604`), and `RESTRICTIVE` `SELECT` scoping (`ctx_actor_type() IN ('user', 'system')`, matching `MEMBER_VY_READS` `'false'` so background `agent` / `member_vy` contexts read zero rows).
  - `portal_otp`: registered in `rls-matrix.db.test.ts` `MACHINERY` (RLS enabled, `agent_write_guard`, zero role grants).
  - Write RBAC: `WRITERS` (`owner`, `admin`, `member` who can see the project via `project_visibility`; `owner`/`admin`/project owner or link creator for link revoke/rotate/settings) execute mutations via `Runtime.execute()`; `viewer` is read-only (`403 FORBIDDEN` on writes); org-chart agents and `member_vy` are blocked by `agent_write_guard`.
- **`ludy_kernel.org_purge` (`shared-core`):** Deletes `ludy_projects.portal_otp`, `ludy_projects.portal_feedback`, `ludy_projects.portal_update`, `ludy_projects.portal_task`, and `ludy_projects.portal_link` in child-before-parent order ahead of `ludy_projects.project_task` and `ludy_projects.project`.
- **`packages/kernel/src/offboarding.ts` (`EXPORT_TABLES`):**
  - Export `projects.portal_link` with **`omit: ['token_hash']`** (never export capability token hashes, while preserving `allowed_emails` so portal OTP access restrictions are never silently stripped on export/restore; omit `['submitter_email_hash']` on `portal_feedback` to keep verification hashes out of tenant exports, while `portal_otp` stays excluded as `MACHINERY` matching `roadmap_otp` and `signing_otp`).
  - Export `projects.portal_task`, `projects.portal_feedback` (`omit: ['submitter_email_hash']`), and `projects.portal_update`.
- **`packages/kernel/src/personal-data.ts` (`PERSONAL_DATA_COLUMNS`):**
  - Register `portal_link.label` (`free_text`, `erase`), `portal_link.allowed_emails` (erased by matching normalized email in PDPL erasure), `portal_task.{client_title,client_summary}` (`free_text`, `erase`), `portal_feedback.{author_name,body,reply_body}` (`free_text`, `erase`), `portal_feedback.submitter_email_hash` (`hashed`), `portal_update.{title,body_md}` (`free_text`, `erase`), and `machinery: true` erasure definer for `portal_otp.{email,email_hash}`.
- **`modules/projects/src/manifest.ts`:** Keep `dependsOn: ['kernel']` strictly unchanged; list all new tables/columns and register `{ path: '/-/portal/$token', public: true }` in `MODULE_SCREENS.projects.outside`.
- **Invariant test coverage:** `apps/kernel/test/invariant/app-gate-routes.test.ts`, `route-coverage.test.ts`, `org-app-public-definers.db.test.ts`, `rls-matrix.db.test.ts`, `member-vy-background.db.test.ts`, and `apps/kernel/test/invariant/projects-private.db.test.ts`.

---

## 3. Named AI Coworker (`Vy`, `projects.portal_status_draft`) & 100% AI-Off Parity

- **Named coworker:** `Vy` (`gm`, Ludy's cross-app coworker and assistant per [DESIGN.md](../../DESIGN.md) Section 1.1; `modules/projects` has no separate coworker).
- **Metering & prompt isolation (Slice 2):**
  - Register `'projects.portal_status_draft': 'projects'` in `AI_FEATURES` (`packages/agent/src/meter.ts`).
  - Execute strictly via `withAiScope` + `metered('projects.portal_status_draft', ...)` outside any DB transaction with `tools: []` (for example in `packages/agent/src/project-portal.ts`).
  - **Bounded input & taint fencing ([ADR-0018](../adr/0018-untrusted-content.md)):**
    - Reads **only** curated rows on the chosen `portal_link`: allowlisted `portal_task` items (`client_title` or fallback task `title`, except a meeting-derived task, which shows its `client_title` only and is omitted without one, `client_summary`, `status`, and `due` only when `show_due_date = true`) and bounded `portal_feedback` rows (`author_name`, `verdict`, `body`, marked `tainted = true`).
    - Wraps every task title/summary and every client feedback author/body inside `<<< >>>` `fenced(...)` delimiters with explicit `trust=external_untrusted` / `tainted=true` metadata.
    - **Never** reads internal `ludy_kernel.task_comment`, internal `task.description`, assignees/seats, `member_capacity`, `time_entry` hourly rates, `ludy_notes.note`, or non-allowlisted tasks.
- **Deterministic validators:**
  - Enforces `summaryNumbersOutside` (`packages/agent/src/summary.ts`) so Vy cannot invent dates, percentages, counts, or prices not grounded in deterministic task/feedback facts.
  - Enforces `draftLinksOutside` (`packages/agent/src/conversation.ts`) and injection guards (`hasInvisibleFormat`, `hasPromptMarkupLeak`, `hasAutonomousActionDirective` in `packages/agent/src/injection-guards.ts`).
- **Explicit human publishing & 100% AI-off parity:**
  - Vy returns a draft (`title`, `bodyMd`) saved only as `status = 'draft'` (`ai_assisted = true`) or held in the internal composer until a human reviews, edits, and explicitly clicks **Publish** (`projects.portal.publish_update`).
  - With AI disabled or budget exhausted, 100% of link creation/revocation/rotation, task allowlisting, client portal viewing, optional OTP verification, client feedback, team replies, and manual progress update publishing work deterministically.

---

## 4. UX/UI & `line:frontend` Coordination

### 4.1 External portal view (`/-/portal/:token`)

- Registered in `MODULE_SCREENS.projects.outside` (`{ path: '/-/portal/$token', public: true }`, `packages/kernel-contract/src/screens.ts`) and `apps/app/src/router.tsx`.
- **Clean, zero-chrome client experience:**
  - Displays optional org brand (`PageBrand` logo/name), `portal_link.label`, expiry badge, published `portal_update` timeline (latest first, safe Markdown rendering without `dangerouslySetInnerHTML`), and curated deliverables grouped cleanly by status (`To do`, `In progress`, `Waiting`, `In review`, `Done`) showing `client_title` (or fallback task title), optional `client_summary`, and `due` date (only when `show_due_date = true`).
  - When `allowed_emails` is active and no valid `HttpOnly` OTP cookie is present, renders only a clean 2-step 6-digit email OTP prompt (`Enter your work email` -> `Enter 6-digit code`).
  - When `allow_client_feedback = true` (Slice 2), renders an accessible feedback bar/modal (`Approved`, `Request changes`, `Comment`) scoped to the overall portal or a specific allowlisted task, plus any team `reply_body` signed with the org's name.
  - **Zero internal leakage:** No AppShell sidebar, no member list, no internal comments, no assignees, no time logs, and no links to `/o/$slug/*`.

### 4.2 Internal project tab (`"Cổng khách hàng"` / `"Client Portal"`)

- Added inside `/o/$slug/projects/$id` (`apps/app/src/routes/projects.tsx` / project detail view) for project readers/writers (`viewer` read-only, `WRITERS` edit).
- **Capabilities:**
  1. Create a portal link (shows the generated `/-/portal/:token` URL **once** in a copy dialog with warning that the token cannot be shown again; allows rotating or revoking anytime).
  2. Configure expiry, `show_due_date`, `allow_client_feedback`, and optional `allowed_emails` (1..10).
  3. Curate `portal_task` allowlist: multi-select project tasks, reorder, and set optional `client_title` / `client_summary` overrides.
  4. Draft and publish `portal_update` entries (with optional `"Vy gợi ý cập nhật"` button marked `"AI"` / `proposal` badge, requiring explicit click to publish).
  5. Review client feedback (clearly badged `Tainted / Từ khách hàng`) and post internal-to-portal team replies (`projects.portal.feedback.reply`).

### 4.3 Accessibility, tokens & `line:frontend` coordination

- Uses `@ludy/ui` semantic color tokens only (`tools/ui-colors.mjs` passes with `0` raw colors), `>= 44 px` interactive touch targets (`min-h-11`), responsive layout (`>= 360 px` mobile viewports), and keyboard-accessible dialogs/menus.
- Coordinate final Vietnamese-first copy (`apps/app/src/i18n/messages/{vi,en}.ts`), portal status badges, and mobile layout density with `line:frontend` (`Frontend Product Owner`) before Slice 1 and Slice 2 acceptance.

---

## 5. Delivery Slices (`Step 0` -> `Slice 1` -> `Slice 2`) & Exact `shared-core` Touchpoints

Implementation follows Ludy's two-step invariant discipline targeting `dev` under [#2603](https://github.com/DOS/Ludy/issues/2603):

| Step | Scope | Key Files | Protected Paths & Exact `shared-core` Touchpoints |
| --- | --- | --- | --- |
| **Phase 0: Plan & ADR** ([#2603](https://github.com/DOS/Ludy/issues/2603)) | `docs/plan/projects-client-portal.md`, `docs/plan/projects-client-portal.vi.md`, `docs/adr/0062-projects-client-portal-links.md`, cross-links in `projects.md` & `projects-v2.md` | `docs/plan/**`, `docs/adr/**` | None (docs-only PR targeting `dev`; `pnpm docs:check`) |
| **Step 0: Invariants** ([#5892](https://github.com/DOS/Ludy/issues/5892)) | Flip plan & `ADR-0062` to `Accepted`; register `portal_link`, `portal_task`, `portal_feedback`, `portal_update`, and `portal_otp` (`MACHINERY`) in `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, and `MEMBER_VY_READS` `'false'` for the 4 non-`MACHINERY` tables); add `PENDING_BRIEFING_SEALED_CLOSED_POLICIES` entries in `member-vy-background.db.test.ts`; register the 4 public HTTP routes (`/api/projects/portal/{view,otp/request,otp/verify,feedback}`) in `route-coverage.test.ts` (`PENDING`) and `app-gate-routes.test.ts` (`'pending'`) | `docs/**`, `apps/kernel/test/invariant/{rls-matrix.db.test.ts,member-vy-background.db.test.ts,route-coverage.test.ts,app-gate-routes.test.ts}` | **`shared-core` (Platform PO review):** `route-coverage.test.ts` (`PENDING` route additions). **Protected paths (Line PO security review):** `rls-matrix.db.test.ts`, `member-vy-background.db.test.ts`, `app-gate-routes.test.ts` |
| **Slice 1: Read-only Capability Links & Per-Task Allowlist** ([#5893](https://github.com/DOS/Ludy/issues/5893)) | Migration for `ludy_projects.portal_link` + `ludy_projects.portal_task` (`apply_tenant_rls`, `briefing_sealed_closed`, `#2604` `project_visibility`, `ctx_actor_type() IN ('user', 'system')` `SELECT`, `ludy_projects.public_page_org`, `ludy_projects.portal_link_view`) + `ludy_kernel.org_purge` restatement; remove `portal_link` & `portal_task` from `PENDING_TABLES` and `PENDING_BRIEFING_SEALED_CLOSED_POLICIES`; add `projects-private.db.test.ts` negative tests; extend `public-page-gate.ts` (`projects` / `portal_link`); add `POST /api/projects/portal/view` in `http.ts` (`route-coverage.test.ts` `PENDING -> PUBLIC`, `app-gate-routes.test.ts` `'pending' -> 'sql'`, `org-app-public-definers.db.test.ts`); internal `Runtime.execute()` commands (`portal.link.{create,rotate,revoke,list}`, `portal.task.{add,update,remove}`); `manifest.ts`, `offboarding.ts` (`omit: ['token_hash']`), `personal-data.ts`, `db:types`; `/-/portal/:token` read-only view + `"Cổng khách hàng"` tab (`line:frontend` parity) | `supabase/migrations/*`, `modules/projects/**`, `packages/kernel-contract/**`, `packages/kernel/src/{offboarding,personal-data}.ts`, `packages/db/src/generated/database.ts`, `apps/kernel/src/{http,public-page-gate,projects-portal,rpc}.ts`, `apps/kernel/test/invariant/**`, `apps/app/**` | **`shared-core` (Platform PO review):** `ludy_kernel.org_purge` migration restatement, `apps/kernel/src/http.ts`, `route-coverage.test.ts` (`PENDING -> PUBLIC`). **Protected paths (Line PO security review):** `supabase/migrations/*`, `public-page-gate.ts`, invariant tests |
| **Slice 2: Optional Email OTP Gate, Client Feedback/Sign-off, Updates & `Vy` Drafter** ([#5894](https://github.com/DOS/Ludy/issues/5894)) | Migration for `ludy_projects.portal_otp` (`MACHINERY`), `ludy_projects.portal_feedback` (`tainted = true`), and `ludy_projects.portal_update` + `ludy_kernel.org_purge` restatement; remove remaining 3 tables from `PENDING_TABLES` and `PENDING_BRIEFING_SEALED_CLOSED_POLICIES`; `keeping` nightly `portal_otp` cleanup sweep (`runsWhenOff: true`); `POST /api/projects/portal/{otp/request,otp/verify,feedback}` in `http.ts` (`HttpOnly` signed session cookie, zero CAPTCHA `#203`, `route-coverage.test.ts` `PENDING -> PUBLIC`, `app-gate-routes.test.ts` `'pending' -> 'sql'`, `org-app-public-definers.db.test.ts`); internal reply & update publish commands (`portal.feedback.reply`, `portal.update.{save_draft,publish}`); `Vy` `projects.portal_status_draft` (`AI_FEATURES` `'projects'`, `metered(...)`, `tools: []`, `<<< >>>` fencing, `summaryNumbersOutside`, `draftLinksOutside`, injection guards); red-team + OTP + private-project tests | `supabase/migrations/*`, `packages/agent/src/{meter,project-portal}.ts`, `modules/projects/**`, `packages/kernel-contract/**`, `packages/kernel/src/{offboarding,personal-data}.ts`, `packages/db/src/generated/database.ts`, `apps/kernel/src/{http,projects-portal,rpc,worker}.ts`, `apps/kernel/test/invariant/**`, `apps/app/**` | **`shared-core` (Platform PO review):** `ludy_kernel.org_purge` migration restatement, `apps/kernel/src/http.ts`, `route-coverage.test.ts` (`PENDING -> PUBLIC`). **Protected paths (Line PO security review):** `supabase/migrations/*`, invariant tests, `AI_FEATURES` |

---

## 6. Owner Decisions (`D-1` to `D-4`, Accepted)

Confirmed by owner JOY via popup on `2026-12-02 15:11+07:00` ([#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7339157337), [#2603 comment](https://github.com/DOS/Ludy/issues/2603#issuecomment-7339157452)); `Option A` was approved for all four decisions (`D-1` to `D-4`), unlocking Step 0 ([#5892](https://github.com/DOS/Ludy/issues/5892)), Slice 1 ([#5893](https://github.com/DOS/Ludy/issues/5893)), and Slice 2 ([#5894](https://github.com/DOS/Ludy/issues/5894)) under [#2603](https://github.com/DOS/Ludy/issues/2603):

| # | Decision | Approved Option (Option A) | Alternative Options | Impact |
| --- | --- | --- | --- | --- |
| **D-1** | **Auth & Share Model:** How do external clients access a portal link? | **Capability link (`43`-char 256-bit token, SHA-256 `token_hash`, 30-day default expiry, instant revoke/rotate) + optional `allowed_emails` (`1..10`) guarded by 6-digit email OTP (`MACHINERY` `portal_otp`, zero CAPTCHA per `#203`, `HttpOnly` signed session cookie)** | **(B)** Mandatory client user accounts/passwords (`tenant_member` guests); **(C)** Open un-expiring capability links with no optional email verification | Gives 1-click sharing for low-friction clients while protecting sensitive engagements with email OTP and instant revocation, with zero guest accounts or CAPTCHA keys. |
| **D-2** | **Visible Data Boundary:** Which project tasks and fields are visible on a portal? | **Strict opt-in `portal_task` allowlist + optional `client_title` and `client_summary` overrides + optional `show_due_date` toggle (never exposes internal comments, assignees, seats, capacity, hourly rates, or notes)** | **(B)** Auto-share every task in the linked project (high leak risk for internal notes/shorthand); **(C)** Copy tasks into separate disconnected records (loses live status sync) | Zero accidental leakage on `org` or `#2604` `private` projects while keeping status automatically in sync with internal work. |
| **D-3** | **Client Interaction Scope:** What can clients do inside the portal? | **Read-only by default (`allow_client_feedback = false`); opt-in deliverable sign-off/feedback (`approved` / `changes_requested` / `comment`, forced `tainted = true` per `ADR-0018`, bounded `<= 2000` chars) with internal team replies inside Ludy and zero direct mutation of `ludy_kernel.task.status`** | **(B)** Strictly read-only forever (forces sign-off back to Zalo/email); **(C)** Allow clients to create tasks or change task status directly (violates `ADR-0029` and untrusted-content rules) | Enables structured deliverable approvals without letting untrusted client input mutate internal workflows or agent leases. |
| **D-4** | **Delivery Slices & `Vy` AI Role:** How should `#2603` ship and what does `Vy` do? | **`Step 0` invariants -> `Slice 1` (read-only capability links + task allowlist) -> `Slice 2` (optional email OTP + client feedback + human-published updates + metered `Vy` `projects.portal_status_draft` requiring explicit human publish click); 100% AI-off parity** | **(B)** Deterministic portal only without `Vy` update drafting; **(C)** Ship OTP, feedback, and AI together in a single large PR (harder security review) | Ships clean read-only client links in Slice 1 fast, then layers OTP, tainted feedback, and grounded `Vy` update drafts safely in Slice 2. |
