// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/decisions.ts (#10700):
//   1. Fail-closed deal/project link lists on non-ok / non-not_installed cross-module statuses & malformed resolved.value payloads
//   2. Deterministic ctx.now retention clock across the Vietnam UTC+7 midnight boundary (list + ask_lines)
//   3. Unicode/control-char text sanitization in clean() and post-clean hasMore/capped pagination accuracy
//   4. Vietnamese NFD/NFC deduplication and invisible-token filtering in wordsOf()
//   5. Empty-keyword short-circuit in collectKeywordDecisionLines(), held_at/position guards in toDecisionRows(), and finite-safe comparators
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
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import {
  ASK_LINES_MAX,
  DECISIONS_OFFSET_MAX,
  DECISIONS_WORDS_MAX,
  DECISION_TEXT_MAX,
  type DecisionRegisterRow,
} from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import {
  balanceDecisionLines,
  clean,
  clockNow,
  collectKeywordDecisionLines,
  decisionAskLines,
  decisionRegisterList,
  decisionRegisterQueries,
  pickDecisionLines,
  toDecisionRows,
  wordsOf,
  type DecisionRow,
} from '../src/decisions.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const USER_ID = '00000000-0000-7000-8000-000000000101';
const MEETING_1 = '00000000-0000-7000-8000-000000000201';
const MEETING_2 = '00000000-0000-7000-8000-000000000202';
const DEAL_1 = '00000000-0000-7000-8000-000000000301';
const DEAL_2 = '00000000-0000-7000-8000-000000000302';
const PROJECT_1 = '00000000-0000-7000-8000-000000000401';
const PROJECT_2 = '00000000-0000-7000-8000-000000000402';

interface MockDbState {
  decisionRows?: DecisionRow[];
  decisionRowsBaseOffset?: number;
  recentRows?: DecisionRow[];
  seriesRows?: Array<{ series_id: string; title: string; meetings: number }>;
  rowSeriesRows?: Array<{ series_id: string; title: string; meetings: number }>;
  dealTargets?: string[];
  projectTargets?: string[];
}

type MockCrossModuleQuery = (name: string, input: unknown) => Promise<unknown>;

function createHarness(
  initial: MockDbState,
  opts: {
    now?: Date | undefined;
    omitNow?: boolean;
    query?: MockCrossModuleQuery;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const crossModuleCalls: Array<{ name: string; input: unknown }> = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('from ludy_meetings.meeting_link l') && lower.includes('deal_id')) {
        return { rows: (initial.dealTargets ?? []).map((target_id) => ({ target_id })) as R[] };
      }

      if (lower.includes('from ludy_meetings.meeting_link l') && lower.includes('project_id')) {
        return { rows: (initial.projectTargets ?? []).map((target_id) => ({ target_id })) as R[] };
      }

      if (lower.includes('with candidate_meetings as')) {
        return { rows: (initial.recentRows ?? initial.decisionRows ?? []) as R[] };
      }

      if (lower.includes('group by m.series_id') && lower.includes('= any (')) {
        return { rows: (initial.rowSeriesRows ?? []) as R[] };
      }

      if (lower.includes('group by m.series_id')) {
        return { rows: (initial.seriesRows ?? []) as R[] };
      }

      if (lower.includes('cross join lateral pg_catalog.jsonb_array_elements(r.decisions)')) {
        const allRows = initial.decisionRows ?? [];
        const params = compiled.parameters;
        const limitParam = params[params.length - 2];
        const offsetParam = params[params.length - 1];
        if (typeof limitParam === 'number' && typeof offsetParam === 'number') {
          const baseOffset = initial.decisionRowsBaseOffset ?? 0;
          const start = Math.max(0, offsetParam - baseOffset);
          return { rows: allRows.slice(start, start + limitParam) as R[] };
        }
        return { rows: allRows as R[] };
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

  const crossQuery = async (name: string, input: unknown): Promise<unknown> => {
    crossModuleCalls.push({ name, input });
    if (opts.query) return opts.query(name, input);
    return { status: 'not_installed', module: name.split('.')[0] ?? 'unknown' };
  };

  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    role: 'member' as const,
    trx: db as unknown as Transaction<Database>,
    query: crossQuery,
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-12-20T08:00:00.000Z');
  }

  return {
    queries,
    crossModuleCalls,
    ctx: baseCtx as unknown as QueryContext,
  };
}

