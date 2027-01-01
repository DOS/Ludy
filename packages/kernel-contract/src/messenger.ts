// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger Phase 2A (#9580, Refs #9274; docs/plan/ludy-messenger-and-rail.md sections 4 and 6):
// Strict Zod schemas and DTO types for channels, DMs, object-linked threads, inline Approval Cards,
// @Vy mention triggers, reactions, and read cursors.
import { z } from 'zod';
import { NAMED_COWORKER_KEYS, type NamedCoworkerKey } from './coworkers.ts';
import { zMessengerAppCard } from './messenger-webhooks.ts';
import { zId, zProposalStatus } from './schemas.ts';

export const MESSENGER_MAX_MENTIONS = 25;
export const MESSENGER_MAX_ATTACHMENTS = 5;
export const MESSENGER_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const MESSENGER_DOC_MAX_BYTES = 20 * 1024 * 1024;
export const MESSENGER_ATTACHMENT_FILENAME_MAX = 255;
// Decoded pixel budgets for inline Messenger images (#13911):
// - 16,384 px max edge preserves tall/panoramic screenshots.
// - 25 MP per image (~100 MB RGBA decoded) covers 6K screenshots (20.4 MP) and 24 MP photos.
// - 64 MP aggregate per message (~256 MB RGBA worst case) fits five 12.2 MP smartphone photos (60.96 MP).
export const MESSENGER_INLINE_IMAGE_MAX_DIMENSION = 16_384;
export const MESSENGER_INLINE_IMAGE_MAX_PIXELS = 25_000_000;
export const MESSENGER_MESSAGE_IMAGE_MAX_PIXELS = 64_000_000;
// Bounded animated GIF limits (#13911): 60 frames and 40 MP cumulative frame pixels (~160 MB decode work).
export const MESSENGER_GIF_MAX_FRAMES = 60;
export const MESSENGER_GIF_MAX_TOTAL_PIXELS = 40_000_000;

export const MESSENGER_INLINE_IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
] as const;
export type MessengerInlineImageType = (typeof MESSENGER_INLINE_IMAGE_TYPES)[number];

export const MESSENGER_DOCUMENT_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/zip',
  'text/plain',
  'text/csv',
  'text/markdown',
] as const;
export type MessengerDocumentType = (typeof MESSENGER_DOCUMENT_TYPES)[number];

export const MESSENGER_ALLOWED_ATTACHMENT_TYPES = [
  ...MESSENGER_INLINE_IMAGE_TYPES,
  ...MESSENGER_DOCUMENT_TYPES,
] as const;
export type MessengerAllowedAttachmentType = (typeof MESSENGER_ALLOWED_ATTACHMENT_TYPES)[number];

export const MESSENGER_COWORKER_KEYS = NAMED_COWORKER_KEYS;
export type MessengerCoworkerKey = NamedCoworkerKey;
export const zMessengerCoworkerKey = z.enum(MESSENGER_COWORKER_KEYS);

export const MESSENGER_COWORKER_READINESS_STATES = ['active', 'unhired', 'disabled'] as const;
export type MessengerCoworkerReadiness = (typeof MESSENGER_COWORKER_READINESS_STATES)[number];
export const zMessengerCoworkerReadiness = z.enum(MESSENGER_COWORKER_READINESS_STATES);

export const MESSENGER_CHANNEL_KINDS = ['public', 'private', 'dm'] as const;
export type MessengerChannelKind = (typeof MESSENGER_CHANNEL_KINDS)[number];
export const zMessengerChannelKind = z.enum(MESSENGER_CHANNEL_KINDS);

export const MESSENGER_OBJECT_TYPES = [
  'invoice',
  'deal',
  'contract',
  'task',
  'proposal',
  'voucher',
  'project',
  'hr_opening',
  'hr_shift_roster',
  'hr_leave_request',
] as const;
export type MessengerObjectType = (typeof MESSENGER_OBJECT_TYPES)[number];
export const zMessengerObjectType = z.enum(MESSENGER_OBJECT_TYPES);

export const MESSENGER_CHANNEL_MEMBER_ROLES = ['owner', 'member'] as const;
export type MessengerChannelMemberRole = (typeof MESSENGER_CHANNEL_MEMBER_ROLES)[number];
export const zMessengerChannelMemberRole = z.enum(MESSENGER_CHANNEL_MEMBER_ROLES);

export const MESSENGER_MESSAGE_SENDER_KINDS = ['user', 'vy', 'system', 'app'] as const;
export type MessengerMessageSenderKind = (typeof MESSENGER_MESSAGE_SENDER_KINDS)[number];
export const zMessengerMessageSenderKind = z.enum(MESSENGER_MESSAGE_SENDER_KINDS);

