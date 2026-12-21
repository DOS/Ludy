// SPDX-License-Identifier: AGPL-3.0-only
// finance.working_capital.workbench (Wave 7C-2A, issue #10960):
// Read-only composite Working Capital (DSO/DPO), Live AR/AP Aging, Top-3 Party Concentration
// & Credit-Risk Watchlist query for ONE legal entity under caller RLS (org_id + ctx_le_scope()).
// Reuses existing aging (loadCustomers, payableParties, purchaseDocuments, allocatePayable),
// party-ranking, and costing query patterns read-only without N+1 queries or unbounded scans.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  CASH_FORECAST_DOCUMENTS_MAX,
  CASH_FORECAST_PARTIES_MAX,
  zId,
  zLedgerPeriod,
  zLocalDate,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, PAYABLE_ACCOUNT, RECEIVABLE_ACCOUNT, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import type { AgingInvoice } from './domain/aging.ts';
import { allocatePayable } from './domain/cash-forecast.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { canonical } from './domain/money.ts';
import {
  WATCHLIST_OVERDUE_DAYS_THRESHOLD,
  WATCHLIST_OVERDUE_RATIO_HIGH_PCT,
  WORKING_CAPITAL_CONCENTRATION_TOP,
  WORKING_CAPITAL_WATCHLIST_MAX,
  buildWorkingCapitalWorkbench,
  daysInclusive,
  effectiveFlowTo,
  type CustomerCostingOverlayInput,
  type PartyAmountInput,
  type WorkingCapitalWorkbench,
} from './domain/working-capital.ts';
import { fiscalYearEndMonthForPeriod } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { payableParties, purchaseDocuments } from './open-payables.ts';
import { loadCustomers, type Customer } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';
import { statementsBooks } from './statements-regime.ts';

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
  advanceTotal: string;
  partylessBalance: string;
}

/**
 * Single grouped aggregate on ludy_finance.journal_line for 131 or 331 as of `asOf`:
 * returns total positive party balances, positive party count, opposite-side advances,
 * and net partyless balance in one sargable pass.
 */
