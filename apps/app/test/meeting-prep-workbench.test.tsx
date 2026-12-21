// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for Pre-Meeting Prep & Agenda Workbench (#9713):
// TodayAgenda & UpcomingAgenda quick-triage filters, live time-window badges, diacritic-insensitive
// upcoming search, and 1-click Copy Prep Brief across TodayAgenda, UpcomingPrepSummary, and BriefBody.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  briefLines,
  factsKeyOf,
  type AgendaEvent,
  type AgendaPrep,
  type AgendaPrepItem,
  type BriefAnswer,
  type BriefFacts,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  STARTING_SOON_WINDOW_MS,
  TODAY_AGENDA_FILTERS,
  UPCOMING_AGENDA_FILTERS,
  countTodayAgendaItems,
  countUpcomingAgendaItems,
  filterTodayAgendaItems,
  filterUpcomingAgendaEvents,
  formatBriefPrepPlainText,
  formatUpcomingPrepPlainText,
  getAgendaTimeStatus,
  isAgendaEventToday,
  isBriefAnswerFresh,
  matchesTodayAgendaFilter,
  matchesUpcomingAgendaFilter,
  matchesUpcomingAgendaSearch,
  vietnamDayForMs,
} from '../src/lib/meeting-prep-copy.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_LAN = '22222222-2222-4222-8222-222222222222';
const USER_NAM = '33333333-3333-4333-8333-333333333333';
const PREV_MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const PARTY_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e';
const DEAL_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5f';

const ORG_MEMBERS = [
  { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' },
  { userId: USER_NAM, displayName: null, email: 'nam@example.com' },
] as const;

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  rpcCalls: [] as string[],
  briefWriteResponse: null as BriefAnswer | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  state.client = qc;
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: () => {
              state.rpcCalls.push(path.join('.'));
              return new Promise(() => undefined);
            },
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async () => {
            const route = path.join('.');
            state.rpcCalls.push(route);
            if (route === 'meetings.brief.write' && state.briefWriteResponse !== null) {
              return state.briefWriteResponse;
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'], aiEnabled: false }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''),
          'data-params': JSON.stringify(params ?? {}),
          'data-search': JSON.stringify(search ?? {}),
          ...rest,
        },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { TodayAgenda, UpcomingAgenda } = await import('../src/components/meeting-agenda.tsx');
const { BriefBody, PrepCopyButton } = await import('../src/components/meeting-brief.tsx');

const makeEvent = (over: Partial<AgendaEvent> = {}): AgendaEvent => ({
  id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11',
  title: 'Họp với khách Á Châu',
  startsAt: '2026-12-18T02:00:00.000Z',
  endsAt: '2026-12-18T03:00:00.000Z',
  timeZone: 'Asia/Ho_Chi_Minh',
  joinUrl: 'https://meet.google.com/abc-defg-hij',
  invitees: 3,
  meetingId: null,
  ...over,
});

const makeBrief = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  previous: { meetingId: PREV_MEETING_ID, title: 'Giao ban tuần trước', startedAt: '2026-12-11T02:00:00.000Z' },
  decisions: ['Chốt giá gói kế toán 15.000.000 đồng'],
  items: [
    {
      id: 'i1',
      title: 'Gửi báo giá cập nhật',
      who: 'Lan',
      whoUserId: USER_LAN,
      assigneeSeat: null,
      when: 'thứ sáu',
      whenDate: '2026-12-19',
      assigned: true,
      taskStatus: 'in_progress',
      due: '2026-12-20T00:00:00.000Z',
    },
    {
      id: 'i2',
      title: 'Xác nhận lịch triển khai',
      who: '',
      whoUserId: null,
      assigneeSeat: 'Kế toán trưởng',
      when: '',
      whenDate: null,
      assigned: false,
      taskStatus: null,
      due: null,
    },
  ],
  customer: { partyId: PARTY_ID, name: 'Công ty Á Châu' },
  deals: [
    {
      id: DEAL_ID,
      title: 'Gói kế toán năm',
      stage: 'Báo giá',
      amount: '15000000',
      expectedClose: '2026-12-31',
    },
  ],
  supplier: null,
  receivable: null,
  sign: null,
  empty: false,
  ...over,
});

const EMPTY_BRIEF: BriefFacts = makeBrief({
  previous: null,
  decisions: [],
  items: [],
  customer: null,
  deals: [],
  supplier: null,
  receivable: null,
  sign: null,
  empty: true,
});

