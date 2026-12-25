// The crm module's booking slice (issue #1314, plan docs/plan/calendar.md): event types, the kinds of meeting a client
// books with a member on a public page (C3, #1318). The slot rules they carry feed freeSlots() in calendar.ts.
import { z } from 'zod';
import { isTimeZone } from './calendar.ts';
import { zPublicUtmInputShape } from './crm-attribution.ts';
import { zPublicVerifiedTestimonial } from './crm-feedback.ts';
import {
  GROUP_SESSION_MAX_ATTENDEES_MAX,
  GROUP_SESSION_MAX_ATTENDEES_MIN,
  zPublicGroupSession,
} from './crm-group-sessions.ts';
import { DEAL_STAGE_KINDS } from './crm-deals.ts';
import { zPublicPaymentCollectionView } from './payment-collection.ts';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

// google_meet (C7, #1375): the meeting link is made for each booking through the host's Google connection; the fixed link in the type's location, when one
// is set, is the fallback.
export const EVENT_TYPE_LOCATION_KINDS = ['in_person', 'phone', 'video', 'google_meet'] as const;
export type EventTypeLocationKind = (typeof EVENT_TYPE_LOCATION_KINDS)[number];

// Who hosts a booking (#1373): the lead host alone; one free host of the team (round-robin); or every host together
// (collective). A team type names 1 to EVENT_TYPE_CO_HOSTS_MAX co-hosts beside its lead host.
export const EVENT_TYPE_ASSIGNMENTS = ['single', 'round_robin', 'collective'] as const;
export type EventTypeAssignment = (typeof EVENT_TYPE_ASSIGNMENTS)[number];
export const EVENT_TYPE_CO_HOSTS_MAX = 9;
export const EVENT_TYPE_DUE_BACK_DAYS_MAX = 365;

// Opt-in VND booking deposit constants (#12388, Wave F2).
export const BOOKING_DEPOSIT_PAYMENT_CODE_PREFIX = 'LDYDL' as const;
export const BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN = /^LDYDL[A-Z0-9]{8}$/;
export const BOOKING_DEPOSIT_STATUSES = ['none', 'pending', 'proposed', 'paid', 'expired', 'late_received', 'refund_marked'] as const;
export type BookingDepositStatus = (typeof BOOKING_DEPOSIT_STATUSES)[number];
export const BOOKING_DEPOSIT_MATCH_SOURCES = ['bank_feed', 'payment_collection'] as const;
export type BookingDepositMatchSource = (typeof BOOKING_DEPOSIT_MATCH_SOURCES)[number];
export const BOOKING_DEPOSIT_PAID_SOURCES = ['bank_feed', 'payment_collection', 'manual'] as const;
export type BookingDepositPaidSource = (typeof BOOKING_DEPOSIT_PAID_SOURCES)[number];
export const BOOKING_DEPOSIT_HOLD_MIN = 10;
export const BOOKING_DEPOSIT_HOLD_MAX = 1440;
export const BOOKING_DEPOSIT_HOLD_DEFAULT = 30;
export const BOOKING_DEPOSIT_REMINDER_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type BookingDepositReminderAiState = (typeof BOOKING_DEPOSIT_REMINDER_AI_STATES)[number];
const zBookingDepositVndInt = z
  .string()
  .trim()
  .regex(/^[1-9]\d{0,15}$/, 'positive integer VND amount');

export const EVENT_TYPE_SLUG_MAX = 60;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A slug from a title: lower case, Vietnamese marks dropped, words joined by hyphens ("Tư vấn thuế" → "tu-van-thue"). */
export function slugOf(title: string): string {
  return title
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, EVENT_TYPE_SLUG_MAX)
    .replace(/-+$/g, '');
}

const zEventTypeBase = z.strictObject({
  slug: z.string().trim().max(EVENT_TYPE_SLUG_MAX).regex(SLUG, 'lower-case letters, digits and single hyphens'),
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullable(),
  durationMin: z.number().int().min(5).max(480),
  bufferBeforeMin: z.number().int().min(0).max(240),
  bufferAfterMin: z.number().int().min(0).max(240),
  minNoticeMin: z.number().int().min(0).max(43_200),
  horizonDays: z.number().int().min(1).max(365),
  dailyLimit: z.number().int().min(1).max(50).nullable(),
  locationKind: z.enum(EVENT_TYPE_LOCATION_KINDS),
  locationValue: z.string().trim().max(500).nullable(),
  hostUserId: zId,
  assignment: z.enum(EVENT_TYPE_ASSIGNMENTS).default('single'),
  coHostUserIds: z.array(zId).max(EVENT_TYPE_CO_HOSTS_MAX).default([]),
  // Optional positive return cadence in days (#8179): overrides the customer's personal previous gap (and works after a single attended booking).
  dueBackDays: z.number().int().min(1).max(EVENT_TYPE_DUE_BACK_DAYS_MAX).nullable().default(null),
  // Opt-in VND deposit hold settings (#12388, Wave F2): defaults off so one-click zero-setup event types stay unchanged.
  depositRequired: z.boolean().optional(),
  depositAmount: zBookingDepositVndInt.nullable().optional(),
  depositCurrency: z.literal('VND').optional(),
  depositHoldMinutes: z.number().int().min(BOOKING_DEPOSIT_HOLD_MIN).max(BOOKING_DEPOSIT_HOLD_MAX).optional(),
  // Opt-in group class / workshop capacity & waitlist settings (#12628, Wave H2): defaults to 1-on-1 (maxAttendees = 1, waitlistEnabled = false).
  maxAttendees: z.number().int().min(GROUP_SESSION_MAX_ATTENDEES_MIN).max(GROUP_SESSION_MAX_ATTENDEES_MAX).optional(),
  waitlistEnabled: z.boolean().optional(),
});

function validateEventTypeDeposit(
  val: z.infer<typeof zEventTypeBase>,
  ctx: z.RefinementCtx,
): void {
  const required = val.depositRequired === true;
  if (required) {
    if (!val.depositAmount) {
      ctx.addIssue({ code: 'custom', path: ['depositAmount'], message: 'depositAmount is required when depositRequired is true' });
    }
    if (val.depositCurrency !== undefined && val.depositCurrency !== 'VND') {
      ctx.addIssue({ code: 'custom', path: ['depositCurrency'], message: 'depositCurrency must be VND' });
    }
  } else if (val.depositAmount !== undefined && val.depositAmount !== null) {
    ctx.addIssue({ code: 'custom', path: ['depositAmount'], message: 'depositAmount must be omitted when depositRequired is false' });
  }
  const maxAttendees = val.maxAttendees ?? 1;
  if (val.waitlistEnabled === true && maxAttendees <= 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['waitlistEnabled'],
      message: 'waitlistEnabled requires maxAttendees > 1',
    });
  }
}

export const zEventTypeInput = zEventTypeBase.superRefine(validateEventTypeDeposit);
export type EventTypeInput = z.infer<typeof zEventTypeInput>;

