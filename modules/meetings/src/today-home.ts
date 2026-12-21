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
import { zMeetingsHomeTodayAsk, zTodayItems, type TodayItem } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { hasReadableCalendar, nextMeetingToday, unrecordedEventsToday } from './agenda.ts';
import { vnDay } from './retention.ts';
import { clockNow, userOf } from './transcript.ts';

// Not ROLES: a viewer runs this read through `kernel.today` too, and gets nothing (a viewer records no meeting) instead of a refusal that Home would count as a failed line.
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const DAY_MS = 86_400_000;
const VIETNAM_OFFSET_MS = 7 * 3_600_000;
const MIN_CLOCK_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep input.now - DRAFT_WAIT_MS on or after 0001-01-01T00:00:00Z so PostgreSQL timestamptz never sees year 0000.
const MIN_INPUT_DATE_MS = Date.parse('0001-01-02T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay stays within 4-digit YYYY-MM-DD.
const MAX_VN_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');
const MAX_ISO_DATE_MS = Date.parse('9999-12-31T23:59:59.999Z');
// A draft is "waiting" after this long: sooner, the recorder is most likely reading it right now.
const DRAFT_WAIT_MS = DAY_MS;
// Counts read at most this far (a longer list is a number that says "many", not a list).
const COUNT_MAX = 200;

function isValidIsoDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_CLOCK_DATE_MS && ms <= MAX_ISO_DATE_MS;
}

function parseInputNow(raw: string): Date {
  const parsed = new Date(raw);
  const ms = parsed.getTime();
  if (!Number.isFinite(ms) || ms < MIN_INPUT_DATE_MS || ms > MAX_VN_DATE_MS) {
    throw new DomainError('INVALID', 400, 'Invalid reference timestamp');
  }
  return parsed;
}

/** The clock time in Vietnam (no daylight saving), "14:30". Returns "00:00" when `at` is not a valid finite Date. */
export function vietnamClock(at: Date): string {
  if (!(at instanceof Date)) return '00:00';
  const ms = at.getTime();
  if (!Number.isFinite(ms)) return '00:00';
  const vnDayMs = ((((ms % DAY_MS) + VIETNAM_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS;
  const hours = Math.floor(vnDayMs / 3_600_000);
  const minutes = Math.floor((vnDayMs % 3_600_000) / 60_000);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

type Trx = Parameters<typeof hasReadableCalendar>[0];

/** The minutes drafts of the member's own meetings that were left unpublished for a day or more, oldest first: their meeting ids (at most COUNT_MAX). */
async function draftsWaiting(trx: Trx, orgId: string, userId: string, now: Date, retentionNow: Date): Promise<string[]> {
  const before = new Date(Math.max(now.getTime() - DRAFT_WAIT_MS, MIN_CLOCK_DATE_MS));
  // Anchor text retention strictly to the server clock so backdated input.now cannot surface expired meetings.
  const retentionToday = vnDay(retentionNow);
  const { rows } = await sql<{ id: string }>`
    SELECT m.id
    FROM ludy_meetings.meeting m
    JOIN ludy_meetings.meeting_result d ON d.org_id = m.org_id AND d.meeting_id = m.id AND d.stage = 'draft'
    WHERE m.org_id = ${orgId}::uuid
      AND m.recorder_user_id = ${userId}::uuid
      AND d.updated_at <= ${before.toISOString()}::timestamptz
      AND (m.text_retention_date IS NULL OR m.text_retention_date > ${retentionToday}::date)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_meetings.meeting_result p
        WHERE p.org_id = m.org_id AND p.meeting_id = m.id AND p.stage = 'published')
    ORDER BY d.updated_at, m.id
    LIMIT ${COUNT_MAX}`.execute(trx);
  return rows.map((r) => r.id);
}

export const todayHome = defineQuery({
  name: 'meetings.today.home',
  input: zMeetingsHomeTodayAsk,
  access: ALL,
  // Not `sensitive`: `kernel.today` calls this through `ctx.query`, which refuses a sensitive read, and every item holds counts, a clock time and an in-app path only.
  handler: async (ctx, input): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user' || ctx.role === null || ctx.role === 'viewer') return [];
    const userId = userOf(ctx.actor);
    const serverNow = clockNow(ctx);
    const now = input.now !== undefined ? parseInputNow(input.now) : serverNow;
    const items: TodayItem[] = [];

    const drafts = await draftsWaiting(ctx.trx, ctx.orgId, userId, now, serverNow);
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
      const unrecorded = await unrecordedEventsToday(ctx.trx, ctx.orgId, userId, now);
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
      const next = await nextMeetingToday(ctx.trx, ctx.orgId, userId, now);
      if (next && isValidIsoDate(next.at)) {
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
