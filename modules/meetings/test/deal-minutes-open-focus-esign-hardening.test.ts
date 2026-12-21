// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/deal-minutes.ts, modules/meetings/src/open-focus.ts,
// and modules/meetings/src/minutes-esign.ts (#11340):
//   1. deal-minutes.ts: deterministic clockNow(ctx), published-content EXISTS guard, bounded meeting_result
//      and CROSS JOIN LATERAL action_item reads, dismissed filter, nullable/non-array JSONB flags guard,
//      Unicode NFC/control/BiDi/zero-width/lone-surrogate hygiene, and filter-before-slice caps
//   2. open-focus.ts: direct-user actor enforcement (MCP/agent/system/blank userId rejected), canonical
//      case-folded per-(org, user) pg_advisory_xact_lock, and pre/post-lock vyReason fail-closed gating
//   3. minutes-esign.ts: direct-user actor enforcement, ludy_kernel.tenant FOR UPDATE row lock,
//      missing-tenant 404 NOT_FOUND fail-closed checks, and accurate { enabled, previous } audit detail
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
import {
  DEAL_MINUTES_DECISIONS_MAX,
  DEAL_MINUTES_ITEMS_MAX,
  DEAL_MINUTES_LINE_CHARS,
  DEAL_MINUTES_MEETINGS_MAX,
  DEAL_MINUTES_SUMMARY_CHARS,
  type OpenFocusStatus,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  DEAL_MINUTES_DECISIONS_SCAN_MAX,
  DEAL_MINUTES_ITEMS_FETCH_PER_MEETING,
  buildDealMinutesLines,
  cutDealMinutesText,
  dealMinutesExcerpt,
  sanitizeDealMinutesText,
  type DealMinutesActionItemRow,
  type DealMinutesResultRow,
} from '../src/deal-minutes.ts';
import {
  lockMinutesEsign,
  meetingMinutesEsignGet,
  meetingMinutesEsignSet,
  readMinutesEsign,
  requireDirectEsignUser,
} from '../src/minutes-esign.ts';
import {
  OPEN_FOCUS_FEATURE,
  OPEN_FOCUS_START_LOCK_PREFIX,
  assertOpenFocusVyAllowed,
  openFocusStart,
  openFocusStartLockKey,
  openFocusStatus,
  requireDirectOpenFocusUser,
} from '../src/open-focus.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const DEAL_ID = '00000000-0000-4000-8000-000000000201';
const MEETING_A = '00000000-0000-4000-8000-00000000030a';
const MEETING_B = '00000000-0000-4000-8000-00000000030b';
const MEETING_C = '00000000-0000-4000-8000-00000000030c';
const MEETING_D = '00000000-0000-4000-8000-00000000030d';
const RUN_ID = '00000000-0000-7000-8000-000000000901';

interface MockDbState {
  meetings?: Array<{ id: string }>;
  results?: DealMinutesResultRow[];
  items?: DealMinutesActionItemRow[];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  tenantRow?: { meeting_minutes_esign: boolean } | null;
  tenantUpdateRow?: { meeting_minutes_esign: boolean } | null;
}

interface HarnessOpts {
  orgId?: string;
  actor?: QueryContext['actor'];
  role?: MemberRole | null;
  now?: Date | undefined;
  onAdvisoryLock?: () => void;
}

