// SPDX-License-Identifier: AGPL-3.0-only
// HR 2-level overtime (OT) request workflow contracts and Art. 98 multiplier metadata (#4448, Stage 5B).
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_OVERTIME_STATUSES = ['pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled'] as const;
export type HrOvertimeStatus = (typeof HR_OVERTIME_STATUSES)[number];

export const HR_OVERTIME_DAY_TYPES = ['weekday', 'weekend', 'holiday'] as const;
export type HrOvertimeDayType = (typeof HR_OVERTIME_DAY_TYPES)[number];

// Vietnam Labor Code 2019 Art. 107(2)(b) combined normal shift + OT daily cap (12 hours/day).
export const HR_OVERTIME_DAILY_COMBINED_CAP_HOURS = '12';
// Vietnam Labor Code 2019 Art. 107(2)(b) ordinary monthly OT cap (40 hours/month warning threshold).
export const HR_OVERTIME_MONTHLY_CAP_HOURS = '40';
export const HR_OVERTIME_MONTHLY_NEAR_CAP_PERCENT = 80;
// Physical single-day ceiling (24 hours/day): multi-request same-day totals above 24h are flagged to approvers.
export const HR_OVERTIME_DAILY_MAX_HOURS = '24';
// Vietnam Labor Code 2019 Art. 107(2)-(3) annual overtime cap options (200h standard / 300h special-sector opt-in).
export const HR_OVERTIME_ANNUAL_CAP_OPTIONS = [200, 300] as const;
export type HrOvertimeAnnualCapHours = (typeof HR_OVERTIME_ANNUAL_CAP_OPTIONS)[number];
export const HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS: HrOvertimeAnnualCapHours = 200;
export const HR_OVERTIME_ANNUAL_NEAR_CAP_PERCENT = 80;
export const zHrOvertimeAnnualCapHours = z.union([z.literal(200), z.literal(300)]);

export const HR_OT_CAP_WARNING_CODES = [
  'daily_combined_12h_exceeded',
  'monthly_ot_near_cap',
  'monthly_ot_exceeded',
  'annual_ot_near_cap',
  'annual_ot_exceeded',
] as const;
export type HrOtCapWarningCode = (typeof HR_OT_CAP_WARNING_CODES)[number];

export const HR_OT_CAP_WARNING_SEVERITIES = ['warn', 'critical'] as const;
export type HrOtCapWarningSeverity = (typeof HR_OT_CAP_WARNING_SEVERITIES)[number];

export const zHrOtCapWarning = z.object({
  code: z.enum(HR_OT_CAP_WARNING_CODES),
  severity: z.enum(HR_OT_CAP_WARNING_SEVERITIES),
  actualHours: z.string(),
  limitHours: z.string(),
  percentOfCap: z.number().nonnegative(),
  ruleRef: z.string(),
});
export type HrOtCapWarning = z.infer<typeof zHrOtCapWarning>;

export const zHrOtCapEvaluation = z.object({
  dailyCombinedHours: z.string(),
  dailyLimitHours: z.string(),
  exceedsDailyCombinedCap: z.boolean(),
  monthlyOtHours: z.string(),
  monthlyLimitHours: z.string(),
  monthlyRemainingHours: z.string(),
  monthlyPercentOfCap: z.number().nonnegative(),
  nearMonthlyCap: z.boolean(),
  exceedsMonthlyCap: z.boolean(),
  annualOtHours: z.string(),
  annualLimitHours: zHrOvertimeAnnualCapHours,
  annualRemainingHours: z.string(),
  annualPercentOfCap: z.number().nonnegative(),
  nearAnnualCap: z.boolean(),
  exceedsAnnualCap: z.boolean(),
  hasCritical: z.boolean(),
  warnings: z.array(zHrOtCapWarning),
});
export type HrOtCapEvaluation = z.infer<typeof zHrOtCapEvaluation>;

// Art. 98 multipliers explicitly marked commentary until accountant primary confirmation (#2535).
export const HR_OVERTIME_COMMENTARY_RULES: Record<
  HrOvertimeDayType,
  { multiplierPercent: number; ruleId: string; status: 'commentary' }
> = {
  weekday: { multiplierPercent: 150, ruleId: 'overtime_multiples.normal_day', status: 'commentary' },
  weekend: { multiplierPercent: 200, ruleId: 'overtime_multiples.weekly_rest_day', status: 'commentary' },
  holiday: { multiplierPercent: 300, ruleId: 'overtime_multiples.holiday', status: 'commentary' },
};

const noNul = (value: string): boolean => !value.includes('\0');
const centiHours = (value: string): number => {
  const [whole, frac = ''] = value.split('.');
  return Number.parseInt(whole ?? '0', 10) * 100 + Number.parseInt(frac.padEnd(2, '0'), 10);
};

