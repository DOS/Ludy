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
| **3. AI part named** | Explicit AI coworker behavior per screen, metered, AI-off safe | Safe internal AI (`mail.triage_and_extract`, `mail.thread_summary`, `mail.reply_draft`) runs automatically through `packages/agent` AI budget metering: thread summaries, action-item extraction, smart categorization, invoice-attachment detection, CRM matching, and tainted author-private reply drafts. 100% functional with AI off. |
| **4. Human approval** | Person approves money, messages, and external side effects | Outbound sending (`mail.message.send`, R2 `external`) ALWAYS requires an explicit human action/approval bound to the exact draft version/hash; AI never auto-sends. Vy (`gm`) is the single conversational interface; zero coworker chatbots or `"Hỏi <name>"` buttons. |
| **5. Proportionate security & AGPL** | Strict tenancy, RLS, untrusted HTML/MIME safety, `docker compose up` | Private-vs-shared mailbox `RESTRICTIVE` RLS, definer-only `CredentialBroker` vault (split sync vs revoke definers), `apps/extract` MIME/HTML sandbox, `<iframe sandbox>` CSP blocking tracking pixels by default, DNS-pinned TLS IMAP/SMTP SSRF guard in `packages/kernel-runtime/src/egress.ts`, and zero-DOS self-hostability. |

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
| **CRM Rep Mailbox (`crm`)** | `ludy_crm.rep_mailbox_*` (`apps/kernel/src/rep-mailbox-*.ts`) | Deal-scoped 2-way sales rep logging (`#13111`). Shares extracted Gmail/Outlook OAuth & transport primitives with `modules/mail`. | OFF (`solo`), ON (`team`) |
| **Ludy Mail (`mail`)** | `ludy_mail.*` (`modules/mail`) | Daily 3-pane AI business webmail: personal & shared mailboxes, Gmail/Outlook/IMAP-SMTP sync, safe HTML reader, composer, cross-app links, Phase 2 custom-domain mailboxes (`teamwork` App + 1-click `AppRail` pin). | **ON (`solo` and `team`)** |

### 2.1 Extracting Shared Sync Primitives from `#13111`

[`apps/kernel/src/rep-mailbox-adapters.ts`](../../apps/kernel/src/rep-mailbox-adapters.ts) already implements hardened, SSRF-locked Gmail (`GmailMailboxAdapter`) and Microsoft Graph (`OutlookMailboxAdapter`) OAuth 2.0 PKCE exchange, token refresh/revocation, incremental delta sync (`historyId` / `deltaLink`), and linear-time RFC 5322 header parsing (`extractBareEmail`, `extractEmailListWithTruncation`, `sanitizeHeaderValue`).