export const MESSENGER_VY_DISPATCH_STATUSES = [
  'none',
  'queued',
  'replied',
  'unhired',
  'proposal_created',
  'disabled',
  'budget_exhausted',
  'kill_switched',
  'not_allowed',
  'failed',
] as const;
export type MessengerVyDispatchStatus = (typeof MESSENGER_VY_DISPATCH_STATUSES)[number];
export const zMessengerVyDispatchStatus = z.enum(MESSENGER_VY_DISPATCH_STATUSES);

const zSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const zChannelName = z.string().trim().min(1).max(120);
const zChannelDescription = z.string().max(500);
const zMessageBody = z.string().trim().min(1).max(10_000);
const zMessageBodyOptionalForAttachment = z.string().trim().max(10_000);
const zEmoji = z.string().trim().min(1).max(32);
const zClientIdempotencyKey = z.string().min(1).max(128);

const zMessengerChannelCreateBase = z.strictObject({
  kind: z.enum(['public', 'private']).default('public'),
  name: zChannelName,
  slug: zSlug.optional(),
  description: zChannelDescription.optional(),
  objectType: zMessengerObjectType.optional(),
  objectId: zId.optional(),
  memberIds: z.array(zId).max(100).optional(),
});
export const zMessengerChannelCreateInput = zMessengerChannelCreateBase
  .refine((v) => (v.objectType === undefined) === (v.objectId === undefined), {
    message: 'objectType and objectId must be provided together',
  })
  .refine((v) => v.objectType !== 'hr_leave_request' || v.kind === 'private', {
    message: 'hr_leave_request threads must be private',
  });
export const zMessengerChannelCreateRpcInput = zMessengerChannelCreateBase
  .extend({ idempotencyKey: zClientIdempotencyKey.optional() })
  .refine((v) => (v.objectType === undefined) === (v.objectId === undefined), {
    message: 'objectType and objectId must be provided together',
  })
  .refine((v) => v.objectType !== 'hr_leave_request' || v.kind === 'private', {
    message: 'hr_leave_request threads must be private',
  });
export type MessengerChannelCreateInput = z.infer<typeof zMessengerChannelCreateInput>;

export const zMessengerChannelUpdateInput = z.strictObject({
  channelId: zId,
  name: zChannelName.optional(),
  description: zChannelDescription.optional(),
});
export type MessengerChannelUpdateInput = z.infer<typeof zMessengerChannelUpdateInput>;

export const zMessengerChannelArchiveInput = z.strictObject({
  channelId: zId,
  archived: z.boolean().default(true),
});
export type MessengerChannelArchiveInput = z.infer<typeof zMessengerChannelArchiveInput>;

export const zMessengerChannelGetInput = z.strictObject({
  channelId: zId,
});
export type MessengerChannelGetInput = z.infer<typeof zMessengerChannelGetInput>;

export const zMessengerChannelListInput = z
  .strictObject({
    kind: zMessengerChannelKind.optional(),
    objectType: zMessengerObjectType.optional(),
    objectId: zId.optional(),
    includeArchived: z.boolean().default(false),
    limit: z.number().int().min(1).max(100).default(50),
  })
  .refine((v) => (v.objectType === undefined) === (v.objectId === undefined), {
    message: 'objectType and objectId must be provided together',
  });
export type MessengerChannelListInput = z.infer<typeof zMessengerChannelListInput>;

export const zMessengerDmOpenInput = z.strictObject({
  peerUserId: zId,
});
export type MessengerDmOpenInput = z.infer<typeof zMessengerDmOpenInput>;

export const zMessengerMemberListInput = z.strictObject({
  channelId: zId,
  limit: z.number().int().min(1).max(200).default(100),
});
export type MessengerMemberListInput = z.infer<typeof zMessengerMemberListInput>;

export const zMessengerMemberAddInput = z.strictObject({
  channelId: zId,
  userId: zId,
  role: zMessengerChannelMemberRole.default('member'),
});
export type MessengerMemberAddInput = z.infer<typeof zMessengerMemberAddInput>;

export const zMessengerMemberRemoveInput = z.strictObject({
  channelId: zId,
  userId: zId,
});
export type MessengerMemberRemoveInput = z.infer<typeof zMessengerMemberRemoveInput>;

