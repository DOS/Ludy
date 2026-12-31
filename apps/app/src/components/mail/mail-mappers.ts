// SPDX-License-Identifier: AGPL-3.0-only
// Pure mappers between @ludy/kernel-contract mail DTOs and Slice 3a MailWorkspace UI models (#13558).
import type {
  MailAddress as ContractMailAddress,
  MailAiDraftReplyResult,
  MailAttachmentCursor,
  MailAttachmentFinderItem,
  MailAttachmentView as ContractMailAttachmentView,
  MailCallerRole,
  MailFolderView as ContractMailFolderView,
  MailMailboxView,
  MailMessageView as ContractMailMessageView,
  MailThreadListInput,
  MailThreadDetailView as ContractMailThreadDetailView,
  MailThreadSummaryView as ContractMailThreadSummaryView,
} from '@ludy/kernel-contract';
import { formatMailAddress, isSafePreviewUrl } from './mail-utils.ts';
import type {
  MailAccountStatus,
  MailAccountView,
  MailAddress,
  MailAiActionItem,
  MailAiCategory,
  MailAiReplyDraftProposal,
  MailAttachmentView,
  MailComposerAttachment,
  MailComposerDraft,
  MailDraftConflict,
  MailFolderKind,
  MailFolderView,
  MailMemberRole,
  MailMessageView,
  MailQuickFilter,
  MailSignatureOption,
  MailThreadDetailView,
  MailThreadSummaryView,
} from './types.ts';

/** Where the attachment finder goes on after a page; a page that is not full is the last one. */
export function nextAttachmentCursor(
  page: readonly Pick<MailAttachmentFinderItem, 'id' | 'sentAt' | 'createdAt'>[],
  pageSize: number,
): MailAttachmentCursor | undefined {
  const last = page.at(-1);
  return last && page.length >= pageSize ? { at: last.sentAt ?? last.createdAt, id: last.id } : undefined;
}

const VALID_AI_CATEGORIES: ReadonlySet<string> = new Set<MailAiCategory>([
  'customer',
  'supplier',
  'invoice',
  'internal',
  'newsletter',
  'other',
]);

function normalizeAiCategory(raw: string | null | undefined): MailAiCategory | null {
  if (!raw) return null;
  return VALID_AI_CATEGORIES.has(raw) ? (raw as MailAiCategory) : null;
}

export function mapCallerRoleToMemberRole(role: MailCallerRole): MailMemberRole {
  if (role === 'viewer') return 'viewer';
  if (role === 'sender') return 'sender';
  return 'manager';
}

export function mapMailboxStatusToUi(status: MailMailboxView['status']): MailAccountStatus {
  return status === 'disconnecting' ? 'disconnected' : status;
}

export function mapMailboxToUi(
  mailbox: MailMailboxView,
  unreadCount = 0,
): MailAccountView {
  return {
    id: mailbox.id,
    emailAddress: mailbox.emailAddress,
    displayName: mailbox.displayName,
    provider: mailbox.provider,
    scope: mailbox.scope,
    status: mapMailboxStatusToUi(mailbox.status),
    role: mapCallerRoleToMemberRole(mailbox.callerRole),
    unreadCount,
    lastSyncedAt: mailbox.lastSyncedAt,
    signatureMarkdown: mailbox.signatureMarkdown || null,
  };
}

export function mapFolderToUi(folder: ContractMailFolderView): MailFolderView {
  return {
    id: folder.id,
    mailboxId: folder.mailboxId,
    kind: folder.kind,
    name: folder.name,
    unreadCount: folder.unreadCount,
    sortOrder: folder.sortOrder,
  };
}

export function mapAddressToUi(entry: ContractMailAddress): MailAddress {
  return {
    address: entry.email,
    name: entry.name ?? null,
  };
}

export function mapThreadSummaryToUi(thread: ContractMailThreadSummaryView): MailThreadSummaryView {
  const aiActionItems: MailAiActionItem[] | undefined =
    thread.aiActionItems && thread.aiActionItems.length > 0
      ? thread.aiActionItems.map((item, idx) => ({
          id: `${thread.id}-ai-action-${idx}`,
          title: item.title,
          dueHint: item.dueDate,
          assigneeHint: item.ownerHint,
        }))
      : undefined;

  return {
    id: thread.id,
    mailboxId: thread.mailboxId,
    subject: thread.subject,
    snippet: thread.snippet,
    participants: thread.participants.map(mapAddressToUi),
    lastMessageAt: thread.lastMessageAt,
    messageCount: thread.messageCount,
    unreadCount: thread.unreadCount,
    isFlagged: thread.isFlagged,
    isImportant: thread.isImportant,
    hasAttachments: thread.hasAttachments,
    hasInvoiceCandidate: thread.hasInvoiceCandidate,
    labels: thread.labels,
    aiCategory: normalizeAiCategory(thread.aiCategory),
    aiSummary: thread.aiSummary ?? null,
    ...(aiActionItems ? { aiActionItems } : {}),
    aiTainted: thread.aiTainted === true,
    ...(thread.folderIds ? { folderIds: thread.folderIds } : {}),
  };
}

export function mapAttachmentToUi(att: ContractMailAttachmentView): MailAttachmentView {
  return {
    id: att.id,
    filename: att.filename,
    contentType: att.contentType,
    sizeBytes: att.sizeBytes,
    isInline: att.isInline,
    invoiceCandidate: att.invoiceCandidate,
    financeFileId: att.financeFileId ?? null,
    downloadUrl: null,
    sha256: att.sha256,
    storageKey: att.storageKey,
  };
}

