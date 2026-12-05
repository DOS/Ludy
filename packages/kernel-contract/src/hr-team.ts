// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7B (#5379): team absence calendar ("Who's Out"), visual org chart,
// RBAC-safe internal directory, upcoming birthdays/anniversaries, and Ly absence coverage summary.
import { z } from 'zod';
import { HR_PAY_FUNCTIONS } from './hr.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_TENURE_BUCKETS = ['under_1y', '1_to_3y', '3_to_5y', '5y_plus', 'unknown'] as const;
export type HrTenureBucket = (typeof HR_TENURE_BUCKETS)[number];

export const HR_TEAM_ABSENCE_SOURCES = ['leave', 'trip'] as const;
export type HrTeamAbsenceSource = (typeof HR_TEAM_ABSENCE_SOURCES)[number];

export const HR_TEAM_CELEBRATION_KINDS = ['birthday', 'anniversary'] as const;
export type HrTeamCelebrationKind = (typeof HR_TEAM_CELEBRATION_KINDS)[number];

export const HR_ABSENCE_COVERAGE_AI_REASONS = ['ok', 'off', 'budget', 'rate_limited', 'refused', 'unavailable'] as const;
export type HrAbsenceCoverageAiReason = (typeof HR_ABSENCE_COVERAGE_AI_REASONS)[number];

export const HR_TEAM_ABSENCE_MAX_SPAN_DAYS = 93;

export const zHrAbsenceOverlap = z.object({
  requestId: zId,
  source: z.enum(HR_TEAM_ABSENCE_SOURCES),
  employeeId: zId,
  employeeName: z.string(),
  startOn: zLocalDate,
  endOn: zLocalDate,
});
export type HrAbsenceOverlap = z.infer<typeof zHrAbsenceOverlap>;

export const zHrTeamDirectoryAsk = z.strictObject({
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  search: z.string().trim().max(120).optional(),
});
export type HrTeamDirectoryAsk = z.input<typeof zHrTeamDirectoryAsk>;

export const zHrTeamDirectoryMember = z.object({
  id: zId,
  legalEntityId: zId,
  displayName: z.string(),
  jobTitle: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workEmail: z.string().nullable(),
  startedOn: zLocalDate.nullable(),
  tenureBucket: z.enum(HR_TENURE_BUCKETS),
  isManager: z.boolean(),
});
export type HrTeamDirectoryMember = z.infer<typeof zHrTeamDirectoryMember>;

export const zHrTeamDirectoryResult = z.object({
  items: z.array(zHrTeamDirectoryMember),
  totalActive: z.number().int().nonnegative(),
});
export type HrTeamDirectoryResult = z.infer<typeof zHrTeamDirectoryResult>;

export const zHrTeamOrgChartAsk = z.strictObject({
  legalEntityId: zId.optional(),
});
export type HrTeamOrgChartAsk = z.input<typeof zHrTeamOrgChartAsk>;

export const zHrOrgChartDepartment = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  code: z.string().nullable(),
  payFunction: z.enum(HR_PAY_FUNCTIONS),
  managerUserId: zId.nullable(),
  managerName: z.string().nullable(),
  activeEmployees: z.number().int().nonnegative(),
  members: z.array(zHrTeamDirectoryMember),
});
export type HrOrgChartDepartment = z.infer<typeof zHrOrgChartDepartment>;

export const zHrTeamOrgChartResult = z.object({
  departments: z.array(zHrOrgChartDepartment),
  unassignedMembers: z.array(zHrTeamDirectoryMember),
  unassignedCount: z.number().int().nonnegative(),
  totalActive: z.number().int().nonnegative(),
});
export type HrTeamOrgChartResult = z.infer<typeof zHrTeamOrgChartResult>;

export const zHrTeamAbsencesAsk = z
  .strictObject({
    startOn: zLocalDate,
    endOn: zLocalDate,
    legalEntityId: zId.optional(),
    departmentId: zId.optional(),
  })
  .refine((v) => v.endOn >= v.startOn, { message: 'endOn must be on or after startOn', path: ['endOn'] });
export type HrTeamAbsencesAsk = z.input<typeof zHrTeamAbsencesAsk>;

export const zHrTeamAbsenceItem = z.object({
  requestId: zId,
  source: z.enum(HR_TEAM_ABSENCE_SOURCES),
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  days: z.string(),
});
export type HrTeamAbsenceItem = z.infer<typeof zHrTeamAbsenceItem>;

export const zHrTeamAbsencesResult = z.object({
  startOn: zLocalDate,
  endOn: zLocalDate,
  items: z.array(zHrTeamAbsenceItem),
});
export type HrTeamAbsencesResult = z.infer<typeof zHrTeamAbsencesResult>;

export const zHrTeamCelebrationsAsk = z.strictObject({
  windowDays: z.number().int().min(1).max(60).default(30),
  now: z.iso.datetime({ offset: true }).optional(),
});
export type HrTeamCelebrationsAsk = z.input<typeof zHrTeamCelebrationsAsk>;

