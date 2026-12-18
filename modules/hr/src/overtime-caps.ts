// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-2 (#9862, docs/plan/payroll.md section 36):
// Pure deterministic Vietnam Labor Code 2019 Art. 107 Overtime Cap Engine.
// Uses decimal.js (@ludy/l10n-vn money()) exclusively (never JS floating-point math) and 0 LLM tokens.
import type { Kysely } from 'kysely';
import type { DB } from '@ludy/db';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import {
  HR_OVERTIME_ANNUAL_NEAR_CAP_PERCENT,
  HR_OVERTIME_DAILY_COMBINED_CAP_HOURS,
  HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS,
  HR_OVERTIME_MONTHLY_CAP_HOURS,
  HR_OVERTIME_MONTHLY_NEAR_CAP_PERCENT,
  type HrOtCapEvaluation,
  type HrOtCapWarning,
  type HrOvertimeAnnualCapHours,
} from '@ludy/kernel-contract';
import { isoDate as isoDateOnly } from './payroll-dates.ts';

type Trx = Kysely<DB>;

export const ART_107_DAILY_RULE_REF = 'BLLD 2019 Art. 107(2)(b)';
export const ART_107_MONTHLY_RULE_REF = 'BLLD 2019 Art. 107(2)(b)';
export const ART_107_ANNUAL_RULE_REF = 'BLLD 2019 Art. 107(2)(c)/(3)';

const DAILY_LIMIT = money(HR_OVERTIME_DAILY_COMBINED_CAP_HOURS);
const MONTHLY_LIMIT = money(HR_OVERTIME_MONTHLY_CAP_HOURS);
const ZERO = money(0);

export interface EvaluateArt107CapsInput {
  normalShiftHoursToday?: DecimalValue | string | number;
  existingDailyOtHours?: DecimalValue | string | number;
  additionalOtHours?: DecimalValue | string | number;
  existingMonthlyOtHours?: DecimalValue | string | number;
  existingAnnualOtHours?: DecimalValue | string | number;
  annualCapHours?: HrOvertimeAnnualCapHours;
}

function toDec(raw: DecimalValue | string | number | undefined): DecimalValue {
  if (raw === undefined || raw === null) return ZERO;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return ZERO;
    return money(String(raw));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return ZERO;
    return money(trimmed);
  }
  return money(raw);
}

function fmtHours(value: DecimalValue): string {
  const clamped = value.lt(ZERO) ? ZERO : value;
  return clamped.toDecimalPlaces(2).toFixed(2);
}

function pctOf(actual: DecimalValue, limit: DecimalValue): number {
  if (limit.lte(ZERO) || actual.lte(ZERO)) return 0;
  return Number(actual.mul(100).div(limit).toDecimalPlaces(1).toFixed(1));
}

export function normalizeAnnualCapHours(raw: unknown): HrOvertimeAnnualCapHours {
  return raw === 300 ? 300 : HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS;
}

/**
 * Pure deterministic Vietnam Labor Code 2019 Art. 107 cap evaluator (0 LLM tokens, decimal.js only):
 * - Daily combined normal shift + OT hours <= 12h (Art. 107(2)(b))
 * - Monthly OT <= 40h (with >= 80% / 32h near-cap warning)
 * - Annual OT <= 200h or 300h (with >= 80% / 160h or 240h near-cap warning)
 */
