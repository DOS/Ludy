// SPDX-License-Identifier: AGPL-3.0-only
// Regime-aware UX parity Wave 3 (Refs #12108): Recurring Sales Invoices, Chart of Accounts, Working Capital Workbench,
// and Payment Reminders. An org on the Global pack sees no Vietnam account codes (131/331/632/1121), TT133/TT99,
// banks, invoice series, fixed VAT list, Zalo OA, or VietQR/NAPAS/BIN previews; an org on the Vietnam pack keeps
// its screens unchanged.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type CollectionSetting,
  type FinanceWorkingCapitalOut,
  type PaymentReminderCustomer,
  type PaymentReminderDraft,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { localCalendarIsoDate } from '../src/lib/accounts.ts';
import {
  buildPaymentRemindersCsv,
  resolveCustomerDefaultChannel,
  resolveEffectiveChannel,
} from '../src/lib/payment-reminders.ts';
import {
  blankRecurringForm,
  buildCreateSchedulePayload,
  buildUpdateSchedulePayload,
  computeLineDraftTotals,
  intlTaxRateText,
  normalizeIntlTaxRate,
  validateRecurringScheduleForm,
  type RecurringScheduleFormState,
} from '../src/lib/recurring-sales-invoices.ts';
import { buildCreditWatchlistCsv, buildWorkingCapitalAgingCsv } from '../src/lib/working-capital-csv.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  queries: [] as Array<{ key: string; enabled: unknown }>,
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: Parameters<typeof actual.useQuery>[0]) => {
      state.queries.push({ key: (options.queryKey as unknown[]).filter((k) => typeof k === 'string').join('.'), enabled: options.enabled });
      return actual.useQuery(options);
    },
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="#link">{children}</a>,
  useParams: () => ({ slug: 'acme' }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: undefined, entities: [], chosen: null }),
}));

// The dialog portals to the body, which the server does not render: a stand-in draws it in place.
vi.mock('../src/components/form-dialog.tsx', () => ({
  useLive: () => ({ current: true }),
  FormDialog: (p: { title: string; description?: ReactNode; children: ReactNode }) => (
    <form aria-label={p.title}>
      <p>{p.description}</p>
      {p.children}
    </form>
  ),
}));

