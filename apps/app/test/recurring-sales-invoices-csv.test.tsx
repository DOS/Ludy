// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM regression tests for Recurring Sales Invoices cadence filter,
// decimal.js filtered cycle/MRR summary strip, and formula-safe UTF-8 BOM CSV export (#12298).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type RecurringSalesBriefExplanation,
  type RecurringSalesInvoice,
  type RecurringSalesInvoiceList,
  type RecurringSalesInvoiceSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  RECURRING_SALES_INVOICES_CSV_UTF8_BOM,
  buildRecurringSalesInvoicesCsv,
  downloadRecurringSalesInvoicesCsv,
  escapeRecurringCsvTextCell,
  formatRecurringCsvDecimalCell,
  neutralizeRecurringCsvText,
  recurringSalesInvoicesCsvFilename,
  sanitizeRecurringCsvFilename,
  type RecurringSalesInvoicesCsvLabels,
} from '../src/lib/recurring-sales-invoices-csv.ts';
import {
  computeScheduleEstimatedMrr,
  filterRecurringSchedules,
  summarizeFilteredRecurringSchedules,
  summarizeRecurringCadences,
} from '../src/lib/recurring-sales-invoices.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'acme',
  legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010' as string | undefined,
}));

function makeOrpcNode(path: string[]): unknown {
  return new Proxy(() => undefined, {
    get(_target, prop) {
      if (prop === 'key') return () => path;
      if (prop === 'queryOptions') {
        return () => ({
          queryKey: path,
          queryFn: () => Promise.reject(new Error(`unseeded:${path.join('.')}`)),
        });
      }
      if (prop === 'mutationOptions') {
        return () => ({ mutationFn: () => Promise.resolve({}) });
      }
      if (typeof prop === 'string') return makeOrpcNode([...path, prop]);
      return undefined;
    },
  });
}

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    className,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    to?: string;
    className?: string;
    'data-testid'?: string;
  }) => (
    <a href={to ?? '#'} className={className} data-testid={testId}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: testState.slug }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.legalEntityId,
    entities: [],
    chosen: null,
  }),
}));