export function evaluateLaborCodeArt107Caps(input: EvaluateArt107CapsInput): HrOtCapEvaluation {
  const normalShift = toDec(input.normalShiftHoursToday);
  const existingDailyOt = toDec(input.existingDailyOtHours);
  const additionalOt = toDec(input.additionalOtHours);
  const existingMonthlyOt = toDec(input.existingMonthlyOtHours);
  const existingAnnualOt = toDec(input.existingAnnualOtHours);
  const annualCapHours: HrOvertimeAnnualCapHours = normalizeAnnualCapHours(input.annualCapHours);
  const annualLimit = money(annualCapHours);

  const dailyCombined = normalShift.plus(existingDailyOt).plus(additionalOt);
  const monthlyOt = existingMonthlyOt.plus(additionalOt);
  const annualOt = existingAnnualOt.plus(additionalOt);

  const monthlyRemaining = monthlyOt.gte(MONTHLY_LIMIT) ? ZERO : MONTHLY_LIMIT.minus(monthlyOt);
  const annualRemaining = annualOt.gte(annualLimit) ? ZERO : annualLimit.minus(annualOt);

  const dailyPercent = pctOf(dailyCombined, DAILY_LIMIT);
  const monthlyPercent = pctOf(monthlyOt, MONTHLY_LIMIT);
  const annualPercent = pctOf(annualOt, annualLimit);

  const exceedsDailyCombinedCap = dailyCombined.gt(DAILY_LIMIT);
  const exceedsMonthlyCap = monthlyOt.gt(MONTHLY_LIMIT);
  const monthlyNearThreshold = MONTHLY_LIMIT.mul(HR_OVERTIME_MONTHLY_NEAR_CAP_PERCENT).div(100);
  const nearMonthlyCap = !exceedsMonthlyCap && monthlyOt.gte(monthlyNearThreshold);

  const exceedsAnnualCap = annualOt.gt(annualLimit);
  const annualNearThreshold = annualLimit.mul(HR_OVERTIME_ANNUAL_NEAR_CAP_PERCENT).div(100);
  const nearAnnualCap = !exceedsAnnualCap && annualOt.gte(annualNearThreshold);

  const warnings: HrOtCapWarning[] = [];

  if (exceedsDailyCombinedCap) {
    warnings.push({
      code: 'daily_combined_12h_exceeded',
      severity: 'critical',
      actualHours: fmtHours(dailyCombined),
      limitHours: fmtHours(DAILY_LIMIT),
      percentOfCap: dailyPercent,
      ruleRef: ART_107_DAILY_RULE_REF,
    });
  }

  if (exceedsMonthlyCap) {
    warnings.push({
      code: 'monthly_ot_exceeded',
      severity: 'critical',
      actualHours: fmtHours(monthlyOt),
      limitHours: fmtHours(MONTHLY_LIMIT),
      percentOfCap: monthlyPercent,
      ruleRef: ART_107_MONTHLY_RULE_REF,
    });
  } else if (nearMonthlyCap) {
    warnings.push({
      code: 'monthly_ot_near_cap',
      severity: 'warn',
      actualHours: fmtHours(monthlyOt),
      limitHours: fmtHours(MONTHLY_LIMIT),
      percentOfCap: monthlyPercent,
      ruleRef: ART_107_MONTHLY_RULE_REF,
    });
  }

  if (exceedsAnnualCap) {
    warnings.push({
      code: 'annual_ot_exceeded',
      severity: 'critical',
      actualHours: fmtHours(annualOt),
      limitHours: fmtHours(annualLimit),
      percentOfCap: annualPercent,
      ruleRef: ART_107_ANNUAL_RULE_REF,
    });
  } else if (nearAnnualCap) {
    warnings.push({
      code: 'annual_ot_near_cap',
      severity: 'warn',
      actualHours: fmtHours(annualOt),
      limitHours: fmtHours(annualLimit),
      percentOfCap: annualPercent,
      ruleRef: ART_107_ANNUAL_RULE_REF,
    });
  }

  return {
    dailyCombinedHours: fmtHours(dailyCombined),
    dailyLimitHours: fmtHours(DAILY_LIMIT),
    exceedsDailyCombinedCap,
    monthlyOtHours: fmtHours(monthlyOt),
    monthlyLimitHours: fmtHours(MONTHLY_LIMIT),
    monthlyRemainingHours: fmtHours(monthlyRemaining),
    monthlyPercentOfCap: monthlyPercent,
    nearMonthlyCap,
    exceedsMonthlyCap,
    annualOtHours: fmtHours(annualOt),
    annualLimitHours: annualCapHours,
    annualRemainingHours: fmtHours(annualRemaining),
    annualPercentOfCap: annualPercent,
    nearAnnualCap,
    exceedsAnnualCap,
    hasCritical: warnings.some((w) => w.severity === 'critical'),
    warnings,
  };
}

