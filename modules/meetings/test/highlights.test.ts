// SPDX-License-Identifier: AGPL-3.0-only
// Hardened unit tests for meeting transcript highlights (#4819, #10774):
//   - Local bounded clockNow(ctx) on Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }
//   - Org-namespaced, lowercase per-member advisory lock key and single-line anchor deduplication
//   - Sequential bounded ludy_kernel.member_profiles batching (500 UUIDs per chunk)
//   - highlightAdd lock ordering, post-lock retention re-verification, explicit created_at,
//     conflict fallback (409 CONFLICT / 404 MEETING_NOT_FOUND, never NoResultError), and FK/RLS fail-closed
//   - highlightRemove scoped atomic DELETE ... RETURNING id (respecting REVOKE UPDATE) and audit highlightId
//   - highlightList ctx.now retention cutoff and batched author name resolution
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
import { HIGHLIGHTS_PER_MEMBER_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  HIGHLIGHT_AUTHORS_BATCH,
  clockNow,
  distinctAnchorSeconds,
  highlightAdd,
  highlightList,
  highlightMemberLockKey,
  highlightRemove,
  highlightsCommands,
  highlightsQueries,
  loadHighlightAuthorNames,
} from '../src/highlights.ts';
import { vnDay } from '../src/retention.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const MEETING_ID = '00000000-0000-7000-8000-00000000010b';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const READER_ID = '00000000-0000-7000-8000-000000000202';
const OTHER_READER_ID = '00000000-0000-7000-8000-000000000203';
const HIGHLIGHT_ID = '00000000-0000-7000-8000-000000000301';

const uuidFor = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface MockHighlightRow {
  id: string;
  created_by: string;
  start_seconds: number;
  end_seconds: number;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  meetingReads?: Array<MockMeetingRow | null>;
  publishedSeconds?: number[];
  existingMine?: MockHighlightRow | null;
  existingMineSequence?: Array<MockHighlightRow | null>;
  mineCount?: number;
  insertResult?: { id: string } | null;
  insertError?: unknown;
  targetRow?: { id: string; created_by: string } | null;
  deleteReturnsRow?: boolean;
  listRows?: MockHighlightRow[];
  profiles?: Map<string, string | null>;
}

