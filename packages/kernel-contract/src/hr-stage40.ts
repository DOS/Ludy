// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for HR Stage 40 S40-1 (#11624, docs/plan/payroll.md section 42):
// Global Mode voluntary payroll deduction rules (`ludy_hr.global_deduction_rule`) CRUD.
import { z } from 'zod';
import { zId, zLocalizationPack } from './schemas.ts';

export const HR_GLOBAL_DEDUCTION_RULE_KIND_VALUES = [
  'withholding_tax',
  'benefit_deduction',
  'other_deduction',
] as const;
export type HrGlobalDeductionRuleKindValue = (typeof HR_GLOBAL_DEDUCTION_RULE_KIND_VALUES)[number];

export const HR_GLOBAL_DEDUCTION_CALC_MODE_VALUES = ['flat', 'pct_of_gross'] as const;
export type HrGlobalDeductionCalcModeValue = (typeof HR_GLOBAL_DEDUCTION_CALC_MODE_VALUES)[number];

export const zHrGlobalDeductionCode = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[A-Za-z0-9_-]+$/, 'code must use letters, digits, underscores, or hyphens');

export const zHrGlobalDeductionMoney = z
  .string()
  .trim()
  .regex(/^\d{1,14}(?:\.\d{1,4})?$/, 'non-negative decimal amount');

export const zHrGlobalDeductionRatePct = z
  .string()
  .trim()
  .regex(/^(?:100(?:\.0{1,4})?|\d{1,2}(?:\.\d{1,4})?)$/, 'percentage between 0 and 100');

export const zHrGlobalDeductionRuleView = z.object({
  id: zId,
  legalEntityId: zId,
  code: z.string(),
  label: z.string(),
  kind: z.enum(HR_GLOBAL_DEDUCTION_RULE_KIND_VALUES),
  calcMode: z.enum(HR_GLOBAL_DEDUCTION_CALC_MODE_VALUES),
  flatAmount: z.string().nullable(),
  ratePct: z.string().nullable(),
  currency: z.string(),
  appliesToAll: z.boolean(),
  employeeId: zId.nullable(),
  employeeName: z.string().nullable(),
  active: z.boolean(),
  note: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrGlobalDeductionRuleView = z.infer<typeof zHrGlobalDeductionRuleView>;

export const zHrGlobalDeductionRuleList = z.strictObject({
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
  kind: z.enum(HR_GLOBAL_DEDUCTION_RULE_KIND_VALUES).optional(),
  includeInactive: z.boolean().optional(),
});
export type HrGlobalDeductionRuleList = z.infer<typeof zHrGlobalDeductionRuleList>;

export const zHrGlobalDeductionRuleListResult = z.object({
  legalEntityId: zId,
  currency: z.string(),
  localizationPack: zLocalizationPack,
  rules: z.array(zHrGlobalDeductionRuleView),
  truncated: z.boolean(),
});
export type HrGlobalDeductionRuleListResult = z.infer<typeof zHrGlobalDeductionRuleListResult>;

export const zHrGlobalDeductionRuleUpsert = z
  .strictObject({
    id: zId.optional(),
    legalEntityId: zId.optional(),
    code: zHrGlobalDeductionCode,
    label: z.string().trim().min(1).max(120),
    kind: z.enum(HR_GLOBAL_DEDUCTION_RULE_KIND_VALUES),
    calcMode: z.enum(HR_GLOBAL_DEDUCTION_CALC_MODE_VALUES),
    flatAmount: zHrGlobalDeductionMoney.nullable().optional(),
    ratePct: zHrGlobalDeductionRatePct.nullable().optional(),
    appliesToAll: z.boolean().default(true),
    employeeId: zId.nullable().optional(),
    note: z.string().trim().min(1).max(1000).nullable().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.calcMode === 'flat') {
      if (val.flatAmount === undefined || val.flatAmount === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['flatAmount'],
          message: 'flatAmount is required when calcMode is flat',
        });
      }
      if (val.ratePct !== undefined && val.ratePct !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['ratePct'],
          message: 'ratePct must be null when calcMode is flat',
        });
      }
    } else {
      if (val.ratePct === undefined || val.ratePct === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['ratePct'],
          message: 'ratePct is required when calcMode is pct_of_gross',
        });
      }
      if (val.flatAmount !== undefined && val.flatAmount !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['flatAmount'],
          message: 'flatAmount must be null when calcMode is pct_of_gross',
        });
      }
    }
    if (val.appliesToAll) {
      if (val.employeeId !== undefined && val.employeeId !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['employeeId'],
          message: 'employeeId must be null when appliesToAll is true',
        });
      }
    } else if (!val.employeeId) {
      ctx.addIssue({
        code: 'custom',
        path: ['employeeId'],
        message: 'employeeId is required when appliesToAll is false',
      });
    }
  });
export type HrGlobalDeductionRuleUpsert = z.input<typeof zHrGlobalDeductionRuleUpsert>;

export const zHrGlobalDeductionRuleArchive = z.strictObject({
  id: zId,
});
export type HrGlobalDeductionRuleArchive = z.infer<typeof zHrGlobalDeductionRuleArchive>;

