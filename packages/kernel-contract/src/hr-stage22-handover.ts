// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for HR Stage 22 (S22-2, #8390):
// 1-click Offer & Pre-boarding handover preview (`hr.recruiting.candidate.hire_preview`).
import { z } from 'zod';
import { HR_CONTRACT_TYPES, HR_PROBATION_ROLE_TIERS, zHrWage } from './hr.ts';
import { HR_JOB_OFFER_STATUSES } from './hr-stage7f.ts';
import { HR_PREBOARDING_INVITE_STATUSES } from './hr-stage17b.ts';
import { zId, zLocalDate } from './schemas.ts';

export const zHrCandidateHirePreviewAsk = z.strictObject({
  candidateId: zId,
  probationRoleTier: z.enum(HR_PROBATION_ROLE_TIERS).optional(),
});
export type HrCandidateHirePreviewAsk = z.infer<typeof zHrCandidateHirePreviewAsk>;

export const zHrHirePreviewOffer = z.strictObject({
  offerId: zId,
  status: z.enum(HR_JOB_OFFER_STATUSES),
  jobTitle: z.string(),
  departmentName: z.string().nullable(),
  contractType: z.enum(HR_CONTRACT_TYPES),
  offeredBaseWage: zHrWage,
  probationWage: zHrWage.nullable(),
  allowancesWage: zHrWage,
  probationMonths: z.number().int().min(0).max(12).nullable(),
  startOn: zLocalDate,
  suggestedProbationEndOn: zLocalDate.nullable(),
});
export type HrHirePreviewOffer = z.infer<typeof zHrHirePreviewOffer>;

export const zHrHirePreviewPreboarding = z.strictObject({
  inviteId: zId,
  status: z.enum(HR_PREBOARDING_INVITE_STATUSES),
  linkedEmployeeId: zId.nullable(),
  expectedStartDate: zLocalDate.nullable(),
  pdplConsented: z.boolean(),
  bankCode: z.string().nullable(),
  hasNationalId: z.boolean(),
  hasTaxCode: z.boolean(),
  hasBankAccount: z.boolean(),
  hasInsuranceNumber: z.boolean(),
  dependentsCount: z.number().int().nonnegative(),
});
export type HrHirePreviewPreboarding = z.infer<typeof zHrHirePreviewPreboarding>;

export const zHrCandidateHirePreviewResult = z.strictObject({
  candidateId: zId,
  legalEntityId: zId,
  acceptedOffer: zHrHirePreviewOffer.nullable(),
  preboarding: zHrHirePreviewPreboarding.nullable(),
});
export type HrCandidateHirePreviewResult = z.infer<typeof zHrCandidateHirePreviewResult>;
