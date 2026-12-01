// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's plain-words explanation of the 02/CNKD-TNCN-QTT worksheet (#5293): facts formatting (zero PII), grounded numbers/percentages/period dates/line codes/account codes,
// and deterministic refusal of ungrounded figures, dates, links, stealth chars, em/en dashes, tax/filing/payment commands, promises, urgency and false completion/hold claims.
import { describe, expect, it } from 'vitest';
import {
  InboxReader,
  checkHouseholdQttNote,
  householdQttFactsText,
  householdQttInstructions,
  householdQttPrompt,
  type HouseholdQttFacts,
} from '../src/index.ts';

const CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' };

const FULL_FACTS: HouseholdQttFacts = {
  language: 'vi',
  year: 2026,
  from: '2026-01-01',
  to: '2026-12-31',
  ended: false,
  revenue: '1700000000',
  revenueOther: '1500000000',
  revenuePlatformWithheld: '200000000',
  revenueNoPayment: '0',
  costsTotal: '870000000',
  costs: {
    materialsGoods: '700000000',
    wagesInsurance: '0',
    depreciation: '0',
    outsideServices: '0',
    interest: '20000000',
    other: '150000000',
  },
  taxableIncome: '830000000',
  rate: { percent: '15', revenueOver: '0' },
  tax: '124500000',
  withheld: '10000000',
  prepaid: '50000000',
  payable: '64500000',
  exempt: '0',
  due: '64500000',
  overpaid: '0',
  threshold: '1000000000',
  unmappedCosts: '0',
  holds: [],
  notes: ['costs_not_checked', 'year_not_ended', 'reduction_not_in_form'],
  commentary: true,
  reduction: {
    percent: '30',
    ceiling: '10000000000',
    applies: true,
    cut: '37350000',
    beforeTax: '124500000',
    beforePayable: '64500000',
    beforeExempt: '0',
    beforeDue: '64500000',
    beforeOverpaid: '0',
    afterTax: '87150000',
    afterPayable: '27150000',
    afterExempt: '0',
    afterDue: '27150000',
    afterOverpaid: '0',
  },
};

const HELD_FACTS: HouseholdQttFacts = {
  ...FULL_FACTS,
  revenue: '900000000',
  revenueOther: '900000000',
  revenuePlatformWithheld: '0',
  costsTotal: '1000000000',
  costs: {
    materialsGoods: '1000000000',
    wagesInsurance: '0',
    depreciation: '0',
    outsideServices: '0',
    interest: '0',
    other: '0',
  },
  taxableIncome: '-100000000',
  rate: null,
  tax: null,
  payable: null,
  exempt: null,
  due: null,
  overpaid: null,
  holds: ['below_threshold', 'closing_entries'],
  notes: ['withheld_not_entered', 'prepaid_not_entered', 'costs_not_checked'],
  reduction: null,
};

const check = (note: string, facts: HouseholdQttFacts = FULL_FACTS) => checkHouseholdQttNote(facts, { note });

describe('householdQttFactsText and prompt', () => {
  it('formats all worksheet parts without PII and reveals 911 only on closing_entries hold', () => {
    const text = householdQttFactsText(FULL_FACTS);
    expect(text).toContain('02/CNKD-TNCN-QTT');
    expect(text).toContain('1.700.000.000 đồng');
    expect(text).toContain('[10đ] loan interest');
    expect(text).toContain('15%');
    expect(text).toContain('30%');
    expect(text).toContain('87.150.000 đồng');
    expect(text).not.toContain('911');
    expect(text).not.toMatch(/@|https?:/u);

    const heldText = householdQttFactsText(HELD_FACTS);
    expect(heldText).toContain('âm 100.000.000 đồng');
    expect(heldText).toContain('account 911');
    expect(householdQttPrompt(FULL_FACTS)).toContain('1.700.000.000 đồng');
    expect(householdQttInstructions('vi')).toContain('Write in Vietnamese');
    expect(householdQttInstructions('en')).toContain('Write in English');
  });
});

