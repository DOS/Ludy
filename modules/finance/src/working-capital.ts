// SPDX-License-Identifier: AGPL-3.0-only
// finance.working_capital.workbench (Wave 7C-2A, issue #10960):
// Read-only composite Working Capital (DSO/DPO), Live AR/AP Aging, Top-3 Party Concentration
// & Credit-Risk Watchlist query for ONE legal entity under caller RLS (org_id + ctx_le_scope()).
// Reuses existing aging (loadCustomers, purchaseDocuments, allocatePayable),
// party-ranking, and costing query patterns read-only without N+1 queries or unbounded scans.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  CASH_FORECAST_DOCUMENTS_MAX,
  CASH_FORECAST_PARTIES_MAX,
  isInternationalRegime,
  zId,
  zLedgerPeriod,
  zLocalDate,
  type AccountingRegime,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, PAYABLE_ACCOUNT, RECEIVABLE_ACCOUNT, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { accountFor } from './domain/account-map.ts';
import type { AgingInvoice } from './domain/aging.ts';
import { allocatePayable } from './domain/cash-forecast.ts';
import { inventoryHealthAccountsFor } from './domain/inventory-health.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { canonical } from './domain/money.ts';
import {
  WATCHLIST_OVERDUE_DAYS_THRESHOLD,
  WATCHLIST_OVERDUE_RATIO_HIGH_PCT,
  WORKING_CAPITAL_CONCENTRATION_TOP,
  WORKING_CAPITAL_MONEY_SCALE,
  WORKING_CAPITAL_WATCHLIST_MAX,
  buildWorkingCapitalWorkbench,
  daysInclusive,
  effectiveFlowTo,
  isPeriodNotStarted,
  type CustomerCostingOverlayInput,
  type PartyAmountInput,
  type WorkingCapitalPayableInvoiceInput,
  type WorkingCapitalWorkbench,
} from './domain/working-capital.ts';
import { fiscalYearEndMonthForPeriod } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { purchaseDocuments } from './open-payables.ts';
import { loadCustomers, type Customer } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';
import { effectiveBooksRegime, statementsBooks } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WATCHLIST_RATIO_HIGH = money(WATCHLIST_OVERDUE_RATIO_HIGH_PCT);
const ZERO = money('0');
const HUNDRED = money('100');