const zMessengerMessageSendBase = z.strictObject({
  channelId: zId,
  parentMessageId: zId.optional(),
  body: zMessageBodyOptionalForAttachment,
  mentions: z.array(zId).max(MESSENGER_MAX_MENTIONS).optional(),
  attachmentFileIds: z.array(zId).max(MESSENGER_MAX_ATTACHMENTS).optional(),
  objectType: zMessengerObjectType.optional(),
  objectId: zId.optional(),
  approvalId: zId.optional(),
  clientIdempotencyKey: zClientIdempotencyKey.optional(),
});
export const zMessengerMessageSendInput = zMessengerMessageSendBase
  .refine((v) => (v.objectType === undefined) === (v.objectId === undefined), {
    message: 'objectType and objectId must be provided together',
  })
  .refine((v) => v.body.length >= 1 || (v.attachmentFileIds?.length ?? 0) >= 1, {
    message: 'Message body or at least one attachment is required',
  });
export const zMessengerMessageSendRpcInput = zMessengerMessageSendBase
  .extend({ idempotencyKey: zClientIdempotencyKey.optional() })
  .refine((v) => (v.objectType === undefined) === (v.objectId === undefined), {
    message: 'objectType and objectId must be provided together',
  })
  .refine((v) => v.body.length >= 1 || (v.attachmentFileIds?.length ?? 0) >= 1, {
    message: 'Message body or at least one attachment is required',
  });
export type MessengerMessageSendInput = z.infer<typeof zMessengerMessageSendInput>;

export const zMessengerAttachmentListInput = z.strictObject({
  channelId: zId,
  limit: z.number().int().min(1).max(100).default(50),
});
export type MessengerAttachmentListInput = z.infer<typeof zMessengerAttachmentListInput>;

export const zMessengerMessageEditInput = z.strictObject({
  messageId: zId,
  body: zMessageBody,
});
export type MessengerMessageEditInput = z.infer<typeof zMessengerMessageEditInput>;

export const zMessengerMessageDeleteInput = z.strictObject({
  messageId: zId,
});
export type MessengerMessageDeleteInput = z.infer<typeof zMessengerMessageDeleteInput>;

export const zMessengerMessageGetInput = z.strictObject({
  channelId: zId,
  messageId: zId,
});
export type MessengerMessageGetInput = z.infer<typeof zMessengerMessageGetInput>;

export const zMessengerMessageChannelsInput = z.strictObject({
  messageIds: z.array(zId).max(100),
});
export type MessengerMessageChannelsInput = z.infer<typeof zMessengerMessageChannelsInput>;

export const zMessengerMessageListInput = z
  .strictObject({
    channelId: zId,
    parentMessageId: zId.optional(),
    beforeId: zId.optional(),
    afterId: zId.optional(),
    objectType: zMessengerObjectType.optional(),
    objectId: zId.optional(),
    limit: z.number().int().min(1).max(100).default(50),
  })
  .refine((v) => !(v.beforeId && v.afterId), {
    message: 'beforeId and afterId cannot be used together',
  })
  .refine((v) => (v.objectType === undefined) === (v.objectId === undefined), {
    message: 'objectType and objectId must be provided together',
  });
export type MessengerMessageListInput = z.infer<typeof zMessengerMessageListInput>;

export const zMessengerMessageSearchInput = z.strictObject({
  q: z.string().trim().min(2).max(100),
  channelId: zId.optional(),
  limit: z.number().int().min(1).max(20).default(8),
});
export type MessengerMessageSearchInput = z.infer<typeof zMessengerMessageSearchInput>;

export const zMessengerReactionToggleInput = z.strictObject({
  messageId: zId,
  emoji: zEmoji,
});
export type MessengerReactionToggleInput = z.infer<typeof zMessengerReactionToggleInput>;

export const zMessengerReadMarkInput = z.strictObject({
  channelId: zId,
  lastReadMessageId: zId.optional(),
});
export type MessengerReadMarkInput = z.infer<typeof zMessengerReadMarkInput>;

export const zMessengerVyReplyRecordInput = z.strictObject({
  channelId: zId,
  parentMessageId: zId.optional(),
  coworkerKey: zMessengerCoworkerKey.optional(),
  approvalId: zId.optional(),
  body: zMessageBody,
  clientIdempotencyKey: zClientIdempotencyKey.optional(),
});
export type MessengerVyReplyRecordInput = z.infer<typeof zMessengerVyReplyRecordInput>;

export const zMessengerVyReplyStatusInput = z.strictObject({
  channelId: zId,
  triggerMessageId: zId,
  coworkerKey: zMessengerCoworkerKey.optional(),
});
export type MessengerVyReplyStatusInput = z.infer<typeof zMessengerVyReplyStatusInput>;

