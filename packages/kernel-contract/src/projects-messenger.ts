// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 1 (#10400): Ludy Messenger <-> Projects & Notes 2-way deep link contracts.
import { z } from 'zod';
import { NOTE_TAG_MAX, NOTE_TAGS_MAX, NOTE_TITLE_MAX } from './notes.ts';
import {
  PROJECT_TASK_LABELS_MAX,
  PROJECT_TASK_TITLE_MAX,
  zProjectHealthStatus,
  zProjectStatus,
  zProjectTaskIssueType,
  zProjectTaskPriority,
} from './projects.ts';
import { zId, zTaskStatus } from './schemas.ts';

export const PROJECTS_MESSENGER_TASK_DESCRIPTION_MAX = 10_000;
export const PROJECTS_MESSENGER_CARD_PREVIEW_MAX = 20;
export const PROJECTS_MESSENGER_TASK_LABELS_MAX = PROJECT_TASK_LABELS_MAX;
export const NOTES_MESSENGER_THREAD_MAX_MESSAGES = 50;
export const NOTES_MESSENGER_THREAD_DEFAULT_MESSAGES = 30;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_MAX_MESSAGES = 40;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES = 30;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_MAX_TASKS = 8;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_SUMMARY_MAX = 600;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_TASK_DESC_MAX = 600;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_RATIONALE_MAX = 240;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_DECISION_CONTEXT_MAX = 600;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_DECISION_TEXT_MAX = 600;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_ACTION_ITEMS_MAX = 8;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_ACTION_ITEM_MAX = 240;
export const PROJECTS_MESSENGER_THREAD_ACTIONS_BODY_MD_MAX = 8_000;

export function buildMessengerThreadPath(channelId: string, messageId?: string | null): string {
  if (typeof messageId === 'string' && messageId.length > 0) {
    return `/messenger/${channelId}?message=${messageId}`;
  }
  return `/messenger/${channelId}`;
}

export const zProjectTaskFromMessengerMessageInput = z.strictObject({
  projectId: zId,
  channelId: zId,
  messageId: zId,
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX).optional(),
  description: z.string().max(PROJECTS_MESSENGER_TASK_DESCRIPTION_MAX).optional(),
  assigneePositionId: zId.nullable().optional(),
  priority: zProjectTaskPriority.optional(),
  issueType: zProjectTaskIssueType.optional(),
  due: z.iso.datetime({ offset: true }).nullable().optional(),
  columnId: zId.optional(),
  labelIds: z.array(zId).max(PROJECTS_MESSENGER_TASK_LABELS_MAX).optional(),
});
export type ProjectTaskFromMessengerMessageInput = z.infer<typeof zProjectTaskFromMessengerMessageInput>;

export const zProjectTaskFromMessengerMessageResult = z.strictObject({
  projectId: zId,
  taskId: zId,
  projectTaskId: zId,
  taskKey: z.string().nullable(),
  channelId: zId,
  messageId: zId,
  threadPath: z.string(),
  alreadyExisted: z.boolean(),
});
export type ProjectTaskFromMessengerMessageResult = z.infer<typeof zProjectTaskFromMessengerMessageResult>;

export const zNoteFromMessengerThreadInput = z.strictObject({
  channelId: zId,
  rootMessageId: zId.optional(),
  maxMessages: z
    .number()
    .int()
    .min(1)
    .max(NOTES_MESSENGER_THREAD_MAX_MESSAGES)
    .default(NOTES_MESSENGER_THREAD_DEFAULT_MESSAGES),
  title: z.string().trim().min(1).max(NOTE_TITLE_MAX).optional(),
  visibility: z.enum(['private', 'org']).default('private'),
  notebookId: zId.nullable().optional(),
  tags: z
    .array(z.string().trim().toLowerCase().min(1).max(NOTE_TAG_MAX))
    .max(NOTE_TAGS_MAX)
    .transform((tags) => [...new Set(tags)])
    .optional(),
  projectId: zId.optional(),
  taskId: zId.optional(),
});
export type NoteFromMessengerThreadInput = z.infer<typeof zNoteFromMessengerThreadInput>;

