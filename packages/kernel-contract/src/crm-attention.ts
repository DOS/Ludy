// SPDX-License-Identifier: AGPL-3.0-only
// SG1 contact "Can chu y" (attention) list and per-member "Da xem" marks (#4993, docs/plan/crm.md 10.3).
// Items hold only a kind, a timestamp, and entity IDs, never customer or deal text.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const PARTY_ATTENTION_SEEN_KINDS = ['quote_viewed', 'quote_expiring', 'quote_unanswered', 'customer_replied'] as const;
export type PartyAttentionSeenKind = (typeof PARTY_ATTENTION_SEEN_KINDS)[number];

export const PARTY_ATTENTION_KINDS = [...PARTY_ATTENTION_SEEN_KINDS, 'mst_status_changed', 'customer_bounced'] as const;
export type PartyAttentionKind = (typeof PARTY_ATTENTION_KINDS)[number];

// Maximum items returned per contact attention query.
export const PARTY_ATTENTION_MAX = 10;
// Lookback window for first-party quote views and silence threshold for customer replies (in days).
export const PARTY_ATTENTION_DAYS = 7;

export const zPartyAttentionQuery = z.strictObject({
  partyId: zId,
});
export type PartyAttentionQuery = z.infer<typeof zPartyAttentionQuery>;

export const zPartyAttentionItem = z.strictObject({
  kind: z.enum(PARTY_ATTENTION_KINDS),
  targetId: zId,
  eventAt: z.iso.datetime({ offset: true }),
  partyId: zId,
  dealId: zId.nullable(),
  quoteId: zId.nullable(),
  nextStepId: zId.nullable(),
  conversationId: zId.nullable(),
});
export type PartyAttentionItem = z.infer<typeof zPartyAttentionItem>;

export const zPartyAttentionList = z.strictObject({
  items: z.array(zPartyAttentionItem).max(PARTY_ATTENTION_MAX),
});
export type PartyAttentionList = z.infer<typeof zPartyAttentionList>;

export const zPartyAttentionMarkSeen = z.strictObject({
  partyId: zId,
  kind: z.enum(PARTY_ATTENTION_SEEN_KINDS),
  targetId: zId,
  eventAt: z.iso.datetime({ offset: true }).optional(),
});
export type PartyAttentionMarkSeen = z.infer<typeof zPartyAttentionMarkSeen>;

export const zPartyAttentionSeen = z.strictObject({
  partyId: zId,
  kind: z.enum(PARTY_ATTENTION_SEEN_KINDS),
  targetId: zId,
  seenEventAt: z.iso.datetime({ offset: true }),
});
export type PartyAttentionSeen = z.infer<typeof zPartyAttentionSeen>;

// Quiet past customers for the CRM screen (#6831, configurable 7..90 days in #9751): works with AI off.
// Won deal, last contact older than configured quiet_customer_days (default 60), active email or Telegram thread, customer has not opted out.
export const zQuietCustomerItem = z.strictObject({
  partyId: zId,
  partyName: z.string(),
  dealId: zId,
  dealTitle: z.string(),
  dealAmount: z.string(),
  dealCurrency: z.string(),
  wonOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  conversationId: zId,
  channel: z.enum(['email', 'telegram']),
  lastContactOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  daysQuiet: z.number().int().min(7),
});
export type QuietCustomerItem = z.infer<typeof zQuietCustomerItem>;

export const zQuietCustomersList = z.strictObject({
  items: z.array(zQuietCustomerItem).max(100),
  thresholdDays: z.number().int().min(1),
});
export type QuietCustomersList = z.infer<typeof zQuietCustomersList>;

// Customers due back per booking type for the CRM Next steps screen (#8179): works with AI off.
export const zDueBackCustomerItem = z.strictObject({
  partyId: zId,
  partyName: z.string(),
  eventTypeId: zId,
  eventTypeTitle: z.string(),
  lastBookingId: zId,
  lastVisitOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  daysOverdue: z.number().int().min(0),
  visitCount: z.number().int().min(1),
  expectedGapDays: z.number().int().min(1),
  usesTypeDefault: z.boolean(),
  conversationId: zId.nullable(),
});
export type DueBackCustomerItem = z.infer<typeof zDueBackCustomerItem>;

export const zDueBackCustomersList = z.strictObject({
  items: z.array(zDueBackCustomerItem).max(100),
  overdueBufferDays: z.number().int().min(1),
  lookbackDays: z.number().int().min(1),
});
export type DueBackCustomersList = z.infer<typeof zDueBackCustomersList>;

export const zDueBackSnoozeInput = z.strictObject({
  bookingId: zId,
  days: z.union([z.literal(7), z.literal(14), z.literal(30)]),
});
export type DueBackSnoozeInput = z.infer<typeof zDueBackSnoozeInput>;

export const zDueBackSnoozed = z.strictObject({
  bookingId: zId,
  snoozedUntil: z.iso.datetime({ offset: true }),
});
export type DueBackSnoozed = z.infer<typeof zDueBackSnoozed>;
