// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic read-only customer receivable summary for pre-meeting briefs (#6669):
// returns open and overdue invoice counts, decimal-string totals grouped by currency (capped at 5, VND first),
// oldest overdue due date, last payment date, and up to 3 most recent non-voided sales invoices
// under the caller's own RLS and whole-org legal-entity scope. No model call and no writes.
import { sql } from 'kysely';
import {
  BRIEF_INVOICES_MAX,
  BRIEF_PAYABLE_CURRENCIES_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  zBriefCustomerSummaryInput,
  zBriefCustomerSummaryOutput,
  type BriefCustomerSummaryOutput,
  type BriefReceivableInvoice,
  type BriefSupplierPayableTotal,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { RECEIVABLE_ACCOUNT, money, type DecimalValue } from '@ludy/l10n-vn';
import { mergeGroupRows, readCollectionSetting } from './collection-settings.ts';
import { canonical } from './domain/money.ts';
import { addDays, type OpenInvoice } from './domain/payment-reminder.ts';
import { bookCurrency, loadCustomers } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';
import { latestRevision } from './source-entry.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface RecentSalesInvoiceRow {
  id: string;
  invoice_number: string;
  invoice_date: string;
  currency: string;
  total: string;
}

function addCurrencyAmount(totals: Map<string, DecimalValue>, currency: string, amount: string): void {
  const prev = totals.get(currency) ?? money(0);
  totals.set(currency, prev.plus(money(amount)));
}