In Slice 1, extract these pure transport and RFC 5322 helpers into a shared adapter subpath in `@ludy/mail` (wired into `apps/kernel` workers via `WorkerDeps` + `DEPS_REACH` so `job-egress.test.ts` stays green) reused by both CRM rep sync and Ludy Mail, adding:
- Full webmail Gmail history sync (`historyTypes=messageAdded,messageDeleted,labelAdded,labelRemoved`, mapping `DRAFT`, `SPAM`, `TRASH`, and custom labels, with full resync fallback on 404 expired `historyId`, distinct from CRM rep sync's `messageAdded`-only filter), plus Microsoft Graph folder/label listing, flag/read-state mutation, attachment fetch, and MIME-safe reply/forward/compose (`gmail.modify` + `gmail.send` and Graph `Mail.ReadWrite` + `Mail.Send`).
- A hardened **IMAP / SMTP adapter** (`STARTTLS` 587, `IMAPS` 993, `SMTPS` 465) calling `guardedTlsConnect` from [`packages/kernel-runtime/src/egress.ts`](../../packages/kernel-runtime/src/egress.ts) (zero raw `node:net`/`node:tls`/`node:dns` imports in `apps/kernel/src/`).
- A zero-network **Sandbox / Mailpit adapter** for `docker compose up`, local development, and automated tests.

### 2.2 Cross-Module Isolation

`modules/mail` obeys `tools/test/module-schemas.test.ts` strictly: zero direct SQL references to `ludy_email.*`, `ludy_crm.*`, `ludy_finance.*`, `ludy_messenger.*`, or `ludy_projects.*`. Cross-app reads and handoffs go exclusively through `ctx.installed(...)`, `ctx.appEnabled(...)`, `ctx.query(...)`, `ctx.run(...)`, and kernel outbox events so Ludy Mail continues working cleanly when any sibling module is switched off ([ADR-0031](../adr/0031-module-enablement.md), [ADR-0053](../adr/0053-per-org-app-enablement.md)).

---

## 3. Navigation, Shell v2, and 3-Pane Responsive UI

### 3.1 Shell v2 Placement (`#13295`)

- **Module catalog:** `MODULE_CATALOG.mail = { app: 'teamwork', switchable: true }` in [`packages/kernel-contract/src/apps.ts`](../../packages/kernel-contract/src/apps.ts), ordered in `ITEM_ORDER.teamwork` (`apps/app/src/lib/apps.ts`).
- **Route:** `/$slug/mail` (with URL search params for active mailbox, folder, filter, and selected thread, e.g. `/$slug/mail?mailbox=<id>&folder=inbox&thread=<id>` so deep links, browser back/forward, and cross-app source links work cleanly). Authenticated OAuth callback uses an `outside` screen route (`/mail/oauth/$provider/callback` in `packages/kernel-contract/src/screens.ts`, mirroring CRM rep mailbox OAuth).
- **1-click `AppRail` pin:** Registered in `MODULE_SCREENS.mail` so it is automatically included in `VALID_PINNABLE_NAV_PATHS` ([`apps/app/src/lib/app-rail-pins.ts`](../../apps/app/src/lib/app-rail-pins.ts)) and pinnable onto the left `AppRail` in 1 click (and discoverable inside the `Workplace` launcher under `Giao tiếp & Cộng tác`).
- **Full-bleed canvas:** Added to `full-bleed` in `resolveShellWidthMode` / `isFullBleedWorkspacePath` (`apps/app/src/lib/project-nav-prefs.ts`: `calc(100dvh - var(--shell-topbar-h))`, zero dead header) and auto-collapses the Teamwork subsidebar on desktop `xl+` (matching CRM Inbox `isSocialInboxPath` in `apps/app/src/lib/sidebar-rail.ts`) so the 3 panes claim 100% of viewport width.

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
|--------------------|   Toi gui lai ban...    |   | <iframe sandbox="allow-popups ...">    | |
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
- **Recipient suggestions:** To, Cc and Bcc suggest members, CRM contacts that have an email, and recent senders, matching every typed word with or without accents. A CRM with more than one page (100) of such contacts is searched on the server as the person types (#14002).
- **Accessibility invariants (WCAG AA + WCAG 2.1 SC 2.1.4):**
  - Every interactive target on mobile (`375px`) meets `>= 44px x 44px` minimum tap size.
  - Desktop keyboard navigation (`j`/`k` next/previous thread, `Enter` open, `e` archive, `s` star, `#` trash, `r` reply, `a` reply all, `f` forward, `c` compose, `/` focus search, `Escape` close drawer/composer) MUST automatically suppress single-key shortcuts whenever focus is inside any `<input>`, `<textarea>`, `<select>`, or `contenteditable` composer, and expose a toggle + shortcut help sheet (`?`) to satisfy WCAG 2.1 SC 2.1.4.
  - Sync status, send progress, conflict (`409 DRAFT_CONFLICT`), and `ambiguous` send states announce via an `aria-live="polite"` status region.
  - Proper landmarks (`<nav>`, `<main>`, `role="listbox"` / `role="option"` for thread list), visible focus rings, `aria-label` on all icon-only controls, and verified WCAG AA contrast in both Light and Dark themes.
  - Zero horizontal overflow at `1440px` and `375px`.

---

## 4. Data Model (`ludy_mail.*`), RBAC, RLS, and Performance

Every tenant table in `ludy_mail` follows `AGENTS.md` strictly: `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`, composite foreign keys `(org_id, ...)`, and the 1-argument `ludy_kernel.apply_tenant_rls('ludy_mail.<table>'::regclass)` (which installs `agent_write_guard_install` internally and blocks org-wide `agent` contexts). `MACHINERY` tables (`mailbox_credential`, `hosted_dkim_key`) use `ENABLE ROW LEVEL SECURITY`, `REVOKE ALL`, and `ludy_kernel.agent_write_guard_install('ludy_mail.<table>'::regclass)` with zero permissive policies.

### 4.1 Core Tables

| Table | Visibility / RLS Class | Key Columns & Purpose |
| --- | --- | --- |
| `ludy_mail.mailbox_account` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `mcp_sealed_closed` | `provider` (`gmail`, `outlook`, `imap_smtp`, `hosted_jmap`, `sandbox`), `scope` (`private`, `shared`), `owner_user_id` (non-null for `private`), `email_address` (normalized lowercase), `display_name`, `signature_markdown` (plain text / bounded Markdown, rendered safely; zero raw HTML in kernel), `status` (`active`, `paused`, `needs_reauth`, `disconnected`, `suspended`), `sync_cursor`, `last_synced_at`, `auto_ai_triage_enabled` (default `true`), `imap_host`, `imap_port`, `smtp_host`, `smtp_port`. |
| `ludy_mail.mailbox_member` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `mcp_sealed_closed` | `mailbox_id`, `user_id`, `role` (`manager`, `sender`, `viewer`), `added_by`, `created_at`. Unique `(org_id, mailbox_id, user_id)`. For `scope = 'private'`, a guard trigger ensures ONLY `owner_user_id` holds membership (`manager`) and refuses adding any second user. |
| `ludy_mail.mailbox_credential` | **MACHINERY** (definer-only, `REVOKE ALL`, RLS enabled, zero login grants) | `mailbox_id` (unique per org), `key_id text NOT NULL`, `envelope bytea NOT NULL` (sealed via `CredentialBroker` with AAD `{ orgId, provider: 'mail_' || provider, externalAccountId: mailboxId }`), `token_expires_at`, `updated_at`. |
| `ludy_mail.folder` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `mcp_sealed_closed` | `mailbox_id`, `kind` (`inbox`, `sent`, `drafts`, `archive`, `spam`, `trash`, `custom`), `name`, `provider_folder_id`, `imap_uidvalidity bigint`, `imap_uidnext bigint`, `imap_highestmodseq bigint`, `unread_count`, `sort_order`. |
| `ludy_mail.thread` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `mcp_sealed_closed` | `mailbox_id`, `provider_thread_id`, `subject`, `snippet`, `participants jsonb`, `last_message_at`, `message_count`, `unread_count`, `is_flagged`, `is_important`, `has_attachments`, `has_invoice_candidate`, `labels text[]`, `ai_summary text`, `ai_action_items jsonb`, `ai_category text`, `ai_tainted boolean NOT NULL DEFAULT false`, `ai_updated_at`. |
| `ludy_mail.thread_folder` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `mcp_sealed_closed` | Join table `(org_id, mailbox_id, folder_id, thread_id, last_message_at)` with composite FKs to `folder(org_id, id)` and `thread(org_id, id)` (cascade on folder/thread delete) and B-tree index `(org_id, mailbox_id, folder_id, last_message_at DESC, thread_id DESC)` for fast per-folder keyset pagination. |
| `ludy_mail.message` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `mcp_sealed_closed` | `mailbox_id`, `thread_id`, `folder_id`, `provider_message_id`, `rfc_message_id`, `in_reply_to`, `references_ids text[]`, `direction` (`inbound`, `outbound`), `status` (`received`, `draft`, `queued`, `sending`, `sent`, `ambiguous`, `failed`), `draft_author_user_id uuid`, `draft_visibility text NOT NULL DEFAULT 'author_only'` (`author_only`, `shared`), `draft_version integer NOT NULL DEFAULT 1`, `draft_content_hash text`, `from_address`, `from_name`, `to_addresses jsonb`, `cc_addresses jsonb`, `bcc_addresses jsonb`, `reply_to_addresses jsonb`, `subject`, `body_text`, `sanitized_html_key` (`mail/<org_id>/<sha256>`), `has_remote_images boolean NOT NULL DEFAULT false`, `sent_at`, `tainted boolean NOT NULL DEFAULT true`, `external_call_key`, `error_code`, `search_tsv tsvector`. |
| `ludy_mail.message_attachment` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `mcp_sealed_closed` | `mailbox_id`, `message_id`, `filename`, `content_type`, `size_bytes`, `sha256`, `storage_key` (`mail/<org_id>/<sha256>`), `is_inline`, `content_id`, `invoice_candidate boolean NOT NULL DEFAULT false`, `finance_file_id uuid`. |
| `ludy_mail.thread_link` | Tenant RLS + `RESTRICTIVE mailbox_visibility` + `mcp_sealed_closed` | `mailbox_id`, `thread_id`, `target_kind` (`messenger_message`, `task`, `crm_party`, `crm_deal`, `finance_document`), `target_id uuid NOT NULL`, `created_by uuid NOT NULL`, `created_at`. Unique `(org_id, thread_id, target_kind, target_id)`. |
| `ludy_mail.hosted_domain` *(Phase 2)* | Tenant RLS + `mcp_sealed_closed` | `domain` (normalized, global partial unique index on active/verified domains across orgs), `provisioning_provider` (`stalwart`, `external_imap`, `sandbox`), `status` (`pending`, `verified`, `failing`), `mx_verified`, `spf_verified`, `dkim_verified`, `dmarc_verified`, `dkim_selector`, `dkim_public_key`, `checked_at`, `verified_at`. |
| `ludy_mail.hosted_dkim_key` *(Phase 2)* | **MACHINERY** (definer-only, `REVOKE ALL`, RLS enabled, zero login grants) | `hosted_domain_id`, `selector`, `key_id text NOT NULL`, `envelope bytea NOT NULL` (2048-bit RSA private key sealed via `CredentialBroker` with AAD `{ orgId, provider: 'mail_hosted_dkim', externalAccountId: hostedDomainId }`). |

### 4.2 Cycle-Free Private-vs-Shared Isolation Rules

1. **Breaking `mailbox_account` <-> `mailbox_member` RLS recursion (`42P17`):**
   - A `STABLE SECURITY DEFINER` boolean helper `ludy_mail.can_read_mailbox(p_org_id uuid, p_mailbox_id uuid)` (`search_path = pg_catalog, pg_temp`) evaluates mailbox visibility for the active user ID (`ctx_user_id()` in `user` context, `ctx_member_vy_user_id()` in `member_vy` context) without triggering reciprocal table RLS scans.
   - `mailbox_visibility` allows:
     - `user` context: `can_read_mailbox(org_id, mailbox_id)` (plus on `ludy_mail.message`: `status <> 'draft' OR draft_visibility = 'shared' OR draft_author_user_id = ctx_user_id()`).
     - `member_vy` context: `can_read_mailbox(org_id, mailbox_id)` (never another member's `author_only` drafts), registered in `MEMBER_VY_READS` in `rls-matrix.db.test.ts`.
     - `system` context (`ctx_user_id() IS NULL AND ctx_agent_id() IS NULL`): sync, send-record, and revocation workers only (never AI reads on private mail).
2. **Private mailbox (`scope = 'private'`):**
   - Created by any active member (`owner`, `admin`, `member`) via `mail.mailbox.connect` (R2 external).
   - `can_read_mailbox` enforces `owner_user_id = caller_user_id`. Even an org `owner` or `admin` cannot query another member's private threads, messages, drafts, or attachments.
   - On `kernel.member.removed`, a keeping worker job opens `ludy_mail.mailbox_credential_open_for_revoke` (which succeeds even after membership removal or `mail` toggle-off, authorized ONLY for revoke/wipe), revokes OAuth tokens at the provider (or wipes locally for Outlook Graph, which lacks per-app revocation), deletes `mailbox_credential`, and marks the mailbox `disconnected`.
3. **Shared team mailbox (`scope = 'shared'`):**
   - Created and managed by org `owner` or `admin` via `mail.mailbox.connect_shared` and `mail.mailbox.member_set` (R2).
   - `mail.mailbox.update` (R1) changes a connected mailbox's sender name, signature and automatic Vy triage: the owner of a private mailbox, or an org `owner` / `admin` or the mailbox's `manager` for a shared one (#13645).
   - Access is granted explicitly via `ludy_mail.mailbox_member` (`manager`, `sender`, `viewer`).
   - Only members listed in `mailbox_member` see the shared mailbox in their switcher and can read its threads; `viewer` is refused by commands and triggers on draft/send/delete, and unshared `author_only` drafts stay hidden from other shared-mailbox members until explicitly shared or sent. `Chia sẻ nháp` in the composer shares a draft; only its author can make it private again (#13987).

### 4.3 Query Performance, Blob Storage, and Transaction Hygiene

- **Pagination and indexes:**
  - Per-folder thread list queries use keyset pagination on `ludy_mail.thread_folder(org_id, mailbox_id, folder_id, last_message_at DESC, thread_id DESC)` with a hard cap (`limit <= 50`). Never load unbounded thread lists.
  - Full-text search uses a dedicated GIN index on `ludy_mail.message.search_tsv` (subject + sender + To/Cc recipients + bounded body text) scoped by `(org_id, mailbox_id)`. It holds the words as written and, through `ludy_kernel.search_vector`, without accents: a search ignores Vietnamese accents and matches the start of each word, so `bao gia`, `hop do` and `example.com` find `Báo giá`, `hợp đồng` and `an@example.com`. Bcc is not indexed (#13745).
  - A search covers every folder of the open mailbox but Spam and Trash, and each result shows its folders. One press, or choosing a folder, narrows it to that folder; in Spam and Trash it starts there. The results never open an email by themselves, because opening marks it read (#13965).
  - `Quan trọng` lists the conversations marked important: by a person (`mail.thread.set_important`, R1, same roles as the star), by Gmail for a new email, or by Vy's triage for an urgent one. The mark shows with AI off. Only a new email can set again a mark somebody took off, and it is not written back to the provider (#14024).
  - The attachment finder lists the files of a mailbox by the date of their email, newest first, 50 at a time with `Tải thêm tệp`. Files of an email or a whole conversation in Spam or Trash are left out, and come back when it is restored (#14012).
  - Idempotent sync uses a unique index on `(org_id, mailbox_id, provider_message_id)`.
- **BlobStore prefix registration (`packages/kernel-runtime/src/storage.ts`):**
  - Slice 1/2 registers `mail/<org_id>/<sha256>` in `KEY_PATTERN`, `isContentAddressedKey`, and `LISTED_KEY` (`'mail/'`) inside `packages/kernel-runtime/src/storage.ts` (protected path) along with storage unit tests and org-purge cleanup of BOTH `message_attachment.storage_key` and `message.sanitized_html_key`.
- **Zero network or heavy blob I/O inside DB transactions:**
  - Commands (`Runtime.execute()`) validate inputs, enforce RBAC/RLS, write rows/outbox events, and commit immediately.
  - Provider HTTP/IMAP/SMTP network calls, `apps/extract` MIME parsing, `BlobStore` transfers, and `packages/agent` AI calls happen exclusively inside worker jobs or bounded request handlers outside DB transactions.
  - Attachment downloads stream from `BlobStore` under `mail/<org_id>/<sha256>` with SHA-256 verification and strict per-attachment (`<= 25 MiB`) and per-message (`<= 40 MiB`) caps.

---

## 5. Sync Engine, Outbound Send Pipeline, and Cross-App Superpowers

### 5.1 Phase 1 Sync Engine (`mail-sync` Worker Queue)

| Provider | Auth / Credentials | Incremental Sync Strategy | Egress Class (`QUEUE_EGRESS`) |
| --- | --- | --- | --- |
| **Gmail / Google Workspace** | OAuth 2.0 PKCE (`gmail.modify`, `gmail.send`, `openid`, `email`, `profile`), sealed in `mailbox_credential` | Initial 14-day bounded backfill (`messages.list`), then incremental `users.history.list` with `historyTypes=messageAdded,messageDeleted,labelAdded,labelRemoved` (mapping `DRAFT`, `SPAM`, `TRASH`, and custom labels; auto-recovering via full resync on 404 expired `historyId`). A new email with Gmail's `IMPORTANT` label marks its conversation important (#14024). Each user label is a custom folder, and a conversation shows the names of its labels, never Gmail's ids (#13992). | `provider:gmail` (`oauth2.googleapis.com`, `gmail.googleapis.com`, injected via `WorkerDeps` / `DEPS_REACH`) |
| **Outlook / Microsoft 365** | Microsoft Graph OAuth 2.0 PKCE (`offline_access`, `Mail.ReadWrite`, `Mail.Send`, `User.Read`), sealed in `mailbox_credential` | Microsoft Graph `/me/mailFolders/{id}/messages/delta` with stored `@odata.deltaLink` cursor and automatic token refresh. System folders are read first on every pass; the user's own folders then take turns, at most 10 a pass and only as many as the 65,536 character cursor has room for (roughly 20 to 50, by link length). A message of such a folder that keeps failing is given up after 12 passes and never holds up the system folders. Drafts, the Outbox, Conversation History, Sync Issues and folders inside Drafts, Junk or Deleted Items are not read (#13844). | `provider:outlook` (`login.microsoftonline.com`, `graph.microsoft.com`, injected via `WorkerDeps` / `DEPS_REACH`) |
| **Standard IMAP / SMTP** | Username + app password / credential sealed in `mailbox_credential`; tenant supplies `imap_host`, `imap_port`, `smtp_host`, `smtp_port` | Per-folder `UIDVALIDITY` + `UIDNEXT` (plus `CONDSTORE` `HIGHESTMODSEQ` when advertised). For servers without `CONDSTORE`, run periodic folder UID-set + `FLAGS` reconciliation to catch read/flagged updates and expunged messages; on `UIDVALIDITY` change, re-index the folder cleanly. System folders (sent, drafts, archive, spam, trash) are recognised by their special-use flag, asked for when the server advertises it, else by common English and Vietnamese names at the top level or directly under `INBOX`, such as `INBOX.Sent` (#13790). Fetch raw RFC 5322 bytes (`<= 40 MiB`) and parse exclusively in `apps/extract`. | `tenant_url` (`guardedTlsConnect` in `packages/kernel-runtime/src/egress.ts`, ports `{993, 465, 587}`, mandatory TLS/STARTTLS) |
| **Local Sandbox / Mailpit** | None (local dev only; disabled on public deployments) | Deterministic in-memory/Mailpit messages for `docker compose up` and Playwright/CI runs. | `none` |

The password form has an email provider choice that fills in the servers and port of Gmail, Zoho, Yandex, Yahoo, iCloud and cPanel hosting (`mail.<domain>`). A well-known address chooses its provider; a company domain never does, because it does not tell where its email is. Every field stays editable. Microsoft accepts no password, so the form points to its sign-in button (#14009).

A refused password or an expired Google or Microsoft sign-in sets the mailbox to `needs_reauth`: it neither receives nor sends until someone signs in again. Mail then says so above the email list and offers `Kết nối lại` there and in Mail settings, to the owner of a private mailbox or an org `owner` / `admin` for a shared one (Gmail and Outlook: org `owner` / `admin` only). Reconnecting keeps the mailbox, its emails, members, sender name and signature (#13945).

### 5.2 Outbound Send Pipeline (`mail-send` Worker Queue)

1. User edits draft (`mail.draft.save`, R1, user actor with `manager` or `sender` role; increments `draft_version` and recomputes `draft_content_hash` over canonical `to`/`cc`/`bcc`, subject, body, and attachment IDs/SHA-256s; defaults `draft_visibility = 'author_only'` until explicitly shared) and clicks **Gửi** (`mail.message.send`, R2, `sideEffect: 'external'`, user actor only).
   - A reply quotes the email it answers below the signature: its date and sender, then its text after `> `, never Bcc. The composer shows it apart from the text box, with a switch to leave it out, and it joins the body only when the email is sent. A long original is cut with a note. The reader folds a quoted original that ends a plain-text email (#14065).
   - `Bỏ nháp` (`mail.draft.discard`, R1, same roles) deletes one saved draft after a confirmation, checked against `expectedDraftVersion`. The rest of the conversation stays, a conversation that held only that draft goes with it (in a shared mailbox the next sync removes it), and another member's private draft is never deleted (#13741).
   - An answer (`Trả lời`, `Trả lời tất cả` and the reply Vy drafts) goes to the email's `Reply-To` addresses when it has them (at most 20 are kept), else to the sender; an answer to an email this mailbox sent goes to the people it was sent to. Pane 3 shows the `Reply-To` when it differs from the sender (#13785).
2. `mail.message.send` validates `expectedDraftVersion` and `expectedContentHash` (rejecting concurrent shared-mailbox edits with `409 DRAFT_CONFLICT`), validates recipients (linear-time RFC 5322 validator, max 100 total recipients, strips CR/LF header injection), checks attachment ownership/caps, locks the draft row, freezes that exact revision, transitions `status` from `draft` -> `queued`, writes an `outbox_event` (`mail.message.send_queued`), and commits.
3. Worker consumes `mail-send`:
   - Opens sealed credentials via `ludy_mail.mailbox_credential_open_for_sync` (verifying active org, `org_app_on(org_id, 'mail')`, and active `owner_user_id` for private mailboxes).
   - **Crash-safe idempotency (ADR-0025):** Before dispatching, checks prior `ludy_kernel.external_call` rows for `message_id`. If a prior attempt is still `started` (worker crashed mid-call), reconciles by deterministic `Message-ID` only when the provider supports idempotent lookup (Gmail / Graph `internetMessageId`); otherwise transitions the message directly to `ambiguous` and NEVER auto-retries into a duplicate email. Only an explicit human "send again" (`R2`) command creates a new attempt.
   - Otherwise writes `ludy_kernel.external_call` (`mail_send:<message_id>:<attempt>`, state `started`) and commits before contacting Gmail/Graph/SMTP.
   - Dispatches message with stable `Message-ID`, `In-Reply-To`, and `References` headers so remote threads stay grouped.
   - Files are attached with `POST /api/mail/drafts/:messageId/attachments` (#14033), at most 25 MB and 20 files for one email. The draft and the room left are checked before the file is read. Over about 3 MB, Gmail gets the email through its upload address (35 MB).
   - Attachment names with accents go out as RFC 2231 `filename*`, plus RFC 2047 words in the `Content-Type` name for older mail apps, so the headers stay ASCII (#13793).
   - After recording a send over SMTP as `sent`, saves a read copy in the mailbox's own Sent folder over IMAP, unless the server already filed one (looked for by `Message-ID`, twice). A copy that fails is only logged; it never changes the outcome of the send. Gmail and Outlook file their own copy (#13942).
   - Microsoft Graph takes about 4 MB per request. An Outlook email over that goes as a draft without its files, then each file (in parts from 3 MB on, to `outlook.office.com` or `outlook.office365.com`, without the access token), then the draft is sent. A failure before that last step is `failed` and removes the draft; only the last step can end `ambiguous` (#13982).
   - Records `sent` (with `provider_message_id`) or `failed` (permanent 4xx/5xx rejection) via `mail.message.record_send` (`runsWhenOff: 'Records the outcome of an in-flight mail send started before Mail was toggled off'`, allowlisted in `app-gate-keeping.test.ts`).
   - A `failed` message is final. `Soạn lại` in Pane 3 opens a new draft with its recipients, text and files, in the same conversation; the person reviews it and presses `Gửi` as usual (#13690).
   - On network timeout or ambiguous transport drop, marks the message `ambiguous` and surfaces a clear Vietnamese status banner in Pane 3 (`aria-live="polite"`); never silently double-sends.

### 5.3 Cross-App Superpowers (Slice 4)

All four cross-app actions live in the Pane 3 toolbar (and attachment cards) and degrade cleanly when the target module is off:

1. **Forward to Chat (`mail.thread.forward_to_chat`):**
   - Lets the user pick a Ludy Messenger channel or DM they belong to and add an optional note.
   - Calls `messenger.message.send` via `ctx.run` (checking `ctx.installed('messenger') && ctx.appEnabled('messenger')` and caller channel access) to post a structured email-context card (subject, sender, date, excerpt, deep link to `/$slug/mail?thread=<id>`) without leaking private mailbox contents to unauthorized readers unless explicitly forwarded by the mailbox owner.
   - Records a `ludy_mail.thread_link` (`target_kind = 'messenger_message'`).
2. **Create Teamwork Task (`mail.thread.create_task`):**
   - Pre-fills the task title (from Vy's action item when one is used) and a description excerpt; the person chooses the assignee and the due date.
   - The assignee starts as the company owner, as in the Tasks screen, and the due date starts empty. The action and the task's chip work with the Projects app off; the project and priority fields then stay hidden (#13952).
   - Invokes `kernel.task.create` (always available) or a `projects` task command (when a project is selected and `ctx.installed('projects') && ctx.appEnabled('projects')`) via `ctx.run` with a canonical source link back to the thread, and records `thread_link` (`target_kind = 'task'`).
3. **Link to CRM Contact / Deal (`mail.thread.link_crm`):**
   - Deterministic email-address lookup via `ctx.query` against `crm` (when `ctx.installed('crm') && ctx.appEnabled('crm')`) surfaces matching Contact / Company / open Deals in Pane 3.
   - The lookup reads From, `Reply-To`, To and Cc. After the matching people it lists the companies they work at, each with its open deals, because a deal usually belongs to the company while a person writes the email. A merged duplicate stands for the record that was kept, and its open deals are listed there (#13958).
   - User confirms linking the thread to a Contact or Deal (recording `thread_link` `crm_party` / `crm_deal` and posting a reference activity via an explicit CRM command through `ctx.run`, with zero cross-module SQL).
   - A chat message, task description or CRM activity that carries the email's address shows `Mở email`, which opens it in Mail; new cross-app references save org-slug-independent `/mail?mailbox=<id>&thread=<id>` so they survive organisation renames (#14031), and existing `/<currentSlug>/mail?...` addresses of the current organisation continue to be linked (#14028). Other organisations' slugs and external URLs are never linked.
4. **Send Invoice/Receipt Attachment to Finance (`mail.attachment.send_to_finance`):**
   - For `.xml` (Vietnamese e-invoice) and `.pdf` / image receipt attachments, Pane 3 renders a 1-click **"Đưa vào Tài chính"** button (when `finance` is effective for the org).
   - Outside the DB transaction, the handler reads and SHA-256-verifies the attachment bytes from `mail/<org_id>/<sha256>` and writes a create-only content-addressed copy at `fileKey(orgId, sha256)` (`org/<org_id>/<sha256>`, per [ADR-0013](../adr/0013-evidence-storage-and-integrity.md)).
   - Inside `Runtime.execute()`, invokes `kernel.file.ingest` via `ctx.run` using `source = 'email'` (or registers `'mail_attachment'` in BOTH `zIngestFile.source` and `isDocumentSource` in [`packages/kernel/src/files.ts`](../../packages/kernel/src/files.ts) in Slice 4), preserving `createdBy = ctx.actor.userId` (four-eyes authorship) and `tainted = true` so Finance's existing `apps/extract` + `InvoiceExtractor` + human approval queue pipeline processes it end-to-end without writing directly to `ludy_finance.*`.
   - Stamps `ludy_mail.message_attachment.finance_file_id` so the same invoice attachment is visibly marked "Đã gửi sang Tài chính" and not duplicated accidentally.

---

## 6. AI-First Capabilities and Budget Metering

All AI calls live exclusively inside `packages/agent`, execute inside `withAiScope` + `metered`, and register in `AI_FEATURES` ([`packages/agent/src/meter.ts`](../../packages/agent/src/meter.ts)):

| Feature Key | Budget Module | Trigger & Context | Behavior & Hard Constraints |
| --- | --- | --- | --- |
| `mail.triage_and_extract` | `mail` | Automatic background job (`mail-ai-triage`) on newly synced non-spam inbound threads when `auto_ai_triage_enabled = true` and org AI is ON. Private mailboxes run strictly in **`member_vy` context** ([ADR-0049](../adr/0049-member-scoped-vy.md), checking `vy.use`, opt-in, and kill switches), never `system` context. | Classifies into closed category enum (`customer`, `supplier`, `invoice`, `internal`, `newsletter`, `other`), priority (`high`, `normal`, `low`), extracts up to 5 action-item candidates, flags probable invoice attachments, and outputs strict Zod JSON (`tainted = true`). Never sends mail or alters money. |
| `mail.thread_summary` | `mail` | Automatic for multi-message threads (>= 3 messages, `member_vy` context for private mail) or on-demand click in Pane 3 (`user` context) | Produces a concise 2-to-4 bullet Vietnamese/English summary plus open questions, grounded strictly on nonce-fenced thread text (capped chars, zero tools, `tainted = true`). |
| `mail.reply_draft` | `mail` | On-demand user click ("Vy gợi ý trả lời") in Pane 3 composer (`user` context) | Generates an editable Vietnamese/English reply draft saved strictly as a `draft` with `tainted = true` and `draft_visibility = 'author_only'` (`draft_author_user_id = ctx_user_id()`). Shared-visible drafts restrict grounding strictly to thread contents visible to all members of that shared mailbox. The user reviews, edits, and explicitly clicks `Gửi` (R2). |

### 6.1 Security & AI-Off Guarantees

- **Prompt-injection defense ([ADR-0018](../adr/0018-untrusted-content.md)):** Every email subject, body, sender display name, and attachment filename is treated as hostile attacker data, fenced inside nonce delimiters, stripped of bidirectional/control characters, and passed to a tool-less `generateText` / structured-output call.
- **No auto-send, ever:** Neither `mail-ai-triage` nor Vy nor any MCP grant may invoke `mail.message.send`.
- **Deterministic AI-off fallback:** With AI switched off or budget at 100%, Ludy Mail displays zero error states; deterministic rules still detect `.xml` / invoice-named `.pdf` attachments, group threads, run full-text search, match exact CRM emails, and support all 4 cross-app actions.
- **Vy-only UI rule ([DESIGN.md](../../DESIGN.md) Section 1.1):** Zero coworker chatbots, zero `"Hỏi <name>"` triggers, zero separate AI chat drawers inside Mail.

---

## 7. Security, HTML Sanitization, and Privacy Controls

1. **HTML Preview Sandbox (`/api/mail/message-preview`):**
   - Extends the canonical v2 HMAC ticket architecture in [`apps/kernel/src/email-preview-ticket.ts`](../../apps/kernel/src/email-preview-ticket.ts) (`TTL <= 600s`, bound to `orgId`, `userId`, `sessionId`, `aal`, `mfaAt`, `messageId`, `allowRemoteImages`).
   - Served inside `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` with default CSP:
     `sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors <app-origin>`
   - Remote images and tracking pixels are blocked by default; explicit per-message user opt-in relaxes `img-src` to `https: data:` only.
   - Pictures the email embeds by Content-ID (`cid:`) are served inside the preview as `data:` URIs (#13671): PNG, JPEG, GIF and WebP only (by declared type and by the first bytes), from that message's own attachments, each hash checked, at most 5 MiB per picture and 12 MiB per preview counting repeats. A part is `is_inline` only when the email shows it this way; every other part, a PDF sent with `Content-Disposition: inline` included, is listed as a file.
   - Pre-sanitization in `apps/extract` (adding a vetted deterministic allowlist HTML sanitizer package strictly inside `apps/extract/package.json` in Slice 2) strips active content (`<script>`, `<iframe>`, `<object>`, `<embed>`, `<form>`, `<base>`, `<meta http-equiv>`, `on*`, `javascript:`/`vbscript:`/`data:text/html`) and enforces `target="_blank" rel="noopener noreferrer"` on allowlisted `https:`/`http:`/`mailto:` links before storage.
2. **Zero parser packages in kernel/worker:** All MIME and HTML parsing stays in `apps/extract` (`postal-mime` + allowlist HTML sanitizer, 40 MiB cap, 25 s timeout, 768 MB RSS cap, zero env secrets, internal-only network). Mailbox signatures use `signature_markdown` rendered safely without introducing HTML parsing into kernel/modules.
3. **DNS-pinned TLS IMAP/SMTP egress guard (`packages/kernel-runtime/src/egress.ts`):** `guardedTlsConnect` refuses private/loopback/link-local/metadata/CGNAT/ULA/IPv4-mapped IPs, pins TCP connect to the validated IP with TLS SNI, restricts ports to `{993, 465, 587}`, requires TLS or mandatory `STARTTLS`, verifies certificates, and registers in `GUARDS` in `job-egress.ts` so `apps/kernel/src/` never imports `node:net`, `node:tls`, or `node:dns`.
4. **Personal data & erasure:** Logs never print email addresses, subjects, bodies, or credentials (codes and opaque IDs only). SSE stream hints scope private mailbox events via `@<owner_user_id>` (`RECIPIENT_HINT_TYPES`) and filter shared mailbox events by `mailbox_member` membership. Subject erasure and org offboarding follow [ADR-0017](../adr/0017-crypto-shredding.md) and [org-offboarding.md](../runbooks/org-offboarding.md).

---

## 8. Phase 2: Provisioned Custom-Domain Business Mailboxes

Phase 2 delivers Lark/Google-Workspace-style company email (`user@example.com`, `sales@example.com`, `ketoan@example.com`) while strictly honoring `AGENTS.md` and [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md).

### 8.1 Open-Source AGPL Core (`DOS/Ludy`)

1. **Domain DNS Verification Wizard (`ludy_mail.hosted_domain`, `ludy_mail.hosted_dkim_key`):**
   - Extends [`modules/email/src/dkim.ts`](../../modules/email/src/dkim.ts) (2048-bit RSA DKIM generation, private key sealed in definer-only `hosted_dkim_key` with AAD `{ orgId, provider: 'mail_hosted_dkim', externalAccountId: hostedDomainId }`) and [`packages/mail/src/dns.ts`](../../packages/mail/src/dns.ts) (adding `resolveMx` alongside `resolveTxt`).
   - Guides owners/admins step-by-step through publishing MX, SPF, DKIM, and DMARC records, verified by periodic `QUEUES.mailDomainCheck` (`['provider:mail']` via `mail.dns`, matching `QUEUES.emailDomainCheck`) DNS lookups (zero HTTP requests).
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
   - Add `'ludy_mail.mailbox_credential'` to `MACHINERY` and `PENDING_TABLES` (and `'ludy_mail.hosted_dkim_key'` in Step 0b before Phase 2 Slice 5).
   - Add `'ludy_mail.mailbox_account'`, `'ludy_mail.mailbox_member'`, `'ludy_mail.folder'`, `'ludy_mail.thread'`, `'ludy_mail.thread_folder'`, `'ludy_mail.message'`, `'ludy_mail.message_attachment'`, and `'ludy_mail.thread_link'` to `PENDING_TABLES`, `MEMBER_VY_READS` (scoping member-Vy reads to `ctx_member_vy_user_id()`'s own/shared mailboxes only), restrictive policy assertions (`mailbox_visibility`, `mcp_sealed_closed`), and row factories.
2. **`apps/kernel/test/invariant/channel-credentials.db.test.ts`:**
   - Add `'ludy_mail.mailbox_credential.envelope'` to `SEALED_ALLOWANCES` with a bounded expiry date and Slice 1 issue reference (graduated into `SEALED_STORES` alongside dedicated `mail-credentials.db.test.ts` and `supabase/tests/database/_conformance.test.sql` definer grant/signature assertions when Slice 1 lands).
3. **`apps/kernel/test/invariant/route-coverage.test.ts` and `apps/kernel/test/invariant/app-gate-routes.test.ts`:**
   - In Step 0, pre-register `GET /api/mail/message-preview` in `route-coverage.test.ts` `PENDING` and in `app-gate-routes.test.ts` with `gate: 'pending'` (as enforced by `app-gate-routes.test.ts:325-326`), then promote both to `PUBLIC` + `gate: 'runtime'` (`app: 'mail'`) in Slice 2 when mounted. Prefer authenticated SPA OAuth callback (`/mail/oauth/$provider/callback`) over an unauthenticated edge callback.
4. **`apps/kernel/test/invariant/app-gate-keeping.test.ts`:**
   - Pre-allowlist every `runsWhenOff` keeping command/query (`mail.message.record_send`, member-removal/disconnect credential revocation keeping commands), each carrying a non-empty descriptive reason string (`>= 10` chars, per `checkAppFlags` in `packages/kernel-runtime/src/runtime.ts`).
5. **`apps/kernel/test/invariant/job-egress.ts`, `job-egress.test.ts`, and `apps/kernel/src/jobs-schema.ts`:**
   - Register `guardedTlsConnect` in `GUARDS` (`job-egress.ts`), and pre-declare `QUEUES.mailSync` (`['provider:gmail', 'provider:outlook', 'tenant_url']`), `QUEUES.mailSend` (`['provider:gmail', 'provider:outlook', 'tenant_url']`), and `QUEUES.mailAiTriage` (`['provider:ai']`) plus `PENDING_DEPS` / `DEPS_REACH` (for `@ludy/mail` adapters injected via `WorkerDeps`) and `OTHER_SENDS` justifications (`mail-sync` sweep cron tick justified by `mail.mailbox.connect` / `mail.mailbox.connect_shared` R2 external commands). In Step 0b (Phase 2), also pre-declare `QUEUES.mailDomainCheck` (`['provider:mail']` via `mail.dns`).
6. **`apps/kernel/test/invariant/agents.db.test.ts`:**
   - Confirm `ludy_mail.*` tables are covered by `agent_write_guard` (zero `AGENT_WRITE_EXEMPT` entries; any narrow worker triage updates run through `system`/`member_vy` command paths, never unrestricted agent writes).
7. **`apps/kernel/test/org-purge.db.test.ts`, `apps/kernel/test/org-export-coverage.ts`, and `docs/runbooks/org-offboarding.md`:**
   - Add `'ludy_mail'` to `COVERED_SCHEMAS` in `apps/kernel/test/org-export-coverage.ts`. Register `ludy_mail.mailbox_credential`, `ludy_mail.hosted_dkim_key`, and mixed private/shared tables in `NOT_EXPORTED` (with shared-only rows exported via filtered definer `ludy_kernel.mail_shared_export_rows()`, plus a private-mailbox count definer, mirroring `ludy_meetings.meeting`).
   - In Slice 1's migration, restate `ludy_kernel.org_purge` from the latest base migration to delete all `ludy_mail.*` rows and return BOTH `message_attachment.storage_key` AND `message.sanitized_html_key` in `blob_keys`, and document the deletion/export map in `docs/runbooks/org-offboarding.md`.
8. **Module, schema, storage, and runtime registries (Slice 1 / Slice 2):**
   - `packages/kernel-contract/src/apps.ts`: add `'mail'` to `MODULE_IDS`, `MODULE_CATALOG` (`{ app: 'teamwork', switchable: true }`), `SWITCHABLE_MODULE_IDS`; leave `'mail'` OUT of `ORG_KIND_APPS_OFF.solo` and `ORG_KIND_APPS_OFF.team`.
   - `packages/kernel-contract/src/screens.ts`, `apps/app/src/lib/apps.ts` (`ITEM_ORDER.teamwork`), `apps/app/src/lib/project-nav-prefs.ts` (`resolveShellWidthMode` / `isFullBleedWorkspacePath`), `apps/app/src/lib/sidebar-rail.ts`: register `/$slug/mail` and `/mail/oauth/$provider/callback`.
   - `packages/kernel-runtime/src/storage.ts`: register `mail/<org_id>/<sha256>` in `KEY_PATTERN`, `isContentAddressedKey`, and `LISTED_KEY` (`'mail/'`).
   - `apps/kernel/src/kernel.ts` (`moduleDefinitions`), `apps/kernel/test/invariant/fixtures/manifests.ts`, `packages/db/src/schema.ts`, `tools/db-types.mjs` (`SCHEMAS`), `tools/deploy/deploy.sh` (`AVAILABLE_MODULES`), `tools/test/module-schemas.test.ts` (`KERNEL_MODULE_REFERENCES`), `apps/kernel/src/outbox-hold.ts` (`heldAppOf`), and `apps/kernel/src/stream.ts` (`HINT_APPS`, `RECIPIENT_HINT_TYPES`, mailbox-member scoped shared hints).

---

## 10. Concrete Delivery Roadmap (Vertical Slices)

Each slice is one issue and one PR targeting `dev`, built end-to-end with full tests and security review where protected paths change:

| Slice | Scope | Protected Paths | Depends On |
| --- | --- | --- | --- |
| **Phase 0 (#13368)** | `docs/plan/ludy-mail.md` and [ADR-0071](../adr/0071-ludy-mail-sync-and-hosted-mailbox-boundary.md) | No (dual-reviewed per D-041) | Epic `#13355` |
| **Step 0** | Tests-only invariant pre-registration PR (`rls-matrix`, `channel-credentials`, `route-coverage` `PENDING` + `app-gate-routes` `gate: 'pending'`, `app-gate-keeping`, `job-egress` `GUARDS`/`PENDING_DEPS`, `org-export-coverage` `COVERED_SCHEMAS`) | Yes (`test/invariant/`) | Phase 0 |
| **Slice 1** | `ludy_mail.*` migration (with cycle-free `can_read_mailbox`, split sync/revoke definers, `thread_folder` join table, `org_purge` restatement returning attachment + `sanitized_html_key` `blob_keys`) + `storage.ts` `mail/` prefix + `modules/mail` scaffold + `MODULE_IDS` (`solo` ON default) + `@ludy/mail` shared Gmail/Outlook OAuth extraction + `guardedTlsConnect` in `egress.ts` + IMAP/SMTP & Sandbox connectors + Connect/Disconnect/Shared-member RBAC commands + `mail-isolation.db.test.ts` & `mail-credentials.db.test.ts` | Yes (migrations, `egress.ts`, `storage.ts`, kernel adapters, `test/invariant/`) | Step 0 |
| **Slice 2** | `apps/extract` `mail_mime` MIME parsing + allowlist HTML pre-sanitization (`target="_blank" rel="noopener noreferrer"`, active content stripped) + `mail-sync` worker queue (Gmail full history + labels/deletions, Outlook Graph delta, IMAP `CONDSTORE` + non-`CONDSTORE` UID/FLAGS reconciliation + `UIDVALIDITY` reset, Sandbox) + folder/thread/search APIs + R2 `mail.message.send` (`expectedDraftVersion`/`expectedContentHash` `409 DRAFT_CONFLICT`, `external_call` crash reconciliation) + `mail-send` worker + `/api/mail/message-preview` promoted to `PUBLIC` + `gate: 'runtime'` + XSS/SSRF invariant tests | Yes (migrations, `apps/extract`, `http.ts`, `jobs-schema.ts`, `test/invariant/`) | Slice 1 |
| **Slice 3** | Full-bleed 3-pane Ludy Mail UI in `apps/app` (`/$slug/mail`), safe `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` HTML reader with remote-image opt-in banner, rich inline composer & Markdown signatures, attachment finder, WCAG-compliant keyboard navigation + `aria-live` announcements, 1-click `AppRail` pin, responsive `1440px` + `375px` Light/Dark mode, 100% AI-off functional, Playwright E2E | No (UI + routes) | Slice 2 |
| **Slice 4** | AI-first capabilities (`AI_FEATURES`: `mail.triage_and_extract`, `mail.thread_summary`, `mail.reply_draft`, `mail-ai-triage` queue in `member_vy` context for private mail, `author_only` draft privacy, ADR-0018 fencing & prompt-injection tests) + 1-click cross-app superpowers (`Forward to Chat`, `Create Teamwork Task`, `Link CRM Contact/Deal`, `Send Invoice Attachment to Finance` copying to `fileKey(orgId, sha256)` outside tx + `kernel.file.ingest`) | Partly (`jobs-schema.ts`, `packages/agent`, `packages/kernel/src/files.ts`) | Slice 3 |
| **Slice 5 (Phase 2)** | Step 0b for `hosted_domain` / `hosted_dkim_key` / `QUEUES.mailDomainCheck`, then DNS verification wizard (MX/SPF/DKIM/DMARC extending `dkim.ts` & `dns.ts`), `MailboxProvisioningAdapter` port + open-source `stalwart` JMAP/Admin & `sandbox` adapters, mailbox lifecycle (create, alias, suspend, R3 fresh-MFA `mail.hosted_mailbox.transfer`) | Yes (migrations, `test/invariant/`) | Slice 3 (can overlap Slice 4) |

---

## 11. Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| **XSS or tracking-pixel leak via hostile email HTML** | Dual defense: deterministic allowlist HTML pre-sanitization in `apps/extract` + isolated `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` on `/api/mail/message-preview` with `default-src 'none'`, `form-action 'none'`, and `img-src data:` by default. |
| **SSRF via tenant-supplied IMAP/SMTP hostnames** | Mandatory `guardedTlsConnect` DNS-pinned public-IP TLS guard in `packages/kernel-runtime/src/egress.ts`, restricted ports `{993, 465, 587}`, mandatory TLS/STARTTLS, and `job-egress.test.ts` static reachability enforcement with zero raw network imports in `apps/kernel/src/`. |
| **Private mailbox or unshared draft leakage** | Cycle-free `can_read_mailbox` `RESTRICTIVE` RLS (`owner_user_id = ctx_user_id()` for `private`, `draft_visibility = 'author_only'` for unshared drafts), `mcp_sealed_closed`, `member_vy` scoping for private AI triage, split sync/revoke definer vault, SSE recipient/member hint scoping, and filtered shared-only org export. |
| **Prompt injection or concurrent edit causing unauthorized outbound email** | Nonce-fenced untrusted inputs, tool-less AI calls, `tainted = true` `author_only` drafts, hard command/DB refusal preventing agent/MCP/worker actors from running `mail.message.send`, and `expectedDraftVersion`/`expectedContentHash` `409 DRAFT_CONFLICT` guard. |
| **Duplicate emails after worker crash or provider/SMTP timeout** | `ludy_kernel.external_call` checks prior `started` attempts before sending: reconciles by `Message-ID` only when provider lookup is idempotent, otherwise transitions directly to `ambiguous` and never silently retries. |
| **Accidental DOS coupling in Phase 2 hosted mailboxes** | Strict `MailboxProvisioningAdapter` boundary with open-source `stalwart` and `sandbox` adapters in `DOS/Ludy`; managed IP pools, anti-abuse, and billing stay strictly in `ludy-cloud`. |
| **Migration or invariant drift during concurrent work** | Dedicated Step 0 tests-only PR before Slice 1; rebase and `pnpm migration:rebase` right before merge. |