vi.mock('../src/lib/api.ts', () => ({
  client: new Proxy({}, { get: () => makeOrpcNode([]) }),
  orpc: makeOrpcNode([]),
  queryClient: { invalidateQueries: () => Promise.resolve() },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { RecurringSalesInvoicesPage } = await import('../src/routes/recurring-sales-invoices.tsx');

const ENTITY_ID = '0195a1b2-c3d4-7000-8000-000000000010';

function makeSchedule(overrides: Partial<RecurringSalesInvoice> = {}): RecurringSalesInvoice {
  return {
    id: '0195a1b2-c3d4-7000-8000-000000000101',
    legalEntityId: ENTITY_ID,
    name: 'Monthly bookkeeping retainer - Minh Anh',
    status: 'active',
    cadence: 'monthly',
    dayOfMonth: 5,
    startDate: '2026-01-01',
    endDate: null,
    nextRunOn: '2026-12-05',
    lastRunOn: '2026-11-05',
    seriesId: null,
    currency: 'VND',
    buyer: {
      kind: 'business',
      partyId: '0195a1b2-c3d4-7000-8000-000000000201',
      taxCode: '0312345678',
      name: 'Công ty TNHH Minh Anh',
      address: '123 Lê Lợi, Q.1, TP.HCM',
      email: 'billing@minhanh.example',
    },
    lines: [
      {
        lineNo: 1,
        description: 'Monthly accounting retainer',
        unit: 'Month',
        quantity: '1',
        unitPrice: '5000000',
        amount: '5000000',
        vatRate: '10%',
        vatAmount: '500000',
      },
    ],
    subtotal: '5000000',
    vatAmount: '500000',
    total: '5500000',
    note: 'RET-2026-01',
    attachPaymentLink: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-11-05T00:00:00.000Z',
    ...overrides,
  };
}

function makeCsvLabels(locale: 'vi' | 'en', isGlobal: boolean): RecurringSalesInvoicesCsvLabels {
  const m = (locale === 'en' ? en : viMessages).recurringSalesInvoices;
  return {
    headers: {
      name: m.csv.headers.name,
      status: m.csv.headers.status,
      cadence: m.csv.headers.cadence,
      dayOfMonth: m.csv.headers.dayOfMonth,
      startDate: m.csv.headers.startDate,
      endDate: m.csv.headers.endDate,
      nextRunOn: m.csv.headers.nextRunOn,
      lastRunOn: m.csv.headers.lastRunOn,
      buyerName: m.csv.headers.buyerName,
      buyerTaxId: isGlobal ? m.intl.buyerTaxId : m.form.buyerTaxCodeLabel,
      buyerEmail: m.csv.headers.buyerEmail,
      subtotal: m.csv.headers.subtotal,
      taxAmount: isGlobal ? m.intl.taxAmount : m.form.vatAmount,
      cycleTotal: m.csv.headers.cycleTotal,
      estimatedMrr: m.csv.headers.estimatedMrr,
      currency: m.csv.headers.currency,
      note: m.csv.headers.note,
    },
    statuses: {
      active: m.status.active,
      paused: m.status.paused,
      ended: m.status.ended,
    },
    cadences: {
      monthly: m.cadence.monthly,
      quarterly: m.cadence.quarterly,
      yearly: m.cadence.yearly,
    },
    consumerFallback: m.buyer.consumerFallback,
  };
}

function makeSummaryData(overrides: Partial<RecurringSalesInvoiceSummary> = {}): RecurringSalesInvoiceSummary {
  return {
    legalEntityId: ENTITY_ID,
    asOfDate: '2026-12-01',
    horizonDays: 7,
    activeScheduleCount: 3,
    pausedScheduleCount: 1,
    endedScheduleCount: 0,
    dueTodayCount: 0,
    dueWithinHorizonCount: 1,
    dueWithinHorizonTotal: '5500000',
    unissuedDraftCount: 0,
    unissuedDraftTotal: '0',
    overdueUnissuedDraftCount: 0,
    failedRunCount: 0,
    ...overrides,
  };
}

function renderScreen(node: ReactNode, locale: 'vi' | 'en' = 'vi', currency = 'VND'): string {
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prevLocale);
  }
}

function findAllNodes(
  root: FakeDomNode,
  predicate: (node: FakeDomNode) => boolean,
  out: FakeDomNode[] = [],
): FakeDomNode[] {
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes) {
    findAllNodes(child, predicate, out);
  }
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return findAllNodes(root, (n) => n.getAttribute('data-testid') === testId)[0] ?? null;
}