const rawRow = (over: Partial<DecisionRow> = {}): DecisionRow => ({
  meeting_id: MEETING_1,
  title: 'Họp tuần',
  held_at: '2026-12-19T02:00:00.000Z',
  held_on: '2026-12-19',
  series_id: null,
  position: 1,
  text: 'Chốt giá bán mới',
  ...over,
});

const regRow = (over: Partial<DecisionRegisterRow> = {}): DecisionRegisterRow => ({
  meetingId: MEETING_1,
  meetingTitle: 'Họp tuần',
  heldAt: '2026-12-19T02:00:00.000Z',
  heldOn: '2026-12-19',
  seriesId: null,
  position: 1,
  text: 'Chốt giá bán mới',
  ...over,
});

describe('decisions pure helpers (#10700)', () => {
  it('exports both decision register queries', () => {
    expect(decisionRegisterQueries).toEqual([decisionRegisterList, decisionAskLines]);
  });

  it('clockNow honors valid ctx.now and falls back safely on missing, NaN, or out-of-range dates', () => {
    const fixed = new Date('2026-12-20T16:59:59.000Z');
    const h = createHarness({}, { now: fixed });
    expect(clockNow(h.ctx)).toBe(fixed);

    const hMissing = createHarness({}, { omitNow: true });
    const before = Date.now();
    const fallback = clockNow(hMissing.ctx);
    const after = Date.now();
    expect(fallback.getTime()).toBeGreaterThanOrEqual(before);
    expect(fallback.getTime()).toBeLessThanOrEqual(after);

    const hNaN = createHarness({}, { now: new Date(Number.NaN) });
    expect(Number.isFinite(clockNow(hNaN.ctx).getTime())).toBe(true);

    const hOverflow = createHarness({}, { now: new Date('9999-12-31T17:00:00.000Z') });
    expect(clockNow(hOverflow.ctx).getUTCFullYear()).toBeLessThan(9999);

    const hUnderflow = createHarness({}, { now: new Date(-62135596800001) });
    expect(clockNow(hUnderflow.ctx).getUTCFullYear()).toBeGreaterThan(2000);
  });

  it('clean strips Cc, Cf, U+2028/U+2029, and lone UTF-16 surrogates, normalizes Vietnamese NFC, and preserves valid emoji pairs', () => {
    expect(clean(null)).toBeNull();
    expect(clean(123)).toBeNull();
    expect(clean('')).toBeNull();
    expect(clean('   \t\n\r  ')).toBeNull();
    expect(clean('\u00A0\u3000\uFEFF\u200B\u200C\u200D\u202E\u2028\u2029\u0000\u0007\u0085\uD800 \uDC00')).toBeNull();
    expect(clean('\uD800')).toBeNull();
    expect(clean('\uDC00')).toBeNull();
    expect(clean('\uDC00\uD800')).toBeNull();

    // Vietnamese NFD -> NFC, even when an invisible format char sits between base char and combining mark.
    const nfd = 'Cho\u0302\u0301t gia\u0301\u200B ba\u0301n a\u200B\u0301';
    const cleaned = clean(nfd);
    expect(cleaned).toBe('Chốt giá bán á');
    expect(cleaned).toBe(cleaned?.normalize('NFC'));

    // Line/paragraph breaks separate words instead of concatenating them; controls/bidi are stripped without merging spaces.
    const mixed = '  Chốt\u2028giá\u202910%\ncho\u0085đại \u0007\u202E\uFEFFlý\u00A0mới  ';
    const mixedOut = clean(mixed);
    expect(mixedOut).toBe('Chốt giá 10% cho đại lý mới');
    expect(/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(mixedOut ?? '')).toBe(false);
    expect(clean('gi\u0007\u202E\uFEFFá')).toBe('giá');

    // Valid surrogate pair preserved while adjacent lone surrogates are stripped.
    expect(clean('\uD800Phát hành 🚀\uDC00')).toBe('Phát hành 🚀');

    // Truncation respects UTF-16 DECISION_TEXT_MAX (matching Zod z.string().max) without splitting surrogate pairs.
    const overLongEmoji = '🚀'.repeat(DECISION_TEXT_MAX);
    const cappedEmoji = clean(overLongEmoji);
    expect(cappedEmoji).not.toBeNull();
    expect((cappedEmoji ?? '').length).toBeLessThanOrEqual(DECISION_TEXT_MAX);
    expect(Array.from(cappedEmoji ?? '')).toHaveLength(Math.floor(DECISION_TEXT_MAX / 2));
  });

  it('wordsOf deduplicates Vietnamese NFD/NFC and case variants and ignores invisible-only tokens before slicing to DECISIONS_WORDS_MAX', () => {
    expect(wordsOf(undefined)).toEqual([]);
    expect(wordsOf('')).toEqual([]);
    expect(wordsOf('\u200B \uFEFF \u00A0 \u3000 \u0007 \uD800')).toEqual([]);

    // Decomposed vs precomposed Vietnamese consumes only 1 slot.
    expect(wordsOf('gia\u0301 giá GIÁ')).toEqual(['giá']);
    expect(wordsOf('gia\u200B\u0301 giá')).toEqual(['giá']);

    // Invisible tokens never consume keyword slots; all 8 real words are preserved.
    expect(wordsOf('\u200B \uFEFF \u0007 một hai ba bốn năm sáu bảy tám')).toEqual([
      'một',
      'hai',
      'ba',
      'bốn',
      'năm',
      'sáu',
      'bảy',
      'tám',
    ]);

    // NFD/NFC duplicates do not push out the 8th distinct keyword; 9th distinct word is dropped.
    const slots = wordsOf('gia\u0301 giá GIÁ hai ba bốn năm sáu bảy tám chín');
    expect(slots).toHaveLength(DECISIONS_WORDS_MAX);
    expect(slots).toEqual(['giá', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám']);

    // Splits cleanly on Unicode spaces and line/paragraph separators.
    expect(wordsOf('chốt\u00A0giá\u3000mới\u2028ngay\u2029hôm')).toEqual(['chốt', 'giá', 'mới', 'ngay', 'hôm']);
  });

  it('toDecisionRows drops invisible-only rows, corrupt held_at timestamps, and invalid positions without throwing', () => {
    const valid = rawRow({ position: '2', text: 'Gia\u0301 mo\u031b\u0301i\u200B' });
    const rows = toDecisionRows([
      rawRow({ text: '\u00A0\u200B\u3000\uFEFF' }),
      rawRow({ text: 'Ngày hỏng', held_at: 'not-a-date' }),
      rawRow({ text: 'Ngày rỗng', held_at: '' }),
      rawRow({ text: 'Ngày NaN', held_at: new Date(Number.NaN) }),
      rawRow({ text: 'Ngày tràn', held_at: '9999-12-31T17:00:00.000Z' }),
      rawRow({ text: 'Vị trí âm', position: -1 }),
      rawRow({ text: 'Vị trí 0', position: 0 }),
      rawRow({ text: 'Vị trí thập phân', position: 1.5 }),
      rawRow({ text: 'Vị trí NaN', position: Number.NaN }),
      rawRow({ text: 'Vị trí Inf', position: Number.POSITIVE_INFINITY }),
      rawRow({ text: 'Vị trí chữ', position: 'abc' }),
      valid,
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      meetingId: MEETING_1,
      meetingTitle: 'Họp tuần',
      heldAt: '2026-12-19T02:00:00.000Z',
      heldOn: '2026-12-19',
      seriesId: null,
      position: 2,
      text: 'Giá mới',
    });
  });

  it('collectKeywordDecisionLines short-circuits to [] without invoking fetchPass on empty or invisible-only keywords', async () => {
    const fetchPass = vi.fn(async () => [regRow()]);

    expect(await collectKeywordDecisionLines([], fetchPass)).toEqual([]);
    expect(await collectKeywordDecisionLines(['', '   ', '\u200B', '\u00A0\uFEFF', '\u0007\uD800'], fetchPass)).toEqual([]);
    expect(fetchPass).not.toHaveBeenCalled();

    // Deduplicates Vietnamese NFD/NFC variants before invoking passes.
    const seenQueries: string[] = [];
    const lines = await collectKeywordDecisionLines(['gia\u0301', 'giá', 'GIÁ', '\u200B'], async (q, limit) => {
      seenQueries.push(`${q}:${limit}`);
      return [regRow({ text: 'Chốt giá mới' })];
    });
    expect(seenQueries).toEqual([`giá:${ASK_LINES_MAX}`]);
    expect(lines).toHaveLength(1);

    // Single-character meaningful keyword (such as a figure "5") still executes one fallback pass.
    const singleQueries: string[] = [];
    await collectKeywordDecisionLines(['5'], async (q) => {
      singleQueries.push(q);
      return [];
    });
    expect(singleQueries).toEqual(['5']);
  });

  it('pickDecisionLines and balanceDecisionLines handle NaN and non-finite ranks or positions deterministically', () => {
    const a = regRow({ meetingId: MEETING_1, position: 1, text: 'nan-row' });
    const b = regRow({ meetingId: MEETING_1, position: 2, text: 'low-row' });
    const c = regRow({ meetingId: MEETING_1, position: 3, text: 'high-row' });
    const d = regRow({ meetingId: MEETING_1, position: 4, text: 'inf-row' });

    const picked = pickDecisionLines([a, b, c, d], ['row'], (text) => {
      if (text === 'nan-row') return Number.NaN;
      if (text === 'inf-row') return Number.POSITIVE_INFINITY;
      if (text === 'high-row') return 5;
      return 1;
    });
    // Finite ranks descending first (high-row, low-row), non-finite ranks placed safely after in input order.
    expect(picked.map((r) => r.text)).toEqual(['high-row', 'low-row', 'nan-row', 'inf-row']);

    const balanced = balanceDecisionLines([
      regRow({ meetingId: MEETING_1, position: Number.NaN, text: 'm1-nan' }),
      regRow({ meetingId: MEETING_1, position: 3, text: 'm1-3' }),
      regRow({ meetingId: MEETING_1, position: 1, text: 'm1-1' }),
      regRow({ meetingId: MEETING_2, position: Number.POSITIVE_INFINITY, text: 'm2-inf' }),
      regRow({ meetingId: MEETING_2, position: 2, text: 'm2-2' }),
    ]);
    expect(balanced.map((r) => r.text)).toEqual(['m1-1', 'm1-3', 'm1-nan', 'm2-2', 'm2-inf']);
  });
});

describe('decisionRegisterList & decisionAskLines hardening (#10700)', () => {
  it('clears deals and projects (zero leaked UUIDs) when cross-module title queries return forbidden, disabled, error, or malformed payloads', async () => {
    for (const badStatus of ['forbidden', 'disabled', 'error'] as const) {
      const h = createHarness(
        {
          decisionRows: [rawRow()],
          dealTargets: [DEAL_1, DEAL_2],
          projectTargets: [PROJECT_1, PROJECT_2],
        },
        {
          query: async (name) => {
            if (name === 'crm.deal.titles') return { status: badStatus };
            return { status: 'ok', value: [{ id: PROJECT_1, name: 'Dự án Hợp Lệ' }] };
          },
        },
      );
      const out = await decisionRegisterList.handler(h.ctx, {});
      expect(out.deals).toEqual([]);
      expect(out.dealOptions).toEqual([]);
      expect(out.projects).toEqual([PROJECT_1]);
      expect(out.projectOptions).toEqual([{ id: PROJECT_1, name: 'Dự án Hợp Lệ' }]);
    }

    for (const badStatus of ['forbidden', 'disabled', 'error'] as const) {
      const h = createHarness(
        {
          decisionRows: [rawRow()],
          dealTargets: [DEAL_1],
          projectTargets: [PROJECT_1, PROJECT_2],
        },
        {
          query: async (name) => {
            if (name === 'projects.project.titles') return { status: badStatus };
            return { status: 'ok', value: [{ id: DEAL_1, title: 'Gói A', partyName: 'Khách A' }] };
          },
        },
      );
      const out = await decisionRegisterList.handler(h.ctx, {});
      expect(out.projects).toEqual([]);
      expect(out.projectOptions).toEqual([]);
      expect(out.deals).toEqual([DEAL_1]);
      expect(out.dealOptions).toEqual([{ id: DEAL_1, name: 'Gói A (Khách A)' }]);
    }

    // Non-array resolved.value fails closed without leaking raw link UUIDs.
    const hNonArray = createHarness(
      {
        decisionRows: [rawRow()],
        dealTargets: [DEAL_1],
        projectTargets: [PROJECT_1],
      },
      {
        query: async () => ({ status: 'ok', value: { id: DEAL_1, title: 'bad-shape' } }),
      },
    );
    const nonArrayOut = await decisionRegisterList.handler(hNonArray.ctx, {});
    expect(nonArrayOut.deals).toEqual([]);
    expect(nonArrayOut.dealOptions).toEqual([]);
    expect(nonArrayOut.projects).toEqual([]);
    expect(nonArrayOut.projectOptions).toEqual([]);

    // Malformed array elements are skipped while valid entries are normalized and retained.
    const hMalformedEntries = createHarness(
      {
        decisionRows: [rawRow()],
        dealTargets: [DEAL_1, DEAL_2],
        projectTargets: [PROJECT_1, PROJECT_2],
      },
      {
        query: async (name) => {
          if (name === 'crm.deal.titles') {
            return {
              status: 'ok',
              value: [
                null,
                { id: 123, title: 'bad id' },
                { id: DEAL_1, title: '  \u200B\u00A0  ', partyName: 'Blank title' },
                { id: DEAL_2.toUpperCase(), title: 'Go\u0301i B\u200B', partyName: '  Co\u0302ng ty\u00A0X  ' },
              ],
            };
          }
          return {
            status: 'ok',
            value: [
              undefined,
              { id: PROJECT_1, name: '\uFEFF\u0007' },
              { id: PROJECT_2.toUpperCase(), name: 'Du\u031b\u0323 a\u0301n\u200B Y' },
            ],
          };
        },
      },
    );
    const malformedOut = await decisionRegisterList.handler(hMalformedEntries.ctx, {});
    expect(malformedOut.deals).toEqual([DEAL_2]);
    expect(malformedOut.dealOptions).toEqual([{ id: DEAL_2, name: 'Gói B (Công ty X)' }]);
    expect(malformedOut.projects).toEqual([PROJECT_2]);
    expect(malformedOut.projectOptions).toEqual([{ id: PROJECT_2, name: 'Dự án Y' }]);

    // MODULE_OFF DomainError also fails closed without crashing the register.
    const hModuleOff = createHarness(
      {
        decisionRows: [rawRow()],
        dealTargets: [DEAL_1],
        projectTargets: [PROJECT_1],
      },
      {
        query: async () => {
          throw new DomainError('MODULE_OFF', 403, 'Module disabled for org');
        },
      },
    );
    const moduleOffOut = await decisionRegisterList.handler(hModuleOff.ctx, {});
    expect(moduleOffOut.deals).toEqual([]);
    expect(moduleOffOut.projects).toEqual([]);
    expect(moduleOffOut.rows).toHaveLength(1);
  });

  it('preserves raw deal and project IDs only when the target module status is not_installed', async () => {
    const h = createHarness({
      decisionRows: [rawRow()],
      dealTargets: [DEAL_1],
      projectTargets: [PROJECT_1],
    });
    const out = await decisionRegisterList.handler(h.ctx, {});
    expect(out.deals).toEqual([DEAL_1]);
    expect(out.dealOptions).toEqual([]);
    expect(out.projects).toEqual([PROJECT_1]);
    expect(out.projectOptions).toEqual([]);
  });

  it('fails closed on filter-target authorization when cross-module lookup returns malformed value or MODULE_OFF', async () => {
    const hBadPayload = createHarness(
      { decisionRows: [rawRow()] },
      { query: async () => ({ status: 'ok', value: null }) },
    );
    const listBlocked = await decisionRegisterList.handler(hBadPayload.ctx, { dealId: DEAL_1 });
    expect(listBlocked.rows).toEqual([]);
    expect(listBlocked.hasMore).toBe(false);

    const hModuleOff = createHarness(
      { decisionRows: [rawRow()] },
      {
        query: async () => {
          throw new DomainError('MODULE_OFF', 403, 'Projects disabled');
        },
      },
    );
    const askBlocked = await decisionAskLines.handler(hModuleOff.ctx, { question: 'Có gì mới?', projectId: PROJECT_1 });
    expect(askBlocked.lines).toEqual([]);
  });

  it('uses deterministic ctx.now across the Vietnam UTC+7 midnight retention boundary in both list and ask_lines', async () => {
    // 2026-12-20T16:59:59Z = 2026-12-20 23:59:59 ICT -> retention day is 2026-12-20.
    const beforeMidnightVn = new Date('2026-12-20T16:59:59.000Z');
    // 2026-12-20T17:00:00Z = 2026-12-21 00:00:00 ICT -> retention day flips to 2026-12-21.
    const atMidnightVn = new Date('2026-12-20T17:00:00.000Z');

    const hListBefore = createHarness({ decisionRows: [rawRow()] }, { now: beforeMidnightVn });
    await decisionRegisterList.handler(hListBefore.ctx, {});
    expect(hListBefore.queries.length).toBeGreaterThan(0);
    expect(hListBefore.queries.every((q) => q.parameters.includes('2026-12-20'))).toBe(true);
    expect(hListBefore.queries.some((q) => q.parameters.includes('2026-12-21'))).toBe(false);

    const hListAfter = createHarness({ decisionRows: [rawRow()] }, { now: atMidnightVn });
    await decisionRegisterList.handler(hListAfter.ctx, {});
    expect(hListAfter.queries.every((q) => q.parameters.includes('2026-12-21'))).toBe(true);
    expect(hListAfter.queries.some((q) => q.parameters.includes('2026-12-20'))).toBe(false);

    const hAskBefore = createHarness({ recentRows: [rawRow()] }, { now: beforeMidnightVn });
    await decisionAskLines.handler(hAskBefore.ctx, { question: 'Có gì?' });
    expect(hAskBefore.queries.some((q) => q.parameters.includes('2026-12-20'))).toBe(true);
    expect(hAskBefore.queries.some((q) => q.parameters.includes('2026-12-21'))).toBe(false);

    const hAskAfter = createHarness({ recentRows: [rawRow()] }, { now: atMidnightVn });
    await decisionAskLines.handler(hAskAfter.ctx, { question: 'Có gì?' });
    expect(hAskAfter.queries.some((q) => q.parameters.includes('2026-12-21'))).toBe(true);
    expect(hAskAfter.queries.some((q) => q.parameters.includes('2026-12-20'))).toBe(false);

    // Neither query ever takes FOR SHARE locks on meeting rows.
    for (const q of [...hListBefore.queries, ...hAskBefore.queries]) {
      expect(q.sql.toLowerCase()).not.toContain('for share');
    }
  });

  it('computes hasMore and capped from post-clean rows so invisible-only or corrupt SQL rows never trigger false pagination', async () => {
    // limit = 2, SQL returns 3 rows (limit + 1), but row 3 is Unicode/invisible-only -> post-clean has 2 rows -> hasMore = false.
    const hFalseMore = createHarness({
      decisionRows: [
        rawRow({ position: 1, text: 'Cho\u0302\u0301t 1\u200B' }),
        rawRow({ position: 2, text: 'Cho\u0302\u0301t 2\u0007\uD800' }),
        rawRow({ position: 3, text: '\u00A0\u3000\uFEFF\u200B\u2028\u2029' }),
      ],
    });
    const page = await decisionRegisterList.handler(hFalseMore.ctx, { limit: 2, offset: 0 });
    expect(page.rows.map((r) => r.text)).toEqual(['Chốt 1', 'Chốt 2']);
    expect(page.hasMore).toBe(false);
    expect(page.capped).toBeUndefined();

    // At the offset cap, an extra invisible-only trailing row at EOF must not falsely set capped: true.
    const hFalseCap = createHarness({
      decisionRowsBaseOffset: DECISIONS_OFFSET_MAX,
      decisionRows: [
        rawRow({ position: 1, text: 'Quyết định cuối 1' }),
        rawRow({ position: 2, text: 'Quyết định cuối 2' }),
        rawRow({ position: 3, text: '\u200B\uFEFF' }),
      ],
    });
    const atCapClean = await decisionRegisterList.handler(hFalseCap.ctx, { limit: 2, offset: DECISIONS_OFFSET_MAX });
    expect(atCapClean.rows).toHaveLength(2);
    expect(atCapClean.hasMore).toBe(false);
    expect(atCapClean.capped).toBeUndefined();

    // When a dropped corrupt/invisible row is followed by a genuine later row, the bounded probe keeps hasMore = true so later pages are never hidden.
    const hDroppedThenMore = createHarness({
      decisionRows: [
        rawRow({ position: 1, text: 'Quyết định 1' }),
        rawRow({ position: 2, text: 'Quyết định 2' }),
        rawRow({ position: 3, held_at: 'not-a-date', text: 'Dòng lỗi ngày' }),
        rawRow({ position: 4, text: 'Quyết định 4 ở trang sau' }),
      ],
    });
    const withMoreAfterDrop = await decisionRegisterList.handler(hDroppedThenMore.ctx, { limit: 2, offset: 0 });
    expect(withMoreAfterDrop.rows.map((r) => r.text)).toEqual(['Quyết định 1', 'Quyết định 2']);
    expect(withMoreAfterDrop.hasMore).toBe(true);
    expect(withMoreAfterDrop.capped).toBeUndefined();

    // At the offset cap, a genuine 3rd valid row sets capped: true while keeping hasMore: false (with no probe needed).
    const hRealCap = createHarness({
      decisionRowsBaseOffset: DECISIONS_OFFSET_MAX,
      decisionRows: [
        rawRow({ position: 1, text: 'Quyết định 1' }),
        rawRow({ position: 2, text: 'Quyết định 2' }),
        rawRow({ position: 3, text: 'Quyết định 3' }),
      ],
    });
    const atCapReal = await decisionRegisterList.handler(hRealCap.ctx, { limit: 2, offset: DECISIONS_OFFSET_MAX });
    expect(atCapReal.rows.map((r) => r.text)).toEqual(['Quyết định 1', 'Quyết định 2']);
    expect(atCapReal.hasMore).toBe(false);
    expect(atCapReal.capped).toBe(true);

    // SQL query uses full Unicode Cc/Cf/White_Space blank pattern in 100% parity with JS clean() across U+0001..U+10FFFF.
    const mainSql = hFalseMore.queries[0]?.sql ?? '';
    expect(mainSql).not.toContain('^[[:space:]]*$');
    const boundPattern = hFalseMore.queries[0]?.parameters.find(
      (p): p is string => typeof p === 'string' && p.startsWith('^[') && p.endsWith(']*$'),
    );
    expect(boundPattern).toBeDefined();
    const blankRe = new RegExp(boundPattern ?? '', 'u');
    const jsBlankRe = /^[\p{Cc}\p{Cf}\p{White_Space}]*$/u;
    let mismatches = 0;
    for (let cp = 1; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (blankRe.test(ch) !== jsBlankRe.test(ch)) mismatches += 1;
    }
    expect(mismatches).toBe(0);
  });
});
