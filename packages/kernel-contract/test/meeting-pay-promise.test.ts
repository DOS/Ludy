// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic payment-promise detector and verifier (#6098 step 1).
import { describe, expect, it } from 'vitest';
import {
  PAY_PROMISE_CITED_LINE_MAX,
  PAY_PROMISE_PAUSE_MAX_DAYS,
  detectPayPromise,
  extractDatesFromPayLine,
  hasPositiveDecimalAmount,
  isPayPromiseLine,
  verifyPayPromiseProposal,
  zPayPromiseCheckOutput,
  type PayPromiseLineInput,
} from '../src/index.ts';

const ID = '0197a3c0-1111-7000-8000-000000000001';

describe('hasPositiveDecimalAmount', () => {
  it('accepts strictly positive decimal strings and rejects zero/negative/invalid strings', () => {
    expect(hasPositiveDecimalAmount('1500000')).toBe(true);
    expect(hasPositiveDecimalAmount('0.01')).toBe(true);
    expect(hasPositiveDecimalAmount('000.50')).toBe(true);
    expect(hasPositiveDecimalAmount('0')).toBe(false);
    expect(hasPositiveDecimalAmount('0.00')).toBe(false);
    expect(hasPositiveDecimalAmount('-100')).toBe(false);
    expect(hasPositiveDecimalAmount('')).toBe(false);
    expect(hasPositiveDecimalAmount('abc')).toBe(false);
  });
});

describe('isPayPromiseLine', () => {
  it('recognizes unambiguous Vietnamese and English payment words and ignores negations', () => {
    expect(isPayPromiseLine('Khách hẹn thanh toán vào 15/12/2026')).toBe(true);
    expect(isPayPromiseLine('Bên mua sẽ chuyển khoản ngày 20 tháng 12')).toBe(true);
    expect(isPayPromiseLine('Customer will pay by 2026-12-20')).toBe(true);
    expect(isPayPromiseLine('Wire transfer scheduled for 2026-12-18')).toBe(true);
    expect(isPayPromiseLine('Check ck list for demo')).toBe(false);
    expect(isPayPromiseLine('Khách không thanh toán trước 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Khách chưa chuyển khoản đợt 2 vào 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Khách từ chối thanh toán hóa đơn vào 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Customer will not pay by 2026-12-20')).toBe(false);
    expect(isPayPromiseLine('Customer cannot pay on 2026-12-20')).toBe(false);
  });

  it('rejects internal reminder and follow-up tasks while preserving genuine promises', () => {
    expect(isPayPromiseLine('Nhắc khách thanh toán vào 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Gửi nhắc thanh toán cho khách ngày 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Nhớ gửi nhắc trả 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Nhắc thu công nợ 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Nhắc nhở chuyển khoản hóa đơn ngày 20/12/2026')).toBe(false);
    expect(isPayPromiseLine('Nhac khach chuyen khoan 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Theo dõi thanh toán của khách ngày 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Kiểm tra chuyển khoản ngày 15/12/2026')).toBe(false);
    expect(isPayPromiseLine('Remind customer to pay by 2026-12-20')).toBe(false);
    expect(isPayPromiseLine('Send payment reminder on 2026-12-15')).toBe(false);
    expect(isPayPromiseLine('Follow up with customer on payment by 2026-12-20')).toBe(false);
    expect(isPayPromiseLine('Check on customer payment on 2026-12-15')).toBe(false);
    expect(isPayPromiseLine('Công ty Âm nhạc Hoa Mai hẹn thanh toán ngày 15/12/2026')).toBe(true);
    expect(isPayPromiseLine('Cong ty Am nhac Hoa Mai se thanh toan 15/12/2026')).toBe(true);
    expect(isPayPromiseLine('Khách nhắc lại: sẽ thanh toán vào 15/12/2026')).toBe(true);
    expect(
      detectPayPromise(
        [{ sourceKind: 'decision', sourceIndex: 0, itemId: null, text: 'Khách nhắc lại: sẽ thanh toán vào 15/12/2026' }],
        { meetingDay: '2026-12-03', today: '2026-12-03' },
      )?.promisedOn,
    ).toBe('2026-12-15');
    expect(isPayPromiseLine('Khách hẹn thanh toán vào 15/12/2026, kế toán kiểm tra tài khoản')).toBe(true);
  });
});

