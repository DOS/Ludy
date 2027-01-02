// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 40-4 Vy -> HR PDPL-safe operational dispatch v1 (#13968).
// Architecture (DESIGN.md 1.1, owner 2026-12-12):
// - Vy (gm) is the sole user-facing conversational Q&A and task-dispatch interface.
// - No separate HR chat drawer or "Hoi Ly" buttons exist anywhere.
// - Strictly owner/admin human sessions (member_vy_sealed_closed, mcp_sealed_closed respected).
// - All 12 SME packs expose ONLY anonymized aggregate counts, closed enums, ephemeral aliases (E1..En),
//   account/fund aggregate totals, department variance deltas, timesheet/exception buckets, annual PIT (05/QTT-TNCN)
//   reconciliation totals/statuses, payroll budget vs actual / TT133-TT99 cost-function allocations
//   (with headcount = 1 and complementary suppression), contractor compliance/payout totals (with k-anonymity
//   and complementary suppression), recruiting pipeline SLA/funnel counts, offboarding settlement readiness,
//   staff expense claim soft-cap/duplicate flags, sales commission approval/clawback totals (with k-anonymity
//   and complementary suppression), certificate expiry/missing-evidence counts and Art. 126 discipline
//   expungement-due counts (with k-anonymity and complementary suppression), and day buckets.
//   Zero salaries (individual or single-person), zero individual contractor payouts/expenses/commissions, zero CCCDs,
//   zero names, zero employee/candidate/contractor UUIDs, zero insurance_number_sealed values, zero hr_contract text,
//   zero dispute_reason/resolution_note, candidate notes, certificate titles/issuers/numbers/notes,
//   discipline titles/summaries/hearing references/revoke reasons, or receipt notes/vendor/invoice free text,
//   zero individual tax rows, zero sensitive journey items, and zero undisclosed exit journey items (#13735).
// - Zero auto-approve, zero auto-terminate, zero auto-payout, zero auto-reject, zero outbound Email/Zalo/SMS sends.
import { z } from 'zod';
import {
  HR_BHXH_FUND_CODES,
  HR_BHXH_FUND_STATUSES,
} from './hr-bhxh-reconcile.ts';
import { HR_CERTIFICATE_CATEGORIES } from './hr-certificates.ts';
import { HR_DISCIPLINE_FORMS } from './hr-recognition-discipline.ts';
import {
  HR_GL_RECONCILE_ACCOUNT_KINDS,
  HR_GL_RECONCILE_ACCOUNT_STATUSES,
  HR_GL_RECONCILE_MAP_STATUSES,
  HR_GL_RECONCILE_PIT_STATUSES,
} from './hr-gl-reconcile.ts';
import { HR_PAY_FUNCTIONS } from './hr.ts';
import { HR_JOURNEY_MILESTONES, HR_JOURNEY_OWNER_ROLES } from './hr-journey.ts';
import { HR_OT_CAP_WARNING_CODES } from './hr-overtime.ts';
import { HR_PIT_ANNUAL_STATUSES } from './hr-pit-annual-reconcile.ts';
import {
  HR_PAYROLL_VARIANCE_AI_MOVERS_MAX,
  HR_PAYROLL_VARIANCE_REASONS,
} from './hr-stage20.ts';
import {
  HR_BUDGET_CLIFF_REASON_VALUES,
  HR_BUDGET_VARIANCE_STATUS_VALUES,
} from './hr-stage39d.ts';
import { HR_GUIDED_PAYROLL_CHECK_CODES, HR_GUIDED_PAYROLL_CHECK_SEVERITIES, HR_GUIDED_PAYROLL_OBSTACLES, HR_GUIDED_PAYROLL_RUN_STATES, HR_GUIDED_TIMESHEET_STATES } from './hr-stage42.ts';
import {
  HR_ATTENDANCE_WORKBENCH_ANOMALY_KINDS,
  HR_ATTENDANCE_WORKBENCH_PAYROLL_STATUSES,
  HR_ATTENDANCE_WORKBENCH_TIMESHEET_STATUSES,
} from './hr-stage45.ts';
import { HR_RUN_STATUSES, PAYROLL_REGIMES, zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_VY_OPS_READINESS_QUERY = 'hr.vy_ops.readiness' as const;
export const HR_VY_OPS_DISPATCH_COMMAND = 'hr.vy_ops.dispatch' as const;

export const HR_VY_OPS_DISPATCH_KINDS = [
  'payroll_close_readiness_pack',
  'probation_contract_renewal_pack',
  'onboarding_offboarding_gaps_pack',
  'attendance_approval_triage_pack',
  'bhxh_gl_reconcile_pack',
  'payroll_variance_review_pack',
  'timesheet_signoff_and_exceptions_pack',
  'pit_annual_reconcile_pack',
  'payroll_budget_and_dept_cost_pack',
  'contractors_and_recruiting_pipeline_pack',
  'offboarding_expenses_and_commission_pack',
  'certificates_and_discipline_compliance_pack',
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
export const HR_VY_OPS_CERT_HORIZON_BUCKETS = [30, 60, 90] as const;
export type HrVyOpsCertHorizonBucket = (typeof HR_VY_OPS_CERT_HORIZON_BUCKETS)[number];
export const zHrVyOpsCertHorizonBucket = z.union([
  z.literal(30),
  z.literal(60),
  z.literal(90),
]);

export function isHrVyOpsCertHorizonBucket(days: number): days is HrVyOpsCertHorizonBucket {
  return days === 30 || days === 60 || days === 90;
}
export const HR_VY_OPS_VARIANCE_DEPARTMENTS_MAX = 100;
export const HR_VY_OPS_TIMESHEET_DEPARTMENTS_MAX = 100;
export const HR_VY_OPS_BUDGET_SCOPES_MAX = 100;

export const zHrVyOpsDispatchKey = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/, 'idempotencyKey must be 8-128 safe ASCII characters');

export const zHrVyOpsReadinessInput = z.strictObject({
  legalEntityId: zId.optional(),
  // Optional client-supplied owner guard matching hr_operations_pulse cross-admin (403) / null-owner (409)
  // semantics (known 0-migration v1 limitation: provenance is caller-supplied until routine/server binding).
  expectedOwnerUserId: zId.nullable().optional(),
});
export type HrVyOpsReadinessInput = z.input<typeof zHrVyOpsReadinessInput>;

export const zHrVyOpsReadinessResult = z.strictObject({
  coworkerKey: z.literal('gm'),
  appEnabled: z.boolean(),
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
  supportedPacks: z.array(zHrVyOpsDispatchKind).min(1).max(12),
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

export const zHrVyOpsBhxhGlReconcilePack = z.strictObject({
  kind: z.literal('bhxh_gl_reconcile_pack'),
  month: zHrMonth,
  quarter: z.string().regex(/^\d{4}-Q[1-4]$/),
  regime: z.enum(PAYROLL_REGIMES),
  mapStatus: z.enum(HR_GL_RECONCILE_MAP_STATUSES),
  glAvailable: z.boolean(),
  frozenRunCount: z.number().int().nonnegative(),
  totals: z.strictObject({
    expectedAccrued: z.string(),
    glPeriodCredit: z.string(),
    glPeriodDebit: z.string(),
    accrualDelta: z.string(),
    unpaidRemaining: z.string(),
    expectedExpenseDebit: z.string(),
    glExpenseDebit: z.string(),
    expenseDelta: z.string(),
  }),
  proposals: z.strictObject({
    pendingPostingCount: z.number().int().nonnegative(),
    approvedPostingCount: z.number().int().nonnegative(),
    pendingPaymentCount: z.number().int().nonnegative(),
    approvedPaymentCount: z.number().int().nonnegative(),
  }),
  accounts: z.array(
    z.strictObject({
      accountCode: z.string().min(1).max(16),
      kind: z.enum(HR_GL_RECONCILE_ACCOUNT_KINDS),
      expectedAccrued: z.string(),
      glPeriodCredit: z.string(),
      glPeriodDebit: z.string(),
      accrualDelta: z.string(),
      unpaidRemaining: z.string(),
      status: z.enum(HR_GL_RECONCILE_ACCOUNT_STATUSES),
    }),
  ).max(12),
  pitTieOut: z.strictObject({
    quarter: z.string().regex(/^\d{4}-Q[1-4]$/),
    monthExpectedPit: z.string(),
    monthGl3335Credit: z.string(),
    monthDelta: z.string(),
    quarterExpectedPit: z.string(),
    quarterGl3335Credit: z.string(),
    quarterDelta: z.string(),
    status: z.enum(HR_GL_RECONCILE_PIT_STATUSES),
  }),
  funds: z.array(
    z.strictObject({
      fund: z.enum(HR_BHXH_FUND_CODES),
      accountCode: z.string().min(1).max(16),
      payrollTotal: z.string(),
      glCredit: z.string(),
      glDebit: z.string(),
      delta: z.string(),
      unpaidRemaining: z.string(),
      status: z.enum(HR_BHXH_FUND_STATUSES),
    }),
  ).max(8),
  c12: z.strictObject({
    imported: z.boolean(),
    status: z.enum(['previewed', 'confirmed']).nullable(),
    c12Total: z.string(),
    payrollBhxhTotal: z.string(),
    diffTotal: z.string(),
    missingCount: z.number().int().nonnegative(),
    extraCount: z.number().int().nonnegative(),
    diffCount: z.number().int().nonnegative(),
  }),
  movements: z.strictObject({
    d02Increase: z.number().int().nonnegative(),
    d02Adjust: z.number().int().nonnegative(),
    d02Decrease: z.number().int().nonnegative(),
    d02Total: z.number().int().nonnegative(),
  }),
  tk1ts: z.strictObject({
    activeEmployeeCount: z.number().int().nonnegative(),
    withInsuranceCount: z.number().int().nonnegative(),
    missingInsuranceCount: z.number().int().nonnegative(),
    erasedCount: z.number().int().nonnegative(),
  }),
});
export type HrVyOpsBhxhGlReconcilePack = z.infer<typeof zHrVyOpsBhxhGlReconcilePack>;

export const zHrVyOpsVarianceMetric = z.strictObject({
  current: z.string().nullable(),
  baseline: z.string().nullable(),
  deltaAmount: z.string().nullable(),
  deltaPercent: z.string().nullable(),
});
export type HrVyOpsVarianceMetric = z.infer<typeof zHrVyOpsVarianceMetric>;

export const zHrVyOpsVarianceDepartment = z.strictObject({
  alias: z.string().regex(/^D\d+$/),
  isUnassigned: z.boolean(),
  headcountCurrent: z.number().int().nonnegative(),
  headcountBaseline: z.number().int().nonnegative(),
  suppressed: z.boolean(),
  deltaNet: z.string().nullable(),
  deltaPercent: z.string().nullable(),
});
export type HrVyOpsVarianceDepartment = z.infer<typeof zHrVyOpsVarianceDepartment>;

export const zHrVyOpsVarianceMover = z.strictObject({
  alias: z.string().regex(/^E\d{1,3}$/),
  departmentAlias: z.string().regex(/^D\d+$/).nullable(),
  deltaPercent: z.string().nullable(),
  reasons: z.array(z.enum(HR_PAYROLL_VARIANCE_REASONS)).max(12),
});
export type HrVyOpsVarianceMover = z.infer<typeof zHrVyOpsVarianceMover>;

export const zHrVyOpsVarianceReasonCount = z.strictObject({
  reason: z.enum(HR_PAYROLL_VARIANCE_REASONS),
  count: z.number().int().nonnegative(),
});
export type HrVyOpsVarianceReasonCount = z.infer<typeof zHrVyOpsVarianceReasonCount>;

export const zHrVyOpsPayrollVarianceReviewPack = z.strictObject({
  kind: z.literal('payroll_variance_review_pack'),
  month: zHrMonth,
  hasRun: z.boolean(),
  runStatus: z.enum(HR_RUN_STATUSES).nullable(),
  hasBaseline: z.boolean(),
  baselineMonth: zHrMonth.nullable(),
  baselineStatus: z.enum(HR_RUN_STATUSES).nullable(),
  totalsSuppressed: z.boolean(),
  totals: z.strictObject({
    gross: zHrVyOpsVarianceMetric,
    net: zHrVyOpsVarianceMetric,
    employerCost: zHrVyOpsVarianceMetric,
    employeeInsurance: zHrVyOpsVarianceMetric,
    pit: zHrVyOpsVarianceMetric,
  }),
  headcount: z.strictObject({
    current: z.number().int().nonnegative(),
    baseline: z.number().int().nonnegative(),
    joiners: z.number().int().nonnegative(),
    leavers: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    flaggedCount: z.number().int().nonnegative(),
  }),
  departments: z.array(zHrVyOpsVarianceDepartment).max(HR_VY_OPS_VARIANCE_DEPARTMENTS_MAX),
  suppressedDepartmentCount: z.number().int().nonnegative(),
  reasonCounts: z.array(zHrVyOpsVarianceReasonCount).max(16),
  movers: z.array(zHrVyOpsVarianceMover).max(HR_PAYROLL_VARIANCE_AI_MOVERS_MAX),
  suppressedMoverCount: z.number().int().nonnegative(),
  totalMoverCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type HrVyOpsPayrollVarianceReviewPack = z.infer<typeof zHrVyOpsPayrollVarianceReviewPack>;

export const zHrVyOpsTimesheetAnomalyKindCount = z.strictObject({
  kind: z.enum(HR_ATTENDANCE_WORKBENCH_ANOMALY_KINDS),
  count: z.number().int().nonnegative(),
});
export type HrVyOpsTimesheetAnomalyKindCount = z.infer<typeof zHrVyOpsTimesheetAnomalyKindCount>;

export const zHrVyOpsTimesheetArt107WarningCount = z.strictObject({
  code: z.enum(HR_OT_CAP_WARNING_CODES),
  count: z.number().int().nonnegative(),
});
export type HrVyOpsTimesheetArt107WarningCount = z.infer<typeof zHrVyOpsTimesheetArt107WarningCount>;

export const zHrVyOpsTimesheetDepartment = z.strictObject({
  alias: z.string().regex(/^D\d+$/),
  isUnassigned: z.boolean(),
  headcount: z.number().int().nonnegative(),
  suppressed: z.boolean(),
  pendingCount: z.number().int().nonnegative().nullable(),
  confirmedCount: z.number().int().nonnegative().nullable(),
  disputedCount: z.number().int().nonnegative().nullable(),
  resolvedCount: z.number().int().nonnegative().nullable(),
  missingCheckoutCount: z.number().int().nonnegative().nullable(),
  lateCount: z.number().int().nonnegative().nullable(),
  earlyLeaveCount: z.number().int().nonnegative().nullable(),
  geofenceKioskAnomalyCount: z.number().int().nonnegative().nullable(),
  pendingCorrectionCount: z.number().int().nonnegative().nullable(),
  pendingOvertimeCount: z.number().int().nonnegative().nullable(),
  art107WarningCount: z.number().int().nonnegative().nullable(),
});
export type HrVyOpsTimesheetDepartment = z.infer<typeof zHrVyOpsTimesheetDepartment>;

export const zHrVyOpsTimesheetSignoffExceptionsPack = z.strictObject({
  kind: z.literal('timesheet_signoff_and_exceptions_pack'),
  month: zHrMonth,
  hasPeriod: z.boolean(),
  periodStatus: z.enum(HR_ATTENDANCE_WORKBENCH_TIMESHEET_STATUSES),
  payrollRunStatus: z.enum(HR_ATTENDANCE_WORKBENCH_PAYROLL_STATUSES),
  isGlobalPack: z.boolean(),
  canLockTimesheet: z.boolean(),
  signoff: z.strictObject({
    total: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    confirmed: z.number().int().nonnegative(),
    disputed: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
  }),
  exceptions: z.strictObject({
    totalBlockers: z.number().int().nonnegative(),
    missingCheckoutCount: z.number().int().nonnegative(),
    geofenceKioskAnomalyCount: z.number().int().nonnegative(),
    pendingCorrectionCount: z.number().int().nonnegative(),
    pendingOvertimeCount: z.number().int().nonnegative(),
    timesheetDisputeCount: z.number().int().nonnegative(),
    retainedLockBlockerCount: z.number().int().nonnegative(),
    lateCount: z.number().int().nonnegative(),
    earlyLeaveCount: z.number().int().nonnegative(),
    snapshotMissingCheckoutCount: z.number().int().nonnegative(),
    otCapRiskCount: z.number().int().nonnegative(),
    otCapNearRiskCount: z.number().int().nonnegative(),
  }),
  anomalyKinds: z.array(zHrVyOpsTimesheetAnomalyKindCount).max(8),
  art107Warnings: z.array(zHrVyOpsTimesheetArt107WarningCount).max(8),
  departments: z.array(zHrVyOpsTimesheetDepartment).max(HR_VY_OPS_TIMESHEET_DEPARTMENTS_MAX),
  suppressedDepartmentCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type HrVyOpsTimesheetSignoffExceptionsPack = z.infer<typeof zHrVyOpsTimesheetSignoffExceptionsPack>;

export const zHrVyOpsPitAnnualMonthRow = z.strictObject({
  month: zHrMonth,
  frozenRunCount: z.number().int().nonnegative(),
  status: z.enum(HR_PIT_ANNUAL_STATUSES),
  suppressed: z.boolean(),
  employeePit: z.string().nullable(),
  contractorPit: z.string().nullable(),
  expectedPit: z.string().nullable(),
  gl3335Credit: z.string().nullable(),
  gl3335Debit: z.string().nullable(),
  delta: z.string().nullable(),
});
export type HrVyOpsPitAnnualMonthRow = z.infer<typeof zHrVyOpsPitAnnualMonthRow>;

export const zHrVyOpsPitAnnualReconcilePack = z.strictObject({
  kind: z.literal('pit_annual_reconcile_pack'),
  taxYear: z.number().int().min(2020).max(2099),
  glAvailable: z.boolean(),
  status: z.enum(HR_PIT_ANNUAL_STATUSES),
  totalsSuppressed: z.boolean(),
  employeePitSuppressed: z.boolean(),
  contractorPitSuppressed: z.boolean(),
  totals: z.strictObject({
    employeePitTotal: z.string().nullable(),
    contractorPitTotal: z.string().nullable(),
    expectedTotalPit: z.string().nullable(),
    gl3335OpeningCredit: z.string().nullable(),
    gl3335OpeningDebit: z.string().nullable(),
    gl3335AnnualCredit: z.string().nullable(),
    gl3335AnnualDebit: z.string().nullable(),
    gl3335ClosingCredit: z.string().nullable(),
    gl3335ClosingDebit: z.string().nullable(),
    annualDelta: z.string().nullable(),
    unpaidRemaining: z.string().nullable(),
  }),
  discrepancies: z.strictObject({
    mismatchMonths: z.number().int().nonnegative(),
    unpostedMonths: z.number().int().nonnegative(),
    partialPaymentMonths: z.number().int().nonnegative(),
    matchedMonths: z.number().int().nonnegative(),
    notDueMonths: z.number().int().nonnegative(),
    frozenRunCount: z.number().int().nonnegative(),
  }),
  suppressedMonthCount: z.number().int().nonnegative(),
  checklist: z.strictObject({
    total: z.number().int().nonnegative(),
    eligible: z.number().int().nonnegative(),
    authorized: z.number().int().nonnegative(),
    pendingAuth: z.number().int().nonnegative(),
    declined: z.number().int().nonnegative(),
    missing03Tncn: z.number().int().nonnegative(),
    erasedCount: z.number().int().nonnegative(),
  }),
  months: z.array(zHrVyOpsPitAnnualMonthRow).max(12),
});
export type HrVyOpsPitAnnualReconcilePack = z.infer<typeof zHrVyOpsPitAnnualReconcilePack>;

export const zHrVyOpsBudgetScopeSummary = z.strictObject({
  alias: z.string().regex(/^[DB]\d+$/),
  headcount: z.number().int().nonnegative(),
  committedOfferCount: z.number().int().nonnegative(),
  approvedHeadcount: z.number().int().nonnegative(),
  hasBudget: z.boolean(),
  status: z.enum(HR_BUDGET_VARIANCE_STATUS_VALUES),
  actualSource: z.enum(['locked_run', 'draft_run', 'active_run_rate']),
  suppressed: z.boolean(),
  budgetCap: z.string().nullable(),
  actualPayroll: z.string().nullable(),
  committedOffers: z.string().nullable(),
  plannedHires: z.string().nullable(),
  actualPlusCommitted: z.string().nullable(),
  totalForecast: z.string().nullable(),
  varianceVsActual: z.string().nullable(),
  varianceVsCommitted: z.string().nullable(),
  varianceVsForecast: z.string().nullable(),
  utilizationActualPct: z.string().nullable(),
  utilizationCommittedPct: z.string().nullable(),
  utilizationForecastPct: z.string().nullable(),
});
export type HrVyOpsBudgetScopeSummary = z.infer<typeof zHrVyOpsBudgetScopeSummary>;

export const zHrVyOpsBudgetCostDeptRow = z.strictObject({
  alias: z.string().regex(/^C\d+$/),
  isUnassigned: z.boolean(),
  employeeCount: z.number().int().nonnegative(),
  suppressed: z.boolean(),
  grossPay: z.string().nullable(),
  employerInsurance: z.string().nullable(),
  employerUnionFee: z.string().nullable(),
  employerCost: z.string().nullable(),
  approvedTripExpenses: z.string().nullable(),
  totalPersonnelCost: z.string().nullable(),
});
export type HrVyOpsBudgetCostDeptRow = z.infer<typeof zHrVyOpsBudgetCostDeptRow>;

export const zHrVyOpsBudgetCostFunctionRow = z.strictObject({
  payFunction: z.enum(HR_PAY_FUNCTIONS),
  accountCode: z.string().min(1).max(32),
  employeeCount: z.number().int().nonnegative(),
  suppressed: z.boolean(),
  grossPay: z.string().nullable(),
  employerInsuranceAndUnion: z.string().nullable(),
  totalPersonnelCost: z.string().nullable(),
});
export type HrVyOpsBudgetCostFunctionRow = z.infer<typeof zHrVyOpsBudgetCostFunctionRow>;

export const zHrVyOpsPayrollBudgetDeptCostPack = z.strictObject({
  kind: z.literal('payroll_budget_and_dept_cost_pack'),
  month: zHrMonth,
  currency: z.string().min(1).max(8),
  budgetAvailable: z.boolean(),
  budgetTotalsSuppressed: z.boolean(),
  committedOffersSuppressed: z.boolean(),
  budgetOrg: z.strictObject({
    hasBudget: z.boolean(),
    status: z.enum(HR_BUDGET_VARIANCE_STATUS_VALUES),
    actualSource: z.enum(['locked_run', 'draft_run', 'active_run_rate']).nullable(),
    activeHeadcount: z.number().int().nonnegative(),
    committedOfferCount: z.number().int().nonnegative(),
    approvedHeadcount: z.number().int().nonnegative(),
    budgetCap: z.string().nullable(),
    actualPayroll: z.string().nullable(),
    committedOffers: z.string().nullable(),
    plannedHires: z.string().nullable(),
    actualPlusCommitted: z.string().nullable(),
    totalForecast: z.string().nullable(),
    varianceVsActual: z.string().nullable(),
    varianceVsCommitted: z.string().nullable(),
    varianceVsForecast: z.string().nullable(),
    utilizationActualPct: z.string().nullable(),
    utilizationCommittedPct: z.string().nullable(),
    utilizationForecastPct: z.string().nullable(),
  }),
  cashCliffsSuppressed: z.boolean(),
  cashCliffCount60d: z.number().int().nonnegative(),
  cashCliffReasons: z.array(z.enum(HR_BUDGET_CLIFF_REASON_VALUES)).max(8),
  overBudgetScopeCount: z.number().int().nonnegative(),
  nearCapScopeCount: z.number().int().nonnegative(),
  budgetDepartments: z.array(zHrVyOpsBudgetScopeSummary).max(HR_VY_OPS_BUDGET_SCOPES_MAX),
  budgetBranches: z.array(zHrVyOpsBudgetScopeSummary).max(HR_VY_OPS_BUDGET_SCOPES_MAX),
  suppressedBudgetDepartmentCount: z.number().int().nonnegative(),
  suppressedBudgetBranchCount: z.number().int().nonnegative(),
  deptCost: z.strictObject({
    payrollRunCount: z.number().int().nonnegative(),
    hasLockedRun: z.boolean(),
    totalsSuppressed: z.boolean(),
    tripExpensesSuppressed: z.boolean(),
    totalEmployeeCount: z.number().int().nonnegative(),
    grossPay: z.string().nullable(),
    employerInsurance: z.string().nullable(),
    employerUnionFee: z.string().nullable(),
    employerCost: z.string().nullable(),
    approvedTripExpenses: z.string().nullable(),
    totalPersonnelCost: z.string().nullable(),
    departments: z.array(zHrVyOpsBudgetCostDeptRow).max(HR_VY_OPS_BUDGET_SCOPES_MAX),
    suppressedDepartmentCount: z.number().int().nonnegative(),
    accountAllocations: z.array(zHrVyOpsBudgetCostFunctionRow).max(8),
    suppressedAllocationCount: z.number().int().nonnegative(),
  }),
  truncated: z.boolean(),
});
export type HrVyOpsPayrollBudgetDeptCostPack = z.infer<typeof zHrVyOpsPayrollBudgetDeptCostPack>;

export const zHrVyOpsContractorPayoutBucket = z.strictObject({
  payoutCount: z.number().int().nonnegative(),
  contractorCount: z.number().int().nonnegative(),
  suppressed: z.boolean(),
  grossAmount: z.string().nullable(),
  pitAmount: z.string().nullable(),
  netAmount: z.string().nullable(),
});
export type HrVyOpsContractorPayoutBucket = z.infer<typeof zHrVyOpsContractorPayoutBucket>;

export const zHrVyOpsContractorsRecruitingPack = z.strictObject({
  kind: z.literal('contractors_and_recruiting_pipeline_pack'),
  month: zHrMonth,
  taxYear: z.number().int().min(2020).max(2099),
  currency: z.string().min(1).max(8),
  isGlobalPack: z.boolean(),
  contractors: z.strictObject({
    activeContractorsCount: z.number().int().nonnegative(),
    residentActiveCount: z.number().int().nonnegative(),
    nonResidentActiveCount: z.number().int().nonnegative(),
    missingTaxCodeCount: z.number().int().nonnegative(),
    activeCommitment08Count: z.number().int().nonnegative(),
    missingCommitment08Count: z.number().int().nonnegative(),
    missingCommitment08WithUnpaidCount: z.number().int().nonnegative(),
    splitPaymentWarningPayoutCount: z.number().int().nonnegative(),
    erasedContractorsExcludedCount: z.number().int().nonnegative(),
    otherCurrencyUnpaidPayoutCount: z.number().int().nonnegative(),
    qtt052: z.strictObject({
      taxYear: z.number().int().min(2020).max(2099),
      available: z.boolean(),
      contractorCount: z.number().int().nonnegative(),
      residentCount: z.number().int().nonnegative(),
      nonResidentCount: z.number().int().nonnegative(),
      withCommitment08Count: z.number().int().nonnegative(),
      approvedOrPaidPayoutCount: z.number().int().nonnegative(),
    }),
    payouts: z.strictObject({
      pending: zHrVyOpsContractorPayoutBucket,
      approvedUnpaid: zHrVyOpsContractorPayoutBucket,
      totalUnpaid: zHrVyOpsContractorPayoutBucket,
    }),
  }),
  recruiting: z.strictObject({
    openRolesCount: z.number().int().nonnegative(),
    activeCandidatesCount: z.number().int().nonnegative(),
    stages: z.strictObject({
      applied: z.number().int().nonnegative(),
      screening: z.number().int().nonnegative(),
      interview: z.number().int().nonnegative(),
      offer: z.number().int().nonnegative(),
      hired: z.number().int().nonnegative(),
      rejected: z.number().int().nonnegative(),
    }),
    slaOverdueStagesCount: z.number().int().nonnegative(),
    slaOverdueScreeningCount: z.number().int().nonnegative(),
    slaOverdueInterviewCount: z.number().int().nonnegative(),
    overdueScorecardsCount: z.number().int().nonnegative(),
    expiringOffersCount: z.number().int().nonnegative(),
    acceptedNotHiredOffersCount: z.number().int().nonnegative(),
    missingOnboardingCount: z.number().int().nonnegative(),
    bottleneckCandidatesCount: z.number().int().nonnegative(),
    erasedExcludedCount: z.number().int().nonnegative(),
    timeToHire: z.strictObject({
      sampleSize: z.number().int().nonnegative(),
      suppressed: z.boolean(),
      avgDays: z.string().nullable(),
      medianDays: z.string().nullable(),
    }),
  }),
  truncated: z.boolean(),
});
export type HrVyOpsContractorsRecruitingPack = z.infer<typeof zHrVyOpsContractorsRecruitingPack>;

export const zHrVyOpsStaffExpenseBucket = z.strictObject({
  claimCount: z.number().int().nonnegative(),
  employeeCount: z.number().int().nonnegative(),
  suppressed: z.boolean(),
  amount: z.string().nullable(),
});
export type HrVyOpsStaffExpenseBucket = z.infer<typeof zHrVyOpsStaffExpenseBucket>;

export const zHrVyOpsCommissionBucket = z.strictObject({
  lineCount: z.number().int().nonnegative(),
  employeeCount: z.number().int().nonnegative(),
  suppressed: z.boolean(),
  amount: z.string().nullable(),
});
export type HrVyOpsCommissionBucket = z.infer<typeof zHrVyOpsCommissionBucket>;

export const zHrVyOpsOffboardingExpensesCommissionPack = z.strictObject({
  kind: z.literal('offboarding_expenses_and_commission_pack'),
  month: zHrMonth,
  currency: z.string().min(1).max(8),
  isGlobalPack: z.boolean(),
  offboarding: z.strictObject({
    employeeCount: z.number().int().nonnegative(),
    readyCount: z.number().int().nonnegative(),
    blockedCount: z.number().int().nonnegative(),
    erasedExcludedCount: z.number().int().nonnegative(),
    settlementSuppressed: z.boolean(),
    estimatedFinalPayNet: z.string().nullable(),
    unreturnedAssetsCount: z.number().int().nonnegative(),
    pendingTasksCount: z.number().int().nonnegative(),
    pendingExitJourneyItemsCount: z.number().int().nonnegative(),
    pendingLeaveRequestsCount: z.number().int().nonnegative(),
    pendingAttendanceCorrectionsCount: z.number().int().nonnegative(),
    unconfirmedTimesheetsCount: z.number().int().nonnegative(),
    openSalaryAdvancesCount: z.number().int().nonnegative(),
    unsyncedSettlementCount: z.number().int().nonnegative(),
    cert03IssuedCount: z.number().int().nonnegative(),
    cert03EligibleCount: z.number().int().nonnegative(),
    cert03MissingTaxCodeCount: z.number().int().nonnegative(),
    d02ReadyCount: z.number().int().nonnegative(),
    d02NeedsInsuranceNoCount: z.number().int().nonnegative(),
    d02ReportedCount: z.number().int().nonnegative(),
  }),
  staffExpenses: z.strictObject({
    erasedExcludedCount: z.number().int().nonnegative(),
    missingVatAboveThresholdCount: z.number().int().nonnegative(),
    softCapsSuppressed: z.boolean(),
    softCapAlertCount: z.number().int().nonnegative(),
    softCapExceededCount: z.number().int().nonnegative(),
    duplicateFlaggedCount: z.number().int().nonnegative(),
    invoiceTupleDuplicateCount: z.number().int().nonnegative(),
    receiptShaDuplicateCount: z.number().int().nonnegative(),
    vendorTupleDuplicateCount: z.number().int().nonnegative(),
    buckets: z.strictObject({
      draft: zHrVyOpsStaffExpenseBucket,
      submitted: zHrVyOpsStaffExpenseBucket,
      approvedUnsettled: zHrVyOpsStaffExpenseBucket,
      approvedSettled: zHrVyOpsStaffExpenseBucket,
      totalActive: zHrVyOpsStaffExpenseBucket,
    }),
  }),
  salesCommissions: z.strictObject({
    erasedExcludedCount: z.number().int().nonnegative(),
    rejectedCount: z.number().int().nonnegative(),
    cancelledCount: z.number().int().nonnegative(),
    clawbackDraftCount: z.number().int().nonnegative(),
    clawbackApprovedCount: z.number().int().nonnegative(),
    buckets: z.strictObject({
      draftCommission: zHrVyOpsCommissionBucket,
      draftClawback: zHrVyOpsCommissionBucket,
      approvedSynced: zHrVyOpsCommissionBucket,
      approvedUnsynced: zHrVyOpsCommissionBucket,
      totalApproved: zHrVyOpsCommissionBucket,
    }),
  }),
  truncated: z.boolean(),
});
export type HrVyOpsOffboardingExpensesCommissionPack = z.infer<
  typeof zHrVyOpsOffboardingExpensesCommissionPack
>;

export const zHrVyOpsCertCountCell = z.strictObject({
  suppressed: z.boolean(),
  recordCount: z.number().int().nonnegative().nullable(),
  employeeCount: z.number().int().nonnegative().nullable(),
});
export type HrVyOpsCertCountCell = z.infer<typeof zHrVyOpsCertCountCell>;

export const zHrVyOpsCertCategorySummary = z.strictObject({
  category: z.enum(HR_CERTIFICATE_CATEGORIES),
  suppressed: z.boolean(),
  validCount: z.number().int().nonnegative().nullable(),
  expiredCount: z.number().int().nonnegative().nullable(),
  expiringWithinHorizonCount: z.number().int().nonnegative().nullable(),
  missingEvidenceCount: z.number().int().nonnegative().nullable(),
});
export type HrVyOpsCertCategorySummary = z.infer<typeof zHrVyOpsCertCategorySummary>;

export const zHrVyOpsDisciplineFormSummary = z.strictObject({
  form: z.enum(HR_DISCIPLINE_FORMS),
  suppressed: z.boolean(),
  activeCount: z.number().int().nonnegative().nullable(),
  expungementDueNowCount: z.number().int().nonnegative().nullable(),
  expungementUpcomingCount: z.number().int().nonnegative().nullable(),
});
export type HrVyOpsDisciplineFormSummary = z.infer<typeof zHrVyOpsDisciplineFormSummary>;

export const zHrVyOpsCertificatesDisciplinePack = z.strictObject({
  kind: z.literal('certificates_and_discipline_compliance_pack'),
  horizonDays: zHrVyOpsCertHorizonBucket,
  isGlobalPack: z.boolean(),
  certificates: z.strictObject({
    activeEmployeeCount: z.number().int().nonnegative(),
    erasedExcludedCount: z.number().int().nonnegative(),
    validSuppressed: z.boolean(),
    /** Active certificate/training records (`status = 'valid'`, incl. in-progress/future-dated); null when suppressed or truncated. */
    validCount: z.number().int().nonnegative().nullable(),
    expired: zHrVyOpsCertCountCell,
    expiredMandatory: zHrVyOpsCertCountCell,
    expiringWithinHorizon: zHrVyOpsCertCountCell,
    expiring30d: zHrVyOpsCertCountCell,
    expiring60d: zHrVyOpsCertCountCell,
    missingEvidence: zHrVyOpsCertCountCell,
    missingEvidenceMandatory: zHrVyOpsCertCountCell,
    /** Active employees with no completed, effective certificate (`completion_status = 'completed' AND issued_on <= asOf`). */
    employeesWithoutValidCert: zHrVyOpsCertCountCell,
    categories: z.array(zHrVyOpsCertCategorySummary).max(16),
    suppressedCategoryCount: z.number().int().nonnegative(),
  }),
  discipline: z.strictObject({
    erasedExcludedCount: z.number().int().nonnegative(),
    suppressed: z.boolean(),
    active: zHrVyOpsCertCountCell,
    expungementDueNow: zHrVyOpsCertCountCell,
    expungementUpcoming: zHrVyOpsCertCountCell,
    missingHearingMetadata: zHrVyOpsCertCountCell,
    expunged: zHrVyOpsCertCountCell,
    byForm: z.array(zHrVyOpsDisciplineFormSummary).max(8),
    suppressedFormCount: z.number().int().nonnegative(),
  }),
  truncated: z.boolean(),
});
export type HrVyOpsCertificatesDisciplinePack = z.infer<
  typeof zHrVyOpsCertificatesDisciplinePack
>;

export const zHrVyOpsPackPayload = z.discriminatedUnion('kind', [
  zHrVyOpsPayrollClosePack,
  zHrVyOpsProbationContractPack,
  zHrVyOpsJourneyGapsPack,
  zHrVyOpsAttendanceTriagePack,
  zHrVyOpsBhxhGlReconcilePack,
  zHrVyOpsPayrollVarianceReviewPack,
  zHrVyOpsTimesheetSignoffExceptionsPack,
  zHrVyOpsPitAnnualReconcilePack,
  zHrVyOpsPayrollBudgetDeptCostPack,
  zHrVyOpsContractorsRecruitingPack,
  zHrVyOpsOffboardingExpensesCommissionPack,
  zHrVyOpsCertificatesDisciplinePack,
]);
export type HrVyOpsPackPayload = z.infer<typeof zHrVyOpsPackPayload>;

export const zHrVyOpsDispatchInput = z.strictObject({
  kind: zHrVyOpsDispatchKind,
  legalEntityId: zId.optional(),
  month: zHrMonth.optional(),
  baselineMonth: zHrMonth.optional(),
  horizonDays: z.number().int().min(1).max(HR_VY_OPS_HORIZON_MAX).default(HR_VY_OPS_HORIZON_DEFAULT),
  journeyFilter: z.enum(['all', 'onboarding', 'exit']).default('all'),
  stageTasks: z.boolean().default(false),
  language: z.enum(['vi', 'en']).default('vi'),
  idempotencyKey: zHrVyOpsDispatchKey.optional(),
  expectedOwnerUserId: zId.nullable().optional(),
  taintedAiInput: z.boolean().default(false),
}).superRefine((input, ctx) => {
  if (
    input.kind === 'certificates_and_discipline_compliance_pack' &&
    !isHrVyOpsCertHorizonBucket(input.horizonDays)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['horizonDays'],
      message: 'Pack #12 horizonDays must be one of 30, 60, or 90',
    });
  }
});
export type HrVyOpsDispatchInput = z.input<typeof zHrVyOpsDispatchInput>;

export const zHrVyOpsDispatchRpcInput = z.strictObject({
  kind: zHrVyOpsDispatchKind.optional(),
  taskText: z.string().max(HR_VY_OPS_TASK_MAX_CHARS).optional(),
  legalEntityId: zId.optional(),
  month: zHrMonth.optional(),
  baselineMonth: zHrMonth.optional(),
  // Keep optional without defaults so natural-language routing preserves extracted horizon/filter.
  horizonDays: z.number().int().min(1).max(HR_VY_OPS_HORIZON_MAX).optional(),
  journeyFilter: z.enum(['all', 'onboarding', 'exit']).optional(),
  stageTasks: z.boolean().default(false),
  language: z.enum(['vi', 'en']).default('vi'),
  idempotencyKey: zHrVyOpsDispatchKey.optional(),
  expectedOwnerUserId: zId.nullable().optional(),
}).superRefine((input, ctx) => {
  if (
    input.kind === 'certificates_and_discipline_compliance_pack' &&
    input.horizonDays !== undefined &&
    !isHrVyOpsCertHorizonBucket(input.horizonDays)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['horizonDays'],
      message: 'Pack #12 horizonDays must be one of 30, 60, or 90',
    });
  }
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