function createHarness(
  initial: MockDbState,
  opts: {
    orgId?: string;
    userId?: string;
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const memberProfileChunks: string[][] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let meetingReadIndex = 0;
  let existingMineIndex = 0;
  let lastAnchorParams: readonly unknown[] | null = null;
  let lastMemberLockParam: unknown = null;
  let lastInsertParams: readonly unknown[] | null = null;
  let lastDeleteQuery: CompiledQuery | null = null;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('pg_advisory_xact_lock_shared')) {
          events.push('lock_lines_shared');
          return { rows: [] as R[] };
        }

        if (lower.includes('pg_advisory_xact_lock(')) {
          events.push('lock_member');
          lastMemberLockParam = compiled.parameters[0];
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"')) {
          if (lower.includes('for share')) events.push('lock_meeting_share');
          else if (lower.includes('for no key update') || lower.includes('for update')) events.push('lock_meeting_update');
          else events.push('read_meeting');
          const row =
            state.meetingReads && meetingReadIndex < state.meetingReads.length
              ? state.meetingReads[meetingReadIndex]
              : state.meeting;
          meetingReadIndex += 1;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('from ludy_meetings.transcript_segment')) {
          events.push('check_anchors');
          lastAnchorParams = compiled.parameters;
          const requested = Array.isArray(compiled.parameters[2]) ? (compiled.parameters[2] as number[]) : [];
          const published = new Set(state.publishedSeconds ?? []);
          const rows = requested.filter((s) => published.has(s)).map((second) => ({ second }));
          return { rows: rows as R[] };
        }

        if (lower.includes('insert into "ludy_meetings"."meeting_highlight"')) {
          events.push('insert_highlight');
          lastInsertParams = compiled.parameters;
          if (state.insertError !== undefined) throw state.insertError;
          if (state.insertResult === null) return { rows: [] as R[] };
          return { rows: [{ id: state.insertResult?.id ?? HIGHLIGHT_ID }] as R[] };
        }

        if (lower.includes('delete from "ludy_meetings"."meeting_highlight"')) {
          events.push('delete_highlight');
          lastDeleteQuery = compiled;
          if (state.deleteReturnsRow === false) return { rows: [] as R[] };
          return { rows: [{ id: state.targetRow?.id ?? HIGHLIGHT_ID }] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_highlight"') && lower.includes('count(*)')) {
          events.push('count_mine');
          return { rows: [{ n: state.mineCount ?? 0 }] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_highlight"') && lower.includes('order by')) {
          events.push('list_highlights');
          return { rows: (state.listRows ?? []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_highlight"') && lower.includes('start_seconds')) {
          events.push('check_duplicate');
          const row =
            state.existingMineSequence && existingMineIndex < state.existingMineSequence.length
              ? state.existingMineSequence[existingMineIndex]
              : (state.existingMine ?? null);
          existingMineIndex += 1;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_highlight"')) {
          events.push('read_target');
          return { rows: (state.targetRow ? [state.targetRow] : []) as R[] };
        }

        if (lower.includes('ludy_kernel.member_profiles')) {
          events.push('member_profiles');
          const chunk = Array.isArray(compiled.parameters[0]) ? (compiled.parameters[0] as string[]) : [];
          memberProfileChunks.push([...chunk]);
          const rows = chunk.flatMap((id) => {
            const key = id.trim().toLowerCase();
            if (!state.profiles?.has(key)) return [];
            return [{ user_id: key, display_name: state.profiles.get(key) ?? null }];
          });
          return { rows: rows as R[] };
        }

        return { rows: [] as R[] };
      } finally {
        inFlight -= 1;
      }
    },
    streamQuery: async function* <R>(): AsyncIterableIterator<QueryResult<R>> {
      // Unused by unit tests.
    },
  };

  class MockDriver extends DummyDriver implements Driver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return conn;
    }
    override async releaseConnection(): Promise<void> {
      // No-op.
    }
  }

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new MockDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  const baseCtx = {
    trx: db as unknown as Transaction<Database>,
    orgId: opts.orgId ?? ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? READER_ID, aal: 'aal1' as const },
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  };

  const cmdCtx = (opts.omitNow
    ? baseCtx
    : { ...baseCtx, now: opts.now ?? new Date('2026-12-20T05:00:00.000Z') }) as unknown as CommandContext;
  const queryCtx = (opts.omitNow
    ? baseCtx
    : { ...baseCtx, now: opts.now ?? new Date('2026-12-20T05:00:00.000Z') }) as unknown as QueryContext;

  return {
    trx: baseCtx.trx,
    cmdCtx,
    queryCtx,
    queries,
    events,
    audits,
    memberProfileChunks,
    getMaxConcurrent: () => maxConcurrent,
    getLastAnchorParams: () => lastAnchorParams,
    getLastMemberLockParam: () => lastMemberLockParam,
    getLastInsertParams: () => lastInsertParams,
    getLastDeleteQuery: () => lastDeleteQuery,
  };
}

