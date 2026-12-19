// SPDX-License-Identifier: AGPL-3.0-only
// The cash forecast card of the Tổng quan (#4391), rendered on the server with the API's answers seeded in the cache: the lowest balance is on the card with or without the coworker's note, the three checkpoints
// are a table with row headers, what the figures leave out and estimate is always said, a negative low point is said in words as well as colour, and the note shows only when it came back used.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { CashForecast, CashForecastExplanation } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => {
  // orpc.<a>.<b>.queryOptions() gives the path as its key; nothing is ever fetched.
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), errorMessage: (e: unknown) => String(e), queryClient: {} };
});

const { CashForecastView } = await import('../src/components/cash-forecast-card.tsx');
const { cashLine } = await import('../src/components/cash-forecast-line.tsx');

const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n)).toISOString().slice(0, 10);
const FORECAST: CashForecast = {
  legalEntityId: '0192f0aa-1111-7222-8333-944445555777',
  asOf: '2026-12-01',
  openingCash: '10000000',
  empty: false,
  series: Array.from({ length: 91 }, (_, i) => ({ date: day(i), balance: '10000000' })),
  checkpoints: [
    { days: 30, date: day(30), balance: '4000000', receipts: '9000000', payments: '15000000' },
    { days: 60, date: day(60), balance: '6000000', receipts: '14000000', payments: '18000000' },
    { days: 90, date: day(90), balance: '7000000', receipts: '20000000', payments: '23000000' },
  ],
  low: { date: '2026-12-18', balance: '2500000' },
  topItems: [],
  overdueReceiptsNotCounted: '4000000',
  unlinkedReceivablesNotCounted: '0',
  payableTermsDays: 30,
  notIncluded: ['payroll', 'insurance', 'tax', 'rent', 'loans', 'recurring'],
  taxMarkers: [{ obligation: 'vat_return', period: '2026-11', dueDate: '2026-12-20' }],
  taxEstimates: [],
  includeTaxEstimates: true,
  truncated: false,
};

function card(data: CashForecast, note: CashForecastExplanation | null = null, locale: 'vi' | 'en' = 'en'): string {
  const qc = new QueryClient();
  if (note) qc.setQueryData(['financeCashForecast', 'explain', 7], note);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <CashForecastView data={data} version={7} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

// The daily line (#6194): a dip to day 17 (2026-12-18) and back up; amounts are decimal strings built with BigInt, never floats.
const DIP: CashForecast = {
  ...FORECAST,
  series: Array.from({ length: 91 }, (_, i) => ({ date: day(i), balance: (i <= 17 ? 10_000_000n - BigInt(i) * 441_000n : 2_503_000n + BigInt(i - 17) * 100_000n).toString() })),
  low: { date: '2026-12-18', balance: '2503000' },
};
const CROSSING: CashForecast = { ...DIP, series: DIP.series.map((d, i) => ({ ...d, balance: i === 17 ? '-1500000' : d.balance })), low: { date: '2026-12-18', balance: '-1500000' } };

describe('the daily line of the card', () => {
  it('draws one line of 91 points with the lowest day marked and labelled, in the chart colour tokens', () => {
    const html = card(DIP);
    expect(html).toContain('data-testid="cash-forecast-chart"');
    const points = /<polyline[^>]* points="([^"]+)"/.exec(html)?.[1]?.split(' ') ?? [];
    // 91 "x y" pairs make 182 numbers.
    expect(points).toHaveLength(182);
    expect(html.match(/<polyline/g)).toHaveLength(1);
    expect(html).toContain('data-testid="cash-forecast-low-marker"');
    expect(html).toMatch(/data-testid="cash-forecast-low-label"[^>]*>Lowest: .*2,503,000/);
    expect(html).toContain('text-chart-3');
    expect(html).toContain('bg-chart-3');
    // The balance never crosses zero here: no zero line.
    expect(html).not.toContain('cash-forecast-zero');
    // The marker is day 17 of 90 (18.89% of the width) at the bottom of the box.
    expect(html).toMatch(/left:18\.89%;top:94%/);
  });

  it('is an image whose caption says the lowest balance and its day, with the first and last day under it, and the checkpoints stay a table', () => {
    const html = card(DIP);
    expect(html).toMatch(/role="img" aria-label="Expected balance each day for the next 90 days\. Lowest expected balance: [^"]*2,503,000[^"]* on [^"]*"/);
    expect(html).toContain('<table');
    expect(html.match(/<th\b[^>]*scope="row"/g)).toHaveLength(3);
  });

  it('says it in Vietnamese too, and draws a dashed zero line with the lowest label in red when the balance crosses zero', () => {
    const vi = card(DIP, null, 'vi');
    expect(vi).toContain('Số dư dự kiến mỗi ngày trong 90 ngày tới');
    expect(vi).toContain('Thấp nhất:');
    const html = card(CROSSING);
    expect(html).toContain('data-testid="cash-forecast-zero"');
    expect(html).toContain('stroke-dasharray="3 3"');
    expect(html).toMatch(/bg-destructive/);
    // The zero is at 82.5% and the lowest label at 94%: too close, so the "0" label is left out and the dashed line stays.
    expect(html).not.toContain('-translate-y-full');
  });

  it('draws no chart when the series is empty, and the rest of the card is as before', () => {
    const html = card({ ...FORECAST, series: [] });
    expect(html).not.toContain('cash-forecast-chart');
    expect(html).toContain('data-testid="cash-forecast-low"');
    expect(html.match(/<th\b[^>]*scope="row"/g)).toHaveLength(3);
  });

  it('marks the day the card names, the earliest minimum when that day is not in the series, and a flat series in the middle without a zero line', () => {
    const named = cashLine(DIP.series, '2026-12-18');
    expect(named?.low).toEqual({ x: 18.89, y: 94 });
    expect(named?.zeroY).toBeNull();
    // A tie at the bottom: the earliest day wins when the named day is missing.
    const tie = cashLine([{ date: '2026-12-01', balance: '5' }, { date: '2026-12-02', balance: '1' }, { date: '2026-12-03', balance: '1' }], '2030-01-01');
    expect(tie?.low.x).toBe(50);
    expect(tie?.low.y).toBe(94);
    const flat = cashLine(FORECAST.series, FORECAST.low.date);
    expect(flat?.low.y).toBe(50);
    expect(flat?.zeroY).toBeNull();
    expect(cashLine([], '2026-12-01')).toBeNull();
    expect(cashLine([{ date: '2026-12-01', balance: '1' }], '2026-12-01')).toBeNull();
  });

  it('puts the zero line between the top and the bottom only when the balance crosses it, and compares decimals exactly', () => {
    const crossing = cashLine(CROSSING.series, CROSSING.low.date);
    expect(crossing?.zeroY).not.toBeNull();
    expect(crossing!.zeroY!).toBeGreaterThan(6);
    expect(crossing!.zeroY!).toBeLessThan(94);
    // All negative: the zero is off the scale, so there is no line.
    expect(cashLine([{ date: '2026-12-01', balance: '-2' }, { date: '2026-12-02', balance: '-1.0001' }], '2026-12-02')?.zeroY).toBeNull();
    expect(cashLine([{ date: '2026-12-01', balance: '0.1' }, { date: '2026-12-02', balance: '0.3' }, { date: '2026-12-03', balance: '0.2' }], '2026-12-01')?.low).toEqual({ x: 0, y: 94 });
  });
});

