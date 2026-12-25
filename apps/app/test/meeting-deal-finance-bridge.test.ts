// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Deal-Stalled Meeting Risk Signal and Payment Promise -> Finance Bridge (#12445):
// Vietnam UTC+7 day thresholds, closed-deal guards, @ludy/l10n-vn Decimal money parsing,
// non-VND currency safety, real-calendar due dates, negation/internal-reminder exclusions,
// ADR-0047 draft/published visibility, and VI/EN copy guardrails.
import { describe, expect, it } from 'vitest';
import type { ActionItemView, MeetingLink, MeetingResults } from '@ludy/kernel-contract';
import {
  DEAL_FINANCE_BRIDGE_COPY,
  buildDealFollowUpEmailStarter,
  buildPaymentPromiseInvoiceSearch,
  evaluateDealMeetingRisk,
  extractMeetingPaymentPromises,
  extractPaymentDueDate,
  parseMeetingMoneyAmount,
  resolveBridgeLocale,
  toVietnamCalendarDay,
  vietnamDaysBetween,
  type DealRiskSnapshot,
} from '../src/lib/meeting-deal-finance-bridge.ts';
import {
  buildMeetingEcosystemHubModel,
  safeReadInstalledModules,
} from '../src/lib/meeting-ecosystem-hub.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000010';
const DEAL_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '00000000-0000-4000-8000-000000000099';
const RESULT_ID_PUB = '66666666-6666-4666-8666-666666666662';
const RESULT_ID_DRAFT = '66666666-6666-4666-8666-666666666661';

function makeDeal(over: Partial<DealRiskSnapshot> = {}): DealRiskSnapshot {
  return {
    id: DEAL_ID,
    partyId: PARTY_ID,
    partyName: 'Công ty Minh Anh',
    title: 'Gói ERP Q1',
    stageKind: 'open',
    expectedClose: '2026-12-31',
    updatedAt: '2026-12-20T03:00:00.000Z',
    closedAt: null,
    ...over,
  };
}

function makeItem(over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    updatedAt: '2026-12-24T08:00:00.000Z',
    stage: 'published',
    status: 'suggested',
    title: 'Khách hàng cam kết chuyển khoản 25.000.000 đ trước 30/12/2026',
    who: 'Lan',
    whoUserId: null,
    when: '30/12/2026',
    whenDate: '2026-12-30',
    transcriptSeconds: 42,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...over,
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    draft: null,
    published: null,
    items: [],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

function makeLink(over: Partial<MeetingLink>): MeetingLink {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    meetingId: MEETING_ID,
    kind: 'deal',
    targetId: DEAL_ID,
    label: 'Gói ERP Q1',
    createdBy: USER_ID,
    createdAt: '2026-12-20T03:00:00.000Z',
    ...over,
  };
}

