// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Tier 1 deterministic Ly Action Draft parser & decimal.js VND normalization (Wave 68a, #8065).
import { describe, expect, it } from 'vitest';
import {
  LY_ACTION_INTENTS,
  parseLyActionDraftDeterministic,
  parseVndAmountToken,
  targetPathForLyActionIntent,
} from '../src/domain/ly-action-draft.ts';

describe('Wave 68a Tier 1 deterministic VND amount parser (decimal.js)', () => {
  it('normalizes Vietnamese and English scaled amounts accurately with zero float drift', () => {
    expect(parseVndAmountToken('5 triệu')).toBe('5000000');
    expect(parseVndAmountToken('5tr')).toBe('5000000');
    expect(parseVndAmountToken('1,5tr')).toBe('1500000');
    expect(parseVndAmountToken('1.5tr')).toBe('1500000');
    expect(parseVndAmountToken('1,2tr')).toBe('1200000');
    expect(parseVndAmountToken('2.5tr')).toBe('2500000');
    expect(parseVndAmountToken('2,5 triệu')).toBe('2500000');
    expect(parseVndAmountToken('2tr5')).toBe('2500000');
    expect(parseVndAmountToken('12tr345')).toBe('12345000');
    expect(parseVndAmountToken('12.35 triệu')).toBe('12350000');
    expect(parseVndAmountToken('500k')).toBe('500000');
    expect(parseVndAmountToken('500 nghìn')).toBe('500000');
    expect(parseVndAmountToken('500 ngàn')).toBe('500000');
    expect(parseVndAmountToken('1.200k')).toBe('1200000');
    expect(parseVndAmountToken('1,200k')).toBe('1200000');
    expect(parseVndAmountToken('1.500 nghìn')).toBe('1500000');
    expect(parseVndAmountToken('1.500 ngàn')).toBe('1500000');
    expect(parseVndAmountToken('1.200,5k')).toBe('1200500');
    expect(parseVndAmountToken('1,200.5k')).toBe('1200500');
    expect(parseVndAmountToken('1.200.000k')).toBe('1200000000');
    expect(parseVndAmountToken('1.5k')).toBe('1500');
    expect(parseVndAmountToken('1,5k')).toBe('1500');
    expect(parseVndAmountToken('0.500k')).toBe('500');
    expect(parseVndAmountToken('1.2 tỷ')).toBe('1200000000');
    expect(parseVndAmountToken('0,0005 tỷ')).toBe('500000');
    expect(parseVndAmountToken('1.2345 triệu')).toBe('1234500');
    expect(parseVndAmountToken('1ty25')).toBe('1250000000');
    expect(parseVndAmountToken('1ti25')).toBe('1250000000');
    expect(parseVndAmountToken('1.200,5 triệu')).toBe('1200500000');
    expect(parseVndAmountToken('1.200.000')).toBe('1200000');
    expect(parseVndAmountToken('5.000.000')).toBe('5000000');
    expect(parseVndAmountToken('5,000,000đ')).toBe('5000000');
    expect(parseVndAmountToken('500000 vnd')).toBe('500000');
  });

  it('rejects negative, zero, non-numeric, ambiguous, malformed, and overflow amounts', () => {
    expect(parseVndAmountToken('-500k')).toBeNull();
    expect(parseVndAmountToken('0tr')).toBeNull();
    expect(parseVndAmountToken('0đ')).toBeNull();
    expect(parseVndAmountToken('0.000k')).toBeNull();
    expect(parseVndAmountToken('abc')).toBeNull();
    expect(parseVndAmountToken('9999999999999999')).toBeNull();
    // Ambiguous 3-digit single-separator million/billion shorthand must fail cleanly rather than guess 1000x wrong.
    expect(parseVndAmountToken('1.200 triệu')).toBeNull();
    expect(parseVndAmountToken('12.345 triệu')).toBeNull();
    expect(parseVndAmountToken('1,200tr')).toBeNull();
    expect(parseVndAmountToken('1.200 tỷ')).toBeNull();
    // Malformed grouping, mixed separators, or sub-dong shorthand.
    expect(parseVndAmountToken('1.2345k')).toBeNull();
    expect(parseVndAmountToken('1234.500k')).toBeNull();
    expect(parseVndAmountToken('1.2.3k')).toBeNull();
    expect(parseVndAmountToken('1..5tr')).toBeNull();
    expect(parseVndAmountToken('1.200,000')).toBeNull();
    expect(parseVndAmountToken('1.20.000')).toBeNull();
    expect(parseVndAmountToken('0.500')).toBeNull();
  });
});

