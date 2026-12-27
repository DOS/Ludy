// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/capture.ts (#11304):
//   1. hostOf: http(s) only, no credentials, trailing dots, DNS 253-char bound, lone surrogate rejection, 100-char cap
//   2. openCapture: defense-in-depth user_id scoping on non-desktop calendar_agenda lookup; desktop eventsNear skips corrupt intervals
//   3. meetings.capture.suggest: ends_at > starts_at in SQL, clamped limit, corrupt/zero/negative-duration rows skipped, titles & hosts scrubbed
//   4. endCapture & meetings.capture.heartbeat: accurate ended boolean audit from numAffectedRows under global lock ordering
//   5. meetings.capture.detach_event: browser-extension token refused 403 FORBIDDEN before any DB read or lock; desktop token allowed under lock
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
import { AGENDA_NEXT_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  endCapture,
  hostOf,
  meetingCaptureDetachEvent,
  meetingCaptureHeartbeat,
  meetingCaptureSuggest,
  openCapture,
} from '../src/capture.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const TOKEN_ID = '00000000-0000-7000-8000-000000000301';
const EVENT_A = '00000000-0000-7000-8000-000000000401';
const EVENT_B = '00000000-0000-7000-8000-000000000402';
const EVENT_C = '00000000-0000-7000-8000-000000000403';
const EVENT_D = '00000000-0000-7000-8000-000000000404';
const NOW = new Date('2026-12-20T08:00:00.000Z');

interface MeetingRow {
  recorder_user_id: string;
  extension_token_id: string | null;
  text_day: string | null;
}

interface State {
  meeting?: MeetingRow | null;
  connected?: boolean;
  agendaRows?: Record<string, unknown>[];
  agendaLookup?: { id: string; join_url: string | null } | null;
  endedRows?: number;
  beatOpen?: boolean;
  detachDone?: boolean;
}

function harness(state: State, actor: CommandContext['actor'], now: Date | undefined = NOW) {
  const queries: CompiledQuery[] = [];
  const audits: Record<string, unknown>[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();
      if (lower.includes('pg_advisory_xact_lock')) {
        return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
      }
      if (lower.includes('from "ludy_meetings"."meeting"')) {
        return { rows: (state.meeting ? [state.meeting] : []) as R[] };
      }
      if (lower.includes('update ludy_meetings.capture_session')) {
        return { rows: [] as R[], numAffectedRows: BigInt(state.endedRows ?? 0) };
      }
      if (lower.includes('ludy_meetings.capture_open(')) {
        return { rows: [] as R[] };
      }
      if (lower.includes('capture_beat')) return { rows: [{ open: state.beatOpen === true }] as R[] };
      if (lower.includes('capture_detach')) return { rows: [{ done: state.detachDone === true }] as R[] };
      if (lower.includes('as connected')) return { rows: [{ connected: state.connected !== false }] as R[] };
      if (lower.includes('from ludy_meetings.calendar_agenda a')) return { rows: (state.agendaRows ?? []) as R[] };
      if (lower.includes('from ludy_meetings.calendar_agenda')) {
        return { rows: (state.agendaLookup ? [state.agendaLookup] : []) as R[] };
      }
      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };
  const driver: Driver = {
    ...new DummyDriver(),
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
  const ctx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor,
    role: 'member',
    trx: db as unknown as Transaction<Database>,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  };
  if (now !== undefined) ctx.now = now;
  return { ctx, queries, audits };
}

const member = (userId = RECORDER_ID): CommandContext['actor'] => ({ type: 'user', userId, aal: 'aal1' }) as CommandContext['actor'];
const viaToken = (client: 'extension' | 'desktop', tokenId = TOKEN_ID): CommandContext['actor'] =>
  ({ type: 'user', userId: RECORDER_ID, aal: 'aal1', extension: { tokenId, client, scopes: ['meetings', 'agenda'] } }) as unknown as CommandContext['actor'];

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  throw new Error('expected a refusal');
}

const heartbeat = (ctx: Record<string, unknown>, end?: boolean) =>
  meetingCaptureHeartbeat.handler(ctx as unknown as CommandContext, { meetingId: MEETING_ID, ...(end === undefined ? {} : { end }) });
const detach = (ctx: Record<string, unknown>) => meetingCaptureDetachEvent.handler(ctx as unknown as CommandContext, { meetingId: MEETING_ID });
const suggest = (ctx: Record<string, unknown>) => meetingCaptureSuggest.handler(ctx as unknown as QueryContext, {});

