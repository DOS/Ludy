# 0062. Projects client portals: hashed capability links, per-task allowlists, optional email OTP, and tainted client feedback

- Status: **Accepted** (owner JOY approved decisions `D-1` to `D-4` as `Option A` on `2026-12-02 15:11+07:00`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7339157337) and [#2603 comment](https://github.com/DOS/Ludy/issues/2603#issuecomment-7339157452) for [projects-client-portal.md](../plan/projects-client-portal.md) and [#2603](https://github.com/DOS/Ludy/issues/2603)).
- Date: 2026-12-02
- Deciders: owner (JOY) for auth/share model (`D-1`), per-task data boundary (`D-2`), client interaction scope (`D-3`), and phased delivery + Vy AI role (`D-4`); architectural design authored for [#2603](https://github.com/DOS/Ludy/issues/2603).
- Builds on: [ADR-0018](0018-untrusted-content.md) (untrusted content & taint boundary), [ADR-0029](0029-agents-positions-and-org-chart.md) (seats, task leases, `#285` agent write guard), [ADR-0031](0031-module-enablement.md) (module enablement & dependency isolation), [ADR-0034](0034-outbound-email.md) (outbound email & `mail_suppression`), [ADR-0048](0048-projects-on-kernel-tasks.md) (Projects on kernel tasks), [ADR-0049](0049-member-scoped-vy.md) (member-scoped Vy & `briefing_sealed_closed`), [ADR-0053](0053-per-org-app-enablement.md) (`org_app_on` + billing entitlement + opaque `404`), [ADR-0054](0054-rebrand-internal-crove-identifiers-to-ludy.md) (`ludy_kernel` & `ludy_projects`), [ADR-0056](0056-projects-v2-cycles-columns-dependencies-privacy.md) (private projects `#2604` & `le_scope` parity), [ADR-0057](0057-projects-public-roadmap-ideas-voting-changelog.md) (Public Roadmap separation & OTP `MACHINERY` pattern), [ADR-0061](0061-projects-workload-and-capacity.md) (Projects Step 0 / Slice governance), [DESIGN.md](../../DESIGN.md) (Section 1.1), and [scope.md](../product/scope.md).
- Plan: [projects-client-portal.md](../plan/projects-client-portal.md) (Vietnamese owner summary: [projects-client-portal.vi.md](../plan/projects-client-portal.vi.md)); cross-referenced in [projects.md](../plan/projects.md) and [projects-v2.md](../plan/projects-v2.md).
- Issues: [#2603](https://github.com/DOS/Ludy/issues/2603) (Plan & ADR-0062; `Step 0` Invariants [#5892](https://github.com/DOS/Ludy/issues/5892), `Slice 1` Read-only Links & Allowlist [#5893](https://github.com/DOS/Ludy/issues/5893), and `Slice 2` Email OTP, Feedback, Updates & Vy Drafter [#5894](https://github.com/DOS/Ludy/issues/5894)).

## Context and problem statement

Vietnamese SME agencies, accounting/legal firms, and solo freelancers running client engagements in `modules/projects` need a lightweight way to share curated project deliverables and progress updates with external clients (`#2603`, reopened from `Icebox` into `M3 Paid pilot` at `priority:P2`).

Unlike the opt-in Public Roadmap (`#4397`, [ADR-0057](0057-projects-public-roadmap-ideas-voting-changelog.md)), which publishes a single org-wide product feedback board and explicitly forbids linking `private` projects, a Client Portal belongs to a single project (including `#2604` `visibility = 'private'` projects when an authorized project member creates a link) and must uphold six non-negotiable architectural boundaries:

1. **Zero external user accounts or workspace seats:** Clients access `/-/portal/:token` without creating `ludy_kernel.user_account` or `tenant_member` records, and without guest billing or custom CNAME/SSO complexity ([scope.md](../product/scope.md)).
2. **Hashed capability credentials & uniform `404`:** Plaintext 256-bit capability tokens must never persist in PostgreSQL after creation; malformed, unknown, expired, revoked, module-off, unentitled, or removed-creator links must return identical opaque `404`/`null` responses (`ADR-0053`, `review-link.ts`, `quote-link.ts`, `minutes-link.ts`).
3. **Strict per-task allowlist & `#2604` / `le_scope` isolation:** Sharing a link must expose zero tasks by default until an authorized member explicitly allowlists tasks in `ludy_projects.portal_task`, and must never leak internal comments, task descriptions, assignees/seats, `member_capacity`, `time_entry` hourly rates, `ludy_notes.note`, or tasks outside the creator's `project_visibility` / `le_scope`.
4. **Optional email OTP without CAPTCHA (`#203`) & zero email enumeration:** Sensitive client portals need an optional `allowed_emails` gate backed by 6-digit email OTP (`MACHINERY` `portal_otp`) and an `HttpOnly` signed session cookie without third-party CAPTCHA widgets or revealing whether an email sits in `allowed_emails`.
5. **Tainted client feedback without task mutation (`ADR-0018`):** Opt-in deliverable feedback/sign-off must force `tainted = true`, obey size/NUL/count bounds, and never mutate `ludy_kernel.task.status` directly.
6. **Grounded `Vy` status drafting & 100% AI-off parity:** `Vy` (`gm`) drafts client updates strictly from allowlisted tasks and fenced feedback under `AI_FEATURES`, requiring an explicit human publish click while keeping 100% of portal functionality working with AI off.

## Decision drivers

- **Reuse proven Ludy public-link primitives:** Align directly with `apps/kernel/src/review-link.ts`, `apps/kernel/src/quote-link.ts`, `apps/kernel/src/minutes-link.ts`, `apps/kernel/src/public-page-gate.ts`, and `ludy_projects.roadmap_otp` (`ADR-0057`) rather than inventing an external guest auth stack.
- **Zero changes to `ludy_kernel.task` and `dependsOn: ['kernel']`:** Preserve [ADR-0048](0048-projects-on-kernel-tasks.md) and [ADR-0031](0031-module-enablement.md) module boundaries.
- **Defense in depth across RLS, `SECURITY DEFINER`, and edge HTTP:** Combine caller-scoped tenant RLS (`apply_tenant_rls`, `#285` `agent_write_guard`, `briefing_sealed_closed`, `#2604` `project_visibility`) for internal writes with narrow `SECURITY DEFINER` readers/writers (`SET search_path = pg_catalog, pg_temp`) for `orgless` public endpoints.
- **Two-step invariant safety:** Register all new tables and public HTTP routes in Step 0 before migrations land so `.github/workflows/protected.yml` (`Invariant suite (from base)`) remains green.

## Decision

### D1. Capability links (`ludy_projects.portal_link`) & `publicPageAllowed` (`D-1`)

- **Token format & storage:** Generate 32 CSPRNG bytes (`43`-char base64url, `^[A-Za-z0-9_-]{43}$`), return the plaintext URL `/-/portal/:token` once on create/rotate, and store only SHA-256 hex `token_hash` (`^[0-9a-f]{64}$`, `UNIQUE (token_hash)`). The SPA and HTTP edge (`GET /-/portal` with the same 5 edge headers) also support `/-/portal#<token>` URL fragment routing for parity with `/-/sign#`, `/-/review#`, `/-/quote#`, and `/-/minutes#` while preserving backward-compatible `/-/portal/:token` links per `D-1` (`#6284`).
- **Expiry & revocation:** Require `expires_at timestamptz NOT NULL` (default `now() + 30 days`, bounded `1..365` days) and support instant `revoked_at` or `token_hash` rotation.
- **Per-org app & entitlement gate (`ADR-0053`):**
  - Extend `PublicPageSpec` in `apps/kernel/src/public-page-gate.ts` with `{ module: 'projects'; kind: 'portal_link' }`, invoking `ludy_projects.public_page_org('portal_link', key)` and `runtime.appEntitled(orgId, 'projects')`.
  - `ludy_projects.public_page_org` (`SECURITY DEFINER`, `SET search_path = pg_catalog, pg_temp`, `GRANT EXECUTE ... TO ludy_app` only) verifies token shape, `token_hash`, `tenant.status = 'active'`, `ludy_kernel.org_app_on(t.org_id, 'projects')`, `revoked_at IS NULL`, `expires_at > now()`, and active `tenant_member` status for `created_by`.
  - All public API endpoints take `{ token, ... }` in `POST` JSON bodies, answer malformed/unknown/revoked/expired/off/unentitled requests with identical opaque `404`/`null`, emit `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Robots-Tag: noindex, nofollow`, `frame-ancestors 'none'`, and enforce edge rate limits (`60/min` views, `10/min` OTP verify and feedback, `5/min` IP/token + `3/min` email OTP requests).

### D2. Per-task allowlist (`ludy_projects.portal_task`) & `#2604` / `le_scope` isolation (`D-2`)

- **Explicit opt-in curation:** `ludy_projects.portal_task` links `(org_id, project_id, portal_link_id)` to `(org_id, project_id, task_id)` via composite FK to `ludy_projects.project_task (org_id, project_id, task_id) ON DELETE CASCADE`, with optional `client_title` (`1..200`), `client_summary` (`<= 2000`), and `sort_order`.
- **Creator visibility guard:** `projects.portal.link.create` and `projects.portal.task.add` run inside the caller's `ludy_tenant` transaction via `Runtime.execute()`, so `#2604` `project_visibility` and `ludy_kernel.task` `private_project_scope` + `le_scope` block non-members of private projects or entity-restricted users from linking invisible projects or tasks (`TASK_NOT_FOUND` / `OUTSIDE_LEGAL_ENTITY`).
- **Strict projection boundary (`ludy_projects.portal_link_view`):** The `SECURITY DEFINER` portal reader projects only org/brand metadata, `portal_link` display settings, `portal_task` items (`COALESCE(client_title, task.title)`, `client_summary`, `task.status`, optional `task.due` when `show_due_date = true`), published `portal_update` entries, and `portal_feedback` items (without email hashes). It **never** reads or emits `ludy_kernel.task_comment`, `task.description`, `assignee_position_id`, seats, member emails, `member_capacity`, `time_entry` hourly rates, `ludy_notes.note`, or non-allowlisted tasks.

### D3. Optional `allowed_emails` 6-digit OTP gate (`MACHINERY` `portal_otp`) & `HttpOnly` cookie (`D-1`)

- When `portal_link.allowed_emails` (`text[]`, `0..10` normalized emails) is non-empty, `POST /api/projects/portal/view` requires an `HttpOnly`, `Secure` (on HTTPS), `SameSite=Lax` HMAC-signed cookie bound to `(portalLinkId, emailHash, exp)` whose `emailHash` matches an entry currently in `portal_link.allowed_emails`; otherwise it returns `{ requiresOtp: true, org, brand, expiresAt }` with zero project/task/update/feedback data.
- `ludy_projects.portal_otp` is a `MACHINERY` table (RLS enabled, `#285` `agent_write_guard`, zero grants to `PUBLIC`, `ludy_tenant`, `ludy_app`, `ludy_worker`, `ludy_definer_tenant`), accessed only by narrow `SECURITY DEFINER` procedures and pruned after 24 hours by a nightly `keeping` sweep (`runsWhenOff: true`).
- `POST /api/projects/portal/otp/request` uses zero third-party CAPTCHA (`#203`), checks `ludy_kernel.mail_suppression` (`scope = 'all'`), enforces edge + DB hourly caps, and returns an identical opaque response regardless of `allowed_emails` membership so attackers cannot enumerate allowed addresses. `POST /api/projects/portal/otp/verify` locks after 5 failed attempts and mints the signed `HttpOnly` cookie.

### D4. Tainted client feedback (`portal_feedback`), updates (`portal_update`), and lifecycle (`D-3`)

- **`ludy_projects.portal_feedback`:** Opt-in (`portal_link.allow_client_feedback = true`), bounded (`<= 2000` chars, NUL-free, max `200` entries per link), `verdict IN ('approved', 'changes_requested', 'comment')`, `CHECK (tainted = true)` ([ADR-0018](0018-untrusted-content.md)), optional `submitter_email_hash` when OTP-verified, and internal `reply_body` authored only via `Runtime.execute()` (`WRITERS`). **Never** mutates `ludy_kernel.task.status`.
- **`ludy_projects.portal_update`:** Human-published status updates (`status IN ('draft', 'published')`, `title`, `body_md`, `ai_assisted`, `published_at`, `published_by`); only `'published'` entries appear externally.
- **RLS, `#2604` privacy, `org_purge`, `offboarding.ts`, and PDPL:**
  - `portal_link`, `portal_task`, `portal_feedback`, and `portal_update` install `ludy_kernel.apply_tenant_rls`, `briefing_sealed_closed`, `RESTRICTIVE project_visibility` (`#2604`) because every table carries `project_id`, and `RESTRICTIVE` `SELECT` scoping (`ctx_actor_type() IN ('user', 'system')`, matching `MEMBER_VY_READS` `'false'` so background `agent` / `member_vy` contexts read zero rows).
  - `ludy_kernel.org_purge` (`shared-core`) deletes `portal_otp`, `portal_feedback`, `portal_update`, `portal_task`, and `portal_link` ahead of `project_task` and `project`.
  - `packages/kernel/src/offboarding.ts` exports `portal_link` with `omit: ['token_hash']`, `portal_task`, `portal_feedback` with `omit: ['submitter_email_hash']`, and `portal_update`, leaving `portal_otp` out as `MACHINERY`.
  - `packages/kernel/src/personal-data.ts` registers all PII columns and adds a `machinery: true` erasure definer for `portal_otp` (plus `allowed_emails` erasure on `portal_link`).

### D5. Metered `Vy` status drafting (`projects.portal_status_draft`) & 100% AI-off parity (`D-4`)

- Register `'projects.portal_status_draft': 'projects'` in `AI_FEATURES` (`packages/agent/src/meter.ts`), running via `withAiScope` + `metered(...)` outside any DB transaction with `tools: []`.
- Reads only curated `portal_task` fields and `<<< >>>` `fenced(...)` `portal_feedback` (`tainted = true`), never internal comments, notes, capacity, or time rates.
- Output passes `summaryNumbersOutside`, `draftLinksOutside`, and `injection-guards.ts` (`hasInvisibleFormat`, `hasPromptMarkupLeak`, `hasAutonomousActionDirective`), lands only as a draft, and requires an explicit human `projects.portal.publish_update` click. Core portal flows work 100% with AI off.

### D6. Two-step invariant & `shared-core` governance (`D-4`)

1. **Step 0 ([#5892](https://github.com/DOS/Ludy/issues/5892)):** Flip plan & `ADR-0062` to `Accepted`; add all 5 tables (`portal_otp` in `MACHINERY`) to `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, and `MEMBER_VY_READS` `'false'` for the 4 non-`MACHINERY` tables), `briefing_sealed_closed` targets to `member-vy-background.db.test.ts` (`PENDING_BRIEFING_SEALED_CLOSED_POLICIES`), and the 4 `/api/projects/portal/*` routes to `route-coverage.test.ts` (`PENDING`, triggering `shared-core` Platform PO review) and `app-gate-routes.test.ts` (`'pending'`).
2. **Slice 1 ([#5893](https://github.com/DOS/Ludy/issues/5893) - Read-only capability links & task allowlist):** Migration for `portal_link` and `portal_task` + `org_purge` (`shared-core`), `public-page-gate.ts`, `POST /api/projects/portal/view` in `http.ts` (`shared-core`), `org-app-public-definers.db.test.ts`, `projects-private.db.test.ts` tests, `Runtime.execute()` link/task commands, and `/-/portal/:token` + `"Cổng khách hàng"` tab (`line:frontend` parity).
3. **Slice 2 ([#5894](https://github.com/DOS/Ludy/issues/5894) - Optional email OTP, client feedback/sign-off, updates & `Vy` drafter):** Migration for `portal_otp` (`MACHINERY`), `portal_feedback`, and `portal_update` + `org_purge` (`shared-core`), nightly `portal_otp` sweep, OTP/feedback handlers in `http.ts` (`shared-core`) with `HttpOnly` signed cookie, reply/publish commands, `Vy` `projects.portal_status_draft`, and red-team/OTP/privacy tests.

## Consequences

- **Good:** SME agencies, accounting/legal firms, and solo freelancers can share live deliverable status with clients in one click without creating guest accounts, leaking private projects (`#2604`) or internal notes/rates, or depending on third-party CAPTCHA (`#203`).
- **Good:** Reusing `publicPageAllowed`, hashed 256-bit capability tokens, `MACHINERY` OTP tables, `RESTRICTIVE project_visibility`, and `tainted = true` feedback keeps Ludy's security model uniform across `social`, `crm`, `meetings`, `sign`, and `projects`.
- **Bad / Cost:** Requires Step 0 invariant registration plus `shared-core` Platform PO review (`route-coverage.test.ts`, `http.ts`, `ludy_kernel.org_purge`) and Line PO security review on protected-path PRs across Step 0, Slice 1, and Slice 2.
- **Neutral:** Capability-link sharing stores only `token_hash`, so team members who lose the copied link must rotate it to generate a new 43-char token.

## Alternatives considered

1. **Issuing full external guest accounts (`user_account` + guest `tenant_member` role):** Rejected (`scope.md` & `D-1`). Creates password/onboarding friction, risks exposing org-wide screens if any route misses a guest check, and invites guest-seat complexity.
2. **Auto-exposing all tasks of a project once a portal link is enabled:** Rejected (`D-2`). Internal task titles, shorthand notes, and sub-tasks often contain internal or multi-client sensitive context; an explicit `portal_task` allowlist is fail-closed.
3. **Using Cloudflare Turnstile / external CAPTCHA on portal OTP or feedback:** Rejected (`#203`). Breaks offline `docker compose up` and deterministic Playwright E2E suites; rate limits, body caps, `mail_suppression`, and `allowed_emails` OTP protect the endpoints cleanly.
4. **Letting client `"approved"` / `"changes_requested"` feedback directly mutate `ludy_kernel.task.status`:** Rejected (`ADR-0018`, `ADR-0029`, `D-3`). Untrusted external inputs must never alter internal workflow states or bypass agent lease checks (`TASK_CHECKED_OUT`); humans review tainted feedback and advance tasks intentionally.
5. **Serving client portals inside Public Roadmap (`roadmap_board`):** Rejected (`#4397`, `ADR-0057`). Public Roadmap uses guessable slugs and prohibits `#2604` private projects, whereas client portals require unguessable capability tokens, optional email OTP, and `#2604` private-project support.

## Revisit when

- Pilot SME users ask for expiring per-deliverable file attachments on `portal_task` (via `file` / presigned download rules matching `review-link.ts` media limits).
- Enterprise agency customers request white-label custom `CNAME` domains or client SAML/SSO (Icebox / separate ADR).
