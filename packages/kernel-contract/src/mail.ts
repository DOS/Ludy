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

/** Changes the settings of a connected mailbox; a field left out keeps its value. An empty signature removes it. */
export const zMailMailboxUpdateInput = z
  .strictObject({
    mailboxId: zId,
    displayName: z.string().trim().min(1).max(200).optional(),
    signatureMarkdown: z.string().max(4000).optional(),
    autoAiTriageEnabled: z.boolean().optional(),
  })
  .refine(
    (v) => v.displayName !== undefined || v.signatureMarkdown !== undefined || v.autoAiTriageEnabled !== undefined,
    { message: 'at least one setting is required' },
  );
export type MailMailboxUpdateInput = z.infer<typeof zMailMailboxUpdateInput>;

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

/** `all_mail` is every folder but Spam and Trash, for a search over the whole mailbox (#13965). */
export const MAIL_VIRTUAL_FOLDERS = ['inbox', 'sent', 'drafts', 'starred', 'archive', 'trash', 'spam', 'all_mail'] as const;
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
  importantOnly: z.boolean().optional(),
  attachmentsOnly: z.boolean().optional(),
  sender: z.string().trim().max(200).optional(),
  search: z.string().trim().max(200).optional(),
  cursor: zMailThreadCursor.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type MailThreadListInput = z.infer<typeof zMailThreadListInput>;

export const zMailAiActionItem = z.strictObject({
  title: z.string().min(1).max(160),
  dueDate: z.string().nullable(),
  ownerHint: z.string().max(80).nullable(),
});
export type MailAiActionItem = z.infer<typeof zMailAiActionItem>;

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
  /** The folders the caller can see the thread in. Set only in an `all_mail` list. */
  folderIds: z.array(zId).optional(),
  aiSummary: z.string().nullable().optional(),
  aiCategory: z.string().nullable().optional(),
  aiActionItems: z.array(zMailAiActionItem).optional(),
  aiTainted: z.boolean().optional(),
  aiUpdatedAt: z.iso.datetime().nullable().optional(),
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
  financeFileId: zId.nullable().optional(),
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
  /** Where the sender asks answers to go (Reply-To, #13785). Empty: answer the sender. */
  replyToAddresses: z.array(zMailAddress).optional(),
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

/**
 * Who an answer to an email goes to (#13785), for the composer and for the reply Vy drafts:
 * - a received email: its Reply-To addresses, else the sender;
 * - an email this mailbox sent: the people it was sent to, else its Reply-To.
 * A website form often mails the mailbox from its own address: received, its Reply-To still comes first.
 * The mailbox's own address never gets the answer. `to` is empty when nobody else is known.
 */
export function resolveMailReplyRecipients(input: {
  direction: MailMessageDirection;
  from: MailAddress;
  to: readonly MailAddress[];
  cc: readonly MailAddress[];
  replyTo: readonly MailAddress[];
  selfEmail: string;
  replyAll: boolean;
}): { to: MailAddress[]; cc: MailAddress[] } {
  const self = input.selfEmail.trim().toLowerCase();
  const seen = new Set<string>(['redacted@erased.invalid']);
  if (self) seen.add(self);
  const take = (list: readonly MailAddress[]): MailAddress[] => {
    const out: MailAddress[] = [];
    for (const entry of list) {
      const email = entry.email.trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      out.push({ email, name: entry.name ?? null });
    }
    return out;
  };

  const order = input.direction === 'outbound' ? [input.to, input.replyTo] : [input.replyTo, [input.from], input.to];
  let to: MailAddress[] = [];
  for (const list of order) if (to.length === 0) to = take(list);
  return { to, cc: input.replyAll ? take([...input.to, ...input.cc]) : [] };
}

export const zMailThreadGetInput = z.strictObject({
  threadId: zId,
});
export type MailThreadGetInput = z.infer<typeof zMailThreadGetInput>;

