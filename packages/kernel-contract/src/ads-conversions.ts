// SPDX-License-Identifier: AGPL-3.0-only
// Wave J1 (#13108): Outbound Ad Conversions API Feedback Loop contracts
// for Meta CAPI, Google Ads Offline Conversions, and TikTok Events API.
// All monetary values are decimal strings (never JS numbers); all external
// identifiers and labels are bounded and sanitized; raw PII and raw secrets
// are never returned by read views.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const ADS_CONVERSION_PLATFORMS = ['meta_capi', 'google_offline', 'tiktok_events'] as const;
export type AdsConversionPlatform = (typeof ADS_CONVERSION_PLATFORMS)[number];

export const ADS_CONVERSION_SOURCE_TYPES = ['sales_order', 'deal', 'booking', 'test_event'] as const;
export type AdsConversionSourceType = (typeof ADS_CONVERSION_SOURCE_TYPES)[number];

export const ADS_CONVERSION_EVENT_NAMES = ['Purchase', 'Lead', 'Schedule', 'CompleteRegistration'] as const;
export type AdsConversionEventName = (typeof ADS_CONVERSION_EVENT_NAMES)[number];

export const ADS_CONVERSION_EVENT_STATUSES = ['queued', 'sent', 'skipped_no_consent', 'failed'] as const;
export type AdsConversionEventStatus = (typeof ADS_CONVERSION_EVENT_STATUSES)[number];

export const ADS_CONVERSION_TRANSPORT_MODES = ['stub', 'test_event', 'live'] as const;
export type AdsConversionTransportMode = (typeof ADS_CONVERSION_TRANSPORT_MODES)[number];

export const ADS_CONVERSION_CLICK_ID_KINDS = ['fbclid', 'gclid', 'ttclid'] as const;
export type AdsConversionClickIdKind = (typeof ADS_CONVERSION_CLICK_ID_KINDS)[number];

export const ADS_CONVERSION_CONSENT_STATUSES = ['granted', 'revoked'] as const;
export type AdsConversionConsentStatus = (typeof ADS_CONVERSION_CONSENT_STATUSES)[number];

export const ADS_CONVERSION_CONSENT_SOURCES = [
  'crm_manual',
  'landing_form',
  'checkout',
  'booking_form',
  'pdpl_erasure',
] as const;
export type AdsConversionConsentSource = (typeof ADS_CONVERSION_CONSENT_SOURCES)[number];

export const ADS_CONVERSION_DEST_ACTIONS = ['pause', 'resume', 'update_triggers'] as const;
export type AdsConversionDestinationAction = (typeof ADS_CONVERSION_DEST_ACTIONS)[number];

export const ADS_CONVERSION_ADVISOR_AI_STATES = [
  'ok',
  'ai_off',
  'paused',
  'budget',
  'busy',
  'refused',
  'empty',
] as const;
export type AdsConversionAdvisorAiState = (typeof ADS_CONVERSION_ADVISOR_AI_STATES)[number];

export const ADS_CONVERSION_SECRET_PROVIDER = 'ads_conversion_destination';
export const ADS_CONVERSION_EVENT_LOG_LIMIT_MAX = 100;
export const ADS_CONVERSION_DESTINATIONS_MAX = 50;

const zPixelOrDatasetId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,128}$/, 'must be 1..128 alphanumeric/._- characters')
  .refine((s) => !s.includes('..'), 'must not contain ..');
const zConversionActionId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.:/-]{1,128}$/, 'must be 1..128 safe identifier characters')
  .refine((s) => !s.includes('..'), 'must not contain ..');
const zTestEventCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,64}$/, 'must be 1..64 alphanumeric/._- characters');
const zCurrency = z.string().regex(/^[A-Z]{3}$/);
const zDecimalMoney = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'non-negative decimal string');

