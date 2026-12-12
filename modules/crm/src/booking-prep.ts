// SPDX-License-Identifier: AGPL-3.0-only
// Dy's brief before a customer booking (issue #6512, from #4995, owner decision 2026-12-04). The org turns it on (off by default: crm.booking_prep.set_enabled, owners and admins); the worker's sweep then
// prepares each confirmed booking with a known contact (booking.party_id) in the 18 hours before it starts, once per start time. Four parts:
// - crm.booking_prep.due and crm.booking_prep.source (system queries): which bookings wait and the facts Dy writes from. They read only what every member who may read a deal may read (the contact's open
//   deals, their open next steps and the latest sent quote); never a message, an email, a phone or an address. A booking with no open deal gets no model call (the facts stand alone).
// - crm.booking_prep.store (system command): the one write, Dy's words or none, once per start time (`prep_starts_at`): a second run, a cancelled or moved booking, an org that turned it off meanwhile or a
//   booking that has started stores nothing.
// - crm.booking.prep (a read of the booking's reader): the facts are read live under the reader's own rules, so a member sees only what their role may read: the booking itself (the types they lead or hold; an
//   owner or an admin all), the past bookings of that scope, and the conversations their row security lets them read (a count and a day, never a message). Dy's stored words are shown with them.
// - the org's switch (crm.booking_prep.settings, crm.booking_prep.set_enabled).
// Nothing is sent to the customer and no deal, quote or booking is changed here.
import { sql } from 'kysely';
import { z } from 'zod';
import { BOOKING_PREP_DEALS_MAX, zBookingPrepInput, zBookingPrepSettingsInput, zId, zonedDate, type BookingPrep, type BookingPrepSettings } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { partyBookings, readableBooking } from './bookings.ts';
import { timeOf } from './meeting-brief.ts';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const ZONE = 'Asia/Ho_Chi_Minh';

// How long before the start the worker prepares a booking, and the least time left for it to be worth doing (the sweep runs every 15 minutes).
export const BOOKING_PREP_LEAD_HOURS = 18;
export const BOOKING_PREP_MIN_MINUTES = 15;
// Bookings one org's pass prepares at most; the rest wait for the next pass.
export const BOOKING_PREP_PER_ORG = 20;
// The past bookings counted at most.
const PAST_BOOKINGS_MAX = 50;

export type BookingPrepStep = 'no_activity' | 'past_close' | 'quote_unanswered' | 'quote_expiring';

// The facts every reader of a deal may read, by code (the same for the worker and the live read).
interface DealFacts {
  count: number;
  items: Array<{ id: string; title: string; stage: string; status: 'open' | 'won' | 'lost'; amount: string | null; expectedClose: string | null }>;
  quote: { id: string; dealId: string; label: string; total: string; status: 'sent' | 'accepted' | 'declined' | 'superseded'; validUntil: string; expired: boolean; sentOn: string | null } | null;
}

