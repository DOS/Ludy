// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for Group Classes, Workshops, and Capacity-Capped Event Registrations with Waitlist (Issue #12628, Wave H2).
// Existing 1-on-1 booking event types (maxAttendees = 1, waitlistEnabled = false) remain unchanged by default.
import { z } from 'zod';
import { zId } from './schemas.ts';

const GROUP_SESSION_LOCATION_KINDS = ['in_person', 'phone', 'video', 'google_meet'] as const;

export const GROUP_SESSION_MAX_ATTENDEES_MIN = 1;
export const GROUP_SESSION_MAX_ATTENDEES_MAX = 500;
export const GROUP_SESSION_DEPOSIT_PAYMENT_CODE_PATTERN = /^LUDYGS[A-Z0-9]{6,10}$/;

export const GROUP_SESSION_STATUSES = ['scheduled', 'cancelled', 'completed'] as const;
export type GroupSessionStatus = (typeof GROUP_SESSION_STATUSES)[number];

export const GROUP_SESSION_REGISTRATION_STATUSES = ['confirmed', 'waitlisted', 'cancelled', 'checked_in', 'no_show'] as const;
export type GroupSessionRegistrationStatus = (typeof GROUP_SESSION_REGISTRATION_STATUSES)[number];

export const GROUP_SESSION_REGISTRATION_SOURCES = ['public', 'staff'] as const;
export type GroupSessionRegistrationSource = (typeof GROUP_SESSION_REGISTRATION_SOURCES)[number];

export const GROUP_SESSION_DEPOSIT_STATUSES = ['none', 'pending', 'paid', 'waived'] as const;
export type GroupSessionDepositStatus = (typeof GROUP_SESSION_DEPOSIT_STATUSES)[number];

export const GROUP_SESSION_CHECK_IN_STATUSES = ['checked_in', 'no_show', 'confirmed'] as const;
export type GroupSessionCheckInStatus = (typeof GROUP_SESSION_CHECK_IN_STATUSES)[number];

export const GROUP_SESSION_AI_STATES = ['used', 'off', 'budget', 'busy', 'refused', 'failed'] as const;
export type GroupSessionAiState = (typeof GROUP_SESSION_AI_STATES)[number];

export const GROUP_SESSION_PROMO_CHANNELS = ['social', 'email'] as const;
export type GroupSessionPromoChannel = (typeof GROUP_SESSION_PROMO_CHANNELS)[number];

const zIsoDateTime = z.iso.datetime({ offset: true });
const zLocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const zPositiveDecimal = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/);
const zPublicSessionToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

// -----------------------------------------------------------------------------
// Public booking page projection (zero attendee PII: remainingSeats/maxAttendees only)
// -----------------------------------------------------------------------------
export const zPublicGroupSession = z.strictObject({
  id: zId,
  title: z.string(),
  description: z.string().nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
  locationKind: z.enum(GROUP_SESSION_LOCATION_KINDS),
  maxAttendees: z.number().int().min(1).max(GROUP_SESSION_MAX_ATTENDEES_MAX),
  confirmedCount: z.number().int().min(0),
  remainingSeats: z.number().int().min(0),
  waitlistEnabled: z.boolean(),
  waitlistCount: z.number().int().min(0),
  isFull: z.boolean(),
  joinsWaitlist: z.boolean().optional(),
});
export type PublicGroupSession = z.infer<typeof zPublicGroupSession>;

export const zPublicGroupSessionDepositVietQr = z.strictObject({
  status: z.enum(['pending', 'paid']),
  transferCode: z.string().regex(GROUP_SESSION_DEPOSIT_PAYMENT_CODE_PATTERN),
  amount: z.string().regex(/^\d{1,16}$/),
  currency: z.literal('VND'),
  bankCode: z.string().min(2).max(32).nullable(),
  accountNumber: z.string().min(4).max(40).nullable(),
  qrData: z.string().min(10).max(512).nullable(),
  paidAt: z.string().nullable(),
});
export type PublicGroupSessionDepositVietQr = z.infer<typeof zPublicGroupSessionDepositVietQr>;

