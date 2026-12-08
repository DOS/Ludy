// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic read-only supplier summary for pre-meeting briefs (#6298):
// returns unpaid payable count, decimal-string totals grouped by currency, oldest unpaid bill date,
// and up to 3 most recent non-voided purchase bills under the caller's own RLS and whole-org legal-entity scope.
// What is unpaid comes from the books, as the vendors page, the aging and the cash forecast read it (#7558, #7559): the supplier's 331 balance (a party and the parties marked as its duplicates are one) is laid
// over its purchase invoices by the same rule (`allocatePayable`: the balance covers the newest invoices, so the oldest are the ones taken as paid), whatever paid them: a payment through Ludy, a cash or bank voucher,
// a bank line matched by hand, or a foreign-currency settlement (which keeps its unsettled remainder). No bank account numbers, no model call, and no writes.
import { sql } from 'kysely';
import {
  BRIEF_BILLS_MAX,
  BRIEF_PAYABLE_CURRENCIES_MAX,
  CASH_FORECAST_DOCUMENTS_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  zBriefSupplierSummaryInput,
  zBriefSupplierSummaryOutput,
  type BriefSupplierSummaryOutput,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { PAYABLE_ACCOUNT, money, type DecimalValue } from '@ludy/l10n-vn';
import { allocatePayable, type OpenPayable } from './domain/cash-forecast.ts';
import { canonical } from './domain/money.ts';
import { settledFxAmountsByDocument } from './fx-settlement.ts';
import { purchaseDocuments } from './open-payables.ts';
import { bookCurrency } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface RecentBillRow {
  id: string;
  invoice_number: string;
  invoice_date: string;
  currency: string;
  total: string;
  zero: boolean;
}

interface ForeignBillRow {
  id: string;
  currency: string;
  foreign_total: string | null;
}

// What the supplier's open bills are as the books hold them: for each legal entity, the 331 balance of the party group as of `today` laid over its purchase invoices (and the invoices entered behind an opening
// balance) by the rule of the aging and the forecast. `inBooks` holds the documents the allocation looked at, so a bill that is in the books and is not open is paid.
async function openBillsOfSupplier(
  ctx: QueryContext,
  keptId: string,
  groupPartyIds: readonly string[],
  today: string,
): Promise<{ open: OpenPayable[]; inBooks: Set<string> }> {
  const entities = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).orderBy('id').execute();
  const open: OpenPayable[] = [];
  const inBooks = new Set<string>();
  for (const entity of entities) {
    const { rows: balanceRows } = await sql<{ balance: string }>`
      SELECT coalesce(pg_catalog.sum(l.credit - l.debit), 0)::text AS balance
        FROM ludy_finance.journal_line l
        JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
       WHERE l.org_id = ${ctx.orgId}::uuid
         AND l.legal_entity_id = ${entity.id}::uuid
         AND l.account_code LIKE ${`${PAYABLE_ACCOUNT}%`}
         AND l.party_id = ANY(${sql.val([...groupPartyIds])}::uuid[])
         AND j.entry_date <= ${today}::date`.execute(ctx.trx);
    const documents = await purchaseDocuments(ctx, entity.id, today, [keptId], CASH_FORECAST_DOCUMENTS_MAX);
    for (const document of documents) inBooks.add(document.id);
    open.push(...allocatePayable(documents, balanceRows[0]?.balance ?? '0', [], today).open);
  }
  return { open, inBooks };
}

// The amount one open bill still owes, in the currency it is written in: a foreign bill keeps its unsettled foreign remainder (its foreign total less what foreign settlements paid), cut in proportion when the
// books cover only part of what is left in dong; every other bill is the dong the allocation left on it.
function openAmountOf(bill: OpenPayable, foreign: ForeignBillRow | undefined, settledForeign: DecimalValue | undefined, bookCode: string): { currency: string; amount: DecimalValue } {
  const owed = money(bill.amountDue);
  const currency = foreign?.currency.trim().toUpperCase() ?? bookCode;
  if (foreign === undefined || foreign.foreign_total === null || currency === bookCode) return { currency: bookCode, amount: owed };
  const foreignTotal = money(foreign.foreign_total);
  const remainingForeign = foreignTotal.minus(settledForeign ?? money(0));
  const remainingBook = money(bill.total).minus(bill.settledBookVnd ? money(bill.settledBookVnd) : money(0));
  if (!foreignTotal.greaterThan(0) || !remainingForeign.greaterThan(0) || !remainingBook.greaterThan(0)) return { currency: bookCode, amount: owed };
  if (owed.greaterThanOrEqualTo(remainingBook)) return { currency, amount: remainingForeign };
  const scale = Math.max(2, foreignTotal.decimalPlaces());
  return { currency, amount: remainingForeign.times(owed).dividedBy(remainingBook).toDecimalPlaces(scale) };
}

