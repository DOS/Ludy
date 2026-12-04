// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic read-only supplier summary for pre-meeting briefs (#6298):
// returns unpaid payable count, decimal-string totals grouped by currency, oldest unpaid bill date,
// and up to 3 most recent non-voided purchase bills under the caller's own RLS and whole-org legal-entity scope.
// No bank account numbers, no model call, and no writes.
import { sql } from 'kysely';
import {
  BRIEF_BILLS_MAX,
  BRIEF_PAYABLE_CURRENCIES_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  zBriefSupplierSummaryInput,
  zBriefSupplierSummaryOutput,
  type BriefSupplierSummaryOutput,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { canonical } from './domain/money.ts';
import { latestRevision } from './source-entry.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface RecentBillRow {
  id: string;
  invoice_number: string;
  invoice_date: string;
  currency: string;
  total: string;
  paid: boolean;
}

interface PayableCurrencyRow {
  currency: string;
  total: string;
  cnt: number;
  oldest_date: string;
}

const IS_PAID_SQL = sql<boolean>`(
  EXISTS (
    SELECT 1
      FROM ludy_finance.supplier_payment sp
     WHERE sp.org_id = d.org_id
       AND sp.purchase_document_id = d.id
       AND sp.status = 'paid'
  )
  OR EXISTS (
    SELECT 1
      FROM ludy_finance.cash_voucher cv
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(cv.fx_settlements) AS elem
     WHERE cv.org_id = d.org_id
       AND cv.fx_settlements IS NOT NULL
       AND pg_catalog.lower(elem ->> 'documentId') = d.id::text
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_finance.journal_entry e
          WHERE e.org_id = cv.org_id
            AND e.source_type = ${VOUCHER_SOURCE}
            AND e.source_id = cv.id
            AND e.reverses_entry_id IS NULL
            AND ${latestRevision('e')}
            AND EXISTS (
              SELECT 1
                FROM ludy_finance.journal_entry r
               WHERE r.org_id = e.org_id
                 AND r.reverses_entry_id = e.id
            )
       )
  )
)`;

export const supplierBriefSummaryQuery = defineQuery({
  name: 'finance.supplier.brief_summary',
  input: zBriefSupplierSummaryInput,
  access: STAFF,
  handler: async (ctx, input): Promise<BriefSupplierSummaryOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được tóm tắt nhà cung cấp');
    }
    const { rows: scope } = await sql<{ whole: boolean }>`
      SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) {
      throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Bạn chỉ xem được một phần sổ sách nên chưa đọc được tóm tắt nhà cung cấp');
    }

    const { rows: partyRows } = await sql<{ kept: string }>`
      SELECT COALESCE(a.duplicate_of, a.id)::text AS kept
        FROM ludy_kernel.party a
       WHERE a.org_id = ${ctx.orgId}::uuid
         AND a.id = ${input.partyId}::uuid`.execute(ctx.trx);
    const keptId = partyRows[0]?.kept;
    if (!keptId) {
      return zBriefSupplierSummaryOutput.parse({ supplier: null });
    }

    const partyGroup = sql<boolean>`d.party_id IN (
      SELECT x.id
        FROM ludy_kernel.party x
       WHERE x.org_id = d.org_id
         AND (x.id = ${keptId}::uuid OR x.duplicate_of = ${keptId}::uuid)
    )`;
    const notVoided = sql<boolean>`NOT EXISTS (
      SELECT 1
        FROM ludy_finance.purchase_document_void v
       WHERE v.org_id = d.org_id
         AND v.document_id = d.id
    )`;
    const effectiveCurrency = sql`CASE WHEN pg_catalog.upper(pg_catalog.btrim(d.currency)) <> 'VND' AND d.foreign_total IS NOT NULL AND d.foreign_total > 0 THEN pg_catalog.upper(pg_catalog.btrim(d.currency)) ELSE 'VND' END`;
    const effectiveAmount = sql`CASE WHEN pg_catalog.upper(pg_catalog.btrim(d.currency)) <> 'VND' AND d.foreign_total IS NOT NULL AND d.foreign_total > 0 THEN d.foreign_total ELSE d.total END`;

    const { rows: recentRows } = await sql<RecentBillRow>`
      SELECT d.id::text AS id,
             coalesce(d.invoice_number, '') AS invoice_number,
             d.invoice_date::text AS invoice_date,
             (${effectiveCurrency}) AS currency,
             (${effectiveAmount})::text AS total,
             (d.total <= 0 OR ${IS_PAID_SQL}) AS paid
        FROM ludy_finance.purchase_document d
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.direction = 'purchase'
         AND d.total >= 0
         AND ${partyGroup}
         AND ${notVoided}
       ORDER BY d.invoice_date DESC, d.created_at DESC, d.id DESC
       LIMIT ${BRIEF_BILLS_MAX}`.execute(ctx.trx);

    if (recentRows.length === 0) {
      return zBriefSupplierSummaryOutput.parse({ supplier: null });
    }

    const { rows: payableRows } = await sql<PayableCurrencyRow>`
      SELECT (${effectiveCurrency}) AS currency,
             pg_catalog.sum(${effectiveAmount})::text AS total,
             pg_catalog.count(*)::int AS cnt,
             pg_catalog.min(d.invoice_date)::text AS oldest_date
        FROM ludy_finance.purchase_document d
       WHERE d.org_id = ${ctx.orgId}::uuid
         AND d.direction = 'purchase'
         AND d.total > 0
         AND ${partyGroup}
         AND ${notVoided}
         AND NOT ${IS_PAID_SQL}
       GROUP BY (${effectiveCurrency})
       ORDER BY CASE WHEN (${effectiveCurrency}) = 'VND' THEN 0 ELSE 1 END, (${effectiveCurrency}) ASC`.execute(ctx.trx);

    let payableCount = 0;
    let oldestPayableDate: string | null = null;
    for (const row of payableRows) {
      payableCount += row.cnt;
      if (row.oldest_date && (oldestPayableDate === null || row.oldest_date < oldestPayableDate)) {
        oldestPayableDate = row.oldest_date;
      }
    }

    const omittedCurrencyCount = Math.max(0, payableRows.length - BRIEF_PAYABLE_CURRENCIES_MAX);

    return zBriefSupplierSummaryOutput.parse({
      supplier: {
        partyId: input.partyId,
        payableCount,
        payableTotals: payableRows.slice(0, BRIEF_PAYABLE_CURRENCIES_MAX).map((row) => ({
          currency: row.currency,
          amount: canonical(money(row.total)),
        })),
        omittedCurrencyCount,
        oldestPayableDate,
        recentBills: recentRows.map((row) => ({
          id: row.id,
          number: row.invoice_number.slice(0, 100),
          date: row.invoice_date,
          total: canonical(money(row.total)),
          currency: row.currency,
          paid: row.paid === true,
        })),
      },
    });
  },
});
