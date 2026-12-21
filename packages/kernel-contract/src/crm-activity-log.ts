// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for CRM manual meetings, calls, deal-scoped notes, and unified deal timeline (#9550).
import { z } from 'zod';
import { zConversationKind, zConversationStatus } from './conversations.ts';
import { DEAL_NEXT_STEP_REASONS, DEAL_STAGE_KINDS } from './crm-deals.ts';
import { QUOTE_STATUSES } from './crm-quotes.ts';
import { SALES_ORDER_STATUSES } from './crm-sales-orders.ts';
import { zMeetingStatus, zMeetingVisibility } from './meetings.ts';
import { zId, zLocalDate } from './schemas.ts';

export const CRM_ACTIVITY_KINDS = ['meeting', 'call', 'note'] as const;
export type CrmActivityKind = (typeof CRM_ACTIVITY_KINDS)[number];

export const CRM_ACTIVITY_CHANNELS = ['in_person', 'phone', 'video', 'zalo', 'other'] as const;
export type CrmActivityChannel = (typeof CRM_ACTIVITY_CHANNELS)[number];

export const CRM_ACTIVITY_OUTCOMES = ['completed', 'no_show', 'rescheduled', 'follow_up_needed'] as const;
export type CrmActivityOutcome = (typeof CRM_ACTIVITY_OUTCOMES)[number];

export const CRM_TIMELINE_BOOKING_STATUSES = ['confirmed', 'cancelled', 'no_show'] as const;
export type CrmTimelineBookingStatus = (typeof CRM_TIMELINE_BOOKING_STATUSES)[number];

export const CRM_TIMELINE_FILTERS = [
  'all',
  'emails',
  'calls',
  'conversations',
  'meetings',
  'notes',
  'tasks',
  'events',
  // Legacy combined filter values kept for API backwards compatibility (#11027).
  'meetings_calls',
  'bookings',
  'quotes_chats',
] as const;
export type CrmTimelineFilter = (typeof CRM_TIMELINE_FILTERS)[number];

export const CRM_DEAL_TIMELINE_EVENT_KINDS = [
  'deal.created',
  'deal.won',
  'deal.lost',
  'deal.next_step_raised',
  'deal.next_step_resolved',
] as const;
export type CrmDealTimelineEventKind = (typeof CRM_DEAL_TIMELINE_EVENT_KINDS)[number];

export const CRM_DEAL_NEXT_STEP_CLOSE_REASONS = [
  'deal_edited',
  'deal_moved',
  'deal_closed',
  'quote_decided',
] as const;

export const CRM_ACTIVITY_TITLE_MAX = 300;
export const CRM_ACTIVITY_SUMMARY_MAX = 10000;
export const CRM_ACTIVITY_NEXT_STEP_MAX = 300;
export const CRM_ACTIVITY_ATTENDEE_NAME_MAX = 120;
export const CRM_ACTIVITY_ATTENDEE_ROLE_MAX = 120;
export const CRM_ACTIVITY_ATTENDEES_MAX = 20;
export const CRM_ACTIVITY_DURATION_MAX = 1440;
export const CRM_ACTIVITY_PAGE_SIZE = 30;
export const CRM_TIMELINE_PAGE_SIZE = 40;

const PG_TIMESTAMPTZ_RANGE = /^(?!0000-)\d{4}-.+(?:Z|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)$/i;
const noNul = (value: string): boolean => !value.includes('\u0000');

const zOccurredAt = z.iso
  .datetime({ offset: true })
  .max(64)
  .refine((v) => PG_TIMESTAMPTZ_RANGE.test(v), 'Timestamp must be within PostgreSQL timestamptz range');

export const zCrmActivityKind = z.enum(CRM_ACTIVITY_KINDS);
export const zCrmActivityChannel = z.enum(CRM_ACTIVITY_CHANNELS);
export const zCrmActivityOutcome = z.enum(CRM_ACTIVITY_OUTCOMES);
export const zCrmTimelineFilter = z.enum(CRM_TIMELINE_FILTERS);

export const zActivityAttendee = z.strictObject({
  name: z.string().trim().min(1).max(CRM_ACTIVITY_ATTENDEE_NAME_MAX).refine(noNul, 'NUL character'),
  role: z.string().trim().min(1).max(CRM_ACTIVITY_ATTENDEE_ROLE_MAX).refine(noNul, 'NUL character').optional(),
});
export type ActivityAttendee = z.infer<typeof zActivityAttendee>;

