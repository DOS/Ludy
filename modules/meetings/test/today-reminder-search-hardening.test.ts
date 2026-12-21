// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/today-home.ts, today.ts, reminder.ts, and search.ts (#11256):
//   1. todayHome anchors text_retention_date to server clockNow(ctx) (blocking backdated input.now), rejects invalid/extreme input.now with DomainError('INVALID', 400), and guards malformed next.at
//   2. todayFacts anchors agenda window and occupiedMinutes day clamp to clockNow(ctx)
//   3. reminderOverdueItems threads clockNow(ctx) to openMeeting and overdue cutoff, and safely handles malformed/extreme item.due
//   4. meetingSearch / findSearchHits thread clockNow(ctx), deduplicate segment IDs across pages without inflating capped, guard invalid held_at, and clamp startSeconds
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database, MemberRole } from '@ludy/db';
import { MEETING_SEARCH_HITS_MAX } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { reminderOverdueItems } from '../src/reminder.ts';
import { findSearchHits, meetingSearch } from '../src/search.ts';
import { todayHome } from '../src/today-home.ts';
import { todayFacts } from '../src/today.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const MEETING_ID = '00000000-0000-4000-8000-000000000201';
const AGENDA_ID = '00000000-0000-4000-8000-000000000301';

const segmentId = (n: number): string => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const itemId = (n: number): string => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface MockDbState {
  draftIds?: string[];
  hasCalendar?: boolean;
  unrecordedRows?: Array<{ id: string; external_id: string; starts_at: Date; meeting_id: string | null }>;
  nextRows?: Array<{ id: string; external_id: string; starts_at: Date; meeting_id: string | null }>;
  agendaRows?: Array<{
    id: string;
    external_id: string;
    title: string;
    starts_at: Date;
    ends_at: Date;
    time_zone: string;
    join_url: string | null;
    invitee_count: number;
    meeting_id: string | null;
    series_id: string | null;
  }>;
  openMeetingRow?: { id: string; recorder_user_id: string; text_day: string | null } | null;
  actionItemRows?: Array<{
    meeting_id: string;
    id: string;
    title: string;
    who_drafted: string | null;
    who_parsed: string | null;
    when_drafted: string | null;
    when_parsed: string | null;
    status: string;
    task_id: string | null;
    task_status: string | null;
    task_due: Date | string | null;
    seat_title: string | null;
    seat_holder: string | null;
  }>;
  searchPages?: (q: string, limit: number, offset: number) => string[];
  segmentRows?: Array<{
    segment_id: string;
    meeting_id: string;
    speaker_label: string;
    text: string;
    stage: string;
    start_seconds: string;
    title: string;
    held_at: unknown;
  }>;
}

