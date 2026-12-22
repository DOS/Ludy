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