export const zNoteFromMessengerThreadCall = zNoteFromMessengerThreadInput.extend({
  idempotencyKey: zId.optional(),
});
export type NoteFromMessengerThreadCall = z.infer<typeof zNoteFromMessengerThreadCall>;

export const zNoteFromMessengerThreadResult = z.strictObject({
  noteId: zId,
  revision: z.number().int(),
  visibility: z.enum(['private', 'org']),
  capturedCount: z.number().int().min(1),
  linkedProjectId: zId.nullable(),
  linkedTaskId: zId.nullable(),
});
export type NoteFromMessengerThreadResult = z.infer<typeof zNoteFromMessengerThreadResult>;

export const zProjectMessengerCardPreviewKind = z.enum(['project', 'task']);
export type ProjectMessengerCardPreviewKind = z.infer<typeof zProjectMessengerCardPreviewKind>;

export const zProjectMessengerCardPreviewRequestItem = z.strictObject({
  kind: zProjectMessengerCardPreviewKind,
  id: zId,
});
export type ProjectMessengerCardPreviewRequestItem = z.infer<typeof zProjectMessengerCardPreviewRequestItem>;

export const zProjectMessengerCardPreviewInput = z.strictObject({
  items: z.array(zProjectMessengerCardPreviewRequestItem).min(1).max(PROJECTS_MESSENGER_CARD_PREVIEW_MAX),
});
export type ProjectMessengerCardPreviewInput = z.infer<typeof zProjectMessengerCardPreviewInput>;

// Strict allow-list for Messenger embed preview cards: zero financial, description, email, or private note fields.
export const zProjectMessengerProjectCard = z.strictObject({
  kind: z.literal('project'),
  id: zId,
  name: z.string(),
  status: zProjectStatus,
  healthStatus: zProjectHealthStatus.nullable(),
  targetOn: z.string().nullable(),
  ownerDisplayName: z.string().nullable(),
  openTaskCount: z.number().int().min(0),
  doneTaskCount: z.number().int().min(0),
  totalTaskCount: z.number().int().min(0),
  href: z.string(),
});
export type ProjectMessengerProjectCard = z.infer<typeof zProjectMessengerProjectCard>;

export const zProjectMessengerTaskCard = z.strictObject({
  kind: z.literal('task'),
  id: zId,
  projectId: zId,
  projectName: z.string(),
  taskKey: z.string().nullable(),
  title: z.string(),
  status: zTaskStatus,
  priority: zProjectTaskPriority,
  issueType: zProjectTaskIssueType,
  due: z.string().nullable(),
  assigneeDisplayName: z.string().nullable(),
  href: z.string(),
});
export type ProjectMessengerTaskCard = z.infer<typeof zProjectMessengerTaskCard>;

export const zProjectMessengerCardPreviewCard = z.discriminatedUnion('kind', [
  zProjectMessengerProjectCard,
  zProjectMessengerTaskCard,
]);
export type ProjectMessengerCardPreviewCard = z.infer<typeof zProjectMessengerCardPreviewCard>;

export const zProjectMessengerCardPreviewEntry = z.strictObject({
  kind: zProjectMessengerCardPreviewKind,
  id: zId,
  card: zProjectMessengerCardPreviewCard.nullable(),
});
export type ProjectMessengerCardPreviewEntry = z.infer<typeof zProjectMessengerCardPreviewEntry>;

export const zProjectMessengerCardPreviewResult = z.strictObject({
  items: z.array(zProjectMessengerCardPreviewEntry),
});
export type ProjectMessengerCardPreviewResult = z.infer<typeof zProjectMessengerCardPreviewResult>;

// Wave 33C Slice 3 (#10474): Metered @Vy Thread-to-Action & Decision Packager for Messenger.
export const zProjectMessengerThreadActionsLanguage = z.enum(['vi', 'en']);
export type ProjectMessengerThreadActionsLanguage = z.infer<typeof zProjectMessengerThreadActionsLanguage>;

