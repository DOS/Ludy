// SPDX-License-Identifier: AGPL-3.0-only
// The received invoices that can be asked for payment (#3113 S4b, #3701, #7608): `finance.supplier_payment.payable`, a read for owners and admins behind the "Ask to pay" list of the vendors page.
// An invoice is listed when it is a purchase of the org that is not voided, has an amount, has no approved or paid supplier payment, has no request waiting for approval, has no active FX settlement,
// and its full book total is still open on the supplier's 331 payable ledger for that legal entity (deduplicated across merged duplicate parties). Plain cash/bank vouchers post to 331 without linking
// to a specific bill, so each supplier's 331 credit balance is first reserved for approved/pending supplier payments (oldest first) and then laid over unreserved bills newest first (FIFO: plain vouchers
// settle the oldest bills first). Partially settled bills are hidden because the supplier payment flow pays an invoice in full.
// Each row also says whether the supplier has exactly one active bank account (`ready`), none or several, and the day of the supplier's latest account change inside the last SUPPLIER_BANK_CHANGE_DAYS
// days. Facts only: the supplier's name, the invoice's number, day and amount; never a bank, a number or a holder.
import { sql } from 'kysely';
import { SUPPLIER_BANK_CHANGE_DAYS, SUPPLIER_PAYABLE_MAX, SUPPLIER_PAYMENT_COMMAND, VOUCHER_COMMAND, zSupplierPayableList, type SupplierPayableList } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { z } from 'zod';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { databaseToday } from './period-lock.ts';
import { orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import { allocateAskablePayables, type SupplierPayableCandidate } from './domain/supplier-payable.ts';
import { settledFxAmountsByDocument } from './fx-settlement.ts';
import { namedPaymentsByDocument } from './named-receipts.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const SUPPLIER_PAYABLE_SCAN_MAX = 2000;

type Row = {
  id: string;
  legal_entity_id: string;
  party_id: string;
  kept_party_id: string;
  party_name: string | null;
  invoice_series: string;
  invoice_number: string | null;
  invoice_date: string;
  total: string;
  currency: string;
  party_balance: string;
  is_reserved: boolean;
  group_row_count: number;
  accounts: number;
  changed_on: string | null;
};

type LedgerCandidateRow = {
  id: string;
  invoice_series: string;
  invoice_number: string | null;
  invoice_date: string;
  total: string;
  currency: string;
  is_reserved: boolean;
};

function ledgerSettledError(): DomainError {
  return new DomainError('SUPPLIER_PAYMENT_LEDGER_SETTLED', 409, 'Hóa đơn này đã được thanh toán (hoặc thanh toán một phần) trên sổ công nợ 331');
}

function toCandidate(
  r: Pick<LedgerCandidateRow, 'id' | 'invoice_date' | 'invoice_series' | 'invoice_number' | 'total' | 'is_reserved'>,
  fxSettled: Map<string, { settledBookVnd: ReturnType<typeof money> }>,
  namedSettled: Map<string, ReturnType<typeof money>>,
): SupplierPayableCandidate {
  const key = r.id.toLowerCase();
  const fx = fxSettled.get(key);
  const named = namedSettled.get(key);
  return {
    id: r.id,
    invoiceDate: r.invoice_date,
    invoiceSeries: r.invoice_series,
    invoiceNumber: r.invoice_number ?? '',
    total: r.total,
    isReserved: r.is_reserved,
    fxSettledBookVnd: fx ? fx.settledBookVnd.toFixed() : undefined,
    namedSettledVnd: named ? named.toFixed() : undefined,
    hasActiveFxSettlement: fx !== undefined,
  };
}

export async function assertInvoiceOpenOnPayableLedger(
  ctx: QueryContext,
  params: { legalEntityId: string; keptPartyId: string; documentId: string; excludeProposalId?: string },
): Promise<void> {
  const bookCurrency = await orgBookCurrency(ctx);
  const today = await databaseToday(ctx.trx);
  const regime = regimeOf(await booksOn(ctx, params.legalEntityId, today));
  const apPrefix = isInternationalRegime(regime) ? accountFor(regime, 'accounts_payable') : '331';
  const docId = params.documentId.toLowerCase();
  const partyGroupIdsSql = sql`SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${params.keptPartyId}::uuid OR pg.duplicate_of = ${params.keptPartyId}::uuid)`;
  const { rows: balRows } = await sql<{ balance: string }>`
    SELECT coalesce(pg_catalog.sum(l.credit - l.debit), 0)::text AS balance
      FROM ludy_finance.journal_line l
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${params.legalEntityId}::uuid
       AND ${prefixConditionSql(sql.ref('l.account_code'), apPrefix)}
       AND l.party_id IN (${partyGroupIdsSql})`.execute(ctx.trx);
  const balance = balRows[0]?.balance ?? '0';
  if (money(balance).lessThanOrEqualTo(0)) {
    throw ledgerSettledError();
  }

  const { rows } = await sql<LedgerCandidateRow>`
    WITH named_paid_docs AS MATERIALIZED (
      SELECT DISTINCT pg_catalog.lower(elem ->> 'documentId') AS document_id
        FROM ludy_finance.cash_voucher cv
        JOIN ludy_kernel.proposal q
          ON q.org_id = cv.org_id
         AND q.id = cv.proposal_id
         AND pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') = 'array'
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(q.payload -> 'invoiceAllocations') AS elem
       WHERE cv.org_id = ${ctx.orgId}::uuid
         AND cv.legal_entity_id = ${params.legalEntityId}::uuid
         AND cv.voucher_type IN ('cash_payment', 'bank_debit')
         AND cv.proposal_id IS NOT NULL
         AND cv.party_id IN (${partyGroupIdsSql})
      UNION
      SELECT DISTINCT pg_catalog.lower(q.payload #>> '{feeSettlement,documentId}') AS document_id
        FROM ludy_finance.cash_voucher cv
        JOIN ludy_kernel.proposal q
          ON q.org_id = cv.org_id
         AND q.id = cv.proposal_id
         AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') = 'object'
       WHERE cv.org_id = ${ctx.orgId}::uuid
         AND cv.legal_entity_id = ${params.legalEntityId}::uuid
         AND cv.voucher_type IN ('cash_payment', 'bank_debit')
         AND cv.proposal_id IS NOT NULL
         AND cv.party_id IN (${partyGroupIdsSql})
    ),
    candidates AS (
      SELECT d.id,
             coalesce(d.invoice_series, '') AS invoice_series,
             d.invoice_number,
             d.invoice_date::text AS invoice_date,
             d.invoice_date AS invoice_date_raw,
             d.total,
             d.currency,
             (
               EXISTS (SELECT 1 FROM ludy_finance.supplier_payment sp WHERE sp.org_id = d.org_id AND sp.purchase_document_id = d.id AND sp.status = 'approved')
               OR EXISTS (
                 SELECT 1 FROM ludy_kernel.proposal q
                  WHERE q.org_id = d.org_id
                    AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
                    AND q.status = 'pending'
                    AND pg_catalog.lower(q.payload ->> 'purchaseDocumentId') = d.id::text
                    ${params.excludeProposalId ? sql`AND q.id <> ${params.excludeProposalId}::uuid` : sql``}
               )
               OR EXISTS (
                 SELECT 1 FROM ludy_kernel.proposal q
                  WHERE q.org_id = d.org_id
                    AND q.command = ${VOUCHER_COMMAND}
                    AND q.status = 'pending'
                    AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') = 'object'
                    AND pg_catalog.lower(q.payload #>> '{feeSettlement,documentId}') = d.id::text
               )
               OR EXISTS (
                 SELECT 1 FROM ludy_finance.expense_claim_line ecl
                 JOIN ludy_finance.expense_claim ec ON ec.org_id = ecl.org_id AND ec.id = ecl.claim_id
                 WHERE ecl.org_id = d.org_id
                   AND ecl.purchase_document_id = d.id
                   AND ec.status IN ('draft', 'pending_approval')
               )
             ) AS is_reserved,
             (np.document_id IS NOT NULL) AS has_named_payment
        FROM ludy_finance.purchase_document d
        LEFT JOIN named_paid_docs np ON np.document_id = d.id::text
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.legal_entity_id = ${params.legalEntityId}::uuid
         AND d.party_id IN (${partyGroupIdsSql})
         AND d.direction = 'purchase'
         AND d.total > 0
         AND NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = d.org_id AND v.document_id = d.id)
         AND NOT EXISTS (SELECT 1 FROM ludy_finance.supplier_payment sp WHERE sp.org_id = d.org_id AND sp.purchase_document_id = d.id AND sp.status = 'paid')
         AND NOT EXISTS (
           SELECT 1 FROM ludy_finance.expense_claim_line ecl
           JOIN ludy_finance.expense_claim ec ON ec.org_id = ecl.org_id AND ec.id = ecl.claim_id
           WHERE ecl.org_id = d.org_id
             AND ecl.purchase_document_id = d.id
             AND ec.status = 'approved'
         )
    ),
    bounded AS (
      SELECT c.*,
             coalesce(
               pg_catalog.sum(CASE WHEN NOT c.is_reserved AND NOT c.has_named_payment AND pg_catalog.upper(pg_catalog.btrim(c.currency)) = ${bookCurrency} THEN c.total ELSE 0 END) OVER (
                 ORDER BY c.invoice_date_raw DESC
                 RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
               ), 0
             ) - coalesce(
               pg_catalog.sum(CASE WHEN NOT c.is_reserved AND NOT c.has_named_payment AND pg_catalog.upper(pg_catalog.btrim(c.currency)) = ${bookCurrency} THEN c.total ELSE 0 END) OVER (
                 PARTITION BY c.invoice_date_raw
               ), 0
             ) AS strictly_newer_vnd_total
        FROM candidates c
    )
    SELECT b.id, b.invoice_series, b.invoice_number, b.invoice_date, b.total::text AS total, b.currency, b.is_reserved
      FROM bounded b
     WHERE b.is_reserved
        OR b.strictly_newer_vnd_total < ${balance}::numeric
        OR b.id = ${docId}::uuid`.execute(ctx.trx);

  const fxIds = rows.filter((r) => r.currency.trim().toUpperCase() !== bookCurrency).map((r) => r.id);
  const bookIds = rows.filter((r) => r.currency.trim().toUpperCase() === bookCurrency).map((r) => r.id);
  const fxSettled = await settledFxAmountsByDocument(ctx, fxIds);
  const namedSettled = await namedPaymentsByDocument(ctx, bookIds);
  const askable = allocateAskablePayables(
    rows.map((r) => toCandidate(r, fxSettled, namedSettled)),
    balance,
  );
  if (!askable.has(docId)) {
    throw ledgerSettledError();
  }
}

export const supplierPaymentPayable = defineQuery({
  name: 'finance.supplier_payment.payable',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<SupplierPayableList> => {
    const bookCurrency = await orgBookCurrency(ctx);
    const { rows } = await sql<Row>`
      WITH owed AS (
        SELECT l.legal_entity_id,
               coalesce(x.duplicate_of, x.id) AS kept_party_id,
               pg_catalog.sum(l.credit - l.debit) AS balance
          FROM ludy_finance.journal_line l
          JOIN ludy_kernel.party x ON x.org_id = l.org_id AND x.id = l.party_id
          WHERE l.org_id = ${ctx.orgId}::uuid
            AND (
              ${prefixConditionSql(sql.ref('l.account_code'), '331')}
              OR (
                EXISTS (
                  SELECT 1 FROM ludy_finance.legal_entity_books AS b
                   WHERE b.org_id = l.org_id
                     AND b.legal_entity_id = l.legal_entity_id
                     AND b.regime IN ('us_gaap', 'uk_gaap', 'ifrs_sme')
                )
                AND ${prefixConditionSql(sql.ref('l.account_code'), '2000')}
              )
            )
         GROUP BY l.legal_entity_id, coalesce(x.duplicate_of, x.id)
        HAVING pg_catalog.sum(l.credit - l.debit) > 0
      ),
      owed_parties AS MATERIALIZED (
        SELECT DISTINCT o.legal_entity_id, p.id AS party_id
          FROM owed o
          JOIN ludy_kernel.party p
            ON p.org_id = ${ctx.orgId}::uuid
           AND (p.id = o.kept_party_id OR p.duplicate_of = o.kept_party_id)
      ),
      named_paid_docs AS MATERIALIZED (
        SELECT DISTINCT pg_catalog.lower(elem ->> 'documentId') AS document_id
          FROM owed_parties op
          JOIN ludy_finance.cash_voucher cv
            ON cv.org_id = ${ctx.orgId}::uuid
           AND cv.legal_entity_id = op.legal_entity_id
           AND cv.party_id = op.party_id
           AND cv.voucher_type IN ('cash_payment', 'bank_debit')
           AND cv.proposal_id IS NOT NULL
          JOIN ludy_kernel.proposal q
            ON q.org_id = cv.org_id
           AND q.id = cv.proposal_id
           AND pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') = 'array'
          CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(q.payload -> 'invoiceAllocations') AS elem
        UNION
        SELECT DISTINCT pg_catalog.lower(q.payload #>> '{feeSettlement,documentId}') AS document_id
          FROM owed_parties op
          JOIN ludy_finance.cash_voucher cv
            ON cv.org_id = ${ctx.orgId}::uuid
           AND cv.legal_entity_id = op.legal_entity_id
           AND cv.party_id = op.party_id
           AND cv.voucher_type IN ('cash_payment', 'bank_debit')
           AND cv.proposal_id IS NOT NULL
          JOIN ludy_kernel.proposal q
            ON q.org_id = cv.org_id
           AND q.id = cv.proposal_id
           AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') = 'object'
      ),
      candidates AS (
        SELECT d.id,
               d.legal_entity_id,
               d.party_id,
               coalesce(pa.duplicate_of, pa.id) AS kept_party_id,
               pa.name AS party_name,
               coalesce(d.invoice_series, '') AS invoice_series,
               d.invoice_number,
               d.invoice_date::text AS invoice_date,
               d.invoice_date AS invoice_date_raw,
               d.total,
               d.currency,
               o.balance AS party_balance,
               (
                 EXISTS (SELECT 1 FROM ludy_finance.supplier_payment sp WHERE sp.org_id = d.org_id AND sp.purchase_document_id = d.id AND sp.status = 'approved')
                 OR EXISTS (SELECT 1 FROM ludy_kernel.proposal q WHERE q.org_id = d.org_id AND q.command = ${SUPPLIER_PAYMENT_COMMAND} AND q.status = 'pending' AND pg_catalog.lower(q.payload ->> 'purchaseDocumentId') = d.id::text)
                 OR EXISTS (
                   SELECT 1 FROM ludy_kernel.proposal q
                    WHERE q.org_id = d.org_id
                      AND q.command = ${VOUCHER_COMMAND}
                      AND q.status = 'pending'
                      AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') = 'object'
                      AND pg_catalog.lower(q.payload #>> '{feeSettlement,documentId}') = d.id::text
                 )
                 OR EXISTS (
                   SELECT 1 FROM ludy_finance.expense_claim_line ecl
                   JOIN ludy_finance.expense_claim ec ON ec.org_id = ecl.org_id AND ec.id = ecl.claim_id
                   WHERE ecl.org_id = d.org_id
                     AND ecl.purchase_document_id = d.id
                     AND ec.status IN ('draft', 'pending_approval')
                 )
               ) AS is_reserved,
               (np.document_id IS NOT NULL) AS has_named_payment
          FROM ludy_finance.purchase_document d
          JOIN ludy_kernel.party pa ON pa.org_id = d.org_id AND pa.id = d.party_id
          JOIN owed o ON o.legal_entity_id = d.legal_entity_id AND o.kept_party_id = coalesce(pa.duplicate_of, pa.id)
          LEFT JOIN named_paid_docs np ON np.document_id = d.id::text
         WHERE d.org_id = ${ctx.orgId}::uuid
           AND d.direction = 'purchase'
           AND d.total > 0
           AND NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = d.org_id AND v.document_id = d.id)
           AND NOT EXISTS (SELECT 1 FROM ludy_finance.supplier_payment sp WHERE sp.org_id = d.org_id AND sp.purchase_document_id = d.id AND sp.status = 'paid')
           AND NOT EXISTS (
             SELECT 1 FROM ludy_finance.expense_claim_line ecl
             JOIN ludy_finance.expense_claim ec ON ec.org_id = ecl.org_id AND ec.id = ecl.claim_id
             WHERE ecl.org_id = d.org_id
               AND ecl.purchase_document_id = d.id
               AND ec.status = 'approved'
           )
      ),
      bounded AS (
        SELECT c.*,
               coalesce(
                 pg_catalog.sum(CASE WHEN NOT c.is_reserved AND NOT c.has_named_payment AND pg_catalog.upper(pg_catalog.btrim(c.currency)) = ${bookCurrency} THEN c.total ELSE 0 END) OVER (
                   PARTITION BY c.legal_entity_id, c.kept_party_id
                   ORDER BY c.invoice_date_raw DESC
                   RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                 ), 0
               ) - coalesce(
                 pg_catalog.sum(CASE WHEN NOT c.is_reserved AND NOT c.has_named_payment AND pg_catalog.upper(pg_catalog.btrim(c.currency)) = ${bookCurrency} THEN c.total ELSE 0 END) OVER (
                   PARTITION BY c.legal_entity_id, c.kept_party_id, c.invoice_date_raw
                 ), 0
               ) AS strictly_newer_vnd_total
          FROM candidates c
      )
      SELECT b.id, b.legal_entity_id, b.party_id, b.kept_party_id, b.party_name, b.invoice_series, b.invoice_number, b.invoice_date,
             b.total::text AS total, b.currency, b.party_balance::text AS party_balance, b.is_reserved,
             pg_catalog.count(*) OVER (PARTITION BY b.legal_entity_id, b.kept_party_id)::int AS group_row_count,
             (SELECT count(*)::int FROM ludy_finance.supplier_bank_account a WHERE a.org_id = ${ctx.orgId}::uuid AND a.party_id = b.party_id AND a.status = 'active') AS accounts,
             (SELECT to_char(max(ch.changed_at) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
                FROM ludy_finance.supplier_bank_account_change ch
               WHERE ch.org_id = ${ctx.orgId}::uuid AND ch.party_id = b.party_id AND ch.changed_at >= pg_catalog.now() - (${SUPPLIER_BANK_CHANGE_DAYS}::int * interval '1 day')) AS changed_on
        FROM bounded b
       WHERE (b.is_reserved OR b.strictly_newer_vnd_total < b.party_balance)
         AND EXISTS (
           SELECT 1
             FROM candidates book
            WHERE book.legal_entity_id = b.legal_entity_id
              AND book.kept_party_id = b.kept_party_id
              AND pg_catalog.upper(pg_catalog.btrim(book.currency)) = ${bookCurrency}
         )
       ORDER BY b.invoice_date_raw ASC, b.id ASC
       LIMIT ${SUPPLIER_PAYABLE_SCAN_MAX + 1}`.execute(ctx.trx);

    const scanTruncated = rows.length > SUPPLIER_PAYABLE_SCAN_MAX;
    const scanned = rows.slice(0, SUPPLIER_PAYABLE_SCAN_MAX);

    const fxIds = scanned.filter((r) => r.currency.trim().toUpperCase() !== bookCurrency).map((r) => r.id);
    const bookIds = scanned.filter((r) => r.currency.trim().toUpperCase() === bookCurrency).map((r) => r.id);
    const fxSettled = await settledFxAmountsByDocument(ctx, fxIds);
    const namedSettled = await namedPaymentsByDocument(ctx, bookIds);

    const byGroup = new Map<string, Row[]>();
    for (const row of scanned) {
      const key = `${row.legal_entity_id}:${row.kept_party_id}`;
      const list = byGroup.get(key);
      if (list) list.push(row);
      else byGroup.set(key, [row]);
    }

    const surviving: Row[] = [];
    for (const group of byGroup.values()) {
      // If scan truncation cut off newer rows of this supplier group, skip it rather than allocating a partial set.
      if (group.length < (group[0]?.group_row_count ?? 0)) continue;
      const balance = group[0]?.party_balance ?? '0';
      const askable = allocateAskablePayables(
        group.map((r) => toCandidate(r, fxSettled, namedSettled)),
        balance,
      );
      for (const row of group) {
        if (row.currency.trim().toUpperCase() !== bookCurrency) continue;
        if (askable.has(row.id.toLowerCase())) {
          surviving.push(row);
        }
      }
    }

    surviving.sort((a, b) => a.invoice_date.localeCompare(b.invoice_date) || a.id.localeCompare(b.id));
    const shown = surviving.slice(0, SUPPLIER_PAYABLE_MAX);
    return zSupplierPayableList.parse({
      items: shown.map((r) => ({
        purchaseDocumentId: r.id,
        partyId: r.party_id,
        partyName: (r.party_name ?? '').slice(0, 300),
        invoiceNumber: (r.invoice_number ?? '').slice(0, 100),
        invoiceDate: r.invoice_date,
        amount: canonical(money(r.total)),
        currency: bookCurrency,
        account: r.accounts === 1 ? 'ready' : r.accounts === 0 ? 'none' : 'many',
        accountChangedOn: r.changed_on,
      })),
      more: surviving.length > SUPPLIER_PAYABLE_MAX || scanTruncated,
    });
  },
});

export const supplierPaymentPayableQueries = [supplierPaymentPayable];