describe('Wave 68a Tier 1 deterministic Ly action draft parser', () => {
  const TODAY = '2026-12-11';

  it('exposes the exact 6 closed intents mapped to valid Finance routes', () => {
    expect(LY_ACTION_INTENTS).toEqual([
      'prefill_cash_voucher',
      'prefill_payment_reminder',
      'open_vat_report',
      'open_month_end_hub',
      'open_expense_budgets',
      'open_intake_dropzone',
    ]);
    expect(targetPathForLyActionIntent('prefill_cash_voucher')).toBe('/vouchers');
    expect(targetPathForLyActionIntent('prefill_payment_reminder')).toBe('/payment-reminders');
    expect(targetPathForLyActionIntent('open_vat_report')).toBe('/vat');
    expect(targetPathForLyActionIntent('open_month_end_hub')).toBe('/accounting/month-end');
    expect(targetPathForLyActionIntent('open_expense_budgets')).toBe('/budgets');
    expect(targetPathForLyActionIntent('open_intake_dropzone')).toBe('/intake');
  });

  it('parses cash payment and receipt vouchers with decimal.js amounts and memos', () => {
    const pay = parseLyActionDraftDeterministic('tạo phiếu chi 5 triệu trả tiền điện', TODAY);
    expect(pay).not.toBeNull();
    expect(pay?.intent).toBe('prefill_cash_voucher');
    expect(pay?.targetPath).toBe('/vouchers');
    expect(pay?.source).toBe('deterministic');
    expect(pay?.confidence).toBe('high');
    expect(pay?.prefill).toMatchObject({
      voucherType: 'cash_payment',
      amount: '5000000',
      currency: 'VND',
      memo: 'trả tiền điện',
      date: TODAY,
    });

    const receipt = parseLyActionDraftDeterministic('phiếu thu 2.5tr tiền hàng', TODAY);
    expect(receipt?.intent).toBe('prefill_cash_voucher');
    expect(receipt?.prefill).toMatchObject({
      voucherType: 'cash_receipt',
      amount: '2500000',
      currency: 'VND',
      memo: 'tiền hàng',
      date: TODAY,
    });

    const shortPay = parseLyActionDraftDeterministic('chi 500k tiền gửi xe', TODAY);
    expect(shortPay?.intent).toBe('prefill_cash_voucher');
    expect(shortPay?.prefill).toMatchObject({
      voucherType: 'cash_payment',
      amount: '500000',
      currency: 'VND',
      memo: 'tiền gửi xe',
    });

    const bankDebit = parseLyActionDraftDeterministic('báo nợ 1.2 tỷ thanh toán nhà cung cấp', TODAY);
    expect(bankDebit?.intent).toBe('prefill_cash_voucher');
    expect(bankDebit?.prefill.voucherType).toBe('bank_debit');
    expect(bankDebit?.prefill.amount).toBe('1200000000');

    const groupedK = parseLyActionDraftDeterministic('chi 1.200k tiền điện tháng 12', TODAY);
    expect(groupedK?.intent).toBe('prefill_cash_voucher');
    expect(groupedK?.prefill).toMatchObject({
      voucherType: 'cash_payment',
      amount: '1200000',
      currency: 'VND',
      memo: 'tiền điện tháng 12',
    });

    const groupedNghin = parseLyActionDraftDeterministic('tạo phiếu chi 1.500 nghìn mua văn phòng phẩm', TODAY);
    expect(groupedNghin?.prefill.amount).toBe('1500000');
    expect(groupedNghin?.prefill.memo).toBe('mua văn phòng phẩm');

    const commaTr = parseLyActionDraftDeterministic('phiếu chi 1,5tr tiền điện', TODAY);
    expect(commaTr?.prefill.amount).toBe('1500000');

    const dotTr = parseLyActionDraftDeterministic('phiếu chi 1.5tr tiền điện', TODAY);
    expect(dotTr?.prefill.amount).toBe('1500000');

    const groupedPlain = parseLyActionDraftDeterministic('phiếu chi 1.200.000 tiền nước', TODAY);
    expect(groupedPlain?.prefill.amount).toBe('1200000');

    // Compact shorthand followed by sentence punctuation must keep full fractional part.
    const compactComma = parseLyActionDraftDeterministic('phiếu chi 2 triệu 5, tiền thuê', TODAY);
    expect(compactComma?.prefill.amount).toBe('2500000');
    expect(compactComma?.prefill.memo).toBe('tiền thuê');

    const compactPeriod = parseLyActionDraftDeterministic('chi 2tr5.', TODAY);
    expect(compactPeriod?.prefill.amount).toBe('2500000');

    const fourDecimalBillion = parseLyActionDraftDeterministic('phiếu chi 0,0005 tỷ tiền cọc', TODAY);
    expect(fourDecimalBillion?.prefill.amount).toBe('500000');
  });

  it('never silently produces a wrong amount for ambiguous, negative, or malformed prompt tokens', () => {
    const ambiguousMillion = parseLyActionDraftDeterministic('phiếu chi 1.200 triệu tiền thuê', TODAY);
    expect(ambiguousMillion?.intent).toBe('prefill_cash_voucher');
    expect(ambiguousMillion?.prefill.amount).toBeUndefined();
    expect(ambiguousMillion?.confidence).toBe('medium');

    // Short verb form with ambiguous primary amount still returns a deterministic draft with empty amount (no AI guessing).
    const shortAmbiguous = parseLyActionDraftDeterministic('chi 1.200 triệu tiền thuê', TODAY);
    expect(shortAmbiguous?.intent).toBe('prefill_cash_voucher');
    expect(shortAmbiguous?.prefill.voucherType).toBe('cash_payment');
    expect(shortAmbiguous?.prefill.amount).toBeUndefined();
    expect(shortAmbiguous?.confidence).toBe('medium');

    // Ambiguous primary amount followed by a secondary deposit must NOT substitute the secondary amount.
    const ambiguousWithSecondary = parseLyActionDraftDeterministic('phiếu chi 1.200 triệu, đã cọc 500k', TODAY);
    expect(ambiguousWithSecondary?.intent).toBe('prefill_cash_voucher');
    expect(ambiguousWithSecondary?.prefill.amount).toBeUndefined();

    // Negative explicit currency followed by a grouped number must NOT fall through to the grouped number.
    const negativeCurrencyWithGrouped = parseLyActionDraftDeterministic('phiếu chi -500.000đ hóa đơn 1.200', TODAY);
    expect(negativeCurrencyWithGrouped?.intent).toBe('prefill_cash_voucher');
    expect(negativeCurrencyWithGrouped?.prefill.amount).toBeUndefined();

    const malformedK = parseLyActionDraftDeterministic('phiếu chi 1.2.3k tiền ăn', TODAY);
    expect(malformedK?.intent).toBe('prefill_cash_voucher');
    expect(malformedK?.prefill.amount).toBeUndefined();

    const negativeK = parseLyActionDraftDeterministic('phiếu chi -500k tiền ăn', TODAY);
    expect(negativeK?.intent).toBe('prefill_cash_voucher');
    expect(negativeK?.prefill.amount).toBeUndefined();

    const mixedSep = parseLyActionDraftDeterministic('phiếu chi 1.200,000 tiền hàng', TODAY);
    expect(mixedSep?.intent).toBe('prefill_cash_voucher');
    expect(mixedSep?.prefill.amount).toBeUndefined();
  });

  it('parses payment reminders with extracted counterparty query', () => {
    const reminder = parseLyActionDraftDeterministic('nhắc nợ công ty ABC', TODAY);
    expect(reminder).not.toBeNull();
    expect(reminder?.intent).toBe('prefill_payment_reminder');
    expect(reminder?.targetPath).toBe('/payment-reminders');
    expect(reminder?.prefill.partyQuery).toBe('công ty ABC');

    const enReminder = parseLyActionDraftDeterministic('payment reminder for Acme Corp', TODAY);
    expect(enReminder?.intent).toBe('prefill_payment_reminder');
    expect(enReminder?.prefill.partyQuery).toBe('Acme Corp');
  });

  it('parses VAT report periods for quarters, months, and relative periods', () => {
    const q4 = parseLyActionDraftDeterministic('bảng kê VAT quý 4', TODAY);
    expect(q4?.intent).toBe('open_vat_report');
    expect(q4?.targetPath).toBe('/vat');
    expect(q4?.prefill.period).toBe('2026-Q4');

    const m11 = parseLyActionDraftDeterministic('tờ khai thuế GTGT tháng 11', TODAY);
    expect(m11?.intent).toBe('open_vat_report');
    expect(m11?.prefill.period).toBe('2026-11');

    const lastMonth = parseLyActionDraftDeterministic('VAT report last month', '2026-01-15');
    expect(lastMonth?.intent).toBe('open_vat_report');
    expect(lastMonth?.prefill.period).toBe('2025-12');
  });

  it('parses month-end hub, expense budgets, and intake dropzone intents', () => {
    const monthEnd = parseLyActionDraftDeterministic('chốt sổ tháng 11', TODAY);
    expect(monthEnd?.intent).toBe('open_month_end_hub');
    expect(monthEnd?.targetPath).toBe('/accounting/month-end');
    expect(monthEnd?.prefill.month).toBe('2026-11');

    const lockBooks = parseLyActionDraftDeterministic('khóa sổ', TODAY);
    expect(lockBooks?.intent).toBe('open_month_end_hub');

    const budgets = parseLyActionDraftDeterministic('ngân sách chi phí tháng 10', TODAY);
    expect(budgets?.intent).toBe('open_expense_budgets');
    expect(budgets?.targetPath).toBe('/budgets');
    expect(budgets?.prefill.month).toBe('2026-10');

    const intake = parseLyActionDraftDeterministic('tải hóa đơn mới lên', TODAY);
    expect(intake?.intent).toBe('open_intake_dropzone');
    expect(intake?.targetPath).toBe('/intake');

    const intakeEn = parseLyActionDraftDeterministic('upload invoice', TODAY);
    expect(intakeEn?.intent).toBe('open_intake_dropzone');
  });

  it('returns null for analytical Q&A questions so Ly Ops Q&A handles them', () => {
    expect(parseLyActionDraftDeterministic('Tháng này còn mục nào chưa xong để khóa sổ?', TODAY)).toBeNull();
    expect(parseLyActionDraftDeterministic('Công nợ 331 nào cần thanh toán sớm nhất?', TODAY)).toBeNull();
    expect(parseLyActionDraftDeterministic('Dòng tiền 30 ngày tới có điểm thấp nào cần lưu ý?', TODAY)).toBeNull();
    expect(parseLyActionDraftDeterministic('Doanh thu tháng 11 bao nhiêu', TODAY)).toBeNull();
  });

  it('clamps summaryVi and summaryEn to <= 240 chars even with a 200-char memo', () => {
    const longMemo = 'thanh toan tien dich vu '.repeat(10).trim().slice(0, 200);
    expect(longMemo.length).toBe(200);
    const draft = parseLyActionDraftDeterministic(`tạo phiếu chi 5 triệu ${longMemo}`, TODAY);
    expect(draft).not.toBeNull();
    expect(draft!.summaryVi.length).toBeLessThanOrEqual(240);
    expect(draft!.summaryEn.length).toBeLessThanOrEqual(240);
    expect(draft!.prefill.memo?.length).toBeLessThanOrEqual(200);
  });

  it('parses USD/JPY amounts for non-VND orgs and never stamps VND scaled units as USD (#11184)', () => {
    const usdDollar = parseLyActionDraftDeterministic('cash payment $1,250.50 office supplies', TODAY, 'USD');
    expect(usdDollar?.prefill.amount).toBe('1250.50');
    expect(usdDollar?.prefill.currency).toBe('USD');

    const usdViGrouped = parseLyActionDraftDeterministic('tạo phiếu chi 1.250,50 USD mua thiết bị', TODAY, 'USD');
    expect(usdViGrouped?.prefill.amount).toBe('1250.50');
    expect(usdViGrouped?.prefill.currency).toBe('USD');

    const jpyWhole = parseLyActionDraftDeterministic('cash receipt 5,000 JPY consulting fee', TODAY, 'JPY');
    expect(jpyWhole?.prefill.amount).toBe('5000');
    expect(jpyWhole?.prefill.currency).toBe('JPY');

    // 3-decimal currency (KWD): leading zero is unambiguous decimal; "1.250 KWD" is ambiguous and fails closed.
    const kwdSubUnit = parseLyActionDraftDeterministic('cash payment 0.125 KWD stamp fee', TODAY, 'KWD');
    expect(kwdSubUnit?.prefill.amount).toBe('0.125');
    expect(kwdSubUnit?.prefill.currency).toBe('KWD');

    const kwdAmbiguous = parseLyActionDraftDeterministic('cash payment 1.250 KWD supplies', TODAY, 'KWD');
    expect(kwdAmbiguous?.prefill.amount).toBeUndefined();
    expect(kwdAmbiguous?.prefill.currency).toBeUndefined();

    // Guard: VND scaled-unit tokens must never be re-labeled as USD on a USD org.
    const vndInUsdOrg = parseLyActionDraftDeterministic('tạo phiếu chi 5 triệu trả tiền điện', TODAY, 'USD');
    expect(vndInUsdOrg?.intent).toBe('prefill_cash_voucher');
    expect(vndInUsdOrg?.prefill.amount).toBeUndefined();
    expect(vndInUsdOrg?.prefill.currency).toBeUndefined();
    expect(vndInUsdOrg?.confidence).toBe('medium');
  });
});