describe('hostOf (#11304)', () => {
  it('returns the lowercase host of Meet, Zoom and Teams addresses', () => {
    expect(hostOf('https://MEET.google.com/abc-defg-hij')).toBe('meet.google.com');
    expect(hostOf('https://us02web.zoom.us/j/123?pwd=x')).toBe('us02web.zoom.us');
    expect(hostOf('https://teams.microsoft.com./l/meetup-join/x')).toBe('teams.microsoft.com');
    expect(hostOf('http://example.com')).toBe('example.com');
  });

  it('refuses addresses that are not http(s), carry credentials, or have no host', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,x',
      'file:///etc/passwd',
      'mailto:user@example.com',
      'ftp://files.example.com/x',
      'https://user:pw@example.com/x',
      'https://user@example.com/j/1',
      'not a url',
      '',
      '   ',
      null,
      undefined,
    ]) {
      expect(hostOf(url)).toBeNull();
    }
  });

  it('refuses a host longer than a DNS name (253 chars) and a lone surrogate', () => {
    expect(hostOf(`https://${Array.from({ length: 5 }, () => 'a'.repeat(60)).join('.')}.example.com/`)).toBeNull();
    expect(hostOf('https://meet.google.com/\ud800')).toBeNull();
  });

  it('never returns more than 100 characters', () => {
    const host = `${'a'.repeat(60)}.${'b'.repeat(60)}.example.com`;
    expect(hostOf(`https://${host}/`)?.length).toBe(100);
  });
});

describe('openCapture (#11304)', () => {
  it('adds defense-in-depth user_id scoping on non-desktop calendar_agenda lookups for user actors', async () => {
    const h = harness({ agendaLookup: { id: EVENT_A, join_url: 'https://meet.google.com/abc-defg-hij' } }, member());
    const kind = await openCapture(h.ctx as unknown as CommandContext, MEETING_ID, { agendaId: EVENT_A });
    expect(kind).toBe('app');
    const lookup = h.queries.find((q) => q.sql.includes('FROM ludy_meetings.calendar_agenda'));
    expect(lookup?.sql).toContain('AND user_id =');
    expect(lookup?.parameters).toContain(RECORDER_ID);
  });

  it('rejects corrupt zero-length near events during desktop openCapture confirmation', async () => {
    const h = harness(
      {
        agendaRows: [
          {
            id: EVENT_A,
            title: 'Zero length',
            starts_at: new Date('2026-12-20T08:05:00Z'),
            ends_at: new Date('2026-12-20T08:05:00Z'),
            join_url: 'https://meet.google.com/abc-defg-hij',
          },
        ],
      },
      viaToken('desktop'),
    );
    expect(await codeOf(openCapture(h.ctx as unknown as CommandContext, MEETING_ID, { agendaId: EVENT_A }))).toBe('CAPTURE_EVENT_NOT_NEAR');
  });
});

describe('meetings.capture.suggest (#11304)', () => {
  const row = (id: string, starts: unknown, ends: unknown, title: unknown = 'Họp', join: string | null = 'https://meet.google.com/abc-defg-hij') => ({
    id,
    title,
    starts_at: starts,
    ends_at: ends,
    join_url: join,
  });

  it('reads the clock from ctx.now, bounds LIMIT, and excludes zero or negative length events in SQL', async () => {
    const h = harness({ agendaRows: [row(EVENT_A, new Date('2026-12-20T08:05:00Z'), new Date('2026-12-20T09:00:00Z'))] }, member());
    const out = await suggest(h.ctx);
    expect(out.suggestedId).toBe(EVENT_A);
    const near = h.queries.find((q) => q.sql.includes('calendar_agenda a'));
    expect(near?.sql).toContain('a.ends_at > a.starts_at');
    expect(near?.sql).toContain('a.all_day = false');
    expect(near?.sql).toContain("a.rsvp_status <> 'declined'");
    expect(near?.parameters).toContain(NOW);
    expect(near?.parameters).toContain(AGENDA_NEXT_MAX);
  });

  it('skips corrupt, zero-duration, and negative-duration rows, accepts text timestamps, and scrubs titles and hosts', async () => {
    const h = harness(
      {
        agendaRows: [
          row(EVENT_A, 'garbage', new Date('2026-12-20T09:00:00Z')),
          row(EVENT_B, '2026-12-20T08:20:00Z', '2026-12-20T09:00:00Z', 'Gặp\u202e khách\u0007', 'javascript:alert(1)'),
          row(EVENT_C, new Date('2026-12-20T09:00:00Z'), new Date('2026-12-20T09:00:00Z')),
          row(EVENT_D, new Date('2026-12-20T09:10:00Z'), new Date('2026-12-20T09:00:00Z')),
        ],
      },
      member(),
    );
    const out = await suggest(h.ctx);
    expect(out.events).toEqual([{ id: EVENT_B, title: 'Gặp khách', startsAt: '2026-12-20T08:20:00.000Z', endsAt: '2026-12-20T09:00:00.000Z', joinHost: null }]);
    expect(out.suggestedId).toBeNull();
  });

  it('refuses a browser extension token', async () => {
    expect(await codeOf(suggest(harness({}, viaToken('extension')).ctx))).toBe('FORBIDDEN');
  });
});

