// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for the Circular 45/2013/TT-BTC Capitalization Guard (issue #10815).
// Read-only detector for direct-expensed >= 30M fixed asset candidates and 10M-30M
// prepaid/CCDC candidates, plus pre-built human-approved journal voucher proposal drafts.
import { z } from 'zod';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  zJournalVoucherRequest,
  zMonth,
} from './journal-voucher.ts';
import { zAccountCode, zId, zJournalAmount, zLocalDate, zMoney } from './schemas.ts';

export const CAPITALIZATION_GUARD_LIMIT_DEFAULT = 100;
export const CAPITALIZATION_GUARD_LIMIT_MAX = 200;

export const CAPITALIZATION_EXPENSE_PREFIXES = ['641', '642', '627', '154'] as const;
export type CapitalizationExpensePrefix = (typeof CAPITALIZATION_EXPENSE_PREFIXES)[number];
export const zCapitalizationExpensePrefix = z.enum(CAPITALIZATION_EXPENSE_PREFIXES);

export const CAPITALIZATION_CANDIDATE_KINDS = ['tscd_candidate', 'prepaid_candidate'] as const;
export type CapitalizationCandidateKind = (typeof CAPITALIZATION_CANDIDATE_KINDS)[number];
export const zCapitalizationCandidateKind = z.enum(CAPITALIZATION_CANDIDATE_KINDS);

export const CAPITALIZATION_SEVERITIES = ['high', 'medium'] as const;
export type CapitalizationSeverity = (typeof CAPITALIZATION_SEVERITIES)[number];
export const zCapitalizationSeverity = z.enum(CAPITALIZATION_SEVERITIES);

export const CAPITALIZATION_AI_VERDICTS = [
  'tscd_211_213',
  'prepaid_242',
  'valid_period_service',
] as const;
export type CapitalizationAiVerdict = (typeof CAPITALIZATION_AI_VERDICTS)[number];
export const zCapitalizationAiVerdict = z.enum(CAPITALIZATION_AI_VERDICTS);

export const CAPITALIZATION_AMOUNT_BANDS = [
  '10m_to_15m',
  '15m_to_30m',
  '30m_to_100m',
  '100m_to_500m',
  'over_500m',
] as const;
export type CapitalizationAmountBand = (typeof CAPITALIZATION_AMOUNT_BANDS)[number];
export const zCapitalizationAmountBand = z.enum(CAPITALIZATION_AMOUNT_BANDS);

export const CAPITALIZATION_AI_STATES = ['off', 'used', 'budget', 'busy', 'failed'] as const;
export type CapitalizationAiState = (typeof CAPITALIZATION_AI_STATES)[number];
export const zCapitalizationAiState = z.enum(CAPITALIZATION_AI_STATES);

export const CAPITALIZATION_CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const;
export type CapitalizationConfidence = (typeof CAPITALIZATION_CONFIDENCE_LEVELS)[number];
export const zCapitalizationConfidence = z.enum(CAPITALIZATION_CONFIDENCE_LEVELS);

export const LEGAL_REF_TT45_ART3 = 'vn/tt/45-2013-btc/art-3' as const;
export const LEGAL_REF_TT96_ART4 = 'vn/tt/96-2015-btc/art-4' as const;
export const CAPITALIZATION_LEGAL_REFS = [LEGAL_REF_TT45_ART3, LEGAL_REF_TT96_ART4] as const;
export type CapitalizationLegalRefId = (typeof CAPITALIZATION_LEGAL_REFS)[number];
export const zCapitalizationLegalRefId = z.enum(CAPITALIZATION_LEGAL_REFS);

export const zCapitalizationGuardInput = z.object({
  period: zMonth.optional(),
  fromDate: zLocalDate.optional(),
  toDate: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(CAPITALIZATION_GUARD_LIMIT_MAX).optional(),
  includeAi: z.boolean().optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type CapitalizationGuardInput = z.infer<typeof zCapitalizationGuardInput>;

export const zCapitalizationGuardClassification = z.object({
  verdict: zCapitalizationAiVerdict,
  usefulLifeMonths: z.number().int().min(12).max(120).nullable(),
  confidence: zCapitalizationConfidence,
  reason: z.string(),
  source: z.enum(['ai', 'deterministic']),
});
export type CapitalizationGuardClassification = z.infer<typeof zCapitalizationGuardClassification>;

export const zCapitalizationReclassificationProposal = z.object({
  command: z.literal(JOURNAL_VOUCHER_COMMAND),
  kind: z.literal(JOURNAL_VOUCHER_KIND),
  requiresHumanApproval: z.literal(true),
  reclassificationTag: z.string().min(1).max(120),
  suggestedAssetAccount: zAccountCode,
  originalExpenseAccount: zAccountCode,
  amount: zJournalAmount,
  roundedToWholeVnd: z.boolean(),
  input: zJournalVoucherRequest,
});
export type CapitalizationReclassificationProposal = z.infer<
  typeof zCapitalizationReclassificationProposal
>;

export const zCapitalizationGuardCandidate = z.object({
  candidateKey: z.string().min(1).max(100),
  entryId: zId,
  lineNo: z.number().int().positive(),
  entryDate: zLocalDate,
  sourceType: z.string(),
  sourceId: zId.nullable(),
  invoiceNumber: z.string().nullable(),
  invoiceSeries: z.string().nullable(),
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  accountCode: z.string(),
  accountPrefix: zCapitalizationExpensePrefix,
  description: z.string(),
  sanitizedDescription: z.string(),
  netAmount: zMoney,
  amountBand: zCapitalizationAmountBand,
  kind: zCapitalizationCandidateKind,
  severity: zCapitalizationSeverity,
  legalRefId: zCapitalizationLegalRefId,
  matchedKeywords: z.array(z.string()),
  classification: zCapitalizationGuardClassification,
  reclassificationProposal: zCapitalizationReclassificationProposal,
  pendingProposalId: zId.nullable().optional(),
});
export type CapitalizationGuardCandidate = z.infer<typeof zCapitalizationGuardCandidate>;

export const zCapitalizationGuardSummary = z.object({
  totalCandidates: z.number().int().nonnegative(),
  tscdCount: z.number().int().nonnegative(),
  prepaidCount: z.number().int().nonnegative(),
  totalAtRiskVnd: zMoney,
  tscdExposureVnd: zMoney,
  prepaidExposureVnd: zMoney,
  truncated: z.boolean(),
});
export type CapitalizationGuardSummary = z.infer<typeof zCapitalizationGuardSummary>;

export const zCapitalizationGuardReport = z.object({
  legalEntityId: zId,
  regime: z.enum(['tt133', 'tt99']),
  chartVersion: z.string(),
  fromDate: zLocalDate,
  toDate: zLocalDate,
  thresholds: z.object({
    tscdMinVnd: zMoney,
    prepaidMinVnd: zMoney,
    prepaidMaxVnd: zMoney,
  }),
  summary: zCapitalizationGuardSummary,
  ai: zCapitalizationAiState,
  fallback: z.boolean(),
  candidates: z.array(zCapitalizationGuardCandidate).max(CAPITALIZATION_GUARD_LIMIT_MAX),
});
export type CapitalizationGuardReport = z.infer<typeof zCapitalizationGuardReport>;
