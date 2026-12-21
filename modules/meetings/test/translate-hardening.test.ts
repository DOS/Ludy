// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for translate.ts and translate-run.ts (#11222):
//   1. Summary-copy advisory locking (lockTranslation before delete/insert) and non-recorder reader lock (lockPublishedLines, zero FOR SHARE on meeting)
//   2. Elimination of pre-lock TOCTOU windows across copyTranscript, translationCopyResult (summary), translateStart, transcriptTranslateStart, and transcriptTranslateStop
//   3. Deterministic clockNow(ctx) retention boundaries (23:59:59+07:00 vs 00:00:00+07:00) and fail-closed expiresAt parsing (NaN, <= now, non-string)
//   4. Missing-meeting 404 MEETING_NOT_FOUND instead of raw NoResultError 500 in translationStatus and translationGet
//   5. Memoized readTranslationSource per stage in translationGet (no N+1) and Zod safeParse validation for corrupt row.body JSONB
//   6. Explicit .limit(...) caps on action_item, transcript_segment, and translation queries; single openMeeting/meeting read in transcript status/get; setTranslationTargets deduplication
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
import {
  ITEMS_PER_MEETING_MAX,
  TRANSCRIPT_TRANSLATE_LINES_MAX,
  TRANSLATION_STAGES,
  TRANSLATION_TARGETS,
  type TranslationFlaggedTarget,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { setSummaryEnabled } from '../src/summary-run.ts';
import { translationCopyResult } from '../src/translate.ts';
import {
  TRANSLATION_ACTION_ITEMS_LIMIT,
  TRANSLATION_ROWS_READ_LIMIT,
  TRANSLATION_TRANSCRIPT_SEGMENTS_LIMIT,
  lineHash,
  readTranscriptLines,
  readTranslationSource,
  setTranslationTargets,
  transcriptTranslateStart,
  transcriptTranslateStop,
  transcriptTranslationGet,
  transcriptTranslationSource,
  transcriptTranslationStatus,
  translateStart,
  translationGet,
  translationHash,
  translationSource,
  translationStatus,
  translationTargets,
} from '../src/translate-run.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const ATTENDEE_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const RUN_ID = '00000000-0000-7000-8000-000000000301';
const LINE_1_ID = '00000000-0000-7000-8000-000000000401';
const LINE_2_ID = '00000000-0000-7000-8000-000000000402';
const ITEM_1_ID = '00000000-0000-7000-8000-000000000501';

// 2026-12-21T00:00:00+07:00 = 2026-12-20T17:00:00.000Z
const BEFORE_MIDNIGHT = new Date('2026-12-20T16:59:59.000Z');
const AT_MIDNIGHT = new Date('2026-12-20T17:00:00.000Z');
const FUTURE_EXPIRES_AT = '2026-12-20T17:30:00.000Z';

interface MockOpenMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface MockMeetingMetaRow {
  id: string;
  recorder_user_id: string;
  language: 'vi' | 'en';
}

interface MockSummaryRow {
  summary: string | null;
  decisions: unknown;
}

interface MockActionItemRow {
  id: string;
  title: string;
}

interface MockTranscriptRow {
  id: string;
  text: string;
  stage: 'draft' | 'published';
}

interface MockTranslationRow {
  source_stage: 'draft' | 'published';
  target_language: string;
  source_hash: string;
  body: unknown;
  created_at: string;
}

interface MockKeptTranscriptRow {
  body: unknown;
  source_run_id: string | null;
}

interface MockDbState {
  openMeetingRows?: Array<MockOpenMeetingRow | null>;
  forShareMeetingRow?: MockOpenMeetingRow | null;
  meetingMetaRows?: Array<MockMeetingMetaRow | null>;
  summaryByStage?: Partial<Record<'draft' | 'published', MockSummaryRow | null>>;
  actionItemsByStage?: Partial<Record<'draft' | 'published', MockActionItemRow[]>>;
  transcriptRows?: MockTranscriptRow[];
  translationRows?: MockTranslationRow[];
  keptTranscriptRow?: MockKeptTranscriptRow | null;
}

interface CapturedSql {
  sql: string;
  parameters: readonly unknown[];
}

function defaultOpenMeeting(overrides: Partial<MockOpenMeetingRow> = {}): MockOpenMeetingRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    text_day: '2026-12-21',
    ...overrides,
  };
}

function defaultMeetingMeta(overrides: Partial<MockMeetingMetaRow> = {}): MockMeetingMetaRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    language: 'vi',
    ...overrides,
  };
}

function makeUuid(index: number): string {
  return `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`;
}