export function mapMessageToUi(
  msg: ContractMailMessageView,
  previewUrls: Readonly<Record<string, string>>,
): MailMessageView {
  const defaultPreview = previewUrls[`${msg.id}:0`] ?? null;
  const imagesPreview = previewUrls[`${msg.id}:1`] ?? null;

  return {
    id: msg.id,
    threadId: msg.threadId,
    mailboxId: msg.mailboxId,
    direction: msg.direction,
    status: msg.status,
    from: { address: msg.fromAddress, name: msg.fromName },
    to: msg.toAddresses.map(mapAddressToUi),
    cc: msg.ccAddresses.map(mapAddressToUi),
    bcc: msg.bccAddresses.map(mapAddressToUi),
    replyTo: (msg.replyToAddresses ?? []).map(mapAddressToUi),
    subject: msg.subject,
    sentAt: msg.sentAt ?? msg.createdAt,
    rfcMessageId: msg.rfcMessageId,
    inReplyTo: msg.inReplyTo,
    referencesIds: msg.referencesIds,
    bodyText: msg.bodyText,
    htmlPreviewUrl: isSafePreviewUrl(defaultPreview) ? defaultPreview : null,
    htmlPreviewWithImagesUrl: isSafePreviewUrl(imagesPreview) ? imagesPreview : null,
    hasRemoteImages: msg.hasRemoteImages,
    attachments: msg.attachments.map(mapAttachmentToUi),
    tainted: msg.tainted,
    errorCode: msg.errorCode,
    sendAttempt: msg.sendAttempt,
  };
}

export function mapThreadDetailToUi(
  detail: ContractMailThreadDetailView,
  previewUrls: Readonly<Record<string, string>>,
): MailThreadDetailView {
  const latestAiDraft = [...detail.messages]
    .reverse()
    .find((msg) => msg.status === 'draft' && msg.tainted && Boolean(msg.draftContentHash));

  const aiReplyDraft: MailAiReplyDraftProposal | null = latestAiDraft
    ? {
        id: latestAiDraft.id,
        mode: latestAiDraft.inReplyTo
          ? latestAiDraft.ccAddresses.length > 0
            ? 'reply_all'
            : 'reply'
          : 'new',
        replyToMessageId: latestAiDraft.inReplyTo,
        to: latestAiDraft.toAddresses.map((a) => a.email),
        cc: latestAiDraft.ccAddresses.map((a) => a.email),
        bcc: latestAiDraft.bccAddresses.map((a) => a.email),
        subject: latestAiDraft.subject,
        bodyText: latestAiDraft.bodyText,
        attachments: latestAiDraft.attachments
          .filter((a) => !a.isInline)
          .map((a) => ({
            id: a.id,
            filename: a.filename,
            sizeBytes: a.sizeBytes,
            contentType: a.contentType,
            sha256: a.sha256,
            storageKey: a.storageKey,
          })),
        draftVersion: latestAiDraft.draftVersion,
        draftContentHash: latestAiDraft.draftContentHash ?? '',
        visibility: latestAiDraft.draftVisibility,
        tainted: true,
      }
    : null;

  return {
    ...mapThreadSummaryToUi(detail.thread),
    messages: detail.messages.map((msg) => mapMessageToUi(msg, previewUrls)),
    aiReplyDraft,
    ...(detail.folderIds ? { folderIds: detail.folderIds } : {}),
  };
}

export function mapAiDraftResultToComposer(
  result: MailAiDraftReplyResult,
  mode: MailComposerDraft['mode'],
  resetNonce: number,
): MailComposerDraft {
  const msg = result.draft.message;
  return {
    draftId: msg.id,
    threadId: result.draft.threadId,
    mode,
    replyToMessageId: msg.inReplyTo,
    to: msg.toAddresses.map((a) => a.email),
    cc: msg.ccAddresses.map((a) => a.email),
    bcc: msg.bccAddresses.map((a) => a.email),
    subject: msg.subject,
    bodyText: msg.bodyText,
    attachments: msg.attachments
      .filter((a) => !a.isInline)
      .map((a) => ({
        id: a.id,
        filename: a.filename,
        sizeBytes: a.sizeBytes,
        contentType: a.contentType,
        sha256: a.sha256,
        storageKey: a.storageKey,
      })),
    // Server already embeds the sanitized mailbox signature in Vy reply drafts;
    // keep signatureId null so sending never appends a duplicate signature.
    signatureId: null,
    draftVersion: result.draft.draftVersion,
    draftContentHash: result.draft.draftContentHash,
    visibility: result.draftVisibility,
    confirmedVisibility: result.draftVisibility,
    tainted: result.tainted,
    cautionNote: result.cautionNote,
    resetNonce,
  };
}

