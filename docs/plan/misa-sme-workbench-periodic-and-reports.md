# Wave 69: MISA SME Accounting Workbench, Batch Periodic Operations, Unified Reports Hub & Prepaid/Fixed-Asset Split Views

> Owner approval: 2026-12-11 (Wave 69). Design only: no code, contract, or migration is changed in this document. Clean-room AGPL design that runs with `docker compose up` and zero DOS-only dependencies.

## 1. Problem, Inspiration, and OPC/SME Fit

Vietnamese one-person companies (OPCs), household businesses, and SMEs switching from or familiar with MISA ASP SME expect four daily and month-end accounting surfaces to be immediately discoverable and fast to operate: a single accounting workbench showing what needs attention right now plus 1-click voucher entry, a single monthly periodic operations runner instead of hunting across four separate closing tabs, one unified reports hub where every statutory and management report can be searched, pinned, and exported to Excel, and clear split views separating Prepaid Tools & Supplies (CCDC, TK 242) from Fixed Assets (TSCD, TK 211/213) with live KPI totals.

Wave 69 closes these MISA ASP SME discoverability and daily-workbench gaps cleanly on top of Ludy's existing Finance tables and commands:

- **Zero setup:** Every slice works immediately with existing tables, existing indexes, and sensible defaults for a single-person business.
- **Proposal-only bounded autonomy:** Every ledger posting remains strictly proposal-only with explicit human inspection and approval through `Runtime.execute()`. Batch periodic preparation prepares drafts/proposals only and never auto-posts without human sign-off.
- **Works 100% with AI off:** All four slices are 100% deterministic (pure SQL read models, pure `decimal.js` domain helpers, and deterministic UI workflows) with zero required model calls. **Ly** (the Tai chinh coworker, never called an "assistant" per `DESIGN.md` section 1.1) remains available as an optional coworker on the same screens through the AI budget meter when enabled.
- **Open-source self-hostable:** Runs with `docker compose up` and zero DOS-specific services or cloud lock-in.

### Product Scope Gate ([docs/product/scope.md](../product/scope.md))

- **Fit:** All four capabilities serve daily or monthly OPC/SME accounting workflows (triaging pending vouchers/approvals, running monthly depreciation/allocation/recurring/FX prep, finding and exporting Vietnamese statutory/management reports, and tracking CCDC TK 242 vs. TSCD TK 211/213 balances). Multi-entity consolidation, enterprise approval hierarchies, and autonomous unapproved posting stay out of scope.
- **Smallest useful slice:** One person can open Accounting Overview, Month-End Hub, Reports Hub, or Fixed Assets and use every feature immediately without configuring rules, templates, or new tables.
- **AI part named:** All four slices run deterministically with zero AI calls required; **Ly** (the Tai chinh coworker) integrates naturally on these surfaces by handing off pre-filled voucher drafts (`saveLyVoucherPrefill`), surfacing pending intake items in the workbench queue, and offering optional custom Excel template mapping (Wave 68b) from the Reports Hub under the AI budget meter.

### Zero-Migration, Zero-Shared-Core Parallel Execution

Wave 69 requires **zero new SQL migrations** and **zero shared-core edits**. All four vertical slices (Wave 69a, Wave 69b, Wave 69c, and Wave 69d) are independent and can be built, reviewed, and merged in parallel.

## 2. Wave 69a: MISA-Style Accounting Workbench

### 2.1 Goal

Today, [apps/app/src/routes/accounting-overview.tsx](../../apps/app/src/routes/accounting-overview.tsx) acts primarily as a high-level summary without giving the bookkeeper an immediate "what needs action today + start a voucher in one click" home screen. Wave 69a adds a MISA-familiar `AccountingWorkbench` directly on `accounting-overview.tsx` backed by a fast read-only summary query `finance.workbench.summary`.

### 2.2 Read-Only Query: `finance.workbench.summary`

- **Scope and tenancy:** Scoped strictly to `(org_id, legal_entity_id)` under RLS and `ludy_kernel.ctx_le_scope()`.
- **Payload:** Bounded aggregate counts and summary totals (decimal strings only, never JS `number`) for the 3 live pending queues:
  1. Pending intake / unposted document queue (items awaiting review or classification).
  2. Pending ledger/voucher approvals queue (drafts/proposals awaiting human sign-off).
  3. Unreconciled bank / overdue receivables-payables attention queue.
