// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for summary-run.ts, label-suggest.ts, and place.ts (#11210):
//   1. Deterministic clockNow(ctx) retention boundaries across all 6 handlers (23:59:59+07:00 vs 00:00:00+07:00)
//   2. Post-lock FOR NO KEY UPDATE verification (zero FOR SHARE), 0-row RLS unlocked re-read 403 vs 404 disambiguation,
//      and post-lock retention expiry 404 across summaryStart, draftReview, labelSuggestStart, and meetingSetPlace
//   3. Bounded ordered draftReview query (.orderBy('id').limit(TRANSCRIPT_SEGMENTS_MAX)), fail-closed >5000 unread
//      segments (422 TRANSCRIPT_TOO_LONG), 0-id short-circuit (zero RPC calls, count: 0 audit), and sequential 500-ID batching
//   4. Vietnamese NFD-to-NFC place normalization before MEETING_PLACE_MAX (200/201 code points)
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import { MEETING_LABELS_MAX, MEETING_PLACE_MAX, TRANSCRIPT_SEGMENTS_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { labelSuggestStart, labelSuggestStatus } from '../src/label-suggest.ts';
import { meetingSetPlace } from '../src/place.ts';
import { DRAFT_REVIEW_BATCH, draftReview, setSummaryEnabled, summaryStart, summaryStatus } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const RUN_ID = '00000000-0000-7000-8000-000000000301';
const DRAFT_ID = '00000000-0000-7000-8000-000000000401';

// 2026-12-21T00:00:00+07:00 = 2026-12-20T17:00:00.000Z
const BEFORE_MIDNIGHT = new Date('2026-12-20T16:59:59.000Z');
const AT_MIDNIGHT = new Date('2026-12-20T17:00:00.000Z');

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
  updated_at_iso?: string;
}

interface MockDbState {
  preMeetingRow?: MockMeetingRow | null;
  lockedMeetingRow?: MockMeetingRow | null;
  postLockMeetingRow?: MockMeetingRow | null;
  hasTranscriptSegment?: boolean;
  draftLineState?: { draft: number; unread: number; key: string | null };
  taintedSegmentIds?: string[];
  labelsCount?: number;
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
}

interface CapturedSql {
  sql: string;
  parameters: readonly unknown[];
}

function defaultMeeting(overrides: Partial<MockMeetingRow> = {}): MockMeetingRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    text_day: '2026-12-21',
    updated_at_iso: '2026-12-20T10:00:00.123456Z',
    ...overrides,
  };
}

function makeUuid(index: number): string {
  return `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`;
}