// InfoPopover portals to the body, which renderToStaticMarkup omits: draw its content in place so SSR tests verify (i) copy (#13506).
vi.mock('@ludy/ui/components/info-popover', () => ({
  InfoPopover: (p: { label: string; children: ReactNode }) => (
    <span data-slot="info-popover-trigger" aria-label={p.label}>
      {p.children}
    </span>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  state.qc = new QueryClient();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { client: node([]), orpc: node([]), queryClient: state.qc, errorMessage: String, isStepUpRequired: () => false };
});

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { RecurringLineTaxField, RecurringSalesInvoicesPage } = await import('../src/routes/recurring-sales-invoices.tsx');
const { AddSubAccountDialog, ChartOfAccountsCard } = await import('../src/routes/accounts.tsx');
const {
  WorkingCapitalWorkbench,
  buildCreditWatchlistCsvLabels,
  buildWorkingCapitalAgingCsvLabels,
} = await import('../src/components/finance/working-capital-workbench.tsx');
const { DraftCard, PaymentRemindersPage, SettingsCard } = await import('../src/routes/payment-reminders.tsx');

const VN_ONLY = /TT133|TT99|1121|\b112\b|\bVCB\b|Vietcombank|e-invoice|GTGT|\bMST\b/;
const VN_ONLY_WC = /TT133|TT99|\b131\b|\b331\b|\b632\b|\bTK\s*\d{3}\b|VietQR|Zalo/i;
const VN_ONLY_REMINDERS = /VietQR|Zalo\s*OA|\bZalo\b|NAPAS|\bBIN\b|TT133|TT99/i;

function render(node: ReactNode, locale: 'en' | 'vi' = 'en', currency: string = 'VND'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

const vnChart = [
  { code: '112', name: 'Tiền gửi ngân hàng', parentCode: null, rootCode: '112', active: true, custom: false },
  { code: '1121', name: 'Tiền gửi VND', parentCode: '112', rootCode: '112', active: true, custom: false },
];
const globalChart = [
  { code: '1010', name: 'Bank Account', parentCode: null, rootCode: '1010', active: true, custom: false },
  { code: '4000', name: 'Sales Revenue', parentCode: null, rootCode: '4000', active: true, custom: false },
];

const filledForm = (vatRate: string, isInternational: boolean): RecurringScheduleFormState => {
  const form = blankRecurringForm('series-1', isInternational ? 'USD' : 'VND', isInternational);
  return {
    ...form,
    name: 'Retainer',
    buyerName: 'Northwind',
    lines: [{ ...form.lines[0]!, description: 'Service', unitPrice: '100', vatRate }],
  };
};

beforeEach(() => {
  state.qc.clear();
  state.queries.length = 0;
});

describe('tax rates of a Global org (#12108)', () => {
  it('reads what a person types into the code the server stores', () => {
    expect(['10%', '10', ' 8 % ', '8.0%'].map(normalizeIntlTaxRate)).toEqual(['10%', '10%', '8%', '8%']);
    expect(['8.25%', '8,25', '7%', 'KHAC:7%'].map(normalizeIntlTaxRate)).toEqual(['KHAC:8.25%', 'KHAC:8.25%', 'KHAC:7%', 'KHAC:7%']);
    expect(['KCT', 'Exempt', 'Tax-Exempt', en.recurringSalesInvoices.form.vatExempt, viMessages.recurringSalesInvoices.form.vatExempt].map(normalizeIntlTaxRate)).toEqual(Array(5).fill('KCT'));
    expect([en.recurringSalesInvoices.form.vatUndeclared, viMessages.recurringSalesInvoices.form.vatUndeclared].map(normalizeIntlTaxRate)).toEqual(['KKKNT', 'KKKNT']);
    expect(['', 'abc', '101%', '-5%', '1.2.3', '8.1234567%'].map(normalizeIntlTaxRate)).toEqual(Array(6).fill(null));
  });

  it('shows a stored rate without its Vietnam code', () => {
    const labels = { exempt: 'Exempt', undeclared: 'Not declared' };
    expect(['KHAC:8.25%', '10%', 'KCT', 'KKKNT', '8.'].map((r) => intlTaxRateText(r, labels))).toEqual(['8.25%', '10%', 'Exempt', 'Not declared', '8.']);
  });

  it('previews, checks and sends a fractional rate, and sends no invoice series', () => {
    const form = filledForm('8,25', true);
    expect(computeLineDraftTotals(form.lines, 'en', 'USD')).toEqual({ subtotal: '100.00', vatAmount: '8.25', total: '108.25' });
    expect(computeLineDraftTotals(filledForm('101%', true).lines, 'en', 'USD').vatAmount).toBe('0.00');
    expect(validateRecurringScheduleForm(form, 'en', true)).toEqual({});
    expect(validateRecurringScheduleForm(filledForm('abc', true), 'en', true)).toEqual({ lines: 'taxRate' });
    for (const payload of [
      buildCreateSchedulePayload(form, 'en', undefined, 'USD', true),
      buildUpdateSchedulePayload('id-1', form, 'en', undefined, 'USD', true),
    ]) {
      expect(payload.lines[0]?.vatRate).toBe('KHAC:8.25%');
      expect(payload.seriesId).toBeNull();
    }
  });

  it('starts a line at 0% for a Global org, and keeps 10%, the series and the rate code of a Vietnam org', () => {
    expect(blankRecurringForm('', 'USD', true).lines[0]?.vatRate).toBe('0%');
    expect(blankRecurringForm().lines[0]?.vatRate).toBe('10%');
    const payload = buildCreateSchedulePayload(filledForm('KHAC:8%', false), 'vi', undefined, 'VND');
    expect(payload.lines[0]?.vatRate).toBe('KHAC:8%');
    expect(payload.seriesId).toBe('series-1');
  });
});

describe('Recurring Sales Invoices by localization pack (#12108)', () => {
  const field = (isInternational: boolean, value: string) =>
    render(<RecurringLineTaxField id="rate" value={value} onChange={() => undefined} isInternational={isInternational} />);

  it('offers a typed rate to a Global org and the GTGT list to a Vietnam org', () => {
    const intl = field(true, 'KHAC:8.25%');
    expect(intl).toContain('value="8.25%"');
    expect(intl).toContain('<datalist');
    expect(intl).toContain('min-h-11');
    expect(intl).not.toMatch(/KHAC|KCT|KKKNT|<select/);
    const vn = field(false, '10%');
    expect(vn).toContain('<select');
    expect(vn).toContain('value="KKKNT"');
    expect(vn).not.toContain('<datalist');
  });

  it.each(['en', 'vi'] as const)('shows no e-invoice copy to a Global org and does not ask for its series (%s)', (locale) => {
    state.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'global' });
    const html = render(<RecurringSalesInvoicesPage />, locale);
    const messages = (locale === 'en' ? en : viMessages).recurringSalesInvoices;
    expect(html).toContain(messages.intl.subtitle);
    expect(html).not.toMatch(VN_ONLY);
    expect(state.queries.find((q) => q.key === 'einvoice.series.list')?.enabled).toBe(false);
  });

  it('keeps the Vietnam copy and the series for a Vietnam org', () => {
    state.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'vn' });
    expect(render(<RecurringSalesInvoicesPage />, 'vi')).toContain(viMessages.recurringSalesInvoices.subtitle);
    expect(state.queries.find((q) => q.key === 'einvoice.series.list')?.enabled).toBe(true);
  });

  it('does not apply the pack of the org left behind during a switch', () => {
    state.qc.setQueryData(['org', 'get'], { slug: 'other', role: 'owner', localizationPack: 'global' });
    expect(render(<RecurringSalesInvoicesPage />)).not.toContain(en.recurringSalesInvoices.intl.subtitle);
    expect(state.queries.find((q) => q.key === 'einvoice.series.list')?.enabled).toBe(false);
  });

  it('names the currency of the schedule in the unit price label', () => {
    expect(en.recurringSalesInvoices.form.lineUnitPrice).toBe('Unit price ({currency})');
    expect(viMessages.recurringSalesInvoices.form.lineUnitPrice).toBe('Đơn giá ({currency})');
  });
});