async function dealFacts(ctx: Pick<QueryContext, 'trx' | 'orgId'>, partyId: string): Promise<DealFacts> {
  const deals = await sql<{ id: string; title: string; amount: string; expected_close: string | null; stage: string; kind: 'open' | 'won' | 'lost' }>`
    SELECT d.id, d.title, d.amount::text AS amount, d.expected_close::text AS expected_close, s.name AS stage, s.kind
    FROM ludy_crm.deal d
    JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
    WHERE d.org_id = ${ctx.orgId}::uuid AND d.party_id = ${partyId}::uuid AND d.closed_at IS NULL
    ORDER BY d.updated_at DESC, d.id
    LIMIT ${BOOKING_PREP_DEALS_MAX}::int`.execute(ctx.trx);
  const total = await sql<{ n: number }>`SELECT count(*)::int AS n FROM ludy_crm.deal d WHERE d.org_id = ${ctx.orgId}::uuid AND d.party_id = ${partyId}::uuid AND d.closed_at IS NULL`.execute(ctx.trx);
  // The latest sent quote of the contact's open deals (a draft has no number; expiry is not stored, so a lapsed quote stays `sent` and is told apart here).
  const quotes = await sql<{ id: string; deal_id: string; number: string; revision: number; total: string; status: 'sent' | 'accepted' | 'declined' | 'superseded'; valid_until: string; expired: boolean; sent_on: string | null }>`
    SELECT q.id, q.deal_id, q.number, q.revision, q.total::text AS total, q.status, q.valid_until::text AS valid_until,
           (q.status = 'sent' AND q.valid_until < (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS expired,
           ((coalesce(q.sent_at, q.created_at)) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS sent_on
    FROM ludy_crm.quote q
    JOIN ludy_crm.deal d ON d.org_id = q.org_id AND d.id = q.deal_id AND d.closed_at IS NULL
    WHERE q.org_id = ${ctx.orgId}::uuid AND q.party_id = ${partyId}::uuid AND d.party_id = ${partyId}::uuid AND q.number IS NOT NULL AND q.status IN ('sent', 'accepted', 'declined')
    ORDER BY coalesce(q.sent_at, q.created_at) DESC, q.id DESC
    LIMIT 1`.execute(ctx.trx);
  const quote = quotes.rows[0];
  return {
    count: total.rows[0]?.n ?? 0,
    items: deals.rows.map((r) => {
      const amount = money(r.amount);
      return { id: r.id, title: r.title, stage: r.stage, status: r.kind, amount: amount.greaterThan(0) ? amount.toFixed() : null, expectedClose: r.expected_close };
    }),
    quote: quote
      ? { id: quote.id, dealId: quote.deal_id, label: quote.revision > 1 ? `${quote.number}-R${quote.revision}` : quote.number, total: quote.total, status: quote.status, validUntil: quote.valid_until, expired: quote.expired, sentOn: quote.sent_on }
      : null,
  };
}

async function enabledFor(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<boolean> {
  const row = await ctx.trx.selectFrom('ludy_crm.deal_setting').select('booking_prep_on').where('org_id', '=', ctx.orgId).executeTakeFirst();
  return row?.booking_prep_on === true;
}

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

// ---- the org's switch -------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const bookingPrepSettings = defineQuery({
  name: 'crm.booking_prep.settings',
  input: z.strictObject({}),
  access: STAFF,
  handler: async (ctx): Promise<BookingPrepSettings> => ({ enabled: await enabledFor(ctx) }),
});

// Owners and admins turn the preparation on or off. Off stops new briefs at the next pass; what was prepared stays on its booking.
export const bookingPrepSetEnabled = defineCommand({
  name: 'crm.booking_prep.set_enabled',
  input: zBookingPrepSettingsInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<BookingPrepSettings> => {
    const userId = userOf(ctx.actor);
    await ctx.trx
      .insertInto('ludy_crm.deal_setting')
      .values({ org_id: ctx.orgId, booking_prep_on: input.enabled, set_by: userId, created_at: ctx.now, updated_at: ctx.now })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ booking_prep_on: input.enabled, updated_at: ctx.now }))
      .execute();
    ctx.audit({ bookingPrep: input.enabled });
    return { enabled: input.enabled };
  },
});

// ---- the worker's side ------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface BookingPrepDue {
  bookingId: string;
  startsAt: string;
}

// The bookings of this org that wait: confirmed, a known contact, starting in more than 15 minutes and within 18 hours, not prepared for this start time. None while the org's switch is off.
export const bookingPrepDue = defineQuery({
  name: 'crm.booking_prep.due',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx): Promise<BookingPrepDue[]> => {
    if (!(await enabledFor(ctx))) return [];
    const now = Date.now();
    const rows = await ctx.trx
      .selectFrom('ludy_crm.booking')
      .select(['id', 'starts_at'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'confirmed')
      .where('party_id', 'is not', null)
      .where('party_unverified', '=', false)
      .where('starts_at', '>', new Date(now + BOOKING_PREP_MIN_MINUTES * 60_000))
      .where('starts_at', '<=', new Date(now + BOOKING_PREP_LEAD_HOURS * 3_600_000))
      .where(sql<boolean>`prep_starts_at IS DISTINCT FROM starts_at`)
      .orderBy('starts_at')
      .orderBy('id')
      .limit(BOOKING_PREP_PER_ORG)
      .execute();
    return rows.map((r) => ({ bookingId: r.id, startsAt: new Date(r.starts_at).toISOString() }));
  },
});

