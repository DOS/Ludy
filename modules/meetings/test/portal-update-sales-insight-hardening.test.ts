// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/portal-update.ts and modules/meetings/src/sales-insight.ts (#11534):
//   1. Strictly sequential ctx.trx queries (zero Promise.all sharing a single transaction connection)
//   2. Deterministic server clock (clockNow(ctx) from ./transcript.ts) and invalid timestamp fallback in portal-update.ts
//   3. Real Gregorian calendar validation for when_parsed, bounded JSONB scan of decisions, and lowercase project_id dedupe
//   4. Post-lock TOCTOU re-checks in salesInsightStart (recorder transfer, retention expiry, deal close/unlink) preserving FOR SHARE
//   5. salesInsightFacts Vy/AI feature gate (SUMMARY_OFF 422, VY_NOT_ALLOWED 403, AI_BUDGET_EXHAUSTED 422)
//   6. Speaker name NFC + \p{Cf}/invisible/lone-surrogate hygiene, finite non-negative timestamp clamping, and lowercase stage ID matching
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database, MemberRole } from '@ludy/db';
import { MEETING_PORTAL_UPDATE_DECISIONS_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  DECISIONS_SCAN_MAX,
  extractPortalDecisions,
  parseGregorianDay,
  portalUpdateSource,
  safeMeetingVnDay,
} from '../src/portal-update.ts';
import {
  assertSalesInsightVyAllowed,
  clampNonNegativeSeconds,
  cleanSpeakerName,
  salesInsightFacts,
  salesInsightStart,
  salesInsightStatus,
} from '../src/sales-insight.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-4000-8000-000000000301';
const PROJECT_ID_LOWER = '10000000-0000-4000-8000-000000000001';
const PROJECT_ID_UPPER = '10000000-0000-4000-8000-000000000001'.toUpperCase();
const PORTAL_LINK_ID = '20000000-0000-4000-8000-000000000001';
const DEAL_ID = '30000000-0000-4000-8000-000000000001';
const DEAL_ID_SECOND = '30000000-0000-4000-8000-000000000002';
const STAGE_ID_LOWER = '40000000-0000-4000-8000-000000000001';
const STAGE_ID_UPPER = '40000000-0000-4000-8000-000000000001'.toUpperCase();
const PARTY_ID = '50000000-0000-4000-8000-000000000001';
const ITEM_ID_1 = '60000000-0000-4000-8000-000000000001';
const ITEM_ID_2 = '60000000-0000-4000-8000-000000000002';
const ITEM_ID_3 = '60000000-0000-4000-8000-000000000003';
const SEG_ID_1 = '70000000-0000-4000-8000-000000000001';
const SEG_ID_2 = '70000000-0000-4000-8000-000000000002';
const SEG_ID_3 = '70000000-0000-4000-8000-000000000003';
const RUN_ID = '90000000-0000-7000-8000-000000000001';

// 16:30Z on 2026-12-20 is 23:30 on 2026-12-20 in Vietnam (UTC+7).
const VN_DEC_20 = new Date('2026-12-20T16:30:00.000Z');
// 17:30Z on 2026-12-20 is 00:30 on 2026-12-21 in Vietnam (UTC+7).
const VN_DEC_21 = new Date('2026-12-20T17:30:00.000Z');

interface MockState {
  openMeeting?: { id: string; recorder_user_id: string; text_day: string | null } | null;
  lockedMeeting?: { id: string; recorder_user_id: string; text_day: string | null } | null;
  meetingDetails?: {
    id: string;
    title: string;
    language: string;
    started_at: Date | string | null;
    created_at: Date | string;
  } | null;
  publishedResult?: { summary: string; decisions: unknown } | null;
  actionItems?: Array<{ id: string; title: string; when_parsed: string | null }>;
  portalAiMeta?: { ai_stopped: boolean; vy_allowed: boolean; budget_spent: boolean };
  projectLinks?: Array<{ project_id: string | null }>;
  dealLinks?: Array<{ deal_id: string | null }>;
  partyLinks?: Array<{ party_id: string | null }>;
  vyAllowed?: boolean;
  aiStopped?: boolean;
  budgetSpent?: boolean;
  hasDraftTranscript?: boolean;
  hasAnyTranscript?: boolean;
  transcriptSegments?: Array<{
    id: string;
    start_seconds: number | string;
    end_seconds: number | string;
    speaker_label: string;
    text: string;
  }>;
  meetingReaders?: Array<{ user_id: string }>;
  tenantMembers?: Array<{ user_id: string }>;
  memberProfiles?: Array<{ user_id: string; display_name: string | null }>;
  activeParties?: Array<{ id: string; name: string }>;
  expandedParties?: Array<{ name: string }>;
  onLockAcquired?: () => void;
}

