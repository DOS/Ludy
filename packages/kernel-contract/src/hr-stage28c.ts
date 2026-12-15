// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28C (S28C-1, #9005): Unified Monthly Payroll Close Hub schemas and zero-PII metered
// Ly pre-disbursement audit contract.
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { HR_TIMESHEET_FREEZE_PERIOD_STATES } from './hr-stage19.ts';
import { zId } from './schemas.ts';

export const HR_PAYROLL_CLOSE_OVERALL_STATUSES = [
  'blocked',
  'attention',
  'ready',
  'closed',
] as const;
export type HrPayrollCloseOverallStatus = (typeof HR_PAYROLL_CLOSE_OVERALL_STATUSES)[number];

export const HR_PAYROLL_CLOSE_GATE_IDS = [
  'run_approval',
  'preclose_inputs',
  'gl_reconcile',
  'bhxh_c12',
  'disbursement_bank',
  'payslip_delivery',
] as const;
export type HrPayrollCloseGateId = (typeof HR_PAYROLL_CLOSE_GATE_IDS)[number];

export const HR_PAYROLL_CLOSE_STEP_STATUSES = [
  'done',
  'warning',
  'blocked',
  'pending',
] as const;
export type HrPayrollCloseStepStatus = (typeof HR_PAYROLL_CLOSE_STEP_STATUSES)[number];

export const HR_PAYROLL_CLOSE_RUN_STATES = [
  'missing',
  'draft',
  'approved',
  'paid',
  'closed',
] as const;
export type HrPayrollCloseRunState = (typeof HR_PAYROLL_CLOSE_RUN_STATES)[number];

export const HR_PAYROLL_CLOSE_GL_STATUSES = [
  'matched',
  'mismatch',
  'unposted',
  'not_ready',
  'finance_unavailable',
] as const;
export type HrPayrollCloseGlStatus = (typeof HR_PAYROLL_CLOSE_GL_STATUSES)[number];

export const HR_PAYROLL_CLOSE_BHXH_STATUSES = [
  'matched',
  'mismatch',
  'missing_c12',
  'not_ready',
] as const;
export type HrPayrollCloseBhxhStatus = (typeof HR_PAYROLL_CLOSE_BHXH_STATUSES)[number];

export const HR_PAYROLL_CLOSE_PAYMENT_VOUCHER_STATUSES = [
  'verified',
  'prepared',
  'unpaid',
  'not_ready',
  'finance_unavailable',
] as const;
export type HrPayrollClosePaymentVoucherStatus =
  (typeof HR_PAYROLL_CLOSE_PAYMENT_VOUCHER_STATUSES)[number];

export const HR_PAYROLL_CLOSE_TARGET_ROUTES = [
  '/hr/payroll',
  '/hr/declarations',
  '/hr/attendance',
] as const;
export type HrPayrollCloseTargetRoute = (typeof HR_PAYROLL_CLOSE_TARGET_ROUTES)[number];

export const HR_PAYROLL_CLOSE_AI_MODES = [
  'used',
  'off',
  'over_budget',
  'error',
] as const;
export type HrPayrollCloseAiMode = (typeof HR_PAYROLL_CLOSE_AI_MODES)[number];

export const zHrPayrollCloseHubReadInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
});
export type HrPayrollCloseHubReadInput = z.input<typeof zHrPayrollCloseHubReadInput>;

export const zHrPayrollCloseRunTotals = z.object({
  gross: z.string(),
  employeeInsurance: z.string(),
  pit: z.string(),
  net: z.string(),
  employerCost: z.string(),
});
export type HrPayrollCloseRunTotals = z.infer<typeof zHrPayrollCloseRunTotals>;

export const zHrPayrollCloseGateRunApproval = z.object({
  runState: z.enum(HR_PAYROLL_CLOSE_RUN_STATES),
  runId: zId.nullable(),
  headcount: z.number().int().nonnegative(),
  refusedLinesCount: z.number().int().nonnegative(),
  totals: zHrPayrollCloseRunTotals,
  hasPriorApprovedRun: z.boolean(),
  varianceWarningCount: z.number().int().nonnegative(),
  varianceAnomalyCount: z.number().int().nonnegative(),
});
export type HrPayrollCloseGateRunApproval = z.infer<typeof zHrPayrollCloseGateRunApproval>;

export const zHrPayrollCloseGatePrecloseInputs = z.object({
  pendingLeaveCount: z.number().int().nonnegative(),
  pendingOvertimeCount: z.number().int().nonnegative(),
  pendingAttendanceCorrectionsCount: z.number().int().nonnegative(),
  timesheetPeriodStatus: z.enum(HR_TIMESHEET_FREEZE_PERIOD_STATES),
  timesheetFrozen: z.boolean(),
  unsettledOffboardingCount: z.number().int().nonnegative(),
});
export type HrPayrollCloseGatePrecloseInputs = z.infer<typeof zHrPayrollCloseGatePrecloseInputs>;

