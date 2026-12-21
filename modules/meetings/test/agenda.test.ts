// SPDX-License-Identifier: AGPL-3.0-only
// Hardened unit tests for calendar agenda queries and commands (#10795):
//   - Local bounded clockNow(ctx) on Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }
//   - Deterministic ctx.now propagation across agendaList (today & upcoming), upcomingAgenda, agendaNext, agendaPrep, agendaSuggest, agendaLink, and agendaAttendeeHashes
//   - agendaLink meeting -> calendar_agenda lock ordering (FOR NO KEY UPDATE before FOR UPDATE OF a), expiry refusal, and wrapped 23505 handling
//   - agendaSuggest expiry refusal and deterministic ORDER BY a.starts_at, a.id on linked-event lookup
//   - agendaPrep deterministic ORDER BY meeting_id, updated_at DESC, id DESC + LIMIT on meeting_result, and crash-proof task_due date parsing
//   - hostOf strict HTTP(S)-only scheme filtering and trailing-dot stripping
//   - dedupeCachedEvents Vietnamese NFD/NFC normalization, trim, and non-finite starts_at non-collision
//   - agendaAttendeeHashes single ludy_meetings.meeting query with ctx.now retention and { found: false } preservation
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
  AGENDA_PREP_RESULTS_SCAN_MAX,
  agendaAttendeeHashes,
  agendaLink,
  agendaList,
  agendaNext,
  agendaPrep,
  agendaSuggest,
  clockNow,
  dedupeCachedEvents,
  formatTaskDueDay,
  hostOf,
  upcomingAgenda,
} from '../src/agenda.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const MEETING_ID_2 = '00000000-0000-7000-8000-000000000202';
const AGENDA_ID = '00000000-0000-7000-8000-000000000301';
const AGENDA_ID_2 = '00000000-0000-7000-8000-000000000302';
const SERIES_ID = '00000000-0000-7000-8000-000000000401';
const TASK_ID = '00000000-0000-7000-8000-000000000501';
const CONN_ID = '00000000-0000-7000-8000-000000000601';

interface MockAgendaRow {
  id: string;
  external_id: string;
  title: string;
  starts_at: Date;
  ends_at: Date;
  time_zone: string;
  join_url: string | null;
  invitee_count: number;
  meeting_id: string | null;
  series_id: string | null;
  attendee_email_hashes?: string[];
}

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  started_at?: Date | null;
  ended_at?: Date | null;
  length_seconds?: number | null;
  text_day: string | null;
}

interface MockPrevMeetingRow {
  id: string;
  series_id: string;
  title: string;
  at: Date;
}

interface MockResultRow {
  meeting_id: string;
  decisions: unknown;
}

interface MockActionRow {
  meeting_id: string;
  title: string;
  when_parsed: string | null;
  task_id: string | null;
  task_due: Date | string | null;
}

interface MockDbState {
  hasCalendar?: boolean;
  agendaRows?: MockAgendaRow[];
  linkedAgendaRows?: MockAgendaRow[];
  meeting?: MockMeetingRow | null;
  prevMeetings?: MockPrevMeetingRow[];
  resultRows?: MockResultRow[];
  actionRows?: MockActionRow[];
  updateAgendaError?: unknown;
  meetingLinks?: Array<{ calendar_event_id?: string | null; party_id?: string | null; deal_id?: string | null }>;
}

const makeAgendaRow = (over: Partial<MockAgendaRow> = {}): MockAgendaRow => ({
  id: AGENDA_ID,
  external_id: 'evt-1',
  title: 'Họp giao ban',
  starts_at: new Date('2026-12-20T03:00:00.000Z'),
  ends_at: new Date('2026-12-20T04:00:00.000Z'),
  time_zone: 'Asia/Ho_Chi_Minh',
  join_url: 'https://meet.google.com/abc-defg-hij',
  invitee_count: 2,
  meeting_id: null,
  series_id: null,
  attendee_email_hashes: [],
  ...over,
});