- **Performance:** Uses existing indexed Finance tables with bounded aggregate queries and zero N+1 reads.

### 2.3 UI Surface: `AccountingWorkbench` on `accounting-overview.tsx`

- **3 live pending-queue action cards:** Each card shows the live count, plain Vietnamese label, and direct 1-click navigation into the corresponding queue.
- **7 quick-action tiles:** Common SME voucher and daily tasks (cash receipt, cash payment, bank receipt, bank payment, sales invoice, purchase/expense voucher, and general journal / transfer) that pre-fill cash and bank vouchers cleanly via `saveLyVoucherPrefill` ([apps/app/src/lib/ly-action-prefill.ts](../../apps/app/src/lib/ly-action-prefill.ts)) before navigating to the target form for human review and submission via `Runtime.execute()`.
- **Utilities strip:** Compact strip linking to high-frequency accounting utilities (Chart of Accounts, Opening Balances, Period Close / Month-End Hub, Reports Hub, and Tax/e-Invoice workspace).
- **Accessibility & layout:** Follows `DESIGN.md` card/grid rhythm, `tabular-nums`, `>= 12px` text, keyboard focusability, and `>= 44px` tap targets on mobile.

## 3. Wave 69b: Unified Batch Periodic Operations Runner

### 3.1 Goal

At month-end, Vietnamese SME bookkeepers perform four predictable periodic checks in sequence: fixed-asset depreciation (TK 214), prepaid tool/expense allocation (TK 242), recurring monthly expenses, and bank/FX revaluation review. Navigating four separate screens makes it easy to miss a step. Wave 69b introduces a unified read-only checklist query `finance.periodic.checklist` and a `PeriodicOperationsPanel` on [apps/app/src/routes/month-end-hub.tsx](../../apps/app/src/routes/month-end-hub.tsx).

### 3.2 Read-Only Query: `finance.periodic.checklist`

- **Parameters:** `legalEntityId` and target accounting period (`YYYY-MM`), scoped strictly to `(org_id, legal_entity_id)` under RLS and `ludy_kernel.ctx_le_scope()`.
- **4-step monthly checklist status:**
  1. **TK 214 Fixed-Asset Depreciation:** Active depreciable fixed assets count, estimated period depreciation total (decimal string via `decimal.js`), and whether the period's depreciation batch is pending, drafted, or posted.
  2. **TK 242 Prepaid Tool Allocation (CCDC / Chi phi tra truoc):** Active prepaid schedules count, estimated period allocation total (decimal string), and current period status.
  3. **Recurring Expenses:** Due recurring expense templates/schedules for the selected month and their draft/posted state.
  4. **Bank & FX Review:** Unreconciled bank statement lines and foreign-currency balance revaluation readiness for the period.

### 3.3 UI Surface: `PeriodicOperationsPanel` on `month-end-hub.tsx`

- Displays the 4 steps in a clear ordered checklist with status badges (`Pending`, `Draft ready`, `Posted`, `Nothing due`), exact `tabular-nums` VND amounts, and drill-down links to each underlying register.
- **1-click proposal-only batch preparation:** Lets the user prepare pending period proposals/drafts in one action. **Strict safety invariant:** preparation only creates human-reviewable proposals/drafts through existing commands; every resulting ledger posting still requires explicit human inspection and approval through `Runtime.execute()`.
- Works 100% deterministically with AI off and requires zero new SQL tables or migrations.

## 4. Wave 69c: Unified SME Accounting Reports Hub

### 4.1 Goal

Ludy already exposes statutory Vietnamese accounting ledgers, tax schedules, AR/AP aging, cash/bank books, and financial statements, but users have to remember which sub-route holds each report. Wave 69c adds a dedicated Unified SME Accounting Reports Hub at `/o/$slug/accounting/reports` plus a `FrequentReportsCard` component so bookkeepers can find, favorite, and export any report in seconds.

### 4.2 Report Catalog: 14 Real Vietnamese SME Reports Across 4 MISA-Familiar Groups

