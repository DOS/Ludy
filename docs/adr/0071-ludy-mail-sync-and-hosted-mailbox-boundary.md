# 0071. Ludy Mail: Module Boundary, Sync Engine, HTML Threat Model, and Phase 2 Hosted Mailbox Boundary

- Status: **Proposed** (Phase 0 architecture ADR authored on `2026-12-28` for Epic [#13355](https://github.com/DOS/Ludy/issues/13355) and Issue [#13368](https://github.com/DOS/Ludy/issues/13368), locking Owner Decisions A1 and A2 recorded on `2026-12-28`).
- Date: 2026-12-28
- Deciders: owner (JOY) for A1 and A2 product scope and dual mailbox architecture; Growth & Teamwork + Projects PO and Platform PO for module, security, and hosting boundaries.
- Issues: [#13355](https://github.com/DOS/Ludy/issues/13355), [#13368](https://github.com/DOS/Ludy/issues/13368).
- Builds on: [ADR-0007](0007-tenancy-and-context.md) (tenancy and context), [ADR-0013](0013-evidence-storage-and-integrity.md) (evidence storage), [ADR-0017](0017-crypto-shredding.md) (deletion map), [ADR-0018](0018-untrusted-content.md) (untrusted content, MIME sandbox, egress, taint), [ADR-0025](0025-channel-layer.md) (`CredentialBroker`, `external_call`), [ADR-0027](0027-oss-core-and-crove-cloud.md) (open-source core vs Ludy Cloud), [ADR-0031](0031-module-enablement.md) (deployment module enablement), [ADR-0034](0034-outbound-email.md) (outbound transactional and marketing email pipeline), [ADR-0049](0049-member-scoped-vy.md) (member-scoped Vy), [ADR-0053](0053-per-org-app-enablement.md) (per-org app enablement), [AGENTS.md](../../AGENTS.md), [DESIGN.md](../../DESIGN.md), [scope.md](../product/scope.md), and [navigation-shell-v2.md](../plan/navigation-shell-v2.md).
- Plan: [ludy-mail.md](../plan/ludy-mail.md).

## Context and problem statement

Vietnamese one-person companies (OPCs) and SMEs run daily business over email: customer inquiries, supplier quotes, electronic invoices (XML/PDF), contracts, and partner coordination. Today Ludy has two email-related surfaces, neither of which provides a daily 3-pane business webmail inbox:

1. **`modules/email` (`ludy_email.*`, [ADR-0034](0034-outbound-email.md)):** Bulk email marketing campaigns, consent ledgers, suppression lists, templates, and transactional delivery logs. It belongs to the `marketing` App and is switched OFF by default for `solo` organizations (`ORG_KIND_APPS_OFF.solo` in [`packages/kernel-contract/src/apps.ts`](../../packages/kernel-contract/src/apps.ts)).
2. **`ludy_crm.rep_mailbox_*` (`#13111`):** Background 2-way Gmail and Microsoft 365 sales-rep mailbox sync scoped narrowly to logging CRM deal timeline emails (`apps/kernel/src/rep-mailbox-adapters.ts`). It is not a general webmail client, does not support IMAP/SMTP for Vietnamese custom-domain mail hosts (Mat Bao, PA Vietnam, Zoho, cPanel, self-hosted Stalwart/Dovecot), and does not support shared company mailboxes (`sales@`, `support@`, `ketoan@`).

On `2026-12-28`, the owner approved Epic [#13355](https://github.com/DOS/Ludy/issues/13355) with two architectural requirements (Decisions A1 and A2):

- **A1:** Build **Ludy Mail**, an AI-first 3-pane business webmail workspace deeply integrated with Ludy Chat, Teamwork tasks, CRM deals, and Finance invoice intake.
- **A2 (Dual Mailbox Architecture):** Support both (1) **Phase 1: connecting existing mailboxes** (Gmail / Google Workspace OAuth, Outlook / Microsoft 365 Graph OAuth, and standard IMAP/SMTP over TLS/STARTTLS) and (2) **Phase 2: provisioning custom-domain company mailboxes**, while keeping open-source `DOS/Ludy` (AGPL-3.0) 100% self-hostable via `docker compose up` with zero DOS dependency and isolating high-risk multi-tenant mail-server IP reputation and abuse operations in the private Ludy Cloud layer.

Before writing migrations or code, we must lock six architectural boundaries: module and schema ownership, shell navigation placement, private-vs-shared mailbox isolation and credential vaulting, HTML/MIME/SSRF security, AI automation vs human approval rules, and the Phase 2 AGPL vs Ludy Cloud boundary.

## Decision drivers

1. **Solo-org and SME defaults ([scope.md](../product/scope.md), [ADR-0053](0053-per-org-app-enablement.md)):** A one-person company needs daily business webmail ON by default even when Email Marketing (`email`) and CRM (`crm`) are OFF.
2. **One write path and strict tenancy ([AGENTS.md](../../AGENTS.md), [ADR-0007](0007-tenancy-and-context.md)):** Every state mutation runs through `Runtime.execute()`. Every tenant table has `org_id`, `PRIMARY KEY (org_id, id)`, and RLS. Private mailboxes must remain unreadable across users even within the same org.
3. **Zero trust on external email ([ADR-0018](0018-untrusted-content.md)):** Inbound email MIME, HTML, links, tracking pixels, and attachments are attacker-controlled. No raw MIME or HTML parser may enter the kernel/worker dependency tree; no raw email HTML may execute on the `apps/app` origin; no tenant-supplied IMAP/SMTP host may reach internal or metadata IP ranges.
4. **AI-first internal work with human-approved external send ([DESIGN.md](../../DESIGN.md) Section 1.1, Owner Decision A2):** Safe internal AI work (triage, tagging, thread summary, action extraction, invoice-attachment detection, draft replies) runs automatically through `packages/agent` AI budget metering; outbound sending always requires explicit human approval bound to the reviewed draft revision; core webmail works 100% with AI off; Vy (`gm`) remains the sole conversational interface.
5. **Clean AGPL core vs private Ludy Cloud separation ([AGENTS.md](../../AGENTS.md), [ADR-0027](0027-oss-core-and-crove-cloud.md)):** `DOS/Ludy` never depends on DOS services, hardcoded mail clusters, or proprietary billing. Mail-server IP reputation, anti-abuse enforcement, and managed hosting quotas belong strictly in Ludy Cloud.
6. **Reuse proven primitives without cross-module SQL:** Extract shared Gmail/Outlook OAuth and transport primitives from `apps/kernel/src/rep-mailbox-adapters.ts`, extend `apps/kernel/src/email-preview-ticket.ts` CSP sandboxing, and reuse `modules/email/src/dkim.ts` and `packages/mail/src/dns.ts` patterns without introducing cross-module SQL (`tools/test/module-schemas.test.ts`).

## Decision

### 1. Dedicated `mail` Module (`modules/mail`, Schema `ludy_mail`) Separate from `modules/email`

Introduce a dedicated switchable module `mail` (`@ludy/mod-mail`, Postgres schema `ludy_mail`, registered in `MODULE_IDS` and `SWITCHABLE_MODULE_IDS` in [`packages/kernel-contract/src/apps.ts`](../../packages/kernel-contract/src/apps.ts)).

- **Clean separation from `modules/email` (`ludy_email`):**
  - `modules/email` remains focused on bulk marketing campaigns, consent/unsubscribe legal compliance (Decree 91/2020/ND-CP, PDPL 91/2025/QH15), marketing sender warm-up, and transactional templates ([ADR-0034](0034-outbound-email.md)).
  - `modules/mail` owns daily 1-to-1 and shared-team business webmail: connected mailboxes, folders/labels, threads, messages, attachments, cross-app thread links, and Phase 2 custom-domain hosted mailbox configuration.
  - **`solo` org default ON:** `mail` is intentionally excluded from both `ORG_KIND_APPS_OFF.solo` and `ORG_KIND_APPS_OFF.team`. A solo org gets Ludy Mail out of the box even while `email` (Email Marketing) and `crm` remain off.
- **Shared sync primitive extraction (no duplicate OAuth stacks):**
  - Extract provider-neutral OAuth 2.0 PKCE helpers, SSRF-locked Gmail (`oauth2.googleapis.com`, `gmail.googleapis.com`) and Microsoft Graph (`login.microsoftonline.com`, `graph.microsoft.com`) request/refresh/revoke helpers, and RFC 5322 address parsing (`extractBareEmail`, `extractEmailListWithTruncation`, `sanitizeHeaderValue`) currently in [`apps/kernel/src/rep-mailbox-adapters.ts`](../../apps/kernel/src/rep-mailbox-adapters.ts) into a shared adapter package (`@ludy/mail` sync subpath) consumed by both `modules/mail` workers (injected through `WorkerDeps`) and `ludy_crm` rep mailbox sync.
  - Keep webmail history sync behavior distinct from CRM rep-sync filtering: CRM rep sync polls only `historyTypes=messageAdded` and skips `DRAFT`/`SPAM`/`TRASH`, whereas Ludy Mail webmail polls `historyTypes=messageAdded,messageDeleted,labelAdded,labelRemoved` (mapping `DRAFT`, `SPAM`, `TRASH`, and custom labels, with full resync recovery on 404 expired `historyId`).
  - Extend the shared adapter package with:
    1. **IMAP / SMTP adapter** (`STARTTLS` on port 587 and implicit TLS on ports 993/465) for Vietnamese and international business mail hosts (Mat Bao, PA Vietnam, Zoho, Yandex, cPanel, self-hosted Stalwart/Dovecot), supporting `CONDSTORE` (`HIGHESTMODSEQ`) where advertised plus periodic UID-set + `FLAGS` reconciliation for non-`CONDSTORE` servers and full folder re-index on `UIDVALIDITY` reset.
    2. **Local Sandbox / Mailpit adapter** requiring zero external credentials or network so `docker compose up` and CI exercise full sync, read, reply, and send flows offline.
  - `modules/mail` never queries `ludy_email.*`, `ludy_crm.*`, `ludy_finance.*`, `ludy_messenger.*`, or `ludy_projects.*` directly (`tools/test/module-schemas.test.ts`); cross-app actions run exclusively through `ctx.installed(...)`, `ctx.appEnabled(...)`, `ctx.query(...)`, `ctx.run(...)`, and kernel outbox events.

### 2. Navigation & Shell v2 Placement (`teamwork` Sub-App with 1-Click AppRail Pin)

Register `mail` under the `teamwork` App (`MODULE_CATALOG.mail = { app: 'teamwork', switchable: true }`) at canonical route `/$slug/mail`:

- **Why `teamwork` + 1-click `AppRail` pin instead of a 10th top-level App in Phase 1:**
  1. Preserves the 9-App catalog (`APP_IDS`) finalized in Navigation & Shell v2 ([navigation-shell-v2.md](../plan/navigation-shell-v2.md), `#13295`) with zero rail bloat or catalog migration churn.
  2. Aligns with `solo` org defaults: `teamwork` (`notes`, `projects`, `meetings`, `tasks`, `calendar`) is ON by default for `solo` and `team` orgs alike.
  3. Any member who lives in email daily pins `/$slug/mail` directly onto the persistent left `AppRail` in 1 click via the existing `useAppRailPins` store ([`apps/app/src/lib/app-rail-pins.ts`](../../apps/app/src/lib/app-rail-pins.ts), synced to Postgres via `navPrefs.set`) and can also launch or pin it from the `Workplace` launcher (`#13295`).
  4. Keeps the route URL clean (`/$slug/mail`) so optional future promotion to a standalone top-level `AppId` (if user adoption warrants it) is a zero-URL-change, zero-schema-change catalog edit.
- **Full-bleed 3-pane shell geometry:**
  - `/$slug/mail` joins the `full-bleed` shell width tier in `apps/app/src/lib/project-nav-prefs.ts` (`resolveShellWidthMode` / `isFullBleedWorkspacePath`: `max-w-none px-0 py-0`, container height `calc(100dvh - var(--shell-topbar-h))`, zero dead page header).
  - On desktop `xl+`, the Teamwork secondary sidebar auto-collapses (mirroring `isSocialInboxPath` in `apps/app/src/lib/sidebar-rail.ts`) so Pane 1 (Mail Sidebar), Pane 2 (Thread List), and Pane 3 (Reader & Composer) claim 100% of the workspace width. On mobile (`375px`), panes stack cleanly with `>= 44px` tap targets.

### 3. Private vs Shared Mailbox RBAC, RLS, and Definer-Only Credential Vault

Ludy Mail supports both **private personal business mailboxes** (e.g. `an@example.com`) and **shared team mailboxes** (e.g. `sales@`, `support@`, `ketoan@`) under strict PostgreSQL tenancy and privacy boundaries:

- **Schema and RLS baseline:**
  - Every tenant table in `ludy_mail` has `org_id uuid NOT NULL`, `PRIMARY KEY (org_id, id)`, RLS enabled via the 1-argument helper `ludy_kernel.apply_tenant_rls('ludy_mail.<table>'::regclass)` (which installs `agent_write_guard_install` internally and denies org-wide `agent` context by default), and login roles own nothing.
  - `MACHINERY` tables (`ludy_mail.mailbox_credential`, `ludy_mail.hosted_dkim_key`) use `ENABLE ROW LEVEL SECURITY` + `REVOKE ALL` + `ludy_kernel.agent_write_guard_install('ludy_mail.<table>'::regclass)` with zero permissive policies.
  - To prevent Postgres `42P17` RLS infinite recursion between `mailbox_account` and `mailbox_member`, define a `STABLE SECURITY DEFINER` boolean helper `ludy_mail.can_read_mailbox(p_org_id uuid, p_mailbox_id uuid)` (`search_path = pg_catalog, pg_temp`) that checks mailbox visibility for a given caller user ID (`ctx_user_id()` in `user` context, or `ctx_member_vy_user_id()` in `member_vy` context).
  - Every mailbox-scoped table (`mailbox_account`, `mailbox_member`, `folder`, `thread`, `thread_folder`, `message`, `message_attachment`, `thread_link`) carries **`RESTRICTIVE` RLS policies**:
    1. **`mailbox_visibility`:**
       - In `user` context (`ctx_user_id() IS NOT NULL`): `scope = 'private'` is visible ONLY when `owner_user_id = ctx_user_id()` (no other member, not even org `owner` or `admin`, can read another member's private mailbox); `scope = 'shared'` is visible ONLY when the caller has an active `ludy_mail.mailbox_member` row via `can_read_mailbox`. On `ludy_mail.message`, unshared drafts (`status = 'draft' AND draft_visibility = 'author_only'`) are further restricted to `draft_author_user_id = ctx_user_id()` so AI-generated or in-progress drafts are never exposed to other shared-mailbox members (including `viewer`) before the author shares or sends them.
       - In `member_vy` context ([ADR-0049](0049-member-scoped-vy.md)): visible ONLY for mailboxes readable by `ctx_member_vy_user_id()` via `can_read_mailbox` (and never another member's `author_only` drafts), registered explicitly in `MEMBER_VY_READS` in `rls-matrix.db.test.ts`.
       - In `system` worker context (`ctx_user_id() IS NULL AND ctx_agent_id() IS NULL`): permitted strictly for sync, send-record, and revocation workers; AI jobs NEVER read private mail in `system` context (see Section 5).
    2. **`mcp_sealed_closed`:** Denies MCP grant reads/writes of raw `ludy_mail.*` rows by default (matching `20270610210000_ludy_crm_rep_mailbox_sync.sql`).
  - Role enforcement inside `mailbox_member`:
    - `manager`: read, triage, draft, send, manage folders/signatures, add/remove shared mailbox members (org `owner`/`admin` can also bootstrap and administer shared mailbox membership via R2 commands without reading private mailboxes).
    - `sender`: read, triage, draft, send, cross-app link.
    - `viewer`: read-only (cannot draft, send, delete, or modify shared folders).
- **Definer-only credential store (`ludy_mail.mailbox_credential`):**
  - Classified as a `MACHINERY` table in `rls-matrix.db.test.ts` and registered in `channel-credentials.db.test.ts` (`SEALED_ALLOWANCES` in Step 0 -> `SEALED_STORES` in Slice 1): `REVOKE ALL` from `ludy_app`, `ludy_worker`, `ludy_tenant`, `ludy_definer_tenant`, `ludy_auth_reader`; RLS enabled with zero permissive policies.
  - Stores only `CredentialBroker` AES-256-GCM sealed `envelope bytea` and `key_id text`, bound to AAD `{ orgId, provider: 'mail_' || provider, externalAccountId: mailboxAccountId }`. Plaintext OAuth tokens and IMAP/SMTP passwords never appear in SQL queries, audit rows, outbox events, RPC responses, or logs.
  - Split worker credential access into two distinct `SECURITY DEFINER` helpers (`search_path = pg_catalog, pg_temp`):
    1. **`ludy_mail.mailbox_credential_open_for_sync`:** Used by `mail-sync` and `mail-send`; verifies active org status, `ludy_kernel.org_app_on(org_id, 'mail')`, and (for private mailboxes) that `owner_user_id` is still an active member of `org_id`.
    2. **`ludy_mail.mailbox_credential_open_for_revoke`:** Keeping path used on `kernel.member.removed`, user disconnect, or org offboarding; permitted even when `mail` is toggled off or `owner_user_id` has already been removed, and authorized ONLY to revoke the token at the provider and delete the `mailbox_credential` row (never sync or send). Note that Microsoft Graph does not expose per-app OAuth token revocation without invalidating all user sessions (`OutlookMailboxAdapter.revokeMailboxToken`), so for Outlook Ludy wipes the sealed token locally and marks the mailbox revoked/disconnected.
- **SSE stream hint privacy (`apps/kernel/src/stream.ts`):**
  - Private mailbox hints MUST use `@<owner_user_id>` recipient scoping (`RECIPIENT_HINT_TYPES`) and shared mailbox hints MUST filter fail-closed by `mailbox_member` membership (mirroring `CONVERSATION_HINT_TYPES`) so private mailbox IDs or activity never broadcast over org-wide SSE streams.
- **Offboarding export and purge ([ADR-0017](0017-crypto-shredding.md), [org-offboarding.md](../runbooks/org-offboarding.md)):**
  - Add `'ludy_mail'` to `COVERED_SCHEMAS` in `apps/kernel/test/org-export-coverage.ts`. Because `org-export-coverage.ts` forbids placing a table in both `EXPORT_TABLES` and `NOT_EXPORTED`, mixed private/shared tables (`mailbox_account`, `mailbox_member`, `folder`, `thread`, `thread_folder`, `message`, `message_attachment`, `thread_link`) are registered in `NOT_EXPORTED` and exported solely via a filtered definer (`ludy_kernel.mail_shared_export_rows()`, mirroring `ludy_meetings.meeting` -> `ludy_kernel.meeting_export_rows()` in `packages/kernel/src/offboarding.ts`) that exports shared mailbox records without tokens or cursors alongside an aggregate private-mailbox count definer. Private mailbox contents, `mailbox_credential`, and `hosted_dkim_key` are NEVER exported.
  - `ludy_kernel.org_purge` deletes all `ludy_mail.*` rows and returns BOTH `message_attachment.storage_key` AND `message.sanitized_html_key` in `blob_keys` so `apps/kernel/src/org-purge.ts` deletes all `mail/<org_id>/` blobs.

### 4. Untrusted MIME, Sandboxed HTML Preview, and IMAP/SMTP SSRF Threat Model

All email content is untrusted per [ADR-0018](0018-untrusted-content.md):

1. **MIME parsing and HTML sanitization strictly in `apps/extract`:**
   - Raw RFC 5322 MIME payloads (IMAP fetches, raw provider messages, forwarded `.eml` attachments) are parsed exclusively inside `apps/extract` (`postal-mime` in the one-process-per-parse Node permission sandbox: zero network, zero env secrets, 40 MiB cap, 25 s timeout, 768 MB RSS watchdog).
   - No MIME, HTML, or XML parser package may be added to `apps/kernel`, `modules/mail`, or `packages/mail` (`tools/test/parser-imports.test.ts` remains green).
   - Add a `mail_mime` extraction kind in `apps/extract` (adding a vetted deterministic allowlist HTML sanitizer package strictly inside `apps/extract/package.json` in Slice 2) that extracts headers (`Message-ID`, `In-Reply-To`, `References`, `From`, `To`, `Cc`, `Date`), plain text, bounded attachment metadata/bytes, and a **pre-sanitized HTML body** that:
     - Strips `<script>`, `<iframe>`, `<object>`, `<embed>`, `<applet>`, `<form>`, `<base>`, `<meta http-equiv>`, inline `on*` event attributes, and dangerous URI schemes (`javascript:`, `vbscript:`, `data:text/html`).
     - Rewrites every `<a href>` to allow only `https:`, `http:`, and `mailto:` schemes and forces `target="_blank" rel="noopener noreferrer"`.
   - Mailbox signatures are stored as plain text or bounded Markdown rendered with Ludy's existing safe renderer (or, if rich HTML signatures are later enabled, sanitized exclusively through `apps/extract` on save).
2. **Sandboxed HTML rendering extending `email-preview-ticket.ts`:**
   - Email HTML is NEVER injected into the `apps/app` SPA DOM.
   - Pane 3 renders HTML bodies strictly inside an `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` pointing to a dedicated ticket-authenticated route `GET /api/mail/message-preview` (modeled on [`apps/kernel/src/email-preview-ticket.ts`](../../apps/kernel/src/email-preview-ticket.ts) canonical v2 HMAC framing, `TTL <= 600s`, bound to `(orgId, userId, sessionId, aal, mfaAt, messageId, allowRemoteImages)`).
   - Every GET re-verifies the ticket signature/expiry, active session, caller's RLS visibility on `messageId`, and `mail` module enablement (`MODULE_OFF` -> opaque 401/404).
   - **Strict CSP blocking remote images and tracking pixels by default while keeping business links clickable:**
     - Default (`allowRemoteImages = false`):
       `sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors <app-origin>`
     - Because `img-src` allows `data:` only by default, third-party tracking pixels and external image beacons cannot phone home when a user reads an email, while legitimate `https:`/`http:`/`mailto:` links open safely in a new tab outside the sandbox without scripts or same-origin access.
     - Clicking **"Hiển thị hình ảnh"** mints a fresh ticket with `allowRemoteImages = true`, relaxing `img-src` to `https: data:` while keeping `sandbox allow-popups allow-popups-to-escape-sandbox`, `default-src 'none'`, `base-uri 'none'`, and `form-action 'none'` unconditionally locked.
     - Inline `cid:` images attached to the same message are resolved from verified `mail/<org_id>/` blobs and rendered as bounded `data:` URIs (only for allowlisted raster MIME types `image/png`, `image/jpeg`, `image/gif`, `image/webp`; never `image/svg+xml` inline).
3. **SSRF protection and `job-egress` compliance for provider APIs and IMAP/SMTP hosts:**
   - `apps/kernel/test/invariant/job-egress.ts` bans `node:net`, `node:tls`, and `node:dns` imports inside `apps/kernel/src/` (`raw_network`) and classifies direct `guardedRequest` calls inside `apps/kernel/src/` solely as `tenant_url`.
   - Therefore, place the **DNS-pinned TLS TCP guard** (`guardedTlsConnect`) inside [`packages/kernel-runtime/src/egress.ts`](../../packages/kernel-runtime/src/egress.ts) (reusing its private `BLOCKED_V4`/`BLOCKED_V6` and `isPublicAddress`, and adding `guardedTlsConnect` to `GUARDS` in `job-egress.ts` in Step 0), and wire Gmail, Microsoft Graph, and IMAP/SMTP transport adapters from `@ludy/mail` through `WorkerDeps` mapped in `DEPS_REACH` (`PENDING_DEPS` in Step 0) so `QUEUES.mailSync` and `QUEUES.mailSend` cleanly declare and reach `['provider:gmail', 'provider:outlook', 'tenant_url']`.
   - The DNS-pinned TLS guard resolves all A and AAAA records first; refuses the host if ANY resolved address is loopback, RFC 1918 private, link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`), multicast, documentation, or IPv4-mapped IPv6; connects directly to the validated IP with TLS `servername` (SNI) set to the original hostname (blocking DNS rebinding); restricts ports to `{993, 465, 587}`; enforces TLS or mandatory `STARTTLS`; and verifies certificates (`rejectUnauthorized: true`).
   - A localhost override for Mailpit / integration testing is permitted ONLY when `PUBLIC_URL` and `APP_URL` are local/unset and `NODE_ENV !== 'production'` (identical to `repMailboxConfigFromEnv`).

### 5. AI-First Automation Policy and Human Send Approval (Owner Decision A2)

Ludy Mail makes AI an ambient daily productivity layer while enforcing Ludy's hard safety and privacy boundaries:

- **Metered automatic internal AI (`packages/agent/src/meter.ts`) and ADR-0049 compliance:**
  - Register three feature keys under module budget `'mail'` in `AI_FEATURES`:
    - `mail.triage_and_extract`: runs on newly synced non-spam inbound threads (configurable per mailbox, ON by default when org AI is on) to propose smart category/priority labels, extract action items, detect Vietnamese e-invoice XML/PDF or receipt attachments for Finance intake, and surface CRM contact/deal match candidates. For private mailboxes, `mail-ai-triage` NEVER reads email rows in `system` context; it executes in **`member_vy` context** ([ADR-0049](0049-member-scoped-vy.md)) checking `vy.use` permission, per-mailbox opt-in (`auto_ai_triage_enabled = true`), AI kill switches, and the AI budget meter.
    - `mail.thread_summary`: generates concise Vietnamese/English thread summaries and key decisions for multi-message threads (using `member_vy` context for background runs or caller `user` context on demand).
    - `mail.reply_draft`: generates contextual Vietnamese/English reply drafts saved strictly as `draft` with `tainted = true` and `draft_visibility = 'author_only'` (`draft_author_user_id = ctx_user_id()`). For shared mailboxes, `mail.reply_draft` either keeps the draft `author_only` until explicitly shared/sent AND restricts any shared-visible draft grounding strictly to thread contents visible to all members of that shared mailbox, preventing caller-private CRM/project context from leaking to other mailbox members (including `viewer`).
  - All calls go through `withAiScope` + `metered` in `packages/agent`. Prompts wrap email content in nonce-fenced untrusted data blocks, pass zero LLM tools, validate output against strict Zod schemas, and record `tainted = true`.
- **Mandatory explicit 1-tap human send approval bound to exact draft revision:**
  - Outbound sending (`mail.message.send`) is an `R2`, `sideEffect: 'external'` command executed via `Runtime.execute()`, restricted strictly to human user actors (`owner`, `admin`, `member` with `manager` or `sender` mailbox access). Agent actors, MCP grants, and background workers are refused at the command and DB guard layers.
  - `mail.message.send` requires `expectedDraftVersion` and `expectedContentHash` (covering `to`/`cc`/`bcc`, subject, body, and attachment IDs/hashes), locks the draft row, rejects concurrent edits in shared mailboxes with `409 DRAFT_CONFLICT`, and freezes that exact revision when moving `draft -> queued`.
  - **No duplicate send after worker crash (ADR-0025):** Before calling Gmail/Graph/SMTP, `mail-send` checks prior `ludy_kernel.external_call` rows for `message_id`. If a prior attempt is still `started` (worker crashed mid-call), the worker reconciles by deterministic `Message-ID` only when the provider supports idempotent lookup; otherwise it transitions the message directly to `ambiguous` and NEVER auto-retries. Only an explicit human "send again" (`R2`) command initiates a new attempt.
- **100% AI-off functionality and Vy-only interface:**
  - When AI is disabled or the org's AI budget hits 100%, Ludy Mail degrades gracefully: zero errors, zero broken banners; deterministic filename/MIME heuristics still flag `.xml`/`.pdf` invoice attachments and exact-email CRM matches.
  - Following [DESIGN.md](../../DESIGN.md) Section 1.1, **Vy (`gm`)** is the single conversational Q&A and task-dispatch interface. Ludy Mail adds NO `"Hỏi <name>"` buttons, NO separate mail-bot chat drawer, and NO coworker chat switcher.

### 6. Phase 2 Custom-Domain Provisioned Mailboxes: AGPL Core vs Private Ludy Cloud Boundary

To satisfy Owner Decision A2 without violating `AGENTS.md` or [ADR-0027](0027-oss-core-and-crove-cloud.md), Phase 2 splits responsibilities strictly at a vendor-neutral provisioning port:

| Concern | Open-Source `DOS/Ludy` Core (AGPL-3.0, `docker compose up`) | Private `Ludy Cloud` Layer (`ludy-cloud`, never in `DOS/Ludy`) |
| --- | --- | --- |
| **Domain DNS verification wizard** | Built-in `ludy_mail.hosted_domain` + `ludy_mail.hosted_dkim_key` (MACHINERY, AAD `{ orgId, provider: 'mail_hosted_dkim', externalAccountId: hostedDomainId }`), extending [`modules/email/src/dkim.ts`](../../modules/email/src/dkim.ts) (2048-bit RSA) and [`packages/mail/src/dns.ts`](../../packages/mail/src/dns.ts) (`resolveTxt` + `resolveMx`) via `QUEUES.mailDomainCheck` (`['provider:mail']`) to verify MX, SPF, DKIM, and DMARC via DNS lookups only. Enforces one org per verified domain. | Managed DNS auto-configuration UX helpers (optional registrar integrations) and custom Cloud MX target hostnames supplied via deployment env config. |
| **Mailbox provisioning protocol** | Vendor-neutral `MailboxProvisioningAdapter` interface (`provisionDomain`, `createMailbox`, `addAlias`, `suspendMailbox`, `deleteMailbox`, `transferMailbox`) with open-source **`stalwart`** (JMAP RFC 8620/8621 + Stalwart Admin API), **`external_imap`** (BYO Dovecot/Mailcow), and **`sandbox`** (local dev / Mailpit) adapters. Zero DOS URLs or credentials. | Managed multi-tenant mail cluster adapter wired by Ludy Cloud deployment config. |
| **Mailbox lifecycle & offboarding transfer** | Org owner/admin commands in `modules/mail`: create `user@example.com`, create shared aliases (`sales@`, `ketoan@`), suspend, and audited **offboarding mail transfer** (`mail.hosted_mailbox.transfer`, `R3` fresh MFA, transferring a departing employee's company-provisioned mailbox archive to a designated manager). | Storage quota enforcement and paid mailbox seat entitlements via Ludy's `Billing.entitlements` port. |
| **IP reputation, deliverability & anti-abuse** | Self-hosters operate their own relay or Stalwart server and own their IP reputation. Core provides standard SPF/DKIM/DMARC alignment checks and per-org send rate caps. | Managed outbound IP pools, IP warm-up, PTR/rDNS, Feedback Loops (FBL), compromised-account circuit breakers, automated DKIM rotation orchestration, abuse monitoring, and operator kill switches. |

## Consequences

- **Good:** Solo founders and SMEs get Ludy Mail ON by default without enabling Email Marketing or CRM, and can pin Mail onto the left `AppRail` in 1 click without bloating the 9-App catalog.
- **Good:** Private employee emails and unshared drafts are cryptographically and structurally isolated from other members and org admins via `RESTRICTIVE` RLS (with a cycle-free `SECURITY DEFINER` helper), `member_vy` scoping, and split sync/revoke `CredentialBroker` definers, while shared team mailboxes (`sales@`, `ketoan@`) support clean role-based collaboration.
- **Good:** Attackers cannot execute scripts on `apps/app`, leak open-tracking beacons by default, exploit MIME/HTML parser CVEs inside the kernel container, or pivot IMAP/SMTP settings into internal/metadata IPs, while business links stay clickable inside `allow-popups allow-popups-to-escape-sandbox`.
- **Good:** Phase 2 hosted custom-domain mailboxes ship on a clean open-source JMAP/Stalwart adapter so `DOS/Ludy` stays 100% AGPL self-hostable while Ludy Cloud owns high-risk mail-server IP reputation and anti-abuse operations.
- **Cost:** Adding a new module (`mail`, schema `ludy_mail`) requires completing the Step 0 invariant pre-registrations (`rls-matrix`, `channel-credentials`, `app-gate-routes`, `app-gate-keeping`, `job-egress`, `org-export-coverage`) and adding `mail/` prefix support in `packages/kernel-runtime/src/storage.ts` before Slice 1/2 merge.
- **Cost:** Serving HTML email through `/api/mail/message-preview` tickets and `apps/extract` adds one sandbox parse step at sync time and one short-lived ticket mint when opening an HTML message; both are bounded and cached cleanly per message version.

## Alternatives considered

1. **Fold Ludy Mail inside `modules/email` (`ludy_email.*`):**
   - Rejected. `modules/email` lives under `marketing` and is OFF by default for `solo` orgs. Mixing personal/shared 1-to-1 webmail with bulk marketing campaigns would force solo users to turn on Marketing to read daily email, couple bulk-sender Decree 91 `[QC]` / consent rules into 1-to-1 correspondence, and complicate per-org app toggles ([ADR-0053](0053-per-org-app-enablement.md)).
2. **Make Ludy Mail a 10th top-level App (`APP_IDS`) immediately in Phase 1:**
   - Rejected for Phase 1. Navigation & Shell v2 (`#13295`) just consolidated the 9-App catalog and introduced 1-click sub-app pinning (`useAppRailPins`) plus the `Workplace` launcher. Placing Mail under `teamwork` at `/$slug/mail` ships faster with zero catalog churn while still giving daily users a 1-click top-level rail icon, and keeps the door open to promote it later without changing routes or schemas.
3. **Render sanitized email HTML directly inside `apps/app` with client-side DOMPurify:**
   - Rejected. Client-side sanitization on the authenticated `apps/app` origin leaves zero defense-in-depth against sanitizer bypasses, CSS exfiltration, or tracking pixels. Server-side pre-sanitization in `apps/extract` plus an isolated `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` with `default-src 'none'` and `img-src data:` enforces origin and network isolation at the browser level.
4. **Embed a full SMTP/IMAP MTA inside the `apps/kernel` container or hardcode a managed mail vendor in `DOS/Ludy`:**
   - Rejected. Running an MTA inside the kernel violates single-responsibility container hardening and [ADR-0018](0018-untrusted-content.md), while hardcoding a proprietary hosted vendor violates `AGENTS.md` and [ADR-0027](0027-oss-core-and-crove-cloud.md). A pluggable `MailboxProvisioningAdapter` with an open-source Stalwart JMAP adapter gives self-hosters a clean optional companion container while keeping Ludy Cloud's managed reputation stack cleanly separated.

## Acceptance tests (verified across Slices 0 to 5)

1. **Cross-org, private-mailbox, and draft-visibility isolation (`mail-isolation.db.test.ts`, `rls-matrix.db.test.ts`):** Org B cannot read Org A's mailboxes or messages; within Org A, an org owner or admin cannot read another member's `scope = 'private'` mailbox rows; a non-member cannot read a `scope = 'shared'` mailbox; a `viewer` on a shared mailbox is refused on draft/send and cannot read another author's `author_only` draft; `mailbox_account` <-> `mailbox_member` RLS incurs zero `42P17` recursion.
2. **Credential sealing and revocation (`mail-credentials.db.test.ts`, `channel-credentials.db.test.ts`):** OAuth tokens and IMAP/SMTP passwords exist only as `CredentialBroker` envelopes in definer-only `ludy_mail.mailbox_credential`; zero plaintext secret appears in SQL, audit rows, events, or API answers; `mailbox_credential_open_for_sync` refuses removed members and `mail` off, while `mailbox_credential_open_for_revoke` still revokes and wipes tokens on `kernel.member.removed` and disconnect.
3. **HTML XSS, link safety, and tracking-pixel blocking (`mail-preview-security.test.ts`):** Hostile HTML containing `<script>`, `onerror`, `<form>`, `<meta refresh>`, `javascript:` links, and external `<img src="https://tracker.invalid/px.gif">` is pre-sanitized in `apps/extract` and served with `sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data:; form-action 'none'`; valid `https:` links carry `target="_blank" rel="noopener noreferrer"`; a tampered or cross-user preview ticket answers 401/404.
4. **IMAP/SMTP SSRF blocking (`mail-imap-egress.test.ts`, `job-egress.test.ts`):** Tenant-supplied IMAP/SMTP hosts resolving to `127.0.0.1`, `10.0.0.1`, `169.254.169.254`, `::1`, or `fc00::1`, or requesting non-allowlisted ports, are refused before any socket opens; `job-egress.test.ts` passes with zero `raw_network` violations.
5. **AI metering, ADR-0049 scoping, draft conflict, and idempotent send (`mail-ai-guard.db.test.ts`):** Prompt-injected emails produce tainted summaries/drafts only; `mail-ai-triage` runs private mail strictly in `member_vy` context; `mail.message.send` refuses agent/MCP actors, rejects stale `expectedDraftVersion`/`expectedContentHash` with `409 DRAFT_CONFLICT`, and never auto-retries a crashed `started` `external_call` into a duplicate email; disabling AI leaves reading, search, folders, sending, and cross-app links 100% operational.
6. **Zero-DOS self-hostability:** `docker compose up` boots Ludy Mail with the Sandbox/Mailpit adapter and passes end-to-end connect, sync, read, reply, cross-app forward, and Phase 2 DNS check tests with zero DOS environment variables.
