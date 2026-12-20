// SPDX-License-Identifier: AGPL-3.0-only
// The week's meeting load (#4770), the pure parts: the week a count names (Monday to Sunday, Vietnam time), a meeting's length, each person's meetings and minutes (an overlap counted once, a meeting with no
// length counted for nothing) and what the signals say about a recurring series.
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
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import {
  MAX_MEETING_SECONDS,
  UUID_LOOKUP_BATCH_MAX,
  assessSeries,
  capRows,
  lengthSeconds,
  loadWeek,
  memberFigures,
  weekBounds,
  type HeldMeeting,
  type SeriesMeeting,
} from '../src/load.ts';

const at = (iso: string) => new Date(iso);
const held = (id: string, recorderUserId: string, start: string, minutes: number | null): HeldMeeting => ({ id, recorderUserId, startedAt: at(start), seconds: minutes === null ? null : minutes * 60 });
const readers = (entries: Record<string, string[]>) => new Map(Object.entries(entries));

describe('weekBounds', () => {
  it('names the Monday to Sunday week of a Vietnam day', () => {
    // 2026-11-25 is a Wednesday.
    expect(weekBounds(at('2026-11-25T04:00:00Z'), 0)).toEqual({ start: '2026-11-23', last: '2026-11-29', end: '2026-11-30' });
    expect(weekBounds(at('2026-11-25T04:00:00Z'), 1)).toEqual({ start: '2026-11-16', last: '2026-11-22', end: '2026-11-23' });
    expect(weekBounds(at('2026-11-25T04:00:00Z'), 12).start).toBe('2026-08-31');
  });

  it('takes Monday and Sunday as themselves, and reads the day in Vietnam time', () => {
    expect(weekBounds(at('2026-11-23T05:00:00Z'), 0).start).toBe('2026-11-23');
    expect(weekBounds(at('2026-11-29T10:00:00Z'), 0).start).toBe('2026-11-23');
    // 18:00 UTC on a Sunday is already Monday 01:00 in Vietnam: the next week.
    expect(weekBounds(at('2026-11-29T18:00:00Z'), 0).start).toBe('2026-11-30');
    // 16:59 UTC on a Sunday is still Sunday 23:59 there.
    expect(weekBounds(at('2026-11-29T16:59:00Z'), 0).start).toBe('2026-11-23');
  });
});

describe('lengthSeconds', () => {
  it('takes the recorded length, else the end minus the start, else nothing', () => {
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: 600 })).toBe(600);
    expect(lengthSeconds({ started_at: '2026-11-25T01:00:00Z', ended_at: '2026-11-25T01:30:00Z', length_seconds: null })).toBe(1800);
    expect(lengthSeconds({ started_at: at('2026-11-25T01:00:00Z'), ended_at: null, length_seconds: null })).toBeNull();
    expect(lengthSeconds({ started_at: '2026-11-25T01:00:00Z', ended_at: '2026-11-25T01:00:00Z', length_seconds: null })).toBeNull();
    expect(lengthSeconds({ started_at: '2026-11-25T02:00:00Z', ended_at: '2026-11-25T01:00:00Z', length_seconds: 0 })).toBeNull();
  });
});

describe('memberFigures', () => {
  it('counts the recorder and the readers the recorder added, most minutes first', () => {
    const figures = memberFigures([held('m1', 'lan', '2026-11-24T02:00:00Z', 60), held('m2', 'hung', '2026-11-25T02:00:00Z', 30)], readers({ m1: ['hung', 'an'], m2: ['lan'] }));
    expect(figures).toEqual([
      { userId: 'hung', meetings: 2, minutes: 90 },
      { userId: 'lan', meetings: 2, minutes: 90 },
      { userId: 'an', meetings: 1, minutes: 60 },
    ]);
  });

  it('counts a person once in a meeting even when they are the recorder and a reader', () => {
    expect(memberFigures([held('m1', 'lan', '2026-11-24T02:00:00Z', 60)], readers({ m1: ['lan', 'lan'] }))).toEqual([{ userId: 'lan', meetings: 1, minutes: 60 }]);
  });

  it('counts an overlap once but both meetings', () => {
    const figures = memberFigures([held('m1', 'lan', '2026-11-24T02:00:00Z', 60), held('m2', 'lan', '2026-11-24T02:30:00Z', 60)], readers({}));
    expect(figures).toEqual([{ userId: 'lan', meetings: 2, minutes: 90 }]);
  });

  it('counts nothing for a meeting with no length, and nobody when there is none', () => {
    expect(memberFigures([held('m1', 'lan', '2026-11-24T02:00:00Z', null)], readers({ m1: ['an'] }))).toEqual([]);
    expect(memberFigures([], readers({}))).toEqual([]);
  });
});

