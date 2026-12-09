// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15G Slice 1 (#7717, Refs #7715; docs/plan/projects-comms-wave15g.md):
// Async Project Comms (Channels, Threads, Messages, Read Cursors & Cross-Project Inbox) contracts.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const PROJECT_COMMS_DEFAULT_CHANNEL_SLUG = 'chung';
export const PROJECT_COMMS_DEFAULT_CHANNEL_NAME = 'Thảo luận chung';
export const PROJECT_COMMS_CHANNELS_MAX = 50;
export const PROJECT_COMMS_CHANNEL_SLUG_MAX = 48;
export const PROJECT_COMMS_CHANNEL_NAME_MAX = 80;
export const PROJECT_COMMS_CHANNEL_DESCRIPTION_MAX = 500;
export const PROJECT_COMMS_THREAD_TITLE_MAX = 200;
export const PROJECT_COMMS_MESSAGE_BODY_MAX = 10000;
export const PROJECT_COMMS_MENTIONS_MAX = 50;
export const PROJECT_COMMS_REACTION_EMOJIS_MAX = 20;
export const PROJECT_COMMS_REACTION_EMOJI_MAX = 16;

export const PROJECT_COMMS_CHANNEL_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const PROJECT_COMMS_THREAD_STATUSES = ['open', 'resolved'] as const;
export type ProjectCommsThreadStatus = (typeof PROJECT_COMMS_THREAD_STATUSES)[number];
export const zProjectCommsThreadStatus = z.enum(PROJECT_COMMS_THREAD_STATUSES);

export const PROJECT_COMMS_INBOX_FILTERS = ['unread', 'mentioned', 'all'] as const;
export type ProjectCommsInboxFilter = (typeof PROJECT_COMMS_INBOX_FILTERS)[number];
export const zProjectCommsInboxFilter = z.enum(PROJECT_COMMS_INBOX_FILTERS);

export function normalizeCommsChannelSlug(raw: string): string {
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
  let out = '';
  let prevDash = true;
  for (let i = 0; i < normalized.length && out.length < PROJECT_COMMS_CHANNEL_SLUG_MAX; i += 1) {
    const ch = normalized[i]!;
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_') {
      out += ch;
      prevDash = false;
    } else if (!prevDash) {
      out += '-';
      prevDash = true;
    }
  }
  let end = out.length;
  while (end > 0 && out[end - 1] === '-') {
    end -= 1;
  }
  const ascii = out.slice(0, end);
  return PROJECT_COMMS_CHANNEL_SLUG_PATTERN.test(ascii) ? ascii : 'kenh';
}

