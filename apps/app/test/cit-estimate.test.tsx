// SPDX-License-Identifier: AGPL-3.0-only
// The CIT estimate card of the Kế toán Tổng quan (#6710): the pure parts (the quarters the picker offers, none before the rate table's first year) and the worksheet in Vietnamese and in English: every figure, the rate
// and its legal source come from the server, it is called an estimate and names what it does not count, the coworker's text appears only when it came back (with AI off the worksheet is the same with no gap and no
// notice), a running quarter says so, and an entity with no books shows the empty line.
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { FinanceCitEstimate } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { citQuarterParts, citQuarters } from '../src/lib/cit-estimate.ts';

vi.mock('../src/lib/api.ts', () => ({ orpc: {}, client: {}, queryClient: {}, apiFetch: () => undefined, getCurrentOrg: () => null, errorMessage: String }));

// useFormat() reads the active locale when provider.tsx loads. Pin it: Bun has no navigator.languages (#2872).
setActiveLocale('en');
const { CitEstimateTable, CitProposeForm, CitTrueUpForm, CitYearInputForm, citInputAmount, citInputDateValid, citTrueUpAmount, citYearInputRequest } = await import('../src/routes/cit-estimate-card.tsx');

const DATA: FinanceCitEstimate = {
  quarter: '2026-Q3',
  legalEntityId: 'le-1',
  year: 2026,
  from: '2026-01-01',
  to: '2026-09-30',
  quarterEnded: true,
  calendarYear: true,
  empty: false,
  profitYtd: '500000000',
  profitQuarter: '-120000000',
  rate: { percent: '17', basis: 'reduced_17', priorYearRevenue: '8000000000', revenueSource: 'books', scaledMonths: null, unscaledRevenue: null, priorYearParts: { sales: '8000000000', deductions: '0', financial: '0', other: '0' }, source: 'Luật 67/2025/QH15 Điều 10 khoản 3' },
  estimateYtd: '85000000',
  estimateQuarter: '-20400000',
  booked: { debit: '10000000', credit: '60000000', balance: '50000000', priorYearTrueUps: '0' },
  toBook: '25000000',
  notCounted: ['non_deductible', 'incentives', 'loss_carry_forward', 'related_party', 'excluded_income'],
  inputs: {
    thisYear: {
      foundedOn: null,
      filedRevenue: null,
      expectedRevenue: null,
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    },
    priorYear: {
      foundedOn: null,
      filedRevenue: null,
      expectedRevenue: null,
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    },
  },
};

const render = (locale: 'vi' | 'en', data: FinanceCitEstimate, note: string | null = null) =>
  renderToString(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <CitEstimateTable data={data} note={note} />
    </IntlProvider>,
  );

describe('the quarters of the picker', () => {
  it('offers the running quarter first and then up to seven earlier ones, none before 2025', () => {
    const quarters = citQuarters('2026-11-27');
    expect(quarters).toHaveLength(8);
    expect(quarters[0]).toBe('2026-Q4');
    expect(quarters[7]).toBe('2025-Q1');
    expect(citQuarters('2026-02-10')).toEqual(['2026-Q1', '2025-Q4', '2025-Q3', '2025-Q2', '2025-Q1']);
    expect(citQuarters('2025-01-05')).toEqual(['2025-Q1']);
    expect(citQuarters('2024-12-31')).toEqual([]);
    expect(citQuarterParts('2026-Q3')).toEqual({ year: '2026', n: '3' });
  });

  it('counts the first day of a quarter as inside it', () => {
    expect(citQuarters('2026-04-01')[0]).toBe('2026-Q2');
    expect(citQuarters('2026-03-31')[0]).toBe('2026-Q1');
  });
});

