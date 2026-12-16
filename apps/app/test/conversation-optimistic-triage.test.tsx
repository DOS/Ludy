// SPDX-License-Identifier: AGPL-3.0-only
// Optimistic triage updates, rollback on failure, primitive consolidation, container/CV/scroll-fade classes,
// and Inbox mobile tap targets (#9224).
import { act, type ReactElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationDetail, ConversationMessage, ConversationSummary, SavedReplyView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  split: true,
  items: [] as ConversationSummary[],
  details: new Map<string, ConversationDetail>(),
  savedReplies: [] as SavedReplyView[],
  members: [
    { userId: 'u1', displayName: 'Minh', email: 'minh@example.com' },
    { userId: 'u2', displayName: 'Lan', email: 'lan@example.com' },
  ],
  parties: [{ id: 'p1', name: 'Công ty An Khang', taxCode: '0301234567' }],
  resolveHandler: null as null | ((input: { conversationId: string }) => Promise<unknown>),
  reopenHandler: null as null | ((input: { conversationId: string }) => Promise<unknown>),
  assignHandler: null as null | ((input: { conversationId: string; assigneeUserId: string | null }) => Promise<unknown>),
  bulkResolveHandler: null as null | ((input: { conversationIds: string[]; action: 'resolve' | 'reopen' }) => Promise<{ done: string[]; skipped: never[] }>),
  bulkAssignHandler: null as null | ((input: { conversationIds: string[]; assigneeUserId: string | null }) => Promise<{ done: string[]; skipped: never[] }>),
  createSavedReplyHandler: null as null | ((input: { title: string; body: string; keywords: string[] }) => Promise<{ id: string }>),
  updateSavedReplyHandler: null as null | ((input: { id: string; title: string; body: string; keywords: string[] }) => Promise<{ id: string }>),
  deleteSavedReplyHandler: null as null | ((input: { id: string }) => Promise<{ id: string }>),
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

vi.mock('../src/lib/media.ts', () => ({
  INBOX_SPLIT_UP: '(min-width: 80rem)',
  useMediaQuery: () => testState.split,
}));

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
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'social', 'crm'], channels: { oauth: [], sandbox: false } }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'social', 'crm'],
}));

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

vi.mock('../src/components/contact-deals.tsx', () => ({
  ContactDeals: () => <div data-testid="contact-deals-stub" />,
}));

vi.mock('../src/components/contact-profile-suggestions.tsx', () => ({
  ContactProfileSuggestions: () => null,
}));

vi.mock('../src/components/roadmap-signal-modal.tsx', () => ({
  RoadmapSignalModal: () => null,
}));

