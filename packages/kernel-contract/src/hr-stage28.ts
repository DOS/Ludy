// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28A (S28-1, #8748): Labor Code 2019 Art. 20/25 unified Probation & Contract Conversion Hub
// schemas and zero-PII metered Ly compliance audit contract.
import { z } from 'zod';
import { HR_CONTRACT_FORMS, HR_CONTRACT_TYPES, HR_PROBATION_ROLE_TIERS } from './hr.ts';
import { HR_ADDENDUM_ESIGN_STATUSES, HR_ADDENDUM_STATUSES } from './hr-addendum-assets.ts';
import { HR_PROBATION_DECISIONS } from './hr-probation.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_CONTRACT_CONVERSION_HUB_MAX_ITEMS = 200;

export const HR_CONTRACT_CONVERSION_BUCKETS = [
  'probation_overdue',
  'probation_ending',
  'fixed_term_past_30d_auto_indefinite',
  'fixed_term_within_30d_deadline',
  'fixed_term_expiring',
  'final_fixed_term_must_indefinite',
] as const;
export type HrContractConversionBucket = (typeof HR_CONTRACT_CONVERSION_BUCKETS)[number];

export const HR_CONTRACT_CONVERSION_ACTIONS = [
  'convert_to_official',
  'extend_probation',
  'convert_to_indefinite',
  'renew_fixed_term',
  'finalize_addendum',
  'review_probation',
] as const;
export type HrContractConversionAction = (typeof HR_CONTRACT_CONVERSION_ACTIONS)[number];

export const HR_CONTRACT_CONVERSION_AI_STATES = ['used', 'off', 'over_budget', 'error'] as const;
export type HrContractConversionAiState = (typeof HR_CONTRACT_CONVERSION_AI_STATES)[number];

export const zHrContractConversionHubInput = z.strictObject({
  legalEntityId: zId.optional(),
  bucket: z.enum(HR_CONTRACT_CONVERSION_BUCKETS).optional(),
  horizonDays: z.number().int().min(1).max(90).default(30),
  limit: z.number().int().min(1).max(HR_CONTRACT_CONVERSION_HUB_MAX_ITEMS).default(HR_CONTRACT_CONVERSION_HUB_MAX_ITEMS),
  asOf: zLocalDate.optional(),
});
export type HrContractConversionHubInput = z.input<typeof zHrContractConversionHubInput>;

export const zHrContractConversionHubItem = z.object({
  employeeId: zId,
  employeeCode: z.string(),
  displayName: z.string(),
  legalEntityId: zId,
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  employmentId: zId,
  effectiveFrom: zLocalDate,
  contractType: z.enum(HR_CONTRACT_TYPES),
  contractForm: z.enum(HR_CONTRACT_FORMS).nullable(),
  termMonths: z.number().int().nullable(),
  contractEndOn: zLocalDate.nullable(),
  bucket: z.enum(HR_CONTRACT_CONVERSION_BUCKETS),
  urgencyRank: z.number().int().nonnegative(),
  daysDelta: z.number().int(),
  probationRoleTier: z.enum(HR_PROBATION_ROLE_TIERS).nullable(),
  probationEndOn: zLocalDate.nullable(),
  probationCapDays: z.number().int().nonnegative().nullable(),
  probationUsedDays: z.number().int().nonnegative().nullable(),
  probationRemainingCapDays: z.number().int().nonnegative().nullable(),
  maxProbationExtendedUntil: zLocalDate.nullable(),
  probationExceedsCap: z.boolean(),
  latestProbationReviewId: zId.nullable(),
  latestProbationDecision: z.enum(HR_PROBATION_DECISIONS).nullable(),
  fixedTermSequence: z.number().int().nullable(),
  consecutiveFixedTermCount: z.number().int().nonnegative(),
  daysPastContractExpiry: z.number().int().nullable(),
  conversionDeadlineOn: zLocalDate.nullable(),
  art20AutoIndefiniteTriggered: z.boolean(),
  mustConvertToIndefinite: z.boolean(),
  recommendedAction: z.enum(HR_CONTRACT_CONVERSION_ACTIONS),
  latestAddendumId: zId.nullable(),
  latestAddendumNumber: z.string().nullable(),
  latestAddendumStatus: z.enum(HR_ADDENDUM_STATUSES).nullable(),
  latestAddendumEsignStatus: z.enum(HR_ADDENDUM_ESIGN_STATUSES).nullable(),
  statutoryReason: z.string(),
});
export type HrContractConversionHubItem = z.infer<typeof zHrContractConversionHubItem>;

