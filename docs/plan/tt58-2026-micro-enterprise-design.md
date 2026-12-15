# Circular 58/2026/TT-BTC Micro-Enterprise Accounting Preset: Technical Design

- **Issue:** `#8461` (Icebox research / technical design; **not approved for implementation** until owner Go/No-Go)
- **Line:** `line:accounting`
- **Status:** Technical Design & Fit/Gap Analysis (docs-only; zero runtime code, zero migrations)
- **Related issues & docs:**
  - `#2520` (primary-text & accountant confirmation for stock, cost, household, and regime rules; see [accounting-rules-research-2026-11-18.md](accounting-rules-research-2026-11-18.md))
  - `#5283` (annual close checklist, closed / `ready-for-prod`, implemented in `modules/finance/src/year-end.ts`)
  - `#61` (pilot partner accountant review and golden fixtures)
  - `#1403`, `#5187`, `#5310` (TT133 / TT99 books regime and switchback)
  - `#2517`, `#2518` (Circular 152 household business view-over-TT133 pattern)
- **Public sources:**
  - Official Gazette: `https://congbao.chinhphu.vn/van-ban/thong-tu-so-58-2026-tt-btc-469663.htm`
  - Ministry of Finance overview: `https://mof.gov.vn/tin-tuc-tai-chinh/tin-chinh-sach-tai-chinh/quy-dinh-moi-ve-che-do-ke-toan-cho-doanh-nghiep-sieu-nho`
  - Competitive reference (MISA ASP R93, 9 Dec 2026): `https://helpasp.misa.vn/accounting/cac-tinh-nang-moi-theo-tung-phien-ban/`

---

## 1. Executive Fit/Gap Matrix

### 1.1 Regulatory Summary (Circular 58/2026/TT-BTC)

Circular 58/2026/TT-BTC governs accounting for qualifying micro-enterprises in Vietnam for **fiscal years beginning on or after 2026-07-01**, replacing Circular 132/2018/TT-BTC. Key product-relevant facts (pending two-pass primary-text verification of the signed Cong bao scan in Section 4 before any filing-ready claim):

1. **Optional regime, never mandatory:** Qualifying micro-enterprises (defined by Decree 80/2021/ND-CP labor, revenue, and capital thresholds) may instead elect the applicable SME accounting regime (Circular 133/2016/TT-BTC or Circular 99/2025/TT-BTC) consistently for their fiscal year. Existing TT133 or TT99 users do not need to switch.
2. **Four tax-method groups drive books and statements:** Circular 58 organizes micro-enterprises by their VAT method (deduction vs percentage-on-revenue) and CIT method (taxable income vs percentage-on-revenue), prescribing simplified ledgers (`S1-DNSN` through `S3b-DNSN`) per group.
3. **Conditional financial statements:** Annual financial statements `B01-DNSN` (Statement of Financial Position) and `B02-DNSN` (Income Statement) are required **only** for micro-enterprises paying CIT on taxable income (`cit_method = 'income'`). Micro-enterprises paying CIT as a percentage of revenue (`cit_method = 'percentage'`) are exempt from preparing and filing `B01-DNSN` and `B02-DNSN`.
4. **Filing deadline and governance:** Annual financial statements (where required) are due within **90 days** after fiscal year end (Art. 10(1), to be re-verified against the signed scan). No chief accountant is required. Household businesses may also opt into Circular 58, though Ludy already serves households via Circular 152/2025/TT-BTC.

### 1.2 Fit/Gap Matrix: Circular 58/2026 vs Ludy's Existing Capabilities

