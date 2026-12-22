// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/hr-attach.ts (#11505):
//   1. Strictly sequential ctx.trx execution (zero Promise.all, maxInFlight === 1) across attachHr, detachHr, hrLinks, and hrStatus
//   2. Post-lock authorization, org flag, recorder ownership, visibility, and retention TOCTOU re-checks in attachHr
//   3. Deterministic clockNow(ctx) retention filtering in attachHr and hrStatus across UTC+7 midnight + safe ISO timestamp serialization
//   4. Case-insensitive UUID canonicalization and explicit SQL LIMIT bounds on all batch queries
//   5. Invisible-only / BiDi-only summary rejection while keeping computeHrMinutesKey byte-for-byte identical for valid text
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
  HR_MINUTES_COPY_NOTICE_VERSION,
  zMeetingsHrLinksInput,
  zMeetingsHrStatusInput,
  type HrMinutesCopyCreateResult,
  type MeetingsAttachHrInput,
  type MeetingsAttachHrResult,
  type MeetingsDetachHrInput,
  type MeetingsDetachHrResult,
  type MeetingsHrLinksResult,
  type MeetingsHrStatusResult,
} from '@ludy/kernel-contract';
import type { CommandContext, QueryContext } from '@ludy/kernel-runtime';
import {
  buildMeetingsHrAttachCommands,
  buildMeetingsHrAttachQueries,
  computeHrMinutesKey,
  safeIsoTimestamp,
} from '../src/hr-attach.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_ID = '00000000-0000-7000-8000-0000000001a1';
const OTHER_USER_ID = '00000000-0000-7000-8000-0000000002b2';
const MEETING_A = '00000000-0000-4000-8000-0000000003a1';
const MEETING_B = '00000000-0000-4000-8000-0000000003b2';
const TARGET_ID = '00000000-0000-4000-8000-0000000004c1';
const COPY_A = '00000000-0000-4000-8000-0000000005d1';
const COPY_B = '00000000-0000-4000-8000-0000000005d2';
const LINK_A = '00000000-0000-4000-8000-0000000006e1';

// 16:30Z on 2026-12-20 is 23:30 on 2026-12-20 in Vietnam (UTC+7).
const VN_BEFORE_MIDNIGHT = new Date('2026-12-20T16:30:00.000Z');
// 17:30Z on 2026-12-20 is 00:30 on 2026-12-21 in Vietnam (UTC+7).
const VN_AFTER_MIDNIGHT = new Date('2026-12-20T17:30:00.000Z');

const commands = buildMeetingsHrAttachCommands([HR_MINUTES_COPY_NOTICE_VERSION]);
const queries = buildMeetingsHrAttachQueries([HR_MINUTES_COPY_NOTICE_VERSION]);

type MeetingsHrLinksInput = ReturnType<typeof zMeetingsHrLinksInput.parse>;
type MeetingsHrStatusInput = ReturnType<typeof zMeetingsHrStatusInput.parse>;

const attachHrHandler = commands[0]!.handler as (
  ctx: CommandContext,
  input: MeetingsAttachHrInput,
) => Promise<MeetingsAttachHrResult>;
const detachHrHandler = commands[1]!.handler as (
  ctx: CommandContext,
  input: MeetingsDetachHrInput,
) => Promise<MeetingsDetachHrResult>;
const hrLinksHandler = queries[0]!.handler as (
  ctx: QueryContext,
  input: MeetingsHrLinksInput,
) => Promise<MeetingsHrLinksResult>;
const hrStatusHandler = queries[1]!.handler as (
  ctx: QueryContext,
  input: MeetingsHrStatusInput,
) => Promise<MeetingsHrStatusResult>;

interface HarnessOpts {
  orgId?: string;
  actor?: CommandContext['actor'];
  role?: MemberRole | null;
  now?: Date;
  parentCommand?: string | null;
  installedModules?: ReadonlySet<string>;
  execute?: (sqlText: string, compiled: CompiledQuery, index: number) => unknown[] | Promise<unknown[]>;
  runHandler?: (name: string, input: unknown) => Promise<unknown>;
  tryRunHandler?: (name: string, input: unknown) => Promise<unknown>;
}

