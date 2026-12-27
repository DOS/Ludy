// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/digest.ts and modules/meetings/src/weekly.ts (#11239):
//   1. Fail-closed MCP actor rejection, vyReason gating, and per-(org, user) advisory lock serialization in digestStart
//   2. Deterministic clockNow(ctx) timestamps in digestFacts, weeklySet, and weeklyNotice
//   3. Unicode/BiDi/surrogate-safe org name sanitization in weeklyNotice mail payloads
//   4. Shared per-(org, user) advisory lock serialization across weeklySet and weeklyNotice
//   5. Bounded meeting_result reads, per-meeting decision scan caps, invisible-decision scrubbing, and invalid started_at guards in digestFacts
//   6. Control/BiDi/newline stripping and length capping on input.timeZone in TIME_ZONE_NOT_SERVED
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
import type { Database } from '@ludy/db';
import {
  DIGEST_DECISIONS_MAX,
  digestLines,
  zWeeklyMail,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  DIGEST_DECISIONS_SCAN_MAX,
  DIGEST_FEATURE,
  DIGEST_START_LOCK_PREFIX,
  assertDigestVyAllowed,
  clockNow as digestClockNow,
  digestFacts,
  digestStart,
  digestStartLockKey,
  digestStatus,
  extractDigestDecisions,
  safeStartedAtIso,
  sanitizeDigestDecision,
} from '../src/digest.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';
import {
  TIME_ZONE_ERROR_LABEL_MAX,
  WEEKLY_USER_LOCK_PREFIX,
  clockNow as weeklyClockNow,
  formatOrgName,
  sanitizeTimeZoneLabel,
  weeklyNotice,
  weeklySet,
  weeklyUserLockKey,
} from '../src/weekly.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const RUN_ID = '00000000-0000-7000-8000-000000000901';
const NOTIF_ID = '00000000-0000-7000-8000-000000000801';

const meetingId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const actionItemId = (n: number): string => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const UNSAFE_DISPLAY_RE = /[\p{Cc}\p{Cf}\r\n\u2028\u2029]/u;

interface MockDigestMeetingRow {
  id: string;
  title: string;
  started_at: unknown;
}

interface MockDigestResultRow {
  meeting_id: string;
  decisions: unknown;
}

interface MockWeeklyDueRow {
  meetings: number;
  decisions: number;
  open_items: number;
  overdue: number;
  cut: boolean;
  english: boolean;
}

interface MockDbState {
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  digestRunLive?: boolean;
  digestRunLiveError?: boolean;
  digestMeetings?: MockDigestMeetingRow[];
  digestResults?: MockDigestResultRow[];
  openActionRows?: Array<Record<string, unknown>>;
  memberExists?: boolean;
  servedZones?: string[];
  weeklyDue?: MockWeeklyDueRow | null;
  weeklyTracked?: number | null;
  notifyUsers?: string[];
  notifyInserted?: boolean;
  orgSlug?: string;
  orgName?: string;
  memberEmail?: string | null;
}

function extractInsertColumn(compiled: CompiledQuery, columnName: string): unknown {
  const match = /\(([^)]+)\)\s+values\s+\(([^)]+)\)/i.exec(compiled.sql);
  if (!match) return undefined;
  const cols = (match[1] ?? '').split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
  const vals = (match[2] ?? '').split(',').map((v) => v.trim());
  const idx = cols.indexOf(columnName);
  if (idx === -1) return undefined;
  const placeholder = /^\$(\d+)$/.exec(vals[idx] ?? '');
  if (!placeholder) return undefined;
  return compiled.parameters[Number(placeholder[1]) - 1];
}

function extractDoUpdateColumn(compiled: CompiledQuery, columnName: string): unknown {
  const updatePart = compiled.sql.split(/do\s+update\s+set/i)[1] ?? '';
  const escaped = columnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`"${escaped}"\\s*=\\s*\\$(\\d+)`, 'i').exec(updatePart);
  if (!match) return undefined;
  return compiled.parameters[Number(match[1]) - 1];
}

function extractLimit(compiled: CompiledQuery): number | null {
  const match = /\blimit\s+\$(\d+)/i.exec(compiled.sql);
  if (!match) return null;
  const value = compiled.parameters[Number(match[1]) - 1];
  return typeof value === 'number' ? value : null;
}