| Dimension | Circular 58/2026/TT-BTC (Micro-Enterprise) | Ludy Today (TT133 / TT99 + Circular 152 Household) | Gap & Product Assessment |
|---|---|---|---|
| **Target entity** | Qualifying micro-enterprises (Decree 80/2021) for FY starting `>= 2026-07-01`. Optional vs SME regime. | Companies default to TT133 (optional switch to TT99 from FY start via `finance.books.set_regime`). Households use Circular 152 views over TT133. | **Medium demand fit:** aligns with Ludy's OPC/SME positioning, especially solo LLCs that want simpler micro-enterprise books/reports without a chief accountant. |
| **Chart of accounts & ledger engine** | Simplified accounting; micro-enterprises on CIT-by-income may still use a simplified chart or keep double-entry books; CIT-by-percentage needs only single-entry style tax books. | Full TT133 double-entry ledger (`ludy_finance.account`, `journal_entry`, `journal_line`) powers invoices, bank feeds, stock, payroll, marketplace, VAT, and period locks. | **Zero ledger gap if modeled as a view:** mirroring `household*.ts` keeps TT133 as the internal engine and projects TT58 books/statements deterministically. |
| **4 VAT/CIT tax-method groups** | Group 1: VAT deduction + CIT income; Group 2: VAT `%` + CIT income; Group 3: VAT deduction + CIT `%`; Group 4: VAT `%` + CIT `%`. | Companies have `legal_entity_books` (`tt133` or `tt99`) and VAT filing period, but no dated `(vat_method, cit_method)` micro-enterprise profile. | **Gap (Slice 1):** requires a dated `ludy_finance.micro_enterprise_profile` table and opt-in Settings card. |
| **Financial statements (`B01-DNSN`, `B02-DNSN`)** | Required only for Groups 1 and 2 (`cit_method = 'income'`); exempt for Groups 3 and 4 (`cit_method = 'percentage'`). Due within 90 days of FY end. | TT133 (`B01a-DNN`, `B02-DNN`, `B03-DNN`, `B09-DNN`) and TT99 (`B01-DN`, `B02-DN`) in `modules/finance/src/domain/tt133-reports.ts` and `tt99-reports.ts`. | **Gap (Slice 2):** needs `domain/tt58-reports.ts` with `B01-DNSN`/`B02-DNSN` mappings gated on `cit_method = 'income'`, plus Excel export (draft-watermarked until `#61`). |
| **Simplified books (`S1-DNSN`..`S3b-DNSN`)** | Group-specific revenue, expense, tax, salary, and inventory books (`S1-DNSN` to `S3b-DNSN`). | Standard TT133/TT99 journals and ledgers (`ledger-reports.ts`), plus Circular 152 household books (`S1a`, `S2a`..`S2e`, `S3a` in `household-books.ts`, `household-s2*.ts`). | **Gap (Slice 3):** needs pure TT58 book projections and Excel exports mirroring the `household-s2*.ts` pattern. |
| **Tax returns & CIT estimate** | VAT (deduction `01/GTGT` or direct `%`), CIT (income `03/TNDN` or `%` on revenue). | `01/GTGT` XML (`vat-01gtgt-xml.ts`), `cit-estimate.ts` (assumes CIT on taxable income for all companies), `owner-tax-brief.ts`. | **Partial gap (Slice 3):** `cit-estimate.ts` and `owner-tax-brief.ts` must recognize `cit_method = 'percentage'` so they do not miscalculate CIT on profit for Groups 3 and 4. |
| **HTKK XML filing export** | Legacy TT132 used HTKK form `686`; official GDT XSD for Circular 58/2026 not yet confirmed. | TT133 form `683` XML (`statements-htkk-xml.ts`); TT99 XML explicitly refused with Excel fallback (`statements-htkk.ts`). | **Deferred (Slice 4):** follow TT99 precedent; ship Excel first and defer XML until GDT publishes official TT58 XSD + `#61` golden XML. |
| **Year-end close checklist (`#5283`)** | 90-day filing for Groups 1 and 2; BCTC exempt for Groups 3 and 4; no chief accountant sign-off required. | `modules/finance/src/year-end.ts` (`#5283`, closed / `ready-for-prod`) checks closing entries, period locks, depreciation, stock count, and tax calendar obligations for TT133, TT99, and households. | **Small additive gap (Slice 3):** reuse `#5283`; only add profile-aware exemption for BCTC obligation when `cit_method = 'percentage'`. |

### 1.3 Scope Separation from `#2520` and `#5283`

