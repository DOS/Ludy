// SPDX-License-Identifier: AGPL-3.0-only
// Regime-aware UX parity Wave 3 (Refs #12108), slice 1: Recurring Sales Invoices and the Chart of Accounts. An org on the
// Global pack sees no Vietnam account codes, banks, invoice series or fixed VAT list; an org on the Vietnam pack keeps
// its screens as they were.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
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

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { RecurringLineTaxField, RecurringSalesInvoicesPage } = await import('../src/routes/recurring-sales-invoices.tsx');
const { AddSubAccountDialog, ChartOfAccountsCard } = await import('../src/routes/accounts.tsx');

const VN_ONLY = /TT133|TT99|1121|\b112\b|\bVCB\b|Vietcombank|e-invoice|GTGT|\bMST\b/;

function render(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>{node}</I18nProvider>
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