function sortCurrencyTotals(totals: Map<string, DecimalValue>, primaryCurrency = 'VND'): BriefSupplierPayableTotal[] {
  const primary = primaryCurrency.trim().toUpperCase();
  return [...totals.entries()]
    .filter(([, amount]) => amount.greaterThan(0))
    .sort(([a], [b]) => {
      if (a === primary && b !== primary) return -1;
      if (b === primary && a !== primary) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([currency, amount]) => ({ currency, amount: canonical(amount) }));
}

async function effectiveTermsForGroup(ctx: QueryContext, keptId: string, groupPartyIds: readonly string[]): Promise<number> {
  const orgSetting = await readCollectionSetting(ctx);
  const rows = await ctx.trx
    .selectFrom('ludy_finance.customer_collection as c')
    .select(['c.party_id', 'c.terms_days', 'c.paused_until'])
    .where('c.org_id', '=', ctx.orgId)
    .where(sql<boolean>`c.party_id = ANY(${sql.val([...groupPartyIds])}::uuid[])`)
    .orderBy('c.party_id')
    .execute();
  const merged = mergeGroupRows(rows, keptId);
  return merged?.terms_days ?? orgSetting.termsDays;
}

export const customerBriefSummaryQuery = defineQuery({
  name: 'finance.customer.brief_summary',
  input: zBriefCustomerSummaryInput,
  access: STAFF,
  handler: async (ctx, input): Promise<BriefCustomerSummaryOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được tóm tắt công nợ khách hàng');
    }
    const { rows: scope } = await sql<{ whole: boolean }>`
      SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) {
      throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Bạn chỉ xem được một phần sổ sách nên chưa đọc được tóm tắt công nợ khách hàng');
    }

    const { rows: partyRows } = await sql<{ kept: string }>`
      SELECT COALESCE(a.duplicate_of, a.id)::text AS kept
        FROM ludy_kernel.party a
       WHERE a.org_id = ${ctx.orgId}::uuid
         AND a.id = ${input.partyId}::uuid`.execute(ctx.trx);
    const keptId = partyRows[0]?.kept;
    if (!keptId) {
      return zBriefCustomerSummaryOutput.parse({ receivable: null });
    }

    const { rows: groupRows } = await sql<{ id: string }>`
      SELECT x.id::text AS id
        FROM ludy_kernel.party x
       WHERE x.org_id = ${ctx.orgId}::uuid
         AND (x.id = ${keptId}::uuid OR x.duplicate_of = ${keptId}::uuid)`.execute(ctx.trx);
    const groupPartyIds = groupRows.map((r) => r.id);
    if (groupPartyIds.length === 0) {
      return zBriefCustomerSummaryOutput.parse({ receivable: null });
    }

    const book = (await bookCurrency(ctx)).trim().toUpperCase();
    const notVoided = sql<boolean>`NOT EXISTS (
      SELECT 1
        FROM ludy_finance.purchase_document_void v
       WHERE v.org_id = d.org_id
         AND v.document_id = d.id
    )`;
    const effectiveCurrency = sql`CASE WHEN pg_catalog.upper(pg_catalog.btrim(d.currency)) <> ${book} AND d.foreign_total IS NOT NULL AND d.foreign_total > 0 THEN pg_catalog.upper(pg_catalog.btrim(d.currency)) ELSE ${book} END`;
    const effectiveAmount = sql`CASE WHEN pg_catalog.upper(pg_catalog.btrim(d.currency)) <> ${book} AND d.foreign_total IS NOT NULL AND d.foreign_total > 0 THEN d.foreign_total ELSE d.total END`;

    const { rows: recentRows } = await sql<RecentSalesInvoiceRow>`
      SELECT d.id::text AS id,
             coalesce(d.invoice_number, '') AS invoice_number,
             d.invoice_date::text AS invoice_date,
             (${effectiveCurrency}) AS currency,
             (${effectiveAmount})::text AS total
        FROM ludy_finance.purchase_document d
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.direction = 'sale'
         AND d.total >= 0
         AND d.party_id = ANY(${sql.val(groupPartyIds)}::uuid[])
         AND ${notVoided}
       ORDER BY d.invoice_date DESC, d.created_at DESC, d.id DESC
       LIMIT ${BRIEF_INVOICES_MAX}`.execute(ctx.trx);

    if (recentRows.length === 0) {
      return zBriefCustomerSummaryOutput.parse({ receivable: null });
    }

    const today = await databaseToday(ctx.trx);
    const entities = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .orderBy('id')
      .execute();

    let openCount = 0;
    let overdueCount = 0;
    let oldestOverdueDate: string | null = null;
    const openByCurrency = new Map<string, DecimalValue>();
    const overdueByCurrency = new Map<string, DecimalValue>();
    const openByDocId = new Map<string, OpenInvoice>();
    let termsDays: number | null = null;

    for (const entity of entities) {
      for (const customer of await loadCustomers(ctx, entity.id, today, [keptId])) {
        if (termsDays === null) termsDays = customer.termsDays;
        openCount += customer.receivable.open.length;
        overdueCount += customer.overdue.length;
        for (const inv of customer.receivable.open) {
          openByDocId.set(inv.id, inv);
          const invCurrency = inv.currency.trim().toUpperCase();
          if (invCurrency !== book && inv.foreignAmountDue !== null) {
            addCurrencyAmount(openByCurrency, invCurrency, inv.foreignAmountDue);
          } else {
            addCurrencyAmount(openByCurrency, book, inv.amountDue);
          }
        }
        for (const inv of customer.overdue) {
          const invCurrency = inv.currency.trim().toUpperCase();
          if (invCurrency !== book && inv.foreignAmountDue !== null) {
            addCurrencyAmount(overdueByCurrency, invCurrency, inv.foreignAmountDue);
          } else {
            addCurrencyAmount(overdueByCurrency, book, inv.amountDue);
          }
          if (oldestOverdueDate === null || inv.dueDate < oldestOverdueDate) {
            oldestOverdueDate = inv.dueDate;
          }
        }
      }
    }

    const resolvedTermsDays = termsDays ?? (await effectiveTermsForGroup(ctx, keptId, groupPartyIds));

    const paidRow = await ctx.trx
      .selectFrom('ludy_finance.journal_line as l')
      .innerJoin('ludy_finance.journal_entry as je', (join) => join.onRef('je.org_id', '=', 'l.org_id').onRef('je.id', '=', 'l.entry_id'))
      .select((eb) => eb.fn.max('je.entry_date').as('last_paid_date'))
      .where('l.org_id', '=', ctx.orgId)
      .where('l.account_code', 'like', `${RECEIVABLE_ACCOUNT}%`)
      .where('l.credit', '>', '0')
      .where(sql<boolean>`l.party_id = ANY(${sql.val(groupPartyIds)}::uuid[])`)
      .where('je.reverses_entry_id', 'is', null)
      .where('je.source_type', 'not in', ['finance.purchase_document', 'finance.opening_balance'])
      .where(latestRevision('je'))
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry rev WHERE rev.org_id = je.org_id AND rev.reverses_entry_id = je.id)`,
      )
      .executeTakeFirst();

    const sortedOpen = sortCurrencyTotals(openByCurrency, book);
    const sortedOverdue = sortCurrencyTotals(overdueByCurrency, book);
    const omittedCurrencyCount = Math.max(
      0,
      sortedOpen.length - BRIEF_PAYABLE_CURRENCIES_MAX,
      sortedOverdue.length - BRIEF_PAYABLE_CURRENCIES_MAX,
    );

    const recentInvoices: BriefReceivableInvoice[] = recentRows.map((row) => {
      const openInv = openByDocId.get(row.id);
      const status: BriefReceivableInvoice['status'] = openInv
        ? openInv.daysOverdue >= 1
          ? 'overdue'
          : 'open'
        : 'paid';
      return {
        id: row.id,
        number: row.invoice_number.slice(0, 100),
        issuedOn: row.invoice_date,
        dueOn: openInv ? openInv.dueDate : addDays(row.invoice_date, resolvedTermsDays),
        total: canonical(money(row.total)),
        currency: row.currency,
        status,
      };
    });

    return zBriefCustomerSummaryOutput.parse({
      receivable: {
        partyId: input.partyId,
        openCount,
        overdueCount,
        openTotals: sortedOpen.slice(0, BRIEF_PAYABLE_CURRENCIES_MAX),
        overdueTotals: sortedOverdue.slice(0, BRIEF_PAYABLE_CURRENCIES_MAX),
        omittedCurrencyCount,
        oldestOverdueDate,
        lastPaidDate: paidRow?.last_paid_date ?? null,
        recentInvoices,
      },
    });
  },
});