function createHarness(
  state: MockDbState = {},
  opts: {
    actor?: QueryContext['actor'];
    role?: MemberRole | null;
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('from ludy_meetings.meeting m') && lower.includes('meeting_result d')) {
          return { rows: (state.draftIds ?? []).map((id) => ({ id })) as R[] };
        }

        if (lower.includes('from "ludy_kernel"."calendar_connection"') && !lower.includes('calendar_agenda')) {
          return { rows: (state.hasCalendar ? [{ id: 'cal-1' }] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."calendar_agenda" as "a"')) {
          if (lower.includes('"a"."ends_at" <=')) {
            return { rows: (state.unrecordedRows ?? []) as R[] };
          }
          if (lower.includes('"a"."starts_at" > ') && !lower.includes('"a"."starts_at" >=')) {
            return { rows: (state.nextRows ?? []) as R[] };
          }
          return { rows: (state.agendaRows ?? []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."calendar_agenda"') && lower.includes('where "org_id"')) {
          // Used by briefFactsOf -> targetOf; returning empty yields AGENDA_NOT_FOUND, which todayFacts catches cleanly.
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('text_retention_date::text as "text_day"')) {
          return { rows: (state.openMeetingRow ? [state.openMeetingRow] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."action_item" as "i"')) {
          return { rows: (state.actionItemRows ?? []) as R[] };
        }

        if (lower.includes('ludy_meetings.search_segment_ids')) {
          const q = String(compiled.parameters[0] ?? '');
          const limit = Number(compiled.parameters[1] ?? 0);
          const offset = Number(compiled.parameters[2] ?? 0);
          const ids = state.searchPages ? state.searchPages(q, limit, offset) : [];
          return { rows: ids.map((id) => ({ id })) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment" as "s"')) {
          return { rows: (state.segmentRows ?? []) as R[] };
        }

        return { rows: [] as R[] };
      } finally {
        inFlight -= 1;
      }
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const baseDriver = new DummyDriver();
  const driver: Driver = {
    ...baseDriver,
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });

  const trx = db as unknown as Transaction<Database>;
  const ctxObj: Record<string, unknown> = {
    orgId: ORG_ID,
    actor: opts.actor ?? { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    role: opts.role === undefined ? ('member' as const) : opts.role,
    trx,
    installed: () => false,
    query: async () => ({ status: 'not_installed' as const }),
  };
  if (!opts.omitNow && opts.now !== undefined) {
    ctxObj.now = opts.now;
  }

  return {
    ctx: ctxObj as unknown as QueryContext,
    trx,
    queries,
    getMaxInFlight: () => maxInFlight,
  };
}

describe('today-home hardening (#11256)', () => {
  it('anchors text_retention_date in draftsWaiting to server clockNow(ctx) even when input.now is backdated', async () => {
    const serverNow = new Date('2026-12-21T05:00:00.000Z');
    const backdatedNow = '2020-01-05T05:00:00.000Z';
    const harness = createHarness({ draftIds: [], hasCalendar: false }, { now: serverNow });

    await todayHome.handler(harness.ctx, { now: backdatedNow });

    const draftQuery = harness.queries.find((q) => q.sql.includes('text_retention_date'));
    expect(draftQuery).toBeDefined();
    // Parameter 3 is `before` (from input.now - 1 day); parameter 4 is retentionToday (from serverNow).
    expect(draftQuery?.parameters[2]).toBe('2020-01-04T05:00:00.000Z');
    expect(draftQuery?.parameters[3]).toBe('2026-12-21');
    expect(harness.getMaxInFlight()).toBe(1);
  });

  it('rejects invalid or out-of-range input.now with DomainError INVALID 400 before running SQL', async () => {
    const serverNow = new Date('2026-12-21T05:00:00.000Z');
    const badTimestamps = [
      'not-a-date',
      '0000-01-01T00:00:00Z',
      '0001-01-01T00:00:00Z',
      '9999-12-31T17:00:00Z',
      '+275760-09-13T00:00:00Z',
    ];
    for (const raw of badTimestamps) {
      const harness = createHarness({}, { now: serverNow });
      const err = await todayHome.handler(harness.ctx, { now: raw }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DomainError);
      expect(err).toMatchObject({ code: 'INVALID', status: 400 });
      expect(harness.queries).toHaveLength(0);
    }
  });

  it('omits next-meeting deadline cleanly instead of throwing RangeError when next.at is invalid or overflowed', async () => {
    const serverNow = new Date('2026-12-21T05:00:00.000Z');
    for (const badAt of [new Date(Number.NaN), new Date(8_640_000_000_000_000)]) {
      const harness = createHarness(
        {
          draftIds: [MEETING_ID],
          hasCalendar: true,
          unrecordedRows: [],
          nextRows: [{ id: AGENDA_ID, external_id: 'ext-1', starts_at: badAt, meeting_id: null }],
        },
        { now: serverNow },
      );

      const items = await todayHome.handler(harness.ctx, {});
      expect(items.map((i) => i.id)).toEqual(['drafts-waiting']);
      expect(harness.getMaxInFlight()).toBe(1);
    }
  });
});

describe('todayFacts clockNow hardening (#11256)', () => {
  it('anchors todaysAgenda window and occupiedMinutes day clamp to clockNow(ctx)', async () => {
    const serverNow = new Date('2025-06-15T05:00:00.000Z'); // 12:00 VN on 2025-06-15
    const harness = createHarness(
      {
        hasCalendar: true,
        agendaRows: [
          {
            id: AGENDA_ID,
            external_id: 'ext-cross',
            title: 'Late call',
            // 23:00 VN on 2025-06-15 to 01:00 VN on 2025-06-16 -> 60 minutes inside 2025-06-15 VN day
            starts_at: new Date('2025-06-15T16:00:00.000Z'),
            ends_at: new Date('2025-06-15T18:00:00.000Z'),
            time_zone: 'Asia/Ho_Chi_Minh',
            join_url: 'https://meet.example.com/late',
            invitee_count: 2,
            meeting_id: null,
            series_id: null,
          },
        ],
      },
      { now: serverNow },
    );

    const result = await todayFacts.handler(harness.ctx, {});
    expect(result.enabled).toBe(true);
    expect(result.totalMinutes).toBe(60);

    const agendaQuery = harness.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."calendar_agenda" as "a"'));
    expect(agendaQuery).toBeDefined();
    const dateParams = (agendaQuery?.parameters ?? []).filter((p): p is Date => p instanceof Date).map((d) => d.toISOString());
    expect(dateParams).toContain('2025-06-14T17:00:00.000Z');
    expect(dateParams).toContain('2025-06-15T17:00:00.000Z');
    expect(harness.getMaxInFlight()).toBe(1);
  });
});

describe('reminderOverdueItems hardening (#11256)', () => {
  it('passes clockNow(ctx) to openMeeting retention check and overdue day cutoff', async () => {
    const expiredHarness = createHarness(
      {
        openMeetingRow: { id: MEETING_ID, recorder_user_id: USER_ID, text_day: '2028-03-10' },
      },
      { now: new Date('2028-03-10T03:00:00.000Z') },
    );

    await expect(reminderOverdueItems.handler(expiredHarness.ctx, { meetingId: MEETING_ID })).rejects.toMatchObject({
      name: 'DomainError',
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });

    const activeHarness = createHarness(
      {
        openMeetingRow: { id: MEETING_ID, recorder_user_id: USER_ID, text_day: '2028-03-11' },
        actionItemRows: [
          {
            meeting_id: MEETING_ID,
            id: itemId(1),
            title: 'Before clockNow cutoff',
            who_drafted: 'Lan',
            who_parsed: USER_ID,
            when_drafted: 'hom qua',
            when_parsed: '2028-03-09',
            status: 'suggested',
            task_id: null,
            task_status: null,
            task_due: null,
            seat_title: null,
            seat_holder: null,
          },
          {
            meeting_id: MEETING_ID,
            id: itemId(2),
            title: 'Due today at clockNow',
            who_drafted: 'Lan',
            who_parsed: USER_ID,
            when_drafted: 'hom nay',
            when_parsed: '2028-03-10',
            status: 'suggested',
            task_id: null,
            task_status: null,
            task_due: null,
            seat_title: null,
            seat_holder: null,
          },
        ],
      },
      { now: new Date('2028-03-10T03:00:00.000Z') },
    );

    const out = await reminderOverdueItems.handler(activeHarness.ctx, { meetingId: MEETING_ID });
    expect(out.items).toEqual([{ itemId: itemId(1), title: 'Before clockNow cutoff', dueOn: '2028-03-09' }]);
    expect(activeHarness.getMaxInFlight()).toBe(1);
  });

  it('skips or falls back safely on out-of-range task_due without crashing valid overdue items', async () => {
    const harness = createHarness(
      {
        openMeetingRow: { id: MEETING_ID, recorder_user_id: USER_ID, text_day: '2028-03-20' },
        actionItemRows: [
          {
            meeting_id: MEETING_ID,
            id: itemId(1),
            title: 'Extreme task due overflows Vietnam +7h',
            who_drafted: 'Lan',
            who_parsed: USER_ID,
            when_drafted: null,
            when_parsed: '2028-03-01',
            status: 'accepted',
            task_id: itemId(101),
            task_status: 'todo',
            task_due: new Date('9999-12-31T20:00:00.000Z'),
            seat_title: null,
            seat_holder: null,
          },
          {
            meeting_id: MEETING_ID,
            id: itemId(2),
            title: 'Max JS Date task due',
            who_drafted: 'Lan',
            who_parsed: USER_ID,
            when_drafted: null,
            when_parsed: '2028-03-01',
            status: 'accepted',
            task_id: itemId(102),
            task_status: 'todo',
            task_due: new Date(8_640_000_000_000_000),
            seat_title: null,
            seat_holder: null,
          },
          {
            meeting_id: MEETING_ID,
            id: itemId(3),
            title: 'Valid overdue item',
            who_drafted: 'Lan',
            who_parsed: USER_ID,
            when_drafted: 'tuan truoc',
            when_parsed: '2028-03-05',
            status: 'suggested',
            task_id: null,
            task_status: null,
            task_due: null,
            seat_title: null,
            seat_holder: null,
          },
        ],
      },
      { now: new Date('2028-03-10T03:00:00.000Z') },
    );

    const out = await reminderOverdueItems.handler(harness.ctx, { meetingId: MEETING_ID });
    expect(out.items).toEqual([{ itemId: itemId(3), title: 'Valid overdue item', dueOn: '2028-03-05' }]);
  });
});

describe('search hardening (#11256)', () => {
  it('threads clockNow(ctx) into m.text_retention_date > vnDay(now), guards invalid held_at, and clamps startSeconds', async () => {
    const serverNow = new Date('2029-04-05T18:00:00.000Z'); // 2029-04-06 VN
    const s1 = segmentId(1);
    const s2 = segmentId(2);
    const s3 = segmentId(3);
    const s4 = segmentId(4);
    const harness = createHarness(
      {
        // Includes duplicate s1 to prove first-seen deduplication in findSearchHits/readHits.
        searchPages: () => [s1, s2, s1, s3, s4],
        segmentRows: [
          {
            segment_id: s1,
            meeting_id: MEETING_ID,
            speaker_label: 'Lan',
            text: 'Chot bao gia',
            stage: 'published',
            start_seconds: '-12.5',
            title: 'Hop gia',
            held_at: new Date('2029-04-01T02:00:00.000Z'),
          },
          {
            segment_id: s2,
            meeting_id: MEETING_ID,
            speaker_label: 'Lan',
            text: 'Invalid date row skipped',
            stage: 'published',
            start_seconds: '5',
            title: 'Hop gia',
            held_at: new Date(Number.NaN),
          },
          {
            segment_id: s3,
            meeting_id: MEETING_ID,
            speaker_label: 'Lan',
            text: 'Overflow date row skipped',
            stage: 'published',
            start_seconds: '8',
            title: 'Hop gia',
            held_at: new Date(8_640_000_000_000_000),
          },
          {
            segment_id: s4,
            meeting_id: MEETING_ID,
            speaker_label: 'Lan',
            text: 'Non-finite startSeconds clamped',
            stage: 'published',
            start_seconds: 'NaN',
            title: 'Hop gia',
            held_at: '2029-04-02T03:00:00.000Z',
          },
        ],
      },
      { now: serverNow },
    );

    const result = await meetingSearch.handler(harness.ctx, { q: 'bao gia', limit: 20, offset: 0 });
    expect(result.hits).toEqual([
      {
        meetingId: MEETING_ID,
        meetingTitle: 'Hop gia',
        heldAt: '2029-04-01T02:00:00.000Z',
        segmentId: s1,
        startSeconds: 0,
        speakerLabel: 'Lan',
        text: 'Chot bao gia',
        stage: 'published',
      },
      {
        meetingId: MEETING_ID,
        meetingTitle: 'Hop gia',
        heldAt: '2029-04-02T03:00:00.000Z',
        segmentId: s4,
        startSeconds: 0,
        speakerLabel: 'Lan',
        text: 'Non-finite startSeconds clamped',
        stage: 'published',
      },
    ]);
    expect(result.hasMore).toBe(false);
    expect(result.capped).toBe(false);

    const readQuery = harness.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."transcript_segment" as "s"'));
    expect(readQuery).toBeDefined();
    expect(readQuery?.parameters).toContain('2029-04-06');
    expect(harness.getMaxInFlight()).toBe(1);
  });

  it('deduplicates overlapping segment IDs across pages in findLabelledSearchHits without falsely setting capped', async () => {
    const serverNow = new Date('2029-04-05T05:00:00.000Z'); // 2029-04-05 VN
    // 200 distinct IDs spread across 4 pages of 51 rows (204 raw rows total due to 4 cross-page overlaps).
    const distinctIds = Array.from({ length: MEETING_SEARCH_HITS_MAX }, (_, i) => segmentId(i + 1));
    const page0 = distinctIds.slice(0, 51);
    const page1 = [distinctIds[49] as string, distinctIds[50] as string, ...distinctIds.slice(51, 100)];
    const page2 = [distinctIds[99] as string, ...distinctIds.slice(100, 150)];
    const page3 = [distinctIds[149] as string, ...distinctIds.slice(150, 200)];

    const harness = createHarness(
      {
        searchPages: (_q, _limit, offset) => {
          if (offset === 0) return page0;
          if (offset === 51) return page1;
          if (offset === 102) return page2;
          if (offset === 153) return page3;
          return [];
        },
        segmentRows: [
          {
            segment_id: distinctIds[49] as string,
            meeting_id: MEETING_ID,
            speaker_label: 'Lan',
            text: 'Line 50',
            stage: 'published',
            start_seconds: '12.5',
            title: 'Hop khach',
            held_at: '2029-04-01T02:00:00.000Z',
          },
          {
            segment_id: distinctIds[50] as string,
            meeting_id: MEETING_ID,
            speaker_label: 'Lan',
            text: 'Line 51',
            stage: 'published',
            start_seconds: '20',
            title: 'Hop khach',
            held_at: '2029-04-01T02:00:00.000Z',
          },
          {
            segment_id: distinctIds[199] as string,
            meeting_id: MEETING_ID,
            speaker_label: 'Lan',
            text: 'Line 200',
            stage: 'published',
            start_seconds: '30',
            title: 'Hop khach',
            held_at: '2029-04-01T02:00:00.000Z',
          },
        ],
      },
      { now: serverNow },
    );

    const out = await meetingSearch.handler(harness.ctx, { q: 'hop', label: 'VIP', limit: 20, offset: 0 });
    expect(out.hits.map((h) => h.segmentId)).toEqual([distinctIds[49], distinctIds[50], distinctIds[199]]);
    expect(out.hits.map((h) => h.startSeconds)).toEqual([12.5, 20, 30]);
    expect(out.hasMore).toBe(false);
    // 204 raw rows deduplicated to 200 distinct IDs (=== MEETING_SEARCH_HITS_MAX), so capped stays false.
    expect(out.capped).toBe(false);
    expect(harness.getMaxInFlight()).toBe(1);

    const readQuery = harness.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."transcript_segment" as "s"'));
    expect(readQuery?.parameters).toContain('2029-04-05');
  });

  it('sets capped true on the last labelled page when more than MEETING_SEARCH_HITS_MAX distinct segment IDs exist', async () => {
    const distinctIds = Array.from({ length: MEETING_SEARCH_HITS_MAX + 1 }, (_, i) => segmentId(i + 1));
    const harness = createHarness(
      {
        searchPages: (_q, limit, offset) => distinctIds.slice(offset, offset + limit),
        segmentRows: [
          {
            segment_id: distinctIds[0] as string,
            meeting_id: MEETING_ID,
            speaker_label: 'Lan',
            text: 'First hit',
            stage: 'published',
            start_seconds: '0',
            title: 'Hop khach',
            held_at: '2029-04-01T02:00:00.000Z',
          },
        ],
      },
      { now: new Date('2029-04-05T05:00:00.000Z') },
    );

    const out = await meetingSearch.handler(harness.ctx, { q: 'hop', label: 'VIP', limit: 20, offset: 0 });
    expect(out.hits).toHaveLength(1);
    expect(out.hasMore).toBe(false);
    expect(out.capped).toBe(true);
  });

  it('does not inflate hasMore in findSearchHits when definer returns duplicate segment IDs', async () => {
    const s1 = segmentId(1);
    const s2 = segmentId(2);
    const harness = createHarness({
      // size = 2, definer returned 3 rows (size + 1) but only 2 distinct IDs.
      searchPages: () => [s1, s2, s1],
      segmentRows: [
        {
          segment_id: s1,
          meeting_id: MEETING_ID,
          speaker_label: 'Lan',
          text: 'One',
          stage: 'published',
          start_seconds: '1',
          title: 'Hop',
          held_at: '2029-04-01T02:00:00.000Z',
        },
        {
          segment_id: s2,
          meeting_id: MEETING_ID,
          speaker_label: 'Lan',
          text: 'Two',
          stage: 'published',
          start_seconds: '2',
          title: 'Hop',
          held_at: '2029-04-01T02:00:00.000Z',
        },
      ],
    });

    const out = await findSearchHits(harness.trx, ORG_ID, 'hop', 2, 0, new Date('2029-04-05T05:00:00.000Z'));
    expect(out.hits.map((h) => h.segmentId)).toEqual([s1, s2]);
    expect(out.hasMore).toBe(false);
  });
});
