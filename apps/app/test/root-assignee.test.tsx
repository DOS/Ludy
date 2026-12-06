// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for root assignee label ("Tôi" / "Me" for owners, "Chủ công ty" / "Owner" for others, #6941).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'call') return async () => ({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: queryClientState.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, className }: { children?: ReactNode; to: string; className?: string }) =>
      createElement('a', { href: to, className }, children),
  };
});

// Render FormPanel inline during SSR so NewTaskPanel's select options are present in static markup.
vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/components/form-panel.tsx')>();
  const { createElement } = await import('react');
  return {
    ...original,
    FormPanel: ({ title, children }: { title: string; children: ReactNode }) =>
      createElement('section', { 'aria-label': title }, children),
  };
});

const { rootAssigneeLabel } = await import('../src/lib/root-assignee.ts');
const { NewTaskPanel } = await import('../src/components/task-panel.tsx');

function renderNewTaskPanel(locale: 'vi' | 'en', role: string | undefined): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (role !== undefined) {
    qc.setQueryData(['me', 'get'], { orgs: [{ slug: 'acme', role }] });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        <NewTaskPanel chart={undefined} onClose={() => undefined} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('rootAssigneeLabel (#6941)', () => {
  const viLabels = { self: 'Tôi', owner: 'Chủ công ty' };
  const enLabels = { self: 'Me', owner: 'Owner' };

  it('returns self label for owner role in Vietnamese and English', () => {
    expect(rootAssigneeLabel('owner', viLabels)).toBe('Tôi');
    expect(rootAssigneeLabel('owner', enLabels)).toBe('Me');
  });

  it('returns owner label for non-owner roles and missing role', () => {
    for (const role of ['admin', 'member', 'viewer', undefined, null] as const) {
      expect(rootAssigneeLabel(role, viLabels)).toBe('Chủ công ty');
      expect(rootAssigneeLabel(role, enLabels)).toBe('Owner');
    }
  });
});

describe('NewTaskPanel root assignee option (#6941)', () => {
  it('shows "Tôi" (vi) and "Me" (en) when the current user is an owner', () => {
    const viHtml = renderNewTaskPanel('vi', 'owner');
    expect(viHtml).toMatch(/<option[^>]*value=""[^>]*>Tôi<\/option>/);
    expect(viHtml).not.toMatch(/<option[^>]*value=""[^>]*>Chủ công ty<\/option>/);

    const enHtml = renderNewTaskPanel('en', 'owner');
    expect(enHtml).toMatch(/<option[^>]*value=""[^>]*>Me<\/option>/);
    expect(enHtml).not.toMatch(/<option[^>]*value=""[^>]*>Owner<\/option>/);
  });

  it('shows "Chủ công ty" (vi) and "Owner" (en) when the current user is a member', () => {
    const viHtml = renderNewTaskPanel('vi', 'member');
    expect(viHtml).toMatch(/<option[^>]*value=""[^>]*>Chủ công ty<\/option>/);
    expect(viHtml).not.toMatch(/<option[^>]*value=""[^>]*>Tôi<\/option>/);

    const enHtml = renderNewTaskPanel('en', 'member');
    expect(enHtml).toMatch(/<option[^>]*value=""[^>]*>Owner<\/option>/);
    expect(enHtml).not.toMatch(/<option[^>]*value=""[^>]*>Me<\/option>/);
  });
});
