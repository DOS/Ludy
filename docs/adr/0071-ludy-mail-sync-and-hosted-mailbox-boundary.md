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
3. **Zero trust on external email ([ADR-0018](0018-untrusted-content.md)):** Inbound email MIME, HTML, links, tracking pixels, and attachments are attacker-controlled. No raw MIME parser may enter the kernel/worker dependency tree; no raw email HTML may execute on the `apps/app` origin; no tenant-supplied IMAP/SMTP host may reach internal or metadata IP ranges.
4. **AI-first internal work with human-approved external send ([DESIGN.md](../../DESIGN.md) Section 1.1, Owner Decision A2):** Safe internal AI work (triage, tagging, thread summary, action extraction, invoice-attachment detection, draft replies) runs automatically through `packages/agent` AI budget metering; outbound sending always requires explicit human approval; core webmail works 100% with AI off; Vy (`gm`) remains the sole conversational interface.
5. **Clean AGPL core vs private Ludy Cloud separation ([AGENTS.md](../../AGENTS.md), [ADR-0027](0027-oss-core-and-crove-cloud.md)):** `DOS/Ludy` never depends on DOS services, hardcoded mail clusters, or proprietary billing. Mail-server IP reputation, anti-abuse enforcement, and managed hosting quotas belong strictly in Ludy Cloud.
6. **Reuse proven primitives without cross-module SQL:** Extract shared Gmail/Outlook OAuth and delta-sync primitives from `apps/kernel/src/rep-mailbox-adapters.ts`, extend `apps/kernel/src/email-preview-ticket.ts` CSP sandboxing, and reuse `modules/email/src/dkim.ts` and `packages/mail/src/dns.ts` patterns without introducing cross-module SQL (`tools/test/module-schemas.test.ts`).

## Decision

### 1. Dedicated `mail` Module (`modules/mail`, Schema `ludy_mail`) Separate from `modules/email`

Introduce a dedicated switchable module `mail` (`@ludy/mod-mail`, Postgres schema `ludy_mail`, registered in `MODULE_IDS` and `SWITCHABLE_MODULE_IDS` in [`packages/kernel-contract/src/apps.ts`](../../packages/kernel-contract/src/apps.ts)).

- **Clean separation from `modules/email` (`ludy_email`):**
  - `modules/email` remains focused on bulk marketing campaigns, consent/unsubscribe legal compliance (Decree 91/2020/ND-CP, PDPL 91/2025/QH15), marketing sender warm-up, and transactional templates ([ADR-0034](0034-outbound-email.md)).
  - `modules/mail` owns daily 1-to-1 and shared-team business webmail: connected mailboxes, folders/labels, threads, messages, attachments, cross-app thread links, and Phase 2 custom-domain hosted mailbox configuration.
  - **`solo` org default ON:** `mail` is intentionally excluded from both `ORG_KIND_APPS_OFF.solo` and `ORG_KIND_APPS_OFF.team`. A solo org gets Ludy Mail out of the box even while `email` (Email Marketing) and `crm` remain off.
- **Shared sync primitive extraction (no duplicate OAuth stacks):**
  - Extract provider-neutral OAuth 2.0 PKCE helpers, SSRF-locked Gmail (`oauth2.googleapis.com`, `gmail.googleapis.com`) and Microsoft Graph (`login.microsoftonline.com`, `graph.microsoft.com`) request/refresh/revoke/delta-sync helpers, and RFC 5322 address parsing (`extractBareEmail`, `extractEmailListWithTruncation`, `sanitizeHeaderValue`) currently in [`apps/kernel/src/rep-mailbox-adapters.ts`](../../apps/kernel/src/rep-mailbox-adapters.ts) into a shared adapter layer (e.g., `@ludy/mail` sync subpath or `apps/kernel/src/mailbox-provider-core.ts`) consumed by both `modules/mail` workers and `ludy_crm` rep mailbox sync.
  - Extend the shared adapter layer with:
    1. **IMAP / SMTP adapter** (`STARTTLS` on port 587 and implicit TLS on ports 993/465) for Vietnamese and international business mail hosts (Mat Bao, PA Vietnam, Zoho, Yandex, cPanel, self-hosted Stalwart/Dovecot).
    2. **Local Sandbox / Mailpit adapter** requiring zero external credentials or network so `docker compose up` and CI exercise full sync, read, reply, and send flows offline.
  - `modules/mail` never queries `ludy_email.*`, `ludy_crm.*`, `ludy_finance.*`, `ludy_messenger.*`, or `ludy_projects.*` directly (`tools/test/module-schemas.test.ts`); cross-app actions run exclusively through `ctx.query`, `ctx.command`, and kernel outbox events.