describe('endCapture & meetings.capture.heartbeat (#11304)', () => {
  const own: MeetingRow = { recorder_user_id: RECORDER_ID, extension_token_id: null, text_day: null };

  it('endCapture returns true only when a capture row was updated', async () => {
    const ended = harness({ endedRows: 1 }, member());
    expect(await endCapture(ended.ctx as unknown as CommandContext, MEETING_ID, 'stopped')).toBe(true);
    const noop = harness({ endedRows: 0 }, member());
    expect(await endCapture(noop.ctx as unknown as CommandContext, MEETING_ID, 'stopped')).toBe(false);
  });

  it('audits ended: true only when a capture row was actually ended', async () => {
    const live = harness({ meeting: own, endedRows: 1 }, member());
    expect(await heartbeat(live.ctx, true)).toEqual({ open: false });
    expect(live.audits).toEqual([{ meetingId: MEETING_ID, ended: true }]);
    const none = harness({ meeting: own, endedRows: 0 }, member());
    expect(await heartbeat(none.ctx, true)).toEqual({ open: false });
    expect(none.audits).toEqual([{ meetingId: MEETING_ID, ended: false }]);
  });

  it('keeps the recorder, token, and retention fences under global lock ordering', async () => {
    const expired = { ...own, text_day: '2026-12-20' };
    expect(await codeOf(heartbeat(harness({ meeting: expired }, member()).ctx))).toBe('MEETING_NOT_FOUND');
    expect(await codeOf(heartbeat(harness({ meeting: expired }, member()).ctx, true))).toBe('MEETING_NOT_FOUND');
    expect(await codeOf(heartbeat(harness({ meeting: null }, member()).ctx))).toBe('MEETING_NOT_FOUND');
    expect(await codeOf(heartbeat(harness({ meeting: own }, member(OTHER_USER_ID)).ctx))).toBe('FORBIDDEN');
    expect(await codeOf(heartbeat(harness({ meeting: { ...own, extension_token_id: 'x' } }, viaToken('extension')).ctx))).toBe('MEETING_NOT_FOUND');
  });
});

describe('meetings.capture.detach_event (#11304)', () => {
  const own: MeetingRow = { recorder_user_id: RECORDER_ID, extension_token_id: TOKEN_ID, text_day: null };

  it('refuses a browser extension token with 403 FORBIDDEN before any DB read or lock', async () => {
    const h = harness({ meeting: own, detachDone: true }, viaToken('extension'));
    expect(await codeOf(detach(h.ctx))).toBe('FORBIDDEN');
    expect(h.queries).toHaveLength(0);
  });

  it('lets the desktop token that created the capture detach under global lock ordering', async () => {
    const h = harness({ meeting: own, detachDone: true }, viaToken('desktop'));
    expect(await detach(h.ctx)).toEqual({ meetingId: MEETING_ID, detached: true });
    const advIdx = h.queries.findIndex((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
    const lockIdx = h.queries.findIndex((q) => q.sql.toLowerCase().includes('for no key update'));
    const detachIdx = h.queries.findIndex((q) => q.sql.toLowerCase().includes('capture_detach'));
    expect(advIdx).toBeGreaterThan(0);
    expect(advIdx).toBeLessThan(lockIdx);
    expect(lockIdx).toBeLessThan(detachIdx);
    expect(h.audits).toEqual([{ meetingId: MEETING_ID, detached: true }]);
  });

  it('answers a meeting past text retention as not found', async () => {
    expect(await codeOf(detach(harness({ meeting: { ...own, text_day: '2026-12-01' } }, member()).ctx))).toBe('MEETING_NOT_FOUND');
  });
});
