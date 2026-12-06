// SPDX-License-Identifier: AGPL-3.0-only
// The receipts that name the sales invoice they pay (#6770). A bank line's voucher keeps, in its proposal, the invoice the matcher found in the line's text (`matchedBy.invoice`): the server keeps that invoice
// only when the matcher, run again on the line, finds the same party and the same reason, so a request cannot invent it (cash-voucher.ts, verifiedMatch). A reminder lays the customer's 131 balance over the
// customer's invoices newest first (domain/payment-reminder.ts), which is right when nothing says which invoice a receipt paid; this says it where something does, so the invoice a customer paid with its number
// in the memo is not told to them as unpaid. Only a Vietnamese dong invoice is read here: a foreign-currency invoice is settled through its voucher's own settlement lines (fx-settlement.ts).
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';
import { RECEIVABLE_ACCOUNT, money, type DecimalValue } from '@ludy/l10n-vn';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { voucherActiveAsOfSql } from './fx-settlement.ts';
import { latestRevision } from './source-entry.ts';

// What receipts in force say each of the given sales invoices has been paid, by document id (lower case): the sum, over the bank credits and cash receipts of the invoice's own customer (a party and its duplicates are
// one customer) whose proposal names the invoice and that are not reversed (and, with `beforeEntryDate`, posted and not yet reversed by that day, the boundary the balance uses), of what each credited to 131 (its entry's
// 131 credit lines, never more than the voucher's amount: a person who keeps the suggested match but sends part of the money to another account has not paid that part of the invoice), cut to the invoice's total. A voucher
// that names one invoice but pays several is counted for the one it names, up to that invoice's total; the rest stays in the balance, and the oldest-first rule lays it as before. Invoices with nothing named are absent.
export async function namedReceiptsByDocument(ctx: QueryContext, documentIds: readonly string[], beforeEntryDate?: string): Promise<Map<string, DecimalValue>> {
  const out = new Map<string, DecimalValue>();
  if (documentIds.length === 0) return out;
  const ids = [...new Set(documentIds.map((id) => id.toLowerCase()))];
  const { rows } = await sql<{ document_id: string; named: string }>`
    SELECT d.id::text AS document_id,
           LEAST(pg_catalog.sum(LEAST(cv.amount, x.credited)), d.total)::text AS named
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party pd ON pd.org_id = d.org_id AND pd.id = d.party_id
      JOIN ludy_finance.cash_voucher cv
        ON cv.org_id = d.org_id
       AND cv.legal_entity_id = d.legal_entity_id
       AND cv.voucher_type IN ('cash_receipt', 'bank_credit')
       AND cv.fx_settlements IS NULL
       AND cv.proposal_id IS NOT NULL
       AND cv.party_id IN (
         SELECT pg.id FROM ludy_kernel.party pg
          WHERE pg.org_id = d.org_id AND (pg.id = coalesce(pd.duplicate_of, pd.id) OR pg.duplicate_of = coalesce(pd.duplicate_of, pd.id))
       )
      JOIN ludy_kernel.proposal q
        ON q.org_id = cv.org_id
       AND q.id = cv.proposal_id
       AND q.payload #>> '{matchedBy,invoice,series}' = d.invoice_series
       AND q.payload #>> '{matchedBy,invoice,number}' = d.invoice_number
      CROSS JOIN LATERAL (
        SELECT coalesce(pg_catalog.sum(l.credit - l.debit), 0) AS credited
          FROM ludy_finance.journal_entry e
          JOIN ludy_finance.journal_line l ON l.org_id = e.org_id AND l.entry_id = e.id
         WHERE e.org_id = cv.org_id
           AND e.source_type = ${VOUCHER_SOURCE}
           AND e.source_id = cv.id
           AND e.reverses_entry_id IS NULL
           AND ${latestRevision('e')}
           AND l.account_code LIKE ${`${RECEIVABLE_ACCOUNT}%`}
      ) x
     WHERE d.org_id = ${ctx.orgId}::uuid
       AND d.id = ANY(${sql.val(ids)}::uuid[])
       AND d.direction = 'sale'
       AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'
       AND d.total > 0
       AND ${voucherActiveAsOfSql('cv', beforeEntryDate)}
     GROUP BY d.id, d.total`.execute(ctx.trx);
  for (const r of rows) out.set(r.document_id.toLowerCase(), money(r.named));
  return out;
}
