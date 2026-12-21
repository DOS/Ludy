// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for meeting-prep-copy.ts (#11317): mid-word \p{Cf} and invisible filler
// stripping without spurious spaces, Vietnamese NFD->NFC normalization, raw-UUID owner scrubbing,
// year 0000 and slash-date rollover rejection, strict decimal-string money validation,
// shallow-copy immutability on 'all' filters, and fail-closed runtime guards.
import { describe, expect, it } from 'vitest';
import {
  briefLines,
  factsKeyOf,
  vietnamToday,
  type AgendaEvent,
  type AgendaPrepItem,
  type BriefAnswer,
  type BriefFacts,
} from '@ludy/kernel-contract';
import {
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
  type FilterUpcomingAgendaOptions,
  type TodayAgendaFilter,
  type UpcomingAgendaFilter,
} from '../src/lib/meeting-prep-copy.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const USER_C = '33333333-3333-4333-8333-333333333333';
const USER_D = '44444444-4444-4444-8444-444444444444';
const PREV_MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const PARTY_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e';
const DEAL_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5f';
const BILL_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a60';
const INV_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a61';
const ENV_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a62';

const makeEvent = (over: Partial<AgendaEvent> = {}): AgendaEvent => ({
  id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11',
  title: 'Họp định kỳ khách Á Châu',
  startsAt: '2026-12-18T02:00:00.000Z',
  endsAt: '2026-12-18T03:00:00.000Z',
  timeZone: 'Asia/Ho_Chi_Minh',
  joinUrl: 'https://meet.google.com/abc-defg-hij',
  invitees: 3,
  meetingId: null,
  ...over,
});

const makeBrief = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  previous: {
    meetingId: PREV_MEETING_ID,
    title: 'Giao ban tuần trước',
    startedAt: '2026-12-11T02:00:00.000Z',
  },
  decisions: ['Chốt giá gói kế toán'],
  items: [],
  customer: { partyId: PARTY_ID, name: 'Công ty Á Châu' },
  deals: [],
  supplier: null,
  receivable: null,
  sign: null,
  empty: false,
  ...over,
});

const makePrepItem = (over: Partial<AgendaPrepItem> = {}): AgendaPrepItem => ({
  agendaId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11',
  previousMeetingId: PREV_MEETING_ID,
  previousMeetingTitle: 'Giao ban tuần trước',
  previousMeetingDate: '2026-12-11T02:00:00.000Z',
  decisions: ['Chốt báo giá'],
  openActions: [{ title: 'Gửi hợp đồng mẫu', dueDate: '2026-12-20' }],
  ...over,
});