describe('the worksheet', () => {
  it('shows every figure, the rate with its reason and its legal source, and says it is an estimate (vi)', () => {
    const html = render('vi', DATA);
    for (const text of ['Ước tính', 'Lợi nhuận trước thuế, cộng dồn từ đầu năm', 'Lợi nhuận trước thuế riêng quý này', 'Thuế suất dùng để ước tính', 'Thuế TNDN ước tính trên lợi nhuận cộng dồn', 'Phần quý này làm tăng số ước tính', 'tài khoản 3334', 'Luật 67/2025/QH15 Điều 10 khoản 3', 'không phải tờ khai']) {
      expect(html, text).toContain(text);
    }
    expect(html).toMatch(/500[.,]000[.,]000/);
    expect(html).toMatch(/85[.,]000[.,]000/);
    expect(html).toContain('17%');
    expect(html).toMatch(/từ trên 3 tỷ đến không quá 50 tỷ đồng nên dùng thuế suất 17%/);
    expect(html).toContain('data-testid="cit-badge"');
    expect(html).toContain('data-testid="cit-source"');
  });

  it('names what the estimate does not count, always all of it', () => {
    const html = render('vi', DATA);
    expect(html).toContain('data-testid="cit-not-counted"');
    for (const text of ['Chi phí không được trừ khi tính thuế', 'Ưu đãi thuế', 'Lỗ được chuyển từ các năm trước', 'công ty con, công ty liên kết']) expect(html, text).toContain(text);
    const en = render('en', DATA);
    for (const text of ['Expenses that are not deductible for tax', 'Tax incentives', 'Losses carried forward from earlier years', 'related-company condition']) expect(en, text).toContain(text);
  });

  it('says why the standard rate was used when the prior year is not known (vi and en)', () => {
    const unknown: FinanceCitEstimate = { ...DATA, rate: { percent: '20', basis: 'standard_unknown_revenue', priorYearRevenue: null, revenueSource: null, scaledMonths: null, unscaledRevenue: null, priorYearParts: null, source: 'Luật 67/2025/QH15 Điều 10 khoản 1' } };
    expect(render('vi', unknown)).toContain('chưa biết doanh thu năm trước');
    expect(render('vi', unknown)).toContain('20%');
    expect(render('en', unknown)).toContain('does not know the revenue of the prior year');
    const over: FinanceCitEstimate = { ...unknown, rate: { percent: '20', basis: 'standard_over_ceiling', priorYearRevenue: '60000000000', revenueSource: 'books', scaledMonths: null, unscaledRevenue: null, priorYearParts: null, source: 'Luật 67/2025/QH15 Điều 10 khoản 1' } };
    expect(render('vi', over)).toContain('trên 50 tỷ đồng nên dùng thuế suất chung 20%');
    const low: FinanceCitEstimate = { ...DATA, rate: { percent: '15', basis: 'reduced_15', priorYearRevenue: '2000000000', revenueSource: 'books', scaledMonths: null, unscaledRevenue: null, priorYearParts: null, source: 'Luật 67/2025/QH15 Điều 10 khoản 2' } };
    expect(render('en', low)).toContain('no more than 3 billion dong, so the 15% rate is used');
  });

  it('shows the exempt band as "Miễn thuế" instead of 0% with its source (2026)', () => {
    const exempt: FinanceCitEstimate = {
      ...DATA,
      estimateYtd: '0',
      estimateQuarter: '0',
      rate: { percent: '0', basis: 'exempt', priorYearRevenue: '900000000', revenueSource: 'books', scaledMonths: null, unscaledRevenue: null, priorYearParts: null, source: 'Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3 (thêm bởi Nghị định 141/2026/NĐ-CP Điều 2)' },
    };
    const vi = render('vi', exempt);
    expect(vi).toContain('Miễn thuế');
    expect(vi).toContain('không quá 1 tỷ đồng nên không ước tính thuế thu nhập doanh nghiệp');
    expect(vi).toContain('Nghị định 320/2025/NĐ-CP Điều 4 khoản 15.3');
    expect(vi).not.toContain('>0%<');
    expect(render('en', exempt)).toContain('no corporate income tax is estimated');
  });

  it('shows the parts of the prior-year revenue and the prior-year true-ups when there are any, and the 80% rule with its citation', () => {
    const parts: FinanceCitEstimate = {
      ...DATA,
      rate: { ...DATA.rate, priorYearRevenue: '8250000000', revenueSource: 'books', priorYearParts: { sales: '8500000000', deductions: '400000000', financial: '100000000', other: '50000000' } },
      booked: { ...DATA.booked, priorYearTrueUps: '5000000' },
    };
    const html = render('vi', parts);
    expect(html).toContain('data-testid="cit-revenue-base"');
    for (const text of ['₫8,500,000,000', '₫400,000,000', '₫100,000,000', '₫50,000,000', 'tổng cộng ₫8,250,000,000']) expect(html, text).toContain(text);
    expect(html).toContain('data-testid="cit-true-ups"');
    expect(html).toContain('Nghị định 252/2026/NĐ-CP Điều 24 khoản 3');
    expect(render('vi', DATA)).not.toContain('cit-true-ups');
    expect(render('vi', { ...DATA, rate: { ...DATA.rate, priorYearParts: null } })).not.toContain('cit-revenue-base');
  });

  it('is in English too, with no coworker name typed in the copy', () => {
    const html = render('en', DATA, 'The estimated CIT is 85,000,000 dong.');
    for (const text of ['Estimate', 'Profit before tax, year to date', 'Estimated CIT on the profit of the year to date', 'not a return']) expect(html, text).toContain(text);
    expect(html).not.toContain('{finance}');
    expect(html).not.toContain('{brand}');
  });

  it('shows the coworker\'s text only when it came back, with the name of the coworker and the caution', () => {
    const noted = render('vi', DATA, 'Thuế TNDN ước tính từ đầu năm đến nay là 85.000.000 đồng.');
    expect(noted).toContain('data-testid="cit-note"');
    expect(noted).toContain('Thuế TNDN ước tính từ đầu năm đến nay là 85.000.000 đồng.');
    expect(noted).toContain('giải thích số ước tính');
    expect(noted).toContain('một người kiểm tra trước khi quyết định');
    expect(noted).not.toContain('{finance}');
  });

  it('is the same figures with no text, no gap and no notice when the AI is off', () => {
    const off = render('vi', DATA, null);
    expect(off).not.toContain('cit-note');
    expect(off).not.toContain('giải thích số ước tính');
    expect(off).toContain('data-testid="cit-figures"');
  });

  it('says a quarter that is still running is read up to its date, and not otherwise', () => {
    expect(render('vi', { ...DATA, quarterEnded: false })).toContain('data-testid="cit-running"');
    expect(render('vi', DATA)).not.toContain('cit-running');
  });

  it('warns when the fiscal year is not the calendar year, and not otherwise', () => {
    expect(render('vi', { ...DATA, calendarYear: false })).toContain('data-testid="cit-fiscal-year"');
    expect(render('en', { ...DATA, calendarYear: false })).toContain('does not end on 31 December');
    expect(render('vi', DATA)).not.toContain('cit-fiscal-year');
  });

  it('shows the empty line, and no figures, for an entity with no books', () => {
    const html = render('vi', { ...DATA, empty: true, profitYtd: '0', profitQuarter: '0', estimateYtd: '0', estimateQuarter: '0', booked: { debit: '0', credit: '0', balance: '0', priorYearTrueUps: '0' } });
    expect(html).toContain('Chưa có bút toán nào đến ngày này');
    expect(html).not.toContain('data-testid="cit-figures"');
    // What it does not count and that it is an estimate are still said.
    expect(html).toContain('data-testid="cit-not-counted"');
  });
});

