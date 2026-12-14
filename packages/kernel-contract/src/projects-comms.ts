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
export const PROJECT_COMMS_SEARCH_QUERY_MAX = 200;
export const PROJECT_COMMS_SEARCH_LIMIT_MAX = 50;
export const PROJECT_COMMS_SCHEDULE_MAX_DAYS = 90;
export const PROJECT_COMMS_ATTACHMENTS_MAX = 10;
export const PROJECT_COMMS_ATTACHMENT_MAX_BYTES = 26_214_400;
export const PROJECT_COMMS_ATTACHMENT_FILENAME_MAX = 255;
export const PROJECT_COMMS_BOOKMARKS_LIMIT_MAX = 100;
export const PROJECT_COMMS_POLL_QUESTION_MAX = 200;
export const PROJECT_COMMS_POLL_OPTIONS_MIN = 2;
export const PROJECT_COMMS_POLL_OPTIONS_MAX = 10;
export const PROJECT_COMMS_POLL_OPTION_ID_MAX = 40;
export const PROJECT_COMMS_POLL_OPTION_LABEL_MAX = 120;
export const PROJECT_COMMS_POLL_MAX_BYTES = 32_000;
export const PROJECT_COMMS_POLL_DB_MAX_BYTES = 32_768;
export const PROJECT_COMMS_CHECKIN_TEXT_MAX = 1500;
export const PROJECT_COMMS_CHECKIN_MAX_BYTES = 16_000;
export const PROJECT_COMMS_CHECKIN_LIST_LIMIT_MAX = 100;
export const PROJECT_COMMS_CHECKIN_SINCE_DAYS_MAX = 90;
export const PROJECT_COMMS_CHECKIN_BLOCKER_SOURCE_DAYS_MAX = 30;
export const PROJECT_COMMS_CHECKIN_BLOCKER_SOURCE_LIMIT = 60;

export const PROJECT_COMMS_CHANNEL_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const PROJECT_COMMS_POLL_OPTION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const PROJECT_COMMS_CHECKIN_PERIOD_KEY_PATTERN = /^[0-9]{4}-(?:W[0-5][0-9]|[01][0-9]-[0-3][0-9])$/;

export const PROJECT_COMMS_CHECKIN_CADENCES = ['daily', 'weekly'] as const;
export type ProjectCommsCheckinCadence = (typeof PROJECT_COMMS_CHECKIN_CADENCES)[number];
export const zProjectCommsCheckinCadence = z.enum(PROJECT_COMMS_CHECKIN_CADENCES);

export const PROJECT_COMMS_CHECKIN_MOODS = ['on_track', 'need_help', 'blocked'] as const;
export type ProjectCommsCheckinMood = (typeof PROJECT_COMMS_CHECKIN_MOODS)[number];
export const zProjectCommsCheckinMood = z.enum(PROJECT_COMMS_CHECKIN_MOODS);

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

