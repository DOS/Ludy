// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for HR Stage 42 S42-1 (#12350) & S42-2 (#12351):
// 3-Step Guided Payroll Run readiness aggregator, idempotent batch sync/publish,
// 4 deterministic llmCost: 0 Ly checks, and metered guided brief / AI status schemas.
import { z } from 'zod';
import { HR_PAYROLL_BLOCKING_FIELD_KEYS } from './hr.ts';
import {
  HR_LINE_FLAGS,
  HR_RUN_STATUSES,
  zHrDays,
  zHrMonth,
} from './hr-payroll.ts';
import { HR_TIMESHEET_PERIOD_STATUSES } from './hr-stage19.ts';
import {
  HR_PAYROLL_VARIANCE_REASONS,
  zHrPayrollVarianceComponentDeltas,
  zHrPayrollVarianceHeadcount,
  zHrPayrollVarianceTotals,
} from './hr-stage20.ts';
import { zId, zLocalizationPack } from './schemas.ts';

export const HR_GUIDED_PAYROLL_STEPS = [1, 2, 3] as const;
export type HrGuidedPayrollStep = (typeof HR_GUIDED_PAYROLL_STEPS)[number];

export const HR_GUIDED_PAYROLL_RUN_STATES = ['missing', ...HR_RUN_STATUSES] as const;
export type HrGuidedPayrollRunState = (typeof HR_GUIDED_PAYROLL_RUN_STATES)[number];

export const HR_GUIDED_PAYROLL_OBSTACLES = [
  'no_lines',
  'refused_lines',
  'rules_commentary',
  'stale_lines',
  'unsynced_commissions',
  'scheduled_pay_changes_due',
] as const;
export type HrGuidedPayrollObstacle = (typeof HR_GUIDED_PAYROLL_OBSTACLES)[number];

export const HR_GUIDED_TIMESHEET_STATES = ['unopened', ...HR_TIMESHEET_PERIOD_STATUSES] as const;
export type HrGuidedTimesheetState = (typeof HR_GUIDED_TIMESHEET_STATES)[number];

export const HR_GUIDED_SYNC_SOURCES = [
  'leave',
  'overtime',
  'stage6b',
  'stage8c',
  'attendance_pay',
  'commission',
  'recalculate',
] as const;
export type HrGuidedSyncSource = (typeof HR_GUIDED_SYNC_SOURCES)[number];

export const HR_GUIDED_SYNC_STATUSES = ['synced', 'skipped', 'empty', 'blocked'] as const;
export type HrGuidedSyncStatus = (typeof HR_GUIDED_SYNC_STATUSES)[number];

export const HR_GUIDED_PAYROLL_CHECK_CODES = [
  'guided_unsynced_inputs',
  'guided_onboarding_payroll_blockers',
  'guided_variance_outlier',
  'guided_compliance_blockers',
] as const;
export type HrGuidedPayrollCheckCode = (typeof HR_GUIDED_PAYROLL_CHECK_CODES)[number];

export const HR_GUIDED_PAYROLL_CHECK_SEVERITIES = ['info', 'warn', 'block'] as const;
export type HrGuidedPayrollCheckSeverity = (typeof HR_GUIDED_PAYROLL_CHECK_SEVERITIES)[number];

export const HR_GUIDED_PAYROLL_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
] as const;
export type HrGuidedPayrollBriefAiReason = (typeof HR_GUIDED_PAYROLL_BRIEF_AI_REASONS)[number];

export const HR_GUIDED_ONBOARDING_BLOCKERS_MAX = 100;
export const HR_GUIDED_VARIANCE_ROWS_MAX = 200;