/**
 * Exact net shift hours using decimal.js from shift template minutes (crossesMidnight aware).
 */
export function shiftTemplateNetHours(tpl: {
  start_minute: number;
  end_minute: number;
  break_minutes: number;
  crosses_midnight: boolean;
}): DecimalValue {
  const spanMinutes = tpl.crosses_midnight
    ? 1440 - tpl.start_minute + tpl.end_minute
    : tpl.end_minute - tpl.start_minute;
  const netMinutes = Math.max(0, spanMinutes - Math.max(0, tpl.break_minutes));
  return money(netMinutes).div(60);
}

export async function loadOrgAnnualOvertimeCap(trx: Trx, orgId: string): Promise<HrOvertimeAnnualCapHours> {
  const row = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['hr_overtime_annual_cap_hours'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  return normalizeAnnualCapHours(row?.hr_overtime_annual_cap_hours);
}

export interface EmployeeDateShiftHoursMap {
  byEmployeeDate: Map<string, DecimalValue>;
}

/**
 * Loads assigned shift normal hours for a set of employees on given dates.
 * RLS on shift_assignment safely scopes visibility per caller role.
 */
export async function loadShiftNormalHoursForEmployeeDates(
  trx: Trx,
  orgId: string,
  employeeIds: readonly string[],
  dates: readonly string[],
): Promise<Map<string, DecimalValue>> {
  const out = new Map<string, DecimalValue>();
  if (employeeIds.length === 0 || dates.length === 0) return out;
  const uniqueEmps = [...new Set(employeeIds)];
  const uniqueDates = [...new Set(dates)];
  const rows = await trx
    .selectFrom('ludy_hr.shift_assignment as sa')
    .innerJoin('ludy_hr.shift_template as st', (join) =>
      join
        .onRef('st.org_id', '=', 'sa.org_id')
        .onRef('st.legal_entity_id', '=', 'sa.legal_entity_id')
        .onRef('st.id', '=', 'sa.shift_template_id'),
    )
    .select([
      'sa.employee_id',
      'sa.work_date',
      'st.start_minute',
      'st.end_minute',
      'st.break_minutes',
      'st.crosses_midnight',
    ])
    .where('sa.org_id', '=', orgId)
    .where('sa.employee_id', 'in', uniqueEmps)
    .where('sa.work_date', 'in', uniqueDates)
    .execute();

  for (const r of rows) {
    const key = `${r.employee_id}:${isoDateOnly(r.work_date)}`;
    const prev = out.get(key) ?? ZERO;
    out.set(key, prev.plus(shiftTemplateNetHours(r)));
  }
  return out;
}

export interface EmployeeOtAccumulator {
  dayHours: Map<string, DecimalValue>;
  monthHours: Map<string, DecimalValue>;
  yearHours: Map<string, DecimalValue>;
}

/**
 * Loads active (pending_l1, pending_final, approved) OT hours per employee for the given years.
 * Note: under RLS, non-admin callers (self or L1/branch managers) only see permitted rows.
 */
export async function loadActiveOvertimeTotalsByEmployees(
  trx: Trx,
  orgId: string,
  employeeIds: readonly string[],
  years: readonly string[],
  excludeRequestId?: string,
): Promise<EmployeeOtAccumulator> {
  const dayHours = new Map<string, DecimalValue>();
  const monthHours = new Map<string, DecimalValue>();
  const yearHours = new Map<string, DecimalValue>();
  if (employeeIds.length === 0 || years.length === 0) {
    return { dayHours, monthHours, yearHours };
  }
  const uniqueEmps = [...new Set(employeeIds)];
  const uniqueYears = [...new Set(years)].sort();
  const minDate = `${uniqueYears[0]}-01-01`;
  const maxDate = `${uniqueYears[uniqueYears.length - 1]}-12-31`;

  let q = trx
    .selectFrom('ludy_hr.overtime_request')
    .select(['id', 'employee_id', 'work_date', 'month', 'hours'])
    .where('org_id', '=', orgId)
    .where('employee_id', 'in', uniqueEmps)
    .where('work_date', '>=', minDate)
    .where('work_date', '<=', maxDate)
    .where('status', 'in', ['pending_l1', 'pending_final', 'approved']);

  if (excludeRequestId) {
    q = q.where('id', '!=', excludeRequestId);
  }

  const rows = await q.execute();
  for (const r of rows) {
    const h = toDec(r.hours);
    const workDate = isoDateOnly(r.work_date);
    const year = workDate.slice(0, 4);
    if (!uniqueYears.includes(year)) continue;

    const dKey = `${r.employee_id}:${workDate}`;
    dayHours.set(dKey, (dayHours.get(dKey) ?? ZERO).plus(h));

    const mKey = `${r.employee_id}:${r.month}`;
    monthHours.set(mKey, (monthHours.get(mKey) ?? ZERO).plus(h));

    const yKey = `${r.employee_id}:${year}`;
    yearHours.set(yKey, (yearHours.get(yKey) ?? ZERO).plus(h));
  }
  return { dayHours, monthHours, yearHours };
}

/**
 * Convenience DB evaluator for a single employee on a target workDate (used by shift assign/swap/claim & OT submit/approve).
 */
export async function evaluateEmployeeArt107Caps(
  trx: Trx,
  orgId: string,
  args: {
    employeeId: string;
    workDate: string;
    overrideNormalShiftHours?: DecimalValue | string | number;
    additionalOtHours?: DecimalValue | string | number;
    excludeOvertimeRequestId?: string;
  },
): Promise<HrOtCapEvaluation> {
  const month = args.workDate.slice(0, 7);
  const year = args.workDate.slice(0, 4);

  const [annualCapHours, normalHoursMap, otAcc] = await Promise.all([
    loadOrgAnnualOvertimeCap(trx, orgId),
    args.overrideNormalShiftHours !== undefined
      ? Promise.resolve(null)
      : loadShiftNormalHoursForEmployeeDates(trx, orgId, [args.employeeId], [args.workDate]),
    loadActiveOvertimeTotalsByEmployees(
      trx,
      orgId,
      [args.employeeId],
      [year],
      args.excludeOvertimeRequestId,
    ),
  ]);

  const normalShiftHoursToday =
    args.overrideNormalShiftHours !== undefined
      ? toDec(args.overrideNormalShiftHours)
      : (normalHoursMap?.get(`${args.employeeId}:${args.workDate}`) ?? ZERO);

  return evaluateLaborCodeArt107Caps({
    normalShiftHoursToday,
    existingDailyOtHours: otAcc.dayHours.get(`${args.employeeId}:${args.workDate}`) ?? ZERO,
    additionalOtHours: args.additionalOtHours ?? ZERO,
    existingMonthlyOtHours: otAcc.monthHours.get(`${args.employeeId}:${month}`) ?? ZERO,
    existingAnnualOtHours: otAcc.yearHours.get(`${args.employeeId}:${year}`) ?? ZERO,
    annualCapHours,
  });
}

export function deduplicateOtCapWarnings(warnings: readonly HrOtCapWarning[]): HrOtCapWarning[] {
  const best = new Map<string, HrOtCapWarning>();
  for (const w of warnings) {
    const existing = best.get(w.code);
    if (!existing || w.percentOfCap > existing.percentOfCap) {
      best.set(w.code, w);
    }
  }
  return [...best.values()];
}
