// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 26 (S26-1, #8608): BHXH/BHYT/BHTN/KPCD fund-by-fund reconciliation (3383/3384/3385-3386/3382),
// C12 variance, D02-LT movement counts, TK1-TS readiness, and metered zero-PII Ly explainer contract.
import { z } from 'zod';
import { PAYROLL_REGIMES, zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_BHXH_FUND_CODES = ['social', 'health', 'unemployment', 'union'] as const;
export type HrBhxhFundCode = (typeof HR_BHXH_FUND_CODES)[number];

export const HR_BHXH_FUND_STATUSES = [
  'matched',
  'partial_payment',
  'mismatch',
  'unposted',
  'not_due',
] as const;
export type HrBhxhFundStatus = (typeof HR_BHXH_FUND_STATUSES)[number];

export const HR_BHXH_RECONCILE_AI_STATES = ['used', 'off', 'over_budget', 'error'] as const;
export type HrBhxhReconcileAiState = (typeof HR_BHXH_RECONCILE_AI_STATES)[number];

export const zHrPayrollBhxhReconcileReadInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
});
export type HrPayrollBhxhReconcileReadInput = z.input<typeof zHrPayrollBhxhReconcileReadInput>;

export const zHrPayrollBhxhReconcileFundRow = z.object({
  fund: z.enum(HR_BHXH_FUND_CODES),
  accountCode: z.string(),
  payrollEmployee: z.string(),
  payrollEmployer: z.string(),
  payrollTotal: z.string(),
  glCredit: z.string(),
  glDebit: z.string(),
  glClosingCredit: z.string(),
  delta: z.string(),
  unpaidRemaining: z.string(),
  status: z.enum(HR_BHXH_FUND_STATUSES),
});
export type HrPayrollBhxhReconcileFundRow = z.infer<typeof zHrPayrollBhxhReconcileFundRow>;

export const zHrPayrollBhxhReconcileC12 = z.object({
  imported: z.boolean(),
  reconcileId: zId.nullable(),
  status: z.string().nullable(),
  c12Total: z.string(),
  payrollBhxhTotal: z.string(),
  diffTotal: z.string(),
  missingCount: z.number().int().nonnegative(),
  extraCount: z.number().int().nonnegative(),
  diffCount: z.number().int().nonnegative(),
});
export type HrPayrollBhxhReconcileC12 = z.infer<typeof zHrPayrollBhxhReconcileC12>;

export const zHrPayrollBhxhReconcileMovements = z.object({
  d02Increase: z.number().int().nonnegative(),
  d02Adjust: z.number().int().nonnegative(),
  d02Decrease: z.number().int().nonnegative(),
  d02Total: z.number().int().nonnegative(),
});
export type HrPayrollBhxhReconcileMovements = z.infer<typeof zHrPayrollBhxhReconcileMovements>;

export const zHrPayrollBhxhReconcileTk1Ts = z.object({
  activeEmployeeCount: z.number().int().nonnegative(),
  withInsuranceCount: z.number().int().nonnegative(),
  missingInsuranceCount: z.number().int().nonnegative(),
  erasedCount: z.number().int().nonnegative(),
});
export type HrPayrollBhxhReconcileTk1Ts = z.infer<typeof zHrPayrollBhxhReconcileTk1Ts>;

export const zHrPayrollBhxhReconcileResult = z.object({
  month: zHrMonth,
  legalEntityId: zId,
  legalEntityName: z.string(),
  regime: z.enum(PAYROLL_REGIMES),
  glAvailable: z.boolean(),
  glWarning: z.string().nullable(),
  approvedRunCount: z.number().int().nonnegative(),
  payrollEmployeeTotal: z.string(),
  payrollEmployerTotal: z.string(),
  payrollUnionFeeTotal: z.string(),
  payrollTotalInsurance: z.string(),
  funds: z.array(zHrPayrollBhxhReconcileFundRow),
  c12: zHrPayrollBhxhReconcileC12,
  movements: zHrPayrollBhxhReconcileMovements,
  tk1ts: zHrPayrollBhxhReconcileTk1Ts,
});
export type HrPayrollBhxhReconcileResult = z.infer<typeof zHrPayrollBhxhReconcileResult>;

export const zHrPayrollBhxhReconcileExplainInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrPayrollBhxhReconcileExplainInput = z.input<typeof zHrPayrollBhxhReconcileExplainInput>;

export const zHrPayrollBhxhReconcileAiAuditInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId,
  regime: z.enum(PAYROLL_REGIMES),
  outcome: z.enum(HR_BHXH_RECONCILE_AI_STATES),
  language: z.enum(['vi', 'en']),
  mismatchCount: z.number().int().nonnegative(),
  unpostedCount: z.number().int().nonnegative(),
  c12Imported: z.boolean(),
  missingInsuranceCount: z.number().int().nonnegative(),
});
export type HrPayrollBhxhReconcileAiAuditInput = z.input<typeof zHrPayrollBhxhReconcileAiAuditInput>;

export const zHrPayrollBhxhReconcileExplainResult = z.object({
  ai: z.enum(HR_BHXH_RECONCILE_AI_STATES),
  tainted: z.literal(true),
  month: zHrMonth,
  legalEntityId: zId,
  regime: z.enum(PAYROLL_REGIMES),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrPayrollBhxhReconcileExplainResult = z.infer<typeof zHrPayrollBhxhReconcileExplainResult>;
