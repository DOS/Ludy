// SPDX-License-Identifier: AGPL-3.0-only
// The cash forecast card of the Tổng quan (#4391), rendered on the server with the API's answers seeded in the cache: the lowest balance is on the card with or without the coworker's note, the three checkpoints
// are a table with row headers, what the figures leave out and estimate is always said, a negative low point is said in words as well as colour, and the note shows only when it came back used.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider, type Query } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { EXPENSE_BUDGET_CATEGORIES, type CashForecast, type CashForecastExplanation, type ProjectCashForecastUpcomingInflowsResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    hash,
    className,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    hash?: string;
    className?: string;
    'data-testid'?: string;
  }) => {
    let href = to ?? '#';
    if (params) {
      for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, encodeURIComponent(v));
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} data-testid={testId}>
        {children}
      </a>
    );
  },
}));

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

// useFormat() reads the active locale when provider.tsx loads. Pin it: Bun has no navigator.languages (#2872).
setActiveLocale('en');
const { CashForecastView, EXPLAIN_TRANSIENT_RETRY_MS, cashForecastExplainFingerprint, cashForecastExplainRetryMs } = await import(
  '../src/components/cash-forecast-card.tsx'
);
const { ProjectCashInflowsPanelView } = await import('../src/components/projects/project-cash-inflows-panel.tsx');
const { cashLine } = await import('../src/components/cash-forecast-line.tsx');
const { hintMatches } = await import('../src/lib/stream.ts');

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

