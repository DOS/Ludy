// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-1 (#9861): Multi-branch work locations and shift staffing targets.
// Zero-setup SME default: an org with 0 work locations runs single-location shifts identically to Stage 18.
import { z } from 'zod';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_WORK_LOCATION_CODE_MAX = 32;
export const HR_WORK_LOCATION_NAME_MAX = 120;
export const HR_WORK_LOCATION_ADDRESS_MAX = 300;
export const HR_STAFFING_TARGET_HEADCOUNT_MAX = 500;

export const zHrWorkLocationCode = z
  .string()
  .trim()
  .min(1)
  .max(HR_WORK_LOCATION_CODE_MAX)
  .regex(/^[A-Za-z0-9._-]+$/, 'work location code must use ASCII letters, numbers, dots, underscores, or hyphens')
  .transform((v) => v.toUpperCase());

export const zHrWorkLocationName = z
  .string()
  .trim()
  .min(1)
  .max(HR_WORK_LOCATION_NAME_MAX)
  .refine(noNul, 'no NUL character');

export const zHrWorkLocationAddress = z
  .string()
  .trim()
  .min(1)
  .max(HR_WORK_LOCATION_ADDRESS_MAX)
  .refine(noNul, 'no NUL character');

export const zHrWorkLocationView = z.object({
  id: zId,
  legalEntityId: zId,
  code: z.string(),
  name: z.string(),
  address: z.string().nullable(),
  managerUserId: zId.nullable(),
  managerName: z.string().nullable(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrWorkLocationView = z.infer<typeof zHrWorkLocationView>;

export const zHrWorkLocationList = z.strictObject({
  legalEntityId: zId.optional(),
  includeArchived: z.boolean().default(false),
});
export type HrWorkLocationList = z.input<typeof zHrWorkLocationList>;

export const zHrWorkLocationListResult = z.object({
  legalEntityId: zId,
  locations: z.array(zHrWorkLocationView),
});
export type HrWorkLocationListResult = z.infer<typeof zHrWorkLocationListResult>;

export const zHrWorkLocationCreate = z.strictObject({
  legalEntityId: zId.optional(),
  code: zHrWorkLocationCode,
  name: zHrWorkLocationName,
  address: zHrWorkLocationAddress.nullable().optional(),
  managerUserId: zId.nullable().optional(),
});
export type HrWorkLocationCreate = z.input<typeof zHrWorkLocationCreate>;

export const zHrWorkLocationUpdate = z
  .strictObject({
    locationId: zId,
    code: zHrWorkLocationCode.optional(),
    name: zHrWorkLocationName.optional(),
    address: zHrWorkLocationAddress.nullable().optional(),
  })
  .refine(
    (v) => v.code !== undefined || v.name !== undefined || v.address !== undefined,
    { message: 'at least one location field must be provided' },
  );
export type HrWorkLocationUpdate = z.input<typeof zHrWorkLocationUpdate>;

export const zHrWorkLocationArchive = z.strictObject({
  locationId: zId,
});
export type HrWorkLocationArchive = z.input<typeof zHrWorkLocationArchive>;

export const zHrWorkLocationSetManager = z.strictObject({
  locationId: zId,
  managerUserId: zId.nullable(),
});
export type HrWorkLocationSetManager = z.input<typeof zHrWorkLocationSetManager>;

export const zHrShiftStaffingTargetView = z.object({
  id: zId,
  legalEntityId: zId,
  workLocationId: zId.nullable(),
  workLocationCode: z.string().nullable(),
  workLocationName: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  shiftTemplateId: zId,
  shiftCode: z.string(),
  shiftName: z.string(),
  dayOfWeek: z.number().int().min(0).max(6).nullable(),
  minHeadcount: z.number().int().min(0).max(HR_STAFFING_TARGET_HEADCOUNT_MAX),
  targetHeadcount: z.number().int().min(0).max(HR_STAFFING_TARGET_HEADCOUNT_MAX),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrShiftStaffingTargetView = z.infer<typeof zHrShiftStaffingTargetView>;

export const zHrShiftStaffingTargetList = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.optional(),
  departmentId: zId.optional(),
  shiftTemplateId: zId.optional(),
  includeArchived: z.boolean().default(false),
});
export type HrShiftStaffingTargetList = z.input<typeof zHrShiftStaffingTargetList>;

export const zHrShiftStaffingTargetListResult = z.object({
  legalEntityId: zId,
  targets: z.array(zHrShiftStaffingTargetView),
});
export type HrShiftStaffingTargetListResult = z.infer<typeof zHrShiftStaffingTargetListResult>;

export const zHrShiftStaffingTargetUpsert = z
  .strictObject({
    targetId: zId.optional(),
    legalEntityId: zId.optional(),
    workLocationId: zId.nullable().optional(),
    departmentId: zId.nullable().optional(),
    shiftTemplateId: zId,
    dayOfWeek: z.number().int().min(0).max(6).nullable().optional(),
    minHeadcount: z.number().int().min(0).max(HR_STAFFING_TARGET_HEADCOUNT_MAX),
    targetHeadcount: z.number().int().min(0).max(HR_STAFFING_TARGET_HEADCOUNT_MAX),
  })
  .refine((v) => v.targetHeadcount >= v.minHeadcount, {
    message: 'targetHeadcount must be greater than or equal to minHeadcount',
    path: ['targetHeadcount'],
  });
export type HrShiftStaffingTargetUpsert = z.input<typeof zHrShiftStaffingTargetUpsert>;

export const zHrShiftStaffingTargetArchive = z.strictObject({
  targetId: zId,
});
export type HrShiftStaffingTargetArchive = z.input<typeof zHrShiftStaffingTargetArchive>;
