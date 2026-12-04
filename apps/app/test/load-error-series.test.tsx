// SPDX-License-Identifier: AGPL-3.0-only
// LoadError on the audit log (#6256, closing the series of #6193): a failed read says so in the catalog's words and offers "Thử lại".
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
vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), installedModules: () => [] }));

const { AuditPage } = await import('../src/routes/audit.tsx');

const MESSAGE = 'Không kết nối được máy chủ. Thử lại sau ít phút.';

describe('the audit log with a failed read', () => {
  it('shows the worded error and the retry, not an empty log', () => {
    client.current.setQueryData(['org', 'get'], { role: 'owner', slug: 'acme', name: 'Acme', members: [] });
    const query = client.current.getQueryCache().build(client.current, { queryKey: ['org', 'audit'], queryFn: () => Promise.reject(new Error(MESSAGE)) });
    query.setState({ ...query.state, status: 'error', fetchStatus: 'idle', error: new Error(MESSAGE), errorUpdateCount: 1 });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <AuditPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain(MESSAGE);
    expect(html).toContain('data-testid="load-error-retry"');
  });
});
