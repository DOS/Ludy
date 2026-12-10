# Unified Month-End Close Hub and Managerial P&L (Wave 64, Refs #7891)

- **Status:** Proposed design (ready for Wave 64a/64b/64c build slicing)
- **Tracking issue:** [#7891](https://github.com/DOS/Ludy/issues/7891)
- **Scope:** Finance module (`modules/finance`), kernel AI/RPC endpoints (`apps/kernel`), agent meter (`packages/agent`), shared contracts (`packages/kernel-contract`), and Accounting web UI (`apps/app`).
- **License & portability:** Clean-room AGPL-3.0-only design. Runs fully with `docker compose up` and zero DOS-specific services or cloud lock-in.

## 1. Problem Statement and OPC/SME Fit Gate

Vietnamese one-person companies (OPC) and small-to-medium enterprises (SMEs) currently close each month across disconnected checks: the month-close checklist card on the Accounting overview (`MonthCloseCard` backed by `finance.month_close`), the VAT return working (`finance.vat.period` and `vatLedgerTie`), bank balance diagnostics (`finance.bank.balance_check`), stock close checks (`finance.stock.close_check`), payroll settlement status (`finance.payroll.settlement`), unusual entry review (`finance.unusual_entries.list`), expense variance (`finance.expense_variance`), and statutory B02 financial statements (`finance.statements.period`).

At month-end, an SME owner or bookkeeper needs to answer three practical questions in one place before locking the books and filing taxes:
1. **Is the month clean and audit-ready?** Do invoices, VAT returns (`01/GTGT`), ledgers (`133`/`3331`, `112`/`131`/`331`, `334`/`338`, `156`/`632`), cash vouchers above the statutory non-cash threshold, and unusual entries all tie out?
2. **Did we actually make money, and where?** Beyond statutory B02-DNN (TT133) or B02-DN (TT99), what is net revenue and gross margin by sales channel (Shopee, TikTok Shop, Lazada vs direct B2B/B2C), top products/SKUs, and top customers?
3. **Is our filing proof archived?** Once a human signs and submits the return on eTax/HTKK, is the electronic receipt (PDF/XML) stored safely with an integrity hash for future tax inspections?

### Product Scope Gate ([docs/product/scope.md](../product/scope.md))

1. **Fit:** Every Vietnamese SME and household business runs month-end close, VAT/tax cross-checks, filing receipt archiving, and margin review at least monthly. Works for both Circular 133/2016/TT-BTC (`tt133`) and Circular 99/2025/TT-BTC (`tt99`) ledgers via `ludy_finance.legal_entity_books`.
2. **Smallest useful slice:** Works out of the box for a single owner with zero extra configuration. Defaults to the most recent ended calendar month and the active legal entity (`resolveLegalEntity`). No multi-entity consolidation or enterprise approval chains.
3. **AI part named:** Ly, the Finance AI coworker (never called an assistant; [DESIGN.md](../../DESIGN.md) section 1.1), powers `finance.month_end_summary` through the AI budget meter (`metered(...)` under `withAiScope`, registered in `AI_FEATURES` in `packages/agent/src/meter.ts`). Ly reads only deterministic aggregate facts (no raw PII) and writes a 1-page executive summary highlighting the top 3 actions before locking the month. Every checklist, cross-audit rule, risk score, receipt archive, and P&L table works 100% deterministically with AI off or out of budget.
4. **Human approval & safety:** AI output is tainted. A human approves all postings, locks/unlocks periods (`finance.period.unlock`), signs and submits tax returns externally on eTax/HTKK, and uploads electronic filing receipts. Ludy never auto-submits tax returns.
5. **Proportionate security:** All reads and writes enforce `org_id` tenant RLS (`ludy_kernel.apply_tenant_rls`), restrictive `le_scope` entity isolation, role permissions (`finance.vat.file` for filing receipts), SHA-256 content verification (`readVerified`), and `decimal.js` (`@ludy/l10n-vn`) for every monetary figure.

---

## 2. Unified Month-End Close Hub and Deterministic 6-Pair Cross-Audit

The Month-End Close Hub composes the existing `finance.month_close` checklist (`modules/finance/src/month-close.ts` and `modules/finance/src/domain/month-close.ts`) with a new read-only deterministic query `finance.month_end.cross_audit` that executes six cross-module tie-outs for one `(org_id, legal_entity_id, month)` snapshot.

### 2.1 The 6 Deterministic Cross-Audit Pairs

Every pair is computed purely in SQL and pure domain TypeScript (`modules/finance/src/domain/month-end-cross-audit.ts`) using `decimal.js` (`money()` / `Decimal` from `@ludy/l10n-vn`). Reversed entries, their reversals, and superseded revisions (`latestRevision` / `reversedSource` in `modules/finance/src/source-entry.ts`) are excluded consistently across all pairs.

| Pair | Name | What Is Compared (Existing Grounding) | Deterministic Findings & Severity Rules | Direct Fix Screen Link |
| --- | --- | --- | --- | --- |
| **1** | **Invoices <-> VAT Return (`01/GTGT`)** | Tax-portal invoice lists (`reconcilePeriod` in `modules/finance/src/portal-list.ts`) vs posted `ludy_finance.purchase_document` rows and the period's `01/GTGT` working (`finance.vat.period` in `modules/finance/src/vat.ts`, including `salesNumberGaps`, `vatMismatch`, and supplementary items). | **High:** Missing portal invoices or amount mismatches (`summary.missing + summary.amountMismatch > 0`), or unfiled supplementary sales invoices from a locked/filed period. **Medium:** Sales invoice number gaps (`salesNumberGaps`) or `rate_split` estimate warnings. **Low:** No portal invoice list uploaded yet for the period (advisory only). | `/o/$slug/portal-invoices` (with `period` & `direction`) and `/o/$slug/vat` |
| **2** | **VAT Return <-> `133` / `3331` Ledger** | `01/GTGT` working input/output VAT totals vs posted ledger turnover on `133%` (input VAT) and `3331%` excluding `33312%` import VAT (output VAT), reusing `vatLedgerTie` in `modules/finance/src/vat-ledger-tie.ts`. | **High:** Non-zero `input.difference` or `output.difference` (after accounting for expected marketplace settlement `33311` postings when itemized). **Medium:** Difference explained only by unposted marketplace settlement vouchers or opening balances carrying `133`/`3331`. **Low:** Zero difference (`0` VND on both sides). | `/o/$slug/vat` (with `period`) and `/o/$slug/ledger` (filtered to `133` / `3331`) |
| **3** | **Bank Statements <-> Cash / AR / AP (`112` / `131` / `331`)** | Reuses `bankBalanceChecks` (`modules/finance/src/bank-balance-check.ts`) comparing each `112*` account's latest imported `running_balance` up to `bounds.last` against cumulative ledger `SUM(debit - credit)`; `unbookedBankLines` and `negativeCashDays` (`111`) from `modules/finance/src/month-close.ts`; plus bounded check on `131%` / `331%` lines missing `party_id` (unallocated AR/AP) and open `141%` staff advances (`openStaffAdvances`). | **High:** Any `112*` bank balance mismatch (`!matched`), any negative cash-on-hand (`111`) day (`negativeCashDays > 0`), or `bank_line` balance breaks (`balanceBreakCount > 0`). **Medium:** Unbooked bank statement lines (`unbookedBankLines > 0`), duplicate bank lines (`duplicateLineCount > 0`), or unallocated `131`/`331` lines with `party_id IS NULL`. **Low:** Open `141` staff advances (`advances > 0`) or manual `112` vouchers without a linked bank line (`manualVoucherCount > 0`). | `/o/$slug/bank` (with `month`), `/o/$slug/vouchers`, and `/o/$slug/ledger` |
| **4** | **Payroll Postings <-> `334` / `338` Ledger** | Posted payroll journal vouchers (`ludy_finance.journal_voucher` where `payroll_run_id IS NOT NULL` and not reversed, per `modules/finance/src/payroll-posting.ts` and `payroll-settlement.ts`) and payroll payment vouchers (`ludy_finance.cash_voucher` where `payroll_run_id IS NOT NULL`) vs period-end ledger balances on `334%` (payable to employees) and `338%` (`3382`/`3383`/`3384`/`3386` social/health/unemployment insurance and union dues). Finance reads only its own ledger and proposals (preserving the HR boundary in `payroll-posting.ts`: no direct read of `ludy_hr` tables). | **High:** Debit balance (overpayment / negative liability) on `334%` or `338%` at month-end, or a reversed payroll posting voucher with no live replacement and no pending proposal. **Medium:** Pending payroll posting/payment proposals in the Inbox (`ludy_kernel.proposal` for `finance.payroll_posting.*` / `finance.payroll_payment.*`) or unpaid `334` credit balance carried past the month. **Low:** Outstanding `338` statutory insurance payable within normal remittance timing. | `/o/$slug/inbox` (pending payroll proposals) and `/o/$slug/ledger` (filtered to `334` / `338`) |
| **5** | **Stock Sub-Ledger <-> `156` / `632` Ledger** | Reuses `stockCloseOpen` (`modules/finance/src/month-close.ts`) and `finance.stock.close_check` (`modules/finance/src/stock-close-check.ts` for `1381` waiting shortage under TT133/TT99), and compares the closed month's `ludy_finance.stock_period_item` totals (`SUM(closing_value)` and `SUM(out_value)`) against the ledger's month-end `156%` (merchandise inventory) balance and period `632%` (COGS) net debit turnover (excluding `911` closing entries). | **High:** Month is over with unclosed stock moves (`stockCloseOpen === true`), negative closing quantity/value in `stock_period_item`, or non-zero difference between `SUM(closing_value)` and `156%` ending balance after stock close. **Medium:** Non-zero `1381` waiting-shortage balance (`applies === true` from `stock-close-check.ts`), or variance between `stock_period_item.out_value` and `632%` (e.g., manual COGS adjustments). **Low:** Entity has no stock moves in the period (check marked `not_applicable`). | `/o/$slug/stock` and `/o/$slug/ledger` (filtered to `156` / `632` / `1381`) |
| **6** | **Cash Vouchers >= Statutory Threshold & Unusual Entries** | Combines two deterministic rules: (a) **Non-cash payment compliance** using `NON_CASH_THRESHOLDS` and `findPaymentChecks` (`modules/finance/src/domain/non-cash-payment.ts`: **5,000,000 VND** from `2025-07-01` under Law on VAT 48/2024/QH15 Art. 14 & Decree 181/2025/ND-CP Art. 26; **20,000,000 VND** before `2025-07-01` under Circular 219/2013/TT-BTC Art. 15) across both purchase invoices lacking `input_vat_check` resolution (`paid_by_bank` / `not_deductible`) and cash payment vouchers (`cash_voucher` with `voucher_type = 'payment'` on `111%`) meeting single-voucher or same-day same-party thresholds; and (b) **Unusual posted entries** reusing `financeUnusualEntries` (`modules/finance/src/unusual-entries.ts`: `duplicate_invoice`, `control_manual`, `amount_outlier`, `new_account`, `off_day`). | **High:** Unresolved cash-paid purchase invoices or `111%` cash payment vouchers at or above the dated 5M/20M VND threshold (single or same-day same-seller aggregate), or unreviewed `duplicate_invoice` / `control_manual` hits. **Medium:** Unreviewed `amount_outlier` or `new_account` hits from `financeUnusualEntries`. **Low:** Unreviewed `off_day` (weekend/holiday) hits. Reviewed hits (`entry_review_mark`) drop to cleared. | `/o/$slug/vat` (non-cash payment checks), `/o/$slug/vouchers`, and `/o/$slug/accounting` (unusual entries panel) |

### 2.2 Deterministic 1-Page Tax Risk Score Panel

The Tax Risk Score Panel summarizes the 6 pairs into a transparent, deterministic score (0 to 100, where 100 is clean) and risk band so owners immediately see audit readiness without black-box scoring:

- **Inputs:** Exact `high`, `medium`, and `low` finding counts across Pairs 1 to 6, plus `hardBlockerCount` (negative cash days, unclosed stock period with moves, VAT/ledger mismatch, unverified cash payments >= 5M/20M VND, duplicate invoices).
- **Deterministic scoring formula:**
  - Start at `100`.
  - Subtract `20` per distinct `high` finding (capped at `80` deduction).
  - Subtract `5` per distinct `medium` finding (capped at `25` deduction).
  - Subtract `1` per distinct `low` finding (capped at `10` deduction).
  - Floor at `0`: `score = max(0, 100 - min(80, high * 20) - min(25, medium * 5) - min(10, low * 1))`.
- **Risk bands:**
  - `low_risk` (Green / `success`): `high === 0` and `score >= 85`
  - `needs_review` (Amber / `warning`): `high === 0` and `score < 85`, OR `high === 1`
  - `high_risk` (Red / `destructive`): `high >= 2` or `score < 60`
- **Hard blockers vs advisories:** Hard blockers are never hidden inside collapsible sections; they surface in a non-collapsible strip at the top of the workbench and advise the user before locking the period (`finance.period.lock`). Note: per existing Ludy conventions (`stock-close-check.ts`, `month-close.ts`), cross-audit findings inform and warn clearly without silently breaking existing low-level commands.

---

## 3. Tax Filing Status and Electronic Receipt Archive

Today, `ludy_finance.vat_return_filed` (append-only, gated by `finance.vat.file` permission and `vat_return_filed_guard` / `vat_return_filed_requires_audit` triggers) records whether a VAT period was marked as filed (`status = 'filed'`), along with `[22]`, `[25]`, and `[43]` carry-forward amounts. It does not store the official electronic filing receipt (Thong bao tiep nhan ho so khai thue dien tu, TB01/AC or eTax XML/PDF receipt) that Vietnamese tax inspectors request during audits.

### 3.1 Per-Period Filing Lifecycle

For each filing period (`YYYY-MM` for monthly filers, `YYYY-Qn` for quarterly filers, `YYYY` for annual CIT/PIT returns), the Hub displays a deterministic three-state lifecycle:

```
not_filed  --->  filed  --->  receipt_stored
```

1. **`not_filed`:** No live `filed` mark exists in `ludy_finance.vat_return_filed` (or for non-VAT returns, no filing mark/receipt exists for the period).
2. **`filed`:** A human with `finance.vat.file` permission has exported XML/Excel from Ludy, signed and submitted the return externally on eTax/HTKK, and marked it filed (`finance.vat.return_mark`). Ludy **never** auto-submits tax returns.
3. **`receipt_stored`:** A human has uploaded the official electronic filing receipt (PDF or XML) into Ludy, verified its SHA-256 hash, and linked it to the period via `finance.tax_filing_receipt.record`.

### 3.2 Storage, Integrity, and Tenancy Rules

- **Blob storage reuse:** Receipts are uploaded through the existing kernel file pipeline (`ludy_kernel.file`), which stores `storage_key`, `generation`, `sha256`, and `content_type`. Download and verification reuse `readVerified(deps.store, { key, generation, sha256 })` (`packages/kernel-runtime`, ADR-0013) so a tampered or swapped object is never served.
- **Allowed MIME types & size cap:** Strict allowlist `application/pdf`, `application/xml`, `text/xml` (max 10 MB per receipt). Magic-byte validation rejects mismatched payloads.
- **Supported return kinds (`return_kind`):** Closed enum: `'vat_01_gtgt'`, `'vat_01_cnkd'`, `'pit_05_kk'`, `'pit_05_qtt'`, `'cit_03_tndn'`, `'fs_annual'`.
- **Append-only evidence:** `ludy_finance.tax_filing_receipt` is append-only (`ludy_kernel.make_append_only`) with optional `supersedes_receipt_id` (for amended / supplementary returns `khai bo sung`), preserving full audit history for 10-year Vietnamese accounting retention (Law on Accounting 88/2015/QH13 Art. 41).
- **Access & permissions:**
  - Read / list / download: `['owner', 'admin', 'member', 'viewer']` scoped by `org_id` and `legal_entity_id` (`le_scope` restrictive RLS).
  - Record receipt (`finance.tax_filing_receipt.record`): `risk: 'R1'`, `sideEffect: 'internal'`, `access: ['owner', 'admin', 'member']` with `finance.vat.file` permission check (same boundary as `finance.vat.return_mark`, matching `modules/finance/src/manifest.ts`). Agents and Vy cannot record or delete filing receipts (`ctx.actor.type === 'user'` required).
- **No PII in audit rows:** Audit metadata records only `receiptId`, `period`, `returnKind`, `fileId`, `sha256`, and `receiptNumber` (no free-text taxpayer names).

---

## 4. Managerial P&L and Gross Margin Breakdown

Statutory B02 (`finance.statements.period` in `modules/finance/src/statements.ts`) tells the owner total revenue and total cost of goods sold, but not *which sales channel*, *which product/SKU*, or *which customer* drove profit or lost money.

Wave 64 introduces a read-only query `finance.managerial_pnl.period` (input: `{ month: 'YYYY-MM', legalEntityId?: uuid, topLimit?: 5..25 }`, default `topLimit = 10`) that computes a reconciled Managerial P&L directly from posted ledger lines and their linked source records.

### 4.1 Account Scope (TT133 and TT99 Compatible)

The query resolves the entity's active accounting regime on the month's last day via `legal_entity_books` (`booksOnDate` / `statementsBooks`), excludes year-end `911%` closing entries (`withoutClosing` pattern from `statements.ts`), and excludes reversed entries/reversals consistently:

| P&L Line | TT133 Accounts | TT99 Accounts | Formula / Sign |
| --- | --- | --- | --- |
| **Gross Revenue** | `511%` credit turnover | `511%` credit turnover | `+` |
| **Revenue Deductions** | `511%` debit turnover (non-reversal) | `521%` debit turnover + `511%` debit turnover (`skipEntriesTouching: ['521']`) | `-` |
| **Net Revenue** | Gross Revenue - Deductions | Gross Revenue - Deductions | `B02 line 10` |
| **COGS** | `632%` net debit | `632%` net debit | `-` (`B02 line 11`) |
| **Gross Profit & Margin %** | Net Revenue - COGS | Net Revenue - COGS | `marginPct = grossProfit / netRevenue * 100` (null when `netRevenue == 0`) |
| **Selling Expenses** | `6421%` net debit | `641%` net debit | `-` |
| **Admin Expenses** | `6422%` net debit (plus remaining `642%` not in `6421%`) | `642%` net debit | `-` |
| **Operating Profit (EBIT)** | Gross Profit - Selling - Admin | Gross Profit - Selling - Admin | `decimal.js` exact |

Every breakdown dimension below is guaranteed to reconcile 100% to the posted ledger totals by including an explicit **`unattributed` / `other`** bucket whenever a manual journal entry or unlinked voucher lacks channel, SKU, or customer metadata.

### 4.2 Three Breakdown Dimensions

1. **By Sales Channel (`byChannel`):**
   - **Marketplace channels (`shopee`, `tiktok`, `lazada`):** Identified deterministically from `journal_entry` -> `journal_voucher.settlement_id` -> `channel_settlement.platform` (and `channel_order.platform` for COGS stock moves linked via `stock_move.order_line_id` -> `channel_order_line.order_id` -> `channel_order.platform`). Also surfaces platform fee/commission totals (`6421` / `641` postings from `channel_settlement_line`: `commission`, `service_fee`, `payment_fee`, `shipping`) alongside channel gross margin so sellers see true post-fee channel contribution.
   - **Direct B2B (`direct_b2b`):** Posted `finance.purchase_document` (`direction = 'sale'`) where the buyer party has a non-empty corporate `tax_code`.
   - **Direct B2C / Retail (`direct_b2c`):** Posted `finance.purchase_document` (`direction = 'sale'`) where the buyer has no corporate `tax_code` (walk-in / individual).
   - **Other / Manual (`other`):** Any remaining posted `511`/`521`/`632`/`641`/`642` lines (manual journal vouchers, opening/adjustment entries) not tied to the above sources.
2. **By Top Products / SKUs (`byItem`, bounded to `topLimit`, max 25):**
   - Revenue per SKU aggregated from posted sales invoice lines (`ludy_finance.purchase_line` linked to `stock_move.document_id` / `line_no` -> `stock_item.id`) and posted marketplace order lines (`channel_order_line` mapped via `stock_move.order_line_id` -> `stock_item.id`).
   - COGS per SKU taken from `ludy_finance.stock_period_item.out_value` for the closed month (or marked `cogsEstimated: true` with `stockClosePending: true` if the month's stock close has not run yet, never inventing a unit cost).
   - Ranked in SQL via `row_number() OVER (ORDER BY net_revenue DESC, item_id)` with `LIMIT topLimit`; all remaining SKUs roll into `otherItems` and unlinked revenue rolls into `unattributed`.
3. **By Top Customers (`byCustomer`, bounded to `topLimit`, max 25):**
   - Aggregated by deduplicated `party_id` (`COALESCE(dp.duplicate_of, l.party_id)`, matching `statements.ts` and `month-close.ts`) over posted `511`/`521` lines (taking the entry's single party when `511` itself has `party_id IS NULL`, using the same window expression as `unusual-entries.ts` line 120).
   - Direct COGS matched where sales invoice lines link to `stock_move` / `stock_period_item`; marketplace-aggregated settlements where no end-buyer `party_id` is stored roll into `marketplaceAggregated` so B2B customer rankings stay clean.
   - Ranked in SQL via `row_number() OVER (ORDER BY net_revenue DESC, party_id)` with `LIMIT topLimit`.

### 4.3 Precision, Performance, and Snapshot Consistency

- **Money precision:** SQL aggregates in `NUMERIC`; all TypeScript arithmetic (totals, deltas vs prior month, gross margin %, channel share %) uses `money()` / `Decimal` from `@ludy/l10n-vn`. Never JS `number` for amounts.
- **Bounded queries & hot-table discipline:** All queries drive from `ludy_finance.journal_entry` by `(org_id, legal_entity_id, entry_date)` using existing `journal_entry_date_idx` and `journal_entry_legal_entity_idx`, then `CROSS JOIN LATERAL` to `journal_line` by `(org_id, entry_id)` (never scanning `journal_line` directly, following `modules/finance/src/unusual-entries.ts`). No new index on hot tables (`audit_event`, outbox, `ludy_jobs`) is required.
- **Comparison column:** Reads the current month and the immediately preceding calendar month in one `READ COMMITTED` statement (same pattern as `statements.ts` `statementSnapshot` and `expense-variance.ts` `monthlyAmounts`) to compute month-over-month revenue delta and gross margin bps change without cross-transaction drift.

---

## 5. AI Coworker (Ly) Contract: `finance.month_end_summary`

Ly extends the existing `finance-month-close-ai.ts` pattern (`apps/kernel/src/finance-month-close-ai.ts`) from a simple checklist ordering note into a structured 1-page Month-End Executive Brief.

### 5.1 Metering and Registration

- **Feature key:** `'finance.month_end_summary': 'finance'` in `AI_FEATURES` (`packages/agent/src/meter.ts`).
- **Budget & scope:** Invoked outside any DB transaction via `metered(...)` under `withAiScope({ orgId, memberRunId })`, guarded by `DraftBudget` (`apps/kernel/src/ai-draft-limit.ts`) and an in-memory cache keyed by `(orgId, language, deterministicFactsDigest)` (`TTL = 30 min`, `MAX = 200` entries, matching `MONTH_CLOSE_KEEP_MS` / `MONTH_CLOSE_KEEP_MAX`).
- **7 AI Registration Points (Build 64b):**
  1. `packages/agent/src/meter.ts` (`AI_FEATURES`)
  2. `packages/agent/src/month-end-summary.ts` (prompt builder, strict schema/output validator, injection guards, exported on `InboxReader`)
  3. `apps/kernel/src/finance-month-end-summary-ai.ts` (cache, `DraftBudget`, `AiBudgetExhaustedError` -> `'budget'`, silent fail-closed states `'off' | 'quiet' | 'busy' | 'budget' | 'failed' | 'used'`)
  4. `packages/kernel-contract/src/finance.ts` (Zod input/output contract)
  5. `apps/kernel/src/rpc/finance-month-end.ts` (oRPC endpoint wiring)
  6. `apps/app/src/routes/agents.tsx` (`AI_FEATURE_NAMES`)
  7. `apps/app/src/i18n/messages/vi.ts` and `en.ts` (feature label + UI labels)

### 5.2 Strict PII-Free Input Facts and Output Guardrails

Ly receives **only** a compact, deterministic `MonthEndSummaryFacts` JSON object:
- `language`: `'vi' | 'en'`
- `regime`: `'tt133' | 'tt99'`
- `riskBand`: `'low_risk' | 'needs_review' | 'high_risk'` and `riskScore`: integer `0..100`
- `severityCounts`: `{ high, medium, low, hardBlockers }`
- `openPairCodes`: subset of `['invoices_vat', 'vat_ledger', 'bank_cash_arap', 'payroll_ledger', 'stock_ledger', 'cash_threshold_unusual']` with severity per pair
- `filingStatus`: `'not_filed' | 'filed' | 'receipt_stored'`
- `pnlSummary`: `{ netRevenueChangePct, grossMarginPct, grossMarginDeltaBps, topChannelCode, topChannelSharePct, topExpenseVarianceGroupCode }` (all rounded ratios/codes, **no raw currency figures if not needed, or only coarse aggregate totals**, and **zero** customer names, supplier names, employee names, tax codes, bank account numbers, or voucher memos).

Ly's output is validated strictly before returning to the UI:
- Must contain a short executive paragraph (<= 500 chars) and an ordered `topActions` array of 1 to 3 items, where every item's `actionKey` MUST be a member of the input's `openPairCodes` or `['file_vat_return', 'upload_filing_receipt', 'lock_period']`.
- Rejects any output containing URLs, HTML tags, ungrounded numbers/dates not present in input facts, or invented action keys (returns `ai: 'failed'` and logs only the error code, never the prompt or model text).

### 5.3 Full AI-Off Fallback

When AI is disabled (`ai: 'off'`), out of budget (`ai: 'budget'`), rate-limited (`ai: 'busy'`), or refused (`ai: 'failed'`), the UI renders a clean, deterministic summary banner and Top 3 Actions list ranked by `(hardBlocker DESC, high DESC, medium DESC, pairOrder ASC)` using fixed i18n templates. There is no blank gap, no spinner stall, and no blocked close action.

---

## 6. UI/UX Workbench Layout

The Unified Month-End Close Hub lives at `/o/$slug/accounting/month-end`, linked prominently from the Accounting sidebar and from a "Mở Trung tâm chốt sổ tháng" button on the existing `MonthCloseCard` (`apps/app/src/components/month-close-card.tsx`).

### 6.1 Page Chrome and Layout Structure

1. **Inline Filter Bar (top):**
   - Month selector (`NativeSelect`, defaults to `defaultCloseMonth(today)`, `min-h-11`).
   - Legal entity context via `useChosenEntity()` (consistent with `MonthCloseCard`).
   - Active regime badge (`TT133` or `TT99`, with `InfoPopover` explaining how the regime maps `641`/`642` and `521`).
2. **Non-Collapsible Hard Blocker Strip (conditional, always visible when `hardBlockers > 0`):**
   - High-contrast `bg-destructive/10 border-destructive/30 text-destructive` bar listing concrete blockers (e.g., negative cash days on `111`, unclosed stock period, `133`/`3331` mismatch, unresolved cash payments >= 5M VND) with one-click deep links to the fix screen. Never hidden behind a toggle.
3. **Compact Summary Strip (4 KPI tiles):**
   - **Checklist progress:** `done / total` items.
   - **Tax Risk Score:** `score/100` + semantic risk pill (`success` / `warning` / `destructive`) + `high / medium / low` counts.
   - **Net Revenue & Gross Margin:** formatted VND (`font-mono tabular-nums`) + margin % + MoM delta.
   - **Filing & Lock Status:** `Chưa nộp` / `Đã nộp` / `Đã lưu biên nhận` + period lock state.
4. **4-Step Rounded Pill Stepper (`role="tablist"`, keyboard arrow-navigable, `min-h-11` targets):**
   - **Step 1: Checklist (`1 Kiểm tra đầu mục`)** - Renders the full `finance.month_close` checklist with direct deep links (reusing `MonthCloseCard` row links) plus collapsible advisory alert bars for `low` items.
   - **Step 2: Cross-Audit & Tax Risk (`2 Đối chiếu 6 cặp & Rủi ro thuế`)** - Renders the 1-page Tax Risk Score Panel, Ly's executive brief card (or deterministic top-3 fallback), and the 6-pair audit table with expandable discrepancy details, `InfoPopover` statutory explanations (e.g., 5M VND from 01/07/2025 under Law 48/2024/QH15 & Decree 181/2025/ND-CP vs 20M VND prior under Circular 219/2013/TT-BTC; `133`/`3331` tie-out; `1381` shortage rule), and direct "Sửa ngay" links.
   - **Step 3: Managerial P&L (`3 Báo cáo lãi lỗ quản trị`)** - Renders the reconciled P&L waterfall (Gross Revenue -> Deductions -> Net Revenue -> COGS -> Gross Profit -> Selling/Admin -> Operating Profit) and inline dimension switcher (`Theo kênh bán`, `Top sản phẩm/SKU`, `Top khách hàng`) with MoM comparison and explicit "Chưa phân bổ / Khác" reconciliation row.
   - **Step 4: Close & Filing Receipts (`4 Khóa sổ & Biên nhận thuế`)** - Displays the human-driven period lock action (linking to/triggering `finance.period.lock` with blocker warning if `hardBlockers > 0`), the per-period tax filing status tracker (`not_filed -> filed -> receipt_stored`), and the Electronic Filing Receipt Archive (PDF/XML upload dropzone, SHA-256 checksum badge, receipt number & submission date, verified download button, and amendment chain).

### 6.2 Accessibility and Visual Standards ([DESIGN.md](../../DESIGN.md))

- Every interactive control (stepper pills, selects, `InfoPopover` triggers, fix links, upload/download buttons) meets the `>= 44 px` (`min-h-11 min-w-11`) touch target rule on mobile.
- All colors use semantic Tailwind tokens (`text-foreground`, `text-muted-foreground`, `text-destructive`, `text-warning`, `text-success`, `border-border`, `bg-card`); never raw hex colors (`node tools/ui-colors.mjs`).
- Sentence-case Vietnamese UI labels throughout; tabular monospace numerals (`font-mono tabular-nums`) for all VND amounts, percentages, and risk scores.

---

## 7. Schema and Migration Plan

### 7.1 New Table: `ludy_finance.tax_filing_receipt`

Only one new tenant table is needed. All 6 cross-audit pairs and Managerial P&L queries read existing tables with existing indexes.

```sql
-- SPDX-License-Identifier: AGPL-3.0-only
-- Migration: supabase/migrations/<14-digit UTC>_ludy_finance_tax_filing_receipt.sql
CREATE TABLE IF NOT EXISTS ludy_finance.tax_filing_receipt (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL,
  period text NOT NULL,
  return_kind text NOT NULL CHECK (return_kind IN ('vat_01_gtgt', 'vat_01_cnkd', 'pit_05_kk', 'pit_05_qtt', 'cit_03_tndn', 'fs_annual')),
  file_id uuid NOT NULL,
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
  content_type text NOT NULL CHECK (content_type IN ('application/pdf', 'application/xml', 'text/xml')),
  receipt_number text NULL CHECK (receipt_number IS NULL OR char_length(receipt_number) BETWEEN 1 AND 120),
  submitted_on date NOT NULL,
  supersedes_receipt_id uuid NULL,
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  FOREIGN KEY (org_id, file_id) REFERENCES ludy_kernel.file (org_id, id),
  FOREIGN KEY (org_id, supersedes_receipt_id) REFERENCES ludy_finance.tax_filing_receipt (org_id, id)
);
```

### 7.2 Hardening, RLS, Indexes, and Two-Step Invariant Compliance

- **Indexes:** Non-partial leading indexes on every FK and query path:
  - `(org_id, legal_entity_id, period, return_kind, created_at DESC, id DESC)`
  - `(org_id, file_id)`
  - `(org_id, supersedes_receipt_id)`
- **RLS & immutability:**
  - `SELECT ludy_kernel.apply_tenant_rls('ludy_finance.tax_filing_receipt', true);`
  - `SELECT ludy_kernel.make_append_only('ludy_finance.tax_filing_receipt');`
  - Restrictive `le_scope` policy + `b_legal_entity` trigger.
  - `AFTER INSERT` guard function (`SET search_path = pg_catalog, pg_temp`, `REVOKE ALL` from non-owner roles) verifying `finance.vat.file` permission and matching `ludy_kernel.file.sha256` against `file_sha256`, plus deferred audit check (`tax_filing_receipt_requires_audit`), mirroring `vat_return_filed_guard` in `20261102070000_crove_finance_vat_return_filed.sql`.
- **Grants:** `SELECT, INSERT` for `ludy_tenant` (no `UPDATE`, no `DELETE`).
- **Manifest & offboarding:** Register `tax_filing_receipt` in `modules/finance/src/manifest.ts` (classify `file_name` as `'pii'`, all IDs/hashes/dates/enums as internal), `EXPORT_TABLES` in `packages/kernel/src/offboarding.ts`, and `org_purge` restatement.
- **Two-step invariant rule:** Before the Wave 64a migration PR lands, a Step 0 invariant-only PR pre-registers `ludy_finance.tax_filing_receipt` in `PENDING_TABLES`, `MEMBER_VY_UNREACHED`, and `ROW_FACTORIES` of `apps/kernel/test/invariant/rls-matrix.db.test.ts` and updates `docs/security/invariant-suite.md`.

---

## 8. Commands, Queries, and Ordered Build Slices

| Slice | Command / Query / Feature | Kind / Risk | Access | Purpose |
| --- | --- | --- | --- | --- |
| **64a** | `finance.month_end.cross_audit` | Query (read-only) | owner, admin, member, viewer | Deterministic 6-pair cross-audit, severity counts, hard blockers, Tax Risk Score (0-100), and fix links. |
| **64a** | `finance.tax_filing_receipt.record` | Command (`R1` internal) | owner, admin, member + `finance.vat.file` (user only) | Verify uploaded PDF/XML in `ludy_kernel.file`, record SHA-256 receipt linked to period & return kind. |
| **64a** | `finance.tax_filing_receipt.list` | Query (read-only) | owner, admin, member, viewer | List filing status (`not_filed` / `filed` / `receipt_stored`) and archived receipts per period/entity. |
| **64a** | `finance.tax_filing_receipt.download` | Query / HTTP stream | owner, admin, member, viewer | Serve verified receipt bytes via `readVerified` (SHA-256 check before streaming). |
| **64b** | `finance.managerial_pnl.period` | Query (read-only) | owner, admin, member, viewer | Reconciled TT133/TT99 Managerial P&L with channel, top-SKU, and top-customer gross margin breakdowns + MoM delta. |
| **64b** | `finance.month_end_summary` | AI Feature (`AI_FEATURES`) | owner, admin, member, viewer (read) | Ly 1-page executive brief + Top 3 actions from PII-free aggregate facts, metered under `withAiScope`, full AI-off fallback. |
| **64c** | `/o/$slug/accounting/month-end` | Web UI + E2E | owner, admin, member, viewer | Unified 4-step Month-End Close Hub workbench, Tax Risk Panel, Managerial P&L views, and Filing Receipt Archive UI. |

### Slice Breakdown

1. **Wave 64a: 6-Pair Cross-Audit, Tax Risk Score, and Filing Receipt Archive (Backend + Schema)**
   - Step 0 invariant pre-registration PR (`rls-matrix.db.test.ts`, `docs/security/invariant-suite.md`).
   - Step 1 migration (`ludy_finance.tax_filing_receipt`, `org_purge`, `EXPORT_TABLES`, `modules/finance/src/manifest.ts`).
   - Pure domain modules (`modules/finance/src/domain/month-end-cross-audit.ts`, `tax-filing-receipt.ts`) with full unit tests covering all 6 pairs, 5M/20M dated threshold boundary (`2025-06-30` vs `2025-07-01`), risk score math, and TT133/TT99 parity.
   - `finance.month_end.cross_audit`, `finance.tax_filing_receipt.record`, `.list`, and verified download route + DB/RLS/invariant tests.
2. **Wave 64b: Managerial P&L Query and Ly Executive Summary (Backend + AI)**
   - Pure domain module (`modules/finance/src/domain/managerial-pnl.ts`) and bounded single-snapshot SQL query `finance.managerial_pnl.period` reconciling 100% to B02 across TT133 and TT99 (`decimal.js`, channel/SKU/customer breakdowns + `unattributed` bucket).
   - Ly `finance.month_end_summary` wired across all 7 AI registration points with PII-free facts contract, strict output validation, `DraftBudget`, `AI_FEATURES` meter coverage test, and deterministic AI-off fallback.
3. **Wave 64c: Unified Month-End Close Hub UI and Playwright E2E**
   - New `/o/$slug/accounting/month-end` route and link from `MonthCloseCard`.
   - 4-step rounded pill stepper, compact KPI summary strip, non-collapsible hard blocker strip, collapsible advisory bars, inline filter bar, `InfoPopover` statutory guides, Managerial P&L breakdown tabs, Filing Receipt Archive upload/verify/download flow, and Ly executive brief panel.
   - Playwright E2E tests covering step navigation, cross-audit deep links, Managerial P&L reconciliation, receipt upload + SHA-256 verification, AI-off fallback, and mobile `>= 44 px` accessibility.

---

## 9. Verification and Acceptance Criteria

- **Docs PR (#7891):** `pnpm docs:check`, `node tools/ci/pii-scan.mjs`, `node tools/ci/protected-paths.mjs origin/dev HEAD`, and zero em/en dashes.
- **Build slices (64a/64b/64c):** Every PR passes CI (Lint, Typecheck, Invariant suite from base, Core invariants, DB tests, Unit tests, Playwright E2E, Docs check, Secret scan), plus independent flagship Security Review (for protected-path migrations/contracts) and Platform PO Shared-Core Review where applicable.
- **Six-point review coverage per slice:** Correctness (100% B02 reconciliation, 5M/20M dated rule, TT133/TT99), security/authorization (`finance.vat.file`, user-only receipt recording, SHA-256 `readVerified`, PII-free Ly facts), tenancy (`org_id` + `legal_entity_id` RLS), money (`decimal.js` / SQL `NUMERIC`), performance (bounded `journal_entry`-driven queries, no hot-table indexes), and accessibility (`>= 44 px` mobile targets, keyboard stepper, semantic tokens).