describe('Chart of Accounts by localization pack (#12108)', () => {
  const seed = (browser: typeof vnChart) => {
    // The sub-account list always reads the TT133 chart; the browser reads the chart of the books.
    state.qc.setQueryData(['accounts', 'list'], vnChart);
    state.qc.setQueryData(['accounts', 'list', { date: vietnamToday() }], browser);
    state.qc.setQueryData(['accounts', 'list', { date: localCalendarIsoDate() }], browser);
  };

  it.each(['en', 'vi'] as const)('offers no Vietnam sub-account to an org on an international chart (%s)', (locale) => {
    seed(globalChart);
    const html = render(<ChartOfAccountsCard canManage isGlobal defaultBrowserOpen />, locale);
    const messages = (locale === 'en' ? en : viMessages).accounts;
    expect(html).toContain(messages.globalNoSubAccounts);
    expect(html).toContain('1010');
    expect(html).not.toContain(`>${messages.addTitle}<`);
    expect(html).not.toMatch(VN_ONLY);
  });

  it('keeps sub-accounts for a Global org whose books are still on the TT133 chart, and for a Vietnam org', () => {
    seed(vnChart);
    expect(render(<ChartOfAccountsCard canManage isGlobal />)).toContain(`>${en.accounts.addTitle}<`);
    const vn = render(<ChartOfAccountsCard canManage defaultBrowserOpen />);
    expect(vn).toContain(`>${en.accounts.addTitle}<`);
    expect(vn).toContain(en.accounts.intro);
    expect(vn).toContain(en.accounts.searchPlaceholder);
  });

  it('gives neutral examples in the dialog of a Global org and keeps the Vietnam ones', () => {
    const intl = render(<AddSubAccountDialog accounts={globalChart} isGlobal onClose={() => undefined} />);
    expect(intl).toContain(en.accounts.globalNamePlaceholder);
    expect(intl).not.toMatch(VN_ONLY);
    const vn = render(<AddSubAccountDialog accounts={vnChart} onClose={() => undefined} />);
    expect(vn).toContain('placeholder="1121.VCB"');
    expect(vn).toContain(en.accounts.namePlaceholder);
  });
});

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      out.push(path);
    }
  }
  return out.sort();
}

