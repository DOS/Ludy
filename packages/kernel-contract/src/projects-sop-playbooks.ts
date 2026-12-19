// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 1 (#10092): SOP Playbook contract schemas (preview, CRUD, runs, atomic run_now).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const SOP_PLAYBOOK_CADENCES = [
  'manual',
  'weekly',
  'monthly',
  'quarterly',
  'onboarding',
  'month_end',
] as const;
export type SopPlaybookCadence = (typeof SOP_PLAYBOOK_CADENCES)[number];
export const zSopPlaybookCadence = z.enum(SOP_PLAYBOOK_CADENCES);

export const SOP_PLAYBOOK_RUN_STATUSES = ['running', 'completed', 'cancelled'] as const;
export type SopPlaybookRunStatus = (typeof SOP_PLAYBOOK_RUN_STATUSES)[number];
export const zSopPlaybookRunStatus = z.enum(SOP_PLAYBOOK_RUN_STATUSES);

export const SOP_PLAYBOOK_PARSE_STRATEGIES = ['checklist', 'numbered', 'headings', 'none'] as const;
export type SopPlaybookParseStrategy = (typeof SOP_PLAYBOOK_PARSE_STRATEGIES)[number];
export const zSopPlaybookParseStrategy = z.enum(SOP_PLAYBOOK_PARSE_STRATEGIES);

export const SOP_PLAYBOOK_NAME_MAX = 160;
export const SOP_PLAYBOOK_STEPS_MAX = 100;
export const SOP_PLAYBOOK_STEP_TITLE_MAX = 200;
export const SOP_PLAYBOOK_STEP_DESCRIPTION_MAX = 2000;
export const SOP_PLAYBOOK_STEP_CHECKLIST_MAX = 50;
export const SOP_PLAYBOOK_STEP_CHECKLIST_ITEM_MAX = 300;
export const SOP_PLAYBOOK_RUN_KEY_MAX = 120;
export const SOP_PLAYBOOK_LIST_LIMIT = 100;
export const SOP_PLAYBOOK_RUNS_LIMIT = 100;
export const SOP_PLAYBOOK_SCHEDULE_CONFIG_MAX_BYTES = 8192;
export const SOP_PLAYBOOK_STEPS_MAX_BYTES = 131_072;
export const SOP_PLAYBOOK_VISIBILITIES = ['org', 'private'] as const;

const utf8Encoder = new TextEncoder();
function utf8ByteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).length;
}

export const zSopPlaybookStep = z.strictObject({
  title: z.string().trim().min(1).max(SOP_PLAYBOOK_STEP_TITLE_MAX),
  description: z.string().trim().max(SOP_PLAYBOOK_STEP_DESCRIPTION_MAX).nullable().optional(),
  relativeWorkingDays: z.number().int().min(-365).max(365).default(0),
  checklistItems: z
    .array(z.string().trim().min(1).max(SOP_PLAYBOOK_STEP_CHECKLIST_ITEM_MAX))
    .max(SOP_PLAYBOOK_STEP_CHECKLIST_MAX)
    .default([]),
  defaultAssigneePositionId: zId.nullable().optional(),
});
export type SopPlaybookStepInput = z.input<typeof zSopPlaybookStep>;
export type SopPlaybookStep = z.infer<typeof zSopPlaybookStep>;

export const zSopPlaybookStepView = z.object({
  title: z.string(),
  description: z.string().nullable(),
  relativeWorkingDays: z.number().int(),
  checklistItems: z.array(z.string()),
  defaultAssigneePositionId: zId.nullable(),
});
export type SopPlaybookStepView = z.infer<typeof zSopPlaybookStepView>;

export const zSopPlaybookScheduleConfig = z
  .strictObject({
    weekday: z.number().int().min(0).max(6).nullable().optional(),
    dayOfMonth: z.number().int().min(1).max(28).nullable().optional(),
    monthEndLeadWorkingDays: z.number().int().min(0).max(10).nullable().optional(),
    autoRun: z.boolean().optional(),
    defaultMilestonePrefix: z.string().trim().max(80).nullable().optional(),
  })
  .refine(
    (v) => utf8ByteLength(v) <= SOP_PLAYBOOK_SCHEDULE_CONFIG_MAX_BYTES,
    'scheduleConfig exceeds maximum size',
  );
