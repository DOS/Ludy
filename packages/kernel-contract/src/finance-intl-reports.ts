// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for International Financial Statements (US GAAP, UK GAAP, IFRS for SMEs; Refs #11595, #11253).
import { z } from 'zod';
import { zInternationalAccountingRegime } from './accounting-standards.ts';

const zIntlMoney = z.string().regex(/^-?\d{1,16}(\.\d{1,8})?$/, 'decimal string');
const zIntlCurrency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code');

export const zIntlBilingualLabel = z.object({
  en: z.string(),
  vi: z.string(),
});
export type IntlBilingualLabel = z.infer<typeof zIntlBilingualLabel>;

export const zIntlReportLineOut = z.object({
  key: z.string(),
  labelEn: z.string(),
  labelVi: z.string(),
  amount: zIntlMoney,
  contra: z.boolean().optional(),
  total: z.boolean().optional(),
  accountCodes: z.array(z.string()).optional(),
});
export type IntlReportLineOut = z.infer<typeof zIntlReportLineOut>;

export const zIntlReportSectionOut = z.object({
  key: z.string(),
  labelEn: z.string(),
  labelVi: z.string(),
  lines: z.array(zIntlReportLineOut),
  total: zIntlMoney,
});
export type IntlReportSectionOut = z.infer<typeof zIntlReportSectionOut>;

export const zIntlUnmappedRowOut = z.object({
  accountCode: z.string(),
  accountName: z.string().nullable(),
  partyName: z.string().nullable(),
  amount: zIntlMoney,
});
export type IntlUnmappedRowOut = z.infer<typeof zIntlUnmappedRowOut>;

export const zInternationalBalanceSheetOut = z.object({
  regime: zInternationalAccountingRegime,
  titleEn: z.string(),
  titleVi: z.string(),
  currency: zIntlCurrency,
  currentAssets: zIntlReportSectionOut,
  nonCurrentAssets: zIntlReportSectionOut,
  totalAssets: zIntlMoney,
  currentLiabilities: zIntlReportSectionOut,
  nonCurrentLiabilities: zIntlReportSectionOut,
  totalLiabilities: zIntlMoney,
  equity: zIntlReportSectionOut,
  totalEquity: zIntlMoney,
  totalLiabilitiesAndEquity: zIntlMoney,
  balanced: z.boolean(),
  diff: zIntlMoney,
  unmapped: z.array(zIntlUnmappedRowOut),
  totalLabels: z.object({
    totalAssets: zIntlBilingualLabel,
    totalLiabilities: zIntlBilingualLabel,
    totalEquity: zIntlBilingualLabel,
    totalLiabilitiesAndEquity: zIntlBilingualLabel,
  }),
});
export type InternationalBalanceSheetOut = z.infer<typeof zInternationalBalanceSheetOut>;

export const zInternationalIncomeStatementOut = z.object({
  regime: zInternationalAccountingRegime,
  titleEn: z.string(),
  titleVi: z.string(),
  currency: zIntlCurrency,
  lines: z.array(zIntlReportLineOut),
  revenue: zIntlMoney,
  salesDeductions: zIntlMoney,
  netRevenue: zIntlMoney,
  costOfGoodsSold: zIntlMoney,
  grossProfit: zIntlMoney,
  sellingExpense: zIntlMoney,
  adminExpense: zIntlMoney,
  otherOperatingExpense: zIntlMoney,
  totalOperatingExpenses: zIntlMoney,
  operatingIncome: zIntlMoney,
  financeIncome: zIntlMoney,
  fxGain: zIntlMoney,
  financeExpense: zIntlMoney,
  fxLoss: zIntlMoney,
  netFinanceAndFx: zIntlMoney,
  otherIncome: zIntlMoney,
  otherExpense: zIntlMoney,
  netOtherIncome: zIntlMoney,
  profitBeforeTax: zIntlMoney,
  incomeTaxExpense: zIntlMoney,
  netIncome: zIntlMoney,
  unmapped: z.array(zIntlUnmappedRowOut),
});
export type InternationalIncomeStatementOut = z.infer<typeof zInternationalIncomeStatementOut>;

export const zInternationalCashFlowDirectOut = z.object({
  regime: zInternationalAccountingRegime,
  method: z.literal('direct'),
  titleEn: z.string(),
  titleVi: z.string(),
  currency: zIntlCurrency,
  operating: zIntlReportSectionOut,
  investing: zIntlReportSectionOut,
  financing: zIntlReportSectionOut,
  fxEffectOnCash: zIntlMoney,
  netChangeBeforeFx: zIntlMoney,
  netChangeInCash: zIntlMoney,
  openingCash: zIntlMoney,
  closingCash: zIntlMoney,
  actualClosingCash: zIntlMoney,
  balanced: z.boolean(),
  diff: zIntlMoney,
  summaryLines: z.array(zIntlReportLineOut),
});
export type InternationalCashFlowDirectOut = z.infer<typeof zInternationalCashFlowDirectOut>;

export const zInternationalStatementsPayload = z.object({
  regime: zInternationalAccountingRegime,
  currency: zIntlCurrency,
  balanceSheet: zInternationalBalanceSheetOut,
  incomeStatement: zInternationalIncomeStatementOut,
  cashFlow: zInternationalCashFlowDirectOut.optional(),
});
export type InternationalStatementsPayload = z.infer<typeof zInternationalStatementsPayload>;
