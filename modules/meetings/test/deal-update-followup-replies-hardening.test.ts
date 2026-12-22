// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/deal-update.ts and modules/meetings/src/followup-replies.ts (#11558):
//   1. Deterministic server clock (clockNow(ctx) from ./transcript.ts) across all retention checks (pre-lock and post-lock)
//   2. Safe finite timestamps (never throwing RangeError or poisoning firstMailAt with Invalid Date) and case-insensitive UUID matching
//   3. Bounded JSONB result.decisions & payload.stamp scans, bounded conversation_identity SQL reads, invisible-only text filtering, and NFC/combining-mark-safe clip()
//   4. Auth ordering (recorder before isSummaryEnabled), deduplicated hasInboxEmailAccess in followupReplyFacts, and post-lock TOCTOU re-verification in followupReplyStart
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
import { FOLLOWUP_STAMP_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  DEAL_UPDATE_DECISIONS_MAX,
  DEAL_UPDATE_DECISIONS_SCAN_MAX,
  dealUpdateConfirm,
  dealUpdateFacts,
  dealUpdateStart,
  dealUpdateStatus,
  extractDealUpdateDecisions,
  hasVisibleText,
  safeIsoTimestamp,
} from '../src/deal-update.ts';
import {
  FOLLOWUP_STAMP_SCAN_MAX,
  IDENTITIES_MAX,
  clip,
  earliestFiniteDate,
  followupReplies,
  followupReplyFacts,
  followupReplyStart,
  followupReplyStatus,
  readFollowupStamp,
  toFiniteDate,
} from '../src/followup-replies.ts';
import { followupItemFingerprint } from '../src/followup-stamp.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const RECORDER_ID_UPPER = RECORDER_ID.toUpperCase();
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-4000-8000-000000000301';
const RESULT_ID = '10000000-0000-4000-8000-000000000001';
const DEAL_ID = '30000000-0000-4000-8000-000000000001';
const DEAL_ID_UPPER = DEAL_ID.toUpperCase();
const STAGE_ID = '40000000-0000-4000-8000-000000000001';
const STAGE_ID_UPPER = STAGE_ID.toUpperCase();
const PARTY_ID = '50000000-0000-4000-8000-000000000001';
const ITEM_ID_1 = '60000000-0000-4000-8000-000000000001';
const ITEM_ID_1_UPPER = ITEM_ID_1.toUpperCase();
const TASK_ID = '70000000-0000-4000-8000-000000000001';
const IDENTITY_ID = '80000000-0000-4000-8000-000000000001';
const IDENTITY_ID_UPPER = IDENTITY_ID.toUpperCase();
const CONVERSATION_ID = '81000000-0000-4000-8000-000000000001';
const MESSAGE_ID_1 = '82000000-0000-4000-8000-000000000001';
const MESSAGE_ID_2 = '82000000-0000-4000-8000-000000000002';
const RUN_ID = '90000000-0000-7000-8000-000000000001';

// 16:30Z on 2026-12-19 is 23:30 on 2026-12-19 in Vietnam (UTC+7).
const VN_DEC_19 = new Date('2026-12-19T16:30:00.000Z');
// 17:30Z on 2026-12-19 is 00:30 on 2026-12-20 in Vietnam (UTC+7).
const VN_DEC_20 = new Date('2026-12-19T17:30:00.000Z');

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  language: string;
  visibility: string;
  text_day: string | null;
}

interface MockMailRow {
  to_address: string | null;
  message_id_header: string;
  provider: string | null;
  provider_message_id: string | null;
  created_at: Date;
  payload?: unknown;
}

interface MockMessageRow {
  id: string;
  conversation_id: string;
  received_at: Date;
  email_refs: string[];
  sender_verified?: boolean;
  body?: string;
  identity_id: string | null;
}

