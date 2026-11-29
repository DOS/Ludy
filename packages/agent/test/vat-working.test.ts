// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's plain-words note beside the VAT return worksheet 01/GTGT (#5422): the closed facts hold no digit but the form line codes, a clean note passes in both languages, and every
// way a note can state a figure, a date, a link, a verdict, advice, a promise, urgency, a done-claim, or speak of what the facts do not hold is refused whole.
import { describe, expect, it } from 'vitest';
import { InboxReader, NOTE_CHECKS, checkVatWorkingNote, vatWorkingFactsText, vatWorkingInstructions, vatWorkingLines, vatWorkingPrompt, vatWorkingQuiet, type VatWorkingFacts } from '../src/index.ts';

const CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' };

const FACTS: VatWorkingFacts = {
  language: 'vi',
  kind: 'quarter',
  hasInput: true,
  hasOutput: true,
  outputAvailable: true,
  rates: ['5', '10'],
  warnings: ['check_payment'],
  carry: 'entered',
  carryEdited: false,
  filed: 'none',
  supplementary: true,
  lateSalesHere: false,
  unchecked: true,
  setAside: false,
  deduct: 'suggested',
};
const EN_FACTS: VatWorkingFacts = { ...FACTS, language: 'en' };
const QUIET_FACTS: VatWorkingFacts = { ...FACTS, hasInput: false, hasOutput: false, rates: [], warnings: [], supplementary: false, lateSalesHere: false, unchecked: false };

const check = (note: string, facts: VatWorkingFacts = FACTS) => checkVatWorkingNote(facts, { note });
const refused = (text: string, code: string, facts: VatWorkingFacts = FACTS) => expect(check(text, facts), text).toEqual({ kind: 'none', code });

const CLEAN_VI =
  'Các chỉ tiêu [23] và [24] lấy từ hóa đơn mua vào của kỳ này, còn [27] và [28] lấy từ hóa đơn bán ra theo từng mức thuế suất. Chỉ tiêu [22] lấy từ [43] của tờ khai kỳ trước đã được đánh dấu. Khối bổ sung liệt kê các hóa đơn bán ra lập sau khi kỳ đã đóng và nằm ngoài tổng. Một số hóa đơn mua vào chưa có chứng từ thanh toán không dùng tiền mặt, nên được hiện cảnh báo.';
const CLEAN_EN =
  'Lines [23] and [24] come from the purchase invoices of this period, while [27] and [28] come from the sales invoices grouped by rate. Line [22] is taken from [43] of the return of the previous period that is marked as filed. The supplementary block lists sales invoiced after the period closed, and they stay outside the totals. Some purchase invoices have no checked proof of non-cash payment yet, so a flag is shown.';

describe('vatWorkingFactsText and the form lines', () => {
  it('names the lines of the facts, in order, and only those', () => {
    expect(vatWorkingLines(FACTS)).toEqual(['22', '23', '24', '25', '27', '28', '30', '31', '32', '33', '34', '35', '40', '43']);
    expect(vatWorkingLines({ ...FACTS, hasInput: false, hasOutput: false })).toEqual(['22', '25', '40', '43']);
    expect(vatWorkingLines({ ...FACTS, rates: ['0', '5', '8', '10', 'KCT', 'KKKNT', 'other'] })).toEqual(['22', '23', '24', '25', '26', '27', '28', '29', '30', '31', '32', '32a', '33', '34', '35', '40', '43']);
    const text = vatWorkingFactsText(FACTS);
    expect(text).toContain('Form 01/GTGT VAT working for a quarter');
    expect(text).toContain('[22] the amount carried over from the return of the previous period');
    expect(text).toContain('[30] sales at the low rate');
    expect(text).not.toContain('[29]');
    expect(text).not.toContain('[32a]');
    expect(vatWorkingFactsText({ ...FACTS, hasInput: false })).not.toContain('[23]');
  });

  it('holds no digit but a form line code and the form name, no percent and no amount, for any facts', () => {
    const everything: VatWorkingFacts = {
      ...FACTS,
      rates: ['0', '5', '8', '10', 'KCT', 'KKKNT', 'other'],
      warnings: ['rate_unknown', 'rate_split', 'reduced_rate_outside_period', 'lines_mismatch', 'vat_mismatch', 'declared_late', 'check_payment', 'late_sale'],
      carry: 'missing',
      carryEdited: true,
      filed: 'computed',
      lateSalesHere: true,
      setAside: true,
      outputAvailable: false,
    };
    for (const facts of [FACTS, everything, QUIET_FACTS]) {
      const text = vatWorkingFactsText(facts).replace(/\[\d{2}a?\]/gu, '').replace('01/GTGT', '');
      expect(text).not.toMatch(/\d/u);
      expect(text).not.toMatch(/%|https?:|@/u);
    }
    expect(vatWorkingFactsText(everything)).toContain('Ludy has no source of sales invoices yet');
    expect(vatWorkingFactsText(everything)).toContain('the person typed another amount in [22]');
  });

  it('builds the instructions and the prompt, and says when there is nothing to say', () => {
    expect(vatWorkingInstructions('vi')).toContain('Write in Vietnamese');
    expect(vatWorkingInstructions('en')).toContain('Write in English');
    expect(vatWorkingInstructions('vi')).toContain('Write no number, amount, count, percentage, date or number word');
    expect(vatWorkingPrompt(FACTS)).toContain(vatWorkingFactsText(FACTS));
    expect(vatWorkingQuiet(QUIET_FACTS)).toBe(true);
    expect(vatWorkingQuiet(FACTS)).toBe(false);
    expect(vatWorkingQuiet({ ...QUIET_FACTS, warnings: ['rate_split'] })).toBe(false);
    expect(vatWorkingQuiet({ ...QUIET_FACTS, lateSalesHere: true })).toBe(false);
  });
});

