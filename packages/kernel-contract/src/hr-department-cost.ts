// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 14C (S14-3, #6973): Department personnel cost summary from locked payroll runs
// and approved business trip expenses, TT133/TT99 cost-function allocation, and formula-safe Excel export.
import { z } from 'zod';
import { HR_PAY_FUNCTIONS } from './hr.ts';
import { HR_RUN_STATUSES, zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_DEPARTMENT_COST_MAX_MONTHS = 12;

export function departmentCostMonthIndex(month: string): number {
  const year = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return year * 12 + (m - 1);
}

const zHrDepartmentCostAskShape = {
  legalEntityId: zId.optional(),
  fromMonth: zHrMonth,
  toMonth: zHrMonth.optional(),
  includeDraftRuns: z.boolean().default(false),
  lang: z.enum(['vi', 'en']).optional(),
};

function validateDepartmentCostMonthRange(
  val: { fromMonth: string; toMonth?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  const effectiveTo = val.toMonth ?? val.fromMonth;
  const fromIdx = departmentCostMonthIndex(val.fromMonth);
  const toIdx = departmentCostMonthIndex(effectiveTo);
  if (fromIdx > toIdx) {
    ctx.addIssue({
      code: 'custom',
      path: ['toMonth'],
      message: 'toMonth must be on or after fromMonth',
    });
    return;
  }
  if (toIdx - fromIdx + 1 > HR_DEPARTMENT_COST_MAX_MONTHS) {
    ctx.addIssue({
      code: 'custom',
      path: ['toMonth'],
      message: `month range must be at most ${HR_DEPARTMENT_COST_MAX_MONTHS} months`,
    });
  }
}

export const zHrDepartmentCostAsk = z
  .strictObject(zHrDepartmentCostAskShape)
  .superRefine(validateDepartmentCostMonthRange);
export type HrDepartmentCostAsk = z.input<typeof zHrDepartmentCostAsk>;

export const zHrDepartmentCostRow = z.object({
  departmentId: zId.nullable(),
  departmentCode: z.string().nullable(),
  departmentName: z.string(),
  employeeCount: z.number().int().nonnegative(),
  runLineCount: z.number().int().nonnegative(),
  baseAndWorkPay: z.string(),
  allowances: z.string(),
  overtimePay: z.string(),
  bonusesAndCommissions: z.string(),
  otherGrossPay: z.string(),
  grossPay: z.string(),
  employerSocialInsurance: z.string(),
  employerUnionFee: z.string(),
  employerCost: z.string(),
  approvedTripExpenses: z.string(),
  totalPersonnelCost: z.string(),
});
export type HrDepartmentCostRow = z.infer<typeof zHrDepartmentCostRow>;

export const zHrDepartmentCostFunctionRow = z.object({
  payFunction: z.enum(HR_PAY_FUNCTIONS),
  accountCode: z.string(),
  accountLabel: z.string(),
  grossPay: z.string(),
  employerInsuranceAndUnion: z.string(),
  totalPersonnelCost: z.string(),
});
export type HrDepartmentCostFunctionRow = z.infer<typeof zHrDepartmentCostFunctionRow>;

export const zHrDepartmentCostResult = z.object({
  legalEntityId: zId,
  fromMonth: zHrMonth,
  toMonth: zHrMonth,
  includeDraftRuns: z.boolean(),
  includedRunStatuses: z.array(z.enum(HR_RUN_STATUSES)),
  payrollRunCount: z.number().int().nonnegative(),
  draftRunIncludedCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
  departments: z.array(zHrDepartmentCostRow),
  accountAllocations: z.array(zHrDepartmentCostFunctionRow),
  totals: zHrDepartmentCostRow,
});
export type HrDepartmentCostResult = z.infer<typeof zHrDepartmentCostResult>;

export const zHrDepartmentCostExportAsk = z
  .strictObject({
    ...zHrDepartmentCostAskShape,
    lang: z.enum(['vi', 'en']).default('vi'),
  })
  .superRefine(validateDepartmentCostMonthRange);
export type HrDepartmentCostExportAsk = z.input<typeof zHrDepartmentCostExportAsk>;

export const zHrDepartmentCostExportResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  base64: z.string(),
  sha256: z.string(),
  departmentCount: z.number().int().nonnegative(),
  totalPersonnelCost: z.string(),
});
export type HrDepartmentCostExportResult = z.infer<typeof zHrDepartmentCostExportResult>;
