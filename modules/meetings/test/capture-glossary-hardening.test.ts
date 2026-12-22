// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/capture.ts and modules/meetings/src/glossary.ts (#11676):
//   1. capture.ts deterministic clockNow(ctx), safe timestamp conversion (Date/ISO/invalid/out-of-range), and pg_catalog.now() parity
//   2. capture.ts case-insensitive UUID comparisons and FOR NO KEY UPDATE post-lock TOCTOU + retention verification (zero FOR SHARE)
//   3. capture.ts strict http(s) hostOf validation (empty credentials, non-empty host, Unicode/trailing-dot/100-char cap) and event title hygiene
//   4. glossary.ts deterministic clockNow(ctx), bounded/cycle-safe wrapped PG 23505 detection, and lowercase org advisory lock across add/update/remove
//   5. glossary.ts case-insensitive recorder UUID check, Date/string timestamp guards, and output Unicode/bounds hygiene preserving U+FE0F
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
import { GLOSSARY_TERMS_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext, type UserActor } from '@ludy/kernel-runtime';
import {
  endCapture,
  hostOf,
  meetingCaptureDetachEvent,
  meetingCaptureHeartbeat,
  meetingCaptureSuggest,
  openCapture,
  parseValidTimestamp,
} from '../src/capture.ts';
import {
  formatGlossaryTimestamp,
  glossaryAdd,
  glossaryForMeeting,
  glossaryList,
  glossaryOrgLockKey,
  glossaryRemove,
  glossaryUpdate,
  isUniqueViolationError,
} from '../src/glossary.ts';

// Hex-letter UUID fixtures so uppercase/mixed-case vs lowercase comparisons are genuinely tested.
const ORG_HEX = '00000000-0000-7000-8000-0000000000ab';
const ADMIN_HEX = '00000000-0000-7000-8000-0000000000cd';
const RECORDER_HEX = '00000000-0000-7000-8000-0000000000ef';
const READER_HEX = '00000000-0000-7000-8000-0000000001ab';
const TOKEN_HEX = '00000000-0000-7000-8000-0000000002ab';
const OTHER_TOKEN_HEX = '00000000-0000-7000-8000-0000000002cd';
const MEETING_HEX = '00000000-0000-7000-8000-0000000003ab';
const AGENDA_A = '00000000-0000-7000-8000-0000000004ab';
const AGENDA_B = '00000000-0000-7000-8000-0000000004cd';
const AGENDA_C = '00000000-0000-7000-8000-0000000004ef';
const TERM_A = '00000000-0000-7000-8000-0000000005ab';

function makeKysely(conn: DatabaseConnection): Kysely<Database> {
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
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });
}

async function catchDomainError(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return error as DomainError;
  }
  throw new Error('Expected DomainError to be thrown');
}

interface CaptureMockMeeting {
  recorder_user_id: string;
  extension_token_id: string | null;
  text_day: string | null;
}

interface CaptureMockEvent {
  id: string;
  title: unknown;
  starts_at: unknown;
  ends_at: unknown;
  join_url: string | null;
}

interface CaptureMockState {
  orgId?: string;
  actor?: UserActor;
  now?: Date;
  precheckMeeting?: CaptureMockMeeting | null;
  lockedMeeting?: CaptureMockMeeting | null;
  unlockedMeeting?: CaptureMockMeeting | null;
  calendarConnected?: boolean;
  nearEvents?: CaptureMockEvent[];
  agendaLookup?: { id: string; join_url: string | null } | null;
  captureOpenHolder?: { kind: 'extension' | 'app' | 'desktop' | 'bot'; since: unknown } | null;
  ownLive?: boolean;
  beatOpen?: boolean;
  detachDone?: boolean;
}