export const zMessengerMentionCandidatesInput = z.strictObject({
  channelId: zId,
  q: z.string().trim().max(80).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type MessengerMentionCandidatesInput = z.infer<typeof zMessengerMentionCandidatesInput>;

export const zMessengerMessageSystemPostInput = z
  .strictObject({
    channelId: zId,
    parentMessageId: zId.optional(),
    body: zMessageBody,
    objectType: zMessengerObjectType.optional(),
    objectId: zId.optional(),
    clientIdempotencyKey: zClientIdempotencyKey.optional(),
  })
  .refine((v) => (v.objectType === undefined) === (v.objectId === undefined), {
    message: 'objectType and objectId must be provided together',
  });
export type MessengerMessageSystemPostInput = z.infer<typeof zMessengerMessageSystemPostInput>;

// Views

export const zMessengerChannelView = z.object({
  id: zId,
  kind: zMessengerChannelKind,
  slug: z.string().nullable(),
  name: z.string(),
  description: z.string(),
  objectType: zMessengerObjectType.nullable(),
  objectId: zId.nullable(),
  isDefault: z.boolean(),
  createdBy: zId.nullable(),
  lastMessageAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  isMember: z.boolean(),
  memberRole: zMessengerChannelMemberRole.nullable(),
  unreadCount: z.number().int().nonnegative(),
  unreadMentionCount: z.number().int().nonnegative().optional(),
  lastReadAt: z.string().nullable().optional(),
});
export type MessengerChannelView = z.infer<typeof zMessengerChannelView>;

export const zMessengerChannelMemberView = z.object({
  id: zId,
  channelId: zId,
  userId: zId,
  role: zMessengerChannelMemberRole,
  muted: z.boolean(),
  addedBy: zId.nullable(),
  joinedAt: z.string(),
});
export type MessengerChannelMemberView = z.infer<typeof zMessengerChannelMemberView>;

export const zMessengerApprovalCardView = z.object({
  id: zId,
  kind: z.string(),
  title: z.string(),
  status: zProposalStatus,
  revision: z.number().int().positive(),
});
export type MessengerApprovalCardView = z.infer<typeof zMessengerApprovalCardView>;

export const zMessengerReactionSummary = z.object({
  emoji: z.string(),
  count: z.number().int().positive(),
  reactedByMe: z.boolean(),
});
export type MessengerReactionSummary = z.infer<typeof zMessengerReactionSummary>;

export const zMessengerAttachmentView = z.object({
  fileId: zId,
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().positive(),
  imageWidth: z.number().int().positive().nullable().optional(),
  imageHeight: z.number().int().positive().nullable().optional(),
});
export type MessengerAttachmentView = z.infer<typeof zMessengerAttachmentView>;

export const zMessengerChannelFileItem = zMessengerAttachmentView.extend({
  messageId: zId,
  parentMessageId: zId.nullable(),
  authorUserId: zId.nullable(),
  createdAt: z.string(),
});
export type MessengerChannelFileItem = z.infer<typeof zMessengerChannelFileItem>;

export const zMessengerAttachmentListResult = z.object({
  items: z.array(zMessengerChannelFileItem),
  hasMore: z.boolean(),
});
export type MessengerAttachmentListResult = z.infer<typeof zMessengerAttachmentListResult>;

export const zMessengerAttachmentUploadCheckInput = z.strictObject({
  channelId: zId,
});

export const zMessengerAttachmentCreateInput = z.strictObject({
  attachmentId: zId,
  channelId: zId,
  filename: z.string().trim().min(1).max(255),
  contentType: z.enum(MESSENGER_ALLOWED_ATTACHMENT_TYPES),
  sizeBytes: z.number().int().min(1).max(MESSENGER_DOC_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().min(1),
  imageWidth: z.number().int().min(1).max(100_000).optional(),
  imageHeight: z.number().int().min(1).max(100_000).optional(),
  storageReservationId: zId.optional(),
});

export const zMessengerAttachmentDeleteDraftInput = z.strictObject({
  channelId: zId,
  fileId: zId,
});

export const zMessengerAttachmentDownloadMetaInput = z.strictObject({
  channelId: zId,
  fileId: zId,
});

export const zMessengerMessageView = z.object({
  id: zId,
  channelId: zId,
  parentMessageId: zId.nullable(),
  senderKind: zMessengerMessageSenderKind,
  authorUserId: zId.nullable(),
  coworkerKey: zMessengerCoworkerKey.nullable().optional(),
  appName: z.string().nullable().optional(),
  appCard: zMessengerAppCard.nullable().optional(),
  body: z.string(),
  mentions: z.array(zId),
  mentionsVy: z.boolean(),
  attachments: z.array(zMessengerAttachmentView).optional(),
  objectType: zMessengerObjectType.nullable(),
  objectId: zId.nullable(),
  approvalId: zId.nullable(),
  approvalCard: zMessengerApprovalCardView.nullable(),
  replyCount: z.number().int().nonnegative(),
  reactions: z.array(zMessengerReactionSummary),
  editedAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MessengerMessageView = z.infer<typeof zMessengerMessageView>;

export const zMessengerVyDispatchView = z.object({
  status: zMessengerVyDispatchStatus,
  replyMessageId: zId.nullable(),
  note: z.string().nullable(),
});
export type MessengerVyDispatchView = z.infer<typeof zMessengerVyDispatchView>;

export const zMessengerCoworkerDispatchView = z.object({
  coworkerKey: zMessengerCoworkerKey,
  displayName: z.string(),
  status: zMessengerVyDispatchStatus,
  replyMessageId: zId.nullable(),
  proposalId: zId.nullable().optional(),
  note: z.string().nullable(),
});
export type MessengerCoworkerDispatchView = z.infer<typeof zMessengerCoworkerDispatchView>;

export const zMessengerMessageSendResult = z.object({
  message: zMessengerMessageView,
  deduplicated: z.boolean(),
  vyDispatch: zMessengerVyDispatchView,
  coworkerDispatches: z.array(zMessengerCoworkerDispatchView).optional(),
});
export type MessengerMessageSendResult = z.infer<typeof zMessengerMessageSendResult>;

export const zMessengerMentionCandidateHuman = z.object({
  userId: zId,
  displayName: z.string().nullable(),
  role: zMessengerChannelMemberRole.nullable(),
});
export type MessengerMentionCandidateHuman = z.infer<typeof zMessengerMentionCandidateHuman>;

export const zMessengerMentionCandidateCoworker = z.object({
  coworkerKey: zMessengerCoworkerKey,
  displayName: z.string(),
  defaultName: z.string(),
  roleTitle: z.string(),
  readiness: zMessengerCoworkerReadiness,
});
export type MessengerMentionCandidateCoworker = z.infer<typeof zMessengerMentionCandidateCoworker>;

export const zMessengerMentionCandidatesResult = z.object({
  humans: z.array(zMessengerMentionCandidateHuman),
  coworkers: z.array(zMessengerMentionCandidateCoworker),
});
export type MessengerMentionCandidatesResult = z.infer<typeof zMessengerMentionCandidatesResult>;

export const zMessengerMessageSystemPostResult = z.object({
  message: zMessengerMessageView,
  deduplicated: z.boolean(),
});
export type MessengerMessageSystemPostResult = z.infer<typeof zMessengerMessageSystemPostResult>;

export const zMessengerMessageChannelRef = z.strictObject({
  messageId: zId,
  channelId: zId,
  parentMessageId: zId.nullable(),
});
export type MessengerMessageChannelRef = z.infer<typeof zMessengerMessageChannelRef>;

export const zMessengerMessageListResult = z.object({
  items: z.array(zMessengerMessageView),
  nextCursor: zId.nullable(),
  hasMore: z.boolean(),
});
export type MessengerMessageListResult = z.infer<typeof zMessengerMessageListResult>;

export const zMessengerMessageSearchHit = z.object({
  messageId: zId,
  channelId: zId,
  channelName: z.string(),
  channelKind: zMessengerChannelKind,
  parentMessageId: zId.nullable(),
  senderKind: zMessengerMessageSenderKind,
  authorUserId: zId.nullable(),
  excerpt: z.string(),
  createdAt: z.string(),
});
export type MessengerMessageSearchHit = z.infer<typeof zMessengerMessageSearchHit>;

export const zMessengerMessageSearchResult = z.object({
  hits: z.array(zMessengerMessageSearchHit),
});
export type MessengerMessageSearchResult = z.infer<typeof zMessengerMessageSearchResult>;

export const zMessengerReactionToggleResult = z.object({
  messageId: zId,
  emoji: z.string(),
  added: z.boolean(),
});
export type MessengerReactionToggleResult = z.infer<typeof zMessengerReactionToggleResult>;

export const zMessengerReadCursorView = z.object({
  channelId: zId,
  userId: zId,
  lastReadMessageId: zId.nullable(),
  lastReadAt: z.string(),
});
export type MessengerReadCursorView = z.infer<typeof zMessengerReadCursorView>;
