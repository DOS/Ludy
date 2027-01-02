// SPDX-License-Identifier: AGPL-3.0-only
// Shared types, Zod credential schemas, and CredentialBroker AAD binding for Ludy Mail connectors (#13414).
import { z } from 'zod';
import type { CredentialBinding } from '@ludy/kernel-runtime';

export const WEBMAIL_PROVIDERS = ['gmail', 'outlook', 'imap_smtp', 'hosted_jmap', 'sandbox'] as const;
export type WebmailProvider = (typeof WEBMAIL_PROVIDERS)[number];

export const WEBMAIL_FOLDER_KINDS = ['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash', 'custom'] as const;
export type WebmailFolderKind = (typeof WEBMAIL_FOLDER_KINDS)[number];

export const zWebmailOAuthSecret = z.strictObject({
  kind: z.literal('oauth'),
  accessToken: z.string().min(1).max(16_384),
  refreshToken: z.string().min(1).max(16_384).nullable(),
  scopes: z.array(z.string().max(256)).max(32),
  expiresAt: z.iso.datetime().nullable(),
});
export type WebmailOAuthSecret = z.infer<typeof zWebmailOAuthSecret>;

export const zWebmailImapSmtpSecret = z.strictObject({
  kind: z.literal('imap_smtp'),
  username: z.string().min(1).max(254),
  password: z.string().min(1).max(1024),
  smtpUsername: z.string().min(1).max(254).optional(),
  smtpPassword: z.string().min(1).max(1024).optional(),
});
export type WebmailImapSmtpSecret = z.infer<typeof zWebmailImapSmtpSecret>;

export const zWebmailSandboxSecret = z.strictObject({
  kind: z.literal('sandbox'),
  tag: z.string().min(1).max(128),
});
export type WebmailSandboxSecret = z.infer<typeof zWebmailSandboxSecret>;

export const zWebmailSecret = z.discriminatedUnion('kind', [
  zWebmailOAuthSecret,
  zWebmailImapSmtpSecret,
  zWebmailSandboxSecret,
]);
export type WebmailSecret = z.infer<typeof zWebmailSecret>;

export interface WebmailOAuthAuthorizeArgs {
  state: string;
  redirectUri: string;
  codeChallenge: string;
  loginHint?: string | undefined;
}

export interface WebmailOAuthExchangeResult {
  emailAddress: string;
  displayName: string;
  scopes: string[];
  expiresAt: string | null;
  secret: WebmailOAuthSecret;
}

export type WebmailRevokeResult =
  | { revoked: true }
  | { revoked: false; permanent: true; reason: string }
  | { revoked: false; permanent: false; reason: string };

export interface WebmailFolderSummary {
  providerFolderId: string;
  name: string;
  kind: WebmailFolderKind;
  sortOrder: number;
}

export interface WebmailImapSmtpConfig {
  imapHost: string;
  imapPort: 993;
  smtpHost: string;
  smtpPort: 465 | 587;
}

export interface WebmailRawSendInput {
  fromAddress: string;
  recipients: readonly string[];
  rawRfc822: string;
  providerThreadId?: string | null;
}

export interface WebmailRawSendResult {
  providerMessageId: string;
  providerThreadId: string | null;
}

export interface WebmailSyncedRawMessage {
  providerMessageId: string;
  providerThreadId: string;
  providerFolderIds: string[];
  providerUid?: number | null;
  rawRfc822: Uint8Array;
  isRead: boolean;
  isFlagged: boolean;
  /** Set by Gmail only: its IMPORTANT label. */
  isImportant?: boolean;
  labels?: string[];
  internalDate?: string | null;
  direction?: 'inbound' | 'outbound';
}

export interface WebmailFlagUpdate {
  providerMessageId?: string;
  providerUid?: number;
  providerFolderId?: string;
  isRead?: boolean;
  isFlagged?: boolean;
  labels?: string[];
  providerFolderIds?: string[];
  /** Gmail: the labels taken off this message. Its other emails keep the conversation in every label not named here. */
  removedProviderFolderIds?: string[];
}

export interface WebmailFolderSyncState {
  providerFolderId: string;
  uidvalidity: number | null;
  uidnext: number | null;
  highestmodseq: string | null;
  uidvalidityReset?: boolean;
}

export interface WebmailSyncBatchResult {
  folders?: WebmailFolderSummary[];
  /** True only when the provider returned a complete folder listing (safe to prune missing custom folders). */
  foldersComplete?: boolean;
  /** Provider folder IDs in skipped subtrees (e.g. Outlook Deleted Items subfolders) excluded from sync and pruning (#13850). */
  skippedProviderFolderIds?: string[];
  upserts: WebmailSyncedRawMessage[];
  deletedProviderMessageIds: string[];
  deletedProviderUids?: Array<{ providerFolderId: string; uid: number }>;
  flagUpdates: WebmailFlagUpdate[];
  folderSyncState?: WebmailFolderSyncState[];
  /** Per-folder Outlook delta link updates (`providerFolderId` -> URL, or `null` to clear). */
  folderDeltaLinks?: Record<string, string | null>;
  nextCursor: string | null;
}

export type WebmailSentLookupResult =
  | { kind: 'found'; providerMessageId: string; providerThreadId: string | null }
  | { kind: 'not_found' }
  | { kind: 'unsupported' };

export interface WebmailWritebackMessage {
  messageId: string;
  providerFolderId: string;
  folderKind: WebmailFolderKind;
  providerMessageId: string | null;
  providerUid: number | null;
  expectedUidvalidity?: number | null;
  rfcMessageId?: string | null;
  eligibleForMove?: boolean;
  eligibleForRead?: boolean;
  duplicateUids?: readonly {
    providerFolderId: string;
    uid: number;
    expectedUidvalidity?: number | null | undefined;
  }[];
}

export interface WebmailWritebackMoveTarget {
  folderKind: WebmailFolderKind;
  providerFolderId: string;
  removeProviderFolderIds?: readonly string[];
}

export interface WebmailWritebackRequest {
  providerThreadId: string;
  messages: readonly WebmailWritebackMessage[];
  moveTo?: WebmailWritebackMoveTarget | null;
  isRead?: boolean | null;
  isFlagged?: boolean | null;
}

export interface WebmailWritebackMovedMessage {
  messageId: string;
  providerMessageId?: string;
  providerUid?: number | null;
  destinationUidvalidity?: string | null;
}

export interface WebmailWritebackResult {
  movedMessages: WebmailWritebackMovedMessage[];
  hasDeferredMessages?: boolean;
  /** Moves that succeeded on the provider server without a discoverable destination UID/ID. */
  hasUnlocatedMovedMessages?: boolean;
}

/**
 * CredentialBroker AAD binding for a Ludy Mail mailbox credential envelope.
 * Binds ciphertext to the exact `(orgId, provider, mailboxId)` triple so an envelope
 * can never be replayed across orgs, providers, or mailboxes.
 */
export function mailCredentialBinding(
  orgId: string,
  mailboxId: string,
  provider: WebmailProvider,
): CredentialBinding {
  return {
    orgId,
    provider: `mail_${provider}`,
    externalAccountId: mailboxId,
  };
}