### 2. Navigation & Shell v2 Placement (`teamwork` Sub-App with 1-Click AppRail Pin)

Register `mail` under the `teamwork` App (`MODULE_CATALOG.mail = { app: 'teamwork', switchable: true }`) at canonical route `/$slug/mail`:

- **Why `teamwork` + 1-click `AppRail` pin instead of a 10th top-level App in Phase 1:**
  1. Preserves the 9-App catalog (`APP_IDS`) finalized in Navigation & Shell v2 ([navigation-shell-v2.md](../plan/navigation-shell-v2.md), `#13295`) with zero rail bloat or catalog migration churn.
  2. Aligns with `solo` org defaults: `teamwork` (`notes`, `projects`, `meetings`, `tasks`, `calendar`) is ON by default for `solo` and `team` orgs alike.
  3. Any member who lives in email daily pins `/$slug/mail` directly onto the persistent left `AppRail` in 1 click via the existing `useAppRailPins` store ([`apps/app/src/lib/app-rail-pins.ts`](../../apps/app/src/lib/app-rail-pins.ts), synced to Postgres via `navPrefs.set`) and can also launch or pin it from the `Workplace` launcher (`#13295`).
  4. Keeps the route URL clean (`/$slug/mail`) so optional future promotion to a standalone top-level `AppId` (if user adoption warrants it) is a zero-URL-change, zero-schema-change catalog edit.
- **Full-bleed 3-pane shell geometry:**
  - `/$slug/mail` joins the `full-bleed` shell width tier (`max-w-none px-0 py-0`, container height `calc(100dvh - var(--shell-topbar-h))`, zero dead page header).
  - On desktop `xl+`, the Teamwork secondary sidebar auto-collapses (mirroring `isSocialInboxPath` in `apps/app/src/lib/sidebar-rail.ts`) so Pane 1 (Mail Sidebar), Pane 2 (Thread List), and Pane 3 (Reader & Composer) claim 100% of the workspace width. On mobile (`375px`), panes stack cleanly with `>= 44px` tap targets.

### 3. Private vs Shared Mailbox RBAC, RLS, and Definer-Only Credential Vault

Ludy Mail supports both **private personal business mailboxes** (e.g. `an@example.com`) and **shared team mailboxes** (e.g. `sales@`, `support@`, `ketoan@`) under strict PostgreSQL tenancy and privacy boundaries:

- **Schema and RLS baseline:**
  - Every tenant table in `ludy_mail` has `org_id uuid NOT NULL`, `PRIMARY KEY (org_id, id)`, RLS enabled via `ludy_kernel.apply_tenant_rls('ludy_mail', '<table>')`, login roles own nothing, and `agent_write_guard_install` blocks unauthorized agent writes.
  - Every mailbox-scoped table (`mailbox_account`, `mailbox_member`, `folder`, `thread`, `message`, `message_attachment`, `thread_link`) additionally carries a **`RESTRICTIVE` RLS policy (`mailbox_visibility`)** evaluated in `user` context:
    - For `scope = 'private'`: visible ONLY when `mailbox_account.owner_user_id = ludy_kernel.ctx_user_id()`. No other member, not even an org `owner` or `admin`, can read another member's private mailbox threads, messages, drafts, or attachments.
    - For `scope = 'shared'`: visible ONLY when an active row exists in `ludy_mail.mailbox_member` for `(org_id, mailbox_id, ludy_kernel.ctx_user_id())`.
    - Role enforcement inside `mailbox_member`:
      - `manager`: read, triage, draft, send, manage folders/signatures, add/remove shared mailbox members (org `owner`/`admin` can also bootstrap and administer shared mailbox membership via R2 commands without reading private mailboxes).
      - `sender`: read, triage, draft, send, cross-app link.
      - `viewer`: read-only (cannot draft, send, delete, or modify shared folders).
    - **Agent read restriction:** `agent_read` policy defaults to `false` on `ludy_mail.*` tables so org-wide autonomous agents cannot scrape private email across members; member-scoped Vy reads follow [ADR-0049](0049-member-scoped-vy.md) caller-context boundaries only.
