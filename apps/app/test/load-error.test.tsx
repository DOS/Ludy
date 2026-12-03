// SPDX-License-Identifier: AGPL-3.0-only
// LoadError (#6193): a list that failed to load says so in the product's words and offers "Thử lại", which only re-reads the query.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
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
  Link: ({ to, children }: { to: string; children: unknown }) => <a href={to}>{children as never}</a>,
}));

const { LoadError, retryAndRefocus } = await import('../src/components/ui.tsx');
const { VendorsPage } = await import('../src/routes/vendors.tsx');

const render = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

describe('LoadError', () => {
  it('says what happened in the catalog\'s words and offers "Thử lại", announced as an alert, with a 44 px phone target', () => {
    const html = render(<LoadError error={new Error('Không kết nối được máy chủ. Thử lại sau ít phút.')} refetch={() => undefined} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Không kết nối được máy chủ. Thử lại sau ít phút.');
    expect(html).toMatch(/<button[^>]*data-testid="load-error-retry"[^>]*>/);
    expect(html).toContain('Thử lại');
    expect(html).toMatch(/<button[^>]*class="[^"]*\bmin-h-11\b/);
    expect(html).not.toContain('aria-busy');
    expect(render(<LoadError error={new Error('x')} refetch={() => undefined} />, 'en')).toContain('Try again');
  });

  it('is busy while it refetches', () => {
    const html = render(<LoadError error={new Error('x')} refetch={() => undefined} isFetching />);
    expect(html).toMatch(/<button[^>]*aria-busy="true"/);
  });

  it('retries by one refetch and then gives the button its focus back, also when the refetch fails', async () => {
    const order: string[] = [];
    await retryAndRefocus(
      () => {
        order.push('refetch');
        return Promise.resolve();
      },
      () => order.push('focus'),
    );
    expect(order).toEqual(['refetch', 'focus']);
    const failing: string[] = [];
    await expect(
      retryAndRefocus(
        () => {
          failing.push('refetch');
          return Promise.reject(new Error('still down'));
        },
        () => failing.push('focus'),
      ),
    ).rejects.toThrow('still down');
    expect(failing).toEqual(['refetch', 'focus']);
  });
});

describe('a screen with a failed list load', () => {
  it('shows the worded error and the retry on the vendors list, not an empty list', () => {
    const query = client.current.getQueryCache().build(client.current, { queryKey: ['parties', 'list', {}], queryFn: () => Promise.reject(new Error('Không kết nối được máy chủ. Thử lại sau ít phút.')) });
    query.setState({ ...query.state, status: 'error', fetchStatus: 'idle', error: new Error('Không kết nối được máy chủ. Thử lại sau ít phút.'), errorUpdateCount: 1 });
    const html = render(<VendorsPage />);
    expect(html).toContain('data-testid="load-error"');
    expect(html).toContain('Không kết nối được máy chủ. Thử lại sau ít phút.');
    expect(html).toContain('data-testid="load-error-retry"');
  });
});