function createMockTrx(state: MockDbState) {
  const executed: CapturedSql[] = [];
  const draftReviewBatches: string[][] = [];
  let unlockedMeetingReads = 0;
  let inFlight = 0;
  let maxConcurrent = 0;

  const conn: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        const text = compiled.sql;
        executed.push({ sql: text, parameters: compiled.parameters });

        if (text.includes('pg_advisory_xact_lock')) {
          return { rows: [] as R[] };
        }

        if (text.includes('from "ludy_meetings"."meeting"') && text.includes('for no key update')) {
          const row = state.lockedMeetingRow !== undefined ? state.lockedMeetingRow : defaultMeeting();
          return { rows: (row ? [row] : []) as R[] };
        }

        if (text.includes('from "ludy_meetings"."meeting"') && !text.includes('for ')) {
          unlockedMeetingReads += 1;
          const row =
            unlockedMeetingReads === 1
              ? state.preMeetingRow !== undefined
                ? state.preMeetingRow
                : defaultMeeting()
              : state.postLockMeetingRow !== undefined
                ? state.postLockMeetingRow
                : null;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (text.includes('update "ludy_meetings"."meeting"') || text.includes('UPDATE ludy_meetings.meeting')) {
          return { rows: [] as R[] };
        }

        if (text.includes('ludy_meetings.draft_review(')) {
          const batch = (compiled.parameters[2] as string[]) ?? [];
          draftReviewBatches.push([...batch]);
          return { rows: [{ n: batch.length }] as R[] };
        }

        if (text.includes('string_agg(id::text')) {
          const ds = state.draftLineState ?? { draft: 0, unread: 0, key: null };
          return {
            rows: [{ draft: String(ds.draft), unread: String(ds.unread), key: ds.key }] as R[],
          };
        }

        if (text.includes('from "ludy_meetings"."transcript_segment"')) {
          if (text.includes('"tainted" =')) {
            const ids = state.taintedSegmentIds ?? [];
            return { rows: ids.map((id) => ({ id })) as R[] };
          }
          const has = state.hasTranscriptSegment !== false;
          return { rows: (has ? [{ id: makeUuid(1) }] : []) as R[] };
        }

        if (text.includes('from "ludy_meetings"."meeting_label"')) {
          const count = state.labelsCount ?? 0;
          return { rows: Array.from({ length: count }, (_, i) => ({ id: makeUuid(i + 1) })) as R[] };
        }

        if (text.includes('ctx_vy_use()')) {
          return { rows: [{ ok: state.vyUse !== false }] as R[] };
        }
        if (text.includes('global_kill_switch_on')) {
          return { rows: [{ stopped: state.killSwitch === true }] as R[] };
        }
        if (text.includes('ai_budget_exhausted')) {
          return { rows: [{ spent: state.budgetExhausted === true }] as R[] };
        }

        return { rows: [] as R[] };
      } finally {
        inFlight -= 1;
      }
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      yield* [] as QueryResult<R>[];
    },
  };

  class MockDriver extends DummyDriver implements Driver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return conn;
    }
  }

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new MockDriver(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  return {
    trx: db as unknown as Transaction<Database>,
    executed,
    draftReviewBatches,
    getMaxConcurrent: () => maxConcurrent,
  };
}

function makeCommandCtx(
  trx: Transaction<Database>,
  opts: {
    userId?: string;
    now?: Date;
    transcribeLive?: boolean;
  } = {},
) {
  const audits: Array<Record<string, unknown>> = [];
  const runs: Array<{ name: string; input: unknown }> = [];
  const ctx = {
    trx,
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const },
    commandId: '00000000-0000-7000-8000-000000009999',
    now: opts.now ?? BEFORE_MIDNIGHT,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
    emit: async () => '00000000-0000-7000-8000-000000009998',
    query: async (name: string) => {
      if (name === 'kernel.member_vy.run.live') {
        return { status: 'ok' as const, value: { live: opts.transcribeLive === true } };
      }
      return { status: 'ok' as const, value: null };
    },
    run: async (name: string, input: unknown) => {
      runs.push({ name, input });
      return { runId: RUN_ID };
    },
  } as unknown as CommandContext;

  return { ctx, audits, runs };
}

function makeQueryCtx(trx: Transaction<Database>, opts: { userId?: string; now?: Date } = {}) {
  return {
    trx,
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const },
    now: opts.now ?? BEFORE_MIDNIGHT,
    query: async () => ({ status: 'ok' as const, value: null }),
  } as unknown as QueryContext;
}

