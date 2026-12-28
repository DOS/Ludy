// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hardened meetings project-status handlers and pure helpers (#10513):
//   - clockNow honors valid ctx.now for deterministic 30-day Vietnam calendar windows and text_retention_date checks
//   - action_item reads filter status <> 'dismissed' and use per-meeting bounded LATERAL reads so heavy meetings cannot starve others
//   - meeting_result and flagged open-item lookups carry explicit .limit() bounds and published/non-dismissed guards
//   - extractDecisions and extractSummarySentences bound processing without allocating unbounded arrays
//   - invisible/control/bidi-only titles are filtered consistently via projectStatusFlat while preserving openMore accuracy
//   - trimTrailingBoundaryFacts pops trailing digit/"@" facts on both in-memory and SQL truncation and sets cut = true
//   - projectStatusStart acquires a per-(org, user) pg_advisory_xact_lock, rejects live runs with VY_RUN_BUSY (409),
//     and preserves PROJECT_STATUS_OFF (422) and FORBIDDEN / VY_NOT_ALLOWED (403)
//   - projectStatusFacts remains callable when AI is off for the deterministic code-only fallback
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
import {
  PROJECT_STATUS_FACTS_PER_MEETING_MAX,
  PROJECT_STATUS_FACT_CHARS_MAX,
  PROJECT_STATUS_OPEN_PER_MEETING_MAX,
  projectStatusLines,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  PROJECT_STATUS_FEATURE,
  PROJECT_STATUS_ITEMS_PER_MEETING_LIMIT,
  buildProjectStatusMeeting,
  clockNow,
  extractDecisions,
  extractSummarySentences,
  groupBoundedActionItems,
  lockProjectStatusStart,
  projectStatusCommands,
  projectStatusFacts,
  projectStatusQueries,
  projectStatusStart,
  projectStatusStatus,
  trimTrailingBoundaryFacts,
} from '../src/project-status.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000AA';
const USER_ID = '00000000-0000-7000-8000-0000000002BB';
const PROJECT_ID = '00000000-0000-7000-8000-000000000101';
const MEETING_A = '00000000-0000-7000-8000-000000000301';
const MEETING_B = '00000000-0000-7000-8000-000000000302';
const RUN_ID = '00000000-0000-7000-8000-000000000401';

interface MockReadableMeeting {
  id: string;
  title: string;
  held_at: string;
}

interface MockResultRow {
  meeting_id: string;
  summary: string;
  decisions: unknown;
}

interface MockActionItemRow {
  id: string;
  meeting_id: string;
  title: string;
  stage?: 'draft' | 'published';
  status?: 'suggested' | 'accepted' | 'dismissed';
  flagged?: boolean;
}

interface MockDbState {
  projectOpen?: boolean;
  readableMeetings: MockReadableMeeting[];
  results: MockResultRow[];
  actionItems: MockActionItemRow[];
  openItems?: MockActionItemRow[];
  runLive?: { status: 'ok'; value: { live: boolean } } | { status: 'not_installed'; module: string };
  runStartError?: Error;
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
}