All 14 entries map strictly to real, live Ludy reports and exports (no placeholder or dead links), organized into 4 MISA-familiar groups:

1. **Tong hop & Bao cao tai chinh (General Ledger & Financial Statements):** Trial Balance (Bang can doi tai khoan), General Journal (So nhat ky chung), General Ledger (So cai tai khoan), Balance Sheet (Bang can doi ke toan / Bao cao tinh hinh tai chinh), Income Statement (Bao cao ket qua hoat dong kinh doanh).
2. **Tien mat & Ngan hang (Cash & Bank):** Cash Book (So quy tien mat), Bank Deposit Book (So tien gui ngan hang), Cash Flow Summary (Luu chuyen tien te / Dong tien).
3. **Cong no & Hoa don (AR/AP & Invoices):** Accounts Receivable Aging (Cong no phai thu), Accounts Payable Aging (Cong no phai tra), Sales & Purchase Invoice Register (Bang ke hoa don ban ra / mua vao).
4. **Thue, Tai san & Chi phi (Tax, Assets & Expenses):** VAT Return & Schedules (To khai & bang ke thue GTGT), Fixed Assets & Prepaid Tools Register (Bang khau hao TSCD & phan bo CCDC), Expense Summary by Category/Account (Tong hop chi phi).

### 4.3 Search, Org-Scoped Pinned Favorites & Exports

- **Diacritic-insensitive Vietnamese search:** Instant client-side filtering matching Vietnamese with or without diacritics, report codes/accounts (for example `so quy`, `cong no`, `242`, `gtgt`, `bctc`), and English keywords.
- **Org-scoped pinned favorites (`FrequentReportsCard`):** Users can pin/unpin frequently used reports stored cleanly per org (client-scoped by `org_id` / slug, zero new SQL migrations) and surface them in `FrequentReportsCard` both at the top of `/o/$slug/accounting/reports` and from the Accounting Overview.
- **Direct Excel export + custom template export:** Each exportable report card offers direct 1-click Excel export alongside opening the existing custom Excel template export drawer (`ExportTemplateDrawer`, Wave 66c/68b) where applicable.

## 5. Wave 69d: Prepaid Tools (TK 242) & Fixed Assets (TK 211/213) Split Views & KPI Totals

### 5.1 Goal

Under Vietnamese accounting standards (TT200 / TT133 / TT99), bookkeepers track Tangible/Intangible Fixed Assets (TSCD, TK 211/213, depreciated via TK 214) separately from Prepaid Tools & Supplies (CCDC / Chi phi tra truoc, TK 242). Showing both mixed together without split tabs or live totals makes monthly reconciliation slow. Wave 69d upgrades [apps/app/src/routes/fixed-assets.tsx](../../apps/app/src/routes/fixed-assets.tsx) with clean split views, exact `decimal.js` KPI totals, kind-aware creation, and a prominent unregistered asset intake banner.

### 5.2 Pure `decimal.js` Summary Helper: `fixed-assets-summary.ts`

- Pure, erasable-TypeScript helper computing totals strictly with `decimal.js` (`@ludy/l10n-vn` money helpers, never JS `number` arithmetic):
  - Total original cost (`nguyen gia` / `gia tri ban dau`).
  - Accumulated depreciation / allocation (`hao mon / da phan bo luy ke`).
  - Remaining net book value (`gia tri con lai`).
  - Monthly depreciation / allocation charge (`muc khau hao / phan bo thang`).
- Computes totals accurately for each tab filter (`All`, `TSCD - TK 211/213`, `CCDC - TK 242`).

### 5.3 UI Upgrades on `fixed-assets.tsx`

- **3-tab filter:** `Tat ca` (All), `TSCD (TK 211/213)` (Fixed Assets), and `CCDC / Tra truoc (TK 242)` (Prepaid Tools & Supplies), with live item counts per tab.
- **4-card `<StatStrip>`:** Displays Original Cost, Accumulated Depreciation/Allocation, Remaining Net Value, and Monthly Charge (`tabular-nums`, VND decimal-string formatting) updating live for the selected tab.
- **Kind-aware `+ Ghi tang`:** Clicking `+ Ghi tang` while on the `TSCD (TK 211/213)` or `CCDC (TK 242)` tab pre-selects the matching asset kind and default accounting accounts so the user does not have to switch dropdowns manually; saving still runs through the existing human-confirmed `Runtime.execute()` command.
- **Prominent unregistered asset intake banner:** Highlights posted purchase invoices / intake items flagged as potential fixed assets or prepaid tools that have not yet been registered on the asset/CCDC ledger, with a 1-click link to register them cleanly.

