// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Foreign Contractor Tax (FCT — Circular 103/2014/TT-BTC & Form 01/NTNN; issue #8573 FCT-1).
import { z } from 'zod';
import { zId, zVatPeriod } from './schemas.ts';

export const FCT_CONTRACT_MODE_VALUES = ['net', 'gross'] as const;
export const zFctContractMode = z.enum(FCT_CONTRACT_MODE_VALUES);
export type FctContractModeContract = z.infer<typeof zFctContractMode>;

export const FCT_SERVICE_CATEGORY_VALUES = [
  'services_saas',
  'software_royalty',
  'trading_goods',
  'equipment_lease',
  'construction_without_materials',
  'construction_with_materials',
  'loan_interest',
  'international_transport',
] as const;
export const zFctServiceCategory = z.enum(FCT_SERVICE_CATEGORY_VALUES);
export type FctServiceCategoryContract = z.infer<typeof zFctServiceCategory>;

export const FCT_ASSESSMENT_STATUS_VALUES = ['draft', 'posted', 'voided'] as const;
export const zFctAssessmentStatus = z.enum(FCT_ASSESSMENT_STATUS_VALUES);
export type FctAssessmentStatusContract = z.infer<typeof zFctAssessmentStatus>;

const NON_ZERO_DECIMAL = (v: string) => !/^0(?:\.0+)?$/.test(v);
const zPositiveDecimal2 = z
  .string()
  .regex(/^(?:0\.[0-9]{1,2}|[1-9][0-9]{0,15}(?:\.[0-9]{1,2})?)$/, 'positive decimal with up to 2 places')
  .refine(NON_ZERO_DECIMAL, 'must be greater than 0');
const zPositiveDecimal6 = z
  .string()
  .regex(/^(?:0\.[0-9]{1,6}|[1-9][0-9]{0,11}(?:\.[0-9]{1,6})?)$/, 'positive decimal with up to 6 places')
  .refine(NON_ZERO_DECIMAL, 'must be greater than 0');
const zCurrencyCode = z.string().regex(/^[A-Z]{3}$/, '3-letter uppercase ISO currency code');

export const zFctPeriodInput = z.object({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
});
export type FctPeriodInput = z.infer<typeof zFctPeriodInput>;

export const zFctUpsertInput = z.object({
  id: zId.optional(),
  legalEntityId: zId.optional(),
  period: zVatPeriod,
  purchaseDocumentId: zId.nullable().optional(),
  partyId: zId.nullable().optional(),
  contractMode: zFctContractMode,
  serviceCategory: zFctServiceCategory,
  currency: zCurrencyCode,
  foreignAmount: zPositiveDecimal2,
  exchangeRate: zPositiveDecimal6,
  deductibleVat: z.boolean().optional(),
  idempotencyKey: zId.optional(),
});
export type FctUpsertInput = z.infer<typeof zFctUpsertInput>;

export const zFctVoidInput = z.object({
  id: zId,
  legalEntityId: zId.optional(),
  idempotencyKey: zId.optional(),
});
export type FctVoidInput = z.infer<typeof zFctVoidInput>;

export const zFctAssessmentView = z.object({
  id: zId,
  legalEntityId: zId,
  period: zVatPeriod,
  purchaseDocumentId: zId.nullable(),
  invoiceSeries: z.string().nullable(),
  invoiceNumber: z.string().nullable(),
  invoiceDate: z.string().nullable(),
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  partyTaxCode: z.string().nullable(),
  contractMode: zFctContractMode,
  serviceCategory: zFctServiceCategory,
  currency: zCurrencyCode,
  foreignAmount: z.string(),
  exchangeRate: z.string(),
  baseVnd: z.string(),
  citRate: z.string(),
  vatRate: z.string(),
  citTaxableVnd: z.string(),
  citAmountVnd: z.string(),
  vatTaxableVnd: z.string(),
  vatAmountVnd: z.string(),
  totalTaxVnd: z.string(),
  deductibleVat: z.boolean(),
  status: zFctAssessmentStatus,
  journalEntryId: zId.nullable(),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FctAssessmentViewContract = z.infer<typeof zFctAssessmentView>;

export const zFctCandidateDocument = z.object({
  documentId: zId,
  partyId: zId,
  partyName: z.string(),
  partyTaxCode: z.string().nullable(),
  invoiceSeries: z.string(),
  invoiceNumber: z.string(),
  invoiceDate: z.string(),
  currency: z.string(),
  foreignTotal: z.string().nullable(),
  exchangeRate: z.string().nullable(),
  totalVnd: z.string(),
});
export type FctCandidateDocumentContract = z.infer<typeof zFctCandidateDocument>;

export const zFctPeriodReceipt = z.object({
  receiptId: zId,
  fileId: zId,
  fileName: z.string(),
  receiptNumber: z.string().nullable(),
  submittedOn: z.string(),
  createdAt: z.string(),
});

export const zFctPeriodReport = z.object({
  legalEntityId: zId,
  period: z.object({
    period: zVatPeriod,
    kind: z.enum(['month', 'quarter']),
    from: z.string(),
    to: z.string(),
  }),
  assessments: z.array(zFctAssessmentView),
  totals: z.object({
    count: z.number().int().nonnegative(),
    draftCount: z.number().int().nonnegative(),
    postedCount: z.number().int().nonnegative(),
    voidedCount: z.number().int().nonnegative(),
    baseVnd: z.string(),
    citAmountVnd: z.string(),
    vatAmountVnd: z.string(),
    totalTaxVnd: z.string(),
  }),
  filingLifecycle: z.enum(['not_filed', 'receipt_stored']),
  receipt: zFctPeriodReceipt.nullable(),
  candidates: z.array(zFctCandidateDocument),
});
export type FctPeriodReportContract = z.infer<typeof zFctPeriodReport>;

export const zFctVoidResult = z.object({
  id: zId,
  status: z.literal('voided'),
});
export type FctVoidResultContract = z.infer<typeof zFctVoidResult>;

// Ly coworker in-screen FCT classification suggestion (FCT-2, issue #8574): read-only advisory output,
// metered via packages/agent ('finance.fct_classify'), with deterministic AI-off fallback. Never writes to DB/ledger.
export const zFctSuggestInput = z.object({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type FctSuggestInput = z.infer<typeof zFctSuggestInput>;

export const zFctSuggestionItem = z.object({
  documentId: zId,
  suggestedCategory: zFctServiceCategory,
  suggestedContractMode: zFctContractMode,
  citRate: z.string(),
  vatRate: z.string(),
  confidence: z.enum(['high', 'medium', 'low']),
  reason: z.string(),
  source: z.enum(['ai', 'deterministic']),
});
export type FctSuggestionItem = z.infer<typeof zFctSuggestionItem>;

export const zFctSuggestResult = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  fallback: z.boolean(),
  suggestions: z.array(zFctSuggestionItem),
});
export type FctSuggestResult = z.infer<typeof zFctSuggestResult>;
