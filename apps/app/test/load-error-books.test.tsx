// SPDX-License-Identifier: AGPL-3.0-only
// LoadError on the journal and VAT screens (#6237, after #6193): a failed read says so in the catalog's words and offers "Thử lại", not a bare error.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
  // The key is the path alone, whatever the input, so a test seeds a read by its name.
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        // The journal reads a page at a time (#8172): the same key, so a test seeds the read by its name.
        if (prop === 'infiniteOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), initialPageParam: undefined, getNextPageParam: () => undefined });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(undefined) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: client.current, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)), takeOrgLeftNotice: () => null, isStepUpRequired: () => false, apiFetch: () => undefined, getCurrentOrg: () => 'acme' };
});
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ to, children }: { to: string; children: unknown }) => <a href={to}>{children as never}</a>,
}));
// The journal asks whether notes are installed: no config is loaded here, so no app is installed.
vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), installedModules: () => [] }));
vi.mock('../src/components/entity-switcher.tsx', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useChosenEntity: () => ({ legalEntityId: undefined, ready: false }),
}));

const { JournalPage } = await import('../src/routes/journal.tsx');
const { VatPage } = await import('../src/routes/vat.tsx');

const MESSAGE = 'Không kết nối được máy chủ. Thử lại sau ít phút.';
const failed = (key: string[]) => {
  const query = client.current.getQueryCache().build(client.current, { queryKey: key, queryFn: () => Promise.reject(new Error(MESSAGE)) });
  query.setState({ ...query.state, status: 'error', fetchStatus: 'idle', error: new Error(MESSAGE), errorUpdateCount: 1 });
};
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

describe('a failed read on the books screens', () => {
  it('shows the worded error and the retry on the journal list', () => {
    failed(['journal', 'list']);
    const html = render(<JournalPage />);
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain(MESSAGE);
    expect(html).toContain('data-testid="load-error-retry"');
  });

  it('shows the worded error and the retry on the VAT report', () => {
    failed(['vat', 'period']);
    const html = render(<VatPage />);
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain(MESSAGE);
    expect(html).toContain('data-testid="load-error-retry"');
  });
});
