# Ludy Mail: 3-Pane AI Business Webmail Plan

> Architecture and delivery plan for **Ludy Mail** (`modules/mail`, schema `ludy_mail`), authored `2026-12-28` for Epic [#13355](https://github.com/DOS/Ludy/issues/13355) and Issue [#13368](https://github.com/DOS/Ludy/issues/13368).
>
> Owner approvals recorded on `2026-12-28` (Decisions A1 and A2):
> - **A1:** Build Ludy Mail as a first-class 3-pane AI business webmail app inspired by DingTalk Mail, Lark Email, and WeCom Emails, owned by Growth & Teamwork + Projects PO with Platform PO shared-core/security review.
> - **A2 (Dual Mailbox Architecture):** Ship **Phase 1 (Connect Existing Mailboxes: Gmail/Google Workspace OAuth, Outlook/Microsoft 365 Graph OAuth, and standard IMAP/SMTP)** first for fastest SME value, followed by **Phase 2 (Provisioned Custom-Domain Company Mailboxes)** preserving 100% AGPL self-hostability (`docker compose up`, zero DOS dependency) while isolating multi-tenant mail-server IP reputation and anti-abuse in Ludy Cloud.
>
> Architecture Decision Record: [ADR-0071](../adr/0071-ludy-mail-sync-and-hosted-mailbox-boundary.md). Related plans: [email.md](email.md), [navigation-shell-v2.md](navigation-shell-v2.md), [ludy-messenger-and-rail.md](ludy-messenger-and-rail.md), [scope.md](../product/scope.md).

---

## 1. Product Goal, Benchmarks, and OPC/SME AI-First Scope Gate

Vietnamese OPCs and SMEs communicate with customers, suppliers, accountants, and partners over email every day. Switching between external webmail tabs and Ludy breaks context: invoices sit in inbox attachments instead of entering Finance, customer threads stay detached from CRM deals, team questions get copy-pasted into chat, and follow-ups fall through the cracks.

**Ludy Mail** brings business email natively into Ludy so every message connects in 1 click to **Ludy Chat (Messenger)**, **Teamwork Tasks**, **CRM Contacts & Deals**, and **Finance Invoice Intake**, augmented by **Vy (`gm`)** AI summaries, automatic safe triage, and contextual reply drafts.

### 1.1 Benchmark Synthesis

| Benchmark | Patterns Adopted for Ludy Mail | Intentional Adaptation for Ludy OPC/SME |
| --- | --- | --- |
| **DingTalk Mail** | Calm 3-pane layout (Sidebar + Thread List + Reading/Compose), shared department mailboxes, fast attachment finder, bottom-pinned Mail Settings. | Keep folders and labels flat and lightweight; avoid enterprise Exchange/LDAP admin bloat. |
| **Lark Email** | Clean Vietnamese/English reading typography, inline cross-app handoff (share thread to Chat, create Task), offboarding mail transfer for departing employees (Phase 2). | Enforce Ludy's strict `Runtime.execute()` single write path and R3 fresh-MFA audit trail on offboarding transfer. |
| **WeCom Emails** | 1-click "Forward to Chat" card sharing full thread context into a team channel/DM, fast unread/flagged/important quick filters. | Keep Vy as the sole conversational AI interface ([DESIGN.md](../../DESIGN.md) Section 1.1); never add per-app coworker chatbots. |

### 1.2 OPC/SME AI-First Scope Gate

Checked against [AGENTS.md](../../AGENTS.md), [scope.md](../product/scope.md), and [DESIGN.md](../../DESIGN.md) Section 1.1:

| Gate | Requirement | How Ludy Mail Passes |
| --- | --- | --- |
| **1. Fit** | Serves a task an OPC or SME does at least monthly | Every OPC and SME reads, triages, and replies to customer, supplier, and tax/invoice emails daily. |
| **2. Smallest useful slice** | One person can use it with defaults and zero complex setup | `mail` is ON by default for `solo` and `team` orgs. A founder connects Gmail, Outlook, or custom-domain IMAP/SMTP in under 2 minutes and starts reading/replying immediately. |
| **3. AI part named** | Explicit AI coworker behavior per screen, metered, AI-off safe | Safe internal AI (`mail.triage_and_extract`, `mail.thread_summary`, `mail.reply_draft`) runs automatically through `packages/agent` AI budget metering: thread summaries, action-item extraction, smart categorization, invoice-attachment detection, CRM matching, and tainted reply drafts. 100% functional with AI off. |
| **4. Human approval** | Person approves money, messages, and external side effects | Outbound sending (`mail.message.send`, R2 `external`) ALWAYS requires an explicit human action/approval; AI never auto-sends. Vy (`gm`) is the single conversational interface; zero coworker chatbots or `"Hỏi <name>"` buttons. |
| **5. Proportionate security & AGPL** | Strict tenancy, RLS, untrusted HTML/MIME safety, `docker compose up` | Private-vs-shared mailbox `RESTRICTIVE` RLS, definer-only `CredentialBroker` vault, `apps/extract` MIME sandbox, `<iframe sandbox>` CSP blocking tracking pixels by default, DNS-pinned TLS IMAP/SMTP SSRF guard, and zero-DOS self-hostability. |

### 1.3 Explicit Non-Goals

- **Not bulk email marketing:** Campaigns, audience lists, consent ledgers, `[QC]` headers, and RFC 8058 unsubscribe remain strictly in `modules/email` ([email.md](email.md), [ADR-0034](../adr/0034-outbound-email.md)).
- **Not cold-outreach sequencing:** No automated drip blasts or bought-list senders.
- **Not an enterprise mail-server console:** No multi-forest Exchange federation, S/MIME enterprise PKI directory, or bespoke retention-rule scripting languages.
- **Not a separate AI chatbot:** No mail-specific coworker chat drawer; AI appears as calm inline summary, triage, and draft controls plus Vy (`gm`) workspace integration.

---

## 2. Module Boundary and Reuse Architecture

Per [ADR-0071](../adr/0071-ludy-mail-sync-and-hosted-mailbox-boundary.md), Ludy Mail lives in a dedicated switchable module `modules/mail` (`@ludy/mod-mail`, Postgres schema `ludy_mail`).

| Surface | Schema / Location | Responsibility | Solo Org Default |
| --- | --- | --- | --- |
| **Kernel Mail Pipeline** | `ludy_kernel.mail_*` (`apps/kernel/src/mail*.ts`) | System & transactional outbound delivery queue, suppression list, webhooks, VERP DSNs ([ADR-0034](../adr/0034-outbound-email.md)). | Always ON (`kernel`) |
| **Email Marketing (`email`)** | `ludy_email.*` (`modules/email`) | Marketing campaigns, audiences, consent ledger, signup forms, unsubscribe, transactional templates (`marketing` App). | OFF (`solo`), ON (`team`) |
| **CRM Rep Mailbox (`crm`)** | `ludy_crm.rep_mailbox_*` (`apps/kernel/src/rep-mailbox-*.ts`) | Deal-scoped 2-way sales rep logging (`#13111`). Shares extracted Gmail/Outlook OAuth & delta-sync primitives with `modules/mail`. | OFF (`solo`), ON (`team`) |
| **Ludy Mail (`mail`)** | `ludy_mail.*` (`modules/mail`) | Daily 3-pane AI business webmail: personal & shared mailboxes, Gmail/Outlook/IMAP-SMTP sync, safe HTML reader, composer, cross-app links, Phase 2 custom-domain mailboxes (`teamwork` App + 1-click `AppRail` pin). | **ON (`solo` and `team`)** |

### 2.1 Extracting Shared Sync Primitives from `#13111`

[`apps/kernel/src/rep-mailbox-adapters.ts`](../../apps/kernel/src/rep-mailbox-adapters.ts) already implements hardened, SSRF-locked Gmail (`GmailMailboxAdapter`) and Microsoft Graph (`OutlookMailboxAdapter`) OAuth 2.0 PKCE exchange, token refresh/revocation, incremental delta sync (`historyId` / `deltaLink`), and linear-time RFC 5322 header parsing (`extractBareEmail`, `extractEmailListWithTruncation`, `sanitizeHeaderValue`).

In Slice 1, extract these pure transport and RFC 5322 helpers into a shared internal adapter core (e.g., `apps/kernel/src/mailbox-provider-core.ts` or `@ludy/mail/sync`) reused by both CRM rep sync and Ludy Mail, adding:
- Full folder/label listing, flag/read-state mutation, attachment fetch, and MIME-safe reply/forward/compose for Gmail and Microsoft Graph (using Gmail `gmail.modify` + `gmail.send` and Graph `Mail.ReadWrite` + `Mail.Send` scopes).
- A hardened **IMAP / SMTP adapter** (`STARTTLS` 587, `IMAPS` 993, `SMTPS` 465) with DNS-pinned public-IP SSRF protection (`tenant_url` egress class).
- A zero-network **Sandbox / Mailpit adapter** for `docker compose up`, local development, and automated tests.

### 2.2 Cross-Module Isolation

`modules/mail` obeys `tools/test/module-schemas.test.ts` strictly: zero direct SQL references to `ludy_email.*`, `ludy_crm.*`, `ludy_finance.*`, `ludy_messenger.*`, or `ludy_projects.*`. Cross-app reads and handoffs go through `ctx.installed(...)`, `ctx.query(...)`, `ctx.command(...)`, and kernel outbox events so Ludy Mail continues working cleanly when any sibling module is switched off ([ADR-0031](../adr/0031-module-enablement.md), [ADR-0053](../adr/0053-per-org-app-enablement.md)).

---

## 3. Navigation, Shell v2, and 3-Pane Responsive UI

### 3.1 Shell v2 Placement (`#13295`)

- **Module catalog:** `MODULE_CATALOG.mail = { app: 'teamwork', switchable: true }` in [`packages/kernel-contract/src/apps.ts`](../../packages/kernel-contract/src/apps.ts).
- **Route:** `/$slug/mail` (with URL search params for active mailbox, folder, filter, and selected thread, e.g. `/$slug/mail?mailbox=<id>&folder=inbox&thread=<id>` so deep links, browser back/forward, and cross-app source links work cleanly).
- **1-click `AppRail` pin:** Registered in `MODULE_SCREENS.mail` so it is automatically included in `VALID_PINNABLE_NAV_PATHS` ([`apps/app/src/lib/app-rail-pins.ts`](../../apps/app/src/lib/app-rail-pins.ts)) and pinnable onto the left `AppRail` in 1 click (and discoverable inside the `Workplace` launcher under `Giao tiếp & Cộng tác`).
- **Full-bleed canvas:** Added to `full-bleed` in `resolveShellWidthMode` (`calc(100dvh - var(--shell-topbar-h))`, zero dead header) and auto-collapses the Teamwork subsidebar on desktop `xl+` (matching CRM Inbox `isSocialInboxPath`) so the 3 panes claim 100% of viewport width.

### 3.2 Desktop 3-Pane Layout (`1440px`, Light & Dark Mode)

```text
+--------------------+-------------------------+----------------------------------------------+
| Pane 1 (~220px)    | Pane 2 (320px-360px)    | Pane 3 (1fr)                                 |
| Mail Sidebar       | Thread List             | Reading & Inline Compose Pane                |
+--------------------+-------------------------+----------------------------------------------+
| [ + Soan thu ]     | [ Search mail...  / ]   | Subject + Labels                             |
| [Mailbox Switcher] | [All][Unread][Files]    | [Chat][Task][CRM][-> Finance]  [More]        |
|  - Personal        | [ ] Bulk actions bar    |----------------------------------------------|
|  - sales@ (shared) |-------------------------| [Vy Summary & Actions] (collapsible, metered)|
|  - ketoan@ (shared)| * Nguyen An (2)  10:15  |----------------------------------------------|
|--------------------|   Bao gia Q1 & HD XML   | Message 1 (collapsed)                        |
| Hop thu den   (12) |   [Invoice][CRM] [clip] | Message 2 (expanded):                        |
| Chua doc       (4) |-------------------------|   From / To / Cc / Date                      |
| Gan sao        (2) |   Tran Binh      09:40  |   [Remote images blocked -> Hien thi anh]    |
| Quan trong         |   Hop dong dich vu      |   +----------------------------------------+ |
|--------------------|   Toi gui lai ban...    |   | <iframe sandbox> (isolated origin)     | |
| Nhap           (1) |-------------------------|   +----------------------------------------+ |
| Da gui             |                         |   Attachments: [hd-001.xml -> Tai chinh]     |
| Luu tru            |                         |----------------------------------------------|
| Spam               |                         | Inline Reply / Reply All / Forward Composer  |
| Thung rac          |                         | [Vy: Goi y tra loi] [Attach] [Gui (R2)]      |
|--------------------|                         |                                              |
| Thu muc & Nhan     |                         |                                              |
| Tep dinh kem       |                         |                                              |
|--------------------|                         |                                              |
| [Cai dat Mail]     |                         |                                              |
+--------------------+-------------------------+----------------------------------------------+
```

### 3.3 Mobile Responsive Layout (`375px`) and Accessibility

- **Stacked drill-down on `< lg` / `375px`:**
  - View A: Thread List with top mailbox/folder selector button opening a Slide-over Folder Drawer (Pane 1) and primary Compose FAB/button.
  - View B: Selecting a thread transitions cleanly to the Thread Reader (Pane 3) with a Back button returning focus to the previously selected thread item.
  - View C: Compose / Reply opens a clean mobile sheet/editor with sticky top `Hủy` / `Gửi` controls.
- **Accessibility invariants (WCAG AA):**
  - Every interactive target on mobile (`375px`) meets `>= 44px x 44px` minimum tap size.
  - Full keyboard navigation on desktop: `j`/`k` (next/previous thread), `Enter` (open thread), `e` (archive), `s` (flag/star), `#` (trash), `r` (reply), `a` (reply all), `f` (forward), `c` (compose), `/` (focus search), `Escape` (close drawer/composer).
  - Proper landmarks (`<nav>`, `<main>`, `role="listbox"` / `role="option"` for thread list), visible focus rings, `aria-label` on all icon-only controls, and verified WCAG AA contrast in both Light and Dark themes.
  - Zero horizontal overflow at `1440px` and `375px`.

---

## 4. Data Model (`ludy_mail.*`), RBAC, RLS, and Performance

Every tenant table in `ludy_mail` follows `AGENTS.md` strictly: `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`, composite foreign keys `(org_id, ...)`, `ludy_kernel.apply_tenant_rls('ludy_mail', '<table>')`, and `ludy_kernel.agent_write_guard_install('ludy_mail', '<table>')`.

### 4.1 Core Tables

| Table | Visibility / RLS Class | Key Columns & Purpose |
| --- | --- | --- |
| `ludy_mail.mailbox_account` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `agent_read = false` | `provider` (`gmail`, `outlook`, `imap_smtp`, `hosted_jmap`, `sandbox`), `scope` (`private`, `shared`), `owner_user_id` (non-null for `private`), `email_address` (normalized lowercase), `display_name`, `signature_html_safe`, `status` (`active`, `paused`, `needs_reauth`, `disconnected`, `suspended`), `sync_cursor`, `last_synced_at`, `auto_ai_triage_enabled` (default `true`), `imap_host`, `imap_port`, `smtp_host`, `smtp_port`. |
| `ludy_mail.mailbox_member` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `agent_read = false` | `mailbox_id`, `user_id`, `role` (`manager`, `sender`, `viewer`), `added_by`, `created_at`. Unique `(org_id, mailbox_id, user_id)`. For `scope = 'private'`, a guard trigger ensures ONLY `owner_user_id` holds membership (`manager`) and refuses adding any second user. |
| `ludy_mail.mailbox_credential` | **MACHINERY** (definer-only, `REVOKE ALL`, RLS enabled, zero login grants) | `mailbox_id` (unique per org), `key_id text NOT NULL`, `envelope bytea NOT NULL` (sealed via `CredentialBroker` with AAD `(orgId, 'mail_' || provider, mailboxId)`), `token_expires_at`, `updated_at`. |
| `ludy_mail.folder` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `agent_read = false` | `mailbox_id`, `kind` (`inbox`, `sent`, `drafts`, `archive`, `spam`, `trash`, `custom`), `name`, `provider_folder_id`, `unread_count`, `sort_order`. |
| `ludy_mail.thread` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `agent_read = false` | `mailbox_id`, `provider_thread_id`, `subject`, `snippet`, `participants jsonb`, `last_message_at`, `message_count`, `unread_count`, `is_flagged`, `is_important`, `has_attachments`, `has_invoice_candidate`, `folder_ids uuid[]`, `labels text[]`, `ai_summary text`, `ai_action_items jsonb`, `ai_category text`, `ai_tainted boolean NOT NULL DEFAULT false`, `ai_updated_at`. |
| `ludy_mail.message` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `agent_read = false` | `mailbox_id`, `thread_id`, `folder_id`, `provider_message_id`, `rfc_message_id`, `in_reply_to`, `references_ids text[]`, `direction` (`inbound`, `outbound`), `status` (`received`, `draft`, `queued`, `sending`, `sent`, `ambiguous`, `failed`), `from_address`, `from_name`, `to_addresses jsonb`, `cc_addresses jsonb`, `bcc_addresses jsonb`, `subject`, `body_text`, `sanitized_html_key` (blob key under `mail/<org_id>/` or bounded text), `has_remote_images boolean NOT NULL DEFAULT false`, `sent_at`, `tainted boolean NOT NULL DEFAULT true`, `external_call_key`, `error_code`, `search_tsv tsvector`. |
| `ludy_mail.message_attachment` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `agent_read = false` | `mailbox_id`, `message_id`, `filename`, `content_type`, `size_bytes`, `sha256`, `storage_key` (`mail/<org_id>/<sha256>`), `is_inline`, `content_id`, `invoice_candidate boolean NOT NULL DEFAULT false`, `finance_file_id uuid`. |
| `ludy_mail.thread_link` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `agent_read = false` | `mailbox_id`, `thread_id`, `target_kind` (`messenger_message`, `task`, `crm_party`, `crm_deal`, `finance_document`), `target_id uuid NOT NULL`, `created_by uuid NOT NULL`, `created_at`. Unique `(org_id, thread_id, target_kind, target_id)`. |
| `ludy_mail.hosted_domain` *(Phase 2)* | Tenant RLS + `agent_read = false` | `domain` (normalized, global partial unique index on active/verified domains across orgs), `provisioning_provider` (`stalwart`, `external_imap`, `sandbox`), `status` (`pending`, `verified`, `failing`), `mx_verified`, `spf_verified`, `dkim_verified`, `dmarc_verified`, `dkim_selector`, `dkim_public_key`, `checked_at`, `verified_at`. |
| `ludy_mail.hosted_dkim_key` *(Phase 2)* | **MACHINERY** (definer-only, `REVOKE ALL`, RLS enabled, zero login grants) | `hosted_domain_id`, `selector`, `key_id text NOT NULL`, `envelope bytea NOT NULL` (2048-bit RSA private key sealed via `CredentialBroker`). |

### 4.2 Private-vs-Shared Isolation Rules

1. **Private mailbox (`scope = 'private'`):**
   - Created by any active member (`owner`, `admin`, `member`) connecting their own personal work email.
   - `mailbox_visibility` policy enforces `owner_user_id = ludy_kernel.ctx_user_id()`. Even an org `owner` or `admin` cannot query another member's private threads, messages, drafts, or attachments.
   - On `kernel.member.removed`, a keeping worker job immediately marks the former member's private mailboxes `disconnected`, halts sync, revokes OAuth tokens at the provider, and wipes `mailbox_credential`.
2. **Shared team mailbox (`scope = 'shared'`):**
   - Created and managed by org `owner` or `admin` (`mail.mailbox.connect_shared`, `mail.mailbox.member_set`, R2).
   - Access is granted explicitly via `ludy_mail.mailbox_member` (`manager`, `sender`, `viewer`).
   - Only members listed in `mailbox_member` see the shared mailbox in their switcher and can read its threads; `viewer` is refused by commands and triggers on draft/send/delete.

### 4.3 Query Performance and Transaction Hygiene

- **Pagination and indexes:**
  - Thread list queries use keyset pagination on `(org_id, mailbox_id, last_message_at DESC, id DESC)` with a hard cap (`limit <= 50`). Never load unbounded thread lists.
  - Full-text search uses a dedicated GIN index on `ludy_mail.message.search_tsv` (subject + sender + bounded body text) scoped by `(org_id, mailbox_id)`.
  - Idempotent sync uses a unique index on `(org_id, mailbox_id, provider_message_id)`.
- **Zero network or heavy blob I/O inside DB transactions:**
  - Commands (`Runtime.execute()`) validate inputs, enforce RBAC/RLS, write rows/outbox events, and commit immediately.
  - Provider HTTP/IMAP/SMTP network calls, `apps/extract` MIME parsing, and `packages/agent` AI calls happen exclusively inside worker jobs or bounded request handlers outside DB transactions.
  - Attachment downloads stream from `BlobStore` under `mail/<org_id>/` with SHA-256 verification and strict per-attachment (`<= 25 MiB`) and per-message (`<= 40 MiB`) caps.

---

## 5. Sync Engine, Outbound Send Pipeline, and Cross-App Superpowers

### 5.1 Phase 1 Sync Engine (`mail-sync` Worker Queue)

| Provider | Auth / Credentials | Incremental Sync Strategy | Egress Class (`QUEUE_EGRESS`) |
| --- | --- | --- | --- |
| **Gmail / Google Workspace** | OAuth 2.0 PKCE (`gmail.modify`, `gmail.send`, `openid`, `email`, `profile`), sealed in `mailbox_credential` | Initial 14-day bounded backfill (`messages.list`), then incremental `users.history.list` by `historyId` (auto-recovering on 404 expired history). Reuses hardened cursor logic from `rep-mailbox-adapters.ts`. | `provider:gmail` (`oauth2.googleapis.com`, `gmail.googleapis.com`) |
| **Outlook / Microsoft 365** | Microsoft Graph OAuth 2.0 PKCE (`offline_access`, `Mail.ReadWrite`, `Mail.Send`, `User.Read`), sealed in `mailbox_credential` | Microsoft Graph `/me/mailFolders/{id}/messages/delta` with stored `@odata.deltaLink` cursor and automatic token refresh. | `provider:outlook` (`login.microsoftonline.com`, `graph.microsoft.com`) |
| **Standard IMAP / SMTP** | Username + app password / credential sealed in `mailbox_credential`; tenant supplies `imap_host`, `imap_port`, `smtp_host`, `smtp_port` | Per-folder `UIDVALIDITY` + `UIDNEXT` (plus `CONDSTORE` `HIGHESTMODSEQ` when advertised), fetching raw RFC 5322 bytes bounded to `<= 40 MiB` and parsing exclusively in `apps/extract`. | `tenant_url` (DNS-pinned public-IP TLS guard, ports `{993, 465, 587}`, mandatory TLS/STARTTLS) |
| **Local Sandbox / Mailpit** | None (local dev only; disabled on public deployments) | Deterministic in-memory/Mailpit messages for `docker compose up` and Playwright/CI runs. | `none` |

### 5.2 Outbound Send Pipeline (`mail-send` Worker Queue)

1. User edits draft (`mail.draft.save`, R1, user actor with `manager` or `sender` role) and clicks **Gửi** (`mail.message.send`, R2, `sideEffect: 'external'`, user actor only).
2. `mail.message.send` validates recipients (linear-time RFC 5322 validator, max 100 total recipients, strips CR/LF header injection), checks attachment ownership/caps, locks the draft row, transitions `status` from `draft` -> `queued`, writes an `outbox_event` (`mail.message.send_queued`), and commits.
3. Worker consumes `mail-send`:
   - Opens sealed credentials via worker-only definer (checking `org_app_on(org_id, 'mail')` and active membership).
   - Writes `ludy_kernel.external_call` (`mail_send:<message_id>:<attempt>`, state `started`) and commits before contacting Gmail/Graph/SMTP.
   - Dispatches message with stable `Message-ID`, `In-Reply-To`, and `References` headers so remote threads stay grouped.
   - Records `sent` (with `provider_message_id`) or `failed` (permanent 4xx/5xx rejection) via `mail.message.record_send` (`runsWhenOff: true` so an in-flight call is never left unrecorded if Mail is toggled off mid-flight).
   - On network timeout or ambiguous transport drop, marks the message `ambiguous` and surfaces a clear Vietnamese status banner in Pane 3; never silently double-sends.

### 5.3 Cross-App Superpowers (Slice 4)

All four cross-app actions live in the Pane 3 toolbar (and attachment cards) and degrade cleanly when the target module is off:

1. **Forward to Chat (`mail.thread.forward_to_chat`):**
   - Lets the user pick a Ludy Messenger channel or DM they belong to and add an optional note.
   - Calls `messenger.message.send` via `ctx.command` (checking `ctx.installed('messenger')` and caller channel access) to post a structured email-context card (subject, sender, date, excerpt, deep link to `/$slug/mail?thread=<id>`) without leaking private mailbox contents to unauthorized readers unless explicitly forwarded by the mailbox owner.
   - Records a `ludy_mail.thread_link` (`target_kind = 'messenger_message'`).
2. **Create Teamwork Task (`mail.thread.create_task`):**
   - Pre-fills task title, description excerpt, assignee, and due date (optionally seeded from Vy's extracted action items when AI is on).
   - Calls kernel/project task creation through `ctx.command` with a canonical source link back to the thread, and records `thread_link` (`target_kind = 'task'`).
3. **Link to CRM Contact / Deal (`mail.thread.link_crm`):**
   - Deterministic email-address lookup via `ctx.query` against `crm` (when installed) surfaces matching Contact / Company / open Deals in Pane 3.
   - User confirms linking the thread to a Contact or Deal (recording `thread_link` `crm_party` / `crm_deal` and posting a reference activity without cross-module SQL).
4. **Send Invoice/Receipt Attachment to Finance (`mail.attachment.send_to_finance`):**
   - For `.xml` (Vietnamese e-invoice) and `.pdf` / image receipt attachments, Pane 3 renders a 1-click **"Đưa vào Tài chính"** button (when `finance` is effective for the org).
   - Re-ingests the verified blob through `kernel.file.ingest` (`source = 'mail_attachment'`, preserving `tainted = true`) so Finance's existing `apps/extract` + `InvoiceExtractor` + human approval queue pipeline processes it end-to-end without writing directly to `ludy_finance.*`.
   - Stamps `ludy_mail.message_attachment.finance_file_id` so the same invoice attachment is visibly marked "Đã gửi sang Tài chính" and not duplicated accidentally.

---

## 6. AI-First Capabilities and Budget Metering

All AI calls live exclusively inside `packages/agent`, execute inside `withAiScope` + `metered`, and register in `AI_FEATURES` ([`packages/agent/src/meter.ts`](../../packages/agent/src/meter.ts)):

| Feature Key | Budget Module | Trigger | Behavior & Hard Constraints |
| --- | --- | --- | --- |
| `mail.triage_and_extract` | `mail` | Automatic background job (`mail-ai-triage`) on newly synced non-spam inbound threads when `auto_ai_triage_enabled = true` and org AI is ON | Classifies into closed category enum (`customer`, `supplier`, `invoice`, `internal`, `newsletter`, `other`), priority (`high`, `normal`, `low`), extracts up to 5 action-item candidates, flags probable invoice attachments, and outputs strict Zod JSON (`tainted = true`). Zero DB writes outside system triage-store command; never sends mail or alters money. |
| `mail.thread_summary` | `mail` | Automatic for multi-message threads (>= 3 messages) or on-demand click in Pane 3 | Produces a concise 2-to-4 bullet Vietnamese/English summary plus open questions, grounded strictly on nonce-fenced thread text (capped chars, zero tools, `tainted = true`). |
| `mail.reply_draft` | `mail` | On-demand user click ("Vy gợi ý trả lời") in Pane 3 composer | Generates an editable Vietnamese/English reply draft grounded on the fenced thread and caller-visible metadata, saved only as a `draft` (`tainted = true`). The user reviews, edits, and explicitly clicks `Gửi` (R2). |

### 6.1 Security & AI-Off Guarantees

- **Prompt-injection defense ([ADR-0018](../adr/0018-untrusted-content.md)):** Every email subject, body, sender display name, and attachment filename is treated as hostile attacker data, fenced inside nonce delimiters, stripped of bidirectional/control characters, and passed to a tool-less `generateText` / structured-output call.
- **No auto-send, ever:** Neither `mail-ai-triage` nor Vy nor any MCP grant may invoke `mail.message.send`.
- **Deterministic AI-off fallback:** With AI switched off or budget at 100%, Ludy Mail displays zero error states; deterministic rules still detect `.xml` / invoice-named `.pdf` attachments, group threads, run full-text search, match exact CRM emails, and support all 4 cross-app actions.
- **Vy-only UI rule ([DESIGN.md](../../DESIGN.md) Section 1.1):** Zero coworker chatbots, zero `"Hỏi <name>"` triggers, zero separate AI chat drawers inside Mail.

---

## 7. Security, HTML Sanitization, and Privacy Controls

1. **HTML Preview Sandbox (`/api/mail/message-preview`):**
   - Extends the canonical v2 HMAC ticket architecture in [`apps/kernel/src/email-preview-ticket.ts`](../../apps/kernel/src/email-preview-ticket.ts) (`TTL <= 600s`, bound to `orgId`, `userId`, `sessionId`, `aal`, `mfaAt`, `messageId`, `allowRemoteImages`).
   - Served inside `<iframe sandbox>` with default CSP:
     `sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors <app-origin>`
   - Remote images and tracking pixels are blocked by default. Explicit per-message user opt-in relaxes `img-src` to `https: data:` only.
   - Pre-sanitization in `apps/extract` strips active content (`<script>`, `<iframe>`, `<object>`, `<embed>`, `<form>`, `<base>`, `<meta http-equiv>`, `on*`, `javascript:`/`vbscript:`/`data:text/html`) before storage.
2. **Zero parser packages in kernel/worker:** All MIME and HTML parsing stays in `apps/extract` (`postal-mime`, 40 MiB cap, 25 s timeout, 768 MB RSS cap, zero env secrets, internal-only network).
3. **DNS-pinned TLS IMAP/SMTP egress guard:** Refuses private/loopback/link-local/metadata/CGNAT/ULA/IPv4-mapped IPs, pins TCP connect to the validated IP with TLS SNI, restricts ports to `{993, 465, 587}`, requires TLS or mandatory `STARTTLS`, and verifies certificates.
4. **Personal data & erasure:** Logs never print email addresses, subjects, bodies, or credentials (codes and opaque IDs only). Subject erasure and org offboarding follow [ADR-0017](../adr/0017-crypto-shredding.md) and [org-offboarding.md](../runbooks/org-offboarding.md).

---

## 8. Phase 2: Provisioned Custom-Domain Business Mailboxes

Phase 2 delivers Lark/Google-Workspace-style company email (`user@example.com`, `sales@example.com`, `ketoan@example.com`) while strictly honoring `AGENTS.md` and [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md).

### 8.1 Open-Source AGPL Core (`DOS/Ludy`)

1. **Domain DNS Verification Wizard (`ludy_mail.hosted_domain`, `ludy_mail.hosted_dkim_key`):**
   - Extends [`modules/email/src/dkim.ts`](../../modules/email/src/dkim.ts) (2048-bit RSA DKIM generation, private key sealed in definer-only `hosted_dkim_key`) and [`packages/mail/src/dns.ts`](../../packages/mail/src/dns.ts) (adding `resolveMx` alongside `resolveTxt`).
   - Guides owners/admins step-by-step through publishing MX, SPF, DKIM, and DMARC records, verified by periodic `mail-domain-check` DNS lookups (zero HTTP requests).
   - Enforces global uniqueness of verified domains across orgs so one tenant cannot claim another tenant's domain.
2. **Pluggable `MailboxProvisioningAdapter` Port:**
   - Defines vendor-neutral lifecycle operations: `provisionDomain`, `createMailbox`, `addAlias`, `suspendMailbox`, `deleteMailbox`, and `transferMailbox`.
   - Ships three open-source adapters in `DOS/Ludy`:
     - **`stalwart`:** Self-hostable open-source JMAP (RFC 8620/8621) + Stalwart Admin API connector, usable via an optional `docker compose --profile mailserver` service or an existing Stalwart deployment (`MAIL_PROVISION_PROVIDER=stalwart`, `MAIL_PROVISION_ADMIN_URL`, sealed operator token).
     - **`external_imap`:** Connects domains managed on external self-hosted servers (Dovecot/Postfix, Mailcow).
     - **`sandbox`:** Local dev / Mailpit adapter (default in `docker compose up`, zero external dependencies).
3. **Mailbox Lifecycle & Resigned-Employee Offboarding Transfer:**
   - Org owners/admins create/suspend company mailboxes and manage aliases via R2 commands (`mail.hosted_mailbox.create`, `mail.hosted_mailbox.alias_set`, `mail.hosted_mailbox.suspend`).
   - **Offboarding mail transfer (`mail.hosted_mailbox.transfer`, R3 fresh MFA):** When an employee resigns, an owner/admin transfers ownership of the company-provisioned mailbox archive (`user@example.com`) to a designated manager or converts it to an archived shared mailbox, writing an immutable audit event and revoking the departing employee's credentials. (Applies strictly to company-provisioned hosted mailboxes, never to external personal private mailboxes.)

### 8.2 Private `Ludy Cloud` Layer (Never in `DOS/Ludy`)

- Multi-tenant mail cluster provisioning, managed outbound IP pools, IP warm-up, PTR/rDNS, Feedback Loop (FBL) monitoring, and per-tenant reputation isolation.
- Platform anti-abuse controls: new-org outbound velocity caps, spam/phishing detection, automated compromised-account circuit breakers, and operator kill switches.
- Automated DKIM rotation orchestration, MTA-STS / TLS-RPT infrastructure, deliverability analytics, and per-seat / per-GB storage quotas exposed to `DOS/Ludy` solely through the `Billing.entitlements` port.

---

## 9. Mandatory Step 0 Invariant Pre-Registration Checklist

Because CI's `Invariant suite (from base)` deletes the PR's copy of `test/invariant/` and runs the base branch's invariant suite against the PR's code ([AGENTS.md](../../AGENTS.md)), a **tests-only Step 0 PR MUST merge to `dev` before Slice 1's migration PR**:

1. **`apps/kernel/test/invariant/rls-matrix.db.test.ts`:**
   - Add `'ludy_mail.mailbox_credential'` to `MACHINERY` and `PENDING_TABLES` (and later `'ludy_mail.hosted_dkim_key'` before Phase 2 Slice 5).
   - Add `'ludy_mail.mailbox_account'`, `'ludy_mail.mailbox_member'`, `'ludy_mail.folder'`, `'ludy_mail.thread'`, `'ludy_mail.message'`, `'ludy_mail.message_attachment'`, and `'ludy_mail.thread_link'` to `PENDING_TABLES`, `AGENT_READ_POLICIES` (`() => 'false'`), restrictive policy assertions, and row factories.
2. **`apps/kernel/test/invariant/channel-credentials.db.test.ts`:**
   - Add `'ludy_mail.mailbox_credential.envelope'` to `SEALED_ALLOWANCES` with a bounded expiry date and Slice 1 issue reference (graduated into `SEALED_STORES` alongside a dedicated `mail-credentials.db.test.ts` invariant test when Slice 1 lands).
3. **`apps/kernel/test/invariant/route-coverage.test.ts` and `apps/kernel/test/invariant/app-gate-routes.test.ts`:**
   - Pre-classify `GET /api/mail/message-preview` (`app: 'mail'`, `gate: 'runtime'`, ticket minted behind `authenticate()` and GET re-checking session + caller visibility + `MODULE_OFF`) and any public OAuth callback route if unauthenticated edge handling is used (prefer authenticated SPA callback matching `/crm/mailbox/oauth/:provider/callback` where possible).
4. **`apps/kernel/test/invariant/job-egress.test.ts` and `apps/kernel/src/jobs-schema.ts`:**
   - Pre-declare `QUEUES.mailSync` (`['provider:gmail', 'provider:outlook', 'tenant_url']`), `QUEUES.mailSend` (`['provider:gmail', 'provider:outlook', 'tenant_url']`), and `QUEUES.mailAiTriage` (`['provider:ai']`) plus `DEPS_REACH` / `PENDING_DEPS` and `OTHER_SENDS` justifications (sync sweep cron tick justified by `mail.mailbox.connect` R2 external command).
5. **`apps/kernel/test/invariant/agents.db.test.ts`:**
   - Verify any worker/API `SECURITY DEFINER` helpers added for `ludy_mail.mailbox_credential` and `mail-sync` sweeps are registered in the definer allowlist, and confirm `agent_write_guard_install` coverage.
6. **`apps/kernel/test/org-purge.db.test.ts`, `apps/kernel/test/org-export-coverage.ts`, and `docs/runbooks/org-offboarding.md`:**
   - In Slice 1's migration, restate `ludy_kernel.org_purge` from the latest base migration to delete all `ludy_mail.*` rows and `mail/<org_id>/` attachment blobs.
   - Register every `ludy_mail.*` table in `org-export-coverage.ts` (`NOT_EXPORTED` for `mailbox_credential`, private mailbox contents, and sync cursors; exported for shared mailbox records and private counts) and document the deletion/export map in `docs/runbooks/org-offboarding.md`.
7. **Module, schema, and runtime registries (Slice 1):**
   - `packages/kernel-contract/src/apps.ts`: add `'mail'` to `MODULE_IDS`, `MODULE_CATALOG` (`{ app: 'teamwork', switchable: true }`), `SWITCHABLE_MODULE_IDS`; leave `'mail'` OUT of `ORG_KIND_APPS_OFF.solo` and `ORG_KIND_APPS_OFF.team`.
   - `tools/deploy/deploy.sh`: add `mail` to `AVAILABLE_MODULES`.
   - `tools/db-types.mjs`: add `'ludy_mail'` to `SCHEMAS` and regenerate `packages/db/src/generated/database.ts`.
   - `tools/test/module-schemas.test.ts`: register kernel mail-sync/preview adapter files in `KERNEL_MODULE_REFERENCES` (guarded by `runtime.installed('mail')`).
   - `apps/kernel/src/outbox-hold.ts` (`heldAppOf`) and `apps/kernel/src/stream.ts` (`HINT_APPS`): register `mail` event holding and stream hints (ADR-0053).

---

## 10. Concrete Delivery Roadmap (Vertical Slices)

Each slice is one issue and one PR targeting `dev`, built end-to-end with full tests and security review where protected paths change:

| Slice | Scope | Protected Paths | Depends On |
| --- | --- | --- | --- |
| **Phase 0 (#13368)** | `docs/plan/ludy-mail.md` and [ADR-0071](../adr/0071-ludy-mail-sync-and-hosted-mailbox-boundary.md) | No (dual-reviewed per D-041) | Epic `#13355` |
| **Step 0** | Tests-only invariant pre-registration PR (`rls-matrix`, `channel-credentials`, `app-gate-routes`, `job-egress` pending entries) | Yes (`test/invariant/`) | Phase 0 |
| **Slice 1** | `ludy_mail.*` migration + `org_purge` restatement + `modules/mail` scaffold + `MODULE_IDS` registration (`solo` ON default) + shared Gmail/Outlook OAuth extraction from `rep-mailbox-adapters.ts` + DNS-pinned TLS IMAP/SMTP connector + Sandbox/Mailpit connector + Connect/Disconnect/Shared-member RBAC commands + `mail-isolation.db.test.ts` & `mail-credentials.db.test.ts` | Yes (migrations, kernel adapters, `test/invariant/`) | Step 0 |
| **Slice 2** | `apps/extract` `mail_mime` HTML pre-sanitization & MIME parsing + `mail-sync` worker queue (Gmail History, Outlook Graph delta, IMAP UID/MODSEQ, Sandbox) + folder/thread/search APIs + R2 `mail.message.send` via `Runtime.execute()` + `external_call` + `mail-send` worker + `/api/mail/message-preview` sandboxed CSP ticket route + XSS/SSRF invariant tests | Yes (migrations, `apps/extract`, `http.ts`, `jobs-schema.ts`, `test/invariant/`) | Slice 1 |
| **Slice 3** | Full-bleed 3-pane Ludy Mail UI in `apps/app` (`/$slug/mail`), safe `<iframe sandbox>` HTML reader with remote-image opt-in banner, rich inline composer & signatures, attachment finder, keyboard navigation, 1-click `AppRail` pin, responsive `1440px` + `375px` Light/Dark mode, 100% AI-off functional, Playwright E2E | No (UI + routes) | Slice 2 |
| **Slice 4** | AI-first capabilities (`AI_FEATURES`: `mail.triage_and_extract`, `mail.thread_summary`, `mail.reply_draft`, `mail-ai-triage` queue, ADR-0018 fencing & prompt-injection tests) + 1-click cross-app superpowers (`Forward to Chat`, `Create Teamwork Task`, `Link CRM Contact/Deal`, `Send Invoice Attachment to Finance`) | Partly (`jobs-schema.ts`, `packages/agent`) | Slice 3 |
| **Slice 5 (Phase 2)** | Step 0b for `hosted_domain` / `hosted_dkim_key`, then DNS verification wizard (MX/SPF/DKIM/DMARC extending `dkim.ts` & `dns.ts`), `MailboxProvisioningAdapter` port + open-source `stalwart` JMAP/Admin & `sandbox` adapters, mailbox lifecycle (create, alias, suspend, R3 fresh-MFA offboarding mail transfer) | Yes (migrations, `test/invariant/`) | Slice 3 (can overlap Slice 4) |

---

## 11. Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| **XSS or tracking-pixel leak via hostile email HTML** | Dual defense: deterministic HTML pre-sanitization in `apps/extract` + isolated `<iframe sandbox>` on `/api/mail/message-preview` with `default-src 'none'`, `form-action 'none'`, and `img-src data:` by default. |
| **SSRF via tenant-supplied IMAP/SMTP hostnames** | Mandatory DNS-pinned public-IP TLS guard (`BLOCKED_V4`/`BLOCKED_V6`), restricted ports `{993, 465, 587}`, mandatory TLS/STARTTLS, and `job-egress.test.ts` static reachability enforcement. |
| **Private mailbox leakage to org admins or cross-org** | `RESTRICTIVE mailbox_visibility` RLS policy (`owner_user_id = ctx_user_id()` for `private`), `agent_read = false`, definer-only `mailbox_credential`, and exclusion of private contents from org exports. |
| **Prompt injection causing unauthorized outbound email** | Nonce-fenced untrusted inputs, tool-less AI calls, `tainted = true` drafts, and hard command/DB refusal preventing agent/MCP/worker actors from running `mail.message.send`. |
| **Duplicate emails after provider or SMTP timeout** | `ludy_kernel.external_call` (`mail_send:<message_id>:<attempt>`) records `ambiguous` on unknown outcome; never silently retries ambiguous sends. |
| **Accidental DOS coupling in Phase 2 hosted mailboxes** | Strict `MailboxProvisioningAdapter` boundary with open-source `stalwart` and `sandbox` adapters in `DOS/Ludy`; managed IP pools, anti-abuse, and billing stay strictly in `ludy-cloud`. |
| **Migration or invariant drift during concurrent work** | Dedicated Step 0 tests-only PR before Slice 1; rebase and `pnpm migration:rebase` right before merge. |
