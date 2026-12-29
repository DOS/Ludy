// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Phase 2 Slice 5b (#13551, Refs #13355, ADR-0071):
// Strict Zod schemas, CredentialBroker AAD binding helper, and DTO types for hosted custom domains,
// MX/SPF/DKIM/DMARC DNS verification, and company mailbox lifecycle commands.
import { z } from 'zod';
import { zMailMailboxStatus, zMailMemberRole } from './mail.ts';
import { zId } from './schemas.ts';

export const MAIL_HOSTED_PROVISIONING_PROVIDERS = ['sandbox', 'stalwart', 'external_imap'] as const;
export type MailHostedProvisioningProvider = (typeof MAIL_HOSTED_PROVISIONING_PROVIDERS)[number];
export const zMailHostedProvisioningProvider = z.enum(MAIL_HOSTED_PROVISIONING_PROVIDERS);

export const MAIL_HOSTED_DOMAIN_STATUSES = ['pending', 'verified', 'failing'] as const;
export type MailHostedDomainStatus = (typeof MAIL_HOSTED_DOMAIN_STATUSES)[number];
export const zMailHostedDomainStatus = z.enum(MAIL_HOSTED_DOMAIN_STATUSES);

export const MAIL_HOSTED_DMARC_POLICIES = ['none', 'quarantine', 'reject'] as const;
export type MailHostedDmarcPolicy = (typeof MAIL_HOSTED_DMARC_POLICIES)[number];
export const zMailHostedDmarcPolicy = z.enum(MAIL_HOSTED_DMARC_POLICIES);

export const MAIL_HOSTED_DNS_PURPOSES = ['mx', 'spf', 'dkim', 'dmarc'] as const;
export type MailHostedDnsPurpose = (typeof MAIL_HOSTED_DNS_PURPOSES)[number];
export const zMailHostedDnsPurpose = z.enum(MAIL_HOSTED_DNS_PURPOSES);

export const MAIL_HOSTED_DNS_RECORD_STATUSES = ['verified', 'missing', 'mismatch', 'unchecked'] as const;
export type MailHostedDnsRecordStatus = (typeof MAIL_HOSTED_DNS_RECORD_STATUSES)[number];
export const zMailHostedDnsRecordStatus = z.enum(MAIL_HOSTED_DNS_RECORD_STATUSES);

export const MAIL_HOSTED_TRANSFER_MODES = ['archive_copy', 'alias_and_suspend', 'reassign_owner'] as const;
export type MailHostedTransferMode = (typeof MAIL_HOSTED_TRANSFER_MODES)[number];
export const zMailHostedTransferMode = z.enum(MAIL_HOSTED_TRANSFER_MODES);

export const MAIL_HOSTED_DKIM_PROVIDER = 'mail_hosted_dkim' as const;

export function mailHostedDkimBinding(
  orgId: string,
  hostedDomainId: string,
): { orgId: string; provider: typeof MAIL_HOSTED_DKIM_PROVIDER; externalAccountId: string } {
  return {
    orgId,
    provider: MAIL_HOSTED_DKIM_PROVIDER,
    externalAccountId: hostedDomainId,
  };
}