export const zProjectMessengerThreadActionsVisibility = z.enum(['private', 'org']);
export type ProjectMessengerThreadActionsVisibility = z.infer<typeof zProjectMessengerThreadActionsVisibility>;

export const zProjectMessengerThreadActionsAiState = z.enum([
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'empty',
  'forbidden',
  'failed',
]);
export type ProjectMessengerThreadActionsAiState = z.infer<typeof zProjectMessengerThreadActionsAiState>;

export const zProjectMessengerThreadActionsFallbackReason = z.enum([
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'empty',
  'forbidden',
  'failed',
]);
export type ProjectMessengerThreadActionsFallbackReason = z.infer<
  typeof zProjectMessengerThreadActionsFallbackReason
>;

export const zProjectMessengerThreadActionsInput = z.strictObject({
  channelId: zId,
  rootMessageId: zId.optional(),
  projectId: zId.optional(),
  maxMessages: z
    .number()
    .int()
    .min(1)
    .max(PROJECTS_MESSENGER_THREAD_ACTIONS_MAX_MESSAGES)
    .default(PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES),
  language: zProjectMessengerThreadActionsLanguage.optional(),
});
export type ProjectMessengerThreadActionsInput = z.infer<typeof zProjectMessengerThreadActionsInput>;

export const zProjectMessengerThreadActionsProposedTask = z.strictObject({
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX),
  description: z.string().max(PROJECTS_MESSENGER_THREAD_ACTIONS_TASK_DESC_MAX),
  priority: zProjectTaskPriority,
  issueType: zProjectTaskIssueType,
  sourceMessageId: zId,
  sourceAuthorName: z.string().max(120),
  rationale: z.string().max(PROJECTS_MESSENGER_THREAD_ACTIONS_RATIONALE_MAX),
});
export type ProjectMessengerThreadActionsProposedTask = z.infer<
  typeof zProjectMessengerThreadActionsProposedTask
>;

export const zProjectMessengerThreadActionsDecisionNoteDraft = z.strictObject({
  title: z.string().trim().min(1).max(NOTE_TITLE_MAX),
  context: z.string().max(PROJECTS_MESSENGER_THREAD_ACTIONS_DECISION_CONTEXT_MAX),
  decision: z.string().max(PROJECTS_MESSENGER_THREAD_ACTIONS_DECISION_TEXT_MAX),
  actionItems: z
    .array(z.string().max(PROJECTS_MESSENGER_THREAD_ACTIONS_ACTION_ITEM_MAX))
    .max(PROJECTS_MESSENGER_THREAD_ACTIONS_ACTION_ITEMS_MAX),
  bodyMarkdown: z.string().max(PROJECTS_MESSENGER_THREAD_ACTIONS_BODY_MD_MAX),
  allowedVisibilities: z.array(zProjectMessengerThreadActionsVisibility).min(1).max(2),
  defaultVisibility: zProjectMessengerThreadActionsVisibility,
});
export type ProjectMessengerThreadActionsDecisionNoteDraft = z.infer<
  typeof zProjectMessengerThreadActionsDecisionNoteDraft
>;

export const zProjectMessengerThreadActionsResult = z.strictObject({
  channelId: zId,
  rootMessageId: zId.nullable(),
  projectId: zId.nullable(),
  language: zProjectMessengerThreadActionsLanguage,
  asOfDate: z.string(),
  messageCount: z.number().int().min(0),
  truncatedMessagesCount: z.number().int().min(0),
  aiState: zProjectMessengerThreadActionsAiState,
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: zProjectMessengerThreadActionsFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
  summary: z.string().max(PROJECTS_MESSENGER_THREAD_ACTIONS_SUMMARY_MAX),
  proposedTasks: z
    .array(zProjectMessengerThreadActionsProposedTask)
    .max(PROJECTS_MESSENGER_THREAD_ACTIONS_MAX_TASKS),
  decisionNoteDraft: zProjectMessengerThreadActionsDecisionNoteDraft,
});
export type ProjectMessengerThreadActionsResult = z.infer<typeof zProjectMessengerThreadActionsResult>;