function createHarness(
  initial: MockDbState,
  opts: {
    orgId?: string;
    userId?: string;
    actor?: CommandContext['actor'];
    now?: Date;
    omitNow?: boolean;
  } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        events.push('lock_project_status_start');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_link"')) {
        events.push('read_meetings');
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        let rows = state.readableMeetings;
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') rows = rows.slice(0, limitParam);
        }
        return { rows: rows as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_result"')) {
        events.push('read_results');
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        let rows = state.results;
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') rows = rows.slice(0, limitParam);
        }
        return { rows: rows as R[] };
      }

      if (lower.includes('cross join lateral') && lower.includes('from ludy_meetings.action_item')) {
        events.push('read_action_items_lateral');
        const idsParam = compiled.parameters.find((p): p is string[] => Array.isArray(p)) ?? [];
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        const perMeetingLimit =
          limitMatch?.[1] && typeof compiled.parameters[Number(limitMatch[1]) - 1] === 'number'
            ? (compiled.parameters[Number(limitMatch[1]) - 1] as number)
            : PROJECT_STATUS_ITEMS_PER_MEETING_LIMIT;
        const out: Array<{ meeting_id: string; title: string }> = [];
        for (const meetingId of idsParam) {
          const matching = state.actionItems
            .filter(
              (item) =>
                item.meeting_id === meetingId &&
                (item.stage ?? 'published') === 'published' &&
                (item.status ?? 'suggested') !== 'dismissed' &&
                item.flagged !== true &&
                item.title.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '') !== '',
            )
            .slice(0, perMeetingLimit);
          for (const item of matching) {
            out.push({ meeting_id: item.meeting_id, title: item.title });
          }
        }
        return { rows: out as R[] };
      }

      if (lower.includes('from "ludy_meetings"."action_item" as "i"') && lower.includes('left join "ludy_kernel"."task"')) {
        events.push('read_open_items');
        const source = state.openItems ?? state.actionItems;
        const rows = source
          .filter((item) => (item.stage ?? 'published') === 'published' && (item.status ?? 'suggested') !== 'dismissed')
          .map((item) => ({
            meeting_id: item.meeting_id,
            id: item.id,
            title: item.title,
            who_drafted: '',
            who_parsed: null,
            when_drafted: '',
            when_parsed: null,
            status: item.status ?? 'suggested',
            task_id: null,
            task_status: null,
            task_due: null,
            seat_title: null,
            seat_holder: null,
          }));
        return { rows: rows as R[] };
      }

      if (lower.includes('from "ludy_meetings"."action_item"') && lower.includes('jsonb_exists')) {
        events.push('read_flagged_open');
        const source = state.openItems ?? state.actionItems;
        let rows = source
          .filter(
            (item) =>
              (item.stage ?? 'published') === 'published' &&
              (item.status ?? 'suggested') !== 'dismissed' &&
              item.flagged === true,
          )
          .map((item) => ({ id: item.id }));
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') rows = rows.slice(0, limitParam);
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

  const query = vi.fn(async (name: string, payload: unknown) => {
    events.push(`query:${name}`);
    if (name === 'projects.project.titles') {
      const ids = (payload as { projectIds?: string[] }).projectIds ?? [];
      if (state.projectOpen === false) return { status: 'ok', value: [] };
      return { status: 'ok', value: ids.map((id) => ({ id, name: 'Alpha' })) };
    }
    if (name === 'kernel.member_vy.run.live') {
      return state.runLive ?? { status: 'ok', value: { live: false } };
    }
    return { status: 'ok', value: {} };
  });

  const run = vi.fn(async (name: string, payload: unknown) => {
    events.push(`run:${name}`);
    if (state.runStartError) throw state.runStartError;
    return { runId: RUN_ID, name, payload };
  });

  const audit = vi.fn((detail: Record<string, unknown>) => {
    events.push('audit');
    return detail;
  });

  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor: opts.actor ?? { type: 'user' as const, userId: opts.userId ?? USER_ID, aal: 'aal1' as const },
    trx: db as unknown as Transaction<Database>,
    query,
    run,
    audit,
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-12-19T10:00:00.000Z');
  }

  return {
    state,
    queries,
    events,
    query,
    run,
    audit,
    trx: db as unknown as Transaction<Database>,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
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

describe('meetings project-status hardening (#10513)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('preserves exported command/query definitions, names, sensitive flags, and constants', () => {
    expect(PROJECT_STATUS_FEATURE).toBe('meetings.project_status');
    expect(PROJECT_STATUS_ITEMS_PER_MEETING_LIMIT).toBe(PROJECT_STATUS_FACTS_PER_MEETING_MAX + 1);
    expect(projectStatusCommands.map((c) => c.name)).toEqual(['meetings.project_status.start']);
    expect(projectStatusQueries.map((q) => q.name)).toEqual(['meetings.project_status.facts', 'meetings.project_status.status']);
    expect(projectStatusFacts.sensitive).toBe(true);
    expect(projectStatusStatus.sensitive).toBeUndefined();
  });

  it('clockNow honors valid ctx.now and falls back to wall-clock Date when absent or invalid', () => {
    const fixed = new Date('2026-11-15T17:30:00.000Z');
    const hFixed = createHarness({ readableMeetings: [], results: [], actionItems: [] }, { now: fixed });
    expect(clockNow(hFixed.queryCtx).toISOString()).toBe('2026-11-15T17:30:00.000Z');

    const before = Date.now();
    const hMissing = createHarness({ readableMeetings: [], results: [], actionItems: [] }, { omitNow: true });
    const fallback = clockNow(hMissing.queryCtx).getTime();
    const after = Date.now();
    expect(fallback).toBeGreaterThanOrEqual(before);
    expect(fallback).toBeLessThanOrEqual(after);

    const hInvalid = createHarness({ readableMeetings: [], results: [], actionItems: [] }, { now: new Date('not-a-date') });
    const recovered = clockNow(hInvalid.queryCtx).getTime();
    expect(Number.isNaN(recovered)).toBe(false);
  });

  it('projectStatusFacts computes 30-day Vietnam calendar window and text_retention_date deterministically from ctx.now', async () => {
    // 16:30 UTC on 2026-12-19 is 23:30 VN on 2026-12-19 -> 30-day window starts 2026-11-20 00:00+07 = 2026-11-19T17:00:00.000Z
    const beforeVnMidnight = createHarness(
      { readableMeetings: [], results: [], actionItems: [] },
      { now: new Date('2026-12-19T16:30:00.000Z') },
    );
    await projectStatusFacts.handler(beforeVnMidnight.queryCtx, { projectId: PROJECT_ID });
    const q1 = beforeVnMidnight.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_link"'));
    expect(q1).toBeDefined();
    expect(q1!.parameters).toContainEqual(new Date('2026-11-19T17:00:00.000Z'));
    expect(q1!.parameters).toContain('2026-12-19');

    // 17:30 UTC on 2026-12-19 is 00:30 VN on 2026-12-20 -> 30-day window starts 2026-11-21 00:00+07 = 2026-11-20T17:00:00.000Z
    const afterVnMidnight = createHarness(
      { readableMeetings: [], results: [], actionItems: [] },
      { now: new Date('2026-12-19T17:30:00.000Z') },
    );
    await projectStatusFacts.handler(afterVnMidnight.queryCtx, { projectId: PROJECT_ID });
    const q2 = afterVnMidnight.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_link"'));
    expect(q2).toBeDefined();
    expect(q2!.parameters).toContainEqual(new Date('2026-11-20T17:00:00.000Z'));
    expect(q2!.parameters).toContain('2026-12-20');
  });

  it('excludes dismissed action items, uses per-meeting bounded LATERAL reads without cross-meeting starvation, and bounds all subqueries', async () => {
    const heavyItemsA: MockActionItemRow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `00000000-0000-7000-8000-000000001${String(i).padStart(3, '0')}`,
      meeting_id: MEETING_A,
      title: `Việc A số ${i + 1} cần xử lý`,
      status: 'suggested',
    }));
    const dismissedItemB: MockActionItemRow = {
      id: '00000000-0000-7000-8000-000000002000',
      meeting_id: MEETING_B,
      title: 'Việc đã bỏ qua không được hiện',
      status: 'dismissed',
    };
    const activeItemsB: MockActionItemRow[] = [
      { id: '00000000-0000-7000-8000-000000002001', meeting_id: MEETING_B, title: 'Chốt giao diện trang báo cáo', status: 'suggested' },
      { id: '00000000-0000-7000-8000-000000002002', meeting_id: MEETING_B, title: 'Gửi kế hoạch triển khai', status: 'accepted' },
    ];

    const h = createHarness({
      readableMeetings: [
        { id: MEETING_A, title: 'Họp Alpha nặng việc', held_at: '2026-12-19T08:00:00.000Z' },
        { id: MEETING_B, title: 'Họp Alpha thứ hai', held_at: '2026-12-18T08:00:00.000Z' },
      ],
      results: [
        { meeting_id: MEETING_A, summary: '## Tóm tắt', decisions: [] },
        { meeting_id: MEETING_B, summary: '## Tóm tắt', decisions: [] },
      ],
      actionItems: [...heavyItemsA, dismissedItemB, ...activeItemsB],
      openItems: [dismissedItemB, ...activeItemsB],
    });

    const out = await projectStatusFacts.handler(h.queryCtx, { projectId: PROJECT_ID });
    expect(out.empty).toBe(false);
    expect(out.cut).toBe(true);
    expect(out.meetings).toHaveLength(2);

    // Meeting A is capped at 12 items; Meeting B is NEVER starved and receives both active items while excluding the dismissed item.
    expect(out.meetings[0]!.meetingId).toBe(MEETING_A);
    expect(out.meetings[0]!.facts).toHaveLength(PROJECT_STATUS_FACTS_PER_MEETING_MAX);
    expect(out.meetings[1]!.meetingId).toBe(MEETING_B);
    expect(out.meetings[1]!.facts.map((f) => f.text)).toEqual([
      'Chốt giao diện trang báo cáo',
      'Gửi kế hoạch triển khai',
    ]);
    expect(JSON.stringify(out)).not.toContain('Việc đã bỏ qua');

    // Verify SQL query shapes: per-meeting LATERAL with dismissed filter, bounded meeting_result, and published/bounded flagged lookup.
    const lateralQuery = h.queries.find((q) => q.sql.toLowerCase().includes('cross join lateral'));
    expect(lateralQuery).toBeDefined();
    expect(lateralQuery!.sql.toLowerCase()).toContain('pg_catalog.unnest');
    expect(lateralQuery!.sql.toLowerCase()).toContain("ai.stage = 'published'");
    expect(lateralQuery!.sql.toLowerCase()).toContain("ai.status <> 'dismissed'");
    expect(lateralQuery!.sql.toLowerCase()).toContain("not pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')");
    expect(lateralQuery!.sql.toLowerCase()).toContain('pg_catalog.btrim');
    expect(lateralQuery!.parameters).toContain(PROJECT_STATUS_ITEMS_PER_MEETING_LIMIT);

    const resultsQuery = h.queries.find(
      (q) =>
        q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_result"') &&
        !q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_link"'),
    );
    expect(resultsQuery).toBeDefined();
    expect(resultsQuery!.sql.toLowerCase()).toContain('limit');
    expect(resultsQuery!.parameters).toContain(2);

    const flaggedQuery = h.queries.find(
      (q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"') && q.sql.toLowerCase().includes('jsonb_exists') && !q.sql.toLowerCase().includes('cross join lateral'),
    );
    expect(flaggedQuery).toBeDefined();
    expect(flaggedQuery!.sql.toLowerCase()).toContain('"stage" =');
    expect(flaggedQuery!.sql.toLowerCase()).toContain('"status" <>');
    expect(flaggedQuery!.sql.toLowerCase()).toContain('limit');
    expect(flaggedQuery!.parameters).toContain('published');
    expect(flaggedQuery!.parameters).toContain('dismissed');
    expect(flaggedQuery!.parameters).toContain(2);
  });

  it('bounds extractDecisions and extractSummarySentences in memory without allocating unbounded arrays', () => {
    // Huge decisions JSONB array stops early at max and flags truncated.
    const hugeDecisions = Array.from({ length: 50_000 }, (_, i) => `Quyết định thứ ${i + 1}`);
    const dec = extractDecisions(hugeDecisions, PROJECT_STATUS_FACTS_PER_MEETING_MAX);
    expect(dec.items).toHaveLength(PROJECT_STATUS_FACTS_PER_MEETING_MAX);
    expect(dec.truncated).toBe(true);
    expect(dec.items[0]).toBe('Quyết định thứ 1');
    expect(dec.items[11]).toBe('Quyết định thứ 12');

    // Non-string, blank, and invisible-only entries are ignored; probing with max=0 detects overflow cleanly.
    expect(extractDecisions(['  ', '\u200b\u202e', 123, null, 'Chốt phương án'], 0)).toEqual({ items: [], truncated: true });
    expect(extractDecisions(['  ', '\u200b\u202e', 123, null], 0)).toEqual({ items: [], truncated: false });
    expect(extractDecisions('not-an-array')).toEqual({ items: [], truncated: false });

    // Huge multi-line summary stops early without splitting the full string, strips headings/bullets, skips invisible lines.
    const hugeSummary = [
      '## Tóm tắt cuộc họp',
      '### Chi tiết',
      '   ',
      '- \u200b\u202e\u0007',
      '- 1. > Dòng đầu tiên quan trọng',
      ...Array.from({ length: 50_000 }, (_, i) => `- Ý kiến ${i + 2}`),
    ].join('\r\n');
    const sum = extractSummarySentences(hugeSummary, PROJECT_STATUS_FACTS_PER_MEETING_MAX);
    expect(sum.items).toHaveLength(PROJECT_STATUS_FACTS_PER_MEETING_MAX);
    expect(sum.truncated).toBe(true);
    expect(sum.items[0]).toBe('Dòng đầu tiên quan trọng');
    expect(sum.items[11]).toBe('Ý kiến 12');

    // Astral surrogate pairs over PROJECT_STATUS_FACT_CHARS_MAX are cut cleanly without lone high surrogates.
    const longAstral = `Chốt ${'\u{1D401}'.repeat(1_500)}`;
    const cutSum = extractSummarySentences(longAstral, 1);
    expect(cutSum.truncated).toBe(false);
    expect(cutSum.items).toHaveLength(1);
    expect(cutSum.items[0]!.length).toBeLessThanOrEqual(PROJECT_STATUS_FACT_CHARS_MAX);
    expect(/[\ud800-\udbff]$/u.test(cutSum.items[0]!)).toBe(false);

    // Probing summary with max=0 distinguishes headings/invisible-only from real sentences.
    expect(extractSummarySentences('## Tóm tắt\n\n\u200b\u200e', 0)).toEqual({ items: [], truncated: false });
    expect(extractSummarySentences('## Tóm tắt\nCó một câu thật.', 0)).toEqual({ items: [], truncated: true });
  });

  it('filters invisible/control/bidi-only titles consistently and accounts for all unshown open items in openMore', () => {
    // 8 valid open items + 1 blank + 1 zero-width/bidi-only + 1 flagged + 1 extra valid item (capped) + openCut = 12 open items total + 1 cut sentinel
    const openItems = [
      { id: 'open-blank', title: '   ' },
      { id: 'open-invisible', title: '\u200b\u202e\u0007' },
      { id: 'open-flagged', title: 'Gọi 0901 234 567' },
      ...Array.from({ length: PROJECT_STATUS_OPEN_PER_MEETING_MAX + 1 }, (_, i) => ({
        id: `open-valid-${i + 1}`,
        title: `Việc mở hợp lệ ${i + 1}`,
      })),
    ];

    const built = buildProjectStatusMeeting({
      meetingId: MEETING_A,
      title: 'Họp tuần',
      heldAt: '2026-12-19T08:00:00.000Z',
      results: [
        {
          summary: '\u200b\u202e\nCâu tóm tắt thật',
          decisions: ['\u0007\u200f', 'Quyết định thật'],
        },
      ],
      itemTitles: ['\u200b', 'Đầu việc thật'],
      itemsTruncatedInSql: false,
      openItems,
      flaggedOpenIds: new Set(['open-flagged']),
      openCut: true,
    });

    expect(built.cut).toBe(false);
    expect(built.meeting).not.toBeNull();
    // Invisible titles never leak into facts.
    expect(built.meeting!.facts).toEqual([
      { kind: 'decision', text: 'Quyết định thật' },
      { kind: 'summary', text: 'Câu tóm tắt thật' },
      { kind: 'item', text: 'Đầu việc thật' },
    ]);
    // Invisible/blank/flagged items never enter `open` and never consume one of the 8 display slots.
    expect(built.meeting!.open).toHaveLength(PROJECT_STATUS_OPEN_PER_MEETING_MAX);
    expect(built.meeting!.open[0]).toBe('Việc mở hợp lệ 1');
    expect(built.meeting!.open[7]).toBe('Việc mở hợp lệ 8');
    // Unshown: 1 blank + 1 invisible + 1 flagged + 1 capped valid + 1 openCut = 5.
    expect(built.meeting!.openMore).toBe(5);

    // Meeting with 0 facts and ONLY a single unflagged invisible-only open item still keeps its row so open work is never hidden.
    const onlyInvisibleOpen = buildProjectStatusMeeting({
      meetingId: MEETING_B,
      title: 'Họp chỉ có việc ẩn',
      heldAt: '2026-12-19T08:00:00.000Z',
      results: [{ summary: '## Tóm tắt', decisions: [] }],
      itemTitles: [],
      itemsTruncatedInSql: false,
      openItems: [{ id: 'open-invis-only', title: '\u200b\u202e' }],
      flaggedOpenIds: new Set(),
      openCut: false,
    });
    expect(onlyInvisibleOpen.meeting).toEqual({
      meetingId: MEETING_B,
      title: 'Họp chỉ có việc ẩn',
      startedAt: '2026-12-19T08:00:00.000Z',
      facts: [],
      open: [],
      openMore: 1,
    });
  });

  it('triggers trailing digit/"@" boundary pop guard on both in-memory truncation and per-meeting SQL truncation', () => {
    // Not truncated: trailing digit/"@" facts are kept untouched.
    const kept = trimTrailingBoundaryFacts(
      [
        { kind: 'summary', text: 'Chốt gói 1' },
        { kind: 'item', text: 'Liên hệ lan@' },
      ],
      false,
    );
    expect(kept).toHaveLength(2);

    // Truncated: pops trailing ASCII digit, full-width NFKC digit, and "@" (including full-width "@").
    const popped = trimTrailingBoundaryFacts(
      [
        { kind: 'decision', text: 'Giữ nguyên lịch ra mắt.' },
        { kind: 'summary', text: 'Liên hệ lan\uFF20' },
        { kind: 'item', text: 'Số máy lẻ \uFF19' },
        { kind: 'item', text: 'Gọi 090' },
      ],
      true,
    );
    expect(popped).toEqual([{ kind: 'decision', text: 'Giữ nguyên lịch ra mắt.' }]);

    // SQL truncation alone (11 valid items + 2 invisible rows hit the 13-row SQL sentinel so facts.length < 12):
    // must STILL trigger trailing digit/"@" pop and set cut = true!
    const grouped = groupBoundedActionItems(
      [
        { meeting_id: MEETING_A, title: '\u200b' },
        { meeting_id: MEETING_A, title: '\u202e' },
        ...Array.from({ length: 9 }, (_, i) => ({ meeting_id: MEETING_A, title: `Việc hợp lệ ${i + 1} xong` })),
        { meeting_id: MEETING_A, title: 'Liên hệ lan@' },
        { meeting_id: MEETING_A, title: 'Gọi 0901' },
      ],
      PROJECT_STATUS_FACTS_PER_MEETING_MAX,
    );
    expect(grouped.itemsCutIds.has(MEETING_A)).toBe(true);
    expect(grouped.itemsOf.get(MEETING_A)).toHaveLength(11);

    const builtSqlTruncated = buildProjectStatusMeeting({
      meetingId: MEETING_A,
      title: 'Họp bị cắt ở SQL',
      heldAt: '2026-12-19T08:00:00.000Z',
      results: [{ summary: '## Tóm tắt', decisions: [] }],
      itemTitles: grouped.itemsOf.get(MEETING_A) ?? [],
      itemsTruncatedInSql: grouped.itemsCutIds.has(MEETING_A),
      openItems: [],
      flaggedOpenIds: new Set(),
      openCut: false,
    });
    expect(builtSqlTruncated.cut).toBe(true);
    expect(builtSqlTruncated.meeting!.cut).toBe(true);
    expect(builtSqlTruncated.meeting!.facts).toHaveLength(11);
    const sqlLines = projectStatusLines({
      projectId: PROJECT_ID,
      meetings: [builtSqlTruncated.meeting!],
      cut: true,
      empty: false,
    }).map((line) => line.text);
    // factsHeldBack drops 'Liên hệ lan@' and its neighbour 'Gọi 0901' (leaving 9), then leaveOutCutEdge drops the last 2 (leaving 7).
    expect(sqlLines).toHaveLength(7);
    expect(sqlLines[6]).toBe('Việc hợp lệ 7 xong');
    expect(sqlLines.join('|')).not.toContain('lan@');
    expect(sqlLines.join('|')).not.toContain('0901');

    // In-memory truncation: 12 decisions (last ending in digit) + 1 summary sentence marks meeting.cut = true
    // so post-guard leaveOutCutEdge drops the cut edge and leaves none of 'Đầu số 090' in projectStatusLines (#9150).
    const builtMemTruncated = buildProjectStatusMeeting({
      meetingId: MEETING_B,
      title: 'Họp tràn bộ nhớ',
      heldAt: '2026-12-19T08:00:00.000Z',
      results: [
        {
          summary: 'Câu tóm tắt thứ 13 vượt ngưỡng.',
          decisions: [
            ...Array.from({ length: 11 }, (_, i) => `Quyết định ổn định ${i + 1} rồi`),
            'Đầu số 090',
          ],
        },
      ],
      itemTitles: [],
      itemsTruncatedInSql: false,
      openItems: [],
      flaggedOpenIds: new Set(),
      openCut: false,
    });
    expect(builtMemTruncated.cut).toBe(true);
    expect(builtMemTruncated.meeting!.cut).toBe(true);
    expect(builtMemTruncated.meeting!.facts).toHaveLength(12);
    const memLines = projectStatusLines({
      projectId: PROJECT_ID,
      meetings: [builtMemTruncated.meeting!],
      cut: true,
      empty: false,
    }).map((line) => line.text);
    expect(memLines).toHaveLength(10);
    expect(memLines[9]).toBe('Quyết định ổn định 10 rồi');
    expect(memLines.join('|')).not.toContain('090');
  });

  it('projectStatusStart acquires lowercase per-(org, user) pg_advisory_xact_lock, rejects live runs with VY_RUN_BUSY (409), and preserves error codes', async () => {
    // 1. Happy path: lock -> kernel.member_vy.run.live -> kernel.member_vy.run.start -> audit
    const ok = createHarness({ readableMeetings: [], results: [], actionItems: [] });
    const started = await projectStatusStart.handler(ok.commandCtx, {});
    expect(started).toEqual({ runId: RUN_ID });
    expect(ok.events).toEqual([
      'lock_project_status_start',
      'query:kernel.member_vy.run.live',
      'run:kernel.member_vy.run.start',
      'audit',
    ]);
    const lockSql = ok.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
    expect(lockSql).toBeDefined();
    expect(lockSql!.sql).toContain('pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(');
    expect(lockSql!.parameters).toContain(`${PROJECT_STATUS_FEATURE}:${ORG_ID.toLowerCase()}:${USER_ID.toLowerCase()}`);
    expect(ok.query).toHaveBeenCalledWith('kernel.member_vy.run.live', { feature: PROJECT_STATUS_FEATURE });
    expect(ok.audit).toHaveBeenCalledWith({ runId: RUN_ID });

    // Direct lock helper uses exact lowercase normalized key.
    await lockProjectStatusStart(ok.trx, ORG_ID.toUpperCase(), USER_ID.toUpperCase());
    expect(ok.queries[ok.queries.length - 1]!.parameters).toContain(
      `${PROJECT_STATUS_FEATURE}:${ORG_ID.toLowerCase()}:${USER_ID.toLowerCase()}`,
    );

    // 2. Concurrent / live run already active: fails closed with VY_RUN_BUSY (409) without calling run.start or audit.
    const busy = createHarness({
      readableMeetings: [],
      results: [],
      actionItems: [],
      runLive: { status: 'ok', value: { live: true } },
    });
    const busyErr = await catchDomainError(() => projectStatusStart.handler(busy.commandCtx, {}));
    expect(busyErr).toMatchObject({ code: 'VY_RUN_BUSY', status: 409 });
    expect(busy.events).toEqual(['lock_project_status_start', 'query:kernel.member_vy.run.live']);
    expect(busy.run).not.toHaveBeenCalled();
    expect(busy.audit).not.toHaveBeenCalled();

    // 3. Non-ok live check also fails closed with VY_RUN_BUSY (409).
    const liveFailed = createHarness({
      readableMeetings: [],
      results: [],
      actionItems: [],
      runLive: { status: 'not_installed', module: 'kernel' },
    });
    const liveFailedErr = await catchDomainError(() => projectStatusStart.handler(liveFailed.commandCtx, {}));
    expect(liveFailedErr).toMatchObject({ code: 'VY_RUN_BUSY', status: 409 });
    expect(liveFailed.run).not.toHaveBeenCalled();

    // 4. Deployment AI switch off: PROJECT_STATUS_OFF (422) before lock or run.live.
    setSummaryEnabled(false);
    const off = createHarness({ readableMeetings: [], results: [], actionItems: [] });
    const offErr = await catchDomainError(() => projectStatusStart.handler(off.commandCtx, {}));
    expect(offErr).toMatchObject({ code: 'PROJECT_STATUS_OFF', status: 422 });
    expect(off.events).toEqual([]);
    setSummaryEnabled(true);

    // 5. Non-user actor: FORBIDDEN (403) before lock.
    const sys = createHarness(
      { readableMeetings: [], results: [], actionItems: [] },
      { actor: { type: 'system', component: 'worker' } },
    );
    const sysErr = await catchDomainError(() => projectStatusStart.handler(sys.commandCtx, {}));
    expect(sysErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(sys.events).toEqual([]);

    // 6. Missing vy.use (from kernel.member_vy.run.start): propagates 403 without audit.
    const noVy = createHarness({
      readableMeetings: [],
      results: [],
      actionItems: [],
      runStartError: new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy'),
    });
    const noVyErr = await catchDomainError(() => projectStatusStart.handler(noVy.commandCtx, {}));
    expect(noVyErr).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    expect(noVy.audit).not.toHaveBeenCalled();
  });

  it('preserves AI-off code-only fallback on projectStatusFacts and returns empty for unreadable projects', async () => {
    setSummaryEnabled(false);
    const h = createHarness({
      readableMeetings: [{ id: MEETING_A, title: 'Họp Alpha không AI', held_at: '2026-12-19T08:00:00.000Z' }],
      results: [{ meeting_id: MEETING_A, summary: 'Tiến độ đúng hẹn.', decisions: ['Chốt phát hành tuần sau'] }],
      actionItems: [{ id: '00000000-0000-7000-8000-000000003001', meeting_id: MEETING_A, title: 'Chuẩn bị tài liệu bàn giao' }],
      vyUse: false,
      killSwitch: true,
      budgetExhausted: true,
    });

    const facts = await projectStatusFacts.handler(h.queryCtx, { projectId: PROJECT_ID });
    expect(facts.empty).toBe(false);
    expect(facts.meetings).toHaveLength(1);
    expect(facts.meetings[0]!.facts).toEqual([
      { kind: 'decision', text: 'Chốt phát hành tuần sau' },
      { kind: 'summary', text: 'Tiến độ đúng hẹn.' },
      { kind: 'item', text: 'Chuẩn bị tài liệu bàn giao' },
    ]);
    expect(facts.meetings[0]!.open).toEqual(['Chuẩn bị tài liệu bàn giao']);
    // Must never check vy_use / kill switches / AI budget on facts read.
    expect(h.events).not.toContain('vy_use');
    expect(h.events).not.toContain('vy_kill_switch');
    expect(h.events).not.toContain('vy_budget');

    // Unreadable / private project returns empty without touching meeting tables.
    const closed = createHarness({
      projectOpen: false,
      readableMeetings: [{ id: MEETING_A, title: 'Họp kín', held_at: '2026-12-19T08:00:00.000Z' }],
      results: [],
      actionItems: [],
    });
    const emptyRes = await projectStatusFacts.handler(closed.queryCtx, { projectId: PROJECT_ID });
    expect(emptyRes).toEqual({ projectId: PROJECT_ID, meetings: [], cut: false, empty: true });
    expect(closed.events).toEqual(['query:projects.project.titles']);
  });
});
