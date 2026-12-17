// SPDX-License-Identifier: AGPL-3.0-only
import { defineQuery } from '@ludy/kernel-runtime';
import { type FinanceBooksHealthResult, zFinanceBooksHealthInput, type VatFilingPeriod } from '@ludy/kernel-contract';
import { resolveLegalEntity } from './legal-entity.ts';
import { reconcilePeriod } from './portal-list.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';
import { financeMonthClose } from './month-close.ts';
import { portalPeriods } from './domain/month-close.ts';
import type { MemberRole } from '@ludy/db';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
import { vietnamMonth } from '@ludy/kernel-contract';

export interface BooksHealthSignals {
  unmatchedBankLines: number;
  missingPurchaseInvoices: number;
  pendingProposals: number;
  taxRiskBlockers: number;
  monthCloseReadiness: number;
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
    score,
    band,
    items,
    priorityHint: {
      kind: 'deterministic',
      text,
      topKey,
    },
  };
}

export const financeBooksHealthSummary = defineQuery({
  name: 'finance.books_health.summary',
  input: zFinanceBooksHealthInput,
  access: ALL,
  handler: async (ctx, input): Promise<FinanceBooksHealthResult> => {
    const currentMonth = input.month || vietnamMonth();
    
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    // Get tax risk blockers
    const taxRisk = await financeTaxRiskAuditPeriod(ctx, { legalEntityId, month: currentMonth });
    const taxRiskBlockers = taxRisk.findings.filter((f: any) => f.hardBlocker).length;

    // Get month close and proposals/bank lines
    const monthClose = await financeMonthClose(ctx, { legalEntityId, month: currentMonth });
    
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

    // Get missing purchase invoices
    const orgRow = await ctx.trx.selectFrom('ludy_kernel.tenant').select('vat_filing_period').where('org_id', '=', ctx.orgId).executeTakeFirst();
    const kind = (orgRow?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
    const preference = portalPeriods(currentMonth, kind);
    const lists = await ctx.trx
      .selectFrom('ludy_finance.portal_invoice_list')
      .select('period')
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period', 'in', preference)
      .where('direction', '=', 'purchase')
      .where('status', '=', 'done')
      .where('removed_at', 'is', null)
      .execute();

    let missingPurchaseInvoices = 0;
    const purchasePeriod = preference.find((p) => lists.some((l) => l.period === p));
    if (purchasePeriod) {
      const { reconciliation } = await reconcilePeriod(ctx, purchasePeriod, legalEntityId, 'purchase');
      missingPurchaseInvoices = reconciliation.summary.missing;
    }

    const result = computeBooksHealth({
      unmatchedBankLines,
      missingPurchaseInvoices,
      pendingProposals,
      taxRiskBlockers,
      monthCloseReadiness,
    });
    
    result.month = currentMonth;
    result.legalEntityId = legalEntityId;
    return result;
  },
});
export const booksHealthQueries = [financeBooksHealthSummary];