// What Dy writes from: the meeting and the contact's newest open deal, its open next steps and the latest sent quote. `brief` is null when the contact has no open deal: nothing to write about, the booking
// shows the facts alone. The whole answer is null when the booking is no longer due (cancelled, moved, started, prepared already, the switch off).
export interface BookingPrepSource {
  bookingId: string;
  startsAt: string;
  // The contact the facts were read for: the store refuses when the booking has another one by then (a merge during the model call).
  partyId: string;
  // Whether anything is known of the contact besides this booking (an open deal, another confirmed booking, a conversation). A booking with a contact nobody knows yet has nothing to prepare.
  known: boolean;
  brief: {
    meeting: { title: string; startsOn: string; startsTime: string; timeZone: string; guestName: string | null };
    deal: { title: string; stage: string; status: 'open' | 'won' | 'lost'; amount: string | null; expectedClose: string | null; contactName: string };
    nextSteps: Array<{ reason: BookingPrepStep; sinceOn: string }>;
    quote: { label: string; total: string; status: 'sent' | 'accepted' | 'declined' | 'superseded'; validUntil: string; expired: boolean; sentOn: string | null } | null;
  } | null;
}

export const bookingPrepSource = defineQuery({
  name: 'crm.booking_prep.source',
  input: z.strictObject({ bookingId: zId, startsAt: z.iso.datetime() }),
  access: 'system',
  handler: async (ctx, input): Promise<BookingPrepSource | null> => {
    if (!(await enabledFor(ctx))) return null;
    const booking = await ctx.trx
      .selectFrom('ludy_crm.booking as b')
      .innerJoin('ludy_crm.event_type as e', (j) => j.onRef('e.org_id', '=', 'b.org_id').onRef('e.id', '=', 'b.event_type_id'))
      .select(['b.id', 'b.starts_at', 'b.status', 'b.party_id', 'b.party_unverified', 'b.time_zone', 'b.visitor_name', 'e.title', sql<boolean>`b.prep_starts_at IS NOT DISTINCT FROM b.starts_at`.as('prepared')])
      .where('b.org_id', '=', ctx.orgId)
      .where('b.id', '=', input.bookingId)
      .executeTakeFirst();
    if (!booking || booking.status !== 'confirmed' || booking.party_id === null || booking.party_unverified) return null;
    const startsAt = new Date(booking.starts_at).getTime();
    if (startsAt !== Date.parse(input.startsAt) || startsAt <= Date.now() || booking.prepared) return null;
    const party = await ctx.trx.selectFrom('ludy_kernel.party').select('name').where('org_id', '=', ctx.orgId).where('id', '=', booking.party_id).executeTakeFirst();
    const facts = await dealFacts(ctx, booking.party_id);
    // Existence only, never a count or a word: another confirmed booking of the contact, or a conversation with them (the worker's context reads no message here).
    const seen = await sql<{ known: boolean }>`
      SELECT (EXISTS (SELECT 1 FROM ludy_crm.booking o WHERE o.org_id = ${ctx.orgId}::uuid AND o.party_id = ${booking.party_id}::uuid AND o.party_unverified = false AND o.id <> ${booking.id}::uuid AND o.status = 'confirmed')
           OR EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = ${ctx.orgId}::uuid AND c.party_id = ${booking.party_id}::uuid)) AS known`.execute(ctx.trx);
    const known = facts.count > 0 || seen.rows[0]?.known === true;
    const deal = facts.items[0];
    if (!deal || !party) return { bookingId: booking.id, startsAt: new Date(startsAt).toISOString(), partyId: booking.party_id, known, brief: null };
    const steps = await sql<{ reason: BookingPrepStep; since_on: string }>`
      SELECT n.reason, n.since_on::text AS since_on
      FROM ludy_crm.deal_next_step n
      WHERE n.org_id = ${ctx.orgId}::uuid AND n.deal_id = ${deal.id}::uuid AND n.status = 'open' AND (n.snoozed_until IS NULL OR n.snoozed_until <= now())
      ORDER BY n.since_on, n.id
      LIMIT 3`.execute(ctx.trx);
    return {
      bookingId: booking.id,
      startsAt: new Date(startsAt).toISOString(),
      partyId: booking.party_id,
      known,
      brief: {
        meeting: { title: booking.title, startsOn: zonedDate(booking.time_zone, startsAt), startsTime: timeOf(booking.time_zone, startsAt), timeZone: booking.time_zone, guestName: booking.visitor_name },
        deal: { title: deal.title, stage: deal.stage, status: deal.status, amount: deal.amount, expectedClose: deal.expectedClose, contactName: party.name },
        nextSteps: steps.rows.map((r) => ({ reason: r.reason, sinceOn: r.since_on })),
        quote: facts.quote ? { label: facts.quote.label, total: facts.quote.total, status: facts.quote.status, validUntil: facts.quote.validUntil, expired: facts.quote.expired, sentOn: facts.quote.sentOn } : null,
      },
    };
  },
});