export const zPublicGroupSessionDeposit = z.strictObject({
  status: z.enum(GROUP_SESSION_DEPOSIT_STATUSES),
  amount: zPositiveDecimal.nullable(),
  currency: z.string().min(3).max(8).nullable(),
  paymentCode: z.string().regex(GROUP_SESSION_DEPOSIT_PAYMENT_CODE_PATTERN).nullable(),
  expiresAt: z.string().nullable().optional(),
  paidAt: z.string().nullable(),
  bankNote: z.string().max(500).nullable(),
  vietQr: zPublicGroupSessionDepositVietQr.nullable(),
});
export type PublicGroupSessionDeposit = z.infer<typeof zPublicGroupSessionDeposit>;

export const zPublicGroupSessionRegisterInput = z.strictObject({
  sessionId: zId,
  name: z.string().trim().min(1).max(160),
  email: z.email().max(320),
  phone: z.string().trim().max(40).nullable().optional(),
  note: z.string().trim().max(1000).nullable().optional(),
});
export type PublicGroupSessionRegisterInput = z.infer<typeof zPublicGroupSessionRegisterInput>;

export const zPublicGroupSessionRegisterResult = z.strictObject({
  token: zPublicSessionToken,
  registrationId: zId,
  sessionId: zId,
  title: z.string(),
  startsAt: z.string(),
  endsAt: z.string(),
  locationKind: z.enum(GROUP_SESSION_LOCATION_KINDS),
  locationText: z.string().nullable(),
  status: z.enum(['confirmed', 'waitlisted']),
  waitlistPosition: z.number().int().min(1).nullable(),
  maxAttendees: z.number().int().min(1),
  confirmedCount: z.number().int().min(0),
  remainingSeats: z.number().int().min(0),
  deposit: zPublicGroupSessionDeposit.nullable(),
});
export type PublicGroupSessionRegisterResult = z.infer<typeof zPublicGroupSessionRegisterResult>;

export const zPublicGroupSessionStatusInput = z.strictObject({
  sessionToken: zPublicSessionToken,
});
export type PublicGroupSessionStatusInput = z.infer<typeof zPublicGroupSessionStatusInput>;

export const zPublicGroupSessionStatusResult = z.strictObject({
  sessionId: zId,
  title: z.string(),
  startsAt: z.string(),
  endsAt: z.string(),
  locationKind: z.enum(GROUP_SESSION_LOCATION_KINDS),
  locationText: z.string().nullable(),
  sessionStatus: z.enum(GROUP_SESSION_STATUSES),
  status: z.enum(GROUP_SESSION_REGISTRATION_STATUSES),
  waitlistPosition: z.number().int().min(1).nullable(),
  checkedInAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  maxAttendees: z.number().int().min(1),
  confirmedCount: z.number().int().min(0),
  remainingSeats: z.number().int().min(0),
  deposit: zPublicGroupSessionDeposit.nullable(),
});
export type PublicGroupSessionStatusResult = z.infer<typeof zPublicGroupSessionStatusResult>;

export const zPublicGroupSessionCancelInput = z.strictObject({
  sessionToken: zPublicSessionToken,
  action: z.literal('cancel'),
});
export type PublicGroupSessionCancelInput = z.infer<typeof zPublicGroupSessionCancelInput>;

export const zPublicGroupSessionCancelResult = z.strictObject({
  sessionId: zId,
  status: z.enum(GROUP_SESSION_REGISTRATION_STATUSES),
  cancelledAt: z.string().nullable(),
  maxAttendees: z.number().int().min(1),
  confirmedCount: z.number().int().min(0),
  remainingSeats: z.number().int().min(0),
});
export type PublicGroupSessionCancelResult = z.infer<typeof zPublicGroupSessionCancelResult>;

