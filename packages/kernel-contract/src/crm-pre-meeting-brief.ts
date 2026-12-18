// SPDX-License-Identifier: AGPL-3.0-only
// Wake-driven Dy pre-meeting brief drafts and configurable quiet-customer threshold (#9751, docs/plan/crm.md §10.4).
// All amounts are decimal strings; zero raw customer email/phone/address or private meeting prose is placed in facts.
import { z } from 'zod';
import { DEAL_NEXT_STEP_REASONS } from './crm-deals.ts';
import { zId, zLocalDate, zMoney } from './schemas.ts';

// Org-admin configurable quiet-customer threshold (days without contact); defaults to 60 matching existing quiet-customer behavior.
export const QUIET_CUSTOMER_DAYS_DEFAULT = 60;
export const QUIET_CUSTOMER_DAYS_MIN = 7;
export const QUIET_CUSTOMER_DAYS_MAX = 90;

export const zQuietCustomerSetting = z.strictObject({
  quietCustomerDays: z.number().int().min(QUIET_CUSTOMER_DAYS_MIN).max(QUIET_CUSTOMER_DAYS_MAX),
  isDefault: z.boolean(),
});
export type QuietCustomerSetting = z.infer<typeof zQuietCustomerSetting>;

export const zQuietCustomerSettingSet = z.strictObject({
  quietCustomerDays: z.number().int().min(QUIET_CUSTOMER_DAYS_MIN).max(QUIET_CUSTOMER_DAYS_MAX),
});
export type QuietCustomerSettingSet = z.infer<typeof zQuietCustomerSettingSet>;

// Wake-driven pre-meeting brief enums (mirrored in packages/db/src/schema.ts & check-unions.db.test.ts).
export const PRE_MEETING_BRIEF_TARGET_KINDS = ['booking', 'meeting'] as const;
export type PreMeetingBriefTargetKind = (typeof PRE_MEETING_BRIEF_TARGET_KINDS)[number];

export const PRE_MEETING_BRIEF_STATUSES = ['pending', 'acknowledged', 'dismissed', 'expired'] as const;
export type PreMeetingBriefStatus = (typeof PRE_MEETING_BRIEF_STATUSES)[number];

export const PRE_MEETING_BRIEF_ORIGINS = ['ai', 'fallback'] as const;
export type PreMeetingBriefOrigin = (typeof PRE_MEETING_BRIEF_ORIGINS)[number];

// Bounded lead window for proactive pre-meeting brief staging (15m..18h for bookings matching booking_prep, 15m..24h for meetings).
export const PRE_MEETING_BRIEF_MIN_MINUTES = 15;
export const PRE_MEETING_BRIEF_BOOKING_LEAD_HOURS = 18;
export const PRE_MEETING_BRIEF_LEAD_HOURS = 24;
export const PRE_MEETING_BRIEF_DEALS_MAX = 5;
export const PRE_MEETING_BRIEF_POINTS_MAX = 4;
export const PRE_MEETING_BRIEF_LIST_MAX = 20;

export const zPreMeetingBriefDealFact = z.strictObject({
  id: zId,
  title: z.string().min(1).max(200),
  stage: z.string().min(1).max(80),
  amount: zMoney.nullable(),
  expectedClose: zLocalDate.nullable(),
});
export type PreMeetingBriefDealFact = z.infer<typeof zPreMeetingBriefDealFact>;

export const zPreMeetingBriefQuoteFact = z.strictObject({
  id: zId,
  dealId: zId,
  label: z.string().min(1).max(80),
  total: zMoney,
  status: z.enum(['sent', 'accepted', 'declined', 'superseded']),
  validUntil: zLocalDate,
  expired: z.boolean(),
});
export type PreMeetingBriefQuoteFact = z.infer<typeof zPreMeetingBriefQuoteFact>;

export const zPreMeetingBriefQuietAlert = z.strictObject({
  daysQuiet: z.number().int().min(0),
  thresholdDays: z.number().int().min(QUIET_CUSTOMER_DAYS_MIN).max(QUIET_CUSTOMER_DAYS_MAX),
});
export type PreMeetingBriefQuietAlert = z.infer<typeof zPreMeetingBriefQuietAlert>;

