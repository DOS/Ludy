// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/transcript.ts (#11006):
//   1. Deterministic ctx.now clock (openMeeting, transcriptDraftStore, transcriptCorrect, transcriptMergeLines, transcriptGet) and updated_at: now
//   2. Post-lock retention and recorder verification under FOR NO KEY UPDATE with 403 vs 404 RLS disambiguation (zero FOR SHARE)
//   3. PII multiset comparison via EXCEPT ALL on sanitized text in transcriptCorrect (blocks 1-for-1 substitution and duplication)
//   4. Pure Unicode NUL/BiDi/control hygiene, NFC speaker comparison, code-point bounds, and empty-merge 422 INVALID
//   5. O(1) locked adjacency check in transcriptMergeLines and active-stage int32-safe missingAnchors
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
import { TRANSCRIPT_SPEAKER_MAX, TRANSCRIPT_TEXT_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  clockNow,
  isValidAnchorSecond,
  lockMeeting,
  missingAnchors,
  normalizeSpeakerLabel,
  openMeeting,
  replaceDraft,
  sanitizeSpeakerLabel,
  sanitizeTranscriptText,
  stripUnsafeUnicode,
  transcriptCorrect,
  transcriptDraftStore,
  transcriptGet,
  transcriptMergeLines,
} from '../src/transcript.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const SEG_A = '00000000-0000-7000-8000-000000000301';
const SEG_B = '00000000-0000-7000-8000-000000000302';
const SEG_C = '00000000-0000-7000-8000-000000000303';
const SEG_MERGED = '00000000-0000-7000-8000-000000000399';
const SEG_PUB = '00000000-0000-7000-8000-000000000401';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface MockSegmentRow {
  id: string;
  meeting_id?: string;
  start_seconds: string;
  end_seconds: string;
  speaker_label: string;
  text: string;
  stage: 'draft' | 'published';
  corrected?: boolean;
  tainted?: boolean;
  source_run_id?: string | null;
  source?: string;
}

interface MockDbState {
  preMeetingRow?: MockMeetingRow | null;
  lockedMeetingRow?: MockMeetingRow | null;
  postLockMeetingRow?: MockMeetingRow | null;
  importedState?: { imported: boolean; claimed: boolean };
  segments?: MockSegmentRow[];
  lockedCorrectSegment?: { id: string; text: string; speaker_label: string } | null;
  draftChapters?: Array<{ id: string; start_seconds: number }>;
  piiOverride?: { text_adds_pii: boolean; label_adds_pii: boolean } | null;
  emptyPiiResult?: boolean;
}

function defaultMeeting(overrides: Partial<MockMeetingRow> = {}): MockMeetingRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    text_day: '2026-12-21',
    ...overrides,
  };
}

function defaultSegment(id: string, start: string, end: string, text: string, speaker = 'Người nói 1', stage: 'draft' | 'published' = 'draft'): MockSegmentRow {
  return {
    id,
    meeting_id: MEETING_ID,
    start_seconds: start,
    end_seconds: end,
    speaker_label: speaker,
    text,
    stage,
    corrected: false,
    tainted: false,
    source_run_id: null,
    source: 'ludy',
  };
}