function createHarness(opts: HarnessOpts = {}) {
  const executed: CompiledQuery[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const tryRunCalls: Array<{ name: string; input: unknown }> = [];
  const auditCalls: Array<Record<string, unknown>> = [];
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
        const index = executed.length;
        executed.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ').trim();
        const rows = opts.execute ? await opts.execute(normalized, compiled, index) : [];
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
  const actor: CommandContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };
  const installedModules = opts.installedModules ?? new Set(['hr', 'meetings']);

  const ctxObj: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor,
    role: opts.role === undefined ? ('admin' as const) : opts.role,
    trx,
    parentCommand: opts.parentCommand ?? null,
    now: opts.now ?? VN_BEFORE_MIDNIGHT,
    installed: (moduleName: string) => installedModules.has(moduleName),
    run: async (name: string, input: unknown) => {
      runCalls.push({ name, input });
      if (opts.runHandler) return await opts.runHandler(name, input);
      const res: HrMinutesCopyCreateResult = { copyId: COPY_A, replaced: false, replacedCopyId: null };
      return res;
    },
    tryRun: async (name: string, input: unknown) => {
      tryRunCalls.push({ name, input });
      if (opts.tryRunHandler) return await opts.tryRunHandler(name, input);
      return { status: 'ok' as const, value: undefined };
    },
    audit: (facts: Record<string, unknown>) => {
      auditCalls.push(facts);
    },
  };

  return {
    cmdCtx: ctxObj as unknown as CommandContext,
    queryCtx: ctxObj as unknown as QueryContext,
    executed,
    runCalls,
    tryRunCalls,
    auditCalls,
    getMaxInFlight: () => maxInFlight,
  };
}

function defaultAttachInput(overrides: Partial<MeetingsAttachHrInput> = {}): MeetingsAttachHrInput {
  return {
    meetingId: MEETING_A,
    kind: 'interview',
    targetId: TARGET_ID,
    consentMethod: 'told_at_start',
    consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
    consentSubjectName: 'Nguyen Thi Mai',
    confirmed: true,
    ...overrides,
  };
}