// PII-free, money-free action result stored safely in `ludy_kernel.idempotency_key.response`
// (no `label`, `note`, `employeeName`, or raw monetary figures; read full rule details via the
// audited `sensitive: true` query `hr.globalDeduction.rule.list`).
export const zHrGlobalDeductionRuleActionResult = z.object({
  ruleId: zId,
  legalEntityId: zId,
  code: z.string(),
  kind: z.enum(HR_GLOBAL_DEDUCTION_RULE_KIND_VALUES),
  calcMode: z.enum(HR_GLOBAL_DEDUCTION_CALC_MODE_VALUES),
  currency: z.string(),
  appliesToAll: z.boolean(),
  employeeId: zId.nullable(),
  active: z.boolean(),
  updatedAt: z.string(),
});
export type HrGlobalDeductionRuleActionResult = z.infer<typeof zHrGlobalDeductionRuleActionResult>;

// ---------------------------------------------------------------------------
// Stage 40 S40-2 (#11626): English payslip PDF, generic CSV bank payout export,
// Ly 3 deterministic llmCost: 0 checks + metered brief (`hr.global_payroll_brief`)
// ---------------------------------------------------------------------------

export const zHrPayslipPdfResult = z.strictObject({
  lineId: zId,
  runId: zId,
  month: z.string(),
  currency: z.string(),
  localizationPack: zLocalizationPack,
  filename: z.string(),
  contentType: z.literal('application/pdf'),
  pdfBase64: z.string(),
});
export type HrPayslipPdfResult = z.infer<typeof zHrPayslipPdfResult>;

export const zHrBankFileCsvExportInput = z.strictObject({
  runId: zId,
  paymentNote: z
    .string()
    .trim()
    .min(1)
    .max(140)
    .refine((v) => !v.includes('\u0000'), 'no NUL character')
    .optional(),
});
export type HrBankFileCsvExportInput = z.input<typeof zHrBankFileCsvExportInput>;

export const zHrBankFileCsvExportResult = z.strictObject({
  runId: zId,
  month: z.string(),
  currency: z.string(),
  filename: z.string(),
  contentType: z.literal('text/csv; charset=utf-8'),
  rowCount: z.number().int().nonnegative(),
  missingBankCount: z.number().int().nonnegative().optional(),
  totalAmount: z.string(),
  csv: z.string(),
});
export type HrBankFileCsvExportResult = z.infer<typeof zHrBankFileCsvExportResult>;

export const HR_GLOBAL_PAYROLL_CHECK_CODES = [
  'global_missing_payout_details',
  'global_net_variance_outlier',
  'global_vn_statutory_leak_guard',
] as const;
export type HrGlobalPayrollCheckCode = (typeof HR_GLOBAL_PAYROLL_CHECK_CODES)[number];

export const zHrGlobalPayrollDeterministicCheck = z.strictObject({
  code: z.enum(HR_GLOBAL_PAYROLL_CHECK_CODES),
  severity: z.enum(['info', 'warn']),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  aliases: z.array(z.string()),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrGlobalPayrollDeterministicCheck = z.infer<typeof zHrGlobalPayrollDeterministicCheck>;

export const HR_GLOBAL_PAYROLL_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
] as const;
export type HrGlobalPayrollBriefAiReason = (typeof HR_GLOBAL_PAYROLL_BRIEF_AI_REASONS)[number];

export const zHrGlobalPayrollBriefAsk = z.strictObject({
  runId: zId,
  lang: z.enum(['vi', 'en']).optional(),
});
export type HrGlobalPayrollBriefAsk = z.input<typeof zHrGlobalPayrollBriefAsk>;

export const zHrGlobalPayrollBriefResult = z.strictObject({
  runId: zId,
  month: z.string(),
  currency: z.string(),
  localizationPack: zLocalizationPack,
  checks: z.array(zHrGlobalPayrollDeterministicCheck),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_GLOBAL_PAYROLL_BRIEF_AI_REASONS),
  }),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrGlobalPayrollBriefResult = z.infer<typeof zHrGlobalPayrollBriefResult>;

export const zHrGlobalPayrollBriefAuditInput = z.strictObject({
  runId: zId,
  month: z.string(),
  currency: z.string(),
  lang: z.enum(['vi', 'en']),
  aiOk: z.boolean(),
  aiOutcome: z.enum(HR_GLOBAL_PAYROLL_BRIEF_AI_REASONS),
  checkCount: z.number().int().nonnegative(),
  flaggedCheckCount: z.number().int().nonnegative(),
});
export type HrGlobalPayrollBriefAuditInput = z.infer<typeof zHrGlobalPayrollBriefAuditInput>;

export const zHrGlobalPayrollAiStatusInput = z.strictObject({});
export type HrGlobalPayrollAiStatusInput = z.input<typeof zHrGlobalPayrollAiStatusInput>;

export const zHrGlobalPayrollAiStatusResult = z.strictObject({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrGlobalPayrollAiStatusResult = z.infer<typeof zHrGlobalPayrollAiStatusResult>;
