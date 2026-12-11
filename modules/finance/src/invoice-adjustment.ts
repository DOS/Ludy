// SPDX-License-Identifier: AGPL-3.0-only
// Read-only ND123 purchase discount & return adjustment original-document matcher (Wave 68d, Refs #8068).
// Strictly read-only: NEVER writes to any table or auto-posts journal entries.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { normalizeNumber, normalizeSeries } from '@ludy/l10n-vn';
import {
  buildRecommendedAdjustmentActionVi,
  type InvoiceAdjustmentMatchStatus,
} from './domain/invoice-adjustment-draft.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MATCH_CANDIDATE_LIMIT = 5;

const zInvoiceAdjustmentMatchInput = z.object({
  legalEntityId: zId.optional(),
  relatedSeries: z.string().trim().max(40).optional(),
  relatedNumber: z.string().trim().min(1).max(40),
  sellerTaxCode: z.string().trim().max(32).optional(),
  adjustmentKind: z.enum([
    'trade_discount',
    'return_decrease',
    'adjustment_decrease',
    'adjustment_increase',
    'replacement',
  ]),
  netSubtotal: z.string().trim().max(32).optional(),
  netVat: z.string().trim().max(32).optional(),
  netTotal: z.string().trim().max(32).optional(),
});

export interface InvoiceAdjustmentMatchCandidate {
  documentId: string;
  direction: 'purchase' | 'sale';
  invoiceSeries: string;
  invoiceNumber: string;
  invoiceDate: string;
  counterpartyName: string;
  totalAmount: string;
  status: 'posted' | 'voided';
}

export interface InvoiceAdjustmentMatchResult {
  matchStatus: InvoiceAdjustmentMatchStatus;
  candidates: InvoiceAdjustmentMatchCandidate[];
  recommendedActionVi: string;
}

export const financeInvoiceAdjustmentMatchQuery = defineQuery({
  name: 'finance.invoice.adjustment_match',
  access: ALL,
  input: zInvoiceAdjustmentMatchInput,
  handler: async (ctx, input): Promise<InvoiceAdjustmentMatchResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const trimmedNumber = input.relatedNumber.trim();
    const normNumber = normalizeNumber(trimmedNumber);
    const isAllDigits = /^\d+$/.test(normNumber);

    let query = ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_kernel.party as p', (join) =>
        join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'),
      )
      .leftJoin('ludy_finance.purchase_document_void as v', (join) =>
        join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'),
      )
      .select([
        'd.id',
        'd.direction',
        'd.invoice_series',
        'd.invoice_number',
        'd.invoice_date',
        'd.total',
        'p.name as party_name',
        'v.document_id as voided_document_id',
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', legalEntityId)
      .where(
        isAllDigits
          ? sql<boolean>`(d.invoice_number = ${trimmedNumber} OR d.invoice_number = ${normNumber} OR COALESCE(NULLIF(ltrim(trim(d.invoice_number), '0'), ''), '0') = ${normNumber})`
          : sql<boolean>`(d.invoice_number = ${trimmedNumber} OR upper(replace(trim(d.invoice_number), ' ', '')) = ${normNumber})`,
      );

    if (input.relatedSeries && input.relatedSeries.trim().length > 0) {
      const normSeries = normalizeSeries(input.relatedSeries);
      if (/^[0-9][CK]/.test(normSeries)) {
        const withoutTemplate = normSeries.slice(1);
        query = query.where(
          sql<boolean>`upper(replace(trim(d.invoice_series), ' ', '')) IN (${normSeries}, ${withoutTemplate})`,
        );
      } else {
        query = query.where(
          sql<boolean>`(upper(replace(trim(d.invoice_series), ' ', '')) = ${normSeries} OR (length(upper(replace(trim(d.invoice_series), ' ', ''))) = ${normSeries.length + 1} AND substr(upper(replace(trim(d.invoice_series), ' ', '')), 2) = ${normSeries}))`,
        );
      }
    }

    if (input.sellerTaxCode && input.sellerTaxCode.trim().length > 0) {
      const normTax = input.sellerTaxCode.trim().replace(/\s+/g, '');
      query = query.where('p.tax_code', '=', normTax);
    }

    const rows = await query
      .orderBy('d.invoice_date', 'desc')
      .orderBy('d.created_at', 'desc')
      .orderBy('d.id', 'desc')
      .limit(MATCH_CANDIDATE_LIMIT)
      .execute();

    const matchStatus: InvoiceAdjustmentMatchStatus =
      rows.length === 0 ? 'not_found' : rows.length === 1 ? 'matched' : 'ambiguous';

    const candidates: InvoiceAdjustmentMatchCandidate[] = rows.map((row) => ({
      documentId: row.id,
      direction: row.direction === 'sale' ? 'sale' : 'purchase',
      invoiceSeries: row.invoice_series,
      invoiceNumber: row.invoice_number,
      invoiceDate: row.invoice_date,
      counterpartyName: row.party_name ?? '',
      totalAmount: row.total,
      status: row.voided_document_id ? 'voided' : 'posted',
    }));

    return {
      matchStatus,
      candidates,
      recommendedActionVi: buildRecommendedAdjustmentActionVi(input.adjustmentKind, matchStatus),
    };
  },
});