function makeWorkingCapitalFixture(regime: FinanceWorkingCapitalOut['regime']): FinanceWorkingCapitalOut {
  return {
    period: '2026-11',
    from: '2026-11-01',
    to: '2026-11-30',
    flowTo: '2026-11-25',
    asOf: '2026-11-25',
    legalEntityId: '0190a000-0000-7000-8000-000000000001',
    regime,
    arAging: {
      buckets: {
        not_due: '12000',
        overdue_1_30: '3000',
        overdue_31_60: '2000',
        overdue_61_90: '1500',
        overdue_over_90: '1500',
      },
      bucketSharesPct: {
        not_due: '60.0',
        overdue_1_30: '15.0',
        overdue_31_60: '10.0',
        overdue_61_90: '7.5',
        overdue_over_90: '7.5',
      },
      undated: '500',
      advances: '1000',
      datedTotal: '20000',
      totalOpen: '20500',
      overdueTotal: '8000',
      overdueOver30Total: '5000',
      overdueSharePct: '39.0',
      overdueOver30SharePct: '24.4',
      openPartyCount: 4,
      overduePartyCount: 2,
      estimatedDueDates: false,
      truncated: false,
    },
    apAging: {
      buckets: {
        not_due: '9000',
        overdue_1_30: '1000',
        overdue_31_60: '0',
        overdue_61_90: '0',
        overdue_over_90: '0',
      },
      bucketSharesPct: {
        not_due: '90.0',
        overdue_1_30: '10.0',
        overdue_31_60: '0.0',
        overdue_61_90: '0.0',
        overdue_over_90: '0.0',
      },
      undated: '0',
      advances: '500',
      datedTotal: '10000',
      totalOpen: '10000',
      overdueTotal: '1000',
      overdueOver30Total: '0',
      overdueSharePct: '10.0',
      overdueOver30SharePct: '0.0',
      openPartyCount: 3,
      overduePartyCount: 1,
      estimatedDueDates: false,
      truncated: false,
    },
    ratios: {
      periodDays: 25,
      closingAr: '20500',
      closingAp: '10000',
      closingInventory: '3800',
      netArMinusAp: '10500',
      periodRevenue: '15000',
      periodCogs: '9500',
      periodPurchases: '11000',
      dpoDenominator: '9500',
      dpoDenominatorSource: 'cogs',
      dsoDays: '34.2',
      dpoDays: '26.3',
      dioDays: '10.0',
      netWorkingCapitalGapDays: '7.9',
      cashConversionCycleDays: '17.9',
      cccIncludesInventory: true,
    },
    concentration: {
      customerAr: {
        totalAmount: '20500',
        partyCount: 4,
        topParties: [
          {
            partyId: '0190a000-0000-7000-8000-000000000101',
            partyName: 'Northwind Trading LLC',
            amount: '11275',
            sharePct: '55.0',
            highSingleParty: true,
          },
        ],
        top1SharePct: '55.0',
        top3SharePct: '80.0',
        highSingleParty: true,
        highTop3: true,
        highConcentration: true,
        flagReason: 'both',
      },
      customerRevenue: {
        totalAmount: '15000',
        partyCount: 4,
        topParties: [],
        top1SharePct: '40.0',
        top3SharePct: '70.0',
        highSingleParty: false,
        highTop3: false,
        highConcentration: false,
        flagReason: 'none',
      },
      supplierAp: {
        totalAmount: '10000',
        partyCount: 3,
        topParties: [
          {
            partyId: '0190a000-0000-7000-8000-000000000201',
            partyName: 'Contoso Logistics',
            amount: '3500',
            sharePct: '35.0',
            highSingleParty: false,
          },
        ],
        top1SharePct: '35.0',
        top3SharePct: '65.0',
        highSingleParty: false,
        highTop3: false,
        highConcentration: false,
        flagReason: 'none',
      },
      anyHighConcentration: true,
    },
    watchlist: [
      {
        partyId: '0190a000-0000-7000-8000-000000000101',
        partyName: 'Northwind Trading LLC',
        totalOpenAr: '11275',
        overdueTotal: '6000',
        overdueOver30Total: '4500',
        maxDaysOverdue: 45,
        overdueRatioPct: '53.2',
        periodRevenue: '6000',
        periodCogs: '5700',
        grossProfit: '300',
        grossMarginPct: '5.0',
        marginStatus: 'thin',
        hasMarginPressure: true,
        riskLevel: 'critical',
        reasons: ['overdue_over_30d', 'high_overdue_ratio', 'thin_margin'],
      },
    ],
    watchlistSummary: {
      totalCount: 1,
      returnedCount: 1,
      truncated: false,
      totalOverdueVnd: '6000',
      marginPressureCount: 1,
      criticalCount: 1,
    },
    topSlowPayingCustomers: [
      {
        partyId: '0190a000-0000-7000-8000-000000000101',
        partyName: 'Northwind Trading LLC',
        totalOpenAr: '11275',
        overdueTotal: '6000',
        overdueSharePct: '53.22',
        maxDaysOverdue: 45,
        overdueInvoiceCount: 1,
      },
    ],
    topUpcomingSupplierPayables: [
      {
        partyId: '0190a000-0000-7000-8000-000000000201',
        partyName: 'Contoso Logistics',
        totalOpenAp: '3500',
        dueSoonAmount: '3500',
        overdueAmount: '0',
        earliestDueDate: '2026-12-05',
        daysUntilDue: 10,
        openInvoiceCount: 1,
        dueDateEstimated: false,
      },
    ],
    truncated: false,
  };
}

