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
    WITH target_docs AS MATERIALIZED (
      SELECT d.id,
             d.legal_entity_id,
             coalesce(pd.duplicate_of, pd.id) AS party_group_id,
             d.total
        FROM ludy_finance.purchase_document d
        JOIN ludy_kernel.party pd ON pd.org_id = d.org_id AND pd.id = d.party_id
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.id = ANY(${sql.val(ids)}::uuid[])
         AND d.direction = ${direction}
         AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'
         AND d.total > 0
    ),
    party_groups AS MATERIALIZED (
      SELECT DISTINCT legal_entity_id, party_group_id
        FROM target_docs
    ),
    group_parties AS MATERIALIZED (
      SELECT DISTINCT pg.legal_entity_id, pg.party_group_id, p.id AS party_id
        FROM party_groups pg
        JOIN ludy_kernel.party p
          ON p.org_id = ${ctx.orgId}::uuid
         AND (p.id = pg.party_group_id OR p.duplicate_of = pg.party_group_id)
    ),
    active_vouchers AS MATERIALIZED (
      SELECT cv.id AS voucher_id,
             gp.legal_entity_id,
             gp.party_group_id,
             q.payload -> 'invoiceAllocations' AS allocations,
             x.settled
        FROM group_parties gp
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = ${ctx.orgId}::uuid
         AND cv.legal_entity_id = gp.legal_entity_id
         AND cv.party_id = gp.party_id
         AND cv.voucher_type IN ${voucherTypes}
         AND cv.proposal_id IS NOT NULL
        JOIN ludy_kernel.proposal q
          ON q.org_id = cv.org_id
         AND q.id = cv.proposal_id
         AND pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') = 'array'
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
       WHERE ${voucherActiveAsOfSql('cv', beforeEntryDate)}
    )
    SELECT td.id::text AS document_id,
           av.voucher_id::text AS voucher_id,
           GREATEST(0, LEAST((elem ->> 'amount')::numeric, av.settled))::text AS applied,
           td.total::text AS doc_total
      FROM active_vouchers av
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(av.allocations) AS elem
      JOIN target_docs td
        ON td.legal_entity_id = av.legal_entity_id
       AND td.party_group_id = av.party_group_id
       AND td.id::text = pg_catalog.lower(elem ->> 'documentId')
     WHERE (elem ->> 'amount') ~ '^[0-9]{1,15}$'
    UNION ALL
    -- Proposal-backed net-of-fee bank settlements (#10432): q.payload.feeSettlement names the settled invoice.
    SELECT td.id::text AS document_id,
           cv.id::text AS voucher_id,
           GREATEST(0, LEAST((q.payload #>> '{feeSettlement,invoiceOpenAmount}')::numeric, x.settled))::text AS applied,
           td.total::text AS doc_total
      FROM group_parties gp
      JOIN ludy_finance.cash_voucher cv
        ON cv.org_id = ${ctx.orgId}::uuid
       AND cv.legal_entity_id = gp.legal_entity_id
       AND cv.party_id = gp.party_id
       AND cv.voucher_type IN ${voucherTypes}
       AND cv.fx_settlements IS NULL
       AND cv.proposal_id IS NOT NULL
      JOIN ludy_kernel.proposal q
        ON q.org_id = cv.org_id
       AND q.id = cv.proposal_id
       AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') = 'object'
       AND (q.payload #>> '{feeSettlement,invoiceOpenAmount}') ~ '^[0-9]{1,15}$'
      JOIN target_docs td
        ON td.legal_entity_id = gp.legal_entity_id
       AND td.party_group_id = gp.party_group_id
       AND td.id::text = pg_catalog.lower(q.payload #>> '{feeSettlement,documentId}')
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
     WHERE ${voucherActiveAsOfSql('cv', beforeEntryDate)}
    UNION ALL
    -- Direct R3 net-of-fee bank settlements (finance.bank.match_with_fee, #10432): proposal_id IS NULL,
    -- control line memo carries deterministic [fee-doc:<documentId>] tag written by the command.
    SELECT td.id::text AS document_id,
           cv.id::text AS voucher_id,
           GREATEST(0, x.settled)::text AS applied,
           td.total::text AS doc_total
      FROM group_parties gp
      JOIN ludy_finance.cash_voucher cv
        ON cv.org_id = ${ctx.orgId}::uuid
       AND cv.legal_entity_id = gp.legal_entity_id
       AND cv.party_id = gp.party_id
       AND cv.voucher_type IN ${voucherTypes}
       AND cv.bank_line_id IS NOT NULL
       AND cv.fx_settlements IS NULL
       AND cv.proposal_id IS NULL
      JOIN target_docs td
        ON td.legal_entity_id = gp.legal_entity_id
       AND td.party_group_id = gp.party_group_id
      CROSS JOIN LATERAL (
        SELECT ${netControl} AS settled,
               pg_catalog.bool_or(coalesce(l.memo, '') LIKE ('%[fee-doc:' || td.id::text || ']%')) AS has_doc_tag
          FROM ludy_finance.journal_entry e
          JOIN ludy_finance.journal_line l ON l.org_id = e.org_id AND l.entry_id = e.id
         WHERE e.org_id = cv.org_id
           AND e.source_type = ${VOUCHER_SOURCE}
           AND e.source_id = cv.id
           AND e.reverses_entry_id IS NULL
           AND ${latestRevision('e')}
           AND ${prefixConditionSql(sql.ref('l.account_code'), accountPrefix)}
      ) x
     WHERE x.has_doc_tag = true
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
    WITH target_docs AS MATERIALIZED (
      SELECT d.id,
             d.legal_entity_id,
             coalesce(pd.duplicate_of, pd.id) AS party_group_id,
             d.invoice_series,
             d.invoice_number,
             d.total
        FROM ludy_finance.purchase_document d
        JOIN ludy_kernel.party pd ON pd.org_id = d.org_id AND pd.id = d.party_id
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.id = ANY(${sql.val(ids)}::uuid[])
         AND d.direction = 'sale'
         AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'
         AND d.total > 0
    ),
    party_groups AS MATERIALIZED (
      SELECT DISTINCT legal_entity_id, party_group_id
        FROM target_docs
    ),
    group_parties AS MATERIALIZED (
      SELECT DISTINCT pg.legal_entity_id, pg.party_group_id, p.id AS party_id
        FROM party_groups pg
        JOIN ludy_kernel.party p
          ON p.org_id = ${ctx.orgId}::uuid
         AND (p.id = pg.party_group_id OR p.duplicate_of = pg.party_group_id)
    ),
    active_vouchers AS MATERIALIZED (
      SELECT cv.id AS voucher_id,
             gp.legal_entity_id,
             gp.party_group_id,
             q.payload #>> '{matchedBy,invoice,series}' AS matched_series,
             q.payload #>> '{matchedBy,invoice,number}' AS matched_number,
             LEAST(cv.amount, x.credited) AS applied
        FROM group_parties gp
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = ${ctx.orgId}::uuid
         AND cv.legal_entity_id = gp.legal_entity_id
         AND cv.party_id = gp.party_id
         AND cv.voucher_type IN ('cash_receipt', 'bank_credit')
         AND cv.fx_settlements IS NULL
         AND cv.proposal_id IS NOT NULL
        JOIN ludy_kernel.proposal q
          ON q.org_id = cv.org_id
         AND q.id = cv.proposal_id
         AND pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') IS DISTINCT FROM 'array'
         AND q.payload #>> '{matchedBy,invoice,number}' IS NOT NULL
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
       WHERE ${voucherActiveAsOfSql('cv', beforeEntryDate)}
    )
    SELECT td.id::text AS document_id,
           av.voucher_id::text AS voucher_id,
           av.applied::text AS applied,
           td.total::text AS doc_total
      FROM active_vouchers av
      JOIN target_docs td
        ON td.legal_entity_id = av.legal_entity_id
       AND td.party_group_id = av.party_group_id
       AND av.matched_series = td.invoice_series
       AND av.matched_number = td.invoice_number`.execute(ctx.trx);

  // Bank-line-backed receipts whose statement description explicitly carries the deterministic `LDY` tag (#7910),
  // even when the proposal's matchedBy recorded `reminder` (legacy `LN...` tag) or `manual` instead of `invoice`.
  const { rows: bankTagRows } = await sql<{
    document_id: string;
    voucher_id: string;
    legal_entity_id: string;
    party_group_id: string;
    invoice_series: string;
    invoice_number: string;
    bank_description: string;
    applied: string;
    doc_total: string;
  }>`
    WITH target_docs AS MATERIALIZED (
      SELECT d.id,
             d.legal_entity_id,
             coalesce(pd.duplicate_of, pd.id) AS party_group_id,
             d.invoice_series,
             d.invoice_number,
             d.total
        FROM ludy_finance.purchase_document d
        JOIN ludy_kernel.party pd ON pd.org_id = d.org_id AND pd.id = d.party_id
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.id = ANY(${sql.val(ids)}::uuid[])
         AND d.direction = 'sale'
         AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'
         AND d.total > 0
    ),
    party_groups AS MATERIALIZED (
      SELECT DISTINCT legal_entity_id, party_group_id
        FROM target_docs
    ),
    group_parties AS MATERIALIZED (
      SELECT DISTINCT pg.legal_entity_id, pg.party_group_id, p.id AS party_id
        FROM party_groups pg
        JOIN ludy_kernel.party p
          ON p.org_id = ${ctx.orgId}::uuid
         AND (p.id = pg.party_group_id OR p.duplicate_of = pg.party_group_id)
    ),
    active_vouchers AS MATERIALIZED (
      SELECT cv.id AS voucher_id,
             gp.legal_entity_id,
             gp.party_group_id,
             bl.description AS bank_description,
             LEAST(cv.amount, x.credited) AS applied
        FROM group_parties gp
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = ${ctx.orgId}::uuid
         AND cv.legal_entity_id = gp.legal_entity_id
         AND cv.party_id = gp.party_id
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
       WHERE ${voucherActiveAsOfSql('cv', beforeEntryDate)}
    )
    SELECT td.id::text AS document_id,
           av.voucher_id::text AS voucher_id,
           av.legal_entity_id::text AS legal_entity_id,
           av.party_group_id::text AS party_group_id,
           td.invoice_series,
           td.invoice_number,
           av.bank_description,
           av.applied::text AS applied,
           td.total::text AS doc_total
      FROM active_vouchers av
      JOIN target_docs td
        ON td.legal_entity_id = av.legal_entity_id
       AND td.party_group_id = av.party_group_id`.execute(ctx.trx);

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

  // Group bank-line candidates by voucher so a single bank transfer is only attributed when its LDY tag is
  // unambiguous independently of the caller's `documentIds` subset (#9825):
  // 1. The memo carries exactly one distinct `LDY` tag (`extractLdyInvoiceTags(...).length === 1`).
  // 2. Across ALL non-voided VND sale documents of that party group (not just `documentIds`), it matches exactly one invoice.
  type BankCandidate = {
    docId: string;
    legalEntityId: string;
    partyGroupId: string;
    bankDescription: string;
    applied: string;
    docTotal: string;
  };
  const singleLdyTagByVoucher = new Map<string, boolean>();
  const bankMatchesByVoucher = new Map<string, BankCandidate[]>();
  for (const r of bankTagRows) {
    const voucherId = r.voucher_id.toLowerCase();
    if (countedVouchers.has(voucherId)) continue;
    let hasSingleTag = singleLdyTagByVoucher.get(voucherId);
    if (hasSingleTag === undefined) {
      hasSingleTag = extractLdyInvoiceTags(r.bank_description).length === 1;
      singleLdyTagByVoucher.set(voucherId, hasSingleTag);
    }
    if (!hasSingleTag) continue;
    if (!matchesInvoiceTransferTag(r.bank_description, { series: r.invoice_series, number: r.invoice_number })) continue;
    const list = bankMatchesByVoucher.get(voucherId) ?? [];
    list.push({
      docId: r.document_id.toLowerCase(),
      legalEntityId: r.legal_entity_id.toLowerCase(),
      partyGroupId: r.party_group_id.toLowerCase(),
      bankDescription: r.bank_description,
      applied: r.applied,
      docTotal: r.doc_total,
    });
    bankMatchesByVoucher.set(voucherId, list);
  }

  const singleMatches: BankCandidate[] = [];
  for (const matches of bankMatchesByVoucher.values()) {
    if (matches.length !== 1) continue;
    const only = matches[0];
    if (only) singleMatches.push(only);
  }

  if (singleMatches.length > 0) {
    const groupPairs = new Map<string, { legalEntityId: string; partyGroupId: string }>();
    for (const m of singleMatches) {
      const groupKey = `${m.legalEntityId}:${m.partyGroupId}`;
      if (!groupPairs.has(groupKey)) groupPairs.set(groupKey, { legalEntityId: m.legalEntityId, partyGroupId: m.partyGroupId });
    }
    const groupLeIds = [...groupPairs.values()].map((g) => g.legalEntityId);
    const groupPartyIds = [...groupPairs.values()].map((g) => g.partyGroupId);
    const { rows: groupDocs } = await sql<{
      id: string;
      legal_entity_id: string;
      party_group_id: string;
      invoice_series: string;
      invoice_number: string;
    }>`
      WITH group_parties AS MATERIALIZED (
        SELECT DISTINCT g.legal_entity_id, g.party_group_id, p.id AS party_id
          FROM ROWS FROM (
            pg_catalog.unnest(${sql.val(groupLeIds)}::uuid[]),
            pg_catalog.unnest(${sql.val(groupPartyIds)}::uuid[])
          ) AS g(legal_entity_id, party_group_id)
          JOIN ludy_kernel.party p
            ON p.org_id = ${ctx.orgId}::uuid
           AND (p.id = g.party_group_id OR p.duplicate_of = g.party_group_id)
      )
      SELECT d.id::text AS id,
             gp.legal_entity_id::text AS legal_entity_id,
             gp.party_group_id::text AS party_group_id,
             d.invoice_series,
             d.invoice_number
        FROM group_parties gp
        JOIN ludy_finance.purchase_document d
          ON d.org_id = ${ctx.orgId}::uuid
         AND d.legal_entity_id = gp.legal_entity_id
         AND d.party_id = gp.party_id
         AND d.direction = 'sale'
         AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = 'VND'
         AND d.total > 0
         AND NOT EXISTS (
           SELECT 1 FROM ludy_finance.purchase_document_void v
            WHERE v.org_id = d.org_id AND v.document_id = d.id
         )`.execute(ctx.trx);

    const docsByGroup = new Map<string, Array<{ id: string; series: string; number: string }>>();
    for (const d of groupDocs) {
      const groupKey = `${d.legal_entity_id.toLowerCase()}:${d.party_group_id.toLowerCase()}`;
      const list = docsByGroup.get(groupKey) ?? [];
      list.push({ id: d.id.toLowerCase(), series: d.invoice_series, number: d.invoice_number });
      docsByGroup.set(groupKey, list);
    }

    for (const only of singleMatches) {
      const groupKey = `${only.legalEntityId}:${only.partyGroupId}`;
      const allGroupDocs = docsByGroup.get(groupKey) ?? [];
      let matchCount = 0;
      let matchedDocId: string | null = null;
      for (const doc of allGroupDocs) {
        if (matchesInvoiceTransferTag(only.bankDescription, { series: doc.series, number: doc.number })) {
          matchCount += 1;
          matchedDocId = doc.id;
          if (matchCount > 1) break;
        }
      }
      if (matchCount !== 1 || matchedDocId !== only.docId) continue;
      totals.set(only.docId, money(only.docTotal));
      sums.set(only.docId, (sums.get(only.docId) ?? money(0)).plus(money(only.applied)));
    }
  }

  for (const [docId, sum] of sums) {
    const cap = totals.get(docId);
    out.set(docId, cap ? Decimal.min(sum, cap) : sum);
  }
  return out;
}