describe('extractDatesFromPayLine', () => {
  it('extracts ISO, D/M, D/M/YYYY, ngay D thang M, and relative weekdays', () => {
    expect(extractDatesFromPayLine('Thanh toán 2026-12-15', '2026-12-03')).toEqual({ dates: ['2026-12-15'], invalid: false });
    expect(extractDatesFromPayLine('Thanh toán mã INV-2026-12-15-01', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractDatesFromPayLine('Chuyển khoản 15/12', '2026-12-03')).toEqual({ dates: ['2026-12-15'], invalid: false });
    expect(extractDatesFromPayLine('Hẹn trả ngày 2/3', '2026-12-03')).toEqual({ dates: ['2026-12-03'.slice(0, 4) + '-03-02'], invalid: false });
    expect(extractDatesFromPayLine('Thanh toán đợt 2/3 vào 15/12/2026', '2026-12-03')).toEqual({ dates: ['2026-12-15'], invalid: false });
    expect(extractDatesFromPayLine('Thanh toán đợt 15/12', '2026-12-03')).toEqual({ dates: ['2026-12-15'], invalid: false });
    expect(extractDatesFromPayLine('Thanh toán đợt 2/3', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractDatesFromPayLine('Khách thanh toán 1/2 tiền hàng', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractDatesFromPayLine('Hẹn trả ngày 18 tháng 12 năm 2026', '2026-12-03')).toEqual({ dates: ['2026-12-18'], invalid: false });
    expect(extractDatesFromPayLine('Trả nợ thứ Sáu', '2026-12-03')).toEqual({ dates: ['2026-12-04'], invalid: false });
    expect(extractDatesFromPayLine('Khách hẹn thanh toán thứ Tư', '2026-12-03')).toEqual({ dates: ['2026-12-09'], invalid: false });
    expect(extractDatesFromPayLine('Khach hen thanh toan thu tu', '2026-12-03')).toEqual({ dates: ['2026-12-09'], invalid: false });
    expect(extractDatesFromPayLine('Thứ Sáu tuần sau 11/12/2026 sẽ thanh toán', '2026-12-03')).toEqual({ dates: ['2026-12-11'], invalid: false });
  });

  it('rejects ambiguous relative-week modifiers without explicit calendar dates, invalid dates, and Vietnamese ordinals like thứ tự', () => {
    expect(extractDatesFromPayLine('Thanh toán theo thứ tự ưu tiên', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractDatesFromPayLine('Thanh toan theo thu tu uu tien', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractDatesFromPayLine('Khách hẹn thanh toán đợt thứ hai', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractDatesFromPayLine('Thứ Sáu tuần sau em chuyển khoản', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractDatesFromPayLine('Will pay next Friday', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractDatesFromPayLine('Chuyển khoản 31/02/2026', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractDatesFromPayLine('Hẹn trả 15/12/2026 hoặc 20/12/2026', '2026-12-03')).toEqual({
      dates: ['2026-12-15', '2026-12-20'],
      invalid: false,
    });
  });

  it('detects conflicts between explicit calendar dates and relative weekdays/days/week modifiers', () => {
    expect(extractDatesFromPayLine('Khách hẹn thứ Hai 11/12/2026 sẽ thanh toán', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractDatesFromPayLine('Thứ Sáu tuần sau 04/12/2026 sẽ thanh toán', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractDatesFromPayLine('Thứ Sáu tuần này 11/12/2026 sẽ thanh toán', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractDatesFromPayLine('Ngày mai 15/12/2026 khách thanh toán', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractDatesFromPayLine('Will pay Friday 2026-12-15', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractDatesFromPayLine('Ngày mai 04/12/2026 khách thanh toán', '2026-12-03')).toEqual({ dates: ['2026-12-04'], invalid: false });
    expect(extractDatesFromPayLine('Thanh toán đợt thứ hai ngày 15/12/2026', '2026-12-03')).toEqual({ dates: ['2026-12-15'], invalid: false });
    expect(
      detectPayPromise(
        [{ sourceKind: 'decision', sourceIndex: 0, itemId: null, text: 'Khách hẹn thứ Hai 11/12/2026 sẽ thanh toán' }],
        { meetingDay: '2026-12-03', today: '2026-12-03' },
      ),
    ).toBeNull();
  });
});

describe('detectPayPromise and verifyPayPromiseProposal', () => {
  const opts = { meetingDay: '2026-12-03', today: '2026-12-03' };

  it('detects a promise in a published decision or action item (with whenDrafted fallback)', () => {
    const decisionLines: PayPromiseLineInput[] = [
      { sourceKind: 'decision', sourceIndex: 0, itemId: null, text: 'Chốt tiến độ giao hàng ngày mai' },
      { sourceKind: 'decision', sourceIndex: 1, itemId: null, text: 'Khách hẹn thanh toán vào 15/12/2026' },
    ];
    const proposal = detectPayPromise(decisionLines, opts);
    expect(proposal).toEqual({
      promisedOn: '2026-12-15',
      citedLine: 'Khách hẹn thanh toán vào 15/12/2026',
      sourceKind: 'decision',
      sourceIndex: 1,
      itemId: null,
    });
    expect(proposal !== null && verifyPayPromiseProposal(proposal, decisionLines, opts)).toBe(true);

    const itemLines: PayPromiseLineInput[] = [
      { sourceKind: 'action_item', sourceIndex: null, itemId: ID, text: 'Khách chuyển khoản phần còn lại', whenDrafted: '2026-12-20' },
    ];
    const itemProposal = detectPayPromise(itemLines, opts);
    expect(itemProposal).toEqual({
      promisedOn: '2026-12-20',
      citedLine: 'Khách chuyển khoản phần còn lại (2026-12-20)',
      sourceKind: 'action_item',
      sourceIndex: null,
      itemId: ID,
    });
    expect(itemProposal !== null && verifyPayPromiseProposal(itemProposal, itemLines, opts)).toBe(true);
  });

  it('returns null on multi-date ambiguity (same line or across lines), past dates, or over PAUSE_MAX_DAYS', () => {
    expect(detectPayPromise([{ sourceKind: 'decision', sourceIndex: 0, itemId: null, text: 'Thanh toán đợt 1 ngày 10/12 và đợt 2 ngày 20/12' }], opts)).toBeNull();
    expect(
      detectPayPromise(
        [
          { sourceKind: 'decision', sourceIndex: 0, itemId: null, text: 'Khách hẹn thanh toán 10/12/2026' },
          { sourceKind: 'action_item', sourceIndex: null, itemId: ID, text: 'Khách chuyển khoản 20/12/2026' },
        ],
        opts,
      ),
    ).toBeNull();
    expect(detectPayPromise([{ sourceKind: 'decision', sourceIndex: 0, itemId: null, text: 'Khách đã thanh toán 01/12/2026' }], opts)).toBeNull();
    expect(detectPayPromise([{ sourceKind: 'decision', sourceIndex: 0, itemId: null, text: 'Khách hẹn thanh toán 01/01/2030' }], opts)).toBeNull();
    expect(
      detectPayPromise(
        [{ sourceKind: 'decision', sourceIndex: 0, itemId: null, text: `Khách hẹn thanh toán ${'a'.repeat(590)} 15/12/2026` }],
        opts,
      ),
    ).toBeNull();
    expect(PAY_PROMISE_PAUSE_MAX_DAYS).toBe(730);
    expect(PAY_PROMISE_CITED_LINE_MAX).toBe(600);
  });

  it('strips invisible characters and variation selectors and rejects fabricated or injected proposals', () => {
    const stealthLine: PayPromiseLineInput[] = [
      {
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
        text: `Khách\u200B\uFE0F hẹn thanh toán\u{E0100} ngày\n 15/12/2026`,
      },
    ];
    const detected = detectPayPromise(stealthLine, opts);
    expect(detected?.citedLine).toBe('Khách hẹn thanh toán ngày 15/12/2026');
    expect(detected?.citedLine.length).toBeLessThanOrEqual(PAY_PROMISE_CITED_LINE_MAX);
    expect(detected !== null && verifyPayPromiseProposal(detected, stealthLine, opts)).toBe(true);

    // Fabricated citation or spoofed date fails verification.
    expect(
      verifyPayPromiseProposal(
        {
          promisedOn: '2026-12-25',
          citedLine: 'Khách hẹn thanh toán ngày 25/12/2026',
          sourceKind: 'decision',
          sourceIndex: 0,
          itemId: null,
        },
        stealthLine,
        opts,
      ),
    ).toBe(false);
    expect(
      verifyPayPromiseProposal(
        {
          promisedOn: '2026-12-16',
          citedLine: 'Khách hẹn thanh toán ngày 15/12/2026',
          sourceKind: 'decision',
          sourceIndex: 0,
          itemId: null,
        },
        stealthLine,
        opts,
      ),
    ).toBe(false);

    // Output schema strictly rejects unexpected money fields.
    expect(
      zPayPromiseCheckOutput.safeParse({
        meetingId: ID,
        parties: [{ partyId: ID, name: 'Khách A', pausedUntil: null, overdueAmount: '1500000' }],
        proposal: detected,
      }).success,
    ).toBe(false);
  });
});