describe('Working Capital Workbench by localization pack & regime (#12108)', () => {
  it.each([
    ['us_gaap', 'US GAAP', 'en'],
    ['us_gaap', 'US GAAP', 'vi'],
    ['ifrs_sme', 'IFRS for SMEs', 'en'],
    ['uk_gaap', 'UK GAAP', 'en'],
  ] as const)(
    'shows neutral AR/AP copy for %s (%s badge, locale %s) with zero VN 131/331/TT133 tokens',
    (regime, expectedBadge, locale) => {
      state.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'global' });
      state.qc.setQueryData(['financeWorkingCapital', 'workbench', {}], makeWorkingCapitalFixture(regime));
      const html = render(
        <WorkingCapitalWorkbench slug="acme" ready isGlobalPack activeRegime={regime} />,
        locale,
        'USD',
      );
      const msgs = (locale === 'en' ? en : viMessages).financeOverview.workingCapital;
      expect(html).toContain(`data-testid="working-capital-regime-badge"`);
      expect(html).toContain(expectedBadge);
      expect(html).toContain(msgs.intl.subtitle);
      expect(html).toContain(msgs.intl.kpi.openAr);
      expect(html).toContain(msgs.intl.kpi.openAp);
      expect(html).toContain(msgs.intl.aging.sectionTitle);
      expect(html).toContain(msgs.intl.aging.arTitle);
      expect(html).toContain(msgs.intl.aging.apTitle);
      expect(html).toContain(msgs.intl.concentration.customerArTitle);
      expect(html).toContain(msgs.intl.concentration.supplierApTitle);
      expect(html).toContain(msgs.intl.watchlist.colAmounts);
      expect(html).not.toMatch(VN_ONLY_WC);
    },
  );

  it('never leaks TT133 badge or 131/331 tokens to a Global org even before switching books regime or in empty state', () => {
    state.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'global' });
    state.qc.setQueryData(['financeWorkingCapital', 'workbench', {}], makeWorkingCapitalFixture('tt133'));
    const html = render(<WorkingCapitalWorkbench slug="acme" ready isGlobalPack />, 'en', 'USD');
    expect(html).not.toContain('data-testid="working-capital-regime-badge"');
    expect(html).not.toMatch(VN_ONLY_WC);

    const baseUs = makeWorkingCapitalFixture('us_gaap');
    const emptyData: FinanceWorkingCapitalOut = {
      ...baseUs,
      arAging: { ...baseUs.arAging, totalOpen: '0', advances: '0', datedTotal: '0', overdueTotal: '0' },
      apAging: { ...baseUs.apAging, totalOpen: '0', advances: '0', datedTotal: '0', overdueTotal: '0' },
      ratios: { ...baseUs.ratios, closingInventory: '0', dioDays: null, cashConversionCycleDays: null, cccIncludesInventory: false },
    };
    state.qc.setQueryData(['financeWorkingCapital', 'workbench', {}], emptyData);
    const emptyHtml = render(<WorkingCapitalWorkbench slug="acme" ready isGlobalPack activeRegime="us_gaap" />, 'en', 'USD');
    expect(emptyHtml).toContain(en.financeOverview.workingCapital.intl.emptyHint);
    expect(emptyHtml).toContain('US GAAP');
    expect(emptyHtml).not.toMatch(VN_ONLY_WC);
  });

  it('preserves Vietnam TT133 copy and ignores a stale Global org cache during an org switch', () => {
    state.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'vn' });
    state.qc.setQueryData(['financeWorkingCapital', 'workbench', {}], makeWorkingCapitalFixture('tt133'));
    const vnHtml = render(<WorkingCapitalWorkbench slug="acme" ready />, 'en', 'VND');
    expect(vnHtml).toContain('TT133');
    expect(vnHtml).toContain(en.financeOverview.workingCapital.kpi.openAr);
    expect(vnHtml).toContain(en.financeOverview.workingCapital.kpi.openAp);

    // Org switch: cached org belongs to 'other' (Global), current route is 'acme' (VN TT133).
    state.qc.setQueryData(['org', 'get'], { slug: 'other', role: 'owner', localizationPack: 'global' });
    const switchedHtml = render(<WorkingCapitalWorkbench slug="acme" ready />, 'en', 'VND');
    expect(switchedHtml).toContain('TT133');
    expect(switchedHtml).toContain(en.financeOverview.workingCapital.kpi.openAr);
    expect(switchedHtml).not.toContain(en.financeOverview.workingCapital.intl.subtitle);
  });

  it('builds neutral Working Capital CSV labels for Global orgs and preserves 131/331 labels for VN orgs', () => {
    const wcEn = en.financeOverview.workingCapital;
    const lookup = (path: string): string => {
      const parts = path.split('.');
      let cur: unknown = wcEn;
      for (const p of parts) cur = (cur as Record<string, unknown>)[p];
      return String(cur);
    };
    const fakeT = ((key: string) => lookup(key)) as unknown as Parameters<typeof buildWorkingCapitalAgingCsvLabels>[0];
    const fixture = makeWorkingCapitalFixture('us_gaap');
    const globalAgingCsv = buildWorkingCapitalAgingCsv(
      { ...fixture, arAging: { ...fixture.arAging, truncated: true }, apAging: { ...fixture.apAging, truncated: true } },
      'USD',
      buildWorkingCapitalAgingCsvLabels(fakeT, true),
    );
    expect(globalAgingCsv).toContain('AR amount,AR share (%),AP amount,AP share (%)');
    expect(globalAgingCsv).not.toMatch(VN_ONLY_WC);

    const globalWatchlistCsv = buildCreditWatchlistCsv(
      { ...fixture, arAging: { ...fixture.arAging, truncated: true } },
      'USD',
      buildCreditWatchlistCsvLabels(fakeT, true),
    );
    expect(globalWatchlistCsv).not.toMatch(VN_ONLY_WC);

    const vnAgingCsv = buildWorkingCapitalAgingCsv(
      fixture,
      'VND',
      buildWorkingCapitalAgingCsvLabels(fakeT, false),
    );
    expect(vnAgingCsv).toContain('AR (131) amount');
    expect(vnAgingCsv).toContain('AP (331) amount');
  });

  it('keeps workingCapital.intl vi and en keys in 100% parity with zero em/en dashes', () => {
    expect(collectKeyPaths(viMessages.financeOverview.workingCapital.intl as unknown as Record<string, unknown>)).toEqual(
      collectKeyPaths(en.financeOverview.workingCapital.intl as unknown as Record<string, unknown>),
    );
    const values = JSON.stringify([en.financeOverview.workingCapital.intl, viMessages.financeOverview.workingCapital.intl]);
    expect(values).not.toMatch(/[\u2013\u2014]/);
  });
});

