// SPDX-License-Identifier: AGPL-3.0-only
// Projects Triage Inbox contracts (#4493, ADR-0058): authenticated routes only (private projects never appear publicly).
import { z } from 'zod';
import { zConversationKind } from './conversations.ts';
import {
  PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX,
  zProjectIntakeCustomAnswer,
  type ProjectIntakeCustomAnswer,
} from './projects-portal.ts';
import {
  isRealCalendarDate,
  zProjectColumn,
  zProjectCycleStatus,
  zProjectSeat,
  zProjectStatus,
  zProjectVisibility,
  type ProjectVisibility,
} from './projects.ts';
import { zId, zLocalDate, zTaskStatus } from './schemas.ts';

export const PROJECT_TRIAGE_TITLE_MAX = 300;
export const PROJECT_TRIAGE_DESCRIPTION_MAX = 10000;
export const PROJECT_TRIAGE_DECLINE_REASON_MAX = 1000;
export const PROJECT_TRIAGE_REASON_MAX = 400;
export const PROJECT_TRIAGE_LIST_LIMIT_MAX = 200;
export const PROJECT_TRIAGE_LIST_DEFAULT_LIMIT = 50;
export const PROJECT_TRIAGE_BY_CONVERSATION_LIMIT = 20;
export const PROJECT_TRIAGE_OPEN_TASKS_LIMIT = 150;
export const PROJECT_TRIAGE_VY_TASKS_LIMIT = 30;
export const PROJECT_TRIAGE_VY_MILESTONES_LIMIT = 20;
export const PROJECT_TRIAGE_DUPLICATES_MAX = 3;
export const PROJECT_INTAKE_REPLY_SUBJECT_MAX = 180;
export const PROJECT_INTAKE_REPLY_BODY_MAX = 1500;
export const PROJECT_TRIAGE_THREAD_EXTRACT_TITLE_MAX = 140;
export const PROJECT_TRIAGE_THREAD_EXTRACT_DESCRIPTION_MAX = 1500;
export const PROJECT_TRIAGE_THREAD_EXTRACT_NOTE_MAX = 300;
export const PROJECT_TRIAGE_THREAD_EXTRACT_SLA_HOURS_MAX = 168;
export const PROJECT_TRIAGE_RESOLUTION_SUBJECT_MAX = 180;
export const PROJECT_TRIAGE_RESOLUTION_BODY_MAX = 4000;

export const PROJECT_TRIAGE_EXTRACT_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type ProjectTriageExtractPriority = (typeof PROJECT_TRIAGE_EXTRACT_PRIORITIES)[number];
export const zProjectTriageExtractPriority = z.enum(PROJECT_TRIAGE_EXTRACT_PRIORITIES);

export const PROJECT_TRIAGE_INTAKE_CATEGORIES = [
  'bug',
  'change_request',
  'question',
  'deliverable_feedback',
  'other',
] as const;
export type ProjectTriageIntakeCategory = (typeof PROJECT_TRIAGE_INTAKE_CATEGORIES)[number];
export const zProjectTriageIntakeCategory = z.enum(PROJECT_TRIAGE_INTAKE_CATEGORIES);

export const PROJECT_TRIAGE_INTAKE_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectTriageIntakeAiState = (typeof PROJECT_TRIAGE_INTAKE_AI_STATES)[number];
export const zProjectTriageIntakeAiState = z.enum(PROJECT_TRIAGE_INTAKE_AI_STATES);

export const PROJECT_TRIAGE_SOURCE_TYPES = ['roadmap.item', 'kernel.conversation', 'meetings.meeting', 'manual', 'projects.intake_form'] as const;
export type ProjectTriageSourceType = (typeof PROJECT_TRIAGE_SOURCE_TYPES)[number];
export const zProjectTriageSourceType = z.enum(PROJECT_TRIAGE_SOURCE_TYPES);

