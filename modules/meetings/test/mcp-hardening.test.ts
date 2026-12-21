// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/mcp.ts and modules/meetings/src/mcp-search.ts (#11277):
//   1. Deterministic server clock (clockNow(ctx)) on retention checks and decision windows across all MCP reads
//   2. Contact-filtered action truncation (actionsTruncated from outward-eligible items, never raw fetched rows)
//   3. Safe SQL timestamp serialization (toIsoTimestamp) for Date and string driver values across all MCP reads
//   4. Bounded lazy line scanning (linesOf), single-pass decisionLinesOf, and in-place title collection in mcpSearch
//   5. Invisible format/BiDi/soft-hyphen folding and NFD combining-mark / out-of-range index safety in mcp-search.ts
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
import type { Database, MemberRole } from '@ludy/db';
import { MCP_ACTIONS_MAX, MCP_LINE_MAX, MCP_MEMBER_READ_SCOPE_ID, MCP_SNIPPET_MAX, MCP_SUMMARY_LINES_MAX } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import {
  decisionLinesOf,
  linesOf,
  mcpDecisions,
  mcpMeetings,
  mcpMinutes,
  mcpMyMeetings,
  mcpOpenActions,
  mcpSearch,
  mcpSeriesOpenItems,
  toIsoTimestamp,
} from '../src/mcp.ts';
import { foldQuery, matchLine, snippetAround, tokenize } from '../src/mcp-search.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const GRANT_ID = '00000000-0000-7000-8000-000000000901';
const MEETING_ID = '00000000-0000-4000-8000-000000000201';
const SERIES_ID = '00000000-0000-4000-8000-000000000301';

const companyActor = (): QueryContext['actor'] => ({
  type: 'user',
  userId: USER_ID,
  aal: 'aal1',
  mcp: { grantId: GRANT_ID, clientId: 'client-1', clientName: 'Test client', scopes: ['ludy.read'], kind: 'company' },
});

const memberActor = (): QueryContext['actor'] => ({
  type: 'user',
  userId: USER_ID,
  aal: 'aal1',
  mcp: { grantId: GRANT_ID, clientId: 'client-2', clientName: 'Member client', scopes: [MCP_MEMBER_READ_SCOPE_ID], kind: 'member' },
});

interface MockMeetingRow {
  id: string;
  title: string;
  at: Date | string;
  length_seconds?: number | null;
  language?: string;
  published_at?: Date | string;
  summary?: string;
  decisions?: unknown;
  series_id?: string | null;
}

interface MockActionRow {
  meeting_id?: string;
  meeting_title?: string;
  at?: Date | string;
  title: string;
  who_drafted: string;
  when_parsed: string | null;
  status?: string;
  task_id?: string | null;
}

interface MockDbState {
  meetings?: MockMeetingRow[];
  totalCount?: number;
  minutesActions?: MockActionRow[];
  openActions?: MockActionRow[];
  openActionsCount?: number;
  seriesId?: string | null;
  searchActionRows?: Array<{ meeting_id: string; title: string }>;
  myMeetingActionRows?: Array<{ meeting_id: string; title: string; who_drafted: string; when_parsed: string | null; task_id: string | null }>;
}

