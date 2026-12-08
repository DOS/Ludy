// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic read-only supplier summary for pre-meeting briefs (#6298):
// returns unpaid payable count, decimal-string totals grouped by currency, oldest unpaid bill date,
// and up to 3 most recent non-voided purchase bills under the caller's own RLS and whole-org legal-entity scope.
// What is unpaid comes from the books, as the aging of payables and the cash forecast read it (#7558, #7559): the supplier's 331 balance (a party and the parties marked as its duplicates are one), after the 331 lines that name no
// party are netted as they net them (a payment that names no supplier lowers the largest suppliers first, so a supplier's figure is the aging's own), is laid over its purchase invoices by the same rule (`allocatePayable`: the
// balance covers the newest invoices, so the oldest are the ones taken as paid), whatever paid them: a payment through Ludy, a cash or bank voucher, a bank line matched by hand, or a foreign-currency settlement.
// Both the recent-bill list and the payable summary follow the same `asOf = today` posted-in-books boundary (zero-total bills need no journal entry) and use the tenant's book currency (`bookCurrency`). No bank account numbers, no model call, and no writes.
import { sql } from 'kysely';
import {
  BRIEF_BILLS_MAX,
  BRIEF_PAYABLE_CURRENCIES_MAX,
  CASH_FORECAST_DOCUMENTS_MAX,
  CASH_FORECAST_PARTIES_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  zBriefSupplierSummaryInput,
  zBriefSupplierSummaryOutput,
  type BriefSupplierSummaryOutput,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, PAYABLE_ACCOUNT, money, type DecimalValue } from '@ludy/l10n-vn';
import { allocatePayable, type OpenPayable } from './domain/cash-forecast.ts';
import { canonical } from './domain/money.ts';
import { settledFxAmountsByDocument } from './fx-settlement.ts';
import { partylessPayables, payableParties, purchaseDocuments } from './open-payables.ts';
import { bookCurrency } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface RecentBillRow {
  id: string;
  invoice_number: string;
  invoice_date: string;
  currency: string;
  total: string;
  foreign_total: string | null;
  zero: boolean;
}

interface ForeignDocumentRow {
  id: string;
  foreign_total: string | null;
}

// What the supplier's open bills are as the books hold them, entity by entity, by the rule of the aging: the supplier's balance after the unnamed payments are netted (largest suppliers first, as `financeAging` does),
// laid over its purchase invoices (and the invoices entered behind an opening balance). A foreign bill carries its foreign total and what foreign settlements paid on it, so the allocation can say its foreign remainder.
// `inBooks` holds the documents the allocation looked at, so a bill that is in the books and is not open is paid.
async function openBillsOfSupplier(ctx: QueryContext, keptId: string, today: string, bookCode: string): Promise<{ open: OpenPayable[]; inBooks: Set<string> }> {
  const entities = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).orderBy('id').execute();
  const open: OpenPayable[] = [];
  const inBooks = new Set<string>();
  for (const entity of entities) {
    const found = await payableParties(ctx, entity.id, today, CASH_FORECAST_PARTIES_MAX + 1);
    const partyless = new Decimal(await partylessPayables(ctx, entity.id, today));
    let unnamedPaid = partyless.isNegative() ? partyless.negated() : new Decimal(0);
    let balance = new Decimal(0);
    let listed = false;
    for (const supplier of found.slice(0, CASH_FORECAST_PARTIES_MAX)) {
      const take = Decimal.min(unnamedPaid, supplier.balance);
      unnamedPaid = unnamedPaid.minus(take);
      if (supplier.partyId === keptId) {
        balance = new Decimal(supplier.balance).minus(take);
        listed = true;
      }
    }
    // An entity with more suppliers owed than the aging reads (its page is the CASH_FORECAST_PARTIES_MAX largest balances): a supplier beyond the page is not in the aging at all, so the unnamed payments reached none of
    // it, and its own 331 balance is what the books say is owed. Reading it here keeps a smaller supplier from showing as paid (#7559).
    if (!listed && found.length > CASH_FORECAST_PARTIES_MAX) balance = await ownBalance(ctx, entity.id, keptId, today);
    const documents = await purchaseDocuments(ctx, entity.id, today, [keptId], CASH_FORECAST_DOCUMENTS_MAX);
    for (const document of documents) inBooks.add(document.id);
    const bookIds = documents.filter((d) => d.opening !== true).map((d) => d.id);
    const { rows: foreignRows } =
      bookIds.length === 0
        ? { rows: [] as ForeignDocumentRow[] }
        : await sql<ForeignDocumentRow>`
            SELECT d.id::text AS id, d.foreign_total::text AS foreign_total
              FROM ludy_finance.purchase_document d
             WHERE d.org_id = ${ctx.orgId}::uuid
               AND d.id = ANY(${sql.val(bookIds)}::uuid[])`.execute(ctx.trx);
    const foreignById = new Map(foreignRows.map((row) => [row.id, row.foreign_total]));
    const settled = await settledFxAmountsByDocument(ctx, bookIds, today);
    const enriched = documents.map((document) => {
      const foreignTotal = foreignById.get(document.id) ?? null;
      if (foreignTotal === null || document.currency.trim().toUpperCase() === bookCode || !money(foreignTotal).greaterThan(0)) return document;
      const fx = settled.get(document.id.toLowerCase());
      return { ...document, foreignTotal: canonical(money(foreignTotal)), ...(fx ? { settledForeign: canonical(fx.settledForeign) } : {}) };
    });
    open.push(...allocatePayable(enriched, balance.toFixed(), [], today).open);
  }
  return { open, inBooks };
}