export const zMailThreadDetailView = z.strictObject({
  thread: zMailThreadSummaryView,
  messages: z.array(zMailMessageView),
  /** Folder memberships from ludy_mail.thread_folder so deep-linked reader actions reflect the real folder (#13694). */
  folderIds: z.array(zId).optional(),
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

export const zMailThreadSetImportantInput = z.strictObject({
  threadId: zId,
  important: z.boolean(),
});
export type MailThreadSetImportantInput = z.infer<typeof zMailThreadSetImportantInput>;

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

/** Removes one saved draft. An email that was queued, sent or refused is not a draft any more. */
export const zMailDraftDiscardInput = z.strictObject({
  messageId: zId,
  expectedDraftVersion: z.number().int().min(1),
});
export type MailDraftDiscardInput = z.infer<typeof zMailDraftDiscardInput>;

export const zMailDraftDiscardResult = z.strictObject({
  messageId: zId,
  threadId: zId,
  /** True when the caller has nothing left to read in the conversation: it held only this draft. */
  threadEmptied: z.boolean(),
  /** True when the caller can still read another message kept in Drafts there, so the conversation stays listed. */
  stillInDrafts: z.boolean(),
});
export type MailDraftDiscardResult = z.infer<typeof zMailDraftDiscardResult>;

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

/**
 * The attachment types the reader may leave out of the file list when a row says is_inline. Rows synced before #13671 say so
 * for any part sent with Content-Disposition: inline, PDFs included. Same list as mailInlineImageType in extract-contract.
 */
export const MAIL_INLINE_PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/pjpeg', 'image/gif', 'image/webp'] as const;

/** How many parts of one message a preview looks at; the MIME parser keeps at most 50 per message. */
export const MAIL_PREVIEW_PARTS_MAX = 50;

/** Maximum attachment IDs reclassified per mail.attachment.reclassify_inline command call (#14231). */
export const MAIL_INLINE_RECLASSIFY_MAX_IDS = 200;

export const zMailInlineImageReclassifyInput = z.strictObject({
  mailboxId: zId,
  messageId: zId,
  expectedSanitizedHtmlKey: z.string().regex(MAIL_STORAGE_KEY_RE).nullable(),
  attachmentIds: z.array(zId).min(1).max(MAIL_INLINE_RECLASSIFY_MAX_IDS),
});
export type MailInlineImageReclassifyInput = z.infer<typeof zMailInlineImageReclassifyInput>;

export const zMailInlineImageReclassifyResult = z.strictObject({
  updatedCount: z.number().int().nonnegative(),
  threadId: zId.nullable(),
});
export type MailInlineImageReclassifyResult = z.infer<typeof zMailInlineImageReclassifyResult>;

/** A stored part of the message that its HTML may show by Content-ID (#13671). */
export const zMailPreviewPart = z.strictObject({
  contentId: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(SHA256_RE),
  storageKey: z.string().regex(MAIL_STORAGE_KEY_RE),
});
export type MailPreviewPart = z.infer<typeof zMailPreviewPart>;

export const zMailMessagePreviewSourceView = z.strictObject({
  messageId: zId,
  mailboxId: zId,
  sanitizedHtmlKey: z.string().regex(MAIL_STORAGE_KEY_RE).nullable(),
  bodyText: z.string(),
  hasRemoteImages: z.boolean(),
  parts: z.array(zMailPreviewPart).max(MAIL_PREVIEW_PARTS_MAX),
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
  deltaLink: z.string().max(8192).nullable().optional(),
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

/** The sender chooses this list, so only a few of its addresses are kept: it becomes the recipients of an answer. */
export const MAIL_REPLY_TO_MAX = 20;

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
  replyToAddresses: z.array(zMailAddress).max(MAIL_REPLY_TO_MAX).default([]),
  subject: z.string().max(1000).default(''),
  bodyText: z.string().max(200_000).default(''),
  sanitizedHtmlKey: z.string().regex(MAIL_STORAGE_KEY_RE).nullable().optional(),
  hasRemoteImages: z.boolean().default(false),
  isRead: z.boolean().default(false),
  isFlagged: z.boolean().default(false),
  /** The provider marks this email important (Gmail's IMPORTANT label). */
  isImportant: z.boolean().default(false),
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
  removedProviderFolderIds: z.array(z.string().min(1).max(256)).max(50).optional(),
});

export const zMailSyncApplyInput = z.strictObject({
  mailboxId: zId,
  folders: z.array(zMailSyncFolderItem).max(500).default([]),
  messages: z.array(zMailSyncMessageItem).max(100).default([]),
  deletedProviderMessageIds: z.array(z.string().min(1).max(256)).max(500).default([]),
  /** Full list of provider message IDs the sync saw removed across all flushes of this batch, so earlier flushes reconcile moved Outlook messages in place (#13850). */
  pendingDeletedProviderMessageIds: z.array(z.string().min(1).max(256)).max(500).default([]),
  deletedProviderUids: z
    .array(z.strictObject({ providerFolderId: z.string().min(1).max(256), uid: z.number().int() }))
    .max(500)
    .default([]),
  /** Full list of UIDs the sync saw missing across all flushes of this folder, so earlier flushes never treat a replacement copy as a duplicate (#13943). */
  pendingDeletedProviderUids: z
    .array(z.strictObject({ providerFolderId: z.string().min(1).max(256), uid: z.number().int() }))
    .max(500)
    .default([]),
  flagUpdates: z.array(zMailSyncFlagUpdateItem).max(500).default([]),
  clearedDeltaFolderIds: z.array(z.string().min(1).max(256)).max(500).default([]),
  /** When true together with a non-empty presentProviderFolderIds list, custom folders absent from that complete listing are pruned (#13850). */
  pruneMissingCustomFolders: z.boolean().optional(),
  presentProviderFolderIds: z.array(z.string().min(1).max(256)).max(500).default([]),
  expectedSyncCursor: z.string().max(65536).nullable().optional(),
  expectedLastSyncedAt: z.iso.datetime().nullable().optional(),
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
      name: z.string().optional(),
      sortOrder: z.number().int().optional(),
      imapUidvalidity: z.number().int().nullable(),
      imapUidnext: z.number().int().nullable(),
      imapHighestmodseq: z.string().nullable(),
      knownUids: z.array(z.number().int()),
    }),
  ),
});
export type MailSyncImapStateView = z.infer<typeof zMailSyncImapStateView>;