function makeReminderCustomer(overrides: Partial<PaymentReminderCustomer> = {}): PaymentReminderCustomer {
  return {
    partyId: '0195a1b2-c3d4-7000-8000-000000000001',
    name: 'Northwind Trading LLC',
    email: 'ap@northwind.example',
    invoiceCount: 2,
    daysOverdue: 14,
    level: 1,
    stage: 'overdue',
    lang: 'en',
    total: '2450.00',
    foreignTotals: [],
    hasForeignCurrency: false,
    allForeignAmounts: false,
    other: '0',
    lastReminder: { at: '2026-12-01', level: 1, channel: 'zalo_oa' },
    zaloAvailable: true,
    ...overrides,
  };
}

function makeReminderDraft(overrides: Partial<PaymentReminderDraft> = {}): PaymentReminderDraft {
  return {
    partyId: '0195a1b2-c3d4-7000-8000-000000000001',
    name: 'Northwind Trading LLC',
    email: 'ap@northwind.example',
    currency: 'USD',
    org: 'Acme Global Inc.',
    termsDays: 30,
    orgTermsDays: 30,
    ownTermsDays: null,
    invoiceKey: 'b'.repeat(64),
    level: 1,
    stage: 'overdue',
    lang: 'en',
    defaultChannel: 'zalo_oa',
    zaloAvailable: true,
    invoices: [
      {
        id: '0195a1b2-c3d4-7000-8000-000000000011',
        series: '',
        number: 'INV-2026-0042',
        date: '2026-11-01',
        dueDate: '2026-12-01',
        daysOverdue: 14,
        amountDue: '2450.00',
        currency: 'USD',
        foreignTotal: null,
        foreignAmountDue: null,
      },
    ],
    total: '2450.00',
    foreignTotals: [],
    hasForeignCurrency: false,
    allForeignAmounts: false,
    other: '0',
    lastReminder: { at: '2026-12-01', level: 1, channel: 'zalo_oa' },
    words: {
      subject: 'Payment reminder: Invoice INV-2026-0042',
      greeting: 'Dear Northwind Trading LLC,',
      lead: 'This is a friendly reminder regarding your open balance.',
      closing: 'Thank you.',
    },
    payTo: [
      {
        id: '0195a1b2-c3d4-7000-8000-000000000021',
        bank: 'Chase Business Checking',
        number: '440012349876',
        holder: 'Acme Global Inc.',
        qr: '00020101021238540010A00000072701240006970001011001234567890208QRIBFTTA5303704540715000005802VN62140810LNABCD2345630434AA',
      },
    ],
    memo: 'LNGLOBAL2345',
    ...overrides,
  };
}