const zOptionalNextStepText = z
  .string()
  .trim()
  .max(CRM_ACTIVITY_NEXT_STEP_MAX)
  .refine(noNul, 'NUL character')
  .transform((v) => (v.length === 0 ? null : v))
  .nullable();

export const zCrmActivityCreate = z
  .strictObject({
    partyId: zId,
    dealId: zId.nullable().optional(),
    kind: zCrmActivityKind,
    channel: zCrmActivityChannel.nullable().optional(),
    title: z.string().trim().min(1).max(CRM_ACTIVITY_TITLE_MAX).refine(noNul, 'NUL character'),
    occurredAt: zOccurredAt.optional(),
    durationMin: z.number().int().min(0).max(CRM_ACTIVITY_DURATION_MAX).nullable().optional(),
    attendees: z.array(zActivityAttendee).max(CRM_ACTIVITY_ATTENDEES_MAX).optional(),
    outcome: zCrmActivityOutcome.nullable().optional(),
    summary: z.string().trim().max(CRM_ACTIVITY_SUMMARY_MAX).refine(noNul, 'NUL character').default(''),
    nextStepText: zOptionalNextStepText.optional(),
    nextStepDueOn: zLocalDate.nullable().optional(),
    createNextStepTask: z.boolean().optional(),
    assigneePositionId: zId.nullable().optional(),
  })
  .refine((v) => !v.createNextStepTask || Boolean(v.nextStepText && v.nextStepText.length > 0), {
    message: 'nextStepText is required when creating a linked next-step task',
    path: ['nextStepText'],
  });
export type CrmActivityCreate = z.infer<typeof zCrmActivityCreate>;

export const zCrmActivityUpdate = z
  .strictObject({
    activityId: zId,
    kind: zCrmActivityKind.optional(),
    channel: zCrmActivityChannel.nullable().optional(),
    dealId: zId.nullable().optional(),
    title: z.string().trim().min(1).max(CRM_ACTIVITY_TITLE_MAX).refine(noNul, 'NUL character').optional(),
    occurredAt: zOccurredAt.optional(),
    durationMin: z.number().int().min(0).max(CRM_ACTIVITY_DURATION_MAX).nullable().optional(),
    attendees: z.array(zActivityAttendee).max(CRM_ACTIVITY_ATTENDEES_MAX).optional(),
    outcome: zCrmActivityOutcome.nullable().optional(),
    summary: z.string().trim().max(CRM_ACTIVITY_SUMMARY_MAX).refine(noNul, 'NUL character').optional(),
    nextStepText: zOptionalNextStepText.optional(),
    nextStepDueOn: zLocalDate.nullable().optional(),
    createNextStepTask: z.boolean().optional(),
    assigneePositionId: zId.nullable().optional(),
  })
  .refine(
    (v) =>
      v.kind !== undefined ||
      v.channel !== undefined ||
      v.dealId !== undefined ||
      v.title !== undefined ||
      v.occurredAt !== undefined ||
      v.durationMin !== undefined ||
      v.attendees !== undefined ||
      v.outcome !== undefined ||
      v.summary !== undefined ||
      v.nextStepText !== undefined ||
      v.nextStepDueOn !== undefined ||
      v.createNextStepTask === true,
    { message: 'At least one field or task creation flag must be provided' },
  );
export type CrmActivityUpdate = z.infer<typeof zCrmActivityUpdate>;

export const zCrmActivityDelete = z.strictObject({ activityId: zId });
export type CrmActivityDelete = z.infer<typeof zCrmActivityDelete>;

export const zCrmActivityDeleted = z.object({ activityId: zId, deleted: z.literal(true) });
export type CrmActivityDeleted = z.infer<typeof zCrmActivityDeleted>;

export const zCrmActivityItem = z.strictObject({
  id: zId,
  kind: zCrmActivityKind,
  channel: zCrmActivityChannel.nullable(),
  dealId: zId.nullable(),
  dealTitle: z.string().nullable(),
  partyId: zId,
  partyName: z.string().nullable(),
  title: z.string(),
  occurredAt: z.string(),
  durationMin: z.number().int().nullable(),
  attendees: z.array(zActivityAttendee),
  outcome: zCrmActivityOutcome.nullable(),
  summary: z.string(),
  nextStepText: z.string().nullable(),
  nextStepDueOn: z.string().nullable(),
  linkedTaskId: zId.nullable(),
  createdByUserId: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  canEdit: z.boolean(),
  canDelete: z.boolean(),
});
export type CrmActivityItem = z.infer<typeof zCrmActivityItem>;

