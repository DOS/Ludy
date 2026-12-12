// SPDX-License-Identifier: AGPL-3.0-only
// Output VAT in the 'other' rate bucket (#8166): the banner is keyed on that VAT (not only taxable), lists each invoice with the way to fix it, links to the sales invoices, and says nothing when no invoice carries it.
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api.ts', () => ({ orpc: {}, client: {}, queryClient: {}, apiFetch: () => undefined, getCurrentOrg: () => null, errorMessage: String }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null }),
  useInfiniteQuery: () => ({ data: undefined }),
}));

const { OtherRateVat } = await import('../src/routes/vat.tsx');
const { otherRateVatInvoices } = await import('../src/lib/vat.ts');
const { catalog } = await import('../src/i18n/runtime.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');


const invoice = (id: string, otherRate: 'khac' | 'unreadable', vat = '120000') => ({
  id,
  issueDate: '2026-09-15',
  series: 'C26TAB',
  number: id,
  partyName: 'Công ty TNHH ABC',
  partyTaxCode: null,
  rates: [{ rate: 'other' as const, taxable: '0', vat }],
  warnings: ['rate_unknown' as const],
  otherRate,
});

async function render(invoices: ReturnType<typeof invoice>[], locale: 'vi' | 'en'): Promise<string> {
  const root = createRootRoute({
    component: () => (
      <I18nProvider>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <OtherRateVat invoices={invoices} slug="demo" />
        </IntlProvider>
      </I18nProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  // React marks the text nodes of a server render with comments; the assertions read the text.
  return renderToString(<RouterProvider router={router} />).replaceAll('<!-- -->', '');
}

describe('the output VAT of invoices with no placeable rate', () => {
  it('warns on the VAT, names each invoice, says how to fix an unreadable rate and links to the sales invoices', async () => {
    const html = await render([invoice('HD001', 'unreadable'), invoice('HD002', 'unreadable', '30000')], 'vi');
    expect(html).toContain('data-testid="vat-other-rate"');
    expect(html).toContain('C26TAB-HD001');
    expect(html).toContain('C26TAB-HD002');
    expect(html).toContain('2 hóa đơn');
    expect(html).toContain('hủy bút toán rồi ghi lại');
    expect(html).not.toContain('nhập tay');
    expect(html).toContain('href="/o/demo/sales-invoices"');
  });

  it('sends a KHAC rate to HTKK by hand, in either language', async () => {
    const vi = await render([invoice('HD003', 'khac')], 'vi');
    expect(vi).toContain('nhập tay');
    expect(vi).not.toContain('hủy bút toán rồi ghi lại');
    const en = await render([invoice('HD003', 'khac')], 'en');
    expect(en).toContain('enter those invoices by hand');
  });

  it('shows nothing when no invoice carries such VAT', async () => {
    expect(await render([], 'vi')).not.toContain('vat-other-rate');
  });
});

describe('which invoices block the XML', () => {
  const taxableOnly = { ...invoice('HD004', 'unreadable', '0'), rates: [{ rate: 'other' as const, taxable: '1000000', vat: '0' }] };
  it('keys on the VAT of the other bucket, in the main and the supplementary invoices, not on its taxable value', () => {
    const report = { output: { documents: [invoice('HD005', 'unreadable'), taxableOnly] }, supplementary: { documents: [invoice('HD006', 'khac')] } };
    expect(otherRateVatInvoices(report).map((d) => d.id)).toEqual(['HD005', 'HD006']);
  });
});