export const zMailSyncOutlookStateInput = z.strictObject({
  mailboxId: zId,
});
export type MailSyncOutlookStateInput = z.infer<typeof zMailSyncOutlookStateInput>;

export const zMailSyncOutlookStateView = z.strictObject({
  syncCursor: z.string().max(65536).nullable(),
  lastSyncedAt: z.iso.datetime().nullable(),
  folders: z.array(
    z.strictObject({
      providerFolderId: z.string(),
      deltaLink: z.string().max(8192),
    }),
  ),
});
export type MailSyncOutlookStateView = z.infer<typeof zMailSyncOutlookStateView>;

export const zMailSyncWritebackPendingInput = z.strictObject({
  mailboxId: zId,
  limit: z.number().int().min(1).max(100).optional(),
});
export type MailSyncWritebackPendingInput = z.infer<typeof zMailSyncWritebackPendingInput>;

export const zMailSyncWritebackMessageItem = z.strictObject({
  messageId: zId,
  folderId: zId,
  folderKind: zMailFolderKind,
  providerFolderId: z.string().min(1).max(256),
  providerMessageId: z.string().min(1).max(256).nullable(),
  providerUid: z.number().int().positive().nullable(),
  expectedUidvalidity: z.number().int().nullable().optional(),
  rfcMessageId: z.string().max(512).nullable().optional(),
  eligibleForMove: z.boolean().default(true),
  eligibleForRead: z.boolean().default(true),
  duplicateUids: z
    .array(
      z.strictObject({
        providerFolderId: z.string().min(1).max(256),
        uid: z.number().int().positive(),
        expectedUidvalidity: z.number().int().nullable().optional(),
      }),
    )
    .max(20)
    .default([]),
});
export type MailSyncWritebackMessageItem = z.infer<typeof zMailSyncWritebackMessageItem>;

export const zMailSyncWritebackItem = z.strictObject({
  threadId: zId,
  writebackGen: z.number().int().min(0).default(0),
  claimedLeaseUntil: z.iso.datetime().nullable().optional(),
  providerThreadId: z.string().min(1).max(256),
  pendingMoveFolderId: zId.nullable(),
  pendingMoveGen: z.number().int().positive().nullable(),
  targetFolderKind: zMailFolderKind.nullable(),
  targetProviderFolderId: z.string().min(1).max(256).nullable(),
  targetFolderMissing: z.boolean(),
  removeProviderFolderIds: z.array(z.string().min(1).max(256)).max(50).default([]),
  pendingRead: z.boolean().nullable(),
  pendingReadGen: z.number().int().positive().nullable(),
  pendingFlag: z.boolean().nullable(),
  pendingFlagGen: z.number().int().positive().nullable(),
  attempts: z.number().int().min(0),
  hasMoreMessages: z.boolean().default(false),
  nextMessageCursor: z
    .strictObject({
      createdAt: z.iso.datetime(),
      id: zId,
    })
    .nullable()
    .default(null),
  hasPriorUnlocatedMove: z.boolean().optional(),
  messages: z.array(zMailSyncWritebackMessageItem).max(500),
});
export type MailSyncWritebackItem = z.infer<typeof zMailSyncWritebackItem>;

export const zMailSyncWritebackPendingView = z.strictObject({
  items: z.array(zMailSyncWritebackItem).max(100),
});
export type MailSyncWritebackPendingView = z.infer<typeof zMailSyncWritebackPendingView>;

