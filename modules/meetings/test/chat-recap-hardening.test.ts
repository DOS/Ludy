// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hardened meetings chat-recap handlers and helpers (#11130):
//   - recapRedacted catches NFD Vietnamese, zero-width/BiDi/format/control-padded, NFKC full-width, and lone-surrogate redaction marks
//   - readPublished bounds action_item queries with LIMIT and checks contact_in_title rows for redaction marks before filtering them out
//   - openChatRecapMeeting reads language and text_retention_date in a single unlocked query using clockNow(ctx), with zero N+1 or 500 NoResultError
//   - chatRecapStart serializes per (orgId, userId) via pg_catalog.pg_advisory_xact_lock before reading/checking vyReason/starting a run
//   - chatRecapStatus, chatRecapFacts, and chatRecapStart fail closed on unknown non-null vyReason; chatRecapFacts enforces vyReason and CHAT_RECAP_EMPTY
//   - recapSource scrubs invisible/BiDi/control chars and NFKC-normalizes before holdsContactDetail and emptiness checks without wasting cap slots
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
  CHAT_RECAP_DECISIONS_MAX,
  CHAT_RECAP_ITEMS_MAX,
  ITEMS_PER_MEETING_MAX,
  REDACTION_MARK_BY_KIND,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  CHAT_RECAP_ACTION_ITEMS_LIMIT,
  CHAT_RECAP_OVERFLOW_PAGES_MAX,
  CHAT_RECAP_START_LOCK_PREFIX,
  assertChatRecapVyAllowed,
  chatRecapCommands,
  chatRecapFacts,
  chatRecapQueries,
  chatRecapStart,
  chatRecapStartLockKey,
  chatRecapStatus,
  chatRecapVyAvailability,
  clockNow,
  openChatRecapMeeting,
  recapRedacted,
  recapSource,
  scrubRecapText,
} from '../src/chat-recap.ts';
import { dyBundleMeetingAdvisoryKey } from '../src/followup-erase.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const MEETING_ID = '00000000-0000-7000-8000-000000000101';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const READER_ID = '00000000-0000-7000-8000-000000000202';
const RUN_ID = '00000000-0000-7000-8000-000000000301';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  language: string;
  text_day: string | null;
}

interface MockResultRow {
  decisions: unknown;
}

interface MockActionItemRow {
  id: string;
  title: string;
  who_drafted: string;
  when_drafted: string;
  status: 'suggested' | 'accepted' | 'dismissed';
  contact_in_title: boolean;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  result: MockResultRow | null;
  actionItems: MockActionItemRow[];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  liveRun?: boolean;
  liveRunError?: boolean;
}

const makeItemId = (n: number): string => `0198a0b4-3c5d-7e6f-8a9b-${String(n).padStart(12, '0')}`;

const makeDbItem = (n: number, over: Partial<MockActionItemRow> = {}): MockActionItemRow => ({
  id: makeItemId(n),
  title: `Việc số ${n}`,
  who_drafted: 'Lan',
  when_drafted: 'thứ Sáu',
  status: 'suggested',
  contact_in_title: false,
  ...over,
});

const makeSourceItem = (n: number, over: Partial<{ title: string; who: string; when: string }> = {}) => ({
  id: makeItemId(n),
  title: `Việc ${n}`,
  who: 'An',
  when: 'thứ Sáu',
  ...over,
});