export const zHrPayrollGuidedDeterministicCheck = z.strictObject({
  code: z.enum(HR_GUIDED_PAYROLL_CHECK_CODES),
  severity: z.enum(HR_GUIDED_PAYROLL_CHECK_SEVERITIES),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  aliases: z.array(z.string()),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrPayrollGuidedDeterministicCheck = z.infer<typeof zHrPayrollGuidedDeterministicCheck>;

export const zHrPayrollGuidedStateAsk = z.strictObject({
  runId: zId.optional(),
  month: zHrMonth.optional(),
  legalEntityId: zId.optional(),
});
export type HrPayrollGuidedStateAsk = z.input<typeof zHrPayrollGuidedStateAsk>;

export const zHrPayrollGuidedRunMeta = z.strictObject({
  runId: zId.nullable(),
  status: z.enum(HR_GUIDED_PAYROLL_RUN_STATES),
  month: zHrMonth,
  currency: z.string(),
  localizationPack: zLocalizationPack,
  fingerprint: z.string().nullable(),
  workingDays: z.string(),
  approvable: z.boolean(),
  obstacles: z.array(z.enum(HR_GUIDED_PAYROLL_OBSTACLES)),
  approvedAt: z.string().nullable(),
  headcount: z.number().int().nonnegative(),
});
export type HrPayrollGuidedRunMeta = z.infer<typeof zHrPayrollGuidedRunMeta>;

export const zHrPayrollGuidedSources = z.strictObject({
  timesheetStatus: z.enum(HR_GUIDED_TIMESHEET_STATES),
  leaveApproved: z.number().int().nonnegative(),
  leavePending: z.number().int().nonnegative(),
  overtimeApproved: z.number().int().nonnegative(),
  overtimePending: z.number().int().nonnegative(),
  stage6bPendingSync: z.number().int().nonnegative(),
  stage8cAllowances: z.number().int().nonnegative(),
  attendancePayReady: z.boolean(),
  unsyncedCommissions: z.number().int().nonnegative(),
  scheduledPayChangesDue: z.number().int().nonnegative(),
  globalDeductionRulesCount: z.number().int().nonnegative(),
});
export type HrPayrollGuidedSources = z.infer<typeof zHrPayrollGuidedSources>;

export const zHrPayrollGuidedOnboardingBlocker = z.strictObject({
  employeeId: zId,
  displayName: z.string(),
  payrollBlockingMissing: z.array(z.enum(HR_PAYROLL_BLOCKING_FIELD_KEYS)),
  completenessDone: z.number().int().nonnegative(),
  completenessTotal: z.number().int().nonnegative(),
});
export type HrPayrollGuidedOnboardingBlocker = z.infer<typeof zHrPayrollGuidedOnboardingBlocker>;

export const zHrPayrollGuidedInputsStep = z.strictObject({
  run: zHrPayrollGuidedRunMeta,
  sources: zHrPayrollGuidedSources,
  onboardingBlockers: z.array(zHrPayrollGuidedOnboardingBlocker),
  onboardingBlockersTotal: z.number().int().nonnegative(),
  onboardingBlockersTruncated: z.boolean(),
});
export type HrPayrollGuidedInputsStep = z.infer<typeof zHrPayrollGuidedInputsStep>;

export const zHrPayrollGuidedVarianceRow = z.strictObject({
  lineId: zId.nullable(),
  employeeId: zId,
  employeeName: z.string(),
  currentGross: z.string(),
  currentNet: z.string(),
  priorNet: z.string(),
  deltaNet: z.string(),
  deltaPercent: z.string().nullable(),
  componentDeltas: zHrPayrollVarianceComponentDeltas,
  reasons: z.array(z.enum(HR_PAYROLL_VARIANCE_REASONS)),
  flags: z.array(z.enum(HR_LINE_FLAGS)),
  editable: z.boolean(),
});
export type HrPayrollGuidedVarianceRow = z.infer<typeof zHrPayrollGuidedVarianceRow>;

export const zHrPayrollGuidedVarianceStep = z.strictObject({
  hasRun: z.boolean(),
  baselineRunId: zId.nullable(),
  baselineMonth: zHrMonth.nullable(),
  totals: zHrPayrollVarianceTotals,
  headcount: zHrPayrollVarianceHeadcount,
  rows: z.array(zHrPayrollGuidedVarianceRow),
  totalRowCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  checks: z.array(zHrPayrollGuidedDeterministicCheck),
});
export type HrPayrollGuidedVarianceStep = z.infer<typeof zHrPayrollGuidedVarianceStep>;

export const zHrPayrollGuidedPayslipReadiness = z.strictObject({
  receipts: z.strictObject({
    eligibleCount: z.number().int().nonnegative(),
    publishedCount: z.number().int().nonnegative(),
    viewedCount: z.number().int().nonnegative(),
    confirmedCount: z.number().int().nonnegative(),
    disputedCount: z.number().int().nonnegative(),
  }),
  email: z.strictObject({
    totalEligible: z.number().int().nonnegative(),
    readyToSend: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    sent: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    skippedNoEmail: z.number().int().nonnegative(),
  }),
  chat: z.strictObject({
    enabledChannelsCount: z.number().int().nonnegative(),
    eligibleCount: z.number().int().nonnegative(),
    optedInCount: z.number().int().nonnegative(),
    notifiedCount: z.number().int().nonnegative(),
  }),
});
export type HrPayrollGuidedPayslipReadiness = z.infer<typeof zHrPayrollGuidedPayslipReadiness>;

export const zHrPayrollGuidedPayoutHandoff = z.strictObject({
  showVietQr: z.boolean(),
  payableCount: z.number().int().nonnegative(),
  bankReadyCount: z.number().int().nonnegative(),
  missingBankCount: z.number().int().nonnegative(),
  financeInstalled: z.boolean(),
  glPosted: z.boolean(),
});
export type HrPayrollGuidedPayoutHandoff = z.infer<typeof zHrPayrollGuidedPayoutHandoff>;

export const zHrPayrollGuidedFinalizeStep = z.strictObject({
  canApprove: z.boolean(),
  requiresFlagAck: z.boolean(),
  flaggedCount: z.number().int().nonnegative(),
  staleCount: z.number().int().nonnegative(),
  refusedCount: z.number().int().nonnegative(),
  blockingRulesCount: z.number().int().nonnegative(),
  payslips: zHrPayrollGuidedPayslipReadiness,
  payout: zHrPayrollGuidedPayoutHandoff,
});
export type HrPayrollGuidedFinalizeStep = z.infer<typeof zHrPayrollGuidedFinalizeStep>;

export const zHrPayrollGuidedStateResult = z.strictObject({
  legalEntityId: zId,
  employerName: z.string(),
  month: zHrMonth,
  recommendedStep: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  inputs: zHrPayrollGuidedInputsStep,
  variance: zHrPayrollGuidedVarianceStep,
  finalize: zHrPayrollGuidedFinalizeStep,
});
export type HrPayrollGuidedStateResult = z.infer<typeof zHrPayrollGuidedStateResult>;

// ---------------------------------------------------------------------------
// Idempotent batch sync (`hr.payroll.guided.sync_all`)
// ---------------------------------------------------------------------------

export const zHrPayrollGuidedSyncAllInput = z
  .strictObject({
    runId: zId.optional(),
    month: zHrMonth.optional(),
    legalEntityId: zId.optional(),
    openIfMissing: z.boolean().optional(),
    workingDays: zHrDays.optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.runId && !val.month) {
      ctx.addIssue({
        code: 'custom',
        path: ['month'],
        message: 'Either runId or month is required',
      });
    }
  });
export type HrPayrollGuidedSyncAllInput = z.input<typeof zHrPayrollGuidedSyncAllInput>;

export const zHrPayrollGuidedSyncSourceResult = z.strictObject({
  source: z.enum(HR_GUIDED_SYNC_SOURCES),
  status: z.enum(HR_GUIDED_SYNC_STATUSES),
  updatedLines: z.number().int().nonnegative(),
  skippedManualOverrides: z.number().int().nonnegative(),
  messageCode: z.string().optional(),
});
export type HrPayrollGuidedSyncSourceResult = z.infer<typeof zHrPayrollGuidedSyncSourceResult>;

// Zero-PII, money-free response safe for `ludy_kernel.idempotency_key.response`.
export const zHrPayrollGuidedSyncAllResult = z.strictObject({
  runId: zId,
  legalEntityId: zId,
  month: zHrMonth,
  openedRun: z.boolean(),
  fingerprint: z.string(),
  totalUpdatedLines: z.number().int().nonnegative(),
  totalSkippedManualOverrides: z.number().int().nonnegative(),
  sources: z.array(zHrPayrollGuidedSyncSourceResult),
});
export type HrPayrollGuidedSyncAllResult = z.infer<typeof zHrPayrollGuidedSyncAllResult>;

// ---------------------------------------------------------------------------
// Idempotent 3-channel payslip publish (`hr.payroll.guided.publish_payslips`)
// ---------------------------------------------------------------------------

export const zHrPayrollGuidedPublishPayslipsInput = z.strictObject({
  runId: zId,
  publishReceipts: z.boolean().default(true),
  sendEmails: z.boolean().default(false),
  notifyChat: z.boolean().default(false),
});
export type HrPayrollGuidedPublishPayslipsInput = z.input<typeof zHrPayrollGuidedPublishPayslipsInput>;

// Zero-PII, money-free counters safe for `ludy_kernel.idempotency_key.response`.
export const zHrPayrollGuidedPublishPayslipsResult = z.strictObject({
  runId: zId,
  month: zHrMonth,
  receiptsPublished: z.number().int().nonnegative(),
  receiptsAlreadyPublished: z.number().int().nonnegative(),
  emailsQueued: z.number().int().nonnegative(),
  emailsAlreadySent: z.number().int().nonnegative(),
  emailsSkippedNoEmail: z.number().int().nonnegative(),
  emailsSkippedInFlight: z.number().int().nonnegative(),
  emailsSkippedFailed: z.number().int().nonnegative(),
  emailsSuppressed: z.number().int().nonnegative(),
  chatQueued: z.number().int().nonnegative(),
  chatAlreadyNotified: z.number().int().nonnegative(),
  chatOptedIn: z.number().int().nonnegative(),
});
export type HrPayrollGuidedPublishPayslipsResult = z.infer<typeof zHrPayrollGuidedPublishPayslipsResult>;

// ---------------------------------------------------------------------------
// Stage 42 S42-2 (#12351) pre-registered Ly guided brief & AI status contracts
// (keeps S42-2 free of shared-core contract edits)
// ---------------------------------------------------------------------------

export const zHrPayrollGuidedAiStatusInput = z.strictObject({});
export type HrPayrollGuidedAiStatusInput = z.input<typeof zHrPayrollGuidedAiStatusInput>;

export const zHrPayrollGuidedAiStatusResult = z.strictObject({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrPayrollGuidedAiStatusResult = z.infer<typeof zHrPayrollGuidedAiStatusResult>;

export const zHrPayrollGuidedBriefAsk = z.strictObject({
  runId: zId.optional(),
  month: zHrMonth.optional(),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type HrPayrollGuidedBriefAsk = z.input<typeof zHrPayrollGuidedBriefAsk>;

export const zHrPayrollGuidedBriefResult = z.strictObject({
  runId: zId.nullable(),
  month: zHrMonth,
  currency: z.string(),
  localizationPack: zLocalizationPack,
  recommendedStep: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  checks: z.array(zHrPayrollGuidedDeterministicCheck),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_GUIDED_PAYROLL_BRIEF_AI_REASONS),
  }),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrPayrollGuidedBriefResult = z.infer<typeof zHrPayrollGuidedBriefResult>;

export const zHrPayrollGuidedBriefAuditInput = z.strictObject({
  runId: zId.nullable(),
  month: zHrMonth,
  currency: z.string(),
  lang: z.enum(['vi', 'en']),
  aiOk: z.boolean(),
  aiOutcome: z.enum(HR_GUIDED_PAYROLL_BRIEF_AI_REASONS),
  checkCount: z.number().int().nonnegative(),
  flaggedCheckCount: z.number().int().nonnegative(),
});
export type HrPayrollGuidedBriefAuditInput = z.infer<typeof zHrPayrollGuidedBriefAuditInput>;
