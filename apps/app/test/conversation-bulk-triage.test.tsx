// SPDX-License-Identifier: AGPL-3.0-only
// UI and shortcut tests for bulk triage toolbar, J/K/E shortcuts, and saved-reply merge fields (#9086).
import { act, type ReactElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONVERSATION_BULK_MAX, type ConversationDetail, type ConversationSummary } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { formatDateTime } from '../src/lib/format.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  split: false,
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  permissions: [] as string[],
  members: [
    { userId: 'u1', displayName: 'Minh', email: 'minh@example.com' },
    { userId: 'u2', displayName: 'Lan', email: 'lan@example.com' },
  ],
  items: [] as ConversationSummary[],
  bulkResolveCalls: [] as Array<{ conversationIds: string[]; action: 'resolve' | 'reopen' }>,
  bulkAssignCalls: [] as Array<{ conversationIds: string[]; assigneeUserId: string | null }>,
  resolveCalls: [] as Array<{ conversationId: string }>,
  bulkResolveResult: { done: [], skipped: [] } as { done: string[]; skipped: Array<{ conversationId: string; reason: 'not_allowed' | 'unchanged' | 'assignee_not_allowed' }> },
  bulkAssignResult: { done: [], skipped: [] } as { done: string[]; skipped: Array<{ conversationId: string; reason: 'not_allowed' | 'unchanged' | 'assignee_not_allowed' }> },
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'shop' }),
    Link: ({ children, to, className }: { children?: ReactNode; to: string; className?: string }) =>
      createElement('a', { href: to, className }, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

vi.mock('../src/lib/media.ts', () => ({
  INBOX_SPLIT_UP: '(min-width: 80rem)',
  useMediaQuery: () => testState.split,
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, useContext, useState } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: (v: string) => void }>({ value: '' });
  return {
    Tabs: ({ value, defaultValue, onValueChange, children }: { value?: string; defaultValue?: string; onValueChange?: (v: string) => void; children?: ReactNode }) => {
      const [internal, setInternal] = useState(defaultValue ?? '');
      const current = value ?? internal;
      const handleChange = (next: string) => {
        if (value === undefined) setInternal(next);
        onValueChange?.(next);
      };
      return (
        <TabsCtx.Provider value={{ value: current, onValueChange: handleChange }}>
          <div data-slot="tabs">{children}</div>
        </TabsCtx.Provider>
      );
    },
    TabsList: ({ children, className, ...rest }: { children?: ReactNode; className?: string } & Record<string, unknown>) => (
      <div role="tablist" className={className} {...rest}>
        {children}
      </div>
    ),
    TabsTrigger: ({ value, children, onClick, ...rest }: { value: string; children?: ReactNode; onClick?: (e: unknown) => void } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return (
        <button
          type="button"
          role="tab"
          aria-selected={ctx.value === value}
          {...rest}
          onClick={(e) => {
            onClick?.(e);
            ctx.onValueChange?.(value);
          }}
        >
          {children}
        </button>
      );
    },
    TabsContent: ({ value, keepMounted, children, ...rest }: { value: string; keepMounted?: boolean; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      const active = ctx.value === value;
      if (!active && !keepMounted) return null;
      return (
        <div role="tabpanel" hidden={!active} {...rest}>
          {children}
        </div>
      );
    },
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({ open: false, setOpen: () => undefined });
  return {
    Popover: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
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
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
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
  };
});

vi.mock('@ludy/ui/components/tooltip', async () => {
  const { cloneElement, isValidElement } = await import('react');
  return {
    TooltipProvider: ({ children }: { children?: ReactNode }) => children ?? null,
    Tooltip: ({ children }: { children?: ReactNode }) => children ?? null,
    TooltipTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) =>
      isValidElement(render) ? cloneElement(render as ReactElement<Record<string, unknown>>, rest, children) : <span {...rest}>{children}</span>,
    TooltipContent: () => null,
  };
});

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: (_live: boolean, fallback: number) => fallback,
  SAFETY_POLL_MS: 120_000,
}));

