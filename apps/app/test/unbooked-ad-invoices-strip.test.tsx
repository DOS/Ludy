// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdAccountView, AdInvoiceView, Party } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { filterAdAccountsByLegalEntity, parseAdInvoiceRate } from '../src/lib/ad-invoice-posting.ts';

const testState = {
  modules: [] as string[],
  entity: { ready: true, legalEntityId: '00000000-0000-4000-8000-0000000000e1' as string | undefined, entities: [] },
};

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => Promise.resolve(undefined),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(undefined) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedModules: () => testState.modules,
  useModulesVersion: () => 1,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => testState.entity,
}));

const { UnbookedAdInvoicesStrip } = await import('../src/components/unbooked-ad-invoices-strip.tsx');
const { AdsPlatformInvoices } = await import('../src/components/ads-platform-invoices.tsx');

const ENTITY_A = '00000000-0000-4000-8000-0000000000e1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000e2';

const makeAccount = (over: Partial<AdAccountView> = {}): AdAccountView => ({
  id: '00000000-0000-4000-8000-0000000000a1',
  connectionId: '00000000-0000-4000-8000-0000000000c1',
  connectionStatus: 'active',
  pausedSince: null,
  pausedReason: null,
  connectionExpiresAt: null,
  writeEnabled: false,
  writeConnectionStatus: null,
  canRunAds: false,
  extraScopes: [],
  provider: 'google_ads',
  name: 'Google Ads Entity A',
  currency: 'USD',
  timeZone: 'Asia/Ho_Chi_Minh',
  legalEntityId: ENTITY_A,
  expenseAccountCode: '6421',
  resultKind: null,
  resultKinds: [],
  backfillFrom: '2026-01-01',
  settledThrough: null,
  syncedThrough: null,
  lastRunAt: null,
  lastErrorKind: null,
  nextRunAt: null,
  ...over,
});

const makeInvoice = (over: Partial<AdInvoiceView> = {}): AdInvoiceView => ({
  id: '00000000-0000-4000-8000-0000000000i1',
  adAccountId: '00000000-0000-4000-8000-0000000000a1',
  month: '2026-10',
  externalInvoiceId: 'INV-2026-10',
  issueDate: '2026-10-31',
  dueDate: null,
  amount: '100.50',
  currency: 'USD',
  invoiceType: 'invoice',
  pdfUrl: null,
  fileId: null,
  fetchedAt: '2026-11-01T00:00:00Z',
  ...over,
});

const makeParty = (over: Partial<Party> = {}): Party => ({
  id: '00000000-0000-4000-8000-0000000000p1',
  name: 'Google Asia Pacific Pte. Ltd.',
  taxCode: '0123456789',
  address: null,
  email: null,
  phone: null,
  version: 1,
  documentCount: 0,
  defaultAccount: null,
  duplicates: [],
  ...over,
});

describe('ad-invoice-posting helpers (#9564)', () => {
  it('parses Vietnamese and English FX rates as exact decimal strings without 1000x loss', () => {
    expect(parseAdInvoiceRate('25.400')).toBe('25400');
    expect(parseAdInvoiceRate('25,400')).toBe('25400');
    expect(parseAdInvoiceRate('25,400.5')).toBe('25400.5');
    expect(parseAdInvoiceRate('25.400,5')).toBe('25400.5');
    expect(parseAdInvoiceRate('25400')).toBe('25400');
    expect(parseAdInvoiceRate('0.500')).toBe('0.5');
  });

  it('rejects empty, zero, negative, and ambiguous FX rate strings', () => {
    for (const bad of ['', '   ', '0', '0.000', '-25.400', '25.400,50.1', '1.25,000', 'abc']) {
      expect(parseAdInvoiceRate(bad), bad).toBeNull();
    }
  });

  it('filters ad accounts strictly by chosen legalEntityId', () => {
    const accA = makeAccount({ id: 'a1', legalEntityId: ENTITY_A });
    const accB = makeAccount({ id: 'a2', legalEntityId: ENTITY_B });
    expect(filterAdAccountsByLegalEntity([accA, accB], ENTITY_A)).toEqual([accA]);
    expect(filterAdAccountsByLegalEntity([accA, accB], ENTITY_B)).toEqual([accB]);
    expect(filterAdAccountsByLegalEntity([accA, accB], undefined)).toEqual([]);
  });
});