describe('the year-end entry form', () => {
  const form = (locale: 'vi' | 'en', props: { pending?: boolean; error?: string | null } = {}) =>
    renderToString(
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <CitProposeForm year="2025" amount="20000000" pending={props.pending ?? false} error={props.error ?? null} onSubmit={() => undefined} />
      </IntlProvider>,
    );

  it('says what is proposed, for how much, who approves it and how, in Vietnamese and in English', () => {
    const vi = form('vi');
    for (const text of ['Ghi nhận chi phí thuế TNDN năm 2025', 'Nợ chi phí thuế TNDN / Có tài khoản 3334', 'xác thực lại', 'Tạo đề xuất']) expect(vi, text).toContain(text);
    expect(vi).toMatch(/20[.,]000[.,]000/);
    expect(vi).toContain('data-testid="cit-propose"');
    expect(vi).not.toContain('{finance}');
    const en = form('en');
    for (const text of ['Book the corporate income tax of 2025', 'Cr account 3334', 'Create the proposal']) expect(en, text).toContain(text);
    expect(en).not.toContain('{finance}');
  });

  it('shows a refusal in words and no refusal otherwise', () => {
    expect(form('vi', { error: 'Năm này đã có bút toán thuế thu nhập doanh nghiệp chưa đảo.' })).toContain('chưa đảo');
    expect(form('vi')).not.toContain('chưa đảo');
  });
});

