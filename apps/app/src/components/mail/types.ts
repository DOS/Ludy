// SPDX-License-Identifier: AGPL-3.0-only
// View-model contracts for Ludy Mail 3-pane webmail UI components (docs/plan/ludy-mail.md sections 3, 4, 6, 7).

export type MailProvider = 'gmail' | 'outlook' | 'imap_smtp' | 'hosted_jmap' | 'sandbox';

export type MailScope = 'private' | 'shared';

export type MailAccountStatus = 'active' | 'paused' | 'needs_reauth' | 'disconnected' | 'suspended';

export type MailFolderKind = 'inbox' | 'sent' | 'drafts' | 'archive' | 'spam' | 'trash' | 'custom';

export type MailMemberRole = 'manager' | 'sender' | 'viewer';

export type MailMessageStatus = 'received' | 'draft' | 'queued' | 'sending' | 'sent' | 'ambiguous' | 'failed';

export type MailDraftVisibility = 'author_only' | 'shared';

export type MailAiCategory = 'customer' | 'supplier' | 'invoice' | 'internal' | 'newsletter' | 'other';

export interface MailAiSummaryDetail {
  threadId: string;
  summary: string;
  bullets: string[];
  keyDecisions: string[];
  openQuestions: string[];
  nextSteps: string[];
  aiState: string;
  source: 'ai' | 'deterministic';
  persisted: boolean;
}

export type MailQuickFilter = 'all' | 'unread' | 'flagged' | 'important' | 'attachments';

export type MailComposerMode = 'new' | 'reply' | 'reply_all' | 'forward';

export type MailMobilePane = 'folders' | 'list' | 'reader' | 'compose';

export interface MailAddress {
  address: string;
  name?: string | null | undefined;
}

export interface MailAccountView {
  id: string;
  emailAddress: string;
  displayName: string;
  provider: MailProvider;
  scope: MailScope;
  status: MailAccountStatus;
  role: MailMemberRole;
  unreadCount: number;
  lastSyncedAt?: string | null | undefined;
  signatureMarkdown?: string | null | undefined;
}

export interface MailFolderView {
  id: string;
  mailboxId: string;
  kind: MailFolderKind;
  name: string;
  unreadCount: number;
  sortOrder: number;
}

export interface MailAiActionItem {
  id: string;
  title: string;
  dueHint?: string | null | undefined;
  assigneeHint?: string | null | undefined;
}

export interface MailThreadSummaryView {
  id: string;
  mailboxId: string;
  subject: string;
  snippet: string;
  participants: MailAddress[];
  lastMessageAt: string;
  messageCount: number;
  unreadCount: number;
  isFlagged: boolean;
  isImportant: boolean;
  hasAttachments: boolean;
  hasInvoiceCandidate: boolean;
  labels: string[];
  aiCategory?: MailAiCategory | null | undefined;
  aiSummary?: string | null | undefined;
  aiActionItems?: MailAiActionItem[] | undefined;
  aiTainted?: boolean | undefined;
  /** The folders the thread is in. A list has them only for a search over the whole mailbox. */
  folderIds?: string[] | undefined;
}

export interface MailAttachmentView {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  isInline?: boolean | undefined;
  invoiceCandidate?: boolean | undefined;
  financeFileId?: string | null | undefined;
  downloadUrl?: string | null | undefined;
  /** Stored-file reference, so a forward can attach the same file without uploading it again. */
  sha256?: string | undefined;
  storageKey?: string | undefined;
}

export interface MailMessageView {
  id: string;
  threadId: string;
  mailboxId: string;
  direction: 'inbound' | 'outbound';
  status: MailMessageStatus;
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  bcc?: MailAddress[] | undefined;
  /** Where the sender asks answers to go; empty or missing means the sender. */
  replyTo?: MailAddress[] | undefined;
  subject: string;
  sentAt: string;
  rfcMessageId?: string | null | undefined;
  inReplyTo?: string | null | undefined;
  referencesIds?: string[] | undefined;
  bodyText: string;
  htmlPreviewUrl?: string | null | undefined;
  htmlPreviewWithImagesUrl?: string | null | undefined;
  hasRemoteImages: boolean;
  attachments: MailAttachmentView[];
  tainted?: boolean | undefined;
  errorCode?: string | null | undefined;
  sendAttempt?: number | undefined;
}

export interface MailAiReplyDraftProposal {
  id: string;
  mode?: MailComposerMode | undefined;
  replyToMessageId?: string | null | undefined;
  to?: string[] | undefined;
  cc?: string[] | undefined;
  bcc?: string[] | undefined;
  subject?: string | undefined;
  bodyText: string;
  attachments?: MailComposerAttachment[] | undefined;
  draftVersion: number;
  draftContentHash: string;
  visibility: MailDraftVisibility;
  tainted: true;
}

export interface MailThreadDetailView extends MailThreadSummaryView {
  messages: MailMessageView[];
  aiReplyDraft?: MailAiReplyDraftProposal | null | undefined;
}

export interface MailSignatureOption {
  id: string;
  label: string;
  markdown: string;
}

export interface MailComposerAttachment {
  id: string;
  filename: string;
  sizeBytes: number;
  contentType: string;
  sha256?: string | undefined;
  storageKey?: string | undefined;
}

export interface MailDraftConflict {
  code: 'DRAFT_CONFLICT';
  message?: string | undefined;
  latestVersion?: number | undefined;
  updatedByName?: string | null | undefined;
}

export interface MailComposerDraft {
  draftId?: string | null | undefined;
  threadId?: string | null | undefined;
  mode: MailComposerMode;
  replyToMessageId?: string | null | undefined;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyText: string;
  attachments: MailComposerAttachment[];
  signatureId: string | null;
  /** The original a reply answers, kept apart from `bodyText` and added below the signature when it is sent. */
  quotedText?: string | null | undefined;
  /** The person chose to leave the original out. */
  quoteOmitted?: boolean | undefined;
  draftVersion: number;
  draftContentHash: string;
  visibility: MailDraftVisibility;
  /** What the server holds; `visibility` is what the person asked for. Undefined until first saved (private). */
  confirmedVisibility?: MailDraftVisibility | undefined;
  /** Who wrote a saved draft. Undefined for one started here, null for one synced from the provider. */
  authorUserId?: string | null | undefined;
  tainted?: boolean | undefined;
  cautionNote?: string | null | undefined;
  resetNonce?: number | undefined;
}

export interface MailComposerSendPayload {
  draftId?: string | null | undefined;
  mode: MailComposerMode;
  replyToMessageId?: string | null | undefined;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyText: string;
  attachments: MailComposerAttachment[];
  signatureId: string | null;
  /** The original a reply answers, kept apart from `bodyText` and added below the signature when it is sent. */
  quotedText?: string | null | undefined;
  expectedDraftVersion: number;
  expectedContentHash: string;
}

export interface MailSyncStatus {
  state: 'idle' | 'syncing' | 'synced' | 'error';
  message?: string | null | undefined;
  updatedAt?: string | null | undefined;
}