- **Separation from `#2520` (Primary-Text & Accountant Validation):** `#2520` is an open `owner-action` issue for `#61` (pilot partner accountant) to validate stock, cost, household, and regime rules against primary texts. Its C1/C4 notes in [accounting-rules-research-2026-11-18.md](accounting-rules-research-2026-11-18.md) already recorded high-level facts about Circular 58/2026 (effective 2026-07-01, replaces TT132, `S1-DNSN`..`S3b-DNSN`, optional vs SME regime). `#8461` does **not** duplicate `#2520`; it evaluates product architecture, quantifies codebase impact, and defines the exact Circular 58 line-item and golden-fixture checklist that `#61` must confirm before any TT58 output drops its Draft/Preview watermark.
- **Separation from `#5283` (Annual Close Checklist):** `#5283` is already implemented, closed, and marked `ready-for-prod` (`modules/finance/src/year-end.ts` and `modules/finance/src/domain/year-end.ts`). `#8461` does not rebuild annual close; if TT58 is approved, Slice 3 adds a small profile-aware branch so `cit_method = 'percentage'` entities see BCTC marked "Not applicable (Circular 58)" instead of an open filing task.

### 1.4 OPC/SME Scope & AI-First Gate Check

- **Fit:** Serves monthly bookkeeping and annual reporting for solo LLCs and micro-SMEs in Vietnam without requiring an external chief accountant.
- **Smallest slice:** Default onboarding remains TT133 with zero extra setup; TT58 is an explicit opt-in profile in Settings.
- **AI part named:** Deterministic code computes every figure in `B01-DNSN`, `B02-DNSN`, and `S1-DNSN`..`S3b-DNSN`, and evaluates group exemptions. The accounting coworker (`Ly`) only explains unmapped accounts or open year-end items (metered via `AI_FEATURES`, following the no-figure/no-date validator of `#4407`/`#5283`). Core functionality works identically with AI off, and a human approves all exports and filings.
- **Qualitative effort & demand:**
  - **If built as a 3rd accounting regime (`'tt58'` in `ludy_finance.chart`):** **High effort / High risk** (requires modifying ~95+ files across DB triggers, HR payroll, fixed assets, stock, AI prompts, and UI). Not recommended.
  - **If built as a View-Over-TT133 preset (recommended below):** **Low-to-Medium effort / Low risk** (4 isolated vertical slices, zero changes to the posting engine or TT133/TT99 branches).

---

## 2. Exhaustive `regime` Branch Inventory (Verified Against `origin/dev`)

An audit of `origin/dev` shows that the binary accounting regime union (`'tt133' | 'tt99'`) is deeply embedded across **8 architectural layers** (~95+ non-test source files, with ~35+ explicit binary branching sites). Treating Circular 58 as a third value in `ludy_finance.chart.regime` would force invasive changes across every layer below.

### 2.1 Database & Migrations (`supabase/migrations/`)

| Object / Function | Migration(s) | Current `regime` Assumption |
|---|---|---|
| `ludy_finance.chart` | `20261103020000_crove_finance_books_regime.sql` | `CHECK (regime IN ('tt133', 'tt99'))`; seeds `('tt133', '2026.1')` and `('tt99', '2026.1')`; `chart_account_not_tt133_2026` check constraint. |
| `ludy_finance.legal_entity_books` | `20261103020000_crove_finance_books_regime.sql` | FK to `ludy_finance.chart (regime, version)`. Absence of row defaults everywhere to `('tt133', '2026.1')`. |
| `ludy_finance.fixed_asset` | `20270403080000_ludy_finance_books_switch.sql` | Adds `regime text NOT NULL DEFAULT 'tt133'` and `chart_version text NOT NULL DEFAULT '2026.1'` to pin the chart used at asset registration. |
| `ludy_finance.check_account_ref()` | `20261019150100_*`, `20261103020000_*`, `20270403010000_ludy_finance_books_opening_rule.sql` | Trigger on `journal_line`; looks up `legal_entity_books` and branches on `(v_regime, v_version) <> ('tt133', '2026.1')`. |
| `ludy_finance.legal_entity_books_guard()` | `20270403010000_ludy_finance_books_opening_rule.sql` | Trigger guarding `legal_entity_books` mutations against posted entries; defaults `v_regime := 'tt133'`. |
| `ludy_finance.set_books_regime()`, `revert_books_regime()`, `cancel_books_regime()` | `20270403080000_*`, `20270403140000_*`, `20270417090000_*`, `20270418010000_ludy_finance_books_switchback_tt133.sql` | Hardcoded binary transitions (`tt133 -> tt99` and `tt99 -> tt133`) with advisory locks, fiscal-year-start validation, pending-proposal checks, and 1-year minimum period enforcement (TT99 Art. 31(3)). |
| Sub-account, bank rule, and purchase line rules | `20261019060000_*`, `20261020080000_*`, `20261102000000_*`, `20270403040000_*`, `20270405240000_*` | Validate account references against TT133 / TT99 chart rules and period locks. |

