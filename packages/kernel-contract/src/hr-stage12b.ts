// SPDX-License-Identifier: AGPL-3.0-only
// Stage 12B (S12-2, #6671): Unified HR Approval Hub, Batch Approve Clean Operational Groups,
// and Out-of-Office Approval Delegation contracts.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_APPROVAL_HUB_KINDS = [
  'leave_request',
  'overtime_request',
  'attendance_correction',
  'shift_swap',
  'business_trip',
  'profile_change',
  'employment_letter',
] as const;
export type HrApprovalHubKind = (typeof HR_APPROVAL_HUB_KINDS)[number];

// Batch endpoint explicitly recognizes sensitive/money/discipline kinds so it can deterministically
// refuse them with HR_APPROVAL_BATCH_FORBIDDEN_KIND rather than failing with generic input errors.
export const HR_APPROVAL_BATCH_FORBIDDEN_KINDS = [
  'salary_advance',
  'payout',
  'payroll',
  'discipline',
] as const;

export const HR_APPROVAL_BATCH_ITEM_KINDS = [
  ...HR_APPROVAL_HUB_KINDS,
  ...HR_APPROVAL_BATCH_FORBIDDEN_KINDS,
] as const;
export type HrApprovalBatchItemKind = (typeof HR_APPROVAL_BATCH_ITEM_KINDS)[number];

export const HR_APPROVAL_ATTENTION_FLAGS = [
  'near_annual_ot_cap',
  'exceeds_annual_ot_cap',
  'exceeds_monthly_ot_cap',
  'exceeds_daily_ot_cap',
  'team_overlap',
  'mfa_bank_excluded',
  'income_salary_excluded',
  'correction_unmatched',
] as const;
export type HrApprovalAttentionFlag = (typeof HR_APPROVAL_ATTENTION_FLAGS)[number];

export const HR_APPROVAL_DELEGATION_STATUSES = ['active', 'revoked'] as const;
export type HrApprovalDelegationStatus = (typeof HR_APPROVAL_DELEGATION_STATUSES)[number];

export const HR_APPROVAL_TRIAGE_AI_STATES = [
  'used',
  'off',
  'busy',
  'budget',
  'failed',
  'no_data',
] as const;
export type HrApprovalTriageAiState = (typeof HR_APPROVAL_TRIAGE_AI_STATES)[number];

export const zHrApprovalNote = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(noNul, 'no NUL character');