function createHarness(
  state: MockDbState = {},
  opts: {
    actor?: QueryContext['actor'];
    role?: MemberRole | null;
    now?: Date | undefined;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('count(*)') && lower.includes('"ludy_meetings"."action_item"')) {
          return { rows: [{ n: String(state.openActionsCount ?? (state.openActions?.length ?? 0)) }] as R[] };
        }
        if (lower.includes('count(*)')) {
          return { rows: [{ n: String(state.totalCount ?? (state.meetings?.length ?? 0)) }] as R[] };
        }
        if (lower.includes('row_number() over (partition by a.meeting_id') && lower.includes('who_drafted')) {
          const all = state.myMeetingActionRows ?? [];
          const idsParam = compiled.parameters[1];
          const requestedIds = Array.isArray(idsParam) ? new Set(idsParam.map(String)) : null;
          const offset = typeof compiled.parameters[2] === 'number' ? compiled.parameters[2] : 0;
          const upper = typeof compiled.parameters[3] === 'number' ? compiled.parameters[3] : all.length;
          const perMeeting = new Map<string, typeof all>();
          for (const row of all) {
            if (requestedIds && !requestedIds.has(row.meeting_id)) continue;
            const list = perMeeting.get(row.meeting_id);
            if (list) list.push(row);
            else perMeeting.set(row.meeting_id, [row]);
          }
          const sliced: typeof all = [];
          for (const list of perMeeting.values()) {
            sliced.push(...list.slice(offset, upper));
          }
          return { rows: sliced as R[] };
        }
        if (lower.includes('row_number() over (partition by a.meeting_id')) {
          return { rows: (state.searchActionRows ?? []) as R[] };
        }
        if (lower.includes('from "ludy_meetings"."action_item"') && !lower.includes('inner join')) {
          const all = state.minutesActions ?? [];
          const hasOffset = lower.includes(' offset ');
          const limit = hasOffset
            ? Number(compiled.parameters[compiled.parameters.length - 2] ?? all.length)
            : Number(compiled.parameters[compiled.parameters.length - 1] ?? all.length);
          const offset = hasOffset ? Number(compiled.parameters[compiled.parameters.length - 1] ?? 0) : 0;
          return { rows: all.slice(offset, offset + limit) as R[] };
        }
        if (lower.includes('inner join "ludy_meetings"."action_item"')) {
          return { rows: (state.openActions ?? []) as R[] };
        }
        if (lower.includes('select "m"."series_id"')) {
          return { rows: state.seriesId === undefined ? [] : ([{ series_id: state.seriesId }] as R[]) };
        }
        if (lower.includes('from "ludy_meetings"."meeting" as "m"')) {
          return { rows: (state.meetings ?? []) as R[] };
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

  const trx = db as unknown as Transaction<Database>;
  const ctxObj: Record<string, unknown> = {
    orgId: ORG_ID,
    actor: opts.actor ?? companyActor(),
    role: opts.role === undefined ? ('owner' as const) : opts.role,
    trx,
    query: async () => ({ status: 'not_installed' as const }),
    reviserOf: () => null,
    agent: null,
  };
  if (opts.now !== undefined) {
    ctxObj.now = opts.now;
  }

  return {
    ctx: ctxObj as unknown as QueryContext,
    queries,
    getMaxInFlight: () => maxInFlight,
  };
}

describe('MCP read deterministic server clock (#11277)', () => {
  // 2026-06-14T18:30:00Z is 2026-06-15 01:30 in Vietnam (UTC+7).
  const fixedNow = new Date('2026-06-14T18:30:00.000Z');
  const expectedVnDay = '2026-06-15';

  it('threads clockNow(ctx) into text_retention_date in meetings.mcp.list', async () => {
    const h = createHarness({ meetings: [], totalCount: 0 }, { now: fixedNow });
    await mcpMeetings.handler(h.ctx, { limit: 25 });
    const retentionQueries = h.queries.filter((q) => q.sql.includes('text_retention_date'));
    expect(retentionQueries).toHaveLength(2);
    for (const q of retentionQueries) {
      expect(q.parameters).toContain(expectedVnDay);
    }
    expect(h.getMaxInFlight()).toBe(1);
  });

  it('threads clockNow(ctx) into text_retention_date in meetings.mcp.minutes', async () => {
    const h = createHarness(
      {
        meetings: [
          {
            id: MEETING_ID,
            title: 'Hop tuan',
            at: new Date('2026-06-10T03:00:00.000Z'),
            length_seconds: 1800,
            language: 'vi',
            published_at: new Date('2026-06-10T04:00:00.000Z'),
            summary: 'Tom tat',
            decisions: [],
          },
        ],
        minutesActions: [],
      },
      { now: fixedNow },
    );
    await mcpMinutes.handler(h.ctx, { meetingId: MEETING_ID });
    const retentionQuery = h.queries.find((q) => q.sql.includes('text_retention_date'));
    expect(retentionQuery?.parameters).toContain(expectedVnDay);
    expect(h.getMaxInFlight()).toBe(1);
  });

  it('threads clockNow(ctx) into both retention cutoff and days window in meetings.mcp.decisions', async () => {
    const h = createHarness({ meetings: [] }, { now: fixedNow });
    await mcpDecisions.handler(h.ctx, { days: 7, limit: 20 });
    const q = h.queries.find((entry) => entry.sql.includes('text_retention_date'));
    expect(q).toBeDefined();
    expect(q?.parameters).toContain(expectedVnDay);
    const sinceParam = q?.parameters.find((p): p is Date => p instanceof Date);
    expect(sinceParam?.toISOString()).toBe(new Date(fixedNow.getTime() - 7 * 86_400_000).toISOString());
    expect(h.getMaxInFlight()).toBe(1);
  });

  it('threads clockNow(ctx) into text_retention_date in meetings.mcp.search', async () => {
    const h = createHarness({ meetings: [] }, { now: fixedNow });
    await mcpSearch.handler(h.ctx, { q: 'ngan sach', limit: 10 });
    const q = h.queries.find((entry) => entry.sql.includes('text_retention_date'));
    expect(q?.parameters).toContain(expectedVnDay);
    expect(h.getMaxInFlight()).toBe(1);
  });

  it('threads clockNow(ctx) into text_retention_date in meetings.mcp.open_actions and meetings.mcp.series_open_items', async () => {
    const hOpen = createHarness({ openActions: [], openActionsCount: 0 }, { now: fixedNow });
    await mcpOpenActions.handler(hOpen.ctx, { limit: 25 });
    for (const q of hOpen.queries.filter((entry) => entry.sql.includes('text_retention_date'))) {
      expect(q.parameters).toContain(expectedVnDay);
    }

    const hSeries = createHarness({ seriesId: SERIES_ID, openActions: [], openActionsCount: 0 }, { now: fixedNow });
    await mcpSeriesOpenItems.handler(hSeries.ctx, { meetingId: MEETING_ID, limit: 25 });
    const seriesRetention = hSeries.queries.filter((entry) => entry.sql.includes('text_retention_date'));
    expect(seriesRetention).toHaveLength(3);
    for (const q of seriesRetention) {
      expect(q.parameters).toContain(expectedVnDay);
    }
  });

  it('threads clockNow(ctx) into text_retention_date in meetings.mcp.my_meetings', async () => {
    const h = createHarness({ meetings: [] }, { actor: memberActor(), role: 'member', now: fixedNow });
    await mcpMyMeetings.handler(h.ctx, { limit: 10 });
    const q = h.queries.find((entry) => entry.sql.includes('text_retention_date'));
    expect(q?.parameters).toContain(expectedVnDay);
    expect(h.getMaxInFlight()).toBe(1);
  });
});

describe('contact-filtered actionsTruncated non-oracle (#11277)', () => {
  const baseMeeting: MockMeetingRow = {
    id: MEETING_ID,
    title: 'Hop du an',
    at: new Date('2026-06-10T03:00:00.000Z'),
    length_seconds: 1200,
    language: 'vi',
    published_at: new Date('2026-06-10T04:00:00.000Z'),
    summary: 'Tom tat cuoc hop',
    decisions: ['Chot ke hoach'],
  };

  it('reports actionsTruncated: false in mcpMinutes when MCP_ACTIONS_MAX + 1 rows include withheld contact items leaving <= MCP_ACTIONS_MAX outward items', async () => {
    const cleanRows: MockActionRow[] = Array.from({ length: MCP_ACTIONS_MAX }, (_, i) => ({
      title: `Viec sach ${i + 1}`,
      who_drafted: 'Lan',
      when_parsed: null,
      status: 'suggested',
      task_id: null,
    }));
    const withheldRow: MockActionRow = {
      title: 'Goi anh Nam 0912345678',
      who_drafted: 'Nam',
      when_parsed: null,
      status: 'suggested',
      task_id: null,
    };

    const h = createHarness({
      meetings: [baseMeeting],
      minutesActions: [...cleanRows, withheldRow],
    });
    const out = await mcpMinutes.handler(h.ctx, { meetingId: MEETING_ID });
    expect(out.actions).toHaveLength(MCP_ACTIONS_MAX);
    expect(out.actionsTruncated).toBe(false);
    expect(JSON.stringify(out)).not.toContain('0912345678');
  });

  it('reports actionsTruncated: true in mcpMinutes when MCP_ACTIONS_MAX + 1 outward-eligible items exist', async () => {
    const cleanRows: MockActionRow[] = Array.from({ length: MCP_ACTIONS_MAX + 1 }, (_, i) => ({
      title: `Viec sach ${i + 1}`,
      who_drafted: 'Lan',
      when_parsed: null,
      status: 'suggested',
      task_id: null,
    }));

    const h = createHarness({
      meetings: [baseMeeting],
      minutesActions: cleanRows,
    });
    const out = await mcpMinutes.handler(h.ctx, { meetingId: MEETING_ID });
    expect(out.actions).toHaveLength(MCP_ACTIONS_MAX);
    expect(out.actionsTruncated).toBe(true);
  });

  it('refills past withheld rows in mcpMinutes so eligible items beyond MCP_ACTIONS_MAX + 1 are neither dropped nor under-reported', async () => {
    const withheldEarly: MockActionRow[] = [
      { title: 'Goi anh Nam 0912345678', who_drafted: 'Nam', when_parsed: null, status: 'suggested', task_id: null },
      { title: 'Gui mail cho a@example.com', who_drafted: 'Lan', when_parsed: null, status: 'suggested', task_id: null },
    ];
    const exactlyMaxClean: MockActionRow[] = Array.from({ length: MCP_ACTIONS_MAX }, (_, i) => ({
      title: `Viec sach ${i + 1}`,
      who_drafted: 'Lan',
      when_parsed: null,
      status: 'suggested',
      task_id: null,
    }));

    const hExact = createHarness({
      meetings: [baseMeeting],
      minutesActions: [...withheldEarly, ...exactlyMaxClean],
    });
    const outExact = await mcpMinutes.handler(hExact.ctx, { meetingId: MEETING_ID });
    expect(outExact.actions).toHaveLength(MCP_ACTIONS_MAX);
    expect(outExact.actions[MCP_ACTIONS_MAX - 1]?.title).toBe(`Viec sach ${MCP_ACTIONS_MAX}`);
    expect(outExact.actionsTruncated).toBe(false);
    expect(hExact.getMaxInFlight()).toBe(1);

    const hMore = createHarness({
      meetings: [baseMeeting],
      minutesActions: [
        ...withheldEarly,
        ...exactlyMaxClean,
        { title: 'Viec sach vuot han', who_drafted: 'Lan', when_parsed: null, status: 'suggested', task_id: null },
      ],
    });
    const outMore = await mcpMinutes.handler(hMore.ctx, { meetingId: MEETING_ID });
    expect(outMore.actions).toHaveLength(MCP_ACTIONS_MAX);
    expect(outMore.actionsTruncated).toBe(true);
    expect(JSON.stringify(outMore)).not.toContain('0912345678');
    expect(hMore.getMaxInFlight()).toBe(1);
  });

  it('reports actionsTruncated: false in mcpMyMeetings when withheld contact items reduce outward items to <= MCP_ACTIONS_MAX', async () => {
    const cleanRows = Array.from({ length: MCP_ACTIONS_MAX }, (_, i) => ({
      meeting_id: MEETING_ID,
      title: `Viec rieng ${i + 1}`,
      who_drafted: 'Minh',
      when_parsed: null,
      task_id: null,
    }));
    const withheldRow = {
      meeting_id: MEETING_ID,
      title: 'Gui mail cho test@example.com',
      who_drafted: 'Minh',
      when_parsed: null,
      task_id: null,
    };

    const h = createHarness(
      {
        meetings: [baseMeeting],
        myMeetingActionRows: [...cleanRows, withheldRow],
      },
      { actor: memberActor(), role: 'member' },
    );
    const out = await mcpMyMeetings.handler(h.ctx, { limit: 10 });
    expect(out.meetings).toHaveLength(1);
    expect(out.meetings[0]?.actions).toHaveLength(MCP_ACTIONS_MAX);
    expect(out.meetings[0]?.actionsTruncated).toBe(false);
    expect(JSON.stringify(out)).not.toContain('test@example.com');
  });

  it('reports actionsTruncated: true in mcpMyMeetings when > MCP_ACTIONS_MAX outward items exist', async () => {
    const cleanRows = Array.from({ length: MCP_ACTIONS_MAX + 1 }, (_, i) => ({
      meeting_id: MEETING_ID,
      title: `Viec rieng ${i + 1}`,
      who_drafted: 'Minh',
      when_parsed: null,
      task_id: null,
    }));

    const h = createHarness(
      {
        meetings: [baseMeeting],
        myMeetingActionRows: cleanRows,
      },
      { actor: memberActor(), role: 'member' },
    );
    const out = await mcpMyMeetings.handler(h.ctx, { limit: 10 });
    expect(out.meetings[0]?.actions).toHaveLength(MCP_ACTIONS_MAX);
    expect(out.meetings[0]?.actionsTruncated).toBe(true);
  });

  it('refills past withheld rows in mcpMyMeetings so eligible items beyond MCP_ACTIONS_MAX + 1 are neither dropped nor under-reported', async () => {
    const withheldEarly = [
      { meeting_id: MEETING_ID, title: 'Goi 0901234567 gap', who_drafted: 'Minh', when_parsed: null, task_id: null },
      { meeting_id: MEETING_ID, title: 'Xem https://example.com/x', who_drafted: 'Minh', when_parsed: null, task_id: null },
    ];
    const cleanRows = Array.from({ length: MCP_ACTIONS_MAX }, (_, i) => ({
      meeting_id: MEETING_ID,
      title: `Viec rieng ${i + 1}`,
      who_drafted: 'Minh',
      when_parsed: null,
      task_id: null,
    }));

    const hExact = createHarness(
      {
        meetings: [baseMeeting],
        myMeetingActionRows: [...withheldEarly, ...cleanRows],
      },
      { actor: memberActor(), role: 'member' },
    );
    const outExact = await mcpMyMeetings.handler(hExact.ctx, { limit: 10 });
    expect(outExact.meetings[0]?.actions).toHaveLength(MCP_ACTIONS_MAX);
    expect(outExact.meetings[0]?.actions[MCP_ACTIONS_MAX - 1]?.title).toBe(`Viec rieng ${MCP_ACTIONS_MAX}`);
    expect(outExact.meetings[0]?.actionsTruncated).toBe(false);
    expect(hExact.getMaxInFlight()).toBe(1);

    const hMore = createHarness(
      {
        meetings: [baseMeeting],
        myMeetingActionRows: [
          ...withheldEarly,
          ...cleanRows,
          { meeting_id: MEETING_ID, title: 'Viec rieng them', who_drafted: 'Minh', when_parsed: null, task_id: null },
        ],
      },
      { actor: memberActor(), role: 'member' },
    );
    const outMore = await mcpMyMeetings.handler(hMore.ctx, { limit: 10 });
    expect(outMore.meetings[0]?.actions).toHaveLength(MCP_ACTIONS_MAX);
    expect(outMore.meetings[0]?.actionsTruncated).toBe(true);
    expect(JSON.stringify(outMore)).not.toContain('0901234567');
    expect(hMore.getMaxInFlight()).toBe(1);
  });
});

describe('safe SQL timestamp serialization (#11277)', () => {
  it('normalizes Date instances, ISO strings, Postgres text timestamps, and invalid values without throwing', () => {
    expect(toIsoTimestamp(new Date('2026-06-10T03:00:00.000Z'))).toBe('2026-06-10T03:00:00.000Z');
    expect(toIsoTimestamp('2026-06-10T03:00:00Z')).toBe('2026-06-10T03:00:00.000Z');
    expect(toIsoTimestamp('2026-06-10 03:00:00+00')).toBe('2026-06-10T03:00:00.000Z');
    expect(toIsoTimestamp(new Date('invalid'))).toBe('');
    expect(toIsoTimestamp('   ')).toBe('');
    expect(toIsoTimestamp('not-a-timestamp')).toBe('');
  });

  it('serializes string-typed SQL timestamps cleanly across list, open_actions, decisions, search, and my_meetings', async () => {
    const startedText = '2026-06-10 03:00:00+00';
    const publishedText = '2026-06-10T04:15:00Z';
    const meetingRow: MockMeetingRow = {
      id: MEETING_ID,
      title: 'Hop doanh thu',
      at: startedText,
      length_seconds: 900,
      language: 'vi',
      published_at: publishedText,
      summary: 'Chot ngan sach quy 2',
      decisions: ['Duyet ngan sach quy 2'],
    };

    const listOut = await mcpMeetings.handler(createHarness({ meetings: [meetingRow], totalCount: 1 }).ctx, { limit: 10 });
    expect(listOut.meetings[0]?.startedAt).toBe('2026-06-10T03:00:00.000Z');
    expect(listOut.meetings[0]?.publishedAt).toBe('2026-06-10T04:15:00.000Z');

    const openOut = await mcpOpenActions.handler(
      createHarness({
        openActions: [
          {
            meeting_id: MEETING_ID,
            meeting_title: 'Hop doanh thu',
            at: startedText,
            title: 'Gui bao cao',
            who_drafted: 'An',
            when_parsed: '2026-06-15',
          },
        ],
        openActionsCount: 1,
      }).ctx,
      { limit: 10 },
    );
    expect(openOut.items[0]?.meetingStartedAt).toBe('2026-06-10T03:00:00.000Z');

    const decOut = await mcpDecisions.handler(createHarness({ meetings: [meetingRow] }).ctx, { days: 14, limit: 10 });
    expect(decOut.items[0]?.meetingStartedAt).toBe('2026-06-10T03:00:00.000Z');

    const searchOut = await mcpSearch.handler(
      createHarness({
        meetings: [meetingRow],
        searchActionRows: [
          { meeting_id: MEETING_ID, title: 'Chuan bi bao gia' },
          { meeting_id: MEETING_ID, title: 'Gui hop dong' },
        ],
      }).ctx,
      { q: 'hop dong', limit: 10 },
    );
    expect(searchOut.items).toHaveLength(1);
    expect(searchOut.items[0]).toMatchObject({
      meetingId: MEETING_ID,
      meetingStartedAt: '2026-06-10T03:00:00.000Z',
      field: 'action',
      snippet: 'Gui hop dong',
    });

    const myOut = await mcpMyMeetings.handler(
      createHarness({ meetings: [meetingRow], myMeetingActionRows: [] }, { actor: memberActor(), role: 'member' }).ctx,
      { limit: 10 },
    );
    expect(myOut.meetings[0]?.startedAt).toBe('2026-06-10T03:00:00.000Z');
    expect(myOut.meetings[0]?.publishedAt).toBe('2026-06-10T04:15:00.000Z');
  });
});

describe('bounded linesOf and single-pass decisionLinesOf (#11277)', () => {
  it('handles huge multi-thousand-line summaries in bounded work while keeping exact truncated semantics', () => {
    const huge = Array.from({ length: 20_000 }, (_, i) => `Dong tom tat so ${i + 1}`).join('\n');
    const started = performance.now();
    const out = linesOf(huge, MCP_SUMMARY_LINES_MAX);
    const elapsed = performance.now() - started;
    expect(out.lines).toHaveLength(MCP_SUMMARY_LINES_MAX);
    expect(out.lines[0]).toBe('Dong tom tat so 1');
    expect(out.lines[MCP_SUMMARY_LINES_MAX - 1]).toBe(`Dong tom tat so ${MCP_SUMMARY_LINES_MAX}`);
    expect(out.truncated).toBe(true);
    expect(elapsed).toBeLessThan(1000);
  });

  it('does not mark truncated when trailing lines after max are blank or invisible-only, and guards non-finite max', () => {
    const text = ['Dong 1', 'Dong 2', '', '   ', '\u200b\u200c', '\r'].join('\r\n');
    expect(linesOf(text, 2)).toEqual({ lines: ['Dong 1', 'Dong 2'], truncated: false });
    expect(linesOf('Dong 1', Number.NaN)).toEqual({ lines: [], truncated: true });
    expect(linesOf('', Number.NaN)).toEqual({ lines: [], truncated: false });
  });

  it('marks truncated when a line exceeds MCP_LINE_MAX even when the boundary character is a space', () => {
    const exact = 'a'.repeat(MCP_LINE_MAX);
    expect(linesOf(exact, 5)).toEqual({ lines: [exact], truncated: false });

    const spaceAtBoundary = `${'a'.repeat(MCP_LINE_MAX)} tail`;
    const cut = linesOf(spaceAtBoundary, 5);
    expect(cut.lines).toEqual([exact]);
    expect(cut.truncated).toBe(true);
  });

  it('normalizes decisions in a single pass and sets cut on dropped empty strings or overlong lines', () => {
    expect(decisionLinesOf('not-an-array')).toEqual({ lines: [], cut: false });
    expect(decisionLinesOf([123, null, 'Chot gia'])).toEqual({ lines: ['Chot gia'], cut: false });
    expect(decisionLinesOf(['Chot gia', '   \u200b  '])).toEqual({ lines: ['Chot gia'], cut: true });

    const overlongWithSpace = `${'b'.repeat(MCP_LINE_MAX)} extra`;
    const cut = decisionLinesOf([overlongWithSpace]);
    expect(cut.lines).toEqual(['b'.repeat(MCP_LINE_MAX)]);
    expect(cut.cut).toBe(true);
  });
});

describe('mcp-search.ts invisible format chars and NFD snippet hardening (#11277)', () => {
  it('ignores ZWSP, soft hyphen, and BiDi format chars in foldChar so words stay intact during search folding', () => {
    expect(foldQuery('chi\u200bết kh\u00adấu')).toEqual(['chiet', 'khau']);
    expect(foldQuery('qu\u202eyết đ\ufeffịnh')).toEqual(['quyet', 'dinh']);
    expect(tokenize('chi\u200bết kh\u00adấu').map((t) => t.word)).toEqual(['chiet', 'khau']);

    const line = 'Giảm chi\u200bết kh\u00adấu cho khách hàng';
    const hit = matchLine(line, ['chiet', 'khau']);
    expect(hit).not.toBeNull();
    expect(line.slice(hit!.start, hit!.end)).toBe('chi\u200bết');
  });

  it('guards snippetAround against NaN, Infinity, negative, inverted, and out-of-range indices', () => {
    const line = `${'tu '.repeat(120)}chiet khau${' sau'.repeat(120)}`;
    for (const [start, end] of [
      [Number.NaN, Number.NaN],
      [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
      [-50, -10],
      [line.length + 500, line.length + 600],
      [200, 100],
      [200, Number.NaN],
      [150.7, 160.9],
    ] as const) {
      const out = snippetAround(line, start, end);
      expect(out.length).toBeGreaterThan(0);
      expect(out.length).toBeLessThanOrEqual(MCP_SNIPPET_MAX);
    }
  });

  it('steps past leading NFD combining marks at slice boundaries so snippets never attach orphaned diacritics to ellipsis', () => {
    // NFD Vietnamese "tiếng" = t + i + e + U+0302 + U+0301 + n + g, repeated with no spaces to force mid-word cuts.
    const unit = 'tie\u0302\u0301ng';
    const line = unit.repeat(80);
    for (let offset = 0; offset < unit.length; offset += 1) {
      const start = 180 + offset;
      const out = snippetAround(line, start, start + unit.length);
      expect(out.length).toBeLessThanOrEqual(MCP_SNIPPET_MAX);
      expect(out.startsWith('…')).toBe(true);
      const afterEllipsis = out.slice(1);
      expect(/^\p{M}/u.test(afterEllipsis), `offset ${offset}: ${JSON.stringify(afterEllipsis.slice(0, 8))}`).toBe(false);
    }
  });

  it('handles pathological combining-mark runs safely within MCP_SNIPPET_MAX', () => {
    const zalgo = `a${'\u0301'.repeat(400)}b`;
    const out = snippetAround(zalgo, 200, 205);
    expect(out.length).toBeLessThanOrEqual(MCP_SNIPPET_MAX);
    const afterEllipsis = out.startsWith('…') ? out.slice(1) : out;
    expect(/^\p{M}/u.test(afterEllipsis)).toBe(false);
  });
});
