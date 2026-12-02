// SPDX-License-Identifier: AGPL-3.0-only
// Meetings' part of Home's "Hôm nay cần bạn" (#5978, proposal 1 of the second research round on #932): one small R0 read, in the shape every line shares (packages/kernel-contract/src/today.ts),
// that `kernel.today` runs in the member's own transaction and role. It reads three things and writes nothing:
//   - the member's own minutes drafts that wait for their publish (a draft result of a meeting they record, with no published result), left for a day or more: one grouped item, a proposal that a person decides,
//   - the events of the member's own calendar that ended earlier today with no meeting recorded for them: one grouped flag, information only,
//   - the member's next meeting today: one deadline item at its start, with the number of meetings left today.
// The calendar side is the same cache and the same rules as the Meetings page's own Today card (`meetings.today.facts`): the member's own rows, from connections that read events now. That cache holds the
// last day only (from 1 day before a sync, every 15 minutes, to 7 days ahead, `calendar-sync.ts`), and the page's Today card shows today only, so "nothing recorded" looks at events that ended since the Vietnam day began:
// the screen the item leads to is the one where such an event can still be recorded from.
// Nothing a person typed goes into an item: no meeting title, no name. A title is a message key with numbers (a count, a clock time) and `href` is the in-app screen. No model is called: with AI off the items are the
// same, and what Vy does (the draft, the minutes from typed notes) stays on the pages the items lead to.
import { sql } from 'kysely';
import { AGENDA_OVERLAP_MINUTES, zMeetingsHomeTodayAsk, zTodayItems, type TodayItem } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery } from '@ludy/kernel-runtime';
import { agendaOf, hasReadableCalendar } from './agenda.ts';
import { vnDay, vnDayStart } from './retention.ts';
import { userOf } from './transcript.ts';

// Not ROLES: a viewer runs this read through `kernel.today` too, and gets nothing (a viewer records no meeting) instead of a refusal that Home would count as a failed line.
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const DAY_MS = 86_400_000;
const VIETNAM_OFFSET_MS = 7 * 3_600_000;
// A draft is "waiting" after this long: sooner, the recorder is most likely reading it right now.
const DRAFT_WAIT_MS = DAY_MS;
// Counts read at most this far (a longer list is a number that says "many", not a list).
const COUNT_MAX = 200;
// An event longer than this is a block of the day (a trip, a conference), not a meeting to record.
const EVENT_MAX_HOURS = 12;
// A meeting someone else is part of, or that has a join address: a solo block ("focus time") is neither asked about nor counted as left today. The same rule in both reads.
const MEETING_LIKE = sql<boolean>`(a.join_url IS NOT NULL OR a.invitee_count > 0)`;

/** The clock time in Vietnam (no daylight saving), "14:30". */
export function vietnamClock(at: Date): string {
  return new Date(at.getTime() + VIETNAM_OFFSET_MS).toISOString().slice(11, 16);
}

type Trx = Parameters<typeof agendaOf>[0];

/** The minutes drafts of the member's own meetings that were left unpublished for a day or more, oldest first: their meeting ids (at most COUNT_MAX). */
async function draftsWaiting(trx: Trx, orgId: string, userId: string, now: Date): Promise<string[]> {
  const before = new Date(now.getTime() - DRAFT_WAIT_MS);
  const today = vnDay(now);
  const { rows } = await sql<{ id: string }>`
    SELECT m.id
    FROM ludy_meetings.meeting m
    JOIN ludy_meetings.meeting_result d ON d.org_id = m.org_id AND d.meeting_id = m.id AND d.stage = 'draft'
    WHERE m.org_id = ${orgId}::uuid
      AND m.recorder_user_id = ${userId}::uuid
      AND d.updated_at <= ${before.toISOString()}::timestamptz
      AND (m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_meetings.meeting_result p
        WHERE p.org_id = m.org_id AND p.meeting_id = m.id AND p.stage = 'published')
    ORDER BY d.updated_at, m.id
    LIMIT ${COUNT_MAX}`.execute(trx);
  return rows.map((r) => r.id);
}