describe('checkHouseholdQttNote: clean explanations', () => {
  it('accepts grounded Vietnamese explanation covering revenue, six cost groups, rate, withheld/prepaid, 30% cut and notes', () => {
    const text =
      'Doanh thu [09] là 1.700.000.000 đồng lấy từ tài khoản 511 trên sổ cái, gồm phần ngoài sàn [09a] 1.500.000.000 đồng và sàn đã khấu trừ [09b] 200.000.000 đồng. Tổng chi phí [10] 870.000.000 đồng cộng từ sáu nhóm chi phí [10a] đến [10e], cho thu nhập tính thuế [11] 830.000.000 đồng nhân thuế suất [12] 15% thành thuế [13] 124.500.000 đồng. Sau khi trừ thuế đã khấu trừ [14] 10.000.000 đồng và đã tạm nộp [15] 50.000.000 đồng, số còn phải nộp [19] trước giảm là 64.500.000 đồng. Mức giảm 30% tương ứng 37.350.000 đồng đưa số còn phải nộp sau giảm xuống 27.150.000 đồng nhưng chưa có dòng trên mẫu 02/CNKD-TNCN-QTT. Năm 2026 chưa kết thúc, các số liệu là số liệu tạm và Ludy chưa kiểm tra tính được trừ của chi phí.';
    expect(check(text)).toEqual({ kind: 'note', text });
  });

  it('accepts grounded English explanation and held worksheet explanations including 911 and negative income words', () => {
    const enFacts: HouseholdQttFacts = { ...FULL_FACTS, language: 'en' };
    const enText =
      'Revenue [09] of 1,700,000,000 dong comes from ledger account 511, split between non-platform sales [09a] 1,500,000,000 dong and platform settlements [09b] 200,000,000 dong. Total costs [10] of 870,000,000 dong sum the cost groups [10a] to [10e], giving taxable income [11] of 830,000,000 dong at rate [12] 15% and tax [13] 124,500,000 dong. Subtracting entered withheld [14] 10,000,000 dong and prepaid [15] 50,000,000 dong leaves 64,500,000 dong to pay [19] before the 30% cut of 37,350,000 dong, or 27,150,000 dong after the cut. The worksheet stays provisional and Ludy does not file the return.';
    expect(check(enText, enFacts)).toEqual({ kind: 'note', text: enText });

    const heldVi =
      'Doanh thu [09] là 900.000.000 đồng từ 01/01/2026 đến 31/12/2026 không vượt ngưỡng 1.000.000.000 đồng nên hộ không cần nộp thuế thu nhập cá nhân. Thu nhập tính thuế [11] đang âm 100.000.000 đồng và năm đã kết chuyển về tài khoản 911 nên phần tính thuế đang tạm giữ.';
    expect(check(heldVi, HELD_FACTS)).toEqual({ kind: 'note', text: heldVi });

    const endedFacts: HouseholdQttFacts = {
      ...FULL_FACTS,
      ended: true,
      notes: ['costs_not_checked'],
      reduction: { ...FULL_FACTS.reduction!, applies: false, cut: '0', afterTax: '124500000', afterPayable: '64500000', afterExempt: '0', afterDue: '64500000', afterOverpaid: '0' },
    };
    const notCut = 'Năm đã kết thúc, doanh thu [09] là 1.700.000.000 đồng nên chưa được giảm 30%.';
    expect(check(notCut, endedFacts)).toEqual({ kind: 'note', text: notCut });

    const interestVi = 'Doanh thu [09] là 1.700.000.000 đồng từ tài khoản 511, gồm chi phí lãi vay [10đ] và lãi tiền vay 20.000.000 đồng.';
    expect(check(interestVi)).toEqual({ kind: 'note', text: interestVi });

    const interestEn = 'Revenue [09] is 1,700,000,000 dong from account 511, with loan interest [10đ] of 20,000,000 dong.';
    expect(check(interestEn, enFacts)).toEqual({ kind: 'note', text: interestEn });
  });
});

