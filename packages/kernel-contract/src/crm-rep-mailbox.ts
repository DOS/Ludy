// SPDX-License-Identifier: AGPL-3.0-only
// CRM Wave J4 (#13111): 2-Way Sales Rep Mailbox Sync contracts for Gmail and Microsoft 365.
// Covers per-rep OAuth connect/settings/disconnect, Contact/Deal timeline reads, explicit human
// reply sending, per-message visibility toggling, and tainted Dy next-step/commitment/stage proposals.
import { z } from 'zod';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const REP_MAILBOX_PROVIDERS = ['gmail', 'outlook'] as const;
export type RepMailboxProvider = (typeof REP_MAILBOX_PROVIDERS)[number];

export const REP_MAILBOX_VISIBILITIES = ['shared_with_crm', 'private_to_rep'] as const;
export type RepMailboxVisibility = (typeof REP_MAILBOX_VISIBILITIES)[number];

export const REP_MAILBOX_STATUSES = ['active', 'paused', 'expired', 'disconnecting'] as const;
export type RepMailboxStatus = (typeof REP_MAILBOX_STATUSES)[number];

export const REP_MAILBOX_DIRECTIONS = ['inbound', 'outbound'] as const;
export type RepMailboxDirection = (typeof REP_MAILBOX_DIRECTIONS)[number];

export const REP_MAILBOX_DELIVERY_STATUSES = ['synced', 'pending_send', 'sending', 'sent', 'send_failed'] as const;
export type RepMailboxDeliveryStatus = (typeof REP_MAILBOX_DELIVERY_STATUSES)[number];

export const REP_MAILBOX_PROPOSAL_KINDS = ['follow_up_task', 'deal_stage_change', 'commitment'] as const;
export type RepMailboxProposalKind = (typeof REP_MAILBOX_PROPOSAL_KINDS)[number];

export const REP_MAILBOX_PROPOSAL_CONFIDENCES = ['low', 'medium', 'high'] as const;
export type RepMailboxProposalConfidence = (typeof REP_MAILBOX_PROPOSAL_CONFIDENCES)[number];

export const REP_MAILBOX_PROPOSAL_STATUSES = ['pending', 'approved', 'dismissed'] as const;
export type RepMailboxProposalStatus = (typeof REP_MAILBOX_PROPOSAL_STATUSES)[number];

export const REP_MAILBOX_EXCLUDED_MAX = 200;
export const REP_MAILBOX_SUBJECT_MAX = 300;
export const REP_MAILBOX_BODY_MAX = 12_000;

export const zRepMailboxProvider = z.enum(REP_MAILBOX_PROVIDERS);
export const zRepMailboxVisibility = z.enum(REP_MAILBOX_VISIBILITIES);
export const zRepMailboxStatus = z.enum(REP_MAILBOX_STATUSES);
export const zRepMailboxDirection = z.enum(REP_MAILBOX_DIRECTIONS);
export const zRepMailboxDeliveryStatus = z.enum(REP_MAILBOX_DELIVERY_STATUSES);
export const zRepMailboxProposalKind = z.enum(REP_MAILBOX_PROPOSAL_KINDS);
export const zRepMailboxProposalConfidence = z.enum(REP_MAILBOX_PROPOSAL_CONFIDENCES);
export const zRepMailboxProposalStatus = z.enum(REP_MAILBOX_PROPOSAL_STATUSES);

