// SPDX-License-Identifier: AGPL-3.0-only
// Optimistic triage updates, surgical/cross-org/error-safe rollback, primitive consolidation, container/CV/scroll-fade classes,
// and Inbox mobile tap targets (#9224).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, type ReactElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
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

type BulkSkip = { conversationId: string; reason: 'not_allowed' | 'unchanged' | 'assignee_not_allowed' };

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  org: 'shop-a' as string | null,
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
  bulkResolveHandler: null as null | ((input: { conversationIds: string[]; action: 'resolve' | 'reopen' }) => Promise<{ done: string[]; skipped: BulkSkip[] }>),
  bulkAssignHandler: null as null | ((input: { conversationIds: string[]; assigneeUserId: string | null }) => Promise<{ done: string[]; skipped: BulkSkip[] }>),
  createSavedReplyHandler: null as null | ((input: { title: string; body: string; keywords: string[] }) => Promise<{ id: string }>),
  updateSavedReplyHandler: null as null | ((input: { id: string; title: string; body: string; keywords: string[] }) => Promise<{ id: string }>),
  deleteSavedReplyHandler: null as null | ((input: { id: string }) => Promise<{ id: string }>),
  setAutoDraftHandler: null as null | ((input: { autoDraft: boolean }) => Promise<unknown>),
  setAutoAttachmentAiHandler: null as null | ((input: { autoAttachmentAi: boolean }) => Promise<unknown>),
  listHandler: null as null | ((input: Record<string, unknown>) => Promise<{ conversations: ConversationSummary[]; more: boolean }>),
  detailHandler: null as null | ((conversationId: string) => Promise<ConversationDetail>),
  facetsHandler: null as null | ((input: unknown) => Promise<unknown>),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: testState.org ?? 'shop-a' }),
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
    Popover: ({
      children,
      open: controlledOpen,
      onOpenChange,
    }: {
      children?: ReactNode;
      open?: boolean;
      onOpenChange?: (v: boolean) => void;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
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
  const opKey = (path: string[], opts?: { input?: unknown; type?: 'query' | 'infinite' }): QueryKey => [
    path,
    {
      ...(opts?.input !== undefined ? { input: opts.input } : {}),
      ...(opts?.type !== undefined ? { type: opts.type } : {}),
    },
  ];
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryKey') return (opts?: { input?: unknown }) => opKey(path, { input: opts?.input, type: 'query' });
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opKey(path, { input: opts?.input, type: 'query' }),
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
                  if (testState.detailHandler) return testState.detailHandler(convId);
                  const preset = testState.details.get(convId);
                  if (preset) return preset;
                  const conv = testState.items.find((c) => c.id === convId) ?? testState.items[0] ?? makeSummary(convId);
                  return makeDetail(conv);
                }
                if (route === 'conversations.inboxFacets') {
                  if (testState.facetsHandler) return testState.facetsHandler(opts?.input);
                  return {};
                }
                if (route === 'conversations.savedReplies') return { replies: testState.savedReplies };
                if (route === 'conversations.tasks') return { tasks: [] };
                if (route === 'conversations.autoDraft') return { autoDraft: false };
                if (route === 'conversations.autoAttachmentAi') return { autoAttachmentAi: false };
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
              queryKey: opKey(path, { input: resolvedInput, type: 'infinite' }),
              initialPageParam: undefined,
              getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
              queryFn: async () => {
                if (testState.listHandler) return testState.listHandler(resolvedInput);
                const status = resolvedInput.status as ConversationSummary['status'] | undefined;
                const filtered = status ? testState.items.filter((c) => c.status === status) : testState.items;
                return { conversations: filtered, more: false };
              },
            };
          };
        }
        if (prop === 'key') return () => [path, {}];
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    getCurrentOrg: () => testState.org,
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
        setAutoDraft: async (input: { autoDraft: boolean }) =>
          testState.setAutoDraftHandler ? testState.setAutoDraftHandler(input) : input,
        setAutoAttachmentAi: async (input: { autoAttachmentAi: boolean }) =>
          testState.setAutoAttachmentAiHandler ? testState.setAutoAttachmentAiHandler(input) : input,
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
const { orpc } = await import('../src/lib/api.ts');
const { inboxCountsInput, inboxListInput } = await import('../src/lib/conversation-inbox.ts');
const {
  ConversationListItem,
  ConversationThread,
  applyOptimisticConversationAssignee,
  applyOptimisticConversationStatus,
  rollbackOptimisticConversationAssignee,
  rollbackOptimisticConversationStatus,
} = await import('../src/components/conversation-inbox.tsx');
const { AvailabilityControl, InboxScreen } = await import('../src/components/conversation-inbox-screen.tsx');
const { ContactPanel } = await import('../src/components/conversation-contact-panel.tsx');
const {
  DraftPanel,
  SavedRepliesManager,
  activeOrgEpoch,
  isSameOrgEpoch,
  restoreQueryCaches,
  snapshotQueryCaches,
  useAutoAttachmentAiState,
  useAutoDraftState,
} = await import('../src/components/conversation-drafts.tsx');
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

const seedCache = (key: QueryKey, value: unknown) => (testState.qc.setQueryData as (k: QueryKey, v: unknown) => void)(key, value);