const makePrepItem = (over: Partial<AgendaPrepItem> = {}): AgendaPrepItem => ({
  agendaId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11',
  previousMeetingId: PREV_MEETING_ID,
  previousMeetingTitle: 'Giao ban tuần trước',
  previousMeetingDate: '2026-12-11T02:00:00.000Z',
  decisions: ['Chốt giá gói kế toán 15.000.000 đồng'],
  openActions: [
    { title: 'Gửi hợp đồng mẫu', dueDate: '2026-12-20' },
    { title: 'Xác nhận đầu mối kỹ thuật', dueDate: null },
  ],
  ...over,
});

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (input.type === '') input.type = 'search';
  setter?.call(input, value);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('meeting-prep-copy pure helpers (#9713)', () => {
  it('computes TodayAgenda filter predicates, live counts, and shallow-copy all fast path', () => {
    const items = [
      { event: makeEvent({ id: 'a1', meetingId: null }), brief: makeBrief() },
      { event: makeEvent({ id: 'a2', meetingId: 'm-1' }), brief: makeBrief() },
      { event: makeEvent({ id: 'a3', meetingId: null }), brief: EMPTY_BRIEF },
    ];

    expect(countTodayAgendaItems(items)).toEqual({
      all: 3,
      unrecorded: 2,
      recorded: 1,
      hasPrep: 2,
    });
    expect(matchesTodayAgendaFilter(items[0]!, 'unrecorded')).toBe(true);
    expect(matchesTodayAgendaFilter(items[1]!, 'recorded')).toBe(true);
    expect(matchesTodayAgendaFilter(items[2]!, 'hasPrep')).toBe(false);
    const allItems = filterTodayAgendaItems(items, 'all');
    expect(allItems).toEqual(items);
    expect(allItems).not.toBe(items);
    expect(filterTodayAgendaItems(items, 'unrecorded').map((i) => i.event.id)).toEqual(['a1', 'a3']);
    expect(filterTodayAgendaItems(items, 'recorded').map((i) => i.event.id)).toEqual(['a2']);
    expect(filterTodayAgendaItems(items, 'hasPrep').map((i) => i.event.id)).toEqual(['a1', 'a2']);
  });

  it('evaluates UpcomingAgenda filters, Vietnam UTC+7 day boundaries, and diacritic-insensitive search without matching raw join URL paths', () => {
    // 2026-12-17T18:00:00Z is 2026-12-18 01:00 Vietnam time (UTC+7).
    const nowMs = Date.parse('2026-12-17T18:00:00.000Z');
    const todayDay = vietnamDayForMs(nowMs);
    expect(todayDay).toBe('2026-12-18');

    const ev1 = makeEvent({
      id: 'A1',
      title: 'Họp định kỳ khách Á Châu',
      startsAt: '2026-12-18T02:00:00.000Z',
      endsAt: '2026-12-18T03:00:00.000Z',
      joinUrl: 'https://meet.google.com/secret-room-xyz',
      meetingId: null,
    });
    const ev2 = makeEvent({
      id: 'A2',
      title: 'Chốt báo giá quý 1',
      startsAt: '2026-12-19T02:00:00.000Z',
      endsAt: '2026-12-19T03:00:00.000Z',
      joinUrl: 'https://us02web.zoom.us/j/999888',
      meetingId: null,
    });
    const ev3 = makeEvent({
      id: 'A3',
      title: 'Đồng bộ đội ngũ',
      startsAt: '2026-12-18T06:00:00.000Z',
      endsAt: '2026-12-18T07:00:00.000Z',
      joinUrl: 'https://teams.microsoft.com/l/meetup-join/private',
      meetingId: 'm-recorded',
    });

    const prepMap = new Map<string, AgendaPrepItem>([
      ['a1', makePrepItem({ agendaId: 'A1' })],
      ['a3', makePrepItem({ agendaId: 'A3' })],
    ]);

    expect(isAgendaEventToday(ev1, todayDay)).toBe(true);
    expect(isAgendaEventToday(ev2, todayDay)).toBe(false);
    expect(isAgendaEventToday(makeEvent({ startsAt: 'not-a-date' }), todayDay)).toBe(false);

    // Recorded events do not count as hasPrep (matches UpcomingAgenda rendering).
    expect(matchesUpcomingAgendaFilter(ev1, 'hasPrep', prepMap, todayDay)).toBe(true);
    expect(matchesUpcomingAgendaFilter(ev3, 'hasPrep', prepMap, todayDay)).toBe(false);

    expect(countUpcomingAgendaItems([ev1, ev2, ev3], prepMap, todayDay)).toEqual({
      all: 3,
      today: 2,
      hasPrep: 1,
      unrecorded: 2,
    });

    // Diacritic-insensitive title & đ/Đ folding search.
    expect(matchesUpcomingAgendaSearch(ev1, 'hop dinh ky')).toBe(true);
    expect(matchesUpcomingAgendaSearch(ev1, 'a chau')).toBe(true);
    expect(matchesUpcomingAgendaSearch(ev2, 'chot bao gia')).toBe(true);
    expect(matchesUpcomingAgendaSearch(ev3, 'dong bo')).toBe(true);

    // Video platform name matching (without ever matching raw join URL paths).
    expect(matchesUpcomingAgendaSearch(ev1, 'google meet')).toBe(true);
    expect(matchesUpcomingAgendaSearch(ev2, 'zoom')).toBe(true);
    expect(matchesUpcomingAgendaSearch(ev3, 'teams')).toBe(true);
    expect(matchesUpcomingAgendaSearch(ev1, 'secret-room')).toBe(false);
    expect(matchesUpcomingAgendaSearch(ev2, '999888')).toBe(false);

    // Combined search + filter.
    expect(
      filterUpcomingAgendaEvents([ev1, ev2, ev3], {
        filter: 'today',
        query: 'hop dinh ky',
        prepByAgendaId: prepMap,
        todayDay,
      }).map((e) => e.id),
    ).toEqual(['A1']);
    expect(
      filterUpcomingAgendaEvents([ev1, ev2, ev3], {
        filter: 'all',
        query: '',
        prepByAgendaId: prepMap,
        todayDay,
      }),
    ).toHaveLength(3);
  });

  it('computes exact in_progress and starting_soon boundaries for getAgendaTimeStatus', () => {
    const start = '2026-12-18T02:00:00.000Z';
    const end = '2026-12-18T03:00:00.000Z';
    const startMs = Date.parse(start);
    const endMs = Date.parse(end);

    expect(getAgendaTimeStatus(start, end, startMs - STARTING_SOON_WINDOW_MS - 1)).toBeNull();
    expect(getAgendaTimeStatus(start, end, startMs - STARTING_SOON_WINDOW_MS)).toBe('starting_soon');
    expect(getAgendaTimeStatus(start, end, startMs - 1)).toBe('starting_soon');
    expect(getAgendaTimeStatus(start, end, startMs)).toBe('in_progress');
    expect(getAgendaTimeStatus(start, end, endMs - 1)).toBe('in_progress');
    expect(getAgendaTimeStatus(start, end, endMs)).toBeNull();
    expect(getAgendaTimeStatus(start, end, endMs + 60_000)).toBeNull();

    // Defensive handling for invalid or reversed timestamps.
    expect(getAgendaTimeStatus(end, start, startMs)).toBeNull();
    expect(getAgendaTimeStatus('bad', end, startMs)).toBeNull();
    expect(getAgendaTimeStatus(start, end, Number.NaN)).toBeNull();
  });

  it('formats BriefFacts plain text with fresh Vy recap only and strictly omits stale or unkeyed recaps', () => {
    const brief = makeBrief();
    const lines = briefLines(brief);
    const pageKey = factsKeyOf(lines.map((l) => l.text));

    const freshAnswer: BriefAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [{ text: 'Buổi trước đã chốt gói 15.000.000 đồng.', facts: [1, 4] }],
      dropped: 0,
      factsKey: pageKey,
    };
    const staleAnswer: BriefAnswer = {
      ...freshAnswer,
      factsKey: '0000000000000000',
    };
    const unkeyedAnswer: BriefAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [{ text: 'Không có khóa kiểm chứng.', facts: [1] }],
      dropped: 0,
    };

    expect(isBriefAnswerFresh(freshAnswer, pageKey)).toBe(true);
    expect(isBriefAnswerFresh(staleAnswer, pageKey)).toBe(false);
    expect(isBriefAnswerFresh(unkeyedAnswer, pageKey)).toBe(false);
    expect(isBriefAnswerFresh({ ...freshAnswer, state: 'failed', sentences: [] }, pageKey)).toBe(false);

    const viWithFresh = formatBriefPrepPlainText(brief, {
      locale: 'vi',
      members: ORG_MEMBERS,
      vyAnswer: freshAnswer,
      eventTitle: 'Họp với khách Á Châu',
    });
    expect(viWithFresh).toContain('Chuẩn bị cho buổi họp: Họp với khách Á Châu');
    expect(viWithFresh).toContain('Từ buổi họp trước "Giao ban tuần trước" ngày 11/12/2026');
    expect(viWithFresh).toContain('Vy tóm tắt (bản nháp):');
    expect(viWithFresh).toContain('Buổi trước đã chốt gói 15.000.000 đồng. (Căn cứ: 1, 4)');
    expect(viWithFresh).toContain('- [1] Chốt giá gói kế toán 15.000.000 đồng');
    expect(viWithFresh).toContain('- [2] Gửi báo giá cập nhật (Chị Lan | Đang làm | Hạn: 20/12/2026)');
    expect(viWithFresh).toContain('- [3] Xác nhận lịch triển khai (Kế toán trưởng | Chưa giao)');
    expect(viWithFresh).toContain('- [4] Gói kế toán năm (Báo giá | 15.000.000 VND | Dự kiến chốt: 31/12/2026)');
    expect(viWithFresh).not.toContain(USER_LAN);
    expect(viWithFresh).not.toContain('\u2014');

    // Stale recap is strictly excluded, deterministic facts remain intact.
    const viWithStale = formatBriefPrepPlainText(brief, {
      locale: 'vi',
      members: ORG_MEMBERS,
      vyAnswer: staleAnswer,
    });
    expect(viWithStale).not.toContain('Vy tóm tắt');
    expect(viWithStale).not.toContain('Buổi trước đã chốt gói 15.000.000 đồng.');
    expect(viWithStale).toContain('- [1] Chốt giá gói kế toán 15.000.000 đồng');

    // English formatting with AI off.
    const enPlain = formatBriefPrepPlainText(brief, {
      locale: 'en',
      members: ORG_MEMBERS,
      vyAnswer: null,
    });
    expect(enPlain).toContain('Prepare for the meeting');
    expect(enPlain).toContain('Decided at the previous meeting:');
    expect(enPlain).toContain('Still open:');
    expect(enPlain).toContain('Open deals (Công ty Á Châu):');
    expect(enPlain).toContain('Due: 2026-12-20');
    expect(enPlain).not.toContain('\u2014');

    // Empty brief returns empty string.
    expect(formatBriefPrepPlainText(EMPTY_BRIEF, { locale: 'vi' })).toBe('');

    // Strips bidi/zero-width control characters and includes omittedCurrencyCount for multi-currency totals.
    const multiCurrencyBrief = makeBrief({
      previous: null,
      decisions: [],
      items: [],
      deals: [],
      receivable: {
        partyId: PARTY_ID,
        openCount: 3,
        overdueCount: 0,
        openTotals: [{ currency: 'VND', amount: '20000000' }],
        overdueTotals: [],
        omittedCurrencyCount: 2,
        oldestOverdueDate: null,
        lastPaidDate: null,
        recentInvoices: [],
      },
    });
    const sanitizedText = formatBriefPrepPlainText(multiCurrencyBrief, {
      locale: 'vi',
      eventTitle: 'Họp \u202Ekhách\u200B A',
    });
    expect(sanitizedText).toContain('Chuẩn bị cho buổi họp: Họp khách A');
    expect(sanitizedText).toContain('+2 loại tiền tệ khác');
    expect(sanitizedText).not.toContain('\u202E');
    expect(sanitizedText).not.toContain('\u200B');
  });

  it('formats AgendaPrepItem plain text cleanly in Vietnamese and English', () => {
    const item = makePrepItem();
    const viText = formatUpcomingPrepPlainText(item, { locale: 'vi', eventTitle: 'Họp định kỳ' });
    expect(viText).toContain('Chuẩn bị cho buổi họp: Họp định kỳ');
    expect(viText).toContain('Từ buổi họp trước "Giao ban tuần trước" ngày 11/12/2026');
    expect(viText).toContain('Đã chốt ở buổi trước:\n- Chốt giá gói kế toán 15.000.000 đồng');
    expect(viText).toContain('- [ ] Gửi hợp đồng mẫu (Hạn: 20/12/2026)');
    expect(viText).toContain('- [ ] Xác nhận đầu mối kỹ thuật');
    expect(viText).not.toContain('\u2014');

    const enText = formatUpcomingPrepPlainText(item, { locale: 'en' });
    expect(enText).toContain('Prepare for the meeting');
    expect(enText).toContain('From the previous meeting "Giao ban tuần trước" on 2026-12-11');
    expect(enText).toContain('- [ ] Gửi hợp đồng mẫu (Due: 2026-12-20)');
    expect(enText).not.toContain('\u2014');

    // Empty prep item returns empty string.
    expect(
      formatUpcomingPrepPlainText(makePrepItem({ decisions: ['  '], openActions: [{ title: '', dueDate: null }] })),
    ).toBe('');
  });
});