### 2.2 Shared Packages (`packages/db`, `packages/kernel`, `packages/kernel-contract`, `packages/l10n-vn`, `packages/agent`)

| Package | Files Verified on `origin/dev` | Current `regime` Assumption |
|---|---|---|
| `packages/db` | `src/schema.ts`, `src/generated/database.ts` | `export const BOOKS_REGIMES = ['tt133', 'tt99'] as const;` typed into `ChartTable` and `LegalEntityBooksTable`. |
| `packages/kernel` | `src/legal-entities.ts`, `src/tax-code.ts`, `src/offboarding.ts` | Advisory-lock ordering serialized with `set_books_regime`; offboarding export includes `ludy_finance.legal_entity_books`. |
| `packages/kernel-contract` | `src/schemas.ts`, `cash-count.ts`, `finance-costing.ts`, `finance-expense-budgets.ts`, `finance-expense-variance.ts`, `finance-fx-revaluation.ts`, `finance-month-end.ts`, `finance-quarter-summary.ts`, `hr-bhxh-pack.ts`, `hr-bhxh-reconcile.ts`, `hr-gl-reconcile.ts`, `hr-payroll.ts`, `hr-stage16.ts`, `hr-stage24-filing-pack.ts`, `stock.ts` | Zod schemas enumerate `z.enum(['tt133', 'tt99'])` (or `zBooksRegimeCode`, `PAYROLL_REGIMES`, `HR_BHXH_PACK_REGIMES`) across 15 contract files. |
| `packages/l10n-vn` | `src/accounting.ts`, `src/bank-line-accounts.ts`, `src/payroll/posting.ts`, `src/payroll/contractor.ts` | Hardcoded TT133 vs TT99 account maps (e.g., `6421/6422` vs `641/642`, `3385` vs `3386` for unemployment insurance, `511` vs `521` sales deductions). |
| `packages/agent` | `src/budget-alert.ts`, `src/hr-bhxh-reconcile.ts`, `src/hr-payroll-gl-reconcile.ts`, `src/month-end-summary.ts`, `src/owner-tax-brief.ts`, `src/tax-risk-explanation-draft.ts` | Typed `regime: 'tt133' | 'tt99'` in coworker prompt fact builders and validators. |

### 2.3 Finance Module (`modules/finance/`)

