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
