// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/transcript-file.ts (#10835):
//   1. Finite non-negative segment duration clamping ([0, 86_400]) and Invalid Date startedAt rejection
//   2. Vietnamese NFC title hygiene, control/format/bidi/surrogate stripping, and code-point clipping
//   3. Deterministic ctx.now retention across the Vietnam UTC+7 midnight boundary and pre-lock authorization
//   4. Lock ordering (lockMeetingMedia -> FOR NO KEY UPDATE), post-lock TOCTOU re-verification, and 403 vs 404 disambiguation
//   5. Deterministic ctx.now active-capture check (no pg_catalog.now()) and locked language parsing with 'vi' fallback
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
import type { MeetingTranscriptAttach, MeetingTranscriptFileImport } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  MEETING_TITLE_MAX_CODE_POINTS,
  TRANSCRIPT_DURATION_MAX_SECONDS,
  boundedTranscriptSeconds,
  clipTitleCodePoints,
  clockNow,
  meetingImportTranscriptFile,
  meetingTranscriptAttachFile,
  resolveImportStartedAt,
  resolveMeetingLanguage,
  sanitizeTranscriptTitle,
} from '../src/transcript-file.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';

const SAMPLE_VTT = [
  'WEBVTT',
  '',
  '1',
  '00:00:01.000 --> 00:00:03.500',
  'Lan: Xin chào các bạn',
  '',
  '2',
  '00:00:04.000 --> 00:00:09.250',
  'Minh: Chúng ta chốt lịch họp tuần sau',
  '',
].join('\n');

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  language: string;
  text_day: string | null;
}