export const zHrOvertimeHours = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/, 'decimal hours with up to 2 decimals')
  .refine((v) => {
    const centi = centiHours(v);
    return centi > 0 && centi <= 2400;
  }, 'hours must be > 0 and <= 24');

export const zHrOvertimeNote = z.string().trim().min(1).max(2000).refine(noNul, 'no NUL character');

export const zHrSelfOvertimeSubmit = z
  .strictObject({
    workDate: zLocalDate,
    hours: zHrOvertimeHours,
    dayType: z.enum(HR_OVERTIME_DAY_TYPES),
    isNight: z.boolean().default(false),
    creditToCompOff: z.boolean().default(false),
    reason: zHrOvertimeNote.optional(),
  })
  .refine((v) => !v.creditToCompOff || v.dayType === 'weekend' || v.dayType === 'holiday', {
    message: 'creditToCompOff is only available for weekend or holiday overtime',
    path: ['creditToCompOff'],
  });
export type HrSelfOvertimeSubmit = z.input<typeof zHrSelfOvertimeSubmit>;

export const zHrSelfOvertimeSubmitResult = z.object({
  requestId: zId,
  status: z.enum(['pending_l1', 'pending_final']),
  month: zHrMonth,
  monthHoursTotal: z.string(),
  exceedsMonthlyCap: z.boolean(),
  dayHoursTotal: z.string(),
  exceedsDailyCap: z.boolean(),
  year: z.string().optional(),
  yearHoursTotal: z.string().optional(),
  annualCapHours: zHrOvertimeAnnualCapHours.optional(),
  nearAnnualCap: z.boolean().optional(),
  exceedsAnnualCap: z.boolean().optional(),
  otCapWarnings: z.array(zHrOtCapWarning).optional(),
});
export type HrSelfOvertimeSubmitResult = z.infer<typeof zHrSelfOvertimeSubmitResult>;

export const zHrOvertimeRef = z.strictObject({
  requestId: zId,
});
export type HrOvertimeRef = z.input<typeof zHrOvertimeRef>;

export const zHrOvertimeRequestView = z.object({
  id: zId,
  employeeId: zId,
  employeeName: z.string(),
  legalEntityId: zId,
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  month: zHrMonth,
  workDate: z.string(),
  hours: z.string(),
  dayType: z.enum(HR_OVERTIME_DAY_TYPES),
  isNight: z.boolean(),
  creditToCompOff: z.boolean(),
  multiplierPercent: z.number().int(),
  ruleStatus: z.literal('commentary'),
  ruleId: z.string(),
  status: z.enum(HR_OVERTIME_STATUSES),
  l1ApproverUserId: zId.nullable(),
  l1ActedAt: z.string().nullable(),
  finalActedBy: zId.nullable(),
  finalActedAt: z.string().nullable(),
  reason: z.string().nullable(),
  decisionNote: z.string().nullable(),
  monthHoursTotal: z.string(),
  exceedsMonthlyCap: z.boolean(),
  dayHoursTotal: z.string(),
  exceedsDailyCap: z.boolean(),
  yearHoursTotal: z.string().optional(),
  annualCapHours: zHrOvertimeAnnualCapHours.optional(),
  nearAnnualCap: z.boolean().optional(),
  exceedsAnnualCap: z.boolean().optional(),
  otCapWarnings: z.array(zHrOtCapWarning).optional(),
  createdAt: z.string(),
});
export type HrOvertimeRequestView = z.infer<typeof zHrOvertimeRequestView>;

