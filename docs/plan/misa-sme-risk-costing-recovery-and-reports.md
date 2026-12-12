# Wave 70: MISA SME Risk Control, Costing & Profitability, Voucher Recovery & Form 01/TNDN Reports

> Owner approval: 2026-12-11 (Wave 70). Design only: no code, contract, or migration is changed in this document. 100% AGPL clean-room design that runs with `docker compose up` and zero DOS-only dependencies.

## 1. Problem, Inspiration, and OPC/SME Fit

Vietnamese one-person companies (OPCs), household businesses, and SMEs switching from or familiar with MISA ASP SME expect four additional operational and compliance surfaces beyond the daily workbench (Wave 69): a single Risk Control hub that catches duplicate supplier invoices, large unverified purchases, stale unapproved proposals, and cross-statement tax anomalies before filing; a practical Costing & Profitability hub showing real gross margin by SKU, customer, and channel with month-over-month deltas; a safe Reversed & Voided Voucher Recovery hub so bookkeepers can inspect voided or reversed entries and recreate a fresh draft without ever mutating the immutable ledger; and statutory Form 01/TNDN (purchases without invoice) alongside the complete 19-report MISA SME frequent reports catalog.

Wave 70 closes these four gaps cleanly on top of Ludy's existing Finance tables and commands across four tracked issues ([`#8125`](https://github.com/DOS/Ludy/issues/8125), [`#8126`](https://github.com/DOS/Ludy/issues/8126), [`#8127`](https://github.com/DOS/Ludy/issues/8127), and [`#8128`](https://github.com/DOS/Ludy/issues/8128)):

- **Zero setup:** Every slice works immediately with existing tables, existing indexes, and sensible defaults for a single-person business.
- **Strictly proposal-only human approval:** Every ledger posting remains strictly proposal-only with explicit human inspection and approval through `Runtime.execute()`. Recreating a voided or reversed voucher never edits or deletes historical ledger entries and never auto-posts without human sign-off.
- **Works 100% with AI off:** All four slices are 100% deterministic (pure SQL read models, pure `decimal.js` domain helpers, formula-safe CSV exports, and deterministic UI workflows) with zero required model calls. **Ly** (the Tai chinh coworker, never called an "assistant" per `DESIGN.md` section 1.1) remains available as an optional coworker on demand through the AI budget meter when enabled.
- **100% AGPL clean-room and self-hostable:** Runs with `docker compose up` and zero DOS-specific services or cloud lock-in.

### Product Scope Gate ([docs/product/scope.md](../product/scope.md))

- **Fit:** All four capabilities serve monthly or quarterly OPC/SME accounting and tax workflows in Vietnam (pre-filing invoice/tax risk triage, product/customer/channel gross-margin review, safe recovery of mistakenly voided/reversed vouchers, and Circular 78/96 Form 01/TNDN preparation plus full statutory report access). Enterprise multi-entity consolidation, custom approval matrices, and autonomous unapproved posting remain out of scope.
- **Smallest useful slice:** One person can open Risk Control, Costing & Profitability, Voucher Recovery, or Form 01/TNDN immediately with zero configuration, zero custom rules, and zero new tables.
- **AI part named:** All detection rules, margin calculations, recovery flows, and tax schedules run 100% deterministically with AI off. When enabled under the AI budget meter, **Ly** (the Tai chinh coworker) explains deterministic risk findings on demand in Risk Control and offers an optional "Ask Ly to analyze margin" handoff in Costing & Profitability via the existing Ly Finance Drawer.

### Zero-Migration, Zero-Shared-Core Parallel Execution

Wave 70 requires **zero SQL migrations** and **zero shared-core or protected-path edits**. All four vertical slices (Wave 70a, Wave 70b, Wave 70c, and Wave 70d) are independent and can be built, reviewed, and merged in parallel.

## 2. Wave 70a: MISA-Style Risk Control Hub ([`#8125`](https://github.com/DOS/Ludy/issues/8125))

### 2.1 Goal

Before filing monthly or quarterly VAT and CIT returns, Vietnamese SME bookkeepers check for duplicate supplier invoices, purchases of 20,000,000 VND or more lacking a supplier tax code (MST) or bank-settlement proof (non-deductible under Vietnamese tax law), stale unapproved accounting proposals, and cross-statement tax mismatches. Wave 70a introduces a dedicated Risk Control hub at `/o/$slug/accounting/risk-control` combining the existing 6-pair `finance.tax_risk_audit.period` cross-audit with a new bounded read-only query `finance.risk_control.summary`.