export const zMailSyncWritebackMovedMessage = z.strictObject({
  messageId: zId,
  providerMessageId: z.string().min(1).max(256).optional(),
  providerUid: z.number().int().positive().nullable().optional(),
});
export type MailSyncWritebackMovedMessage = z.infer<typeof zMailSyncWritebackMovedMessage>;

export const zMailSyncWritebackAckInput = z.strictObject({
  mailboxId: zId,
  threadId: zId,
  appliedMoveGen: z.number().int().positive().nullable().optional(),
  movedFolderId: zId.nullable().optional(),
  movedMessages: z.array(zMailSyncWritebackMovedMessage).max(500).default([]),
  appliedReadGen: z.number().int().positive().nullable().optional(),
  appliedFlagGen: z.number().int().positive().nullable().optional(),
  expectedWritebackGen: z.number().int().min(0).nullable().optional(),
  claimedLeaseUntil: z.iso.datetime().nullable().optional(),
  nextMessageCursor: z
    .strictObject({
      createdAt: z.iso.datetime(),
      id: zId,
    })
    .nullable()
    .optional(),
  unlocatedMoveGen: z.number().int().positive().nullable().optional(),
  refreshedCredential: zMailSealedCredentialInput.optional(),
});
export type MailSyncWritebackAckInput = z.infer<typeof zMailSyncWritebackAckInput>;

export const zMailSyncWritebackAckResult = z.strictObject({
  mailboxId: zId,
  threadId: zId,
  clearedMove: z.boolean(),
  clearedRead: z.boolean(),
  clearedFlag: z.boolean(),
  updatedMessages: z.number().int().min(0),
});
export type MailSyncWritebackAckResult = z.infer<typeof zMailSyncWritebackAckResult>;

export const zMailSyncWritebackFailInput = z.strictObject({
  mailboxId: zId,
  threadId: zId,
  errorCode: z.string().min(1).max(128),
  permanent: z.boolean().optional(),
  appliedMoveGen: z.number().int().positive().nullable().optional(),
  appliedReadGen: z.number().int().positive().nullable().optional(),
  appliedFlagGen: z.number().int().positive().nullable().optional(),
  expectedWritebackGen: z.number().int().min(0).nullable().optional(),
  claimedLeaseUntil: z.iso.datetime().nullable().optional(),
  nextMessageCursor: z
    .strictObject({
      createdAt: z.iso.datetime(),
      id: zId,
    })
    .nullable()
    .optional(),
  refreshedCredential: zMailSealedCredentialInput.optional(),
});
export type MailSyncWritebackFailInput = z.infer<typeof zMailSyncWritebackFailInput>;

export const zMailSyncWritebackFailResult = z.strictObject({
  mailboxId: zId,
  threadId: zId,
  attempts: z.number().int().min(0),
  gaveUp: z.boolean(),
  nextAttemptAt: z.iso.datetime().nullable(),
});
export type MailSyncWritebackFailResult = z.infer<typeof zMailSyncWritebackFailResult>;

// ============================================================================
// Slice 4b (#13559): Vy AI wiring & 4 cross-app superpowers (Chat, Task, CRM, Finance)
// ============================================================================

export const MAIL_AI_LANGUAGES = ['vi', 'en'] as const;
export type MailAiRpcLanguage = (typeof MAIL_AI_LANGUAGES)[number];

export const MAIL_AI_REPLY_TONES = ['professional', 'friendly', 'concise', 'formal'] as const;
export type MailAiRpcReplyTone = (typeof MAIL_AI_REPLY_TONES)[number];

export const MAIL_AI_TRIAGE_PRIORITIES = ['urgent', 'action_needed', 'fyi', 'newsletter'] as const;
export type MailAiRpcTriagePriority = (typeof MAIL_AI_TRIAGE_PRIORITIES)[number];

export const MAIL_AI_TRIAGE_CATEGORIES = [
  'customer',
  'supplier',
  'invoice',
  'internal',
  'newsletter',
  'other',
] as const;
export type MailAiRpcTriageCategory = (typeof MAIL_AI_TRIAGE_CATEGORIES)[number];

export const MAIL_AI_TRIAGE_INTENTS = [
  'inquiry',
  'quote_request',
  'invoice_payment',
  'order_support',
  'scheduling',
  'approval_request',
  'status_update',
  'marketing_newsletter',
  'other',
] as const;
export type MailAiRpcTriageIntent = (typeof MAIL_AI_TRIAGE_INTENTS)[number];

export const MAIL_AI_STATES = [
  'used',
  'fallback_ai_off',
  'fallback_paused',
  'fallback_budget',
  'fallback_refused',
  'fallback_error',
  'fallback_busy',
] as const;
export type MailAiState = (typeof MAIL_AI_STATES)[number];