const meeting = (n: number, readerCount: number, published: boolean, minutes = 30, orgWide = false): SeriesMeeting => ({
  ...held(`m${n}`, 'lan', `2026-11-${String(10 + n).padStart(2, '0')}T02:00:00Z`, minutes),
  title: `Họp tuần ${n}`,
  orgWide,
  readers: readerCount,
  published,
});

describe('assessSeries', () => {
  it('has nothing to say about a series of fewer than three meetings', () => {
    expect(assessSeries('s1', [meeting(1, 0, false), meeting(2, 0, false)], [5, 5])).toBeNull();
  });

  it('has nothing to say about a healthy series', () => {
    expect(assessSeries('s1', [meeting(1, 3, true), meeting(2, 3, true), meeting(3, 3, true)], [0, 1])).toBeNull();
  });

  it('flags a series where nobody but the recorder is in half of the meetings or more', () => {
    const series = assessSeries('s1', [meeting(1, 0, true), meeting(2, 2, true), meeting(3, 0, true), meeting(4, 3, true)], [0, 0]);
    expect(series?.signals).toEqual(['few_people']);
    expect(series?.soloMeetings).toBe(2);
    expect(assessSeries('s1', [meeting(1, 0, true), meeting(2, 2, true), meeting(3, 2, true), meeting(4, 3, true)], [0, 0])).toBeNull();
  });

  it('never counts an org-wide meeting as one the recorder sat alone in, since it has no readers and who attended is unknown', () => {
    const orgWide = [1, 2, 3, 4].map((n) => meeting(n, 0, true, 30, true));
    expect(assessSeries('s1', orgWide, [0, 0])).toBeNull();
    const mixed = assessSeries('s1', [meeting(1, 0, true, 30, true), meeting(2, 0, true), meeting(3, 0, true, 30, true), meeting(4, 0, true)], [0, 0]);
    expect(mixed?.signals).toEqual(['few_people']);
    expect(mixed?.soloMeetings).toBe(2);
  });

  it('flags a series with published minutes in fewer than half of its meetings', () => {
    expect(assessSeries('s1', [meeting(1, 2, true), meeting(2, 2, false), meeting(3, 2, false)], [0, 0])?.signals).toEqual(['no_minutes']);
    expect(assessSeries('s1', [meeting(1, 2, true), meeting(2, 2, true), meeting(3, 2, false), meeting(4, 2, false)], [0, 0])).toBeNull();
  });

  it('flags open items piling up only when each of the last two meetings has three or more', () => {
    const meetings = [meeting(1, 2, true), meeting(2, 2, true), meeting(3, 2, true)];
    expect(assessSeries('s1', meetings, [3, 4])?.signals).toEqual(['items_piling']);
    expect(assessSeries('s1', meetings, [3, 2])).toBeNull();
    expect(assessSeries('s1', meetings, [2, 9])).toBeNull();
  });

  it('names the latest meeting and gives the figures, with every signal that holds', () => {
    const series = assessSeries('s1', [meeting(2, 0, false, 60), meeting(1, 0, false, 30), meeting(3, 0, false, 45)], [4, 3]);
    expect(series).toEqual({
      seriesId: 's1',
      latestMeetingId: 'm3',
      title: 'Họp tuần 3',
      meetings: 3,
      averageMinutes: 45,
      soloMeetings: 3,
      withMinutes: 0,
      openItems: [4, 3],
      signals: ['few_people', 'no_minutes', 'items_piling'],
    });
  });

  it('gives an average of 0 minutes when no meeting has a length', () => {
    const none = [1, 2, 3].map((n) => ({ ...meeting(n, 0, false), seconds: null }));
    expect(assessSeries('s1', none, [0, 0])?.averageMinutes).toBe(0);
  });
});

