// SPDX-License-Identifier: AGPL-3.0-only
// Verifies keyset-paginated /sales-invoices UI truncation notice, >= 44px Load more button, multi-page flattening, and error preservation (#8507).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const testState = {
  qc: null as unknown as QueryClient,
  slug: 'acme',
  legalEntityId: 'entity-1' as string | undefined,
};

function makeOrpcNode(path: string[]): unknown {
  return new Proxy(() => undefined, {
    get(_target, prop) {
      if (prop === 'key') return () => path;
      if (prop === 'queryOptions') {
        return (opts?: { input?: unknown }) => ({
          queryKey: opts?.input === undefined ? path : [...path, opts.input],
          queryFn: () => Promise.reject(new Error(`unseeded:${path.join('.')}`)),
        });
      }
      if (prop === 'infiniteOptions') {
        return (opts?: {
          input?: (pageParam: unknown) => unknown;
          initialPageParam?: unknown;
          getNextPageParam?: (lastPage: unknown) => unknown;
        }) => {
          const initialInput = opts?.input ? opts.input(opts.initialPageParam) : undefined;
          return {
            queryKey: initialInput === undefined ? path : [...path, initialInput],
            initialPageParam: opts?.initialPageParam,
            getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
            queryFn: () => Promise.reject(new Error(`unseeded:${path.join('.')}`)),
          };
        };
      }
      if (typeof prop === 'string') return makeOrpcNode([...path, prop]);
      return undefined;
    },
  });
}

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  const { createElement } = await import('react');
  return {
    ...actual,
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; [k: string]: unknown }) =>
      createElement('a', { href: to, ...rest }, children),
    useParams: () => ({ slug: testState.slug }),
  };
});

vi.mock('../src/lib/api.ts', () => ({
  client: new Proxy({}, { get: () => makeOrpcNode([]) }),
  orpc: makeOrpcNode([]),
  queryClient: { invalidateQueries: () => Promise.resolve() },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  getCurrentOrg: () => testState.slug,
  isStepUpRequired: () => false,
  uploadAgreement: vi.fn(),
  ClientError: Error,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['finance'],
  useModulesVersion: () => 1,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: testState.legalEntityId, ready: true }),
}));

const { SalesInvoicesPage } = await import('../src/routes/sales-invoices.tsx');

function makeDraft(id: string, date: string, buyerName: string) {
  return {
    id,
    state: 'draft' as const,
    date,
    buyerName,
    buyerIdentity: null,
    total: '1100000',
    issueCount: 0,
    issuedNumber: null,
    issuedAt: null,
    eodTransmissionState: 'not_applicable' as const,
    eodTransmittedAt: null,
    errorCode: null,
    evidenceStored: false,
    updatedAt: '2026-11-22T00:00:00.000Z',
    buyerKind: 'business' as const,
    buyerHasTaxCode: true,
    seriesSymbol: '1C26TAA',
    seriesKind: 'standard_coded' as const,
    correction: null,
    correctedBy: null,
    replaced: false,
  };
}

function seedShellQueries() {
  testState.qc.setQueryData(['org', 'get'], { role: 'owner' });
  testState.qc.setQueryData(['einvoice', 'status'], { sandbox: false });
  testState.qc.setQueryData(['einvoice', 'series', 'list'], [
    { id: 'series-1', legalEntityId: 'entity-1', provider: 'sandbox', templateNo: '1', symbol: '1C26TAA', description: 'Main', isDefault: true },
  ]);
  testState.qc.setQueryData(['einvoice', 'providers'], []);
}

function renderScreen(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
          {node}
        </IntlProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prevLocale);
  }
}