describe('the correction of an earlier year\'s tax (#6774)', () => {
  const form = (locale: 'vi' | 'en', props: Partial<Parameters<typeof CitTrueUpForm>[0]> = {}) =>
    renderToString(
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <CitTrueUpForm years={[2026, 2025]} year="2026" amount="" valid={false} pending={false} error={null} onYear={() => undefined} onAmount={() => undefined} onSubmit={() => undefined} {...props} />
      </IntlProvider>,
    );

  it('offers the years and the amount in both languages, with no tag to type and no coworker name typed in the copy', () => {
    const vi = form('vi');
    for (const text of ['Điều chỉnh thuế của năm trước', 'Năm thuế cần điều chỉnh', 'Số thuế phải ghi thêm (đồng)', 'Tạo đề xuất', '2026', '2025']) expect(vi, text).toContain(text);
    expect(vi).not.toContain('cit-prior');
    expect(vi).not.toContain('{finance}');
    expect(form('en')).toContain('Correct the tax of an earlier year');
  });

  it('disables the submit until the amount is a whole amount above zero, and says so for a typed one that is not', () => {
    expect(form('vi')).toContain('disabled=""');
    expect(form('vi', { amount: '5.000.000', valid: true })).not.toContain('disabled=""');
    const bad = form('vi', { amount: '0', valid: false });
    expect(bad).toContain('Hãy nhập số tiền đồng nguyên, lớn hơn không.');
    expect(form('vi', { amount: '5.000.000', valid: true })).not.toContain('Hãy nhập số tiền');
  });

  it('reads the amount as whole dong, dots, commas and spaces being grouping only', () => {
    expect(citTrueUpAmount('5.000.000')).toBe('5000000');
    expect(citTrueUpAmount('12,500,000 ')).toBe('12500000');
    expect(citTrueUpAmount('0')).toBeNull();
    expect(citTrueUpAmount('')).toBeNull();
    expect(citTrueUpAmount('12a')).toBeNull();
    // A decimal part would be read as a hundred times the amount, so it is refused, as is a group that is not of three digits.
    expect(citTrueUpAmount('7,000,000.50')).toBeNull();
    expect(citTrueUpAmount('7.000.000,5')).toBeNull();
    expect(citTrueUpAmount('7.00.000')).toBeNull();
    expect(citTrueUpAmount('7000000')).toBe('7000000');
    expect(citTrueUpAmount('1'.repeat(16))).toBeNull();
  });
});

