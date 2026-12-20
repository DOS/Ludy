// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hardened meetings share-check handlers and helpers (#10466):
//   - shareCheckFacts enforces vyReason(ctx) with fail-closed error mapping while still returning { lines: [] } when published minutes yield 0 lines
//   - shareCheckStart locks ludy_meetings.meeting FOR NO KEY UPDATE via lockMeeting and revalidates recorder, retention, published minutes, non-empty lines, and vyReason post-lock
//   - readPublished bounds action_item reads at SHARE_CHECK_LINES_MAX + SHARE_CHECK_SKIPPED_MAX + 1 and propagates more / saturated skipped accurately
//   - meeting metadata is fetched in a single query without 500 NoResultError, comparing text_retention_date against vnDay(ctx.now)
//   - flagged action items use shareCheckFlat(row.title) !== '' so control/zero-width/bidi-only titles do not inflate skipped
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import { SHARE_CHECK_LINES_MAX, SHARE_CHECK_SKIPPED_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  SHARE_CHECK_ACTION_ITEMS_LIMIT,
  assertShareCheckVyAllowed,
  buildShareCheckPayload,
  clockNow,
  readShareCheckMeeting,
  shareCheckCommands,
  shareCheckFacts,
  shareCheckQueries,
  shareCheckStart,
  shareCheckStatus,
  type ShareCheckActionItemRow,
} from '../src/share-check.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const MEETING_ID = '00000000-0000-7000-8000-000000000101';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000202';
const RUN_ID = '00000000-0000-7000-8000-000000000301';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  language: string;
  text_day: string | null;
}

interface MockResultRow {
  summary: string;
  decisions: unknown;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  meetingReads?: Array<MockMeetingRow | null>;
  lockRow?: { id: string } | null;
  onLock?: () => void;
  result: MockResultRow | null;
  actionItems: ShareCheckActionItemRow[];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
}