// -----------------------------------------------------------------------------
// Staff views & CRUD inputs
// -----------------------------------------------------------------------------
export const zGroupSessionView = z.strictObject({
  id: zId,
  eventTypeId: zId,
  eventTypeSlug: z.string(),
  eventTypeTitle: z.string(),
  hostUserId: zId,
  calendarEventId: zId.nullable(),
  title: z.string(),
  description: z.string().nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
  maxAttendees: z.number().int().min(1).max(GROUP_SESSION_MAX_ATTENDEES_MAX),
  waitlistEnabled: z.boolean(),
  locationKind: z.enum(GROUP_SESSION_LOCATION_KINDS),
  locationText: z.string().nullable(),
  status: z.enum(GROUP_SESSION_STATUSES),
  confirmedCount: z.number().int().min(0),
  checkedInCount: z.number().int().min(0),
  waitlistCount: z.number().int().min(0),
  noShowCount: z.number().int().min(0),
  remainingSeats: z.number().int().min(0),
  isFull: z.boolean(),
  underbooked48h: z.boolean(),
  cancelledAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GroupSessionView = z.infer<typeof zGroupSessionView>;

export const zGroupSessionEligiblePackOption = z.strictObject({
  packId: zId,
  name: z.string(),
  remainingSessions: z.number().int().min(0),
  totalSessions: z.number().int().min(1),
  expiresAt: z.string().nullable(),
});
export type GroupSessionEligiblePackOption = z.infer<typeof zGroupSessionEligiblePackOption>;

export const zGroupSessionRegistrationView = z.strictObject({
  id: zId,
  sessionId: zId,
  partyId: zId.nullable(),
  suggestedPartyId: zId.nullable().optional(),
  suggestedPartyName: z.string().nullable().optional(),
  visitorName: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  note: z.string().nullable(),
  status: z.enum(GROUP_SESSION_REGISTRATION_STATUSES),
  source: z.enum(GROUP_SESSION_REGISTRATION_SOURCES),
  waitlistPosition: z.number().int().min(1).nullable(),
  servicePackId: zId.nullable(),
  creditLedgerId: zId.nullable(),
  eligiblePacks: z.array(zGroupSessionEligiblePackOption),
  depositStatus: z.enum(GROUP_SESSION_DEPOSIT_STATUSES),
  depositAmount: z.string().nullable(),
  depositCurrency: z.string().nullable(),
  depositPaymentCode: z.string().nullable(),
  depositPaidAt: z.string().nullable(),
  checkedInAt: z.string().nullable(),
  promotedAt: z.string().nullable(),
  waitlistOfferedAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  createdAt: z.string(),
});
export type GroupSessionRegistrationView = z.infer<typeof zGroupSessionRegistrationView>;

export const zGroupSessionDetailView = z.strictObject({
  session: zGroupSessionView,
  registrations: z.array(zGroupSessionRegistrationView),
});
export type GroupSessionDetailView = z.infer<typeof zGroupSessionDetailView>;

export const zGroupSessionListInput = z.strictObject({
  eventTypeId: zId.optional(),
  period: z.enum(['upcoming', 'past', 'all']).optional(),
  status: z.enum(GROUP_SESSION_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type GroupSessionListInput = z.infer<typeof zGroupSessionListInput>;

export const zGroupSessionListResult = z.strictObject({
  sessions: z.array(zGroupSessionView),
});
export type GroupSessionListResult = z.infer<typeof zGroupSessionListResult>;

export const zGroupSessionGetInput = z.strictObject({
  sessionId: zId,
});
export type GroupSessionGetInput = z.infer<typeof zGroupSessionGetInput>;

export const zGroupSessionCreateInput = z.strictObject({
  eventTypeId: zId,
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  startsAt: zIsoDateTime,
  endsAt: zIsoDateTime.optional(),
  maxAttendees: z.number().int().min(2).max(GROUP_SESSION_MAX_ATTENDEES_MAX).optional(),
  waitlistEnabled: z.boolean().optional(),
  hostUserId: zId.optional(),
  locationKind: z.enum(GROUP_SESSION_LOCATION_KINDS).optional(),
  locationText: z.string().trim().max(500).nullable().optional(),
  blockHostCalendar: z.boolean().optional(),
});
export type GroupSessionCreateInput = z.infer<typeof zGroupSessionCreateInput>;

export const zGroupSessionUpdateInput = z.strictObject({
  sessionId: zId,
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  startsAt: zIsoDateTime.optional(),
  endsAt: zIsoDateTime.optional(),
  maxAttendees: z.number().int().min(2).max(GROUP_SESSION_MAX_ATTENDEES_MAX).optional(),
  waitlistEnabled: z.boolean().optional(),
  locationKind: z.enum(GROUP_SESSION_LOCATION_KINDS).optional(),
  locationText: z.string().trim().max(500).nullable().optional(),
});
export type GroupSessionUpdateInput = z.infer<typeof zGroupSessionUpdateInput>;

export const zGroupSessionCancelInput = z.strictObject({
  sessionId: zId,
});
export type GroupSessionCancelInput = z.infer<typeof zGroupSessionCancelInput>;

export const zGroupSessionRegisterStaffInput = z.strictObject({
  sessionId: zId,
  partyId: zId.nullable().optional(),
  visitorName: z.string().trim().min(1).max(160),
  email: z.email().max(320),
  phone: z.string().trim().max(40).nullable().optional(),
  note: z.string().trim().max(1000).nullable().optional(),
  allowWaitlist: z.boolean().optional(),
});
export type GroupSessionRegisterStaffInput = z.infer<typeof zGroupSessionRegisterStaffInput>;

export const zGroupSessionCancelRegistrationInput = z.strictObject({
  registrationId: zId,
});
export type GroupSessionCancelRegistrationInput = z.infer<typeof zGroupSessionCancelRegistrationInput>;

export const zGroupSessionCheckInInput = z.strictObject({
  registrationId: zId,
  status: z.enum(GROUP_SESSION_CHECK_IN_STATUSES),
  partyId: zId.nullable().optional(),
  redeemServicePackId: zId.nullable().optional(),
  undoServicePackCredit: z.boolean().optional(),
});
export type GroupSessionCheckInInput = z.infer<typeof zGroupSessionCheckInInput>;

export const zGroupSessionPromoteWaitlistInput = z.strictObject({
  registrationId: zId,
});
export type GroupSessionPromoteWaitlistInput = z.infer<typeof zGroupSessionPromoteWaitlistInput>;

export const zGroupSessionMarkDepositPaidInput = z.strictObject({
  registrationId: zId,
  waive: z.boolean().optional(),
});
export type GroupSessionMarkDepositPaidInput = z.infer<typeof zGroupSessionMarkDepositPaidInput>;

// -----------------------------------------------------------------------------
// Dy waitlist offer draft & R2 send + Uy workshop promo copy draft
// -----------------------------------------------------------------------------
export const zGroupSessionWaitlistOfferDraftInput = z.strictObject({
  registrationId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type GroupSessionWaitlistOfferDraftInput = z.infer<typeof zGroupSessionWaitlistOfferDraftInput>;

export const zGroupSessionWaitlistOfferDraftResult = z.strictObject({
  registrationId: zId,
  sessionId: zId,
  ai: z.enum(GROUP_SESSION_AI_STATES),
  tainted: z.boolean(),
  subject: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
  remainingSeats: z.number().int().min(0),
  maxAttendees: z.number().int().min(1),
});
export type GroupSessionWaitlistOfferDraftResult = z.infer<typeof zGroupSessionWaitlistOfferDraftResult>;

export const zGroupSessionSendWaitlistOfferInput = z.strictObject({
  registrationId: zId,
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(4000),
  locale: z.enum(['vi', 'en']).optional(),
});
export type GroupSessionSendWaitlistOfferInput = z.infer<typeof zGroupSessionSendWaitlistOfferInput>;

export const zGroupSessionSendWaitlistOfferResult = z.strictObject({
  registrationId: zId,
  sessionId: zId,
  mailMessageId: zId,
  offeredAt: z.string(),
});
export type GroupSessionSendWaitlistOfferResult = z.infer<typeof zGroupSessionSendWaitlistOfferResult>;

export const zGroupSessionPromoDraftInput = z.strictObject({
  sessionId: zId,
  channel: z.enum(GROUP_SESSION_PROMO_CHANNELS),
  language: z.enum(['vi', 'en']).optional(),
  audienceNote: z.string().trim().max(300).optional(),
});
export type GroupSessionPromoDraftInput = z.infer<typeof zGroupSessionPromoDraftInput>;

export const zGroupSessionPromoDraftResult = z.strictObject({
  sessionId: zId,
  channel: z.enum(GROUP_SESSION_PROMO_CHANNELS),
  ai: z.enum(GROUP_SESSION_AI_STATES),
  tainted: z.boolean(),
  headline: z.string().min(1).max(200),
  body: z.string().min(1).max(2500),
  ctaLabel: z.string().min(1).max(80),
  bookingPath: z.string().min(1).max(200),
});
export type GroupSessionPromoDraftResult = z.infer<typeof zGroupSessionPromoDraftResult>;

// -----------------------------------------------------------------------------
// Zero-PII MCP read & Dy wake read
// -----------------------------------------------------------------------------
export const zMcpGroupSessionsInput = z.strictObject({
  filter: z.enum(['all', 'underbooked_48h', 'waitlist_opening']).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type McpGroupSessionsInput = z.infer<typeof zMcpGroupSessionsInput>;

export const zMcpGroupSessionSummary = z.strictObject({
  sessionId: zId,
  eventTypeId: zId,
  startsAt: z.string(),
  endsAt: z.string(),
  status: z.enum(GROUP_SESSION_STATUSES),
  maxAttendees: z.number().int().min(1),
  confirmedCount: z.number().int().min(0),
  remainingSeats: z.number().int().min(0),
  waitlistEnabled: z.boolean(),
  waitlistCount: z.number().int().min(0),
  nextWaitlistRegistrationId: zId.nullable(),
  hasWaitlistOpening: z.boolean(),
  underbooked48h: z.boolean(),
});
export type McpGroupSessionSummary = z.infer<typeof zMcpGroupSessionSummary>;

export const zMcpGroupSessionsResult = z.strictObject({
  sessions: z.array(zMcpGroupSessionSummary),
  underbooked48hCount: z.number().int().min(0),
  waitlistOpeningCount: z.number().int().min(0),
  tainted: z.literal(true),
});
export type McpGroupSessionsResult = z.infer<typeof zMcpGroupSessionsResult>;

export const zEngageWakeGroupSessionOpeningItem = z.strictObject({
  sessionId: zId,
  eventTypeId: zId,
  registrationId: zId,
  partyId: zId.nullable().optional(),
  openedOn: zLocalDate,
});
export type EngageWakeGroupSessionOpeningItem = z.infer<typeof zEngageWakeGroupSessionOpeningItem>;

export const zEngageWakeGroupSessions = z.strictObject({
  openings: z.array(zEngageWakeGroupSessionOpeningItem).max(100),
  underbooked48h: z
    .array(
      z.strictObject({
        sessionId: zId,
        eventTypeId: zId,
        startsOn: zLocalDate,
        remainingSeats: z.number().int().min(1),
        maxAttendees: z.number().int().min(2),
      }),
    )
    .max(100),
});
export type EngageWakeGroupSessions = z.infer<typeof zEngageWakeGroupSessions>;
