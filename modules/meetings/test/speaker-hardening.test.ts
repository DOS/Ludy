// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/speaker.ts (#11111):
//   1. PII multiset comparison via EXCEPT ALL and fail-closed detect when !detected[0]
//   2. Post-lock retention and recorder verification under FOR NO KEY UPDATE with 403 vs 404 RLS disambiguation, plus deterministic clockNow(ctx) and updated_at: now
//   3. Unicode NFC and BiDi/control/lone-surrogate hygiene across SPEAKER_NAME_INVALID, SPEAKER_NAME_UNCHANGED, SPEAKER_NAME_TAKEN, and persistence
//   4. Bounded meeting_reader / draftLabels queries with deterministic ORDER BY + LIMIT and case-insensitive UUID lookup in attendeeNames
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
import { TRANSCRIPT_SPEAKER_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  SPEAKER_ATTENDEE_READERS_MAX,
  SPEAKER_DRAFT_LABELS_MAX,
  SPEAKER_MEMBER_PROFILES_BATCH,
  attendeeNames,
  cleanName,
  draftLabels,
  speakerName,
} from '../src/speaker.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-00000000010a';
const OTHER_USER_ID = '00000000-0000-7000-8000-00000000010b';
const READER_A_ID = '00000000-0000-7000-8000-00000000010c';
const READER_B_ID = '00000000-0000-7000-8000-00000000010d';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const SEG_A = '00000000-0000-7000-8000-000000000301';
const SEG_B = '00000000-0000-7000-8000-000000000302';
const SEG_C = '00000000-0000-7000-8000-000000000303';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface MockSegmentRow {
  id: string;
  speaker_label: string;
  stage: 'draft' | 'published';
}

interface MockProfileRow {
  user_id: string;
  display_name: string | null;
}

interface MockDbState {
  preMeetingRow?: MockMeetingRow | null;
  lockedMeetingRow?: MockMeetingRow | null;
  postLockMeetingRow?: MockMeetingRow | null;
  segments?: MockSegmentRow[];
  readers?: Array<{ user_id: string }>;
  profiles?: MockProfileRow[];
  piiOverride?: { label_adds_pii: boolean } | null;
  emptyPiiResult?: boolean;
  updateReturnsEmpty?: boolean;
}

function defaultMeeting(overrides: Partial<MockMeetingRow> = {}): MockMeetingRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    text_day: '2026-12-21',
    ...overrides,
  };
}