function createMockTrx(state: MockDbState) {
  const executed: CapturedSql[] = [];
  let openReadIndex = 0;
  let metaReadIndex = 0;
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

        if (text.includes('from "ludy_meetings"."meeting"') && text.includes('for share')) {
          const row = state.forShareMeetingRow !== undefined ? state.forShareMeetingRow : defaultOpenMeeting();
          return { rows: (row ? [row] : []) as R[] };
        }

        if (text.includes('from "ludy_meetings"."meeting"') && text.includes('text_retention_date')) {
          const list = state.openMeetingRows;
          const row = list ? (list[Math.min(openReadIndex, list.length - 1)] ?? null) : defaultOpenMeeting();
          openReadIndex += 1;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (text.includes('from "ludy_meetings"."meeting"') && text.includes('"language"')) {
          const list = state.meetingMetaRows;
          const row = list ? (list[Math.min(metaReadIndex, list.length - 1)] ?? null) : defaultMeetingMeta();
          metaReadIndex += 1;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (text.includes('from "ludy_meetings"."meeting_result"')) {
          const stage = compiled.parameters[2] as 'draft' | 'published';
          const row = state.summaryByStage?.[stage];
          const resolved = row !== undefined ? row : { summary: 'Chốt giá 1.250.000.', decisions: ['Giữ giá cũ'] };
          return { rows: (resolved ? [resolved] : []) as R[] };
        }

        if (text.includes('from "ludy_meetings"."action_item"')) {
          const stage = compiled.parameters[2] as 'draft' | 'published';
          const items = state.actionItemsByStage?.[stage] ?? [{ id: ITEM_1_ID, title: 'Gửi báo giá' }];
          return { rows: items as R[] };
        }

        if (text.includes('from "ludy_meetings"."transcript_segment"')) {
          const rows = state.transcriptRows ?? [
            { id: LINE_1_ID, text: 'Dòng một: giá 100.000.', stage: 'published' },
            { id: LINE_2_ID, text: 'Dòng hai: giá 200.000.', stage: 'published' },
          ];
          return { rows: rows as R[] };
        }

        if (text.includes('from "ludy_meetings"."translation"')) {
          if (text.includes('"source_run_id"')) {
            const kept = state.keptTranscriptRow ?? null;
            return { rows: (kept ? [kept] : []) as R[] };
          }
          return { rows: (state.translationRows ?? []) as R[] };
        }

        if (text.includes('delete from "ludy_meetings"."translation"') || text.includes('insert into "ludy_meetings"."translation"')) {
          return { rows: [] as R[], numAffectedRows: BigInt(1) };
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
    getMaxConcurrent: () => maxConcurrent,
  };
}

interface MockVyResult {
  status: string;
  feature: string;
  subjectType: string;
  subjectId: string;
  body: string | null;
  expiresAt: unknown;
}

function makeCommandCtx(
  trx: Transaction<Database>,
  opts: {
    userId?: string;
    now?: Date;
    live?: boolean;
    latestRun?: { runId: string; state?: 'running' | 'ready' | 'failed'; errorCode?: string | null } | null;
    vyResult?: MockVyResult | null;
  } = {},
) {
  const audits: Array<Record<string, unknown>> = [];
  const runs: Array<{ name: string; input: unknown }> = [];
  const ctx = {
    trx,
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? ATTENDEE_ID, aal: 'aal1' as const },
    commandId: '00000000-0000-7000-8000-000000009999',
    now: opts.now ?? BEFORE_MIDNIGHT,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
    emit: async () => '00000000-0000-7000-8000-000000009998',
    query: async (name: string) => {
      if (name === 'kernel.member_vy.run.live') {
        return { status: 'ok' as const, value: { live: opts.live === true } };
      }
      if (name === 'kernel.member_vy.run.latest') {
        return { status: 'ok' as const, value: opts.latestRun ?? null };
      }
      if (name === 'kernel.member_vy.result.get') {
        if (!opts.vyResult) throw new DomainError('RESULT_NOT_FOUND', 404, 'Not found');
        return { status: 'ok' as const, value: opts.vyResult };
      }
      return { status: 'ok' as const, value: null };
    },
    run: async (name: string, input: unknown) => {
      runs.push({ name, input });
      if (name === 'kernel.member_vy.run.cancel') return { cancelled: true };
      return { runId: RUN_ID };
    },
  } as unknown as CommandContext;

  return { ctx, audits, runs };
}

function makeQueryCtx(
  trx: Transaction<Database>,
  opts: {
    userId?: string;
    now?: Date;
    latestRun?: { runId: string; state: 'running' | 'ready' | 'failed'; errorCode: string | null } | null;
  } = {},
) {
  return {
    trx,
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? ATTENDEE_ID, aal: 'aal1' as const },
    now: opts.now ?? BEFORE_MIDNIGHT,
    query: async (name: string) => {
      if (name === 'kernel.member_vy.run.latest') {
        return { status: 'ok' as const, value: opts.latestRun ?? null };
      }
      return { status: 'ok' as const, value: null };
    },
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

function makeValidSummaryResultBody(stage: 'draft' | 'published' = 'published', to: 'en' | 'zh' = 'en') {
  const sourceSegs = [
    { key: 'summary', text: 'Chốt giá 1.250.000.' },
    { key: 'decision:0', text: 'Giữ giá cũ' },
    { key: `item:${ITEM_1_ID}`, text: 'Gửi báo giá' },
  ];
  return JSON.stringify({
    v: 1,
    from: 'vi',
    to,
    stage,
    hash: translationHash(sourceSegs),
    segments: [
      { key: 'summary', text: 'Agreed price 1,250,000.', state: 'ok', codes: [] },
      { key: 'decision:0', text: 'Keep old price', state: 'ok', codes: [] },
      { key: `item:${ITEM_1_ID}`, text: 'Send quote', state: 'ok', codes: [] },
    ],
  });
}

function makeValidTranscriptResultBody(lines: Array<{ id: string; text: string }>, stage: 'draft' | 'published' = 'published', to: 'en' | 'zh' = 'en') {
  return JSON.stringify({
    v: 1,
    kind: 'transcript',
    from: 'vi',
    to,
    stage,
    parts: lines.map((l) => ({
      k: l.id,
      h: lineHash(l.text),
      t: `English: ${l.text}`,
      s: 'ok',
      c: [],
    })),
  });
}

describe('translate.ts and translate-run.ts hardening (#11222)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
    setTranslationTargets([]);
  });

  afterEach(() => {
    setSummaryEnabled(false);
    setTranslationTargets([]);
  });

  describe('1. summary-copy advisory locking and non-recorder RLS-safe locking', () => {
    it('translationCopyResult (summary) acquires lockTranslation before reading source or deleting/inserting translation, and uses lockPublishedLines for non-recorder readers (zero FOR SHARE)', async () => {
      const db = createMockTrx({});
      const { ctx, audits } = makeCommandCtx(db.trx, {
        userId: ATTENDEE_ID,
        vyResult: {
          status: 'ready',
          feature: 'meetings.translate',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: makeValidSummaryResultBody(),
          expiresAt: FUTURE_EXPIRES_AT,
        },
      });

      const out = await translationCopyResult.handler(ctx, { meetingId: MEETING_ID, runId: RUN_ID });
      expect(out).toEqual({ meetingId: MEETING_ID, stage: 'published', segments: 3, refused: 0, warned: 0 });
      expect(db.getMaxConcurrent()).toBe(1);

      // Non-recorder reader must never run FOR SHARE on ludy_meetings.meeting (blocked by meeting_update RLS).
      expect(db.executed.some((q) => q.sql.includes('from "ludy_meetings"."meeting"') && q.sql.includes('for share'))).toBe(false);
      const publishedLockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock_shared') && q.parameters[0] === `meetings.lines:${ORG_ID}:${MEETING_ID}`);
      const translateLockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock(') && q.parameters[0] === `meetings.translate:${ORG_ID}:${ATTENDEE_ID}`);
      const sourceReadIdx = db.executed.findIndex((q) => q.sql.includes('from "ludy_meetings"."meeting_result"'));
      const deleteIdx = db.executed.findIndex((q) => q.sql.includes('delete from "ludy_meetings"."translation"'));
      const insertIdx = db.executed.findIndex((q) => q.sql.includes('insert into "ludy_meetings"."translation"'));

      expect(publishedLockIdx).toBeGreaterThanOrEqual(0);
      expect(translateLockIdx).toBeGreaterThan(publishedLockIdx);
      expect(sourceReadIdx).toBeGreaterThan(translateLockIdx);
      expect(deleteIdx).toBeGreaterThan(sourceReadIdx);
      expect(insertIdx).toBeGreaterThan(deleteIdx);
      expect(audits).toEqual([{ meetingId: MEETING_ID, runId: RUN_ID, stage: 'published', language: 'en', segments: 3, refused: 0, warned: 0 }]);
    });

    it('translationCopyResult falls back to lockPublishedLines when recorder FOR SHARE returns 0 rows after concurrent recorder transfer', async () => {
      const db = createMockTrx({
        openMeetingRows: [
          defaultOpenMeeting({ recorder_user_id: RECORDER_ID }),
          // Re-read unlocked after 0-row FOR SHARE shows recorder transferred to ATTENDEE_ID.
          defaultOpenMeeting({ recorder_user_id: ATTENDEE_ID }),
          defaultOpenMeeting({ recorder_user_id: ATTENDEE_ID }),
        ],
        forShareMeetingRow: null,
        meetingMetaRows: [defaultMeetingMeta({ recorder_user_id: ATTENDEE_ID })],
      });
      const { ctx } = makeCommandCtx(db.trx, {
        userId: RECORDER_ID,
        vyResult: {
          status: 'ready',
          feature: 'meetings.translate',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: makeValidSummaryResultBody('published'),
          expiresAt: FUTURE_EXPIRES_AT,
        },
      });

      const out = await translationCopyResult.handler(ctx, { meetingId: MEETING_ID, runId: RUN_ID });
      expect(out.segments).toBe(3);
      expect(db.executed.some((q) => q.sql.includes('from "ludy_meetings"."meeting"') && q.sql.includes('for share'))).toBe(true);
      expect(db.executed.some((q) => q.sql.includes('pg_advisory_xact_lock_shared') && q.parameters[0] === `meetings.lines:${ORG_ID}:${MEETING_ID}`)).toBe(true);
    });

    it('translationCopyResult fails closed with 404 MEETING_NOT_FOUND when recorder FOR SHARE returns 0 rows due to concurrent deletion', async () => {
      const db = createMockTrx({
        openMeetingRows: [defaultOpenMeeting({ recorder_user_id: RECORDER_ID }), null],
        forShareMeetingRow: null,
      });
      const { ctx } = makeCommandCtx(db.trx, {
        userId: RECORDER_ID,
        vyResult: {
          status: 'ready',
          feature: 'meetings.translate',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: makeValidSummaryResultBody('published'),
          expiresAt: FUTURE_EXPIRES_AT,
        },
      });

      await expectDomainError(translationCopyResult.handler(ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'MEETING_NOT_FOUND', 404);
      expect(db.executed.some((q) => q.sql.includes('insert into "ludy_meetings"."translation"'))).toBe(false);
    });
  });

  describe('2. post-lock TOCTOU elimination across copyTranscript, summary copy, translateStart, transcriptTranslateStart, and transcriptTranslateStop', () => {
    it('copyTranscript acquires lockTranslation before reading transcript_segment and fails closed with 404 when meeting disappears post-lock', async () => {
      const db = createMockTrx({
        openMeetingRows: [defaultOpenMeeting(), null],
      });
      const { ctx } = makeCommandCtx(db.trx, {
        userId: ATTENDEE_ID,
        vyResult: {
          status: 'ready',
          feature: 'meetings.translate',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: makeValidTranscriptResultBody([{ id: LINE_1_ID, text: 'Dòng một: giá 100.000.' }]),
          expiresAt: FUTURE_EXPIRES_AT,
        },
      });

      await expectDomainError(translationCopyResult.handler(ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'MEETING_NOT_FOUND', 404);
      const lockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock(') && q.parameters[0] === `meetings.translate:${ORG_ID}:${ATTENDEE_ID}`);
      const postLockOpenIdx = db.executed.findIndex((q, idx) => idx > lockIdx && q.sql.includes('text_retention_date'));
      expect(lockIdx).toBeGreaterThanOrEqual(0);
      expect(postLockOpenIdx).toBeGreaterThan(lockIdx);
      expect(db.executed.some((q) => q.sql.includes('from "ludy_meetings"."transcript_segment"'))).toBe(false);
    });

    it('copyTranscript acquires lockTranslation before reading transcript_segment and drops stale kept parts whose hash no longer matches', async () => {
      const db = createMockTrx({
        transcriptRows: [
          { id: LINE_1_ID, text: 'Dòng một đã sửa.', stage: 'published' },
          { id: LINE_2_ID, text: 'Dòng hai: giá 200.000.', stage: 'published' },
        ],
        keptTranscriptRow: {
          source_run_id: RUN_ID,
          body: [
            // Stale hash for LINE_1_ID (from before edit/redaction) must not be carried forward.
            { k: LINE_1_ID, h: lineHash('Dòng một cũ có dữ liệu cá nhân.'), t: 'Old line 1', s: 'ok', c: [] },
          ],
        },
      });
      const { ctx } = makeCommandCtx(db.trx, {
        userId: ATTENDEE_ID,
        vyResult: {
          status: 'ready',
          feature: 'meetings.translate',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: makeValidTranscriptResultBody([{ id: LINE_2_ID, text: 'Dòng hai: giá 200.000.' }]),
          expiresAt: FUTURE_EXPIRES_AT,
        },
      });

      const out = await translationCopyResult.handler(ctx, { meetingId: MEETING_ID, runId: RUN_ID });
      expect(out).toEqual({ meetingId: MEETING_ID, stage: 'published', segments: 1, refused: 0, warned: 0 });
      const lockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock(') && q.parameters[0] === `meetings.translate:${ORG_ID}:${ATTENDEE_ID}`);
      const readIdx = db.executed.findIndex((q) => q.sql.includes('from "ludy_meetings"."transcript_segment"'));
      const insertQuery = db.executed.find((q) => q.sql.includes('insert into "ludy_meetings"."translation"'));
      expect(lockIdx).toBeGreaterThanOrEqual(0);
      expect(readIdx).toBeGreaterThan(lockIdx);
      expect(insertQuery).toBeDefined();
      const insertedJson = String(insertQuery?.parameters.find((p) => typeof p === 'string' && p.startsWith('[')) ?? '');
      expect(insertedJson).toContain(LINE_2_ID);
      expect(insertedJson).not.toContain('Old line 1');
    });

    it('translationCopyResult (summary) fails closed with 404 MEETING_NOT_FOUND when meeting expires post-lock', async () => {
      const db = createMockTrx({
        openMeetingRows: [
          defaultOpenMeeting({ text_day: '2026-12-21' }),
          // Text retention shortened while waiting for lockTranslation.
          defaultOpenMeeting({ text_day: '2026-12-20' }),
        ],
      });
      const { ctx } = makeCommandCtx(db.trx, {
        userId: ATTENDEE_ID,
        now: BEFORE_MIDNIGHT,
        vyResult: {
          status: 'ready',
          feature: 'meetings.translate',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: makeValidSummaryResultBody(),
          expiresAt: FUTURE_EXPIRES_AT,
        },
      });

      await expectDomainError(translationCopyResult.handler(ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'MEETING_NOT_FOUND', 404);
      expect(db.executed.some((q) => q.sql.includes('delete from "ludy_meetings"."translation"'))).toBe(false);
    });

    it('translateStart uses lockPublishedLines (zero FOR SHARE) for non-recorder readers, takes lockTranslation before reading summary source, and fails closed with 404 if meeting disappears post-lock', async () => {
      const db = createMockTrx({ openMeetingRows: [defaultOpenMeeting(), null] });
      const { ctx, runs } = makeCommandCtx(db.trx, { userId: ATTENDEE_ID });

      await expectDomainError(translateStart.handler(ctx, { meetingId: MEETING_ID, stage: 'published' }), 'MEETING_NOT_FOUND', 404);
      expect(runs).toHaveLength(0);
      expect(db.executed.some((q) => q.sql.includes('from "ludy_meetings"."meeting"') && q.sql.includes('for share'))).toBe(false);
      const publishedLockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock_shared') && q.parameters[0] === `meetings.lines:${ORG_ID}:${MEETING_ID}`);
      const lockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock(') && q.parameters[0] === `meetings.translate:${ORG_ID}:${ATTENDEE_ID}`);
      const postLockOpenIdx = db.executed.findIndex((q, idx) => idx > lockIdx && q.sql.includes('text_retention_date'));
      expect(publishedLockIdx).toBeGreaterThanOrEqual(0);
      expect(lockIdx).toBeGreaterThan(publishedLockIdx);
      expect(postLockOpenIdx).toBeGreaterThan(lockIdx);
      expect(db.executed.some((q) => q.sql.includes('from "ludy_meetings"."meeting_result"'))).toBe(false);
    });

    it('transcriptTranslateStop takes lockTranslation before verifying openMeeting and fails closed with 404 when deleted post-lock', async () => {
      const db = createMockTrx({ openMeetingRows: [null] });
      const { ctx, runs } = makeCommandCtx(db.trx, { userId: ATTENDEE_ID, latestRun: { runId: RUN_ID } });

      await expectDomainError(transcriptTranslateStop.handler(ctx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);
      expect(runs).toHaveLength(0);
      const lockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock(') && q.parameters[0] === `meetings.translate:${ORG_ID}:${ATTENDEE_ID}`);
      const openIdx = db.executed.findIndex((q) => q.sql.includes('text_retention_date'));
      expect(lockIdx).toBe(0);
      expect(openIdx).toBeGreaterThan(lockIdx);
    });

    it('transcriptTranslateStart uses lockPublishedLines (zero FOR SHARE) for non-recorder readers and verifies openMeeting post-lock', async () => {
      const db = createMockTrx({
        openMeetingRows: [defaultOpenMeeting(), null],
      });
      const { ctx, runs } = makeCommandCtx(db.trx, { userId: ATTENDEE_ID });

      await expectDomainError(transcriptTranslateStart.handler(ctx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);
      expect(runs).toHaveLength(0);
      expect(db.executed.some((q) => q.sql.includes('from "ludy_meetings"."meeting"') && q.sql.includes('for share'))).toBe(false);
      const publishedLockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock_shared'));
      const translateLockIdx = db.executed.findIndex((q) => q.sql.includes('pg_advisory_xact_lock('));
      const postLockOpenIdx = db.executed.findIndex((q, idx) => idx > translateLockIdx && q.sql.includes('text_retention_date'));
      expect(publishedLockIdx).toBeGreaterThanOrEqual(0);
      expect(translateLockIdx).toBeGreaterThan(publishedLockIdx);
      expect(postLockOpenIdx).toBeGreaterThan(translateLockIdx);
    });
  });

  describe('3. clockNow(ctx) retention boundaries and fail-closed expiresAt', () => {
    it('fails closed with 404 TRANSLATION_RESULT_NOT_FOUND when expiresAt is NaN, empty, non-string, or <= ctx.now', async () => {
      const invalidExpiries: unknown[] = [
        'not-a-date',
        '',
        null,
        1234567890,
        BEFORE_MIDNIGHT.toISOString(),
        new Date(BEFORE_MIDNIGHT.getTime() - 1).toISOString(),
      ];

      for (const expiresAt of invalidExpiries) {
        const db = createMockTrx({});
        const { ctx } = makeCommandCtx(db.trx, {
          userId: ATTENDEE_ID,
          now: BEFORE_MIDNIGHT,
          vyResult: {
            status: 'ready',
            feature: 'meetings.translate',
            subjectType: 'meeting',
            subjectId: MEETING_ID,
            body: makeValidSummaryResultBody(),
            expiresAt,
          },
        });
        await expectDomainError(translationCopyResult.handler(ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'TRANSLATION_RESULT_NOT_FOUND', 404);
      }
    });

    it('enforces ctx.now retention boundary across all translation queries and commands (23:59:59+07:00 passes, 00:00:00+07:00 fails closed with 404)', async () => {
      // Allowed at BEFORE_MIDNIGHT (2026-12-20 23:59:59+07:00 < 2026-12-21)
      {
        const db = createMockTrx({});
        const out = await translationSource.handler(makeQueryCtx(db.trx, { now: BEFORE_MIDNIGHT }), { meetingId: MEETING_ID, stage: 'published' });
        expect(out.segments).toHaveLength(3);
      }
      {
        const db = createMockTrx({});
        const out = await translationStatus.handler(makeQueryCtx(db.trx, { now: BEFORE_MIDNIGHT }), { meetingId: MEETING_ID, stage: 'published' });
        expect(out.enabled).toBe(true);
      }
      {
        const db = createMockTrx({});
        const out = await translationGet.handler(makeQueryCtx(db.trx, { now: BEFORE_MIDNIGHT }), { meetingId: MEETING_ID });
        expect(out.translations).toEqual([]);
      }
      {
        const db = createMockTrx({});
        const out = await transcriptTranslationStatus.handler(makeQueryCtx(db.trx, { now: BEFORE_MIDNIGHT }), { meetingId: MEETING_ID });
        expect(out.lines).toBe(2);
      }
      {
        const db = createMockTrx({});
        const out = await transcriptTranslationGet.handler(makeQueryCtx(db.trx, { now: BEFORE_MIDNIGHT }), { meetingId: MEETING_ID });
        expect(out.stage).toBe('published');
      }
      {
        const db = createMockTrx({});
        const out = await transcriptTranslationSource.handler(makeQueryCtx(db.trx, { now: BEFORE_MIDNIGHT }), { meetingId: MEETING_ID, lineIds: [LINE_1_ID] });
        expect(out.lines).toHaveLength(1);
      }
      {
        const db = createMockTrx({});
        const { ctx } = makeCommandCtx(db.trx, { now: BEFORE_MIDNIGHT });
        const out = await translateStart.handler(ctx, { meetingId: MEETING_ID, stage: 'published' });
        expect(out.runId).toBe(RUN_ID);
      }
      {
        const db = createMockTrx({});
        const { ctx } = makeCommandCtx(db.trx, { now: BEFORE_MIDNIGHT });
        const out = await transcriptTranslateStart.handler(ctx, { meetingId: MEETING_ID });
        expect(out.runId).toBe(RUN_ID);
      }
      {
        const db = createMockTrx({});
        const { ctx } = makeCommandCtx(db.trx, { now: BEFORE_MIDNIGHT, latestRun: { runId: RUN_ID } });
        const out = await transcriptTranslateStop.handler(ctx, { meetingId: MEETING_ID });
        expect(out.stopped).toBe(true);
      }

      // Expired at AT_MIDNIGHT (2026-12-21 00:00:00+07:00 >= 2026-12-21) -> 404 MEETING_NOT_FOUND everywhere
      await expectDomainError(
        translationSource.handler(makeQueryCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }), { meetingId: MEETING_ID, stage: 'published' }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        translationStatus.handler(makeQueryCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }), { meetingId: MEETING_ID, stage: 'published' }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        translationGet.handler(makeQueryCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }), { meetingId: MEETING_ID }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        transcriptTranslationStatus.handler(makeQueryCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }), { meetingId: MEETING_ID }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        transcriptTranslationGet.handler(makeQueryCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }), { meetingId: MEETING_ID }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        transcriptTranslationSource.handler(makeQueryCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }), { meetingId: MEETING_ID, lineIds: [LINE_1_ID] }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        translateStart.handler(makeCommandCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }).ctx, { meetingId: MEETING_ID, stage: 'published' }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        transcriptTranslateStart.handler(makeCommandCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }).ctx, { meetingId: MEETING_ID }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        transcriptTranslateStop.handler(makeCommandCtx(createMockTrx({}).trx, { now: AT_MIDNIGHT }).ctx, { meetingId: MEETING_ID }),
        'MEETING_NOT_FOUND',
        404,
      );
      await expectDomainError(
        translationCopyResult.handler(
          makeCommandCtx(createMockTrx({}).trx, {
            now: AT_MIDNIGHT,
            vyResult: {
              status: 'ready',
              feature: 'meetings.translate',
              subjectType: 'meeting',
              subjectId: MEETING_ID,
              body: makeValidSummaryResultBody(),
              expiresAt: FUTURE_EXPIRES_AT,
            },
          }).ctx,
          { meetingId: MEETING_ID, runId: RUN_ID },
        ),
        'MEETING_NOT_FOUND',
        404,
      );
    });
  });

  describe('4. missing-meeting 404 (no raw NoResultError 500)', () => {
    it('translationStatus throws 404 MEETING_NOT_FOUND instead of NoResultError when meeting disappears after openMeeting', async () => {
      const db = createMockTrx({
        openMeetingRows: [defaultOpenMeeting()],
        meetingMetaRows: [null],
      });
      await expectDomainError(
        translationStatus.handler(makeQueryCtx(db.trx), { meetingId: MEETING_ID, stage: 'published' }),
        'MEETING_NOT_FOUND',
        404,
      );
    });

    it('translationGet throws 404 MEETING_NOT_FOUND instead of NoResultError when meeting disappears after openMeeting', async () => {
      const db = createMockTrx({
        openMeetingRows: [defaultOpenMeeting()],
        meetingMetaRows: [null],
      });
      await expectDomainError(
        translationGet.handler(makeQueryCtx(db.trx), { meetingId: MEETING_ID }),
        'MEETING_NOT_FOUND',
        404,
      );
    });
  });

  describe('5. N+1 source-read memoization and corrupt row.body JSONB validation in translationGet', () => {
    it('memoizes readTranslationSource per stage across multiple target languages and falls back to [] on corrupt row.body', async () => {
      const validSegments = [
        { key: 'summary', text: 'Agreed price 1,250,000.', state: 'ok' as const, codes: [] },
        { key: 'decision:0', text: 'Keep old price', state: 'ok' as const, codes: [] },
        { key: `item:${ITEM_1_ID}`, text: 'Send quote', state: 'ok' as const, codes: [] },
      ];
      const currentHash = translationHash([
        { key: 'summary', text: 'Chốt giá 1.250.000.' },
        { key: 'decision:0', text: 'Giữ giá cũ' },
        { key: `item:${ITEM_1_ID}`, text: 'Gửi báo giá' },
      ]);

      const db = createMockTrx({
        summaryByStage: {
          published: { summary: 'Chốt giá 1.250.000.', decisions: ['Giữ giá cũ'] },
          draft: null,
        },
        actionItemsByStage: {
          published: [{ id: ITEM_1_ID, title: 'Gửi báo giá' }],
          draft: [],
        },
        translationRows: [
          { source_stage: 'published', target_language: 'en', source_hash: currentHash, body: validSegments, created_at: '2026-12-20T10:00:00Z' },
          // Corrupt element shape (extra strictObject property + invalid key)
          { source_stage: 'published', target_language: 'zh', source_hash: currentHash, body: [{ key: 'bad-key', text: 'x', state: 'ok', codes: [], extra: 1 }], created_at: '2026-12-20T10:01:00Z' },
          // Non-array JSONB
          { source_stage: 'published', target_language: 'ja', source_hash: currentHash, body: { broken: true }, created_at: '2026-12-20T10:02:00Z' },
          // Two draft rows where draft summary is empty (TRANSLATION_NOTHING) -> cached null avoids 2nd DB read
          { source_stage: 'draft', target_language: 'en', source_hash: currentHash, body: validSegments, created_at: '2026-12-20T10:03:00Z' },
          { source_stage: 'draft', target_language: 'zh', source_hash: currentHash, body: validSegments, created_at: '2026-12-20T10:04:00Z' },
        ],
      });

      const out = await translationGet.handler(makeQueryCtx(db.trx, { userId: RECORDER_ID }), { meetingId: MEETING_ID });
      expect(out.translations).toHaveLength(5);

      const pubEn = out.translations.find((t) => t.stage === 'published' && t.to === 'en');
      const pubZh = out.translations.find((t) => t.stage === 'published' && t.to === 'zh');
      const pubJa = out.translations.find((t) => t.stage === 'published' && t.to === 'ja');
      const draftEn = out.translations.find((t) => t.stage === 'draft' && t.to === 'en');
      const draftZh = out.translations.find((t) => t.stage === 'draft' && t.to === 'zh');

      expect(pubEn).toMatchObject({ stale: false, segments: validSegments });
      expect(pubZh).toMatchObject({ stale: false, segments: [] });
      expect(pubJa).toMatchObject({ stale: false, segments: [] });
      expect(draftEn).toMatchObject({ stale: true, segments: validSegments });
      expect(draftZh).toMatchObject({ stale: true, segments: validSegments });

      // Memoized per stage: 2 unique stages (published + draft) across 5 rows -> exactly 2 reads of meeting_result and action_item.
      const resultReads = db.executed.filter((q) => q.sql.includes('from "ludy_meetings"."meeting_result"'));
      const itemReads = db.executed.filter((q) => q.sql.includes('from "ludy_meetings"."action_item"'));
      expect(resultReads).toHaveLength(2);
      expect(itemReads).toHaveLength(2);
    });
  });

  describe('6. bounded query limits, single meeting reads in transcript status/get, and setTranslationTargets deduplication', () => {
    it('bounds action_item, transcript_segment, and translation queries with explicit SQL LIMIT clauses', async () => {
      const db1 = createMockTrx({});
      await readTranslationSource(db1.trx, ORG_ID, RECORDER_ID, MEETING_ID, 'published', 'en', BEFORE_MIDNIGHT);
      const itemQuery = db1.executed.find((q) => q.sql.includes('from "ludy_meetings"."action_item"'));
      expect(itemQuery?.sql).toMatch(/\blimit\s+\$\d+/i);
      expect(itemQuery?.parameters).toContain(TRANSLATION_ACTION_ITEMS_LIMIT);
      expect(TRANSLATION_ACTION_ITEMS_LIMIT).toBe(ITEMS_PER_MEETING_MAX);

      const oversizedTranscript = Array.from({ length: TRANSCRIPT_TRANSLATE_LINES_MAX + 5 }, (_, i) => ({
        id: makeUuid(i + 1),
        text: `Line ${i + 1}`,
        stage: 'published' as const,
      }));
      const db2 = createMockTrx({ transcriptRows: oversizedTranscript });
      const read = await readTranscriptLines(db2.trx, ORG_ID, MEETING_ID, 'en', BEFORE_MIDNIGHT);
      const segmentQuery = db2.executed.find((q) => q.sql.includes('from "ludy_meetings"."transcript_segment"'));
      expect(segmentQuery?.sql).toMatch(/\blimit\s+\$\d+/i);
      expect(segmentQuery?.parameters).toContain(TRANSLATION_TRANSCRIPT_SEGMENTS_LIMIT);
      expect(TRANSLATION_TRANSCRIPT_SEGMENTS_LIMIT).toBe(TRANSCRIPT_TRANSLATE_LINES_MAX * 2);
      expect(read?.lines).toHaveLength(TRANSCRIPT_TRANSLATE_LINES_MAX);

      const db3 = createMockTrx({});
      await translationGet.handler(makeQueryCtx(db3.trx), { meetingId: MEETING_ID });
      const translationQuery = db3.executed.find((q) => q.sql.includes('from "ludy_meetings"."translation"'));
      expect(translationQuery?.sql).toMatch(/\blimit\s+\$\d+/i);
      expect(translationQuery?.parameters).toContain(TRANSLATION_ROWS_READ_LIMIT);
      expect(TRANSLATION_ROWS_READ_LIMIT).toBe(TRANSLATION_STAGES.length * TRANSLATION_TARGETS.length);
    });

    it('transcriptTranslationStatus and transcriptTranslationGet read openMeeting and meeting.language once each (no redundant double reads)', async () => {
      const dbStatus = createMockTrx({});
      const status = await transcriptTranslationStatus.handler(makeQueryCtx(dbStatus.trx), { meetingId: MEETING_ID });
      expect(status.lines).toBe(2);
      expect(dbStatus.executed.filter((q) => q.sql.includes('text_retention_date'))).toHaveLength(1);
      expect(dbStatus.executed.filter((q) => q.sql.includes('from "ludy_meetings"."meeting"') && q.sql.includes('"language"'))).toHaveLength(1);

      const dbStatusEmpty = createMockTrx({ transcriptRows: [] });
      const emptyStatus = await transcriptTranslationStatus.handler(makeQueryCtx(dbStatusEmpty.trx), { meetingId: MEETING_ID });
      expect(emptyStatus).toMatchObject({ enabled: false, reason: 'nothing', stage: null, from: 'vi', to: 'en' });
      expect(dbStatusEmpty.executed.filter((q) => q.sql.includes('text_retention_date'))).toHaveLength(1);
      expect(dbStatusEmpty.executed.filter((q) => q.sql.includes('from "ludy_meetings"."meeting"') && q.sql.includes('"language"'))).toHaveLength(1);

      const dbGet = createMockTrx({});
      const view = await transcriptTranslationGet.handler(makeQueryCtx(dbGet.trx), { meetingId: MEETING_ID });
      expect(view.stage).toBe('published');
      expect(dbGet.executed.filter((q) => q.sql.includes('text_retention_date'))).toHaveLength(1);
      expect(dbGet.executed.filter((q) => q.sql.includes('from "ludy_meetings"."meeting"') && q.sql.includes('"language"'))).toHaveLength(1);

      const dbGetEmpty = createMockTrx({ transcriptRows: [] });
      const emptyView = await transcriptTranslationGet.handler(makeQueryCtx(dbGetEmpty.trx), { meetingId: MEETING_ID });
      expect(emptyView).toEqual({ meetingId: MEETING_ID, stage: null, from: 'vi', to: 'en', parts: [] });
      expect(dbGetEmpty.executed.filter((q) => q.sql.includes('text_retention_date'))).toHaveLength(1);
      expect(dbGetEmpty.executed.filter((q) => q.sql.includes('from "ludy_meetings"."meeting"') && q.sql.includes('"language"'))).toHaveLength(1);
    });

    it('setTranslationTargets deduplicates targets while preserving order and ignores non-flagged values', () => {
      setTranslationTargets(['zh', 'ja', 'zh', 'ko', 'ja', 'en' as unknown as TranslationFlaggedTarget, 'vi' as unknown as TranslationFlaggedTarget]);
      expect(translationTargets('vi')).toEqual(['en', 'zh', 'ja', 'ko']);
      expect(translationTargets('en')).toEqual(['vi', 'zh', 'ja', 'ko']);
      expect(translationTargets('vi').length).toBeLessThanOrEqual(TRANSLATION_TARGETS.length);
    });
  });
});
