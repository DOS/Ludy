// SPDX-License-Identifier: AGPL-3.0-only
// Pure mappers between @ludy/kernel-contract mail DTOs and Slice 3a MailWorkspace UI models (#13558).
import type {
  MailAddress as ContractMailAddress,
  MailAttachmentView as ContractMailAttachmentView,
  MailCallerRole,
  MailFolderView as ContractMailFolderView,
  MailMailboxView,
  MailMessageView as ContractMailMessageView,
  MailThreadDetailView as ContractMailThreadDetailView,
  MailThreadSummaryView as ContractMailThreadSummaryView,
} from '@ludy/kernel-contract';
import { isSafePreviewUrl } from './mail-utils.ts';
import type {
  MailAccountStatus,
  MailAccountView,
  MailAddress,
  MailAttachmentView,
  MailComposerDraft,
  MailDraftConflict,
  MailFolderView,
  MailMemberRole,
  MailMessageView,
  MailSignatureOption,
  MailThreadDetailView,
  MailThreadSummaryView,
} from './types.ts';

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
    financeFileId: null,
    downloadUrl: null,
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
    subject: msg.subject,
    sentAt: msg.sentAt ?? msg.createdAt,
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
  return {
    ...mapThreadSummaryToUi(detail.thread),
    messages: detail.messages.map((msg) => mapMessageToUi(msg, previewUrls)),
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

export function appendSignatureToBody(
  bodyText: string,
  signatureId: string | null,
  signatures: readonly MailSignatureOption[],
): string {
  if (!signatureId) return bodyText;
  const sig = signatures.find((item) => item.id === signatureId);
  if (!sig || !sig.markdown.trim()) return bodyText;
  const trimmedSig = sig.markdown.trim();
  if (bodyText.includes(trimmedSig)) return bodyText;
  return bodyText.trim().length > 0 ? `${bodyText.trimEnd()}\n\n--\n${trimmedSig}` : `--\n${trimmedSig}`;
}
