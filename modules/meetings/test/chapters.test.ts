// SPDX-License-Identifier: AGPL-3.0-only
// Hardened unit tests for meeting chapters save and read (#3844, #10682):
//   - clockNow deterministic ctx.now bounds and Vietnam UTC+7 midnight retention boundary
//   - versionOf iterative finite-timestamp max (empty, NaN/invalid Date, out-of-range, large array, valid timestamps)
//   - normalizeChapterTitle Vietnamese NFD -> NFC, Unicode inline-space folding, and explicit rejection of control/bidi/zero-width/lone-surrogate/multiline chars
//   - chaptersSave lock-before-check (FOR NO KEY UPDATE first, 0-row unlocked re-read 403 vs 404 disambiguation),
//     deterministic ctx.now retention, DB-clock timestamps (consistent with redact/erase), bounded marked query,
//     NFD/NFC AI taint preservation, basedOn optimistic concurrency, and full AI-off manual editing
//   - chaptersGet unlocked meeting read (never FOR SHARE), ctx.now retention, bounded deterministic query,
//     and draftVersion computed on the sliced draft rows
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
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import { CHAPTERS_MAX, chapterTitleProblem } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  chaptersCommands,
  chaptersGet,
  chaptersQueries,
  chaptersSave,
  clockNow,
  normalizeChapterTitle,
  readChapterMeeting,
  versionOf,
} from '../src/chapters.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000A';
const MEETING_ID = '00000000-0000-7000-8000-00000000010B';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000202';
const RUN_ID = '00000000-0000-7000-8000-000000000301';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface MockMarkedRow {
  start_seconds: number;
  title: string;
  source_run_id: string | null;
}

interface MockChapterRow {
  id: string;
  stage: 'draft' | 'published';
  position: number;
  title: string;
  start_seconds: number;
  tainted: boolean;
  updated_at: string;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  lockUpdateRow?: MockMeetingRow | null;
  draftVersionRow?: { n: string; last: string | null };
  anchoredSeconds?: number[];
  markedRows?: MockMarkedRow[];
  chapterRows?: MockChapterRow[];
}

