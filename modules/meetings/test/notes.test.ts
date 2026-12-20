// SPDX-License-Identifier: AGPL-3.0-only
// Hardened unit tests for meeting personal notes and live quick-note append (#3163, #8827, #10754):
//   - clockNow deterministic ctx.now bounds (CommandContext and QueryContext callers)
//   - clampNoteElapsedSeconds / formatNoteTimestamp non-finite, negative, and upper-bound clamping
//   - formatNoteAppendLine Unicode/control/bidi/zero-width/tag/CGJ/lone-surrogate stripping and Vietnamese NFC
//   - sanitizeNoteBody line-break normalization, \n/\t preservation, invisible-only collapse to empty, and NFC
//   - parseNoteBasedOnMs strict RFC 3339 parsing across UTC/offset representations and rollover rejection
//   - notesSave / notesGet / notesAppend SQL lock ordering (FOR NO KEY UPDATE first on writes, unlocked read on get,
//     never FOR SHARE), 403 vs 404 disambiguation, ctx.now retention & timestamps, and code-point audit telemetry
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
import { NOTES_BODY_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  NOTE_ELAPSED_SECONDS_MAX,
  clampNoteElapsedSeconds,
  clockNow,
  formatNoteAppendLine,
  formatNoteTimestamp,
  notesAppend,
  notesCommands,
  notesGet,
  notesQueries,
  notesSave,
  parseNoteBasedOnMs,
  sanitizeNoteBody,
} from '../src/notes.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000A';
const MEETING_ID = '00000000-0000-7000-8000-00000000010B';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000202';
const EXT_TOKEN_ID = '00000000-0000-7000-8000-000000000301';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
  extension_token_id?: string | null;
  ended_at?: string | null;
}

interface MockNoteRow {
  body: string;
  updated_at: string;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  lockUpdateRow?: MockMeetingRow | null;
  note: MockNoteRow | null;
}

