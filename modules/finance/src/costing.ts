// SPDX-License-Identifier: AGPL-3.0-only
// Read-only query for SME Costing & Profitability Hub (Wave 70b, Refs #8126):
// finance.costing.profitability computes per-SKU, per-Customer, and per-Channel revenue, COGS,
// gross profit, gross margin %, MoM margin delta, and loss/thin status flags over posted ledger
// entries (511%/521% revenue, 632% COGS, excluding 911% closing entries and reversed/reversing
// entries) under caller RLS and resolveLegalEntity.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { zId, zMonth } from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import {
  COSTING_PROFITABILITY_LIMIT_DEFAULT,
  COSTING_PROFITABILITY_LIMIT_MAX,
  buildCostingProfitability,
  type CostingProfitabilityReport,
  type CostingRawRow,
} from './domain/costing.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { canonical } from './domain/money.ts';
import { monthBounds, type MonthBounds } from './domain/month-close.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';
import { statementsBooks } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const INVOICE_SOURCE = 'finance.purchase_document';

export const zCostingProfitabilityQueryInput = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(COSTING_PROFITABILITY_LIMIT_MAX).optional(),
});
export type CostingProfitabilityQueryInput = z.infer<typeof zCostingProfitabilityQueryInput>;

function previousMonthOf(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const prevYear = m === 1 ? y - 1 : y;
  const prevMonth = m === 1 ? 12 : m - 1;
  return `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
}

function normalizeMarketplaceChannel(platform: string | null): 'shopee' | 'tiktok' | 'lazada' | null {
  if (platform === null) return null;
  const lower = platform.trim().toLowerCase();
  if (lower === 'shopee') return 'shopee';
  if (lower === 'tiktok' || lower === 'tiktok_shop' || lower === 'tiktokshop') return 'tiktok';
  if (lower === 'lazada') return 'lazada';
  return null;
}

async function readLedgerCostingTotals(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  regime: 'tt133' | 'tt99',
): Promise<{ revenue: string; cogs: string }> {
  const { rows } = await sql<{
    net_revenue: string;
    cogs: string;
  }>`
    WITH live_entries AS (
      SELECT
        e.org_id,
        e.id,
        (
          SELECT pg_catalog.bool_or(c2.account_code LIKE '521%')
          FROM ludy_finance.journal_line c2
          WHERE c2.org_id = e.org_id AND c2.entry_id = e.id
        ) IS TRUE AS touches_521
      FROM ludy_finance.journal_entry e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${b.from}::date
        AND e.entry_date <= ${b.last}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )
        AND (
          SELECT pg_catalog.bool_or(c.account_code LIKE '911%')
          FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id AND c.entry_id = e.id
        ) IS NOT TRUE
    )
    SELECT
      COALESCE(pg_catalog.sum(
        CASE
          WHEN l.account_code LIKE '511%' THEN
            l.credit - CASE WHEN ${regime}::text = 'tt99' AND le.touches_521 THEN 0 ELSE l.debit END
          WHEN ${regime}::text = 'tt99' AND l.account_code LIKE '521%' THEN -l.debit
          ELSE 0
        END
      ), 0)::text AS net_revenue,
      COALESCE(pg_catalog.sum(
        CASE
          WHEN l.account_code LIKE '632%' THEN l.debit - l.credit
          ELSE 0
        END
      ), 0)::text AS cogs
    FROM live_entries le
    CROSS JOIN LATERAL (
      SELECT jl.account_code, jl.debit, jl.credit
      FROM ludy_finance.journal_line jl
      WHERE jl.org_id = le.org_id AND jl.entry_id = le.id
        AND (
          jl.account_code LIKE '511%'
          OR jl.account_code LIKE '521%'
          OR jl.account_code LIKE '632%'
        )
    ) l`.execute(ctx.trx);

  return {
    revenue: canonical(money(rows[0]?.net_revenue ?? '0')),
    cogs: canonical(money(rows[0]?.cogs ?? '0')),
  };
}

async function readSkuCostingRows(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  stockPeriodId: string | null,
  limit: number,
): Promise<CostingRawRow[]> {
  const { rows } = await sql<{
    item_id: string;
    sku_code: string;
    item_name: string;
    net_revenue: string;
    cogs: string;
  }>`
    WITH doc_rev AS (
      SELECT
        m.item_id,
        COALESCE(pg_catalog.sum(pl.amount), 0) AS rev
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.purchase_document pd
        ON pd.org_id = m.org_id AND pd.id = m.document_id AND pd.direction = 'sale'
      JOIN ludy_finance.purchase_line pl
        ON pl.org_id = m.org_id AND pl.document_id = m.document_id AND pl.line_no = m.line_no
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${b.from}::date
        AND m.move_date < ${b.next}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = pd.org_id AND v.document_id = pd.id
        )
      GROUP BY m.item_id
    ),
    mkt_rev AS (
      SELECT
        m.item_id,
        COALESCE(pg_catalog.sum(COALESCE(col.amount, 0)), 0) AS rev
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.channel_order_line col
        ON col.org_id = m.org_id AND col.id = m.order_line_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${b.from}::date
        AND m.move_date < ${b.next}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
      GROUP BY m.item_id
    ),
    cogs_by_item AS (
      SELECT spi.item_id, COALESCE(spi.out_value, 0) AS cogs
      FROM ludy_finance.stock_period_item spi
      WHERE spi.org_id = ${ctx.orgId}::uuid
        AND spi.legal_entity_id = ${entity}::uuid
        AND ${stockPeriodId !== null ? sql`spi.period_id = ${stockPeriodId}::uuid` : sql`false`}
    ),
    all_items AS (
      SELECT item_id FROM doc_rev
      UNION SELECT item_id FROM mkt_rev
      UNION SELECT item_id FROM cogs_by_item
    )
    SELECT
      ai.item_id,
      si.code AS sku_code,
      si.name AS item_name,
      (COALESCE(dr.rev, 0) + COALESCE(mr.rev, 0))::text AS net_revenue,
      COALESCE(cb.cogs, 0)::text AS cogs
    FROM all_items ai
    JOIN ludy_finance.stock_item si
      ON si.org_id = ${ctx.orgId}::uuid AND si.id = ai.item_id
    LEFT JOIN doc_rev dr ON dr.item_id = ai.item_id
    LEFT JOIN mkt_rev mr ON mr.item_id = ai.item_id
    LEFT JOIN cogs_by_item cb ON cb.item_id = ai.item_id
    ORDER BY (COALESCE(dr.rev, 0) + COALESCE(mr.rev, 0)) DESC, si.code ASC, ai.item_id ASC
    LIMIT ${limit}`.execute(ctx.trx);

  return rows.map((r) => ({
    key: r.item_id,
    code: r.sku_code,
    label: r.item_name,
    revenue: r.net_revenue,
    cogs: r.cogs,
  }));
}

async function readCustomerCostingRows(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  regime: 'tt133' | 'tt99',
  stockPeriodId: string | null,
  limit: number,
): Promise<CostingRawRow[]> {
  const { rows } = await sql<{
    party_id: string;
    customer_name: string;
    net_revenue: string;
    cogs: string;
  }>`
    WITH live_entries AS (
      SELECT
        e.org_id,
        e.id,
        (
          SELECT pg_catalog.bool_or(c2.account_code LIKE '521%')
          FROM ludy_finance.journal_line c2
          WHERE c2.org_id = e.org_id AND c2.entry_id = e.id
        ) IS TRUE AS touches_521
      FROM ludy_finance.journal_entry e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${b.from}::date
        AND e.entry_date <= ${b.last}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )
        AND (
          SELECT pg_catalog.bool_or(c.account_code LIKE '911%')
          FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id AND c.entry_id = e.id
        ) IS NOT TRUE
    ),
    entry_lines AS (
      SELECT
        le.id AS entry_id,
        le.touches_521,
        l.account_code,
        l.debit,
        l.credit,
        COALESCE(
          l.party_id,
          CASE
            WHEN pg_catalog.min(l.party_id::text) OVER (PARTITION BY le.id) = pg_catalog.max(l.party_id::text) OVER (PARTITION BY le.id)
            THEN (pg_catalog.min(l.party_id::text) OVER (PARTITION BY le.id))::uuid
          END
        ) AS resolved_party_id
      FROM live_entries le
      CROSS JOIN LATERAL (
        SELECT jl.account_code, jl.debit, jl.credit, jl.party_id
        FROM ludy_finance.journal_line jl
        WHERE jl.org_id = le.org_id AND jl.entry_id = le.id
      ) l
    ),
    rev_by_party AS (
      SELECT
        COALESCE(dp.duplicate_of, el.resolved_party_id) AS party_id,
        COALESCE(pg_catalog.sum(
          CASE
            WHEN el.account_code LIKE '511%' THEN
              el.credit - CASE WHEN ${regime}::text = 'tt99' AND el.touches_521 THEN 0 ELSE el.debit END
            WHEN ${regime}::text = 'tt99' AND el.account_code LIKE '521%' THEN -el.debit
            ELSE 0
          END
        ), 0) AS net_revenue
      FROM entry_lines el
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = ${ctx.orgId}::uuid AND dp.id = el.resolved_party_id
      WHERE el.resolved_party_id IS NOT NULL
        AND (el.account_code LIKE '511%' OR (${regime}::text = 'tt99' AND el.account_code LIKE '521%'))
      GROUP BY COALESCE(dp.duplicate_of, el.resolved_party_id)
    ),
    cogs_by_party AS (
      ${stockPeriodId !== null
        ? sql`
      SELECT
        COALESCE(dp.duplicate_of, pd.party_id) AS party_id,
        COALESCE(pg_catalog.sum(pg_catalog.abs(m.quantity) * COALESCE(spi.unit_cost, 0)), 0) AS cogs
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.purchase_document pd
        ON pd.org_id = m.org_id AND pd.id = m.document_id AND pd.direction = 'sale'
      JOIN ludy_finance.stock_period_item spi
        ON spi.org_id = m.org_id AND spi.legal_entity_id = m.legal_entity_id
       AND spi.period_id = ${stockPeriodId}::uuid
       AND spi.item_id = m.item_id
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = m.org_id AND dp.id = pd.party_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${b.from}::date
        AND m.move_date < ${b.next}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
      GROUP BY COALESCE(dp.duplicate_of, pd.party_id)`
        : sql`
      SELECT
        COALESCE(dp.duplicate_of, el.resolved_party_id) AS party_id,
        COALESCE(pg_catalog.sum(el.debit - el.credit), 0) AS cogs
      FROM entry_lines el
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = ${ctx.orgId}::uuid AND dp.id = el.resolved_party_id
      WHERE el.resolved_party_id IS NOT NULL
        AND el.account_code LIKE '632%'
      GROUP BY COALESCE(dp.duplicate_of, el.resolved_party_id)`}
    )
    SELECT
      rp.party_id,
      p.name AS customer_name,
      rp.net_revenue::text AS net_revenue,
      COALESCE(cp.cogs, 0)::text AS cogs
    FROM rev_by_party rp
    JOIN ludy_kernel.party p
      ON p.org_id = ${ctx.orgId}::uuid AND p.id = rp.party_id
    LEFT JOIN cogs_by_party cp ON cp.party_id = rp.party_id
    ORDER BY rp.net_revenue DESC, rp.party_id ASC
    LIMIT ${limit}`.execute(ctx.trx);

  return rows.map((r) => ({
    key: r.party_id,
    code: null,
    label: r.customer_name,
    revenue: r.net_revenue,
    cogs: r.cogs,
  }));
}

async function readChannelCostingRows(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  regime: 'tt133' | 'tt99',
  stockPeriodId: string | null,
): Promise<CostingRawRow[]> {
  const { rows: revRows } = await sql<{
    channel: string;
    net_revenue: string;
    ledger_cogs: string;
  }>`
    WITH live_entries AS (
      SELECT
        e.org_id,
        e.id,
        CASE
          WHEN e.source_type = ${JOURNAL_VOUCHER_SOURCE} AND cs.platform IS NOT NULL THEN pg_catalog.lower(cs.platform)
          WHEN e.source_type = ${INVOICE_SOURCE} AND pd.direction = 'sale' THEN 'direct'
          ELSE NULL
        END AS channel,
        (
          SELECT pg_catalog.bool_or(c2.account_code LIKE '521%')
          FROM ludy_finance.journal_line c2
          WHERE c2.org_id = e.org_id AND c2.entry_id = e.id
        ) IS TRUE AS touches_521
      FROM ludy_finance.journal_entry e
      LEFT JOIN ludy_finance.journal_voucher jv
        ON jv.org_id = e.org_id AND e.source_type = ${JOURNAL_VOUCHER_SOURCE} AND jv.id = e.source_id
      LEFT JOIN ludy_finance.channel_settlement cs
        ON cs.org_id = e.org_id AND cs.id = jv.settlement_id
      LEFT JOIN ludy_finance.purchase_document pd
        ON pd.org_id = e.org_id AND e.source_type = ${INVOICE_SOURCE} AND pd.id = e.source_id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${b.from}::date
        AND e.entry_date <= ${b.last}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )
        AND (
          SELECT pg_catalog.bool_or(c.account_code LIKE '911%')
          FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id AND c.entry_id = e.id
        ) IS NOT TRUE
    )
    SELECT
      le.channel,
      COALESCE(pg_catalog.sum(
        CASE
          WHEN l.account_code LIKE '511%' THEN
            l.credit - CASE WHEN ${regime}::text = 'tt99' AND le.touches_521 THEN 0 ELSE l.debit END
          WHEN ${regime}::text = 'tt99' AND l.account_code LIKE '521%' THEN -l.debit
          ELSE 0
        END
      ), 0)::text AS net_revenue,
      COALESCE(pg_catalog.sum(
        CASE
          WHEN l.account_code LIKE '632%' THEN l.debit - l.credit
          ELSE 0
        END
      ), 0)::text AS ledger_cogs
    FROM live_entries le
    CROSS JOIN LATERAL (
      SELECT jl.account_code, jl.debit, jl.credit
      FROM ludy_finance.journal_line jl
      WHERE jl.org_id = le.org_id AND jl.entry_id = le.id
        AND (jl.account_code LIKE '511%' OR jl.account_code LIKE '521%' OR jl.account_code LIKE '632%')
    ) l
    WHERE le.channel IS NOT NULL
    GROUP BY le.channel
    LIMIT ${COSTING_PROFITABILITY_LIMIT_MAX}`.execute(ctx.trx);

  const cogsByChannel = new Map<string, string>();
  if (stockPeriodId !== null) {
    const { rows: cogsRows } = await sql<{ channel: string; cogs: string }>`
      SELECT
        CASE
          WHEN co.platform IS NOT NULL THEN pg_catalog.lower(co.platform)
          WHEN pd.direction = 'sale' THEN 'direct'
          ELSE NULL
        END AS channel,
        COALESCE(pg_catalog.sum(pg_catalog.abs(m.quantity) * COALESCE(spi.unit_cost, 0)), 0)::text AS cogs
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.stock_period_item spi
        ON spi.org_id = m.org_id AND spi.legal_entity_id = m.legal_entity_id
       AND spi.period_id = ${stockPeriodId}::uuid AND spi.item_id = m.item_id
      LEFT JOIN ludy_finance.channel_order_line col
        ON col.org_id = m.org_id AND col.id = m.order_line_id
      LEFT JOIN ludy_finance.channel_order co
        ON co.org_id = col.org_id AND co.id = col.order_id
      LEFT JOIN ludy_finance.purchase_document pd
        ON pd.org_id = m.org_id AND pd.id = m.document_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${b.from}::date
        AND m.move_date < ${b.next}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
      GROUP BY 1
      LIMIT ${COSTING_PROFITABILITY_LIMIT_MAX}`.execute(ctx.trx);
    for (const r of cogsRows) {
      if (!r.channel) continue;
      const ch = r.channel === 'direct' ? 'direct' : normalizeMarketplaceChannel(r.channel);
      if (ch === null) continue;
      const prev = cogsByChannel.get(ch);
      cogsByChannel.set(ch, prev ? canonical(money(prev).plus(money(r.cogs))) : canonical(money(r.cogs)));
    }
  }

  const revByChannel = new Map<string, { revenue: string; ledgerCogs: string }>();
  for (const r of revRows) {
    const ch = r.channel === 'direct' ? 'direct' : normalizeMarketplaceChannel(r.channel);
    if (ch === null) continue;
    const prev = revByChannel.get(ch);
    if (prev) {
      prev.revenue = canonical(money(prev.revenue).plus(money(r.net_revenue)));
      prev.ledgerCogs = canonical(money(prev.ledgerCogs).plus(money(r.ledger_cogs)));
    } else {
      revByChannel.set(ch, {
        revenue: canonical(money(r.net_revenue)),
        ledgerCogs: canonical(money(r.ledger_cogs)),
      });
    }
  }

  const out: CostingRawRow[] = [];
  for (const [ch, entry] of revByChannel.entries()) {
    const cogs = stockPeriodId !== null ? (cogsByChannel.get(ch) ?? '0') : entry.ledgerCogs;
    out.push({
      key: ch,
      code: ch,
      label: ch,
      revenue: entry.revenue,
      cogs,
    });
  }
  for (const [ch, cogs] of cogsByChannel.entries()) {
    if (revByChannel.has(ch)) continue;
    out.push({
      key: ch,
      code: ch,
      label: ch,
      revenue: '0',
      cogs,
    });
  }
  return out;
}

export async function financeCostingProfitability(
  ctx: QueryContext,
  input: CostingProfitabilityQueryInput,
): Promise<CostingProfitabilityReport> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const b = monthBounds(input.month);
  const priorMonth = previousMonthOf(input.month);
  const prevB = monthBounds(priorMonth);
  const limit = input.limit ?? COSTING_PROFITABILITY_LIMIT_DEFAULT;

  const books = await statementsBooks(ctx, entity, b.last, [
    { from: b.from, to: b.last },
    { from: prevB.from, to: prevB.last },
  ]);

  const [currentStockPeriod, priorStockPeriod] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_finance.stock_period')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('period_month', '=', b.from)
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_finance.stock_period')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('period_month', '=', prevB.from)
      .limit(1)
      .executeTakeFirst(),
  ]);
  const stockPeriodId = currentStockPeriod?.id ?? null;
  const priorStockPeriodId = priorStockPeriod?.id ?? null;

  const [
    ledgerTotals,
    priorLedgerTotals,
    skus,
    priorSkus,
    customers,
    priorCustomers,
    channels,
    priorChannels,
  ] = await Promise.all([
    readLedgerCostingTotals(ctx, entity, b, books.regime),
    readLedgerCostingTotals(ctx, entity, prevB, books.regime),
    readSkuCostingRows(ctx, entity, b, stockPeriodId, limit),
    readSkuCostingRows(ctx, entity, prevB, priorStockPeriodId, limit),
    readCustomerCostingRows(ctx, entity, b, books.regime, stockPeriodId, limit),
    readCustomerCostingRows(ctx, entity, prevB, books.regime, priorStockPeriodId, limit),
    readChannelCostingRows(ctx, entity, b, books.regime, stockPeriodId),
    readChannelCostingRows(ctx, entity, prevB, books.regime, priorStockPeriodId),
  ]);

  return buildCostingProfitability({
    month: b.month,
    priorMonth: prevB.month,
    legalEntityId: entity,
    regime: books.regime,
    stockClosePending: stockPeriodId === null,
    limit,
    ledgerRevenue: ledgerTotals.revenue,
    ledgerCogs: ledgerTotals.cogs,
    priorLedgerRevenue: priorLedgerTotals.revenue,
    priorLedgerCogs: priorLedgerTotals.cogs,
    skus,
    priorSkus,
    customers,
    priorCustomers,
    channels,
    priorChannels,
  });
}

export const financeCostingProfitabilityQuery = defineQuery({
  name: 'finance.costing.profitability',
  input: zCostingProfitabilityQueryInput,
  access: ALL,
  handler: (ctx, input): Promise<CostingProfitabilityReport> => financeCostingProfitability(ctx, input),
});
