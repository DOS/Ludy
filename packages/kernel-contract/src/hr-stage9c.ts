// SPDX-License-Identifier: AGPL-3.0-only
// Stage 9C (S9-3, #6011): 1-click probation conversion & Art. 20 contract renewal contracts.
import { z } from 'zod';
import {
  HR_CONTRACT_FORMS,
  HR_CONTRACT_TYPES,
  HR_PAY_BASES,
  HR_PAY_FUNCTIONS,
  HR_REGIONS,
  validateEmploymentRates,
  zHrContractAlert,
  zHrEmploymentTermsShape,
  zHrEmploymentView,
  zHrScheduledHoursPerDay,
  zHrWage,
} from './hr.ts';
import { HR_ADDENDUM_AI_REASONS, zHrAddendumAiState } from './hr-addendum-assets.ts';
import { HR_PROBATION_DECISIONS } from './hr-probation.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_CONTRACT_RENEWAL_MODES = ['probation_conversion', 'contract_renewal'] as const;
export type HrContractRenewalMode = (typeof HR_CONTRACT_RENEWAL_MODES)[number];

export const HR_ART20_EXCEPTION_CODES = [
  'elderly_employee',
  'foreign_employee',
  'employee_rep_officer',
  'state_enterprise_director',
] as const;
export type HrArt20ExceptionCode = (typeof HR_ART20_EXCEPTION_CODES)[number];

export const HR_CONTRACT_RENEWAL_ART20_STATUSES = [
  'first_fixed_term',
  'second_final_fixed_term',
  'indefinite_required',
  'indefinite_selected',
  'exception_applied',
] as const;
export type HrContractRenewalArt20Status = (typeof HR_CONTRACT_RENEWAL_ART20_STATUSES)[number];

export const HR_CONTRACT_RENEWAL_FINDING_CODES = [
  'must_convert_to_indefinite',
  'final_fixed_term_renewal',
  'art20_exception_override',
  'art20_exception_mismatch',
  'art20_exception_note_required',
  'effective_not_newer',
  'wage_decreased',
  'wage_unchanged',
  'pay_basis_changed',
  'probation_terminated_warning',
  'invalid_date',
  'contract_end_before_start',
  'invalid_contract_form',
  'invalid_wage',
  'invalid_fixed_term_duration',
  'fixed_term_exceeds_36_months',
  'missing_fixed_term_duration',
  'fixed_term_duration_mismatch',
  'indefinite_has_term_months',
  'indefinite_has_end_date',
  'missing_under_one_month_duration',
  'under_one_month_exceeds_limit',
  'probation_not_allowed_under_one_month',
  'oral_contract_not_allowed',
  'invalid_fixed_term_sequence',
] as const;
export type HrContractRenewalFindingCode = (typeof HR_CONTRACT_RENEWAL_FINDING_CODES)[number];

export const zHrContractRenewalPreviewAsk = z.strictObject({
  employeeId: zId,
  mode: z.enum(HR_CONTRACT_RENEWAL_MODES).optional(),
});
export type HrContractRenewalPreviewAsk = z.input<typeof zHrContractRenewalPreviewAsk>;

export const zHrContractRenewalProbationSummary = z.object({
  id: zId,
  decision: z.enum(HR_PROBATION_DECISIONS),
  decidedAt: z.string(),
  periodStart: z.string(),
  periodEnd: z.string(),
  probationEndOn: z.string().nullable(),
  extendedUntil: z.string().nullable(),
  reviewNote: z.string().nullable(),
});
export type HrContractRenewalProbationSummary = z.infer<typeof zHrContractRenewalProbationSummary>;

export const zHrContractRenewalArt20Summary = z.object({
  consecutiveFixedTermCount: z.number().int().nonnegative(),
  activeContractStartDate: z.string().nullable(),
  activeFixedTermEndOn: z.string().nullable(),
  activeFixedTermSequence: z.number().int().nullable(),
  mustConvertToIndefinite: z.boolean(),
  nextFixedTermSequence: z.union([z.literal(1), z.literal(2)]).nullable(),
  recommendedContractType: z.enum(['fixed_term', 'indefinite']),
});
export type HrContractRenewalArt20Summary = z.infer<typeof zHrContractRenewalArt20Summary>;

export const zHrContractRenewalSuggestedTerms = z.object({
  mode: z.enum(HR_CONTRACT_RENEWAL_MODES),
  effectiveFrom: zLocalDate,
  contractType: z.enum(HR_CONTRACT_TYPES),
  contractForm: z.enum(HR_CONTRACT_FORMS).nullable(),
  termMonths: z.number().int().min(1).max(36).nullable(),
  contractEndOn: zLocalDate.nullable(),
  fixedTermSequence: z.union([z.literal(1), z.literal(2)]).nullable(),
  region: z.enum(HR_REGIONS),
  baseWage: z.string(),
  payFunction: z.enum(HR_PAY_FUNCTIONS),
  payBasis: z.enum(HR_PAY_BASES),
  hourlyRate: z.string().nullable(),
  pieceRate: z.string().nullable(),
  scheduledHoursPerDay: z.string().nullable(),
  taxResident: z.boolean(),
});
export type HrContractRenewalSuggestedTerms = z.infer<typeof zHrContractRenewalSuggestedTerms>;

