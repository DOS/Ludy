// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/speaker-guess.ts and modules/meetings/src/adherence.ts (#11643):
//   1. Strictly sequential ctx.trx execution (maxInFlight === 1) across all speaker-guess and adherence paths
//   2. Case-insensitive UUID deduplication for dealIds, directPartyIds, calEventIds, and recorder comparisons
//   3. Deterministic clockNow(ctx) retention checks (including VN day boundary and invalid/omitted ctx.now fallback)
//   4. Zero FOR SHARE SQL, canonical lowercase advisory lock keys, lock ordering, post-lock TOCTOU checks, and under-lock vyReason enforcement
//   5. Unicode hygiene (stripUnsafeUnicode + NFC) and finite/safe numeric & date guards across both files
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
import { ADHERENCE_LINE_CHARS } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  ADHERENCE_START_LOCK_PREFIX,
  adherenceAgenda,
  adherenceFacts,
  adherenceStart,
  adherenceStartLockKey,
  adherenceStatus,
  assertAdherenceVyAllowed,
  collectAgendaItems,
  nonNegativeFinite as adherenceNonNegativeFinite,
  nonNegativeInt,
  oneLine,
  safeIsoTimestamp,
} from '../src/adherence.ts';
import {
  SPEAKER_GUESS_START_LOCK_PREFIX,
  dedupeCalendarTitles,
  fetchDealPartyIds,
  speakerGuessFacts,
  speakerGuessStart,
  speakerGuessStartLockKey,
  speakerGuessStatus,
  truncateCodePointSafe,
} from '../src/speaker-guess.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_LOWER = '00000000-0000-7000-8000-0000000000aa';
const ORG_UPPER = ORG_LOWER.toUpperCase();
const RECORDER_LOWER = '00000000-0000-7000-8000-0000000001ab';
const RECORDER_UPPER = RECORDER_LOWER.toUpperCase();
const OTHER_USER = '00000000-0000-7000-8000-0000000002cd';
const MEETING_LOWER = '10000000-0000-4000-8000-0000000000a1';
const MEETING_UPPER = MEETING_LOWER.toUpperCase();
const PREV_MEETING_ID = '10000000-0000-4000-8000-0000000000a2';
const SERIES_ID = '20000000-0000-4000-8000-0000000000b1';
const PARTY_1 = '30000000-0000-4000-8000-0000000000c1';
const PARTY_2 = '30000000-0000-4000-8000-0000000000c2';
const DEAL_1 = '40000000-0000-4000-8000-0000000000d1';
const DEAL_2 = '40000000-0000-4000-8000-0000000000d2';
const CAL_1 = '50000000-0000-4000-8000-0000000000e1';
const CAL_2 = '50000000-0000-4000-8000-0000000000e2';
const RUN_ID = '60000000-0000-4000-8000-0000000000f1';

// 2026-12-20T16:30:00Z is 2026-12-20 23:30+07:00 in Vietnam.
const VN_DEC_20 = new Date('2026-12-20T16:30:00.000Z');
// 2026-12-20T17:30:00Z is 2026-12-21 00:30+07:00 in Vietnam.
const VN_DEC_21 = new Date('2026-12-20T17:30:00.000Z');

interface MeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
  title?: string;
  language?: string;
  series_id?: string | null;
  at?: Date;
}

interface MockState {
  // Sequence of meeting rows returned on successive reads of ludy_meetings.meeting (openMeeting, then post-lock re-read or meta).
  meetingReads?: Array<MeetingRow | null>;
  seriesRow?: { series_id: string | null; at: Date } | null;
  previousMeeting?: { id: string; title: string; at: Date } | null;
  openItemTitles?: string[];
  draftAgg?: { draft_count: string; draft_bytes: string };
  draftSpeakerLabels?: string[];
  draftSegments?: Array<{ start_seconds: string; end_seconds: string; speaker_label: string; text: string }>;
  adherenceCount?: { n: string; bytes: string };
  adherenceTranscript?: Array<{ start_seconds: string; text: string }>;
  hasAnyTranscript?: boolean;
  meetingLinks?: Array<{ party_id: string | null; deal_id: string | null; calendar_event_id: string | null }>;
  parties?: Array<{ id: string; name: string }>;
  calendarEvents?: Array<{ title: string }>;
  calendarAgendas?: Array<{ title: string }>;
  memberProfiles?: Array<{ user_id: string; display_name: string | null }>;
  vyAllowed?: boolean;
  vyStopped?: boolean;
  vyBudgetSpent?: boolean;
  transcribingLive?: boolean;
  dealResponses?: Record<string, { partyId?: string | null } | Error>;
  crmMeetingFactsError?: Error;
  crmContacts?: Array<{ partyId: string; contactName: string }>;
  onLock?: (key: string) => void;
}