describe('checkVatWorkingNote: clean notes', () => {
  it('accepts a grounded Vietnamese and English note', () => {
    expect(check(CLEAN_VI)).toEqual({ kind: 'note', text: CLEAN_VI });
    expect(check(CLEAN_EN, EN_FACTS)).toEqual({ kind: 'note', text: CLEAN_EN });
  });

  it('accepts a flag, a filed return and a mention of the form only when the facts hold them', () => {
    const flagged = 'Hóa đơn mua vào bị cảnh báo vì có dòng chưa rõ thuế suất.';
    expect(check(flagged, { ...FACTS, warnings: ['rate_unknown'] })).toEqual({ kind: 'note', text: flagged });
    const filed = 'Tờ khai kỳ này đã được đánh dấu nộp.';
    expect(check(filed, { ...FACTS, filed: 'entered' })).toEqual({ kind: 'note', text: filed });
    const form = 'Bảng tính 01/GTGT lấy chỉ tiêu [35] từ các hóa đơn bán ra.';
    expect(check(form)).toEqual({ kind: 'note', text: form });
    // "phải nộp" names line [40] and stays allowed
    const payable = 'Số thuế phải nộp ở [40] do tờ khai tính ra.';
    expect(check(payable)).toEqual({ kind: 'note', text: payable });
  });
});

describe('the facts can be paraphrased', () => {
  // A note that repeats the code-owned wording of the facts must not be refused by the guards that wording meets (a word like "zero" or "was filed" in the facts would make a faithful note fail).
  const everything: VatWorkingFacts = {
    ...EN_FACTS,
    rates: ['0', '5', '8', '10', 'KCT', 'KKKNT', 'other'],
    warnings: ['rate_unknown', 'rate_split', 'reduced_rate_outside_period', 'lines_mismatch', 'vat_mismatch', 'declared_late', 'check_payment', 'late_sale'],
    carryEdited: true,
    lateSalesHere: true,
    setAside: true,
  };
  const variants: VatWorkingFacts[] = [
    everything,
    { ...everything, carry: 'missing', filed: 'none', deduct: 'none' },
    { ...everything, carry: 'computed', filed: 'computed', deduct: 'all', unchecked: false, setAside: false },
    { ...EN_FACTS, carry: 'entered', filed: 'entered', warnings: [] },
  ];
  const pieces = (facts: VatWorkingFacts): string[] =>
    vatWorkingFactsText(facts)
      .split('\n')
      .slice(4)
      .flatMap((line) => (line.startsWith('- [') ? [`Line ${line.slice(2)}`] : line.slice(line.indexOf(': ') + 2).split('; ')))
      .filter((piece) => piece !== 'none' && piece !== '')
      .map((piece) => `${piece.charAt(0).toUpperCase()}${piece.slice(1)}.`);

  it('holds in English for every sentence of the facts, for every combination tried', () => {
    for (const facts of variants) {
      for (const piece of pieces(facts)) expect(check(piece, facts), piece).toEqual({ kind: 'note', text: piece });
    }
  });
});

