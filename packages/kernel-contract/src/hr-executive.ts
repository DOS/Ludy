// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7C (#5380): Executive HR & Payroll Dashboard (4 deterministic KPIs, 6-to-12-month
// department trends, Excel/PDF export) and AI Coworker Ly Executive Digest (`hr.executive_digest`).
import { z } from 'zod';
import { HR_RUN_STATUSES, zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_EXECUTIVE_WINDOW_MONTHS = [6, 12] as const;
export type HrExecutiveWindowMonths = (typeof HR_EXECUTIVE_WINDOW_MONTHS)[number];

export const HR_EXECUTIVE_EXPORT_FORMATS = ['xlsx', 'pdf'] as const;
export type HrExecutiveExportFormat = (typeof HR_EXECUTIVE_EXPORT_FORMATS)[number];

export const HR_EXECUTIVE_DIGEST_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
] as const;
export type HrExecutiveDigestAiReason = (typeof HR_EXECUTIVE_DIGEST_AI_REASONS)[number];

export const zHrExecutiveWindowMonths = z.union([z.literal(6), z.literal(12)]);

export const zHrExecutiveDashboardAsk = z.strictObject({
  legalEntityId: zId.optional(),
  months: zHrExecutiveWindowMonths.default(6),
  asOfMonth: zHrMonth.optional(),
});
export type HrExecutiveDashboardAsk = z.input<typeof zHrExecutiveDashboardAsk>;

export const zHrExecutiveKpis = z.object({
  activeHeadcount: z.number().int().nonnegative(),
  startHeadcount: z.number().int().nonnegative(),
  newHiresCount: z.number().int().nonnegative(),
  leaversCount: z.number().int().nonnegative(),
  turnoverRatePct: z.string(),
  latestPayrollMonth: zHrMonth.nullable(),
  latestPayrollStatus: z.enum(HR_RUN_STATUSES).nullable(),
  payrollGrossTotal: z.string(),
  payrollNetTotal: z.string(),
  payrollEmployerCostTotal: z.string(),
  remainingLeaveDaysTotal: z.string(),
  leaveLiabilityAmount: z.string(),
  leaveLiabilityEmployees: z.number().int().nonnegative(),
});
export type HrExecutiveKpis = z.infer<typeof zHrExecutiveKpis>;

export const zHrExecutiveDepartmentSummary = z.object({
  departmentId: zId.nullable(),
  departmentCode: z.string().nullable(),
  departmentName: z.string(),
  activeHeadcount: z.number().int().nonnegative(),
  latestGross: z.string(),
  latestNet: z.string(),
  latestEmployerCost: z.string(),
  windowGross: z.string(),
  windowEmployerCost: z.string(),
  windowOvertimeHours: z.string(),
  windowLeavers: z.number().int().nonnegative(),
  windowNewHires: z.number().int().nonnegative(),
});
export type HrExecutiveDepartmentSummary = z.infer<typeof zHrExecutiveDepartmentSummary>;

export const zHrExecutiveDeptPayrollPoint = z.object({
  month: zHrMonth,
  departmentId: zId.nullable(),
  departmentCode: z.string().nullable(),
  departmentName: z.string(),
  headcount: z.number().int().nonnegative(),
  gross: z.string(),
  net: z.string(),
  employerCost: z.string(),
  runStatus: z.enum(HR_RUN_STATUSES).nullable(),
});
export type HrExecutiveDeptPayrollPoint = z.infer<typeof zHrExecutiveDeptPayrollPoint>;

export const zHrExecutiveDeptOvertimePoint = z.object({
  month: zHrMonth,
  departmentId: zId.nullable(),
  departmentCode: z.string().nullable(),
  departmentName: z.string(),
  overtimeHours: z.string(),
  requestCount: z.number().int().nonnegative(),
});
export type HrExecutiveDeptOvertimePoint = z.infer<typeof zHrExecutiveDeptOvertimePoint>;

