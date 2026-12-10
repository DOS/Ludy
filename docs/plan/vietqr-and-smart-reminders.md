# Dynamic VietQR Collection, 3-Stage Reminders, and Ly Polite Draft: Design Plan

> Plan for [#7890](https://github.com/DOS/Ludy/issues/7890), Wave 63. Design only: no code, contract, or migration is changed in this document. Clean-room AGPL design that runs with `docker compose up` and zero DOS-only dependencies.

## 1. Problem and OPC/SME Fit

Vietnamese one-person companies (OPCs), household businesses, and SMEs chase accounts receivable (TT133 account `131`) every week. Most small owners and bookkeepers still copy bank account numbers by hand into emails or Zalo chats, guess which customer sent an unlabeled bank transfer, and either forget to follow up before a due date or send an awkward overdue message too late.

Ludy already ships a solid overdue-reminder foundation:

- Overdue invoice allocation and 1/15/30-day notice levels in [modules/finance/src/domain/payment-reminder.ts](../../modules/finance/src/domain/payment-reminder.ts) and [modules/finance/src/payment-reminders.ts](../../modules/finance/src/payment-reminders.ts).
- Local EMVCo/NAPAS 247 VietQR payload and PNG rendering in [packages/l10n-vn/src/vietqr.ts](../../packages/l10n-vn/src/vietqr.ts) and [modules/finance/src/payment-reminder-mail.ts](../../modules/finance/src/payment-reminder-mail.ts).
- Deterministic customer-level transfer memo matching (`LN` + 8 bank-safe characters) in [modules/finance/src/reminder-memo.ts](../../modules/finance/src/reminder-memo.ts) and invoice-level receipt attribution in [modules/finance/src/named-receipts.ts](../../modules/finance/src/named-receipts.ts).
- Org and per-customer payment terms and pause controls in [modules/finance/src/collection-settings.ts](../../modules/finance/src/collection-settings.ts), plus R3 step-up protected receiving bank accounts in [modules/finance/src/bank-account-number.ts](../../modules/finance/src/bank-account-number.ts).

Three practical gaps remain for Vietnamese SMEs:

1. **Per-invoice VietQR and invoice-level auto-reconciliation.** Today's VietQR is generated only for a customer's aggregate overdue email using an opaque `LN...` memo that identifies *who* paid (`reason: 'reminder'`), not *which specific invoice* was paid. Owners need a dynamic VietQR per open sales invoice carrying the exact remaining `amountDue` and a deterministic invoice transfer tag that automatically matches the invoice on bank statement import via `named-receipts.ts`.
2. **Proactive 3-stage cadence and Zalo OA delivery.** Today's workflow only surfaces invoices once they are already overdue (`daysOverdue >= 1`) and sends only via email. Vietnamese SMEs collect significantly faster with a gentle pre-due heads-up (3 days before due date) and a due-date notice, delivered over Email or Zalo OA.
3. **High-velocity review workbench.** The current screen (`apps/app/src/routes/payment-reminders.tsx`) stacks full draft cards vertically. A compact summary strip, inline stage/channel filters, a slide-over preview with a live VietQR card, and a sticky batch approval dock let one person review and approve a week's collection in under two minutes.

### Product Scope Gate ([docs/product/scope.md](../product/scope.md))

- **Fit:** AR collection is a weekly and monthly task for every OPC and SME that issues invoices on credit. Enterprise features (multi-step legal dunning chains, third-party collection agency handoffs, automated late-fee compounding) stay out of scope.
- **Smallest useful slice:** Works out of the box with zero setup using existing defaults (30-day payment terms from `DEFAULT_TERMS_DAYS`, pre-due at 3 days, due day at 0 days, overdue at 1/15/30 days, Email enabled by default, Zalo OA active whenever connected).
- **AI part named:** **Ly** (the Tài chính coworker, never called an "assistant" per `DESIGN.md` section 1.1) drafts polite, stage-appropriate Vietnamese or English framing text through `finance.reminder_draft` under the AI budget meter. Every number, invoice row, bank account, and VietQR stays deterministically built by code; core collection keeps working with AI off or out of budget; a human approves every outbound message.

## 2. Dynamic VietQR Payload Specification

### 2.1 EMVCo / NAPAS 247 Standard (Zero External SaaS)

Per-invoice and reminder VietQR payloads reuse `buildVietQrPayload` and `vietQrForBank` in `packages/l10n-vn/src/vietqr.ts`:

- **Payload Format Indicator (`00`):** `01`
- **Point of Initiation Method (`01`):** `12` (dynamic QR, fixed amount and transfer note)
- **Merchant Account Information (`38`):**
  - `00`: NAPAS GUID `A000000727`
  - `01`: Beneficiary block (`00` = verified 6-digit NAPAS BIN from `VN_BANK_BINS` in `packages/l10n-vn/src/banks.ts`; `01` = receiving account number, 4 to 34 alphanumeric characters)
  - `02`: Service code `QRIBFTTA` (transfer to bank account)
- **Transaction Currency (`53`):** `704` (VND)
- **Transaction Amount (`54`):** Exact remaining `amountDue` in whole VND, computed with `decimal.js` (`money()` / `Decimal` from `@ludy/l10n-vn`), strictly positive integer, at most 13 digits. Never use JS `number` for money arithmetic.
- **Country Code (`58`):** `VN`
- **Additional Data Field (`62`):** Sub-tag `08` holding the deterministic transfer tag (max 25 bank-safe ASCII characters).
- **CRC (`6304`):** CRC-16/CCITT-FALSE (`crc16Ccitt`).

**Graceful omission rules:**

- If the org's book currency is not `VND`, or the invoice/reminder includes foreign currency amounts, `qr` is `null` and the message prints plain bank transfer instructions.
- If the selected `ludy_finance.bank_account_number` row has `bank_code = null` or a bank without a verified BIN in `VN_BANK_BINS`, `qr` is `null` (BINs are never guessed).
- If `amountDue` is non-integer VND (e.g., fractional dong) or exceeds 13 digits, `qr` is `null`.

**Local rendering and privacy:**

- UI previews render locally as SVG via `apps/app/src/lib/qr-svg.ts` (`safeQrSvgPath`).
- Email attachments render locally as PNG via `qrPng` in `@ludy/l10n-vn` (`vietqr.png` attachment in `payment-reminder-mail.ts`).
- Zalo OA messages render either plain text transfer details or a locally generated PNG uploaded through the org's own media pipeline.
- Ludy never calls external QR image services (such as `img.vietqr.io`), so receiving account numbers, invoice references, and amounts never leave the self-hosted deployment.

### 2.2 Deterministic Invoice Transfer Tag and `named-receipts.ts` Parity

To guarantee that bank transfers initiated from a per-invoice VietQR auto-match the exact sales invoice on bank statement import:

1. **Canonical Display Tag vs. Bank-Safe QR Tag:**
   - **Human-readable display format:** `LDY <series>-<number>` (for example, `LDY 1C26TAA-0000123`), shown next to the QR code with a `CopyField`.
   - **VietQR tag `62.08` wire format:** Because `VIETQR_MEMO_PATTERN` (`/^[A-Za-z0-9]{1,25}$/`) restricts tag `62.08` to ASCII letters and digits up to 25 characters (avoiding banks that strip spaces or hyphens), the wire tag normalizes `<series>` and `<number>` to uppercase ASCII alphanumeric:
     - `LDY` + sanitized `<series>` + sanitized `<number>` (e.g. `LDY1C26TAA0000123`, 17 chars) when total length is `<= 25` and `<series>` is non-empty.
     - If `LDY` + `<series>` + `<number>` exceeds 25 characters, strip leading zeros from `<number>` (keeping at least 1 digit). If still `> 25` characters, or if the invoice is an opening-balance invoice without a series, fall back to `LDY` + sanitized `<number>` (when `<= 25` chars) or the existing `LN<8-char>` `reminderMemo` code.
   - **Multi-invoice aggregate reminders:** Keep the existing `LN<8-char>` `reminderMemo` (`modules/finance/src/reminder-memo.ts`) because a single transfer pays multiple invoices and should match the customer (`reason: 'reminder'`) before FIFO allocation.

2. **Bank Statement Auto-Match Parity (`bank-match.ts` and `named-receipts.ts`):**
   - Add a pure parser `invoiceTagsIn(description: string)` in `modules/finance/src/domain/bank-match.ts` that folds the bank line description (uppercase, stripping spaces, hyphens, slashes, and punctuation) and detects `LDY<series><number>` tokens against the entity's open sales invoices.
   - **Exact-amount and remaining-balance matching:** Today `bank-match.ts` matches `reason: 'invoice'` only when `new Decimal(invoice.total).equals(amount)`. Wave 63a extends `MatchInvoice` to carry `amountDue` (computed via `allocateReceivable` + `namedReceiptsByDocument`) so an `LDY` tag matches when `amount` equals either `invoice.total` or the invoice's remaining `amountDue` (covering partial payments settled via a fresh dynamic VietQR).
   - **Preserving `named-receipts.ts` verification:** When `matchLine()` selects a unique open sales invoice via the `LDY` tag, it emits `reason: 'invoice'` with `invoice: { series: inv.series, number: inv.number }`. When a human confirms the bank receipt voucher, `cash-voucher.ts` (`verifiedMatch`) re-runs the matcher and persists `proposal.payload.matchedBy.invoice = { series, number }`. On subsequent reminder runs, `namedReceiptsByDocument()` in `modules/finance/src/named-receipts.ts` joins `q.payload #>> '{matchedBy,invoice,series}'` and `number` against `ludy_finance.purchase_document`, immediately crediting that exact invoice before FIFO allocation.
   - **Human-in-the-loop invariant:** Matching remains a suggestion. A person still confirms the voucher and posts the journal entry through `Runtime.execute()`.

## 3. 3-Stage Reminder Cadence and Multi-Channel Delivery

### 3.1 Three-Stage Cadence

Extend `modules/finance/src/domain/payment-reminder.ts` from overdue-only to a 3-stage lifecycle computed purely from `today` (Vietnam date `YYYY-MM-DD`) and each open invoice's derived `dueDate`:

| Stage | Condition (`daysOverdue = daysBetween(dueDate, today)`) | Default Behavior | Notice Level | Purpose |
| --- | --- | --- | --- | --- |
| `pre_due_3d` | `-3 <= daysOverdue <= -1` (default trigger at `-3`, 3 days before due date) | Enabled by default | `null` (pre-due) | Friendly heads-up with exact per-invoice VietQR so the customer schedules payment on time |
| `due` | `daysOverdue === 0` | Enabled by default | `null` (due today) | Polite reminder that payment is due today, with VietQR |
| `overdue` | `daysOverdue >= 1` | Enabled by default | `1` (1 to 14d), `2` (15 to 29d), `3` (30+d) | Existing 3-level escalation cadence with `REMINDER_REPEAT_DAYS = 3` repeat confirmation |

**Grouping and precedence rules:**

- A customer with at least one overdue invoice is classified in `overdue` (preserving current behavior so overdue debt is never masked by a newer pre-due invoice).
- A customer with no overdue invoices and at least one invoice due today is classified in `due`.
- A customer with no overdue or due-today invoices and at least one invoice due in 1 to 3 days is classified in `pre_due_3d`.
- Paused customers (`isCollectionPaused(pausedUntil, today)`) remain excluded from all three stages and appear in the separate `Paused` view so an editor can lift the pause.
- Anti-spam guard: at most one unconfirmed send per `(org_id, legal_entity_id, kept_party_id, stage, level, channel)` within `REMINDER_REPEAT_DAYS` (3 days). Sending again within 3 days requires explicit `confirm: true`.

### 3.2 Multi-Channel Delivery (Email and Zalo OA)

#### Email Channel (Existing Path, Extended)

- Uses `ludy_kernel.mail_message` and `modules/finance/src/payment-reminder-mail.ts` (`renderPaymentReminderMail`).
- Extends `zPaymentReminderMail` with `stage: z.enum(['pre_due_3d', 'due', 'overdue']).default('overdue')` (backward-compatible default for already-queued rows) and `level: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable()`.
- Updates table labels and headings for `pre_due_3d` and `due` (e.g., showing "Còn 3 ngày" / "Đến hạn hôm nay" instead of "Quá hạn").
- Attaches locally rendered `vietqr.png` whenever `payTo`, `memo`, and `qr` are present.

#### Zalo OA Channel (Existing Adapter Boundary)

- Routes strictly through `packages/channel/src/zalo.ts` (never raw `fetch` from `modules/finance`):
  1. **Customer Care message (`sendZaloOaCsText`):** Used when the org has a connected Zalo OA and the customer party has a linked Zalo OA follower/user ID within Zalo's active interaction window. Delivers a concise plain-text message combining Ly's approved framing text, the deterministic invoice summary, total VND, bank account, and `LDY` transfer tag.
  2. **Zalo Notification Service (`sendZnsTemplate`):** Optional fallback when the customer is outside the 48-hour CS window and the org has configured an approved ZNS payment-reminder template ID and prepaid ZNS wallet. Per `packages/channel/src/zalo.ts`, ZNS receives **only** structured deterministic `template_data` fields (customer name, invoice number, due date, amount due, transfer tag, org name) and **never** free-form AI text.
- **Channel availability:** If no Zalo OA is connected for the org, or the customer has neither a linked Zalo OA user ID nor a valid Vietnam mobile number (`84[35789]\d{8}`) for ZNS, the draft API reports `zaloAvailable: false` with a plain-language reason, and the UI defaults to Email.

### 3.3 Strict `R2 external` Human-Approval Gate

- **No auto-send:** No cron job, worker, or AI agent may ever send an Email or Zalo OA message automatically. Scheduled jobs may only compute notification counts (extending `remindersToSendThisWeek` for Home's "Hôm nay cần bạn").
- **One write path:** Every send (single or batch) runs through `Runtime.execute('finance.payment_reminder.send', ...)` with `risk: 'R2'`, `sideEffect: 'external'`, and `access: ['owner', 'admin', 'member']`.
- **Re-verification at send time:** Inside the transaction, under `pg_advisory_xact_lock` on `(orgId, legalEntityId, keptPartyId)`, the handler reloads open invoices, `amountDue`, `stage`, `level`, and `invoiceKey` from the books. If anything changed since the human opened the draft, it aborts with `STALE_REMINDER` (409).
- **Batch approval semantics:** Approving multiple customers in the sticky dock submits an explicit human-confirmed batch where each customer's send executes independently with its own `invoiceKey` check, lock, audit event, and per-row result (`queued` / `sent` / `suppressed` / `stale` / `error`). A stale or failed customer never blocks valid sends or silently alters amounts.

## 4. AI Coworker (Ly) Contract

### 4.1 Budget Meter and Scope

- Register `'finance.reminder_draft': 'finance'` in `AI_FEATURES` (`packages/agent/src/meter.ts`) so `packages/agent/test/meter-coverage.test.ts` enforces metering. (Keep `'finance.payment_reminder'` as a deprecated alias during transition or migrate its single call site in `packages/agent/src/inbox.ts` cleanly in Wave 63b so existing historical usage ledger rows remain valid.)
- Every model call executes inside `withAiScope(...)` via `metered('finance.reminder_draft', ...)`.

### 4.2 Deterministic Facts-Only Input

Ly receives zero sensitive customer data and zero financial figures:

```ts
export interface ReminderDraftRequest {
  stage: 'pre_due_3d' | 'due' | 'overdue';
  level: 1 | 2 | 3 | null; // non-null only when stage === 'overdue'
  channel: 'email' | 'zalo_oa';
  language: 'vi' | 'en';
  orgName: string; // max 80 chars, fenced as untrusted data
  hint?: string | null; // optional user tone steering, max 200 chars, fenced as untrusted data
}
```

Ly never sees invoice numbers, amounts, due dates, bank account numbers, customer names, email addresses, phone numbers, or inbound customer messages.

### 4.3 Tainted-Output Validator

All model output is treated as untrusted data and validated deterministically before returning to the UI and again server-side inside `finance.payment_reminder.send` (extending `checkReminderField` in `packages/agent/src/reminder.ts`):

- **Allowed fields:** `lead` (`<= 600` chars for Email; `<= 400` chars for Zalo OA) and `closing` (`<= 300` chars for Email; optional `<= 200` chars for Zalo OA).
- **Hard rejections (discard entire output, never partial-repair):**
  - Empty string or length over limit (`EMPTY`, `TOO_LONG`).
  - Any digit (`\p{N}`), number word (`hasNumberWords`), currency symbol (`\p{Sc}`), or figure outside the exact trusted `orgName` token (`FIGURES`).
  - Any URL, domain, email address, phone number, obfuscated contact/link, prompt-markup leak, or autonomous-action directive (`LINK`).
  - Any invisible Unicode format character (`hasInvisibleFormat`).
- Any field edited by a human clears its `aiLead` / `aiClosing` flag only after the user explicitly modifies it, while server-side length, control-character (`paragraph` / `oneLine`), and recipient-email (`PLAIN_ADDRESS`) guards always run.

### 4.4 Deterministic Fallback

When AI is disabled for the org, the `finance` AI budget is exhausted (`AiBudgetExhaustedError`), the model times out, or validation rejects the output:

- The API returns `{ kind: 'fallback', reason }` with zero error interruption.
- `templateWords()` in `modules/finance/src/domain/payment-reminder.ts` provides complete, polite VI and EN templates for every `(stage, level, channel)` combination:
  - `pre_due_3d`: warm courtesy reminder ("Hóa đơn của Quý khách sẽ đến hạn thanh toán sau 3 ngày...").
  - `due`: polite due-today reminder ("Hóa đơn của Quý khách đến hạn thanh toán hôm nay...").
  - `overdue` (levels 1, 2, 3): preserves existing calibrated VI/EN wording.

## 5. UI/UX Workbench Layout (`DESIGN.md` §4.7)

The Payment Reminders screen (`Tài chính > Bán hàng > Nhắc thu nợ`, `apps/app/src/routes/payment-reminders.tsx`) adopts the `DESIGN.md` §4.7 visual rhythm:

1. **Page Header and `InfoPopover`:**
   - One-line subtitle (`<= 75` characters).
   - Collection rules (30-day default terms, 3-day pre-due window, `named-receipts.ts` auto-matching, 3-day repeat guard, R3 bank account protection) live inside an `InfoPopover` trigger beside the header instead of inline explanatory paragraphs.
2. **Compact Summary Strip (`StatStrip`):**
   - 4 single-row metrics: **Due in 3 days**, **Due today**, **Overdue total**, and **Sent this week**.
   - All monetary values right-aligned with `font-variant-numeric: tabular-nums`; minimum `text-xs` (`12px`) typography across all labels and badges.
3. **Inline Filter Bar (`FilterBar`):**
   - Stage filter tabs (`All`, `Pre-due (3d)`, `Due today`, `Overdue`, `Paused`).
   - Channel filter (`All`, `Email`, `Zalo OA`) and customer search input.
   - Quick link to org collection settings (terms days, pre-due/due toggles) in a compact popover or dialog (`<= 12px` radius).
4. **Customer Collection Table (`DataTable`):**
   - Columns: batch selection `Checkbox`, Customer name, Stage / Notice badge, Open invoices count, Remaining amount (`tabular-nums`, right-aligned), Channel availability badges (Email / Zalo), Last reminder date, and Preview action.
   - Zero raw HTML controls (`ui-primitives-ratchet.mjs` compliant); `>= 44px` tap targets on mobile viewports.
5. **Slide-Over Reminder Preview Sheet (`<= 12px` radius):**
   - Opens when clicking any row without losing table scroll or batch selection state.
   - **Live VietQR Card:** Local SVG (`safeQrSvgPath`), bank name, receiving account number (`CopyField`), exact remaining VND amount (`tabular-nums`), and deterministic transfer tag `LDY <series>-<number>` (or `LN...` for multi-invoice) with `CopyField`. Shows a clear notice when no bank account with a verified BIN is configured, linking to Settings.
   - **Channel Switcher:** Toggle between `Email` and `Zalo OA` (disabled with concise reason if customer lacks email or Zalo OA link), updating the live preview immediately.
   - **Ly Polite Draft (`<CoworkerAttribution>` + `<ProposalSurface>`):** Teal coworker mark naming **Ly**, optional tone hint input (`<= 200` chars), "Ask Ly to draft" button, and "Revert to template" button. Dashed `border-proposal/60` container marks unapproved AI-drafted text.
   - **Read-Only Facts Block:** Exact invoice list (series, number, date, due date, days remaining/overdue, `amountDue`) locked to the books.
6. **Sticky Batch Approval Dock:**
   - Fixed at the bottom of the canvas whenever 1 or more customers are selected.
   - Shows selected count, total VND (`tabular-nums`), channel split (e.g., "4 Email, 2 Zalo OA"), and one primary button ("Approve & Send N reminders") plus "Clear selection".
   - Submitting runs `finance.payment_reminder.send` per approved draft and displays inline per-row outcomes (`Sent`, `Suppressed`, `Books changed - refresh`, `Error`).

## 6. Security, Tenancy, and Migration Plan

### 6.1 Tenancy and Access Control

- **Tenant isolation:** Every new or extended table holds `org_id uuid not null`, `PRIMARY KEY (org_id, id)` (or `PRIMARY KEY (org_id)` for org-singleton settings), and RLS via `ludy_kernel.apply_tenant_rls`.
- **Legal entity scoping:** Reminder candidates, bank accounts, and sent reminder logs are strictly scoped by `legal_entity_id` and `ludy_kernel.ctx_le_scope()`, preventing cross-entity leaks.
- **Role boundaries:**
  - `viewer`: read-only access to reminder list, drafts, and invoice VietQR previews.
  - `member`: may pause/set customer terms (whole-org scope) and send approved reminders (`R2 external`).
  - `owner` / `admin`: may change org collection settings (`R1`) and set receiving bank accounts (`R3` step-up 2FA via `finance.bank_account_number.set`, emitting `BANK_ACCOUNT_NUMBER_CHANGED_EVENT` with masked `last4`).
- **Audit and PII hygiene:** Audit events record IDs, stage, channel, invoice count, total amount, and status. Never log raw bank account numbers (use `auditValue`), customer email addresses, phone numbers, Zalo tokens, or AI prompt/response text.

### 6.2 Two-Step Schema and Migration Plan

Wave 63a requires **zero migrations** (pure domain logic, `bank-match.ts` extension, and read-only VietQR query over existing `purchase_document`, `journal_line`, and `bank_account_number` tables).

Wave 63b adds stage configuration and cross-channel (Email + Zalo OA) reminder history:

- **Step 0 (Invariant pre-registration, before or with schema):**
  - Register new table `ludy_finance.payment_reminder_log` and new `collection_setting` columns in `modules/finance/src/manifest.ts` with data classification (`internal` / `operational`, zero raw PII columns).
  - Add RLS and tenancy invariant coverage in `test/invariant/`.
- **Step 1 (Forward migration: `supabase/migrations/<14-digit UTC>_ludy_finance_smart_reminders.sql`):**
  - Idempotent `ALTER TABLE ludy_finance.collection_setting ADD COLUMN IF NOT EXISTS`:
    - `pre_due_days integer NOT NULL DEFAULT 3 CHECK (pre_due_days BETWEEN 1 AND 14)`
    - `enable_pre_due boolean NOT NULL DEFAULT true`
    - `enable_due_day boolean NOT NULL DEFAULT true`
    - `default_channel text NOT NULL DEFAULT 'email' CHECK (default_channel IN ('email', 'zalo_oa'))`
  - Idempotent `CREATE TABLE IF NOT EXISTS ludy_finance.payment_reminder_log`:
    - Columns: `org_id uuid NOT NULL`, `id uuid NOT NULL`, `legal_entity_id uuid NOT NULL`, `party_id uuid NOT NULL`, `channel text NOT NULL CHECK (channel IN ('email', 'zalo_oa'))`, `stage text NOT NULL CHECK (stage IN ('pre_due_3d', 'due', 'overdue'))`, `notice_level smallint NULL CHECK (notice_level IN (1, 2, 3))`, `invoice_count integer NOT NULL`, `total numeric NOT NULL`, `currency text NOT NULL`, `memo text NULL`, `mail_message_id uuid NULL`, `external_message_id text NULL`, `status text NOT NULL CHECK (status IN ('queued', 'sent', 'suppressed', 'failed'))`, `sent_by uuid NULL`, `created_at timestamptz NOT NULL DEFAULT now()`.
    - `PRIMARY KEY (org_id, id)`
    - `SELECT ludy_kernel.apply_tenant_rls('ludy_finance', 'payment_reminder_log');`
    - Index `(org_id, legal_entity_id, party_id, created_at DESC)` on the new table (not a hot table, so standard `CREATE INDEX IF NOT EXISTS` is safe; no indexes added to `audit_event`, outbox, or `ludy_jobs`).
  - Any helper SQL function sets `search_path = pg_catalog, pg_temp`.
  - Backward compatibility: `lastReminders()` reads the union of `payment_reminder_log` and historical `ludy_kernel.mail_message` rows so existing overdue history and 3-day repeat checks remain unbroken.

## 7. Concrete Split Build Slices

Each slice is one issue, one worktree, and one PR targeting `dev`:

### Wave 63a: Per-Invoice Dynamic VietQR + `named-receipts.ts` Tag Parity + API

- **Scope:**
  - Add `invoiceTransferTag()` (display + bank-safe VietQR tag `62.08` with 25-char bound and fallback) in `modules/finance/src/domain/payment-reminder.ts` or `modules/finance/src/reminder-memo.ts`.
  - Extend `modules/finance/src/domain/bank-match.ts` (`invoiceTagsIn`, remaining `amountDue` match) so bank statements carrying `LDY <series>-<number>` (or normalized `LDY<SERIES><NUMBER>`) emit `reason: 'invoice'` with `matchedBy.invoice = { series, number }`, flowing directly into `modules/finance/src/named-receipts.ts`.
  - Add read-only query `finance.invoice_vietqr.get` (`packages/kernel-contract` + `modules/finance` + `apps/kernel/src/rpc.ts`) returning exact remaining `amountDue`, display/wire transfer tag, eligible `payTo` accounts, and local EMVCo VietQR payload strings per open sales invoice.
- **Verification:** Unit tests for tag normalization, 25-char truncation fallback, partial-payment matching, and DB tests verifying `bank-match` -> `cash-voucher` -> `namedReceiptsByDocument` round-trip. Zero migrations.

### Wave 63b: 3-Stage Cadence + Zalo OA / Email Proposal Gate + Ly `finance.reminder_draft`

- **Scope:**
  - Step 0 manifest/invariant registration + Step 1 migration for `collection_setting` stage defaults and `ludy_finance.payment_reminder_log`.
  - Extend `domain/payment-reminder.ts` (`pre_due_3d`, `due`, `overdue` classification and VI/EN deterministic templates) and `payment-reminders.ts` (`finance.payment_reminders.list`, `finance.payment_reminder.draft`, `finance.payment_reminder.send` with `stage` and `channel` under `R2 external`).
  - Wire Zalo OA delivery through `packages/channel/src/zalo.ts` (`sendZaloOaCsText` and optional structured `sendZnsTemplate`) with graceful fallback when unconnected.
  - Register `finance.reminder_draft` in `AI_FEATURES` (`packages/agent/src/meter.ts`), extend `packages/agent/src/reminder.ts` for stage/channel-aware prompts and tainted-output validation, and wire `apps/kernel/src/payment-reminder-ai.ts`.
- **Verification:** DB tests for 3-stage classification, `STALE_REMINDER`, 3-day repeat guard across channels, RLS isolation, Zalo adapter mock delivery, `meter-coverage.test.ts`, and tainted-output rejection tests.

### Wave 63c: Payment Reminders Workbench UI + Live VietQR Preview + E2E

- **Scope:**
  - Redesign `apps/app/src/routes/payment-reminders.tsx` with `StatStrip`, `FilterBar` (stage + channel + search), `DataTable`, slide-over preview sheet with live local SVG VietQR card and `CopyField`s, Ly `<CoworkerAttribution>` + `<ProposalSurface>` draft controls, `InfoPopover` collection rules, and sticky batch approval dock.
  - Add per-invoice VietQR popover/card entry point on open sales invoices using `finance.invoice_vietqr.get`.
  - Update `vi.ts` and `en.ts` within `i18n-copy-ratchet.mjs` budgets and zero leaked jargon.
- **Verification:** `pnpm lint` (including `ui-primitives-ratchet.mjs` and `i18n-copy-ratchet.mjs`), keyboard/44px accessibility check, and Playwright E2E covering pre-due/due/overdue filtering, VietQR SVG preview, Ly draft fallback, and batch approval send.