## 6. Security, Tenancy, Money, Performance, and Accessibility

- **One write path and proposal-only posting:** Zero automatic ledger postings. Wave 69a pre-fills forms only (`saveLyVoucherPrefill`); Wave 69b prepares human-reviewable proposals only; Wave 69c is read-only plus export/client-pinned favorites; Wave 69d uses existing human-submitted asset registration commands through `Runtime.execute()`.
- **Tenancy:** Every new read query (`finance.workbench.summary`, `finance.periodic.checklist`) enforces `org_id`, RLS, and `legal_entity_id` (`ludy_kernel.ctx_le_scope()`). Org-scoped report favorites key strictly by org scope so favorites never leak across orgs.
- **Money:** All KPI aggregations (`fixed-assets-summary.ts`), workbench queue totals, and periodic depreciation/allocation estimates use `NUMERIC` in SQL and `decimal.js` decimal strings in TypeScript, never JS `number`.
- **Performance:** All read queries run bounded aggregates on existing indexed Finance tables with zero N+1 reads and zero hot-table DDL. Report search runs instantaneously in memory over the 14-item static catalog.
- **Accessibility:** All new surfaces (`AccountingWorkbench`, `PeriodicOperationsPanel`, `/o/$slug/accounting/reports`, `FrequentReportsCard`, 3-tab filter and `<StatStrip>` on `fixed-assets.tsx`) use semantic controls, keyboard navigation, visible focus rings, `>= 12px` typography, `tabular-nums`, and `>= 44px` mobile tap targets.

## 7. Parallel Build Slices

Each slice is one issue, one worktree, and one PR targeting `dev`. All four slices have **zero SQL migrations** and **zero shared-core edits**, so they can execute in parallel:

| Slice | Scope | Primary Files | Dependencies |
| --- | --- | --- | --- |
| **Wave 69a** | MISA-Style Accounting Workbench: read-only `finance.workbench.summary` + `AccountingWorkbench` on `accounting-overview.tsx` (3 live pending-queue action cards, 7 quick-action tiles pre-filling cash/bank vouchers via `saveLyVoucherPrefill`, utilities strip) | `modules/finance/src/`, `packages/kernel-contract/src/`, `apps/app/src/routes/accounting-overview.tsx`, `apps/app/src/components/` | None (parallel) |
| **Wave 69b** | Unified Batch Periodic Operations Runner: read-only `finance.periodic.checklist` + `PeriodicOperationsPanel` on `month-end-hub.tsx` (4-step monthly checklist for TK 214 depreciation, TK 242 prepaid allocation, recurring expenses, bank/FX review + 1-click proposal-only batch preparation) | `modules/finance/src/`, `packages/kernel-contract/src/`, `apps/app/src/routes/month-end-hub.tsx`, `apps/app/src/components/` | None (parallel) |
| **Wave 69c** | Unified SME Accounting Reports Hub: `/o/$slug/accounting/reports` + `FrequentReportsCard` (14 real Vietnamese SME reports across 4 MISA-familiar groups, diacritic-insensitive Vietnamese search, org-scoped pinned favorites, direct Excel export + custom template export) | `apps/app/src/routes/`, `apps/app/src/components/`, `apps/app/src/router.tsx` | None (parallel) |
| **Wave 69d** | Prepaid Tools (TK 242) & Fixed Assets (TK 211/213) Split Views & KPI Totals: `fixed-assets-summary.ts` using `decimal.js`, 3-tab filter on `fixed-assets.tsx` with 4-card `<StatStrip>`, kind-aware `+ Ghi tang`, and prominent unregistered asset intake banner | `apps/app/src/lib/fixed-assets-summary.ts`, `apps/app/src/routes/fixed-assets.tsx` | None (parallel) |