describe('capRows (#7420)', () => {
  it('keeps the first rows up to the cap and says whether the read was cut by the one row more it was given', () => {
    expect(capRows([1, 2, 3], 3)).toEqual({ rows: [1, 2, 3], cut: false });
    expect(capRows([1, 2, 3, 4], 3)).toEqual({ rows: [1, 2, 3], cut: true });
    expect(capRows([], 3)).toEqual({ rows: [], cut: false });
  });

  it('normalizes negative, fractional, NaN, and non-finite caps safely without negative-slice tails (#10630)', () => {
    expect(capRows([1, 2, 3], -1)).toEqual({ rows: [], cut: true });
    expect(capRows([1, 2, 3], -0.5)).toEqual({ rows: [], cut: true });
    expect(capRows([], -1)).toEqual({ rows: [], cut: false });
    expect(capRows([1, 2, 3], 0)).toEqual({ rows: [], cut: true });
    expect(capRows([], 0)).toEqual({ rows: [], cut: false });
    expect(capRows([1, 2, 3], 2.9)).toEqual({ rows: [1, 2], cut: true });
    expect(capRows([1, 2], 2.9)).toEqual({ rows: [1, 2], cut: false });
    expect(capRows([1, 2, 3], Number.NaN)).toEqual({ rows: [], cut: true });
    expect(capRows([], Number.NaN)).toEqual({ rows: [], cut: false });
    expect(capRows([1, 2, 3], Number.NEGATIVE_INFINITY)).toEqual({ rows: [], cut: true });
    expect(capRows([], Number.NEGATIVE_INFINITY)).toEqual({ rows: [], cut: false });
    expect(capRows([1, 2, 3], Number.POSITIVE_INFINITY)).toEqual({ rows: [1, 2, 3], cut: false });
    expect(capRows([], Number.POSITIVE_INFINITY)).toEqual({ rows: [], cut: false });
  });
});

describe('weekBounds hardening (#10630)', () => {
  it('floors and clamps negative, fractional, non-finite, and huge weeksBack without throwing RangeError', () => {
    const wed = at('2026-11-25T04:00:00Z');
    const current = { start: '2026-11-23', last: '2026-11-29', end: '2026-11-30' };
    expect(weekBounds(wed, -3)).toEqual(current);
    expect(weekBounds(wed, Number.NaN)).toEqual(current);
    expect(weekBounds(wed, Number.POSITIVE_INFINITY)).toEqual(current);
    expect(weekBounds(wed, Number.NEGATIVE_INFINITY)).toEqual(current);
    expect(weekBounds(wed, 1.9)).toEqual({ start: '2026-11-16', last: '2026-11-22', end: '2026-11-23' });
    expect(weekBounds(wed, 1e12)).toEqual({ start: '0001-01-01', last: '0001-01-07', end: '0001-01-08' });
  });

  it('fails closed with registered DomainError INVALID on invalid or out-of-range reference dates', () => {
    for (const bad of [new Date('invalid'), new Date(Number.NaN), at('9999-12-31T20:00:00Z'), at('9999-12-28T00:00:00Z')]) {
      let caught: unknown;
      try {
        weekBounds(bad, 0);
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe('INVALID');
      expect((caught as DomainError).status).toBe(422);
    }
  });
});

describe('lengthSeconds hardening (#10630)', () => {
  it('rejects non-finite, negative, zero, and sub-half-second durations, rounds fractions, and caps at 24h', () => {
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: Number.POSITIVE_INFINITY })).toBeNull();
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: Number.NEGATIVE_INFINITY })).toBeNull();
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: Number.NaN })).toBeNull();
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: -120 })).toBeNull();
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: 0.4 })).toBeNull();
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: 59.6 })).toBe(60);
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: 120.4 })).toBe(120);
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: MAX_MEETING_SECONDS + 5_000 })).toBe(MAX_MEETING_SECONDS);
    expect(lengthSeconds({ started_at: null, ended_at: null, length_seconds: 1e12 })).toBe(MAX_MEETING_SECONDS);
  });

  it('falls back safely when length_seconds is non-finite and rejects invalid or extreme timestamps', () => {
    expect(lengthSeconds({ started_at: '2026-11-25T01:00:00Z', ended_at: '2026-11-25T01:30:00Z', length_seconds: Number.POSITIVE_INFINITY })).toBe(1800);
    expect(lengthSeconds({ started_at: 'not-a-date', ended_at: '2026-11-25T01:30:00Z', length_seconds: null })).toBeNull();
    expect(lengthSeconds({ started_at: '', ended_at: '2026-11-25T01:30:00Z', length_seconds: null })).toBeNull();
    expect(lengthSeconds({ started_at: new Date('invalid'), ended_at: at('2026-11-25T01:30:00Z'), length_seconds: null })).toBeNull();
    expect(lengthSeconds({ started_at: '2026-11-01T00:00:00Z', ended_at: '2026-11-25T00:00:00Z', length_seconds: null })).toBe(MAX_MEETING_SECONDS);
  });
});

