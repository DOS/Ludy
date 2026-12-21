// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/ask.ts (#10915):
//   1. Deterministic clockNow(ctx) validation and Vietnam UTC+7 date/retention threading across linesOfMeeting, linesOfTarget, and askLines
//   2. SQL-level meeting deduplication (GROUP BY) before ASK_MEETINGS_MAX + 1 cap in linesOfTarget
//   3. Batched sequential ctx.trx reads (eliminating N+1 loop), deterministic segmentId tie-breakers, and safe held_at / start_seconds coercion
//   4. Fail-closed MCP actor rejection across askLines/askStatus/askStart, pre-lock vyReason gate, and per-(org, user) advisory lock serialization in askStart
//   5. Segment deduplication in pickLines and finite Date.parse window guards in askLines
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
import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import { ASK_LINES_MAX, ASK_MEETINGS_MAX, type MeetingSearchHit } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  ASK_FEATURE,
  ASK_START_LOCK_PREFIX,
  askLines,
  askStart,
  askStartLockKey,
  askStatus,
  assertAskVyAllowed,
  clockNow,
  isHitWithinWindow,
  linesOfMeeting,
  linesOfTarget,
  pickLines,
  safeIsoTimestamp,
  safeStartSeconds,
} from '../src/ask.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const PARTY_ID = '00000000-0000-7000-8000-000000000201';
const RUN_ID = '00000000-0000-7000-8000-000000000901';

const meetingId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const segmentId = (n: number): string => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface MockSegmentRow {
  segment_id: string;
  meeting_id: string;
  speaker_label: string;
  text: string;
  stage: string;
  start_seconds: string | number;
  title: string;
  held_at: string | Date;
}

interface MockDbState {
  linkedMeetingIds?: string[];
  draftMeetingIds?: string[];
  segments?: MockSegmentRow[];
  searchPasses?: string[][];
  searchHits?: MockSegmentRow[];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
}