interface MockState {
  meeting?: MockMeetingRow | null;
  lockedMeeting?: MockMeetingRow | null;
  meetingResult?: { id: string; summary: string; decisions: unknown; updated_at: Date | string } | null;
  actionItems?: Array<{
    id: string;
    title: string;
    who_drafted: string | null;
    when_drafted: string | null;
    when_parsed: string | null;
    updated_at: Date | string;
  }>;
  dealLinks?: Array<{ deal_id: string | null }>;
  vyAllowed?: boolean;
  aiStopped?: boolean;
  budgetSpent?: boolean;
  inboxAccess?: boolean;
  sentMails?: MockMailRow[];
  identities?: Array<{ id: string; external_user_id: string }>;
  messages?: MockMessageRow[];
  onLockAcquired?: () => void;
}

interface HarnessOpts {
  actor?: QueryContext['actor'];
  role?: MemberRole | null;
  now?: Date | undefined;
  queryHandler?: (name: string, input: unknown) => Promise<Lookup<unknown>>;
  runHandler?: (name: string, input: unknown) => Promise<unknown>;
}

function createHarness(state: MockState = {}, opts: HarnessOpts = {}) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const queryCalls: Array<{ name: string; input: unknown }> = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlightTrx = 0;
  let maxInFlightTrx = 0;
  let lockAcquired = false;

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

  const currentMeeting = () => (lockAcquired && state.lockedMeeting !== undefined ? state.lockedMeeting : state.meeting);

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> =>
      trackTrx(async () => {
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ');

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('for no key update')) {
          events.push('lock_meeting');
          lockAcquired = true;
          state.onLockAcquired?.();
          const row = currentMeeting();
          return { rows: (row ? [{ id: row.id }] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('text_retention_date::text')) {
          events.push(lockAcquired ? 'meeting_post_lock' : 'meeting_read');
          const row = currentMeeting();
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('select language')) {
          events.push('meeting_language');
          const row = currentMeeting();
          return { rows: (row ? [{ language: row.language }] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_link')) {
          events.push('meeting_link');
          return { rows: (state.dealLinks ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_result')) {
          events.push('meeting_result');
          return { rows: (state.meetingResult ? [state.meetingResult] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.action_item')) {
          events.push('action_item');
          return { rows: (state.actionItems ?? []) as R[] };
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

        if (normalized.includes('ludy_kernel.conversation_access')) {
          events.push('inbox_access');
          return { rows: [{ ok: state.inboxAccess ?? true }] as R[] };
        }

        if (normalized.includes('from ludy_kernel.mail_message')) {
          events.push('mail_message');
          return { rows: (state.sentMails ?? []) as R[] };
        }

        if (normalized.includes('from ludy_kernel.conversation_identity')) {
          events.push('conversation_identity');
          return { rows: (state.identities ?? []) as R[] };
        }

        if (normalized.includes('from ludy_kernel.conversation_message')) {
          events.push('conversation_message');
          return { rows: (state.messages ?? []) as R[] };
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
      if (opts.runHandler) return (await opts.runHandler(name, input)) as O;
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

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

function defaultCrmQueryHandler(stageId = STAGE_ID, stageListId = STAGE_ID, dealId = DEAL_ID) {
  return async (name: string): Promise<Lookup<unknown>> => {
    if (name === 'crm.deal.get') {
      return {
        status: 'ok',
        value: {
          id: dealId,
          title: 'Hop dong A',
          stageId,
          stageKind: 'open',
          closedAt: null,
          version: 1,
          partyId: PARTY_ID,
        },
      };
    }
    if (name === 'crm.stage.list') {
      return {
        status: 'ok',
        value: [{ id: stageListId, name: 'Thuong thao' }],
      };
    }
    return { status: 'not_installed', module: 'unknown' };
  };
}

describe('deal-update.ts hardening (#11558)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });
  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('uses deterministic clockNow(ctx) for text-retention checks across status, facts, start, and confirm', async () => {
    const baseState = (): MockState => ({
      meeting: {
        id: MEETING_ID,
        recorder_user_id: RECORDER_ID,
        language: 'vi',
        visibility: 'org',
        text_day: '2026-12-20',
      },
      dealLinks: [{ deal_id: DEAL_ID }],
      meetingResult: {
        id: RESULT_ID,
        summary: 'Chot goi thu 2 tuan',
        decisions: ['Giu tien do'],
        updated_at: new Date('2026-12-19T10:00:00.000Z'),
      },
      actionItems: [],
    });

    // At 2026-12-19 23:30 VN (before 2026-12-20 retention day), status/facts/start/confirm succeed.
    const hBefore = createHarness(baseState(), {
      now: VN_DEC_19,
      queryHandler: defaultCrmQueryHandler(),
      runHandler: async (name) =>
        name === 'crm.deal.meeting_update.apply'
          ? { dealId: DEAL_ID, taskId: TASK_ID, noteSaved: true, remindersClosed: 0 }
          : { runId: RUN_ID },
    });
    const st = await dealUpdateStatus.handler(hBefore.queryCtx, { meetingId: MEETING_ID });
    expect(st.available).toBe(true);
    expect(st.minutesKey).toBeTypeOf('string');
    const facts = await dealUpdateFacts.handler(hBefore.queryCtx, { meetingId: MEETING_ID });
    expect(facts.deal.stage).toBe('Thuong thao');
    const started = await dealUpdateStart.handler(hBefore.commandCtx, { meetingId: MEETING_ID });
    expect(started.runId).toBe(RUN_ID);
    const confirmed = await dealUpdateConfirm.handler(hBefore.commandCtx, {
      meetingId: MEETING_ID,
      dealId: DEAL_ID,
      minutesKey: st.minutesKey as string,
      nextStep: null,
      note: 'Khach hen goi lai tuan sau',
    });
    expect(confirmed.taskId).toBe(TASK_ID);
    expect(hBefore.getMaxInFlightTrx()).toBe(1);

    // At 2026-12-20 00:30 VN (text_day <= vnDay(now)), all 4 handlers fail closed with 404 MEETING_NOT_FOUND.
    const hExpired = createHarness(baseState(), { now: VN_DEC_20, queryHandler: defaultCrmQueryHandler() });
    for (const run of [
      () => dealUpdateStatus.handler(hExpired.queryCtx, { meetingId: MEETING_ID }),
      () => dealUpdateFacts.handler(hExpired.queryCtx, { meetingId: MEETING_ID }),
      () => dealUpdateStart.handler(hExpired.commandCtx, { meetingId: MEETING_ID }),
      () =>
        dealUpdateConfirm.handler(hExpired.commandCtx, {
          meetingId: MEETING_ID,
          dealId: DEAL_ID,
          minutesKey: st.minutesKey as string,
          nextStep: null,
          note: 'Khach hen goi lai tuan sau',
        }),
    ]) {
      const err = await catchDomainError(run);
      expect(err.code).toBe('MEETING_NOT_FOUND');
      expect(err.status).toBe(404);
    }
  });

  it('handles corrupt timestamps safely without throwing RangeError', async () => {
    expect(safeIsoTimestamp(new Date('2026-12-19T10:00:00.000Z'))).toBe('2026-12-19T10:00:00.000Z');
    expect(safeIsoTimestamp('2026-12-19T10:00:00Z')).toBe('2026-12-19T10:00:00.000Z');
    expect(safeIsoTimestamp(new Date(Number.NaN))).toBe('invalid');
    expect(safeIsoTimestamp('not-a-timestamp')).toBe('invalid');
    expect(safeIsoTimestamp(Number.POSITIVE_INFINITY)).toBe('invalid');
    expect(safeIsoTimestamp(null)).toBe('invalid');

    const h = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
        dealLinks: [{ deal_id: DEAL_ID }],
        meetingResult: {
          id: RESULT_ID,
          summary: 'Tom tat hop',
          decisions: ['Chot ke hoach'],
          updated_at: new Date(Number.NaN),
        },
        actionItems: [
          {
            id: ITEM_ID_1,
            title: 'Gui lich trien khai',
            who_drafted: 'An',
            when_drafted: 'thu sau',
            when_parsed: '2026-12-25',
            updated_at: 'corrupt-date',
          },
        ],
      },
      { now: VN_DEC_19, queryHandler: defaultCrmQueryHandler() },
    );

    const status = await dealUpdateStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(status.available).toBe(true);
    expect(status.minutesKey).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('normalizes recorder, stage, and deal UUIDs case-insensitively', async () => {
    const h = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID_UPPER,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
        dealLinks: [{ deal_id: DEAL_ID }],
        meetingResult: {
          id: RESULT_ID,
          summary: 'Tom tat hop',
          decisions: ['Chot ke hoach'],
          updated_at: new Date('2026-12-19T10:00:00.000Z'),
        },
        actionItems: [],
      },
      {
        actor: { type: 'user', userId: RECORDER_ID, aal: 'aal1' },
        now: VN_DEC_19,
        queryHandler: defaultCrmQueryHandler(STAGE_ID_UPPER, STAGE_ID, DEAL_ID),
        runHandler: async () => ({ dealId: DEAL_ID, taskId: TASK_ID, noteSaved: true, remindersClosed: 0 }),
      },
    );

    const st = await dealUpdateStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(st.available).toBe(true);
    expect(st.deal?.stage).toBe('Thuong thao');

    const confirmed = await dealUpdateConfirm.handler(h.commandCtx, {
      meetingId: MEETING_ID,
      dealId: DEAL_ID_UPPER,
      minutesKey: st.minutesKey as string,
      nextStep: null,
      note: 'Khach hen goi lai tuan sau',
    });
    expect(confirmed.dealId).toBe(DEAL_ID);
  });

  it('bounds JSONB result.decisions scans and excludes invisible-only summaries and decisions', async () => {
    expect(hasVisibleText('\u200B')).toBe(false);
    expect(hasVisibleText('\u3164')).toBe(false);
    expect(hasVisibleText('  \u200B\u3164\uFEFF  ')).toBe(false);
    expect(hasVisibleText('Chot tien do')).toBe(true);

    // 180 invisible/blank entries followed by 100 real entries: scan stops at DEAL_UPDATE_DECISIONS_SCAN_MAX (200),
    // collecting only the first 20 real entries inside the 200-entry scan window.
    const bloated = [
      ...Array.from({ length: 180 }, (_, i) => (i % 2 === 0 ? '\u200B' : '\u3164')),
      ...Array.from({ length: 100 }, (_, i) => `Decision ${i + 1}`),
    ];
    expect(DEAL_UPDATE_DECISIONS_SCAN_MAX).toBe(200);
    expect(extractDealUpdateDecisions(bloated)).toHaveLength(20);

    // 120 valid decisions: output capped at DEAL_UPDATE_DECISIONS_MAX (50).
    const manyValid = Array.from({ length: 120 }, (_, i) => `Decision ${i + 1}`);
    const kept = extractDealUpdateDecisions(manyValid);
    expect(kept).toHaveLength(DEAL_UPDATE_DECISIONS_MAX);
    expect(kept[0]).toBe('Decision 1');
    expect(kept[DEAL_UPDATE_DECISIONS_MAX - 1]).toBe(`Decision ${DEAL_UPDATE_DECISIONS_MAX}`);

    // Invisible-only summary + invisible-only decisions + no items -> reason: 'no_minutes'.
    const h = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
        dealLinks: [{ deal_id: DEAL_ID }],
        meetingResult: {
          id: RESULT_ID,
          summary: '\u200B \u3164 \t',
          decisions: ['\u200B', '\u3164', '  \u200B\u3164  '],
          updated_at: new Date('2026-12-19T10:00:00.000Z'),
        },
        actionItems: [],
      },
      { now: VN_DEC_19, queryHandler: defaultCrmQueryHandler() },
    );

    const status = await dealUpdateStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(status).toMatchObject({ available: false, reason: 'no_minutes' });
  });
});

describe('followup-replies.ts hardening (#11558)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });
  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('clips text with NFC normalization and never splits surrogate pairs or Vietnamese/combining marks', () => {
    // NFD Vietnamese "Tieng Viet" composes to NFC before checking max length.
    const nfdWord = 'Tie\u0302\u0301ng Vie\u0323\u0302t';
    expect(nfdWord.length).toBeGreaterThan(10);
    expect(clip(nfdWord, 10)).toBe('Tiếng Việt');

    // Surrogate pair at cut boundary backs off cleanly without leaving a lone high surrogate.
    expect(clip('abcd😀ef', 5)).toBe('abcd');
    expect(clip('abcd😀ef', 6)).toBe('abcd😀');

    // Uncomposable combining mark sequences: cut between base and mark or between marks backs off whole sequence.
    expect(clip('abcdq\u0301y', 5)).toBe('abcd');
    expect(clip('abcdq\u0301\u0302y', 6)).toBe('abcd');
    // NFC reordering + composition (b + U+0323 -> U+1E05) fits within max = 6 when cut lands before 'y'.
    expect(clip('abcdb\u0301\u0323y', 6)).toBe('abcd\u1e05\u0301');
    // Cut after complete combining sequence keeps it intact.
    expect(clip('abcdq\u0301y', 6)).toBe('abcdq\u0301');
    // Surrogate pair followed by combining mark backs off entire surrogate pair when split before mark.
    expect(clip('a😀\u0301z', 3)).toBe('a');
    // Combining-only string never crashes and returns empty string.
    expect(clip('\u0301\u0302\u0303\u0304', 2)).toBe('');
    expect(clip('abc', 0)).toBe('');
  });

  it('bounds payload.stamp scans and normalizes stamp item UUIDs to lowercase', () => {
    const fp = 'a'.repeat(32);
    const bloated = [
      ...Array.from({ length: FOLLOWUP_STAMP_SCAN_MAX - 5 }, () => null),
      { id: ITEM_ID_1_UPPER, fp },
      ...Array.from({ length: 100 }, (_, i) => ({
        id: `60000000-0000-4000-8000-${String(i + 10).padStart(12, '0')}`,
        fp,
      })),
    ];
    const parsed = readFollowupStamp({ stamp: bloated });
    expect(parsed.stampKind).toBe('stamped');
    expect(parsed.stamp.get(ITEM_ID_1)).toBe(fp);
    expect(parsed.stamp.size).toBe(5);

    const manyValid = Array.from({ length: FOLLOWUP_STAMP_MAX + 30 }, (_, i) => ({
      id: `60000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`.toUpperCase(),
      fp,
    }));
    const capped = readFollowupStamp({ stamp: manyValid });
    expect(capped.stamp.size).toBe(FOLLOWUP_STAMP_MAX);
  });

  it('uses deterministic clockNow(ctx) across followupReplies, reply_status, reply_facts, and reply_start', async () => {
    const autoDraftOn = async (name: string): Promise<Lookup<unknown>> =>
      name === 'kernel.conversation.auto_draft'
        ? { status: 'ok', value: { autoDraft: true } }
        : { status: 'not_installed', module: 'unknown' };

    const meetingState = (): MockState => ({
      meeting: {
        id: MEETING_ID,
        recorder_user_id: RECORDER_ID_UPPER,
        language: 'vi',
        visibility: 'org',
        text_day: '2026-12-20',
      },
      inboxAccess: true,
      sentMails: [],
      actionItems: [],
    });

    const hBefore = createHarness(meetingState(), { now: VN_DEC_19, queryHandler: autoDraftOn });
    expect((await followupReplies.handler(hBefore.queryCtx, { meetingId: MEETING_ID })).inboxAccess).toBe(true);
    expect((await followupReplyStatus.handler(hBefore.queryCtx, { meetingId: MEETING_ID })).enabled).toBe(true);
    expect((await followupReplyFacts.handler(hBefore.queryCtx, { meetingId: MEETING_ID })).inboxAccess).toBe(true);
    expect((await followupReplyStart.handler(hBefore.commandCtx, { meetingId: MEETING_ID })).runId).toBe(RUN_ID);
    expect(hBefore.getMaxInFlightTrx()).toBe(1);

    const hExpired = createHarness(meetingState(), { now: VN_DEC_20, queryHandler: autoDraftOn });
    for (const run of [
      () => followupReplies.handler(hExpired.queryCtx, { meetingId: MEETING_ID }),
      () => followupReplyStatus.handler(hExpired.queryCtx, { meetingId: MEETING_ID }),
      () => followupReplyFacts.handler(hExpired.queryCtx, { meetingId: MEETING_ID }),
      () => followupReplyStart.handler(hExpired.commandCtx, { meetingId: MEETING_ID }),
    ]) {
      const err = await catchDomainError(run);
      expect(err.code).toBe('MEETING_NOT_FOUND');
      expect(err.status).toBe(404);
    }
  });

  it('prevents corrupt timestamps from throwing RangeError or poisoning firstMailAt, bounds conversation_identity, and deduplicates hasInboxEmailAccess in followupReplyFacts', async () => {
    expect(toFiniteDate(new Date(Number.NaN))).toBeNull();
    expect(toFiniteDate('garbage')).toBeNull();
    expect(earliestFiniteDate([new Date(Number.NaN), 'bad', null])).toBeNull();
    const earliest = earliestFiniteDate([
      new Date(Number.NaN),
      new Date('2026-12-19T12:00:00.000Z'),
      new Date('2026-12-19T08:00:00.000Z'),
    ]);
    expect(earliest?.toISOString()).toBe('2026-12-19T08:00:00.000Z');

    // Case 1: All sent mails have corrupt created_at -> never queries conversation_identity or conversation_message with Invalid Date.
    const hAllBad = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
        inboxAccess: true,
        sentMails: [
          {
            to_address: 'bad@mau.test',
            message_id_header: '<bad@ludy.test>',
            provider: 'ses',
            provider_message_id: 'ses-bad',
            created_at: new Date(Number.NaN),
          },
        ],
      },
      { now: VN_DEC_19 },
    );
    const badRes = await followupReplies.handler(hAllBad.queryCtx, { meetingId: MEETING_ID });
    expect(badRes.recipients).toEqual([{ address: 'bad@mau.test', repliedAt: null, conversationId: null }]);
    expect(hAllBad.events).not.toContain('conversation_identity');
    expect(hAllBad.events).not.toContain('conversation_message');

    // Case 2: Mixed valid + corrupt timestamps, uppercase stamp/identity UUIDs, bounded identity query, single hasInboxEmailAccess call in followupReplyFacts.
    const itemRow = {
      id: ITEM_ID_1,
      title: 'Gui bao gia thang 12',
      who_drafted: 'Lan',
      when_drafted: 'thu Sau',
      when_parsed: null,
      updated_at: new Date('2026-12-19T08:00:00.000Z'),
    };
    const fp = followupItemFingerprint(itemRow);
    const hMixed = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID_UPPER,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
        inboxAccess: true,
        actionItems: [itemRow],
        sentMails: [
          {
            to_address: 'ok@mau.test',
            message_id_header: '<ok@ludy.test>',
            provider: 'other',
            provider_message_id: 'p-ok',
            created_at: new Date('2026-12-19T09:00:00.000Z'),
            payload: { stamp: [{ id: ITEM_ID_1_UPPER, fp }] },
          },
          {
            to_address: 'corrupt@mau.test',
            message_id_header: '<corrupt@ludy.test>',
            provider: 'other',
            provider_message_id: 'p-corrupt',
            created_at: new Date(Number.NaN),
            payload: { stamp: [{ id: ITEM_ID_1_UPPER, fp }] },
          },
        ],
        identities: [{ id: IDENTITY_ID_UPPER, external_user_id: 'OK@MAU.TEST' }],
        messages: [
          {
            id: MESSAGE_ID_1,
            conversation_id: CONVERSATION_ID,
            received_at: new Date(Number.NaN),
            email_refs: ['<ok@ludy.test>'],
            sender_verified: true,
            body: 'Thu bi loi thoi gian',
            identity_id: IDENTITY_ID,
          },
          {
            id: MESSAGE_ID_2,
            conversation_id: CONVERSATION_ID,
            received_at: new Date('2026-12-19T10:00:00.000Z'),
            email_refs: ['<ok@ludy.test>'],
            sender_verified: true,
            body: 'Anh dong y bao gia thang 12 nhe.',
            identity_id: IDENTITY_ID,
          },
        ],
      },
      {
        now: VN_DEC_19,
        queryHandler: async (name) =>
          name === 'kernel.conversation.auto_draft'
            ? { status: 'ok', value: { autoDraft: true } }
            : { status: 'not_installed', module: 'unknown' },
      },
    );

    const facts = await followupReplyFacts.handler(hMixed.queryCtx, { meetingId: MEETING_ID });
    expect(facts.inboxAccess).toBe(true);
    expect(facts.items.map((i) => i.id)).toEqual([ITEM_ID_1]);
    expect(facts.replies).toHaveLength(1);
    expect(facts.replies[0]).toMatchObject({
      id: MESSAGE_ID_2,
      address: 'ok@mau.test',
      receivedAt: '2026-12-19T10:00:00.000Z',
      itemIds: [ITEM_ID_1],
    });
    // hasInboxEmailAccess ran strictly once (not duplicated inside loadFollowupMailAndIdentities).
    expect(hMixed.events.filter((e) => e === 'inbox_access')).toHaveLength(1);
    // conversation_identity query is bounded with LIMIT IDENTITIES_MAX.
    const idQuery = hMixed.queries.find((q) => q.sql.toLowerCase().includes('conversation_identity'));
    expect(idQuery).toBeDefined();
    expect(idQuery?.sql.toLowerCase()).toContain('limit');
    expect(idQuery?.parameters).toContain(IDENTITIES_MAX);
    // conversation_message query received a finite Date for firstMailAt (not Invalid Date).
    const msgQuery = hMixed.queries.find((q) => q.sql.toLowerCase().includes('conversation_message'));
    const dateParam = msgQuery?.parameters.find((p): p is Date => p instanceof Date);
    expect(dateParam?.toISOString()).toBe('2026-12-19T09:00:00.000Z');
    expect(hMixed.getMaxInFlightTrx()).toBe(1);
  });

  it('checks recorder before isSummaryEnabled in followupReplyStart and re-verifies retention, recorder, inbox access, and auto_draft after lockMeeting', async () => {
    // 1. Non-recorder gets FORBIDDEN even when isSummaryEnabled() is false (no feature-flag oracle leak).
    setSummaryEnabled(false);
    const hOracle = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
      },
      {
        actor: { type: 'user', userId: OTHER_USER_ID, aal: 'aal1' },
        now: VN_DEC_19,
      },
    );
    const nonRecErr = await catchDomainError(() => followupReplyStart.handler(hOracle.commandCtx, { meetingId: MEETING_ID }));
    expect(nonRecErr.code).toBe('FORBIDDEN');
    expect(nonRecErr.status).toBe(403);
    expect(hOracle.events).not.toContain('lock_meeting');

    // Recorder gets SUMMARY_OFF when isSummaryEnabled() is false.
    const hRecOff = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
      },
      { now: VN_DEC_19 },
    );
    const offErr = await catchDomainError(() => followupReplyStart.handler(hRecOff.commandCtx, { meetingId: MEETING_ID }));
    expect(offErr.code).toBe('SUMMARY_OFF');
    expect(offErr.status).toBe(422);
    setSummaryEnabled(true);

    // 2. Post-lock retention expiry (using clockNow(ctx)) -> 404 MEETING_NOT_FOUND, 0 Vy runs.
    const hLockRet = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-20',
        },
        lockedMeeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-19',
        },
        inboxAccess: true,
      },
      {
        now: VN_DEC_19,
        queryHandler: async () => ({ status: 'ok', value: { autoDraft: true } }),
      },
    );
    const lockRetErr = await catchDomainError(() => followupReplyStart.handler(hLockRet.commandCtx, { meetingId: MEETING_ID }));
    expect(lockRetErr.code).toBe('MEETING_NOT_FOUND');
    expect(hLockRet.runCalls).toHaveLength(0);

    // 3. Post-lock recorder transfer -> 403 FORBIDDEN, 0 Vy runs.
    const hLockRec = createHarness(
      {
        meeting: {
          id: MEETING_ID,
          recorder_user_id: RECORDER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
        lockedMeeting: {
          id: MEETING_ID,
          recorder_user_id: OTHER_USER_ID,
          language: 'vi',
          visibility: 'org',
          text_day: '2026-12-30',
        },
        inboxAccess: true,
      },
      {
        now: VN_DEC_19,
        queryHandler: async () => ({ status: 'ok', value: { autoDraft: true } }),
      },
    );
    const lockRecErr = await catchDomainError(() => followupReplyStart.handler(hLockRec.commandCtx, { meetingId: MEETING_ID }));
    expect(lockRecErr.code).toBe('FORBIDDEN');
    expect(hLockRec.runCalls).toHaveLength(0);

    // 4. Post-lock inbox access revocation -> 403 FOLLOWUP_REPLY_NO_INBOX, 0 Vy runs.
    const inboxState: MockState = {
      meeting: {
        id: MEETING_ID,
        recorder_user_id: RECORDER_ID,
        language: 'vi',
        visibility: 'org',
        text_day: '2026-12-30',
      },
      inboxAccess: true,
      onLockAcquired: () => {
        inboxState.inboxAccess = false;
      },
    };
    const hLockInbox = createHarness(inboxState, {
      now: VN_DEC_19,
      queryHandler: async () => ({ status: 'ok', value: { autoDraft: true } }),
    });
    const lockInboxErr = await catchDomainError(() => followupReplyStart.handler(hLockInbox.commandCtx, { meetingId: MEETING_ID }));
    expect(lockInboxErr.code).toBe('FOLLOWUP_REPLY_NO_INBOX');
    expect(lockInboxErr.status).toBe(403);
    expect(hLockInbox.runCalls).toHaveLength(0);

    // 5. Post-lock auto_draft disabled -> 422 FOLLOWUP_REPLY_AUTO_DRAFT_OFF, 0 Vy runs.
    let autoDraftEnabled = true;
    const autoDraftState: MockState = {
      meeting: {
        id: MEETING_ID,
        recorder_user_id: RECORDER_ID,
        language: 'vi',
        visibility: 'org',
        text_day: '2026-12-30',
      },
      inboxAccess: true,
      onLockAcquired: () => {
        autoDraftEnabled = false;
      },
    };
    const hLockDraft = createHarness(autoDraftState, {
      now: VN_DEC_19,
      queryHandler: async () => ({ status: 'ok', value: { autoDraft: autoDraftEnabled } }),
    });
    const lockDraftErr = await catchDomainError(() => followupReplyStart.handler(hLockDraft.commandCtx, { meetingId: MEETING_ID }));
    expect(lockDraftErr.code).toBe('FOLLOWUP_REPLY_AUTO_DRAFT_OFF');
    expect(lockDraftErr.status).toBe(422);
    expect(hLockDraft.runCalls).toHaveLength(0);
  });
});