export const zMailAiMessageInputView = z.strictObject({
  direction: zMailMessageDirection,
  sentAtIso: z.string(),
  from: zMailAddress,
  to: z.array(zMailAddress),
  cc: z.array(zMailAddress),
  subject: z.string(),
  bodyText: z.string(),
  attachments: z.array(
    z.strictObject({
      filename: z.string(),
      contentType: z.string(),
      sizeBytes: z.number().int().nonnegative(),
    }),
  ),
});
export type MailAiMessageInputView = z.infer<typeof zMailAiMessageInputView>;

export const zMailAiCheckStatusInput = z.strictObject({
  agentId: zId.nullable().optional(),
});
export type MailAiCheckStatusInput = z.infer<typeof zMailAiCheckStatusInput>;

export const zMailAiUserStatusInput = z.strictObject({});
export type MailAiUserStatusInput = z.infer<typeof zMailAiUserStatusInput>;

export const zMailAiIdempotencyReplayInput = z.strictObject({
  command: z.enum(['mail.ai.summarize_thread', 'mail.ai.draft_reply']),
  idempotencyKey: z.string().min(1).max(200),
  requestFingerprint: z.string().min(1).max(128),
});
export type MailAiIdempotencyReplayInput = z.infer<typeof zMailAiIdempotencyReplayInput>;

export const zMailAiTriageMetaInput = z.strictObject({
  mailboxId: zId,
  threadId: zId,
  agentId: zId.nullable().optional(),
});
export type MailAiTriageMetaInput = z.infer<typeof zMailAiTriageMetaInput>;

export const MAIL_AI_TRIAGE_SKIP_REASONS = [
  'not_found',
  'mailbox_inactive',
  'auto_triage_disabled',
  'spam_or_trash',
  'no_messages',
  'vy_not_allowed',
] as const;

export const zMailAiTriageMetaView = z.strictObject({
  eligible: z.boolean(),
  skipReason: z.enum(MAIL_AI_TRIAGE_SKIP_REASONS).nullable(),
  mailboxId: zId,
  threadId: zId,
  mailboxScope: zMailMailboxScope.nullable(),
  ownerUserId: zId.nullable(),
  aiStopped: z.boolean(),
});
export type MailAiTriageMetaView = z.infer<typeof zMailAiTriageMetaView>;

export const zMailAiTriageSourceInput = z.strictObject({
  mailboxId: zId,
  threadId: zId,
});
export type MailAiTriageSourceInput = z.infer<typeof zMailAiTriageSourceInput>;

export const zMailAiTriageCandidateLinkView = z.strictObject({
  kind: z.enum(['crm_contact', 'crm_deal', 'teamwork_task', 'finance_invoice']),
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
});

export const zMailAiTriageSourceView = z.strictObject({
  eligible: z.boolean(),
  skipReason: z.enum(MAIL_AI_TRIAGE_SKIP_REASONS).nullable(),
  mailboxId: zId,
  threadId: zId,
  mailboxScope: zMailMailboxScope.nullable(),
  ownerUserId: zId.nullable(),
  aiStopped: z.boolean(),
  threadSubject: z.string(),
  sourceDigest: z.string().regex(SHA256_RE).optional(),
  messages: z.array(zMailAiMessageInputView),
  candidateLinks: z.array(zMailAiTriageCandidateLinkView),
});
export type MailAiTriageSourceView = z.infer<typeof zMailAiTriageSourceView>;

export const zMailAiUserStatusView = z.strictObject({
  vyAllowed: z.boolean(),
  aiStopped: z.boolean(),
  memberVyAgentId: zId.nullable(),
});
export type MailAiUserStatusView = z.infer<typeof zMailAiUserStatusView>;

export const zMailAiTriageApplyInput = z.strictObject({
  mailboxId: zId,
  threadId: zId,
  priority: z.enum(MAIL_AI_TRIAGE_PRIORITIES),
  category: z.enum(MAIL_AI_TRIAGE_CATEGORIES),
  intent: z.enum(MAIL_AI_TRIAGE_INTENTS),
  reason: z.string().max(240),
  actionItems: z.array(zMailAiActionItem).max(5),
  invoiceAttachmentNames: z.array(z.string().max(160)).max(20),
  mode: z.enum(['ai', 'deterministic']),
  agentId: zId.nullable().optional(),
  sourceDigest: z.string().regex(SHA256_RE).optional(),
});
export type MailAiTriageApplyInput = z.infer<typeof zMailAiTriageApplyInput>;

