// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/capture.ts (#11304):
//   1. captureHostOf: http(s) only, no credentials, trailing dots, length bound
//   2. clockNow / captureIsoTime / captureEventTitle pure helpers
//   3. meetings.capture.suggest: deterministic clock, corrupt rows skipped, titles scrubbed, zero-length events excluded in SQL
//   4. meetings.capture.heartbeat / detach_event: row lock, retention refusal, browser-extension refusal, accurate `ended` audit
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
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  captureEventTitle,
  captureHostOf,
  captureIsoTime,
  clockNow,
  meetingCaptureDetachEvent,
  meetingCaptureHeartbeat,
  meetingCaptureSuggest,
} from '../src/capture.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const TOKEN_ID = '00000000-0000-7000-8000-000000000301';
const EVENT_A = '00000000-0000-7000-8000-000000000401';
const EVENT_B = '00000000-0000-7000-8000-000000000402';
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
      if (lower.includes('from "ludy_meetings"."meeting"')) {
        return { rows: (state.meeting ? [state.meeting] : []) as R[] };
      }
      if (lower.includes('update ludy_meetings.capture_session')) {
        return { rows: [] as R[], numAffectedRows: BigInt(state.endedRows ?? 0) };
      }
      if (lower.includes('capture_beat')) return { rows: [{ open: state.beatOpen === true }] as R[] };
      if (lower.includes('capture_detach')) return { rows: [{ done: state.detachDone === true }] as R[] };
      if (lower.includes('as connected')) return { rows: [{ connected: state.connected !== false }] as R[] };
      if (lower.includes('from ludy_meetings.calendar_agenda a')) return { rows: (state.agendaRows ?? []) as R[] };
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

describe('captureHostOf', () => {
  it('returns the lowercase host of Meet, Zoom and Teams addresses', () => {
    expect(captureHostOf('https://MEET.google.com/abc-defg-hij')).toBe('meet.google.com');
    expect(captureHostOf('https://us02web.zoom.us/j/123?pwd=x')).toBe('us02web.zoom.us');
    expect(captureHostOf('https://teams.microsoft.com./l/meetup-join/x')).toBe('teams.microsoft.com');
    expect(captureHostOf('http://example.vn')).toBe('example.vn');
  });

  it('refuses addresses that are not http(s), carry credentials, or have no host', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'mailto:a@b.vn', 'ftp://host/x', 'https://user:pw@meet.google.com/x', 'https://u@zoom.us/j/1', 'not a url', '', '   ', null, undefined]) {
      expect(captureHostOf(url)).toBeNull();
    }
  });

  it('refuses a host longer than a DNS name and a lone surrogate', () => {
    expect(captureHostOf(`https://${Array.from({ length: 5 }, () => 'a'.repeat(60)).join('.')}.vn/`)).toBeNull();
    expect(captureHostOf('https://meet.google.com/\ud800')).toBeNull();
  });

  it('never returns more than 100 characters', () => {
    const host = `${'a'.repeat(60)}.${'b'.repeat(60)}.vn`;
    expect(captureHostOf(`https://${host}/`)?.length).toBe(100);
  });
});

