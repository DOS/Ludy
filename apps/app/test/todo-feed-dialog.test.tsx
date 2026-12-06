// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for the personal to-do .ics / webcal:// subscription feed modal and My Work triggers (#6752).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { browserTimeZone } from '../src/lib/my-work.ts';
import { todoFeedHttpsUrl, todoFeedWebcalUrl } from '../src/components/todo-feed-dialog.tsx';

const authState = vi.hoisted(() => ({ modules: ['notes'] as string[] }));
const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { client: node([]), clientForOrg: () => node([]), orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org' }),
    useSearch: () => ({}),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; 'data-testid'?: string; className?: string }) =>
      createElement('a', { href: to, ...rest }, children),
  };
});

import { MyWorkPage } from '../src/routes/my-work.tsx';

function wrap(locale: 'vi' | 'en', node: ReactNode) {
  return (
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

describe('TodoFeedDialog & MyWorkPage ICS feed triggers (#6752)', () => {
  it('derives HTTPS and webcal:// subscription URLs cleanly', () => {
    const https = todoFeedHttpsUrl('https://app.ludy.vn/', 'abc_DEF-123');
    expect(https).toBe('https://app.ludy.vn/cal/abc_DEF-123.ics');
    expect(todoFeedWebcalUrl(https)).toBe('webcal://app.ludy.vn/cal/abc_DEF-123.ics');
    expect(todoFeedWebcalUrl('http://localhost:8080/cal/tok.ics')).toBe('webcal://localhost:8080/cal/tok.ics');
  });

  it('renders the ICS feed trigger button on MyWorkPage in vi and en for writers, and hides it for viewers', () => {
    authState.modules = ['notes'];
    queryClientState.current.clear();
    queryClientState.current.setQueryData(['me', 'get', {}], { userId: 'u1', orgs: [{ slug: 'demo-org', role: 'member' }] });
    queryClientState.current.setQueryData(['notes', 'todos', 'lists', 'list', {}], { inboxCount: 0, lists: [] });
    queryClientState.current.setQueryData(['notes', 'todos', 'counts', {}], []);
    queryClientState.current.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }], {
      todos: [],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: false,
      noSeatHint: false,
    });

    const viHtml = renderToStaticMarkup(wrap('vi', <MyWorkPage />));
    expect(viHtml).toContain('data-testid="my-work-ics-feed-btn"');
    expect(viHtml).toContain('Đồng bộ lịch (.ics)');

    const enHtml = renderToStaticMarkup(wrap('en', <MyWorkPage />));
    expect(enHtml).toContain('Calendar feed (.ics)');

    queryClientState.current.setQueryData(['me', 'get', {}], { userId: 'u1', orgs: [{ slug: 'demo-org', role: 'viewer' }] });
    const viewerHtml = renderToStaticMarkup(wrap('vi', <MyWorkPage />));
    expect(viewerHtml).not.toContain('data-testid="my-work-ics-feed-btn"');
  });
});
