# Several warehouses, transfers, lots, expiry, moving average and FIFO: design plan

> Plan for [#2525](https://github.com/DOS/Ludy/issues/2525), 2026-12-07 (reopened from Icebox by owner JOY on 2026-12-07). Extends [stock-and-marketplaces.md](stock-and-marketplaces.md) ([#2499](https://github.com/DOS/Ludy/issues/2499)) and [ADR-0045](../adr/0045-stock-and-marketplace-orders.md) to cover per-entity costing methods (`monthly_weighted_average`, `moving_average`, `fifo`), multiple warehouses with internal transfers, and optional lot and expiry tracking. Design only: no code, migration, or test change is included here.

## 1. Goal and OPC/SME AI-First Gate

Evaluated against [docs/product/scope.md](../product/scope.md) and [AGENTS.md](../../AGENTS.md):

1. **Fit:** Serves tasks that Vietnamese one-person companies (OPCs) and SMEs do weekly or monthly once they grow beyond a single room or sell dated goods:
   - **Costing methods (`monthly_weighted_average`, `moving_average`, `fifo`):** Vietnamese SMEs under VAS 02, Circular 133/2016/TT-BTC, and Circular 99/2025/TT-BTC commonly choose FIFO or moving weighted average (bình quân gia quyền tức thời / sau mỗi lần nhập) when purchase prices fluctuate or when matching accountant books.
   - **Multiple warehouses and internal transfers:** Small distributors, retail shops with a back-room store and a showroom, or e-commerce sellers splitting stock between a main warehouse and a fulfillment/branch location need on-hand balances per warehouse and auditable internal transfer slips without enterprise WMS complexity (no bin/rack/aisle slotting, barcode scanner daemons, wave picking, or multi-entity intercompany logistics).
   - **Optional lot and expiry tracking:** Food, beverage, cosmetics, and supplement SMEs need batch/lot codes, expiry dates, FEFO (First Expired, First Out) pick suggestions, and early expiry warnings so stock does not expire on the shelf.
2. **Smallest useful slice and zero setup for existing SMEs:**
   - A single-warehouse SME on monthly weighted average sees **zero extra setup** and **100% preserved defaults**:
     - Costing method defaults to `monthly_weighted_average` per legal entity per fiscal year.
     - Each legal entity gets one auto-seeded default warehouse (`Kho chính` / `Main warehouse`, `is_default = true`) on demand; warehouse pickers stay hidden or collapsed until the org adds a second warehouse.
     - `stock_item.track_lots` defaults to `false`; lot pickers and expiry badges appear only for items that opt in.
     - Historical `stock_move` rows with `warehouse_id IS NULL` resolve transparently to the entity's default warehouse without rewriting append-only stock history.
3. **Named AI coworker (`Ly` in Finance):**
   - `Ly` (`COWORKER_BY_MODULE.finance === 'finance'` in `packages/kernel-contract/src/coworkers.ts`; never called an assistant; UI copy uses the `{finance}` coworker token rather than hardcoding a name in stored data or i18n keys) participates in each slice:
     - **Slice 1 (Build 14a, costing methods):** Explains in plain Vietnamese how `monthly_weighted_average`, `moving_average`, and `fifo` differ for the entity's selected fiscal year and what locking at first month-close means (`finance.stock_costing_explain`).
     - **Slice 2 (Build 14b, multiple warehouses):** Keeps existing low-stock and reorder suggestions (`finance.stock_reorder`) aware of per-warehouse balances when an entity has more than one active warehouse.
     - **Slice 3 (Build 14c, internal transfers):** When one warehouse is running low on an item and another warehouse of the same legal entity holds surplus stock, suggests a rebalancing transfer draft with deterministic quantities computed in code (`finance.stock_transfer_suggest`).
     - **Slice 4 (Build 14d, lots and expiry):** Summarizes expiring and expired lots and explains deterministic FEFO pick recommendations on Stock and Home (`finance.stock_expiry_alert`).
   - **AI safety and budget rules:** Every model call runs outside database transactions through `metered(...)` under new `AI_FEATURES` keys in `packages/agent/src/meter.ts` (finance group) and respects the org's AI budget meter. All AI output is tainted: deterministic code computes every quantity, unit cost, FIFO layer, transfer quantity, and FEFO lot order; the model never invents numbers. Core screens, costing, transfers, lot tracking, and exports work 100% with AI off or out of budget. A human approves every transfer confirmation, stock count, and month close.

## 2. Accounting and Regulatory Rules (VAS 02, TT133, TT99)

Working answers below allow engineering to build cleanly without blocking; Section 6 lists the specific confirmation questions routed to the partner accountant (`#61`).

### 2.1 Costing methods and fiscal-year consistency

- **Allowed methods:** VAS 02, Circular 133/2016/TT-BTC, and Circular 99/2025/TT-BTC allow weighted average (whole period or after each receipt) and FIFO (LIFO is prohibited). See [stock-and-marketplaces.md](stock-and-marketplaces.md) Section 5 row 4.
- **Per legal entity, per fiscal year:** Costing method (`monthly_weighted_average`, `moving_average`, `fifo`) is configured per `(legal_entity_id, fiscal_year)` with default `monthly_weighted_average`.
- **Consistency lock:** Once any calendar month in that fiscal year has a closed `ludy_finance.stock_period`, the costing method for that `(legal_entity_id, fiscal_year)` is **locked** and cannot be changed (enforced in both command logic and a database trigger). Changing methods is only permitted at the start of a new fiscal year before any month of that year is closed.
- **Household businesses (Circular 152/2025/TT-BTC Art. 6, S2d-HKD):** Household entities on the income method default to `monthly_weighted_average` (whole-period weighted average prescribed for S2d-HKD). If a household entity attempts to select `moving_average` or `fifo`, the UI displays a clear Circular 152 notice (whether to warn or hard-block is confirmed with `#61`).
- **Mid-month negative stock under `moving_average` and `fifo`:** Marketplace orders and sales documents can arrive before purchase invoices (ADR-0045). During an open month, provisional calculations allow temporary mid-month negative balances and flag those items as provisional/needs-receipt. At month close (`finance.stock.close_period`), existing rule `STOCK_CLOSE_NEGATIVE` still refuses closing if any item ends the month below zero; in addition, under `moving_average` and `fifo`, if an intra-month stock-out occurs while running quantity is zero or negative (no cost pool or FIFO layer available to price that out-move), `closeMonth` reports `STOCK_CLOSE_UNPRICED` (or values via deterministic same-day receipt ordering: receipts before issues on the same `move_date`, then by `id` ascending) so no unpriced issue is silently posted at zero.

### 2.2 Multiple warehouses and internal transfers

- **Legal-entity boundary:** Every warehouse (`ludy_finance.stock_warehouse`) belongs to exactly one `legal_entity_id`. Stock transfers happen only between two distinct active warehouses of the **same** legal entity. Moving goods between two different legal entities is a sale/purchase invoice, never an internal transfer.
- **Auto-seeded default warehouse:** Each legal entity has at most one default warehouse (`is_default = true`, seeded automatically as code `KHO-CHINH`, name `Kho chính` when first needed). Existing `stock_move` rows created before Slice 2 keep `warehouse_id IS NULL` (because `stock_move` is append-only) and resolve in all queries and reports to the entity's default warehouse.
- **Costing scope (entity-wide vs per-warehouse):** Working default is **entity-wide costing** (cost pool and FIFO layers are computed per `(legal_entity_id, item_id)` across all warehouses of the entity, while quantities are tracked per `(legal_entity_id, item_id, warehouse_id)`). Under entity-wide costing:
  - Internal transfers between warehouses of the same entity move quantity out of the source warehouse and into the destination warehouse with **zero cost distortion** and **zero GL P&L entry** when both warehouses book to the same stock account (`156`).
  - `ludy_finance.stock_period_item` stays one row per `(period_id, item_id)` matching the GL `632` / `156` voucher and S2d-HKD, while per-warehouse closing quantities are derived accurately from moves (and cached in a per-warehouse snapshot table if needed for fast historical queries).
  - Per-warehouse costing (separate unit cost / FIFO queue per warehouse) and distinct `156` sub-accounts per warehouse are flagged for `#61` confirmation in Section 6.
- **Internal transfer slip ("Phiếu xuất kho kiêm vận chuyển nội bộ"):** Moving stock between locations of one enterprise is not a sale (Decree 254/2026/NĐ-CP; [stock-and-marketplaces.md](stock-and-marketplaces.md) Section 5 row 13). Slice 3 generates a printable internal transfer slip (HTML/PDF print view from the confirmed `stock_transfer` record) showing transfer number, date, legal entity name and tax code, source warehouse, destination warehouse, item lines, quantities, optional lot codes, preparer, and receiver signature blocks. Issuing an e-invoice-formatted PXKKVCNB through an e-invoice provider (symbol type `X`) is explicitly separate and out of scope for `#2525`.

### 2.3 Optional lot and expiry tracking

- **Opt-in per item:** `stock_item.track_lots` defaults to `false`. Only items with `track_lots = true` require or accept a `lot_id` on stock-in, stock-out, transfer, and opening stock moves.
- **FEFO pick suggestion:** When issuing stock for a lot-tracked item (sales line, manual move, or internal transfer), deterministic code computes a FEFO plan (`finance.stock_lot.fefo_plan`): active lots with positive on-hand balance in the chosen warehouse ordered by `expiry_date ASC NULLS LAST`, then `created_at ASC`, `id ASC`. Expired lots (`expiry_date < today`) are excluded from normal FEFO suggestions and flagged separately so staff do not ship expired goods accidentally.
- **Expiry warnings:** Lots with positive on-hand balance whose `expiry_date` is within `expiry_warn_days` (default 30 days, stored on `ludy_finance.collection_setting` alongside `stock_lead_days`) or already past due appear on the Stock screen and Home attention strip.

### 2.4 Explicitly deferred (out of scope for #2525)

- **Marketplace stock write-back** (pushing on-hand quantities back to Shopee, TikTok Shop, or Lazada): reopened by owner JOY on 2026-12-08 as a dedicated follow-up plan in [stock-marketplace-writeback.md](stock-marketplace-writeback.md) (Build 14e; real writers stay dormant pending partner app live checks `#5491`, `#2522`, `#2523`).
- **Retail method, standard cost, and periodic inventory method** under TT99.
- **Manufacturing** (BOM, work-in-progress, accounts `154` and `155`).
- **TT99 stock posting templates** (gated on `#1403` and `#61`).
- **Per-unit serial / IMEI tracking** (1-to-1 serial numbers per unit).
- **Electronic PXKKVCNB tax-authority submission** via e-invoice providers.

## 3. Existing Codebase Grounding

Real files and invariants that `#2525` builds on without breaking:

| Component | Current implementation | Key invariant to preserve |
| --- | --- | --- |
| Items, aliases, moves | `supabase/migrations/20261123030000_crove_finance_stock.sql`, `20270504190000_ludy_finance_stock_opening.sql`, `modules/finance/src/stock.ts` | `ludy_finance.stock_move` is strictly append-only (`ludy_kernel.make_append_only`), `quantity` is `numeric(20, 6)` never zero, `writeStockMove` is the single write helper, `stockMoveLockKey(orgId, legalEntityId)` serializes moves and closes. |
| Costing engine | `modules/finance/src/domain/stock-cost.ts` | Pure `decimal.js` (`money` from `@ludy/l10n-vn`), no JS numbers for money/qty, `monthFigures(moves, month, { scale, opening })`, `scale = 4` provisional, `scale = 0` whole dong at close. |
| Month close | `supabase/migrations/20261124020000_crove_finance_stock_close.sql`, `modules/finance/src/domain/stock-close.ts`, `modules/finance/src/stock-close.ts` | `finance.stock.prepare_close` (R1), `finance.stock.close_period` (R3 proposal with `figuresHash` staleness check), `finance.stock.close_empty` (R3). `stock_period` and `stock_period_item` are append-only; `stock_move_closed_guard` blocks moves in or before closed months. |
| Reports & export | `modules/finance/src/stock-report.ts`, `modules/finance/src/stock-export.ts` | `finance.stock.report`, `finance.stock.card`, `finance.stock.periods`, `buildStockWorkbook` (ExcelJS decimal/text safe cells). Closed months read directly from `stock_period_item`, never re-folded. |
| Counts & opening stock | `modules/finance/src/stock-count.ts`, `modules/finance/src/stock-opening.ts` | `finance.stock_count.create` / `prepare_count` / `count_confirm` (R3 proposal) / `confirm_empty`; `finance.stock.opening.record` (R2, `is_opening = true`, no GL entry). |
| Settings & AI | `modules/finance/src/stock-settings.ts`, `packages/agent/src/meter.ts` | `finance.stock_setting.get` / `.set` stored on `ludy_finance.collection_setting`; existing `AI_FEATURES` keys `finance.stock_match`, `finance.stock_reorder`, `finance.stock_surplus_explain`, `finance.stock_columns`. |

## 4. Data Model, Tenancy, Migrations and Two-Step Invariant Plan

Every new tenant table carries:
- `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE`
- `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`
- `PRIMARY KEY (org_id, id)`
- `legal_entity_id uuid NOT NULL` with `b_legal_entity` trigger (`ludy_finance.legal_entity_fill`) and restrictive `le_scope` RLS policy
- `SELECT ludy_kernel.apply_tenant_rls('ludy_finance.<table>', ...)` plus role-based restrictive write policies
- `SET search_path = pg_catalog, pg_temp` on every SQL function
- Updates to `org_purge` (keeping append-only accounting records `stock_period_layer`, `stock_move`, `stock_transfer` when moves exist, and purging non-ledger metadata cleanly)
- **Two-step invariant rule (ADR-0045):** Before any migration that creates a new tenant table, land an invariant-only PR first that registers the table in `PENDING_TABLES` and adds its row factory to the RLS/tenancy invariant suite, then land the migration + feature PR. Every migration PR touches `supabase/migrations/` (protected path) and requires an independent fresh-context flagship-tier security review (`TypeName: "research"` on Antigravity) by the Accounting PO plus `Invariant suite (from base)` and `Migration order` green.

### 4.1 Proposed schema additions

1. **Slice 1 (Build 14a) - Costing policy and FIFO layer carry-over:**
   - `ludy_finance.stock_costing_policy`:
     - Columns: `org_id`, `id`, `legal_entity_id`, `fiscal_year int NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100)`, `method text NOT NULL CHECK (method IN ('monthly_weighted_average', 'moving_average', 'fifo'))`, `set_by uuid`, `created_at`, `updated_at`.
     - Unique: `(org_id, legal_entity_id, fiscal_year)`.
     - Guard trigger `stock_costing_policy_guard()`: refuses `INSERT` or `UPDATE` if any `ludy_finance.stock_period` exists for `(org_id, legal_entity_id)` where `EXTRACT(YEAR FROM period_month)::int = NEW.fiscal_year` (`STOCK_COSTING_YEAR_LOCKED`).
   - `ludy_finance.stock_period`:
     - Add column `costing_method text NOT NULL DEFAULT 'monthly_weighted_average' CHECK (costing_method IN ('monthly_weighted_average', 'moving_average', 'fifo'))` so every closed period permanently records which method produced its numbers.
   - `ludy_finance.stock_period_layer` (**append-only**, `ludy_kernel.make_append_only`):
     - Stores the remaining open FIFO cost layers at the end of a closed month so later months never replay full history.
     - Columns: `org_id`, `id`, `legal_entity_id`, `period_id uuid NOT NULL`, `item_id uuid NOT NULL`, `layer_seq int NOT NULL CHECK (layer_seq >= 1)`, `source_date date NOT NULL`, `source_move_id uuid`, `remaining_quantity ludy_finance.quantity NOT NULL CHECK (remaining_quantity > 0)`, `unit_cost numeric(28, 10) NOT NULL CHECK (unit_cost >= 0)`, `remaining_value numeric(20, 4) NOT NULL CHECK (remaining_value >= 0)`.
     - Unique: `(org_id, period_id, item_id, layer_seq)`.
     - Foreign keys: `(org_id, legal_entity_id, period_id) REFERENCES stock_period`, `(org_id, legal_entity_id, item_id) REFERENCES stock_item`, `(org_id, source_move_id) REFERENCES stock_move` (nullable for carried-over opening layers without a single move).
     - **FIFO carry-over mechanics:** When closing month `M` under `fifo`:
       1. Start each item's FIFO queue from the previous closed month's `stock_period_layer` rows (ordered by `layer_seq ASC`), or empty if no prior close.
       2. Process month `M` moves in deterministic order (`move_date ASC`, receipts/valued-in before issues/unvalued-out on the same day, `id ASC`):
          - Each valued stock-in pushes a new layer `{ sourceDate, sourceMoveId, remainingQuantity, unitCost, remainingValue }`.
          - Each stock-out pops from the oldest layer(s) first; rounding remainder at `scale = 0` (whole dong at close) is absorbed on the final consumed slice so `openingValue + inValue - outValue = closingValue` holds identically.
          - A purchase reversal removes/adjusts from its matching layer (or oldest remaining layer if partially consumed, failing with `STOCK_CLOSE_UNPRICED` if insufficient value remains); a sales return re-enters at the original sale move's unit cost (when linked via `return_of_move_id`) or current FIFO/average fallback.
       3. Write all remaining positive layers to `ludy_finance.stock_period_layer` inside the same transaction as `stock_period` and `stock_period_item`.
       4. For `moving_average`, `stock_period_item.closing_quantity` and `closing_value` already carry the exact running balance; no rows are written to `stock_period_layer`.

2. **Slice 2 (Build 14b) - Multiple warehouses:**
   - `ludy_finance.stock_warehouse`:
     - Columns: `org_id`, `id`, `legal_entity_id`, `code text NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$')`, `name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200)`, `address text`, `is_default boolean NOT NULL DEFAULT false`, `active boolean NOT NULL DEFAULT true`, `created_by uuid`, `created_at`, `updated_at`.
     - Unique indexes: `(org_id, legal_entity_id, lower(code))` and partial unique `(org_id, legal_entity_id) WHERE is_default`.
     - Guard: cannot deactivate (`active = false`) while `is_default = true`; command also checks that on-hand quantity in that warehouse is zero before deactivating.
   - `ludy_finance.stock_move`:
     - Add nullable column `warehouse_id uuid` with FK `(org_id, legal_entity_id, warehouse_id) REFERENCES ludy_finance.stock_warehouse (org_id, legal_entity_id, id)`.
     - **Zero-rewrite compatibility:** Existing rows stay `warehouse_id IS NULL` (preserving append-only immutability). All reads coalesce `COALESCE(m.warehouse_id, default_warehouse.id)`. New writes resolve `warehouse_id` to the requested warehouse or the entity's auto-seeded default warehouse.
   - `ludy_finance.stock_count`:
     - Add nullable `warehouse_id uuid` (same composite FK; NULL means entity default warehouse / whole-entity count when only one warehouse exists).
   - `ludy_finance.stock_move_opening_item_uq`:
     - Extend opening stock uniqueness so an entity with multiple warehouses can record opening stock per `(org_id, legal_entity_id, item_id, COALESCE(warehouse_id, default))` once per item/warehouse before moves exist for that pair.

3. **Slice 3 (Build 14c) - Inter-warehouse transfers:**
   - `ludy_finance.stock_transfer`:
     - Columns: `org_id`, `id`, `legal_entity_id`, `transfer_no text NOT NULL`, `transfer_date date NOT NULL`, `from_warehouse_id uuid NOT NULL`, `to_warehouse_id uuid NOT NULL`, `status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'cancelled'))`, `note text`, `created_by uuid`, `confirmed_by uuid`, `confirmed_at timestamptz`, `created_at`, `updated_at`.
     - Constraints: `from_warehouse_id <> to_warehouse_id`, composite FKs to `stock_warehouse (org_id, legal_entity_id, id)`, unique `(org_id, legal_entity_id, transfer_no)`.
     - Guard trigger: confirmed transfers are immutable; cancelled transfers cannot be confirmed; `transfer_date` must not fall in a closed `stock_period`.
   - `ludy_finance.stock_transfer_line`:
     - Columns: `org_id`, `id`, `legal_entity_id`, `transfer_id uuid NOT NULL`, `line_no int NOT NULL CHECK (line_no >= 1)`, `item_id uuid NOT NULL`, `quantity ludy_finance.quantity NOT NULL CHECK (quantity > 0)`.
     - Unique: `(org_id, transfer_id, line_no)` and `(org_id, transfer_id, item_id)` (or `(transfer_id, item_id, lot_id)` once Slice 4 adds nullable `lot_id`).
   - `ludy_finance.stock_move`:
     - Add nullable `transfer_line_id uuid` and `transfer_side text CHECK (transfer_side IN ('out', 'in'))`, extend `source_type` check with `'transfer'` (`transfer_line_id IS NOT NULL AND transfer_side IS NOT NULL AND ((transfer_side = 'out' AND quantity < 0) OR (transfer_side = 'in' AND quantity > 0))` and `amount IS NULL`).
     - Unique partial index `(org_id, transfer_line_id, transfer_side) WHERE source_type = 'transfer'`.
     - When `finance.stock_transfer.confirm` runs under `stockMoveLockKey(orgId, legalEntityId)`, it writes **both** the `'out'` move (negative quantity in `from_warehouse_id`) and the `'in'` move (equal positive quantity in `to_warehouse_id`) in one transaction. Under entity-wide costing, paired transfer moves net to zero at the entity level and carry no GL entry. Reversing a transfer (`finance.stock_transfer.reverse`) writes paired reversal moves for every line in one transaction with a mandatory audit reason.

4. **Slice 4 (Build 14d) - Optional lot and expiry tracking:**
   - `ludy_finance.stock_item`:
     - Add `track_lots boolean NOT NULL DEFAULT false` (updatable by `ludy_tenant`; guard refuses switching `true -> false` if live moves reference a `lot_id` on that item).
   - `ludy_finance.stock_lot`:
     - Columns: `org_id`, `id`, `legal_entity_id`, `item_id uuid NOT NULL`, `lot_code text NOT NULL CHECK (char_length(lot_code) BETWEEN 1 AND 80)`, `manufacture_date date`, `expiry_date date`, `note text`, `active boolean NOT NULL DEFAULT true`, `created_by uuid`, `created_at`, `updated_at`.
     - Constraints: `manufacture_date IS NULL OR expiry_date IS NULL OR expiry_date >= manufacture_date`, unique index `(org_id, legal_entity_id, item_id, lower(lot_code))`, composite FK `(org_id, legal_entity_id, item_id) REFERENCES stock_item`.
   - `ludy_finance.stock_move` and `ludy_finance.stock_transfer_line`:
     - Add nullable `lot_id uuid` with composite FK `(org_id, legal_entity_id, item_id, lot_id) REFERENCES ludy_finance.stock_lot (org_id, legal_entity_id, item_id, id)` (backed by unique constraint on `stock_lot`).
     - Trigger guard on `stock_move`: if `lot_id IS NOT NULL`, the item must have `track_lots = true`; if `item.track_lots = true` and `source_type` is not `'reversal'`, require `lot_id IS NOT NULL` on new moves (allowing historical pre-opt-in moves to remain `lot_id IS NULL`).
   - `ludy_finance.collection_setting`:
     - Add `stock_expiry_warn_days int NOT NULL DEFAULT 30 CHECK (stock_expiry_warn_days BETWEEN 1 AND 365)` (no new table needed, reusing the pattern of `stock_lead_days`).

### 4.2 Commands and Queries Summary

| Slice | Command / Query | Kind / Risk | Access | Purpose |
| --- | --- | --- | --- | --- |
| 14a | `finance.stock_costing.get` | Query | ALL | Read costing method for `(legalEntityId, fiscalYear)` and whether the year is locked. |
| 14a | `finance.stock_costing.set` | Command (R2) | owner, admin | Set costing method for a fiscal year; refused (`STOCK_COSTING_YEAR_LOCKED`) if any month in that year is closed. |
| 14a | `finance.stock.prepare_close` / `close_period` / `close_empty` | Existing (R1 / R3) | Existing | Extended to run the entity's fiscal-year method, include method in `figuresHash`, and persist `stock_period.costing_method` + `stock_period_layer`. |
| 14b | `finance.stock_warehouse.list` | Query | ALL | List warehouses for a legal entity (auto-seeding default if absent on first write, or returning virtual/seeded default). |
| 14b | `finance.stock_warehouse.save` | Command (R1) | owner, admin | Create or rename a warehouse. |
| 14b | `finance.stock_warehouse.set_active` | Command (R1) | owner, admin | Deactivate/reactivate a non-default warehouse with zero balance. |
| 14b | `finance.stock_warehouse.set_default` | Command (R1) | owner, admin | Switch the entity's default warehouse atomically. |
| 14b | `finance.stock.report` / `card` / `export` / `stock_move.list` | Existing queries | ALL | Add optional `warehouseId` filter; omit for entity-wide totals. |
| 14c | `finance.stock_transfer.list` / `get` | Query | ALL | List and inspect internal transfers (with lines and printable slip payload). |
| 14c | `finance.stock_transfer.create` | Command (R1) | owner, admin, member | Create a draft internal transfer between two warehouses of the same legal entity. |
| 14c | `finance.stock_transfer.confirm` | Command (R2) | owner, admin, member | Confirm draft and atomically insert paired `transfer_out` + `transfer_in` `stock_move` rows (refuses if source warehouse lacks stock or date is in a closed month). |
| 14c | `finance.stock_transfer.cancel` | Command (R1) | owner, admin, member | Cancel a draft transfer. |
| 14c | `finance.stock_transfer.reverse` | Command (R2) | owner, admin | Write paired reversal moves for a confirmed transfer (mandatory reason; refused in closed month). |
| 14c | `finance.stock_transfer.suggest_source` | Query | ALL | Deterministic surplus/shortage pairs across warehouses of one legal entity for Ly's rebalancing suggestion. |
| 14d | `finance.stock_lot.list` | Query | ALL | List lots and current on-hand quantity per lot (optionally filtered by `warehouseId`). |
| 14d | `finance.stock_lot.save` | Command (R1) | owner, admin, member | Create or update lot metadata (expiry/manufacture date, note, active). |
| 14d | `finance.stock_lot.fefo_plan` | Query | ALL | Deterministic FEFO lot allocation for a requested item, warehouse, and quantity. |
| 14d | `finance.stock_lot.expiring` | Query | ALL | Deterministic list of lots expiring within `expiryWarnDays` or already expired with positive on-hand balance. |

## 5. Ordered Build Slices (4 Child Issues)

Each slice targets `dev` as an independent issue/PR (with a preceding invariant-only PR whenever a new tenant table is introduced).

### Slice 1 (Build 14a): Per-entity costing method (`monthly_weighted_average`, `moving_average`, `fifo`)

- **Scope:**
  - Pure costing engine (`modules/finance/src/domain/stock-cost.ts` and `stock-close.ts`): support `method: 'monthly_weighted_average' | 'moving_average' | 'fifo'`, deterministic same-day ordering (valued receipts before unvalued issues), exact `decimal.js` arithmetic, whole-dong remainder handling at close, and FIFO layer state in/out (`FifoLayer[]`).
  - Two-step invariant PR + migration for `ludy_finance.stock_costing_policy`, `ludy_finance.stock_period.costing_method`, and append-only `ludy_finance.stock_period_layer`, plus `org_purge` update.
  - Commands/queries: `finance.stock_costing.get`, `finance.stock_costing.set` (locked once any month in the fiscal year is closed), and integration into `stock-report.ts` (`closedMonths`, `figuresOf`, `stockReport`, `stockCard`), `stock-close.ts` (`build`, `fingerprint`, `storePeriod`), and `stock-export.ts` (show active costing method in workbook header).
  - UI: Stock settings section allowing owners/admins to pick the fiscal-year costing method (defaulting to `monthly_weighted_average` with zero setup), showing locked status after first close and Circular 152 note for household entities.
  - **AI part (Ly):** `finance.stock_costing_explain` (`AI_FEATURES` in `packages/agent/src/meter.ts`) explains in plain Vietnamese how the chosen method affects COGS and inventory valuation without stating invented figures; works 100% with AI off.
- **Files touched:**
  - `supabase/migrations/` (protected path: independent flagship security review required), `test/invariant/` (two-step PR first)
  - `packages/kernel-contract/src/stock.ts`, `packages/kernel-contract/src/contract-finance.ts`
  - `modules/finance/src/domain/stock-cost.ts`, `modules/finance/src/domain/stock-close.ts`, `modules/finance/src/stock-close.ts`, `modules/finance/src/stock-report.ts`, `modules/finance/src/stock-settings.ts`, `modules/finance/src/stock-export.ts`
  - `packages/agent/src/meter.ts`, `packages/agent/src/` (costing explanation helper)
  - `apps/app/src/routes/` (stock settings & report method indicator), `apps/app/src/i18n/`
- **Acceptance criteria:**
  1. Existing entities with no policy row default to `monthly_weighted_average` with identical figures to today.
  2. Switching to `moving_average` or `fifo` for an open fiscal year accurately computes provisional reports, stock card balances, and month-close GL proposals (`Dr 632 / Cr 156`), and closing a month persists `stock_period.costing_method` and (for FIFO) `stock_period_layer` so the next month opens from stored layers without full-history replay.
  3. Attempting to change the costing method after any month in that fiscal year is closed fails with `STOCK_COSTING_YEAR_LOCKED` (409) in both command and DB trigger.
  4. Ly explains costing methods through the AI budget meter; all screens and closes work identically with AI off.

### Slice 2 (Build 14b): Multiple warehouses (`stock_warehouse`) and per-warehouse reports

- **Scope:**
  - Two-step invariant PR + migration for `ludy_finance.stock_warehouse` and nullable `warehouse_id` on `ludy_finance.stock_move` and `ludy_finance.stock_count` (preserving append-only history without backfill).
  - Auto-seeded default warehouse (`KHO-CHINH` / `Kho chính`, `is_default = true`) created transparently on first warehouse write or when opening warehouse management, so 1-warehouse SMEs never configure anything.
  - Commands/queries: `finance.stock_warehouse.list`, `.save`, `.set_active`, `.set_default`; optional `warehouseId` on `writeStockMove`, `finance.stock.assign`, `finance.stock.opening.record`, `finance.stock_count.create`, `finance.stock.report`, `finance.stock.card`, `finance.stock_move.list`, and `buildStockWorkbook` (Excel export with warehouse filter label).
  - UI: Warehouse management card in Stock settings (collapsed/minimal for 1-warehouse SMEs), warehouse selector on purchase/sale assignment, opening stock, and counts (shown only when `warehouses.length > 1`), and warehouse filter dropdown on Nhập xuất tồn and Stock Card.
  - **AI part (Ly):** Existing `finance.stock_reorder` surfaces per-warehouse balance context when more than one warehouse is active; works 100% with AI off.
- **Files touched:**
  - `supabase/migrations/` (protected path), `test/invariant/` (two-step PR first)
  - `packages/kernel-contract/src/stock.ts`, `packages/kernel-contract/src/contract-finance.ts`
  - `modules/finance/src/stock.ts`, `modules/finance/src/stock-warehouse.ts` (new), `modules/finance/src/stock-lines.ts`, `modules/finance/src/stock-count.ts`, `modules/finance/src/stock-opening.ts`, `modules/finance/src/stock-report.ts`, `modules/finance/src/stock-export.ts`
  - `apps/app/src/routes/` (stock pages & warehouse selector), `apps/app/src/i18n/`
- **Acceptance criteria:**
  1. A 1-warehouse SME sees no warehouse setup prompt and no extra warehouse dropdown clutter; all historical `warehouse_id IS NULL` moves appear under the auto-seeded default warehouse.
  2. Creating a second warehouse allows assigning purchases, sales, opening stock, and counts to specific warehouses and filtering Nhập xuất tồn, Stock Card, and Excel export by warehouse or across all warehouses.
  3. Deactivating the default warehouse or a warehouse with non-zero on-hand stock is refused.
  4. All tenant RLS, `le_scope`, and cross-entity FK invariants pass in CI.

### Slice 3 (Build 14c): Inter-warehouse transfers and Ly rebalancing suggestions

- **Scope:**
  - Two-step invariant PR + migration for `ludy_finance.stock_transfer`, `ludy_finance.stock_transfer_line`, and extending `ludy_finance.stock_move` (`source_type = 'transfer'`, `transfer_line_id`, `transfer_side`).
  - Commands/queries: `finance.stock_transfer.list`, `.get`, `.create` (R1), `.confirm` (R2, atomically writes paired `-qty` out and `+qty` in moves under `stockMoveLockKey`, refuses if source warehouse lacks stock or month is closed, posts zero GL entry under entity-wide `156`), `.cancel` (R1, draft only), `.reverse` (R2, paired reversal moves with required reason), and `.suggest_source` (deterministic surplus/shortage detector).
  - Printable internal transfer slip ("Phiếu xuất kho kiêm vận chuyển nội bộ") view/print layout from confirmed transfers with entity info, warehouse pair, lines, quantities, and signature blocks.
  - **AI part (Ly):** `finance.stock_transfer_suggest` (`AI_FEATURES` in `packages/agent/src/meter.ts`) turns deterministic surplus/shortage pairs from `finance.stock_transfer.suggest_source` into a plain-Vietnamese rebalancing suggestion card with a one-tap "Tạo phiếu chuyển kho nháp" action (creating a draft only; a human reviews and confirms). Works 100% with AI off (the deterministic low-stock/surplus list still renders).
- **Files touched:**
  - `supabase/migrations/` (protected path), `test/invariant/` (two-step PR first)
  - `packages/kernel-contract/src/stock.ts`, `packages/kernel-contract/src/contract-finance.ts`
  - `modules/finance/src/stock.ts`, `modules/finance/src/stock-transfer.ts` (new), `modules/finance/src/domain/stock-transfer.ts` (new), `modules/finance/src/stock-report.ts`
  - `packages/agent/src/meter.ts`, `packages/agent/src/` (transfer suggestion helper)
  - `apps/app/src/routes/` (transfers tab, printable slip, Ly suggestion card), `apps/app/src/i18n/`
- **Acceptance criteria:**
  1. Confirming a transfer atomically decreases `from_warehouse_id` and increases `to_warehouse_id` by the exact same quantity, leaves entity-wide total quantity and COGS unchanged, and posts no P&L journal entry.
  2. Confirming a transfer with insufficient source stock or dated in a closed stock period is refused.
  3. Confirmed transfers render a clean printable internal transfer slip ("Phiếu xuất kho kiêm vận chuyển nội bộ") and can be reversed only via paired reversal moves with a mandatory audit reason.
  4. Ly suggests rebalancing drafts from deterministic code inputs through the AI budget meter; humans must confirm every transfer, and transfers work 100% with AI off.

### Slice 4 (Build 14d): Optional lot and expiry tracking, FEFO, and expiry warnings

- **Scope:**
  - Two-step invariant PR + migration for `ludy_finance.stock_lot`, `stock_item.track_lots` (default `false`), nullable `lot_id` on `ludy_finance.stock_move` and `ludy_finance.stock_transfer_line`, and `stock_expiry_warn_days` (default 30) on `ludy_finance.collection_setting`.
  - Commands/queries: `finance.stock_lot.list`, `.save`, `.fefo_plan` (deterministic FEFO allocation excluding expired lots by default), `.expiring` (lots expiring within `expiryWarnDays` or already expired with positive balance), and `finance.stock_setting.get` / `.set` extended with `expiryWarnDays`.
  - UI: Opt-in "Theo dõi lô & hạn sử dụng" toggle on item form (default off); lot selector + FEFO suggestion button on stock-in, stock-out, and transfer forms only for lot-tracked items; expiry warning cards on Stock and Home (with >= 44 px mobile touch targets).
  - **AI part (Ly):** `finance.stock_expiry_alert` (`AI_FEATURES` in `packages/agent/src/meter.ts`) summarizes expiring lots and FEFO priorities in plain Vietnamese using deterministic data from `finance.stock_lot.expiring` (no invented quantities or dates); works 100% with AI off.
- **Files touched:**
  - `supabase/migrations/` (protected path), `test/invariant/` (two-step PR first)
  - `packages/kernel-contract/src/stock.ts`, `packages/kernel-contract/src/contract-finance.ts`
  - `modules/finance/src/stock.ts`, `modules/finance/src/stock-lot.ts` (new), `modules/finance/src/domain/stock-lot.ts` (new), `modules/finance/src/stock-transfer.ts`, `modules/finance/src/stock-settings.ts`
  - `packages/agent/src/meter.ts`, `packages/agent/src/` (expiry alert helper)
  - `apps/app/src/routes/` (item form, lot picker, Stock & Home expiry cards), `apps/app/src/i18n/`
- **Acceptance criteria:**
  1. Items with `track_lots = false` (default) have zero lot UI and zero extra steps.
  2. For lot-tracked items, stock-in records lot code and expiry date, `finance.stock_lot.fefo_plan` recommends earliest-expiring non-expired lots first, and expired lots are clearly separated and flagged.
  3. Stock and Home display expiring/expired lot warnings based on `expiryWarnDays` (default 30 days), and Ly summarizes them through the AI budget meter with 100% offline/AI-off fallback.
  4. Cross-item or cross-entity `lot_id` references are rejected by composite foreign keys and RLS.

## 6. Accountant Verification Questions (for #61, Non-Blocking Working Answers)

| # | Question | Non-blocking working answer | Why it matters |
| --- | --- | --- | --- |
| 1 | **Costing scope across multiple warehouses:** Under VAS 02 / TT133 / TT99, is entity-wide costing (one average or FIFO queue per item across all warehouses of a legal entity) acceptable as Ludy's default, or do Vietnamese SMEs commonly require separate per-warehouse unit costs? | Entity-wide costing by default (simpler, zero cost distortion on internal transfers, exact match to GL `156`/`632`). Per-warehouse costing can be added later as an opt-in policy if `#61` requires it. | Decides whether Slice 1/2 needs a per-warehouse cost pool option before pilot. |
| 2 | **Internal transfers across `156` sub-accounts:** If an enterprise tracks two warehouses under different sub-accounts of `156` (for example `1561` vs `1562`, or branch sub-accounts), should an internal transfer post `Dr 156.<to> / Cr 156.<from>`, or is zero GL entry sufficient when `stock_item.stock_account` is shared (`156`)? | Zero GL entry while both warehouses share the item's single `stock_account` (`156`). Sub-account transfer entries are deferred until warehouse-level accounts are requested. | Confirms Slice 3's no-GL-entry rule for internal transfers. |
| 3 | **Internal transfer slip format under Decree 254/2026:** For internal transfers between warehouses of one SME, is Ludy's printable internal transfer slip ("Phiếu xuất kho kiêm vận chuyển nội bộ" / internal note) sufficient for bookkeeping, and when must an SME issue an electronic PXKKVCNB (`X` series) via an e-invoice provider instead? | Printable internal transfer slip for internal bookkeeping in Slice 3; electronic `X`-series PXKKVCNB via e-invoice provider stays separate. | Ensures UI copy clearly states when a tax-coded electronic PXKKVCNB is required during road transport. |
| 4 | **Household business (Circular 152/2025, S2d-HKD) costing method:** Circular 152 Art. 6 prescribes whole-period weighted average for S2d-HKD. Should Ludy warn household entities if they pick `moving_average` or `fifo`, or lock household entities strictly to `monthly_weighted_average`? | Default to `monthly_weighted_average` and show a clear Circular 152 warning (non-blocking until `#61` confirms whether a hard lock is required). | Tunes Slice 1's `finance.stock_costing.set` validation for household entities. |
| 5 | **Sales returns under FIFO / moving average:** When a customer returns goods from an earlier sale (`sale_return` with `return_of_move_id`), should the returned units re-enter stock at the original sale's cost (from the closed/open period) or at the current period's cost? | Re-enter at the original sale move's computed unit cost when available, falling back to the open period's running average if the original sale was unpriced. | Pins exact valuation of partial sales returns in Slice 1's domain engine. |

## 7. Review Checklist Notes (Across All 4 Slices)

1. **Correctness:** Pure `decimal.js` domain modules (`stock-cost.ts`, `stock-close.ts`, `stock-transfer.ts`, `stock-lot.ts`) with deterministic same-day ordering; FIFO layers reconcile identically to `stock_period_item.closing_quantity` and `closing_value`; paired transfer moves always sum to zero across the legal entity.
2. **Security and authorization:** Every write goes through `Runtime.execute()` with explicit risk tiers (`R1` drafts/metadata, `R2` costing policy/transfer confirm/reversal, `R3` month close); every migration PR in `supabase/migrations/` receives an independent fresh-context flagship security review; AI calls stay strictly outside DB transactions under `metered(...)` with zero write capability.
3. **Tenancy:** Every new table (`stock_costing_policy`, `stock_period_layer`, `stock_warehouse`, `stock_transfer`, `stock_transfer_line`, `stock_lot`) uses `(org_id, id)` primary keys, `ludy_kernel.apply_tenant_rls`, `le_scope` restrictive policies, composite `(org_id, legal_entity_id, ...)` foreign keys, and two-step `PENDING_TABLES` invariant registration.
4. **Money:** All amounts (`numeric(20, 4)`), unit costs (`numeric(28, 10)`), and quantities (`numeric(20, 6)`) use SQL `numeric` and `decimal.js` decimal strings; zero JS numbers for financial arithmetic.
5. **Performance:** `stock_period_layer` prevents full-history replay for FIFO across closed months; queries use indexed `(org_id, legal_entity_id, item_id, move_date)` and batched SQL reads (no N+1 per-item or per-lot queries).
6. **Accessibility:** All new stock settings, warehouse filters, transfer forms, printable slips, lot pickers, and Home expiry cards maintain keyboard navigation, explicit `<label htmlFor>`, high-contrast status badges, `aria-live="polite"` coworker states, and >= 44 px (`min-h-11`) tap targets on phone viewports.
