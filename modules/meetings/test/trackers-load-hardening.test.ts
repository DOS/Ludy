// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/trackers.ts and modules/meetings/src/load.ts (#11653):
//   1. Deterministic clockNow(ctx) on retention and Vietnam week boundaries in trackerHits, trackerWeek, and loadWeek
//   2. Canonical lowercase UUIDs across advisory locks, filters, recorder/reader comparisons, and series grouping
//   3. Unicode NFC, BiDi, variation-selector, and invisible-filler hygiene on tracker terms and returned titles
//   4. Getter-safe isUniqueViolationError and malformed-row guards in memberFigures and assessSeries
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
import type { Database } from '@ludy/db';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  assessSeries,
  cleanLoadTitle,
  loadWeek,
  memberFigures,
  type HeldMeeting,
  type SeriesMeeting,
} from '../src/load.ts';
import {
  cleanTrackerText,
  collectMeetingTrackerHits,
  compareTrackerMeetings,
  compareTrackerTerms,
  isUniqueViolationError,
  rankWeeklyTrackerHits,
  trackerAdd,
  trackerHits,
  trackerList,
  trackerOrgLockKey,
  trackerRemove,
  trackerWeek,
} from '../src/trackers.ts';

// Hex-letter UUID fixtures so mixed-case / uppercase vs lowercase assertions are genuinely exercised.
const ORG_HEX = '00000000-0000-7000-8000-0000000000ab';
const ADMIN_HEX = '00000000-0000-7000-8000-0000000000cd';
const RECORDER_HEX = '00000000-0000-7000-8000-0000000000ef';
const READER_HEX = '00000000-0000-7000-8000-0000000001ab';
const TERM_A = '00000000-0000-7000-8000-0000000002ab';
const TERM_B = '00000000-0000-7000-8000-0000000002cd';
const MEETING_A = '00000000-0000-7000-8000-0000000003ab';
const MEETING_B = '00000000-0000-7000-8000-0000000003cd';
const MEETING_C = '00000000-0000-7000-8000-0000000003ef';
const SERIES_HEX = '00000000-0000-7000-8000-0000000004ab';

interface TrackersMockState {
  orgId?: string;
  userId?: string;
  now?: Date;
  memberRole?: 'owner' | 'admin' | 'member' | null;
  termCount?: number;
  remainingCount?: number;
  insertedTermId?: string;
  insertError?: unknown;
  deletedTermId?: string | null;
  terms?: Array<{ id: string; term: string }>;
  meetingRow?: { id: string; recorder_user_id: string; text_day: string | null } | null;
  hitSegments?: Array<{ text: unknown; second: number }>;
  weekMeetings?: Array<{ id: string; title: string; recorder_user_id: string }>;
  weekSegments?: Array<{ meeting_id: string; text: unknown }>;
}