export const zMailAiSummarizeThreadInput = z.strictObject({
  threadId: zId,
  language: z.enum(MAIL_AI_LANGUAGES).optional(),
  persist: z.boolean().default(true),
});
export type MailAiSummarizeThreadInput = z.infer<typeof zMailAiSummarizeThreadInput>;

export const zMailAiSummarySourceView = z.strictObject({
  threadId: zId,
  mailboxId: zId,
  mailboxScope: zMailMailboxScope,
  threadSubject: z.string(),
  canWriteThread: z.boolean(),
  vyAllowed: z.boolean(),
  aiStopped: z.boolean(),
  memberVyAgentId: zId.nullable(),
  sourceDigest: z.string().regex(SHA256_RE).optional(),
  messages: z.array(zMailAiMessageInputView),
});
export type MailAiSummarySourceView = z.infer<typeof zMailAiSummarySourceView>;

export const zMailAiSummaryPersistInput = z.strictObject({
  threadId: zId,
  summary: z.string().min(1).max(2000),
  bullets: z.array(z.string().max(400)).max(20).optional(),
  keyDecisions: z.array(z.string().max(400)).max(20).optional(),
  openQuestions: z.array(z.string().max(400)).max(20).optional(),
  nextSteps: z.array(z.string().max(400)).max(20).optional(),
  source: z.enum(['ai', 'deterministic']),
  aiState: z.enum(MAIL_AI_STATES),
  requestFingerprint: z.string().min(1).max(128).optional(),
  sourceDigest: z.string().regex(SHA256_RE).optional(),
});
export type MailAiSummaryPersistInput = z.infer<typeof zMailAiSummaryPersistInput>;

export const zMailAiSummarizeThreadResult = z.strictObject({
  threadId: zId,
  summary: z.string(),
  bullets: z.array(z.string()),
  keyDecisions: z.array(z.string()),
  openQuestions: z.array(z.string()),
  nextSteps: z.array(z.string()),
  aiState: z.enum(MAIL_AI_STATES),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
  persisted: z.boolean(),
});
export type MailAiSummarizeThreadResult = z.infer<typeof zMailAiSummarizeThreadResult>;

export const zMailAiDraftReplyInput = z.strictObject({
  threadId: zId,
  language: z.enum(MAIL_AI_LANGUAGES).optional(),
  tone: z.enum(MAIL_AI_REPLY_TONES).optional(),
  replyAll: z.boolean().default(false),
  userGuidance: z.string().max(500).nullable().optional(),
});
export type MailAiDraftReplyInput = z.infer<typeof zMailAiDraftReplyInput>;

export const zMailAiDraftReplySourceView = z.strictObject({
  threadId: zId,
  mailboxId: zId,
  mailboxScope: zMailMailboxScope,
  mailboxEmailAddress: z.string(),
  senderDisplayName: z.string(),
  orgName: z.string(),
  signatureText: z.string(),
  threadSubject: z.string(),
  sourceMessageId: zId.nullable(),
  vyAllowed: z.boolean(),
  aiStopped: z.boolean(),
  memberVyAgentId: zId.nullable(),
  sourceDigest: z.string().regex(SHA256_RE).optional(),
  messages: z.array(zMailAiMessageInputView),
});
export type MailAiDraftReplySourceView = z.infer<typeof zMailAiDraftReplySourceView>;

export const zMailAiDraftReplySaveInput = z.strictObject({
  threadId: zId,
  subject: z.string().min(1).max(1000),
  bodyText: z.string().min(1).max(200_000),
  replyAll: z.boolean().default(false),
  sourceMessageId: zId.nullable().optional(),
  sourceDigest: z.string().regex(SHA256_RE).optional(),
  source: z.enum(['ai', 'deterministic']),
  aiState: z.enum(MAIL_AI_STATES),
  cautionNote: z.string().max(240).nullable().optional(),
  requestFingerprint: z.string().min(1).max(128).optional(),
});
export type MailAiDraftReplySaveInput = z.infer<typeof zMailAiDraftReplySaveInput>;

export const zMailAiDraftReplyResult = z.strictObject({
  draft: zMailDraftSaveResult,
  cautionNote: z.string().nullable(),
  aiState: z.enum(MAIL_AI_STATES),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  draftVisibility: z.literal('author_only'),
  humanApprovalRequired: z.literal(true),
});
export type MailAiDraftReplyResult = z.infer<typeof zMailAiDraftReplyResult>;

