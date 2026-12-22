// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/brief.ts (#11524):
//   1. Deterministic server clock (clockNow(ctx) from ./transcript.ts) threaded to openMeeting and previousMeetingOf
//   2. Bounded meeting_link scans (BRIEF_LINKS_SCAN_MAX), chunked readablePartiesOf batches, and capped crm.deal.get probes
//   3. Canonical lowercase pg_advisory_xact_lock on briefStart and briefStoreLines + case-normalized UUID deduplication
//   4. Safe date/timestamp parsing in briefDailyFacts (from/to validation, from >= to short-circuit) and Date/string driver values
//   5. Zero/signed-zero deal amount normalization and invisible/BiDi decision stripping via stripUnsafeUnicode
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
import { afterEach, describe, expect, it } from 'vitest';
import type { Database, MemberRole } from '@ludy/db';
import { BRIEF_DECISIONS_MAX, SIGNAL_PARTIAL_VIEW_CODE } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  BRIEF_DEAL_PROBES_MAX,
  BRIEF_FEATURE,
  BRIEF_LINKS_SCAN_MAX,
  BRIEF_PARTIES_BATCH_MAX,
  BRIEF_START_LOCK_PREFIX,
  BRIEF_STORE_LINES_LOCK_PREFIX,
  briefDailyFacts,
  briefFacts,
  briefFactsOf,
  briefStart,
  briefStartLockKey,
  briefStoreLines,
  briefStoreLinesLockKey,
  capDeals,
  dedupeUuidList,
  normalizeDealAmount,
  parseFiniteTimestamp,
  safeOptionalIso,
  sourceDecisionsOf,
  stageNamesOnce,
} from '../src/brief.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const MEETING_ID = '00000000-0000-4000-8000-000000000301';
const PREV_MEETING_ID = '00000000-0000-4000-8000-000000000201';
const AGENDA_ID = '00000000-0000-4000-8000-000000000401';
const SERIES_ID = '00000000-0000-4000-8000-000000000501';
const RUN_ID = '00000000-0000-7000-8000-000000000901';
const DIGEST_HEX = 'a'.repeat(64);

const partyId = (n: number): string => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const dealId = (n: number): string => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const connId = (n: number): string => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const itemId = (n: number): string => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// 16:30Z on 2026-12-20 is 23:30 on 2026-12-20 in Vietnam (UTC+7).
const VN_BEFORE_MIDNIGHT = new Date('2026-12-20T16:30:00.000Z');
// 17:30Z on 2026-12-20 is 00:30 on 2026-12-21 in Vietnam (UTC+7).
const VN_AFTER_MIDNIGHT = new Date('2026-12-20T17:30:00.000Z');

interface MockAgendaRow {
  id: string;
  external_id: string;
  starts_at: Date | string;
  meeting_id: string | null;
  series_id: string | null;
}

interface MockBriefState {
  openMeetings?: Map<string, { id: string; recorder_user_id: string; text_day: string | null }>;
  meetingTargets?: Map<string, { series_id: string | null; at: Date | string }>;
  agendaById?: Map<string, { series_id: string | null; starts_at: Date | string; meeting_id: string | null }>;
  dailyAgendaRows?: MockAgendaRow[];
  previousMeeting?: { id: string; title: string; at: Date | string } | null;
  publishedDecisions?: unknown;
  openItems?: Array<Record<string, unknown>>;
  linksByMeeting?: Map<string, Array<{ party_id: string | null; deal_id: string | null }>>;
  readableParties?: Map<string, { id: string; name: string; version: number }>;
  storeLinesResult?: boolean;
  digestHex?: string;
}

interface HarnessOpts {
  orgId?: string;
  actor?: QueryContext['actor'];
  role?: MemberRole | null;
  now?: Date | undefined;
  omitNow?: boolean;
  memberVy?: QueryContext['memberVy'];
  onAdvisoryLock?: (key: string) => void;
  queryHandler?: (name: string, input: unknown) => Promise<Lookup<unknown>>;
}

