// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/summary.ts (#11083):
//   1. readRunBody fail-closed on unparseable/NaN/expired expiresAt and case-insensitive subjectId comparison
//   2. Deterministic clockNow(ctx) in summaryCopyResult (Vietnam UTC+7 parseWhen & expiry), notesPreview, speakerSuggestions, chaptersCopyResult, and notesMinutesApply
//   3. Single batched action_item insert guarded by items.length > 0 in summaryCopyResult (no N+1 loop, strictly sequential queries)
//   4. Safe ::int[] bounds in chaptersCopyResult (short-circuit 409 CHAPTERS_STALE without SQL) and Unicode code-point 8000-char enforcement in summaryCopyResult & notesMinutesApply
//   5. Bounded deduplicated meeting_reader / member_profiles reads, userId dedup in matchAttendee, check-before-delete for non-tainted drafts, and 0-row FOR NO KEY UPDATE 403 vs 404 disambiguation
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
import { ITEMS_PER_MEETING_MAX, RESULT_SUMMARY_MAX, type MeetingSummaryTemplate, type TemplateSection } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { notesFingerprint } from '../src/notes-minutes.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';
import {
  SUMMARY_PROFILES_BATCH,
  SUMMARY_READERS_MAX,
  chaptersCopyResult,
  clockNow,
  codePointLength,
  matchAttendee,
  notesMinutesApply,
  notesPreview,
  speakerSuggestions,
  summaryCopyResult,
  validChapterSeconds,
} from '../src/summary.ts';
import { transcriptSourceKey } from '../src/transcript.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-00000000010a';
const OTHER_USER_ID = '00000000-0000-7000-8000-00000000010b';
const READER_LAN_ID = '00000000-0000-7000-8000-00000000010c';
const READER_NAM_ID = '00000000-0000-7000-8000-00000000010d';
const MEETING_ID = '00000000-0000-7000-8000-00000000020a';
const OTHER_MEETING_ID = '00000000-0000-7000-8000-00000000020b';
const RUN_ID = '00000000-0000-7000-8000-000000000301';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  started_at: Date | null;
  summary_template: MeetingSummaryTemplate;
  minutes_template_sections: TemplateSection[] | null;
  minutes_template_hash: string | null;
  text_day: string | null;
}

interface MockRunResult {
  status: string;
  feature: string;
  subjectType: string;
  subjectId: string;
  body: string | null;
  expiresAt: string;
}

interface MockSegment {
  id: string;
  start_seconds: string;
  end_seconds: string;
  speaker_label: string;
  text: string;
  stage: 'draft' | 'published';
  corrected: boolean;
  source: 'ludy';
}

interface MockProfile {
  user_id: string;
  email: string;
  display_name: string | null;
}

interface MockDbState {
  preMeetingRow?: MockMeetingRow | null;
  lockedMeetingRow?: MockMeetingRow | null;
  postLockMeetingRow?: MockMeetingRow | null;
  runResult?: MockRunResult | null;
  segments?: MockSegment[];
  noteBody?: string | null;
  readers?: Array<{ user_id: string }>;
  profiles?: MockProfile[];
  alreadyCopied?: boolean;
  hasNonTaintedSummaryDraft?: boolean;
  hasTaintedSummaryDraft?: boolean;
  hasNonTaintedChapterDraft?: boolean;
  hasTaintedChapterDraft?: boolean;
  hasPublishedResult?: boolean;
  existingItemCount?: number;
  anchoredSeconds?: number[];
  vyAllowed?: boolean;
}

function defaultMeeting(overrides: Partial<MockMeetingRow> = {}): MockMeetingRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    started_at: new Date('2026-11-10T03:00:00.000Z'),
    summary_template: 'general',
    minutes_template_sections: null,
    minutes_template_hash: null,
    text_day: '2099-11-10',
    ...overrides,
  };
}

function defaultSegments(): MockSegment[] {
  return [
    {
      id: '00000000-0000-7000-8000-000000000401',
      start_seconds: '0',
      end_seconds: '10',
      speaker_label: 'Speaker 1',
      text: 'Chào mọi người',
      stage: 'draft',
      corrected: false,
      source: 'ludy',
    },
    {
      id: '00000000-0000-7000-8000-000000000402',
      start_seconds: '10',
      end_seconds: '20',
      speaker_label: 'Speaker 1',
      text: 'Bàn về báo giá',
      stage: 'draft',
      corrected: false,
      source: 'ludy',
    },
  ];
}

function sourceKeyFor(segments: readonly MockSegment[], noteBody: string | null = null): string {
  const shown = segments.some((s) => s.stage === 'draft') ? segments.filter((s) => s.stage === 'draft') : segments;
  return transcriptSourceKey(
    shown.map((s) => ({
      startSeconds: Number(s.start_seconds),
      endSeconds: Number(s.end_seconds),
      speakerLabel: s.speaker_label,
      text: s.text,
    })),
    noteBody,
  );
}