export const zHrTeamCelebrationItem = z.object({
  employeeId: zId,
  displayName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  kind: z.enum(HR_TEAM_CELEBRATION_KINDS),
  dayMonth: z.string(),
  occurrenceDate: zLocalDate,
  yearsOfService: z.number().int().min(1).nullable(),
});
export type HrTeamCelebrationItem = z.infer<typeof zHrTeamCelebrationItem>;

export const zHrTeamCelebrationsResult = z.object({
  today: zLocalDate,
  items: z.array(zHrTeamCelebrationItem),
});
export type HrTeamCelebrationsResult = z.infer<typeof zHrTeamCelebrationsResult>;

export const zHrAbsenceCoverageDepartment = z.object({
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  activeHeadcount: z.number().int().nonnegative(),
  absentCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
});
export type HrAbsenceCoverageDepartment = z.infer<typeof zHrAbsenceCoverageDepartment>;

export const zHrAbsenceCoverageEntry = z.object({
  requestId: zId,
  source: z.enum(HR_TEAM_ABSENCE_SOURCES),
  status: z.enum(['approved', 'pending_l1', 'pending_final']),
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  startOn: zLocalDate,
  endOn: zLocalDate,
});
export type HrAbsenceCoverageEntry = z.infer<typeof zHrAbsenceCoverageEntry>;

export const zHrAbsenceCoverageAsk = z
  .strictObject({
    startOn: zLocalDate.optional(),
    endOn: zLocalDate.optional(),
    legalEntityId: zId.optional(),
    departmentId: zId.optional(),
    lang: z.enum(['vi', 'en']).optional(),
  })
  .refine((v) => !v.startOn || !v.endOn || v.endOn >= v.startOn, {
    message: 'endOn must be on or after startOn',
    path: ['endOn'],
  });
export type HrAbsenceCoverageAsk = z.input<typeof zHrAbsenceCoverageAsk>;

export const zHrAbsenceCarryoverEntry = z.object({
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  carriedDays: z.string(),
  remainingCarriedDays: z.string(),
  payoutDays: z.string(),
  expiresOn: zLocalDate,
  status: z.enum(['preview', 'committed', 'expired', 'settled']),
});
export type HrAbsenceCarryoverEntry = z.infer<typeof zHrAbsenceCarryoverEntry>;

export const zHrAbsenceCarryoverSnapshot = z.object({
  toYear: z.number().int(),
  totalEntries: z.number().int().nonnegative(),
  committedEntries: z.number().int().nonnegative(),
  expiringSoonEntries: z.number().int().nonnegative(),
  totalCarriedDays: z.string(),
  totalRemainingCarriedDays: z.string(),
  totalPayoutDays: z.string(),
  totalPayoutAmount: z.string(),
  entries: z.array(zHrAbsenceCarryoverEntry),
});
export type HrAbsenceCarryoverSnapshot = z.infer<typeof zHrAbsenceCarryoverSnapshot>;

export const zHrAbsenceCarryoverLiabilityBrief = z.object({
  toYear: z.number().int(),
  totalEntries: z.number().int().nonnegative(),
  committedEntries: z.number().int().nonnegative(),
  expiringSoonEntries: z.number().int().nonnegative(),
  totalCarriedDays: z.string(),
  totalRemainingCarriedDays: z.string(),
  totalPayoutDays: z.string(),
  totalPayoutAmount: z.string(),
});
export type HrAbsenceCarryoverLiabilityBrief = z.infer<typeof zHrAbsenceCarryoverLiabilityBrief>;

export const zHrAbsenceCoverageSnapshot = z.object({
  legalEntityId: zId.nullable(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  lang: z.enum(['vi', 'en']),
  departments: z.array(zHrAbsenceCoverageDepartment),
  absences: z.array(zHrAbsenceCoverageEntry),
  carryoverSummary: zHrAbsenceCarryoverSnapshot.optional(),
});
export type HrAbsenceCoverageSnapshot = z.infer<typeof zHrAbsenceCoverageSnapshot>;

export const zHrAbsenceCoverageAiStatus = z.object({
  ok: z.boolean(),
  reason: z.enum(HR_ABSENCE_COVERAGE_AI_REASONS),
});
export type HrAbsenceCoverageAiStatus = z.infer<typeof zHrAbsenceCoverageAiStatus>;

export const zHrAbsenceCoverageBrief = z.object({
  legalEntityId: zId.nullable(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  departments: z.array(zHrAbsenceCoverageDepartment),
  summary: z.string(),
  highlights: z.array(z.string()),
  carryoverSummary: zHrAbsenceCarryoverLiabilityBrief.optional(),
  tainted: z.literal(true),
  ai: zHrAbsenceCoverageAiStatus,
});
export type HrAbsenceCoverageBrief = z.infer<typeof zHrAbsenceCoverageBrief>;

export const zHrAbsenceCoverageAudit = z.strictObject({
  legalEntityId: zId.nullable(),
  departmentId: zId.nullable().optional(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  aiReason: z.enum(HR_ABSENCE_COVERAGE_AI_REASONS),
  absenceCount: z.number().int().min(0),
});
export type HrAbsenceCoverageAudit = z.infer<typeof zHrAbsenceCoverageAudit>;
