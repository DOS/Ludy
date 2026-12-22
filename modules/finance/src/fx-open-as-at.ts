// SPDX-License-Identifier: AGPL-3.0-only
// The foreign-currency invoices that were still open on a past date (#6896), for the year-end revaluation worksheet. loadOpenForeignInvoices (fx-settlement.ts) answers "open now": its settlements and the
// party's 131/331 balance are read up to today, and a later void is not seen, so it cannot say what was open on 31 December. This is the same rule read on a date, and a separate function so the settlement flow that
// depends on the other is untouched: an invoice counts when it was posted on or before the date and not reversed (voided) by then, the foreign-currency vouchers that settle it count only when posted on or before the
// date and not reversed by then (settledFxAmountsByDocument's rule), the party's 131 (sales) or 331 (purchases) balance up to the date is still positive, no supplier payment of it was paid by then, and no exactly-matching
// VND voucher posted by then settles it. Whole remaining foreign and VND amounts only, as for a settlement.
import { sql, type RawBuilder, type SqlBool } from 'kysely';
import type { AccountingRegime } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgBookCurrency } from './book-currency.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { canonical } from './domain/money.ts';

// True for the entry `alias` when its source has no LATER revision dated on or before the date: a revision posted after the reporting date does not take the earlier one out of the books as they stood then
// (source-entry.ts latestRevision looks at every revision, so an invoice or voucher revised in January would vanish from the year end).
function latestRevisionAsAt(alias: string, asOf: string): RawBuilder<SqlBool> {
  const column = (name: string) => sql.ref(`${alias}.${name}`);
  return sql<SqlBool>`NOT EXISTS (
    SELECT 1 FROM ludy_finance.journal_entry AS later
     WHERE later.org_id = ${column('org_id')} AND later.source_type = ${column('source_type')}
       AND later.source_id = ${column('source_id')} AND later.source_revision > ${column('source_revision')}
       AND later.entry_date <= ${asOf}::date)`;
}

// True for the voucher `cv` when an entry of it stands on the date: posted on or before it, its latest revision by then, and not reversed on or before it (the rule of voucherActiveAsOfSql, with the revision read as of the date).
const voucherActiveAsAt = (asOf: string): RawBuilder<SqlBool> =>
  sql<SqlBool>`EXISTS (
    SELECT 1 FROM ludy_finance.journal_entry e
     WHERE e.org_id = cv.org_id AND e.source_type = ${VOUCHER_SOURCE} AND e.source_id = cv.id AND e.reverses_entry_id IS NULL
       AND ${latestRevisionAsAt('e', asOf)}
       AND e.entry_date <= ${asOf}::date
       AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id AND r.entry_date <= ${asOf}::date))`;

export interface OpenAsAt {
  documentId: string;
  series: string;
  number: string;
  // The party the invoice is booked on (a merged duplicate resolves to its main party), for the 131/331 line of an entry.
  partyId: string;
  partyName: string;
  currency: string;
  remainingForeign: string;
  remainingBookVnd: string;
}

interface Row {
  id: string;
  invoice_series: string;
  invoice_number: string;
  party_id: string;
  party_name: string;
  currency: string;
  foreign_total: string;
  total: string;
  settled_foreign: string;
  settled_book: string;
}