export const zFinanceWorkingCapitalInput = z.strictObject({
  /** YYYY-MM, YYYY-Qn, or YYYY; omitted defaults to the current YYYY-MM in database time. */
  period: zLedgerPeriod.optional(),
  /** As-of date for live AR/AP aging (clamped to <= today); omitted defaults to min(period.to, today). */
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type FinanceWorkingCapitalInput = z.infer<typeof zFinanceWorkingCapitalInput>;

interface SideAggregates {
  openTotal: string;
  openPartyCount: number;
  /** Exact AP open party count after netting negative partyless 331 payments largest-first. */
  netOpenPartyCount: number;
  advanceTotal: string;
  partylessBalance: string;
  /** For payable side: top CASH_FORECAST_PARTIES_MAX + 1 open suppliers (eliminates duplicate AP scan). */
  topParties: Array<{ partyId: string; balance: string }>;
}

/**
 * Single grouped aggregate on ludy_finance.journal_line for 131 or 331 as of `asOf`:
 * returns total positive party balances, positive party count (and post-netting AP count),
 * opposite-side advances, net partyless balance, and (for payable) top open supplier rows
 * in one sargable pass.
 */
async function readSideAggregates(
  ctx: QueryContext,
  entity: string,
  side: 'receivable' | 'payable',
  asOf: string,
  accountPrefix: string,
): Promise<SideAggregates> {
  const balance = side === 'receivable' ? sql`l.debit - l.credit` : sql`l.credit - l.debit`;
  const { rows } = await sql<{
    open_total: string;
    open_party_count: string;
    net_open_party_count: string;
    advance_total: string;
    partyless_balance: string;
    top_parties: Array<{ partyId: string; balance: string }> | null;
  }>`
    WITH party_bal AS (
      SELECT
        CASE WHEN l.party_id IS NULL THEN NULL ELSE COALESCE(x.duplicate_of, x.id) END AS kept_party_id,
        pg_catalog.sum(${balance}) AS balance
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j
        ON j.org_id = l.org_id AND j.id = l.entry_id
      LEFT JOIN ludy_kernel.party x
        ON x.org_id = l.org_id AND x.id = l.party_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), accountPrefix)}
        AND j.entry_date <= ${asOf}::date
      GROUP BY CASE WHEN l.party_id IS NULL THEN NULL ELSE COALESCE(x.duplicate_of, x.id) END
    ),
    partyless AS (
      SELECT COALESCE(pg_catalog.sum(balance) FILTER (WHERE kept_party_id IS NULL), 0) AS bal
      FROM party_bal
    ),
    ranked_open AS (
      SELECT
        kept_party_id,
        balance,
        pg_catalog.sum(balance) OVER (ORDER BY balance DESC, kept_party_id ASC) AS cum_bal
      FROM party_bal
      WHERE kept_party_id IS NOT NULL AND balance > 0
    )
    SELECT
      COALESCE((SELECT pg_catalog.sum(balance) FROM ranked_open), 0)::text AS open_total,
      (SELECT pg_catalog.count(*) FROM ranked_open)::text AS open_party_count,
      (
        SELECT pg_catalog.count(*)
        FROM ranked_open r, partyless p
        WHERE ${side === 'payable' ? sql`r.cum_bal > GREATEST(-p.bal, 0)` : sql`true`}
      )::text AS net_open_party_count,
      COALESCE((SELECT pg_catalog.sum(-balance) FROM party_bal WHERE kept_party_id IS NOT NULL AND balance < 0), 0)::text AS advance_total,
      (SELECT bal FROM partyless)::text AS partyless_balance,
      ${
        side === 'payable'
          ? sql`COALESCE((
              SELECT pg_catalog.json_agg(
                pg_catalog.json_build_object('partyId', t.kept_party_id::text, 'balance', t.balance::text)
                ORDER BY t.balance DESC, t.kept_party_id ASC
              )
              FROM (
                SELECT kept_party_id, balance
                FROM ranked_open
                ORDER BY balance DESC, kept_party_id ASC
                LIMIT ${CASH_FORECAST_PARTIES_MAX + 1}
              ) t
            ), '[]'::json)`
          : sql`'[]'::json`
      } AS top_parties`.execute(ctx.trx);

  const row = rows[0];
  return {
    openTotal: canonical(money(row?.open_total ?? '0')),
    openPartyCount: Number(row?.open_party_count ?? 0),
    netOpenPartyCount: Number(row?.net_open_party_count ?? 0),
    advanceTotal: canonical(money(row?.advance_total ?? '0')),
    partylessBalance: canonical(money(row?.partyless_balance ?? '0')),
    topParties: Array.isArray(row?.top_parties) ? row.top_parties : [],
  };
}

async function readPartyNames(ctx: QueryContext, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name'])
    .where('org_id', '=', ctx.orgId)
    .where(sql<boolean>`id = ANY(${sql.val([...ids])}::uuid[])`)
    .execute();
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * Period net revenue (511/521) and COGS (632) excluding 911 closing entries,
 * matching costing.ts and B02-DNN treatment of reversals under TT133 / TT99.
 */
async function readPeriodLedgerTotals(
  ctx: QueryContext,
  entity: string,
  from: string,
  flowTo: string,
  regime: AccountingRegime,
): Promise<{ revenue: string; cogs: string }> {
  if (isInternationalRegime(regime)) {
    const revCode = accountFor(regime, 'operating_revenue');
    const dedCode = accountFor(regime, 'sales_deductions');
    const cogsCode = accountFor(regime, 'cost_of_goods_sold');
    const closingCode = accountFor(regime, 'pnl_summary');
    const { rows } = await sql<{ net_revenue: string; cogs: string }>`
      WITH entry_rollup AS (
        SELECT
          e.id,
          pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), closingCode)}) AS touches_closing,
          COALESCE(
            pg_catalog.sum(jl.credit - jl.debit) FILTER (
              WHERE ${prefixConditionSql(sql.ref('jl.account_code'), revCode)}
                 OR ${prefixConditionSql(sql.ref('jl.account_code'), dedCode)}
            ),
            0
          ) AS net_rev,
          COALESCE(
            pg_catalog.sum(jl.debit - jl.credit) FILTER (
              WHERE ${prefixConditionSql(sql.ref('jl.account_code'), cogsCode)}
            ),
            0
          ) AS net_cogs
        FROM ludy_finance.journal_entry e
        JOIN ludy_finance.journal_line jl
          ON jl.org_id = e.org_id AND jl.entry_id = e.id
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.legal_entity_id = ${entity}::uuid
          AND e.entry_date >= ${from}::date
          AND e.entry_date <= ${flowTo}::date
          AND (
            ${prefixConditionSql(sql.ref('jl.account_code'), revCode)}
            OR ${prefixConditionSql(sql.ref('jl.account_code'), dedCode)}
            OR ${prefixConditionSql(sql.ref('jl.account_code'), cogsCode)}
            OR ${prefixConditionSql(sql.ref('jl.account_code'), closingCode)}
          )
        GROUP BY e.id
      )
      SELECT
        COALESCE(pg_catalog.sum(er.net_rev), 0)::text AS net_revenue,
        COALESCE(pg_catalog.sum(er.net_cogs), 0)::text AS cogs
      FROM entry_rollup er
      WHERE er.touches_closing IS NOT TRUE`.execute(ctx.trx);

    return {
      revenue: canonical(money(rows[0]?.net_revenue ?? '0')),
      cogs: canonical(money(rows[0]?.cogs ?? '0')),
    };
  }

  const { rows } = await sql<{ net_revenue: string; cogs: string }>`
    WITH entry_rollup AS (
      SELECT
        e.id,
        e.reverses_entry_id IS NOT NULL AS is_reversal,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), '911')}) AS touches_911,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), '521')}) AS touches_521,
        COALESCE(pg_catalog.sum(jl.debit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '511')}), 0) AS dr_511,
        COALESCE(pg_catalog.sum(jl.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '511')}), 0) AS cr_511,
        COALESCE(pg_catalog.sum(jl.debit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '521')}), 0) AS dr_521,
        COALESCE(pg_catalog.sum(jl.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '521')}), 0) AS cr_521,
        COALESCE(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '632')}), 0) AS net_632
      FROM ludy_finance.journal_entry e
      JOIN ludy_finance.journal_line jl
        ON jl.org_id = e.org_id AND jl.entry_id = e.id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${from}::date
        AND e.entry_date <= ${flowTo}::date
        AND (
          ${prefixConditionSql(sql.ref('jl.account_code'), '511')}
          OR ${prefixConditionSql(sql.ref('jl.account_code'), '521')}
          OR ${prefixConditionSql(sql.ref('jl.account_code'), '632')}
          OR ${prefixConditionSql(sql.ref('jl.account_code'), '911')}
        )
      GROUP BY e.id, e.reverses_entry_id
    )
    SELECT
      COALESCE(pg_catalog.sum(
        CASE
          WHEN er.is_reversal THEN
            (-er.dr_511)
            - CASE WHEN ${regime}::text = 'tt99' AND er.touches_521 THEN 0 ELSE (-er.cr_511) END
            + CASE WHEN ${regime}::text = 'tt99' THEN er.cr_521 ELSE 0 END
          ELSE
            er.cr_511
            - CASE WHEN ${regime}::text = 'tt99' AND er.touches_521 THEN 0 ELSE er.dr_511 END
            - CASE WHEN ${regime}::text = 'tt99' THEN er.dr_521 ELSE 0 END
        END
      ), 0)::text AS net_revenue,
      COALESCE(pg_catalog.sum(er.net_632), 0)::text AS cogs
    FROM entry_rollup er
    WHERE er.touches_911 IS NOT TRUE`.execute(ctx.trx);

  return {
    revenue: canonical(money(rows[0]?.net_revenue ?? '0')),
    cogs: canonical(money(rows[0]?.cogs ?? '0')),
  };
}

/**
 * Top-3 invoiced customer revenue concentration (reusing party-ranking.ts predicates over
 * ludy_finance.purchase_document) plus total net invoiced revenue and ranked customer count.
 */
async function readCustomerRevenueConcentration(
  ctx: QueryContext,
  entity: string,
  from: string,
  flowTo: string,
): Promise<{ parties: PartyAmountInput[]; total: string; partyCount: number }> {
  const { rows } = await sql<{
    party_id: string;
    name: string;
    net: string;
    total: string;
    parties: string;
  }>`
    WITH ranked AS (
      SELECT COALESCE(x.duplicate_of, x.id) AS party_id, pg_catalog.sum(d.subtotal) AS net
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party x ON x.org_id = d.org_id AND x.id = d.party_id
      LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = d.org_id AND v.document_id = d.id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.legal_entity_id = ${entity}::uuid
        AND d.direction = 'sale'
        AND v.document_id IS NULL
        AND d.invoice_date >= ${from}::date
        AND d.invoice_date <= ${flowTo}::date
        AND EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry e
          WHERE e.org_id = d.org_id
            AND e.source_type = 'finance.purchase_document'
            AND e.source_id = d.id
            AND e.entry_date <= ${flowTo}::date
        )
      GROUP BY COALESCE(x.duplicate_of, x.id)
      HAVING pg_catalog.sum(d.subtotal) > 0
    )
    SELECT
      r.party_id,
      p.name,
      r.net::text AS net,
      pg_catalog.sum(r.net) OVER ()::text AS total,
      pg_catalog.count(*) OVER ()::text AS parties
    FROM ranked r
    JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = r.party_id
    ORDER BY r.net DESC, p.name ASC, p.id ASC
    LIMIT ${WORKING_CAPITAL_CONCENTRATION_TOP}`.execute(ctx.trx);

  return {
    parties: rows.map((r) => ({
      partyId: r.party_id,
      partyName: r.name,
      amount: canonical(money(r.net)),
    })),
    total: canonical(money(rows[0]?.total ?? '0')),
    partyCount: Number(rows[0]?.parties ?? 0),
  };
}

/** Total net invoiced purchase subtotal in [from, flowTo] (fallback DPO denominator for service SMEs). */
async function readPeriodPurchasesTotal(
  ctx: QueryContext,
  entity: string,
  from: string,
  flowTo: string,
): Promise<string> {
  const { rows } = await sql<{ total: string }>`
    SELECT COALESCE(pg_catalog.sum(d.subtotal), 0)::text AS total
    FROM ludy_finance.purchase_document d
    LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = d.org_id AND v.document_id = d.id
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND d.legal_entity_id = ${entity}::uuid
      AND d.direction = 'purchase'
      AND v.document_id IS NULL
      AND d.invoice_date >= ${from}::date
      AND d.invoice_date <= ${flowTo}::date
      AND EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry e
        WHERE e.org_id = d.org_id
          AND e.source_type = 'finance.purchase_document'
          AND e.source_id = d.id
          AND e.entry_date <= ${flowTo}::date
      )`.execute(ctx.trx);

  const total = money(rows[0]?.total ?? '0');
  return canonical(total.gt(ZERO) ? total : ZERO);
}

const VN_INVENTORY_ACCOUNT_PREFIXES = ['151', '152', '153', '154', '155', '156', '157'] as const;

/**
 * Closing GL inventory balance as of `asOf` across regime-aware inventory accounts
 * (VN B01-DNN TT133/TT99: 151/152/153/154/155/156/157; Global: 1200/1210/1220/1230),
 * strictly scoped to org_id + legal_entity_id.
 */
async function readClosingInventoryBalance(
  ctx: QueryContext,
  entity: string,
  asOf: string,
  regime: AccountingRegime,
): Promise<string> {
  const prefixes: readonly string[] = isInternationalRegime(regime)
    ? (() => {
        const accounts = inventoryHealthAccountsFor(regime);
        return [accounts.rawMaterials, accounts.toolsOrWip, accounts.finishedGoods, accounts.merchandise];
      })()
    : VN_INVENTORY_ACCOUNT_PREFIXES;
  const accountPredicate = sql.join(
    prefixes.map((prefix) => prefixConditionSql(sql.ref('l.account_code'), prefix)),
    sql` OR `,
  );
  const { rows } = await sql<{ closing_inventory: string }>`
    SELECT COALESCE(pg_catalog.sum(l.debit - l.credit), 0)::text AS closing_inventory
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry j
      ON j.org_id = l.org_id AND j.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND j.entry_date <= ${asOf}::date
      AND (${accountPredicate})`.execute(ctx.trx);

  return canonical(money(rows[0]?.closing_inventory ?? '0'));
}

/**
 * Pre-filters loaded AR customers to those qualifying for the credit-risk watchlist
 * so the batched customer-costing query only reads relevant overdue parties.
 */
function selectWatchlistCandidateIds(customers: readonly Customer[]): string[] {
  const ids: string[] = [];
  for (const customer of customers) {
    let totalOpen = money(customer.receivable.other);
    let overdueTotal = ZERO;
    let overdueOver30 = ZERO;
    for (const inv of customer.receivable.open) {
      const amt = money(inv.amountDue);
      if (amt.lte(ZERO)) continue;
      totalOpen = totalOpen.plus(amt);
      if (inv.daysOverdue > 0) {
        overdueTotal = overdueTotal.plus(amt);
        if (inv.daysOverdue > WATCHLIST_OVERDUE_DAYS_THRESHOLD) {
          overdueOver30 = overdueOver30.plus(amt);
        }
      }
    }
    if (totalOpen.lte(ZERO) || overdueTotal.lte(ZERO)) continue;
    const ratio = overdueTotal.div(totalOpen).times(HUNDRED);
    if (overdueOver30.gt(ZERO) || ratio.gte(WATCHLIST_RATIO_HIGH)) {
      ids.push(customer.partyId);
    }
  }
  return ids;
}

/**
 * Batched per-customer revenue & COGS overlay strictly for qualifying overdue watchlist candidates.
 * - Expands candidateIds to duplicate-party groups via sargable OR predicates up front.
 * - Includes valid customer sale_return stock moves (negative COGS offset) alongside outbound moves
 *   using a 2-branch UNION ALL hitting purchase_document_party_idx, stock_move_document_idx, and stock_move_return_of_idx.
 * - Requires EVERY stock move of a customer in [from, flowTo] to match a closed stock_period_item;
 *   when a customer has stock moves with any unclosed stock period, returns cogs: null (unknown) rather
 *   than falling back to partial 632 ledger COGS. Non-stock customers fall back to attributed 632 ledger lines.
 */
async function readWatchlistCustomerCosting(
  ctx: QueryContext,
  entity: string,
  from: string,
  flowTo: string,
  regime: AccountingRegime,
  candidateIds: readonly string[],
): Promise<CustomerCostingOverlayInput[]> {
  if (candidateIds.length === 0) return [];
  const fromMonthStart = `${from.slice(0, 7)}-01`;
  const toMonthStart = `${flowTo.slice(0, 7)}-01`;
  const isIntl = isInternationalRegime(regime);
  const revCode = isIntl ? accountFor(regime, 'operating_revenue') : '511';
  const dedCode = isIntl ? accountFor(regime, 'sales_deductions') : '521';
  const cogsCode = isIntl ? accountFor(regime, 'cost_of_goods_sold') : '632';
  const closingCode = isIntl ? accountFor(regime, 'pnl_summary') : '911';

  const { rows } = await sql<{
    party_id: string;
    net_revenue: string;
    has_stock_moves: boolean;
    has_stock_cogs: boolean;
    stock_cogs: string;
    has_ledger_cogs: boolean;
    ledger_cogs: string;
  }>`
    WITH target_parties AS (
      SELECT
        p.id AS raw_party_id,
        COALESCE(p.duplicate_of, p.id) AS kept_party_id
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND (
          p.id = ANY(${sql.val([...candidateIds])}::uuid[])
          OR p.duplicate_of = ANY(${sql.val([...candidateIds])}::uuid[])
        )
    ),
    entry_lines AS (
      SELECT
        e.id AS entry_id,
        e.reverses_entry_id IS NOT NULL AS is_reversal,
        jl.account_code,
        jl.debit,
        jl.credit,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), closingCode)}) OVER (PARTITION BY e.id) AS touches_911,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), dedCode)}) OVER (PARTITION BY e.id) AS touches_521,
        COALESCE(
          jl.party_id,
          CASE
            WHEN pg_catalog.min(jl.party_id::text) OVER (PARTITION BY e.id) = pg_catalog.max(jl.party_id::text) OVER (PARTITION BY e.id)
            THEN (pg_catalog.min(jl.party_id::text) OVER (PARTITION BY e.id))::uuid
          END
        ) AS resolved_party_id
      FROM ludy_finance.journal_entry e
      JOIN ludy_finance.journal_line jl
        ON jl.org_id = e.org_id
       AND jl.legal_entity_id = e.legal_entity_id
       AND jl.entry_id = e.id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${from}::date
        AND e.entry_date <= ${flowTo}::date
        AND EXISTS (
          SELECT 1
          FROM ludy_finance.journal_line pl
          JOIN target_parties tp ON tp.raw_party_id = pl.party_id
          WHERE pl.org_id = e.org_id
            AND pl.legal_entity_id = ${entity}::uuid
            AND pl.entry_id = e.id
            AND pl.party_id IS NOT NULL
        )
    ),
    rev_by_party AS (
      SELECT
        tp.kept_party_id AS party_id,
        COALESCE(pg_catalog.sum(
          CASE
            WHEN ${isIntl ? sql`true` : sql`false`} THEN
              CASE
                WHEN ${prefixConditionSql(sql.ref('el.account_code'), revCode)} OR ${prefixConditionSql(sql.ref('el.account_code'), dedCode)}
                THEN el.credit - el.debit
                ELSE 0
              END
            WHEN ${prefixConditionSql(sql.ref('el.account_code'), revCode)} THEN
              CASE
                WHEN el.is_reversal THEN
                  (-el.debit) - CASE WHEN ${regime}::text = 'tt99' AND el.touches_521 THEN 0 ELSE (-el.credit) END
                ELSE
                  el.credit - CASE WHEN ${regime}::text = 'tt99' AND el.touches_521 THEN 0 ELSE el.debit END
              END
            WHEN ${regime}::text = 'tt99' AND ${prefixConditionSql(sql.ref('el.account_code'), dedCode)} THEN
              CASE WHEN el.is_reversal THEN el.credit ELSE -el.debit END
            ELSE 0
          END
        ), 0) AS net_revenue
      FROM entry_lines el
      JOIN target_parties tp ON tp.raw_party_id = el.resolved_party_id
      WHERE el.touches_911 IS NOT TRUE
        AND (
          ${prefixConditionSql(sql.ref('el.account_code'), revCode)}
          OR ((${isIntl ? sql`true` : sql`${regime}::text = 'tt99'`}) AND ${prefixConditionSql(sql.ref('el.account_code'), dedCode)})
        )
      GROUP BY tp.kept_party_id
    ),
    customer_sale_docs AS (
      SELECT
        pd.id AS document_id,
        tp.kept_party_id AS party_id
      FROM target_parties tp
      JOIN ludy_finance.purchase_document pd
        ON pd.org_id = ${ctx.orgId}::uuid
       AND pd.party_id = tp.raw_party_id
       AND pd.direction = 'sale'
       AND pd.legal_entity_id = ${entity}::uuid
      WHERE NOT EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document_void v
        WHERE v.org_id = pd.org_id AND v.document_id = pd.id
      )
    ),
    customer_stock_moves AS (
      -- Branch 1: Outbound sale moves (quantity < 0 -> positive COGS)
      SELECT
        csd.party_id,
        m.item_id,
        m.move_date,
        (-m.quantity) AS signed_out_qty
      FROM customer_sale_docs csd
      JOIN ludy_finance.stock_move m
        ON m.org_id = ${ctx.orgId}::uuid
       AND m.document_id = csd.document_id
       AND m.document_id IS NOT NULL
       AND m.legal_entity_id = ${entity}::uuid
      WHERE m.move_date >= ${from}::date
        AND m.move_date <= ${flowTo}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id
            AND rm.legal_entity_id = m.legal_entity_id
            AND rm.reverses_move_id = m.id
            AND rm.move_date <= ${flowTo}::date
        )
      UNION ALL
      -- Branch 2: Linked sale returns (quantity > 0 -> negative COGS offset)
      SELECT
        csd.party_id,
        m.item_id,
        m.move_date,
        (-m.quantity) AS signed_out_qty
      FROM customer_sale_docs csd
      JOIN ludy_finance.stock_move orig_m
        ON orig_m.org_id = ${ctx.orgId}::uuid
       AND orig_m.document_id = csd.document_id
       AND orig_m.document_id IS NOT NULL
       AND orig_m.legal_entity_id = ${entity}::uuid
      JOIN ludy_finance.stock_move m
        ON m.org_id = ${ctx.orgId}::uuid
       AND m.return_of_move_id = orig_m.id
       AND m.return_of_move_id IS NOT NULL
       AND m.legal_entity_id = ${entity}::uuid
      WHERE m.move_date >= ${from}::date
        AND m.move_date <= ${flowTo}::date
        AND m.quantity > 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id
            AND rm.legal_entity_id = m.legal_entity_id
            AND rm.reverses_move_id = m.id
            AND rm.move_date <= ${flowTo}::date
        )
    ),
    stock_cogs_by_party AS (
      SELECT
        csm.party_id,
        pg_catalog.count(*) > 0 AND pg_catalog.bool_and(spi.id IS NOT NULL) AS has_cogs,
        COALESCE(pg_catalog.sum(csm.signed_out_qty * COALESCE(spi.unit_cost, 0)), 0) AS cogs
      FROM customer_stock_moves csm
      LEFT JOIN ludy_finance.stock_period sp
        ON sp.org_id = ${ctx.orgId}::uuid
       AND sp.legal_entity_id = ${entity}::uuid
       AND sp.period_month >= ${fromMonthStart}::date
       AND sp.period_month <= ${toMonthStart}::date
       AND sp.period_month = pg_catalog.date_trunc('month', csm.move_date)::date
      LEFT JOIN ludy_finance.stock_period_item spi
        ON spi.org_id = sp.org_id
       AND spi.legal_entity_id = sp.legal_entity_id
       AND spi.period_id = sp.id
       AND spi.item_id = csm.item_id
      GROUP BY csm.party_id
    ),
    ledger_cogs_by_party AS (
      SELECT
        tp.kept_party_id AS party_id,
        pg_catalog.count(*) > 0 AS has_cogs,
        COALESCE(pg_catalog.sum(el.debit - el.credit), 0) AS cogs
      FROM entry_lines el
      JOIN target_parties tp ON tp.raw_party_id = el.resolved_party_id
      WHERE el.touches_911 IS NOT TRUE
        AND ${prefixConditionSql(sql.ref('el.account_code'), cogsCode)}
      GROUP BY tp.kept_party_id
    )
    SELECT
      rp.party_id,
      rp.net_revenue::text AS net_revenue,
      (sc.party_id IS NOT NULL) AS has_stock_moves,
      COALESCE(sc.has_cogs, false) AS has_stock_cogs,
      COALESCE(sc.cogs, 0)::text AS stock_cogs,
      COALESCE(lc.has_cogs, false) AS has_ledger_cogs,
      COALESCE(lc.cogs, 0)::text AS ledger_cogs
    FROM rev_by_party rp
    LEFT JOIN stock_cogs_by_party sc ON sc.party_id = rp.party_id
    LEFT JOIN ledger_cogs_by_party lc ON lc.party_id = rp.party_id
    LIMIT ${CASH_FORECAST_PARTIES_MAX}`.execute(ctx.trx);

  return rows.map((r) => ({
    partyId: r.party_id,
    revenue: canonical(money(r.net_revenue)),
    cogs: r.has_stock_moves
      ? r.has_stock_cogs
        ? canonical(money(r.stock_cogs).toDecimalPlaces(WORKING_CAPITAL_MONEY_SCALE, Decimal.ROUND_HALF_UP))
        : null
      : r.has_ledger_cogs
        ? canonical(money(r.ledger_cogs).toDecimalPlaces(WORKING_CAPITAL_MONEY_SCALE, Decimal.ROUND_HALF_UP))
        : null,
  }));
}

export async function financeWorkingCapitalWorkbench(
  ctx: QueryContext,
  input: FinanceWorkingCapitalInput,
): Promise<WorkingCapitalWorkbench> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = await databaseToday(ctx.trx);
  const periodStr = input.period ?? today.slice(0, 7);
  const fyEndMonth = await fiscalYearEndMonthForPeriod(ctx, periodStr, entity);
  const { from, to } = ledgerPeriod(periodStr, fyEndMonth);

  const defaultAsOf = to < today ? to : today;
  const asOf =
    input.asOf !== undefined ? (input.asOf < today ? input.asOf : today) : defaultAsOf;
  const notStarted = isPeriodNotStarted(from, asOf);
  const flowTo = effectiveFlowTo(from, to, asOf);
  const periodDays = notStarted ? daysInclusive(from, to) : daysInclusive(from, flowTo);

  const effectiveDate = notStarted ? asOf : flowTo;
  const eff = await effectiveBooksRegime(ctx, entity, effectiveDate);
  const activeRegime: AccountingRegime = isInternationalRegime(eff.regime)
    ? eff.regime
    : (
        await statementsBooks(
          ctx,
          entity,
          effectiveDate,
          notStarted ? [{ from: asOf, to: asOf }] : [{ from, to: flowTo }],
        )
      ).regime;
  const arPrefix = isInternationalRegime(activeRegime)
    ? accountFor(activeRegime, 'accounts_receivable')
    : RECEIVABLE_ACCOUNT;
  const apPrefix = isInternationalRegime(activeRegime)
    ? accountFor(activeRegime, 'accounts_payable')
    : PAYABLE_ACCOUNT;

  // 1-3. Parallel Stage 1: AR/AP aggregates (AP top parties included, eliminating duplicate AP scan),
  // AR live aging customers, GL closing inventory, and period flows (skipped when asOf < from so future revenue is never read).
  const seenArDocs = { documents: 0 };
  const [arAgg, loadedCustomers, apAgg, closingInventory, ledgerTotals, customerRevenue, periodPurchases] =
    await Promise.all([
      readSideAggregates(ctx, entity, 'receivable', asOf, arPrefix),
      loadCustomers(ctx, entity, asOf, undefined, {
        customers: CASH_FORECAST_PARTIES_MAX + 1,
        documents: CASH_FORECAST_DOCUMENTS_MAX,
        entriesTo: asOf,
        seen: seenArDocs,
        accountPrefix: arPrefix,
      }),
      readSideAggregates(ctx, entity, 'payable', asOf, apPrefix),
      readClosingInventoryBalance(ctx, entity, asOf, activeRegime),
      notStarted
        ? Promise.resolve({ revenue: '0', cogs: '0' })
        : readPeriodLedgerTotals(ctx, entity, from, flowTo, activeRegime),
      notStarted
        ? Promise.resolve({ parties: [] as PartyAmountInput[], total: '0', partyCount: 0 })
        : readCustomerRevenueConcentration(ctx, entity, from, flowTo),
      notStarted ? Promise.resolve('0') : readPeriodPurchasesTotal(ctx, entity, from, flowTo),
    ]);

  const arTruncated =
    loadedCustomers.length > CASH_FORECAST_PARTIES_MAX ||
    seenArDocs.documents > CASH_FORECAST_DOCUMENTS_MAX;
  const arCustomers = loadedCustomers.slice(0, CASH_FORECAST_PARTIES_MAX);

  const arInvoices: AgingInvoice[] = [];
  const arUndatedByParty: PartyAmountInput[] = [];
  for (const customer of arCustomers) {
    for (const inv of customer.receivable.open) {
      arInvoices.push({
        partyId: customer.partyId,
        partyName: customer.name,
        amountDue: inv.amountDue,
        daysOverdue: inv.daysOverdue,
      });
    }
    if (money(customer.receivable.other).gt(ZERO)) {
      arUndatedByParty.push({
        partyId: customer.partyId,
        partyName: customer.name,
        amount: customer.receivable.other,
      });
    }
  }
  const arPartylessPos = Decimal.max(money(arAgg.partylessBalance), ZERO);
  const arExactTotalOpen = canonical(money(arAgg.openTotal).plus(arPartylessPos));

  // AP (331) allocation using topParties returned directly by readSideAggregates('payable')
  const foundSuppliers = apAgg.topParties;
  let apTruncated = foundSuppliers.length > CASH_FORECAST_PARTIES_MAX;

  const apPartylessDec = money(apAgg.partylessBalance);
  let unnamedPaid = apPartylessDec.isNegative() ? apPartylessDec.negated() : ZERO;
  const apPartylessUndated = apPartylessDec.gt(ZERO) ? canonical(apPartylessDec) : '0';

  const suppliers = foundSuppliers.slice(0, CASH_FORECAST_PARTIES_MAX).map((supplier) => {
    const take = Decimal.min(unnamedPaid, money(supplier.balance));
    unnamedPaid = unnamedPaid.minus(take);
    return {
      partyId: supplier.partyId,
      balance: money(supplier.balance).minus(take).toFixed(),
    };
  });

  // Parallel Stage 2: AP documents, AP party names, and watchlist customer costing overlay
  const supplierIds = suppliers.map((s) => s.partyId);
  const candidateIds = notStarted ? [] : selectWatchlistCandidateIds(arCustomers);
  const [probedDocs, supplierNames, customerCosting] = await Promise.all([
    purchaseDocuments(ctx, entity, asOf, supplierIds, CASH_FORECAST_DOCUMENTS_MAX + 1, apPrefix),
    readPartyNames(ctx, supplierIds),
    notStarted
      ? Promise.resolve([] as CustomerCostingOverlayInput[])
      : readWatchlistCustomerCosting(ctx, entity, from, flowTo, activeRegime, candidateIds),
  ]);

  if (probedDocs.length > CASH_FORECAST_DOCUMENTS_MAX) apTruncated = true;
  const apDocs = probedDocs.slice(0, CASH_FORECAST_DOCUMENTS_MAX);
  const apDocsByParty = new Map<string, typeof apDocs>();
  for (const doc of apDocs) {
    const list = apDocsByParty.get(doc.partyId);
    if (list) list.push(doc);
    else apDocsByParty.set(doc.partyId, [doc]);
  }

  const apInvoices: WorkingCapitalPayableInvoiceInput[] = [];
  const apUndatedByParty: PartyAmountInput[] = [];
  let apEstimatedDueDates = false;
  for (const supplier of suppliers) {
    const name = supplierNames.get(supplier.partyId) ?? null;
    const pool = allocatePayable(apDocsByParty.get(supplier.partyId) ?? [], supplier.balance, [], asOf);
    for (const open of pool.open) {
      apInvoices.push({
        partyId: supplier.partyId,
        partyName: name,
        amountDue: open.amountDue,
        daysOverdue: open.daysOverdue,
        dueDate: open.dueDate,
        dueDateEstimated: open.dueDateEstimated,
      });
      if (open.dueDateEstimated) apEstimatedDueDates = true;
    }
    if (money(pool.unlinked).gt(ZERO)) {
      apUndatedByParty.push({
        partyId: supplier.partyId,
        partyName: name,
        amount: pool.unlinked,
      });
    }
  }
  const apExactTotalOpen = canonical(Decimal.max(money(apAgg.openTotal).plus(apPartylessDec), ZERO));

  return buildWorkingCapitalWorkbench({
    period: periodStr,
    from,
    to,
    flowTo,
    asOf,
    periodDays,
    legalEntityId: entity,
    regime: activeRegime,
    arInvoices,
    arUndatedByParty,
    arPartylessUndated: canonical(arPartylessPos),
    arAdvances: arAgg.advanceTotal,
    arExactTotalOpen: arTruncated ? arExactTotalOpen : undefined,
    arExactOpenPartyCount: arTruncated ? arAgg.openPartyCount : undefined,
    arTruncated,
    apInvoices,
    apUndatedByParty,
    apPartylessUndated,
    apAdvances: apAgg.advanceTotal,
    apExactTotalOpen: apTruncated ? apExactTotalOpen : undefined,
    apExactOpenPartyCount: apTruncated ? apAgg.netOpenPartyCount : undefined,
    apEstimatedDueDates,
    apTruncated,
    closingInventory,
    periodRevenue: ledgerTotals.revenue,
    periodCogs: ledgerTotals.cogs,
    periodPurchases,
    customerRevenueParties: customerRevenue.parties,
    customerRevenueTotal: customerRevenue.total,
    customerRevenuePartyCount: customerRevenue.partyCount,
    customerCosting,
    watchlistLimit: WORKING_CAPITAL_WATCHLIST_MAX,
  });
}

export const financeWorkingCapitalWorkbenchQuery = defineQuery({
  name: 'finance.working_capital.workbench',
  input: zFinanceWorkingCapitalInput,
  access: ALL,
  handler: (ctx, input): Promise<WorkingCapitalWorkbench> =>
    financeWorkingCapitalWorkbench(ctx, input),
});
