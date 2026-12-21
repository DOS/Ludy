// SPDX-License-Identifier: AGPL-3.0-only
// The code-first half and hardened handlers of suggesting a minutes template (#4772, #10541):
//   - titleTemplates control/bidi/zero-width stripping and whole-word matching
//   - suggestTemplateFrom runtime validation of seriesTemplate, hasDeal, and safe-integer people
//   - clockNow Vietnam midnight retention checks, assertTemplateSuggestVyReason fail-closed mapping
//   - single-query meeting/series reads, stage-aware non-blank transcript checks, safe peopleOf parsing
//   - templateSuggestStart pre-lock recorder/Vy gates, FOR SHARE empty-row disambiguation (403 vs 404),
//     live transcription guard, and no extra unguarded advisory locks or published FOR SHARE locks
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
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { setSummaryEnabled } from '../src/summary-run.ts';
import {
  TEMPLATE_SUGGEST_FEATURE,
  assertTemplateSuggestVyReason,
  clockNow,
  readTemplateSuggestMeeting,
  suggestTemplateFrom,
  templateSuggest,
  templateSuggestCommands,
  templateSuggestQueries,
  templateSuggestStart,
  templateSuggestStatus,
  titleTemplates,
  type TemplateSignals,
} from '../src/template-suggest.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000A';
const MEETING_ID = '00000000-0000-7000-8000-00000000010B';
const SERIES_ID = '00000000-0000-7000-8000-00000000015C';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000202';
const RUN_ID = '00000000-0000-7000-8000-000000000301';

const signals = (over: Partial<TemplateSignals> = {}): TemplateSignals => ({ seriesTemplate: null, hasDeal: false, title: 'Họp', people: 3, ...over });

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  title: string;
  summary_template: string;
  series_id: string | null;
  at: string;
  text_day: string | null;
}

interface MockSegmentRow {
  id: string;
  text: string;
  stage: string;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  meetingReads?: Array<MockMeetingRow | null>;
  lockRow?: MockMeetingRow | null;
  seriesTemplate?: string | null;
  hasDeal?: boolean;
  readerCount?: unknown;
  segments: MockSegmentRow[];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  transcribeLive?: { status: 'ok' | 'error'; value: { live: boolean } };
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

      if (lower.includes('pg_advisory_xact_lock')) {
        const keyParam = compiled.parameters.find((p) => typeof p === 'string');
        if (typeof keyParam === 'string' && keyParam.startsWith('meetings.live:')) {
          events.push('lock_media');
        } else {
          events.push('lock_advisory');
        }
        return { rows: [] as R[] };
      }

