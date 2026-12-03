// SPDX-License-Identifier: AGPL-3.0-only
// Foreign-currency invoice settlement queries and validation for cash/bank vouchers (#963).
import { sql } from 'kysely';
import { isInflow, type OpenForeignInvoice, type VoucherFxSettlement, type VoucherFxSettlementRequest, type VoucherType } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { FxSettlementError, computeFxSettlement } from './domain/foreign-currency.ts';
import { canonical } from './domain/money.ts';
import { latestRevision } from './source-entry.ts';

export const lockFxDocument = (ctx: QueryContext, documentId: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_finance.fx_settlement:${ctx.orgId}:${documentId.toLowerCase()}`}, 0))`.execute(ctx.trx);

// True when `cv` has no reversal posted on or before `beforeEntryDate` (or ever when `beforeEntryDate` is omitted).
const voucherActiveAsOfSql = (cvAlias: 'cv', beforeEntryDate?: string) => {
  const cv = sql.raw(cvAlias);
  if (beforeEntryDate === undefined) {
    return sql<boolean>`NOT EXISTS (
      SELECT 1
        FROM ludy_finance.journal_entry e
       WHERE e.org_id = ${cv}.org_id
         AND e.source_type = ${VOUCHER_SOURCE}
         AND e.source_id = ${cv}.id
         AND e.reverses_entry_id IS NULL
         AND ${latestRevision('e')}
         AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
    )`;
  }
  return sql<boolean>`EXISTS (
    SELECT 1
      FROM ludy_finance.journal_entry e
     WHERE e.org_id = ${cv}.org_id
       AND e.source_type = ${VOUCHER_SOURCE}
       AND e.source_id = ${cv}.id
       AND e.reverses_entry_id IS NULL
       AND ${latestRevision('e')}
       AND e.entry_date <= ${beforeEntryDate}::date
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id
            AND r.reverses_entry_id = e.id
            AND r.entry_date <= ${beforeEntryDate}::date
       )
  )`;
};

// Active foreign and book VND amounts settled on each document by unreversed FX cash vouchers (respecting optional cutoff date).
export async function settledFxAmountsByDocument(
  ctx: QueryContext,
  documentIds: readonly string[],
  beforeEntryDate?: string,
): Promise<Map<string, { settledForeign: DecimalValue; settledBookVnd: DecimalValue }>> {
  const out = new Map<string, { settledForeign: DecimalValue; settledBookVnd: DecimalValue }>();
  if (documentIds.length === 0) return out;
  const ids = [...new Set(documentIds.map((id) => id.toLowerCase()))];
  const { rows } = await sql<{ document_id: string; settled_foreign: string; settled_book: string }>`
    SELECT pg_catalog.lower(elem ->> 'documentId') AS document_id,
           pg_catalog.sum((elem ->> 'foreignAmount')::numeric(20, 4))::text AS settled_foreign,
           pg_catalog.sum((elem ->> 'bookVnd')::numeric(20, 4))::text AS settled_book
      FROM ludy_finance.cash_voucher cv
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(cv.fx_settlements) AS elem
     WHERE cv.org_id = ${ctx.orgId}::uuid
       AND cv.fx_settlements IS NOT NULL
       AND pg_catalog.lower(elem ->> 'documentId') = ANY(${sql.val(ids)}::text[])
       AND ${voucherActiveAsOfSql('cv', beforeEntryDate)}
     GROUP BY pg_catalog.lower(elem ->> 'documentId')`.execute(ctx.trx);
  for (const r of rows) {
    out.set(r.document_id, { settledForeign: money(r.settled_foreign), settledBookVnd: money(r.settled_book) });
  }
  return out;
}

// Returns the voucher id of an active unreversed FX settlement on `documentId`, or null when safe to void.
export async function activeFxSettlementVoucherId(ctx: QueryContext, documentId: string): Promise<string | null> {
  const { rows } = await sql<{ id: string }>`
    SELECT cv.id
      FROM ludy_finance.cash_voucher cv
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(cv.fx_settlements) AS elem
     WHERE cv.org_id = ${ctx.orgId}::uuid
       AND cv.fx_settlements IS NOT NULL
       AND pg_catalog.lower(elem ->> 'documentId')::uuid = ${documentId}::uuid
       AND ${voucherActiveAsOfSql('cv')}
     LIMIT 1`.execute(ctx.trx);
  return rows[0]?.id ?? null;
}

interface OpenForeignRow {
  id: string;
  invoice_series: string;
  invoice_number: string;
  invoice_date: string;
  party_id: string;
  party_name: string;
  party_group_id: string;
  currency: string;
  exchange_rate: string | null;
  foreign_total: string | null;
  total: string;
  settled_foreign: string;
  settled_book: string;
}

// Open foreign-currency invoices (unvoided, non-supplier-paid, positive remaining foreign and book balance) for a legal entity and direction.
export async function loadOpenForeignInvoices(
  ctx: QueryContext,
  options: {
    legalEntityId: string;
    direction: 'purchase' | 'sale';
    partyIds?: readonly string[] | undefined;
    documentIds?: readonly string[] | undefined;
    invoiceNumbers?: readonly string[] | undefined;
    search?: string | undefined;
    beforeDate?: string | undefined;
    limit?: number | undefined;
  },
): Promise<Array<OpenForeignInvoice & { partyGroupId: string }>> {
  const { legalEntityId, direction, partyIds, documentIds, invoiceNumbers, search, beforeDate, limit = 100 } = options;
  if (partyIds && partyIds.length === 0 && !documentIds?.length && !invoiceNumbers?.length) return [];

  const normalizedNumber = sql`CASE WHEN pg_catalog.regexp_replace(d.invoice_number, '[[:space:]]+', '', 'g') ~ '^[0-9]+$' THEN pg_catalog.regexp_replace(pg_catalog.regexp_replace(d.invoice_number, '[[:space:]]+', '', 'g'), '^0+(?=[0-9])', '') ELSE pg_catalog.upper(pg_catalog.regexp_replace(d.invoice_number, '[[:space:]]+', '', 'g')) END`;
  const partyMatch = sql<boolean>`coalesce(p.duplicate_of, p.id) IN (SELECT coalesce(x.duplicate_of, x.id) FROM ludy_kernel.party x WHERE x.org_id = ${ctx.orgId}::uuid AND x.id = ANY(${sql.val([...(partyIds ?? [])])}::uuid[]))`;
  const expectedVoucherTypes = direction === 'sale' ? ['cash_receipt', 'bank_credit'] : ['cash_payment', 'bank_debit'];
  const searchPattern = search?.trim() ? `%${search.trim().replace(/[%_\\]/g, '\\$&')}%` : null;

  // Aggregate active settlements once per org instead of scanning cash_voucher per candidate invoice.
  const { rows } = await sql<OpenForeignRow>`
    WITH fx_settled AS (
      SELECT pg_catalog.lower(elem ->> 'documentId')::uuid AS document_id,
             pg_catalog.sum((elem ->> 'foreignAmount')::numeric(20, 4)) AS settled_foreign,
             pg_catalog.sum((elem ->> 'bookVnd')::numeric(20, 4)) AS settled_book
        FROM ludy_finance.cash_voucher cv
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(cv.fx_settlements) AS elem
       WHERE cv.org_id = ${ctx.orgId}::uuid
         AND cv.fx_settlements IS NOT NULL
         AND ${voucherActiveAsOfSql('cv')}
       GROUP BY pg_catalog.lower(elem ->> 'documentId')::uuid
    )
    SELECT d.id,
           d.invoice_series,
           d.invoice_number,
           d.invoice_date::text AS invoice_date,
           coalesce(p.duplicate_of, p.id) AS party_group_id,
           kp.name AS party_name,
           d.currency,
           d.exchange_rate::text AS exchange_rate,
           d.foreign_total::text AS foreign_total,
           d.total::text AS total,
           coalesce(fx.settled_foreign, 0)::text AS settled_foreign,
           coalesce(fx.settled_book, 0)::text AS settled_book
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
      JOIN ludy_kernel.party kp ON kp.org_id = d.org_id AND kp.id = coalesce(p.duplicate_of, p.id)
      LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = d.org_id AND v.document_id = d.id
      LEFT JOIN fx_settled fx ON fx.document_id = d.id
     WHERE d.org_id = ${ctx.orgId}::uuid
       AND d.legal_entity_id = ${legalEntityId}::uuid
       AND d.direction = ${direction}
       AND v.document_id IS NULL
       AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> 'VND'
       AND d.exchange_rate IS NOT NULL
       AND d.foreign_total IS NOT NULL
       AND d.foreign_total > 0
       AND d.total > 0
       AND d.foreign_total - coalesce(fx.settled_foreign, 0) > 0
       AND d.total - coalesce(fx.settled_book, 0) > 0
       AND NOT EXISTS (
         SELECT 1 FROM ludy_finance.supplier_payment sp
          WHERE sp.org_id = d.org_id AND sp.purchase_document_id = d.id AND sp.status IN ('approved', 'paid')
       )
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_finance.cash_voucher cv
           JOIN ludy_finance.journal_entry e
             ON e.org_id = cv.org_id AND e.source_type = ${VOUCHER_SOURCE} AND e.source_id = cv.id AND e.reverses_entry_id IS NULL AND ${latestRevision('e')}
           JOIN ludy_kernel.proposal q ON q.org_id = cv.org_id AND q.id = cv.proposal_id
          WHERE cv.org_id = d.org_id
            AND cv.legal_entity_id = d.legal_entity_id
            AND cv.voucher_type = ANY(${sql.val(expectedVoucherTypes)}::text[])
            AND cv.fx_settlements IS NULL
            AND cv.party_id = d.party_id
            AND cv.amount = d.total
            AND q.payload #>> '{matchedBy,invoice,number}' = d.invoice_number
            AND q.payload #>> '{matchedBy,invoice,series}' = d.invoice_series
            AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
       )
       ${beforeDate !== undefined ? sql`AND d.invoice_date <= ${beforeDate}::date` : sql``}
       ${
         searchPattern !== null
           ? sql`AND (d.invoice_number ILIKE ${searchPattern} ESCAPE '\' OR d.invoice_series ILIKE ${searchPattern} ESCAPE '\')`
           : sql``
       }
       ${
         partyIds?.length && !documentIds?.length && !invoiceNumbers?.length
           ? sql`AND ${partyMatch}`
           : sql``
       }
       ${documentIds?.length ? sql`AND d.id = ANY(${sql.val([...documentIds])}::uuid[])` : sql``}
       ${
         invoiceNumbers?.length && partyIds?.length
           ? sql`AND (${partyMatch} OR ${normalizedNumber} = ANY(${sql.val([...invoiceNumbers])}::text[]))`
           : sql``
       }
       ${
         invoiceNumbers?.length && !partyIds?.length
           ? sql`AND ${normalizedNumber} = ANY(${sql.val([...invoiceNumbers])}::text[])`
           : sql``
       }
     ORDER BY d.invoice_date DESC, d.id DESC
     LIMIT ${limit}`.execute(ctx.trx);

  const out: Array<OpenForeignInvoice & { partyGroupId: string }> = [];
  for (const r of rows) {
    if (!r.exchange_rate || !r.foreign_total) continue;
    const foreignTotal = money(r.foreign_total);
    const bookTotal = money(r.total);
    const settledForeign = money(r.settled_foreign);
    const settledBook = money(r.settled_book);
    const remainingForeign = foreignTotal.minus(settledForeign);
    const remainingBook = bookTotal.minus(settledBook);
    if (remainingForeign.lessThanOrEqualTo(0) || remainingBook.lessThanOrEqualTo(0)) continue;
    out.push({
      documentId: r.id,
      series: r.invoice_series,
      number: r.invoice_number,
      issueDate: r.invoice_date,
      partyId: r.party_group_id,
      partyName: r.party_name,
      currency: r.currency.trim().toUpperCase(),
      bookRate: canonical(money(r.exchange_rate)),
      foreignTotal: canonical(foreignTotal),
      bookTotal: canonical(bookTotal),
      settledForeign: canonical(settledForeign),
      settledBookVnd: canonical(settledBook),
      remainingForeign: canonical(remainingForeign),
      remainingBookVnd: canonical(remainingBook),
      partyGroupId: r.party_group_id,
    });
  }
  return out;
}

function throwFxError(error: FxSettlementError): never {
  if (error.code === 'OVER_SETTLED') {
    throw new DomainError('FX_INVOICE_OVERSETTLED', 409, 'Số tiền ngoại tệ thanh toán vượt quá số dư còn lại của hóa đơn');
  }
  throw new DomainError('FX_SETTLEMENT_INVALID', 422, 'Thông tin thanh toán ngoại tệ hoặc tỷ giá không hợp lệ', { code: error.code });
}

// Resolves and validates FX settlement requests for voucher lines (#963).
export async function resolveFxSettlements(
  ctx: QueryContext,
  params: {
    type: VoucherType;
    date: string;
    legalEntityId: string;
    partyGroupId: string | null;
    lines: ReadonlyArray<{ amount: string; fxSettlement?: VoucherFxSettlementRequest | undefined }>;
  },
): Promise<Array<VoucherFxSettlement | undefined>> {
  const requests = params.lines.map((l) => l.fxSettlement);
  if (requests.every((r) => r === undefined)) return params.lines.map(() => undefined);
  const direction = isInflow(params.type) ? 'sale' : 'purchase';
  const docIds = [...new Set(requests.flatMap((r) => (r ? [r.documentId.toLowerCase()] : [])))].sort();
  const docs = await loadOpenForeignInvoices(ctx, { legalEntityId: params.legalEntityId, direction, documentIds: docIds, limit: docIds.length + 1 });
  const byId = new Map(docs.map((d) => [d.documentId.toLowerCase(), d]));
  const inVoucherForeign = new Map<string, DecimalValue>();
  const inVoucherBook = new Map<string, DecimalValue>();
  const out: Array<VoucherFxSettlement | undefined> = [];
  for (let i = 0; i < params.lines.length; i += 1) {
    const req = requests[i];
    if (!req) {
      out.push(undefined);
      continue;
    }
    const key = req.documentId.toLowerCase();
    const doc = byId.get(key);
    if (!doc) {
      throw new DomainError('FX_DOCUMENT_NOT_OPEN', 409, 'Không tìm thấy hóa đơn ngoại tệ còn dư chưa thanh toán cho pháp nhân và loại chứng từ này');
    }
    if (doc.issueDate > params.date) {
      throw new DomainError('FX_DATE_BEFORE_INVOICE', 422, 'Ngày chứng từ thanh toán không được trước ngày lập của hóa đơn ngoại tệ', {
        invoiceDate: doc.issueDate,
        voucherDate: params.date,
      });
    }
    if (!params.partyGroupId || doc.partyGroupId !== params.partyGroupId) {
      throw new DomainError('FX_PARTY_MISMATCH', 422, 'Đối tượng trên chứng từ không khớp với đối tượng của hóa đơn ngoại tệ');
    }
    const extraForeign = inVoucherForeign.get(key) ?? money(0);
    const extraBook = inVoucherBook.get(key) ?? money(0);
    let computed: VoucherFxSettlement;
    try {
      computed = computeFxSettlement({
        voucherType: params.type,
        invoice: {
          ...doc,
          settledForeign: canonical(money(doc.settledForeign).plus(extraForeign)),
          settledBookVnd: canonical(money(doc.settledBookVnd).plus(extraBook)),
        },
        foreignAmount: req.foreignAmount,
        settlementRate: req.exchangeRate,
      });
    } catch (error) {
      if (error instanceof FxSettlementError) throwFxError(error);
      throw error;
    }
    if (!money(params.lines[i]!.amount).equals(money(computed.paidVnd))) {
      throw new DomainError('FX_PAID_AMOUNT_MISMATCH', 422, 'Số tiền VND trên dòng không khớp số tiền ngoại tệ nhân tỷ giá thanh toán', {
        expected: computed.paidVnd,
        actual: params.lines[i]!.amount,
      });
    }
    inVoucherForeign.set(key, extraForeign.plus(money(computed.foreignAmount)));
    inVoucherBook.set(key, extraBook.plus(money(computed.bookVnd)));
    out.push(computed);
  }
  return out;
}