beforeEach(() => {
  testState.qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testState.slug = 'acme';
  testState.legalEntityId = 'entity-1';
  seedShellQueries();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SalesInvoicesPage keyset pagination and truncation UI (#8507)', () => {
  it('shows localized truncation notice and >= 44px Load more button when truncated is true (vi & en)', () => {
    const d1 = makeDraft('00000000-0000-4000-8000-000000000201', '2026-11-22', 'Cong ty An Phat');
    const d2 = makeDraft('00000000-0000-4000-8000-000000000202', '2026-11-21', 'Cong ty Binh Minh');

    testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [{ items: [d1, d2], truncated: true, nextCursor: { invoiceDate: d2.date, id: d2.id } }],
      pageParams: [undefined],
    });

    const viHtml = renderScreen(<SalesInvoicesPage />, 'vi');
    expect(viHtml).toContain('data-testid="sales-invoices-truncated-notice"');
    expect(viHtml).toContain('<p role="status"');
    expect(viHtml).toContain('Đang hiển thị 2 hóa đơn mới nhất; vẫn còn hóa đơn cũ hơn.');
    expect(viHtml).toContain('data-testid="sales-invoices-load-more"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Tải thêm');

    const enHtml = renderScreen(<SalesInvoicesPage />, 'en');
    expect(enHtml).toContain('Showing the 2 newest invoices; older invoices are available.');
    expect(enHtml).toContain('Load more');
  });

  it('hides truncation notice and Load more button when truncated is false', () => {
    const d1 = makeDraft('00000000-0000-4000-8000-000000000301', '2026-11-22', 'Cong ty Hoa Sen');

    testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [{ items: [d1], truncated: false, nextCursor: null }],
      pageParams: [undefined],
    });

    const html = renderScreen(<SalesInvoicesPage />, 'vi');
    expect(html).toContain('Cong ty Hoa Sen');
    expect(html).not.toContain('data-testid="sales-invoices-truncated-notice"');
    expect(html).not.toContain('data-testid="sales-invoices-load-more"');
  });

  it('flattens and deduplicates drafts across loaded pages without losing rows', () => {
    const d1 = makeDraft('00000000-0000-4000-8000-000000000401', '2026-11-22', 'Cong ty Page 1 A');
    const d2 = makeDraft('00000000-0000-4000-8000-000000000402', '2026-11-21', 'Cong ty Page 1 B');
    const d3 = makeDraft('00000000-0000-4000-8000-000000000403', '2026-11-20', 'Cong ty Page 2 C');

    testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [
        { items: [d1, d2], truncated: true, nextCursor: { invoiceDate: d2.date, id: d2.id } },
        { items: [d2, d3], truncated: false, nextCursor: null },
      ],
      pageParams: [undefined, { invoiceDate: d2.date, id: d2.id }],
    });

    const html = renderScreen(<SalesInvoicesPage />, 'vi');
    expect(html).toContain('Cong ty Page 1 A');
    expect(html).toContain('Cong ty Page 1 B');
    expect(html).toContain('Cong ty Page 2 C');
    expect(html.split('Cong ty Page 1 B').length - 1).toBe(1);
    expect(html).not.toContain('data-testid="sales-invoices-truncated-notice"');
  });

  it('preserves already loaded drafts when a subsequent page fetch fails', () => {
    const d1 = makeDraft('00000000-0000-4000-8000-000000000501', '2026-11-22', 'Cong ty Giu Lai');
    const key = ['einvoice', 'drafts', 'listPage', { legalEntityId: 'entity-1' }];

    testState.qc.setQueryData(key, {
      pages: [{ items: [d1], truncated: true, nextCursor: { invoiceDate: d1.date, id: d1.id } }],
      pageParams: [undefined],
    });
    const query = testState.qc.getQueryCache().find({ queryKey: key });
    query?.setState({
      status: 'error',
      error: new Error('network timeout'),
      fetchFailureReason: new Error('network timeout'),
      errorUpdateCount: 1,
    });

    const html = renderScreen(<SalesInvoicesPage />, 'vi');
    expect(html).toContain('Cong ty Giu Lai');
    expect(html).toContain('data-testid="sales-invoices-load-more-error"');
    expect(html).toContain('network timeout');
  });
});