- **Definer-only credential store (`ludy_mail.mailbox_credential`):**
  - Classified as a `MACHINERY` table in `rls-matrix.db.test.ts` and registered in `channel-credentials.db.test.ts` (`SEALED_STORES`): `REVOKE ALL` from `ludy_app`, `ludy_worker`, `ludy_tenant`, `ludy_definer_tenant`, `ludy_auth_reader`; RLS enabled with zero permissive policies.
  - Stores only `CredentialBroker` AES-256-GCM sealed `envelope bytea` and `key_id text`, bound to AAD `{ orgId, provider: 'mail_<provider>', externalAccountId: mailboxAccountId }`. Plaintext OAuth tokens and IMAP/SMTP passwords never appear in SQL queries, audit rows, outbox events, RPC responses, or logs.
  - Opened solely by `ludy_worker` inside `SECURITY DEFINER` functions (`search_path = pg_catalog, pg_temp`) that verify active org status, `ludy_kernel.org_app_on(org_id, 'mail')`, and (for private mailboxes) that `owner_user_id` is still an active member of `org_id`. When a member leaves or is removed (`kernel.member.removed`), their private mailbox sync halts immediately and sealed tokens are queued for provider revocation and wipe.
- **Offboarding export and purge ([ADR-0017](0017-crypto-shredding.md), [org-offboarding.md](../runbooks/org-offboarding.md)):**
  - Private mailbox threads, messages, attachments, and `mailbox_credential` are NEVER exported in org-wide offboarding exports (export carries aggregate private mailbox counts only, matching private notes and `rep_mailbox_connection`). Shared mailbox threads/messages export cleanly without tokens or sync cursors.
  - `ludy_kernel.org_purge` deletes all `ludy_mail.*` rows and deletes all `mail/<org_id>/` attachment blobs.

### 4. Untrusted MIME, Sandboxed HTML Preview, and IMAP/SMTP SSRF Threat Model

All email content is untrusted per [ADR-0018](0018-untrusted-content.md):

1. **MIME parsing strictly in `apps/extract`:**
   - Raw RFC 5322 MIME payloads (IMAP fetches, raw provider messages, forwarded `.eml` attachments) are parsed exclusively inside `apps/extract` (`postal-mime` in the one-process-per-parse Node permission sandbox: zero network, zero env secrets, 40 MiB cap, 25 s timeout, 768 MB RSS watchdog).
   - No MIME, HTML, or XML parser package may be added to `apps/kernel`, `modules/mail`, or `packages/mail` (`tools/test/parser-imports.test.ts` remains green).
   - Add a dedicated `mail_mime` extraction kind (or bounded HTML field on `apps/extract`) that extracts headers (`Message-ID`, `In-Reply-To`, `References`, `From`, `To`, `Cc`, `Date`), plain text, bounded attachment metadata/bytes, and a **pre-sanitized HTML body** with `<script>`, `<iframe>`, `<object>`, `<embed>`, `<applet>`, `<form>`, `<base>`, `<meta http-equiv>`, inline `on*` event attributes, and `javascript:`/`vbscript:`/`data:text/html` URLs stripped deterministically.
2. **Sandboxed HTML rendering extending `email-preview-ticket.ts`:**
   - Email HTML is NEVER injected into the `apps/app` SPA DOM.
   - Pane 3 renders HTML bodies strictly inside an `<iframe sandbox>` pointing to a dedicated ticket-authenticated route `GET /api/mail/message-preview` (modeled on [`apps/kernel/src/email-preview-ticket.ts`](../../apps/kernel/src/email-preview-ticket.ts) canonical v2 HMAC framing, `TTL <= 600s`, bound to `(orgId, userId, sessionId, aal, mfaAt, messageId, allowRemoteImages)`).
   - Every GET re-verifies the ticket signature/expiry, active session, caller's RLS visibility on `messageId`, and `mail` module enablement (`MODULE_OFF` -> opaque 401/404).
   - **Strict CSP blocking remote images and tracking pixels by default:**
     - Default (`allowRemoteImages = false`):
       `sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors <app-origin>`
     - Because `img-src` allows `data:` only by default, third-party tracking pixels and external image beacons cannot phone home when a user reads an email.
     - Clicking **"Hiển thị hình ảnh"** mints a fresh ticket with `allowRemoteImages = true`, relaxing `img-src` to `https: data:` while keeping `sandbox`, `default-src 'none'`, `base-uri 'none'`, and `form-action 'none'` unconditionally locked.
     - Inline `cid:` images attached to the same message are resolved from verified `mail/<org_id>/` blobs and rendered as bounded `data:` URIs (only for allowlisted raster MIME types `image/png`, `image/jpeg`, `image/gif`, `image/webp`; never `image/svg+xml` inline).
