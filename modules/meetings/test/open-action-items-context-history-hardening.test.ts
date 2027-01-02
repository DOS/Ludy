// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/open-action-items.ts and modules/meetings/src/context-history.ts (#11491):
//   1. Deterministic server clock (clockNow(ctx) from ./transcript.ts) across UTC+7 midnight boundaries
//   2. Case-insensitive UUID canonicalization across uniqueStrings/uniqueIds, batch resolvers, resolveAuthorizedScopes, and context-history meetingId
//   3. Bounded and chunked SQL reads (strictly sequential on ctx.trx, zero Promise.all) with explicit LIMIT caps
//   4. Unicode/NFC search hygiene in wordsOf()/wordCondition() and decision sanitization in context-history.ts
//   5. Safe ISO timestamp serialization guarding heldAt, updatedAt, and startedAt against corrupt Date values (zero RangeError)
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database, MemberRole } from '@ludy/db';
import {
  CONTEXT_HISTORY_DECISIONS_MAX,
  OPEN_ACTIONS_WORDS_MAX,
} from '@ludy/kernel-contract';
import { DomainError, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  CANDIDATE_MEETINGS_MAX,
  CONTEXT_HISTORY_CURRENT_LINKS_MAX,
  CONTEXT_HISTORY_MATCHED_LINKS_MAX,
  meetingContextHistory,
  resolveAuthorizedScopes,
} from '../src/context-history.ts';
import {
  MEETING_LINKS_BATCH_LIMIT,
  TITLE_BATCH_MAX,
  canReadFilterTargets,
  openActionItemsList,
  resolveDealTitlesBatch,
  resolveMeetingLinksAndPresenceBatch,
  resolveMeetingLinksBatch,
  resolvePartyNamesBatch,
  resolveProjectTitlesBatch,
  resolveSavedTodosBatch,
  safeIsoTimestamp,
  wordCondition,
  wordsOf,
} from '../src/open-action-items.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-0000000001a1';
const MEETING_A = '00000000-0000-4000-8000-0000000003a1';
const MEETING_B = '00000000-0000-4000-8000-0000000003b2';
const MEETING_C = '00000000-0000-4000-8000-0000000003c3';
const ITEM_A = '00000000-0000-4000-8000-0000000004a1';
const PARTY_A = '00000000-0000-4000-8000-0000000005a1';
const DEAL_A = '00000000-0000-4000-8000-0000000006a1';
const PROJECT_A = '00000000-0000-4000-8000-0000000007a1';
const TODO_A = '00000000-0000-4000-8000-0000000008a1';

// 16:30Z on 2026-12-20 is 23:30 on 2026-12-20 in Vietnam (UTC+7).
const VN_BEFORE_MIDNIGHT = new Date('2026-12-20T16:30:00.000Z');
// 17:30Z on 2026-12-20 is 00:30 on 2026-12-21 in Vietnam (UTC+7).
const VN_AFTER_MIDNIGHT = new Date('2026-12-20T17:30:00.000Z');

function makeUuid(prefixHex: string, index: number): string {
  const tail = index.toString(16).padStart(10, '0');
  return `00000000-0000-4000-${prefixHex}-ab${tail}`;
}

interface HarnessOpts {
  orgId?: string;
  actor?: QueryContext['actor'];
  role?: MemberRole | null;
  now?: Date | undefined;
  execute?: (sqlText: string, compiled: CompiledQuery) => unknown[] | Promise<unknown[]>;
  queryHandler?: (name: string, input: unknown) => Promise<Lookup<unknown>>;
}

function createQueryHarness(opts: HarnessOpts = {}) {
  const queries: CompiledQuery[] = [];
  const queryCalls: Array<{ name: string; input: unknown }> = [];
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
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ').trim();
        const rows = opts.execute ? await opts.execute(normalized, compiled) : [];
        return { rows: rows as R[] };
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
        queryCalls.push({ name, input });
        if (opts.queryHandler) return (await opts.queryHandler(name, input)) as Lookup<O>;
        return { status: 'not_installed' as const, module: name.split('.')[0] ?? 'unknown' };
      }),
    reviserOf: () => null,
    agent: null,
  };
  if (opts.now !== undefined) {
    baseCtx.now = opts.now;
  }

  return {
    db,
    ctx: baseCtx as unknown as QueryContext,
    queries,
    queryCalls,
    getMaxInFlight: () => maxInFlight,
  };
}