export type SopPlaybookScheduleConfig = z.infer<typeof zSopPlaybookScheduleConfig>;

export const zSopPlaybookStepsArray = z
  .array(zSopPlaybookStep)
  .min(1)
  .max(SOP_PLAYBOOK_STEPS_MAX)
  .refine(
    (steps) => utf8ByteLength(steps) <= SOP_PLAYBOOK_STEPS_MAX_BYTES,
    'steps exceed maximum size',
  );

export const zSopPlaybookPreviewStep = zSopPlaybookStepView.extend({
  sectionTitle: z.string().nullable(),
  dueOn: zLocalDate,
});
export type SopPlaybookPreviewStep = z.infer<typeof zSopPlaybookPreviewStep>;

export const zSopPlaybookPreviewFromNoteInput = z.strictObject({
  noteId: zId,
  baseDateOn: zLocalDate.optional(),
});
export type SopPlaybookPreviewFromNoteInput = z.infer<typeof zSopPlaybookPreviewFromNoteInput>;

export const zSopPlaybookPreviewFromNoteResult = z.object({
  noteId: zId,
  title: z.string(),
  revision: z.number().int().positive(),
  isPrivateNote: z.boolean(),
  baseDateOn: zLocalDate,
  strategy: zSopPlaybookParseStrategy,
  steps: z.array(zSopPlaybookPreviewStep),
  truncated: z.boolean(),
});
export type SopPlaybookPreviewFromNoteResult = z.infer<typeof zSopPlaybookPreviewFromNoteResult>;

export const zSopPlaybookRunView = z.object({
  id: zId,
  playbookId: zId,
  runKey: z.string(),
  targetProjectId: zId,
  milestoneId: zId.nullable(),
  status: zSopPlaybookRunStatus,
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  taskCount: z.number().int().nonnegative(),
  doneTaskCount: z.number().int().nonnegative(),
  lateTaskCount: z.number().int().nonnegative(),
});
export type SopPlaybookRunView = z.infer<typeof zSopPlaybookRunView>;

export const zSopPlaybookView = z.object({
  id: zId,
  sourceNoteId: zId.nullable(),
  sourceNoteRevision: z.number().int().positive().nullable(),
  projectId: zId.nullable(),
  name: z.string(),
  cadence: zSopPlaybookCadence,
  scheduleConfig: z.record(z.string(), z.unknown()),
  steps: z.array(zSopPlaybookStepView),
  active: z.boolean(),
  nextRunOn: zLocalDate.nullable(),
  lastRunAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  canManage: z.boolean(),
  latestRun: zSopPlaybookRunView.nullable(),
});
export type SopPlaybookView = z.infer<typeof zSopPlaybookView>;

export const SOP_PLAYBOOK_CREATE_STEPS_OR_NOTE_ISSUE = {
  message: 'Provide at least one step or a sourceNoteId to parse steps from',
  path: ['steps'],
};

export const zSopPlaybookCreateFields = z.strictObject({
  name: z.string().trim().min(1).max(SOP_PLAYBOOK_NAME_MAX),
  sourceNoteId: zId.nullable().optional(),
  projectId: zId.nullable().optional(),
  cadence: zSopPlaybookCadence.default('manual'),
  scheduleConfig: zSopPlaybookScheduleConfig.default({}),
  steps: zSopPlaybookStepsArray.optional(),
  nextRunOn: zLocalDate.nullable().optional(),
});

export function validSopPlaybookCreateInput(v: {
  sourceNoteId?: string | null | undefined;
  steps?: readonly unknown[] | undefined;
}): boolean {
  return (v.steps !== undefined && v.steps.length > 0) || (v.sourceNoteId !== undefined && v.sourceNoteId !== null);
}

export const zSopPlaybookCreateInput = zSopPlaybookCreateFields.refine(
  validSopPlaybookCreateInput,
  SOP_PLAYBOOK_CREATE_STEPS_OR_NOTE_ISSUE,
);
export type SopPlaybookCreateInput = z.infer<typeof zSopPlaybookCreateInput>;

export const zSopPlaybookMutateResult = z.object({
  playbook: zSopPlaybookView,
});
export type SopPlaybookMutateResult = z.infer<typeof zSopPlaybookMutateResult>;