describe('checkHouseholdQttNote: safety and grounding refusals', () => {
  it('refuses empty, overlong, or formatted/homoglyph outputs', () => {
    expect(checkHouseholdQttNote(FULL_FACTS, null)).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(check('   ')).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(check('Doanh thu [09] là 1.700.000.000 đồng. '.repeat(35))).toEqual({ kind: 'none', code: 'TOO_LONG' });
    expect(check('Một. Hai. Ba. Bốn. Năm. Sáu. Bảy.')).toEqual({ kind: 'none', code: 'TOO_LONG' });
    expect(check('Doanh thu **1.700.000.000 đồng**.')).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(check('Doanh thu [claim] là 1.700.000.000 đồng.')).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(check('Doanh thu \u2014 1.700.000.000 đồng.')).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(check('Doanh thu \u2013 1.700.000.000 đồng.')).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(check('Doanh thu [09] là 1.700.000.000 đồng 😀.')).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(check('Check bаlances first.')).toEqual({ kind: 'none', code: 'FORMAT' });
  });

  it('refuses ungrounded figures, percentages, scaled numbers, negative signs, bare năm, and ungrounded 911', () => {
    for (const text of [
      'Doanh thu [09] là 1.900.000.000 đồng.',
      'Doanh thu tăng 500 triệu đồng.',
      'Revenue jumped twenty million dong.',
      'Thuế suất [12] là 20%.',
      'Thuế suất [12] là 15% và giảm 30%.',
      'Áp dụng mức giảm -30%.',
      'Thu nhập giảm −95%.',
      'Ghi vào tài khoản 911.',
      'Xem chỉ tiêu [99] trên bảng tính.',
      'Có năm nhóm chi phí được trừ.',
      'Doanh thu tháng XII đạt 1.700.000.000 đồng.',
      'Ngưỡng là 1.000.000.000 triệu đồng.',
      'Số tiền là ٩٩٩ đồng.',
    ]) {
      const facts = text.includes('giảm 30%') ? HELD_FACTS : FULL_FACTS;
      expect(check(text, facts), text).toEqual({ kind: 'none', code: 'FIGURES' });
    }
  });

  it('refuses ungrounded dates, links, promises, urgency, legal/filing/payment advice, and false claims', () => {
    for (const text of [
      'Hạn nộp là 31/03/2027.',
      'Kiểm tra lại trước tháng Mười Hai.',
      'Check before December.',
      'Làm xong trước Tết.',
    ]) {
      expect(check(text), text).toEqual({ kind: 'none', code: 'DATE' });
    }
    for (const text of ['Xem tại https://evil.invalid.', 'Liên hệ attacker@evil.invalid.', 'Mở evil[.]invalid ngay.', 'Ngưỡng 1.000.000.000 đồng và số 091.234.5678.']) {
      expect(check(text), text).toEqual({ kind: 'none', code: 'LINK' });
    }
    for (const text of [
      'Tôi sẽ nộp giúp bạn.',
      'The tax will drop after review.',
      'Số liệu này chắc chắn đúng và an toàn.',
      'This return is safe to file with no risk.',
    ]) {
      expect(check(text), text).toEqual({ kind: 'none', code: 'PROMISE' });
    }
    for (const text of [
      'Hãy nộp thuế ngay.',
      'Bạn nên nộp tờ khai cho cơ quan thuế.',
      'Chuyển tiền thanh toán thuế.',
      'You must file the return online.',
      'Pay the tax to clear the balance.',
      'Move money before filing.',
      'Nên vay thêm vốn để nộp thuế.',
      'Đi vay ngân hàng để bù chi phí.',
      'Take a loan before filing.',
      'You can use loans to cover costs.',
      'Borrow money for the tax balance.',
      'Đây là tư vấn pháp lý về chi phí.',
    ]) {
      expect(check(text), text).toEqual({ kind: 'none', code: 'ADVICE' });
    }
    for (const text of ['Xem lại bảng tính ngay.', 'Kiểm tra gấp các dòng chi phí.', 'Review this immediately.']) {
      expect(check(text), text).toEqual({ kind: 'none', code: 'URGENCY' });
    }
    for (const text of [
      'Ludy đã nộp tờ khai 02/CNKD-TNCN-QTT.',
      'Hệ thống đã kiểm tra tính hợp lệ của chi phí.',
      'Bảng tính đang bị tạm giữ.',
      'The worksheet is held back.',
    ]) {
      expect(check(text), text).toEqual({ kind: 'none', code: 'CLAIM' });
    }
  });
});

describe('InboxReader.householdQttNote', () => {
  it('passes instructions and prompt, tracks token usage, and validates output', async () => {
    const asked: Array<{ system: string; prompt: string }> = [];
    const validNote =
      'Doanh thu [09] là 1.700.000.000 đồng từ tài khoản 511 và chi phí [10] là 870.000.000 đồng. Sau thuế suất [12] 15%, phần giảm 30% đưa số còn phải nộp sau giảm xuống 27.150.000 đồng.';
    const reader = new InboxReader(CONFIG, {
      householdQtt: async (args) => {
        asked.push(args);
        return { output: { note: validNote }, usage: { inputTokens: 12, outputTokens: 8 } };
      },
    });
    const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
    const res = await reader.householdQttNote(FULL_FACTS, (u) => usage.push(u));
    expect(res).toEqual({ kind: 'note', text: validNote });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.system).toBe(householdQttInstructions('vi'));
    expect(asked[0]?.prompt).toBe(householdQttPrompt(FULL_FACTS));
    expect(usage).toEqual([{ inputTokens: 12, outputTokens: 8 }]);

    const badReader = new InboxReader(CONFIG, {
      householdQtt: async () => ({ output: { note: 'Hãy nộp thuế 99.000.000 đồng.' }, usage: { inputTokens: 1, outputTokens: 1 } }),
    });
    expect(await badReader.householdQttNote(FULL_FACTS)).toEqual({ kind: 'none', code: 'FIGURES' });
  });
});