vi.mock('../src/lib/use-document-visible.ts', () => ({
  isDocumentVisible: () => true,
  useDocumentVisible: () => true,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'social'], channels: { oauth: [], sandbox: false } }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = [...path, opts?.input ?? {}];
            if (path.join('.') === 'org.get') {
              return {
                queryKey: key,
                queryFn: async () => ({
                  role: testState.role,
                  permissions: testState.permissions,
                  members: testState.members,
                  conversationAddress: null,
                }),
              };
            }
            if (path.join('.') === 'me.get') {
              return { queryKey: key, queryFn: async () => ({ userId: 'u1' }) };
            }
            if (path.join('.') === 'channels.list') {
              return {
                queryKey: key,
                queryFn: async () => [{ id: 'ch1', provider: 'sandbox', displayName: 'Shop', status: 'active' }],
              };
            }
            if (path.join('.') === 'conversations.counts') {
              return { queryKey: key, queryFn: async () => ({ new: testState.items.length, pending: 0, resolved: 0, unread: 0 }) };
            }
            if (path.join('.') === 'conversations.get') {
              const convId = (opts?.input as { conversationId?: string } | undefined)?.conversationId ?? id(1);
              return {
                queryKey: key,
                queryFn: async () => ({
                  conversation: testState.items.find((c) => c.id === convId) ?? testState.items[0] ?? makeSummary(convId),
                  messages: [],
                  notes: [],
                  parentId: null,
                  reply: { allowed: true, reason: null },
                  gap: null,
                  draft: null,
                  suggestions: [],
                  others: [],
                  shareConsent: null,
                  savedReplyContext: { companyName: null, nextBookingAt: null, openDealTitle: null },
                }),
              };
            }
            if (path.join('.') === 'conversations.tasks') {
              return { queryKey: key, queryFn: async () => ({ tasks: [] }) };
            }
            if (path.join('.') === 'conversations.savedReplies') {
              return { queryKey: key, queryFn: async () => ({ replies: [] }) };
            }
            if (path.join('.') === 'conversations.autoDraft') {
              return { queryKey: key, queryFn: async () => ({ autoDraft: false }) };
            }
            if (path.join('.') === 'chart.get') {
              return { queryKey: key, queryFn: async () => ({ positions: [] }) };
            }
            if (path.join('.') === 'email.topics') {
              return { queryKey: key, queryFn: async () => ({ topics: [] }) };
            }
            if (path.join('.') === 'crm.deals.list') {
              return { queryKey: key, queryFn: async () => ({ deals: [] }) };
            }
            return { queryKey: key, queryFn: async () => ({}) };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts?: { input?: unknown; getNextPageParam?: unknown }) => ({
            queryKey: [...path, typeof opts?.input === 'function' ? (opts.input as (cursor: undefined) => unknown)(undefined) : (opts?.input ?? {})],
            initialPageParam: undefined,
            getNextPageParam: (typeof opts?.getNextPageParam === 'function' ? opts.getNextPageParam : () => undefined) as (
              lastPage: unknown,
            ) => unknown,
            queryFn: async () => ({ conversations: testState.items, more: false }),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    client: {
      conversations: {
        bulkResolve: async (input: { conversationIds: string[]; action: 'resolve' | 'reopen' }) => {
          testState.bulkResolveCalls.push(input);
          return testState.bulkResolveResult;
        },
        bulkAssign: async (input: { conversationIds: string[]; assigneeUserId: string | null }) => {
          testState.bulkAssignCalls.push(input);
          return testState.bulkAssignResult;
        },
        resolve: async (input: { conversationId: string }) => {
          testState.resolveCalls.push(input);
          return { conversationId: input.conversationId };
        },
        markRead: async ({ conversationId }: { conversationId: string }) => ({ conversationId }),
        contactMatches: async () => ({ ai: 'off', candidates: [] }),
        composing: async () => ({ marked: false }),
      },
    },
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

function patchDomGlobals(body: FakeDomNode): () => void {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, { had: boolean; value: unknown }>();
  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, { had: key in globalThis, value: g[key] });
    g[key] = value;
  };
  setGlobal('scrollTo', () => undefined);
  setGlobal('scrollY', 0);
  setGlobal('getComputedStyle', () => ({
    overflowY: 'visible',
    direction: 'ltr',
    animationName: 'none',
    animationDuration: '0s',
    transitionDuration: '0s',
    getPropertyValue: (prop: string) =>
      prop === 'animation-name'
        ? 'none'
        : prop === 'animation-duration' || prop === 'transition-duration'
          ? '0s'
          : '',
  }));
  const doc = g.document as Record<string, unknown>;
  doc.oninput = null;
  doc.onchange = null;
  doc.querySelector = (selector: string) => body.querySelector(selector);
  doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);
  return () => {
    for (const [key, entry] of saved) {
      if (entry.had) g[key] = entry.value;
      else delete g[key];
    }
  };
}