interface MockDbState {
  preCheckRow?: MockMeetingRow | null;
  lockedRow?: MockMeetingRow | null;
  postLockFallbackRow?: MockMeetingRow | null;
  hasExistingSegment?: boolean;
  liveTranscribe?: boolean;
  hasPendingImport?: boolean;
  importedMeeting?: boolean;
  activeCapture?: boolean;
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
  const audits: Record<string, unknown>[] = [];
  let insertedMeetingParams: readonly unknown[] | null = null;
  let updatedEndedAtQuery: CompiledQuery | null = null;
  let captureQuery: CompiledQuery | null = null;
  const insertedSegments: Array<{ speakerLabel: unknown; text: unknown; tainted: unknown; source: unknown; stage: unknown }> = [];
  let readMeetingCount = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        events.push('lock_meeting_media');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_kernel"."tenant"')) {
        if (lower.includes('meeting_consent_policy')) {
          return { rows: [{ meeting_consent_policy: 'standard' }] as R[] };
        }
        return {
          rows: [
            {
              meeting_audio_retention_days: 30,
              meeting_video_retention_days: 7,
              meeting_text_retention_days: 365,
            },
          ] as R[],
        };
      }

      if (lower.includes('insert into "ludy_meetings"."meeting"')) {
        events.push('insert_meeting');
        insertedMeetingParams = compiled.parameters;
        return { rows: [] as R[] };
      }

      if (lower.includes('update ludy_meetings.meeting') && lower.includes('set ended_at =')) {
        events.push('update_ended_at');
        updatedEndedAtQuery = compiled;
        return { rows: [] as R[] };
      }

      if (lower.includes('update "ludy_meetings"."meeting"')) {
        events.push('update_meeting_cut');
        return { rows: [] as R[] };
      }

      if (lower.includes('from ludy_meetings.meeting m') && lower.includes('as imported')) {
        events.push('check_import_state');
        return { rows: [{ imported: initial.importedMeeting === true, claimed: false }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
        events.push('lock_meeting_share');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for no key update')) {
        if (lower.includes('text_retention_date')) {
          events.push('lock_attach_meeting');
          const row = initial.lockedRow !== undefined ? initial.lockedRow : initial.preCheckRow ?? null;
          return { rows: (row ? [row] : []) as R[] };
        }
        events.push('lock_meeting_replace');
        const id = initial.lockedRow?.id ?? initial.preCheckRow?.id ?? MEETING_ID;
        return { rows: [{ id }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        readMeetingCount += 1;
        events.push(readMeetingCount === 1 ? 'precheck_meeting' : 'reread_meeting_unlocked');
        const row =
          readMeetingCount === 1
            ? initial.preCheckRow ?? null
            : initial.postLockFallbackRow !== undefined
              ? initial.postLockFallbackRow
              : initial.preCheckRow ?? null;
        return { rows: (row ? [row] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
        events.push('check_existing_segments');
        return { rows: (initial.hasExistingSegment ? [{ id: '00000000-0000-7000-8000-000000000999' }] : []) as R[] };
      }

      if (lower.includes('from "ludy_kernel"."meeting_platform_recording"')) {
        events.push('check_pending_import');
        return { rows: (initial.hasPendingImport ? [{ id: '00000000-0000-7000-8000-000000000998' }] : []) as R[] };
      }

      if (lower.includes('from ludy_meetings.capture_session')) {
        events.push('check_capture_session');
        captureQuery = compiled;
        return { rows: (initial.activeCapture ? [{ one: 1 }] : []) as R[] };
      }

      if (lower.includes('delete from "ludy_meetings"."transcript_segment"')) {
        events.push('delete_draft_segments');
        return { rows: [] as R[] };
      }

      if (lower.includes('delete from "ludy_meetings"."live_line"')) {
        events.push('delete_live_lines');
        return { rows: [] as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."transcript_segment"')) {
        events.push('insert_segments');
        // Extract column order from SQL to map inserted row fields reliably.
        const colMatch = /\(([^)]+)\)\s+values/i.exec(compiled.sql);
        const cols = (colMatch?.[1] ?? '').split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
        const stride = cols.length;
        if (stride > 0) {
          for (let offset = 0; offset < compiled.parameters.length; offset += stride) {
            const get = (name: string) => {
              const idx = cols.indexOf(name);
              return idx >= 0 ? compiled.parameters[offset + idx] : undefined;
            };
            insertedSegments.push({
              speakerLabel: get('speaker_label'),
              text: get('text'),
              tainted: get('tainted'),
              source: get('source'),
              stage: get('stage'),
            });
          }
        }
        return { rows: [] as R[] };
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
    actor: opts.actor ?? { type: 'user' as const, userId: RECORDER_ID, aal: 'aal1' as const },
    role: 'member' as const,
    trx: db as unknown as Transaction<Database>,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
    query: async (name: string) => {
      events.push(`query:${name}`);
      if (name === 'kernel.member_vy.run.live') {
        return { status: 'ok', value: { live: initial.liveTranscribe === true } };
      }
      return { status: 'not_installed', module: 'unknown' };
    },
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-12-20T08:00:00.000Z');
  }

  return {
    queries,
    events,
    audits,
    insertedSegments,
    getInsertedMeetingParams: () => insertedMeetingParams,
    getUpdatedEndedAtQuery: () => updatedEndedAtQuery,
    getCaptureQuery: () => captureQuery,
    ctx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

const baseImportInput = (over: Partial<MeetingTranscriptFileImport> = {}): MeetingTranscriptFileImport => ({
  language: 'vi',
  visibility: 'attendees',
  summaryTemplate: 'general',
  consentMethod: 'told_at_start',
  consentConfirmed: true,
  format: 'vtt',
  text: SAMPLE_VTT,
  ...over,
});

const baseAttachInput = (over: Partial<MeetingTranscriptAttach> = {}): MeetingTranscriptAttach => ({
  meetingId: MEETING_ID,
  format: 'vtt',
  text: SAMPLE_VTT,
  ...over,
});

describe('transcript-file pure hardening helpers (#10835)', () => {
  it('clockNow honors valid ctx.now and falls back safely on missing, NaN, or out-of-range dates', () => {
    const fixed = new Date('2026-12-20T16:59:59.000Z');
    const h = createHarness({}, { now: fixed });
    expect(clockNow(h.queryCtx)).toBe(fixed);

    const hMissing = createHarness({}, { omitNow: true });
    const before = Date.now();
    const fallback = clockNow(hMissing.queryCtx);
    const after = Date.now();
    expect(fallback.getTime()).toBeGreaterThanOrEqual(before);
    expect(fallback.getTime()).toBeLessThanOrEqual(after);

    const hNaN = createHarness({}, { now: new Date(Number.NaN) });
    expect(Number.isFinite(clockNow(hNaN.queryCtx).getTime())).toBe(true);

    const hOverflow = createHarness({}, { now: new Date('9999-12-31T17:00:00.000Z') });
    expect(clockNow(hOverflow.queryCtx).getUTCFullYear()).toBeLessThan(9999);

    const hUnderflow = createHarness({}, { now: new Date(-62135596800001) });
    expect(clockNow(hUnderflow.queryCtx).getUTCFullYear()).toBeGreaterThan(2000);
  });

  it('resolveMeetingLanguage preserves supported languages and falls back safely to vi', () => {
    expect(resolveMeetingLanguage('vi')).toBe('vi');
    expect(resolveMeetingLanguage('en')).toBe('en');
    expect(resolveMeetingLanguage('fr')).toBe('vi');
    expect(resolveMeetingLanguage('')).toBe('vi');
    expect(resolveMeetingLanguage(null)).toBe('vi');
    expect(resolveMeetingLanguage(undefined)).toBe('vi');
  });

  it('boundedTranscriptSeconds guards empty lists, rejects non-finite/negative endSeconds, clamps to [0, 86_400], and avoids spread overflow', () => {
    expect(boundedTranscriptSeconds([])).toBe(0);
    expect(Object.is(boundedTranscriptSeconds([{ endSeconds: -0 }]), 0)).toBe(true);
    expect(boundedTranscriptSeconds([{ endSeconds: 0.1 }, { endSeconds: 9.25 }, { endSeconds: 3 }])).toBe(10);
    expect(boundedTranscriptSeconds([{ endSeconds: 86_400 }])).toBe(TRANSCRIPT_DURATION_MAX_SECONDS);
    expect(boundedTranscriptSeconds([{ endSeconds: 86_400.5 }])).toBe(TRANSCRIPT_DURATION_MAX_SECONDS);
    expect(boundedTranscriptSeconds([{ endSeconds: Number.MAX_SAFE_INTEGER }])).toBe(TRANSCRIPT_DURATION_MAX_SECONDS);

    // 10,000 segments would risk stack/spread pressure under Math.max(...segments); loop handles cleanly.
    const many = Array.from({ length: 10_000 }, (_, i) => ({ endSeconds: i * 1.5 }));
    expect(boundedTranscriptSeconds(many)).toBe(Math.ceil(9_999 * 1.5));

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.001, -5]) {
      let caught: unknown;
      try {
        boundedTranscriptSeconds([{ endSeconds: 1 }, { endSeconds: bad }]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code: 'TRANSCRIPT_FILE_INVALID', status: 422, details: { reason: 'TIMING' } });
    }
  });

  it('resolveImportStartedAt rejects Invalid Date (NaN), future (> now + 5m), and > 10 years ago with TRANSCRIPT_FILE_DATE', () => {
    const now = new Date('2026-12-20T08:00:00.000Z');

    // Omitted startedAt backdates by bounded seconds so ended_at reaches now with full duration.
    expect(resolveImportStartedAt(undefined, 90, now).toISOString()).toBe('2026-12-20T07:58:30.000Z');
    expect(resolveImportStartedAt(undefined, Number.NaN, now).toISOString()).toBe('2026-12-20T08:00:00.000Z');
    expect(resolveImportStartedAt('2026-12-20T08:04:59.000Z', 10, now).toISOString()).toBe('2026-12-20T08:04:59.000Z');

    const badDates = [
      'not-a-date',
      '',
      '2026-99-99T00:00:00.000Z',
      new Date(now.getTime() + 5 * 60 * 1000 + 1).toISOString(),
      new Date(now.getTime() - 10 * 366 * 24 * 3600 * 1000 - 1).toISOString(),
    ];
    for (const raw of badDates) {
      let caught: unknown;
      try {
        resolveImportStartedAt(raw, 10, now);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code: 'TRANSCRIPT_FILE_DATE', status: 422 });
    }
  });

  it('sanitizeTranscriptTitle strips Cc/Cf/bidi/lone surrogates, composes Vietnamese NFD to NFC, clips by code points without splitting surrogates or combining marks, and falls back to UNTITLED', () => {
    expect(sanitizeTranscriptTitle(undefined, 'vi')).toBe('Cuộc họp từ tệp chép lời');
    expect(sanitizeTranscriptTitle(undefined, 'en')).toBe('Meeting from a transcript file');

    // Invisible, control, bidi override, tag, CGJ, whitespace, and lone surrogate strings fall back to UNTITLED.
    expect(sanitizeTranscriptTitle('   \t\n\r\u00A0\u3000\u200B\u200C\u200D\u202E\u2066\uFEFF\u0007\u034F\u{E0001}\uDC00\uD800 \uD800 \uDC00 ', 'vi')).toBe(
      'Cuộc họp từ tệp chép lời',
    );
    expect(sanitizeTranscriptTitle('\u200B\u202E\uFEFF', 'en')).toBe('Meeting from a transcript file');

    // Vietnamese NFD -> NFC even when invisible format/control chars sit between base char and combining mark.
    const nfd = '  Ho\u200B\u0323p  giao\u202E\n\tban\u0085quy\u200B\u0301\u0007 4 \uD800🚀\uDC00  ';
    const cleaned = sanitizeTranscriptTitle(nfd, 'vi');
    expect(cleaned).toBe('Họp giao ban quý 4 🚀');
    expect(cleaned).toBe(cleaned.normalize('NFC'));
    expect(/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(cleaned)).toBe(false);

    // 199 ASCII chars + 1 astral emoji = 200 code points (201 UTF-16 code units): kept intact without splitting surrogate pair.
    const boundaryEmoji = `${'a'.repeat(199)}🚀`;
    expect(sanitizeTranscriptTitle(boundaryEmoji, 'vi')).toBe(boundaryEmoji);

    // >200 astral emojis clip cleanly to 200 valid code points with zero lone surrogates.
    const overEmoji = '🚀'.repeat(205);
    const clippedEmoji = sanitizeTranscriptTitle(overEmoji, 'vi');
    expect(Array.from(clippedEmoji)).toHaveLength(MEETING_TITLE_MAX_CODE_POINTS);
    expect(clippedEmoji).toBe('🚀'.repeat(MEETING_TITLE_MAX_CODE_POINTS));

    // Trailing combining mark (\p{M}) across the 200 code-point boundary is never split from its base letter.
    const splitCombining = `${'a'.repeat(199)}q\u0301`;
    expect(clipTitleCodePoints(splitCombining, 200)).toBe('a'.repeat(199));

    const splitStackedMarks = `${'a'.repeat(198)}q\u0301\u0323`;
    expect(clipTitleCodePoints(splitStackedMarks, 200)).toBe('a'.repeat(198));

    // Trailing space before a dropped split cluster is trimmed cleanly.
    const spaceBeforeCluster = `${'a'.repeat(198)} q\u0301`;
    expect(clipTitleCodePoints(spaceBeforeCluster, 200)).toBe('a'.repeat(198));

    // Combining-marks-only input exceeding 200 code points collapses to empty and falls back to UNTITLED.
    expect(sanitizeTranscriptTitle('\u0301'.repeat(205), 'vi')).toBe('Cuộc họp từ tệp chép lời');
  });
});

describe('meetingImportTranscriptFile hardening (#10835)', () => {
  it('blocks non-user and MCP actors before touching the database', async () => {
    const hAgent = createHarness({}, { actor: { type: 'agent', agentId: '00000000-0000-7000-8000-000000000501', runId: '00000000-0000-7000-8000-000000000502' } });
    await expect(meetingImportTranscriptFile.handler(hAgent.ctx, baseImportInput())).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(hAgent.queries).toHaveLength(0);

    const hMcp = createHarness(
      {},
      {
        actor: {
          type: 'user',
          userId: RECORDER_ID,
          aal: 'aal1',
          mcp: { grantId: 'g1', clientId: 'c1', clientName: 'Client', scopes: ['ludy.read'], kind: 'company' },
        },
      },
    );
    await expect(meetingImportTranscriptFile.handler(hMcp.ctx, baseImportInput())).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(hMcp.queries).toHaveLength(0);
  });

  it('rejects Invalid Date startedAt with TRANSCRIPT_FILE_DATE before inserting a meeting', async () => {
    const h = createHarness();
    await expect(meetingImportTranscriptFile.handler(h.ctx, baseImportInput({ startedAt: 'not-a-valid-date' }))).rejects.toMatchObject({
      code: 'TRANSCRIPT_FILE_DATE',
      status: 422,
    });
    expect(h.queries).toHaveLength(0);
  });

  it('writes NFC-sanitized title, finite clamped seconds, deterministic ctx.now, tainted file segments, and secret-free audit', async () => {
    const now = new Date('2026-12-20T10:00:00.000Z');
    const h = createHarness({}, { now });
    const rawTitle = 'Ho\u200B\u0323p  tua\u0302\u0300n\u202E 🚀\uD800';
    const out = await meetingImportTranscriptFile.handler(h.ctx, baseImportInput({ title: rawTitle }));

    expect(out.stored).toBe(2);
    expect(h.getInsertedMeetingParams()).toContain('Họp tuần 🚀');
    expect(h.getInsertedMeetingParams()).toContain(now);

    // ended_at UPDATE binds finite integer seconds (ceil(9.25) = 10) and ctx.now (not pg_catalog.now()).
    const endedUpdate = h.getUpdatedEndedAtQuery();
    expect(endedUpdate).not.toBeNull();
    expect(endedUpdate?.parameters).toContain(10);
    expect(endedUpdate?.parameters).toContain(now);
    expect(endedUpdate?.sql.toLowerCase()).not.toContain('pg_catalog.now()');

    // Every stored segment stays tainted with source = 'file' and stage = 'draft'.
    expect(h.insertedSegments).toHaveLength(2);
    for (const seg of h.insertedSegments) {
      expect(seg.tainted).toBe(true);
      expect(seg.source).toBe('file');
      expect(seg.stage).toBe('draft');
    }

    // Audit carries IDs/counts only, never transcript text or meeting title.
    expect(h.audits).toHaveLength(1);
    const auditJson = JSON.stringify(h.audits[0]);
    expect(auditJson).not.toContain('Xin chào');
    expect(auditJson).not.toContain('Họp');
  });

  it('falls back to UNTITLED when supplied title contains only invisible/control characters', async () => {
    const h = createHarness();
    await meetingImportTranscriptFile.handler(h.ctx, baseImportInput({ language: 'en', title: '\u200B\u202E\uFEFF\u0007' }));
    expect(h.getInsertedMeetingParams()).toContain('Meeting from a transcript file');
  });
});

describe('meetingTranscriptAttachFile hardening (#10835)', () => {
  it('blocks non-user and MCP actors before any database read or lock', async () => {
    const hAgent = createHarness(
      { preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-30' } },
      { actor: { type: 'agent', agentId: '00000000-0000-7000-8000-000000000501', runId: '00000000-0000-7000-8000-000000000502' } },
    );
    await expect(meetingTranscriptAttachFile.handler(hAgent.ctx, baseAttachInput())).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(hAgent.queries).toHaveLength(0);

    const hMcp = createHarness(
      { preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-30' } },
      {
        actor: {
          type: 'user',
          userId: RECORDER_ID,
          aal: 'aal1',
          mcp: { grantId: 'g1', clientId: 'c1', clientName: 'Client', scopes: ['ludy.read'], kind: 'company' },
        },
      },
    );
    await expect(meetingTranscriptAttachFile.handler(hMcp.ctx, baseAttachInput())).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(hMcp.queries).toHaveLength(0);
  });

  it('enforces ctx.now retention across the Vietnam UTC+7 midnight boundary before acquiring lockMeetingMedia', async () => {
    // 2026-12-20T16:59:59Z = 2026-12-20 23:59:59 ICT -> text_day 2026-12-21 is still active.
    const beforeMidnightVn = new Date('2026-12-20T16:59:59.000Z');
    const hActive = createHarness(
      { preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-21' } },
      { now: beforeMidnightVn },
    );
    const ok = await meetingTranscriptAttachFile.handler(hActive.ctx, baseAttachInput());
    expect(ok).toEqual({ meetingId: MEETING_ID, stored: 2, labelled: true, estimatedTimes: false });
    expect(hActive.events.indexOf('precheck_meeting')).toBeLessThan(hActive.events.indexOf('lock_meeting_media'));
    expect(hActive.events.indexOf('lock_meeting_media')).toBeLessThan(hActive.events.indexOf('lock_attach_meeting'));
    // Zero redundant unlocked language SELECT before lockMeetingMedia, and zero FOR SHARE locks anywhere.
    expect(hActive.events.filter((e) => e === 'precheck_meeting')).toHaveLength(1);
    expect(hActive.events).not.toContain('reread_meeting_unlocked');
    expect(hActive.events).not.toContain('lock_meeting_share');

    // 2026-12-20T17:00:00Z = 2026-12-21 00:00:00 ICT -> text_day 2026-12-21 has expired; must fail 404 BEFORE lockMeetingMedia.
    const atMidnightVn = new Date('2026-12-20T17:00:00.000Z');
    const hExpired = createHarness(
      { preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-21' } },
      { now: atMidnightVn },
    );
    await expect(meetingTranscriptAttachFile.handler(hExpired.ctx, baseAttachInput())).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hExpired.events).toEqual(['precheck_meeting']);
  });

  it('refuses non-recorders and unreadable meetings before acquiring lockMeetingMedia', async () => {
    const hNonRecorder = createHarness({
      preCheckRow: { id: MEETING_ID, recorder_user_id: OTHER_USER_ID, language: 'vi', text_day: '2026-12-30' },
    });
    await expect(meetingTranscriptAttachFile.handler(hNonRecorder.ctx, baseAttachInput())).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(hNonRecorder.events).toEqual(['precheck_meeting']);

    const hMissing = createHarness({ preCheckRow: null });
    await expect(meetingTranscriptAttachFile.handler(hMissing.ctx, baseAttachInput())).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hMissing.events).toEqual(['precheck_meeting']);
  });

  it('re-verifies retention, ownership, and 403 vs 404 RLS disambiguation under FOR NO KEY UPDATE after locking', async () => {
    const now = new Date('2026-12-20T08:00:00.000Z');

    // 1. Meeting text retention expires between pre-check and FOR NO KEY UPDATE lock -> 404 MEETING_NOT_FOUND.
    const hExpiredAfterLock = createHarness(
      {
        preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-25' },
        lockedRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-20' },
      },
      { now },
    );
    await expect(meetingTranscriptAttachFile.handler(hExpiredAfterLock.ctx, baseAttachInput())).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hExpiredAfterLock.events).toEqual(['precheck_meeting', 'lock_meeting_media', 'lock_attach_meeting']);
    expect(hExpiredAfterLock.insertedSegments).toHaveLength(0);

    // 2. Concurrent recorder transfer causes meeting_update RLS to return 0 rows on FOR NO KEY UPDATE;
    // unlocked re-read sees readable unexpired meeting with a different recorder -> 403 FORBIDDEN.
    const hTransferredRls = createHarness(
      {
        preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-25' },
        lockedRow: null,
        postLockFallbackRow: { id: MEETING_ID, recorder_user_id: OTHER_USER_ID, language: 'vi', text_day: '2026-12-25' },
      },
      { now },
    );
    await expect(meetingTranscriptAttachFile.handler(hTransferredRls.ctx, baseAttachInput())).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(hTransferredRls.events).toEqual([
      'precheck_meeting',
      'lock_meeting_media',
      'lock_attach_meeting',
      'reread_meeting_unlocked',
    ]);

    // 3. Concurrent delete or expiry causes 0 rows on FOR NO KEY UPDATE and 0 rows (or expired) on unlocked re-read -> 404 MEETING_NOT_FOUND.
    const hDeletedAfterLock = createHarness(
      {
        preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-25' },
        lockedRow: null,
        postLockFallbackRow: null,
      },
      { now },
    );
    await expect(meetingTranscriptAttachFile.handler(hDeletedAfterLock.ctx, baseAttachInput())).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hDeletedAfterLock.events).toEqual([
      'precheck_meeting',
      'lock_meeting_media',
      'lock_attach_meeting',
      'reread_meeting_unlocked',
    ]);

    // 4. Locked row directly shows a different recorder -> 403 FORBIDDEN without writing.
    const hChangedRecorderDirect = createHarness(
      {
        preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-25' },
        lockedRow: { id: MEETING_ID, recorder_user_id: OTHER_USER_ID, language: 'vi', text_day: '2026-12-25' },
      },
      { now },
    );
    await expect(meetingTranscriptAttachFile.handler(hChangedRecorderDirect.ctx, baseAttachInput())).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(hChangedRecorderDirect.insertedSegments).toHaveLength(0);
  });

  it('parses using the locked row language and falls back safely to vi on unknown language values', async () => {
    const unlabelledTxt = 'Hello team\nLet us review the numbers';

    // Meeting language changed to 'en' under the lock -> default speaker is 'Speaker'.
    const hEn = createHarness({
      preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-30' },
      lockedRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'en', text_day: '2026-12-30' },
    });
    await meetingTranscriptAttachFile.handler(hEn.ctx, baseAttachInput({ format: 'txt', text: unlabelledTxt }));
    expect(hEn.insertedSegments.length).toBeGreaterThan(0);
    expect(hEn.insertedSegments.every((s) => s.speakerLabel === 'Speaker')).toBe(true);
    expect(hEn.insertedSegments.every((s) => s.tainted === true && s.source === 'file')).toBe(true);

    // Unexpected locked language falls back safely to 'vi' ('Người nói').
    const hUnknown = createHarness({
      preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-30' },
      lockedRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'ja', text_day: '2026-12-30' },
    });
    await meetingTranscriptAttachFile.handler(hUnknown.ctx, baseAttachInput({ format: 'txt', text: unlabelledTxt }));
    expect(hUnknown.insertedSegments.length).toBeGreaterThan(0);
    expect(hUnknown.insertedSegments.every((s) => s.speakerLabel === 'Người nói')).toBe(true);
  });

  it('uses deterministic ctx.now (never pg_catalog.now()) for the 90-second active-capture check and refuses with MEETING_IN_PROGRESS', async () => {
    const now = new Date('2026-12-20T12:34:56.000Z');
    const hCapturing = createHarness(
      {
        preCheckRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi', text_day: '2026-12-30' },
        activeCapture: true,
      },
      { now },
    );
    await expect(meetingTranscriptAttachFile.handler(hCapturing.ctx, baseAttachInput())).rejects.toMatchObject({
      code: 'MEETING_IN_PROGRESS',
      status: 409,
    });
    const capSql = hCapturing.getCaptureQuery();
    expect(capSql).not.toBeNull();
    expect(capSql?.sql.toLowerCase()).not.toContain('pg_catalog.now()');
    expect(capSql?.sql.toLowerCase()).toContain("interval '90 seconds'");
    expect(capSql?.sql.toLowerCase()).toContain('limit 1');
    expect(capSql?.parameters).toContain(now);
    expect(hCapturing.insertedSegments).toHaveLength(0);
  });
});