3. **SSRF protection for provider APIs and tenant-supplied IMAP/SMTP hosts:**
   - Gmail and Microsoft Graph OAuth/sync/send calls go strictly through `guardedRequest` (`httpsOnly: true`, `maxRedirects: 0`, exact official host allowlists), declared in `QUEUE_EGRESS` as `provider:gmail` / `provider:outlook`.
   - Tenant-supplied IMAP/SMTP hosts (`imap_host`, `smtp_host`) declare `tenant_url` egress in `QUEUE_EGRESS` and connect through a dedicated **DNS-pinned TLS TCP guard** built on `isPublicAddress` (`BLOCKED_V4` / `BLOCKED_V6` in [`packages/kernel-runtime/src/egress.ts`](../../packages/kernel-runtime/src/egress.ts)):
     - Resolve all A and AAAA records first; refuse the host if ANY resolved address is loopback, RFC 1918 private, link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`), multicast, documentation, or IPv4-mapped IPv6.
     - Connect directly to the validated IP address with TLS `servername` (SNI) set to the original hostname so DNS rebinding cannot pivot a second lookup to an internal service.
     - Allow only standard encrypted mail ports (`993` IMAPS, `465` SMTPS, `587` SMTP with mandatory `STARTTLS`); refuse plaintext downgrade and verify TLS certificates (`rejectUnauthorized: true`).
     - A localhost override for Mailpit / integration testing is permitted ONLY when `PUBLIC_URL` and `APP_URL` are local/unset and `NODE_ENV !== 'production'` (identical to `repMailboxConfigFromEnv`).

### 5. AI-First Automation Policy and Human Send Approval (Owner Decision A2)

Ludy Mail makes AI an ambient daily productivity layer while enforcing Ludy's hard safety boundaries:

- **Metered automatic internal AI (`packages/agent/src/meter.ts`):**
  - Register three feature keys under module budget `'mail'` in `AI_FEATURES`:
    - `mail.triage_and_extract`: runs automatically on newly synced non-spam inbound threads (configurable per mailbox, ON by default when org AI is on) to propose smart category/priority labels, extract action items, detect Vietnamese e-invoice XML/PDF or receipt attachments for Finance intake, and surface CRM contact/deal match candidates.
    - `mail.thread_summary`: generates concise Vietnamese/English thread summaries and key decisions for multi-message threads.
    - `mail.reply_draft`: generates contextual Vietnamese/English reply drafts grounded in the thread and caller-visible CRM/project context, saved strictly as a tainted draft (`tainted = true`).
  - All calls go through `withAiScope` + `metered` in `packages/agent`. Prompts wrap email content in nonce-fenced untrusted data blocks, pass zero LLM tools, validate output against strict Zod schemas, and record `tainted = true`.
- **Mandatory explicit 1-tap human send approval:**
  - Outbound sending (`mail.message.send`) is an `R2`, `sideEffect: 'external'` command executed via `Runtime.execute()`, restricted strictly to human user actors (`owner`, `admin`, `member` with `manager` or `sender` mailbox access). Agent actors, MCP grants, and background workers are refused at the command and DB guard layers.
  - Every send records a `ludy_kernel.external_call` entry (`mail_send:<message_id>:<attempt>`). If a provider or SMTP call times out with an unknown outcome, the message moves to `ambiguous` and is surfaced to the human with an explicit warning rather than silently retried into a duplicate email.
- **100% AI-off functionality and Vy-only interface:**
  - When AI is disabled or the org's AI budget hits 100%, Ludy Mail degrades gracefully: zero errors, zero broken banners; deterministic filename/MIME heuristics still flag `.xml`/`.pdf` invoice attachments and exact-email CRM matches.
  - Following [DESIGN.md](../../DESIGN.md) Section 1.1, **Vy (`gm`)** is the single conversational Q&A and task-dispatch interface. Ludy Mail adds NO `"Hỏi <name>"` buttons, NO separate mail-bot chat drawer, and NO coworker chat switcher.

### 6. Phase 2 Custom-Domain Provisioned Mailboxes: AGPL Core vs Private Ludy Cloud Boundary

To satisfy Owner Decision A2 without violating `AGENTS.md` or [ADR-0027](0027-oss-core-and-crove-cloud.md), Phase 2 splits responsibilities strictly at a vendor-neutral provisioning port:

| Concern | Open-Source `DOS/Ludy` Core (AGPL-3.0, `docker compose up`) | Private `Ludy Cloud` Layer (`ludy-cloud`, never in `DOS/Ludy`) |
| --- | --- | --- |
| **Domain DNS verification wizard** | Built-in `ludy_mail.hosted_domain` + `ludy_mail.hosted_dkim_key` (MACHINERY), extending [`modules/email/src/dkim.ts`](../../modules/email/src/dkim.ts) (2048-bit RSA) and [`packages/mail/src/dns.ts`](../../packages/mail/src/dns.ts) (`resolveTxt` + `resolveMx`) to check MX, SPF, DKIM, and DMARC via DNS lookups only. Enforces one org per verified domain. | Managed DNS auto-configuration UX helpers (optional registrar integrations) and custom Cloud MX target hostnames supplied via deployment env config. |
| **Mailbox provisioning protocol** | Vendor-neutral `MailboxProvisioningAdapter` interface (`provisionDomain`, `createMailbox`, `addAlias`, `suspendMailbox`, `deleteMailbox`, `transferMailbox`) with open-source **`stalwart`** (JMAP RFC 8620/8621 + Stalwart Admin API), **`external_imap`** (BYO Dovecot/Mailcow), and **`sandbox`** (local dev / Mailpit) adapters. Zero DOS URLs or credentials. | Managed multi-tenant mail cluster adapter wired by Ludy Cloud deployment config. |
| **Mailbox lifecycle & offboarding transfer** | Org owner/admin commands in `modules/mail`: create `user@example.com`, create shared aliases (`sales@`, `ketoan@`), suspend, and audited **offboarding mail transfer** (`mail.mailbox.transfer`, `R3` fresh MFA, transferring a departing employee's company mailbox archive to a designated manager). | Storage quota enforcement and paid mailbox seat entitlements via Ludy's `Billing.entitlements` port. |
| **IP reputation, deliverability & anti-abuse** | Self-hosters operate their own relay or Stalwart server and own their IP reputation. Core provides standard SPF/DKIM/DMARC alignment checks and per-org send rate caps. | Managed outbound IP pools, IP warm-up, PTR/rDNS, Feedback Loops (FBL), compromised-account circuit breakers, automated DKIM rotation orchestration, abuse monitoring, and operator kill switches. |

## Consequences

- **Good:** Solo founders and SMEs get Ludy Mail ON by default without enabling Email Marketing or CRM, and can pin Mail onto the left `AppRail` in 1 click without bloating the 9-App catalog.
- **Good:** Private employee emails are cryptographically and structurally isolated from other members and org admins via `RESTRICTIVE` RLS and definer-only `CredentialBroker` envelopes, while shared team mailboxes (`sales@`, `ketoan@`) support clean role-based collaboration.
- **Good:** Attackers cannot execute scripts on `apps/app`, leak open-tracking beacons by default, exploit MIME parser CVEs inside the kernel container, or pivot IMAP/SMTP settings into internal/metadata IPs.
- **Good:** Phase 2 hosted custom-domain mailboxes ship on a clean open-source JMAP/Stalwart adapter so `DOS/Ludy` stays 100% AGPL self-hostable while Ludy Cloud owns high-risk mail-server IP reputation and anti-abuse operations.
- **Cost:** Adding a new module (`mail`, schema `ludy_mail`) requires completing the Step 0 invariant pre-registrations (`rls-matrix`, `channel-credentials`, `app-gate-routes`, `job-egress`, `org_purge`, `module-schemas`) before Slice 1 merges.
- **Cost:** Serving HTML email through `/api/mail/message-preview` tickets and `apps/extract` adds one sandbox parse step at sync time and one short-lived ticket mint when opening an HTML message; both are bounded and cached cleanly per message version.

## Alternatives considered

1. **Fold Ludy Mail inside `modules/email` (`ludy_email.*`):**
   - Rejected. `modules/email` lives under `marketing` and is OFF by default for `solo` orgs. Mixing personal/shared 1-to-1 webmail with bulk marketing campaigns would force solo users to turn on Marketing to read daily email, couple bulk-sender Decree 91 `[QC]` / consent rules into 1-to-1 correspondence, and complicate per-org app toggles ([ADR-0053](0053-per-org-app-enablement.md)).
2. **Make Ludy Mail a 10th top-level App (`APP_IDS`) immediately in Phase 1:**
   - Rejected for Phase 1. Navigation & Shell v2 (`#13295`) just consolidated the 9-App catalog and introduced 1-click sub-app pinning (`useAppRailPins`) plus the `Workplace` launcher. Placing Mail under `teamwork` at `/$slug/mail` ships faster with zero catalog churn while still giving daily users a 1-click top-level rail icon, and keeps the door open to promote it later without changing routes or schemas.