describe('highlights hardening pure helpers (#10774)', () => {
  it('bounds clockNow(ctx) for CommandContext and QueryContext callers so vnDay never throws RangeError', () => {
    const stub = { trx: {} as QueryContext['trx'], orgId: ORG_ID };
    const valid = new Date('2026-12-20T16:59:59.000Z');
    expect(clockNow({ ...stub, now: valid })).toBe(valid);
    expect(vnDay(clockNow({ ...stub, now: valid }))).toBe('2026-12-20');

    const minBound = new Date('0001-01-01T00:00:00.000Z');
    const maxBound = new Date('9999-12-31T16:59:59.999Z');
    expect(clockNow({ ...stub, now: minBound })).toBe(minBound);
    expect(vnDay(clockNow({ ...stub, now: minBound }))).toBe('0001-01-01');
    expect(clockNow({ ...stub, now: maxBound })).toBe(maxBound);
    expect(vnDay(clockNow({ ...stub, now: maxBound }))).toBe('9999-12-31');

    const invalidInputs: Array<Date | undefined> = [
      undefined,
      new Date('invalid'),
      new Date(Number.NaN),
      new Date('0000-12-31T23:59:59.999Z'),
      new Date('9999-12-31T17:00:00.000Z'),
    ];
    for (const candidate of invalidInputs) {
      const before = Date.now();
      const resolved = clockNow({ ...stub, now: candidate });
      const after = Date.now();
      expect(resolved.getTime()).toBeGreaterThanOrEqual(before);
      expect(resolved.getTime()).toBeLessThanOrEqual(after);
      expect(() => vnDay(resolved)).not.toThrow();
    }
  });

  it('normalizes org-namespaced highlightMemberLockKey and deduplicates single-line anchor seconds', () => {
    const keyLower = highlightMemberLockKey(ORG_ID, MEETING_ID, READER_ID);
    const keyMixed = highlightMemberLockKey(`  ${ORG_ID.toUpperCase()} `, MEETING_ID.toUpperCase(), ` ${READER_ID.toUpperCase()} `);
    expect(keyLower).toBe(`meetings.highlight:${ORG_ID}:${MEETING_ID}:${READER_ID}`);
    expect(keyMixed).toBe(keyLower);
    expect(highlightMemberLockKey(uuidFor(99), MEETING_ID, READER_ID)).not.toBe(keyLower);

    expect(distinctAnchorSeconds(15, 15)).toEqual([15]);
    expect(distinctAnchorSeconds(15, 45)).toEqual([15, 45]);
  });

  it('batches loadHighlightAuthorNames sequentially in chunks of 500 and normalizes names', async () => {
    const profiles = new Map<string, string | null>();
    const ids: string[] = [];
    for (let i = 1; i <= 1005; i += 1) {
      const id = uuidFor(i);
      profiles.set(id, i === 2 ? '   \u200b  ' : `  Thành   Viên ${i}  `);
      ids.push(i % 2 === 0 ? id.toUpperCase() : id);
    }
    // Add mixed-case duplicates and blanks to verify deduplication.
    ids.push(uuidFor(1).toUpperCase(), '   ', '');

    const h = createHarness({ meeting: null, profiles });
    const names = await loadHighlightAuthorNames(h.trx, ids);

    expect(HIGHLIGHT_AUTHORS_BATCH).toBe(500);
    expect(h.memberProfileChunks.map((c) => c.length)).toEqual([500, 500, 5]);
    expect(h.getMaxConcurrent()).toBe(1);
    expect(names.get(uuidFor(1))).toBe('Thành Viên 1');
    expect(names.has(uuidFor(2))).toBe(false);
    expect(names.get(uuidFor(501))).toBe('Thành Viên 501');
    expect(names.get(uuidFor(1005))).toBe('Thành Viên 1005');

    const empty = createHarness({ meeting: null, profiles });
    expect((await loadHighlightAuthorNames(empty.trx, ['', '  '])).size).toBe(0);
    expect(empty.queries).toHaveLength(0);
  });
});