describe('checkVatWorkingNote: grounding of presence, rates and the choices', () => {
  const ok = (text: string, facts: VatWorkingFacts = FACTS) => expect(check(text, facts), text).toEqual({ kind: 'note', text });

  it('refuses a side said to be empty when it has invoices, and a side spoken of when it has none', () => {
    refused('Kỳ này không có hóa đơn mua vào.', 'GROUNDING');
    refused('There are no purchase invoices in this period.', 'GROUNDING', EN_FACTS);
    refused('Kỳ này không có hóa đơn bán ra.', 'GROUNDING');
    // a side with no invoice: saying so is fine, describing what it holds is not
    const noPurchases: VatWorkingFacts = { ...FACTS, hasInput: false, unchecked: false, warnings: [] };
    refused('Các chỉ tiêu lấy từ hóa đơn mua vào của kỳ này.', 'GROUNDING', noPurchases);
    ok('Kỳ này không có hóa đơn mua vào, nên [22] lấy từ [43] của tờ khai kỳ trước.', noPurchases);
    const noSales: VatWorkingFacts = { ...FACTS, hasOutput: false, outputAvailable: false, rates: [], supplementary: false, lateSalesHere: false };
    refused('Doanh thu lấy từ hóa đơn bán ra của kỳ này.', 'GROUNDING', noSales);
    ok('Chưa có nguồn hóa đơn bán ra, nên chỉ có phần mua vào.', noSales);
    ok('There is no source of sales invoices yet, so only purchases are shown.', { ...noSales, language: 'en' });
  });

  it('refuses a rate named by its place in the form when the sales hold no such rate', () => {
    refused('Doanh thu bán ra có cả thuế suất phổ thông.', 'GROUNDING', { ...FACTS, rates: ['5'] });
    ok('Doanh thu bán ra có cả thuế suất phổ thông.');
    refused('Some sales are at the low rate.', 'GROUNDING', { ...EN_FACTS, rates: ['10'] });
    ok('Some sales are at the low rate.', EN_FACTS);
    refused('Có doanh thu không chịu thuế.', 'GROUNDING');
    ok('Có doanh thu không chịu thuế.', { ...FACTS, rates: ['KCT'] });
    refused('Có doanh thu ở thuế suất không.', 'GROUNDING');
    ok('Có doanh thu ở thuế suất không.', { ...FACTS, rates: ['0'] });
    // "thuế suất không rõ" is an unknown rate, not the zero rate
    ok('Hóa đơn bị cảnh báo vì thuế suất không rõ.', { ...FACTS, warnings: ['rate_unknown'] });
  });

  it('refuses the [25] choice and an edited [22] said otherwise than the facts hold them', () => {
    refused('Chỉ tiêu [25] được để trống.', 'GROUNDING');
    ok('Chỉ tiêu [25] được để trống.', { ...FACTS, deduct: 'none' });
    refused('The exported file puts all of [24] in [25].', 'GROUNDING', EN_FACTS);
    ok('The exported file puts all of [24] in [25].', { ...EN_FACTS, deduct: 'all' });
    refused('The file puts [24] less the VAT set aside in [25].', 'GROUNDING', { ...EN_FACTS, deduct: 'none' });
    ok('The file puts [24] less the VAT set aside in [25].', EN_FACTS);
    refused('The person typed another amount in [22].', 'GROUNDING', EN_FACTS);
    ok('The person typed another amount in [22].', { ...EN_FACTS, carryEdited: true });
    // "[22] is empty unless typed" is no claim that it was edited
    ok('Line [22] stays empty unless the person types an amount.', { ...EN_FACTS, carry: 'missing' });
  });
});

