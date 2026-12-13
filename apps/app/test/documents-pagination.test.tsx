// SPDX-License-Identifier: AGPL-3.0-only
// Verifies cursor-paginated /documents UI truncation notice, >= 44px Load more button, multi-page flattening, and error preservation (#8504).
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
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => ({}),
    useRouter: () => ({ history: { push: vi.fn() } }),
  };
});

vi.mock('../src/lib/api.ts', () => ({
  client: new Proxy({}, { get: () => makeOrpcNode([]) }),
  orpc: makeOrpcNode([]),
  queryClient: { invalidateQueries: () => Promise.resolve() },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  fetchFile: vi.fn(),
  getCurrentOrg: () => testState.slug,
  isStepUpRequired: () => false,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['finance'],
  useModulesVersion: () => 1,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: testState.legalEntityId, ready: true }),
}));

const { DocumentsPage } = await import('../src/routes/documents.tsx');

function makeDoc(id: string, number: string, partyName: string) {
  return {
    id,
    direction: 'purchase' as const,
    partyId: '00000000-0000-4000-8000-000000000109',
    series: '1C26TAA',
    number,
    partyName,
    issueDate: '2026-11-20',
    dueDate: null,
    subtotal: '1000000',
    vatAmount: '100000',
    total: '1100000',
    sourceFileId: null,
    journalEntryId: null,
    voided: null,
    replacesDocumentId: null,
    foreign: null,
    corrects: null,
    correctedBy: [],
  };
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
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DocumentsPage cursor pagination and truncation UI (#8504)', () => {
  it('shows localized truncation notice and >= 44px Load more button when truncated is true (vi & en)', () => {
    const doc1 = makeDoc('00000000-0000-4000-8000-000000000201', '000201', 'Cong ty An Phat');
    const doc2 = makeDoc('00000000-0000-4000-8000-000000000202', '000202', 'Cong ty Binh Minh');

    testState.qc.setQueryData(['documents', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [{ items: [doc1, doc2], truncated: true, nextCursor: doc2.id }],
      pageParams: [undefined],
    });

    const viHtml = renderScreen(<DocumentsPage />, 'vi');
    expect(viHtml).toContain('data-testid="documents-truncated-notice"');
    expect(viHtml).toContain('role="status"');
    expect(viHtml).toContain('Đang hiển thị 2 chứng từ mới nhất; vẫn còn chứng từ cũ hơn.');
    expect(viHtml).toContain('data-testid="documents-load-more"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Tải thêm');

    const enHtml = renderScreen(<DocumentsPage />, 'en');
    expect(enHtml).toContain('Showing the 2 newest documents; older documents are available.');
    expect(enHtml).toContain('Load more');
  });

  it('hides truncation notice and Load more button when truncated is false', () => {
    const doc1 = makeDoc('00000000-0000-4000-8000-000000000301', '000301', 'Cong ty Hoa Sen');

    testState.qc.setQueryData(['documents', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [{ items: [doc1], truncated: false, nextCursor: null }],
      pageParams: [undefined],
    });

    const html = renderScreen(<DocumentsPage />, 'vi');
    expect(html).toContain('1C26TAA-000301');
    expect(html).not.toContain('data-testid="documents-truncated-notice"');
    expect(html).not.toContain('data-testid="documents-load-more"');
  });

  it('flattens multiple pages and deduplicates repeated document ids cleanly', () => {
    const doc1 = makeDoc('00000000-0000-4000-8000-000000000401', '000401', 'Cong ty A');
    const doc2 = makeDoc('00000000-0000-4000-8000-000000000402', '000402', 'Cong ty B');
    const doc3 = makeDoc('00000000-0000-4000-8000-000000000403', '000403', 'Cong ty C');

    testState.qc.setQueryData(['documents', 'listPage', { legalEntityId: 'entity-1' }], {
      pages: [
        { items: [doc1, doc2], truncated: true, nextCursor: doc2.id },
        { items: [doc2, doc3], truncated: false, nextCursor: null },
      ],
      pageParams: [undefined, doc2.id],
    });

    const html = renderScreen(<DocumentsPage />, 'vi');
    expect(html.match(/data-testid="document-row"/g)).toHaveLength(3);
    expect(html).toContain('1C26TAA-000401');
    expect(html).toContain('1C26TAA-000402');
    expect(html).toContain('1C26TAA-000403');
    expect(html).not.toContain('data-testid="documents-truncated-notice"');
  });

  it('keeps loaded rows visible when a subsequent page fetch fails and resets cache key on entity change', () => {
    const doc1 = makeDoc('00000000-0000-4000-8000-000000000501', '000501', 'Cong ty D');
    const doc2 = makeDoc('00000000-0000-4000-8000-000000000502', '000502', 'Cong ty E');

    const key1 = ['documents', 'listPage', { legalEntityId: 'entity-1' }];
    testState.qc.setQueryData(key1, {
      pages: [{ items: [doc1], truncated: true, nextCursor: doc1.id }],
      pageParams: [undefined],
    });
    const query1 = testState.qc.getQueryCache().find({ queryKey: key1 });
    query1?.setState({ status: 'error', error: new Error('network timeout'), fetchFailureCount: 1 });

    const errorHtml = renderScreen(<DocumentsPage />, 'vi');
    expect(errorHtml).toContain('1C26TAA-000501');
    expect(errorHtml).toContain('data-testid="documents-load-more-error"');
    expect(errorHtml).toContain('network timeout');

    // Switching legal entity reads a separate infinite query key starting cleanly from page 1.
    testState.legalEntityId = 'entity-2';
    testState.qc.setQueryData(['documents', 'listPage', { legalEntityId: 'entity-2' }], {
      pages: [{ items: [doc2], truncated: false, nextCursor: null }],
      pageParams: [undefined],
    });
    const entity2Html = renderScreen(<DocumentsPage />, 'vi');
    expect(entity2Html).toContain('1C26TAA-000502');
    expect(entity2Html).not.toContain('1C26TAA-000501');
    expect(entity2Html).not.toContain('data-testid="documents-truncated-notice"');
  });
});
