// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'kysely';
import { defineQuery } from '@ludy/kernel-runtime';
import { type FinanceBooksHealthResult, vietnamMonth, vietnamToday, zFinanceBooksHealthInput } from '@ludy/kernel-contract';
import { resolveLegalEntity } from './legal-entity.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';
import { financeMonthClose } from './month-close.ts';
import { readSharedPeriodReads } from './period-shared.ts';
import type { MemberRole } from '@ludy/db';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export interface BooksHealthSignals {
  unmatchedBankLines: number;
  missingPurchaseInvoices: number;
  pendingProposals: number;
  taxRiskBlockers: number;
  monthCloseReadiness: number;
  receivedPendingReview?: number;
  overdueCount?: number;
}

export function computeBooksHealth(signals: BooksHealthSignals, locale: 'en' | 'vi' = 'vi'): FinanceBooksHealthResult {
  let score = 100;
  const items: FinanceBooksHealthResult['items'] = [];

  // Define weights
  const weights = {
    unmatched_bank_lines: 20,
    missing_purchase_invoices: 30,
    pending_proposals: 10,
    tax_risk_blockers: 20,
    month_close_readiness: 20,
  };

  function add(key: FinanceBooksHealthResult['items'][0]['key'], count: number, maxWeight: number) {
    let weightDeducted = 0;
    let severity: 'ok' | 'warning' | 'critical' = 'ok';
    if (count > 0) {
      // Linear or just full deduction? Let's do simple deduction:
      // We deduct maxWeight if > 0. Or maybe proportion?
      // "deterministic scoring helper ... clear weights (total 100, clamped 0..100)"
      // For simplicity, let's deduct full weight if count > 0.
      weightDeducted = maxWeight;
      severity = count > 5 ? 'critical' : 'warning';
      score -= weightDeducted;
    }
    items.push({
      key,
      count,
      amountVnd: null,
      severity,
      weightDeducted,
    });
  }

  add('missing_purchase_invoices', signals.missingPurchaseInvoices, weights.missing_purchase_invoices);
  add('unmatched_bank_lines', signals.unmatchedBankLines, weights.unmatched_bank_lines);
  add('tax_risk_blockers', signals.taxRiskBlockers, weights.tax_risk_blockers);
  add('month_close_readiness', signals.monthCloseReadiness, weights.month_close_readiness);
  add('pending_proposals', signals.pendingProposals, weights.pending_proposals);

  score = Math.max(0, Math.min(100, score));
  let band: 'healthy' | 'attention' | 'critical' = 'healthy';
  if (score < 60) band = 'critical';
  else if (score < 85) band = 'attention';

  let topKey: string | null = null;
  let maxDed = 0;
  for (const item of items) {
    if (item.weightDeducted > maxDed) {
      maxDed = item.weightDeducted;
      topKey = item.key;
    }
  }

  let text = locale === 'en' ? 'All indicators are healthy.' : 'Mọi chỉ số đều tốt.';
  if (topKey === 'missing_purchase_invoices') text = locale === 'en' ? 'Prioritize adding missing purchase invoices.' : 'Cần ưu tiên bổ sung hóa đơn đầu vào.';
  else if (topKey === 'unmatched_bank_lines') text = locale === 'en' ? 'Prioritize matching bank statements.' : 'Cần ưu tiên khớp sổ phụ ngân hàng.';
  else if (topKey === 'tax_risk_blockers') text = locale === 'en' ? 'Prioritize resolving tax risks.' : 'Cần giải quyết rủi ro thuế.';
  else if (topKey === 'month_close_readiness') text = locale === 'en' ? 'Prioritize completing month-close steps.' : 'Cần hoàn thành các bước khóa sổ.';
  else if (topKey === 'pending_proposals') text = locale === 'en' ? 'Prioritize reviewing pending proposals.' : 'Cần duyệt các đề xuất đang chờ.';

  return {
    month: '',
    legalEntityId: '',
    purchasePeriod: null,
    score,
    band,
    items,
    priorityHint: {
      kind: 'deterministic',
      text,
      topKey,
    },
    receivedPendingReview: signals.receivedPendingReview ?? 0,
    overdueCount: signals.overdueCount ?? 0,
  };
}

