# Wave 68: Ly Agentic Action Drafts, AI Export Builder, Efficiency Metrics & ND123 Adjustment Drafts

> **Partially superseded (Owner Decision 2026-12-12, [#1210](https://github.com/DOS/Ludy/issues/1210)):** Only **Vy** (`gm`) is conversational across Ludy. The Wave 68a interactive Ly chat drawer surface (`LyOpsDrawer` and its draft action cards) was removed in [#8430](https://github.com/DOS/Ludy/issues/8430). Non-chat operational capabilities in Waves 68b, 68c, and 68d (Excel export templates, AI efficiency metrics, and ND123 adjustment drafts) remain active.

> Owner approval: 2026-12-11 (Wave 68). Design only: no code, contract, or migration is changed in this document. Clean-room AGPL design that runs with `docker compose up` and zero DOS-only dependencies.

## 1. Problem, Inspiration, and OPC/SME Fit

Vietnamese one-person companies (OPCs), household businesses, and SMEs spend hours every month repeating four routine finance tasks: navigating multiple menus to open a voucher or payment screen, hand-picking columns to recreate an accountant's or bank's Excel template, wondering whether AI triage is actually saving time or still needing heavy correction, and manually hunting down an original posted purchase invoice whenever a supplier sends an ND123 adjustment or trade-discount XML.

Wave 68 draws inspiration from MISA AMIS R96-R100 AVA UX patterns alongside the ACCA "The Agentic Shift" and APEX-Accounting bounded-autonomy findings, strictly adapted for Ludy's OPC and SME Vietnam architecture:

- **Zero setup:** Every slice works out of the box with existing tables, existing indexes, and sensible defaults.
- **Bounded autonomy (drafts only):** Ly proposes structured drafts and pre-filled screens only; deterministic code checks every rule, amount, catalog key, and tenant boundary; a human always inspects and confirms/approves before any write runs through `Runtime.execute()`.
- **Works with AI off:** Every slice includes a fast Tier 1 deterministic Vietnamese/English path or pure SQL/domain computation so core functionality remains complete when AI is disabled or out of budget.
- **Open-source self-hostable:** Runs with `docker compose up` and zero DOS-specific services or cloud lock-in.

### Product Scope Gate ([docs/product/scope.md](../product/scope.md))

- **Fit:** All four capabilities serve weekly or monthly OPC/SME finance tasks (entering vouchers/receipts, exporting reports to Excel, monitoring document intake quality, and reconciling ND123 supplier adjustment/discount XMLs). Enterprise workflow engines, autonomous posting without approval, and multi-entity consolidation stay out of scope.
- **Smallest useful slice:** One person can use each capability immediately on the existing Finance screens without creating new configuration tables or running migrations.
- **AI part named:** **Ly** (the Tai chinh coworker, never called an "assistant" per `DESIGN.md` section 1.1) handles Tier 2 metered natural-language intent drafting (Wave 68a) and Tier 2 metered column-mapping suggestions (Wave 68b) through `packages/agent` under the AI budget meter. Waves 68c and 68d are 100% deterministic (zero model calls) while measuring Ly's intake impact and preparing human-approved ND123 adjustment drafts.

### Zero-Migration, Zero-Shared-Core Parallel Execution

Wave 68 requires **zero new SQL migrations** and **zero shared-core edits**. All four vertical slices (Wave 68a, Wave 68b, Wave 68c, and Wave 68d) are independent and can be built, reviewed, and merged in parallel.

## 2. Wave 68a: Natural-Language Ly Action Drafts

### 2.1 Goal and Bounded-Autonomy Contract

Users often know what finance task they want to start in plain Vietnamese or English (for example, "thu 15tr khach ABC chuyen khoan" or "chi 2.5 trieu tien dien thang 11") without wanting to hunt for the right route and manually fill every field. Wave 68a lets Ly turn a natural-language request inside the Ly Finance Copilot drawer (`apps/app/src/components/ly-ops-drawer.tsx`, removed in [#8430](https://github.com/DOS/Ludy/issues/8430)) into a structured **Draft Action Card** that pre-fills the target Finance screen or form for human review.

**Hard safety invariant: ZERO write tools.** Wave 68a never invokes a mutation command, never posts a voucher, and never writes to tenant tables. Accepting a Draft Action Card only navigates to the target screen with pre-filled form state so the human verifies every field and explicitly submits through the existing `Runtime.execute()` command.

### 2.2 Closed `LY_ACTION_INTENTS` Catalog

Intent resolution is restricted to a closed, typed `const` catalog (`LY_ACTION_INTENTS`, erasable TypeScript, no enums) defining the exact allowed target routes and pre-fillable draft fields, such as:

- Cash/bank receipt draft (`receipt_draft`)
- Cash/bank payment draft (`payment_draft`)
- Sales invoice / collection navigation draft (`sales_invoice_draft`)
- Purchase / expense entry draft (`expense_draft`)
- Ledger / report jump draft (`report_view_draft`)

Any intent key outside `LY_ACTION_INTENTS` is rejected deterministically.

### 2.3 Two-Tier Parsing Pipeline

1. **Tier 1 (Deterministic Vietnamese/English Parser, Zero AI Calls):**
   - Pure domain helper (in `modules/finance/src/`) that normalizes Vietnamese/English action phrases, payment methods (cash vs. bank transfer), counterparty hints, dates, and VND shorthand amounts (`15tr`, `2.5 trieu`, `500k`, `1,200,000d`, `1.200.000 VND`) strictly via `decimal.js` (`@ludy/l10n-vn` money helpers, never JS `number` arithmetic).
   - When Tier 1 produces a high-confidence match against `LY_ACTION_INTENTS`, it returns the draft immediately with zero model latency and zero AI budget cost.
2. **Tier 2 (Metered `packages/agent` Fallback):**
   - Invoked only when Tier 1 cannot resolve the intent or extract structured slots and the org has AI enabled with available `finance` budget.
   - Runs through `packages/agent` under `withAiScope(...)` and `metered(...)`, returning strictly structured JSON validated against the closed `LY_ACTION_INTENTS` schema.
   - All model output is treated as untrusted data: amounts are re-parsed and validated with `decimal.js`, unknown fields are stripped, invalid routes or out-of-catalog intents are discarded, and failure gracefully falls back to a deterministic help card with quick links.

### 2.4 UI Surface (`ly-ops-drawer.tsx` and `ly-action-card.tsx`)

- Renders a Draft Action Card in `apps/app/src/components/ly-ops-drawer.tsx` (extending `apps/app/src/components/ly-action-card.tsx`, both removed in [#8430](https://github.com/DOS/Ludy/issues/8430)) with `<CoworkerAttribution>` naming **Ly**, `<ProposalSurface>` dashed framing, clearly labeled extracted fields (intent, counterparty hint, `tabular-nums` VND amount, payment method, memo), and a badge indicating Tier 1 deterministic vs. Tier 2 AI draft.
- Primary action ("Open pre-filled form" / "Mo bieu mau da dien san") navigates to the target Finance screen with validated query/state pre-fill; secondary action dismisses the card. Zero automatic submission.

## 3. Wave 68b: AI-Assisted Custom Excel Export Template Builder

### 3.1 Goal

Wave 66c introduced custom Excel export templates via [modules/finance/src/export-templates.ts](../../modules/finance/src/export-templates.ts) and [apps/app/src/components/export-template-drawer.tsx](../../apps/app/src/components/export-template-drawer.tsx). Many SME bookkeepers already have an accountant's header row or a plain description of the columns they want (for example, pasted tab/comma-separated headers like `Ngay CT, So HD, Nha cung cap, MST, Tien hang, VAT, Tong cong` or a short request like "Xuat bang ke hoa don mua vao gom ngay, so hoa don, ten NCC, MST, tien truoc thue, thue GTGT, tong thanh toan").

Wave 68b adds an AI-assisted column mapper directly inside `ExportTemplateDrawer` that maps pasted headers or plain-text descriptions onto the closed `EXPORT_FIELD_CATALOG`, letting the human inspect, reorder, rename, and click **Save**.

### 3.2 Two-Tier Mapping onto Closed `EXPORT_FIELD_CATALOG`

1. **Tier 1 (Deterministic Vietnamese/English Header & Description Mapper, Zero AI Calls):**
   - Pure helper that splits pasted header rows (TSV, CSV, semicolon, or newline-delimited) or natural-language column lists, strips diacritics, normalizes common Vietnamese/English accounting aliases (`MST` / `Ma so thue` -> tax code, `Ngay CT` / `Ngay HD` -> document date, `So HD` -> invoice number, `Tien hang` / `Truoc thue` -> subtotal, `GTGT` / `VAT` -> tax amount, `Tong cong` -> total, etc.), and maps each token strictly onto keys present in `EXPORT_FIELD_CATALOG` for the selected export dataset.
   - Preserves the user's custom column header label when pasted from an existing sheet and flags unmatched headers transparently so nothing is silently dropped.
2. **Tier 2 (Metered `packages/agent` Fallback):**
   - Runs only for ambiguous descriptions or unmatched header tokens when AI is enabled and within the `finance` AI budget.
   - Receives only the header text / description and the closed list of allowed `EXPORT_FIELD_CATALOG` keys (zero tenant financial rows, zero customer/supplier PII).
   - Deterministic post-validation filters out any key not in `EXPORT_FIELD_CATALOG`, deduplicates keys, enforces column count and label length limits, and falls back cleanly to Tier 1 matches if AI is off, out of budget, or returns invalid output.

### 3.3 Human Review and Save Flow

- Inside [apps/app/src/components/export-template-drawer.tsx](../../apps/app/src/components/export-template-drawer.tsx), users paste a header row or type a short description and click "Suggest columns".
- Suggested columns populate the editable template draft inside a `<ProposalSurface>` with clear matched vs. unmatched indicators.
- Nothing is persisted until the human reviews the column order/labels and clicks **Save**, which calls the existing template save command through `Runtime.execute()`.

## 4. Wave 68c: Ly AI Quality & Efficiency Metrics

### 4.1 Goal

Owners and bookkeepers adopting AI intake triage need concrete, trustworthy evidence of how well Ly is working: how often proposed classifications are accepted without manual edits, how much traffic is already handled at zero AI cost by deterministic rules and vendor memory, and how fast documents move from intake to approval.

Wave 68c adds a read-only summary query `finance.ai_efficiency.summary` over existing indexed `ludy_finance.intake_item` data (zero new tables, zero migrations, zero AI calls) and surfaces a compact `AiEfficiencyStrip` on the Intake screen ([apps/app/src/routes/intake.tsx](../../apps/app/src/routes/intake.tsx)).

### 4.2 Read-Only Query: `finance.ai_efficiency.summary`

- **Parameters:** `legalEntityId` (scoped by `org_id` and `ludy_kernel.ctx_le_scope()`) and `windowDays` (`30 | 60 | 90`, default `30`).
- **Source data:** Existing indexed `ludy_finance.intake_item` rows (and existing learned vendor/classification rule count for the entity) within the requested rolling window. Uses bounded aggregate queries with no N+1 reads and no writes.
- **Metrics returned:**
  - `totalReviewed`: count of reviewed/approved intake items in the window.
  - `straightThroughRate`: percentage of approved items accepted as proposed without manual reclassification/edits (null when `totalReviewed === 0`).
  - `zeroAiHitRate`: percentage of items resolved deterministically or via learned vendor memory without invoking a paid LLM call.
  - `medianTriageToApprovalSeconds`: median elapsed time from intake creation/triage to human approval (`percentile_cont(0.5)` over approved items in the window).
  - `estimatedMinutesSaved`: conservative estimate of time saved computed deterministically from accepted/auto-matched item counts using a documented conservative per-item factor (clearly labeled as an estimate in the UI).
  - `learnedRulesCount`: count of active learned classification/vendor rules currently helping the entity.

### 4.3 Compact `AiEfficiencyStrip` UI

- Rendered at the top of [apps/app/src/routes/intake.tsx](../../apps/app/src/routes/intake.tsx) following `DESIGN.md` section 4.7 (`StatStrip` rhythm, `tabular-nums`, minimum `text-xs` / `12px`, `>= 44px` tap targets for window selector `30d / 60d / 90d`).
- Displays the four headline metrics (Straight-through acceptance, Zero-AI hit rate, Median review time / conservative minutes saved, Learned rules) with an `InfoPopover` explaining each formula plainly in Vietnamese and English.
- Empty state for new orgs with zero reviewed items shows a calm, zero-noise placeholder instead of misleading `0%` alerts.

### 4.4 Bank reconciliation results and memo quality (#14426)

`finance.bank.reconciliation_summary` answers the same kind of question for bank lines: one legal entity, lines imported in the last 30, 60 or 90 days, at most 1,000 (`truncated` past it). It adds no table, migration or model call.

- **Matched with certainty:** open lines in the clean group (the rule of `finance.bank.match_groups`) plus reconciled lines that took the matcher's suggestion for a tax code or invoice, over open and reconciled lines.
- **Why lines need a look:** open lines by their first reason (`several`, `weak`, `no_invoice`, `duplicate`), and those with no party found.
- **Suggestions changed:** suggestions read from the memo (reminder, tax code, invoice, name) that a person rejected, reversed after posting, or settled with another party or invoice, over all suggestions decided. The suggestion on a hand-matched line was never stored, so the matcher is run on it again, without the learned rules, which the person's own choice may have taught; suggestions from those rules are left out of the rate.
- **Time to clear an exception:** the median from import to voucher, for lines a person made a voucher for that were not matched with certainty. Payroll, transfer pairs, linked vouchers and payouts are left out.
- **Matched by rules, and AI cost per line:** the deterministic matcher finds the party; no model picks a match. The meter counts per org, so the cost shows only to an owner or admin who sees the whole org, when it has one legal entity.
- **Memo quality:** lines whose memo names neither an invoice number nor a tax code with a valid check digit, and the one thing to fix first.

The Bank screen shows it as a card. Vy reports it in the `bank_unmatched_triage_pack` it hands over: counts and rates only, with no memo, party or account number.

## 5. Wave 68d: ND123 Purchase Discount & Return Adjustment XML Linked Drafts

### 5.1 Goal

Under Vietnam Decree 123/2020/ND-CP (ND123), suppliers issue adjustment e-invoices carrying `<TTHDLQuan>` (related original invoice reference: type, series, number, date) and trade discount lines marked with `<TChat>3</TChat>` (`TChat=3`). Today, bookkeepers inspecting an incoming XML in [apps/app/src/components/xml-preview-drawer.tsx](../../apps/app/src/components/xml-preview-drawer.tsx) must manually decode the related invoice reference, search posted purchase vouchers to confirm the original document exists, and calculate the adjustment delta by hand.

Wave 68d surfaces ND123 adjustment and trade-discount metadata cleanly, matches the original posted voucher read-only within `(org_id, legal_entity_id)`, and gives the user a 1-click path to open a pre-filled, human-approved adjustment draft.

### 5.2 Pure `decimal.js` Classifier and Delta Helper

- Pure domain helper (building on [apps/extract/src/einvoice-xml.ts](../../apps/extract/src/einvoice-xml.ts) and [packages/l10n-vn/src/invoice.ts](../../packages/l10n-vn/src/invoice.ts)) that:
  - Extracts and normalizes `<TTHDLQuan>` metadata (related invoice series, number, issue date, and adjustment/replacement type).
  - Identifies `<TChat=3>` trade discount lines separately from standard goods/services lines (`TChat=1`) and promotional lines (`TChat=2`).
  - Classifies the XML deterministically into adjustment kinds (price/amount adjustment decrease, adjustment increase, goods return, trade discount, or replacement reference) and computes exact signed subtotal, VAT, and total deltas strictly with `decimal.js` (decimal strings only, never JS `number`).

### 5.3 Read-Only Query: `finance.invoice.adjustment_match`

- **Tenancy and scope:** Strictly scoped to `(org_id, legal_entity_id)` under RLS and `ludy_kernel.ctx_le_scope()`.
- **Matching logic:** Looks up the original posted purchase document / voucher matching the normalized `<TTHDLQuan>` series, number, and (when present) supplier tax code / issue date.
- **Response:** Returns match status (`matched` | `ambiguous` | `not_found`), original posted voucher summary (id, document number, posting date, original total as decimal string, supplier name), and the computed `decimal.js` delta summary. Read-only; performs zero writes.

### 5.4 `XmlPreviewDrawer` Banner and 1-Click Adjustment Draft Navigation

- [apps/app/src/components/xml-preview-drawer.tsx](../../apps/app/src/components/xml-preview-drawer.tsx) displays:
  - Structured `<TTHDLQuan>` related-invoice reference badge/block when present.
  - Explicit `<TChat=3>` trade discount line badges and subtotal breakdown (`tabular-nums`).
  - An adjustment match banner showing whether the original posted voucher was found, ambiguous, or not yet posted in the books.
  - A 1-click button ("Prepare adjustment draft" / "Tao nhap dieu chinh") that navigates to the voucher/intake adjustment form pre-filled with the matched original reference and `decimal.js` deltas for human verification and explicit approval via `Runtime.execute()`.

## 6. Security, Tenancy, Money, Performance, and Accessibility

- **One write path and bounded autonomy:** None of the four slices introduce automatic writes. Wave 68a has zero write tools; Wave 68b saves only when the human clicks Save on the existing template command; Wave 68c is read-only; Wave 68d is read-only plus navigation to a human-approved draft form.
- **Tenancy:** Every query (`finance.ai_efficiency.summary`, `finance.invoice.adjustment_match`, and any counterparty/catalog lookup) enforces `org_id`, RLS, and `legal_entity_id` (`ludy_kernel.ctx_le_scope()`).
- **AI safety:** All Tier 2 calls in Waves 68a and 68b stay inside `packages/agent`, go through the `finance` AI budget meter, fence user input as untrusted data, and validate output deterministically against closed catalogs (`LY_ACTION_INTENTS`, `EXPORT_FIELD_CATALOG`). Core flows work with AI off.
- **Money:** All VND normalization (Wave 68a) and ND123 discount/adjustment delta arithmetic (Wave 68d) use `decimal.js` and decimal strings, never JS `number`.
- **Performance:** Wave 68c queries existing indexed `ludy_finance.intake_item` rows in a bounded 30/60/90-day window; Wave 68d performs a single indexed lookup per previewed XML. Zero migrations and zero indexes on hot tables.
- **Accessibility:** All new UI surfaces (`ly-action-card.tsx`, `ExportTemplateDrawer`, `AiEfficiencyStrip`, `XmlPreviewDrawer` banner) use shared UI primitives, keyboard navigation, clear focus states, `>= 12px` typography, `tabular-nums`, and `>= 44px` mobile tap targets.

## 7. Parallel Build Slices

Each slice is one issue, one worktree, and one PR targeting `dev`. All four slices have **zero SQL migrations** and **zero shared-core edits**, so they can execute in parallel:

| Slice | Scope | Primary Files | Dependencies |
| --- | --- | --- | --- |
| **Wave 68a** | Natural-language Ly Action Drafts: closed `LY_ACTION_INTENTS`, Tier 1 VI/EN + `decimal.js` VND parser, Tier 2 metered `packages/agent` fallback, zero write tools, Draft Action Cards in Ly Finance Copilot drawer | `modules/finance/src/ly-ops-tools.ts`, `packages/agent/src/`, `apps/app/src/components/ly-ops-drawer.tsx`, `apps/app/src/components/ly-action-card.tsx` | None (parallel) |
| **Wave 68b** | AI-Assisted Custom Excel Export Template Builder: Tier 1 VI/EN header/description mapper + Tier 2 metered AI fallback onto closed `EXPORT_FIELD_CATALOG` inside `ExportTemplateDrawer`, human inspect & Save | `modules/finance/src/export-templates.ts`, `packages/agent/src/`, `apps/app/src/components/export-template-drawer.tsx` | None (parallel) |
| **Wave 68c** | Ly AI Quality & Efficiency Metrics: read-only `finance.ai_efficiency.summary` over indexed `ludy_finance.intake_item` (30/60/90d) + compact `AiEfficiencyStrip` on Intake screen | `modules/finance/src/intake.ts`, `packages/kernel-contract/src/`, `apps/app/src/routes/intake.tsx` | None (parallel) |
| **Wave 68d** | ND123 Purchase Discount & Return Adjustment XML Linked Drafts: `<TTHDLQuan>` and `<TChat=3>` display in `XmlPreviewDrawer`, pure `decimal.js` classifier/delta helper, read-only `finance.invoice.adjustment_match`, 1-click pre-filled draft navigation | `apps/extract/src/einvoice-xml.ts`, `packages/l10n-vn/src/invoice.ts`, `modules/finance/src/`, `apps/app/src/components/xml-preview-drawer.tsx` | None (parallel) |