async function expectDomainError(promise: Promise<unknown>, code: string, status: number): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Expected DomainError ${code} (${status})`);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    expect((error as DomainError).status).toBe(status);
  }
}

describe('summary-run, label-suggest, and place hardening (#11210)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setSummaryEnabled(false);
  });

  it('enforces deterministic ctx.now at Vietnam midnight across all six handlers', async () => {
    // 23:59:59+07:00 before 2026-12-21 -> all 6 succeed.
    {
      const m = createMockTrx({ preMeetingRow: defaultMeeting(), lockedMeetingRow: defaultMeeting() });
      const { ctx, runs } = makeCommandCtx(m.trx, { now: BEFORE_MIDNIGHT });
      expect(await summaryStart.handler(ctx, { meetingId: MEETING_ID })).toEqual({
        meetingId: MEETING_ID,
        runId: RUN_ID,
      });
      expect(runs).toHaveLength(1);
      expect(m.executed.some((q) => q.sql.toLowerCase().includes('for share'))).toBe(false);
      expect(m.executed.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(true);
    }
    {
      const m = createMockTrx({ preMeetingRow: defaultMeeting() });
      expect(await summaryStatus.handler(makeQueryCtx(m.trx, { now: BEFORE_MIDNIGHT }), { meetingId: MEETING_ID })).toEqual({
        meetingId: MEETING_ID,
        enabled: true,
        reason: null,
        state: 'none',
        runId: null,
        errorCode: null,
        copied: false,
      });
    }
    {
      const m = createMockTrx({ preMeetingRow: defaultMeeting(), lockedMeetingRow: defaultMeeting() });
      const { ctx } = makeCommandCtx(m.trx, { now: BEFORE_MIDNIGHT });
      expect(
        await draftReview.handler(ctx, { meetingId: MEETING_ID, confirmed: true, ids: [DRAFT_ID] }),
      ).toEqual({ meetingId: MEETING_ID, cleared: 1 });
      expect(m.executed.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(true);
    }
    {
      const m = createMockTrx({ preMeetingRow: defaultMeeting(), lockedMeetingRow: defaultMeeting(), labelsCount: 4 });
      const { ctx, runs } = makeCommandCtx(m.trx, { now: BEFORE_MIDNIGHT });
      expect(await labelSuggestStart.handler(ctx, { meetingId: MEETING_ID })).toEqual({
        meetingId: MEETING_ID,
        runId: RUN_ID,
      });
      expect(runs).toHaveLength(1);
      expect(m.executed.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(true);
    }
    {
      const m = createMockTrx({ preMeetingRow: defaultMeeting() });
      expect(
        await labelSuggestStatus.handler(makeQueryCtx(m.trx, { now: BEFORE_MIDNIGHT }), { meetingId: MEETING_ID }),
      ).toEqual({ meetingId: MEETING_ID, enabled: true, reason: null });
    }
    {
      const m = createMockTrx({ preMeetingRow: defaultMeeting(), lockedMeetingRow: defaultMeeting() });
      const { ctx } = makeCommandCtx(m.trx, { now: BEFORE_MIDNIGHT });
      expect(await meetingSetPlace.handler(ctx, { meetingId: MEETING_ID, place: 'Phòng A' })).toEqual({
        meetingId: MEETING_ID,
        place: 'Phòng A',
      });
    }

    // 00:00:00+07:00 on 2026-12-21 -> all 6 throw 404 MEETING_NOT_FOUND.
    await expectDomainError(
      summaryStart.handler(makeCommandCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }).ctx, { meetingId: MEETING_ID }),
      'MEETING_NOT_FOUND',
      404,
    );
    await expectDomainError(
      summaryStatus.handler(makeQueryCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }), { meetingId: MEETING_ID }),
      'MEETING_NOT_FOUND',
      404,
    );
    await expectDomainError(
      draftReview.handler(makeCommandCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }).ctx, {
        meetingId: MEETING_ID,
        confirmed: true,
        ids: [DRAFT_ID],
      }),
      'MEETING_NOT_FOUND',
      404,
    );
    await expectDomainError(
      labelSuggestStart.handler(makeCommandCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }).ctx, {
        meetingId: MEETING_ID,
      }),
      'MEETING_NOT_FOUND',
      404,
    );
    await expectDomainError(
      labelSuggestStatus.handler(makeQueryCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }), { meetingId: MEETING_ID }),
      'MEETING_NOT_FOUND',
      404,
    );
    await expectDomainError(
      meetingSetPlace.handler(makeCommandCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }).ctx, {
        meetingId: MEETING_ID,
        place: 'Phòng A',
      }),
      'MEETING_NOT_FOUND',
      404,
    );
  });

  it('re-checks post-lock expiry (404) and disambiguates 0-row FOR NO KEY UPDATE into 403 vs 404 across all four write commands', async () => {
    const runners: Array<{ label: string; invoke: (state: MockDbState) => Promise<unknown> }> = [
      {
        label: 'summaryStart',
        invoke: (state) => {
          const m = createMockTrx(state);
          const { ctx } = makeCommandCtx(m.trx, { now: BEFORE_MIDNIGHT });
          return summaryStart.handler(ctx, { meetingId: MEETING_ID });
        },
      },
      {
        label: 'draftReview',
        invoke: (state) => {
          const m = createMockTrx(state);
          const { ctx } = makeCommandCtx(m.trx, { now: BEFORE_MIDNIGHT });
          return draftReview.handler(ctx, { meetingId: MEETING_ID, confirmed: true, ids: [DRAFT_ID] });
        },
      },
      {
        label: 'labelSuggestStart',
        invoke: (state) => {
          const m = createMockTrx(state);
          const { ctx } = makeCommandCtx(m.trx, { now: BEFORE_MIDNIGHT });
          return labelSuggestStart.handler(ctx, { meetingId: MEETING_ID });
        },
      },
      {
        label: 'meetingSetPlace',
        invoke: (state) => {
          const m = createMockTrx(state);
          const { ctx } = makeCommandCtx(m.trx, { now: BEFORE_MIDNIGHT });
          return meetingSetPlace.handler(ctx, { meetingId: MEETING_ID, place: 'Phòng mới' });
        },
      },
    ];

    for (const r of runners) {
      // Post-lock row expired on Vietnam day 2026-12-20 -> 404 MEETING_NOT_FOUND.
      await expectDomainError(
        r.invoke({
          preMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
          lockedMeetingRow: defaultMeeting({ text_day: '2026-12-20' }),
        }),
        'MEETING_NOT_FOUND',
        404,
      );

      // 0-row FOR NO KEY UPDATE + unlocked re-read sees different recorder on readable unexpired meeting -> 403 FORBIDDEN.
      await expectDomainError(
        r.invoke({
          preMeetingRow: defaultMeeting(),
          lockedMeetingRow: null,
          postLockMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
        }),
        'FORBIDDEN',
        403,
      );

      // 0-row FOR NO KEY UPDATE + unlocked re-read sees expired meeting -> 404 MEETING_NOT_FOUND.
      await expectDomainError(
        r.invoke({
          preMeetingRow: defaultMeeting(),
          lockedMeetingRow: null,
          postLockMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID, text_day: '2026-12-20' }),
        }),
        'MEETING_NOT_FOUND',
        404,
      );

      // 0-row FOR NO KEY UPDATE + unlocked re-read sees deleted/unreadable meeting -> 404 MEETING_NOT_FOUND.
      await expectDomainError(
        r.invoke({
          preMeetingRow: defaultMeeting(),
          lockedMeetingRow: null,
          postLockMeetingRow: null,
        }),
        'MEETING_NOT_FOUND',
        404,
      );
    }
  });

  it('bounds draftReview segment reads, fails closed above TRANSCRIPT_SEGMENTS_MAX, short-circuits empty ids, and batches sequentially by 500', async () => {
    // 1. Fail closed when draftState.unread > TRANSCRIPT_SEGMENTS_MAX (5001) without scanning segments or calling draft_review.
    {
      const key = 'a'.repeat(32);
      const m = createMockTrx({
        draftLineState: { draft: TRANSCRIPT_SEGMENTS_MAX + 1, unread: TRANSCRIPT_SEGMENTS_MAX + 1, key },
      });
      const { ctx } = makeCommandCtx(m.trx);
      await expectDomainError(
        draftReview.handler(ctx, { meetingId: MEETING_ID, confirmed: true, ids: [], transcript: key }),
        'TRANSCRIPT_TOO_LONG',
        422,
      );
      expect(m.draftReviewBatches).toEqual([]);
      expect(m.executed.some((q) => q.sql.includes('"tainted" ='))).toBe(false);
    }

    // 2. Short-circuit with cleared = 0 and zero draft_review RPC calls when ids resolves to empty (preserving audit row).
    {
      const key = 'b'.repeat(32);
      const m = createMockTrx({
        draftLineState: { draft: 1, unread: 1, key },
        taintedSegmentIds: [],
      });
      const { ctx, audits } = makeCommandCtx(m.trx);
      expect(
        await draftReview.handler(ctx, { meetingId: MEETING_ID, confirmed: true, ids: [], transcript: key }),
      ).toEqual({ meetingId: MEETING_ID, cleared: 0 });
      expect(m.draftReviewBatches).toEqual([]);
      expect(audits).toEqual([{ meetingId: MEETING_ID, count: 0 }]);
    }

    // 3. Deterministic orderBy('id') + limit(TRANSCRIPT_SEGMENTS_MAX) and sequential 500-ID batching with dedup.
    {
      const key = 'c'.repeat(32);
      const segmentIds = Array.from({ length: 1200 }, (_, i) => makeUuid(i + 1));
      const m = createMockTrx({
        draftLineState: { draft: 1200, unread: 1200, key },
        taintedSegmentIds: segmentIds,
      });
      const { ctx, audits } = makeCommandCtx(m.trx);
      // Include one uppercase duplicate of segmentIds[0] plus one extra unique id -> 1201 unique ids -> 500 + 500 + 201.
      const res = await draftReview.handler(ctx, {
        meetingId: MEETING_ID,
        confirmed: true,
        ids: [segmentIds[0]!.toUpperCase(), makeUuid(9999)],
        transcript: key,
      });
      expect(res).toEqual({ meetingId: MEETING_ID, cleared: 1201 });
      expect(m.draftReviewBatches.map((b) => b.length)).toEqual([DRAFT_REVIEW_BATCH, DRAFT_REVIEW_BATCH, 201]);
      expect(m.getMaxConcurrent()).toBe(1);
      expect(audits).toEqual([{ meetingId: MEETING_ID, count: 1201 }]);

      const segQuery = m.executed.find(
        (q) => q.sql.includes('from "ludy_meetings"."transcript_segment"') && q.sql.includes('"tainted" ='),
      );
      expect(segQuery).toBeDefined();
      expect(segQuery?.sql.toLowerCase()).toContain('order by "id"');
      expect(segQuery?.sql.toLowerCase()).toContain('limit');
      expect(segQuery?.parameters).toContain(TRANSCRIPT_SEGMENTS_MAX);
    }
  });

  it('refuses labelSuggestStart with LABELS_FULL when 5 labels exist under lock and never calls run.start', async () => {
    const m = createMockTrx({ labelsCount: MEETING_LABELS_MAX });
    const { ctx, runs } = makeCommandCtx(m.trx);
    await expectDomainError(labelSuggestStart.handler(ctx, { meetingId: MEETING_ID }), 'LABELS_FULL', 422);
    expect(runs).toEqual([]);
    expect(m.executed.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(true);
  });

  it('normalizes Vietnamese NFD place strings to NFC before MEETING_PLACE_MAX checks', async () => {
    const nfdAtCap = 'e\u0302\u0323'.repeat(MEETING_PLACE_MAX);
    const nfcAtCap = 'ệ'.repeat(MEETING_PLACE_MAX);
    const m1 = createMockTrx({});
    const { ctx: ctx1, audits } = makeCommandCtx(m1.trx);
    expect(await meetingSetPlace.handler(ctx1, { meetingId: MEETING_ID, place: nfdAtCap })).toEqual({
      meetingId: MEETING_ID,
      place: nfcAtCap,
    });
    expect(audits).toEqual([{ meetingId: MEETING_ID }]);

    const nfdOverCap = 'e\u0302\u0323'.repeat(MEETING_PLACE_MAX + 1);
    const m2 = createMockTrx({});
    const { ctx: ctx2 } = makeCommandCtx(m2.trx);
    await expectDomainError(
      meetingSetPlace.handler(ctx2, { meetingId: MEETING_ID, place: nfdOverCap }),
      'MEETING_PLACE_TOO_LONG',
      422,
    );
  });
});