describe('optimistic cache helpers and safety invariants (#9224)', () => {
  beforeEach(() => {
    testState.org = 'shop-a';
    testState.qc.clear();
  });

  it('updates @orpc tuple caches cleanly across lists, post-scoped counts, and details, with surgical rollback', async () => {
    const c1 = makeSummary(id(1), { status: 'new', postId: 'post-a' });
    const c2 = makeSummary(id(2), { status: 'new', kind: 'direct', postId: null, channel: { connectionId: 'ch2', provider: 'sandbox', displayName: 'DM' } });
    const c3 = makeSummary(id(3), { status: 'resolved', postId: 'post-a' });
    const c4 = makeSummary(id(4), { status: 'resolved', postId: 'post-b' });

    const newListKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new' } }];
    const resolvedListKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'resolved' } }];
    const countsPostAKey: QueryKey = [
      ['conversations', 'counts'],
      { type: 'query', input: { kind: 'comment_thread', posts: [{ connectionId: 'ch1', externalPostId: 'post-a' }] } },
    ];
    const countsPostBKey: QueryKey = [
      ['conversations', 'counts'],
      { type: 'query', input: { kind: 'comment_thread', posts: [{ connectionId: 'ch1', externalPostId: 'post-b' }] } },
    ];
    const countsExtPostAKey: QueryKey = [
      ['conversations', 'counts'],
      { type: 'query', input: { connectionId: 'ch1', externalPostId: 'post-a' } },
    ];
    const countsExtPostBKey: QueryKey = [
      ['conversations', 'counts'],
      { type: 'query', input: { connectionId: 'ch1', externalPostId: 'post-b' } },
    ];
    const c1DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
    const c3DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(3) } }).queryKey;

    testState.qc.setQueryData(newListKey, { pages: [{ conversations: [c1, c2], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(resolvedListKey, { pages: [{ conversations: [c3, c4], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(countsPostAKey, { new: 1, pending: 0, resolved: 1, unread: 1 });
    testState.qc.setQueryData(countsPostBKey, { new: 0, pending: 0, resolved: 1, unread: 0 });
    testState.qc.setQueryData(countsExtPostAKey, { new: 1, pending: 0, resolved: 1, unread: 1 });
    testState.qc.setQueryData(countsExtPostBKey, { new: 0, pending: 0, resolved: 1, unread: 0 });
    testState.qc.setQueryData(
      c1DetailKey,
      makeDetail(c1, {
        others: [
          { ...c3, kind: 'comment_thread', lastMessageAt: null, subject: undefined, preview: undefined, unread: false } as unknown as ConversationDetail['others'][number],
        ],
      }),
    );
    testState.qc.setQueryData(c3DetailKey, makeDetail(c3, { messages: [makeMessage({ direction: 'out', authorKind: 'member', authorUserId: 'u1' })] }));

    const result = await applyOptimisticConversationStatus([id(1)], 'resolve');
    expect((testState.qc.getQueryData(newListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations.map((c) => c.id)).toEqual([id(2)]);
    expect(testState.qc.getQueryData(countsPostAKey)).toEqual({ new: 0, pending: 0, resolved: 2, unread: 1 });
    // Unrelated post-b counts stay untouched.
    expect(testState.qc.getQueryData(countsPostBKey)).toEqual({ new: 0, pending: 0, resolved: 1, unread: 0 });
    expect(testState.qc.getQueryData(countsExtPostAKey)).toEqual({ new: 0, pending: 0, resolved: 2, unread: 1 });
    expect(testState.qc.getQueryData(countsExtPostBKey)).toEqual({ new: 0, pending: 0, resolved: 1, unread: 0 });
    expect((testState.qc.getQueryData(c1DetailKey) as ConversationDetail).conversation.status).toBe('resolved');

    // Concurrent assignee change in between is preserved when resolve rolls back surgically.
    const assignResult = await applyOptimisticConversationAssignee([id(1)], 'u2', 'u1');
    expect((testState.qc.getQueryData(c1DetailKey) as ConversationDetail).conversation.assigneeUserId).toBe('u2');

    rollbackOptimisticConversationStatus(result);
    const rolledList = (testState.qc.getQueryData(newListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations;
    expect(rolledList.map((c) => c.id)).toEqual([id(1), id(2)]);
    expect(rolledList[0]!.assigneeUserId).toBe('u2');
    expect((testState.qc.getQueryData(c1DetailKey) as ConversationDetail).conversation.status).toBe('new');
    expect((testState.qc.getQueryData(c1DetailKey) as ConversationDetail).conversation.assigneeUserId).toBe('u2');
    expect(testState.qc.getQueryData(countsPostAKey)).toEqual({ new: 1, pending: 0, resolved: 1, unread: 1 });
    void assignResult;

    // Reopen with cached detail infers pending; uncached c4 leaves resolved without guessing new vs pending counts.
    const reopenWithDetail = await applyOptimisticConversationStatus([id(3), id(4)], 'reopen');
    expect((testState.qc.getQueryData(c3DetailKey) as ConversationDetail).conversation.status).toBe('pending');
    expect((testState.qc.getQueryData(resolvedListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    expect(testState.qc.getQueryData(countsPostAKey)).toEqual({ new: 1, pending: 1, resolved: 0, unread: 1 });
    expect(testState.qc.getQueryData(countsPostBKey)).toEqual({ new: 0, pending: 0, resolved: 0, unread: 0 });

    rollbackOptimisticConversationStatus(reopenWithDetail);
    expect((testState.qc.getQueryData(c3DetailKey) as ConversationDetail).conversation.status).toBe('resolved');
    expect((testState.qc.getQueryData(resolvedListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations.map((c) => c.id)).toEqual([id(3), id(4)]);
    expect(testState.qc.getQueryData(countsPostBKey)).toEqual({ new: 0, pending: 0, resolved: 1, unread: 0 });
  });

  it('respects assignee=none/me filters on status rollback and avoids inverting refreshed or new counts', async () => {
    const c1 = makeSummary(id(1), { status: 'new', assigneeUserId: null });
    const c2 = makeSummary(id(2), { status: 'new', assigneeUserId: 'u1' });
    const noneListKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'none' } }];
    const meListKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'me' } }];
    const c1DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
    const c2DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(2) } }).queryKey;
    const existingCountsKey: QueryKey = [['conversations', 'counts'], { type: 'query', input: {} }];
    const newCountsKey: QueryKey = [['conversations', 'counts'], { type: 'query', input: { unread: true } }];

    testState.qc.setQueryData(noneListKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(meListKey, { pages: [{ conversations: [c2], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(c1DetailKey, makeDetail(c1));
    testState.qc.setQueryData(c2DetailKey, makeDetail(c2));
    testState.qc.setQueryData(existingCountsKey, { new: 2, pending: 0, resolved: 0, unread: 0 });

    const statusResult = await applyOptimisticConversationStatus([id(1), id(2)], 'resolve', 'u1');
    expect(testState.qc.getQueryData(existingCountsKey)).toEqual({ new: 0, pending: 0, resolved: 2, unread: 0 });

    // Concurrent assignee changes move c1 off unassigned and c2 off 'me', plus server refreshes counts and a new filter mounts.
    await applyOptimisticConversationAssignee([id(1)], 'u2', 'u1');
    await applyOptimisticConversationAssignee([id(2)], null, 'u1');
    testState.qc.setQueryData(existingCountsKey, { new: 10, pending: 1, resolved: 5, unread: 2 });
    testState.qc.setQueryData(newCountsKey, { new: 3, pending: 0, resolved: 1, unread: 3 });

    const invalidateSpy = vi.spyOn(testState.qc, 'invalidateQueries').mockResolvedValue();
    try {
      rollbackOptimisticConversationStatus(statusResult);
      expect((testState.qc.getQueryData(noneListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
      expect((testState.qc.getQueryData(meListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
      expect(testState.qc.getQueryData(existingCountsKey)).toEqual({ new: 10, pending: 1, resolved: 5, unread: 2 });
      expect(testState.qc.getQueryData(newCountsKey)).toEqual({ new: 3, pending: 0, resolved: 1, unread: 3 });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: existingCountsKey, exact: true });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: newCountsKey, exact: true });
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('prevents cross-org rollback leakage and never resets errored queries (#3673)', async () => {
    const c1 = makeSummary(id(1), { status: 'new' });
    const listKey: QueryKey = orpc.conversations.list.queryOptions({ input: { status: 'new' } }).queryKey;
    const okDetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
    const errDetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(2) } }).queryKey;

    seedCache(listKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(okDetailKey, makeDetail(c1));
    // Simulate a #3673 query that retained stale data while failing into status='error'.
    testState.qc.setQueryData(errDetailKey, makeDetail(makeSummary(id(2), { status: 'new' })));
    const errQuery = testState.qc.getQueryCache().find({ queryKey: errDetailKey, exact: true })!;
    errQuery.setState({ status: 'error', error: new Error('MFA_REQUIRED') });
    expect(testState.qc.getQueryState(errDetailKey)?.status).toBe('error');

    // snapshotQueryCaches must skip the errored query cleanly.
    const snap = await snapshotQueryCaches([orpc.conversations.get.key()]);
    expect(snap.some(([k]) => JSON.stringify(k) === JSON.stringify(errDetailKey))).toBe(false);

    // Resolving c1 must NOT touch unrelated errored c2 query (preserving status='error').
    const orgAResult = await applyOptimisticConversationStatus([id(1)], 'resolve');
    expect(testState.qc.getQueryState(errDetailKey)?.status).toBe('error');

    // A purged (#3673) entry with removeQueries must not be resurrected by restoreQueryCaches.
    const purgedSnap = await snapshotQueryCaches([orpc.conversations.get.key()]);
    testState.qc.removeQueries({ queryKey: okDetailKey, exact: true });
    restoreQueryCaches(purgedSnap);
    expect(testState.qc.getQueryData(okDetailKey)).toBeUndefined();

    // Switch org to shop-b and clear cache (mirroring enterOrg): org-a rollback must be a no-op!
    testState.qc.clear();
    testState.org = 'shop-b';
    const orgBC1 = makeSummary(id(1), { status: 'pending', preview: 'Org B secret' });
    testState.qc.setQueryData(okDetailKey, makeDetail(orgBC1));

    rollbackOptimisticConversationStatus(orgAResult);
    restoreQueryCaches(snap);
    expect((testState.qc.getQueryData(okDetailKey) as ConversationDetail).conversation.status).toBe('pending');
    expect((testState.qc.getQueryData(okDetailKey) as ConversationDetail).conversation.preview).toBe('Org B secret');
  });

  it('blocks stale Org A rollbacks and cache restores after a rapid Org A -> B -> A round-trip (#9366)', async () => {
    const c1 = makeSummary(id(1), { status: 'new', assigneeUserId: null, preview: 'Epoch 1' });
    const listKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new' } }];
    const detailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
    const countsKey: QueryKey = [['conversations', 'counts'], { type: 'query', input: {} }];

    seedCache(listKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(detailKey, makeDetail(c1));
    testState.qc.setQueryData(countsKey, { new: 1, pending: 0, resolved: 0, unread: 0 });

    const epochBefore = activeOrgEpoch();
    const orgASnap = await snapshotQueryCaches([orpc.conversations.get.key()]);
    const orgAStatus = await applyOptimisticConversationStatus([id(1)], 'resolve', 'u1');
    const orgAAssign = await applyOptimisticConversationAssignee([id(1)], 'u2', 'u1');

    // Simulate rapid Org A -> Org B -> Org A switch (matching router.tsx enterOrg cache clear).
    testState.org = 'shop-b';
    testState.qc.clear();
    testState.org = 'shop-a';
    testState.qc.clear();

    expect(activeOrgEpoch()).toBeGreaterThan(epochBefore);
    expect(isSameOrgEpoch('shop-a', epochBefore)).toBe(false);
    expect(isSameOrgEpoch('shop-a', activeOrgEpoch())).toBe(true);

    // Seed fresh Org A epoch-2 cache state.
    const freshC1 = makeSummary(id(1), { status: 'resolved', assigneeUserId: 'u2', preview: 'Fresh Org A epoch 2' });
    testState.qc.setQueryData(detailKey, makeDetail(freshC1));
    testState.qc.setQueryData(countsKey, { new: 0, pending: 0, resolved: 1, unread: 0 });

    // Stale epoch-1 rollbacks and cache restores must all be no-ops even though activeOrg() is 'shop-a' again.
    rollbackOptimisticConversationStatus(orgAStatus);
    rollbackOptimisticConversationAssignee(orgAAssign);
    restoreQueryCaches(orgASnap);

    const after = testState.qc.getQueryData(detailKey) as ConversationDetail;
    expect(after.conversation.status).toBe('resolved');
    expect(after.conversation.assigneeUserId).toBe('u2');
    expect(after.conversation.preview).toBe('Fresh Org A epoch 2');
    expect(testState.qc.getQueryData(countsKey)).toEqual({ new: 0, pending: 0, resolved: 1, unread: 0 });
  });

  it('optimistically updates assignees with filter-aware list pruning and surgical rollback', async () => {
    const c1 = makeSummary(id(1), { assigneeUserId: null });
    const noneKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'none' } }];
    const meKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'me' } }];
    const allKey: QueryKey = [['conversations', 'list'], { type: 'query', input: { status: 'new' } }];
    const detailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;

    testState.qc.setQueryData(noneKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(meKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(allKey, { conversations: [c1] });
    testState.qc.setQueryData(detailKey, makeDetail(c1));

    const result = await applyOptimisticConversationAssignee([id(1)], 'u2', 'u1');
    expect((testState.qc.getQueryData(noneKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    expect((testState.qc.getQueryData(meKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    expect((testState.qc.getQueryData(allKey) as { conversations: ConversationSummary[] }).conversations[0]!.assigneeUserId).toBe('u2');
    expect((testState.qc.getQueryData(detailKey) as ConversationDetail).conversation.assigneeUserId).toBe('u2');

    rollbackOptimisticConversationAssignee(result);
    expect((testState.qc.getQueryData(noneKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(1);
    expect((testState.qc.getQueryData(detailKey) as ConversationDetail).conversation.assigneeUserId).toBeNull();

    // Even before useMe resolves (currentUserId === null), reassigning or unassigning a 'me'-list row prunes it from assignee=me.
    const meRow = makeSummary(id(2), { assigneeUserId: 'u1' });
    const meOnlyKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'me' } }];
    testState.qc.setQueryData(meOnlyKey, { pages: [{ conversations: [meRow], more: false }], pageParams: [undefined] });
    const nullIdAssign = await applyOptimisticConversationAssignee([id(2)], 'u2', null);
    expect((testState.qc.getQueryData(meOnlyKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    rollbackOptimisticConversationAssignee(nullIdAssign);
    expect((testState.qc.getQueryData(meOnlyKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(1);
    await applyOptimisticConversationAssignee([id(2)], null, null);
    expect((testState.qc.getQueryData(meOnlyKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
  });

  it('skips re-inserting stale rows when concurrent IntentBar changes intent away from filtered caches and preserves fresher fields', async () => {
    const c1 = makeSummary(id(1), { status: 'new', assigneeUserId: null, intent: 'order_or_price', unread: true, preview: 'Initial' });
    const noneIntentOrderKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'none', intent: 'order_or_price' } }];
    const noneAllKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'none' } }];
    const newIntentOrderKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', intent: 'order_or_price' } }];
    const detailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;

    testState.qc.setQueryData(noneIntentOrderKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(noneAllKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(detailKey, makeDetail(c1));

    // Assign fails after IntentBar concurrently changed intent -> intent-filtered list must NOT re-insert stale row, unfiltered list keeps fresher intent/unread/preview.
    const assignResult = await applyOptimisticConversationAssignee([id(1)], 'u2', 'u1');
    expect((testState.qc.getQueryData(noneIntentOrderKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    expect((testState.qc.getQueryData(noneAllKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);

    const curDetail = testState.qc.getQueryData(detailKey) as ConversationDetail;
    testState.qc.setQueryData(detailKey, {
      ...curDetail,
      conversation: { ...curDetail.conversation, intent: 'question', unread: false, preview: 'Updated via IntentBar' },
    });

    rollbackOptimisticConversationAssignee(assignResult);
    expect((testState.qc.getQueryData(noneIntentOrderKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    const restoredAll = (testState.qc.getQueryData(noneAllKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations;
    expect(restoredAll).toHaveLength(1);
    expect(restoredAll[0]).toMatchObject({
      id: id(1),
      assigneeUserId: null,
      intent: 'question',
      unread: false,
      preview: 'Updated via IntentBar',
    });

    // Also cover intent='none': assigning out while IntentBar sets a concrete intent must skip re-insertion into intent='none'.
    const c2 = makeSummary(id(2), { status: 'new', assigneeUserId: null, intent: null });
    const noneIntentNoneKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'none', intent: 'none' } }];
    const c2DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(2) } }).queryKey;
    testState.qc.setQueryData(noneIntentNoneKey, { pages: [{ conversations: [c2], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(c2DetailKey, makeDetail(c2));
    const assignNoneResult = await applyOptimisticConversationAssignee([id(2)], 'u2', 'u1');
    expect((testState.qc.getQueryData(noneIntentNoneKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    const c2CurDetail = testState.qc.getQueryData(c2DetailKey) as ConversationDetail;
    testState.qc.setQueryData(c2DetailKey, {
      ...c2CurDetail,
      conversation: { ...c2CurDetail.conversation, intent: 'complaint' },
    });
    rollbackOptimisticConversationAssignee(assignNoneResult);
    expect((testState.qc.getQueryData(noneIntentNoneKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);

    // Resolve rollback also respects intent filter changes and preserves fresher non-status fields.
    testState.qc.setQueryData(newIntentOrderKey, { pages: [{ conversations: [c1], more: false }], pageParams: [undefined] });
    testState.qc.setQueryData(detailKey, makeDetail(c1));
    const resolveResult = await applyOptimisticConversationStatus([id(1)], 'resolve', 'u1');
    expect((testState.qc.getQueryData(newIntentOrderKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);

    const afterResolveDetail = testState.qc.getQueryData(detailKey) as ConversationDetail;
    testState.qc.setQueryData(detailKey, {
      ...afterResolveDetail,
      conversation: { ...afterResolveDetail.conversation, intent: 'complaint', unread: false, preview: 'Concurrent update' },
    });

    rollbackOptimisticConversationStatus(resolveResult);
    expect((testState.qc.getQueryData(newIntentOrderKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    const restoredAfterResolve = (testState.qc.getQueryData(noneAllKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations[0]!;
    expect(restoredAfterResolve).toMatchObject({
      id: id(1),
      status: 'new',
      intent: 'complaint',
      unread: false,
      preview: 'Concurrent update',
    });
  });

  it('prefers fresher list snapshots over stale inactive detail caches on status/assignee apply and rollback', async () => {
    const staleDetailConv = makeSummary(id(10), { status: 'pending', assigneeUserId: 'u1', lastSeq: 4, intent: null, preview: 'Stale pending' });
    const freshListRow = makeSummary(id(10), { status: 'new', assigneeUserId: null, lastSeq: 5, intent: 'question', preview: 'Fresh new msg' });
    const detailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(10) } }).queryKey;
    const newListKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new' } }];
    const countsKey = orpc.conversations.counts.queryOptions({ input: {} }).queryKey;

    testState.qc.setQueryData(detailKey, makeDetail(staleDetailConv), { updatedAt: 1000 });
    testState.qc.setQueryData(newListKey, { pages: [{ conversations: [freshListRow], more: false }], pageParams: [undefined] }, { updatedAt: 2000 });
    testState.qc.setQueryData(countsKey, { new: 1, pending: 0, resolved: 0, unread: 1 });

    // Bulk resolve must take prevStatus='new' from the fresher list row (even though inactive detail holds 'pending').
    const resolveRes = await applyOptimisticConversationStatus([id(10)], 'resolve', 'u1');
    expect(testState.qc.getQueryData(countsKey)).toEqual({ new: 0, pending: 0, resolved: 1, unread: 1 });
    expect((testState.qc.getQueryData(newListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);

    rollbackOptimisticConversationStatus(resolveRes);
    expect(testState.qc.getQueryData(countsKey)).toEqual({ new: 1, pending: 0, resolved: 0, unread: 1 });
    const restoredNew = (testState.qc.getQueryData(newListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations;
    expect(restoredNew).toHaveLength(1);
    expect(restoredNew[0]).toMatchObject({ id: id(10), status: 'new', lastSeq: 5, intent: 'question', preview: 'Fresh new msg' });

    // Even with equal lastSeq, fresher dataUpdatedAt on list wins over older inactive detail cache for status and assignee.
    const sameSeqStale = makeSummary(id(11), { status: 'pending', assigneeUserId: 'u1', lastSeq: 7, intent: null, preview: 'Old detail' });
    const sameSeqFresh = makeSummary(id(11), { status: 'new', assigneeUserId: null, lastSeq: 7, intent: 'order_or_price', preview: 'Refetched list' });
    const d11Key = orpc.conversations.get.queryOptions({ input: { conversationId: id(11) } }).queryKey;
    const none11Key: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'new', assignee: 'none' } }];

    testState.qc.setQueryData(d11Key, makeDetail(sameSeqStale), { updatedAt: 1000 });
    testState.qc.setQueryData(none11Key, { pages: [{ conversations: [sameSeqFresh], more: false }], pageParams: [undefined] }, { updatedAt: 2000 });
    testState.qc.setQueryData(countsKey, { new: 1, pending: 2, resolved: 0, unread: 0 });

    const statusSameSeqRes = await applyOptimisticConversationStatus([id(11)], 'resolve', 'u1');
    expect(testState.qc.getQueryData(countsKey)).toEqual({ new: 0, pending: 2, resolved: 1, unread: 0 });
    rollbackOptimisticConversationStatus(statusSameSeqRes);
    expect(testState.qc.getQueryData(countsKey)).toEqual({ new: 1, pending: 2, resolved: 0, unread: 0 });
    const restoredSameSeq = (testState.qc.getQueryData(none11Key) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations;
    expect(restoredSameSeq[0]).toMatchObject({ status: 'new', intent: 'order_or_price', preview: 'Refetched list' });

    const assignSameSeqRes = await applyOptimisticConversationAssignee([id(11)], 'u2', 'u1');
    expect((testState.qc.getQueryData(none11Key) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    rollbackOptimisticConversationAssignee(assignSameSeqRes);
    const restoredAfterAssign = (testState.qc.getQueryData(none11Key) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations;
    expect(restoredAfterAssign).toHaveLength(1);
    expect(restoredAfterAssign[0]).toMatchObject({ assigneeUserId: null, intent: 'order_or_price', preview: 'Refetched list' });
  });

  it('reverts detail status and unfiltered lists on failed reopen even when newer list forced statusKnown=false, and isolates or restarts cancelled fetches (#9224, #9334)', async () => {
    const resolvedConv = makeSummary(id(12), { status: 'resolved', lastSeq: 4 });
    const d12Key = orpc.conversations.get.queryOptions({ input: { conversationId: id(12) } }).queryKey;
    const resolvedListKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'resolved' } }];
    const unfilteredInfiniteKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: {} }];
    const unfilteredSearchKey: QueryKey = [['conversations', 'list'], { type: 'query', input: { q: 'Khách' } }];
    const countsKey = orpc.conversations.counts.queryOptions({ input: {} }).queryKey;

    testState.qc.setQueryData(d12Key, makeDetail(resolvedConv), { updatedAt: 1000 });
    testState.qc.setQueryData(resolvedListKey, { pages: [{ conversations: [resolvedConv], more: false }], pageParams: [undefined] }, { updatedAt: 2000 });
    testState.qc.setQueryData(unfilteredInfiniteKey, { pages: [{ conversations: [resolvedConv], more: false }], pageParams: [undefined] }, { updatedAt: 2000 });
    testState.qc.setQueryData(unfilteredSearchKey, { conversations: [resolvedConv] }, { updatedAt: 2000 });
    testState.qc.setQueryData(countsKey, { new: 0, pending: 0, resolved: 1, unread: 0 });

    const reopenRes = await applyOptimisticConversationStatus([id(12)], 'reopen', 'u1');
    expect(reopenRes.statusMeta.get(id(12))?.statusKnown).toBe(false);
    expect((testState.qc.getQueryData(d12Key) as ConversationDetail).conversation.status).toBe('new');
    expect((testState.qc.getQueryData(resolvedListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    expect((testState.qc.getQueryData(unfilteredInfiniteKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations[0]!.status).toBe('new');
    expect((testState.qc.getQueryData(unfilteredSearchKey) as { conversations: ConversationSummary[] }).conversations[0]!.status).toBe('new');

    rollbackOptimisticConversationStatus(reopenRes);
    expect((testState.qc.getQueryData(d12Key) as ConversationDetail).conversation.status).toBe('resolved');
    expect((testState.qc.getQueryData(resolvedListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(1);
    expect((testState.qc.getQueryData(unfilteredInfiniteKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations[0]!.status).toBe('resolved');
    expect((testState.qc.getQueryData(unfilteredSearchKey) as { conversations: ConversationSummary[] }).conversations[0]!.status).toBe('resolved');

    // Unfiltered reopen with NO detail cache at all, partial onlyIds rollback, and concurrent status preservation.
    const c13 = makeSummary(id(13), { status: 'resolved', lastSeq: 5 });
    const c14 = makeSummary(id(14), { status: 'resolved', lastSeq: 6 });
    const bulkUnfilteredKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { assignee: 'me' } }];
    testState.qc.setQueryData(bulkUnfilteredKey, { pages: [{ conversations: [c13, c14], more: false }], pageParams: [undefined] }, { updatedAt: 2000 });
    const noDetailReopen = await applyOptimisticConversationStatus([id(13), id(14)], 'reopen', 'u1');
    expect(noDetailReopen.statusMeta.get(id(13))?.statusKnown).toBe(false);
    expect((testState.qc.getQueryData(bulkUnfilteredKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations.map((c) => c.status)).toEqual(['new', 'new']);

    // Partial rollback skips id(13) (stays 'new') and reverts id(14) back to 'resolved'.
    rollbackOptimisticConversationStatus(noDetailReopen, [id(14)]);
    expect((testState.qc.getQueryData(bulkUnfilteredKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations.map((c) => c.status)).toEqual(['new', 'resolved']);

    // Concurrent server update to 'pending' on id(13) is not overwritten when id(13) later rolls back.
    testState.qc.setQueryData(bulkUnfilteredKey, { pages: [{ conversations: [{ ...c13, status: 'pending' }, c14], more: false }], pageParams: [undefined] }, { updatedAt: 3000 });
    rollbackOptimisticConversationStatus(noDetailReopen, [id(13)]);
    expect((testState.qc.getQueryData(bulkUnfilteredKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations[0]!.status).toBe('pending');

    // Fresh server push with status='new' (even deeply equal at same lastSeq and updatedAt) must NOT revert back to 'resolved',
    // while concurrent optimistic assignee apply/rollback on another list still reverts status cleanly (including entryUpdatedAt === 0).
    const c15 = makeSummary(id(15), { status: 'resolved', lastSeq: 5 });
    const c16 = makeSummary(id(16), { status: 'resolved', assigneeUserId: null, lastSeq: 5 });
    const allListKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: {} }];
    const directListKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { kind: 'comment_thread' } }];
    const resolvedOnlyKey: QueryKey = [['conversations', 'list'], { type: 'infinite', input: { status: 'resolved' } }];
    const c15DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(15) } }).queryKey;
    testState.qc.setQueryData(allListKey, { pages: [{ conversations: [c15], more: false }], pageParams: [undefined] }, { updatedAt: 2000 });
    testState.qc.setQueryData(resolvedOnlyKey, { pages: [{ conversations: [c15, c16], more: false }], pageParams: [undefined] }, { updatedAt: 2000 });
    testState.qc.setQueryData(directListKey, { pages: [{ conversations: [c16], more: false }], pageParams: [undefined] }, { updatedAt: 0 });

    const concurrentReopen = await applyOptimisticConversationStatus([id(15), id(16)], 'reopen', 'u1');
    const assignC16 = await applyOptimisticConversationAssignee([id(16)], 'u2', 'u1');
    // Server replaces allListKey with deeply equal status='new' (same lastSeq=5 and updatedAt=2000, bumping dataUpdateCount) AND pushes detail='new'.
    const curAll = testState.qc.getQueryData(allListKey) as { pages: Array<{ conversations: ConversationSummary[] }>; pageParams: unknown[] };
    testState.qc.setQueryData(
      allListKey,
      { ...curAll, pages: [{ conversations: [{ ...c15, status: 'new' }], more: false }] },
      { updatedAt: 2000 },
    );
    testState.qc.setQueryData(c15DetailKey, makeDetail({ ...c15, status: 'new' }), { updatedAt: 2000 });
    // Roll back assignee BEFORE rolling back status (directListKey stays in our epoch even from entryUpdatedAt=0).
    rollbackOptimisticConversationAssignee(assignC16);

    rollbackOptimisticConversationStatus(concurrentReopen);
    const rolledAll = (testState.qc.getQueryData(allListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations;
    const rolledDirect = (testState.qc.getQueryData(directListKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations;
    const rolledResolved = (testState.qc.getQueryData(resolvedOnlyKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations;
    expect(rolledAll[0]!.status).toBe('new');
    expect((testState.qc.getQueryData(c15DetailKey) as ConversationDetail).conversation.status).toBe('new');
    expect(rolledDirect[0]).toMatchObject({ id: id(16), status: 'resolved', assigneeUserId: null });
    // Server confirmed c15 is 'new', so resolvedOnlyKey must NOT resurrect c15 as 'resolved', while c16 returns to resolvedOnlyKey.
    expect(rolledResolved.map((c) => c.id)).toEqual([id(16)]);

    // Reopen with cached fresh detail (statusKnown === true) also avoids resurrecting removed resolved rows or counts on external push.
    const c17 = makeSummary(id(17), { status: 'resolved', lastSeq: 5 });
    const c17DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(17) } }).queryKey;
    testState.qc.setQueryData(c17DetailKey, makeDetail(c17), { updatedAt: 2000 });
    testState.qc.setQueryData(resolvedOnlyKey, { pages: [{ conversations: [c17], more: false }], pageParams: [undefined] }, { updatedAt: 2000 });
    testState.qc.setQueryData(countsKey, { new: 0, pending: 0, resolved: 1, unread: 0 });
    const knownReopen = await applyOptimisticConversationStatus([id(17)], 'reopen', 'u1');
    expect(knownReopen.statusMeta.get(id(17))?.statusKnown).toBe(true);
    testState.qc.setQueryData(c17DetailKey, makeDetail({ ...c17, status: 'new' }), { updatedAt: 2000 });
    rollbackOptimisticConversationStatus(knownReopen);
    expect((testState.qc.getQueryData(c17DetailKey) as ConversationDetail).conversation.status).toBe('new');
    expect((testState.qc.getQueryData(resolvedOnlyKey) as { pages: Array<{ conversations: ConversationSummary[] }> }).pages[0]!.conversations).toHaveLength(0);
    expect(testState.qc.getQueryData(countsKey)).toEqual({ new: 1, pending: 0, resolved: 0, unread: 0 });

    // Completing A must NOT cancel unrelated conversation B's in-flight conversations.get fetch, while restarting A's own cancelled fetch on error.
    const convA = makeSummary(id(20), { status: 'new' });
    const convB = makeSummary(id(21), { status: 'new' });
    const dAKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(20) } }).queryKey;
    const dBKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(21) } }).queryKey;
    testState.qc.setQueryData(dAKey, makeDetail(convA));
    testState.qc.setQueryData(dBKey, makeDetail(convB));
    testState.qc.getQueryCache().find({ queryKey: dAKey, exact: true })!.setState({ fetchStatus: 'fetching' });
    testState.qc.getQueryCache().find({ queryKey: dBKey, exact: true })!.setState({ fetchStatus: 'fetching' });

    const cancelSpy = vi.spyOn(testState.qc, 'cancelQueries');
    const invalidateSpy = vi.spyOn(testState.qc, 'invalidateQueries');
    try {
      const resStatusA = await applyOptimisticConversationStatus([id(20)], 'resolve', 'u1');
      const cancelledStrings = cancelSpy.mock.calls.map(([f]) => JSON.stringify(f?.queryKey));
      expect(cancelledStrings).toContain(JSON.stringify(dAKey));
      expect(cancelledStrings).not.toContain(JSON.stringify(dBKey));

      rollbackOptimisticConversationStatus(resStatusA);
      const invalidatedStrings = invalidateSpy.mock.calls.map(([f]) => JSON.stringify(f?.queryKey));
      expect(invalidatedStrings).toContain(JSON.stringify(dAKey));
      expect(invalidatedStrings).not.toContain(JSON.stringify(dBKey));

      cancelSpy.mockClear();
      testState.qc.getQueryCache().find({ queryKey: dBKey, exact: true })!.setState({ fetchStatus: 'fetching' });
      const resAssignA = await applyOptimisticConversationAssignee([id(20)], 'u2', 'u1');
      const assignCancelled = cancelSpy.mock.calls.map(([f]) => JSON.stringify(f?.queryKey));
      expect(assignCancelled).toContain(JSON.stringify(dAKey));
      expect(assignCancelled).not.toContain(JSON.stringify(dBKey));
      rollbackOptimisticConversationAssignee(resAssignA);
    } finally {
      cancelSpy.mockRestore();
      invalidateSpy.mockRestore();
    }
  });
});

describe('mounted optimistic triage and UI primitives (#9224)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.org = 'shop-a';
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
    testState.setAutoDraftHandler = null;
    testState.setAutoAttachmentAiHandler = null;
    testState.qc.clear();
  });

  afterEach(async () => {
    await testState.qc.cancelQueries();
    await domHarness.teardownScopedDom();
    testState.qc.clear();
  });

  const seedDefaults = () => {
    seedCache(orpc.org.get.queryOptions().queryKey, {
      role: 'owner',
      permissions: [],
      members: testState.members,
      conversationAddress: null,
    });
    seedCache(orpc.me.get.queryOptions().queryKey, { userId: 'u1' });
    seedCache(orpc.channels.list.queryOptions({ input: { includeMessaging: true } }).queryKey, [
      { id: 'ch1', provider: 'sandbox', displayName: 'Shop', status: 'active' },
    ]);
  };

  it('optimistically resolves, reopens, and assigns ConversationThread immediately and rolls back on error', async () => {
    seedDefaults();
    const conv = makeSummary(id(1));
    testState.items = [conv];
    const detailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
    testState.qc.setQueryData(detailKey, makeDetail(conv, { messages: [makeMessage({ direction: 'in' })] }));
    testState.qc.setQueryData(orpc.conversations.counts.queryOptions({ input: {} }).queryKey, { new: 1, pending: 0, resolved: 0, unread: 0 });
    testState.qc.setQueryData([['conversations', 'list'], { type: 'infinite', input: { status: 'new' } }], {
      pages: [{ conversations: [conv], more: false }],
      pageParams: [undefined],
    });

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
      const headerRow = container.querySelector('.ludy-thread-header-row')!;
      expect(headerRow).not.toBeNull();
      const headerTokens = headerRow.className.split(/\s+/);
      expect(headerTokens).toContain('min-h-12');
      expect(headerTokens).toContain('xl:h-12');
      expect(headerTokens).toContain('xl:flex-nowrap');
      expect(headerTokens).toContain('border-b');
      expect(headerTokens).toContain('border-border/70');
      const threadActions = container.querySelector('.ludy-thread-actions')!;
      expect(threadActions).not.toBeNull();
      const actionTokens = threadActions.className.split(/\s+/);
      expect(actionTokens).toContain('flex-wrap');
      expect(actionTokens).toContain('gap-2');
      expect(actionTokens).toContain('xl:shrink-0');
      expect(actionTokens).toContain('xl:flex-nowrap');
      // Mobile header overlap guard (#13670): NativeSelect wrappers must not clamp height to h-7 on <md
      // while the inner <select> expands to max-md:min-h-11 (44px), or the next wrapped row overlaps.
      const intentSelect = container.querySelector('select[data-testid="intent-select"]')!;
      const ownerSelect = container.querySelector('select[aria-label="Owner"]')!;
      expect(intentSelect).not.toBeNull();
      expect(ownerSelect).not.toBeNull();
      for (const selectNode of [intentSelect, ownerSelect]) {
        const wrapper = selectNode.parentNode!;
        expect(wrapper.getAttribute('data-slot')).toBe('native-select-wrapper');
        const wrapperTokens = wrapper.className.split(/\s+/);
        expect(wrapperTokens).not.toContain('h-7');
        expect(wrapperTokens).toContain('md:h-7');
        expect(wrapperTokens).toContain('flex');
        expect(wrapperTokens).toContain('max-w-full');
      }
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
      expect(resolveBtn.classList.contains('ludy-thread-resolve')).toBe(true);
      expect(resolveBtn.classList.contains('pointer-coarse:min-w-11')).toBe(true);
      expect(resolveBtn.getAttribute('aria-label')).toBe('Mark as resolved');
      expect(resolveBtn.querySelector('.ludy-thread-resolve-icon')).not.toBeNull();
      expect(resolveBtn.querySelector('.ludy-thread-resolve-label')?.textContent).toBe('Mark as resolved');
      await act(async () => {
        resolveBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(container.querySelector('[data-testid="conversation-status"]')?.textContent).toBe('Resolved');
      const reopenBtn = container.querySelector('[data-testid="conversation-reopen"]')!;
      expect(reopenBtn).not.toBeNull();
      expect(reopenBtn.getAttribute('aria-label')).toBe('Reopen');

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
      expect((testState.qc.getQueryData(detailKey) as ConversationDetail).conversation.assigneeUserId).toBe('u2');

      await act(async () => {
        deferredAssign.reject(new Error('Assign denied'));
      });
      await flush();
      expect((testState.qc.getQueryData(detailKey) as ConversationDetail).conversation.assigneeUserId).toBeNull();
      expect(container.textContent).toContain('Assign denied');
    } finally {
      restore();
    }
  });

  it('optimistically updates InboxScreen bulkResolve (including partial skip), bulkAssign, and shortcut E with unified header and ActiveFilterChips', async () => {
    seedDefaults();
    const deferredBulkFail = createDeferred<{ done: string[]; skipped: BulkSkip[] }>();
    const deferredBulkPartial = createDeferred<{ done: string[]; skipped: BulkSkip[] }>();
    const deferredBulkAssign = createDeferred<{ done: string[]; skipped: BulkSkip[] }>();
    const deferredShortcut = createDeferred<{ conversationId: string }>();
    let bulkCall = 0;
    testState.bulkResolveHandler = () => {
      bulkCall += 1;
      return bulkCall === 1 ? deferredBulkFail.promise : deferredBulkPartial.promise;
    };
    testState.bulkAssignHandler = () => deferredBulkAssign.promise;
    testState.resolveHandler = () => deferredShortcut.promise;

    const body = domHarness.installScopedDom();
    const restore = patchDomGlobals(body);
    try {
      const winKeydown = new Set<(e: KeyboardEvent) => void>();
      const origAdd = window.addEventListener;
      const origRemove = window.removeEventListener;
      window.addEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === 'keydown' && typeof fn === 'function') winKeydown.add(fn as unknown as (e: KeyboardEvent) => void);
        return origAdd.call(window, type, fn, opts);
      };
      window.removeEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === 'keydown' && typeof fn === 'function') winKeydown.delete(fn as unknown as (e: KeyboardEvent) => void);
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

      // Verify initial rendered rows, layout classes, unified header, and ActiveFilterChips.
      const listPane = container.querySelector('[data-testid="inbox-list"]')!;
      expect(listPane.classList.contains('ludy-pane')).toBe(true);
      expect(container.querySelectorAll('[data-conversation-id]')).toHaveLength(2);
      expect(container.querySelector('[data-testid="inbox-list-header"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="inbox-filter-trigger"]')).not.toBeNull();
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

      // At 0 selected, selection bar is hidden; ticking 1 checkbox reveals it, then Select visible mounts InboxBulkActionBar.
      expect(container.querySelector('[data-testid="inbox-selection-bar"]')).toBeNull();
      await act(async () => {
        container.querySelector('[data-testid="conversation-select"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-select-visible"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      const bulkBar = container.querySelector('[data-testid="inbox-bulk-bar"]')!;
      expect(bulkBar.classList.contains('ludy-bar-enter')).toBe(true);
      const scrollFadeBox = listPane.querySelector('.scroll-fade-y')!;
      expect(scrollFadeBox.contains(bulkBar)).toBe(false);

      // 1. Bulk resolve removes items immediately, then restores on failure.
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-resolve"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(container.querySelectorAll('[data-conversation-id]')).toHaveLength(0);

      await act(async () => {
        deferredBulkFail.reject(new Error('Bulk outage'));
      });
      await flush();
      expect(container.querySelectorAll('[data-conversation-id]')).toHaveLength(2);
      expect(container.querySelector('[data-testid="inbox-bulk-error"]')?.textContent).toContain('Bulk outage');

      // 2. Bulk assign optimistically assigns and rolls back on failure.
      selectValue(container.querySelector('[data-testid="inbox-bulk-assign"]')!, 'u2');
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-assign-apply"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      const c1DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
      expect((testState.qc.getQueryData(c1DetailKey) as ConversationDetail).conversation.assigneeUserId).toBe('u2');

      await act(async () => {
        deferredBulkAssign.reject(new Error('Bulk assign failed'));
      });
      await flush();
      expect((testState.qc.getQueryData(c1DetailKey) as ConversationDetail).conversation.assigneeUserId).toBeNull();
      expect(container.querySelector('[data-testid="inbox-bulk-error"]')?.textContent).toContain('Bulk assign failed');

      // 3. Partial skip restores skipped id(2) immediately before invalidate completes.
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-resolve"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(container.querySelectorAll('[data-conversation-id]')).toHaveLength(0);

      testState.items = [makeSummary(id(2))];
      await act(async () => {
        deferredBulkPartial.resolve({ done: [id(1)], skipped: [{ conversationId: id(2), reason: 'not_allowed' }] });
      });
      await flush();
      const remainingIds = container.querySelectorAll('[data-conversation-id]').map((n) => n.getAttribute('data-conversation-id'));
      expect(remainingIds).toEqual([id(2)]);

      // 4. Keyboard shortcut E optimistically resolves active conversation id(2) and rolls back on failure.
      currentSearch = { status: 'new', c: id(2) };
      await renderScreen();
      await act(async () => {
        for (const fn of winKeydown) {
          fn({ key: 'e', target: body, preventDefault: () => undefined } as unknown as KeyboardEvent);
        }
      });
      await flush();
      expect(container.querySelectorAll('[data-conversation-id]')).toHaveLength(0);
      expect(container.querySelector('[data-testid="conversation-status"]')?.textContent).toBe('Resolved');

      await act(async () => {
        deferredShortcut.reject(new Error('Shortcut resolve failed'));
      });
      await flush();
      expect(container.querySelectorAll('[data-conversation-id]')).toHaveLength(1);
      expect(container.querySelector('[data-testid="conversation-status"]')?.textContent).toBe('New');
    } finally {
      restore();
    }
  });

  it('optimistically creates, updates, and deletes saved replies and rolls back errors without losing edits', async () => {
    seedDefaults();
    const conv = makeSummary(id(1));
    const detailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
    testState.qc.setQueryData(detailKey, makeDetail(conv, { suggestions: testState.savedReplies }));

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
      await act(async () => {
        inputValue(container.querySelector('#saved-title')!, 'Giá sỉ');
        inputValue(container.querySelector('#saved-body')!, 'Mua từ 10 hộp có giá sỉ ạ.');
      });
      await act(async () => {
        container.querySelector('[data-testid="saved-reply-form"]')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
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

      // 2. Cancel form -> edit updates open detail suggestions optimistically and rolls back cleanly.
      const cancelBtn = container.querySelector('[data-testid="saved-reply-form"]')!.querySelectorAll('button')[1]!;
      await act(async () => {
        cancelBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      const existingRow = container.querySelector('[data-testid="saved-reply"]')!;
      const editBtn = existingRow.querySelectorAll('button')[0]!;
      await act(async () => {
        editBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        inputValue(container.querySelector('#saved-title')!, 'Chào khách VIP');
      });
      await act(async () => {
        container.querySelector('[data-testid="saved-reply-form"]')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await flush();
      expect((testState.qc.getQueryData(detailKey) as ConversationDetail).suggestions[0]!.title).toBe('Chào khách VIP');

      // Live SSE message arrives on the open conversation while saved-reply update fails; surgical rollback must preserve it.
      await act(async () => {
        testState.qc.setQueryData(detailKey, (cur: ConversationDetail | undefined) =>
          cur ? { ...cur, messages: [...cur.messages, makeMessage({ id: 'm-sse', seq: 2, body: 'Tin nhắn SSE mới' })] } : cur,
        );
      });

      await act(async () => {
        deferredUpdate.reject(new Error('Update failed'));
      });
      await flush();
      const updatedDetailAfterErr = testState.qc.getQueryData(detailKey) as ConversationDetail;
      expect(updatedDetailAfterErr.suggestions[0]!.title).toBe('Chào khách');
      expect(updatedDetailAfterErr.messages.map((m) => m.id)).toEqual(['m1', 'm-sse']);

      // 3. Delete optimistically removes row and restores on error.
      const deleteBtn = container.querySelector('[data-testid="saved-reply"]')!.querySelectorAll('button')[1]!;
      await act(async () => {
        deleteBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="saved-reply"]')).toHaveLength(0);
      expect((testState.qc.getQueryData(detailKey) as ConversationDetail).suggestions).toHaveLength(0);

      await act(async () => {
        deferredDelete.reject(new Error('Delete failed'));
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="saved-reply"]')).toHaveLength(1);
      expect((testState.qc.getQueryData(detailKey) as ConversationDetail).suggestions).toHaveLength(1);
      expect((testState.qc.getQueryData(detailKey) as ConversationDetail).messages.map((m) => m.id)).toEqual(['m1', 'm-sse']);

      // 4. Failed delete of reply A only re-inserts A, preserving concurrent edits to reply B.
      const savedKey = orpc.conversations.savedReplies.queryOptions({ input: {} }).queryKey;
      const replyB: SavedReplyView = { id: id(51), title: 'Giờ mở cửa', body: '8h đến 21h ạ.', keywords: ['giờ'], useCount: 1 };
      testState.savedReplies = [...testState.savedReplies, replyB];
      await act(async () => {
        testState.qc.setQueryData(savedKey, { replies: testState.savedReplies });
        testState.qc.setQueryData(detailKey, (cur: ConversationDetail | undefined) =>
          cur ? { ...cur, suggestions: testState.savedReplies } : cur,
        );
      });
      await flush();
      expect(container.querySelectorAll('[data-testid="saved-reply"]')).toHaveLength(2);

      const deferredDeleteA = createDeferred<{ id: string }>();
      const deferredUpdateB = createDeferred<{ id: string }>();
      testState.deleteSavedReplyHandler = () => deferredDeleteA.promise;
      testState.updateSavedReplyHandler = () => deferredUpdateB.promise;

      const rows = container.querySelectorAll('[data-testid="saved-reply"]');
      const deleteABtn = rows[0]!.querySelectorAll('button')[1]!;
      await act(async () => {
        deleteABtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();
      // Edit B while delete A is in flight and resolve B first.
      const remainingB = container.querySelector('[data-testid="saved-reply"]')!;
      await act(async () => {
        remainingB.querySelectorAll('button')[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        inputValue(container.querySelector('#saved-title')!, 'Giờ mở cửa cuối tuần');
      });
      await act(async () => {
        container.querySelector('[data-testid="saved-reply-form"]')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await flush();

      // While B's save is in flight (with optimistic title in cache), delete A rejects: A returns at index 0 while B keeps its edited title.
      await act(async () => {
        deferredDeleteA.reject(new Error('Delete A blocked'));
      });
      await flush();
      const restoredReplies = (testState.qc.getQueryData(savedKey) as { replies: SavedReplyView[] }).replies;
      expect(restoredReplies.map((r) => [r.id, r.title])).toEqual([
        [id(50), 'Chào khách'],
        [id(51), 'Giờ mở cửa cuối tuần'],
      ]);
      const restoredDetail = testState.qc.getQueryData(detailKey) as ConversationDetail;
      expect(restoredDetail.suggestions.map((r) => [r.id, r.title])).toEqual([
        [id(50), 'Chào khách'],
        [id(51), 'Giờ mở cửa cuối tuần'],
      ]);
      expect(restoredDetail.messages.map((m) => m.id)).toEqual(['m1', 'm-sse']);
      await act(async () => {
        deferredUpdateB.resolve({ id: id(51) });
      });
      await flush();
    } finally {
      restore();
    }
  });

  it('consolidates AvailabilityControl Switch+Tooltip, DraftPanel Tooltip, and ContactPanel DisclosureCard & touch targets with zero native titles', async () => {
    seedDefaults();
    seedCache(orpc.conversations.availability.queryOptions({ input: {} }).queryKey, { me: { status: 'available' } });
    const availabilityHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <AvailabilityControl />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(availabilityHtml).toContain('data-testid="availability-switch"');
    expect(availabilityHtml).not.toMatch(/<button[^>]*title=/);

    const conv = makeSummary(id(1), {
      contact: { identityId: 'ct-1', displayName: 'Chị Lan', idTail: 'ab12', partyId: 'p1', partyName: 'Công ty An Khang' },
    });
    const detail = makeDetail(conv, { suggestions: testState.savedReplies });
    testState.qc.setQueryData(orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey, detail);
    testState.qc.setQueryData(orpc.conversations.tasks.queryOptions({ input: { conversationId: id(1) } }).queryKey, { tasks: [] });
    testState.qc.setQueryData(orpc.email.topics.queryOptions().queryKey, { topics: [] });
    seedCache(orpc.chart.get.queryOptions().queryKey, { positions: [] });
    seedCache(
      orpc.crm.deals.list.queryOptions({ input: { partyId: 'p1', status: 'open' } }).queryKey,
      { items: [{ id: 'd1' }] },
    );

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
    expect(rowHtml).toContain('pointer-coarse:after:-inset-3.5');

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
      const countBadge = aside.querySelector('[data-testid="contact-tab-info-count"]');
      expect(countBadge).not.toBeNull();
      expect(countBadge!.textContent).toBe('1');
      expect(countBadge!.getAttribute('title')).toBeNull();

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

  it('ignores stale Org A saved-reply and auto-AI mutations after an Org A -> B -> A round-trip (#9366)', async () => {
    seedDefaults();
    const deferredDelete = createDeferred<{ id: string }>();
    const deferredAutoDraft = createDeferred<unknown>();
    const deferredAutoAttachment = createDeferred<unknown>();
    testState.deleteSavedReplyHandler = () => deferredDelete.promise;
    testState.setAutoDraftHandler = () => deferredAutoDraft.promise;
    testState.setAutoAttachmentAiHandler = () => deferredAutoAttachment.promise;

    function AutoAiTriggerHarness() {
      const autoDraft = useAutoDraftState();
      const autoAttachment = useAutoAttachmentAiState();
      return (
        <div>
          <SavedRepliesManager canWrite />
          <button type="button" data-testid="trigger-auto-draft" onClick={() => autoDraft.mutate(true)}>
            autoDraft
          </button>
          <button type="button" data-testid="trigger-auto-attachment" onClick={() => autoAttachment.mutate(true)}>
            autoAttachment
          </button>
        </div>
      );
    }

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
              <AutoAiTriggerHarness />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();

      // Trigger Org A epoch-1 saved-reply delete, autoDraft, and autoAttachmentAi mutations while in shop-a.
      const deleteBtn = container.querySelector('[data-testid="saved-reply"]')!.querySelectorAll('button')[1]!;
      await act(async () => {
        deleteBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        container.querySelector('[data-testid="trigger-auto-draft"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        container.querySelector('[data-testid="trigger-auto-attachment"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();

      // Rapid Org A -> Org B -> Org A round-trip clears cache and bumps epoch.
      testState.org = 'shop-b';
      testState.qc.clear();
      testState.org = 'shop-a';
      testState.qc.clear();

      // Seed fresh Org A epoch-2 cache entries.
      const savedKey = orpc.conversations.savedReplies.queryOptions({ input: {} }).queryKey;
      const autoDraftKey = orpc.conversations.autoDraft.queryOptions({ input: {} }).queryKey;
      const autoAttachmentKey = orpc.conversations.autoAttachmentAi.queryOptions({ input: {} }).queryKey;
      const freshReply: SavedReplyView = { id: id(99), title: 'Fresh epoch 2', body: 'New body', keywords: [], useCount: 0 };
      seedCache(savedKey, { replies: [freshReply] });
      seedCache(autoDraftKey, { autoDraft: false });
      seedCache(autoAttachmentKey, { autoAttachmentAi: false });

      // Stale epoch-1 mutations finish after returning to shop-a: none may revert or overwrite epoch-2 caches.
      await act(async () => {
        deferredDelete.reject(new Error('Stale delete failed'));
        deferredAutoDraft.resolve({});
        deferredAutoAttachment.resolve({});
      });
      await flush();

      expect((testState.qc.getQueryData(savedKey) as { replies: SavedReplyView[] }).replies.map((r) => r.id)).toEqual([id(99)]);
      expect(testState.qc.getQueryData(autoDraftKey)).toEqual({ autoDraft: false });
      expect(testState.qc.getQueryData(autoAttachmentKey)).toEqual({ autoAttachmentAi: false });
    } finally {
      testState.setAutoDraftHandler = null;
      testState.setAutoAttachmentAiHandler = null;
      restore();
    }
  });

  it('ignores stale InboxScreen bulkResolve errors and invalidations after an Org A -> B -> A round-trip (#9366)', async () => {
    seedDefaults();
    const deferredBulkFail = createDeferred<{ done: string[]; skipped: BulkSkip[] }>();
    testState.bulkResolveHandler = () => deferredBulkFail.promise;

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
              <InboxScreen search={{ status: 'new', c: id(1) }} onSearch={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();

      await act(async () => {
        container.querySelector('[data-testid="conversation-select"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-select-visible"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-resolve"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();

      // Rapid Org A -> Org B -> Org A round-trip bumps cache epoch and seeds fresh epoch-2 detail.
      testState.org = 'shop-b';
      testState.qc.clear();
      testState.org = 'shop-a';
      testState.qc.clear();
      const c1DetailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
      testState.qc.setQueryData(c1DetailKey, makeDetail(makeSummary(id(1), { status: 'resolved', preview: 'Epoch 2 resolved' })));

      await act(async () => {
        deferredBulkFail.reject(new Error('Stale epoch-1 bulk error'));
      });
      await flush();

      expect(container.querySelector('[data-testid="inbox-bulk-error"]')).toBeNull();
      expect((testState.qc.getQueryData(c1DetailKey) as ConversationDetail).conversation.status).toBe('resolved');
      expect((testState.qc.getQueryData(c1DetailKey) as ConversationDetail).conversation.preview).toBe('Epoch 2 resolved');
    } finally {
      restore();
    }
  });

  it('still surfaces InboxScreen bulkResolve errors when onMutate throws and context is undefined (#9366)', async () => {
    seedDefaults();
    const body = domHarness.installScopedDom();
    const restore = patchDomGlobals(body);
    let cancelSpy: ReturnType<typeof vi.spyOn> | null = null;
    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <InboxScreen search={{ status: 'new', c: id(1) }} onSearch={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush();

      await act(async () => {
        container.querySelector('[data-testid="conversation-select"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-select-visible"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      // Force onMutate's snapshotQueryCaches to throw so TanStack Query passes context=undefined into onError.
      cancelSpy = vi.spyOn(testState.qc, 'cancelQueries').mockRejectedValueOnce(new Error('Snapshot aborted'));
      await act(async () => {
        container.querySelector('[data-testid="inbox-bulk-resolve"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flush();

      expect(container.querySelector('[data-testid="inbox-bulk-error"]')?.textContent).toContain('Snapshot aborted');
    } finally {
      cancelSpy?.mockRestore();
      restore();
    }
  });

  it('keeps loaded list, thread, and contact panel visible when Settings opens and closes without skeleton takeover (#13420)', async () => {
    seedDefaults();
    testState.split = true;
    const body = domHarness.installScopedDom();
    const restore = patchDomGlobals(body);
    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderScreen = (covered: boolean) =>
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <InboxScreen search={{ status: 'new', c: id(1) }} covered={covered} onSearch={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>,
        );

      // Initial loaded Inbox workspace renders list, thread, and contact panel.
      await act(async () => {
        renderScreen(false);
      });
      await flush();

      expect(container.querySelector('[data-testid="inbox-list-content"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="conversation-thread"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="contact-panel"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="inbox-list"]')?.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('[data-testid="thread-skeleton"]')).toBeNull();
      expect(container.querySelector('[data-testid="panel-skeleton"]')).toBeNull();

      // Opening Settings (covered=true) keeps all three loaded panes visibly rendered behind the drawer.
      await act(async () => {
        renderScreen(true);
      });
      await flush();

      expect(container.querySelector('[data-testid="inbox-list-content"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="conversation-thread"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="contact-panel"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="inbox-list"]')?.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('[data-testid="thread-skeleton"]')).toBeNull();
      expect(container.querySelector('[data-testid="panel-skeleton"]')).toBeNull();

      // Closing Settings (covered=false) revalidates silently in the background without flashing skeletons.
      await act(async () => {
        renderScreen(false);
      });

      expect(container.querySelector('[data-testid="inbox-list-content"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="conversation-thread"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="contact-panel"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="inbox-list"]')?.querySelector('[aria-busy="true"]')).toBeNull();
      expect(container.querySelector('[data-testid="thread-skeleton"]')).toBeNull();
      expect(container.querySelector('[data-testid="panel-skeleton"]')).toBeNull();

      await flush();

      expect(container.querySelector('[data-testid="inbox-list-content"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="conversation-thread"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="contact-panel"]')?.getAttribute('class')).not.toBe('hidden');
    } finally {
      restore();
    }
  });

  it('defers cold ?settings=true fetches and masks warm list, facets, thread, and contact panel until each verifies (#13420)', async () => {
    seedDefaults();
    testState.split = true;
    const search = { status: 'new' as const, c: id(1) };
    const staleSummary = makeSummary(id(1), { preview: 'Warm cached preview' });
    const staleDetail = makeDetail(staleSummary, {
      messages: [makeMessage({ body: 'Warm cached private message' })],
    });
    const freshSummary = makeSummary(id(1), { preview: 'Verified fresh preview' });
    const freshDetail = makeDetail(freshSummary, {
      messages: [makeMessage({ body: 'Verified fresh private message' })],
    });

    const listKey = orpc.conversations.list.infiniteOptions({
      input: () => inboxListInput(search),
      initialPageParam: undefined,
      getNextPageParam: () => undefined,
    }).queryKey;
    const detailKey = orpc.conversations.get.queryOptions({ input: { conversationId: id(1) } }).queryKey;
    const facetsKey = orpc.conversations.inboxFacets.queryOptions({
      input: { ...inboxCountsInput(search), status: 'new' },
    }).queryKey;

    testState.qc.setQueryData(listKey, {
      pages: [{ conversations: [staleSummary], more: false }],
      pageParams: [undefined],
    });
    testState.qc.setQueryData(detailKey, staleDetail);
    testState.qc.setQueryData(facetsKey, {
      byStatus: { new: 5, pending: 0, resolved: 0 },
      byAssignee: { me: 2, unassigned: 3 },
      byKind: { comment_thread: 5, direct: 0, email: 0, lead: 0 },
      byChannel: [],
    });

    let listCalls = 0;
    let detailCalls = 0;
    let facetsCalls = 0;
    const deferredList = createDeferred<{ conversations: ConversationSummary[]; more: boolean }>();
    const deferredDetail = createDeferred<ConversationDetail>();
    const deferredFacets = createDeferred<unknown>();
    testState.listHandler = () => {
      listCalls += 1;
      return deferredList.promise;
    };
    testState.detailHandler = () => {
      detailCalls += 1;
      return deferredDetail.promise;
    };
    testState.facetsHandler = () => {
      facetsCalls += 1;
      return deferredFacets.promise;
    };

    const body = domHarness.installScopedDom();
    const restore = patchDomGlobals(body);
    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderScreen = (covered: boolean) =>
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <InboxScreen search={search} covered={covered} onSearch={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>,
        );

      // Step 1: Cold landing on ?settings=true (covered=true) defers all fetches and hides warm cached data.
      await act(async () => {
        renderScreen(true);
      });
      await flush();

      expect(listCalls).toBe(0);
      expect(detailCalls).toBe(0);
      expect(facetsCalls).toBe(0);
      expect(container.querySelector('[data-testid="inbox-list-content"]')).toBeNull();
      expect(container.querySelector('[data-testid="inbox-filter-header-count"]')).toBeNull();
      expect(container.querySelector('[data-testid="conversation-thread"]')).toBeNull();
      expect(container.querySelector('[data-testid="contact-panel"]')).toBeNull();

      // Step 2: Closing Settings triggers verification while keeping warm list, facets, thread, and panel masked.
      await act(async () => {
        renderScreen(false);
      });
      await flush();

      expect(listCalls).toBe(1);
      expect(detailCalls).toBe(1);
      expect(facetsCalls).toBe(1);
      expect(container.querySelector('[data-testid="inbox-list-content"]')?.getAttribute('class')).toBe('hidden');
      expect(container.querySelector('[data-testid="inbox-filter-header-count"]')).toBeNull();
      expect(container.querySelector('[data-testid="thread-skeleton"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="panel-skeleton"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="conversation-thread"]')?.getAttribute('class')).toBe('hidden');
      expect(container.querySelector('[data-testid="contact-panel"]')?.getAttribute('class')).toBe('hidden');

      // Step 3: Even if list resolves before facets and detail, warm facet counts and thread/panel stay masked until their own verify settles.
      await act(async () => {
        deferredList.resolve({ conversations: [freshSummary], more: false });
      });
      await flush();

      expect(container.querySelector('[data-testid="inbox-list-content"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="inbox-filter-header-count"]')).toBeNull();
      expect(container.querySelector('[data-testid="thread-skeleton"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="panel-skeleton"]')).not.toBeNull();

      // Step 4: Once facets and detail verify, all panes and counts reveal fresh data with zero skeletons.
      await act(async () => {
        deferredFacets.resolve({
          byStatus: { new: 7, pending: 0, resolved: 0 },
          byAssignee: { me: 3, unassigned: 4 },
          byKind: { comment_thread: 7, direct: 0, email: 0, lead: 0 },
          byChannel: [],
        });
        deferredDetail.resolve(freshDetail);
      });
      await flush();

      expect(container.querySelector('[data-testid="inbox-filter-header-count"]')?.textContent).toBe('7');
      expect(container.querySelector('[data-testid="thread-skeleton"]')).toBeNull();
      expect(container.querySelector('[data-testid="panel-skeleton"]')).toBeNull();
      expect(container.querySelector('[data-testid="conversation-thread"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.querySelector('[data-testid="contact-panel"]')?.getAttribute('class')).not.toBe('hidden');
      expect(container.textContent).toContain('Verified fresh private message');
    } finally {
      testState.listHandler = null;
      testState.detailHandler = null;
      testState.facetsHandler = null;
      restore();
    }
  });

  it('keeps stacked thread header scoped below xl and compacts split desktop actions via @container (#13784)', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const cssText = readFileSync(resolve(testDir, '../src/styles/motion.css'), 'utf8');
    const mobileBlockStart = cssText.indexOf('@media (width < 80rem)');
    const desktopBlockStart = cssText.indexOf('@media (width >= 80rem)');
    expect(mobileBlockStart).toBeGreaterThan(-1);
    expect(desktopBlockStart).toBeGreaterThan(mobileBlockStart);

    const mobileBlock = cssText.slice(mobileBlockStart, desktopBlockStart);
    expect(mobileBlock).toContain('@container ludy-pane (max-width: 34rem)');
    expect(mobileBlock).toContain('flex-direction: column');
    expect(mobileBlock).toContain('height: auto');

    // Ensure the unconditional @container rule only adjusts message bubbles, never header height.
    const beforeMobile = cssText.slice(0, mobileBlockStart);
    expect(beforeMobile).not.toContain('.ludy-thread-header-row');

    const desktopBlock = cssText.slice(desktopBlockStart);
    expect(desktopBlock).toContain('@container ludy-pane (max-width: 36rem)');
    expect(desktopBlock).toContain('.ludy-thread-crm-toggle');
    expect(desktopBlock).toContain('.ludy-thread-crm-toggle-label');
    expect(desktopBlock).toContain('@container ludy-pane (max-width: 28rem)');
    expect(desktopBlock).toContain('.ludy-thread-resolve');
    expect(desktopBlock).toContain('.ludy-thread-resolve-icon');
    expect(desktopBlock).toContain('.ludy-thread-resolve-label');
  });
});
