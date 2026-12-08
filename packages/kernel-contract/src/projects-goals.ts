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
export const PROJECT_GOALS_LIST_LIMIT = 200;
export const PROJECT_GOAL_QUARTER_RE = /^[0-9]{4}-Q[1-4]$/;
export const PROJECT_GOAL_PCT_RE = /^(?:100(?:\.0{1,2})?|[0-9]{1,2}(?:\.[0-9]{1,2})?)$/;

export const PROJECT_GOAL_STATUSES = ['draft', 'active', 'at_risk', 'achieved', 'archived'] as const;
export type ProjectGoalStatus = (typeof PROJECT_GOAL_STATUSES)[number];
export const zProjectGoalStatus = z.enum(PROJECT_GOAL_STATUSES);

export const PROJECT_GOAL_CREATE_STATUSES = ['draft', 'active', 'at_risk', 'achieved'] as const;
export type ProjectGoalCreateStatus = (typeof PROJECT_GOAL_CREATE_STATUSES)[number];
export const zProjectGoalCreateStatus = z.enum(PROJECT_GOAL_CREATE_STATUSES);

export const PROJECT_GOAL_PROGRESS_MODES = ['auto_tasks', 'auto_milestones', 'manual'] as const;
export type ProjectGoalProgressMode = (typeof PROJECT_GOAL_PROGRESS_MODES)[number];
export const zProjectGoalProgressMode = z.enum(PROJECT_GOAL_PROGRESS_MODES);

const noNul = (value: string): boolean => !value.includes('\0');

export const zProjectGoalPct = z
  .string()
  .trim()
  .regex(PROJECT_GOAL_PCT_RE, 'Progress percent must be between 0 and 100');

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
  title: z.string(),
  description: z.string().nullable(),
  quarter: zHrOkrQuarter.nullable(),
  targetDate: zLocalDate.nullable(),
  status: zProjectGoalStatus,
  progressMode: zProjectGoalProgressMode,
  manualProgressPct: z.string(),
  computedProgressPct: z.string(),
  visibleDoneCount: z.number().int().nonnegative(),
  visibleTotalCount: z.number().int().nonnegative(),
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
  title: z.string().trim().min(1).max(PROJECT_GOAL_TITLE_MAX).refine(noNul, 'no NUL character'),
  description: z.string().trim().max(PROJECT_GOAL_DESCRIPTION_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  quarter: zHrOkrQuarter.nullable().optional(),
  targetDate: zLocalDate.nullable().optional(),
  status: zProjectGoalCreateStatus.optional(),
  progressMode: zProjectGoalProgressMode.optional(),
  manualProgressPct: zProjectGoalPct.optional(),
  ownerUserId: zId.nullable().optional(),
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
});
export type ProjectGoalCreateInput = z.input<typeof zProjectGoalCreateInput>;

export const zProjectGoalUpdateFields = z.strictObject({
  goalId: zId,
  title: z.string().trim().min(1).max(PROJECT_GOAL_TITLE_MAX).refine(noNul, 'no NUL character').optional(),
  description: z.string().trim().max(PROJECT_GOAL_DESCRIPTION_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  quarter: zHrOkrQuarter.nullable().optional(),
  targetDate: zLocalDate.nullable().optional(),
  status: zProjectGoalStatus.optional(),
  progressMode: zProjectGoalProgressMode.optional(),
  manualProgressPct: zProjectGoalPct.optional(),
  ownerUserId: zId.nullable().optional(),
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
});

export function validProjectGoalUpdateInput(v: {
  title?: string | undefined;
  description?: string | null | undefined;
  quarter?: string | null | undefined;
  targetDate?: string | null | undefined;
  status?: ProjectGoalStatus | undefined;
  progressMode?: ProjectGoalProgressMode | undefined;
  manualProgressPct?: string | undefined;
  ownerUserId?: string | null | undefined;
  hrOkrObjectiveId?: string | null | undefined;
  hrOkrKeyResultId?: string | null | undefined;
}): boolean {
  return (
    v.title !== undefined ||
    v.description !== undefined ||
    v.quarter !== undefined ||
    v.targetDate !== undefined ||
    v.status !== undefined ||
    v.progressMode !== undefined ||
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

export const zProjectGoalLinkInput = z.strictObject({
  goalId: zId,
  projectId: zId,
  milestoneId: zId.nullable().optional(),
});
export type ProjectGoalLinkInput = z.input<typeof zProjectGoalLinkInput>;

export const zProjectGoalLinkResult = z.object({
  linkId: zId,
  goalId: zId,
  projectId: zId,
  milestoneId: zId.nullable(),
});
export type ProjectGoalLinkResult = z.infer<typeof zProjectGoalLinkResult>;

export const zProjectGoalUnlinkByIdInput = z.strictObject({
  linkId: zId,
});
export type ProjectGoalUnlinkByIdInput = z.input<typeof zProjectGoalUnlinkByIdInput>;

export const zProjectGoalUnlinkByTupleInput = z.strictObject({
  goalId: zId,
  projectId: zId,
  milestoneId: zId.nullable().optional(),
});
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
});
export type ProjectGoalUnlinkResult = z.infer<typeof zProjectGoalUnlinkResult>;