function createBriefHarness(state: MockBriefState = {}, opts: HarnessOpts = {}) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const queryCalls: Array<{ name: string; input: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      await Promise.resolve();
      return await fn();
    } finally {
      inFlight -= 1;
    }
  };

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> =>
      track(async () => {
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ');

        if (normalized.includes('pg_advisory_xact_lock')) {
          const lockKey = typeof compiled.parameters[0] === 'string' ? compiled.parameters[0] : '';
          events.push(`advisory_lock:${lockKey}`);
          opts.onAdvisoryLock?.(lockKey);
          return { rows: [] as R[] };
        }

        if (normalized.includes('morning_brief_lines_store')) {
          events.push('store_lines');
          return { rows: [{ stored: state.storeLinesResult ?? true }] as R[] };
        }

        if (normalized.includes('morning_brief_digest_of')) {
          events.push('digest');
          return { rows: [{ digest: state.digestHex ?? DIGEST_HEX }] as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('text_retention_date::text')) {
          events.push('open_meeting');
          const id = typeof compiled.parameters[1] === 'string' ? compiled.parameters[1].toLowerCase() : '';
          const row = state.openMeetings?.get(id);
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('series_id = $2')) {
          events.push('previous_meeting');
          return { rows: (state.previousMeeting ? [state.previousMeeting] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('coalesce(started_at, created_at)')) {
          events.push('meeting_target');
          const id = typeof compiled.parameters[1] === 'string' ? compiled.parameters[1].toLowerCase() : '';
          const row = state.meetingTargets?.get(id);
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.calendar_agenda') && normalized.includes('external_id')) {
          events.push('daily_agenda');
          return { rows: (state.dailyAgendaRows ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.calendar_agenda')) {
          events.push('agenda_target');
          const id = typeof compiled.parameters[1] === 'string' ? compiled.parameters[1].toLowerCase() : '';
          const row = state.agendaById?.get(id);
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_result')) {
          events.push('meeting_result');
          if (state.publishedDecisions === undefined) return { rows: [] as R[] };
          return { rows: [{ decisions: state.publishedDecisions }] as R[] };
        }

        if (normalized.includes('from ludy_meetings.action_item')) {
          events.push('open_items');
          return { rows: (state.openItems ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_link')) {
          events.push('meeting_link');
          const id = typeof compiled.parameters[1] === 'string' ? compiled.parameters[1].toLowerCase() : '';
          const rows = state.linksByMeeting?.get(id) ?? [];
          return { rows: rows as R[] };
        }

        if (normalized.includes('from ludy_kernel.party')) {
          events.push('readable_parties');
          const requestedIds = compiled.parameters.slice(1).filter((p): p is string => typeof p === 'string');
          const rows: Array<{ id: string; name: string; version: number }> = [];
          for (const id of requestedIds) {
            const found = state.readableParties?.get(id.toLowerCase());
            if (found) rows.push(found);
          }
          return { rows: rows as R[] };
        }

        return { rows: [] as R[] };
      }),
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
  const actor: QueryContext['actor'] = opts.actor ?? { type: 'user', userId: USER_ID, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor,
    role: opts.role === undefined ? ('member' as const) : opts.role,
    trx,
    query: async <O = unknown>(name: string, input: unknown): Promise<Lookup<O>> =>
      track(async () => {
        events.push(`query:${name}`);
        queryCalls.push({ name, input });
        if (opts.queryHandler) return (await opts.queryHandler(name, input)) as Lookup<O>;
        return { status: 'not_installed' as const, module: name.split('.')[0] ?? 'unknown' };
      }),
    run: async <O = unknown>(name: string, input: unknown): Promise<O> => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      return { runId: RUN_ID } as O;
    },
    audit: (facts: Record<string, unknown>) => {
      events.push('audit');
      audits.push(facts);
    },
    reviserOf: () => null,
    agent: null,
  };
  if (opts.memberVy !== undefined) {
    baseCtx.memberVy = opts.memberVy;
  }
  if (!opts.omitNow && opts.now !== undefined) {
    baseCtx.now = opts.now;
  }

  return {
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
    trx,
    queries,
    events,
    runCalls,
    queryCalls,
    audits,
    getMaxInFlight: () => maxInFlight,
  };
}

afterEach(() => {
  setSummaryEnabled(true);
});

describe('brief.ts exported helpers and contracts (#11524)', () => {
  it('preserves BRIEF_FEATURE, capDeals, and stageNamesOnce exports', async () => {
    expect(BRIEF_FEATURE).toBe('meetings.brief');
    expect(capDeals(['a', 'b'], null)).toEqual({ kept: ['a', 'b'], more: false });
    const names = stageNamesOnce({ query: (async () => ({ status: 'not_installed', module: 'crm' })) as QueryContext['query'] });
    expect((await names()).size).toBe(0);
  });

  it('builds canonical lowercase advisory lock keys and deduplicates UUID lists case-insensitively', () => {
    expect(briefStartLockKey(` ${ORG_ID.toUpperCase()} `, ` ${USER_ID.toUpperCase()} `)).toBe(
      `${BRIEF_START_LOCK_PREFIX}:${ORG_ID}:${USER_ID}`,
    );
    expect(briefStoreLinesLockKey(ORG_ID.toUpperCase(), USER_ID.toUpperCase(), MEETING_ID.toUpperCase())).toBe(
      `${BRIEF_STORE_LINES_LOCK_PREFIX}:${ORG_ID}:${USER_ID}:${MEETING_ID}`,
    );
    expect(dedupeUuidList([itemId(1).toUpperCase(), ` ${itemId(1)} `, itemId(2).toUpperCase(), '', '   ', itemId(2)])).toEqual([
      itemId(1),
      itemId(2),
    ]);
  });

  it('normalizes signed/padded zero amounts to null while preserving positive decimal strings', () => {
    expect(normalizeDealAmount('0')).toBeNull();
    expect(normalizeDealAmount('0.00')).toBeNull();
    expect(normalizeDealAmount('-0')).toBeNull();
    expect(normalizeDealAmount('-0.00')).toBeNull();
    expect(normalizeDealAmount('+0')).toBeNull();
    expect(normalizeDealAmount('+0.000')).toBeNull();
    expect(normalizeDealAmount(' 0.00 ')).toBeNull();
    expect(normalizeDealAmount('   ')).toBeNull();
    expect(normalizeDealAmount('')).toBeNull();
    expect(normalizeDealAmount(null)).toBeNull();
    expect(normalizeDealAmount(undefined)).toBeNull();
    expect(normalizeDealAmount('15000000.50')).toBe('15000000.50');
    expect(normalizeDealAmount(' 0.01 ')).toBe('0.01');
  });

  it('strips BiDi/zero-width/control chars and excludes invisible-only entries in sourceDecisionsOf', () => {
    expect(
      sourceDecisionsOf([
        '\u200B\u202E\uFEFF',
        '\u0000\u001F\t\n',
        '\u{E0001}\u{E007F}\u034F',
        '\u202EChốt giá 100tr\u200B',
        '  Ký hợp đồng\u00AD trước thứ Sáu  ',
        123,
        null,
      ]),
    ).toEqual(['Chốt giá 100tr', 'Ký hợp đồng trước thứ Sáu']);
    expect(sourceDecisionsOf(null)).toEqual([]);
  });

  it('validates timestamps safely for both Date instances and ISO strings without TypeError/RangeError', () => {
    const iso = '2026-12-20T09:00:00.000Z';
    expect(parseFiniteTimestamp(new Date(iso), 'bad').toISOString()).toBe(iso);
    expect(parseFiniteTimestamp(iso, 'bad').toISOString()).toBe(iso);
    expect(safeOptionalIso(new Date(iso))).toBe(iso);
    expect(safeOptionalIso('2026-12-20T16:00:00+07:00')).toBe(iso);
    expect(safeOptionalIso(new Date(Number.NaN))).toBeNull();
    expect(safeOptionalIso('not-a-date')).toBeNull();
    expect(safeOptionalIso(null)).toBeNull();
    expect(() => parseFiniteTimestamp('not-a-date', 'Invalid date')).toThrow(DomainError);
    try {
      parseFiniteTimestamp(new Date(Number.NaN), 'Invalid date');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('INVALID');
      expect((error as DomainError).status).toBe(400);
    }
  });
});

describe('1. Deterministic server clock (clockNow(ctx)) across Vietnam midnight (#11524)', () => {
  it('honors ctx.now in openMeeting and previousMeetingOf for briefFactsOf and briefFacts', async () => {
    const baseState: MockBriefState = {
      openMeetings: new Map([[MEETING_ID, { id: MEETING_ID, recorder_user_id: USER_ID, text_day: '2026-12-21' }]]),
      meetingTargets: new Map([[MEETING_ID, { series_id: SERIES_ID, at: '2026-12-20T08:00:00.000Z' }]]),
      previousMeeting: { id: PREV_MEETING_ID, title: 'Buổi trước', at: '2026-12-13T08:00:00.000Z' },
      publishedDecisions: ['Chốt tiến độ Q1'],
    };

    const beforeMidnight = createBriefHarness(baseState, { now: VN_BEFORE_MIDNIGHT });
    const brief = await briefFacts.handler(beforeMidnight.queryCtx, { meetingId: MEETING_ID, agendaId: null });
    expect(brief.empty).toBe(false);
    expect(brief.previous?.startedAt).toBe('2026-12-13T08:00:00.000Z');
    const prevSql = beforeMidnight.queries.find((q) => q.sql.toLowerCase().includes('text_retention_date >'));
    expect(prevSql).toBeDefined();
    expect(prevSql?.parameters).toContain('2026-12-20');
    expect(beforeMidnight.getMaxInFlight()).toBe(1);

    // After Vietnam midnight (2026-12-21), text_retention_date = 2026-12-21 is expired -> 404 MEETING_NOT_FOUND.
    const afterMidnight = createBriefHarness(baseState, { now: VN_AFTER_MIDNIGHT });
    await expect(briefFactsOf(afterMidnight.queryCtx, { meetingId: MEETING_ID, agendaId: null })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
  });

  it('threads ctx.now for agenda linked meeting retention and still works when ctx.now is omitted', async () => {
    const agendaState: MockBriefState = {
      openMeetings: new Map([[MEETING_ID, { id: MEETING_ID, recorder_user_id: USER_ID, text_day: '2026-12-21' }]]),
      agendaById: new Map([[AGENDA_ID, { series_id: SERIES_ID, starts_at: '2026-12-21T02:00:00.000Z', meeting_id: MEETING_ID }]]),
      previousMeeting: { id: PREV_MEETING_ID, title: 'Buổi trước', at: new Date('2026-12-14T02:00:00.000Z') },
      publishedDecisions: ['Chốt ngân sách'],
    };

    // Linked meeting expired at VN_AFTER_MIDNIGHT -> falls back cleanly to unrecorded agenda + previousMeetingOf(now = 2026-12-21).
    const expiredHarness = createBriefHarness(agendaState, { now: VN_AFTER_MIDNIGHT });
    const brief = await briefFactsOf(expiredHarness.queryCtx, { meetingId: null, agendaId: AGENDA_ID });
    expect(brief.decisions).toEqual(['Chốt ngân sách']);
    const prevSql = expiredHarness.queries.find((q) => q.sql.toLowerCase().includes('text_retention_date >'));
    expect(prevSql?.parameters).toContain('2026-12-21');
    // Meeting link scan should only query PREV_MEETING_ID because expired MEETING_ID degraded to null.
    const linkQueries = expiredHarness.queries.filter((q) => q.sql.toLowerCase().includes('meeting_link'));
    expect(linkQueries).toHaveLength(1);
    expect(linkQueries[0]?.parameters[1]).toBe(PREV_MEETING_ID);

    // Omitting now on a plain QueryContext shape works without error.
    const noNowHarness = createBriefHarness(
      {
        openMeetings: new Map([[MEETING_ID, { id: MEETING_ID, recorder_user_id: USER_ID, text_day: null }]]),
        meetingTargets: new Map([[MEETING_ID, { series_id: null, at: new Date('2026-12-20T08:00:00.000Z') }]]),
      },
      { omitNow: true },
    );
    const emptyBrief = await briefFactsOf(
      { trx: noNowHarness.trx, orgId: ORG_ID, query: noNowHarness.queryCtx.query },
      { meetingId: MEETING_ID, agendaId: null },
    );
    expect(emptyBrief.empty).toBe(true);
  });
});

describe('2. Bounded meeting_link scans, chunked readablePartiesOf, and capped crm.deal.get (#11524)', () => {
  it('applies explicit LIMIT BRIEF_LINKS_SCAN_MAX and chunks readablePartiesOf sequentially without FOR SHARE', async () => {
    const links = Array.from({ length: BRIEF_PARTIES_BATCH_MAX + 5 }, (_, idx) => ({
      party_id: partyId(idx + 1),
      deal_id: null,
    }));
    const targetParty = partyId(BRIEF_PARTIES_BATCH_MAX + 3);
    const harness = createBriefHarness(
      {
        openMeetings: new Map([[MEETING_ID, { id: MEETING_ID, recorder_user_id: USER_ID, text_day: null }]]),
        meetingTargets: new Map([[MEETING_ID, { series_id: null, at: new Date('2026-12-20T08:00:00.000Z') }]]),
        linksByMeeting: new Map([[MEETING_ID, links]]),
        readableParties: new Map([[targetParty, { id: targetParty, name: 'Công ty An Khang', version: 4 }]]),
      },
      {
        now: VN_BEFORE_MIDNIGHT,
        queryHandler: async (name) => {
          if (name === 'crm.deal.list') {
            return {
              status: 'ok',
              value: {
                items: [
                  { id: dealId(1), title: 'Gói A', amount: '-0.00', stageId: 'st-1', expectedClose: null },
                  { id: dealId(2), title: 'Gói B', amount: ' 0.00 ', stageId: 'st-1', expectedClose: null },
                  { id: dealId(3), title: 'Gói C', amount: ' 25000000 ', stageId: 'st-1', expectedClose: '2026-12-31' },
                ],
                next: null,
              },
            };
          }
          if (name === 'crm.stage.list') {
            return { status: 'ok', value: [{ id: 'st-1', name: 'Báo giá' }] };
          }
          return { status: 'not_installed', module: name.split('.')[0] ?? 'other' };
        },
      },
    );

    const brief = await briefFactsOf(harness.queryCtx, { meetingId: MEETING_ID, agendaId: null });
    expect(brief.customer).toEqual({ partyId: targetParty, name: 'Công ty An Khang' });
    expect(brief.deals).toEqual([
      { id: dealId(1), title: 'Gói A', stage: 'Báo giá', amount: null, expectedClose: null },
      { id: dealId(2), title: 'Gói B', stage: 'Báo giá', amount: null, expectedClose: null },
      { id: dealId(3), title: 'Gói C', stage: 'Báo giá', amount: '25000000', expectedClose: '2026-12-31' },
    ]);

    const linkSql = harness.queries.find((q) => q.sql.toLowerCase().includes('meeting_link'));
    expect(linkSql?.sql.toLowerCase()).toContain('limit');
    expect(linkSql?.parameters).toContain(BRIEF_LINKS_SCAN_MAX);

    const partySqls = harness.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_kernel"."party"'));
    expect(partySqls).toHaveLength(2);
    expect(partySqls[0]?.sql.toLowerCase()).toContain('limit');
    expect(partySqls[0]?.parameters.at(-1)).toBe(BRIEF_PARTIES_BATCH_MAX);
    expect(partySqls[1]?.parameters.at(-1)).toBe(5);

    for (const q of harness.queries) {
      const lower = q.sql.toLowerCase();
      expect(lower).not.toContain('for share');
      expect(lower).not.toContain('for update');
    }
    expect(harness.getMaxInFlight()).toBe(1);
  });

  it('caps sequential crm.deal.get probes at BRIEF_DEAL_PROBES_MAX and deduplicates repeated deal IDs', async () => {
    const meetingLinks = [
      // Duplicate uppercase/lowercase dealId(1) should only be probed once.
      { party_id: null, deal_id: dealId(1).toUpperCase() },
      { party_id: null, deal_id: dealId(1) },
      ...Array.from({ length: 15 }, (_, idx) => ({ party_id: null, deal_id: dealId(idx + 2) })),
    ];
    const prevLinks = [
      // Duplicate from current meeting should not be probed again.
      { party_id: null, deal_id: dealId(2).toUpperCase() },
      ...Array.from({ length: 15 }, (_, idx) => ({ party_id: null, deal_id: dealId(idx + 20) })),
    ];

    const harness = createBriefHarness(
      {
        openMeetings: new Map([[MEETING_ID, { id: MEETING_ID, recorder_user_id: USER_ID, text_day: null }]]),
        meetingTargets: new Map([[MEETING_ID, { series_id: SERIES_ID, at: new Date('2026-12-20T08:00:00.000Z') }]]),
        previousMeeting: { id: PREV_MEETING_ID, title: 'Buổi trước', at: new Date('2026-12-13T08:00:00.000Z') },
        linksByMeeting: new Map([
          [MEETING_ID, meetingLinks],
          [PREV_MEETING_ID, prevLinks],
        ]),
      },
      {
        now: VN_BEFORE_MIDNIGHT,
        queryHandler: async (name) => {
          if (name === 'crm.deal.get') {
            throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'hidden');
          }
          return { status: 'not_installed', module: 'other' };
        },
      },
    );

    const brief = await briefFactsOf(harness.queryCtx, { meetingId: MEETING_ID, agendaId: null });
    expect(brief.customer).toBeNull();
    const dealGetCalls = harness.queryCalls.filter((c) => c.name === 'crm.deal.get');
    expect(dealGetCalls).toHaveLength(BRIEF_DEAL_PROBES_MAX);
    expect(harness.getMaxInFlight()).toBe(1);
  });
});

describe('3. Advisory locks on briefStart & briefStoreLines and UUID deduplication (#11524)', () => {
  it('acquires canonical lowercase pg_advisory_xact_lock in briefStart and re-checks switch under lock', async () => {
    setSummaryEnabled(false);
    const offHarness = createBriefHarness();
    await expect(briefStart.handler(offHarness.commandCtx, {})).rejects.toMatchObject({ code: 'BRIEF_OFF', status: 422 });
    expect(offHarness.events).toEqual([]);

    setSummaryEnabled(true);
    const okHarness = createBriefHarness({}, { orgId: ORG_ID.toUpperCase(), actor: { type: 'user', userId: USER_ID.toUpperCase(), aal: 'aal1' } });
    const started = await briefStart.handler(okHarness.commandCtx, {});
    expect(started).toEqual({ runId: RUN_ID });
    expect(okHarness.events).toEqual([
      `advisory_lock:${BRIEF_START_LOCK_PREFIX}:${ORG_ID}:${USER_ID}`,
      'run:kernel.member_vy.run.start',
      'audit',
    ]);

    const toggledHarness = createBriefHarness(
      {},
      {
        onAdvisoryLock: () => {
          setSummaryEnabled(false);
        },
      },
    );
    await expect(briefStart.handler(toggledHarness.commandCtx, {})).rejects.toMatchObject({ code: 'BRIEF_OFF', status: 422 });
    expect(toggledHarness.runCalls).toEqual([]);
  });

  it('acquires canonical lowercase pg_advisory_xact_lock in briefStoreLines and deduplicates sourceItemIds', async () => {
    const userHarness = createBriefHarness();
    await expect(
      briefStoreLines.handler(userHarness.commandCtx, {
        userId: USER_ID,
        meetingId: MEETING_ID,
        sourceMeetingId: PREV_MEETING_ID,
        customerPartyId: null,
        sourceItemIds: [itemId(1)],
        checkCrm: false,
        sourceKey: DIGEST_HEX,
        lines: ['Ghi chú chuẩn bị'],
        expiresAt: '2026-12-21T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(userHarness.events).toEqual([]);

    const sysHarness = createBriefHarness(
      { storeLinesResult: true },
      { orgId: ORG_ID.toUpperCase(), actor: { type: 'system', component: 'meetings.brief_daily' } },
    );
    const stored = await briefStoreLines.handler(sysHarness.commandCtx, {
      userId: USER_ID.toUpperCase(),
      meetingId: MEETING_ID.toUpperCase(),
      sourceMeetingId: PREV_MEETING_ID,
      customerPartyId: null,
      sourceItemIds: [itemId(1).toUpperCase(), itemId(1), itemId(2).toUpperCase(), itemId(2)],
      checkCrm: false,
      sourceKey: DIGEST_HEX,
      lines: ['Ghi chú chuẩn bị'],
      expiresAt: '2026-12-21T00:00:00.000Z',
    });
    expect(stored).toEqual({ stored: true, lineCount: 1 });
    expect(sysHarness.events).toEqual([
      `advisory_lock:${BRIEF_STORE_LINES_LOCK_PREFIX}:${ORG_ID}:${USER_ID}:${MEETING_ID}`,
      'store_lines',
      'audit',
    ]);
    const storeQuery = sysHarness.queries.find((q) => q.sql.toLowerCase().includes('morning_brief_lines_store'));
    expect(storeQuery?.parameters.filter((p) => p === itemId(1) || p === itemId(1).toUpperCase())).toEqual([itemId(1)]);
    expect(storeQuery?.parameters.filter((p) => p === itemId(2) || p === itemId(2).toUpperCase())).toEqual([itemId(2)]);
  });
});

describe('4 & 5. briefDailyFacts date guards, connectionIds dedupe, and invisible-decision hygiene (#11524)', () => {
  const memberVy: NonNullable<QueryContext['memberVy']> = {
    agentId: '00000000-0000-7000-8000-000000000701',
    runId: RUN_ID,
    memberUserId: USER_ID,
    role: 'member',
    module: 'meetings',
    maxRisk: 'R1',
    tainted: true,
  };

  it('rejects non-finite from/to with INVALID (400) and short-circuits from >= to without querying DB', async () => {
    const badHarness = createBriefHarness({}, { memberVy });
    await expect(
      briefDailyFacts.handler(badHarness.queryCtx, { from: 'not-a-date', to: '2026-12-21T00:00:00Z' }),
    ).rejects.toMatchObject({ code: 'INVALID', status: 400 });
    await expect(
      briefDailyFacts.handler(badHarness.queryCtx, { from: '2026-12-20T00:00:00Z', to: 'invalid' }),
    ).rejects.toMatchObject({ code: 'INVALID', status: 400 });
    expect(badHarness.queries).toHaveLength(0);

    const eqRes = await briefDailyFacts.handler(badHarness.queryCtx, {
      from: '2026-12-20T00:00:00Z',
      to: '2026-12-20T00:00:00Z',
    });
    expect(eqRes).toEqual({ items: [] });

    const reversedRes = await briefDailyFacts.handler(badHarness.queryCtx, {
      from: '2026-12-21T00:00:00Z',
      to: '2026-12-20T00:00:00Z',
    });
    expect(reversedRes).toEqual({ items: [] });
    expect(badHarness.queries).toHaveLength(0);
  });

  it('deduplicates connectionIds, handles string/Date/corrupt starts_at, and filters invisible-only decisions', async () => {
    const harness = createBriefHarness(
      {
        dailyAgendaRows: [
          // Duplicate provider occurrence: one with string +07:00 (unlinked), one with Date UTC (linked to series) -> deduped to linked row.
          { id: AGENDA_ID, external_id: 'ext-1', starts_at: '2026-12-20T16:00:00+07:00', meeting_id: null, series_id: null },
          {
            id: '00000000-0000-4000-8000-000000000402',
            external_id: 'ext-1',
            starts_at: new Date('2026-12-20T09:00:00.000Z'),
            meeting_id: null,
            series_id: SERIES_ID,
          },
          // Corrupted driver timestamp must be skipped cleanly without TypeError/RangeError.
          {
            id: '00000000-0000-4000-8000-000000000403',
            external_id: 'ext-bad',
            starts_at: 'not-a-timestamp',
            meeting_id: null,
            series_id: SERIES_ID,
          },
        ],
        agendaById: new Map([
          [
            '00000000-0000-4000-8000-000000000402',
            { series_id: SERIES_ID, starts_at: '2026-12-20T09:00:00.000Z', meeting_id: null },
          ],
        ]),
        previousMeeting: { id: PREV_MEETING_ID, title: 'Buổi trước', at: '2026-12-13T09:00:00.000Z' },
        // 8 invisible-only entries + 1 real decision -> must NOT produce omitted.decisions or inflate count.
        publishedDecisions: [
          ...Array.from({ length: BRIEF_DECISIONS_MAX }, () => '\u200B\u202E\uFEFF'),
          '\u202EChốt lịch giao hàng\u200B',
        ],
      },
      { now: VN_BEFORE_MIDNIGHT, memberVy },
    );

    const daily = await briefDailyFacts.handler(harness.queryCtx, {
      from: '2026-12-20T00:00:00+07:00',
      to: '2026-12-21T00:00:00+07:00',
      connectionIds: [connId(1).toUpperCase(), connId(1), connId(2).toUpperCase()],
    });

    expect(daily.items).toHaveLength(1);
    expect(daily.items[0]?.agendaId).toBe('00000000-0000-4000-8000-000000000402');
    expect(daily.items[0]?.startsAt).toBe('2026-12-20T09:00:00.000Z');
    expect(daily.items[0]?.brief.decisions).toEqual(['Chốt lịch giao hàng']);
    expect(daily.items[0]?.brief.omitted).toBeUndefined();

    const agendaSql = harness.queries.find((q) => q.sql.toLowerCase().includes('calendar_agenda') && q.sql.toLowerCase().includes('connection_id'));
    expect(agendaSql).toBeDefined();
    expect(agendaSql?.parameters.filter((p) => p === connId(1) || p === connId(1).toUpperCase())).toEqual([connId(1)]);
    expect(agendaSql?.parameters.filter((p) => p === connId(2) || p === connId(2).toUpperCase())).toEqual([connId(2)]);
    const digestSql = harness.queries.find((q) => q.sql.toLowerCase().includes('morning_brief_digest_of'));
    expect(digestSql).toBeDefined();
    // Digest keeps raw SQL-matching decision strings (LIMIT 8) so morning_brief_lines_store parity holds while brief.decisions is sanitized.
    expect(digestSql?.parameters[4]).toBe(
      JSON.stringify(Array.from({ length: BRIEF_DECISIONS_MAX }, () => '\u200B\u202E\uFEFF')),
    );
    expect(harness.getMaxInFlight()).toBe(1);
  });

  it('keeps brief empty when all published decisions are invisible-only strings', async () => {
    const harness = createBriefHarness(
      {
        openMeetings: new Map([[MEETING_ID, { id: MEETING_ID, recorder_user_id: USER_ID, text_day: null }]]),
        meetingTargets: new Map([[MEETING_ID, { series_id: SERIES_ID, at: '2026-12-20T08:00:00.000Z' }]]),
        previousMeeting: { id: PREV_MEETING_ID, title: 'Buổi trước', at: '2026-12-13T08:00:00.000Z' },
        publishedDecisions: ['\u200B', '\u202E\uFEFF', '\u0000\u034F'],
      },
      { now: VN_BEFORE_MIDNIGHT },
    );

    const brief = await briefFactsOf(harness.queryCtx, { meetingId: MEETING_ID, agendaId: null });
    expect(brief.decisions).toEqual([]);
    expect(brief.empty).toBe(true);
    expect(brief.omitted).toBeUndefined();
  });

  it('throws registered DomainError(INVALID, 400) when meeting or agenda row carries invalid timestamp', async () => {
    const badMeeting = createBriefHarness(
      {
        openMeetings: new Map([[MEETING_ID, { id: MEETING_ID, recorder_user_id: USER_ID, text_day: null }]]),
        meetingTargets: new Map([[MEETING_ID, { series_id: SERIES_ID, at: 'invalid-ts' }]]),
      },
      { now: VN_BEFORE_MIDNIGHT },
    );
    await expect(briefFactsOf(badMeeting.queryCtx, { meetingId: MEETING_ID, agendaId: null })).rejects.toMatchObject({
      code: 'INVALID',
      status: 400,
    });

    const badAgenda = createBriefHarness(
      {
        agendaById: new Map([[AGENDA_ID, { series_id: SERIES_ID, starts_at: new Date(Number.NaN), meeting_id: null }]]),
      },
      { now: VN_BEFORE_MIDNIGHT },
    );
    await expect(briefFactsOf(badAgenda.queryCtx, { meetingId: null, agendaId: AGENDA_ID })).rejects.toMatchObject({
      code: 'INVALID',
      status: 400,
    });
  });
});
