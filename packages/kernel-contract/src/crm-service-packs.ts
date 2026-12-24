// SPDX-License-Identifier: AGPL-3.0-only
// Prepaid Service Packages and Session Credit Packs contracts (#12506, Wave G2):
//   - Package templates (name, sessions, NUMERIC price decimal string, currency, optional validity_days, eligible event types).
//   - Customer service packs and append-only session credit ledger (grant, redeem, undo, expire, adjust).
//   - Deterministic attention rules (<= 20% or <= 2 sessions remaining, or <= 14 days before expiry) shared across
//     AI-off CRM views, zero-PII Dy wake signals (`engage.pack_low_or_expiring`), and R2 renewal outreach.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const SERVICE_PACK_STATUSES = ['active', 'exhausted', 'expired', 'cancelled'] as const;
export type ServicePackStatus = (typeof SERVICE_PACK_STATUSES)[number];
export const zServicePackStatus = z.enum(SERVICE_PACK_STATUSES);

export const SESSION_CREDIT_ENTRY_KINDS = ['grant', 'redeem', 'undo', 'expire', 'adjust'] as const;
export type SessionCreditEntryKind = (typeof SESSION_CREDIT_ENTRY_KINDS)[number];
export const zSessionCreditEntryKind = z.enum(SESSION_CREDIT_ENTRY_KINDS);

export const SESSION_CREDIT_REASON_CODES = [
  'manual_grant',
  'order_grant',
  'quote_grant',
  'booking_attended',
  'staff_checkin',
  'staff_undo',
  'pack_expired',
  'manual_adjustment',
] as const;
export type SessionCreditReasonCode = (typeof SESSION_CREDIT_REASON_CODES)[number];
export const zSessionCreditReasonCode = z.enum(SESSION_CREDIT_REASON_CODES);

export const SERVICE_PACK_WAKE_REASONS = ['low_sessions', 'expiring_soon', 'both'] as const;
export type ServicePackWakeReason = (typeof SERVICE_PACK_WAKE_REASONS)[number];
export const zServicePackWakeReason = z.enum(SERVICE_PACK_WAKE_REASONS);

export const SERVICE_PACK_RENEWAL_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type ServicePackRenewalAiState = (typeof SERVICE_PACK_RENEWAL_AI_STATES)[number];

export const SERVICE_PACK_LOW_SESSIONS_MIN = 2;
export const SERVICE_PACK_LOW_RATIO = 0.2;
export const SERVICE_PACK_EXPIRING_SOON_DAYS = 14;
export const SERVICE_PACK_MAX_SESSIONS = 1000;
export const SERVICE_PACK_MAX_VALIDITY_DAYS = 3650;
export const SERVICE_PACK_MAX_ELIGIBLE_EVENT_TYPES = 50;
export const SERVICE_PACK_NAME_MAX = 120;
export const SERVICE_PACK_NOTES_MAX = 1000;
export const SERVICE_PACK_LIST_MAX = 100;
export const SERVICE_PACK_LEDGER_LIMIT = 100;

const noNul = (value: string) => !value.includes('\0');
const zNonNegativeMoney = z.string().trim().regex(/^\d{1,16}(?:\.\d{1,4})?$/, 'non-negative decimal string');
const zCurrency = z.string().trim().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code');

export function isServicePackLowSessions(remainingSessions: number, totalSessions: number): boolean {
  if (remainingSessions <= 0 || totalSessions <= 0) return false;
  const threshold = Math.max(SERVICE_PACK_LOW_SESSIONS_MIN, Math.ceil(totalSessions * SERVICE_PACK_LOW_RATIO));
  return remainingSessions <= threshold;
}

export function daysUntilPackExpiry(expiresAt: Date | string | null, nowMs = Date.now()): number | null {
  if (!expiresAt) return null;
  const ms = typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt.getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.ceil((ms - nowMs) / 86_400_000);
}

export function effectiveServicePackStatus(
  status: ServicePackStatus,
  remainingSessions: number,
  expiresAt: Date | string | null,
  nowMs = Date.now(),
): ServicePackStatus {
  if (status === 'cancelled' || status === 'expired') return status;
  if (expiresAt) {
    const expMs = typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt.getTime();
    if (Number.isFinite(expMs) && expMs <= nowMs) return 'expired';
  }
  if (remainingSessions <= 0) return 'exhausted';
  return 'active';
}