export const supplierBriefSummaryQuery = defineQuery({
  name: 'finance.supplier.brief_summary',
  input: zBriefSupplierSummaryInput,
  access: STAFF,
  handler: async (ctx, input): Promise<BriefSupplierSummaryOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được tóm tắt nhà cung cấp');
    }
    const { rows: scope } = await sql<{ whole: boolean }>`
      SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) {
      throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Bạn chỉ xem được một phần sổ sách nên chưa đọc được tóm tắt nhà cung cấp');
    }

    const { rows: partyRows } = await sql<{ kept: string }>`
      SELECT COALESCE(a.duplicate_of, a.id)::text AS kept
        FROM ludy_kernel.party a
       WHERE a.org_id = ${ctx.orgId}::uuid
         AND a.id = ${input.partyId}::uuid`.execute(ctx.trx);
    const keptId = partyRows[0]?.kept;
    if (!keptId) {
      return zBriefSupplierSummaryOutput.parse({ supplier: null });
    }

    const { rows: groupRows } = await sql<{ id: string }>`
      SELECT x.id::text AS id
        FROM ludy_kernel.party x
       WHERE x.org_id = ${ctx.orgId}::uuid
         AND (x.id = ${keptId}::uuid OR x.duplicate_of = ${keptId}::uuid)`.execute(ctx.trx);
    const groupPartyIds = groupRows.map((r) => r.id);

    const partyGroup = sql<boolean>`d.party_id = ANY(${sql.val(groupPartyIds)}::uuid[])`;
    const notVoided = sql<boolean>`NOT EXISTS (
      SELECT 1
        FROM ludy_finance.purchase_document_void v
       WHERE v.org_id = d.org_id
         AND v.document_id = d.id
    )`;
    const effectiveCurrency = sql`CASE WHEN pg_catalog.upper(pg_catalog.btrim(d.currency)) <> 'VND' AND d.foreign_total IS NOT NULL AND d.foreign_total > 0 THEN pg_catalog.upper(pg_catalog.btrim(d.currency)) ELSE 'VND' END`;
    const effectiveAmount = sql`CASE WHEN pg_catalog.upper(pg_catalog.btrim(d.currency)) <> 'VND' AND d.foreign_total IS NOT NULL AND d.foreign_total > 0 THEN d.foreign_total ELSE d.total END`;

    const { rows: recentRows } = await sql<RecentBillRow>`
      SELECT d.id::text AS id,
             coalesce(d.invoice_number, '') AS invoice_number,
             d.invoice_date::text AS invoice_date,
             (${effectiveCurrency}) AS currency,
             (${effectiveAmount})::text AS total,
             (d.total <= 0) AS zero
        FROM ludy_finance.purchase_document d
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.direction = 'purchase'
         AND d.total >= 0
         AND ${partyGroup}
         AND ${notVoided}
       ORDER BY d.invoice_date DESC, d.created_at DESC, d.id DESC
       LIMIT ${BRIEF_BILLS_MAX}`.execute(ctx.trx);

    if (recentRows.length === 0) {
      return zBriefSupplierSummaryOutput.parse({ supplier: null });
    }

    const today = await databaseToday(ctx.trx);
    const bookCode = (await bookCurrency(ctx)).trim().toUpperCase();
    const { open, inBooks } = await openBillsOfSupplier(ctx, keptId, groupPartyIds, today);
    const openIds = new Set(open.map((bill) => bill.id));

    // The foreign figures of the open bills (the allocation works in dong), and what foreign settlements already paid on them.
    const { rows: foreignRows } =
      open.length === 0
        ? { rows: [] as ForeignBillRow[] }
        : await sql<ForeignBillRow>`
            SELECT d.id::text AS id, d.currency, d.foreign_total::text AS foreign_total
              FROM ludy_finance.purchase_document d
             WHERE d.org_id = ${ctx.orgId}::uuid
               AND d.id::text = ANY(${sql.val(open.map((bill) => bill.id))}::text[])`.execute(ctx.trx);
    const foreignById = new Map(foreignRows.map((row) => [row.id, row]));
    const settled = await settledFxAmountsByDocument(ctx, open.map((bill) => bill.id), today);

    let payableCount = 0;
    let oldestPayableDate: string | null = null;
    const totals = new Map<string, DecimalValue>();
    for (const bill of open) {
      const owed = openAmountOf(bill, foreignById.get(bill.id), settled.get(bill.id.toLowerCase())?.settledForeign, bookCode);
      if (!owed.amount.greaterThan(0)) continue;
      payableCount += 1;
      totals.set(owed.currency, (totals.get(owed.currency) ?? money(0)).plus(owed.amount));
      if (oldestPayableDate === null || bill.date < oldestPayableDate) oldestPayableDate = bill.date;
    }
    const payableTotals = [...totals.entries()]
      .filter(([, amount]) => amount.greaterThan(0))
      .sort(([a], [b]) => {
        if (a === bookCode && b !== bookCode) return -1;
        if (b === bookCode && a !== bookCode) return 1;
        return a < b ? -1 : a > b ? 1 : 0;
      });
    const omittedCurrencyCount = Math.max(0, payableTotals.length - BRIEF_PAYABLE_CURRENCIES_MAX);

    return zBriefSupplierSummaryOutput.parse({
      supplier: {
        partyId: input.partyId,
        payableCount,
        payableTotals: payableTotals.slice(0, BRIEF_PAYABLE_CURRENCIES_MAX).map(([currency, amount]) => ({ currency, amount: canonical(amount) })),
        omittedCurrencyCount,
        oldestPayableDate,
        // A bill is paid when it is in the books and the allocation left nothing open on it, or when it asks for nothing; one the books do not hold yet (dated ahead, not posted) is not paid.
        recentBills: recentRows.map((row) => ({
          id: row.id,
          number: row.invoice_number.slice(0, 100),
          date: row.invoice_date,
          total: canonical(money(row.total)),
          currency: row.currency,
          paid: row.zero === true || (inBooks.has(row.id) && !openIds.has(row.id)),
        })),
      },
    });
  },
});