function createTrackersHarness(state: TrackersMockState) {
  const queries: CompiledQuery[] = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      queries.push(compiled);
      try {
        await Promise.resolve();
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('from "ludy_kernel"."tenant_member"')) {
          return { rows: (state.memberRole ? [{ role: state.memberRole }] : []) as R[] };
        }
        if (lower.includes('pg_advisory_xact_lock')) {
          return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
        }
        if (lower.includes('insert into "ludy_meetings"."tracker_term"')) {
          if (state.insertError !== undefined) throw state.insertError;
          return { rows: [{ id: state.insertedTermId ?? TERM_A }] as R[] };
        }
        if (lower.includes('delete from "ludy_meetings"."tracker_term"')) {
          return { rows: (state.deletedTermId ? [{ id: state.deletedTermId }] : []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."tracker_term"') && lower.includes('count(*)')) {
          const afterDelete = queries.some((q) => q.sql.toLowerCase().includes('delete from "ludy_meetings"."tracker_term"'));
          const count = afterDelete ? (state.remainingCount ?? 0) : (state.termCount ?? 0);
          return { rows: [{ n: count }] as R[] };
        }
        if (lower.includes('from "ludy_meetings"."tracker_term"')) {
          return { rows: (state.terms ?? []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting" as "m"')) {
          return { rows: (state.weekMeetings ?? []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting"')) {
          return { rows: (state.meetingRow ? [state.meetingRow] : []) as R[] };
        }
        if (lower.includes('with picked(meeting_id, is_recorder, ord)')) {
          return { rows: (state.weekSegments ?? []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
          return { rows: (state.hitSegments ?? []) as R[] };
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

  const baseCtx: Record<string, unknown> = {
    orgId: state.orgId ?? ORG_HEX,
    actor: { type: 'user' as const, userId: state.userId ?? ADMIN_HEX, aal: 'aal1' as const },
    role: state.memberRole ?? 'owner',
    trx: db as unknown as Transaction<Database>,
    ...(state.now !== undefined ? { now: state.now } : {}),
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  };

  return {
    queries,
    audits,
    getMaxInFlight: () => maxInFlight,
    cmdCtx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

interface MockLoadMeetingRow {
  id: string;
  recorder_user_id: string;
  title: string;
  visibility: string;
  series_id: string | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  length_seconds: number | null;
}

interface MockOpenItemRow {
  meeting_id: string;
  id: string;
  title: string;
  who_drafted: string;
  who_parsed: string | null;
  when_drafted: string;
  when_parsed: string | null;
  status: string;
  task_id: string | null;
  task_status: string | null;
  task_due: Date | string | null;
  seat_title: string | null;
  seat_holder: string | null;
}

function createLoadHarness(state: {
  orgId?: string;
  userId?: string;
  now?: Date;
  weekRows: MockLoadMeetingRow[];
  seriesRows: MockLoadMeetingRow[];
  readers?: Array<{ meeting_id: string; user_id: string }>;
  publishedResults?: Array<{ meeting_id: string }>;
  publishedItems?: Array<{ meeting_id: string }>;
  openItems?: MockOpenItemRow[];
}) {
  const queries: CompiledQuery[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      queries.push(compiled);
      try {
        await Promise.resolve();
        const lower = compiled.sql.toLowerCase();
        if (lower.includes('from "ludy_meetings"."meeting"')) {
          if (lower.includes('"m"."series_id" is not null')) {
            return { rows: state.seriesRows as R[] };
          }
          return { rows: state.weekRows as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting_reader"')) {
          const ids = Array.isArray(compiled.parameters[1]) ? new Set(compiled.parameters[1].map((v) => String(v).toLowerCase())) : new Set<string>();
          return { rows: (state.readers ?? []).filter((r) => ids.has(r.meeting_id.trim().toLowerCase())) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting_result"')) {
          const ids = Array.isArray(compiled.parameters[2]) ? new Set(compiled.parameters[2].map((v) => String(v).toLowerCase())) : new Set<string>();
          return { rows: (state.publishedResults ?? []).filter((r) => ids.has(r.meeting_id.trim().toLowerCase())) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."action_item" as "i"')) {
          const ids = Array.isArray(compiled.parameters[1]) ? new Set(compiled.parameters[1].map((v) => String(v).toLowerCase())) : new Set<string>();
          return { rows: (state.openItems ?? []).filter((r) => ids.has(r.meeting_id.trim().toLowerCase())) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."action_item"')) {
          const ids = Array.isArray(compiled.parameters[2]) ? new Set(compiled.parameters[2].map((v) => String(v).toLowerCase())) : new Set<string>();
          return { rows: (state.publishedItems ?? []).filter((r) => ids.has(r.meeting_id.trim().toLowerCase())) as R[] };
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

  const ctx = {
    orgId: state.orgId ?? ORG_HEX,
    actor: { type: 'user' as const, userId: state.userId ?? ADMIN_HEX, aal: 'aal1' as const },
    trx: db as unknown as Transaction<Database>,
    ...(state.now !== undefined ? { now: state.now } : {}),
  } as unknown as QueryContext;

  return { ctx, queries, getMaxInFlight: () => maxInFlight };
}

describe('deterministic clockNow(ctx) on retention and week boundaries (#11653)', () => {
  it('trackerHits passes clockNow(ctx) into openMeeting for retention expiry checks across Vietnam midnight', async () => {
    // 2026-11-24T17:00:00Z is 2026-11-25 00:00:00 in Vietnam (+07:00), so text_day = 2026-11-25 is expired.
    const expired = createTrackersHarness({
      now: new Date('2026-11-24T17:00:00Z'),
      meetingRow: { id: MEETING_A, recorder_user_id: RECORDER_HEX, text_day: '2026-11-25' },
      terms: [{ id: TERM_A, term: 'giá' }],
    });
    await expect(trackerHits.handler(expired.queryCtx, { meetingId: MEETING_A })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expired.getMaxInFlight()).toBe(1);

    // One second earlier (2026-11-24T16:59:59Z = 2026-11-24 23:59:59 VN) the same text_day = 2026-11-25 is still active.
    const active = createTrackersHarness({
      now: new Date('2026-11-24T16:59:59Z'),
      meetingRow: { id: MEETING_A, recorder_user_id: RECORDER_HEX, text_day: '2026-11-25' },
      terms: [{ id: TERM_A, term: 'giá' }],
      hitSegments: [{ second: 12, text: 'Báo giá mới' }],
    });
    const out = await trackerHits.handler(active.queryCtx, { meetingId: MEETING_A });
    expect(out.hits).toEqual([{ id: TERM_A, term: 'giá', count: 1, seconds: [12], more: false }]);
    expect(active.getMaxInFlight()).toBe(1);
  });

  it('trackerWeek uses clockNow(ctx) for Vietnam week boundaries and retention cutoff', async () => {
    // 2026-11-29T18:00:00Z is Monday 2026-11-30 01:00 in Vietnam.
    const fixedNow = new Date('2026-11-29T18:00:00Z');
    const h = createTrackersHarness({
      now: fixedNow,
      terms: [{ id: TERM_A, term: 'giá' }],
      weekMeetings: [{ id: MEETING_A, title: 'Họp đầu tuần', recorder_user_id: ADMIN_HEX }],
      weekSegments: [{ meeting_id: MEETING_A, text: 'Giá tốt' }],
    });
    const out = await trackerWeek.handler(h.queryCtx, { weeksBack: 0 });
    expect(out.weekStart).toBe('2026-11-30');
    expect(out.weekEnd).toBe('2026-12-06');
    expect(h.getMaxInFlight()).toBe(1);

    const meetingQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting" as "m"'));
    expect(meetingQuery).toBeDefined();
    expect(meetingQuery?.parameters).toContain('2026-11-30');
    expect(meetingQuery?.parameters.some((p) => p instanceof Date && p.toISOString() === '2026-11-29T17:00:00.000Z')).toBe(true);
    expect(meetingQuery?.parameters.some((p) => p instanceof Date && p.toISOString() === '2026-12-06T17:00:00.000Z')).toBe(true);
    for (const q of h.queries) {
      expect(q.sql.toLowerCase()).not.toContain('for share');
    }
  });

  it('loadWeek uses clockNow(ctx) for Vietnam week bounds, retention date, and 8-week series window', async () => {
    const fixedNow = new Date('2026-11-29T18:00:00Z');
    const h = createLoadHarness({
      now: fixedNow,
      weekRows: [],
      seriesRows: [],
    });
    const out = await loadWeek.handler(h.ctx, { weeksBack: 0 });
    expect(out.weekStart).toBe('2026-11-30');
    expect(out.weekEnd).toBe('2026-12-06');
    expect(h.getMaxInFlight()).toBe(1);

    const seriesQuery = h.queries.find((q) => q.sql.toLowerCase().includes('"m"."series_id" is not null'));
    expect(seriesQuery).toBeDefined();
    expect(seriesQuery?.parameters).toContain('2026-11-30');
    const expectedWindowStart = new Date(fixedNow.getTime() - 8 * 7 * 86_400_000).toISOString();
    const expectedWindowEnd = new Date(fixedNow.getTime() - 86_400_000).toISOString();
    expect(seriesQuery?.parameters.some((p) => p instanceof Date && p.toISOString() === expectedWindowStart)).toBe(true);
    expect(seriesQuery?.parameters.some((p) => p instanceof Date && p.toISOString() === expectedWindowEnd)).toBe(true);
    for (const q of h.queries) {
      expect(q.sql.toLowerCase()).not.toContain('for share');
    }
  });
});

describe('canonical lowercase UUID normalization across locks, filters, and aggregation (#11653)', () => {
  it('trackerOrgLockKey folds mixed-case and whitespace-padded org IDs to identical canonical keys', () => {
    expect(trackerOrgLockKey(`  ${ORG_HEX.toUpperCase()}  `)).toBe(`ludy.meetings.tracker:${ORG_HEX}`);
    expect(trackerOrgLockKey(ORG_HEX)).toBe(`ludy.meetings.tracker:${ORG_HEX}`);
  });

  it('trackerAdd and trackerRemove normalize org, actor, and term UUIDs and preserve tenant_member FOR SHARE', async () => {
    const addH = createTrackersHarness({
      orgId: ` ${ORG_HEX.toUpperCase()} `,
      userId: ADMIN_HEX.toUpperCase(),
      memberRole: 'admin',
      termCount: 1,
      insertedTermId: TERM_A.toUpperCase(),
    });
    const added = await trackerAdd.handler(addH.cmdCtx, { term: 'giá' });
    expect(added).toEqual({ termId: TERM_A });
    expect(addH.audits).toEqual([{ termId: TERM_A, termCount: 2 }]);
    expect(addH.queries[0]!.sql.toLowerCase()).toContain('for share');
    expect(addH.queries[0]!.parameters).toEqual([ORG_HEX, ADMIN_HEX]);
    expect(addH.queries[1]!.parameters).toContain(`ludy.meetings.tracker:${ORG_HEX}`);
    expect(addH.getMaxInFlight()).toBe(1);

    const rmH = createTrackersHarness({
      orgId: ORG_HEX.toUpperCase(),
      userId: ADMIN_HEX.toUpperCase(),
      memberRole: 'owner',
      deletedTermId: TERM_B.toUpperCase(),
      remainingCount: 0,
    });
    const removed = await trackerRemove.handler(rmH.cmdCtx, { termId: TERM_B.toUpperCase() });
    expect(removed).toEqual({ termId: TERM_B });
    expect(rmH.audits).toEqual([{ termId: TERM_B, termCount: 0 }]);
    expect(rmH.queries[0]!.sql.toLowerCase()).toContain('for share');
    expect(rmH.queries[1]!.parameters).toContain(`ludy.meetings.tracker:${ORG_HEX}`);
    expect(rmH.queries[2]!.parameters).toEqual([ORG_HEX, TERM_B]);
    expect(rmH.getMaxInFlight()).toBe(1);
  });

  it('trackerHits and trackerWeek recognize mixed-case recorder UUIDs and match mixed-case meeting/term IDs', async () => {
    const hitsH = createTrackersHarness({
      orgId: ORG_HEX.toUpperCase(),
      userId: RECORDER_HEX.toUpperCase(),
      now: new Date('2026-11-25T04:00:00Z'),
      meetingRow: { id: MEETING_A.toUpperCase(), recorder_user_id: RECORDER_HEX, text_day: null },
      terms: [{ id: TERM_A.toUpperCase(), term: 'giá' }],
      hitSegments: [{ second: 8, text: 'Giá bản nháp' }],
    });
    const hitOut = await trackerHits.handler(hitsH.queryCtx, { meetingId: MEETING_A.toUpperCase() });
    expect(hitOut).toEqual({
      meetingId: MEETING_A,
      tracked: 1,
      hits: [{ id: TERM_A, term: 'giá', count: 1, seconds: [8], more: false }],
    });
    // Recorder match must take the draft-or-published CASE branch instead of forcing published-only.
    const segSql = hitsH.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."transcript_segment"'));
    expect(segSql?.sql.toLowerCase()).toContain("then 'draft' else 'published' end");

    const weekH = createTrackersHarness({
      orgId: ORG_HEX.toUpperCase(),
      userId: RECORDER_HEX.toUpperCase(),
      now: new Date('2026-11-25T04:00:00Z'),
      terms: [{ id: TERM_A.toUpperCase(), term: 'giá' }],
      weekMeetings: [{ id: MEETING_A.toUpperCase(), title: 'Họp tuần', recorder_user_id: RECORDER_HEX }],
      weekSegments: [{ meeting_id: MEETING_A, text: 'Giá ưu đãi' }],
    });
    const weekOut = await trackerWeek.handler(weekH.queryCtx, { weeksBack: 0 });
    expect(weekOut.meetings).toBe(1);
    expect(weekOut.terms).toEqual([
      {
        id: TERM_A,
        term: 'giá',
        count: 1,
        meetings: [{ meetingId: MEETING_A, title: 'Họp tuần', count: 1 }],
        moreMeetings: 0,
      },
    ]);
    const cteQuery = weekH.queries.find((q) => q.sql.toLowerCase().includes('with picked(meeting_id, is_recorder, ord)'));
    expect(cteQuery?.parameters[0]).toEqual([MEETING_A]);
    expect(cteQuery?.parameters[1]).toEqual([true]);
  });

  it('loadWeek folds mixed-case UUIDs so series do not split, recorders are not double-counted as readers, and lookups dedupe cleanly', async () => {
    const fixedNow = new Date('2026-11-25T04:00:00Z');
    const openItem = (meetingId: string, idx: number): MockOpenItemRow => ({
      meeting_id: meetingId,
      id: `00000000-0000-7000-8000-0000000099a${idx}`,
      title: `Việc ${idx}`,
      who_drafted: 'Lan',
      who_parsed: null,
      when_drafted: 'thứ sáu',
      when_parsed: null,
      status: 'suggested',
      task_id: null,
      task_status: null,
      task_due: null,
      seat_title: null,
      seat_holder: null,
    });

    const h = createLoadHarness({
      orgId: ORG_HEX.toUpperCase(),
      userId: ADMIN_HEX.toUpperCase(),
      now: fixedNow,
      weekRows: [
        {
          id: MEETING_A.toUpperCase(),
          recorder_user_id: RECORDER_HEX.toUpperCase(),
          title: 'Giao ban 1',
          visibility: 'attendees',
          series_id: SERIES_HEX.toUpperCase(),
          started_at: '2026-11-24T02:00:00Z',
          ended_at: null,
          length_seconds: 1800,
        },
      ],
      seriesRows: [
        {
          id: MEETING_A.toUpperCase(),
          recorder_user_id: RECORDER_HEX.toUpperCase(),
          title: 'Ho\u0323p\u202E\uFE0F\u3164  tuần\n3',
          visibility: 'attendees',
          series_id: SERIES_HEX.toUpperCase(),
          started_at: '2026-11-20T02:00:00Z',
          ended_at: null,
          length_seconds: 1800,
        },
        {
          id: MEETING_B,
          recorder_user_id: RECORDER_HEX,
          title: 'Họp tuần 2',
          visibility: 'attendees',
          series_id: ` ${SERIES_HEX} `,
          started_at: '2026-11-13T02:00:00Z',
          ended_at: null,
          length_seconds: 1800,
        },
        {
          id: MEETING_C.toUpperCase(),
          recorder_user_id: RECORDER_HEX.toUpperCase(),
          title: 'Họp tuần 1',
          visibility: 'attendees',
          series_id: SERIES_HEX.toUpperCase(),
          started_at: '2026-11-06T02:00:00Z',
          ended_at: null,
          length_seconds: 1800,
        },
      ],
      // Recorder appears in meeting_reader with opposite case on every meeting -> must be excluded from non-recorder reader count.
      readers: [
        { meeting_id: MEETING_A, user_id: RECORDER_HEX },
        { meeting_id: MEETING_B.toUpperCase(), user_id: RECORDER_HEX.toUpperCase() },
        { meeting_id: MEETING_C, user_id: RECORDER_HEX },
        { meeting_id: MEETING_A.toUpperCase(), user_id: READER_HEX.toUpperCase() },
      ],
      publishedResults: [{ meeting_id: MEETING_A.toUpperCase() }, { meeting_id: MEETING_B.toUpperCase() }, { meeting_id: MEETING_C.toUpperCase() }],
      openItems: [
        openItem(MEETING_A.toUpperCase(), 1),
        openItem(MEETING_A.toUpperCase(), 2),
        openItem(MEETING_A.toUpperCase(), 3),
        openItem(MEETING_B.toUpperCase(), 4),
        openItem(MEETING_B.toUpperCase(), 5),
        openItem(MEETING_B.toUpperCase(), 6),
      ],
    });

    const out = await loadWeek.handler(h.ctx, { weeksBack: 0 });
    expect(out.meetings).toBe(1);
    // Recorder is counted once (not twice across mixed-case recorder/reader), alongside the distinct reader.
    expect(out.members).toEqual([
      { userId: RECORDER_HEX, meetings: 1, minutes: 30 },
      { userId: READER_HEX, meetings: 1, minutes: 30 },
    ]);
    // All 3 mixed-case series rows grouped into one series under canonical lowercase seriesId.
    expect(out.series).toHaveLength(1);
    expect(out.series[0]).toEqual({
      seriesId: SERIES_HEX,
      latestMeetingId: MEETING_A,
      title: 'Họp tuần 3',
      meetings: 3,
      averageMinutes: 30,
      // MEETING_B and MEETING_C had only the recorder (opposite case) in meeting_reader -> 2 solo meetings out of 3 -> few_people.
      soloMeetings: 2,
      withMinutes: 3,
      openItems: [3, 3],
      signals: ['few_people', 'items_piling'],
    });
    expect(h.getMaxInFlight()).toBe(1);

    // Reader lookup deduplicates MEETING_A (appearing in both weekRows and seriesRows) into canonical lowercase.
    const readerQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_reader"'));
    expect(readerQuery?.parameters[0]).toBe(ORG_HEX);
    expect(readerQuery?.parameters[1]).toEqual([MEETING_A, MEETING_B, MEETING_C]);

    // All 3 meetings matched publishedResults despite uppercase meeting_id, so action_item published fallback was skipped.
    const publishedItemFallback = h.queries.find(
      (q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"') && !q.sql.toLowerCase().includes('as "i"'),
    );
    expect(publishedItemFallback).toBeUndefined();
  });

  it('memberFigures deduplicates mixed-case meeting keys and recorder/reader UUIDs', () => {
    const figures = memberFigures(
      [
        {
          id: ` ${MEETING_A.toUpperCase()} `,
          recorderUserId: RECORDER_HEX.toUpperCase(),
          startedAt: new Date('2026-11-24T02:00:00Z'),
          seconds: 1800,
        },
      ],
      new Map([[MEETING_A, [RECORDER_HEX, ` ${READER_HEX.toUpperCase()} `, READER_HEX]]]),
    );
    expect(figures).toEqual([
      { userId: RECORDER_HEX, meetings: 1, minutes: 30 },
      { userId: READER_HEX, meetings: 1, minutes: 30 },
    ]);
  });
});

describe('Unicode NFC, BiDi, variation-selector, and invisible-filler hygiene (#11653)', () => {
  it('cleanTrackerText and cleanLoadTitle strip unsafe Unicode, variation selectors, and invisible fillers and compose NFC', () => {
    // Include lone surrogate, BiDi RLO, ZWSP, variation selector between base char and combining mark, Hangul filler, Braille blank, tag char.
    const dirty = `\uD800Gi\u202Ea\uFE0F\u0301\u200B\u3164\u2800\u180B\u{E0041}\u{E0100}  mới\n\tnhất`;
    expect(cleanTrackerText(dirty)).toBe('Giá mới nhất');
    expect(cleanLoadTitle(dirty)).toBe('Giá mới nhất');
    expect(cleanTrackerText('\u200B\uFE0F\u3164\u2800\u115F\uFFA0')).toBe('');
    expect(cleanLoadTitle(null)).toBe('');
  });

  it('trackerAdd stores sanitized NFC term and rejects invisible-only or invalid terms with registered DomainError INVALID before org lock', async () => {
    const cleanH = createTrackersHarness({ memberRole: 'owner', termCount: 0, insertedTermId: TERM_A });
    await trackerAdd.handler(cleanH.cmdCtx, { term: 'Gia\uFE0F\u0301\u202E\u3164  mới' });
    const insertQ = cleanH.queries.find((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."tracker_term"'));
    expect(insertQ?.parameters).toEqual([ORG_HEX, 'Giá mới', ADMIN_HEX]);

    for (const bad of ['\u200B\uFE0F\u3164\u2800', 'www\uFE0F.example.com', 'test\uFE0F@example.com', '!!!\uFE0F', 'abc12345']) {
      const badH = createTrackersHarness({ memberRole: 'owner', termCount: 0 });
      await expect(trackerAdd.handler(badH.cmdCtx, { term: bad }), bad).rejects.toMatchObject({
        code: 'INVALID',
        status: 422,
      });
      // Rejected after role check and before acquiring org advisory lock.
      expect(badH.queries).toHaveLength(1);
      expect(badH.queries[0]!.sql.toLowerCase()).toContain('from "ludy_kernel"."tenant_member"');
    }
  });

  it('compareTrackerTerms and compareTrackerMeetings tie-break cleanly across variation selectors, invisible fillers, NFD/NFC, and UUID casing', () => {
    const a = { id: TERM_A.toUpperCase(), term: 'Gi\u200Ba\uFE0F\u0301\u3164', count: 5 };
    const b = { id: TERM_B, term: 'gi\u00e1', count: 5 };
    expect(compareTrackerTerms(a, a)).toBe(0);
    expect(compareTrackerTerms(a, b)).toBe(-1);
    expect(compareTrackerTerms(b, a)).toBe(1);

    const m1 = { meetingId: MEETING_A.toUpperCase(), count: 3 };
    const m2 = { meetingId: MEETING_A, count: 3 };
    expect(compareTrackerMeetings(m1, m2)).toBe(0);
    expect(compareTrackerMeetings(m1, { meetingId: MEETING_B, count: 3 })).toBe(-1);
  });

  it('rankWeeklyTrackerHits, trackerList, and assessSeries sanitize returned terms and titles', async () => {
    const listH = createTrackersHarness({
      terms: [{ id: TERM_A.toUpperCase(), term: 'Ho\u0323p\uFE0F\u202E  đồng\u3164' }],
    });
    const listOut = await trackerList.handler(listH.queryCtx, {});
    expect(listOut).toEqual({ terms: [{ id: TERM_A, term: 'Họp đồng' }] });

    const ranked = rankWeeklyTrackerHits(
      [{ id: TERM_A.toUpperCase(), term: 'Gia\uFE0F\u0301\u200B' }],
      [{ id: MEETING_A.toUpperCase(), title: 'Ho\u0323p\u202E\uFE0F\u3164  bán\nhàng' }],
      [{ meeting_id: MEETING_A, text: 'Báo giá khách hàng' }],
    );
    expect(ranked).toEqual([
      {
        id: TERM_A,
        term: 'Giá',
        count: 1,
        meetings: [{ meetingId: MEETING_A, title: 'Họp bán hàng', count: 1 }],
        moreMeetings: 0,
      },
    ]);

    const hits = collectMeetingTrackerHits(
      [
        { id: TERM_A.toUpperCase(), term: 'Gia\uFE0F\u0301\u3164' },
        { id: TERM_B, term: 'gói 1\uFE0F\u20E3' },
      ],
      [
        { second: 5, text: 'Giá\uFE0F tốt cho gói 1\uFE0F\u20E3' },
      ],
    );
    expect(hits).toEqual([
      { id: TERM_A, term: 'Giá', count: 1, seconds: [5], more: false },
      { id: TERM_B, term: 'gói 1\u20E3', count: 1, seconds: [5], more: false },
    ]);

    const seriesMeetings: SeriesMeeting[] = [1, 2, 3].map((n) => ({
      id: `00000000-0000-7000-8000-0000000005a${n}`.toUpperCase(),
      recorderUserId: RECORDER_HEX.toUpperCase(),
      startedAt: new Date(`2026-11-1${n}T02:00:00Z`),
      seconds: 1800,
      title: `Ho\u0323p\u202E\uFE0F\u3164  tuần\t${n}`,
      orgWide: false,
      readers: 0,
      published: false,
    }));
    const assessed = assessSeries(SERIES_HEX.toUpperCase(), seriesMeetings, [0, 0]);
    expect(assessed).toEqual({
      seriesId: SERIES_HEX,
      latestMeetingId: '00000000-0000-7000-8000-0000000005a3',
      title: 'Họp tuần 3',
      meetings: 3,
      averageMinutes: 30,
      soloMeetings: 3,
      withMinutes: 0,
      openItems: [0, 0],
      signals: ['few_people', 'no_minutes'],
    });
  });
});

describe('getter-safe isUniqueViolationError and malformed-row guards (#11653)', () => {
  it('isUniqueViolationError survives throwing code/cause getters and cannot bypass 23505 detection on nested cause', async () => {
    const throwingCodeWith23505Cause = {};
    Object.defineProperty(throwingCodeWith23505Cause, 'code', {
      get() {
        throw new Error('code getter exploded');
      },
    });
    Object.defineProperty(throwingCodeWith23505Cause, 'cause', {
      value: { code: '23505' },
    });
    expect(isUniqueViolationError(throwingCodeWith23505Cause)).toBe(true);

    const throwingCause = { code: '40001' };
    Object.defineProperty(throwingCause, 'cause', {
      get() {
        throw new Error('cause getter exploded');
      },
    });
    expect(isUniqueViolationError(throwingCause)).toBe(false);

    const throwingBoth = {};
    Object.defineProperty(throwingBoth, 'code', {
      get() {
        throw new Error('code boom');
      },
    });
    Object.defineProperty(throwingBoth, 'cause', {
      get() {
        throw new Error('cause boom');
      },
    });
    expect(isUniqueViolationError(throwingBoth)).toBe(false);

    // End-to-end inside trackerAdd: throwing outer code getter still maps nested 23505 to TRACKER_TERM_TAKEN (409).
    const h = createTrackersHarness({
      memberRole: 'owner',
      termCount: 1,
      insertError: throwingCodeWith23505Cause,
    });
    await expect(trackerAdd.handler(h.cmdCtx, { term: 'giá' })).rejects.toBeInstanceOf(DomainError);
    await expect(trackerAdd.handler(h.cmdCtx, { term: 'giá' })).rejects.toMatchObject({
      code: 'TRACKER_TERM_TAKEN',
      status: 409,
    });
  });

  it('memberFigures guards against empty meeting.id, invalid startedAt, non-string values, and throwing getters', () => {
    const throwingMeeting = {} as HeldMeeting;
    Object.defineProperty(throwingMeeting, 'id', {
      get() {
        throw new Error('id getter boom');
      },
    });
    const throwingRecorder = {
      id: MEETING_B,
      startedAt: new Date('2026-11-24T03:00:00Z'),
      seconds: 1800,
    } as HeldMeeting;
    Object.defineProperty(throwingRecorder, 'recorderUserId', {
      get() {
        throw new Error('recorder getter boom');
      },
    });
    const throwingDate = {
      id: MEETING_C,
      recorderUserId: RECORDER_HEX,
      seconds: 1800,
    } as HeldMeeting;
    Object.defineProperty(throwingDate, 'startedAt', {
      get() {
        throw new Error('startedAt getter boom');
      },
    });

    const malformedMeetings = [
      null as unknown as HeldMeeting,
      { id: '   ', recorderUserId: RECORDER_HEX, startedAt: new Date('2026-11-24T02:00:00Z'), seconds: 1800 },
      { id: 123 as unknown as string, recorderUserId: RECORDER_HEX, startedAt: new Date('2026-11-24T02:00:00Z'), seconds: 1800 },
      throwingMeeting,
      throwingRecorder,
      throwingDate,
      { id: MEETING_A, recorderUserId: RECORDER_HEX, startedAt: new Date('2026-11-24T02:00:00Z'), seconds: 1800 },
    ];
    const dirtyReaders = new Map<string, readonly string[]>([
      [MEETING_A, [null as unknown as string, 42 as unknown as string, READER_HEX.toUpperCase()]],
      [MEETING_B, [READER_HEX]],
    ]);

    const figures = memberFigures(malformedMeetings, dirtyReaders);
    expect(figures).toEqual([
      { userId: READER_HEX, meetings: 2, minutes: 60 },
      { userId: RECORDER_HEX, meetings: 1, minutes: 30 },
    ]);
  });

  it('assessSeries guards against empty seriesId, empty meeting.id, invalid startedAt, non-string fields, and throwing getters', () => {
    const valid = (n: number): SeriesMeeting => ({
      id: `00000000-0000-7000-8000-0000000006a${n}`,
      recorderUserId: RECORDER_HEX,
      startedAt: new Date(`2026-11-1${n}T02:00:00Z`),
      seconds: 1800,
      title: `Họp ${n}`,
      orgWide: false,
      readers: 0,
      published: false,
    });

    expect(assessSeries('   ', [valid(1), valid(2), valid(3)], [0, 0])).toBeNull();
    expect(assessSeries(null as unknown as string, [valid(1), valid(2), valid(3)], [0, 0])).toBeNull();

    const throwingId = {} as SeriesMeeting;
    Object.defineProperty(throwingId, 'id', {
      get() {
        throw new Error('id boom');
      },
    });
    const throwingTitle = { ...valid(4) };
    Object.defineProperty(throwingTitle, 'title', {
      get() {
        throw new Error('title boom');
      },
    });
    const emptyId = { ...valid(5), id: '  ' };
    const nonStringId = { ...valid(6), id: 999 as unknown as string };
    const invalidDate = { ...valid(7), startedAt: 'not-a-date' as unknown as Date };

    // Only 2 valid meetings remain when emptyId / throwingId / invalidDate are dropped -> null.
    expect(assessSeries(SERIES_HEX, [valid(1), valid(2), emptyId, nonStringId, throwingId, invalidDate], [4, 4])).toBeNull();

    // With 3 valid meetings (including throwingTitle as latest) and throwing openLatestTwo -> survives cleanly with sanitized empty title.
    const throwingOpen = [] as unknown as readonly [number, number];
    Object.defineProperty(throwingOpen, '0', {
      get() {
        throw new Error('open0 boom');
      },
    });
    const assessed = assessSeries(SERIES_HEX, [null as unknown as SeriesMeeting, valid(1), valid(2), throwingTitle, emptyId, throwingId], throwingOpen);
    expect(assessed).toEqual({
      seriesId: SERIES_HEX,
      latestMeetingId: '00000000-0000-7000-8000-0000000006a4',
      title: '',
      meetings: 3,
      averageMinutes: 30,
      soloMeetings: 3,
      withMinutes: 0,
      openItems: [0, 0],
      signals: ['few_people', 'no_minutes'],
    });
  });
});