export const financeBooksHealthSummary = defineQuery({
  name: 'finance.books_health.summary',
  input: zFinanceBooksHealthInput,
  access: ALL,
  handler: async (ctx, input): Promise<FinanceBooksHealthResult> => {
    const currentMonth = input.month || vietnamMonth();
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    // Read shared period data once (portal reconciliation, bank checks, open bank lines, cash, advances)
    // and reuse across tax-risk-audit, month-close, and books-health scoring (#9672).
    const shared = await readSharedPeriodReads(ctx, legalEntityId, currentMonth);

    // Get tax risk blockers
    const taxRisk = await financeTaxRiskAuditPeriod(ctx, { legalEntityId, month: currentMonth }, shared);
    const taxRiskBlockers = taxRisk.findings.filter((f) => f.hardBlocker).length;

    // Get month close and proposals/bank lines
    const monthClose = await financeMonthClose(ctx, { legalEntityId, month: currentMonth }, shared);

    let pendingProposals = 0;
    let unmatchedBankLines = 0;
    let monthCloseReadiness = 0;

    for (const item of monthClose.items) {
      if (item.key === 'proposals') pendingProposals = item.count;
      else if (item.key === 'bank') unmatchedBankLines = item.count;
      else if (item.key !== 'invoices') {
        if (item.count > 0) monthCloseReadiness += 1;
      }
    }

    // Missing + amount-mismatch purchase invoices from the shared portal check (consistent with month-close & tax-risk-audit)
    const purchaseSummary = shared.portalCheck.purchase;
    const purchasePeriod = purchaseSummary?.period ?? null;
    const missingPurchaseInvoices = purchaseSummary
      ? purchaseSummary.missing + purchaseSummary.amountMismatch
      : 0;

    // Active missing-document request counts (Wave 6A-1; Refs #10430): strictly scoped by org_id + legal_entity_id.
    const today = vietnamToday();
    const { rows: docReqRows } = await sql<{ received_pending_review: string; overdue_count: string }>`
      SELECT
        COALESCE((
          SELECT pg_catalog.count(*)
          FROM ludy_finance.document_request_item i
          JOIN ludy_finance.document_request r
            ON r.org_id = i.org_id AND r.id = i.request_id
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.legal_entity_id = ${legalEntityId}::uuid
            AND r.status IN ('draft', 'sent', 'partially_received')
            AND i.status IN ('pending', 'received')
            AND (pg_catalog.cardinality(i.received_file_ids) > 0 OR pg_catalog.cardinality(r.general_file_ids) > 0)
        ), 0)::text AS received_pending_review,
        COALESCE((
          SELECT pg_catalog.count(*)
          FROM ludy_finance.document_request r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.legal_entity_id = ${legalEntityId}::uuid
            AND r.status IN ('draft', 'sent', 'partially_received')
            AND r.due_date < ${today}::date
        ), 0)::text AS overdue_count
    `.execute(ctx.trx);
    const receivedPendingReview = Number.parseInt(docReqRows[0]?.received_pending_review ?? '0', 10) || 0;
    const overdueCount = Number.parseInt(docReqRows[0]?.overdue_count ?? '0', 10) || 0;

    const result = computeBooksHealth({
      unmatchedBankLines,
      missingPurchaseInvoices,
      pendingProposals,
      taxRiskBlockers,
      monthCloseReadiness,
      receivedPendingReview,
      overdueCount,
    });

    result.month = currentMonth;
    result.legalEntityId = legalEntityId;
    result.purchasePeriod = purchasePeriod;
    return result;
  },
});
export const booksHealthQueries = [financeBooksHealthSummary];
