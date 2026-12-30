// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 40-4 Vy -> HR PDPL-safe operational dispatch v1 (#13968).
// Architecture (DESIGN.md 1.1, owner 2026-12-12):
// - Vy (gm) is the sole user-facing conversational Q&A and task-dispatch interface.
// - No separate HR chat drawer or "Hoi Ly" buttons exist anywhere.
// - Strictly owner/admin human sessions (member_vy_sealed_closed, mcp_sealed_closed respected).
// - All 4 monthly SME packs expose ONLY anonymized aggregate counts, closed enums, ephemeral aliases (E1..En),
//   and day buckets. Zero salaries, zero CCCDs, zero names, zero employee UUIDs, zero hr_contract text,
//   zero sensitive journey items, and zero undisclosed exit journey items (#13735).
// - Zero auto-approve, zero auto-terminate, zero outbound Email/Zalo/SMS sends.
import { z } from 'zod';
import { HR_JOURNEY_MILESTONES, HR_JOURNEY_OWNER_ROLES } from './hr-journey.ts';
import { HR_GUIDED_PAYROLL_CHECK_CODES, HR_GUIDED_PAYROLL_CHECK_SEVERITIES, HR_GUIDED_PAYROLL_OBSTACLES, HR_GUIDED_PAYROLL_RUN_STATES, HR_GUIDED_TIMESHEET_STATES } from './hr-stage42.ts';
import { zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_VY_OPS_READINESS_QUERY = 'hr.vy_ops.readiness' as const;
export const HR_VY_OPS_DISPATCH_COMMAND = 'hr.vy_ops.dispatch' as const;

export const HR_VY_OPS_DISPATCH_KINDS = [
  'payroll_close_readiness_pack',
  'probation_contract_renewal_pack',
  'onboarding_offboarding_gaps_pack',
  'attendance_approval_triage_pack',
] as const;
export type HrVyOpsDispatchKind = (typeof HR_VY_OPS_DISPATCH_KINDS)[number];
export const zHrVyOpsDispatchKind = z.enum(HR_VY_OPS_DISPATCH_KINDS);

export const HR_VY_OPS_ALERT_KINDS = [
  'probation_day_30_checkin',
  'probation_end_7d_warning',
  'probation_ending',
  'probation_overdue',
  'contract_expired',
  'contract_expiring',
  'addendum_pending',
] as const;
export type HrVyOpsAlertKind = (typeof HR_VY_OPS_ALERT_KINDS)[number];

export const HR_VY_OPS_DAY_BUCKETS = ['overdue', 'd0_7', 'd8_14', 'd15_30', 'd31_90'] as const;
export type HrVyOpsDayBucket = (typeof HR_VY_OPS_DAY_BUCKETS)[number];

export const HR_VY_OPS_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed'] as const;
export type HrVyOpsAiState = (typeof HR_VY_OPS_AI_STATES)[number];

export const HR_VY_OPS_TASK_MAX_CHARS = 600;
export const HR_VY_OPS_ALERTS_MAX = 50;
export const HR_VY_OPS_HORIZON_DEFAULT = 30;
export const HR_VY_OPS_HORIZON_MAX = 90;

export const zHrVyOpsDispatchKey = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/, 'idempotencyKey must be 8-128 safe ASCII characters');

export const zHrVyOpsReadinessInput = z.strictObject({
  legalEntityId: zId.optional(),
  // Optional owner guard matching hr_operations_pulse cross-admin (403) / null-owner (409) semantics.
  expectedOwnerUserId: zId.nullable().optional(),
});
export type HrVyOpsReadinessInput = z.input<typeof zHrVyOpsReadinessInput>;

export const zHrVyOpsReadinessResult = z.strictObject({
  coworkerKey: z.literal('finance'),
  appEnabled: z.boolean(),
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
  supportedPacks: z.array(zHrVyOpsDispatchKind).min(1).max(8),
  actionHintVi: z.string().min(1).max(300),
  actionHintEn: z.string().min(1).max(300),
});
export type HrVyOpsReadinessResult = z.infer<typeof zHrVyOpsReadinessResult>;

export const zHrVyOpsDraftTaskSpec = z.strictObject({
  key: z.string().min(1).max(80).regex(/^[a-z0-9_.-]+$/),
  titleVi: z.string().min(1).max(200),
  titleEn: z.string().min(1).max(200),
  priority: z.enum(['high', 'medium', 'low']),
  count: z.number().int().nonnegative(),
});
export type HrVyOpsDraftTaskSpec = z.infer<typeof zHrVyOpsDraftTaskSpec>;

