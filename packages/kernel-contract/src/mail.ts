// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 1 (#13414, Refs #13355, ADR-0071):
// Strict Zod schemas and DTO types for private & shared mailboxes, members, and sealed credential handoff.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const MAIL_MAILBOX_SCOPES = ['private', 'shared'] as const;
export type MailMailboxScope = (typeof MAIL_MAILBOX_SCOPES)[number];
export const zMailMailboxScope = z.enum(MAIL_MAILBOX_SCOPES);

export const MAIL_MAILBOX_PROVIDERS = ['gmail', 'outlook', 'imap_smtp', 'hosted_jmap', 'sandbox'] as const;
export type MailMailboxProvider = (typeof MAIL_MAILBOX_PROVIDERS)[number];
export const zMailMailboxProvider = z.enum(MAIL_MAILBOX_PROVIDERS);

export const MAIL_MAILBOX_STATUSES = ['active', 'paused', 'needs_reauth', 'disconnecting', 'disconnected', 'suspended'] as const;
export type MailMailboxStatus = (typeof MAIL_MAILBOX_STATUSES)[number];
export const zMailMailboxStatus = z.enum(MAIL_MAILBOX_STATUSES);

export const MAIL_MEMBER_ROLES = ['manager', 'sender', 'viewer'] as const;
export type MailMemberRole = (typeof MAIL_MEMBER_ROLES)[number];
export const zMailMemberRole = z.enum(MAIL_MEMBER_ROLES);

export const MAIL_FOLDER_KINDS = ['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash', 'custom'] as const;
export type MailFolderKind = (typeof MAIL_FOLDER_KINDS)[number];
export const zMailFolderKind = z.enum(MAIL_FOLDER_KINDS);

export const MAIL_MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;
export type MailMessageDirection = (typeof MAIL_MESSAGE_DIRECTIONS)[number];
export const zMailMessageDirection = z.enum(MAIL_MESSAGE_DIRECTIONS);

export const MAIL_MESSAGE_STATUSES = ['received', 'draft', 'queued', 'sending', 'sent', 'ambiguous', 'failed'] as const;
export type MailMessageStatus = (typeof MAIL_MESSAGE_STATUSES)[number];
export const zMailMessageStatus = z.enum(MAIL_MESSAGE_STATUSES);

export const MAIL_DRAFT_VISIBILITIES = ['author_only', 'shared'] as const;
export type MailDraftVisibility = (typeof MAIL_DRAFT_VISIBILITIES)[number];
export const zMailDraftVisibility = z.enum(MAIL_DRAFT_VISIBILITIES);

export const MAIL_THREAD_LINK_TARGET_KINDS = ['messenger_message', 'task', 'crm_party', 'crm_deal', 'finance_document'] as const;
export type MailThreadLinkTargetKind = (typeof MAIL_THREAD_LINK_TARGET_KINDS)[number];
export const zMailThreadLinkTargetKind = z.enum(MAIL_THREAD_LINK_TARGET_KINDS);

export const MAIL_CALLER_ROLES = ['owner', 'manager', 'sender', 'viewer', 'org_admin'] as const;
export type MailCallerRole = (typeof MAIL_CALLER_ROLES)[number];
export const zMailCallerRole = z.enum(MAIL_CALLER_ROLES);

const KEY_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export const zMailSealedCredentialInput = z.strictObject({
  keyId: z.string().regex(KEY_ID_RE),
  envelope: z.string().min(1).max(90_000).regex(BASE64_RE),
  tokenExpiresAt: z.iso.datetime().nullable().optional(),
});
export type MailSealedCredentialInput = z.infer<typeof zMailSealedCredentialInput>;

const zMailConnectFields = z.strictObject({
  mailboxId: zId.optional(),
  provider: zMailMailboxProvider,
  emailAddress: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(200),
  signatureMarkdown: z.string().max(4000).optional(),
  autoAiTriageEnabled: z.boolean().optional(),
  imapHost: z.string().trim().min(1).max(255).nullable().optional(),
  imapPort: z.literal(993).nullable().optional(),
  smtpHost: z.string().trim().min(1).max(255).nullable().optional(),
  smtpPort: z.union([z.literal(465), z.literal(587)]).nullable().optional(),
  credential: zMailSealedCredentialInput.nullable().optional(),
});