export const zMailThreadLinkView = z.strictObject({
  id: zId,
  mailboxId: zId,
  threadId: zId,
  targetKind: zMailThreadLinkTargetKind,
  targetId: zId,
  channelId: zId.nullable().optional(),
  parentMessageId: zId.nullable().optional(),
  createdBy: zId,
  createdAt: z.iso.datetime(),
});
export type MailThreadLinkView = z.infer<typeof zMailThreadLinkView>;

export const zMailThreadLinksListInput = z.strictObject({
  threadId: zId,
});
export type MailThreadLinksListInput = z.infer<typeof zMailThreadLinksListInput>;

export const zMailCrossAppForwardToChatInput = z.strictObject({
  threadId: zId,
  channelId: zId,
  parentMessageId: zId.optional(),
  note: z.string().trim().max(2000).optional(),
});
export type MailCrossAppForwardToChatInput = z.infer<typeof zMailCrossAppForwardToChatInput>;

export const zMailCrossAppForwardToChatResult = z.strictObject({
  threadId: zId,
  channelId: zId,
  messageId: zId,
  link: zMailThreadLinkView,
});
export type MailCrossAppForwardToChatResult = z.infer<typeof zMailCrossAppForwardToChatResult>;

export const zMailCrossAppCreateTaskInput = z.strictObject({
  threadId: zId,
  projectId: zId.optional(),
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().max(8000).optional(),
  assigneePositionId: zId.nullable().optional(),
  due: z.iso.datetime().optional(),
  priority: z.enum(['none', 'low', 'medium', 'high', 'urgent']).optional(),
});
export type MailCrossAppCreateTaskInput = z.infer<typeof zMailCrossAppCreateTaskInput>;

export const zMailCrossAppCreateTaskResult = z.strictObject({
  threadId: zId,
  taskId: zId,
  projectId: zId.nullable(),
  link: zMailThreadLinkView,
});
export type MailCrossAppCreateTaskResult = z.infer<typeof zMailCrossAppCreateTaskResult>;

export const zMailCrossAppCrmMatchesInput = z.strictObject({
  threadId: zId,
});
export type MailCrossAppCrmMatchesInput = z.infer<typeof zMailCrossAppCrmMatchesInput>;

export const zMailCrossAppCrmMatchDeal = z.strictObject({
  id: zId,
  title: z.string(),
  stageName: z.string(),
  status: z.string(),
});
export type MailCrossAppCrmMatchDeal = z.infer<typeof zMailCrossAppCrmMatchDeal>;

export const zMailCrossAppCrmMatchParty = z.strictObject({
  partyId: zId,
  name: z.string(),
  kind: z.string(),
  email: z.string(),
  // Names of matched employees when this company was listed only through them (#13960).
  matchedViaContactNames: z.array(z.string()).optional(),
  openDeals: z.array(zMailCrossAppCrmMatchDeal),
});
export type MailCrossAppCrmMatchParty = z.infer<typeof zMailCrossAppCrmMatchParty>;

export const zMailCrossAppCrmMatchesResult = z.strictObject({
  threadId: zId,
  crmEnabled: z.boolean(),
  matches: z.array(zMailCrossAppCrmMatchParty),
  existingLinks: z.array(zMailThreadLinkView),
});
export type MailCrossAppCrmMatchesResult = z.infer<typeof zMailCrossAppCrmMatchesResult>;

export const zMailCrossAppLinkCrmInput = z.strictObject({
  threadId: zId,
  targetKind: z.enum(['crm_party', 'crm_deal']),
  targetId: zId,
  logActivity: z.boolean().default(true),
});
export type MailCrossAppLinkCrmInput = z.infer<typeof zMailCrossAppLinkCrmInput>;

export const zMailCrossAppLinkCrmResult = z.strictObject({
  threadId: zId,
  targetKind: z.enum(['crm_party', 'crm_deal']),
  targetId: zId,
  partyId: zId,
  dealId: zId.nullable(),
  alreadyLinked: z.boolean(),
  activityId: zId.nullable(),
  link: zMailThreadLinkView,
});
export type MailCrossAppLinkCrmResult = z.infer<typeof zMailCrossAppLinkCrmResult>;

export const zMailCrossAppAttachmentForFinanceInput = z.strictObject({
  attachmentId: zId,
});
export type MailCrossAppAttachmentForFinanceInput = z.infer<typeof zMailCrossAppAttachmentForFinanceInput>;

export const zMailCrossAppAttachmentForFinanceView = z.strictObject({
  attachmentId: zId,
  mailboxId: zId,
  threadId: zId,
  messageId: zId,
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(SHA256_RE),
  storageKey: z.string().regex(MAIL_STORAGE_KEY_RE),
  financeFileId: zId.nullable(),
  existingFileGeneration: z.string().nullable().optional(),
  existingLink: zMailThreadLinkView.nullable().optional(),
});
export type MailCrossAppAttachmentForFinanceView = z.infer<typeof zMailCrossAppAttachmentForFinanceView>;

