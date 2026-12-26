// SPDX-License-Identifier: AGPL-3.0-only
// finance.inventory_health.workbench (Wave 8C-1, issue #11094):
// Read-only composite Inventory Capital Health query for ONE legal entity under caller RLS
// (org_id + ctx_le_scope()). Reuses domain/stock-cost.ts, closedMonths, readStockCostingMethod,
// and leakproof prefixConditionSql (COLLATE pg_catalog.ucs_basic) across 2 parallel Promise.all
// stages with bounded LIMIT 2001, LATERAL LIMIT 1 backward index seeks on stock_move_item_idx
// + stock_move_reversal_uq, and bounded pending [DPHTK:] proposal detection on ludy_kernel.proposal.
// Zero DB writes, zero migrations, zero protected paths.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  INVENTORY_HEALTH_ITEMS_MAX,
  JOURNAL_VOUCHER_COMMAND,
  inventoryProvisionKey,
  zId,
  zLedgerPeriod,
  zLocalDate,
  type AccountingRegime,
  type FinanceInventoryHealthOut,
  type StockCostingMethod,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgBookCurrency } from './book-currency.ts';
import {
  buildInventoryHealthWorkbench,
  inventoryHealthAccountsFor,
  resolveUnclosedUpperMonth,
  selectUnclosedMonths,
  type InventoryHealthSkuInput,
} from './domain/inventory-health.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { canonical, minorUnits } from './domain/money.ts';
import { monthEnd } from './domain/stock-close.ts';
import {
  foldOpenMonthsWithLayers,
  monthFiguresWithLayers,
  nextMonth,
  previousMonth,
  type CostMove,
  type FifoLayer,
  type OpeningBalance,
} from './domain/stock-cost.ts';
import {
  daysInclusive,
  effectiveFlowTo,
  isPeriodNotStarted,
} from './domain/working-capital.ts';
import { fiscalYearEndMonthForPeriod } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, periodLockedThrough } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import { readStockCostingMethod } from './stock-costing.ts';
import {
  closedMonths,
  costOf,
  resolvePriorMoveContext,
  type ClosedMonths,
  type StockCostMoveRow,
} from './stock-report.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ZERO = money('0');