function createHarness(
  initial: MockDbState = {},
  opts: {
    actor?: CommandContext['actor'];
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const actionItemInserts: CompiledQuery[] = [];
  const chapterAnchorQueries: CompiledQuery[] = [];
  const readerQueries: CompiledQuery[] = [];
  const profileBatchInputs: string[][] = [];
  let unlockedMeetingReadCount = 0;
  let inFlightQueries = 0;
  let maxConcurrentQueries = 0;

  const segments = initial.segments ?? defaultSegments();
  const readers = initial.readers ?? [];
  const profiles = initial.profiles ?? [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlightQueries += 1;
      maxConcurrentQueries = Math.max(maxConcurrentQueries, inFlightQueries);
      try {
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
          events.push('lock_meeting_share');
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for no key update')) {
          events.push('lock_recorder_meeting');
          const row = initial.lockedMeetingRow !== undefined ? initial.lockedMeetingRow : (initial.preMeetingRow ?? defaultMeeting());
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"')) {
          unlockedMeetingReadCount += 1;
          events.push('open_meeting');
          const row =
            unlockedMeetingReadCount > 1 && initial.postLockMeetingRow !== undefined
              ? initial.postLockMeetingRow
              : initial.preMeetingRow !== undefined
                ? initial.preMeetingRow
                : defaultMeeting();
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('ctx_vy_use()')) {
          events.push('ctx_vy_use');
          return { rows: [{ ok: initial.vyAllowed ?? true }] as R[] };
        }

        if (lower.includes('from ludy_meetings.transcript_segment') && lower.includes('any(')) {
          events.push('chapters_anchor_check');
          chapterAnchorQueries.push(compiled);
          const seconds = initial.anchoredSeconds ?? segments.map((s) => Math.floor(Number(s.start_seconds)));
          const requested = Array.isArray(compiled.parameters[2]) ? (compiled.parameters[2] as number[]) : [];
          const reqSet = new Set(requested);
          return { rows: [...new Set(seconds)].filter((s) => reqSet.has(s)).map((second) => ({ second })) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment"') && lower.includes('distinct')) {
          events.push('draft_labels');
          const labels = [...new Set(segments.filter((s) => s.stage === 'draft').map((s) => s.speaker_label))].sort();
          return { rows: labels.map((speaker_label) => ({ speaker_label })) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
          if (lower.includes('select "id"') && lower.includes('limit')) {
            events.push('notes_minutes_has_transcript');
            return { rows: segments.length > 0 ? ([{ id: segments[0]!.id }] as R[]) : ([] as R[]) };
          }
          events.push('read_transcript_segments');
          return { rows: segments as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_note"')) {
          events.push('read_meeting_note');
          return { rows: initial.noteBody !== undefined && initial.noteBody !== null ? ([{ body: initial.noteBody }] as R[]) : ([] as R[]) };
        }

        if (lower.includes('union all') && lower.includes('source_run_id')) {
          events.push('check_summary_already_copied');
          return { rows: initial.alreadyCopied ? ([{ id: 'copied-1' }] as R[]) : ([] as R[]) };
        }

        if (lower.includes('from "ludy_meetings"."meeting_result"') && lower.includes('"stage" =') && !lower.includes('delete')) {
          if (lower.includes('"tainted" =')) {
            events.push('check_non_tainted_summary_draft');
            return { rows: initial.hasNonTaintedSummaryDraft ? ([{ id: 'draft-mine' }] as R[]) : ([] as R[]) };
          }
          if (lower.includes('for no key update')) {
            events.push('lock_summary_draft');
            return { rows: [] as R[] };
          }
          events.push('read_meeting_result');
          const stageParam = compiled.parameters[2];
          if (stageParam === 'published') {
            return { rows: initial.hasPublishedResult ? ([{ id: 'pub-1' }] as R[]) : ([] as R[]) };
          }
          return { rows: initial.hasNonTaintedSummaryDraft || initial.hasTaintedSummaryDraft ? ([{ id: 'draft-1' }] as R[]) : ([] as R[]) };
        }

        if (lower.includes('delete from "ludy_meetings"."meeting_result"')) {
          events.push('delete_tainted_summary_draft');
          return { rows: [] as R[] };
        }

        if (lower.includes('insert into "ludy_meetings"."meeting_result"')) {
          events.push('insert_summary_draft');
          return { rows: [] as R[] };
        }

        if (lower.includes('delete from "ludy_meetings"."action_item"')) {
          events.push('delete_tainted_action_items');
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."action_item"') && lower.includes('count(*)')) {
          events.push('count_action_items');
          return { rows: [{ n: initial.existingItemCount ?? 0 }] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."action_item"') && lower.includes('for no key update')) {
          events.push('lock_action_items');
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."action_item"') && lower.includes('"stage" =') && !lower.includes('delete')) {
          events.push('check_published_action_item');
          return { rows: initial.hasPublishedResult ? ([{ id: 'pub-item-1' }] as R[]) : ([] as R[]) };
        }

        if (lower.includes('insert into "ludy_meetings"."action_item"')) {
          events.push('insert_action_items');
          actionItemInserts.push(compiled);
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_reader"')) {
          events.push('read_meeting_readers');
          readerQueries.push(compiled);
          const limit = typeof compiled.parameters[compiled.parameters.length - 1] === 'number'
            ? (compiled.parameters[compiled.parameters.length - 1] as number)
            : readers.length;
          return { rows: readers.slice(0, limit) as R[] };
        }

        if (lower.includes('ludy_kernel.member_profiles')) {
          events.push('read_member_profiles');
          const requested = Array.isArray(compiled.parameters[0]) ? (compiled.parameters[0] as string[]) : [];
          profileBatchInputs.push([...requested]);
          const wanted = new Set(requested.map((id) => id.trim().toLowerCase()));
          const matched = profiles.filter((p) => wanted.has(p.user_id.trim().toLowerCase()));
          return { rows: matched as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_chapter"') && lower.includes('source_run_id')) {
          events.push('check_chapters_already_copied');
          return { rows: initial.alreadyCopied ? ([{ id: 'chap-copied-1' }] as R[]) : ([] as R[]) };
        }

        if (lower.includes('from "ludy_meetings"."meeting_chapter"') && lower.includes('"tainted" =') && !lower.includes('delete')) {
          events.push('check_non_tainted_chapter_draft');
          return { rows: initial.hasNonTaintedChapterDraft ? ([{ id: 'chap-mine' }] as R[]) : ([] as R[]) };
        }

        if (lower.includes('delete from "ludy_meetings"."meeting_chapter"')) {
          events.push('delete_tainted_chapter_draft');
          return { rows: [] as R[] };
        }

        if (lower.includes('insert into "ludy_meetings"."meeting_chapter"')) {
          events.push('insert_chapter_draft');
          return { rows: [] as R[] };
        }

        throw new Error(`Unexpected SQL in summary-hardening mock: ${compiled.sql}`);
      } finally {
        inFlightQueries -= 1;
      }
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented in mock');
    }) as DatabaseConnection['streamQuery'],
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
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  const actor: CommandContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };

  const query = async <O>(name: string): Promise<O> => {
    if (name === 'kernel.member_vy.result.get') {
      events.push('query_member_vy_result');
      if (initial.runResult === null) {
        throw new DomainError('RESULT_NOT_FOUND', 404, 'Result not found');
      }
      return { status: 'ok', value: initial.runResult } as O;
    }
    throw new Error(`Unexpected ctx.query in mock: ${name}`);
  };

  const baseCtx = {
    trx: db as unknown as Transaction<Database>,
    orgId: ORG_ID,
    actor,
    role: 'member' as const,
    audit: (facts: Record<string, unknown>) => {
      audits.push(facts);
    },
    installed: () => true,
    query,
  };

  const ctx = (opts.omitNow ? baseCtx : { ...baseCtx, now: opts.now ?? new Date('2026-11-10T10:00:00.000Z') }) as unknown as CommandContext & QueryContext;

  return {
    ctx,
    queries,
    events,
    audits,
    actionItemInserts,
    chapterAnchorQueries,
    readerQueries,
    profileBatchInputs,
    getMaxConcurrentQueries: () => maxConcurrentQueries,
  };
}

async function expectDomainError(promise: Promise<unknown>, code: string, status: number): Promise<DomainError> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(DomainError);
    const domainError = error as DomainError;
    expect(domainError.code).toBe(code);
    expect(domainError.status).toBe(status);
    return domainError;
  }
  throw new Error(`Expected DomainError ${code} (${status}) but promise resolved`);
}

beforeEach(() => {
  setSummaryEnabled(true);
});

afterEach(() => {
  setSummaryEnabled(false);
});

describe('summary.ts pure hardening helpers (#11083)', () => {
  it('codePointLength counts Unicode code points matching PostgreSQL char_length', () => {
    expect(codePointLength('')).toBe(0);
    expect(codePointLength('Xin chào')).toBe(8);
    expect(codePointLength('😀')).toBe(1);
    expect('😀'.repeat(5000).length).toBe(10000);
    expect(codePointLength('😀'.repeat(5000))).toBe(5000);
    expect(codePointLength('😀'.repeat(RESULT_SUMMARY_MAX))).toBe(RESULT_SUMMARY_MAX);
    expect(codePointLength('😀'.repeat(RESULT_SUMMARY_MAX + 1))).toBe(RESULT_SUMMARY_MAX + 1);
    expect(codePointLength('\ud800')).toBe(1);
  });

  it('validChapterSeconds keeps only deduplicated non-negative PostgreSQL int4 safe integers', () => {
    expect(validChapterSeconds([-1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2_147_483_648, Number.MAX_SAFE_INTEGER])).toEqual([]);
    expect(validChapterSeconds([0, 10, 10, 2_147_483_647, -5, 2_147_483_648, 20, 0])).toEqual([0, 10, 2_147_483_647, 20]);
  });

  it('matchAttendee deduplicates people by userId (case-insensitive) instead of returning null on duplicates', () => {
    const duplicateSameCase = [
      { userId: READER_LAN_ID, name: 'Nguyễn Thị Lan' },
      { userId: READER_LAN_ID, name: 'Nguyễn Thị Lan' },
      { userId: READER_NAM_ID, name: 'Trần Văn Nam' },
    ];
    expect(matchAttendee('Lan', duplicateSameCase)).toBe(READER_LAN_ID);

    const duplicateMixedCase = [
      { userId: READER_LAN_ID.toLowerCase(), name: 'Nguyễn Thị Lan' },
      { userId: `  ${READER_LAN_ID.toUpperCase()}  `, name: 'Nguyễn Thị Lan' },
      { userId: '', name: 'Lan' },
    ];
    expect(matchAttendee('Lan', duplicateMixedCase)).toBe(READER_LAN_ID.toLowerCase());

    const twoDistinctPeople = [
      { userId: READER_LAN_ID, name: 'Nguyễn Thị Lan' },
      { userId: OTHER_USER_ID, name: 'Lê Lan' },
    ];
    expect(matchAttendee('Lan', twoDistinctPeople)).toBeNull();
  });

  it('clockNow validates injected Date and falls back cleanly on missing/invalid/out-of-range dates', () => {
    const valid = new Date('2026-11-10T10:00:00.000Z');
    const stubTrx = {} as QueryContext['trx'];
    expect(clockNow({ trx: stubTrx, orgId: ORG_ID, now: valid })).toBe(valid);
    expect(Number.isFinite(clockNow({ trx: stubTrx, orgId: ORG_ID }).getTime())).toBe(true);
    expect(Number.isFinite(clockNow({ trx: stubTrx, orgId: ORG_ID, now: new Date('invalid') }).getTime())).toBe(true);
    expect(clockNow({ trx: stubTrx, orgId: ORG_ID, now: new Date('9999-12-31T23:00:00.000Z') }).getTime()).not.toBe(
      Date.parse('9999-12-31T23:00:00.000Z'),
    );
  });
});

describe('readRunBody fail-closed expiry & case-insensitive subjectId (#11083)', () => {
  it('fails closed with SUMMARY_RESULT_NOT_FOUND when expiresAt is unparseable or empty', async () => {
    const segments = defaultSegments();
    const validBody = JSON.stringify({
      summary: 'Tóm tắt ngắn.',
      decisions: [],
      items: [],
      dropped: 0,
      sourceKey: sourceKeyFor(segments),
    });

    for (const badExpiry of ['not-a-date', '', '2026-11-10T10:00:00.000Z']) {
      const h = createHarness(
        {
          segments,
          runResult: {
            status: 'ready',
            feature: 'meetings.summary',
            subjectType: 'meeting',
            subjectId: MEETING_ID,
            body: validBody,
            expiresAt: badExpiry,
          },
        },
        { now: new Date('2026-11-10T10:00:00.000Z') },
      );
      await expectDomainError(
        summaryCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
        'SUMMARY_RESULT_NOT_FOUND',
        404,
      );
      expect(h.events).not.toContain('delete_tainted_summary_draft');
      expect(h.events).not.toContain('insert_summary_draft');
    }
  });

  it('matches result.subjectId against meetingId case-insensitively across summaryCopyResult, notesPreview, speakerSuggestions, and chaptersCopyResult', async () => {
    const segments = defaultSegments();
    const summaryBody = JSON.stringify({
      summary: 'Tóm tắt.',
      decisions: [],
      items: [],
      speakers: [{ label: 'Speaker 1', name: 'Nguyễn Thị Lan', seconds: 0 }],
      dropped: 0,
      sourceKey: sourceKeyFor(segments),
    });

    const hCopy = createHarness({
      segments,
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID.toUpperCase(),
        body: summaryBody,
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    const copied = await summaryCopyResult.handler(hCopy.ctx, { meetingId: MEETING_ID.toLowerCase(), runId: RUN_ID });
    expect(copied).toEqual({ meetingId: MEETING_ID.toLowerCase(), decisions: 0, items: 0, dropped: 0 });

    const enhancedBody = JSON.stringify({
      enhanced: { sections: [{ key: null, lines: [{ own: true, text: 'Ghi chú gốc', seconds: null }] }] },
      summary: '',
      decisions: [],
      items: [],
      dropped: 0,
      sourceKey: sourceKeyFor(segments, 'Ghi chú gốc'),
    });
    const hPreview = createHarness({
      segments,
      noteBody: 'Ghi chú gốc',
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID.toUpperCase(),
        body: enhancedBody,
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    const preview = await notesPreview.handler(hPreview.ctx, { meetingId: MEETING_ID.toLowerCase(), runId: RUN_ID });
    expect(preview.runId).toBe(RUN_ID);

    const hSuggest = createHarness({
      segments,
      readers: [{ user_id: READER_LAN_ID }],
      profiles: [
        { user_id: RECORDER_ID, email: 'ha@example.com', display_name: 'Hà' },
        { user_id: READER_LAN_ID, email: 'lan@example.com', display_name: 'Nguyễn Thị Lan' },
      ],
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID.toUpperCase(),
        body: summaryBody,
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    const suggested = await speakerSuggestions.handler(hSuggest.ctx, { meetingId: MEETING_ID.toLowerCase(), runId: RUN_ID });
    expect(suggested.suggestions).toEqual([{ label: 'Speaker 1', name: 'Nguyễn Thị Lan', seconds: 0 }]);

    const chaptersBody = JSON.stringify({
      chapters: [{ title: 'Mở đầu', startSeconds: 0 }],
      dropped: 0,
      sourceKey: sourceKeyFor(segments),
    });
    const hChapters = createHarness({
      segments,
      runResult: {
        status: 'ready',
        feature: 'meetings.chapters',
        subjectType: 'meeting',
        subjectId: MEETING_ID.toUpperCase(),
        body: chaptersBody,
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    const chCopied = await chaptersCopyResult.handler(hChapters.ctx, { meetingId: MEETING_ID.toLowerCase(), runId: RUN_ID });
    expect(chCopied).toEqual({ meetingId: MEETING_ID.toLowerCase(), chapters: 1, dropped: 0 });

    const hWrong = createHarness({
      segments,
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: OTHER_MEETING_ID,
        body: summaryBody,
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    await expectDomainError(
      summaryCopyResult.handler(hWrong.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'SUMMARY_RESULT_NOT_FOUND',
      404,
    );
  });
});

describe('deterministic ctx.now clocks (#11083)', () => {
  it('summaryCopyResult uses ctx.now in Vietnam UTC+7 for parseWhen when started_at is null', async () => {
    const segments = defaultSegments();
    // 2026-11-10T17:30:00Z is 2026-11-11T00:30:00+07:00 in Vietnam, so "ngày mai" is 2026-11-12.
    const injectedNow = new Date('2026-11-10T17:30:00.000Z');
    const h = createHarness(
      {
        preMeetingRow: defaultMeeting({ started_at: null }),
        segments,
        readers: [{ user_id: READER_LAN_ID }],
        profiles: [
          { user_id: RECORDER_ID, email: 'ha@example.com', display_name: 'Hà' },
          { user_id: READER_LAN_ID, email: 'lan@example.com', display_name: 'Nguyễn Thị Lan' },
        ],
        runResult: {
          status: 'ready',
          feature: 'meetings.summary',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: JSON.stringify({
            summary: 'Tóm tắt.',
            decisions: [],
            items: [{ title: 'Gửi hợp đồng', who: 'Lan', when: 'ngày mai', seconds: 10 }],
            dropped: 0,
            sourceKey: sourceKeyFor(segments),
          }),
          expiresAt: '2026-11-11T00:00:00.000Z',
        },
      },
      { now: injectedNow },
    );

    const out = await summaryCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID });
    expect(out.items).toBe(1);
    expect(h.actionItemInserts).toHaveLength(1);
    expect(h.actionItemInserts[0]!.parameters).toContain('2026-11-12');
    expect(h.actionItemInserts[0]!.parameters).toContain(READER_LAN_ID);
  });

  it('notesPreview and speakerSuggestions honor injected ctx.now for expiry and text retention', async () => {
    const segments = defaultSegments();
    const enhancedBody = JSON.stringify({
      enhanced: { sections: [{ key: null, lines: [{ own: true, text: 'Ý chính', seconds: null }] }] },
      summary: '',
      decisions: [],
      items: [],
      dropped: 0,
      sourceKey: sourceKeyFor(segments, 'Ý chính'),
    });

    // Expires at 2026-11-11T00:00:00Z; before expiry succeeds, at expiry fails closed.
    const hPreviewOk = createHarness(
      {
        segments,
        noteBody: 'Ý chính',
        runResult: {
          status: 'ready',
          feature: 'meetings.summary',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: enhancedBody,
          expiresAt: '2026-11-11T00:00:00.000Z',
        },
      },
      { now: new Date('2026-11-10T23:59:59.000Z') },
    );
    expect((await notesPreview.handler(hPreviewOk.ctx, { meetingId: MEETING_ID, runId: RUN_ID })).runId).toBe(RUN_ID);

    const hPreviewExpired = createHarness(
      {
        segments,
        noteBody: 'Ý chính',
        runResult: {
          status: 'ready',
          feature: 'meetings.summary',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: enhancedBody,
          expiresAt: '2026-11-11T00:00:00.000Z',
        },
      },
      { now: new Date('2026-11-11T00:00:00.000Z') },
    );
    await expectDomainError(
      notesPreview.handler(hPreviewExpired.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'SUMMARY_RESULT_NOT_FOUND',
      404,
    );

    const speakerBody = JSON.stringify({
      summary: 'Tóm tắt.',
      decisions: [],
      items: [],
      speakers: [{ label: 'Speaker 1', name: 'Nguyễn Thị Lan', seconds: 0 }],
      dropped: 0,
      sourceKey: sourceKeyFor(segments),
    });

    const hSuggestExpired = createHarness(
      {
        segments,
        runResult: {
          status: 'ready',
          feature: 'meetings.summary',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: speakerBody,
          expiresAt: '2026-11-11T00:00:00.000Z',
        },
      },
      { now: new Date('2026-11-11T00:00:00.000Z') },
    );
    await expectDomainError(
      speakerSuggestions.handler(hSuggestExpired.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'SUMMARY_RESULT_NOT_FOUND',
      404,
    );

    // Retention date reached according to ctx.now (Vietnam UTC+7) -> 404 MEETING_NOT_FOUND.
    const hRetentionExpired = createHarness(
      {
        preMeetingRow: defaultMeeting({ text_day: '2026-11-11' }),
        segments,
        runResult: {
          status: 'ready',
          feature: 'meetings.summary',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: speakerBody,
          expiresAt: '2026-12-11T00:00:00.000Z',
        },
      },
      { now: new Date('2026-11-10T17:00:00.000Z') },
    );
    await expectDomainError(
      speakerSuggestions.handler(hRetentionExpired.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'MEETING_NOT_FOUND',
      404,
    );
  });
});

describe('batched action-item inserts, bounded deduplicated readers, and sequential queries (#11083)', () => {
  it('inserts all copied action items in a single batched INSERT and deduplicates readers/profiles', async () => {
    const segments = defaultSegments();
    const h = createHarness({
      segments,
      // Recorder duplicated as reader + duplicate reader rows with mixed case + duplicate profile rows.
      readers: [
        { user_id: RECORDER_ID.toUpperCase() },
        { user_id: READER_LAN_ID },
        { user_id: READER_LAN_ID.toUpperCase() },
        { user_id: READER_NAM_ID },
      ],
      profiles: [
        { user_id: RECORDER_ID, email: 'ha@example.com', display_name: 'Hà' },
        { user_id: READER_LAN_ID, email: 'lan@example.com', display_name: 'Nguyễn Thị Lan' },
        { user_id: READER_LAN_ID.toUpperCase(), email: 'lan@example.com', display_name: 'Nguyễn Thị Lan' },
        { user_id: READER_NAM_ID, email: 'nam@example.com', display_name: null },
      ],
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          summary: 'Cuộc họp chốt tiến độ.',
          decisions: ['Chốt giá'],
          items: [
            { title: 'Gửi báo giá', who: 'Lan', when: 'thứ sáu', seconds: 0 },
            { title: 'Gọi https://example.com', who: 'nam', when: 'ngày mai', seconds: 10 },
            { title: 'Kiểm tra kho', who: 'Minh', when: 'tuần sau', seconds: null },
          ],
          dropped: 1,
          sourceKey: sourceKeyFor(segments),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });

    const out = await summaryCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID });
    expect(out).toEqual({ meetingId: MEETING_ID, decisions: 1, items: 3, dropped: 1 });
    expect(h.getMaxConcurrentQueries()).toBe(1);

    // Exactly ONE batched INSERT statement for all 3 items (never 3 separate queries).
    expect(h.actionItemInserts).toHaveLength(1);
    const insert = h.actionItemInserts[0]!;
    expect(insert.parameters).toContain('Gửi báo giá');
    expect(insert.parameters).toContain('Gọi https://example.com');
    expect(insert.parameters).toContain('Kiểm tra kho');
    expect(insert.parameters).toContain(READER_LAN_ID);
    expect(insert.parameters).toContain(READER_NAM_ID);

    // Reader query is bounded and deterministically ordered, and UUIDs passed to member_profiles are deduplicated.
    expect(h.readerQueries).toHaveLength(1);
    const readerSql = h.readerQueries[0]!.sql.toLowerCase();
    expect(readerSql).toContain('order by "created_at"');
    expect(readerSql).toContain('"id"');
    expect(readerSql).toContain('limit');
    expect(h.readerQueries[0]!.parameters).toContain(SUMMARY_READERS_MAX);
    expect(h.profileBatchInputs).toEqual([[RECORDER_ID, READER_LAN_ID, READER_NAM_ID]]);

    // Audit carries IDs and counts only, never summary text or action-item titles.
    expect(h.audits).toEqual([
      { meetingId: MEETING_ID, runId: RUN_ID, decisionCount: 1, itemCount: 3, dropped: 1 },
    ]);
  });

  it('skips action-item INSERT and reader/profile queries when items is empty or capacity is full', async () => {
    const segments = defaultSegments();
    const hFull = createHarness({
      segments,
      existingItemCount: ITEMS_PER_MEETING_MAX,
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          summary: 'Tóm tắt.',
          decisions: [],
          items: [{ title: 'Không còn chỗ', who: 'Lan', when: '', seconds: null }],
          dropped: 0,
          sourceKey: sourceKeyFor(segments),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });

    const out = await summaryCopyResult.handler(hFull.ctx, { meetingId: MEETING_ID, runId: RUN_ID });
    expect(out).toEqual({ meetingId: MEETING_ID, decisions: 0, items: 0, dropped: 1 });
    expect(hFull.actionItemInserts).toHaveLength(0);
    expect(hFull.readerQueries).toHaveLength(0);
    expect(hFull.profileBatchInputs).toHaveLength(0);
  });

  it('batches member_profiles sequentially in chunks of SUMMARY_PROFILES_BATCH when recorder + 500 readers exceed one batch', async () => {
    const segments = defaultSegments();
    const readers = Array.from({ length: SUMMARY_READERS_MAX + 25 }, (_, i) => ({
      user_id: `00000000-0000-7000-8000-${String(i + 1000).padStart(12, '0')}`,
    }));
    const h = createHarness({
      segments,
      readers,
      profiles: [{ user_id: readers[0]!.user_id, email: 'r0@example.com', display_name: 'Phạm Minh Châu' }],
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          summary: 'Tóm tắt.',
          decisions: [],
          items: [{ title: 'Việc 1', who: 'Châu', when: '', seconds: null }],
          dropped: 0,
          sourceKey: sourceKeyFor(segments),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });

    await summaryCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID });
    expect(h.getMaxConcurrentQueries()).toBe(1);
    expect(h.profileBatchInputs.map((b) => b.length)).toEqual([SUMMARY_PROFILES_BATCH, 1]);
  });
});

describe('chapter ::int[] short-circuit & 8000 code-point summary bounds (#11083)', () => {
  it('chaptersCopyResult short-circuits with 409 CHAPTERS_STALE without querying transcript_segment when no valid candidate chapters exist', async () => {
    const segments = defaultSegments();
    const h = createHarness({
      segments,
      runResult: {
        status: 'ready',
        feature: 'meetings.chapters',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          // Contact info fails chapterTitleProblem -> zero valid candidate startSeconds remain.
          chapters: [{ title: 'Liên hệ an@example.com', startSeconds: 0 }],
          dropped: 0,
          sourceKey: sourceKeyFor(segments),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });

    await expectDomainError(
      chaptersCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'CHAPTERS_STALE',
      409,
    );
    expect(h.chapterAnchorQueries).toHaveLength(0);
    expect(h.events).not.toContain('delete_tainted_chapter_draft');
  });

  it('summaryCopyResult enforces 8000 Unicode code points for enhanced and templated summaries', async () => {
    const segments = defaultSegments();

    // 5000 astral emojis = 10,000 UTF-16 code units, 5,000 Unicode code points (<= 8000) -> MUST SUCCEED.
    const emojiLine = '😀'.repeat(2500);
    const hEmojiOk = createHarness({
      segments,
      noteBody: 'Ghi chú',
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          enhanced: {
            sections: [
              {
                key: null,
                lines: [
                  { own: true, text: emojiLine, seconds: null },
                  { own: false, text: emojiLine, seconds: 0 },
                ],
              },
            ],
          },
          summary: '',
          decisions: [],
          items: [],
          dropped: 0,
          sourceKey: sourceKeyFor(segments, 'Ghi chú'),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    expect((await summaryCopyResult.handler(hEmojiOk.ctx, { meetingId: MEETING_ID, runId: RUN_ID })).meetingId).toBe(MEETING_ID);

    // 8001 code points in enhanced summary -> 422 SUMMARY_RESULT_INVALID before any DELETE/INSERT.
    const hEnhancedTooLong = createHarness({
      segments,
      noteBody: 'Ghi chú',
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          enhanced: {
            sections: [
              {
                key: null,
                lines: [
                  { own: true, text: 'a'.repeat(4000), seconds: null },
                  { own: false, text: 'b'.repeat(4000), seconds: 0 },
                ],
              },
            ],
          },
          summary: '',
          decisions: [],
          items: [],
          dropped: 0,
          sourceKey: sourceKeyFor(segments, 'Ghi chú'),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    // 4000 + '\n' + 4000 = 8001 code points.
    await expectDomainError(
      summaryCopyResult.handler(hEnhancedTooLong.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'SUMMARY_RESULT_INVALID',
      422,
    );
    expect(hEnhancedTooLong.events).not.toContain('delete_tainted_summary_draft');
    expect(hEnhancedTooLong.events).not.toContain('insert_summary_draft');

    // Templated summary (8 custom sections x 1100 chars > 8000 code points) -> 422 SUMMARY_RESULT_INVALID.
    const customSections: TemplateSection[] = Array.from({ length: 8 }, (_, i) => ({
      key: `s${i + 1}`,
      title: `Mục ${i + 1}`,
      hint: 'Chi tiết',
    }));
    const templateHash = '0123456789abcdef0123456789abcdef';
    const hTemplateTooLong = createHarness({
      preMeetingRow: defaultMeeting({
        summary_template: 'custom',
        minutes_template_sections: customSections,
        minutes_template_hash: templateHash,
      }),
      segments,
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          template: 'custom',
          templateHash,
          sections: customSections.map((s) => ({ key: s.key, text: 'x'.repeat(1100) })),
          summary: '',
          decisions: [],
          items: [],
          dropped: 0,
          sourceKey: sourceKeyFor(segments),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    await expectDomainError(
      summaryCopyResult.handler(hTemplateTooLong.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'SUMMARY_RESULT_INVALID',
      422,
    );
    expect(hTemplateTooLong.events).not.toContain('delete_tainted_summary_draft');
    expect(hTemplateTooLong.events).not.toContain('insert_summary_draft');
  });

  it('notesMinutesApply enforces 8000 Unicode code points cleanly with 422 NOTES_MINUTES_RESULT_INVALID', async () => {
    const noteBody = 'Dòng ghi chú 1';
    const notesHash = notesFingerprint([noteBody]);

    // Custom section heading (7000 code points) + 1001-char summary + '\n' = 8002 code points -> 422.
    const longHeadingSections: TemplateSection[] = [{ key: 's1', title: 'H'.repeat(7000), hint: 'Hint' }];
    const hTooLong = createHarness({
      preMeetingRow: defaultMeeting({
        summary_template: 'custom',
        minutes_template_sections: longHeadingSections,
      }),
      segments: [],
      noteBody,
      runResult: {
        status: 'ready',
        feature: 'meetings.notes_minutes',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          v: 2,
          summary: 'A'.repeat(1001),
          decisions: [],
          items: [],
          dropped: 0,
          noteLines: 1,
          notesHash,
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });

    await expectDomainError(
      notesMinutesApply.handler(hTooLong.ctx, { meetingId: MEETING_ID, runId: RUN_ID, replace: false }),
      'NOTES_MINUTES_RESULT_INVALID',
      422,
    );
    expect(hTooLong.events).not.toContain('delete_tainted_summary_draft');
    expect(hTooLong.events).not.toContain('insert_summary_draft');

    // Astral emojis: 4500 emoji heading (9000 UTF-16 units) + '\n' + 500 emoji summary (1000 UTF-16 units) = 5001 code points (<= 8000) -> SUCCEEDS.
    const emojiHeadingSections: TemplateSection[] = [{ key: 's1', title: '😀'.repeat(4500), hint: 'Hint' }];
    const hEmojiOk = createHarness({
      preMeetingRow: defaultMeeting({
        summary_template: 'custom',
        minutes_template_sections: emojiHeadingSections,
      }),
      segments: [],
      noteBody,
      runResult: {
        status: 'ready',
        feature: 'meetings.notes_minutes',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          v: 2,
          summary: '😀'.repeat(500),
          decisions: [],
          items: [],
          dropped: 0,
          noteLines: 1,
          notesHash,
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });
    const applied = await notesMinutesApply.handler(hEmojiOk.ctx, { meetingId: MEETING_ID, runId: RUN_ID, replace: false });
    expect(applied).toMatchObject({ meetingId: MEETING_ID, replaced: false, alreadyApplied: false });
  });
});

describe('check-before-delete, 0-row FOR NO KEY UPDATE disambiguation, and AI-off invariants (#11083)', () => {
  it('summaryCopyResult checks for non-tainted draft before deleting any tainted drafts', async () => {
    const segments = defaultSegments();
    const h = createHarness({
      segments,
      hasNonTaintedSummaryDraft: true,
      hasTaintedSummaryDraft: true,
      runResult: {
        status: 'ready',
        feature: 'meetings.summary',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          summary: 'Bản mới từ Vy.',
          decisions: ['Quyết định A'],
          items: [{ title: 'Việc mới', who: '', when: '', seconds: null }],
          dropped: 0,
          sourceKey: sourceKeyFor(segments),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });

    await expectDomainError(
      summaryCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'DRAFT_SUMMARY_EXISTS',
      409,
    );
    expect(h.events).toContain('check_non_tainted_summary_draft');
    expect(h.events).not.toContain('delete_tainted_summary_draft');
    expect(h.events).not.toContain('delete_tainted_action_items');
    expect(h.events).not.toContain('insert_summary_draft');
  });

  it('chaptersCopyResult checks for non-tainted draft chapters before deleting tainted draft chapters', async () => {
    const segments = defaultSegments();
    const h = createHarness({
      segments,
      hasNonTaintedChapterDraft: true,
      hasTaintedChapterDraft: true,
      runResult: {
        status: 'ready',
        feature: 'meetings.chapters',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        body: JSON.stringify({
          chapters: [{ title: 'Mở đầu', startSeconds: 0 }],
          dropped: 0,
          sourceKey: sourceKeyFor(segments),
        }),
        expiresAt: '2026-12-10T10:00:00.000Z',
      },
    });

    await expectDomainError(
      chaptersCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'DRAFT_CHAPTERS_EXIST',
      409,
    );
    expect(h.events).toContain('check_non_tainted_chapter_draft');
    expect(h.events).not.toContain('delete_tainted_chapter_draft');
    expect(h.events).not.toContain('insert_chapter_draft');
  });

  it('re-reads unlocked on 0-row FOR NO KEY UPDATE to distinguish 403 FORBIDDEN from 404 MEETING_NOT_FOUND without FOR SHARE', async () => {
    const segments = defaultSegments();
    const hTransferred = createHarness({
      preMeetingRow: defaultMeeting({ recorder_user_id: RECORDER_ID }),
      lockedMeetingRow: null,
      postLockMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
      segments,
    });
    await expectDomainError(
      summaryCopyResult.handler(hTransferred.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'FORBIDDEN',
      403,
    );
    expect(hTransferred.events).not.toContain('lock_meeting_share');

    const hDeleted = createHarness({
      preMeetingRow: defaultMeeting({ recorder_user_id: RECORDER_ID }),
      lockedMeetingRow: null,
      postLockMeetingRow: null,
      segments,
    });
    await expectDomainError(
      chaptersCopyResult.handler(hDeleted.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'MEETING_NOT_FOUND',
      404,
    );
    expect(hDeleted.events).not.toContain('lock_meeting_share');
  });

  it('refuses summaryCopyResult, chaptersCopyResult, and notesMinutesApply with 422 SUMMARY_OFF when AI is off', async () => {
    setSummaryEnabled(false);
    const h = createHarness();
    await expectDomainError(
      summaryCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'SUMMARY_OFF',
      422,
    );
    await expectDomainError(
      chaptersCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID }),
      'SUMMARY_OFF',
      422,
    );
    await expectDomainError(
      notesMinutesApply.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID, replace: false }),
      'SUMMARY_OFF',
      422,
    );
  });
});
