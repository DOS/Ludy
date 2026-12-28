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