export const zHrApprovalsInboxAsk = z.strictObject({
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  kind: z.enum(HR_APPROVAL_HUB_KINDS).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrApprovalsInboxAsk = z.input<typeof zHrApprovalsInboxAsk>;

export const zHrApprovalInboxItem = z.object({
  kind: z.enum(HR_APPROVAL_HUB_KINDS),
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  status: z.string(),
  approvalStage: z.enum(['l1', 'final', 'single']),
  canCallerApprove: z.boolean(),
  viaDelegation: z.boolean(),
  delegatorUserId: zId.nullable(),
  delegatorName: z.string().nullable(),
  isBatchEligible: z.boolean(),
  attentionFlags: z.array(z.string()),
  subKind: z.string().nullable(),
  summary: z.string(),
  workDate: zLocalDate.nullable(),
  createdAt: z.string(),
});
export type HrApprovalInboxItem = z.infer<typeof zHrApprovalInboxItem>;

export const zHrApprovalDelegationView = z.object({
  id: zId,
  legalEntityId: zId,
  delegatorUserId: zId,
  delegatorName: z.string(),
  delegateUserId: zId,
  delegateName: z.string(),
  startsOn: zLocalDate,
  endsOn: zLocalDate,
  scope: z.literal('hr_operational'),
  note: z.string().nullable(),
  status: z.enum(HR_APPROVAL_DELEGATION_STATUSES),
  isActiveToday: z.boolean(),
  revokedBy: zId.nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type HrApprovalDelegationView = z.infer<typeof zHrApprovalDelegationView>;

export const zHrApprovalMemberOption = z.object({
  userId: zId,
  displayName: z.string(),
  role: z.enum(['owner', 'admin', 'member']),
});
export type HrApprovalMemberOption = z.infer<typeof zHrApprovalMemberOption>;

export const zHrApprovalsInboxResult = z.object({
  todayVn: zLocalDate,
  callerRole: z.enum(['owner', 'admin', 'member']),
  items: z.array(zHrApprovalInboxItem),
  counts: z.object({
    total: z.number().int().nonnegative(),
    batchEligible: z.number().int().nonnegative(),
    needsReview: z.number().int().nonnegative(),
    mfaExcluded: z.number().int().nonnegative(),
    delegated: z.number().int().nonnegative(),
  }),
  activeDelegationsAsDelegate: z.array(zHrApprovalDelegationView),
});
export type HrApprovalsInboxResult = z.infer<typeof zHrApprovalsInboxResult>;

export const zHrApprovalsBatchItemInput = z.strictObject({
  kind: z.enum(HR_APPROVAL_BATCH_ITEM_KINDS),
  id: zId,
});
export type HrApprovalsBatchItemInput = z.infer<typeof zHrApprovalsBatchItemInput>;

export const zHrApprovalsBatchDecide = z.strictObject({
  items: z.array(zHrApprovalsBatchItemInput).min(1).max(100),
  decision: z.enum(['approve', 'reject']),
  note: zHrApprovalNote.optional(),
});
export type HrApprovalsBatchDecide = z.input<typeof zHrApprovalsBatchDecide>;

export const zHrApprovalsBatchItemResult = z.object({
  kind: z.enum(HR_APPROVAL_HUB_KINDS),
  id: zId,
  status: z.string(),
  viaDelegation: z.boolean(),
});
export type HrApprovalsBatchItemResult = z.infer<typeof zHrApprovalsBatchItemResult>;

export const zHrApprovalsBatchDecideResult = z.object({
  decision: z.enum(['approve', 'reject']),
  processedCount: z.number().int().nonnegative(),
  results: z.array(zHrApprovalsBatchItemResult),
});
export type HrApprovalsBatchDecideResult = z.infer<typeof zHrApprovalsBatchDecideResult>;

export const zHrApprovalDelegationList = z.strictObject({
  status: z.enum(['active', 'revoked', 'all']).default('all'),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrApprovalDelegationList = z.input<typeof zHrApprovalDelegationList>;

export const zHrApprovalManagedEntity = z.object({
  id: zId,
  name: z.string(),
});
export type HrApprovalManagedEntity = z.infer<typeof zHrApprovalManagedEntity>;

export const zHrApprovalDelegationListResult = z.object({
  todayVn: zLocalDate,
  items: z.array(zHrApprovalDelegationView),
  memberOptions: z.array(zHrApprovalMemberOption),
  managedEntities: z.array(zHrApprovalManagedEntity).optional(),
});
export type HrApprovalDelegationListResult = z.infer<typeof zHrApprovalDelegationListResult>;

export const zHrApprovalDelegationCreate = z
  .strictObject({
    legalEntityId: zId.optional(),
    delegatorUserId: zId.optional(),
    delegateUserId: zId,
    startsOn: zLocalDate,
    endsOn: zLocalDate,
    note: zHrApprovalNote.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.endsOn < v.startsOn) {
      ctx.addIssue({
        code: 'custom',
        message: 'endsOn must be on or after startsOn',
        path: ['endsOn'],
      });
    }
  });
export type HrApprovalDelegationCreate = z.input<typeof zHrApprovalDelegationCreate>;

export const zHrApprovalDelegationRevoke = z.strictObject({
  delegationId: zId,
  note: zHrApprovalNote.optional(),
});
export type HrApprovalDelegationRevoke = z.input<typeof zHrApprovalDelegationRevoke>;

export const zHrApprovalTriageAsk = z.strictObject({
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type HrApprovalTriageAsk = z.input<typeof zHrApprovalTriageAsk>;

export const zHrApprovalTriageAudit = z.strictObject({
  aiStatus: z.enum(HR_APPROVAL_TRIAGE_AI_STATES),
  cleanGroupCount: z.number().int().nonnegative(),
  needsReviewCount: z.number().int().nonnegative(),
  mfaExcludedCount: z.number().int().nonnegative(),
});
export type HrApprovalTriageAudit = z.input<typeof zHrApprovalTriageAudit>;

export const zHrApprovalTriageResult = z.object({
  status: z.enum(HR_APPROVAL_TRIAGE_AI_STATES),
  tainted: z.literal(true),
  summary: z.string(),
  cleanGroupCount: z.number().int().nonnegative(),
  needsReviewCount: z.number().int().nonnegative(),
  mfaExcludedCount: z.number().int().nonnegative(),
  cleanHighlights: z.array(z.string()),
  reviewHighlights: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrApprovalTriageResult = z.infer<typeof zHrApprovalTriageResult>;