const KEY_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DKIM_SELECTOR_RE = /^[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?$/;
const LOCAL_PART_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;

export const MAIL_HOSTED_MIN_QUOTA_BYTES = 10 * 1024 * 1024;
export const MAIL_HOSTED_MAX_QUOTA_BYTES = 1024 * 1024 * 1024 * 1024;
export const MAIL_HOSTED_DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;

export const zMailHostedSealedDkimInput = z.strictObject({
  keyId: z.string().regex(KEY_ID_RE),
  envelope: z.string().min(1).max(90_000).regex(BASE64_RE),
});
export type MailHostedSealedDkimInput = z.infer<typeof zMailHostedSealedDkimInput>;

export const zMailHostedDnsRecordView = z.strictObject({
  purpose: zMailHostedDnsPurpose,
  type: z.enum(['MX', 'TXT']),
  name: z.string(),
  value: z.string(),
  priority: z.number().int().nullable(),
  status: zMailHostedDnsRecordStatus,
  verified: z.boolean(),
  verifiedAt: z.iso.datetime().nullable(),
  diagnosticCode: z.string().nullable(),
  guidanceKey: z.string().nullable(),
});
export type MailHostedDnsRecordView = z.infer<typeof zMailHostedDnsRecordView>;

export const zMailHostedDomainView = z.strictObject({
  id: zId,
  domain: z.string(),
  provisioningProvider: zMailHostedProvisioningProvider,
  status: zMailHostedDomainStatus,
  dkimSelector: z.string(),
  mxTarget: z.string(),
  spfInclude: z.string().nullable(),
  mxVerified: z.boolean(),
  spfVerified: z.boolean(),
  dkimVerified: z.boolean(),
  dmarcVerified: z.boolean(),
  dmarcPolicy: zMailHostedDmarcPolicy.nullable(),
  checkError: z.string().nullable(),
  heldElsewhere: z.boolean(),
  records: z.array(zMailHostedDnsRecordView),
  checkedAt: z.iso.datetime().nullable(),
  checkRequestedAt: z.iso.datetime().nullable(),
  verifiedAt: z.iso.datetime().nullable(),
  failingSince: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  mailboxCount: z.number().int().min(0),
});
export type MailHostedDomainView = z.infer<typeof zMailHostedDomainView>;

export const zMailHostedDomainListInput = z.strictObject({});
export type MailHostedDomainListInput = z.infer<typeof zMailHostedDomainListInput>;

export const zMailHostedDomainListResult = z.strictObject({
  provider: zMailHostedProvisioningProvider,
  domains: z.array(zMailHostedDomainView),
});
export type MailHostedDomainListResult = z.infer<typeof zMailHostedDomainListResult>;

// Command input (receives pre-allocated hostedDomainId and broker-sealed DKIM envelope).
export const zMailHostedDomainRegisterInput = z.strictObject({
  hostedDomainId: zId,
  domain: z.string().trim().min(3).max(255),
  provisioningProvider: zMailHostedProvisioningProvider,
  dkimSelector: z.string().regex(DKIM_SELECTOR_RE),
  dkimPublicKey: z.string().min(100).max(1000).regex(BASE64_RE),
  mxTarget: z.string().trim().min(3).max(253).nullable().optional(),
  spfInclude: z.string().trim().min(3).max(253).nullable().optional(),
  credential: zMailHostedSealedDkimInput,
});
export type MailHostedDomainRegisterInput = z.infer<typeof zMailHostedDomainRegisterInput>;

// RPC input (keypair generation & broker sealing happen in API outside DB tx).
export const zMailHostedDomainRegisterRpcInput = z.strictObject({
  domain: z.string().trim().min(3).max(255),
  mxTarget: z.string().trim().min(3).max(253).optional(),
  spfInclude: z.string().trim().min(3).max(253).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type MailHostedDomainRegisterRpcInput = z.infer<typeof zMailHostedDomainRegisterRpcInput>;

export const zMailHostedDomainVerifyInput = z.strictObject({
  id: zId,
});
export type MailHostedDomainVerifyInput = z.infer<typeof zMailHostedDomainVerifyInput>;

export const zMailHostedDomainVerifyResult = z.strictObject({
  id: zId,
  domain: z.string(),
  queued: z.literal(true),
  liveCheck: z
    .strictObject({
      allVerified: z.boolean(),
      unavailable: z.boolean(),
      records: z.array(zMailHostedDnsRecordView),
    })
    .nullable()
    .optional(),
});
export type MailHostedDomainVerifyResult = z.infer<typeof zMailHostedDomainVerifyResult>;

export const zMailHostedDomainRecordCheckInput = z.strictObject({
  id: zId,
  mxVerified: z.boolean(),
  spfVerified: z.boolean(),
  dkimVerified: z.boolean(),
  dmarcVerified: z.boolean(),
  dmarcPolicy: zMailHostedDmarcPolicy.nullable().optional(),
  mxDiagnostic: z.string().max(64).nullable().optional(),
  spfDiagnostic: z.string().max(64).nullable().optional(),
  dkimDiagnostic: z.string().max(64).nullable().optional(),
  dmarcDiagnostic: z.string().max(64).nullable().optional(),
  unavailable: z.boolean(),
  mxChecked: z.boolean().optional(),
  spfChecked: z.boolean().optional(),
  dkimChecked: z.boolean().optional(),
  dmarcChecked: z.boolean().optional(),
});
export type MailHostedDomainRecordCheckInput = z.infer<typeof zMailHostedDomainRecordCheckInput>;

export const zMailHostedDomainRemoveInput = z.strictObject({
  id: zId,
});
export type MailHostedDomainRemoveInput = z.infer<typeof zMailHostedDomainRemoveInput>;

export const zMailHostedDomainRemoveResult = z.strictObject({
  id: zId,
  removed: z.literal(true),
});
export type MailHostedDomainRemoveResult = z.infer<typeof zMailHostedDomainRemoveResult>;

export const zMailHostedDomainBeginClaimReleaseInput = z.strictObject({
  id: zId,
});
export type MailHostedDomainBeginClaimReleaseInput = z.infer<typeof zMailHostedDomainBeginClaimReleaseInput>;

export const zMailHostedDomainBeginClaimReleaseResult = z.strictObject({
  id: zId,
  started: z.boolean(),
  status: zMailHostedDomainStatus,
});
export type MailHostedDomainBeginClaimReleaseResult = z.infer<typeof zMailHostedDomainBeginClaimReleaseResult>;

export const zMailHostedDomainCompleteClaimReleaseInput = z.strictObject({
  id: zId,
  revokedMailboxIds: z.array(zId).max(10_000),
  detachedExternalAliases: z
    .array(
      z.strictObject({
        mailboxId: zId,
        aliasAddress: z.string().trim().email().max(254),
      }),
    )
    .max(10_000)
    .default([]),
});
export type MailHostedDomainCompleteClaimReleaseInput = z.infer<typeof zMailHostedDomainCompleteClaimReleaseInput>;

export const zMailHostedDomainCompleteClaimReleaseResult = z.strictObject({
  id: zId,
  status: zMailHostedDomainStatus,
  disconnectedCount: z.number().int().min(0),
  detachedAliasCount: z.number().int().min(0),
});
export type MailHostedDomainCompleteClaimReleaseResult = z.infer<typeof zMailHostedDomainCompleteClaimReleaseResult>;

// ============================================================================
// Hosted Company Mailbox lifecycle DTOs & inputs
// ============================================================================

export const zMailHostedMailboxView = z.strictObject({
  id: zId,
  hostedDomainId: zId,
  domain: z.string(),
  emailAddress: z.string(),
  displayName: z.string(),
  status: zMailMailboxStatus,
  provisioningProvider: zMailHostedProvisioningProvider,
  externalId: z.string().nullable(),
  quotaBytes: z.number().int().nullable(),
  aliases: z.array(z.string()),
  transferredToMailboxId: zId.nullable(),
  transferredAt: z.iso.datetime().nullable(),
  operatorManaged: z.boolean(),
  operatorActionHint: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type MailHostedMailboxView = z.infer<typeof zMailHostedMailboxView>;

export const zMailHostedMailboxListInput = z.strictObject({
  hostedDomainId: zId.optional(),
  includeDisconnected: z.boolean().default(false),
  limit: z.number().int().min(1).max(500).default(200),
});
export type MailHostedMailboxListInput = z.infer<typeof zMailHostedMailboxListInput>;

export const zMailHostedMailboxGetInput = z.strictObject({
  mailboxId: zId,
});
export type MailHostedMailboxGetInput = z.infer<typeof zMailHostedMailboxGetInput>;

export const zMailHostedMailboxGetResult = z.strictObject({
  mailbox: zMailHostedMailboxView,
  domainStatus: zMailHostedDomainStatus,
});
export type MailHostedMailboxGetResult = z.infer<typeof zMailHostedMailboxGetResult>;

export const zMailHostedMailboxListResult = z.strictObject({
  mailboxes: z.array(zMailHostedMailboxView),
});
export type MailHostedMailboxListResult = z.infer<typeof zMailHostedMailboxListResult>;

// Command input (never carries initialPassword; password stays exclusively in the external adapter call).
export const zMailHostedMailboxCreateInput = z.strictObject({
  hostedDomainId: zId,
  localPart: z.string().trim().toLowerCase().min(1).max(64).regex(LOCAL_PART_RE),
  displayName: z.string().trim().min(1).max(200),
  quotaBytes: z.number().int().min(MAIL_HOSTED_MIN_QUOTA_BYTES).max(MAIL_HOSTED_MAX_QUOTA_BYTES).optional(),
  externalId: z.string().trim().min(1).max(256).optional(),
  assignUserId: zId.optional(),
  memberRole: zMailMemberRole.default('manager'),
  operatorManaged: z.boolean().default(false),
  operatorActionHint: z.string().max(120).nullable().optional(),
});
export type MailHostedMailboxCreateInput = z.infer<typeof zMailHostedMailboxCreateInput>;

// RPC input accepts optional initialPassword passed strictly to MailboxProvisioningAdapter outside DB tx.
export const zMailHostedMailboxCreateRpcInput = z.strictObject({
  hostedDomainId: zId,
  localPart: z.string().trim().toLowerCase().min(1).max(64).regex(LOCAL_PART_RE),
  displayName: z.string().trim().min(1).max(200),
  quotaBytes: z.number().int().min(MAIL_HOSTED_MIN_QUOTA_BYTES).max(MAIL_HOSTED_MAX_QUOTA_BYTES).optional(),
  initialPassword: z.string().min(12).max(256).optional(),
  assignUserId: zId.optional(),
  memberRole: zMailMemberRole.default('manager'),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type MailHostedMailboxCreateRpcInput = z.infer<typeof zMailHostedMailboxCreateRpcInput>;

export const zMailHostedMailboxAliasSetInput = z.strictObject({
  mailboxId: zId,
  aliases: z.array(z.string().trim().email().max(254)).max(50),
  operatorManaged: z.boolean().default(false),
  operatorActionHint: z.string().max(120).nullable().optional(),
});
export type MailHostedMailboxAliasSetInput = z.infer<typeof zMailHostedMailboxAliasSetInput>;

export const zMailHostedMailboxStatusActionInput = z.strictObject({
  mailboxId: zId,
  reason: z.string().trim().min(1).max(120).optional(),
  operatorManaged: z.boolean().default(false),
  operatorActionHint: z.string().max(120).nullable().optional(),
});
export type MailHostedMailboxStatusActionInput = z.infer<typeof zMailHostedMailboxStatusActionInput>;

const zMailHostedMailboxTransferFields = z.strictObject({
  sourceMailboxId: zId,
  targetMailboxId: zId,
  mode: zMailHostedTransferMode.default('alias_and_suspend'),
  suspendSource: z.boolean().default(true),
  addSourceAsAlias: z.boolean().default(true),
  targetManagerUserId: zId.optional(),
  departingUserId: zId.optional(),
  archiveFolderName: z.string().trim().min(1).max(120).optional(),
  operatorManaged: z.boolean().default(false),
  operatorActionHint: z.string().max(120).nullable().optional(),
});

export const zMailHostedMailboxTransferInput = zMailHostedMailboxTransferFields
  .refine((v) => v.sourceMailboxId !== v.targetMailboxId, {
    message: 'Target mailbox must differ from source mailbox',
  })
  .refine((v) => !v.departingUserId || !v.targetManagerUserId || v.departingUserId !== v.targetManagerUserId, {
    message: 'Target manager must differ from departing user',
  });
export type MailHostedMailboxTransferInput = z.infer<typeof zMailHostedMailboxTransferInput>;

export const zMailHostedMailboxTransferRpcInput = zMailHostedMailboxTransferFields
  .extend({ idempotencyKey: z.string().min(1).max(128).optional() })
  .refine((v) => v.sourceMailboxId !== v.targetMailboxId, {
    message: 'Target mailbox must differ from source mailbox',
  })
  .refine((v) => !v.departingUserId || !v.targetManagerUserId || v.departingUserId !== v.targetManagerUserId, {
    message: 'Target manager must differ from departing user',
  });
export type MailHostedMailboxTransferRpcInput = z.infer<typeof zMailHostedMailboxTransferRpcInput>;

export const zMailHostedMailboxTransferPreflightInput = z
  .strictObject({
    sourceMailboxId: zId,
    targetMailboxId: zId,
    addSourceAsAlias: z.boolean().default(true),
    targetManagerUserId: zId.optional(),
    departingUserId: zId.optional(),
  })
  .refine((v) => v.sourceMailboxId !== v.targetMailboxId, {
    message: 'Target mailbox must differ from source mailbox',
  })
  .refine((v) => !v.departingUserId || !v.targetManagerUserId || v.departingUserId !== v.targetManagerUserId, {
    message: 'Target manager must differ from departing user',
  });
export type MailHostedMailboxTransferPreflightInput = z.infer<typeof zMailHostedMailboxTransferPreflightInput>;

export const zMailHostedMailboxTransferPreflightResult = z.strictObject({
  source: zMailHostedMailboxView,
  target: zMailHostedMailboxView,
  sourceDomainStatus: zMailHostedDomainStatus,
  targetDomainStatus: zMailHostedDomainStatus,
});
export type MailHostedMailboxTransferPreflightResult = z.infer<typeof zMailHostedMailboxTransferPreflightResult>;

export const zMailHostedMailboxTransferResult = z.strictObject({
  sourceMailboxId: zId,
  targetMailboxId: zId,
  sourceAddress: z.string(),
  targetAddress: z.string(),
  mode: zMailHostedTransferMode,
  sourceSuspended: z.boolean(),
  aliasAdded: z.boolean(),
  archiveFolderName: z.string(),
  operatorManaged: z.boolean(),
  operatorActionHint: z.string().nullable(),
  transferredAt: z.iso.datetime(),
});
export type MailHostedMailboxTransferResult = z.infer<typeof zMailHostedMailboxTransferResult>;

// Admin-only RPC input to reset a hosted company mailbox password on the provisioning server (Stalwart).
// The secret never enters Runtime, DB, audit, outbox, or response payloads (#13566).
export const zMailHostedMailboxResetPasswordRpcInput = z.strictObject({
  mailboxId: zId,
  newPassword: z
    .string()
    .min(12)
    .max(256)
    .refine((v) => {
      for (let i = 0; i < v.length; i += 1) {
        const code = v.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return false;
      }
      return true;
    }, 'Password must not contain control characters'),
  reason: z.string().trim().min(1).max(120).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export type MailHostedMailboxResetPasswordRpcInput = z.infer<typeof zMailHostedMailboxResetPasswordRpcInput>;

export const zMailHostedMailboxRecordPasswordResetInput = z.strictObject({
  mailboxId: zId,
  operatorManaged: z.boolean().default(false),
  operatorActionHint: z.string().max(120).nullable().optional(),
  claimedIdempotencyKey: z.string().min(1).max(128).optional(),
});
export type MailHostedMailboxRecordPasswordResetInput = z.infer<typeof zMailHostedMailboxRecordPasswordResetInput>;

export const zMailHostedMailboxResetPasswordResult = z.strictObject({
  mailboxId: zId,
  emailAddress: z.string(),
  rotatedAt: z.iso.datetime(),
  operatorManaged: z.boolean(),
  operatorActionHint: z.string().nullable(),
});
export type MailHostedMailboxResetPasswordResult = z.infer<typeof zMailHostedMailboxResetPasswordResult>;

export const zMailHostedMailboxBeginPasswordResetInput = z.strictObject({
  mailboxId: zId,
  idempotencyKey: z.string().min(1).max(128),
});
export type MailHostedMailboxBeginPasswordResetInput = z.infer<typeof zMailHostedMailboxBeginPasswordResetInput>;

export const zMailHostedMailboxBeginPasswordResetResult = z.discriminatedUnion('replayed', [
  z.strictObject({
    replayed: z.literal(true),
    result: zMailHostedMailboxResetPasswordResult,
  }),
  z.strictObject({
    replayed: z.literal(false),
    mailbox: zMailHostedMailboxView,
    domainStatus: zMailHostedDomainStatus,
  }),
]);
export type MailHostedMailboxBeginPasswordResetResult = z.infer<typeof zMailHostedMailboxBeginPasswordResetResult>;

export const zMailHostedMailboxAckRevokeInput = z
  .strictObject({
    mailboxIds: z.array(zId).max(10_000).default([]),
    manualActionMailboxIds: z.array(zId).max(10_000).default([]),
    suspendMailboxIds: z.array(zId).max(10_000).default([]),
    upstreamSuspendedMailboxIds: z.array(zId).max(10_000).default([]),
    rotatedAt: z.iso.datetime(),
    notifyManagers: z.boolean().default(false),
  })
  .refine((v) => v.mailboxIds.length > 0 || v.manualActionMailboxIds.length > 0 || v.suspendMailboxIds.length > 0, {
    message: 'At least one mailbox id must be supplied',
  });
export type MailHostedMailboxAckRevokeInput = z.infer<typeof zMailHostedMailboxAckRevokeInput>;

export const zMailHostedMailboxAckRevokeResult = z.strictObject({
  acknowledgedCount: z.number().int().min(0),
  notifiedCount: z.number().int().min(0),
});
export type MailHostedMailboxAckRevokeResult = z.infer<typeof zMailHostedMailboxAckRevokeResult>;
