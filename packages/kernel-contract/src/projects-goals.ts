// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 1 (#6619, parent #6617, ADR-0066): Unified Projects Goals / OKR Bridge & Org Toggle contracts.
import { z } from 'zod';
import {
  HR_OKR_SCOPES,
  zHrOkrAlignmentObjective,
  zHrOkrQuarter,
} from './hr-okr.ts';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_GOAL_TITLE_MAX = 200;
export const PROJECT_GOAL_DESCRIPTION_MAX = 4000;
export const PROJECT_GOAL_UNIT_MAX = 24;
export const PROJECT_GOAL_CHECKIN_NOTE_MAX = 2000;
export const PROJECT_GOAL_MAX_ACTIVE_CHILDREN = 10;
export const PROJECT_GOAL_STALE_DAYS = 7;
export const PROJECT_GOAL_CHECKINS_LIMIT = 20;
export const PROJECT_GOALS_LIST_LIMIT = 200;
export const PROJECT_GOAL_QUARTER_RE = /^[0-9]{4}-Q[1-4]$/;
export const PROJECT_GOAL_PCT_RE = /^(?:100(?:\.0{1,2})?|[0-9]{1,2}(?:\.[0-9]{1,2})?)$/;
export const PROJECT_GOAL_DECIMAL_RE = /^-?(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;

export const PROJECT_GOAL_STATUSES = ['draft', 'active', 'at_risk', 'achieved', 'archived'] as const;
export type ProjectGoalStatus = (typeof PROJECT_GOAL_STATUSES)[number];
export const zProjectGoalStatus = z.enum(PROJECT_GOAL_STATUSES);

export const PROJECT_GOAL_CREATE_STATUSES = ['draft', 'active', 'at_risk', 'achieved'] as const;
export type ProjectGoalCreateStatus = (typeof PROJECT_GOAL_CREATE_STATUSES)[number];
export const zProjectGoalCreateStatus = z.enum(PROJECT_GOAL_CREATE_STATUSES);

export const PROJECT_GOAL_PROGRESS_MODES = ['auto_tasks', 'auto_milestones', 'auto_children', 'metric', 'manual'] as const;
export type ProjectGoalProgressMode = (typeof PROJECT_GOAL_PROGRESS_MODES)[number];
export const zProjectGoalProgressMode = z.enum(PROJECT_GOAL_PROGRESS_MODES);

export const PROJECT_GOAL_HEALTHS = ['on_track', 'at_risk', 'off_track'] as const;
export type ProjectGoalHealth = (typeof PROJECT_GOAL_HEALTHS)[number];
export const zProjectGoalHealth = z.enum(PROJECT_GOAL_HEALTHS);

export const PROJECT_GOAL_METRIC_TYPES = ['percent', 'number', 'currency'] as const;
export type ProjectGoalMetricType = (typeof PROJECT_GOAL_METRIC_TYPES)[number];
export const zProjectGoalMetricType = z.enum(PROJECT_GOAL_METRIC_TYPES);

const noNul = (value: string): boolean => !value.includes('\0');

export const zProjectGoalPct = z
  .string()
  .trim()
  .regex(PROJECT_GOAL_PCT_RE, 'Progress percent must be between 0 and 100');

export const zProjectGoalDecimal = z
  .string()
  .trim()
  .regex(PROJECT_GOAL_DECIMAL_RE, 'Value must be a valid decimal number');

export const zProjectGoalAlignmentBadge = z.object({
  id: zId,
  linkId: zId,
  title: z.string(),
  quarter: zHrOkrQuarter.nullable(),
  status: zProjectGoalStatus,
  progressMode: zProjectGoalProgressMode,
  computedProgressPct: z.string(),
});
export type ProjectGoalAlignmentBadge = z.infer<typeof zProjectGoalAlignmentBadge>;

export const zProjectGoalLinkView = z.object({
  id: zId,
  goalId: zId,
  projectId: zId,
  projectName: z.string(),
  projectStatus: z.string(),
  milestoneId: zId.nullable(),
  milestoneName: z.string().nullable(),
  milestoneStatus: z.string().nullable(),
  taskId: zId.nullable(),
  taskTitle: z.string().nullable(),
  taskStatus: z.string().nullable(),
  doneCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  progressPct: z.string(),
  canUnlink: z.boolean(),
  createdAt: z.string(),
});
export type ProjectGoalLinkView = z.infer<typeof zProjectGoalLinkView>;

export const zProjectGoalHrAlignment = z.object({
  objectiveId: zId.nullable(),
  keyResultId: zId.nullable(),
  accessible: z.boolean(),
  objectiveTitle: z.string().nullable(),
  quarter: zHrOkrQuarter.nullable(),
  scope: z.enum(HR_OKR_SCOPES).nullable(),
  keyResultTitle: z.string().nullable(),
  keyResultProgressPct: z.string().nullable(),
});
export type ProjectGoalHrAlignment = z.infer<typeof zProjectGoalHrAlignment>;

export const zProjectGoalView = z.object({
  id: zId,
  parentGoalId: zId.nullable(),
  title: z.string(),
  description: z.string().nullable(),
  quarter: zHrOkrQuarter.nullable(),
  targetDate: zLocalDate.nullable(),
  status: zProjectGoalStatus,
  health: zProjectGoalHealth,
  progressMode: zProjectGoalProgressMode,
  metricType: zProjectGoalMetricType,
  targetValue: z.string().nullable(),
  currentValue: z.string().nullable(),
  unit: z.string().nullable(),
  manualProgressPct: z.string(),
  computedProgressPct: z.string(),
  visibleDoneCount: z.number().int().nonnegative(),
  visibleTotalCount: z.number().int().nonnegative(),
  childGoalCount: z.number().int().nonnegative(),
  lastCheckinNote: z.string().nullable(),
  lastCheckinAt: z.string().nullable(),
  lastCheckinBy: zId.nullable(),
  lastCheckinByName: z.string().nullable(),
  staleCheckin: z.boolean(),
  ownerUserId: zId.nullable(),
  ownerName: z.string().nullable(),
  hrOkrObjectiveId: zId.nullable(),
  hrOkrKeyResultId: zId.nullable(),
  hrAlignment: zProjectGoalHrAlignment.nullable(),
  canEdit: z.boolean(),
  canReassignOwner: z.boolean(),
  links: z.array(zProjectGoalLinkView),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectGoalView = z.infer<typeof zProjectGoalView>;

export const zProjectSettingsGetInput = z.strictObject({});
export type ProjectSettingsGetInput = z.input<typeof zProjectSettingsGetInput>;

export const zProjectSettingsResult = z.object({
  goalsEnabled: z.boolean(),
  canToggle: z.boolean(),
});
export type ProjectSettingsResult = z.infer<typeof zProjectSettingsResult>;

export const zProjectGoalsToggleInput = z.strictObject({
  enabled: z.boolean(),
});
export type ProjectGoalsToggleInput = z.input<typeof zProjectGoalsToggleInput>;

export const zProjectGoalListInput = z.strictObject({
  includeArchived: z.boolean().optional(),
  quarter: zHrOkrQuarter.optional(),
  status: zProjectGoalStatus.optional(),
  projectId: zId.optional(),
  includeHrOptions: z.boolean().optional(),
});
export type ProjectGoalListInput = z.input<typeof zProjectGoalListInput>;

export const zProjectGoalListResult = z.object({
  goalsEnabled: z.boolean(),
  canToggleGoals: z.boolean(),
  canCreateGoals: z.boolean(),
  hrAvailable: z.boolean(),
  hrOkrOptions: z.array(zHrOkrAlignmentObjective),
  goals: z.array(zProjectGoalView),
});
export type ProjectGoalListResult = z.infer<typeof zProjectGoalListResult>;

export const zProjectGoalCreateInput = z.strictObject({
  parentGoalId: zId.nullable().optional(),
  title: z.string().trim().min(1).max(PROJECT_GOAL_TITLE_MAX).refine(noNul, 'no NUL character'),
  description: z.string().trim().max(PROJECT_GOAL_DESCRIPTION_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  quarter: zHrOkrQuarter.nullable().optional(),
  targetDate: zLocalDate.nullable().optional(),
  status: zProjectGoalCreateStatus.optional(),
  health: zProjectGoalHealth.optional(),
  progressMode: zProjectGoalProgressMode.optional(),
  metricType: zProjectGoalMetricType.optional(),
  targetValue: zProjectGoalDecimal.nullable().optional(),
  currentValue: zProjectGoalDecimal.nullable().optional(),
  unit: z.string().trim().max(PROJECT_GOAL_UNIT_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  manualProgressPct: zProjectGoalPct.optional(),
  ownerUserId: zId.nullable().optional(),
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
});
export type ProjectGoalCreateInput = z.input<typeof zProjectGoalCreateInput>;

export const zProjectGoalUpdateFields = z.strictObject({
  goalId: zId,
  parentGoalId: zId.nullable().optional(),
  title: z.string().trim().min(1).max(PROJECT_GOAL_TITLE_MAX).refine(noNul, 'no NUL character').optional(),
  description: z.string().trim().max(PROJECT_GOAL_DESCRIPTION_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  quarter: zHrOkrQuarter.nullable().optional(),
  targetDate: zLocalDate.nullable().optional(),
  status: zProjectGoalStatus.optional(),
  health: zProjectGoalHealth.optional(),
  progressMode: zProjectGoalProgressMode.optional(),
  metricType: zProjectGoalMetricType.optional(),
  targetValue: zProjectGoalDecimal.nullable().optional(),
  currentValue: zProjectGoalDecimal.nullable().optional(),
  unit: z.string().trim().max(PROJECT_GOAL_UNIT_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  manualProgressPct: zProjectGoalPct.optional(),
  ownerUserId: zId.nullable().optional(),
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
});

export function validProjectGoalUpdateInput(v: {
  parentGoalId?: string | null | undefined;
  title?: string | undefined;
  description?: string | null | undefined;
  quarter?: string | null | undefined;
  targetDate?: string | null | undefined;
  status?: ProjectGoalStatus | undefined;
  health?: ProjectGoalHealth | undefined;
  progressMode?: ProjectGoalProgressMode | undefined;
  metricType?: ProjectGoalMetricType | undefined;
  targetValue?: string | null | undefined;
  currentValue?: string | null | undefined;
  unit?: string | null | undefined;
  manualProgressPct?: string | undefined;
  ownerUserId?: string | null | undefined;
  hrOkrObjectiveId?: string | null | undefined;
  hrOkrKeyResultId?: string | null | undefined;
}): boolean {
  return (
    v.parentGoalId !== undefined ||
    v.title !== undefined ||
    v.description !== undefined ||
    v.quarter !== undefined ||
    v.targetDate !== undefined ||
    v.status !== undefined ||
    v.health !== undefined ||
    v.progressMode !== undefined ||
    v.metricType !== undefined ||
    v.targetValue !== undefined ||
    v.currentValue !== undefined ||
    v.unit !== undefined ||
    v.manualProgressPct !== undefined ||
    v.ownerUserId !== undefined ||
    v.hrOkrObjectiveId !== undefined ||
    v.hrOkrKeyResultId !== undefined
  );
}

export const PROJECT_GOAL_UPDATE_ISSUE = {
  message: 'Provide at least one field to update',
  path: ['goalId'],
};

export const zProjectGoalUpdateInput = zProjectGoalUpdateFields.refine(
  validProjectGoalUpdateInput,
  PROJECT_GOAL_UPDATE_ISSUE,
);
export type ProjectGoalUpdateInput = z.input<typeof zProjectGoalUpdateInput>;

export const zProjectGoalMutateResult = z.object({
  goalId: zId,
  goal: zProjectGoalView,
});
export type ProjectGoalMutateResult = z.infer<typeof zProjectGoalMutateResult>;

export const zProjectGoalDeleteInput = z.strictObject({
  goalId: zId,
});
export type ProjectGoalDeleteInput = z.input<typeof zProjectGoalDeleteInput>;

export const zProjectGoalDeleteResult = z.object({
  goalId: zId,
});
export type ProjectGoalDeleteResult = z.infer<typeof zProjectGoalDeleteResult>;

export function validProjectGoalLinkTarget(v: {
  milestoneId?: string | null | undefined;
  taskId?: string | null | undefined;
}): boolean {
  return !(Boolean(v.milestoneId) && Boolean(v.taskId));
}

export const PROJECT_GOAL_LINK_TARGET_ISSUE = {
  message: 'Provide either milestoneId or taskId, not both',
  path: ['taskId'],
};

export const zProjectGoalLinkFields = z.strictObject({
  goalId: zId,
  projectId: zId,
  milestoneId: zId.nullable().optional(),
  taskId: zId.nullable().optional(),
});

export const zProjectGoalLinkInput = zProjectGoalLinkFields.refine(
  validProjectGoalLinkTarget,
  PROJECT_GOAL_LINK_TARGET_ISSUE,
);
export type ProjectGoalLinkInput = z.input<typeof zProjectGoalLinkInput>;

export const zProjectGoalLinkResult = z.object({
  linkId: zId,
  goalId: zId,
  projectId: zId,
  milestoneId: zId.nullable(),
  taskId: zId.nullable(),
});
export type ProjectGoalLinkResult = z.infer<typeof zProjectGoalLinkResult>;

export const zProjectGoalUnlinkByIdInput = z.strictObject({
  linkId: zId,
});
export type ProjectGoalUnlinkByIdInput = z.input<typeof zProjectGoalUnlinkByIdInput>;

export const zProjectGoalUnlinkByTupleFields = z.strictObject({
  goalId: zId,
  projectId: zId,
  milestoneId: zId.nullable().optional(),
  taskId: zId.nullable().optional(),
});

export const zProjectGoalUnlinkByTupleInput = zProjectGoalUnlinkByTupleFields.refine(
  validProjectGoalLinkTarget,
  PROJECT_GOAL_LINK_TARGET_ISSUE,
);
export type ProjectGoalUnlinkByTupleInput = z.input<typeof zProjectGoalUnlinkByTupleInput>;

export const zProjectGoalUnlinkInput = z.union([
  zProjectGoalUnlinkByIdInput,
  zProjectGoalUnlinkByTupleInput,
]);
export type ProjectGoalUnlinkInput = z.input<typeof zProjectGoalUnlinkInput>;

export const zProjectGoalUnlinkResult = z.object({
  linkId: zId,
  goalId: zId,
  projectId: zId,
  milestoneId: zId.nullable(),
  taskId: zId.nullable(),
});
export type ProjectGoalUnlinkResult = z.infer<typeof zProjectGoalUnlinkResult>;

export const zProjectGoalCheckinInput = z.strictObject({
  goalId: zId,
  health: zProjectGoalHealth,
  note: z.string().trim().max(PROJECT_GOAL_CHECKIN_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  currentValue: zProjectGoalDecimal.nullable().optional(),
  manualProgressPct: zProjectGoalPct.optional(),
});
export type ProjectGoalCheckinInput = z.input<typeof zProjectGoalCheckinInput>;

export const zProjectGoalCheckinItem = z.object({
  id: z.string(),
  occurredAt: z.string(),
  actorId: zId.nullable(),
  actorName: z.string().nullable(),
  health: zProjectGoalHealth,
  progressPct: z.string().nullable(),
  currentValue: z.string().nullable(),
  hasNote: z.boolean(),
});
export type ProjectGoalCheckinItem = z.infer<typeof zProjectGoalCheckinItem>;

export const zProjectGoalCheckinsInput = z.strictObject({
  goalId: zId,
});
export type ProjectGoalCheckinsInput = z.input<typeof zProjectGoalCheckinsInput>;

export const zProjectGoalCheckinsResult = z.object({
  goalId: zId,
  checkins: z.array(zProjectGoalCheckinItem),
});
export type ProjectGoalCheckinsResult = z.infer<typeof zProjectGoalCheckinsResult>;

export const zProjectGoalDraftCheckinInput = z.strictObject({
  goalId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectGoalDraftCheckinInput = z.input<typeof zProjectGoalDraftCheckinInput>;

export const zProjectGoalDraftCheckinOutput = z.object({
  goalId: zId,
  suggestedHealth: zProjectGoalHealth,
  summary: z.string(),
  usedAi: z.boolean(),
  tainted: z.literal(true),
});
export type ProjectGoalDraftCheckinOutput = z.infer<typeof zProjectGoalDraftCheckinOutput>;

export const zProjectTaskGoalAlignmentInput = z.strictObject({
  projectId: zId,
  taskId: zId,
});
export type ProjectTaskGoalAlignmentInput = z.input<typeof zProjectTaskGoalAlignmentInput>;

export const zProjectTaskGoalAlignmentResult = z.object({
  goalsEnabled: z.boolean(),
  directGoals: z.array(zProjectGoalAlignmentBadge),
  milestoneGoals: z.array(zProjectGoalAlignmentBadge),
  projectGoals: z.array(zProjectGoalAlignmentBadge),
});
export type ProjectTaskGoalAlignmentResult = z.infer<typeof zProjectTaskGoalAlignmentResult>;