export const zProjectCommsAttachmentItem = z.object({
  id: zId,
  projectId: zId,
  threadId: zId,
  messageId: zId,
  uploadedBy: zId.nullable(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().positive(),
  sha256: z.string(),
  createdAt: z.string(),
});
export type ProjectCommsAttachmentItem = z.infer<typeof zProjectCommsAttachmentItem>;

export const zProjectCommsPollOption = z.object({
  id: z.string().min(1).max(PROJECT_COMMS_POLL_OPTION_ID_MAX),
  label: z.string().min(1).max(PROJECT_COMMS_POLL_OPTION_LABEL_MAX),
  voterIds: z.array(zId),
});
export type ProjectCommsPollOption = z.infer<typeof zProjectCommsPollOption>;

export const zProjectCommsPoll = z.object({
  question: z.string().min(1).max(PROJECT_COMMS_POLL_QUESTION_MAX),
  allowMultiple: z.boolean(),
  options: z.array(zProjectCommsPollOption).max(PROJECT_COMMS_POLL_OPTIONS_MAX),
  closedAt: z.string().nullable(),
  closedBy: zId.nullable(),
});
export type ProjectCommsPoll = z.infer<typeof zProjectCommsPoll>;

export const zProjectCommsCheckin = z.object({
  cadence: zProjectCommsCheckinCadence,
  periodKey: z.string().regex(PROJECT_COMMS_CHECKIN_PERIOD_KEY_PATTERN),
  mood: zProjectCommsCheckinMood,
  doneText: z.string().max(PROJECT_COMMS_CHECKIN_TEXT_MAX),
  nextText: z.string().max(PROJECT_COMMS_CHECKIN_TEXT_MAX),
  blockerText: z.string().max(PROJECT_COMMS_CHECKIN_TEXT_MAX),
});
export type ProjectCommsCheckin = z.infer<typeof zProjectCommsCheckin>;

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
  scheduledFor: z.string().nullable().optional(),
  publishedAt: z.string().nullable().optional(),
  poll: zProjectCommsPoll.nullable().optional(),
  checkin: zProjectCommsCheckin.nullable().optional(),
  attachments: z.array(zProjectCommsAttachmentItem).optional(),
  bookmarked: z.boolean().optional(),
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
  aroundMessageId: zId.optional(),
});
export type ProjectCommsThreadGetInput = z.infer<typeof zProjectCommsThreadGetInput>;

export const zProjectCommsThreadGetResult = z.object({
  thread: zProjectCommsThreadItem,
  messages: z.array(zProjectCommsMessageItem),
  readCursor: z.object({
    lastReadAt: z.string().nullable(),
    muted: z.boolean(),
  }),
  windowedAroundMessageId: zId.nullable().optional(),
  targetMessageMissing: z.boolean().optional(),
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
  scheduledFor: z.string().datetime({ offset: true }).optional(),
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

// ---------------------------------------------------------------------------
// Wave 17D Slice 1 (Refs #8340): Unaccented Vietnamese FTS & Scheduled Messages
// ---------------------------------------------------------------------------
export const zProjectCommsSearchInput = z.strictObject({
  q: z.string().trim().min(1).max(PROJECT_COMMS_SEARCH_QUERY_MAX),
  projectId: zId.optional(),
  channelId: zId.optional(),
  threadId: zId.optional(),
  limit: z.number().int().min(1).max(PROJECT_COMMS_SEARCH_LIMIT_MAX).optional(),
});
export type ProjectCommsSearchInput = z.infer<typeof zProjectCommsSearchInput>;

export const zProjectCommsSearchHit = z.object({
  messageId: zId,
  threadId: zId,
  threadTitle: z.string(),
  channelId: zId,
  channelName: z.string(),
  projectId: zId,
  projectName: z.string(),
  authorUserId: zId.nullable(),
  authorName: z.string(),
  excerpt: z.string(),
  createdAt: z.string(),
});
export type ProjectCommsSearchHit = z.infer<typeof zProjectCommsSearchHit>;

export const zProjectCommsSearchResult = z.object({
  hits: z.array(zProjectCommsSearchHit),
});
export type ProjectCommsSearchResult = z.infer<typeof zProjectCommsSearchResult>;

export const zProjectCommsScheduledItem = z.object({
  id: zId,
  projectId: zId,
  projectName: z.string(),
  channelId: zId,
  channelName: z.string(),
  threadId: zId,
  threadTitle: z.string(),
  authorUserId: zId.nullable(),
  body: z.string(),
  mentions: z.array(zId),
  linkedTaskId: zId.nullable(),
  scheduledFor: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCommsScheduledItem = z.infer<typeof zProjectCommsScheduledItem>;

export const zProjectCommsScheduledListInput = z.strictObject({
  projectId: zId.optional(),
  threadId: zId.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type ProjectCommsScheduledListInput = z.infer<typeof zProjectCommsScheduledListInput>;

export const zProjectCommsScheduledListResult = z.object({
  items: z.array(zProjectCommsScheduledItem),
});
export type ProjectCommsScheduledListResult = z.infer<typeof zProjectCommsScheduledListResult>;

export const zProjectCommsScheduledUpdateInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId,
  body: z.string().trim().min(1).max(PROJECT_COMMS_MESSAGE_BODY_MAX).optional(),
  scheduledFor: z.string().datetime({ offset: true }).optional(),
  sendNow: z.boolean().optional(),
});
export type ProjectCommsScheduledUpdateInput = z.infer<typeof zProjectCommsScheduledUpdateInput>;

export const zProjectCommsScheduledUpdateResult = z.object({
  messageId: zId,
  projectId: zId,
  threadId: zId,
  scheduledFor: z.string(),
  publishedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type ProjectCommsScheduledUpdateResult = z.infer<typeof zProjectCommsScheduledUpdateResult>;

export const zProjectCommsScheduledCancelInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId,
});
export type ProjectCommsScheduledCancelInput = z.infer<typeof zProjectCommsScheduledCancelInput>;

export const zProjectCommsScheduledCancelResult = z.object({
  messageId: zId,
  cancelled: z.literal(true),
});
export type ProjectCommsScheduledCancelResult = z.infer<typeof zProjectCommsScheduledCancelResult>;

export const zProjectCommsScheduledPublishDueInput = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
});
export type ProjectCommsScheduledPublishDueInput = z.infer<typeof zProjectCommsScheduledPublishDueInput>;

export const zProjectCommsScheduledPublishDueResult = z.object({
  publishedCount: z.number().int().nonnegative(),
  publishedMessageIds: z.array(zId),
});
export type ProjectCommsScheduledPublishDueResult = z.infer<typeof zProjectCommsScheduledPublishDueResult>;

// ---------------------------------------------------------------------------
// Wave 17D Slice 2 (Refs #8340): Personal Bookmarks, Isolated Attachments & @Vy Decision Note Draft
// ---------------------------------------------------------------------------
export const zProjectCommsBookmarkAddInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId,
});
export type ProjectCommsBookmarkAddInput = z.infer<typeof zProjectCommsBookmarkAddInput>;