export function computeServicePackAttentionReason(
  status: ServicePackStatus,
  remainingSessions: number,
  totalSessions: number,
  expiresAt: Date | string | null,
  nowMs = Date.now(),
): ServicePackWakeReason | null {
  const effective = effectiveServicePackStatus(status, remainingSessions, expiresAt, nowMs);
  if (effective !== 'active') return null;
  const isLow = isServicePackLowSessions(remainingSessions, totalSessions);
  const daysLeft = daysUntilPackExpiry(expiresAt, nowMs);
  const isExpiring = daysLeft !== null && daysLeft > 0 && daysLeft <= SERVICE_PACK_EXPIRING_SOON_DAYS;
  if (isLow && isExpiring) return 'both';
  if (isLow) return 'low_sessions';
  if (isExpiring) return 'expiring_soon';
  return null;
}

// ---------------------------------------------------------------------------
// Package Templates
// ---------------------------------------------------------------------------
export const zServicePackTemplateView = z.strictObject({
  id: zId,
  name: z.string(),
  totalSessions: z.number().int().min(1),
  price: z.string(),
  currency: zCurrency,
  validityDays: z.number().int().min(1).nullable(),
  eligibleEventTypeIds: z.array(zId),
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ServicePackTemplateView = z.infer<typeof zServicePackTemplateView>;

export const zServicePackTemplateListInput = z.strictObject({
  activeOnly: z.boolean().optional(),
});
export type ServicePackTemplateListInput = z.infer<typeof zServicePackTemplateListInput>;

export const zServicePackTemplateListResult = z.strictObject({
  templates: z.array(zServicePackTemplateView),
});
export type ServicePackTemplateListResult = z.infer<typeof zServicePackTemplateListResult>;

export const zServicePackTemplateCreateInput = z.strictObject({
  name: z.string().trim().min(1).max(SERVICE_PACK_NAME_MAX).refine(noNul, 'no NUL character'),
  totalSessions: z.number().int().min(1).max(SERVICE_PACK_MAX_SESSIONS),
  price: zNonNegativeMoney,
  currency: zCurrency.default('VND'),
  validityDays: z.number().int().min(1).max(SERVICE_PACK_MAX_VALIDITY_DAYS).nullable().optional(),
  eligibleEventTypeIds: z.array(zId).max(SERVICE_PACK_MAX_ELIGIBLE_EVENT_TYPES).optional(),
});
export type ServicePackTemplateCreateInput = z.infer<typeof zServicePackTemplateCreateInput>;

export const zServicePackTemplateUpdateInput = z.strictObject({
  templateId: zId,
  name: z.string().trim().min(1).max(SERVICE_PACK_NAME_MAX).refine(noNul, 'no NUL character').optional(),
  totalSessions: z.number().int().min(1).max(SERVICE_PACK_MAX_SESSIONS).optional(),
  price: zNonNegativeMoney.optional(),
  currency: zCurrency.optional(),
  validityDays: z.number().int().min(1).max(SERVICE_PACK_MAX_VALIDITY_DAYS).nullable().optional(),
  eligibleEventTypeIds: z.array(zId).max(SERVICE_PACK_MAX_ELIGIBLE_EVENT_TYPES).optional(),
  active: z.boolean().optional(),
});
export type ServicePackTemplateUpdateInput = z.infer<typeof zServicePackTemplateUpdateInput>;

export const zServicePackTemplateToggleInput = z.strictObject({
  templateId: zId,
  active: z.boolean(),
});
export type ServicePackTemplateToggleInput = z.infer<typeof zServicePackTemplateToggleInput>;

// ---------------------------------------------------------------------------
// Customer Service Packs & Append-Only Session Credit Ledger
// ---------------------------------------------------------------------------
export const zSessionCreditLedgerEntryView = z.strictObject({
  id: zId,
  packId: zId,
  partyId: zId,
  bookingId: zId.nullable(),
  entryKind: zSessionCreditEntryKind,
  delta: z.number().int(),
  balanceAfter: z.number().int().min(0),
  reversedEntryId: zId.nullable(),
  reversedByEntryId: zId.nullable(),
  reasonCode: zSessionCreditReasonCode.nullable(),
  actorUserId: zId.nullable(),
  occurredAt: z.string(),
});
export type SessionCreditLedgerEntryView = z.infer<typeof zSessionCreditLedgerEntryView>;

export const zCustomerServicePackView = z.strictObject({
  id: zId,
  partyId: zId,
  partyKind: z.enum(['person', 'organization']).nullable(),
  partyName: z.string().nullable(),
  partyEmail: z.string().nullable(),
  templateId: zId.nullable(),
  salesOrderId: zId.nullable(),
  quoteId: zId.nullable(),
  name: z.string(),
  totalSessions: z.number().int().min(1),
  remainingSessions: z.number().int().min(0),
  price: z.string(),
  currency: zCurrency,
  eligibleEventTypeIds: z.array(zId),
  grantedAt: z.string(),
  expiresAt: z.string().nullable(),
  status: zServicePackStatus,
  effectiveStatus: zServicePackStatus,
  attentionReason: zServicePackWakeReason.nullable(),
  daysUntilExpiry: z.number().int().nullable(),
  notes: z.string().nullable(),
  renewalRemindedAt: z.string().nullable(),
  latestReversibleRedeemId: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CustomerServicePackView = z.infer<typeof zCustomerServicePackView>;

export const zCustomerServicePackDetail = z.strictObject({
  pack: zCustomerServicePackView,
  ledger: z.array(zSessionCreditLedgerEntryView),
});
export type CustomerServicePackDetail = z.infer<typeof zCustomerServicePackDetail>;

export const SERVICE_PACK_LIST_FILTERS = ['all', 'active', 'attention'] as const;
export type ServicePackListFilter = (typeof SERVICE_PACK_LIST_FILTERS)[number];

export const zServicePackListInput = z.strictObject({
  partyId: zId.optional(),
  filter: z.enum(SERVICE_PACK_LIST_FILTERS).optional(),
  limit: z.number().int().min(1).max(SERVICE_PACK_LIST_MAX).optional(),
});
export type ServicePackListInput = z.infer<typeof zServicePackListInput>;

export const zServicePackListResult = z.strictObject({
  packs: z.array(zCustomerServicePackView),
  attentionCount: z.number().int().min(0),
});
export type ServicePackListResult = z.infer<typeof zServicePackListResult>;

export const zServicePackGetInput = z.strictObject({
  packId: zId,
});
export type ServicePackGetInput = z.infer<typeof zServicePackGetInput>;

export const zServicePackGrantInput = z
  .strictObject({
    partyId: zId,
    templateId: zId.optional(),
    salesOrderId: zId.optional(),
    quoteId: zId.optional(),
    name: z.string().trim().min(1).max(SERVICE_PACK_NAME_MAX).refine(noNul, 'no NUL character').optional(),
    totalSessions: z.number().int().min(1).max(SERVICE_PACK_MAX_SESSIONS).optional(),
    price: zNonNegativeMoney.optional(),
    currency: zCurrency.optional(),
    validityDays: z.number().int().min(1).max(SERVICE_PACK_MAX_VALIDITY_DAYS).nullable().optional(),
    eligibleEventTypeIds: z.array(zId).max(SERVICE_PACK_MAX_ELIGIBLE_EVENT_TYPES).optional(),
    notes: z.string().trim().max(SERVICE_PACK_NOTES_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  })
  .superRefine((input, ctx) => {
    if (!input.templateId) {
      if (!input.name) {
        ctx.addIssue({ code: 'custom', path: ['name'], message: 'name is required when templateId is omitted' });
      }
      if (input.totalSessions === undefined) {
        ctx.addIssue({ code: 'custom', path: ['totalSessions'], message: 'totalSessions is required when templateId is omitted' });
      }
    }
  });
export type ServicePackGrantInput = z.infer<typeof zServicePackGrantInput>;

export const zServicePackRedeemInput = z.strictObject({
  packId: zId,
  bookingId: zId.optional(),
  count: z.number().int().min(1).max(20).optional(),
  reasonCode: z.enum(['staff_checkin', 'booking_attended']).optional(),
});
export type ServicePackRedeemInput = z.infer<typeof zServicePackRedeemInput>;

export const zServicePackRedeemResult = z.strictObject({
  pack: zCustomerServicePackView,
  entry: zSessionCreditLedgerEntryView,
});
export type ServicePackRedeemResult = z.infer<typeof zServicePackRedeemResult>;

export const zServicePackUndoInput = z.strictObject({
  packId: zId,
  ledgerEntryId: zId,
});
export type ServicePackUndoInput = z.infer<typeof zServicePackUndoInput>;

export const zServicePackAdjustInput = z.strictObject({
  packId: zId,
  delta: z
    .number()
    .int()
    .min(-SERVICE_PACK_MAX_SESSIONS)
    .max(SERVICE_PACK_MAX_SESSIONS)
    .refine((v) => v !== 0, 'delta must be non-zero'),
});
export type ServicePackAdjustInput = z.infer<typeof zServicePackAdjustInput>;

export const zServicePackCancelInput = z.strictObject({
  packId: zId,
});
export type ServicePackCancelInput = z.infer<typeof zServicePackCancelInput>;

// ---------------------------------------------------------------------------
// Renewal Draft (AI-assisted with 100% AI-off deterministic fallback) & R2 Send
// ---------------------------------------------------------------------------
export const zServicePackRenewalDraftInput = z.strictObject({
  packId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ServicePackRenewalDraftInput = z.infer<typeof zServicePackRenewalDraftInput>;

export const zServicePackRenewalDraftResult = z.strictObject({
  packId: zId,
  ai: z.enum(SERVICE_PACK_RENEWAL_AI_STATES),
  tainted: z.boolean(),
  subject: z.string(),
  body: z.string(),
  remainingSessions: z.number().int().min(0),
  totalSessions: z.number().int().min(1),
  expiresAt: z.string().nullable(),
});
export type ServicePackRenewalDraftResult = z.infer<typeof zServicePackRenewalDraftResult>;

export const zServicePackSendRenewalInput = z.strictObject({
  packId: zId,
  subject: z.string().trim().min(1).max(200).refine(noNul, 'no NUL character').optional(),
  body: z.string().trim().min(1).max(2000).refine(noNul, 'no NUL character').optional(),
  createQuote: z.boolean().optional(),
});
export type ServicePackSendRenewalInput = z.infer<typeof zServicePackSendRenewalInput>;

export const zServicePackSendRenewalResult = z.strictObject({
  packId: zId,
  mailId: zId,
  quoteId: zId.nullable(),
  renewalRemindedAt: z.string(),
});
export type ServicePackSendRenewalResult = z.infer<typeof zServicePackSendRenewalResult>;

// ---------------------------------------------------------------------------
// Zero-PII MCP Read & Wake Read Contracts
// ---------------------------------------------------------------------------
export const zMcpServicePacksInput = z.strictObject({
  partyId: zId.optional(),
  filter: z.enum(SERVICE_PACK_LIST_FILTERS).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type McpServicePacksInput = z.infer<typeof zMcpServicePacksInput>;

export const zMcpServicePackItem = z.strictObject({
  packId: zId,
  partyId: zId,
  templateId: zId.nullable(),
  name: z.string(),
  totalSessions: z.number().int().min(1),
  remainingSessions: z.number().int().min(0),
  price: z.string(),
  currency: zCurrency,
  eligibleEventTypeIds: z.array(zId),
  status: zServicePackStatus,
  attentionReason: zServicePackWakeReason.nullable(),
  grantedAt: z.string(),
  expiresAt: z.string().nullable(),
  renewalRemindedAt: z.string().nullable(),
});
export type McpServicePackItem = z.infer<typeof zMcpServicePackItem>;

export const zMcpServicePacksResult = z.strictObject({
  packs: z.array(zMcpServicePackItem),
  attentionCount: z.number().int().min(0),
  tainted: z.literal(true),
});
export type McpServicePacksResult = z.infer<typeof zMcpServicePacksResult>;

export const zEngageWakeServicePacks = z.strictObject({
  packs: z
    .array(
      z.strictObject({
        packId: zId,
        partyId: zId,
        reason: zServicePackWakeReason,
        asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .max(100),
});
export type EngageWakeServicePacks = z.infer<typeof zEngageWakeServicePacks>;