describe('Recurring Sales Invoices cadence filter and decimal.js MRR summary helpers (#12298)', () => {
  it('counts cadences and composes status + cadence + diacritic-insensitive search cleanly', () => {
    const monthlyActive = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000101',
      name: 'Gói kế toán tháng - Bình Minh',
      status: 'active',
      cadence: 'monthly',
    });
    const quarterlyActive = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000102',
      name: 'Gói tư vấn quý - Hoa Sen',
      status: 'active',
      cadence: 'quarterly',
      total: '9000000',
    });
    const yearlyPaused = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000103',
      name: 'Bảo trì hệ thống năm - Bình Minh',
      status: 'paused',
      cadence: 'yearly',
      total: '24000000',
    });
    const all = [monthlyActive, quarterlyActive, yearlyPaused];

    expect(summarizeRecurringCadences(all)).toEqual({
      all: 3,
      monthly: 1,
      quarterly: 1,
      yearly: 1,
    });

    expect(filterRecurringSchedules(all, 'all', '', 'quarterly').map((s) => s.id)).toEqual([quarterlyActive.id]);
    expect(filterRecurringSchedules(all, 'active', '', 'all').map((s) => s.id)).toEqual([
      monthlyActive.id,
      quarterlyActive.id,
    ]);
    expect(filterRecurringSchedules(all, 'active', 'binh minh', 'monthly').map((s) => s.id)).toEqual([
      monthlyActive.id,
    ]);
    expect(filterRecurringSchedules(all, 'paused', 'binh minh', 'yearly').map((s) => s.id)).toEqual([
      yearlyPaused.id,
    ]);
    expect(filterRecurringSchedules(all, 'active', '', 'yearly')).toEqual([]);
  });

  it('computes single-schedule and filtered cycle/MRR totals strictly via decimal.js and groups mixed currencies', () => {
    const vndMonthly = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000111',
      cadence: 'monthly',
      currency: 'VND',
      total: '5500000',
    });
    const vndQuarterly = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000112',
      cadence: 'quarterly',
      currency: 'VND',
      total: '9000000',
    });
    const vndYearly = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000113',
      cadence: 'yearly',
      currency: 'VND',
      total: '12000000',
    });
    const usdQ1 = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000114',
      cadence: 'quarterly',
      currency: 'USD',
      total: '100.00',
    });
    const usdQ2 = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000115',
      cadence: 'quarterly',
      currency: 'USD',
      total: '100.00',
    });
    const usdQ3 = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000116',
      cadence: 'quarterly',
      currency: 'USD',
      total: '100.00',
    });
    const eurYearly = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000117',
      cadence: 'yearly',
      currency: 'EUR',
      total: '1200.60',
    });

    expect(computeScheduleEstimatedMrr(vndMonthly)).toBe('5500000');
    expect(computeScheduleEstimatedMrr(vndQuarterly)).toBe('3000000');
    expect(computeScheduleEstimatedMrr(vndYearly)).toBe('1000000');
    expect(computeScheduleEstimatedMrr(usdQ1, 'USD')).toBe('33.33');
    expect(computeScheduleEstimatedMrr(eurYearly, 'EUR')).toBe('100.05');
    expect(computeScheduleEstimatedMrr(makeSchedule({ status: 'paused', total: '5500000' }))).toBe('0');
    expect(computeScheduleEstimatedMrr(makeSchedule({ status: 'ended', currency: 'USD', total: '99.00' }), 'USD')).toBe(
      '0.00',
    );
    expect(computeScheduleEstimatedMrr(makeSchedule({ total: '=1+1', currency: 'USD' }), 'USD')).toBe('0.00');

    const vndPaused = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000118',
      status: 'paused',
      cadence: 'monthly',
      currency: 'VND',
      total: '10000000',
    });
    const usdEnded = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000119',
      status: 'ended',
      cadence: 'yearly',
      currency: 'USD',
      total: '240.00',
    });

    // Three quarterly $100 active schedules sum exactly to $100.00 MRR (not $99.99) when summed before final rounding;
    // paused and ended schedules are included in cycleTotal & scheduleCount but excluded from estimatedMrr.
    const mixed = summarizeFilteredRecurringSchedules(
      [vndMonthly, vndQuarterly, vndYearly, vndPaused, usdQ1, usdQ2, usdQ3, usdEnded, eurYearly],
      'VND',
    );
    expect(mixed).toEqual({
      scheduleCount: 9,
      byCurrency: [
        { currency: 'VND', scheduleCount: 4, cycleTotal: '36500000', estimatedMrr: '9500000' },
        { currency: 'EUR', scheduleCount: 1, cycleTotal: '1200.60', estimatedMrr: '100.05' },
        { currency: 'USD', scheduleCount: 4, cycleTotal: '540.00', estimatedMrr: '100.00' },
      ],
    });

    // Filtering exclusively to paused/ended schedules keeps cycleTotal while reporting 0 active MRR.
    expect(summarizeFilteredRecurringSchedules([vndPaused, usdEnded], 'VND')).toEqual({
      scheduleCount: 2,
      byCurrency: [
        { currency: 'VND', scheduleCount: 1, cycleTotal: '10000000', estimatedMrr: '0' },
        { currency: 'USD', scheduleCount: 1, cycleTotal: '240.00', estimatedMrr: '0.00' },
      ],
    });

    // High-precision decimal addition without IEEE-754 float drift.
    const big = summarizeFilteredRecurringSchedules(
      [
        makeSchedule({ cadence: 'monthly', currency: 'USD', total: '9007199254740992.01' }),
        makeSchedule({ cadence: 'monthly', currency: 'USD', total: '0.20' }),
      ],
      'USD',
    );
    expect(big.byCurrency).toEqual([
      {
        currency: 'USD',
        scheduleCount: 2,
        cycleTotal: '9007199254740992.21',
        estimatedMrr: '9007199254740992.21',
      },
    ]);

    // Exact half-minor-unit ROUND_HALF_UP boundary: summing before dividing by 12 avoids repeating-decimal truncation.
    const halfBoundaryUsd = summarizeFilteredRecurringSchedules(
      [
        makeSchedule({ cadence: 'yearly', currency: 'USD', total: '100.01' }),
        makeSchedule({ cadence: 'yearly', currency: 'USD', total: '100.01' }),
        makeSchedule({ cadence: 'yearly', currency: 'USD', total: '100.04' }),
      ],
      'USD',
    );
    expect(halfBoundaryUsd.byCurrency).toEqual([
      { currency: 'USD', scheduleCount: 3, cycleTotal: '300.06', estimatedMrr: '25.01' },
    ]);

    const halfBoundaryVnd = summarizeFilteredRecurringSchedules(
      [
        makeSchedule({ cadence: 'yearly', currency: '   ', total: '1' }),
        makeSchedule({ cadence: 'yearly', currency: 'VND', total: '1' }),
        makeSchedule({ cadence: 'yearly', currency: 'VND', total: '4' }),
      ],
      'VND',
    );
    expect(halfBoundaryVnd.byCurrency).toEqual([
      { currency: 'VND', scheduleCount: 3, cycleTotal: '6', estimatedMrr: '1' },
    ]);

    // Whitespace-only schedule currency falls back to provided fallback currency rather than hardcoding VND.
    expect(computeScheduleEstimatedMrr(makeSchedule({ currency: '   ', cadence: 'monthly', total: '12.34' }), 'USD')).toBe(
      '12.34',
    );

    expect(summarizeFilteredRecurringSchedules([], 'VND')).toEqual({
      scheduleCount: 0,
      byCurrency: [],
    });
  });
});