describe('CashForecastView', () => {
  it('shows the lowest balance and its day, the opening cash and a table of the three checkpoints with row headers', () => {
    const html = card(FORECAST);
    expect(html).toContain(en.financeCashForecast.title);
    expect(html).toContain('data-testid="cash-forecast-low"');
    expect(html).toMatch(/Lowest expected balance: .*2,500,000.* on /);
    expect(html).toMatch(/Cash in the books on .*10,000,000/);
    expect(html.match(/<th\b[^>]*scope="row"/g)).toHaveLength(3);
    expect(html).toMatch(/<th\b[^>]*scope="col"/);
    expect(html).toContain('<caption class="sr-only">');
    for (const days of ['30 days', '60 days', '90 days']) expect(html).toContain(days);
  });

  it('shows no note when none came back, and the note once it came back used (the low point is there either way)', () => {
    expect(card(FORECAST)).not.toContain('cash-forecast-explanation');
    expect(card(FORECAST, { ai: 'off', text: null })).not.toContain('cash-forecast-explanation');
    expect(card(FORECAST, { ai: 'failed', text: null })).not.toContain('cash-forecast-explanation');
    expect(card(FORECAST, { ai: 'budget', text: null })).toContain('cash-forecast-low');
    const used = card(FORECAST, { ai: 'used', text: 'The lowest balance is expected on 2026-12-18.' });
    expect(used).toContain('data-testid="cash-forecast-explanation"');
    expect(used).toContain('The lowest balance is expected on 2026-12-18.');
  });

  it('always says what it leaves out and what it estimates, and lists the tax dates without an amount', () => {
    const html = card(FORECAST);
    expect(html).toContain('Not in these figures: payroll, social insurance, tax payments, rent, loans, other recurring costs.');
    expect(html).toContain('30 days after the invoice date');
    expect(html).toContain('Unset dates are estimates.');
    expect(html).toMatch(/Tax due dates in the next 30 days \(no amount is counted\):.*VAT return/);
    expect(html).toMatch(/4,000,000.* of sales invoices are already past their due date/);
  });

  it('uses concrete wording when every counted payable carries a real due date (#4395)', () => {
    const concreteEn = card({ ...FORECAST, estimatedPayables: false });
    expect(concreteEn).toContain('counted supplier invoices use their own payment due dates');
    expect(concreteEn).not.toContain('30 days after the invoice date');
    expect(concreteEn).not.toContain('estimate');
    const concreteVi = card({ ...FORECAST, estimatedPayables: false }, null, 'vi');
    expect(concreteVi).toContain('đều dùng hạn thanh toán riêng');
    expect(concreteVi).not.toContain('30 ngày sau ngày hóa đơn');
    expect(concreteVi).not.toContain('ước tính');
  });

  it('says a low point below zero in words as well as colour, and a partial forecast', () => {
    const html = card({ ...FORECAST, low: { date: day(5), balance: '-300000' }, truncated: true });
    expect(html).toContain('The balance is expected to go below zero.');
    expect(html).toContain('role="status"');
    expect(html).toContain('text-destructive');
    expect(html).toContain('The books hold more customers or invoices than one forecast reads');
    expect(card(FORECAST)).not.toContain('go below zero');
    expect(card(FORECAST)).not.toContain('more customers or invoices');
  });

  it('draws no line for an overdue or unlinked amount of zero, and no tax list without a marker', () => {
    const html = card({ ...FORECAST, overdueReceiptsNotCounted: '0', taxMarkers: [] });
    expect(html).not.toContain('already past their due date');
    expect(html).not.toContain('Tax due dates in the next 30 days');
  });

  it('keeps the Vietnamese and English texts in step and writes the Vietnamese card', () => {
    expect(Object.keys(viMessages.financeCashForecast).sort()).toEqual(Object.keys(en.financeCashForecast).sort());
    expect(Object.keys(viMessages.financeCashForecast.notIncluded).sort()).toEqual(Object.keys(en.financeCashForecast.notIncluded).sort());
    expect(Object.keys(viMessages.financeCashForecast.taxEstimates).sort()).toEqual(Object.keys(en.financeCashForecast.taxEstimates).sort());
    const html = card(FORECAST, null, 'vi');
    expect(html).toContain(viMessages.financeCashForecast.title);
    expect(html).toContain('Chưa có trong các con số này: lương, bảo hiểm xã hội, thuế phải nộp, tiền thuê, khoản vay, chi phí định kỳ khác.');
    expect(html).toContain('Số dư thấp nhất dự kiến');
  });

  it('displays derived VAT and provisional CIT estimates with the read-only badge, accessible 44px toggle, and coworker note (#6773)', () => {
    const withTax: CashForecast = {
      ...FORECAST,
      taxEstimates: [
        { kind: 'vat_payable', obligation: 'vat_return', period: '2026-11', dueDate: '2026-12-21', amount: '12000000', source: 'derived_tax' },
        { kind: 'cit_provisional', obligation: 'cit_provisional', period: '2026-Q3', dueDate: '2026-12-28', amount: '8000000', source: 'derived_tax' },
      ],
      includeTaxEstimates: true,
    };
    const htmlVi = card(withTax, null, 'vi');
    expect(htmlVi).toContain('data-testid="cash-forecast-tax-estimates"');
    expect(htmlVi).toContain('ước tính từ sổ');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('aria-pressed="true"');
    expect(htmlVi).toContain('Thuế GTGT phải nộp kỳ 2026-11');
    expect(htmlVi).toContain('Thuế TNDN tạm nộp kỳ 2026-Q3');
    expect(htmlVi).toContain('data-testid="cash-forecast-tax-note"');

    const hiddenHtml = card({ ...FORECAST, taxEstimates: [], includeTaxEstimates: false }, null, 'vi');
    expect(hiddenHtml).toContain('aria-pressed="false"');
    expect(hiddenHtml).toContain('data-testid="cash-forecast-tax-hidden"');
    expect(hiddenHtml).not.toContain('data-testid="cash-forecast-tax-estimate-badge"');
  });

  it('renders fct_payable estimates cleanly alongside vat_payable and cit_provisional in VI and EN (#9887)', () => {
    const withFct: CashForecast = {
      ...FORECAST,
      taxEstimates: [
        { kind: 'vat_payable', obligation: 'vat_return', period: '2026-11', dueDate: '2026-12-21', amount: '12000000', source: 'derived_tax' },
        { kind: 'fct_payable', obligation: 'fct_withholding', period: '2026-12', dueDate: '2026-12-22', amount: '3500000', source: 'derived_tax' },
        { kind: 'cit_provisional', obligation: 'cit_provisional', period: '2026-Q3', dueDate: '2026-12-28', amount: '8000000', source: 'derived_tax' },
      ],
      includeTaxEstimates: true,
    };
    const htmlVi = card(withFct, null, 'vi');
    expect(htmlVi).toContain('Thuế GTGT phải nộp kỳ 2026-11');
    expect(htmlVi).toContain('Thuế nhà thầu (FCT) kỳ 2026-12');
    expect(htmlVi).toContain('Thuế TNDN tạm nộp kỳ 2026-Q3');
    expect(htmlVi).toMatch(/3[.,]500[.,]000/);

    const htmlEn = card(withFct, null, 'en');
    expect(htmlEn).toContain('VAT payable for 2026-11');
    expect(htmlEn).toContain('Foreign Contractor Tax (FCT) for 2026-12');
    expect(htmlEn).toContain('Provisional CIT for 2026-Q3');
    expect(htmlEn).toContain('3,500,000');

    expect(viMessages.financeCashForecast.taxEstimates.toggleHint).toContain('FCT');
    expect(en.financeCashForecast.taxEstimates.toggleHint).toContain('FCT');
    expect(en.financeCashForecast.taxEstimates.lyNote).toContain('FCT');
  });
});