function validateConnectTransport(v: z.infer<typeof zMailConnectFields>, ctx: z.RefinementCtx): void {
  const hasImapHost = v.imapHost != null;
  const hasImapPort = v.imapPort != null;
  const hasSmtpHost = v.smtpHost != null;
  const hasSmtpPort = v.smtpPort != null;
  if (hasImapHost !== hasImapPort) {
    ctx.addIssue({ code: 'custom', message: 'imapHost and imapPort must be set together' });
  }
  if (hasSmtpHost !== hasSmtpPort) {
    ctx.addIssue({ code: 'custom', message: 'smtpHost and smtpPort must be set together' });
  }
  if (v.provider === 'imap_smtp') {
    if (!hasImapHost || !hasSmtpHost) {
      ctx.addIssue({ code: 'custom', message: 'imap_smtp requires imapHost, imapPort, smtpHost, and smtpPort' });
    }
    if (!v.credential) {
      ctx.addIssue({ code: 'custom', message: 'imap_smtp requires a sealed credential envelope' });
    }
  } else {
    if (hasImapHost || hasSmtpHost) {
      ctx.addIssue({ code: 'custom', message: 'imap/smtp host and port are only valid for imap_smtp' });
    }
    if (v.provider !== 'sandbox' && !v.credential) {
      ctx.addIssue({ code: 'custom', message: 'Live mailbox providers require a sealed credential envelope' });
    }
  }
  if ((v.credential != null || v.provider !== 'sandbox') && v.mailboxId == null) {
    ctx.addIssue({ code: 'custom', message: 'mailboxId must be pre-allocated when sealing mailbox credentials' });
  }
}

export const zMailMailboxConnectInput = zMailConnectFields.superRefine(validateConnectTransport);
export type MailMailboxConnectInput = z.infer<typeof zMailMailboxConnectInput>;

export const zMailMailboxConnectSharedInput = zMailConnectFields.superRefine(validateConnectTransport);
export type MailMailboxConnectSharedInput = z.infer<typeof zMailMailboxConnectSharedInput>;

export const zMailMailboxDisconnectInput = z.strictObject({
  mailboxId: zId,
});
export type MailMailboxDisconnectInput = z.infer<typeof zMailMailboxDisconnectInput>;

export const zMailMailboxFinishDisconnectInput = z.strictObject({
  mailboxId: zId,
});
export type MailMailboxFinishDisconnectInput = z.infer<typeof zMailMailboxFinishDisconnectInput>;

export const zMailMailboxRevokeForMemberInput = z.strictObject({
  userId: zId,
});
export type MailMailboxRevokeForMemberInput = z.infer<typeof zMailMailboxRevokeForMemberInput>;

export const zMailMailboxMemberSetInput = z.strictObject({
  mailboxId: zId,
  userId: zId,
  role: zMailMemberRole,
});
export type MailMailboxMemberSetInput = z.infer<typeof zMailMailboxMemberSetInput>;

export const zMailMailboxMemberRemoveInput = z.strictObject({
  mailboxId: zId,
  userId: zId,
});
export type MailMailboxMemberRemoveInput = z.infer<typeof zMailMailboxMemberRemoveInput>;

export const zMailMailboxListInput = z.strictObject({
  scope: zMailMailboxScope.optional(),
  includeDisconnected: z.boolean().default(false),
});
export type MailMailboxListInput = z.infer<typeof zMailMailboxListInput>;

export const zMailMailboxGetInput = z.strictObject({
  mailboxId: zId,
});
export type MailMailboxGetInput = z.infer<typeof zMailMailboxGetInput>;

export const zMailMailboxMembersInput = z.strictObject({
  mailboxId: zId,
});
export type MailMailboxMembersInput = z.infer<typeof zMailMailboxMembersInput>;

