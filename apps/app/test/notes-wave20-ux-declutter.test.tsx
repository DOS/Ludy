// SPDX-License-Identifier: AGPL-3.0-only
// Wave 20 Slice 3 (#9020, Refs #9017): DOM & SSR tests for /notes Notion/Linear Docs Canvas declutter:
// Inspector closed by default, 4-tab slide-over Inspector, 1 calm top document bar, Share/Overflow/Manage popovers,
// progressive SOP disclosure, collapsible Aa format bar, slim workspace header, tree-first left rail, and EN/VI parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type Note,
  type NoteCommentItem,
  type NoteSopAckSummary,
  type NoteSummary,
  type NotebooksResponse,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { resolveEffectiveInspectorTab } from '../src/components/note-inspector-pane.tsx';
import { clearPendingNotesNav } from '../src/lib/notes-nav-prefs.ts';
import type { NotesSearch } from '../src/lib/notes.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const NOTE_ROOT_ID = '11111111-1111-4111-8111-111111111111';
const NOTE_SOP_CHILD_ID = '22222222-2222-4222-8222-222222222222';
const NB_ORG_ID = '33333333-3333-4333-8333-333333333333';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  search: {} as NotesSearch,
  pathname: '/demo/notes',
  searchStr: '',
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
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : [...path, {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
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
    useNavigate: () => () => Promise.resolve(),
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

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, useContext, useState } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: (v: string) => void }>({ value: '' });
  return {
    Tabs: ({ value, defaultValue, onValueChange, children }: { value?: string; defaultValue?: string; onValueChange?: (v: string) => void; children?: ReactNode }) => {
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
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return (
        <button type="button" role="tab" aria-selected={ctx.value === value} onClick={() => ctx.onValueChange?.(value)} {...rest}>
          {children}
        </button>
      );
    },
    TabsContent: ({ value, children, ...rest }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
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

const domHarness = createScopedDomHarness(() => {
  testState.client.clear();
  clearPendingNotesNav();
  testState.search = {};
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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
    createdAt: '2026-12-10T01:00:00.000Z',
    updatedAt: '2026-12-10T02:00:00.000Z',
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    ...makeNoteSummary({ id: NOTE_ROOT_ID, title: 'Ghi chú cá nhân gọn nhẹ', tags: ['nhanh'] }),
    body: '# Mục tiêu quý\n## Bước 1',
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
    notebooks: [
      {
        id: NB_ORG_ID,
        authorUserId: 'u-1',
        mine: true,
        editable: true,
        visibility: 'org',
        name: 'Sổ tay vận hành',
        stackName: 'Công ty',
        pinned: false,
        sortKey: 'a0',
        noteCount: 1,
        revision: 1,
        createdAt: '2026-12-10T01:00:00.000Z',
        updatedAt: '2026-12-10T02:00:00.000Z',
      },
    ],
    allCount: 2,
    unfiledCount: 1,
  };
  const sopSummary: NoteSummary = {
    ...makeNoteSummary({
      id: NOTE_SOP_CHILD_ID,
      title: 'SOP Xuất kho',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: NOTE_ROOT_ID,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-06-01',
      verifiedBy: 'u-1',
      verifiedByName: 'Chị Lan',
      tags: ['sop', 'kho'],
      pinned: true,
    }),
  };
  testState.client.setQueryData(['notes', 'notebooks', 'list', {}], notebooks);
  testState.client.setQueryData(['notes', 'list', { view: 'mine' }], [openNote, sopSummary]);
  testState.client.setQueryData(['notes', 'list', { view: 'shared' }], [sopSummary]);
  testState.client.setQueryData(['notes', 'get', { noteId: openNote.id }], openNote);
  testState.client.setQueryData(['notes', 'backlinks', { noteId: openNote.id }], []);
}

async function mountNotesPage(locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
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
  return container;
}

describe('Wave 20 Slice 3 (#9020): Notion/Linear Docs Canvas declutter', () => {
  it('hides Inspector, SOP chrome, breadcrumbs, and Aa format bar by default on a personal root note', async () => {
    const personalRoot = makeNote({ docKind: 'note', visibility: 'private', parentNoteId: null });
    testState.search = { list: 'mine', note: personalRoot.id };
    seedWorkspace(personalRoot);

    const container = await mountNotesPage('vi');

    // Inspector closed by default, format bar tucked behind Aa, zero SOP strip, no breadcrumbs on root personal note.
    expect(container.querySelector('[data-testid="note-doc-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-right-inspector"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-sop-control-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-breadcrumbs"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-format-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-doc-comments-btn"]')).toBeNull();

    // Borderless spacious canvas styling on title and body.
    const titleInput = container.querySelector('#note-title');
    const bodyTextarea = container.querySelector('#note-body');
    expect(titleInput?.getAttribute('class') ?? '').toContain('border-0');
    expect(titleInput?.getAttribute('class') ?? '').toContain('text-2xl');
    expect(bodyTextarea?.getAttribute('class') ?? '').toContain('min-h-[60vh]');
    expect(bodyTextarea?.getAttribute('class') ?? '').toContain('border-0');

    // Aa toggles Write/Split/Preview and formatting toolbar cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-format-toggle"]'));
    });
    expect(container.querySelector('[data-testid="note-format-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-mode-write"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-mode-split"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-mode-preview"]')).not.toBeNull();

    // Share popover exposes org sharing, public share link, and Comms share.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-share-popover-trigger"]'));
    });
    expect(container.querySelector('[data-testid="note-share-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-share-org-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-public-share-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-share-comms"]')).not.toBeNull();

    // Document ... overflow menu holds secondary actions including Promote to SOP, Reparent, Export, Print, History, Template, Delete.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-doc-more-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-doc-more-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-reparent-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-add-subpage-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-sop-promote-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-menu-standardize-sop"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-export-md"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-print-pdf"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-menu-version-history"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-menu-save-template"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-pin-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-archive-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-delete-btn"]')).not.toBeNull();
  });

  it('opens Tabbed Inspector directly from doc bar triggers and renders slim SOP strip + Manage popover on active SOPs', async () => {
    const activeSopChild = makeNote({
      id: NOTE_SOP_CHILD_ID,
      title: 'SOP Xuất kho',
      visibility: 'org',
      editableByOrg: true,
      parentNoteId: NOTE_ROOT_ID,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-06-01',
      verifiedBy: 'u-1',
      verifiedByName: 'Chị Lan',
    });
    testState.search = { list: 'shared', note: activeSopChild.id };
    seedWorkspace(activeSopChild);

    const comments: NoteCommentItem[] = [
      {
        id: 'c-1',
        noteId: activeSopChild.id,
        authorUserId: 'u-2',
        authorName: 'Anh Minh',
        parentCommentId: null,
        sectionHeading: 'Bước 1',
        body: 'Kiểm tra phiếu xuất.',
        mentionedUserIds: [],
        mentionedUsers: [],
        resolvedAt: null,
        resolvedBy: null,
        resolvedByName: null,
        createdAt: '2026-12-10T03:00:00.000Z',
        updatedAt: '2026-12-10T03:00:00.000Z',
      },
    ];
    const ackSummary: NoteSopAckSummary = {
      noteId: activeSopChild.id,
      currentRevision: 1,
      totalMembers: 3,
      acknowledgedCurrentCount: 1,
      acknowledgedOutdatedCount: 0,
      pendingCount: 2,
      myAck: {
        status: 'pending',
        acknowledgedRevision: null,
        acknowledgedAt: null,
      },
      members: [],
    };
    testState.client.setQueryData(['notes', 'comments', 'list', { noteId: activeSopChild.id }], comments);
    testState.client.setQueryData(['notes', 'sop', 'ackSummary', { noteId: activeSopChild.id }], ackSummary);

    const container = await mountNotesPage('vi');

    // Child note renders breadcrumbs in calm doc bar, plus slim SOP strip with inline ack and Manage trigger.
    expect(container.querySelector('[data-testid="note-breadcrumbs"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-sop-control-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-sop-ack-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-sop-manage-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-sop-cycle-90"]')).toBeNull();

    // Open Manage popover for SOP lifecycle controls.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-sop-manage-trigger"]'));
    });
    expect(container.querySelector('[data-testid="note-sop-manage-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-sop-status-select"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-sop-cycle-90"]')).not.toBeNull();

    // Comments trigger reflects open count (1) and opens Inspector on the Comments tab.
    const commentsTrigger = container.querySelector('[data-testid="note-doc-comments-btn"]');
    expect(commentsTrigger?.textContent).toContain('(1)');
    await act(async () => {
      clickNode(commentsTrigger);
    });
    expect(container.querySelector('[data-testid="notes-right-inspector"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-inspector-tab-comments"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="note-comments-panel"]')).not.toBeNull();

    // Clicking Outline switches tab to Outline TOC; Details switches to Metadata + Notebook + Backlinks; @Vy shows Vy + Standardize SOP.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-doc-outline-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-inspector-tab-outline"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="note-toc"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-doc-details-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-inspector-tab-details"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="note-notebook-select"]')).not.toBeNull();
    expect(container.querySelector('#note-tags')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-doc-vy-btn"]'));
    });
    expect(container.querySelector('[data-testid="note-inspector-tab-vy"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="note-vy-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-standardize-sop-btn"]')).not.toBeNull();

    // Close button dismisses the slide-over Inspector.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-inspector-close-btn"]'));
    });
    expect(container.querySelector('[data-testid="notes-right-inspector"]')).toBeNull();
  });

  it('orders tree before notebooks, keeps Scope/Filter compact, caps tree row status pills to max 1, and tucks notebook row actions', async () => {
    const note = makeNote({ docKind: 'note', visibility: 'org', editableByOrg: true, pinned: true, tainted: true });
    testState.search = { list: 'mine', note: note.id };
    seedWorkspace(note);

    const container = await mountNotesPage('vi');
    const rail = container.querySelector('[data-testid="notes-note-list"]')!;

    // Tree precedes NotebooksSidebar in DOM order inside the left rail.
    const treeEl = rail.querySelector('[data-testid="note-subpage-tree"]');
    const notebooksEl = rail.querySelector('[data-testid="notebooks-sidebar"]');
    expect(treeEl).not.toBeNull();
    expect(notebooksEl).not.toBeNull();
    expect(Boolean(treeEl!.compareDocumentPosition(notebooksEl!) & FakeDomNode.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // Compact Scope and Filter popovers replace inline view tabs, SOP bar, and tag chips.
    expect(container.querySelector('[data-testid="notes-scope-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-filter-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-sop-filter-bar"]')).toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-filter-trigger"]'));
    });
    expect(container.querySelector('[data-testid="notes-sop-filter-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-tag-filter-bar"]')).not.toBeNull();

    // Workspace header exposes compact New and ... overflow menus.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-new-menu-btn"]'));
    });
    expect(container.querySelector('[data-testid="notes-new-blank-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-new-from-template"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-daily-today-btn"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="notes-workspace-more-btn"]'));
    });
    expect(container.querySelector('[data-testid="notes-import-enex-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-vy-organize-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="notes-wiki-audit-btn"]')).not.toBeNull();

    // Tree rows render at most 1 status pill (here the SOP child renders only SOP badge, not Wiki + Pinned + Visibility).
    const rows = container.querySelectorAll('[data-testid="note-row"]');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const statusBadges = Array.from(row.querySelectorAll('[data-slot="badge"]')).filter(
        (b) => !b.getAttribute('data-testid')?.startsWith('note-subpages-count-'),
      );
      expect(statusBadges.length).toBeLessThanOrEqual(1);
    }

    // Notebook row actions sit behind hover/focus ... trigger rather than always-visible Edit/Delete buttons.
    const rowActionTrigger = container.querySelector(`[data-testid="notebook-actions-btn-${NB_ORG_ID}"]`);
    expect(rowActionTrigger).not.toBeNull();
    const rowActionWrapper = rowActionTrigger?.parentNode as FakeDomNode | null;
    expect(rowActionWrapper?.getAttribute('class') ?? '').toContain('md:group-hover:opacity-100');
    expect(container.querySelector(`[data-testid="notebook-edit-btn-${NB_ORG_ID}"]`)).toBeNull();
  });

  it('syncs effective inspector tab across note capabilities and scopes Escape when dismissing autocomplete', async () => {
    expect(resolveEffectiveInspectorTab('comments', { canShowOutline: true, canShowComments: false, canShowVy: true })).toBe('outline');
    expect(resolveEffectiveInspectorTab('comments', { canShowOutline: false, canShowComments: false, canShowVy: false })).toBe('details');
    expect(resolveEffectiveInspectorTab('vy', { canShowOutline: false, canShowComments: false, canShowVy: false })).toBe('details');
    expect(resolveEffectiveInspectorTab('comments', { canShowOutline: true, canShowComments: true, canShowVy: true })).toBe('comments');

    // Escape triggered while an editor autocomplete handled defaultPrevented leaves Inspector open.
    const openNote = makeNote({ visibility: 'org', editableByOrg: true });
    testState.search = { list: 'shared', note: openNote.id };
    seedWorkspace(openNote);
    const container = await mountNotesPage('vi');

    const keydownHandlers = new Set<(e: KeyboardEvent) => void>();
    const origAdd = globalThis.window.addEventListener;
    globalThis.window.addEventListener = ((type: string, fn: unknown, opts?: unknown) => {
      if (type === 'keydown' && typeof fn === 'function') {
        keydownHandlers.add(fn as (e: KeyboardEvent) => void);
      }
      origAdd.call(globalThis.window, type, fn as EventListenerOrEventListenerObject, opts as boolean);
    }) as typeof globalThis.window.addEventListener;

    await act(async () => {
      clickNode(container.querySelector('[data-testid="note-doc-outline-btn"]'));
    });
    expect(container.querySelector('[data-testid="notes-right-inspector"]')).not.toBeNull();
    expect(keydownHandlers.size).toBeGreaterThan(0);

    // Prevented Escape (e.g. from editor autocomplete) keeps Inspector open; unhandled Escape closes it.
    await act(async () => {
      for (const fn of keydownHandlers) fn({ key: 'Escape', defaultPrevented: true } as unknown as KeyboardEvent);
    });
    expect(container.querySelector('[data-testid="notes-right-inspector"]')).not.toBeNull();

    await act(async () => {
      for (const fn of keydownHandlers) fn({ key: 'Escape', defaultPrevented: false } as unknown as KeyboardEvent);
    });
    expect(container.querySelector('[data-testid="notes-right-inspector"]')).toBeNull();
  });

  it('maintains exact EN/VI i18n parity, zero em dashes, and zero assistant terminology across Wave 20 keys', () => {
    const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const next = prefix ? `${prefix}.${k}` : k;
          return v && typeof v === 'object' && !Array.isArray(v)
            ? flatten(v as Record<string, unknown>, next)
            : [next];
        })
        .sort();

    for (const key of ['rail', 'docBar', 'workspace', 'inspector', 'sop', 'notebooks'] as const) {
      expect(flatten(viMessages.notes[key] as unknown as Record<string, unknown>)).toEqual(
        flatten(en.notes[key] as unknown as Record<string, unknown>),
      );
    }

    const allNotesStrings = [...Object.values(viMessages.notes), ...Object.values(en.notes)];
    const serialized = JSON.stringify(allNotesStrings);
    expect(serialized).not.toContain('\u2014');
    expect(serialized.toLowerCase()).not.toContain('assistant');
    expect(serialized.toLowerCase()).not.toContain('trợ lý');
  });
});