### 2.2 Read-Only Query & Pure Domain: `finance.risk_control.summary`

- **Scope and tenancy:** Scoped strictly to `(org_id, legal_entity_id)` under RLS and `ludy_kernel.ctx_le_scope()`, with cross-org DB isolation tests.
- **Deterministic checks (pure domain in `modules/finance/src/domain/risk-control.ts`):**
  1. **Duplicate supplier invoice numbers in period:** Detects repeated supplier invoice numbers across non-voided `purchase_document` rows.
  2. **High-value purchases (>= 20,000,000 VND) missing MST or bank-settlement proof:** Flags non-voided `purchase_document` rows at or above 20,000,000 VND (compared via `decimal.js`, never JS `number`) that lack a supplier tax code (MST) or non-cash settlement evidence.
  3. **Stale pending accounting proposals (> 7 days):** Surfaces open items in `ludy_kernel.proposal` older than 7 days awaiting human review.
- **Performance:** Bounded queries on existing indexed tables with zero N+1 reads and zero DDL.

### 2.3 UI Surface: `/o/$slug/accounting/risk-control`

- Registered in Accounting navigation ([apps/app/src/lib/apps.ts](../../apps/app/src/lib/apps.ts) and shell navigation tests) with full `vi.ts` / `en.ts` copy.
- Displays a top `<StatStrip>` summarizing open findings by category, the existing 6-pair `finance.tax_risk_audit.period` cross-audit panel, error guards, and direct deep-links to inspect and fix each flagged document or proposal.
- Optional "Ask Ly" drawer trigger explains any deterministic finding on demand; works 100% with AI off.

## 3. Wave 70b: SME Costing & Profitability Hub ([`#8126`](https://github.com/DOS/Ludy/issues/8126))

### 3.1 Goal

SME owners need a fast, trustworthy view of which SKUs, customers, and sales channels make money or lose money each month, without exporting raw ledgers into spreadsheets. Wave 70b adds a dedicated Costing & Profitability hub at `/o/$slug/accounting/costing` backed by a bounded read-only query `finance.costing.profitability`.

### 3.2 Read-Only Query & Pure Domain: `finance.costing.profitability`

- **Scope and tenancy:** Scoped strictly to `(org_id, legal_entity_id)` under RLS and `ludy_kernel.ctx_le_scope()`, with cross-org DB isolation tests.
- **Ledger accuracy & money rules (pure domain in `modules/finance/src/domain/costing.ts`):**
  - Aggregates posted ledger entries strictly excluding `911%` closing entries and reversed/reversing entries so period revenue and COGS are never double-counted or zeroed out by closing runs.
  - Computes revenue, COGS, gross profit, gross margin %, loss-making flags, and month-over-month (MoM) margin delta across three dimensions: **SKU**, **Customer**, and **Channel**.
  - All monetary and percentage calculations use `NUMERIC` in SQL and `decimal.js` decimal strings in TypeScript, never JS `number`.
- **Performance:** Bounded SQL aggregation over existing indexed ledger tables with zero N+1 reads and zero migrations.

### 3.3 UI Surface: `/o/$slug/accounting/costing`

- Registered in Accounting navigation ([apps/app/src/lib/apps.ts](../../apps/app/src/lib/apps.ts) and shell navigation tests) with full `vi.ts` / `en.ts` copy.
- Top `<StatStrip>` showing period revenue, COGS, gross profit, and gross margin % (`tabular-nums`, VND decimal-string formatting).
- 3 dimension tabs (**SKU**, **Customer**, **Channel**) with clear loss-margin badges and MoM delta indicators.
- Formula-injection-safe CSV export (neutralizing leading `=`, `+`, `-`, `@`, tab, and CR characters) and an optional "Ask Ly to analyze margin" action opening the existing Ly Finance Drawer. Works 100% deterministically with AI off.

## 4. Wave 70c: Reversed & Voided Voucher Recovery Hub ([`#8127`](https://github.com/DOS/Ludy/issues/8127))

### 4.1 Goal

