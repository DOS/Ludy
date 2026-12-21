// SPDX-License-Identifier: AGPL-3.0-only
// Client Portal omnichannel notifications, approval-reminder queue, and opt-in BYO Zalo ZNS contracts (#11180).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const PORTAL_NOTIFICATION_MAIL_TEMPLATE = 'projects.portal_notification' as const;
export const PORTAL_NOTIFICATION_MAIL_SOURCE = 'projects.portal_notification' as const;

export const PORTAL_NOTIFICATION_TARGET_KINDS = [
  'deliverable_approval',
  'change_order',
  'doc_request',
  'milestone_payment',
  'portal_update',
] as const;
export type PortalNotificationTargetKindContract = (typeof PORTAL_NOTIFICATION_TARGET_KINDS)[number];

export const PORTAL_NOTIFICATION_CHANNELS = ['email', 'zns', 'zalo_manual'] as const;
export type PortalNotificationChannelContract = (typeof PORTAL_NOTIFICATION_CHANNELS)[number];

export const PORTAL_NOTIFICATION_STATUSES = [
  'pending_approval',
  'queued',
  'claimed',
  'sent',
  'failed',
  'unknown',
  'suppressed',
  'dismissed',
] as const;
export type PortalNotificationStatusContract = (typeof PORTAL_NOTIFICATION_STATUSES)[number];

export const PORTAL_NOTIFICATION_SOURCES = ['manual', 'overdue_sweep'] as const;
export type PortalNotificationSourceContract = (typeof PORTAL_NOTIFICATION_SOURCES)[number];

export const PORTAL_NOTIFICATION_CONSENT_SOURCES = [
  'portal_manual',
  'crm_manual',
  'zalo_share_info',
] as const;
export type PortalNotificationConsentSourceContract = (typeof PORTAL_NOTIFICATION_CONSENT_SOURCES)[number];

export const PORTAL_ZNS_CONSENT_VERSION = '2026-12-portal-zns-v1' as const;
export const PORTAL_NOTIFICATION_SUBJECT_MAX = 300;
export const PORTAL_NOTIFICATION_BODY_MAX = 4000;
export const PORTAL_NOTIFICATION_COOLDOWN_HOURS = 24;
export const PORTAL_NOTIFICATION_COOLDOWN_LIMIT = 3;
export const PORTAL_ZNS_STALE_MINUTES = 30;
export const PORTAL_ZNS_TEMPLATE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const PORTAL_NOTIFICATION_LIST_LIMIT_MAX = 100;

const zVndAmount = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,4})?$/, 'Must be a non-negative VND decimal string');

const zTemplateId = z
  .string()
  .trim()
  .regex(PORTAL_ZNS_TEMPLATE_ID_RE, 'Template ID must match /^[A-Za-z0-9_-]{1,64}$/');

const zTargetKind = z.enum(PORTAL_NOTIFICATION_TARGET_KINDS);
const zChannel = z.enum(PORTAL_NOTIFICATION_CHANNELS);
const zStatus = z.enum(PORTAL_NOTIFICATION_STATUSES);
const zSource = z.enum(PORTAL_NOTIFICATION_SOURCES);
const zConsentSource = z.enum(PORTAL_NOTIFICATION_CONSENT_SOURCES);
const zLocale = z.enum(['vi', 'en']);

export const zPortalNotificationMailPayload = z.object({
  projectName: z.string().min(1).max(200),
  portalLabel: z.string().min(1).max(200),
  targetKind: zTargetKind,
  subject: z.string().min(1).max(PORTAL_NOTIFICATION_SUBJECT_MAX),
  bodyText: z.string().min(1).max(PORTAL_NOTIFICATION_BODY_MAX),
  brandName: z.string().max(120).nullable().optional(),
  locale: zLocale.default('vi'),
  tainted: z.boolean().default(false),
});
export type PortalNotificationMailPayload = z.infer<typeof zPortalNotificationMailPayload>;