export const zHrVyOpsPayrollClosePack = z.strictObject({
  kind: z.literal('payroll_close_readiness_pack'),
  month: zHrMonth,
  runState: z.enum(HR_GUIDED_PAYROLL_RUN_STATES),
  recommendedStep: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  approvable: z.boolean(),
  headcount: z.number().int().nonnegative(),
  obstacles: z.array(z.enum(HR_GUIDED_PAYROLL_OBSTACLES)).max(20),
  unsyncedSources: z.strictObject({
    timesheetStatus: z.enum(HR_GUIDED_TIMESHEET_STATES),
    leavePending: z.number().int().nonnegative(),
    overtimePending: z.number().int().nonnegative(),
    stage6bPendingSync: z.number().int().nonnegative(),
    unsyncedCommissions: z.number().int().nonnegative(),
    scheduledPayChangesDue: z.number().int().nonnegative(),
  }),
  onboardingBlockersCount: z.number().int().nonnegative(),
  variance: z.strictObject({
    hasRun: z.boolean(),
    totalRowCount: z.number().int().nonnegative(),
    flaggedCount: z.number().int().nonnegative(),
    staleCount: z.number().int().nonnegative(),
    refusedCount: z.number().int().nonnegative(),
    blockingRulesCount: z.number().int().nonnegative(),
    checks: z.array(
      z.strictObject({
        code: z.enum(HR_GUIDED_PAYROLL_CHECK_CODES),
        severity: z.enum(HR_GUIDED_PAYROLL_CHECK_SEVERITIES),
        count: z.number().int().nonnegative(),
      }),
    ).max(16),
  }),
  payslips: z.strictObject({
    eligibleCount: z.number().int().nonnegative(),
    publishedCount: z.number().int().nonnegative(),
    confirmedCount: z.number().int().nonnegative(),
    disputedCount: z.number().int().nonnegative(),
    emailReadyToSend: z.number().int().nonnegative(),
    emailFailed: z.number().int().nonnegative(),
    skippedNoEmail: z.number().int().nonnegative(),
  }),
  payout: z.strictObject({
    payableCount: z.number().int().nonnegative(),
    bankReadyCount: z.number().int().nonnegative(),
    missingBankCount: z.number().int().nonnegative(),
    financeInstalled: z.boolean(),
    glPosted: z.boolean(),
  }),
});
export type HrVyOpsPayrollClosePack = z.infer<typeof zHrVyOpsPayrollClosePack>;

export const zHrVyOpsLifecycleAlertItem = z.strictObject({
  alias: z.string().regex(/^E\d{1,3}$/),
  kind: z.enum(HR_VY_OPS_ALERT_KINDS),
  dayBucket: z.enum(HR_VY_OPS_DAY_BUCKETS),
  mustConvertToIndefinite: z.boolean(),
});
export type HrVyOpsLifecycleAlertItem = z.infer<typeof zHrVyOpsLifecycleAlertItem>;

export const zHrVyOpsProbationContractPack = z.strictObject({
  kind: z.literal('probation_contract_renewal_pack'),
  horizonDays: z.number().int().min(1).max(HR_VY_OPS_HORIZON_MAX),
  counts: z.strictObject({
    probationDay30Count: z.number().int().nonnegative(),
    probationEndWarningCount: z.number().int().nonnegative(),
    probationEndingCount: z.number().int().nonnegative(),
    probationOverdueCount: z.number().int().nonnegative(),
    contractExpiredCount: z.number().int().nonnegative(),
    contractExpiringCount: z.number().int().nonnegative(),
    addendumPendingCount: z.number().int().nonnegative(),
    art20MustConvertCount: z.number().int().nonnegative(),
  }),
  alerts: z.array(zHrVyOpsLifecycleAlertItem).max(HR_VY_OPS_ALERTS_MAX),
  truncated: z.boolean(),
});
export type HrVyOpsProbationContractPack = z.infer<typeof zHrVyOpsProbationContractPack>;

export const zHrVyOpsJourneyGapsPack = z.strictObject({
  kind: z.literal('onboarding_offboarding_gaps_pack'),
  journeyFilter: z.enum(['all', 'onboarding', 'exit']),
  counts: z.strictObject({
    totalPending: z.number().int().nonnegative(),
    totalOverdue: z.number().int().nonnegative(),
    onboardingPending: z.number().int().nonnegative(),
    onboardingOverdue: z.number().int().nonnegative(),
    exitPending: z.number().int().nonnegative(),
    exitOverdue: z.number().int().nonnegative(),
  }),
  byMilestone: z.array(
    z.strictObject({
      milestone: z.enum(HR_JOURNEY_MILESTONES),
      pending: z.number().int().nonnegative(),
      overdue: z.number().int().nonnegative(),
    }),
  ).max(16),
  byOwnerRole: z.array(
    z.strictObject({
      ownerRole: z.enum(HR_JOURNEY_OWNER_ROLES),
      pending: z.number().int().nonnegative(),
      overdue: z.number().int().nonnegative(),
    }),
  ).max(16),
});
export type HrVyOpsJourneyGapsPack = z.infer<typeof zHrVyOpsJourneyGapsPack>;