export const PROJECT_TRIAGE_SOURCE_CHANNELS = ['zalo', 'messenger', 'email', 'whatsapp', 'portal', 'manual', 'other'] as const;
export type ProjectTriageSourceChannel = (typeof PROJECT_TRIAGE_SOURCE_CHANNELS)[number];
export type TriageSourceChannel = ProjectTriageSourceChannel;
export const zProjectTriageSourceChannel = z.enum(PROJECT_TRIAGE_SOURCE_CHANNELS);

export const PROJECT_TRIAGE_STATUSES = ['pending', 'snoozed', 'accepted', 'merged', 'declined'] as const;
export type ProjectTriageStatus = (typeof PROJECT_TRIAGE_STATUSES)[number];
export const zProjectTriageStatus = z.enum(PROJECT_TRIAGE_STATUSES);

export const PROJECT_TRIAGE_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
export type ProjectTriagePriority = (typeof PROJECT_TRIAGE_PRIORITIES)[number];
export const zProjectTriagePriority = z.enum(PROJECT_TRIAGE_PRIORITIES);

export const PROJECT_TRIAGE_AI_STATES = ['used', 'off', 'paused', 'budget', 'busy', 'refused', 'empty', 'failed'] as const;
export type ProjectTriageAiState = (typeof PROJECT_TRIAGE_AI_STATES)[number];
export const zProjectTriageAiState = z.enum(PROJECT_TRIAGE_AI_STATES);

const zCleanLine = (max: number) =>
  z
    .string()
    .trim()
    .refine((v) => !v.includes('\u0000'), 'Control character NUL is not allowed')
    .pipe(z.string().min(1).max(max));

const zOptionalCleanText = (max: number) =>
  z
    .string()
    .trim()
    .refine((v) => !v.includes('\u0000'), 'Control character NUL is not allowed')
    .pipe(z.string().max(max))
    .nullable()
    .optional();

export type ProjectTriageLinkedTaskStatus = z.infer<typeof zTaskStatus>;

export interface ProjectTriageLinkedTask {
  id: string;
  title: string;
  status: ProjectTriageLinkedTaskStatus;
  due: string | null;
  doneAt: string | null;
  assigneeName: string | null;
}

export const zProjectTriageLinkedTask: z.ZodType<ProjectTriageLinkedTask, ProjectTriageLinkedTask> = z.strictObject({
  id: zId,
  title: z.string(),
  status: zTaskStatus,
  due: z.string().nullable(),
  doneAt: z.string().nullable(),
  assigneeName: z.string().nullable(),
});