describe('meeting-deal-finance-bridge pure engine (#12445)', () => {
  describe('Vietnam UTC+7 calendar day boundaries', () => {
    it('projects UTC timestamps accurately into Asia/Ho_Chi_Minh (UTC+7) calendar days', () => {
      // 2026-12-21T16:30:00Z = 2026-12-21 23:30 +07 (Dec 21 in VN)
      expect(toVietnamCalendarDay('2026-12-21T16:30:00.000Z')).toBe('2026-12-21');
      // 2026-12-21T17:30:00Z = 2026-12-22 00:30 +07 (Dec 22 in VN)
      expect(toVietnamCalendarDay('2026-12-21T17:30:00.000Z')).toBe('2026-12-22');
      expect(vietnamDaysBetween('2026-12-21', '2026-12-24')).toBe(3);
      expect(vietnamDaysBetween('2026-12-22', '2026-12-24')).toBe(2);
      expect(toVietnamCalendarDay('2026-02-30')).toBeNull();
    });
  });

  describe('evaluateDealMeetingRisk', () => {
    // 2026-12-24 07:15 +07
    const NOW = new Date('2026-12-24T00:15:00.000Z');

    it('ALWAYS returns risk: none for won, lost, or closed deals regardless of stale meetings or past close date', () => {
      for (const closedDeal of [
        makeDeal({ stageKind: 'won', expectedClose: '2026-12-01' }),
        makeDeal({ stageKind: 'lost', expectedClose: '2026-12-01' }),
        makeDeal({ stageKind: 'open', closedAt: '2026-12-22T05:00:00.000Z', expectedClose: '2026-12-01' }),
      ]) {
        const res = evaluateDealMeetingRisk({
          deal: closedDeal,
          meetings: [
            {
              meetingId: MEETING_ID,
              title: 'Họp chốt giá',
              startedAt: '2026-12-10T03:00:00.000Z',
              openItems: 4,
              publishedSummary: 'Khách phản đối giá cao, vượt ngân sách',
            },
          ],
          now: NOW,
        });
        expect(res.risk).toBe('none');
        expect(res.reasons).toEqual([]);
      }
    });

    it('detects no_next_step_after_meeting at >= 3 Vietnam calendar days when openItems === 0 and deal not updated since meeting', () => {
      // Meeting at Dec 21 23:30 +07 -> 3 VN calendar days before Dec 24 07:15 +07
      const stalled = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-21T16:30:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Demo sản phẩm',
            startedAt: '2026-12-21T16:30:00.000Z',
            openItems: 0,
          },
        ],
        now: NOW,
      });
      expect(stalled.risk).toBe('warning');
      expect(stalled.reasons).toEqual(['no_next_step_after_meeting']);
      expect(stalled.daysSinceLatestMeeting).toBe(3);

      // Meeting at Dec 22 00:30 +07 -> only 2 VN calendar days ago -> does NOT trigger no_next_step_after_meeting
      const onlyTwoDays = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-20T03:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Demo sản phẩm',
            startedAt: '2026-12-21T17:30:00.000Z',
            openItems: 0,
          },
        ],
        now: NOW,
      });
      expect(onlyTwoDays.risk).toBe('none');

      // Deal updated AFTER latest meeting -> cleared
      const updatedAfter = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-22T02:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Demo sản phẩm',
            startedAt: '2026-12-20T03:00:00.000Z',
            openItems: 0,
          },
        ],
        now: NOW,
      });
      expect(updatedAfter.risk).toBe('none');
    });

    it('detects unclosed_meeting_actions when openItems > 0 after >= 2 Vietnam days', () => {
      const res = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-23T08:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Họp kỹ thuật',
            startedAt: '2026-12-22T02:00:00.000Z',
            openItems: 2,
          },
        ],
        now: NOW,
      });
      expect(res.risk).toBe('warning');
      expect(res.reasons).toEqual(['unclosed_meeting_actions']);
      expect(res.totalOpenItems).toBe(2);

      // 1 day old with open items -> not yet stalled
      const freshOpen = evaluateDealMeetingRisk({
        deal: makeDeal(),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Họp hôm qua',
            startedAt: '2026-12-23T02:00:00.000Z',
            openItems: 2,
          },
        ],
        now: NOW,
      });
      expect(freshOpen.risk).toBe('none');
    });

    it('detects unresolved_pricing_objection from published summary/decisions only when unresolved and no confirmed next step', () => {
      const unresolved = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-24T00:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Trao đổi báo giá',
            startedAt: '2026-12-24T00:00:00.000Z',
            openItems: 0,
            publishedSummary: 'Khách hàng cho rằng chi phí cao và vượt ngân sách quý 1.',
            publishedDecisions: ['Chưa chốt giá gói nâng cao'],
          },
        ],
        now: NOW,
      });
      expect(unresolved.risk).toBe('warning');
      expect(unresolved.reasons).toContain('unresolved_pricing_objection');

      // Resolved pricing agreement clears the objection signal
      const resolved = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-24T00:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Trao đổi báo giá',
            startedAt: '2026-12-24T00:00:00.000Z',
            openItems: 0,
            publishedSummary: 'Ban đầu khách nói giá cao nhưng hai bên đã chốt giá và xác nhận báo giá.',
          },
        ],
        now: NOW,
      });
      expect(resolved.risk).toBe('none');

      // Negated resolution phrase ("không đồng ý giá") MUST NOT clear the objection signal
      const negatedResolution = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-24T00:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Trao đổi báo giá',
            startedAt: '2026-12-24T00:00:00.000Z',
            openItems: 0,
            publishedSummary: 'Khách nói giá cao và không đồng ý giá đề xuất.',
          },
        ],
        now: NOW,
      });
      expect(negatedResolution.risk).toBe('warning');
      expect(negatedResolution.reasons).toContain('unresolved_pricing_objection');

      // Positive/neutral phrases ("đánh giá cao", "chuyên gia cao cấp", "cân nhắc gia hạn hợp đồng", "không có vướng mắc về giá") MUST NOT trigger pricing objection
      const healthyReview = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-24T00:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Họp đánh giá sản phẩm',
            startedAt: '2026-12-24T00:00:00.000Z',
            openItems: 0,
            publishedSummary:
              'Khách đánh giá cao sản phẩm, không có vướng mắc về giá và đang cân nhắc gia hạn hợp đồng năm tới.',
            publishedDecisions: ['Bố trí chuyên gia cao cấp hỗ trợ triển khai'],
          },
        ],
        now: NOW,
      });
      expect(healthyReview.risk).toBe('none');

      // Bounded negation window on resolution ("chưa thể đồng ý giá", "not yet agreed on price") MUST keep pricing objection active
      for (const unresolvedSummary of [
        'Giá cao, khách chưa thể đồng ý giá.',
        'Product is too expensive, client has not yet agreed on price.',
      ]) {
        const stillUnresolved = evaluateDealMeetingRisk({
          deal: makeDeal({ updatedAt: '2026-12-24T00:00:00.000Z' }),
          meetings: [
            {
              meetingId: MEETING_ID,
              title: 'Họp giá',
              startedAt: '2026-12-24T00:00:00.000Z',
              openItems: 0,
              publishedSummary: unresolvedSummary,
            },
          ],
          now: NOW,
        });
        expect(stillUnresolved.reasons).toContain('unresolved_pricing_objection');
      }

      // Multi-line summaries preserve line breaks before clause splitting so negation does not leak across lines
      const multilineObjection = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-24T00:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Họp giá nhiều dòng',
            startedAt: '2026-12-24T00:00:00.000Z',
            openItems: 0,
            publishedSummary: 'Khách chưa quyết định\nGiá cao',
          },
        ],
        now: NOW,
      });
      expect(multilineObjection.reasons).toContain('unresolved_pricing_objection');

      const multilineResolution = evaluateDealMeetingRisk({
        deal: makeDeal({ updatedAt: '2026-12-24T00:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Họp giá nhiều dòng đã chốt',
            startedAt: '2026-12-24T00:00:00.000Z',
            openItems: 0,
            publishedSummary: 'Ban đầu thấy giá hơi cao\nChưa chốt phạm vi\nĐã chốt giá',
          },
        ],
        now: NOW,
      });
      expect(multilineResolution.risk).toBe('none');

      // Causal/contrastive refusal caused by price ("chưa đồng ý vì giá cao", "chưa ký vì giá cao") MUST trigger pricing objection
      for (const causalRefusal of [
        'Khách chưa đồng ý vì giá cao',
        'Khách chưa ký vì giá cao',
        'Client has not signed because too expensive',
        'Client did not approve due to pricing concern',
      ]) {
        const causalRisk = evaluateDealMeetingRisk({
          deal: makeDeal({ updatedAt: '2026-12-24T00:00:00.000Z' }),
          meetings: [
            {
              meetingId: MEETING_ID,
              title: 'Họp đàm phán giá',
              startedAt: '2026-12-24T00:00:00.000Z',
              openItems: 0,
              publishedSummary: causalRefusal,
            },
          ],
          now: NOW,
        });
        expect(causalRisk.reasons).toContain('unresolved_pricing_objection');
      }
    });

    it('escalates past_expected_close to high risk and ignores expectedClose equal to Vietnam today', () => {
      const pastClose = evaluateDealMeetingRisk({
        deal: makeDeal({ expectedClose: '2026-12-22', updatedAt: '2026-12-23T10:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Họp cuối tuần',
            startedAt: '2026-12-23T03:00:00.000Z',
            openItems: 0,
          },
        ],
        now: NOW,
      });
      expect(pastClose.risk).toBe('high');
      expect(pastClose.reasons).toEqual(['past_expected_close']);
      expect(pastClose.daysPastExpectedClose).toBe(2);

      const dueToday = evaluateDealMeetingRisk({
        deal: makeDeal({ expectedClose: '2026-12-24', updatedAt: '2026-12-23T10:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Họp hôm qua',
            startedAt: '2026-12-23T03:00:00.000Z',
            openItems: 0,
          },
        ],
        now: NOW,
      });
      expect(dueToday.risk).toBe('none');
    });

    it('localizes suggestedTaskTitle via input.locale or optional second locale param, defaulting to vi (#12494)', () => {
      const baseInput = {
        deal: makeDeal({ updatedAt: '2026-12-20T03:00:00.000Z' }),
        meetings: [
          {
            meetingId: MEETING_ID,
            title: 'Q1 ERP Demo',
            startedAt: '2026-12-20T03:00:00.000Z',
            openItems: 0,
          },
        ],
        now: NOW,
      };

      const defaultVi = evaluateDealMeetingRisk(baseInput);
      expect(defaultVi.suggestedTaskTitle).toBe('Theo sát sau cuộc họp: Q1 ERP Demo');

      const fromInputEn = evaluateDealMeetingRisk({ ...baseInput, locale: 'en' });
      expect(fromInputEn.suggestedTaskTitle).toBe('Follow up after meeting: Q1 ERP Demo');

      const fromParamEn = evaluateDealMeetingRisk(baseInput, 'en');
      expect(fromParamEn.suggestedTaskTitle).toBe('Follow up after meeting: Q1 ERP Demo');

      const paramOverridesInput = evaluateDealMeetingRisk({ ...baseInput, locale: 'vi' }, 'en');
      expect(paramOverridesInput.suggestedTaskTitle).toBe('Follow up after meeting: Q1 ERP Demo');

      const emptyTitleEn = evaluateDealMeetingRisk(
        {
          ...baseInput,
          meetings: [{ meetingId: MEETING_ID, title: '   ', startedAt: '2026-12-20T03:00:00.000Z', openItems: 0 }],
        },
        'en',
      );
      expect(emptyTitleEn.suggestedTaskTitle).toBe('Follow up after meeting');
    });
  });

  describe('parseMeetingMoneyAmount (@ludy/l10n-vn Decimal safety)', () => {
    it.each([
      ['Chuyển khoản 25.000.000 đ trước thứ Sáu', '25000000', 'VND', false],
      ['Đặt cọc 25.000.000,50 đ ngay hôm nay', '25000000.5', 'VND', false],
      ['Cam kết thanh toán 50 triệu đồng', '50000000', 'VND', false],
      ['Tạm ứng 50 triệu đợt 1', '50000000', 'VND', false],
      ['Thanh toán 1,5 tỷ trước cuối tháng', '1500000000', 'VND', false],
      ['Khách cam kết thanh toán 0,125 tỷ', '125000000', 'VND', false],
      ['Khách cam kết thanh toán 0.125 tỷ', '125000000', 'VND', false],
      ['Khách hẹn thanh toán ngày 15 200 triệu', '200000000', 'VND', false],
      ['Khách cam kết thanh toán trước ngày 30 500 triệu', '500000000', 'VND', false],
      ['Khách sẽ chuyển khoản 50 triệu VCB', '50000000', 'VND', false],
      ['Will transfer 15,000,000 VND by Friday', '15000000', 'VND', false],
      ['Will transfer 15,000,000.25 VND', '15000000.25', 'VND', false],
      ['Thanh toán 500 nghìn vào thứ Hai', '500000', 'VND', false],
      ['Chuyển khoản 500k đặt cọc', '500000', 'VND', false],
      ['Client will pay 500 USD deposit', '500', 'USD', true],
      ['Promise to wire $1,250.50 by 30/12/2026', '1250.5', 'USD', true],
      ['Cam kết chuyển khoản 1,5 triệu USD', '1500000', 'USD', true],
      ['Cam kết chuyển khoản 1,5 triệu USD.', '1500000', 'USD', true],
      ['Cam kết chuyển khoản 1,5 triệu USD, trước 30/12', '1500000', 'USD', true],
      ['Thanh toán 1,5 triệu USD/tháng', '1500000', 'USD', true],
      ['Client will wire $1.5 million.', '1500000', 'USD', true],
      ['Will remit 300 EUR next week', '300', 'EUR', true],
      ['Cam kết thanh toán 2 triệu euro.', '2000000', 'EUR', true],
      ['Chuyển khoản 5 triệu yên trước cuối tháng', '5000000', 'JPY', true],
      ['Cam kết chuyển khoản 1,5 triệu KRW', '1500000', 'KRW', true],
      ['Thanh toán VND 25 000 000.', '25000000', 'VND', false],
      ['Chuyển khoản 50 triệu.', '50000000', 'VND', false],
      ['Đặt cọc 25.000.000 đ, trước 30/12', '25000000', 'VND', false],
      ['Cam kết thanh toán 1 tỷ 200 triệu trước quý 2', '1200000000', 'VND', false],
      ['Cam kết thanh toán 1tỷ200tr trước quý 2', '1200000000', 'VND', false],
      ['Đặt cọc 2tr5 trước thứ Sáu', '2500000', 'VND', false],
      ['Cam kết thanh toán 1 tỷ 2', '1200000000', 'VND', false],
      ['Cam kết thanh toán 1 tỷ 2 trước 30/12', '1200000000', 'VND', false],
      ['Cam kết thanh toán 1tỷ2', '1200000000', 'VND', false],
      ['Cam kết thanh toán 50 triệu 2 bên thống nhất', '50000000', 'VND', false],
      ['Thanh toán 1 triệu 500 nghìn đồng', '1500000', 'VND', false],
      ['Cam kết thanh toán 1 tỷ rưỡi', '1500000000', 'VND', false],
      ['Cam kết thanh toán 2 triệu rưởi', '2500000', 'VND', false],
      ['Khách cam kết thanh toán 1 tỷ 2 sau khi nghiệm thu', '1200000000', 'VND', false],
      ['Khách đợt 1 đồng ý thanh toán 50 triệu', '50000000', 'VND', false],
      ['Khách cam kết thanh toán đợt 1 500 triệu', '500000000', 'VND', false],
      ['Khách cam kết thanh toán đợt 2 300 triệu', '300000000', 'VND', false],
      ['Thanh toán đợt 1 500 000 VND', '500000', 'VND', false],
      ['Tháng 12 đồng ý chuyển khoản 50 triệu', '50000000', 'VND', false],
      ['Cam kết chuyển khoản 50 nghìn tệ', '50000', 'CNY', true],
      ['Cam kết chuyển khoản 2 triệu nhân dân tệ', '2000000', 'CNY', true],
      ['Cam kết thanh toán 2 triệu bảng Anh', '2000000', 'GBP', true],
      ['Client will remit 5 million RUB', '5000000', 'RUB', true],
      ['Client will remit 5 million XOF', '5000000', 'XOF', true],
      ['Client will pay 5 million xof', '5000000', 'XOF', true],
      ['Client will pay xof 5 million', '5000000', 'XOF', true],
      ['Client will pay 50 million all upfront', '50000000', 'VND', false],
      ['Client will pay RMB 5 million by 30/12/2026', '5000000', 'CNY', true],
      ['Client will pay HK$5 million by 30/12/2026', '5000000', 'HKD', true],
      ['Cam kết chuyển khoản 50 triệu đôla', '50000000', 'USD', true],
      ['Client will pay XOF 5 million by 30/12/2026', '5000000', 'XOF', true],
    ] as const)('parses "%s" cleanly into exact decimal string %s %s', (text, expectedAmount, expectedCurrency, expectedNonVnd) => {
      const parsed = parseMeetingMoneyAmount(text);
      expect(parsed).toEqual({
        amount: expectedAmount,
        currency: expectedCurrency,
        isNonVnd: expectedNonVnd,
      });
    });

    it('rejects <= 0, negative, scientific, malformed, unresolvable shorthand tails, > 999999999999, and bare non-money numbers', () => {
      expect(parseMeetingMoneyAmount('Thanh toán 0 VND')).toBeNull();
      expect(parseMeetingMoneyAmount('Thanh toán -25.000.000 đ')).toBeNull();
      expect(parseMeetingMoneyAmount('Thanh toán âm 50 triệu')).toBeNull();
      expect(parseMeetingMoneyAmount('Will pay -500 USD')).toBeNull();
      expect(parseMeetingMoneyAmount('Đặt cọc 2tr50')).toBeNull();
      expect(parseMeetingMoneyAmount('Đặt cọc 1,5tr2')).toBeNull();
      expect(parseMeetingMoneyAmount('Cam kết thanh toán 1 tỷ 250')).toBeNull();
      expect(parseMeetingMoneyAmount('Cam kết thanh toán 1 tỷ 250 sau khi nghiệm thu')).toBeNull();
      expect(parseMeetingMoneyAmount('Cam kết thanh toán 1 tỷ hai trăm triệu')).toBeNull();
      expect(parseMeetingMoneyAmount('Cam kết thanh toán 1 tỷ 2 trăm triệu')).toBeNull();
      expect(parseMeetingMoneyAmount('Cam kết thanh toán 1,250 triệu')).toBeNull();
      expect(parseMeetingMoneyAmount('Thanh toán 1e6 VND')).toBeNull();
      expect(parseMeetingMoneyAmount('Thanh toán 25..000 đ')).toBeNull();
      expect(parseMeetingMoneyAmount('Thanh toán 1,2,3 USD')).toBeNull();
      expect(parseMeetingMoneyAmount('Thanh toán 1.000.000.000.000 VND')).toBeNull();
      expect(parseMeetingMoneyAmount('Cam kết thanh toán 1.500 tỷ')).toBeNull();
      expect(parseMeetingMoneyAmount('Thanh toán đợt 1 ngày 15/01')).toBeNull();
      expect(parseMeetingMoneyAmount('Hợp đồng công suất 100kW')).toBeNull();
    });
  });

  describe('extractPaymentDueDate (real calendar validation)', () => {
    it('extracts yyyy-mm-dd, dd/mm/yyyy, ngay D thang M, and dd/mm with rollover', () => {
      expect(extractPaymentDueDate('Pay by 2026-12-30', '2026-12-24')).toBe('2026-12-30');
      expect(extractPaymentDueDate('Chuyển khoản trước 30/12/2026', '2026-12-24')).toBe('2026-12-30');
      expect(extractPaymentDueDate('Thanh toán ngày 15 tháng 1 năm 2027', '2026-12-24')).toBe('2027-01-15');
      expect(extractPaymentDueDate('Thanh toán ngày 15 tháng 1', '2026-12-24')).toBe('2027-01-15');
      expect(extractPaymentDueDate('Đặt cọc trước 28/12', '2026-12-24')).toBe('2026-12-28');
      expect(extractPaymentDueDate('Đặt cọc trước 10/01', '2026-12-24')).toBe('2027-01-10');
      expect(
        extractPaymentDueDate('Hợp đồng ký 20/12/2026, cam kết thanh toán trước 30/12/2026', '2026-12-24'),
      ).toBe('2026-12-30');
    });

    it('rejects impossible calendar dates, mixed separators, and installment fractions instead of rolling them silently', () => {
      expect(extractPaymentDueDate('Pay by 2026-02-30', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Chuyển khoản 31/02/2026', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Chuyển khoản 31/04/2026', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Chuyển khoản 29/02', '2026-01-15')).toBeNull();
      expect(extractPaymentDueDate('Đặt cọc trước 29/02', '2027-12-24')).toBe('2028-02-29');
      expect(extractPaymentDueDate('Thanh toán định kỳ 30/12/2026', '2026-12-24')).toBe('2026-12-30');
      expect(extractPaymentDueDate('Thanh toán theo hợp đồng ký ngày 20/12', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Thanh toán trước 10/12-2026', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Thanh toán đợt 1/3 giá trị hợp đồng', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Đặt cọc 1/2 giá trị hợp đồng', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Khách sẽ trả trước 1/3 giá trị hợp đồng', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Khách sẽ trả trước 1/3', '2026-12-24')).toBeNull();
      expect(extractPaymentDueDate('Khách sẽ trả trước ngày 1/3', '2026-12-24')).toBe('2027-03-01');
      expect(extractPaymentDueDate('Khách sẽ thanh toán trước 30/12 số tiền 50 triệu', '2026-12-24')).toBe('2026-12-30');
      expect(extractPaymentDueDate('Khách sẽ thanh toán trước 5/9', '2026-12-24')).toBe('2027-09-05');
    });
  });

  describe('extractMeetingPaymentPromises (ADR-0047 + negation & chase-reminder guards)', () => {
    it('extracts VI/EN commitments strictly from published decisions and action items', () => {
      const results = makeResults({
        published: {
          id: RESULT_ID_PUB,
          feature: 'meetings.summary',
          stage: 'published',
          summary: 'Tóm tắt chung',
          decisions: [
            'Khách hàng cam kết thanh toán 50 triệu trước ngày 30/12/2026',
            'Client promised to pay 500 USD by 2027-01-10',
          ],
          tainted: false,
          updatedAt: '2026-12-24T03:00:00.000Z',
        },
        items: [
          makeItem({
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
            stage: 'published',
            status: 'suggested',
            title: 'Đặt cọc đợt 1: 15,000,000 VND',
            whenDate: '2026-12-28',
          }),
          makeItem({
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
            stage: 'published',
            status: 'dismissed',
            title: 'Cam kết thanh toán 99 triệu (đã hủy)',
          }),
        ],
      });

      const out = extractMeetingPaymentPromises({
        results,
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(out.hasUnpublishedDraftPromises).toBe(false);
      expect(out.promises).toHaveLength(3);
      expect(out.promises[0]).toMatchObject({
        amount: '50000000',
        currency: 'VND',
        isNonVnd: false,
        dueDate: '2026-12-30',
      });
      expect(out.promises[1]).toMatchObject({
        amount: '500',
        currency: 'USD',
        isNonVnd: true,
        dueDate: '2027-01-10',
      });
      expect(out.promises[2]).toMatchObject({
        amount: '15000000',
        currency: 'VND',
        isNonVnd: false,
        dueDate: '2026-12-28',
      });
    });

    it('strictly excludes negated/refused payment phrases, completed past payments, and internal chase reminders', () => {
      const results = makeResults({
        published: {
          id: RESULT_ID_PUB,
          feature: 'meetings.summary',
          stage: 'published',
          summary: '',
          decisions: [
            'Khách hàng không thanh toán 50 triệu trong tháng này',
            'Khách hàng không cam kết thanh toán 50 triệu',
            'Khách không chắc chắn sẽ thanh toán 50 triệu trước 30/12',
            'Khách không kịp thanh toán 50 triệu trước 30/12',
            'Khách chưa cam kết sẽ thanh toán 50 triệu',
            'Khách chưa chắc sẽ thanh toán 50 triệu',
            'Khách chưa xác nhận chuyển khoản 50 triệu',
            'Khách không đồng ý sẽ chuyển khoản 50 triệu',
            'Khách không cần đặt cọc 50 triệu',
            'Khách từ chối cam kết thanh toán 50 triệu',
            'Khách hủy chuyển khoản 50 triệu',
            'Bên mua chưa thanh toán 25.000.000 đ đợt 1',
            'Client cannot pay 500 USD until Q2',
            'Client cannot commit to pay 50 million VND',
            'Client will not commit to pay 500 USD',
            'Client did not commit to paying 500 USD',
            'Client will not be able to pay by 30/12',
            'Client won\u2019t pay by 30/12',
            'Client never agreed to pay 500 USD',
            'Client doesn\'t agree to pay by 30/12/2026',
            'Client refused to wire 500 USD',
            'Customer has not agreed to pay 500 USD',
            'Customer will not transfer deposit before sign-off',
            'Khách đã chuyển khoản 50 triệu cho đợt 1',
            'Khách đã hoàn tất thanh toán 50 triệu đợt 1',
            'Khách đã hoàn thành chuyển khoản 50 triệu',
            'Khách đã chuyển 50 triệu tiền đặt cọc',
            'Đã nhận 50 triệu tiền đặt cọc',
            'Đã nhận chuyển khoản 50 triệu từ khách',
            'Đợt 1 đã được thanh toán 50 triệu',
            'Client already paid 500 USD deposit',
            'Client paid a deposit of 500 USD',
            'Bên em sẽ chuyển khoản 20 triệu cho nhà cung cấp',
            'We will pay the vendor 500 USD next week',
            'Kế toán nhắc khách thanh toán 25.000.000 đ trước 30/12',
            'Nhắc chị Hoa chuyển khoản 50 triệu trước thứ Sáu',
            'Nhắc nợ khách hàng tuần tới',
            'Remind customer to pay 500 USD invoice',
          ],
          tainted: false,
          updatedAt: '2026-12-24T03:00:00.000Z',
        },
      });

      const out = extractMeetingPaymentPromises({
        results,
        isRecorder: true,
        referenceDay: '2026-12-24',
      });
      expect(out.promises).toEqual([]);
      expect(out.hasUnpublishedDraftPromises).toBe(false);
    });

    it('disambiguates multi-amount lines, sets amount null on ambiguous multi-promises, evaluates negation per clause, and prioritizes deadline-cued date -> whenDate -> uncued date', () => {
      const results = makeResults({
        published: {
          id: RESULT_ID_PUB,
          feature: 'meetings.summary',
          stage: 'published',
          summary: '',
          decisions: [
            'Hợp đồng 500 triệu, khách cam kết đặt cọc 150 triệu trước 30/12/2026',
            'Khách cam kết thanh toán đợt 1 100 triệu và đợt 2 200 triệu trước 30/12/2026',
            'Khách chưa thanh toán đợt 1, cam kết chuyển khoản 50 triệu trước 30/12',
            'Hợp đồng ký 20/12/2026, cam kết thanh toán 40 triệu trước 30/12/2026',
          ],
          tainted: false,
          updatedAt: '2026-12-24T03:00:00.000Z',
        },
        items: [
          makeItem({
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
            stage: 'published',
            status: 'suggested',
            title: 'Hợp đồng ký 20/12/2026, khách cam kết thanh toán đợt 1/3 30 triệu',
            whenDate: '2026-12-29',
          }),
        ],
      });
      const out = extractMeetingPaymentPromises({
        results,
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(out.promises).toHaveLength(5);
      // 1. Picks the committed deposit (150M), not the contract value (500M)
      expect(out.promises[0]).toMatchObject({ amount: '150000000', currency: 'VND', dueDate: '2026-12-30' });
      // 2. Ambiguous two promised amounts -> amount: null so unitPrice is never prefilled
      expect(out.promises[1]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      // 3. Per-clause negation allows affirmative commitment in second clause
      expect(out.promises[2]).toMatchObject({ amount: '50000000', currency: 'VND', dueDate: '2026-12-30' });
      // 4. Deadline-cued date (trước 30/12/2026) beats earlier uncued contract sign date (20/12/2026)
      expect(out.promises[3]).toMatchObject({ amount: '40000000', dueDate: '2026-12-30' });
      // 5. Structured item.whenDate beats uncued 20/12/2026 and ignores đợt 1/3 fraction
      expect(out.promises[4]).toMatchObject({ amount: '30000000', dueDate: '2026-12-29' });

      // Unrelated clause deadline ("Gửi hợp đồng trước 28/12") must NOT override structured item.whenDate
      const unrelatedDeadlineOut = extractMeetingPaymentPromises({
        results: makeResults({
          items: [
            makeItem({
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8',
              stage: 'published',
              status: 'suggested',
              title: 'Gửi hợp đồng trước 28/12, khách sẽ đặt cọc 50 triệu',
              whenDate: '2027-01-05',
            }),
          ],
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(unrelatedDeadlineOut.promises[0]).toMatchObject({ amount: '50000000', dueDate: '2027-01-05' });
    });

    it('never prefills an already-paid amount in mixed completed+future clauses and parses full text across the 300-char boundary', () => {
      const longPrefix = `${'Bối cảnh cuộc họp chốt hạng mục triển khai giai đoạn quý một. '.repeat(4)}Khách cam kết chuyển khoản `;
      // Place "50 triệu USD" so it straddles character 300.
      const padLen = Math.max(0, 294 - longPrefix.length);
      const longUsdDecision = `${longPrefix}${'a'.repeat(padLen)} 50 triệu USD trước 30/12/2026`;
      expect(longUsdDecision.length).toBeGreaterThan(310);

      const results = makeResults({
        published: {
          id: RESULT_ID_PUB,
          feature: 'meetings.summary',
          stage: 'published',
          summary: '',
          decisions: [
            'Khách đã đặt cọc 50 triệu và sẽ thanh toán phần còn lại trước 30/12/2026',
            'Khách sẽ thanh toán phần còn lại trước 30/12/2026 (đã đặt cọc 50 triệu)',
            'Khách sẽ thanh toán phần còn lại trước 30/12/2026 dù đã đặt cọc 50 triệu',
            'Khách đã đặt cọc 50 triệu và sẽ thanh toán 100 triệu trước 30/12/2026',
            longUsdDecision,
          ],
          tainted: false,
          updatedAt: '2026-12-24T03:00:00.000Z',
        },
      });
      const out = extractMeetingPaymentPromises({
        results,
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(out.promises).toHaveLength(5);
      // 1. Completed 50M before "sẽ thanh toán phần còn lại" -> amount MUST be null, never 50M
      expect(out.promises[0]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      // 2. Parenthesized completed 50M after future verb -> amount MUST be null
      expect(out.promises[1]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      // 3. Inline completed 50M after future verb (no parentheses) -> amount MUST be null
      expect(out.promises[2]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      // 4. Explicit 100M AFTER "sẽ thanh toán" -> picks 100M, ignores already-paid 50M
      expect(out.promises[3]).toMatchObject({ amount: '100000000', currency: 'VND', dueDate: '2026-12-30' });
      // 5. Full-text parse across char 300 preserves USD currency and non-VND flag while truncating display citedText
      expect(out.promises[4]).toMatchObject({ amount: '50000000', currency: 'USD', isNonVnd: true, dueDate: '2026-12-30' });
      expect(out.promises[4]!.citedText.length).toBeLessThanOrEqual(300);
    });

    it('rejects percentage/contract-total base values as lone amounts and splits sentences ending in dates', () => {
      const results = makeResults({
        published: {
          id: RESULT_ID_PUB,
          feature: 'meetings.summary',
          stage: 'published',
          summary: '',
          decisions: [
            'Khách cam kết đặt cọc 30% giá trị hợp đồng 500 triệu trước 30/12/2026',
            'Với hợp đồng 500 triệu khách sẽ đặt cọc trước 30/12/2026',
            'Gói ERP 500 triệu khách sẽ đặt cọc trước 30/12/2026',
            'Khách cam kết đặt cọc cho hợp đồng ERP 500 triệu trước 30/12/2026',
            'Hợp đồng ký ngày 20/12/2026. Anh Huy chuyển khoản 45 triệu trước 30/12/2026',
          ],
          tainted: false,
          updatedAt: '2026-12-24T03:00:00.000Z',
        },
      });
      const out = extractMeetingPaymentPromises({
        results,
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(out.promises).toHaveLength(5);
      expect(out.promises[0]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(out.promises[1]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(out.promises[2]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(out.promises[3]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(out.promises[4]).toMatchObject({ amount: '45000000', currency: 'VND', dueDate: '2026-12-30' });

      // Concise future Vietnamese phrasings ("sẽ chuyển 50 triệu", "sẽ trả 30 triệu") are extracted cleanly
      const conciseFuture = extractMeetingPaymentPromises({
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: '',
            decisions: [
              'Khách sẽ chuyển 50 triệu trước 30/12/2026',
              'Khách sẽ trả 30 triệu vào ngày 05/01/2027',
            ],
            tainted: false,
            updatedAt: '2026-12-24T03:00:00.000Z',
          },
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(conciseFuture.promises).toHaveLength(2);
      expect(conciseFuture.promises[0]).toMatchObject({ amount: '50000000', currency: 'VND', dueDate: '2026-12-30' });
      expect(conciseFuture.promises[1]).toMatchObject({ amount: '30000000', currency: 'VND', dueDate: '2027-01-05' });

      // Ranges (including full-VND multi-group separators and en-dash) fail closed (amount: null),
      // comma-separated installments fail closed on amount and do not borrow installment 2's deadline,
      // and non-committed contract signing date never becomes payment dueDate.
      const rangeAndSignDate = extractMeetingPaymentPromises({
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: '',
            decisions: [
              'Khách sẽ thanh toán từ 50 đến 100 triệu trước 30/12/2026',
              'Khách cam kết thanh toán 50 triệu - 100 triệu trước 30/12/2026',
              'Khách sẽ thanh toán từ 20.000.000 đến 50.000.000 đ trước 30/12/2026',
              'Khách cam kết thanh toán 20.000.000 đ - 50.000.000 đ',
              'Khách cam kết thanh toán 20.000.000 đ \u2013 50.000.000 đ trước 30/12/2026',
            ],
            tainted: false,
            updatedAt: '2026-12-24T03:00:00.000Z',
          },
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(rangeAndSignDate.promises).toHaveLength(5);
      expect(rangeAndSignDate.promises[0]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(rangeAndSignDate.promises[1]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(rangeAndSignDate.promises[2]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(rangeAndSignDate.promises[3]).toMatchObject({ amount: null, dueDate: null });
      expect(rangeAndSignDate.promises[4]).toMatchObject({ amount: null, dueDate: '2026-12-30' });

      const commaInstallmentsAndSignDate = extractMeetingPaymentPromises({
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: '',
            decisions: [
              'Khách cam kết thanh toán 50 triệu đợt 1, 100 triệu đợt 2 trước 30/12/2026',
              'Hợp đồng ký 20/12/2026, khách sẽ thanh toán 40 triệu',
              'Khách cam kết đặt cọc 50 triệu trước 30/12/2026, tổng giá trị hợp đồng 500 triệu',
            ],
            tainted: false,
            updatedAt: '2026-12-24T03:00:00.000Z',
          },
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(commaInstallmentsAndSignDate.promises).toHaveLength(3);
      expect(commaInstallmentsAndSignDate.promises[0]).toMatchObject({ amount: null, dueDate: null });
      expect(commaInstallmentsAndSignDate.promises[1]).toMatchObject({ amount: '40000000', dueDate: null });
      expect(commaInstallmentsAndSignDate.promises[2]).toMatchObject({ amount: '50000000', dueDate: '2026-12-30' });

      // Discounts/fees/penalties are never prefilled as unitPrice, alternatives ("hoặc"/"or") fail closed,
      // and "Giám đốc" is never misclassified as "giảm".
      const discountsAndAlternatives = extractMeetingPaymentPromises({
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: '',
            decisions: [
              'Khách sẽ thanh toán trước 30/12/2026 nếu được giảm 5 triệu',
              'Khách cam kết thanh toán 50 triệu sau khi giảm 5 triệu trước 30/12/2026',
              'Khách sẽ thanh toán 50 hoặc 100 triệu trước 30/12/2026',
              'Client will pay 500 or 1,000 USD by 30/12/2026',
              'Giám đốc cam kết thanh toán 50 triệu trước 30/12/2026',
            ],
            tainted: false,
            updatedAt: '2026-12-24T03:00:00.000Z',
          },
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(discountsAndAlternatives.promises).toHaveLength(5);
      expect(discountsAndAlternatives.promises[0]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(discountsAndAlternatives.promises[1]).toMatchObject({ amount: '50000000', dueDate: '2026-12-30' });
      expect(discountsAndAlternatives.promises[2]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(discountsAndAlternatives.promises[3]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(discountsAndAlternatives.promises[4]).toMatchObject({ amount: '50000000', dueDate: '2026-12-30' });

      // Grouped "đồng" followed by common words ("khi", "thanh") and primary service fees ("phí dịch vụ") are preserved;
      // multi-amount service-fee + deposit or primary + shipping fee fail closed to amount: null.
      const dongAndServiceFees = extractMeetingPaymentPromises({
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: '',
            decisions: [
              'Khách cam kết thanh toán 50.000.000 đồng khi nghiệm thu và 30.000.000 đồng trước 30/12/2026',
              'Khách cam kết thanh toán 50.000.000 đồng khi ký trước 30/12/2026',
              'Khách cam kết thanh toán phí dịch vụ 50 triệu và đặt cọc 20 triệu trước 30/12/2026',
              'Khách cam kết thanh toán phí dịch vụ 50 triệu trước 30/12/2026',
              'Khách cam kết thanh toán 50 triệu và phí vận chuyển 2 triệu trước 30/12/2026',
            ],
            tainted: false,
            updatedAt: '2026-12-24T03:00:00.000Z',
          },
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(dongAndServiceFees.promises).toHaveLength(5);
      expect(dongAndServiceFees.promises[0]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(dongAndServiceFees.promises[1]).toMatchObject({ amount: '50000000', currency: 'VND', dueDate: '2026-12-30' });
      expect(dongAndServiceFees.promises[2]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
      expect(dongAndServiceFees.promises[3]).toMatchObject({ amount: '50000000', currency: 'VND', dueDate: '2026-12-30' });
      expect(dongAndServiceFees.promises[4]).toMatchObject({ amount: null, dueDate: '2026-12-30' });

      // Cross-clause additive fee fails closed, per-clause reminder does not drop real commitment,
      // conditional "mới" keeps future commitment, and prepayment fraction "trả trước 1/3" never overrides whenDate.
      const clauseGuards = extractMeetingPaymentPromises({
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: '',
            decisions: [
              'Khách cam kết thanh toán 50 triệu, phí vận chuyển 2 triệu trước 30/12/2026',
              'Khách cam kết thanh toán 50 triệu trước 30/12/2026; gửi email nhắc nợ',
              'Khách nghiệm thu xong mới thanh toán 50 triệu trước 30/12/2026',
              'Khách sẽ trả trước 1/3 giá trị hợp đồng',
            ],
            tainted: false,
            updatedAt: '2026-12-24T03:00:00.000Z',
          },
          items: [
            makeItem({
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
              stage: 'published',
              status: 'suggested',
              title: 'Khách sẽ trả trước 1/3 giá trị hợp đồng',
              whenDate: '2026-12-29',
            }),
          ],
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(clauseGuards.promises).toHaveLength(4);
      expect(clauseGuards.promises[0]).toMatchObject({ amount: null, dueDate: null });
      expect(clauseGuards.promises[1]).toMatchObject({ amount: '50000000', dueDate: '2026-12-30' });
      expect(clauseGuards.promises[2]).toMatchObject({ amount: '50000000', dueDate: '2026-12-30' });
      // Deduplicated decision + action item with whenDate: fraction 1/3 is ignored so whenDate '2026-12-29' wins
      expect(clauseGuards.promises[3]).toMatchObject({ amount: null, dueDate: '2026-12-29' });

      // Real dd/mm deadlines before amount nouns, non-fraction day<month dates, unparsed committed deadline fallback skip,
      // transfer fee in separate clause, and inline contract signing dates are handled safely.
      const edgeDeadlineAndFeeGuards = extractMeetingPaymentPromises({
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: '',
            decisions: [
              'Khách sẽ thanh toán trước 30/12 số tiền 50 triệu',
              'Khách sẽ thanh toán trước 5/9',
              'Gửi hợp đồng trước 28/12, khách sẽ thanh toán trước 05/01 số tiền 50 triệu',
              'Khách cam kết thanh toán 50 triệu, phí chuyển khoản 2 triệu',
              'Khách sẽ thanh toán 40 triệu theo hợp đồng ký 20/12/2026',
            ],
            tainted: false,
            updatedAt: '2026-12-24T03:00:00.000Z',
          },
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(edgeDeadlineAndFeeGuards.promises).toHaveLength(5);
      expect(edgeDeadlineAndFeeGuards.promises[0]).toMatchObject({ amount: '50000000', dueDate: '2026-12-30' });
      expect(edgeDeadlineAndFeeGuards.promises[1]).toMatchObject({ amount: null, dueDate: '2027-09-05' });
      expect(edgeDeadlineAndFeeGuards.promises[2]).toMatchObject({ amount: '50000000', dueDate: '2027-01-05' });
      expect(edgeDeadlineAndFeeGuards.promises[3]).toMatchObject({ amount: null });
      expect(edgeDeadlineAndFeeGuards.promises[4]).toMatchObject({ amount: '40000000', dueDate: null });

      // When a committed clause has an impossible deadline date, never borrow an unrelated prior clause's deadline;
      // and equal separate payment amounts in the same clause ("50 triệu cho thiết kế và 50 triệu cho triển khai") fail closed to null.
      const unparsedDeadlineNoBorrow = extractMeetingPaymentPromises({
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: '',
            decisions: [
              'Gửi hợp đồng trước 28/12, khách sẽ thanh toán 50 triệu trước 31/02/2026',
              'Khách sẽ thanh toán 50 triệu cho thiết kế và 50 triệu cho triển khai trước 30/12/2026',
            ],
            tainted: false,
            updatedAt: '2026-12-24T03:00:00.000Z',
          },
        }),
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(unparsedDeadlineNoBorrow.promises[0]).toMatchObject({ amount: '50000000', dueDate: null });
      expect(unparsedDeadlineNoBorrow.promises[1]).toMatchObject({ amount: null, dueDate: '2026-12-30' });
    });

    it('never bridges unpublished draft promises (ADR-0047): flags publish-first for recorder only, hides completely for non-recorder', () => {
      const draftOnlyResults = makeResults({
        draft: {
          id: RESULT_ID_DRAFT,
          feature: 'meetings.summary',
          stage: 'draft',
          summary: 'Bản nháp riêng',
          decisions: ['Khách hàng cam kết chuyển khoản 50 triệu ngày 30/12/2026'],
          tainted: false,
          updatedAt: '2026-12-24T03:00:00.000Z',
        },
        published: null,
        items: [],
      });

      const forRecorder = extractMeetingPaymentPromises({
        results: draftOnlyResults,
        isRecorder: true,
        referenceDay: '2026-12-24',
      });
      expect(forRecorder.promises).toEqual([]);
      expect(forRecorder.hasUnpublishedDraftPromises).toBe(true);

      const forReader = extractMeetingPaymentPromises({
        results: draftOnlyResults,
        isRecorder: false,
        referenceDay: '2026-12-24',
      });
      expect(forReader.promises).toEqual([]);
      expect(forReader.hasUnpublishedDraftPromises).toBe(false);
    });
  });

  describe('buildPaymentPromiseInvoiceSearch & EcosystemHub model integration', () => {
    it('prefills unitPrice for VND promises and OMITS unitPrice for non-VND (USD) promises', () => {
      const vndSearch = buildPaymentPromiseInvoiceSearch({
        promise: {
          id: 'd-0',
          sourceKind: 'decision',
          sourceId: 'd-0',
          citedText: 'Cam kết thanh toán 25.000.000 đ ngày 30/12/2026',
          amount: '25000000',
          currency: 'VND',
          isNonVnd: false,
          dueDate: '2026-12-30',
        },
        meetingId: MEETING_ID,
        meetingTitle: 'Họp chốt hợp đồng',
        partyId: PARTY_ID,
        buyerName: 'Công ty Minh Anh',
        locale: 'vi',
      });
      expect(vndSearch.unitPrice).toBe('25000000');
      expect(vndSearch.quantity).toBe('1');
      expect(vndSearch.partyId).toBe(PARTY_ID);
      expect(vndSearch.buyerName).toBe('Công ty Minh Anh');
      expect(vndSearch.sourceKind).toBe('meeting_payment_promise');

      const usdSearch = buildPaymentPromiseInvoiceSearch({
        promise: {
          id: 'd-1',
          sourceKind: 'decision',
          sourceId: 'd-1',
          citedText: 'Client will transfer 500 USD by 2027-01-10',
          amount: '500',
          currency: 'USD',
          isNonVnd: true,
          dueDate: '2027-01-10',
        },
        meetingId: MEETING_ID,
        meetingTitle: 'Contract call',
        partyId: PARTY_ID,
        buyerName: 'Acme Corp',
        locale: 'en',
      });
      // Non-VND MUST NEVER prefill raw foreign amount into VND unitPrice.
      expect(usdSearch.unitPrice).toBeUndefined();
      expect(usdSearch.quantity).toBeUndefined();
      expect(usdSearch.sourceKind).toBe('meeting_payment_promise');
      expect(usdSearch.description).toContain('500 USD');

      // Global-pack org whose invoice base currency is USD MUST NEVER receive a raw VND unitPrice prefill.
      const globalOrgSearch = buildPaymentPromiseInvoiceSearch({
        promise: {
          id: 'd-2',
          sourceKind: 'decision',
          sourceId: 'd-2',
          citedText: 'Cam kết thanh toán 50 triệu đồng trước 30/12/2026',
          amount: '50000000',
          currency: 'VND',
          isNonVnd: false,
          dueDate: '2026-12-30',
        },
        meetingId: MEETING_ID,
        meetingTitle: 'Global call',
        partyId: PARTY_ID,
        buyerName: 'Global Client',
        invoiceCurrency: 'USD',
        locale: 'en',
      });
      expect(globalOrgSearch.unitPrice).toBeUndefined();
      expect(globalOrgSearch.quantity).toBeUndefined();
    });

    it('adds finance_payment_promise card in buildMeetingEcosystemHubModel only when finance module is installed and role can write', () => {
      expect(safeReadInstalledModules(() => ['kernel', 'meetings', 'finance'])).toEqual({
        crm: false,
        sign: false,
        projects: false,
        finance: true,
      });

      const results = makeResults({
        published: {
          id: RESULT_ID_PUB,
          feature: 'meetings.summary',
          stage: 'published',
          summary: '',
          decisions: ['Cam kết chuyển khoản 50 triệu trước 30/12/2026'],
          tainted: false,
          updatedAt: '2026-12-24T03:00:00.000Z',
        },
      });

      const withFinance = buildMeetingEcosystemHubModel({
        title: 'Họp chốt thanh toán',
        results,
        links: [makeLink({})],
        isRecorder: true,
        role: 'member',
        modules: { crm: true, sign: false, projects: false, finance: true },
        meetingOccurredAt: '2026-12-20T03:00:00.000Z',
        linkedDeal: makeDeal({ updatedAt: '2026-12-20T03:00:00.000Z' }),
        now: new Date('2026-12-24T03:00:00.000Z'),
      });
      expect(withFinance.cards.some((c) => c.id === 'finance_payment_promise' && c.recommended)).toBe(true);
      expect(withFinance.dealRisk?.reasons).toContain('no_next_step_after_meeting');

      const withoutFinance = buildMeetingEcosystemHubModel({
        title: 'Họp chốt thanh toán',
        results,
        links: [makeLink({})],
        isRecorder: true,
        role: 'member',
        modules: { crm: true, sign: false, projects: false },
      });
      expect(withoutFinance.cards.some((c) => c.id === 'finance_payment_promise')).toBe(false);

      const viewerModel = buildMeetingEcosystemHubModel({
        title: 'Họp chốt thanh toán',
        results,
        links: [makeLink({})],
        isRecorder: false,
        role: 'viewer',
        modules: { crm: true, sign: false, projects: false, finance: true },
      });
      expect(viewerModel.canWrite).toBe(false);
      expect(viewerModel.cards).toEqual([]);

      // Accepted published action items with closed/existing tasks count as confirmed next steps and suppress false no_next_step_after_meeting;
      // when serverOpenItems > 0 is cached from Deal sheet, Hub stays in exact parity with Deal banner.
      const acceptedResults = makeResults({
        items: [
          makeItem({
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
            stage: 'published',
            status: 'accepted',
            taskId: '99999999-9999-4999-8999-999999999999',
            title: 'Gửi hợp đồng bản chính cho khách',
          }),
        ],
      });
      const withAcceptedNextStep = buildMeetingEcosystemHubModel({
        title: 'Họp chốt hợp đồng',
        results: acceptedResults,
        links: [makeLink({})],
        isRecorder: true,
        role: 'member',
        modules: { crm: true, sign: false, projects: false, finance: true },
        meetingOccurredAt: '2026-12-20T03:00:00.000Z',
        linkedDeal: makeDeal({ updatedAt: '2026-12-20T03:00:00.000Z' }),
        now: new Date('2026-12-24T03:00:00.000Z'),
      });
      expect(withAcceptedNextStep.dealRisk).toBeNull();

      const withServerOpenItems = buildMeetingEcosystemHubModel({
        title: 'Họp chốt hợp đồng',
        results: acceptedResults,
        links: [makeLink({})],
        isRecorder: true,
        role: 'member',
        modules: { crm: true, sign: false, projects: false, finance: true },
        meetingOccurredAt: '2026-12-20T03:00:00.000Z',
        linkedDealMeetings: [
          {
            linkId: 'k1',
            meetingId: MEETING_ID,
            title: 'Họp chốt hợp đồng',
            startedAt: '2026-12-20T03:00:00.000Z',
            status: 'ready',
            visibility: 'org',
            recorderUserId: USER_ID,
            decisions: 0,
            openItems: 1,
          },
        ],
        linkedDeal: makeDeal({ updatedAt: '2026-12-20T03:00:00.000Z' }),
        now: new Date('2026-12-24T03:00:00.000Z'),
      });
      expect(withServerOpenItems.dealRisk?.reasons).toContain('unclosed_meeting_actions');

      // When viewing an older meeting while a newer linked meeting exists (yesterday, 0 open items),
      // cached linkedDealMeetings keeps the Hub in parity with the Deal banner (no false no_next_step alert).
      const olderMeetingWithNewerLinked = buildMeetingEcosystemHubModel({
        title: 'Họp cũ tuần trước',
        results: makeResults({ meetingId: MEETING_ID }),
        links: [makeLink({})],
        isRecorder: true,
        role: 'member',
        modules: { crm: true, sign: false, projects: false, finance: true },
        meetingOccurredAt: '2026-12-18T03:00:00.000Z',
        linkedDealMeetings: [
          {
            linkId: 'k2',
            meetingId: '00000000-0000-4000-8000-000000000099',
            title: 'Họp hôm qua',
            startedAt: '2026-12-23T03:00:00.000Z',
            status: 'ready',
            visibility: 'org',
            recorderUserId: USER_ID,
            decisions: 1,
            openItems: 0,
          },
          {
            linkId: 'k1',
            meetingId: MEETING_ID,
            title: 'Họp cũ tuần trước',
            startedAt: '2026-12-18T03:00:00.000Z',
            status: 'ready',
            visibility: 'org',
            recorderUserId: USER_ID,
            decisions: 0,
            openItems: 0,
          },
        ],
        linkedDeal: makeDeal({ updatedAt: '2026-12-18T03:00:00.000Z' }),
        now: new Date('2026-12-24T03:00:00.000Z'),
      });
      expect(olderMeetingWithNewerLinked.dealRisk).toBeNull();

      // When results is undefined (loading/failed/revoked), dealRisk MUST be null to avoid false alerts
      const loadingResults = buildMeetingEcosystemHubModel({
        title: 'Họp đang tải',
        results: undefined,
        links: [makeLink({})],
        isRecorder: true,
        role: 'member',
        modules: { crm: true, sign: false, projects: false, finance: true },
        meetingOccurredAt: '2026-12-10T03:00:00.000Z',
        linkedDeal: makeDeal({ updatedAt: '2026-12-10T03:00:00.000Z' }),
        now: new Date('2026-12-24T03:00:00.000Z'),
      });
      expect(loadingResults.dealRisk).toBeNull();
    });
  });

  describe('VI/EN copy guardrails & deterministic AI-off email starter', () => {
    it('enforces full Vietnamese diacritics, zero em dashes, and zero coworker chat triggers', () => {
      expect(resolveBridgeLocale('vi-VN')).toBe('vi');
      expect(resolveBridgeLocale('en-US')).toBe('en');

      const vi = DEAL_FINANCE_BRIDGE_COPY.vi;
      expect(vi.stalled.createTaskButton).toBe('Tạo việc theo sát');
      expect(vi.stalled.vyFollowUpButton).toBe('Soạn email theo sát qua Vy');
      expect(vi.paymentPromise.createInvoiceDraftButton).toBe('Lập hóa đơn nháp');
      expect(vi.paymentPromise.openPaymentRemindersButton).toBe('Nhắc thu nợ (AR)');
      expect(vi.paymentPromise.title).toBe('Cam kết thanh toán');

      const allStrings: string[] = [];
      const collect = (obj: unknown) => {
        if (typeof obj === 'string') {
          allStrings.push(obj);
        } else if (obj && typeof obj === 'object') {
          for (const val of Object.values(obj as Record<string, unknown>)) {
            collect(val);
          }
        }
      };
      collect(DEAL_FINANCE_BRIDGE_COPY);
      allStrings.push(
        vi.stalled.summaryDaysSince(4, 'Họp demo'),
        vi.stalled.summaryOpenItems(2),
        vi.stalled.summaryPastClose(3),
        vi.paymentPromise.nonVndWarning('USD'),
        vi.paymentPromise.nonVndOrgWarning('USD'),
        DEAL_FINANCE_BRIDGE_COPY.en.stalled.summaryDaysSince(4, 'Demo'),
        DEAL_FINANCE_BRIDGE_COPY.en.paymentPromise.nonVndWarning('USD'),
        DEAL_FINANCE_BRIDGE_COPY.en.paymentPromise.nonVndOrgWarning('USD'),
      );

      for (const s of allStrings) {
        expect(s).not.toContain('\u2014');
        expect(s).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty|Hy)/i);
        expect(s).not.toMatch(/\b(Ly|Uy|Dy|My|Ty|Hy)\b/);
      }

      const viStarter = buildDealFollowUpEmailStarter({
        locale: 'vi',
        dealTitle: 'Gói ERP Q1',
        partyName: 'Công ty Minh Anh',
        meetingTitle: 'Họp báo giá',
        meetingDay: '2026-12-20',
        primaryReason: 'no_next_step_after_meeting',
      });
      expect(viStarter).toContain('Gói ERP Q1');
      expect(viStarter).toContain('20/12/2026');
      expect(viStarter).not.toContain('\u2014');

      const enStarter = buildDealFollowUpEmailStarter({
        locale: 'en',
        dealTitle: 'ERP Q1',
        partyName: 'Acme',
        meetingTitle: 'Pricing Call',
        meetingDay: '2026-12-20',
        primaryReason: 'unresolved_pricing_objection',
      });
      expect(enStarter).toContain('ERP Q1');
      expect(enStarter).toContain('pricing and budget');
    });
  });
});