      if (lower.includes('update ludy_meetings.meeting set audio_used_at')) {
        events.push('mark_audio_used');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
        events.push('lock_meeting_share');
        const lockRow = state.lockRow !== undefined ? state.lockRow : state.meeting;
        return { rows: (lockRow ? [lockRow] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('"series_id" =')) {
        events.push('read_series_template');
        return {
          rows: (state.seriesTemplate !== undefined && state.seriesTemplate !== null ? [{ summary_template: state.seriesTemplate }] : []) as R[],
        };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        events.push('read_meeting');
        const row =
          state.meetingReads && meetingReadIndex < state.meetingReads.length
            ? (state.meetingReads[meetingReadIndex++] ?? null)
            : state.meeting;
        return { rows: (row ? [row] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
        if (lower.includes('pg_catalog.btrim')) {
          events.push('check_transcript');
          const stageParam = compiled.parameters.find((p): p is string => p === 'draft' || p === 'published');
          const hit = state.segments.find((s) => s.stage === stageParam && s.text.replace(/[\s\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g, '') !== '');
          return { rows: (hit ? [{ id: hit.id }] : []) as R[] };
        }
        events.push('reading_stage');
        const stageParam = compiled.parameters.find((p): p is string => p === 'draft' || p === 'published');
        const hit = state.segments.find((s) => s.stage === stageParam);
        return { rows: (hit ? [{ id: hit.id }] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_link"')) {
        events.push('read_deal');
        return { rows: (state.hasDeal ? [{ id: 'link-1' }] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_reader"')) {
        events.push('read_people');
        return { rows: (state.readerCount === undefined ? [{ n: '0' }] : [{ n: state.readerCount }]) as R[] };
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

  const query = vi.fn(async (name: string) => {
    events.push(`query:${name}`);
    if (name === 'kernel.member_vy.run.live') {
      return state.transcribeLive ?? { status: 'ok', value: { live: false } };
    }
    return { status: 'ok', value: {} };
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
    query,
    run,
    audit,
  };

  return {
    state,
    queries,
    events,
    query,
    run,
    audit,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
  };
}

const defaultMeeting = (over: Partial<MockMeetingRow> = {}): MockMeetingRow => ({
  id: MEETING_ID,
  recorder_user_id: RECORDER_ID,
  title: 'Họp',
  summary_template: 'general',
  series_id: null,
  at: '2026-12-19T03:00:00.000Z',
  text_day: '2026-12-31',
  ...over,
});

const defaultSegments = (): MockSegmentRow[] => [{ id: 'seg-1', text: 'Nội dung họp chính thức.', stage: 'draft' }];

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('titleTemplates', () => {
  it('finds the kind of meeting a title names, with or without accents and in any case', () => {
    expect(titleTemplates('Họp giao ban đầu tuần')).toEqual(['briefing']);
    expect(titleTemplates('GIAO BAN tuần 47')).toEqual(['briefing']);
    expect(titleTemplates('Daily stand-up')).toEqual(['briefing']);
    expect(titleTemplates('1:1 với Lan')).toEqual(['one_on_one']);
    // A date is no 1:1: "1-1" is left out of the list.
    expect(titleTemplates('Họp ngày 1-1')).toEqual([]);
    expect(titleTemplates('One on one')).toEqual(['one_on_one']);
    expect(titleTemplates('Báo giá cho khách A')).toEqual(['customer']);
    expect(titleTemplates('Demo sản phẩm')).toEqual(['customer']);
    expect(titleTemplates('Gặp nhà cung cấp vải')).toEqual(['supplier']);
    expect(titleTemplates('Họp NCC bao bì')).toEqual(['supplier']);
    expect(titleTemplates('Nhập hàng tháng 12')).toEqual(['supplier']);
  });

  it('counts a word whole, never inside another word', () => {
    // "sprinter" is no sprint and "nccx" is no ncc; a bare "khách" is left out of the list, so a "khách sạn" (a hotel) is no customer meeting.
    expect(titleTemplates('Sprinter van')).toEqual([]);
    expect(titleTemplates('Mã nccx')).toEqual([]);
    expect(titleTemplates('Khách sạn Bình Minh')).toEqual([]);
    expect(titleTemplates('Họp khách hàng Bình Minh')).toEqual(['customer']);
    expect(titleTemplates('Họp')).toEqual([]);
    expect(titleTemplates('')).toEqual([]);
  });

  it('lists every kind a title names, so a title that names two is a conflict for the vote', () => {
    expect(titleTemplates('Giao ban khách hàng')).toEqual(['briefing', 'customer']);
  });

  it('strips C0/C1 control, zero-width, and bidi characters cleanly and returns [] for blank or non-string titles', () => {
    expect(titleTemplates('Họp gi\u200Bao \u202Eban\u202C tuần')).toEqual(['briefing']);
    expect(titleTemplates('1\u200B:\u200C1 với Lan')).toEqual(['one_on_one']);
    expect(titleTemplates('\u202EBáo\u0000 giá\u2066 cho khách')).toEqual(['customer']);
    expect(titleTemplates('de\u0007mo sản phẩm')).toEqual(['customer']);
    expect(titleTemplates('\uFEFFHọp\u0080 NCC\u009F bao bì')).toEqual(['supplier']);
    expect(titleTemplates('Họp\ngiao\tban\r\nđầu tuần')).toEqual(['briefing']);
    expect(titleTemplates('Họp\u00851:1')).toEqual(['one_on_one']);
    expect(titleTemplates('   \t\n\r  ')).toEqual([]);
    expect(titleTemplates('\u0000\u0007\u200B\u202E\u2066\u2069\uFEFF')).toEqual([]);
    expect(titleTemplates(null as unknown as string)).toEqual([]);
    expect(titleTemplates(undefined as unknown as string)).toEqual([]);
    expect(titleTemplates(123 as unknown as string)).toEqual([]);
    expect(titleTemplates({} as unknown as string)).toEqual([]);
  });
});

describe('suggestTemplateFrom', () => {
  it('suggests when exactly one template has votes, with the reasons that voted', () => {
    expect(suggestTemplateFrom(signals({ title: 'Họp giao ban' }))).toEqual({ state: 'suggested', template: 'briefing', reasons: ['title'] });
    expect(suggestTemplateFrom(signals({ hasDeal: true }))).toEqual({ state: 'suggested', template: 'customer', reasons: ['deal'] });
    expect(suggestTemplateFrom(signals({ seriesTemplate: 'supplier' }))).toEqual({ state: 'suggested', template: 'supplier', reasons: ['series'] });
    // Several signals for the same template add up.
    expect(suggestTemplateFrom(signals({ hasDeal: true, title: 'Báo giá khách A', seriesTemplate: 'customer' }))).toEqual({ state: 'suggested', template: 'customer', reasons: ['series', 'deal', 'title'] });
  });

  it('cannot tell with no signal, or with two templates in conflict', () => {
    expect(suggestTemplateFrom(signals())).toEqual({ state: 'unknown', template: null, reasons: [] });
    expect(suggestTemplateFrom(signals({ hasDeal: true, title: 'Giao ban tuần' }))).toEqual({ state: 'unknown', template: null, reasons: [] });
    expect(suggestTemplateFrom(signals({ seriesTemplate: 'briefing', hasDeal: true }))).toEqual({ state: 'unknown', template: null, reasons: [] });
    expect(suggestTemplateFrom(signals({ title: 'Giao ban khách hàng' }))).toEqual({ state: 'unknown', template: null, reasons: [] });
  });

  it('lets exactly two people only corroborate a one-to-one another signal chose, never decide alone', () => {
    expect(suggestTemplateFrom(signals({ people: 2 }))).toEqual({ state: 'unknown', template: null, reasons: [] });
    expect(suggestTemplateFrom(signals({ people: 2, title: '1:1 Lan' }))).toEqual({ state: 'suggested', template: 'one_on_one', reasons: ['title', 'people'] });
    // Two people do not add a reason to another template.
    expect(suggestTemplateFrom(signals({ people: 2, hasDeal: true }))).toEqual({ state: 'suggested', template: 'customer', reasons: ['deal'] });
    // More people do not add the reason to a one-to-one.
    expect(suggestTemplateFrom(signals({ people: 3, title: '1:1 Lan' }))).toEqual({ state: 'suggested', template: 'one_on_one', reasons: ['title'] });
  });

  it('ignores non-suggestable seriesTemplate values, non-boolean hasDeal, and non-safe-integer people at runtime', () => {
    expect(suggestTemplateFrom(signals({ seriesTemplate: 'general' as unknown as TemplateSignals['seriesTemplate'] }))).toEqual({ state: 'unknown', template: null, reasons: [] });
    expect(suggestTemplateFrom(signals({ seriesTemplate: 'general' as unknown as TemplateSignals['seriesTemplate'], title: 'Họp giao ban' }))).toEqual({ state: 'suggested', template: 'briefing', reasons: ['title'] });
    expect(suggestTemplateFrom(signals({ seriesTemplate: 'unknown_tpl' as unknown as TemplateSignals['seriesTemplate'], hasDeal: true }))).toEqual({ state: 'suggested', template: 'customer', reasons: ['deal'] });
    expect(suggestTemplateFrom(signals({ seriesTemplate: '__proto__' as unknown as TemplateSignals['seriesTemplate'] }))).toEqual({ state: 'unknown', template: null, reasons: [] });

    expect(suggestTemplateFrom(signals({ hasDeal: 'true' as unknown as boolean }))).toEqual({ state: 'unknown', template: null, reasons: [] });
    expect(suggestTemplateFrom(signals({ hasDeal: 1 as unknown as boolean }))).toEqual({ state: 'unknown', template: null, reasons: [] });

    for (const badPeople of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -2, 0, 1, 2.5, '2' as unknown as number, Number.MAX_SAFE_INTEGER + 1]) {
      expect(suggestTemplateFrom(signals({ title: '1:1 Lan', people: badPeople }))).toEqual({ state: 'suggested', template: 'one_on_one', reasons: ['title'] });
    }
  });
});

describe('meetings template-suggest hardening (#10541)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('preserves exported command/query definitions and feature constant', () => {
    expect(TEMPLATE_SUGGEST_FEATURE).toBe('meetings.template_suggest');
    expect(templateSuggestCommands.map((c) => c.name)).toEqual(['meetings.template_suggest.start']);
    expect(templateSuggestQueries.map((q) => q.name)).toEqual(['meetings.template.suggest', 'meetings.template_suggest.status']);
  });

  it('assertTemplateSuggestVyReason maps every vyReason refusal fail-closed to exact DomainError code and status', () => {
    expect(() => assertTemplateSuggestVyReason(null)).not.toThrow();

    const cases: Array<[string, string, number]> = [
      ['forbidden', 'VY_NOT_ALLOWED', 403],
      ['paused', 'AI_BUDGET_EXHAUSTED', 422],
      ['budget', 'AI_BUDGET_EXHAUSTED', 422],
      ['off', 'SUMMARY_OFF', 422],
      ['unexpected_future_reason', 'SUMMARY_OFF', 422],
    ];
    for (const [reason, code, status] of cases) {
      let caught: unknown;
      try {
        assertTemplateSuggestVyReason(reason);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code, status });
    }
  });

  it('compares text_retention_date against vnDay(ctx.now) rather than wall-clock new Date()', async () => {
    const beforeMidnightVn = new Date('2026-12-19T16:59:59.000Z'); // 2026-12-19 23:59:59+07:00
    const atMidnightVn = new Date('2026-12-19T17:00:00.000Z'); // 2026-12-20 00:00:00+07:00

    expect(clockNow({ now: beforeMidnightVn })).toBe(beforeMidnightVn);
    expect(clockNow({})).toBeInstanceOf(Date);
    expect(Number.isNaN(clockNow({ now: new Date('invalid') }).getTime())).toBe(false);

    const validH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }), segments: defaultSegments() }, { now: beforeMidnightVn });
    const validMeeting = await readTemplateSuggestMeeting(validH.commandCtx, MEETING_ID);
    expect(validMeeting.id).toBe(MEETING_ID);

    const expiredH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }), segments: defaultSegments() }, { now: atMidnightVn });
    const expiredErr = await catchDomainError(() => readTemplateSuggestMeeting(expiredH.commandCtx, MEETING_ID));
    expect(expiredErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    const statusExpiredErr = await catchDomainError(() => templateSuggestStatus.handler(expiredH.queryCtx, { meetingId: MEETING_ID }));
    expect(statusExpiredErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    const foreverH = createHarness({ meeting: defaultMeeting({ text_day: null }), segments: defaultSegments() }, { now: new Date('2099-01-01T00:00:00.000Z') });
    expect((await readTemplateSuggestMeeting(foreverH.commandCtx, MEETING_ID)).id).toBe(MEETING_ID);
  });

  it('templateSuggest uses single meeting/series queries, stage-aware non-blank transcript check, works with AI off, and guards peopleOf', async () => {
    setSummaryEnabled(false);
    const now = new Date('2026-12-19T16:30:00.000Z'); // 2026-12-19 23:30 VN
    const okH = createHarness(
      {
        meeting: defaultMeeting({ title: '1\u200B:1 với Lan', series_id: SERIES_ID }),
        seriesTemplate: 'one_on_one',
        readerCount: '1',
        segments: [{ id: 'pub-1', text: 'Nội dung đã xuất bản.', stage: 'published' }],
      },
      { now },
    );
    const suggestion = await templateSuggest.handler(okH.queryCtx, { meetingId: MEETING_ID });
    expect(suggestion).toEqual({
      meetingId: MEETING_ID,
      state: 'suggested',
      template: 'one_on_one',
      reasons: ['series', 'title', 'people'],
    });
    expect(okH.events).toEqual([
      'read_meeting',
      'reading_stage',
      'check_transcript',
      'read_series_template',
      'read_deal',
      'read_people',
    ]);
    // Verify series query filters retention date against vnDay(ctx.now) in a single query.
    const seriesQuery = okH.queries.find((q) => q.sql.toLowerCase().includes('"series_id" ='));
    expect(seriesQuery).toBeDefined();
    expect(seriesQuery?.sql.toLowerCase()).toContain('text_retention_date is null or text_retention_date >');
    expect(seriesQuery?.parameters).toContain('2026-12-19');
    // Verify transcript check scopes to published without FOR SHARE.
    const transcriptCheck = okH.queries.find((q) => q.sql.toLowerCase().includes('pg_catalog.btrim'));
    expect(transcriptCheck).toBeDefined();
    expect(transcriptCheck?.sql.toLowerCase()).not.toContain('for share');
    expect(transcriptCheck?.parameters).toContain('published');

    // Blank-only draft masks published text -> not_applicable without querying signals.
    const blankDraftH = createHarness({
      meeting: defaultMeeting({ title: 'Họp giao ban' }),
      segments: [
        { id: 'draft-blank', text: '  \t\u00a0\uFEFF\n ', stage: 'draft' },
        { id: 'pub-1', text: 'Nội dung cũ.', stage: 'published' },
      ],
    });
    expect(await templateSuggest.handler(blankDraftH.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      state: 'not_applicable',
      template: null,
      reasons: [],
    });
    expect(blankDraftH.events).toEqual(['read_meeting', 'reading_stage', 'check_transcript']);

    // Already on a template -> not_applicable without reading transcript_segment.
    const typedH = createHarness({
      meeting: defaultMeeting({ title: 'Họp giao ban', summary_template: 'briefing' }),
      segments: defaultSegments(),
    });
    expect(await templateSuggest.handler(typedH.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      state: 'not_applicable',
      template: null,
      reasons: [],
    });
    expect(typedH.events).toEqual(['read_meeting']);

    // Malformed reader counts in peopleOf never crash or falsely corroborate one_on_one.
    for (const badCount of ['-1', 'NaN', 'abc', '', null, '9007199254740992']) {
      const badPeopleH = createHarness({
        meeting: defaultMeeting({ title: '1:1 Lan' }),
        readerCount: badCount,
        segments: defaultSegments(),
      });
      expect(await templateSuggest.handler(badPeopleH.queryCtx, { meetingId: MEETING_ID })).toEqual({
        meetingId: MEETING_ID,
        state: 'suggested',
        template: 'one_on_one',
        reasons: ['title'],
      });
    }
  });

  it('templateSuggestStart checks recorder and vyReason before locks, disambiguates FOR SHARE empty rows, and runs transcript check once', async () => {
    // 1. Happy path: pre-lock read -> vyReason -> media lock -> FOR SHARE -> live check -> readingStage + btrim (once) -> code signals -> run.start -> markAudioUsed -> audit
    const okH = createHarness({
      meeting: defaultMeeting({ series_id: SERIES_ID }),
      seriesTemplate: 'general',
      segments: [{ id: 'pub-1', text: 'Nội dung họp chung.', stage: 'published' }],
    });
    const started = await templateSuggestStart.handler(okH.commandCtx, { meetingId: MEETING_ID });
    expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(okH.events).toEqual([
      'read_meeting',
      'vy_use',
      'vy_kill_switch',
      'vy_budget',
      'lock_media',
      'lock_meeting_share',
      'query:kernel.member_vy.run.live',
      'reading_stage',
      'check_transcript',
      'read_series_template',
      'read_deal',
      'read_people',
      'run:kernel.member_vy.run.start',
      'mark_audio_used',
      'audit',
    ]);
    expect(okH.events).not.toContain('lock_advisory');
    // Never FOR SHARE on transcript_segment.
    expect(
      okH.queries.some((q) => q.sql.toLowerCase().includes('transcript_segment') && q.sql.toLowerCase().includes('for share')),
    ).toBe(false);

    // 2. Non-recorder refused BEFORE vyReason, lockMeetingMedia, and FOR SHARE.
    const nonRecH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() }, { userId: OTHER_USER_ID });
    const nonRecErr = await catchDomainError(() => templateSuggestStart.handler(nonRecH.commandCtx, { meetingId: MEETING_ID }));
    expect(nonRecErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(nonRecH.events).toEqual(['read_meeting']);
    expect(nonRecH.run).not.toHaveBeenCalled();

    // 3. vyReason refusals happen BEFORE lockMeetingMedia, FOR SHARE, transcript check, run.start, and markAudioUsed.
    const forbH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), vyUse: false });
    expect(await catchDomainError(() => templateSuggestStart.handler(forbH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'VY_NOT_ALLOWED',
      status: 403,
    });
    expect(forbH.events).toEqual(['read_meeting', 'vy_use']);
    expect(forbH.run).not.toHaveBeenCalled();

    const pausedH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), killSwitch: true });
    expect(await catchDomainError(() => templateSuggestStart.handler(pausedH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(pausedH.events).toEqual(['read_meeting', 'vy_use', 'vy_kill_switch']);
    expect(pausedH.run).not.toHaveBeenCalled();

    const budgetH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), budgetExhausted: true });
    expect(await catchDomainError(() => templateSuggestStart.handler(budgetH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(budgetH.events).toEqual(['read_meeting', 'vy_use', 'vy_kill_switch', 'vy_budget']);
    expect(budgetH.run).not.toHaveBeenCalled();

    // 4. Concurrent deletion between pre-lock read and FOR SHARE -> 404 MEETING_NOT_FOUND.
    const deletedH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), null],
      lockRow: null,
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => templateSuggestStart.handler(deletedH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(deletedH.run).not.toHaveBeenCalled();
    expect(deletedH.events).not.toContain('mark_audio_used');

    // 5. Concurrent recorder transfer causing FOR SHARE RLS miss on still-readable unexpired meeting -> 403 FORBIDDEN.
    const transferRlsH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), defaultMeeting({ recorder_user_id: OTHER_USER_ID })],
      lockRow: null,
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => templateSuggestStart.handler(transferRlsH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(transferRlsH.run).not.toHaveBeenCalled();
    expect(transferRlsH.events).not.toContain('mark_audio_used');

    // 6. Concurrent recorder transfer on EXPIRED meeting causing FOR SHARE RLS miss -> 404 MEETING_NOT_FOUND.
    const transferExpiredH = createHarness(
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        meetingReads: [defaultMeeting({ text_day: '2026-12-31' }), defaultMeeting({ recorder_user_id: OTHER_USER_ID, text_day: '2026-12-19' })],
        lockRow: null,
        segments: defaultSegments(),
      },
      { now: new Date('2026-12-19T10:00:00.000Z') },
    );
    expect(await catchDomainError(() => templateSuggestStart.handler(transferExpiredH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(transferExpiredH.run).not.toHaveBeenCalled();

    // 7. Post-lock retention expiry -> 404 MEETING_NOT_FOUND.
    const postExpH = createHarness(
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        lockRow: defaultMeeting({ text_day: '2026-12-19' }),
        segments: defaultSegments(),
      },
      { now: new Date('2026-12-19T10:00:00.000Z') },
    );
    expect(await catchDomainError(() => templateSuggestStart.handler(postExpH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(postExpH.run).not.toHaveBeenCalled();

    // 8. Post-lock recorder change returned on locked row -> 403 FORBIDDEN.
    const postRecH = createHarness({
      meeting: defaultMeeting(),
      lockRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => templateSuggestStart.handler(postRecH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(postRecH.run).not.toHaveBeenCalled();

    // 9. Live transcription running -> 409 TRANSCRIBE_RUNNING.
    const liveH = createHarness({
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      transcribeLive: { status: 'ok', value: { live: true } },
    });
    expect(await catchDomainError(() => templateSuggestStart.handler(liveH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIBE_RUNNING',
      status: 409,
    });
    expect(liveH.run).not.toHaveBeenCalled();

    // 10. Blank-only draft (even with published text) -> 422 TRANSCRIPT_EMPTY before run.start and markAudioUsed.
    const blankH = createHarness({
      meeting: defaultMeeting(),
      segments: [
        { id: 'draft-blank', text: '   \t\u00a0\n ', stage: 'draft' },
        { id: 'pub-1', text: 'Nội dung cũ.', stage: 'published' },
      ],
    });
    expect(await catchDomainError(() => templateSuggestStart.handler(blankH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIPT_EMPTY',
      status: 422,
    });
    expect(blankH.run).not.toHaveBeenCalled();
    expect(blankH.events).not.toContain('mark_audio_used');

    // 11. Locked row updated to a specific template or clear title -> 409 TEMPLATE_SUGGEST_NOT_NEEDED using locked row without a 3rd meeting query.
    const lockedChangedH = createHarness({
      meeting: defaultMeeting({ title: 'Họp' }),
      lockRow: defaultMeeting({ title: 'Họp giao ban' }),
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => templateSuggestStart.handler(lockedChangedH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TEMPLATE_SUGGEST_NOT_NEEDED',
      status: 409,
    });
    expect(lockedChangedH.events.filter((e) => e === 'read_meeting')).toHaveLength(1);
    expect(lockedChangedH.run).not.toHaveBeenCalled();
  });
});