describe('the facts of a tax year a person enters (#6774)', () => {
  const noop = () => undefined;
  const form = (locale: 'vi' | 'en', kind: 'thisYear' | 'priorYear', props: Partial<Parameters<typeof CitYearInputForm>[0]> = {}) =>
    renderToString(
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <CitYearInputForm
          kind={kind}
          year={kind === 'thisYear' ? 2026 : 2025}
          foundedOn=""
          amount=""
          related={false}
          amountValid
          dateValid
          pending={false}
          saved={false}
          error={null}
          onFoundedOn={noop}
          onAmount={noop}
          onRelated={noop}
          onSubmit={noop}
          {...props}
        />
      </IntlProvider>,
    );

  it('asks for the founding date, the expected revenue and the related-company flag for the year being estimated', () => {
    const vi = form('vi', 'thisYear');
    for (const text of ['Về năm 2026', 'Ngày thành lập, nếu thành lập trong năm 2026', 'Doanh thu bạn dự kiến năm 2026', 'công ty con hoặc công ty liên kết', 'min="2026-01-01"']) expect(vi, text).toContain(text);
    // The latest day is the end of the year or today, whichever is earlier, so it depends on the clock: it is in the year either way.
    expect(vi).toMatch(/max="2026-\d{2}-\d{2}"/);
    expect(vi).toContain('for="cit-input-thisYear-related"');
    expect(vi).toContain('aria-labelledby="cit-input-thisYear-title"');
    expect(form('en', 'thisYear')).toContain('related company of an enterprise that does not qualify');
  });

  it('asks for the founding date and the revenue of the filed return, and no related flag, for the year before', () => {
    const vi = form('vi', 'priorYear');
    for (const text of ['Về năm 2025, năm trước', 'Doanh thu theo tờ khai quyết toán năm 2025', 'min="2025-01-01"', 'max="2025-12-31"']) expect(vi, text).toContain(text);
    expect(vi).not.toContain('công ty liên kết');
    expect(form('en', 'priorYear')).toContain('Revenue of the 2025 return');
  });

  it('shows what is wrong and keeps the save button off until the date and the amount are valid', () => {
    expect(form('vi', 'thisYear')).not.toContain('disabled=""');
    const bad = form('vi', 'thisYear', { amountValid: false, dateValid: false });
    expect(bad).toContain('Ngày phải nằm trong năm 2026.');
    expect(bad).toContain('Hãy nhập số tiền đồng nguyên, hoặc để trống.');
    expect(bad).toContain('disabled=""');
    expect(form('vi', 'thisYear', { saved: true })).toContain('Đã lưu.');
    expect(form('vi', 'thisYear', { saved: true, error: 'Lỗi' })).not.toContain('Đã lưu.');
  });

  it('reads an optional whole amount: empty is none, grouping is allowed, zero is allowed, a decimal part is not', () => {
    expect(citInputAmount('')).toBe('');
    expect(citInputAmount('  ')).toBe('');
    expect(citInputAmount('2.500.000.000')).toBe('2500000000');
    expect(citInputAmount('0')).toBe('0');
    expect(citInputAmount('800000000')).toBe('800000000');
    expect(citInputAmount('1,5')).toBeNull();
    expect(citInputAmount('2.500.000.000,5')).toBeNull();
    expect(citInputAmount('12a')).toBeNull();
    expect(citInputAmount('1'.repeat(16))).toBeNull();
    expect(citInputAmount('1'.repeat(15))).toBe('1'.repeat(15));
    expect(citInputAmount('007')).toBeNull();
  });

  it('links an invalid amount and an invalid date to their error text for assistive technology', () => {
    const bad = form('vi', 'thisYear', { amountValid: false, dateValid: false });
    expect(bad).toContain('id="cit-input-thisYear-date-error"');
    expect(bad).toContain('id="cit-input-thisYear-amount-error"');
    expect(bad).toContain('aria-describedby="cit-input-thisYear-hint cit-input-thisYear-amount-error"');
  });

  it('sends the facts the form does not show as they are, and the ones it shows as typed', () => {
    const view = {
      foundedOn: null,
      filedRevenue: '2000000000',
      expectedRevenue: '800000000',
      relatedCompany: true,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    };
    // The estimate year\'s form: founding date, expected revenue and the flag as typed; the filed revenue of that row kept.
    expect(citYearInputRequest('thisYear', 2026, 'le-1', view, { foundedOn: '2026-03-01', whole: '900000000', related: false })).toEqual({
      year: 2026,
      legalEntityId: 'le-1',
      foundedOn: '2026-03-01',
      expectedRevenue: '900000000',
      filedRevenue: '2000000000',
      relatedCompany: false,
    });
    // The prior year\'s form: founding date and filed revenue as typed; the expected revenue and the flag of that row kept.
    expect(citYearInputRequest('priorYear', 2025, undefined, view, { foundedOn: '', whole: '', related: false })).toEqual({
      year: 2025,
      foundedOn: null,
      expectedRevenue: '800000000',
      filedRevenue: null,
      relatedCompany: true,
    });
  });

  it('accepts no date or one in the year the form is for', () => {
    expect(citInputDateValid('', 2026)).toBe(true);
    expect(citInputDateValid('2026-03-01', 2026)).toBe(true);
    expect(citInputDateValid('2025-12-31', 2026)).toBe(false);
    expect(citInputDateValid('26-03-01', 2026)).toBe(false);
  });
});