function createHarness(
  state: MockDbState = {},
  opts: {
    actor?: QueryContext['actor'];
    now?: Date | undefined;
    omitNow?: boolean;
    orgId?: string;
    onAdvisoryLock?: (key: unknown) => void;
    onRun?: (name: string, input: unknown) => Promise<unknown>;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const mailPayloads: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        // Yield a microtask so any accidental Promise.all on the same trx surfaces immediately as maxInFlight > 1.
        await Promise.resolve();
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('pg_advisory_xact_lock')) {
          events.push('advisory_lock');
          opts.onAdvisoryLock?.(compiled.parameters[0]);
          return { rows: [] as R[] };
        }

        if (lower.includes('ludy_kernel.ctx_vy_use')) {
          events.push('vy_use');
          return { rows: [{ ok: state.vyUse ?? true }] as R[] };
        }

        if (lower.includes('ludy_kernel.global_kill_switch_on')) {
          events.push('kill_switch');
          return { rows: [{ stopped: state.killSwitch ?? false }] as R[] };
        }

        if (lower.includes('ludy_kernel.ai_budget_exhausted')) {
          events.push('budget_check');
          return { rows: [{ spent: state.budgetExhausted ?? false }] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting" as "m"')) {
          events.push('digest_meetings');
          return { rows: (state.digestMeetings ?? []) as R[] };
        }

        if (lower.startsWith('select "meeting_id", "decisions" from "ludy_meetings"."meeting_result"')) {
          events.push('digest_results');
          return { rows: (state.digestResults ?? []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."action_item" as "i"')) {
          events.push('digest_open_items');
          return { rows: (state.openActionRows ?? []) as R[] };
        }

        if (lower.includes('delete from "ludy_meetings"."weekly_notice"')) {
          events.push('weekly_delete');
          return { rows: [] as R[] };
        }

        if (lower.includes('insert into "ludy_meetings"."weekly_notice"')) {
          events.push('weekly_upsert');
          return { rows: [] as R[] };
        }

        if (lower.includes('pg_catalog.pg_timezone_names')) {
          events.push('tz_check');
          return { rows: (state.servedZones ?? ['Asia/Ho_Chi_Minh']).map((name) => ({ name })) as R[] };
        }

        if (lower.includes('ludy_meetings.weekly_notices_due')) {
          events.push('weekly_due');
          return { rows: (state.weeklyDue ? [state.weeklyDue] : []) as R[] };
        }

        if (lower.includes('ludy_meetings.weekly_tracked_hits')) {
          events.push('weekly_tracked');
          return { rows: [{ tracked: state.weeklyTracked ?? null }] as R[] };
        }

        if (lower.includes('end as entity') && lower.includes('from ludy_kernel.tenant_member')) {
          events.push('uploader_entity');
          return { rows: [{ entity: null }] as R[] };
        }

        if (lower.includes('from ludy_kernel.tenant_member') && lower.includes('notification_mute')) {
          events.push('notify_members_lookup');
          const users = state.notifyUsers ?? [USER_ID];
          return { rows: users.map((user_id) => ({ user_id })) as R[] };
        }

        if (lower.includes('from "ludy_kernel"."tenant_member"')) {
          events.push('member_lock');
          return { rows: (state.memberExists !== false ? [{ user_id: USER_ID }] : []) as R[] };
        }

        if (lower.includes('insert into "ludy_kernel"."notification"')) {
          events.push('notify_insert');
          return { rows: (state.notifyInserted !== false ? [{ id: NOTIF_ID }] : []) as R[] };
        }

        if (lower.includes('delete from ludy_kernel.notification')) {
          events.push('notify_prune');
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_kernel"."notification"')) {
          events.push('notify_read_id');
          return { rows: [{ id: NOTIF_ID }] as R[] };
        }

        if (lower.includes('from "ludy_kernel"."tenant"')) {
          events.push('tenant_read');
          return { rows: [{ slug: state.orgSlug ?? 'cong-ty-abc', name: state.orgName ?? 'Công ty ABC' }] as R[] };
        }

        if (lower.includes('ludy_kernel.member_emails')) {
          events.push('member_emails');
          const email = state.memberEmail === undefined ? 'lan@weekly.test' : state.memberEmail;
          return { rows: email === null ? [] : [{ email }] } as QueryResult<R>;
        }

        if (lower.includes('ludy_kernel.mail_address_hash')) {
          events.push('mail_hash');
          const addrs = Array.isArray(compiled.parameters[0]) ? (compiled.parameters[0] as string[]) : [];
          return { rows: addrs.map((email) => ({ email, hash: `hash:${email}` })) as R[] };
        }

        if (lower.includes('from "ludy_kernel"."mail_suppression"')) {
          events.push('mail_suppression');
          return { rows: [] as R[] };
        }

        if (lower.includes('insert into "ludy_kernel"."mail_message"')) {
          events.push('mail_insert');
          const rawPayload = extractInsertColumn(compiled, 'payload');
          if (typeof rawPayload === 'string') {
            mailPayloads.push(JSON.parse(rawPayload) as Record<string, unknown>);
          }
          return { rows: [] as R[] };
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
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor: opts.actor ?? { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    role: 'member' as const,
    trx,
    installed: () => false,
    audit: (detail: Record<string, unknown>) => {
      events.push('audit');
      audits.push(detail);
    },
    query: async (name: string) => {
      events.push(`query:${name}`);
      if (name === 'kernel.member_vy.run.live') {
        if (state.digestRunLiveError) {
          return { status: 'error' as const, error: new DomainError('INTERNAL', 500, 'query failed') };
        }
        return { status: 'ok' as const, value: { live: state.digestRunLive ?? false } };
      }
      return { status: 'ok' as const, value: null };
    },
    run: async (name: string, input: unknown) => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      if (opts.onRun) return opts.onRun(name, input);
      return { runId: RUN_ID };
    },
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-11-16T08:00:00.000Z');
  }

  return {
    trx,
    queries,
    events,
    audits,
    runCalls,
    mailPayloads,
    getMaxInFlight: () => maxInFlight,
    ctx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

beforeEach(() => {
  setSummaryEnabled(true);
});

afterEach(() => {
  setSummaryEnabled(false);
});

describe('meetings digest and weekly hardening (#11239)', () => {
  describe('1. digestStart MCP rejection, Vy gating, and per-(org, user) advisory lock serialization', () => {
    it('rejects delegated MCP tokens, system/agent actors, and blank userIds with 403 FORBIDDEN across digestFacts, digestStatus, and digestStart', async () => {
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

      const rejectedActors: QueryContext['actor'][] = [
        mcpActor,
        { type: 'agent', agentId: '00000000-0000-7000-8000-000000000881', runId: '00000000-0000-7000-8000-000000000882' },
        { type: 'system', component: 'worker' },
        { type: 'user', userId: '   ', aal: 'aal1' },
      ];

      for (const actor of rejectedActors) {
        const hFacts = createHarness({}, { actor });
        await expect(digestFacts.handler(hFacts.queryCtx, { days: 7 })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
        expect(hFacts.queries).toHaveLength(0);

        const hStatus = createHarness({}, { actor });
        await expect(digestStatus.handler(hStatus.queryCtx, {})).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
        expect(hStatus.queries).toHaveLength(0);

        const hStart = createHarness({}, { actor });
        await expect(digestStart.handler(hStart.ctx, {})).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
        expect(hStart.queries).toHaveLength(0);
        expect(hStart.runCalls).toHaveLength(0);
      }
    });

    it('maps every vyReason refusal to its registered DomainError code and status', () => {
      expect(() => assertDigestVyAllowed(null)).not.toThrow();
      expect(() => assertDigestVyAllowed('off')).toThrow(DomainError);
      expect(() => assertDigestVyAllowed('off')).toThrowError(expect.objectContaining({ code: 'DIGEST_OFF', status: 422 }));
      expect(() => assertDigestVyAllowed('forbidden')).toThrowError(expect.objectContaining({ code: 'VY_NOT_ALLOWED', status: 403 }));
      expect(() => assertDigestVyAllowed('paused')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
      expect(() => assertDigestVyAllowed('budget')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
    });

    it('fails closed on vyReason BEFORE acquiring the advisory lock or calling kernel.member_vy.run.start', async () => {
      setSummaryEnabled(false);
      const hOff = createHarness();
      await expect(digestStart.handler(hOff.ctx, {})).rejects.toMatchObject({ code: 'DIGEST_OFF', status: 422 });
      expect(hOff.events).toEqual([]);
      expect(hOff.runCalls).toHaveLength(0);
      setSummaryEnabled(true);

      const hForbidden = createHarness({ vyUse: false });
      await expect(digestStart.handler(hForbidden.ctx, {})).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
      expect(hForbidden.events).toEqual(['vy_use']);
      expect(hForbidden.runCalls).toHaveLength(0);

      const hPaused = createHarness({ vyUse: true, killSwitch: true });
      await expect(digestStart.handler(hPaused.ctx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hPaused.events).toEqual(['vy_use', 'kill_switch']);
      expect(hPaused.runCalls).toHaveLength(0);

      const hBudget = createHarness({ vyUse: true, killSwitch: false, budgetExhausted: true });
      await expect(digestStart.handler(hBudget.ctx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hBudget.events).toEqual(['vy_use', 'kill_switch', 'budget_check']);
      expect(hBudget.runCalls).toHaveLength(0);
    });

    it('acquires a case-folded per-(org, user) pg_advisory_xact_lock, re-checks vyReason inside the lock, and audits runId only', async () => {
      const upperOrg = ORG_ID.toUpperCase();
      const upperUser = USER_ID.toUpperCase();
      const h = createHarness(
        { vyUse: true, killSwitch: false, budgetExhausted: false },
        { orgId: upperOrg, actor: { type: 'user', userId: upperUser, aal: 'aal1' } },
      );

      const out = await digestStart.handler(h.ctx, {});
      expect(out).toEqual({ runId: RUN_ID });
      expect(h.events).toEqual([
        'vy_use',
        'kill_switch',
        'budget_check',
        'advisory_lock',
        'vy_use',
        'kill_switch',
        'budget_check',
        'query:kernel.member_vy.run.live',
        'run:kernel.member_vy.run.start',
        'audit',
      ]);
      expect(h.getMaxInFlight()).toBe(1);

      const lockQuery = h.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      expect(lockQuery).toBeDefined();
      expect((lockQuery?.sql ?? '').toLowerCase()).toContain('pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(');
      expect(lockQuery?.parameters).toEqual([digestStartLockKey(upperOrg, upperUser)]);
      expect(digestStartLockKey(upperOrg, upperUser)).toBe(`${DIGEST_START_LOCK_PREFIX}:${ORG_ID}:${USER_ID}`);

      expect(h.runCalls).toHaveLength(1);
      expect(h.runCalls[0]).toMatchObject({
        name: 'kernel.member_vy.run.start',
        input: { feature: DIGEST_FEATURE, subjectType: DIGEST_FEATURE },
      });
      expect(h.audits).toEqual([{ runId: RUN_ID }]);
    });

    it('re-checks isSummaryEnabled and vyReason inside the advisory lock so concurrent toggles block run.start', async () => {
      // Budget exhausted while waiting on lock
      const budgetState: MockDbState = { vyUse: true, killSwitch: false, budgetExhausted: false };
      const hBudget = createHarness(budgetState, {
        onAdvisoryLock: () => {
          budgetState.budgetExhausted = true;
        },
      });
      await expect(digestStart.handler(hBudget.ctx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hBudget.events).toEqual(['vy_use', 'kill_switch', 'budget_check', 'advisory_lock', 'vy_use', 'kill_switch', 'budget_check']);
      expect(hBudget.runCalls).toHaveLength(0);
      expect(hBudget.audits).toHaveLength(0);

      // Kill switch engaged while waiting on lock
      const pauseState: MockDbState = { vyUse: true, killSwitch: false, budgetExhausted: false };
      const hPause = createHarness(pauseState, {
        onAdvisoryLock: () => {
          pauseState.killSwitch = true;
        },
      });
      await expect(digestStart.handler(hPause.ctx, {})).rejects.toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(hPause.runCalls).toHaveLength(0);

      // Role permission revoked while waiting on lock
      const roleState: MockDbState = { vyUse: true, killSwitch: false, budgetExhausted: false };
      const hRole = createHarness(roleState, {
        onAdvisoryLock: () => {
          roleState.vyUse = false;
        },
      });
      await expect(digestStart.handler(hRole.ctx, {})).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
      expect(hRole.runCalls).toHaveLength(0);

      // Deployment switch turned off while waiting on lock
      const offState: MockDbState = { vyUse: true, killSwitch: false, budgetExhausted: false };
      const hOff = createHarness(offState, {
        onAdvisoryLock: () => {
          setSummaryEnabled(false);
        },
      });
      await expect(digestStart.handler(hOff.ctx, {})).rejects.toMatchObject({ code: 'DIGEST_OFF', status: 422 });
      expect(hOff.runCalls).toHaveLength(0);
    });

    it('keeps digestFacts working when AI is turned off', async () => {
      setSummaryEnabled(false);
      const h = createHarness({
        digestMeetings: [{ id: meetingId(1), title: 'Họp giao ban', started_at: new Date('2026-11-15T02:00:00.000Z') }],
        digestResults: [{ meeting_id: meetingId(1), decisions: ['Chốt ngân sách quý 4'] }],
      });
      const res = await digestFacts.handler(h.queryCtx, { days: 7 });
      expect(res.empty).toBe(false);
      expect(res.meetings).toHaveLength(1);
      expect(res.meetings[0]?.decisions).toEqual(['Chốt ngân sách quý 4']);
    });
  });

  describe('2. deterministic clockNow(ctx) across digestFacts, weeklySet, and weeklyNotice', () => {
    it('uses ctx.now for Vietnam calendar-day lookback and text_retention_date filter in digestFacts', async () => {
      // 2026-11-16T17:00:00.000Z is 2026-11-17 00:00:00+07 (Vietnam).
      // 7-day window: 2026-11-11 VN = 2026-11-10T17:00:00.000Z; retention cutoff: '2026-11-17'.
      const fixedNow = new Date('2026-11-16T17:00:00.000Z');
      expect(digestClockNow({ trx: createHarness().trx, orgId: ORG_ID, now: fixedNow })).toBe(fixedNow);

      const h7 = createHarness({}, { now: fixedNow });
      await digestFacts.handler(h7.queryCtx, { days: 7 });
      const q7 = h7.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting" as "m"'));
      expect(q7).toBeDefined();
      expect(q7?.parameters).toContainEqual(new Date('2026-11-10T17:00:00.000Z'));
      expect(q7?.parameters).toContain('2026-11-17');

      // 30-day window: 2026-10-19 VN = 2026-10-18T17:00:00.000Z.
      const h30 = createHarness({}, { now: fixedNow });
      await digestFacts.handler(h30.queryCtx, { days: 30 });
      const q30 = h30.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting" as "m"'));
      expect(q30?.parameters).toContainEqual(new Date('2026-10-18T17:00:00.000Z'));
      expect(q30?.parameters).toContain('2026-11-17');
    });

    it('stamps clockNow(ctx) on both INSERT and ON CONFLICT DO UPDATE updated_at in weeklySet', async () => {
      const fixedNow = new Date('2026-11-16T01:30:00.000Z');
      expect(weeklyClockNow({ trx: createHarness().trx, orgId: ORG_ID, now: fixedNow })).toBe(fixedNow);

      const h = createHarness({ memberExists: true, servedZones: ['Asia/Ho_Chi_Minh'] }, { now: fixedNow });
      const out = await weeklySet.handler(h.ctx, {
        enabled: true,
        minute: 480,
        timeZone: 'Asia/Ho_Chi_Minh',
        language: 'vi',
      });

      expect(out).toEqual({ enabled: true, minute: 480, timeZone: 'Asia/Ho_Chi_Minh', language: 'vi' });
      const upsert = h.queries.find((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."weekly_notice"'));
      expect(upsert).toBeDefined();
      expect(extractInsertColumn(upsert!, 'updated_at')).toEqual(fixedNow);
      expect(extractDoUpdateColumn(upsert!, 'updated_at')).toEqual(fixedNow);
      // Audit contains setting only, never timeZone.
      expect(h.audits).toEqual([{ enabled: true, minute: 480, language: 'vi' }]);
      expect(h.getMaxInFlight()).toBe(1);
    });

    it('resolves effectiveAt from clockNow(ctx) instead of null in weeklyNotice when input.at is omitted, and honors explicit input.at', async () => {
      const fixedNow = new Date('2026-11-16T01:30:00.000Z');
      const dueRow: MockWeeklyDueRow = { meetings: 2, decisions: 3, open_items: 1, overdue: 0, cut: false, english: false };

      // 1. Omitted input.at -> effectiveAt = fixedNow.toISOString() passed to both weekly_notices_due and weekly_tracked_hits.
      const hClock = createHarness(
        { weeklyDue: dueRow, weeklyTracked: 4, orgSlug: 'cong-ty-abc', orgName: 'Công ty ABC' },
        { actor: { type: 'system', component: 'meetings.weekly' }, now: fixedNow },
      );
      const resClock = await weeklyNotice.handler(hClock.ctx, { userId: USER_ID, day: '2026-11-16' });
      expect(resClock).toEqual({ notified: true, mailed: true, notificationId: NOTIF_ID });

      const dueQuery = hClock.queries.find((q) => q.sql.toLowerCase().includes('ludy_meetings.weekly_notices_due'));
      const trackedQuery = hClock.queries.find((q) => q.sql.toLowerCase().includes('ludy_meetings.weekly_tracked_hits'));
      expect(dueQuery?.parameters).toEqual([ORG_ID, USER_ID, '2026-11-16', fixedNow.toISOString()]);
      expect(trackedQuery?.parameters).toEqual([ORG_ID, USER_ID, fixedNow.toISOString()]);
      expect(dueQuery?.parameters).not.toContain(null);
      expect(trackedQuery?.parameters).not.toContain(null);

      // 2. Explicit input.at -> preserved verbatim for both SQL calls.
      const explicitAt = '2026-11-09T02:00:00.000Z';
      const hExplicit = createHarness(
        { weeklyDue: dueRow, weeklyTracked: 0 },
        { actor: { type: 'system', component: 'meetings.weekly' }, now: fixedNow },
      );
      await weeklyNotice.handler(hExplicit.ctx, { userId: USER_ID, day: '2026-11-09', at: explicitAt });
      const dueExplicit = hExplicit.queries.find((q) => q.sql.toLowerCase().includes('ludy_meetings.weekly_notices_due'));
      const trackedExplicit = hExplicit.queries.find((q) => q.sql.toLowerCase().includes('ludy_meetings.weekly_tracked_hits'));
      expect(dueExplicit?.parameters).toEqual([ORG_ID, USER_ID, '2026-11-09', explicitAt]);
      expect(trackedExplicit?.parameters).toEqual([ORG_ID, USER_ID, explicitAt]);
    });
  });

  describe('3. Unicode/BiDi/surrogate-safe org name sanitization in weeklyNotice', () => {
    it('strips lone surrogates, controls, newlines, and BiDi overrides, NFC-normalizes, and never splits surrogate pairs', () => {
      const dirty = `Co\u0302ng\u202E ty\r\n\u0000\u001b\u0085\u2066\u200B\uFEFF\uD800 ABC\uDFFF 🚀`;
      const cleaned = formatOrgName(dirty, 'cong-ty-abc');
      expect(cleaned).toBe('Công ty ABC 🚀');
      expect(cleaned).toBe(cleaned.normalize('NFC'));
      expect(LONE_SURROGATE_RE.test(cleaned)).toBe(false);
      expect(UNSAFE_DISPLAY_RE.test(cleaned)).toBe(false);

      // Boundary at 199 ASCII + 1 astral emoji (2 UTF-16 units) must NOT split the surrogate pair.
      const splitBoundary = `${'a'.repeat(199)}🚀`;
      const clamped199 = formatOrgName(splitBoundary, 'slug');
      expect(clamped199).toBe('a'.repeat(199));
      expect(clamped199.length).toBe(199);
      expect(LONE_SURROGATE_RE.test(clamped199)).toBe(false);

      // Boundary at 198 ASCII + 1 astral emoji fits cleanly in 200 UTF-16 units.
      const fitBoundary = `${'a'.repeat(198)}🚀`;
      const clamped200 = formatOrgName(fitBoundary, 'slug');
      expect(clamped200).toBe(fitBoundary);
      expect(clamped200.length).toBe(200);
      expect(LONE_SURROGATE_RE.test(clamped200)).toBe(false);

      // Invisible/BiDi-only name falls back to slug.
      expect(formatOrgName(' \u202E\u200B\u0000\r\n\t ', 'cong-ty-du-phong')).toBe('cong-ty-du-phong');
      // Both invisible falls back to 'org'.
      expect(formatOrgName('\u200B', '\u202E')).toBe('org');
    });

    it('queues weeklyNotice mail with sanitized surrogate-safe org name passing zWeeklyMail and day-only audit', async () => {
      const dirtyOrgName = `${'A'.repeat(199)}🚀\u202E\r\n\u0000`;
      const h = createHarness(
        {
          weeklyDue: { meetings: 1, decisions: 2, open_items: 1, overdue: 0, cut: false, english: true },
          weeklyTracked: 3,
          orgSlug: 'acme-vn',
          orgName: dirtyOrgName,
          memberEmail: 'lan@weekly.test',
        },
        { actor: { type: 'system', component: 'meetings.weekly' } },
      );

      const res = await weeklyNotice.handler(h.ctx, { userId: USER_ID, day: '2026-11-16' });
      expect(res).toEqual({ notified: true, mailed: true, notificationId: NOTIF_ID });
      expect(h.mailPayloads).toHaveLength(1);

      const parsed = zWeeklyMail.parse(h.mailPayloads[0]);
      expect(parsed.org).toBe('A'.repeat(199));
      expect(LONE_SURROGATE_RE.test(parsed.org)).toBe(false);
      expect(UNSAFE_DISPLAY_RE.test(parsed.org)).toBe(false);
      expect(parsed.lang).toBe('en');
      expect(parsed.tracked).toBe(3);
      expect(h.audits).toEqual([{ day: '2026-11-16' }]);
      expect(h.getMaxInFlight()).toBe(1);
    });
  });

  describe('4. shared per-(org, user) advisory lock serialization across weeklySet and weeklyNotice', () => {
    it('acquires the exact same case-folded meetings.weekly.user lock key first in weeklySet (opt-out & opt-in) and weeklyNotice', async () => {
      const upperOrg = ORG_ID.toUpperCase();
      const upperUser = USER_ID.toUpperCase();
      const expectedKey = `${WEEKLY_USER_LOCK_PREFIX}:${ORG_ID}:${USER_ID}`;
      expect(weeklyUserLockKey(upperOrg, upperUser)).toBe(expectedKey);

      // 1. weeklySet opt-out (enabled: false)
      const hOff = createHarness({}, { orgId: upperOrg, actor: { type: 'user', userId: upperUser, aal: 'aal1' } });
      await weeklySet.handler(hOff.ctx, { enabled: false, minute: 480, timeZone: 'Asia/Ho_Chi_Minh', language: 'vi' });
      expect(hOff.events).toEqual(['advisory_lock', 'weekly_delete', 'audit']);
      expect(hOff.queries[0]?.parameters).toEqual([expectedKey]);

      // 2. weeklySet opt-in (enabled: true)
      const hOn = createHarness(
        { memberExists: true, servedZones: ['Asia/Ho_Chi_Minh'] },
        { orgId: upperOrg, actor: { type: 'user', userId: upperUser, aal: 'aal1' } },
      );
      await weeklySet.handler(hOn.ctx, { enabled: true, minute: 480, timeZone: 'Asia/Ho_Chi_Minh', language: 'vi' });
      expect(hOn.events).toEqual(['advisory_lock', 'member_lock', 'tz_check', 'weekly_upsert', 'audit']);
      expect(hOn.queries[0]?.parameters).toEqual([expectedKey]);

      // 3. weeklyNotice
      const hNotice = createHarness(
        { weeklyDue: { meetings: 1, decisions: 1, open_items: 0, overdue: 0, cut: false, english: false } },
        { orgId: upperOrg, actor: { type: 'system', component: 'meetings.weekly' } },
      );
      await weeklyNotice.handler(hNotice.ctx, { userId: upperUser, day: '2026-11-16' });
      expect(hNotice.events[0]).toBe('advisory_lock');
      expect(hNotice.events[1]).toBe('weekly_due');
      expect(hNotice.queries[0]?.parameters).toEqual([expectedKey]);
      expect((hNotice.queries[0]?.sql ?? '').toLowerCase()).toContain('pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(');
    });

    it('aborts notification and email cleanly when a concurrent opt-out commits before weeklyNotice acquires the shared lock', async () => {
      const state: MockDbState = {
        weeklyDue: { meetings: 2, decisions: 3, open_items: 1, overdue: 0, cut: false, english: false },
      };
      const h = createHarness(state, {
        actor: { type: 'system', component: 'meetings.weekly' },
        onAdvisoryLock: () => {
          // Simulates weeklySet(enabled: false) committing while weeklyNotice waited for the lock.
          state.weeklyDue = null;
        },
      });

      const res = await weeklyNotice.handler(h.ctx, { userId: USER_ID, day: '2026-11-16' });
      expect(res).toEqual({ notified: false, mailed: false });
      expect(h.events).toEqual(['advisory_lock', 'weekly_due']);
      expect(h.mailPayloads).toHaveLength(0);
      expect(h.audits).toHaveLength(0);
    });

    it('rejects non-system actors in weeklyNotice before acquiring any lock', async () => {
      const h = createHarness({}, { actor: { type: 'user', userId: USER_ID, aal: 'aal1' } });
      await expect(weeklyNotice.handler(h.ctx, { userId: USER_ID, day: '2026-11-16' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      expect(h.queries).toHaveLength(0);
    });
  });

  describe('5. digestFacts bounded reads, invisible-decision scrubbing, and invalid started_at guard', () => {
    it('applies explicit .limit(ids.length) on ludy_meetings.meeting_result and keeps queries strictly sequential', async () => {
      const h = createHarness({
        digestMeetings: [{ id: meetingId(1), title: 'Họp tuần', started_at: new Date('2026-11-15T02:00:00.000Z') }],
        digestResults: [{ meeting_id: meetingId(1), decisions: ['Chốt lịch triển khai'] }],
      });

      const res = await digestFacts.handler(h.queryCtx, { days: 7 });
      expect(res.meetings).toHaveLength(1);
      expect(h.getMaxInFlight()).toBe(1);

      const resultsQuery = h.queries.find((q) =>
        q.sql.toLowerCase().startsWith('select "meeting_id", "decisions" from "ludy_meetings"."meeting_result"'),
      );
      expect(resultsQuery).toBeDefined();
      expect(extractLimit(resultsQuery!)).toBe(1);
    });

    it('scrubs invisible/control/BiDi-only decision strings, bounds per-meeting JSONB scans, and preserves cut detection', async () => {
      expect(sanitizeDigestDecision('\u200B')).toBe('');
      expect(sanitizeDigestDecision('\u202E\u202C\u2066\u2069\uFEFF')).toBe('');
      expect(sanitizeDigestDecision('\u0000\r\n\t\u001b\u3164\u2800')).toBe('');
      expect(sanitizeDigestDecision(12345)).toBe('');
      expect(sanitizeDigestDecision('Chốt\u202E giá \u200B15 triệu\u202C')).toBe('Chốt giá 15 triệu');

      // Pathological JSONB array padded past DIGEST_DECISIONS_SCAN_MAX with invisible strings stops at the scan cap.
      const padded = [...Array.from({ length: DIGEST_DECISIONS_SCAN_MAX }, () => '\u200B\u202E'), 'Quyết định quá giới hạn quét'];
      expect(extractDigestDecisions(padded)).toEqual([]);

      // Valid decisions beyond DIGEST_DECISIONS_MAX keep DIGEST_DECISIONS_MAX + 1 so digestFacts sets cut = true.
      const many = Array.from({ length: DIGEST_DECISIONS_MAX + 10 }, (_, i) => `Quyết định ${i + 1}`);
      expect(extractDigestDecisions(many)).toHaveLength(DIGEST_DECISIONS_MAX + 1);

      // End-to-end digestFacts drops a meeting with only invisible decisions and keeps clean decisions on another.
      const hOnlyInvisible = createHarness({
        digestMeetings: [{ id: meetingId(1), title: 'Họp rỗng', started_at: new Date('2026-11-15T02:00:00.000Z') }],
        digestResults: [{ meeting_id: meetingId(1), decisions: ['', '   ', '\u200B', '\u202E\u202C', '\uFEFF', '\u0000\n', null, 42] }],
      });
      const emptyRes = await digestFacts.handler(hOnlyInvisible.queryCtx, { days: 7 });
      expect(emptyRes).toEqual({ days: 7, meetings: [], cut: false, empty: true });

      const hMixed = createHarness({
        digestMeetings: [{ id: meetingId(2), title: 'Họp dài', started_at: new Date('2026-11-15T02:00:00.000Z') }],
        digestResults: [
          {
            meeting_id: meetingId(2),
            decisions: ['\u200B', '\u202E', ...Array.from({ length: DIGEST_DECISIONS_MAX + 5 }, (_, i) => `Quyết định \u200B${i + 1}`)],
          },
        ],
      });
      const mixedRes = await digestFacts.handler(hMixed.queryCtx, { days: 7 });
      expect(mixedRes.empty).toBe(false);
      expect(mixedRes.cut).toBe(true);
      expect(mixedRes.meetings).toHaveLength(1);
      expect(mixedRes.meetings[0]?.decisions).toHaveLength(DIGEST_DECISIONS_MAX);
      expect(mixedRes.meetings[0]?.decisions[0]).toBe('Quyết định 1');
    });

    it('guards invalid started_at values without throwing RangeError and stays compatible with digestLines', async () => {
      const fixedNow = new Date('2026-11-16T08:00:00.000Z');
      expect(safeStartedAtIso(new Date('2026-11-14T05:31:00Z'), fixedNow)).toBe('2026-11-14T05:31:00.000Z');
      expect(safeStartedAtIso('2026-11-14T05:31:00Z', fixedNow)).toBe('2026-11-14T05:31:00.000Z');
      expect(safeStartedAtIso('not-a-date', fixedNow)).toBe(fixedNow.toISOString());
      expect(safeStartedAtIso(new Date(Number.NaN), fixedNow)).toBe(fixedNow.toISOString());
      expect(safeStartedAtIso(null, fixedNow)).toBe(fixedNow.toISOString());
      expect(safeStartedAtIso(undefined, fixedNow)).toBe(fixedNow.toISOString());
      expect(safeStartedAtIso(Number.POSITIVE_INFINITY, fixedNow)).toBe(fixedNow.toISOString());

      const h = createHarness(
        {
          digestMeetings: [
            { id: meetingId(1), title: 'Họp ngày hỏng chuỗi', started_at: 'not-a-date' },
            { id: meetingId(2), title: 'Họp ngày NaN', started_at: new Date(Number.NaN) },
            { id: meetingId(3), title: 'Họp ngày null', started_at: null },
            { id: meetingId(4), title: 'Họp hợp lệ', started_at: new Date('2026-11-14T05:31:00.000Z') },
          ],
          digestResults: [
            { meeting_id: meetingId(1), decisions: ['Quyết định 1'] },
            { meeting_id: meetingId(2), decisions: ['Quyết định 2'] },
            { meeting_id: meetingId(3), decisions: ['Quyết định 3'] },
            { meeting_id: meetingId(4), decisions: ['Quyết định 4'] },
          ],
          openActionRows: [
            {
              meeting_id: meetingId(4),
              id: actionItemId(1),
              title: 'Gửi hợp đồng',
              who_drafted: 'Lan',
              who_parsed: null,
              when_drafted: 'thứ sáu',
              when_parsed: null,
              status: 'suggested',
              task_id: null,
              task_status: null,
              task_due: null,
              seat_title: null,
              seat_holder: null,
            },
          ],
        },
        { now: fixedNow },
      );

      const res = await digestFacts.handler(h.queryCtx, { days: 7 });
      expect(res.meetings.map((m) => m.startedAt)).toEqual([
        fixedNow.toISOString(),
        fixedNow.toISOString(),
        fixedNow.toISOString(),
        '2026-11-14T05:31:00.000Z',
      ]);
      // Downstream digestLines must parse every startedAt without throwing RangeError.
      const lines = digestLines(res);
      expect(lines).toHaveLength(5);
      expect(lines[0]?.date).toBe('2026-11-16');
      expect(lines[3]?.date).toBe('2026-11-14');
    });
  });

  describe('6. weeklySet TIME_ZONE_NOT_SERVED error sanitization', () => {
    it('strips control, BiDi, zero-width, and newline chars and caps length without splitting surrogate pairs', () => {
      const dirty = `Antarctica/Troll\r\n\u202E\u0000\u001b\u009b\u2066\u200B\uD800${'X'.repeat(120)}`;
      const sanitized = sanitizeTimeZoneLabel(dirty);
      expect(sanitized.length).toBeLessThanOrEqual(TIME_ZONE_ERROR_LABEL_MAX);
      expect(UNSAFE_DISPLAY_RE.test(sanitized)).toBe(false);
      expect(LONE_SURROGATE_RE.test(sanitized)).toBe(false);
      expect(sanitized.startsWith('Antarctica/Troll')).toBe(true);

      // Surrogate pair at the 64 UTF-16 unit boundary is not split.
      const boundary = `${'Z'.repeat(TIME_ZONE_ERROR_LABEL_MAX - 1)}🚀`;
      const safeBoundary = sanitizeTimeZoneLabel(boundary);
      expect(safeBoundary).toBe('Z'.repeat(TIME_ZONE_ERROR_LABEL_MAX - 1));
      expect(LONE_SURROGATE_RE.test(safeBoundary)).toBe(false);

      // Control/BiDi-only input falls back cleanly.
      expect(sanitizeTimeZoneLabel('\r\n\u202E\u0000\u200B')).toBe('unknown');
    });

    it('interpolates sanitized timeZone into TIME_ZONE_NOT_SERVED without persisting any row', async () => {
      const injectedZone = `Bad/Zone\r\n\u202E\u0000\u001b${'A'.repeat(100)}`;
      const h = createHarness({ memberExists: true, servedZones: [] });

      let caught: unknown = null;
      try {
        await weeklySet.handler(h.ctx, {
          enabled: true,
          minute: 480,
          timeZone: injectedZone,
          language: 'vi',
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(DomainError);
      const err = caught as DomainError;
      expect(err.code).toBe('TIME_ZONE_NOT_SERVED');
      expect(err.status).toBe(422);
      expect(UNSAFE_DISPLAY_RE.test(err.message)).toBe(false);
      expect(LONE_SURROGATE_RE.test(err.message)).toBe(false);
      expect(err.message).toContain(`"${sanitizeTimeZoneLabel(injectedZone)}"`);
      expect(h.events).toEqual(['advisory_lock', 'member_lock', 'tz_check']);
      expect(h.audits).toHaveLength(0);
    });
  });
});