function card(
  data: CashForecast,
  note: CashForecastExplanation | null = null,
  locale: 'vi' | 'en' = 'en',
  slug: string | undefined = 'acme',
  role?: 'owner' | 'admin' | 'member',
): string {
  const qc = new QueryClient();
  const fp = cashForecastExplainFingerprint(data);
  if (note) qc.setQueryData(['financeCashForecast', 'explain', fp], note);
  if (role) qc.setQueryData(['org', 'get'], { role });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <CashForecastView data={data} slug={slug} />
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

  it('renders pit_withholding estimates cleanly in VI and EN alongside VAT/CIT/FCT (#13683)', () => {
    const withPit: CashForecast = {
      ...FORECAST,
      taxEstimates: [
        { kind: 'pit_withholding', obligation: 'pit_withholding', period: '2026-11', dueDate: '2026-12-21', amount: '4500000', source: 'derived_tax' },
      ],
      includeTaxEstimates: true,
    };
    const htmlVi = card(withPit, null, 'vi');
    expect(htmlVi).toContain('Thuế TNCN khấu trừ (TK 3335) kỳ 2026-11');
    expect(htmlVi).toMatch(/4[.,]500[.,]000/);

    const htmlEn = card(withPit, null, 'en');
    expect(htmlEn).toContain('PIT withholding (TK 3335) for 2026-11');
    expect(htmlEn).toContain('4,500,000');

    expect(viMessages.financeCashForecast.taxEstimates.pitWithholding).toContain('3335');
    expect(en.financeCashForecast.taxEstimates.pitWithholding).toContain('3335');
    expect(Object.keys(viMessages.financeCashForecast.import).sort()).toEqual(Object.keys(en.financeCashForecast.import).sort());
  });

  it('renders itemized auto-projected recurring fixed expenses with wrapping badges, decimal totals, and zero UUID/raw-enum leakage (#10611)', () => {
    const templateIdA = '0195a1b2-c3d4-7000-8000-000000000101';
    const templateIdB = '0195a1b2-c3d4-7000-8000-000000000102';
    const withRecurring: CashForecast = {
      ...FORECAST,
      recurringExpenses: [
        { templateId: templateIdA, category: 'rent', period: '2026-12', dueDate: '2026-12-05', amount: '15000000', source: 'recurring_template' },
        { templateId: templateIdB, category: 'saas_software', period: '2026-12', dueDate: '2026-12-10', amount: '2500000.50', source: 'recurring_template' },
      ],
    };
    const htmlVi = card(withRecurring, null, 'vi');
    expect(htmlVi).toContain('data-testid="cash-forecast-recurring-expenses"');
    expect(htmlVi).toContain('Chi phí cố định định kỳ');
    expect(htmlVi).toContain('tự động dự tính');
    expect(htmlVi).toContain('h-auto max-w-full whitespace-normal text-left');
    expect(htmlVi).toContain('Mặt bằng &amp; thuê văn phòng');
    expect(htmlVi).toContain('Phần mềm &amp; SaaS');
    expect(htmlVi).toMatch(/data-testid="cash-forecast-recurring-total"[^>]*>[^<]*17[.,]500[.,]000/);
    expect(htmlVi).toContain('data-testid="cash-forecast-recurring-dedup-note"');
    expect(htmlVi).not.toContain(templateIdA);
    expect(htmlVi).not.toContain(templateIdB);
    expect(htmlVi).not.toContain('saas_software');
    expect(htmlVi).not.toContain('recurring_template');

    const htmlEn = card(withRecurring, null, 'en');
    expect(htmlEn).toContain('Recurring fixed expenses');
    expect(htmlEn).toContain('auto-projected');
    expect(htmlEn).toContain('Rent &amp; Premises');
    expect(htmlEn).toContain('SaaS &amp; Software');
    expect(htmlEn).toContain('17,500,000.5');

    // More than 6 occurrences render an accessible 44px expand toggle.
    const manyRecurring: CashForecast = {
      ...FORECAST,
      recurringExpenses: Array.from({ length: 8 }, (_, idx) => ({
        templateId: `0195a1b2-c3d4-7000-8000-00000000020${idx}`,
        category: 'utilities' as const,
        period: '2026-12',
        dueDate: day(idx + 1),
        amount: '1000000',
        source: 'recurring_template' as const,
      })),
      truncated: true,
    };
    const manyHtml = card(manyRecurring, null, 'vi');
    expect(manyHtml.match(/data-testid="cash-forecast-recurring-row"/g)).toHaveLength(6);
    expect(manyHtml).toContain('data-testid="cash-forecast-recurring-toggle"');
    expect(manyHtml).toContain('aria-expanded="false"');
    expect(manyHtml).toContain('min-h-11');
    expect(manyHtml).toContain('Xem thêm 2 kỳ khác');
    expect(manyHtml).toContain('data-testid="cash-forecast-recurring-truncated-badge"');
  });

  it('renders auto-projected payroll & BHXH occurrences and clean all-deduped state (#10611)', () => {
    const withPayroll: CashForecast = {
      ...FORECAST,
      payrollEstimate: {
        baselinePeriod: '2026-11',
        payDayOfMonth: 28,
        monthlyNetPay: '42000000',
        monthlyStatutoryInsurance: '11500000',
        monthlyTotal: '53500000',
        occurrences: [
          { period: '2026-12', dueDate: '2026-12-28', netPayAmount: '42000000', statutoryInsuranceAmount: '11500000', totalAmount: '53500000', source: 'payroll_estimate' },
          { period: '2027-01', dueDate: '2027-01-28', netPayAmount: '42000000', statutoryInsuranceAmount: '0', totalAmount: '42000000', source: 'payroll_estimate' },
          { period: '2027-02', dueDate: '2027-02-28', netPayAmount: '0', statutoryInsuranceAmount: '11500000', totalAmount: '11500000', source: 'payroll_estimate' },
        ],
      },
    };
    const htmlVi = card(withPayroll, null, 'vi');
    expect(htmlVi).toContain('data-testid="cash-forecast-payroll-estimate"');
    expect(htmlVi).toContain('Quỹ lương &amp; BHXH dự kiến');
    expect(htmlVi).toContain('tự động dự tính');
    expect(htmlVi).toContain('data-testid="cash-forecast-payroll-baseline"');
    expect(htmlVi).toContain('2026-11');
    expect(htmlVi).toMatch(/data-testid="cash-forecast-payroll-total"[^>]*>[^<]*107[.,]000[.,]000/);
    expect(htmlVi.match(/data-testid="cash-forecast-payroll-row"/g)).toHaveLength(3);
    expect(htmlVi).toContain('Lương thực lĩnh');
    expect(htmlVi).toContain('BHXH/BHYT/BHTN/KPCĐ');
    expect(htmlVi).toContain('data-testid="cash-forecast-payroll-dedup-note"');
    expect(htmlVi).not.toContain('payroll_estimate');

    const htmlEn = card(withPayroll, null, 'en');
    expect(htmlEn).toContain('Projected payroll &amp; statutory insurance');
    expect(htmlEn).toContain('107,000,000');

    // When a baseline exists but all 90-day occurrences were deduplicated (settled / template / manual).
    const dedupedPayroll: CashForecast = {
      ...FORECAST,
      payrollEstimate: {
        baselinePeriod: '2026-11',
        payDayOfMonth: 28,
        monthlyNetPay: '42000000',
        monthlyStatutoryInsurance: '11500000',
        monthlyTotal: '53500000',
        occurrences: [],
      },
    };
    const dedupedHtml = card(dedupedPayroll, null, 'vi');
    expect(dedupedHtml).toContain('data-testid="cash-forecast-payroll-estimate"');
    expect(dedupedHtml).toContain('data-testid="cash-forecast-payroll-all-deduped"');
    expect(dedupedHtml).not.toContain('data-testid="cash-forecast-payroll-row"');
  });

  it('keeps zero-state clean for a 1-person company with zero templates, zero payroll history, and no cash dip (#10611)', () => {
    const opcForecast: CashForecast = {
      ...FORECAST,
      recurringExpenses: [],
      payrollEstimate: {
        baselinePeriod: null,
        payDayOfMonth: 31,
        monthlyNetPay: '0',
        monthlyStatutoryInsurance: '0',
        monthlyTotal: '0',
        occurrences: [],
      },
      cashDipAlert: null,
    };
    const htmlVi = card(opcForecast, { ai: 'off', text: null }, 'vi');
    expect(htmlVi).not.toContain('cash-forecast-recurring-expenses');
    expect(htmlVi).not.toContain('cash-forecast-payroll-estimate');
    expect(htmlVi).not.toContain('cash-forecast-dip-alert');
    expect(htmlVi).not.toContain('cash-forecast-explanation');
    expect(htmlVi).toContain('data-testid="cash-forecast-low"');
  });

  it('renders the 30-day cash-dip warning banner with role="alert", obligations breakdown, and 44px deep-links deterministically with AI off (#10611)', () => {
    const dipForecast: CashForecast = {
      ...CROSSING,
      cashDipAlert: {
        date: '2026-12-22',
        projectedBalance: '-18500000',
        shortfall: '18500000',
        obligations: {
          payroll: '53500000',
          tax: '12000000',
          total: '65500000',
        },
        actionLinks: ['overdue_ar', 'ap_batch'],
      },
    };
    const htmlVi = card(dipForecast, { ai: 'off', text: null }, 'vi', 'acme', 'owner');
    expect(htmlVi).toContain('role="alert"');
    expect(htmlVi).toContain('data-testid="cash-forecast-dip-alert"');
    expect(htmlVi).toContain('Cảnh báo thiếu hụt tiền mặt trong 30 ngày tới');
    expect(htmlVi).toMatch(/18[.,]500[.,]000/);
    expect(htmlVi).toContain('data-testid="cash-forecast-dip-obligations"');
    expect(htmlVi).toMatch(/65[.,]500[.,]000/);
    expect(htmlVi).toMatch(/53[.,]500[.,]000/);
    expect(htmlVi).toMatch(/12[.,]000[.,]000/);
    expect(htmlVi).toContain('data-testid="cash-forecast-dip-link-overdue-ar"');
    expect(htmlVi).toContain('href="/acme/payment-reminders"');
    expect(htmlVi).toContain('Nhắc thu nợ quá hạn');
    expect(htmlVi).toContain('data-testid="cash-forecast-dip-link-ap-batch"');
    expect(htmlVi).toContain('href="/acme/vendors#supplier-payable"');
    expect(htmlVi).toContain('Lên lịch trả nhà cung cấp');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).not.toContain('cash-forecast-explanation');

    // Admins also see the manager-only AP scheduling link.
    const adminHtml = card(dipForecast, { ai: 'off', text: null }, 'vi', 'acme', 'admin');
    expect(adminHtml).toContain('data-testid="cash-forecast-dip-link-ap-batch"');

    // Optional read-only Ly note renders alongside when AI is on, without any chat CTA.
    const htmlWithAi = card(dipForecast, { ai: 'used', text: 'Số dư chạm đáy sau kỳ lương và thuế.' }, 'vi', 'acme', 'owner');
    expect(htmlWithAi).toContain('data-testid="cash-forecast-dip-alert"');
    expect(htmlWithAi).toContain('data-testid="cash-forecast-explanation"');
    expect(htmlWithAi).toContain('Số dư chạm đáy sau kỳ lương và thuế.');
    expect(htmlWithAi).not.toMatch(/Hỏi Ly|Ask Ly/i);

    // Clean rendering when no actionLinks and zero payroll/tax obligations.
    const bareDip: CashForecast = {
      ...CROSSING,
      cashDipAlert: {
        date: '2026-12-18',
        projectedBalance: '-1500000',
        shortfall: '1500000',
        obligations: { payroll: '0', tax: '0', total: '0' },
        actionLinks: [],
      },
    };
    const bareHtml = card(bareDip, null, 'en', 'acme', 'owner');
    expect(bareHtml).toContain('data-testid="cash-forecast-dip-alert"');
    expect(bareHtml).toContain('30-day cash-dip warning');
    expect(bareHtml).not.toContain('cash-forecast-dip-obligations');
    expect(bareHtml).not.toContain('cash-forecast-dip-link-overdue-ar');
    expect(bareHtml).not.toContain('cash-forecast-dip-link-ap-batch');

    // Non-manager members and loading/error states (role: undefined) fail closed and hide the manager-only #supplier-payable AP link (#10782).
    const memberHtml = card(dipForecast, null, 'vi', 'acme', 'member');
    expect(memberHtml).toContain('data-testid="cash-forecast-dip-link-overdue-ar"');
    expect(memberHtml).not.toContain('cash-forecast-dip-link-ap-batch');

    const loadingRoleHtml = card(dipForecast, null, 'vi', 'acme', undefined);
    expect(loadingRoleHtml).toContain('data-testid="cash-forecast-dip-link-overdue-ar"');
    expect(loadingRoleHtml).not.toContain('cash-forecast-dip-link-ap-batch');
  });

  it('produces a deterministic explain fingerprint over cashForecastFacts and avoids duplicate explain invalidations (#10782)', () => {
    const baseDip: CashForecast = {
      ...FORECAST,
      topItems: [{ kind: 'payable', date: '2026-12-10', amount: '5000000', estimated: true }],
      cashDipAlert: {
        date: '2026-12-22',
        projectedBalance: '-18500000',
        shortfall: '18500000',
        obligations: { payroll: '53500000', tax: '12000000', total: '65500000' },
        actionLinks: ['overdue_ar', 'ap_batch'],
      },
    };
    const baseline = cashForecastExplainFingerprint(baseDip);
    // Identical facts on a fresh poll object yield the exact same fingerprint.
    expect(cashForecastExplainFingerprint(structuredClone(baseDip))).toBe(baseline);

    // Non-fact fields (series, markers, recurring preview, actionLinks, projectedBalance, etc.) do not churn explain.
    expect(
      cashForecastExplainFingerprint({
        ...baseDip,
        series: [],
        taxMarkers: [],
        recurringExpenses: [],
        estimatedPayables: false,
        cashDipAlert: { ...baseDip.cashDipAlert!, projectedBalance: '-19000000', actionLinks: ['overdue_ar'] },
      }),
    ).toBe(baseline);

    // Changing any fact sent to cashForecastFacts changes the fingerprint.
    const changedCases: CashForecast[] = [
      { ...baseDip, asOf: '2026-12-02' },
      { ...baseDip, openingCash: '11000000' },
      { ...baseDip, low: { ...baseDip.low, balance: '2400000' } },
      { ...baseDip, checkpoints: baseDip.checkpoints.map((c, idx) => (idx === 0 ? { ...c, payments: '16000000' } : c)) },
      { ...baseDip, topItems: [{ kind: 'payable', date: '2026-12-10', amount: '5500000', estimated: true }] },
      { ...baseDip, overdueReceiptsNotCounted: '4500000' },
      { ...baseDip, unlinkedReceivablesNotCounted: '100000' },
      { ...baseDip, notIncluded: ['payroll', 'tax'] },
      { ...baseDip, cashDipAlert: { ...baseDip.cashDipAlert!, shortfall: '19500000' } },
      { ...baseDip, cashDipAlert: { ...baseDip.cashDipAlert!, obligations: { ...baseDip.cashDipAlert!.obligations, tax: '13000000' } } },
      { ...baseDip, cashDipAlert: null },
      { ...baseDip, truncated: true },
    ];
    for (const mutated of changedCases) {
      expect(cashForecastExplainFingerprint(mutated)).not.toBe(baseline);
    }

    // Terminal/stable states never poll on unchanged facts; transient failures recover after 5 min.
    expect(cashForecastExplainRetryMs({ ai: 'used', text: 'ok' }, 'success')).toBe(false);
    expect(cashForecastExplainRetryMs({ ai: 'quiet', text: null }, 'success')).toBe(false);
    expect(cashForecastExplainRetryMs({ ai: 'off', text: null }, 'success')).toBe(false);
    expect(cashForecastExplainRetryMs({ ai: 'busy', text: null }, 'success')).toBe(EXPLAIN_TRANSIENT_RETRY_MS);
    expect(cashForecastExplainRetryMs({ ai: 'budget', text: null }, 'success')).toBe(EXPLAIN_TRANSIENT_RETRY_MS);
    expect(cashForecastExplainRetryMs({ ai: 'failed', text: null }, 'success')).toBe(EXPLAIN_TRANSIENT_RETRY_MS);
    expect(cashForecastExplainRetryMs(undefined, 'error')).toBe(EXPLAIN_TRANSIENT_RETRY_MS);

    // Stream hints invalidate financeCashForecast.get, never financeCashForecast.explain directly.
    const getQuery = { queryKey: [['financeCashForecast', 'get'], { type: 'query', input: {} }], state: { data: undefined } } as unknown as Query;
    const explainQuery = { queryKey: [['financeCashForecast', 'explain'], { type: 'query', input: {} }], state: { data: undefined } } as unknown as Query;
    const sampleId = '0190a000-0000-7000-8000-0000000000aa';
    for (const type of ['proposal', 'journal_entry'] as const) {
      expect(hintMatches({ type, id: sampleId }, getQuery)).toBe(true);
      expect(hintMatches({ type, id: sampleId }, explainQuery)).toBe(false);
    }

    // CashForecastItems invalidates get + items without broad financeCashForecast.key() invalidation of explain.
    const itemsSrcPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/components/cash-forecast-items.tsx');
    const itemsSrc = readFileSync(itemsSrcPath, 'utf8');
    expect(itemsSrc).toContain('orpc.financeCashForecast.get.key()');
    expect(itemsSrc).toContain('orpc.financeCashForecast.items.key()');
    expect(itemsSrc).not.toContain('orpc.financeCashForecast.key()');
  });

  it('keeps Wave 6C-1B VI/EN i18n keys in 1:1 parity and enforces DESIGN.md 1.1 no-Ly-chat rule (#10611, #1210)', () => {
    expect(Object.keys(viMessages.financeCashForecast.dipAlert).sort()).toEqual(Object.keys(en.financeCashForecast.dipAlert).sort());
    expect(Object.keys(viMessages.financeCashForecast.autoOutflows).sort()).toEqual(Object.keys(en.financeCashForecast.autoOutflows).sort());
    expect(Object.keys(viMessages.financeCashForecast.autoOutflows.categories).sort()).toEqual([...EXPENSE_BUDGET_CATEGORIES].sort());
    expect(Object.keys(en.financeCashForecast.autoOutflows.categories).sort()).toEqual([...EXPENSE_BUDGET_CATEGORIES].sort());

    const srcPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/components/cash-forecast-card.tsx');
    const src = readFileSync(srcPath, 'utf8');
    expect(src).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });

  it('renders Wave 35D Slice 2 opt-in project inflows toggle, confidence breakdown, excluded counter, org-scoped note, and Projects Cash View with VI/EN parity (#10863)', () => {
    expect(Object.keys(viMessages.financeCashForecast.projectInflows).sort()).toEqual(
      Object.keys(en.financeCashForecast.projectInflows).sort(),
    );
    expect(Object.keys(viMessages.financeCashForecast.projectInflows.confidence).sort()).toEqual(
      Object.keys(en.financeCashForecast.projectInflows.confidence).sort(),
    );
    expect(Object.keys(viMessages.projectCashInflows).sort()).toEqual(Object.keys(en.projectCashInflows).sort());
    expect(Object.keys(viMessages.projectCashInflows.confidence).sort()).toEqual(
      Object.keys(en.projectCashInflows.confidence).sort(),
    );
    expect(Object.keys(viMessages.projectCashInflows.sourceKind).sort()).toEqual(
      Object.keys(en.projectCashInflows.sourceKind).sort(),
    );

    // Default card without Projects enabled hides the opt-in project inflows section completely.
    expect(card(FORECAST)).not.toContain('cash-forecast-project-inflows');

    const withProjectInflows: CashForecast = {
      ...FORECAST,
      includeProjectInflows: true,
      projectInflows: {
        available: true,
        total30: '12000000',
        total60: '27000000',
        total90: '47000000',
        byConfidence: { high: '12000000', medium: '15000000', projected: '20000000' },
        itemCount: 3,
        excludedAlreadyInvoicedCount: 2,
        otherCurrenciesCount: 1,
        orgScopedNote: true,
        truncated: false,
        items: [
          { expectedDate: '2026-12-15', amount: '12000000', confidence: 'high', sourceKind: 'accepted_unbilled', periodKey: null },
        ],
      },
    };
    const htmlVi = card(withProjectInflows, null, 'vi');
    expect(htmlVi).toContain('data-testid="cash-forecast-project-inflows"');
    expect(htmlVi).toContain('data-testid="cash-forecast-project-inflows-toggle"');
    expect(htmlVi).toContain('data-testid="cash-forecast-project-inflows-breakdown"');
    expect(htmlVi).toContain('data-testid="cash-forecast-project-inflows-excluded"');
    expect(htmlVi).toContain('data-testid="cash-forecast-project-inflows-other-currencies"');
    expect(htmlVi).toContain('data-testid="cash-forecast-project-inflows-org-scope"');
    expect(htmlVi).toMatch(/47[.,]000[.,]000/);

    // USD book currency formats project inflows in USD (not default VND).
    const usdHtml = card(
      {
        ...FORECAST,
        includeProjectInflows: true,
        projectInflows: {
          available: true,
          currency: 'USD',
          total30: '1500.5',
          total60: '1500.5',
          total90: '1500.5',
          byConfidence: { high: '1500.5', medium: '0', projected: '0' },
          itemCount: 1,
          excludedAlreadyInvoicedCount: 0,
          otherCurrenciesCount: 0,
          orgScopedNote: true,
          truncated: false,
          items: [
            { expectedDate: '2026-12-15', amount: '1500.5', confidence: 'high', sourceKind: 'accepted_unbilled', periodKey: null },
          ],
        },
      },
      null,
      'en',
    );
    expect(usdHtml).toContain('$1,500.50');

    const unavailableHtml = card(
      {
        ...FORECAST,
        includeProjectInflows: true,
        projectInflows: {
          available: false,
          total30: '0',
          total60: '0',
          total90: '0',
          byConfidence: { high: '0', medium: '0', projected: '0' },
          itemCount: 0,
          excludedAlreadyInvoicedCount: 0,
          otherCurrenciesCount: 0,
          orgScopedNote: true,
          truncated: false,
          items: [],
        },
      },
      null,
      'en',
    );
    expect(unavailableHtml).toContain('data-testid="cash-forecast-project-inflows-unavailable"');

    // Projects Cash Inflows panel SSR test
    const panelData: ProjectCashForecastUpcomingInflowsResult = {
      asOf: '2026-12-10',
      horizonDays: 90,
      currency: null,
      canManageAny: true,
      buckets: [
        {
          currency: 'VND',
          d30: { total: '10000000', high: '10000000', medium: '0', projected: '0', itemCount: 1 },
          d60: { total: '30000000', high: '10000000', medium: '0', projected: '20000000', itemCount: 2 },
          d90: { total: '30000000', high: '10000000', medium: '0', projected: '20000000', itemCount: 2 },
        },
      ],
      items: [
        {
          id: '0195a1b2-c3d4-7000-8000-000000000201',
          expectedDate: '2026-12-20',
          amount: '10000000',
          currency: 'VND',
          confidence: 'high',
          sourceKind: 'accepted_unbilled',
          periodKey: null,
          projectId: '0195a1b2-c3d4-7000-8000-000000000101',
          milestoneId: '0195a1b2-c3d4-7000-8000-000000000201',
          projectName: 'Website Redesign',
          milestoneName: 'Phase 1 Signoff',
          clientName: 'Acme Corp',
        },
      ],
      excludedAlreadyInvoicedCount: 2,
      excludedAlreadyInvoicedAmount: '25000000',
      excludedAlreadyInvoicedByCurrency: [{ currency: 'VND', count: 2, amount: '25000000' }],
      otherCurrenciesCount: 0,
      truncated: false,
    };
    const qc = new QueryClient();
    const panelHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <ProjectCashInflowsPanelView
            slug="acme"
            data={panelData}
            horizonDays={90}
            currency=""
            financeAppEnabled={true}
            onSelectHorizon={() => undefined}
            onSelectCurrency={() => undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(panelHtml).toContain('data-testid="project-cash-inflows-panel"');
    expect(panelHtml).toContain('data-testid="project-cash-inflows-excluded"');
    expect(panelHtml).toContain('data-testid="project-cash-inflows-finance-link"');
    expect(panelHtml).toContain('/acme/accounting');
    expect(panelHtml).toContain('Website Redesign');
    expect(panelHtml).toContain('Phase 1 Signoff');
    expect(panelHtml).toContain('min-h-11');
    expect(panelHtml).toContain('data-testid="project-cash-inflows-bucket-VND-d30"');
    expect(panelHtml).toContain('data-testid="project-cash-inflows-bucket-VND-d60"');
    expect(panelHtml).toContain('data-testid="project-cash-inflows-bucket-VND-d90"');

    // Selecting horizonDays: 30 hides 60-day and 90-day bucket cards so truncated sums are never mislabeled.
    const panel30Html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <ProjectCashInflowsPanelView
            slug="acme"
            data={{ ...panelData, horizonDays: 30 }}
            horizonDays={30}
            currency=""
            financeAppEnabled={false}
            onSelectHorizon={() => undefined}
            onSelectCurrency={() => undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(panel30Html).toContain('data-testid="project-cash-inflows-bucket-VND-d30"');
    expect(panel30Html).not.toContain('data-testid="project-cash-inflows-bucket-VND-d60"');
    expect(panel30Html).not.toContain('data-testid="project-cash-inflows-bucket-VND-d90"');
    expect(panel30Html).not.toContain('data-testid="project-cash-inflows-finance-link"');

    // Redacted notice for non-managers vs empty state for managers with 0 items.
    const redactedHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <ProjectCashInflowsPanelView
            slug="acme"
            data={{ ...panelData, canManageAny: false, buckets: [], items: [], excludedAlreadyInvoicedCount: 0 }}
            horizonDays={90}
            currency=""
            financeAppEnabled={true}
            onSelectHorizon={() => undefined}
            onSelectCurrency={() => undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(redactedHtml).toContain('data-testid="project-cash-inflows-redacted"');

    const managerEmptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <ProjectCashInflowsPanelView
            slug="acme"
            data={{ ...panelData, canManageAny: true, buckets: [], items: [], excludedAlreadyInvoicedCount: 0 }}
            horizonDays={90}
            currency=""
            financeAppEnabled={true}
            onSelectHorizon={() => undefined}
            onSelectCurrency={() => undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(managerEmptyHtml).not.toContain('data-testid="project-cash-inflows-redacted"');
    expect(managerEmptyHtml).toContain(en.projectCashInflows.emptyTitle);
  });
});
