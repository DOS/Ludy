// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic 5-line Vietnamese CFO Flash Report draft (#13401).
// - All monetary figures use decimal.js via @ludy/l10n-vn (zero JS float arithmetic).
// - Missing sources explicitly render "Chưa có dữ liệu" (never fabricates zero).
// - Draft-only: always requires human approval before sending (autoSent: false).
import { createHash } from 'node:crypto';
import { money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

export const CFO_FLASH_MISSING_DATA_TEXT = 'Chưa có dữ liệu';

export const CFO_FLASH_SOURCES = [
  'revenue',
  'estimated_profit',
  'cash_balance',
  'receivables',
  'payables',
  'tax_payable',
  'cross_audit',
] as const;
export type CfoFlashSourceKey = (typeof CFO_FLASH_SOURCES)[number];

export interface CfoFlashReportInput {
  readonly period: string;
  readonly legalEntityId: string;
  readonly revenue: string | null;
  readonly estimatedProfit: string | null;
  readonly cashBalance: string | null;
  readonly receivables: string | null;
  readonly payables: string | null;
  readonly taxPayable: string | null;
  readonly crossAuditRiskBand: 'low_risk' | 'needs_review' | 'high_risk' | null;
  readonly hardBlockers: number | null;
  readonly aiNote?: string | null;
}

export type CfoFlashFiveLines = readonly [string, string, string, string, string];

export interface CfoFlashReportDraft {
  readonly period: string;
  readonly legalEntityId: string;
  readonly status: 'draft';
  readonly requiresHumanApproval: true;
  readonly autoSent: false;
  readonly lines: CfoFlashFiveLines;
  readonly text: string;
  readonly missingSources: readonly CfoFlashSourceKey[];
  readonly normalizedAmounts: {
    readonly revenue: string | null;
    readonly estimatedProfit: string | null;
    readonly cashBalance: string | null;
    readonly receivables: string | null;
    readonly payables: string | null;
    readonly netWorkingDebt: string | null;
    readonly taxPayable: string | null;
  };
  readonly aiNote: string | null;
  readonly payloadSha256: string;
}

// Formats a canonical decimal string with Vietnamese dot thousands separators without JS floats.
export function formatVndDeterministic(raw: string): string {
  const value = canonical(money(raw));
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const signed = negative ? `-${grouped}` : grouped;
  return fracPart ? `${signed},${fracPart} VND` : `${signed} VND`;
}

function normMoneyOrNull(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  return canonical(money(trimmed));
}

function riskBandVi(band: 'low_risk' | 'needs_review' | 'high_risk'): string {
  switch (band) {
    case 'low_risk':
      return 'rủi ro thấp';
    case 'needs_review':
      return 'cần rà soát';
    case 'high_risk':
      return 'rủi ro cao';
  }
}

export function buildCfoFlashReport(input: CfoFlashReportInput): CfoFlashReportDraft {
  const missingSources: CfoFlashSourceKey[] = [];

  const revenue = normMoneyOrNull(input.revenue);
  const estimatedProfit = normMoneyOrNull(input.estimatedProfit);
  const cashBalance = normMoneyOrNull(input.cashBalance);
  const receivables = normMoneyOrNull(input.receivables);
  const payables = normMoneyOrNull(input.payables);
  const taxPayable = normMoneyOrNull(input.taxPayable);

  if (revenue === null) missingSources.push('revenue');
  if (estimatedProfit === null) missingSources.push('estimated_profit');
  if (cashBalance === null) missingSources.push('cash_balance');
  if (receivables === null) missingSources.push('receivables');
  if (payables === null) missingSources.push('payables');
  if (taxPayable === null) missingSources.push('tax_payable');
  if (input.crossAuditRiskBand === null) missingSources.push('cross_audit');

  const netWorkingDebt =
    receivables !== null && payables !== null
      ? canonical(money(receivables).minus(money(payables)))
      : null;

  const line1 = `1. Doanh thu kỳ ${input.period}: ${revenue !== null ? formatVndDeterministic(revenue) : CFO_FLASH_MISSING_DATA_TEXT}.`;
  const line2 = `2. Lợi nhuận ước tính: ${estimatedProfit !== null ? formatVndDeterministic(estimatedProfit) : CFO_FLASH_MISSING_DATA_TEXT}.`;
  const line3 = `3. Tiền mặt & ngân hàng: ${cashBalance !== null ? formatVndDeterministic(cashBalance) : CFO_FLASH_MISSING_DATA_TEXT}.`;

  let debtText: string;
  if (receivables === null && payables === null) {
    debtText = CFO_FLASH_MISSING_DATA_TEXT;
  } else {
    const arText = receivables !== null ? formatVndDeterministic(receivables) : CFO_FLASH_MISSING_DATA_TEXT;
    const apText = payables !== null ? formatVndDeterministic(payables) : CFO_FLASH_MISSING_DATA_TEXT;
    const netPart = netWorkingDebt !== null ? ` (ròng ${formatVndDeterministic(netWorkingDebt)})` : '';
    debtText = `Phải thu ${arText} / Phải trả ${apText}${netPart}`;
  }
  const line4 = `4. Công nợ: ${debtText}.`;

  const taxText = taxPayable !== null ? formatVndDeterministic(taxPayable) : CFO_FLASH_MISSING_DATA_TEXT;
  const auditText =
    input.crossAuditRiskBand !== null
      ? `${riskBandVi(input.crossAuditRiskBand)}${input.hardBlockers !== null && input.hardBlockers > 0 ? ` (${input.hardBlockers} cảnh báo chặn)` : ''}`
      : CFO_FLASH_MISSING_DATA_TEXT;
  const line5 = `5. Thuế phải nộp & đối chiếu: ${taxText}; trạng thái ${auditText}.`;

  const lines: CfoFlashFiveLines = [line1, line2, line3, line4, line5];
  const text = lines.join('\n');
  const aiNote = input.aiNote?.trim() ? input.aiNote.trim() : null;

  const normalizedAmounts = {
    revenue,
    estimatedProfit,
    cashBalance,
    receivables,
    payables,
    netWorkingDebt,
    taxPayable,
  };

  const payloadSha256 = createHash('sha256')
    .update(
      JSON.stringify({
        period: input.period,
        legalEntityId: input.legalEntityId.toLowerCase(),
        lines,
        missingSources,
        normalizedAmounts,
      }),
    )
    .digest('hex');

  return {
    period: input.period,
    legalEntityId: input.legalEntityId,
    status: 'draft',
    requiresHumanApproval: true,
    autoSent: false,
    lines,
    text,
    missingSources,
    normalizedAmounts,
    aiNote,
    payloadSha256,
  };
}
