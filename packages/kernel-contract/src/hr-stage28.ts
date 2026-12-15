// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28A (S28-1, #8748): Labor Code 2019 Art. 20/25 unified Probation & Contract Conversion Hub
// schemas and zero-PII metered Ly compliance audit contract.
import { z } from 'zod';
import {
  HR_CONTRACT_FORMS,
  HR_CONTRACT_TYPES,
  HR_PAY_BASES,
  HR_PAY_FUNCTIONS,
  HR_PROBATION_ROLE_TIERS,
  HR_REGIONS,
  zHrScheduledHoursPerDay,
  zHrWage,
} from './hr.ts';
import { HR_ADDENDUM_ESIGN_STATUSES, HR_ADDENDUM_STATUSES } from './hr-addendum-assets.ts';
import { HR_PROBATION_DECISIONS } from './hr-probation.ts';
import { HR_ART20_EXCEPTION_CODES } from './hr-stage9c.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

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

export const HR_CONTRACT_ONE_CLICK_MODES = [
  'extend_probation',
  'convert_probation',
  'convert_contract',
  'renew_contract',
] as const;
export type HrContractOneClickMode = (typeof HR_CONTRACT_ONE_CLICK_MODES)[number];

export const HR_CONTRACT_ONE_CLICK_MAX_ITEMS = 50;

export const zHrContractOneClickConvertItem = z
  .strictObject({
    employeeId: zId,
    mode: z.enum(HR_CONTRACT_ONE_CLICK_MODES),
    expectedLatestEmploymentId: zId.nullable().optional(),
    effectiveFrom: zLocalDate.optional(),
    extendedUntil: zLocalDate.optional(),
    contractType: z.enum(HR_CONTRACT_TYPES).optional(),
    contractForm: z.enum(HR_CONTRACT_FORMS).nullable().optional(),
    termMonths: z.number().int().min(1).max(36).nullable().optional(),
    contractEndOn: zLocalDate.nullable().optional(),
    fixedTermSequence: z.number().int().min(1).max(2).nullable().optional(),
    region: z.enum(HR_REGIONS).optional(),
    payFunction: z.enum(HR_PAY_FUNCTIONS).optional(),
    payBasis: z.enum(HR_PAY_BASES).optional(),
    baseWage: zHrWage.optional(),
    hourlyRate: zHrWage.nullable().optional(),
    pieceRate: zHrWage.nullable().optional(),
    scheduledHoursPerDay: zHrScheduledHoursPerDay.nullable().optional(),
    taxResident: z.boolean().optional(),
    art20ExceptionCode: z.enum(HR_ART20_EXCEPTION_CODES).optional(),
    art20ExceptionNote: z.string().trim().min(5).max(500).refine(noNul, 'no NUL character').optional(),
    note: z.string().trim().min(1).max(1000).refine(noNul, 'no NUL character').optional(),
  })
  .superRefine((v, ctx) => {
    if (v.mode === 'extend_probation' && v.extendedUntil === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'extendedUntil is required when mode is extend_probation',
        path: ['extendedUntil'],
      });
    }
    if (v.art20ExceptionCode !== undefined && v.art20ExceptionNote === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'art20ExceptionNote is required when art20ExceptionCode is provided',
        path: ['art20ExceptionNote'],
      });
    }
    if (v.art20ExceptionNote !== undefined && v.art20ExceptionCode === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'art20ExceptionCode is required when art20ExceptionNote is provided',
        path: ['art20ExceptionCode'],
      });
    }
  });
export type HrContractOneClickConvertItem = z.input<typeof zHrContractOneClickConvertItem>;

export const zHrContractOneClickConvertInput = z
  .strictObject({
    items: z.array(zHrContractOneClickConvertItem).min(1).max(HR_CONTRACT_ONE_CLICK_MAX_ITEMS),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.items.forEach((item, index) => {
      if (seen.has(item.employeeId)) {
        ctx.addIssue({
          code: 'custom',
          message: 'duplicate employeeId in batch',
          path: ['items', index, 'employeeId'],
        });
      }
      seen.add(item.employeeId);
    });
  });
export type HrContractOneClickConvertInput = z.input<typeof zHrContractOneClickConvertInput>;

export const zHrContractOneClickConvertItemResult = z.object({
  employeeId: zId,
  mode: z.enum(HR_CONTRACT_ONE_CLICK_MODES),
  employmentId: zId,
  probationReviewId: zId.nullable(),
  addendumId: zId,
  addendumNumber: z.string(),
  effectiveFrom: zLocalDate,
  contractType: z.enum(HR_CONTRACT_TYPES),
  contractEndOn: zLocalDate.nullable(),
  fixedTermSequence: z.number().int().nullable(),
  extendedUntil: zLocalDate.nullable(),
  art20Override: z.boolean(),
});
export type HrContractOneClickConvertItemResult = z.infer<typeof zHrContractOneClickConvertItemResult>;

export const zHrContractOneClickConvertResult = z.object({
  convertedCount: z.number().int().nonnegative(),
  results: z.array(zHrContractOneClickConvertItemResult),
});
export type HrContractOneClickConvertResult = z.infer<typeof zHrContractOneClickConvertResult>;