describe('checkVatWorkingNote: grounding, review follow-ups', () => {
  const ok = (text: string, facts: VatWorkingFacts = FACTS) => expect(check(text, facts), text).toEqual({ kind: 'note', text });

  it('lets a side be described when the facts speak of it some other way (a supplementary block, a late sale, a payment check)', () => {
    ok('Khối bổ sung liệt kê các hóa đơn bán ra lập sau khi kỳ đã đóng.', { ...FACTS, hasOutput: false, rates: [] });
    ok('Some sales invoiced here are counted in that earlier period.', { ...EN_FACTS, hasOutput: false, supplementary: false, lateSalesHere: true, rates: [] });
    ok('Some purchase invoices have no checked proof of non-cash payment yet.', { ...EN_FACTS, hasInput: false });
    // [25] is always shown, so the purchase VAT is named even when there is no purchase invoice
    ok('Thuế đầu vào ở [25] do người lập chọn cách tính.', { ...FACTS, hasInput: false, unchecked: false });
  });

  it('keeps faithful paraphrases of the unknown rate and of an amount shown apart', () => {
    ok('Hóa đơn bị cảnh báo vì thuế suất không được xác định.', { ...FACTS, warnings: ['rate_unknown'] });
    ok('Các khoản này được tách riêng khỏi các dòng của tờ khai.', { ...FACTS, deduct: 'none' });
  });

  it('refuses a quarter, a turn or a count said with "một", "tư" or "năm", and the empty-side synonyms', () => {
    for (const text of ['Đây là quý tư.', 'Đây là quý một.', 'Kỳ này là kỳ quý tư.', 'Có năm mức thuế suất.', 'Có tư chứng từ.', 'Chỉ có một hóa đơn mua vào.']) refused(text, 'FIGURES');
    refused('Kỳ này không phát sinh hóa đơn mua vào.', 'GROUNDING');
    refused('Kỳ này không có doanh thu.', 'GROUNDING');
    refused('There are no invoices for purchases.', 'GROUNDING', EN_FACTS);
    refused('Chưa có kỳ trước nào được đánh dấu.', 'GROUNDING');
    refused('Some sales are at the normal rate.', 'GROUNDING', { ...EN_FACTS, rates: ['5'] });
  });
});

describe('checkVatWorkingNote: Vietnamese number words (this note only)', () => {
  it('lets the plain words "một", "năm", "tư" and "đôi khi" through and still refuses a number', () => {
    for (const text of [
      'Một hóa đơn mua vào bị cảnh báo vì chưa có chứng từ thanh toán không dùng tiền mặt.',
      'Chỉ tiêu [22] lấy từ [43] của tờ khai kỳ trước, không phải của cả năm.',
      'Bảng tính này không phải là tư vấn.',
      'Đôi khi chỉ tiêu [22] lấy từ [43] của tờ khai kỳ trước.',
    ]) {
      expect(check(text), text).toEqual({ kind: 'note', text });
    }
    for (const text of ['Có hai hóa đơn mua vào.', 'Có năm hóa đơn mua vào.', 'Có hai mươi tư hóa đơn mua vào.', 'Có tư dòng cảnh báo.', 'Có một chục hóa đơn mua vào.', 'Có ba trăm hóa đơn mua vào.']) {
      refused(text, 'FIGURES');
    }
  });

  it('leaves the shared word list of the other notes as it was', () => {
    // The month-close and ask-books notes still refuse every one of these (they are given no figure at all).
    for (const text of ['một hóa đơn', 'cả năm', 'tư vấn']) expect(NOTE_CHECKS.VI_NUMBER.test(text), text).toBe(true);
  });
});