// The one write: Dy's words (a summary and 2 to 3 points), or none ('plain'), or a contact nobody knows yet ('none'). Once per start time: a booking prepared for this start stores nothing again, so a retried job, two workers and a sweep that
// overlaps its last one write once. A booking that was cancelled, moved, has started, lost its contact or whose org turned the switch off meanwhile stores nothing.
export const bookingPrepStore = defineCommand({
  name: 'crm.booking_prep.store',
  input: z.strictObject({
    bookingId: zId,
    startsAt: z.iso.datetime(),
    // The contact `source` read the facts for.
    partyId: zId,
    // false: nothing is known of the contact yet, so the booking is marked prepared (not looked at again) and shows nothing.
    known: z.boolean(),
    words: z.strictObject({ summary: z.string().min(1).max(600), points: z.array(z.string().min(1).max(300)).min(2).max(3) }).nullable(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ stored: boolean }> => {
    const setting = await ctx.trx.selectFrom('ludy_crm.deal_setting').select('booking_prep_on').where('org_id', '=', ctx.orgId).executeTakeFirst();
    if (setting?.booking_prep_on !== true) return { stored: false };
    const booking = await ctx.trx.selectFrom('ludy_crm.booking').select(['id', 'status', 'starts_at', 'party_id', 'party_unverified', sql<boolean>`prep_starts_at IS NOT DISTINCT FROM starts_at`.as('prepared')]).where('org_id', '=', ctx.orgId).where('id', '=', input.bookingId).forUpdate().executeTakeFirst();
    if (!booking || booking.status !== 'confirmed' || booking.party_id === null || booking.party_unverified || booking.party_id !== input.partyId) return { stored: false };
    const startsAt = new Date(booking.starts_at).getTime();
    if (startsAt !== Date.parse(input.startsAt) || startsAt <= ctx.now.getTime()) return { stored: false };
    if (booking.prepared) return { stored: false };
    const state = !input.known ? 'none' : input.words ? 'ai' : 'plain';
    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({
        // From the row's own time, so no precision is lost to a JS Date: the due and prepared checks compare the two in SQL.
        prep_starts_at: sql`starts_at`,
        prep_at: ctx.now,
        prep_state: state,
        prep_summary: input.known ? (input.words?.summary ?? null) : null,
        prep_points: input.known && input.words ? JSON.stringify(input.words.points) : null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .execute();
    // Ids and a word only: no summary or point goes to the audit log.
    ctx.audit({ bookingId: booking.id, state });
    return { stored: true };
  },
});

// Dy's words are cleared once the booking has ended or is no longer confirmed (data minimization, #6556): the booking keeps its state as the facts alone, and nothing else changes. System only, whatever the org's switch says now.
export const bookingPrepClearEnded = defineCommand({
  name: 'crm.booking_prep.clear_ended',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ cleared: number }> => {
    const result = await sql`
      UPDATE ludy_crm.booking
         SET prep_summary = NULL, prep_points = NULL, prep_state = CASE WHEN prep_state = 'ai' THEN 'plain' ELSE prep_state END
       WHERE org_id = ${ctx.orgId}::uuid AND (prep_summary IS NOT NULL OR prep_points IS NOT NULL) AND (ends_at <= ${ctx.now} OR status <> 'confirmed')`.execute(ctx.trx);
    const cleared = Number(result.numAffectedRows ?? 0);
    // A count only: no word goes to the audit log.
    if (cleared > 0) ctx.audit({ cleared });
    return { cleared };
  },
});

// ---- the host's read --------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const bookingPrepGet = defineQuery({
  name: 'crm.booking.prep',
  input: zBookingPrepInput,
  access: STAFF,
  handler: async (ctx, input): Promise<BookingPrep> => {
    // The booking is read by the screens' own rule: a member reads the bookings they lead or hold, an owner or an admin all of them; any other is not found.
    const booking = await readableBooking(ctx, input.bookingId);
    const userId = userOf(ctx.actor);
    const stored = await ctx.trx
      .selectFrom('ludy_crm.booking')
      .select(['prep_at', 'prep_state', 'prep_summary', 'prep_points', sql<boolean>`prep_starts_at IS NOT DISTINCT FROM starts_at`.as('same_start')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .executeTakeFirstOrThrow();
    const empty = { count: 0, lastOn: null };
    const none = (state: BookingPrep['state'], contact: BookingPrep['contact']): BookingPrep => ({
      bookingId: booking.id,
      state,
      preparedAt: null,
      contact,
      openDeals: { count: 0, items: [] },
      quote: null,
      pastBookings: empty,
      conversations: empty,
      summary: null,
      points: [],
    });
    if (booking.partyId === null || booking.partyUnverified) return none('off', null);
    const party = await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name']).where('org_id', '=', ctx.orgId).where('id', '=', booking.partyId).executeTakeFirst();
    if (!party) return none('off', null);
    const contact = { id: party.id, name: party.name };
    // A brief made for another start time (the booking was moved since) is not this booking's.
    const current = stored.prep_state !== null && stored.same_start;
    const upcoming = booking.status === 'confirmed' && Date.parse(booking.startsAt) > Date.now();
    // What `known` found in the system context (an out-of-scope conversation, another host's booking) never shows: a brief with nothing in it that this reader may read is `off` below, so the state
    // tells a host nothing about what exists outside their scope. A booking prepared as 'none' is read as 'plain' here.
    const state: BookingPrep['state'] = current ? (stored.prep_state === 'ai' ? 'ai' : 'plain') : upcoming && (await enabledFor(ctx)) ? 'waiting' : 'off';
    if (state === 'off') return none('off', contact);

    const deals = await dealFacts(ctx, party.id);
    // The past bookings the reader may read (their own scope): the confirmed ones that started before this booking, newest first.
    const manages = ctx.role === 'owner' || ctx.role === 'admin';
    const past = (await partyBookings(ctx, userId, manages ? 'org' : 'mine', party.id, PAST_BOOKINGS_MAX)).filter((b) => b.status === 'confirmed' && b.id !== booking.id && Date.parse(b.startsAt) < Date.parse(booking.startsAt));
    // The conversations through the reader's own row-level security: one that holds no message they may read is not counted.
    const talked = await sql<{ n: number; last_on: string | null }>`
      SELECT count(DISTINCT c.id)::int AS n, (max(m.sent_at) AT TIME ZONE ${ZONE})::date::text AS last_on
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.conversation_message m ON m.org_id = c.org_id AND m.conversation_id = c.id AND m.platform_removed_at IS NULL AND m.hidden_at IS NULL
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.party_id = ${party.id}::uuid`.execute(ctx.trx);
    // Nothing in the brief that this reader may read (no deal, quote, earlier booking or conversation of theirs, and no words): nothing shows, whatever the system context found.
    if (state === 'plain' && deals.count === 0 && !deals.quote && past.length === 0 && (talked.rows[0]?.n ?? 0) === 0) return none('off', contact);
    const points = Array.isArray(stored.prep_points) ? (stored.prep_points as unknown[]).filter((p): p is string => typeof p === 'string') : [];
    return {
      bookingId: booking.id,
      state,
      preparedAt: current && stored.prep_at !== null ? new Date(stored.prep_at).toISOString() : null,
      contact,
      openDeals: { count: deals.count, items: deals.items },
      quote: deals.quote ? { id: deals.quote.id, dealId: deals.quote.dealId, label: deals.quote.label, total: deals.quote.total, status: deals.quote.status, validUntil: deals.quote.validUntil, expired: deals.quote.expired } : null,
      pastBookings: { count: past.length, lastOn: past[0] ? zonedDate(ZONE, Date.parse(past[0].startsAt)) : null },
      conversations: { count: talked.rows[0]?.n ?? 0, lastOn: talked.rows[0]?.last_on ?? null },
      summary: current && state === 'ai' ? stored.prep_summary : null,
      points: current && state === 'ai' ? points.slice(0, 3) : [],
    };
  },
});

export const bookingPrepCommands = [bookingPrepSetEnabled, bookingPrepStore, bookingPrepClearEnded];
export const bookingPrepQueries = [bookingPrepSettings, bookingPrepDue, bookingPrepSource, bookingPrepGet];