async function readSideAggregates(
  ctx: QueryContext,
  entity: string,
  side: 'receivable' | 'payable',
  asOf: string,
): Promise<SideAggregates> {
  const balance = side === 'receivable' ? sql`l.debit - l.credit` : sql`l.credit - l.debit`;
  const accountPrefix = side === 'receivable' ? RECEIVABLE_ACCOUNT : PAYABLE_ACCOUNT;
  const { rows } = await sql<{
    open_total: string;
    open_party_count: string;
    advance_total: string;
    partyless_balance: string;
  }>`
    WITH party_bal AS (
      SELECT
        CASE WHEN l.party_id IS NULL THEN NULL ELSE pg_catalog.coalesce(x.duplicate_of, x.id) END AS kept_party_id,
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
      GROUP BY CASE WHEN l.party_id IS NULL THEN NULL ELSE pg_catalog.coalesce(x.duplicate_of, x.id) END
    )
    SELECT
      pg_catalog.coalesce(pg_catalog.sum(balance) FILTER (WHERE kept_party_id IS NOT NULL AND balance > 0), 0)::text AS open_total,
      pg_catalog.count(*) FILTER (WHERE kept_party_id IS NOT NULL AND balance > 0)::text AS open_party_count,
      pg_catalog.coalesce(pg_catalog.sum(-balance) FILTER (WHERE kept_party_id IS NOT NULL AND balance < 0), 0)::text AS advance_total,
      pg_catalog.coalesce(pg_catalog.sum(balance) FILTER (WHERE kept_party_id IS NULL), 0)::text AS partyless_balance
    FROM party_bal`.execute(ctx.trx);

  const row = rows[0];
  return {
    openTotal: canonical(money(row?.open_total ?? '0')),
    openPartyCount: Number(row?.open_party_count ?? 0),
    advanceTotal: canonical(money(row?.advance_total ?? '0')),
    partylessBalance: canonical(money(row?.partyless_balance ?? '0')),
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
  regime: 'tt133' | 'tt99',
): Promise<{ revenue: string; cogs: string }> {
  const { rows } = await sql<{ net_revenue: string; cogs: string }>`
    WITH entry_rollup AS (
      SELECT
        e.id,
        e.reverses_entry_id IS NOT NULL AS is_reversal,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), '911')}) AS touches_911,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), '521')}) AS touches_521,
        pg_catalog.coalesce(pg_catalog.sum(jl.debit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '511')}), 0) AS dr_511,
        pg_catalog.coalesce(pg_catalog.sum(jl.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '511')}), 0) AS cr_511,
        pg_catalog.coalesce(pg_catalog.sum(jl.debit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '521')}), 0) AS dr_521,
        pg_catalog.coalesce(pg_catalog.sum(jl.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '521')}), 0) AS cr_521,
        pg_catalog.coalesce(pg_catalog.sum(jl.debit - jl.credit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '632')}), 0) AS net_632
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
      pg_catalog.coalesce(pg_catalog.sum(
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
      pg_catalog.coalesce(pg_catalog.sum(er.net_632), 0)::text AS cogs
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
      SELECT pg_catalog.coalesce(x.duplicate_of, x.id) AS party_id, pg_catalog.sum(d.subtotal) AS net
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
      GROUP BY pg_catalog.coalesce(x.duplicate_of, x.id)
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
    SELECT pg_catalog.coalesce(pg_catalog.sum(d.subtotal), 0)::text AS total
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
 * Uses closed stock_period unit costs when available for the customer's outbound moves, else
 * party-attributed 632 ledger lines; returns cogs: null when no costing data exists for a customer.
 */
async function readWatchlistCustomerCosting(
  ctx: QueryContext,
  entity: string,
  from: string,
  flowTo: string,
  regime: 'tt133' | 'tt99',
  candidateIds: readonly string[],
): Promise<CustomerCostingOverlayInput[]> {
  if (candidateIds.length === 0) return [];
  const fromMonthStart = `${from.slice(0, 7)}-01`;
  const toMonthStart = `${flowTo.slice(0, 7)}-01`;

  const { rows } = await sql<{
    party_id: string;
    net_revenue: string;
    has_stock_cogs: boolean;
    stock_cogs: string;
    has_ledger_cogs: boolean;
    ledger_cogs: string;
  }>`
    WITH entry_lines AS (
      SELECT
        e.id AS entry_id,
        e.reverses_entry_id IS NOT NULL AS is_reversal,
        jl.account_code,
        jl.debit,
        jl.credit,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), '911')}) OVER (PARTITION BY e.id) AS touches_911,
        pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), '521')}) OVER (PARTITION BY e.id) AS touches_521,
        pg_catalog.coalesce(
          jl.party_id,
          CASE
            WHEN pg_catalog.min(jl.party_id::text) OVER (PARTITION BY e.id) = pg_catalog.max(jl.party_id::text) OVER (PARTITION BY e.id)
            THEN (pg_catalog.min(jl.party_id::text) OVER (PARTITION BY e.id))::uuid
          END
        ) AS resolved_party_id
      FROM ludy_finance.journal_entry e
      JOIN ludy_finance.journal_line jl
        ON jl.org_id = e.org_id AND jl.entry_id = e.id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${from}::date
        AND e.entry_date <= ${flowTo}::date
    ),
    rev_by_party AS (
      SELECT
        pg_catalog.coalesce(dp.duplicate_of, el.resolved_party_id) AS party_id,
        pg_catalog.coalesce(pg_catalog.sum(
          CASE
            WHEN ${prefixConditionSql(sql.ref('el.account_code'), '511')} THEN
              CASE
                WHEN el.is_reversal THEN
                  (-el.debit) - CASE WHEN ${regime}::text = 'tt99' AND el.touches_521 THEN 0 ELSE (-el.credit) END
                ELSE
                  el.credit - CASE WHEN ${regime}::text = 'tt99' AND el.touches_521 THEN 0 ELSE el.debit END
              END
            WHEN ${regime}::text = 'tt99' AND ${prefixConditionSql(sql.ref('el.account_code'), '521')} THEN
              CASE WHEN el.is_reversal THEN el.credit ELSE -el.debit END
            ELSE 0
          END
        ), 0) AS net_revenue
      FROM entry_lines el
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = ${ctx.orgId}::uuid AND dp.id = el.resolved_party_id
      WHERE el.touches_911 IS NOT TRUE
        AND el.resolved_party_id IS NOT NULL
        AND pg_catalog.coalesce(dp.duplicate_of, el.resolved_party_id) = ANY(${sql.val([...candidateIds])}::uuid[])
        AND (${prefixConditionSql(sql.ref('el.account_code'), '511')} OR (${regime}::text = 'tt99' AND ${prefixConditionSql(sql.ref('el.account_code'), '521')}))
      GROUP BY pg_catalog.coalesce(dp.duplicate_of, el.resolved_party_id)
    ),
    stock_cogs_by_party AS (
      SELECT
        pg_catalog.coalesce(dp.duplicate_of, pd.party_id) AS party_id,
        pg_catalog.count(*) > 0 AS has_cogs,
        pg_catalog.coalesce(pg_catalog.sum(pg_catalog.abs(m.quantity) * pg_catalog.coalesce(spi.unit_cost, 0)), 0) AS cogs
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.purchase_document pd
        ON pd.org_id = m.org_id AND pd.id = m.document_id AND pd.direction = 'sale'
      JOIN ludy_finance.stock_period sp
        ON sp.org_id = m.org_id
       AND sp.legal_entity_id = m.legal_entity_id
       AND sp.period_month >= ${fromMonthStart}::date
       AND sp.period_month <= ${toMonthStart}::date
       AND sp.period_month = pg_catalog.date_trunc('month', m.move_date)::date
      JOIN ludy_finance.stock_period_item spi
        ON spi.org_id = sp.org_id
       AND spi.legal_entity_id = sp.legal_entity_id
       AND spi.period_id = sp.id
       AND spi.item_id = m.item_id
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = m.org_id AND dp.id = pd.party_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${from}::date
        AND m.move_date <= ${flowTo}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND pd.party_id IS NOT NULL
        AND pg_catalog.coalesce(dp.duplicate_of, pd.party_id) = ANY(${sql.val([...candidateIds])}::uuid[])
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = pd.org_id AND v.document_id = pd.id
        )
      GROUP BY pg_catalog.coalesce(dp.duplicate_of, pd.party_id)
    ),
    ledger_cogs_by_party AS (
      SELECT
        pg_catalog.coalesce(dp.duplicate_of, el.resolved_party_id) AS party_id,
        pg_catalog.count(*) > 0 AS has_cogs,
        pg_catalog.coalesce(pg_catalog.sum(el.debit - el.credit), 0) AS cogs
      FROM entry_lines el
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = ${ctx.orgId}::uuid AND dp.id = el.resolved_party_id
      WHERE el.touches_911 IS NOT TRUE
        AND el.resolved_party_id IS NOT NULL
        AND pg_catalog.coalesce(dp.duplicate_of, el.resolved_party_id) = ANY(${sql.val([...candidateIds])}::uuid[])
        AND ${prefixConditionSql(sql.ref('el.account_code'), '632')}
      GROUP BY pg_catalog.coalesce(dp.duplicate_of, el.resolved_party_id)
    )
    SELECT
      rp.party_id,
      rp.net_revenue::text AS net_revenue,
      pg_catalog.coalesce(sc.has_cogs, false) AS has_stock_cogs,
      pg_catalog.coalesce(sc.cogs, 0)::text AS stock_cogs,
      pg_catalog.coalesce(lc.has_cogs, false) AS has_ledger_cogs,
      pg_catalog.coalesce(lc.cogs, 0)::text AS ledger_cogs
    FROM rev_by_party rp
    LEFT JOIN stock_cogs_by_party sc ON sc.party_id = rp.party_id
    LEFT JOIN ledger_cogs_by_party lc ON lc.party_id = rp.party_id
    LIMIT ${CASH_FORECAST_PARTIES_MAX}`.execute(ctx.trx);

  return rows.map((r) => ({
    partyId: r.party_id,
    revenue: canonical(money(r.net_revenue)),
    cogs: r.has_stock_cogs
      ? canonical(money(r.stock_cogs))
      : r.has_ledger_cogs
        ? canonical(money(r.ledger_cogs))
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
  const flowTo = effectiveFlowTo(from, to, asOf);
  const periodDays = daysInclusive(from, flowTo);

  const books = await statementsBooks(ctx, entity, flowTo, [{ from, to: flowTo }]);

  // 1. AR (131) live aging + exact aggregate totals
  const arAgg = await readSideAggregates(ctx, entity, 'receivable', asOf);
  const seenArDocs = { documents: 0 };
  const loadedCustomers = await loadCustomers(ctx, entity, asOf, undefined, {
    customers: CASH_FORECAST_PARTIES_MAX + 1,
    documents: CASH_FORECAST_DOCUMENTS_MAX,
    entriesTo: asOf,
    seen: seenArDocs,
  });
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

  // 2. AP (331) live aging + exact aggregate totals (same allocation rules as aging.ts)
  const apAgg = await readSideAggregates(ctx, entity, 'payable', asOf);
  const foundSuppliers = await payableParties(ctx, entity, asOf, CASH_FORECAST_PARTIES_MAX + 1);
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

  const probedDocs = await purchaseDocuments(
    ctx,
    entity,
    asOf,
    suppliers.map((s) => s.partyId),
    CASH_FORECAST_DOCUMENTS_MAX + 1,
  );
  if (probedDocs.length > CASH_FORECAST_DOCUMENTS_MAX) apTruncated = true;
  const apDocs = probedDocs.slice(0, CASH_FORECAST_DOCUMENTS_MAX);
  const apDocsByParty = new Map<string, typeof apDocs>();
  for (const doc of apDocs) {
    const list = apDocsByParty.get(doc.partyId);
    if (list) list.push(doc);
    else apDocsByParty.set(doc.partyId, [doc]);
  }
  const supplierNames = await readPartyNames(
    ctx,
    suppliers.map((s) => s.partyId),
  );

  const apInvoices: AgingInvoice[] = [];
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

  // 3. Period flow totals (revenue, COGS, purchases) + Top-3 customer revenue concentration
  const [ledgerTotals, customerRevenue, periodPurchases] = await Promise.all([
    readPeriodLedgerTotals(ctx, entity, from, flowTo, books.regime),
    readCustomerRevenueConcentration(ctx, entity, from, flowTo),
    readPeriodPurchasesTotal(ctx, entity, from, flowTo),
  ]);

  // 4. Batched costing overlay strictly for overdue watchlist candidates
  const candidateIds = selectWatchlistCandidateIds(arCustomers);
  const customerCosting = await readWatchlistCustomerCosting(
    ctx,
    entity,
    from,
    flowTo,
    books.regime,
    candidateIds,
  );

  return buildWorkingCapitalWorkbench({
    period: periodStr,
    from,
    to,
    flowTo,
    asOf,
    periodDays,
    legalEntityId: entity,
    regime: books.regime,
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
    apExactOpenPartyCount: apTruncated ? apAgg.openPartyCount : undefined,
    apEstimatedDueDates,
    apTruncated,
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
