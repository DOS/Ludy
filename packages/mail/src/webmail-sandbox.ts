// SPDX-License-Identifier: AGPL-3.0-only
// Zero-network local Sandbox connector for Ludy Mail (#13414, #13487, docker compose up & CI).
import { randomUUID } from 'node:crypto';
import type {
  WebmailFolderSummary,
  WebmailRawSendInput,
  WebmailRawSendResult,
  WebmailRevokeResult,
  WebmailSentLookupResult,
  WebmailSyncBatchResult,
  WebmailSyncedRawMessage,
  WebmailWritebackMovedMessage,
  WebmailWritebackRequest,
  WebmailWritebackResult,
} from './webmail-types.ts';

export const SANDBOX_DEFAULT_FOLDERS: readonly WebmailFolderSummary[] = [
  { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
  { providerFolderId: 'SENT', name: 'Sent', kind: 'sent', sortOrder: 20 },
  { providerFolderId: 'DRAFTS', name: 'Drafts', kind: 'drafts', sortOrder: 30 },
  { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
  { providerFolderId: 'SPAM', name: 'Spam', kind: 'spam', sortOrder: 50 },
  { providerFolderId: 'TRASH', name: 'Trash', kind: 'trash', sortOrder: 60 },
];

export interface SandboxSentRecord {
  providerMessageId: string;
  providerThreadId: string;
  rfcMessageId: string | null;
  fromAddress: string;
  recipients: string[];
  rawRfc822: string;
}

function extractRfcMessageId(rawRfc822: string): string | null {
  const normalized = rawRfc822.replace(/\r\n|\r|\n/g, '\r\n');
  const splitIdx = normalized.indexOf('\r\n\r\n');
  const headerBlock = splitIdx === -1 ? normalized : normalized.slice(0, splitIdx);
  const match = /(?:^|\r\n)Message-ID:\s*(<[^>\r\n]+>)/i.exec(headerBlock);
  return match?.[1]?.trim() ?? null;
}

export class LudyMailSandboxConnector {
  readonly provider = 'sandbox' as const;
  private readonly inboundByMailbox = new Map<string, WebmailSyncedRawMessage[]>();
  private readonly sentByMailbox = new Map<string, SandboxSentRecord[]>();
  private readonly writebacksByMailbox = new Map<string, WebmailWritebackRequest[]>();
  private readonly supportsSentLookup: boolean;

  constructor(options?: { supportsSentLookup?: boolean }) {
    this.supportsSentLookup = options?.supportsSentLookup ?? false;
  }

  /** Injects a raw RFC 822 message into the sandbox mailbox for local dev / automated tests. */
  enqueueInbound(mailboxKey: string, message: WebmailSyncedRawMessage): void {
    const list = this.inboundByMailbox.get(mailboxKey) ?? [];
    list.push(message);
    this.inboundByMailbox.set(mailboxKey, list);
  }

  /** Returns all messages sent through this sandbox instance for a mailbox key. */
  sentMessages(mailboxKey: string): readonly SandboxSentRecord[] {
    return this.sentByMailbox.get(mailboxKey) ?? [];
  }

  /** Returns all thread state writeback requests applied to this sandbox instance. */
  writebacks(mailboxKey: string): readonly WebmailWritebackRequest[] {
    return this.writebacksByMailbox.get(mailboxKey) ?? [];
  }

  /** Applies move/read/flag changes in the in-memory sandbox mailbox (#13642). */
  async applyThreadChanges(
    mailboxKey: string,
    request: WebmailWritebackRequest,
  ): Promise<WebmailWritebackResult> {
    const log = this.writebacksByMailbox.get(mailboxKey) ?? [];
    log.push(request);
    this.writebacksByMailbox.set(mailboxKey, log);

    const list = this.inboundByMailbox.get(mailboxKey) ?? [];
    const targetIds = new Set(
      request.messages
        .map((m) => m.providerMessageId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    const movedMessages: WebmailWritebackMovedMessage[] = [];
    const moveTo = request.moveTo ?? null;

    const eligibleMoveIds = new Set(
      request.messages
        .filter((m) => m.eligibleForMove !== false && m.providerMessageId)
        .map((m) => m.providerMessageId!),
    );
    const eligibleReadIds = new Set(
      request.messages
        .filter((m) => m.eligibleForRead !== false && m.providerMessageId)
        .map((m) => m.providerMessageId!),
    );
    for (const msg of list) {
      if (!targetIds.has(msg.providerMessageId)) {
        continue;
      }
      if (request.isRead != null && eligibleReadIds.has(msg.providerMessageId)) msg.isRead = request.isRead;
      if (request.isFlagged != null) msg.isFlagged = request.isFlagged;
      if (moveTo && eligibleMoveIds.has(msg.providerMessageId)) {
        const isSent = msg.providerFolderIds.includes('SENT');
        if (!isSent || moveTo.folderKind === 'trash' || moveTo.folderKind === 'spam') {
          msg.providerFolderIds = isSent
            ? [moveTo.providerFolderId, 'SENT']
            : [moveTo.providerFolderId];
        }
      }
    }

    if (moveTo) {
      for (const msg of request.messages) {
        if (msg.eligibleForMove === false) continue;
        if (
          msg.folderKind === 'sent' &&
          moveTo.folderKind !== 'trash' &&
          moveTo.folderKind !== 'spam'
        ) {
          continue;
        }
        movedMessages.push({
          messageId: msg.messageId,
          ...(msg.providerMessageId ? { providerMessageId: msg.providerMessageId } : {}),
        });
      }
    }

    return { movedMessages };
  }

  async listFolders(): Promise<WebmailFolderSummary[]> {
    return [...SANDBOX_DEFAULT_FOLDERS];
  }

  async syncIncremental(mailboxKey: string, cursor: string | null): Promise<WebmailSyncBatchResult> {
    const all = this.inboundByMailbox.get(mailboxKey) ?? [];
    const offset = cursor && /^\d+$/.test(cursor) ? Number(cursor) : 0;
    const slice = all.slice(offset, offset + 50);
    const nextOffset = offset + slice.length;
    return {
      folders: [...SANDBOX_DEFAULT_FOLDERS],
      upserts: slice,
      deletedProviderMessageIds: [],
      flagUpdates: [],
      nextCursor: String(nextOffset),
    };
  }

  async sendRaw(input: WebmailRawSendInput, mailboxKey = 'default'): Promise<WebmailRawSendResult> {
    const providerMessageId = `sandbox-msg-${randomUUID()}`;
    const providerThreadId = input.providerThreadId ?? `sandbox-thr-${randomUUID()}`;
    const record: SandboxSentRecord = {
      providerMessageId,
      providerThreadId,
      rfcMessageId: extractRfcMessageId(input.rawRfc822),
      fromAddress: input.fromAddress,
      recipients: [...input.recipients],
      rawRfc822: input.rawRfc822,
    };
    const list = this.sentByMailbox.get(mailboxKey) ?? [];
    list.push(record);
    this.sentByMailbox.set(mailboxKey, list);
    return { providerMessageId, providerThreadId };
  }

  async findSentByRfcMessageId(mailboxKey: string, rfcMessageId: string): Promise<WebmailSentLookupResult> {
    if (!this.supportsSentLookup) return { kind: 'unsupported' };
    const list = this.sentByMailbox.get(mailboxKey) ?? [];
    const hit = list.find((item) => item.rfcMessageId?.toLowerCase() === rfcMessageId.trim().toLowerCase());
    if (!hit) return { kind: 'not_found' };
    return {
      kind: 'found',
      providerMessageId: hit.providerMessageId,
      providerThreadId: hit.providerThreadId,
    };
  }

  async revokeOAuthToken(): Promise<WebmailRevokeResult> {
    return { revoked: true };
  }
}