function createCaptureHarness(state: CaptureMockState) {
  const queries: CompiledQuery[] = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      queries.push(compiled);
      try {
        await Promise.resolve();
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('pg_advisory_xact_lock')) {
          return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting"')) {
          if (lower.includes('for no key update')) {
            return { rows: (state.lockedMeeting ? [state.lockedMeeting] : []) as R[] };
          }
          const sawMediaLock = queries.some((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
          if (!sawMediaLock) {
            const pre = state.precheckMeeting !== undefined ? state.precheckMeeting : (state.lockedMeeting ?? state.unlockedMeeting ?? null);
            return { rows: (pre ? [pre] : []) as R[] };
          }
          return { rows: (state.unlockedMeeting ? [state.unlockedMeeting] : []) as R[] };
        }
        if (lower.includes('ludy_meetings.capture_open(')) {
          return { rows: (state.captureOpenHolder ? [state.captureOpenHolder] : []) as R[] };
        }
        if (lower.includes('from ludy_meetings.capture_session')) {
          return { rows: (state.ownLive ? [{ one: 1 }] : []) as R[] };
        }
        if (lower.includes('update ludy_meetings.capture_session')) {
          return { rows: [] as R[] };
        }
        if (lower.includes('ludy_meetings.capture_beat(')) {
          return { rows: [{ open: state.beatOpen ?? true }] as R[] };
        }
        if (lower.includes('ludy_meetings.capture_detach(')) {
          return { rows: [{ done: state.detachDone ?? true }] as R[] };
        }
        if (lower.includes('as connected')) {
          return { rows: [{ connected: state.calendarConnected ?? true }] as R[] };
        }
        if (lower.includes('from ludy_meetings.calendar_agenda a')) {
          return { rows: (state.nearEvents ?? []) as R[] };
        }
        if (lower.includes('from ludy_meetings.calendar_agenda')) {
          return { rows: (state.agendaLookup ? [state.agendaLookup] : []) as R[] };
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

  const db = makeKysely(conn);
  const actor: UserActor = state.actor ?? { type: 'user', userId: RECORDER_HEX, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: state.orgId ?? ORG_HEX,
    actor,
    role: 'member',
    trx: db as unknown as Transaction<Database>,
    ...(state.now !== undefined ? { now: state.now } : {}),
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  };

  return {
    queries,
    audits,
    getMaxInFlight: () => maxInFlight,
    cmdCtx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

interface GlossaryMockState {
  orgId?: string;
  userId?: string;
  now?: Date;
  memberRole?: 'owner' | 'admin' | 'member' | null;
  termCount?: number;
  afterMutationCount?: number;
  termInUse?: boolean;
  existingForUpdate?: { id: string } | null;
  insertedId?: string;
  deletedId?: string | null;
  insertError?: unknown;
  updateError?: unknown;
  listRows?: Array<{ id: string; term: unknown; created_at: unknown; updated_at: unknown }>;
  meetingRow?: { id: string; recorder_user_id: string; text_day: string | null } | null;
  recorderTerms?: Array<{ term: unknown }>;
}

function createGlossaryHarness(state: GlossaryMockState) {
  const queries: CompiledQuery[] = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      queries.push(compiled);
      try {
        await Promise.resolve();
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('from "ludy_kernel"."tenant_member"')) {
          return { rows: (state.memberRole ? [{ role: state.memberRole }] : []) as R[] };
        }
        if (lower.includes('pg_advisory_xact_lock')) {
          return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
        }
        if (lower.includes('insert into "ludy_meetings"."glossary_term"')) {
          if (state.insertError !== undefined) throw state.insertError;
          return { rows: [{ id: state.insertedId ?? TERM_A }] as R[] };
        }
        if (lower.includes('update "ludy_meetings"."glossary_term"')) {
          if (state.updateError !== undefined) throw state.updateError;
          return { rows: [] as R[] };
        }
        if (lower.includes('delete from "ludy_meetings"."glossary_term"')) {
          return { rows: (state.deletedId ? [{ id: state.deletedId }] : []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."glossary_term"') && lower.includes('count(*)')) {
          const mutated = queries.some(
            (q) =>
              q.sql.toLowerCase().includes('update "ludy_meetings"."glossary_term"') ||
              q.sql.toLowerCase().includes('delete from "ludy_meetings"."glossary_term"'),
          );
          const count = mutated ? (state.afterMutationCount ?? state.termCount ?? 0) : (state.termCount ?? 0);
          return { rows: [{ n: String(count) }] as R[] };
        }
        if (lower.includes('from "ludy_meetings"."glossary_term"') && lower.includes('for update')) {
          return { rows: (state.existingForUpdate ? [state.existingForUpdate] : []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."glossary_term"') && lower.includes('pg_catalog.lower(term) = pg_catalog.lower')) {
          return { rows: (state.termInUse ? [{ id: TERM_A }] : []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."glossary_term"')) {
          return { rows: (state.listRows ?? []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting"')) {
          return { rows: (state.meetingRow ? [state.meetingRow] : []) as R[] };
        }
        if (lower.includes('ludy_meetings.glossary_for_recorder(')) {
          return { rows: (state.recorderTerms ?? []) as R[] };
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

  const db = makeKysely(conn);
  const baseCtx: Record<string, unknown> = {
    orgId: state.orgId ?? ORG_HEX,
    actor: { type: 'user' as const, userId: state.userId ?? ADMIN_HEX, aal: 'aal1' as const },
    role: state.memberRole ?? 'owner',
    trx: db as unknown as Transaction<Database>,
    ...(state.now !== undefined ? { now: state.now } : {}),
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  };

  return {
    queries,
    audits,
    getMaxInFlight: () => maxInFlight,
    cmdCtx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

describe('capture.ts hardening (#11676)', () => {
  describe('Requirement 1: deterministic clockNow and safe timestamp conversion', () => {
    it('parseValidTimestamp accepts Date and ISO strings within 0001..9999 and rejects malformed or out-of-range values', () => {
      const valid = new Date('2026-11-10T03:00:00.000Z');
      expect(parseValidTimestamp(valid)?.toISOString()).toBe('2026-11-10T03:00:00.000Z');
      expect(parseValidTimestamp(' 2026-11-10T03:00:00Z ')?.toISOString()).toBe('2026-11-10T03:00:00.000Z');
      expect(parseValidTimestamp(new Date(Number.NaN))).toBeNull();
      expect(parseValidTimestamp(new Date('0000-12-31T23:59:59.999Z'))).toBeNull();
      expect(parseValidTimestamp(new Date('+010000-01-01T00:00:00.000Z'))).toBeNull();
      expect(parseValidTimestamp('')).toBeNull();
      expect(parseValidTimestamp('   ')).toBeNull();
      expect(parseValidTimestamp('not-a-timestamp')).toBeNull();
      expect(parseValidTimestamp(null)).toBeNull();
      expect(parseValidTimestamp(undefined)).toBeNull();
      expect(parseValidTimestamp(123456)).toBeNull();
    });

    it('openCapture uses clockNow(ctx), preserves pg_catalog.now() for ownLive, and guards holder.since across Date, ISO string, and malformed values', async () => {
      const fixedNow = new Date('2026-11-10T03:00:00.000Z');

      // 1. holder.since as ISO string with ownLive
      const isoHarness = createCaptureHarness({
        now: fixedNow,
        captureOpenHolder: { kind: 'desktop', since: '2026-11-10T02:55:00.000Z' },
        ownLive: true,
      });
      const isoErr = await catchDomainError(openCapture(isoHarness.cmdCtx, MEETING_HEX, undefined));
      expect(isoErr.code).toBe('CAPTURE_ALREADY_RUNNING');
      expect(isoErr.status).toBe(409);
      expect(isoErr.details).toEqual({ kind: 'desktop', since: '2026-11-10T02:55:00.000Z', own: true });
      const ownLiveQuery = isoHarness.queries.find((q) => q.sql.toLowerCase().includes('from ludy_meetings.capture_session'));
      expect(ownLiveQuery?.sql).toContain('pg_catalog.now()');
      expect(isoHarness.getMaxInFlight()).toBe(1);

      // 2. holder.since malformed/invalid falls back to clockNow(ctx) instead of throwing RangeError
      const badSinceHarness = createCaptureHarness({
        now: fixedNow,
        captureOpenHolder: { kind: 'app', since: 'not-a-date' },
        ownLive: true,
      });
      const badSinceErr = await catchDomainError(openCapture(badSinceHarness.cmdCtx, MEETING_HEX, undefined));
      expect(badSinceErr.code).toBe('CAPTURE_ALREADY_RUNNING');
      expect(badSinceErr.details).toEqual({ kind: 'app', since: fixedNow.toISOString(), own: true });

      // 3. Invalid ctx.now falls back cleanly to a finite Date in eventsNear and endCapture
      const invalidClockHarness = createCaptureHarness({
        now: new Date(Number.NaN),
        actor: {
          type: 'user',
          userId: RECORDER_HEX,
          aal: 'aal1',
          mfaAt: null,
          extension: { tokenId: TOKEN_HEX, scopes: ['meetings'], client: 'desktop' },
        },
        nearEvents: [
          {
            id: AGENDA_A,
            title: 'Standup',
            starts_at: new Date('2026-11-10T03:05:00.000Z'),
            ends_at: new Date('2026-11-10T03:35:00.000Z'),
            join_url: null,
          },
        ],
      });
      const kind = await openCapture(invalidClockHarness.cmdCtx, MEETING_HEX, { agendaId: AGENDA_A });
      expect(kind).toBe('desktop');
      const nearQuery = invalidClockHarness.queries.find((q) => q.sql.toLowerCase().includes('from ludy_meetings.calendar_agenda a'));
      const dateParams = (nearQuery?.parameters ?? []).filter((p): p is Date => p instanceof Date);
      expect(dateParams).toHaveLength(2);
      for (const param of dateParams) {
        expect(Number.isFinite(param.getTime())).toBe(true);
      }

      await endCapture(invalidClockHarness.cmdCtx, MEETING_HEX, 'stopped');
      const endQuery = invalidClockHarness.queries.find((q) => q.sql.toLowerCase().includes('update ludy_meetings.capture_session'));
      const endDate = (endQuery?.parameters ?? []).find((p): p is Date => p instanceof Date);
      expect(endDate).toBeInstanceOf(Date);
      expect(Number.isFinite(endDate?.getTime())).toBe(true);
    });

    it('endCapture passes deterministic clockNow(ctx) into UPDATE capture_session', async () => {
      const fixedNow = new Date('2026-11-10T04:15:00.000Z');
      const harness = createCaptureHarness({ now: fixedNow });
      await endCapture(harness.cmdCtx, MEETING_HEX, 'media');
      const updateQuery = harness.queries.find((q) => q.sql.toLowerCase().includes('update ludy_meetings.capture_session'));
      expect(updateQuery?.parameters[0]).toEqual(fixedNow);
      expect(updateQuery?.parameters[1]).toBe('media');
    });

    it('meetingCaptureSuggest uses deterministic clockNow(ctx), accepts Date/ISO strings, and skips malformed event dates', async () => {
      const fixedNow = new Date('2026-11-10T03:00:00.000Z');
      const harness = createCaptureHarness({
        now: fixedNow,
        nearEvents: [
          {
            id: AGENDA_A,
            title: 'Valid ISO Event',
            starts_at: '2026-11-10T03:10:00.000Z',
            ends_at: '2026-11-10T03:40:00.000Z',
            join_url: 'https://meet.google.com/abc-defg-hij',
          },
          {
            id: AGENDA_B,
            title: 'Malformed Start',
            starts_at: 'invalid-date',
            ends_at: new Date('2026-11-10T03:45:00.000Z'),
            join_url: 'https://meet.google.com/abc-defg-hik',
          },
          {
            id: AGENDA_C,
            title: 'Out-of-range End',
            starts_at: new Date('2026-11-10T03:20:00.000Z'),
            ends_at: new Date('+010000-01-01T00:00:00.000Z'),
            join_url: 'https://meet.google.com/abc-defg-hil',
          },
        ],
      });
      const result = await meetingCaptureSuggest.handler(harness.queryCtx, {});
      expect(result).toEqual({
        enabled: true,
        events: [
          {
            id: AGENDA_A,
            title: 'Valid ISO Event',
            startsAt: '2026-11-10T03:10:00.000Z',
            endsAt: '2026-11-10T03:40:00.000Z',
            joinHost: 'meet.google.com',
          },
        ],
        suggestedId: AGENDA_A,
      });
      // Confirm deterministic clockNow window [now, now + 30m] was passed to SQL.
      const nearQuery = harness.queries.find((q) => q.sql.toLowerCase().includes('from ludy_meetings.calendar_agenda a'));
      expect(nearQuery?.parameters).toContainEqual(fixedNow);
      expect(nearQuery?.parameters).toContainEqual(new Date('2026-11-10T03:30:00.000Z'));
      expect(harness.getMaxInFlight()).toBe(1);
    });
  });

  describe('Requirement 2: case-insensitive UUID matching and post-lock TOCTOU/retention verification', () => {
    it('openCapture (desktop) matches agendaId case-insensitively', async () => {
      const harness = createCaptureHarness({
        now: new Date('2026-11-10T03:00:00.000Z'),
        actor: {
          type: 'user',
          userId: RECORDER_HEX,
          aal: 'aal1',
          mfaAt: null,
          extension: { tokenId: TOKEN_HEX, scopes: ['meetings'], client: 'desktop' },
        },
        nearEvents: [
          {
            id: AGENDA_A.toUpperCase(),
            title: 'Daily sync',
            starts_at: new Date('2026-11-10T03:05:00.000Z'),
            ends_at: new Date('2026-11-10T03:35:00.000Z'),
            join_url: 'https://meet.google.com/abc-defg-hij',
          },
        ],
      });
      const kind = await openCapture(harness.cmdCtx, MEETING_HEX, { agendaId: AGENDA_A.toLowerCase() });
      expect(kind).toBe('desktop');
    });

    it('meetingCaptureHeartbeat locks media advisory lock then FOR NO KEY UPDATE (never FOR SHARE), matches mixed-case UUIDs, and verifies VN text retention', async () => {
      // 2026-11-10T16:59:59Z is 2026-11-10 23:59:59 in Vietnam -> text_day 2026-11-11 is still active.
      const aliveHarness = createCaptureHarness({
        now: new Date('2026-11-10T16:59:59.000Z'),
        actor: {
          type: 'user',
          userId: RECORDER_HEX.toLowerCase(),
          aal: 'aal1',
          mfaAt: null,
          extension: { tokenId: TOKEN_HEX.toLowerCase(), scopes: ['meetings'], client: 'extension' },
        },
        lockedMeeting: {
          recorder_user_id: ` ${RECORDER_HEX.toUpperCase()} `,
          extension_token_id: ` ${TOKEN_HEX.toUpperCase()} `,
          text_day: '2026-11-11',
        },
        beatOpen: true,
      });
      const res = await meetingCaptureHeartbeat.handler(aliveHarness.cmdCtx, { meetingId: MEETING_HEX });
      expect(res).toEqual({ open: true });
      expect(aliveHarness.audits).toEqual([{ meetingId: MEETING_HEX, open: true }]);
      const mediaLockIdx = aliveHarness.queries.findIndex((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      const rowLockIdx = aliveHarness.queries.findIndex((q) => q.sql.toLowerCase().includes('for no key update'));
      const beatIdx = aliveHarness.queries.findIndex((q) => q.sql.toLowerCase().includes('capture_beat'));
      expect(mediaLockIdx).toBeGreaterThan(0);
      expect(mediaLockIdx).toBeLessThan(rowLockIdx);
      expect(rowLockIdx).toBeLessThan(beatIdx);
      expect(aliveHarness.queries[mediaLockIdx]?.parameters[0]).toBe(`meetings.live:${ORG_HEX}:${MEETING_HEX}`);
      expect(aliveHarness.queries.some((q) => q.sql.toLowerCase().includes('for share'))).toBe(false);
      expect(aliveHarness.getMaxInFlight()).toBe(1);

      // 1 second later: 2026-11-10T17:00:00Z is 2026-11-11 00:00:00 in Vietnam -> text_day 2026-11-11 is expired (404).
      const expiredHarness = createCaptureHarness({
        now: new Date('2026-11-10T17:00:00.000Z'),
        actor: { type: 'user', userId: RECORDER_HEX, aal: 'aal1' },
        precheckMeeting: {
          recorder_user_id: RECORDER_HEX,
          extension_token_id: null,
          text_day: '2026-11-12',
        },
        lockedMeeting: {
          recorder_user_id: RECORDER_HEX,
          extension_token_id: null,
          text_day: '2026-11-11',
        },
      });
      const expiredErr = await catchDomainError(meetingCaptureHeartbeat.handler(expiredHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(expiredErr.code).toBe('MEETING_NOT_FOUND');
      expect(expiredErr.status).toBe(404);
      expect(expiredHarness.queries.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(true);
      expect(expiredHarness.queries.some((q) => q.sql.toLowerCase().includes('capture_beat'))).toBe(false);
    });

    it('meetingCaptureHeartbeat rejects unauthorized callers before taking locks and handles post-lock TOCTOU fallbacks', async () => {
      const now = new Date('2026-11-10T03:00:00.000Z');

      // Non-recorder app reader: unlocked precheck rejects with 403 FORBIDDEN without taking advisory or row locks.
      const readerHarness = createCaptureHarness({
        now,
        actor: { type: 'user', userId: READER_HEX, aal: 'aal1' },
        precheckMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: null, text_day: '2026-11-15' },
        lockedMeeting: null,
      });
      const readerErr = await catchDomainError(meetingCaptureHeartbeat.handler(readerHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(readerErr.code).toBe('FORBIDDEN');
      expect(readerErr.status).toBe(403);
      expect(readerHarness.queries.some((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'))).toBe(false);
      expect(readerHarness.queries.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(false);
      expect(readerHarness.queries.some((q) => q.sql.toLowerCase().includes('for share'))).toBe(false);

      // Post-lock concurrent recorder transfer: precheck passed as recorder, then FOR NO KEY UPDATE returned 0 rows
      // and unlocked re-read sees another recorder -> 403 FORBIDDEN (never FOR SHARE).
      const transferredHarness = createCaptureHarness({
        now,
        actor: { type: 'user', userId: READER_HEX, aal: 'aal1' },
        precheckMeeting: { recorder_user_id: READER_HEX, extension_token_id: null, text_day: '2026-11-15' },
        lockedMeeting: null,
        unlockedMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: null, text_day: '2026-11-15' },
      });
      const transferredErr = await catchDomainError(meetingCaptureHeartbeat.handler(transferredHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(transferredErr.code).toBe('FORBIDDEN');
      expect(transferredErr.status).toBe(403);
      expect(transferredHarness.queries.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(true);
      expect(transferredHarness.queries.some((q) => q.sql.toLowerCase().includes('for share'))).toBe(false);

      // Non-reader: fails closed with 404 MEETING_NOT_FOUND without taking locks.
      const nonReaderHarness = createCaptureHarness({
        now,
        actor: { type: 'user', userId: READER_HEX, aal: 'aal1' },
        precheckMeeting: null,
        lockedMeeting: null,
        unlockedMeeting: null,
      });
      const nonReaderErr = await catchDomainError(meetingCaptureHeartbeat.handler(nonReaderHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(nonReaderErr.code).toBe('MEETING_NOT_FOUND');
      expect(nonReaderErr.status).toBe(404);
      expect(nonReaderHarness.queries.some((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'))).toBe(false);

      // Non-recorder reader on retention-expired meeting -> 404 MEETING_NOT_FOUND (no existence leak after expiry).
      const expiredReaderHarness = createCaptureHarness({
        now,
        actor: { type: 'user', userId: READER_HEX, aal: 'aal1' },
        precheckMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: null, text_day: '2026-11-10' },
        lockedMeeting: null,
      });
      const expiredReaderErr = await catchDomainError(meetingCaptureHeartbeat.handler(expiredReaderHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(expiredReaderErr.code).toBe('MEETING_NOT_FOUND');

      // Recorder with wrong extension token -> 404 MEETING_NOT_FOUND.
      const wrongTokenHarness = createCaptureHarness({
        now,
        actor: {
          type: 'user',
          userId: RECORDER_HEX,
          aal: 'aal1',
          mfaAt: null,
          extension: { tokenId: OTHER_TOKEN_HEX, scopes: ['meetings'], client: 'extension' },
        },
        lockedMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: TOKEN_HEX, text_day: '2026-11-15' },
      });
      const wrongTokenErr = await catchDomainError(meetingCaptureHeartbeat.handler(wrongTokenHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(wrongTokenErr.code).toBe('MEETING_NOT_FOUND');

      // Non-recorder reader with wrong extension token -> 404 MEETING_NOT_FOUND (no existence oracle).
      const nonRecTokenHarness = createCaptureHarness({
        now,
        actor: {
          type: 'user',
          userId: READER_HEX,
          aal: 'aal1',
          mfaAt: null,
          extension: { tokenId: OTHER_TOKEN_HEX, scopes: ['meetings'], client: 'extension' },
        },
        precheckMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: TOKEN_HEX, text_day: '2026-11-15' },
        lockedMeeting: null,
      });
      const nonRecTokenErr = await catchDomainError(meetingCaptureHeartbeat.handler(nonRecTokenHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(nonRecTokenErr.code).toBe('MEETING_NOT_FOUND');

      // Concurrent delete/RLS flip where precheck passed, FOR NO KEY UPDATE returned 0 rows, yet unlocked re-read saw recorder -> 404 fail-closed.
      const raceHarness = createCaptureHarness({
        now,
        actor: { type: 'user', userId: RECORDER_HEX, aal: 'aal1' },
        precheckMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: null, text_day: '2026-11-15' },
        lockedMeeting: null,
        unlockedMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: null, text_day: '2026-11-15' },
      });
      const raceErr = await catchDomainError(meetingCaptureHeartbeat.handler(raceHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(raceErr.code).toBe('MEETING_NOT_FOUND');
      expect(raceHarness.queries.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(true);
    });

    it('meetingCaptureDetachEvent locks media advisory lock then FOR NO KEY UPDATE, normalizes UUIDs, checks retention, and handles non-recorder fallback', async () => {
      const now = new Date('2026-11-10T03:00:00.000Z');

      const okHarness = createCaptureHarness({
        now,
        actor: {
          type: 'user',
          userId: RECORDER_HEX.toUpperCase(),
          aal: 'aal1',
          mfaAt: null,
          extension: { tokenId: TOKEN_HEX.toUpperCase(), scopes: ['meetings'], client: 'desktop' },
        },
        lockedMeeting: {
          recorder_user_id: RECORDER_HEX.toLowerCase(),
          extension_token_id: TOKEN_HEX.toLowerCase(),
          text_day: '2026-11-12',
        },
        detachDone: true,
      });
      const detached = await meetingCaptureDetachEvent.handler(okHarness.cmdCtx, { meetingId: MEETING_HEX });
      expect(detached).toEqual({ meetingId: MEETING_HEX, detached: true });
      const mediaLockIdx = okHarness.queries.findIndex((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      const rowLockIdx = okHarness.queries.findIndex((q) => q.sql.toLowerCase().includes('for no key update'));
      const detachIdx = okHarness.queries.findIndex((q) => q.sql.toLowerCase().includes('capture_detach'));
      expect(mediaLockIdx).toBeGreaterThan(0);
      expect(mediaLockIdx).toBeLessThan(rowLockIdx);
      expect(rowLockIdx).toBeLessThan(detachIdx);
      expect(okHarness.queries.some((q) => q.sql.toLowerCase().includes('for share'))).toBe(false);
      expect(okHarness.getMaxInFlight()).toBe(1);

      // Expired under lock -> 404 before capture_detach runs.
      const expiredHarness = createCaptureHarness({
        now,
        actor: { type: 'user', userId: RECORDER_HEX, aal: 'aal1' },
        precheckMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: null, text_day: '2026-11-12' },
        lockedMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: null, text_day: '2026-11-10' },
      });
      const expiredErr = await catchDomainError(meetingCaptureDetachEvent.handler(expiredHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(expiredErr.code).toBe('MEETING_NOT_FOUND');
      expect(expiredHarness.queries.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(true);
      expect(expiredHarness.queries.some((q) => q.sql.toLowerCase().includes('capture_detach'))).toBe(false);

      // Non-recorder reader -> 403 FORBIDDEN without taking locks.
      const readerHarness = createCaptureHarness({
        now,
        actor: { type: 'user', userId: READER_HEX, aal: 'aal1' },
        precheckMeeting: { recorder_user_id: RECORDER_HEX, extension_token_id: null, text_day: '2026-11-15' },
        lockedMeeting: null,
      });
      const readerErr = await catchDomainError(meetingCaptureDetachEvent.handler(readerHarness.cmdCtx, { meetingId: MEETING_HEX }));
      expect(readerErr.code).toBe('FORBIDDEN');
      expect(readerHarness.queries.some((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'))).toBe(false);
    });
  });

  describe('Requirement 3: hostOf scheme/credential validation and event title Unicode hygiene', () => {
    it('hostOf accepts only http(s) without credentials, strips trailing dots/unsafe Unicode, lowercases, and caps at 100 chars', () => {
      expect(hostOf('https://Meet.Google.COM./abc-defg-hij')).toBe('meet.google.com');
      expect(hostOf('http://Zoom.US.../j/123456789')).toBe('zoom.us');
      expect(hostOf('  https://teams.microsoft.com/l/meetup-join/123  ')).toBe('teams.microsoft.com');

      // Non-http(s) schemes and blank/dot-only hosts return null instead of "".
      expect(hostOf('mailto:user@example.com')).toBeNull();
      expect(hostOf('file:///etc/passwd')).toBeNull();
      expect(hostOf('javascript:alert(1)')).toBeNull();
      expect(hostOf('data:text/html,<h1>x</h1>')).toBeNull();
      expect(hostOf('ftp://files.example.com/call')).toBeNull();
      expect(hostOf('https://.../abc')).toBeNull();
      expect(hostOf('http://./abc')).toBeNull();
      expect(hostOf('')).toBeNull();
      expect(hostOf('   ')).toBeNull();
      expect(hostOf(null)).toBeNull();

      // Embedded credentials or embedded control characters are refused.
      expect(hostOf('https://user:pass@meet.google.com/abc')).toBeNull();
      expect(hostOf('https://user@meet.google.com/abc')).toBeNull();
      expect(hostOf('https://:pass@meet.google.com/abc')).toBeNull();
      expect(hostOf('https://meet\n.google.com/abc')).toBeNull();
      expect(hostOf('https://meet\u0000.google.com/abc')).toBeNull();

      // 100-char cap strips any trailing dot exposed by slicing at index 100.
      const boundaryHost = `${'a'.repeat(50)}.${'b'.repeat(48)}.example.com`;
      const sliced = hostOf(`https://${boundaryHost}/room`);
      expect(sliced).toBe(`${'a'.repeat(50)}.${'b'.repeat(48)}`);
      expect((sliced ?? '').length).toBeLessThanOrEqual(100);
      expect(sliced?.endsWith('.')).toBe(false);
    });

    it('meetingCaptureSuggest sanitizes event titles via stripUnsafeUnicode and scrubs unsafe joinUrl schemes', async () => {
      const now = new Date('2026-11-10T03:00:00.000Z');
      const nfdTitle = `  Họp\u200b\u202e Ca\u0302\u0300\u0000\u{e0041}\u034f\ud800\nTuần  `;
      const harness = createCaptureHarness({
        now,
        nearEvents: [
          {
            id: AGENDA_A,
            title: nfdTitle,
            starts_at: new Date('2026-11-10T03:05:00.000Z'),
            ends_at: new Date('2026-11-10T03:35:00.000Z'),
            join_url: 'javascript:alert(1)',
          },
          {
            id: AGENDA_B,
            title: 'x'.repeat(250),
            starts_at: new Date('2026-11-10T03:20:00.000Z'),
            ends_at: new Date('2026-11-10T03:50:00.000Z'),
            join_url: 'https://user:secret@meet.google.com/abc',
          },
        ],
      });
      const result = await meetingCaptureSuggest.handler(harness.queryCtx, {});
      expect(result.events).toHaveLength(2);
      expect(result.events[0]?.title).toBe(`Họp ${'Ca\u0302\u0300'.normalize('NFC')} Tuần`);
      expect(result.events[0]?.joinHost).toBeNull();
      expect(result.events[1]?.title).toBe('x'.repeat(200));
      expect(result.events[1]?.joinHost).toBeNull();
      expect(result.suggestedId).toBe(AGENDA_A);
    });
  });
});

describe('glossary.ts hardening (#11676)', () => {
  describe('Requirement 4: deterministic clockNow, wrapped PG 23505 detection, and org advisory lock parity', () => {
    it('isUniqueViolationError walks error.cause up to depth 8 safely across cycles and throwing getters', () => {
      expect(isUniqueViolationError({ code: '23505' })).toBe(true);
      expect(isUniqueViolationError({ code: '23503' })).toBe(false);
      expect(isUniqueViolationError(null)).toBe(false);
      expect(isUniqueViolationError('23505')).toBe(false);

      // Nested at exact depth 8 -> true
      let depth8: Record<string, unknown> = { code: '23505' };
      for (let i = 0; i < 8; i += 1) depth8 = { cause: depth8 };
      expect(isUniqueViolationError(depth8)).toBe(true);

      // Nested at depth 9 (beyond max depth 8) -> false
      const depth9 = { cause: depth8 };
      expect(isUniqueViolationError(depth9)).toBe(false);

      // Cyclic cause chain -> terminates cleanly and returns false
      const cycA: Record<string, unknown> = {};
      const cycB: Record<string, unknown> = { cause: cycA };
      cycA.cause = cycB;
      expect(isUniqueViolationError(cycA)).toBe(false);

      // Throwing getters on code or cause -> handled safely
      const throwingCode = {
        get code(): string {
          throw new Error('getter boom');
        },
        cause: { code: '23505' },
      };
      expect(isUniqueViolationError(throwingCode)).toBe(true);

      const throwingCause = {
        code: '99999',
        get cause(): unknown {
          throw new Error('cause boom');
        },
      };
      expect(isUniqueViolationError(throwingCause)).toBe(false);
    });

    it('glossaryAdd acquires lowercase org advisory lock before counting, uses clockNow(ctx), and maps wrapped 23505 to GLOSSARY_TERM_TAKEN', async () => {
      const fixedNow = new Date('2026-11-10T05:00:00.000Z');
      const harness = createGlossaryHarness({
        orgId: ORG_HEX.toUpperCase(),
        now: fixedNow,
        memberRole: 'owner',
        termCount: 2,
      });
      const done = await glossaryAdd.handler(harness.cmdCtx, { term: 'Ludy' });
      expect(done).toEqual({ termId: TERM_A });
      expect(harness.audits).toEqual([{ termId: TERM_A, termCount: 3 }]);
      expect(harness.getMaxInFlight()).toBe(1);

      const lockIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      const countIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('count(*)'));
      const insertIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."glossary_term"'));
      expect(lockIdx).toBeGreaterThan(-1);
      expect(lockIdx).toBeLessThan(countIdx);
      expect(countIdx).toBeLessThan(insertIdx);
      expect(harness.queries[lockIdx]?.parameters[0]).toBe(glossaryOrgLockKey(ORG_HEX));
      expect(harness.queries[lockIdx]?.parameters[0]).toBe(`crove.meetings.glossary:${ORG_HEX}`);
      // Deterministic clock passed for created_at and updated_at
      expect(harness.queries[insertIdx]?.parameters).toContainEqual(fixedNow);

      // Wrapped 23505 on INSERT -> 409 GLOSSARY_TERM_TAKEN
      const wrappedRace = createGlossaryHarness({
        now: fixedNow,
        memberRole: 'admin',
        termCount: 1,
        insertError: new Error('wrapper', { cause: { cause: { code: '23505' } } }),
      });
      const raceErr = await catchDomainError(glossaryAdd.handler(wrappedRace.cmdCtx, { term: 'Ludy' }));
      expect(raceErr.code).toBe('GLOSSARY_TERM_TAKEN');
      expect(raceErr.status).toBe(409);

      // Invalid ctx.now falls back cleanly to a finite Date
      const invalidClock = createGlossaryHarness({
        now: new Date(Number.NaN),
        memberRole: 'owner',
        termCount: 0,
      });
      await glossaryAdd.handler(invalidClock.cmdCtx, { term: 'Ludy' });
      const invInsert = invalidClock.queries.find((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."glossary_term"'));
      const dateParams = (invInsert?.parameters ?? []).filter((p): p is Date => p instanceof Date);
      expect(dateParams.length).toBeGreaterThanOrEqual(2);
      for (const d of dateParams) expect(Number.isFinite(d.getTime())).toBe(true);
    });

    it('glossaryUpdate acquires lowercase org advisory lock BEFORE FOR UPDATE, uses clockNow(ctx), and maps wrapped 23505', async () => {
      const fixedNow = new Date('2026-11-10T06:00:00.000Z');
      const harness = createGlossaryHarness({
        orgId: ` ${ORG_HEX.toUpperCase()} `,
        now: fixedNow,
        memberRole: 'admin',
        existingForUpdate: { id: TERM_A },
        afterMutationCount: 4,
      });
      const done = await glossaryUpdate.handler(harness.cmdCtx, { termId: TERM_A, term: 'MISA AMIS' });
      expect(done).toEqual({ termId: TERM_A });
      expect(harness.audits).toEqual([{ termId: TERM_A, termCount: 4 }]);
      expect(harness.getMaxInFlight()).toBe(1);

      const lockIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      const forUpdateIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('for update'));
      const updateIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('update "ludy_meetings"."glossary_term"'));
      expect(lockIdx).toBeGreaterThan(-1);
      expect(lockIdx).toBeLessThan(forUpdateIdx);
      expect(forUpdateIdx).toBeLessThan(updateIdx);
      expect(harness.queries[lockIdx]?.parameters[0]).toBe(`crove.meetings.glossary:${ORG_HEX}`);
      expect(harness.queries[updateIdx]?.parameters).toContainEqual(fixedNow);

      // Wrapped 23505 on UPDATE -> 409 GLOSSARY_TERM_TAKEN
      const wrappedRace = createGlossaryHarness({
        now: fixedNow,
        memberRole: 'owner',
        existingForUpdate: { id: TERM_A },
        updateError: new Error('outer', { cause: { code: '23505' } }),
      });
      const raceErr = await catchDomainError(glossaryUpdate.handler(wrappedRace.cmdCtx, { termId: TERM_A, term: 'Ludy' }));
      expect(raceErr.code).toBe('GLOSSARY_TERM_TAKEN');
      expect(raceErr.status).toBe(409);
    });

    it('glossaryRemove acquires lowercase org advisory lock BEFORE DELETE and audits accurate termCount', async () => {
      const harness = createGlossaryHarness({
        orgId: ORG_HEX.toUpperCase(),
        memberRole: 'owner',
        deletedId: TERM_A,
        afterMutationCount: 3,
      });
      const done = await glossaryRemove.handler(harness.cmdCtx, { termId: TERM_A });
      expect(done).toEqual({ termId: TERM_A });
      expect(harness.audits).toEqual([{ termId: TERM_A, termCount: 3 }]);
      expect(harness.getMaxInFlight()).toBe(1);

      const lockIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      const deleteIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('delete from "ludy_meetings"."glossary_term"'));
      const countIdx = harness.queries.findIndex((q) => q.sql.toLowerCase().includes('count(*)'));
      expect(lockIdx).toBeGreaterThan(-1);
      expect(lockIdx).toBeLessThan(deleteIdx);
      expect(deleteIdx).toBeLessThan(countIdx);
      expect(harness.queries[lockIdx]?.parameters[0]).toBe(`crove.meetings.glossary:${ORG_HEX}`);
    });

    it('glossaryForMeeting passes deterministic clockNow(ctx) to openMeeting across the VN retention midnight boundary', async () => {
      // 2026-11-10T16:59:59Z -> VN 2026-11-10 -> text_day 2026-11-11 is still open.
      const openHarness = createGlossaryHarness({
        userId: RECORDER_HEX,
        now: new Date('2026-11-10T16:59:59.000Z'),
        meetingRow: { id: MEETING_HEX, recorder_user_id: RECORDER_HEX, text_day: '2026-11-11' },
        recorderTerms: [{ term: 'Ludy' }],
      });
      const openRes = await glossaryForMeeting.handler(openHarness.queryCtx, { meetingId: MEETING_HEX });
      expect(openRes).toEqual({ meetingId: MEETING_HEX, terms: ['Ludy'] });

      // 2026-11-10T17:00:00Z -> VN 2026-11-11 -> text_day 2026-11-11 is expired (404 MEETING_NOT_FOUND).
      const expiredHarness = createGlossaryHarness({
        userId: RECORDER_HEX,
        now: new Date('2026-11-10T17:00:00.000Z'),
        meetingRow: { id: MEETING_HEX, recorder_user_id: RECORDER_HEX, text_day: '2026-11-11' },
        recorderTerms: [{ term: 'Ludy' }],
      });
      const expiredErr = await catchDomainError(glossaryForMeeting.handler(expiredHarness.queryCtx, { meetingId: MEETING_HEX }));
      expect(expiredErr.code).toBe('MEETING_NOT_FOUND');
      expect(expiredErr.status).toBe(404);
      expect(expiredHarness.queries.some((q) => q.sql.toLowerCase().includes('glossary_for_recorder'))).toBe(false);
    });
  });

  describe('Requirement 5: UUID casing, timestamp guards, and output Unicode/bounds hygiene preserving U+FE0F', () => {
    it('formatGlossaryTimestamp handles Date, ISO string, invalid, and out-of-range inputs', () => {
      const fallback = new Date('2026-11-10T07:00:00.000Z');
      expect(formatGlossaryTimestamp(new Date('2026-11-01T01:02:03.000Z'), fallback)).toBe('2026-11-01T01:02:03.000Z');
      expect(formatGlossaryTimestamp('2026-11-02T04:05:06Z', fallback)).toBe('2026-11-02T04:05:06.000Z');
      expect(formatGlossaryTimestamp(new Date(Number.NaN), fallback)).toBe(fallback.toISOString());
      expect(formatGlossaryTimestamp('not-a-date', fallback)).toBe(fallback.toISOString());
      expect(formatGlossaryTimestamp(new Date('+010000-01-01T00:00:00.000Z'), fallback)).toBe(fallback.toISOString());
      expect(formatGlossaryTimestamp(null, fallback)).toBe(fallback.toISOString());
      expect(Number.isFinite(Date.parse(formatGlossaryTimestamp('bad', new Date(Number.NaN))))).toBe(true);
    });

    it('glossaryList sanitizes terms while preserving U+FE0F, skips empty sanitized terms, and guards Date/string/invalid timestamps', async () => {
      const fixedNow = new Date('2026-11-10T08:00:00.000Z');
      const harness = createGlossaryHarness({
        now: fixedNow,
        memberRole: 'owner',
        listRows: [
          {
            id: TERM_A,
            term: '  Lu\u200bdy\u202e\u0000\u{e0041}\u034f\ud800  ',
            created_at: '2026-11-01T00:00:00.000Z',
            updated_at: new Date('2026-11-02T00:00:00.000Z'),
          },
          {
            id: AGENDA_A,
            term: 'Ngoại a\ufe0fb',
            created_at: new Date(Number.NaN),
            updated_at: 'malformed-timestamp',
          },
          {
            id: AGENDA_B,
            term: '\u200b\u202e\u0000',
            created_at: fixedNow,
            updated_at: fixedNow,
          },
        ],
      });
      const res = await glossaryList.handler(harness.queryCtx, {});
      expect(res.terms).toEqual([
        {
          id: TERM_A,
          term: 'Ludy',
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-02T00:00:00.000Z',
        },
        {
          id: AGENDA_A,
          term: 'Ngoại a\ufe0fb',
          createdAt: fixedNow.toISOString(),
          updatedAt: fixedNow.toISOString(),
        },
      ]);
      expect(harness.getMaxInFlight()).toBe(1);
    });

    it('glossaryForMeeting matches recorder UUID case-insensitively, preserves U+FE0F, filters empty sanitized terms, and caps at GLOSSARY_TERMS_MAX', async () => {
      const now = new Date('2026-11-10T03:00:00.000Z');

      // Case-insensitive match + U+FE0F preserved + unsafe Unicode stripped + empty filtered + capped at 60.
      const recorderTerms: Array<{ term: unknown }> = [
        { term: 'Lu\u200bdy\u202e\u{e0041}\u034f\ud800' },
        { term: 'Ngoại a\ufe0fb' },
        { term: '\u200b\u0000\u202e' },
      ];
      for (let i = 0; i < GLOSSARY_TERMS_MAX + 10; i += 1) {
        recorderTerms.push({ term: `Term ${i}` });
      }
      const okHarness = createGlossaryHarness({
        userId: ` ${RECORDER_HEX.toUpperCase()} `,
        now,
        meetingRow: { id: MEETING_HEX, recorder_user_id: RECORDER_HEX.toLowerCase(), text_day: '2026-11-15' },
        recorderTerms,
      });
      const res = await glossaryForMeeting.handler(okHarness.queryCtx, { meetingId: MEETING_HEX });
      expect(res.meetingId).toBe(MEETING_HEX);
      expect(res.terms).toHaveLength(GLOSSARY_TERMS_MAX);
      expect(res.terms[0]).toBe('Ludy');
      expect(res.terms[1]).toBe('Ngoại a\ufe0fb');
      expect(res.terms[2]).toBe('Term 0');
      expect(okHarness.getMaxInFlight()).toBe(1);

      // Non-recorder gets 403 FORBIDDEN without calling glossary_for_recorder.
      const forbiddenHarness = createGlossaryHarness({
        userId: READER_HEX,
        now,
        meetingRow: { id: MEETING_HEX, recorder_user_id: RECORDER_HEX, text_day: '2026-11-15' },
        recorderTerms: [{ term: 'Secret' }],
      });
      const err = await catchDomainError(glossaryForMeeting.handler(forbiddenHarness.queryCtx, { meetingId: MEETING_HEX }));
      expect(err.code).toBe('FORBIDDEN');
      expect(err.status).toBe(403);
      expect(forbiddenHarness.queries.some((q) => q.sql.toLowerCase().includes('glossary_for_recorder'))).toBe(false);
    });
  });
});
