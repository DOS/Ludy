// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #13650: lock the open note editor from create start until the new note opens,
// flush prior edits to the old note, never direct post-click typing to the old note, and unlock intact on failure.
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type Note,
  type NoteSummary,
  type NotebooksResponse,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { clearPendingNotesNav } from '../src/lib/notes-nav-prefs.ts';
import type { NotesSearch } from '../src/lib/notes.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const NOTE_A_ID = '11111111-1111-4111-8111-111111111111';
const NOTE_B_ID = '22222222-2222-4222-8222-222222222222';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface UpdateCall {
  noteId: string;
  revision: number;
  title?: string | undefined;
  body?: string | undefined;
  tags?: string[] | undefined;
}

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  search: {} as NotesSearch,
  pathname: '/demo/notes',
  searchStr: '',
  createCalls: [] as Array<Record<string, unknown>>,
  updateCalls: [] as UpdateCall[],
  navigateCalls: [] as Array<{ search?: NotesSearch | undefined }>,
  onCreate: null as ((input: Record<string, unknown>) => Promise<{ noteId: string }>) | null,
  onUpdate: null as ((input: UpdateCall) => Promise<{ revision: number }>) | null,
  onNavigate: null as ((opts: { search?: NotesSearch | undefined }) => Promise<void>) | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `date:${v.slice(0, 10)}`,
    dateTime: (v: string) => v,
    number: (v: number | bigint | string) => String(v),
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('../src/lib/notes-nav-prefs.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/notes-nav-prefs.ts')>();
  const { useState } = await import('react');
  return {
    ...actual,
    useNotesFocusMode: () => {
      const [val, setVal] = useState(false);
      return [val, setVal] as const;
    },
    useNotesInspectorOpen: () => {
      const [val, setVal] = useState(false);
      return [val, setVal] as const;
    },
    useNotesSidebarExpanded: () => {
      const [val, setVal] = useState(true);
      return [val, setVal] as const;
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const makeApiProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_target, _thisArg, args: unknown[]) => {
        const key = path.join('.');
        if (key === 'notes.create') {
          const input = (args[0] ?? {}) as Record<string, unknown>;
          testState.createCalls.push(input);
          if (testState.onCreate) return testState.onCreate(input);
          return Promise.resolve({ noteId: NOTE_B_ID });
        }
        if (key === 'notes.update') {
          const input = (args[0] ?? {}) as UpdateCall;
          testState.updateCalls.push(input);
          if (testState.onUpdate) return testState.onUpdate(input);
          return Promise.resolve({ revision: input.revision + 1 });
        }
        return Promise.resolve(undefined);
      },
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : [...path, {}],
            queryFn: () => {
              const key = path.join('.');
              if (key === 'notes.list') {
                return Promise.resolve(testState.client.getQueryData([...path, { view: 'mine' }]) ?? []);
              }
              return Promise.reject(new Error(`not fetched in unit test: ${key}`));
            },
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        }
        return makeApiProxy([...path, prop]);
      },
    });
  return {
    orpc: makeApiProxy([]),
    client: makeApiProxy([]),
    clientForOrg: () => makeApiProxy([]),
    queryClient: testState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e ?? '')),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      to,
      params,
      search,
      children,
      ...rest
    }: {
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      children?: ReactNode;
    } & Record<string, unknown>) => {
      const qs = search ? `?${new URLSearchParams(search).toString()}` : '';
      const href = `${to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '')}${qs}`;
      return createElement('a', { href, ...rest }, children);
    },
    useParams: () => ({ slug: 'demo' }),
    useSearch: () => testState.search,
    useLocation: () => ({ pathname: testState.pathname, searchStr: testState.searchStr }),
    useNavigate: () => (opts: { search?: NotesSearch | undefined }) => {
      testState.navigateCalls.push(opts);
      if (testState.onNavigate) return testState.onNavigate(opts);
      return Promise.resolve();
    },
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    Popover: ({
      open: controlledOpen,
      onOpenChange,
      defaultOpen = false,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      defaultOpen?: boolean;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(defaultOpen);
      const open = controlledOpen ?? internalOpen;
      const setOpen = (next: boolean) => {
        if (controlledOpen === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        const rProps = render.props as Record<string, unknown>;
        return cloneElement(
          render as ReactElement<Record<string, unknown>>,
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
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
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
          render as ReactElement<Record<string, unknown>>,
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
    DropdownMenuItem: ({
      children,
      onClick,
      disabled,
      ...rest
    }: { children?: ReactNode; onClick?: () => void; disabled?: boolean } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return (
        <button
          type="button"
          role="menuitem"
          disabled={disabled}
          onClick={() => {
            if (disabled) return;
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
    DropdownMenuRadioItem: ({ children, value, onClick, ...rest }: { children?: ReactNode; value: string; onClick?: () => void } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return (
        <button
          type="button"
          role="menuitemradio"
          data-value={value}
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NotesPage } = await import('../src/routes/notes.tsx');

const domHarness = createScopedDomHarness(() => {
  testState.client.clear();
  clearPendingNotesNav();
  testState.search = {};
  testState.createCalls = [];
  testState.updateCalls = [];
  testState.navigateCalls = [];
  testState.onCreate = null;
  testState.onUpdate = null;
  testState.onNavigate = null;
});

afterEach(async () => {
  onlineManager.setOnline(true);
  await domHarness.teardownScopedDom();
});

function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode | null, value: string): void {
  expect(node).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node!.tagName === 'INPUT' && node!.type === '') node!.type = 'text';
  setter?.call(node, value);
  node!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function makeNoteSummary(overrides: Partial<NoteSummary> & { id: string; title: string }): NoteSummary {
  return {
    authorUserId: 'u-1',
    mine: true,
    notebookId: null,
    sourceMeetingId: null,
    sourceKind: null,
    visibility: 'private',
    editableByOrg: false,
    parentNoteId: null,
    lastEditedBy: null,
    lastEditedByName: null,
    docKind: 'note',
    sopStatus: null,
    reviewDueOn: null,
    verifiedBy: null,
    verifiedByName: null,
    verifiedAt: null,
    reviewOverdue: false,
    tags: [],
    pinned: false,
    tainted: false,
    revision: 1,
    createdAt: '2026-12-28T01:00:00.000Z',
    updatedAt: '2026-12-28T02:00:00.000Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> & { id: string; title: string }): Note {
  return {
    ...makeNoteSummary(overrides),
    body: 'Nội dung ghi chú cũ',
    links: [],
    attachments: [],
    ...overrides,
  };
}

function seedWorkspace(openNote: Note): void {
  testState.client.clear();
  testState.client.setQueryData(['me', 'get', {}], {
    userId: 'u-1',
    email: 'owner@example.com',
    orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }],
  });
  const notebooks: NotebooksResponse = {
    notebooks: [],
    allCount: 1,
    unfiledCount: 1,
  };
  testState.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooks);
  testState.client.setQueryData(['notes', 'list', { view: 'mine' }], [openNote]);
  testState.client.setQueryData(['notes', 'list', { view: 'shared' }], []);
  testState.client.setQueryData(['notes', 'get', { noteId: openNote.id }], openNote);
  testState.client.setQueryData(['notes', 'backlinks', { noteId: openNote.id }], []);
}

async function mountWorkspace(locale: 'vi' | 'en' = 'vi') {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const rerender = async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
            <NotesPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  };
  await rerender();
  return { container, rerender };
}

describe('Notes create editor lock (#13650)', () => {
  it('locks the open editor across a delayed notes.create and navigation gap, never sending notes.update for the old note', async () => {
    const noteA = makeNote({ id: NOTE_A_ID, title: 'Ghi chú cũ', body: 'Nội dung cũ' });
    const noteB = makeNote({ id: NOTE_B_ID, title: 'Ghi chú mới', body: '' });
    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedWorkspace(noteA);

    const pendingCreate = createDeferred<{ noteId: string }>();
    const pendingNavigate = createDeferred<void>();
    testState.onCreate = () => pendingCreate.promise;
    testState.onNavigate = () => pendingNavigate.promise;

    const { container, rerender } = await mountWorkspace('vi');

    const titleInput = container.querySelector('#note-title')!;
    const bodyTextarea = container.querySelector('#note-body')!;
    expect(titleInput.disabled).toBe(false);
    expect(bodyTextarea.disabled).toBe(false);

    // Click New > Blank note while Note A is open.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-menu-btn"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-blank-btn"]'));
    });

    expect(testState.createCalls).toHaveLength(1);
    expect(container.querySelector('#note-title')?.disabled).toBe(true);
    expect(container.querySelector('#note-body')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="notes-editor-pane"]')?.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector('[role="status"]')?.textContent).toContain(viMessages.notes.creating);

    // Typing attempts during the delayed create never mutate Note A or trigger notes.update.
    await act(async () => {
      setFieldValue(container.querySelector('#note-title'), 'Tiêu đề gõ nhầm');
      setFieldValue(container.querySelector('#note-body'), 'Nội dung gõ nhầm');
    });
    expect(testState.updateCalls).toEqual([]);

    // Resolve notes.create BEFORE the router commits the new search.note:
    // the old editor must stay locked across the async navigation window.
    await act(async () => {
      pendingCreate.resolve({ noteId: NOTE_B_ID });
      await pendingCreate.promise;
    });
    expect(testState.navigateCalls.at(-1)?.search?.note).toBe(NOTE_B_ID);
    expect(container.querySelector('#note-title')?.disabled).toBe(true);
    expect(container.querySelector('#note-body')?.disabled).toBe(true);

    await act(async () => {
      setFieldValue(container.querySelector('#note-title'), 'Gõ nhầm trong lúc chuyển trang');
    });
    expect(testState.updateCalls).toEqual([]);

    // Complete router navigation to Note B: Note A unmounts without sending notes.update,
    // and Note B opens unlocked and editable.
    testState.client.setQueryData(['notes', 'get', { noteId: NOTE_B_ID }], noteB);
    testState.client.setQueryData(['notes', 'backlinks', { noteId: NOTE_B_ID }], []);
    testState.search = { list: 'mine', note: NOTE_B_ID };
    pendingNavigate.resolve(undefined);
    await rerender();

    expect(testState.updateCalls).toEqual([]);
    const newTitleInput = container.querySelector('#note-title')!;
    const newBodyTextarea = container.querySelector('#note-body')!;
    expect(newTitleInput.disabled).toBe(false);
    expect(newBodyTextarea.disabled).toBe(false);
    expect(newTitleInput.value).toBe('Ghi chú mới');
    expect(container.querySelector('[data-testid="notes-editor-pane"]')?.getAttribute('aria-busy')).toBeNull();
  });

  it('flushes edits typed before clicking New to the old note while dropping typing after the click', async () => {
    const noteA = makeNote({ id: NOTE_A_ID, title: 'Ghi chú cũ', body: 'Nội dung cũ' });
    const noteB = makeNote({ id: NOTE_B_ID, title: 'Ghi chú mới', body: '' });
    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedWorkspace(noteA);

    const pendingCreate = createDeferred<{ noteId: string }>();
    testState.onCreate = () => pendingCreate.promise;

    const { container, rerender } = await mountWorkspace('vi');

    // Type edits into Note A before clicking New (before the 800ms autosave debounce fires).
    await act(async () => {
      setFieldValue(container.querySelector('#note-title'), 'Ghi chú cũ đã cập nhật');
    });
    await act(async () => {
      setFieldValue(container.querySelector('#note-body'), 'Đoạn văn đã sửa trước khi tạo mới');
    });
    expect(testState.updateCalls).toHaveLength(0);

    // Click New > Blank note: pre-click edits flush immediately to Note A and editor locks.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-menu-btn"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-blank-btn"]'));
    });

    expect(testState.updateCalls).toHaveLength(1);
    expect(testState.updateCalls[0]).toMatchObject({
      noteId: NOTE_A_ID,
      title: 'Ghi chú cũ đã cập nhật',
      body: 'Đoạn văn đã sửa trước khi tạo mới',
    });
    expect(container.querySelector('#note-title')?.disabled).toBe(true);

    // Post-click typing while create is pending must be ignored.
    await act(async () => {
      setFieldValue(container.querySelector('#note-title'), 'Gõ nhầm sau khi bấm tạo');
    });

    await act(async () => {
      pendingCreate.resolve({ noteId: NOTE_B_ID });
      await pendingCreate.promise;
    });
    testState.client.setQueryData(['notes', 'get', { noteId: NOTE_B_ID }], noteB);
    testState.client.setQueryData(['notes', 'backlinks', { noteId: NOTE_B_ID }], []);
    testState.search = { list: 'mine', note: NOTE_B_ID };
    await rerender();

    // Only the pre-click edit was ever sent for Note A.
    expect(testState.updateCalls).toHaveLength(1);
    expect(testState.updateCalls[0]?.title).toBe('Ghi chú cũ đã cập nhật');
  });

  it('restores editability with text intact when notes.create fails', async () => {
    const noteA = makeNote({ id: NOTE_A_ID, title: 'Ghi chú đang viết', body: 'Nội dung cần giữ' });
    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedWorkspace(noteA);

    const pendingCreate = createDeferred<{ noteId: string }>();
    testState.onCreate = () => pendingCreate.promise;

    const { container } = await mountWorkspace('vi');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-menu-btn"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-blank-btn"]'));
    });
    expect(container.querySelector('#note-title')?.disabled).toBe(true);
    expect(container.querySelector('#note-body')?.disabled).toBe(true);

    await act(async () => {
      pendingCreate.reject(new Error('Network unavailable'));
      await pendingCreate.promise.catch(() => undefined);
    });

    const titleAfterFail = container.querySelector('#note-title')!;
    const bodyAfterFail = container.querySelector('#note-body')!;
    expect(titleAfterFail.disabled).toBe(false);
    expect(bodyAfterFail.disabled).toBe(false);
    expect(titleAfterFail.value).toBe('Ghi chú đang viết');
    expect(bodyAfterFail.value).toBe('Nội dung cần giữ');
    expect(testState.navigateCalls).toHaveLength(0);
    expect(container.textContent).toContain('Network unavailable');

    // User can continue editing Note A normally after the failed create.
    await act(async () => {
      setFieldValue(titleAfterFail, 'Ghi chú tiếp tục sửa');
    });
    expect(container.querySelector('#note-title')?.value).toBe('Ghi chú tiếp tục sửa');
  });

  it('locks the open editor during createTreeSubpage, editor createSubpage, and dailyNote creates and unlocks on failure', async () => {
    const noteA = makeNote({ id: NOTE_A_ID, title: 'Trang cha', body: 'Nội dung trang cha' });
    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedWorkspace(noteA);

    const { container } = await mountWorkspace('vi');

    // 1) createTreeSubpage from left rail
    const treeDeferred = createDeferred<{ noteId: string }>();
    testState.onCreate = () => treeDeferred.promise;
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="note-tree-add-subpage-${NOTE_A_ID}"]`));
    });
    expect(container.querySelector('#note-title')?.disabled).toBe(true);
    expect(container.querySelector('#note-body')?.disabled).toBe(true);
    await act(async () => {
      treeDeferred.reject(new Error('Tree subpage failed'));
      await treeDeferred.promise.catch(() => undefined);
    });
    expect(container.querySelector('#note-title')?.disabled).toBe(false);

    // 2) Editor createSubpage from the ... doc menu
    const editorSubpageDeferred = createDeferred<{ noteId: string }>();
    testState.onCreate = () => editorSubpageDeferred.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-doc-more-btn"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-add-subpage-btn"]'));
    });
    expect(container.querySelector('#note-title')?.disabled).toBe(true);
    expect(container.querySelector('#note-body')?.disabled).toBe(true);
    await act(async () => {
      editorSubpageDeferred.reject(new Error('Editor subpage failed'));
      await editorSubpageDeferred.promise.catch(() => undefined);
    });
    expect(container.querySelector('#note-title')?.disabled).toBe(false);

    // 3) dailyNote from New menu
    const dailyDeferred = createDeferred<{ noteId: string }>();
    testState.onCreate = () => dailyDeferred.promise;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-menu-btn"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-daily-today-btn"]'));
    });
    expect(container.querySelector('#note-title')?.disabled).toBe(true);
    expect(container.querySelector('#note-body')?.disabled).toBe(true);
    await act(async () => {
      dailyDeferred.reject(new Error('Daily note failed'));
      await dailyDeferred.promise.catch(() => undefined);
    });
    expect(container.querySelector('#note-title')?.disabled).toBe(false);
    expect(testState.updateCalls).toEqual([]);
  });

  it('does not pause and deadlock the open editor when creating while offline', async () => {
    const noteA = makeNote({ id: NOTE_A_ID, title: 'Ghi chú khi ngoại tuyến', body: 'Nội dung còn nguyên' });
    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedWorkspace(noteA);

    onlineManager.setOnline(false);
    testState.onCreate = () => Promise.reject(new Error('Offline fetch failed'));

    const { container } = await mountWorkspace('vi');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-menu-btn"]'));
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-blank-btn"]'));
    });

    expect(testState.createCalls).toHaveLength(1);
    expect(container.querySelector('#note-title')?.disabled).toBe(false);
    expect(container.querySelector('#note-body')?.disabled).toBe(false);
    expect(container.querySelector('#note-title')?.value).toBe('Ghi chú khi ngoại tuyến');
    expect(container.querySelector('#note-body')?.value).toBe('Nội dung còn nguyên');
    expect(container.textContent).toContain('Offline fetch failed');
  });

  it('keeps EN/VI i18n parity for the creating status label without em dashes', () => {
    expect(viMessages.notes.creating.trim().length).toBeGreaterThan(0);
    expect(en.notes.creating.trim().length).toBeGreaterThan(0);
    expect(viMessages.notes.creating).not.toContain('\u2014');
    expect(en.notes.creating).not.toContain('\u2014');
  });
});
