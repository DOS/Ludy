// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 25 (S25-1, #8575): Annual PIT-to-GL 3335 reconciliation (05-1 + 05-2),
// 08/UQ & 03/TNCN readiness checklist counts, and inline metered zero-PII Ly settlement audit contract.
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_PIT_ANNUAL_STATUSES = [
  'matched',
  'partial_payment',
  'mismatch',
  'unposted',
  'not_due',
] as const;
export type HrPitAnnualStatus = (typeof HR_PIT_ANNUAL_STATUSES)[number];

export const HR_PIT_ANNUAL_AI_STATES = ['used', 'off', 'over_budget', 'error'] as const;
export type HrPitAnnualAiState = (typeof HR_PIT_ANNUAL_AI_STATES)[number];

export const zHrPayrollPitAnnualReconcileInput = z.strictObject({
  taxYear: z.number().int().min(2020).max(2099),
  legalEntityId: zId.optional(),
});
export type HrPayrollPitAnnualReconcileInput = z.input<typeof zHrPayrollPitAnnualReconcileInput>;

export const zHrPayrollPitAnnualMonthRow = z.object({
  month: zHrMonth,
  frozenRunCount: z.number().int().nonnegative(),
  employeePit: z.string(),
  contractorPit: z.string(),
  expectedPit: z.string(),
  gl3335Credit: z.string(),
  gl3335Debit: z.string(),
  delta: z.string(),
  status: z.enum(HR_PIT_ANNUAL_STATUSES),
});
export type HrPayrollPitAnnualMonthRow = z.infer<typeof zHrPayrollPitAnnualMonthRow>;

export const zHrPayrollPitAnnualChecklist = z.object({
  total: z.number().int().nonnegative(),
  eligible: z.number().int().nonnegative(),
  authorized: z.number().int().nonnegative(),
  pendingAuth: z.number().int().nonnegative(),
  declined: z.number().int().nonnegative(),
  missing03Tncn: z.number().int().nonnegative(),
  erasedCount: z.number().int().nonnegative(),
});
export type HrPayrollPitAnnualChecklist = z.infer<typeof zHrPayrollPitAnnualChecklist>;

export const zHrPayrollPitAnnualReconcileResult = z.object({
  legalEntityId: zId,
  legalEntityName: z.string(),
  taxYear: z.number().int().min(2020).max(2099),
  glAvailable: z.boolean(),
  glWarning: z.string().nullable(),
  employeePitTotal: z.string(),
  contractorPitTotal: z.string(),
  expectedTotalPit: z.string(),
  gl3335OpeningCredit: z.string(),
  gl3335OpeningDebit: z.string(),
  gl3335AnnualCredit: z.string(),
  gl3335AnnualDebit: z.string(),
  gl3335ClosingCredit: z.string(),
  gl3335ClosingDebit: z.string(),
  annualDelta: z.string(),
  unpaidRemaining: z.string(),
  status: z.enum(HR_PIT_ANNUAL_STATUSES),
  months: z.array(zHrPayrollPitAnnualMonthRow),
  checklist: zHrPayrollPitAnnualChecklist,
});
export type HrPayrollPitAnnualReconcileResult = z.infer<typeof zHrPayrollPitAnnualReconcileResult>;

export const zHrPayrollPitAnnualExplainInput = z.strictObject({
  taxYear: z.number().int().min(2020).max(2099),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrPayrollPitAnnualExplainInput = z.input<typeof zHrPayrollPitAnnualExplainInput>;

export const zHrPayrollPitAnnualAiAuditInput = z.strictObject({
  taxYear: z.number().int().min(2020).max(2099),
  legalEntityId: zId,
  outcome: z.enum(HR_PIT_ANNUAL_AI_STATES),
  language: z.enum(['vi', 'en']),
  mismatchMonths: z.number().int().nonnegative(),
  unpostedMonths: z.number().int().nonnegative(),
  missing03Tncn: z.number().int().nonnegative(),
  pendingAuth: z.number().int().nonnegative(),
});
export type HrPayrollPitAnnualAiAuditInput = z.input<typeof zHrPayrollPitAnnualAiAuditInput>;

export const zHrPayrollPitAnnualExplainResult = z.object({
  ai: z.enum(HR_PIT_ANNUAL_AI_STATES),
  tainted: z.literal(true),
  taxYear: z.number().int().min(2020).max(2099),
  legalEntityId: zId,
  status: z.enum(HR_PIT_ANNUAL_STATUSES),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrPayrollPitAnnualExplainResult = z.infer<typeof zHrPayrollPitAnnualExplainResult>;
