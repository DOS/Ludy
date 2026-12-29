// SPDX-License-Identifier: AGPL-3.0-only
// Shared period reads for finance.books_health.summary so tax-risk-audit, month-close,
// and books-health reuse one portal reconciliation, bank balance check, open bank line count,
// negative cash day count, and open staff advance count per transaction (#9672).
import { sql } from 'kysely';
import type { BankAccountBalanceCheck, VatFilingPeriod } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { bankBalanceChecks } from './bank-balance-check.ts';
import { BANK_LINE_PENDING_COMMANDS } from './bank-match.ts';
import { notFeedRemovedBankLine, openBankLine } from './bank-open-line.ts';
import { dailyCashNets } from './cash-balance.ts';
import { accountFor } from './domain/account-map.ts';
import { negativeCashDays } from './domain/cash-balance.ts';
import { monthBounds, portalPeriods, type MonthBounds } from './domain/month-close.ts';
import { databaseToday } from './period-lock.ts';
import { reconcilePeriod } from './portal-list.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

export interface SharedPortalDirectionSummary {
  period: string;
  missing: number;
  amountMismatch: number;
}

export interface SharedPortalCheck {
  purchase: SharedPortalDirectionSummary | null;
  sale: SharedPortalDirectionSummary | null;
}

export interface SharedPeriodReads {
  entity: string;
  bounds: MonthBounds;
  today: string;
  filingPeriod: VatFilingPeriod | null;
  portalCheck: SharedPortalCheck;
  bankChecks: BankAccountBalanceCheck[];
  unbookedBankLines: number;
  negativeCashDays: number;
  openStaffAdvances: number;
}

export async function readSharedFilingPeriod(ctx: QueryContext): Promise<VatFilingPeriod | null> {
  const org = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('vat_filing_period')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return (org?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
}

export async function readSharedPortalCheck(
  ctx: QueryContext,
  entity: string,
  month: string,
  kind: VatFilingPeriod | null,
): Promise<SharedPortalCheck> {
  const preference = portalPeriods(month, kind);
  const lists = await ctx.trx
    .selectFrom('ludy_finance.portal_invoice_list')
    .select(['period', 'direction'])
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period', 'in', preference)
    .where('status', '=', 'done')
    .where('removed_at', 'is', null)
    .execute();

  let purchase: SharedPortalDirectionSummary | null = null;
  let sale: SharedPortalDirectionSummary | null = null;

  for (const direction of ['purchase', 'sale'] as const) {
    const period = preference.find((p) => lists.some((l) => l.period === p && l.direction === direction));
    if (period === undefined) continue;
    const { reconciliation } = await reconcilePeriod(ctx, period, entity, direction);
    const summary: SharedPortalDirectionSummary = {
      period,
      missing: reconciliation.summary.missing,
      amountMismatch: reconciliation.summary.amountMismatch,
    };
    if (direction === 'purchase') purchase = summary;
    else sale = summary;
  }

  return { purchase, sale };
}

export async function readSharedUnbookedBankLines(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
): Promise<number> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.bank_line as l')
    .select(sql<string>`pg_catalog.count(*)`.as('n'))
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', entity)
    .where('l.value_date', '>=', b.from)
    .where('l.value_date', '<', b.next)
    .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS))
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}

export async function readSharedOpenStaffAdvances(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  advanceAccount?: string,
): Promise<number> {
  const accountPrefix =
    advanceAccount ?? accountFor((await effectiveBooksRegime(ctx, entity, b.last)).regime, 'employee_advances');
  const kept = sql`coalesce(dp.duplicate_of, l.party_id)`;
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
    FROM (
      SELECT ${kept} AS party_id, pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit) AS balance
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
      LEFT JOIN ludy_kernel.party dp ON dp.org_id = l.org_id AND dp.id = l.party_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), accountPrefix)}
        AND j.entry_date <= ${b.last}::date
      GROUP BY ${kept}
    ) g
    JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = g.party_id
    WHERE g.party_id IS NOT NULL AND g.balance > 0`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

export async function hasEntityAccountingActivity(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entity: string,
  bounds: MonthBounds,
  options: { includePortalLists: boolean; portalPeriodFilter?: readonly string[] | undefined },
): Promise<boolean> {
  const periodList = options.portalPeriodFilter;
  const portalExists =
    options.includePortalLists && (!periodList || periodList.length > 0)
      ? periodList
        ? sql`EXISTS (
            SELECT 1 FROM ludy_finance.portal_invoice_list p
            WHERE p.org_id = ${ctx.orgId}::uuid
              AND p.legal_entity_id = ${entity}::uuid
              AND p.status = 'done'
              AND p.period IN (${sql.join(periodList)})
              AND p.removed_at IS NULL
          )`
        : sql`EXISTS (
            SELECT 1 FROM ludy_finance.portal_invoice_list p
            WHERE p.org_id = ${ctx.orgId}::uuid
              AND p.legal_entity_id = ${entity}::uuid
              AND p.status = 'done'
              AND p.removed_at IS NULL
          )`
      : sql`false`;

  const { rows } = await sql<{ has_data: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.legal_entity_id = ${entity}::uuid
          AND e.entry_date <= ${bounds.last}::date
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.bank_line l
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.legal_entity_id = ${entity}::uuid
          AND l.value_date < ${bounds.next}::date
          AND ${notFeedRemovedBankLine('l')}
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${entity}::uuid
          AND m.move_date < ${bounds.next}::date
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.legal_entity_id = ${entity}::uuid
          AND d.invoice_date <= ${bounds.last}::date
      )
      OR ${portalExists}
    ) AS has_data`.execute(ctx.trx);
  return rows[0]?.has_data === true;
}

export async function readSharedPeriodReads(
  ctx: QueryContext,
  entity: string,
  month: string,
): Promise<SharedPeriodReads> {
  const bounds = monthBounds(month);
  const today = await databaseToday(ctx.trx);
  const filingPeriod = await readSharedFilingPeriod(ctx);
  const cashUpTo = bounds.last < today ? bounds.last : today;
  const { regime } = await effectiveBooksRegime(ctx, entity, bounds.last);
  const advanceAccount = accountFor(regime, 'employee_advances');
  const cashOpts = { prefix: accountFor(regime, 'cash_on_hand'), upTo: cashUpTo };

  const [portalCheck, bankChecks, unbookedBankLines, cashNets, openStaffAdvances] = await Promise.all([
    readSharedPortalCheck(ctx, entity, bounds.month, filingPeriod),
    bankBalanceChecks(ctx, entity, bounds.month, { diagnose: true }),
    readSharedUnbookedBankLines(ctx, entity, bounds),
    dailyCashNets(ctx, entity, cashOpts),
    readSharedOpenStaffAdvances(ctx, entity, bounds, advanceAccount),
  ]);

  return {
    entity,
    bounds,
    today,
    filingPeriod,
    portalCheck,
    bankChecks,
    unbookedBankLines,
    negativeCashDays: negativeCashDays(cashNets, bounds.from, cashUpTo).length,
    openStaffAdvances,
  };
}