// Lightweight JS replica of ludy_kernel.text_detect multiset difference for mock-trx tests.
function mockDetectPii(text: string): Array<{ kind: string; norm: string }> {
  const out: Array<{ kind: string; norm: string }> = [];
  for (const m of text.matchAll(/[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g)) {
    out.push({ kind: 'email', norm: m[0].trim().toLowerCase() });
  }
  for (const m of text.matchAll(/\b0\d{9}\b/g)) {
    out.push({ kind: 'phone', norm: m[0].trim().toLowerCase() });
  }
  return out;
}

function multisetHasAddedPii(nextText: string, oldText: string): boolean {
  const counts = new Map<string, number>();
  for (const item of mockDetectPii(oldText)) {
    const key = `${item.kind}\0${item.norm}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const item of mockDetectPii(nextText)) {
    const key = `${item.kind}\0${item.norm}`;
    const remaining = counts.get(key) ?? 0;
    if (remaining <= 0) return true;
    counts.set(key, remaining - 1);
  }
  return false;
}

function compareOrder(aStart: string, aId: string, bStart: string, bId: string): number {
  const diff = Number(aStart) - Number(bStart);
  if (diff !== 0) return diff;
  return aId.toLowerCase().localeCompare(bId.toLowerCase());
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
  const insertedBatches: number[] = [];
  const insertedRows: Array<Record<string, unknown>> = [];
  let updatedSegmentQuery: CompiledQuery | null = null;
  let unlockedMeetingReadCount = 0;

  const segments = (initial.segments ?? []).map((s) => ({ ...s }));

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        events.push('lock_meeting_media');
        return { rows: [] as R[] };
      }

      if (lower.includes('from ludy_meetings.meeting m') && lower.includes('as imported')) {
        events.push('check_import_state');
        const st = initial.importedState ?? { imported: false, claimed: false };
        return { rows: [st] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
        events.push('lock_meeting_share');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for no key update')) {
        if (lower.includes('text_retention_date')) {
          events.push('lock_recorder_meeting');
          const row = initial.lockedMeetingRow !== undefined ? initial.lockedMeetingRow : (initial.preMeetingRow ?? defaultMeeting());
          return { rows: (row ? [row] : []) as R[] };
        }
        events.push('lock_meeting_basic');
        const row = initial.lockedMeetingRow !== undefined ? initial.lockedMeetingRow : (initial.preMeetingRow ?? defaultMeeting());
        return { rows: (row ? [{ id: row.id }] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        unlockedMeetingReadCount += 1;
        events.push(unlockedMeetingReadCount === 1 ? 'open_meeting' : 'reread_meeting_unlocked');
        const row =
          unlockedMeetingReadCount === 1
            ? (initial.preMeetingRow !== undefined ? initial.preMeetingRow : defaultMeeting())
            : (initial.postLockMeetingRow !== undefined ? initial.postLockMeetingRow : (initial.preMeetingRow ?? null));
        return { rows: (row ? [row] : []) as R[] };
      }

      if (lower.includes('update "ludy_meetings"."meeting"')) {
        events.push('update_meeting_cut');
        return { rows: [] as R[] };
      }

      if (lower.includes('ludy_kernel.text_detect')) {
        events.push('text_detect_multiset');
        if (initial.emptyPiiResult) return { rows: [] as R[] };
        if (initial.piiOverride) return { rows: [initial.piiOverride] as R[] };
        const [checkText, newText, oldText, checkLabel, newLabel, oldLabel] = compiled.parameters;
        const textAdds = checkText === true ? multisetHasAddedPii(String(newText ?? ''), String(oldText ?? '')) : false;
        const labelAdds = checkLabel === true ? multisetHasAddedPii(String(newLabel ?? ''), String(oldLabel ?? '')) : false;
        return { rows: [{ text_adds_pii: textAdds, label_adds_pii: labelAdds }] as R[] };
      }

      if (lower.includes('select distinct pg_catalog.floor(s.start_seconds)::int as second')) {
        events.push('missing_anchors');
        const hasDraft = segments.some((s) => s.stage === 'draft');
        const activeStage = hasDraft ? 'draft' : 'published';
        const validSeconds = Array.isArray(compiled.parameters[4]) ? (compiled.parameters[4] as number[]) : [];
        const wanted = new Set(validSeconds);
        const found = new Set<number>();
        for (const seg of segments) {
          if (seg.stage !== activeStage) continue;
          const sec = Math.floor(Number(seg.start_seconds));
          if (wanted.has(sec)) found.add(sec);
        }
        return { rows: Array.from(found).map((second) => ({ second })) as R[] };
      }

      if (lower.includes('select 1 as one') && lower.includes('from ludy_meetings.transcript_segment')) {
        events.push('check_between');
        const firstStart = String(compiled.parameters[2]);
        const firstId = String(compiled.parameters[3]);
        const secondStart = String(compiled.parameters[4]);
        const secondId = String(compiled.parameters[5]);
        const hasBetween = segments.some(
          (s) =>
            s.stage === 'draft' &&
            compareOrder(s.start_seconds, s.id, firstStart, firstId) > 0 &&
            compareOrder(s.start_seconds, s.id, secondStart, secondId) < 0,
        );
        return { rows: (hasBetween ? [{ one: 1 }] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."transcript_segment"') && lower.includes('for update')) {
        if (lower.includes('any(')) {
          events.push('lock_merge_segments');
          const ids = Array.isArray(compiled.parameters[3]) ? (compiled.parameters[3] as string[]) : [];
          const idSet = new Set(ids);
          const matched = segments
            .filter((s) => s.stage === 'draft' && idSet.has(s.id))
            .sort((a, b) => a.id.localeCompare(b.id));
          return { rows: matched as R[] };
        }
        events.push('lock_correct_segment');
        if (initial.lockedCorrectSegment !== undefined) {
          return { rows: (initial.lockedCorrectSegment ? [initial.lockedCorrectSegment] : []) as R[] };
        }
        const segId = String(compiled.parameters[1]);
        const hit = segments.find((s) => s.id === segId && s.stage === 'draft');
        return { rows: (hit ? [{ id: hit.id, text: hit.text, speaker_label: hit.speaker_label }] : []) as R[] };
      }

      if (lower.includes('delete from "ludy_meetings"."transcript_segment"')) {
        events.push('delete_draft_segments');
        if (lower.includes('returning')) {
          const ids = Array.isArray(compiled.parameters[3]) ? (compiled.parameters[3] as string[]) : [];
          const idSet = new Set(ids);
          const removed = segments.filter((s) => s.stage === 'draft' && idSet.has(s.id)).map((s) => ({ id: s.id }));
          return { rows: removed as R[] };
        }
        return { rows: [] as R[] };
      }

      if (lower.includes('delete from "ludy_meetings"."live_line"')) {
        events.push('delete_live_lines');
        return { rows: [] as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."transcript_segment"')) {
        events.push('insert_segments');
        const colMatch = /\(([^)]+)\)\s+values/i.exec(compiled.sql);
        const cols = (colMatch?.[1] ?? '')
          .split(',')
          .map((c) => c.trim().replace(/^"|"$/g, ''));
        const rowCount = cols.length > 0 ? Math.floor(compiled.parameters.length / cols.length) : 1;
        insertedBatches.push(rowCount);
        for (let r = 0; r < rowCount; r += 1) {
          const rec: Record<string, unknown> = {};
          for (let c = 0; c < cols.length; c += 1) {
            rec[cols[c]!] = compiled.parameters[r * cols.length + c];
          }
          insertedRows.push(rec);
        }
        if (lower.includes('returning')) {
          return { rows: [{ id: SEG_MERGED }] as R[] };
        }
        return { rows: [] as R[] };
      }

      if (lower.includes('update "ludy_meetings"."transcript_segment"')) {
        events.push('update_segment');
        updatedSegmentQuery = compiled;
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
        if (lower.includes('any(')) {
          events.push('fallback_existing_segments');
          const ids = Array.isArray(compiled.parameters[2]) ? (compiled.parameters[2] as string[]) : [];
          const idSet = new Set(ids);
          const matched = segments.filter((s) => idSet.has(s.id)).map((s) => ({ id: s.id, stage: s.stage }));
          return { rows: matched as R[] };
        }
        if (lower.includes('"meeting_id"') && !lower.includes('order by')) {
          events.push('lookup_correct_segment');
          const segId = String(compiled.parameters[1]);
          const hit = segments.find((s) => s.id === segId && s.stage === 'draft');
          return { rows: (hit ? [{ id: hit.id, meeting_id: hit.meeting_id ?? MEETING_ID }] : []) as R[] };
        }
        events.push('read_segments');
        return { rows: segments as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_chapter"')) {
        events.push('check_chapters');
        const firstFloor = Number(compiled.parameters[3]);
        const secondFloor = Number(compiled.parameters[4]);
        const hit = (initial.draftChapters ?? []).find((c) => c.start_seconds > firstFloor && c.start_seconds <= secondFloor);
        return { rows: (hit ? [{ id: hit.id }] : []) as R[] };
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

  const actor: CommandContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };
  const baseNow = opts.omitNow ? undefined : (opts.now ?? new Date('2026-12-20T10:00:00.000Z'));

  const commandCtx = {
    trx: db as unknown as Transaction<Database>,
    orgId: ORG_ID,
    actor,
    ...(baseNow === undefined ? {} : { now: baseNow }),
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  } as unknown as CommandContext;

  const queryCtx = {
    trx: db as unknown as Transaction<Database>,
    orgId: ORG_ID,
    actor,
    ...(baseNow === undefined ? {} : { now: baseNow }),
  } as unknown as QueryContext;

  return {
    trx: db as unknown as Transaction<Database>,
    commandCtx,
    queryCtx,
    queries,
    events,
    audits,
    insertedBatches,
    insertedRows,
    getUpdatedSegmentQuery: () => updatedSegmentQuery,
  };
}

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError | null> {
  try {
    await fn();
    return null;
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
}

describe('transcript hardening (#11006)', () => {
  describe('1. deterministic ctx.now clock and retention boundaries', () => {
    it('returns valid ctx.now and falls back safely on omitted, NaN, or out-of-range dates', () => {
      const h = createHarness();
      const valid = new Date('2026-12-20T16:59:59.999Z');
      expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: valid })).toBe(valid);

      const fallbackOmitted = clockNow({ trx: h.trx, orgId: ORG_ID });
      expect(fallbackOmitted instanceof Date && Number.isFinite(fallbackOmitted.getTime())).toBe(true);

      const fallbackNaN = clockNow({ trx: h.trx, orgId: ORG_ID, now: new Date(Number.NaN) });
      expect(Number.isFinite(fallbackNaN.getTime())).toBe(true);

      const fallbackTooLate = clockNow({ trx: h.trx, orgId: ORG_ID, now: new Date('9999-12-31T20:00:00.000Z') });
      expect(fallbackTooLate.getUTCFullYear()).toBeLessThan(9999);
    });

    it('enforces Vietnam UTC+7 midnight retention boundary via ctx.now in openMeeting and transcriptGet', async () => {
      const beforeMidnightVn = new Date('2026-12-20T16:59:59.999Z'); // 2026-12-20 23:59:59.999 ICT
      const atMidnightVn = new Date('2026-12-20T17:00:00.000Z'); // 2026-12-21 00:00:00.000 ICT

      const hActive = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
          segments: [defaultSegment(SEG_A, '0', '5', 'Xin chào')],
        },
        { now: beforeMidnightVn },
      );
      const got = await transcriptGet.handler(hActive.queryCtx, { meetingId: MEETING_ID });
      expect(got.stage).toBe('draft');
      expect(got.segments).toHaveLength(1);
      expect(hActive.events).not.toContain('lock_meeting_share');
      expect(hActive.events).not.toContain('lock_recorder_meeting');

      const hExpired = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
          segments: [defaultSegment(SEG_A, '0', '5', 'Xin chào')],
        },
        { now: atMidnightVn },
      );
      const err = await catchDomainError(() => transcriptGet.handler(hExpired.queryCtx, { meetingId: MEETING_ID }));
      expect(err).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      // Backwards-compatible 3-arg openMeeting and 3-arg lockMeeting still work cleanly.
      const hCompat = createHarness({ preMeetingRow: defaultMeeting({ text_day: '2099-01-01' }) });
      const m = await openMeeting(hCompat.trx, ORG_ID, MEETING_ID);
      expect(m.id).toBe(MEETING_ID);
      await lockMeeting(hCompat.trx, ORG_ID, MEETING_ID);
      expect(hCompat.events).toContain('lock_meeting_basic');
    });

    it('persists deterministic ctx.now as updated_at in transcriptCorrect (never pg_catalog.now())', async () => {
      const fixedNow = new Date('2026-12-20T12:34:56.789Z');
      const h = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
          segments: [defaultSegment(SEG_A, '0', '5', 'Xin chao')],
        },
        { now: fixedNow },
      );
      const res = await transcriptCorrect.handler(h.commandCtx, { segmentId: SEG_A, text: 'Xin chào' });
      expect(res).toEqual({ segmentId: SEG_A, corrected: true });
      const upd = h.getUpdatedSegmentQuery();
      expect(upd).not.toBeNull();
      expect(upd!.sql.toLowerCase()).not.toContain('pg_catalog.now');
      expect(upd!.parameters).toContain(fixedNow);
      expect(h.audits).toEqual([{ segmentId: SEG_A, meetingId: MEETING_ID, textChanged: true, labelChanged: false }]);
    });
  });

  describe('2. post-lock retention and recorder verification (TOCTOU + 403 vs 404)', () => {
    it('re-verifies retention under FOR NO KEY UPDATE in transcriptDraftStore and rejects expired/transferred/deleted meetings', async () => {
      const now = new Date('2026-12-20T17:00:00.000Z'); // 2026-12-21 ICT

      // 1. Concurrent retention expiry observed after acquiring FOR NO KEY UPDATE -> 404, zero writes.
      const hExpiredAfterLock = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22' }),
          lockedMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
        },
        { now },
      );
      const errExp = await catchDomainError(() =>
        transcriptDraftStore.handler(hExpiredAfterLock.commandCtx, {
          meetingId: MEETING_ID,
          segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'Nam', text: 'Nội dung' }],
        }),
      );
      expect(errExp).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(hExpiredAfterLock.events).toEqual(['open_meeting', 'lock_meeting_media', 'check_import_state', 'lock_recorder_meeting']);
      expect(hExpiredAfterLock.insertedRows).toHaveLength(0);
      expect(hExpiredAfterLock.audits).toHaveLength(0);

      // 2. Concurrent recorder transfer yields 0 rows under meeting_update RLS -> unlocked re-read sees different recorder -> 403 FORBIDDEN.
      const hTransferredRls = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: RECORDER_ID }),
          lockedMeetingRow: null,
          postLockMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: OTHER_USER_ID }),
        },
        { now },
      );
      const errTrans = await catchDomainError(() =>
        transcriptDraftStore.handler(hTransferredRls.commandCtx, {
          meetingId: MEETING_ID,
          segments: [],
        }),
      );
      expect(errTrans).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(hTransferredRls.events).toEqual(['open_meeting', 'lock_recorder_meeting', 'reread_meeting_unlocked']);
      expect(hTransferredRls.events).not.toContain('lock_meeting_share');

      // 3. Concurrent deletion yields 0 rows on FOR NO KEY UPDATE and 0 rows on unlocked re-read -> 404 MEETING_NOT_FOUND.
      const hDeleted = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22' }),
          lockedMeetingRow: null,
          postLockMeetingRow: null,
        },
        { now },
      );
      const errDel = await catchDomainError(() =>
        transcriptDraftStore.handler(hDeleted.commandCtx, { meetingId: MEETING_ID, segments: [] }),
      );
      expect(errDel).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(hDeleted.events).toEqual(['open_meeting', 'lock_recorder_meeting', 'reread_meeting_unlocked']);
    });

    it('re-verifies retention and ownership under FOR NO KEY UPDATE in transcriptCorrect and transcriptMergeLines', async () => {
      const now = new Date('2026-12-20T17:00:00.000Z'); // 2026-12-21 ICT

      // transcriptCorrect: post-lock retention expiry -> 404 MEETING_NOT_FOUND, zero updates.
      const hCorrExp = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22' }),
          lockedMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
          segments: [defaultSegment(SEG_A, '0', '5', 'Dòng cũ')],
        },
        { now },
      );
      expect(
        await catchDomainError(() => transcriptCorrect.handler(hCorrExp.commandCtx, { segmentId: SEG_A, text: 'Dòng mới' })),
      ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(hCorrExp.events).not.toContain('update_segment');

      // transcriptCorrect: post-lock recorder transfer (0 rows under RLS) -> 404 TRANSCRIPT_SEGMENT_NOT_FOUND (non-disclosure).
      const hCorrTrans = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22' }),
          lockedMeetingRow: null,
          postLockMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: OTHER_USER_ID }),
          segments: [defaultSegment(SEG_A, '0', '5', 'Dòng cũ')],
        },
        { now },
      );
      expect(
        await catchDomainError(() => transcriptCorrect.handler(hCorrTrans.commandCtx, { segmentId: SEG_A, text: 'Dòng mới' })),
      ).toMatchObject({ code: 'TRANSCRIPT_SEGMENT_NOT_FOUND', status: 404 });

      // transcriptMergeLines: post-lock recorder transfer (0 rows under RLS) -> 403 FORBIDDEN.
      const hMergeTrans = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22' }),
          lockedMeetingRow: null,
          postLockMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: OTHER_USER_ID }),
          segments: [defaultSegment(SEG_A, '0', '5', 'Một'), defaultSegment(SEG_B, '5', '10', 'Hai')],
        },
        { now },
      );
      expect(
        await catchDomainError(() =>
          transcriptMergeLines.handler(hMergeTrans.commandCtx, { meetingId: MEETING_ID, firstSegmentId: SEG_A, secondSegmentId: SEG_B }),
        ),
      ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

      // Non-user actors refused before any DB query.
      const hSys = createHarness({}, { actor: { type: 'system', component: 'worker' } });
      expect(
        await catchDomainError(() => transcriptDraftStore.handler(hSys.commandCtx, { meetingId: MEETING_ID, segments: [] })),
      ).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(hSys.queries).toHaveLength(0);
    });
  });

  describe('3. PII multiset comparison in transcriptCorrect', () => {
    it('blocks 1-for-1 PII substitution, PII duplication, and zero-width smuggled PII via EXCEPT ALL', async () => {
      const baseSeg = defaultSegment(SEG_A, '0', '10', 'Liên hệ demo@example.com trước thứ Sáu', 'Người nói 1');

      // 1-for-1 email substitution (same count = 1, different entity) -> MUST be rejected.
      const hSub = createHarness({ segments: [baseSeg] });
      const errSub = await catchDomainError(() =>
        transcriptCorrect.handler(hSub.commandCtx, {
          segmentId: SEG_A,
          text: 'Liên hệ victim@example.com trước thứ Sáu',
        }),
      );
      expect(errSub).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });
      expect(hSub.events).not.toContain('update_segment');
      expect(hSub.audits).toHaveLength(0);

      // Verify SQL uses EXCEPT ALL with normalized lower(btrim(match_text)), never count(*) >.
      const detectQuery = hSub.queries.find((q) => q.sql.toLowerCase().includes('ludy_kernel.text_detect'));
      expect(detectQuery).toBeDefined();
      expect(detectQuery!.sql.toLowerCase()).toContain('except all');
      expect(detectQuery!.sql.toLowerCase()).toContain('pg_catalog.lower(pg_catalog.btrim(d.match_text))');
      expect(detectQuery!.sql.toLowerCase()).not.toContain('count(*)');

      // 1-for-1 cross-kind substitution (email -> phone) -> MUST be rejected.
      const hCrossKind = createHarness({ segments: [baseSeg] });
      expect(
        await catchDomainError(() =>
          transcriptCorrect.handler(hCrossKind.commandCtx, {
            segmentId: SEG_A,
            text: 'Gọi 0912345678 trước thứ Sáu',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });

      // Duplicating an existing PII value (1 -> 2 copies) -> MUST be rejected by EXCEPT ALL multiset difference.
      const hDup = createHarness({ segments: [baseSeg] });
      expect(
        await catchDomainError(() =>
          transcriptCorrect.handler(hDup.commandCtx, {
            segmentId: SEG_A,
            text: 'Liên hệ demo@example.com hoặc demo@example.com',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });

      // Zero-width / BiDi smuggled PII is stripped BEFORE text_detect runs.
      const hSmuggle = createHarness({ segments: [defaultSegment(SEG_A, '0', '10', 'Không có dữ liệu cá nhân')] });
      expect(
        await catchDomainError(() =>
          transcriptCorrect.handler(hSmuggle.commandCtx, {
            segmentId: SEG_A,
            text: 'Gửi tới vic\u200btim\u202e@example.com nhé',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });
      const smuggleDetect = hSmuggle.queries.find((q) => q.sql.toLowerCase().includes('ludy_kernel.text_detect'));
      expect(smuggleDetect?.parameters[1]).toBe('Gửi tới victim@example.com nhé');

      // Speaker label PII substitution -> rejected.
      const hSpeakerPii = createHarness({ segments: [defaultSegment(SEG_A, '0', '10', 'Xin chào', 'a@example.com')] });
      expect(
        await catchDomainError(() =>
          transcriptCorrect.handler(hSpeakerPii.commandCtx, {
            segmentId: SEG_A,
            speakerLabel: 'b@example.com',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });

      // Keeping the exact same PII entity (case normalized) while editing surrounding text succeeds.
      const hSame = createHarness({ segments: [baseSeg] });
      const ok = await transcriptCorrect.handler(hSame.commandCtx, {
        segmentId: SEG_A,
        text: 'Email hỗ trợ DEMO@EXAMPLE.COM trong tuần này',
      });
      expect(ok).toEqual({ segmentId: SEG_A, corrected: true });
      expect(hSame.events).toContain('update_segment');

      // Forged redaction mark is rejected before text_detect.
      const hForged = createHarness({ segments: [defaultSegment(SEG_A, '0', '10', 'Xin chào')] });
      expect(
        await catchDomainError(() =>
          transcriptCorrect.handler(hForged.commandCtx, {
            segmentId: SEG_A,
            text: 'Gửi [đã\u200b ẩn: email] nhé',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_REDACTION_MARK_FORGED', status: 422 });
      expect(hForged.events).not.toContain('text_detect_multiset');
    });
  });

  describe('4. Unicode NUL/BiDi/control hygiene, code-point bounds, and NFC speaker equality', () => {
    it('strips NUL, C0/C1 controls, BiDi, zero-width invisibles, and lone surrogates while composing NFC', () => {
      const nfd = 'Nguy\u00ea\u0303n\u0000 \u202eVa\u0306n\u200b\u0007\u0085An\ud800 👍';
      const cleaned = stripUnsafeUnicode(nfd);
      expect(cleaned).toBe('Nguyễn Văn An 👍');
      expect(cleaned).toBe(cleaned.normalize('NFC'));

      // Inline breaks become spaces instead of gluing words together.
      expect(sanitizeTranscriptText('Dòng một\r\nDòng\thai')).toBe('Dòng một Dòng hai');

      // Invisible-only / NUL-only / BiDi-only / lone-surrogate strings rejected with 422 INVALID.
      for (const bad of ['', '   ', '\u0000\u0007\u001b\u007f\u0080\u009f', '\u200b\u200c\u200d\u202e\u2066\ufeff\u034f', '\ud800', '\udfff', '\udfff\ud800']) {
        expect(() => sanitizeTranscriptText(bad)).toThrowError(DomainError);
        try {
          sanitizeTranscriptText(bad);
        } catch (err) {
          expect(err).toMatchObject({ code: 'INVALID', status: 422 });
        }
        try {
          sanitizeSpeakerLabel(bad);
        } catch (err) {
          expect(err).toMatchObject({ code: 'INVALID', status: 422 });
        }
      }

      // Code-point length bounds (valid surrogate-pair emoji count as 1 code point each, not 2 UTF-16 units).
      const maxEmojiText = '👍'.repeat(TRANSCRIPT_TEXT_MAX);
      expect(maxEmojiText.length).toBe(TRANSCRIPT_TEXT_MAX * 2);
      expect(sanitizeTranscriptText(maxEmojiText)).toBe(maxEmojiText);
      try {
        sanitizeTranscriptText('👍'.repeat(TRANSCRIPT_TEXT_MAX + 1));
        expect.unreachable('expected TRANSCRIPT_TEXT_TOO_LONG');
      } catch (err) {
        expect(err).toMatchObject({ code: 'TRANSCRIPT_TEXT_TOO_LONG', status: 422 });
      }

      const maxEmojiSpeaker = '👍'.repeat(TRANSCRIPT_SPEAKER_MAX);
      expect(sanitizeSpeakerLabel(maxEmojiSpeaker)).toBe(maxEmojiSpeaker);
      try {
        sanitizeSpeakerLabel('👍'.repeat(TRANSCRIPT_SPEAKER_MAX + 1));
        expect.unreachable('expected INVALID');
      } catch (err) {
        expect(err).toMatchObject({ code: 'INVALID', status: 422 });
      }

      // NFC speaker normalization matches decomposed vs composed Vietnamese labels.
      expect(normalizeSpeakerLabel('Nguy\u00ea\u0303n An\u200b')).toBe(normalizeSpeakerLabel('Nguyễn An'));
    });

    it('sanitizes draft_store segments, rejects invisible-only before locking, and preserves 500-row batching', async () => {
      // Invisible-only segment fails 422 INVALID before lockMeetingMedia or FOR NO KEY UPDATE.
      const hBad = createHarness();
      expect(
        await catchDomainError(() =>
          transcriptDraftStore.handler(hBad.commandCtx, {
            meetingId: MEETING_ID,
            segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'Nam', text: '\u200b\u202e\u0000' }],
          }),
        ),
      ).toMatchObject({ code: 'INVALID', status: 422 });
      expect(hBad.events).toEqual(['open_meeting']);

      // 501 segments insert in 2 batches (500 + 1) with sanitized NFC text and speaker labels.
      const hBatch = createHarness();
      const many = Array.from({ length: 501 }, (_, i) => ({
        startSeconds: i,
        endSeconds: i + 1,
        speakerLabel: i === 0 ? 'Nguy\u00ea\u0303n\u200b' : 'Nam',
        text: i === 0 ? 'Ch\u00e0o\u0000 b\u1ea1n\u202e' : `Dòng ${i}`,
      }));
      const stored = await transcriptDraftStore.handler(hBatch.commandCtx, { meetingId: MEETING_ID, segments: many });
      expect(stored).toEqual({ meetingId: MEETING_ID, stored: 501 });
      expect(hBatch.insertedBatches).toEqual([500, 1]);
      expect(hBatch.insertedRows[0]?.speaker_label).toBe('Nguyễn');
      expect(hBatch.insertedRows[0]?.text).toBe('Chào bạn');
      expect(hBatch.audits).toEqual([{ meetingId: MEETING_ID, stored: 501 }]);

      // Backwards-compatible replaceDraft still uses basic lockMeeting and sanitizes text.
      const hReplace = createHarness();
      await replaceDraft({ trx: hReplace.trx, orgId: ORG_ID }, MEETING_ID, [
        { startSeconds: 0, endSeconds: 2, speakerLabel: 'Anh\u200b Nam', text: 'Xin\u0000 chào' },
      ]);
      expect(hReplace.events).toContain('lock_meeting_basic');
      expect(hReplace.insertedRows[0]?.speaker_label).toBe('Anh Nam');
      expect(hReplace.insertedRows[0]?.text).toBe('Xin chào');
    });

    it('matches NFD vs NFC speakers in transcriptMergeLines and throws 422 INVALID (never TRANSCRIPT_TEXT_TOO_LONG) on empty merged text', async () => {
      // NFD vs NFC speaker labels merge WITHOUT confirmDifferentSpeaker.
      const hNfc = createHarness({
        segments: [
          defaultSegment(SEG_A, '0.500', '4.000', 'Chào mọi người,', 'Nguy\u00ea\u0303n An'),
          defaultSegment(SEG_B, '4.000', '8.500', 'bắt đầu họp nhé.', 'Nguyễn An'),
        ],
      });
      const merged = await transcriptMergeLines.handler(hNfc.commandCtx, {
        meetingId: MEETING_ID,
        firstSegmentId: SEG_A,
        secondSegmentId: SEG_B,
      });
      expect(merged).toEqual({
        meetingId: MEETING_ID,
        mergedSegmentId: SEG_MERGED,
        removedSegmentIds: [SEG_A, SEG_B],
        startSeconds: 0.5,
        endSeconds: 8.5,
        speakerLabel: 'Nguyễn An',
        text: 'Chào mọi người, bắt đầu họp nhé.',
      });
      expect(hNfc.audits).toEqual([{ meetingId: MEETING_ID, mergedSegmentId: SEG_MERGED, removedSegmentIds: [SEG_A, SEG_B] }]);

      // Invisible-only merged text throws 422 INVALID (never TRANSCRIPT_TEXT_TOO_LONG).
      const hEmpty = createHarness({
        segments: [
          defaultSegment(SEG_A, '0', '2', '\u200b\u0000', 'An'),
          defaultSegment(SEG_B, '2', '4', '\u202e\ufeff', 'An'),
        ],
      });
      const emptyErr = await catchDomainError(() =>
        transcriptMergeLines.handler(hEmpty.commandCtx, {
          meetingId: MEETING_ID,
          firstSegmentId: SEG_A,
          secondSegmentId: SEG_B,
        }),
      );
      expect(emptyErr).toMatchObject({ code: 'INVALID', status: 422 });
      expect(emptyErr?.code).not.toBe('TRANSCRIPT_TEXT_TOO_LONG');
      expect(hEmpty.events).not.toContain('delete_draft_segments');

      // Overlong merged text still throws 422 TRANSCRIPT_TEXT_TOO_LONG.
      const hLong = createHarness({
        segments: [
          defaultSegment(SEG_A, '0', '2', 'a'.repeat(2500), 'An'),
          defaultSegment(SEG_B, '2', '4', 'b'.repeat(2500), 'An'),
        ],
      });
      expect(
        await catchDomainError(() =>
          transcriptMergeLines.handler(hLong.commandCtx, {
            meetingId: MEETING_ID,
            firstSegmentId: SEG_A,
            secondSegmentId: SEG_B,
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_TEXT_TOO_LONG', status: 422 });
    });
  });

  describe('5. O(1) locked adjacency check in transcriptMergeLines and active-stage int32-safe missingAnchors', () => {
    it('locks candidate rows in canonical ORDER BY id FOR UPDATE and uses O(1) LIMIT 1 between-check without full-transcript fetch', async () => {
      // Adjacent merge: verifies lock order, canonical lockIds, LIMIT 1 between-check, and NO full-meeting read.
      const hAdj = createHarness({
        segments: [
          defaultSegment(SEG_A, '1.000', '3.000', 'Một', 'An'),
          defaultSegment(SEG_B, '3.000', '6.000', 'Hai', 'An'),
        ],
      });
      const res = await transcriptMergeLines.handler(hAdj.commandCtx, {
        meetingId: MEETING_ID,
        firstSegmentId: SEG_A,
        secondSegmentId: SEG_B,
      });
      expect(res.mergedSegmentId).toBe(SEG_MERGED);
      expect(hAdj.events).not.toContain('read_segments');
      expect(hAdj.events).toContain('lock_merge_segments');
      expect(hAdj.events).toContain('check_between');

      const lockQuery = hAdj.queries.find((q) => q.sql.toLowerCase().includes('for update'));
      expect(lockQuery?.sql.toLowerCase()).toContain('order by "id"');
      expect(lockQuery?.parameters[3]).toEqual([SEG_A, SEG_B]);

      const betweenQuery = hAdj.queries.find((q) => q.sql.toLowerCase().includes('select 1 as one'));
      expect(betweenQuery?.sql.toLowerCase()).toContain('limit 1');
      expect(betweenQuery?.sql.toLowerCase()).toContain('(s.start_seconds, s.id) >');
      expect(betweenQuery?.sql.toLowerCase()).toContain('(s.start_seconds, s.id) <');

      // Non-adjacent (SEG_B falls strictly between SEG_A and SEG_C) -> 409 TRANSCRIPT_MERGE_NOT_ADJACENT.
      const hNonAdj = createHarness({
        segments: [
          defaultSegment(SEG_A, '1.000', '3.000', 'Một', 'An'),
          defaultSegment(SEG_B, '3.000', '6.000', 'Giữa', 'An'),
          defaultSegment(SEG_C, '6.000', '9.000', 'Ba', 'An'),
        ],
      });
      expect(
        await catchDomainError(() =>
          transcriptMergeLines.handler(hNonAdj.commandCtx, {
            meetingId: MEETING_ID,
            firstSegmentId: SEG_A,
            secondSegmentId: SEG_C,
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_MERGE_NOT_ADJACENT', status: 409 });

      // Tie on start_seconds with intermediate id (SEG_A < SEG_B < SEG_C all at 5.000) -> caught by (start_seconds, id) tuple check!
      const hTieBetween = createHarness({
        segments: [
          defaultSegment(SEG_A, '5.000', '6.000', 'A', 'An'),
          defaultSegment(SEG_B, '5.000', '6.000', 'B', 'An'),
          defaultSegment(SEG_C, '5.000', '6.000', 'C', 'An'),
        ],
      });
      expect(
        await catchDomainError(() =>
          transcriptMergeLines.handler(hTieBetween.commandCtx, {
            meetingId: MEETING_ID,
            firstSegmentId: SEG_A,
            secondSegmentId: SEG_C,
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_MERGE_NOT_ADJACENT', status: 409 });

      // Reversed order (SEG_B -> SEG_A) fails BEFORE between-query.
      const hRev = createHarness({
        segments: [
          defaultSegment(SEG_A, '1.000', '3.000', 'Một', 'An'),
          defaultSegment(SEG_B, '3.000', '6.000', 'Hai', 'An'),
        ],
      });
      expect(
        await catchDomainError(() =>
          transcriptMergeLines.handler(hRev.commandCtx, {
            meetingId: MEETING_ID,
            firstSegmentId: SEG_B,
            secondSegmentId: SEG_A,
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_MERGE_NOT_ADJACENT', status: 409 });
      expect(hRev.events).not.toContain('check_between');

      // Published segment -> 409 TRANSCRIPT_NOT_DRAFT via unlocked fallback (never FOR SHARE/FOR UPDATE on published).
      const hPub = createHarness({
        segments: [
          defaultSegment(SEG_A, '1.000', '3.000', 'Nháp', 'An', 'draft'),
          defaultSegment(SEG_PUB, '10.000', '15.000', 'Công bố', 'An', 'published'),
        ],
      });
      expect(
        await catchDomainError(() =>
          transcriptMergeLines.handler(hPub.commandCtx, {
            meetingId: MEETING_ID,
            firstSegmentId: SEG_A,
            secondSegmentId: SEG_PUB,
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_NOT_DRAFT', status: 409 });
      expect(hPub.events).toContain('fallback_existing_segments');
      expect(hPub.events).not.toContain('lock_meeting_share');

      // Missing/cross-org segment -> 404 TRANSCRIPT_SEGMENT_NOT_FOUND.
      const hMiss = createHarness({ segments: [defaultSegment(SEG_A, '1.000', '3.000', 'Nháp', 'An', 'draft')] });
      expect(
        await catchDomainError(() =>
          transcriptMergeLines.handler(hMiss.commandCtx, {
            meetingId: MEETING_ID,
            firstSegmentId: SEG_A,
            secondSegmentId: SEG_C,
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_SEGMENT_NOT_FOUND', status: 404 });

      // Uppercase UUID inputs normalize cleanly for duplicate check, canonical lock order, and row matching.
      const hUpperDup = createHarness({
        segments: [
          defaultSegment(SEG_A, '1.000', '3.000', 'Một', 'An'),
          defaultSegment(SEG_B, '3.000', '6.000', 'Hai', 'An'),
        ],
      });
      expect(
        await catchDomainError(() =>
          transcriptMergeLines.handler(hUpperDup.commandCtx, {
            meetingId: MEETING_ID,
            firstSegmentId: SEG_A.toUpperCase(),
            secondSegmentId: SEG_A,
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_MERGE_NOT_ADJACENT', status: 409 });
      const hUpperMerge = createHarness({
        segments: [
          defaultSegment(SEG_A, '1.000', '3.000', 'Một', 'An'),
          defaultSegment(SEG_B, '3.000', '6.000', 'Hai', 'An'),
        ],
      });
      const upperMerged = await transcriptMergeLines.handler(hUpperMerge.commandCtx, {
        meetingId: MEETING_ID,
        firstSegmentId: SEG_A.toUpperCase(),
        secondSegmentId: SEG_B.toUpperCase(),
      });
      expect(upperMerged.removedSegmentIds).toEqual([SEG_A, SEG_B]);
    });

    it('validates int32 bounds before querying in missingAnchors and scopes to active stage (draft over published)', async () => {
      expect(isValidAnchorSecond(0)).toBe(true);
      expect(isValidAnchorSecond(2_147_483_647)).toBe(true);
      expect(isValidAnchorSecond(-1)).toBe(false);
      expect(isValidAnchorSecond(1.5)).toBe(false);
      expect(isValidAnchorSecond(Number.NaN)).toBe(false);
      expect(isValidAnchorSecond(Number.POSITIVE_INFINITY)).toBe(false);
      expect(isValidAnchorSecond(2_147_483_648)).toBe(false);

      // Empty array -> 0 DB queries.
      const hEmpty = createHarness();
      expect(await missingAnchors({ trx: hEmpty.trx, orgId: ORG_ID }, MEETING_ID, [])).toEqual([]);
      expect(hEmpty.queries).toHaveLength(0);

      // All invalid numbers -> marked missing with 0 DB queries (no int4 overflow 500).
      const hInvalidOnly = createHarness();
      const badSeconds = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, Number.MAX_SAFE_INTEGER];
      expect(await missingAnchors({ trx: hInvalidOnly.trx, orgId: ORG_ID }, MEETING_ID, badSeconds)).toEqual(badSeconds);
      expect(hInvalidOnly.queries).toHaveLength(0);

      // When draft segments exist alongside older published segments, ONLY draft anchors match.
      const hDraftActive = createHarness({
        segments: [
          defaultSegment(SEG_A, '0.200', '5.000', 'Nháp 0', 'An', 'draft'),
          defaultSegment(SEG_B, '10.900', '15.000', 'Nháp 10', 'An', 'draft'),
          defaultSegment(SEG_PUB, '99.000', '105.000', 'Bản cũ 99', 'An', 'published'),
        ],
      });
      const draftMissing = await missingAnchors({ trx: hDraftActive.trx, orgId: ORG_ID }, MEETING_ID, [0, 10, 99, -2, 2_147_483_648, 10]);
      expect(draftMissing).toEqual([99, -2, 2_147_483_648]);
      expect(hDraftActive.queries).toHaveLength(1);
      // Only deduplicated valid int32 values are sent to PostgreSQL ::int[].
      expect(hDraftActive.queries[0]?.parameters[4]).toEqual([0, 10, 99]);
      expect(hDraftActive.queries[0]?.sql.toLowerCase()).toContain("d.stage = 'draft'");

      // When NO draft segments exist, published anchors match.
      const hPubOnly = createHarness({
        segments: [defaultSegment(SEG_PUB, '99.400', '105.000', 'Bản công bố 99', 'An', 'published')],
      });
      const pubMissing = await missingAnchors({ trx: hPubOnly.trx, orgId: ORG_ID }, MEETING_ID, [99, 100]);
      expect(pubMissing).toEqual([100]);
      expect(hPubOnly.queries).toHaveLength(1);
    });
  });
});