export const zMailCrossAppSendAttachmentToFinanceRpcInput = z.strictObject({
  attachmentId: zId,
  legalEntityId: zId.optional(),
});
export type MailCrossAppSendAttachmentToFinanceRpcInput = z.infer<
  typeof zMailCrossAppSendAttachmentToFinanceRpcInput
>;

export const zMailCrossAppSendAttachmentToFinanceCommandInput = z.strictObject({
  attachmentId: zId,
  storageKey: z.string().min(1).max(256),
  sha256: z.string().regex(SHA256_RE),
  generation: z.string().min(1).max(256),
  legalEntityId: zId.optional(),
});
export type MailCrossAppSendAttachmentToFinanceCommandInput = z.infer<
  typeof zMailCrossAppSendAttachmentToFinanceCommandInput
>;

export const zMailCrossAppSendAttachmentToFinanceResult = z.strictObject({
  attachmentId: zId,
  threadId: zId,
  fileId: zId,
  alreadySent: z.boolean(),
  duplicate: z.boolean(),
  tainted: z.literal(true),
  link: zMailThreadLinkView,
});
export type MailCrossAppSendAttachmentToFinanceResult = z.infer<typeof zMailCrossAppSendAttachmentToFinanceResult>;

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
  username: z.string().trim().min(1).max(254).optional(),
  password: z.string().min(1).max(1024),
  signatureMarkdown: z.string().max(4000).optional(),
  autoAiTriageEnabled: z.boolean().optional(),
});
export type MailConnectImapInput = z.infer<typeof zMailConnectImapInput>;

export const zMailMailboxReconnectCredentialContextInput = z.strictObject({
  mailboxId: zId,
});
export type MailMailboxReconnectCredentialContextInput = z.infer<typeof zMailMailboxReconnectCredentialContextInput>;

export const zMailMailboxReconnectCredentialContextView = z.strictObject({
  keyId: z.string().regex(KEY_ID_RE),
  envelope: z.string().min(1).max(90_000).regex(BASE64_RE),
});
export type MailMailboxReconnectCredentialContextView = z.infer<typeof zMailMailboxReconnectCredentialContextView>;

export const zMailStartOAuthInput = z.strictObject({
  provider: zMailOAuthProvider,
  scope: zMailMailboxScope.default('private'),
  mailboxId: zId.optional(),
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

// The RPC body is capped at 1 MB. The app uploads through POST /api/mail/drafts/:messageId/attachments (#14033); this
// procedure stays for app tabs opened before that.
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

/** Largest file, and largest total of all files, one email can carry (docs/plan/ludy-mail.md 4.3). */
export const MAIL_ATTACHMENTS_MAX_BYTES = 25 * 1024 * 1024;
export const MAIL_ATTACHMENTS_MAX_COUNT = 20;

export const zMailDraftAttachCheckInput = z.strictObject({
  messageId: zId,
  expectedDraftVersion: z.number().int().min(1).optional(),
});
export type MailDraftAttachCheckInput = z.infer<typeof zMailDraftAttachCheckInput>;

/** The draft can take one more file, of at most `remainingBytes`. */
export const zMailDraftAttachCheckResult = z.strictObject({
  mailboxId: zId,
  remainingBytes: z.number().int().min(1).max(MAIL_ATTACHMENTS_MAX_BYTES),
});
export type MailDraftAttachCheckResult = z.infer<typeof zMailDraftAttachCheckResult>;

export const zMailAttachmentUploadInput = z.strictObject({
  mailboxId: zId,
  messageId: zId,
  filename: z.string().trim().min(1).max(512),
  contentType: z.string().trim().min(1).max(255),
  contentBase64: z.string().min(1).max(1_000_000).regex(BASE64_RE),
  expectedDraftVersion: z.number().int().min(1).optional(),
});
export type MailAttachmentUploadInput = z.infer<typeof zMailAttachmentUploadInput>;

/** The last file of a page: `at` is its `sentAt`, or its `createdAt` when it has none. */
export const zMailAttachmentCursor = z.strictObject({
  at: z.iso.datetime(),
  id: zId,
});
export type MailAttachmentCursor = z.infer<typeof zMailAttachmentCursor>;

export const zMailAttachmentListInput = z.strictObject({
  mailboxId: zId,
  search: z.string().trim().max(200).optional(),
  cursor: zMailAttachmentCursor.optional(),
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
