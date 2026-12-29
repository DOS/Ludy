// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic 5-line Vietnamese CFO Flash Report draft (#13401).
// - All monetary figures use decimal.js via @ludy/l10n-vn (zero JS float arithmetic).
// - Missing sources explicitly render "Chưa có dữ liệu" (never fabricates zero).
// - Draft-only: always requires human approval before sending (autoSent: false).
import { createHash } from 'node:crypto';
import { isInternationalRegime, type AccountingRegime } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { canonical } from './money.ts';
import { b02LinesFor } from './tt99-reports.ts';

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

export interface CfoFlashAccountPrefixes {
  readonly revenue: readonly string[];
  readonly deductions: readonly string[];
  readonly otherIncome: readonly string[];
  readonly expenses: readonly string[];
  readonly cash: readonly string[];
  readonly receivables: readonly string[];
  readonly payables: readonly string[];
}

function dedupePrefixes(raw: readonly string[]): string[] {
  const sorted = [...new Set(raw)].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  const out: string[] = [];
  for (const prefix of sorted) {
    if (!out.some((existing) => prefix.startsWith(existing))) {
      out.push(prefix);
    }
  }
  return out;
}

// Resolves pre-tax profit and balance-sheet prefixes from the entity's accounting regime.
// For VN regimes, expenses are derived from B02 report definitions up to pre-tax profit (codes 11/23/25/26/32
// on TT99, 11/22/24/32 on TT133), explicitly excluding intermediate WIP accounts (621/622/623/627) and CIT (821).
export function cfoFlashAccountPrefixes(regime: AccountingRegime): CfoFlashAccountPrefixes {
  if (isInternationalRegime(regime)) {
    return {
      revenue: [accountFor(regime, 'operating_revenue')],
      deductions: [accountFor(regime, 'sales_deductions')],
      otherIncome: [
        accountFor(regime, 'other_income'),
        accountFor(regime, 'finance_income'),
        accountFor(regime, 'fx_gain'),
      ],
      expenses: [
        accountFor(regime, 'cost_of_goods_sold'),
        accountFor(regime, 'selling_expense'),
        accountFor(regime, 'admin_expense'),
        accountFor(regime, 'operating_expense'),
        accountFor(regime, 'finance_expense'),
        accountFor(regime, 'fx_loss'),
        accountFor(regime, 'other_expense'),
      ],
      cash: [
        accountFor(regime, 'cash_on_hand'),
        accountFor(regime, 'bank_account'),
        accountFor(regime, 'cash_in_transit'),
      ],
      receivables: [accountFor(regime, 'accounts_receivable')],
      payables: [accountFor(regime, 'accounts_payable')],
    };
  }

  const b02 = b02LinesFor(regime);
  const expensePrefixes = dedupePrefixes(
    b02
      .filter((line) => line.code !== '51' && line.code !== '52')
      .flatMap((line) => line.rules ?? [])
      .filter((rule) => rule.take === 'netDebit')
      .flatMap((rule) => rule.prefixes),
  );
  const cash =
    regime === 'tt99'
      ? [
          accountFor(regime, 'cash_on_hand'),
          accountFor(regime, 'bank_account'),
          accountFor(regime, 'cash_in_transit'),
        ]
      : [accountFor(regime, 'cash_on_hand'), accountFor(regime, 'bank_account')];

  return {
    revenue: [accountFor(regime, 'operating_revenue'), '512'],
    deductions: ['521'],
    otherIncome: [accountFor(regime, 'finance_income'), accountFor(regime, 'other_income')],
    expenses: expensePrefixes,
    cash,
    receivables: [accountFor(regime, 'accounts_receivable')],
    payables: [accountFor(regime, 'accounts_payable')],
  };
}

export interface CfoFlashReportInput {
  readonly period: string;
  readonly legalEntityId: string;
  readonly currency?: string;
  readonly revenue: string | null;
  readonly estimatedProfit: string | null;
  readonly cashBalance: string | null;
  readonly receivables: string | null;
  readonly payables: string | null;
  readonly taxPayable: string | null;
  readonly crossAuditRiskBand: 'low_risk' | 'needs_review' | 'high_risk' | 'no_data' | null;
  readonly hardBlockers: number | null;
  readonly aiNote?: string | null;
}

export type CfoFlashFiveLines = readonly [string, string, string, string, string];

export interface CfoFlashReportDraft {
  readonly period: string;
  readonly legalEntityId: string;
  readonly currency: string;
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

// Formats a canonical decimal string with Vietnamese dot thousands separators and explicit currency code without JS floats.
export function formatMoneyDeterministic(raw: string, currency = 'VND'): string {
  const code = currency.trim().toUpperCase() || 'VND';
  const value = canonical(money(raw));
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const signed = negative ? `-${grouped}` : grouped;
  return fracPart ? `${signed},${fracPart} ${code}` : `${signed} ${code}`;
}

export function formatVndDeterministic(raw: string): string {
  return formatMoneyDeterministic(raw, 'VND');
}

function normMoneyOrNull(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  return canonical(money(trimmed));
}

function riskBandVi(band: 'low_risk' | 'needs_review' | 'high_risk' | 'no_data'): string {
  switch (band) {
    case 'low_risk':
      return 'rủi ro thấp';
    case 'needs_review':
      return 'cần rà soát';
    case 'high_risk':
      return 'rủi ro cao';
    case 'no_data':
      return 'chưa có dữ liệu';
  }
}

export function buildCfoFlashReport(input: CfoFlashReportInput): CfoFlashReportDraft {
  const currency = (input.currency ?? 'VND').trim().toUpperCase() || 'VND';
  const formatAmount = (raw: string) => formatMoneyDeterministic(raw, currency);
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

  const line1 = `1. Doanh thu kỳ ${input.period}: ${revenue !== null ? formatAmount(revenue) : CFO_FLASH_MISSING_DATA_TEXT}.`;
  const line2 = `2. Lợi nhuận ước tính: ${estimatedProfit !== null ? formatAmount(estimatedProfit) : CFO_FLASH_MISSING_DATA_TEXT}.`;
  const line3 = `3. Tiền mặt & ngân hàng: ${cashBalance !== null ? formatAmount(cashBalance) : CFO_FLASH_MISSING_DATA_TEXT}.`;

  let debtText: string;
  if (receivables === null && payables === null) {
    debtText = CFO_FLASH_MISSING_DATA_TEXT;
  } else {
    const arText = receivables !== null ? formatAmount(receivables) : CFO_FLASH_MISSING_DATA_TEXT;
    const apText = payables !== null ? formatAmount(payables) : CFO_FLASH_MISSING_DATA_TEXT;
    const netPart = netWorkingDebt !== null ? ` (ròng ${formatAmount(netWorkingDebt)})` : '';
    debtText = `Phải thu ${arText} / Phải trả ${apText}${netPart}`;
  }
  const line4 = `4. Công nợ: ${debtText}.`;

  const taxText = taxPayable !== null ? formatAmount(taxPayable) : CFO_FLASH_MISSING_DATA_TEXT;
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
        currency,
        lines,
        missingSources,
        normalizedAmounts,
      }),
    )
    .digest('hex');

  return {
    period: input.period,
    legalEntityId: input.legalEntityId,
    currency,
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