describe('Payment Reminders by localization pack (#12108)', () => {
  it('forces Email-only defaults and CSV channel labels for Global orgs while preserving VN Zalo OA', () => {
    const draft = makeReminderDraft();
    expect(resolveEffectiveChannel(draft, 'zalo_oa', true)).toBe('email');
    expect(resolveEffectiveChannel(draft, undefined, true)).toBe('email');
    expect(resolveEffectiveChannel(draft, 'zalo_oa', false)).toBe('zalo_oa');

    const cust = makeReminderCustomer();
    expect(resolveCustomerDefaultChannel(cust, 'zalo_oa', true)).toBe('email');
    expect(resolveCustomerDefaultChannel({ email: null, zaloAvailable: true }, 'zalo_oa', true)).toBe('none');
    expect(resolveCustomerDefaultChannel(cust, 'zalo_oa', false)).toBe('zalo_oa');

    const csv = buildPaymentRemindersCsv({
      customers: [cust],
      currency: 'USD',
      today: '2026-12-23',
      defaultChannel: 'zalo_oa',
      isGlobal: true,
      headers: en.paymentReminders.exportCsv.headers,
      labels: {
        stages: {
          pre_due_3d: en.paymentReminders.stages.pre_due_3d,
          due: en.paymentReminders.stages.due,
          overdue: en.paymentReminders.stages.overdue,
        },
        buckets: {
          '1_30d': en.paymentReminders.aging.buckets['1_30d'],
          '31_60d': en.paymentReminders.aging.buckets['31_60d'],
          '61_90d': en.paymentReminders.aging.buckets['61_90d'],
          over_90d: en.paymentReminders.aging.buckets.over_90d,
        },
        channels: en.paymentReminders.exportCsv.channels,
        statuses: en.paymentReminders.exportCsv.statuses,
      },
    });
    expect(csv).toContain(',USD,Email,');
    expect(csv).not.toMatch(VN_ONLY_REMINDERS);
  });

  it.each(['en', 'vi'] as const)(
    'hides Zalo OA channel switcher & badges and VietQR copy on PaymentRemindersPage for Global org (%s)',
    (locale) => {
      state.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'global' });
      state.qc.setQueryData(['paymentReminders', 'settings', 'get'], {
        termsDays: 30,
        weeklyItem: true,
        preDueDays: 3,
        enablePreDue: true,
        enableDueDay: true,
        defaultChannel: 'zalo_oa',
      } satisfies CollectionSetting);
      state.qc.setQueryData(['paymentReminders', 'list', { legalEntityId: undefined }], {
        currency: 'USD',
        termsDays: 30,
        defaultChannel: 'zalo_oa',
        customers: [makeReminderCustomer()],
        paused: [],
        more: false,
      });

      const html = render(<PaymentRemindersPage />, locale, 'USD');
      const msgs = (locale === 'en' ? en : viMessages).paymentReminders;
      expect(html).toContain(msgs.infoBody);
      expect(html).toContain('data-testid="reminder-settings-email-only"');
      expect(html).not.toContain('data-testid="reminder-settings-channel"');
      expect(html).not.toContain('data-testid="reminder-channel-filter"');
      expect(html).not.toMatch(VN_ONLY_REMINDERS);
    },
  );

  it('preserves Vietnam Zalo OA switcher & VietQR copy for VN org and during org switch', () => {
    const seedList = () => {
      state.qc.setQueryData(['paymentReminders', 'settings', 'get'], {
        termsDays: 30,
        weeklyItem: true,
        preDueDays: 3,
        enablePreDue: true,
        enableDueDay: true,
        defaultChannel: 'email',
      } satisfies CollectionSetting);
      state.qc.setQueryData(['paymentReminders', 'list', { legalEntityId: undefined }], {
        currency: 'VND',
        termsDays: 30,
        defaultChannel: 'email',
        customers: [makeReminderCustomer()],
        paused: [],
        more: false,
      });
    };

    state.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'vn' });
    seedList();
    const vnHtml = render(<PaymentRemindersPage />, 'en', 'VND');
    expect(vnHtml).toContain(en.paymentReminders.infoBody);
    expect(vnHtml).toContain('data-testid="reminder-settings-channel"');
    expect(vnHtml).toContain('data-testid="reminder-channel-filter"');
    expect(vnHtml).toContain('Zalo OA');

    // Org switch guard: stale Global org ('other') must not apply to route slug 'acme'.
    state.qc.setQueryData(['org', 'get'], { slug: 'other', role: 'owner', localizationPack: 'global' });
    const switchedHtml = render(<PaymentRemindersPage />, 'en', 'VND');
    expect(switchedHtml).toContain(en.paymentReminders.infoBody);
    expect(switchedHtml).toContain('data-testid="reminder-channel-filter"');
    expect(switchedHtml).not.toContain(en.paymentReminders.intl.subtitle);
  });

  it('shows plain bank-transfer instructions in book currency and hides VietQR/Zalo on Global DraftCard', () => {
    const globalDraft = makeReminderDraft();
    const globalHtml = render(
      <DraftCard
        draft={globalDraft}
        legalEntityId={undefined}
        edit={{}}
        approved
        outcome={undefined}
        busy={false}
        isGlobal
        onEdit={() => undefined}
        onApprove={() => undefined}
        onAsking={() => undefined}
        onRefresh={() => undefined}
        onResend={() => undefined}
      />,
      'en',
      'USD',
    );
    expect(globalHtml).toContain(en.paymentReminders.intl.transferTitle);
    expect(globalHtml).toContain('Chase Business Checking');
    expect(globalHtml).toContain('LNGLOBAL2345');
    expect(globalHtml).toContain('2,450.00');
    expect(globalHtml).not.toContain('data-testid="reminder-qr"');
    expect(globalHtml).not.toContain('data-testid="reminder-channel-toggle"');
    expect(globalHtml).not.toContain('data-testid="reminder-zalo-unavailable"');
    expect(globalHtml).not.toMatch(VN_ONLY_REMINDERS);

    // VN DraftCard retains VietQR preview and channel toggle.
    const vnHtml = render(
      <DraftCard
        draft={{ ...globalDraft, currency: 'VND' }}
        legalEntityId={undefined}
        edit={{}}
        approved
        outcome={undefined}
        busy={false}
        isGlobal={false}
        onEdit={() => undefined}
        onApprove={() => undefined}
        onAsking={() => undefined}
        onRefresh={() => undefined}
        onResend={() => undefined}
      />,
      'en',
      'VND',
    );
    expect(vnHtml).toContain(en.paymentReminders.vietqr.title);
    expect(vnHtml).toContain('data-testid="reminder-qr"');
    expect(vnHtml).toContain('data-testid="reminder-channel-toggle"');
    expect(vnHtml).toContain('Zalo OA');
  });

  it('shows Email-only read-only settings for Global org viewer and keeps paymentReminders.intl parity', () => {
    state.qc.setQueryData(['paymentReminders', 'settings', 'get'], {
      termsDays: 30,
      weeklyItem: true,
      preDueDays: 3,
      enablePreDue: true,
      enableDueDay: true,
      defaultChannel: 'zalo_oa',
    } satisfies CollectionSetting);
    const readOnlyGlobal = render(<SettingsCard canManage={false} isGlobal />, 'en', 'USD');
    expect(readOnlyGlobal).toContain('default channel: Email');
    expect(readOnlyGlobal).not.toMatch(VN_ONLY_REMINDERS);

    expect(collectKeyPaths(viMessages.paymentReminders.intl as unknown as Record<string, unknown>)).toEqual(
      collectKeyPaths(en.paymentReminders.intl as unknown as Record<string, unknown>),
    );
    const values = JSON.stringify([en.paymentReminders.intl, viMessages.paymentReminders.intl]);
    expect(values).not.toMatch(/[\u2013\u2014]/);
  });
});