function defaultSegment(id: string, speakerLabel: string, stage: 'draft' | 'published' = 'draft'): MockSegmentRow {
  return { id, speaker_label: speakerLabel, stage };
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
  for (const m of text.matchAll(/\b\d{12}\b/g)) {
    out.push({ kind: 'cccd', norm: m[0].trim().toLowerCase() });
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
  const profileBatchSizes: number[] = [];
  let updatedSegmentQuery: CompiledQuery | null = null;
  let unlockedMeetingReadCount = 0;
  let inFlightQueries = 0;
  let maxConcurrentQueries = 0;

  const segments = (initial.segments ?? []).map((s) => ({ ...s }));
  const readers = (initial.readers ?? []).map((r) => ({ ...r }));
  const profiles = (initial.profiles ?? []).map((p) => ({ ...p }));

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
          events.push(unlockedMeetingReadCount === 1 ? 'open_meeting' : 'reread_meeting_unlocked');
          const row =
            unlockedMeetingReadCount === 1
              ? (initial.preMeetingRow !== undefined ? initial.preMeetingRow : defaultMeeting())
              : (initial.postLockMeetingRow !== undefined ? initial.postLockMeetingRow : (initial.preMeetingRow ?? null));
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_reader"')) {
          events.push('read_meeting_readers');
          const limitParam = compiled.parameters[compiled.parameters.length - 1];
          const limit = typeof limitParam === 'number' ? limitParam : readers.length;
          return { rows: readers.slice(0, limit) as R[] };
        }

        if (lower.includes('ludy_kernel.member_profiles')) {
          events.push('read_member_profiles');
          const ids = Array.isArray(compiled.parameters[0]) ? (compiled.parameters[0] as string[]) : [];
          profileBatchSizes.push(ids.length);
          const wanted = new Set(ids.map((id) => id.toLowerCase()));
          const matched = profiles.filter((p) => wanted.has(p.user_id.toLowerCase()));
          return { rows: matched as R[] };
        }

        if (lower.includes('ludy_kernel.text_detect')) {
          events.push('text_detect_multiset');
          if (initial.emptyPiiResult) return { rows: [] as R[] };
          if (initial.piiOverride) return { rows: [initial.piiOverride] as R[] };
          const [nextLabel, oldLabel] = compiled.parameters;
          const labelAdds = multisetHasAddedPii(String(nextLabel ?? ''), String(oldLabel ?? ''));
          return { rows: [{ label_adds_pii: labelAdds }] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment"') && lower.includes('distinct')) {
          const hasCursor = lower.includes('"speaker_label" >');
          events.push(hasCursor ? 'draft_labels_page' : 'draft_labels');
          const limitParam = compiled.parameters[compiled.parameters.length - 1];
          const limit = typeof limitParam === 'number' ? limitParam : segments.length;
          const cursor = hasCursor ? String(compiled.parameters[3] ?? '') : null;
          const unique = Array.from(new Set(segments.filter((s) => s.stage === 'draft').map((s) => s.speaker_label)))
            .sort()
            .filter((label) => (cursor === null ? true : label > cursor))
            .slice(0, limit);
          return { rows: unique.map((speaker_label) => ({ speaker_label })) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment"') && !lower.includes('for update')) {
          events.push('check_draft_label_exists');
          const label = String(compiled.parameters[3] ?? '');
          const hit = segments.find((s) => s.stage === 'draft' && s.speaker_label === label);
          return { rows: (hit ? [{ id: hit.id }] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment"') && lower.includes('for update')) {
          events.push('lock_segments');
          const label = String(compiled.parameters[3] ?? '');
          const matched = segments
            .filter((s) => s.stage === 'draft' && s.speaker_label === label)
            .sort((a, b) => a.id.localeCompare(b.id))
            .map((s) => ({ id: s.id, speaker_label: s.speaker_label }));
          return { rows: matched as R[] };
        }

        if (lower.includes('update "ludy_meetings"."transcript_segment"')) {
          events.push('update_segments');
          updatedSegmentQuery = compiled;
          if (initial.updateReturnsEmpty) return { rows: [] as R[] };
          const ids = Array.isArray(compiled.parameters[compiled.parameters.length - 1])
            ? (compiled.parameters[compiled.parameters.length - 1] as string[])
            : [];
          const idSet = new Set(ids);
          const updated = segments.filter((s) => s.stage === 'draft' && idSet.has(s.id)).map((s) => ({ id: s.id }));
          return { rows: updated as R[] };
        }

        return { rows: [] as R[] };
      } finally {
        inFlightQueries -= 1;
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
    profileBatchSizes,
    getUpdatedSegmentQuery: () => updatedSegmentQuery,
    getMaxConcurrentQueries: () => maxConcurrentQueries,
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

describe('speaker hardening (#11111)', () => {
  describe('1. PII multiset EXCEPT ALL and fail-closed detect', () => {
    it('rejects 1-for-1 PII substitution, cross-kind swap, duplication, zero-width smuggling, and empty detect results', async () => {
      // 1-for-1 email substitution (count stays 1, different entity) -> rejected.
      const hSub = createHarness({
        segments: [defaultSegment(SEG_A, 'old@example.com')],
      });
      const errSub = await catchDomainError(() =>
        speakerName.handler(hSub.commandCtx, {
          meetingId: MEETING_ID,
          label: 'old@example.com',
          name: 'victim@example.com',
        }),
      );
      expect(errSub).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });
      expect(hSub.events).not.toContain('update_segments');
      expect(hSub.audits).toHaveLength(0);

      // SQL must use multiset EXCEPT ALL with normalized lower(btrim(match_text)), never count(*) >.
      const detectQuery = hSub.queries.find((q) => q.sql.toLowerCase().includes('ludy_kernel.text_detect'));
      expect(detectQuery).toBeDefined();
      expect(detectQuery!.sql.toLowerCase()).toContain('except all');
      expect(detectQuery!.sql.toLowerCase()).toContain('pg_catalog.lower(pg_catalog.btrim(d.match_text))');
      expect(detectQuery!.sql.toLowerCase()).not.toContain('count(*)');

      // 1-for-1 cross-kind substitution (email -> VN phone and email -> CCCD) -> rejected.
      for (const swapped of ['0912345678', '079203012345']) {
        const hSwap = createHarness({
          segments: [defaultSegment(SEG_A, 'old@example.com')],
        });
        expect(
          await catchDomainError(() =>
            speakerName.handler(hSwap.commandCtx, {
              meetingId: MEETING_ID,
              label: 'old@example.com',
              name: swapped,
            }),
          ),
        ).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });
        expect(hSwap.events).not.toContain('update_segments');
      }

      // Duplicating an existing PII token (1 -> 2 copies) -> rejected by EXCEPT ALL.
      const hDup = createHarness({
        segments: [defaultSegment(SEG_A, 'old@example.com')],
      });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hDup.commandCtx, {
            meetingId: MEETING_ID,
            label: 'old@example.com',
            name: 'old@example.com old@example.com',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });

      // Zero-width / BiDi smuggled PII is stripped BEFORE text_detect runs.
      const hSmuggle = createHarness({
        segments: [defaultSegment(SEG_A, 'Người nói 1')],
      });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hSmuggle.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'vic\u200btim\u202e@example.com',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });
      const smuggleDetect = hSmuggle.queries.find((q) => q.sql.toLowerCase().includes('ludy_kernel.text_detect'));
      expect(smuggleDetect?.parameters[0]).toBe('victim@example.com');

      // Missing detected[0] row fails closed with 422 TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA.
      const hEmpty = createHarness({
        segments: [defaultSegment(SEG_A, 'Người nói 1')],
        emptyPiiResult: true,
      });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hEmpty.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_CORRECTION_HAS_PERSONAL_DATA', status: 422 });
      expect(hEmpty.events).not.toContain('update_segments');
      expect(hEmpty.audits).toHaveLength(0);

      // Keeping the same PII token (case normalized) or removing PII succeeds.
      const hSame = createHarness({
        segments: [defaultSegment(SEG_A, 'old@example.com')],
      });
      expect(
        await speakerName.handler(hSame.commandCtx, {
          meetingId: MEETING_ID,
          label: 'old@example.com',
          name: 'OLD@EXAMPLE.COM (Khách)',
        }),
      ).toEqual({
        meetingId: MEETING_ID,
        label: 'old@example.com',
        name: 'OLD@EXAMPLE.COM (Khách)',
        lines: 1,
      });

      const hRemove = createHarness({
        segments: [defaultSegment(SEG_A, 'old@example.com')],
      });
      expect(
        await speakerName.handler(hRemove.commandCtx, {
          meetingId: MEETING_ID,
          label: 'old@example.com',
          name: 'Trần Thị Lan',
        }),
      ).toEqual({
        meetingId: MEETING_ID,
        label: 'old@example.com',
        name: 'Trần Thị Lan',
        lines: 1,
      });

      // Zero-width smuggled redaction mark is caught BEFORE text_detect runs.
      const hForged = createHarness({
        segments: [defaultSegment(SEG_A, 'Người nói 1')],
      });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hForged.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: '[đã\u200b ẩn: email]',
          }),
        ),
      ).toMatchObject({ code: 'TRANSCRIPT_REDACTION_MARK_FORGED', status: 422 });
      expect(hForged.events).not.toContain('text_detect_multiset');
    });
  });

  describe('2. post-lock retention/recorder verification and deterministic clockNow', () => {
    it('enforces Vietnam UTC+7 retention boundary via ctx.now and writes updated_at: now instead of pg_catalog.now()', async () => {
      const beforeMidnightVn = new Date('2026-12-20T16:59:59.999Z'); // 2026-12-20 23:59:59.999 ICT
      const atMidnightVn = new Date('2026-12-20T17:00:00.000Z'); // 2026-12-21 00:00:00.000 ICT

      const hActive = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
          segments: [defaultSegment(SEG_A, 'Người nói 1'), defaultSegment(SEG_B, 'Người nói 1')],
        },
        { now: beforeMidnightVn },
      );
      const res = await speakerName.handler(hActive.commandCtx, {
        meetingId: MEETING_ID,
        label: 'Người nói 1',
        name: 'Hoàng Văn Ghi',
      });
      expect(res).toEqual({
        meetingId: MEETING_ID,
        label: 'Người nói 1',
        name: 'Hoàng Văn Ghi',
        lines: 2,
      });
      expect(hActive.events).toEqual([
        'open_meeting',
        'lock_recorder_meeting',
        'draft_labels',
        'lock_segments',
        'text_detect_multiset',
        'update_segments',
      ]);
      expect(hActive.events).not.toContain('lock_meeting_share');
      expect(hActive.getMaxConcurrentQueries()).toBe(1);

      const upd = hActive.getUpdatedSegmentQuery();
      expect(upd).not.toBeNull();
      expect(upd!.sql.toLowerCase()).not.toContain('pg_catalog.now');
      expect(upd!.parameters).toContain(beforeMidnightVn);
      // Audit payload holds only meetingId and count, never speaker names.
      expect(hActive.audits).toEqual([{ meetingId: MEETING_ID, lines: 2 }]);

      // At Vietnam midnight on text_retention_date -> 404 before any lock.
      const hExpired = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
          segments: [defaultSegment(SEG_A, 'Người nói 1')],
        },
        { now: atMidnightVn },
      );
      expect(
        await catchDomainError(() =>
          speakerName.handler(hExpired.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Hoàng Văn Ghi',
          }),
        ),
      ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(hExpired.events).toEqual(['open_meeting']);

      // Omitted or invalid ctx.now falls back to a valid finite Date for updated_at.
      const hFallback = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2099-12-31' }),
          segments: [defaultSegment(SEG_A, 'Người nói 1')],
        },
        { now: new Date(Number.NaN) },
      );
      await speakerName.handler(hFallback.commandCtx, {
        meetingId: MEETING_ID,
        label: 'Người nói 1',
        name: 'Hoàng Văn Ghi',
      });
      const fallbackUpd = hFallback.getUpdatedSegmentQuery();
      const dateParam = fallbackUpd?.parameters.find((p): p is Date => p instanceof Date);
      expect(dateParam).toBeInstanceOf(Date);
      expect(Number.isFinite(dateParam!.getTime())).toBe(true);
    });

    it('re-verifies retention and recorder ownership after FOR NO KEY UPDATE and distinguishes 403 vs 404 on 0-row RLS', async () => {
      const now = new Date('2026-12-20T17:00:00.000Z'); // 2026-12-21 ICT

      // 1. Concurrent retention expiry observed after FOR NO KEY UPDATE -> 404, zero writes.
      const hExpAfterLock = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22' }),
          lockedMeetingRow: defaultMeeting({ text_day: '2026-12-21' }),
          segments: [defaultSegment(SEG_A, 'Người nói 1')],
        },
        { now },
      );
      expect(
        await catchDomainError(() =>
          speakerName.handler(hExpAfterLock.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(hExpAfterLock.events).toEqual(['open_meeting', 'lock_recorder_meeting']);
      expect(hExpAfterLock.audits).toHaveLength(0);

      // 2. Concurrent recorder transfer yields 0 rows under meeting_update RLS -> unlocked re-read sees different recorder -> 403 FORBIDDEN.
      const hTransferRls = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: RECORDER_ID }),
          lockedMeetingRow: null,
          postLockMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: OTHER_USER_ID }),
          segments: [defaultSegment(SEG_A, 'Người nói 1')],
        },
        { now },
      );
      expect(
        await catchDomainError(() =>
          speakerName.handler(hTransferRls.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(hTransferRls.events).toEqual(['open_meeting', 'lock_recorder_meeting', 'reread_meeting_unlocked']);
      expect(hTransferRls.events).not.toContain('lock_meeting_share');

      // 3. Concurrent recorder transfer observed directly on locked row -> 403 FORBIDDEN.
      const hTransferRow = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: RECORDER_ID }),
          lockedMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: OTHER_USER_ID }),
          segments: [defaultSegment(SEG_A, 'Người nói 1')],
        },
        { now },
      );
      expect(
        await catchDomainError(() =>
          speakerName.handler(hTransferRow.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(hTransferRow.events).toEqual(['open_meeting', 'lock_recorder_meeting']);

      // 4. Concurrent deletion -> 0 rows on lock, 0 rows on unlocked re-read -> 404 MEETING_NOT_FOUND.
      const hDeleted = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22' }),
          lockedMeetingRow: null,
          postLockMeetingRow: null,
          segments: [defaultSegment(SEG_A, 'Người nói 1')],
        },
        { now },
      );
      expect(
        await catchDomainError(() =>
          speakerName.handler(hDeleted.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(hDeleted.events).toEqual(['open_meeting', 'lock_recorder_meeting', 'reread_meeting_unlocked']);

      // 5. Concurrent expiry alongside 0-row RLS -> unlocked re-read fails retention check -> 404 MEETING_NOT_FOUND.
      const hExpiredRls = createHarness(
        {
          preMeetingRow: defaultMeeting({ text_day: '2026-12-22' }),
          lockedMeetingRow: null,
          postLockMeetingRow: defaultMeeting({ text_day: '2026-12-21', recorder_user_id: OTHER_USER_ID }),
          segments: [defaultSegment(SEG_A, 'Người nói 1')],
        },
        { now },
      );
      expect(
        await catchDomainError(() =>
          speakerName.handler(hExpiredRls.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      // 6. Non-recorder and system actors fail before acquiring any lock.
      const hNonRec = createHarness(
        { preMeetingRow: defaultMeeting({ text_day: '2026-12-22', recorder_user_id: OTHER_USER_ID }) },
        { now },
      );
      expect(
        await catchDomainError(() =>
          speakerName.handler(hNonRec.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(hNonRec.events).toEqual(['open_meeting']);

      const hSys = createHarness({}, { actor: { type: 'system', component: 'worker' }, now });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hSys.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(hSys.queries).toHaveLength(0);
    });
  });

  describe('3. Unicode NFC and BiDi/control hygiene', () => {
    it('strips unsafe Unicode/BiDi/controls/lone surrogates, normalizes NFC, and enforces 80-code-point bounds', () => {
      const nfdDirty = '  Nguy\u00ea\u0303n\u0000\u200b  \u202eVa\u0306n\u034f\u{e0001}\tAn\ud800  ';
      const cleaned = cleanName(nfdDirty);
      expect(cleaned).toBe('Nguyễn Văn An');
      expect(cleaned).toBe(cleaned.normalize('NFC'));

      expect(cleanName('Khách\u3164VIP\r\nMới')).toBe('Khách VIP Mới');
      expect(cleanName(null)).toBe('');
      expect(cleanName(undefined)).toBe('');

      for (const empty of ['', '   ', '\u0000\u0007\u001b\u007f\u0080\u009f', '\u200b\u200c\u200d\u202e\u2066\ufeff\u034f', '\u3164\u2800', '\ud800', '\udfff', '\udfff\ud800']) {
        expect(cleanName(empty)).toBe('');
      }

      // 80 code points (including astral emoji and NFD composing to 80 NFC) pass; 81 fail.
      const emoji80 = '👍'.repeat(TRANSCRIPT_SPEAKER_MAX);
      expect(cleanName(emoji80)).toBe(emoji80);
      expect(cleanName('👍'.repeat(TRANSCRIPT_SPEAKER_MAX + 1))).toBe('');

      const nfd80 = 'e\u0301'.repeat(TRANSCRIPT_SPEAKER_MAX);
      expect(cleanName(nfd80)).toBe('é'.repeat(TRANSCRIPT_SPEAKER_MAX));
      expect(cleanName('e\u0301'.repeat(TRANSCRIPT_SPEAKER_MAX + 1))).toBe('');
    });

    it('rejects invisible-only names before locking and enforces SPEAKER_NAME_UNCHANGED and SPEAKER_NAME_TAKEN across NFD/NFC and BiDi', async () => {
      // Invisible/BiDi-only input -> 422 SPEAKER_NAME_INVALID before FOR NO KEY UPDATE.
      const hInvalid = createHarness({
        segments: [defaultSegment(SEG_A, 'Người nói 1')],
      });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hInvalid.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: '\u200b\u202e\u0000\u3164',
          }),
        ),
      ).toMatchObject({ code: 'SPEAKER_NAME_INVALID', status: 422 });
      expect(hInvalid.events).toEqual(['open_meeting']);

      // NFC stored label vs NFD + BiDi/ZWSP input -> 409 SPEAKER_NAME_UNCHANGED.
      const hUnchanged1 = createHarness({
        segments: [defaultSegment(SEG_A, 'Nguyễn An')],
      });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hUnchanged1.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Nguyễn An',
            name: '  Nguy\u00ea\u0303n\u200b\u202e   An  ',
          }),
        ),
      ).toMatchObject({ code: 'SPEAKER_NAME_UNCHANGED', status: 409 });
      expect(hUnchanged1.events).not.toContain('lock_segments');

      // NFD stored label vs NFC input -> 409 SPEAKER_NAME_UNCHANGED.
      const hUnchanged2 = createHarness({
        segments: [defaultSegment(SEG_A, 'Nguy\u00ea\u0303n An')],
      });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hUnchanged2.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Nguy\u00ea\u0303n An',
            name: 'Nguyễn An',
          }),
        ),
      ).toMatchObject({ code: 'SPEAKER_NAME_UNCHANGED', status: 409 });

      // Existing another speaker label in NFD/BiDi blocks merge without confirmMerge: true -> 409 SPEAKER_NAME_TAKEN.
      const hTaken = createHarness({
        segments: [
          defaultSegment(SEG_A, 'Người nói 1'),
          defaultSegment(SEG_B, 'Tra\u0302\u0300n\u200b Thi\u0323 Lan'),
        ],
      });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hTaken.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Người nói 1',
            name: 'Trần Thị Lan',
          }),
        ),
      ).toMatchObject({ code: 'SPEAKER_NAME_TAKEN', status: 409 });

      // Explicit confirmMerge: true succeeds and persists NFC sanitized name.
      const hMerge = createHarness({
        segments: [
          defaultSegment(SEG_A, 'Người nói 1'),
          defaultSegment(SEG_B, 'Tra\u0302\u0300n\u200b Thi\u0323 Lan'),
        ],
      });
      const merged = await speakerName.handler(hMerge.commandCtx, {
        meetingId: MEETING_ID,
        label: 'Người nói 1',
        name: '  Tra\u0302\u0300n\u202e  Thi\u0323\u200b Lan ',
        confirmMerge: true,
      });
      expect(merged).toEqual({
        meetingId: MEETING_ID,
        label: 'Người nói 1',
        name: 'Trần Thị Lan',
        lines: 1,
      });
      expect(hMerge.getUpdatedSegmentQuery()?.parameters).toContain('Trần Thị Lan');
    });
  });

  describe('4. bounded attendeeNames and draftLabels reads with case-insensitive UUID lookup', () => {
    it('bounds meeting_reader with ORDER BY created_at, id + LIMIT, matches UUIDs case-insensitively, and batches member_profiles sequentially', async () => {
      const h = createHarness({
        readers: [
          { user_id: RECORDER_ID.toLowerCase() },
          { user_id: READER_A_ID.toUpperCase() },
          { user_id: READER_A_ID.toLowerCase() },
          { user_id: READER_B_ID },
        ],
        profiles: [
          { user_id: RECORDER_ID.toLowerCase(), display_name: '  Hoa\u0300ng\u200b Va\u0306n Ghi  ' },
          { user_id: READER_A_ID.toLowerCase(), display_name: 'Trần Thị Lan' },
          { user_id: READER_B_ID.toLowerCase(), display_name: '   \u200b\u202e  ' },
        ],
      });

      const list = await attendeeNames(h.queryCtx, MEETING_ID, RECORDER_ID.toUpperCase());
      expect(list).toEqual([
        { userId: RECORDER_ID.toUpperCase(), name: 'Hoàng Văn Ghi' },
        { userId: READER_A_ID.toUpperCase(), name: 'Trần Thị Lan' },
      ]);
      expect(h.getMaxConcurrentQueries()).toBe(1);

      const readerQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_reader"'));
      expect(readerQuery).toBeDefined();
      expect(readerQuery!.sql.toLowerCase()).toMatch(/order by "created_at"(?:\s+asc)?,\s*"id"(?:\s+asc)?/);
      expect(readerQuery!.sql.toLowerCase()).toContain('limit');
      expect(readerQuery!.parameters).toContain(SPEAKER_ATTENDEE_READERS_MAX);

      // >500 unique IDs (1 recorder + 500 distinct readers = 501) batch sequentially into [500, 1].
      const manyReaders = Array.from({ length: SPEAKER_ATTENDEE_READERS_MAX }, (_, idx) => ({
        user_id: `00000000-0000-7000-8000-${String(idx + 1000).padStart(12, '0')}`,
      }));
      const manyProfiles: MockProfileRow[] = [
        { user_id: RECORDER_ID, display_name: 'Recorder' },
        ...manyReaders.map((r, idx) => ({ user_id: r.user_id, display_name: `Reader ${idx + 1}` })),
      ];
      const hMany = createHarness({ readers: manyReaders, profiles: manyProfiles });
      const manyList = await attendeeNames(hMany.queryCtx, MEETING_ID, RECORDER_ID);
      expect(manyList).toHaveLength(SPEAKER_ATTENDEE_READERS_MAX + 1);
      expect(manyList[0]).toEqual({ userId: RECORDER_ID, name: 'Recorder' });
      expect(hMany.profileBatchSizes).toEqual([SPEAKER_MEMBER_PROFILES_BATCH, 1]);
      expect(hMany.getMaxConcurrentQueries()).toBe(1);

      // Blank or malformed non-string recorderId/reader user_id -> safely ignored with zero member_profiles queries.
      const hEmpty = createHarness({
        readers: [{ user_id: null as unknown as string }],
        profiles: [],
      });
      expect(await attendeeNames(hEmpty.queryCtx, MEETING_ID, '   ')).toEqual([]);
      expect(hEmpty.events).toEqual(['read_meeting_readers']);
    });

    it('bounds draftLabels with deterministic ORDER BY speaker_label and explicit LIMIT, and paginates speakerName checks past 500 distinct labels', async () => {
      const h = createHarness({
        segments: [
          defaultSegment(SEG_A, 'Người nói 2', 'draft'),
          defaultSegment(SEG_B, 'Người nói 1', 'draft'),
          defaultSegment(SEG_C, 'Người nói 3', 'published'),
        ],
      });

      const labels = await draftLabels(h.queryCtx, MEETING_ID);
      expect([...labels]).toEqual(['Người nói 1', 'Người nói 2']);

      const labelQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."transcript_segment"'));
      expect(labelQuery).toBeDefined();
      expect(labelQuery!.sql.toLowerCase()).toContain('distinct');
      expect(labelQuery!.sql.toLowerCase()).toContain('order by "speaker_label"');
      expect(labelQuery!.sql.toLowerCase()).toContain('limit');
      expect(labelQuery!.parameters).toContain(SPEAKER_DRAFT_LABELS_MAX);

      // 502 distinct draft labels: renaming label #501 succeeds (no false SPEAKER_LABEL_GONE),
      // and colliding onto label #502 without confirmMerge is still rejected with 409 SPEAKER_NAME_TAKEN.
      const manySegments: MockSegmentRow[] = Array.from({ length: SPEAKER_DRAFT_LABELS_MAX + 2 }, (_, idx) => {
        const num = String(idx + 1).padStart(4, '0');
        return defaultSegment(`00000000-0000-7000-8000-${String(idx + 2000).padStart(12, '0')}`, `Speaker ${num}`, 'draft');
      });
      const label501 = `Speaker ${String(SPEAKER_DRAFT_LABELS_MAX + 1).padStart(4, '0')}`;
      const label502 = `Speaker ${String(SPEAKER_DRAFT_LABELS_MAX + 2).padStart(4, '0')}`;

      const hRename501 = createHarness({ segments: manySegments });
      const renamed501 = await speakerName.handler(hRename501.commandCtx, {
        meetingId: MEETING_ID,
        label: label501,
        name: 'Khách Đặc Biệt',
      });
      expect(renamed501).toEqual({
        meetingId: MEETING_ID,
        label: label501,
        name: 'Khách Đặc Biệt',
        lines: 1,
      });
      expect(hRename501.events).toContain('check_draft_label_exists');
      expect(hRename501.events).toContain('draft_labels_page');
      expect(hRename501.getMaxConcurrentQueries()).toBe(1);

      const hCollide502 = createHarness({ segments: manySegments });
      expect(
        await catchDomainError(() =>
          speakerName.handler(hCollide502.commandCtx, {
            meetingId: MEETING_ID,
            label: 'Speaker 0001',
            name: label502,
          }),
        ),
      ).toMatchObject({ code: 'SPEAKER_NAME_TAKEN', status: 409 });
      expect(hCollide502.events).toContain('draft_labels_page');
      expect(hCollide502.events).not.toContain('update_segments');
    });
  });
});