function createHarness(
  initial: MockDbState,
  opts: {
    userId?: string;
    now?: Date | undefined;
    omitNow?: boolean;
    extensionTokenId?: string;
  } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Record<string, unknown>[] = [];
  let deleted = false;
  let lastUpsertParams: readonly unknown[] | null = null;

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

      if (lower.includes('delete from "ludy_meetings"."meeting_note"')) {
        events.push('delete_note');
        deleted = true;
        state.note = null;
        return { rows: [] as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."meeting_note"')) {
        events.push('upsert_note');
        lastUpsertParams = compiled.parameters;
        const body = compiled.parameters[2] as string;
        const updatedAt = compiled.parameters[4] instanceof Date
          ? compiled.parameters[4].toISOString()
          : String(compiled.parameters[4]);
        state.note = { body, updated_at: updatedAt };
        return { rows: [{ updated_at: updatedAt }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_note"')) {
        events.push('read_note');
        return { rows: (state.note ? [state.note] : []) as R[] };
      }

      return { rows: [] as R[] };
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

  const actor = opts.extensionTokenId
    ? {
        type: 'user' as const,
        userId: opts.userId ?? RECORDER_ID,
        aal: 'aal1' as const,
        extension: { tokenId: opts.extensionTokenId, scopes: ['meetings'] as const },
      }
    : {
        type: 'user' as const,
        userId: opts.userId ?? RECORDER_ID,
        aal: 'aal1' as const,
      };

  const baseCtx = {
    trx: db as unknown as Transaction<Database>,
    orgId: ORG_ID,
    actor,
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
    state,
    queries,
    events,
    audits,
    cmdCtx,
    queryCtx,
    wasDeleted: () => deleted,
    lastUpsertParams: () => lastUpsertParams,
  };
}

async function catchDomain(promise: Promise<unknown>): Promise<{ code: string; status: number } | null> {
  try {
    await promise;
    return null;
  } catch (error: unknown) {
    if (error instanceof DomainError) return { code: error.code, status: error.status };
    throw error;
  }
}

describe('notes.ts pure helpers (#10754)', () => {
  it('exports notesCommands and notesQueries cleanly', () => {
    expect(notesCommands.map((c) => c.name)).toEqual(['meetings.notes.save', 'meetings.notes.append']);
    expect(notesQueries.map((q) => q.name)).toEqual(['meetings.notes.get']);
  });

  it('clockNow honors finite in-range ctx.now and falls back safely for QueryContext or out-of-range dates', () => {
    const trx = {} as QueryContext['trx'];
    const fixed = new Date('2026-12-20T05:00:00.123Z');
    expect(clockNow({ trx, orgId: ORG_ID, now: fixed })).toBe(fixed);

    const before = Date.now();
    const fallbackOmitted = clockNow({ trx, orgId: ORG_ID });
    const fallbackInvalid = clockNow({ trx, orgId: ORG_ID, now: new Date(Number.NaN) });
    const fallbackOverflow = clockNow({ trx, orgId: ORG_ID, now: new Date('9999-12-31T17:00:00.000Z') });
    const after = Date.now();

    for (const d of [fallbackOmitted, fallbackInvalid, fallbackOverflow]) {
      expect(d.getTime()).toBeGreaterThanOrEqual(before);
      expect(d.getTime()).toBeLessThanOrEqual(after);
    }
  });

  it('clamps elapsedSeconds and formats timestamps safely for non-finite, negative, and huge values', () => {
    expect(clampNoteElapsedSeconds(Number.NaN)).toBe(0);
    expect(clampNoteElapsedSeconds(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampNoteElapsedSeconds(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampNoteElapsedSeconds(-42)).toBe(0);
    expect(clampNoteElapsedSeconds(-0.1)).toBe(0);
    expect(clampNoteElapsedSeconds(12.9)).toBe(12);
    expect(clampNoteElapsedSeconds(1e12)).toBe(NOTE_ELAPSED_SECONDS_MAX);
    expect(clampNoteElapsedSeconds(Number.MAX_SAFE_INTEGER)).toBe(NOTE_ELAPSED_SECONDS_MAX);

    expect(formatNoteTimestamp(Number.NaN)).toBe('[00:00]');
    expect(formatNoteTimestamp(Number.POSITIVE_INFINITY)).toBe('[00:00]');
    expect(formatNoteTimestamp(Number.NEGATIVE_INFINITY)).toBe('[00:00]');
    expect(formatNoteTimestamp(-5)).toBe('[00:00]');
    expect(formatNoteTimestamp(0)).toBe('[00:00]');
    expect(formatNoteTimestamp(12.9)).toBe('[00:12]');
    expect(formatNoteTimestamp(3599)).toBe('[59:59]');
    expect(formatNoteTimestamp(3600)).toBe('[1:00:00]');
    expect(formatNoteTimestamp(NOTE_ELAPSED_SECONDS_MAX)).toBe('[99:59:59]');
    expect(formatNoteTimestamp(9_999_999)).toBe('[99:59:59]');
  });

  it('formatNoteAppendLine strips controls/bidi/zero-width/tag/CGJ/lone surrogates, composes Vietnamese NFC, and falls back to star', () => {
    expect(formatNoteAppendLine(12, '\u200B\u202E\uFEFF')).toBe('[00:12] ★');
    expect(formatNoteAppendLine(12, '\u200C\u200D')).toBe('[00:12] ★');
    expect(formatNoteAppendLine(12, '\u0007\u00AD\u034F\u{E0000}\u{E0041}\uDC00\uD800  \t\r\n\u2028\u2029')).toBe('[00:12] ★');
    expect(formatNoteAppendLine(Number.NaN, undefined)).toBe('[00:00] ★');
    expect(formatNoteAppendLine(Number.POSITIVE_INFINITY, '   ')).toBe('[00:00] ★');

    // Vietnamese NFD and invisible chars injected between base letter and combining mark compose cleanly to NFC.
    const nfd = 'Ba\u0301o gia\u0301 kha\u0301ch A';
    expect(formatNoteAppendLine(65, nfd)).toBe('[01:05] Báo giá khách A');
    expect(formatNoteAppendLine(65, 'Ba\u200B\u0301o\u034F\u00AD\tgia\u0301\r\n\u202E15tr\u202C')).toBe('[01:05] Báo giá 15tr');

    // Lone surrogates are stripped while valid emoji surrogate pairs stay intact.
    expect(formatNoteAppendLine(5, 'Chốt \uD800🚀\uDC00 deal')).toBe('[00:05] Chốt 🚀 deal');
  });

  it('sanitizeNoteBody normalizes line breaks, preserves \\n and \\t, strips unsafe chars, composes NFC, and collapses invisible-only input', () => {
    expect(sanitizeNoteBody('\u200B\u202E\uFEFF\u034F\u00AD\u{E0001}\u{E007F}\u0007\uDC00\uD800  \r\n\t  ')).toBe('');
    expect(
      sanitizeNoteBody('  Ba\u0301o\u200B gia\u0301\r\n\tDo\u0300ng 2\rDo\u0300ng 3\u2028Do\u0300ng 4\u2029Do\u0300ng 5\u0085🚀\u0000\uD800  '),
    ).toBe('Báo giá\n\tDòng 2\nDòng 3\nDòng 4\nDòng 5\n🚀');
  });

  it('parseNoteBasedOnMs accepts equivalent RFC 3339 UTC/offset forms and rejects malformed or rollover timestamps', () => {
    const expected = Date.parse('2026-11-10T03:00:00.123Z');
    expect(parseNoteBasedOnMs('2026-11-10T03:00:00.123Z')).toBe(expected);
    expect(parseNoteBasedOnMs('2026-11-10t03:00:00.123000z')).toBe(expected);
    expect(parseNoteBasedOnMs('2026-11-10T03:00:00.123+00:00')).toBe(expected);
    expect(parseNoteBasedOnMs('2026-11-10T03:00:00.123-00:00')).toBe(expected);
    expect(parseNoteBasedOnMs('2026-11-10T10:00:00.123+07:00')).toBe(expected);

    const wholeSec = Date.parse('2026-11-10T03:00:00.000Z');
    expect(parseNoteBasedOnMs('2026-11-10T03:00:00Z')).toBe(wholeSec);
    expect(parseNoteBasedOnMs('2026-11-10T03:00:00+00:00')).toBe(wholeSec);
    expect(parseNoteBasedOnMs('2026-11-10T03:00:00.5Z')).toBe(Date.parse('2026-11-10T03:00:00.500Z'));
    expect(parseNoteBasedOnMs('2024-02-29T00:00:00Z')).toBe(Date.parse('2024-02-29T00:00:00.000Z'));

    for (const bad of [
      '',
      'not-a-date',
      '2026-11-10',
      '2026-11-10T03:00:00',
      ' 2026-11-10T03:00:00Z',
      '2026-11-10T03:00:00Z ',
      '2026-02-29T00:00:00Z',
      '2026-02-30T00:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-11-10T24:00:00Z',
      '2026-11-10T03:60:00Z',
      '2026-11-10T03:00:60Z',
      '2026-11-10T03:00:00+24:00',
      '2026-11-10T03:00:00+07:60',
      '0000-01-01T00:00:00Z',
      '0050-01-01T00:00:00Z',
      '9999-12-31T23:59:59Z',
    ]) {
      expect(parseNoteBasedOnMs(bad)).toBeNull();
    }
  });
});

describe('notes.ts handlers lock ordering, ctx.now retention, basedOn, and audit telemetry (#10754)', () => {
  it('notesSave locks FOR NO KEY UPDATE before reading notes, persists ctx.now created_at/updated_at, and audits code points', async () => {
    const fixedNow = new Date('2026-12-20T05:00:00.456Z');
    const h = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }, note: null },
      { now: fixedNow },
    );
    const out = await notesSave.handler(h.cmdCtx, { meetingId: MEETING_ID, body: '  Ba\u0301o\r\n🚀  ' });
    expect(out).toEqual({ meetingId: MEETING_ID, saved: true, updatedAt: fixedNow.toISOString() });
    expect(h.events).toEqual(['lock_meeting_update', 'read_note', 'upsert_note']);
    expect(h.events).not.toContain('lock_meeting_share');
    expect(h.state.note?.body).toBe('Báo\n🚀');
    // Upsert values: [org_id, meeting_id, body, created_at, updated_at, doUpdateSet.body, doUpdateSet.updated_at]
    expect(h.lastUpsertParams()?.[3]).toBe(fixedNow);
    expect(h.lastUpsertParams()?.[4]).toBe(fixedNow);
    // Code points: B, á, o, \n, 🚀 = 5 (UTF-16 length is 6).
    expect(h.audits).toEqual([{ meetingId: MEETING_ID, length: 5 }]);
  });

  it('notesSave disambiguates 403 FORBIDDEN vs 404 MEETING_NOT_FOUND when meeting_update RLS returns 0 rows', async () => {
    const fixedNow = new Date('2026-12-20T05:00:00.000Z');
    const nonRecorder = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
        lockUpdateRow: null,
        note: null,
      },
      { userId: OTHER_USER_ID, now: fixedNow },
    );
    expect(await catchDomain(notesSave.handler(nonRecorder.cmdCtx, { meetingId: MEETING_ID, body: 'hi' }))).toEqual({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(nonRecorder.events).toEqual(['lock_meeting_update', 'read_meeting']);

    const expiredNonRecorder = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-20' },
        lockUpdateRow: null,
        note: null,
      },
      { userId: OTHER_USER_ID, now: fixedNow },
    );
    expect(await catchDomain(notesSave.handler(expiredNonRecorder.cmdCtx, { meetingId: MEETING_ID, body: 'hi' }))).toEqual({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expiredNonRecorder.events).toEqual(['lock_meeting_update', 'read_meeting']);

    const deleted = createHarness(
      { meeting: null, lockUpdateRow: null, note: null },
      { userId: RECORDER_ID, now: fixedNow },
    );
    expect(await catchDomain(notesSave.handler(deleted.cmdCtx, { meetingId: MEETING_ID, body: 'hi' }))).toEqual({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
  });

  it('notesSave handles canonical basedOn matching, rejects malformed basedOn even on empty notes, and deletes on invisible-only body', async () => {
    const fixedNow = new Date('2026-12-20T05:00:00.000Z');
    // Malformed basedOn fails closed even when no note exists yet.
    const emptyMalformed = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null }, note: null },
      { now: fixedNow },
    );
    expect(
      await catchDomain(notesSave.handler(emptyMalformed.cmdCtx, { meetingId: MEETING_ID, body: 'mới', basedOn: 'bad-stamp' })),
    ).toEqual({ code: 'NOTES_STALE', status: 409 });

    // Equivalent +07:00 offset matches stored UTC updated_at and invisible-only body triggers delete-on-empty.
    const existing = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null },
        note: { body: 'cũ', updated_at: '2026-12-20 03:00:00.123+00' },
      },
      { now: fixedNow },
    );
    const cleared = await notesSave.handler(existing.cmdCtx, {
      meetingId: MEETING_ID,
      body: '\u200B\u202E\uFEFF\u034F\u{E0041}',
      basedOn: '2026-12-20T10:00:00.123+07:00',
    });
    expect(cleared).toEqual({ meetingId: MEETING_ID, saved: false, updatedAt: null });
    expect(existing.wasDeleted()).toBe(true);
    expect(existing.audits).toEqual([{ meetingId: MEETING_ID, length: 0 }]);
  });

  it('notesGet reads unlocked (never FOR SHARE) and enforces vnDay(ctx.now) Vietnam UTC+7 midnight boundary', async () => {
    // 2026-12-19T16:59:59.999Z is 2026-12-19 23:59:59.999 VN -> text_day 2026-12-20 is NOT expired yet.
    const beforeMidnightVn = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-20' },
        note: { body: 'ghi chú', updated_at: '2026-12-19 10:00:00+00' },
      },
      { now: new Date('2026-12-19T16:59:59.999Z') },
    );
    const got = await notesGet.handler(beforeMidnightVn.queryCtx, { meetingId: MEETING_ID });
    expect(got).toEqual({ meetingId: MEETING_ID, body: 'ghi chú', updatedAt: '2026-12-19T10:00:00.000Z' });
    expect(beforeMidnightVn.events).toEqual(['read_meeting', 'read_note']);
    expect(beforeMidnightVn.events).not.toContain('lock_meeting_share');
    expect(beforeMidnightVn.events).not.toContain('lock_meeting_update');

    // 2026-12-19T17:00:00.000Z is 2026-12-20 00:00:00.000 VN -> text_day 2026-12-20 IS expired.
    const atMidnightVn = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-20' },
        note: { body: 'ghi chú', updated_at: '2026-12-19 10:00:00+00' },
      },
      { now: new Date('2026-12-19T17:00:00.000Z') },
    );
    expect(await catchDomain(notesGet.handler(atMidnightVn.queryCtx, { meetingId: MEETING_ID }))).toEqual({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
  });

  it('notesAppend locks first in both browser and extension branches, uses ctx.now, clamps elapsedSeconds, and audits code points', async () => {
    const fixedNow = new Date('2026-12-20T05:00:00.789Z');

    // Non-extension branch: lock first, clamp huge elapsedSeconds, NFC + emoji code points in audit.
    const browser = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }, note: null },
      { now: fixedNow },
    );
    const out = await notesAppend.handler(browser.cmdCtx, {
      meetingId: MEETING_ID,
      elapsedSeconds: 999_999,
      text: 'Ba\u0301o 🚀',
    });
    expect(out).toEqual({ meetingId: MEETING_ID, saved: true, updatedAt: fixedNow.toISOString() });
    expect(browser.events).toEqual(['lock_meeting_update', 'read_note', 'upsert_note']);
    expect(browser.state.note?.body).toBe('[99:59:59] Báo 🚀');
    expect(browser.lastUpsertParams()?.[3]).toBe(fixedNow);
    expect(browser.lastUpsertParams()?.[4]).toBe(fixedNow);
    // Code points of "[99:59:59] Báo 🚀": 16 (UTF-16 length is 17).
    expect(browser.audits).toEqual([{ meetingId: MEETING_ID, length: 16, elapsedSeconds: NOTE_ELAPSED_SECONDS_MAX }]);

    // Non-extension non-recorder: re-read unlocked -> 403 FORBIDDEN.
    const browserOther = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        lockUpdateRow: null,
        note: null,
      },
      { userId: OTHER_USER_ID, now: fixedNow },
    );
    expect(await catchDomain(notesAppend.handler(browserOther.cmdCtx, { meetingId: MEETING_ID, elapsedSeconds: 5, text: 'x' }))).toEqual({
      code: 'FORBIDDEN',
      status: 403,
    });

    // Extension branch: uniform 404 when lock returns 0 rows (no unlocked re-read).
    const extOther = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          text_day: '2026-12-21',
          extension_token_id: EXT_TOKEN_ID,
          ended_at: null,
        },
        lockUpdateRow: null,
        note: null,
      },
      { userId: OTHER_USER_ID, now: fixedNow, extensionTokenId: EXT_TOKEN_ID },
    );
    expect(await catchDomain(notesAppend.handler(extOther.cmdCtx, { meetingId: MEETING_ID, elapsedSeconds: 5, text: 'x' }))).toEqual({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(extOther.events).toEqual(['lock_meeting_update']);

    // Extension branch: active recording with invisible-only text falls back to star, non-finite elapsedSeconds clamps to 0.
    const extOk = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          text_day: '2026-12-21',
          extension_token_id: EXT_TOKEN_ID,
          ended_at: null,
        },
        note: null,
      },
      { userId: RECORDER_ID, now: fixedNow, extensionTokenId: EXT_TOKEN_ID },
    );
    await notesAppend.handler(extOk.cmdCtx, {
      meetingId: MEETING_ID,
      elapsedSeconds: Number.NaN,
      text: '\u200B\u202E\uFEFF',
    });
    expect(extOk.state.note?.body).toBe('[00:00] ★');
    expect(extOk.audits).toEqual([{ meetingId: MEETING_ID, length: Array.from('[00:00] ★').length, elapsedSeconds: 0 }]);

    // Extension branch: ended meeting refuses 409 MEETING_CAPTURE_ENDED.
    const extEnded = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          text_day: '2026-12-21',
          extension_token_id: EXT_TOKEN_ID,
          ended_at: '2026-12-20T04:50:00.000Z',
        },
        note: null,
      },
      { userId: RECORDER_ID, now: fixedNow, extensionTokenId: EXT_TOKEN_ID },
    );
    expect(await catchDomain(notesAppend.handler(extEnded.cmdCtx, { meetingId: MEETING_ID, elapsedSeconds: 10, text: 'late' }))).toEqual({
      code: 'MEETING_CAPTURE_ENDED',
      status: 409,
    });

    // Overflow guard preserves NOTES_TOO_LONG (422).
    const overflow = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null },
        note: { body: 'a'.repeat(NOTES_BODY_MAX - 2), updated_at: '2026-12-20 04:00:00+00' },
      },
      { now: fixedNow },
    );
    expect(await catchDomain(notesAppend.handler(overflow.cmdCtx, { meetingId: MEETING_ID, elapsedSeconds: 12, text: 'quá dài' }))).toEqual({
      code: 'NOTES_TOO_LONG',
      status: 422,
    });
  });
});