function createHarness(initial: MockDbState, opts: { userId?: string; now?: Date } = {}) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  let meetingReadIndex = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for no key update')) {
        events.push('lock_meeting');
        state.onLock?.();
        const lockRow = state.lockRow !== undefined ? state.lockRow : state.meeting ? { id: state.meeting.id } : null;
        return { rows: (lockRow ? [lockRow] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        events.push('read_meeting');
        const row =
          state.meetingReads && meetingReadIndex < state.meetingReads.length
            ? (state.meetingReads[meetingReadIndex++] ?? null)
            : state.meeting;
        return { rows: (row ? [row] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_result"')) {
        events.push('read_result');
        return { rows: (state.result ? [state.result] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."action_item"')) {
        events.push('read_action_items');
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        let rows = state.actionItems;
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') {
            rows = rows.slice(0, limitParam);
          }
        }
        return { rows: rows as R[] };
      }

      if (lower.includes('ludy_kernel.ctx_vy_use()')) {
        events.push('vy_use');
        return { rows: [{ ok: state.vyUse ?? true }] as R[] };
      }

      if (lower.includes('ludy_kernel.global_kill_switch_on')) {
        events.push('vy_kill_switch');
        return { rows: [{ stopped: state.killSwitch ?? false }] as R[] };
      }

      if (lower.includes('ludy_kernel.ai_budget_exhausted')) {
        events.push('vy_budget');
        return { rows: [{ spent: state.budgetExhausted ?? false }] as R[] };
      }

      return { rows: [] as R[] };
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

  const run = vi.fn(async (name: string, payload: unknown) => {
    events.push(`run:${name}`);
    return { runId: RUN_ID, name, payload };
  });
  const audit = vi.fn((detail: Record<string, unknown>) => {
    events.push('audit');
    return detail;
  });

  const baseCtx = {
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const },
    trx: db as unknown as Transaction<Database>,
    now: opts.now ?? new Date('2026-12-19T10:00:00.000Z'),
    run,
    audit,
  };

  return {
    state,
    queries,
    events,
    run,
    audit,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
  };
}

const defaultMeeting = (over: Partial<MockMeetingRow> = {}): MockMeetingRow => ({
  id: MEETING_ID,
  recorder_user_id: RECORDER_ID,
  language: 'vi',
  text_day: '2026-12-31',
  ...over,
});

const defaultResult = (over: Partial<MockResultRow> = {}): MockResultRow => ({
  summary: 'Chốt kế hoạch ra mắt sản phẩm.',
  decisions: ['Giữ nguyên lịch phát hành tuần sau.'],
  ...over,
});

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('meetings share-check hardening (#10466)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('preserves exported command/query definitions, names, and sensitive read flags', () => {
    expect(shareCheckCommands.map((c) => c.name)).toEqual(['meetings.share_check.start']);
    expect(shareCheckQueries.map((q) => q.name)).toEqual(['meetings.share_check.status', 'meetings.share_check.facts']);
    expect(shareCheckStatus.sensitive).toBe(true);
    expect(shareCheckFacts.sensitive).toBe(true);
    expect(SHARE_CHECK_ACTION_ITEMS_LIMIT).toBe(SHARE_CHECK_LINES_MAX + SHARE_CHECK_SKIPPED_MAX + 1);
  });

  it('assertShareCheckVyAllowed maps every vyReason refusal to exact DomainError code and HTTP status', () => {
    expect(() => assertShareCheckVyAllowed(null)).not.toThrow();

    const cases: Array<[Exclude<Parameters<typeof assertShareCheckVyAllowed>[0], null>, string, number]> = [
      ['off', 'SHARE_CHECK_OFF', 422],
      ['forbidden', 'VY_NOT_ALLOWED', 403],
      ['paused', 'AI_BUDGET_EXHAUSTED', 422],
      ['budget', 'AI_BUDGET_EXHAUSTED', 422],
    ];
    for (const [reason, code, status] of cases) {
      let caught: unknown;
      try {
        assertShareCheckVyAllowed(reason);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code, status });
    }
  });

  it('shareCheckFacts enforces vyReason gates fail-closed before reading minutes, and still returns empty lines when published yields 0 lines', async () => {
    // 1. off -> SHARE_CHECK_OFF (422)
    setSummaryEnabled(false);
    const offH = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [] });
    const offErr = await catchDomainError(() => shareCheckFacts.handler(offH.queryCtx, { meetingId: MEETING_ID }));
    expect(offErr).toMatchObject({ code: 'SHARE_CHECK_OFF', status: 422 });
    expect(offH.events).not.toContain('read_result');
    expect(offH.events).not.toContain('read_action_items');

    // 2. forbidden -> VY_NOT_ALLOWED (403)
    setSummaryEnabled(true);
    const forbH = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [], vyUse: false });
    const forbErr = await catchDomainError(() => shareCheckFacts.handler(forbH.queryCtx, { meetingId: MEETING_ID }));
    expect(forbErr).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    expect(forbH.events).not.toContain('read_result');

    // 3. paused -> AI_BUDGET_EXHAUSTED (422)
    const pausedH = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [], killSwitch: true });
    const pausedErr = await catchDomainError(() => shareCheckFacts.handler(pausedH.queryCtx, { meetingId: MEETING_ID }));
    expect(pausedErr).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    expect(pausedH.events).not.toContain('read_result');

    // 4. budget -> AI_BUDGET_EXHAUSTED (422)
    const budgetH = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [], budgetExhausted: true });
    const budgetErr = await catchDomainError(() => shareCheckFacts.handler(budgetH.queryCtx, { meetingId: MEETING_ID }));
    expect(budgetErr).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    expect(budgetH.events).not.toContain('read_result');

    // 5. Published minutes yielding zero lines still return { lines: [] } when Vy is allowed
    const emptyH = createHarness({
      meeting: defaultMeeting({ language: 'en' }),
      result: { summary: 'Call 0901234567 today.', decisions: [] },
      actionItems: [{ title: 'Email client@example.com', flagged: true }],
    });
    const emptyFacts = await shareCheckFacts.handler(emptyH.queryCtx, { meetingId: MEETING_ID });
    expect(emptyFacts).toEqual({
      meetingId: MEETING_ID,
      language: 'en',
      lines: [],
      skipped: 2,
      more: false,
    });
  });

  it('shareCheckStatus remains 100% AI-off usable and reads meeting metadata in a single query', async () => {
    setSummaryEnabled(false);
    const h = createHarness({
      meeting: defaultMeeting({ language: 'en' }),
      result: defaultResult(),
      actionItems: [{ title: 'Rà soát tài liệu ra mắt', flagged: false }],
    });
    const status = await shareCheckStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(status).toEqual({
      meetingId: MEETING_ID,
      ready: true,
      notReadyReason: null,
      lines: 3,
      skipped: 0,
      more: false,
      available: false,
      reason: 'off',
      estimate: null,
    });
    const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
    expect(meetingQueries).toHaveLength(1);
    expect(meetingQueries[0]?.sql.toLowerCase()).toContain('"language"');
    expect(meetingQueries[0]?.sql.toLowerCase()).toContain('text_retention_date::text');
  });

  it('shareCheckFacts reads meeting metadata in one query and fails closed with 404 MEETING_NOT_FOUND when missing', async () => {
    const h = createHarness({
      meeting: defaultMeeting({ language: 'en' }),
      result: defaultResult(),
      actionItems: [{ title: 'Send launch checklist', flagged: false }],
    });
    const facts = await shareCheckFacts.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(facts.language).toBe('en');
    expect(facts.lines).toHaveLength(3);
    const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
    expect(meetingQueries).toHaveLength(1);

    const missingH = createHarness({ meeting: null, result: defaultResult(), actionItems: [] });
    const missingErr = await catchDomainError(() => shareCheckFacts.handler(missingH.queryCtx, { meetingId: MEETING_ID }));
    expect(missingErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
  });

  it('shareCheckStart acquires lockMeeting FOR NO KEY UPDATE before revalidating all gates post-lock', async () => {
    // Happy path: lock runs before reading result, action items, vyReason, and starting run.
    const okH = createHarness({
      meeting: defaultMeeting(),
      result: defaultResult(),
      actionItems: [{ title: 'Gửi báo giá', flagged: false }],
    });
    const started = await shareCheckStart.handler(okH.commandCtx, { meetingId: MEETING_ID });
    expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(okH.events).toEqual([
      'read_meeting',
      'lock_meeting',
      'read_meeting',
      'read_result',
      'read_action_items',
      'vy_use',
      'vy_kill_switch',
      'vy_budget',
      'run:kernel.member_vy.run.start',
      'audit',
    ]);
    expect(okH.audit).toHaveBeenCalledWith({ meetingId: MEETING_ID, runId: RUN_ID });

    // Non-recorder is refused pre-lock without acquiring FOR NO KEY UPDATE.
    const nonRecH = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [] }, { userId: OTHER_USER_ID });
    const nonRecErr = await catchDomainError(() => shareCheckStart.handler(nonRecH.commandCtx, { meetingId: MEETING_ID }));
    expect(nonRecErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(nonRecH.events).toEqual(['read_meeting']);
    expect(nonRecH.run).not.toHaveBeenCalled();

    // Concurrent deletion between pre-lock read and lockMeeting -> 404 MEETING_NOT_FOUND, 0 runs.
    const deletedH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), null],
      lockRow: null,
      result: defaultResult(),
      actionItems: [],
    });
    const deletedErr = await catchDomainError(() => shareCheckStart.handler(deletedH.commandCtx, { meetingId: MEETING_ID }));
    expect(deletedErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(deletedH.run).not.toHaveBeenCalled();

    // Concurrent recorder transfer causing lockMeeting RLS miss on still-readable meeting -> 403 FORBIDDEN, 0 runs.
    const transferRlsH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), defaultMeeting({ recorder_user_id: OTHER_USER_ID })],
      lockRow: null,
      result: defaultResult(),
      actionItems: [],
    });
    const transferRlsErr = await catchDomainError(() => shareCheckStart.handler(transferRlsH.commandCtx, { meetingId: MEETING_ID }));
    expect(transferRlsErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(transferRlsH.run).not.toHaveBeenCalled();

    // Post-lock recorder change -> 403 FORBIDDEN, 0 runs.
    const postRecH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), defaultMeeting({ recorder_user_id: OTHER_USER_ID })],
      result: defaultResult(),
      actionItems: [],
    });
    const postRecErr = await catchDomainError(() => shareCheckStart.handler(postRecH.commandCtx, { meetingId: MEETING_ID }));
    expect(postRecErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(postRecH.run).not.toHaveBeenCalled();

    // Post-lock retention expiry (using ctx.now) -> 404 MEETING_NOT_FOUND, 0 runs.
    const postExpH = createHarness(
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        meetingReads: [defaultMeeting({ text_day: '2026-12-31' }), defaultMeeting({ text_day: '2026-12-19' })],
        result: defaultResult(),
        actionItems: [],
      },
      { now: new Date('2026-12-19T10:00:00.000Z') },
    );
    const postExpErr = await catchDomainError(() => shareCheckStart.handler(postExpH.commandCtx, { meetingId: MEETING_ID }));
    expect(postExpErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(postExpH.run).not.toHaveBeenCalled();

    // Post-lock unpublish -> 422 SHARE_CHECK_NOT_PUBLISHED, 0 runs.
    const unpubH = createHarness({
      meeting: defaultMeeting(),
      result: defaultResult(),
      actionItems: [],
      onLock: () => {
        unpubH.state.result = null;
      },
    });
    const unpubErr = await catchDomainError(() => shareCheckStart.handler(unpubH.commandCtx, { meetingId: MEETING_ID }));
    expect(unpubErr).toMatchObject({ code: 'SHARE_CHECK_NOT_PUBLISHED', status: 422 });
    expect(unpubH.run).not.toHaveBeenCalled();

    // Post-lock empty published minutes -> 422 SHARE_CHECK_EMPTY, 0 runs.
    const emptyH = createHarness({
      meeting: defaultMeeting(),
      result: defaultResult(),
      actionItems: [],
      onLock: () => {
        emptyH.state.result = { summary: 'Gọi 0901234567.', decisions: [] };
      },
    });
    const emptyErr = await catchDomainError(() => shareCheckStart.handler(emptyH.commandCtx, { meetingId: MEETING_ID }));
    expect(emptyErr).toMatchObject({ code: 'SHARE_CHECK_EMPTY', status: 422 });
    expect(emptyH.run).not.toHaveBeenCalled();

    // Post-lock Vy budget exhaustion -> 422 AI_BUDGET_EXHAUSTED, 0 runs.
    const budgetH = createHarness({
      meeting: defaultMeeting(),
      result: defaultResult(),
      actionItems: [],
      onLock: () => {
        budgetH.state.budgetExhausted = true;
      },
    });
    const budgetErr = await catchDomainError(() => shareCheckStart.handler(budgetH.commandCtx, { meetingId: MEETING_ID }));
    expect(budgetErr).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    expect(budgetH.run).not.toHaveBeenCalled();
  });

  it('bounds ludy_meetings.action_item query with SHARE_CHECK_ACTION_ITEMS_LIMIT and propagates more and saturated skipped accurately', async () => {
    const h = createHarness({
      meeting: defaultMeeting(),
      result: { summary: '', decisions: [] },
      actionItems: Array.from({ length: SHARE_CHECK_ACTION_ITEMS_LIMIT + 50 }, (_, i) => ({
        title: `Action item ${i + 1}`,
        flagged: false,
      })),
    });
    const facts = await shareCheckFacts.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(facts.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(facts.skipped).toBe(0);
    expect(facts.more).toBe(true);

    const actionItemQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"'));
    expect(actionItemQuery).toBeDefined();
    expect(actionItemQuery?.sql.toLowerCase()).toContain('limit $');
    expect(actionItemQuery?.parameters).toContain(SHARE_CHECK_ACTION_ITEMS_LIMIT);

    // Exact non-truncated boundary: 1000 flagged + 80 normal = 1080 rows -> skipped = 1000, lines = 80, more = false.
    const exactCapRows: ShareCheckActionItemRow[] = [
      ...Array.from({ length: SHARE_CHECK_SKIPPED_MAX }, (_, i) => ({ title: `Flagged ${i + 1}`, flagged: true })),
      ...Array.from({ length: SHARE_CHECK_LINES_MAX }, (_, i) => ({ title: `Normal ${i + 1}`, flagged: false })),
    ];
    const exactCap = buildShareCheckPayload('', [], exactCapRows);
    expect(exactCap.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(exactCap.skipped).toBe(SHARE_CHECK_SKIPPED_MAX);
    expect(exactCap.more).toBe(false);

    // Truncated at 1081 rows (all flagged + 1 summary line) -> skipped saturated at 1000, more = true fail-closed.
    const truncatedFlaggedRows: ShareCheckActionItemRow[] = Array.from({ length: SHARE_CHECK_ACTION_ITEMS_LIMIT }, (_, i) => ({
      title: `Flagged ${i + 1}`,
      flagged: true,
    }));
    const truncatedFlagged = buildShareCheckPayload('Tóm tắt ngắn.', [], truncatedFlaggedRows);
    expect(truncatedFlagged.lines).toHaveLength(1);
    expect(truncatedFlagged.skipped).toBe(SHARE_CHECK_SKIPPED_MAX);
    expect(truncatedFlagged.more).toBe(true);

    // Truncated at 1081 normal rows -> lines capped at 80, skipped = 0, more = true.
    const truncatedNormalRows: ShareCheckActionItemRow[] = Array.from({ length: SHARE_CHECK_ACTION_ITEMS_LIMIT }, (_, i) => ({
      title: `Task ${i + 1}`,
      flagged: false,
    }));
    const truncatedNormal = buildShareCheckPayload('', [], truncatedNormalRows);
    expect(truncatedNormal.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(truncatedNormal.skipped).toBe(0);
    expect(truncatedNormal.more).toBe(true);
  });

  it('compares text_retention_date against vnDay(ctx.now) rather than wall-clock new Date()', async () => {
    const beforeMidnightVn = new Date('2026-12-19T16:59:59.000Z'); // 2026-12-19 23:59:59+07:00
    const atMidnightVn = new Date('2026-12-19T17:00:00.000Z'); // 2026-12-20 00:00:00+07:00

    expect(clockNow({ now: beforeMidnightVn })).toBe(beforeMidnightVn);
    expect(clockNow({})).toBeInstanceOf(Date);

    // Meeting expires on VN day 2026-12-20: readable 1s before VN midnight, 404 at VN midnight.
    const validH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }), result: null, actionItems: [] }, { now: beforeMidnightVn });
    const validMeeting = await readShareCheckMeeting(validH.commandCtx, MEETING_ID);
    expect(validMeeting).toEqual({ id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi' });

    const expiredH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }), result: null, actionItems: [] }, { now: atMidnightVn });
    const expiredErr = await catchDomainError(() => readShareCheckMeeting(expiredH.commandCtx, MEETING_ID));
    expect(expiredErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // Null text_retention_date never expires regardless of ctx.now.
    const foreverH = createHarness({ meeting: defaultMeeting({ text_day: null }), result: null, actionItems: [] }, { now: new Date('2099-01-01T00:00:00.000Z') });
    const foreverMeeting = await readShareCheckMeeting(foreverH.commandCtx, MEETING_ID);
    expect(foreverMeeting.id).toBe(MEETING_ID);
  });

  it('does not inflate skipped for flagged action items containing only invisible, control, or bidi characters', () => {
    const payload = buildShareCheckPayload('Họp chốt kế hoạch.', [], [
      { title: '   ', flagged: true },
      { title: '\u0000\u0007\u001F', flagged: true },
      { title: '\u200B\u200C\u200D\uFEFF', flagged: true },
      { title: '\u202A\u202E\u2066\u2069\u202C', flagged: true },
      { title: '\u2028\u2029\t\r\n', flagged: true },
      { title: '\u202E Gọi anh Nam \u200B', flagged: true },
      { title: 'Rà soát báo giá tháng 12', flagged: false },
    ]);
    expect(payload.lines).toEqual([
      { n: 1, kind: 'summary', text: 'Họp chốt kế hoạch.' },
      { n: 2, kind: 'item', text: 'Rà soát báo giá tháng 12' },
    ]);
    // Only the single flagged row with visible text ("Gọi anh Nam") increments skipped.
    expect(payload.skipped).toBe(1);
    expect(payload.more).toBe(false);
  });
});