export const zHrExecutiveDeptHeadcountPoint = z.object({
  month: zHrMonth,
  departmentId: zId.nullable(),
  departmentCode: z.string().nullable(),
  departmentName: z.string(),
  activeHeadcount: z.number().int().nonnegative(),
  newHires: z.number().int().nonnegative(),
  leavers: z.number().int().nonnegative(),
  turnoverRatePct: z.string(),
});
export type HrExecutiveDeptHeadcountPoint = z.infer<typeof zHrExecutiveDeptHeadcountPoint>;

export const zHrExecutiveMonthlyTotal = z.object({
  month: zHrMonth,
  activeHeadcount: z.number().int().nonnegative(),
  newHires: z.number().int().nonnegative(),
  leavers: z.number().int().nonnegative(),
  turnoverRatePct: z.string(),
  payrollGross: z.string(),
  payrollNet: z.string(),
  payrollEmployerCost: z.string(),
  overtimeHours: z.string(),
  runStatus: z.enum(HR_RUN_STATUSES).nullable(),
});
export type HrExecutiveMonthlyTotal = z.infer<typeof zHrExecutiveMonthlyTotal>;

export const zHrExecutiveDashboardResult = z.object({
  legalEntityId: zId,
  legalEntityName: z.string(),
  asOfMonth: zHrMonth,
  windowMonths: zHrExecutiveWindowMonths,
  months: z.array(zHrMonth),
  llmCost: z.literal(0),
  kpis: zHrExecutiveKpis,
  departments: z.array(zHrExecutiveDepartmentSummary),
  monthlyTotals: z.array(zHrExecutiveMonthlyTotal),
  trends: z.object({
    payrollByDepartment: z.array(zHrExecutiveDeptPayrollPoint),
    overtimeByDepartment: z.array(zHrExecutiveDeptOvertimePoint),
    headcountByDepartment: z.array(zHrExecutiveDeptHeadcountPoint),
  }),
});
export type HrExecutiveDashboardResult = z.infer<typeof zHrExecutiveDashboardResult>;

export const zHrExecutiveExportAsk = z.strictObject({
  legalEntityId: zId.optional(),
  months: zHrExecutiveWindowMonths.default(6),
  asOfMonth: zHrMonth.optional(),
  format: z.enum(HR_EXECUTIVE_EXPORT_FORMATS),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrExecutiveExportAsk = z.input<typeof zHrExecutiveExportAsk>;

export const zHrExecutiveExportResult = z.object({
  legalEntityId: zId,
  asOfMonth: zHrMonth,
  windowMonths: zHrExecutiveWindowMonths,
  format: z.enum(HR_EXECUTIVE_EXPORT_FORMATS),
  filename: z.string(),
  contentType: z.enum([
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/pdf',
  ]),
  sha256: z.string(),
  dataBase64: z.string(),
});
export type HrExecutiveExportResult = z.infer<typeof zHrExecutiveExportResult>;

export const zHrExecutiveDigestAsk = z.strictObject({
  legalEntityId: zId.optional(),
  months: zHrExecutiveWindowMonths.default(6),
  asOfMonth: zHrMonth.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrExecutiveDigestAsk = z.input<typeof zHrExecutiveDigestAsk>;

export const zHrExecutiveDigestAudit = z.strictObject({
  legalEntityId: zId,
  asOfMonth: zHrMonth,
  windowMonths: zHrExecutiveWindowMonths,
  aiReason: z.enum(HR_EXECUTIVE_DIGEST_AI_REASONS),
});
export type HrExecutiveDigestAudit = z.infer<typeof zHrExecutiveDigestAudit>;

export const zHrExecutiveDigestResult = z.object({
  legalEntityId: zId,
  asOfMonth: zHrMonth,
  windowMonths: zHrExecutiveWindowMonths,
  summary: z.string(),
  highlights: z.array(z.string()),
  ai: z.object({
    ok: z.boolean(),
    reason: z.enum(HR_EXECUTIVE_DIGEST_AI_REASONS),
  }),
});
export type HrExecutiveDigestResult = z.infer<typeof zHrExecutiveDigestResult>;