function createHarness(
  state: MockDbState = {},
  opts: {
    actor?: QueryContext['actor'];
    now?: Date | undefined;
    omitNow?: boolean;
    orgId?: string;
    onRun?: (name: string, input: unknown) => Promise<unknown>;
    onAdvisoryLock?: () => void;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  let searchPassIndex = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        // Yield a microtask so any accidental Promise.all on the same trx surfaces immediately as maxInFlight > 1.
        await Promise.resolve();
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('pg_advisory_xact_lock')) {
          events.push('advisory_lock');
          opts.onAdvisoryLock?.();
          return { rows: [] as R[] };
        }

        if (lower.includes('ludy_kernel.ctx_vy_use')) {
          events.push('vy_use');
          return { rows: [{ ok: state.vyUse ?? true }] as R[] };
        }

        if (lower.includes('ludy_kernel.global_kill_switch_on')) {
          events.push('kill_switch');
          return { rows: [{ stopped: state.killSwitch ?? false }] as R[] };
        }

        if (lower.includes('ludy_kernel.ai_budget_exhausted')) {
          events.push('budget_check');
          return { rows: [{ spent: state.budgetExhausted ?? false }] as R[] };
        }

        if (lower.includes('ludy_meetings.search_segment_ids')) {
          events.push('search_segment_ids');
          const ids = state.searchPasses?.[searchPassIndex] ?? [];
          searchPassIndex += 1;
          return { rows: ids.map((id) => ({ id })) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_link"')) {
          events.push('linked_meetings');
          return { rows: (state.linkedMeetingIds ?? []).map((id) => ({ meeting_id: id })) as R[] };
        }

        if (lower.includes('select distinct "meeting_id" from "ludy_meetings"."transcript_segment"')) {
          events.push('batch_draft_stages');
          return { rows: (state.draftMeetingIds ?? []).map((id) => ({ meeting_id: id })) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment"') && !lower.includes('join')) {
          events.push('single_reading_stage');
          const askedMeetingId = compiled.parameters[1];
          const hasDraft = typeof askedMeetingId === 'string' && (state.draftMeetingIds ?? []).includes(askedMeetingId);
          return { rows: (hasDraft ? [{ id: segmentId(9999) }] : []) as R[] };
        }

        if (lower.includes('row_number() over')) {
          events.push('batch_segments');
          return { rows: (state.segments ?? []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment" as "s"')) {
          if (state.searchHits && lower.includes('"s"."id" in')) {
            events.push('search_read_hits');
            return { rows: state.searchHits as R[] };
          }
          events.push('single_meeting_segments');
          return { rows: (state.segments ?? []) as R[] };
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
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor: opts.actor ?? { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    role: 'member' as const,
    trx,
    audit: (detail: Record<string, unknown>) => {
      events.push('audit');
      audits.push(detail);
    },
    run: async (name: string, input: unknown) => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      if (opts.onRun) return opts.onRun(name, input);
      return { runId: RUN_ID };
    },
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-11-16T08:00:00.000Z');
  }

  return {
    trx,
    queries,
    events,
    audits,
    runCalls,
    getMaxInFlight: () => maxInFlight,
    ctx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

const makeHit = (n: number, m: number, text: string, over: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: meetingId(m),
  meetingTitle: `Hop ${m}`,
  heldAt: '2026-11-14T05:31:00.000Z',
  segmentId: segmentId(n),
  startSeconds: n,
  speakerLabel: 'Lan',
  text,
  stage: 'published',
  ...over,
});

const makeRow = (n: number, m: number, text: string, over: Partial<MockSegmentRow> = {}): MockSegmentRow => ({
  segment_id: segmentId(n),
  meeting_id: meetingId(m),
  speaker_label: 'Lan',
  text,
  stage: 'published',
  start_seconds: String(n),
  title: `Hop ${m}`,
  held_at: '2026-11-14T05:31:00.000Z',
  ...over,
});

afterEach(() => {
  setSummaryEnabled(true);
});

describe('ask.ts hardening (#10915)', () => {
  describe('1. deterministic clockNow(ctx) and Vietnam date/retention threading', () => {
    it('accepts finite Dates within [0001-01-01T00:00:00.000Z, 9999-12-31T16:59:59.999Z] and falls back otherwise', () => {
      const h = createHarness();
      const lower = new Date('0001-01-01T00:00:00.000Z');
      const upper = new Date('9999-12-31T16:59:59.999Z');
      const normal = new Date('2026-11-16T17:00:00.000Z');

      expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: lower })).toBe(lower);
      expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: upper })).toBe(upper);
      expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: normal })).toBe(normal);

      const beforeFallback = Date.now();
      const invalidCases: Array<Date | undefined> = [
        undefined,
        new Date(Number.NaN),
        new Date('0000-12-31T23:59:59.999Z'),
        new Date('9999-12-31T17:00:00.000Z'),
      ];
      for (const bad of invalidCases) {
        const resolved = clockNow({ trx: h.trx, orgId: ORG_ID, now: bad });
        expect(resolved).toBeInstanceOf(Date);
        expect(Number.isFinite(resolved.getTime())).toBe(true);
        expect(resolved.getTime()).toBeGreaterThanOrEqual(beforeFallback - 1000);
      }
      // QueryContext without `now` property falls back cleanly.
      const qCtx = createHarness({}, { omitNow: true }).queryCtx;
      expect(Number.isFinite(clockNow(qCtx).getTime())).toBe(true);
    });

    it('threads ctx.now across the Vietnam UTC+7 midnight boundary in linesOfMeeting', async () => {
      const beforeMidnight = new Date('2026-11-16T16:59:59.000Z'); // 2026-11-16 23:59:59 VN
      const afterMidnight = new Date('2026-11-16T17:00:00.000Z'); // 2026-11-17 00:00:00 VN

      const h1 = createHarness({ segments: [makeRow(1, 1, 'chiết khấu 10%')] }, { now: beforeMidnight });
      await askLines.handler(h1.queryCtx, { question: 'chiết khấu bao nhiêu?', meetingId: meetingId(1) });
      const segQuery1 = h1.queries.find((q) => q.sql.includes('text_retention_date'));
      expect(segQuery1?.parameters).toContain('2026-11-16');

      const h2 = createHarness({ segments: [makeRow(1, 1, 'chiết khấu 10%')] }, { now: afterMidnight });
      await askLines.handler(h2.queryCtx, { question: 'chiết khấu bao nhiêu?', meetingId: meetingId(1) });
      const segQuery2 = h2.queries.find((q) => q.sql.includes('text_retention_date'));
      expect(segQuery2?.parameters).toContain('2026-11-17');
    });

    it('uses one consistent Vietnam day snapshot for both window start and retention checks in linesOfTarget', async () => {
      // 2026-11-16T17:00:00Z is 2026-11-17 00:00:00 Vietnam time.
      // 30-day window starting 2026-11-17 goes back 29 days -> 2026-10-19 (UTC start 2026-10-18T17:00:00.000Z).
      const atVnMidnight = new Date('2026-11-16T17:00:00.000Z');
      const h = createHarness(
        {
          linkedMeetingIds: [meetingId(1)],
          segments: [makeRow(1, 1, 'chiết khấu 8%')],
        },
        { now: atVnMidnight },
      );

      await askLines.handler(h.queryCtx, {
        question: 'chiết khấu bao nhiêu?',
        target: { kind: 'party', targetId: PARTY_ID },
        window: 'days30',
      });

      const linkedQuery = h.queries.find((q) => q.sql.includes('"ludy_meetings"."meeting_link"'));
      const batchSegQuery = h.queries.find((q) => q.sql.toLowerCase().includes('row_number() over'));

      expect(linkedQuery?.parameters).toContain('2026-11-17');
      expect(linkedQuery?.parameters).toContain('2026-10-18T17:00:00.000Z');
      expect(batchSegQuery?.parameters).toContain('2026-11-17');
    });
  });

  describe('2. SQL-level meeting deduplication before ASK_MEETINGS_MAX + 1 cap', () => {
    it('applies GROUP BY on meeting columns before ORDER BY and LIMIT (ASK_MEETINGS_MAX + 1)', async () => {
      const ids = Array.from({ length: ASK_MEETINGS_MAX }, (_, i) => meetingId(i + 1));
      const h = createHarness({
        linkedMeetingIds: ids,
        segments: ids.map((id, i) => makeRow(i + 1, i + 1, 'chiết khấu 8%', { meeting_id: id })),
      });

      const res = await linesOfTarget(
        h.trx,
        ORG_ID,
        { kind: 'party', targetId: PARTY_ID },
        ['chiết', 'khấu'],
        'days30',
        new Date('2026-11-16T08:00:00.000Z'),
      );

      expect(res.cut).toBe(false);
      expect(res.lines).toHaveLength(ASK_MEETINGS_MAX);

      const linkedQuery = h.queries.find((q) => q.sql.includes('"ludy_meetings"."meeting_link"'));
      expect(linkedQuery).toBeDefined();
      const sqlLower = (linkedQuery?.sql ?? '').toLowerCase();
      const groupIdx = sqlLower.indexOf('group by "m"."id", "m"."started_at", "m"."created_at"');
      const orderIdx = sqlLower.indexOf('order by coalesce(m.started_at, m.created_at) desc');
      const limitIdx = sqlLower.indexOf('limit');
      expect(groupIdx).toBeGreaterThan(-1);
      expect(orderIdx).toBeGreaterThan(groupIdx);
      expect(limitIdx).toBeGreaterThan(orderIdx);
      expect(linkedQuery?.parameters.at(-1)).toBe(ASK_MEETINGS_MAX + 1);
    });

    it('sets cut=true when ASK_MEETINGS_MAX + 1 distinct meetings match and keeps only the newest ASK_MEETINGS_MAX', async () => {
      const nineIds = Array.from({ length: ASK_MEETINGS_MAX + 1 }, (_, i) => meetingId(i + 1));
      const h = createHarness({
        linkedMeetingIds: nineIds,
        segments: nineIds.map((id, i) => makeRow(i + 1, i + 1, 'chiết khấu 8%', { meeting_id: id })),
      });

      const res = await linesOfTarget(
        h.trx,
        ORG_ID,
        { kind: 'deal', targetId: PARTY_ID },
        ['chiết', 'khấu'],
        undefined,
        new Date('2026-11-16T08:00:00.000Z'),
      );

      expect(res.cut).toBe(true);
      expect(res.lines).toHaveLength(ASK_MEETINGS_MAX);
      expect(res.lines.map((l) => l.meetingId)).toEqual(nineIds.slice(0, ASK_MEETINGS_MAX));
      // Ninth meeting must not be requested in batched draft/segment queries.
      const batchSegQuery = h.queries.find((q) => q.sql.toLowerCase().includes('row_number() over'));
      expect(batchSegQuery?.parameters).not.toContain(nineIds[ASK_MEETINGS_MAX]);
    });

    it('still deduplicates duplicate meeting_id rows in JS without falsely setting cut=true', async () => {
      // Simulate duplicate meeting IDs totaling 10 rows but only 2 distinct meetings.
      const dupIds = [meetingId(1), meetingId(1), meetingId(1), meetingId(1), meetingId(1), meetingId(2), meetingId(2), meetingId(2), meetingId(2), meetingId(2)];
      const h = createHarness({
        linkedMeetingIds: dupIds,
        segments: [makeRow(1, 1, 'chiết khấu 8%'), makeRow(2, 2, 'chiết khấu 9%')],
      });

      const res = await linesOfTarget(h.trx, ORG_ID, { kind: 'party', targetId: PARTY_ID }, ['chiết'], undefined, new Date('2026-11-16T08:00:00.000Z'));
      expect(res.cut).toBe(false);
      expect(res.lines.map((l) => l.meetingId)).toEqual([meetingId(1), meetingId(2)]);
    });
  });

  describe('3. batched sequential ctx.trx reads, deterministic tie-breakers, and safe timestamp/number coercion', () => {
    it('batches 8 linked meetings into 2 sequential stage+segment reads (3 queries total) with zero concurrent trx calls', async () => {
      const ids = Array.from({ length: ASK_MEETINGS_MAX }, (_, i) => meetingId(i + 1));
      const draftMeetings = [meetingId(1), meetingId(3)];
      const h = createHarness({
        linkedMeetingIds: ids,
        draftMeetingIds: draftMeetings,
        segments: ids.map((id, i) =>
          makeRow(i + 1, i + 1, 'chiết khấu 8%', {
            meeting_id: id,
            stage: draftMeetings.includes(id) ? 'draft' : 'published',
          }),
        ),
      });

      const res = await linesOfTarget(h.trx, ORG_ID, { kind: 'party', targetId: PARTY_ID }, ['chiết'], undefined, new Date('2026-11-16T08:00:00.000Z'));

      expect(res.lines).toHaveLength(ASK_MEETINGS_MAX);
      expect(h.events).toEqual(['linked_meetings', 'batch_draft_stages', 'batch_segments']);
      expect(h.queries).toHaveLength(3);
      expect(h.getMaxInFlight()).toBe(1);

      const batchQuery = h.queries[2];
      const batchSql = (batchQuery?.sql ?? '').toLowerCase();
      expect(batchSql).toContain('pg_catalog.row_number() over (partition by s.meeting_id order by s.start_seconds, s.id)');
      expect(batchSql).toContain('"rn" <= $');
      expect(batchQuery?.parameters).toContain(4000);
      expect(batchQuery?.parameters).toContain('draft');
      expect(batchQuery?.parameters).toContain('published');
    });

    it('handles all-published, all-draft, and general (no-keyword) even spread across batched target meetings', async () => {
      const m1 = meetingId(1);
      const m2 = meetingId(2);
      const manySegments = [
        ...Array.from({ length: 30 }, (_, i) => makeRow(i + 1, 1, `dong a ${i}`, { stage: 'published' })),
        ...Array.from({ length: 30 }, (_, i) => makeRow(i + 101, 2, `dong b ${i}`, { stage: 'published' })),
      ];
      const hPub = createHarness({ linkedMeetingIds: [m1, m2], draftMeetingIds: [], segments: manySegments });
      const generalRes = await linesOfTarget(hPub.trx, ORG_ID, { kind: 'party', targetId: PARTY_ID }, [], undefined, new Date('2026-11-16T08:00:00.000Z'));
      expect(generalRes.lines).toHaveLength(ASK_LINES_MAX);
      expect(generalRes.lines.filter((l) => l.meetingId === m1)).toHaveLength(ASK_LINES_MAX / 2);
      expect(generalRes.lines.filter((l) => l.meetingId === m2)).toHaveLength(ASK_LINES_MAX / 2);
      expect(hPub.queries[2]?.parameters).toContain('published');
      expect(hPub.queries[2]?.parameters).not.toContain('draft');

      const hDraft = createHarness({
        linkedMeetingIds: [m1],
        draftMeetingIds: [m1],
        segments: [makeRow(1, 1, 'chiết khấu bản nháp', { stage: 'draft' })],
      });
      const draftRes = await linesOfTarget(hDraft.trx, ORG_ID, { kind: 'party', targetId: PARTY_ID }, ['chiết'], undefined, new Date('2026-11-16T08:00:00.000Z'));
      expect(draftRes.lines).toHaveLength(1);
      expect(draftRes.lines[0]?.stage).toBe('draft');
      expect(hDraft.queries[2]?.parameters).toContain('draft');
      expect(hDraft.queries[2]?.parameters).not.toContain('published');
    });

    it('breaks startSeconds ties deterministically by segmentId in linesOfMeeting and linesOfTarget', async () => {
      const segA = segmentId(1);
      const segB = segmentId(2);
      const segC = segmentId(3);
      // Supply rows in reverse segmentId order with identical start_seconds.
      const tiedRows = [
        makeRow(3, 1, 'chiết khấu c', { segment_id: segC, start_seconds: '42' }),
        makeRow(1, 1, 'chiết khấu a', { segment_id: segA, start_seconds: '42' }),
        makeRow(2, 1, 'chiết khấu b', { segment_id: segB, start_seconds: '42' }),
      ];

      const hSingle = createHarness({ segments: tiedRows });
      const single = await linesOfMeeting(hSingle.trx, ORG_ID, meetingId(1), ['chiết'], new Date('2026-11-16T08:00:00.000Z'));
      expect(single.map((l) => l.segmentId)).toEqual([segA, segB, segC]);

      const hTarget = createHarness({ linkedMeetingIds: [meetingId(1)], segments: tiedRows });
      const target = await linesOfTarget(hTarget.trx, ORG_ID, { kind: 'party', targetId: PARTY_ID }, ['chiết'], undefined, new Date('2026-11-16T08:00:00.000Z'));
      expect(target.lines.map((l) => l.segmentId)).toEqual([segA, segB, segC]);
    });

    it('guards held_at ISO conversion against RangeError and clamps non-finite/negative start_seconds to 0', async () => {
      expect(safeIsoTimestamp(new Date('2026-11-14T05:31:00Z'))).toBe('2026-11-14T05:31:00.000Z');
      expect(safeIsoTimestamp('2026-11-14T05:31:00Z')).toBe('2026-11-14T05:31:00.000Z');
      expect(safeIsoTimestamp('not-a-date')).toBe('');
      expect(safeIsoTimestamp('')).toBe('');
      expect(safeIsoTimestamp(null)).toBe('');
      expect(safeIsoTimestamp(undefined)).toBe('');
      expect(safeIsoTimestamp(new Date(Number.NaN))).toBe('');

      expect(safeStartSeconds('12.5')).toBe(12.5);
      expect(safeStartSeconds(0)).toBe(0);
      expect(safeStartSeconds(-0)).toBe(0);
      expect(safeStartSeconds('-15')).toBe(0);
      expect(safeStartSeconds('NaN')).toBe(0);
      expect(safeStartSeconds('Infinity')).toBe(0);
      expect(safeStartSeconds('-Infinity')).toBe(0);
      expect(safeStartSeconds('abc')).toBe(0);
      expect(safeStartSeconds('')).toBe(0);
      expect(safeStartSeconds(null)).toBe(0);

      const badRows = [
        makeRow(2, 1, 'chiết khấu bad-date', { held_at: 'not-a-date', start_seconds: 'NaN' }),
        makeRow(1, 1, 'chiết khấu negative', { held_at: new Date(Number.NaN), start_seconds: '-12.5' }),
        makeRow(3, 1, 'chiết khấu ok', { held_at: new Date('2026-11-14T05:31:00Z'), start_seconds: '15.25' }),
      ];

      const h = createHarness({ segments: badRows });
      const res = await askLines.handler(h.queryCtx, { question: 'chiết khấu bao nhiêu?', meetingId: meetingId(1) });
      expect(res.lines.map((l) => ({ id: l.segmentId, heldAt: l.heldAt, start: l.startSeconds }))).toEqual([
        { id: segmentId(1), heldAt: '', start: 0 },
        { id: segmentId(2), heldAt: '', start: 0 },
        { id: segmentId(3), heldAt: '2026-11-14T05:31:00.000Z', start: 15.25 },
      ]);
      expect(res.lines.every((l) => Number.isFinite(l.startSeconds) && l.startSeconds >= 0)).toBe(true);
    });
  });

  describe('4. fail-closed MCP rejection and serialized askStart', () => {
    it('rejects delegated MCP actors, agent/system actors, and blank userIds with 403 FORBIDDEN across askLines, askStatus, and askStart', async () => {
      const mcpActor = {
        type: 'user' as const,
        userId: USER_ID,
        aal: 'aal1' as const,
        mcp: {
          grantId: '00000000-0000-7000-8000-000000000777',
          clientId: '00000000-0000-7000-8000-000000000778',
          kind: 'member' as const,
          scopes: ['meetings:read'],
        },
      } as unknown as QueryContext['actor'];

      const rejectedActors: QueryContext['actor'][] = [
        mcpActor,
        { type: 'agent', agentId: '00000000-0000-7000-8000-000000000881', runId: '00000000-0000-7000-8000-000000000882' },
        { type: 'system', component: 'worker' },
        { type: 'user', userId: '   ', aal: 'aal1' },
      ];

      for (const actor of rejectedActors) {
        const hLines = createHarness({}, { actor });
        await expect(askLines.handler(hLines.queryCtx, { question: 'chiết khấu bao nhiêu?' })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(hLines.queries).toHaveLength(0);

        const hStatus = createHarness({}, { actor });
        await expect(askStatus.handler(hStatus.queryCtx, {})).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(hStatus.queries).toHaveLength(0);

        const hStart = createHarness({}, { actor });
        await expect(askStart.handler(hStart.ctx, {})).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(hStart.queries).toHaveLength(0);
        expect(hStart.runCalls).toHaveLength(0);
      }
    });

    it('maps every vyReason refusal to the registered DomainError code and HTTP status', () => {
      expect(() => assertAskVyAllowed(null)).not.toThrow();
      expect(() => assertAskVyAllowed('off')).toThrow(DomainError);
      expect(() => assertAskVyAllowed('off')).toThrowError(expect.objectContaining({ code: 'ASK_OFF', status: 422 }));
      expect(() => assertAskVyAllowed('forbidden')).toThrowError(expect.objectContaining({ code: 'VY_NOT_ALLOWED', status: 403 }));
      expect(() => assertAskVyAllowed('paused')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
      expect(() => assertAskVyAllowed('budget')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
    });

    it('checks vyReason BEFORE acquiring the advisory lock or calling kernel.member_vy.run.start in askStart', async () => {
      // 1. Deployment AI off
      setSummaryEnabled(false);
      const hOff = createHarness();
      await expect(askStart.handler(hOff.ctx, {})).rejects.toMatchObject({ code: 'ASK_OFF', status: 422 });
      expect(hOff.events).toEqual([]);
      expect(hOff.runCalls).toHaveLength(0);
      setSummaryEnabled(true);

      // 2. Member lacks vy.use
      const hForbidden = createHarness({ vyUse: false });
      await expect(askStart.handler(hForbidden.ctx, {})).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
      expect(hForbidden.events).toEqual(['vy_use']);
      expect(hForbidden.runCalls).toHaveLength(0);

      // 3. Kill switch paused
      const hPaused = createHarness({ vyUse: true, killSwitch: true });
      await expect(askStart.handler(hPaused.ctx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hPaused.events).toEqual(['vy_use', 'kill_switch']);
      expect(hPaused.runCalls).toHaveLength(0);

      // 4. Budget exhausted
      const hBudget = createHarness({ vyUse: true, killSwitch: false, budgetExhausted: true });
      await expect(askStart.handler(hBudget.ctx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hBudget.events).toEqual(['vy_use', 'kill_switch', 'budget_check']);
      expect(hBudget.runCalls).toHaveLength(0);
    });

    it('acquires a case-folded per-(org, user) pg_advisory_xact_lock after vyReason and before kernel.member_vy.run.start', async () => {
      const upperOrg = ORG_ID.toUpperCase();
      const upperUser = USER_ID.toUpperCase();
      const h = createHarness(
        { vyUse: true, killSwitch: false, budgetExhausted: false },
        { orgId: upperOrg, actor: { type: 'user', userId: upperUser, aal: 'aal1' } },
      );

      const out = await askStart.handler(h.ctx, {});

      expect(out).toEqual({ runId: RUN_ID });
      expect(h.events).toEqual([
        'vy_use',
        'kill_switch',
        'budget_check',
        'advisory_lock',
        'vy_use',
        'kill_switch',
        'budget_check',
        'run:kernel.member_vy.run.start',
        'audit',
      ]);
      expect(h.getMaxInFlight()).toBe(1);

      const lockQuery = h.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      expect(lockQuery).toBeDefined();
      expect((lockQuery?.sql ?? '').toLowerCase()).toContain('pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(');
      expect(lockQuery?.parameters).toEqual([askStartLockKey(upperOrg, upperUser)]);
      expect(askStartLockKey(upperOrg, upperUser)).toBe(`${ASK_START_LOCK_PREFIX}:${ORG_ID}:${USER_ID}`);

      expect(h.runCalls).toHaveLength(1);
      expect(h.runCalls[0]).toMatchObject({
        name: 'kernel.member_vy.run.start',
        input: { feature: ASK_FEATURE, subjectType: ASK_FEATURE },
      });
      // Audit facts contain only runId (zero user text/questions/answers).
      expect(h.audits).toEqual([{ runId: RUN_ID }]);
    });

    it('re-verifies vyReason after acquiring the advisory lock so a concurrent budget/kill-switch change blocks run.start', async () => {
      const state: MockDbState = { vyUse: true, killSwitch: false, budgetExhausted: false };
      const h = createHarness(state, {
        onAdvisoryLock: () => {
          state.budgetExhausted = true;
        },
      });

      await expect(askStart.handler(h.ctx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(h.events).toEqual(['vy_use', 'kill_switch', 'budget_check', 'advisory_lock', 'vy_use', 'kill_switch', 'budget_check']);
      expect(h.runCalls).toHaveLength(0);
      expect(h.audits).toHaveLength(0);
    });

    it('keeps deterministic askLines working when AI is turned off', async () => {
      setSummaryEnabled(false);
      const hStatus = createHarness();
      expect(await askStatus.handler(hStatus.queryCtx, {})).toEqual({ enabled: false, reason: 'off', estimate: null });

      const hLines = createHarness({ segments: [makeRow(1, 1, 'chiết khấu 8%')] });
      const lines = await askLines.handler(hLines.queryCtx, { question: 'chiết khấu bao nhiêu?', meetingId: meetingId(1) });
      expect(lines.lines).toHaveLength(1);
      expect(lines.lines[0]?.text).toBe('chiết khấu 8%');
    });
  });

  describe('5. segment deduplication in pickLines and finite Date.parse guards in askLines', () => {
    it('deduplicates segmentId in pickLines so duplicate segments never consume ASK_LINES_MAX slots or repeat citations', () => {
      const dupHigh = makeHit(1, 1, 'chiết khấu giao hàng');
      const dupLow = makeHit(1, 1, 'chiết khấu');
      const others = Array.from({ length: ASK_LINES_MAX }, (_, i) => makeHit(i + 2, 1, 'chiết khấu'));

      // Feed 5 duplicates of segment 1 alongside ASK_LINES_MAX distinct segments.
      const picked = pickLines([dupLow, dupHigh, dupHigh, dupLow, dupHigh, ...others], ['chiết', 'khấu', 'giao']);

      expect(picked).toHaveLength(ASK_LINES_MAX);
      const ids = picked.map((h) => h.segmentId);
      expect(new Set(ids).size).toBe(ASK_LINES_MAX);
      // Highest-ranked occurrence of segment 1 wins and appears once at index 0.
      expect(picked[0]).toEqual(dupHigh);
    });

    it('fails closed in isHitWithinWindow when heldAt or startMs is non-finite', () => {
      const startMs = Date.parse('2026-10-18T17:00:00.000Z');
      expect(isHitWithinWindow('2026-10-18T17:00:00.000Z', startMs)).toBe(true);
      expect(isHitWithinWindow('2026-10-18T16:59:59.999Z', startMs)).toBe(false);
      expect(isHitWithinWindow('not-a-date', startMs)).toBe(false);
      expect(isHitWithinWindow('', startMs)).toBe(false);
      expect(isHitWithinWindow('2026-11-16T00:00:00.000Z', Number.NaN)).toBe(false);
      expect(isHitWithinWindow('2026-11-16T00:00:00.000Z', Number.POSITIVE_INFINITY)).toBe(false);
      expect(isHitWithinWindow('2026-11-16T00:00:00.000Z', Number.NEGATIVE_INFINITY)).toBe(false);
    });

    it('applies clockNow window boundary cleanly across unscoped askLines passes and drops out-of-window hits', async () => {
      // 2026-11-16T17:00:00Z is 2026-11-17 VN; 30-day window starts 2026-10-19 VN = 2026-10-18T17:00:00.000Z.
      const atBoundarySeg = segmentId(10);
      const beforeBoundarySeg = segmentId(11);
      const secondPassInsideSeg = segmentId(12);
      const secondPassBeforeSeg = segmentId(13);
      const h = createHarness(
        {
          searchPasses: [[atBoundarySeg, beforeBoundarySeg], [secondPassInsideSeg, secondPassBeforeSeg], []],
          searchHits: [
            makeRow(10, 1, 'chiết khấu giao hàng', { segment_id: atBoundarySeg, held_at: '2026-10-18T17:00:00.000Z' }),
            makeRow(11, 2, 'chiết khấu giao hàng', { segment_id: beforeBoundarySeg, held_at: '2026-10-18T16:59:59.999Z' }),
            makeRow(12, 3, 'chiết khấu', { segment_id: secondPassInsideSeg, held_at: '2026-11-10T03:00:00.000Z' }),
            makeRow(13, 4, 'chiết khấu', { segment_id: secondPassBeforeSeg, held_at: '2026-10-18T16:59:59.999Z' }),
          ],
        },
        { now: new Date('2026-11-16T17:00:00.000Z') },
      );

      const res = await askLines.handler(h.queryCtx, {
        question: 'chiết khấu giao hàng?',
        window: 'days30',
      });
      expect(res.lines.map((l) => l.segmentId)).toEqual([atBoundarySeg, secondPassInsideSeg]);
      expect(res.lines.map((l) => l.segmentId)).not.toContain(beforeBoundarySeg);
      expect(res.lines.map((l) => l.segmentId)).not.toContain(secondPassBeforeSeg);
      expect(h.getMaxInFlight()).toBe(1);
    });
  });
});
