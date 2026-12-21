// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hardened morning briefing module (#11150):
//   - Graceful CRM degradation across crm.deal.get, crm.stage.list, and crm.deal.list on MODULE_OFF, FORBIDDEN, NOT_FOUND, DEAL_NOT_FOUND, and not_installed
//   - Deterministic ctx.now clocks for morningSet updated_at, todayVn retention cutoffs, and morning_brief_lines.expires_at filtering
//   - Bounded DB reads (.limit) on all fan-out queries and bounded JSONB decisions/lines iteration, strictly sequential on ctx.trx
//   - Unicode/BiDi/surrogate-safe orgName formatting compatible with zMorningCountMail / zMorningBriefingMail
//   - Pure decimal string normalization for deal amounts (-0, -0.00, +0, 0.00, whitespace-padded, malformed) without JS Number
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
import {
  MORNING_BRIEFING_CAPS,
  SIGNAL_PARTIAL_VIEW_CODE,
  zDealAmount,
  zMorningBriefingMail,
  zMorningCountMail,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  MORNING_BRIEFING_READ_LIMITS,
  clampText,
  clockNow,
  formatOrgName,
  morningCommands,
  morningMailContent,
  morningQueries,
  morningSet,
  normalizeDealAmount,
} from '../src/morning.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const RECORDER_ID = '00000000-0000-7000-8000-000000000102';
const CONN_ID = '00000000-0000-7000-8000-000000000201';
const AGENDA_1 = '00000000-0000-7000-8000-000000000301';
const AGENDA_2 = '00000000-0000-7000-8000-000000000302';
const MEETING_1 = '00000000-0000-7000-8000-000000000401';
const MEETING_2 = '00000000-0000-7000-8000-000000000402';
const PREV_MEETING_1 = '00000000-0000-7000-8000-000000000411';
const SERIES_1 = '00000000-0000-7000-8000-000000000501';
const PARTY_1 = '00000000-0000-7000-8000-000000000601';
const PARTY_2 = '00000000-0000-7000-8000-000000000602';
const DEAL_1 = '00000000-0000-7000-8000-000000000701';
const DEAL_2 = '00000000-0000-7000-8000-000000000702';
const DEAL_3 = '00000000-0000-7000-8000-000000000703';
const DEAL_4 = '00000000-0000-7000-8000-000000000704';
const DEAL_5 = '00000000-0000-7000-8000-000000000705';
const STAGE_OPEN = '00000000-0000-7000-8000-000000000801';
const ACTION_1 = '00000000-0000-7000-8000-000000000901';

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

interface MockAgendaRow {
  id: string;
  external_id: string;
  title: string;
  starts_at: Date;
  ends_at: Date;
  time_zone: string;
  invitee_count: number;
  meeting_id: string | null;
  series_id: string | null;
}

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  series_id: string | null;
  text_day: string | null;
  at: Date;
}

interface MockLinkRow {
  meeting_id: string;
  party_id: string | null;
  deal_id: string | null;
}

interface MockReaderRow {
  meeting_id: string;
  user_id: string;
}

interface MockDirRow {
  user_id: string;
  display_name: string | null;
}

interface MockResultRow {
  meeting_id: string;
  decisions: unknown;
}

interface MockActionItemRow {
  id: string;
  meeting_id: string;
  title: string;
}

interface MockFlagRow {
  action_item_id: string;
  is_open: boolean;
  is_overdue: boolean;
  is_mine: boolean;
  due_on: string | null;
}

interface MockVyRow {
  meeting_id: string;
  lines: unknown;
  expires_at?: Date;
}

interface MockDbState {
  memberExists?: boolean;
  servedZones?: string[];
  window?: { window_from: Date; window_to: Date; today: string; vy_lines: boolean } | null;
  connectionIds?: string[];
  agendaRows?: MockAgendaRow[];
  meetingRows?: MockMeetingRow[];
  previousRows?: Array<{ agenda_id: string; previous_meeting_id: string }>;
  readerRows?: MockReaderRow[];
  dirRows?: MockDirRow[];
  resultRows?: MockResultRow[];
  actionItemRows?: MockActionItemRow[];
  flagRows?: MockFlagRow[];
  linkRows?: MockLinkRow[];
  vyRows?: MockVyRow[];
}

type CrmQueryMock = (name: string, input: unknown) => Promise<Lookup<unknown>>;

function extractLimits(compiled: CompiledQuery): number[] {
  const limits: number[] = [];
  for (const match of compiled.sql.matchAll(/\blimit\s+\$(\d+)/gi)) {
    const idx = Number(match[1]) - 1;
    const value = compiled.parameters[idx];
    if (typeof value === 'number') limits.push(value);
  }
  return limits;
}

function extractLimit(compiled: CompiledQuery): number | null {
  return extractLimits(compiled)[0] ?? null;
}

function extractUuidArrayParam(compiled: CompiledQuery): string[] | null {
  const param = compiled.parameters.find(
    (p): p is string[] => Array.isArray(p) && p.every((item) => typeof item === 'string'),
  );
  return param ?? null;
}