export const zPreMeetingBriefFacts = z.strictObject({
  openDealsCount: z.number().int().min(0).default(0),
  deals: z.array(zPreMeetingBriefDealFact).max(PRE_MEETING_BRIEF_DEALS_MAX).default([]),
  openNextStepsCount: z.number().int().min(0).default(0),
  nextStepReasons: z.array(z.enum(DEAL_NEXT_STEP_REASONS)).max(5).default([]),
  latestQuote: zPreMeetingBriefQuoteFact.nullable().default(null),
  recentActivity: z
    .strictObject({
      count: z.number().int().min(0),
      lastOn: zLocalDate.nullable(),
    })
    .default({ count: 0, lastOn: null }),
  quietCustomerAlert: zPreMeetingBriefQuietAlert.nullable().default(null),
});
export type PreMeetingBriefFacts = z.infer<typeof zPreMeetingBriefFacts>;

export const zPreMeetingBriefItem = z.strictObject({
  id: zId,
  targetKind: z.enum(PRE_MEETING_BRIEF_TARGET_KINDS),
  targetId: zId,
  targetStartsAt: z.iso.datetime({ offset: true }),
  partyId: zId,
  partyName: z.string(),
  dealId: zId.nullable(),
  dealTitle: z.string().nullable(),
  status: z.enum(PRE_MEETING_BRIEF_STATUSES),
  origin: z.enum(PRE_MEETING_BRIEF_ORIGINS),
  tainted: z.boolean(),
  summary: z.string().min(1).max(600),
  points: z.array(z.string().min(1).max(300)).min(1).max(PRE_MEETING_BRIEF_POINTS_MAX),
  facts: zPreMeetingBriefFacts,
  quietDays: z.number().int().min(0).nullable(),
  quietThresholdDays: z.number().int().min(QUIET_CUSTOMER_DAYS_MIN).max(QUIET_CUSTOMER_DAYS_MAX),
  decidedBy: zId.nullable(),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
  expiresAt: z.iso.datetime({ offset: true }),
  createdAt: z.iso.datetime({ offset: true }),
});
export type PreMeetingBriefItem = z.infer<typeof zPreMeetingBriefItem>;

export const zPreMeetingBriefListInput = z.strictObject({
  dealId: zId.optional(),
  partyId: zId.optional(),
  meetingId: zId.optional(),
  bookingId: zId.optional(),
  status: z.enum(['pending', 'all']).optional(),
  limit: z.number().int().min(1).max(PRE_MEETING_BRIEF_LIST_MAX).optional(),
});
export type PreMeetingBriefListInput = z.infer<typeof zPreMeetingBriefListInput>;

export const zPreMeetingBriefListOutput = z.strictObject({
  items: z.array(zPreMeetingBriefItem).max(PRE_MEETING_BRIEF_LIST_MAX),
});
export type PreMeetingBriefListOutput = z.infer<typeof zPreMeetingBriefListOutput>;

export const zPreMeetingBriefDecideInput = z.strictObject({
  briefId: zId,
});
export type PreMeetingBriefDecideInput = z.infer<typeof zPreMeetingBriefDecideInput>;

export const zPreMeetingBriefDecideOutput = z.strictObject({
  id: zId,
  status: z.enum(['acknowledged', 'dismissed']),
  decidedAt: z.iso.datetime({ offset: true }),
});
export type PreMeetingBriefDecideOutput = z.infer<typeof zPreMeetingBriefDecideOutput>;

// System-only worker queries across modules/meetings -> modules/crm boundary (ADR-0031, zero prose).
export const zPreMeetingBriefUpcomingInput = z.strictObject({
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  limit: z.number().int().min(1).max(100).optional(),
});
export type PreMeetingBriefUpcomingInput = z.infer<typeof zPreMeetingBriefUpcomingInput>;

export const zPreMeetingBriefUpcomingMeeting = z.strictObject({
  meetingId: zId,
  partyId: zId.nullable(),
  dealId: zId.nullable(),
  startsAt: z.iso.datetime({ offset: true }),
});
export type PreMeetingBriefUpcomingMeeting = z.infer<typeof zPreMeetingBriefUpcomingMeeting>;

export const zPreMeetingBriefVisibleInput = z.strictObject({
  meetingIds: z.array(zId).max(100),
});
export type PreMeetingBriefVisibleInput = z.infer<typeof zPreMeetingBriefVisibleInput>;

export const zPreMeetingBriefVisibleOutput = z.strictObject({
  visible: z.array(
    z.strictObject({
      id: zId,
      startsAt: z.iso.datetime({ offset: true }),
    }),
  ),
});
export type PreMeetingBriefVisibleOutput = z.infer<typeof zPreMeetingBriefVisibleOutput>;