/** How many of the member's calendar events that ended earlier today are meetings with nothing recorded for them. */
async function unrecordedToday(trx: Trx, orgId: string, userId: string, now: Date): Promise<number> {
  const dayStart = new Date(vnDayStart(vnDay(now)));
  const overlap = `${AGENDA_OVERLAP_MINUTES} minutes`;
  const rows = await agendaOf(trx, orgId, userId)
    .where('a.starts_at', '>=', dayStart)
    .where('a.ends_at', '<=', now)
    .where('a.meeting_id', 'is', null)
    .where(MEETING_LIKE)
    .where(sql<boolean>`a.ends_at - a.starts_at <= ${`${EVENT_MAX_HOURS} hours`}::interval`)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ludy_meetings.meeting m
      WHERE m.org_id = a.org_id AND m.recorder_user_id = ${userId}::uuid AND m.started_at IS NOT NULL
        AND m.started_at < a.ends_at + ${overlap}::interval
        AND coalesce(m.ended_at, m.started_at + pg_catalog.make_interval(secs => coalesce(m.length_seconds, 0))) > a.starts_at - ${overlap}::interval)`)
    .limit(COUNT_MAX)
    .execute();
  return rows.length;
}

/** The member's meetings that start later today: the next one's start and how many are left (the next one included). */
async function nextToday(trx: Trx, orgId: string, userId: string, now: Date): Promise<{ at: Date; left: number } | null> {
  const dayEnd = new Date(new Date(vnDayStart(vnDay(now))).getTime() + DAY_MS);
  const rows = await agendaOf(trx, orgId, userId)
    .where('a.starts_at', '>', now)
    .where('a.starts_at', '<', dayEnd)
    .where(MEETING_LIKE)
    .where(sql<boolean>`a.ends_at - a.starts_at <= ${`${EVENT_MAX_HOURS} hours`}::interval`)
    .orderBy('a.starts_at')
    .orderBy('a.id')
    .limit(COUNT_MAX)
    .execute();
  const first = rows[0];
  return first ? { at: first.starts_at, left: rows.length } : null;
}

export const todayHome = defineQuery({
  name: 'meetings.today.home',
  input: zMeetingsHomeTodayAsk,
  access: ALL,
  // Not `sensitive`: `kernel.today` calls this through `ctx.query`, which refuses a sensitive read, and every item holds counts, a clock time and an in-app path only.
  handler: async (ctx, input): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user' || ctx.role === null || ctx.role === 'viewer') return [];
    const userId = userOf(ctx.actor);
    const now = input.now ? new Date(input.now) : new Date();
    const items: TodayItem[] = [];

    const drafts = await draftsWaiting(ctx.trx, ctx.orgId, userId, now);
    if (drafts.length > 0) {
      const only = drafts.length === 1 ? drafts[0] : undefined;
      items.push({
        kind: 'proposal',
        app: 'meetings',
        id: 'drafts-waiting',
        title: { key: 'meetings.draftsWaiting', params: { count: drafts.length } },
        count: drafts.length,
        // One draft leads to its meeting; several to the page that lists them.
        href: only ? `/meetings/${only}` : '/meetings',
      });
    }

    // The calendar is the member's own and is read only when they let Ludy read it: without it there is no event, and the item is simply absent.
    if (await hasReadableCalendar(ctx.trx, ctx.orgId, userId)) {
      const unrecorded = await unrecordedToday(ctx.trx, ctx.orgId, userId, now);
      if (unrecorded > 0) {
        items.push({
          kind: 'flag',
          app: 'meetings',
          id: 'unrecorded-events',
          title: { key: 'meetings.unrecordedEvents', params: { count: unrecorded } },
          count: unrecorded,
          severity: 'info',
          href: '/meetings',
        });
      }
      const next = await nextToday(ctx.trx, ctx.orgId, userId, now);
      if (next) {
        items.push({
          kind: 'deadline',
          app: 'meetings',
          id: 'next-meeting',
          title: { key: 'meetings.nextToday', params: { time: vietnamClock(next.at), count: next.left } },
          dueAt: next.at.toISOString(),
          href: '/meetings',
        });
      }
    }
    return zTodayItems.parse(items);
  },
});

export const todayHomeQueries = [todayHome];
