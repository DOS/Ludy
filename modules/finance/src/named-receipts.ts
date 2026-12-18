// SPDX-License-Identifier: AGPL-3.0-only
// The receipts that name the sales invoice they pay (#6770). A bank line's voucher keeps, in its proposal, the invoice the matcher found in the line's text (`matchedBy.invoice`): the server keeps that invoice
// only when the matcher, run again on the line, finds the same party and the same reason, so a request cannot invent it (cash-voucher.ts, verifiedMatch). A reminder lays the customer's 131 balance over the
// customer's invoices newest first (domain/payment-reminder.ts), which is right when nothing says which invoice a receipt paid; this says it where something does, so the invoice a customer paid with its number
// in the memo is not told to them as unpaid. Only a Vietnamese dong invoice is read here: a foreign-currency invoice is settled through its voucher's own settlement lines (fx-settlement.ts).
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';
import { Decimal, PAYABLE_ACCOUNT, RECEIVABLE_ACCOUNT, money, type DecimalValue } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { extractLdyInvoiceTags, matchesInvoiceTransferTag } from './domain/vietqr-collection.ts';
import { voucherActiveAsOfSql } from './fx-settlement.ts';
import { reminderMemosIn } from './reminder-memo.ts';
import { latestRevision } from './source-entry.ts';

export interface ReceiptTransferTags {
  /** Normalized `LDY...` invoice transfer wire tags found in the bank statement description (#7910). */
  ldyTags: string[];
  /** Legacy `LN...` payment reminder memos found in the bank statement description (#6709). */
  reminderMemos: string[];
}

/**
 * Extracts both deterministic `LDY` invoice transfer tags (#7910) and legacy `LN...` reminder memos (#6709)
 * from a bank statement description so callers can inspect or reconcile either format.
 */
export function extractReceiptTransferTags(description: string): ReceiptTransferTags {
  return {
    ldyTags: extractLdyInvoiceTags(description),
    reminderMemos: reminderMemosIn(description),
  };
}

/**
 * Deterministically matches a bank statement description carrying an `LDY <series>-<number>` (or 25-char
 * normalized wire tag) to a single open sales invoice. Returns null when zero or multiple invoices match.
 */
export function matchDescriptionToOpenInvoice<T extends { series: string; number: string }>(
  description: string,
  invoices: readonly T[],
): T | null {
  const matched = invoices.filter((invoice) => matchesInvoiceTransferTag(description, invoice));
  return matched.length === 1 ? (matched[0] as T) : null;
}

// Explicit per-invoice VND allocations stored on voucher proposals (`payload.invoiceAllocations`, #9193).
// Reversals are excluded by `voucherActiveAsOfSql`, matching the rest of named-receipts.
async function allocatedVoucherRows(
  ctx: QueryContext,
  ids: readonly string[],
  direction: 'sale' | 'purchase',
  beforeEntryDate?: string,
): Promise<Array<{ document_id: string; voucher_id: string; applied: string; doc_total: string }>> {
  const isSale = direction === 'sale';
  const accountPrefix = isSale ? RECEIVABLE_ACCOUNT : PAYABLE_ACCOUNT;
  const voucherTypes = isSale ? sql`('cash_receipt', 'bank_credit')` : sql`('cash_payment', 'bank_debit')`;
  const netControl = isSale ? sql`coalesce(pg_catalog.sum(l.credit - l.debit), 0)` : sql`coalesce(pg_catalog.sum(l.debit - l.credit), 0)`;
  const { rows } = await sql<{ document_id: string; voucher_id: string; applied: string; doc_total: string }>`
    SELECT d.id::text AS document_id,
           cv.id::text AS voucher_id,
           pg_catalog.greatest(0, pg_catalog.least((elem ->> 'amount')::numeric, x.settled))::text AS applied,
           d.total::text AS doc_total
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party pd ON pd.org_id = d.org_id AND pd.id = d.party_id
      JOIN ludy_finance.cash_voucher cv
        ON cv.org_id = d.org_id
       AND cv.legal_entity_id = d.legal_entity_id
       AND cv.voucher_type IN ${voucherTypes}
       AND cv.proposal_id IS NOT NULL
       AND cv.party_id IN (
         SELECT pg.id FROM ludy_kernel.party pg
          WHERE pg.org_id = d.org_id AND (pg.id = coalesce(pd.duplicate_of, pd.id) OR pg.duplicate_of = coalesce(pd.duplicate_of, pd.id))
       )
      JOIN ludy_kernel.proposal q
        ON q.org_id = cv.org_id
       AND q.id = cv.proposal_id
       AND pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') = 'array'
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(q.payload -> 'invoiceAllocations') AS elem
      CROSS JOIN LATERAL (
        SELECT ${netControl} AS settled
          FROM ludy_finance.journal_entry e
          JOIN ludy_finance.journal_line l ON l.org_id = e.org_id AND l.entry_id = e.id
         WHERE e.org_id = cv.org_id
           AND e.source_type = ${VOUCHER_SOURCE}
           AND e.source_id = cv.id
           AND e.reverses_entry_id IS NULL
           AND ${latestRevision('e')}
           AND ${prefixConditionSql(sql.ref('l.account_code'), accountPrefix)}
      ) x
     WHERE d.org_id = ${ctx.orgId}::uuid
       AND d.id = ANY(${sql.val(ids)}::uuid[])
       AND d.direction = ${direction}
       AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'
       AND d.total > 0
       AND pg_catalog.lower(elem ->> 'documentId') = d.id::text
       AND (elem ->> 'amount') ~ '^[0-9]{1,15}$'
       AND ${voucherActiveAsOfSql('cv', beforeEntryDate)}`.execute(ctx.trx);
  return rows;
}

