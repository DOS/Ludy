// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/links.ts (#11479):
//   1. Deterministic server clock (clockNow(ctx) from ./transcript.ts) across UTC+7 midnight boundaries
//   2. meetingLinkList retention/read gate (preserving [] for non-readers/expired), PDPL erased/duplicate filtering, and bounded meeting_link reads
//   3. Post-lock target re-verification in meetingLinkAdd, Lock DAG ordering, lowercase UUID normalization, and NOT_FOUND/MODULE_OFF error mapping
//   4. Bounded transcript_segment / incremental scan buffer / deal unnest cap (200) and case-insensitive UUID deduplication
//   5. Safe ISO timestamp serialization (zero RangeError) and Unicode/NFC hygiene with padded target window in meetingLinkTargets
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
import {
  MEETING_LINK_TARGETS_MAX,
  TRANSCRIPT_SEGMENTS_MAX,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  MEETING_LINK_DEAL_UNNEST_MAX,
  MEETING_LINK_LIST_MAX,
  MEETING_LINK_TARGETS_PARTY_SCAN_MAX,
  buildBoundedTranscriptScan,
  meetingLinkAdd,
  meetingLinkList,
  meetingLinkProjectCard,
  meetingLinkRemove,
  meetingLinkSuggest,
  meetingLinkTargets,
  meetingsOfTarget,
  safeIsoTimestamp,
  safeOptionalIsoTimestamp,
} from '../src/links.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const MEETING_ID = '00000000-0000-4000-8000-000000000301';
const LINK_ID = '00000000-0000-4000-8000-000000000401';
const LINK_ID_2 = '00000000-0000-4000-8000-000000000402';
const PARTY_A = '00000000-0000-4000-8000-000000000501';
const PARTY_B = '00000000-0000-4000-8000-000000000502';
const DEAL_A = '00000000-0000-4000-8000-000000000601';
const DEAL_B = '00000000-0000-4000-8000-000000000602';
const PROJECT_A = '00000000-0000-4000-8000-000000000701';
const PROJECT_B = '00000000-0000-4000-8000-000000000702';
const EVENT_A = '00000000-0000-4000-8000-000000000801';

// 16:30Z on 2026-12-20 is 23:30 on 2026-12-20 in Vietnam (UTC+7).
const VN_BEFORE_MIDNIGHT = new Date('2026-12-20T16:30:00.000Z');
// 17:30Z on 2026-12-20 is 00:30 on 2026-12-21 in Vietnam (UTC+7).
const VN_AFTER_MIDNIGHT = new Date('2026-12-20T17:30:00.000Z');

interface HarnessOpts {
  orgId?: string;
  actor?: QueryContext['actor'];
  role?: MemberRole | null;
  now?: Date | undefined;
  execute?: (sqlText: string, compiled: CompiledQuery, events: string[]) => unknown[] | Promise<unknown[]>;
  queryHandler?: (name: string, input: unknown, events: string[]) => Promise<Lookup<unknown>>;
}

function createLinksHarness(opts: HarnessOpts = {}) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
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
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ').trim();
        const rows = opts.execute ? await opts.execute(normalized, compiled, events) : [];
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
  const actor: QueryContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor,
    role: opts.role === undefined ? ('member' as const) : opts.role,
    trx,
    query: async <O = unknown>(name: string, input: unknown): Promise<Lookup<O>> =>
      track(async () => {
        events.push(`query:${name}`);
        queryCalls.push({ name, input });
        if (opts.queryHandler) return (await opts.queryHandler(name, input, events)) as Lookup<O>;
        return { status: 'not_installed' as const, module: name.split('.')[0] ?? 'unknown' };
      }),
    audit: (facts: Record<string, unknown>) => {
      events.push('audit');
      audits.push(facts);
    },
    reviserOf: () => null,
    agent: null,
  };
  if (opts.now !== undefined) {
    baseCtx.now = opts.now;
  }

  return {
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
    queries,
    events,
    queryCalls,
    audits,
    getMaxInFlight: () => maxInFlight,
  };
}