export const zRepMailboxConnectionView = z.strictObject({
  id: zId,
  provider: zRepMailboxProvider,
  mailboxEmail: z.string().min(3).max(254),
  displayName: z.string().min(1).max(200),
  scopes: z.array(z.string().max(200)).max(20),
  excludedDomains: z.array(z.string().min(1).max(254)).max(REP_MAILBOX_EXCLUDED_MAX),
  defaultVisibility: zRepMailboxVisibility,
  status: zRepMailboxStatus,
  statusReason: z.string().max(500).nullable(),
  sandboxMode: z.boolean(),
  expiresAt: z.iso.datetime().nullable(),
  lastSyncedAt: z.iso.datetime().nullable(),
  connectedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type RepMailboxConnectionView = z.infer<typeof zRepMailboxConnectionView>;

export const zRepMailboxListInput = z.strictObject({});
export type RepMailboxListInput = z.infer<typeof zRepMailboxListInput>;

export const zRepMailboxListResult = z.strictObject({
  gmailConfigured: z.boolean(),
  outlookConfigured: z.boolean(),
  sandboxAvailable: z.boolean(),
  connections: z.array(zRepMailboxConnectionView),
});
export type RepMailboxListResult = z.infer<typeof zRepMailboxListResult>;

export const zRepMailboxStartOAuthInput = z.strictObject({
  provider: zRepMailboxProvider,
});
export type RepMailboxStartOAuthInput = z.infer<typeof zRepMailboxStartOAuthInput>;

export const zRepMailboxStartOAuthResult = z.strictObject({
  authorizeUrl: z.string().url(),
  state: z.string().min(16).max(512),
});
export type RepMailboxStartOAuthResult = z.infer<typeof zRepMailboxStartOAuthResult>;

export const zRepMailboxFinishOAuthInput = z.strictObject({
  provider: zRepMailboxProvider,
  code: z.string().trim().min(1).max(4096).refine(noNul, 'NUL character'),
  state: z.string().trim().min(16).max(512).refine(noNul, 'NUL character'),
});
export type RepMailboxFinishOAuthInput = z.infer<typeof zRepMailboxFinishOAuthInput>;

export const zRepMailboxConnectSandboxInput = z.strictObject({
  provider: zRepMailboxProvider,
  mailboxEmail: z.string().trim().email().max(254).optional(),
  displayName: z.string().trim().min(1).max(200).refine(noNul, 'NUL character').optional(),
});
export type RepMailboxConnectSandboxInput = z.infer<typeof zRepMailboxConnectSandboxInput>;

export const zRepMailboxUpdateSettingsInput = z.strictObject({
  connectionId: zId,
  excludedDomains: z
    .array(z.string().trim().min(1).max(254).refine(noNul, 'NUL character'))
    .max(REP_MAILBOX_EXCLUDED_MAX),
  defaultVisibility: zRepMailboxVisibility,
});
export type RepMailboxUpdateSettingsInput = z.infer<typeof zRepMailboxUpdateSettingsInput>;

export const zRepMailboxConnectionRef = z.strictObject({
  connectionId: zId,
});
export type RepMailboxConnectionRef = z.infer<typeof zRepMailboxConnectionRef>;

export const zRepMailboxSetPausedInput = z.strictObject({
  connectionId: zId,
  paused: z.boolean(),
});
export type RepMailboxSetPausedInput = z.infer<typeof zRepMailboxSetPausedInput>;

export const zRepMailboxSyncNowResult = z.strictObject({
  connectionId: zId,
  queued: z.boolean(),
});
export type RepMailboxSyncNowResult = z.infer<typeof zRepMailboxSyncNowResult>;

export const zRepMailboxDisconnectResult = z.strictObject({
  connectionId: zId,
  status: z.enum(['disconnecting', 'disconnected']),
});
export type RepMailboxDisconnectResult = z.infer<typeof zRepMailboxDisconnectResult>;

export const zRepMailboxMessageView = z.strictObject({
  id: zId,
  connectionId: zId.nullable(),
  memberId: zId,
  isOwn: z.boolean(),
  providerMessageId: z.string().min(1).max(256),
  threadId: z.string().min(1).max(256),
  contactId: zId,
  dealId: zId.nullable(),
  direction: zRepMailboxDirection,
  fromEmail: z.string().min(3).max(254),
  toEmails: z.array(z.string().max(254)).max(50),
  subject: z.string().max(500),
  snippet: z.string().max(600),
  bodyText: z.string().max(20_000),
  sentAt: z.iso.datetime(),
  visibility: zRepMailboxVisibility,
  deliveryStatus: zRepMailboxDeliveryStatus,
  sendError: z.string().max(500).nullable(),
  createdAt: z.iso.datetime(),
});
export type RepMailboxMessageView = z.infer<typeof zRepMailboxMessageView>;

export const zRepMailboxProposalView = z.strictObject({
  id: zId,
  messageId: zId,
  contactId: zId,
  dealId: zId.nullable(),
  memberId: zId,
  isOwn: z.boolean(),
  visibility: zRepMailboxVisibility,
  kind: zRepMailboxProposalKind,
  summary: z.string().min(1).max(600),
  proposedTaskTitle: z.string().max(240).nullable(),
  proposedDueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  proposedStageId: zId.nullable(),
  proposedStageName: z.string().max(160).nullable(),
  confidence: zRepMailboxProposalConfidence,
  tainted: z.literal(true),
  actorOrigin: z.enum(['ai', 'system']),
  status: zRepMailboxProposalStatus,
  decidedAt: z.iso.datetime().nullable(),
  appliedTaskId: zId.nullable(),
  createdAt: z.iso.datetime(),
});
export type RepMailboxProposalView = z.infer<typeof zRepMailboxProposalView>;

export const zRepMailboxContactEmailsInput = z.strictObject({
  contactId: zId,
  limit: z.number().int().min(1).max(100).optional(),
});
export type RepMailboxContactEmailsInput = z.infer<typeof zRepMailboxContactEmailsInput>;

export const zRepMailboxDealEmailsInput = z.strictObject({
  dealId: zId,
  limit: z.number().int().min(1).max(100).optional(),
});
export type RepMailboxDealEmailsInput = z.infer<typeof zRepMailboxDealEmailsInput>;

export const zRepMailboxTimelineResult = z.strictObject({
  messages: z.array(zRepMailboxMessageView),
  proposals: z.array(zRepMailboxProposalView),
  activeConnections: z.array(
    z.strictObject({
      id: zId,
      provider: zRepMailboxProvider,
      mailboxEmail: z.string().min(3).max(254),
      defaultVisibility: zRepMailboxVisibility,
      sandboxMode: z.boolean(),
    }),
  ),
});
export type RepMailboxTimelineResult = z.infer<typeof zRepMailboxTimelineResult>;

export const zRepMailboxSendReplyInput = z.strictObject({
  connectionId: zId.optional(),
  contactId: zId,
  dealId: zId.nullable().optional(),
  replyToMessageId: zId.nullable().optional(),
  toEmail: z.string().trim().email().max(254),
  subject: z.string().trim().min(1).max(REP_MAILBOX_SUBJECT_MAX).refine(noNul, 'NUL character'),
  bodyText: z.string().trim().min(1).max(REP_MAILBOX_BODY_MAX).refine(noNul, 'NUL character'),
  visibility: zRepMailboxVisibility.optional(),
});
export type RepMailboxSendReplyInput = z.infer<typeof zRepMailboxSendReplyInput>;

export const zRepMailboxSetVisibilityInput = z.strictObject({
  messageId: zId,
  visibility: zRepMailboxVisibility,
});
export type RepMailboxSetVisibilityInput = z.infer<typeof zRepMailboxSetVisibilityInput>;

export const zRepMailboxProposalApproveInput = z.strictObject({
  proposalId: zId,
  taskTitle: z.string().trim().min(1).max(240).refine(noNul, 'NUL character').optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  stageId: zId.nullable().optional(),
});
export type RepMailboxProposalApproveInput = z.infer<typeof zRepMailboxProposalApproveInput>;

export const zRepMailboxProposalDismissInput = z.strictObject({
  proposalId: zId,
});
export type RepMailboxProposalDismissInput = z.infer<typeof zRepMailboxProposalDismissInput>;

export const zRepMailboxProposalDecisionResult = z.strictObject({
  proposal: zRepMailboxProposalView,
  appliedTaskId: zId.nullable(),
  movedDealId: zId.nullable(),
});
export type RepMailboxProposalDecisionResult = z.infer<typeof zRepMailboxProposalDecisionResult>;
