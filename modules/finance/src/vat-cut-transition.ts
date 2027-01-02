// SPDX-License-Identifier: AGPL-3.0-only
// The reads behind the VAT-cut transition screening (#14427): sales invoices of one legal entity around the end of the 8% rate, under the caller's RLS. At most one aggregate, one bounded list
// of invoices with their sale and delivery dates, and one batch of payment and document lookups; no read per invoice. The rules are in domain/vat-cut-transition.ts.
import { sql } from 'kysely';
import { ORDER_SOURCE_KIND } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import type { MonthBounds } from './domain/month-close.ts';
import {
  VAT_CUT_LATE_FROM_DAY,
  findVatCutSpike,
  needsVatCutEvidence,
  vatCutBaselineMonths,
  vatCutDateAcross,
  vatCutGroup,
  vatCutWindow,
  type VatCutInvoiceInput,
  type VatCutSpike,
  type VatCutTransitionFacts,
} from './domain/vat-cut-transition.ts';
import { settledFxAmountsByDocument } from './fx-settlement.ts';
import { namedReceiptsByDocument } from './named-receipts.ts';
import type { VatReport } from './vat.ts';

// The invoices one read takes, the largest first, and how many of them are looked up for payments and documents.
export const VAT_CUT_SCAN_LIMIT = 5_000;
export const VAT_CUT_EVIDENCE_LIMIT = 500;

async function readSpike(ctx: QueryContext, entity: string, endDate: string): Promise<VatCutSpike | null> {
  const from = `${vatCutBaselineMonths(endDate)[0]}-01`;
  const late = sql`pg_catalog.date_part('day', d.invoice_date) >= ${VAT_CUT_LATE_FROM_DAY}`;
  const { rows } = await sql<{ month: string; month_count: string; late_count: string; late_value: string }>`
    SELECT
      pg_catalog.to_char(d.invoice_date, 'YYYY-MM') AS month,
      pg_catalog.count(*)::text AS month_count,
      (pg_catalog.count(*) FILTER (WHERE ${late}))::text AS late_count,
      COALESCE(pg_catalog.sum(d.subtotal) FILTER (WHERE ${late}), 0)::text AS late_value
    FROM ludy_finance.purchase_document d
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND d.legal_entity_id = ${entity}::uuid
      AND d.direction = 'sale'
      AND d.correction_kind IS NULL
      AND d.invoice_date >= ${from}::date
      AND d.invoice_date <= ${endDate}::date
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document_void v
        WHERE v.org_id = d.org_id AND v.document_id = d.id
      )
    GROUP BY 1`.execute(ctx.trx);
  return findVatCutSpike(
    rows.map((r) => ({ month: r.month, monthCount: Number(r.month_count), lateCount: Number(r.late_count), lateValue: r.late_value })),
    endDate,
  );
}

// The month's own sales invoices by invoice date (the VAT working goes by sale date, which is what a timing check compares with). A correction is dated after its sale by nature, so it is left out.
// The draft is matched to the invoice as in vat.ts: same entity, symbol and number without leading zeros, the earliest issued. A delivery is the stock move of a billed order line, unless undone.
async function readInvoices(ctx: QueryContext, entity: string, b: MonthBounds): Promise<VatCutInvoiceInput[]> {
  const { rows } = await sql<{
    id: string;
    invoice_series: string;
    invoice_number: string;
    invoice_date: string;
    counterparty: string | null;
    total: string;
    sale_date: string | null;
    first_delivery: string | null;
    last_delivery: string | null;
  }>`
    WITH docs AS MATERIALIZED (
      SELECT d.org_id, d.id, d.legal_entity_id, d.party_id, d.invoice_series, d.invoice_number, d.invoice_date, d.total
      FROM ludy_finance.purchase_document d
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.legal_entity_id = ${entity}::uuid
        AND d.direction = 'sale'
        AND d.correction_kind IS NULL
        AND d.total > 0
        AND d.invoice_date >= ${b.from}::date
        AND d.invoice_date <= ${b.last}::date
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = d.org_id AND v.document_id = d.id
        )
      ORDER BY d.total DESC, d.id
      LIMIT ${VAT_CUT_SCAN_LIMIT + 1}
    )
    SELECT
      d.id::text AS id,
      d.invoice_series,
      d.invoice_number,
      d.invoice_date::text AS invoice_date,
      p.name AS counterparty,
      d.total::text AS total,
      sd.sale_date::text AS sale_date,
      dl.first_delivery::text AS first_delivery,
      dl.last_delivery::text AS last_delivery
    FROM docs d
    LEFT JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
    LEFT JOIN LATERAL (
      SELECT e.sale_date
      FROM ludy_finance.einvoice_draft e
      JOIN ludy_finance.einvoice_series es ON es.org_id = e.org_id AND es.id = e.series_id
      WHERE e.org_id = d.org_id
        AND e.legal_entity_id = d.legal_entity_id
        AND e.state = 'issued'
        AND es.symbol = d.invoice_series
        AND CASE WHEN pg_catalog.btrim(e.issued_number) ~ '^[0-9]+$' THEN pg_catalog.regexp_replace(pg_catalog.btrim(e.issued_number), '^0+(?=[0-9])', '') ELSE pg_catalog.upper(pg_catalog.btrim(e.issued_number)) END = d.invoice_number
      ORDER BY e.issued_at, e.id
      LIMIT 1
    ) sd ON true
    LEFT JOIN LATERAL (
      SELECT pg_catalog.min(m.move_date) AS first_delivery, pg_catalog.max(m.move_date) AS last_delivery
      FROM ludy_finance.purchase_line l
      JOIN ludy_finance.stock_move m
        ON m.org_id = l.org_id
       AND m.legal_entity_id = d.legal_entity_id
       AND m.source_type = 'crm_order_line'
       AND m.crm_order_id = l.source_id
       AND m.crm_order_line_no = l.source_line_no
      WHERE l.org_id = d.org_id
        AND l.document_id = d.id
        AND l.source_kind = ${ORDER_SOURCE_KIND}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move r
          WHERE r.org_id = m.org_id AND r.reverses_move_id = m.id
        )
    ) dl ON true
    ORDER BY d.total DESC, d.id`.execute(ctx.trx);
  return rows.map((r) => ({
    id: r.id,
    series: r.invoice_series,
    number: r.invoice_number,
    invoiceDate: r.invoice_date,
    counterparty: r.counterparty,
    total: r.total,
    saleDate: r.sale_date,
    firstDelivery: r.first_delivery,
    lastDelivery: r.last_delivery,
  }));
}