// The 331 balance of one supplier (a party and the parties marked as its duplicates are one) in one legal entity as of `today`, never below zero: the credit minus the debit of its lines.
async function ownBalance(ctx: QueryContext, entity: string, keptId: string, today: string): Promise<InstanceType<typeof Decimal>> {
  const { rows } = await sql<{ balance: string }>`
    SELECT coalesce(pg_catalog.sum(l.credit - l.debit), 0)::text AS balance
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
      JOIN ludy_kernel.party x ON x.org_id = l.org_id AND x.id = l.party_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${entity}::uuid
       AND l.account_code LIKE ${`${PAYABLE_ACCOUNT}%`}
       AND coalesce(x.duplicate_of, x.id) = ${keptId}::uuid
       AND j.entry_date <= ${today}::date`.execute(ctx.trx);
  return Decimal.max(new Decimal(rows[0]?.balance ?? '0'), 0);
}

// The amount one open bill still owes: a foreign bill whose whole remaining dong is still unpaid owes its foreign remainder in its own currency; a partly paid one, and every other bill, owes the dong the allocation left on
// it (the allocation's own rule, as the customer brief reads it: a part-paid foreign bill is not cut in proportion).
function openAmountOf(bill: OpenPayable, bookCode: string): { currency: string; amount: DecimalValue } {
  const currency = bill.currency.trim().toUpperCase();
  if (currency !== bookCode && bill.foreignAmountDue !== null && bill.foreignAmountDue !== undefined) return { currency, amount: money(bill.foreignAmountDue) };
  return { currency: bookCode, amount: money(bill.amountDue) };
}

// Display currency and amount of one recent purchase bill using the tenant's book currency (#7664):
// a foreign-currency bill with a positive foreign total shows its foreign amount; all others show the book amount in `bookCode`.
export function recentBillAmountOf(
  row: Pick<RecentBillRow, 'currency' | 'total' | 'foreign_total'>,
  bookCode: string,
): { currency: string; total: string } {
  const normalizedBook = bookCode.trim().toUpperCase();
  const currency = row.currency.trim().toUpperCase();
  if (currency !== normalizedBook && row.foreign_total !== null && money(row.foreign_total).greaterThan(0)) {
    return { currency, total: canonical(money(row.foreign_total)) };
  }
  return { currency: normalizedBook, total: canonical(money(row.total)) };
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

    const today = await databaseToday(ctx.trx);
    const partyGroup = sql<boolean>`d.party_id = ANY(${sql.val(groupPartyIds)}::uuid[])`;
    const notVoided = sql<boolean>`NOT EXISTS (
      SELECT 1
        FROM ludy_finance.purchase_document_void v
       WHERE v.org_id = d.org_id
         AND v.document_id = d.id
    )`;
    const postedByToday = sql<boolean>`(
      d.total = 0
      OR EXISTS (
        SELECT 1
          FROM ludy_finance.journal_entry e
         WHERE e.org_id = d.org_id
           AND e.legal_entity_id = d.legal_entity_id
           AND e.source_type = 'finance.purchase_document'
           AND e.source_id = d.id
           AND e.entry_date <= ${today}::date
      )
    )`;

    const { rows: recentRows } = await sql<RecentBillRow>`
      SELECT d.id::text AS id,
             coalesce(d.invoice_number, '') AS invoice_number,
             d.invoice_date::text AS invoice_date,
             d.currency,
             d.total::text AS total,
             d.foreign_total::text AS foreign_total,
             (d.total <= 0) AS zero
        FROM ludy_finance.purchase_document d
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.direction = 'purchase'
         AND d.total >= 0
         AND d.invoice_date <= ${today}::date
         AND ${partyGroup}
         AND ${notVoided}
         AND ${postedByToday}
       ORDER BY d.invoice_date DESC, d.created_at DESC, d.id DESC
       LIMIT ${BRIEF_BILLS_MAX}`.execute(ctx.trx);

    if (recentRows.length === 0) {
      return zBriefSupplierSummaryOutput.parse({ supplier: null });
    }

    const bookCode = (await bookCurrency(ctx)).trim().toUpperCase();
    const { open, inBooks } = await openBillsOfSupplier(ctx, keptId, today, bookCode);
    const openIds = new Set(open.map((bill) => bill.id));

    let payableCount = 0;
    let oldestPayableDate: string | null = null;
    const totals = new Map<string, DecimalValue>();
    for (const bill of open) {
      const owed = openAmountOf(bill, bookCode);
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
        // Every non-zero bill in recentRows is posted in the books as of `today`; it is paid when the allocation left nothing open on it, or when it asks for nothing.
        recentBills: recentRows.map((row) => {
          const shown = recentBillAmountOf(row, bookCode);
          return {
            id: row.id,
            number: row.invoice_number.slice(0, 100),
            date: row.invoice_date,
            total: shown.total,
            currency: shown.currency,
            paid: row.zero === true || (inBooks.has(row.id) && !openIds.has(row.id)),
          };
        }),
      },
    });
  },
});