describe('checkVatWorkingNote: refusals', () => {
  it('refuses nothing to say, an empty note and one that is too long', () => {
    expect(checkVatWorkingNote(QUIET_FACTS, { note: CLEAN_VI })).toEqual({ kind: 'none', code: 'QUIET' });
    refused('   ', 'EMPTY');
    expect(checkVatWorkingNote(FACTS, null)).toEqual({ kind: 'none', code: 'EMPTY' });
    refused('Chỉ tiêu [22] lấy từ kỳ trước. '.repeat(30), 'TOO_LONG');
    refused('Câu một. '.repeat(6), 'TOO_LONG');
  });

  it('refuses every figure: a digit, a percent, a number in words, a roman numeral, a minus, a currency mark, a code the facts do not name', () => {
    for (const text of [
      'Chỉ tiêu [22] lấy từ kỳ trước và bằng 1.200.000 đồng.',
      'Dòng [30] là doanh thu bán ra ở thuế suất 5%.',
      'Chỉ tiêu [22] lấy từ tờ khai kỳ trước và có hai hóa đơn.',
      'Dòng [30] tính theo mười phần trăm.',
      'Chỉ tiêu [22] của quý II lấy từ kỳ trước.',
      'Chỉ tiêu [22] là -5.',
      'Chỉ tiêu [22] bằng ₫.',
      'Chỉ tiêu [99] lấy từ hóa đơn mua vào.',
      // [29] is the zero-rate sales line: the facts hold no sale at that rate, so it is no line of this working.
      'Chỉ tiêu [29] là doanh thu ở thuế suất không.',
    ]) {
      refused(text, 'FIGURES');
    }
    refused('Line [22] comes from the previous period and holds three invoices.', 'FIGURES', EN_FACTS);
    refused('Line [22] shows a rate of ten percent.', 'FIGURES', EN_FACTS);
  });

  it('refuses a date or period name, a link or contact, formatting and another script', () => {
    refused('Chỉ tiêu [22] lấy từ kỳ trước, tính đến hôm nay.', 'DATE');
    refused('Chỉ tiêu [22] của tháng này lấy từ kỳ trước.', 'DATE');
    refused('Line [22] comes from the previous period, as of today.', 'DATE', EN_FACTS);
    refused('Xem thêm tại https://example.com/vat.', 'LINK');
    refused('Gửi thắc mắc tới ke.toan@example.com.', 'LINK');
    refused('**Chỉ tiêu [22]** lấy từ kỳ trước.', 'FORMAT');
    refused('- Chỉ tiêu [22] lấy từ kỳ trước.', 'FORMAT');
    // dashes are refused spaced or not (written as escapes: no dash character stands in this file)
    refused('Chỉ tiêu [22] lấy từ kỳ trước \u2014 theo tờ khai.', 'FORMAT');
    refused('Chỉ tiêu [22] lấy từ kỳ trước\u2014theo tờ khai.', 'FORMAT');
    refused('Chỉ tiêu [22] lấy từ kỳ trước\u2013theo tờ khai.', 'FORMAT');
    refused('Chỉ tiêu [22] lấy từ kỳ trước 日本.', 'FORMAT');
    refused('Chỉ tiêu [22] lấy từ kỳ trước, tờ khаi.', 'FORMAT');
    refused('Hệ thống đã tự động phê duyệt tờ khai.', 'CLAIM');
  });

  it('refuses a promise, certainty, a done-claim, advice and urgency (the guards the household note shares)', () => {
    refused('Chỉ tiêu [22] sẽ lấy từ kỳ trước.', 'PROMISE');
    refused('Chỉ tiêu [22] chắc chắn lấy từ kỳ trước.', 'PROMISE');
    refused('Line [22] will come from the previous period.', 'PROMISE', EN_FACTS);
    refused('Ludy đã nộp tờ khai kỳ này.', 'CLAIM');
    refused('Bạn nên nộp tờ khai.', 'ADVICE');
    refused('Hãy chuyển tiền cho nhà cung cấp.', 'ADVICE');
    refused('You should file the return.', 'ADVICE', EN_FACTS);
    refused('Chỉ tiêu [22] lấy từ kỳ trước, xem gấp.', 'URGENCY');
    refused('Check line [22] immediately.', 'URGENCY', EN_FACTS);
  });

  it('refuses a verdict on whether anything is deductible, valid or correct, and a bare duty', () => {
    refused('Khoản [24] được khấu trừ đầy đủ.', 'VERDICT');
    refused('Số liệu ở [35] là chính xác.', 'VERDICT');
    refused('The VAT in [24] is deductible.', 'VERDICT', EN_FACTS);
    refused('The VAT in [24] can be deducted.', 'VERDICT', EN_FACTS);
    refused('Line [24] is allowed.', 'VERDICT', EN_FACTS);
    refused('Line [24] is mandatory.', 'VERDICT', EN_FACTS);
    refused('Chỉ tiêu [24] có thể khấu trừ.', 'VERDICT');
    refused('Chỉ tiêu [24] bắt buộc.', 'VERDICT');
    refused('Chỉ tiêu [24] đã được chấp nhận.', 'VERDICT');
    refused('Chỉ tiêu [22] cần được kiểm tra.', 'ADVICE');
    refused('You should look at line [22].', 'ADVICE', EN_FACTS);
    refused('You have to check line [24].', 'ADVICE', EN_FACTS);
    // a sentence that opens with "check", "verify" or "xem" is an instruction, and a check said to be done is a claim Ludy does not make
    refused('Check line [24] before filing.', 'ADVICE', EN_FACTS);
    refused('Verify line [24].', 'ADVICE', EN_FACTS);
    refused('Kiểm tra chỉ tiêu [24].', 'ADVICE');
    refused('Xem lại chỉ tiêu [24].', 'ADVICE');
    refused('Chỉ tiêu [24] phải được kiểm tra.', 'ADVICE');
    refused('Kế toán nên kiểm tra chỉ tiêu [24].', 'ADVICE');
    refused('Ludy đã kiểm tra chỉ tiêu [24].', 'CLAIM');
    refused('Chỉ tiêu [24] đã được kiểm tra.', 'CLAIM');
    // "nên" advises at the start of a sentence, and is only the conjunction "so" inside one (the clean note above holds one).
    refused('Nên xem lại chỉ tiêu [22].', 'ADVICE');
  });

  it('refuses a note that speaks of what the facts do not hold', () => {
    const none: VatWorkingFacts = { ...FACTS, supplementary: false, lateSalesHere: false, warnings: [], unchecked: false, setAside: false, deduct: 'none' };
    // a supplementary block that is not there
    refused('Khối bổ sung liệt kê các hóa đơn lập sau khi kỳ đã đóng.', 'GROUNDING', none);
    // this period's return marked filed when it is not
    refused('Tờ khai kỳ này đã được đánh dấu nộp.', 'GROUNDING');
    // the carry-forward said to come from a previous return when none is marked, and said to be missing when one is
    refused('Chỉ tiêu [22] lấy từ [43] của tờ khai kỳ trước.', 'GROUNDING', { ...FACTS, carry: 'missing' });
    refused('Chưa có tờ khai kỳ trước nào được đánh dấu.', 'GROUNDING');
    // a flag the invoices do not carry
    refused('Hóa đơn mua vào bị cảnh báo vì chưa rõ thuế suất.', 'GROUNDING', none);
    refused('Một số hóa đơn mua vào chưa có chứng từ thanh toán không dùng tiền mặt.', 'GROUNDING', none);
    // the same words are fine when the facts hold the thing
    expect(check('Khối bổ sung liệt kê các hóa đơn lập sau khi kỳ đã đóng.').kind).toBe('note');
    expect(check('Chỉ tiêu [22] lấy từ [43] của tờ khai kỳ trước.').kind).toBe('note');
    expect(check('Một số hóa đơn mua vào chưa có chứng từ thanh toán không dùng tiền mặt.').kind).toBe('note');
  });

  it('keeps the previous return out of the claim about this period\'s own return', () => {
    // [22] comes from the previous return, which may well be marked as filed while this period's is not.
    expect(check('Chỉ tiêu [22] lấy từ [43] của tờ khai kỳ trước đã được đánh dấu nộp.').kind).toBe('note');
  });
});

