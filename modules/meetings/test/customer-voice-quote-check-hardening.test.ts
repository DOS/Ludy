// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/customer-voice.ts and modules/meetings/src/quote-check.ts (#11589):
//   1. Shared clockNow(ctx) from ./transcript.ts (deterministic ctx.now + invalid Date(NaN) fallback) and safe held_at ISO formatting
//   2. Transaction-scoped advisory locks and post-lock TOCTOU re-checks in customerVoiceStart and quoteCheckStart
//   3. Consistent lowercase quoteId normalization across target, lock key, lookup, audit, and response
//   4. Unicode NFC / invisible / BiDi / variation-selector / combining-mark hygiene in customer-voice.ts and quote-check.ts clip()
//   5. Bounded JSONB decisions scan (500-entry cap) and strictly sequential ctx.trx execution with zero FOR SHARE/FOR UPDATE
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
  CUSTOMER_VOICE_FACTS_PER_MEETING_MAX,
  QUOTE_CHECK_CUT_MAX,
  QUOTE_CHECK_DECISIONS_MAX,
  QUOTE_CHECK_ITEMS_MAX,
  type Quote,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  CUSTOMER_VOICE_DECISIONS_SCAN_MAX,
  CUSTOMER_VOICE_FEATURE,
  CUSTOMER_VOICE_START_LOCK_PREFIX,
  asStrings,
  cleanCustomerVoiceText,
  customerVoiceFacts,
  customerVoiceStart,
  customerVoiceStartLockKey,
  safeCustomerVoiceIsoTimestamp,
  summarySentences,
} from '../src/customer-voice.ts';
import {
  QUOTE_CHECK_DECISIONS_SCAN_MAX,
  QUOTE_CHECK_START_LOCK_PREFIX,
  clip,
  quoteCheckFacts,
  quoteCheckStart,
  quoteCheckStartLockKey,
  quoteCheckStatus,
} from '../src/quote-check.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID_LOWER = '00000000-0000-7000-8000-0000000000aa';
const ORG_ID_UPPER = ORG_ID_LOWER.toUpperCase();
const USER_ID_LOWER = '00000000-0000-7000-8000-0000000001ab';
const USER_ID_UPPER = USER_ID_LOWER.toUpperCase();
const QUOTE_ID_LOWER = '00000000-0000-4000-8000-0000000002cd';
const QUOTE_ID_UPPER = QUOTE_ID_LOWER.toUpperCase();
const DEAL_ID = '00000000-0000-4000-8000-0000000003de';
const PARTY_ID = '00000000-0000-4000-8000-0000000004ef';
const MEETING_ID_1 = '10000000-0000-4000-8000-000000000001';
const MEETING_ID_2 = '10000000-0000-4000-8000-000000000002';
const ITEM_ID_1 = '20000000-0000-4000-8000-000000000001';
const ITEM_ID_2 = '20000000-0000-4000-8000-000000000002';
const LINK_ID_1 = '30000000-0000-4000-8000-000000000001';
const TERM_ID_1 = '40000000-0000-4000-8000-000000000001';
const TERM_ID_2 = '40000000-0000-4000-8000-000000000002';
const RUN_ID = '90000000-0000-7000-8000-000000000001';

// 2026-12-20T16:30:00Z is 2026-12-20 23:30+07:00 in Vietnam.
const VN_DEC_20 = new Date('2026-12-20T16:30:00.000Z');
// 2026-12-20T17:30:00Z is 2026-12-21 00:30+07:00 in Vietnam.
const VN_DEC_21 = new Date('2026-12-20T17:30:00.000Z');

interface CustomerVoiceMeetingRow {
  id: string;
  title: string;
  summary: string;
  decisions: unknown;
  held_at: Date | string;
  held_at_raw: string;
}

interface QuoteCheckCandidateRow {
  id: string;
  language: string;
  held_on: string;
  held_at_raw: string;
}

interface QuoteCheckActionItemRow {
  meeting_id: string;
  id: string;
  title: string;
  who_drafted: string | null;
  when_drafted: string | null;
  sort_seconds: number;
  created_at_raw: string;
}

interface MockState {
  // customer-voice state
  cvMeetings?: CustomerVoiceMeetingRow[];
  trackerTerms?: Array<{ id: string; term: string }>;
  cvActionItems?: Array<{ meeting_id: string; title: string }>;
  // quote-check state
  hasDealLink?: boolean;
  qcCandidates?: QuoteCheckCandidateRow[];
  qcResults?: Array<{ meeting_id: string; decisions: unknown }>;
  qcActionItems?: QuoteCheckActionItemRow[];
  qcOverflowPages?: QuoteCheckActionItemRow[][];
  qcOverflowCount?: number;
  quote?: Quote;
  autoDraft?: boolean;
  // shared Vy gate state
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  onAdvisoryLock?: (lockKey: string) => void;
}