function defaultMeetingRow(over: Partial<MeetingRow> = {}): MeetingRow {
  return {
    id: MEETING_LOWER,
    recorder_user_id: RECORDER_LOWER,
    text_day: '2026-12-21',
    title: 'Hop chot du an',
    language: 'vi',
    ...over,
  };
}

function createHarness(
  state: MockState = {},
  opts: {
    orgId?: string;
    userId?: string;
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const queryCalls: Array<{ name: string; input: unknown }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let meetingReadIdx = 0;

  const trackInFlight = async <T>(fn: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      await Promise.resolve();
      await Promise.resolve();
      return await fn();
    } finally {
      inFlight -= 1;
    }
  };

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> =>
      trackInFlight(async () => {
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ').trim();

        if (normalized.includes('pg_advisory_xact_lock')) {
          const key = String(compiled.parameters[0] ?? '');
          events.push(`lock:${key}`);
          state.onLock?.(key);
          return { rows: [] as R[] };
        }

        if (normalized.includes('ludy_kernel.ctx_vy_use()')) {
          events.push('vy:ctx_vy_use');
          return { rows: [{ ok: state.vyAllowed ?? true }] as R[] };
        }

        if (normalized.includes('global_kill_switch_on')) {
          events.push('vy:kill_switch');
          return { rows: [{ stopped: state.vyStopped ?? false }] as R[] };
        }

        if (normalized.includes('ai_budget_exhausted')) {
          events.push('vy:budget');
          return { rows: [{ spent: state.vyBudgetSpent ?? false }] as R[] };
        }

        if (normalized.includes('ludy_kernel.member_profiles')) {
          events.push('select:member_profiles');
          return {
            rows: (state.memberProfiles ?? [{ user_id: RECORDER_LOWER, display_name: 'Lan' }]) as R[],
          };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.meeting_reader')) {
          events.push('select:meeting_reader');
          return { rows: [] as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.meeting_link')) {
          events.push('select:meeting_link');
          return { rows: (state.meetingLinks ?? []) as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_kernel.party')) {
          events.push('select:party');
          return { rows: (state.parties ?? []) as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_kernel.calendar_event')) {
          events.push('select:calendar_event');
          return { rows: (state.calendarEvents ?? []) as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.calendar_agenda')) {
          events.push('select:calendar_agenda');
          return { rows: (state.calendarAgendas ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.action_item')) {
          events.push('select:action_item');
          const titles = state.openItemTitles ?? [];
          return {
            rows: titles.map((title, idx) => ({
              meeting_id: PREV_MEETING_ID,
              id: `70000000-0000-4000-8000-00000000000${idx + 1}`,
              title,
              who_drafted: 'Lan',
              who_parsed: null,
              when_drafted: 'thu sau',
              when_parsed: null,
              status: 'suggested',
              task_id: null,
              task_status: null,
              task_due: null,
              seat_title: null,
              seat_holder: null,
              rn: idx + 1,
            })) as R[],
          };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.meeting')) {
          if (normalized.includes('series_id') && normalized.includes('coalesce(started_at, created_at)') && !normalized.includes('text_retention_date')) {
            events.push('select:meeting:series');
            if (state.seriesRow === null) return { rows: [] as R[] };
            return { rows: [state.seriesRow ?? { series_id: null, at: VN_DEC_20 }] as R[] };
          }
          if (normalized.includes('series_id =') && normalized.includes('text_retention_date')) {
            events.push('select:meeting:previous');
            return { rows: (state.previousMeeting ? [state.previousMeeting] : []) as R[] };
          }
          if (normalized.includes('select title, language from ludy_meetings.meeting')) {
            events.push('select:meeting:meta');
            const fallback = defaultMeetingRow();
            const row = state.meetingReads ? (state.meetingReads[meetingReadIdx] ?? null) : fallback;
            if (state.meetingReads && meetingReadIdx < state.meetingReads.length) meetingReadIdx += 1;
            return { rows: (row ? [{ title: row.title ?? fallback.title, language: row.language ?? fallback.language }] : []) as R[] };
          }
          events.push('select:meeting');
          const reads = state.meetingReads ?? [defaultMeetingRow()];
          const row = reads[Math.min(meetingReadIdx, reads.length - 1)] ?? null;
          meetingReadIdx += 1;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (normalized.startsWith('update ludy_meetings.meeting')) {
          events.push('update:meeting');
          return { rows: [] as R[], numAffectedRows: 1n };
        }

        if (normalized.includes('from ludy_meetings.transcript_segment')) {
          if (normalized.includes('draft_count')) {
            events.push('select:transcript:draft_agg');
            return { rows: [state.draftAgg ?? { draft_count: '2', draft_bytes: '200' }] as R[] };
          }
          if (normalized.includes('select distinct speaker_label')) {
            events.push('select:transcript:distinct_labels');
            return {
              rows: (state.draftSpeakerLabels ?? ['Speaker 1', 'Lan']).map((speaker_label) => ({ speaker_label })) as R[],
            };
          }
          if (normalized.includes('select start_seconds, end_seconds, speaker_label, text')) {
            events.push('select:transcript:draft_segments');
            return {
              rows: (state.draftSegments ?? [
                { start_seconds: '0', end_seconds: '5', speaker_label: 'Speaker 1', text: 'Xin chao' },
              ]) as R[],
            };
          }
          if (normalized.includes('as n,') && normalized.includes('as bytes')) {
            events.push('select:transcript:adherence_count');
            return { rows: [state.adherenceCount ?? { n: '2', bytes: '120' }] as R[] };
          }
          if (normalized.includes('select start_seconds::text as start_seconds, text')) {
            events.push('select:transcript:adherence_lines');
            return {
              rows: (state.adherenceTranscript ?? [{ start_seconds: '10', text: 'Da chot gia' }]) as R[],
            };
          }
          if (normalized.includes('select id from ludy_meetings.transcript_segment')) {
            events.push('select:transcript:any');
            return { rows: (state.hasAnyTranscript ?? true ? [{ id: 'seg-1' }] : []) as R[] };
          }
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
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_LOWER,
    actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_LOWER, aal: 'aal1' as const },
    role: 'member' as const,
    trx,
    audit: (detail: Record<string, unknown>) => {
      events.push('audit');
      audits.push(detail);
    },
    query: async <O>(name: string, input: unknown): Promise<Lookup<O>> =>
      trackInFlight(async () => {
        events.push(`query:${name}`);
        queryCalls.push({ name, input });
        if (name === 'kernel.member_vy.run.live') {
          return { status: 'ok', value: { live: state.transcribingLive ?? false } as O };
        }
        if (name === 'crm.deal.get') {
          const { dealId } = input as { dealId: string };
          const entry = state.dealResponses?.[dealId] ?? state.dealResponses?.[dealId.toLowerCase()];
          if (entry instanceof Error) throw entry;
          return { status: 'ok', value: (entry ?? { partyId: null }) as O };
        }
        if (name === 'crm.contact.meeting_facts') {
          if (state.crmMeetingFactsError) throw state.crmMeetingFactsError;
          return { status: 'ok', value: { contacts: state.crmContacts ?? [] } as O };
        }
        return { status: 'ok', value: {} as O };
      }),
    run: async (name: string, input: unknown) =>
      trackInFlight(async () => {
        events.push(`run:${name}`);
        runCalls.push({ name, input });
        return { runId: RUN_ID };
      }),
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? VN_DEC_20;
  }

  return {
    queries,
    events,
    audits,
    runCalls,
    queryCalls,
    getMaxInFlight: () => maxInFlight,
    hasForShare: () => queries.some((q) => /\bfor\s+share\b/i.test(q.sql)),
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

describe('speaker-guess.ts hardening (#11643)', () => {
  it('fetchDealPartyIds runs sequentially (maxInFlight === 1), deduplicates dealIds and partyIds case-insensitively, and tolerates recoverable CRM errors', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const called: string[] = [];

    const ctx = {
      query: async <O>(name: string, input: unknown): Promise<Lookup<O>> => {
        expect(name).toBe('crm.deal.get');
        const { dealId } = input as { dealId: string };
        called.push(dealId);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        if (dealId.toLowerCase() === 'deal-2') throw new DomainError('DEAL_NOT_FOUND', 404, 'Missing');
        if (dealId.toLowerCase() === 'deal-3') return { status: 'ok', value: { partyId: PARTY_1.toUpperCase() } as O };
        return { status: 'ok', value: { partyId: PARTY_1 } as O };
      },
    };

    const res = await fetchDealPartyIds(ctx, ['DEAL-1', 'deal-1', 'deal-2', 'deal-3', 'deal-4']);
    expect(maxInFlight).toBe(1);
    expect(called).toEqual(['DEAL-1', 'deal-2', 'deal-3']);
    expect(res).toEqual([PARTY_1]);

    for (const code of ['FORBIDDEN', 'MODULE_OFF', 'NOT_FOUND', 'DEAL_NOT_FOUND'] as const) {
      const ok = await fetchDealPartyIds(
        {
          query: async () => {
            throw new DomainError(code, 403, code);
          },
        },
        ['deal-x'],
      );
      expect(ok).toEqual([]);
    }
  });

  it('speakerGuessStatus runs strictly sequentially (maxInFlight === 1), honors clockNow(ctx), and normalizes recorder UUID case', async () => {
    const h = createHarness(
      {
        meetingReads: [defaultMeetingRow({ recorder_user_id: RECORDER_UPPER, text_day: '2026-12-21' })],
      },
      { now: VN_DEC_20, userId: RECORDER_LOWER },
    );
    const status = await speakerGuessStatus.handler(h.queryCtx, { meetingId: MEETING_LOWER });
    expect(status.available).toBe(true);
    expect(h.getMaxInFlight()).toBe(1);
    expect(h.hasForShare()).toBe(false);

    // At VN_DEC_21 (2026-12-21 in Vietnam), text_day='2026-12-21' is expired -> 404 MEETING_NOT_FOUND.
    const expired = createHarness(
      { meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' })] },
      { now: VN_DEC_21 },
    );
    await expect(speakerGuessStatus.handler(expired.queryCtx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });

    // Invalid Date and omitted ctx.now both fall back cleanly instead of throwing RangeError.
    const invalidClock = createHarness(
      { meetingReads: [defaultMeetingRow({ text_day: '2999-12-31' })] },
      { now: new Date(Number.NaN) },
    );
    const fallbackStatus = await speakerGuessStatus.handler(invalidClock.queryCtx, { meetingId: MEETING_LOWER });
    expect(fallbackStatus.available).toBe(true);
    expect(invalidClock.getMaxInFlight()).toBe(1);

    const omittedClock = createHarness(
      { meetingReads: [defaultMeetingRow({ text_day: '2999-12-31' })] },
      { omitNow: true },
    );
    const omittedStatus = await speakerGuessStatus.handler(omittedClock.queryCtx, { meetingId: MEETING_LOWER });
    expect(omittedStatus.available).toBe(true);
    expect(omittedClock.getMaxInFlight()).toBe(1);
  });

  it('speakerGuessFacts runs strictly sequentially (maxInFlight === 1), deduplicates IDs case-insensitively, and applies stripUnsafeUnicode + NFC', async () => {
    const h = createHarness(
      {
        meetingReads: [
          defaultMeetingRow({ text_day: '2026-12-21' }),
          defaultMeetingRow({ title: '  \u202EHo\u0323p\u0000\u200B\u034F\u{E0041} Tua\u0302\u0300n\u202C  ', language: 'vi' }),
        ],
        meetingLinks: [
          { party_id: PARTY_1.toUpperCase(), deal_id: DEAL_1.toUpperCase(), calendar_event_id: CAL_1.toUpperCase() },
          { party_id: PARTY_1, deal_id: DEAL_1, calendar_event_id: CAL_1 },
          { party_id: null, deal_id: DEAL_2, calendar_event_id: CAL_2 },
        ],
        dealResponses: {
          [DEAL_1]: { partyId: PARTY_2.toUpperCase() },
          [DEAL_2]: new DomainError('DEAL_NOT_FOUND', 404, 'missing'),
        },
        parties: [
          { id: PARTY_1, name: 'Anh Minh' },
          { id: PARTY_2, name: 'Chi Hoa' },
        ],
        calendarEvents: [{ title: '\u202EHo\u0323p Quy\u0301 1\u200B' }, { title: 'HỌP QUÝ 1' }],
        calendarAgendas: [{ title: 'Ke\u0302\u0301 hoa\u0323ch\u0000 Q2\u{E0020}' }],
      },
      { now: VN_DEC_20 },
    );

    const facts = await speakerGuessFacts.handler(h.queryCtx, { meetingId: MEETING_LOWER });
    expect(h.getMaxInFlight()).toBe(1);
    expect(h.hasForShare()).toBe(false);
    expect(facts.meetingTitle).toBe('Họp Tuần');
    expect(facts.calendarContext).toBe('Họp Quý 1 / Kế hoạch Q2');

    // Deal lookup was deduplicated case-insensitively (DEAL_1 queried once, DEAL_2 once).
    const dealCalls = h.queryCalls.filter((c) => c.name === 'crm.deal.get').map((c) => (c.input as { dealId: string }).dealId.toLowerCase());
    expect(dealCalls).toEqual([DEAL_1, DEAL_2]);

    // Calendar event query deduplicated CAL_1 case-insensitively (only 2 IDs bound).
    const calQuery = h.queries.find((q) => q.sql.replaceAll('"', '').toLowerCase().includes('from ludy_kernel.calendar_event'));
    expect(calQuery?.parameters).toHaveLength(4); // orgId, CAL_1, CAL_2, limit
  });

  it('speakerGuessStart emits zero FOR SHARE, uses lowercase lock keys, and enforces post-lock delete, clockNow expiry, and recorder transfer', async () => {
    expect(speakerGuessStartLockKey(ORG_UPPER, MEETING_UPPER)).toBe(`${SPEAKER_GUESS_START_LOCK_PREFIX}:${ORG_LOWER}:${MEETING_LOWER}`);

    // 1. Happy path: media lock -> speaker-guess start lock, zero FOR SHARE, maxInFlight === 1.
    const ok = createHarness(
      {
        meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' }), defaultMeetingRow({ text_day: '2026-12-21' })],
      },
      { orgId: ORG_UPPER, now: VN_DEC_20 },
    );
    const started = await speakerGuessStart.handler(ok.ctx, { meetingId: MEETING_UPPER });
    expect(started).toEqual({ meetingId: MEETING_UPPER, runId: RUN_ID });
    expect(ok.hasForShare()).toBe(false);
    expect(ok.getMaxInFlight()).toBe(1);
    expect(ok.events.filter((e) => e.startsWith('lock:'))).toEqual([
      `lock:meetings.live:${ORG_UPPER}:${MEETING_LOWER}`,
      `lock:${SPEAKER_GUESS_START_LOCK_PREFIX}:${ORG_LOWER}:${MEETING_LOWER}`,
    ]);

    // 2. Concurrent delete caught after locks -> 404 MEETING_NOT_FOUND.
    const deleted = createHarness(
      { meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' }), null] },
      { now: VN_DEC_20 },
    );
    await expect(speakerGuessStart.handler(deleted.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(deleted.hasForShare()).toBe(false);
    expect(deleted.runCalls).toHaveLength(0);

    // 3. Concurrent retention expiry caught against vnDay(clockNow(ctx)) -> 404 MEETING_NOT_FOUND.
    const expired = createHarness(
      {
        meetingReads: [
          defaultMeetingRow({ text_day: '2026-12-21' }),
          defaultMeetingRow({ text_day: '2026-12-20' }),
        ],
      },
      { now: VN_DEC_20 },
    );
    await expect(speakerGuessStart.handler(expired.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expired.hasForShare()).toBe(false);

    // 4. Concurrent recorder transfer caught after locks -> 403 FORBIDDEN.
    const transferred = createHarness(
      {
        meetingReads: [
          defaultMeetingRow({ recorder_user_id: RECORDER_LOWER }),
          defaultMeetingRow({ recorder_user_id: OTHER_USER }),
        ],
      },
      { now: VN_DEC_20 },
    );
    await expect(speakerGuessStart.handler(transferred.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(transferred.hasForShare()).toBe(false);
    expect(transferred.runCalls).toHaveLength(0);
  });

  it('truncateCodePointSafe and dedupeCalendarTitles strip unsafe Unicode and normalize NFC', () => {
    expect(truncateCodePointSafe('\u202EHo\u0323p\u0000\u200B\u034F\u{E0041} \n\tmoi\u202C', 200)).toBe('Họp moi');
    expect(truncateCodePointSafe('abc', Number.POSITIVE_INFINITY)).toBe('');
    expect(truncateCodePointSafe('abc', Number.NEGATIVE_INFINITY)).toBe('');

    expect(
      dedupeCalendarTitles([
        '\u202EHo\u0323p\u200B Quy\u0301 1\u202C',
        'Họp Quý 1',
        'HỌP\u0000 QUÝ 1\u{E007F}',
        '\u200B\u034F\u202E',
        'To\u0302\u0309ng ke\u0302\u0301t',
      ]),
    ).toEqual(['Họp Quý 1', 'Tổng kết']);
  });
});

describe('adherence.ts hardening (#11643)', () => {
  it('oneLine, collectAgendaItems, nonNegativeFinite, nonNegativeInt, and safeIsoTimestamp enforce Unicode hygiene and finite/safe guards', () => {
    expect(oneLine('abc', Number.POSITIVE_INFINITY)).toBe('');
    expect(oneLine('abc', Number.NEGATIVE_INFINITY)).toBe('');
    expect(oneLine('\u202EHo\u0323p\u0000\u034F\u{E0041}  \t\n  tua\u0302\u0300n\u202C', ADHERENCE_LINE_CHARS)).toBe('Họp tuần');

    expect(collectAgendaItems(['Muc 1', 'Muc 2'], [], Number.POSITIVE_INFINITY)).toEqual({ agenda: [], omitted: 2 });
    expect(collectAgendaItems(['Muc 1'], [], Number.NaN)).toEqual({ agenda: [], omitted: 1 });
    expect(collectAgendaItems(['Muc 1'], [], -3)).toEqual({ agenda: [], omitted: 1 });

    expect(adherenceNonNegativeFinite('12.5')).toBe(12.5);
    expect(adherenceNonNegativeFinite('-5')).toBe(0);
    expect(adherenceNonNegativeFinite('NaN')).toBe(0);
    expect(adherenceNonNegativeFinite('Infinity')).toBe(0);
    expect(adherenceNonNegativeFinite('')).toBe(0);

    expect(nonNegativeInt('7')).toBe(7);
    expect(nonNegativeInt('7.9')).toBe(7);
    expect(nonNegativeInt('-2')).toBe(0);
    expect(nonNegativeInt('NaN')).toBe(0);
    expect(nonNegativeInt('Infinity')).toBe(0);

    expect(safeIsoTimestamp(new Date('2026-12-20T16:30:00.000Z'))).toBe('2026-12-20T16:30:00.000Z');
    expect(safeIsoTimestamp(new Date('invalid'))).toBe('');
    expect(safeIsoTimestamp('not-a-date')).toBe('');
    expect(safeIsoTimestamp(Number.NaN)).toBe('');
    expect(safeIsoTimestamp(null)).toBe('');
  });

  it('assertAdherenceVyAllowed maps every refusal code fail-closed with registered DomainError codes', () => {
    expect(() => assertAdherenceVyAllowed(null)).not.toThrow();
    const cases: ReadonlyArray<readonly ['off' | 'forbidden' | 'paused' | 'budget', string, number]> = [
      ['off', 'ADHERENCE_OFF', 422],
      ['forbidden', 'VY_NOT_ALLOWED', 403],
      ['paused', 'AI_BUDGET_EXHAUSTED', 422],
      ['budget', 'AI_BUDGET_EXHAUSTED', 422],
    ];
    for (const [reason, code, status] of cases) {
      let caught: unknown;
      try {
        assertAdherenceVyAllowed(reason);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code, status });
    }
  });

  it('adherenceAgenda and adherenceFacts work with AI off, honor clockNow(ctx), sanitize previous.title, guard invalid previous.at, and clamp non-finite counts/seconds', async () => {
    setSummaryEnabled(false);

    const h = createHarness(
      {
        meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' })],
        seriesRow: { series_id: SERIES_ID, at: VN_DEC_20 },
        previousMeeting: {
          id: PREV_MEETING_ID,
          title: `  \u202EHo\u0323p\u0000\u200B\u{E0041}  ${'a'.repeat(210)}\u202C `,
          at: new Date('invalid-date'),
        },
        openItemTitles: ['Chot gia'],
        adherenceCount: { n: 'NaN', bytes: 'Infinity' },
      },
      { now: VN_DEC_20 },
    );

    const agenda = await adherenceAgenda.handler(h.queryCtx, { meetingId: MEETING_LOWER });
    expect(h.getMaxInFlight()).toBe(1);
    expect(h.hasForShare()).toBe(false);
    expect(agenda.previous?.meetingId).toBe(PREV_MEETING_ID);
    expect(agenda.previous?.startedAt).toBe('');
    expect(agenda.previous?.title.startsWith('Họp a')).toBe(true);
    expect(agenda.previous?.title.length).toBeLessThanOrEqual(ADHERENCE_LINE_CHARS);
    expect(agenda.transcriptLines).toBe(0);
    expect(agenda.transcriptFits).toBe(false);
    expect(agenda.items).toEqual([{ text: 'Chot gia' }]);

    // Verify previousMeetingOf received VN_DEC_20 ('2026-12-20') rather than wall-clock date.
    const prevQuery = h.queries.find((q) => q.sql.replaceAll('"', '').toLowerCase().includes('series_id ='));
    expect(prevQuery?.parameters).toContain('2026-12-20');

    // Omitted ctx.now falls back cleanly on adherenceAgenda, and non-finite bytes fails closed even when n > 0.
    const omittedAgenda = await adherenceAgenda.handler(
      createHarness(
        {
          meetingReads: [defaultMeetingRow({ text_day: '2999-12-31' })],
          adherenceCount: { n: '2', bytes: 'Infinity' },
        },
        { omitNow: true },
      ).queryCtx,
      { meetingId: MEETING_LOWER },
    );
    expect(omittedAgenda.transcriptLines).toBe(2);
    expect(omittedAgenda.transcriptFits).toBe(false);

    // adherenceFacts clamps non-finite/negative start_seconds to 0 and keeps valid values.
    const hf = createHarness(
      {
        meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' })],
        adherenceTranscript: [
          { start_seconds: 'NaN', text: 'Dong 1' },
          { start_seconds: '-15', text: 'Dong 2' },
          { start_seconds: 'Infinity', text: 'Dong 3' },
          { start_seconds: '42.5', text: 'Dong 4' },
        ],
      },
      { now: VN_DEC_20 },
    );
    const facts = await adherenceFacts.handler(hf.queryCtx, { meetingId: MEETING_LOWER, typed: ['Chot gia'] });
    expect(facts.eligible).toBe(true);
    expect(facts.transcript.map((l) => l.startSeconds)).toEqual([0, 0, 0, 42.5]);
    expect(hf.getMaxInFlight()).toBe(1);

    // Expired at VN_DEC_21 across agenda, facts, and status.
    for (const run of [
      () => adherenceAgenda.handler(createHarness({ meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' })] }, { now: VN_DEC_21 }).queryCtx, { meetingId: MEETING_LOWER }),
      () => adherenceFacts.handler(createHarness({ meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' })] }, { now: VN_DEC_21 }).queryCtx, { meetingId: MEETING_LOWER, typed: ['Chot'] }),
      () => adherenceStatus.handler(createHarness({ meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' })] }, { now: VN_DEC_21 }).queryCtx, { meetingId: MEETING_LOWER }),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    }

    // adherenceStatus reflects AI off cleanly.
    const st = await adherenceStatus.handler(
      createHarness({ meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' })] }, { now: VN_DEC_20 }).queryCtx,
      { meetingId: MEETING_LOWER },
    );
    expect(st).toMatchObject({ enabled: false, reason: 'off' });
  });

  it('adherenceStart emits zero FOR SHARE, serializes with lockAdherenceStart after lockMeetingMedia, catches post-lock TOCTOU, and enforces vyReason under lock', async () => {
    expect(adherenceStartLockKey(ORG_UPPER, MEETING_UPPER)).toBe(`${ADHERENCE_START_LOCK_PREFIX}:${ORG_LOWER}:${MEETING_LOWER}`);

    // 1. Happy path: media lock -> adherence start lock, zero FOR SHARE, maxInFlight === 1.
    const ok = createHarness(
      {
        meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' }), defaultMeetingRow({ text_day: '2026-12-21' })],
      },
      { orgId: ORG_UPPER, now: VN_DEC_20 },
    );
    const res = await adherenceStart.handler(ok.ctx, { meetingId: MEETING_UPPER });
    expect(res).toEqual({ runId: RUN_ID });
    expect(ok.hasForShare()).toBe(false);
    expect(ok.getMaxInFlight()).toBe(1);
    expect(ok.events.filter((e) => e.startsWith('lock:'))).toEqual([
      `lock:meetings.live:${ORG_UPPER}:${MEETING_LOWER}`,
      `lock:${ADHERENCE_START_LOCK_PREFIX}:${ORG_LOWER}:${MEETING_LOWER}`,
    ]);
    expect(ok.audits).toEqual([{ meetingId: MEETING_UPPER, runId: RUN_ID }]);

    // 2. Concurrent delete after lock -> 404 MEETING_NOT_FOUND.
    const deleted = createHarness(
      { meetingReads: [defaultMeetingRow({ text_day: '2026-12-21' }), null] },
      { now: VN_DEC_20 },
    );
    await expect(adherenceStart.handler(deleted.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(deleted.hasForShare()).toBe(false);
    expect(deleted.runCalls).toHaveLength(0);

    // 3. Concurrent retention expiry after lock -> 404 MEETING_NOT_FOUND.
    const expired = createHarness(
      {
        meetingReads: [
          defaultMeetingRow({ text_day: '2026-12-21' }),
          defaultMeetingRow({ text_day: '2026-12-20' }),
        ],
      },
      { now: VN_DEC_20 },
    );
    await expect(adherenceStart.handler(expired.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expired.hasForShare()).toBe(false);

    // 4. Concurrent recorder transfer after lock -> 403 FORBIDDEN.
    const transferred = createHarness(
      {
        meetingReads: [
          defaultMeetingRow({ recorder_user_id: RECORDER_LOWER }),
          defaultMeetingRow({ recorder_user_id: OTHER_USER }),
        ],
      },
      { now: VN_DEC_20 },
    );
    await expect(adherenceStart.handler(transferred.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(transferred.hasForShare()).toBe(false);
    expect(transferred.runCalls).toHaveLength(0);

    // 5. vyReason enforced under lock: off -> ADHERENCE_OFF (422), forbidden -> VY_NOT_ALLOWED (403), paused/budget -> AI_BUDGET_EXHAUSTED (422).
    const disabledUnderLock = createHarness(
      {
        meetingReads: [defaultMeetingRow(), defaultMeetingRow()],
        onLock: (key) => {
          if (key.startsWith(ADHERENCE_START_LOCK_PREFIX)) setSummaryEnabled(false);
        },
      },
      { now: VN_DEC_20 },
    );
    await expect(adherenceStart.handler(disabledUnderLock.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'ADHERENCE_OFF',
      status: 422,
    });
    expect(disabledUnderLock.runCalls).toHaveLength(0);
    setSummaryEnabled(true);

    const forbidden = createHarness(
      { meetingReads: [defaultMeetingRow(), defaultMeetingRow()], vyAllowed: false },
      { now: VN_DEC_20 },
    );
    await expect(adherenceStart.handler(forbidden.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'VY_NOT_ALLOWED',
      status: 403,
    });
    expect(forbidden.runCalls).toHaveLength(0);

    const paused = createHarness(
      { meetingReads: [defaultMeetingRow(), defaultMeetingRow()], vyStopped: true },
      { now: VN_DEC_20 },
    );
    await expect(adherenceStart.handler(paused.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(paused.runCalls).toHaveLength(0);

    const budget = createHarness(
      { meetingReads: [defaultMeetingRow(), defaultMeetingRow()], vyBudgetSpent: true },
      { now: VN_DEC_20 },
    );
    await expect(adherenceStart.handler(budget.ctx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(budget.runCalls).toHaveLength(0);
  });
});
