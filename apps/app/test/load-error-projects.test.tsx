// SPDX-License-Identifier: AGPL-3.0-only
// LoadError on the Dự án list (#6222, after #6193): a failed list load says so in the catalog's words and offers "Thử lại", not a bare error.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts?: { input?: unknown }) => ({ queryKey: opts && 'input' in opts ? [...path, opts.input] : path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(undefined) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: client.current, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)), takeOrgLeftNotice: () => null, isStepUpRequired: () => false };
});
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ to, children }: { to: string; children: unknown }) => <a href={to}>{children as never}</a>,
}));

const { ProjectsPage } = await import('../src/routes/projects.tsx');

describe('the Dự án list with a failed load', () => {
  it('shows the worded error and the retry, not an empty list', () => {
    const message = 'Không kết nối được máy chủ. Thử lại sau ít phút.';
    // The default filter is "open" (active, on hold, done).
    const query = client.current.getQueryCache().build(client.current, { queryKey: ['projects', 'list', { status: ['active', 'on_hold', 'done'] }], queryFn: () => Promise.reject(new Error(message)) });
    query.setState({ ...query.state, status: 'error', fetchStatus: 'idle', error: new Error(message), errorUpdateCount: 1 });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ProjectsPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain(message);
    expect(html).toContain('data-testid="load-error-retry"');
    expect(html).toContain('Thử lại');
  });
});