| Sub-area | Files Verified on `origin/dev` | Current `regime` / Pattern Details |
|---|---|---|
| **Books regime & switch** | `src/books-regime.ts`, `src/books.ts`, `src/accounts.ts`, `src/purchase-regime.ts`, `src/domain/books-switch.ts` | Binary TT133 <-> TT99 switch commands, account lookups, and purchase posting validation. |
| **Financial statements & HTKK** | `src/statements.ts`, `src/statements-regime.ts`, `src/statements-export.ts`, `src/statements-htkk.ts`, `src/domain/tt133-reports.ts`, `src/domain/tt99-reports.ts`, `src/domain/b03-cash-flow.ts`, `src/domain/statements-htkk-xml.ts`, `src/domain/ledger-reports.ts`, `src/domain/year-closing.ts` | `b01For(regime)` and `b02LinesFor(regime)` branch `regime === 'tt99' ? ... : TT133`. B03/B09 and HTKK form `683` XML run only for `'tt133'`; `'tt99'` or `mixedCharts` refuses XML with Excel guidance. |
| **Tax brief, risk audit & CIT** | `src/owner-tax-brief.ts` & `domain/owner-tax-brief.ts`, `src/tax-risk-audit.ts` & `domain/tax-risk-audit.ts`, `src/cit-estimate.ts` & `domain/cit-proposal.ts` | `tax-risk-audit.ts` branches on `tt99` vs `tt133` for `641%` vs `6421%`, `521%` sales deductions, and `1381` waiting shortages (`closeCheckApplies`). `owner-tax-brief.ts` carries `audit.regime`. `cit-estimate.ts` computes profit-based CIT from classes 5-8 without `821` and rejects only `household` (`CIT_NOT_FOR_COMPANY`). |
| **Subledgers & operations** | `src/bank-account-rules.ts`, `src/bank-account-suggest.ts`, `src/cash-count.ts`, `src/cash-voucher.ts`, `src/costing.ts` & `domain/costing.ts`, `src/expense-variance.ts` & `domain/expense-variance.ts`, `src/domain/expense-budgets.ts`, `src/extract.ts`, `src/fx-revaluation.ts` & `domain/fx-revaluation.ts`, `src/domain/fct.ts`, `src/domain/home-money.ts`, `src/domain/overview.ts`, `src/journal-voucher.ts`, `src/ledger-reports.ts`, `src/marketplace-balance.ts`, `src/marketplace-fee-clearing-record.ts`, `src/marketplace-posting-map.ts`, `src/marketplace-settlement-vat.ts`, `src/marketplace-worklist.ts`, `src/payroll-posting.ts`, `src/quarter-summary.ts` & `domain/quarter-summary.ts`, `src/queries.ts`, `src/domain/stock-close-check.ts`, `src/unusual-entries.ts` | Every posting, suggestion, FX revaluation (`tt99_direct` vs `tt133`), marketplace fee clearing (`641` vs `6421`), and budget/variance view branches strictly on `tt133` vs `tt99`. |
| **Household (View-Over-TT133 precedent)** | `src/household.ts`, `src/household-books.ts`, `src/household-s2a.ts`..`household-s2e.ts`, `src/household-export.ts`, `src/household-annual.ts`, `src/household-calendar.ts`, `src/household-return.ts`, `src/household-qtt.ts`, `src/domain/household-*.ts` | Proven pattern in production: households keep TT133 books underneath; a dated `household_profile` selects which Circular 152 books apply; pure domain functions project ledger/sales data into simplified books without touching `ludy_finance.chart`. |

### 2.4 HR Module, Kernel API, and Web App (`modules/hr`, `apps/kernel`, `apps/app`)

| Layer | Files Verified on `origin/dev` | Current `regime` Assumption |
|---|---|---|
| `modules/hr` | `src/payroll-posting.ts`, `src/contractor-posting.ts`, `src/bhxh-fund-pack.ts`, `src/bhxh-fund-reconcile.ts`, `src/bhxh-fund-xlsx.ts`, `src/department-cost.ts`, `src/filing-pack.ts`, `src/filing-pack-xlsx.ts`, `src/payroll-gl-reconcile.ts` | Resolves entity regime as `'tt99' ? 'tt99' : 'tt133'` to pick expense accounts (`641`/`642` vs `6421`/`6422`) and BHXH unemployment liability (`3386` vs `3385`). |
| `apps/kernel` | `src/finance-expense-variance-ai.ts`, `test/org-purge-coverage.ts` | Maps `6421 -> 641` / `6422 -> 642` under `'tt133'` for AI variance explanations; enforces purge/retention coverage for `legal_entity_books` and `household_profile`. |
| `apps/app` | `src/lib/books-regime.ts`, `src/lib/decimal.ts`, `src/lib/finance-budgets.ts`, `src/lib/fx-revaluation-voucher.ts`, `src/routes/books-regime.tsx`, `src/routes/finance-budgets.tsx`, `src/routes/ledger.tsx`, `src/routes/month-end-hub.tsx`, `src/components/cash-count-card.tsx`, `src/components/fx-revaluation-card.tsx`, `src/components/hr-bhxh-fund-pack-card.tsx`, `src/components/hr-bhxh-fund-reconcile-panel.tsx`, `src/components/hr-payroll-gl-reconcile-panel.tsx`, `src/i18n/messages/vi.ts`, `src/i18n/messages/en.ts` | UI copy, account badges, sales deduction previews, FX voucher builders, and regime switcher all assume binary `tt133` / `tt99`. |