export const zHrContractConversionHubSummary = z.object({
  totalActionable: z.number().int().nonnegative(),
  returnedCount: z.number().int().nonnegative(),
  probationOverdueCount: z.number().int().nonnegative(),
  probationEndingCount: z.number().int().nonnegative(),
  fixedTermPast30dAutoIndefiniteCount: z.number().int().nonnegative(),
  fixedTermWithin30dDeadlineCount: z.number().int().nonnegative(),
  fixedTermExpiringCount: z.number().int().nonnegative(),
  finalFixedTermMustIndefiniteCount: z.number().int().nonnegative(),
  art20AutoIndefiniteCount: z.number().int().nonnegative(),
  mustConvertToIndefiniteCount: z.number().int().nonnegative(),
  probationExceedsCapCount: z.number().int().nonnegative(),
  draftAddendumCount: z.number().int().nonnegative(),
  hasOverdueViolations: z.boolean(),
});
export type HrContractConversionHubSummary = z.infer<typeof zHrContractConversionHubSummary>;

export const zHrContractConversionHubResult = z.object({
  asOf: zLocalDate,
  horizonDays: z.number().int().min(1).max(90),
  legalEntityId: zId.nullable(),
  hasOverdueViolations: z.boolean(),
  summary: zHrContractConversionHubSummary,
  items: z.array(zHrContractConversionHubItem),
});
export type HrContractConversionHubResult = z.infer<typeof zHrContractConversionHubResult>;

export const zHrContractConversionAiStatusAsk = z.strictObject({});
export type HrContractConversionAiStatusAsk = z.input<typeof zHrContractConversionAiStatusAsk>;

export const zHrContractConversionAiStatusResult = z.object({
  aiStopped: z.boolean(),
});
export type HrContractConversionAiStatusResult = z.infer<typeof zHrContractConversionAiStatusResult>;

export const zHrContractConversionAiAuditCommandInput = z.strictObject({
  asOf: zLocalDate,
  legalEntityId: zId.nullable().optional(),
  outcome: z.enum(HR_CONTRACT_CONVERSION_AI_STATES),
  language: z.enum(['vi', 'en']),
  totalActionable: z.number().int().nonnegative(),
  probationOverdueCount: z.number().int().nonnegative(),
  probationEndingCount: z.number().int().nonnegative(),
  fixedTermPast30dAutoIndefiniteCount: z.number().int().nonnegative(),
  fixedTermWithin30dDeadlineCount: z.number().int().nonnegative(),
  fixedTermExpiringCount: z.number().int().nonnegative(),
  finalFixedTermMustIndefiniteCount: z.number().int().nonnegative(),
  hasOverdueViolations: z.boolean(),
});
export type HrContractConversionAiAuditCommandInput = z.input<typeof zHrContractConversionAiAuditCommandInput>;

export const zHrContractConversionAiAuditAsk = z.strictObject({
  legalEntityId: zId.optional(),
  horizonDays: z.number().int().min(1).max(90).default(30),
  asOf: zLocalDate.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrContractConversionAiAuditAsk = z.input<typeof zHrContractConversionAiAuditAsk>;

export const zHrContractConversionAiAuditResult = z.object({
  ai: z.enum(HR_CONTRACT_CONVERSION_AI_STATES),
  tainted: z.literal(true),
  asOf: zLocalDate,
  legalEntityId: zId.nullable(),
  hasOverdueViolations: z.boolean(),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrContractConversionAiAuditResult = z.infer<typeof zHrContractConversionAiAuditResult>;