export const zPortalZaloConnectionOption = z.object({
  id: zId,
  displayName: z.string().nullable(),
  externalAccountId: z.string(),
});

export const zPortalMessagingSettingsGetInput = z.object({});

export const zPortalMessagingSettings = z.object({
  znsEnabled: z.boolean(),
  znsChannelConnectionId: zId.nullable(),
  znsDeliverableTemplateId: z.string().nullable(),
  znsChangeOrderTemplateId: z.string().nullable(),
  znsDocRequestTemplateId: z.string().nullable(),
  znsPaymentTemplateId: z.string().nullable(),
  znsUpdateTemplateId: z.string().nullable(),
  znsUnitCostVnd: z.string().nullable(),
  znsMonthlyCapVnd: z.string().nullable(),
  reminderSweepEnabled: z.boolean(),
  reminderStaleDays: z.number().int().min(1).max(30),
  monthKey: z.string(),
  monthlySpendVnd: z.string().nullable(),
  monthlyRemainingVnd: z.string().nullable(),
  canManage: z.boolean(),
  canManageZns: z.boolean(),
  zaloConnections: z.array(zPortalZaloConnectionOption),
  updatedAt: z.string().nullable(),
});
export type PortalMessagingSettings = z.infer<typeof zPortalMessagingSettings>;

export const zPortalMessagingSettingsGetResult = z.object({
  settings: zPortalMessagingSettings,
});
export type PortalMessagingSettingsGetResult = z.infer<typeof zPortalMessagingSettingsGetResult>;

export const zPortalMessagingSettingsSetInput = z.object({
  znsEnabled: z.boolean().optional(),
  znsChannelConnectionId: zId.nullable().optional(),
  znsDeliverableTemplateId: zTemplateId.nullable().optional(),
  znsChangeOrderTemplateId: zTemplateId.nullable().optional(),
  znsDocRequestTemplateId: zTemplateId.nullable().optional(),
  znsPaymentTemplateId: zTemplateId.nullable().optional(),
  znsUpdateTemplateId: zTemplateId.nullable().optional(),
  znsUnitCostVnd: zVndAmount.optional(),
  znsMonthlyCapVnd: zVndAmount.optional(),
  reminderSweepEnabled: z.boolean().optional(),
  reminderStaleDays: z.number().int().min(1).max(30).optional(),
});
export type PortalMessagingSettingsSetInput = z.infer<typeof zPortalMessagingSettingsSetInput>;

export const zPortalMessagingSettingsSetResult = z.object({
  settings: zPortalMessagingSettings,
});
export type PortalMessagingSettingsSetResult = z.infer<typeof zPortalMessagingSettingsSetResult>;

export const zPortalZnsConsentConfirmInput = z.object({
  partyId: zId,
  consentVersion: z.string().trim().min(1).max(64).optional(),
});
export type PortalZnsConsentConfirmInput = z.infer<typeof zPortalZnsConsentConfirmInput>;

export const zPortalZnsConsentRevokeInput = z.object({
  partyId: zId,
});
export type PortalZnsConsentRevokeInput = z.infer<typeof zPortalZnsConsentRevokeInput>;