---

## 3. Recommended Architecture: View-Over-TT133 Pattern

Mirroring Ludy's proven Circular 152 household architecture (`modules/finance/src/household*.ts`), Ludy should **not** add `'tt58'` to `ludy_finance.chart` or `ludy_finance.legal_entity_books`. Instead, Circular 58/2026 should be implemented as a **dated micro-enterprise profile and deterministic reporting view over the existing TT133 ledger**.

### 3.1 Single Internal Ledger Engine (Zero Churn)

- Every company entity continues to post double-entry journal lines into `ludy_finance.account` (TT133 `2026.1`).
- Invoices, e-invoice extraction, bank feeds, stock costing, payroll posting, marketplace fee clearing, VAT ledgers, fixed assets, opening balances, and period locks operate unchanged with **zero modifications** to the ~35+ binary `tt133`/`tt99` branches.
- Entities on TT99 cannot enable the TT58 preset while TT99 is active; the Settings UI explains that TT58 is an optional micro-enterprise preset over TT133 books (an entity on TT99 must either keep TT99 or schedule a fiscal-year switchback to TT133 first).

### 3.2 Dated `ludy_finance.micro_enterprise_profile` Table

Add one append-only, tenant-scoped table modeled directly on `ludy_finance.household_profile`:

```sql
-- Conceptual schema only (no migration created in this docs-only PR)
CREATE TABLE ludy_finance.micro_enterprise_profile (
  org_id           uuid NOT NULL,
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL,
  effective_from   date NOT NULL,        -- Must be >= 2026-07-01 and first day of a fiscal year
  enabled          boolean NOT NULL,     -- true = active TT58 preset; false = opt back out to standard TT133
  vat_method       text NOT NULL CHECK (vat_method IN ('deduction', 'percentage')),
  cit_method       text NOT NULL CHECK (cit_method IN ('income', 'percentage')),
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legal_entity_id, effective_from),
  FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id)
);
```

Key invariants:
- **Tenancy & RLS:** `PRIMARY KEY (org_id, id)`, `ludy_kernel.apply_tenant_rls('ludy_finance.micro_enterprise_profile')`, and restrictive `le_scope` policy matching `legal_entity_books` and `household_profile`.
- **Append-only immutability:** Profiles are never edited in place. Changing `(vat_method, cit_method)` or opting out (`enabled = false`) inserts a new row with a later `effective_from` (refused inside any locked period or mid-fiscal-year), so closed years always render under the exact profile in force at year end.
- **One write path:** Mutations go exclusively through `Runtime.execute()` (`finance.tt58.profile_set`, owner/admin, R1, audited).
- **Entity kind guard:** Refused for `kind = 'household'` in v1 (households already use Circular 152 via `household_profile`).

### 3.3 Pure Deterministic Views & Watermark Gate

Create pure, side-effect-free domain modules using `decimal.js` (`@ludy/l10n-vn` money helpers):

1. **`modules/finance/src/domain/tt58-reports.ts`:**
   - `buildB01Dnsn(trialBalance, priorTrialBalance)` and `buildB02Dnsn(periodEntries, priorEntries)`: map TT133 account balances/movements into Circular 58 `B01-DNSN` and `B02-DNSN` line structures.
   - **Strict `cit_method` gating:** When the active profile has `cit_method = 'percentage'`, the query returns `{ exempt: true, reason: 'TT58_CIT_PERCENTAGE_EXEMPT' }` instead of generating unnecessary financial statements.
   - **Unmapped balance surfacing:** Any non-zero TT133 balance not mapped by a `B01-DNSN` or `B02-DNSN` line is surfaced in `unmappedCount` / `unmappedAccounts` (matching `tt133-reports.ts` and `tt99-reports.ts`), never silently dropped.