describe('Recurring Sales Invoices formula-safe UTF-8 BOM CSV export (#12298)', () => {
  it('neutralizes formula triggers raw and after leading whitespace or invisible Unicode chars', () => {
    expect(neutralizeRecurringCsvText('=CMD|\' /C calc\'!A0')).toBe('\'=CMD|\' /C calc\'!A0');
    expect(neutralizeRecurringCsvText('+SUM(A1:A2)')).toBe('\'+SUM(A1:A2)');
    expect(neutralizeRecurringCsvText('-2+3')).toBe('\'-2+3');
    expect(neutralizeRecurringCsvText('@IMPORTXML("https://evil.test")')).toBe('\'@IMPORTXML("https://evil.test")');
    expect(neutralizeRecurringCsvText('\t=1+1')).toBe('\'\t=1+1');
    expect(neutralizeRecurringCsvText('\r=1+1')).toBe('\'\r=1+1');
    expect(neutralizeRecurringCsvText('   +1+1')).toBe('\'   +1+1');
    expect(neutralizeRecurringCsvText('\n=1+1')).toBe('\'\n=1+1');
    expect(neutralizeRecurringCsvText('\u200B=1+1')).toBe('\'\u200B=1+1');
    expect(neutralizeRecurringCsvText('\uFEFF+SUM(A1)')).toBe('\'\uFEFF+SUM(A1)');
    expect(neutralizeRecurringCsvText('\u2800-2+3')).toBe('\'\u2800-2+3');
    expect(neutralizeRecurringCsvText('\u0000@HYPERLINK("https://evil.test")')).toBe(
      '\'\u0000@HYPERLINK("https://evil.test")',
    );
    expect(neutralizeRecurringCsvText('Monthly retainer')).toBe('Monthly retainer');

    expect(escapeRecurringCsvTextCell('  +SUM(A1:A2), "quoted"')).toBe('"\'  +SUM(A1:A2), ""quoted"""');
  });

  it('preserves canonical decimal strings and neutralizes formula-like malformed decimals', () => {
    expect(formatRecurringCsvDecimalCell('5500000.0000')).toBe('5500000');
    expect(formatRecurringCsvDecimalCell('12345678901234567.89')).toBe('12345678901234567.89');
    expect(formatRecurringCsvDecimalCell('-0.00')).toBe('0');
    expect(formatRecurringCsvDecimalCell('-500.50')).toBe('-500.5');
    expect(formatRecurringCsvDecimalCell('=1+1')).toBe('\'=1+1');
    expect(formatRecurringCsvDecimalCell('\u200B=1+1')).toBe('\'\u200B=1+1');
    expect(formatRecurringCsvDecimalCell('+100')).toBe('\'+100');
    expect(formatRecurringCsvDecimalCell('0x10')).toBe('0x10');
  });

  it('builds UTF-8 BOM RFC-4180 CRLF CSV with canonical decimal MRR, formula neutralization, and VN/Global header parity', () => {
    const formulaSchedule = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000121',
      name: '=CMD|\' /C calc\'!A0, "Retainer"',
      cadence: 'quarterly',
      currency: 'USD',
      subtotal: '900.00',
      vatAmount: '90.00',
      total: '990.00',
      buyer: {
        kind: 'business',
        partyId: null,
        taxCode: '\t=1+1',
        name: '\u200B+HYPERLINK("https://evil.test")',
        address: null,
        email: 'billing@acme.test',
      },
      note: '\r-2+3',
    });
    const consumerSchedule = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000122',
      name: 'Annual support',
      status: 'paused',
      cadence: 'yearly',
      currency: 'VND',
      subtotal: '12000000',
      vatAmount: '0',
      total: '12000000',
      buyer: {
        kind: 'consumer',
        partyId: null,
        taxCode: null,
        name: null,
        address: null,
        email: null,
      },
      note: null,
    });

    const endedSchedule = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000123',
      name: 'Ended retainer',
      status: 'ended',
      cadence: 'monthly',
      currency: 'USD',
      subtotal: '200.00',
      vatAmount: '0.00',
      total: '200.00',
      note: null,
    });

    const globalCsv = buildRecurringSalesInvoicesCsv({
      items: [formulaSchedule, consumerSchedule, endedSchedule],
      defaultCurrency: 'USD',
      labels: makeCsvLabels('en', true),
    });
    expect(globalCsv.startsWith(RECURRING_SALES_INVOICES_CSV_UTF8_BOM)).toBe(true);
    const lines = globalCsv.slice(1).split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(
      'Schedule name,Status,Cadence,Day of month,Start date,End date,Next run,Last run,Buyer,Tax ID / VAT / EIN,Buyer email,Subtotal,Tax,Cycle total,Estimated MRR,Currency,Note',
    );
    expect(lines[0]).not.toMatch(/GTGT|\bMST\b|e-invoice/);
    expect(lines[1]).toContain('"\'=CMD|\' /C calc\'!A0, ""Retainer"""');
    expect(lines[1]).toContain('"\'\u200B+HYPERLINK(""https://evil.test"")"');
    expect(lines[1]).toContain('"\'\t=1+1"');
    expect(lines[1]).toContain(',900,90,990,330,USD,');
    expect(lines[1]).toContain('"\'\r-2+3"');
    // Paused and ended schedules export 0 estimated MRR so summing the CSV MRR column never overstates active MRR.
    expect(lines[2]).toContain(',Walk-in consumer,,,12000000,0,12000000,0,VND,');
    expect(lines[3]).toContain(',200,0,200,0,USD,');

    const vnCsv = buildRecurringSalesInvoicesCsv({
      items: [consumerSchedule],
      defaultCurrency: 'VND',
      labels: makeCsvLabels('vi', false),
    });
    const vnHeader = vnCsv.slice(1).split('\r\n')[0];
    expect(vnHeader).toContain('Mã số thuế');
    expect(vnHeader).toContain('Tiền thuế GTGT');
  });

  it('sanitizes filenames safely across Vietnamese diacritics, traversal paths, and Windows reserved names', () => {
    expect(
      recurringSalesInvoicesCsvFilename({
        todayIso: '2026-12-23',
        status: 'active',
        cadence: 'quarterly',
        orgSlug: 'Công Ty Đẹp',
      }),
    ).toBe('cong-ty-dep-recurring-sales-invoices-active-quarterly-2026-12-23.csv');
    expect(
      recurringSalesInvoicesCsvFilename({
        todayIso: '2026-12-23',
        status: 'all',
        cadence: 'all',
        orgSlug: '../con',
      }),
    ).toBe('con-recurring-sales-invoices-2026-12-23.csv');
    expect(sanitizeRecurringCsvFilename('../../../con.csv')).toBe('_con.csv');
    expect(sanitizeRecurringCsvFilename('   ')).toBe('recurring-sales-invoices.csv');
    expect(sanitizeRecurringCsvFilename('.csv')).toBe('recurring-sales-invoices.csv');
  });

  it('defers URL.revokeObjectURL cleanup after click and revokes immediately if click throws', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    vi.useFakeTimers();
    try {
      const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:recurring-deferred');
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
      const clickSpy = vi.fn();
      const origCreate = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
        const node = origCreate(tag) as unknown as FakeDomNode & { click?: () => void };
        if (tag.toLowerCase() === 'a') node.click = clickSpy;
        return node as unknown as HTMLElement;
      }) as typeof document.createElement);

      expect(
        downloadRecurringSalesInvoicesCsv(
          'acme-recurring-sales-invoices-2026-12-23.csv',
          `${RECURRING_SALES_INVOICES_CSV_UTF8_BOM}a,b`,
        ),
      ).toBe(true);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(10_000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:recurring-deferred');

      revokeSpy.mockClear();
      clickSpy.mockImplementationOnce(() => {
        throw new Error('click blocked');
      });
      expect(() =>
        downloadRecurringSalesInvoicesCsv('fail.csv', `${RECURRING_SALES_INVOICES_CSV_UTF8_BOM}a,b`),
      ).toThrow('click blocked');
      expect(revokeSpy).toHaveBeenCalledWith('blob:recurring-deferred');
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await harness.teardownScopedDom();
    }
  });
});