export const zProjectCommsChannelItem = z.object({
  id: zId,
  projectId: zId,
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  isDefault: z.boolean(),
  archivedAt: z.string().nullable(),
  threadCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCommsChannelItem = z.infer<typeof zProjectCommsChannelItem>;

export const zProjectCommsThreadItem = z.object({
  id: zId,
  projectId: zId,
  channelId: zId,
  channelSlug: z.string(),
  channelName: z.string(),
  title: z.string(),
  status: zProjectCommsThreadStatus,
  pinned: z.boolean(),
  linkedTaskId: zId.nullable(),
  createdBy: zId.nullable(),
  lastMessageAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  muted: z.boolean(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCommsThreadItem = z.infer<typeof zProjectCommsThreadItem>;

export const zProjectCommsMessageItem = z.object({
  id: zId,
  projectId: zId,
  threadId: zId,
  authorUserId: zId.nullable(),
  body: z.string(),
  mentions: z.array(zId),
  linkedTaskId: zId.nullable(),
  reactions: z.record(z.string(), z.array(zId)),
  editedAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCommsMessageItem = z.infer<typeof zProjectCommsMessageItem>;

export const zProjectCommsInboxItem = z.object({
  threadId: zId,
  projectId: zId,
  projectName: z.string(),
  channelId: zId,
  channelSlug: z.string(),
  channelName: z.string(),
  title: z.string(),
  status: zProjectCommsThreadStatus,
  pinned: z.boolean(),
  lastMessageAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  mentioned: z.boolean(),
  muted: z.boolean(),
});
export type ProjectCommsInboxItem = z.infer<typeof zProjectCommsInboxItem>;

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
export const zProjectCommsChannelListInput = z.strictObject({
  projectId: zId,
  includeArchived: z.boolean().optional(),
});
export type ProjectCommsChannelListInput = z.infer<typeof zProjectCommsChannelListInput>;

export const zProjectCommsChannelListResult = z.object({
  projectId: zId,
  channels: z.array(zProjectCommsChannelItem),
  unreadTotal: z.number().int().nonnegative(),
});
export type ProjectCommsChannelListResult = z.infer<typeof zProjectCommsChannelListResult>;

export const zProjectCommsThreadListInput = z.strictObject({
  projectId: zId,
  channelId: zId.optional(),
  status: z.enum(['open', 'resolved', 'all']).optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type ProjectCommsThreadListInput = z.infer<typeof zProjectCommsThreadListInput>;

export const zProjectCommsThreadListResult = z.object({
  projectId: zId,
  threads: z.array(zProjectCommsThreadItem),
});
export type ProjectCommsThreadListResult = z.infer<typeof zProjectCommsThreadListResult>;

export const zProjectCommsThreadGetInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  limit: z.number().int().min(1).max(200).optional(),
});
export type ProjectCommsThreadGetInput = z.infer<typeof zProjectCommsThreadGetInput>;

export const zProjectCommsThreadGetResult = z.object({
  thread: zProjectCommsThreadItem,
  messages: z.array(zProjectCommsMessageItem),
  readCursor: z.object({
    lastReadAt: z.string().nullable(),
    muted: z.boolean(),
  }),
});
export type ProjectCommsThreadGetResult = z.infer<typeof zProjectCommsThreadGetResult>;

export const zProjectCommsInboxListInput = z.strictObject({
  filter: zProjectCommsInboxFilter.optional(),
  projectId: zId.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type ProjectCommsInboxListInput = z.infer<typeof zProjectCommsInboxListInput>;

export const zProjectCommsInboxListResult = z.object({
  items: z.array(zProjectCommsInboxItem),
  unreadTotal: z.number().int().nonnegative(),
});
export type ProjectCommsInboxListResult = z.infer<typeof zProjectCommsInboxListResult>;

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
export const zProjectCommsChannelCreateInput = z.strictObject({
  projectId: zId,
  name: z.string().trim().min(1).max(PROJECT_COMMS_CHANNEL_NAME_MAX),
  slug: z.string().trim().regex(PROJECT_COMMS_CHANNEL_SLUG_PATTERN).optional(),
  description: z.string().trim().max(PROJECT_COMMS_CHANNEL_DESCRIPTION_MAX).optional(),
  isDefault: z.boolean().optional(),
});
export type ProjectCommsChannelCreateInput = z.infer<typeof zProjectCommsChannelCreateInput>;

export const zProjectCommsChannelMutateResult = z.object({
  channel: zProjectCommsChannelItem,
});
export type ProjectCommsChannelMutateResult = z.infer<typeof zProjectCommsChannelMutateResult>;

export const zProjectCommsChannelUpdateInput = z.strictObject({
  projectId: zId,
  channelId: zId,
  name: z.string().trim().min(1).max(PROJECT_COMMS_CHANNEL_NAME_MAX).optional(),
  description: z.string().trim().max(PROJECT_COMMS_CHANNEL_DESCRIPTION_MAX).optional(),
  archived: z.boolean().optional(),
});
export type ProjectCommsChannelUpdateInput = z.infer<typeof zProjectCommsChannelUpdateInput>;

export const zProjectCommsThreadCreateInput = z.strictObject({
  projectId: zId,
  channelId: zId.optional(),
  title: z.string().trim().min(1).max(PROJECT_COMMS_THREAD_TITLE_MAX),
  body: z.string().trim().min(1).max(PROJECT_COMMS_MESSAGE_BODY_MAX),
  mentions: z.array(zId).max(PROJECT_COMMS_MENTIONS_MAX).optional(),
  linkedTaskId: zId.optional(),
});
export type ProjectCommsThreadCreateInput = z.infer<typeof zProjectCommsThreadCreateInput>;

export const zProjectCommsThreadCreateResult = z.object({
  thread: zProjectCommsThreadItem,
  message: zProjectCommsMessageItem,
});
export type ProjectCommsThreadCreateResult = z.infer<typeof zProjectCommsThreadCreateResult>;

export const zProjectCommsThreadUpdateInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  title: z.string().trim().min(1).max(PROJECT_COMMS_THREAD_TITLE_MAX).optional(),
  status: zProjectCommsThreadStatus.optional(),
  pinned: z.boolean().optional(),
  linkedTaskId: zId.nullable().optional(),
  archived: z.boolean().optional(),
});
export type ProjectCommsThreadUpdateInput = z.infer<typeof zProjectCommsThreadUpdateInput>;

export const zProjectCommsThreadMutateResult = z.object({
  thread: zProjectCommsThreadItem,
});
export type ProjectCommsThreadMutateResult = z.infer<typeof zProjectCommsThreadMutateResult>;

export const zProjectCommsMessageCreateInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  body: z.string().trim().min(1).max(PROJECT_COMMS_MESSAGE_BODY_MAX),
  mentions: z.array(zId).max(PROJECT_COMMS_MENTIONS_MAX).optional(),
  linkedTaskId: zId.optional(),
});
export type ProjectCommsMessageCreateInput = z.infer<typeof zProjectCommsMessageCreateInput>;

export const zProjectCommsMessageCreateResult = z.object({
  message: zProjectCommsMessageItem,
  thread: zProjectCommsThreadItem,
});
export type ProjectCommsMessageCreateResult = z.infer<typeof zProjectCommsMessageCreateResult>;

export const zProjectCommsMessageUpdateInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId,
  body: z.string().trim().min(1).max(PROJECT_COMMS_MESSAGE_BODY_MAX).optional(),
  delete: z.boolean().optional(),
});
export type ProjectCommsMessageUpdateInput = z.infer<typeof zProjectCommsMessageUpdateInput>;

export const zProjectCommsMessageMutateResult = z.object({
  message: zProjectCommsMessageItem,
});
export type ProjectCommsMessageMutateResult = z.infer<typeof zProjectCommsMessageMutateResult>;

export const zProjectCommsMessageReactInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId,
  emoji: z.string().trim().min(1).max(PROJECT_COMMS_REACTION_EMOJI_MAX),
});
export type ProjectCommsMessageReactInput = z.infer<typeof zProjectCommsMessageReactInput>;

export const zProjectCommsMessageConvertToTaskInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId,
  title: z.string().trim().min(1).max(PROJECT_COMMS_THREAD_TITLE_MAX).optional(),
  linkThread: z.boolean().optional(),
});
export type ProjectCommsMessageConvertToTaskInput = z.infer<typeof zProjectCommsMessageConvertToTaskInput>;

