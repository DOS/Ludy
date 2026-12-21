// SPDX-License-Identifier: AGPL-3.0-only
// Wave 22 Slice 4 (#9219, Refs #9213): unit, SSR, and DOM tests for:
//   1) Trusted-Types-safe caret-anchored / & [[ popovers (clamping, bottom-edge flip, scroll offsets, IME, Escape, outside click)
//   2) Smooth @ludy/ui Collapsible trees & useAnimatedPresence inspector/sidebar transitions (+ reduced-motion bypass)
//   3) Zero-skeleton note switching via summary placeholderData + autosave protection + equal-revision sync
//   4) 0ms optimistic NoteTaskEmbedCard Popover status picker & Notes pin/archive/link mutations + failure rollback
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRef, act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type Note,
  type NoteEmbeddedTask,
  type NoteEmbedsResolveOutput,
  type NoteSummary,
  type NotebookSummary,
  type NotebooksResponse,
} from '@ludy/kernel-contract';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@ludy/ui/components/collapsible';
import { catalog } from '../src/i18n/runtime.ts';
import { useAnimatedPresence } from '../src/lib/animated-presence.ts';
import {
  computeCaretPopoverPosition,
  getTextareaCaretViewportCoords,
} from '../src/lib/caret-coordinates.ts';
import {
  applyOptimisticArchiveToNoteList,
  applyOptimisticPinToNoteList,
  buildNotePlaceholderFromSummary,
  extractNoteListFilterFromKey,
  matchesNoteListFilter,
  type NotesSearch,
} from '../src/lib/notes.ts';
import { clearPendingNotesNav } from '../src/lib/notes-nav-prefs.ts';
import { currentToasts, dismissToast } from '../src/lib/toast.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const NOTE_A_ID = '11111111-1111-4111-8111-111111111111';
const NOTE_B_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const TASK_B_ID = '66666666-6666-4666-8666-666666666666';
const PROJECT_ID = '44444444-4444-4444-8444-444444444444';
const LINK_ID = '55555555-5555-4555-8555-555555555555';
const NOTEBOOK_1_ID = '77777777-7777-4777-8777-777777777777';
const NOTEBOOK_2_ID = '88888888-8888-4888-8888-888888888888';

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

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'demo' as string | null,
  slug: 'demo',
  search: {} as NotesSearch,
  pathname: '/demo/notes',
  searchStr: '',
  navigateImpl: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  notesGetImpl: vi.fn<(input: { noteId: string }) => Promise<Note>>(),
  meGetImpl: undefined as
    | (() => Promise<{
        userId: string;
        email: string;
        orgs: Array<{ orgId: string; slug: string; name: string; role: string }>;
      }>)
    | undefined,
  notesUpdateImpl: vi.fn<(input: Record<string, unknown>) => Promise<{ noteId: string; revision: number }>>(),
  notesPinImpl: vi.fn<(input: { noteId: string }) => Promise<{ noteId: string; revision: number }>>(),
  notesUnpinImpl: vi.fn<(input: { noteId: string }) => Promise<{ noteId: string; revision: number }>>(),
  notesArchiveImpl: vi.fn<(input: { noteId: string }) => Promise<{ noteId: string; revision: number }>>(),
  notesLinkAddImpl: vi.fn<(input: Record<string, unknown>) => Promise<{ noteId: string; linkId: string }>>(),
  notesLinkRemoveImpl: vi.fn<(input: { linkId: string }) => Promise<{ noteId: string; linkId: string }>>(),
  tasksSetStatusImpl: vi.fn<(input: { id: string; status: string; idempotencyKey: string }) => Promise<unknown>>(),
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
  testState.client = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : [...path, {}],
            queryFn: () => {
              if (path.join('.') === 'me.get' && testState.meGetImpl) {
                return testState.meGetImpl();
              }
              if (path.join('.') === 'notes.get') {
                return testState.notesGetImpl(opts?.input as { noteId: string });
              }
              return Promise.reject(new Error(`not mocked: ${path.join('.')}`));
            },
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        }
        const full = [...path, prop].join('.');
        if (full === 'notes.update') return (input: Record<string, unknown>) => testState.notesUpdateImpl(input);
        if (full === 'notes.pin') return (input: { noteId: string }) => testState.notesPinImpl(input);
        if (full === 'notes.unpin') return (input: { noteId: string }) => testState.notesUnpinImpl(input);
        if (full === 'notes.archive') return (input: { noteId: string }) => testState.notesArchiveImpl(input);
        if (full === 'notes.linkAdd') return (input: Record<string, unknown>) => testState.notesLinkAddImpl(input);
        if (full === 'notes.linkRemove') return (input: { linkId: string }) => testState.notesLinkRemoveImpl(input);
        if (full === 'tasks.setStatus') {
          return (input: { id: string; status: string; idempotencyKey: string }) =>
            testState.tasksSetStatusImpl(input);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    getCurrentOrg: () => testState.currentOrg,
    setCurrentOrg: (next: string | null) => {
      testState.currentOrg = next;
    },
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
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => testState.search,
    useLocation: () => ({ pathname: testState.pathname, searchStr: testState.searchStr }),
    useNavigate: () => testState.navigateImpl,
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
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
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => {
        if (!rest.disabled) ctx.setOpen(!ctx.open);
      };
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
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
  };
});

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const MenuCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <MenuCtx.Provider value={{ open, setOpen }}>{children}</MenuCtx.Provider>;
    },
    DropdownMenuTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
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
      ...rest
    }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) => {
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
    DropdownMenuRadioItem: ({
      children,
      value,
      onClick,
      ...rest
    }: { children?: ReactNode; value: string; onClick?: () => void } & Record<string, unknown>) => {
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

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, useContext, useState } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: (v: string) => void }>({ value: '' });
  return {
    Tabs: ({
      value,
      defaultValue,
      onValueChange,
      children,
    }: {
      value?: string;
      defaultValue?: string;
      onValueChange?: (v: string) => void;
      children?: ReactNode;
    }) => {
      const [internal, setInternal] = useState(defaultValue ?? '');
      const current = value ?? internal;
      return (
        <TabsCtx.Provider
          value={{
            value: current,
            onValueChange: (next) => {
              if (value === undefined) setInternal(next);
              onValueChange?.(next);
            },
          }}
        >
          <div data-slot="tabs">{children}</div>
        </TabsCtx.Provider>
      );
    },
    TabsList: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div role="tablist" {...rest}>{children}</div>
    ),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return (
        <button
          type="button"
          role="tab"
          aria-selected={ctx.value === value}
          onClick={() => ctx.onValueChange?.(value)}
          {...rest}
        >
          {children}
        </button>
      );
    },
    TabsContent: ({
      value,
      children,
      ...rest
    }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value ? <div role="tabpanel" {...rest}>{children}</div> : null;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NotesPage } = await import('../src/routes/notes.tsx');
const { NoteSlashMenu } = await import('../src/components/note-slash-menu.tsx');
const { NoteTaskEmbedCard, applyOptimisticEmbedTaskStatus } = await import(
  '../src/components/notes/note-embed-cards.tsx'
);

const domHarness = createScopedDomHarness(() => {
  testState.client.clear();
  clearPendingNotesNav();
  testState.currentOrg = 'demo';
  testState.slug = 'demo';
  testState.search = {};
  testState.navigateImpl.mockReset();
  testState.navigateImpl.mockImplementation(() => Promise.resolve());
  testState.meGetImpl = undefined;
  testState.notesGetImpl.mockReset();
  testState.notesUpdateImpl.mockReset();
  testState.notesPinImpl.mockReset();
  testState.notesUnpinImpl.mockReset();
  testState.notesArchiveImpl.mockReset();
  testState.notesLinkAddImpl.mockReset();
  testState.notesLinkRemoveImpl.mockReset();
  testState.tasksSetStatusImpl.mockReset();
  for (const item of currentToasts()) dismissToast(item.id);
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

function makeSummary(overrides: Partial<NoteSummary> & { id: string; title: string }): NoteSummary {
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
    createdAt: '2026-12-10T01:00:00.000Z',
    updatedAt: '2026-12-10T02:00:00.000Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> & { id: string; title: string }): Note {
  return {
    ...makeSummary(overrides),
    body: 'Nội dung chi tiết',
    links: [],
    attachments: [],
    ...overrides,
  };
}

function makeEmbeddedTask(overrides: Partial<NoteEmbeddedTask> = {}): NoteEmbeddedTask {
  return {
    id: TASK_ID,
    title: 'Chốt hợp đồng Wave 22',
    status: 'todo',
    due: null,
    priority: 'high',
    taskKey: 'LUDY-99',
    assigneeName: 'An',
    projectId: PROJECT_ID,
    projectName: 'Dự án Pilot',
    canEditStatus: true,
    ...overrides,
  };
}

function seedNotesWorkspace(noteList: NoteSummary[], cachedNotes: Note[], slug = 'demo'): void {
  testState.client.clear();
  testState.client.setQueryData(['me', 'get', {}], {
    userId: 'u-1',
    email: 'owner@example.com',
    orgs: [{ orgId: `org-${slug}`, slug, name: slug, role: 'owner' }],
  });
  const notebooks: NotebooksResponse = { notebooks: [], allCount: noteList.length, unfiledCount: noteList.length };
  testState.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooks);
  testState.client.setQueryData(['notes', 'list', { view: 'mine' }], noteList);
  testState.client.setQueryData(['notes', 'list', { view: 'shared' }], []);
  testState.client.setQueryData(['notes', 'list', { view: 'pinned' }], noteList.filter((n) => n.pinned));
  testState.client.setQueryData(['notes', 'list', { view: 'archived' }], []);
  for (const n of cachedNotes) {
    testState.client.setQueryData(['notes', 'get', { noteId: n.id }], n);
    testState.client.setQueryData(['notes', 'backlinks', { noteId: n.id }], []);
    testState.client.setQueryData(['notes', 'outgoingLinks', { noteId: n.id }], []);
  }
}

async function flushAsyncMutation() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function mountWithIntl(element: ReactNode): Promise<{ container: FakeDomNode; renderNext: (next: ReactNode) => Promise<void> }> {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const renderNext = async (node: ReactNode) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  };
  await renderNext(element);
  return { container, renderNext };
}