interface HarnessOpts {
  actor?: QueryContext['actor'];
  role?: MemberRole | null;
  now?: Date | undefined;
  queryHandler?: (name: string, input: unknown) => Promise<Lookup<unknown>>;
}

function createHarness(state: MockState = {}, opts: HarnessOpts = {}) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const queryCalls: Array<{ name: string; input: unknown }> = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlightTrx = 0;
  let maxInFlightTrx = 0;

  const trackTrx = async <T>(fn: () => Promise<T>): Promise<T> => {
    inFlightTrx += 1;
    if (inFlightTrx > maxInFlightTrx) maxInFlightTrx = inFlightTrx;
    try {
      await Promise.resolve();
      return await fn();
    } finally {
      inFlightTrx -= 1;
    }
  };

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> =>
      trackTrx(async () => {
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ');

        if (normalized.includes('pg_advisory_xact_lock')) {
          events.push('advisory_lock');
          state.onLockAcquired?.();
          return { rows: [] as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('for share')) {
          events.push('meeting_for_share');
          const row = state.lockedMeeting !== undefined ? state.lockedMeeting : state.openMeeting;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('text_retention_date::text')) {
          events.push('open_meeting');
          const row = state.openMeeting;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('started_at')) {
          events.push('meeting_details');
          const row = state.meetingDetails;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('select language')) {
          events.push('meeting_language');
          const row = state.meetingDetails ?? { language: 'vi' };
          return { rows: (row ? [{ language: row.language }] : []) as R[] };
        }

        if (normalized.includes('update ludy_meetings.meeting')) {
          events.push('meeting_update');
          return { rows: [] as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_result')) {
          events.push('meeting_result');
          const row = state.publishedResult;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.action_item')) {
          events.push('action_item');
          return { rows: (state.actionItems ?? []) as R[] };
        }

        if (normalized.includes('as ai_stopped') && normalized.includes('as vy_allowed')) {
          events.push('portal_ai_meta');
          const meta = state.portalAiMeta ?? { ai_stopped: false, vy_allowed: true, budget_spent: false };
          return { rows: [meta] as R[] };
        }

        if (normalized.includes('ludy_kernel.ctx_vy_use() as ok')) {
          events.push('vy_use');
          return { rows: [{ ok: state.vyAllowed ?? true }] as R[] };
        }

        if (normalized.includes('global_kill_switch_on') && normalized.includes('as stopped')) {
          events.push('ai_stopped');
          return { rows: [{ stopped: state.aiStopped ?? false }] as R[] };
        }

        if (normalized.includes('ai_budget_exhausted') && normalized.includes('as spent')) {
          events.push('ai_budget');
          return { rows: [{ spent: state.budgetSpent ?? false }] as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_link') && normalized.includes('select project_id')) {
          events.push('meeting_link_project');
          return { rows: (state.projectLinks ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_link') && normalized.includes('select deal_id')) {
          events.push('meeting_link_deal');
          return { rows: (state.dealLinks ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_link') && normalized.includes('select party_id')) {
          events.push('meeting_link_party');
          return { rows: (state.partyLinks ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.transcript_segment') && normalized.includes('as present')) {
          events.push('transcript_probe');
          if (normalized.includes("stage = $3")) {
            return { rows: (state.hasDraftTranscript ? [{ present: 1 }] : []) as R[] };
          }
          const present = state.hasAnyTranscript ?? (state.transcriptSegments?.length ?? 0) > 0;
          return { rows: (present ? [{ present: 1 }] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.transcript_segment')) {
          events.push('transcript_segments');
          return { rows: (state.transcriptSegments ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_reader')) {
          events.push('meeting_reader');
          return { rows: (state.meetingReaders ?? []) as R[] };
        }

        if (normalized.includes('from ludy_kernel.tenant_member')) {
          events.push('tenant_member');
          return { rows: (state.tenantMembers ?? []) as R[] };
        }

        if (normalized.includes('ludy_kernel.member_profiles')) {
          events.push('member_profiles');
          return { rows: (state.memberProfiles ?? []) as R[] };
        }

        if (normalized.includes('from ludy_kernel.party') && normalized.includes('not in')) {
          events.push('party_expanded');
          return { rows: (state.expandedParties ?? []) as R[] };
        }

        if (normalized.includes('from ludy_kernel.party')) {
          events.push('party_roots');
          return { rows: (state.activeParties ?? []) as R[] };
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
  const actor: QueryContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor,
    role: opts.role === undefined ? ('member' as const) : opts.role,
    trx,
    query: async <O = unknown>(name: string, input: unknown): Promise<Lookup<O>> => {
      events.push(`query:${name}`);
      queryCalls.push({ name, input });
      if (opts.queryHandler) return (await opts.queryHandler(name, input)) as Lookup<O>;
      return { status: 'not_installed' as const, module: name.split('.')[0] ?? 'unknown' };
    },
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
  if (opts.now !== undefined) {
    baseCtx.now = opts.now;
  }

  return {
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
    queries,
    events,
    queryCalls,
    runCalls,
    audits,
    getMaxInFlightTrx: () => maxInFlightTrx,
  };
}

const catchDomainError = async (p: Promise<unknown>): Promise<DomainError | null> => {
  try {
    await p;
    return null;
  } catch (error: unknown) {
    return error instanceof DomainError ? error : null;
  }
};

beforeEach(() => {
  setSummaryEnabled(true);
});

afterEach(() => {
  setSummaryEnabled(false);
});

describe('portal-update.ts hardening helpers (#11534)', () => {
  it('validates real Gregorian calendar dates and rejects impossible dates like 2026-02-31', () => {
    expect(parseGregorianDay('2026-10-20')).toBe('2026-10-20');
    expect(parseGregorianDay('2024-02-29')).toBe('2024-02-29');
    expect(parseGregorianDay('2000-02-29')).toBe('2000-02-29');
    expect(parseGregorianDay('0001-01-01')).toBe('0001-01-01');
    expect(parseGregorianDay('9999-12-31')).toBe('9999-12-31');

    expect(parseGregorianDay('2026-02-31')).toBeNull();
    expect(parseGregorianDay('2026-02-29')).toBeNull();
    expect(parseGregorianDay('1900-02-29')).toBeNull();
    expect(parseGregorianDay('2026-04-31')).toBeNull();
    expect(parseGregorianDay('2026-06-31')).toBeNull();
    expect(parseGregorianDay('2026-09-31')).toBeNull();
    expect(parseGregorianDay('2026-11-31')).toBeNull();
    expect(parseGregorianDay('0000-01-01')).toBeNull();
    expect(parseGregorianDay('2026-13-01')).toBeNull();
    expect(parseGregorianDay('2026-00-10')).toBeNull();
    expect(parseGregorianDay('not-a-date')).toBeNull();
    expect(parseGregorianDay(null)).toBeNull();
    expect(parseGregorianDay(undefined)).toBeNull();
  });

  it('bounds scanning of publishedResult.decisions to DECISIONS_SCAN_MAX and stops once MEETING_PORTAL_UPDATE_DECISIONS_MAX collected', () => {
    const rawBlankPrefix: unknown[] = [
      ...Array.from({ length: DECISIONS_SCAN_MAX }, () => '   '),
      'Never scanned decision beyond cap',
    ];
    let maxReadIndex = -1;
    const proxiedBlankPrefix = new Proxy(rawBlankPrefix, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          maxReadIndex = Math.max(maxReadIndex, Number(prop));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(extractPortalDecisions(proxiedBlankPrefix)).toEqual([]);
    expect(maxReadIndex).toBe(DECISIONS_SCAN_MAX - 1);

    const rawValidMany: unknown[] = Array.from({ length: 500 }, (_, i) => `Decision ${i + 1}`);
    let maxValidReadIndex = -1;
    const proxiedValidMany = new Proxy(rawValidMany, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          maxValidReadIndex = Math.max(maxValidReadIndex, Number(prop));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const collected = extractPortalDecisions(proxiedValidMany);
    expect(collected).toHaveLength(MEETING_PORTAL_UPDATE_DECISIONS_MAX);
    expect(maxValidReadIndex).toBe(MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1);
  });

  it('guards meeting timestamps against invalid or out-of-range started_at and created_at values', () => {
    expect(safeMeetingVnDay('2026-12-20T17:30:00.000Z', '2026-12-19T00:00:00.000Z', VN_DEC_20)).toBe('2026-12-21');
    expect(safeMeetingVnDay('invalid-date', '2026-12-19T03:00:00.000Z', VN_DEC_20)).toBe('2026-12-19');
    expect(safeMeetingVnDay(null, new Date(Number.NaN), VN_DEC_20)).toBe('2026-12-20');
    expect(safeMeetingVnDay('9999-12-31T23:00:00.000Z', 'not-a-timestamp', VN_DEC_21)).toBe('2026-12-21');
  });
});

describe('portalUpdateSource sequential ctx.trx, clockNow, dates, and UUID dedupe (#11534)', () => {
  it('executes all ctx.trx queries sequentially, rejects invalid when_parsed dates, deduplicates mixed-case project_id, and preserves AI-off draft', async () => {
    const h = createHarness(
      {
        openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        meetingDetails: {
          id: MEETING_ID,
          title: 'Họp cập nhật khách hàng',
          language: 'vi',
          started_at: 'not-a-valid-timestamp',
          created_at: 'still-invalid',
        },
        publishedResult: {
          summary: 'Tóm tắt đã xuất bản.',
          decisions: ['Chốt phạm vi tuần này', 123, '   '],
        },
        actionItems: [
          { id: ITEM_ID_1, title: 'Bàn giao bản dựng', when_parsed: '2026-02-31' },
          { id: ITEM_ID_2, title: 'Kiểm thử năm nhuận', when_parsed: '2024-02-29' },
          { id: ITEM_ID_3, title: 'Ngày không tồn tại tháng 2', when_parsed: '2026-02-29' },
        ],
        portalAiMeta: { ai_stopped: true, vy_allowed: false, budget_spent: false },
        projectLinks: [{ project_id: PROJECT_ID_UPPER }, { project_id: PROJECT_ID_LOWER }],
      },
      {
        now: VN_DEC_20,
        queryHandler: async (name) => {
          if (name === 'projects.portal.link.list') {
            return {
              status: 'ok',
              value: {
                canWrite: true,
                links: [{ id: PORTAL_LINK_ID, label: 'Cổng chính', state: 'live', canManage: true }],
              },
            };
          }
          if (name === 'projects.project.get') {
            return {
              status: 'ok',
              value: { id: PROJECT_ID_LOWER, name: 'Dự án Acme', status: 'active' },
            };
          }
          return { status: 'not_installed', module: 'projects' };
        },
      },
    );

    const out = await portalUpdateSource.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(h.getMaxInFlightTrx()).toBe(1);
    expect(out.hasPublishedMinutes).toBe(true);
    expect(out.ai).toEqual({ enabled: false, reason: 'paused', estimate: null });
    expect(out.minutes?.date).toBe('2026-12-20');
    expect(out.minutes?.decisions).toEqual(['Chốt phạm vi tuần này']);
    expect(out.minutes?.items).toEqual([
      { id: ITEM_ID_1, title: 'Bàn giao bản dựng', whenDate: null },
      { id: ITEM_ID_2, title: 'Kiểm thử năm nhuận', whenDate: '2024-02-29' },
      { id: ITEM_ID_3, title: 'Ngày không tồn tại tháng 2', whenDate: null },
    ]);
    expect(out.defaultDraft).not.toBeNull();
    expect(out.defaultDraft?.bodyMd).toContain('Chốt phạm vi tuần này');
    expect(out.projects).toEqual([
      {
        projectId: PROJECT_ID_LOWER,
        projectName: 'Dự án Acme',
        links: [{ portalLinkId: PORTAL_LINK_ID, label: 'Cổng chính' }],
      },
    ]);
    const listCalls = h.queryCalls.filter((c) => c.name === 'projects.portal.link.list');
    expect(listCalls).toEqual([{ name: 'projects.portal.link.list', input: { projectId: PROJECT_ID_LOWER } }]);
  });

  it('enforces text_retention_date against deterministic clockNow(ctx) across VN midnight', async () => {
    const hExpired = createHarness(
      {
        openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
      },
      { now: VN_DEC_21 },
    );
    const err = await catchDomainError(portalUpdateSource.handler(hExpired.queryCtx, { meetingId: MEETING_ID }));
    expect(err).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(hExpired.getMaxInFlightTrx()).toBe(1);
  });
});

describe('sales-insight.ts hardening helpers (#11534)', () => {
  it('normalizes speaker names to NFC and strips \\p{Cf}, tags, CGJ, controls, and lone surrogates before deduplication', () => {
    const nfd = 'Hoa\u0300ng Minh';
    const nfcWithInvisibles = '  Hoàng\u200b\u200c\u200d\u2060\ufeff\u00ad\u034f\u{e0041}\u202e\ud800\tMinh\u0007\udfff  ';
    expect(cleanSpeakerName(nfd)).toBe('Hoàng Minh');
    expect(cleanSpeakerName(nfcWithInvisibles)).toBe('Hoàng Minh');
    expect([...new Set([nfd, nfcWithInvisibles].map(cleanSpeakerName).filter(Boolean))]).toEqual(['Hoàng Minh']);
    expect(cleanSpeakerName('\u200b\u2066\u2069\ud800\u0000\u034f   ')).toBe('');
  });

  it('clamps start_seconds and end_seconds to finite non-negative numbers', () => {
    expect(clampNonNegativeSeconds(12.5)).toBe(12.5);
    expect(clampNonNegativeSeconds('45.25')).toBe(45.25);
    expect(clampNonNegativeSeconds(0)).toBe(0);
    expect(clampNonNegativeSeconds(-5)).toBe(0);
    expect(clampNonNegativeSeconds('-10.5')).toBe(0);
    expect(clampNonNegativeSeconds(Number.NaN)).toBe(0);
    expect(clampNonNegativeSeconds('NaN')).toBe(0);
    expect(clampNonNegativeSeconds(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampNonNegativeSeconds('Infinity')).toBe(0);
    expect(clampNonNegativeSeconds('')).toBe(0);
    expect(clampNonNegativeSeconds('   ')).toBe(0);
    expect(clampNonNegativeSeconds(null)).toBe(0);
  });

  it('maps Vy refusals strictly to registered domain error codes', () => {
    expect(() => assertSalesInsightVyAllowed(null)).not.toThrow();
    try {
      assertSalesInsightVyAllowed('off');
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: 'SUMMARY_OFF', status: 422 });
    }
    try {
      assertSalesInsightVyAllowed('forbidden');
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    }
    for (const reason of ['paused', 'budget'] as const) {
      try {
        assertSalesInsightVyAllowed(reason);
        expect.unreachable();
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(DomainError);
        expect(error).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      }
    }
  });
});

describe('salesInsightStatus, salesInsightFacts, and salesInsightStart hardening (#11534)', () => {
  const openDealQueryHandler =
    (opts: { dealClosed?: boolean; stageId?: string; transcribing?: boolean } = {}) =>
    async (name: string): Promise<Lookup<unknown>> => {
      if (name === 'crm.deal.get') {
        return {
          status: 'ok',
          value: {
            id: DEAL_ID,
            title: 'Gói ERP Acme',
            stageId: opts.stageId ?? STAGE_ID_UPPER,
            stageKind: opts.dealClosed ? 'won' : 'open',
            closedAt: opts.dealClosed ? '2026-12-20T00:00:00Z' : null,
            partyId: PARTY_ID,
          },
        };
      }
      if (name === 'crm.stage.list') {
        return {
          status: 'ok',
          value: [{ id: STAGE_ID_LOWER, name: 'Thương lượng' }],
        };
      }
      if (name === 'kernel.member_vy.run.live') {
        return { status: 'ok', value: { live: opts.transcribing ?? false } };
      }
      return { status: 'not_installed', module: name.split('.')[0] ?? 'unknown' };
    };

  it('enforces Vy/AI gating in salesInsightFacts with SUMMARY_OFF (422), VY_NOT_ALLOWED (403), and AI_BUDGET_EXHAUSTED (422)', async () => {
    // Non-recorder still gets 404 MEETING_NOT_FOUND even when AI is off.
    setSummaryEnabled(false);
    const hNonRecorder = createHarness(
      { openMeeting: { id: MEETING_ID, recorder_user_id: OTHER_USER_ID, text_day: '2026-12-21' } },
      { now: VN_DEC_20 },
    );
    expect(await catchDomainError(salesInsightFacts.handler(hNonRecorder.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });

    // Recorder with summary disabled -> 422 SUMMARY_OFF before touching CRM/transcript.
    const hOff = createHarness(
      { openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' } },
      { now: VN_DEC_20, queryHandler: openDealQueryHandler() },
    );
    expect(await catchDomainError(salesInsightFacts.handler(hOff.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'SUMMARY_OFF',
      status: 422,
    });
    expect(hOff.queryCalls).toHaveLength(0);

    setSummaryEnabled(true);

    // Recorder without vy.use -> 403 VY_NOT_ALLOWED.
    const hForbidden = createHarness(
      {
        openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        vyAllowed: false,
      },
      { now: VN_DEC_20, queryHandler: openDealQueryHandler() },
    );
    expect(await catchDomainError(salesInsightFacts.handler(hForbidden.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'VY_NOT_ALLOWED',
      status: 403,
    });
    expect(hForbidden.queryCalls).toHaveLength(0);

    // Kill switch engaged -> 422 AI_BUDGET_EXHAUSTED.
    const hPaused = createHarness(
      {
        openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        vyAllowed: true,
        aiStopped: true,
      },
      { now: VN_DEC_20, queryHandler: openDealQueryHandler() },
    );
    expect(await catchDomainError(salesInsightFacts.handler(hPaused.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });

    // Budget exhausted -> 422 AI_BUDGET_EXHAUSTED.
    const hBudget = createHarness(
      {
        openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        vyAllowed: true,
        aiStopped: false,
        budgetSpent: true,
      },
      { now: VN_DEC_20, queryHandler: openDealQueryHandler() },
    );
    expect(await catchDomainError(salesInsightFacts.handler(hBudget.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
  });

  it('runs salesInsightFacts sequentially on ctx.trx, canonicalizes stage IDs, clamps timestamps, and deduplicates Unicode speaker names', async () => {
    const h = createHarness(
      {
        openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
        meetingDetails: { id: MEETING_ID, title: 'Họp bán hàng', language: 'vi', started_at: VN_DEC_20, created_at: VN_DEC_20 },
        dealLinks: [{ deal_id: DEAL_ID.toUpperCase() }, { deal_id: DEAL_ID }],
        partyLinks: [{ party_id: PARTY_ID.toUpperCase() }],
        hasDraftTranscript: true,
        transcriptSegments: [
          { id: SEG_ID_1, start_seconds: -5, end_seconds: 12, speaker_label: 'Thu Lan', text: 'Chào anh' },
          { id: SEG_ID_2, start_seconds: 'NaN', end_seconds: 'Infinity', speaker_label: 'Hoàng Minh', text: 'Báo giá nhé' },
          { id: SEG_ID_3, start_seconds: 30, end_seconds: 10, speaker_label: 'Thu Lan', text: 'Em gửi ngay' },
        ],
        meetingReaders: [{ user_id: OTHER_USER_ID }],
        tenantMembers: [{ user_id: RECORDER_ID }, { user_id: OTHER_USER_ID }],
        memberProfiles: [
          { user_id: RECORDER_ID, display_name: 'Thu\u200b Lan\ud800' },
          { user_id: OTHER_USER_ID, display_name: 'Thu  Lan\u034f' },
        ],
        activeParties: [{ id: PARTY_ID, name: 'Hoa\u0300ng Minh' }],
        expandedParties: [{ name: 'Hoàng\u202e\u200b Minh\udfff' }],
      },
      { now: VN_DEC_20, queryHandler: openDealQueryHandler({ stageId: STAGE_ID_UPPER }) },
    );

    const facts = await salesInsightFacts.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(h.getMaxInFlightTrx()).toBe(1);
    expect(facts.deal).toEqual({ id: DEAL_ID, title: 'Gói ERP Acme', stage: 'Thương lượng' });
    expect(facts.segments).toEqual([
      { id: SEG_ID_1, startSeconds: 0, endSeconds: 12, speakerLabel: 'Thu Lan', text: 'Chào anh' },
      { id: SEG_ID_2, startSeconds: 0, endSeconds: 0, speakerLabel: 'Hoàng Minh', text: 'Báo giá nhé' },
      { id: SEG_ID_3, startSeconds: 30, endSeconds: 30, speakerLabel: 'Thu Lan', text: 'Em gửi ngay' },
    ]);
    expect(facts.speakerMapping).toEqual({
      internalNames: ['Thu Lan'],
      customerNames: ['Hoàng Minh'],
    });
  });

  it('enforces deterministic clockNow(ctx) retention in salesInsightStatus', async () => {
    const hExpired = createHarness(
      { openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' } },
      { now: VN_DEC_21, queryHandler: openDealQueryHandler() },
    );
    expect(await catchDomainError(salesInsightStatus.handler(hExpired.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
  });

  it('preserves FOR SHARE lock in salesInsightStart and re-checks recorder ownership, retention, and open deal post-lock', async () => {
    // 1. Concurrent recorder transfer while waiting for lock -> 404 MEETING_NOT_FOUND, 0 runs started.
    const stateTransfer: MockState = {
      openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
      dealLinks: [{ deal_id: DEAL_ID }],
      hasAnyTranscript: true,
      onLockAcquired: () => {
        stateTransfer.lockedMeeting = { id: MEETING_ID, recorder_user_id: OTHER_USER_ID, text_day: '2026-12-21' };
      },
    };
    const hTransfer = createHarness(stateTransfer, { now: VN_DEC_20, queryHandler: openDealQueryHandler() });
    expect(await catchDomainError(salesInsightStart.handler(hTransfer.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hTransfer.events).toContain('meeting_for_share');
    expect(hTransfer.runCalls).toHaveLength(0);

    // 2. Concurrent text retention expiry under lock -> 404 MEETING_NOT_FOUND, 0 runs started.
    const stateExpire: MockState = {
      openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
      dealLinks: [{ deal_id: DEAL_ID }],
      hasAnyTranscript: true,
      onLockAcquired: () => {
        stateExpire.lockedMeeting = { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-20' };
      },
    };
    const hExpire = createHarness(stateExpire, { now: VN_DEC_20, queryHandler: openDealQueryHandler() });
    expect(await catchDomainError(salesInsightStart.handler(hExpire.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hExpire.runCalls).toHaveLength(0);

    // 3. Concurrent deal close while waiting for lock -> 409 DEAL_CLOSED, 0 runs started.
    let dealClosedNow = false;
    const stateDealClosed: MockState = {
      openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
      dealLinks: [{ deal_id: DEAL_ID }],
      hasAnyTranscript: true,
      onLockAcquired: () => {
        dealClosedNow = true;
      },
    };
    const hDealClosed = createHarness(stateDealClosed, {
      now: VN_DEC_20,
      queryHandler: (name) => openDealQueryHandler({ dealClosed: dealClosedNow })(name),
    });
    expect(await catchDomainError(salesInsightStart.handler(hDealClosed.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'DEAL_CLOSED',
      status: 409,
    });
    expect(hDealClosed.runCalls).toHaveLength(0);

    // 4. Concurrent deal unlink while waiting for lock -> 409 MEETING_NO_DEAL, 0 runs started.
    const stateDealUnlinked: MockState = {
      openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
      dealLinks: [{ deal_id: DEAL_ID }],
      hasAnyTranscript: true,
      onLockAcquired: () => {
        stateDealUnlinked.dealLinks = [];
      },
    };
    const hDealUnlinked = createHarness(stateDealUnlinked, { now: VN_DEC_20, queryHandler: openDealQueryHandler() });
    expect(await catchDomainError(salesInsightStart.handler(hDealUnlinked.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NO_DEAL',
      status: 409,
    });
    expect(hDealUnlinked.runCalls).toHaveLength(0);

    // 5. Happy path with concurrent swap to a second open deal audits the post-lock dealId and runs sequentially.
    const stateSwap: MockState = {
      openMeeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
      dealLinks: [{ deal_id: DEAL_ID }],
      hasAnyTranscript: true,
      onLockAcquired: () => {
        stateSwap.dealLinks = [{ deal_id: DEAL_ID_SECOND }];
      },
    };
    const hSwap = createHarness(stateSwap, {
      now: VN_DEC_20,
      queryHandler: async (name, input) => {
        if (name === 'crm.deal.get') {
          const dealId = (input as { dealId: string }).dealId;
          return {
            status: 'ok',
            value: {
              id: dealId,
              title: 'Deal Swap',
              stageId: STAGE_ID_LOWER,
              stageKind: 'open',
              closedAt: null,
              partyId: PARTY_ID,
            },
          };
        }
        return openDealQueryHandler()(name);
      },
    });
    const started = await salesInsightStart.handler(hSwap.commandCtx, { meetingId: MEETING_ID });
    expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(hSwap.events).toContain('advisory_lock');
    expect(hSwap.events).toContain('meeting_for_share');
    expect(hSwap.audits).toEqual([{ meetingId: MEETING_ID, runId: RUN_ID, dealId: DEAL_ID_SECOND }]);
    expect(hSwap.getMaxInFlightTrx()).toBe(1);
  });
});