export const zProjectCommsBookmarkRemoveInput = z.strictObject({
  projectId: zId,
  messageId: zId,
});
export type ProjectCommsBookmarkRemoveInput = z.infer<typeof zProjectCommsBookmarkRemoveInput>;

export const zProjectCommsBookmarkMutateResult = z.object({
  messageId: zId,
  bookmarked: z.boolean(),
});
export type ProjectCommsBookmarkMutateResult = z.infer<typeof zProjectCommsBookmarkMutateResult>;

export const zProjectCommsBookmarkItem = z.object({
  bookmarkId: zId,
  messageId: zId,
  threadId: zId,
  threadTitle: z.string(),
  channelId: zId,
  channelName: z.string(),
  projectId: zId,
  projectName: z.string(),
  authorUserId: zId.nullable(),
  authorName: z.string(),
  body: z.string(),
  messageCreatedAt: z.string(),
  bookmarkedAt: z.string(),
});
export type ProjectCommsBookmarkItem = z.infer<typeof zProjectCommsBookmarkItem>;

export const zProjectCommsBookmarksListInput = z.strictObject({
  projectId: zId.optional(),
  limit: z.number().int().min(1).max(PROJECT_COMMS_BOOKMARKS_LIMIT_MAX).optional(),
});
export type ProjectCommsBookmarksListInput = z.infer<typeof zProjectCommsBookmarksListInput>;

export const zProjectCommsBookmarksListResult = z.object({
  items: z.array(zProjectCommsBookmarkItem),
});
export type ProjectCommsBookmarksListResult = z.infer<typeof zProjectCommsBookmarksListResult>;

export const zProjectCommsAttachmentListInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId.optional(),
});
export type ProjectCommsAttachmentListInput = z.infer<typeof zProjectCommsAttachmentListInput>;