describe('open-action-items.ts and context-history.ts hardening (#11491)', () => {
  describe('1. deterministic server clock (clockNow(ctx))', () => {
    it('binds vnDay(clockNow(ctx)) across UTC+7 midnight in openActionItemsList and survives invalid ctx.now', async () => {
      const before = createQueryHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('as total_open')) return [{ total_open: 0, overdue_count: 0 }];
          return [];
        },
      });
      await openActionItemsList.handler(before.ctx, {});
      const beforeCountQuery = before.queries.find((q) => q.sql.includes('total_open'));
      const beforeRowsQuery = before.queries.find((q) => q.sql.includes('AS held_at'));
      expect(beforeCountQuery?.parameters).toContain('2026-12-20');
      expect(beforeCountQuery?.parameters).not.toContain('2026-12-21');
      expect(beforeRowsQuery?.parameters).toContain('2026-12-20');
      expect(before.getMaxInFlight()).toBe(1);

      const after = createQueryHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('as total_open')) return [{ total_open: 0, overdue_count: 0 }];
          return [];
        },
      });
      await openActionItemsList.handler(after.ctx, {});
      const afterCountQuery = after.queries.find((q) => q.sql.includes('total_open'));
      const afterRowsQuery = after.queries.find((q) => q.sql.includes('AS held_at'));
      expect(afterCountQuery?.parameters).toContain('2026-12-21');
      expect(afterCountQuery?.parameters).not.toContain('2026-12-20');
      expect(afterRowsQuery?.parameters).toContain('2026-12-21');
      expect(after.getMaxInFlight()).toBe(1);

      const invalidClock = createQueryHarness({
        now: new Date(Number.NaN),
        execute: (sqlText) => {
          if (sqlText.includes('as total_open')) return [{ total_open: 0, overdue_count: 0 }];
          return [];
        },
      });
      const res = await openActionItemsList.handler(invalidClock.ctx, {});
      expect(res.rows).toEqual([]);
      expect(invalidClock.getMaxInFlight()).toBe(1);
    });

    it('enforces ctx.now across UTC+7 midnight for openMeeting and candidate retention in meetingContextHistory', async () => {
      const openRow = { id: MEETING_A, recorder_user_id: USER_ID, text_day: '2026-12-21' };

      // After VN midnight (2026-12-21 VN): text_day <= vnDay(now) -> MEETING_NOT_FOUND
      const expired = createQueryHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) => (sqlText.includes('text_retention_date::text') ? [openRow] : []),
      });
      await expect(meetingContextHistory.handler(expired.ctx, { meetingId: MEETING_A })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });

      // Before VN midnight (2026-12-20 VN): text_day > vnDay(now) -> passes openMeeting and binds 2026-12-20 to candidates query
      const active = createQueryHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('text_retention_date::text')) return [openRow];
          if (sqlText.includes('coalesce(started_at, created_at) as at')) return [{ at: new Date('2026-12-20T10:00:00.000Z') }];
          if (sqlText.includes('from ludy_meetings.meeting_link') && !sqlText.includes('inner join')) {
            return [{ project_id: null, party_id: PARTY_A, deal_id: null }];
          }
          if (sqlText.includes('from ludy_kernel.party')) return [{ id: PARTY_A, name: 'Khách hàng A' }];
          return [];
        },
      });
      const res = await meetingContextHistory.handler(active.ctx, { meetingId: MEETING_A });
      expect(res.meetingId).toBe(MEETING_A);
      const candidatesQuery = active.queries.find((q) => q.sql.includes('text_retention_date >'));
      expect(candidatesQuery?.parameters).toContain('2026-12-20');
      expect(candidatesQuery?.parameters).not.toContain('2026-12-21');
      expect(active.getMaxInFlight()).toBe(1);
    });

    it('throws registered MEETING_NOT_FOUND (404) if the meeting disappears between openMeeting and current timestamp read', async () => {
      const harness = createQueryHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('text_retention_date::text')) {
            return [{ id: MEETING_A, recorder_user_id: USER_ID, text_day: null }];
          }
          return [];
        },
      });
      await expect(meetingContextHistory.handler(harness.ctx, { meetingId: MEETING_A })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
    });
  });

  describe('2. case-insensitive UUID canonicalization', () => {
    it('deduplicates mixed-case UUIDs and keys batch resolver maps by lowercase UUID', async () => {
      const harness = createQueryHarness({
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.party')) {
            return [{ id: PARTY_A.toUpperCase(), name: 'Công ty Hoa Sen' }];
          }
          return [];
        },
        queryHandler: async (name) => {
          if (name === 'crm.deal.titles') {
            return { status: 'ok', value: [{ id: DEAL_A.toUpperCase(), title: 'Gói ERP', partyName: 'Hoa Sen' }] };
          }
          if (name === 'projects.project.titles') {
            return { status: 'ok', value: [{ id: PROJECT_A.toUpperCase(), name: 'Dự án ERP' }] };
          }
          return { status: 'not_installed', module: 'unknown' };
        },
      });

      const parties = await resolvePartyNamesBatch(harness.ctx, [PARTY_A.toUpperCase(), PARTY_A, ` ${PARTY_A.toUpperCase()} `]);
      expect(parties.get(PARTY_A)).toBe('Công ty Hoa Sen');
      expect(harness.queries[0]?.parameters).toContainEqual([PARTY_A]);

      const deals = await resolveDealTitlesBatch(harness.ctx, [DEAL_A.toUpperCase(), DEAL_A]);
      expect(deals.get(DEAL_A)).toEqual({ title: 'Gói ERP', partyName: 'Hoa Sen' });
      expect(harness.queryCalls[0]).toEqual({ name: 'crm.deal.titles', input: { dealIds: [DEAL_A] } });

      const projects = await resolveProjectTitlesBatch(harness.ctx, [PROJECT_A.toUpperCase(), PROJECT_A]);
      expect(projects.get(PROJECT_A)).toBe('Dự án ERP');
      expect(harness.queryCalls[1]).toEqual({ name: 'projects.project.titles', input: { projectIds: [PROJECT_A] } });

      const readable = await canReadFilterTargets(harness.ctx, {
        partyId: PARTY_A.toUpperCase(),
        dealId: DEAL_A.toUpperCase(),
        projectId: PROJECT_A.toUpperCase(),
      });
      expect(readable).toBe(true);
      expect(harness.getMaxInFlight()).toBe(1);
    });

    it('canonicalizes mixed-case UUIDs in resolveMeetingLinksBatch and resolveAuthorizedScopes', async () => {
      const harness = createQueryHarness({
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_meetings.meeting_link')) {
            return [
              { meeting_id: MEETING_A.toUpperCase(), party_id: PARTY_A.toUpperCase(), deal_id: null, project_id: null },
              { meeting_id: MEETING_A, party_id: null, deal_id: DEAL_A.toUpperCase(), project_id: null },
              { meeting_id: MEETING_A.toUpperCase(), party_id: null, deal_id: null, project_id: PROJECT_A.toUpperCase() },
            ];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            return [{ id: PARTY_A.toUpperCase(), name: 'Khách hàng A' }];
          }
          return [];
        },
        queryHandler: async (name) => {
          if (name === 'crm.deal.titles') {
            return { status: 'ok', value: [{ id: DEAL_A.toUpperCase(), title: 'Thương vụ A', partyName: 'Khách hàng A' }] };
          }
          if (name === 'projects.project.titles') {
            return { status: 'ok', value: [{ id: PROJECT_A.toUpperCase(), name: 'Dự án A' }] };
          }
          return { status: 'not_installed', module: 'unknown' };
        },
      });

      const links = await resolveMeetingLinksBatch(harness.ctx, [MEETING_A.toUpperCase(), MEETING_A]);
      expect(links.get(MEETING_A)).toEqual([
        { kind: 'party', id: PARTY_A, name: 'Khách hàng A' },
        { kind: 'deal', id: DEAL_A, name: 'Thương vụ A' },
        { kind: 'project', id: PROJECT_A, name: 'Dự án A' },
      ]);

      const scopes = await resolveAuthorizedScopes(
        harness.ctx,
        [PROJECT_A.toUpperCase(), PROJECT_A],
        [DEAL_A.toUpperCase(), DEAL_A],
        [PARTY_A.toUpperCase(), PARTY_A],
      );
      expect(scopes).toEqual([
        { kind: 'project', targetId: PROJECT_A, label: 'Dự án A' },
        { kind: 'deal', targetId: DEAL_A, label: 'Thương vụ A' },
        { kind: 'party', targetId: PARTY_A, label: 'Khách hàng A' },
      ]);
      expect(harness.getMaxInFlight()).toBe(1);
    });

    it('canonicalizes uppercase input.meetingId in target(), SQL queries, and returned payload of meetingContextHistory', async () => {
      const upperMeetingId = MEETING_A.toUpperCase();
      expect(meetingContextHistory.target?.({ meetingId: upperMeetingId })).toEqual({
        type: 'meetings.meeting',
        id: MEETING_A,
      });

      const harness = createQueryHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('text_retention_date::text')) {
            return [{ id: MEETING_A, recorder_user_id: USER_ID, text_day: null }];
          }
          if (sqlText.includes('coalesce(started_at, created_at) as at')) {
            return [{ at: new Date('2026-12-20T10:00:00.000Z') }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link as l inner join')) {
            return [{ id: MEETING_B.toUpperCase(), title: 'Họp trước', at: new Date('2026-12-19T10:00:00.000Z') }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('where org_id = $1 and meeting_id = $2')) {
            return [{ project_id: null, party_id: PARTY_A.toUpperCase(), deal_id: null }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('meeting_id in')) {
            return [{ meeting_id: MEETING_B.toUpperCase(), project_id: null, party_id: PARTY_A.toUpperCase(), deal_id: null }];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            return [{ id: PARTY_A.toUpperCase(), name: 'Khách hàng Hoa Sen' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ meeting_id: MEETING_B.toUpperCase(), decisions: ['Chốt điều khoản'] }];
          }
          return [];
        },
      });

      const res = await meetingContextHistory.handler(harness.ctx, { meetingId: upperMeetingId });
      expect(res.meetingId).toBe(MEETING_A);
      expect(res.scopes).toEqual([{ kind: 'party', targetId: PARTY_A, label: 'Khách hàng Hoa Sen' }]);
      expect(res.meetings).toHaveLength(1);
      expect(res.meetings[0]?.meetingId).toBe(MEETING_B);
      for (const q of harness.queries) {
        expect(q.parameters).not.toContain(upperMeetingId);
      }
      expect(harness.getMaxInFlight()).toBe(1);
    });
  });

  describe('3. bounded and chunked SQL reads (strictly sequential on ctx.trx)', () => {
    it('chunks resolveMeetingLinksBatch by TITLE_BATCH_MAX (50) with explicit LIMIT and stops CRM calls on MODULE_OFF', async () => {
      const meetingIds = Array.from({ length: 125 }, (_, i) => makeUuid('8001', i + 1));
      const withCaseDupes = [...meetingIds, meetingIds[0]!.toUpperCase(), meetingIds[60]!.toUpperCase()];
      const linkBatchSizes: number[] = [];
      const linkLimits: number[] = [];
      let crmCalls = 0;

      const harness = createQueryHarness({
        execute: (sqlText, compiled) => {
          if (sqlText.includes('from ludy_meetings.meeting_link')) {
            const idsParam = compiled.parameters.find((p): p is string[] => Array.isArray(p)) ?? [];
            linkBatchSizes.push(idsParam.length);
            const lastParam = compiled.parameters[compiled.parameters.length - 1];
            if (typeof lastParam === 'number') linkLimits.push(lastParam);
            return idsParam.map((mid, idx) => ({
              meeting_id: mid,
              party_id: null,
              deal_id: makeUuid('8002', linkBatchSizes.length * 100 + idx),
              project_id: null,
            }));
          }
          return [];
        },
        queryHandler: async (name) => {
          if (name === 'crm.deal.titles') {
            crmCalls += 1;
            throw new DomainError('MODULE_OFF', 404, 'CRM disabled');
          }
          return { status: 'not_installed', module: 'unknown' };
        },
      });

      const resolved = await resolveMeetingLinksBatch(harness.ctx, withCaseDupes);
      expect(resolved.size).toBe(0);
      expect(linkBatchSizes).toEqual([TITLE_BATCH_MAX, TITLE_BATCH_MAX, 25]);
      expect(linkLimits).toEqual([MEETING_LINKS_BATCH_LIMIT, MEETING_LINKS_BATCH_LIMIT, MEETING_LINKS_BATCH_LIMIT]);
      expect(crmCalls).toBe(1);
      expect(harness.getMaxInFlight()).toBe(1);
    });

    it('computes aggregate hasCrmLink and hasProjectLink past the 10-badge cap and honors RLS (#12554)', async () => {
      const partyIds = Array.from({ length: 10 }, (_, i) => makeUuid('9001', i + 1));
      const partyRows = partyIds.map((id, i) => ({ id, name: `Khách ${i + 1}` }));
      const dealId = makeUuid('9002', 1);
      const readableProjectId = makeUuid('9003', 1);
      const unreadableProjectId = makeUuid('9003', 2);

      const harness = createQueryHarness({
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_meetings.meeting_link')) {
            return [
              ...partyIds.map((pid) => ({ meeting_id: MEETING_A, party_id: pid, deal_id: null, project_id: null })),
              { meeting_id: MEETING_A, party_id: null, deal_id: dealId, project_id: null },
              { meeting_id: MEETING_A, party_id: null, deal_id: null, project_id: readableProjectId },
              ...partyIds.map((pid) => ({ meeting_id: MEETING_B, party_id: pid, deal_id: null, project_id: null })),
              { meeting_id: MEETING_B, party_id: null, deal_id: null, project_id: unreadableProjectId },
            ];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            return partyRows;
          }
          return [];
        },
        queryHandler: async (name) => {
          if (name === 'crm.deal.titles') {
            return { status: 'ok', value: [{ id: dealId, title: 'Thương vụ sau mốc 10', partyName: 'Khách 1' }] };
          }
          if (name === 'projects.project.titles') {
            return { status: 'ok', value: [{ id: readableProjectId, name: 'Dự án sau mốc 10' }] };
          }
          return { status: 'not_installed', module: 'unknown' };
        },
      });

      const res = await resolveMeetingLinksAndPresenceBatch(harness.ctx, [MEETING_A, MEETING_B]);
      expect(res.links.get(MEETING_A)).toHaveLength(10);
      expect(res.links.get(MEETING_A)?.every((l) => l.kind === 'party')).toBe(true);
      expect(res.presence.get(MEETING_A)).toEqual({ hasCrmLink: true, hasProjectLink: true });
      expect(res.links.get(MEETING_B)).toHaveLength(10);
      expect(res.presence.get(MEETING_B)).toEqual({ hasCrmLink: true, hasProjectLink: false });
      expect(harness.getMaxInFlight()).toBe(1);
      // Fast path (< MEETING_LINKS_BATCH_LIMIT): only one meeting_link query ran.
      expect(harness.queries.filter((q) => q.sql.toLowerCase().includes('meeting_link'))).toHaveLength(1);
    });

    it('resolves overflow presence flags past MEETING_LINKS_BATCH_LIMIT and stops on MODULE_OFF (#12554)', async () => {
      const fillerParties = Array.from({ length: MEETING_LINKS_BATCH_LIMIT }, (_, i) => makeUuid('9101', i + 1));
      const overflowDealId = makeUuid('9102', 1);
      const overflowProjectId = makeUuid('9103', 1);
      const overflowMeetingIds: string[] = [MEETING_A, MEETING_B, MEETING_C];

      const execute = (sqlText: string, compiled: CompiledQuery) => {
        if (sqlText.includes('from pg_catalog.unnest') && sqlText.includes('where exists')) {
          expect(compiled.parameters).toContain(ORG_ID);
          return [{ meeting_id: MEETING_C.toUpperCase() }];
        }
        if (sqlText.includes('select meeting_id, deal_id from ludy_meetings.meeting_link')) {
          expect(compiled.parameters).toContain(ORG_ID);
          return [{ meeting_id: MEETING_A, deal_id: overflowDealId.toUpperCase() }];
        }
        if (sqlText.includes('select meeting_id, project_id from ludy_meetings.meeting_link')) {
          expect(compiled.parameters).toContain(ORG_ID);
          return [{ meeting_id: MEETING_A, project_id: overflowProjectId.toUpperCase() }];
        }
        if (sqlText.includes('from ludy_meetings.meeting_link')) {
          return fillerParties.map((pid) => ({ meeting_id: MEETING_B, party_id: pid, deal_id: null, project_id: null }));
        }
        if (sqlText.includes('from ludy_kernel.party')) {
          // Only filler party rows for MEETING_B are erased/empty.
          return [];
        }
        return [];
      };

      const harness = createQueryHarness({
        execute,
        queryHandler: async (name, input) => {
          if (name === 'crm.deal.titles') {
            expect((input as { dealIds: string[] }).dealIds).toEqual([overflowDealId]);
            return { status: 'ok', value: [{ id: overflowDealId, title: 'Cơ hội vượt mốc', partyName: 'Khách' }] };
          }
          if (name === 'projects.project.titles') {
            expect((input as { projectIds: string[] }).projectIds).toEqual([overflowProjectId]);
            return { status: 'ok', value: [{ id: overflowProjectId, name: 'Dự án vượt mốc' }] };
          }
          return { status: 'not_installed', module: 'unknown' };
        },
      });

      const res = await resolveMeetingLinksAndPresenceBatch(harness.ctx, overflowMeetingIds);
      expect(res.presence.get(MEETING_A)).toEqual({ hasCrmLink: true, hasProjectLink: true });
      expect(res.presence.get(MEETING_B)).toBeUndefined();
      expect(res.presence.get(MEETING_C)).toEqual({ hasCrmLink: true, hasProjectLink: false });
      expect(harness.getMaxInFlight()).toBe(1);

      // resolveMeetingLinksBatch wrapper skips overflow presence queries entirely.
      const wrapperHarness = createQueryHarness({ execute });
      await resolveMeetingLinksBatch(wrapperHarness.ctx, overflowMeetingIds);
      expect(
        wrapperHarness.queries.filter((q) => q.sql.toLowerCase().includes('meeting_link')),
      ).toHaveLength(1);

      // MODULE_OFF during overflow stops further CRM/Projects lookups cleanly.
      let crmOverflowCalls = 0;
      let projectOverflowCalls = 0;
      const offHarness = createQueryHarness({
        execute,
        queryHandler: async (name) => {
          if (name === 'crm.deal.titles') {
            crmOverflowCalls += 1;
            throw new DomainError('MODULE_OFF', 404, 'CRM off');
          }
          if (name === 'projects.project.titles') {
            projectOverflowCalls += 1;
            throw new DomainError('FORBIDDEN', 403, 'Projects forbidden');
          }
          return { status: 'not_installed', module: 'unknown' };
        },
      });
      const offRes = await resolveMeetingLinksAndPresenceBatch(offHarness.ctx, overflowMeetingIds);
      expect(offRes.presence.get(MEETING_A)).toBeUndefined();
      expect(offRes.presence.get(MEETING_C)).toEqual({ hasCrmLink: true, hasProjectLink: false });
      expect(crmOverflowCalls).toBe(1);
      expect(projectOverflowCalls).toBe(1);
    });

    it('chunks resolveSavedTodosBatch by TITLE_BATCH_MAX (50), stops on MODULE_OFF, continues on NOT_FOUND, and rethrows unexpected errors', async () => {
      const itemIds = Array.from({ length: 105 }, (_, i) => makeUuid('8003', i + 1));
      const chunkSizes: number[] = [];

      const okHarness = createQueryHarness({
        queryHandler: async (name, input) => {
          expect(name).toBe('notes.meeting_handoff.action_item_todos');
          const ids = (input as { actionItemIds: string[] }).actionItemIds;
          chunkSizes.push(ids.length);
          if (chunkSizes.length === 2) {
            throw new DomainError('NOT_FOUND', 404, 'chunk empty');
          }
          return {
            status: 'ok',
            value: [
              {
                actionItemId: ids[0]!.toUpperCase(),
                todoId: TODO_A,
                revision: 1,
                status: 'open',
                dueOn: null,
                durationMinutes: null,
              },
            ],
          };
        },
      });

      const todos = await resolveSavedTodosBatch(okHarness.ctx, [...itemIds, itemIds[0]!.toUpperCase()]);
      expect(chunkSizes).toEqual([TITLE_BATCH_MAX, TITLE_BATCH_MAX, 5]);
      expect(todos.has(itemIds[0]!)).toBe(true);
      expect(todos.has(itemIds[100]!)).toBe(true);
      expect(okHarness.getMaxInFlight()).toBe(1);

      let moduleOffCalls = 0;
      const offHarness = createQueryHarness({
        queryHandler: async () => {
          moduleOffCalls += 1;
          throw new DomainError('MODULE_OFF', 404, 'Notes off');
        },
      });
      expect((await resolveSavedTodosBatch(offHarness.ctx, itemIds)).size).toBe(0);
      expect(moduleOffCalls).toBe(1);

      const boomHarness = createQueryHarness({
        queryHandler: async () => {
          throw new Error('unexpected notes failure');
        },
      });
      await expect(resolveSavedTodosBatch(boomHarness.ctx, [ITEM_A])).rejects.toThrow('unexpected notes failure');
    });

    it('applies explicit SQL LIMIT bounds to currentLinks, candidates, matchedLinkRows, and resultRows in meetingContextHistory', async () => {
      const harness = createQueryHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('text_retention_date::text')) {
            return [{ id: MEETING_A, recorder_user_id: USER_ID, text_day: null }];
          }
          if (sqlText.includes('coalesce(started_at, created_at) as at')) {
            return [{ at: new Date('2026-12-20T10:00:00.000Z') }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link as l inner join')) {
            return [{ id: MEETING_B, title: 'Buổi trước', at: new Date('2026-12-19T10:00:00.000Z') }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('where org_id = $1 and meeting_id = $2')) {
            return [{ project_id: null, party_id: PARTY_A, deal_id: null }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('meeting_id in')) {
            return [{ meeting_id: MEETING_B, project_id: null, party_id: PARTY_A, deal_id: null }];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            return [{ id: PARTY_A, name: 'Khách hàng A' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ meeting_id: MEETING_B, decisions: ['Quyết định 1'] }];
          }
          return [];
        },
      });

      const res = await meetingContextHistory.handler(harness.ctx, { meetingId: MEETING_A });
      expect(res.meetings).toHaveLength(1);
      expect(harness.getMaxInFlight()).toBe(1);

      const currentLinksQuery = harness.queries.find((q) => {
        const s = q.sql.toLowerCase().replaceAll('"', '');
        return s.includes('from ludy_meetings.meeting_link') && s.includes('meeting_id = $2');
      });
      expect(currentLinksQuery?.sql.toLowerCase()).toContain('limit');
      expect(currentLinksQuery?.parameters.at(-1)).toBe(CONTEXT_HISTORY_CURRENT_LINKS_MAX);

      const candidatesQuery = harness.queries.find((q) => q.sql.toLowerCase().includes('inner join'));
      expect(candidatesQuery?.sql.toLowerCase()).toContain('limit');
      expect(candidatesQuery?.parameters.at(-1)).toBe(CANDIDATE_MEETINGS_MAX);

      const matchedLinksQuery = harness.queries.find((q) => {
        const s = q.sql.toLowerCase().replaceAll('"', '');
        return s.includes('from ludy_meetings.meeting_link') && s.includes('meeting_id in');
      });
      expect(matchedLinksQuery?.sql.toLowerCase()).toContain('limit');
      expect(matchedLinksQuery?.parameters.at(-1)).toBe(1);
      expect(CONTEXT_HISTORY_MATCHED_LINKS_MAX).toBe(CANDIDATE_MEETINGS_MAX * CONTEXT_HISTORY_CURRENT_LINKS_MAX);

      const resultRowsQuery = harness.queries.find((q) => {
        const s = q.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ').trim();
        return s.startsWith('select meeting_id, decisions from ludy_meetings.meeting_result');
      });
      expect(resultRowsQuery?.sql.toLowerCase()).toContain('limit');
      expect(resultRowsQuery?.parameters.at(-1)).toBe(CANDIDATE_MEETINGS_MAX);
    });
  });

  describe('4. Unicode/NFC search and decision hygiene', () => {
    it('strips invisible/BiDi/control chars, NFC-normalizes, deduplicates NFD/NFC before cap, and drops invisible-only tokens in wordsOf()', () => {
      // Invisible-only input drops completely instead of poisoning strpos(...).
      expect(wordsOf('\u200B \uFEFF \u034F \u202E \u00AD \u0007')).toEqual([]);

      // NFD + NFC + case duplicates collapse to one slot, preserving all 8 distinct words.
      const nfdWord = 'ti\u0065\u0302\u0301ng';
      const nfcWord = 'tiếng';
      const query = `${nfdWord} ${nfcWord} TIẾNG \u200B\uFEFF w2 w3 w4 w5 w6 w7 w8 w9`;
      const words = wordsOf(query);
      expect(words).toHaveLength(OPEN_ACTIONS_WORDS_MAX);
      expect(words).toEqual([nfcWord, 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8']);

      // Embedded invisibles/soft-hyphen/BiDi are stripped while CJK and emoji stay intact.
      expect(wordsOf('b\u200Báo\u00AD \u202E会议 🚀')).toEqual(['báo', '会议', '🚀']);
    });

    it('binds cleaned NFC normalized term (never raw NFD/invisible word) to ludy_kernel.search_fold() in wordCondition()', () => {
      const harness = createQueryHarness();
      const rawVietnamese = 'ba\u0301o\u200B\u202E';
      const compiledPlain = sql`SELECT 1 WHERE ${wordCondition(rawVietnamese)}`.compile(harness.db);
      expect(compiledPlain.parameters).toContain('báo');
      expect(compiledPlain.parameters).not.toContain(rawVietnamese);

      const rawMixed = 'ba\u0301o\u034F会议\uFEFF';
      const compiledMixed = sql`SELECT 1 WHERE ${wordCondition(rawMixed)}`.compile(harness.db);
      expect(compiledMixed.parameters).toContain('báo会议');
      expect(compiledMixed.parameters).not.toContain(rawMixed);
    });

    it('sanitizes row.decisions via stripUnsafeUnicode in context-history.ts and excludes invisible-only decisions from counts', async () => {
      const harness = createQueryHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('text_retention_date::text')) {
            return [{ id: MEETING_A, recorder_user_id: USER_ID, text_day: null }];
          }
          if (sqlText.includes('coalesce(started_at, created_at) as at')) {
            return [{ at: new Date('2026-12-20T10:00:00.000Z') }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link as l inner join')) {
            return [
              { id: MEETING_B, title: 'Buổi có quyết định hợp lệ', at: new Date('2026-12-19T10:00:00.000Z') },
              { id: MEETING_C, title: 'Buổi chỉ có ký tự ẩn', at: new Date('2026-12-18T10:00:00.000Z') },
            ];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('where org_id = $1 and meeting_id = $2')) {
            return [{ project_id: null, party_id: PARTY_A, deal_id: null }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('meeting_id in')) {
            return [
              { meeting_id: MEETING_B, project_id: null, party_id: PARTY_A, deal_id: null },
              { meeting_id: MEETING_C, project_id: null, party_id: PARTY_A, deal_id: null },
            ];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            return [{ id: PARTY_A, name: 'Khách hàng A' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [
              {
                meeting_id: MEETING_B,
                decisions: [
                  '\u200B\uFEFF\u034F\u202E\u00AD',
                  '   ',
                  'Cho\u0302\u0301t gia\u0301 \u202E100tr\u200B',
                  'D2',
                  'D3',
                  'D4',
                  'D5',
                  'D6',
                ],
              },
              {
                meeting_id: MEETING_C,
                decisions: ['\u200B', '\uFEFF\u202E', '\u034F\u00AD'],
              },
            ];
          }
          return [];
        },
      });

      const res = await meetingContextHistory.handler(harness.ctx, { meetingId: MEETING_A });
      // MEETING_C had only invisible decisions and zero open items, so it is dropped completely.
      expect(res.meetings.map((m) => m.meetingId)).toEqual([MEETING_B]);
      expect(res.meetings[0]?.decisions).toEqual(['Chốt giá 100tr', 'D2', 'D3', 'D4', 'D5']);
      expect(res.meetings[0]?.decisions).toHaveLength(CONTEXT_HISTORY_DECISIONS_MAX);
      expect(res.meetings[0]?.decisionsCut).toBe(true);
      expect(res.totalDecisions).toBe(CONTEXT_HISTORY_DECISIONS_MAX);
    });
  });

  describe('5. safe ISO timestamp serialization', () => {
    it('returns ISO strings for valid timestamps and empty string without RangeError for invalid values', () => {
      expect(safeIsoTimestamp(new Date('2026-12-20T10:00:00.000Z'))).toBe('2026-12-20T10:00:00.000Z');
      expect(safeIsoTimestamp('2026-12-20T10:00:00Z')).toBe('2026-12-20T10:00:00.000Z');
      expect(safeIsoTimestamp(Date.UTC(2026, 11, 20, 10, 0, 0))).toBe('2026-12-20T10:00:00.000Z');
      expect(safeIsoTimestamp(new Date(Number.NaN))).toBe('');
      expect(safeIsoTimestamp('not-a-date')).toBe('');
      expect(safeIsoTimestamp('')).toBe('');
      expect(safeIsoTimestamp(null)).toBe('');
      expect(safeIsoTimestamp(undefined)).toBe('');
      expect(safeIsoTimestamp(Number.NaN)).toBe('');
      expect(safeIsoTimestamp(Number.POSITIVE_INFINITY)).toBe('');
    });

    it('guards corrupt held_at and updated_at in openActionItemsList without throwing RangeError', async () => {
      const harness = createQueryHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('as total_open')) {
            return [{ total_open: 1, overdue_count: 0 }];
          }
          if (sqlText.includes('as held_at')) {
            return [
              {
                id: ITEM_A,
                meeting_id: MEETING_A,
                meeting_title: 'Họp thử ngày hỏng',
                held_at: new Date(Number.NaN),
                title: 'Gửi báo giá',
                who_drafted: 'Lan',
                who_parsed: null,
                when_drafted: '',
                flags: [],
                effective_due: null,
                overdue: false,
                status: 'suggested',
                task_id: null,
                task_status: null,
                seat_title: null,
                seat_holder: null,
                updated_at: 'corrupt-timestamp',
                is_recorder: true,
              },
            ];
          }
          return [];
        },
      });

      const res = await openActionItemsList.handler(harness.ctx, {});
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]?.heldAt).toBe('');
      expect(res.rows[0]?.updatedAt).toBe('');
    });

    it('guards corrupt startedAt in meetingContextHistory without throwing RangeError', async () => {
      const harness = createQueryHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('text_retention_date::text')) {
            return [{ id: MEETING_A, recorder_user_id: USER_ID, text_day: null }];
          }
          if (sqlText.includes('coalesce(started_at, created_at) as at')) {
            return [{ at: new Date('2026-12-20T10:00:00.000Z') }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link as l inner join')) {
            return [{ id: MEETING_B, title: 'Họp ngày lỗi', at: new Date(Number.NaN) }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('where org_id = $1 and meeting_id = $2')) {
            return [{ project_id: null, party_id: PARTY_A, deal_id: null }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('meeting_id in')) {
            return [{ meeting_id: MEETING_B, project_id: null, party_id: PARTY_A, deal_id: null }];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            return [{ id: PARTY_A, name: 'Khách hàng A' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ meeting_id: MEETING_B, decisions: ['Quyết định giữ nguyên'] }];
          }
          return [];
        },
      });

      const res = await meetingContextHistory.handler(harness.ctx, { meetingId: MEETING_A });
      expect(res.meetings).toHaveLength(1);
      expect(res.meetings[0]?.startedAt).toBe('');
    });
  });
});