// Explicit per-invoice VND payments on purchase documents (#9193), by document id (lower case), capped at each invoice's total.
export async function namedPaymentsByDocument(ctx: QueryContext, documentIds: readonly string[], beforeEntryDate?: string): Promise<Map<string, DecimalValue>> {
  const out = new Map<string, DecimalValue>();
  if (documentIds.length === 0) return out;
  const ids = [...new Set(documentIds.map((id) => id.toLowerCase()))];
  const rows = await allocatedVoucherRows(ctx, ids, 'purchase', beforeEntryDate);
  const sums = new Map<string, DecimalValue>();
  const totals = new Map<string, DecimalValue>();
  for (const r of rows) {
    const docId = r.document_id.toLowerCase();
    totals.set(docId, money(r.doc_total));
    sums.set(docId, (sums.get(docId) ?? money(0)).plus(money(r.applied)));
  }
  for (const [docId, sum] of sums) {
    const cap = totals.get(docId);
    out.set(docId, cap ? Decimal.min(sum, cap) : sum);
  }
  return out;
}

// What receipts in force say each of the given sales invoices has been paid, by document id (lower case): the sum, over the bank credits and cash receipts of the invoice's own customer (a party and its duplicates are
// one customer) whose proposal names the invoice (via explicit `invoiceAllocations` #9193, `matchedBy.invoice` #6770, or an unambiguous `LDY` bank tag #7910) and that are not reversed (and, with `beforeEntryDate`, posted and not yet reversed by that day, the boundary the balance uses), of what each credited to 131 (its entry's
// 131 credit lines, never more than the voucher's amount: a person who keeps the suggested match but sends part of the money to another account has not paid that part of the invoice), cut to the invoice's total. A voucher
// that names one invoice but pays several is counted for the one it names, up to that invoice's total; the rest stays in the balance, and the oldest-first rule lays it as before. Invoices with nothing named are absent.
export async function namedReceiptsByDocument(ctx: QueryContext, documentIds: readonly string[], beforeEntryDate?: string): Promise<Map<string, DecimalValue>> {
  const out = new Map<string, DecimalValue>();
  if (documentIds.length === 0) return out;
  const ids = [...new Set(documentIds.map((id) => id.toLowerCase()))];
  const allocationRows = await allocatedVoucherRows(ctx, ids, 'sale', beforeEntryDate);
  const { rows: proposalRows } = await sql<{ document_id: string; voucher_id: string; applied: string; doc_total: string }>`
    SELECT d.id::text AS document_id,
           cv.id::text AS voucher_id,
           LEAST(cv.amount, x.credited)::text AS applied,
           d.total::text AS doc_total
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
       AND pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') IS DISTINCT FROM 'array'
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
           AND ${prefixConditionSql(sql.ref('l.account_code'), RECEIVABLE_ACCOUNT)}
      ) x
     WHERE d.org_id = ${ctx.orgId}::uuid
       AND d.id = ANY(${sql.val(ids)}::uuid[])
       AND d.direction = 'sale'
       AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'
       AND d.total > 0
       AND ${voucherActiveAsOfSql('cv', beforeEntryDate)}`.execute(ctx.trx);

  // Bank-line-backed receipts whose statement description explicitly carries the deterministic `LDY` tag (#7910),
  // even when the proposal's matchedBy recorded `reminder` (legacy `LN...` tag) or `manual` instead of `invoice`.
  const { rows: bankTagRows } = await sql<{
    document_id: string;
    voucher_id: string;
    invoice_series: string;
    invoice_number: string;
    bank_description: string;
    applied: string;
    doc_total: string;
  }>`
    SELECT d.id::text AS document_id,
           cv.id::text AS voucher_id,
           d.invoice_series,
           d.invoice_number,
           bl.description AS bank_description,
           LEAST(cv.amount, x.credited)::text AS applied,
           d.total::text AS doc_total
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party pd ON pd.org_id = d.org_id AND pd.id = d.party_id
      JOIN ludy_finance.cash_voucher cv
        ON cv.org_id = d.org_id
       AND cv.legal_entity_id = d.legal_entity_id
       AND cv.voucher_type = 'bank_credit'
       AND cv.fx_settlements IS NULL
       AND cv.bank_line_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM ludy_kernel.proposal q
          WHERE q.org_id = cv.org_id
            AND q.id = cv.proposal_id
            AND (
              q.payload #>> '{matchedBy,invoice,number}' IS NOT NULL
              OR pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') = 'array'
            )
       )
       AND cv.party_id IN (
         SELECT pg.id FROM ludy_kernel.party pg
          WHERE pg.org_id = d.org_id AND (pg.id = coalesce(pd.duplicate_of, pd.id) OR pg.duplicate_of = coalesce(pd.duplicate_of, pd.id))
       )
      JOIN ludy_finance.bank_line bl
        ON bl.org_id = cv.org_id
       AND bl.id = cv.bank_line_id
       AND bl.description ~* 'LDY'
      CROSS JOIN LATERAL (
        SELECT coalesce(pg_catalog.sum(l.credit - l.debit), 0) AS credited
          FROM ludy_finance.journal_entry e
          JOIN ludy_finance.journal_line l ON l.org_id = e.org_id AND l.entry_id = e.id
         WHERE e.org_id = cv.org_id
           AND e.source_type = ${VOUCHER_SOURCE}
           AND e.source_id = cv.id
           AND e.reverses_entry_id IS NULL
           AND ${latestRevision('e')}
           AND ${prefixConditionSql(sql.ref('l.account_code'), RECEIVABLE_ACCOUNT)}
      ) x
     WHERE d.org_id = ${ctx.orgId}::uuid
       AND d.id = ANY(${sql.val(ids)}::uuid[])
       AND d.direction = 'sale'
       AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'
       AND d.total > 0
       AND ${voucherActiveAsOfSql('cv', beforeEntryDate)}`.execute(ctx.trx);

  const sums = new Map<string, DecimalValue>();
  const totals = new Map<string, DecimalValue>();
  const countedVouchers = new Set<string>();

  for (const r of allocationRows) {
    const docId = r.document_id.toLowerCase();
    const voucherId = r.voucher_id.toLowerCase();
    countedVouchers.add(voucherId);
    totals.set(docId, money(r.doc_total));
    sums.set(docId, (sums.get(docId) ?? money(0)).plus(money(r.applied)));
  }

  for (const r of proposalRows) {
    const voucherId = r.voucher_id.toLowerCase();
    if (countedVouchers.has(voucherId)) continue;
    const docId = r.document_id.toLowerCase();
    countedVouchers.add(voucherId);
    totals.set(docId, money(r.doc_total));
    sums.set(docId, (sums.get(docId) ?? money(0)).plus(money(r.applied)));
  }

  // Group bank-line candidates by voucher so a single bank transfer is only attributed when its LDY tag
  // unambiguously matches exactly one invoice among the candidates and was not already counted by proposal matchedBy.
  const bankMatchesByVoucher = new Map<string, Array<{ docId: string; applied: string; docTotal: string }>>();
  for (const r of bankTagRows) {
    const voucherId = r.voucher_id.toLowerCase();
    if (countedVouchers.has(voucherId)) continue;
    if (!matchesInvoiceTransferTag(r.bank_description, { series: r.invoice_series, number: r.invoice_number })) continue;
    const list = bankMatchesByVoucher.get(voucherId) ?? [];
    list.push({ docId: r.document_id.toLowerCase(), applied: r.applied, docTotal: r.doc_total });
    bankMatchesByVoucher.set(voucherId, list);
  }
  for (const matches of bankMatchesByVoucher.values()) {
    if (matches.length !== 1) continue;
    const only = matches[0];
    if (!only) continue;
    totals.set(only.docId, money(only.docTotal));
    sums.set(only.docId, (sums.get(only.docId) ?? money(0)).plus(money(only.applied)));
  }

  for (const [docId, sum] of sums) {
    const cap = totals.get(docId);
    out.set(docId, cap ? Decimal.min(sum, cap) : sum);
  }
  return out;
}
