// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for meeting-prep-copy.ts (#10528): Gregorian calendar validation,
// extreme timestamp RangeError guards, prototype-safe status label maps, lone UTF-16 surrogate
// hygiene, invisible-char search normalization, O(N+M) case-insensitive lookups, and Vy bounds.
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
  countUpcomingAgendaItems,
  filterTodayAgendaItems,
  filterUpcomingAgendaEvents,
  formatBriefPrepPlainText,
  formatUpcomingPrepPlainText,
  getAgendaTimeStatus,
  isAgendaEventToday,
  isBriefAnswerFresh,
  matchesUpcomingAgendaFilter,
  matchesUpcomingAgendaSearch,
  vietnamDayForMs,
} from '../src/lib/meeting-prep-copy.ts';

const USER_LAN = '22222222-2222-4222-8222-222222222222';
const USER_NAM = '33333333-3333-4333-8333-333333333333';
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

describe('meeting-prep-copy hardening (#10528)', () => {
  describe('calendar date validation and extreme timestamp guards', () => {
    it('rejects impossible Gregorian dates without rolling over and keeps valid leap days', () => {
      const brief = makeBrief({
        previous: {
          meetingId: PREV_MEETING_ID,
          title: 'Giao ban',
          startedAt: '2026-02-30T02:00:00.000Z',
        },
        items: [
          {
            id: 'i-invalid-feb',
            title: 'Kiểm tra ngày sai tháng 2',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: '2026-02-30',
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-invalid-month',
            title: 'Kiểm tra tháng 13',
            who: 'Nam',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: '2026-13-45',
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-leap',
            title: 'Ngày nhuận hợp lệ',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: '2024-02-29',
            assigned: false,
            taskStatus: null,
            due: null,
          },
          {
            id: 'i-non-leap',
            title: 'Ngày không nhuận',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: '2026-02-29',
            assigned: false,
            taskStatus: null,
            due: null,
          },
        ],
        deals: [
          {
            id: DEAL_ID,
            title: 'Gói năm',
            stage: 'Báo giá',
            amount: '15000000',
            expectedClose: '2026-04-31',
          },
        ],
      });

      const viText = formatBriefPrepPlainText(brief, { locale: 'vi' });
      expect(viText).not.toContain('30/02/2026');
      expect(viText).not.toContain('02/03/2026');
      expect(viText).not.toContain('45/13/2026');
      expect(viText).not.toContain('29/02/2026');
      expect(viText).not.toContain('31/04/2026');
      expect(viText).not.toContain('01/05/2026');
      expect(viText).toContain('Hạn: 29/02/2024');
      expect(viText).not.toContain('Từ buổi họp trước "Giao ban" ngày');
      expect(viText).toContain('Giao ban');

      const prepText = formatUpcomingPrepPlainText(
        makePrepItem({
          previousMeetingDate: '2026-02-30',
          openActions: [
            { title: 'Tác vụ ngày sai', dueDate: '2026-13-45' },
            { title: 'Tác vụ ngày nhuận', dueDate: '2024-02-29' },
          ],
        }),
        { locale: 'en' },
      );
      expect(prepText).not.toContain('2026-02-30');
      expect(prepText).not.toContain('2026-13-45');
      expect(prepText).toContain('- [ ] Tác vụ ngày sai\n');
      expect(prepText).toContain('- [ ] Tác vụ ngày nhuận (Due: 2024-02-29)');
    });

    it('guards extreme and non-finite nowMs values in vietnamDayForMs without throwing RangeError', () => {
      const today = vietnamToday();
      expect(vietnamDayForMs(1e20)).toBe(today);
      expect(vietnamDayForMs(-1e20)).toBe(today);
      expect(vietnamDayForMs(8_640_000_000_000_001)).toBe(today);
      expect(vietnamDayForMs(-8_640_000_000_000_001)).toBe(today);
      expect(vietnamDayForMs(8_640_000_000_000_000)).toBe(today);
      expect(vietnamDayForMs(Number.NaN)).toBe(today);
      expect(vietnamDayForMs(Number.POSITIVE_INFINITY)).toBe(today);
      expect(vietnamDayForMs(Number.NEGATIVE_INFINITY)).toBe(today);
      expect(vietnamDayForMs(Date.parse('2026-12-17T18:00:00.000Z'))).toBe('2026-12-18');
    });

    it('validates todayDay and guards invalid or out-of-range startsAt in isAgendaEventToday and getAgendaTimeStatus', () => {
      const validEvent = makeEvent({ startsAt: '2026-12-18T02:00:00.000Z' });
      expect(isAgendaEventToday(validEvent, '2026-12-18')).toBe(true);
      expect(isAgendaEventToday(validEvent, '2026-02-30')).toBe(false);
      expect(isAgendaEventToday(validEvent, '2026-13-45')).toBe(false);
      expect(isAgendaEventToday(validEvent, '')).toBe(false);
      expect(isAgendaEventToday(validEvent, 'not-a-day')).toBe(false);

      expect(isAgendaEventToday(makeEvent({ startsAt: '2026-02-30T02:00:00.000Z' }), '2026-03-02')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: '2026-02-30Z' }), '2026-03-02')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: '+275760-09-14T00:00:00.000Z' }), '2026-12-18')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: '+275760-09-13T00:00:00.000Z' }), '2026-12-18')).toBe(false);
      expect(isAgendaEventToday(makeEvent({ startsAt: 'invalid' }), '2026-12-18')).toBe(false);

      expect(
        getAgendaTimeStatus(
          '2026-02-30T02:00:00.000Z',
          '2026-02-30T03:00:00.000Z',
          Date.parse('2026-03-02T02:30:00.000Z'),
        ),
      ).toBeNull();
    });
  });

  describe('prototype-safe status label lookups', () => {
    it('does not leak Object.prototype methods for task, invoice, and contract statuses and omits blank fallbacks', () => {
      const brief = makeBrief({
        decisions: [],
        items: [
          {
            id: 'i-proto',
            title: 'Task prototype status',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'toString' as unknown as BriefFacts['items'][number]['taskStatus'],
            due: null,
          },
          {
            id: 'i-blank',
            title: 'Task blank status',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: '  \u200B  ' as unknown as BriefFacts['items'][number]['taskStatus'],
            due: null,
          },
        ],
        receivable: {
          partyId: PARTY_ID,
          openCount: 1,
          overdueCount: 0,
          openTotals: [{ currency: 'VND', amount: '5000000' }],
          overdueTotals: [],
          omittedCurrencyCount: 0,
          oldestOverdueDate: null,
          lastPaidDate: null,
          recentInvoices: [
            {
              id: INV_ID,
              number: 'HD-001',
              issuedOn: '2026-12-01',
              dueOn: '2026-12-20',
              total: '5000000',
              currency: 'VND',
              status: 'constructor' as unknown as NonNullable<BriefFacts['receivable']>['recentInvoices'][number]['status'],
            },
          ],
        },
        sign: {
          partyId: PARTY_ID,
          contracts: [
            {
              id: ENV_ID,
              title: 'Hợp đồng dịch vụ',
              status: '__proto__' as unknown as NonNullable<BriefFacts['sign']>['contracts'][number]['status'],
              signedCount: 1,
              signerCount: 2,
              expiresAt: null,
              completedAt: null,
            },
          ],
          obligations: [],
        },
      });

      const out = formatBriefPrepPlainText(brief, { locale: 'vi' });
      expect(out).not.toContain('native code');
      expect(out).not.toContain('function toString');
      expect(out).not.toContain('function Object');
      expect(out).not.toContain('[object Object]');
      expect(out).toContain('- [1] Task prototype status (Lan | toString)');
      expect(out).toContain('- [2] Task blank status (Lan)');
      expect(out).toContain('- [4] HD-001 (5.000.000 VND | Hạn: 20/12/2026 | constructor)');
      expect(out).toContain('- [5] Hợp đồng dịch vụ (__proto__ | Đã ký 1/2)');
    });
  });

  describe('UTF-16 surrogate hygiene, search sanitization, and decimal-string money formatting', () => {
    it('strips lone surrogates without fusing separated halves while preserving valid emoji pairs', () => {
      const brief = makeBrief({
        previous: {
          meetingId: PREV_MEETING_ID,
          title: 'Giao ban \uD83D\uDE00\uD800 tuần trước\uDC00',
          startedAt: '2026-12-11T02:00:00.000Z',
        },
        decisions: ['Chốt 🚀\uD83D\u200B\uDE00 và giữ nguyên 📌\uDE00\uD83D'],
        items: [],
      });

      const out = formatBriefPrepPlainText(brief, {
        locale: 'vi',
        eventTitle: 'Họp \uD83D\uDE80 khách\uD800 A\uDC00',
      });
      expect(out).toContain('Chuẩn bị cho buổi họp: Họp 🚀 khách A');
      expect(out).toContain('Từ buổi họp trước "Giao ban 😀 tuần trước" ngày 11/12/2026');
      expect(out).toContain('- [1] Chốt 🚀 và giữ nguyên 📌');
      expect(out).not.toMatch(/\p{Cs}/u);
    });

    it('sanitizes bidi/zero-width/lone-surrogate characters in search query and event title', () => {
      const event = makeEvent({
        title: 'Họp \u202Eđịnh\u200B kỳ khách\uD800 Á Châu ---',
        joinUrl: 'https://meet.google.com/secret-room',
      });

      expect(matchesUpcomingAgendaSearch(event, '\u200B\u202Ehop\u200C dinh ky\uD800')).toBe(true);
      expect(matchesUpcomingAgendaSearch(event, 'họp \u202Ekhách')).toBe(true);
      expect(matchesUpcomingAgendaSearch(event, '\u200B---\u202E')).toBe(true);
      expect(matchesUpcomingAgendaSearch(event, '\u200B\u202E\uD800')).toBe(true);
      expect(matchesUpcomingAgendaSearch(event, 'secret-room')).toBe(false);

      const events = [event];
      const prepMap = new Map<string, unknown>();
      const filteredBlankQuery = filterUpcomingAgendaEvents(events, {
        filter: 'all',
        query: '  \u200B\u202E\uD800  ',
        prepByAgendaId: prepMap,
      });
      expect(filteredBlankQuery).toEqual(events);
      expect(filteredBlankQuery).not.toBe(events);
    });

    it('formats decimal-string money cleanly without trailing spaces or float rounding', () => {
      const brief = makeBrief({
        decisions: [],
        supplier: {
          partyId: PARTY_ID,
          payableCount: 2,
          payableTotals: [
            { currency: '  \u200B  ', amount: '15000000' },
            { currency: 'VND\u202E', amount: '99999999999999999.75' },
          ],
          omittedCurrencyCount: 0,
          oldestPayableDate: null,
          recentBills: [
            {
              id: BILL_ID,
              number: 'HD-NCC-1',
              date: '2026-12-10',
              total: '15000000',
              currency: '',
              paid: false,
            },
          ],
        },
      });

      const out = formatBriefPrepPlainText(brief, { locale: 'vi' });
      expect(out).toContain('Cần trả: 15.000.000, 99.999.999.999.999.999,75 VND (2 hóa đơn chưa trả)');
      expect(out).toContain('- [2] HD-NCC-1 (10/12/2026 | 15.000.000 | Chưa trả)');
      expect(out).not.toContain('15.000.000 ,');
      expect(out).not.toContain('15.000.000  |');
    });
  });

  describe('case-insensitive member and prepByAgendaId lookups with shallow-copy fast paths', () => {
    it('resolves mixed-case member UUIDs in O(N+M) and falls back to email when displayName cleans to empty', () => {
      const brief = makeBrief({
        decisions: [],
        items: [
          {
            id: 'i-1',
            title: 'Gửi hợp đồng',
            who: 'Fallback Lan',
            whoUserId: `  ${USER_LAN.toUpperCase()}  `,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'in_progress',
            due: null,
          },
          {
            id: 'i-2',
            title: 'Đối chiếu công nợ',
            who: 'Fallback Nam',
            whoUserId: USER_NAM.toLowerCase(),
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: true,
            taskStatus: 'todo',
            due: null,
          },
        ],
      });

      const members = [
        { userId: USER_LAN.toLowerCase(), displayName: 'Chị Lan', email: 'lan@example.com' },
        { userId: USER_NAM.toUpperCase(), displayName: '  \u200B  ', email: 'nam@example.com' },
      ];

      const out = formatBriefPrepPlainText(brief, { locale: 'vi', members });
      expect(out).toContain('- [1] Gửi hợp đồng (Chị Lan | Đang làm)');
      expect(out).toContain('- [2] Đối chiếu công nợ (nam@example.com | Chưa làm)');
    });

    it('matches mixed-case prepByAgendaId keys, rejects blank IDs, and returns shallow copies on all filters', () => {
      const evMixed = makeEvent({ id: 'abc-DEF-123', meetingId: null });
      const evBlank = makeEvent({ id: '   \u200B   ', meetingId: null });
      const evRecorded = makeEvent({ id: 'ABC-def-123', meetingId: 'm-1' });
      const prepMap = new Map<string, AgendaPrepItem>([
        ['  ABC-Def-123  ', makePrepItem({ agendaId: 'ABC-Def-123' })],
        ['', makePrepItem({ agendaId: '' })],
        ['   ', makePrepItem({ agendaId: '   ' })],
      ]);

      expect(matchesUpcomingAgendaFilter(evMixed, 'hasPrep', prepMap, '2026-12-18')).toBe(true);
      expect(matchesUpcomingAgendaFilter(evBlank, 'hasPrep', prepMap, '2026-12-18')).toBe(false);
      expect(matchesUpcomingAgendaFilter(evRecorded, 'hasPrep', prepMap, '2026-12-18')).toBe(false);

      const events = [evMixed, evBlank, evRecorded];
      expect(countUpcomingAgendaItems(events, prepMap, '2026-12-18')).toEqual({
        all: 3,
        today: 3,
        hasPrep: 1,
        unrecorded: 2,
      });

      expect(
        filterUpcomingAgendaEvents(events, {
          filter: 'hasPrep',
          prepByAgendaId: prepMap,
          todayDay: '2026-12-18',
        }).map((e) => e.id),
      ).toEqual(['abc-DEF-123']);

      // Shallow copy on 'all' prevents caller mutations from leaking into source arrays (#11317).
      const allUpcoming = filterUpcomingAgendaEvents(events, {
        filter: 'all',
        query: '',
        prepByAgendaId: prepMap,
        todayDay: '2026-12-18',
      });
      expect(allUpcoming).toEqual(events);
      expect(allUpcoming).not.toBe(events);

      const todayItems = [{ event: evMixed, brief: makeBrief() }];
      const allToday = filterTodayAgendaItems(todayItems, 'all');
      expect(allToday).toEqual(todayItems);
      expect(allToday).not.toBe(todayItems);
    });
  });

  describe('Vy freshness, citation bounds, numeric count normalization, and blank title safety', () => {
    it('rejects empty or whitespace pageKey in isBriefAnswerFresh', () => {
      const answer: BriefAnswer = {
        state: 'written',
        errorCode: null,
        sentences: [{ text: 'Tóm tắt ngắn.', facts: [1] }],
        dropped: 0,
        factsKey: '',
      };
      expect(isBriefAnswerFresh(answer, '')).toBe(false);
      expect(isBriefAnswerFresh({ ...answer, factsKey: '   ' }, '   ')).toBe(false);
    });

    it('skips blank Vy sentences, omits empty Vy heading, and filters citation bounds cleanly', () => {
      const brief = makeBrief({
        decisions: ['Chốt điều khoản 1', 'Chốt điều khoản 2'],
      });
      const lines = briefLines(brief);
      const pageKey = factsKeyOf(lines.map((l) => l.text));

      // All sentences blank -> Vy heading completely omitted.
      const allBlankAnswer: BriefAnswer = {
        state: 'written',
        errorCode: null,
        sentences: [
          { text: '   \u200B\uD800  ', facts: [1] },
          { text: '\n\t', facts: [2] },
        ],
        dropped: 0,
        factsKey: pageKey,
      };
      const outNoVy = formatBriefPrepPlainText(brief, {
        locale: 'vi',
        vyAnswer: allBlankAnswer,
      });
      expect(outNoVy).not.toContain('Vy tóm tắt');

      // Mixed valid + blank sentences and dirty citation indices; sentences with zero valid citations are dropped.
      const mixedAnswer: BriefAnswer = {
        state: 'written',
        errorCode: null,
        sentences: [
          { text: '  \u200B  ', facts: [1] },
          { text: 'Đã thống nhất hai điều khoản.', facts: [0, -1, 1, 1, 1.5, Number.NaN, 2, 99] },
          { text: 'Cần xác nhận lịch ký.', facts: [0, -5, 999] },
        ],
        dropped: 0,
        factsKey: pageKey,
      };
      const outWithVy = formatBriefPrepPlainText(brief, {
        locale: 'vi',
        vyAnswer: mixedAnswer,
      });
      expect(outWithVy).toContain('Vy tóm tắt (bản nháp):');
      expect(outWithVy).toContain('- Đã thống nhất hai điều khoản. (Căn cứ: 1, 2)');
      expect(outWithVy).not.toContain('Cần xác nhận lịch ký.');
      expect(outWithVy).not.toContain('(Căn cứ: )');
      expect(outWithVy).not.toContain('99');

      // All sentences having only out-of-range citations -> Vy heading omitted completely.
      const ungroundedAnswer: BriefAnswer = {
        state: 'written',
        errorCode: null,
        sentences: [{ text: 'Tóm tắt không có căn cứ hợp lệ.', facts: [0, 999] }],
        dropped: 0,
        factsKey: pageKey,
      };
      const outUngrounded = formatBriefPrepPlainText(brief, {
        locale: 'vi',
        vyAnswer: ungroundedAnswer,
      });
      expect(outUngrounded).not.toContain('Vy tóm tắt');
      expect(outUngrounded).not.toContain('Tóm tắt không có căn cứ hợp lệ.');
    });

    it('normalizes NaN, Infinity, and negative counts, avoids double spaces on empty totals, and skips blank titles', () => {
      const brief = makeBrief({
        decisions: [],
        items: [
          {
            id: 'i-blank-title',
            title: '   \u200B\uD800  ',
            who: 'Lan',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
        ],
        deals: [
          {
            id: DEAL_ID,
            title: '   ',
            stage: 'Báo giá',
            amount: '10000000',
            expectedClose: null,
          },
        ],
        supplier: {
          partyId: PARTY_ID,
          payableCount: Number.POSITIVE_INFINITY,
          payableTotals: [{ currency: '', amount: '   ' }],
          omittedCurrencyCount: Number.POSITIVE_INFINITY,
          oldestPayableDate: null,
          recentBills: [],
        },
        receivable: {
          partyId: PARTY_ID,
          openCount: Number.POSITIVE_INFINITY,
          overdueCount: -1,
          openTotals: [{ currency: '  ', amount: '' }],
          overdueTotals: [{ currency: 'VND', amount: '1000000' }],
          omittedCurrencyCount: Number.NaN,
          oldestOverdueDate: null,
          lastPaidDate: null,
          recentInvoices: [],
        },
        sign: {
          partyId: PARTY_ID,
          contracts: [
            {
              id: ENV_ID,
              title: '   \u200B  ',
              status: 'sent',
              signedCount: 1,
              signerCount: 2,
              expiresAt: null,
              completedAt: null,
            },
            {
              id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a63',
              title: 'Hợp đồng nguyên tắc',
              status: 'in_progress',
              signedCount: Number.NaN,
              signerCount: -3,
              expiresAt: null,
              completedAt: null,
            },
          ],
          obligations: [
            {
              envelopeId: ENV_ID,
              title: '  \uD800  ',
              expiryDate: null,
              renewalNoticeDate: null,
              autoRenew: false,
              contractValue: '1000000',
              currency: 'VND',
              pendingCount: 2,
              overdueCount: 0,
              pendingItems: [],
            },
            {
              envelopeId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a64',
              title: 'Nghĩa vụ gia hạn',
              expiryDate: null,
              renewalNoticeDate: null,
              autoRenew: false,
              contractValue: null,
              currency: 'VND',
              pendingCount: Number.POSITIVE_INFINITY,
              overdueCount: 0,
              pendingItems: [],
            },
          ],
        },
      });

      const out = formatBriefPrepPlainText(brief, { locale: 'vi' });
      expect(out).not.toContain('NaN');
      expect(out).not.toContain('Infinity');
      expect(out).not.toContain('-3');
      expect(out).not.toContain('-1');
      expect(out).not.toContain('  (');
      expect(out).not.toContain('Cần trả:  (');
      expect(out).not.toContain('Phải thu:  (');
      expect(out).not.toContain('Việc còn dở:');
      expect(out).not.toContain('Deal đang mở');
      expect(out).toContain('Cần trả (0 hóa đơn chưa trả)');
      expect(out).toContain('Phải thu (0 hóa đơn chưa thu)');
      expect(out).toContain('Hợp đồng nguyên tắc (Đang ký | Đã ký 0/0)');
      expect(out).toContain('Nghĩa vụ gia hạn');
      expect(out).not.toContain('nghĩa vụ chờ xử lý');
    });
  });
});
