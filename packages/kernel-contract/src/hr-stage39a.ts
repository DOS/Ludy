// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39A S39A-1 (#10359, docs/plan/payroll.md section 38):
// Per-worked-day recurring allowance basis, Chuyen can attendance bonus policy CRUD contracts,
// and branch payroll allocation method union.
import { z } from 'zod';
import { zHrWage } from './hr.ts';
import { zHrDays } from './hr-payroll.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_RECURRING_ALLOWANCE_CALC_BASES = ['flat_monthly', 'per_worked_day'] as const;
export type HrRecurringAllowanceCalcBasis = (typeof HR_RECURRING_ALLOWANCE_CALC_BASES)[number];

export const HR_BRANCH_ALLOCATION_METHODS = ['hours_weighted', 'home_location'] as const;
export type HrBranchAllocationMethod = (typeof HR_BRANCH_ALLOCATION_METHODS)[number];

const zPositiveBonusAmount = zHrWage.refine((v) => !/^0+(\.0+)?$/.test(v), 'bonusAmount must be greater than 0');
const zPolicyName = z.string().trim().min(1).max(120).refine(noNul, 'no NUL character');

function decimalDayNum(value: string): number {
  return Number.parseFloat(value);
}

export const zHrDayWithin31 = zHrDays.refine((v) => decimalDayNum(v) <= 31, 'days must be at most 31');
export const zHrProrateCapDays = zHrDays.refine(
  (v) => decimalDayNum(v) > 0 && decimalDayNum(v) <= 31,
  'prorateCapDays must be greater than 0 and at most 31',
);

export const zHrAttendanceBonusPolicyList = z.strictObject({
  legalEntityId: zId.optional(),
  activeOnly: z.boolean().default(false),
  workLocationId: zId.nullable().optional(),
  departmentId: zId.nullable().optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrAttendanceBonusPolicyList = z.input<typeof zHrAttendanceBonusPolicyList>;

export const zHrAttendanceBonusPolicyCreate = z
  .strictObject({
    legalEntityId: zId.optional(),
    name: zPolicyName,
    bonusAmount: zPositiveBonusAmount,
    maxLateCount: z.number().int().min(0).max(31).default(0),
    maxEarlyLeaveCount: z.number().int().min(0).max(31).default(0),
    maxUnpaidLeaveDays: zHrDayWithin31.default('0'),
    minWorkedDays: zHrProrateCapDays.nullable().optional(),
    allowMissingCheckout: z.boolean().default(false),
    workLocationId: zId.nullable().optional(),
    departmentId: zId.nullable().optional(),
    effectiveFrom: zLocalDate.nullable().optional(),
    effectiveTo: zLocalDate.nullable().optional(),
  })
  .refine(
    (v) =>
      v.effectiveFrom === undefined ||
      v.effectiveFrom === null ||
      v.effectiveTo === undefined ||
      v.effectiveTo === null ||
      v.effectiveTo >= v.effectiveFrom,
    { message: 'effectiveTo must be on or after effectiveFrom', path: ['effectiveTo'] },
  );
export type HrAttendanceBonusPolicyCreate = z.input<typeof zHrAttendanceBonusPolicyCreate>;

export const zHrAttendanceBonusPolicyUpdate = z
  .strictObject({
    policyId: zId,
    name: zPolicyName.optional(),
    bonusAmount: zPositiveBonusAmount.optional(),
    maxLateCount: z.number().int().min(0).max(31).optional(),
    maxEarlyLeaveCount: z.number().int().min(0).max(31).optional(),
    maxUnpaidLeaveDays: zHrDayWithin31.optional(),
    minWorkedDays: zHrProrateCapDays.nullable().optional(),
    allowMissingCheckout: z.boolean().optional(),
    workLocationId: zId.nullable().optional(),
    departmentId: zId.nullable().optional(),
    active: z.boolean().optional(),
    effectiveFrom: zLocalDate.nullable().optional(),
    effectiveTo: zLocalDate.nullable().optional(),
  })
  .refine(
    (v) =>
      v.effectiveFrom === undefined ||
      v.effectiveFrom === null ||
      v.effectiveTo === undefined ||
      v.effectiveTo === null ||
      v.effectiveTo >= v.effectiveFrom,
    { message: 'effectiveTo must be on or after effectiveFrom', path: ['effectiveTo'] },
  );
export type HrAttendanceBonusPolicyUpdate = z.input<typeof zHrAttendanceBonusPolicyUpdate>;

export const zHrAttendanceBonusPolicyRef = z.strictObject({
  policyId: zId,
});
export type HrAttendanceBonusPolicyRef = z.infer<typeof zHrAttendanceBonusPolicyRef>;

export const zHrAttendanceBonusPolicyView = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  bonusAmount: z.string(),
  maxLateCount: z.number().int(),
  maxEarlyLeaveCount: z.number().int(),
  maxUnpaidLeaveDays: z.string(),
  minWorkedDays: z.string().nullable(),
  allowMissingCheckout: z.boolean(),
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  active: z.boolean(),
  effectiveFrom: z.string().nullable(),
  effectiveTo: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrAttendanceBonusPolicyView = z.infer<typeof zHrAttendanceBonusPolicyView>;

export const zHrAttendanceBonusPolicyActionResult = z.object({
  policyId: zId,
  active: z.boolean(),
});
export type HrAttendanceBonusPolicyActionResult = z.infer<typeof zHrAttendanceBonusPolicyActionResult>;