export const zProjectCommsAttachmentListResult = z.object({
  projectId: zId,
  threadId: zId,
  attachments: z.array(zProjectCommsAttachmentItem),
});
export type ProjectCommsAttachmentListResult = z.infer<typeof zProjectCommsAttachmentListResult>;

export const zProjectCommsAttachmentDeleteInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  attachmentId: zId,
});
export type ProjectCommsAttachmentDeleteInput = z.infer<typeof zProjectCommsAttachmentDeleteInput>;

export const zProjectCommsAttachmentDeleteResult = z.object({
  projectId: zId,
  threadId: zId,
  attachmentId: zId,
  deleted: z.boolean(),
});
export type ProjectCommsAttachmentDeleteResult = z.infer<typeof zProjectCommsAttachmentDeleteResult>;

export const zProjectCommsDecisionNoteDraftInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectCommsDecisionNoteDraftInput = z.infer<typeof zProjectCommsDecisionNoteDraftInput>;

export const zProjectCommsDecisionNoteActionItem = z.object({
  task: z.string(),
  owner: z.string().nullable(),
  dueDate: z.string().nullable(),
});
export type ProjectCommsDecisionNoteActionItem = z.infer<typeof zProjectCommsDecisionNoteActionItem>;

export const zProjectCommsDecisionNoteDraftResult = z.object({
  projectId: zId,
  threadId: zId,
  title: z.string(),
  context: z.string(),
  decision: z.string(),
  actionItems: z.array(zProjectCommsDecisionNoteActionItem),
  bodyMarkdown: z.string(),
  tags: z.array(z.string()),
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: z.enum(PROJECT_COMMS_DIGEST_FALLBACK_REASONS).optional(),
  tainted: z.literal(true),
});
export type ProjectCommsDecisionNoteDraftResult = z.infer<typeof zProjectCommsDecisionNoteDraftResult>;

// ---------------------------------------------------------------------------
// Wave 18D Slice 1 (Refs #8655, #8654): Quick Polls & Async Check-ins
// ---------------------------------------------------------------------------
const zProjectCommsPollOptionId = z
  .string()
  .trim()
  .regex(PROJECT_COMMS_POLL_OPTION_ID_PATTERN)
  .refine((v) => !/\d{6,}/.test(v), 'Option ID must not contain 6 or more consecutive digits');

export const zProjectCommsPollOptionInput = z.strictObject({
  id: zProjectCommsPollOptionId.optional(),
  label: z.string().trim().min(1).max(PROJECT_COMMS_POLL_OPTION_LABEL_MAX),
});
export type ProjectCommsPollOptionInput = z.infer<typeof zProjectCommsPollOptionInput>;

export const zProjectCommsPollOptionState = z.object({
  id: z.string(),
  voterIds: z.array(zId),
});
export type ProjectCommsPollOptionState = z.infer<typeof zProjectCommsPollOptionState>;

export const zProjectCommsPollState = z.object({
  allowMultiple: z.boolean(),
  options: z.array(zProjectCommsPollOptionState),
  closedAt: z.string().nullable(),
  closedBy: zId.nullable(),
});
export type ProjectCommsPollState = z.infer<typeof zProjectCommsPollState>;

export const zProjectCommsPollCreateInput = z.strictObject({
  projectId: zId,
  channelId: zId.optional(),
  threadId: zId.optional(),
  title: z.string().trim().min(1).max(PROJECT_COMMS_THREAD_TITLE_MAX).optional(),
  question: z.string().trim().min(1).max(PROJECT_COMMS_POLL_QUESTION_MAX),
  options: z.array(zProjectCommsPollOptionInput).min(PROJECT_COMMS_POLL_OPTIONS_MIN).max(PROJECT_COMMS_POLL_OPTIONS_MAX),
  allowMultiple: z.boolean().optional(),
});
export type ProjectCommsPollCreateInput = z.infer<typeof zProjectCommsPollCreateInput>;