export const zProjectCommsMessageConvertToTaskResult = z.object({
  taskId: zId,
  projectTaskId: zId,
  message: zProjectCommsMessageItem,
  thread: zProjectCommsThreadItem,
});
export type ProjectCommsMessageConvertToTaskResult = z.infer<typeof zProjectCommsMessageConvertToTaskResult>;

export const zProjectCommsThreadMarkReadInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  muted: z.boolean().optional(),
});
export type ProjectCommsThreadMarkReadInput = z.infer<typeof zProjectCommsThreadMarkReadInput>;

export const zProjectCommsThreadMarkReadResult = z.object({
  threadId: zId,
  lastReadAt: z.string(),
  muted: z.boolean(),
});
export type ProjectCommsThreadMarkReadResult = z.infer<typeof zProjectCommsThreadMarkReadResult>;

// ---------------------------------------------------------------------------
// Wave 15G Slice 3 (#7719): @Vy AI Thread Digest & Action-Task Extractor
// ---------------------------------------------------------------------------
const PROJECT_COMMS_DIGEST_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
const PROJECT_COMMS_DIGEST_FALLBACK_REASONS = [
  'ai_off',
  'budget_exceeded',
  'unavailable',
  'leak_refused',
] as const;

export const zProjectCommsAiDigestSourceInput = z.strictObject({
  projectId: zId,
  threadId: zId,
});

export const zProjectCommsThreadDigestInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});

const zProjectCommsDigestSuggestedTask = z.object({
  title: z.string(),
  description: z.string(),
  sourceMessageId: zId.nullable(),
  priority: z.enum(PROJECT_COMMS_DIGEST_PRIORITIES),
  rationale: z.string(),
});
export type ProjectCommsDigestSuggestedTask = z.infer<typeof zProjectCommsDigestSuggestedTask>;

export const zProjectCommsThreadDigestResult = z.object({
  projectId: zId,
  threadId: zId,
  summary: z.string(),
  decisions: z.array(z.string()),
  openQuestions: z.array(z.string()),
  suggestedTasks: z.array(zProjectCommsDigestSuggestedTask),
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: z.enum(PROJECT_COMMS_DIGEST_FALLBACK_REASONS).optional(),
  tainted: z.literal(true),
});
export type ProjectCommsThreadDigestResult = z.infer<typeof zProjectCommsThreadDigestResult>;