function createHarness(
  initial: MockDbState,
  opts: { userId?: string; now?: Date | undefined; omitNow?: boolean; actorType?: 'user' | 'system' } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('from "ludy_meetings"."meeting"') && (lower.includes('for no key update') || lower.includes('for update'))) {
        events.push('lock_meeting_update');
        const row = state.lockUpdateRow !== undefined ? state.lockUpdateRow : state.meeting;
        return { rows: (row ? [row] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
        events.push('lock_meeting_share');
        return { rows: (state.meeting ? [state.meeting] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        events.push('read_meeting');
        return { rows: (state.meeting ? [state.meeting] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_chapter"') && lower.includes('max(updated_at)')) {
        events.push('draft_version');
        const row = state.draftVersionRow ?? { n: '0', last: null };
        return { rows: [row] as R[] };
      }

      if (lower.includes('from ludy_meetings.transcript_segment')) {
        events.push('missing_anchors');
        const seconds = state.anchoredSeconds ?? [0, 10, 20, 300];
        return { rows: seconds.map((second) => ({ second })) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_chapter"') && lower.includes('"tainted" =')) {
        events.push('read_marked');
        return { rows: (state.markedRows ?? []) as R[] };
      }

      if (lower.includes('delete from "ludy_meetings"."meeting_chapter"')) {
        events.push('delete_draft');
        return { rows: [] as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."meeting_chapter"')) {
        events.push('insert_draft');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_chapter"')) {
        events.push('read_chapters');
        return { rows: (state.chapterRows ?? []) as R[] };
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

  const audit = vi.fn((detail: Record<string, unknown>) => {
    events.push('audit');
    return detail;
  });

  const actor =
    opts.actorType === 'system'
      ? { type: 'system' as const }
      : { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const };

  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor,
    trx: db as unknown as Transaction<Database>,
    audit,
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-12-20T08:00:00.000Z');
  }

  return {
    state,
    queries,
    events,
    audit,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
  };
}

const defaultMeeting = (over: Partial<MockMeetingRow> = {}): MockMeetingRow => ({
  id: MEETING_ID,
  recorder_user_id: RECORDER_ID,
  text_day: '2026-12-31',
  ...over,
});

const uuidAt = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('chapters pure helpers (#10682)', () => {
  it('exports chaptersSave and chaptersGet in command and query registries', () => {
    expect(chaptersCommands).toEqual([chaptersSave]);
    expect(chaptersQueries).toEqual([chaptersGet]);
  });

  it('clockNow honors valid ctx.now and falls back safely on missing, NaN, or out-of-range dates', () => {
    const fixed = new Date('2026-12-20T08:30:00.000Z');
    const h = createHarness({ meeting: defaultMeeting() }, { now: fixed });
    expect(clockNow(h.commandCtx)).toBe(fixed);

    const hMissing = createHarness({ meeting: defaultMeeting() }, { omitNow: true });
    const before = Date.now();
    const fallback = clockNow(hMissing.queryCtx);
    const after = Date.now();
    expect(fallback.getTime()).toBeGreaterThanOrEqual(before);
    expect(fallback.getTime()).toBeLessThanOrEqual(after);

    const hInvalid = createHarness({ meeting: defaultMeeting() }, { now: new Date(Number.NaN) });
    expect(Number.isFinite(clockNow(hInvalid.commandCtx).getTime())).toBe(true);

    const hTooLate = createHarness({ meeting: defaultMeeting() }, { now: new Date('9999-12-31T17:00:00.000Z') });
    expect(clockNow(hTooLate.commandCtx).getUTCFullYear()).toBeLessThan(9999);

    const hTooEarly = createHarness({ meeting: defaultMeeting() }, { now: new Date(-62135596800001) });
    expect(clockNow(hTooEarly.commandCtx).getUTCFullYear()).toBeGreaterThan(2000);
  });

  it('versionOf handles empty, invalid/NaN, out-of-range, mixed, valid, and large arrays iteratively', () => {
    expect(versionOf([])).toBeNull();
    expect(versionOf(['not-a-date'])).toBeNull();
    expect(versionOf([new Date(Number.NaN)])).toBeNull();
    expect(versionOf(['', 'invalid', new Date(Number.NaN)])).toBeNull();
    expect(versionOf([new Date('9999-12-31T17:00:00.000Z')])).toBeNull();

    expect(versionOf(['2026-12-20T08:00:00.000Z', '2026-12-20T08:05:00.123Z'])).toBe('2:2026-12-20T08:05:00.123Z');
    expect(versionOf([new Date('2026-12-20T08:00:00.000Z'), 'not-a-date'])).toBe('2:2026-12-20T08:00:00.000Z');
    expect(versionOf(['0001-01-01T00:00:00.000Z'])).toBe('1:0001-01-01T00:00:00.000Z');

    // Large array would overflow call stack under Math.max(...stamps.map(...)).
    const count = 150_000;
    const large = Array.from<string>({ length: count }).fill('2026-12-20T08:00:00.000Z');
    large[count - 1] = '2026-12-20T09:15:30.456Z';
    expect(versionOf(large)).toBe(`${count}:2026-12-20T09:15:30.456Z`);
  });

  it('normalizeChapterTitle normalizes Vietnamese NFD to NFC, folds inline spaces, and keeps disallowed chars visible to chapterTitleProblem', () => {
    // NFD Vietnamese normalizes to NFC and matches NFC title.
    const nfd = 'Ba\u0301o gia\u0301 quy\u0301 4';
    expect(normalizeChapterTitle(nfd)).toBe('Báo giá quý 4');
    expect(chapterTitleProblem(normalizeChapterTitle(nfd))).toBeNull();

    // Collapses ASCII and Unicode inline spaces and trims pasted outer whitespace (including outer tabs/newlines).
    expect(normalizeChapterTitle('  Ba\u0301o\u00a0\u3000  gia\u0301  ')).toBe('Báo giá');
    expect(normalizeChapterTitle('\tMở đầu\r\n')).toBe('Mở đầu');
    expect(normalizeChapterTitle(' \u00a0\u3000 ')).toBe('');
    expect(chapterTitleProblem(normalizeChapterTitle(' \u00a0\u3000 '))).toBe('empty');

    // An NFD title exceeding 80 UTF-16 code units before NFC passes once NFC brings it within 80.
    const longNfd = 'o\u0302\u0301'.repeat(40);
    expect(longNfd.length).toBe(120);
    const normalizedLong = normalizeChapterTitle(longNfd);
    expect(normalizedLong).toBe('ố'.repeat(40));
    expect(normalizedLong.length).toBe(40);
    expect(chapterTitleProblem(normalizedLong)).toBeNull();

    // Disallowed interior line breaks, control, bidi, zero-width, BOM, tag, and lone-surrogate characters are NOT silently stripped.
    expect(chapterTitleProblem(normalizeChapterTitle('dòng một\ndòng hai'))).toBe('multiline');
    expect(chapterTitleProblem(normalizeChapterTitle('dòng một\u2028dòng hai'))).toBe('multiline');
    expect(chapterTitleProblem(normalizeChapterTitle('dòng một\u2029dòng hai'))).toBe('multiline');
    expect(chapterTitleProblem(normalizeChapterTitle('ẩn\u200bký tự'))).toBe('control');
    expect(chapterTitleProblem(normalizeChapterTitle('đảo\u202echiều'))).toBe('control');
    expect(chapterTitleProblem(normalizeChapterTitle('cô lập\u2066bidi\u2069'))).toBe('control');
    expect(chapterTitleProblem(normalizeChapterTitle('điều khiển\u0007'))).toBe('control');
    expect(chapterTitleProblem(normalizeChapterTitle('\ufeffMở đầu'))).toBe('control');
    expect(chapterTitleProblem(normalizeChapterTitle('b\ufeffom'))).toBe('control');
    expect(chapterTitleProblem(normalizeChapterTitle('thẻ\u{e0041}'))).toBe('control');
    expect(chapterTitleProblem(normalizeChapterTitle('nửa\ud800cặp'))).toBe('control');
    expect(chapterTitleProblem(normalizeChapterTitle('nửa\udc00cặp'))).toBe('control');

    // Valid astral surrogate pairs (emoji) are accepted.
    expect(chapterTitleProblem(normalizeChapterTitle('Mục tiêu 🎯 Q4'))).toBeNull();
  });

  it('readChapterMeeting enforces Vietnam UTC+7 midnight retention boundary deterministically without locking', async () => {
    // 2026-12-20T16:59:59.999Z is 2026-12-20 23:59:59.999+07 -> strictly before text_day 2026-12-21 (allowed).
    const beforeMidnight = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-21' }) });
    const ok = await readChapterMeeting(beforeMidnight.queryCtx.trx, ORG_ID, MEETING_ID, new Date('2026-12-20T16:59:59.999Z'));
    expect(ok).toEqual({ id: MEETING_ID, recorder_user_id: RECORDER_ID });
    expect(beforeMidnight.events).toEqual(['read_meeting']);

    // 2026-12-20T17:00:00.000Z is 2026-12-21 00:00:00.000+07 -> on/after text_day 2026-12-21 (expired -> 404).
    const atMidnight = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-21' }) });
    const err = await catchDomainError(() =>
      readChapterMeeting(atMidnight.queryCtx.trx, ORG_ID, MEETING_ID, new Date('2026-12-20T17:00:00.000Z')),
    );
    expect(err.code).toBe('MEETING_NOT_FOUND');
    expect(err.status).toBe(404);
  });
});

describe('chaptersSave hardened lock ordering, ctx.now, and NFC taint preservation (#10682)', () => {
  it('acquires FOR NO KEY UPDATE first, bounds marked reads, keeps DB-clock defaults, and preserves AI taint across NFD Vietnamese moves', async () => {
    const fixedNow = new Date('2026-12-20T09:30:15.250Z');
    const h = createHarness(
      {
        meeting: defaultMeeting({ text_day: '2026-12-25' }),
        draftVersionRow: { n: '1', last: '2026-12-20T08:00:00.000Z' },
        anchoredSeconds: [0, 10, 20, 300, 400],
        markedRows: [
          { start_seconds: 10, title: 'Báo giá', source_run_id: RUN_ID },
          { start_seconds: 300, title: 'Ke\u0302\u0301 hoa\u0323ch', source_run_id: RUN_ID },
        ],
      },
      { now: fixedNow },
    );

    const res = await chaptersSave.handler(h.commandCtx, {
      meetingId: MEETING_ID,
      basedOn: '1:2026-12-20T08:00:00.000Z',
      chapters: [
        // Moved from second 10 to 20 with NFD + NBSP/extra spaces -> must keep tainted = true and source_run_id = RUN_ID.
        { title: '  Ba\u0301o\u00a0  gia\u0301  ', startSeconds: 20 },
        // Moved from second 300 (stored NFD) to 0 with NFC -> must keep tainted = true and source_run_id = RUN_ID.
        { title: 'Kế hoạch', startSeconds: 0 },
        // Kept at second 10 with brand-new title -> matched by startSeconds -> must keep tainted = true.
        { title: 'Phần đổi tên', startSeconds: 10 },
        // Recorder's own chapter (neither second nor title matched) -> clean.
        { title: 'Tự nhập mới', startSeconds: 400 },
      ],
    });

    expect(res).toEqual({ meetingId: MEETING_ID, chapters: 4 });
    expect(h.events).toEqual([
      'lock_meeting_update',
      'draft_version',
      'missing_anchors',
      'read_marked',
      'delete_draft',
      'insert_draft',
      'audit',
    ]);

    // Verify bounded deterministic marked query.
    const markedQuery = h.queries.find((q) => q.sql.toLowerCase().includes('"tainted" ='));
    expect(markedQuery).toBeDefined();
    expect(markedQuery?.sql.toLowerCase()).toContain('order by "position", "id"');
    expect(markedQuery?.sql.toLowerCase()).toContain('limit');
    expect(markedQuery?.parameters).toContain(CHAPTERS_MAX);

    // Verify inserted values carry normalized NFC titles, preserved taint/run, and rely on DB pg_catalog.now() defaults.
    const insertQuery = h.queries.find((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."meeting_chapter"'));
    expect(insertQuery).toBeDefined();
    expect(insertQuery?.sql.toLowerCase()).not.toContain('"created_at"');
    expect(insertQuery?.sql.toLowerCase()).not.toContain('"updated_at"');
    const params = insertQuery?.parameters ?? [];
    // Sorted by startSeconds: 0 ('Kế hoạch'), 10 ('Phần đổi tên'), 20 ('Báo giá'), 400 ('Tự nhập mới').
    // Each row has 8 parameters: org_id, meeting_id, stage, position, title, start_seconds, tainted, source_run_id.
    expect(params).toHaveLength(32);
    const rowAt = (idx: number) => params.slice(idx * 8, idx * 8 + 8);
    expect(rowAt(0)).toEqual([ORG_ID, MEETING_ID, 'draft', 1, 'Kế hoạch', 0, true, RUN_ID]);
    expect(rowAt(1)).toEqual([ORG_ID, MEETING_ID, 'draft', 2, 'Phần đổi tên', 10, true, RUN_ID]);
    expect(rowAt(2)).toEqual([ORG_ID, MEETING_ID, 'draft', 3, 'Báo giá', 20, true, RUN_ID]);
    expect(rowAt(3)).toEqual([ORG_ID, MEETING_ID, 'draft', 4, 'Tự nhập mới', 400, false, null]);

    // Audit carries meetingId and count only, never a title.
    expect(h.audit).toHaveBeenCalledWith({ meetingId: MEETING_ID, chapters: 4 });
  });

  it('distinguishes 403 FORBIDDEN (non-recorder on readable unexpired meeting) from 404 MEETING_NOT_FOUND (missing, expired, or unlocked race) when FOR NO KEY UPDATE returns 0 rows', async () => {
    // 1. Reader on readable unexpired meeting: FOR NO KEY UPDATE -> 0 rows -> unlocked re-read sees other recorder -> 403 FORBIDDEN.
    const asReader = createHarness(
      { meeting: defaultMeeting({ recorder_user_id: RECORDER_ID }), lockUpdateRow: null },
      { userId: OTHER_USER_ID },
    );
    const errReader = await catchDomainError(() =>
      chaptersSave.handler(asReader.commandCtx, { meetingId: MEETING_ID, chapters: [{ title: 'Mở đầu', startSeconds: 0 }] }),
    );
    expect(errReader.code).toBe('FORBIDDEN');
    expect(errReader.status).toBe(403);
    expect(asReader.events).toEqual(['lock_meeting_update', 'read_meeting']);

    // 2. Reader on readable EXPIRED meeting: FOR NO KEY UPDATE -> 0 rows -> unlocked re-read sees expired -> 404 MEETING_NOT_FOUND.
    const asReaderExpired = createHarness(
      { meeting: defaultMeeting({ recorder_user_id: RECORDER_ID, text_day: '2026-12-20' }), lockUpdateRow: null },
      { userId: OTHER_USER_ID, now: new Date('2026-12-20T08:00:00.000Z') },
    );
    const errReaderExpired = await catchDomainError(() =>
      chaptersSave.handler(asReaderExpired.commandCtx, { meetingId: MEETING_ID, chapters: [{ title: 'Mở đầu', startSeconds: 0 }] }),
    );
    expect(errReaderExpired.code).toBe('MEETING_NOT_FOUND');
    expect(errReaderExpired.status).toBe(404);

    // 3. Deleted or unreadable meeting: FOR NO KEY UPDATE -> 0 rows -> unlocked re-read -> 0 rows -> 404 MEETING_NOT_FOUND.
    const deleted = createHarness({ meeting: null, lockUpdateRow: null });
    const errDeleted = await catchDomainError(() =>
      chaptersSave.handler(deleted.commandCtx, { meetingId: MEETING_ID, chapters: [{ title: 'Mở đầu', startSeconds: 0 }] }),
    );
    expect(errDeleted.code).toBe('MEETING_NOT_FOUND');
    expect(errDeleted.status).toBe(404);
    expect(deleted.events).toEqual(['lock_meeting_update', 'read_meeting']);

    // 4. Recorder row unreadable under lock despite unlocked read still returning recorder -> fails closed 404 (never silent no-op).
    const lockMissed = createHarness({ meeting: defaultMeeting({ recorder_user_id: RECORDER_ID }), lockUpdateRow: null });
    const errLockMissed = await catchDomainError(() =>
      chaptersSave.handler(lockMissed.commandCtx, { meetingId: MEETING_ID, chapters: [{ title: 'Mở đầu', startSeconds: 0 }] }),
    );
    expect(errLockMissed.code).toBe('MEETING_NOT_FOUND');
    expect(errLockMissed.status).toBe(404);
  });

  it('rejects expired meeting on locked row via ctx.now, non-user actors, stale basedOn, and invalid titles without mutating draft rows', async () => {
    // Expired under ctx.now on locked row.
    const expired = createHarness(
      { meeting: defaultMeeting({ text_day: '2026-12-21' }) },
      { now: new Date('2026-12-20T17:00:00.000Z') },
    );
    const errExpired = await catchDomainError(() =>
      chaptersSave.handler(expired.commandCtx, { meetingId: MEETING_ID, chapters: [{ title: 'Mở đầu', startSeconds: 0 }] }),
    );
    expect(errExpired.code).toBe('MEETING_NOT_FOUND');
    expect(expired.events).toEqual(['lock_meeting_update']);

    // Non-user actor refused before touching DB.
    const sys = createHarness({ meeting: defaultMeeting() }, { actorType: 'system' });
    const errSys = await catchDomainError(() =>
      chaptersSave.handler(sys.commandCtx, { meetingId: MEETING_ID, chapters: [] }),
    );
    expect(errSys.code).toBe('FORBIDDEN');
    expect(sys.events).toEqual([]);

    // Stale basedOn refused under lock.
    const stale = createHarness({
      meeting: defaultMeeting(),
      draftVersionRow: { n: '1', last: '2026-12-20T08:01:00.000Z' },
    });
    const errStale = await catchDomainError(() =>
      chaptersSave.handler(stale.commandCtx, {
        meetingId: MEETING_ID,
        basedOn: '1:2026-12-20T08:00:00.000Z',
        chapters: [{ title: 'Mở đầu', startSeconds: 0 }],
      }),
    );
    expect(errStale.code).toBe('DRAFT_STALE');
    expect(errStale.status).toBe(409);
    expect(stale.events).toEqual(['lock_meeting_update', 'draft_version']);

    // Invalid title (control/lone-surrogate/multiline) refused before delete/insert.
    for (const [title, expectedCode] of [
      ['ẩn\u200bký tự', 'CHAPTER_TITLE_CONTROL'],
      ['đảo\u202echiều', 'CHAPTER_TITLE_CONTROL'],
      ['nửa\ud800cặp', 'CHAPTER_TITLE_CONTROL'],
      ['dòng một\u2028dòng hai', 'CHAPTER_TITLE_MULTILINE'],
      ['  \u00a0  ', 'CHAPTER_TITLE_EMPTY'],
    ] as const) {
      const h = createHarness({ meeting: defaultMeeting() });
      const err = await catchDomainError(() =>
        chaptersSave.handler(h.commandCtx, { meetingId: MEETING_ID, chapters: [{ title, startSeconds: 0 }] }),
      );
      expect(err.code, JSON.stringify(title)).toBe(expectedCode);
      expect(h.events).toEqual(['lock_meeting_update']);
    }
  });

  it('clears draft cleanly on empty chapters list without querying missingAnchors or marked', async () => {
    const h = createHarness({ meeting: defaultMeeting() });
    const res = await chaptersSave.handler(h.commandCtx, { meetingId: MEETING_ID, chapters: [] });
    expect(res).toEqual({ meetingId: MEETING_ID, chapters: 0 });
    expect(h.events).toEqual(['lock_meeting_update', 'delete_draft', 'audit']);
  });
});

describe('chaptersGet unlocked bounded read and sliced draftVersion (#10682)', () => {
  it('reads without locking, bounds query by CHAPTERS_MAX * 2 with deterministic ordering, and computes draftVersion on sliced draft rows', async () => {
    // 21 draft rows where the 21st (dropped by slice(0, CHAPTERS_MAX)) has a much newer timestamp.
    const draftRows: MockChapterRow[] = Array.from({ length: CHAPTERS_MAX + 1 }, (_, i) => ({
      id: uuidAt(i + 1),
      stage: 'draft',
      position: Math.min(i + 1, CHAPTERS_MAX),
      title: `Mục ${i + 1}`,
      start_seconds: i * 10,
      tainted: false,
      updated_at: i === CHAPTERS_MAX ? '2026-12-20T12:00:00.000Z' : '2026-12-20T08:00:00.000Z',
    }));
    const publishedRows: MockChapterRow[] = [
      {
        id: uuidAt(100),
        stage: 'published',
        position: 1,
        title: 'Đã công bố',
        start_seconds: 0,
        tainted: false,
        updated_at: '2026-12-20T07:00:00.000Z',
      },
    ];
    const h = createHarness({
      meeting: defaultMeeting({ text_day: '2026-12-25' }),
      chapterRows: [...draftRows, ...publishedRows],
    });

    const result = await chaptersGet.handler(h.queryCtx, { meetingId: MEETING_ID });

    // Never acquires FOR SHARE or FOR NO KEY UPDATE.
    expect(h.events).toEqual(['read_meeting', 'read_chapters']);
    expect(h.queries.some((q) => q.sql.toLowerCase().includes('for share') || q.sql.toLowerCase().includes('for update'))).toBe(false);

    // Bounded deterministic read with orderBy('position').orderBy('id').limit(CHAPTERS_MAX * 2).
    const readQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_chapter"'));
    expect(readQuery?.sql.toLowerCase()).toContain('order by "position", "id"');
    expect(readQuery?.sql.toLowerCase()).toContain('limit');
    expect(readQuery?.parameters).toContain(CHAPTERS_MAX * 2);

    // Sliced to CHAPTERS_MAX and draftVersion computed strictly on the sliced draft rows.
    expect(result.draft).toHaveLength(CHAPTERS_MAX);
    expect(result.published).toHaveLength(1);
    expect(result.draftVersion).toBe(`${CHAPTERS_MAX}:2026-12-20T08:00:00.000Z`);
  });

  it('returns empty draftVersion on empty draft or invalid timestamps and enforces ctx.now retention', async () => {
    const empty = createHarness({ meeting: defaultMeeting(), chapterRows: [] });
    expect(await chaptersGet.handler(empty.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      draft: [],
      published: [],
      draftVersion: '',
    });

    const malformedStamp = createHarness({
      meeting: defaultMeeting(),
      chapterRows: [
        {
          id: uuidAt(1),
          stage: 'draft',
          position: 1,
          title: 'Mở đầu',
          start_seconds: 0,
          tainted: false,
          updated_at: 'not-a-timestamp',
        },
      ],
    });
    expect((await chaptersGet.handler(malformedStamp.queryCtx, { meetingId: MEETING_ID })).draftVersion).toBe('');

    const expired = createHarness(
      { meeting: defaultMeeting({ text_day: '2026-12-21' }) },
      { now: new Date('2026-12-20T17:00:00.000Z') },
    );
    const err = await catchDomainError(() => chaptersGet.handler(expired.queryCtx, { meetingId: MEETING_ID }));
    expect(err.code).toBe('MEETING_NOT_FOUND');
    expect(expired.events).toEqual(['read_meeting']);

    const sys = createHarness({ meeting: defaultMeeting() }, { actorType: 'system' });
    const errSys = await catchDomainError(() => chaptersGet.handler(sys.queryCtx, { meetingId: MEETING_ID }));
    expect(errSys.code).toBe('FORBIDDEN');
    expect(sys.events).toEqual([]);
  });
});