function createHarness(state: MockDbState = {}, opts: HarnessOpts = {}) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '');

        if (normalized.includes('pg_advisory_xact_lock')) {
          events.push('advisory_lock');
          opts.onAdvisoryLock?.();
          return { rows: [] as R[] };
        }
        if (normalized.includes('ludy_kernel.ctx_vy_use')) {
          events.push('vy_use');
          return { rows: [{ ok: state.vyUse ?? true }] as R[] };
        }
        if (normalized.includes('ludy_kernel.global_kill_switch_on')) {
          events.push('kill_switch');
          return { rows: [{ stopped: state.killSwitch ?? false }] as R[] };
        }
        if (normalized.includes('ludy_kernel.ai_budget_exhausted')) {
          events.push('budget_check');
          return { rows: [{ spent: state.budgetExhausted ?? false }] as R[] };
        }
        if (normalized.includes('ludy_meetings.meeting_link')) {
          events.push('select_meetings');
          return { rows: (state.meetings ?? []) as R[] };
        }
        if (normalized.includes('ludy_meetings.meeting_result')) {
          events.push('select_results');
          return { rows: (state.results ?? []) as R[] };
        }
        if (normalized.includes('ludy_meetings.action_item')) {
          events.push('select_items');
          return { rows: (state.items ?? []) as R[] };
        }
        if (normalized.startsWith('update') && normalized.includes('ludy_kernel.tenant')) {
          events.push('update_tenant');
          const row = state.tenantUpdateRow === undefined ? (state.tenantRow ?? null) : state.tenantUpdateRow;
          return { rows: (row ? [row] : []) as R[] };
        }
        if (normalized.includes('ludy_kernel.tenant')) {
          events.push(normalized.includes('for update') ? 'lock_tenant' : 'select_tenant');
          return { rows: (state.tenantRow ? [state.tenantRow] : []) as R[] };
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
  const actor: QueryContext['actor'] = opts.actor ?? { type: 'user', userId: USER_ID, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor,
    role: opts.role === undefined ? ('owner' as const) : opts.role,
    trx,
    query: async () => ({ status: 'not_installed' as const }),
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
    trx,
    queries,
    events,
    runCalls,
    audits,
    getMaxInFlight: () => maxInFlight,
  };
}

function rejectedDirectActors(): QueryContext['actor'][] {
  const mcpActor = {
    type: 'user' as const,
    userId: USER_ID,
    aal: 'aal1' as const,
    mcp: {
      grantId: '00000000-0000-7000-8000-000000000777',
      clientId: '00000000-0000-7000-8000-000000000778',
      kind: 'member' as const,
      scopes: ['meetings:read'],
    },
  } as unknown as QueryContext['actor'];

  return [
    mcpActor,
    { type: 'agent', agentId: '00000000-0000-7000-8000-000000000881', runId: '00000000-0000-7000-8000-000000000882' },
    { type: 'system', component: 'worker' },
    { type: 'user', userId: '', aal: 'aal1' },
    { type: 'user', userId: '   \t  ', aal: 'aal1' },
  ];
}

beforeEach(() => {
  setSummaryEnabled(true);
});

afterEach(() => {
  setSummaryEnabled(false);
});