describe('links.ts hardening (#11479)', () => {
  describe('deterministic server clock (clockNow(ctx))', () => {
    it('enforces ctx.now retention boundary in meetingLinkAdd, meetingLinkRemove, and meetingLinkSuggest', async () => {
      const openRow = { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' };

      // After VN midnight (2026-12-21 VN): text_day <= vnDay(now) -> MEETING_NOT_FOUND
      const expiredAdd = createLinksHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) => (sqlText.includes('from ludy_meetings.meeting ') ? [openRow] : []),
      });
      await expect(
        meetingLinkAdd.handler(expiredAdd.commandCtx, { meetingId: MEETING_ID, kind: 'party', targetId: PARTY_A }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const expiredRemove = createLinksHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) => (sqlText.includes('from ludy_meetings.meeting ') ? [openRow] : []),
      });
      await expect(
        meetingLinkRemove.handler(expiredRemove.commandCtx, { meetingId: MEETING_ID, linkId: LINK_ID }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const expiredSuggest = createLinksHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) => (sqlText.includes('from ludy_meetings.meeting ') ? [openRow] : []),
      });
      await expect(
        meetingLinkSuggest.handler(expiredSuggest.queryCtx, { meetingId: MEETING_ID }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      // Before VN midnight (2026-12-20 VN): text_day > vnDay(now) -> passes retention gate
      const liveSuggest = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => (sqlText.includes('from ludy_meetings.meeting ') ? [openRow] : []),
      });
      const res = await meetingLinkSuggest.handler(liveSuggest.queryCtx, { meetingId: MEETING_ID });
      expect(res).toEqual({ tainted: true, ai: 'off', parties: [], deals: [] });
      expect(liveSuggest.getMaxInFlight()).toBe(1);
    });

    it('passes vnDay(clockNow(ctx)) to retention predicates in meetingsOfTarget, meetingLinkProjectCard, and meetingLinkTargets', async () => {
      const targetHarness = createLinksHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.party')) return [{ id: PARTY_A }];
          return [];
        },
      });
      await meetingsOfTarget.handler(targetHarness.queryCtx, { kind: 'party', targetId: PARTY_A });
      const targetJoin = targetHarness.queries.find((q) => q.sql.toLowerCase().includes('text_retention_date'));
      expect(targetJoin?.parameters).toContain('2026-12-21');

      const cardHarness = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        queryHandler: async (name) =>
          name === 'projects.project.titles'
            ? { status: 'ok', value: [{ id: PROJECT_A, name: 'Dự án A' }] }
            : { status: 'not_installed', module: 'projects' },
      });
      await meetingLinkProjectCard.handler(cardHarness.queryCtx, { projectId: PROJECT_A });
      const cardJoin = cardHarness.queries.find((q) => q.sql.toLowerCase().includes('text_retention_date'));
      expect(cardJoin?.parameters).toContain('2026-12-20');

      const pickerHarness = createLinksHarness({
        now: VN_AFTER_MIDNIGHT,
        queryHandler: async () => ({ status: 'ok', value: [] }),
      });
      await meetingLinkTargets.handler(pickerHarness.queryCtx, {});
      const pickerSql = pickerHarness.queries.find((q) => q.sql.toLowerCase().includes('text_retention_date'));
      expect(pickerSql?.parameters).toContain('2026-12-21');
    });
  });

  describe('meetingLinkList PDPL hygiene, retention gate, and bounds', () => {
    it('returns [] for non-readers or retention-expired meetings without querying meeting_link or party', async () => {
      const hiddenHarness = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: () => [],
      });
      expect(await meetingLinkList.handler(hiddenHarness.queryCtx, { meetingId: MEETING_ID.toUpperCase() })).toEqual([]);
      expect(hiddenHarness.queries).toHaveLength(1);
      expect(hiddenHarness.queries[0]!.parameters).toContain(MEETING_ID);

      const expiredHarness = createLinksHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) =>
          sqlText.includes('from ludy_meetings.meeting ')
            ? [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }]
            : [],
      });
      expect(await meetingLinkList.handler(expiredHarness.queryCtx, { meetingId: MEETING_ID })).toEqual([]);
      expect(expiredHarness.queries).toHaveLength(1);
    });

    it('filters party lookups by erased_at IS NULL and duplicate_of IS NULL, bounds meeting_link, and normalizes UUIDs', async () => {
      const h = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link')) {
            return [
              {
                id: LINK_ID,
                meeting_id: MEETING_ID,
                party_id: PARTY_A.toUpperCase(),
                deal_id: null,
                calendar_event_id: null,
                project_id: null,
                created_by: RECORDER_ID,
                created_at: '2026-12-20T10:00:00.000Z',
              },
              {
                id: LINK_ID_2,
                meeting_id: MEETING_ID,
                party_id: PARTY_B,
                deal_id: null,
                calendar_event_id: null,
                project_id: null,
                created_by: RECORDER_ID,
                created_at: 'not-a-valid-date',
              },
              {
                id: '00000000-0000-4000-8000-000000000403',
                meeting_id: MEETING_ID,
                party_id: null,
                deal_id: null,
                calendar_event_id: EVENT_A.toUpperCase(),
                project_id: null,
                created_by: RECORDER_ID,
                created_at: new Date(Number.NaN),
              },
            ];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            // Only active PARTY_A returned; PARTY_B is erased/merged and excluded by SQL filters.
            return [{ id: PARTY_A, name: 'Khách hàng Hợp Lệ' }];
          }
          if (sqlText.includes('from ludy_kernel.calendar_event')) {
            return [{ id: EVENT_A, title: 'Lịch hẹn khách' }];
          }
          return [];
        },
      });

      const list = await meetingLinkList.handler(h.queryCtx, { meetingId: MEETING_ID.toUpperCase() });
      expect(list).toHaveLength(3);
      expect(list[0]).toMatchObject({ id: LINK_ID, label: 'Khách hàng Hợp Lệ', createdAt: '2026-12-20T10:00:00.000Z' });
      expect(list[1]).toMatchObject({ id: LINK_ID_2, label: null, createdAt: '' });
      expect(list[2]).toMatchObject({ kind: 'calendar_event', label: 'Lịch hẹn khách', createdAt: '' });

      const linkQuery = h.queries.find((q) => q.sql.toLowerCase().includes('meeting_link'));
      expect(linkQuery?.sql.toLowerCase()).toContain('limit');
      expect(linkQuery?.parameters).toContain(MEETING_LINK_LIST_MAX);

      const partyQuery = h.queries.find((q) => q.sql.toLowerCase().includes('ludy_kernel') && q.sql.toLowerCase().includes('party'));
      const partySql = partyQuery?.sql.toLowerCase().replaceAll('"', '') ?? '';
      expect(partySql).toContain('erased_at is null');
      expect(partySql).toContain('duplicate_of is null');
      expect(partyQuery?.parameters).toContain(PARTY_A);
      expect(h.getMaxInFlight()).toBe(1);
    });
  });

  describe('post-lock target re-check, UUID lock normalization, and error mapping', () => {
    it('normalizes uppercase UUIDs for locks/queries/audits and re-verifies checkTarget after acquiring locks in Lock DAG order', async () => {
      let dealCheckCount = 0;
      const h = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText, _compiled, events) => {
          if (sqlText.includes('pg_advisory_xact_lock')) {
            events.push('lock:dy_bundle');
            return [];
          }
          if (sqlText.includes('for no key update')) {
            events.push('lock:meeting');
            return [{ id: MEETING_ID }];
          }
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            events.push('open_meeting');
            return [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          if (sqlText.includes('insert into ludy_meetings.meeting_link')) {
            events.push('insert_link');
            return [
              {
                id: LINK_ID,
                meeting_id: MEETING_ID,
                party_id: null,
                deal_id: DEAL_A,
                calendar_event_id: null,
                project_id: null,
                created_by: RECORDER_ID,
                created_at: '2026-12-20T12:00:00.000Z',
              },
            ];
          }
          return [];
        },
        queryHandler: async (name) => {
          if (name === 'crm.deal.get') {
            dealCheckCount += 1;
            return { status: 'ok', value: { id: DEAL_A } };
          }
          return { status: 'not_installed', module: 'crm' };
        },
      });

      const added = await meetingLinkAdd.handler(h.commandCtx, {
        meetingId: MEETING_ID.toUpperCase(),
        kind: 'deal',
        targetId: DEAL_A.toUpperCase(),
      });
      expect(added).toMatchObject({ id: LINK_ID, meetingId: MEETING_ID, kind: 'deal', targetId: DEAL_A });
      expect(dealCheckCount).toBe(2);

      // Lock DAG: pre-lock checks -> lockDyBundleMeeting -> lockMeeting -> post-lock recordedMeeting -> post-lock checkTarget -> insert
      expect(h.events.slice(0, 6)).toEqual([
        'open_meeting',
        'query:crm.deal.get',
        'lock:dy_bundle',
        'lock:meeting',
        'open_meeting',
        'query:crm.deal.get',
      ]);

      const advisoryQuery = h.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      expect(advisoryQuery?.parameters).toContain(`meetings.dy_bundle:${ORG_ID}:${MEETING_ID}`);
      const lockMeetingQuery = h.queries.find((q) => q.sql.toLowerCase().includes('for no key update'));
      expect(lockMeetingQuery?.parameters).toContain(MEETING_ID);
      expect(h.queryCalls.every((c) => (c.input as { dealId: string }).dealId === DEAL_A)).toBe(true);
      expect(h.audits).toEqual([{ meetingId: MEETING_ID, linkId: LINK_ID, kind: 'deal', targetId: DEAL_A }]);
      expect(meetingLinkAdd.target?.({ meetingId: MEETING_ID.toUpperCase(), kind: 'deal', targetId: DEAL_A })).toEqual({
        type: 'meetings.meeting',
        id: MEETING_ID,
      });
      expect(h.getMaxInFlight()).toBe(1);
    });

    it('rejects when target disappears while waiting on locks (post-lock checkTarget)', async () => {
      let partyChecks = 0;
      const h = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText, _compiled, events) => {
          if (sqlText.includes('for no key update')) {
            events.push('lock:meeting');
            return [{ id: MEETING_ID }];
          }
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            partyChecks += 1;
            // Exists pre-lock, erased/merged by the time post-lock re-check runs.
            return partyChecks === 1 ? [{ id: PARTY_A }] : [];
          }
          if (sqlText.includes('insert into ludy_meetings.meeting_link')) {
            events.push('insert_link');
          }
          return [];
        },
      });

      await expect(
        meetingLinkAdd.handler(h.commandCtx, {
          meetingId: MEETING_ID.toUpperCase(),
          kind: 'party',
          targetId: PARTY_A.toUpperCase(),
        }),
      ).rejects.toMatchObject({ code: 'LINK_TARGET_NOT_FOUND', status: 404 });
      expect(partyChecks).toBe(2);
      expect(h.events).not.toContain('insert_link');
    });

    it('maps NOT_FOUND to LINK_TARGET_NOT_FOUND and MODULE_OFF to PROJECT_LINK_UNAVAILABLE / DEAL_LINK_UNAVAILABLE', async () => {
      const openMeetingOnly = (sqlText: string) =>
        sqlText.includes('from ludy_meetings.meeting ')
          ? [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }]
          : [];

      const projectNotFound = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: openMeetingOnly,
        queryHandler: async () => {
          throw new DomainError('NOT_FOUND', 404, 'Not found');
        },
      });
      await expect(
        meetingLinkAdd.handler(projectNotFound.commandCtx, { meetingId: MEETING_ID, kind: 'project', targetId: PROJECT_A }),
      ).rejects.toMatchObject({ code: 'LINK_TARGET_NOT_FOUND', status: 404 });

      const dealNotFound = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: openMeetingOnly,
        queryHandler: async () => {
          throw new DomainError('NOT_FOUND', 404, 'Not found');
        },
      });
      await expect(
        meetingLinkAdd.handler(dealNotFound.commandCtx, { meetingId: MEETING_ID, kind: 'deal', targetId: DEAL_A }),
      ).rejects.toMatchObject({ code: 'LINK_TARGET_NOT_FOUND', status: 404 });

      const projectModuleOff = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: openMeetingOnly,
        queryHandler: async () => {
          throw new DomainError('MODULE_OFF', 404, 'Projects off');
        },
      });
      await expect(
        meetingLinkAdd.handler(projectModuleOff.commandCtx, { meetingId: MEETING_ID, kind: 'project', targetId: PROJECT_A }),
      ).rejects.toMatchObject({ code: 'PROJECT_LINK_UNAVAILABLE', status: 400 });

      const dealModuleOff = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: openMeetingOnly,
        queryHandler: async () => {
          throw new DomainError('MODULE_OFF', 404, 'CRM off');
        },
      });
      await expect(
        meetingLinkAdd.handler(dealModuleOff.commandCtx, { meetingId: MEETING_ID, kind: 'deal', targetId: DEAL_A }),
      ).rejects.toMatchObject({ code: 'DEAL_LINK_UNAVAILABLE', status: 400 });
    });

    it('drops stale project and deal links when module query throws generic NOT_FOUND', async () => {
      const makeStaleDrop = (kind: 'deal' | 'project', oldTarget: string, newTarget: string) =>
        createLinksHarness({
          now: VN_BEFORE_MIDNIGHT,
          execute: (sqlText) => {
            if (sqlText.includes('for no key update')) return [{ id: MEETING_ID }];
            if (sqlText.includes('from ludy_meetings.meeting ')) {
              return [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
            }
            if (sqlText.includes('from ludy_meetings.meeting_link') && sqlText.includes('is not null')) {
              return [kind === 'deal' ? { id: LINK_ID, deal_id: oldTarget } : { id: LINK_ID, project_id: oldTarget }];
            }
            if (sqlText.includes('insert into ludy_meetings.meeting_link')) {
              return [
                {
                  id: LINK_ID_2,
                  meeting_id: MEETING_ID,
                  party_id: null,
                  deal_id: kind === 'deal' ? newTarget : null,
                  calendar_event_id: null,
                  project_id: kind === 'project' ? newTarget : null,
                  created_by: RECORDER_ID,
                  created_at: '2026-12-20T12:00:00.000Z',
                },
              ];
            }
            return [];
          },
          queryHandler: async (_name, input) => {
            const id = (input as { id?: string; dealId?: string }).id ?? (input as { dealId?: string }).dealId;
            if (id === oldTarget) throw new DomainError('NOT_FOUND', 404, 'Gone');
            return { status: 'ok', value: { id: newTarget } };
          },
        });

      const dealDrop = makeStaleDrop('deal', DEAL_A, DEAL_B);
      const addedDeal = await meetingLinkAdd.handler(dealDrop.commandCtx, { meetingId: MEETING_ID, kind: 'deal', targetId: DEAL_B });
      expect(addedDeal.targetId).toBe(DEAL_B);
      expect(dealDrop.audits[0]).toMatchObject({ droppedLinkId: LINK_ID, droppedTargetId: DEAL_A, reason: 'DEAL_DELETED', removed: true });

      const projectDrop = makeStaleDrop('project', PROJECT_A, PROJECT_B);
      const addedProject = await meetingLinkAdd.handler(projectDrop.commandCtx, { meetingId: MEETING_ID, kind: 'project', targetId: PROJECT_B });
      expect(addedProject.targetId).toBe(PROJECT_B);
      expect(projectDrop.audits[0]).toMatchObject({ droppedLinkId: LINK_ID, droppedTargetId: PROJECT_A, reason: 'PROJECT_NOT_OPEN', removed: true });
    });

    it('normalizes uppercase meetingId and linkId in meetingLinkRemove', async () => {
      const h = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('for no key update')) return [{ id: MEETING_ID }];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          if (sqlText.includes('select * from ludy_meetings.meeting_link')) {
            return [
              {
                id: LINK_ID,
                meeting_id: MEETING_ID,
                party_id: PARTY_A,
                deal_id: null,
                calendar_event_id: null,
                project_id: null,
                created_by: RECORDER_ID,
                created_at: '2026-12-20T12:00:00.000Z',
              },
            ];
          }
          return [];
        },
      });

      const res = await meetingLinkRemove.handler(h.commandCtx, {
        meetingId: MEETING_ID.toUpperCase(),
        linkId: LINK_ID.toUpperCase(),
      });
      expect(res).toEqual({ meetingId: MEETING_ID, linkId: LINK_ID, removed: true });
      expect(h.audits).toEqual([{ meetingId: MEETING_ID, linkId: LINK_ID, kind: 'party', targetId: PARTY_A, removed: true }]);
      const advisoryQuery = h.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      expect(advisoryQuery?.parameters).toContain(`meetings.dy_bundle:${ORG_ID}:${MEETING_ID}`);
    });
  });

  describe('bounded transcript/deal scans and case-insensitive dedupe', () => {
    it('buildBoundedTranscriptScan stops incrementally at maxUnits without splitting UTF-16 surrogate pairs', () => {
      expect(buildBoundedTranscriptScan([], 100)).toBe('');
      expect(buildBoundedTranscriptScan([{ text: 'hello' }, { text: 'world' }], 100)).toBe('hello world');

      // Surrogate pair '🚀' (2 UTF-16 code units) placed right across the boundary (index 9 and 10 when maxUnits = 10).
      const atBoundary = buildBoundedTranscriptScan(
        [{ text: '1234' }, { text: '5678🚀tail' }, { text: 'never reached' }],
        10,
      );
      // '1234' (4) + ' ' (1) + '5678' (4) = 9; index 9 would be high surrogate of '🚀', so trimmed to length 9.
      expect(atBoundary).toBe('1234 5678');
      expect(atBoundary.length).toBe(9);
    });

    it('bounds meeting_link, transcript_segment, and unnest open deals at 200 and deduplicates uppercase/lowercase UUIDs in meetingLinkSuggest', async () => {
      let unnestTitlesParam: unknown = null;
      const manyOpenDeals = Array.from({ length: 260 }, (_, idx) => ({
        id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        title: `Goi ke toan ${idx + 1}`,
        partyId: PARTY_A,
        partyName: 'Công ty Alpha',
        stageKind: 'open',
      }));

      const h = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText, compiled) => {
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_link')) {
            return [{ party_id: PARTY_B.toUpperCase(), deal_id: null }];
          }
          if (sqlText.includes('from ludy_meetings.transcript_segment') && !sqlText.includes('order by')) {
            return [{ id: 'seg-1' }];
          }
          if (sqlText.includes('from ludy_meetings.transcript_segment')) {
            return [{ text: 'Công ty Alpha và gói kế toán 1' }];
          }
          if (sqlText.includes('select ludy_kernel.search_fold(') && sqlText.includes('as body')) {
            return [{ body: 'cong ty alpha va goi ke toan 1' }];
          }
          if (sqlText.includes('from ludy_kernel.party')) {
            return [{ id: PARTY_A.toUpperCase(), name: 'Công ty Alpha', folded: 'cong ty alpha' }];
          }
          if (sqlText.includes('from unnest(')) {
            unnestTitlesParam = compiled.parameters[0];
            return [{ i: '1', folded: 'goi ke toan 1' }];
          }
          return [];
        },
        queryHandler: async (name) => {
          if (name === 'crm.party.deals') {
            return { status: 'ok', value: manyOpenDeals };
          }
          if (name === 'crm.contact.meeting_facts') {
            return {
              status: 'ok',
              value: {
                contacts: [
                  // Already linked (case-insensitively matches PARTY_B.toUpperCase()) -> omitted from parties, deals still kept
                  {
                    partyId: PARTY_B,
                    contactName: 'Đã gắn',
                    deals: [{ dealId: manyOpenDeals[0]!.id.toUpperCase(), title: 'Goi ke toan 1' }],
                  },
                  // Also named in transcript (PARTY_A vs PARTY_A.toUpperCase()) -> merged mentions, not duplicated
                  {
                    partyId: PARTY_A,
                    contactName: 'Công ty Alpha',
                    deals: [{ dealId: manyOpenDeals[0]!.id, title: 'Goi ke toan 1' }],
                  },
                ],
              },
            };
          }
          return { status: 'not_installed', module: 'crm' };
        },
      });

      const suggested = await meetingLinkSuggest.handler(h.queryCtx, { meetingId: MEETING_ID.toUpperCase() });
      expect(suggested.parties).toEqual([{ partyId: PARTY_A, name: 'Công ty Alpha', mentions: 1, invited: true }]);
      expect(suggested.deals).toHaveLength(1);
      expect(suggested.deals[0]!.dealId.toLowerCase()).toBe(manyOpenDeals[0]!.id);

      const linkQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_link"'));
      expect(linkQuery?.parameters).toContain(MEETING_LINK_LIST_MAX);

      const segQuery = h.queries.find(
        (q) => q.sql.toLowerCase().includes('transcript_segment') && q.sql.toLowerCase().includes('order by'),
      );
      expect(segQuery?.parameters).toContain(TRANSCRIPT_SEGMENTS_MAX);

      expect(Array.isArray(unnestTitlesParam)).toBe(true);
      expect((unnestTitlesParam as string[]).length).toBe(MEETING_LINK_DEAL_UNNEST_MAX);
      // Stopped querying crm.party.deals after hitting MEETING_LINK_DEAL_UNNEST_MAX (1 call instead of 2)
      expect(h.queryCalls.filter((c) => c.name === 'crm.party.deals')).toHaveLength(1);
      expect(h.getMaxInFlight()).toBe(1);
    });

    it('matches publishedCountsOf case-insensitively and survives invalid started_at dates without RangeError', async () => {
      const h = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_meetings.meeting_link as l')) {
            return [
              {
                meeting_id: MEETING_ID.toUpperCase(),
                title: 'Họp ngày lỗi',
                started_at: 'not-a-timestamp',
                visibility: 'org',
              },
            ];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ meeting_id: MEETING_ID, decisions: ['Chốt giá', '   ', 'Chốt lịch'] }];
          }
          if (sqlText.includes('from ludy_meetings.action_item')) {
            return [
              {
                meeting_id: MEETING_ID.toUpperCase(),
                id: '00000000-0000-4000-8000-000000000901',
                title: 'Gửi hợp đồng',
                who_drafted: 'Lan',
                who_parsed: RECORDER_ID,
                when_drafted: 'thứ sáu',
                when_parsed: null,
                status: 'suggested',
                task_id: null,
                task_status: null,
                task_due: null,
                seat_title: null,
                seat_holder: null,
              },
            ];
          }
          return [];
        },
        queryHandler: async (name) =>
          name === 'projects.project.titles'
            ? { status: 'ok', value: [{ id: PROJECT_A, name: 'Dự án A' }] }
            : { status: 'not_installed', module: 'projects' },
      });

      const card = await meetingLinkProjectCard.handler(h.queryCtx, { projectId: PROJECT_A.toUpperCase() });
      expect(card).toEqual([
        {
          meetingId: MEETING_ID.toUpperCase(),
          title: 'Họp ngày lỗi',
          startedAt: null,
          visibility: 'org',
          decisions: 2,
          openItems: 1,
        },
      ]);
      expect(h.getMaxInFlight()).toBe(1);

      const byTargetHarness = createLinksHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.party')) return [{ id: PARTY_A }];
          if (sqlText.includes('from ludy_meetings.meeting_link as l')) {
            return [
              {
                link_id: LINK_ID,
                meeting_id: MEETING_ID.toUpperCase(),
                title: 'Họp by_target ngày lỗi',
                started_at: new Date(Number.NaN),
                status: 'ready',
                visibility: 'org',
                recorder_user_id: RECORDER_ID,
              },
            ];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ meeting_id: MEETING_ID, decisions: ['Chốt 1'] }];
          }
          return [];
        },
      });
      const byTarget = await meetingsOfTarget.handler(byTargetHarness.queryCtx, { kind: 'party', targetId: PARTY_A.toUpperCase() });
      expect(byTarget).toEqual([
        {
          linkId: LINK_ID,
          meetingId: MEETING_ID.toUpperCase(),
          title: 'Họp by_target ngày lỗi',
          startedAt: null,
          status: 'ready',
          visibility: 'org',
          recorderUserId: RECORDER_ID,
          decisions: 1,
          openItems: 0,
        },
      ]);
      expect(byTargetHarness.getMaxInFlight()).toBe(1);
    });
  });

  describe('safe ISO timestamps and meetingLinkTargets Unicode/NFC hygiene', () => {
    it('safeOptionalIsoTimestamp and safeIsoTimestamp never throw RangeError on malformed values', () => {
      expect(safeOptionalIsoTimestamp('2026-12-20T05:06:07Z')).toBe('2026-12-20T05:06:07.000Z');
      expect(safeOptionalIsoTimestamp(new Date('2026-12-20T05:06:07Z'))).toBe('2026-12-20T05:06:07.000Z');
      expect(safeOptionalIsoTimestamp(0)).toBe('1970-01-01T00:00:00.000Z');
      expect(safeOptionalIsoTimestamp('invalid-date')).toBeNull();
      expect(safeOptionalIsoTimestamp(new Date(Number.NaN))).toBeNull();
      expect(safeOptionalIsoTimestamp(null)).toBeNull();
      expect(safeOptionalIsoTimestamp(undefined)).toBeNull();
      expect(safeIsoTimestamp('invalid-date')).toBe('');
      expect(safeIsoTimestamp(new Date(Number.NaN))).toBe('');
    });

    it('strips invisible/BiDi/control chars, normalizes NFC, and uses a padded SQL window so invisible-only rows do not starve valid targets', async () => {
      // 25 invisible-only rows followed by 20 valid rows: padded window (60) ensures all 20 valid customers still appear.
      const invisibleParties = Array.from({ length: 25 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        name: '\u200B\u202E\u0007\u034F',
      }));
      const validParties = Array.from({ length: MEETING_LINK_TARGETS_MAX + 5 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 100).padStart(12, '0')}`,
        // NFD decomposed Vietnamese + BiDi/zero-width control characters
        name: i === 0 ? `Co\u0302ng ty \u202E\u200B${'a'.repeat(190)}🚀tail` : `Khách ${i}`,
      }));

      const h = createLinksHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: () => [...invisibleParties, ...validParties],
        queryHandler: async (name) =>
          name === 'projects.project.extension_link_targets'
            ? {
                status: 'ok',
                value: [
                  { id: PROJECT_A, name: '\u200B\u202E\u0000' },
                  { id: PROJECT_B, name: 'Du\u031B\u0323 a\u0301n \u202EWeb\n2026' },
                  { id: PROJECT_B.toUpperCase(), name: 'Duplicate uppercase id' },
                ],
              }
            : { status: 'not_installed', module: 'projects' },
      });

      const targets = await meetingLinkTargets.handler(h.queryCtx, {});
      expect(targets.projects).toEqual([{ id: PROJECT_B, name: 'Dự án Web 2026' }]);
      expect(targets.parties).toHaveLength(MEETING_LINK_TARGETS_MAX);
      expect(targets.parties[0]!.name.startsWith('Công ty ')).toBe(true);
      expect(targets.parties[0]!.name.length).toBeLessThanOrEqual(200);
      expect(targets.parties[0]!.name).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);

      const partySql = h.queries.find((q) => q.sql.toLowerCase().includes('ludy_kernel.party'));
      expect(partySql?.sql.toLowerCase()).toContain("btrim(p.name) <> ''");
      expect(partySql?.parameters).toContain(MEETING_LINK_TARGETS_PARTY_SCAN_MAX);
      expect(h.getMaxInFlight()).toBe(1);
    });
  });
});