describe('highlightAdd, highlightRemove, and highlightList hardening (#10774)', () => {
  it('exports the expected command and query registries', () => {
    expect(highlightsCommands.map((c) => c.name)).toEqual(['meetings.highlight.add', 'meetings.highlight.remove']);
    expect(highlightsQueries.map((q) => q.name)).toEqual(['meetings.highlight.list', 'meetings.highlight.list_reel']);
  });

  it('enforces lock-before-check order, deduplicated single-line anchors, explicit created_at, and zero FOR SHARE in highlightAdd', async () => {
    const fixedNow = new Date('2026-12-20T09:15:30.000Z');
    const h = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        publishedSeconds: [20, 40],
        existingMine: null,
        mineCount: 49,
        insertResult: { id: HIGHLIGHT_ID },
      },
      { orgId: ORG_ID.toUpperCase(), userId: READER_ID.toUpperCase(), now: fixedNow },
    );

    const added = await highlightAdd.handler(h.cmdCtx, {
      meetingId: MEETING_ID.toUpperCase(),
      startSeconds: 20,
      endSeconds: 20,
    });

    expect(added).toEqual({
      meetingId: MEETING_ID.toUpperCase(),
      highlightId: HIGHLIGHT_ID,
      created: true,
    });
    expect(h.events).toEqual([
      'read_meeting',
      'lock_lines_shared',
      'read_meeting',
      'check_anchors',
      'lock_member',
      'read_meeting',
      'check_duplicate',
      'count_mine',
      'insert_highlight',
    ]);
    expect(h.events).not.toContain('lock_meeting_share');
    expect(h.getMaxConcurrent()).toBe(1);
    expect(h.getLastAnchorParams()?.[2]).toEqual([20]);
    expect(h.getLastMemberLockParam()).toBe(`meetings.highlight:${ORG_ID}:${MEETING_ID}:${READER_ID}`);
    expect(h.getLastInsertParams()).toContain(fixedNow);
    expect(h.audits).toEqual([
      {
        meetingId: MEETING_ID.toUpperCase(),
        highlightId: HIGHLIGHT_ID,
        startSeconds: 20,
        endSeconds: 20,
        created: true,
      },
    ]);
  });

  it('re-verifies meeting readability after lockPublishedLines and after member advisory lock', async () => {
    // Case 1: meeting expires while waiting for lockPublishedLines.
    const expiredAfterLines = createHarness(
      {
        meeting: null,
        meetingReads: [
          { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
          { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-20' },
        ],
        publishedSeconds: [20],
      },
      { now: new Date('2026-12-20T05:00:00.000Z') },
    );
    await expect(
      highlightAdd.handler(expiredAfterLines.cmdCtx, { meetingId: MEETING_ID, startSeconds: 20, endSeconds: 20 }),
    ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(expiredAfterLines.events).toEqual(['read_meeting', 'lock_lines_shared', 'read_meeting']);

    // Case 2: meeting is deleted while waiting for member advisory lock.
    const goneAfterMemberLock = createHarness(
      {
        meeting: null,
        meetingReads: [
          { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
          { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
          null,
        ],
        publishedSeconds: [20],
      },
      { now: new Date('2026-12-20T05:00:00.000Z') },
    );
    await expect(
      highlightAdd.handler(goneAfterMemberLock.cmdCtx, { meetingId: MEETING_ID, startSeconds: 20, endSeconds: 20 }),
    ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(goneAfterMemberLock.events).toEqual([
      'read_meeting',
      'lock_lines_shared',
      'read_meeting',
      'check_anchors',
      'lock_member',
      'read_meeting',
    ]);
  });

  it('checks duplicate before HIGHLIGHTS_PER_MEMBER_MAX inside the advisory lock and handles missing post-conflict rows cleanly', async () => {
    // At 50/50 marks, an existing duplicate still returns created: false without hitting HIGHLIGHT_LIMIT.
    const dupAtCap = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
      publishedSeconds: [10],
      existingMine: { id: HIGHLIGHT_ID, created_by: READER_ID, start_seconds: 10, end_seconds: 10 },
      mineCount: HIGHLIGHTS_PER_MEMBER_MAX,
    });
    const res = await highlightAdd.handler(dupAtCap.cmdCtx, { meetingId: MEETING_ID, startSeconds: 10, endSeconds: 10 });
    expect(res).toEqual({ meetingId: MEETING_ID, highlightId: HIGHLIGHT_ID, created: false });
    expect(dupAtCap.events).not.toContain('count_mine');
    expect(dupAtCap.audits).toEqual([]);

    // onConflict().doNothing() returns undefined and concurrent delete removes the conflicting row -> 409 CONFLICT (never NoResultError).
    const conflictDeleted = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
      publishedSeconds: [10],
      existingMineSequence: [null, null],
      mineCount: 1,
      insertResult: null,
    });
    await expect(
      highlightAdd.handler(conflictDeleted.cmdCtx, { meetingId: MEETING_ID, startSeconds: 10, endSeconds: 10 }),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
    expect(conflictDeleted.audits).toEqual([]);

    // Same post-conflict miss when the meeting itself vanished concurrently -> 404 MEETING_NOT_FOUND.
    const conflictMeetingGone = createHarness({
      meeting: null,
      meetingReads: [
        { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        null,
      ],
      publishedSeconds: [10],
      existingMineSequence: [null, null],
      mineCount: 1,
      insertResult: null,
    });
    await expect(
      highlightAdd.handler(conflictMeetingGone.cmdCtx, { meetingId: MEETING_ID, startSeconds: 10, endSeconds: 10 }),
    ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // Concurrent meeting delete / reader revocation during insert (PG 23503 / 42501) -> 404 MEETING_NOT_FOUND.
    for (const pgCode of ['23503', '42501']) {
      const wrapped = new Error('db failure', { cause: Object.assign(new Error('pg'), { code: pgCode }) });
      const fk = createHarness({
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        publishedSeconds: [10],
        existingMine: null,
        mineCount: 0,
        insertError: wrapped,
      });
      await expect(
        highlightAdd.handler(fk.cmdCtx, { meetingId: MEETING_ID, startSeconds: 10, endSeconds: 10 }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    }
  });

  it('scopes highlightRemove DELETE with org_id, meeting_id, id, and RETURNING id, failing closed on concurrent delete without auditing', async () => {
    // 1. Atomic delete succeeds and audits highlightId.
    const ok = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        targetRow: { id: HIGHLIGHT_ID, created_by: READER_ID },
        deleteReturnsRow: true,
      },
      { userId: READER_ID.toUpperCase(), now: new Date('2026-12-20T16:59:59.000Z') },
    );
    const removed = await highlightRemove.handler(ok.cmdCtx, { meetingId: MEETING_ID, highlightId: HIGHLIGHT_ID });
    expect(removed).toEqual({ meetingId: MEETING_ID, highlightId: HIGHLIGHT_ID });
    expect(ok.audits).toEqual([{ meetingId: MEETING_ID, highlightId: HIGHLIGHT_ID }]);
    const deleteSql = ok.getLastDeleteQuery()?.sql.toLowerCase() ?? '';
    expect(deleteSql).toContain('"org_id" = $1');
    expect(deleteSql).toContain('"meeting_id" = $2');
    expect(deleteSql).toContain('"id" = $3');
    expect(deleteSql).toContain('returning "id"');
    expect(ok.events).not.toContain('lock_meeting_share');
    expect(ok.events).not.toContain('lock_meeting_update');

    // 2. Concurrent delete already removed the row -> 404 HIGHLIGHT_NOT_FOUND and zero audit.
    const raced = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        targetRow: { id: HIGHLIGHT_ID, created_by: READER_ID },
        deleteReturnsRow: false,
      },
      { userId: RECORDER_ID },
    );
    await expect(
      highlightRemove.handler(raced.cmdCtx, { meetingId: MEETING_ID, highlightId: HIGHLIGHT_ID }),
    ).rejects.toThrow(DomainError);
    await expect(
      highlightRemove.handler(raced.cmdCtx, { meetingId: MEETING_ID, highlightId: HIGHLIGHT_ID }),
    ).rejects.toMatchObject({ code: 'HIGHLIGHT_NOT_FOUND', status: 404 });
    expect(raced.audits).toEqual([]);

    // 3. Another reader cannot delete someone else's mark -> 403 FORBIDDEN without running DELETE.
    const forbidden = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        targetRow: { id: HIGHLIGHT_ID, created_by: READER_ID },
      },
      { userId: OTHER_READER_ID },
    );
    await expect(
      highlightRemove.handler(forbidden.cmdCtx, { meetingId: MEETING_ID, highlightId: HIGHLIGHT_ID }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(forbidden.events).not.toContain('delete_highlight');
    expect(forbidden.audits).toEqual([]);

    // 4. At 00:00:00+07:00 on text_retention_date -> 404 MEETING_NOT_FOUND.
    const expired = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        targetRow: { id: HIGHLIGHT_ID, created_by: READER_ID },
      },
      { userId: RECORDER_ID, now: new Date('2026-12-20T17:00:00.000Z') },
    );
    await expect(
      highlightRemove.handler(expired.cmdCtx, { meetingId: MEETING_ID, highlightId: HIGHLIGHT_ID }),
    ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
  });

  it('enforces ctx.now retention and batches >500 distinct non-self authors in highlightList', async () => {
    // Expired at exact Vietnam midnight cutoff.
    const expired = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' } },
      { userId: READER_ID, now: new Date('2026-12-20T17:00:00.000Z') },
    );
    await expect(highlightList.handler(expired.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });

    // 502 distinct other authors + 1 own row: queries member_profiles in two sequential batches (500 + 2).
    const profiles = new Map<string, string | null>();
    const listRows: MockHighlightRow[] = [
      { id: uuidFor(9000), created_by: READER_ID, start_seconds: 5, end_seconds: 5 },
    ];
    for (let i = 1; i <= 502; i += 1) {
      const authorId = uuidFor(1000 + i);
      profiles.set(authorId, `  Tác   Giả ${i}  `);
      listRows.push({ id: uuidFor(2000 + i), created_by: authorId, start_seconds: 10, end_seconds: 20 });
    }
    const h = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        listRows,
        profiles,
      },
      { userId: READER_ID.toUpperCase(), now: new Date('2026-12-20T16:59:59.000Z') },
    );

    const out = await highlightList.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(h.memberProfileChunks.map((c) => c.length)).toEqual([500, 2]);
    expect(h.getMaxConcurrent()).toBe(1);
    expect(out.highlights).toHaveLength(503);
    expect(out.highlights[0]).toMatchObject({ id: uuidFor(9000), mine: true, markedBy: null });
    expect(out.highlights[1]).toMatchObject({ id: uuidFor(2001), mine: false, markedBy: 'Tác Giả 1' });
    expect(out.highlights[502]).toMatchObject({ id: uuidFor(2502), mine: false, markedBy: 'Tác Giả 502' });
  });
});
