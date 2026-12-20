// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hardened meetings.transcript.download and helpers (#10597):
//   1. Single-query meeting + retention read with deterministic clock and 404 fail-closed (no FOR SHARE, no NoResultError 500)
//   2. Bounded single-stage transcript_segment read via readingStage + SQL stage filter + LIMIT TRANSCRIPT_EXPORT_LINES_MAX
//   3. Resilient meeting day parsing (started_at -> created_at -> now) preventing RangeError
//   4. Single-pass cleaning + exact empty-export (409 TRANSCRIPT_EXPORT_EMPTY) and lines count parity
//   5. End-to-end TXT/SRT/DOCX output and filename hygiene for hostile timestamps, titles, and dates
import { inflateRawSync } from 'node:zlib';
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
import { TRANSCRIPT_EXPORT_MIMES, TRANSCRIPT_EXPORT_NAME_MAX } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import {
  TRANSCRIPT_EXPORT_LINES_MAX,
  clockNow,
  readTranscriptExportMeeting,
  resolveMeetingDay,
  transcriptDownload,
} from '../src/transcript-export.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const MEETING_ID = '00000000-0000-7000-8000-000000000101';
const USER_ID = '00000000-0000-7000-8000-000000000201';

interface MockMeetingRow {
  id: string;
  title: string;
  started_at: Date | string | null;
  created_at: Date | string;
  text_day: string | null;
}

interface MockSegmentRow {
  id: string;
  start_seconds: string;
  end_seconds: string;
  speaker_label: string;
  text: string;
  stage: 'draft' | 'published';
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  segments: MockSegmentRow[];
}

function unzipDocumentXml(base64: string): string {
  const buf = Buffer.from(base64, 'base64');
  const end = buf.length - 22;
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i += 1) {
    const packed = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    if (name === 'word/document.xml') {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      return inflateRawSync(buf.subarray(start, start + packed)).toString('utf8');
    }
    at += 46 + nameLength;
  }
  throw new Error('word/document.xml not found in docx archive');
}