export const zAdsConversionDestinationView = z.strictObject({
  id: zId,
  adAccountId: zId.nullable(),
  platform: z.enum(ADS_CONVERSION_PLATFORMS),
  label: z.string().min(1).max(80),
  pixelOrDatasetId: z.string().min(1).max(128),
  conversionActionId: z.string().min(1).max(128).nullable(),
  testMode: z.boolean(),
  testEventCode: z.string().min(1).max(64).nullable(),
  enabled: z.boolean(),
  triggerSalesOrderPaid: z.boolean(),
  triggerDealWon: z.boolean(),
  triggerBookingScheduled: z.boolean(),
  hasSecret: z.boolean(),
  maskedTokenSuffix: z.string().max(12).nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  lastSentAt: z.string().nullable(),
  lastErrorCode: z.string().max(64).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AdsConversionDestinationView = z.infer<typeof zAdsConversionDestinationView>;

// Public RPC input: accepts optional plaintext accessToken which the kernel RPC layer seals
// via CredentialBroker BEFORE invoking the command (raw token never enters command input or audit logs).
export const zAdsConversionDestinationSaveRpcInput = z.strictObject({
  destinationId: zId.optional(),
  adAccountId: zId.nullable().optional(),
  platform: z.enum(ADS_CONVERSION_PLATFORMS),
  label: z.string().trim().min(1).max(80),
  pixelOrDatasetId: zPixelOrDatasetId,
  conversionActionId: zConversionActionId.nullable().optional(),
  testMode: z.boolean().default(true),
  testEventCode: zTestEventCode.nullable().optional(),
  enabled: z.boolean().default(false),
  triggerSalesOrderPaid: z.boolean().default(true),
  triggerDealWon: z.boolean().default(true),
  triggerBookingScheduled: z.boolean().default(false),
  accessToken: z.string().trim().min(1).max(2048).optional(),
  clearSecret: z.boolean().optional(),
  idempotencyKey: zId,
});
export type AdsConversionDestinationSaveRpcInput = z.infer<typeof zAdsConversionDestinationSaveRpcInput>;

// Internal command input: carries only sealed envelope bytes (base64) + keyId, never plaintext tokens.
export const zAdsConversionDestinationSaveCommandInput = z.strictObject({
  destinationId: zId.optional(),
  adAccountId: zId.nullable().optional(),
  platform: z.enum(ADS_CONVERSION_PLATFORMS),
  label: z.string().trim().min(1).max(80),
  pixelOrDatasetId: zPixelOrDatasetId,
  conversionActionId: zConversionActionId.nullable().optional(),
  testMode: z.boolean().default(true),
  testEventCode: zTestEventCode.nullable().optional(),
  enabled: z.boolean().default(false),
  triggerSalesOrderPaid: z.boolean().default(true),
  triggerDealWon: z.boolean().default(true),
  triggerBookingScheduled: z.boolean().default(false),
  secretKeyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).optional(),
  secretEnvelopeBase64: z.string().min(1).max(16384).optional(),
  maskedTokenSuffix: z.string().min(1).max(12).optional(),
  clearSecret: z.boolean().optional(),
  requireExisting: z.boolean().optional(),
});
export type AdsConversionDestinationSaveCommandInput = z.infer<typeof zAdsConversionDestinationSaveCommandInput>;

export const zAdsConversionDestinationDeleteInput = z.strictObject({
  destinationId: zId,
});
export type AdsConversionDestinationDeleteInput = z.infer<typeof zAdsConversionDestinationDeleteInput>;

export const zAdsConversionDestinationApplyActionInput = z.strictObject({
  destinationId: zId,
  action: z.enum(ADS_CONVERSION_DEST_ACTIONS),
  triggerSalesOrderPaid: z.boolean().optional(),
  triggerDealWon: z.boolean().optional(),
  triggerBookingScheduled: z.boolean().optional(),
  reason: z.string().trim().min(1).max(240).optional(),
});
export type AdsConversionDestinationApplyActionInput = z.infer<typeof zAdsConversionDestinationApplyActionInput>;

export const zAdsConversionConsentSetInput = z.strictObject({
  partyId: zId,
  consentStatus: z.enum(ADS_CONVERSION_CONSENT_STATUSES),
  consentSource: z.enum(ADS_CONVERSION_CONSENT_SOURCES).default('crm_manual'),
});
export type AdsConversionConsentSetInput = z.infer<typeof zAdsConversionConsentSetInput>;

export const zAdsConversionConsentView = z.strictObject({
  partyId: zId,
  consentStatus: z.enum(ADS_CONVERSION_CONSENT_STATUSES).nullable(),
  consentSource: z.enum(ADS_CONVERSION_CONSENT_SOURCES).nullable(),
  grantedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type AdsConversionConsentView = z.infer<typeof zAdsConversionConsentView>;

export const zAdsConversionEnqueueFromEventInput = z.strictObject({
  sourceType: z.enum(['sales_order', 'deal', 'booking']),
  sourceId: zId,
  partyId: zId.nullable(),
  valueAmount: zDecimalMoney,
  currency: zCurrency.default('VND'),
  eventTime: z.iso.datetime({ offset: true }).optional(),
});
export type AdsConversionEnqueueFromEventInput = z.infer<typeof zAdsConversionEnqueueFromEventInput>;

export const zAdsConversionSendTestInput = z.strictObject({
  destinationId: zId,
  valueAmount: zDecimalMoney.default('100000'),
  currency: zCurrency.default('VND'),
});
export type AdsConversionSendTestInput = z.infer<typeof zAdsConversionSendTestInput>;

export const zAdsConversionRetryInput = z.strictObject({
  eventLogId: zId,
});
export type AdsConversionRetryInput = z.infer<typeof zAdsConversionRetryInput>;

export const zAdsConversionEventLogListInput = z.strictObject({
  destinationId: zId.optional(),
  status: z.enum(ADS_CONVERSION_EVENT_STATUSES).optional(),
  limit: z.number().int().min(1).max(ADS_CONVERSION_EVENT_LOG_LIMIT_MAX).default(30),
});
export type AdsConversionEventLogListInput = z.infer<typeof zAdsConversionEventLogListInput>;

export const zAdsConversionEventLogView = z.strictObject({
  id: zId,
  destinationId: zId,
  destinationLabel: z.string(),
  platform: z.enum(ADS_CONVERSION_PLATFORMS),
  sourceType: z.enum(ADS_CONVERSION_SOURCE_TYPES),
  sourceId: zId,
  eventId: z.string().regex(/^[0-9a-f]{64}$/),
  eventName: z.enum(ADS_CONVERSION_EVENT_NAMES),
  eventTime: z.string(),
  valueAmount: z.string(),
  currency: z.string(),
  hasEmailHash: z.boolean(),
  hasPhoneHash: z.boolean(),
  hasClickId: z.boolean(),
  clickIdKind: z.enum(ADS_CONVERSION_CLICK_ID_KINDS).nullable(),
  status: z.enum(ADS_CONVERSION_EVENT_STATUSES),
  transportMode: z.enum(ADS_CONVERSION_TRANSPORT_MODES),
  attemptCount: z.number().int().nonnegative(),
  nextAttemptAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  responseStatus: z.number().int().nullable(),
  responseSummary: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
  createdAt: z.string(),
});
export type AdsConversionEventLogView = z.infer<typeof zAdsConversionEventLogView>;

export const zAdsConversionDestinationHealth = z.strictObject({
  destinationId: zId,
  label: z.string(),
  platform: z.enum(ADS_CONVERSION_PLATFORMS),
  enabled: z.boolean(),
  testMode: z.boolean(),
  hasSecret: z.boolean(),
  sentCount: z.number().int().nonnegative(),
  queuedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  skippedNoConsentCount: z.number().int().nonnegative(),
  deliveryRatePct: z.string(),
  emailCoveragePct: z.string(),
  phoneCoveragePct: z.string(),
  clickIdCoveragePct: z.string(),
  emqScorePct: z.string(),
  consecutiveFailures: z.number().int().nonnegative(),
  lastSentAt: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
});
export type AdsConversionDestinationHealth = z.infer<typeof zAdsConversionDestinationHealth>;

export const zAdsConversionHealthInput = z.strictObject({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
});
export type AdsConversionHealthInput = z.infer<typeof zAdsConversionHealthInput>;

export const zAdsConversionHealthSummary = z.strictObject({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]),
  totalDestinations: z.number().int().nonnegative(),
  activeDestinations: z.number().int().nonnegative(),
  totalEvents: z.number().int().nonnegative(),
  sentEvents: z.number().int().nonnegative(),
  queuedEvents: z.number().int().nonnegative(),
  failedEvents: z.number().int().nonnegative(),
  skippedNoConsentEvents: z.number().int().nonnegative(),
  deliveryRatePct: z.string(),
  emailCoveragePct: z.string(),
  phoneCoveragePct: z.string(),
  clickIdCoveragePct: z.string(),
  emqScorePct: z.string(),
  destinations: z.array(zAdsConversionDestinationHealth),
  alerts: z.array(z.string()),
});
export type AdsConversionHealthSummary = z.infer<typeof zAdsConversionHealthSummary>;

export const zAdsConversionAdvisorInput = z.strictObject({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
  language: z.enum(['vi', 'en']).optional(),
});
export type AdsConversionAdvisorInput = z.infer<typeof zAdsConversionAdvisorInput>;

export const zAdsConversionAdvisorResult = z.strictObject({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]),
  aiState: z.enum(ADS_CONVERSION_ADVISOR_AI_STATES),
  summary: z.string(),
  recommendations: z.array(z.string()),
  deterministicFallback: z.boolean(),
  generatedAt: z.string(),
});
export type AdsConversionAdvisorResult = z.infer<typeof zAdsConversionAdvisorResult>;

export const zMcpAdsConversionsHealthInput = z.strictObject({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
});
export type McpAdsConversionsHealthInput = z.infer<typeof zMcpAdsConversionsHealthInput>;

export const zAdsConversionDeliveryRecordInput = z.strictObject({
  eventLogId: zId,
  destinationId: zId,
  outcome: z.enum(['sent', 'retry', 'failed', 'skipped_no_consent']),
  transportMode: z.enum(ADS_CONVERSION_TRANSPORT_MODES),
  responseStatus: z.number().int().min(100).max(599).nullable().optional(),
  responseSummary: z.string().max(240).nullable().optional(),
  errorCode: z.string().min(1).max(64).nullable().optional(),
  nextAttemptAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type AdsConversionDeliveryRecordInput = z.infer<typeof zAdsConversionDeliveryRecordInput>;