describe('Pre-Meeting Prep & Agenda Workbench DOM and accessibility flows (#9713)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.rpcCalls.length = 0;
    state.briefWriteResponse = null;
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    // Teardown scoped DOM before restoring real timers so fake rAF stubs are never leaked.
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  function mockClipboard(impl?: (text: string) => Promise<void>): string[] {
    const written: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: vi.fn(async (text: string) => {
            if (impl) await impl(text);
            written.push(text);
          }),
        },
      },
      configurable: true,
      writable: true,
    });
    return written;
  }

  it('TodayAgenda renders quick filters with live counts, live time badges, 1-click Copy prep, and empty-filter reset with zero extra RPCs', async () => {
    const written = mockClipboard();
    const nowMs = Date.parse('2026-12-18T02:10:00.000Z');
    const evInProgress = makeEvent({
      id: 'today-1',
      title: 'Họp đang diễn ra',
      startsAt: '2026-12-18T02:00:00.000Z',
      endsAt: '2026-12-18T03:00:00.000Z',
      meetingId: null,
    });
    const evStartingSoon = makeEvent({
      id: 'today-2',
      title: 'Họp sắp bắt đầu',
      startsAt: '2026-12-18T02:20:00.000Z',
      endsAt: '2026-12-18T03:00:00.000Z',
      meetingId: null,
    });

    state.client.setQueryData(['org', 'get'], { role: 'member', members: [...ORG_MEMBERS] });
    state.client.setQueryData(['me', 'get'], { userId: USER_LAN });
    state.client.setQueryData(['calendar', 'providers'], ['google_calendar']);
    state.client.setQueryData(['meetings', 'brief', 'status'], { enabled: false, reason: 'off', estimate: null });
    state.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { aiOn: false, state: 'none', percent: 0 });
    state.client.setQueryData(['meetings', 'today', 'facts'], {
      enabled: true,
      totalMinutes: 100,
      items: [
        { event: evInProgress, brief: makeBrief() },
        { event: evStartingSoon, brief: EMPTY_BRIEF },
      ],
    });

    const { container, render } = mount(<TodayAgenda slug="acme" nowMs={nowMs} />, 'vi');
    await render();

    // Accessible filter group with live counts and >= 44px mobile touch targets.
    const filterGroup = container.querySelector('[data-testid="meeting-agenda-filters"]');
    expect(filterGroup?.getAttribute('role')).toBe('group');
    expect(filterGroup?.getAttribute('aria-label')).toBe(viMessages.meetings.agenda.filters.groupLabel);

    for (const filter of TODAY_AGENDA_FILTERS) {
      const pill = container.querySelector(`[data-testid="meeting-agenda-filter-${filter}"]`);
      expect(pill).not.toBeNull();
      expect(pill?.className).toContain('max-md:min-h-11');
      expect(pill?.getAttribute('aria-pressed')).toBe(filter === 'all' ? 'true' : 'false');
    }

    expect(container.querySelector('[data-testid="meeting-agenda-filter-all"]')?.textContent).toBe('Tất cả (2)');
    expect(container.querySelector('[data-testid="meeting-agenda-filter-unrecorded"]')?.textContent).toBe('Chưa ghi (2)');
    expect(container.querySelector('[data-testid="meeting-agenda-filter-recorded"]')?.textContent).toBe('Đã ghi (0)');
    expect(container.querySelector('[data-testid="meeting-agenda-filter-hasPrep"]')?.textContent).toBe('Có chuẩn bị (1)');

    // Deterministic live status badges.
    expect(container.querySelector('[data-testid="meeting-agenda-status-in-progress"]')?.textContent).toBe(
      viMessages.meetings.agenda.statusInProgress,
    );
    expect(container.querySelector('[data-testid="meeting-agenda-status-starting-soon"]')?.textContent).toBe(
      viMessages.meetings.agenda.statusStartingSoon,
    );

    // 1-click Copy prep button appears ONLY on the event with non-empty brief facts.
    const copyButtons = container.querySelectorAll('[data-testid="meeting-agenda-copy-prep"]');
    expect(copyButtons).toHaveLength(1);
    const copyDescribedId = copyButtons[0]?.getAttribute('aria-describedby') ?? '';
    expect(copyDescribedId).toBeTruthy();
    expect(container.querySelector(`[id="${copyDescribedId}"]`)?.textContent).toBe('Họp đang diễn ra');
    expect(copyButtons[0]?.className).toContain('max-md:min-h-11');
    expect(copyButtons[0]?.textContent).toBe(viMessages.meetings.agenda.copyPrep);

    await act(async () => {
      clickNode(copyButtons[0]);
      await flushMicrotasks();
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('Họp đang diễn ra');
    expect(written[0]).toContain('Chốt giá gói kế toán 15.000.000 đồng');
    expect(written[0]).toContain('Chị Lan');
    expect(container.querySelector('[data-testid="meeting-agenda-copy-prep-status"]')?.getAttribute('aria-live')).toBe(
      'polite',
    );
    expect(container.querySelector('[data-testid="meeting-agenda-copy-prep-status"]')?.textContent).toBe(
      viMessages.meetings.agenda.copiedPrepStatus,
    );

    // Filter to 'hasPrep' -> shows only 1 row.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-agenda-filter-hasPrep"]'));
    });
    expect(container.querySelectorAll('[data-testid="meeting-agenda-event"]')).toHaveLength(1);

    // Filter to 'recorded' -> 0 rows -> empty-filter state + 1-click reset.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-agenda-filter-recorded"]'));
    });
    expect(container.querySelectorAll('[data-testid="meeting-agenda-event"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="meeting-agenda-filter-empty"]')?.textContent).toContain(
      viMessages.meetings.agenda.filters.empty,
    );
    const resetBtn = container.querySelector('[data-testid="meeting-agenda-filter-reset"]');
    expect(resetBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(resetBtn);
    });
    expect(container.querySelector('[data-testid="meeting-agenda-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="meeting-agenda-event"]')).toHaveLength(2);

    // Switching slug resets active filter cleanly back to 'all'.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-agenda-filter-hasPrep"]'));
    });
    expect(container.querySelector('[data-testid="meeting-agenda-filter-hasPrep"]')?.getAttribute('aria-pressed')).toBe('true');
    await render(<TodayAgenda slug="other-org" nowMs={nowMs} />);
    expect(container.querySelector('[data-testid="meeting-agenda-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');

    // Zero extra RPC calls triggered.
    expect(state.rpcCalls).toEqual([]);
  });

  it('UpcomingAgenda supports diacritic-insensitive search, quick filters, empty-filter reset, and UpcomingPrepSummary 1-click Copy prep', async () => {
    const written = mockClipboard();
    const nowMs = Date.parse('2026-12-18T02:00:00.000Z');
    const evTodayWithPrep = makeEvent({
      id: 'up-1',
      title: 'Họp định kỳ khách Á Châu',
      startsAt: '2026-12-18T02:10:00.000Z',
      endsAt: '2026-12-18T03:00:00.000Z',
      joinUrl: 'https://meet.google.com/abc-defg-hij',
      meetingId: null,
    });
    const evTomorrowZoom = makeEvent({
      id: 'up-2',
      title: 'Chốt báo giá Zoom',
      startsAt: '2026-12-19T02:00:00.000Z',
      endsAt: '2026-12-19T03:00:00.000Z',
      joinUrl: 'https://us02web.zoom.us/j/123456',
      meetingId: null,
    });
    const evTodayRecorded = makeEvent({
      id: 'up-3',
      title: 'Họp nội bộ sáng nay',
      startsAt: '2026-12-18T00:30:00.000Z',
      endsAt: '2026-12-18T01:00:00.000Z',
      joinUrl: null,
      meetingId: 'm-9',
    });

    const prep: AgendaPrep = {
      enabled: true,
      items: [makePrepItem({ agendaId: 'up-1' })],
    };

    state.client.setQueryData(['org', 'get'], { role: 'member', members: [...ORG_MEMBERS] });
    state.client.setQueryData(['me', 'get'], { userId: USER_LAN });
    state.client.setQueryData(['calendar', 'providers'], ['google_calendar']);
    state.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { aiOn: false, state: 'none', percent: 0 });
    state.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], {
      enabled: true,
      events: [evTodayWithPrep, evTomorrowZoom, evTodayRecorded],
    });
    state.client.setQueryData(['meetings', 'agenda', 'prep'], prep);

    const { container, render } = mount(<UpcomingAgenda slug="acme" nowMs={nowMs} />, 'vi');
    await render();

    // Filter pills & mobile touch targets.
    const filterGroup = container.querySelector('[data-testid="meeting-upcoming-filters"]');
    expect(filterGroup?.getAttribute('role')).toBe('group');
    for (const filter of UPCOMING_AGENDA_FILTERS) {
      const pill = container.querySelector(`[data-testid="meeting-upcoming-filter-${filter}"]`);
      expect(pill).not.toBeNull();
      expect(pill?.className).toContain('max-md:min-h-11');
      expect(pill?.getAttribute('aria-pressed')).toBe(filter === 'all' ? 'true' : 'false');
    }

    expect(container.querySelector('[data-testid="meeting-upcoming-filter-all"]')?.textContent).toBe('Tất cả (3)');
    expect(container.querySelector('[data-testid="meeting-upcoming-filter-today"]')?.textContent).toBe('Hôm nay (2)');
    expect(container.querySelector('[data-testid="meeting-upcoming-filter-hasPrep"]')?.textContent).toBe('Có chuẩn bị (1)');
    expect(container.querySelector('[data-testid="meeting-upcoming-filter-unrecorded"]')?.textContent).toBe('Chưa ghi (2)');

    // 1-click Copy prep inside UpcomingPrepSummary.
    const prepCopyBtn = container.querySelector('[data-testid="meeting-upcoming-prep-copy"]');
    expect(prepCopyBtn).not.toBeNull();
    expect(prepCopyBtn?.className).toContain('max-md:min-h-11');
    const prepDescribedId = prepCopyBtn?.getAttribute('aria-describedby') ?? '';
    expect(prepDescribedId).toBeTruthy();
    expect(container.querySelector(`[id="${prepDescribedId}"]`)?.textContent).toBe('Họp định kỳ khách Á Châu');

    await act(async () => {
      clickNode(prepCopyBtn);
      await flushMicrotasks();
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('Họp định kỳ khách Á Châu');
    expect(written[0]).toContain('Chốt giá gói kế toán 15.000.000 đồng');
    expect(written[0]).toContain('- [ ] Gửi hợp đồng mẫu (Hạn: 20/12/2026)');
    expect(container.querySelector('[data-testid="meeting-upcoming-prep-copy-status"]')?.getAttribute('aria-live')).toBe(
      'polite',
    );

    // Diacritic-insensitive search narrows rows.
    const searchInput = container.querySelector('[data-testid="meeting-upcoming-search"]')!;
    expect(searchInput.className).toContain('max-md:min-h-11');
    await act(async () => {
      setInputValue(searchInput, 'hop dinh ky');
    });
    expect(container.querySelectorAll('[data-testid="meeting-upcoming-event"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-upcoming-filter-all"]')?.textContent).toBe('Tất cả (1)');

    // Non-matching search shows empty-filter state + 1-click reset clears both search and filter.
    await act(async () => {
      setInputValue(searchInput, 'khong ton tai');
    });
    expect(container.querySelectorAll('[data-testid="meeting-upcoming-event"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="meeting-upcoming-filter-empty"]')?.textContent).toContain(
      viMessages.meetings.agenda.upcoming.emptyFiltered,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-upcoming-filter-reset"]'));
    });
    expect(container.querySelectorAll('[data-testid="meeting-upcoming-event"]')).toHaveLength(3);

    // Filter pill 'hasPrep' narrows cleanly to 1 event.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-upcoming-filter-hasPrep"]'));
    });
    expect(container.querySelectorAll('[data-testid="meeting-upcoming-event"]')).toHaveLength(1);

    // Escape clears search input (when not IME composing) and switching slug resets filter & search.
    await act(async () => {
      setInputValue(searchInput, 'zoom');
    });
    await act(async () => {
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(searchInput.value).toBe('');

    await act(async () => {
      setInputValue(searchInput, 'hop');
    });
    await render(<UpcomingAgenda slug="other-org" nowMs={nowMs} />);
    expect(container.querySelector('[data-testid="meeting-upcoming-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="meeting-upcoming-search"]')?.value).toBe('');

    // Zero extra RPC calls from search/filter/copy.
    expect(state.rpcCalls).toEqual([]);
  });

  it('BriefBody copies deterministic facts with AI off, includes fresh Vy recap when matching pageKey, and strictly omits stale Vy recap', async () => {
    const written = mockClipboard();
    const brief = makeBrief();
    const pageKey = factsKeyOf(briefLines(brief).map((l) => l.text));

    state.client.setQueryData(['org', 'get'], { role: 'member', members: [...ORG_MEMBERS] });
    state.client.setQueryData(['me', 'get'], { userId: USER_LAN });
    state.client.setQueryData(['meetings', 'brief', 'status'], { enabled: false, reason: 'off', estimate: null });
    state.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { aiOn: false, state: 'none', percent: 0 });

    const target1 = { meetingId: 'm-1', agendaId: null } as const;
    const { container, render } = mount(
      <BriefBody slug="acme" facts={brief} target={target1} eventTitle="Họp triển khai" />,
      'vi',
    );
    await render();

    // AI off: Vy button absent, Copy prep brief works cleanly.
    expect(container.querySelector('[data-testid="brief-vy"]')).toBeNull();
    const copyBtn = container.querySelector('[data-testid="brief-copy-prep"]');
    expect(copyBtn?.textContent).toBe(viMessages.meetings.brief.copyPrep);
    expect(copyBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('Chuẩn bị cho buổi họp: Họp triển khai');
    expect(written[0]).toContain('- [1] Chốt giá gói kế toán 15.000.000 đồng');
    expect(written[0]).not.toContain('Vy tóm tắt');

    // Enable AI and generate a FRESH Vy recap matching pageKey.
    state.client.setQueryData(['meetings', 'brief', 'status'], { enabled: true, reason: null, estimate: null });
    state.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { aiOn: true, state: 'ok', percent: 15 });
    state.briefWriteResponse = {
      state: 'written',
      errorCode: null,
      sentences: [{ text: 'Cần bám sát báo giá 15.000.000 đồng đã chốt.', facts: [1, 4] }],
      dropped: 0,
      factsKey: pageKey,
    };
    await render(<BriefBody slug="acme" facts={brief} target={target1} eventTitle="Họp triển khai" />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-write"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="brief-answer"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="brief-stale"]')).toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-copy-prep"]'));
      await flushMicrotasks();
    });
    expect(written).toHaveLength(2);
    expect(written[1]).toContain('Vy tóm tắt (bản nháp):');
    expect(written[1]).toContain('Cần bám sát báo giá 15.000.000 đồng đã chốt. (Căn cứ: 1, 4)');

    // Now facts change while Vy's answer stays on the old factsKey -> brief-stale appears and copy omits stale Vy recap!
    const updatedBrief = makeBrief({ decisions: ['Chốt giá mới 18.000.000 đồng'] });
    await render(<BriefBody slug="acme" facts={updatedBrief} target={target1} eventTitle="Họp triển khai" />);
    expect(container.querySelector('[data-testid="brief-stale"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="brief-copy-prep"]'));
      await flushMicrotasks();
    });
    expect(written).toHaveLength(3);
    expect(written[2]).toContain('- [1] Chốt giá mới 18.000.000 đồng');
    expect(written[2]).not.toContain('Vy tóm tắt');
    expect(written[2]).not.toContain('Cần bám sát báo giá 15.000.000 đồng đã chốt.');
  });

  it('PrepCopyButton guards stale async clipboard resolves, announces failure via aria-live, and cleans up timer on unmount', async () => {
    let rejectNext = false;
    let resolveDeferred: (() => void) | null = null;
    let deferNext = false;

    mockClipboard(async () => {
      if (rejectNext) throw new Error('clipboard denied');
      if (deferNext) {
        await new Promise<void>((resolve) => {
          resolveDeferred = resolve;
        });
      }
    });

    const { container, root, render } = mount(
      <PrepCopyButton
        text="Prep notes v1"
        label={en.meetings.brief.copyPrep}
        copiedLabel={en.meetings.brief.copiedPrep}
        copiedAnnouncement={en.meetings.brief.copiedPrepStatus}
        failedAnnouncement={en.meetings.brief.copyPrepFailed}
        resetKey="ev-1"
        testId="unit-prep-copy"
      />,
      'en',
    );

    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      await render();

      // 1. Stale async guard: click on ev-1 while deferred, switch to ev-2 before resolve -> must stay idle.
      deferNext = true;
      await act(async () => {
        clickNode(container.querySelector('[data-testid="unit-prep-copy"]'));
      });
      await render(
        <PrepCopyButton
          text="Prep notes v2"
          label={en.meetings.brief.copyPrep}
          copiedLabel={en.meetings.brief.copiedPrep}
          copiedAnnouncement={en.meetings.brief.copiedPrepStatus}
          failedAnnouncement={en.meetings.brief.copyPrepFailed}
          resetKey="ev-2"
          testId="unit-prep-copy"
        />,
      );
      deferNext = false;
      await act(async () => {
        resolveDeferred?.();
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="unit-prep-copy"]')?.textContent).toBe(en.meetings.brief.copyPrep);
      expect(container.querySelector('[data-testid="unit-prep-copy-status"]')?.textContent).toBe('');

      // 2. Failure feedback announced via role="status" aria-live="polite".
      rejectNext = true;
      await act(async () => {
        clickNode(container.querySelector('[data-testid="unit-prep-copy"]'));
        await flushMicrotasks();
      });
      const statusEl = container.querySelector('[data-testid="unit-prep-copy-status"]');
      expect(statusEl?.getAttribute('role')).toBe('status');
      expect(statusEl?.getAttribute('aria-live')).toBe('polite');
      expect(statusEl?.textContent).toBe(en.meetings.brief.copyPrepFailed);

      // 3. Success schedules 2000ms reset timer and unmount cleans it up via clearTimeout.
      rejectNext = false;
      await act(async () => {
        clickNode(container.querySelector('[data-testid="unit-prep-copy"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="unit-prep-copy"]')?.textContent).toBe(en.meetings.brief.copiedPrep);
      expect(statusEl?.textContent).toBe(en.meetings.brief.copiedPrepStatus);

      const callsBeforeUnmount = clearSpy.mock.calls.length;
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
      expect(clearSpy.mock.calls.length).toBeGreaterThan(callsBeforeUnmount);
    } finally {
      clearSpy.mockRestore();
    }
  });
});

