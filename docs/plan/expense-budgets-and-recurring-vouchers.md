# Monthly Expense Budgets (Budget vs Actual) and Recurring Fixed-Expense Voucher Drafts (#7892)

> **Status:** Proposed (Wave 65 design document, tracking issue [#7892](https://github.com/DOS/Ludy/issues/7892)).
> **Module:** `finance` (Ludy Finance / Tai chinh).
> **Scope & Design References:** [docs/product/scope.md](../product/scope.md), [DESIGN.md](../../DESIGN.md), [docs/plan/cash-forecast.md](cash-forecast.md).
> **License & Hosting:** Clean-room AGPL-3.0 design. Runs locally with `docker compose up` and requires no DOS-only or proprietary cloud service.

## 1. Problem and OPC/SME Fit

Owners of Vietnamese one-person companies (OPCs), household businesses, and small and medium enterprises (SMEs) face two recurring monthly cash-control problems:

1. **Late visibility into operating spend:** Existing variance views (`finance.expense_variance`, [modules/finance/src/expense-variance.ts](../../modules/finance/src/expense-variance.ts)) intentionally inspect *ended* months so partial-month comparisons do not flag false drops. Owners still need an *in-month* Budget vs Actual guardrail to see when rent, ads, software, utilities, or logistics are approaching or crossing their monthly cap before the month closes.
2. **Repetitive fixed-expense voucher entry:** Every month, small businesses book the same fixed operating bills (office or store rent, internet, cloud/SaaS tools, recurring retainers, logistics minimums) through cash or bank payment vouchers (`finance.voucher.prepare` / `finance.voucher.record`, [modules/finance/src/cash-voucher.ts](../../modules/finance/src/cash-voucher.ts)). Re-typing the same counterparty, expense account, cash/bank account, and amount every month is tedious and error-prone.

### OPC/SME Scope Gate ([docs/product/scope.md](../product/scope.md))

| Gate criterion | How Wave 65 satisfies it |
| --- | --- |
| **1. Fit** | Solves monthly spend tracking and recurring fixed-expense voucher drafting, tasks every Vietnamese OPC and SME performs every month. Excludes enterprise multi-level budget consolidation, departmental cost-center approval chains, and rolling multi-year forecast trees (Icebox). |
| **2. Smallest useful slice** | Works out of the box for one person with zero setup: when no custom monthly cap is saved, defaults initialize automatically from the trailing 3 ended months' posted `641`/`642`/`154` ledger averages. Seven fixed operating categories cover SME spend without requiring custom taxonomy builders. |
| **3. AI part named** | Ly (the Finance coworker) provides `finance.budget_alert`: hedge-worded commentary highlighting categories crossing 80% or 100% of monthly budget, computed strictly from deterministic aggregate facts (no PII or party names). Every model call is metered via `metered('finance.budget_alert', ...)` under `withAiScope`. Full deterministic fallback works when AI is off or out of budget. Humans approve every voucher proposal before any ledger posting. |
| **4. AI coworker naming** | Ly is the Finance coworker (`coworker: 'finance'`, `DESIGN.md` section 1.1) and is never called an assistant. |
| **5. Proportionate security** | Full tenant isolation (`org_id`, `PRIMARY KEY (org_id, id)`, `ludy_kernel.apply_tenant_rls`, `le_scope`), `Runtime.execute()` single write path, human approval before posting, and PII redaction for free-text template labels. |

### Seven Default SME Expense Categories (TT133 and TT99 Compatible)

Both Vietnamese accounting regimes supported by Ludy (`tt133` and `tt99`, resolved per legal entity and date via `ludy_finance.legal_entity_books`, `booksRows`, and `booksOnDate` in [modules/finance/src/domain/expense-variance.ts](../../modules/finance/src/domain/expense-variance.ts)) map cleanly to seven fixed operating categories:

| Category key | Display label (EN / VI) | TT133 default account prefixes | TT99 default account prefixes | Notes |
| --- | --- | --- | --- | --- |
| `rent` | Rent & Premises / Mat bang & thue van phong | `64227` (or sub-accounts under `6422`, `6421` tagged via org rule / recurring template) | `6417`, `6427` (service/rent sub-accounts) | Also matches org-tagged rent sub-accounts; see mapping precedence below. |
| `payroll_bhxh` | Payroll & BHXH / Luong & BHXH | `64211`, `64221`, `1541` (labor) | `6411`, `6421`, `154` (labor sub-accounts) | Staff wages, employer social/health/unemployment insurance, union fees. |
| `ads` | Advertising & Marketing / Quang cao & Marketing | `6421` (selling/marketing sub-accounts not in `payroll_bhxh`/`logistics`) | `641` (selling/marketing sub-accounts not in `payroll_bhxh`/`logistics`) | Digital ads, promotions, selling campaigns. |
| `saas_software` | SaaS & Software / Phan mem & SaaS | `64223`, `64227` (software/tool sub-accounts) | `6423`, `6427` (software/tool sub-accounts) | Cloud hosting, productivity tools, subscriptions. |
| `utilities` | Utilities & Telecom / Dien, nuoc, internet | `64227` (utility sub-accounts) | `6427` (utility sub-accounts) | Electricity, water, fiber internet, phone bills. |
| `logistics` | Logistics & Delivery / Van chuyen & giao hang | `64217` (outsourced delivery), `154` (fulfillment sub-accounts) | `6417` (outsourced delivery) | Courier, freight, fulfillment fees. |
| `office_other` | Office & Other Operating / Van phong & chi phi khac | Remaining `6421`, `6422`, `154` expense lines | Remaining `641`, `642`, `154` expense lines | Catch-all bucket so 100% of posted `641`/`642`/`154` operating expenses are accounted for without dropping lines. |

**Deterministic Account-to-Category Mapping Rule:**

1. Because Vietnamese SMEs under TT133 and TT99 frequently post rent, utilities, and SaaS into shared level-2 accounts (`6422` in TT133; `6427` in TT99) unless they add level-3 sub-accounts, the mapping engine resolves each posted ledger line in strict deterministic order:
   - **Rule 1 (Explicit org account mapping, optional):** If the org has mapped a specific sub-account code (for example `642211` -> `rent`, `642212` -> `saas_software`), that exact prefix wins (longest prefix match).
   - **Rule 2 (Recurring template provenance):** If the journal entry's source voucher was generated from a `recurring_expense_template`, its `category` is known directly when no finer sub-account rule overrides it.
   - **Rule 3 (Regime prefix defaults):** Built-in TT133/TT99 prefix table (`641*`, `642*`, `154*`), with unmatched operating expense lines rolling into `office_other`.
2. **No cross-regime mixing:** Trailing 3-month defaults use `booksOnDate` on the target month's end date and include only prior ended months that share the same `(regime, chart_version)` and fall on or after the entity's earliest posted `journal_entry.entry_date` (matching `buildExpenseVariance` in [modules/finance/src/domain/expense-variance.ts](../../modules/finance/src/domain/expense-variance.ts)).
3. **Zero-setup default initialization:** For any `(org_id, legal_entity_id, period_ym, category)` without a saved `ludy_finance.expense_budget` row, the read query computes the default monthly cap as the average of the trailing 3 ended months' net posted spend (`debit - credit`, floored at `0` so net credit refunds do not produce negative caps), rounded half-up to whole VND (`Decimal.ROUND_HALF_UP`). If the entity has only 1 or 2 ended months of history in the same chart, it averages those available months; if the entity has no ended-month history yet, the default cap is `0` with `source: 'none'` and the UI invites the owner to enter monthly caps in one click.

---

## 2. Budget vs Actual Engine

### Data Source and Query Pattern

- **Live read-only actuals:** Aggregated directly from posted `ludy_finance.journal_line` joined with `ludy_finance.journal_entry` for the caller's resolved legal entity (`resolveLegalEntity`), filtered by `org_id`, `legal_entity_id`, and `entry_date BETWEEN monthStart AND monthEnd`.
- **Reuses existing ledger primitives:** Uses the same `balances()` pattern from `modules/finance/src/statements.ts` and excludes closing entries touching `911` (`CLOSING_ACCOUNT` from `modules/finance/src/domain/tt133-reports.ts`) so month-end or year-end closing entries never zero out operating spend.
- **Account scope:** `^(641|642|154)` (covering TT133 `6421`/`6422`/`154` and TT99 `641`/`642`/`154`).
- **Single-statement bounds:** At most 2 bounded SQL reads per `finance.expense_budgets.get` call:
  1. One `UNION ALL` aggregate (same pattern as `monthlyAmounts` in [modules/finance/src/expense-variance.ts](../../modules/finance/src/expense-variance.ts)) reading the selected month plus (only when at least one category has no saved manual budget) the trailing 3 ended months.
  2. One read of the up to 7 saved rows in `ludy_finance.expense_budget` for `(org_id, legal_entity_id, period_ym)`.
  No N+1 queries and no new indexes on hot ledger tables (`journal_line` / `journal_entry` already index `(org_id, legal_entity_id, entry_date)`).

### Money Arithmetic and Deterministic Status Rules

All amounts are stored as `NUMERIC` in PostgreSQL, serialized as canonical decimal strings in `@ludy/kernel-contract` and JSON payloads, and computed exclusively with `Decimal` from `@ludy/l10n-vn` (`decimal.js`). JavaScript `number` is never used for monetary values or threshold checks.

Pure calculation functions live in `modules/finance/src/domain/expense-budgets.ts`:

- `actual`: net `debit - credit` for posted entries in `(org_id, legal_entity_id, period_ym, category)`.
- `budget`: saved `budget_amount` (`source: 'manual'`), else trailing 3-month average (`source: 'default_3m_avg'`), else `'0'` (`source: 'none'`).
- `remaining`: `budget.minus(actual)` (negative decimal string when overspent).
- `percentUsed`:
  - If `budget.isZero()`: `null` (avoids division by zero).
  - Otherwise: `actual.dividedBy(budget).times(100).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1)` (clamped at `'0.0'` for display if `actual` is negative due to a net refund).
- `status` (exact decimal comparison so rounding `79.96%` to `80.0%` never silently flips a status without crossing the exact threshold):
  - `'over'`: `(budget.greaterThan(0) && actual.times(100).greaterThanOrEqualTo(budget.times(100))) || (budget.isZero() && actual.greaterThan(0))`
  - `'warning'`: `budget.greaterThan(0) && actual.times(100).greaterThanOrEqualTo(budget.times(80)) && actual.times(100).lessThan(budget.times(100))`
  - `'ok'`: all other cases (`actual < 80%` of budget, or zero budget with zero/negative net spend).

### Commands and Queries (Budget vs Actual)

| Name | Kind | Risk / Side Effect | Access | Behavior |
| --- | --- | --- | --- | --- |
| `finance.expense_budgets.get` | Query | Read-only | `owner`, `admin`, `member`, `viewer` | Returns `{ legalEntityId, month, regime, chartVersion, kpis, categories, defaultMonthsUsed }` for one legal entity and month (`YYYY-MM`). |
| `finance.expense_budget.set` | Command | `R1` / `internal` | `owner`, `admin` (user-only; no agent/MCP writes) | Upserts one category's monthly budget cap for `(org_id, legal_entity_id, period_ym, category)` under a per-entity `pg_advisory_xact_lock` (same lock pattern as `modules/finance/src/cash-forecast-items.ts`). Audits `{ budget_id, legal_entity_id, period_ym, category, budget_amount, previous_budget_amount }`. |
| `finance.expense_budget.reset_defaults` | Command | `R1` / `internal` | `owner`, `admin` (user-only) | Deletes manual overrides for `(org_id, legal_entity_id, period_ym)` (optionally for a single category) so the month falls back to live trailing 3-month averages. Audits `{ legal_entity_id, period_ym, categories_reset }`. |

---

## 3. Recurring Fixed-Expense Voucher Drafts

### Monthly Recurring Templates

Owners and admins define simple monthly fixed-expense templates in `ludy_finance.recurring_expense_template` (capped at `RECURRING_EXPENSE_TEMPLATES_MAX = 100` per legal entity, enforced under a per-entity `pg_advisory_xact_lock`, matching `CASH_FORECAST_ITEMS_MAX` in [modules/finance/src/cash-forecast-items.ts](../../modules/finance/src/cash-forecast-items.ts)).

Each template stores:

- `label`: short human description (e.g., "Office rent Q1", max 120 chars). Treated as personal/free-text data like `cash_forecast_item.label`: never written to `audit_event`, never returned in save receipts (save returns `{ id, legalEntityId }` only, per #5333 idempotency erasure safety), and never sent to an LLM.
- `category`: one of the 7 budget categories.
- `voucher_type`: `'cash_payment'` (`phieu chi`, requires `111*` cash account) or `'bank_debit'` (`giay bao No`, requires `112*` bank account).
- `amount`: `NUMERIC` strictly greater than `0` (whole VND or positive decimal string).
- `party_id`: nullable FK to `(org_id, id)` in `ludy_kernel.party` (required if `expense_account` starts with `331`, matching `voucherProblems` in `modules/finance/src/domain/cash-voucher.ts`).
- `expense_account`: debit account code (validated against the entity's active chart via `assertUsableAccounts` on save and again on draft generation and approval).
- `cash_account`: credit account code (`111*` for `cash_payment`, `112*` for `bank_debit`, validated via `voucherProblems` and `assertUsableAccounts`).
- `day_of_month`: integer `1..31`. When generating a voucher date for `period_ym`, `day_of_month` is clamped to the month's last calendar day (for example, day `31` becomes `2026-02-28` in February and returns to `2026-03-31` in March without drifting, matching `domain/cash-forecast-items.ts`).
- `active`: boolean (default `true`).

### Template CRUD Commands & Queries

| Name | Kind | Risk / Side Effect | Access | Behavior |
| --- | --- | --- | --- | --- |
| `finance.recurring_expense_templates.list` | Query | Read-only | `owner`, `admin`, `member`, `viewer` | Lists an entity's recurring templates plus their generation status for a requested `period_ym` (`not_generated`, `pending_approval`, `approved`, `rejected`, with linked `proposalId` when present). |
| `finance.recurring_expense_template.set` | Command | `R1` / `internal` | `owner`, `admin` (user-only) | Creates or updates a template under entity advisory lock. Validates `voucherProblems`, `assertUsableAccounts`, and `party_id` ownership. Audits structural fields only (never `label`). Returns `{ id, legalEntityId }`. |
| `finance.recurring_expense_template.remove` | Command | `R1` / `internal` | `owner`, `admin` (user-only) | Hard-deletes a template (existing generated voucher proposals remain intact with `template_id` set to `NULL` via `ON DELETE SET NULL` on the generation log or preserved reference). Audits structural fields only (never `label`). |

### Draft Proposal Generation and Human Approval Gate

Command: `finance.recurring_expense.generate_drafts`

- **Single write path:** Executed exclusively through `Runtime.execute()`.
- **Access:** `owner`, `admin`, `member` (same `REQUESTERS` role list as `finance.voucher.prepare` in [modules/finance/src/cash-voucher.ts](../../modules/finance/src/cash-voucher.ts)).
- **Risk & Human Approval (`R2` proposal gate + existing `R3` voucher posting gate):**
  - Generating drafts creates **unposted voucher proposals** in `ludy_kernel.proposal` targeting `VOUCHER_COMMAND` (`finance.voucher.record`) using `buildVoucherProposal` from [modules/finance/src/cash-voucher.ts](../../modules/finance/src/cash-voucher.ts).
  - The batch draft workflow enforces human approval (`R2` human-approved boundary before any money moves): **no journal entry and no `cash_voucher` row is ever created by `generate_drafts`**. Every generated draft lands in `Tai chinh > Chung tu > Cho duyet` where an eligible approver reviews the amount, accounts, warnings (including `voucherChecks`: negative cash warning, non-cash threshold warning, supplier anomaly check), and explicitly approves via `kernel.proposal.approve` (`finance.voucher.record`, `R3`, P10/P11/P12, `lockBooks`, `refuseChangedBooks`, `assertUsableAccounts`).
  - Money is **never** posted autonomously.
- **Strict Idempotency per `(template_id, period_ym)`:**
  - `ludy_finance.recurring_expense_generation` enforces `UNIQUE (org_id, template_id, period_ym)`.
  - Inside `generate_drafts`, under the entity advisory lock, each selected active template for `period_ym` attempts to claim `(org_id, template_id, period_ym)`.
  - If a generation record already exists for `(template_id, period_ym)`, that template is deterministically skipped and returned in `skipped: [{ templateId, reason: 'already_generated', proposalId }]` rather than failing the whole batch or creating a duplicate draft.
  - Because the unique index is enforced in PostgreSQL, concurrent button clicks, double-submits, or retries across tabs cannot create duplicate proposals.
  - If a template's account was deactivated or its party was deleted since the template was saved, `buildVoucherProposal` rejects that item cleanly and returns it in `failed: [{ templateId, code, message }]` without blocking valid templates in the batch (or the caller sees clear per-template diagnostics).
- **Batch bound:** Accepts at most `RECURRING_EXPENSE_TEMPLATES_MAX` (100) template IDs per call (or all active ungenerated templates for the entity in `period_ym`).

---

## 4. AI Coworker (Ly) Contract (`finance.budget_alert`)

Ly is the Finance coworker (`coworker: 'finance'`). Wave 65 adds one metered, read-only AI feature: `finance.budget_alert`.

### Metering and Execution Boundary

- **Feature registration:** `'finance.budget_alert': 'finance'` in `AI_FEATURES` (`packages/agent/src/meter.ts`).
- **Scope & metering:** Runs in `packages/agent/src/budget-alert.ts` via `metered('finance.budget_alert', ...)` inside `withAiScope({ orgId, meter }, ...)`, invoked from `apps/kernel/src/finance-budget-alert-ai.ts` **outside** any database transaction (identical architecture to `apps/kernel/src/finance-cash-forecast-ai.ts`).
- **Read-only:** Never writes to the database, never modifies budgets, and never creates or approves vouchers.

### Input Facts (Strict No-PII / Aggregate Only)

The model receives only deterministic aggregate facts computed by `finance.expense_budgets.get`:

```ts
interface BudgetAlertFacts {
  language: 'vi' | 'en';
  month: string; // 'YYYY-MM'
  regime: 'tt133' | 'tt99';
  totalBudget: string; // canonical decimal string
  totalActual: string; // canonical decimal string
  flaggedCategories: ReadonlyArray<{
    category: ExpenseBudgetCategory; // closed enum of 7 keys
    status: 'warning' | 'over';
    percentUsed: string | null; // 1-decimal string, e.g. '86.4'
    remaining: string; // canonical decimal string
  }>;
}
```

- **Zero PII / zero free text:** No supplier or customer names, no employee names, no voucher descriptions, no recurring template labels, and no raw ledger rows are ever included in the prompt or logged on error.
- **Quiet short-circuit:** If `flaggedCategories.length === 0` (every category is `'ok'` or no budgets exist), `explainBudgetAlert` returns `{ ai: 'quiet', text: null }` immediately with zero LLM calls and zero token spend.

### Hedge-Worded Commentary and Output Guard

- **Prompt contract:** Ask Ly for 1 to 3 concise sentences in `facts.language` summarizing which categories are approaching (`>= 80%`) or exceeding (`>= 100%`) their monthly cap, using hedged phrasing (for example, "appears to be approaching", "may exceed the monthly cap", "co dau hieu tiem can han muc", "co the vuot ngan sach thang").
- **Code-enforced output guard (`packages/agent/src/budget-alert.ts`):** Following the proven defense-in-depth pattern of `packages/agent/src/cash-forecast.ts`, the model's response is untrusted data and is rejected if it contains:
  - Any URL or markdown link.
  - Certainty or promise language (`will`, `guaranteed`, `definitely`, `se`, `chac chan`).
  - Prescriptive financial commands (`cut`, `stop paying`, `delay payment`, `borrow`, `transfer`, `cat giam ngay`, `dung thanh toan`, `vay`).
  - Excess length (> 3 sentences or > 480 characters).
  - Unverified numbers not present in `facts` (or, stricter option matching `cash-forecast.ts`: words-only commentary naming categories and status while the KPI strip and table beside it display all exact numbers, eliminating any risk of mis-attributing a figure to the wrong category).
- **Caching & rate limiting:** Uses `DraftBudget` per `(orgId, userId)` and an in-memory LRU/Map keyed by `(orgId, legalEntityId, language, factsText)` with a 30-minute TTL for valid or guard-refused responses and a 5-minute TTL for transient model failures (matching `CASH_FORECAST_KEEP_MS` and `CASH_FORECAST_FAILED_KEEP_MS`).

### Deterministic Fallback

When the AI provider is unconfigured (`ai: 'off'`), the org's AI budget is exhausted (`AiBudgetExhaustedError` -> `ai: 'budget'`), rate-limited (`ai: 'busy'`), or the output guard refuses a response (`ai: 'failed'`), the UI renders a clean, 100% deterministic summary directly from `flaggedCategories` (for example: "2 categories at or above 80%: Advertising (108.5%), Logistics (84.2%)") so the core screen works completely with AI off.

---

## 5. UI/UX Workbench Layout

Route: `/finance/budgets` (under `Tai chinh > So sach & Thue` in the sidebar, indexed in `Ctrl+K`, and linked from the `Tai chinh` overview).

### Layout Structure

1. **Page Header & Inline Filter Bar:**
   - Title: "Expense Budgets" / "Ngan sach chi phi" with an `InfoPopover` (`packages/ui/src/components/info-popover.tsx`) explaining how zero-setup defaults are calculated from the trailing 3 ended months of posted `641`/`642`/`154` ledger lines under the entity's active regime (TT133 or TT99).
   - Inline controls: Legal entity selector (when org has multiple entities), Month picker (`YYYY-MM`, defaulting to current month), and status filter chips (`All`, `>= 80%`, `Over 100%`) using `ActiveFilterChips` (`packages/ui/src/components/filter-bar.tsx`).
   - Primary tab switch (`Tabs` from `packages/ui/src/components/tabs.tsx`): **Budget vs Actual** (`Ngan sach & Thuc chi`) and **Recurring Fixed Expenses** (`Chi phi dinh ky`).

2. **Compact 4-Tile KPI Strip:**
   - Responsive grid `grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4` using `Card` (`packages/ui/src/components/card.tsx`), all currency figures right-aligned or formatted with `tabular-nums`:
     1. **Total Budget** (`Tong ngan sach`): sum of monthly caps across the 7 categories, with a quiet subtitle indicating how many categories use manual caps vs 3-month defaults.
     2. **Actual MTD** (`Thuc chi trong thang`): total posted net expenses in the selected month, with overall `% used`.
     3. **Remaining** (`Con lai`): `Total Budget - Actual MTD`, styled with `text-destructive` when negative.
     4. **Categories >= 80%** (`Nhom >= 80%`): count of categories in `warning` + `over` status, with a concise `over` count badge when > 0.

3. **Ly Alert Banner (when >= 1 category is `warning` or `over`):**
   - Rendered with `<ProposalSurface proposed={false}>` and `<CoworkerAttribution coworker="finance">` ([apps/app/src/components/proposal-surface.tsx](../../apps/app/src/components/proposal-surface.tsx), `DESIGN.md` section 1.1 & 6.2).
   - Displays Ly's hedge-worded commentary (or deterministic fallback text when AI is off/exhausted). Never labels Ly as an assistant.

4. **Budget vs Actual `DataTable` (`apps/app/src/components/ui.tsx`):**
   - Columns:
     - **Category**: localized category name + compact mapped account prefix hint (e.g., `641 / 6421`).
     - **Monthly Budget** (numeric, `tabular-nums`): amount + small quiet tag (`Default 3m` or `Custom`) + inline edit trigger (opens a compact edit dialog or inline input for `owner`/`admin`).
     - **Actual MTD** (numeric, `tabular-nums`): live posted net spend.
     - **Remaining** (numeric, `tabular-nums`): positive in default foreground, negative in `text-destructive`.
     - **Utilization**: inline horizontal progress bar (`role="progressbar"`, `aria-valuenow`, `aria-valuemin="0"`, `aria-valuemax="100"`) colored strictly with semantic tokens (`bg-success` for `ok`, `bg-warning` for `warning`, `bg-destructive` for `over`) + exact 1-decimal `%` label.
     - **Status**: semantic `Badge` (`On track` / `Approaching >= 80%` / `Over budget`).
   - Secondary action in table header (for `owner`/`admin`): "Reset to 3-month defaults" with confirmation dialog.

5. **Recurring Fixed Expenses Tab & `StickyActionDock`:**
   - Clean `DataTable` listing the entity's monthly recurring templates:
     - Selection checkbox (44 px minimum touch target on mobile) for ungenerated active templates.
     - Label & Category badge.
     - Counterparty (party name if set).
     - Accounts (`Debit -> Credit`, e.g., `6422 -> 1121`, monospace/tabular).
     - Day of month (e.g., "Day 5").
     - Amount (`tabular-nums`).
     - Current-month (`period_ym`) status badge: `Not generated`, `Draft pending approval` (clickable link to `Tai chinh > Chung tu > Cho duyet`), or `Posted`.
     - Row actions: Edit / Delete (for `owner`/`admin`).
   - **`StickyActionDock`** (`sticky bottom-4 z-20`, modeled after [apps/app/src/components/project-bulk-action-bar.tsx](../../apps/app/src/components/project-bulk-action-bar.tsx)):
     - Appears whenever 1 or more ungenerated active templates are selected (with a convenient "Select all due this month" toggle in the table header).
     - Shows selected count, total VND amount (`tabular-nums`), and primary action button **"Generate N voucher drafts for YYYY-MM"**.
     - Upon completion, displays a concise notice with counts (`created`, `skipped`, `failed`) and a direct link to `Tai chinh > Chung tu > Cho duyet` so the owner or approver can review and approve the draft vouchers.

6. **Accessibility & Styling Invariants:**
   - Semantic CSS tokens only (`packages/ui/src/styles/globals.css`, `DESIGN.md`); must pass `node tools/ui-colors.mjs`.
   - Full keyboard navigation for tabs, filter chips, table row actions, edit dialogs, and `StickyActionDock`.
   - Minimum 44 px touch targets on mobile viewports (`360 px` width supported without horizontal overflow).

---

## 6. Security, Tenancy, and Migration Plan

### Schema Design (3 New Tables in `ludy_finance`)

All three tables follow Ludy's strict tenancy and migration rules (`AGENTS.md`):
- Every table has `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`.
- Every table enables RLS via `ludy_kernel.apply_tenant_rls('ludy_finance', '<table>')` plus legal-entity scoping (`le_scope`) matching `ludy_finance.cash_forecast_item`.
- Login roles own nothing.
- Any helper or trigger function sets `SET search_path = pg_catalog, pg_temp`.
- No DDL on hot tables (`audit_event`, outbox, `ludy_jobs`).

1. **`ludy_finance.expense_budget`**
   - Columns: `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT gen_random_uuid()`, `legal_entity_id uuid NOT NULL`, `period_ym text NOT NULL`, `category text NOT NULL`, `budget_amount numeric NOT NULL`, `created_by uuid`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`.
   - Constraints:
     - `PRIMARY KEY (org_id, id)`
     - `UNIQUE (org_id, legal_entity_id, period_ym, category)`
     - `FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_finance.legal_entity (org_id, id)`
     - `CHECK (period_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')`
     - `CHECK (category IN ('rent', 'payroll_bhxh', 'ads', 'saas_software', 'utilities', 'logistics', 'office_other'))`
     - `CHECK (budget_amount >= 0)`
   - Index: `(org_id, legal_entity_id, period_ym)` (covered by unique index).

2. **`ludy_finance.recurring_expense_template`**
   - Columns: `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT gen_random_uuid()`, `legal_entity_id uuid NOT NULL`, `label text NOT NULL`, `category text NOT NULL`, `voucher_type text NOT NULL`, `amount numeric NOT NULL`, `party_id uuid`, `expense_account text NOT NULL`, `cash_account text NOT NULL`, `day_of_month smallint NOT NULL`, `active boolean NOT NULL DEFAULT true`, `created_by uuid`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`.
   - Constraints:
     - `PRIMARY KEY (org_id, id)`
     - `FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_finance.legal_entity (org_id, id)`
     - `FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id)`
     - `CHECK (char_length(btrim(label)) BETWEEN 1 AND 120)`
     - `CHECK (category IN ('rent', 'payroll_bhxh', 'ads', 'saas_software', 'utilities', 'logistics', 'office_other'))`
     - `CHECK (voucher_type IN ('cash_payment', 'bank_debit'))`
     - `CHECK (amount > 0)`
     - `CHECK (day_of_month BETWEEN 1 AND 31)`
   - Index: `(org_id, legal_entity_id, active)`.

3. **`ludy_finance.recurring_expense_generation`**
   - Columns: `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT gen_random_uuid()`, `legal_entity_id uuid NOT NULL`, `template_id uuid`, `period_ym text NOT NULL`, `proposal_id uuid NOT NULL`, `created_by uuid`, `created_at timestamptz NOT NULL DEFAULT now()`.
   - Constraints:
     - `PRIMARY KEY (org_id, id)`
     - `UNIQUE (org_id, template_id, period_ym)` (enforces single draft per template per month; partial `WHERE template_id IS NOT NULL` if templates can be hard-deleted while keeping history)
     - `FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_finance.legal_entity (org_id, id)`
     - `FOREIGN KEY (org_id, template_id) REFERENCES ludy_finance.recurring_expense_template (org_id, id) ON DELETE SET NULL`
     - `FOREIGN KEY (org_id, proposal_id) REFERENCES ludy_kernel.proposal (org_id, id)`
     - `CHECK (period_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')`
   - Index: `(org_id, legal_entity_id, period_ym)`.

### `org_purge`, Personal Data, and Offboarding Integration

- **`ludy_kernel.org_purge`:** Updated in the Step 1 forward migration to delete rows in FK-safe order:
  `ludy_finance.recurring_expense_generation` -> `ludy_finance.recurring_expense_template` -> `ludy_finance.expense_budget` (placed alongside `ludy_finance.cash_forecast_item` before `ludy_finance.legal_entity` and `ludy_kernel.proposal`).
- **Personal data erasure (`packages/kernel/src/personal-data.ts`):** Register `ludy_finance.recurring_expense_template.label` with the same redaction/erasure rule as `ludy_finance.cash_forecast_item.label`, because owners may enter an individual landlord or contractor's name in `label`. Never copy `label` into `audit_event`, idempotency responses, or LLM prompts.
- **Offboarding export (`packages/kernel/src/offboarding.ts`):** Add `finance.expense_budget`, `finance.recurring_expense_template`, and `finance.recurring_expense_generation` to the org export map.
- **Enum check parity (`packages/db/test/check-unions.db.test.ts`):** Register `ludy_finance.expense_budget.category`, `ludy_finance.recurring_expense_template.category`, and `ludy_finance.recurring_expense_template.voucher_type`.

### Two-Step Invariant Migration Plan (Step 0 -> Step 1)

Because `Invariant suite (from base)` runs the base branch's invariant tests against every PR touching protected paths (`AGENTS.md`, [docs/security/invariant-suite.md](../security/invariant-suite.md)), schema introduction follows the standard two-step discipline:

1. **Step 0 (Invariant Pre-Registration PR):**
   - Pre-register `ludy_finance.expense_budget`, `ludy_finance.recurring_expense_template`, and `ludy_finance.recurring_expense_generation` in `apps/kernel/test/invariant/rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, `MEMBER_VY_READS`) and any applicable `member-vy-background` policy list.
   - Strictly non-loosening Step 0 addition (Line PO independent security review required; no `shared-core` review required unless modifying shared-core enforcement logic).
2. **Step 1 (Schema Migration PR):**
   - Add `supabase/migrations/<14-digit UTC>_ludy_finance_expense_budgets_and_recurring.sql` (idempotent DDL, `apply_tenant_rls`, `le_scope`, `org_purge` update).
   - Run `pnpm migration:rebase` right before merging to `dev` so `Migration order` and `Migration lint` pass cleanly.

---

## 7. Concrete Split Build Slices

Each slice is one GitHub issue, one worktree, and one PR targeting `dev`, sized for clean review and CI verification:

| Slice | Scope & Deliverables | Key Files Touched | Verification & Gate |
| --- | --- | --- | --- |
| **Wave 65a** | **Step 0 Invariant Pre-Registration + Step 1 Schema + Budget vs Actual Engine.** (Can split Step 0 into a tiny prerequisite PR targeting `dev` first, then Step 1 + Budget vs Actual PR.) Creates the 3 tables, RLS, `org_purge`, personal-data/offboarding registrations, Zod contracts, pure domain calculations (`domain/expense-budgets.ts`), and `finance.expense_budgets.get`, `finance.expense_budget.set`, `finance.expense_budget.reset_defaults` + RPC wiring. | `apps/kernel/test/invariant/rls-matrix.db.test.ts`, `supabase/migrations/*_ludy_finance_expense_budgets_and_recurring.sql`, `packages/kernel-contract/src/*`, `packages/db/src/schema.ts`, `packages/db/test/check-unions.db.test.ts`, `packages/kernel/src/{personal-data,offboarding}.ts`, `modules/finance/src/{domain/expense-budgets.ts,expense-budgets.ts,index.ts}`, `apps/kernel/src/rpc.ts`, unit & DB tests. | CI green (including `Invariant suite (from base)`, `Migration order`, `Migration lint`, `oxlint`), Line PO independent security review for protected paths. |
| **Wave 65b** | **Recurring Fixed-Expense Draft Generator + Ly `finance.budget_alert`.** Implements template CRUD (`finance.recurring_expense_templates.list`, `finance.recurring_expense_template.set`, `finance.recurring_expense_template.remove`), idempotent `finance.recurring_expense.generate_drafts` calling `buildVoucherProposal` (never posting directly), `AI_FEATURES['finance.budget_alert']`, `packages/agent/src/budget-alert.ts` (no-PII aggregate facts + hedge-word output guard), and `apps/kernel/src/finance-budget-alert-ai.ts` (`withAiScope` + caching + deterministic fallback) + RPC wiring. | `packages/kernel-contract/src/*`, `modules/finance/src/{domain/recurring-expense.ts,recurring-expense.ts,index.ts}`, `packages/agent/src/{meter.ts,budget-alert.ts,inbox.ts}`, `apps/kernel/src/{finance-budget-alert-ai.ts,rpc.ts}`, unit & DB tests (including concurrent idempotency test and AI guard/fallback tests). | CI green, verifying zero duplicate proposals on concurrent calls, zero autonomous posting, zero PII in LLM prompt, and clean fallback when AI is off or out of budget. |
| **Wave 65c** | **UI Workbench + Playwright E2E.** Builds `/finance/budgets` route, sidebar + `Ctrl+K` navigation, `vi`/`en` i18n strings, 4-tile KPI strip, inline filter bar + `InfoPopover`, Ly alert `<ProposalSurface>` card, Budget vs Actual `DataTable` with inline progress bars and edit dialog, Recurring Templates `DataTable` + `StickyActionDock` batch draft generator + link to `Cho duyet`, and Playwright E2E tests. | `apps/app/src/routes/finance-budgets.tsx` (and subcomponents), `apps/app/src/i18n/{vi,en}.json`, `apps/app/src/router.tsx`, `apps/app/e2e/finance-budgets.spec.ts`. | CI green (typecheck, `ui-colors`, Playwright E2E on desktop and mobile 360 px viewport), accessibility check (keyboard, focus, `progressbar` ARIA, 44 px touch targets). |

## 8. Out of Scope (Not Built in Wave 65)

- Multi-entity consolidated budgets, departmental cost-center budgets, and fiscal years other than calendar months (Icebox per [docs/product/scope.md](../product/scope.md)).
- Automatic posting of recurring vouchers without human approval (permanently forbidden by Ludy's human-approval rule for money).
- Scheduled background auto-generation of drafts without user trigger (may be evaluated as a follow-up once Wave 65c is proven in pilot; drafts would still require human approval).
- CSV/Excel import of budget sheets or recurring template lists.