describe('UnbookedAdInvoicesStrip (#9564)', () => {
  beforeEach(() => {
    testState.modules = [];
    testState.entity = { ready: true, legalEntityId: ENTITY_A, entities: [] };
  });

  it('renders nothing when Finance app is not installed', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <UnbookedAdInvoicesStrip slug="acme" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toBe('');
  });

  it('scopes unbooked invoices to the active legal entity and renders supplier picker before voucher creation', () => {
    testState.modules = ['finance', 'ads'];
    testState.entity = { ready: true, legalEntityId: ENTITY_A, entities: [] };

    const accA = makeAccount({ id: '00000000-0000-4000-8000-0000000000a1', name: 'Google Entity A', legalEntityId: ENTITY_A });
    const accB = makeAccount({ id: '00000000-0000-4000-8000-0000000000a2', name: 'Meta Entity B', legalEntityId: ENTITY_B });
    const invA = makeInvoice({ id: '00000000-0000-4000-8000-0000000000i1', adAccountId: accA.id, amount: '100.50', currency: 'USD' });
    const invB = makeInvoice({ id: '00000000-0000-4000-8000-0000000000i2', adAccountId: accB.id, amount: '5000000', currency: 'VND' });
    const supplier = makeParty();

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['org', 'get'], { role: 'owner' });
    qc.setQueryData(['ads', 'accounts'], [accA, accB]);
    qc.setQueryData(['ads', 'invoices', { adAccountId: accA.id }], [invA]);
    qc.setQueryData(['ads', 'invoices', { adAccountId: accB.id }], [invB]);
    qc.setQueryData(['adInvoicePosting', 'postingStatus', { adInvoiceIds: [invA.id] }], {
      [invA.id]: { status: 'unposted' },
    });
    qc.setQueryData(['parties', 'list', { all: true }], [supplier]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <UnbookedAdInvoicesStrip slug="acme" />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('Google Entity A');
    expect(html).not.toContain('Meta Entity B');
    expect(html).toContain(`data-testid="ad-invoice-supplier-${invA.id}"`);
    expect(html).toContain('Google Asia Pacific Pte. Ltd. (0123456789)');
    expect(html).toContain(`data-testid="ad-invoice-rate-${invA.id}"`);
    expect(html).toContain('disabled=""');
    // Mobile UX (#9671): responsive widths without wrapper h-8 mismatch or text-xs iOS auto-zoom on Input.
    expect(html).toContain('w-full sm:w-56');
    expect(html).toContain('w-full sm:w-32');
    expect(html).not.toContain('w-56 h-8');
    expect(html).not.toContain('w-32 h-8');
  });
});

describe('AdsPlatformInvoices (#9564)', () => {
  beforeEach(() => {
    testState.modules = [];
  });

  it('hides posting status badge when Finance module is not installed', () => {
    testState.modules = ['ads'];
    const acc = makeAccount();
    const inv = makeInvoice();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['ads', 'invoices', { adAccountId: acc.id, fromMonth: '2026-10', toMonth: '2026-10' }], [inv]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AdsPlatformInvoices account={acc} rows={[{ month: '2026-10', spend: '100.50' }]} />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('INV-2026-10');
    expect(html).not.toContain('Chưa hạch toán');
  });

  it('distinguishes loading state from unposted badge when Finance is installed', () => {
    testState.modules = ['ads', 'finance'];
    const acc = makeAccount();
    const inv = makeInvoice();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['ads', 'invoices', { adAccountId: acc.id, fromMonth: '2026-10', toMonth: '2026-10' }], [inv]);

    const loadingHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AdsPlatformInvoices account={acc} rows={[{ month: '2026-10', spend: '100.50' }]} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(loadingHtml).toContain('INV-2026-10');
    expect(loadingHtml).not.toContain('Chưa hạch toán');

    qc.setQueryData(['adInvoicePosting', 'postingStatus', { adInvoiceIds: [inv.id] }], {
      [inv.id]: { status: 'unposted' },
    });
    const loadedHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AdsPlatformInvoices account={acc} rows={[{ month: '2026-10', spend: '100.50' }]} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(loadedHtml).toContain('Chưa hạch toán');
  });
});
