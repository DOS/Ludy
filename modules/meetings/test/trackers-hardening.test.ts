// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/trackers.ts (#10714):
//   1. requireOwnerOrAdmin locks ludy_kernel.tenant_member FOR KEY SHARE against concurrent demotion/removal
//   2. Both trackerAdd and trackerRemove acquire the per-org advisory lock in consistent order (tenant_member -> org lock)
//   3. Strict weak-ordering comparators (reflexive, antisymmetric, transitive) with Vietnamese NFC tie-breaking
//   4. Per-meeting hit aggregation clamps negative/non-finite/fractional seconds, guards non-string text, and deduplicates non-adjacent seconds
//   5. Wrapped Postgres 23505 error unwrapping (bounded depth, cycle-safe) and audit redaction (no raw term strings)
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
import {
  TRACKER_SECONDS_MAX,
  TRACKER_TERMS_MAX,
  TRACKER_WEEK_LISTED_MAX,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  clampSecond,
  collectMeetingTrackerHits,
  compareTrackerMeetings,
  compareTrackerTerms,
  isUniqueViolationError,
  rankWeeklyTrackerHits,
  trackerAdd,
  trackerHits,
  trackerList,
  trackerRemove,
  trackerWeek,
  trackersCommands,
  trackersQueries,
} from '../src/trackers.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000001a';
const USER_ID = '00000000-0000-7000-8000-000000000111';
const TERM_1 = '00000000-0000-7000-8000-000000000201';
const TERM_2 = '00000000-0000-7000-8000-000000000202';
const TERM_3 = '00000000-0000-7000-8000-000000000203';
const MEETING_1 = '00000000-0000-7000-8000-000000000301';
const MEETING_2 = '00000000-0000-7000-8000-000000000302';

interface MockDbState {
  memberRole?: 'owner' | 'admin' | 'member' | 'viewer' | null;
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

function createHarness(initial: MockDbState) {
  const queries: CompiledQuery[] = [];
  const audits: Array<Record<string, unknown>> = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('from "ludy_kernel"."tenant_member"')) {
        const role = initial.memberRole;
        return { rows: (role ? [{ role }] : []) as R[] };
      }

      if (lower.includes('pg_advisory_xact_lock')) {
        return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."tracker_term"')) {
        if (initial.insertError !== undefined) throw initial.insertError;
        return { rows: [{ id: initial.insertedTermId ?? TERM_1 }] as R[] };
      }