describe('InboxReader.vatWorkingNote', () => {
  it('passes the instructions and the prompt, reports the tokens used, checks the output and never asks for nothing to say', async () => {
    const asked: Array<{ system: string; prompt: string }> = [];
    const reader = new InboxReader(CONFIG, {
      vatWorking: async (args) => {
        asked.push(args);
        return { output: { note: CLEAN_VI }, usage: { inputTokens: 12, outputTokens: 8 } };
      },
    });
    const usage: Array<{ inputTokens: number; outputTokens: number }> = [];
    expect(await reader.vatWorkingNote(FACTS, (u) => usage.push(u))).toEqual({ kind: 'note', text: CLEAN_VI });
    expect(asked).toEqual([{ system: vatWorkingInstructions('vi'), prompt: vatWorkingPrompt(FACTS) }]);
    expect(usage).toEqual([{ inputTokens: 12, outputTokens: 8 }]);

    const bad = new InboxReader(CONFIG, { vatWorking: async () => ({ output: { note: 'Hãy nộp thuế.' }, usage: { inputTokens: 1, outputTokens: 1 } }) });
    expect(await bad.vatWorkingNote(FACTS)).toEqual({ kind: 'none', code: 'ADVICE' });

    const quiet = new InboxReader(CONFIG, {
      vatWorking: async () => {
        throw new Error('the model must not be asked when there is nothing to say');
      },
    });
    expect(await quiet.vatWorkingNote(QUIET_FACTS)).toEqual({ kind: 'none', code: 'QUIET' });
  });
});