export const SOP_PLAYBOOK_UPDATE_EMPTY_ISSUE = {
  message: 'Provide at least one field to update',
  path: ['playbookId'],
};

export const zSopPlaybookUpdateFields = z.strictObject({
  playbookId: zId,
  name: z.string().trim().min(1).max(SOP_PLAYBOOK_NAME_MAX).optional(),
  projectId: zId.nullable().optional(),
  cadence: zSopPlaybookCadence.optional(),
  scheduleConfig: zSopPlaybookScheduleConfig.optional(),
  steps: zSopPlaybookStepsArray.optional(),
  active: z.boolean().optional(),
  nextRunOn: zLocalDate.nullable().optional(),
  syncFromSourceNote: z.boolean().optional(),
});

export function validSopPlaybookUpdateInput(v: {
  name?: string | undefined;
  projectId?: string | null | undefined;
  cadence?: SopPlaybookCadence | undefined;
  scheduleConfig?: SopPlaybookScheduleConfig | undefined;
  steps?: readonly unknown[] | undefined;
  active?: boolean | undefined;
  nextRunOn?: string | null | undefined;
  syncFromSourceNote?: boolean | undefined;
}): boolean {
  return (
    v.name !== undefined ||
    v.projectId !== undefined ||
    v.cadence !== undefined ||
    v.scheduleConfig !== undefined ||
    v.steps !== undefined ||
    v.active !== undefined ||
    v.nextRunOn !== undefined ||
    v.syncFromSourceNote === true
  );
}

export const zSopPlaybookUpdateInput = zSopPlaybookUpdateFields.refine(
  validSopPlaybookUpdateInput,
  SOP_PLAYBOOK_UPDATE_EMPTY_ISSUE,
);
export type SopPlaybookUpdateInput = z.infer<typeof zSopPlaybookUpdateInput>;

export const zSopPlaybookArchiveInput = z.strictObject({
  playbookId: zId,
});
export type SopPlaybookArchiveInput = z.infer<typeof zSopPlaybookArchiveInput>;

export const zSopPlaybookListInput = z.strictObject({
  projectId: zId.optional(),
  sourceNoteId: zId.optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(SOP_PLAYBOOK_LIST_LIMIT).optional(),
});
export type SopPlaybookListInput = z.infer<typeof zSopPlaybookListInput>;

export const zSopPlaybookListResult = z.object({
  playbooks: z.array(zSopPlaybookView),
});
export type SopPlaybookListResult = z.infer<typeof zSopPlaybookListResult>;

export const zSopPlaybookRunsInput = z.strictObject({
  playbookId: zId,
  limit: z.number().int().min(1).max(SOP_PLAYBOOK_RUNS_LIMIT).optional(),
});
export type SopPlaybookRunsInput = z.infer<typeof zSopPlaybookRunsInput>;

export const zSopPlaybookRunsResult = z.object({
  playbookId: zId,
  runs: z.array(zSopPlaybookRunView),
});
export type SopPlaybookRunsResult = z.infer<typeof zSopPlaybookRunsResult>;

export const zSopPlaybookRunNowInput = z.strictObject({
  playbookId: zId,
  runKey: z.string().trim().min(1).max(SOP_PLAYBOOK_RUN_KEY_MAX).optional(),
  baseDateOn: zLocalDate.optional(),
  targetProjectId: zId.optional(),
  projectName: z.string().trim().min(1).max(200).optional(),
  projectVisibility: z.enum(SOP_PLAYBOOK_VISIBILITIES).optional(),
  milestoneName: z.string().trim().min(1).max(120).optional(),
});
export type SopPlaybookRunNowInput = z.infer<typeof zSopPlaybookRunNowInput>;

export const zSopPlaybookRunNowResult = z.object({
  created: z.boolean(),
  deduplicated: z.boolean(),
  run: zSopPlaybookRunView,
  targetProjectId: zId,
  spawnedProject: z.boolean(),
  milestoneId: zId.nullable(),
  taskIds: z.array(zId),
  linkedSourceNote: z.boolean(),
});
export type SopPlaybookRunNowResult = z.infer<typeof zSopPlaybookRunNowResult>;
