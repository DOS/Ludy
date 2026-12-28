// SPDX-License-Identifier: AGPL-3.0-only
// Zero-network local Sandbox connector for Ludy Mail (#13414, docker compose up & CI).
import { randomUUID } from 'node:crypto';
import type {
  WebmailFolderSummary,
  WebmailRawSendInput,
  WebmailRawSendResult,
  WebmailRevokeResult,
} from './webmail-types.ts';

export const SANDBOX_DEFAULT_FOLDERS: readonly WebmailFolderSummary[] = [
  { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
  { providerFolderId: 'SENT', name: 'Sent', kind: 'sent', sortOrder: 20 },
  { providerFolderId: 'DRAFTS', name: 'Drafts', kind: 'drafts', sortOrder: 30 },
  { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
  { providerFolderId: 'SPAM', name: 'Spam', kind: 'spam', sortOrder: 50 },
  { providerFolderId: 'TRASH', name: 'Trash', kind: 'trash', sortOrder: 60 },
];

export class LudyMailSandboxConnector {
  readonly provider = 'sandbox' as const;

  async listFolders(): Promise<WebmailFolderSummary[]> {
    return [...SANDBOX_DEFAULT_FOLDERS];
  }

  async sendRaw(input: WebmailRawSendInput): Promise<WebmailRawSendResult> {
    return {
      providerMessageId: `sandbox-msg-${randomUUID()}`,
      providerThreadId: input.providerThreadId ?? `sandbox-thr-${randomUUID()}`,
    };
  }

  async revokeToken(): Promise<WebmailRevokeResult> {
    return { revoked: true };
  }
}