export const zFinanceInventoryHealthInput = z.strictObject({
  /** YYYY-MM, YYYY-Qn, or YYYY; omitted defaults to the current YYYY-MM in database time. */
  period: zLedgerPeriod.optional(),
  /** As-of date for GL and stock health (clamped to <= today); omitted defaults to min(period.to, today). */
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type FinanceInventoryHealthInput = z.infer<typeof zFinanceInventoryHealthInput>;

interface GlInventoryBalances {
  gl152: string;
  gl153: string;
  gl155: string;
  gl156: string;
  existingProvision2294: string;
  waitingShortage1381: string;
}

/** Q1: Single sargable GL balance aggregate on regime inventory accounts, provision, and dedicated shortage suspense (VN 1381) as of `asOf`. */
async function readGlInventoryBalances(
  ctx: QueryContext,
  entity: string,
  asOf: string,
  regime: AccountingRegime,
): Promise<GlInventoryBalances> {
  const accounts = inventoryHealthAccountsFor(regime);
  const shortageSelectSql =
    accounts.shortage !== null
      ? sql`COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('l.account_code'), accounts.shortage)}), 0)::text`
      : sql`'0'::text`;
  const shortageWhereSql =
    accounts.shortage !== null
      ? sql`OR ${prefixConditionSql(sql.ref('l.account_code'), accounts.shortage)}`
      : sql``;
  const { rows } = await sql<{
    gl_152: string;
    gl_153: string;
    gl_155: string;
    gl_156: string;
    provision_2294: string;
    shortage_1381: string;
  }>`
    SELECT
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('l.account_code'), accounts.rawMaterials)}), 0)::text AS gl_152,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('l.account_code'), accounts.toolsOrWip)}), 0)::text AS gl_153,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('l.account_code'), accounts.finishedGoods)}), 0)::text AS gl_155,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('l.account_code'), accounts.merchandise)}), 0)::text AS gl_156,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${prefixConditionSql(sql.ref('l.account_code'), accounts.provision)}), 0)::text AS provision_2294,
      ${shortageSelectSql} AS shortage_1381
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry j
      ON j.org_id = l.org_id AND j.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND j.entry_date <= ${asOf}::date
      AND (
        ${prefixConditionSql(sql.ref('l.account_code'), accounts.rawMaterials)}
        OR ${prefixConditionSql(sql.ref('l.account_code'), accounts.toolsOrWip)}
        OR ${prefixConditionSql(sql.ref('l.account_code'), accounts.finishedGoods)}
        OR ${prefixConditionSql(sql.ref('l.account_code'), accounts.merchandise)}
        OR ${prefixConditionSql(sql.ref('l.account_code'), accounts.provision)}
        ${shortageWhereSql}
      )`.execute(ctx.trx);

  const row = rows[0];
  return {
    gl152: canonical(money(row?.gl_152 ?? '0')),
    gl153: canonical(money(row?.gl_153 ?? '0')),
    gl155: canonical(money(row?.gl_155 ?? '0')),
    gl156: canonical(money(row?.gl_156 ?? '0')),
    existingProvision2294: canonical(money(row?.provision_2294 ?? '0')),
    waitingShortage1381: canonical(money(row?.shortage_1381 ?? '0')),
  };
}

/** Q2: Period net COGS (debit - credit) excluding P&L summary closing entries (911% in VN, 8900% in Global) in [from, flowTo]. */
async function readPeriodCogs(
  ctx: QueryContext,
  entity: string,
  from: string,
  flowTo: string,
  regime: AccountingRegime,
): Promise<string> {
  const accounts = inventoryHealthAccountsFor(regime);
  const { rows } = await sql<{ cogs: string }>`
    WITH entry_rollup AS (
      SELECT
        e.id,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), accounts.pnlSummary)}) AS touches_pnl_summary,
        COALESCE(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), accounts.cogs)}), 0) AS net_cogs
      FROM ludy_finance.journal_entry e
      JOIN ludy_finance.journal_line jl
        ON jl.org_id = e.org_id
       AND jl.legal_entity_id = e.legal_entity_id
       AND jl.entry_id = e.id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${from}::date
        AND e.entry_date <= ${flowTo}::date
        AND (
          ${prefixConditionSql(sql.ref('jl.account_code'), accounts.cogs)}
          OR ${prefixConditionSql(sql.ref('jl.account_code'), accounts.pnlSummary)}
        )
      GROUP BY e.id
    )
    SELECT COALESCE(pg_catalog.sum(er.net_cogs), 0)::text AS cogs
    FROM entry_rollup er
    WHERE er.touches_pnl_summary IS NOT TRUE`.execute(ctx.trx);

  return canonical(money(rows[0]?.cogs ?? '0'));
}

/** Q4c: Read latest closed stock_period months on or before `asOfMonth` and `closedBaseMonth`. */
async function readLastClosedStockMonths(
  ctx: QueryContext,
  entity: string,
  asOfMonth: string,
  closedBaseMonth: string,
): Promise<{ lastClosedMonth: string | null; snapshotMonth: string | null }> {
  const { rows } = await sql<{
    last_closed_month: string | null;
    snapshot_month: string | null;
  }>`
    SELECT
      pg_catalog.max(pg_catalog.to_char(p.period_month, 'YYYY-MM')) AS last_closed_month,
      pg_catalog.max(pg_catalog.to_char(p.period_month, 'YYYY-MM'))
        FILTER (WHERE p.period_month <= ${`${closedBaseMonth}-01`}::date) AS snapshot_month
    FROM ludy_finance.stock_period p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.legal_entity_id = ${entity}::uuid
      AND p.period_month <= ${`${asOfMonth}-01`}::date`.execute(ctx.trx);

  return {
    lastClosedMonth: rows[0]?.last_closed_month ?? null,
    snapshotMonth: rows[0]?.snapshot_month ?? null,
  };
}

/** Q5a: Open stock moves up to `asOf` (inclusive) for bounded `itemIds` since `from` (inclusive). */
async function readOpenMovesUpToDate(
  ctx: QueryContext,
  entity: string,
  itemIds: readonly string[],
  asOf: string,
  from: string | undefined,
): Promise<StockCostMoveRow[]> {
  if (itemIds.length === 0) return [];
  if (from !== undefined && from > asOf) return [];
  const { rows } = await sql<StockCostMoveRow>`
    SELECT
      m.id::text AS id,
      m.item_id::text AS item_id,
      m.warehouse_id::text AS warehouse_id,
      m.move_date::text AS move_date,
      m.quantity::text AS quantity,
      m.source_type,
      m.document_id::text AS document_id,
      m.line_no,
      m.reverses_move_id::text AS reverses_move_id,
      m.return_of_move_id::text AS return_of_move_id,
      m.is_opening,
      (m.source_type = 'transfer' OR (m.source_type = 'reversal' AND rev_orig.source_type = 'transfer')) AS is_transfer_move,
      CASE
        WHEN m.source_type = 'document_line' THEN (
          SELECT l.amount::text
          FROM ludy_finance.purchase_line l
          JOIN ludy_finance.purchase_document d ON d.org_id = l.org_id AND d.id = l.document_id
          WHERE l.org_id = m.org_id
            AND l.document_id = m.document_id
            AND l.line_no = m.line_no
            AND d.direction = 'purchase'
        )
        WHEN m.source_type = 'count' THEN m.amount::text
        WHEN m.source_type = 'manual' AND m.amount IS NOT NULL THEN m.amount::text
        WHEN m.source_type = 'reversal' THEN (
          SELECT (-l.amount)::text
          FROM ludy_finance.stock_move o
          JOIN ludy_finance.purchase_line l ON l.org_id = o.org_id AND l.document_id = o.document_id AND l.line_no = o.line_no
          JOIN ludy_finance.purchase_document d ON d.org_id = l.org_id AND d.id = l.document_id
          WHERE o.org_id = m.org_id
            AND o.id = m.reverses_move_id
            AND o.source_type = 'document_line'
            AND d.direction = 'purchase'
        )
      END AS value
    FROM ludy_finance.stock_move m
    LEFT JOIN ludy_finance.stock_move rev_orig
      ON m.source_type = 'reversal'
     AND rev_orig.org_id = m.org_id
     AND rev_orig.id = m.reverses_move_id
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.legal_entity_id = ${entity}::uuid
      AND m.item_id = ANY(${sql.val([...itemIds])}::uuid[])
      AND m.move_date <= ${asOf}::date
      ${from !== undefined ? sql`AND m.move_date >= ${from}::date` : sql``}
    ORDER BY m.item_id, m.move_date, m.id`.execute(ctx.trx);

  return rows;
}

/** Q5b: Distinct ended stock move months strictly after `lastClosedMonth` through `min(previousMonth(today), asOfMonth)`. */
async function readUnclosedMoveMonths(
  ctx: QueryContext,
  entity: string,
  lastClosedMonth: string | null,
  today: string,
  asOf: string,
): Promise<string[]> {
  const upperMonth = resolveUnclosedUpperMonth(today, asOf);
  const startMonth = lastClosedMonth !== null ? nextMonth(lastClosedMonth) : null;
  if (startMonth !== null && startMonth > upperMonth) return [];

  const upperMonthEnd = monthEnd(upperMonth);
  const upperDate = upperMonthEnd < asOf ? upperMonthEnd : asOf;
  const startDate = startMonth !== null ? `${startMonth}-01` : undefined;
  if (startDate !== undefined && startDate > upperDate) return [];

  const { rows } = await sql<{ month: string }>`
    SELECT DISTINCT pg_catalog.to_char(m.move_date, 'YYYY-MM') AS month
    FROM ludy_finance.stock_move m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.legal_entity_id = ${entity}::uuid
      AND m.move_date <= ${upperDate}::date
      ${startDate !== undefined ? sql`AND m.move_date >= ${startDate}::date` : sql``}
    ORDER BY month ASC`.execute(ctx.trx);

  return selectUnclosedMonths(
    rows.map((r) => r.month),
    lastClosedMonth,
    today,
    asOf,
  );
}

/**
 * Q6a: Batched LATERAL LIMIT 1 backward index seeks on stock_move_item_idx + stock_move_reversal_uq
 * for each SKU's latest non-reversed outward move (excluding transfer/reversal/count) and
 * latest non-reversed inward move (excluding transfer/reversal) on or before `asOf`.
 */
async function readItemActivityDates(
  ctx: QueryContext,
  entity: string,
  itemIds: readonly string[],
  asOf: string,
): Promise<Map<string, { lastOutDate: string | null; lastInDate: string | null }>> {
  const out = new Map<string, { lastOutDate: string | null; lastInDate: string | null }>();
  if (itemIds.length === 0) return out;

  const { rows } = await sql<{
    item_id: string;
    last_out_date: string | null;
    last_in_date: string | null;
  }>`
    SELECT
      u.item_id::text AS item_id,
      lo.move_date::text AS last_out_date,
      li.move_date::text AS last_in_date
    FROM pg_catalog.unnest(${sql.val([...itemIds])}::uuid[]) AS u(item_id)
    LEFT JOIN LATERAL (
      SELECT m.move_date
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.item_id = u.item_id
        AND m.move_date <= ${asOf}::date
        AND m.quantity < 0
        AND m.source_type NOT IN ('transfer', 'reversal', 'count')
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id
            AND rm.legal_entity_id = m.legal_entity_id
            AND rm.reverses_move_id IS NOT NULL
            AND rm.reverses_move_id = m.id
            AND rm.move_date <= ${asOf}::date
        )
      ORDER BY m.move_date DESC
      LIMIT 1
    ) lo ON true
    LEFT JOIN LATERAL (
      SELECT m.move_date
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.item_id = u.item_id
        AND m.move_date <= ${asOf}::date
        AND m.quantity > 0
        AND m.source_type NOT IN ('transfer', 'reversal')
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id
            AND rm.legal_entity_id = m.legal_entity_id
            AND rm.reverses_move_id IS NOT NULL
            AND rm.reverses_move_id = m.id
            AND rm.move_date <= ${asOf}::date
        )
      ORDER BY m.move_date DESC
      LIMIT 1
    ) li ON true`.execute(ctx.trx);

  for (const r of rows) {
    out.set(r.item_id, {
      lastOutDate: r.last_out_date,
      lastInDate: r.last_in_date,
    });
  }
  return out;
}

/**
 * Q6b: Batched LATERAL LIMIT 1 backward index seek strictly for negative-stock SKUs to resolve
 * the unit cost of each SKU's latest non-reversed valued receipt on or before `asOf`.
 */
async function readLastValuedReceiptUnitCosts(
  ctx: QueryContext,
  entity: string,
  negativeItemIds: readonly string[],
  asOf: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (negativeItemIds.length === 0) return out;

  const { rows } = await sql<{
    item_id: string;
    receipt_amount: string | null;
    receipt_quantity: string | null;
  }>`
    SELECT
      u.item_id::text AS item_id,
      lr.receipt_amount::text AS receipt_amount,
      lr.receipt_quantity::text AS receipt_quantity
    FROM pg_catalog.unnest(${sql.val([...negativeItemIds])}::uuid[]) AS u(item_id)
    LEFT JOIN LATERAL (
      SELECT
        CASE
          WHEN m.source_type = 'document_line' THEN l.amount
          ELSE m.amount
        END AS receipt_amount,
        m.quantity AS receipt_quantity
      FROM ludy_finance.stock_move m
      LEFT JOIN ludy_finance.purchase_line l
        ON m.source_type = 'document_line'
       AND l.org_id = m.org_id
       AND l.document_id = m.document_id
       AND l.line_no = m.line_no
      LEFT JOIN ludy_finance.purchase_document d
        ON m.source_type = 'document_line'
       AND d.org_id = l.org_id
       AND d.id = l.document_id
       AND d.direction = 'purchase'
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.item_id = u.item_id
        AND m.move_date <= ${asOf}::date
        AND m.quantity > 0
        AND m.source_type IN ('document_line', 'manual', 'count')
        AND (
          (m.source_type = 'document_line' AND d.id IS NOT NULL AND l.amount > 0)
          OR (m.source_type IN ('manual', 'count') AND m.amount IS NOT NULL AND m.amount > 0)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id
            AND rm.legal_entity_id = m.legal_entity_id
            AND rm.reverses_move_id IS NOT NULL
            AND rm.reverses_move_id = m.id
            AND rm.move_date <= ${asOf}::date
        )
      ORDER BY m.move_date DESC, m.id DESC
      LIMIT 1
    ) lr ON true`.execute(ctx.trx);

  for (const r of rows) {
    if (r.receipt_amount !== null && r.receipt_quantity !== null) {
      const amount = money(r.receipt_amount);
      const qty = money(r.receipt_quantity);
      if (amount.gt(ZERO) && qty.gt(ZERO)) {
        out.set(r.item_id, canonical(amount.div(qty).toDecimalPlaces(6, Decimal.ROUND_HALF_UP)));
      }
    }
  }
  return out;
}

/** Q7: Bounded scan on ludy_kernel.proposal (proposal_status_idx / proposal_command_pending_idx) for pending [DPHTK:<asOf>]. */
async function readPendingProvisionProposalId(
  ctx: QueryContext,
  entity: string,
  proposalTag: string,
): Promise<string | null> {
  const { rows } = await sql<{ id: string }>`
    SELECT p.id::text AS id
    FROM ludy_kernel.proposal p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.status = 'pending'
      AND p.command = ${JOURNAL_VOUCHER_COMMAND}
      AND p.legal_entity_id = ${entity}::uuid
      AND pg_catalog.strpos(
        pg_catalog.lower(COALESCE(p.payload ->> 'description', '')),
        pg_catalog.lower(${proposalTag})
      ) > 0
    ORDER BY p.created_at DESC
    LIMIT 1`.execute(ctx.trx);

  return rows[0]?.id ?? null;
}

const EMPTY_CLOSED: ClosedMonths = {
  lastByEntity: new Map(),
  methodByEntity: new Map(),
  snapshots: new Map(),
  layers: new Map(),
};

function oldestPositiveLayerDate(layers: readonly FifoLayer[] | undefined): string | null {
  if (!layers || layers.length === 0) return null;
  let oldest: string | null = null;
  for (const layer of layers) {
    if (!money(layer.remainingQuantity).gt(ZERO)) continue;
    if (oldest === null || layer.sourceDate < oldest) {
      oldest = layer.sourceDate;
    }
  }
  return oldest;
}

/**
 * Resolves the start date of the current on-hand positive stock cycle:
 * - Under FIFO with genuine cost layers, returns the oldest remaining positive layer's `sourceDate`.
 * - Otherwise scans non-transfer open moves from `opening` to find the latest non-reversal receipt
 *   bringing running stock from `<= 0` to `> 0`.
 */
function computeCurrentStockAgeDate(
  method: StockCostingMethod,
  opening: OpeningBalance | undefined,
  openingLayers: readonly FifoLayer[] | undefined,
  ownMoves: readonly CostMove[],
  finalLayers: readonly FifoLayer[],
): string | null {
  const openingQty = opening ? money(opening.quantity) : ZERO;
  const reversalMoveIds = new Set<string>();
  for (const m of ownMoves) {
    if (m.sourceType === 'reversal' && m.id) reversalMoveIds.add(m.id);
  }
  const hasReversalRestoredLayer = finalLayers.some(
    (l) => l.sourceMoveId !== null && reversalMoveIds.has(l.sourceMoveId),
  );
  const hasGenuineFifoLayers =
    method === 'fifo' &&
    finalLayers.length > 0 &&
    !hasReversalRestoredLayer &&
    (opening === undefined ||
      openingQty.lte(ZERO) ||
      (openingLayers !== undefined && openingLayers.length > 0));
  if (hasGenuineFifoLayers) {
    const oldest = oldestPositiveLayerDate(finalLayers);
    if (oldest !== null) return oldest;
  }

  const nonTransferMoves = ownMoves
    .map((move, index) => ({ move, index }))
    .filter(({ move }) => move.sourceType !== 'transfer')
    .sort((a, b) => {
      if (a.move.date !== b.move.date) return a.move.date < b.move.date ? -1 : 1;
      const qa = money(a.move.quantity);
      const qb = money(b.move.quantity);
      const pa = qa.gt(ZERO) ? 0 : 1;
      const pb = qb.gt(ZERO) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const ia = a.move.id ?? '';
      const ib = b.move.id ?? '';
      if (ia !== ib) return ia < ib ? -1 : 1;
      return a.index - b.index;
    });

  let runningQty = openingQty;
  let latestRestockDate: string | null = null;
  for (const { move } of nonTransferMoves) {
    const prevQty = runningQty;
    runningQty = runningQty.plus(money(move.quantity));
    if (prevQty.lte(ZERO) && runningQty.gt(ZERO) && move.sourceType !== 'reversal') {
      latestRestockDate = move.date;
    }
  }
  return latestRestockDate;
}

export async function financeInventoryHealthWorkbench(
  ctx: QueryContext,
  input: FinanceInventoryHealthInput,
): Promise<FinanceInventoryHealthOut> {
  const [entity, bookCurrency] = await Promise.all([
    resolveLegalEntity(ctx, input.legalEntityId),
    orgBookCurrency(ctx),
  ]);
  const bookScale = minorUnits(bookCurrency);
  const today = await databaseToday(ctx.trx);
  const periodStr = input.period ?? today.slice(0, 7);
  const fyEndMonth = await fiscalYearEndMonthForPeriod(ctx, periodStr, entity);
  const { from, to } = ledgerPeriod(periodStr, fyEndMonth);

  const defaultAsOf = to < today ? to : today;
  const asOf =
    input.asOf !== undefined ? (input.asOf < today ? input.asOf : today) : defaultAsOf;
  const asOfMonth = asOf.slice(0, 7);
  const asOfIsMonthEnd = asOf === monthEnd(asOfMonth);
  const closedBaseMonth = asOfIsMonthEnd ? asOfMonth : previousMonth(asOfMonth);

  const notStarted = isPeriodNotStarted(from, asOf);
  const flowTo = effectiveFlowTo(from, to, asOf);
  const periodDays = notStarted ? daysInclusive(from, to) : daysInclusive(from, flowTo);

  const books = await effectiveBooksRegime(ctx, entity, notStarted ? asOf : flowTo);

  const proposalTag = inventoryProvisionKey(asOf);

  // Parallel Stage 1: GL balances (Q1), period COGS (Q2), bounded stock items (Q3),
  // costing policy (Q4a), period lock (Q4b), closed stock period metadata (Q4c), pending [DPHTK:] proposal (Q7).
  const [glBalances, periodCogs, rawItems, policyMethod, lockedThrough, closedMeta, pendingProposalId] =
    await Promise.all([
      readGlInventoryBalances(ctx, entity, asOf, books.regime),
      notStarted ? Promise.resolve('0') : readPeriodCogs(ctx, entity, from, flowTo, books.regime),
      ctx.trx
        .selectFrom('ludy_finance.stock_item')
        .select(['id', 'code', 'name', 'unit', 'stock_account', 'active'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity)
        .orderBy('code', 'asc')
        .orderBy('id', 'asc')
        .limit(INVENTORY_HEALTH_ITEMS_MAX + 1)
        .execute(),
      readStockCostingMethod(ctx, entity, Number(asOfMonth.slice(0, 4))),
      periodLockedThrough(ctx, entity),
      readLastClosedStockMonths(ctx, entity, asOfMonth, closedBaseMonth),
      readPendingProvisionProposalId(ctx, entity, proposalTag),
    ]);

  const itemsTruncated = rawItems.length > INVENTORY_HEALTH_ITEMS_MAX;
  const items = rawItems.slice(0, INVENTORY_HEALTH_ITEMS_MAX);
  const itemIds = items.map((i) => i.id);

  if (items.length === 0) {
    return buildInventoryHealthWorkbench({
      period: periodStr,
      from,
      to,
      flowTo,
      asOf,
      periodDays,
      legalEntityId: entity,
      regime: books.regime,
      costingMethod: policyMethod,
      gl152: glBalances.gl152,
      gl153: glBalances.gl153,
      gl155: glBalances.gl155,
      gl156: glBalances.gl156,
      existingProvision2294: glBalances.existingProvision2294,
      waitingShortage1381: glBalances.waitingShortage1381,
      periodCogs,
      skus: [],
      lastClosedMonth: closedMeta.lastClosedMonth,
      unclosedMonths: [],
      unpostedProvisionalCogsVnd: '0',
      lockedThrough,
      pendingProposalId,
      itemsScanned: 0,
      itemsTruncated: false,
      bookCurrency,
    });
  }

  const exactClosedAsOf = asOfIsMonthEnd && closedMeta.snapshotMonth === asOfMonth;
  const openMovesFrom =
    closedMeta.snapshotMonth !== null ? `${nextMonth(closedMeta.snapshotMonth)}-01` : undefined;
  const unclosedStartDate =
    closedMeta.lastClosedMonth !== null ? `${nextMonth(closedMeta.lastClosedMonth)}-01` : undefined;
  const canDeriveUnclosedFromOpenMoves =
    !itemsTruncated && !exactClosedAsOf && openMovesFrom === unclosedStartDate;

  // Parallel Stage 2: Closed snapshot/layers (Q4d), open moves up to asOf (Q5a),
  // unclosed prior move months (Q5b, skipped when derivable directly from openMoves),
  // and LATERAL LIMIT 1 activity dates (Q6a).
  const [closed, openMoves, unclosedMonthsFromDb, activityDates] = await Promise.all([
    closedMeta.snapshotMonth !== null
      ? closedMonths(ctx, closedBaseMonth, entity, itemIds)
      : Promise.resolve(EMPTY_CLOSED),
    exactClosedAsOf
      ? Promise.resolve([] as StockCostMoveRow[])
      : readOpenMovesUpToDate(ctx, entity, itemIds, asOf, openMovesFrom),
    canDeriveUnclosedFromOpenMoves
      ? Promise.resolve([] as string[])
      : readUnclosedMoveMonths(ctx, entity, closedMeta.lastClosedMonth, today, asOf),
    readItemActivityDates(ctx, entity, itemIds, asOf),
  ]);

  const unclosedMonths = canDeriveUnclosedFromOpenMoves
    ? selectUnclosedMonths(
        openMoves.map((m) => m.move_date.slice(0, 7)),
        closedMeta.lastClosedMonth,
        today,
        asOf,
      )
    : unclosedMonthsFromDb;

  const effectiveMethod: StockCostingMethod = exactClosedAsOf
    ? (closed.methodByEntity.get(entity) ?? policyMethod)
    : policyMethod;

  const priorCtx =
    !exactClosedAsOf && closedMeta.snapshotMonth !== null
      ? await resolvePriorMoveContext(ctx, openMoves, bookCurrency)
      : { unitCostsByItem: new Map(), returnsByItem: new Map() };

  const movesByItem = new Map<string, StockCostMoveRow[]>();
  for (const m of openMoves) {
    const bucket = movesByItem.get(m.item_id);
    if (bucket) bucket.push(m);
    else movesByItem.set(m.item_id, [m]);
  }

  let unpostedProvisionalCogsDec = ZERO;
  const interimSkus: Array<Omit<InventoryHealthSkuInput, 'lastReceiptUnitCost'>> = [];
  const negativeItemIds: string[] = [];

  for (const item of items) {
    const activity = activityDates.get(item.id) ?? { lastOutDate: null, lastInDate: null };
    const snapshot = closed.snapshots.get(item.id);

    if (exactClosedAsOf) {
      const closingQty = snapshot ? snapshot.closing_quantity : '0';
      const closingVal = snapshot ? snapshot.closing_value : '0';
      const outQty = snapshot ? snapshot.out_quantity : '0';
      const unitCost = snapshot ? snapshot.unit_cost : null;
      const closedAgeDate =
        effectiveMethod === 'fifo' ? oldestPositiveLayerDate(closed.layers.get(item.id)) : null;
      if (money(closingQty).lt(ZERO)) negativeItemIds.push(item.id);
      interimSkus.push({
        itemId: item.id,
        code: item.code,
        name: item.name,
        unit: item.unit,
        stockAccount: item.stock_account,
        active: item.active,
        closingQuantity: closingQty,
        closingValue: closingVal,
        outQuantity: outQty,
        unitCost,
        unpricedMove: false,
        lastOutDate: activity.lastOutDate,
        lastInDate: activity.lastInDate,
        currentStockAgeDate: closedAgeDate,
      });
      continue;
    }

    const opening: OpeningBalance | undefined = snapshot
      ? { quantity: snapshot.closing_quantity, value: snapshot.closing_value }
      : undefined;
    const openingLayers =
      effectiveMethod === 'fifo' ? closed.layers.get(item.id) : undefined;
    const ownMoves = (movesByItem.get(item.id) ?? []).map(costOf);

    const itemMoveMonths = new Set<string>();
    const unvaluedNonTransferMonths = new Set<string>();
    for (const m of ownMoves) {
      const ym = m.date.slice(0, 7);
      itemMoveMonths.add(ym);
      if (m.sourceType !== 'transfer' && m.value === null) {
        unvaluedNonTransferMonths.add(ym);
      }
    }

    const priorForItem = priorCtx.unitCostsByItem.get(item.id);
    const priorReturnsForItem = priorCtx.returnsByItem.get(item.id);
    const res = monthFiguresWithLayers(ownMoves, asOfMonth, {
      scale: 4,
      method: effectiveMethod,
      ...(opening ? { opening } : {}),
      ...(openingLayers ? { openingLayers } : {}),
      ...(priorForItem && priorForItem.size > 0 ? { priorMoveUnitCosts: priorForItem } : {}),
      ...(priorReturnsForItem && priorReturnsForItem.size > 0 ? { priorMoveReturns: priorReturnsForItem } : {}),
    });

    const asOfUnpriced =
      res !== null &&
      (res.unpricedMove ||
        (res.figures.unitCost === null && unvaluedNonTransferMonths.has(asOfMonth)));
    let unpricedMove = asOfUnpriced;
    let priorUnpricedOutQtyDec = ZERO;

    if (unclosedMonths.length > 0 && ownMoves.length > 0) {
      const lastUnclosedMonth = unclosedMonths[unclosedMonths.length - 1]!;
      const hasAnyUnclosedMove = unclosedMonths.some((uMonth) => itemMoveMonths.has(uMonth));
      if (hasAnyUnclosedMove) {
        const foldedUnclosed = foldOpenMonthsWithLayers(ownMoves, lastUnclosedMonth, {
          scale: bookScale,
          method: effectiveMethod,
          includeLayers: false,
          ...(opening ? { opening } : {}),
          ...(openingLayers ? { openingLayers } : {}),
          ...(priorForItem && priorForItem.size > 0 ? { priorMoveUnitCosts: priorForItem } : {}),
          ...(priorReturnsForItem && priorReturnsForItem.size > 0 ? { priorMoveReturns: priorReturnsForItem } : {}),
        });
        for (const uMonth of unclosedMonths) {
          if (!itemMoveMonths.has(uMonth)) continue;
          const uRes = foldedUnclosed.get(uMonth) ?? null;
          if (uRes !== null) {
            unpostedProvisionalCogsDec = unpostedProvisionalCogsDec.plus(money(uRes.figures.outValue));
            const uMonthUnpriced =
              uRes.unpricedMove ||
              (uRes.figures.unitCost === null && unvaluedNonTransferMonths.has(uMonth));
            if (uMonthUnpriced) {
              unpricedMove = true;
              if (uMonth !== asOfMonth) {
                priorUnpricedOutQtyDec = priorUnpricedOutQtyDec.plus(money(uRes.figures.outQuantity));
              }
            }
          }
        }
      }
    }

    const closingQty = res?.figures.closingQuantity ?? '0';
    const closingVal = res?.figures.closingValue ?? '0';
    const rawAsOfOutQty = res?.figures.outQuantity ?? '0';
    const outQty =
      unpricedMove && !asOfUnpriced && !priorUnpricedOutQtyDec.isZero()
        ? canonical(priorUnpricedOutQtyDec)
        : rawAsOfOutQty;
    const unitCost = res?.figures.unitCost ?? null;
    const currentStockAgeDate = money(closingQty).gt(ZERO)
      ? computeCurrentStockAgeDate(
          effectiveMethod,
          opening,
          openingLayers,
          ownMoves,
          res?.layers ?? [],
        )
      : null;

    if (money(closingQty).lt(ZERO)) negativeItemIds.push(item.id);

    interimSkus.push({
      itemId: item.id,
      code: item.code,
      name: item.name,
      unit: item.unit,
      stockAccount: item.stock_account,
      active: item.active,
      closingQuantity: closingQty,
      closingValue: closingVal,
      outQuantity: outQty,
      unitCost,
      unpricedMove,
      lastOutDate: activity.lastOutDate,
      lastInDate: activity.lastInDate,
      currentStockAgeDate,
    });
  }

  // Conditional Q6b: single batched LATERAL LIMIT 1 lookup strictly for negative-stock SKUs.
  const lastReceiptCosts =
    negativeItemIds.length > 0
      ? await readLastValuedReceiptUnitCosts(ctx, entity, negativeItemIds, asOf)
      : new Map<string, string>();

  const skus: InventoryHealthSkuInput[] = interimSkus.map((s) => ({
    ...s,
    lastReceiptUnitCost: lastReceiptCosts.get(s.itemId) ?? null,
  }));

  return buildInventoryHealthWorkbench({
    period: periodStr,
    from,
    to,
    flowTo,
    asOf,
    periodDays,
    legalEntityId: entity,
    regime: books.regime,
    costingMethod: effectiveMethod,
    gl152: glBalances.gl152,
    gl153: glBalances.gl153,
    gl155: glBalances.gl155,
    gl156: glBalances.gl156,
    existingProvision2294: glBalances.existingProvision2294,
    waitingShortage1381: glBalances.waitingShortage1381,
    periodCogs,
    skus,
    lastClosedMonth: closedMeta.lastClosedMonth,
    unclosedMonths,
    unpostedProvisionalCogsVnd: canonical(
      unpostedProvisionalCogsDec.toDecimalPlaces(bookScale, Decimal.ROUND_HALF_UP),
    ),
    lockedThrough,
    pendingProposalId,
    itemsScanned: items.length,
    itemsTruncated,
    bookCurrency,
  });
}

export const financeInventoryHealthWorkbenchQuery = defineQuery({
  name: 'finance.inventory_health.workbench',
  input: zFinanceInventoryHealthInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceInventoryHealthOut> =>
    financeInventoryHealthWorkbench(ctx, input),
});
