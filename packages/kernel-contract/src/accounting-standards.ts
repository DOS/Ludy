// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards contracts (Refs #11253, #11290):
// canonical regimes (Vietnam TT133/TT99 alongside US GAAP, UK GAAP, IFRS for SMEs),
// Zod schemas, statement titles, and regime classification helpers.
// Purely additive: existing TT133/TT99 DB and tenant validators stay untouched until Slice 1 lands.
import { z } from 'zod';

export const VN_ACCOUNTING_REGIMES = ['tt133', 'tt99'] as const;
export type VnAccountingRegime = (typeof VN_ACCOUNTING_REGIMES)[number];

export const INTERNATIONAL_ACCOUNTING_REGIMES = ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const;
export type InternationalAccountingRegime = (typeof INTERNATIONAL_ACCOUNTING_REGIMES)[number];

export const ACCOUNTING_REGIMES = [...VN_ACCOUNTING_REGIMES, ...INTERNATIONAL_ACCOUNTING_REGIMES] as const;
export type AccountingRegime = (typeof ACCOUNTING_REGIMES)[number];

export const zVnAccountingRegime = z.enum(VN_ACCOUNTING_REGIMES);
export const zInternationalAccountingRegime = z.enum(INTERNATIONAL_ACCOUNTING_REGIMES);
export const zAccountingRegime = z.enum(ACCOUNTING_REGIMES);

export const zStatementTitles = z.object({
  balanceSheet: z.string().min(1),
  incomeStatement: z.string().min(1),
  cashFlow: z.string().min(1),
  trialBalance: z.string().min(1),
});
export type StatementTitles = z.infer<typeof zStatementTitles>;

export const zAccountingStandardMeta = z.object({
  regime: zAccountingRegime,
  displayLabel: z.string().min(1),
  shortLabel: z.string().min(1),
  isInternational: z.boolean(),
  chartVersion: z.string().regex(/^[0-9]{4}\.[0-9]+$/),
  defaultFiscalYearEndMonth: z.number().int().min(1).max(12),
  statementTitles: zStatementTitles,
});
export type AccountingStandardMeta = z.infer<typeof zAccountingStandardMeta>;

export const ACCOUNTING_STANDARD_META: Readonly<Record<AccountingRegime, AccountingStandardMeta>> = {
  tt133: {
    regime: 'tt133',
    displayLabel: 'Circular 133/2016/TT-BTC (Vietnam SME)',
    shortLabel: 'TT133',
    isInternational: false,
    chartVersion: '2026.1',
    defaultFiscalYearEndMonth: 12,
    statementTitles: {
      balanceSheet: 'Báo cáo tình hình tài chính (B01a-DNN)',
      incomeStatement: 'Báo cáo kết quả hoạt động kinh doanh (B02-DNN)',
      cashFlow: 'Báo cáo lưu chuyển tiền tệ (B03-DNN)',
      trialBalance: 'Bảng cân đối tài khoản',
    },
  },
  tt99: {
    regime: 'tt99',
    displayLabel: 'Circular 99/2025/TT-BTC (Vietnam Enterprise)',
    shortLabel: 'TT99',
    isInternational: false,
    chartVersion: '2026.1',
    defaultFiscalYearEndMonth: 12,
    statementTitles: {
      balanceSheet: 'Báo cáo tình hình tài chính (B01-DN)',
      incomeStatement: 'Báo cáo kết quả hoạt động kinh doanh (B02-DN)',
      cashFlow: 'Báo cáo lưu chuyển tiền tệ (B03-DN)',
      trialBalance: 'Bảng cân đối tài khoản',
    },
  },
  us_gaap: {
    regime: 'us_gaap',
    displayLabel: 'US GAAP',
    shortLabel: 'US GAAP',
    isInternational: true,
    chartVersion: '2026.1',
    defaultFiscalYearEndMonth: 12,
    statementTitles: {
      balanceSheet: 'Balance Sheet',
      incomeStatement: 'Income Statement',
      cashFlow: 'Statement of Cash Flows',
      trialBalance: 'Trial Balance',
    },
  },
  uk_gaap: {
    regime: 'uk_gaap',
    displayLabel: 'UK GAAP (FRS 102 / FRS 105)',
    shortLabel: 'UK GAAP',
    isInternational: true,
    chartVersion: '2026.1',
    defaultFiscalYearEndMonth: 3,
    statementTitles: {
      balanceSheet: 'Balance Sheet (Statement of Financial Position)',
      incomeStatement: 'Profit and Loss Account',
      cashFlow: 'Statement of Cash Flows',
      trialBalance: 'Trial Balance',
    },
  },
  ifrs_sme: {
    regime: 'ifrs_sme',
    displayLabel: 'IFRS for SMEs',
    shortLabel: 'IFRS for SMEs',
    isInternational: true,
    chartVersion: '2026.1',
    defaultFiscalYearEndMonth: 12,
    statementTitles: {
      balanceSheet: 'Statement of Financial Position',
      incomeStatement: 'Statement of Profit or Loss',
      cashFlow: 'Statement of Cash Flows',
      trialBalance: 'Trial Balance',
    },
  },
};

const INTERNATIONAL_REGIME_SET: ReadonlySet<string> = new Set(INTERNATIONAL_ACCOUNTING_REGIMES);
const VN_REGIME_SET: ReadonlySet<string> = new Set(VN_ACCOUNTING_REGIMES);
const ALL_REGIME_SET: ReadonlySet<string> = new Set(ACCOUNTING_REGIMES);

export function isInternationalRegime(regime: string): regime is InternationalAccountingRegime {
  return INTERNATIONAL_REGIME_SET.has(regime);
}

export function isVnAccountingRegime(regime: string): regime is VnAccountingRegime {
  return VN_REGIME_SET.has(regime);
}

export function isAccountingRegime(regime: string): regime is AccountingRegime {
  return ALL_REGIME_SET.has(regime);
}

export function getAccountingStandardMeta(regime: AccountingRegime): AccountingStandardMeta {
  return ACCOUNTING_STANDARD_META[regime];
}
