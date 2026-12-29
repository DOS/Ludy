// SPDX-License-Identifier: AGPL-3.0-only
// Shared oRPC contracts for Wave 39-3 close intelligence (Refs #13831):
// - Tax/GL & MoM/YoY variance explanation memo (with optional metered AI prose draft & fallback)
// - Multi-period (3-6 month) cashflow & tax trend alerts
// - Human-approved Email & Zalo monthly close executive summary draft composer (never auto-sends)
// All monetary amounts travel strictly as decimal strings (never JS floats).
import { z } from 'zod';
import { zCloseMonth } from './finance-month-close.ts';
import { zId } from './schemas.ts';

const zNullableMoney = z.string().regex(/^-?\d+(\.\d+)?$/).nullable();
const zSha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const VARIANCE_MEMO_CATEGORY_VALUES = [
  'vat_input',
  'vat_output',
  'revenue',
  'pit',
  'cit',
  'bank_cash',
  'flux_mom',
  'flux_yoy',
] as const;

export const VARIANCE_MEMO_MATERIALITY_VALUES = [
  'material',
  'moderate',
  'aligned',
  'missing_source',
  'zero_baseline',
] as const;

export const CLOSE_INTELLIGENCE_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'skipped'] as const;
export const zCloseIntelligenceAiState = z.enum(CLOSE_INTELLIGENCE_AI_STATES);
export type CloseIntelligenceAiState = z.infer<typeof zCloseIntelligenceAiState>;