export const zEventType = zEventTypeBase.extend({
  id: zId,
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EventType = z.infer<typeof zEventType>;

export const zEventTypeUpdate = zEventTypeBase.extend({ eventTypeId: zId }).superRefine(validateEventTypeDeposit);
export const zEventTypeSetActive = z.strictObject({ eventTypeId: zId, active: z.boolean() });

// One-click booking defaults for a one-person shop (#8207): 30 minutes, 2 hours notice, 30-day horizon,
// default weekday working hours (workingHoursOf fallback), in-person format, title and slug from the org.
export const DEFAULT_BOOKING_DURATION_MIN = 30;
export const DEFAULT_BOOKING_MIN_NOTICE_MIN = 120;
export const DEFAULT_BOOKING_HORIZON_DAYS = 30;
export const DEFAULT_BOOKING_LOCATION_KIND: EventTypeLocationKind = 'in_person';
export const DEFAULT_BOOKING_SLUG_FALLBACK = 'lich-hen-30-phut';
export const DEFAULT_BOOKING_TITLE_FALLBACK = 'Lịch hẹn 30 phút';

// Safe location kinds an AI coworker may propose without depending on the host's personal Google OAuth grant.
export const BOOKING_TYPE_PROPOSAL_LOCATION_KINDS = ['in_person', 'phone', 'video'] as const;
export type BookingTypeProposalLocationKind = (typeof BOOKING_TYPE_PROPOSAL_LOCATION_KINDS)[number];

// Strict input for Dy's `ludy_booking_type_create` MCP proposal tool (#8207): every field is optional so `{}`
// proposes the org's one-click 30-minute default, hosted by the approving owner or admin.
export const zBookingTypeCreateProposal = z.strictObject({
  title: z.string().trim().min(1).max(120).optional(),
  slug: z.string().trim().max(EVENT_TYPE_SLUG_MAX).regex(SLUG, 'lower-case letters, digits and single hyphens').optional(),
  durationMin: z.number().int().min(5).max(480).optional(),
  minNoticeMin: z.number().int().min(0).max(43_200).optional(),
  horizonDays: z.number().int().min(1).max(365).optional(),
  locationKind: z.enum(BOOKING_TYPE_PROPOSAL_LOCATION_KINDS).optional(),
  locationValue: z.string().trim().max(500).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
});
export type BookingTypeCreateProposal = z.infer<typeof zBookingTypeCreateProposal>;

/** Returns a slug not colliding with `existingSlugs` (case-insensitive), appending `-2`, `-3`, ... within 60 chars. */
export function uniqueEventTypeSlug(base: string, existingSlugs: readonly string[] = []): string {
  const clean = slugOf(base) || DEFAULT_BOOKING_SLUG_FALLBACK;
  const taken = new Set(existingSlugs.map((s) => s.toLowerCase()));
  if (!taken.has(clean)) return clean;
  for (let n = 2; n < 10_000; n++) {
    const suffix = `-${n}`;
    const stem = clean.slice(0, EVENT_TYPE_SLUG_MAX - suffix.length).replace(/-+$/g, '') || 'lich-hen';
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return clean;
}

/** Builds the one-click default 30-minute event type input from the org name and slug (#8207). */
export function defaultBookingEventTypeInput(params: {
  orgName: string;
  orgSlug?: string;
  hostUserId: string;
  existingSlugs?: readonly string[];
}): EventTypeInput {
  const trimmedName = params.orgName.trim();
  const title = trimmedName
    ? (/^lịch hẹn\b/i.test(trimmedName) ? trimmedName : `Lịch hẹn ${trimmedName}`).slice(0, 120)
    : DEFAULT_BOOKING_TITLE_FALLBACK;
  const baseSlug = slugOf(trimmedName) || (params.orgSlug ? slugOf(params.orgSlug) : '') || DEFAULT_BOOKING_SLUG_FALLBACK;
  const slug = uniqueEventTypeSlug(baseSlug, params.existingSlugs);
  return {
    slug,
    title,
    description: null,
    durationMin: DEFAULT_BOOKING_DURATION_MIN,
    bufferBeforeMin: 0,
    bufferAfterMin: 0,
    minNoticeMin: DEFAULT_BOOKING_MIN_NOTICE_MIN,
    horizonDays: DEFAULT_BOOKING_HORIZON_DAYS,
    dailyLimit: null,
    dueBackDays: null,
    locationKind: DEFAULT_BOOKING_LOCATION_KIND,
    locationValue: null,
    hostUserId: params.hostUserId,
    assignment: 'single',
    coHostUserIds: [],
  };
}

/** Resolves an optional MCP booking type proposal payload against the org's one-click defaults (#8207). */
export function resolveBookingTypeCreateInput(params: {
  orgName: string;
  orgSlug?: string;
  hostUserId: string;
  existingSlugs?: readonly string[];
  proposal?: Partial<BookingTypeCreateProposal>;
}): EventTypeInput {
  const defaults = defaultBookingEventTypeInput(params);
  const p = params.proposal;
  if (!p) return defaults;
  const hasTitle = typeof p.title === 'string' && p.title.trim() !== '';
  const title = hasTitle ? p.title!.trim().slice(0, 120) : defaults.title;
  // Keep an explicit slug verbatim so crm.event_type.create refuses collisions with EVENT_TYPE_SLUG_TAKEN;
  // when omitted, derive a unique slug from the proposed title or org name.
  const slug =
    typeof p.slug === 'string' && p.slug.trim() !== ''
      ? p.slug.trim()
      : hasTitle
        ? uniqueEventTypeSlug(title, params.existingSlugs)
        : defaults.slug;
  return {
    ...defaults,
    title,
    slug,
    durationMin: typeof p.durationMin === 'number' ? p.durationMin : defaults.durationMin,
    minNoticeMin: typeof p.minNoticeMin === 'number' ? p.minNoticeMin : defaults.minNoticeMin,
    horizonDays: typeof p.horizonDays === 'number' ? p.horizonDays : defaults.horizonDays,
    locationKind:
      p.locationKind && (BOOKING_TYPE_PROPOSAL_LOCATION_KINDS as readonly string[]).includes(p.locationKind)
        ? p.locationKind
        : defaults.locationKind,
    locationValue: p.locationValue !== undefined ? p.locationValue : defaults.locationValue,
    description: p.description !== undefined ? p.description : defaults.description,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The public booking page (issue #1318): what a visitor sees and sends. The page shows free slots only.

export const zBookingPage = z.strictObject({
  orgName: z.string(),
  // True when the org uses the Vietnam localization pack or already has an active Zalo OA channel (#11197).
  znsAvailable: z.boolean().optional(),
  eventType: z.strictObject({
    slug: z.string(),
    title: z.string(),
    description: z.string().nullable(),
    durationMin: z.number().int(),
    locationKind: z.enum(EVENT_TYPE_LOCATION_KINDS),
    depositRequired: z.boolean().optional(),
    depositAmount: z.string().nullable().optional(),
    depositCurrency: z.string().nullable().optional(),
    depositHoldMinutes: z.number().int().optional(),
    maxAttendees: z.number().int().min(GROUP_SESSION_MAX_ATTENDEES_MIN).max(GROUP_SESSION_MAX_ATTENDEES_MAX).optional(),
    waitlistEnabled: z.boolean().optional(),
  }),
  slots: z.array(z.strictObject({ start: z.string(), end: z.string() })),
  // Upcoming scheduled group sessions with remaining seat counts only (zero attendee PII, #12628, Wave H2).
  sessions: z.array(zPublicGroupSession).optional(),
  // Verified owner-approved 4-5 star testimonials with explicit public consent (#12508, Wave G4).
  testimonials: z.array(zPublicVerifiedTestimonial).optional(),
});
export type BookingPage = z.infer<typeof zBookingPage>;

// Compact HMAC-SHA256 signed deal booking link token (#8250): d1.<103 base64url chars>.<43 base64url chars> (zero PII).
export const DEAL_BOOKING_TOKEN_RE = /^d1\.[A-Za-z0-9_-]{103}\.[A-Za-z0-9_-]{43}$/;

export const zBookingRequest = z
  .strictObject({
    startsAt: z.iso.datetime({ offset: true }),
    name: z.string().trim().min(1).max(100),
    email: z.email().max(254),
    phone: z.string().trim().max(30).nullable().optional(),
    note: z.string().trim().max(1000).nullable().optional(),
    timeZone: z.string().min(1).max(64),
    // Legacy unsigned deal UUID from older "Đặt lịch" links (#3103): still links the deal for backward compatibility,
    // but downgrades contact trust to party_unverified = true (#8250).
    dealId: zId.optional(),
    // HMAC-signed, time-bounded deal booking token bound to (org_id, event_type_id, deal_id, party_id) (#8250).
    dealToken: z.string().regex(DEAL_BOOKING_TOKEN_RE).optional(),
    // Explicit PDPL consent for Zalo ZNS booking reminders (#6829): only recorded when both are set and phone is provided.
    znsConsent: z.boolean().optional(),
    znsConsentVersion: z.string().trim().min(1).max(64).optional(),
    // Optional UTM & referrer attribution captured automatically on public booking links (#12390).
    ...zPublicUtmInputShape,
  })
  .refine((r) => !(r.dealId !== undefined && r.dealToken !== undefined), 'dealId and dealToken are mutually exclusive');
export type BookingRequest = z.infer<typeof zBookingRequest>;

// PDPL consent version for Zalo ZNS booking reminders (#6829; lawyer wording queued in #62).
export const BOOKING_ZNS_CONSENT_VERSION = '2026-12-zns-booking-v1';
export const BOOKING_ZNS_CONSENT_LINE_VI = 'Tôi đồng ý nhận tin nhắn nhắc lịch hẹn qua Zalo ZNS đến số điện thoại này.';
export const BOOKING_ZNS_CONSENT_LINE_EN = 'I agree to receive booking reminder notices via Zalo ZNS at this phone number.';
// PDPL consent provenance on a booking (#6829, #8197): only 'manual' (member confirmed) and 'zalo_share_info'
// (Zalo OA follower shared phone, #8183) count as proven for paid ZNS sends; 'page_unverified' (and legacy 'page')
// never trigger automatic or one-off ZNS sends.
export const BOOKING_ZNS_CONSENT_SOURCES = ['page', 'page_unverified', 'zalo_share_info', 'manual'] as const;
export type BookingZnsConsentSource = (typeof BOOKING_ZNS_CONSENT_SOURCES)[number];
export const BOOKING_ZNS_PER_PHONE_MONTHLY_MAX = 4;

export function isProvenZnsConsentSource(source: string | null | undefined): boolean {
  return source === 'manual' || source === 'zalo_share_info';
}

// Normalizes a Vietnamese mobile number into Zalo ZNS format (`84xxxxxxxxx`, 11 digits). Returns null for invalid or non-VN numbers.
export function normalizeVietnamZnsPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\s().-]+/g, '').replace(/^\+/, '');
  if (/^0[35789]\d{8}$/.test(cleaned)) return `84${cleaned.slice(1)}`;
  if (/^84[35789]\d{8}$/.test(cleaned)) return cleaned;
  return null;
}

const zVndDecimal = z
  .string()
  .trim()
  .regex(/^\d{1,13}(\.\d{1,2})?$/, 'invalid VND amount');

export const zBookingZnsConfigSet = z.strictObject({
  enabled: z.boolean(),
  channelConnectionId: zId,
  templateId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/),
  templateName: z.string().trim().min(1).max(120),
  templatePreview: z.string().trim().min(1).max(500),
  unitCostVnd: zVndDecimal,
  monthlyCapVnd: zVndDecimal,
});
export type BookingZnsConfigSetInput = z.infer<typeof zBookingZnsConfigSet>;

export const zBookingZnsRemind = z.strictObject({
  bookingId: zId,
});
export type BookingZnsRemindInput = z.infer<typeof zBookingZnsRemind>;

export const zBookingConfirmContact = z.strictObject({
  bookingId: zId,
});
export type BookingConfirmContactInput = z.infer<typeof zBookingConfirmContact>;

export const zBookingConfirmZnsConsent = z.strictObject({
  bookingId: zId,
});
export type BookingConfirmZnsConsentInput = z.infer<typeof zBookingConfirmZnsConsent>;

export const zBookingZnsConfigView = z.strictObject({
  configured: z.boolean(),
  enabled: z.boolean(),
  channelConnectionId: z.string().nullable(),
  channelName: z.string().nullable(),
  channelActive: z.boolean(),
  templateId: z.string().nullable(),
  templateName: z.string().nullable(),
  templatePreview: z.string().nullable(),
  unitCostVnd: z.string().nullable(),
  monthlyCapVnd: z.string().nullable(),
  monthKey: z.string(),
  spentVnd: z.string(),
  remainingVnd: z.string(),
  sentCount: z.number().int(),
  queuedCount: z.number().int(),
  failedCount: z.number().int(),
  unknownCount: z.number().int(),
  approvedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type BookingZnsConfigView = z.infer<typeof zBookingZnsConfigView>;

export const BOOKING_STATUSES = ['pending', 'awaiting_deposit', 'confirmed', 'refused', 'cancelled', 'no_show', 'deposit_expired'] as const;
// The Google Meet of a booking (C7, #1375): none (the type makes none, or the host cannot), pending (being made: the booking's mails wait for it), ready (the
// join link is known) or failed (Google gave none: the booking stands and the type's fixed link, if any, is used).
export const BOOKING_MEETING_STATES = ['none', 'pending', 'ready', 'failed'] as const;
export type BookingMeetingState = (typeof BOOKING_MEETING_STATES)[number];
// The only kind of address a Meet link is (the database checks the same).
export const MEET_URL = /^https:\/\/meet\.google\.com\/(lookup\/)?[a-z0-9-]{3,64}$/;

export const zPublicBookingDepositVietQr = z.strictObject({
  status: z.enum(['pending', 'paid']),
  transferCode: z.string().regex(BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN),
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  currency: z.literal('VND'),
  bankCode: z.string().min(1).max(32).nullable(),
  accountNumber: z.string().min(1).max(40).nullable(),
  qrData: z.string().min(1).max(1024).nullable(),
  paidAt: z.string().nullable(),
});
export type PublicBookingDepositVietQr = z.infer<typeof zPublicBookingDepositVietQr>;

export const zPublicBookingDeposit = z.strictObject({
  status: z.enum(BOOKING_DEPOSIT_STATUSES),
  amount: z.string().nullable(),
  currency: z.string().nullable(),
  paymentCode: z.string().nullable(),
  expiresAt: z.string().nullable(),
  paidAt: z.string().nullable(),
  hasPartialCollection: z.boolean().optional(),
  bankNote: z.string().nullable(),
  paymentCollection: zPublicPaymentCollectionView.nullable(),
  vietQr: zPublicBookingDepositVietQr.nullable(),
});
export type PublicBookingDeposit = z.infer<typeof zPublicBookingDeposit>;

export const zBookingStatus = z.strictObject({
  status: z.enum(BOOKING_STATUSES),
  refusal: z.enum(['taken', 'unavailable']).nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
  timeZone: z.string(),
  deposit: zPublicBookingDeposit.nullable().optional(),
});
export type BookingStatus = z.infer<typeof zBookingStatus>;

// A booking seen from its manage link (#1319): the visitor cancels it or moves it while `usable`; each cancel or move
// ends the link. `outcome` answers the ask `requestId` names (null while the worker has not decided).
export const BOOKING_MANAGE_OUTCOMES = ['cancelled', 'moved', 'taken', 'unavailable'] as const;
export const zBookingManage = z.strictObject({
  orgName: z.string(),
  eventType: z.strictObject({
    slug: z.string(),
    title: z.string(),
    durationMin: z.number().int(),
    locationKind: z.enum(EVENT_TYPE_LOCATION_KINDS),
    active: z.boolean(),
  }),
  status: z.enum(BOOKING_STATUSES),
  startsAt: z.string(),
  endsAt: z.string(),
  timeZone: z.string(),
  usable: z.boolean(),
  requestId: z.string().nullable(),
  outcome: z.enum(BOOKING_MANAGE_OUTCOMES).nullable(),
  deposit: zPublicBookingDeposit.nullable().optional(),
});
export type BookingManage = z.infer<typeof zBookingManage>;

// What the manage page posts: the token alone reads the booking; with an action it asks for a cancel or a move.
export const BOOKING_MANAGE_TOKEN = /^[0-9a-f]{32}\.[0-9]{1,9}\.[0-9a-f]{32}$/;
export const zBookingManageAsk = z.discriminatedUnion('action', [
  z.strictObject({ manage: z.string().regex(BOOKING_MANAGE_TOKEN), action: z.literal('cancel') }),
  z.strictObject({ manage: z.string().regex(BOOKING_MANAGE_TOKEN), action: z.literal('move'), startsAt: z.iso.datetime({ offset: true }) }),
]);
export type BookingManageAsk = z.infer<typeof zBookingManageAsk>;

// The bookings screen of the app (#1320): a member's own bookings (those of the types they host), or the org's for
// owners and admins; upcoming ones first to last, past ones last to first.
// `withSuggestions` (#3103): also look for Dy's deal suggestions for the bookings that have no deal; only the bookings screen asks, the Home and invoice reads leave it off.
export const zBookingListQuery = z.strictObject({ scope: z.enum(['mine', 'org']), period: z.enum(['upcoming', 'past']), withSuggestions: z.boolean().optional() });
export type BookingListQuery = z.infer<typeof zBookingListQuery>;
// Why Dy suggests a deal for a booking (#3103), strongest first: the booking's contact is the deal's contact; the guest's email is the deal contact's email (compared
// without case); the guest's phone is the deal contact's phone (compared by phoneKey, so +84 and 0 are one number).
export const BOOKING_DEAL_MATCHES = ['contact', 'email', 'phone'] as const;
export type BookingDealMatch = (typeof BOOKING_DEAL_MATCHES)[number];
// How a booking got its deal link (#3116): 'page' when the guest came through a deal's "Đặt lịch" link (?deal=), 'manual' when a member linked it, or null for links made before this column existed.
export const BOOKING_DEAL_SOURCES = ['page', 'manual'] as const;
export type BookingDealSource = (typeof BOOKING_DEAL_SOURCES)[number];
export const BOOKING_DEAL_SUGGESTIONS_MAX = 3;
export const zBookingDealSuggestion = z.strictObject({ id: z.string(), title: z.string(), stage: z.string(), match: z.enum(BOOKING_DEAL_MATCHES) });
export type BookingDealSuggestion = z.infer<typeof zBookingDealSuggestion>;
export const zBookingItem = z.strictObject({
  id: z.string(),
  eventType: z.strictObject({ id: z.string(), slug: z.string(), title: z.string(), active: z.boolean() }),
  // The host whose calendar holds the booking (for a round-robin type, the one it landed on).
  hostUserId: z.string(),
  // Every host it holds, that one first (a collective booking holds each host of its type).
  hostUserIds: z.array(z.string()),
  status: z.enum(BOOKING_STATUSES),
  startsAt: z.string(),
  endsAt: z.string(),
  // The visitor's own zone, which their mails use.
  timeZone: z.string(),
  // Null once a personal-data erasure cleared them.
  visitor: z.strictObject({ name: z.string().nullable(), email: z.string().nullable(), phone: z.string().nullable(), note: z.string().nullable() }),
  partyId: z.string().nullable(),
  // True when a public booking matched an existing live contact by typed email without a sent deal link (#8197).
  partyUnverified: z.boolean(),
  // Zalo ZNS PDPL consent state on the booking (#6829, #8197): proven only after member confirmation or verified Zalo OA shared phone.
  znsConsent: z.strictObject({
    recorded: z.boolean(),
    proven: z.boolean(),
    source: z.enum(BOOKING_ZNS_CONSENT_SOURCES).nullable(),
  }),
  // The calendar event that holds the booking on the host's calendar (the meetings module links a recorded meeting to it, L1 #2587).
  calendarEventId: z.string(),
  // The Google Meet of the booking (C7, #1375): its state, and the join link once it is ready.
  meeting: z.strictObject({ state: z.enum(BOOKING_MEETING_STATES), url: z.string().nullable() }),
  // The deal the booking is linked to (#3103), or null. Deals are readable by every role that reads bookings.
  // `source` (#3116): 'page' when the link came from the public booking page (?deal=), 'manual' when a member linked it, or null for earlier links.
  deal: z.strictObject({ id: z.string(), title: z.string(), stage: z.string(), status: z.enum(DEAL_STAGE_KINDS), source: z.enum(BOOKING_DEAL_SOURCES).nullable() }).nullable(),
  // Dy's suggestions (#3103): the guest's open deals, found by a fixed rule (never a model), for a booking that has no deal yet; a person links one with a click. At most
  // BOOKING_DEAL_SUGGESTIONS_MAX, best match first; empty for a linked booking, and on a read that does not look (the Home read).
  dealSuggestions: z.array(zBookingDealSuggestion),
  // No-show timestamp (nullable, set when status is 'no_show'; undoable within 24 hours; #8185).
  noShowAt: z.string().nullable(),
  // Attended check-in timestamp and linked redeemed service pack (#12506, Wave G2).
  attendedAt: z.string().nullable().optional(),
  redeemedPackId: z.string().nullable().optional(),
  redeemedLedgerEntryId: z.string().nullable().optional(),
  // Timestamp of the single rebook invite email queued for a no-show or cancelled booking (#8185), or null.
  rebookInvitedAt: z.string().nullable(),
  // Booking deposit hold summary (#12388, Wave F2): null/omitted for bookings without a deposit.
  deposit: z
    .strictObject({
      status: z.enum(BOOKING_DEPOSIT_STATUSES),
      amount: z.string().nullable(),
      currency: z.string().nullable(),
      paymentCode: z.string().nullable(),
      expiresAt: z.string().nullable(),
      expiredAt: z.string().nullable(),
      proposedAt: z.string().nullable(),
      proposedSource: z.enum(BOOKING_DEPOSIT_PAID_SOURCES).nullable(),
      proposedAmount: z.string().nullable(),
      paidAt: z.string().nullable(),
      paidSource: z.enum(BOOKING_DEPOSIT_PAID_SOURCES).nullable(),
      paidAmount: z.string().nullable(),
      refundMarkedAt: z.string().nullable().optional(),
      remindedAt: z.string().nullable(),
    })
    .nullable()
    .optional(),
});
export type BookingItem = z.infer<typeof zBookingItem>;
export const zBookingCreate = z.strictObject({
  eventTypeId: zId,
  partyId: zId,
  startsAt: z.iso.datetime({ offset: true }),
  note: z.string().trim().max(1000).refine(noNul, 'no NUL character').nullable().optional(),
  timeZone: z.string().min(1).max(64).refine(isTimeZone, 'invalid timeZone').optional(),
});
export type BookingCreate = z.infer<typeof zBookingCreate>;
export const zBookingCancel = z.strictObject({ bookingId: zId });
export const zBookingMove = z.strictObject({ bookingId: zId, startsAt: z.iso.datetime({ offset: true }) });
// Mark an ended confirmed booking as no-show, or undo within 24 hours (#8185).
export const zBookingMarkNoShow = z.strictObject({
  bookingId: zId,
  noShow: z.boolean().default(true),
});
export type BookingMarkNoShowInput = z.infer<typeof zBookingMarkNoShow>;
// Mark a confirmed booking attended (atomically redeeming 1 credit from an eligible active service pack if available or specified), or undo (#12506, Wave G2).
export const zBookingMarkAttended = z.strictObject({
  bookingId: zId,
  attended: z.boolean().default(true),
  packId: zId.optional(),
});
export type BookingMarkAttendedInput = z.infer<typeof zBookingMarkAttended>;
export const zBookingMarkAttendedResult = z.strictObject({
  bookingId: z.string(),
  attended: z.boolean(),
  attendedAt: z.string().nullable(),
  redeemedPackId: z.string().nullable(),
  redeemedLedgerEntryId: z.string().nullable(),
  undoneLedgerEntryId: z.string().nullable(),
  remainingSessions: z.number().int().min(0).nullable(),
  creditRestoreSkipped: z.boolean().optional(),
});
export type BookingMarkAttendedResult = z.infer<typeof zBookingMarkAttendedResult>;
// Queue ONE rebook invite email for a no-show or cancelled booking (#8185).
export const zBookingRebookInvite = z.strictObject({
  bookingId: zId,
  note: z.string().trim().max(500).refine(noNul, 'no NUL character').nullable().optional(),
});
export type BookingRebookInviteInput = z.infer<typeof zBookingRebookInvite>;

export const BOOKING_DEPOSIT_REVIEW_REASONS = [
  'partial_collection',
  'paid_collection',
  'wrong_amount',
  'duplicate_transfer',
  'ambiguous_transfer',
  'manual_settlement_candidate',
] as const;
export type BookingDepositReviewReason = (typeof BOOKING_DEPOSIT_REVIEW_REASONS)[number];

export const zBookingDepositReviewCredit = z.strictObject({
  source: z.enum(BOOKING_DEPOSIT_MATCH_SOURCES),
  refId: zId,
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  reason: z.enum(BOOKING_DEPOSIT_REVIEW_REASONS),
});
export type BookingDepositReviewCredit = z.infer<typeof zBookingDepositReviewCredit>;

// Booking deposit management, VietQR info, deterministic match sync, and Dy reminder schemas (#12388, Wave F2).
export const zBookingDepositInfoQuery = z.strictObject({
  bookingId: zId,
});
export const zBookingDepositInfo = z.strictObject({
  bookingId: z.string(),
  bookingStatus: z.enum(BOOKING_STATUSES),
  depositStatus: z.enum(BOOKING_DEPOSIT_STATUSES),
  amount: z.string().nullable(),
  currency: z.string().nullable(),
  paymentCode: z.string().nullable(),
  expiresAt: z.string().nullable(),
  expiredAt: z.string().nullable(),
  proposedAt: z.string().nullable(),
  proposedSource: z.enum(BOOKING_DEPOSIT_PAID_SOURCES).nullable(),
  proposedRefId: z.string().nullable(),
  proposedAmount: z.string().nullable(),
  paidAt: z.string().nullable(),
  paidSource: z.enum(BOOKING_DEPOSIT_PAID_SOURCES).nullable(),
  paidAmount: z.string().nullable(),
  refundMarkedAt: z.string().nullable().optional(),
  remindedAt: z.string().nullable(),
  bankNote: z.string().nullable(),
  vietQr: zPublicBookingDepositVietQr.nullable(),
  paymentCollection: zPublicPaymentCollectionView.nullable(),
  hasPartialCollection: z.boolean().optional(),
  reviewCredit: zBookingDepositReviewCredit.nullable().optional(),
  reviewCredits: z.array(zBookingDepositReviewCredit).optional(),
  refundCredits: z.array(zBookingDepositReviewCredit).nullable().optional(),
});
export type BookingDepositInfo = z.infer<typeof zBookingDepositInfo>;

export const zBookingDepositConfirm = z.strictObject({
  bookingId: zId,
  mode: z.enum(['confirm_proposal', 'manual']).default('confirm_proposal'),
});
export type BookingDepositConfirmInput = z.infer<typeof zBookingDepositConfirm>;

export const zBookingDepositDismiss = z.strictObject({
  bookingId: zId,
});
export type BookingDepositDismissInput = z.infer<typeof zBookingDepositDismiss>;

export const zBookingDepositResolveLate = z.strictObject({
  bookingId: zId,
  action: z.enum(['rebook', 'mark_refund']),
  mode: z.enum(['matched', 'manual']).default('matched'),
});
export type BookingDepositResolveLateInput = z.infer<typeof zBookingDepositResolveLate>;

export const zBookingDepositCancelForRefund = z.strictObject({
  bookingId: zId,
});
export type BookingDepositCancelForRefundInput = z.infer<typeof zBookingDepositCancelForRefund>;

export const zBookingDepositSyncMatches = z.strictObject({
  bookingId: zId.optional(),
  referenceId: z.string().trim().min(1).max(128).optional(),
});
export type BookingDepositSyncMatchesInput = z.infer<typeof zBookingDepositSyncMatches>;

export const zBookingDepositSyncMatchesResult = z.strictObject({
  checked: z.number().int().min(0),
  proposed: z.number().int().min(0),
  proposedBookingIds: z.array(zId),
  lateReceived: z.number().int().min(0).optional(),
  lateReceivedBookingIds: z.array(zId).optional(),
  needsReviewBookingIds: z.array(zId).optional(),
  truncated: z.boolean().optional(),
});
export type BookingDepositSyncMatchesResult = z.infer<typeof zBookingDepositSyncMatchesResult>;

export const zBookingDepositRemind = z.strictObject({
  bookingId: zId,
  note: z.string().trim().max(500).refine(noNul, 'no NUL character').nullable().optional(),
});
export type BookingDepositRemindInput = z.infer<typeof zBookingDepositRemind>;

export const zBookingDepositRemindResult = z.strictObject({
  bookingId: z.string(),
  mailId: z.string(),
  remindedAt: z.string(),
});
export type BookingDepositRemindResult = z.infer<typeof zBookingDepositRemindResult>;

export const zBookingDepositReminderDraftInput = z.strictObject({
  bookingId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type BookingDepositReminderDraftInput = z.infer<typeof zBookingDepositReminderDraftInput>;

export const zBookingDepositReminderDraft = z.strictObject({
  ai: z.enum(BOOKING_DEPOSIT_REMINDER_AI_STATES),
  tainted: z.boolean(),
  message: z.string(),
  bookingTitle: z.string(),
  depositAmount: z.string(),
  depositCurrency: z.literal('VND'),
  paymentCode: z.string(),
  expiresAt: z.string(),
});
export type BookingDepositReminderDraft = z.infer<typeof zBookingDepositReminderDraft>;

// Cross-module deterministic Finance query contracts for Booking Deposit VietQR & bank-feed matching (#12388).
export const zFinanceBookingDepositMatchCandidate = z.strictObject({
  bookingId: zId,
  legalEntityId: zId,
  paymentCode: z.string().regex(BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN),
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  currency: z.literal('VND'),
  createdOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
});
export type FinanceBookingDepositMatchCandidate = z.infer<typeof zFinanceBookingDepositMatchCandidate>;

export const zFinanceBookingDepositMatchQuery = z.strictObject({
  bookings: z.array(zFinanceBookingDepositMatchCandidate).max(200),
});
export type FinanceBookingDepositMatchQuery = z.infer<typeof zFinanceBookingDepositMatchQuery>;

export const zFinanceBookingDepositMatchItem = z.strictObject({
  bookingId: zId,
  source: z.enum(BOOKING_DEPOSIT_MATCH_SOURCES),
  refId: zId,
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  matchedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
  pairedBankLineId: zId.optional(),
});
export type FinanceBookingDepositMatchItem = z.infer<typeof zFinanceBookingDepositMatchItem>;

export const zFinanceBookingDepositReviewEntry = z.strictObject({
  bookingId: zId,
  source: z.enum(BOOKING_DEPOSIT_MATCH_SOURCES),
  refId: zId,
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  reason: z.enum(BOOKING_DEPOSIT_REVIEW_REASONS),
  pairedBankLineId: zId.optional(),
  pairedBankLineIds: z.array(zId).optional(),
});
export type FinanceBookingDepositReviewEntry = z.infer<typeof zFinanceBookingDepositReviewEntry>;

export const zFinanceBookingDepositMatchResult = z.strictObject({
  matches: z.array(zFinanceBookingDepositMatchItem),
  collectedBookingIds: z.array(zId).optional(),
  needsReviewBookingIds: z.array(zId).optional(),
  reviewEntries: z.array(zFinanceBookingDepositReviewEntry).optional(),
  truncated: z.boolean().optional(),
});
export type FinanceBookingDepositMatchResult = z.infer<typeof zFinanceBookingDepositMatchResult>;

export const zFinanceBookingDepositVietQrInfoQuery = z.strictObject({
  bookingId: zId,
  legalEntityId: zId,
  paymentCode: z.string().regex(BOOKING_DEPOSIT_PAYMENT_CODE_PATTERN).nullable(),
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  currency: z.literal('VND'),
  depositStatus: z.enum(BOOKING_DEPOSIT_STATUSES),
  canShowPay: z.boolean(),
  dismissedCollectionRefId: zId.nullable().optional(),
});
export type FinanceBookingDepositVietQrInfoQuery = z.infer<typeof zFinanceBookingDepositVietQrInfoQuery>;

export const zFinanceBookingDepositVietQrInfoResult = z.strictObject({
  bankCandidates: z.array(z.strictObject({ bankCode: z.string(), accountNumber: z.string() })).max(10),
  paymentCollection: zPublicPaymentCollectionView.nullable(),
  hasPartialCollection: z.boolean(),
});
export type FinanceBookingDepositVietQrInfoResult = z.infer<typeof zFinanceBookingDepositVietQrInfoResult>;
// Link a booking to a deal, or take the link off (#3103). A booking has at most one deal; linking it to another deal moves the link. Both answer the booking and its deal now.
export const zBookingDealLink = z.strictObject({ bookingId: zId, dealId: zId });
export const zBookingDealUnlink = z.strictObject({ bookingId: zId });
export const zBookingDealChanged = z.strictObject({ bookingId: z.string(), dealId: z.string().nullable() });
export type BookingDealChanged = z.infer<typeof zBookingDealChanged>;
// The deal panel's read (#3103): the deal's bookings the caller may read, upcoming first to last and past last to first (at most BOOKING_DEAL_LIST_MAX each).
export const BOOKING_DEAL_LIST_MAX = 50;
export const zDealBookingsQuery = z.strictObject({ dealId: zId });
export const zDealBookings = z.strictObject({ upcoming: z.array(zBookingItem), past: z.array(zBookingItem) });
export type DealBookings = z.infer<typeof zDealBookings>;

// Booking times for a reply to a client (#1440): the member picks an event type and may paste the client's message,
// which the deployment's model reads for the days and times asked for (tainted, shown as the AI's reading); the slots
// are real free slots of the type. Nothing is sent or written.
export const SUGGEST_MESSAGE_MAX = 4000;
export const zBookingSuggestInput = z.strictObject({
  eventTypeId: zId,
  message: z.string().trim().max(SUGGEST_MESSAGE_MAX),
  // Optional deal id when opened from a deal's "Đặt lịch" panel (#3103, #8250): issues an HMAC-signed deal booking token.
  dealId: zId.optional(),
});
export const zSuggestedWindow = z.object({ date: z.string(), from: z.number().int(), to: z.number().int() });
export const zBookingSuggestion = z.object({
  // Whether the model read the message: false without a message, without an AI endpoint, or when the call failed.
  // 'budget': the org's AI budget of the month is spent (#2382); the next free slots are still given.
  ai: z.enum(['used', 'off', 'failed', 'skipped', 'budget']),
  asksForMeeting: z.boolean().nullable(),
  windows: z.array(zSuggestedWindow),
  eventType: z.object({ id: z.string(), slug: z.string(), title: z.string(), durationMin: z.number().int(), active: z.boolean() }),
  timeZone: z.string(),
  inWindows: z.boolean(),
  slots: z.array(z.object({ start: z.string(), end: z.string() })),
  // HMAC-signed deal booking token bound to (org_id, event_type_id, deal_id, party_id) when dealId was supplied (#8250).
  dealToken: z.string().nullable().optional(),
});
export type BookingSuggestion = z.infer<typeof zBookingSuggestion>;

// Multi-carrier shipping and shipment tracking from a sales order (#6823, #8176, #12305, Wave E3):
// - Shop's own carrier API tokens are sealed in ludy_kernel.credential via kernel.channel.connect
//   (providers: 'shipping_ghn', 'shipping_ghtk', 'shipping_viettel_post').
// - Money amounts (quoted/actual fee, COD amount/collected) are decimal strings (VND). COD accounting posting stays out of scope (accountant #61).
export const SHIPPING_CARRIER_IDS = ['ghn', 'ghtk', 'viettel_post'] as const;
export const zShippingCarrier = z.enum(SHIPPING_CARRIER_IDS);
export type ShippingCarrierId = z.infer<typeof zShippingCarrier>;
export const SHIPPING_CARRIER_TEST_STATUSES = ['ok', 'auth_error', 'rate_limited', 'unreachable', 'failed'] as const;
export const zShippingCarrierTestStatus = z.enum(SHIPPING_CARRIER_TEST_STATUSES);
export type ShippingCarrierTestStatus = z.infer<typeof zShippingCarrierTestStatus>;

export function shippingCarrierLabel(carrier: string): string {
  switch (carrier) {
    case 'ghn':
      return 'GHN';
    case 'ghtk':
      return 'GHTK';
    case 'viettel_post':
      return 'Viettel Post';
    default:
      return carrier.toUpperCase();
  }
}

export function shippingCarrierProvider(carrier: ShippingCarrierId): string {
  return `shipping_${carrier}`;
}

export const SHIPMENT_TRACKING_STATUSES = [
  'picking',
  'in_transit',
  'delivering',
  'delivery_failed',
  'delivered',
  'returning',
  'returned',
  'cancelled',
  'lost',
] as const;
export type ShipmentTrackingStatus = (typeof SHIPMENT_TRACKING_STATUSES)[number];
export const SHIPMENT_POLLABLE_STATUSES = ['created', 'picking', 'in_transit', 'delivering', 'delivery_failed', 'returning'] as const;
export const SHIPMENT_FINAL_TRACKING_STATUSES = ['delivered', 'returned', 'cancelled', 'lost'] as const;
export const zShipmentTrackingStatus = z.enum(SHIPMENT_TRACKING_STATUSES);
export const zSalesOrderShipmentStatus = z.enum([
  'quoting',
  'quoted',
  'queued',
  'created',
  ...SHIPMENT_TRACKING_STATUSES,
  'failed',
  'unknown',
]);
export type SalesOrderShipmentStatus = z.infer<typeof zSalesOrderShipmentStatus>;
export const zShipmentStatusHistoryEntry = z.strictObject({
  status: zShipmentTrackingStatus,
  at: z.string(),
});
export type ShipmentStatusHistoryEntry = z.infer<typeof zShipmentStatusHistoryEntry>;
const zNonNegativeMoneyText = z
  .string()
  .trim()
  .regex(/^\d+(?:\.\d{1,2})?$/, 'Số tiền không hợp lệ');

export const zGhnConfigSet = z.strictObject({
  channelConnectionId: zId,
  shopId: z.string().trim().regex(/^[0-9]{1,32}$/, 'ShopId GHN phải là chữ số'),
  enabled: z.boolean(),
  fromName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
  fromPhone: z.string().trim().min(6).max(32).refine(noNul, 'no NUL character').nullable().optional(),
  fromAddress: z.string().trim().min(1).max(300).refine(noNul, 'no NUL character').nullable().optional(),
  fromDistrictId: z.number().int().positive().nullable().optional(),
  fromWardCode: z.string().trim().min(1).max(32).refine(noNul, 'no NUL character').nullable().optional(),
  defaultServiceTypeId: z.number().int().positive().optional(),
  credentialRotated: z.boolean().optional(),
});
export type GhnConfigSetInput = z.infer<typeof zGhnConfigSet>;

export const zGhnConfigConnect = z.strictObject({
  apiToken: z.string().trim().min(8).max(256).refine(noNul, 'no NUL character').optional(),
  shopId: z.string().trim().regex(/^[0-9]{1,32}$/, 'ShopId GHN phải là chữ số'),
  enabled: z.boolean(),
  fromName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
  fromPhone: z.string().trim().min(6).max(32).refine(noNul, 'no NUL character').nullable().optional(),
  fromAddress: z.string().trim().min(1).max(300).refine(noNul, 'no NUL character').nullable().optional(),
  fromDistrictId: z.number().int().positive().nullable().optional(),
  fromWardCode: z.string().trim().min(1).max(32).refine(noNul, 'no NUL character').nullable().optional(),
  defaultServiceTypeId: z.number().int().positive().optional(),
});
export type GhnConfigConnectInput = z.infer<typeof zGhnConfigConnect>;

export const zGhnConfigView = z.strictObject({
  configured: z.boolean(),
  enabled: z.boolean(),
  carrier: zShippingCarrier,
  channelConnectionId: z.string().nullable(),
  shopId: z.string().nullable(),
  fromName: z.string().nullable(),
  fromPhone: z.string().nullable(),
  fromAddress: z.string().nullable(),
  fromDistrictId: z.number().int().nullable(),
  fromWardCode: z.string().nullable(),
  defaultServiceTypeId: z.number().int(),
  updatedAt: z.string().nullable(),
});
export type GhnConfigView = z.infer<typeof zGhnConfigView>;

export const zShippingCarrierConfigSet = z
  .strictObject({
    carrier: zShippingCarrier,
    channelConnectionId: zId,
    shopId: z.string().trim().min(1).max(64).refine(noNul, 'no NUL character'),
    enabled: z.boolean(),
    fromName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
    fromPhone: z.string().trim().min(6).max(32).refine(noNul, 'no NUL character').nullable().optional(),
    fromAddress: z.string().trim().min(1).max(300).refine(noNul, 'no NUL character').nullable().optional(),
    fromProvince: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
    fromDistrict: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
    fromProvinceId: z.number().int().positive().nullable().optional(),
    fromDistrictId: z.number().int().positive().nullable().optional(),
    fromWardCode: z.string().trim().min(1).max(32).refine(noNul, 'no NUL character').nullable().optional(),
    defaultServiceTypeId: z.number().int().positive().optional(),
    credentialRotated: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.carrier === 'ghn' && !/^[0-9]{1,32}$/.test(val.shopId)) {
      ctx.addIssue({ code: 'custom', path: ['shopId'], message: 'ShopId GHN phải là chữ số' });
    }
  });
export type ShippingCarrierConfigSetInput = z.infer<typeof zShippingCarrierConfigSet>;

export const zShippingCarrierConfigConnect = z
  .strictObject({
    carrier: zShippingCarrier,
    apiToken: z.string().trim().min(8).max(1024).refine(noNul, 'no NUL character').optional(),
    shopId: z.string().trim().min(1).max(64).refine(noNul, 'no NUL character'),
    enabled: z.boolean(),
    fromName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
    fromPhone: z.string().trim().min(6).max(32).refine(noNul, 'no NUL character').nullable().optional(),
    fromAddress: z.string().trim().min(1).max(300).refine(noNul, 'no NUL character').nullable().optional(),
    fromProvince: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
    fromDistrict: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
    fromProvinceId: z.number().int().positive().nullable().optional(),
    fromDistrictId: z.number().int().positive().nullable().optional(),
    fromWardCode: z.string().trim().min(1).max(32).refine(noNul, 'no NUL character').nullable().optional(),
    defaultServiceTypeId: z.number().int().positive().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.carrier === 'ghn' && !/^[0-9]{1,32}$/.test(val.shopId)) {
      ctx.addIssue({ code: 'custom', path: ['shopId'], message: 'ShopId GHN phải là chữ số' });
    }
  });
export type ShippingCarrierConfigConnectInput = z.infer<typeof zShippingCarrierConfigConnect>;

export const zShippingCarrierConfigView = z.strictObject({
  configured: z.boolean(),
  enabled: z.boolean(),
  carrier: zShippingCarrier,
  channelConnectionId: z.string().nullable(),
  shopId: z.string().nullable(),
  fromName: z.string().nullable(),
  fromPhone: z.string().nullable(),
  fromAddress: z.string().nullable(),
  fromProvince: z.string().nullable(),
  fromDistrict: z.string().nullable(),
  fromProvinceId: z.number().int().nullable(),
  fromDistrictId: z.number().int().nullable(),
  fromWardCode: z.string().nullable(),
  defaultServiceTypeId: z.number().int(),
  lastTestStatus: zShippingCarrierTestStatus.nullable(),
  lastTestedAt: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type ShippingCarrierConfigView = z.infer<typeof zShippingCarrierConfigView>;

export const zShippingCarrierDisable = z.strictObject({
  carrier: zShippingCarrier,
});
export type ShippingCarrierDisableInput = z.infer<typeof zShippingCarrierDisable>;

export const zShippingCarrierTestRequest = z.strictObject({
  carrier: zShippingCarrier,
});
export type ShippingCarrierTestRequestInput = z.infer<typeof zShippingCarrierTestRequest>;

export const zOrderShipmentQuoteRequest = z
  .strictObject({
    orderId: zId,
    carrier: zShippingCarrier.optional(),
    weightGrams: z.number().int().min(1).max(50_000),
    serviceTypeId: z.number().int().positive().optional(),
    codAmountVnd: zNonNegativeMoneyText.optional(),
    recipientName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character'),
    recipientPhone: z.string().trim().min(6).max(32).refine(noNul, 'no NUL character'),
    recipientAddress: z.string().trim().min(1).max(300).refine(noNul, 'no NUL character'),
    toDistrictId: z.number().int().positive().optional(),
    toWardCode: z.string().trim().min(1).max(32).refine(noNul, 'no NUL character').optional(),
    toProvince: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
    toDistrict: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
    toProvinceId: z.number().int().positive().nullable().optional(),
  })
  .superRefine((val, ctx) => {
    const carrier = val.carrier ?? 'ghn';
    if (carrier === 'ghn') {
      if (val.toDistrictId === undefined) {
        ctx.addIssue({ code: 'custom', path: ['toDistrictId'], message: 'Cần mã quận/huyện nhận hàng cho GHN' });
      }
      if (!val.toWardCode) {
        ctx.addIssue({ code: 'custom', path: ['toWardCode'], message: 'Cần mã phường/xã nhận hàng cho GHN' });
      }
    } else if (carrier === 'ghtk') {
      if (!val.toProvince) {
        ctx.addIssue({ code: 'custom', path: ['toProvince'], message: 'Cần tỉnh/thành nhận hàng cho GHTK' });
      }
      if (!val.toDistrict) {
        ctx.addIssue({ code: 'custom', path: ['toDistrict'], message: 'Cần quận/huyện nhận hàng cho GHTK' });
      }
    } else if (carrier === 'viettel_post') {
      if (!val.toProvinceId && !val.toProvince) {
        ctx.addIssue({ code: 'custom', path: ['toProvince'], message: 'Cần tỉnh/thành hoặc mã tỉnh nhận hàng cho Viettel Post' });
      }
      if (!val.toDistrict) {
        ctx.addIssue({ code: 'custom', path: ['toDistrict'], message: 'Cần quận/huyện nhận hàng cho Viettel Post' });
      }
      if (val.toDistrictId !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['toDistrictId'],
          message: 'toDistrictId chỉ áp dụng cho GHN; Viettel Post báo phí theo tỉnh/thành và dùng tên quận/huyện trong địa chỉ giao',
        });
      }
    }
  });
export type OrderShipmentQuoteRequestInput = z.infer<typeof zOrderShipmentQuoteRequest>;

export const zOrderShipmentCompareRequest = z.strictObject({
  orderId: zId,
  carriers: z.array(zShippingCarrier).min(1).max(3).optional(),
  weightGrams: z.number().int().min(1).max(50_000),
  serviceTypeId: z.number().int().positive().optional(),
  codAmountVnd: zNonNegativeMoneyText.optional(),
  recipientName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character'),
  recipientPhone: z.string().trim().min(6).max(32).refine(noNul, 'no NUL character'),
  recipientAddress: z.string().trim().min(1).max(300).refine(noNul, 'no NUL character'),
  toDistrictId: z.number().int().positive().optional(),
  toWardCode: z.string().trim().min(1).max(32).refine(noNul, 'no NUL character').optional(),
  toProvince: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
  toDistrict: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
  toProvinceId: z.number().int().positive().nullable().optional(),
});
export type OrderShipmentCompareRequestInput = z.infer<typeof zOrderShipmentCompareRequest>;

export const zOrderShipmentCompareResult = z.strictObject({
  quotes: z.array(
    z.strictObject({
      carrier: zShippingCarrier,
      shipmentId: z.string(),
      status: z.literal('quoting'),
    }),
  ),
  skipped: z.array(
    z.strictObject({
      carrier: zShippingCarrier,
      reason: z.string(),
    }),
  ),
});
export type OrderShipmentCompareResult = z.infer<typeof zOrderShipmentCompareResult>;

export const zOrderShipmentCreate = z.strictObject({
  orderId: zId,
  shipmentId: zId,
  codAmountVnd: zNonNegativeMoneyText.optional(),
  weightGrams: z.number().int().min(1).max(50_000).optional(),
  serviceTypeId: z.number().int().positive().optional(),
  recipientName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').optional(),
  recipientPhone: z.string().trim().min(6).max(32).refine(noNul, 'no NUL character').optional(),
  recipientAddress: z.string().trim().min(1).max(300).refine(noNul, 'no NUL character').optional(),
  toDistrictId: z.number().int().positive().optional(),
  toWardCode: z.string().trim().min(1).max(32).refine(noNul, 'no NUL character').optional(),
  toProvince: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
  toDistrict: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character').nullable().optional(),
  toProvinceId: z.number().int().positive().nullable().optional(),
});
export type OrderShipmentCreateInput = z.infer<typeof zOrderShipmentCreate>;

export const zOrderShipmentCancel = z.strictObject({
  orderId: zId,
  shipmentId: zId,
});
export type OrderShipmentCancelInput = z.infer<typeof zOrderShipmentCancel>;

export const zOrderShipmentCancelResult = z.strictObject({
  shipmentId: z.string(),
  status: z.enum(['cancelled', 'cancel_requested']),
});
export type OrderShipmentCancelResult = z.infer<typeof zOrderShipmentCancelResult>;

export const zOrderShipmentRecommendation = z.strictObject({
  recommendedCarrier: zShippingCarrier.nullable(),
  recommendedShipmentId: z.string().nullable(),
  recommendedFeeVnd: z.string().nullable(),
  recommendedEta: z.string().nullable(),
  cheapestCarrier: zShippingCarrier.nullable(),
  cheapestFeeVnd: z.string().nullable(),
  fastestCarrier: zShippingCarrier.nullable(),
  fastestEta: z.string().nullable(),
  savingsVnd: z.string(),
  comparedCount: z.number().int().min(0),
  failedCarriers: z.array(zShippingCarrier),
  pendingCarriers: z.array(zShippingCarrier),
  summaryVi: z.string(),
  summaryEn: z.string(),
  rationale: z.string().optional(),
  aiUsed: z.boolean().optional(),
  tainted: z.boolean().optional(),
});
export type OrderShipmentRecommendationView = z.infer<typeof zOrderShipmentRecommendation>;

export const zOrderShipmentView = z.strictObject({
  id: z.string(),
  orderId: z.string(),
  carrier: zShippingCarrier,
  status: zSalesOrderShipmentStatus,
  statusAt: z.string().nullable(),
  statusHistory: z.array(zShipmentStatusHistoryEntry),
  quotedFeeVnd: z.string(),
  actualFeeVnd: z.string().nullable(),
  codAmountVnd: z.string(),
  codCollectedVnd: z.string().nullable(),
  weightGrams: z.number().int(),
  serviceTypeId: z.number().int(),
  recipientName: z.string().nullable(),
  recipientPhone: z.string().nullable(),
  recipientAddress: z.string().nullable(),
  toDistrictId: z.number().int(),
  toWardCode: z.string(),
  toProvince: z.string().nullable(),
  toDistrict: z.string().nullable(),
  toProvinceId: z.number().int().nullable(),
  trackingCode: z.string().nullable(),
  carrierOrderId: z.string().nullable(),
  expectedDeliveryAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  quotedAt: z.string().nullable(),
  settledAt: z.string().nullable(),
  piiRedactedAt: z.string().nullable(),
  lastPolledAt: z.string().nullable(),
  cancelRequestedAt: z.string().nullable(),
});
export type OrderShipmentView = z.infer<typeof zOrderShipmentView>;

export const zMcpOrderShipment = z.strictObject({
  id: z.string(),
  orderId: z.string(),
  carrier: zShippingCarrier,
  status: zSalesOrderShipmentStatus,
  statusAt: z.string().nullable(),
  quotedFeeVnd: z.string(),
  actualFeeVnd: z.string().nullable(),
  codAmountVnd: z.string(),
  codCollectedVnd: z.string().nullable(),
  weightGrams: z.number().int(),
  trackingCode: z.string().nullable(),
  expectedDeliveryAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  quotedAt: z.string().nullable(),
  settledAt: z.string().nullable(),
});
export type McpOrderShipment = z.infer<typeof zMcpOrderShipment>;

// Zalo ZNS order notices within the shared monthly VND cap (#8178, extends #6829; owner decision 2026-12-12):
// - Three fixed notice types (order_confirmed, order_shipped, order_delivered), each default OFF.
// - Parameter map binds Zalo template keys ONLY to fixed server-owned order/shipment fields (never AI text).
// - Shares the monthly VND cap and per-phone monthly ceiling with booking reminders.
export const ORDER_ZNS_NOTICE_TYPES = ['order_confirmed', 'order_shipped', 'order_delivered'] as const;
export type OrderZnsNoticeType = (typeof ORDER_ZNS_NOTICE_TYPES)[number];
export const ORDER_ZNS_CONSENT_VERSION = '2026-12-zns-order-v1';
export const ORDER_ZNS_PARAM_SOURCES = [
  'order_number',
  'customer_name',
  'order_total',
  'order_date',
  'tracking_code',
  'carrier_name',
  'business_name',
] as const;
export type OrderZnsParamSource = (typeof ORDER_ZNS_PARAM_SOURCES)[number];

export const zOrderZnsParamMap = z
  .record(z.string().trim().regex(/^[A-Za-z0-9_]{1,40}$/), z.enum(ORDER_ZNS_PARAM_SOURCES))
  .refine((m) => Object.keys(m).length >= 1 && Object.keys(m).length <= 12, 'between 1 and 12 template parameters');
export type OrderZnsParamMap = z.infer<typeof zOrderZnsParamMap>;

export const zZnsNoticeConsent = z.strictObject({
  proven: z.boolean(),
  validPhone: z.boolean(),
  phoneLast3: z.string().regex(/^\d{3}$/).nullable(),
});
export type ZnsNoticeConsent = z.infer<typeof zZnsNoticeConsent>;

export const zZnsSharedCapSet = z.strictObject({
  channelConnectionId: zId,
  unitCostVnd: zVndDecimal,
  monthlyCapVnd: zVndDecimal,
});

export const zOrderZnsTemplateSet = z.strictObject({
  noticeType: z.enum(ORDER_ZNS_NOTICE_TYPES),
  enabled: z.boolean(),
  templateId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/),
  templateName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character'),
  templatePreview: z.string().trim().min(1).max(500).refine(noNul, 'no NUL character'),
  paramMap: zOrderZnsParamMap,
  unitCostVnd: zVndDecimal,
});

export const zOrderZnsTemplateDisable = z.strictObject({
  noticeType: z.enum(ORDER_ZNS_NOTICE_TYPES),
});

export const zOrderZnsTemplateView = z.strictObject({
  noticeType: z.enum(ORDER_ZNS_NOTICE_TYPES),
  configured: z.boolean(),
  enabled: z.boolean(),
  templateId: z.string().nullable(),
  templateName: z.string().nullable(),
  templatePreview: z.string().nullable(),
  paramMap: zOrderZnsParamMap,
  unitCostVnd: z.string().nullable(),
  approvedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type OrderZnsTemplateView = z.infer<typeof zOrderZnsTemplateView>;

export const zOrderZnsTemplatesConfigView = z.strictObject({
  sharedCap: zBookingZnsConfigView,
  templates: z.array(zOrderZnsTemplateView),
});
export type OrderZnsTemplatesConfigView = z.infer<typeof zOrderZnsTemplatesConfigView>;

export const zOrderZnsNotify = z.strictObject({
  orderId: zId,
  noticeType: z.enum(ORDER_ZNS_NOTICE_TYPES),
  shipmentId: zId.optional(),
});

export const zPartyZnsConsentAction = z.strictObject({
  partyId: zId,
});

export const zOrderZnsSendView = z.strictObject({
  id: z.string(),
  noticeType: z.enum(ORDER_ZNS_NOTICE_TYPES),
  lead: z.enum(['auto', 'one_off']),
  status: z.enum(['queued', 'sent', 'failed', 'unknown']),
  costVnd: z.string(),
  monthKey: z.string(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  settledAt: z.string().nullable(),
});

export const zOrderZnsPanelView = z.strictObject({
  configured: z.boolean(),
  channelActive: z.boolean(),
  canSend: z.boolean(),
  monthKey: z.string(),
  monthlyCapVnd: z.string().nullable(),
  spentVnd: z.string(),
  remainingVnd: z.string(),
  partyId: z.string(),
  consent: zZnsNoticeConsent,
  consentSource: z.enum(['manual', 'zalo_share_info']).nullable(),
  blockedReason: z.enum(['no_phone', 'invalid_phone', 'no_consent', 'not_configured', 'channel_inactive', 'order_cancelled']).nullable(),
  templates: z.array(zOrderZnsTemplateView),
  sends: z.array(zOrderZnsSendView),
});
export type OrderZnsPanelView = z.infer<typeof zOrderZnsPanelView>;

export const zMcpZnsStatus = z.strictObject({
  configured: z.boolean(),
  channelActive: z.boolean(),
  bookingRemindersEnabled: z.boolean(),
  enabledOrderNoticeTypes: z.array(z.enum(ORDER_ZNS_NOTICE_TYPES)),
  monthKey: z.string(),
  monthlyCapVnd: z.string().nullable(),
  spentVnd: z.string(),
  remainingVnd: z.string(),
  sentCount: z.number().int(),
  queuedCount: z.number().int(),
  failedCount: z.number().int(),
  unknownCount: z.number().int(),
  orderNoticeCostsVnd: z.strictObject({
    order_confirmed: z.string().nullable(),
    order_shipped: z.string().nullable(),
    order_delivered: z.string().nullable(),
  }),
});
export type McpZnsStatus = z.infer<typeof zMcpZnsStatus>;

// WhatsApp Business outbound templates under a strict monthly VND cap with proven PDPL consent (#9795):
// - Four fixed notice types (booking_confirmation, booking_reminder, order_confirmation, payment_receipt), each default OFF.
// - Parameter map binds ordered template placeholders ({{1}}, {{2}}, ...) strictly to server-owned fields (never AI text).
// - Enforces atomic monthly VND spend cap reservation (NUMERIC in SQL, decimal.js in TS) and per-phone monthly ceiling.
export const WHATSAPP_TEMPLATE_NOTICE_TYPES = [
  'booking_confirmation',
  'booking_reminder',
  'order_confirmation',
  'payment_receipt',
] as const;
export type WhatsAppTemplateNoticeType = (typeof WHATSAPP_TEMPLATE_NOTICE_TYPES)[number];
export const WHATSAPP_TEMPLATE_CONSENT_VERSION = '2026-12-whatsapp-template-v1';
export const WHATSAPP_TEMPLATE_PER_PHONE_MONTHLY_MAX = 6;

export const WHATSAPP_TEMPLATE_PARAM_SOURCES = [
  'customer_name',
  'business_name',
  'booking_time',
  'booking_title',
  'order_number',
  'order_total',
  'order_date',
  'payment_amount',
  'payment_date',
  'receipt_reference',
] as const;
export type WhatsAppTemplateParamSource = (typeof WHATSAPP_TEMPLATE_PARAM_SOURCES)[number];

// Normalizes a phone string into E.164 digits without '+' (e.g. '0912345678' -> '84912345678', '+84 912-345-678' -> '84912345678').
// Accepts Vietnamese mobile numbers (84[35789]\d{8}) or valid international E.164 mobile digits (8..15 digits, non-zero start).
export function normalizeWhatsAppPhone(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^[+\d\s().-]+$/.test(trimmed)) return null;
  const hasPlus = trimmed.startsWith('+');
  if (trimmed.indexOf('+', 1) !== -1) return null;
  const digits = trimmed.replace(/[^\d]/g, '');
  if (!digits) return null;
  if (!hasPlus && /^0[35789]\d{8}$/.test(digits)) {
    return `84${digits.slice(1)}`;
  }
  if (/^84[35789]\d{8}$/.test(digits)) {
    return digits;
  }
  if (digits.startsWith('84')) {
    return null;
  }
  if (hasPlus && /^[1-9]\d{7,14}$/.test(digits)) {
    return digits;
  }
  if (!hasPlus && /^[1-9]\d{9,14}$/.test(digits)) {
    return digits;
  }
  return null;
}

export const zWhatsAppTemplateParamMap = z
  .record(z.string().trim().regex(/^[1-9]\d?$/), z.enum(WHATSAPP_TEMPLATE_PARAM_SOURCES))
  .refine((m) => Object.keys(m).length >= 1 && Object.keys(m).length <= 12, 'between 1 and 12 template parameters');
export type WhatsAppTemplateParamMap = z.infer<typeof zWhatsAppTemplateParamMap>;

export const zWhatsAppNoticeConsent = z.strictObject({
  proven: z.boolean(),
  revoked: z.boolean(),
  validPhone: z.boolean(),
  phoneLast3: z.string().regex(/^\d{3}$/).nullable(),
});
export type WhatsAppNoticeConsent = z.infer<typeof zWhatsAppNoticeConsent>;

const zVndNonNegativeDecimal = z
  .string()
  .trim()
  .regex(/^\d{1,13}(\.\d{1,2})?$/, 'VND amount must be a non-negative decimal string');

export const zWhatsAppTemplateConfigSet = z.strictObject({
  enabled: z.boolean(),
  channelConnectionId: zId.nullable().optional(),
  monthlyCapVnd: zVndNonNegativeDecimal,
  defaultUnitCostVnd: zVndDecimal,
});

export const zWhatsAppTemplateSet = z.strictObject({
  noticeType: z.enum(WHATSAPP_TEMPLATE_NOTICE_TYPES),
  enabled: z.boolean(),
  templateName: z.string().trim().regex(/^[a-z0-9_]{1,128}$/),
  languageCode: z.string().trim().regex(/^[a-z]{2}(_[A-Z]{2})?$/).default('vi'),
  displayName: z.string().trim().min(1).max(120).refine(noNul, 'no NUL character'),
  templatePreview: z.string().trim().min(1).max(500).refine(noNul, 'no NUL character'),
  paramMap: zWhatsAppTemplateParamMap,
  unitCostVnd: zVndDecimal,
});

export const zWhatsAppTemplateDisable = z.strictObject({
  noticeType: z.enum(WHATSAPP_TEMPLATE_NOTICE_TYPES),
});

export const zWhatsAppTemplateView = z.strictObject({
  noticeType: z.enum(WHATSAPP_TEMPLATE_NOTICE_TYPES),
  configured: z.boolean(),
  enabled: z.boolean(),
  templateName: z.string(),
  languageCode: z.string(),
  displayName: z.string(),
  templatePreview: z.string(),
  paramMap: zWhatsAppTemplateParamMap,
  unitCostVnd: z.string(),
  approvedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type WhatsAppTemplateView = z.infer<typeof zWhatsAppTemplateView>;

export const zWhatsAppTemplateSendView = z.strictObject({
  id: z.string(),
  noticeType: z.enum(WHATSAPP_TEMPLATE_NOTICE_TYPES),
  partyId: z.string(),
  bookingId: z.string().nullable(),
  orderId: z.string().nullable(),
  templateName: z.string(),
  languageCode: z.string(),
  costVnd: z.string(),
  monthKey: z.string(),
  status: z.enum(['queued', 'sent', 'simulated', 'failed', 'unknown']),
  transportMode: z.enum(['live', 'stub']),
  providerMsgId: z.string().nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  settledAt: z.string().nullable(),
});
export type WhatsAppTemplateSendView = z.infer<typeof zWhatsAppTemplateSendView>;

export const zWhatsAppTemplateConfigView = z.strictObject({
  configured: z.boolean(),
  enabled: z.boolean(),
  channelConnectionId: z.string().nullable(),
  channelName: z.string().nullable(),
  channelActive: z.boolean(),
  transportMode: z.enum(['live', 'stub']),
  monthKey: z.string(),
  monthlyCapVnd: z.string(),
  defaultUnitCostVnd: z.string(),
  spentVnd: z.string(),
  remainingVnd: z.string(),
  sentCount: z.number().int(),
  queuedCount: z.number().int(),
  failedCount: z.number().int(),
  unknownCount: z.number().int(),
  perPhoneMonthlyMax: z.number().int(),
  approvedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  templates: z.array(zWhatsAppTemplateView),
  recentSends: z.array(zWhatsAppTemplateSendView),
});
export type WhatsAppTemplateConfigView = z.infer<typeof zWhatsAppTemplateConfigView>;

export const zWhatsAppTemplateSend = z
  .strictObject({
    noticeType: z.enum(WHATSAPP_TEMPLATE_NOTICE_TYPES),
    bookingId: zId.optional(),
    orderId: zId.optional(),
    idempotencyKey: z.string().trim().min(1).max(80).refine(noNul, 'no NUL character').optional(),
  })
  .superRefine((val, ctx) => {
    const isBooking = val.noticeType === 'booking_confirmation' || val.noticeType === 'booking_reminder';
    if (isBooking && (!val.bookingId || val.orderId)) {
      ctx.addIssue({ code: 'custom', message: 'bookingId is required (and orderId forbidden) for booking notices', path: ['bookingId'] });
    }
    if (!isBooking && (!val.orderId || val.bookingId)) {
      ctx.addIssue({ code: 'custom', message: 'orderId is required (and bookingId forbidden) for order/payment notices', path: ['orderId'] });
    }
  });
export type WhatsAppTemplateSendInputContract = z.infer<typeof zWhatsAppTemplateSend>;

export const zPartyWhatsAppConsentAction = z.strictObject({
  partyId: zId,
});

export const zMcpWhatsAppTemplateStatus = z.strictObject({
  configured: z.boolean(),
  enabled: z.boolean(),
  channelActive: z.boolean(),
  transportMode: z.enum(['live', 'stub']),
  monthKey: z.string(),
  monthlyCapVnd: z.string(),
  spentVnd: z.string(),
  remainingVnd: z.string(),
  sentCount: z.number().int(),
  queuedCount: z.number().int(),
  failedCount: z.number().int(),
  unknownCount: z.number().int(),
  perPhoneMonthlyMax: z.number().int(),
  enabledNoticeTypes: z.array(z.enum(WHATSAPP_TEMPLATE_NOTICE_TYPES)),
  noticeCostsVnd: z.strictObject({
    booking_confirmation: z.string().nullable(),
    booking_reminder: z.string().nullable(),
    order_confirmation: z.string().nullable(),
    payment_receipt: z.string().nullable(),
  }),
});
export type McpWhatsAppTemplateStatus = z.infer<typeof zMcpWhatsAppTemplateStatus>;
