// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 24 (S24-1, #8527): Payroll-to-GL Reconciliation (334/338x/3335/141),
// 05/KK-TNCN <-> 3335 PIT tie-out, and metered zero-PII Ly variance explanation contract.
import { z } from 'zod';
import { PAYROLL_REGIMES, zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_GL_RECONCILE_ACCOUNT_KINDS = [
  'wages',
  'social_insurance',
  'health_insurance',
  'unemployment_insurance',
  'union_fee',
  'pit',
  'advance_recovery',
] as const;
export type HrGlReconcileAccountKind = (typeof HR_GL_RECONCILE_ACCOUNT_KINDS)[number];

export const HR_GL_RECONCILE_ACCOUNT_STATUSES = [
  'matched',
  'unposted',
  'partial_payment',
  'mismatch',
  'not_due',
] as const;
export type HrGlReconcileAccountStatus = (typeof HR_GL_RECONCILE_ACCOUNT_STATUSES)[number];

export const HR_GL_RECONCILE_PIT_STATUSES = [
  'matched',
  'unposted',
  'mismatch',
  'not_due',
] as const;
export type HrGlReconcilePitStatus = (typeof HR_GL_RECONCILE_PIT_STATUSES)[number];

export const HR_GL_RECONCILE_AI_STATES = ['used', 'off', 'over_budget', 'error'] as const;
export type HrGlReconcileAiState = (typeof HR_GL_RECONCILE_AI_STATES)[number];

export const HR_GL_RECONCILE_MAP_STATUSES = ['commentary', 'confirmed'] as const;
export type HrGlReconcileMapStatus = (typeof HR_GL_RECONCILE_MAP_STATUSES)[number];

export const HR_GL_RECONCILE_REGIME_SOURCES = ['finance', 'fallback_tt133'] as const;
export type HrGlReconcileRegimeSource = (typeof HR_GL_RECONCILE_REGIME_SOURCES)[number];

export const zHrPayrollGlReconcileReadInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
});
export type HrPayrollGlReconcileReadInput = z.input<typeof zHrPayrollGlReconcileReadInput>;

export const zHrPayrollGlReconcileAccountRow = z.object({
  accountCode: z.string(),
  kind: z.enum(HR_GL_RECONCILE_ACCOUNT_KINDS),
  expectedAccrued: z.string(),
  glOpeningCredit: z.string(),
  glOpeningDebit: z.string(),
  glPeriodCredit: z.string(),
  glPeriodDebit: z.string(),
  glClosingCredit: z.string(),
  glClosingDebit: z.string(),
  accrualDelta: z.string(),
  unpaidRemaining: z.string(),
  status: z.enum(HR_GL_RECONCILE_ACCOUNT_STATUSES),
});
export type HrPayrollGlReconcileAccountRow = z.infer<typeof zHrPayrollGlReconcileAccountRow>;

export const zHrPayrollGlReconcileExpenseRow = z.object({
  accountCode: z.string(),
  expectedDebit: z.string(),
  glPeriodDebit: z.string(),
  delta: z.string(),
});
export type HrPayrollGlReconcileExpenseRow = z.infer<typeof zHrPayrollGlReconcileExpenseRow>;

export const zHrPayrollGlReconcilePitTieOut = z.object({
  quarter: z.string().regex(/^\d{4}-Q[1-4]$/),
  monthExpectedPit: z.string(),
  monthGl3335Credit: z.string(),
  monthDelta: z.string(),
  quarterExpectedPit: z.string(),
  quarterGl3335Credit: z.string(),
  quarterGl3335Debit: z.string(),
  quarterDelta: z.string(),
  frozenMonthsInQuarter: z.array(zHrMonth),
  status: z.enum(HR_GL_RECONCILE_PIT_STATUSES),
});
export type HrPayrollGlReconcilePitTieOut = z.infer<typeof zHrPayrollGlReconcilePitTieOut>;

export const zHrPayrollGlReconcileProposals = z.object({
  pendingPostingCount: z.number().int().nonnegative(),
  approvedPostingCount: z.number().int().nonnegative(),
  pendingPaymentCount: z.number().int().nonnegative(),
  approvedPaymentCount: z.number().int().nonnegative(),
  latestPendingPostingProposalId: zId.nullable(),
  latestPendingPaymentProposalId: zId.nullable(),
});
export type HrPayrollGlReconcileProposals = z.infer<typeof zHrPayrollGlReconcileProposals>;

export const zHrPayrollGlReconcileTotals = z.object({
  expectedAccrued: z.string(),
  glPeriodCredit: z.string(),
  glPeriodDebit: z.string(),
  accrualDelta: z.string(),
  unpaidRemaining: z.string(),
  expectedExpenseDebit: z.string(),
  glExpenseDebit: z.string(),
  expenseDelta: z.string(),
});
export type HrPayrollGlReconcileTotals = z.infer<typeof zHrPayrollGlReconcileTotals>;

export const zHrPayrollGlReconcileResult = z.object({
  month: zHrMonth,
  quarter: z.string().regex(/^\d{4}-Q[1-4]$/),
  legalEntityId: zId,
  legalEntityName: z.string(),
  regime: z.enum(PAYROLL_REGIMES),
  chartVersion: z.string(),
  regimeSource: z.enum(HR_GL_RECONCILE_REGIME_SOURCES),
  mapStatus: z.enum(HR_GL_RECONCILE_MAP_STATUSES),
  adjustmentRuleStatus: z.enum(HR_GL_RECONCILE_MAP_STATUSES),
  glAvailable: z.boolean(),
  frozenRunCount: z.number().int().nonnegative(),
  runIds: z.array(zId),
  hasAdjustments: z.boolean(),
  incompleteBreakdownLines: z.number().int().nonnegative(),
  proposals: zHrPayrollGlReconcileProposals,
  totals: zHrPayrollGlReconcileTotals,
  accounts: z.array(zHrPayrollGlReconcileAccountRow),
  expenseAccounts: z.array(zHrPayrollGlReconcileExpenseRow),
  pitTieOut: zHrPayrollGlReconcilePitTieOut,
});
export type HrPayrollGlReconcileResult = z.infer<typeof zHrPayrollGlReconcileResult>;

export const zHrPayrollGlReconcileExplainInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrPayrollGlReconcileExplainInput = z.input<typeof zHrPayrollGlReconcileExplainInput>;

export const zHrPayrollGlReconcileAiAuditInput = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId,
  regime: z.enum(PAYROLL_REGIMES),
  outcome: z.enum(HR_GL_RECONCILE_AI_STATES),
  language: z.enum(['vi', 'en']),
  mismatchCount: z.number().int().nonnegative(),
  unpostedCount: z.number().int().nonnegative(),
});
export type HrPayrollGlReconcileAiAuditInput = z.input<typeof zHrPayrollGlReconcileAiAuditInput>;

export const zHrPayrollGlReconcileExplainResult = z.object({
  ai: z.enum(HR_GL_RECONCILE_AI_STATES),
  tainted: z.literal(true),
  month: zHrMonth,
  quarter: z.string().regex(/^\d{4}-Q[1-4]$/),
  legalEntityId: zId,
  regime: z.enum(PAYROLL_REGIMES),
  mapStatus: z.enum(HR_GL_RECONCILE_MAP_STATUSES),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrPayrollGlReconcileExplainResult = z.infer<typeof zHrPayrollGlReconcileExplainResult>;