vi.mock('../src/components/send-to-triage-dialog.tsx', () => ({
  SendToTriageDialog: () => null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = [...path, opts?.input ?? {}];
            const route = path.join('.');
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'org.get') {
                  return { role: 'owner', permissions: [], members: testState.members, conversationAddress: null };
                }
                if (route === 'me.get') return { userId: 'u1' };
                if (route === 'channels.list') return [{ id: 'ch1', provider: 'sandbox', displayName: 'Shop', status: 'active' }];
                if (route === 'conversations.counts') {
                  const counts = { new: 0, pending: 0, resolved: 0, unread: 0 };
                  for (const item of testState.items) counts[item.status] += 1;
                  return counts;
                }
                if (route === 'conversations.get') {
                  const convId = (opts?.input as { conversationId?: string } | undefined)?.conversationId ?? id(1);
                  const preset = testState.details.get(convId);
                  if (preset) return preset;
                  const conv = testState.items.find((c) => c.id === convId) ?? testState.items[0] ?? makeSummary(convId);
                  return makeDetail(conv);
                }
                if (route === 'conversations.savedReplies') return { replies: testState.savedReplies };
                if (route === 'conversations.tasks') return { tasks: [] };
                if (route === 'conversations.autoDraft') return { autoDraft: false };
                if (route === 'search.query') return { parties: testState.parties };
                if (route === 'crm.deals.list') return { items: [] };
                if (route === 'chart.get') return { positions: [] };
                if (route === 'email.topics') return { topics: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts?: { input?: unknown; getNextPageParam?: (last: unknown) => unknown }) => {
            const resolvedInput =
              typeof opts?.input === 'function' ? (opts.input as (cursor: undefined) => Record<string, unknown>)(undefined) : ((opts?.input ?? {}) as Record<string, unknown>);
            return {
              queryKey: [...path, resolvedInput],
              initialPageParam: undefined,
              getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
              queryFn: async () => {
                const status = resolvedInput.status as ConversationSummary['status'] | undefined;
                const filtered = status ? testState.items.filter((c) => c.status === status) : testState.items;
                return { conversations: filtered, more: false };
              },
            };
          };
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
        resolve: async (input: { conversationId: string }) =>
          testState.resolveHandler ? testState.resolveHandler(input) : { conversationId: input.conversationId },
        reopen: async (input: { conversationId: string }) =>
          testState.reopenHandler ? testState.reopenHandler(input) : { conversationId: input.conversationId },
        assign: async (input: { conversationId: string; assigneeUserId: string | null }) =>
          testState.assignHandler ? testState.assignHandler(input) : input,
        bulkResolve: async (input: { conversationIds: string[]; action: 'resolve' | 'reopen' }) =>
          testState.bulkResolveHandler ? testState.bulkResolveHandler(input) : { done: input.conversationIds, skipped: [] },
        bulkAssign: async (input: { conversationIds: string[]; assigneeUserId: string | null }) =>
          testState.bulkAssignHandler ? testState.bulkAssignHandler(input) : { done: input.conversationIds, skipped: [] },
        createSavedReply: async (input: { title: string; body: string; keywords: string[] }) =>
          testState.createSavedReplyHandler ? testState.createSavedReplyHandler(input) : { id: id(900) },
        updateSavedReply: async (input: { id: string; title: string; body: string; keywords: string[] }) =>
          testState.updateSavedReplyHandler ? testState.updateSavedReplyHandler(input) : { id: input.id },
        deleteSavedReply: async (input: { id: string }) =>
          testState.deleteSavedReplyHandler ? testState.deleteSavedReplyHandler(input) : { id: input.id },
        markRead: async ({ conversationId }: { conversationId: string }) => ({ conversationId }),
        contactMatches: async () => ({ ai: 'off', candidates: [] }),
        composing: async () => ({ marked: false }),
      },
    },
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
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
const {
  ConversationListItem,
  ConversationThread,
  applyOptimisticConversationAssignee,
  applyOptimisticConversationStatus,
  restoreQueryCaches,
} = await import('../src/components/conversation-inbox.tsx');
const { AvailabilityControl, InboxScreen } = await import('../src/components/conversation-inbox-screen.tsx');
const { ContactPanel } = await import('../src/components/conversation-contact-panel.tsx');
const { DraftPanel, SavedRepliesManager } = await import('../src/components/conversation-drafts.tsx');
restoreBootstrap();
await bootstrapHarness.teardownScopedDom();

const makeMessage = (over: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'm1',
  seq: 1,
  direction: 'in',
  authorKind: 'contact',
  authorUserId: null,
  authorName: 'Chị Lan',
  authorTail: 'ab12',
  body: 'Shop còn hàng không ạ?',
  attachments: [],
  sentAt: '2026-12-15T10:00:00.000Z',
  sendState: null,
  sendErrorCode: null,
  hidden: false,
  hideRequest: null,
  hideErrorCode: null,
  removed: false,
  privateReplyConversationId: null,
  ...over,
});

const makeSummary = (convId: string, over: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id: convId,
  kind: 'comment_thread',
  status: 'new',
  channel: { connectionId: 'ch1', provider: 'sandbox', displayName: 'Shop' },
  postId: 'post-1',
  contact: { identityId: `ct-${convId}`, displayName: `Khách ${convId.slice(-4)}`, idTail: 'ab12', partyId: null, partyName: null },
  assigneeUserId: null,
  lastSeq: 1,
  lastMessageAt: '2026-12-15T10:00:00.000Z',
  lastInboundAt: '2026-12-15T10:00:00.000Z',
  replyWindowUntil: null,
  preview: `Tin ${convId.slice(-4)}`,
  unread: false,
  composing: [],
  intent: null,
  ...over,
});