/** The open foreign-currency invoices of one entity and direction on `asOf` (YYYY-MM-DD), oldest first, at most `limit`; `more` says there are others past it. */
export async function loadOpenForeignInvoicesAsAt(
  ctx: QueryContext,
  options: {
    legalEntityId: string;
    direction: 'purchase' | 'sale';
    asOf: string;
    limit: number;
    bookCurrency?: string | undefined;
    regime?: AccountingRegime | undefined;
  },
): Promise<{ invoices: OpenAsAt[]; more: boolean }> {
  const { legalEntityId, direction, asOf, limit } = options;
  const bookCurrency = (options.bookCurrency ?? (await orgBookCurrency(ctx))).trim().toUpperCase();
  const regime = options.regime ?? regimeOf(await booksOn(ctx, legalEntityId, asOf));
  const expectedVoucherTypes = direction === 'sale' ? ['cash_receipt', 'bank_credit'] : ['cash_payment', 'bank_debit'];
  const accountPrefix = isInternationalRegime(regime)
    ? accountFor(regime, direction === 'sale' ? 'accounts_receivable' : 'accounts_payable')
    : direction === 'sale'
      ? '131'
      : '331';
  const sideBalance = direction === 'sale' ? sql`coalesce(pg_catalog.sum(l.debit - l.credit), 0)` : sql`coalesce(pg_catalog.sum(l.credit - l.debit), 0)`;
  const { rows } = await sql<Row>`
    WITH fx_settled AS (
      SELECT pg_catalog.lower(elem ->> 'documentId')::uuid AS document_id,
             pg_catalog.sum((elem ->> 'foreignAmount')::numeric(20, 4)) AS settled_foreign,
             pg_catalog.sum((elem ->> 'bookVnd')::numeric(20, 4)) AS settled_book
        FROM ludy_finance.cash_voucher cv
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(cv.fx_settlements) AS elem
       WHERE cv.org_id = ${ctx.orgId}::uuid
         AND cv.legal_entity_id = ${legalEntityId}::uuid
         AND cv.fx_settlements IS NOT NULL
         AND ${voucherActiveAsAt(asOf)}
       GROUP BY pg_catalog.lower(elem ->> 'documentId')::uuid
    ),
    party_balance AS (
      SELECT coalesce(px.duplicate_of, px.id) AS party_group_id,
             ${sideBalance} AS open_balance
        FROM ludy_finance.journal_line l
        JOIN ludy_finance.journal_entry le ON le.org_id = l.org_id AND le.id = l.entry_id AND le.entry_date <= ${asOf}::date
        JOIN ludy_kernel.party px ON px.org_id = l.org_id AND px.id = l.party_id
       WHERE l.org_id = ${ctx.orgId}::uuid
         AND l.legal_entity_id = ${legalEntityId}::uuid
         AND l.party_id IS NOT NULL
         AND ${prefixConditionSql(sql.ref('l.account_code'), accountPrefix)}
       GROUP BY coalesce(px.duplicate_of, px.id)
    )
    SELECT d.id,
           d.invoice_series,
           d.invoice_number,
           kp.id AS party_id,
           kp.name AS party_name,
           d.currency,
           d.foreign_total::text AS foreign_total,
           d.total::text AS total,
           coalesce(fx.settled_foreign, 0)::text AS settled_foreign,
           coalesce(fx.settled_book, 0)::text AS settled_book
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
      JOIN ludy_kernel.party kp ON kp.org_id = d.org_id AND kp.id = coalesce(p.duplicate_of, p.id)
      LEFT JOIN fx_settled fx ON fx.document_id = d.id
      LEFT JOIN party_balance pb ON pb.party_group_id = coalesce(p.duplicate_of, p.id)
     WHERE d.org_id = ${ctx.orgId}::uuid
       AND d.legal_entity_id = ${legalEntityId}::uuid
       AND d.direction = ${direction}
       AND d.invoice_date <= ${asOf}::date
       AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> ${bookCurrency}
       AND d.exchange_rate IS NOT NULL
       AND d.foreign_total IS NOT NULL
       AND d.foreign_total > 0
       AND d.total > 0
       AND d.foreign_total - coalesce(fx.settled_foreign, 0) > 0
       AND d.total - coalesce(fx.settled_book, 0) > 0
       AND coalesce(pb.open_balance, 0) > 0
       AND EXISTS (
         SELECT 1
           FROM ludy_finance.journal_entry je
          WHERE je.org_id = d.org_id
            AND je.source_type = 'finance.purchase_document'
            AND je.source_id = d.id
            AND je.reverses_entry_id IS NULL
            AND ${latestRevisionAsAt('je', asOf)}
            AND je.entry_date <= ${asOf}::date
            AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id AND r.entry_date <= ${asOf}::date)
       )
       AND NOT EXISTS (
         SELECT 1 FROM ludy_finance.supplier_payment sp
          WHERE sp.org_id = d.org_id AND sp.purchase_document_id = d.id AND sp.status = 'paid'
            AND sp.paid_at IS NOT NULL AND (sp.paid_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= ${asOf}::date
       )
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_finance.cash_voucher cv
           JOIN ludy_kernel.party cvp ON cvp.org_id = cv.org_id AND cvp.id = cv.party_id
           JOIN ludy_finance.journal_entry e
             ON e.org_id = cv.org_id AND e.source_type = ${VOUCHER_SOURCE} AND e.source_id = cv.id AND e.reverses_entry_id IS NULL AND ${latestRevisionAsAt('e', asOf)} AND e.entry_date <= ${asOf}::date
          WHERE cv.org_id = d.org_id
            AND cv.legal_entity_id = d.legal_entity_id
            AND cv.voucher_type = ANY(${sql.val(expectedVoucherTypes)}::text[])
            AND cv.fx_settlements IS NULL
            AND coalesce(cvp.duplicate_of, cvp.id) = coalesce(p.duplicate_of, p.id)
            AND cv.amount = d.total
            AND EXISTS (
              SELECT 1 FROM ludy_kernel.proposal q
               WHERE q.org_id = cv.org_id AND q.id = cv.proposal_id
                 AND q.payload #>> '{matchedBy,invoice,number}' = d.invoice_number
                 AND q.payload #>> '{matchedBy,invoice,series}' = d.invoice_series
            )
            AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id AND r.entry_date <= ${asOf}::date)
       )
     ORDER BY d.invoice_date, d.id
     LIMIT ${limit + 1}`.execute(ctx.trx);
  const invoices = rows.slice(0, limit).map((r) => ({
    documentId: r.id,
    series: r.invoice_series,
    number: r.invoice_number,
    partyId: r.party_id,
    partyName: r.party_name,
    currency: r.currency.trim().toUpperCase(),
    remainingForeign: canonical(money(r.foreign_total).minus(money(r.settled_foreign))),
    remainingBookVnd: canonical(money(r.total).minus(money(r.settled_book))),
  }));
  return { invoices, more: rows.length > limit };
}