2. **Simplified books (`S1-DNSN`..`S3b-DNSN`):**
   - Pure builders reading posted TT133 journal lines, sales/purchase documents, payroll summaries, and stock movements, filtered by the profile's `(vat_method, cit_method)` applicability matrix.
3. **Explicit Draft/Preview watermark until `#61` sign-off:**
   - Every UI panel and Excel export carries a prominent `DRAFT / PREVIEW - Pending Accountant Verification (#61)` banner and sheet header until the primary-text audit and golden fixtures in Section 4 are signed off.

### 3.4 Onboarding, Defaults, and Historical Comparability

- **Default stays TT133:** New workspaces and legal entities continue onboarding onto TT133 with zero extra prompts (preserving the smallest slice).
- **Opt-in via Settings:** Owners/admins of eligible micro-enterprises opt in from Accounting Settings by confirming eligibility, effective fiscal year (`>= 2026-07-01`), `vat_method`, and `cit_method`.
- **Never auto-switch:** Ludy never automatically enables TT58 based on revenue or headcount, and never alters existing entities' `legal_entity_books`.
- **Historical comparability:** Because underlying journal entries stay on TT133, an entity that grows past micro-enterprise thresholds and opts out (`enabled = false` at the next fiscal year start) retains unbroken trial balances, opening balances, AR/AP aging, and fixed-asset depreciation schedules with zero data migration.

---

## 4. Regulatory & Accountant (`#61`) Primary-Text Verification Checklist

Per the owner's 2026-11-21 rule and `#2520`, **every item below is blocking before removing the Draft/Preview watermark or making any filing-ready claim**. Two independent passes over the **signed Cong bao scan** of Circular 58/2026/TT-BTC (`https://congbao.chinhphu.vn/van-ban/thong-tu-so-58-2026-tt-btc-469663.htm`) are required:

| # | Verification Item | What Must Be Confirmed from Primary Text | Owner / Reviewer |
|---|---|---|---|
| **V1** | **Eligibility & Scope** | Exact Decree 80/2021/ND-CP thresholds (labor, revenue, total capital by sector), effective fiscal-year start (`>= 2026-07-01`), optionality vs TT133/TT99, and confirmation that no chief accountant is required. | Research pass 1 & 2 + `#61` accountant |
| **V2** | **4-Group Book Matrix (`S1-DNSN`..`S3b-DNSN`)** | Exact list of required books per `(vat_method, cit_method)` group, exact Vietnamese form codes and titles, column headers, calculation formulas, and signature blocks. | Research pass 1 & 2 + `#61` accountant |
| **V3** | **`B01-DNSN` & `B02-DNSN` Line Definitions** | Exact line codes, Vietnamese labels, sign conventions, subtotal formulas, TT133-to-DNSN account mappings, and confirmation that Groups 3 & 4 (`cit_method = 'percentage'`) are unconditionally exempt from both statements. | Research pass 1 & 2 + `#61` accountant |
| **V4** | **Deadlines & Transition Rules (Art. 10 & Art. 11)** | Exact annual filing deadline (90 days under Art. 10(1)), transition rules from Circular 132/2018 or Circular 133/2016 into Circular 58/2026, and switching rules when an entity exceeds micro-enterprise criteria mid-year vs next fiscal year. | Research pass 1 & 2 + `#61` accountant |
| **V5** | **HTKK Form `686` XSD Status** | Whether GDT has released an updated HTKK XML schema (XSD + serialization templates) for Circular 58/2026 replacing legacy Circular 132 form `686`, and exact XML version / namespace / element order. | `#61` accountant + GDT HTKK release check |
| **V6** | **Accountant-Reviewed Golden Fixtures** | Signed-off synthetic end-to-end test fixtures (opening balances + 1 year of sales, purchases, payroll, VAT, CIT, closing) for at least **Group 1** (VAT deduction + CIT on income: `B01-DNSN`, `B02-DNSN`, and books) and **Group 4** (VAT `%` + CIT `%`: simplified books, BCTC exempt). | `#61` accountant |