function makeDraftQuote(over: Partial<Quote> = {}): Quote {
  return {
    id: QUOTE_ID_LOWER,
    dealId: DEAL_ID,
    dealTitle: 'Hop dong CRM',
    partyId: PARTY_ID,
    partyName: 'Cong ty Minh',
    number: null,
    revision: 1,
    revisesId: null,
    status: 'draft',
    expired: false,
    validUntil: '2026-12-31',
    subtotal: '10000000',
    vatAmount: '1000000',
    total: '11000000',
    lineCount: 1,
    sentAt: null,
    sentVia: null,
    firstViewedAt: null,
    version: 1,
    createdBy: USER_ID_LOWER,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
    notes: 'Giao trong 14 ngay',
    terms: 'Thanh toan 100%',
    buyer: null,
    lines: [
      {
        lineNo: 1,
        kind: 'item',
        description: 'Goi CRM tieu chuan',
        unit: 'goi',
        quantity: '1',
        unitPrice: '10000000',
        discountPercent: '0',
        vatRate: '10%',
        amount: '10000000',
        vatAmount: '1000000',
        stockItemId: null,
      },
    ],
    links: [],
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
  const lockKeys: string[] = [];
  const queryCalls: Array<{ name: string; input: unknown }> = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let cvPageReturned = false;
  let qcPageReturned = false;
  let qcOverflowPageIdx = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        // Yield a microtask so any accidental Promise.all on the single trx surfaces as maxInFlight > 1.
        await Promise.resolve();
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ');

        if (normalized.includes('pg_advisory_xact_lock')) {
          const key = String(compiled.parameters[0] ?? '');
          lockKeys.push(key);
          events.push(`advisory_lock:${key}`);
          state.onAdvisoryLock?.(key);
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

        if (normalized.includes('from ludy_meetings.meeting as m') && normalized.includes('inner join ludy_meetings.meeting_result as r')) {
          events.push('cv_meetings');
          if (cvPageReturned) return { rows: [] as R[] };
          cvPageReturned = true;
          return { rows: (state.cvMeetings ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.tracker_term')) {
          events.push('tracker_terms');
          return { rows: (state.trackerTerms ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_link as l') && !normalized.includes('inner join ludy_meetings.meeting as m')) {
          events.push('qc_any_linked');
          const hasLink = state.hasDealLink ?? (state.qcCandidates?.length ?? 0) > 0;
          return { rows: (hasLink ? [{ id: LINK_ID_1 }] : []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_link as l') && normalized.includes('inner join ludy_meetings.meeting as m')) {
          events.push('qc_candidates');
          if (qcPageReturned) return { rows: [] as R[] };
          qcPageReturned = true;
          return { rows: (state.qcCandidates ?? []) as R[] };
        }

        if (normalized.includes('from ludy_meetings.meeting_result') && !normalized.includes('from ludy_meetings.meeting_link')) {
          events.push('qc_results');
          return { rows: (state.qcResults ?? []) as R[] };
        }

        if (normalized.includes('pg_catalog.count(*)::int as n')) {
          events.push('qc_action_item_count');
          return { rows: [{ n: state.qcOverflowCount ?? 0 }] as R[] };
        }

        if (normalized.includes('from ludy_meetings.action_item ai')) {
          if (normalized.includes('a.who_drafted')) {
            events.push('qc_action_items');
            return { rows: (state.qcActionItems ?? []) as R[] };
          }
          if (normalized.includes('ai.who_drafted')) {
            events.push('qc_action_items_overflow');
            const page = state.qcOverflowPages?.[qcOverflowPageIdx] ?? [];
            qcOverflowPageIdx += 1;
            return { rows: page as R[] };
          }
          events.push('cv_action_items');
          return { rows: (state.cvActionItems ?? []) as R[] };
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
    orgId: opts.orgId ?? ORG_ID_LOWER,
    actor: { type: 'user' as const, userId: opts.userId ?? USER_ID_LOWER, aal: 'aal1' as const },
    role: 'member' as const,
    trx,
    audit: (detail: Record<string, unknown>) => {
      events.push('audit');
      audits.push(detail);
    },
    query: async (name: string, input: unknown): Promise<Lookup<unknown>> => {
      events.push(`query:${name}`);
      queryCalls.push({ name, input });
      if (name === 'kernel.conversation.auto_draft') {
        return { status: 'ok', value: { autoDraft: state.autoDraft ?? true } };
      }
      if (name === 'crm.quote.get') {
        return { status: 'ok', value: state.quote ?? makeDraftQuote() };
      }
      return { status: 'not_installed', module: name.split('.')[0] ?? 'unknown' };
    },
    run: async (name: string, input: unknown) => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      return { runId: RUN_ID };
    },
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? VN_DEC_20;
  }

  return {
    queries,
    events,
    lockKeys,
    queryCalls,
    runCalls,
    audits,
    getMaxInFlight: () => maxInFlight,
    ctx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

function assertNoRowLockingSql(queries: readonly CompiledQuery[]): void {
  for (const q of queries) {
    const lower = q.sql.toLowerCase();
    expect(lower).not.toContain('for share');
    expect(lower).not.toContain('for update');
  }
}

beforeEach(() => {
  setSummaryEnabled(true);
});

afterEach(() => {
  setSummaryEnabled(false);
});

describe('customer-voice.ts hardening (#11589)', () => {
  it('uses deterministic clockNow(ctx) for Vietnam 30-day window and falls back safely on invalid Date(NaN)', async () => {
    const hDec20 = createHarness({ cvMeetings: [] }, { now: VN_DEC_20 });
    await customerVoiceFacts.handler(hDec20.queryCtx, {});
    const dec20Params = hDec20.queries[0]?.parameters ?? [];
    // VN_DEC_20 is 2026-12-20 in Vietnam; 29 days earlier is 2026-11-21 00:00+07:00 = 2026-11-20T17:00:00.000Z.
    expect(dec20Params).toContain('2026-12-20');
    expect(dec20Params.some((p) => p instanceof Date && p.toISOString() === '2026-11-20T17:00:00.000Z')).toBe(true);

    const hDec21 = createHarness({ cvMeetings: [] }, { now: VN_DEC_21 });
    await customerVoiceFacts.handler(hDec21.queryCtx, {});
    const dec21Params = hDec21.queries[0]?.parameters ?? [];
    expect(dec21Params).toContain('2026-12-21');
    expect(dec21Params.some((p) => p instanceof Date && p.toISOString() === '2026-11-21T17:00:00.000Z')).toBe(true);

    // Invalid Date(NaN) and omitted ctx.now both fall back cleanly to real wall-clock Date instead of throwing.
    const hNaN = createHarness({ cvMeetings: [] }, { now: new Date(Number.NaN) });
    const resNaN = await customerVoiceFacts.handler(hNaN.queryCtx, {});
    expect(resNaN.empty).toBe(true);
    const hOmit = createHarness({ cvMeetings: [] }, { omitNow: true });
    const resOmit = await customerVoiceFacts.handler(hOmit.queryCtx, {});
    expect(resOmit.empty).toBe(true);
    expect(hNaN.getMaxInFlight()).toBe(1);
    assertNoRowLockingSql(hNaN.queries);
  });

  it('guards invalid/NaN/out-of-range held_at timestamps without throwing RangeError', async () => {
    expect(safeCustomerVoiceIsoTimestamp(new Date('2026-12-20T05:00:00.000Z'))).toBe('2026-12-20T05:00:00.000Z');
    expect(safeCustomerVoiceIsoTimestamp('2026-12-20T05:00:00Z')).toBe('2026-12-20T05:00:00.000Z');
    expect(safeCustomerVoiceIsoTimestamp(new Date(Number.NaN))).toBe('');
    expect(safeCustomerVoiceIsoTimestamp('not-a-valid-date')).toBe('');
    expect(safeCustomerVoiceIsoTimestamp(Number.NaN)).toBe('');
    expect(safeCustomerVoiceIsoTimestamp(null)).toBe('');
    expect(safeCustomerVoiceIsoTimestamp(new Date('9999-12-31T23:59:59.000Z'))).toBe('');

    const h = createHarness({
      cvMeetings: [
        {
          id: MEETING_ID_1,
          title: 'Hop khach A',
          summary: 'Khach hoi gia.',
          decisions: [],
          held_at: new Date(Number.NaN),
          held_at_raw: 'invalid',
        },
      ],
    });
    const facts = await customerVoiceFacts.handler(h.queryCtx, {});
    expect(facts.empty).toBe(false);
    expect(facts.meetings).toHaveLength(1);
    expect(facts.meetings[0]?.startedAt).toBe('');
  });

  it('sanitizes titles, summarySentences, decisions, action items, and tracker terms against BiDi, variation selectors, and invisible fillers', async () => {
    expect(cleanCustomerVoiceText('\u202e\u200bHop\u0007 \ud800e\ufe0f\u0301\u{e0001}\u{e0100}\u3164\u2800')).toBe('Hop é');
    expect(cleanCustomerVoiceText('\u200b\u202e\ufe0f\u{e0100}\u3164\u2800\u034f')).toBe('');

    // Invisible-only lines and invisible-prefixed headings must never burn CUSTOMER_VOICE_FACTS_PER_MEETING_MAX slots.
    const invisibleSummary = [
      '\u200b## Tom tat',
      '\u202e\u200b\ufeff',
      '- \ufe0f\u{e0100}\u3164',
      '\u2800\u115f',
      '- 1. Kha\u0301ch che\u0302 gia\u0301 cao\u202e',
    ].join('\n');
    expect(summarySentences(invisibleSummary)).toEqual(['Khách chê giá cao']);

    expect(
      asStrings([
        '\u200b\u202e',
        '\ufe0f\u{e0100}',
        '\u3164\u2800',
        123,
        'Gia\u0309m gia\u0301 5%\u202e',
      ]),
    ).toEqual(['Giảm giá 5%']);

    // Works 100% with AI off: facts and sanitized keyword tracker hits still run with zero Vy run calls.
    setSummaryEnabled(false);
    const invisibleFillerDecisions = Array.from({ length: CUSTOMER_VOICE_FACTS_PER_MEETING_MAX + 3 }, () => '\u200b\ufe0f\u3164');
    const h = createHarness({
      cvMeetings: [
        {
          id: MEETING_ID_1,
          title: '\u202eHo\u0323p kha\u0301ch A\u200b\ufe0f',
          summary: invisibleSummary,
          decisions: [...invisibleFillerDecisions, 'Gia\u0309m gia\u0301 cho kha\u0301ch\u202e'],
          held_at: '2026-12-19T04:00:00.000Z',
          held_at_raw: '2026-12-19 04:00:00+00',
        },
      ],
      trackerTerms: [
        { id: TERM_ID_1, term: '\u202egia\u0301\u200b\ufe0f' },
        { id: TERM_ID_2, term: '\u200b\ufe0f\u3164' },
      ],
      cvActionItems: [
        { meeting_id: MEETING_ID_1, title: '\u200b\u202e\ufe0f' },
        { meeting_id: MEETING_ID_1, title: 'Goi 0901\u200b234567' },
        { meeting_id: MEETING_ID_1, title: 'Gu\u031b\u0309i ba\u0301o gia\u0301 mo\u031b\u0301i\u202e' },
      ],
    });
    const facts = await customerVoiceFacts.handler(h.queryCtx, {});
    expect(facts.cut).toBe(false);
    expect(facts.meetings).toHaveLength(1);
    expect(facts.meetings[0]).toEqual({
      meetingId: MEETING_ID_1,
      title: 'Họp khách A',
      startedAt: '2026-12-19T04:00:00.000Z',
      facts: ['Giảm giá cho khách', 'Khách chê giá cao', 'Gửi báo giá mới'],
      hits: [{ term: 'giá', count: 3 }],
    });
    expect(h.runCalls).toHaveLength(0);
    expect(h.getMaxInFlight()).toBe(1);
    assertNoRowLockingSql(h.queries);
  });

  it('caps oversized JSONB decisions iteration at CUSTOMER_VOICE_DECISIONS_SCAN_MAX and marks cut', async () => {
    expect(CUSTOMER_VOICE_DECISIONS_SCAN_MAX).toBe(500);
    // 500 blank/invisible entries followed by 100 valid decisions beyond the 500-entry scan cap.
    const oversized = [
      ...Array.from({ length: CUSTOMER_VOICE_DECISIONS_SCAN_MAX }, () => '\u200b'),
      ...Array.from({ length: 100 }, (_, i) => `Quyet dinh vuot gioi han ${i + 1}`),
    ];
    expect(asStrings(oversized)).toEqual([]);

    const h = createHarness({
      cvMeetings: [
        {
          id: MEETING_ID_1,
          title: 'Hop nhieu quyet dinh',
          summary: 'Khach can giao som.',
          decisions: oversized,
          held_at: '2026-12-19T04:00:00.000Z',
          held_at_raw: '2026-12-19 04:00:00+00',
        },
      ],
    });
    const facts = await customerVoiceFacts.handler(h.queryCtx, {});
    expect(facts.cut).toBe(true);
    expect(facts.meetings[0]?.facts).toEqual(['Khach can giao som.']);
  });

  it('acquires per-(org, user) advisory lock in customerVoiceStart before starting Vy run and re-checks toggle post-lock', async () => {
    expect(customerVoiceStartLockKey(ORG_ID_UPPER, USER_ID_UPPER)).toBe(
      `${CUSTOMER_VOICE_START_LOCK_PREFIX}:${ORG_ID_LOWER}:${USER_ID_LOWER}`,
    );

    // Happy path: lock is acquired before kernel.member_vy.run.start with lowercased org/user key.
    const hOk = createHarness({}, { orgId: ORG_ID_UPPER, userId: USER_ID_UPPER });
    const started = await customerVoiceStart.handler(hOk.ctx, {});
    expect(started).toEqual({ runId: RUN_ID });
    expect(hOk.lockKeys).toEqual([`${CUSTOMER_VOICE_START_LOCK_PREFIX}:${ORG_ID_LOWER}:${USER_ID_LOWER}`]);
    const lockIdx = hOk.events.findIndex((e) => e.startsWith('advisory_lock:'));
    const runIdx = hOk.events.indexOf('run:kernel.member_vy.run.start');
    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(runIdx).toBeGreaterThan(lockIdx);
    expect(hOk.runCalls[0]?.input).toMatchObject({ feature: CUSTOMER_VOICE_FEATURE, subjectType: CUSTOMER_VOICE_FEATURE });
    expect(hOk.audits).toEqual([{ runId: RUN_ID }]);
    expect(hOk.getMaxInFlight()).toBe(1);
    assertNoRowLockingSql(hOk.queries);

    // Pre-lock off: fails fast without taking advisory lock.
    setSummaryEnabled(false);
    const hPreOff = createHarness();
    await expect(customerVoiceStart.handler(hPreOff.ctx, {})).rejects.toMatchObject({
      code: 'CUSTOMER_VOICE_OFF',
      status: 422,
    });
    expect(hPreOff.lockKeys).toHaveLength(0);
    expect(hPreOff.runCalls).toHaveLength(0);

    // Post-lock TOCTOU toggle: summary turned off while waiting on advisory lock -> refused before run.start.
    setSummaryEnabled(true);
    const hPostOff = createHarness({
      onAdvisoryLock: () => {
        setSummaryEnabled(false);
      },
    });
    await expect(customerVoiceStart.handler(hPostOff.ctx, {})).rejects.toMatchObject({
      code: 'CUSTOMER_VOICE_OFF',
      status: 422,
    });
    expect(hPostOff.lockKeys).toHaveLength(1);
    expect(hPostOff.runCalls).toHaveLength(0);
  });
});

describe('quote-check.ts hardening (#11589)', () => {
  it('uses shared clockNow(ctx) for Vietnam retention cutoff and falls back safely on invalid Date(NaN)', async () => {
    const baseState: MockState = {
      hasDealLink: true,
      qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
      qcResults: [{ meeting_id: MEETING_ID_1, decisions: ['Chot giam gia 10%.'] }],
    };

    const hDec20 = createHarness(baseState, { now: VN_DEC_20 });
    await quoteCheckStatus.handler(hDec20.queryCtx, { quoteId: QUOTE_ID_LOWER });
    const candQuery20 = hDec20.queries.find((q) => q.sql.includes('text_retention_date'));
    expect(candQuery20?.parameters).toContain('2026-12-20');

    const hDec21 = createHarness(baseState, { now: VN_DEC_21 });
    await quoteCheckStatus.handler(hDec21.queryCtx, { quoteId: QUOTE_ID_LOWER });
    const candQuery21 = hDec21.queries.find((q) => q.sql.includes('text_retention_date'));
    expect(candQuery21?.parameters).toContain('2026-12-21');

    // Invalid Date(NaN) falls back safely via transcript.ts clockNow instead of throwing from vnDay(new Date(NaN)).
    const hNaN = createHarness(baseState, { now: new Date(Number.NaN) });
    const statusNaN = await quoteCheckStatus.handler(hNaN.queryCtx, { quoteId: QUOTE_ID_LOWER });
    expect(statusNaN.enabled).toBe(true);
    expect(hNaN.getMaxInFlight()).toBe(1);
    assertNoRowLockingSql(hNaN.queries);
  });

  it('hardens clip() against lone surrogates, variation selectors, invisible fillers, tags, NFD, and combining-mark splits', () => {
    // Strips lone surrogates, controls, BiDi, tags, CGJ, variation selectors (BMP + supplement), and Hangul/Braille fillers.
    expect(clip('\u202e\ud800Chot\u0007 \u200bgia\ufe0f\u0301\u{e0001}\u{e0100}\u3164\u2800\u034f 10%\udc00', 100)).toBe('Chot giá 10%');
    // Invisible-only string collapses to empty string.
    expect(clip('\u200b\u202e\ufe0f\u{e0100}\u115f\u3164\u2800\u034f\u0007', 100)).toBe('');
    // Never splits a base character from its combining mark (\p{M}) at the truncation boundary.
    expect(clip('abcdq\u0308z', 5)).toBe('abcd');
    expect(clip('abcq\u0308\u0323z', 5)).toBe('abc');
    expect(clip(`x${'\u0301'.repeat(8)}`, 5)).toBe('');
    // Never splits surrogate pairs and keeps UTF-16 length <= max so Zod z.string().max(max) always passes.
    const clippedEmoji = clip('😀'.repeat(10), 5);
    expect(clippedEmoji).toBe('😀😀');
    expect(clippedEmoji.length).toBeLessThanOrEqual(5);
    expect(clip('abc', 0)).toBe('');
  });

  it('bounds oversized JSONB decisions scan at 500 entries, caps index <= 200, and accounts cut safely', async () => {
    expect(QUOTE_CHECK_DECISIONS_SCAN_MAX).toBe(500);

    // Case 1: 650 valid decisions -> scans at most 500, returns 30, reports cut = 620.
    const manyValid = Array.from({ length: 650 }, (_, i) => `Quyet dinh ${i + 1}`);
    const h1 = createHarness({
      hasDealLink: true,
      qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
      qcResults: [{ meeting_id: MEETING_ID_1, decisions: manyValid }],
    });
    const facts1 = await quoteCheckFacts.handler(h1.queryCtx, { quoteId: QUOTE_ID_LOWER });
    expect(facts1.meetings).toHaveLength(1);
    expect(facts1.meetings[0]?.decisions).toHaveLength(QUOTE_CHECK_DECISIONS_MAX);
    expect(facts1.cut).toBe(650 - QUOTE_CHECK_DECISIONS_MAX);

    // Case 2: 200 blank/invisible decisions followed by 5 valid decisions at index 201..205 plus 1 action item
    // -> never emits decision index > 200 (would fail Zod max(200)), counts all 5 in cut.
    const lateDecisions = [
      ...Array.from({ length: 200 }, () => '\u200b\ufe0f'),
      ...Array.from({ length: 5 }, (_, i) => `Quyet dinh muon ${i + 1}`),
    ];
    const h2 = createHarness({
      hasDealLink: true,
      qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
      qcResults: [{ meeting_id: MEETING_ID_1, decisions: lateDecisions }],
      qcActionItems: [
        {
          meeting_id: MEETING_ID_1,
          id: ITEM_ID_1,
          title: 'Giao hang trong 7 ngay',
          who_drafted: 'Lan\u202e',
          when_drafted: 'thu\u031b\u0301 Sa\u0301u\ufe0f',
          sort_seconds: 10,
          created_at_raw: '2026-12-19 04:00:00+00',
        },
        {
          meeting_id: MEETING_ID_1,
          id: ITEM_ID_2,
          title: '\u200b\ufe0f\u3164',
          who_drafted: null,
          when_drafted: null,
          sort_seconds: 20,
          created_at_raw: '2026-12-19 04:01:00+00',
        },
      ],
    });
    const facts2 = await quoteCheckFacts.handler(h2.queryCtx, { quoteId: QUOTE_ID_LOWER });
    expect(facts2.meetings[0]?.decisions).toEqual([]);
    expect(facts2.meetings[0]?.items).toEqual([
      { id: ITEM_ID_1, title: 'Giao hang trong 7 ngay', who: 'Lan', when: 'thứ Sáu' },
    ]);
    expect(facts2.cut).toBe(5);

    // Case 3: skipped meeting with readable decisions only past index 200 paired with a normal meeting still preserves cut.
    const h3 = createHarness({
      hasDealLink: true,
      qcCandidates: [
        { id: MEETING_ID_1, language: 'vi', held_on: '2026-12-20', held_at_raw: '2026-12-20 04:00:00+00' },
        { id: MEETING_ID_2, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' },
      ],
      qcResults: [
        { meeting_id: MEETING_ID_1, decisions: lateDecisions },
        { meeting_id: MEETING_ID_2, decisions: ['Chot bao gia hop le.'] },
      ],
    });
    const facts3 = await quoteCheckFacts.handler(h3.queryCtx, { quoteId: QUOTE_ID_LOWER });
    expect(facts3.meetings.map((m) => m.meetingId)).toEqual([MEETING_ID_2]);
    expect(facts3.cut).toBe(5);

    // Case 4: huge array (150,000 entries) clamps cut cleanly at QUOTE_CHECK_CUT_MAX without scanning past 500.
    const huge = Array.from({ length: 150_000 }, () => 'Quyet dinh lap');
    const h4 = createHarness({
      hasDealLink: true,
      qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
      qcResults: [{ meeting_id: MEETING_ID_1, decisions: huge }],
    });
    const facts4 = await quoteCheckFacts.handler(h4.queryCtx, { quoteId: QUOTE_ID_LOWER });
    expect(facts4.cut).toBe(QUOTE_CHECK_CUT_MAX);
  });

  it('counts uninspected rows past the 4,200-row page cap when guards hold surviving items below QUOTE_CHECK_ITEMS_MAX (#13353)', async () => {
    const makeRow = (n: number): QuoteCheckActionItemRow => {
      const id = `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      const isClean = n === 1 || n === 4200;
      return {
        meeting_id: MEETING_ID_1,
        id,
        title: isClean ? (n === 1 ? 'Giao hang dot mot' : 'Xac nhan nghiem thu') : `CANARY_OVERFLOW_CONTACT_${n} 0912345678`,
        who_drafted: 'Lan',
        when_drafted: 'tuan sau',
        sort_seconds: n,
        created_at_raw: '2026-12-19 04:00:00+00',
      };
    };

    // Initial LATERAL read returns 201 rows (200 kept + 1 sentinel triggering overflow pagination).
    const initialRows = Array.from({ length: 201 }, (_, idx) => makeRow(idx + 1));
    // 20 overflow pages of 200 rows cover rows 201..4200, setting hitPageCap = true with lastItem at row 4200.
    const overflowPages = Array.from({ length: 20 }, (_, page) =>
      Array.from({ length: 200 }, (_, offset) => makeRow(201 + page * 200 + offset)),
    );
    const lastId = `20000000-0000-4000-8000-${String(4200).padStart(12, '0')}`;

    // Subcase A: 2 surviving items (< QUOTE_CHECK_ITEMS_MAX), 0 decisions cut, 37 rows past row 4200.
    const hA = createHarness({
      hasDealLink: true,
      qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
      qcResults: [{ meeting_id: MEETING_ID_1, decisions: [] }],
      qcActionItems: initialRows,
      qcOverflowPages: overflowPages,
      qcOverflowCount: 37,
    });
    const factsA = await quoteCheckFacts.handler(hA.queryCtx, { quoteId: QUOTE_ID_LOWER });
    expect(factsA.meetings).toHaveLength(1);
    expect(factsA.meetings[0]?.items).toHaveLength(2);
    expect(factsA.meetings[0]?.items.length).toBeLessThan(QUOTE_CHECK_ITEMS_MAX);
    expect(factsA.meetings[0]?.items.map((i) => i.title)).toEqual(['Giao hang dot mot', 'Xac nhan nghiem thu']);
    expect(factsA.cut).toBe(37);
    expect(JSON.stringify(factsA)).not.toContain('CANARY_OVERFLOW_CONTACT_');
    expect(hA.events.filter((e) => e === 'qc_action_items_overflow')).toHaveLength(20);
    expect(hA.events.filter((e) => e === 'qc_action_item_count')).toHaveLength(1);
    const countQueryA = hA.queries.find((q) => q.sql.toLowerCase().includes('pg_catalog.count(*)::int'));
    expect(countQueryA?.parameters).toContain(ORG_ID_LOWER);
    expect(countQueryA?.parameters).toContain(MEETING_ID_1);
    expect(countQueryA?.parameters).toContain(4200);
    expect(countQueryA?.parameters).toContain(lastId);
    expect(countQueryA?.parameters[countQueryA.parameters.length - 1]).toBe(QUOTE_CHECK_CUT_MAX);
    expect(hA.getMaxInFlight()).toBe(1);
    assertNoRowLockingSql(hA.queries);

    // Subcase B: 2 surviving items (< QUOTE_CHECK_ITEMS_MAX) + 5 decisions cut -> LIMIT is QUOTE_CHECK_CUT_MAX - 5.
    const hB = createHarness({
      hasDealLink: true,
      qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
      qcResults: [{ meeting_id: MEETING_ID_1, decisions: Array.from({ length: QUOTE_CHECK_DECISIONS_MAX + 5 }, (_, i) => `Quyet dinh ${i + 1}`) }],
      qcActionItems: initialRows,
      qcOverflowPages: overflowPages,
      qcOverflowCount: 12,
    });
    const factsB = await quoteCheckFacts.handler(hB.queryCtx, { quoteId: QUOTE_ID_LOWER });
    expect(factsB.meetings[0]?.items.length).toBe(2);
    expect(factsB.cut).toBe(5 + 12);
    const countQueryB = hB.queries.find((q) => q.sql.toLowerCase().includes('pg_catalog.count(*)::int'));
    expect(countQueryB?.parameters[countQueryB.parameters.length - 1]).toBe(QUOTE_CHECK_CUT_MAX - 5);

    // Subcase C: meetingCut already at QUOTE_CHECK_CUT_MAX skips the bounded count query.
    const hC = createHarness({
      hasDealLink: true,
      qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
      qcResults: [{ meeting_id: MEETING_ID_1, decisions: Array.from({ length: QUOTE_CHECK_DECISIONS_SCAN_MAX + QUOTE_CHECK_CUT_MAX }, () => 'Quyet dinh lap') }],
      qcActionItems: initialRows,
      qcOverflowPages: overflowPages,
      qcOverflowCount: 99,
    });
    const factsC = await quoteCheckFacts.handler(hC.queryCtx, { quoteId: QUOTE_ID_LOWER });
    expect(factsC.cut).toBe(QUOTE_CHECK_CUT_MAX);
    expect(hC.events.filter((e) => e === 'qc_action_item_count')).toHaveLength(0);
  });

  it('normalizes quoteId to lowercase across target, lock key, lookup, audit, and response in status/facts/start', async () => {
    expect(quoteCheckStartLockKey(ORG_ID_UPPER, QUOTE_ID_UPPER)).toBe(
      `${QUOTE_CHECK_START_LOCK_PREFIX}:${ORG_ID_LOWER}:${QUOTE_ID_LOWER}`,
    );
    expect(quoteCheckStart.target?.({ quoteId: QUOTE_ID_UPPER })).toEqual({ type: 'crm.quote', id: QUOTE_ID_LOWER });
    expect(quoteCheckFacts.target?.({ quoteId: QUOTE_ID_UPPER })).toEqual({ type: 'crm.quote', id: QUOTE_ID_LOWER });

    const baseState: MockState = {
      hasDealLink: true,
      quote: makeDraftQuote({ id: QUOTE_ID_UPPER }),
      qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
      qcResults: [{ meeting_id: MEETING_ID_1, decisions: ['Chot giam gia 10%.'] }],
    };

    const hStart = createHarness(baseState, { orgId: ORG_ID_UPPER });
    const started = await quoteCheckStart.handler(hStart.ctx, { quoteId: QUOTE_ID_UPPER });
    expect(started).toEqual({ quoteId: QUOTE_ID_LOWER, runId: RUN_ID });
    expect(hStart.lockKeys).toEqual([`${QUOTE_CHECK_START_LOCK_PREFIX}:${ORG_ID_LOWER}:${QUOTE_ID_LOWER}`]);
    expect(hStart.queryCalls.find((c) => c.name === 'crm.quote.get')?.input).toEqual({ quoteId: QUOTE_ID_LOWER });
    expect(hStart.audits).toEqual([
      {
        quoteId: QUOTE_ID_LOWER,
        dealId: DEAL_ID,
        meetingIds: [MEETING_ID_1],
        runId: RUN_ID,
      },
    ]);
    expect(hStart.getMaxInFlight()).toBe(1);
    assertNoRowLockingSql(hStart.queries);

    const hStatus = createHarness(baseState);
    const status = await quoteCheckStatus.handler(hStatus.queryCtx, { quoteId: QUOTE_ID_UPPER });
    expect(status.quoteId).toBe(QUOTE_ID_LOWER);
    expect(hStatus.queryCalls.find((c) => c.name === 'crm.quote.get')?.input).toEqual({ quoteId: QUOTE_ID_LOWER });

    const hFacts = createHarness(baseState);
    const facts = await quoteCheckFacts.handler(hFacts.queryCtx, { quoteId: QUOTE_ID_UPPER });
    expect(facts.quoteId).toBe(QUOTE_ID_LOWER);
    expect(hFacts.queryCalls.find((c) => c.name === 'crm.quote.get')?.input).toEqual({ quoteId: QUOTE_ID_LOWER });
  });

  it('re-checks assertVyReady and autoDraft AFTER acquiring advisory lock in quoteCheckStart (TOCTOU guard)', async () => {
    const cases: Array<{
      name: string;
      mutateOnLock: (s: MockState) => void;
      expectedCode: string;
      expectedStatus: number;
    }> = [
      {
        name: 'kill switch engaged while waiting on lock',
        mutateOnLock: (s) => {
          s.killSwitch = true;
        },
        expectedCode: 'AI_BUDGET_EXHAUSTED',
        expectedStatus: 422,
      },
      {
        name: 'budget exhausted while waiting on lock',
        mutateOnLock: (s) => {
          s.budgetExhausted = true;
        },
        expectedCode: 'AI_BUDGET_EXHAUSTED',
        expectedStatus: 422,
      },
      {
        name: 'vy.use revoked while waiting on lock',
        mutateOnLock: (s) => {
          s.vyUse = false;
        },
        expectedCode: 'VY_NOT_ALLOWED',
        expectedStatus: 403,
      },
      {
        name: 'auto_draft turned off while waiting on lock',
        mutateOnLock: (s) => {
          s.autoDraft = false;
        },
        expectedCode: 'QUOTE_CHECK_AUTO_DRAFT_OFF',
        expectedStatus: 422,
      },
      {
        name: 'summary switch turned off while waiting on lock',
        mutateOnLock: () => {
          setSummaryEnabled(false);
        },
        expectedCode: 'SUMMARY_OFF',
        expectedStatus: 422,
      },
    ];

    for (const tc of cases) {
      setSummaryEnabled(true);
      const state: MockState = {
        hasDealLink: true,
        qcCandidates: [{ id: MEETING_ID_1, language: 'vi', held_on: '2026-12-19', held_at_raw: '2026-12-19 04:00:00+00' }],
        qcResults: [{ meeting_id: MEETING_ID_1, decisions: ['Chot giam gia 10%.'] }],
        vyUse: true,
        killSwitch: false,
        budgetExhausted: false,
        autoDraft: true,
        onAdvisoryLock: () => {
          tc.mutateOnLock(state);
        },
      };
      const h = createHarness(state);
      let caught: unknown = null;
      try {
        await quoteCheckStart.handler(h.ctx, { quoteId: QUOTE_ID_LOWER });
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught, tc.name).toBeInstanceOf(DomainError);
      expect(caught, tc.name).toMatchObject({ code: tc.expectedCode, status: tc.expectedStatus });
      // Lock was acquired, post-lock gate rejected before loading CRM quote or starting any Vy run.
      expect(h.lockKeys, tc.name).toHaveLength(1);
      expect(h.queryCalls.filter((c) => c.name === 'crm.quote.get'), tc.name).toHaveLength(0);
      expect(h.runCalls, tc.name).toHaveLength(0);
      expect(h.getMaxInFlight(), tc.name).toBe(1);
      assertNoRowLockingSql(h.queries);
    }

    // Pre-lock fail-fast: auto_draft already off skips advisory lock contention completely.
    setSummaryEnabled(true);
    const hPreOff = createHarness({ autoDraft: false });
    await expect(quoteCheckStart.handler(hPreOff.ctx, { quoteId: QUOTE_ID_LOWER })).rejects.toMatchObject({
      code: 'QUOTE_CHECK_AUTO_DRAFT_OFF',
      status: 422,
    });
    expect(hPreOff.lockKeys).toHaveLength(0);
    expect(hPreOff.runCalls).toHaveLength(0);
  });
});