describe('RecurringSalesInvoicesPage cadence filter, filtered MRR strip, CSV export, and a11y (#12298)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    testState.qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    testState.slug = 'acme';
    testState.legalEntityId = ENTITY_ID;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.teardownScopedDom();
  });

  it('filters by cadence + status pills with aria-pressed, updates grouped MRR totals, resets filters, and exports BOM CSV', async () => {
    const monthlyVnd = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000201',
      name: 'Monthly retainer VND',
      status: 'active',
      cadence: 'monthly',
      currency: 'VND',
      total: '5000000',
    });
    const quarterlyUsd = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000202',
      name: 'Quarterly SaaS USD',
      status: 'active',
      cadence: 'quarterly',
      currency: 'USD',
      subtotal: '900.00',
      vatAmount: '0.00',
      total: '900.00',
    });
    const yearlyPausedVnd = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000203',
      name: 'Yearly maintenance VND',
      status: 'paused',
      cadence: 'yearly',
      currency: 'VND',
      total: '12000000',
    });

    const listData: RecurringSalesInvoiceList = {
      legalEntityId: ENTITY_ID,
      limit: 200,
      items: [monthlyVnd, quarterlyUsd, yearlyPausedVnd],
    };
    const briefData: RecurringSalesBriefExplanation = {
      ai: 'off',
      text: null,
      fallbackText: 'Deterministic billing brief.',
    };

    testState.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'global' });
    testState.qc.setQueryData(['einvoice', 'recurringSales', 'list'], listData);
    testState.qc.setQueryData(['einvoice', 'recurringSales', 'summary'], makeSummaryData());
    testState.qc.setQueryData(['einvoice', 'recurringSales', 'brief'], briefData);

    const pendingTimers: ReturnType<typeof setTimeout>[] = [];
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const id = origSetTimeout(fn, ms, ...args);
        pendingTimers.push(id);
        return id;
      }) as typeof setTimeout,
    );
    const capturedBlobs: Blob[] = [];
    const createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return 'blob:recurring-export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const anchorClickSpy = vi.fn();
    let lastAnchor: (FakeDomNode & { download?: string; click?: () => void }) | null = null;
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = anchorClickSpy;
        lastAnchor = node;
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const prevLocale = activeLocale();
    setActiveLocale('en');
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="VND">
                <RecurringSalesInvoicesPage />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const statusActive = findByTestId(rootNode, 'recurring-sales-filter-active')!;
      const cadenceAll = findByTestId(rootNode, 'recurring-sales-cadence-filter-all')!;
      const cadenceMonthly = findByTestId(rootNode, 'recurring-sales-cadence-filter-monthly')!;
      const cadenceQuarterly = findByTestId(rootNode, 'recurring-sales-cadence-filter-quarterly')!;
      const cadenceYearly = findByTestId(rootNode, 'recurring-sales-cadence-filter-yearly')!;
      const exportBtn = findByTestId(rootNode, 'recurring-sales-export-csv')!;

      expect(cadenceAll.getAttribute('aria-pressed')).toBe('true');
      expect(cadenceAll.textContent).toContain('(3)');
      expect(cadenceMonthly.textContent).toContain('(1)');
      expect(cadenceQuarterly.textContent).toContain('(1)');
      expect(cadenceYearly.textContent).toContain('(1)');

      // Mixed currencies grouped cleanly (VND + USD); paused yearly VND counts in cycleTotal (17M) but contributes 0 to active MRR (5M).
      expect(findByTestId(rootNode, 'recurring-sales-summary-mixed-currencies')).not.toBeNull();
      expect(findByTestId(rootNode, 'recurring-sales-summary-cycle-VND')!.textContent).toMatch(/17[.,]000[.,]000/);
      expect(findByTestId(rootNode, 'recurring-sales-summary-mrr-VND')!.textContent).toMatch(/5[.,]000[.,]000/);
      expect(findByTestId(rootNode, 'recurring-sales-summary-cycle-USD')!.textContent).toMatch(/900/);
      expect(findByTestId(rootNode, 'recurring-sales-summary-mrr-USD')!.textContent).toMatch(/300/);

      // Filter by Active + Quarterly -> shows only Quarterly SaaS USD ($900 cycle, $300 MRR)
      await act(async () => {
        statusActive.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        cadenceQuarterly.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(statusActive.getAttribute('aria-pressed')).toBe('true');
      expect(cadenceQuarterly.getAttribute('aria-pressed')).toBe('true');
      expect(cadenceAll.textContent).toContain('(2)');
      expect(cadenceYearly.textContent).toContain('(0)');
      expect(findByTestId(rootNode, `recurring-sales-row-${quarterlyUsd.id}`)).not.toBeNull();
      expect(findByTestId(rootNode, `recurring-sales-row-${monthlyVnd.id}`)).toBeNull();
      expect(findByTestId(rootNode, 'recurring-sales-summary-mixed-currencies')).toBeNull();
      expect(findByTestId(rootNode, 'recurring-sales-summary-mrr')!.textContent).toMatch(/300/);

      // Export filtered CSV
      await act(async () => {
        exportBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect((lastAnchor as { download?: string } | null)?.download).toBe(
        `acme-recurring-sales-invoices-active-quarterly-${vietnamToday()}.csv`,
      );
      const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
      expect(csvText.startsWith(RECURRING_SALES_INVOICES_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('Tax ID / VAT / EIN');
      expect(csvText).toContain('Quarterly SaaS USD');
      expect(csvText).toContain(',900,0,900,300,USD,');
      expect(csvText).not.toContain('Monthly retainer VND');
      expect(csvText).not.toMatch(/GTGT|\bMST\b|e-invoice/);

      // Polite live announcement includes export feedback
      const liveStatus = findByTestId(rootNode, 'recurring-sales-live-status')!;
      expect(liveStatus.getAttribute('role')).toBe('status');
      expect(liveStatus.getAttribute('aria-live')).toBe('polite');
      expect(liveStatus.textContent).toContain('Exported 1 recurring schedule to CSV.');

      // 1-click reset clears status and cadence filters
      const clearBtn = findByTestId(rootNode, 'recurring-sales-clear-filters')!;
      await act(async () => {
        clearBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(cadenceAll.getAttribute('aria-pressed')).toBe('true');
      expect(findByTestId(rootNode, `recurring-sales-row-${monthlyVnd.id}`)).not.toBeNull();
      expect(findByTestId(rootNode, `recurring-sales-row-${yearlyPausedVnd.id}`)).not.toBeNull();

      await act(async () => {
        root.unmount();
      });
      harness.setMountedRoot(null);
    } finally {
      setActiveLocale(prevLocale);
      for (const id of pendingTimers) clearTimeout(id);
    }
  });

  it('renders vi/en bilingual parity, VN/Global parity, >= 44px targets, aria-live, AI-off safety, and zero coworker chat controls', () => {
    const schedule = makeSchedule({ id: '0195a1b2-c3d4-7000-8000-000000000211' });
    testState.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'vn' });
    testState.qc.setQueryData(['einvoice', 'series', 'list'], []);
    testState.qc.setQueryData(['einvoice', 'recurringSales', 'list'], {
      legalEntityId: ENTITY_ID,
      limit: 200,
      items: [schedule],
    });
    testState.qc.setQueryData(['einvoice', 'recurringSales', 'summary'], makeSummaryData());
    testState.qc.setQueryData(['einvoice', 'recurringSales', 'brief'], {
      ai: 'off',
      text: null,
      fallbackText: 'Tóm tắt lịch định kỳ không cần AI.',
    });

    const viHtml = renderScreen(<RecurringSalesInvoicesPage />, 'vi', 'VND');
    expect(viHtml).toContain('data-testid="recurring-sales-cadence-filters"');
    expect(viHtml).toContain('data-testid="recurring-sales-summary-strip"');
    expect(viHtml).toContain('data-testid="recurring-sales-live-status"');
    expect(viHtml).toContain('role="status"');
    expect(viHtml).toContain('aria-live="polite"');
    expect(viHtml).toContain('data-testid="recurring-sales-export-csv"');
    expect(viHtml).toContain('Xuất CSV');
    expect(viHtml).toContain('aria-label="Xuất CSV (1 lịch hóa đơn định kỳ đang lọc)"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('data-ai-mode="fallback"');
    expect(viHtml).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|\bDOS\b/i);

    testState.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'global' });
    const globalEnHtml = renderScreen(<RecurringSalesInvoicesPage />, 'en', 'USD');
    expect(globalEnHtml).toContain('Export CSV');
    expect(globalEnHtml).toContain('aria-label="Export CSV (1 filtered recurring schedule)"');
    expect(globalEnHtml).toContain('All cadences (1)');
    expect(globalEnHtml).toContain('Estimated MRR');
    expect(globalEnHtml).not.toMatch(/TT133|TT99|1121|\b112\b|\bVCB\b|Vietcombank|e-invoice|GTGT|\bMST\b/);

    // Bilingual i18n key parity checks
    expect(Object.keys(viMessages.recurringSalesInvoices.filters)).toEqual(
      Object.keys(en.recurringSalesInvoices.filters),
    );
    expect(Object.keys(viMessages.recurringSalesInvoices.summary)).toEqual(
      Object.keys(en.recurringSalesInvoices.summary),
    );
    expect(Object.keys(viMessages.recurringSalesInvoices.csv)).toEqual(
      Object.keys(en.recurringSalesInvoices.csv),
    );
    expect(Object.keys(viMessages.recurringSalesInvoices.csv.headers)).toEqual(
      Object.keys(en.recurringSalesInvoices.csv.headers),
    );

    // Source structure guard
    const routeSource = readFileSync(resolve(import.meta.dirname, '../src/routes/recurring-sales-invoices.tsx'), 'utf8');
    expect(routeSource).toMatch(/className="accounting-table-region[^"]*"\s*>\s*<DataTable\b/);
    expect(routeSource).not.toContain('transition-all');
    expect(routeSource).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    expect(routeSource).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
  });
});