// The invoices that have a receipt naming them, a settlement in foreign currency, goods taken out of stock for one of their lines, or a file linked to them (routed from the intake, or received
// on a document request matched to the invoice, as the supplier scan reads it).
async function documentsWithEvidence(ctx: QueryContext, entity: string, ids: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  if (ids.length === 0) return found;
  const receipts = await namedReceiptsByDocument(ctx, ids);
  for (const [id, amount] of receipts) if (amount.greaterThan(0)) found.add(id.toLowerCase());
  const foreign = await settledFxAmountsByDocument(ctx, [...ids]);
  for (const [id, settled] of foreign) if (money(settled.settledBookVnd).greaterThan(0)) found.add(id.toLowerCase());
  const { rows } = await sql<{ id: string }>`
    SELECT DISTINCT i.routed_entity_id::text AS id
    FROM ludy_finance.intake_item i
    WHERE i.org_id = ${ctx.orgId}::uuid
      AND i.legal_entity_id = ${entity}::uuid
      AND i.status IN ('approved', 'routed')
      AND i.target_kind = 'supporting_doc'
      AND i.routed_entity_id = ANY(${sql.val([...ids])}::uuid[])
    UNION
    SELECT q.matched_document_id::text
    FROM ludy_finance.document_request_item q
    WHERE q.org_id = ${ctx.orgId}::uuid
      AND q.legal_entity_id = ${entity}::uuid
      AND q.matched_document_id = ANY(${sql.val([...ids])}::uuid[])
      AND pg_catalog.cardinality(q.received_file_ids) > 0
    UNION
    SELECT m.document_id::text
    FROM ludy_finance.stock_move m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.legal_entity_id = ${entity}::uuid
      AND m.source_type = 'document_line'
      AND m.quantity < 0
      AND m.document_id = ANY(${sql.val([...ids])}::uuid[])
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.stock_move r
        WHERE r.org_id = m.org_id AND r.reverses_move_id = m.id
      )`.execute(ctx.trx);
  for (const r of rows) found.add(r.id.toLowerCase());
  return found;
}

/** The facts of the screening for one month, or null for a month before the last one of the rate. `vat` is the month's VAT working, already read by the audit. */
export async function readVatCutTransition(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  vat: Pick<VatReport, 'output' | 'supplementary'>,
): Promise<VatCutTransitionFacts | null> {
  const window = vatCutWindow(b.month);
  if (!window) return null;
  const { endDate, stage } = window;

  // The VAT working already judges each 8% line on the day that counts: the sale date, or the original's date for a correction that keeps the original's rate.
  const rateAfterEnd = vatCutGroup(
    'vat_cut_rate_after_end',
    [...vat.output.documents, ...vat.supplementary.documents]
      .filter((d) => d.issueDate > endDate && d.warnings.includes('reduced_rate_outside_period'))
      .map((d) => ({ id: d.id, series: d.series, number: d.number, invoiceDate: d.issueDate, counterparty: d.partyName, total: d.total })),
  );
  if (stage === 'later') {
    return { window, spike: null, rateAfterEnd, timing: vatCutGroup('vat_cut_timing_mismatch', []), missingEvidence: vatCutGroup('vat_cut_missing_evidence', []), truncated: false };
  }

  const spike = stage === 'before' ? await readSpike(ctx, entity, endDate) : null;
  const scanned = await readInvoices(ctx, entity, b);
  const invoices = scanned.slice(0, VAT_CUT_SCAN_LIMIT);

  // The end of the reduction does not touch an invoice of the last month with no reduced line. One dated after it is checked at any rate: a sale made before the end may have been billed at 10%.
  const notReduced = new Set(
    [...vat.output.documents, ...vat.supplementary.documents]
      .filter((d) => d.issueDate <= endDate && !d.rates.some((r) => r.rate === '8' || r.rate === 'other'))
      .map((d) => d.id.toLowerCase()),
  );
  const timing = invoices.flatMap((i) => {
    if (notReduced.has(i.id.toLowerCase())) return [];
    const relatedDate = vatCutDateAcross(i, endDate);
    return relatedDate === null ? [] : [{ ...i, relatedDate }];
  });

  // A recorded delivery is a supporting document of its own, so only the others are looked up.
  const open = invoices.filter((i) => i.firstDelivery === null && needsVatCutEvidence(i, endDate));
  const asked = open.slice(0, VAT_CUT_EVIDENCE_LIMIT);
  const evidenced = await documentsWithEvidence(ctx, entity, asked.map((i) => i.id));

  return {
    window,
    spike,
    rateAfterEnd,
    timing: vatCutGroup('vat_cut_timing_mismatch', timing),
    missingEvidence: vatCutGroup('vat_cut_missing_evidence', asked.filter((i) => !evidenced.has(i.id.toLowerCase()))),
    truncated: scanned.length > VAT_CUT_SCAN_LIMIT || open.length > VAT_CUT_EVIDENCE_LIMIT,
  };
}