export const zCrmActivityCursor = z.strictObject({
  occurredAt: zOccurredAt,
  id: zId,
});
export type CrmActivityCursor = z.infer<typeof zCrmActivityCursor>;

export const zCrmPartyActivityListQuery = z.strictObject({
  partyId: zId,
  dealId: zId.optional(),
  kind: zCrmActivityKind.optional(),
  cursor: zCrmActivityCursor.nullable().optional(),
  limit: z.number().int().min(1).max(CRM_ACTIVITY_PAGE_SIZE).optional(),
});
export type CrmPartyActivityListQuery = z.infer<typeof zCrmPartyActivityListQuery>;

export const zCrmPartyActivityPage = z.strictObject({
  items: z.array(zCrmActivityItem),
  nextCursor: z.strictObject({ occurredAt: z.string(), id: zId }).nullable(),
});
export type CrmPartyActivityPage = z.infer<typeof zCrmPartyActivityPage>;

export const zCrmTimelineCursor = z.strictObject({
  at: zOccurredAt,
  id: zId,
});
export type CrmTimelineCursor = z.infer<typeof zCrmTimelineCursor>;

export const zCrmDealTimelineQuery = z.strictObject({
  dealId: zId,
  filter: zCrmTimelineFilter.default('all'),
  cursor: zCrmTimelineCursor.nullable().optional(),
  limit: z.number().int().min(1).max(CRM_TIMELINE_PAGE_SIZE).optional(),
});
export type CrmDealTimelineQuery = z.infer<typeof zCrmDealTimelineQuery>;

export const zCrmDealTimelineItem = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('activity'),
    id: zId,
    at: z.string(),
    activity: zCrmActivityItem,
  }),
  z.strictObject({
    source: z.literal('ai_meeting'),
    id: zId,
    at: z.string(),
    meetingId: zId,
    title: z.string(),
    status: zMeetingStatus,
    visibility: zMeetingVisibility,
    startedAt: z.string().nullable(),
    decisions: z.number().int().min(0),
    openItems: z.number().int().min(0),
  }),
  z.strictObject({
    source: z.literal('booking'),
    id: zId,
    at: z.string(),
    bookingId: zId,
    status: z.enum(CRM_TIMELINE_BOOKING_STATUSES),
    eventTitle: z.string(),
    startsAt: z.string(),
    endsAt: z.string(),
    visitorName: z.string().nullable(),
  }),
  z.strictObject({
    source: z.literal('conversation'),
    id: zId,
    at: z.string(),
    conversationId: zId,
    kind: zConversationKind,
    status: zConversationStatus,
    channelProvider: z.string(),
    channelName: z.string(),
    lastMessageAt: z.string().nullable(),
  }),
  z.strictObject({
    source: z.literal('quote'),
    id: zId,
    at: z.string(),
    quoteId: zId,
    number: z.string().nullable(),
    revision: z.number().int().min(1),
    status: z.enum(QUOTE_STATUSES),
    total: z.string(),
    validUntil: z.string(),
  }),
  z.strictObject({
    source: z.literal('sales_order'),
    id: zId,
    at: z.string(),
    orderId: zId,
    number: z.string(),
    status: z.enum(SALES_ORDER_STATUSES),
    total: z.string(),
    orderDate: z.string(),
  }),
  z.strictObject({
    source: z.literal('deal_event'),
    id: zId,
    at: z.string(),
    eventKind: z.enum(CRM_DEAL_TIMELINE_EVENT_KINDS),
    stageKind: z.enum(DEAL_STAGE_KINDS).nullable(),
    stageName: z.string().nullable(),
    lostReason: z.string().nullable(),
    nextStepReason: z.enum(DEAL_NEXT_STEP_REASONS).nullable(),
    closedReason: z.enum(CRM_DEAL_NEXT_STEP_CLOSE_REASONS).nullable(),
  }),
]);
export type CrmDealTimelineItem = z.infer<typeof zCrmDealTimelineItem>;

export const zCrmDealTimeline = z.strictObject({
  items: z.array(zCrmDealTimelineItem),
  nextCursor: z.strictObject({ at: z.string(), id: zId }).nullable(),
});
export type CrmDealTimeline = z.infer<typeof zCrmDealTimeline>;
