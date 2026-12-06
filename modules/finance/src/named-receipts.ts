// SPDX-License-Identifier: AGPL-3.0-only
// The receipts that name the sales invoice they pay (#6770). A bank line's voucher keeps, in its proposal, the invoice the matcher found in the line's text (`matchedBy.invoice`): the server keeps that invoice
// only when the matcher, run again on the line, finds the same party and the same reason, so a request cannot invent it (cash-voucher.ts, verifiedMatch). A reminder lays the customer's 131 balance over the
// customer's invoices newest first (domain/payment-reminder.ts), which is right when nothing says which invoice a receipt paid; this says it where something does, so the invoice a customer paid with its number
// in the memo is not told to them as unpaid. Only a Vietnamese dong invoice is read here: a foreign-currency invoice is settled through its voucher's own settlement lines (fx-settlement.ts).
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { voucherActiveAsOfSql } from './fx-settlement.ts';

// What receipts in force say each of the given sales invoices has been paid, by document id (lower case): the sum of the amounts of the bank credits and cash receipts of the invoice's own customer (a party and its
// duplicates are one customer) whose proposal names the invoice, not reversed (and, with `beforeEntryDate`, posted and not yet reversed by that day, the boundary the balance uses), cut to the invoice's total. A voucher
// that names one invoice but pays several is counted for the one it names, up to that invoice's total; the rest stays in the balance, and the oldest-first rule lays it as before. Invoices with nothing named are absent.
export async function namedReceiptsByDocument(ctx: QueryContext, documentIds: readonly string[], beforeEntryDate?: string): Promise<Map<string, DecimalValue>> {
  const out = new Map<string, DecimalValue>();
  if (documentIds.length === 0) return out;
  const ids = [...new Set(documentIds.map((id) => id.toLowerCase()))];
  const { rows } = await sql<{ document_id: string; named: string }>`
    SELECT d.id::text AS document_id,
           LEAST(pg_catalog.sum(cv.amount), d.total)::text AS named
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party pd ON pd.org_id = d.org_id AND pd.id = d.party_id
      JOIN ludy_finance.cash_voucher cv
        ON cv.org_id = d.org_id
       AND cv.legal_entity_id = d.legal_entity_id
       AND cv.voucher_type IN ('cash_receipt', 'bank_credit')
       AND cv.fx_settlements IS NULL
       AND cv.proposal_id IS NOT NULL
      JOIN ludy_kernel.party pv ON pv.org_id = cv.org_id AND pv.id = cv.party_id
       AND coalesce(pv.duplicate_of, pv.id) = coalesce(pd.duplicate_of, pd.id)
      JOIN ludy_kernel.proposal q
        ON q.org_id = cv.org_id
       AND q.id = cv.proposal_id
       AND q.payload #>> '{matchedBy,invoice,series}' = d.invoice_series
       AND q.payload #>> '{matchedBy,invoice,number}' = d.invoice_number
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
