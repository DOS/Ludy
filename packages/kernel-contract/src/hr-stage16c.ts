// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16C (#7408): Pseudonymized Ly AI compliance check contracts for CTV/freelancer payouts (`hr.contractor.ai_check`).
import { z } from 'zod';
import {
  HR_CONTRACTOR_RESIDENCY_STATUSES,
  HR_CONTRACTOR_STATUSES,
  HR_CONTRACTOR_TAX_YEAR_MAX,
  HR_CONTRACTOR_TAX_YEAR_MIN,
} from './hr-stage16.ts';
import { zId } from './schemas.ts';

export const HR_CONTRACTOR_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed', 'no_data'] as const;
export type HrContractorAiState = (typeof HR_CONTRACTOR_AI_STATES)[number];

export const zHrContractorAiCheckAsk = z.strictObject({
  legalEntityId: zId.optional(),
  taxYear: z.number().int().min(HR_CONTRACTOR_TAX_YEAR_MIN).max(HR_CONTRACTOR_TAX_YEAR_MAX).optional(),
  language: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrContractorAiCheckAsk = z.input<typeof zHrContractorAiCheckAsk>;

export const zHrContractorAiCheckCounts = z.strictObject({
  totalContractors: z.number().int().min(0),
  activeContractors: z.number().int().min(0),
  residentCount: z.number().int().min(0),
  nonResidentCount: z.number().int().min(0),
  missingTaxCodeCount: z.number().int().min(0),
  missingNationalIdCount: z.number().int().min(0),
  active08CkCount: z.number().int().min(0),
  over2MTaxableWithoutExemptionCount: z.number().int().min(0),
  nonResidentZeroPitCount: z.number().int().min(0),
  monthlySplitWarningCount: z.number().int().min(0),
  totalApprovedOrPaidPayouts: z.number().int().min(0),
  draftPayoutCount: z.number().int().min(0),
  totalMatchingContractors: z.number().int().min(0).optional(),
  truncated: z.boolean().optional(),
});
export type HrContractorAiCheckCounts = z.infer<typeof zHrContractorAiCheckCounts>;

export const zHrContractorAiCheckItem = z.strictObject({
  alias: z.string().regex(/^C\d+$/),
  contractorId: zId,
  displayName: z.string(),
  residencyStatus: z.enum(HR_CONTRACTOR_RESIDENCY_STATUSES),
  status: z.enum(HR_CONTRACTOR_STATUSES),
  missingTaxCode: z.boolean(),
  missingNationalId: z.boolean(),
  hasActive08Ck: z.boolean(),
  hasMonthlySplitWarning: z.boolean(),
  payoutCount: z.number().int().min(0),
  draftPayoutCount: z.number().int().min(0),
  over2MTaxableWithoutExemptionCount: z.number().int().min(0),
  nonResidentZeroPitCount: z.number().int().min(0),
  erased: z.boolean(),
});
export type HrContractorAiCheckItem = z.infer<typeof zHrContractorAiCheckItem>;

export const zHrContractorAiCheckResult = z.strictObject({
  taxYear: z.number().int(),
  status: z.enum(HR_CONTRACTOR_AI_STATES),
  tainted: z.literal(true),
  summary: z.string(),
  highlights: z.array(z.string()),
  deterministicSummary: z.string(),
  counts: zHrContractorAiCheckCounts,
  contractors: z.array(zHrContractorAiCheckItem),
  truncated: z.boolean().optional(),
  promptTruncated: z.boolean().optional(),
});
export type HrContractorAiCheckResult = z.infer<typeof zHrContractorAiCheckResult>;

export const zHrContractorAiCheckAudit = z.strictObject({
  taxYear: z.number().int().min(HR_CONTRACTOR_TAX_YEAR_MIN).max(HR_CONTRACTOR_TAX_YEAR_MAX),
  aiStatus: z.enum(HR_CONTRACTOR_AI_STATES),
  totalContractors: z.number().int().min(0),
  missingTaxCodeCount: z.number().int().min(0),
  missingNationalIdCount: z.number().int().min(0),
  over2MTaxableWithoutExemptionCount: z.number().int().min(0),
  monthlySplitWarningCount: z.number().int().min(0),
});
export type HrContractorAiCheckAudit = z.infer<typeof zHrContractorAiCheckAudit>;
