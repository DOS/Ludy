# Marketplace Stock Write-Back (Build 14e, Refs #2525, #2499)

- **Status:** Owner-approved design (2026-12-08)
- **Parent epic:** [#2525](https://github.com/DOS/Ludy/issues/2525) (Build 14e, extending [stock-warehouses-and-costing.md](stock-warehouses-and-costing.md) and [ADR-0045](../adr/0045-stock-and-marketplace-orders.md))
- **Decider:** Owner (JOY), who approved reopening marketplace stock write-back for Shopee, TikTok Shop, and Lazada on 2026-12-08 in the Accounting PO session with strict anti-oversell, anti-zero-out, and rate-limit safety controls.

## 1. SME Fit Gate and Product Scope

1. **Fit:** Multi-channel SMEs and household businesses in Vietnam sell the same physical inventory across Shopee, TikTok Shop, Lazada, and offline sales daily. Without pushing available stock back from Ludy's real warehouse ledger, sellers either oversell (incurring platform penalties) or manually update three seller centers by hand.
2. **Smallest slice:** Works out of the box with zero surprise writes. Write-back stays **off by default** at both the deployment level (`MARKETPLACE_STOCK_WRITEBACK_PROVIDERS`, defaulting to empty, with `sandbox` available for offline testing) and per connection (`stock_writeback_enabled = false`). A seller opts in per connection, maps only the SKUs they want to sync, previews exact quantities and warnings, and confirms before any external write runs.
3. **AI part named:** Ly (`finance.marketplace_stock_anomaly` in `packages/agent/src/meter.ts`) summarizes blocked or risky write-back items (oversell risk from unconfirmed/unassigned orders, sudden zero-out warnings, negative book balances, or ambiguous/failed pushes) in plain Vietnamese from deterministic preview and batch data. Calls go through the AI budget meter; mapping, preview, and push work 100% with AI off; a person approves every external stock write (`R2 external`, never invoked directly by an agent).

## 2. Core Safety Invariants (MISA AMIS Push Model)

A wrong write-back count can either oversell stock or zero out an active shop listing. Every slice enforces six fail-closed invariants modeled on `modules/finance/src/misa-amis-push.ts` and `apps/kernel/src/misa-amis-push-job.ts`:

1. **Read-only order adapters stay untouched:** Existing order/income readers (`apps/kernel/src/marketplace-shopee.ts`, `marketplace-tiktok.ts`, `marketplace-lazada.ts`) remain strictly read-only (`marketplace-lazada.test.ts` GET-only invariant is never weakened). Stock write-back lives in a dedicated write-only port (`MarketplaceStockWriter`) and separate dormant modules (`marketplace-shopee-stock.ts`, `marketplace-tiktok-stock.ts`, `marketplace-lazada-stock.ts`).
2. **Dedicated egress-allowlisted queue and kill-switch:** Stock writes run exclusively on a dedicated worker queue `QUEUES.marketplaceStockPush` (`finance-marketplace-stock-push`, `QUEUE_EGRESS = ['provider:marketplace']`) with `DEPS_REACH['channels.marketplaceStockWriters'] = ['provider:marketplace']` pre-registered in Step 0 of `apps/kernel/test/invariant/job-egress.ts`. Real platform writers are dormant unless explicitly enabled in `MARKETPLACE_STOCK_WRITEBACK_PROVIDERS` and the connection has `stock_writeback_enabled = true`.
3. **Explicit SKU listing mapping (`ludy_finance.marketplace_stock_listing`):** Inbound `stock_alias` rows map platform text to Ludy items, not outbound platform product/variation IDs. Write-back uses an explicit per-connection mapping table linking `(stock_item_id, warehouse_id NULLABLE)` to `(marketplace_connection_id, platform_item_id, platform_sku_id, platform_warehouse_id NULLABLE, seller_sku, safety_buffer, enabled)`.
4. **Deterministic pushable quantity and fail-closed blockers:** All stock arithmetic uses `decimal.js` (`money()`):
   - `on_hand` is summed from `ludy_finance.stock_move` for the mapped item and warehouse (or entity-wide when `warehouse_id IS NULL`; legacy `NULL` warehouse rows fold into the entity's default warehouse).
   - `pushable = max(0, floor(on_hand - safety_buffer))` (always a non-negative integer; never negative).
   - Fail-closed item blockers prevent pushing bad numbers:
     - `BLOCKED_NEGATIVE_STOCK`: `on_hand < 0` (stock book is out of sync; fix stock before pushing).
     - `BLOCKED_UNCONFIRMED_ORDERS`: the connection has unconfirmed or unassigned `channel_order_line` rows for that item (otherwise Ludy has not deducted pending orders yet, which would oversell).
     - `BLOCKED_WRITEBACK_DISABLED`: connection `stock_writeback_enabled = false` or deployment provider flag is off.
   - Explicit warning `WARN_ZERO_OUT`: raised when `pushable === 0` and `last_pushed_quantity > 0`, surfaced clearly in preview so the owner consciously confirms before zeroing a live listing.
5. **Digest-bound human approval (`R2 external`):** `finance.marketplace_stock.preview` computes exact per-listing quantities, blockers, warnings, and a SHA-256 `batchDigest`. `finance.marketplace_stock.push_queue` (`risk: 'R2'`, `sideEffect: 'external'`, `access: ['owner', 'admin']`) recomputes live preview inside the transaction and throws `MARKETPLACE_STOCK_PUSH_STALE` (409) if `batchDigest` no longer matches, preventing stale stock writes.
6. **Commit-before-send worker execution, rate limiting, and ambiguous fate:**
   - Worker calls `finance.marketplace_stock.push_begin` (`system`, `R2 external`) to commit each item row as `sending` BEFORE calling the platform API.
   - HTTP calls use `hostBoundFetch` (`apps/kernel/src/marketplace-adapter-kit.ts`, strict HTTPS, zero redirects, allowlisted hosts `partner.shopeemobile.com`, `open-api.tiktokglobalshop.com`, `api.lazada.vn`), reusing existing HMAC signing and token refreshers.
   - Per-platform pacing obeys platform limits: 1 req/s for Shopee and Lazada, 350 ms spacing for TikTok Shop, with bounded exponential backoff on HTTP 429 (`Retry-After` respected).
   - Worker calls `finance.marketplace_stock.push_record` (`system`, `R1 internal`) to record `succeeded`, `failed` (clean 4xx/business rejection), or `ambiguous` (timeout, 5xx, or connection drop after send). Ambiguous items are never blindly retried automatically; a person reviews and re-previews before retrying.

## 3. Schema, Tenancy, `org_purge`, and Two-Step Invariants

Every new tenant table has `org_id uuid NOT NULL`, `PRIMARY KEY (org_id, id)`, `ludy_kernel.apply_tenant_rls(..., true)`, restrictive `le_scope` and role policies, `b_legal_entity` trigger, leading indexes on every FK, `EXPORT_TABLES` registration in `packages/kernel/src/offboarding.ts`, and `org_purge` coverage. All functions set `SET search_path = pg_catalog, pg_temp` and revoke `EXECUTE` from non-owner roles.

1. **`ludy_finance.marketplace_connection` (alter):**
   - Add `stock_writeback_enabled boolean NOT NULL DEFAULT false` (`GRANT UPDATE (stock_writeback_enabled)` to `ludy_tenant`; changed only by owner/admin via `R2` command).
2. **`ludy_finance.marketplace_stock_listing` (new):**
   - Columns: `org_id`, `id`, `legal_entity_id`, `connection_id uuid NOT NULL`, `item_id uuid NOT NULL`, `warehouse_id uuid NULL`, `platform_item_id text NOT NULL`, `platform_sku_id text NOT NULL`, `platform_warehouse_id text NULL`, `seller_sku text NULL`, `safety_buffer integer NOT NULL DEFAULT 0 CHECK (safety_buffer >= 0 AND safety_buffer <= 1000000)`, `enabled boolean NOT NULL DEFAULT true`, `last_pushed_quantity integer NULL`, `last_pushed_at timestamptz NULL`, `created_by uuid`, `created_at`, `updated_at`.
   - Unique index on `(org_id, connection_id, platform_item_id, platform_sku_id)`.
   - Composite FKs to `marketplace_connection (org_id, legal_entity_id, id)`, `stock_item (org_id, legal_entity_id, id)`, and nullable `stock_warehouse (org_id, legal_entity_id, id)`, each with a non-partial leading index.
   - Grants: `SELECT, INSERT` and column-level `UPDATE` (including `updated_at`) for `ludy_tenant` (`owner, admin, member` write; `viewer` read only; no `DELETE`).
3. **`ludy_finance.marketplace_stock_push_batch` (new):**
   - Columns: `org_id`, `id`, `legal_entity_id`, `connection_id uuid NOT NULL`, `batch_digest text NOT NULL`, `status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'partial', 'failed'))`, `requested_by uuid`, `requested_at timestamptz`, `completed_at timestamptz`, `total_items integer NOT NULL`, `succeeded_items integer NOT NULL DEFAULT 0`, `failed_items integer NOT NULL DEFAULT 0`, `ambiguous_items integer NOT NULL DEFAULT 0`, `created_at`, `updated_at`.
   - Grants: `SELECT, INSERT` and column-level `UPDATE (status, completed_at, succeeded_items, failed_items, ambiguous_items, updated_at)` for `ludy_tenant` (no `DELETE`).
4. **`ludy_finance.marketplace_stock_push_item` (new):**
   - Columns: `org_id`, `id`, `legal_entity_id`, `batch_id uuid NOT NULL`, `listing_id uuid NOT NULL`, `item_id uuid NOT NULL`, `warehouse_id uuid NULL`, `expected_on_hand numeric(18, 4) NOT NULL`, `safety_buffer integer NOT NULL`, `pushed_quantity integer NOT NULL CHECK (pushed_quantity >= 0)`, `status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'succeeded', 'failed', 'ambiguous'))`, `error_code text NULL`, `provider_request_id text NULL`, `sent_at timestamptz NULL`, `completed_at timestamptz NULL`, `created_at`, `updated_at`.
   - Grants: `SELECT, INSERT` and column-level `UPDATE (status, error_code, provider_request_id, sent_at, completed_at, updated_at)` for `ludy_tenant` (no `DELETE`).

**Two-step invariant rule:** Before the migration PR lands, a Step 0 invariant-only PR pre-registers `ludy_finance.marketplace_stock_listing`, `ludy_finance.marketplace_stock_push_batch`, and `ludy_finance.marketplace_stock_push_item` in `PENDING_TABLES`, `MEMBER_VY_UNREACHED`, and `ROW_FACTORIES` of `apps/kernel/test/invariant/rls-matrix.db.test.ts`, plus `channels.marketplaceStockWriters` / `QUEUES.marketplaceStockPush` in `apps/kernel/test/invariant/job-egress.ts` and `docs/security/invariant-suite.md`.

## 4. Commands, Queries, and Ly AI Coworker

| Slice | Command / Query | Kind / Risk | Access | Purpose |
| --- | --- | --- | --- | --- |
| 14e-1 | `finance.marketplace_connection.set_stock_writeback` | Command (R2 internal) | owner, admin | Enable or disable stock write-back opt-in for a marketplace connection. |
| 14e-1 | `finance.marketplace_stock_listing.list` | Query | ALL | List mapped platform listings for a connection/entity with current Ludy on-hand and last push status. |
| 14e-1 | `finance.marketplace_stock_listing.save` | Command (R1 internal) | owner, admin, member | Create or update a SKU listing mapping (`itemId`, `warehouseId?`, `platformItemId`, `platformSkuId`, `platformWarehouseId?`, `sellerSku?`, `safetyBuffer`, `enabled`). |
| 14e-1 | `finance.marketplace_stock.preview` | Query | ALL | Deterministic calculation of pushable quantities, blockers, `WARN_ZERO_OUT` flags, and `batchDigest`. |
| 14e-1 | `finance.marketplace_stock.push_queue` | Command (R2 external) | owner, admin | Verify live `batchDigest`, create push batch + items, and enqueue `QUEUES.marketplaceStockPush` job. |
| 14e-1 | `finance.marketplace_stock.push_list` / `.push_get` | Query | ALL | Read push batch history and per-item outcomes (`succeeded`, `failed`, `ambiguous`). |
| 14e-1 | `finance.marketplace_stock.push_begin` | Command (R2 external) | system | Worker commit-before-send transition (`queued -> sending`). |
| 14e-1 | `finance.marketplace_stock.push_record` | Command (R1 internal) | system | Worker outcome recording (`sending -> succeeded/failed/ambiguous`) and batch roll-up. |
| 14e-3 | `finance.marketplace_stock_anomaly` | AI Feature (`AI_FEATURES`) | ALL (read) | Ly summarizes preview blockers, zero-out warnings, and failed/ambiguous push batches in plain Vietnamese (bounded HTML regex, budget-metered, deterministic AI-off fallback). |

## 5. Ordered Build Slices (3 Child Issues)

### Slice 1 (Build 14e-1): SKU Listing Mapping, Deterministic Preview, and Sandbox Push Core
- Step 0 invariant pre-registration PR (`rls-matrix.db.test.ts`, `job-egress.ts`, `docs/security/invariant-suite.md`).
- Step 1 migration (`marketplace_stock_listing`, `marketplace_stock_push_batch`, `marketplace_stock_push_item`, `marketplace_connection.stock_writeback_enabled`, `org_purge` restatement, `EXPORT_TABLES`).
- Pure deterministic calculator `modules/finance/src/marketplace-stock-calc.ts` (`decimal.js`, `batchDigest`, blockers, zero-out warnings).
- Commands/queries (`set_stock_writeback`, `listing.list`/`.save`, `preview`, `push_queue`, `push_list`/`.push_get`, `push_begin`, `push_record`), `MarketplaceStockWriter` port, offline `sandbox` writer, worker job handler on `QUEUES.marketplaceStockPush`, RPC routes, unit + DB tests.

### Slice 2 (Build 14e-2): Dormant Platform Stock Writers (Shopee, TikTok Shop, Lazada)
- Separate write-only modules (`apps/kernel/src/marketplace-shopee-stock.ts`, `marketplace-tiktok-stock.ts`, `marketplace-lazada-stock.ts`) using `hostBoundFetch` and existing HMAC signers + token refreshers:
  - Shopee: `POST /api/v2/product/update_stock` (`partner.shopeemobile.com`, 1 req/s spacing).
  - TikTok Shop: `POST /product/202309/products/{product_id}/inventory/update` (`open-api.tiktokglobalshop.com`, 350 ms spacing).
  - Lazada: `POST /product/stock/sellable/adjust` or `/product/price_quantity/update` (`api.lazada.vn`, 1 req/s spacing).
- Per-platform rate pacing, HTTP 429 `Retry-After` backoff, `ambiguous` fate classification on network drop / timeout / 5xx, dormant behind `MARKETPLACE_STOCK_WRITEBACK_PROVIDERS` env flag (default empty until live partner checks `#2522`, `#2523`, `#5491` complete).
- Comprehensive mocked HTTP contract tests verifying signing, host allowlist, zero redirects, rate spacing, 429 backoff, and ambiguous handling without touching existing read-only order adapters.

### Slice 3 (Build 14e-3): Marketplace Stock Write-Back UI, Approval Preview, and Ly Anomaly Brief
- Stock / Integrations UI: per-connection opt-in switch (`stock_writeback_enabled`, owner/admin only), SKU listing mapping editor (item, warehouse, platform item/SKU IDs, safety buffer, active switch), Preview & Approve modal (shows exact on-hand -> pushable delta, blockers, zero-out warnings, and digest-bound `R2` confirm button), and push batch history with clear `ambiguous` / `failed` status badges.
- Ly coworker `finance.marketplace_stock_anomaly` wired across all 7 AI registration points with bounded HTML regex, injection guards, budget meter, and full deterministic AI-off fallback.
- Accessible UI (`>= 44 px` mobile touch targets, sentence-case Vietnamese, semantic Tailwind tokens).

## 6. Verification and Rollout Gate

- **Automated CI:** Every slice passes Lint/typecheck/build, Invariant suite (from base), Core invariants, all DB test shards, Unit tests, Playwright E2E, CodeQL, Docs check, and Secret scan, plus independent flagship Security Review and Platform PO Shared-Core Review.
- **Live partner rollout:** Real platform writers remain dormant (`MARKETPLACE_STOCK_WRITEBACK_PROVIDERS` empty) until partner app credentials and live API checks (`#2522`, `#2523`, `#5491`) are verified by the owner.