export interface ProjectTriageItem {
  id: string;
  projectId: string;
  projectName: string;
  projectVisibility: ProjectVisibility;
  sourceType: ProjectTriageSourceType;
  sourceId: string | null;
  sourceChannel: ProjectTriageSourceChannel;
  sourceMessageId: string | null;
  sourceContactLabel: string | null;
  sourceLabel: string | null;
  slaDueAt: string | null;
  clientNotifiedAt: string | null;
  clientNotifiedBy: string | null;
  linkedTask: ProjectTriageLinkedTask | null;
  readyToNotifyClient: boolean;
  status: ProjectTriageStatus;
  priority: ProjectTriagePriority;
  title: string;
  description: string | null;
  customAnswers?: ProjectIntakeCustomAnswer[] | null | undefined;
  tainted: boolean;
  snoozedUntil: string | null;
  snoozeElapsed: boolean;
  acceptedTaskId: string | null;
  mergedIntoTaskId: string | null;
  declineReason: string | null;
  triagedBy: string | null;
  triagedByName: string | null;
  triagedAt: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectTriageItem: z.ZodType<ProjectTriageItem, ProjectTriageItem> = z.strictObject({
  id: zId,
  projectId: zId,
  projectName: z.string(),
  projectVisibility: zProjectVisibility,
  sourceType: zProjectTriageSourceType,
  sourceId: zId.nullable(),
  sourceChannel: zProjectTriageSourceChannel,
  sourceMessageId: zId.nullable(),
  sourceContactLabel: z.string().nullable(),
  sourceLabel: z.string().nullable(),
  slaDueAt: z.string().nullable(),
  clientNotifiedAt: z.string().nullable(),
  clientNotifiedBy: zId.nullable(),
  linkedTask: zProjectTriageLinkedTask.nullable(),
  readyToNotifyClient: z.boolean(),
  status: zProjectTriageStatus,
  priority: zProjectTriagePriority,
  title: z.string(),
  description: z.string().nullable(),
  customAnswers: z.array(zProjectIntakeCustomAnswer).max(PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX).nullable().optional(),
  tainted: z.boolean(),
  snoozedUntil: z.string().nullable(),
  snoozeElapsed: z.boolean(),
  acceptedTaskId: zId.nullable(),
  mergedIntoTaskId: zId.nullable(),
  declineReason: z.string().nullable(),
  triagedBy: zId.nullable(),
  triagedByName: z.string().nullable(),
  triagedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zProjectTriageCreateFields = z.strictObject({
  projectId: zId,
  sourceType: zProjectTriageSourceType,
  sourceId: zId.nullable().optional(),
  sourceMessageId: zId.nullable().optional(),
  slaDueAt: z.iso.datetime({ offset: true }).nullable().optional(),
  acceptImmediately: z.boolean().optional(),
  assigneePositionId: zId.nullable().optional(),
  dueDate: z.union([z.iso.datetime({ offset: true }), zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date')]).nullable().optional(),
  priority: zProjectTriagePriority.optional(),
  title: zCleanLine(PROJECT_TRIAGE_TITLE_MAX),
  description: zOptionalCleanText(PROJECT_TRIAGE_DESCRIPTION_MAX),
  tainted: z.boolean().optional(),
});

export function validProjectTriageSourcePair(v: { sourceType: ProjectTriageSourceType; sourceId?: string | null | undefined }): boolean {
  if (v.sourceType === 'manual') return v.sourceId === undefined || v.sourceId === null;
  return typeof v.sourceId === 'string' && v.sourceId.length > 0;
}

export const PROJECT_TRIAGE_SOURCE_PAIR_ISSUE = {
  message: 'sourceId must be null/omitted when sourceType is manual and required for all other source types',
  path: ['sourceId'],
};

export function validProjectTriageSourceMessage(v: {
  sourceType: ProjectTriageSourceType;
  sourceMessageId?: string | null | undefined;
}): boolean {
  if (v.sourceMessageId === undefined || v.sourceMessageId === null) return true;
  return v.sourceType === 'kernel.conversation';
}

export const PROJECT_TRIAGE_SOURCE_MESSAGE_ISSUE = {
  message: 'sourceMessageId is only allowed when sourceType is kernel.conversation',
  path: ['sourceMessageId'],
};

export const zProjectTriageCreateInput = zProjectTriageCreateFields
  .refine(validProjectTriageSourcePair, PROJECT_TRIAGE_SOURCE_PAIR_ISSUE)
  .refine(validProjectTriageSourceMessage, PROJECT_TRIAGE_SOURCE_MESSAGE_ISSUE);
export type ProjectTriageCreateInput = z.infer<typeof zProjectTriageCreateInput>;

export const zProjectTriageCursor = z.strictObject({
  createdAt: z.iso.datetime({ offset: true }),
  id: zId,
});
export type ProjectTriageCursor = z.infer<typeof zProjectTriageCursor>;

export const zProjectTriageListInput = z.strictObject({
  projectId: zId.optional(),
  statuses: z.array(zProjectTriageStatus).min(1).max(PROJECT_TRIAGE_STATUSES.length).optional(),
  sourceChannels: z.array(zProjectTriageSourceChannel).min(1).max(PROJECT_TRIAGE_SOURCE_CHANNELS.length).optional(),
  clientNotifyPending: z.boolean().optional(),
  cursor: zProjectTriageCursor.optional(),
  limit: z.number().int().min(1).max(PROJECT_TRIAGE_LIST_LIMIT_MAX).optional(),
});
export type ProjectTriageListInput = z.infer<typeof zProjectTriageListInput>;

export const zProjectTriageByConversationInput = z.strictObject({
  conversationId: zId,
});
export type ProjectTriageByConversationInput = z.infer<typeof zProjectTriageByConversationInput>;

export const zProjectTriageByConversationResult = z.strictObject({
  items: z.array(zProjectTriageItem),
});
export type ProjectTriageByConversationResult = z.infer<typeof zProjectTriageByConversationResult>;

export const zProjectTriageMarkClientNotifiedInput = z.strictObject({
  triageItemId: zId,
});
export type ProjectTriageMarkClientNotifiedInput = z.infer<typeof zProjectTriageMarkClientNotifiedInput>;

export const zProjectTriageMarkClientNotifiedResult = z.strictObject({
  triageItemId: zId,
  projectId: zId,
  clientNotifiedAt: z.string(),
  clientNotifiedBy: zId,
  alreadyNotified: z.boolean(),
});
export type ProjectTriageMarkClientNotifiedResult = z.infer<typeof zProjectTriageMarkClientNotifiedResult>;

export const zProjectTriageCounts = z.strictObject({
  pending: z.number().int().nonnegative(),
  snoozed: z.number().int().nonnegative(),
  accepted: z.number().int().nonnegative(),
  merged: z.number().int().nonnegative(),
  declined: z.number().int().nonnegative(),
  snoozeElapsed: z.number().int().nonnegative(),
});
export type ProjectTriageCounts = z.infer<typeof zProjectTriageCounts>;

export const zProjectTriageProjectOption = z.strictObject({
  id: zId,
  name: z.string(),
  visibility: zProjectVisibility,
  status: zProjectStatus,
  canWrite: z.boolean(),
});
export type ProjectTriageProjectOption = z.infer<typeof zProjectTriageProjectOption>;

export const zProjectTriageSeatOption = zProjectSeat.extend({
  projectIds: z.array(zId),
});
export type ProjectTriageSeatOption = z.infer<typeof zProjectTriageSeatOption>;

export const zProjectTriageCycleOption = z.strictObject({
  id: zId,
  projectId: zId,
  number: z.number().int().positive(),
  name: z.string(),
  status: zProjectCycleStatus,
  startsOn: zLocalDate,
  endsOn: zLocalDate,
});
export type ProjectTriageCycleOption = z.infer<typeof zProjectTriageCycleOption>;

export const zProjectTriageTaskOption = z.strictObject({
  id: zId,
  projectId: zId,
  title: z.string(),
  status: zTaskStatus,
});
export type ProjectTriageTaskOption = z.infer<typeof zProjectTriageTaskOption>;

export const zProjectTriageAiAvailability = z.strictObject({
  available: z.boolean(),
  reason: z.enum(['off', 'forbidden', 'paused', 'budget']).nullable(),
  resetOn: z.string().nullable(),
});
export type ProjectTriageAiAvailability = z.infer<typeof zProjectTriageAiAvailability>;

export const zProjectTriageListResult = z.strictObject({
  items: z.array(zProjectTriageItem),
  nextCursor: zProjectTriageCursor.nullable(),
  counts: zProjectTriageCounts,
  projects: z.array(zProjectTriageProjectOption),
  seats: z.array(zProjectTriageSeatOption),
  columns: z.array(zProjectColumn),
  cycles: z.array(zProjectTriageCycleOption),
  openTasks: z.array(zProjectTriageTaskOption),
  aiStatus: zProjectTriageAiAvailability,
});
export type ProjectTriageListResult = z.infer<typeof zProjectTriageListResult>;

export const zProjectTriageMutateResult = z.strictObject({
  item: zProjectTriageItem,
});
export type ProjectTriageMutateResult = z.infer<typeof zProjectTriageMutateResult>;

export const zProjectTriageAcceptInput = z.strictObject({
  itemId: zId,
  title: zCleanLine(PROJECT_TRIAGE_TITLE_MAX).optional(),
  description: zOptionalCleanText(PROJECT_TRIAGE_DESCRIPTION_MAX),
  assigneePositionId: zId.nullable().optional(),
  columnId: zId.nullable().optional(),
  cycleId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  due: z.iso.datetime({ offset: true }).nullable().optional(),
  priority: zProjectTriagePriority.optional(),
});
export type ProjectTriageAcceptInput = z.infer<typeof zProjectTriageAcceptInput>;

export const zProjectTriageAcceptResult = z.strictObject({
  item: zProjectTriageItem,
  taskId: zId,
  projectId: zId,
});
export type ProjectTriageAcceptResult = z.infer<typeof zProjectTriageAcceptResult>;

export const zProjectTriageMergeInput = z.strictObject({
  itemId: zId,
  targetTaskId: zId,
});
export type ProjectTriageMergeInput = z.infer<typeof zProjectTriageMergeInput>;

export const zProjectTriageSnoozeInput = z.strictObject({
  itemId: zId,
  snoozedUntil: z.iso.datetime({ offset: true }),
});
export type ProjectTriageSnoozeInput = z.infer<typeof zProjectTriageSnoozeInput>;

export const zProjectTriageDeclineInput = z.strictObject({
  itemId: zId,
  declineReason: zOptionalCleanText(PROJECT_TRIAGE_DECLINE_REASON_MAX),
});
export type ProjectTriageDeclineInput = z.infer<typeof zProjectTriageDeclineInput>;

export const zProjectTriageReopenInput = z.strictObject({
  itemId: zId,
});
export type ProjectTriageReopenInput = z.infer<typeof zProjectTriageReopenInput>;

export const zProjectTriageAssistInput = z.strictObject({
  itemId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type ProjectTriageAssistInput = z.infer<typeof zProjectTriageAssistInput>;

export const zProjectTriageAssistProposal = z.strictObject({
  recommendedPriority: zProjectTriagePriority,
  suggestedAssigneePositionId: zId.nullable(),
  suggestedAssigneeLabel: z.string().nullable(),
  suggestedCycleId: zId.nullable(),
  suggestedCycleLabel: z.string().nullable(),
  duplicateTaskId: zId.nullable(),
  duplicateTaskTitle: z.string().nullable(),
  reason: z.string().nullable(),
});
export type ProjectTriageAssistProposal = z.infer<typeof zProjectTriageAssistProposal>;

export const zProjectTriageAssistResult = z.strictObject({
  ai: zProjectTriageAiState,
  proposal: zProjectTriageAssistProposal.nullable(),
});
export type ProjectTriageAssistResult = z.infer<typeof zProjectTriageAssistResult>;

export const zProjectTriageDuplicateCandidate = z.strictObject({
  taskId: zId,
  title: z.string(),
  reason: z.string(),
});
export type ProjectTriageDuplicateCandidate = z.infer<typeof zProjectTriageDuplicateCandidate>;

export const zProjectTriageIntakeRunMeta = z.strictObject({
  taskCandidateCount: z.number().int().nonnegative(),
  milestoneCandidateCount: z.number().int().nonnegative(),
  usedAi: z.boolean(),
});
export type ProjectTriageIntakeRunMeta = z.infer<typeof zProjectTriageIntakeRunMeta>;

export const zProjectTriageIntakeAssistInput = z.strictObject({
  itemId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type ProjectTriageIntakeAssistInput = z.infer<typeof zProjectTriageIntakeAssistInput>;

export const zProjectTriageIntakeAssistResult = z.strictObject({
  itemId: zId,
  projectId: zId,
  projectName: z.string(),
  aiState: zProjectTriageIntakeAiState,
  usedAi: z.boolean(),
  tainted: z.boolean(),
  suggestedCategory: zProjectTriageIntakeCategory,
  suggestedPriority: zProjectTriagePriority,
  suggestedMilestoneId: zId.nullable(),
  suggestedMilestoneName: z.string().nullable(),
  duplicateCandidates: z.array(zProjectTriageDuplicateCandidate),
  rationale: z.string(),
  runMeta: zProjectTriageIntakeRunMeta,
});
export type ProjectTriageIntakeAssistResult = z.infer<typeof zProjectTriageIntakeAssistResult>;

export const zProjectIntakeReplyDraftInput = z.strictObject({
  itemId: zId,
  language: z.enum(['vi', 'en']).optional(),
  suggestedCategory: zProjectTriageIntakeCategory.nullable().optional(),
  tone: z.enum(['polite', 'concise']).optional(),
});
export type ProjectIntakeReplyDraftInput = z.infer<typeof zProjectIntakeReplyDraftInput>;

export const zProjectIntakeReplyDraftResult = z.strictObject({
  itemId: zId,
  projectId: zId,
  projectName: z.string(),
  language: z.enum(['vi', 'en']),
  aiState: zProjectTriageIntakeAiState,
  usedAi: z.boolean(),
  tainted: z.boolean(),
  subject: z.string(),
  body: z.string(),
  humanApprovalRequired: z.literal(true),
  runMeta: zProjectTriageIntakeRunMeta,
});
export type ProjectIntakeReplyDraftResult = z.infer<typeof zProjectIntakeReplyDraftResult>;

// Wave 35B Slice 3 (#10908): Metered @Vy Thread-to-Task Extractor & Client Resolution Reply Drafter.
export const zProjectTriageExtractFromThreadInput = z.strictObject({
  conversationId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type ProjectTriageExtractFromThreadInput = z.infer<typeof zProjectTriageExtractFromThreadInput>;

export const zProjectTriageExtractFromThreadResult = z.strictObject({
  conversationId: zId,
  sourceChannel: zProjectTriageSourceChannel,
  aiState: zProjectTriageIntakeAiState,
  usedAi: z.boolean(),
  tainted: z.literal(true),
  title: z.string().max(PROJECT_TRIAGE_THREAD_EXTRACT_TITLE_MAX),
  description: z.string().max(PROJECT_TRIAGE_THREAD_EXTRACT_DESCRIPTION_MAX),
  priority: zProjectTriageExtractPriority,
  suggestedProjectId: zId.nullable(),
  suggestedProjectName: z.string().nullable(),
  suggestedAssigneePositionId: zId.nullable(),
  suggestedAssigneeLabel: z.string().nullable(),
  suggestedSlaHours: z.number().int().min(1).max(PROJECT_TRIAGE_THREAD_EXTRACT_SLA_HOURS_MAX).nullable(),
  confidenceNote: z.string().max(PROJECT_TRIAGE_THREAD_EXTRACT_NOTE_MAX),
  humanApprovalRequired: z.literal(true),
});
export type ProjectTriageExtractFromThreadResult = z.infer<typeof zProjectTriageExtractFromThreadResult>;

export const zProjectTriageDraftResolutionReplyInput = z.strictObject({
  triageItemId: zId,
  locale: z.enum(['vi', 'en']).optional(),
  tone: z.enum(['polite', 'concise']).optional(),
});
export type ProjectTriageDraftResolutionReplyInput = z.infer<typeof zProjectTriageDraftResolutionReplyInput>;

export const zProjectTriageDraftResolutionReplyResult = z.strictObject({
  triageItemId: zId,
  projectId: zId,
  projectName: z.string(),
  conversationId: zId,
  conversationKind: zConversationKind,
  channel: zProjectTriageSourceChannel,
  channelProvider: z.string(),
  replyAllowed: z.boolean(),
  replyMaxLength: z.number().int().positive(),
  locale: z.enum(['vi', 'en']),
  tone: z.enum(['polite', 'concise']),
  aiState: zProjectTriageIntakeAiState,
  usedAi: z.boolean(),
  tainted: z.literal(true),
  subject: z.string().max(PROJECT_TRIAGE_RESOLUTION_SUBJECT_MAX).nullable(),
  body: z.string().max(PROJECT_TRIAGE_RESOLUTION_BODY_MAX),
  truncated: z.boolean(),
  humanApprovalRequired: z.literal(true),
});
export type ProjectTriageDraftResolutionReplyResult = z.infer<typeof zProjectTriageDraftResolutionReplyResult>;
