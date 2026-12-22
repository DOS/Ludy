// SPDX-License-Identifier: AGPL-3.0-only
// The invoices entered behind the opening balance of customers (131) or suppliers (331) (#6898), as documents the aging readers lay a party's balance over, like any other open invoice. Read only, in the caller's
// one transaction. Only the rows of the opening entry IN FORCE of the entity count (a reversed opening entry's rows are inert), as of a day when the caller asks (the opening entry and the invoice are dated by then,
// the boundary the balance is read at), with a party and the parties marked as its duplicates read as one (the kept party), as the loaders fold them. They are the OLDEST documents of a party, so the callers add
// them after the invoices of the books and the balance settles them first.
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import type { PayableDocument } from './domain/cash-forecast.ts';
import type { SaleInvoice } from './domain/payment-reminder.ts';

// The documents bound (CASH_FORECAST_DOCUMENTS_MAX for the forecast and the aging) is shared with the invoices of the books: the opening invoices take what room it leaves after them.
export function openingRoom(bound: number, booksShown: number): number {
  return Math.max(0, bound - booksShown);
}

// The opening documents read with ONE ROW MORE than the room, cut to the room; `hit` says the bound was hit (more rows than room), which the callers report as `truncated`.
export function withinRoom<T>(rows: readonly T[], room: number): { kept: T[]; hit: boolean } {
  return { kept: rows.slice(0, room), hit: rows.length > room };
}

export interface OpeningInvoiceDocument {
  // The kept party (a duplicate folds into the party it was marked a duplicate of).
  partyId: string;
  id: string;
  number: string;
  issueDate: string;
  // Null when the person gave none: the reader's terms rule dates it.
  dueDate: string | null;
  // A decimal string in the org's book currency (the opening import takes whole VND only).
  amount: string;
}

// Map an opening invoice into the reader's receivable or payable document shape in the org's book currency (#6918).
export function toOpeningSaleInvoice(row: OpeningInvoiceDocument, currency: string): SaleInvoice {
  return { id: row.id, series: '', number: row.number, date: row.issueDate, total: row.amount, currency, dueDate: row.dueDate, opening: true };
}

export function toOpeningPayableDocument(row: OpeningInvoiceDocument, currency: string): PayableDocument & { partyId: string } {
  return { partyId: row.partyId, id: row.id, series: '', number: row.number, date: row.issueDate, dueDate: row.dueDate, total: row.amount, currency, opening: true };
}

// At most `limit` rows, newest first; the callers ask for one row more than they keep, to tell whether a bound was hit.
export async function openingInvoiceDocuments(
  ctx: QueryContext,
  entity: string,
  side: 'receivable' | 'payable',
  partyIds: readonly string[],
  options: { asOf?: string | undefined; limit: number; accountPrefix?: string | undefined },
): Promise<OpeningInvoiceDocument[]> {
  if (partyIds.length === 0 || options.limit <= 0) return [];
  const accountPrefix = options.accountPrefix ?? (side === 'receivable' ? '131' : '331');
  const kept = sql<string>`coalesce(x.duplicate_of, x.id)`;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.opening_invoice as o')
    .innerJoin('ludy_finance.journal_entry as e', (join) => join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.entry_id'))
    .innerJoin('ludy_finance.journal_line as l', (join) => join.onRef('l.org_id', '=', 'o.org_id').onRef('l.entry_id', '=', 'o.entry_id').onRef('l.line_no', '=', 'o.line_no'))
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'l.org_id').onRef('x.id', '=', 'l.party_id'))
    .select(kept.as('party_id'))
    .select(['o.id', 'o.invoice_number', 'o.issue_date', 'o.due_date', 'o.amount'])
    .where('o.org_id', '=', ctx.orgId)
    .where('o.legal_entity_id', '=', entity)
    .where('e.source_type', '=', 'finance.opening_balance')
    // The opening entry in force: not reversed by another entry (as of the day, when one is asked: a reversal dated later leaves it in force then, as its balance still is).
    .where(
      options.asOf === undefined
        ? sql<boolean>`not exists (select 1 from ludy_finance.journal_entry r where r.org_id = e.org_id and r.reverses_entry_id = e.id)`
        : sql<boolean>`not exists (select 1 from ludy_finance.journal_entry r where r.org_id = e.org_id and r.reverses_entry_id = e.id and r.entry_date <= ${options.asOf}::date)`,
    )
    .where(prefixConditionSql(sql.ref('l.account_code'), accountPrefix))
    .where(sql<boolean>`${kept} = ANY(${sql.val([...partyIds])}::uuid[])`)
    .$if(options.asOf !== undefined, (q) => q.where('e.entry_date', '<=', options.asOf ?? '').where('o.issue_date', '<=', options.asOf ?? ''))
    .orderBy('o.issue_date', 'desc')
    .orderBy('o.id')
    .limit(options.limit)
    .execute();
  return rows.map((r) => ({ partyId: r.party_id, id: r.id, number: r.invoice_number, issueDate: r.issue_date, dueDate: r.due_date, amount: r.amount }));
}