describe('meeting-prep-copy hardening (#11317)', () => {
  describe('Unicode/NFC normalization and mid-word invisible char stripping', () => {
    it('strips mid-word \\p{Cf} and invisible fillers without splitting words and normalizes NFD Vietnamese to NFC', () => {
      const nfdTitle = 'Ho\u0323p đi\u0323nh ky\u0300 Ngu\u200Bye\u0302\u0303n\u202E';
      const nfdDecision = 'Quye\u0302\u0301t\u200B đi\u0323nh\u202E\u034F cho\u0302\u0301t\u0000\nDo\u0300ng\tthu\u031B\u0301 2';
      const fillerOnly = '\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0\u200B\u202E';

      const brief = makeBrief({
        previous: {
          meetingId: PREV_MEETING_ID,
          title: 'Gi\u200Bao\u202E ban tua\u0302\u0300n tru\u031Bo\u031B\u0301c',
          startedAt: '2026-12-11T02:00:00.000Z',
        },
        decisions: [nfdDecision, fillerOnly],
        items: [
          {
            id: 'i-filler',
            title: fillerOnly,
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-midword',
            title: 'Gu\u031B\u0309i ho\u031B\u0323p đo\u0302\u0300ng cho Ng\u200Buy\u202Eễn',
            who: 'Ch\u200Bị\u202E Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
        ],
      });

      const out = formatBriefPrepPlainText(brief, {
        locale: 'vi',
        eventTitle: nfdTitle,
      });

      expect(out).toBe(out.normalize('NFC'));
      expect(out).toContain('Chuẩn bị cho buổi họp: Họp định kỳ Nguyễn');
      expect(out).toContain('Từ buổi họp trước "Giao ban tuần trước" ngày 11/12/2026');
      expect(out).toContain('- [1] Quyết định chốt\n  Dòng thứ 2');
      expect(out).not.toContain('- [2]');
      expect(out).toContain('- [4] Gửi hợp đồng cho Nguyễn (Chị Lan | Chưa giao)');
      expect(out).not.toMatch(/[\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0]/u);
    });

    it('treats invisible filler-only upcoming prep items as empty and normalizes NFD search matches', () => {
      const fillerOnly = '\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0';
      expect(
        formatUpcomingPrepPlainText(
          makePrepItem({
            decisions: [fillerOnly],
            openActions: [{ title: fillerOnly, dueDate: '2026-12-20' }],
          }),
        ),
      ).toBe('');

      const event = makeEvent({
        title: 'Ho\u0323p kha\u0301ch Ng\u200Buy\u202Eễn',
      });
      expect(matchesUpcomingAgendaSearch(event, 'nguyen')).toBe(true);
      expect(matchesUpcomingAgendaSearch(event, 'Ng\u200Buy\u202Eễn')).toBe(true);
      expect(matchesUpcomingAgendaSearch(event, fillerOnly)).toBe(true);
    });
  });

  describe('raw UUID owner scrubbing', () => {
    it('never leaks raw UUIDs from item.who, member.displayName, member.email, or briefItemOwner', () => {
      const brief = makeBrief({
        decisions: [],
        items: [
          {
            id: 'i-uuid-member-fallback-email',
            title: 'Việc 1',
            who: USER_A,
            whoUserId: USER_A,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'todo',
            due: null,
          },
          {
            id: 'i-uuid-all-member-fields',
            title: 'Việc 2',
            who: USER_B,
            whoUserId: USER_B,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'in_progress',
            due: null,
          },
          {
            id: 'i-uuid-no-member-match',
            title: 'Việc 3',
            who: USER_C,
            whoUserId: USER_C,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'waiting',
            due: null,
          },
          {
            id: 'i-uuid-assignee-seat',
            title: 'Việc 4',
            who: 'Tên cũ',
            whoUserId: null,
            assigneeSeat: USER_D,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-uuid-embedded-in-who',
            title: 'Việc 5',
            who: `Chị Mai (${USER_D})`,
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-uuid-obfuscated-with-zwsp',
            title: 'Việc 6',
            who: `${USER_C.slice(0, 8)}-\u200B${USER_C.slice(9)}`,
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-handle-owner',
            title: 'Việc 7',
            who: '@lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-paren-uuid-email',
            title: 'Việc 8',
            who: `Chị Hà (${USER_B}@internal.example)`,
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
        ],
      });

      const members = [
        { userId: USER_A, displayName: USER_A, email: 'lan@example.com' },
        { userId: USER_B, displayName: USER_B, email: `${USER_B}@internal.example` },
      ];

      const out = formatBriefPrepPlainText(brief, { locale: 'vi', members });

      expect(out).not.toContain(USER_A);
      expect(out).not.toContain(USER_B);
      expect(out).not.toContain(USER_C);
      expect(out).not.toContain(USER_D);
      expect(out).not.toContain('@internal.example');
      expect(out).toContain('- [1] Việc 1 (lan@example.com | Chưa làm)');
      expect(out).toContain('- [2] Việc 2 (Đang làm)');
      expect(out).toContain('- [3] Việc 3 (Đang chờ)');
      expect(out).toContain('- [4] Việc 4 (Chưa giao)');
      expect(out).toContain('- [5] Việc 5 (Chị Mai | Chưa giao)');
      expect(out).toContain('- [6] Việc 6 (Chưa giao)');
      expect(out).toContain('- [7] Việc 7 (@lan | Chưa giao)');
      expect(out).toContain('- [8] Việc 8 (Chị Hà | Chưa giao)');
    });
  });

  describe('strict Gregorian and ISO date validation', () => {
    it('rejects year 0000 and slash-formatted impossible calendar dates without Date.parse rollover', () => {
      const validEvent = makeEvent({ startsAt: '2026-12-18T02:00:00.000Z' });
      expect(isAgendaEventToday(validEvent, '0000-01-01')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: '0000-01-01T00:00:00.000Z' }), '0000-01-01')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: '2026/02/30' }), '2026-03-02')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: '02/30/2026' }), '2026-03-02')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: '2026/02/30 09:00:00' }), '2026-03-02')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: 'Feb 30, 2026' }), '2026-03-02')).toBe(false);

      expect(
        getAgendaTimeStatus(
          '2026/02/30 02:00:00',
          '2026/02/30 03:00:00',
          Date.parse('2026-03-02T02:30:00.000Z'),
        ),
      ).toBeNull();
      expect(
        getAgendaTimeStatus(
          '0000-01-01T02:00:00.000Z',
          '0000-01-01T03:00:00.000Z',
          Date.parse('0000-01-01T02:30:00.000Z'),
        ),
      ).toBeNull();

      const brief = makeBrief({
        previous: {
          meetingId: PREV_MEETING_ID,
          title: 'Giao ban',
          startedAt: '0000-01-01T02:00:00.000Z',
        },
        items: [
          {
            id: 'i-year-zero',
            title: 'Việc năm 0',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: '0000-01-01',
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-slash-rollover',
            title: 'Việc ngày gạch chéo',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: '2026/02/30',
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-us-slash-rollover',
            title: 'Việc ngày Mỹ sai',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: '02/30/2026',
            assigned: false,
            taskStatus: null,
            due: null,
          },
        ],
      });

      const out = formatBriefPrepPlainText(brief, { locale: 'vi' });
      expect(out).not.toContain('01/01/0000');
      expect(out).not.toContain('02/03/2026');
      expect(out).not.toContain('01/03/2026');
      expect(out).not.toContain('Hạn:');

      // Padded / zero-width wrapped ISO instants in item.due and contract.expiresAt are canonicalized before briefLines.
      const paddedBrief = makeBrief({
        decisions: [],
        items: [
          {
            id: 'i-padded-due',
            title: 'Việc hạn có khoảng trắng ẩn',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'todo',
            due: '  \u200B2026-12-20T02:00:00.000Z  ',
          },
        ],
        sign: {
          partyId: PARTY_ID,
          contracts: [
            {
              id: ENV_ID,
              title: 'Hợp đồng dịch vụ',
              status: 'sent',
              signedCount: 0,
              signerCount: 2,
              expiresAt: '\u200B2026-12-25T02:00:00.000Z ',
              completedAt: null,
            },
          ],
          obligations: [],
        },
      });
      const paddedOut = formatBriefPrepPlainText(paddedBrief, { locale: 'vi' });
      expect(paddedOut).toContain('- [1] Việc hạn có khoảng trắng ẩn (Lan | Chưa làm | Hạn: 20/12/2026)');
      expect(paddedOut).toContain('- [2] Hợp đồng dịch vụ (Đã gửi | Đã ký 0/2)');
    });
  });

  describe('strict decimal-string money validation', () => {
    it('omits corrupt/non-decimal money strings while preserving valid exact decimal strings', () => {
      const brief = makeBrief({
        decisions: [],
        deals: [
          {
            id: DEAL_ID,
            title: 'Deal lỗi tiền',
            stage: 'Báo giá',
            amount: '15e6',
            expectedClose: null,
          },
          {
            id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a71',
            title: 'Deal hợp lệ âm và thập phân',
            stage: 'Điều chỉnh',
            amount: '-123456789012345678.25',
            expectedClose: null,
          },
        ],
        supplier: {
          partyId: PARTY_ID,
          payableCount: 1,
          payableTotals: [
            { currency: 'VND', amount: 'NaN' },
            { currency: 'VND', amount: '15,000' },
            { currency: 'VND', amount: 'abc' },
            { currency: 'VND', amount: '+5000' },
            { currency: 'VND', amount: '15.00.00' },
            { currency: 'VND', amount: '25000000' },
          ],
          omittedCurrencyCount: 0,
          oldestPayableDate: null,
          recentBills: [
            {
              id: BILL_ID,
              number: 'HD-CORRUPT',
              date: '2026-12-10',
              total: 'Infinity',
              currency: 'VND',
              paid: false,
            },
          ],
        },
        receivable: {
          partyId: PARTY_ID,
          openCount: 1,
          overdueCount: 1,
          openTotals: [{ currency: 'VND', amount: '10 000' }],
          overdueTotals: [{ currency: 'VND', amount: 'bad-money' }],
          omittedCurrencyCount: 0,
          oldestOverdueDate: null,
          lastPaidDate: null,
          recentInvoices: [
            {
              id: INV_ID,
              number: 'INV-BAD',
              issuedOn: '2026-12-01',
              dueOn: '2026-12-20',
              total: '12.34.56',
              currency: 'VND',
              status: 'open',
            },
          ],
        },
        sign: {
          partyId: PARTY_ID,
          contracts: [],
          obligations: [
            {
              envelopeId: ENV_ID,
              title: 'Nghĩa vụ tiền lỗi',
              expiryDate: null,
              renewalNoticeDate: null,
              autoRenew: false,
              contractValue: '.50',
              currency: 'VND',
              pendingCount: 0,
              overdueCount: 0,
              pendingItems: [],
            },
          ],
        },
      });

      const out = formatBriefPrepPlainText(brief, { locale: 'vi' });
      expect(out).toContain('- [1] Deal lỗi tiền (Báo giá)');
      expect(out).not.toContain('15e6');
      expect(out).toContain('- [2] Deal hợp lệ âm và thập phân (Điều chỉnh | -123.456.789.012.345.678,25 VND)');
      expect(out).toContain('- [3] Cần trả: 25.000.000 VND (1 hóa đơn chưa trả)');
      expect(out).toContain('- [4] HD-CORRUPT (10/12/2026 | Chưa trả)');
      expect(out).toContain('- [5] Phải thu (1 hóa đơn chưa thu | 1 quá hạn)');
      expect(out).toContain('- [6] INV-BAD (Hạn: 20/12/2026 | Chưa thu)');
      expect(out).toContain('- [7] Nghĩa vụ tiền lỗi');
      expect(out).not.toContain('NaN');
      expect(out).not.toContain('Infinity');
      expect(out).not.toContain('bad-money');
      expect(out).not.toContain('12.34.56');
      expect(out).not.toContain('.50');
    });
  });

  describe('shallow-copy immutability and fail-closed runtime guards', () => {
    it('returns shallow copies on all fast paths so caller mutations never affect input arrays', () => {
      const todayItems = [
        { event: makeEvent({ id: 't1' }), brief: makeBrief() },
        { event: makeEvent({ id: 't2', meetingId: 'm-1' }), brief: makeBrief({ empty: true }) },
      ];
      const filteredToday = filterTodayAgendaItems(todayItems, 'all');
      expect(filteredToday).toEqual(todayItems);
      expect(filteredToday).not.toBe(todayItems);
      filteredToday.pop();
      expect(todayItems).toHaveLength(2);

      const upcomingEvents = [makeEvent({ id: 'u1' }), makeEvent({ id: 'u2' })];
      const filteredUpcoming = filterUpcomingAgendaEvents(upcomingEvents, {
        filter: 'all',
        query: '',
        prepByAgendaId: new Map(),
      });
      expect(filteredUpcoming).toEqual(upcomingEvents);
      expect(filteredUpcoming).not.toBe(upcomingEvents);
      filteredUpcoming.reverse();
      filteredUpcoming.pop();
      expect(upcomingEvents.map((e) => e.id)).toEqual(['u1', 'u2']);
    });

    it('fails closed without throwing on null, non-object, non-array, non-Map, and unknown filter inputs', () => {
      const today = vietnamToday();
      expect(vietnamDayForMs(null as unknown as number)).toBe(today);
      expect(vietnamDayForMs('2026-12-18' as unknown as number)).toBe(today);

      expect(getAgendaTimeStatus(null as unknown as string, undefined as unknown as string, Date.now())).toBeNull();
      expect(
        getAgendaTimeStatus(
          '2026-12-18T02:00:00.000Z',
          '2026-12-18T03:00:00.000Z',
          '123' as unknown as number,
        ),
      ).toBeNull();

      const validTodayItem = { event: makeEvent(), brief: makeBrief() };
      expect(matchesTodayAgendaFilter(null as unknown as typeof validTodayItem, 'all')).toBe(false);
      expect(
        matchesTodayAgendaFilter({ event: null, brief: null } as unknown as typeof validTodayItem, 'all'),
      ).toBe(false);
      expect(
        matchesTodayAgendaFilter(validTodayItem, 'unknown-filter' as unknown as TodayAgendaFilter),
      ).toBe(false);

      expect(countTodayAgendaItems(null as unknown as (typeof validTodayItem)[])).toEqual({
        all: 0,
        unrecorded: 0,
        recorded: 0,
        hasPrep: 0,
      });
      expect(
        countTodayAgendaItems([null, { event: null, brief: {} }, validTodayItem] as unknown as (typeof validTodayItem)[]),
      ).toEqual({
        all: 1,
        unrecorded: 1,
        recorded: 0,
        hasPrep: 1,
      });

      expect(filterTodayAgendaItems(null as unknown as (typeof validTodayItem)[], 'all')).toEqual([]);
      expect(
        filterTodayAgendaItems([validTodayItem], 'unknown-filter' as unknown as TodayAgendaFilter),
      ).toEqual([]);

      const validEvent = makeEvent();
      expect(isAgendaEventToday(null as unknown as AgendaEvent, '2026-12-18')).toBe(false);
      expect(isAgendaEventToday(validEvent, null as unknown as string)).toBe(false);

      expect(matchesUpcomingAgendaSearch(null as unknown as AgendaEvent, 'hop')).toBe(false);
      expect(
        matchesUpcomingAgendaSearch({ title: 123, joinUrl: 456 } as unknown as AgendaEvent, 'hop'),
      ).toBe(false);
      expect(matchesUpcomingAgendaSearch(validEvent, null as unknown as string)).toBe(true);

      const fakeMap = { has: () => true, keys: () => [validEvent.id] } as unknown as ReadonlyMap<string, unknown>;
      expect(matchesUpcomingAgendaFilter(null as unknown as AgendaEvent, 'all', new Map())).toBe(false);
      expect(matchesUpcomingAgendaFilter(validEvent, 'hasPrep', fakeMap, '2026-12-18')).toBe(false);
      expect(
        matchesUpcomingAgendaFilter(
          validEvent,
          'bogus' as unknown as UpcomingAgendaFilter,
          new Map(),
          '2026-12-18',
        ),
      ).toBe(false);

      expect(countUpcomingAgendaItems(null as unknown as AgendaEvent[], fakeMap, '2026-12-18')).toEqual({
        all: 0,
        today: 0,
        hasPrep: 0,
        unrecorded: 0,
      });
      expect(
        countUpcomingAgendaItems([null, validEvent] as unknown as AgendaEvent[], fakeMap, '2026-12-18'),
      ).toEqual({
        all: 1,
        today: 1,
        hasPrep: 0,
        unrecorded: 1,
      });

      expect(
        filterUpcomingAgendaEvents(null as unknown as AgendaEvent[], {
          filter: 'all',
          prepByAgendaId: new Map(),
        }),
      ).toEqual([]);
      expect(
        filterUpcomingAgendaEvents([validEvent], null as unknown as FilterUpcomingAgendaOptions),
      ).toEqual([]);
      expect(
        filterUpcomingAgendaEvents([validEvent], {
          filter: 'bogus' as unknown as UpcomingAgendaFilter,
          prepByAgendaId: new Map(),
        }),
      ).toEqual([]);
      expect(
        filterUpcomingAgendaEvents([validEvent], {
          filter: 'hasPrep',
          prepByAgendaId: fakeMap,
        }),
      ).toEqual([]);

      expect(isBriefAnswerFresh(null, null as unknown as string)).toBe(false);
      expect(
        isBriefAnswerFresh(
          { state: 'written', sentences: null, factsKey: 'abc' } as unknown as BriefAnswer,
          'abc',
        ),
      ).toBe(false);
      expect(
        isBriefAnswerFresh(
          { state: 'written', sentences: [{ text: 'ok', facts: [1] }], factsKey: '\u2800' } as unknown as BriefAnswer,
          '\u2800',
        ),
      ).toBe(false);

      expect(formatBriefPrepPlainText(null as unknown as BriefFacts)).toBe('');
      expect(formatBriefPrepPlainText('bad' as unknown as BriefFacts)).toBe('');
      expect(
        formatBriefPrepPlainText(
          {
            previous: { meetingId: PREV_MEETING_ID, title: 'Họp trước', startedAt: '2026-12-11T02:00:00.000Z' },
            decisions: 'not-an-array',
            items: 'not-an-array',
            customer: 123,
            deals: null,
            supplier: {
              partyId: PARTY_ID,
              payableCount: 1,
              payableTotals: 'bad',
              omittedCurrencyCount: 0,
              oldestPayableDate: null,
              recentBills: null,
            },
            receivable: {
              partyId: PARTY_ID,
              openCount: 1,
              overdueCount: 0,
              openTotals: null,
              overdueTotals: null,
              omittedCurrencyCount: 0,
              oldestOverdueDate: null,
              lastPaidDate: null,
              recentInvoices: 'bad',
            },
            sign: {
              partyId: PARTY_ID,
              contracts: null,
              obligations: null,
            },
            empty: false,
          } as unknown as BriefFacts,
          null as unknown as Parameters<typeof formatBriefPrepPlainText>[1],
        ),
      ).toBe('');

      // Malformed Vy sentence entry inside an otherwise valid brief fails closed without throwing.
      const validBrief = makeBrief({ decisions: ['Chốt điều khoản'] });
      const key = factsKeyOf(briefLines(validBrief).map((l) => l.text));
      const malformedVy = {
        state: 'written',
        errorCode: null,
        sentences: [
          null,
          { text: 'Câu lỗi facts', facts: 'not-array' },
          { text: 'Câu hợp lệ.', facts: [1] },
        ],
        dropped: 0,
        factsKey: key,
      } as unknown as BriefAnswer;
      const outWithMalformedVy = formatBriefPrepPlainText(validBrief, {
        locale: 'vi',
        vyAnswer: malformedVy,
      });
      expect(outWithMalformedVy).toContain('- Câu hợp lệ. (Căn cứ: 1)');
      expect(outWithMalformedVy).not.toContain('Câu lỗi facts');

      expect(formatUpcomingPrepPlainText(null as unknown as AgendaPrepItem)).toBe('');
      expect(
        formatUpcomingPrepPlainText(
          {
            agendaId: 'a1',
            previousMeetingId: PREV_MEETING_ID,
            previousMeetingTitle: null,
            previousMeetingDate: 123,
            decisions: 'not-an-array',
            openActions: 'not-an-array',
          } as unknown as AgendaPrepItem,
          null as unknown as Parameters<typeof formatUpcomingPrepPlainText>[1],
        ),
      ).toBe('');
    });
  });
});
