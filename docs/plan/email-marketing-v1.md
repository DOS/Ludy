# Email Marketing V1 (Marketing App / Uy): Design Specification

> **Status: Accepted** (owner JOY locked in decisions `D-1` to `D-4` on 2026-12-14). Date: 2026-12-14. Issue: [#8779](https://github.com/DOS/Ludy/issues/8779). Line: `line:platform`, `priority:P1`.
>
> Builds on [email.md](email.md), [ADR-0034](../adr/0034-outbound-email.md) (outbound email kernel pipeline and Email module), [ADR-0018](../adr/0018-untrusted-content.md) (untrusted content), [ADR-0031](../adr/0031-module-enablement.md) (module enablement), [ADR-0053](../adr/0053-per-org-app-enablement.md) (per-org app enablement), [DESIGN.md](../../DESIGN.md) (Section 1.1: Ludy Engage, Marketing group, coworker Uy), and [scope.md](../product/scope.md) (OPC/SME AI-first gate). Vietnamese owner summary: [email-marketing-v1.vi.md](email-marketing-v1.vi.md).

---

## 1. Goal, OPC/SME Fit, and V1 Non-Goals

### 1.1 Product goal

One-person companies (OPCs) and small and medium businesses (SMEs) in Vietnam send recurring customer emails at least monthly: seasonal promotions, new product announcements, customer care updates, and newsletter digests. Today they either export CSVs into external tools (Mailchimp, Brevo) that drift out of sync with CRM contacts, or send risky bulk BCC blasts from Gmail that hit spam folders and violate anti-spam rules.

**Email Marketing V1** delivers the smallest useful, legally compliant email campaign workflow directly inside **Ludy Engage -> Marketing** (powered by module `email` and operational AI coworker **Uy**), built on Ludy's existing kernel outbound mail pipeline (`ADR-0034`):

1. **Live CRM audiences and segments:** Pull recipients live from CRM `party` records (`ludy_crm` / `ludy_kernel.party` + `contact_point`) filtered by tags, pipeline stages, or static lists, automatically narrowed to contacts with a valid email address, active opt-in consent for the campaign's topic, and no org-level suppression.
2. **Clean Markdown / block campaign composer + Vietnamese SME templates:** Author campaigns in a distraction-free Markdown and typed block editor (heading, body, button, image, divider, fixed legal footer) with ready-to-use Vietnamese SME starter templates (new offer, holiday greeting, product update, reactivation). Rendered server-side to responsive HTML + plain text, with preview strictly inside a sandboxed iframe.
3. **Mandatory 1-click Unsubscribe & org-scoped suppression:** Every marketing email includes RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post` headers and bilingual (Vietnamese + English) footer links (`/-/u/<token>`). Hard bounces, spam complaints, and unsubscribes are enforced automatically in `ludy_kernel.mail_suppression` before any provider call.
4. **Authenticated domain sending via reputable ESP:** Marketing campaigns send only from an org-verified domain (SPF, DKIM, DMARC checked via DNS) routed through a reputable transactional/bulk HTTP provider (**Amazon SES**, **Resend**, or **Postmark** via `@ludy/mail`). Raw self-hosted SMTP is never permitted for production marketing sends; local `docker compose` delivers to Mailpit for zero-setup development.
5. **Mandatory human approval gate, daily caps & core metrics:** Every bulk campaign requires explicit human R2 `approval` of its current revision before scheduling or sending (consistent with money and external messages), guarded by per-org daily send caps, per-recipient 24h rate limits, 7-day bounce/complaint auto-pause, and clear delivery/open/click reporting.

### 1.2 OPC/SME scope gate ([scope.md](../product/scope.md))

| Gate | Requirement | How Email Marketing V1 passes |
| --- | --- | --- |
| **1. Fit** | Serves a task an OPC or SME does at least monthly | Sending newsletters, customer announcements, and seasonal promotions to existing CRM customers is a core monthly SME workflow in Vietnam. |
| **2. Smallest useful slice** | One person can use it with defaults and no complex setup | Zero external CSV syncing: pick a CRM tag/stage segment, start from a Vietnamese SME template, send a test email to yourself, approve, and send. Defaults cover `[QC]` subject prefix, bilingual unsubscribe footer, daily warm-up cap, and suppression guards. |
| **3. AI part named** | Named coworker action per screen, metered via `AI_FEATURES`, 100% AI-off parity | Coworker **Uy** (`marketing`, per [DESIGN.md](../../DESIGN.md) Section 1.1) drafts subject lines and Vietnamese copy, suggests CRM tag segments, and summarizes post-send metrics. Every call runs through `metered(...)` under `withAiScope`. With AI off or budget exhausted, the full composer, CRM segments, approvals, sending, and metrics work 100%. |
| **4. Human approval** | Person approves external messages and AI output | AI output is tainted (`ADR-0018`) and lands only as a draft. Zero auto-send or auto-schedule. A human must explicitly approve the campaign revision (`R2`) before bulk dispatch. |
| **5. Proportionate security & compliance** | Tenancy, RLS, Decree 91/2020/ND-CP, PDPL 91/2025/QH15 | Strict `org_id` isolation, `PRIMARY KEY (org_id, id)`, `apply_tenant_rls`, HMAC-hashed suppression surviving PDPL erasure, verified SPF/DKIM/DMARC, RFC 8058 1-click unsubscribe, and 7-day spam/bounce circuit breaker. |

### 1.3 Explicit V1 non-goals (Icebox / later)

To keep V1 lean, reliable, and usable by a solo founder or small SME team, the following are explicitly out of scope for V1 and stay in the Icebox:

- **Complex drag-and-drop visual workflow builders** (node-graph canvas editors).
- **Multi-branch enterprise drip trees** (multi-step conditional if/else behavioral automation sequences).
- **Dedicated IP pools** and custom IP warm-up orchestration (shared reputable ESP pools handle V1 SME volume).
- **Multi-entity agency sending consoles** or white-label client sub-accounts.
- **Cold outreach / scraped or purchased email lists** (strictly forbidden; opt-in consent is required).
- **Raw custom HTML / JavaScript blocks** in the composer (typed Markdown/block JSON prevents broken layouts and XSS).

---

## 2. User Flow & Functional Design (Smallest V1 Slice)

### 2.1 Audience lists & live CRM `party` segments

- **Single source of truth:** Recipients come directly from CRM `party` records (`ludy_kernel.party` / `ludy_crm`) linked to normalized email `contact_point` rows. No duplicate contact database to maintain.
- **Two audience kinds (`ludy_email.audience`):**
  - **Dynamic segment:** Saved filter over CRM attributes (tags, customer/lead stage, source, created date) evaluated live when previewing and snapshotted at approval/send time.
  - **Static list:** Manually curated group of `party` contacts (or CSV import with a declared consent basis).
- **Consent & suppression narrowing at snapshot time:** When a campaign is previewed or queued, the kernel automatically intersects the audience with:
  1. Valid normalized email address.
  2. Active opt-in subscription (`ludy_email.subscription.status = 'subscribed'`) backed by an append-only `ludy_email.consent_event` (basis, source, timestamp).
  3. Not suppressed in `ludy_kernel.mail_suppression` for `(org_id, to_hash, scope IN ('all', 'marketing'))`.
  4. Below the per-recipient 24h cap (at most 3 marketing emails per address in 24 hours).
- The UI shows a clear breakdown before approval: `Total matching CRM contacts`, `Eligible (opted-in)`, `Excluded (no consent / unsubscribed / suppressed)`.

### 2.2 Clean Markdown / block composer & Vietnamese SME templates

- **Editor:** A clean, structured composer supporting Markdown text sections alongside typed blocks (`heading`, `markdown_text`, `button`, `image`, `divider`, `footer`). No raw HTML input in V1.
- **Built-in Vietnamese SME starter templates (localized `vi` and `en`):**
  1. *Khuyến mãi / Ưu đãi tháng* (Monthly promotion / seasonal offer)
  2. *Ra mắt sản phẩm / dịch vụ mới* (New product or service announcement)
  3. *Bản tin khách hàng* (Monthly customer newsletter)
  4. *Chăm sóc & nhắc lịch khách hàng cũ* (Customer care / re-engagement)
- **Merge fields & safe rendering:** Safe escaped placeholders (`{{party.name}}`, `{{org.name}}`) with fallback text. Unknown merge fields fail lint before approval. Server-side rendering outputs table-safe inline-CSS HTML plus a clean plain-text part.
- **Sandboxed preview & test send:** HTML preview renders exclusively inside a sandboxed iframe (`no allow-scripts`, `no allow-same-origin`). Members can send a test email to their own verified workspace email before requesting approval.
- **Vietnam Decree 91/2020/ND-CP compliance:** Promotional campaigns default to prepending `[QC]` to the subject line (per-org setting defaulting ON, toggleable for non-promotional newsletters), and every email carries a fixed legal footer with the org's name, business address, reason for receiving, and bilingual unsubscribe link.

### 2.3 Mandatory 1-click Unsubscribe & org-scoped suppression

- **RFC 8058 1-click unsubscribe:** Every marketing message includes `List-Unsubscribe: <https://.../u/<token>>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, plus visible Vietnamese and English footer links.
- **Public endpoint (`/-/u/<token>`):** Uses a signed, org-scoped token (no login required, uniform response on invalid/tampered tokens, valid for 12 months across key rotations). A `POST` unsubscribes immediately without requiring confirmation clicks.
- **Org-scoped suppression (`ludy_kernel.mail_suppression`):**
  - **Hard bounce:** Suppresses `scope = 'all'` (both transactional and marketing) for that org.
  - **Spam complaint:** Suppresses `scope = 'marketing'`; cannot be lifted manually by staff (only a fresh double opt-in from the recipient lifts it).
  - **Unsubscribe:** Updates `ludy_email.subscription` (topic-level) or inserts `scope = 'marketing'` (unsubscribe all).
  - **PDPL erasure safety:** Keyed by HMAC-SHA256 `to_hash` of the normalized email address, so erasing a contact's PII never accidentally re-enables emailing a bounced or unsubscribed address.

### 2.4 Domain authentication & ESP routing

- **Reputable ESP only for production marketing (`D-1`):** Production bulk sends route through `@ludy/mail`'s pluggable HTTP provider interface, with **Amazon SES** as the default provider for Ludy Cloud V1 (lowest unit cost at scale), while keeping clean pluggable adapter support for **Resend** and **Postmark** (selected via `MAIL_PROVIDER` / `MAIL_MARKETING_*` deployment config so marketing reputation stays isolated from transactional mail). Raw self-hosted SMTP is rejected for production marketing campaigns (allowed only for local `docker compose` Mailpit testing).
- **Domain verification (`ludy_email.sender_domain`):**
  - Orgs add their sending domain (for example `mail.acme.vn`) and receive exact DNS records to publish: **SPF**, **DKIM**, and **DMARC**.
  - A background DNS check verifies records on setup and re-checks daily. If SPF/DKIM/DMARC alignment fails, marketing sends from that domain pause automatically with an owner alert.
  - One org per verified domain per deployment (prevents cross-tenant domain spoofing).

### 2.5 Mandatory human approval gate, caps & metrics

- **Campaign state machine:** `draft` -> `in_review` -> `approved` -> `scheduled` -> `sending` -> `sent` (with `paused` and `cancelled` exits).
- **Mandatory R2 human approval:**
  - Editing subject, body, sender, or audience increments `revision` and invalidates any prior approval.
  - Only a human org member (`owner` or `admin`; never an AI agent or MCP tool) can approve the exact `revision` before `email.campaign.schedule` is allowed.
  - Optional four-eyes guard (default threshold `> 500` recipients when the org has 2+ owners/admins; single owner approves cleanly for solo OPCs).
- **Configurable org send quotas & 7-day health guard (`D-3`):**
  - Because pricing and commercial plans are not finalized yet, daily and monthly send quotas are **configurable via org quota / Ludy Cloud plan entitlement** and are **never hardcoded to a specific commercial tier** in the AGPL open-source repository.
  - Open-source Ludy ships a safe anti-abuse default (`500` marketing emails/day warm-up, scaling to `2,000`/day after clean 7-day bounce/complaint history, overridable via deployment config or Cloud entitlement).
  - Dispatch runs through the dedicated `kernel-mail-bulk` queue with `ludy_kernel.external_call` idempotency (`mail:<message>:<attempt>`); ambiguous provider timeouts are never blindly retried for marketing.
  - **Auto-pause guard:** If rolling 7-day complaint rate exceeds `0.3%` or hard bounce rate exceeds `5%`, marketing sends pause automatically and alert the owner (R2 resume required after review).
- **Post-send metrics (`D-2`):** Per-campaign counts and rates for **Sent**, **Delivered**, **Bounced** (hard/soft), **Complaints**, **Unsubscribed**, **Clicks** (opt-in link tracking), and **Opens** (opt-in per org, **OFF by default** per `ADR-0034`; orgs that enable it see an Apple Mail Privacy Protection accuracy note).

---

## 3. AI Coworker Role: Uy (`marketing`)

Per [DESIGN.md](../../DESIGN.md) Section 1.1, **Uy** is Ludy Engage's operational Marketing coworker (never called an "assistant" and never given a separate chat drawer; **Vy** remains the single conversational Q&A and task-dispatch interface across Ludy). Inside the Marketing email screens, Uy provides three bounded, high-value capabilities:

1. **Drafting subject lines & Vietnamese SME campaign copy (`email.uy.draft_campaign`):** Given a short goal, offer, or product note from the user, Uy proposes 3 subject-line variants (respecting `[QC]` rules) and a structured Markdown/block draft tailored to Vietnamese SME tone.
2. **Suggesting audience segments from CRM tags & stages (`email.uy.suggest_segment`):** Uy inspects the org's existing CRM tags and pipeline stages (read-only) and proposes a structured `EmailSegmentFilter` with an estimated opted-in recipient count and plain-language rationale.
3. **Summarizing post-send campaign performance (`email.uy.summarize_metrics`):** After a campaign completes, Uy reads only the aggregated campaign metrics (delivered, bounce, complaint, unsubscribe, clicks/opens) and writes a short Vietnamese plain-language takeaway (what worked, deliverability warnings, next suggested tweak).

### Guardrails & AI-off parity

- **Budget metering:** Every Uy model call runs through `metered(...)` under `withAiScope` with a registered key in `AI_FEATURES` (`'email'`).
- **Tainted output (`ADR-0018`):** All Uy outputs are marked AI-drafted, run through content/injection lints, and land strictly in `draft` state. Uy can **never** call `email.campaign.approve`, `email.campaign.schedule`, or trigger any send.
- **100% AI-off parity:** When AI is disabled for the org or the monthly AI budget is spent, every V1 workflow (CRM segments, templates, Markdown composer, test send, R2 approval, throttled sending, unsubscribe/suppression, and metrics dashboard) continues to work 100% without degradation.

---

## 4. Tenancy, Security & Data-Model Sketch

### 4.1 Tenancy & write-path invariants

- **One write path:** All mutations execute through `Runtime.execute()` (`packages/kernel-runtime`). Command handlers perform zero network I/O; ESP calls happen only in background worker jobs (`kernel-mail-bulk`).
- **Row-Level Security & schema rules:** Every tenant table in `ludy_kernel` and `ludy_email` carries:
  - `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE`
  - `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`
  - `PRIMARY KEY (org_id, id)`
  - Composite foreign keys led by `org_id` with supporting btree indexes
  - RLS applied via `ludy_kernel.apply_tenant_rls(...)`
  - `SECURITY DEFINER` helpers (for public `/-/u/<token>` and provider webhooks) strictly set `search_path = pg_catalog, pg_temp` and resolve `org_id` solely from stored rows, never from untrusted request payloads.

### 4.2 Data-model sketch

V1 builds directly on the kernel outbound pipeline (`ADR-0034`) and `ludy_email` module schema, avoiding duplicate tables:

| Schema & Table | Primary Key | Role in V1 |
| --- | --- | --- |
| `ludy_kernel.party` & `contact_point` | `(org_id, id)` | Live CRM contact records and normalized email addresses (`pii`). |
| `ludy_kernel.mail_message` | `(org_id, id)` | One row per recipient send (`stream = 'marketing'`, `to_hash`, `status`, `provider_message_id`, `external_call` idempotency). |
| `ludy_kernel.mail_suppression` | `(org_id, id)` | Org-scoped suppression (`to_hash`, `scope`, `reason`); never deleted, survives PDPL contact erasure. |
| `ludy_kernel.mail_event` | `(org_id, id)` | Append-only provider webhook events (`delivered`, `bounce_hard`, `bounce_soft`, `complaint`, `unsubscribe`, `click`, optional `open`), deduplicated by `(provider, provider_event_id)`. |
| `ludy_email.sender_domain` | `(org_id, id)` | Verified org domain (`domain`, `status`, SPF/DKIM/DMARC DNS records, `verified_at`, `checked_at`). |
| `ludy_email.topic` | `(org_id, id)` | Subscription topics (default org topic `"Bản tin & Ưu đãi"` auto-created so solo users need zero setup). |
| `ludy_email.subscription` & `consent_event` | `(org_id, id)` | Per-contact opt-in status (`subscribed` / `unsubscribed`) and append-only consent audit log (basis, source, timestamp). |
| `ludy_email.audience` | `(org_id, id)` | Dynamic CRM `party` tag/stage segments (`filter` JSON) and static lists. |
| `ludy_email.template` & `template_version` | `(org_id, id)` | Vietnamese SME starter templates and org-saved Markdown/block templates. |
| `ludy_email.campaign` | `(org_id, id)` | Campaign metadata: `name`, `topic_id`, `audience_id`, `locale`, `from_local_part`, `reply_to`, `subject`, `preheader`, `blocks`, `revision`, `content_hash`, `status`, `ai_drafted`, `scheduled_at`, `started_at`, `sent_at`, `paused_at`, `pause_reason`, `cancelled_at`, `recipient_snapshot_done`, `total_recipients`, `queued_count`, `skipped_count`. |
| `ludy_email.campaign_approval` | `(org_id, id)` | Append-only human R2 review decisions (`campaign_id`, `revision`, `content_hash`, `decision`, `decided_by`, `reason`, `snapshot`). |
| `ludy_email.campaign_recipient` | `(org_id, id)` | Frozen eligible recipient snapshot at schedule time linking `(campaign_id, party_id, mail_message_id, status, skip_reason)`. |
| `ludy_email.marketing_setting` | `(org_id, id)` (`UNIQUE (org_id)`) | Per-org defaults & quota overrides: `qc_label_enabled` (default `true`), `warmup_daily_cap` & `max_daily_cap` (overridable via org quota / Cloud entitlement; AGPL safe anti-abuse defaults), `click_tracking_enabled` (default `false`), `four_eyes_above` (default `500`), `four_eyes_enabled` (default `true`), `guard_pause_reason`; planned V1 additions per `D-2`/`D-3`: `open_tracking_enabled` (default `false`, opt-in with Apple MPP note) and nullable `monthly_send_cap` (entitlement-driven). |

---

## 5. Owner Decisions Recorded (`D-1` to `D-4`, 2026-12-14)

Owner JOY reviewed and locked in `D-1` to `D-4` on 2026-12-14:

| # | Decision | Accepted Choice (Owner JOY, 2026-12-14) | Key Implementation Requirement |
| --- | --- | --- | --- |
| **D-1** | **Default ESP for Ludy Cloud V1** | **Amazon SES** as the default provider for Ludy Cloud V1 (lowest unit cost at scale) | Keep the clean pluggable `@ludy/mail` provider interface for **Resend** and **Postmark**; local `docker compose` uses Mailpit; raw self-hosted SMTP remains blocked for production marketing. |
| **D-2** | **Open-rate tracking policy in V1** | **Opt-in per org, OFF by default** (`ADR-0034` alignment) | Always track delivery, bounce, complaint, unsubscribe, and opt-in clicks; when an org turns open tracking on, display an Apple Mail Privacy Protection accuracy note. |
| **D-3** | **Send quotas & human approval gate** | **Configurable org quota / Ludy Cloud entitlement** (no hardcoded commercial tiers in AGPL repo) + **mandatory R2 human approval on every bulk campaign** | Ship safe anti-abuse AGPL defaults (`500`/day warm-up -> `2,000`/day, overridable via config/entitlement). Require 1 human approver for solo/small teams and 2-approver four-eyes for large sends (`> 500` recipients) when the org has `>= 2` admins/owners. |
| **D-4** | **Vietnam `[QC]` prefix & opt-in strictness** | **`[QC]` prefix ON by default** (toggleable off for non-promotional newsletters) + **1-step recorded opt-in** (source + timestamp) for existing CRM contacts + **optional double opt-in** on public signup forms | Always enforce RFC 8058 1-click unsubscribe and append-only `consent_event` evidence. |