export const zHrSelfOvertimeList = z.strictObject({
  month: zHrMonth.optional(),
  status: z.enum(HR_OVERTIME_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrSelfOvertimeList = z.input<typeof zHrSelfOvertimeList>;

export const zHrSelfOvertimeListResult = z.object({
  requests: z.array(zHrOvertimeRequestView),
  teamPending: z.array(zHrOvertimeRequestView),
  monthApprovedHours: z.string(),
  yearApprovedHours: z.string().optional(),
  yearActiveHours: z.string().optional(),
  annualCapHours: zHrOvertimeAnnualCapHours.optional(),
  nearAnnualCap: z.boolean().optional(),
  exceedsAnnualCap: z.boolean().optional(),
});
export type HrSelfOvertimeListResult = z.infer<typeof zHrSelfOvertimeListResult>;

export const zHrOvertimeList = z.strictObject({
  month: zHrMonth.optional(),
  status: z.enum(HR_OVERTIME_STATUSES).optional(),
  departmentId: zId.optional(),
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrOvertimeList = z.input<typeof zHrOvertimeList>;

export const zHrOvertimeDecide = z.strictObject({
  requestId: zId,
  note: zHrOvertimeNote.optional(),
  creditToCompOff: z.boolean().optional(),
});
export type HrOvertimeDecide = z.input<typeof zHrOvertimeDecide>;

export const zHrOvertimeActionResult = z.object({
  requestId: zId,
  status: z.enum(HR_OVERTIME_STATUSES),
  payrollRunUpdated: z.boolean(),
  creditToCompOff: z.boolean().optional(),
  monthHoursTotal: z.string().optional(),
  exceedsMonthlyCap: z.boolean().optional(),
  dayHoursTotal: z.string().optional(),
  exceedsDailyCap: z.boolean().optional(),
  yearHoursTotal: z.string().optional(),
  annualCapHours: zHrOvertimeAnnualCapHours.optional(),
  nearAnnualCap: z.boolean().optional(),
  exceedsAnnualCap: z.boolean().optional(),
  otCapWarnings: z.array(zHrOtCapWarning).optional(),
});
export type HrOvertimeActionResult = z.infer<typeof zHrOvertimeActionResult>;

export const zHrOvertimeSettingsGet = z.strictObject({});
export type HrOvertimeSettingsGet = z.input<typeof zHrOvertimeSettingsGet>;

export const zHrOvertimeSettingsSet = z
  .strictObject({
    requireL1: z.boolean().optional(),
    annualCapHours: zHrOvertimeAnnualCapHours.optional(),
  })
  .refine((v) => v.requireL1 !== undefined || v.annualCapHours !== undefined, {
    message: 'At least one overtime setting is required',
  });
export type HrOvertimeSettingsSet = z.input<typeof zHrOvertimeSettingsSet>;

export const zHrOvertimeSettings = z.object({
  requireL1: z.boolean(),
  annualCapHours: zHrOvertimeAnnualCapHours,
});
export type HrOvertimeSettings = z.infer<typeof zHrOvertimeSettings>;

export const zHrSelfOvertimePreview = z.strictObject({
  workDate: zLocalDate,
  hours: zHrOvertimeHours.default('2'),
});
export type HrSelfOvertimePreview = z.input<typeof zHrSelfOvertimePreview>;

export const zHrSelfOvertimePreviewResult = z.object({
  workDate: zLocalDate,
  year: z.string(),
  resolvedDayType: z.enum(HR_OVERTIME_DAY_TYPES),
  isHolidayOverride: z.boolean(),
  isCompensatoryWorkday: z.boolean(),
  holidayLabel: z.string().nullable(),
  monthHoursTotal: z.string(),
  exceedsMonthlyCap: z.boolean(),
  dayHoursTotal: z.string(),
  exceedsDailyCap: z.boolean(),
  ytdApprovedHours: z.string(),
  ytdActiveHours: z.string(),
  projectedYtdHours: z.string(),
  annualCapHours: zHrOvertimeAnnualCapHours,
  percentOfCap: z.number().nonnegative(),
  nearAnnualCap: z.boolean(),
  exceedsAnnualCap: z.boolean(),
  otCapWarnings: z.array(zHrOtCapWarning).optional(),
});
export type HrSelfOvertimePreviewResult = z.infer<typeof zHrSelfOvertimePreviewResult>;

export const zHrOvertimeYtdSummaryAsk = z.strictObject({
  year: z.string().regex(/^\d{4}$/, 'YYYY').optional(),
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
});
export type HrOvertimeYtdSummaryAsk = z.input<typeof zHrOvertimeYtdSummaryAsk>;

export const zHrOvertimeYtdEmployeeSummary = z.object({
  employeeId: zId,
  employeeName: z.string(),
  legalEntityId: zId,
  departmentName: z.string().nullable(),
  ytdApprovedHours: z.string(),
  ytdActiveHours: z.string(),
  percentOfCap: z.number().nonnegative(),
  nearAnnualCap: z.boolean(),
  exceedsAnnualCap: z.boolean(),
});
export type HrOvertimeYtdEmployeeSummary = z.infer<typeof zHrOvertimeYtdEmployeeSummary>;

export const zHrOvertimeYtdSummaryResult = z.object({
  year: z.string(),
  legalEntityId: zId,
  annualCapHours: zHrOvertimeAnnualCapHours,
  nearCapThresholdHours: z.number().nonnegative(),
  nearCapCount: z.number().int().nonnegative(),
  exceededCount: z.number().int().nonnegative(),
  employees: z.array(zHrOvertimeYtdEmployeeSummary),
});
export type HrOvertimeYtdSummaryResult = z.infer<typeof zHrOvertimeYtdSummaryResult>;