Because Ludy enforces strict ledger immutability (posted vouchers are reversed or voided rather than deleted or overwritten), bookkeepers occasionally void or reverse a voucher by mistake and want to recover its details into a fresh draft without re-typing every line. Wave 70c introduces a dedicated Reversed & Voided Voucher Recovery hub at `/o/$slug/accounting/recovery` backed by a bounded read-only query `finance.recovery.voided_list`.

### 4.2 Read-Only Query & Pure Domain: `finance.recovery.voided_list`

- **Scope and tenancy:** Scoped strictly to `(org_id, legal_entity_id)` under RLS and `ludy_kernel.ctx_le_scope()`, with cross-org DB isolation tests.
- **Bounded history (pure domain in `modules/finance/src/domain/voucher-recovery.ts`):**
  - Lists voided purchase/sales documents (`purchase_document_void`) and reversed cash/bank/journal vouchers within the last 90 days by default (configurable up to 365 days, strictly bounded by `LIMIT 200`).
  - Returns reversal/void audit metadata (who voided/reversed, timestamp, reason, original voucher number, and decimal-string amounts).
- **Strict immutability invariant:** Historical voided and reversed entries remain 100% immutable. Recovery never mutates or un-voids an existing ledger record.

### 4.3 UI Surface: `/o/$slug/accounting/recovery`

- Linked from the Accounting Workbench Utilities strip with full `vi.ts` / `en.ts` copy.
- Provides voucher-type filters, reversal audit metadata display, and a safe 1-click **"Recreate as new proposal"** action (using a safe `crypto.randomUUID` fallback for client idempotency keys) that either submits a fresh human-approval proposal through existing commands or opens the prefilled creation flow.
- Every recreated entry requires explicit human review and approval through `Runtime.execute()` before any ledger posting occurs. Works 100% deterministically with AI off.

## 5. Wave 70d: Form 01/TNDN & Complete 19-Report MISA SME Catalog ([`#8128`](https://github.com/DOS/Ludy/issues/8128))

### 5.1 Goal

Vietnamese SMEs frequently buy agricultural goods, handmade supplies, or small services from individuals without VAT invoices and must compile Circular 78/96 **Form 01/TNDN** (Bang ke thu mua hang hoa, dich vu mua vao khong co hoa don) to substantiate deductible corporate income tax expenses. Additionally, finishing the remaining three frequent MISA SME report entries brings Ludy's unified reports catalog ([apps/app/src/lib/finance-reports-catalog.ts](../../apps/app/src/lib/finance-reports-catalog.ts)) to the complete 19-report set.

### 5.2 Read-Only Query & Pure Domain: `finance.tax.form_01_tndn`

- **Scope and tenancy:** Scoped strictly to `(org_id, legal_entity_id)` under RLS and `ludy_kernel.ctx_le_scope()`, bounded by `LIMIT 500`, with cross-org DB isolation tests.
- **Calculation & CSV safety (pure domain in `modules/finance/src/domain/form-01-tndn.ts`):**
  - Selects non-voided `purchase_document` rows representing purchases without invoice / zero VAT for the chosen period.
  - Computes line and grand totals strictly with `decimal.js` decimal strings (never JS `number`).
  - Provides an Excel formula-injection-safe CSV builder.

### 5.3 UI Surface & Complete 19-Report Catalog

- **Dedicated route `/o/$slug/accounting/form-01-tndn`:** Period picker, Circular 78/96 compliant Form 01/TNDN table, print view, 1-click sanitized CSV export, and full `vi.ts` / `en.ts` copy.
- **Complete 19-report catalog in [apps/app/src/lib/finance-reports-catalog.ts](../../apps/app/src/lib/finance-reports-catalog.ts):** Adds the 3 remaining MISA SME frequent reports (with unit test coverage):
  1. `form_01_tndn` (Form 01/TNDN purchases without invoice, linking to `/o/$slug/accounting/form-01-tndn`).
  2. `account_detail_book` (Account detail book / So chi tiet tai khoan, deep-linking to `/o/$slug/ledger`).
  3. `stock_item_detail` (Stock item detail ledger / So chi tiet vat lieu, dung cu, san pham, hang hoa, deep-linking to `/o/$slug/stock`).
- Works 100% deterministically with AI off and requires zero SQL migrations.