const bootstrapHarness = createScopedDomHarness();
const bootstrapBody = bootstrapHarness.installScopedDom();
const restoreBootstrap = patchDomGlobals(bootstrapBody);
const { createRoot } = await import('react-dom/client');
const { replyTextFor, SavedRepliesManager } = await import('../src/components/conversation-drafts.tsx');
const {
  BULK_UNASSIGNED_VALUE,
  InboxScreen,
  hasBlockingShortcutOverlay,
  isShortcutEditableTarget,
  parseBulkAssignTarget,
  resolveInboxShortcut,
  selectVisibleIds,
  toggleSelectedId,
} = await import('../src/components/conversation-inbox-screen.tsx');
restoreBootstrap();
await bootstrapHarness.teardownScopedDom();

const makeSummary = (id: string, over: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id,
  kind: 'comment_thread',
  status: 'new',
  channel: { connectionId: 'ch1', provider: 'sandbox', displayName: 'Shop' },
  postId: 'post-1',
  contact: { identityId: `ct-${id}`, displayName: `Khách ${id}`, idTail: 'ab12', partyId: null, partyName: null },
  assigneeUserId: null,
  lastSeq: 1,
  lastMessageAt: '2026-12-15T10:00:00.000Z',
  lastInboundAt: '2026-12-15T10:00:00.000Z',
  replyWindowUntil: null,
  preview: `Tin ${id}`,
  unread: false,
  composing: [],
  intent: null,
  ...over,
});

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe('bulk selection helpers and saved-reply merge fields (#9086)', () => {
  it('caps selectVisibleIds and toggleSelectedId at CONVERSATION_BULK_MAX (50)', () => {
    const visible = Array.from({ length: 65 }, (_, i) => ({ id: id(i + 1) }));
    const selected = selectVisibleIds(new Set(), visible);
    expect(selected.size).toBe(CONVERSATION_BULK_MAX);
    expect(selected.has(id(1))).toBe(true);
    expect(selected.has(id(50))).toBe(true);
    expect(selected.has(id(51))).toBe(false);

    // Adding a 51st id via toggleSelectedId is ignored, while toggling an existing id removes it.
    expect(toggleSelectedId(selected, id(51)).size).toBe(50);
    const toggledOff = toggleSelectedId(selected, id(1));
    expect(toggledOff.size).toBe(49);
    expect(toggledOff.has(id(1))).toBe(false);
    expect(parseBulkAssignTarget('')).toBeUndefined();
    expect(parseBulkAssignTarget(BULK_UNASSIGNED_VALUE)).toBeNull();
    expect(parseBulkAssignTarget('u2')).toBe('u2');
  });

  it('interpolates contact, company, next booking time, and open deal title in replyTextFor and reveals hints via InfoPopover in both languages', async () => {
    const bookingIso = '2026-12-20T07:30:00.000Z';
    const detail = {
      conversation: {
        id: id(1),
        kind: 'direct',
        status: 'new',
        channel: { connectionId: 'ch1', provider: 'sandbox', displayName: 'Shop' },
        postId: null,
        contact: { identityId: 'i1', displayName: 'mai.99', idTail: 'ab12', partyId: 'p1', partyName: 'Chị Mai' },
        assigneeUserId: null,
        lastSeq: 1,
        lastMessageAt: null,
        lastInboundAt: null,
        replyWindowUntil: null,
        preview: '',
        unread: false,
        composing: [],
        intent: null,
      },
      savedReplyContext: {
        companyName: 'Công ty Bình Minh',
        nextBookingAt: bookingIso,
        openDealTitle: 'Gói Enterprise <script>',
      },
    } as unknown as ConversationDetail;

    const filledVi = replyTextFor('Chào {tên} từ {công_ty}, hẹn {lịch_hẹn} về {cơ_hội}.', detail, { locale: 'vi' });
    expect(filledVi).toContain('Chào Chị Mai từ Công ty Bình Minh');
    expect(filledVi).toContain(formatDateTime(bookingIso, 'vi'));
    expect(filledVi).toContain('Gói Enterprise <script>');

    const unlinkedDetail = {
      ...detail,
      conversation: {
        ...detail.conversation,
        contact: { identityId: null, displayName: null, idTail: 'ab12', partyId: null, partyName: null },
      },
      savedReplyContext: undefined,
    } as unknown as ConversationDetail;
    const dropped = replyTextFor('Chào {tên} ({công_ty}), lịch {lịch_hẹn} cho {cơ_hội}.', unlinkedDetail);
    expect(dropped).toBe('Chào, lịch cho.');
    expect(dropped).not.toMatch(/[{}]/);

    const viHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SavedRepliesManager canWrite />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(viHtml).toContain('data-slot="info-popover-trigger"');
    expect(viHtml).not.toContain('data-testid="saved-reply-name-hint"');

    const localHarness = createScopedDomHarness();
    for (const locale of ['vi', 'en'] as const) {
      const body = localHarness.installScopedDom();
      const restore = patchDomGlobals(body);
      try {
        const container = new FakeDomNode(1, 'div');
        body.appendChild(container);
        const root = createRoot(container as unknown as Element);
        localHarness.setMountedRoot(root);
        await act(async () => {
          root.render(
            <QueryClientProvider client={testState.qc}>
              <IntlProvider locale={locale} messages={catalog(locale)}>
                <SavedRepliesManager canWrite />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
        await act(async () => {
          for (let i = 0; i < 4; i += 1) await Promise.resolve();
        });
        const trigger = container.querySelector('[data-slot="info-popover-trigger"]');
        expect(trigger).not.toBeNull();
        expect(container.querySelector('[data-testid="saved-reply-name-hint"]')).toBeNull();
        await act(async () => {
          trigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        const openedHtml = container.textContent;
        expect(container.querySelector('[data-testid="saved-reply-name-hint"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="saved-reply-merge-hint"]')).not.toBeNull();
        expect(openedHtml).toContain('{công_ty}');
        expect(openedHtml).toContain('{lịch_hẹn}');
        expect(openedHtml).toContain('{cơ_hội}');
      } finally {
        restore();
        await localHarness.teardownScopedDom();
      }
    }
  });

  it('guards J/K/E shortcuts across input, textarea, select, contenteditable, modifiers, IME, covered state, and overlays', () => {
    const base = {
      key: 'j',
      covered: false,
      activated: true,
      editable: false,
      hasBlockingOverlay: false,
      canWrite: true,
      itemIds: [id(1), id(2), id(3)],
      openId: id(1),
      activeCanResolve: true,
    };
    expect(resolveInboxShortcut(base)).toEqual({ type: 'open', conversationId: id(2) });
    expect(resolveInboxShortcut({ ...base, key: 'J', openId: id(2) })).toEqual({ type: 'open', conversationId: id(3) });
    expect(resolveInboxShortcut({ ...base, key: 'j', openId: id(3) })).toBeNull();
    expect(resolveInboxShortcut({ ...base, key: 'k', openId: id(2) })).toEqual({ type: 'open', conversationId: id(1) });
    expect(resolveInboxShortcut({ ...base, key: 'k', openId: id(1) })).toBeNull();
    expect(resolveInboxShortcut({ ...base, key: 'e' })).toEqual({ type: 'resolve', conversationId: id(1) });
    expect(resolveInboxShortcut({ ...base, key: 'e', canWrite: false })).toBeNull();
    expect(resolveInboxShortcut({ ...base, key: 'e', activeCanResolve: false })).toBeNull();
    for (const guard of [
      { covered: true },
      { activated: false },
      { editable: true },
      { hasBlockingOverlay: true },
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
      { isComposing: true },
      { keyCode: 229 },
    ]) {
      expect(resolveInboxShortcut({ ...base, ...guard })).toBeNull();
    }

    for (const tag of ['input', 'textarea', 'select']) {
      const node = new FakeDomNode(1, tag);
      expect(isShortcutEditableTarget(node as unknown as EventTarget, null)).toBe(true);
      expect(isShortcutEditableTarget(null, node)).toBe(true);
    }
    const editableDiv = new FakeDomNode(1, 'div');
    editableDiv.setAttribute('contenteditable', 'true');
    const nestedSpan = new FakeDomNode(1, 'span');
    editableDiv.appendChild(nestedSpan);
    expect(isShortcutEditableTarget(nestedSpan as unknown as EventTarget, null)).toBe(true);

    const button = new FakeDomNode(1, 'button');
    expect(isShortcutEditableTarget(button as unknown as EventTarget, button)).toBe(false);

    const dialogDocBody = new FakeDomNode(1, 'body');
    const dialog = new FakeDomNode(1, 'div');
    dialog.setAttribute('role', 'dialog');
    dialogDocBody.appendChild(dialog);
    expect(hasBlockingShortcutOverlay({ body: dialogDocBody } as unknown as Document)).toBe(true);
    expect(hasBlockingShortcutOverlay({ body: new FakeDomNode(1, 'body') } as unknown as Document)).toBe(false);
  });
});

describe('InboxScreen mounted bulk triage & keyboard shortcuts (#9086)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.split = false;
    testState.role = 'owner';
    testState.permissions = [];
    testState.items = [makeSummary(id(1)), makeSummary(id(2)), makeSummary(id(3))];
    testState.bulkResolveCalls = [];
    testState.bulkAssignCalls = [];
    testState.resolveCalls = [];
    testState.bulkResolveResult = { done: [id(1), id(2), id(3)], skipped: [] };
    testState.bulkAssignResult = { done: [id(1), id(2), id(3)], skipped: [] };
    testState.qc.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  const flush = async () => {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      await new Promise<void>((r) => setTimeout(r, 15));
    });
  };

  it('mounts selection bar and sticky bulk toolbar for writers, executes bulk resolve/reopen/assign, and hides controls for viewers', async () => {
    const body = domHarness.installScopedDom();
    const restoreDomGlobals = patchDomGlobals(body);
    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

    let searchState: Record<string, unknown> = {};
    const renderApp = async (status?: 'new' | 'resolved') => {
      searchState = status ? { status } : {};
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <InboxScreen
                search={searchState}
                onSearch={(next) => {
                  searchState = next as Record<string, unknown>;
                }}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
    };

    // 1. When 0 conversations are selected, neither the selection bar nor the shortcuts hint eats vertical space (#13677).
    await renderApp('new');
    expect(container.querySelectorAll('[data-testid="conversation-select"]')).toHaveLength(3);
    expect(container.querySelector('[data-testid="inbox-selection-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-bulk-select-visible"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-shortcuts-hint"]')).toBeNull();

    // Ticking 1 checkbox reveals the active selection bar (with Select all visible / Clear) and sticky action bar.
    await act(async () => {
      container.querySelector('[data-testid="conversation-select"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="inbox-selection-bar"]')).not.toBeNull();
    const selectVisibleBtn = container.querySelector('[data-testid="inbox-bulk-select-visible"]');
    expect(selectVisibleBtn).not.toBeNull();
    expect(container.querySelector('[data-testid="inbox-bulk-clear-top"]')).not.toBeNull();

    await act(async () => {
      selectVisibleBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="inbox-bulk-bar"]')).not.toBeNull();

    const bulkResolveBtn = container.querySelector('[data-testid="inbox-bulk-resolve"]');
    expect(bulkResolveBtn).not.toBeNull();
    await act(async () => {
      bulkResolveBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();

    expect(testState.bulkResolveCalls).toEqual([{ conversationIds: [id(1), id(2), id(3)], action: 'resolve' }]);
    const resultBanner = container.querySelector('[data-testid="inbox-bulk-result"]');
    const feedbackText = resultBanner?.textContent ?? '';
    expect(feedbackText).toContain('3');
    const dismissClass = resultBanner?.querySelector('button')?.className ?? '';
    expect(dismissClass).toContain('max-sm:min-w-11');
    expect(dismissClass).toContain('pointer-coarse:min-w-11');

    // 2. Partial skip case via bulk assign.
    testState.bulkAssignResult = { done: [id(1)], skipped: [{ conversationId: id(2), reason: 'assignee_not_allowed' }] };
    const firstCheckbox = container.querySelector('[data-testid="conversation-select"]')!;
    await act(async () => {
      firstCheckbox.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const assignSelect = container.querySelector('[data-testid="inbox-bulk-assign"]')!;
    await act(async () => {
      for (const opt of assignSelect.options) opt.selected = opt.value === 'u2';
      assignSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    const applyAssignBtn = container.querySelector('[data-testid="inbox-bulk-assign-apply"]')!;
    await act(async () => {
      applyAssignBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(testState.bulkAssignCalls).toEqual([{ conversationIds: [id(1)], assigneeUserId: 'u2' }]);
    expect(container.querySelector('[data-testid="inbox-bulk-result"]')?.textContent ?? '').toContain('1');

    // 3. Resolved tab hides selection bar at 0 selected, reveals it on tick, and offers bulk reopen instead of resolve.
    await renderApp('resolved');
    expect(container.querySelector('[data-testid="inbox-selection-bar"]')).toBeNull();
    await act(async () => {
      container.querySelector('[data-testid="conversation-select"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      container.querySelector('[data-testid="inbox-bulk-select-visible"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="inbox-bulk-resolve"]')).toBeNull();
    const reopenBtn = container.querySelector('[data-testid="inbox-bulk-reopen"]');
    expect(reopenBtn).not.toBeNull();
    await act(async () => {
      reopenBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(testState.bulkResolveCalls.at(-1)).toEqual({ conversationIds: [id(1), id(2), id(3)], action: 'reopen' });

      // 4. Viewer sees zero checkboxes and zero selection controls (remount fresh so org.get refetches viewer role cleanly).
      await act(async () => {
        root.unmount();
      });
      testState.role = 'viewer';
      testState.qc.clear();
      const viewerContainer = new FakeDomNode(1, 'div');
      body.appendChild(viewerContainer);
      const viewerRoot = createRoot(viewerContainer as unknown as Element);
      domHarness.setMountedRoot(viewerRoot);
      await act(async () => {
        viewerRoot.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <InboxScreen search={{ status: 'new' }} onSearch={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
      expect(viewerContainer.querySelectorAll('[data-testid="conversation-select"]')).toHaveLength(0);
      expect(viewerContainer.querySelector('[data-testid="inbox-selection-bar"]')).toBeNull();
    } finally {
      restoreDomGlobals();
    }
  });

  it('dispatches J/K/E shortcuts on window while blocking typing targets and overlays', async () => {
    testState.split = true;
    const body = domHarness.installScopedDom();
    const restoreDomGlobals = patchDomGlobals(body);
    try {
      const winKeydown = new Set<(e: unknown) => void>();
      const origAdd = window.addEventListener;
      const origRemove = window.removeEventListener;
      window.addEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === 'keydown' && typeof fn === 'function') winKeydown.add(fn as (e: unknown) => void);
        return origAdd.call(window, type, fn, opts);
      };
      window.removeEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
        if (type === 'keydown' && typeof fn === 'function') winKeydown.delete(fn as (e: unknown) => void);
        return origRemove.call(window, type, fn, opts);
      };

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      let currentSearch: Record<string, unknown> = { c: id(1) };
      const rerender = async () => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={testState.qc}>
              <IntlProvider locale="vi" messages={catalog('vi')}>
                <InboxScreen
                  search={currentSearch}
                  onSearch={(next) => {
                    currentSearch = next as Record<string, unknown>;
                  }}
                />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
        await flush();
      };
      await rerender();

      const dispatchWinKey = async (key: string, target: FakeDomNode | null = null, extra: Record<string, unknown> = {}) => {
        let prevented = false;
        await act(async () => {
          for (const fn of winKeydown) {
            fn({
              key,
              target: target ?? body,
              preventDefault: () => {
                prevented = true;
              },
              ...extra,
            });
          }
        });
        return prevented;
      };

      // Duplicate inline #inbox-search is removed in favor of global Cmd+K (#13449); typing inside any editable input never fires J/K/E.
      expect(container.querySelector('#inbox-search')).toBeNull();
      const editableInput = new FakeDomNode(1, 'input');
      container.appendChild(editableInput);
      expect(await dispatchWinKey('j', editableInput)).toBe(false);
      expect(currentSearch.c).toBe(id(1));
      container.removeChild(editableInput);

      // J moves to thread 2; K moves back to thread 1; E resolves thread 1.
      expect(await dispatchWinKey('j')).toBe(true);
      expect(currentSearch.c).toBe(id(2));
      await rerender();

      expect(await dispatchWinKey('k')).toBe(true);
      expect(currentSearch.c).toBe(id(1));
      await rerender();

      // When InboxScreen runs `e`, `invalidateQueries` triggers `conversations.get`, keeping our updated mock safe.
      expect(await dispatchWinKey('e')).toBe(true);
      await flush();
      expect(testState.resolveCalls).toEqual([{ conversationId: id(1) }]);

      // Open overlay blocks J/K/E cleanly.
      const dialog = new FakeDomNode(1, 'div');
      dialog.setAttribute('role', 'dialog');
      body.appendChild(dialog);
      expect(await dispatchWinKey('j')).toBe(false);
      expect(currentSearch.c).toBe(id(1));

      // Narrow list view (!split && !reading) ignores E even if an item was auto-selected in search/openId.
      body.removeChild(dialog);
      await act(async () => {
        root.unmount();
      });
      testState.split = false;
      const listContainer = new FakeDomNode(1, 'div');
      body.appendChild(listContainer);
      const listRoot = createRoot(listContainer as unknown as Element);
      domHarness.setMountedRoot(listRoot);
      currentSearch = {};
      await act(async () => {
        listRoot.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <InboxScreen
                search={currentSearch}
                onSearch={(next) => {
                  currentSearch = next as Record<string, unknown>;
                }}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
      expect(await dispatchWinKey('e')).toBe(false);
      expect(testState.resolveCalls).toHaveLength(1);
    } finally {
      restoreDomGlobals();
    }
  });
});