describe('Wave 22 Slice 4 (#9219): caret coordinates, transitions, zero-skeleton switching & 0ms optimistic mutations', () => {
  it('computes Trusted-Types-safe caret viewport coordinates with scroll offset, clamping, and bottom-edge flip', () => {
    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as { createElement: (tag: string) => FakeDomNode };
    const origCreate = doc.createElement;
    let htmlSinkCalled = false;
    let markerNode: FakeDomNode | null = null;
    let mirrorNode: FakeDomNode | null = null;

    doc.createElement = (tag: string) => {
      const el = origCreate(tag);
      if (tag === 'div') mirrorNode = el;
      if (tag === 'span') {
        markerNode = el;
        el.offsetLeft = 180;
        el.offsetTop = 260;
      }
      Object.defineProperty(el, 'innerHTML', {
        set: () => {
          htmlSinkCalled = true;
          throw new Error('innerHTML forbidden');
        },
        configurable: true,
      });
      return el;
    };

    const ta = new FakeDomNode(1, 'textarea');
    body.appendChild(ta);
    ta.value = 'Dòng 1\nDòng 2 /';
    ta.scrollTop = 100;
    ta.scrollLeft = 20;
    ta.offsetWidth = 360;
    ta.clientWidth = 345;
    ta.getBoundingClientRect = () => ({
      top: 80,
      bottom: 480,
      left: 30,
      right: 390,
      width: 360,
      height: 400,
      x: 30,
      y: 80,
    });
    (globalThis as unknown as { getComputedStyle: () => Record<string, unknown> }).getComputedStyle = () => ({
      lineHeight: '22px',
      fontSize: '14px',
      borderLeftWidth: '0px',
      borderRightWidth: '0px',
      getPropertyValue: (prop: string) => (prop === 'line-height' ? '22px' : prop === 'font-size' ? '14px' : ''),
    });

    const coords = getTextareaCaretViewportCoords(ta as unknown as HTMLTextAreaElement, ta.value.length);
    expect(htmlSinkCalled).toBe(false);
    expect(coords).toEqual({
      left: 30 + 180 - 20,
      top: 80 + 260 - 100,
      bottom: 80 + 260 - 100 + 22,
      lineHeight: 22,
    });
    expect(markerNode).not.toBeNull();
    // Mirror removed cleanly from document.body via parentNode.removeChild
    expect(mirrorNode!.parentNode).toBeNull();

    // Desktop right-edge clamp places cleanly within 1440px viewport
    const desktopRightClamped = computeCaretPopoverPosition({
      caret: { top: 200, left: 1380, bottom: 222, lineHeight: 22 },
      viewportWidth: 1440,
      viewportHeight: 900,
      preferredWidth: 320,
      estimatedHeight: 280,
    });
    expect(desktopRightClamped.placement).toBe('bottom');
    expect(desktopRightClamped.left).toBe(1440 - 320 - 12);

    // Mobile 375px clamp + bottom-edge flip above caret
    const mobileBottomFlipped = computeCaretPopoverPosition({
      caret: { top: 730, left: 340, bottom: 752, lineHeight: 22 },
      viewportWidth: 375,
      viewportHeight: 812,
      preferredWidth: 320,
      estimatedHeight: 260,
    });
    expect(mobileBottomFlipped.placement).toBe('top');
    expect(mobileBottomFlipped.left).toBe(375 - 320 - 12);
    expect(mobileBottomFlipped.left + mobileBottomFlipped.maxWidth).toBeLessThanOrEqual(375 - 12);
    expect(mobileBottomFlipped.bottomOffset).toBe(812 - (730 - 6));

    // Short landscape viewport clamps top-placed popover maxHeight strictly inside remaining vertical space
    const shortViewportTop = computeCaretPopoverPosition({
      caret: { top: 120, left: 40, bottom: 142, lineHeight: 22 },
      viewportWidth: 640,
      viewportHeight: 240,
      preferredWidth: 320,
      estimatedHeight: 260,
    });
    expect(shortViewportTop.placement).toBe('top');
    expect(shortViewportTop.bottomOffset).toBe(240 - (120 - 6));
    expect(shortViewportTop.maxHeight).toBe(102);
    expect(shortViewportTop.bottomOffset! + shortViewportTop.maxHeight).toBeLessThanOrEqual(240 - 12);
  });

  it('caps NoteSlashMenu listbox height below 96px floor when viewport space is cramped', async () => {
    const anchor = computeCaretPopoverPosition({
      caret: { top: 120, left: 40, bottom: 142, lineHeight: 22 },
      viewportWidth: 640,
      viewportHeight: 240,
      preferredWidth: 320,
      estimatedHeight: 260,
    });
    const { container } = await mountWithIntl(
      <NoteSlashMenu
        listboxId="tight-slash"
        commands={[{ id: 'h1', label: 'H1', description: 'Heading', shortcut: '# ', category: 'blocks', keywords: ['h1'] }]}
        activeIndex={0}
        onPick={() => undefined}
        anchorPosition={anchor}
      />,
    );
    const outer = container.querySelector('[data-testid="note-slash-menu-container"]')!;
    const listbox = container.querySelector('[data-testid="note-slash-menu"]')!;
    expect(outer.style.maxHeight).toBe('102px');
    expect(listbox.style.maxHeight).toBe('62px');
  });

  it('anchors / & [[ popovers beside caret, respects IME composition, and dismisses cleanly on Escape or outside pointerdown', async () => {
    const noteA = makeNote({ id: NOTE_A_ID, title: 'Ghi chú Alpha', body: 'Mở đầu ' });
    const noteB = makeSummary({ id: NOTE_B_ID, title: 'Ghi chú Beta' });
    testState.search = { list: 'mine', note: NOTE_A_ID };
    testState.notesUpdateImpl.mockResolvedValue({ noteId: NOTE_A_ID, revision: 2 });
    seedNotesWorkspace([noteA, noteB], [noteA]);
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

    const g = globalThis as unknown as { innerWidth: number; innerHeight: number };
    const savedW = g.innerWidth;
    const savedH = g.innerHeight;
    g.innerWidth = 375;
    g.innerHeight = 812;
    try {
      const { container } = await mountWithIntl(<NotesPage />);
      const textarea = container.querySelector('#note-body')!;
      textarea.getBoundingClientRect = () => ({
        top: 120,
        bottom: 600,
        left: 16,
        right: 359,
        width: 343,
        height: 480,
        x: 16,
        y: 120,
      });

      // Trigger slash menu via onChange + selectionStart
      await act(async () => {
        valueSetter.call(textarea, '/');
        (textarea as unknown as { selectionStart: number }).selectionStart = 1;
        textarea.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
      });

      const slashContainer = container.querySelector('[data-testid="note-slash-menu-container"]');
      expect(slashContainer).not.toBeNull();
      expect(slashContainer?.getAttribute('data-caret-anchored')).toBe('true');
      expect(slashContainer?.getAttribute('data-placement')).toBe('bottom');
      const slashCls = slashContainer?.getAttribute('class') ?? '';
      expect(slashCls).toContain('fixed');
      expect(slashCls).toContain('shadow-sm');
      expect(slashCls).not.toContain('shadow-md');
      expect(slashCls).not.toContain('shadow-lg');

      // IME composition suppresses premature popup updates & key handlers
      await act(async () => {
        textarea.dispatchEvent({ type: 'compositionstart', bubbles: true });
      });
      expect(container.querySelector('[data-testid="note-slash-menu-container"]')).toBeNull();

      await act(async () => {
        textarea.dispatchEvent({ type: 'compositionend', bubbles: true });
      });
      expect(container.querySelector('[data-testid="note-slash-menu-container"]')).not.toBeNull();

      // Escape dismisses without mutating note text
      await act(async () => {
        textarea.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="note-slash-menu-container"]')).toBeNull();
      expect(textarea.value).toBe('/');

      // Typing [[ opens caret-anchored wikilink menu and outside pointerdown dismisses it
      await act(async () => {
        valueSetter.call(textarea, 'Liên kết [[Beta');
        (textarea as unknown as { selectionStart: number }).selectionStart = 15;
        textarea.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
      });
      const wikiMenu = container.querySelector('[data-testid="note-wikilink-menu"]');
      expect(wikiMenu).not.toBeNull();
      expect(wikiMenu?.getAttribute('data-caret-anchored')).toBe('true');

      const outsideTarget = container.querySelector('[data-testid="note-doc-bar"]')!;
      await act(async () => {
        outsideTarget.dispatchEvent({ type: 'pointerdown', bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="note-wikilink-menu"]')).toBeNull();
    } finally {
      g.innerWidth = savedW;
      g.innerHeight = savedH;
    }
  });

  it('retains exit state during CSS transition in useAnimatedPresence and bypasses immediately under prefers-reduced-motion', async () => {
    const body = domHarness.installScopedDom();
    const g = globalThis as unknown as {
      matchMedia: (q: string) => { matches: boolean; media: string; addListener: () => void; removeListener: () => void; addEventListener: () => void; removeEventListener: () => void; dispatchEvent: () => boolean };
      getComputedStyle: () => Record<string, unknown>;
    };
    let reducedMotion = false;
    g.matchMedia = () => ({
      matches: reducedMotion,
      media: '(prefers-reduced-motion: reduce)',
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    });
    g.getComputedStyle = () => ({
      animationName: 'none',
      animationDuration: '0s',
      transitionDuration: '200ms',
      getPropertyValue: (p: string) =>
        p === 'animation-name'
          ? 'none'
          : p === 'animation-duration'
            ? '0s'
            : p === 'transition-duration'
              ? '200ms'
              : '',
    });

    const states: Array<{ mounted: boolean; closing: boolean }> = [];
    const hostRef = createRef<HTMLElement>();
    function Harness({ open }: { open: boolean }) {
      const presence = useAnimatedPresence(open, hostRef, 200);
      states.push({ mounted: presence.mounted, closing: presence.closing });
      return presence.mounted ? (
        <aside ref={hostRef} data-testid="animated-box" data-closing={presence.closing ? 'true' : 'false'}>
          Panel
        </aside>
      ) : null;
    }

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(<Harness open />);
    });
    expect(container.querySelector('[data-testid="animated-box"]')?.getAttribute('data-closing')).toBe('false');

    // Closing with active 200ms CSS transition retains closing state until transitionend fires
    await act(async () => {
      root.render(<Harness open={false} />);
    });
    const closingBox = container.querySelector('[data-testid="animated-box"]');
    expect(closingBox).not.toBeNull();
    expect(closingBox?.getAttribute('data-closing')).toBe('true');

    await act(async () => {
      closingBox!.dispatchEvent({ type: 'transitionend', bubbles: true });
    });
    expect(container.querySelector('[data-testid="animated-box"]')).toBeNull();

    // Under prefers-reduced-motion: reduce, close unmounts synchronously with no waiting
    reducedMotion = true;
    await act(async () => {
      root.render(<Harness open />);
    });
    expect(container.querySelector('[data-testid="animated-box"]')).not.toBeNull();
    await act(async () => {
      root.render(<Harness open={false} />);
    });
    expect(container.querySelector('[data-testid="animated-box"]')).toBeNull();

    // Verify Collapsible smooth motion primitives wire inert when closed & kept mounted
    await act(async () => {
      root.render(
        <Collapsible open={false}>
          <CollapsibleTrigger data-testid="c-trigger">Toggle</CollapsibleTrigger>
          <CollapsibleContent keepMounted data-testid="c-panel">
            <span>Hidden</span>
          </CollapsibleContent>
        </Collapsible>,
      );
    });
    expect(container.querySelector('[data-testid="c-panel"]')?.hasAttribute('inert')).toBe(true);
    expect(container.querySelector('[data-testid="c-panel"]')?.className).toContain('motion-safe:transition-[height,opacity]');
  });

  it('eliminates <ListSkeleton /> flash on note switching via placeholderData, protects autosave, and hydrates same-revision body', async () => {
    const noteA = makeNote({ id: NOTE_A_ID, title: 'Ghi chú Alpha', body: 'Thân bài Alpha', revision: 3 });
    const summaryB = makeSummary({ id: NOTE_B_ID, title: 'Ghi chú Beta', revision: 7, pinned: true });
    const fullB = makeNote({ ...summaryB, body: 'Thân bài Beta từ máy chủ' });

    const placeholder = buildNotePlaceholderFromSummary(summaryB);
    expect(placeholder).toMatchObject({ id: NOTE_B_ID, title: 'Ghi chú Beta', body: '', revision: 7, pinned: true });

    const deferredB = createDeferred<Note>();
    testState.notesGetImpl.mockImplementation(async ({ noteId }) => {
      if (noteId === NOTE_B_ID) return deferredB.promise;
      return noteA;
    });

    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedNotesWorkspace([noteA, summaryB], [noteA]);

    const { container, renderNext } = await mountWithIntl(<NotesPage />);
    expect(container.querySelector('#note-title')?.value).toBe('Ghi chú Alpha');

    // Switch to Note B before notes.get resolves: ZERO skeletons, Note B title/metadata visible immediately, body locked cleanly
    testState.search = { list: 'mine', note: NOTE_B_ID };
    await renderNext(<NotesPage />);

    const editorPane = container.querySelector('[data-testid="notes-editor-pane"]')!;
    expect(editorPane.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
    expect(editorPane.querySelector('#note-title')?.value).toBe('Ghi chú Beta');
    expect(editorPane.querySelector('[data-testid="note-body-loading"]')).not.toBeNull();
    expect(editorPane.querySelector('#note-body')).toBeNull();
    expect(testState.notesUpdateImpl).not.toHaveBeenCalled();

    // Markdown export and print preview stay disabled while body is still placeholderData
    await act(async () => {
      editorPane.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(editorPane.querySelector('[data-testid="note-export-md"]')?.disabled).toBe(true);
    expect(editorPane.querySelector('[data-testid="note-print-pdf"]')?.disabled).toBe(true);

    // Resolve Note B with the SAME revision as summary (revision 7): real server body MUST hydrate cleanly
    await act(async () => {
      deferredB.resolve(fullB);
      await flushAsyncMutation();
    });
    expect(editorPane.querySelector('[data-testid="note-body-loading"]')).toBeNull();
    expect(editorPane.querySelector('#note-body')?.value).toBe('Thân bài Beta từ máy chủ');
    expect(editorPane.querySelector('[data-testid="note-export-md"]')?.disabled).toBe(false);
    expect(editorPane.querySelector('[data-testid="note-print-pdf"]')?.disabled).toBe(false);
    expect(testState.notesUpdateImpl).not.toHaveBeenCalled();
  });

  it('applies 0ms optimistic Popover task status update and scopes rollback without clobbering concurrent tasks', async () => {
    const task = makeEmbeddedTask({ status: 'todo' });
    const taskB = makeEmbeddedTask({ id: TASK_B_ID, title: 'Công việc B', taskKey: 'LUDY-100', status: 'todo' });
    const cacheKey = ['notes', 'resolveEmbeds', { taskIds: [TASK_ID, TASK_B_ID], projectIds: [PROJECT_ID] }] as const;
    const seedEmbedCache = (status: NoteEmbeddedTask['status'], openCount: number, doneCount: number) => {
      testState.client.setQueryData<NoteEmbedsResolveOutput>(cacheKey, {
        tasks: {
          [TASK_ID]: { ...task, status },
          [TASK_B_ID]: { ...taskB, status: 'todo' },
        },
        projects: {
          [PROJECT_ID]: {
            id: PROJECT_ID,
            name: 'Dự án Pilot',
            status: 'active',
            healthStatus: 'on_track',
            targetOn: null,
            openTaskCount: openCount,
            doneTaskCount: doneCount,
            totalTaskCount: openCount + doneCount,
            previewTasks: [
              { id: TASK_ID, title: task.title, status, priority: 'high', due: null },
              { id: TASK_B_ID, title: taskB.title, status: 'todo', priority: 'high', due: null },
            ],
          },
        },
      });
    };

    const pureNext = applyOptimisticEmbedTaskStatus(
      {
        tasks: { [TASK_ID]: task },
        projects: {
          [PROJECT_ID]: {
            id: PROJECT_ID,
            name: 'Dự án Pilot',
            status: 'active',
            healthStatus: 'on_track',
            targetOn: null,
            openTaskCount: 4,
            doneTaskCount: 1,
            totalTaskCount: 5,
            previewTasks: [{ id: TASK_ID, title: task.title, status: 'todo', priority: 'high', due: null }],
          },
        },
      },
      TASK_ID,
      'todo',
      'done',
    );
    expect(pureNext?.tasks[TASK_ID]?.status).toBe('done');
    expect(pureNext?.projects[PROJECT_ID]?.openTaskCount).toBe(3);
    expect(pureNext?.projects[PROJECT_ID]?.doneTaskCount).toBe(2);

    seedEmbedCache('todo', 4, 1);
    const deferredStatus = createDeferred<{ taskId: string; status: string }>();
    testState.tasksSetStatusImpl.mockReturnValue(deferredStatus.promise);

    const { container } = await mountWithIntl(<NoteTaskEmbedCard slug="demo" task={task} />);
    const trigger = container.querySelector(`[data-testid="note-embed-task-status-select-${TASK_ID}"]`)!;
    expect(trigger.getAttribute('class') ?? '').toContain('max-md:min-h-11');
    expect(trigger.getAttribute('aria-label')).toContain('Cần làm');
    expect(trigger.getAttribute('data-status')).toBe('todo');

    // Open Popover picker and choose 'done' while server call is still pending
    await act(async () => {
      trigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const doneOption = container.querySelector('[data-testid="note-embed-task-status-option-done"]')!;
    expect(doneOption).not.toBeNull();

    await act(async () => {
      doneOption.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushAsyncMutation();
    });

    // 0ms optimistic state updated BOTH component attribute & QueryClient task/project cache before resolution
    expect(trigger.getAttribute('data-status')).toBe('done');
    const midCache = testState.client.getQueryData<NoteEmbedsResolveOutput>(cacheKey);
    expect(midCache?.tasks[TASK_ID]?.status).toBe('done');
    expect(midCache?.projects[PROJECT_ID]?.doneTaskCount).toBe(2);

    // Concurrent task B completes & moves to 'done' while task A is still pending
    testState.client.setQueryData<NoteEmbedsResolveOutput>(cacheKey, (old) =>
      applyOptimisticEmbedTaskStatus(old, TASK_B_ID, 'todo', 'done'),
    );
    expect(testState.client.getQueryData<NoteEmbedsResolveOutput>(cacheKey)?.projects[PROJECT_ID]?.doneTaskCount).toBe(3);

    // Reject task A -> rolls back ONLY task A without overwriting task B's saved 'done' state
    await act(async () => {
      deferredStatus.reject(new Error('Network failure'));
      await flushAsyncMutation();
    });
    expect(trigger.getAttribute('data-status')).toBe('todo');
    const rolledBack = testState.client.getQueryData<NoteEmbedsResolveOutput>(cacheKey);
    expect(rolledBack?.tasks[TASK_ID]?.status).toBe('todo');
    expect(rolledBack?.tasks[TASK_B_ID]?.status).toBe('done');
    expect(rolledBack?.projects[PROJECT_ID]?.openTaskCount).toBe(3);
    expect(rolledBack?.projects[PROJECT_ID]?.doneTaskCount).toBe(2);
    expect(currentToasts().some((item) => item.tone === 'error' && item.message.includes('Network failure'))).toBe(true);
  });

  it('applies 0ms optimistic pin, archive, linkAdd, and linkRemove updates in NotesPage with scoped rollback preserving saved edits', async () => {
    const noteA = makeNote({
      id: NOTE_A_ID,
      title: 'Ghi chú chính',
      pinned: false,
      links: [
        {
          id: LINK_ID,
          targetType: 'kernel.task',
          targetId: TASK_ID,
          createdAt: '2026-12-10T01:00:00.000Z',
          available: true,
        },
      ],
    });
    let currentServerNote = noteA;
    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedNotesWorkspace([noteA], [noteA]);
    testState.client.setQueryData(['tasks', 'list', {}], [{ id: TASK_B_ID, title: 'Việc B', tainted: false }]);
    testState.notesGetImpl.mockImplementation(async () => currentServerNote);
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

    const pinDeferred = createDeferred<{ noteId: string; revision: number }>();
    const archiveDeferred = createDeferred<{ noteId: string; revision: number }>();
    const linkAddDeferred = createDeferred<{ noteId: string; linkId: string }>();
    const unlinkDeferred = createDeferred<{ noteId: string; linkId: string }>();
    testState.notesPinImpl.mockReturnValue(pinDeferred.promise);
    testState.notesArchiveImpl.mockReturnValue(archiveDeferred.promise);
    testState.notesLinkAddImpl.mockReturnValue(linkAddDeferred.promise);
    testState.notesLinkRemoveImpl.mockReturnValue(unlinkDeferred.promise);

    const { container } = await mountWithIntl(<NotesPage />);

    // 1a. Optimistic linkRemove inside Inspector Details tab -> immediately removes link, scoped rollback preserves concurrent autosave
    await act(async () => {
      container.querySelector('[data-testid="note-doc-details-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(container.querySelectorAll('[data-testid="note-link"]')).toHaveLength(1);
    await act(async () => {
      container.querySelector('[data-testid="unlink-record"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }])?.links).toHaveLength(0);

    // Concurrent autosave bumps note body & revision while linkRemove is in flight; rollback must preserve saved text & revision
    currentServerNote = { ...noteA, title: 'Ghi chú đã tự lưu', body: 'Nội dung mới đã lưu', revision: 4 };
    testState.client.setQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }], {
      ...currentServerNote,
      links: [],
    });

    await act(async () => {
      unlinkDeferred.reject(new Error('Unlink failed'));
      await flushAsyncMutation();
    });
    const afterUnlinkError = testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }]);
    expect(afterUnlinkError?.links).toHaveLength(1);
    expect(afterUnlinkError?.body).toBe('Nội dung mới đã lưu');
    expect(afterUnlinkError?.revision).toBe(4);
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Unlink failed'))).toBe(true);

    // 1b. Optimistic linkAdd -> immediately appends optimistic link, scoped rollback removes only temp link & preserves concurrent autosave
    await act(async () => {
      container.querySelector('[data-testid="add-record-link"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    const targetSelect = container.querySelector('[data-testid="record-link-target"]')!;
    await act(async () => {
      valueSetter.call(targetSelect, TASK_B_ID);
      targetSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await act(async () => {
      container.querySelector('[data-testid="record-link-save"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });
    const midLinks = testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }])?.links ?? [];
    expect(midLinks).toHaveLength(2);
    expect(midLinks.some((item) => item.id.startsWith('optimistic-') && item.targetId === TASK_B_ID)).toBe(true);

    currentServerNote = { ...currentServerNote, body: 'Lưu song song linkAdd', revision: 5 };
    testState.client.setQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }], (old) =>
      old ? { ...old, body: 'Lưu song song linkAdd', revision: 5 } : old,
    );
    await act(async () => {
      linkAddDeferred.reject(new Error('Link add failed'));
      await flushAsyncMutation();
    });
    const afterAddError = testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }]);
    expect(afterAddError?.links).toHaveLength(1);
    expect(afterAddError?.links[0]?.id).toBe(LINK_ID);
    expect(afterAddError?.body).toBe('Lưu song song linkAdd');
    expect(afterAddError?.revision).toBe(5);
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Link add failed'))).toBe(true);

    // 2. Optimistic Pin -> updates note & pinned list immediately, rolls back on error
    await act(async () => {
      container.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-pin-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }])?.pinned).toBe(true);
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'pinned' }])).toHaveLength(1);

    await act(async () => {
      pinDeferred.reject(new Error('Pin failed'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }])?.pinned).toBe(false);
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'pinned' }])).toHaveLength(0);
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Pin failed'))).toBe(true);

    // 3. Optimistic Archive -> updates note & mine/archived lists immediately, rolls back on error
    await act(async () => {
      container.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-archive-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }])?.archivedAt).not.toBeNull();
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'mine' }])).toHaveLength(0);
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'archived' }])).toHaveLength(1);

    await act(async () => {
      archiveDeferred.reject(new Error('Archive failed'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }])?.archivedAt).toBeNull();
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'mine' }])).toHaveLength(1);
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'archived' }])).toHaveLength(0);
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Archive failed'))).toBe(true);
  });

  it('guards against cross-org cache restores and cleared-entry resurrection on failed pin, unpin, archive, link, and embed mutations (#9331)', async () => {
    const enterTestOrg = async (nextSlug: string, seedFn?: () => void) => {
      await testState.client.cancelQueries();
      testState.client.clear();
      testState.currentOrg = nextSlug;
      testState.slug = nextSlug;
      seedFn?.();
    };

    const noteA = makeNote({
      id: NOTE_A_ID,
      title: 'Bí mật nội bộ Org A',
      pinned: false,
      links: [
        {
          id: LINK_ID,
          targetType: 'kernel.task',
          targetId: TASK_ID,
          createdAt: '2026-12-10T01:00:00.000Z',
          available: true,
        },
      ],
    });
    const noteB = makeSummary({ id: NOTE_B_ID, title: 'Ghi chú Org B' });

    // 1. Failed pin after Org A -> Org B switch never leaks Org A data into Org B or recreates cleared keys.
    testState.currentOrg = 'org-a';
    testState.slug = 'org-a';
    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedNotesWorkspace([noteA], [noteA], 'org-a');
    testState.client.setQueryData(['notes', 'search', { q: 'bí mật' }], [noteA]);
    const pinDeferred = createDeferred<{ noteId: string; revision: number }>();
    testState.notesPinImpl.mockReturnValue(pinDeferred.promise);

    const { container, renderNext } = await mountWithIntl(<NotesPage />);
    await act(async () => {
      container.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-pin-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'pinned' }])).toHaveLength(1);

    await enterTestOrg('org-b', () => {
      testState.client.setQueryData(['notes', 'list', { view: 'mine' }], [noteB]);
      testState.client.setQueryData(['notes', 'list', { view: 'pinned' }], []);
      testState.client.setQueryData(['notes', 'search', { q: 'bí mật' }], []);
    });

    await act(async () => {
      pinDeferred.reject(new Error('Pin failed cross-org'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }])).toBeUndefined();
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'mine' }])).toEqual([noteB]);
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'pinned' }])).toEqual([]);
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'search', { q: 'bí mật' }])).toEqual([]);
    expect(currentToasts().some((item) => item.message.includes('Pin failed cross-org'))).toBe(false);

    // 2. Rapid Org A -> Org B -> Org A switch (with fresh Org A server data) never restores stale pre-switch Org A snapshots.
    const noteAPinned = makeNote({ ...noteA, pinned: true });
    testState.search = { list: 'mine', note: NOTE_A_ID };
    await enterTestOrg('org-a', () => {
      seedNotesWorkspace([noteAPinned], [noteAPinned], 'org-a');
    });
    const unpinDeferred = createDeferred<{ noteId: string; revision: number }>();
    testState.notesUnpinImpl.mockReturnValue(unpinDeferred.promise);
    await renderNext(<NotesPage />);

    await act(async () => {
      container.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-pin-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });

    await enterTestOrg('org-b');
    const freshNoteAFetched = makeNote({ ...noteA, title: 'Bản mới từ máy chủ Org A', pinned: true, revision: 9 });
    await enterTestOrg('org-a', () => {
      seedNotesWorkspace([freshNoteAFetched], [freshNoteAFetched], 'org-a');
    });

    await act(async () => {
      unpinDeferred.reject(new Error('Stale unpin rejected'));
      await flushAsyncMutation();
    });
    const freshNoteState = testState.client.getQueryData<Note>(['notes', 'get', { noteId: NOTE_A_ID }]);
    expect(freshNoteState?.title).toBe('Bản mới từ máy chủ Org A');
    expect(freshNoteState?.revision).toBe(9);
    expect(freshNoteState?.pinned).toBe(true);
    expect(testState.client.getQueryData<NoteSummary[]>(['notes', 'list', { view: 'pinned' }])).toEqual([freshNoteAFetched]);
    expect(currentToasts().some((item) => item.message.includes('Stale unpin rejected'))).toBe(false);

    // 3. Clearing queryClient (simulating enterOrg()) before archive rejection never recreates cleared entries,
    // and archive success after switching to Org B never triggers navigation or toast in Org B.
    const archiveFailDeferred = createDeferred<{ noteId: string; revision: number }>();
    testState.notesArchiveImpl.mockReturnValueOnce(archiveFailDeferred.promise);
    await enterTestOrg('org-a', () => {
      seedNotesWorkspace([noteA], [noteA], 'org-a');
    });
    await renderNext(<NotesPage />);

    await act(async () => {
      container.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-archive-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });

    testState.client.clear();
    await act(async () => {
      archiveFailDeferred.reject(new Error('Archive failed after clear'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData(['notes', 'get', { noteId: NOTE_A_ID }])).toBeUndefined();
    expect(testState.client.getQueryData(['notes', 'list', { view: 'mine' }])).toBeUndefined();
    expect(testState.client.getQueryData(['notes', 'list', { view: 'archived' }])).toBeUndefined();
    expect(currentToasts().some((item) => item.message.includes('Archive failed after clear'))).toBe(false);

    const archiveSuccessDeferred = createDeferred<{ noteId: string; revision: number }>();
    testState.notesArchiveImpl.mockReturnValueOnce(archiveSuccessDeferred.promise);
    await enterTestOrg('org-a', () => {
      seedNotesWorkspace([noteA], [noteA], 'org-a');
    });
    await renderNext(<NotesPage />);
    testState.navigateImpl.mockClear();

    await act(async () => {
      container.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-archive-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });

    await enterTestOrg('org-b');
    await act(async () => {
      archiveSuccessDeferred.resolve({ noteId: NOTE_A_ID, revision: 2 });
      await flushAsyncMutation();
    });
    expect(testState.navigateImpl).not.toHaveBeenCalled();

    // 4. Failed linkRemove & linkAdd after Org A -> Org B or clear() never recreate cleared note cache.
    await enterTestOrg('org-a', () => {
      seedNotesWorkspace([noteA], [noteA], 'org-a');
      testState.client.setQueryData(['tasks', 'list', {}], [{ id: TASK_B_ID, title: 'Việc B', tainted: false }]);
    });
    const unlinkDeferred = createDeferred<{ noteId: string; linkId: string }>();
    const linkAddDeferred = createDeferred<{ noteId: string; linkId: string }>();
    testState.notesLinkRemoveImpl.mockReturnValue(unlinkDeferred.promise);
    testState.notesLinkAddImpl.mockReturnValue(linkAddDeferred.promise);
    await renderNext(<NotesPage />);

    await act(async () => {
      container.querySelector('[data-testid="note-doc-details-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="unlink-record"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });

    await enterTestOrg('org-b');
    await act(async () => {
      unlinkDeferred.reject(new Error('Unlink failed cross-org'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData(['notes', 'get', { noteId: NOTE_A_ID }])).toBeUndefined();
    expect(currentToasts().some((item) => item.message.includes('Unlink failed cross-org'))).toBe(false);

    await enterTestOrg('org-a', () => {
      seedNotesWorkspace([noteA], [noteA], 'org-a');
      testState.client.setQueryData(['tasks', 'list', {}], [{ id: TASK_B_ID, title: 'Việc B', tainted: false }]);
    });
    await renderNext(<NotesPage />);
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    await act(async () => {
      container.querySelector('[data-testid="add-record-link"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    const targetSelect = container.querySelector('[data-testid="record-link-target"]')!;
    await act(async () => {
      valueSetter.call(targetSelect, TASK_B_ID);
      targetSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await act(async () => {
      container.querySelector('[data-testid="record-link-save"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });

    testState.client.clear();
    await act(async () => {
      linkAddDeferred.reject(new Error('Link add failed after clear'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData(['notes', 'get', { noteId: NOTE_A_ID }])).toBeUndefined();
    expect(currentToasts().some((item) => item.message.includes('Link add failed after clear'))).toBe(false);

    // 5. NoteTaskEmbedCard status mutation protects Org B's shared resolveEmbeds key and cleared cache entries.
    const embedCacheKey = ['notes', 'resolveEmbeds', { taskIds: [TASK_ID], projectIds: [PROJECT_ID] }] as const;
    const taskOrgA = makeEmbeddedTask({ status: 'todo' });
    const taskOrgB = makeEmbeddedTask({ id: TASK_B_ID, title: 'Việc riêng Org B', taskKey: 'ORGB-1', status: 'todo' });
    const orgBEmbedSnapshot: NoteEmbedsResolveOutput = {
      tasks: { [TASK_B_ID]: taskOrgB },
      projects: {
        [PROJECT_ID]: {
          id: PROJECT_ID,
          name: 'Dự án Org B',
          status: 'active',
          healthStatus: 'on_track',
          targetOn: null,
          openTaskCount: 2,
          doneTaskCount: 0,
          totalTaskCount: 2,
          previewTasks: [{ id: TASK_B_ID, title: taskOrgB.title, status: 'todo', priority: 'high', due: null }],
        },
      },
    };

    await enterTestOrg('org-a', () => {
      testState.client.setQueryData<NoteEmbedsResolveOutput>(embedCacheKey, {
        tasks: { [TASK_ID]: taskOrgA },
        projects: {
          [PROJECT_ID]: {
            id: PROJECT_ID,
            name: 'Dự án Org A',
            status: 'active',
            healthStatus: 'on_track',
            targetOn: null,
            openTaskCount: 4,
            doneTaskCount: 1,
            totalTaskCount: 5,
            previewTasks: [{ id: TASK_ID, title: taskOrgA.title, status: 'todo', priority: 'high', due: null }],
          },
        },
      });
    });
    const embedDeferred = createDeferred<{ taskId: string; status: string }>();
    testState.tasksSetStatusImpl.mockReturnValueOnce(embedDeferred.promise);

    const embedMount = await mountWithIntl(<NoteTaskEmbedCard slug="org-a" task={taskOrgA} />);
    await act(async () => {
      embedMount.container
        .querySelector(`[data-testid="note-embed-task-status-select-${TASK_ID}"]`)!
        .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      embedMount.container
        .querySelector('[data-testid="note-embed-task-status-option-done"]')!
        .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<NoteEmbedsResolveOutput>(embedCacheKey)?.projects[PROJECT_ID]?.doneTaskCount).toBe(2);

    await enterTestOrg('org-b', () => {
      testState.client.setQueryData<NoteEmbedsResolveOutput>(embedCacheKey, orgBEmbedSnapshot);
    });
    await act(async () => {
      embedDeferred.reject(new Error('Embed status failed cross-org'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<NoteEmbedsResolveOutput>(embedCacheKey)).toEqual(orgBEmbedSnapshot);
    expect(currentToasts().some((item) => item.message.includes('Embed status failed cross-org'))).toBe(false);

    // Clearing queryClient before NoteTaskEmbedCard rejection never recreates cleared resolveEmbeds entry.
    const embedClearDeferred = createDeferred<{ taskId: string; status: string }>();
    testState.tasksSetStatusImpl.mockReturnValueOnce(embedClearDeferred.promise);
    await enterTestOrg('org-a', () => {
      testState.client.setQueryData<NoteEmbedsResolveOutput>(embedCacheKey, {
        tasks: { [TASK_ID]: taskOrgA },
        projects: {},
      });
    });
    await embedMount.renderNext(<NoteTaskEmbedCard slug="org-a" task={taskOrgA} />);
    await act(async () => {
      embedMount.container
        .querySelector(`[data-testid="note-embed-task-toggle-${TASK_ID}"]`)!
        .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushAsyncMutation();
    });
    testState.client.clear();
    await act(async () => {
      embedClearDeferred.reject(new Error('Embed status failed after clear'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData(embedCacheKey)).toBeUndefined();
    expect(currentToasts().some((item) => item.message.includes('Embed status failed after clear'))).toBe(false);

    // 6. Org switch occurring mid-await inside cancelQueries aborts onMutate without writing Org A data into Org B.
    const midAwaitDeferred = createDeferred<{ taskId: string; status: string }>();
    testState.tasksSetStatusImpl.mockReturnValueOnce(midAwaitDeferred.promise);
    await enterTestOrg('org-a', () => {
      testState.client.setQueryData<NoteEmbedsResolveOutput>(embedCacheKey, {
        tasks: { [TASK_ID]: taskOrgA },
        projects: {},
      });
    });
    await embedMount.renderNext(<NoteTaskEmbedCard slug="org-a" task={taskOrgA} />);
    const origCancelQueries = testState.client.cancelQueries.bind(testState.client);
    const cancelSpy = vi.spyOn(testState.client, 'cancelQueries').mockImplementationOnce(async (...args) => {
      await origCancelQueries(...args);
      testState.client.clear();
      testState.currentOrg = 'org-b';
      testState.slug = 'org-b';
      testState.client.setQueryData<NoteEmbedsResolveOutput>(embedCacheKey, orgBEmbedSnapshot);
    });
    try {
      await act(async () => {
        embedMount.container
          .querySelector(`[data-testid="note-embed-task-toggle-${TASK_ID}"]`)!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await flushAsyncMutation();
      });
      expect(testState.client.getQueryData<NoteEmbedsResolveOutput>(embedCacheKey)).toEqual(orgBEmbedSnapshot);
      await act(async () => {
        midAwaitDeferred.reject(new Error('Mid-await failure'));
        await flushAsyncMutation();
      });
      expect(testState.client.getQueryData<NoteEmbedsResolveOutput>(embedCacheKey)).toEqual(orgBEmbedSnapshot);
      expect(currentToasts().some((item) => item.message.includes('Mid-await failure'))).toBe(false);
    } finally {
      cancelSpy.mockRestore();
    }
  });

  it('preserves active notebook, tag, docKind, stack, visibility, and parent filters during optimistic pin/archive (#9331)', async () => {
    const notebooks: NotebookSummary[] = [
      {
        id: NOTEBOOK_1_ID,
        authorUserId: 'u-1',
        mine: true,
        editable: true,
        visibility: 'private',
        name: 'Sổ Kế hoạch',
        stackName: 'Ops',
        pinned: false,
        sortKey: '001',
        noteCount: 1,
        revision: 1,
        createdAt: '2026-12-10T01:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      },
      {
        id: NOTEBOOK_2_ID,
        authorUserId: 'u-1',
        mine: true,
        editable: true,
        visibility: 'private',
        name: 'Sổ Nhân sự',
        stackName: 'People',
        pinned: false,
        sortKey: '002',
        noteCount: 1,
        revision: 1,
        createdAt: '2026-12-10T01:00:00.000Z',
        updatedAt: '2026-12-10T01:00:00.000Z',
      },
    ];

    const matchingNote = makeNote({
      id: NOTE_A_ID,
      title: 'Ghi chú tài chính Q4',
      notebookId: NOTEBOOK_1_ID,
      tags: ['finance'],
      docKind: 'note',
      visibility: 'private',
      parentNoteId: null,
      pinned: false,
      archivedAt: null,
    });
    const otherNote = makeSummary({
      id: NOTE_B_ID,
      title: 'Ghi chú nhân sự đã ghim',
      notebookId: NOTEBOOK_2_ID,
      tags: ['hr'],
      docKind: 'sop',
      sopStatus: 'active',
      visibility: 'org',
      pinned: true,
    });

    // Unit checks for extractNoteListFilterFromKey & matchesNoteListFilter across oRPC and direct queryKey shapes.
    const orpcStyleKey = [['notes', 'list'], { input: { view: 'pinned', notebookId: NOTEBOOK_1_ID, tag: 'finance' }, type: 'query' }] as const;
    expect(extractNoteListFilterFromKey(orpcStyleKey)).toEqual({
      view: 'pinned',
      notebookId: NOTEBOOK_1_ID,
      tag: 'finance',
    });
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', notebookId: NOTEBOOK_1_ID, tag: 'finance', stackName: 'Ops' },
        { notebooks },
      ),
    ).toBe(true);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', notebookId: NOTEBOOK_2_ID },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', notebookId: 'unfiled' },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', tag: 'hr' },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', docKind: 'sop' },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', docType: 'sop' },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', stackName: 'People' },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', visibility: 'org' },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', parentId: NOTE_B_ID },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', customUnknownFilter: 'xyz' },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true, parentNoteId: NOTE_B_ID },
        { view: 'pinned', parentNoteId: NOTE_B_ID },
        { notebooks },
      ),
    ).toBe(true);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true, parentNoteId: NOTE_B_ID },
        { view: 'pinned', parentId: NOTE_A_ID, parentNoteId: NOTE_B_ID },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', target: { targetType: 'kernel.task', targetId: TASK_ID } },
        { notebooks },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...matchingNote, pinned: true },
        { view: 'pinned', target: { targetType: 'kernel.task', targetId: TASK_ID } },
        {
          notebooks,
          links: [{ targetType: 'kernel.task', targetId: TASK_ID }],
        },
      ),
    ).toBe(true);
    expect(
      matchesNoteListFilter(
        { ...otherNote, pinned: true, docKind: 'sop', sopStatus: 'active', reviewDueOn: '2026-12-10' },
        { view: 'pinned', sopStatus: 'review_due' },
        { notebooks, todayIso: '2026-12-16' },
      ),
    ).toBe(true);
    expect(
      matchesNoteListFilter(
        { ...otherNote, pinned: true, docKind: 'sop', sopStatus: 'active', reviewOverdue: true },
        { view: 'pinned', sopStatus: 'review_due' },
        { notebooks },
      ),
    ).toBe(true);
    expect(
      matchesNoteListFilter(
        { ...otherNote, pinned: true, docKind: 'sop', sopStatus: 'active', reviewOverdue: true },
        { view: 'pinned', sopStatus: 'review_due' },
        { notebooks, todayIso: '2026-12-16' },
      ),
    ).toBe(true);
    expect(
      matchesNoteListFilter(
        { ...otherNote, pinned: true, docKind: 'sop', sopStatus: 'active', reviewDueOn: '2026-12-20' },
        { view: 'pinned', sopStatus: 'review_due' },
        { notebooks, todayIso: '2026-12-16' },
      ),
    ).toBe(false);
    expect(
      matchesNoteListFilter(
        { ...otherNote, pinned: true, docKind: 'sop', sopStatus: 'draft' },
        { view: 'pinned', sopStatus: 'active' },
        { notebooks },
      ),
    ).toBe(false);

    // Pure list helper checks (including limit truncation)
    const pinnedOtherOnly = [otherNote];
    expect(
      applyOptimisticPinToNoteList(pinnedOtherOnly, matchingNote, true, { view: 'pinned', notebookId: NOTEBOOK_2_ID }, { notebooks }),
    ).toBe(pinnedOtherOnly);
    expect(
      applyOptimisticPinToNoteList(pinnedOtherOnly, matchingNote, true, { view: 'pinned', notebookId: NOTEBOOK_1_ID }, { notebooks }),
    ).toHaveLength(2);
    expect(
      applyOptimisticPinToNoteList(pinnedOtherOnly, matchingNote, true, { view: 'pinned', limit: 1 }, { notebooks }).map(
        (item) => item.id,
      ),
    ).toEqual([NOTE_A_ID]);
    expect(
      applyOptimisticArchiveToNoteList([], matchingNote, '2026-12-16T00:00:00.000Z', { view: 'archived', tag: 'hr' }, { notebooks }),
    ).toEqual([]);
    expect(
      applyOptimisticArchiveToNoteList([], matchingNote, '2026-12-16T00:00:00.000Z', { view: 'archived', tag: 'finance' }, { notebooks }),
    ).toHaveLength(1);

    // Full NotesPage DOM test with matching & non-matching filtered pinned/archived lists in queryClient.
    testState.search = { list: 'mine', note: NOTE_A_ID };
    seedNotesWorkspace([matchingNote], [matchingNote]);
    testState.client.setQueryData(['notes', 'notebooks', 'list', {}], {
      notebooks,
      allCount: 2,
      unfiledCount: 0,
    } satisfies NotebooksResponse);

    const kPinnedAll = ['notes', 'list', { view: 'pinned' }] as const;
    const kPinnedMatchingNbTag = ['notes', 'list', { view: 'pinned', notebookId: NOTEBOOK_1_ID, tag: 'finance' }] as const;
    const kPinnedOtherNb = ['notes', 'list', { view: 'pinned', notebookId: NOTEBOOK_2_ID }] as const;
    const kPinnedOtherTag = ['notes', 'list', { view: 'pinned', tag: 'hr' }] as const;
    const kPinnedSopOnly = ['notes', 'list', { view: 'pinned', docKind: 'sop' }] as const;
    const kPinnedOrgOnly = ['notes', 'list', { view: 'pinned', visibility: 'org' }] as const;
    const kPinnedParent = ['notes', 'list', { view: 'pinned', parentId: NOTE_B_ID }] as const;
    const kArchivedAll = ['notes', 'list', { view: 'archived' }] as const;
    const kArchivedMatching = ['notes', 'list', { view: 'archived', notebookId: NOTEBOOK_1_ID, tag: 'finance' }] as const;
    const kArchivedOtherNb = ['notes', 'list', { view: 'archived', notebookId: NOTEBOOK_2_ID }] as const;
    const kArchivedOtherTag = ['notes', 'list', { view: 'archived', tag: 'hr' }] as const;
    const kArchivedSopOnly = ['notes', 'list', { view: 'archived', docKind: 'sop' }] as const;

    testState.client.setQueryData(kPinnedAll, [otherNote]);
    testState.client.setQueryData(kPinnedMatchingNbTag, []);
    testState.client.setQueryData(kPinnedOtherNb, [otherNote]);
    testState.client.setQueryData(kPinnedOtherTag, [otherNote]);
    testState.client.setQueryData(kPinnedSopOnly, [otherNote]);
    testState.client.setQueryData(kPinnedOrgOnly, [otherNote]);
    testState.client.setQueryData(kPinnedParent, []);
    testState.client.setQueryData(kArchivedAll, []);
    testState.client.setQueryData(kArchivedMatching, []);
    testState.client.setQueryData(kArchivedOtherNb, []);
    testState.client.setQueryData(kArchivedOtherTag, []);
    testState.client.setQueryData(kArchivedSopOnly, []);

    const pinDeferred = createDeferred<{ noteId: string; revision: number }>();
    const archiveDeferred = createDeferred<{ noteId: string; revision: number }>();
    testState.notesPinImpl.mockReturnValue(pinDeferred.promise);
    testState.notesArchiveImpl.mockReturnValue(archiveDeferred.promise);

    const { container } = await mountWithIntl(<NotesPage />);

    // Trigger optimistic Pin -> only unfiltered and matching filtered pinned lists receive matchingNote
    await act(async () => {
      container.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-pin-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });

    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedAll)?.map((n) => n.id)).toEqual([NOTE_A_ID, NOTE_B_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedMatchingNbTag)?.map((n) => n.id)).toEqual([NOTE_A_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedOtherNb)?.map((n) => n.id)).toEqual([NOTE_B_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedOtherTag)?.map((n) => n.id)).toEqual([NOTE_B_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedSopOnly)?.map((n) => n.id)).toEqual([NOTE_B_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedOrgOnly)?.map((n) => n.id)).toEqual([NOTE_B_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedParent)).toEqual([]);

    await act(async () => {
      pinDeferred.reject(new Error('Pin rollback test'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedAll)?.map((n) => n.id)).toEqual([NOTE_B_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kPinnedMatchingNbTag)).toEqual([]);

    // Trigger optimistic Archive -> only unfiltered and matching filtered archived lists receive matchingNote
    await act(async () => {
      container.querySelector('[data-testid="note-doc-more-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-archive-btn"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      await flushAsyncMutation();
    });

    expect(testState.client.getQueryData<NoteSummary[]>(kArchivedAll)?.map((n) => n.id)).toEqual([NOTE_A_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kArchivedMatching)?.map((n) => n.id)).toEqual([NOTE_A_ID]);
    expect(testState.client.getQueryData<NoteSummary[]>(kArchivedOtherNb)).toEqual([]);
    expect(testState.client.getQueryData<NoteSummary[]>(kArchivedOtherTag)).toEqual([]);
    expect(testState.client.getQueryData<NoteSummary[]>(kArchivedSopOnly)).toEqual([]);

    await act(async () => {
      archiveDeferred.reject(new Error('Archive rollback test'));
      await flushAsyncMutation();
    });
    expect(testState.client.getQueryData<NoteSummary[]>(kArchivedAll)).toEqual([]);
    expect(testState.client.getQueryData<NoteSummary[]>(kArchivedMatching)).toEqual([]);
  });

  it('unlocks Editor from cold-load preview into write mode when me.get resolves while preserving manual Preview toggle and viewer lock (#9364)', async () => {
    const noteA = makeNote({
      id: NOTE_A_ID,
      title: 'Ghi chú cold-load',
      body: 'Nội dung cần sửa ngay',
      revision: 2,
    });
    testState.search = { list: 'mine', note: NOTE_A_ID };
    testState.notesUpdateImpl.mockResolvedValue({ noteId: NOTE_A_ID, revision: 3 });

    // 1. Cold load where notes.get is cached/resolved BEFORE me.get resolves (role === undefined on initial mount).
    const meDeferred = createDeferred<{
      userId: string;
      email: string;
      orgs: Array<{ orgId: string; slug: string; name: string; role: string }>;
    }>();
    testState.client.clear();
    testState.meGetImpl = () => meDeferred.promise;
    testState.client.setQueryData(['notes', 'notebooks', 'list', {}], {
      notebooks: [],
      allCount: 1,
      unfiledCount: 1,
    } satisfies NotebooksResponse);
    testState.client.setQueryData(['notes', 'list', { view: 'mine' }], [noteA]);
    testState.client.setQueryData(['notes', 'list', { view: 'shared' }], []);
    testState.client.setQueryData(['notes', 'list', { view: 'pinned' }], []);
    testState.client.setQueryData(['notes', 'list', { view: 'archived' }], []);
    testState.client.setQueryData(['notes', 'get', { noteId: NOTE_A_ID }], noteA);
    testState.client.setQueryData(['notes', 'backlinks', { noteId: NOTE_A_ID }], []);
    testState.client.setQueryData(['notes', 'outgoingLinks', { noteId: NOTE_A_ID }], []);

    const { container, renderNext } = await mountWithIntl(<NotesPage />);

    // While role === undefined, Editor stays safely read-only.
    expect(container.querySelector('input#note-title')).toBeNull();
    expect(container.querySelector('#note-body')).toBeNull();
    expect(container.querySelector('h2#note-title')?.textContent).toContain('Ghi chú cold-load');

    // Once me.get resolves with a writer role ('member'), Editor MUST automatically unlock into 'write' mode!
    await act(async () => {
      meDeferred.resolve({
        userId: 'u-1',
        email: 'member@example.com',
        orgs: [{ orgId: 'org-demo', slug: 'demo', name: 'demo', role: 'member' }],
      });
      await flushAsyncMutation();
    });

    // In FakeDomNode, React 19 initTextarea writes initial controlled <textarea> text to defaultValue
    // and writes subsequent updates to value.
    const readTextareaValue = (node: FakeDomNode | null): string =>
      node ? node.value || ((node as unknown as { defaultValue?: string }).defaultValue ?? '') : '';

    const titleInput = container.querySelector('#note-title');
    const bodyTextarea = container.querySelector('#note-body');
    expect(titleInput?.value).toBe('Ghi chú cold-load');
    expect(readTextareaValue(bodyTextarea)).toBe('Nội dung cần sửa ngay');

    // Manual Preview toggle MUST stick across subsequent renders/refetches until user switches back to Write!
    await act(async () => {
      container.querySelector('[data-testid="note-format-toggle"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-mode-preview"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(container.querySelector('#note-body')).toBeNull();
    expect(container.querySelector('[data-testid="note-mode-preview"]')?.getAttribute('aria-pressed')).toBe('true');

    // Simulate background refetch updating me.get / notes.get -> manual Preview stays preserved!
    await act(async () => {
      testState.client.setQueryData(['notes', 'get', { noteId: NOTE_A_ID }], {
        ...noteA,
        body: 'Nội dung cập nhật nhẹ',
        revision: 3,
      });
      await flushAsyncMutation();
    });
    await renderNext(<NotesPage />);
    expect(container.querySelector('#note-body')).toBeNull();
    expect(container.textContent).toContain('Nội dung cập nhật nhẹ');

    // Clicking Write returns to editable textarea.
    await act(async () => {
      container.querySelector('[data-testid="note-mode-write"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(readTextareaValue(container.querySelector('#note-body'))).toBe('Nội dung cập nhật nhẹ');

    // 2. Cold load via notes.list placeholder (loadingBody: true) while me.get is pending, then me.get resolves, then notes.get resolves.
    await domHarness.teardownScopedDom();
    const summaryB = makeSummary({ id: NOTE_B_ID, title: 'Ghi chú placeholder cold-load', revision: 4 });
    const fullB = makeNote({ ...summaryB, body: 'Thân bài B tải xong' });
    const meDeferred2 = createDeferred<{
      userId: string;
      email: string;
      orgs: Array<{ orgId: string; slug: string; name: string; role: string }>;
    }>();
    const noteBDeferred = createDeferred<Note>();
    testState.client.clear();
    testState.search = { list: 'mine', note: NOTE_B_ID };
    testState.meGetImpl = () => meDeferred2.promise;
    testState.notesGetImpl.mockReturnValue(noteBDeferred.promise);
    testState.client.setQueryData(['notes', 'notebooks', 'list', {}], {
      notebooks: [],
      allCount: 1,
      unfiledCount: 1,
    } satisfies NotebooksResponse);
    testState.client.setQueryData(['notes', 'list', { view: 'mine' }], [summaryB]);
    testState.client.setQueryData(['notes', 'list', { view: 'shared' }], []);
    testState.client.setQueryData(['notes', 'list', { view: 'pinned' }], []);
    testState.client.setQueryData(['notes', 'list', { view: 'archived' }], []);
    testState.client.setQueryData(['notes', 'backlinks', { noteId: NOTE_B_ID }], []);
    testState.client.setQueryData(['notes', 'outgoingLinks', { noteId: NOTE_B_ID }], []);

    const mount2 = await mountWithIntl(<NotesPage />);
    expect(mount2.container.querySelector('[data-testid="note-body-loading"]')).not.toBeNull();
    expect(mount2.container.querySelector('input#note-title')).toBeNull();
    expect(mount2.container.querySelector('h2#note-title')?.textContent).toContain('Ghi chú placeholder cold-load');

    await act(async () => {
      meDeferred2.resolve({
        userId: 'u-1',
        email: 'owner@example.com',
        orgs: [{ orgId: 'org-demo', slug: 'demo', name: 'demo', role: 'owner' }],
      });
      await flushAsyncMutation();
    });
    expect(mount2.container.querySelector('#note-title')?.value).toBe('Ghi chú placeholder cold-load');
    expect(mount2.container.querySelector('[data-testid="note-body-loading"]')).not.toBeNull();

    await act(async () => {
      noteBDeferred.resolve(fullB);
      await flushAsyncMutation();
    });
    expect(mount2.container.querySelector('[data-testid="note-body-loading"]')).toBeNull();
    expect(readTextareaValue(mount2.container.querySelector('#note-body'))).toBe('Thân bài B tải xong');

    // 3. Viewer role and trashed notes stay locked in read-only preview even after me.get resolves.
    await domHarness.teardownScopedDom();
    const meViewerDeferred = createDeferred<{
      userId: string;
      email: string;
      orgs: Array<{ orgId: string; slug: string; name: string; role: string }>;
    }>();
    const collabWiki = makeNote({
      id: NOTE_A_ID,
      title: 'Wiki chỉ xem với viewer',
      body: 'Chỉ đọc cho viewer',
      mine: false,
      visibility: 'org',
      editableByOrg: true,
    });
    testState.client.clear();
    testState.search = { list: 'shared', note: NOTE_A_ID };
    testState.meGetImpl = () => meViewerDeferred.promise;
    testState.client.setQueryData(['notes', 'notebooks', 'list', {}], {
      notebooks: [],
      allCount: 1,
      unfiledCount: 1,
    } satisfies NotebooksResponse);
    testState.client.setQueryData(['notes', 'list', { view: 'mine' }], []);
    testState.client.setQueryData(['notes', 'list', { view: 'shared' }], [collabWiki]);
    testState.client.setQueryData(['notes', 'list', { view: 'pinned' }], []);
    testState.client.setQueryData(['notes', 'list', { view: 'archived' }], []);
    testState.client.setQueryData(['notes', 'get', { noteId: NOTE_A_ID }], collabWiki);
    testState.client.setQueryData(['notes', 'backlinks', { noteId: NOTE_A_ID }], []);
    testState.client.setQueryData(['notes', 'outgoingLinks', { noteId: NOTE_A_ID }], []);

    const mountViewer = await mountWithIntl(<NotesPage />);
    await act(async () => {
      meViewerDeferred.resolve({
        userId: 'u-viewer',
        email: 'viewer@example.com',
        orgs: [{ orgId: 'org-demo', slug: 'demo', name: 'demo', role: 'viewer' }],
      });
      await flushAsyncMutation();
    });
    expect(mountViewer.container.querySelector('#note-body')).toBeNull();
    expect(mountViewer.container.querySelector('input#note-title')).toBeNull();
    expect(mountViewer.container.querySelector('h2#note-title')?.textContent).toContain('Wiki chỉ xem với viewer');
    expect(mountViewer.container.textContent).toContain('Chỉ đọc cho viewer');

    // Trashed note stays locked in preview even for owner.
    await domHarness.teardownScopedDom();
    const trashedNote = makeNote({
      id: NOTE_A_ID,
      title: 'Ghi chú trong thùng rác',
      body: 'Không được phép sửa',
      deletedAt: '2026-12-15T01:00:00.000Z',
    });
    testState.search = { list: 'trash', note: NOTE_A_ID };
    seedNotesWorkspace([], [trashedNote]);
    testState.client.setQueryData(['notes', 'list', { view: 'trash' }], [trashedNote]);
    const mountTrash = await mountWithIntl(<NotesPage />);
    expect(mountTrash.container.querySelector('#note-body')).toBeNull();
    expect(mountTrash.container.querySelector('input#note-title')).toBeNull();
    expect(mountTrash.container.querySelector('h2#note-title')?.textContent).toContain('Ghi chú trong thùng rác');
  });
});