function createHarness(
  initial: MockDbState,
  opts: { userId?: string; orgId?: string; now?: Date; actorType?: 'user' | 'system' } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock_shared')) {
        events.push('meeting_shared_lock');
        return { rows: [{ pg_advisory_xact_lock_shared: '' }] as R[] };
      }

      if (lower.includes('pg_advisory_xact_lock')) {
        events.push('advisory_lock');
        return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        events.push('read_meeting');
        return { rows: (state.meeting ? [state.meeting] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_result"')) {
        events.push('read_result');
        return { rows: (state.result ? [state.result] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."action_item"')) {
        events.push('read_action_items');
        let rows = [...state.actionItems];
        const cursorMatch = lower.match(/"id"\s*>\s*\$(\d+)/);
        if (cursorMatch?.[1]) {
          const cursorParam = compiled.parameters[Number(cursorMatch[1]) - 1];
          if (typeof cursorParam === 'string') {
            rows = rows.filter((row) => row.id > cursorParam);
          }
        }
        if (lower.includes('order by "id"') && !lower.includes('transcript_seconds')) {
          rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        }
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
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

  const query = vi.fn(async (name: string, payload: unknown) => {
    events.push(`query:${name}`);
    if (name === 'kernel.member_vy.run.live') {
      if (state.liveRunError) {
        return { status: 'not_installed' as const, module: 'kernel' };
      }
      return { status: 'ok' as const, value: { live: state.liveRun ?? false }, payload };
    }
    return { status: 'not_installed' as const, module: 'unknown' };
  });
  const run = vi.fn(async (name: string, payload: unknown) => {
    events.push(`run:${name}`);
    return { runId: RUN_ID, name, payload };
  });
  const audit = vi.fn((detail: Record<string, unknown>) => {
    events.push('audit');
    return detail;
  });

  const actor =
    opts.actorType === 'system'
      ? { type: 'system' as const }
      : { type: 'user' as const, userId: opts.userId ?? READER_ID, aal: 'aal1' as const };

  const baseCtx = {
    orgId: opts.orgId ?? ORG_ID,
    actor,
    trx: db as unknown as Transaction<Database>,
    now: opts.now ?? new Date('2026-12-20T10:00:00.000Z'),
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
  language: 'vi',
  text_day: '2026-12-31',
  ...over,
});

const defaultResult = (over: Partial<MockResultRow> = {}): MockResultRow => ({
  decisions: ['Chốt kế hoạch giao hàng tháng 12.'],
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

describe('meetings chat-recap hardening (#11130)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('preserves exported command/query definitions, names, sensitive flags, and bounded action-item limit', () => {
    expect(chatRecapCommands.map((c) => c.name)).toEqual(['meetings.chat_recap.start']);
    expect(chatRecapQueries.map((q) => q.name)).toEqual(['meetings.chat_recap.status', 'meetings.chat_recap.facts']);
    expect(chatRecapStatus.sensitive).toBe(true);
    expect(chatRecapFacts.sensitive).toBe(true);
    expect(CHAT_RECAP_ACTION_ITEMS_LIMIT).toBe(ITEMS_PER_MEETING_MAX * 2);
  });

  describe('recapRedacted Unicode and invisible-character hardening', () => {
    it('catches every redaction mark in NFD Vietnamese decomposed form', () => {
      for (const mark of Object.values(REDACTION_MARK_BY_KIND)) {
        const nfd = mark.normalize('NFD');
        expect(recapRedacted([`Liên hệ ${nfd} để xác nhận.`]), mark).toBe(true);
      }
    });

    it('catches zero-width, BOM, BiDi, CGJ, variation-selector, and control-padded marks', () => {
      const evasions = [
        '[đ\u200bã ẩn: email]',
        '[đa\u200b\u0303 ẩn: email]', // ZWSP between base letter and combining mark in NFD
        '[đ\ufeffã ẩn: số điện thoại]', // U+FEFF BOM inside word
        '[đã\u202e ẩn:\u2066 CCCD\u2069]', // BiDi RLO/LRI/PDI
        '[đã\u034f ẩn: mã số\ufe0f thuế]', // CGJ + variation selector
        '[đ\u0000ã\u0007 ẩn: số tài khoản]', // C0 control chars
        '[đã\u00ad ẩn: email]', // soft hyphen
        '[đã\t\u00a0ẩn:  email]', // tab + NBSP + double space
        '［đã ẩn： email］', // NFKC full-width brackets and colon
        '[ĐÃ ẨN: EMAIL]', // uppercase
        '\ud800[đã ẩn: email]\udc00', // lone surrogates around mark
      ];
      for (const text of evasions) {
        expect(recapRedacted([text]), JSON.stringify(text)).toBe(true);
      }
    });

    it('does not flag clean Vietnamese text or malformed surrogates without a mark', () => {
      expect(recapRedacted(['Chốt ngân sách chiến dịch tháng 12.', 'Giữ lịch giao hàng ngày 15.'])).toBe(false);
      expect(recapRedacted(['Bản ghi có ký tự lỗi \ud800 bình thường.'])).toBe(false);
      expect(recapRedacted([])).toBe(false);
    });
  });

  describe('recapSource invisible/BiDi/control scrubbing and NFKC contact filtering', () => {
    it('does not let blank or invisible-only decisions or item titles consume cap slots', () => {
      const blanks = [
        '   ',
        '\u200b\u200c\u200d',
        '\u202e\u202c\u2066\u2069',
        '\ufeff\u034f\u00ad',
        '\u0000\u0007\u001b',
        '\u3164\u2800\u115f',
        '\u00a0\u3000\t\n',
      ];
      const fillerDecisions = Array.from({ length: CHAT_RECAP_DECISIONS_MAX + 10 }, (_, i) => blanks[i % blanks.length] as string);
      const realDecisions = Array.from({ length: CHAT_RECAP_DECISIONS_MAX }, (_, i) => `Quyết định ${i + 1}.`);
      const fillerItems = Array.from({ length: CHAT_RECAP_ITEMS_MAX + 10 }, (_, i) =>
        makeSourceItem(i + 1, { title: blanks[i % blanks.length] as string }),
      );
      const realItems = Array.from({ length: CHAT_RECAP_ITEMS_MAX }, (_, i) => makeSourceItem(1000 + i + 1));

      const out = recapSource([...fillerDecisions, ...realDecisions], [...fillerItems, ...realItems]);
      expect(out.decisions).toHaveLength(CHAT_RECAP_DECISIONS_MAX);
      expect(out.decisions[0]).toBe('Quyết định 1.');
      expect(out.decisions[CHAT_RECAP_DECISIONS_MAX - 1]).toBe(`Quyết định ${CHAT_RECAP_DECISIONS_MAX}.`);
      expect(out.items).toHaveLength(CHAT_RECAP_ITEMS_MAX);
      expect(out.items[0]?.title).toBe('Việc 1001');
      expect(out.items[CHAT_RECAP_ITEMS_MAX - 1]?.title).toBe(`Việc ${1000 + CHAT_RECAP_ITEMS_MAX}`);
    });

    it('blocks NFKC full-width and invisible/BiDi/control-obfuscated contact details in decisions and item fields', () => {
      const decisions = [
        'Gọi ０９０１２３４５６７ để chốt.', // NFKC full-width phone
        'Gửi về an＠example．com ngay.', // NFKC full-width email
        'Xem ｈｔｔｐｓ：／／example．com／bao-gia.', // NFKC full-width URL
        'Gọi 0901\u200b234\u202e567 trước thứ sáu.', // ZWSP + BiDi split phone
        'Gửi an\u0000@example.com để duyệt.', // NUL split email
        'Mở https://exam\u034fple.com/doc.', // CGJ split link
        'Chốt lịch\u202e giao hàng ngày 15.', // clean decision with BiDi stripped
      ];
      const items = [
        makeSourceItem(1, { title: 'Gọi ０９０１２３４５６７ cho khách' }),
        makeSourceItem(2, { who: 'An 0901\u200b234567' }),
        makeSourceItem(3, { when: 'xem ｈｔｔｐｓ：／／example．com' }),
        makeSourceItem(4, { who: 'an＠example．com' }),
        makeSourceItem(5, { title: 'Hoàn thiện\u200b báo cáo\u202e quý', who: 'Lan\u200b', when: '\u200b' }),
      ];

      const out = recapSource(decisions, items);
      expect(out.decisions).toEqual(['Chốt lịch giao hàng ngày 15.']);
      expect(out.items).toEqual([{ id: makeItemId(5), title: 'Hoàn thiện báo cáo quý', who: 'Lan', when: '' }]);
    });

    it('scrubRecapText strips unsafe characters while preserving clean Vietnamese strings', () => {
      expect(scrubRecapText('  Chốt\u200b ngân\u202e sách\u0000 tháng 12.  ')).toBe('Chốt ngân sách tháng 12.');
      expect(scrubRecapText('\ud800')).toBe('\ufffd');
    });
  });

  describe('bounded action-item scan and contact_in_title redaction coverage', () => {
    it('bounds action_item queries with LIMIT, does not pre-filter contact_in_title in SQL, and scans clean overflow rows cleanly', async () => {
      const manyItems = Array.from({ length: CHAT_RECAP_ACTION_ITEMS_LIMIT + 25 }, (_, i) => makeDbItem(i + 1));
      const h = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: manyItems,
      });

      const status = await chatRecapStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
      expect(status.ready).toBe(true);

      const actionQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"'));
      expect(actionQueries.length).toBeGreaterThanOrEqual(2);
      for (const q of actionQueries) {
        expect(q.sql.toLowerCase()).toContain('limit $');
        expect(q.sql.toLowerCase()).not.toContain('not pg_catalog.jsonb_exists');
        expect(q.parameters).toContain(CHAT_RECAP_ACTION_ITEMS_LIMIT + 1);
      }

      // Normal meeting (<= CHAT_RECAP_ACTION_ITEMS_LIMIT) executes exactly 1 action_item query (zero overflow scan)
      const hNormal = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: Array.from({ length: 10 }, (_, i) => makeDbItem(i + 1)),
      });
      expect((await chatRecapStatus.handler(hNormal.queryCtx, { meetingId: MEETING_ID })).ready).toBe(true);
      expect(hNormal.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"'))).toHaveLength(1);
    });

    it('catches redaction marks on overflow action items past CHAT_RECAP_ACTION_ITEMS_LIMIT and fails closed past the overflow page cap', async () => {
      const overflowRedactedItems = Array.from({ length: CHAT_RECAP_ACTION_ITEMS_LIMIT + 25 }, (_, i) =>
        i === CHAT_RECAP_ACTION_ITEMS_LIMIT + 20
          ? makeDbItem(i + 1, {
              title: `Gọi [đ\u200bã ẩn: số điện thoại]`.normalize('NFD'),
              contact_in_title: true,
            })
          : makeDbItem(i + 1),
      );

      const hStatus = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: overflowRedactedItems,
      });
      expect(await chatRecapStatus.handler(hStatus.queryCtx, { meetingId: MEETING_ID })).toMatchObject({
        ready: false,
        notReadyReason: 'redacted',
        lines: [],
        available: false,
      });

      const hFacts = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: overflowRedactedItems,
      });
      expect(await catchDomainError(() => chatRecapFacts.handler(hFacts.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'CHAT_RECAP_REDACTED',
        status: 422,
      });

      const hStart = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: overflowRedactedItems,
      });
      expect(await catchDomainError(() => chatRecapStart.handler(hStart.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'CHAT_RECAP_REDACTED',
        status: 422,
      });
      expect(hStart.run).not.toHaveBeenCalled();

      // Exceeding the bounded overflow page cap fails closed as redacted rather than skipping uninspected rows
      const extremeItems = Array.from(
        { length: CHAT_RECAP_ACTION_ITEMS_LIMIT * CHAT_RECAP_OVERFLOW_PAGES_MAX + 50 },
        (_, i) => makeDbItem(i + 1),
      );
      const hExtreme = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: extremeItems,
      });
      expect(await chatRecapStatus.handler(hExtreme.queryCtx, { meetingId: MEETING_ID })).toMatchObject({
        ready: false,
        notReadyReason: 'redacted',
      });
    });

    it('catches redaction marks inside contact_in_title items across status, facts, and start (no blind spot)', async () => {
      const redactedContactItems: MockActionItemRow[] = [
        makeDbItem(1, {
          title: `Gọi ${REDACTION_MARK_BY_KIND.phone.normalize('NFD')} cho khách`,
          contact_in_title: true,
        }),
        makeDbItem(2, {
          title: 'Gửi lịch giao hàng',
          contact_in_title: false,
        }),
      ];

      const hStatus = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: redactedContactItems,
      });
      const status = await chatRecapStatus.handler(hStatus.queryCtx, { meetingId: MEETING_ID });
      expect(status).toMatchObject({ ready: false, notReadyReason: 'redacted', lines: [], available: false });

      const hFacts = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: [
          makeDbItem(1, {
            title: 'Liên hệ khách',
            who_drafted: '[đ\u200bã ẩn: email]',
            contact_in_title: true,
          }),
        ],
      });
      const factsErr = await catchDomainError(() => chatRecapFacts.handler(hFacts.queryCtx, { meetingId: MEETING_ID }));
      expect(factsErr).toMatchObject({ code: 'CHAT_RECAP_REDACTED', status: 422 });

      const hStart = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: [
          makeDbItem(1, {
            title: 'Liên hệ khách',
            when_drafted: REDACTION_MARK_BY_KIND.national_id.normalize('NFD'),
            contact_in_title: true,
          }),
        ],
      });
      const startErr = await catchDomainError(() => chatRecapStart.handler(hStart.commandCtx, { meetingId: MEETING_ID }));
      expect(startErr).toMatchObject({ code: 'CHAT_RECAP_REDACTED', status: 422 });
      expect(hStart.run).not.toHaveBeenCalled();
    });

    it('still excludes clean contact_in_title items from recap status lines and facts', async () => {
      const h = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult({ decisions: [] }),
        actionItems: [
          makeDbItem(1, { title: 'Gọi khách ở số cũ', contact_in_title: true }),
          makeDbItem(2, { title: 'Chốt báo cáo tuần', contact_in_title: false }),
        ],
      });

      const status = await chatRecapStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
      expect(status.ready).toBe(true);
      expect(status.lines).toEqual(['• Chốt báo cáo tuần (Lan, thứ Sáu)']);

      const facts = await chatRecapFacts.handler(h.queryCtx, { meetingId: MEETING_ID });
      expect(facts.items).toHaveLength(1);
      expect(facts.items[0]?.title).toBe('Chốt báo cáo tuần');
    });

    it('excludes clean dismissed items from status and facts while still catching redaction marks on dismissed items (#10451)', async () => {
      const hClean = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult({ decisions: [] }),
        actionItems: [
          makeDbItem(1, { title: 'Việc đã bỏ qua', status: 'dismissed' }),
          makeDbItem(2, { title: 'Việc đang mở', status: 'suggested' }),
        ],
      });
      const status = await chatRecapStatus.handler(hClean.queryCtx, { meetingId: MEETING_ID });
      expect(status.ready).toBe(true);
      expect(status.lines).toEqual(['• Việc đang mở (Lan, thứ Sáu)']);
      const facts = await chatRecapFacts.handler(hClean.queryCtx, { meetingId: MEETING_ID });
      expect(facts.items.map((i) => i.title)).toEqual(['Việc đang mở']);

      const hRedacted = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: [
          makeDbItem(1, { title: 'Liên hệ [đ\u200bã ẩn: email]', status: 'dismissed' }),
          makeDbItem(2, { title: 'Việc đang mở', status: 'suggested' }),
        ],
      });
      expect(await chatRecapStatus.handler(hRedacted.queryCtx, { meetingId: MEETING_ID })).toMatchObject({
        ready: false,
        notReadyReason: 'redacted',
        lines: [],
        available: false,
      });
      expect(await catchDomainError(() => chatRecapFacts.handler(hRedacted.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'CHAT_RECAP_REDACTED',
        status: 422,
      });
      expect(await catchDomainError(() => chatRecapStart.handler(hRedacted.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'CHAT_RECAP_REDACTED',
        status: 422,
      });
      expect(hRedacted.run).not.toHaveBeenCalled();
    });
  });

  describe('single unlocked meeting read, clockNow(ctx), and no 500 NoResultError', () => {
    it('queries ludy_meetings.meeting exactly once (no N+1, no row lock) and reuses language', async () => {
      for (const [label, runHandler] of [
        ['status', (h: ReturnType<typeof createHarness>) => chatRecapStatus.handler(h.queryCtx, { meetingId: MEETING_ID })],
        ['facts', (h: ReturnType<typeof createHarness>) => chatRecapFacts.handler(h.queryCtx, { meetingId: MEETING_ID })],
        ['start', (h: ReturnType<typeof createHarness>) => chatRecapStart.handler(h.commandCtx, { meetingId: MEETING_ID })],
      ] as const) {
        const h = createHarness({
          meeting: defaultMeeting({ language: 'en' }),
          result: defaultResult(),
          actionItems: [makeDbItem(1)],
        });
        const res = await runHandler(h);
        const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
        expect(meetingQueries, label).toHaveLength(1);
        expect(meetingQueries[0]?.sql.toLowerCase(), label).not.toContain('for share');
        expect(meetingQueries[0]?.sql.toLowerCase(), label).not.toContain('for update');
        expect(meetingQueries[0]?.sql.toLowerCase(), label).not.toContain('for no key update');
        if (label === 'facts') {
          expect(res).toMatchObject({ language: 'en' });
        }
      }
    });

    it('maps missing or retention-expired meetings cleanly to 404 MEETING_NOT_FOUND using clockNow(ctx)', async () => {
      // Missing meeting -> 404 (never NoResultError)
      const missing = createHarness({ meeting: null, result: defaultResult(), actionItems: [] });
      const errMissing = await catchDomainError(() => openChatRecapMeeting(missing.queryCtx, MEETING_ID));
      expect(errMissing).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      // Vietnam day at 2026-12-20T18:00:00Z is 2026-12-21 (+07:00)
      const nowLateUtc = new Date('2026-12-20T18:00:00.000Z');
      const expired = createHarness(
        { meeting: defaultMeeting({ text_day: '2026-12-21' }), result: defaultResult(), actionItems: [] },
        { now: nowLateUtc },
      );
      const errExpired = await catchDomainError(() => chatRecapStatus.handler(expired.queryCtx, { meetingId: MEETING_ID }));
      expect(errExpired).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const active = createHarness(
        { meeting: defaultMeeting({ text_day: '2026-12-22' }), result: defaultResult(), actionItems: [] },
        { now: nowLateUtc },
      );
      const opened = await openChatRecapMeeting(active.queryCtx, MEETING_ID);
      expect(opened).toEqual({ id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi' });

      // Invalid ctx.now falls back safely to current clock without throwing RangeError
      const badClock = createHarness(
        { meeting: defaultMeeting({ text_day: null }), result: defaultResult(), actionItems: [] },
        { now: new Date(Number.NaN) },
      );
      expect(Number.isFinite(clockNow(badClock.queryCtx).getTime())).toBe(true);
      await expect(openChatRecapMeeting(badClock.queryCtx, MEETING_ID)).resolves.toMatchObject({ id: MEETING_ID });
    });
  });

  describe('advisory lock serialization and fail-closed vyReason gates', () => {
    it('chatRecapStartLockKey normalizes orgId and userId case with dedicated prefix', () => {
      expect(chatRecapStartLockKey('ORG-ABC', 'USER-XYZ')).toBe(`${CHAT_RECAP_START_LOCK_PREFIX}:org-abc:user-xyz`);
    });

    it('chatRecapStart acquires shared meeting lock then per-(org, user) lock before reading, checking vyReason/run.live, and starting the run (#10451)', async () => {
      const h = createHarness(
        {
          meeting: defaultMeeting(),
          result: defaultResult(),
          actionItems: [makeDbItem(1)],
        },
        { orgId: ORG_ID.toUpperCase(), userId: READER_ID.toUpperCase() },
      );

      const started = await chatRecapStart.handler(h.commandCtx, { meetingId: MEETING_ID });
      expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });

      const sharedLockQuery = h.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock_shared'));
      expect(sharedLockQuery).toBeDefined();
      expect(sharedLockQuery?.sql).toContain('pg_catalog.pg_advisory_xact_lock_shared');
      expect(sharedLockQuery?.sql).toContain('pg_catalog.hashtextextended');
      expect(sharedLockQuery?.parameters).toContain(dyBundleMeetingAdvisoryKey(ORG_ID, MEETING_ID));

      const lockQuery = h.queries.find(
        (q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock(') && !q.sql.toLowerCase().includes('pg_advisory_xact_lock_shared'),
      );
      expect(lockQuery).toBeDefined();
      expect(lockQuery?.sql).toContain('pg_catalog.pg_advisory_xact_lock');
      expect(lockQuery?.sql).toContain('pg_catalog.hashtextextended');
      expect(lockQuery?.parameters).toContain(chatRecapStartLockKey(ORG_ID, READER_ID));

      // Lock DAG: lockDyBundleMeeting('read') -> lockChatRecapStart(org, user) -> reads -> vyReason -> run.live -> run.start
      expect(h.events[0]).toBe('meeting_shared_lock');
      expect(h.events[1]).toBe('advisory_lock');
      expect(h.events.indexOf('advisory_lock')).toBeLessThan(h.events.indexOf('read_meeting'));
      expect(h.events.indexOf('read_meeting')).toBeLessThan(h.events.indexOf('read_result'));
      expect(h.events.indexOf('read_action_items')).toBeLessThan(h.events.indexOf('vy_use'));
      expect(h.events.indexOf('vy_budget')).toBeLessThan(h.events.indexOf('query:kernel.member_vy.run.live'));
      expect(h.events.indexOf('query:kernel.member_vy.run.live')).toBeLessThan(h.events.indexOf('run:kernel.member_vy.run.start'));
      expect(h.query).toHaveBeenCalledWith('kernel.member_vy.run.live', { feature: 'meetings.chat_recap' });

      // Audit contains IDs only, zero user text
      expect(h.audit).toHaveBeenCalledTimes(1);
      expect(h.audit).toHaveBeenCalledWith({ meetingId: MEETING_ID, runId: RUN_ID });
    });

    it('chatRecapStart throws 409 VY_RUN_BUSY when a chat-recap run is already live or run.live fails (#10451)', async () => {
      const hBusy = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: [makeDbItem(1)],
        liveRun: true,
      });
      expect(await catchDomainError(() => chatRecapStart.handler(hBusy.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'VY_RUN_BUSY',
        status: 409,
      });
      expect(hBusy.run).not.toHaveBeenCalled();

      const hErr = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: [makeDbItem(1)],
        liveRunError: true,
      });
      expect(await catchDomainError(() => chatRecapStart.handler(hErr.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'VY_RUN_BUSY',
        status: 409,
      });
      expect(hErr.run).not.toHaveBeenCalled();
    });

    it('chatRecapVyAvailability and assertChatRecapVyAllowed fail closed on unknown non-null vyReason values', () => {
      expect(chatRecapVyAvailability(null)).toEqual({ available: true, reason: null });
      expect(chatRecapVyAvailability('off')).toEqual({ available: false, reason: 'off' });
      expect(chatRecapVyAvailability('forbidden')).toEqual({ available: false, reason: 'forbidden' });
      expect(chatRecapVyAvailability('paused')).toEqual({ available: false, reason: 'paused' });
      expect(chatRecapVyAvailability('budget')).toEqual({ available: false, reason: 'budget' });

      for (const unknownReason of ['maintenance', 'rate_limited', '', 'unexpected_policy_block']) {
        expect(chatRecapVyAvailability(unknownReason)).toEqual({ available: false, reason: 'off' });

        let caught: unknown;
        try {
          assertChatRecapVyAllowed(unknownReason);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect(caught).toMatchObject({ code: 'CHAT_RECAP_OFF', status: 422 });
      }

      expect(() => assertChatRecapVyAllowed(null)).not.toThrow();
    });

    it('chatRecapFacts enforces vyReason fail-closed before reading minutes, and enforces CHAT_RECAP_EMPTY', async () => {
      // 1. AI off -> CHAT_RECAP_OFF (422) without reading meeting_result/action_item
      setSummaryEnabled(false);
      const hOff = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [makeDbItem(1)] });
      expect(await catchDomainError(() => chatRecapFacts.handler(hOff.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'CHAT_RECAP_OFF',
        status: 422,
      });
      expect(hOff.events).toEqual(['read_meeting']);
      setSummaryEnabled(true);

      // 2. vy.use denied -> VY_NOT_ALLOWED (403)
      const hForbidden = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [], vyUse: false });
      expect(await catchDomainError(() => chatRecapFacts.handler(hForbidden.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'VY_NOT_ALLOWED',
        status: 403,
      });

      // 3. kill switch -> AI_BUDGET_EXHAUSTED (422)
      const hPaused = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [], killSwitch: true });
      expect(await catchDomainError(() => chatRecapFacts.handler(hPaused.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });

      // 4. budget exhausted -> AI_BUDGET_EXHAUSTED (422)
      const hBudget = createHarness({ meeting: defaultMeeting(), result: defaultResult(), actionItems: [], budgetExhausted: true });
      expect(await catchDomainError(() => chatRecapFacts.handler(hBudget.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });

      // 5. empty after contact/invisible filtering -> CHAT_RECAP_EMPTY (422)
      const hEmpty = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult({ decisions: ['\u200b\u202e', 'Gọi ０９０１２３４５６７'] }),
        actionItems: [
          makeDbItem(1, { title: '\u200b\u0000' }),
          makeDbItem(2, { title: 'Gửi an＠example．com' }),
          makeDbItem(3, { title: 'Có liên hệ', contact_in_title: true }),
        ],
      });
      expect(await catchDomainError(() => chatRecapFacts.handler(hEmpty.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'CHAT_RECAP_EMPTY',
        status: 422,
      });
    });

    it('chatRecapStart refuses non-user actors before touching DB or locks, and blocks on every vyReason failure', async () => {
      const hSys = createHarness(
        { meeting: defaultMeeting(), result: defaultResult(), actionItems: [makeDbItem(1)] },
        { actorType: 'system' },
      );
      expect(await catchDomainError(() => chatRecapStart.handler(hSys.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      expect(hSys.queries).toHaveLength(0);
      expect(hSys.run).not.toHaveBeenCalled();

      const hBudget = createHarness({
        meeting: defaultMeeting(),
        result: defaultResult(),
        actionItems: [makeDbItem(1)],
        budgetExhausted: true,
      });
      expect(await catchDomainError(() => chatRecapStart.handler(hBudget.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });
      expect(hBudget.run).not.toHaveBeenCalled();
    });
  });
});