describe('meetings deal-minutes, open-focus, and minutes-esign hardening (#11340)', () => {
  describe('1. deal-minutes.ts Unicode hygiene and filter-before-slice helpers', () => {
    it('strips C0/C1 controls, BiDi overrides/isolates, zero-width invisibles, and lone surrogates and normalizes Vietnamese NFC before slicing', () => {
      // NFD Vietnamese: "Họp chốt" decomposed with combining marks.
      const nfd = 'Ho\u0323p cho\u0302\u0301t';
      const dirty = `\u0000\u001b\u009b\u202e\u2066\u200b${nfd}\u200d\u2069\ufeff\u034f\ud800\t\n  20   bo\u0323\u0302\udfff`;
      const cleaned = sanitizeDealMinutesText(dirty);
      expect(cleaned).toBe('Họp chốt 20 bộ');
      expect(cleaned).toBe(cleaned.normalize('NFC'));
      expect(cutDealMinutesText(dirty, 8)).toBe('Họp chốt');
    });

    it('slices safely by code points without splitting surrogate pairs or exceeding UTF-16 length limits', () => {
      const emojis = '🎉'.repeat(10);
      const cut = cutDealMinutesText(emojis, 5);
      // 5 UTF-16 code units fits at most 2 emoji (4 code units), never a broken lone surrogate.
      expect(cut).toBe('🎉🎉');
      expect(cut.length).toBeLessThanOrEqual(5);
      expect(Array.from(cut).length).toBeLessThanOrEqual(5);

      expect(cutDealMinutesText('\u200b\u202e\u0000   \t\n', 50)).toBe('');
      expect(cutDealMinutesText('Valid text', 0)).toBe('');
      expect(cutDealMinutesText('Valid text', -5)).toBe('');
      expect(cutDealMinutesText('Valid text', Number.NaN)).toBe('');
    });

    it('filters blank, invisible, and non-string decisions and contact-bearing items BEFORE applying caps', () => {
      const decisions: unknown[] = [
        '',
        '   ',
        '\u200b\u202e\u0000',
        123,
        null,
        ...Array.from({ length: DEAL_MINUTES_DECISIONS_MAX + 3 }, (_, i) => `Quyết định ${i + 1}`),
      ];
      const items: DealMinutesActionItemRow[] = [
        { meeting_id: MEETING_A, title: '   ' },
        { meeting_id: MEETING_A, title: '\u200b\u202e\ufeff' },
        // Zero-width obfuscated phone number caught after sanitization.
        { meeting_id: MEETING_A, title: 'Gọi 0901\u200b234\u200b567 chốt đơn' },
        { meeting_id: MEETING_A, title: 'Gửi mail cho ceo@acme.example' },
        ...Array.from({ length: DEAL_MINUTES_ITEMS_MAX + 2 }, (_, i) => ({
          meeting_id: MEETING_A,
          title: `Đầu việc ${i + 1}`,
        })),
      ];

      const lines = buildDealMinutesLines(
        [MEETING_A.toUpperCase()],
        [{ meeting_id: MEETING_A, summary: `\u200b  Tóm tắt ${'a'.repeat(DEAL_MINUTES_SUMMARY_CHARS + 20)}`, decisions }],
        items,
      );

      const summaryLines = lines.filter((l) => l.kind === 'summary');
      const decisionLines = lines.filter((l) => l.kind === 'decision');
      const itemLines = lines.filter((l) => l.kind === 'item');

      expect(summaryLines).toHaveLength(1);
      expect(summaryLines[0]?.text.length).toBeLessThanOrEqual(DEAL_MINUTES_SUMMARY_CHARS);
      expect(decisionLines).toHaveLength(DEAL_MINUTES_DECISIONS_MAX);
      expect(decisionLines.map((l) => l.text)).toEqual(
        Array.from({ length: DEAL_MINUTES_DECISIONS_MAX }, (_, i) => `Quyết định ${i + 1}`),
      );
      expect(itemLines).toHaveLength(DEAL_MINUTES_ITEMS_MAX);
      expect(itemLines.map((l) => l.text)).toEqual(
        Array.from({ length: DEAL_MINUTES_ITEMS_MAX }, (_, i) => `Đầu việc ${i + 1}`),
      );
    });

    it('bounds decision scanning to DEAL_MINUTES_DECISIONS_SCAN_MAX and caps meetings to DEAL_MINUTES_MEETINGS_MAX', () => {
      const pathologicalDecisions = [
        ...Array.from({ length: DEAL_MINUTES_DECISIONS_SCAN_MAX }, () => '\u200b'),
        'Should not be scanned',
      ];
      const lines = buildDealMinutesLines(
        [MEETING_A, MEETING_A.toUpperCase(), MEETING_B, MEETING_C, MEETING_D],
        [
          { meeting_id: MEETING_A, summary: 'A', decisions: pathologicalDecisions },
          { meeting_id: MEETING_B, summary: 'B', decisions: [] },
          { meeting_id: MEETING_C, summary: 'C', decisions: [] },
          { meeting_id: MEETING_D, summary: 'D', decisions: [] },
        ],
        [],
      );
      expect(lines.filter((l) => l.kind === 'decision')).toEqual([]);
      expect(lines.filter((l) => l.kind === 'summary').map((l) => l.text)).toEqual(['A', 'B', 'C']);
      expect(DEAL_MINUTES_MEETINGS_MAX).toBe(3);
      expect(DEAL_MINUTES_LINE_CHARS).toBe(200);
    });
  });

  describe('2. dealMinutesExcerpt SQL clock, published-content EXISTS, bounds, dismissed filter, and JSONB flags guard', () => {
    it('rejects delegated MCP tokens, system/agent actors, and blank userIds with 403 FORBIDDEN and zero SQL', async () => {
      for (const actor of rejectedDirectActors()) {
        const h = createHarness({}, { actor });
        await expect(dealMinutesExcerpt.handler(h.queryCtx, { dealId: DEAL_ID })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(h.queries).toHaveLength(0);
      }
    });

    it('uses deterministic clockNow(ctx), published EXISTS filter, bounded meeting_result, and LATERAL action_item with dismissed and nullable JSONB flags guard', async () => {
      // 2026-12-20T17:30:00Z is 2026-12-21 00:30 in Asia/Ho_Chi_Minh (+07:00).
      const h = createHarness(
        {
          meetings: [{ id: MEETING_A }, { id: MEETING_B }],
          results: [{ meeting_id: MEETING_A, summary: 'Tóm tắt A', decisions: ['Chốt A'] }],
          items: [
            { meeting_id: MEETING_A, title: 'Gửi báo giá A' },
            { meeting_id: MEETING_B, title: 'Xác nhận lịch B' },
          ],
        },
        { now: new Date('2026-12-20T17:30:00.000Z') },
      );

      const out = await dealMinutesExcerpt.handler(h.queryCtx, { dealId: DEAL_ID });
      expect(out).toEqual({
        lines: [
          { kind: 'summary', text: 'Tóm tắt A' },
          { kind: 'decision', text: 'Chốt A' },
          { kind: 'item', text: 'Gửi báo giá A' },
          { kind: 'item', text: 'Xác nhận lịch B' },
        ],
      });
      expect(h.events).toEqual(['select_meetings', 'select_results', 'select_items']);
      expect(h.getMaxInFlight()).toBe(1);

      const meetingsSql = h.queries[0];
      expect(meetingsSql).toBeDefined();
      const mNorm = (meetingsSql?.sql ?? '').toLowerCase().replaceAll('"', '');
      expect(mNorm).toContain('text_retention_date');
      expect(meetingsSql?.parameters).toContain('2026-12-21');
      expect(mNorm).toContain('exists');
      expect(mNorm).toContain('ludy_meetings.meeting_result');
      expect(mNorm).toContain('ludy_meetings.action_item');
      expect(mNorm).toContain('ai.status <>');
      expect(meetingsSql?.parameters).toContain('dismissed');
      expect(mNorm).toContain("pg_catalog.jsonb_typeof(ai.flags) = 'array'");
      expect(mNorm).toContain("pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')");
      expect(mNorm).toContain('group by');
      expect(mNorm).toContain('limit');
      expect(meetingsSql?.parameters).toContain(DEAL_MINUTES_MEETINGS_MAX);

      const resultsSql = h.queries[1];
      expect(resultsSql).toBeDefined();
      const rLower = (resultsSql?.sql ?? '').toLowerCase();
      expect(rLower).toContain('limit');
      expect(resultsSql?.parameters).toContain(2);

      const itemsSql = h.queries[2];
      expect(itemsSql).toBeDefined();
      const iLower = (itemsSql?.sql ?? '').toLowerCase();
      expect(iLower).toContain('cross join lateral');
      expect(iLower).toContain("ai.status <> 'dismissed'");
      expect(iLower).toContain("not coalesce(pg_catalog.jsonb_typeof(ai.flags) = 'array' and pg_catalog.jsonb_exists(ai.flags, 'contact_in_title'), false)");
      expect(iLower).toContain('pg_catalog.btrim(ai.title,');
      expect(iLower).toContain('limit');
      expect(itemsSql?.parameters).toContain(DEAL_MINUTES_ITEMS_FETCH_PER_MEETING);
    });

    it('short-circuits with empty lines and skips result/item queries when no published meetings match', async () => {
      const h = createHarness({ meetings: [] }, { now: new Date('invalid') });
      const out = await dealMinutesExcerpt.handler(h.queryCtx, { dealId: DEAL_ID });
      expect(out).toEqual({ lines: [] });
      expect(h.events).toEqual(['select_meetings']);
      expect(h.queries).toHaveLength(1);
    });
  });

  describe('3. open-focus.ts direct-user enforcement, vyReason pre-gate, and advisory lock serialization', () => {
    it('rejects delegated MCP tokens, system/agent actors, and blank userIds with 403 FORBIDDEN across openFocusStatus and openFocusStart', async () => {
      for (const actor of rejectedDirectActors()) {
        expect(() => requireDirectOpenFocusUser(actor)).toThrow(DomainError);

        const hStatus = createHarness({}, { actor });
        await expect(openFocusStatus.handler(hStatus.queryCtx, {})).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(hStatus.queries).toHaveLength(0);

        const hStart = createHarness({}, { actor });
        await expect(openFocusStart.handler(hStart.commandCtx, {})).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(hStart.queries).toHaveLength(0);
        expect(hStart.runCalls).toHaveLength(0);
      }
    });

    it('maps every vyReason refusal fail-closed to its registered DomainError code and status', () => {
      expect(() => assertOpenFocusVyAllowed(null)).not.toThrow();
      expect(() => assertOpenFocusVyAllowed('off')).toThrowError(expect.objectContaining({ code: 'OPEN_FOCUS_OFF', status: 422 }));
      expect(() => assertOpenFocusVyAllowed('forbidden')).toThrowError(expect.objectContaining({ code: 'VY_NOT_ALLOWED', status: 403 }));
      expect(() => assertOpenFocusVyAllowed('paused')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
      expect(() => assertOpenFocusVyAllowed('budget')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
      expect(() => assertOpenFocusVyAllowed('unknown_reason' as unknown as OpenFocusStatus['reason'])).toThrowError(
        expect.objectContaining({ code: 'OPEN_FOCUS_OFF', status: 422 }),
      );
    });

    it('returns accurate openFocusStatus for direct users across enabled and disabled reasons', async () => {
      const hOk = createHarness({ vyUse: true, killSwitch: false, budgetExhausted: false });
      expect(await openFocusStatus.handler(hOk.queryCtx, {})).toEqual({ enabled: true, reason: null, estimate: null });

      const hBudget = createHarness({ vyUse: true, killSwitch: false, budgetExhausted: true });
      expect(await openFocusStatus.handler(hBudget.queryCtx, {})).toEqual({ enabled: false, reason: 'budget', estimate: null });

      setSummaryEnabled(false);
      const hOff = createHarness();
      expect(await openFocusStatus.handler(hOff.queryCtx, {})).toEqual({ enabled: false, reason: 'off', estimate: null });
      expect(hOff.queries).toHaveLength(0);
    });

    it('fails closed on vyReason BEFORE acquiring the advisory lock or calling kernel.member_vy.run.start', async () => {
      setSummaryEnabled(false);
      const hOff = createHarness();
      await expect(openFocusStart.handler(hOff.commandCtx, {})).rejects.toMatchObject({ code: 'OPEN_FOCUS_OFF', status: 422 });
      expect(hOff.events).toEqual([]);
      expect(hOff.runCalls).toHaveLength(0);
      setSummaryEnabled(true);

      const hForbidden = createHarness({ vyUse: false });
      await expect(openFocusStart.handler(hForbidden.commandCtx, {})).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
      expect(hForbidden.events).toEqual(['vy_use']);
      expect(hForbidden.runCalls).toHaveLength(0);

      const hPaused = createHarness({ vyUse: true, killSwitch: true });
      await expect(openFocusStart.handler(hPaused.commandCtx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hPaused.events).toEqual(['vy_use', 'kill_switch']);
      expect(hPaused.runCalls).toHaveLength(0);

      const hBudget = createHarness({ vyUse: true, killSwitch: false, budgetExhausted: true });
      await expect(openFocusStart.handler(hBudget.commandCtx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hBudget.events).toEqual(['vy_use', 'kill_switch', 'budget_check']);
      expect(hBudget.runCalls).toHaveLength(0);
    });

    it('acquires a canonical case-folded per-(org, user) pg_advisory_xact_lock, re-checks vyReason inside the lock, and audits runId only', async () => {
      const upperOrg = ORG_ID.toUpperCase();
      const upperUser = USER_ID.toUpperCase();
      const h = createHarness(
        { vyUse: true, killSwitch: false, budgetExhausted: false },
        { orgId: upperOrg, actor: { type: 'user', userId: upperUser, aal: 'aal1' } },
      );

      const out = await openFocusStart.handler(h.commandCtx, {});
      expect(out).toEqual({ runId: RUN_ID });
      expect(h.events).toEqual([
        'vy_use',
        'kill_switch',
        'budget_check',
        'advisory_lock',
        'vy_use',
        'kill_switch',
        'budget_check',
        'run:kernel.member_vy.run.start',
        'audit',
      ]);
      expect(h.getMaxInFlight()).toBe(1);

      const lockQuery = h.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      expect(lockQuery).toBeDefined();
      expect((lockQuery?.sql ?? '').toLowerCase()).toContain('pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(');
      expect(openFocusStartLockKey(upperOrg, upperUser)).toBe(`${OPEN_FOCUS_START_LOCK_PREFIX}:${ORG_ID}:${USER_ID}`);
      expect(lockQuery?.parameters).toEqual([`${OPEN_FOCUS_START_LOCK_PREFIX}:${ORG_ID}:${USER_ID}`]);

      expect(h.runCalls).toHaveLength(1);
      expect(h.runCalls[0]).toMatchObject({
        name: 'kernel.member_vy.run.start',
        input: { feature: OPEN_FOCUS_FEATURE, subjectType: OPEN_FOCUS_FEATURE },
      });
      expect(h.audits).toEqual([{ runId: RUN_ID }]);
    });

    it('re-checks vyReason under the advisory lock so concurrent kill-switch, permission, or budget flips block run.start', async () => {
      const budgetState: MockDbState = { vyUse: true, killSwitch: false, budgetExhausted: false };
      const hBudget = createHarness(budgetState, {
        onAdvisoryLock: () => {
          budgetState.budgetExhausted = true;
        },
      });
      await expect(openFocusStart.handler(hBudget.commandCtx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hBudget.runCalls).toHaveLength(0);
      expect(hBudget.audits).toHaveLength(0);

      const pauseState: MockDbState = { vyUse: true, killSwitch: false, budgetExhausted: false };
      const hPause = createHarness(pauseState, {
        onAdvisoryLock: () => {
          pauseState.killSwitch = true;
        },
      });
      await expect(openFocusStart.handler(hPause.commandCtx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hPause.runCalls).toHaveLength(0);

      const permState: MockDbState = { vyUse: true, killSwitch: false, budgetExhausted: false };
      const hPerm = createHarness(permState, {
        onAdvisoryLock: () => {
          permState.vyUse = false;
        },
      });
      await expect(openFocusStart.handler(hPerm.commandCtx, {})).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
      expect(hPerm.runCalls).toHaveLength(0);
    });
  });

  describe('4. minutes-esign.ts direct-user guard, FOR UPDATE row lock, missing-tenant 404, and audit accuracy', () => {
    it('rejects delegated MCP tokens, system/agent actors, and blank userIds with 403 FORBIDDEN and zero SQL in meetingMinutesEsignSet', async () => {
      for (const actor of rejectedDirectActors()) {
        expect(() => requireDirectEsignUser(actor)).toThrow(DomainError);

        const h = createHarness({ tenantRow: { meeting_minutes_esign: false } }, { actor });
        await expect(meetingMinutesEsignSet.handler(h.commandCtx, { enabled: true })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(h.queries).toHaveLength(0);
        expect(h.audits).toHaveLength(0);
      }
    });

    it('locks ludy_kernel.tenant FOR UPDATE and fails closed with 404 NOT_FOUND when the tenant row is missing', async () => {
      const hMissing = createHarness({ tenantRow: null });
      await expect(lockMinutesEsign(hMissing.trx, ORG_ID)).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
      expect(hMissing.events).toEqual(['lock_tenant']);

      const hSetMissing = createHarness({ tenantRow: null });
      await expect(meetingMinutesEsignSet.handler(hSetMissing.commandCtx, { enabled: true })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
      expect(hSetMissing.events).toEqual(['lock_tenant']);
      expect(hSetMissing.audits).toHaveLength(0);

      // Defense-in-depth: if UPDATE affects zero rows, fail closed with 404 NOT_FOUND without auditing.
      const hUpdateMissing = createHarness({
        tenantRow: { meeting_minutes_esign: false },
        tenantUpdateRow: null,
      });
      await expect(meetingMinutesEsignSet.handler(hUpdateMissing.commandCtx, { enabled: true })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
      expect(hUpdateMissing.events).toEqual(['lock_tenant', 'update_tenant']);
      expect(hUpdateMissing.audits).toHaveLength(0);
    });

    it('locks tenant FOR UPDATE before updating and emits accurate { enabled, previous } audit detail', async () => {
      const hEnable = createHarness({
        tenantRow: { meeting_minutes_esign: false },
        tenantUpdateRow: { meeting_minutes_esign: true },
      });
      const resOn = await meetingMinutesEsignSet.handler(hEnable.commandCtx, { enabled: true });
      expect(resOn).toEqual({ enabled: true });
      expect(hEnable.events).toEqual(['lock_tenant', 'update_tenant', 'audit']);
      expect(hEnable.getMaxInFlight()).toBe(1);
      expect((hEnable.queries[0]?.sql ?? '').toLowerCase()).toContain('for update');
      expect((hEnable.queries[1]?.sql ?? '').toLowerCase()).toContain('returning');
      expect(hEnable.audits).toEqual([{ enabled: true, previous: false }]);

      const hDisable = createHarness({
        tenantRow: { meeting_minutes_esign: true },
        tenantUpdateRow: { meeting_minutes_esign: false },
      });
      const resOff = await meetingMinutesEsignSet.handler(hDisable.commandCtx, { enabled: false });
      expect(resOff).toEqual({ enabled: false });
      expect(hDisable.events).toEqual(['lock_tenant', 'update_tenant', 'audit']);
      expect(hDisable.audits).toEqual([{ enabled: false, previous: true }]);
    });

    it('preserves readMinutesEsign and meetingMinutesEsignGet behavior', async () => {
      const hTrue = createHarness({ tenantRow: { meeting_minutes_esign: true } });
      expect(await readMinutesEsign(hTrue.trx, ORG_ID)).toBe(true);
      expect(await meetingMinutesEsignGet.handler(hTrue.queryCtx, {})).toEqual({ enabled: true });

      const hMissing = createHarness({ tenantRow: null });
      expect(await readMinutesEsign(hMissing.trx, ORG_ID)).toBe(false);
      expect(await meetingMinutesEsignGet.handler(hMissing.queryCtx, {})).toEqual({ enabled: false });
    });
  });
});