export const zHrVyOpsAttendanceTriagePack = z.strictObject({
  kind: z.literal('attendance_approval_triage_pack'),
  totalPending: z.number().int().nonnegative(),
  counts: z.strictObject({
    leave: z.number().int().nonnegative(),
    overtime: z.number().int().nonnegative(),
    attendanceCorrection: z.number().int().nonnegative(),
    shiftSwap: z.number().int().nonnegative(),
    businessTrip: z.number().int().nonnegative(),
    profileChange: z.number().int().nonnegative(),
    employmentLetter: z.number().int().nonnegative(),
  }),
});
export type HrVyOpsAttendanceTriagePack = z.infer<typeof zHrVyOpsAttendanceTriagePack>;

export const zHrVyOpsPackPayload = z.discriminatedUnion('kind', [
  zHrVyOpsPayrollClosePack,
  zHrVyOpsProbationContractPack,
  zHrVyOpsJourneyGapsPack,
  zHrVyOpsAttendanceTriagePack,
]);
export type HrVyOpsPackPayload = z.infer<typeof zHrVyOpsPackPayload>;

export const zHrVyOpsDispatchInput = z.strictObject({
  kind: zHrVyOpsDispatchKind,
  legalEntityId: zId.optional(),
  month: zHrMonth.optional(),
  horizonDays: z.number().int().min(1).max(HR_VY_OPS_HORIZON_MAX).default(HR_VY_OPS_HORIZON_DEFAULT),
  journeyFilter: z.enum(['all', 'onboarding', 'exit']).default('all'),
  stageTasks: z.boolean().default(false),
  language: z.enum(['vi', 'en']).default('vi'),
  idempotencyKey: zHrVyOpsDispatchKey.optional(),
  expectedOwnerUserId: zId.nullable().optional(),
  taintedAiInput: z.boolean().default(false),
});
export type HrVyOpsDispatchInput = z.input<typeof zHrVyOpsDispatchInput>;

export const zHrVyOpsDispatchRpcInput = z
  .strictObject({
    kind: zHrVyOpsDispatchKind.optional(),
    taskText: z.string().max(HR_VY_OPS_TASK_MAX_CHARS).optional(),
    legalEntityId: zId.optional(),
    month: zHrMonth.optional(),
    // Keep optional without defaults so natural-language routing preserves extracted horizon/filter.
    horizonDays: z.number().int().min(1).max(HR_VY_OPS_HORIZON_MAX).optional(),
    journeyFilter: z.enum(['all', 'onboarding', 'exit']).optional(),
    stageTasks: z.boolean().default(false),
    language: z.enum(['vi', 'en']).default('vi'),
    idempotencyKey: zHrVyOpsDispatchKey.optional(),
    expectedOwnerUserId: zId.nullable().optional(),
  })
  .refine((v) => v.idempotencyKey === undefined || v.kind !== undefined, {
    message: 'kind is required when idempotencyKey is supplied',
    path: ['kind'],
  });
export type HrVyOpsDispatchRpcInput = z.input<typeof zHrVyOpsDispatchRpcInput>;

export const zHrVyOpsDispatchResult = z.strictObject({
  kind: zHrVyOpsDispatchKind,
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  legalEntityId: zId.nullable(),
  pack: zHrVyOpsPackPayload,
  draftTasks: z.array(zHrVyOpsDraftTaskSpec).max(10),
  stagedTaskIds: z.array(zId).max(10),
  summaryVi: z.string().min(1).max(500),
  summaryEn: z.string().min(1).max(500),
  rationale: z.string().max(260).nullable(),
  ai: z.enum(HR_VY_OPS_AI_STATES),
  fallback: z.boolean(),
  tainted: z.boolean(),
  requiresHumanApproval: z.literal(true),
  autoApproved: z.literal(0),
  autoTerminated: z.literal(0),
  outboundSendsCreated: z.literal(0),
});
export type HrVyOpsDispatchResult = z.infer<typeof zHrVyOpsDispatchResult>;