export const zHrPayrollCloseGateGlReconcile = z.object({
  status: z.enum(HR_PAYROLL_CLOSE_GL_STATUSES),
  voucherPosted: z.boolean(),
  glTotalDelta: z.string(),
});
export type HrPayrollCloseGateGlReconcile = z.infer<typeof zHrPayrollCloseGateGlReconcile>;

export const zHrPayrollCloseGateBhxhC12 = z.object({
  status: z.enum(HR_PAYROLL_CLOSE_BHXH_STATUSES),
  c12Imported: z.boolean(),
  c12TotalDelta: z.string(),
  d02MovementCount: z.number().int().nonnegative(),
  missingInsuranceNumberCount: z.number().int().nonnegative(),
});
export type HrPayrollCloseGateBhxhC12 = z.infer<typeof zHrPayrollCloseGateBhxhC12>;

export const zHrPayrollCloseGateDisbursementBank = z.object({
  payableCount: z.number().int().nonnegative(),
  bankReadyCount: z.number().int().nonnegative(),
  missingBankCount: z.number().int().nonnegative(),
  hasBankTemplate: z.boolean(),
  paymentVoucherStatus: z.enum(HR_PAYROLL_CLOSE_PAYMENT_VOUCHER_STATUSES),
});
export type HrPayrollCloseGateDisbursementBank = z.infer<
  typeof zHrPayrollCloseGateDisbursementBank
>;

export const zHrPayrollCloseGatePayslipDelivery = z.object({
  publishedCount: z.number().int().nonnegative(),
  confirmedCount: z.number().int().nonnegative(),
  disputedCount: z.number().int().nonnegative(),
  emailedCount: z.number().int().nonnegative(),
  failedEmailCount: z.number().int().nonnegative(),
});
export type HrPayrollCloseGatePayslipDelivery = z.infer<typeof zHrPayrollCloseGatePayslipDelivery>;

export const zHrPayrollCloseStep = z.object({
  id: z.enum(HR_PAYROLL_CLOSE_GATE_IDS),
  status: z.enum(HR_PAYROLL_CLOSE_STEP_STATUSES),
  blockingCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  targetRoute: z.enum(HR_PAYROLL_CLOSE_TARGET_ROUTES),
  targetSectionAnchor: z.string(),
});
export type HrPayrollCloseStep = z.infer<typeof zHrPayrollCloseStep>;

export const zHrPayrollCloseHubResult = z.object({
  month: zHrMonth,
  legalEntityId: zId,
  legalEntityName: z.string(),
  overallStatus: z.enum(HR_PAYROLL_CLOSE_OVERALL_STATUSES),
  completedStagesCount: z.number().int().min(0).max(6),
  readinessPct: z.number().int().min(0).max(100),
  blockingCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  steps: z.array(zHrPayrollCloseStep),
  gates: z.object({
    runApproval: zHrPayrollCloseGateRunApproval,
    precloseInputs: zHrPayrollCloseGatePrecloseInputs,
    glReconcile: zHrPayrollCloseGateGlReconcile,
    bhxhC12: zHrPayrollCloseGateBhxhC12,
    disbursementBank: zHrPayrollCloseGateDisbursementBank,
    payslipDelivery: zHrPayrollCloseGatePayslipDelivery,
  }),
});
export type HrPayrollCloseHubResult = z.infer<typeof zHrPayrollCloseHubResult>;

export const zHrPayrollCloseHubAiStatusInput = z.strictObject({
  legalEntityId: zId.optional(),
});
export type HrPayrollCloseHubAiStatusInput = z.input<typeof zHrPayrollCloseHubAiStatusInput>;

export const zHrPayrollCloseHubAiStatusResult = z.object({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrPayrollCloseHubAiStatusResult = z.infer<typeof zHrPayrollCloseHubAiStatusResult>;

export const zHrPayrollCloseHubAiAuditCommandInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
  overallStatus: z.enum(HR_PAYROLL_CLOSE_OVERALL_STATUSES),
  aiMode: z.enum(HR_PAYROLL_CLOSE_AI_MODES),
  blockingCount: z.number().int().nonnegative().max(10000),
  warningCount: z.number().int().nonnegative().max(10000),
});
export type HrPayrollCloseHubAiAuditCommandInput = z.input<
  typeof zHrPayrollCloseHubAiAuditCommandInput
>;

export const zHrPayrollCloseHubAuditInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrPayrollCloseHubAuditInput = z.input<typeof zHrPayrollCloseHubAuditInput>;

export const zHrPayrollCloseHubAuditResult = z.object({
  ai: z.enum(HR_PAYROLL_CLOSE_AI_MODES),
  tainted: z.literal(true),
  month: zHrMonth,
  legalEntityId: zId,
  overallStatus: z.enum(HR_PAYROLL_CLOSE_OVERALL_STATUSES),
  completedStagesCount: z.number().int().min(0).max(6),
  readinessPct: z.number().int().min(0).max(100),
  blockingCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrPayrollCloseHubAuditResult = z.infer<typeof zHrPayrollCloseHubAuditResult>;