---

## 5. 4-Slice Vertical Implementation Roadmap (Post Owner Go/No-Go)

**Gate:** No slice below starts until the owner explicitly approves reopening `#8461` from the Icebox. Each slice ships as its own issue, worktree, and PR targeting `dev`, built end-to-end (migration/contract/server/UI/tests) with `pnpm` CI green and the six-point review checklist.

### Slice 1: `micro_enterprise_profile` Persistence & Settings Opt-In

- **Step 0 (Invariant pre-registration):** Register `ludy_finance.micro_enterprise_profile` in `apps/kernel/test/invariant/rls-matrix.db.test.ts`, `apps/kernel/test/org-purge-coverage.ts`, and `packages/db/test/check-unions.db.test.ts` (matching the Step 0 pattern for new tenant tables).
- **Step 1 (Migration & Runtime):**
  - Forward migration creating `ludy_finance.micro_enterprise_profile` with `org_id`, `PRIMARY KEY (org_id, id)`, `apply_tenant_rls`, restrictive `le_scope` policy, and locked-period guard.
  - Contract schemas (`packages/kernel-contract`) and runtime handlers (`finance.tt58.profile_set`, `finance.tt58.profile_get`) enforcing `effective_from >= 2026-07-01`, fiscal-year-start alignment, TT133-only eligibility, and non-household check.
  - Settings opt-in card in `apps/app` with clear Vietnamese copy explaining optionality, group selection (`vat_method`, `cit_method`), and non-destructive opt-out.

### Slice 2: `B01-DNSN` & `B02-DNSN` Views + Excel Export (Draft-Watermarked)

- Pure deterministic builders in `modules/finance/src/domain/tt58-reports.ts` using `decimal.js`, gated on `cit_method = 'income'` (returning explicit exemption state for `cit_method = 'percentage'`).
- Read-only query (`finance.tt58.statements`) and Excel export endpoint (`GET /api/export/tt58-statements.xlsx`), reusing existing export sealing/chrome helpers.
- Statements UI view in `apps/app` with Draft/Preview watermark until V1-V6 in Section 4 are signed off by `#61`.
- Unit tests covering balanced/unbalanced cases, unmapped account surfacing, prior-year comparison, and `cit_method = 'percentage'` exemption.

### Slice 3: `S1-DNSN`..`S3b-DNSN` Simplified Books + Year-End & Tax Brief Awareness

- Pure deterministic book builders for `S1-DNSN`..`S3b-DNSN` selected by `(vat_method, cit_method)`, plus Excel exports (mirroring `modules/finance/src/household-s2*.ts` and `household-export.ts`).
- Profile-aware updates in:
  - `modules/finance/src/year-end.ts` (`#5283`): mark BCTC filing obligation as not applicable for `cit_method = 'percentage'` micro-enterprises; show 90-day `B01-DNSN`/`B02-DNSN` guidance for `cit_method = 'income'`.
  - `modules/finance/src/cit-estimate.ts` and `modules/finance/src/owner-tax-brief.ts`: recognize `cit_method = 'percentage'` so profit-based CIT estimates do not conflict with revenue-percentage CIT.
- Optional metered `Ly` coworker summary for open TT58 year-end items (strict no-figure/no-date validator; core works with AI off).

### Slice 4: HTKK XML Export (Deferred Until GDT Publishes Official TT58 XSD)

- **Blocked externally** until GDT releases the official Circular 58/2026 HTKK XSD (updating legacy form `686`) and `#61` confirms a golden XML fixture.
- Follows `modules/finance/src/statements-htkk.ts` and `domain/statements-htkk-xml.ts` conventions: pure XML serializer, pre-download warning checks (`YEAR_NOT_CLOSED`, `B01_UNBALANCED`, `UNMAPPED_BALANCES`), and refusal with Excel guidance if a year mixes TT99 and TT133 charts.