export const zPortalZnsConsentResult = z.object({
  id: zId,
  partyId: zId,
  phoneLast3: z.string(),
  consentVersion: z.string(),
  confirmedAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type PortalZnsConsentResult = z.infer<typeof zPortalZnsConsentResult>;

export const zPortalZnsConsentBadge = z.object({
  proven: z.boolean(),
  revoked: z.boolean(),
  validPhone: z.boolean(),
  phoneLast3: z.string().nullable(),
  consentSource: zConsentSource.nullable(),
  consentVersion: z.string().nullable(),
});
export type PortalZnsConsentBadge = z.infer<typeof zPortalZnsConsentBadge>;

export const zPortalNotificationRecipient = z.object({
  kind: z.enum(['email', 'party']),
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  recipientHash: z.string(),
  recipientMasked: z.string(),
  channelHints: z.array(zChannel),
  suppressed: z.boolean(),
  cooldownUsed: z.number().int().min(0),
  cooldownLimit: z.number().int().min(1),
  znsConsent: zPortalZnsConsentBadge.nullable(),
});
export type PortalNotificationRecipient = z.infer<typeof zPortalNotificationRecipient>;

export const zPortalNotificationRecipientsInput = z.object({
  projectId: zId,
  portalLinkId: zId.optional(),
});
export type PortalNotificationRecipientsInput = z.infer<typeof zPortalNotificationRecipientsInput>;

export const zPortalNotificationRecipientsResult = z.object({
  projectId: zId,
  znsEnabled: z.boolean(),
  recipients: z.array(zPortalNotificationRecipient),
});
export type PortalNotificationRecipientsResult = z.infer<typeof zPortalNotificationRecipientsResult>;

export const zPortalNotificationItem = z.object({
  id: zId,
  projectId: zId,
  portalLinkId: zId.nullable(),
  partyId: zId.nullable(),
  targetKind: zTargetKind,
  targetId: zId,
  reminderKey: z.string().nullable(),
  channel: zChannel,
  status: zStatus,
  source: zSource,
  recipientMasked: z.string(),
  subject: z.string().nullable(),
  bodyText: z.string().nullable(),
  znsTemplateId: z.string().nullable(),
  monthKey: z.string(),
  costVnd: z.string().nullable(),
  mailMessageId: zId.nullable(),
  providerMsgId: z.string().nullable(),
  errorCode: z.string().nullable(),
  pdplConsentSource: zConsentSource.nullable(),
  tainted: z.boolean(),
  createdBy: zId.nullable(),
  approvedBy: zId.nullable(),
  approvedAt: z.string().nullable(),
  claimedAt: z.string().nullable(),
  settledAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PortalNotificationItem = z.infer<typeof zPortalNotificationItem>;

export const zPortalMonthlyZnsSummary = z.object({
  monthKey: z.string(),
  usedVnd: z.string(),
  capVnd: z.string(),
  remainingVnd: z.string(),
  queuedCount: z.number().int().min(0),
  sentCount: z.number().int().min(0),
});
export type PortalMonthlyZnsSummary = z.infer<typeof zPortalMonthlyZnsSummary>;

export const zPortalNotificationListInput = z.object({
  projectId: zId,
  status: zStatus.optional(),
  channel: zChannel.optional(),
  targetKind: zTargetKind.optional(),
  limit: z.number().int().min(1).max(PORTAL_NOTIFICATION_LIST_LIMIT_MAX).optional(),
  cursor: zId.optional(),
});
export type PortalNotificationListInput = z.infer<typeof zPortalNotificationListInput>;

export const zPortalNotificationListResult = z.object({
  items: z.array(zPortalNotificationItem),
  nextCursor: zId.nullable(),
  isManager: z.boolean(),
  monthlyZnsSummary: zPortalMonthlyZnsSummary.nullable(),
});
export type PortalNotificationListResult = z.infer<typeof zPortalNotificationListResult>;

export const zPortalNotificationCreateAndSendInput = z.object({
  projectId: zId,
  portalLinkId: zId,
  targetKind: zTargetKind,
  targetId: zId,
  channel: zChannel,
  partyId: zId.optional(),
  recipientEmail: z.string().trim().email().max(320).optional(),
  recipientHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  subject: z.string().trim().min(1).max(PORTAL_NOTIFICATION_SUBJECT_MAX).optional(),
  bodyText: z.string().trim().min(1).max(PORTAL_NOTIFICATION_BODY_MAX).optional(),
  locale: zLocale.optional(),
  tainted: z.boolean().optional(),
});
export type PortalNotificationCreateAndSendInput = z.infer<typeof zPortalNotificationCreateAndSendInput>;

export const zPortalNotificationApproveSendInput = z.object({
  projectId: zId,
  notificationId: zId,
  channel: zChannel.optional(),
  partyId: zId.optional(),
  recipientEmail: z.string().trim().email().max(320).optional(),
  recipientHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  subject: z.string().trim().min(1).max(PORTAL_NOTIFICATION_SUBJECT_MAX).optional(),
  bodyText: z.string().trim().min(1).max(PORTAL_NOTIFICATION_BODY_MAX).optional(),
  locale: zLocale.optional(),
  tainted: z.boolean().optional(),
});
export type PortalNotificationApproveSendInput = z.infer<typeof zPortalNotificationApproveSendInput>;

export const zPortalNotificationSendResult = z.object({
  notification: zPortalNotificationItem,
  queuedZns: z.boolean(),
  suppressed: z.boolean(),
});
export type PortalNotificationSendResult = z.infer<typeof zPortalNotificationSendResult>;

export const zPortalNotificationDismissInput = z.object({
  projectId: zId,
  notificationId: zId,
});
export type PortalNotificationDismissInput = z.infer<typeof zPortalNotificationDismissInput>;

export const zPortalNotificationDismissResult = z.object({
  notification: zPortalNotificationItem,
});
export type PortalNotificationDismissResult = z.infer<typeof zPortalNotificationDismissResult>;

export const zPortalNotificationScanDueInput = z.object({
  nowIso: z.string().datetime().optional(),
});
export type PortalNotificationScanDueInput = z.infer<typeof zPortalNotificationScanDueInput>;

export const zPortalNotificationScanDueResult = z.object({
  scanned: z.number().int().min(0),
  created: z.number().int().min(0),
  notified: z.number().int().min(0),
});
export type PortalNotificationScanDueResult = z.infer<typeof zPortalNotificationScanDueResult>;

export const zPortalNotificationZnsReadInput = z.object({
  notificationId: zId,
});
export type PortalNotificationZnsReadInput = z.infer<typeof zPortalNotificationZnsReadInput>;

export const zPortalNotificationZnsReadResult = z
  .object({
    notificationId: zId,
    projectId: zId,
    znsChannelConnectionId: zId,
    znsTemplateId: z.string(),
    phone: z.string(),
    templateData: z.record(z.string(), z.string()),
  })
  .nullable();
export type PortalNotificationZnsReadResult = z.infer<typeof zPortalNotificationZnsReadResult>;

export const zPortalNotificationZnsClaimInput = z.object({
  notificationId: zId,
});
export type PortalNotificationZnsClaimInput = z.infer<typeof zPortalNotificationZnsClaimInput>;

export const zPortalNotificationZnsClaimResult = z.object({
  claimed: z.boolean(),
});
export type PortalNotificationZnsClaimResult = z.infer<typeof zPortalNotificationZnsClaimResult>;

export const zPortalNotificationZnsSettleInput = z.object({
  notificationId: zId,
  status: z.enum(['sent', 'failed', 'unknown']),
  providerMsgId: z.string().max(256).nullable().optional(),
  errorCode: z.string().max(128).nullable().optional(),
  onlyUnclaimed: z.boolean().optional(),
});
export type PortalNotificationZnsSettleInput = z.infer<typeof zPortalNotificationZnsSettleInput>;

export const zPortalNotificationZnsSettleResult = z.object({
  settled: z.boolean(),
});
export type PortalNotificationZnsSettleResult = z.infer<typeof zPortalNotificationZnsSettleResult>;

export const zPortalNotificationZnsStaleSettleInput = z.object({
  beforeIso: z.string().datetime().optional(),
});
export type PortalNotificationZnsStaleSettleInput = z.infer<typeof zPortalNotificationZnsStaleSettleInput>;

export const zPortalNotificationZnsStaleSettleResult = z.object({
  settled: z.number().int().min(0),
});
export type PortalNotificationZnsStaleSettleResult = z.infer<typeof zPortalNotificationZnsStaleSettleResult>;

// ============================================================================
// Wave 36B Slice 3 (#11179): Metered @Vy Omnichannel Approval-Reminder &
// Portal-Update Drafter ('projects.portal_notification_draft')
// ============================================================================

export const PORTAL_NOTIFICATION_VY_TONES = ['polite', 'firm'] as const;
export type PortalNotificationVyTone = (typeof PORTAL_NOTIFICATION_VY_TONES)[number];

export const PORTAL_NOTIFICATION_VY_LOCALES = ['vi', 'en'] as const;
export type PortalNotificationVyLocale = (typeof PORTAL_NOTIFICATION_VY_LOCALES)[number];

export const PORTAL_NOTIFICATION_VY_AI_STATES = [
  'ok',
  'off',
  'paused',
  'budget',
  'busy',
  'forbidden',
  'refused',
  'failed',
  'zns_deterministic',
] as const;
export type PortalNotificationVyAiState = (typeof PORTAL_NOTIFICATION_VY_AI_STATES)[number];

export const PORTAL_NOTIFICATION_VY_FALLBACK_REASONS = [
  'ai_off',
  'paused',
  'budget_exceeded',
  'busy',
  'forbidden',
  'leak_refused',
  'zns_server_owned',
  'unavailable',
] as const;
export type PortalNotificationVyFallbackReason =
  (typeof PORTAL_NOTIFICATION_VY_FALLBACK_REASONS)[number];

export const PORTAL_NOTIFICATION_VY_SUBJECT_MAX = 180;
export const PORTAL_NOTIFICATION_VY_BODY_MAX = 2000;

export const zPortalNotificationVyTone = z.enum(PORTAL_NOTIFICATION_VY_TONES);
export const zPortalNotificationVyAiState = z.enum(PORTAL_NOTIFICATION_VY_AI_STATES);
export const zPortalNotificationVyFallbackReason = z.enum(PORTAL_NOTIFICATION_VY_FALLBACK_REASONS);

export const zPortalNotificationVyDraftInput = z.strictObject({
  projectId: zId,
  portalLinkId: zId,
  targetKind: zTargetKind,
  targetId: zId.nullable().optional(),
  channel: zChannel,
  tone: zPortalNotificationVyTone.optional(),
  locale: zLocale.optional(),
});
export type PortalNotificationVyDraftInput = z.infer<typeof zPortalNotificationVyDraftInput>;

export const zPortalNotificationVyGroundedFacts = z.object({
  projectName: z.string().max(200),
  portalLabel: z.string().max(200),
  targetKind: zTargetKind,
  itemTitle: z.string().max(240).nullable(),
  dueOn: z.string().max(20).nullable(),
  amountSummary: z.string().max(80).nullable(),
  currency: z.enum(['VND', 'USD', 'EUR']).nullable(),
  scheduleDeltaDays: z.number().int().nullable(),
  pendingCount: z.number().int().min(0),
  moneyRedacted: z.boolean(),
});
export type PortalNotificationVyGroundedFacts = z.infer<typeof zPortalNotificationVyGroundedFacts>;

export const zPortalNotificationVyDraftResult = z.object({
  projectId: zId,
  portalLinkId: zId,
  targetKind: zTargetKind,
  targetId: zId.nullable(),
  channel: zChannel,
  tone: zPortalNotificationVyTone,
  locale: zLocale,
  source: z.enum(['ai', 'deterministic']),
  aiState: zPortalNotificationVyAiState,
  fallbackReason: zPortalNotificationVyFallbackReason.optional(),
  subject: z.string().max(PORTAL_NOTIFICATION_VY_SUBJECT_MAX).nullable(),
  bodyText: z.string().max(PORTAL_NOTIFICATION_VY_BODY_MAX),
  groundedFacts: zPortalNotificationVyGroundedFacts,
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type PortalNotificationVyDraftResult = z.infer<typeof zPortalNotificationVyDraftResult>;