describe('memberFigures hardening (#10630)', () => {
  it('skips invalid dates, non-finite/non-positive durations, and blank userIds without throwing RangeError', () => {
    const dirty: HeldMeeting[] = [
      { id: 'bad-date', recorderUserId: 'lan', startedAt: new Date('invalid'), seconds: 1800 },
      { id: 'inf-sec', recorderUserId: 'lan', startedAt: at('2026-11-24T02:00:00Z'), seconds: Number.POSITIVE_INFINITY },
      { id: 'nan-sec', recorderUserId: 'lan', startedAt: at('2026-11-24T02:00:00Z'), seconds: Number.NaN },
      { id: 'neg-sec', recorderUserId: 'lan', startedAt: at('2026-11-24T02:00:00Z'), seconds: -600 },
      { id: 'blank-rec', recorderUserId: '   ', startedAt: at('2026-11-24T02:00:00Z'), seconds: 1800 },
      { id: 'extreme-sec', recorderUserId: ' lan ', startedAt: at('2026-11-24T04:00:00Z'), seconds: MAX_MEETING_SECONDS * 10 },
    ];
    const figures = memberFigures(dirty, readers({ 'blank-rec': ['', '  ', 'an'], 'extreme-sec': ['lan', '\t'] }));
    expect(figures).toEqual([
      { userId: 'lan', meetings: 1, minutes: MAX_MEETING_SECONDS / 60 },
      { userId: 'an', meetings: 1, minutes: 30 },
    ]);
  });

  it('orders tied minute totals deterministically by userId', () => {
    const figures = memberFigures(
      [held('m1', 'zoe', '2026-11-24T02:00:00Z', 30), held('m2', 'an', '2026-11-25T02:00:00Z', 30)],
      readers({}),
    );
    expect(figures).toEqual([
      { userId: 'an', meetings: 1, minutes: 30 },
      { userId: 'zoe', meetings: 1, minutes: 30 },
    ]);
  });
});

describe('assessSeries hardening (#10630)', () => {
  it('ignores meetings with invalid startedAt and returns null when fewer than 3 valid meetings remain', () => {
    const badDate: SeriesMeeting = { ...meeting(9, 0, false, 45), startedAt: new Date('invalid') };
    expect(assessSeries('s1', [meeting(1, 0, false), meeting(2, 0, false), badDate], [4, 4])).toBeNull();
    const valid = assessSeries('s1', [meeting(1, 0, false, 30), meeting(2, 0, false, 60), meeting(3, 0, false, 30), badDate], [0, 0]);
    expect(valid?.latestMeetingId).toBe('m3');
    expect(valid?.meetings).toBe(3);
    expect(valid?.averageMinutes).toBe(40);
  });

  it('ignores non-finite/non-positive seconds in averageMinutes and caps extreme durations', () => {
    const list: SeriesMeeting[] = [
      meeting(1, 0, false, 30),
      { ...meeting(2, 0, false), seconds: Number.POSITIVE_INFINITY },
      { ...meeting(3, 0, false), seconds: Number.NaN },
      { ...meeting(4, 0, false), seconds: -300 },
    ];
    const assessed = assessSeries('s1', list, [0, 0]);
    expect(assessed?.averageMinutes).toBe(30);
    const capped = assessSeries('s1', [meeting(1, 0, false, 30), meeting(2, 0, false, 30), { ...meeting(3, 0, false), seconds: MAX_MEETING_SECONDS * 5 }], [0, 0]);
    expect(capped?.averageMinutes).toBe(Math.round((1800 + 1800 + MAX_MEETING_SECONDS) / 3 / 60));
  });

  it('clamps non-finite, negative, and fractional openLatestTwo counts so false items_piling cannot fire', () => {
    const healthy = [meeting(1, 2, true), meeting(2, 2, true), meeting(3, 2, true)];
    expect(assessSeries('s1', healthy, [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY])).toBeNull();
    expect(assessSeries('s1', healthy, [Number.NaN, 5])).toBeNull();
    expect(assessSeries('s1', healthy, [-4, 5])).toBeNull();
    expect(assessSeries('s1', healthy, [2.9, 5])).toBeNull();

    const fractional = assessSeries('s1', healthy, [3.9, 3.1]);
    expect(fractional?.signals).toEqual(['items_piling']);
    expect(fractional?.openItems).toEqual([3, 3]);

    const badOpenWithOtherSignal = assessSeries('s1', [meeting(1, 0, true), meeting(2, 0, true), meeting(3, 0, true)], [Number.NaN, -2]);
    expect(badOpenWithOtherSignal?.signals).toEqual(['few_people']);
    expect(badOpenWithOtherSignal?.openItems).toEqual([0, 0]);
  });

  it('breaks equal-timestamp and equal-id ties deterministically without non-reflexive comparator issues', () => {
    const sameTime = '2026-11-15T02:00:00Z';
    const dupA: SeriesMeeting = { ...meeting(1, 0, false), id: 'm-same', startedAt: at(sameTime), title: 'A' };
    const dupB: SeriesMeeting = { ...meeting(2, 0, false), id: 'm-same', startedAt: at(sameTime), title: 'B' };
    const high: SeriesMeeting = { ...meeting(3, 0, false), id: 'm-z', startedAt: at(sameTime), title: 'Z' };
    const assessed = assessSeries('s1', [dupA, high, dupB], [0, 0]);
    expect(assessed?.latestMeetingId).toBe('m-z');
    const allEqual = assessSeries('s1', [dupA, dupB, { ...dupA }], [0, 0]);
    expect(allEqual?.latestMeetingId).toBe('m-same');
  });
});

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const ADMIN_ID = '00000000-0000-7000-8000-000000000002';
const RECORDER_A = '00000000-0000-7000-8000-000000000010';
const READER_B = '00000000-0000-7000-8000-000000000011';
const SERIES_A = '00000000-0000-7000-8000-000000000020';

