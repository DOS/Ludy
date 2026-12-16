// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 29 (S29-1, #9076): L1 Team Manager Console schemas (department L1 queue,
// 14-day coverage risk strip, annual OT cap watch) and zero-PII metered Ly coverage advisor.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const HR_TEAM_MANAGER_COVERAGE_DAYS = 14;

export const HR_TEAM_MANAGER_COVERAGE_RISK_LEVELS = ['normal', 'watch', 'risk'] as const;
export type HrTeamManagerCoverageRiskLevel =
  (typeof HR_TEAM_MANAGER_COVERAGE_RISK_LEVELS)[number];

export const HR_TEAM_MANAGER_QUEUE_KINDS = [
  'leave_request',
  'overtime_request',
  'attendance_correction',
  'shift_swap',
] as const;
export type HrTeamManagerQueueKind = (typeof HR_TEAM_MANAGER_QUEUE_KINDS)[number];

export const HR_TEAM_MANAGER_OT_WATCH_STATUSES = ['warning', 'exceeded'] as const;
export type HrTeamManagerOtWatchStatus = (typeof HR_TEAM_MANAGER_OT_WATCH_STATUSES)[number];

export const HR_TEAM_MANAGER_AI_MODES = ['used', 'off', 'over_budget', 'error'] as const;
export type HrTeamManagerAiMode = (typeof HR_TEAM_MANAGER_AI_MODES)[number];

export const zHrTeamManagerConsoleReadInput = z.strictObject({
  departmentId: zId.optional(),
  asOfDate: zLocalDate.optional(),
});
export type HrTeamManagerConsoleReadInput = z.input<typeof zHrTeamManagerConsoleReadInput>;

export const zHrTeamManagerDepartmentMeta = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  activeHeadcount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  viaDelegation: z.boolean(),
  delegatorUserId: zId.nullable(),
  delegatorName: z.string().nullable(),
});
export type HrTeamManagerDepartmentMeta = z.infer<typeof zHrTeamManagerDepartmentMeta>;

export const zHrTeamManagerKpis = z.object({
  pendingCount: z.number().int().nonnegative(),
  cleanBatchEligibleCount: z.number().int().nonnegative(),
  highRiskDaysCount: z.number().int().nonnegative(),
  watchDaysCount: z.number().int().nonnegative(),
  otCapWatchCount: z.number().int().nonnegative(),
});
export type HrTeamManagerKpis = z.infer<typeof zHrTeamManagerKpis>;

export const zHrTeamManagerCoverageDay = z.object({
  date: zLocalDate,
  dayAlias: z.string(),
  activeHeadcount: z.number().int().nonnegative(),
  approvedAbsenceCount: z.number().int().nonnegative(),
  pendingLeaveCount: z.number().int().nonnegative(),
  coveragePct: z.number().int().min(0).max(100),
  projectedCoveragePct: z.number().int().min(0).max(100),
  riskLevel: z.enum(HR_TEAM_MANAGER_COVERAGE_RISK_LEVELS),
});
export type HrTeamManagerCoverageDay = z.infer<typeof zHrTeamManagerCoverageDay>;

export const zHrTeamManagerQueueApprovalPayload = z.object({
  kind: z.enum(HR_TEAM_MANAGER_QUEUE_KINDS),
  id: zId,
});
export type HrTeamManagerQueueApprovalPayload = z.infer<typeof zHrTeamManagerQueueApprovalPayload>;

export const zHrTeamManagerQueueDateRange = z.object({
  startOn: zLocalDate,
  endOn: zLocalDate,
});
export type HrTeamManagerQueueDateRange = z.infer<typeof zHrTeamManagerQueueDateRange>;

export const zHrTeamManagerQueueItem = z.object({
  id: zId,
  kind: z.enum(HR_TEAM_MANAGER_QUEUE_KINDS),
  subKind: z.string().nullable(),
  employeeId: zId,
  employeeName: z.string(),
  employeeCode: z.string(),
  departmentId: zId,
  departmentName: z.string(),
  submittedAt: z.string(),
  summary: z.string(),
  dateRange: zHrTeamManagerQueueDateRange,
  viaDelegation: z.boolean(),
  delegatorUserId: zId.nullable(),
  delegatorName: z.string().nullable(),
  isSelfBlocked: z.boolean(),
  hasCoverageOverlap: z.boolean(),
  exceedsOtCap: z.boolean(),
  cleanBatchEligible: z.boolean(),
  attentionFlags: z.array(z.string()),
  approvalPayload: zHrTeamManagerQueueApprovalPayload,
});
export type HrTeamManagerQueueItem = z.infer<typeof zHrTeamManagerQueueItem>;

export const zHrTeamManagerOtCapWatchItem = z.object({
  employeeId: zId,
  employeeName: z.string(),
  employeeCode: z.string(),
  departmentId: zId,
  departmentName: z.string(),
  ytdHours: z.string(),
  annualCapHours: z.union([z.literal(200), z.literal(300)]),
  utilizationPct: z.number().nonnegative(),
  status: z.enum(HR_TEAM_MANAGER_OT_WATCH_STATUSES),
});
export type HrTeamManagerOtCapWatchItem = z.infer<typeof zHrTeamManagerOtCapWatchItem>;

export const zHrTeamManagerConsoleResult = z.object({
  managesTeam: z.boolean(),
  asOfDate: zLocalDate,
  departments: z.array(zHrTeamManagerDepartmentMeta),
  selectedDepartmentId: zId.nullable(),
  kpis: zHrTeamManagerKpis,
  coverageStrip: z.array(zHrTeamManagerCoverageDay),
  pendingQueue: z.array(zHrTeamManagerQueueItem),
  otCapWatch: z.array(zHrTeamManagerOtCapWatchItem),
});
export type HrTeamManagerConsoleResult = z.infer<typeof zHrTeamManagerConsoleResult>;

export const zHrTeamManagerConsoleAiStatusInput = z.strictObject({
  departmentId: zId.optional(),
});
export type HrTeamManagerConsoleAiStatusInput = z.input<
  typeof zHrTeamManagerConsoleAiStatusInput
>;

export const zHrTeamManagerConsoleAiStatusResult = z.object({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrTeamManagerConsoleAiStatusResult = z.infer<
  typeof zHrTeamManagerConsoleAiStatusResult
>;

export const zHrTeamManagerConsoleAiAuditCommandInput = z.strictObject({
  asOfDate: zLocalDate,
  departmentCount: z.number().int().nonnegative().max(100),
  pendingCount: z.number().int().nonnegative().max(10000),
  highRiskDaysCount: z.number().int().nonnegative().max(14),
  otCapWatchCount: z.number().int().nonnegative().max(10000),
  aiMode: z.enum(HR_TEAM_MANAGER_AI_MODES),
});
export type HrTeamManagerConsoleAiAuditCommandInput = z.input<
  typeof zHrTeamManagerConsoleAiAuditCommandInput
>;

export const zHrTeamManagerCoverageAdviseInput = z.strictObject({
  departmentId: zId.optional(),
  asOfDate: zLocalDate.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrTeamManagerCoverageAdviseInput = z.input<
  typeof zHrTeamManagerCoverageAdviseInput
>;

export const zHrTeamManagerCoverageAdviseResult = z.object({
  ai: z.enum(HR_TEAM_MANAGER_AI_MODES),
  tainted: z.literal(true),
  managesTeam: z.boolean(),
  asOfDate: zLocalDate,
  selectedDepartmentId: zId.nullable(),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrTeamManagerCoverageAdviseResult = z.infer<
  typeof zHrTeamManagerCoverageAdviseResult
>;
