// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for the personal to-do .ics / webcal:// subscription feed modal and My Work triggers (#6752).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { browserTimeZone } from '../src/lib/my-work.ts';
import { todoFeedHttpsUrl, todoFeedWebcalUrl } from '../src/components/todo-feed-dialog.tsx';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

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

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const MenuCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <MenuCtx.Provider value={{ open, setOpen }}>{children}</MenuCtx.Provider>;
    },
    DropdownMenuTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as React.ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    DropdownMenuContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return ctx.open ? <div role="menu" {...rest}>{children}</div> : null;
    },
    DropdownMenuItem: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClick?.();
            ctx.setOpen(false);
          }}
          {...rest}
        >
          {children}
        </button>
      );
    },
    DropdownMenuSeparator: () => <hr />,
  };
});

const { MyWorkPage } = await import('../src/routes/my-work.tsx');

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
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountAndOpenMoreMenu(locale: 'vi' | 'en'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(wrap(locale, <MyWorkPage />));
    });
    const trigger = container.querySelector('[data-testid="my-work-more-menu-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    return container;
  }

  it('derives HTTPS and webcal:// subscription URLs cleanly', () => {
    const https = todoFeedHttpsUrl('https://app.ludy.vn/', 'abc_DEF-123');
    expect(https).toBe('https://app.ludy.vn/cal/abc_DEF-123.ics');
    expect(todoFeedWebcalUrl(https)).toBe('webcal://app.ludy.vn/cal/abc_DEF-123.ics');
    expect(todoFeedWebcalUrl('http://localhost:8080/cal/tok.ics')).toBe('webcal://localhost:8080/cal/tok.ics');
  });

  it('renders the ICS feed trigger button inside overflow menu on MyWorkPage in vi and en for writers, and hides it for viewers', async () => {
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

    const viDom = await mountAndOpenMoreMenu('vi');
    expect(viDom.querySelector('[data-testid="my-work-ics-feed-btn"]')?.textContent).toContain('Đồng bộ lịch (.ics)');
    await domHarness.teardownScopedDom();

    const enDom = await mountAndOpenMoreMenu('en');
    expect(enDom.querySelector('[data-testid="my-work-ics-feed-btn"]')?.textContent).toContain('Calendar feed (.ics)');
    await domHarness.teardownScopedDom();

    queryClientState.current.setQueryData(['me', 'get', {}], { userId: 'u1', orgs: [{ slug: 'demo-org', role: 'viewer' }] });
    const viewerDom = await mountAndOpenMoreMenu('vi');
    expect(viewerDom.querySelector('[data-testid="my-work-ics-feed-btn"]')).toBeNull();
  });
});