export const zMailMailboxWorkerContextInput = z.strictObject({
  mailboxId: zId,
  purpose: z.enum(['sync', 'revoke']),
});
export type MailMailboxWorkerContextInput = z.infer<typeof zMailMailboxWorkerContextInput>;

export const zMailMailboxView = z.strictObject({
  id: zId,
  scope: zMailMailboxScope,
  ownerUserId: zId.nullable(),
  provider: zMailMailboxProvider,
  emailAddress: z.string(),
  displayName: z.string(),
  signatureMarkdown: z.string(),
  status: zMailMailboxStatus,
  lastSyncedAt: z.iso.datetime().nullable(),
  autoAiTriageEnabled: z.boolean(),
  imapHost: z.string().nullable(),
  imapPort: z.number().int().nullable(),
  smtpHost: z.string().nullable(),
  smtpPort: z.number().int().nullable(),
  callerRole: zMailCallerRole,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type MailMailboxView = z.infer<typeof zMailMailboxView>;

export const zMailMailboxMemberView = z.strictObject({
  id: zId,
  mailboxId: zId,
  userId: zId,
  role: zMailMemberRole,
  addedBy: zId,
  name: z.string().nullable(),
  email: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type MailMailboxMemberView = z.infer<typeof zMailMailboxMemberView>;

export const zMailMailboxDisconnectResult = z.strictObject({
  mailboxId: zId,
  status: z.enum(['disconnecting', 'disconnected']),
});
export type MailMailboxDisconnectResult = z.infer<typeof zMailMailboxDisconnectResult>;

export const zMailMailboxWorkerContextView = z.strictObject({
  mailboxId: zId,
  scope: zMailMailboxScope,
  ownerUserId: zId.nullable(),
  provider: zMailMailboxProvider,
  emailAddress: z.string(),
  status: zMailMailboxStatus,
  syncCursor: z.string().nullable(),
  lastSyncedAt: z.iso.datetime().nullable(),
  imapHost: z.string().nullable(),
  imapPort: z.number().int().nullable(),
  smtpHost: z.string().nullable(),
  smtpPort: z.number().int().nullable(),
  credential: z
    .strictObject({
      keyId: z.string(),
      envelope: z.string(),
      tokenExpiresAt: z.iso.datetime().nullable(),
    })
    .nullable(),
});
export type MailMailboxWorkerContextView = z.infer<typeof zMailMailboxWorkerContextView>;

// ============================================================================
// Slice 2b (#13487): Folders, threads, messages, drafts, send, preview & sync
// ============================================================================

const SHA256_RE = /^[0-9a-f]{64}$/;
const MAIL_STORAGE_KEY_RE = /^mail\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{64}$/i;

export const zMailAddress = z.strictObject({
  email: z.string().trim().min(3).max(254),
  name: z.string().trim().max(200).nullable().optional(),
});
export type MailAddress = z.infer<typeof zMailAddress>;

export const zMailFolderListInput = z.strictObject({
  mailboxId: zId,
});
export type MailFolderListInput = z.infer<typeof zMailFolderListInput>;

export const zMailFolderView = z.strictObject({
  id: zId,
  mailboxId: zId,
  kind: zMailFolderKind,
  name: z.string(),
  providerFolderId: z.string(),
  unreadCount: z.number().int().nonnegative(),
  sortOrder: z.number().int(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type MailFolderView = z.infer<typeof zMailFolderView>;

export const MAIL_VIRTUAL_FOLDERS = ['inbox', 'sent', 'drafts', 'starred', 'archive', 'trash', 'spam'] as const;
export type MailVirtualFolder = (typeof MAIL_VIRTUAL_FOLDERS)[number];
export const zMailVirtualFolder = z.enum(MAIL_VIRTUAL_FOLDERS);

export const zMailThreadCursor = z.strictObject({
  lastMessageAt: z.iso.datetime(),
  id: zId,
});
export type MailThreadCursor = z.infer<typeof zMailThreadCursor>;

export const zMailThreadListInput = z.strictObject({
  mailboxId: zId.optional(),
  folder: zMailVirtualFolder.optional(),
  folderId: zId.optional(),
  unreadOnly: z.boolean().optional(),
  flaggedOnly: z.boolean().optional(),
  search: z.string().trim().max(200).optional(),
  cursor: zMailThreadCursor.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type MailThreadListInput = z.infer<typeof zMailThreadListInput>;

export const zMailThreadSummaryView = z.strictObject({
  id: zId,
  mailboxId: zId,
  providerThreadId: z.string(),
  subject: z.string(),
  snippet: z.string(),
  participants: z.array(zMailAddress),
  lastMessageAt: z.iso.datetime(),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  isFlagged: z.boolean(),
  isImportant: z.boolean(),
  hasAttachments: z.boolean(),
  hasInvoiceCandidate: z.boolean(),
  labels: z.array(z.string()),
  privateDraftAuthorUserId: zId.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type MailThreadSummaryView = z.infer<typeof zMailThreadSummaryView>;

export const zMailThreadListResult = z.strictObject({
  items: z.array(zMailThreadSummaryView),
  nextCursor: zMailThreadCursor.nullable(),
});
export type MailThreadListResult = z.infer<typeof zMailThreadListResult>;

export const zMailAttachmentView = z.strictObject({
  id: zId,
  mailboxId: zId,
  messageId: zId,
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(SHA256_RE),
  storageKey: z.string().regex(MAIL_STORAGE_KEY_RE),
  isInline: z.boolean(),
  contentId: z.string().nullable(),
  invoiceCandidate: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type MailAttachmentView = z.infer<typeof zMailAttachmentView>;

export const zMailMessageView = z.strictObject({
  id: zId,
  mailboxId: zId,
  threadId: zId,
  folderId: zId,
  providerMessageId: z.string().nullable(),
  rfcMessageId: z.string().nullable(),
  inReplyTo: z.string().nullable(),
  referencesIds: z.array(z.string()),
  direction: zMailMessageDirection,
  status: zMailMessageStatus,
  draftAuthorUserId: zId.nullable(),
  draftVisibility: zMailDraftVisibility,
  draftVersion: z.number().int().min(1),
  draftContentHash: z.string().regex(SHA256_RE).nullable(),
  fromAddress: z.string(),
  fromName: z.string().nullable(),
  toAddresses: z.array(zMailAddress),
  ccAddresses: z.array(zMailAddress),
  bccAddresses: z.array(zMailAddress),
  subject: z.string(),
  bodyText: z.string(),
  hasSanitizedHtml: z.boolean(),
  hasRemoteImages: z.boolean(),
  isRead: z.boolean(),
  sendAttempt: z.number().int().nonnegative(),
  sentAt: z.iso.datetime().nullable(),
  tainted: z.boolean(),
  errorCode: z.string().nullable(),
  attachments: z.array(zMailAttachmentView),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type MailMessageView = z.infer<typeof zMailMessageView>;

export const zMailThreadGetInput = z.strictObject({
  threadId: zId,
});
export type MailThreadGetInput = z.infer<typeof zMailThreadGetInput>;

export const zMailThreadDetailView = z.strictObject({
  thread: zMailThreadSummaryView,
  messages: z.array(zMailMessageView),
});
export type MailThreadDetailView = z.infer<typeof zMailThreadDetailView>;

export const zMailThreadMarkReadInput = z.strictObject({
  threadId: zId,
  read: z.boolean(),
});
export type MailThreadMarkReadInput = z.infer<typeof zMailThreadMarkReadInput>;

export const zMailThreadSetFlaggedInput = z.strictObject({
  threadId: zId,
  flagged: z.boolean(),
});
export type MailThreadSetFlaggedInput = z.infer<typeof zMailThreadSetFlaggedInput>;

export const zMailThreadMoveInput = z.strictObject({
  threadId: zId,
  targetFolderKind: z.enum(['inbox', 'archive', 'trash', 'spam']).optional(),
  targetFolderId: zId.optional(),
}).superRefine((v, ctx) => {
  if (!v.targetFolderKind && !v.targetFolderId) {
    ctx.addIssue({ code: 'custom', message: 'Either targetFolderKind or targetFolderId is required' });
  }
  if (v.targetFolderKind && v.targetFolderId) {
    ctx.addIssue({ code: 'custom', message: 'Specify either targetFolderKind or targetFolderId, not both' });
  }
});
export type MailThreadMoveInput = z.infer<typeof zMailThreadMoveInput>;

export const zMailDraftAttachmentInput = z.strictObject({
  filename: z.string().trim().min(1).max(512),
  contentType: z.string().trim().min(1).max(255),
  sizeBytes: z.number().int().min(0).max(25 * 1024 * 1024),
  sha256: z.string().regex(SHA256_RE),
  storageKey: z.string().regex(MAIL_STORAGE_KEY_RE),
  isInline: z.boolean().optional(),
  contentId: z.string().max(255).nullable().optional(),
});
export type MailDraftAttachmentInput = z.infer<typeof zMailDraftAttachmentInput>;

export const zMailDraftSaveInput = z.strictObject({
  mailboxId: zId,
  messageId: zId.optional(),
  threadId: zId.optional(),
  toAddresses: z.array(zMailAddress).max(100).default([]),
  ccAddresses: z.array(zMailAddress).max(100).default([]),
  bccAddresses: z.array(zMailAddress).max(100).default([]),
  subject: z.string().max(1000).default(''),
  bodyText: z.string().max(200_000).default(''),
  sanitizedHtmlKey: z.string().regex(MAIL_STORAGE_KEY_RE).nullable().optional(),
  hasRemoteImages: z.boolean().optional(),
  inReplyTo: z.string().max(512).nullable().optional(),
  referencesIds: z.array(z.string().max(512)).max(100).optional(),
  draftVisibility: zMailDraftVisibility.optional(),
  expectedDraftVersion: z.number().int().min(1).optional(),
  attachments: z.array(zMailDraftAttachmentInput).max(20).optional(),
});
export type MailDraftSaveInput = z.infer<typeof zMailDraftSaveInput>;

export const zMailDraftSaveResult = z.strictObject({
  message: zMailMessageView,
  threadId: zId,
  draftVersion: z.number().int().min(1),
  draftContentHash: z.string().regex(SHA256_RE),
  draftVisibility: zMailDraftVisibility,
});
export type MailDraftSaveResult = z.infer<typeof zMailDraftSaveResult>;

export const zMailMessageSendInput = z.strictObject({
  messageId: zId,
  expectedDraftVersion: z.number().int().min(1),
  expectedContentHash: z.string().regex(SHA256_RE),
});
export type MailMessageSendInput = z.infer<typeof zMailMessageSendInput>;

export const zMailMessageSendResult = z.strictObject({
  messageId: zId,
  threadId: zId,
  status: z.enum(['queued', 'sending', 'sent', 'ambiguous', 'failed']),
  externalCallKey: z.string(),
  rfcMessageId: z.string(),
  sendAttempt: z.number().int().min(1),
});
export type MailMessageSendResult = z.infer<typeof zMailMessageSendResult>;

export const zMailMessageResendAmbiguousInput = z.strictObject({
  messageId: zId,
  expectedSendAttempt: z.number().int().min(1),
});
export type MailMessageResendAmbiguousInput = z.infer<typeof zMailMessageResendAmbiguousInput>;

export const zMailMessagePreviewTicketInput = z.strictObject({
  messageId: zId,
  allowRemoteImages: z.boolean().default(false),
});
export type MailMessagePreviewTicketInput = z.infer<typeof zMailMessagePreviewTicketInput>;

export const zMailMessagePreviewTicketResult = z.strictObject({
  previewUrl: z.string(),
  expiresInSeconds: z.number().int().min(1).max(600),
});
export type MailMessagePreviewTicketResult = z.infer<typeof zMailMessagePreviewTicketResult>;

export const zMailMessagePreviewSourceInput = z.strictObject({
  messageId: zId,
});
export type MailMessagePreviewSourceInput = z.infer<typeof zMailMessagePreviewSourceInput>;

export const zMailMessagePreviewSourceView = z.strictObject({
  messageId: zId,
  mailboxId: zId,
  sanitizedHtmlKey: z.string().regex(MAIL_STORAGE_KEY_RE).nullable(),
  bodyText: z.string(),
  hasRemoteImages: z.boolean(),
});
export type MailMessagePreviewSourceView = z.infer<typeof zMailMessagePreviewSourceView>;

export const zMailMailboxSyncNowInput = z.strictObject({
  mailboxId: zId,
});
export type MailMailboxSyncNowInput = z.infer<typeof zMailMailboxSyncNowInput>;

// ============================================================================
// Worker / System Commands (internal sync & outbound send state transitions)
// ============================================================================

export const zMailMessageBeginSendInput = z.strictObject({
  messageId: zId,
});
export type MailMessageBeginSendInput = z.infer<typeof zMailMessageBeginSendInput>;

export const zMailMessageBeginSendResult = z.strictObject({
  action: z.enum(['send', 'reconcile_only', 'noop']),
  messageId: zId,
  mailboxId: zId.nullable(),
  threadId: zId.nullable(),
  providerThreadId: z.string().nullable(),
  externalCallKey: z.string().nullable(),
  sendAttempt: z.number().int().nonnegative(),
  rfcMessageId: z.string().nullable(),
  inReplyTo: z.string().nullable(),
  referencesIds: z.array(z.string()),
  fromAddress: z.string().nullable(),
  fromName: z.string().nullable(),
  toAddresses: z.array(zMailAddress),
  ccAddresses: z.array(zMailAddress),
  bccAddresses: z.array(zMailAddress),
  subject: z.string(),
  bodyText: z.string(),
  sanitizedHtmlKey: z.string().nullable(),
  attachments: z.array(zMailAttachmentView),
});
export type MailMessageBeginSendResult = z.infer<typeof zMailMessageBeginSendResult>;

export const zMailMessageRecordSendInput = z.strictObject({
  messageId: zId,
  externalCallKey: z.string().min(1).max(256),
  outcome: z.enum(['sent', 'ambiguous', 'failed']),
  providerMessageId: z.string().min(1).max(256).nullable().optional(),
  providerThreadId: z.string().min(1).max(256).nullable().optional(),
  errorCode: z.string().min(1).max(128).nullable().optional(),
  sentAt: z.iso.datetime().nullable().optional(),
});
export type MailMessageRecordSendInput = z.infer<typeof zMailMessageRecordSendInput>;

export const zMailSyncFolderItem = z.strictObject({
  providerFolderId: z.string().min(1).max(256),
  name: z.string().min(1).max(200),
  kind: zMailFolderKind,
  sortOrder: z.number().int(),
  imapUidvalidity: z.number().int().nullable().optional(),
  imapUidnext: z.number().int().nullable().optional(),
  imapHighestmodseq: z.string().max(64).nullable().optional(),
  uidvalidityReset: z.boolean().optional(),
});

export const zMailSyncAttachmentItem = z.strictObject({
  filename: z.string().min(1).max(512),
  contentType: z.string().min(1).max(255),
  sizeBytes: z.number().int().min(0),
  sha256: z.string().regex(SHA256_RE),
  storageKey: z.string().regex(MAIL_STORAGE_KEY_RE),
  isInline: z.boolean().default(false),
  contentId: z.string().max(255).nullable().optional(),
  invoiceCandidate: z.boolean().default(false),
});

export const zMailSyncMessageItem = z.strictObject({
  providerMessageId: z.string().min(1).max(256),
  providerThreadId: z.string().min(1).max(256),
  providerFolderIds: z.array(z.string().min(1).max(256)).min(1).max(20),
  providerUid: z.number().int().nullable().optional(),
  rfcMessageId: z.string().max(512).nullable().optional(),
  inReplyTo: z.string().max(512).nullable().optional(),
  referencesIds: z.array(z.string().max(512)).max(100).default([]),
  direction: zMailMessageDirection,
  fromAddress: z.string().min(1).max(254),
  fromName: z.string().max(200).nullable().optional(),
  toAddresses: z.array(zMailAddress).max(200).default([]),
  ccAddresses: z.array(zMailAddress).max(200).default([]),
  bccAddresses: z.array(zMailAddress).max(200).default([]),
  subject: z.string().max(1000).default(''),
  bodyText: z.string().max(200_000).default(''),
  sanitizedHtmlKey: z.string().regex(MAIL_STORAGE_KEY_RE).nullable().optional(),
  hasRemoteImages: z.boolean().default(false),
  isRead: z.boolean().default(false),
  isFlagged: z.boolean().default(false),
  labels: z.array(z.string().max(128)).max(50).default([]),
  sentAt: z.iso.datetime().nullable().optional(),
  attachments: z.array(zMailSyncAttachmentItem).max(50).default([]),
});

export const zMailSyncFlagUpdateItem = z.strictObject({
  providerMessageId: z.string().min(1).max(256).optional(),
  providerUid: z.number().int().optional(),
  providerFolderId: z.string().min(1).max(256).optional(),
  isRead: z.boolean().optional(),
  isFlagged: z.boolean().optional(),
  labels: z.array(z.string().max(128)).max(50).optional(),
  providerFolderIds: z.array(z.string().min(1).max(256)).max(20).optional(),
});

export const zMailSyncApplyInput = z.strictObject({
  mailboxId: zId,
  folders: z.array(zMailSyncFolderItem).max(500).default([]),
  messages: z.array(zMailSyncMessageItem).max(100).default([]),
  deletedProviderMessageIds: z.array(z.string().min(1).max(256)).max(500).default([]),
  deletedProviderUids: z
    .array(z.strictObject({ providerFolderId: z.string().min(1).max(256), uid: z.number().int() }))
    .max(500)
    .default([]),
  flagUpdates: z.array(zMailSyncFlagUpdateItem).max(500).default([]),
  nextCursor: z.string().max(65536).nullable().optional(),
  mailboxStatus: z.enum(['active', 'needs_reauth']).optional(),
  refreshedCredential: zMailSealedCredentialInput.optional(),
});
export type MailSyncApplyInput = z.infer<typeof zMailSyncApplyInput>;

export const zMailSyncImapStateInput = z.strictObject({
  mailboxId: zId,
});
export type MailSyncImapStateInput = z.infer<typeof zMailSyncImapStateInput>;

export const zMailSyncImapStateView = z.strictObject({
  folders: z.array(
    z.strictObject({
      folderId: zId,
      providerFolderId: z.string(),
      kind: zMailFolderKind,
      imapUidvalidity: z.number().int().nullable(),
      imapUidnext: z.number().int().nullable(),
      imapHighestmodseq: z.string().nullable(),
      knownUids: z.array(z.number().int()),
    }),
  ),
});
export type MailSyncImapStateView = z.infer<typeof zMailSyncImapStateView>;

// ============================================================================
// Slice 3b (#13558): Connect flows (Sandbox, IMAP/SMTP, OAuth) & Attachments
// ============================================================================

export const MAIL_OAUTH_PROVIDERS = ['gmail', 'outlook'] as const;
export type MailOAuthProvider = (typeof MAIL_OAUTH_PROVIDERS)[number];
export const zMailOAuthProvider = z.enum(MAIL_OAUTH_PROVIDERS);

export const zMailProviderStatusView = z.strictObject({
  gmailConfigured: z.boolean(),
  outlookConfigured: z.boolean(),
  imapSmtpEnabled: z.boolean(),
  sandboxAvailable: z.boolean(),
});
export type MailProviderStatusView = z.infer<typeof zMailProviderStatusView>;

export const zMailConnectSandboxInput = z.strictObject({
  scope: zMailMailboxScope.default('private'),
  emailAddress: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(200),
  signatureMarkdown: z.string().max(4000).optional(),
  autoAiTriageEnabled: z.boolean().optional(),
  seedDemoThread: z.boolean().default(true),
});
export type MailConnectSandboxInput = z.infer<typeof zMailConnectSandboxInput>;

export const zMailConnectImapInput = z.strictObject({
  scope: zMailMailboxScope.default('private'),
  emailAddress: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(200),
  imapHost: z.string().trim().min(1).max(255),
  imapPort: z.literal(993).default(993),
  smtpHost: z.string().trim().min(1).max(255),
  smtpPort: z.union([z.literal(465), z.literal(587)]).default(587),
  username: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(1024),
  signatureMarkdown: z.string().max(4000).optional(),
  autoAiTriageEnabled: z.boolean().optional(),
});
export type MailConnectImapInput = z.infer<typeof zMailConnectImapInput>;

export const zMailStartOAuthInput = z.strictObject({
  provider: zMailOAuthProvider,
  scope: zMailMailboxScope.default('private'),
});
export type MailStartOAuthInput = z.infer<typeof zMailStartOAuthInput>;

export const zMailStartOAuthResult = z.strictObject({
  authorizeUrl: z.string(),
  state: z.string(),
});
export type MailStartOAuthResult = z.infer<typeof zMailStartOAuthResult>;

export const zMailFinishOAuthInput = z.strictObject({
  provider: zMailOAuthProvider,
  scope: zMailMailboxScope.default('private'),
  state: z.string().min(16).max(512),
  code: z.string().min(1).max(4096),
});
export type MailFinishOAuthInput = z.infer<typeof zMailFinishOAuthInput>;

export const MAIL_RPC_ATTACHMENT_MAX_BYTES = 700 * 1024;

export const zMailDraftAttachInput = z.strictObject({
  mailboxId: zId,
  messageId: zId,
  filename: z.string().trim().min(1).max(512),
  contentType: z.string().trim().min(1).max(255),
  sizeBytes: z.number().int().min(1).max(25 * 1024 * 1024),
  sha256: z.string().regex(SHA256_RE),
  storageKey: z.string().regex(MAIL_STORAGE_KEY_RE),
  expectedDraftVersion: z.number().int().min(1).optional(),
});
export type MailDraftAttachInput = z.infer<typeof zMailDraftAttachInput>;

export const zMailDraftAttachResult = z.strictObject({
  attachment: zMailAttachmentView,
  draftVersion: z.number().int().min(1),
  draftContentHash: z.string().regex(SHA256_RE),
});
export type MailDraftAttachResult = z.infer<typeof zMailDraftAttachResult>;

export const zMailAttachmentUploadInput = z.strictObject({
  mailboxId: zId,
  messageId: zId,
  filename: z.string().trim().min(1).max(512),
  contentType: z.string().trim().min(1).max(255),
  contentBase64: z.string().min(1).max(1_000_000).regex(BASE64_RE),
  expectedDraftVersion: z.number().int().min(1).optional(),
});
export type MailAttachmentUploadInput = z.infer<typeof zMailAttachmentUploadInput>;

export const zMailAttachmentListInput = z.strictObject({
  mailboxId: zId,
  search: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type MailAttachmentListInput = z.infer<typeof zMailAttachmentListInput>;

export const zMailAttachmentFinderItem = z.strictObject({
  id: zId,
  mailboxId: zId,
  messageId: zId,
  threadId: zId,
  threadSubject: z.string(),
  fromAddress: z.string(),
  fromName: z.string().nullable(),
  sentAt: z.iso.datetime().nullable(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(SHA256_RE),
  invoiceCandidate: z.boolean(),
  financeFileId: zId.nullable(),
  createdAt: z.iso.datetime(),
});
export type MailAttachmentFinderItem = z.infer<typeof zMailAttachmentFinderItem>;

export const zMailAttachmentGetInput = z.strictObject({
  attachmentId: zId,
});
export type MailAttachmentGetInput = z.infer<typeof zMailAttachmentGetInput>;

export const zMailAttachmentDownloadResult = z.strictObject({
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  contentBase64: z.string(),
});
export type MailAttachmentDownloadResult = z.infer<typeof zMailAttachmentDownloadResult>;