export interface MailComposerSnapshot {
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  subject: string;
  bodyText: string;
  attachmentIds: readonly string[];
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hasExtraRecipient(
  draftList: readonly string[],
  generatedList: readonly string[],
): boolean {
  const generatedSet = new Set(generatedList.map((e) => e.trim().toLowerCase()));
  return draftList.some((e) => !generatedSet.has(e.trim().toLowerCase()));
}

export function shouldApplyAiDraftToComposer(input: {
  requestedSessionId: number;
  currentSessionId: number;
  requestedThreadId: string;
  currentThreadId: string | null;
  requestedDraftSnapshot: MailComposerSnapshot | null;
  currentDraft: MailComposerDraft | null;
  generatedTo: readonly string[];
  generatedCc: readonly string[];
}): boolean {
  if (input.requestedSessionId !== input.currentSessionId) return false;
  if (input.requestedThreadId !== input.currentThreadId) return false;
  if (!input.currentDraft) {
    return input.requestedDraftSnapshot === null;
  }
  // Never replace an open composer that was opened after the request started, already saved on server,
  // or holds user-entered body text, attachments, Bcc, or recipients not present in the Vy draft.
  if (input.requestedDraftSnapshot === null) return false;
  if (input.currentDraft.draftId !== null) return false;
  if (input.currentDraft.attachments.length > 0) return false;
  if (input.currentDraft.bcc.length > 0) return false;
  if (input.currentDraft.bodyText.trim().length > 0) return false;
  if (
    input.currentDraft.bodyText !== input.requestedDraftSnapshot.bodyText ||
    input.currentDraft.subject !== input.requestedDraftSnapshot.subject ||
    !sameStringList(input.currentDraft.to, input.requestedDraftSnapshot.to) ||
    !sameStringList(input.currentDraft.cc, input.requestedDraftSnapshot.cc) ||
    !sameStringList(input.currentDraft.bcc, input.requestedDraftSnapshot.bcc) ||
    !sameStringList(
      input.currentDraft.attachments.map((a) => a.id),
      input.requestedDraftSnapshot.attachmentIds,
    )
  ) {
    return false;
  }
  if (
    hasExtraRecipient(input.currentDraft.to, input.generatedTo) ||
    hasExtraRecipient(input.currentDraft.cc, input.generatedCc)
  ) {
    return false;
  }
  return true;
}

interface MailCrossAppCapabilities {
  canForwardToChat: boolean;
  canCreateTask: boolean;
  canLinkCrm: boolean;
  canSendToFinance: boolean;
}

export function resolveMailCrossAppCapabilities(input: {
  orgRole: string | null | undefined;
  mailboxRole: MailCallerRole | null | undefined;
  messengerEnabled: boolean;
  crmEnabled: boolean;
  financeEnabled: boolean;
}): MailCrossAppCapabilities {
  const canWrite =
    input.orgRole !== 'viewer' &&
    Boolean(input.mailboxRole) &&
    input.mailboxRole !== 'viewer';
  return {
    canForwardToChat: canWrite && input.messengerEnabled,
    // Tasks are part of the kernel: an email becomes a task with the Projects app off too.
    canCreateTask: canWrite,
    canLinkCrm: canWrite && input.crmEnabled,
    canSendToFinance: canWrite && input.financeEnabled,
  };
}

export function buildMailboxSignatures(mailbox: MailMailboxView | null): MailSignatureOption[] {
  if (!mailbox || !mailbox.signatureMarkdown.trim()) return [];
  return [
    {
      id: `sig-${mailbox.id}`,
      label: mailbox.displayName || mailbox.emailAddress,
      markdown: mailbox.signatureMarkdown,
    },
  ];
}

export function mapServerDraftToComposer(
  msg: ContractMailMessageView,
  mode: MailComposerDraft['mode'],
  defaultSignatureId: string | null,
  resetNonce: number,
): MailComposerDraft {
  return {
    draftId: msg.id,
    threadId: msg.threadId,
    mode,
    replyToMessageId: msg.inReplyTo,
    to: msg.toAddresses.map((a) => a.email),
    cc: msg.ccAddresses.map((a) => a.email),
    bcc: msg.bccAddresses.map((a) => a.email),
    subject: msg.subject,
    bodyText: msg.bodyText,
    attachments: msg.attachments
      .filter((a) => !a.isInline)
      .map((a) => ({
        id: a.id,
        filename: a.filename,
        sizeBytes: a.sizeBytes,
        contentType: a.contentType,
        sha256: a.sha256,
        storageKey: a.storageKey,
      })),
    signatureId: defaultSignatureId,
    draftVersion: msg.draftVersion,
    draftContentHash: msg.draftContentHash ?? '',
    visibility: msg.draftVisibility,
    confirmedVisibility: msg.draftVisibility,
    authorUserId: msg.draftAuthorUserId,
    tainted: msg.tainted,
    resetNonce,
  };
}

export function extractDraftConflict(error: unknown, fallbackMessage: string): MailDraftConflict | null {
  if (!error || typeof error !== 'object') return null;
  const errObj = error as {
    code?: unknown;
    status?: unknown;
    data?: { code?: unknown; domainCode?: unknown } | undefined;
    cause?: { code?: unknown; domainCode?: unknown } | undefined;
  };
  const domainCode =
    typeof errObj.data?.domainCode === 'string'
      ? errObj.data.domainCode
      : typeof errObj.cause?.domainCode === 'string'
        ? errObj.cause.domainCode
        : null;
  const code =
    domainCode ??
    (typeof errObj.code === 'string'
      ? errObj.code
      : typeof errObj.data?.code === 'string'
        ? errObj.data.code
        : typeof errObj.cause?.code === 'string'
          ? errObj.cause.code
          : null);
  if (code === 'DRAFT_CONFLICT' || (code === null && errObj.status === 409)) {
    return {
      code: 'DRAFT_CONFLICT',
      message: fallbackMessage,
    };
  }
  return null;
}

export type MailForwardLanguage = 'vi' | 'en';

const FORWARD_LABELS = {
  vi: {
    marker: '---------- Thư được chuyển tiếp ----------',
    from: 'Từ',
    date: 'Ngày',
    subject: 'Tiêu đề',
    to: 'Đến',
    cc: 'Cc',
    truncated: '[Nội dung thư gốc quá dài nên đã được cắt bớt]',
    filesDropped: (count: number) => `[Không đính kèm được ${count} tệp vì vượt giới hạn 20 tệp hoặc 25 MB mỗi thư]`,
  },
  en: {
    marker: '---------- Forwarded message ----------',
    from: 'From',
    date: 'Date',
    subject: 'Subject',
    to: 'To',
    cc: 'Cc',
    truncated: '[The original message was too long and has been cut]',
    filesDropped: (count: number) => `[${count} file(s) not attached: over the limit of 20 files or 25 MB per message]`,
  },
} as const;

// `mail.draft.save` accepts 200,000 characters, 20 files and 25 MB of files. The rest of the text budget is for the sender's own note
// and signature.
const FORWARD_MAX_QUOTED_CHARS = 180_000;
const FORWARD_MAX_ATTACHMENTS = 20;
const FORWARD_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Index where the forwarded message starts in a draft body, or -1 when the draft forwards nothing. */
function findForwardMarker(bodyText: string): number {
  const found = [FORWARD_LABELS.vi.marker, FORWARD_LABELS.en.marker]
    .map((marker) => (bodyText.startsWith(marker) ? 0 : bodyText.indexOf(`\n${marker}`)))
    .filter((index) => index >= 0);
  return found.length > 0 ? Math.min(...found) : -1;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function formatForwardDate(iso: string, language: MailForwardLanguage): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(language === 'en' ? 'en-GB' : 'vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).format(date);
}

/** Latest sent or received message of a loaded thread. A failed or still queued message is not one to pass on. */
export function latestForwardableMessage(thread: MailThreadDetailView | null | undefined): MailMessageView | null {
  return thread?.messages.findLast((message) => message.status === 'sent' || message.status === 'received') ?? null;
}

/**
 * Body and files of a forwarded message. Bcc is left out on purpose: forwarding must not reveal hidden recipients.
 * The forward is plain text, so inline parts (a pasted photo, a PDF shown in the mail) go as files, after the real ones.
 */
export function buildForwardContent(
  message: MailMessageView,
  language: MailForwardLanguage,
): Pick<MailComposerDraft, 'bodyText' | 'attachments'> {
  const labels = FORWARD_LABELS[language];
  const addressLine = (list: MailAddress[]) => oneLine(list.map(formatMailAddress).join(', '));
  const stored = message.attachments.filter((att) => att.sha256 && att.storageKey);
  const files: MailAttachmentView[] = [];
  let totalBytes = 0;
  for (const att of [...stored.filter((a) => !a.isInline), ...stored.filter((a) => a.isInline)]) {
    if (files.length >= FORWARD_MAX_ATTACHMENTS || totalBytes + att.sizeBytes > FORWARD_MAX_ATTACHMENT_BYTES) continue;
    files.push(att);
    totalBytes += att.sizeBytes;
  }
  const droppedFiles = stored.length - files.length;

  const header = [
    labels.marker,
    `${labels.from}: ${oneLine(formatMailAddress(message.from))}`,
    `${labels.date}: ${formatForwardDate(message.sentAt, language)}`,
    `${labels.subject}: ${oneLine(message.subject)}`,
    ...(message.to.length > 0 ? [`${labels.to}: ${addressLine(message.to)}`] : []),
    ...(message.cc.length > 0 ? [`${labels.cc}: ${addressLine(message.cc)}`] : []),
    ...(droppedFiles > 0 ? [labels.filesDropped(droppedFiles)] : []),
  ].join('\n');

  let quoted = `${header}\n\n${message.bodyText}`;
  if (quoted.length > FORWARD_MAX_QUOTED_CHARS) {
    // Drop a trailing high surrogate so the cut never leaves half a character.
    quoted = `${quoted.slice(0, FORWARD_MAX_QUOTED_CHARS).replace(/[\uD800-\uDBFF]$/, '')}\n${labels.truncated}`;
  }

  return {
    bodyText: `\n\n${quoted}`,
    attachments: files.map((att) => ({
      id: att.id,
      filename: att.filename,
      sizeBytes: att.sizeBytes,
      contentType: att.contentType,
      sha256: att.sha256,
      storageKey: att.storageKey,
    })),
  };
}

/** The server does not store how a draft was started, so read it back from the draft itself. */
export function resolveServerDraftMode(
  draft: Pick<ContractMailMessageView, 'bodyText' | 'inReplyTo' | 'ccAddresses'>,
): MailComposerDraft['mode'] {
  if (findForwardMarker(draft.bodyText) >= 0) return 'forward';
  if (!draft.inReplyTo) return 'new';
  return draft.ccAddresses.length > 0 ? 'reply_all' : 'reply';
}

/**
 * A new draft with the content of an email that failed to send. The failed message itself is final on the server, so the
 * draft starts without an id. Its text already holds the signature it was sent with.
 */
export function mapFailedMessageToComposer(msg: ContractMailMessageView, resetNonce: number): MailComposerDraft {
  return {
    ...mapServerDraftToComposer(msg, resolveServerDraftMode(msg), null, resetNonce),
    draftId: null,
    draftVersion: 1,
    draftContentHash: '',
    authorUserId: undefined,
    confirmedVisibility: undefined,
    visibility: 'author_only',
  };
}

export function appendSignatureToBody(
  bodyText: string,
  signatureId: string | null,
  signatures: readonly MailSignatureOption[],
): string {
  if (!signatureId) return bodyText;
  const sig = signatures.find((item) => item.id === signatureId);
  if (!sig || !sig.markdown.trim()) return bodyText;
  const trimmedSig = sig.markdown.trim();
  // Sign the sender's own note, above a forwarded message that may hold the same signature.
  const forwardAt = findForwardMarker(bodyText);
  const note = forwardAt >= 0 ? bodyText.slice(0, forwardAt) : bodyText;
  const forwarded = forwardAt >= 0 ? `\n\n${bodyText.slice(forwardAt).trimStart()}` : '';
  if (note.includes(trimmedSig)) return bodyText;
  const signed = note.trim().length > 0 ? `${note.trimEnd()}\n\n--\n${trimmedSig}` : `--\n${trimmedSig}`;
  return `${signed}${forwarded}`;
}

export function mergeComposerFieldChange(
  prev: MailComposerDraft | null,
  nextDraft: MailComposerDraft,
): MailComposerDraft {
  const preserveServerMetadata =
    prev !== null &&
    ((!nextDraft.draftId && Boolean(prev.draftId)) ||
      (Boolean(nextDraft.draftId) &&
        nextDraft.draftId === prev.draftId &&
        prev.draftVersion > nextDraft.draftVersion));

  if (preserveServerMetadata && prev) {
    return {
      ...nextDraft,
      draftId: prev.draftId,
      threadId: prev.threadId ?? nextDraft.threadId ?? null,
      draftVersion: prev.draftVersion,
      draftContentHash: prev.draftContentHash,
      attachments: prev.attachments,
      confirmedVisibility: prev.confirmedVisibility,
      cautionNote: nextDraft.cautionNote ?? prev.cautionNote ?? null,
    };
  }
  return {
    ...nextDraft,
    threadId: nextDraft.threadId ?? prev?.threadId ?? null,
    confirmedVisibility: prev ? prev.confirmedVisibility : nextDraft.confirmedVisibility,
    cautionNote: nextDraft.cautionNote ?? prev?.cautionNote ?? null,
  };
}

/**
 * Conversation a draft is saved in. A new email has none before its first save, unless it is a failed one written again:
 * that one stays where it was.
 */
export function resolveDraftSaveThreadId(
  draft: Pick<MailComposerDraft, 'mode' | 'threadId'>,
  replyContextThreadId: string | null | undefined,
  activeThreadId: string | null | undefined,
): string | null {
  if (draft.threadId) return draft.threadId;
  if (draft.mode === 'new') return null;
  return replyContextThreadId ?? activeThreadId ?? null;
}

export function resolveDraftReloadThreadId(
  draft: Pick<MailComposerDraft, 'mode' | 'threadId'> | null | undefined,
  replyContextThreadId: string | null | undefined,
  activeThreadId: string | null | undefined,
): string | null {
  return draft ? resolveDraftSaveThreadId(draft, replyContextThreadId, activeThreadId) : null;
}

export function computePreviewTicketRefreshDelayMs(
  expiresInSeconds: number,
  leadSeconds = 30,
): number {
  const ttlSeconds = Math.max(30, Number.isFinite(expiresInSeconds) ? expiresInSeconds : 30);
  const refreshSeconds = Math.max(10, ttlSeconds - Math.max(0, leadSeconds));
  return Math.round(refreshSeconds * 1000);
}

export function computePreviewTicketRetryDelayMs(attempt: number, maxRetries = 5): number | null {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= maxRetries) return null;
  return Math.min(120_000, 15_000 * 2 ** attempt);
}

export function shouldAbortSendAfterUploadWait(input: {
  expectedSessionId: number;
  currentSessionId: number;
  uploadFailuresBefore: number;
  uploadFailuresAfter: number;
}): 'session_changed' | 'upload_failed' | null {
  if (input.expectedSessionId !== input.currentSessionId) return 'session_changed';
  if (input.uploadFailuresAfter > input.uploadFailuresBefore) return 'upload_failed';
  return null;
}

export function canDisconnectMailbox(
  mailbox: Pick<MailMailboxView, 'scope' | 'callerRole'>,
  canManageShared: boolean,
  canConnect = true,
): boolean {
  if (mailbox.scope === 'private') {
    return mailbox.callerRole === 'owner' || mailbox.callerRole === 'manager';
  }
  return (
    canManageShared ||
    (canConnect && (mailbox.callerRole === 'manager' || mailbox.callerRole === 'org_admin'))
  );
}

/** Server-side `mail.thread.list` flags for a quick filter, so a filter covers every page and not only the loaded one. */
export function quickFilterToThreadListInput(
  filter: MailQuickFilter,
): Pick<MailThreadListInput, 'unreadOnly' | 'flaggedOnly' | 'importantOnly' | 'attachmentsOnly'> {
  switch (filter) {
    case 'unread':
      return { unreadOnly: true };
    case 'flagged':
      return { flaggedOnly: true };
    case 'important':
      return { importantOnly: true };
    case 'attachments':
      return { attachmentsOnly: true };
    default:
      return {};
  }
}

export function threadMatchesQuickFilter(
  thread: Pick<ContractMailThreadSummaryView, 'unreadCount' | 'isFlagged' | 'isImportant' | 'hasAttachments'>,
  filter: MailQuickFilter,
): boolean {
  if (filter === 'unread') return thread.unreadCount > 0;
  if (filter === 'flagged') return thread.isFlagged;
  if (filter === 'important') return thread.isImportant;
  if (filter === 'attachments') return thread.hasAttachments;
  return true;
}

/**
 * Merges the polled first page with later pages. Later pages are not refetched, so rows that stopped matching the
 * filter are dropped. `keptThreads` are the rows opened in this filtered view: they stay in place after opening them
 * made them stop matching (an unread thread becomes read).
 */
export function mergeThreadPages(input: {
  firstPage: ContractMailThreadSummaryView[];
  laterPages: ContractMailThreadSummaryView[];
  quickFilter: MailQuickFilter;
  keptThreads: ContractMailThreadSummaryView[];
  extraFlags?: Pick<MailThreadListInput, 'unreadOnly' | 'flaggedOnly' | 'importantOnly' | 'attachmentsOnly'> | undefined;
}): ContractMailThreadSummaryView[] {
  const { firstPage, laterPages, quickFilter, keptThreads, extraFlags } = input;
  const hasExtraFlags = Boolean(
    extraFlags?.unreadOnly || extraFlags?.flaggedOnly || extraFlags?.importantOnly || extraFlags?.attachmentsOnly,
  );
  const matchesFilter = (item: ContractMailThreadSummaryView) => {
    if (!threadMatchesQuickFilter(item, quickFilter)) return false;
    if (extraFlags?.unreadOnly && item.unreadCount <= 0) return false;
    if (extraFlags?.flaggedOnly && !item.isFlagged) return false;
    if (extraFlags?.importantOnly && !item.isImportant) return false;
    if (extraFlags?.attachmentsOnly && !item.hasAttachments) return false;
    return true;
  };
  const seen = new Set(firstPage.map((item) => item.id));
  const merged = [...firstPage];
  for (const item of laterPages) {
    if (seen.has(item.id) || !matchesFilter(item)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  if (quickFilter === 'all' && !hasExtraFlags) return merged;
  for (const kept of keptThreads) {
    if (seen.has(kept.id)) continue;
    seen.add(kept.id);
    const keptAt = Date.parse(kept.lastMessageAt);
    const index = merged.findIndex((item) => Date.parse(item.lastMessageAt) < keptAt);
    merged.splice(index === -1 ? merged.length : index, 0, kept);
  }
  return merged;
}

/**
 * Thread shown in the reader. A thread named in the address is always the one shown, whatever folder it is in: another
 * thread must never open, and be marked read, in its place. Otherwise an unfiltered list opens its first thread by
 * default. A filtered list never does: opening marks a thread read, which removes it from `Unread` and would open, and
 * mark read, the next one in turn.
 */
export function resolveActiveThreadId(input: {
  requestedThreadId: string | undefined;
  threads: ReadonlyArray<{ id: string }>;
  quickFilter: MailQuickFilter;
}): string | null {
  const { requestedThreadId, threads, quickFilter } = input;
  if (requestedThreadId) return requestedThreadId;
  if (quickFilter !== 'all') return null;
  return threads[0]?.id ?? null;
}

/** Edits of one composer session, counted, so a save clears only the edits it holds. */
export interface MailDraftEdits {
  sessionId: number;
  revision: number;
  savedRevision: number;
}

export function recordDraftEdit(edits: MailDraftEdits, sessionId: number): MailDraftEdits {
  return edits.sessionId === sessionId
    ? { ...edits, revision: edits.revision + 1 }
    : { sessionId, revision: 1, savedRevision: 0 };
}

/** `savedEdits` is the count read when the save took its copy of the draft: later edits stay unsaved. */
export function recordDraftSaved(edits: MailDraftEdits, savedEdits: MailDraftEdits): MailDraftEdits {
  return edits.sessionId === savedEdits.sessionId
    ? { ...edits, savedRevision: Math.max(edits.savedRevision, savedEdits.revision) }
    : edits;
}

export function hasDraftContent(draft: MailComposerDraft): boolean {
  return (
    draft.to.length > 0 ||
    draft.cc.length > 0 ||
    draft.bcc.length > 0 ||
    draft.subject.trim().length > 0 ||
    draft.bodyText.trim().length > 0
  );
}

/**
 * Whether closing the composer must save it first. A send in progress saves its own draft, and a version conflict needs
 * the user to choose which version wins.
 */
export function shouldSaveDraftBeforeClosing(input: {
  draft: MailComposerDraft | null;
  edits: MailDraftEdits;
  sessionId: number;
  hasConflict: boolean;
  sendInFlight: boolean;
}): boolean {
  const { draft, edits, sessionId, hasConflict, sendInFlight } = input;
  if (!draft || hasConflict || sendInFlight) return false;
  if (edits.sessionId !== sessionId || edits.revision <= edits.savedRevision) return false;
  return Boolean(draft.draftId) || hasDraftContent(draft);
}

interface SavedDraftRef {
  draftId?: string | null | undefined;
  draftVersion: number;
}

/**
 * The saved draft to delete when the person discards the composer, or null when nothing was saved yet. A save that was
 * still running when the composer closed is known only from the records kept per session and per draft chain (#13741).
 */
export function resolveDiscardTarget(
  open: SavedDraftRef | null,
  recorded: ReadonlyArray<SavedDraftRef | undefined>,
): { messageId: string; expectedDraftVersion: number } | null {
  const known = [open, ...recorded].filter((ref): ref is SavedDraftRef & { draftId: string } => Boolean(ref?.draftId));
  const messageId = known[0]?.draftId;
  if (!messageId) return null;
  return {
    messageId,
    expectedDraftVersion: Math.max(...known.filter((ref) => ref.draftId === messageId).map((ref) => ref.draftVersion)),
  };
}

export interface MailViewAddress {
  mailbox?: string | undefined;
  folder?: string | undefined;
  thread?: string | undefined;
  filter?: string | undefined;
  view?: string | undefined;
}

/** Whether two addresses show the same view, so choosing what is already open adds no browser history entry. */
export function isSameMailView(a: MailViewAddress, b: MailViewAddress): boolean {
  return (
    a.mailbox === b.mailbox &&
    a.folder === b.folder &&
    a.thread === b.thread &&
    a.filter === b.filter &&
    a.view === b.view
  );
}

export function buildAutoMarkReadKey(
  thread: Pick<ContractMailThreadSummaryView, 'id' | 'lastMessageAt' | 'messageCount' | 'unreadCount'>,
): string {
  return `${thread.id}:${thread.lastMessageAt}:${thread.messageCount}:${thread.unreadCount}`;
}

/** An open unread thread is marked read once per new state, and never while the user keeps it unread. */
export function shouldAutoMarkRead(input: {
  thread: Pick<ContractMailThreadSummaryView, 'id' | 'lastMessageAt' | 'messageCount' | 'unreadCount'>;
  heldUnreadIds: ReadonlySet<string>;
  lastMarkKey: string | undefined;
}): boolean {
  const { thread, heldUnreadIds, lastMarkKey } = input;
  return thread.unreadCount > 0 && !heldUnreadIds.has(thread.id) && lastMarkKey !== buildAutoMarkReadKey(thread);
}

export function resolveReplyThreadingHeaders(input: {
  mode: MailComposerDraft['mode'];
  draftId: string | null | undefined;
  replyToMessageId: string | null | undefined;
  resolvedThreadId: string | null;
  capturedReply: {
    threadId: string | null;
    inReplyTo: string | undefined;
    referencesIds: string[] | undefined;
  } | null;
  loadedThreadDetail:
    | {
        thread: { id: string };
        messages: readonly Pick<
          ContractMailMessageView,
          'id' | 'status' | 'rfcMessageId' | 'referencesIds'
        >[];
      }
    | null
    | undefined;
}): { inReplyTo: string | undefined; referencesIds: string[] | undefined } {
  if (input.mode === 'new') {
    return { inReplyTo: undefined, referencesIds: undefined };
  }
  const matchingCaptured =
    input.capturedReply &&
    input.resolvedThreadId !== null &&
    input.capturedReply.threadId === input.resolvedThreadId
      ? input.capturedReply
      : null;
  const matchingMessages =
    input.loadedThreadDetail &&
    input.resolvedThreadId !== null &&
    input.loadedThreadDetail.thread.id === input.resolvedThreadId
      ? input.loadedThreadDetail.messages.filter(
          (m) => m.id !== input.draftId && m.status !== 'draft',
        )
      : [];
  const targetMsg =
    (input.replyToMessageId
      ? matchingMessages.find(
          (m) => m.id === input.replyToMessageId || m.rfcMessageId === input.replyToMessageId,
        )
      : undefined) ?? matchingMessages[matchingMessages.length - 1];
  const fallbackRfcInReplyTo =
    input.replyToMessageId && input.replyToMessageId.startsWith('<')
      ? input.replyToMessageId
      : undefined;
  const inReplyTo = matchingCaptured?.inReplyTo ?? targetMsg?.rfcMessageId ?? fallbackRfcInReplyTo;
  const referencesIds =
    matchingCaptured?.referencesIds ??
    (targetMsg?.rfcMessageId
      ? [...(targetMsg.referencesIds ?? []), targetMsg.rfcMessageId].slice(-50)
      : undefined);
  return { inReplyTo, referencesIds };
}

const READER_FOLDER_PRIORITY: readonly MailFolderKind[] = [
  'trash',
  'spam',
  'inbox',
  'archive',
  'custom',
  'sent',
  'drafts',
];

/**
 * Resolves a thread's effective folder kind from its real `thread_folder` memberships (#13694).
 * When the thread belongs to the primary folder currently being viewed (e.g. a trashed thread
 * that received a new reply and is also in Inbox), honor the viewed folder. Deep links without
 * `?folder=` default to Inbox; when the thread is only in Archive, Spam, or Trash, return that
 * folder so Restore appears and duplicate moves stay hidden.
 */
export function resolveThreadFolderKind(
  folderIds: readonly string[] | undefined,
  folders: readonly Pick<MailFolderView, 'id' | 'kind'>[],
  fallbackKind: MailFolderKind,
): MailFolderKind {
  if (!folderIds || folderIds.length === 0 || folders.length === 0) return fallbackKind;
  const matched = new Set<MailFolderKind>();
  for (const id of folderIds) {
    const folder = folders.find((f) => f.id === id);
    if (folder) matched.add(folder.kind);
  }
  if (fallbackKind !== 'sent' && fallbackKind !== 'drafts' && matched.has(fallbackKind)) {
    return fallbackKind;
  }
  for (const kind of READER_FOLDER_PRIORITY) {
    if (matched.has(kind)) return kind;
  }
  return fallbackKind;
}

/**
 * Merges attachments saved by a background switch-save into a restored composer draft (#13694),
 * preserving files uploaded during A->B->A while never re-adding files the user removed after returning.
 */
export function mergeSavedAttachments(
  current: readonly MailComposerAttachment[],
  saved: readonly MailComposerAttachment[],
  removedKeys?: ReadonlySet<string>,
): MailComposerAttachment[] {
  const keyOf = (att: MailComposerAttachment) =>
    att.sha256 && att.storageKey ? `${att.sha256}:${att.storageKey}` : att.id;
  const merged = [...current];
  const seen = new Set(current.map(keyOf));
  for (const att of saved) {
    const key = keyOf(att);
    if (removedKeys?.has(att.id) || removedKeys?.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(att);
  }
  return merged;
}

export interface MailReplyContext {
  threadId: string | null;
  inReplyTo: string | undefined;
  referencesIds: string[] | undefined;
}

export interface ParkedMailDraft {
  mailboxId: string;
  draft: MailComposerDraft;
  conflict: MailDraftConflict | null;
  replyContext: MailReplyContext | null;
  hasUnsavedEdits: boolean;
  /** Matches an in-flight switch-save or send mutation; null when idle or after failure. */
  inFlightSaveToken: number | null;
  /** Shared across A->B->A->B cycles for the same logical draft so queued saves see prior saved metadata. */
  chainToken?: number | undefined;
  /** Original send mutation session id when this draft is actively sending in the background. */
  sendSessionId?: number | null | undefined;
  saveError: string | null;
}

/**
 * Plans what to save, park, and restore when switching mailboxes (#13661, #13694).
 * Keeps each mailbox's draft strictly isolated while preserving conflicted drafts,
 * unsaved edits during background saves, and in-flight sends until confirmed or discarded.
 */
export function planMailboxSwitchDraftTransition(input: {
  previousMailboxId: string | null;
  nextMailboxId: string | null;
  currentDraft: MailComposerDraft | null;
  currentConflict: MailDraftConflict | null;
  currentReplyContext: MailReplyContext | null;
  currentChainToken?: number | null | undefined;
  edits: MailDraftEdits;
  sessionId: number;
  sendInFlight: boolean;
  sendSessionId?: number | null | undefined;
  parkedByMailbox: ReadonlyMap<string, ParkedMailDraft>;
  nextSaveToken: number;
}): {
  saveDraftOnSwitch: boolean;
  parkedToStore: ParkedMailDraft | null;
  restoredDraft: ParkedMailDraft | null;
} {
  const {
    previousMailboxId,
    nextMailboxId,
    currentDraft,
    currentConflict,
    currentReplyContext,
    currentChainToken,
    edits,
    sessionId,
    sendInFlight,
    sendSessionId,
    parkedByMailbox,
    nextSaveToken,
  } = input;
  if (previousMailboxId === null || previousMailboxId === nextMailboxId) {
    return { saveDraftOnSwitch: false, parkedToStore: null, restoredDraft: null };
  }
  const hasUnsavedEdits = Boolean(
    currentDraft &&
      edits.sessionId === sessionId &&
      edits.revision > edits.savedRevision &&
      (Boolean(currentDraft.draftId) || hasDraftContent(currentDraft)),
  );
  const saveDraftOnSwitch = Boolean(
    currentDraft &&
      shouldSaveDraftBeforeClosing({
        draft: currentDraft,
        edits,
        sessionId,
        hasConflict: currentConflict !== null,
        sendInFlight,
      }),
  );
  const shouldPark = Boolean(
    currentDraft && (currentConflict !== null || sendInFlight || saveDraftOnSwitch || hasUnsavedEdits),
  );
  const parkedToStore: ParkedMailDraft | null =
    shouldPark && currentDraft
      ? {
          mailboxId: previousMailboxId,
          draft: currentDraft,
          conflict: currentConflict,
          replyContext: currentReplyContext,
          hasUnsavedEdits,
          inFlightSaveToken: saveDraftOnSwitch || sendInFlight ? nextSaveToken : null,
          chainToken: currentChainToken ?? nextSaveToken,
          sendSessionId: sendInFlight ? (sendSessionId ?? sessionId) : null,
          saveError: null,
        }
      : null;
  const restoredDraft = nextMailboxId ? (parkedByMailbox.get(nextMailboxId) ?? null) : null;
  return { saveDraftOnSwitch, parkedToStore, restoredDraft };
}

/**
 * Updates a thread's cached `folderIds` after `mail.thread.move` without waiting for a full list refetch (#13972).
 * Matches the server rule: primary placements (inbox/archive/spam/trash/custom) are replaced by the target folder,
 * while `sent` and `drafts` placements stay intact.
 */
export function reconcileMovedThreadFolderIds(
  currentFolderIds: readonly string[] | undefined,
  folders: readonly Pick<MailFolderView, 'id' | 'kind'>[],
  targetFolderKind: 'inbox' | 'archive' | 'spam' | 'trash',
): string[] | undefined {
  if (!currentFolderIds) return undefined;
  const kindById = new Map(folders.map((f) => [f.id, f.kind]));
  const kept = currentFolderIds.filter((id) => {
    const kind = kindById.get(id);
    return kind === 'sent' || kind === 'drafts';
  });
  const targetFolder = folders.find((f) => f.kind === targetFolderKind);
  if (targetFolder && !kept.includes(targetFolder.id)) {
    kept.push(targetFolder.id);
  }
  return kept;
}

/**
 * Reconciles client-held rows (`extraThreads` / `keptThreads`) after `mail.thread.move` (#13972).
 * In whole-mailbox results, archiving or restoring keeps the row on screen with updated metadata and folder badges;
 * moving it out of the active view (or to Spam/Trash) removes it.
 */
export function reconcileMovedHeldThreads(input: {
  threads: readonly ContractMailThreadSummaryView[];
  movedById: ReadonlyMap<string, ContractMailThreadSummaryView>;
  folders: readonly Pick<MailFolderView, 'id' | 'kind'>[];
  targetFolderKind: 'inbox' | 'archive' | 'spam' | 'trash';
  staysInView: boolean;
}): ContractMailThreadSummaryView[] {
  const { threads, movedById, folders, targetFolderKind, staysInView } = input;
  if (movedById.size === 0) return [...threads];
  if (!staysInView) return threads.filter((item) => !movedById.has(item.id));
  return threads.map((item) => {
    const updated = movedById.get(item.id);
    if (!updated) return item;
    const nextFolderIds = reconcileMovedThreadFolderIds(item.folderIds, folders, targetFolderKind);
    return {
      ...item,
      ...updated,
      ...(nextFolderIds !== undefined ? { folderIds: nextFolderIds } : {}),
    };
  });
}

/**
 * Reconciles client-held rows (`extraThreads` / `keptThreads`) after `mail.draft.discard` (#13972).
 * When whole-mailbox results are open, a non-empty thread stays on screen even if the underlying folder is Drafts;
 * its Drafts folder badge is removed once no visible draft remains.
 */
export function reconcileDiscardedDraftHeldThreads(input: {
  threads: readonly ContractMailThreadSummaryView[];
  result: { threadId: string; threadEmptied: boolean; stillInDrafts: boolean };
  folders: readonly Pick<MailFolderView, 'id' | 'kind'>[];
  searchesMailbox: boolean;
  activeFolderKind: MailFolderKind | undefined;
}): ContractMailThreadSummaryView[] {
  const { threads, result, folders, searchesMailbox, activeFolderKind } = input;
  const draftsFolderOpen = !searchesMailbox && activeFolderKind === 'drafts';
  if (result.threadEmptied || (draftsFolderOpen && !result.stillInDrafts)) {
    return threads.filter((item) => item.id !== result.threadId);
  }
  if (searchesMailbox && !result.stillInDrafts) {
    const draftFolderIds = new Set(folders.filter((f) => f.kind === 'drafts').map((f) => f.id));
    if (draftFolderIds.size === 0) return [...threads];
    return threads.map((item) => {
      if (item.id !== result.threadId || !item.folderIds) return item;
      return {
        ...item,
        folderIds: item.folderIds.filter((fid) => !draftFolderIds.has(fid)),
      };
    });
  }
  return [...threads];
}

/**
 * Returns the thread id to release from `heldUnreadIds` when browser Back/Forward returns to a
 * thread the user previously marked unread, without clearing it on app-driven closes or mobile close-to-list.
 */
export function threadIdToReleaseFromHeldUnread(input: {
  prevSearchThread: string | undefined;
  nextSearchThread: string | undefined;
  prevActiveThreadId: string | null;
  nextActiveThreadId: string | null;
  wideLayout: boolean;
  isHistoryPop: boolean;
}): string | null {
  if (!input.isHistoryPop) return null;
  if (input.nextSearchThread && input.nextSearchThread !== input.prevSearchThread) {
    return input.nextSearchThread;
  }
  if (
    input.wideLayout &&
    input.prevSearchThread !== undefined &&
    input.nextSearchThread === undefined &&
    input.nextActiveThreadId &&
    input.nextActiveThreadId !== input.prevActiveThreadId
  ) {
    return input.nextActiveThreadId;
  }
  return null;
}