export const zProjectCommsPollCreateResult = z.object({
  projectId: zId,
  channelId: zId,
  channelSlug: z.string(),
  threadId: zId,
  messageId: zId,
  poll: zProjectCommsPollState,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCommsPollCreateResult = z.infer<typeof zProjectCommsPollCreateResult>;

export const zProjectCommsPollMutateResult = z.object({
  projectId: zId,
  threadId: zId,
  messageId: zId,
  poll: zProjectCommsPollState,
  updatedAt: z.string(),
});
export type ProjectCommsPollMutateResult = z.infer<typeof zProjectCommsPollMutateResult>;

export const zProjectCommsPollVoteInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId,
  optionIds: z.array(zProjectCommsPollOptionId).max(PROJECT_COMMS_POLL_OPTIONS_MAX),
});
export type ProjectCommsPollVoteInput = z.infer<typeof zProjectCommsPollVoteInput>;

export const zProjectCommsPollCloseInput = z.strictObject({
  projectId: zId,
  threadId: zId,
  messageId: zId,
  closed: z.boolean().optional(),
});
export type ProjectCommsPollCloseInput = z.infer<typeof zProjectCommsPollCloseInput>;

export const zProjectCommsCheckinCreateInput = z.strictObject({
  projectId: zId,
  channelId: zId.optional(),
  threadId: zId.optional(),
  cadence: zProjectCommsCheckinCadence,
  periodKey: z.string().trim().regex(PROJECT_COMMS_CHECKIN_PERIOD_KEY_PATTERN),
  mood: zProjectCommsCheckinMood,
  doneText: z.string().trim().max(PROJECT_COMMS_CHECKIN_TEXT_MAX),
  nextText: z.string().trim().max(PROJECT_COMMS_CHECKIN_TEXT_MAX),
  blockerText: z.string().trim().max(PROJECT_COMMS_CHECKIN_TEXT_MAX),
});
export type ProjectCommsCheckinCreateInput = z.infer<typeof zProjectCommsCheckinCreateInput>;