describe('hr-attach.ts hardening (#11505)', () => {
  describe('1. strictly sequential ctx.trx execution and lock DAG order', () => {
    it('executes attachHr strictly sequentially, preserves lockMeeting -> lockHrAttach DAG, and passes clockNow(ctx)', async () => {
      const sqlOrder: string[] = [];
      const h = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          sqlOrder.push(sqlText);
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'admin' }];
          if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('from ludy_meetings.meeting ') && sqlText.includes('visibility')) {
            return [{ recorder_user_id: RECORDER_ID.toUpperCase(), visibility: 'attendees', language: 'vi', text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID.toUpperCase(), text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ summary: 'Line 1\nLine 2', decisions: ['Proceed'], feature: 'meetings.summary' }];
          }
          if (sqlText.includes('from ludy_meetings.action_item')) {
            return [{ title: 'Send offer', who_drafted: 'HR', when_drafted: 'Friday' }];
          }
          if (sqlText.includes('insert into ludy_meetings.minutes_hr_link')) {
            return [{ id: LINK_A }];
          }
          return [];
        },
      });

      const res = await attachHrHandler(h.cmdCtx, defaultAttachInput());
      expect(res.copyId).toBe(COPY_A);
      expect(res.linkId).toBe(LINK_A);
      expect(h.getMaxInFlight()).toBe(1);

      const lockMeetingIdx = sqlOrder.findIndex((s) => s.includes('for no key update'));
      const lockHrAttachIdx = sqlOrder.findIndex((s) => s.includes('pg_advisory_xact_lock'));
      const postLockTenantIdx = sqlOrder.findLastIndex((s) => s.includes('from ludy_kernel.tenant '));
      const postLockMemberIdx = sqlOrder.findLastIndex((s) => s.includes('from ludy_kernel.tenant_member'));
      const postLockMeetingIdx = sqlOrder.findIndex((s) => s.includes('from ludy_meetings.meeting ') && s.includes('visibility'));

      expect(lockMeetingIdx).toBeGreaterThan(-1);
      expect(lockHrAttachIdx).toBeGreaterThan(lockMeetingIdx);
      expect(postLockTenantIdx).toBeGreaterThan(lockHrAttachIdx);
      expect(postLockMemberIdx).toBeGreaterThan(lockHrAttachIdx);
      expect(postLockMeetingIdx).toBeGreaterThan(lockHrAttachIdx);
      const expectedMinutesKey = computeHrMinutesKey({
        language: 'vi',
        summary: 'Line 1\nLine 2',
        decisions: ['Proceed'],
        actionItems: [{ title: 'Send offer', who: 'HR', when: 'Friday' }],
        feature: 'meetings.summary',
      });
      expect(res.minutesKey).toBe(expectedMinutesKey);
      expect(h.runCalls[0]?.input).toMatchObject({
        consentConfirmedAt: VN_BEFORE_MIDNIGHT.toISOString(),
        summary: 'Line 1\nLine 2',
        minutesKey: expectedMinutesKey,
      });
    });

    it('executes detachHr strictly sequentially and preserves nested hr.minutes_copy.delete deadlock guard', async () => {
      // Top-level detachHr: acquires FOR UPDATE -> pg_advisory_xact_lock and calls hr.minutes_copy.delete via tryRun.
      const topSql: string[] = [];
      const top = createHarness({
        actor: { type: 'user', userId: RECORDER_ID.toUpperCase(), aal: 'aal1' },
        execute: (sqlText) => {
          topSql.push(sqlText);
          if (sqlText.includes('from ludy_meetings.meeting ') && sqlText.includes('for update')) {
            return [{ recorder_user_id: RECORDER_ID }];
          }
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ recorder_user_id: RECORDER_ID }];
          }
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'member' }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('delete from ludy_meetings.minutes_hr_link')) return [{ id: LINK_A }];
          return [];
        },
      });
      const topRes = await detachHrHandler(top.cmdCtx, { meetingId: MEETING_A, copyId: COPY_A });
      expect(topRes).toEqual({ meetingId: MEETING_A, copyId: COPY_A, detached: true });
      expect(top.getMaxInFlight()).toBe(1);
      expect(topSql.some((s) => s.includes('for share'))).toBe(false);
      const forUpdateIdx = topSql.findIndex((s) => s.includes('for update'));
      const advisoryIdx = topSql.findIndex((s) => s.includes('pg_advisory_xact_lock'));
      expect(forUpdateIdx).toBeGreaterThan(-1);
      expect(advisoryIdx).toBeGreaterThan(forUpdateIdx);
      expect(top.tryRunCalls).toEqual([{ name: 'hr.minutes_copy.delete', input: { copyId: COPY_A } }]);

      // Nested from hr.minutes_copy.delete: skips FOR UPDATE + advisory lock and does not re-enter hr.minutes_copy.delete.
      const nestedSql: string[] = [];
      const nested = createHarness({
        parentCommand: 'hr.minutes_copy.delete',
        execute: (sqlText) => {
          nestedSql.push(sqlText);
          if (sqlText.includes('from ludy_meetings.meeting ')) return [];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('delete from ludy_meetings.minutes_hr_link')) return [{ id: LINK_A }];
          return [];
        },
      });
      const nestedRes = await detachHrHandler(nested.cmdCtx, { meetingId: MEETING_A, copyId: COPY_A });
      expect(nestedRes).toEqual({ meetingId: MEETING_A, copyId: COPY_A, detached: true });
      expect(nested.getMaxInFlight()).toBe(1);
      expect(nestedSql.some((s) => s.includes('for update') || s.includes('pg_advisory_xact_lock'))).toBe(false);
      expect(nested.tryRunCalls).toEqual([]);
    });

    it('executes hrLinks strictly sequentially with case-insensitive recorder check and safe ISO timestamps', async () => {
      const h = createHarness({
        actor: { type: 'user', userId: RECORDER_ID.toUpperCase(), aal: 'aal1' },
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_meetings.meeting ')) return [{ recorder_user_id: RECORDER_ID }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'member' }];
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_meetings.minutes_hr_link')) {
            return [
              { id: LINK_A, copy_id: COPY_A, created_at: new Date('2026-12-20T10:00:00.000Z') },
              { id: TARGET_ID, copy_id: COPY_B, created_at: new Date(Number.NaN) },
            ];
          }
          return [];
        },
      });

      const res = await hrLinksHandler(h.queryCtx, { meetingId: MEETING_A });
      expect(h.getMaxInFlight()).toBe(1);
      expect(res).toEqual({
        enabled: true,
        legalSignOffReady: true,
        items: [
          { id: LINK_A, copyId: COPY_A, createdAt: '2026-12-20T10:00:00.000Z' },
          { id: TARGET_ID, copyId: COPY_B, createdAt: '' },
        ],
      });
    });

    it('executes hrStatus and readPublishedSnapshotsBatch strictly sequentially (maxInFlight === 1)', async () => {
      const expectedKey = computeHrMinutesKey({
        language: 'vi',
        summary: 'Published summary',
        decisions: ['Approve'],
        actionItems: [{ title: 'Follow up', who: 'HR', when: 'Monday' }],
        feature: 'meetings.summary',
      });
      const h = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('from ludy_meetings.minutes_hr_link')) {
            return [{ copy_id: COPY_A, meeting_id: MEETING_A }];
          }
          if (sqlText.includes('from ludy_kernel.audit_event')) return [];
          if (sqlText.includes('from ludy_meetings.meeting ')) return [{ id: MEETING_A, language: 'vi' }];
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ meeting_id: MEETING_A, summary: 'Published summary', decisions: ['Approve'], feature: 'meetings.summary' }];
          }
          if (sqlText.includes('from ludy_meetings.action_item')) {
            return [{ meeting_id: MEETING_A, title: 'Follow up', who_drafted: 'HR', when_drafted: 'Monday' }];
          }
          return [];
        },
      });

      const res = await hrStatusHandler(h.queryCtx, {
        items: [
          {
            copyId: COPY_A,
            meetingId: MEETING_A,
            minutesKey: expectedKey,
            attachedAt: '2026-12-20T10:00:00.000Z',
          },
        ],
      });
      expect(h.getMaxInFlight()).toBe(1);
      expect(res).toEqual({ items: [{ copyId: COPY_A, status: 'current' }] });
    });
  });

  describe('2. post-lock TOCTOU re-checks in attachHr', () => {
    it('passes clockNow(ctx) to pre-lock openMeeting across UTC+7 midnight', async () => {
      const expired = createHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          return [];
        },
      });
      await expect(attachHrHandler(expired.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      expect(expired.executed.some((q) => q.sql.toLowerCase().includes('for no key update'))).toBe(false);
    });

    it('rejects with HR_MINUTES_OFF (409) when org switch is disabled concurrently before locks complete', async () => {
      let tenantReads = 0;
      const h = createHarness({
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) {
            tenantReads += 1;
            return [{ hr_minutes_attach: tenantReads === 1 }];
          }
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: null }];
          }
          return [];
        },
      });

      await expect(attachHrHandler(h.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'HR_MINUTES_OFF',
        status: 409,
      });
      expect(tenantReads).toBe(2);
      expect(h.runCalls).toEqual([]);
    });

    it('rejects with FORBIDDEN (403) when caller role is demoted from admin to member after locks', async () => {
      let memberReads = 0;
      const h = createHarness({
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) {
            memberReads += 1;
            return [{ role: memberReads === 1 ? 'admin' : 'member' }];
          }
          if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: null }];
          }
          return [];
        },
      });

      await expect(attachHrHandler(h.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      expect(memberReads).toBe(2);
      expect(h.runCalls).toEqual([]);
    });

    it('distinguishes concurrent recorder transfer (403 FORBIDDEN) from concurrent deletion/expiry (404 MEETING_NOT_FOUND) when lockMeeting returns 0 rows', async () => {
      // Case A: Recorder transferred concurrently while caller can still read unexpired meeting -> 403 FORBIDDEN.
      let openCount = 0;
      const transferred = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'admin' }];
          if (sqlText.includes('for no key update')) return [];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            openCount += 1;
            return [
              {
                id: MEETING_A,
                recorder_user_id: openCount === 1 ? RECORDER_ID : OTHER_USER_ID,
                text_day: '2026-12-21',
              },
            ];
          }
          return [];
        },
      });
      await expect(attachHrHandler(transferred.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });

      // Case B: Meeting concurrently deleted -> 404 MEETING_NOT_FOUND.
      let delOpenCount = 0;
      const deleted = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'admin' }];
          if (sqlText.includes('for no key update')) return [];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            delOpenCount += 1;
            return delOpenCount === 1 ? [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }] : [];
          }
          return [];
        },
      });
      await expect(attachHrHandler(deleted.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });

      // Case C: Meeting concurrently expired on text_retention_date -> 404 MEETING_NOT_FOUND even if recorder also changed.
      let expOpenCount = 0;
      const expired = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'admin' }];
          if (sqlText.includes('for no key update')) return [];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            expOpenCount += 1;
            return [
              {
                id: MEETING_A,
                recorder_user_id: expOpenCount === 1 ? RECORDER_ID : OTHER_USER_ID,
                text_day: expOpenCount === 1 ? '2026-12-21' : '2026-12-20',
              },
            ];
          }
          return [];
        },
      });
      await expect(attachHrHandler(expired.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
    });

    it('maps post-lock concurrent deletion, retention expiry, recorder transfer, and visibility change cleanly (zero NoResultError)', async () => {
      // 1. Post-lock SELECT returns 0 rows -> MEETING_NOT_FOUND (404), never Kysely NoResultError.
      const vanished = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('from ludy_meetings.meeting ') && sqlText.includes('visibility')) return [];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          return [];
        },
      });
      await expect(attachHrHandler(vanished.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });

      // 2. Post-lock row has expired text_retention_date <= vnDay(now) -> MEETING_NOT_FOUND (404).
      const postExpired = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('from ludy_meetings.meeting ') && sqlText.includes('visibility')) {
            return [{ recorder_user_id: RECORDER_ID, visibility: 'attendees', language: 'vi', text_day: '2026-12-20' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          return [];
        },
      });
      await expect(attachHrHandler(postExpired.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });

      // 3. Post-lock row has transferred recorder on unexpired meeting -> FORBIDDEN (403).
      const postTransfer = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('from ludy_meetings.meeting ') && sqlText.includes('visibility')) {
            return [{ recorder_user_id: OTHER_USER_ID, visibility: 'attendees', language: 'vi', text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          return [];
        },
      });
      await expect(attachHrHandler(postTransfer.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });

      // 4. Post-lock row changed visibility to org -> HR_MINUTES_MEETING_VISIBILITY (422).
      const postVisibility = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('from ludy_meetings.meeting ') && sqlText.includes('visibility')) {
            return [{ recorder_user_id: RECORDER_ID, visibility: 'org', language: 'vi', text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          return [];
        },
      });
      await expect(attachHrHandler(postVisibility.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
        code: 'HR_MINUTES_MEETING_VISIBILITY',
        status: 422,
      });
    });
  });

  describe('3. deterministic clock retention in hrStatus and safe ISO timestamps', () => {
    it('filters ludy_meetings.meeting in hrStatus with vnDay(clockNow(ctx)) across UTC+7 midnight and skips snapshot reads for expired meetings', async () => {
      const key = 'a'.repeat(64);
      const before = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('from ludy_meetings.minutes_hr_link')) {
            return [{ copy_id: COPY_A, meeting_id: MEETING_A }];
          }
          if (sqlText.includes('from ludy_kernel.audit_event')) return [];
          // Simulate expired meeting excluded by text_retention_date filter.
          if (sqlText.includes('from ludy_meetings.meeting ')) return [];
          return [];
        },
      });
      const beforeRes = await hrStatusHandler(before.queryCtx, {
        items: [{ copyId: COPY_A, meetingId: MEETING_A, minutesKey: key, attachedAt: '2026-12-20T10:00:00.000Z' }],
      });
      const beforeMeetingSql = before.executed.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
      expect(beforeMeetingSql?.sql.toLowerCase()).toContain('text_retention_date');
      expect(beforeMeetingSql?.parameters).toContain('2026-12-20');
      expect(beforeMeetingSql?.parameters).not.toContain('2026-12-21');
      // Expired meeting excluded from readableMeetings -> never queries meeting_result or action_item.
      expect(before.executed.some((q) => q.sql.toLowerCase().includes('meeting_result'))).toBe(false);
      expect(before.executed.some((q) => q.sql.toLowerCase().includes('action_item'))).toBe(false);
      expect(beforeRes).toEqual({ items: [{ copyId: COPY_A, status: 'current' }] });

      const after = createHarness({
        now: VN_AFTER_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('from ludy_meetings.minutes_hr_link')) {
            return [{ copy_id: COPY_A, meeting_id: MEETING_A }];
          }
          return [];
        },
      });
      await hrStatusHandler(after.queryCtx, {
        items: [{ copyId: COPY_A, meetingId: MEETING_A, minutesKey: key, attachedAt: '2026-12-20T10:00:00.000Z' }],
      });
      const afterMeetingSql = after.executed.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
      expect(afterMeetingSql?.parameters).toContain('2026-12-21');
      expect(afterMeetingSql?.parameters).not.toContain('2026-12-20');
    });

    it('safeIsoTimestamp serializes valid values and never throws RangeError on invalid inputs', () => {
      expect(safeIsoTimestamp(new Date('2026-12-20T10:00:00.000Z'))).toBe('2026-12-20T10:00:00.000Z');
      expect(safeIsoTimestamp('2026-12-20T10:00:00Z')).toBe('2026-12-20T10:00:00.000Z');
      expect(safeIsoTimestamp(Date.UTC(2026, 11, 20, 10, 0, 0))).toBe('2026-12-20T10:00:00.000Z');
      expect(safeIsoTimestamp(new Date(Number.NaN))).toBe('');
      expect(safeIsoTimestamp('not-a-date')).toBe('');
      expect(safeIsoTimestamp('   ')).toBe('');
      expect(safeIsoTimestamp(Number.POSITIVE_INFINITY)).toBe('');
      expect(safeIsoTimestamp(1e20)).toBe('');
      expect(safeIsoTimestamp(null)).toBe('');
      expect(safeIsoTimestamp(undefined)).toBe('');
      expect(safeIsoTimestamp({})).toBe('');
    });
  });

  describe('4. UUID case canonicalization and explicit LIMIT bounds on all batch queries', () => {
    it('deduplicates mixed-case copyIds in lowercase and binds explicit LIMIT caps to all batch queries in hrStatus', async () => {
      const keyA = computeHrMinutesKey({
        language: 'vi',
        summary: 'Summary A',
        decisions: [],
        actionItems: [],
        feature: 'meetings.summary',
      });
      const keyB = computeHrMinutesKey({
        language: 'en',
        summary: 'Summary B',
        decisions: [],
        actionItems: [],
        feature: 'manual',
      });
      const h = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'admin' }];
          if (sqlText.includes('from ludy_meetings.minutes_hr_link')) {
            return [
              { copy_id: COPY_A, meeting_id: MEETING_A },
              { copy_id: COPY_B, meeting_id: MEETING_B },
            ];
          }
          if (sqlText.includes('from ludy_kernel.audit_event')) return [];
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [
              { id: MEETING_A, language: 'vi' },
              { id: MEETING_B, language: 'en' },
            ];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [
              { meeting_id: MEETING_A, summary: 'Summary A', decisions: [], feature: 'meetings.summary' },
              { meeting_id: MEETING_B, summary: 'Summary B', decisions: [], feature: 'manual' },
            ];
          }
          if (sqlText.includes('from ludy_meetings.action_item')) return [];
          return [];
        },
      });

      const res = await hrStatusHandler(h.queryCtx, {
        items: [
          { copyId: COPY_A.toUpperCase(), meetingId: MEETING_A.toUpperCase(), minutesKey: keyA, attachedAt: '2026-12-20T10:00:00Z' },
          { copyId: COPY_A.toLowerCase(), meetingId: MEETING_A.toLowerCase(), minutesKey: keyA, attachedAt: '2026-12-20T10:00:00Z' },
          { copyId: COPY_B.toUpperCase(), meetingId: MEETING_B.toUpperCase(), minutesKey: keyB, attachedAt: '2026-12-20T10:00:00Z' },
        ],
      });

      expect(h.getMaxInFlight()).toBe(1);
      expect(res).toEqual({
        items: [
          { copyId: COPY_A.toUpperCase(), status: 'current' },
          { copyId: COPY_A.toLowerCase(), status: 'current' },
          { copyId: COPY_B.toUpperCase(), status: 'current' },
        ],
      });

      const linkQuery = h.executed.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."minutes_hr_link"'));
      const auditQuery = h.executed.find((q) => q.sql.toLowerCase().includes('from "ludy_kernel"."audit_event"'));
      const meetingQuery = h.executed.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
      const resultQuery = h.executed.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_result"'));
      const actionQuery = h.executed.find((q) => q.sql.toLowerCase().includes('from ludy_meetings.action_item'));

      // Mixed-case duplicate COPY_A collapsed to 2 unique lowercase copyIds -> LIMIT 2.
      expect(linkQuery?.sql.toLowerCase()).toContain('limit ');
      expect(linkQuery?.parameters).toContain(COPY_A.toLowerCase());
      expect(linkQuery?.parameters).toContain(COPY_B.toLowerCase());
      expect(linkQuery?.parameters).not.toContain(COPY_A.toUpperCase());
      expect(linkQuery?.parameters.at(-1)).toBe(2);

      // 2 verified meetings * 2 audit commands = LIMIT 4.
      expect(auditQuery?.sql.toLowerCase()).toContain('limit ');
      expect(auditQuery?.parameters.at(-1)).toBe(4);

      // 2 verified meetings -> LIMIT 2.
      expect(meetingQuery?.sql.toLowerCase()).toContain('limit ');
      expect(meetingQuery?.parameters.at(-1)).toBe(2);

      // 2 readable meetings -> LIMIT 2.
      expect(resultQuery?.sql.toLowerCase()).toContain('limit ');
      expect(resultQuery?.parameters.at(-1)).toBe(2);

      // 2 valid meetings * 200 MAX_ACTION_ITEMS = LIMIT 400.
      expect(actionQuery?.sql.toLowerCase()).toContain('limit ');
      expect(actionQuery?.parameters.at(-1)).toBe(400);
    });
  });

  describe('5. invisible-only summary guard and byte-for-byte computeHrMinutesKey stability', () => {
    it('rejects invisible-only, BiDi-only, control-only, lone-surrogate, and clipped-to-invisible summaries in attachHr', async () => {
      const badSummaries = [
        '\u200B',
        '\u200B\u200C\u200D\uFEFF\u202E\u2066\u2069\u034F',
        '   \u0000\u001F\t\n   ',
        '\uD800',
        '\u{E0001}\u{E0041}',
        `${'\u200B'.repeat(8000)}Visible past 8000 limit`,
      ];

      for (const badSummary of badSummaries) {
        const h = createHarness({
          now: VN_BEFORE_MIDNIGHT,
          execute: (sqlText) => {
            if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
            if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
            if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
            if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
            if (sqlText.includes('from ludy_meetings.meeting ') && sqlText.includes('visibility')) {
              return [{ recorder_user_id: RECORDER_ID, visibility: 'attendees', language: 'vi', text_day: '2026-12-21' }];
            }
            if (sqlText.includes('from ludy_meetings.meeting ')) {
              return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
            }
            if (sqlText.includes('from ludy_meetings.meeting_result')) {
              return [{ summary: badSummary, decisions: ['Approve'], feature: 'meetings.summary' }];
            }
            return [];
          },
        });

        await expect(attachHrHandler(h.cmdCtx, defaultAttachInput())).rejects.toMatchObject({
          code: 'MINUTES_NOT_PUBLISHED',
          status: 409,
        });
        expect(h.runCalls).toEqual([]);
      }
    });

    it('treats invisible-only published summary in hrStatus as missing snapshot (redacted) and skips action_item query', async () => {
      const h = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('from ludy_meetings.minutes_hr_link')) {
            return [{ copy_id: COPY_A, meeting_id: MEETING_A }];
          }
          if (sqlText.includes('from ludy_kernel.audit_event')) return [];
          if (sqlText.includes('from ludy_meetings.meeting ')) return [{ id: MEETING_A, language: 'vi' }];
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ meeting_id: MEETING_A, summary: '\u200B\u202E', decisions: [], feature: 'meetings.summary' }];
          }
          return [];
        },
      });

      const res = await hrStatusHandler(h.queryCtx, {
        items: [{ copyId: COPY_A, meetingId: MEETING_A, minutesKey: 'b'.repeat(64), attachedAt: '2026-12-20T10:00:00Z' }],
      });
      expect(res).toEqual({ items: [{ copyId: COPY_A, status: 'redacted' }] });
      expect(h.executed.some((q) => q.sql.toLowerCase().includes('action_item'))).toBe(false);
    });

    it('keeps computeHrMinutesKey 100% byte-for-byte identical through attachHr for valid multi-line and Unicode strings', async () => {
      const summary = 'Ứng viên mạnh về hệ thống phân tán.\nĐề xuất nhận việc.';
      const decisions = ['Gửi thư mời nhận việc'];
      const actionItems = [{ title: 'Chuẩn bị hợp đồng', who: 'Phòng Nhân sự', when: 'Thứ Sáu' }];
      const expectedKey = computeHrMinutesKey({
        language: 'vi',
        summary,
        decisions,
        actionItems,
        feature: 'meetings.summary',
      });

      const h = createHarness({
        now: VN_BEFORE_MIDNIGHT,
        execute: (sqlText) => {
          if (sqlText.includes('from ludy_kernel.tenant ')) return [{ hr_minutes_attach: true }];
          if (sqlText.includes('from ludy_kernel.tenant_member')) return [{ role: 'owner' }];
          if (sqlText.includes('for no key update')) return [{ id: MEETING_A }];
          if (sqlText.includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }];
          if (sqlText.includes('from ludy_meetings.meeting ') && sqlText.includes('visibility')) {
            return [{ recorder_user_id: RECORDER_ID, visibility: 'attendees', language: 'vi', text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting ')) {
            return [{ id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }];
          }
          if (sqlText.includes('from ludy_meetings.meeting_result')) {
            return [{ summary, decisions, feature: 'meetings.summary' }];
          }
          if (sqlText.includes('from ludy_meetings.action_item')) {
            return [{ title: 'Chuẩn bị hợp đồng', who_drafted: 'Phòng Nhân sự', when_drafted: 'Thứ Sáu' }];
          }
          if (sqlText.includes('insert into ludy_meetings.minutes_hr_link')) {
            return [{ id: LINK_A }];
          }
          return [];
        },
      });

      const res = await attachHrHandler(h.cmdCtx, defaultAttachInput());
      expect(res.minutesKey).toBe(expectedKey);
      expect(expectedKey).toMatch(/^[0-9a-f]{64}$/);
      expect(h.runCalls[0]?.input).toMatchObject({
        summary,
        decisions,
        actionItems,
        minutesKey: expectedKey,
      });
    });
  });
});