3. **Render sanitized email HTML directly inside `apps/app` with client-side DOMPurify:**
   - Rejected. Client-side sanitization on the authenticated `apps/app` origin leaves zero defense-in-depth against sanitizer bypasses, CSS exfiltration, or tracking pixels. Server-side pre-sanitization in `apps/extract` plus an isolated `<iframe sandbox>` with `default-src 'none'` and `img-src data:` enforces origin and network isolation at the browser level.
4. **Embed a full SMTP/IMAP MTA inside the `apps/kernel` container or hardcode a managed mail vendor in `DOS/Ludy`:**
   - Rejected. Running an MTA inside the kernel violates single-responsibility container hardening and [ADR-0018](0018-untrusted-content.md), while hardcoding a proprietary hosted vendor violates `AGENTS.md` and [ADR-0027](0027-oss-core-and-crove-cloud.md). A pluggable `MailboxProvisioningAdapter` with an open-source Stalwart JMAP adapter gives self-hosters a clean optional companion container while keeping Ludy Cloud's managed reputation stack cleanly separated.

## Acceptance tests (verified across Slices 0 to 5)

1. **Cross-org and private-mailbox isolation (`mail-isolation.db.test.ts`, `rls-matrix.db.test.ts`):** Org B cannot read Org A's mailboxes or messages; within Org A, an org owner or admin cannot read another member's `scope = 'private'` mailbox rows; a non-member cannot read a `scope = 'shared'` mailbox; a `viewer` on a shared mailbox is refused on draft/send.
2. **Credential sealing (`mail-credentials.db.test.ts`, `channel-credentials.db.test.ts`):** OAuth tokens and IMAP/SMTP passwords exist only as `CredentialBroker` envelopes in definer-only `ludy_mail.mailbox_credential`; zero plaintext secret appears in SQL, audit rows, events, or API answers; member removal stops sync and revokes/wipes private credentials.
3. **HTML XSS and tracking-pixel blocking (`mail-preview-security.test.ts`):** Hostile HTML containing `<script>`, `onerror`, `<form>`, `<meta refresh>`, and external `<img src="https://tracker.invalid/px.gif">` is pre-sanitized in `apps/extract` and served with `sandbox; default-src 'none'; img-src data:; form-action 'none'`; a tampered or cross-user preview ticket answers 401/404.
4. **IMAP/SMTP SSRF blocking (`mail-imap-egress.test.ts`, `job-egress.test.ts`):** Tenant-supplied IMAP/SMTP hosts resolving to `127.0.0.1`, `10.0.0.1`, `169.254.169.254`, `::1`, or `fc00::1`, or requesting non-allowlisted ports, are refused before any socket opens.
5. **AI metering, taint, and human send approval (`mail-ai-guard.db.test.ts`):** Prompt-injected emails produce tainted summaries/drafts only; `mail.message.send` refuses agent/MCP actors; disabling AI leaves reading, search, folders, sending, and cross-app links 100% operational.
6. **Zero-DOS self-hostability:** `docker compose up` boots Ludy Mail with the Sandbox/Mailpit adapter and passes end-to-end connect, sync, read, reply, cross-app forward, and Phase 2 DNS check tests with zero DOS environment variables.