export const zProjectCommsCheckinCreateResult = z.object({
  projectId: zId,
  channelId: zId,
  channelSlug: z.string(),
  threadId: zId,
  messageId: zId,
  cadence: zProjectCommsCheckinCadence,
  periodKey: z.string(),
  mood: zProjectCommsCheckinMood,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCommsCheckinCreateResult = z.infer<typeof zProjectCommsCheckinCreateResult>;

export const zProjectCommsCheckinListInput = z.strictObject({
  projectId: zId,
  channelId: zId.optional(),
  cadence: zProjectCommsCheckinCadence.optional(),
  mood: zProjectCommsCheckinMood.optional(),
  onlyWithBlockers: z.boolean().optional(),
  sinceDays: z.number().int().min(1).max(PROJECT_COMMS_CHECKIN_SINCE_DAYS_MAX).optional(),
  limit: z.number().int().min(1).max(PROJECT_COMMS_CHECKIN_LIST_LIMIT_MAX).optional(),
});
export type ProjectCommsCheckinListInput = z.infer<typeof zProjectCommsCheckinListInput>;

export const zProjectCommsCheckinListItem = z.object({
  messageId: zId,
  threadId: zId,
  threadTitle: z.string(),
  channelId: zId,
  channelSlug: z.string(),
  authorUserId: zId.nullable(),
  authorName: z.string(),
  checkin: zProjectCommsCheckin,
  linkedTaskId: zId.nullable(),
  createdAt: z.string(),
});
export type ProjectCommsCheckinListItem = z.infer<typeof zProjectCommsCheckinListItem>;

export const zProjectCommsCheckinSummary = z.object({
  total: z.number().int().nonnegative(),
  onTrackCount: z.number().int().nonnegative(),
  needHelpCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
});
export type ProjectCommsCheckinSummary = z.infer<typeof zProjectCommsCheckinSummary>;

export const zProjectCommsCheckinListResult = z.object({
  items: z.array(zProjectCommsCheckinListItem),
  summary: zProjectCommsCheckinSummary,
});
export type ProjectCommsCheckinListResult = z.infer<typeof zProjectCommsCheckinListResult>;

export const zProjectCommsCheckinBlockerSummarySourceInput = z.strictObject({
  projectId: zId,
  channelId: zId.optional(),
  sinceDays: z.number().int().min(1).max(PROJECT_COMMS_CHECKIN_BLOCKER_SOURCE_DAYS_MAX).optional(),
});
export type ProjectCommsCheckinBlockerSummarySourceInput = z.infer<typeof zProjectCommsCheckinBlockerSummarySourceInput>;

// ---------------------------------------------------------------------------
// Wave 18D Slice 2 (Refs #8656, #8654): Comms Origin Messages for Task Backlink
// ---------------------------------------------------------------------------
export const PROJECT_COMMS_ORIGIN_PREVIEW_MAX = 240;
export const PROJECT_COMMS_ORIGIN_LIMIT_MAX = 20;

export const zProjectCommsMessageOriginForTaskInput = z.strictObject({
  projectId: zId,
  taskId: zId,
});
export type ProjectCommsMessageOriginForTaskInput = z.infer<typeof zProjectCommsMessageOriginForTaskInput>;

export const zProjectCommsOriginMessageItem = z.object({
  messageId: zId,
  threadId: zId,
  threadTitle: z.string(),
  channelId: zId,
  channelSlug: z.string(),
  channelName: z.string(),
  authorUserId: zId.nullable(),
  authorName: z.string(),
  bodyPreview: z.string(),
  createdAt: z.string(),
});
export type ProjectCommsOriginMessageItem = z.infer<typeof zProjectCommsOriginMessageItem>;

export const zProjectCommsMessageOriginForTaskResult = z.object({
  messages: z.array(zProjectCommsOriginMessageItem),
});
export type ProjectCommsMessageOriginForTaskResult = z.infer<typeof zProjectCommsMessageOriginForTaskResult>;

// ---------------------------------------------------------------------------
// Wave 18D Slice 4 (#8658, Refs #8654): @Vy Weekly Check-in Blocker Summary
// ---------------------------------------------------------------------------
export const PROJECT_COMMS_BLOCKER_SEVERITY_VALUES = ['blocked', 'need_help', 'mentioned'] as const;
export type ProjectCommsCheckinBlockerSeverity = (typeof PROJECT_COMMS_BLOCKER_SEVERITY_VALUES)[number];

export const zProjectCommsCheckinBlockerSummaryInput = z.strictObject({
  projectId: zId,
  channelId: zId.optional(),
  sinceDays: z.number().int().min(1).max(PROJECT_COMMS_CHECKIN_BLOCKER_SOURCE_DAYS_MAX).optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectCommsCheckinBlockerSummaryInput = z.infer<typeof zProjectCommsCheckinBlockerSummaryInput>;

export const zProjectCommsCheckinBlockerItem = z.object({
  sourceMessageId: zId,
  threadId: zId,
  channelId: zId,
  authorName: z.string(),
  severity: z.enum(PROJECT_COMMS_BLOCKER_SEVERITY_VALUES),
  blockerSummary: z.string(),
  suggestedNextStep: z.string(),
  suggestedTaskTitle: z.string(),
  linkedTaskId: zId.nullable(),
});
export type ProjectCommsCheckinBlockerItem = z.infer<typeof zProjectCommsCheckinBlockerItem>;

export const zProjectCommsCheckinBlockerSummaryResult = z.object({
  projectId: zId,
  sinceDays: z.number().int().min(1).max(PROJECT_COMMS_CHECKIN_BLOCKER_SOURCE_DAYS_MAX),
  summary: z.string(),
  totalCheckins: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  needHelpCount: z.number().int().nonnegative(),
  blockers: z.array(zProjectCommsCheckinBlockerItem),
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: z.enum(PROJECT_COMMS_DIGEST_FALLBACK_REASONS).optional(),
  tainted: z.literal(true),
});
export type ProjectCommsCheckinBlockerSummaryResult = z.infer<typeof zProjectCommsCheckinBlockerSummaryResult>;
