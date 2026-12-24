// SPDX-License-Identifier: AGPL-3.0-only
// finance.month_close: the month-close checklist of the Kế toán screen, read only. For one legal entity and one calendar month it counts, by a read of the books each, what a
// person still has to do before the month can be locked: pending proposals dated in the month, tax-portal invoices that match no voucher, bank statement lines not booked, marketplace
// settlements and payouts not recorded, days on which cash on hand (111) ended below zero (#6769), persons with an open staff advance on account 141 at month end (#6925), the stock close not run, the VAT return not marked as filed, the month's depreciation and prepaid-cost allocation not posted, brought-forward depreciation that does not match account 214 of the opening entry (#6792, a warning), the period lock not covering the month. Every read is scoped by org_id and by the
// entity (and the restrictive le_scope policy of each table applies on top), is a count and never a list, and reads no amount. The coworker's note over the open items is asked of the
// model elsewhere (apps/kernel finance-month-close-ai.ts); nothing here writes or posts.
import { sql } from 'kysely';
import {
  isInternationalRegime,
  zFinanceMonthCloseInput,
  type FinanceMonthCloseInput,
  type MonthClose,
  type VatFilingPeriod,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { MARKETPLACE_PAYOUT_ADJUSTMENTS_MAX, MARKETPLACE_PAYOUT_COMMAND, MARKETPLACE_SETTLEMENT_COMMAND } from '@ludy/kernel-contract';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { bankBalanceChecks } from './bank-balance-check.ts';
import { BANK_LINE_PENDING_COMMANDS } from './bank-match.ts';
import { openBankLine } from './bank-open-line.ts';
import { orgBookCurrency } from './book-currency.ts';
import { dailyCashNets } from './cash-balance.ts';
import { accountFor } from './domain/account-map.ts';
import { summarizeMonthBankBalanceMismatches } from './domain/bank-balance-check.ts';
import { negativeCashDays } from './domain/cash-balance.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { minorUnits } from './domain/money.ts';
import { declaringPeriods, vatPeriod } from './domain/vat-return.ts';
import { buildMonthClose, lockCovers, monthBounds, monthOver, portalPeriods, vatMarkPeriod, type MonthBounds } from './domain/month-close.ts';
import { openingDepreciationFor } from './fixed-asset-opening-check.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { settlementMonthsFor } from './marketplace-settlement-months.ts';
import type { SettlementVatRate } from './marketplace-settlement-posting.ts';
import { offeredMonths, separateReturnOn } from './marketplace-settlement-vat.ts';
import { liveDepreciationLine } from './depreciation-live.ts';
import { databaseToday, periodLockedThrough } from './period-lock.ts';
import { type SharedPeriodReads, type SharedPortalCheck } from './period-shared.ts';
import { reconcilePeriod } from './portal-list.ts';
import { reversedSource } from './source-entry.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DATE = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';

// The org's filing period (an org that never set one files monthly, so null reads as month).
async function filingPeriod(ctx: QueryContext): Promise<VatFilingPeriod | null> {
  const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select('vat_filing_period').where('org_id', '=', ctx.orgId).executeTakeFirst();
  return (org?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
}

// Finance proposals still pending whose own date is in the month: the voucher's date (a cash or journal voucher), the invoice's issue date (a purchase or sale), else the day the
// proposal was made (Vietnam time). A proposal that needs no voucher date, such as a marketplace settlement, is dated by the day it was made. The date is compared as the text it is
// stored as (an ISO date sorts as text), so one impossible date in a payload ("2026-02-31") cannot raise an error and break the checklist: it sorts into the month it names, as a day that cannot exist but harms nothing.
async function pendingProposals(ctx: QueryContext, entity: string, b: MonthBounds): Promise<number> {
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
    FROM ludy_kernel.proposal p
    CROSS JOIN LATERAL (
      SELECT COALESCE(
        CASE WHEN p.payload->>'date' ~ ${DATE} THEN p.payload->>'date' END,
        CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${DATE} THEN p.payload #>> '{invoice,issueDate}' END,
        pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
      ) AS dated
    ) d
    WHERE p.org_id = ${ctx.orgId}::uuid AND p.legal_entity_id = ${entity}::uuid AND p.status = 'pending' AND p.command LIKE 'finance.%'
      AND d.dated >= ${b.from} AND d.dated < ${b.next}`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

// Invoices of the tax portal's lists of the month's VAT period that match no voucher the books hold (the portal reconciliation's missing and different-amount outcomes), from the same
// reconciliation the Tax portal check screen shows. An invoice that is only a proposal in the Inbox is left out: that proposal is counted in the first item. Each direction (purchases,
// sales) is read from one period's list: for a quarterly filer in the last month of the quarter the quarter's when there is one, else the month's own, so one invoice is never counted from
// two lists and a month's sales list is not dropped because the quarter has a purchase list. Null when no list was read for either direction: there is then nothing to compare.
async function unmatchedInvoices(ctx: QueryContext, entity: string, month: string, kind: VatFilingPeriod | null): Promise<{ count: number; period: string; direction?: 'sale' } | null> {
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
  const read: Array<{ direction: 'purchase' | 'sale'; period: string; unmatched: number }> = [];
  for (const direction of ['purchase', 'sale'] as const) {
    const period = preference.find((p) => lists.some((l) => l.period === p && l.direction === direction));
    if (period === undefined) continue;
    const { reconciliation } = await reconcilePeriod(ctx, period, entity, direction);
    read.push({ direction, period, unmatched: reconciliation.summary.missing + reconciliation.summary.amountMismatch });
  }
  if (read.length === 0) return null;
  const purchases = read.find((r) => r.direction === 'purchase');
  const sales = read.find((r) => r.direction === 'sale');
  const count = read.reduce((n, r) => n + r.unmatched, 0);
  // The link opens the purchase tab; when only the sales side has invoices without a voucher it opens the sales tab instead.
  if ((purchases?.unmatched ?? 0) === 0 && (sales?.unmatched ?? 0) > 0 && sales) return { count, period: sales.period, direction: 'sale' };
  return { count, period: (purchases ?? sales)?.period ?? month };
}

// Bank statement lines dated in the month that no posted, unreversed bank voucher settles, no posted, unreversed platform payout voucher names and no pending voucher proposal holds: the lines the bank
// screen shows as still to do (the rule of finance.bank.open_lines and bankLineStates, here for one month).
export async function unbookedBankLines(ctx: QueryContext, entity: string, b: MonthBounds): Promise<number> {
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

// Marketplace settlements still to post and payouts still to record, whose settlement period ends in the month, with the standing and posted rules of the Sàn screen's worklist and facts
// (finance.marketplace.worklist and .facts) and no cap: the month filter keeps the candidates few. A settlement stands when it is not reversed and not itself a reversal. One already
// waiting on a pending proposal is left out, because that proposal is counted in the first item. Still to post: no posting voucher, and, as facts reads it, something the record command
// would post (a delivery month with an entry that is not empty and has its VAT rate) or sales that wait for their delivery day: a settlement of zero net posts nothing and is not one.
// Still to record: its posting stands (it has a live voucher and no reversed month without a live monthly or whole-settlement replacement), no payout voucher names it, and the payout command would take it (a receivable above zero, money received above
// zero, nothing unexplained that a person cannot classify, and none of the lines it would ask a person to classify holds a fraction of a dong or is too many for one request: the worklist's
// adjustableOf rule), because it refuses the others and no one can clear them. A proposal's settlement id is compared without case, as the worklist's pendingOf does.
async function openMarketplace(ctx: QueryContext, entity: string, b: MonthBounds): Promise<number> {
  const standing = sql`s.org_id = ${ctx.orgId}::uuid AND s.legal_entity_id = ${entity}::uuid AND s.period_end >= ${b.from}::date AND s.period_end <= ${b.last}::date
    AND s.reversal_of IS NULL
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.channel_settlement r WHERE r.org_id = s.org_id AND r.legal_entity_id = s.legal_entity_id AND r.reversal_of = s.id)`;
  const pending = (command: string) =>
    sql`NOT EXISTS (SELECT 1 FROM ludy_kernel.proposal p WHERE p.org_id = s.org_id AND p.command = ${command} AND p.status = 'pending' AND pg_catalog.lower(p.payload->>'settlementId') = pg_catalog.lower(s.id::text))`;
  const candidates = (
    await sql<{ id: string; period_end: string }>`
      SELECT s.id, s.period_end::text AS period_end FROM ludy_finance.channel_settlement s
      WHERE ${standing}
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_voucher v WHERE v.org_id = s.org_id AND v.settlement_id = s.id AND NOT ${reversedSource('v', JOURNAL_VOUCHER_SOURCE)})
        AND ${pending(MARKETPLACE_SETTLEMENT_COMMAND)}`.execute(ctx.trx)
  ).rows;
  let toPost = 0;
  if (candidates.length > 0) {
    const months = await settlementMonthsFor(ctx, candidates.map((c) => ({ id: c.id, periodEnd: c.period_end })));
    const separate = await separateReturnOn(ctx, entity, b.last);
    const vatMemo = new Map<string, SettlementVatRate | null>();
    for (const c of candidates) {
      const m = months.get(c.id) ?? { months: [], waiting: 0 };
      const offered = m.waiting === 0 ? await offeredMonths(ctx, entity, m.months, separate, vatMemo) : { months: m.months };
      if (offered.months.length > 0 || m.waiting > 0) toPost += 1;
    }
  }
  // The lines a person must classify before the payout (adjustableOf): the other amounts above zero, only when the settlement's other amounts add up to something, and the tax withheld when the seller
  // is no household. The settlement is not offered when one of them holds a fraction of a dong (an adjustment is whole dong), or when they come to more than one request carries.
  const household = (await sql<{ kind: string }>`SELECT kind FROM ludy_kernel.legal_entity WHERE org_id = ${ctx.orgId}::uuid AND id = ${entity}::uuid`.execute(ctx.trx)).rows[0]?.kind === 'household';
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n FROM (
      SELECT s.id,
        pg_catalog.sum(l.sales - l.seller_discount - l.refund) AS receivable,
        pg_catalog.sum(l.net) AS received,
        pg_catalog.sum(l.other) AS other_sum,
        pg_catalog.min(l.other) AS other_min,
        pg_catalog.count(*) FILTER (WHERE l.other > 0) AS other_lines,
        pg_catalog.count(*) FILTER (WHERE l.other > 0 AND l.other <> pg_catalog.trunc(l.other)) AS other_fraction,
        pg_catalog.count(*) FILTER (WHERE l.tax_withheld > 0) AS tax_lines,
        pg_catalog.count(*) FILTER (WHERE l.tax_withheld > 0 AND l.tax_withheld <> pg_catalog.trunc(l.tax_withheld)) AS tax_fraction
      FROM ludy_finance.channel_settlement s
      JOIN ludy_finance.channel_settlement_line l ON l.org_id = s.org_id AND l.settlement_id = s.id
      WHERE ${standing}
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_voucher v WHERE v.org_id = s.org_id AND v.settlement_id = s.id AND NOT ${reversedSource('v', JOURNAL_VOUCHER_SOURCE)})
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_voucher j
          WHERE j.org_id = s.org_id AND j.settlement_id = s.id AND j.settlement_month IS NOT NULL
            AND ${reversedSource('j', JOURNAL_VOUCHER_SOURCE)}
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.journal_voucher v2
              WHERE v2.org_id = j.org_id AND v2.settlement_id = j.settlement_id AND (v2.settlement_month = j.settlement_month OR v2.settlement_month IS NULL)
                AND NOT ${reversedSource('v2', JOURNAL_VOUCHER_SOURCE)}))
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_voucher p WHERE p.org_id = s.org_id AND p.payout_settlement_id = s.id)
        AND ${pending(MARKETPLACE_PAYOUT_COMMAND)}
      GROUP BY s.id
    ) x
    WHERE x.receivable > 0 AND x.received > 0 AND (x.other_sum = 0 OR x.other_min >= 0)
      AND NOT (x.other_sum <> 0 AND x.other_fraction > 0)
      AND NOT (NOT ${household}::boolean AND x.tax_fraction > 0)
      AND (CASE WHEN x.other_sum <> 0 THEN x.other_lines ELSE 0 END + CASE WHEN ${household}::boolean THEN 0 ELSE x.tax_lines END) <= ${MARKETPLACE_PAYOUT_ADJUSTMENTS_MAX}::int`.execute(ctx.trx);
  return toPost + Number(rows[0]?.n ?? 0);
}

