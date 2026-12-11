// SPDX-License-Identifier: AGPL-3.0-only
// Read-only query finance.tax.form_01_tndn for Circular 78/2014 & Circular 96/2015
// Form 01/TNDN (purchases without invoice / zero VAT, Wave 70d, Refs #8128).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { zForm01TndnInput, type Form01TndnInput } from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  FORM_01_TNDN_ROW_LIMIT,
  buildForm01TndnReport,
  type Form01TndnReport,
  type Form01TndnSourceRow,
} from './domain/form-01-tndn.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const financeForm01TndnQuery = defineQuery<Form01TndnInput, Form01TndnReport>({
  name: 'finance.tax.form_01_tndn',
  input: zForm01TndnInput,
  access: ALL,
  async handler(ctx: QueryContext, input: Form01TndnInput): Promise<Form01TndnReport> {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    const rawRows = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_kernel.party as p', (join) =>
        join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'),
      )
      .leftJoin('ludy_finance.purchase_line as l', (join) =>
        join.onRef('l.org_id', '=', 'd.org_id').onRef('l.document_id', '=', 'd.id'),
      )
      .select([
        'd.id as document_id',
        sql<string>`d.invoice_date::text`.as('purchase_date'),
        'd.total as doc_total',
        'p.name as seller_name',
        'p.address as seller_address',
        'p.tax_code as seller_tax_code',
        'l.line_no as line_no',
        'l.description as line_description',
        'l.quantity as line_quantity',
        'l.unit_price as line_unit_price',
        'l.amount as line_amount',
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', legalEntityId)
      .where('d.direction', '=', 'purchase')
      .where('d.invoice_date', '>=', input.from)
      .where('d.invoice_date', '<=', input.to)
      .where(sql<boolean>`(d.invoice_number IS NULL OR pg_catalog.btrim(d.invoice_number) = '')`)
      .where(sql<boolean>`COALESCE(d.vat_amount, 0) = 0`)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('ludy_finance.purchase_document_void as v')
              .select('v.document_id')
              .whereRef('v.org_id', '=', 'd.org_id')
              .whereRef('v.document_id', '=', 'd.id'),
          ),
        ),
      )
      .orderBy('d.invoice_date', 'asc')
      .orderBy('d.id', 'asc')
      .orderBy('l.line_no', 'asc')
      .limit(FORM_01_TNDN_ROW_LIMIT + 1)
      .execute();

    const truncated = rawRows.length > FORM_01_TNDN_ROW_LIMIT;
    const bounded = truncated ? rawRows.slice(0, FORM_01_TNDN_ROW_LIMIT) : rawRows;

    const sourceRows: Form01TndnSourceRow[] = bounded.map((row) => ({
      documentId: row.document_id,
      lineNo: row.line_no,
      purchaseDate: row.purchase_date.slice(0, 10),
      sellerName: row.seller_name ?? '',
      sellerAddress: row.seller_address,
      sellerTaxCode: row.seller_tax_code,
      description: row.line_no === null ? '' : (row.line_description ?? ''),
      quantity: row.line_no === null ? null : row.line_quantity,
      unitPrice: row.line_no === null ? null : row.line_unit_price,
      totalAmount: row.line_no === null ? row.doc_total : (row.line_amount ?? row.doc_total),
    }));

    return buildForm01TndnReport({
      legalEntityId,
      from: input.from,
      to: input.to,
      sourceRows,
      truncated,
    });
  },
});