## 6. Security, Tenancy, Money, Performance, and Accessibility

- **One write path and proposal-only posting:** Zero automatic ledger postings across all four slices. Waves 70a, 70b, and 70d are strictly read-only plus sanitized CSV export/print; Wave 70c recreates drafts strictly as fresh human-approval proposals or prefilled creation forms routed through `Runtime.execute()`, preserving 100% ledger immutability.
- **Zero shared-core or protected-path edits:** No migrations, no kernel-runtime edits, no auth/RLS guard edits, and no shared-core changes.
- **Tenancy:** Every new read query (`finance.risk_control.summary`, `finance.costing.profitability`, `finance.recovery.voided_list`, `finance.tax.form_01_tndn`) enforces `org_id`, RLS, and `legal_entity_id` (`ludy_kernel.ctx_le_scope()`), verified by cross-org DB tests.
- **Money:** All threshold comparisons (>= 20,000,000 VND), revenue/COGS/margin/MoM delta math, recovery amounts, and Form 01/TNDN totals use `NUMERIC` in SQL and `decimal.js` decimal strings in TypeScript, never JS `number`.
- **Performance:** All read queries run bounded queries (`LIMIT 200` on voucher recovery, `LIMIT 500` on Form 01/TNDN, bounded aggregates on risk control and costing) over existing indexed Finance tables with zero N+1 reads and zero hot-table DDL.
- **Accessibility:** All four routes use semantic controls, keyboard navigation, visible focus rings, `>= 12px` typography, `tabular-nums`, and `>= 44px` mobile tap targets.

## 7. Parallel Build Slices

Each slice is one issue, one worktree, and one PR targeting `dev`. All four slices have **zero SQL migrations** and **zero shared-core or protected-path edits**, so they can execute in parallel:

| Slice | Issue | Scope | Primary Files | Dependencies |
| --- | --- | --- | --- | --- |
| **Wave 70a** | [`#8125`](https://github.com/DOS/Ludy/issues/8125) | MISA-Style Risk Control Hub: read-only `finance.risk_control.summary` + `/o/$slug/accounting/risk-control` combining 6-pair `finance.tax_risk_audit.period` with duplicate supplier invoices, >= 20M VND missing MST/bank proof, and stale proposals (> 7 days) | `modules/finance/src/domain/risk-control.ts`, `modules/finance/src/`, `packages/kernel-contract/src/`, `apps/app/src/routes/`, `apps/app/src/lib/apps.ts` | None (parallel) |
| **Wave 70b** | [`#8126`](https://github.com/DOS/Ludy/issues/8126) | SME Costing & Profitability Hub: read-only `finance.costing.profitability` + `/o/$slug/accounting/costing` with SKU/Customer/Channel gross margin, loss flags, MoM delta (excluding `911%` and reversed entries), sanitized CSV export, and optional Ly margin analysis | `modules/finance/src/domain/costing.ts`, `modules/finance/src/`, `packages/kernel-contract/src/`, `apps/app/src/routes/`, `apps/app/src/lib/apps.ts` | None (parallel) |
| **Wave 70c** | [`#8127`](https://github.com/DOS/Ludy/issues/8127) | Reversed & Voided Voucher Recovery Hub: read-only `finance.recovery.voided_list` (90-365 days, `LIMIT 200`) + `/o/$slug/accounting/recovery` with reversal audit metadata, safe 1-click "Recreate as new proposal", and Workbench Utilities strip link | `modules/finance/src/domain/voucher-recovery.ts`, `modules/finance/src/`, `packages/kernel-contract/src/`, `apps/app/src/routes/` | None (parallel) |
| **Wave 70d** | [`#8128`](https://github.com/DOS/Ludy/issues/8128) | Form 01/TNDN & Complete 19-Report Catalog: read-only `finance.tax.form_01_tndn` (`LIMIT 500`) + `/o/$slug/accounting/form-01-tndn` (print + sanitized CSV) + 3 remaining reports (`form_01_tndn`, `account_detail_book`, `stock_item_detail`) in `finance-reports-catalog.ts` | `modules/finance/src/domain/form-01-tndn.ts`, `modules/finance/src/`, `packages/kernel-contract/src/`, `apps/app/src/routes/`, `apps/app/src/lib/finance-reports-catalog.ts` | None (parallel) |