export const zVarianceMemoAsk = z.object({
  period: zCloseMonth,
  legalEntityId: zId.optional(),
  includeAiDraft: z.boolean().optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type VarianceMemoAsk = z.infer<typeof zVarianceMemoAsk>;

export const zVarianceMemoItem = z.object({
  id: z.string(),
  category: z.enum(VARIANCE_MEMO_CATEGORY_VALUES),
  labelVi: z.string(),
  labelEn: z.string(),
  taxOrBaselineAmount: zNullableMoney,
  glOrCurrentAmount: zNullableMoney,
  deltaAmount: zNullableMoney,
  deltaPct: zNullableMoney,
  materiality: z.enum(VARIANCE_MEMO_MATERIALITY_VALUES),
  sourceStatus: z.enum(['compared', 'missing_source', 'zero_baseline']),
  noteVi: z.string(),
  noteEn: z.string(),
});
export type VarianceMemoItemContract = z.infer<typeof zVarianceMemoItem>;

export const zVarianceMemoMissingSource = z.object({
  key: z.string(),
  labelVi: z.string(),
  labelEn: z.string(),
  reasonVi: z.string(),
  reasonEn: z.string(),
});

export const zVarianceMemoOut = z.object({
  period: zCloseMonth,
  legalEntityId: zId,
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.enum(['ok', 'no_data']),
  hasData: z.boolean(),
  source: z.literal('deterministic'),
  headlineVi: z.string(),
  headlineEn: z.string(),
  summaryVi: z.string(),
  summaryEn: z.string(),
  items: z.array(zVarianceMemoItem),
  taxGlItems: z.array(zVarianceMemoItem),
  fluxItems: z.array(zVarianceMemoItem),
  missingSources: z.array(zVarianceMemoMissingSource),
  counts: z.object({
    material: z.number().int().nonnegative(),
    moderate: z.number().int().nonnegative(),
    aligned: z.number().int().nonnegative(),
    zeroBaseline: z.number().int().nonnegative(),
    missingSource: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  textVi: z.string(),
  textEn: z.string(),
  markdownVi: z.string(),
  markdownEn: z.string(),
  aiProse: z.string().nullable(),
  aiState: zCloseIntelligenceAiState,
  aiFallback: z.boolean(),
  payloadSha256: zSha256Hex,
});
export type VarianceMemoOut = z.infer<typeof zVarianceMemoOut>;

export const CASHFLOW_TAX_ALERT_CODE_VALUES = [
  'NEGATIVE_CASHFLOW_STREAK',
  'NEGATIVE_ENDING_CASH',
  'VAT_PAYABLE_SPIKE',
  'INVOICE_VAT_DIFF_SPIKE',
  'INPUT_TO_OUTPUT_VAT_HIGH',
  'INPUT_TO_OUTPUT_VAT_LOW',
  'EFFECTIVE_VAT_RATE_SHIFT',
  'DSO_SPIKE',
  'DPO_SPIKE',
  'MISSING_PERIOD_DATA',
] as const;

export const zCashflowTaxTrendsAsk = z.object({
  period: zCloseMonth,
  lookbackMonths: z.union([z.literal(3), z.literal(4), z.literal(5), z.literal(6)]).optional(),
  legalEntityId: zId.optional(),
});
export type CashflowTaxTrendsAsk = z.infer<typeof zCashflowTaxTrendsAsk>;

export const zCashflowTaxPeriodPoint = z.object({
  period: zCloseMonth,
  hasData: z.boolean(),
  bankInflow: zNullableMoney,
  bankOutflow: zNullableMoney,
  netCashflow: zNullableMoney,
  endingCash: zNullableMoney,
  revenue: zNullableMoney,
  outputVat: zNullableMoney,
  inputVat: zNullableMoney,
  invoiceVatDiff: zNullableMoney,
  vatPayable: zNullableMoney,
  inputToOutputVatPct: zNullableMoney,
  effectiveVatRatePct: zNullableMoney,
  dsoDays: zNullableMoney,
  dpoDays: zNullableMoney,
});
export type CashflowTaxPeriodPointContract = z.infer<typeof zCashflowTaxPeriodPoint>;

export const zCashflowTaxTrendAlert = z.object({
  id: z.string(),
  code: z.enum(CASHFLOW_TAX_ALERT_CODE_VALUES),
  category: z.enum(['cashflow', 'vat', 'working_capital', 'data_completeness']),
  severity: z.enum(['high', 'medium', 'low']),
  period: zCloseMonth,
  titleVi: z.string(),
  titleEn: z.string(),
  detailVi: z.string(),
  detailEn: z.string(),
  metricValue: zNullableMoney,
  baselineValue: zNullableMoney,
});
export type CashflowTaxTrendAlertContract = z.infer<typeof zCashflowTaxTrendAlert>;

export const zCashflowTaxTrendsOut = z.object({
  legalEntityId: zId,
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.enum(['ok', 'no_data']),
  hasData: z.boolean(),
  lookbackMonths: z.union([z.literal(3), z.literal(4), z.literal(5), z.literal(6)]),
  windowStartPeriod: zCloseMonth,
  windowEndPeriod: zCloseMonth,
  series: z.array(zCashflowTaxPeriodPoint),
  summary: z.object({
    periodsInWindow: z.number().int().min(3).max(6),
    periodsWithData: z.number().int().nonnegative(),
    periodsWithBank: z.number().int().nonnegative(),
    periodsWithVat: z.number().int().nonnegative(),
    totalBankInflow: zNullableMoney,
    totalBankOutflow: zNullableMoney,
    totalNetCashflow: zNullableMoney,
    maxNegativeNetStreak: z.number().int().nonnegative(),
    currentNegativeNetStreak: z.number().int().nonnegative(),
    latestEndingCash: zNullableMoney,
    totalOutputVat: zNullableMoney,
    totalInputVat: zNullableMoney,
    totalInvoiceVatDiff: zNullableMoney,
    totalVatPayable: zNullableMoney,
    latestEffectiveVatRatePct: zNullableMoney,
    latestInputToOutputVatPct: zNullableMoney,
    latestDsoDays: zNullableMoney,
    latestDpoDays: zNullableMoney,
  }),
  alerts: z.array(zCashflowTaxTrendAlert),
  counts: z.object({
    high: z.number().int().nonnegative(),
    medium: z.number().int().nonnegative(),
    low: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  advisoryOnly: z.literal(true),
  autoPosted: z.literal(false),
  humanReviewRequired: z.literal(true),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type CashflowTaxTrendsOut = z.infer<typeof zCashflowTaxTrendsOut>;

export const zCloseSummaryDraftAsk = z.object({
  period: zCloseMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type CloseSummaryDraftAsk = z.infer<typeof zCloseSummaryDraftAsk>;

export const zCloseSummaryDraftOut = z.object({
  schemaVersion: z.literal(1),
  legalEntityId: zId,
  period: zCloseMonth,
  currency: z.string().regex(/^[A-Z]{3}$/),
  companyName: z.string(),
  taxCode: z.string().nullable(),
  regimeLabel: z.string(),
  status: z.literal('draft'),
  requiresHumanApproval: z.literal(true),
  autoSent: z.literal(false),
  dataCompleteness: z.enum(['complete', 'partial', 'no_data']),
  financials: z.object({
    revenueTotal: zNullableMoney,
    otherIncomeTotal: zNullableMoney.optional(),
    cogsOrExpenseTotal: zNullableMoney,
    interimProfitLoss: zNullableMoney,
    vatPayable: zNullableMoney,
    vatCreditCarriedForward: zNullableMoney,
    pitPayable: zNullableMoney,
    citPayable: zNullableMoney,
    fctPayable: zNullableMoney,
    totalTaxPayable: zNullableMoney,
  }),
  review: z.object({
    periodLocked: z.boolean(),
    riskBand: z.enum(['low_risk', 'needs_review', 'high_risk', 'no_data']),
    hardBlockers: z.number().int().nonnegative(),
    highCount: z.number().int().nonnegative(),
    mediumCount: z.number().int().nonnegative(),
    filingStatus: z.enum(['not_filed', 'filed', 'receipt_stored']),
  }),
  missingSources: z.array(
    z.object({
      code: z.string(),
      labelVi: z.string(),
      labelEn: z.string(),
      messageVi: z.string(),
      messageEn: z.string(),
    }),
  ),
  internalWarningsVi: z.array(z.string()),
  internalWarningsEn: z.array(z.string()),
  humanReviewNoticeVi: z.string(),
  humanReviewNoticeEn: z.string(),
  emailSubjectVi: z.string(),
  emailBodyVi: z.string(),
  zaloMessageVi: z.string(),
  emailSubjectEn: z.string(),
  emailBodyEn: z.string(),
  zaloMessageEn: z.string(),
  draftSha256: zSha256Hex,
});
export type CloseSummaryDraftOut = z.infer<typeof zCloseSummaryDraftOut>;