function createHarness(
  initial: MockDbState,
  opts: {
    orgId?: string;
    userId?: string;
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Record<string, unknown>[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('from "ludy_kernel"."calendar_connection"')) {
          events.push('check_calendar');
          return { rows: (state.hasCalendar === false ? [] : [{ id: CONN_ID }]) as R[] };
        }

        if (lower.includes('update "ludy_meetings"."calendar_agenda"')) {
          events.push('update_agenda');
          if (state.updateAgendaError !== undefined) throw state.updateAgendaError;
          return { rows: [] as R[] };
        }

        if (lower.includes('update "ludy_meetings"."meeting"')) {
          events.push('update_meeting_series');
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"') && !lower.includes('meeting_result') && !lower.includes('meeting_link')) {
          if (lower.includes('for no key update')) events.push('lock_meeting_no_key_update');
          else if (lower.includes('for share')) events.push('lock_meeting_share');
          else if (lower.includes('for update')) events.push('lock_meeting_update');
          else events.push('read_meeting');
          return { rows: (state.meeting ? [state.meeting] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."calendar_agenda"')) {
          if (lower.includes('for update')) events.push('lock_agenda_update');
          else if (lower.includes('"a"."meeting_id" =')) events.push('read_linked_agenda');
          else events.push('read_agenda');
          const rows = lower.includes('"a"."meeting_id" =') && state.linkedAgendaRows !== undefined
            ? state.linkedAgendaRows
            : (state.agendaRows ?? []);
          return { rows: rows as R[] };
        }

        if (lower.includes('from ludy_meetings.meeting m')) {
          events.push('read_prev_meetings');
          return { rows: (state.prevMeetings ?? []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_result"')) {
          events.push('read_meeting_result');
          return { rows: (state.resultRows ?? []) as R[] };
        }

        if (lower.includes('from ludy_meetings.action_item i')) {
          events.push('read_action_items');
          return { rows: (state.actionRows ?? []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_link"')) {
          events.push('read_meeting_link');
          return { rows: (state.meetingLinks ?? []) as R[] };
        }

        return { rows: [] as R[] };
      } finally {
        inFlight -= 1;
      }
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

  const baseCtx = {
    trx: db as unknown as Transaction<Database>,
    orgId: opts.orgId ?? ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const },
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

  return { db, cmdCtx, queryCtx, queries, events, audits, getMaxConcurrent: () => maxConcurrent };
}

describe('agenda pure helpers (#10795)', () => {
  it('clockNow returns finite in-range ctx.now and falls back to wall-clock Date otherwise', () => {
    const h = createHarness({});
    const valid = new Date('2026-12-20T16:59:59.000Z');
    expect(clockNow({ trx: h.queryCtx.trx, orgId: ORG_ID, now: valid })).toBe(valid);

    const before = Date.now();
    const fromUndefined = clockNow({ trx: h.queryCtx.trx, orgId: ORG_ID, now: undefined });
    const fromInvalid = clockNow({ trx: h.queryCtx.trx, orgId: ORG_ID, now: new Date(Number.NaN) });
    const fromOverflow = clockNow({ trx: h.queryCtx.trx, orgId: ORG_ID, now: new Date('9999-12-31T17:00:00.000Z') });
    const fromAncient = clockNow({ trx: h.queryCtx.trx, orgId: ORG_ID, now: new Date('0000-12-31T23:59:59.000Z') });
    const after = Date.now();

    for (const candidate of [fromUndefined, fromInvalid, fromOverflow, fromAncient]) {
      expect(candidate.getTime()).toBeGreaterThanOrEqual(before - 50);
      expect(candidate.getTime()).toBeLessThanOrEqual(after + 50);
    }
  });

  it('hostOf allows only http(s), strips trailing dots, bounds to 100 chars, and returns null when empty or non-HTTP(S)', () => {
    expect(hostOf('https://meet.google.com/abc-defg-hij')).toBe('meet.google.com');
    expect(hostOf('http://zoom.us/j/12345?pwd=secret')).toBe('zoom.us');
    expect(hostOf('  HTTPS://Meet.Google.COM./abc  ')).toBe('meet.google.com');
    expect(hostOf('https://teams.microsoft.com.../l/meetup-join/x')).toBe('teams.microsoft.com');
    expect(hostOf('https://user:pass@us02web.zoom.us:443/j/99')).toBe('us02web.zoom.us');

    // Non-HTTP(S) schemes and empty/dot-only hosts fail closed.
    expect(hostOf(null)).toBeNull();
    expect(hostOf('')).toBeNull();
    expect(hostOf('   ')).toBeNull();
    expect(hostOf('not-a-url')).toBeNull();
    expect(hostOf('javascript:alert(1)')).toBeNull();
    expect(hostOf('javascript://meet.google.com/%0aalert(1)')).toBeNull();
    expect(hostOf('ftp://meet.google.com/room')).toBeNull();
    expect(hostOf('file:///etc/passwd')).toBeNull();
    expect(hostOf('file://localhost/etc/passwd')).toBeNull();
    expect(hostOf('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(hostOf('mailto:test@example.com')).toBeNull();
    expect(hostOf('https://./room')).toBeNull();
    expect(hostOf('https://.../room')).toBeNull();

    // Long host truncated cleanly at 100 chars with no trailing dot.
    const longHost = `${'a'.repeat(99)}.example.com`;
    const extracted = hostOf(`https://${longHost}/room`);
    expect(extracted).toBe('a'.repeat(99));
    expect((extracted ?? '').length).toBeLessThanOrEqual(100);
  });

  it('dedupeCachedEvents normalizes Vietnamese NFD/NFC external_id, trims whitespace, and never collides on non-finite starts_at', () => {
    const start = new Date('2026-12-20T02:00:00.000Z');
    const nfd = 'ho\u0323p-tua\u0302\u0300n-1';
    const nfc = 'họp-tuần-1';
    expect(nfd).not.toBe(nfc);
    expect(nfd.normalize('NFC')).toBe(nfc);

    const rows = [
      { id: 'unlinked-nfd', external_id: `  ${nfd}  `, starts_at: start, meeting_id: null },
      { id: 'other', external_id: 'evt-other', starts_at: start, meeting_id: null },
      { id: 'linked-nfc', external_id: nfc, starts_at: start, meeting_id: MEETING_ID },
    ];
    expect(dedupeCachedEvents(rows).map((r) => r.id)).toEqual(['linked-nfc', 'other']);

    // Invalid dates must never collide on NaN keys.
    const badDates = [
      { id: 'bad-1', external_id: 'same-id', starts_at: new Date(Number.NaN), meeting_id: null },
      { id: 'bad-2', external_id: 'same-id', starts_at: new Date('not-a-date'), meeting_id: MEETING_ID },
    ];
    expect(dedupeCachedEvents(badDates).map((r) => r.id)).toEqual(['bad-1', 'bad-2']);

    // Whitespace-only external_id must never collapse unrelated rows.
    const blankIds = [
      { id: 'blank-1', external_id: '   ', starts_at: start, meeting_id: null },
      { id: 'blank-2', external_id: '\t', starts_at: start, meeting_id: MEETING_ID },
    ];
    expect(dedupeCachedEvents(blankIds).map((r) => r.id)).toEqual(['blank-1', 'blank-2']);
  });

  it('formatTaskDueDay formats finite dates in Vietnam UTC+7 and degrades invalid/out-of-range dates to null', () => {
    expect(formatTaskDueDay(null)).toBeNull();
    expect(formatTaskDueDay(undefined)).toBeNull();
    expect(formatTaskDueDay('')).toBeNull();
    expect(formatTaskDueDay('not-a-date')).toBeNull();
    expect(formatTaskDueDay(new Date(Number.NaN))).toBeNull();
    expect(formatTaskDueDay('9999-12-31T17:00:00.000Z')).toBeNull();
    expect(formatTaskDueDay('2026-12-28T16:59:59.000Z')).toBe('2026-12-28');
    expect(formatTaskDueDay('2026-12-28T17:00:00.000Z')).toBe('2026-12-29');
    expect(formatTaskDueDay(new Date('2026-12-28T17:30:00.000Z'))).toBe('2026-12-29');
  });
});

describe('agenda ctx.now propagation and query hardening (#10795)', () => {
  it('forwards ctx.now from agendaList into todaysAgenda and upcomingAgenda (and supports direct upcomingAgenda now param)', async () => {
    // 2026-12-20T16:45:00Z = 2026-12-20 23:45:00+07:00 (Vietnam day 2026-12-20).
    const beforeVnMidnight = new Date('2026-12-20T16:45:00.000Z');
    const hToday = createHarness({ agendaRows: [] }, { now: beforeVnMidnight });
    await agendaList.handler(hToday.queryCtx, { range: 'today' });
    const todayQuery = hToday.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."calendar_agenda"'));
    expect(todayQuery).toBeDefined();
    // Vietnam day 2026-12-20 starts at 2026-12-19T17:00:00.000Z and ends at 2026-12-20T17:00:00.000Z.
    const todayDates = (todayQuery?.parameters ?? []).filter((p): p is Date => p instanceof Date).map((d) => d.toISOString());
    expect(todayDates).toContain('2026-12-19T17:00:00.000Z');
    expect(todayDates).toContain('2026-12-20T17:00:00.000Z');

    const hUpcoming = createHarness({ agendaRows: [] }, { now: beforeVnMidnight });
    await agendaList.handler(hUpcoming.queryCtx, { range: 'upcoming' });
    const upQuery = hUpcoming.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."calendar_agenda"'));
    const upDates = (upQuery?.parameters ?? []).filter((p): p is Date => p instanceof Date).map((d) => d.toISOString());
    expect(upDates).toContain('2026-12-20T16:45:00.000Z');
    expect(upDates).toContain('2026-12-27T16:45:00.000Z');

    // Direct call to upcomingAgenda with explicit now parameter.
    const directNow = new Date('2026-12-25T01:00:00.000Z');
    const hDirect = createHarness({ agendaRows: [] });
    await upcomingAgenda(hDirect.queryCtx.trx, ORG_ID, RECORDER_ID, directNow);
    const directQuery = hDirect.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."calendar_agenda"'));
    const directDates = (directQuery?.parameters ?? []).filter((p): p is Date => p instanceof Date).map((d) => d.toISOString());
    expect(directDates).toContain('2026-12-25T01:00:00.000Z');
    expect(directDates).toContain('2027-01-01T01:00:00.000Z');
  });

  it('uses ctx.now in agendaNext and fails closed on non-HTTP(S) joinUrl via hostOf', async () => {
    const fixedNow = new Date('2026-12-20T16:45:00.000Z');
    const h = createHarness(
      {
        agendaRows: [
          makeAgendaRow({
            id: AGENDA_ID,
            external_id: 'good-dot',
            starts_at: new Date('2026-12-20T17:00:00.000Z'),
            ends_at: new Date('2026-12-20T18:00:00.000Z'),
            join_url: 'https://meet.google.com./abc-defg-hij',
          }),
          makeAgendaRow({
            id: AGENDA_ID_2,
            external_id: 'bad-scheme',
            starts_at: new Date('2026-12-20T17:05:00.000Z'),
            ends_at: new Date('2026-12-20T18:05:00.000Z'),
            join_url: 'javascript://meet.google.com/%0aalert(1)',
          }),
        ],
      },
      { now: fixedNow },
    );

    const out = await agendaNext.handler(h.queryCtx, {});
    expect(out.enabled).toBe(true);
    expect(out.events.map((e) => ({ id: e.id, joinHost: e.joinHost }))).toEqual([
      { id: AGENDA_ID, joinHost: 'meet.google.com' },
      { id: AGENDA_ID_2, joinHost: null },
    ]);
    const agendaSql = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."calendar_agenda"'));
    const dateParams = (agendaSql?.parameters ?? []).filter((p): p is Date => p instanceof Date).map((d) => d.toISOString());
    expect(dateParams).toContain('2026-12-20T16:45:00.000Z');
    expect(dateParams).toContain('2026-12-20T17:15:00.000Z');
    expect(h.getMaxConcurrent()).toBe(1);
  });

  it('orders and bounds agendaPrep meeting_result reads, uses ctx.now, and degrades invalid task_due to null without throwing', async () => {
    // 2026-12-20T17:05:00Z = 2026-12-21 00:05:00+07:00 (Vietnam day 2026-12-21).
    const fixedNow = new Date('2026-12-20T17:05:00.000Z');
    const h = createHarness(
      {
        agendaRows: [
          makeAgendaRow({
            id: AGENDA_ID,
            starts_at: new Date('2026-12-20T17:20:00.000Z'),
            ends_at: new Date('2026-12-20T18:20:00.000Z'),
            series_id: SERIES_ID,
          }),
        ],
        prevMeetings: [
          {
            id: MEETING_ID,
            series_id: SERIES_ID,
            title: 'Họp tuần trước',
            at: new Date('2026-12-13T02:00:00.000Z'),
          },
        ],
        // Two rows in deterministic (meeting_id ASC, updated_at DESC, id DESC) order: newest decisions win.
        resultRows: [
          { meeting_id: MEETING_ID, decisions: ['Quyết định mới nhất 1', 'Quyết định mới nhất 2', 'Quyết định mới nhất 3'] },
          { meeting_id: MEETING_ID, decisions: ['Quyết định cũ không được chọn'] },
        ],
        actionRows: [
          {
            meeting_id: MEETING_ID,
            title: 'Công việc có hạn lỗi định dạng',
            when_parsed: '2026-12-22',
            task_id: TASK_ID,
            task_due: 'not-a-valid-timestamp',
          },
          {
            meeting_id: MEETING_ID,
            title: 'Công việc hợp lệ qua mốc 00:00 giờ Việt Nam',
            when_parsed: null,
            task_id: TASK_ID,
            task_due: '2026-12-28T17:30:00.000Z',
          },
        ],
      },
      { now: fixedNow },
    );

    const prep = await agendaPrep.handler(h.queryCtx, {});
    expect(prep.enabled).toBe(true);
    expect(prep.items).toHaveLength(1);
    expect(prep.items[0]?.decisions).toEqual(['Quyết định mới nhất 1', 'Quyết định mới nhất 2', 'Quyết định mới nhất 3']);
    expect(prep.items[0]?.openActions).toEqual([
      { title: 'Công việc có hạn lỗi định dạng', dueDate: null },
      { title: 'Công việc hợp lệ qua mốc 00:00 giờ Việt Nam', dueDate: '2026-12-29' },
    ]);

    // Verify ctx.now Vietnam date was passed to prevMeetings retention filter.
    const prevSql = h.queries.find((q) => q.sql.toLowerCase().includes('text_retention_date'));
    expect(prevSql).toBeDefined();
    expect(prevSql?.parameters).toContain('2026-12-21');

    // Verify deterministic ORDER BY and explicit LIMIT on meeting_result read.
    const resultSql = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_result"'));
    expect(resultSql).toBeDefined();
    expect(resultSql?.sql).toContain('order by "meeting_id", "updated_at" desc, "id" desc limit');
    expect(resultSql?.parameters).toContain(AGENDA_PREP_RESULTS_SCAN_MAX);
    expect(h.getMaxConcurrent()).toBe(1);
  });

  it('agendaLink locks ludy_meetings.meeting FOR NO KEY UPDATE before calendar_agenda FOR UPDATE OF a and refuses expired meetings', async () => {
    const fixedNow = new Date('2026-12-20T16:59:59.000Z'); // 2026-12-20 23:59:59+07:00
    const h = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        agendaRows: [makeAgendaRow({ id: AGENDA_ID, meeting_id: null, series_id: SERIES_ID })],
      },
      { now: fixedNow },
    );

    const out = await agendaLink.handler(h.cmdCtx, { agendaId: AGENDA_ID, meetingId: MEETING_ID });
    expect(out).toEqual({ agendaId: AGENDA_ID, meetingId: MEETING_ID });
    expect(h.events).toEqual(['lock_meeting_no_key_update', 'lock_agenda_update', 'update_agenda', 'update_meeting_series']);
    expect(h.audits).toEqual([{ agendaId: AGENDA_ID, meetingId: MEETING_ID }]);
    expect(h.getMaxConcurrent()).toBe(1);

    // At 2026-12-20T17:00:00Z = 2026-12-21 00:00:00+07:00, text_day '2026-12-21' is expired -> 404 before locking agenda.
    const atExpiry = new Date('2026-12-20T17:00:00.000Z');
    const hExp = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        agendaRows: [makeAgendaRow({ id: AGENDA_ID, meeting_id: null })],
      },
      { now: atExpiry },
    );
    await expect(agendaLink.handler(hExp.cmdCtx, { agendaId: AGENDA_ID, meetingId: MEETING_ID })).rejects.toThrow(DomainError);
    await expect(agendaLink.handler(hExp.cmdCtx, { agendaId: AGENDA_ID, meetingId: MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hExp.events).not.toContain('lock_agenda_update');

    // Unlink (meetingId: null) skips locking meeting and locks only calendar_agenda.
    const hUnlink = createHarness({
      agendaRows: [makeAgendaRow({ id: AGENDA_ID, meeting_id: MEETING_ID })],
    });
    expect(await agendaLink.handler(hUnlink.cmdCtx, { agendaId: AGENDA_ID, meetingId: null })).toEqual({
      agendaId: AGENDA_ID,
      meetingId: null,
    });
    expect(hUnlink.events).toEqual(['lock_agenda_update', 'update_agenda']);

    // Wrapped 23505 unique violation translates cleanly to 409 AGENDA_MEETING_LINKED.
    const hConflict = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null },
      agendaRows: [makeAgendaRow({ id: AGENDA_ID, meeting_id: null })],
      updateAgendaError: new Error('wrapper', { cause: { code: '23505' } }),
    });
    await expect(agendaLink.handler(hConflict.cmdCtx, { agendaId: AGENDA_ID, meetingId: MEETING_ID })).rejects.toMatchObject({
      code: 'AGENDA_MEETING_LINKED',
      status: 409,
    });

    // Non-recorder fails closed with 404 MEETING_NOT_FOUND before locking calendar_agenda.
    const hOther = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: OTHER_USER_ID, text_day: null },
        agendaRows: [makeAgendaRow({ id: AGENDA_ID, meeting_id: null })],
      },
      { userId: RECORDER_ID },
    );
    await expect(agendaLink.handler(hOther.cmdCtx, { agendaId: AGENDA_ID, meetingId: MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hOther.events).toEqual(['lock_meeting_no_key_update']);
  });

  it('agendaSuggest rejects expired meetings with ctx.now and orders linked-event lookup deterministically', async () => {
    const atExpiry = new Date('2026-12-20T17:00:00.000Z'); // 2026-12-21 00:00:00+07:00
    const hExp = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          started_at: new Date('2026-12-20T03:00:00.000Z'),
          ended_at: new Date('2026-12-20T04:00:00.000Z'),
          length_seconds: 3600,
          text_day: '2026-12-21',
        },
      },
      { now: atExpiry },
    );
    await expect(agendaSuggest.handler(hExp.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });

    const beforeExpiry = new Date('2026-12-20T16:59:59.000Z');
    const hOk = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          started_at: new Date('2026-12-20T03:00:00.000Z'),
          ended_at: new Date('2026-12-20T04:00:00.000Z'),
          length_seconds: 3600,
          text_day: '2026-12-21',
        },
        linkedAgendaRows: [makeAgendaRow({ id: AGENDA_ID, meeting_id: MEETING_ID })],
      },
      { now: beforeExpiry },
    );
    const out = await agendaSuggest.handler(hOk.queryCtx, { meetingId: MEETING_ID });
    expect(out.linked?.id).toBe(AGENDA_ID);
    const linkedSql = hOk.queries.find((q) => q.sql.toLowerCase().includes('"a"."meeting_id" ='));
    expect(linkedSql?.sql.toLowerCase()).toContain('order by "a"."starts_at", "a"."id"');
    expect(hOk.getMaxConcurrent()).toBe(1);
  });

  it('agendaAttendeeHashes performs a single ludy_meetings.meeting query, respects ctx.now expiry, and preserves { found: false }', async () => {
    // Missing/unreadable meeting -> { found: false } with 1 meeting query.
    const hMissing = createHarness({ meeting: null });
    expect(await agendaAttendeeHashes.handler(hMissing.queryCtx, { targetKind: 'meeting', targetId: MEETING_ID })).toEqual({
      found: false,
      linkedMeetingId: null,
      hashes: [],
      calendarEventIds: [],
      linkedPartyIds: [],
      linkedDealIds: [],
    });
    expect(hMissing.events).toEqual(['read_meeting']);

    // Expired meeting at ctx.now Vietnam cutoff -> 404 MEETING_NOT_FOUND with 1 meeting query.
    const hExpired = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' } },
      { now: new Date('2026-12-20T17:00:00.000Z') },
    );
    await expect(agendaAttendeeHashes.handler(hExpired.queryCtx, { targetKind: 'meeting', targetId: MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hExpired.events).toEqual(['read_meeting']);

    // Readable non-expired meeting -> 1 meeting query (no redundant openMeeting read).
    const hash = 'a'.repeat(64);
    const hOk = createHarness(
      {
        meeting: { id: MEETING_ID_2, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        linkedAgendaRows: [makeAgendaRow({ id: AGENDA_ID, meeting_id: MEETING_ID_2, attendee_email_hashes: [hash] })],
        meetingLinks: [],
      },
      { now: new Date('2026-12-20T16:59:59.000Z') },
    );
    const res = await agendaAttendeeHashes.handler(hOk.queryCtx, { targetKind: 'meeting', targetId: MEETING_ID_2 });
    expect(res).toEqual({
      found: true,
      linkedMeetingId: MEETING_ID_2,
      hashes: [hash],
      calendarEventIds: [],
      linkedPartyIds: [],
      linkedDealIds: [],
    });
    expect(hOk.events.filter((e) => e === 'read_meeting')).toHaveLength(1);
    expect(hOk.getMaxConcurrent()).toBe(1);
  });
});
