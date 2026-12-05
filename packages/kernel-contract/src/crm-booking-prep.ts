// SPDX-License-Identifier: AGPL-3.0-only
// Dy's brief before a customer booking (issue #6512, from #4995, owner decision 2026-12-04). When the org turned it on, the worker prepares each confirmed booking with a known contact before it starts
// (once per start time), and the host sees the brief on the booking. Two parts:
// - the facts, read live when the host opens the booking, under the reader's own rules (no email, phone, address, tax code or bank account): the contact's open deals and latest sent quote, the past
//   bookings the reader may read and the conversations their row security lets them read (a count and a day, never a message);
// - Dy's words, stored by the worker: a short summary and 2 to 3 points to raise, written from the deal facts only and refused whole when they hold a figure, link or name the facts do not hold.
// Nothing is sent to the customer. With AI off, spent, failing or refused the booking shows the facts alone.
import { z } from 'zod';
import { DEAL_STAGE_KINDS } from './crm-deals.ts';
import { MEETING_BRIEF_QUOTE_STATUSES } from './crm-meeting-brief.ts';
import { zId } from './schemas.ts';

// off: the org has not turned it on (and nothing was prepared) or the booking has no known contact; waiting: on, the worker has not prepared this booking yet (it does so within the 18 hours before the
// start); plain: prepared, the facts stand alone (AI off, spent, failing, refused, or no open deal to write about); ai: prepared with Dy's words.
export const BOOKING_PREP_STATES = ['off', 'waiting', 'plain', 'ai'] as const;
export type BookingPrepState = (typeof BOOKING_PREP_STATES)[number];

// The most deals the facts list names; `count` says how many there are.
export const BOOKING_PREP_DEALS_MAX = 3;

export const zBookingPrepInput = z.strictObject({ bookingId: zId });
export type BookingPrepInput = z.infer<typeof zBookingPrepInput>;

export const zBookingPrep = z.strictObject({
  bookingId: zId,
  state: z.enum(BOOKING_PREP_STATES),
  // When the worker prepared it; null unless `state` is plain or ai.
  preparedAt: z.iso.datetime().nullable(),
  // The contact the booking is with, null when the booking has none known (then `state` is off).
  contact: z.strictObject({ id: zId, name: z.string() }).nullable(),
  openDeals: z.strictObject({
    count: z.number().int().nonnegative(),
    items: z.array(z.strictObject({ id: zId, title: z.string(), stage: z.string(), status: z.enum(DEAL_STAGE_KINDS), amount: z.string().nullable(), expectedClose: z.string().nullable() })).max(BOOKING_PREP_DEALS_MAX),
  }),
  quote: z.strictObject({ id: zId, dealId: zId, label: z.string(), total: z.string(), status: z.enum(MEETING_BRIEF_QUOTE_STATUSES), validUntil: z.string(), expired: z.boolean() }).nullable(),
  // The other bookings with this contact that the reader may read (the types they lead or hold, or all for an owner or admin) and the day of the latest one before this booking.
  pastBookings: z.strictObject({ count: z.number().int().nonnegative(), lastOn: z.string().nullable() }),
  // The conversations with the contact that the reader's row security lets them read, and the day of the latest message.
  conversations: z.strictObject({ count: z.number().int().nonnegative(), lastOn: z.string().nullable() }),
  // Dy's words: null unless `state` is 'ai'.
  summary: z.string().nullable(),
  points: z.array(z.string()).max(3),
});
export type BookingPrep = z.infer<typeof zBookingPrep>;

// The org's switch: off until an owner or an admin turns it on, and off again at any time. Every role of the CRM reads it.
export const zBookingPrepSettings = z.strictObject({ enabled: z.boolean() });
export type BookingPrepSettings = z.infer<typeof zBookingPrepSettings>;
export const zBookingPrepSettingsInput = z.strictObject({ enabled: z.boolean() });
export type BookingPrepSettingsInput = z.infer<typeof zBookingPrepSettingsInput>;
