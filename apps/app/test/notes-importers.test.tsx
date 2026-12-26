// SPDX-License-Identifier: AGPL-3.0-only
// SSR checks for 1-step Evernote (.enex) and Todoist (.csv) import entry points on NotesPage and MyWorkPage (#3564).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { browserTimeZone } from '../src/lib/my-work.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'notes', 'projects'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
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
  return {
    client: node([]),
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: testState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    importEvernoteEnex: vi.fn(),
    importTodoistCsv: vi.fn(),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `date:${v.slice(0, 10)}`,
    dateTime: (v: string) => v,
    number: (v: number | bigint | string) => String(v),
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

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
        const rProps = render.props as Record<string, unknown>;
        return cloneElement(
          render as React.ReactElement<Record<string, unknown>>,
          { ...rest, onClick },
          children ?? (rProps.children as ReactNode),
        );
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
    DropdownMenuRadioGroup: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div role="radiogroup" {...rest}>{children}</div>
    ),
    DropdownMenuRadioItem: ({ children, value, ...rest }: { children?: ReactNode; value: string } & Record<string, unknown>) => (
      <button type="button" role="menuitemradio" data-value={value} {...rest}>
        {children}
      </button>
    ),
    DropdownMenuSeparator: () => <hr />,
  };
});

const { NotesPage, resolveEnexPostImportSearch } = await import('../src/routes/notes.tsx');
const { MyWorkPage, collectTodosForImportPreview } = await import('../src/routes/my-work.tsx');
const { resolveNoteImportParseError } = await import('../src/components/note-import-dialog.tsx');

const domHarness = createScopedDomHarness();

afterEach(async () => {
  await domHarness.teardownScopedDom();
  testState.client.clear();
});

describe('Notes v2 E5a (#3564) import buttons and role gating', () => {
  async function mountAndOpenMoreMenu(locale: 'vi' | 'en'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
            <MyWorkPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    const trigger = container.querySelector('[data-testid="my-work-more-menu-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    return container;
  }
  it('shows .enex and .csv import buttons for writers in vi and en, and hides them for viewers', async () => {
    testState.client.clear();
    testState.client.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'demo-org', role: 'member' }] });
    testState.client.setQueryData(['notes', 'notebooks', 'list', {}], { notebooks: [], allCount: 0, unfiledCount: 0 });
    testState.client.setQueryData(['notes', 'list', { view: 'mine' }], []);
    testState.client.setQueryData(['notes', 'todos', 'lists', 'list', {}], { lists: [] });
    testState.client.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }], { todos: [], tasks: [], tasksTruncated: false });

    const openWorkspaceOverflow = async (locale: 'vi' | 'en') => {
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.client}>
            <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
              <NotesPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      const moreBtn = container.querySelector('[data-testid="notes-workspace-more-btn"]')!;
      await act(async () => {
        moreBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      const enexBtn = container.querySelector('[data-testid="notes-import-enex-btn"]');
      const archiveBtn = container.querySelector('[data-testid="notes-import-archive-btn"]');
      const result = { enex: enexBtn?.textContent ?? null, archive: archiveBtn?.textContent ?? null };
      await domHarness.teardownScopedDom();
      return result;
    };

    const viBtns = await openWorkspaceOverflow('vi');
    expect(viBtns.enex).toContain('Nhập .enex');
    expect(viBtns.archive).toContain('Nhập Notion / Markdown / Word');
    const enBtns = await openWorkspaceOverflow('en');
    expect(enBtns.enex).toContain('Import .enex');
    expect(enBtns.archive).toContain('Import Notion / Markdown / Word');

    const workViDom = await mountAndOpenMoreMenu('vi');
    expect(workViDom.querySelector('[data-testid="my-work-import-csv-btn"]')?.textContent).toContain('Nhập .csv');
    await domHarness.teardownScopedDom();

    const workEnDom = await mountAndOpenMoreMenu('en');
    expect(workEnDom.querySelector('[data-testid="my-work-import-csv-btn"]')?.textContent).toContain('Import .csv');
    await domHarness.teardownScopedDom();

    testState.client.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'demo-org', role: 'viewer' }] });
    expect(await openWorkspaceOverflow('vi')).toEqual({ enex: null, archive: null });
    const workViewerDom = await mountAndOpenMoreMenu('vi');
    expect(workViewerDom.querySelector('[data-testid="my-work-import-csv-btn"]')).toBeNull();
    await domHarness.teardownScopedDom();
  });

  it('maps client NOTE_TOO_LONG to generic 100,000-char importer copy instead of Vy copy', () => {
    const viMsg = resolveNoteImportParseError(
      { code: 'NOTE_TOO_LONG', detail: 'Converted note body exceeds 100,000 characters' },
      {
        invalidSizeLimit: viMessages.notes.import.invalidSizeLimit,
        noteTooLong: viMessages.notes.import.noteTooLong,
        kernelError: (code) => viMessages.kernelErrors.codes[code],
      },
    );
    expect(viMsg).toBe(viMessages.notes.import.noteTooLong);
    expect(viMsg).toContain('100.000');
    expect(viMsg).not.toContain('Vy');
    expect(viMsg).not.toMatch(/[\u2013\u2014]/);

    const enMsg = resolveNoteImportParseError(
      { code: 'NOTE_TOO_LONG', detail: 'Converted note body exceeds 100,000 characters' },
      {
        invalidSizeLimit: enMessages.notes.import.invalidSizeLimit,
        noteTooLong: enMessages.notes.import.noteTooLong,
        kernelError: (code) => enMessages.kernelErrors.codes[code],
      },
    );
    expect(enMsg).toBe(enMessages.notes.import.noteTooLong);
    expect(enMsg).toContain('100,000');
    expect(enMsg).not.toContain('Vy');
    expect(enMsg).not.toMatch(/[\u2013\u2014]/);
  });

  it('preserves chosen targetNotebookId navigation and collects unfiltered todos with listId', () => {
    expect(
      resolveEnexPostImportSearch({ noteIds: ['n-1'], notebookIds: ['nb-1'] }, 'nb-1'),
    ).toEqual({ list: 'mine', notebook: 'nb-1', note: 'n-1' });
    expect(
      resolveEnexPostImportSearch({ noteIds: ['n-1', 'n-2'], notebookIds: ['nb-1'] }, 'nb-1'),
    ).toEqual({ list: 'mine', notebook: 'nb-1' });
    expect(
      resolveEnexPostImportSearch({ noteIds: [], notebookIds: [] }, 'nb-1'),
    ).toEqual({ list: 'mine', notebook: 'nb-1' });
    expect(
      resolveEnexPostImportSearch({ noteIds: ['n-1', 'n-2'], notebookIds: ['nb-1', 'nb-2'] }, null),
    ).toEqual({ list: 'mine' });

    const collected = collectTodosForImportPreview(
      [
        { id: 't1', title: 'Open task', listId: 'list-1' },
        { id: 't2', title: 'Inbox task', listId: null },
      ],
      [
        { id: 't2', title: 'Inbox task', listId: null },
        { id: 't3', title: 'Done task', listId: 'list-2' },
      ],
    );
    expect(collected).toEqual([
      { title: 'Open task', listId: 'list-1' },
      { title: 'Inbox task', listId: null },
      { title: 'Done task', listId: 'list-2' },
    ]);
  });
});