      if (lower.includes('delete from "ludy_meetings"."tracker_term"')) {
        const deleted = initial.deletedTermId;
        return { rows: (deleted ? [{ id: deleted }] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."tracker_term"') && lower.includes('count(*)')) {
        const afterDelete = queries.some((q) => q.sql.toLowerCase().includes('delete from "ludy_meetings"."tracker_term"'));
        const count = afterDelete ? (initial.remainingCount ?? 0) : (initial.termCount ?? 0);
        return { rows: [{ n: count }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."tracker_term"')) {
        return { rows: (initial.terms ?? []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting" as "m"')) {
        return { rows: (initial.weekMeetings ?? []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        const m = initial.meetingRow;
        return { rows: (m ? [m] : []) as R[] };
      }

      if (lower.includes('with picked(meeting_id, is_recorder, ord)')) {
        return { rows: (initial.weekSegments ?? []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
        return { rows: (initial.hitSegments ?? []) as R[] };
      }

      return { rows: [] as R[] };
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
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    role: initial.memberRole ?? 'owner',
    trx: db as unknown as Transaction<Database>,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  };

  return {
    queries,
    audits,
    cmdCtx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

describe('trackers module exports (#10714)', () => {
  it('keeps command and query registries intact', () => {
    expect(trackersCommands).toEqual([trackerAdd, trackerRemove]);
    expect(trackersQueries).toEqual([trackerList, trackerHits, trackerWeek]);
  });
});

describe('isUniqueViolationError (#10714)', () => {
  it('detects direct Postgres 23505 errors', () => {
    expect(isUniqueViolationError({ code: '23505' })).toBe(true);
    expect(isUniqueViolationError(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(true);
  });

  it('unwraps nested error.cause chains up to bounded depth', () => {
    const wrappedOnce = new Error('insert failed', { cause: { code: '23505' } });
    expect(isUniqueViolationError(wrappedOnce)).toBe(true);

    let chain: unknown = { code: '23505' };
    for (let i = 0; i < 8; i += 1) {
      chain = new Error(`layer-${i}`, { cause: chain });
    }
    expect(isUniqueViolationError(chain)).toBe(true);

    // Depth 9 exceeds bounded depth of 8 and returns false safely.
    const tooDeep = new Error('layer-9', { cause: chain });
    expect(isUniqueViolationError(tooDeep)).toBe(false);
  });

  it('handles circular cause references without infinite recursion', () => {
    const selfRef: { code?: string; cause?: unknown } = { code: '23503' };
    selfRef.cause = selfRef;
    expect(isUniqueViolationError(selfRef)).toBe(false);

    const a: { cause?: unknown } = {};
    const b: { cause?: unknown } = { cause: a };
    a.cause = b;
    expect(isUniqueViolationError(a)).toBe(false);
  });

  it('returns false for non-23505 codes and non-object values', () => {
    expect(isUniqueViolationError(null)).toBe(false);
    expect(isUniqueViolationError(undefined)).toBe(false);
    expect(isUniqueViolationError('23505')).toBe(false);
    expect(isUniqueViolationError(23505)).toBe(false);
    expect(isUniqueViolationError({ code: 23505 })).toBe(false);
    expect(isUniqueViolationError({ code: '23503' })).toBe(false);
    expect(isUniqueViolationError(new Error('other', { cause: { code: '40001' } }))).toBe(false);
  });
});

describe('clampSecond (#10714)', () => {
  it('clamps negative, non-finite, fractional, and out-of-range values to safe non-negative integers', () => {
    expect(clampSecond(0)).toBe(0);
    expect(Object.is(clampSecond(-0), 0)).toBe(true);
    expect(clampSecond(12.9)).toBe(12);
    expect(clampSecond(45)).toBe(45);
    expect(clampSecond(-0.1)).toBe(0);
    expect(clampSecond(-99.5)).toBe(0);
    expect(clampSecond(Number.NaN)).toBe(0);
    expect(clampSecond(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampSecond(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampSecond(Number.MAX_VALUE)).toBe(Number.MAX_SAFE_INTEGER);
    expect(clampSecond(undefined as unknown as number)).toBe(0);
    expect(clampSecond(null as unknown as number)).toBe(0);
  });
});

describe('strict weak-ordering comparators (#10714)', () => {
  it('compareTrackerMeetings is reflexive, antisymmetric, and transitive', () => {
    const items = [
      { meetingId: MEETING_2, count: 5 },
      { meetingId: MEETING_1, count: 5 },
      { meetingId: MEETING_1, count: 2 },
      { meetingId: MEETING_2, count: Number.NaN },
      { meetingId: MEETING_1, count: Number.POSITIVE_INFINITY },
    ];

    for (const x of items) {
      expect(compareTrackerMeetings(x, x)).toBe(0);
    }

    for (const a of items) {
      for (const b of items) {
        const ab = Math.sign(compareTrackerMeetings(a, b));
        const ba = Math.sign(compareTrackerMeetings(b, a));
        expect(ab).toBe(ba === 0 ? 0 : -ba);
      }
    }

    for (const a of items) {
      for (const b of items) {
        for (const c of items) {
          if (compareTrackerMeetings(a, b) <= 0 && compareTrackerMeetings(b, c) <= 0) {
            expect(compareTrackerMeetings(a, c)).toBeLessThanOrEqual(0);
          }
        }
      }
    }

    expect(compareTrackerMeetings({ meetingId: MEETING_1, count: 5 }, { meetingId: MEETING_2, count: 5 })).toBe(-1);
    expect(compareTrackerMeetings({ meetingId: MEETING_2, count: 8 }, { meetingId: MEETING_1, count: 5 })).toBe(-1);
  });

  it('compareTrackerTerms is reflexive, antisymmetric, normalizes Vietnamese NFC, and breaks ties by id', () => {
    const nfcTerm = 'gi\u00e1';
    const nfdTerm = 'Gia\u0301';
    const items = [
      { id: TERM_2, term: nfcTerm, count: 4 },
      { id: TERM_1, term: nfdTerm, count: 4 },
      { id: TERM_3, term: 'hợp đồng', count: 4 },
      { id: TERM_1, term: 'đối thủ', count: 7 },
      { id: TERM_2, term: 'báo giá', count: Number.NaN },
    ];

    for (const x of items) {
      expect(compareTrackerTerms(x, x)).toBe(0);
    }

    for (const a of items) {
      for (const b of items) {
        const ab = Math.sign(compareTrackerTerms(a, b));
        const ba = Math.sign(compareTrackerTerms(b, a));
        expect(ab).toBe(ba === 0 ? 0 : -ba);
      }
    }

    for (const a of items) {
      for (const b of items) {
        for (const c of items) {
          if (compareTrackerTerms(a, b) <= 0 && compareTrackerTerms(b, c) <= 0) {
            expect(compareTrackerTerms(a, c)).toBeLessThanOrEqual(0);
          }
        }
      }
    }

    // Equal count + NFC-equivalent Vietnamese terms ('giá' vs NFD 'Gia\u0301') fall through deterministically to id.
    const sortedTie = [
      { id: TERM_2, term: nfcTerm, count: 4 },
      { id: TERM_1, term: nfdTerm, count: 4 },
    ].sort(compareTrackerTerms);
    expect(sortedTie.map((t) => t.id)).toEqual([TERM_1, TERM_2]);
  });
});

describe('collectMeetingTrackerHits (#10714)', () => {
  it('clamps negative/non-finite/fractional seconds, skips non-string text, and deduplicates non-adjacent timestamps', () => {
    const hits = collectMeetingTrackerHits(
      [{ id: TERM_1, term: 'giá' }],
      [
        { second: -10, text: 'Giá đầu buổi' },
        { second: 15.9, text: 'Giá giữa buổi' },
        { second: Number.NaN, text: 'Giá lỗi NaN' },
        { second: 30, text: null },
        { second: 35, text: 12345 },
        { second: 15.1, text: 'Giá lặp lại ở giây 15 không liền kề' },
        { second: Number.POSITIVE_INFINITY, text: 'Giá lỗi Infinity' },
        { second: 42.7, text: 'Giá cuối buổi' },
      ],
    );

    expect(hits).toEqual([
      {
        id: TERM_1,
        term: 'giá',
        count: 6,
        seconds: [0, 15, 42],
        more: false,
      },
    ]);
  });

  it('enforces TRACKER_SECONDS_MAX and exact more flag even with non-adjacent duplicates', () => {
    const exactCapRows = Array.from({ length: TRACKER_SECONDS_MAX }, (_, idx) => ({
      second: idx * 5,
      text: 'Ký hợp đồng ngay',
    }));
    // Add non-adjacent repeats of already-seen seconds: distinct count stays exactly TRACKER_SECONDS_MAX.
    exactCapRows.push({ second: 0, text: 'hợp đồng lần 2' }, { second: 15, text: 'hợp đồng lần 3' });

    const atCap = collectMeetingTrackerHits([{ id: TERM_1, term: 'hợp đồng' }], exactCapRows);
    expect(atCap).toHaveLength(1);
    expect(atCap[0]?.count).toBe(TRACKER_SECONDS_MAX + 2);
    expect(atCap[0]?.seconds).toHaveLength(TRACKER_SECONDS_MAX);
    expect(atCap[0]?.more).toBe(false);

    // One more distinct second flips `more` to true while keeping seconds length capped.
    const overCap = collectMeetingTrackerHits(
      [{ id: TERM_1, term: 'hợp đồng' }],
      [...exactCapRows, { second: 999, text: 'hợp đồng cuối' }],
    );
    expect(overCap).toHaveLength(1);
    expect(overCap[0]?.count).toBe(TRACKER_SECONDS_MAX + 3);
    expect(overCap[0]?.seconds).toHaveLength(TRACKER_SECONDS_MAX);
    expect(overCap[0]?.seconds[0]).toBe(0);
    expect(overCap[0]?.seconds[TRACKER_SECONDS_MAX - 1]).toBe((TRACKER_SECONDS_MAX - 1) * 5);
    expect(overCap[0]?.more).toBe(true);
  });
});

describe('rankWeeklyTrackerHits (#10714)', () => {
  it('enforces TRACKER_WEEK_LISTED_MAX, exact moreMeetings, and deterministic Vietnamese NFC tie-breaking', () => {
    const totalMeetings = TRACKER_WEEK_LISTED_MAX + 3;
    const meetings = Array.from({ length: totalMeetings }, (_, idx) => ({
      id: `00000000-0000-7000-8000-${String(1000 + totalMeetings - idx).padStart(12, '0')}`,
      title: `Cuộc họp ${idx + 1}`,
    }));
    // Every meeting mentions 'giá' once, so all tie on count=1 and must sort ascending by meetingId.
    const segments = [
      ...meetings.map((m) => ({ meeting_id: m.id, text: 'Báo giá khách hàng' })),
      { meeting_id: meetings[0]!.id, text: null },
      { meeting_id: meetings[0]!.id, text: 42 },
    ];

    const ranked = rankWeeklyTrackerHits(
      [
        { id: TERM_2, term: 'gi\u00e1' },
        { id: TERM_1, term: 'Gia\u0301' },
      ],
      meetings,
      segments,
    );

    expect(ranked).toHaveLength(2);
    // NFC-equivalent terms with identical total count sort deterministically by id ascending.
    expect(ranked.map((r) => r.id)).toEqual([TERM_1, TERM_2]);
    for (const termEntry of ranked) {
      expect(termEntry.count).toBe(totalMeetings);
      expect(termEntry.meetings).toHaveLength(TRACKER_WEEK_LISTED_MAX);
      expect(termEntry.moreMeetings).toBe(3);
      const ids = termEntry.meetings.map((m) => m.meetingId);
      expect(ids).toEqual([...ids].sort());
    }

    // At exactly TRACKER_WEEK_LISTED_MAX meetings, moreMeetings is 0.
    const exactMeetings = meetings.slice(0, TRACKER_WEEK_LISTED_MAX);
    const exactRanked = rankWeeklyTrackerHits(
      [{ id: TERM_1, term: 'giá' }],
      exactMeetings,
      exactMeetings.map((m) => ({ meeting_id: m.id, text: 'giá tốt' })),
    );
    expect(exactRanked[0]?.meetings).toHaveLength(TRACKER_WEEK_LISTED_MAX);
    expect(exactRanked[0]?.moreMeetings).toBe(0);
  });
});

describe('trackerAdd and trackerRemove locking, error unwrapping, and audit redaction (#10714)', () => {
  it('trackerAdd locks tenant_member FOR KEY SHARE before acquiring the per-org advisory lock and redacts term from audit', async () => {
    const h = createHarness({ memberRole: 'admin', termCount: 3, insertedTermId: TERM_1 });
    const secretTerm = 'Đối thủ Bí Mật';
    const out = await trackerAdd.handler(h.cmdCtx, { term: secretTerm });

    expect(out).toEqual({ termId: TERM_1 });
    expect(h.queries.length).toBeGreaterThanOrEqual(4);
    expect(h.queries[0]!.sql.toLowerCase()).toContain('from "ludy_kernel"."tenant_member"');
    expect(h.queries[0]!.sql.toLowerCase()).toContain('for key share');
    expect(h.queries[1]!.sql).toContain('pg_advisory_xact_lock');
    expect(h.queries[1]!.parameters).toContain(`ludy.meetings.tracker:${ORG_ID}`);
    expect(h.queries[2]!.sql.toLowerCase()).toContain('from "ludy_meetings"."tracker_term"');
    expect(h.queries[3]!.sql.toLowerCase()).toContain('insert into "ludy_meetings"."tracker_term"');

    // Audit holds termId and termCount only, never raw term text.
    expect(h.audits).toEqual([{ termId: TERM_1, termCount: 4 }]);
    expect(JSON.stringify(h.audits)).not.toContain(secretTerm);
  });

  it('trackerRemove locks tenant_member FOR KEY SHARE then acquires the same per-org advisory lock before deleting', async () => {
    const h = createHarness({ memberRole: 'owner', deletedTermId: TERM_2, remainingCount: 2 });
    const out = await trackerRemove.handler(h.cmdCtx, { termId: TERM_2 });

    expect(out).toEqual({ termId: TERM_2 });
    expect(h.queries.length).toBeGreaterThanOrEqual(4);
    expect(h.queries[0]!.sql.toLowerCase()).toContain('from "ludy_kernel"."tenant_member"');
    expect(h.queries[0]!.sql.toLowerCase()).toContain('for key share');
    expect(h.queries[1]!.sql).toContain('pg_advisory_xact_lock');
    expect(h.queries[1]!.parameters).toContain(`ludy.meetings.tracker:${ORG_ID}`);
    expect(h.queries[2]!.sql.toLowerCase()).toContain('delete from "ludy_meetings"."tracker_term"');
    expect(h.queries[3]!.sql.toLowerCase()).toContain('from "ludy_meetings"."tracker_term"');
    expect(h.audits).toEqual([{ termId: TERM_2, termCount: 2 }]);
  });

  it('rejects demoted or removed callers with 403 FORBIDDEN before acquiring the org advisory lock', async () => {
    const demotedAdd = createHarness({ memberRole: 'member' });
    await expect(trackerAdd.handler(demotedAdd.cmdCtx, { term: 'giá' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(demotedAdd.queries).toHaveLength(1);
    expect(demotedAdd.queries[0]!.sql.toLowerCase()).toContain('for key share');

    const removedDel = createHarness({ memberRole: null });
    await expect(trackerRemove.handler(removedDel.cmdCtx, { termId: TERM_1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(removedDel.queries).toHaveLength(1);
    expect(removedDel.queries[0]!.sql.toLowerCase()).toContain('for key share');
  });

  it('maps direct and cause-wrapped Postgres 23505 errors to TRACKER_TERM_TAKEN (409) and rethrows other errors unchanged', async () => {
    const direct = createHarness({ memberRole: 'owner', termCount: 1, insertError: { code: '23505' } });
    await expect(trackerAdd.handler(direct.cmdCtx, { term: 'giá' })).rejects.toMatchObject({
      code: 'TRACKER_TERM_TAKEN',
      status: 409,
    });

    const wrapped = createHarness({
      memberRole: 'admin',
      termCount: 1,
      insertError: new Error('kysely wrap', { cause: Object.assign(new Error('pg dup'), { code: '23505' }) }),
    });
    await expect(trackerAdd.handler(wrapped.cmdCtx, { term: 'giá' })).rejects.toMatchObject({
      code: 'TRACKER_TERM_TAKEN',
      status: 409,
    });

    const otherErr = Object.assign(new Error('serialization failure'), { code: '40001' });
    const passthrough = createHarness({ memberRole: 'owner', termCount: 1, insertError: otherErr });
    await expect(trackerAdd.handler(passthrough.cmdCtx, { term: 'giá' })).rejects.toBe(otherErr);
  });

  it('enforces TRACKER_TERMS_MAX (422) and TRACKER_TERM_NOT_FOUND (404)', async () => {
    const atMax = createHarness({ memberRole: 'owner', termCount: TRACKER_TERMS_MAX });
    await expect(trackerAdd.handler(atMax.cmdCtx, { term: 'giá mới' })).rejects.toMatchObject({
      code: 'TRACKER_MAX',
      status: 422,
    });

    const missing = createHarness({ memberRole: 'admin', deletedTermId: null });
    await expect(trackerRemove.handler(missing.cmdCtx, { termId: TERM_1 })).rejects.toBeInstanceOf(DomainError);
    await expect(trackerRemove.handler(missing.cmdCtx, { termId: TERM_1 })).rejects.toMatchObject({
      code: 'TRACKER_TERM_NOT_FOUND',
      status: 404,
    });
  });

  it('trackerHits and trackerWeek handlers succeed against dirty timestamps and NFC tie-breaks through full schema parsing', async () => {
    const hitsHarness = createHarness({
      meetingRow: { id: MEETING_1, recorder_user_id: USER_ID, text_day: null },
      terms: [{ id: TERM_1, term: 'giá' }],
      hitSegments: [
        { second: -5, text: 'Giá khởi điểm' },
        { second: 20, text: 'Giá ưu đãi' },
        { second: -2, text: 'Giá giảm tiếp' },
        { second: Number.NaN, text: 'Giá NaN' },
      ],
    });
    const hitOut = await trackerHits.handler(hitsHarness.queryCtx, { meetingId: MEETING_1 });
    expect(hitOut).toEqual({
      meetingId: MEETING_1,
      tracked: 1,
      hits: [{ id: TERM_1, term: 'giá', count: 4, seconds: [0, 20], more: false }],
    });

    const weekHarness = createHarness({
      terms: [
        { id: TERM_2, term: 'gi\u00e1' },
        { id: TERM_1, term: 'Gia\u0301' },
      ],
      weekMeetings: [
        { id: MEETING_2, title: 'Họp B', recorder_user_id: USER_ID },
        { id: MEETING_1, title: 'Họp A', recorder_user_id: USER_ID },
      ],
      weekSegments: [
        { meeting_id: MEETING_2, text: 'giá tốt' },
        { meeting_id: MEETING_1, text: 'giá cao' },
      ],
    });
    const weekOut = await trackerWeek.handler(weekHarness.queryCtx, { weeksBack: 0 });
    expect(weekOut.tracked).toBe(2);
    expect(weekOut.meetings).toBe(2);
    expect(weekOut.cut).toBe(false);
    expect(weekOut.terms.map((t) => t.id)).toEqual([TERM_1, TERM_2]);
    expect(weekOut.terms[0]?.meetings.map((m) => m.meetingId)).toEqual([MEETING_1, MEETING_2]);
  });
});