function makeUuid(n: number): string {
  return `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  title: string;
  visibility: string;
  series_id: string | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  length_seconds: number | null;
}

function createLoadHarness(state: {
  weekRows: MockMeetingRow[];
  seriesRows: MockMeetingRow[];
  readers?: Array<{ meeting_id: string; user_id: string }>;
  publishedResults?: Array<{ meeting_id: string }>;
  publishedItems?: Array<{ meeting_id: string }>;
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
          const ids = Array.isArray(compiled.parameters[1]) ? new Set(compiled.parameters[1].map(String)) : new Set<string>();
          return { rows: (state.readers ?? []).filter((r) => ids.has(r.meeting_id)) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting_result"')) {
          const ids = Array.isArray(compiled.parameters[2]) ? new Set(compiled.parameters[2].map(String)) : new Set<string>();
          return { rows: (state.publishedResults ?? []).filter((r) => ids.has(r.meeting_id)) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."action_item" as "i"')) {
          return { rows: [] as R[] };
        }
        if (lower.includes('from "ludy_meetings"."action_item"')) {
          const ids = Array.isArray(compiled.parameters[2]) ? new Set(compiled.parameters[2].map(String)) : new Set<string>();
          return { rows: (state.publishedItems ?? []).filter((r) => ids.has(r.meeting_id)) as R[] };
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
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: ADMIN_ID, aal: 'aal1' as const },
    trx: db as unknown as Transaction<Database>,
  } as unknown as QueryContext;

  return { ctx, queries, getMaxInFlight: () => maxInFlight };
}

describe('loadWeek query hardening (#10630)', () => {
  it('keeps owner/admin sensitive access metadata', () => {
    expect(loadWeek.access).toEqual(['owner', 'admin']);
    expect(loadWeek.sensitive).toBe(true);
  });

  it('deduplicates UUID lookups, uses sequential = ANY(...::uuid[]) batches without FOR SHARE, and skips corrupt rows', async () => {
    const sharedId = makeUuid(101);
    const s2 = makeUuid(102);
    const s3 = makeUuid(103);
    const corruptDateId = makeUuid(104);
    const blankRecId = makeUuid(105);
    const nowIso = new Date(Date.now() - 2 * 86_400_000).toISOString();

    const harness = createLoadHarness({
      weekRows: [
        { id: sharedId, recorder_user_id: RECORDER_A, title: 'Weekly 1', visibility: 'attendees', series_id: SERIES_A, started_at: nowIso, ended_at: null, length_seconds: 1800 },
        { id: corruptDateId, recorder_user_id: RECORDER_A, title: 'Corrupt', visibility: 'attendees', series_id: null, started_at: 'not-a-date', ended_at: null, length_seconds: 1800 },
        { id: blankRecId, recorder_user_id: '   ', title: 'Blank rec', visibility: 'attendees', series_id: null, started_at: nowIso, ended_at: null, length_seconds: 1800 },
      ],
      seriesRows: [
        { id: sharedId, recorder_user_id: RECORDER_A, title: 'Weekly 1', visibility: 'attendees', series_id: SERIES_A, started_at: new Date(Date.now() - 10 * 86_400_000).toISOString(), ended_at: null, length_seconds: 1800 },
        { id: s2, recorder_user_id: RECORDER_A, title: 'Weekly 2', visibility: 'attendees', series_id: SERIES_A, started_at: new Date(Date.now() - 17 * 86_400_000).toISOString(), ended_at: null, length_seconds: 1800 },
        { id: s3, recorder_user_id: RECORDER_A, title: 'Weekly 3', visibility: 'attendees', series_id: SERIES_A, started_at: new Date(Date.now() - 24 * 86_400_000).toISOString(), ended_at: null, length_seconds: 1800 },
      ],
      readers: [
        { meeting_id: sharedId, user_id: READER_B },
        { meeting_id: sharedId, user_id: '   ' },
      ],
      publishedResults: [{ meeting_id: sharedId }],
      publishedItems: [{ meeting_id: s2 }],
    });

    const out = await loadWeek.handler(harness.ctx, { weeksBack: 0 });
    expect(out.meetings).toBe(1);
    expect(out.members).toEqual([
      { userId: RECORDER_A, meetings: 1, minutes: 30 },
      { userId: READER_B, meetings: 1, minutes: 30 },
    ]);
    expect(out.series).toHaveLength(1);
    expect(out.series[0]?.signals).toEqual(['few_people']);
    expect(out.series[0]?.withMinutes).toBe(2);
    expect(harness.getMaxInFlight()).toBe(1);

    // Every query scopes org_id, avoids FOR SHARE, and uses = ANY(...::uuid[]) instead of large IN (...).
    for (const q of harness.queries) {
      const lower = q.sql.toLowerCase();
      expect(lower).toContain('org_id');
      expect(lower).not.toContain('for share');
      expect(lower).not.toContain('"meeting_id" in (');
    }

    const readerQuery = harness.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_reader"'));
    expect(readerQuery?.sql).toContain('= ANY($2::uuid[])');
    expect(readerQuery?.parameters[1]).toEqual([sharedId, s2, s3]);

    const resultQuery = harness.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_result"'));
    expect(resultQuery?.sql).toContain('= ANY($3::uuid[])');
    expect(resultQuery?.parameters[2]).toEqual([sharedId, s2, s3]);

    const itemPublishedQuery = harness.queries.find(
      (q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"') && !q.sql.toLowerCase().includes('as "i"'),
    );
    expect(itemPublishedQuery?.sql).toContain('= ANY($3::uuid[])');
    expect(itemPublishedQuery?.parameters[2]).toEqual([s2, s3]);
  });

  it('chunks large UUID reader lookups into bounded sequential batches of <= UUID_LOOKUP_BATCH_MAX', async () => {
    const total = UUID_LOOKUP_BATCH_MAX + 5;
    const baseMs = Date.now() - 2 * 86_400_000;
    const weekRows: MockMeetingRow[] = Array.from({ length: total }, (_, idx) => ({
      id: makeUuid(1000 + idx),
      recorder_user_id: RECORDER_A,
      title: `M ${idx}`,
      visibility: 'attendees',
      series_id: null,
      started_at: new Date(baseMs + idx * 1000).toISOString(),
      ended_at: null,
      length_seconds: 60,
    }));

    const harness = createLoadHarness({ weekRows, seriesRows: [] });
    const out = await loadWeek.handler(harness.ctx, { weeksBack: 0 });
    expect(out.meetings).toBe(total);
    expect(harness.getMaxInFlight()).toBe(1);

    const readerQueries = harness.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_reader"'));
    expect(readerQueries).toHaveLength(2);
    expect(readerQueries[0]?.parameters[1]).toHaveLength(UUID_LOOKUP_BATCH_MAX);
    expect(readerQueries[1]?.parameters[1]).toHaveLength(5);
  });
});