export const zHrContractRenewalPreviewResult = z.object({
  employeeId: zId,
  displayName: z.string(),
  legalEntityId: zId,
  departmentName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  isForeign: z.boolean(),
  employeeEmail: z.string().nullable(),
  current: zHrEmploymentView.nullable(),
  latestProbationReview: zHrContractRenewalProbationSummary.nullable(),
  art20: zHrContractRenewalArt20Summary,
  suggested: zHrContractRenewalSuggestedTerms,
  contractAlerts: z.array(zHrContractAlert),
});
export type HrContractRenewalPreviewResult = z.infer<typeof zHrContractRenewalPreviewResult>;

export const zHrContractRenew = z
  .strictObject({
    employeeId: zId,
    mode: z.enum(HR_CONTRACT_RENEWAL_MODES),
    effectiveFrom: zHrEmploymentTermsShape.effectiveFrom,
    contractType: zHrEmploymentTermsShape.contractType,
    region: zHrEmploymentTermsShape.region,
    baseWage: zHrEmploymentTermsShape.baseWage,
    payFunction: zHrEmploymentTermsShape.payFunction,
    payBasis: zHrEmploymentTermsShape.payBasis,
    hourlyRate: zHrEmploymentTermsShape.hourlyRate,
    pieceRate: zHrEmploymentTermsShape.pieceRate,
    scheduledHoursPerDay: zHrEmploymentTermsShape.scheduledHoursPerDay,
    taxResident: zHrEmploymentTermsShape.taxResident,
    contractForm: zHrEmploymentTermsShape.contractForm,
    termMonths: zHrEmploymentTermsShape.termMonths,
    contractEndOn: zHrEmploymentTermsShape.contractEndOn,
    fixedTermSequence: zHrEmploymentTermsShape.fixedTermSequence,
    expectedLatestEmploymentId: zId.nullable().optional(),
    art20ExceptionCode: z.enum(HR_ART20_EXCEPTION_CODES).optional(),
    art20ExceptionNote: z.string().trim().min(5).max(500).refine(noNul, 'no NUL character').optional(),
  })
  .superRefine((v, ctx) => {
    validateEmploymentRates(v, ctx);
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
  })
  .transform((v) => ({ ...v, baseWage: v.baseWage ?? '0' }));
export type HrContractRenewInput = z.input<typeof zHrContractRenew>;
export type HrContractRenew = z.infer<typeof zHrContractRenew>;

export const zHrContractRenewalCheckAsk = z.strictObject({
  employeeId: zId,
  mode: z.enum(HR_CONTRACT_RENEWAL_MODES),
  effectiveFrom: zLocalDate,
  contractType: z.enum(HR_CONTRACT_TYPES),
  contractForm: z.enum(HR_CONTRACT_FORMS).nullable().optional(),
  termMonths: z.number().int().min(1).max(36).nullable().optional(),
  contractEndOn: zLocalDate.nullable().optional(),
  fixedTermSequence: z.number().int().min(1).max(2).nullable().optional(),
  payBasis: z.enum(HR_PAY_BASES).default('monthly'),
  baseWage: zHrWage.optional(),
  hourlyRate: zHrWage.nullable().optional(),
  pieceRate: zHrWage.nullable().optional(),
  scheduledHoursPerDay: zHrScheduledHoursPerDay.nullable().optional(),
  art20ExceptionCode: z.enum(HR_ART20_EXCEPTION_CODES).optional(),
  art20ExceptionNote: z.string().trim().max(500).refine(noNul, 'no NUL character').optional(),
  language: z.enum(['en', 'vi']).optional(),
  withAi: z.boolean().optional(),
});
export type HrContractRenewalCheckAsk = z.input<typeof zHrContractRenewalCheckAsk>;

export const zHrContractRenewalFinding = z.object({
  code: z.enum(HR_CONTRACT_RENEWAL_FINDING_CODES),
  severity: z.enum(['error', 'warning', 'info']),
  detail: z.string(),
  cite: z.string().optional(),
});
export type HrContractRenewalFinding = z.infer<typeof zHrContractRenewalFinding>;

export const zHrContractRenewalCheckResult = z.object({
  employeeId: zId,
  readyToRenew: z.boolean(),
  art20Status: z.enum(HR_CONTRACT_RENEWAL_ART20_STATUSES),
  consecutiveFixedTermCount: z.number().int().nonnegative(),
  findings: z.array(zHrContractRenewalFinding),
  lyNote: z.string().nullable(),
  ai: zHrAddendumAiState,
});
export type HrContractRenewalCheckResult = z.infer<typeof zHrContractRenewalCheckResult>;

export const zHrContractRenewalCheckAudit = z.strictObject({
  employeeId: zId,
  mode: z.enum(HR_CONTRACT_RENEWAL_MODES),
  readyToRenew: z.boolean(),
  art20Status: z.enum(HR_CONTRACT_RENEWAL_ART20_STATUSES),
  findingsCount: z.number().int().nonnegative(),
  aiReason: z.enum(HR_ADDENDUM_AI_REASONS),
});
export type HrContractRenewalCheckAudit = z.infer<typeof zHrContractRenewalCheckAudit>;