const makeDetail = (conv: ConversationSummary, over: Partial<ConversationDetail> = {}): ConversationDetail =>
  ({
    conversation: conv,
    messages: [makeMessage()],
    notes: [],
    parentId: null,
    reply: { allowed: true, reason: null },
    hideAllowed: true,
    gap: null,
    draft: null,
    suggestions: [],
    others: [],
    shareConsent: null,
    savedReplyContext: { companyName: null, nextBookingAt: null, openDealTitle: null },
    ...over,
  }) as unknown as ConversationDetail;

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function inputValue(node: FakeDomNode, next: string) {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, next);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function selectValue(node: FakeDomNode, next: string) {
  valueSetter.call(node, next);
  for (const opt of node.options) opt.selected = opt.value === next;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 15));
  });
}

describe('optimistic cache helpers (#9224)', () => {
  beforeEach(() => {
    testState.qc.clear();
  });

  it('updates @orpc tuple and flat query caches for resolve/reopen and rolls back cleanly', async () => {
    const c1 = makeSummary(id(1), { status: 'new' });
    const c2 = makeSummary(id(2), { status: 'new', kind: 'direct', channel: { connectionId: 'ch2', provider: 'sandbox', displayName: 'DM' } });
    const c3 = makeSummary(id(3), { status: 'resolved' });

    const newListKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new' } }];
    const resolvedListKey = ['conversations', 'list', { status: 'resolved' }];
    const countsCommentKey = [['conversations', 'counts'], { type: 'query', input: { kind: 'comment_thread' } }];
    const detailKey = [['conversations', 'get'], { type: 'query', input: { conversationId: id(1) } }];
    const c3DetailKey = ['conversations', 'get', { conversationId: id(3) }];

    testState.qc.setQueryData(newListKey, { pages: [{ conversations: [c1, c2], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(resolvedListKey, { pages: [{ conversations: [c3], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(countsCommentKey, { new: 1, pending: 0, resolved: 1, unread: 1 });
    testState.qc.setQueryData(detailKey, makeDetail(c1, { others: [{ ...c3, kind: 'comment_thread', lastMessageAt: null, subject: null, preview: null, unread: false } as ConversationDetail['others'][number]] }));
    testState.qc.setQueryData(c3DetailKey, makeDetail(c3, { messages: [makeMessage({ direction: 'out', authorKind: 'member', authorUserId: 'u1' })] }));

    const snap = await applyOptimisticConversationStatus([id(1)], 'resolve');
    expect((testState.qc.getQueryData(newListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations.map((c) => c.id)).toEqual([id(2)]);
    expect(testState.qc.getQueryData(countsCommentKey)).toEqual({ new: 0, pending: 0, resolved: 2, unread: 1 });
    expect((testState.qc.getQueryData(detailKey) as ConversationDetail).conversation.status).toBe('resolved');

    restoreQueryCaches(snap);
    expect((testState.qc.getQueryData(newListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations.map((c) => c.id)).toEqual([id(1), id(2)]);
    expect(testState.qc.getQueryData(countsCommentKey)).toEqual({ new: 1, pending: 0, resolved: 1, unread: 1 });
    expect((testState.qc.getQueryData(detailKey) as ConversationDetail).conversation.status).toBe('new');

    // Reopen infers pending when last message is outbound.
    const reopenSnap = await applyOptimisticConversationStatus([id(3)], 'reopen');
    expect((testState.qc.getQueryData(c3DetailKey) as ConversationDetail).conversation.status).toBe('pending');
    expect((testState.qc.getQueryData(resolvedListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    restoreQueryCaches(reopenSnap);
    expect((testState.qc.getQueryData(c3DetailKey) as ConversationDetail).conversation.status).toBe('resolved');
  });

  it('optimistically updates assignees with filter-aware list pruning and restores on rollback', async () => {
    const c1 = makeSummary(id(1), { assigneeUserId: null });
    const noneKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'none' } }];
    const meKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'me' } }];
    const allKey = ['conversations', 'list', { status: 'new' }];
    const detailKey = ['conversations', 'get', { conversationId: id(1) }];

    testState.qc.setQueryData(noneKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(meKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(allKey, { conversations: [c1] });
    testState.qc.setQueryData(detailKey, makeDetail(c1));

    const snap = await applyOptimisticConversationAssignee([id(1)], 'u2', 'u1');
    expect((testState.qc.getQueryData(noneKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    expect((testState.qc.getQueryData(meKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    expect((testState.qc.getQueryData(allKey) as { conversations: ConversationSummary[] }).conversations[0]!.assigneeUserId).toBe('u2');
    expect((testState.qc.getQueryData(detailKey) as ConversationDetail).conversation.assigneeUserId).toBe('u2');

    restoreQueryCaches(snap);
    expect((testState.qc.getQueryData(noneKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(1);
    expect((testState.qc.getQueryData(detailKey) as ConversationDetail).conversation.assigneeUserId).toBeNull();
  });
});

describe('mounted optimistic triage and UI primitives (#9224)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.split = true;
    testState.items = [makeSummary(id(1)), makeSummary(id(2))];
    testState.details.clear();
    testState.savedReplies = [{ id: id(50), title: 'Chào khách', body: 'Dạ shop chào bạn ạ', keywords: ['chào'], useCount: 2 }];
    testState.resolveHandler = null;
    testState.reopenHandler = null;
    testState.assignHandler = null;
    testState.bulkResolveHandler = null;
    testState.bulkAssignHandler = null;
    testState.createSavedReplyHandler = null;
    testState.updateSavedReplyHandler = null;
    testState.deleteSavedReplyHandler = null;
    testState.qc.clear();
  });

  afterEach(async () => {
    await testState.qc.cancelQueries();
    await domHarness.teardownScopedDom();
    testState.qc.clear();
  });

  const seedDefaults = () => {
    testState.qc.setQueryData(['org', 'get'], { role: 'owner', permissions: [], members: testState.members, conversationAddress: null });
    testState.qc.setQueryData(['me', 'get'], { userId: 'u1' });
    testState.qc.setQueryData(['channels', 'list'], [{ id: 'ch1', provider: 'sandbox', displayName: 'Shop', status: 'active' }]);
  };

  it('optimistically resolves, reopens, and assigns ConversationThread immediately and rolls back on error', async () => {
    seedDefaults();
    const conv = makeSummary(id(1));
    testState.items = [conv];
    testState.qc.setQueryData(['conversations', 'get', { conversationId: id(1) }], makeDetail(conv, { messages: [makeMessage({ direction: 'in' })] }));
    testState.qc.setQueryData(['conversations', 'counts', {}], { new: 1, pending: 0, resolved: 0, unread: 0 });
    testState.qc.setQueryData(['conversations', 'list', { status: 'new' }], { pages: [{ conversations: [conv], more: false }], pageParams: [undefined] });

    const deferredResolve = createDeferred<{ conversationId: string }>();
    testState.resolveHandler = () => deferredResolve.promise;

    const body = domHarness.installScopedDom();
    const restore = patchDomGlobals(body);
    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <ConversationThread conversationId={id(1)} onGone={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();

      // Primitive & CSS class verification on ConversationThread.
      expect(container.querySelector('.ludy-thread-header-row')).not.toBeNull();
      expect(container.querySelector('.ludy-thread-actions')).not.toBeNull();
      expect(container.querySelector('.scroll-fade-y.scroll-fade-6.scroll-py-6')).not.toBeNull();
      expect(container.querySelector('.ludy-cv-row')).not.toBeNull();
      expect(container.querySelector('.ludy-msg-bubble')).not.toBeNull();
      const moreBtn = container.querySelector('[data-testid="conversation-thread-more"]')!;
      expect(moreBtn.textContent).not.toContain('···');
      expect(moreBtn.querySelector('svg')).not.toBeNull();
      const composerGroup = container.querySelector('[data-slot="segmented-control"]')!;
      expect(composerGroup.getAttribute('role')).toBe('radiogroup');

      // Clicking Resolve updates status badge immediately before mutation resolves.
      const resolveBtn = container.querySelector('[data-testid="conversation-resolve"]')!;
      await act(async () => {
        resolveBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(container.querySelector('[data-testid="conversation-status"]')?.textContent).toBe('Resolved');
      expect(container.querySelector('[data-testid="conversation-reopen"]')).not.toBeNull();

      // Rejecting rolls back status badge and shows error.
      await act(async () => {
        deferredResolve.reject(new Error('Resolve failed'));
      });
      await flush();
      expect(container.querySelector('[data-testid="conversation-status"]')?.textContent).toBe('New');
      expect(container.querySelector('[data-testid="conversation-resolve"]')).not.toBeNull();
      expect(container.textContent).toContain('Resolve failed');

      // Optimistic assign + rollback on error.
      const deferredAssign = createDeferred<{ conversationId: string; assigneeUserId: string | null }>();
      testState.assignHandler = () => deferredAssign.promise;
      const select = container.querySelector('select[aria-label="Owner"]')!;
      expect(select).not.toBeNull();
      await act(async () => {
        selectValue(select, 'u2');
      });
      await flush();
      expect((testState.qc.getQueryData(['conversations', 'get', { conversationId: id(1) }]) as ConversationDetail).conversation.assigneeUserId).toBe('u2');

      await act(async () => {
        deferredAssign.reject(new Error('Assign denied'));
      });
      await flush();
      expect((testState.qc.getQueryData(['conversations', 'get', { conversationId: id(1) }]) as ConversationDetail).conversation.assigneeUserId).toBeNull();
      expect(container.textContent).toContain('Assign denied');
    } finally {
      restore();
    }
  });

  it('optimistically updates InboxScreen bulkResolve, bulkAssign, and shortcut E with rollback and FilterBar/ActiveFilterChips', async () => {
    seedDefaults();
    const deferredBulk = createDeferred<{ done: string[]; skipped: never[] }>();
    const deferredBulkAssign = createDeferred<{ done: string[]; skipped: never[] }>();
    const deferredShortcut = createDeferred<{ conversationId: string }>();
    testState.bulkResolveHandler = () => deferredBulk.promise;
    testState.bulkAssignHandler = () => deferredBulkAssign.promise;
    testState.resolveHandler = () => deferredShortcut.promise;

    const body = domHarness.installScopedDom();
    const restore = patchDomGlobals(body);
    try {
      const winKeydown = new Set<(e: unknown) => void>();
      const origAdd = window.addEventListener;
      const origRemove = window.removeEventListener;
      window.addEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === 'keydown' && typeof fn === 'function') winKeydown.add(fn as (e: unknown) => void);
        return origAdd.call(window, type, fn, opts);
      };
      window.removeEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === 'keydown' && typeof fn === 'function') winKeydown.delete(fn as (e: unknown) => void);
        return origRemove.call(window, type, fn, opts);
      };

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      let currentSearch: Record<string, unknown> = { status: 'new', kind: 'comment_thread', c: id(1) };
      const renderScreen = async () => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={testState.qc}>
              <IntlProvider locale="en" messages={catalog('en')}>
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
      await renderScreen();

      // Layout/primitive checks on InboxScreen.
      const listPane = container.querySelector('[data-testid="inbox-list"]')!;
      expect(listPane.classList.contains('ludy-pane')).toBe(true);
      expect(container.querySelector('[data-slot="filter-bar"]')).not.toBeNull();
      const activeChips = container.querySelector('[data-testid="inbox-active-filters"]');
      expect(activeChips).not.toBeNull();
      expect(activeChips?.getAttribute('data-slot')).toBe('active-filter-chips');
      const chipRemove = activeChips?.querySelector('button');
      expect(chipRemove).not.toBeNull();

      // Removing filter chip clears `kind` cleanly.
      await act(async () => {
        chipRemove!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(currentSearch.kind).toBeUndefined();
      await renderScreen();

      // Select visible -> InboxBulkActionBar mounts outside scroll-fade-y with ludy-bar-enter.
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-select-visible"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      const bulkBar = container.querySelector('[data-testid="inbox-bulk-bar"]')!;
      expect(bulkBar.classList.contains('ludy-bar-enter')).toBe(true);
      const scrollFadeBox = listPane.querySelector('.scroll-fade-y')!;
      expect(scrollFadeBox.contains(bulkBar)).toBe(false);

      // Trigger bulk resolve: items optimistically leave the list before mutation settles.
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-resolve"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="conversation-row"]')).toHaveLength(0);

      // Reject bulk resolve -> items restore and error renders.
      await act(async () => {
        deferredBulk.reject(new Error('Bulk outage'));
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="conversation-row"]')).toHaveLength(2);
      expect(container.querySelector('[data-testid="inbox-bulk-error"]')?.textContent).toContain('Bulk outage');

      // Optimistic bulk assign updates cache assignee immediately and rolls back on failure.
      selectValue(container.querySelector('[data-testid="inbox-bulk-assign"]')!, 'u2');
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-assign-apply"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(
        (testState.qc.getQueryData(['conversations', 'get', { conversationId: id(1) }]) as ConversationDetail).conversation.assigneeUserId,
      ).toBe('u2');

      await act(async () => {
        deferredBulkAssign.reject(new Error('Bulk assign failed'));
      });
      await flush();
      expect(
        (testState.qc.getQueryData(['conversations', 'get', { conversationId: id(1) }]) as ConversationDetail).conversation.assigneeUserId,
      ).toBeNull();
      expect(container.querySelector('[data-testid="inbox-bulk-error"]')?.textContent).toContain('Bulk assign failed');

      // Keyboard shortcut E optimistically resolves active conversation and rolls back on failure.
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-clear"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        for (const fn of winKeydown) {
          fn({ key: 'e', target: body, preventDefault: () => undefined });
        }
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="conversation-row"]')).toHaveLength(1);
      expect(container.querySelector('[data-testid="conversation-status"]')?.textContent).toBe('Resolved');

      await act(async () => {
        deferredShortcut.reject(new Error('Shortcut resolve failed'));
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="conversation-row"]')).toHaveLength(2);
      expect(container.querySelector('[data-testid="conversation-status"]')?.textContent).toBe('New');
    } finally {
      restore();
    }
  });

  it('optimistically creates, updates, and deletes saved replies and rolls back errors without losing edits', async () => {
    seedDefaults();
    const conv = makeSummary(id(1));
    testState.qc.setQueryData(
      ['conversations', 'get', { conversationId: id(1) }],
      makeDetail(conv, { suggestions: testState.savedReplies }),
    );

    const deferredCreate = createDeferred<{ id: string }>();
    const deferredUpdate = createDeferred<{ id: string }>();
    const deferredDelete = createDeferred<{ id: string }>();
    testState.createSavedReplyHandler = () => deferredCreate.promise;
    testState.updateSavedReplyHandler = () => deferredUpdate.promise;
    testState.deleteSavedReplyHandler = () => deferredDelete.promise;

    const body = domHarness.installScopedDom();
    const restore = patchDomGlobals(body);
    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <SavedRepliesManager canWrite />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();

      // 1. Create optimistic row + error rollback keeping unsaved form open.
      await act(async () => {
        container.querySelector('[data-testid="saved-reply-add"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      inputValue(container.querySelector('#saved-title')!, 'Giá sỉ');
      inputValue(container.querySelector('#saved-body')!, 'Mua từ 10 hộp có giá sỉ ạ.');
      await act(async () => {
        container.querySelector('[data-testid="saved-reply-save"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="saved-reply"]')).toHaveLength(2);
      expect(container.textContent).toContain('Giá sỉ');

      await act(async () => {
        deferredCreate.reject(new Error('Create blocked'));
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="saved-reply"]')).toHaveLength(1);
      expect(container.querySelector('[data-testid="saved-reply-form"]')).not.toBeNull();
      expect((container.querySelector('#saved-title') as FakeDomNode).value).toBe('Giá sỉ');

      // Cancel form -> verify Edit updates open detail suggestions optimistically and rolls back cleanly.
      const cancelBtn = container.querySelector('[data-testid="saved-reply-form"]')!.querySelectorAll('button')[1]!;
      await act(async () => {
        cancelBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      const existingRow = container.querySelector('[data-testid="saved-reply"]')!;
      const editBtn = existingRow.querySelectorAll('button')[0]!;
      await act(async () => {
        editBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      inputValue(container.querySelector('#saved-title')!, 'Chào khách VIP');
      await act(async () => {
        container.querySelector('[data-testid="saved-reply-save"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect((testState.qc.getQueryData(['conversations', 'get', { conversationId: id(1) }]) as ConversationDetail).suggestions[0]!.title).toBe('Chào khách VIP');

      await act(async () => {
        deferredUpdate.reject(new Error('Update failed'));
      });
      await flush();
      expect((testState.qc.getQueryData(['conversations', 'get', { conversationId: id(1) }]) as ConversationDetail).suggestions[0]!.title).toBe('Chào khách');

      // 3. Delete optimistically removes row and restores on error.
      const deleteBtn = container.querySelector('[data-testid="saved-reply"]')!.querySelectorAll('button')[1]!;
      await act(async () => {
        deleteBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="saved-reply"]')).toHaveLength(0);
      expect((testState.qc.getQueryData(['conversations', 'get', { conversationId: id(1) }]) as ConversationDetail).suggestions).toHaveLength(0);

      await act(async () => {
        deferredDelete.reject(new Error('Delete failed'));
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="saved-reply"]')).toHaveLength(1);
      expect((testState.qc.getQueryData(['conversations', 'get', { conversationId: id(1) }]) as ConversationDetail).suggestions).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it('consolidates AvailabilityControl Switch+Tooltip, DraftPanel Tooltip, and ContactPanel DisclosureCard & touch targets with zero native titles', async () => {
    seedDefaults();
    testState.qc.setQueryData(['conversations', 'availability'], { me: { status: 'available' } });
    const availabilityHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <AvailabilityControl />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(availabilityHtml).toContain('data-testid="availability-switch"');
    expect(availabilityHtml).not.toMatch(/<button[^>]*title=/);

    const conv = makeSummary(id(1));
    const detail = makeDetail(conv, { suggestions: testState.savedReplies });
    testState.qc.setQueryData(['conversations', 'get', { conversationId: id(1) }], detail);
    testState.qc.setQueryData(['conversations', 'tasks', { conversationId: id(1) }], { tasks: [] });
    testState.qc.setQueryData(['email', 'topics'], { topics: [] });
    testState.qc.setQueryData(['chart', 'get'], { positions: [] });

    const draftHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <DraftPanel detail={detail} onUse={() => undefined} onUseSaved={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(draftHtml).toContain('data-testid="conversation-suggestion"');
    expect(draftHtml).not.toMatch(/\btitle="/);

    const rowHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <ConversationListItem conversation={conv} open={false} selectable selected={false} onOpen={() => undefined} onToggleSelect={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(rowHtml).toContain('ludy-cv-row');

    const body = domHarness.installScopedDom();
    const restore = patchDomGlobals(body);
    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <ContactPanel conversationId={id(1)} onOpen={() => undefined} onErased={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();

      const aside = container.querySelector('[data-testid="contact-panel"]')!;
      expect(aside.classList.contains('ludy-pane')).toBe(true);
      expect(aside.querySelector('.ludy-contact-dl')).not.toBeNull();
      expect(aside.querySelectorAll('[data-slot="disclosure-card"]').length).toBeGreaterThanOrEqual(2);
      expect(aside.querySelector('[data-testid="contact-tab-info-count"]')?.getAttribute('title')).toBeNull();

      // Search party buttons enforce 44px touch targets only on mobile/coarse pointer, and no desktop forced min-h-[44px].
      await act(async () => {
        inputValue(container.querySelector(`#link-${id(1)}`)!, 'An Khang');
      });
      await new Promise<void>((r) => setTimeout(r, 340));
      await flush();
      const searchButtons = container.querySelector('ul[aria-label="Contact search results"]')?.querySelectorAll('button') ?? [];
      expect(searchButtons.length).toBe(1);
      expect(searchButtons[0]!.className).toContain('max-md:min-h-11');
      expect(searchButtons[0]!.className).toContain('pointer-coarse:min-h-11');
      expect(aside.querySelectorAll('select').some((s) => s.className.includes('min-h-[44px]'))).toBe(false);
    } finally {
      restore();
    }
  });
});