// Whether the stock close of the month still has to be run: the month is over, no stock close covers it (a close of this month or a later one: months close in order, so a later close
// covers it), and the entity has a stock move the close of this month would have to take in, dated from the month after the last closed month up to the end of this month. A month with
// no move of its own after the last closed one needs no close (as the close command itself says), so it is left out: null.
async function stockCloseOpen(ctx: QueryContext, entity: string, b: MonthBounds, today: string): Promise<boolean | null> {
  if (!monthOver(b, today)) return null;
  const closed = await ctx.trx.selectFrom('ludy_finance.stock_period').select('id').where('org_id', '=', ctx.orgId).where('legal_entity_id', '=', entity).where('period_month', '>=', b.from).limit(1).executeTakeFirst();
  if (closed !== undefined) return false;
  const { rows } = await sql<{ pending: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid AND m.legal_entity_id = ${entity}::uuid AND m.move_date < ${b.next}::date
        AND m.move_date >= COALESCE(
          (SELECT pg_catalog.max(p.period_month) + INTERVAL '1 month' FROM ludy_finance.stock_period p WHERE p.org_id = ${ctx.orgId}::uuid AND p.legal_entity_id = ${entity}::uuid AND p.period_month < ${b.from}::date),
          DATE '0001-01-01')
    ) AS pending`.execute(ctx.trx);
  return rows[0]?.pending === true ? true : null;
}

// Whether the return of the VAT period is not marked as filed: the latest mark of the period (or of the quarter that holds a month, for a filer who changed period) is not a filed one.
async function vatMarkOpen(ctx: QueryContext, entity: string, period: string): Promise<boolean> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.vat_return_filed')
    .select(['period', 'status', 'source'])
    .distinctOn('period')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period', 'in', declaringPeriods(vatPeriod(period)))
    .orderBy('period')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  return !rows.some((r) => r.status === 'filed' && r.source !== null);
}

// Whether the depreciation of the month is still to be posted: null (does not apply) when the month is not over, or the entity has no fixed asset or prepaid cost that starts by the month; else true
// when some asset has an amount above zero for the month and no depreciation line, the rule of the depreciation voucher itself (finance.depreciation.prepare) and of the year-end check. An asset
// that starts later, or that was stopped before the month, has no amount for it, so it never holds the month open. A month the lock already covers is read the same way: the item says what is
// missing, as the year-end item does, and the Fixed assets screen is where its refusal is shown.
async function depreciationOpenFor(ctx: QueryContext, entity: string, b: MonthBounds, today: string): Promise<boolean | null> {
  if (!monthOver(b, today)) return null;
  const bookCurrency = await orgBookCurrency(ctx);
  const minorFactor = new Decimal(10).pow(minorUnits(bookCurrency)).toFixed(0);
  const { rows } = await sql<{ has_assets: boolean; has_open: boolean }>`
    WITH posted_assets AS (
      SELECT DISTINCT dl.asset_id
      FROM ludy_finance.depreciation_line dl
      WHERE dl.org_id = ${ctx.orgId}::uuid
        AND dl.legal_entity_id = ${entity}::uuid
        AND dl.month = ${b.from}::date
        AND ${liveDepreciationLine('dl')}
    )
    SELECT
      EXISTS (
        SELECT 1
        FROM ludy_finance.fixed_asset f
        WHERE f.org_id = ${ctx.orgId}::uuid
          AND f.legal_entity_id = ${entity}::uuid
          AND f.start_month <= ${b.from}::date
      ) AS has_assets,
      EXISTS (
        SELECT 1
        FROM ludy_finance.fixed_asset f
        CROSS JOIN LATERAL (
          SELECT
            ((EXTRACT(YEAR FROM ${b.from}::date)::integer - EXTRACT(YEAR FROM f.start_month)::integer) * 12
             + (EXTRACT(MONTH FROM ${b.from}::date)::integer - EXTRACT(MONTH FROM f.start_month)::integer)) AS month_index
        ) month_calc
        LEFT JOIN posted_assets pa ON pa.asset_id = f.id
        WHERE f.org_id = ${ctx.orgId}::uuid
          AND f.legal_entity_id = ${entity}::uuid
          AND f.start_month <= ${b.from}::date
          AND (f.ended_month IS NULL OR f.ended_month >= ${b.from}::date)
          AND pa.asset_id IS NULL
          AND month_calc.month_index >= f.brought_forward_months
          AND month_calc.month_index < f.months
          AND f.months > f.brought_forward_months
          AND (
            CASE
              WHEN month_calc.month_index < f.months - 1
              THEN pg_catalog.div(
                (f.cost - f.brought_forward_amount) * ${minorFactor}::numeric,
                NULLIF(f.months - f.brought_forward_months, 0)::numeric
              ) / ${minorFactor}::numeric
              ELSE (f.cost - f.brought_forward_amount)
                - (pg_catalog.div(
                  (f.cost - f.brought_forward_amount) * ${minorFactor}::numeric,
                  NULLIF(f.months - f.brought_forward_months, 0)::numeric
                ) / ${minorFactor}::numeric)
                * (f.months - f.brought_forward_months - 1)
            END
          ) > 0
      ) AS has_open`.execute(ctx.trx);
  if (rows[0]?.has_assets !== true) return null;
  return rows[0]?.has_open === true;
}

// Persons with an open staff advance (regime employee_advances account: 141 under VN TT133/TT99 or 1130 under international regimes, and sub-accounts, debit minus credit > 0) through the month's last day (#6925, #12381), read from the entity's own ledger only (no ludy_hr
// read, no day threshold: Circular 133/2016/TT-BTC Art. 21 sets none). Folds duplicate parties (#887) like finance.advance.list; reversal entries carry mirror lines so reversals dated
// through the month's last day net out. Unnamed lines (party_id IS NULL) and over-settled credit balances (balance <= 0) are not counted. Returns a count only: no names, no amounts.
async function openStaffAdvances(ctx: QueryContext, entity: string, b: MonthBounds, advanceAccount: string): Promise<number> {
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
        AND ${prefixConditionSql(sql.ref('l.account_code'), advanceAccount)}
        AND j.entry_date <= ${b.last}::date
      GROUP BY ${kept}
    ) g
    JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = g.party_id
    WHERE g.party_id IS NOT NULL AND g.balance > 0`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

function unmatchedInvoicesFromShared(
  shared: SharedPortalCheck,
  month: string,
): { count: number; period: string; direction?: 'sale' } | null {
  const read: Array<{ direction: 'purchase' | 'sale'; period: string; unmatched: number }> = [];
  if (shared.purchase) {
    read.push({
      direction: 'purchase',
      period: shared.purchase.period,
      unmatched: shared.purchase.missing + shared.purchase.amountMismatch,
    });
  }
  if (shared.sale) {
    read.push({
      direction: 'sale',
      period: shared.sale.period,
      unmatched: shared.sale.missing + shared.sale.amountMismatch,
    });
  }
  if (read.length === 0) return null;
  const purchases = read.find((r) => r.direction === 'purchase');
  const sales = read.find((r) => r.direction === 'sale');
  const count = read.reduce((n, r) => n + r.unmatched, 0);
  if ((purchases?.unmatched ?? 0) === 0 && (sales?.unmatched ?? 0) > 0 && sales) {
    return { count, period: sales.period, direction: 'sale' };
  }
  return { count, period: (purchases ?? sales)?.period ?? month };
}

export async function financeMonthClose(
  ctx: QueryContext,
  input: FinanceMonthCloseInput,
  shared?: SharedPeriodReads,
): Promise<MonthClose> {
  const entity = shared?.entity ?? (await resolveLegalEntity(ctx, input.legalEntityId));
  const b = shared?.bounds ?? monthBounds(input.month);
  const kind = shared !== undefined ? shared.filingPeriod : await filingPeriod(ctx);
  const today = shared?.today ?? (await databaseToday(ctx.trx));
  const markPeriod = vatMarkPeriod(b.month, kind);
  const cashUpTo = b.last < today ? b.last : today;
  const regime = shared === undefined ? (await effectiveBooksRegime(ctx, entity, b.last)).regime : null;
  const advanceAccount = regime !== null ? accountFor(regime, 'employee_advances') : null;
  const cashOpts =
    regime !== null && isInternationalRegime(regime)
      ? { account: accountFor(regime, 'cash_on_hand'), upTo: cashUpTo }
      : { upTo: cashUpTo };
  return buildMonthClose(entity, b, {
    proposals: await pendingProposals(ctx, entity, b),
    invoices: shared ? unmatchedInvoicesFromShared(shared.portalCheck, b.month) : await unmatchedInvoices(ctx, entity, b.month, kind),
    bank: shared !== undefined ? shared.unbookedBankLines : await unbookedBankLines(ctx, entity, b),
    bankBalanceMismatch: summarizeMonthBankBalanceMismatches(
      shared !== undefined ? shared.bankChecks : await bankBalanceChecks(ctx, entity, b.month, { diagnose: false }),
    ),
    // Only the days that have happened: a balance that is negative today is not also negative on the days still to come.
    cash:
      shared !== undefined
        ? shared.negativeCashDays
        : negativeCashDays(await dailyCashNets(ctx, entity, cashOpts), b.from, cashUpTo).length,
    advances:
      shared !== undefined
        ? shared.openStaffAdvances
        : await openStaffAdvances(ctx, entity, b, advanceAccount ?? accountFor('tt133', 'employee_advances')),
    marketplace: await openMarketplace(ctx, entity, b),
    stock: await stockCloseOpen(ctx, entity, b, today),
    vat: markPeriod === null ? null : { period: markPeriod, open: await vatMarkOpen(ctx, entity, markPeriod) },
    depreciation: await depreciationOpenFor(ctx, entity, b, today),
    openingDepreciation: (await openingDepreciationFor(ctx, entity))?.open ?? null,
    lock: !lockCovers(await periodLockedThrough(ctx, entity), b),
  });
}

export const financeMonthCloseQuery = defineQuery({
  name: 'finance.month_close',
  input: zFinanceMonthCloseInput,
  access: ALL,
  handler: (ctx, input): Promise<MonthClose> => financeMonthClose(ctx, input),
});