function createHarness(
  initial: MockDbState = {},
  opts: {
    now?: Date | undefined;
    omitNow?: boolean;
    crmQuery?: CrmQueryMock;
    memberBriefing?: boolean;
  } = {},
) {
  const state: MockDbState = {
    memberExists: true,
    servedZones: ['Asia/Ho_Chi_Minh'],
    window: {
      window_from: new Date('2026-12-20T17:00:00.000Z'),
      window_to: new Date('2026-12-21T17:00:00.000Z'),
      today: '2026-12-21',
      vy_lines: true,
    },
    connectionIds: [CONN_ID],
    agendaRows: [
      {
        id: AGENDA_1,
        external_id: 'ext-1',
        title: 'Họp giao ban sáng',
        starts_at: new Date('2026-12-21T02:00:00.000Z'),
        ends_at: new Date('2026-12-21T02:30:00.000Z'),
        time_zone: 'Asia/Ho_Chi_Minh',
        invitee_count: 3,
        meeting_id: MEETING_1,
        series_id: SERIES_1,
      },
    ],
    meetingRows: [
      {
        id: MEETING_1,
        recorder_user_id: RECORDER_ID,
        series_id: SERIES_1,
        text_day: '2026-12-31',
        at: new Date('2026-12-21T02:00:00.000Z'),
      },
    ],
    previousRows: [{ agenda_id: AGENDA_1, previous_meeting_id: PREV_MEETING_1 }],
    readerRows: [{ meeting_id: MEETING_1, user_id: USER_ID }],
    dirRows: [
      { user_id: RECORDER_ID, display_name: 'Nguyễn Văn A' },
      { user_id: USER_ID, display_name: 'Trần Thị B' },
    ],
    resultRows: [{ meeting_id: PREV_MEETING_1, decisions: ['Chốt báo giá quý 4'] }],
    actionItemRows: [{ id: ACTION_1, meeting_id: PREV_MEETING_1, title: 'Gửi hợp đồng cho khách' }],
    flagRows: [{ action_item_id: ACTION_1, is_open: true, is_overdue: false, is_mine: true, due_on: '2026-12-21' }],
    linkRows: [{ meeting_id: MEETING_1, party_id: PARTY_1, deal_id: null }],
    vyRows: [
      {
        meeting_id: MEETING_1,
        lines: ['Chuẩn bị báo giá mới trước giờ họp.'],
        expires_at: new Date('2026-12-22T00:00:00.000Z'),
      },
    ],
    ...initial,
  };

  const queries: CompiledQuery[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('from "ludy_kernel"."tenant_member"')) {
          return { rows: (state.memberExists ? [{ user_id: USER_ID }] : []) as R[] };
        }
        if (lower.includes('pg_catalog.pg_timezone_names')) {
          return { rows: (state.servedZones ?? []).map((name) => ({ name })) as R[] };
        }
        if (lower.includes('insert into "ludy_meetings"."morning_notice"')) {
          return { rows: [] as R[] };
        }
        if (lower.includes('ludy_meetings.morning_briefing_window')) {
          return { rows: (state.window ? [state.window] : []) as R[] };
        }
        if (lower.includes('ludy_meetings.morning_briefing_active_connections')) {
          return { rows: (state.connectionIds ?? []).map((id) => ({ id })) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."calendar_agenda"')) {
          const lim = extractLimit(compiled);
          const rows = state.agendaRows ?? [];
          return { rows: (lim !== null ? rows.slice(0, lim) : rows) as R[] };
        }
        if (lower.includes('from ludy_meetings.meeting_reader') || lower.includes('from "ludy_meetings"."meeting_reader"')) {
          const limits = extractLimits(compiled);
          const countCap = limits.length >= 2 ? (limits[0] as number) : MORNING_BRIEFING_READ_LIMITS.readersCountCap;
          const perMeetingLimit = limits.length >= 2 ? (limits[1] as number) : (limits[0] ?? MORNING_BRIEFING_READ_LIMITS.readersPerMeeting);
          const requestedIds = extractUuidArrayParam(compiled);
          const allRows = state.readerRows ?? [];
          const meetingIds = requestedIds ?? [...new Set(allRows.map((r) => r.meeting_id))];
          const outRows: Array<{ meeting_id: string; user_id: string; total_readers: number }> = [];
          for (const mid of meetingIds) {
            const matching = allRows
              .filter((r) => r.meeting_id === mid)
              .sort((a, b) => (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0));
            const cappedTotal = Math.min(matching.length, countCap);
            for (const row of matching.slice(0, perMeetingLimit)) {
              outRows.push({ meeting_id: row.meeting_id, user_id: row.user_id, total_readers: cappedTotal });
            }
          }
          return { rows: outRows as R[] };
        }
        if (lower.includes('ludy_kernel.member_briefing_directory')) {
          return { rows: (state.dirRows ?? []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting_result"')) {
          const lim = extractLimit(compiled);
          const rows = state.resultRows ?? [];
          return { rows: (lim !== null ? rows.slice(0, lim) : rows) as R[] };
        }
        if (lower.includes('from ludy_meetings.action_item') || lower.includes('from "ludy_meetings"."action_item"')) {
          const perMeetingLimit = extractLimit(compiled);
          const requestedIds = extractUuidArrayParam(compiled);
          const allRows = state.actionItemRows ?? [];
          const meetingIds = requestedIds ?? [...new Set(allRows.map((r) => r.meeting_id))];
          const outRows: MockActionItemRow[] = [];
          for (const mid of meetingIds) {
            const matching = allRows.filter((r) => r.meeting_id === mid);
            outRows.push(...(perMeetingLimit !== null ? matching.slice(0, perMeetingLimit) : matching));
          }
          return { rows: outRows as R[] };
        }
        if (lower.includes('ludy_meetings.morning_briefing_task_flags')) {
          return { rows: (state.flagRows ?? []) as R[] };
        }
        if (lower.includes('from ludy_meetings.meeting_link') || lower.includes('from "ludy_meetings"."meeting_link"')) {
          const perMeetingLimit = extractLimit(compiled);
          const requestedIds = extractUuidArrayParam(compiled);
          const allRows = (state.linkRows ?? []).filter((r) => r.party_id !== null || r.deal_id !== null);
          const meetingIds = requestedIds ?? [...new Set(allRows.map((r) => r.meeting_id))];
          const outRows: MockLinkRow[] = [];
          for (const mid of meetingIds) {
            const matching = allRows.filter((r) => r.meeting_id === mid);
            outRows.push(...(perMeetingLimit !== null ? matching.slice(0, perMeetingLimit) : matching));
          }
          return { rows: outRows as R[] };
        }
        if (lower.includes('from ludy_meetings.morning_brief_lines') || lower.includes('from "ludy_meetings"."morning_brief_lines"')) {
          const perMeetingLimit = extractLimit(compiled);
          const requestedIds = extractUuidArrayParam(compiled);
          const gtMatch = /expires_at\s*>\s*\$(\d+)/i.exec(compiled.sql);
          const threshold = gtMatch?.[1] ? compiled.parameters[Number(gtMatch[1]) - 1] : undefined;
          let rows = state.vyRows ?? [];
          if (threshold instanceof Date) {
            rows = rows.filter((r) => r.expires_at === undefined || r.expires_at.getTime() > threshold.getTime());
          }
          const meetingIds = requestedIds ?? [...new Set(rows.map((r) => r.meeting_id))];
          const outRows: MockVyRow[] = [];
          for (const mid of meetingIds) {
            const matching = rows.filter((r) => r.meeting_id === mid);
            outRows.push(...(perMeetingLimit !== null ? matching.slice(0, perMeetingLimit) : matching));
          }
          return { rows: outRows as R[] };
        }
        if (lower.includes('from ludy_meetings.meeting m') && lower.includes('pg_catalog.unnest')) {
          return { rows: (state.previousRows ?? []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting"')) {
          const lim = extractLimit(compiled);
          const rows = state.meetingRows ?? [];
          return { rows: (lim !== null ? rows.slice(0, lim) : rows) as R[] };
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

  const defaultCrmQuery: CrmQueryMock = async (name) => {
    if (name === 'crm.stage.list') return { status: 'ok', value: [{ id: STAGE_OPEN, name: 'Báo giá' }] };
    if (name === 'crm.deal.get') return { status: 'ok', value: { partyId: PARTY_1 } };
    if (name === 'crm.deal.list') {
      return {
        status: 'ok',
        value: {
          items: [
            { id: DEAL_1, title: 'Hợp đồng A', amount: '15000000', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: '2026-12-30' },
          ],
        },
      };
    }
    return { status: 'not_installed', module: 'crm' };
  };

  const crmCalls: Array<{ name: string; input: unknown }> = [];
  const query = vi.fn(async (name: string, input: unknown): Promise<Lookup<unknown>> => {
    crmCalls.push({ name, input });
    return (opts.crmQuery ?? defaultCrmQuery)(name, input);
  });

  const audit = vi.fn((detail: Record<string, unknown>) => detail);

  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    trx: db as unknown as Transaction<Database>,
    query,
    audit,
    ...(opts.memberBriefing === false ? {} : { memberBriefing: { memberUserId: USER_ID } }),
    ...(opts.omitNow ? {} : { now: opts.now ?? new Date('2026-12-21T01:00:00.000Z') }),
  };

  return {
    state,
    queries,
    crmCalls,
    query,
    audit,
    getMaxInFlight: () => maxInFlight,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
  };
}

describe('meetings morning hardening (#11150)', () => {
  it('preserves exported command and query registrations', () => {
    expect(morningCommands.map((c) => c.name)).toEqual(['meetings.morning.set', 'meetings.morning.notice']);
    expect(morningQueries.map((q) => q.name)).toEqual(['meetings.morning.get', 'meetings.morning.mail_content']);
  });

  describe('1. graceful CRM error degradation in loadBriefingDeals', () => {
    it.each<readonly [string, () => Promise<Lookup<unknown>>]>([
      ['MODULE_OFF', async () => { throw new DomainError('MODULE_OFF', 403, 'CRM module is disabled'); }],
      ['FORBIDDEN', async () => { throw new DomainError('FORBIDDEN', 403, 'No CRM permission'); }],
      ['SIGNAL_PARTIAL_VIEW', async () => { throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Partial view'); }],
      ['NOT_FOUND', async () => { throw new DomainError('NOT_FOUND', 404, 'Not found'); }],
      ['DEAL_NOT_FOUND', async () => { throw new DomainError('DEAL_NOT_FOUND', 404, 'Deal not found'); }],
      ['not_installed', async () => ({ status: 'not_installed', module: 'crm' })],
    ])('degrades cleanly to empty deals when crm.deal.get fails with %s', async (_label, failGet) => {
      const h = createHarness(
        { linkRows: [{ meeting_id: MEETING_1, party_id: null, deal_id: DEAL_1 }] },
        {
          crmQuery: async (name) => {
            if (name === 'crm.deal.get') return await failGet();
            return { status: 'ok', value: [] };
          },
        },
      );

      const content = await morningMailContent.handler(h.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      expect(content.meetings).toHaveLength(1);
      expect(content.meetings[0]?.deals).toEqual([]);
      expect(content.meetings[0]?.moreDeals).toBeUndefined();
      // Complete briefing content is still intact despite CRM degradation.
      expect(content.meetings[0]?.previousDecisions).toEqual(['Chốt báo giá quý 4']);
      expect(content.meetings[0]?.openItems).toHaveLength(1);
    });

    it('short-circuits remaining CRM calls when crm.deal.get throws MODULE_OFF or FORBIDDEN, but continues on per-deal NOT_FOUND', async () => {
      const twoAgendaState: MockDbState = {
        agendaRows: [
          {
            id: AGENDA_1,
            external_id: 'ext-1',
            title: 'Họp 1',
            starts_at: new Date('2026-12-21T02:00:00.000Z'),
            ends_at: new Date('2026-12-21T02:30:00.000Z'),
            time_zone: 'Asia/Ho_Chi_Minh',
            invitee_count: 1,
            meeting_id: MEETING_1,
            series_id: null,
          },
          {
            id: AGENDA_2,
            external_id: 'ext-2',
            title: 'Họp 2',
            starts_at: new Date('2026-12-21T03:00:00.000Z'),
            ends_at: new Date('2026-12-21T03:30:00.000Z'),
            time_zone: 'Asia/Ho_Chi_Minh',
            invitee_count: 1,
            meeting_id: MEETING_2,
            series_id: null,
          },
        ],
        meetingRows: [
          { id: MEETING_1, recorder_user_id: RECORDER_ID, series_id: null, text_day: '2026-12-31', at: new Date('2026-12-21T02:00:00.000Z') },
          { id: MEETING_2, recorder_user_id: RECORDER_ID, series_id: null, text_day: '2026-12-31', at: new Date('2026-12-21T03:00:00.000Z') },
        ],
        previousRows: [],
        linkRows: [
          { meeting_id: MEETING_1, party_id: null, deal_id: DEAL_1 },
          { meeting_id: MEETING_2, party_id: PARTY_2, deal_id: null },
        ],
      };

      const hForbidden = createHarness(twoAgendaState, {
        crmQuery: async (name) => {
          if (name === 'crm.deal.get') throw new DomainError('FORBIDDEN', 403, 'Denied');
          throw new Error(`Unexpected CRM call ${name} after FORBIDDEN`);
        },
      });
      const resForbidden = await morningMailContent.handler(hForbidden.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      expect(resForbidden.meetings.map((m) => m.deals)).toEqual([[], []]);
      expect(hForbidden.crmCalls.map((c) => c.name)).toEqual(['crm.deal.get']);

      const hNotFound = createHarness(twoAgendaState, {
        crmQuery: async (name) => {
          if (name === 'crm.deal.get') throw new DomainError('NOT_FOUND', 404, 'Deleted deal');
          if (name === 'crm.stage.list') return { status: 'ok', value: [{ id: STAGE_OPEN, name: 'Báo giá' }] };
          if (name === 'crm.deal.list') {
            return {
              status: 'ok',
              value: {
                items: [{ id: DEAL_2, title: 'Cơ hội hợp lệ', amount: '5000000', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: null }],
              },
            };
          }
          return { status: 'not_installed', module: 'crm' };
        },
      });
      const resNotFound = await morningMailContent.handler(hNotFound.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      expect(resNotFound.meetings[0]?.deals).toEqual([]);
      expect(resNotFound.meetings[1]?.deals).toHaveLength(1);
      expect(resNotFound.meetings[1]?.deals[0]?.title).toBe('Cơ hội hợp lệ');
    });

    it.each<readonly [string, () => Promise<Lookup<unknown>>]>([
      ['MODULE_OFF', async () => { throw new DomainError('MODULE_OFF', 403, 'CRM disabled'); }],
      ['FORBIDDEN', async () => { throw new DomainError('FORBIDDEN', 403, 'Forbidden'); }],
      ['NOT_FOUND', async () => { throw new DomainError('NOT_FOUND', 404, 'Not found'); }],
      ['not_installed', async () => ({ status: 'not_installed', module: 'crm' })],
    ])('degrades cleanly to empty deals and clears moreDeals when crm.stage.list fails with %s', async (_label, failStages) => {
      const h = createHarness(
        { linkRows: [{ meeting_id: MEETING_1, party_id: PARTY_1, deal_id: null }] },
        {
          crmQuery: async (name) => {
            if (name === 'crm.deal.list') {
              // Return more than dealsPerMeetingMax (3) open deals to ensure moreDeals is NOT left stale on stage failure.
              return {
                status: 'ok',
                value: {
                  items: [
                    { id: DEAL_1, title: 'Deal 1', amount: '1000', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: null },
                    { id: DEAL_2, title: 'Deal 2', amount: '2000', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: null },
                    { id: DEAL_3, title: 'Deal 3', amount: '3000', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: null },
                    { id: DEAL_4, title: 'Deal 4', amount: '4000', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: null },
                  ],
                },
              };
            }
            if (name === 'crm.stage.list') return await failStages();
            return { status: 'not_installed', module: 'crm' };
          },
        },
      );

      const content = await morningMailContent.handler(h.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      expect(content.meetings[0]?.deals).toEqual([]);
      expect(content.meetings[0]?.moreDeals).toBeUndefined();
    });

    it.each<readonly [string, () => Promise<Lookup<unknown>>]>([
      ['MODULE_OFF', async () => { throw new DomainError('MODULE_OFF', 403, 'CRM disabled'); }],
      ['FORBIDDEN', async () => { throw new DomainError('FORBIDDEN', 403, 'Forbidden'); }],
      ['NOT_FOUND', async () => { throw new DomainError('NOT_FOUND', 404, 'Not found'); }],
      ['DEAL_NOT_FOUND', async () => { throw new DomainError('DEAL_NOT_FOUND', 404, 'Not found'); }],
      ['not_installed', async () => ({ status: 'not_installed', module: 'crm' })],
    ])('degrades cleanly to empty deals when crm.deal.list fails with %s', async (_label, failList) => {
      const h = createHarness(
        { linkRows: [{ meeting_id: MEETING_1, party_id: PARTY_1, deal_id: null }] },
        {
          crmQuery: async (name) => {
            if (name === 'crm.deal.list') return await failList();
            if (name === 'crm.stage.list') return { status: 'ok', value: [{ id: STAGE_OPEN, name: 'Báo giá' }] };
            return { status: 'not_installed', module: 'crm' };
          },
        },
      );

      const content = await morningMailContent.handler(h.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      expect(content.meetings[0]?.deals).toEqual([]);
      expect(content.meetings[0]?.moreDeals).toBeUndefined();
    });

    it('rethrows unexpected non-degradable errors from CRM queries', async () => {
      const h = createHarness(
        { linkRows: [{ meeting_id: MEETING_1, party_id: PARTY_1, deal_id: null }] },
        {
          crmQuery: async (name) => {
            if (name === 'crm.deal.list') throw new Error('database connection terminated');
            return { status: 'not_installed', module: 'crm' };
          },
        },
      );

      await expect(morningMailContent.handler(h.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' })).rejects.toThrow(
        'database connection terminated',
      );
    });
  });

  describe('2. deterministic ctx.now clocks', () => {
    it('writes ctx.now into morning_notice.updated_at in morningSet instead of wall clock', async () => {
      const fixedNow = new Date('2026-06-15T04:30:00.000Z');
      const h = createHarness({}, { now: fixedNow });

      await morningSet.handler(h.commandCtx, {
        enabled: true,
        minute: 420,
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
        content: 'full',
        vyLines: true,
      });

      const insertQuery = h.queries.find((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."morning_notice"'));
      expect(insertQuery).toBeDefined();
      const dateParams = (insertQuery?.parameters ?? []).filter((p): p is Date => p instanceof Date);
      expect(dateParams.length).toBeGreaterThanOrEqual(2);
      for (const d of dateParams) {
        expect(d.getTime()).toBe(fixedNow.getTime());
      }
    });

    it('uses ctx.now for todayVn retention cutoff and morning_brief_lines.expires_at (zero pg_catalog.now)', async () => {
      // 17:30 UTC on 2026-12-20 is 00:30 UTC+7 on 2026-12-21 in Vietnam.
      const vnAfterMidnight = new Date('2026-12-20T17:30:00.000Z');
      const hExpired = createHarness(
        {
          meetingRows: [
            {
              id: MEETING_1,
              recorder_user_id: RECORDER_ID,
              series_id: SERIES_1,
              text_day: '2026-12-21',
              at: new Date('2026-12-21T02:00:00.000Z'),
            },
          ],
          vyRows: [
            {
              meeting_id: PREV_MEETING_1,
              lines: ['Đã hết hạn theo ctx.now'],
              expires_at: new Date('2026-12-20T17:00:00.000Z'),
            },
          ],
        },
        { now: vnAfterMidnight },
      );

      const resExpired = await morningMailContent.handler(hExpired.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      // Meeting text_retention_date = 2026-12-21 <= todayVn (2026-12-21) -> treated as expired (falls back to record path).
      expect(resExpired.meetings[0]?.path).toBe('/acme/meetings/record');
      expect(resExpired.meetings[0]?.vyLines).toBeUndefined();

      const prevQuery = hExpired.queries.find((q) => q.sql.toLowerCase().includes('from ludy_meetings.meeting m'));
      expect(prevQuery?.parameters).toContain('2026-12-21');

      const vyQuery = hExpired.queries.find((q) => q.sql.toLowerCase().includes('from ludy_meetings.morning_brief_lines'));
      expect(vyQuery).toBeDefined();
      expect(vyQuery?.sql.toLowerCase()).not.toContain('pg_catalog.now()');
      expect(vyQuery?.parameters).toContainEqual(vnAfterMidnight);

      // 16:30 UTC on 2026-12-20 is 23:30 UTC+7 on 2026-12-20 -> text_retention_date 2026-12-21 is still valid, and Vy line expires at 17:00 UTC (> 16:30 UTC).
      const vnBeforeMidnight = new Date('2026-12-20T16:30:00.000Z');
      const hActive = createHarness(
        {
          meetingRows: [
            {
              id: MEETING_1,
              recorder_user_id: RECORDER_ID,
              series_id: SERIES_1,
              text_day: '2026-12-21',
              at: new Date('2026-12-21T02:00:00.000Z'),
            },
          ],
          vyRows: [
            {
              meeting_id: MEETING_1,
              lines: ['Còn hiệu lực theo ctx.now'],
              expires_at: new Date('2026-12-20T17:00:00.000Z'),
            },
          ],
        },
        { now: vnBeforeMidnight },
      );

      const resActive = await morningMailContent.handler(hActive.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      expect(resActive.meetings[0]?.path).toBe(`/acme/meetings/${MEETING_1}`);
      expect(resActive.meetings[0]?.vyLines).toEqual(['Còn hiệu lực theo ctx.now']);
    });

    it('clockNow falls back cleanly on missing or invalid ctx.now', () => {
      const hValid = createHarness({}, { now: new Date('2026-07-01T00:00:00.000Z') });
      expect(clockNow(hValid.queryCtx).toISOString()).toBe('2026-07-01T00:00:00.000Z');

      const hMissing = createHarness({}, { omitNow: true });
      expect(clockNow(hMissing.queryCtx)).toBeInstanceOf(Date);
      expect(Number.isFinite(clockNow(hMissing.queryCtx).getTime())).toBe(true);

      const hInvalid = createHarness({}, { now: new Date(Number.NaN) });
      expect(Number.isFinite(clockNow(hInvalid.queryCtx).getTime())).toBe(true);
    });
  });

  describe('3. bounded DB reads, sequential ctx.trx, and bounded JSONB iteration', () => {
    it('adds explicit per-meeting LATERAL LIMITs or bounded LIMITs to all fan-out queries and keeps ctx.trx strictly sequential with zero FOR SHARE on meeting', async () => {
      const h = createHarness();
      await morningMailContent.handler(h.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });

      expect(h.getMaxInFlight()).toBe(1);

      const lateralTables = [
        { table: 'ludy_meetings.meeting_link', maxLimit: MORNING_BRIEFING_READ_LIMITS.meetingLinksPerMeeting },
        { table: 'ludy_meetings.meeting_reader', maxLimit: MORNING_BRIEFING_READ_LIMITS.readersCountCap },
        { table: 'ludy_meetings.action_item', maxLimit: MORNING_BRIEFING_READ_LIMITS.actionItemsPerMeeting },
        { table: 'ludy_meetings.morning_brief_lines', maxLimit: MORNING_BRIEFING_READ_LIMITS.vyRowsPerMeeting },
      ];

      for (const { table, maxLimit } of lateralTables) {
        const q = h.queries.find((item) => item.sql.toLowerCase().includes(`from ${table}`));
        expect(q, `missing query for ${table}`).toBeDefined();
        expect(q?.sql.toLowerCase(), `expected CROSS JOIN LATERAL on ${table}`).toContain('cross join lateral');
        const limits = extractLimits(q as CompiledQuery);
        expect(limits.length, `missing LIMIT on ${table}`).toBeGreaterThan(0);
        for (const lim of limits) {
          expect(lim).toBeGreaterThan(0);
          expect(lim).toBeLessThanOrEqual(maxLimit);
        }
        expect(q?.sql.toLowerCase()).not.toContain('for share');
        expect(q?.sql.toLowerCase()).not.toContain('for update');
      }

      const directTables = [
        { table: '"ludy_meetings"."meeting"', maxLimit: MORNING_BRIEFING_CAPS.meetingsMax },
        { table: '"ludy_meetings"."meeting_result"', maxLimit: MORNING_BRIEFING_READ_LIMITS.resultsMax },
      ];

      for (const { table, maxLimit } of directTables) {
        const q = h.queries.find((item) => item.sql.toLowerCase().includes(`from ${table}`));
        expect(q, `missing query for ${table}`).toBeDefined();
        expect(q?.sql.toLowerCase(), `missing ORDER BY on ${table}`).toContain('order by');
        const lim = extractLimit(q as CompiledQuery);
        expect(lim, `missing LIMIT on ${table}`).not.toBeNull();
        expect(lim as number).toBeGreaterThan(0);
        expect(lim as number).toBeLessThanOrEqual(maxLimit);
        expect(q?.sql.toLowerCase()).not.toContain('for share');
        expect(q?.sql.toLowerCase()).not.toContain('for update');
      }

      const linkQuery = h.queries.find((item) => item.sql.toLowerCase().includes('from ludy_meetings.meeting_link'));
      expect(linkQuery?.sql.toLowerCase()).toContain('party_id');
      expect(linkQuery?.sql.toLowerCase()).toContain('deal_id');
    });

    it('bounds readers per meeting without starving sibling meetings and preserves accurate extraReadersCount', async () => {
      const meeting1Readers: MockReaderRow[] = [];
      const dirRows: MockDirRow[] = [{ user_id: RECORDER_ID, display_name: 'Người ghi chép' }];
      for (let i = 1; i <= 80; i += 1) {
        const uid = `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`;
        meeting1Readers.push({ meeting_id: MEETING_1, user_id: uid });
        dirRows.push({ user_id: uid, display_name: `Thành viên ${String(i).padStart(3, '0')}` });
      }
      const meeting2ReaderId = '00000000-0000-7000-8000-000000009999';
      dirRows.push({ user_id: meeting2ReaderId, display_name: 'Khách mời cuộc họp 2' });

      const h = createHarness({
        agendaRows: [
          {
            id: AGENDA_1,
            external_id: 'ext-1',
            title: 'Họp toàn công ty',
            starts_at: new Date('2026-12-21T02:00:00.000Z'),
            ends_at: new Date('2026-12-21T02:30:00.000Z'),
            time_zone: 'Asia/Ho_Chi_Minh',
            invitee_count: 81,
            meeting_id: MEETING_1,
            series_id: null,
          },
          {
            id: AGENDA_2,
            external_id: 'ext-2',
            title: 'Họp nhóm nhỏ',
            starts_at: new Date('2026-12-21T03:00:00.000Z'),
            ends_at: new Date('2026-12-21T03:30:00.000Z'),
            time_zone: 'Asia/Ho_Chi_Minh',
            invitee_count: 2,
            meeting_id: MEETING_2,
            series_id: null,
          },
        ],
        meetingRows: [
          { id: MEETING_1, recorder_user_id: RECORDER_ID, series_id: null, text_day: '2026-12-31', at: new Date('2026-12-21T02:00:00.000Z') },
          { id: MEETING_2, recorder_user_id: RECORDER_ID, series_id: null, text_day: '2026-12-31', at: new Date('2026-12-21T03:00:00.000Z') },
        ],
        previousRows: [],
        readerRows: [...meeting1Readers, { meeting_id: MEETING_2, user_id: meeting2ReaderId }],
        dirRows,
        vyRows: [
          { meeting_id: MEETING_1, lines: ['Gợi ý 1A'], expires_at: new Date('2026-12-22T00:00:00.000Z') },
          { meeting_id: MEETING_1, lines: ['Gợi ý 1B cũ'], expires_at: new Date('2026-12-21T12:00:00.000Z') },
          { meeting_id: MEETING_2, lines: ['Gợi ý họp 2'], expires_at: new Date('2026-12-22T00:00:00.000Z') },
        ],
      });

      const content = await morningMailContent.handler(h.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      expect(content.meetings).toHaveLength(2);
      // Meeting 1: 1 recorder + 80 readers = 81 total people, 8 shown => 73 extra (includes 16 unfetched past readersPerMeeting=64).
      expect(content.meetings[0]?.readerNames).toHaveLength(MORNING_BRIEFING_CAPS.orgNamesMax);
      expect(content.meetings[0]?.extraReadersCount).toBe(81 - MORNING_BRIEFING_CAPS.orgNamesMax);
      // Meeting 2 is NOT starved by Meeting 1's 80 readers or duplicate Vy rows.
      expect(content.meetings[1]?.readerNames).toEqual(['Khách mời cuộc họp 2', 'Người ghi chép']);
      expect(content.meetings[1]?.extraReadersCount).toBe(0);
      expect(content.meetings[0]?.vyLines).toEqual(['Gợi ý 1A']);
      expect(content.meetings[1]?.vyLines).toEqual(['Gợi ý họp 2']);
    });

    it('bounds huge JSONB decisions and morning_brief_lines arrays defensively', async () => {
      const hugeDecisions = Array.from({ length: 5000 }, (_, i) => `Quyết định số ${i + 1}`);
      const hugeVyLines = [
        123,
        '',
        '   \u200b\u202e   ',
        ...Array.from({ length: 5000 }, (_, i) => `Gợi ý Vy ${i + 1}`),
      ];

      const h = createHarness({
        resultRows: [{ meeting_id: PREV_MEETING_1, decisions: hugeDecisions }],
        vyRows: [{ meeting_id: MEETING_1, lines: hugeVyLines, expires_at: new Date('2026-12-22T00:00:00.000Z') }],
      });

      const content = await morningMailContent.handler(h.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      const meeting = content.meetings[0];
      expect(meeting?.previousDecisions).toHaveLength(MORNING_BRIEFING_CAPS.decisionsPerMeetingMax);
      // Bounded scan of decisionsJsonbMax items => at most decisionsJsonbMax - decisionsPerMeetingMax cut items counted.
      expect(meeting?.moreDecisions).toBe(
        MORNING_BRIEFING_READ_LIMITS.decisionsJsonbMax - MORNING_BRIEFING_CAPS.decisionsPerMeetingMax,
      );
      expect(meeting?.vyLines).toHaveLength(MORNING_BRIEFING_CAPS.vyLinesPerMeetingMax);
      expect(meeting?.vyLines).toEqual(['Gợi ý Vy 1', 'Gợi ý Vy 2', 'Gợi ý Vy 3']);
    });
  });

  describe('4. Unicode-safe orgName and clampText', () => {
    it('strips BiDi, zero-width, control chars, and lone surrogates without splitting surrogate pairs', () => {
      const dirty = '\u202eCông ty\u200b Á\u0007 Châu\r\n\udc00\ud800  ';
      const cleaned = formatOrgName(dirty, 'ac-slug');
      expect(cleaned).toBe('Công ty Á Châu');
      expect(LONE_SURROGATE_RE.test(cleaned)).toBe(false);

      // 199 ASCII chars + astral emoji (2 UTF-16 code units): must not split surrogate pair at 200 UTF-16 boundary.
      const boundary = `${'a'.repeat(199)}🚀`;
      const boundaryResult = formatOrgName(boundary, 'slug');
      expect(boundaryResult).toBe('a'.repeat(199));
      expect(boundaryResult.length).toBeLessThanOrEqual(200);
      expect(LONE_SURROGATE_RE.test(boundaryResult)).toBe(false);

      // 200 astral emoji (400 UTF-16 code units): capped to 100 emoji (200 UTF-16 units) so Zod .max(200) accepts it.
      const emojis = '🏢'.repeat(200);
      const emojiResult = formatOrgName(emojis, 'slug');
      expect(emojiResult.length).toBe(200);
      expect(Array.from(emojiResult).length).toBe(100);
      expect(LONE_SURROGATE_RE.test(emojiResult)).toBe(false);

      expect(() =>
        zMorningBriefingMail.parse({ lang: 'vi', org: emojiResult, path: '/acme/meetings', day: '2026-12-21' }),
      ).not.toThrow();
      expect(() =>
        zMorningCountMail.parse({ lang: 'vi', org: emojiResult, count: 2, path: '/acme/meetings' }),
      ).not.toThrow();
    });

    it('falls back to sanitized slug when org name contains only invisible/BiDi/control chars or lone surrogates', () => {
      expect(formatOrgName('  \u202e\u200b\ufeff\u0000\ud800  ', 'cong-ty-abc')).toBe('cong-ty-abc');
      expect(formatOrgName('\u202e', '\u202e')).toBe('org');
    });

    it('clampText preserves whole code points and respects optional UTF-16 limit', () => {
      expect(clampText('Xin chào\u202e thế giới', 8)).toBe('Xin chào');
      expect(clampText('🚀'.repeat(5), 5, 5)).toBe('🚀🚀');
      expect(clampText('abc', 0)).toBe('');
    });
  });

  describe('5. decimal-safe deal amount normalization', () => {
    it('normalizes zero variants, negative amounts, and malformed strings to null', () => {
      const toNull: unknown[] = [
        '0',
        '-0',
        '+0',
        '0.0',
        '0.00',
        '-0.00',
        '+0.00',
        '  -0.00  ',
        '  +0.000  ',
        '000.000',
        '-100',
        '-0.01',
        '',
        '   ',
        'NaN',
        'Infinity',
        '-Infinity',
        '1e6',
        '1,000,000',
        '100 VND',
        '12.34.56',
        '100.123',
        '.50',
        '100.',
        '9'.repeat(19),
        null,
        undefined,
        15000000,
      ];

      for (const value of toNull) {
        expect(normalizeDealAmount(value), String(value)).toBeNull();
      }
    });

    it('normalizes valid positive decimal strings to zDealAmount-compliant strings without JS Number precision loss', () => {
      const cases: Array<[string, string]> = [
        ['15000000', '15000000'],
        ['  24500000.50  ', '24500000.50'],
        ['+500000', '500000'],
        ['00012500.00', '12500.00'],
        ['00.50', '0.50'],
        ['100.5000', '100.5'],
        ['100.000', '100'],
        // 18 integer digits exceeds JS Number.MAX_SAFE_INTEGER (9007199254740991) and must stay exact.
        ['999999999999999999.99', '999999999999999999.99'],
      ];

      for (const [input, expected] of cases) {
        const result = normalizeDealAmount(input);
        expect(result, input).toBe(expected);
        expect(zDealAmount.safeParse(result).success, input).toBe(true);
      }
    });

    it('never crashes zMorningBriefingContent.parse when CRM returns -0, -0.00, 0.00, whitespace-padded, or malformed amounts', async () => {
      const h = createHarness(
        { linkRows: [{ meeting_id: MEETING_1, party_id: PARTY_1, deal_id: null }] },
        {
          crmQuery: async (name) => {
            if (name === 'crm.stage.list') return { status: 'ok', value: [{ id: STAGE_OPEN, name: 'Báo giá' }] };
            if (name === 'crm.deal.list') {
              return {
                status: 'ok',
                value: {
                  items: [
                    { id: DEAL_1, title: 'Deal âm không', amount: '-0.00', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: null },
                    { id: DEAL_2, title: 'Deal chuỗi lỗi', amount: '  NaN  ', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: null },
                    { id: DEAL_3, title: 'Deal hợp lệ', amount: '  +15000000.50  ', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: '2026-12-30' },
                    { id: DEAL_5, title: 'Deal thứ tư', amount: '-0', stageId: STAGE_OPEN, stageKind: 'open', expectedClose: null },
                  ],
                },
              };
            }
            return { status: 'not_installed', module: 'crm' };
          },
        },
      );

      const content = await morningMailContent.handler(h.queryCtx, { day: '2026-12-21', orgPrefix: '/acme' });
      expect(content.meetings[0]?.deals).toEqual([
        { id: DEAL_1, title: 'Deal âm không', stage: 'Báo giá', stageKind: 'open', amount: null, expectedClose: null },
        { id: DEAL_2, title: 'Deal chuỗi lỗi', stage: 'Báo giá', stageKind: 'open', amount: null, expectedClose: null },
        { id: DEAL_3, title: 'Deal hợp lệ', stage: 'Báo giá', stageKind: 'open', amount: '15000000.50', expectedClose: '2026-12-30' },
      ]);
      expect(content.meetings[0]?.moreDeals).toBe(1);
    });
  });
});