function createHarness(
  initial: MockDbState,
  opts: { actorType?: 'user' | 'system'; userId?: string; now?: Date | undefined } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        return { rows: (state.meeting ? [state.meeting] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
        let rows = state.segments.slice();
        const stageMatch = lower.match(/"stage"\s*=\s*\$(\d+)/);
        if (stageMatch?.[1]) {
          const stageParam = compiled.parameters[Number(stageMatch[1]) - 1];
          rows = rows.filter((r) => r.stage === stageParam);
        }
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') {
            rows = rows.slice(0, limitParam);
          }
        }
        return { rows: rows as R[] };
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

  const actor =
    opts.actorType === 'system'
      ? { type: 'system' as const }
      : { type: 'user' as const, userId: opts.userId ?? USER_ID, aal: 'aal1' as const };

  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor,
    trx: db as unknown as Transaction<Database>,
  };
  if ('now' in opts) {
    baseCtx.now = opts.now;
  } else {
    baseCtx.now = new Date('2026-12-20T04:00:00.000Z');
  }

  return {
    state,
    queries,
    trx: db as unknown as Transaction<Database>,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

const defaultMeeting = (over: Partial<MockMeetingRow> = {}): MockMeetingRow => ({
  id: MEETING_ID,
  title: 'Họp giao ban tuần',
  started_at: new Date('2026-11-14T17:30:00.000Z'),
  created_at: new Date('2026-11-14T17:00:00.000Z'),
  text_day: '2026-12-31',
  ...over,
});

const segment = (
  id: string,
  startSeconds: string,
  endSeconds: string,
  speakerLabel: string,
  text: string,
  stage: 'draft' | 'published' = 'published',
): MockSegmentRow => ({
  id,
  start_seconds: startSeconds,
  end_seconds: endSeconds,
  speaker_label: speakerLabel,
  text,
  stage,
});

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('transcript-export hardening (#10597)', () => {
  describe('0. query metadata and actor guard', () => {
    it('preserves sensitive audit metadata, role access, and rejects non-user actors before querying', async () => {
      expect(transcriptDownload.name).toBe('meetings.transcript.download');
      expect(transcriptDownload.sensitive).toBe(true);
      expect(transcriptDownload.access).toEqual(['owner', 'admin', 'member']);
      expect(transcriptDownload.target?.({ meetingId: MEETING_ID, format: 'txt' })).toEqual({
        type: 'meetings.meeting',
        id: MEETING_ID,
      });

      const sys = createHarness(
        { meeting: defaultMeeting(), segments: [segment('1', '5', '9', 'Minh', 'Chào')] },
        { actorType: 'system' },
      );
      const err = await catchDomainError(() =>
        transcriptDownload.handler(sys.queryCtx, { meetingId: MEETING_ID, format: 'txt' }),
      );
      expect(err.code).toBe('FORBIDDEN');
      expect(err.status).toBe(403);
      expect(sys.queries).toHaveLength(0);
    });
  });

  describe('1. single-query meeting + retention read (no FOR SHARE, no NoResultError 500)', () => {
    it('queries ludy_meetings.meeting exactly once with org_id, id, text_retention_date::text and no FOR SHARE', async () => {
      const h = createHarness({
        meeting: defaultMeeting(),
        segments: [segment('1', '5', '9', 'Minh', 'Chào mọi người', 'published')],
      });

      const out = await transcriptDownload.handler(h.queryCtx, { meetingId: MEETING_ID, format: 'txt' });
      expect(out.format).toBe('txt');
      expect(out.mimeType).toBe(TRANSCRIPT_EXPORT_MIMES.txt);
      expect(out.filename).toBe('Bản ghi - Họp giao ban tuần - 2026-11-15.txt');
      expect(out.lines).toBe(1);

      const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
      expect(meetingQueries).toHaveLength(1);
      const sqlLower = (meetingQueries[0]?.sql ?? '').toLowerCase();
      expect(sqlLower).toContain('text_retention_date::text');
      expect(sqlLower).not.toContain('for share');
      expect(sqlLower).not.toContain('for update');
      expect(sqlLower).not.toContain('for no key update');
      expect(meetingQueries[0]?.parameters).toEqual([ORG_ID, MEETING_ID]);
    });

    it('fails closed with 404 MEETING_NOT_FOUND when meeting is missing (concurrent delete or RLS denial)', async () => {
      const h = createHarness({ meeting: null, segments: [] });
      const err = await catchDomainError(() =>
        transcriptDownload.handler(h.queryCtx, { meetingId: MEETING_ID, format: 'txt' }),
      );
      expect(err.code).toBe('MEETING_NOT_FOUND');
      expect(err.status).toBe(404);
      expect(h.queries).toHaveLength(1);
    });

    it('enforces text_retention_date against Vietnam calendar day (UTC+7 boundary)', async () => {
      // 2026-12-19T17:00:00Z is 2026-12-20T00:00:00+07:00 in Vietnam.
      const vnMidnight = new Date('2026-12-19T17:00:00.000Z');

      const expiredSameDay = createHarness(
        { meeting: defaultMeeting({ text_day: '2026-12-20' }), segments: [segment('1', '1', '2', 'Hà', 'x')] },
        { now: vnMidnight },
      );
      const errSame = await catchDomainError(() =>
        readTranscriptExportMeeting(expiredSameDay.queryCtx, MEETING_ID, vnMidnight),
      );
      expect(errSame.code).toBe('MEETING_NOT_FOUND');
      expect(errSame.status).toBe(404);

      const expiredPast = createHarness(
        { meeting: defaultMeeting({ text_day: '2026-12-19' }), segments: [segment('1', '1', '2', 'Hà', 'x')] },
        { now: vnMidnight },
      );
      const errPast = await catchDomainError(() =>
        transcriptDownload.handler(expiredPast.queryCtx, { meetingId: MEETING_ID, format: 'srt' }),
      );
      expect(errPast.code).toBe('MEETING_NOT_FOUND');
      expect(errPast.status).toBe(404);

      const activeFuture = createHarness(
        { meeting: defaultMeeting({ text_day: '2026-12-21' }), segments: [segment('1', '1', '2', 'Hà', 'Còn hạn')] },
        { now: vnMidnight },
      );
      const okFuture = await transcriptDownload.handler(activeFuture.queryCtx, { meetingId: MEETING_ID, format: 'txt' });
      expect(okFuture.lines).toBe(1);

      const activeForever = createHarness(
        { meeting: defaultMeeting({ text_day: null }), segments: [segment('1', '1', '2', 'Hà', 'Lưu mãi')] },
        { now: vnMidnight },
      );
      const okForever = await transcriptDownload.handler(activeForever.queryCtx, { meetingId: MEETING_ID, format: 'txt' });
      expect(okForever.lines).toBe(1);
    });
  });

  describe('2. bounded single-stage segment read via readingStage + SQL filter + LIMIT', () => {
    it('reads only draft rows in SQL when a draft exists, without loading published rows', async () => {
      const h = createHarness({
        meeting: defaultMeeting(),
        segments: [
          segment('1', '1', '3', 'Hà', 'Đã xuất bản', 'published'),
          segment('2', '2', '4', 'Minh', 'Bản nháp riêng', 'draft'),
        ],
      });

      const out = await transcriptDownload.handler(h.queryCtx, { meetingId: MEETING_ID, format: 'txt' });
      const text = Buffer.from(out.contentBase64, 'base64').toString('utf8');
      expect(text).toBe('[00:00:02] Minh: Bản nháp riêng\n');
      expect(text).not.toContain('Đã xuất bản');
      expect(out.lines).toBe(1);

      const segQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."transcript_segment"'));
      expect(segQueries).toHaveLength(2);
      // First query is readingStage: stage = 'draft', limit 1.
      expect(segQueries[0]?.parameters).toEqual([ORG_ID, MEETING_ID, 'draft', 1]);
      // Second query filters stage = 'draft' in SQL and applies TRANSCRIPT_EXPORT_LINES_MAX limit.
      expect(segQueries[1]?.sql.toLowerCase()).toContain('"stage" =');
      expect(segQueries[1]?.sql.toLowerCase()).toContain('limit');
      expect(segQueries[1]?.parameters).toEqual([ORG_ID, MEETING_ID, 'draft', TRANSCRIPT_EXPORT_LINES_MAX]);
    });

    it('reads only published rows in SQL when no draft exists', async () => {
      const h = createHarness({
        meeting: defaultMeeting(),
        segments: [
          segment('1', '5', '9', 'Minh', 'Dòng một', 'published'),
          segment('2', '12', '15', 'Hà', 'Dòng hai', 'published'),
        ],
      });

      const out = await transcriptDownload.handler(h.queryCtx, { meetingId: MEETING_ID, format: 'txt' });
      expect(out.lines).toBe(2);

      const segQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."transcript_segment"'));
      expect(segQueries).toHaveLength(2);
      expect(segQueries[0]?.parameters).toEqual([ORG_ID, MEETING_ID, 'draft', 1]);
      expect(segQueries[1]?.parameters).toEqual([ORG_ID, MEETING_ID, 'published', TRANSCRIPT_EXPORT_LINES_MAX]);
    });

    it('bounds segment reads to TRANSCRIPT_EXPORT_LINES_MAX (10_000) rows', async () => {
      expect(TRANSCRIPT_EXPORT_LINES_MAX).toBe(10_000);
      const many: MockSegmentRow[] = Array.from({ length: TRANSCRIPT_EXPORT_LINES_MAX + 5 }, (_, i) =>
        segment(String(i + 1), String(i), String(i + 1), 'Minh', `Line ${i + 1}`, 'published'),
      );
      const h = createHarness({ meeting: defaultMeeting(), segments: many });

      const out = await transcriptDownload.handler(h.queryCtx, { meetingId: MEETING_ID, format: 'txt' });
      expect(out.lines).toBe(TRANSCRIPT_EXPORT_LINES_MAX);
    });
  });

  describe('3. resilient meeting day parsing and deterministic clock', () => {
    it('falls back started_at -> created_at -> fallbackNow without throwing RangeError', () => {
      const now = new Date('2026-12-20T04:00:00.000Z');
      expect(resolveMeetingDay({ started_at: '2026-11-14T17:30:00.000Z', created_at: '2026-11-10T00:00:00.000Z' }, now)).toBe('2026-11-15');
      expect(resolveMeetingDay({ started_at: 'not-a-date', created_at: '2026-11-14T17:30:00.000Z' }, now)).toBe('2026-11-15');
      expect(resolveMeetingDay({ started_at: new Date(Number.NaN), created_at: new Date('2026-11-14T17:30:00.000Z') }, now)).toBe('2026-11-15');
      expect(resolveMeetingDay({ started_at: null, created_at: '   ' }, now)).toBe('2026-12-20');
      expect(resolveMeetingDay({ started_at: 'invalid', created_at: new Date(Number.NaN) }, now)).toBe('2026-12-20');
      // Out-of-range ISO years fall back cleanly instead of throwing RangeError inside vnDay.
      expect(resolveMeetingDay({ started_at: new Date('9999-12-31T23:00:00.000Z'), created_at: 'bad' }, now)).toBe('2026-12-20');
    });

    it('clockNow honors finite ctx.now and falls back to current Date when invalid or omitted', () => {
      const fixed = new Date('2026-12-20T04:00:00.000Z');
      const h = createHarness({ meeting: null, segments: [] }, { now: fixed });
      expect(clockNow(h.queryCtx).getTime()).toBe(fixed.getTime());

      const hInvalid = createHarness({ meeting: null, segments: [] }, { now: new Date(Number.NaN) });
      expect(Number.isFinite(clockNow(hInvalid.queryCtx).getTime())).toBe(true);

      const hOmitted = createHarness({ meeting: null, segments: [] }, { now: undefined });
      expect(Number.isFinite(clockNow(hOmitted.queryCtx).getTime())).toBe(true);
    });

    it('uses created_at and then captured now in transcriptDownload when started_at is invalid', async () => {
      const now = new Date('2026-12-20T04:00:00.000Z');
      const h = createHarness(
        {
          meeting: defaultMeeting({ started_at: 'not-a-date', created_at: 'also-invalid' }),
          segments: [segment('1', '5', '9', 'Minh', 'Xin chào', 'published')],
        },
        { now },
      );

      const docx = await transcriptDownload.handler(h.queryCtx, { meetingId: MEETING_ID, format: 'docx' });
      expect(docx.filename).toBe('Bản ghi - Họp giao ban tuần - 2026-12-20.docx');
      const xml = unzipDocumentXml(docx.contentBase64);
      expect(xml).toContain('Ngày 20/12/2026');
      expect(xml).not.toContain('undefined');
    });
  });

  describe('4. empty export detection and exact lines count without duplicate cleaning corruption', () => {
    it('throws 409 TRANSCRIPT_EXPORT_EMPTY when stage has 0 rows or only invisible/whitespace text', async () => {
      const empty = createHarness({ meeting: defaultMeeting(), segments: [] });
      const errEmpty = await catchDomainError(() =>
        transcriptDownload.handler(empty.queryCtx, { meetingId: MEETING_ID, format: 'txt' }),
      );
      expect(errEmpty.code).toBe('TRANSCRIPT_EXPORT_EMPTY');
      expect(errEmpty.status).toBe(409);

      const invisible = createHarness({
        meeting: defaultMeeting(),
        segments: [segment('1', '1', '2', 'Minh', '  \u200b\u202e\n\t  ', 'published')],
      });
      const errInvisible = await catchDomainError(() =>
        transcriptDownload.handler(invisible.queryCtx, { meetingId: MEETING_ID, format: 'docx' }),
      );
      expect(errInvisible.code).toBe('TRANSCRIPT_EXPORT_EMPTY');
      expect(errInvisible.status).toBe(409);
    });

    it('reports exact exportable line count and normalizes non-finite/negative timestamps and overlong titles', async () => {
      const h = createHarness({
        meeting: defaultMeeting({ title: `${'Họp'.repeat(40)}....` }),
        segments: [
          segment('1', '-10', '-5', 'Minh', 'Âm thời gian', 'published'),
          segment('2', '1', '2', 'Hà', '   \u200b  ', 'published'),
          segment('3', 'NaN', 'Infinity', 'Lan', 'Giá trị lạ', 'published'),
        ],
      });

      const srt = await transcriptDownload.handler(h.queryCtx, { meetingId: MEETING_ID, format: 'srt' });
      expect(srt.lines).toBe(2);
      expect(srt.filename.length).toBeLessThanOrEqual(TRANSCRIPT_EXPORT_NAME_MAX);
      expect(srt.filename.endsWith(' - 2026-11-15.srt')).toBe(true);
      expect(srt.filename).not.toMatch(/\. - 2026-11-15\.srt$/);

      const decoded = Buffer.from(srt.contentBase64, 'base64').toString('utf8');
      expect(decoded).toBe(
        '1\n00:00:00,000 --> 00:00:02,000\nMinh: Âm thời gian\n\n2\n00:00:00,000 --> 00:00:02,000\nLan: Giá trị lạ\n\n',
      );
    });
  });
});