describe('bilingual vi.ts / en.ts parity and zero em dashes (#9713)', () => {
  function collectStrings(obj: Record<string, unknown>, out: string[] = []): string[] {
    for (const value of Object.values(obj)) {
      if (typeof value === 'string') out.push(value);
      else if (value !== null && typeof value === 'object') {
        collectStrings(value as Record<string, unknown>, out);
      }
    }
    return out;
  }

  it('keeps deep key parity across meetings.agenda and meetings.brief with zero em dashes', () => {
    expect(Object.keys(viMessages.meetings.agenda).sort()).toEqual(Object.keys(en.meetings.agenda).sort());
    expect(Object.keys(viMessages.meetings.agenda.filters).sort()).toEqual(
      Object.keys(en.meetings.agenda.filters).sort(),
    );
    expect(Object.keys(viMessages.meetings.agenda.upcoming).sort()).toEqual(
      Object.keys(en.meetings.agenda.upcoming).sort(),
    );
    expect(Object.keys(viMessages.meetings.agenda.upcoming.filters).sort()).toEqual(
      Object.keys(en.meetings.agenda.upcoming.filters).sort(),
    );
    expect(Object.keys(viMessages.meetings.brief).sort()).toEqual(Object.keys(en.meetings.brief).sort());

    const allStrings = [
      ...collectStrings(viMessages.meetings.agenda),
      ...collectStrings(en.meetings.agenda),
      ...collectStrings(viMessages.meetings.brief),
      ...collectStrings(en.meetings.brief),
    ];
    for (const value of allStrings) {
      expect(value).not.toContain('\u2014');
    }
  });
});