describe('pure helpers', () => {
  it('clockNow uses a valid ctx.now and falls back to the wall clock otherwise', () => {
    const base = { trx: {} as QueryContext['trx'], orgId: ORG_ID };
    expect(clockNow({ ...base, now: NOW })).toBe(NOW);
    const before = Date.now();
    expect(clockNow({ ...base, now: new Date('nope') }).getTime()).toBeGreaterThanOrEqual(before);
    expect(clockNow(base).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('captureIsoTime handles Date, text and invalid values without throwing', () => {
    expect(captureIsoTime(NOW)).toBe(NOW.toISOString());
    expect(captureIsoTime('2026-12-20T08:00:00+07:00')).toBe('2026-12-20T01:00:00.000Z');
    expect(captureIsoTime('garbage')).toBeNull();
    expect(captureIsoTime(new Date(Number.NaN))).toBeNull();
    expect(captureIsoTime(null)).toBeNull();
  });

  it('captureEventTitle scrubs control, bidi and zero-width characters and NFC-normalizes', () => {
    expect(captureEventTitle('Ho\u0323p\u202e giao\u200b ban\n\ttuần\u0000')).toBe('Họp giao ban tuần');
    expect(captureEventTitle('a\ud800b')).toBe('ab');
    expect(Array.from(captureEventTitle('ệ'.repeat(300))).length).toBe(200);
    expect(captureEventTitle(42)).toBe('');
  });
});

describe('meetings.capture.suggest', () => {
  const row = (id: string, starts: unknown, ends: unknown, title: unknown = 'Họp', join: string | null = 'https://meet.google.com/abc-defg-hij') => ({
    id,
    title,
    starts_at: starts,
    ends_at: ends,
    join_url: join,
  });

  it('reads the clock from ctx.now and excludes zero or negative length events in SQL', async () => {
    const h = harness({ agendaRows: [row(EVENT_A, new Date('2026-12-20T08:05:00Z'), new Date('2026-12-20T09:00:00Z'))] }, member());
    const out = await suggest(h.ctx);
    expect(out.suggestedId).toBe(EVENT_A);
    const near = h.queries.find((q) => q.sql.includes('calendar_agenda a'));
    expect(near?.sql).toContain('a.ends_at > a.starts_at');
    expect(near?.parameters).toContain(NOW);
  });

  it('skips corrupt rows, accepts text timestamps, and scrubs titles and hosts', async () => {
    const h = harness(
      {
        agendaRows: [
          row(EVENT_A, 'garbage', new Date('2026-12-20T09:00:00Z')),
          row(EVENT_B, '2026-12-20T08:20:00Z', '2026-12-20T09:00:00Z', 'Gặp\u202e khách\u0007', 'javascript:alert(1)'),
          row('00000000-0000-7000-8000-000000000403', new Date('2026-12-20T09:00:00Z'), new Date('2026-12-20T09:00:00Z')),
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

describe('meetings.capture.heartbeat', () => {
  const own: MeetingRow = { recorder_user_id: RECORDER_ID, extension_token_id: null, text_day: null };

  it('locks the meeting row before beating', async () => {
    const h = harness({ meeting: own, beatOpen: true }, member());
    expect(await heartbeat(h.ctx)).toEqual({ open: true });
    const read = h.queries.find((q) => q.sql.includes('"ludy_meetings"."meeting"'));
    expect(read?.sql.toLowerCase()).toContain('for update');
    expect(h.audits).toEqual([{ meetingId: MEETING_ID, open: true }]);
  });

  it('audits ended: true only when a capture row was actually ended', async () => {
    const live = harness({ meeting: own, endedRows: 1 }, member());
    expect(await heartbeat(live.ctx, true)).toEqual({ open: false });
    expect(live.audits).toEqual([{ meetingId: MEETING_ID, ended: true }]);
    const none = harness({ meeting: own, endedRows: 0 }, member());
    await heartbeat(none.ctx, true);
    expect(none.audits).toEqual([{ meetingId: MEETING_ID, ended: false }]);
  });

  it('answers a meeting past text retention as not found, using ctx.now', async () => {
    const expired = { ...own, text_day: '2026-12-20' };
    expect(await codeOf(heartbeat(harness({ meeting: expired }, member()).ctx))).toBe('MEETING_NOT_FOUND');
    // The day before the retention date (Vietnam time) the meeting is still reachable.
    expect(await heartbeat(harness({ meeting: expired, beatOpen: true }, member(), new Date('2026-12-19T10:00:00Z')).ctx)).toEqual({ open: true });
    // The recorder's end is still taken past retention, so the capture closes at once instead of lingering as lost.
    const ending = harness({ meeting: expired, endedRows: 1 }, member());
    expect(await heartbeat(ending.ctx, true)).toEqual({ open: false });
    expect(ending.audits).toEqual([{ meetingId: MEETING_ID, ended: true }]);
  });

  it('keeps the recorder and token fences', async () => {
    expect(await codeOf(heartbeat(harness({ meeting: null }, member()).ctx))).toBe('MEETING_NOT_FOUND');
    expect(await codeOf(heartbeat(harness({ meeting: own }, member(OTHER_USER_ID)).ctx))).toBe('FORBIDDEN');
    expect(await codeOf(heartbeat(harness({ meeting: { ...own, extension_token_id: 'x' } }, viaToken('extension')).ctx))).toBe('MEETING_NOT_FOUND');
  });
});

describe('meetings.capture.detach_event', () => {
  const own: MeetingRow = { recorder_user_id: RECORDER_ID, extension_token_id: TOKEN_ID, text_day: null };

  it('refuses a browser extension token before reading the meeting', async () => {
    const h = harness({ meeting: own, detachDone: true }, viaToken('extension'));
    expect(await codeOf(detach(h.ctx))).toBe('FORBIDDEN');
    expect(h.queries).toHaveLength(0);
  });

  it('lets the desktop token that created the capture detach, under a row lock', async () => {
    const h = harness({ meeting: own, detachDone: true }, viaToken('desktop'));
    expect(await detach(h.ctx)).toEqual({ meetingId: MEETING_ID, detached: true });
    expect(h.queries[0]?.sql.toLowerCase()).toContain('for update');
    expect(h.audits).toEqual([{ meetingId: MEETING_ID, detached: true }]);
  });

  it('answers a meeting past text retention as not found', async () => {
    expect(await codeOf(detach(harness({ meeting: { ...own, text_day: '2026-12-01' } }, member()).ctx))).toBe('MEETING_NOT_FOUND');
  });
});
