// SPDX-License-Identifier: AGPL-3.0-only
// Incremental open-thread `afterSeq` polling, hidden-tab pause + visibility-return refresh, and SSE stream-live polling
// suppression for the Inbox (#8202).
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationDetail, ConversationMessage, ConversationSummary } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  clearConversationFullRefreshState,
  COMPOSING_EXPIRY_REFRESH_MS,
  CONVERSATION_DETAIL_MESSAGES_MAX,
  conversationPollInterval,
  fetchConversationDetailIncremental,
  markAllConversationsFullRefresh,
  markConversationFullRefresh,
  mergeConversationDetail,
  needsConversationFullRefresh,
  nextConversationAfterSeq,
  nextConversationExpiryMs,
} from '../src/lib/conversation-detail-incremental.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  streamLive: false,
  pageVisible: true,
  onBecomeVisibleCallbacks: [] as Array<(() => void) | undefined>,
  queries: [] as Array<{ queryKey?: unknown; enabled?: unknown; refetchInterval?: unknown; refetchOnWindowFocus?: unknown }>,
  infiniteQueries: [] as Array<{ queryKey?: unknown; enabled?: unknown; refetchInterval?: unknown; refetchOnWindowFocus?: unknown }>,
  refetchCalls: 0,
  detail: null as unknown as ConversationDetail,
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => state.streamLive,
  pollEvery: (live: boolean, fallback: number, whileLive: number | false = false) => (live ? whileLive : fallback),
  SAFETY_POLL_MS: 120_000,
}));

vi.mock('../src/lib/use-document-visible.ts', () => ({
  isDocumentVisible: () => state.pageVisible,
  useDocumentVisible: (onBecomeVisible?: () => void) => {
    state.onBecomeVisibleCallbacks.push(onBecomeVisible);
    return state.pageVisible;
  },
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.resolve({}) });
        if (prop === 'infiniteOptions') return () => ({ queryKey: path, queryFn: () => Promise.resolve({ pages: [], pageParams: [] }) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: {
      cancelQueries: () => Promise.resolve(),
      setQueryData: () => undefined,
      removeQueries: () => undefined,
      invalidateQueries: () => Promise.resolve(),
      getQueryData: () => undefined,
    },
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'social'], channels: { oauth: [], sandbox: false } }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'shop' }),
    Link: ({ children, to, className }: { children?: React.ReactNode; to: string; className?: string }) => createElement('a', { href: to, className }, children),
  };
});

vi.mock('@tanstack/react-query', () => ({
  useQuery: (opts: { queryKey?: unknown; enabled?: unknown; refetchInterval?: unknown; refetchOnWindowFocus?: unknown }) => {
    state.queries.push(opts);
    const key = Array.isArray(opts.queryKey) ? opts.queryKey : [];
    const refetch = () => {
      state.refetchCalls += 1;
      return Promise.resolve();
    };
    if (key[0] === 'org' && key[1] === 'get') return { data: { role: 'owner', members: [], permissions: [] }, isPending: false, isError: false, error: null, refetch };
    if (key[0] === 'me' && key[1] === 'get') return { data: { userId: 'u1' }, isPending: false, isError: false, error: null, refetch };
    if (key[0] === 'channels' && key[1] === 'list') return { data: [], isPending: false, isError: false, error: null, refetch };
    if (key[0] === 'conversations' && key[1] === 'get') return { data: state.detail, isPending: false, isError: false, error: null, refetch };
    if (key[0] === 'conversations' && key[1] === 'counts') return { data: { new: 1, pending: 0, resolved: 0, unread: 1 }, isPending: false, isError: false, error: null, refetch };
    if (key[0] === 'conversations' && key[1] === 'tasks') return { data: { tasks: [] }, isPending: false, isError: false, error: null, refetch };
    return { data: undefined, isPending: false, isError: false, error: null, refetch };
  },
  useInfiniteQuery: (opts: { queryKey?: unknown; enabled?: unknown; refetchInterval?: unknown; refetchOnWindowFocus?: unknown }) => {
    state.infiniteQueries.push(opts);
    return {
      data: { pages: [{ conversations: [], more: false }], pageParams: [undefined] },
      isPending: false,
      error: null,
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      fetchNextPage: vi.fn(),
      refetch: () => {
        state.refetchCalls += 1;
        return Promise.resolve();
      },
    };
  },
  useQueries: () => [],
  useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null, reset: vi.fn() }),
}));

const { ConversationThread, POLL_MS, useConversationPages } = await import('../src/components/conversation-inbox.tsx');
const { InboxScreen } = await import('../src/components/conversation-inbox-screen.tsx');
const { ContactPanel } = await import('../src/components/conversation-contact-panel.tsx');

const msg = (seq: number, overrides: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: `m-${seq}`,
  seq,
  direction: 'in',
  authorKind: 'contact',
  authorUserId: null,
  authorName: 'Lan',
  authorTail: '1234',
  body: `Tin nhắn ${seq}`,
  attachments: [],
  sentAt: `2026-12-14T10:00:${String(seq % 60).padStart(2, '0')}.000Z`,
  sendState: null,
  sendErrorCode: null,
  hidden: false,
  hideRequest: null,
  hideErrorCode: null,
  removed: false,
  ...overrides,
});

const summary = (overrides: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id: 'c1',
  kind: 'direct',
  status: 'new',
  channel: { connectionId: 'ch1', provider: 'sandbox', displayName: 'Shop' },
  postId: null,
  contact: { identityId: 'ct1', displayName: 'Lan', idTail: '1234', partyId: null, partyName: null },
  assigneeUserId: null,
  lastSeq: 2,
  lastMessageAt: '2026-12-14T10:00:02.000Z',
  lastInboundAt: '2026-12-14T10:00:02.000Z',
  replyWindowUntil: null,
  preview: 'Tin nhắn 2',
  unread: true,
  composing: [],
  intent: null,
  ...overrides,
});

const makeDetail = (messages: ConversationMessage[], overrides: Partial<ConversationDetail> = {}): ConversationDetail => ({
  conversation: summary({ lastSeq: messages.at(-1)?.seq ?? 0 }),
  messages,
  notes: [],
  parentId: null,
  reply: { allowed: true, reason: null },
  gap: null,
  draft: null,
  suggestions: [],
  others: [],
  ...overrides,
});

const wrap = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );

function PagesProbe({ q }: { q?: string }) {
  useConversationPages({ status: 'new', limit: 50, ...(q ? { q } : {}) });
  return <div />;
}

describe('incremental afterSeq cursor and delta merge (#8202)', () => {
  beforeEach(() => clearConversationFullRefreshState());

  it('computes afterSeq from highest settled seq or backs up before earliest unsettled send/hide message', () => {
    expect(nextConversationAfterSeq(undefined)).toBeUndefined();
    expect(nextConversationAfterSeq(makeDetail([]))).toBe(0);
    expect(nextConversationAfterSeq(makeDetail([msg(1), msg(2), msg(3)]))).toBe(3);
    expect(nextConversationAfterSeq(makeDetail([msg(1), msg(2, { direction: 'out', sendState: 'sent' })]))).toBe(2);
    expect(nextConversationAfterSeq(makeDetail([msg(1), msg(2, { direction: 'out', sendState: 'queued' }), msg(3)]))).toBe(1);
    expect(nextConversationAfterSeq(makeDetail([msg(1), msg(2), msg(3, { hideRequest: 'hide' })]))).toBe(2);
    expect(nextConversationAfterSeq(makeDetail([msg(1, { direction: 'out', sendState: 'sending' })]))).toBe(0);
  });

  it('merges deltas without duplicates, preserves messages on empty delta, updates metadata, and caps at maxMessages', () => {
    const prev = makeDetail([msg(1), msg(2)], { notes: [{ id: 'n1', authorUserId: 'u1', body: 'Cũ', createdAt: '2026-12-14T10:00:00.000Z', actorOrigin: 'ui', tainted: false }] });
    // Empty delta keeps previous messages and takes fresh status/notes.
    const emptyDelta = makeDetail([], {
      conversation: summary({ status: 'pending', assigneeUserId: 'u2', lastSeq: 2 }),
      notes: [
        { id: 'n1', authorUserId: 'u1', body: 'Cũ', createdAt: '2026-12-14T10:00:00.000Z', actorOrigin: 'ui', tainted: false },
        { id: 'n2', authorUserId: 'u2', body: 'Mới', createdAt: '2026-12-14T10:01:00.000Z', actorOrigin: 'ui', tainted: false },
      ],
    });
    const mergedEmpty = mergeConversationDetail(prev, emptyDelta, 2);
    expect(mergedEmpty.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(mergedEmpty.conversation.status).toBe('pending');
    expect(mergedEmpty.notes).toHaveLength(2);

    // Overlapping delta updates unsettled message in place and appends new message once.
    const prevQueued = makeDetail([msg(1), msg(2, { direction: 'out', sendState: 'queued' })]);
    const settledDelta = makeDetail([msg(2, { direction: 'out', sendState: 'sent' }), msg(3)]);
    const mergedSettled = mergeConversationDetail(prevQueued, settledDelta, 1);
    expect(mergedSettled.messages.map((m) => [m.seq, m.sendState])).toEqual([
      [1, null],
      [2, 'sent'],
      [3, null],
    ]);

    // Switching conversation ID replaces completely without mixing messages.
    const other = makeDetail([msg(1, { id: 'other-1', body: 'Khác' })], { conversation: summary({ id: 'c2', lastSeq: 1 }) });
    expect(mergeConversationDetail(prev, other, 2).messages.map((m) => m.id)).toEqual(['other-1']);

    // Capped at CONVERSATION_DETAIL_MESSAGES_MAX.
    const many = Array.from({ length: CONVERSATION_DETAIL_MESSAGES_MAX }, (_, i) => msg(i + 1));
    const capped = mergeConversationDetail(makeDetail(many), makeDetail([msg(CONVERSATION_DETAIL_MESSAGES_MAX + 1)]), CONVERSATION_DETAIL_MESSAGES_MAX);
    expect(capped.messages).toHaveLength(CONVERSATION_DETAIL_MESSAGES_MAX);
    expect(capped.messages[0]?.seq).toBe(2);
    expect(capped.messages.at(-1)?.seq).toBe(CONVERSATION_DETAIL_MESSAGES_MAX + 1);
  });

  it('preserves, merges, prunes, and drops erased co-commenter authorAvatars across incremental polls (#11991)', () => {
    const primaryId = '00000000-0000-4000-8000-000000000010';
    const co1 = '00000000-0000-4000-8000-000000000011';
    const co2 = '00000000-0000-4000-8000-000000000012';
    const co3 = '00000000-0000-4000-8000-000000000013';
    const png1 = 'data:image/png;base64,AAAA';
    const png2 = 'data:image/png;base64,BBBB';
    const png3 = 'data:image/png;base64,CCCC';
    const thread = summary({
      kind: 'comment_thread',
      contact: { identityId: primaryId, displayName: 'Chủ bài', avatarDataUrl: png1, idTail: '0010', partyId: null, partyName: null },
    });

    const prev = makeDetail(
      [
        msg(1, { authorIdentityId: primaryId }),
        msg(2, { authorIdentityId: co1 }),
        msg(3, { authorIdentityId: co2 }),
      ],
      { conversation: thread, authorAvatars: { [co1]: png1, [co2]: png2 } },
    );

    // 1. Empty delta preserves existing co-commenter avatars.
    const emptyDelta = makeDetail([], { conversation: thread });
    expect(mergeConversationDetail(prev, emptyDelta, 3).authorAvatars).toEqual({ [co1]: png1, [co2]: png2 });

    // 2. Single-author delta merges new author avatar while keeping earlier co-commenters.
    const addDelta = makeDetail([msg(4, { authorIdentityId: co3 })], {
      conversation: thread,
      authorAvatars: { [co3]: png3 },
    });
    const mergedAdded = mergeConversationDetail(prev, addDelta, 3);
    expect(mergedAdded.authorAvatars).toEqual({ [co1]: png1, [co2]: png2, [co3]: png3 });

    // 3. Delta message from a co-commenter without an entry in delta.authorAvatars drops their erased/cleared avatar.
    const erasedDelta = makeDetail([msg(5, { authorIdentityId: co2 })], { conversation: thread });
    const mergedErased = mergeConversationDetail(mergedAdded, erasedDelta, 4);
    expect(mergedErased.authorAvatars).toEqual({ [co1]: png1, [co3]: png3 });

    // 4. Pruning when maxMessages drops an author's messages removes their stale avatar entry.
    const pruned = mergeConversationDetail(mergedAdded, makeDetail([msg(5, { authorIdentityId: co3 })], { conversation: thread, authorAvatars: { [co3]: png3 } }), 4, 2);
    expect(pruned.messages.map((m) => m.seq)).toEqual([4, 5]);
    expect(pruned.authorAvatars).toEqual({ [co3]: png3 });
  });

  it('preserves contact avatar across incremental polls when avatarVersion matches, clears on erasure, and refetches on version change (#11991)', async () => {
    const png1 = 'data:image/png;base64,AAAA';
    const png2 = 'data:image/png;base64,BBBB';
    const v1 = '2026-12-23T05:00:00.000Z';
    const v2 = '2026-12-23T05:10:00.000Z';
    const calls: Array<{ conversationId: string; afterSeq?: number }> = [];
    let cached: ConversationDetail | undefined;

    // 1. Initial full fetch returns avatarDataUrl + avatarVersion.
    cached = await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([msg(1)], {
          conversation: summary({
            lastSeq: 1,
            contact: { identityId: 'ct1', displayName: 'Lan', avatarDataUrl: png1, avatarVersion: v1, idTail: '1234', partyId: null, partyName: null },
          }),
        });
      },
    });
    expect(calls).toEqual([{ conversationId: 'c1' }]);
    expect(cached.conversation.contact.avatarDataUrl).toBe(png1);

    // 2. Incremental poll omits avatarDataUrl while keeping the same avatarVersion -> no full refetch, cached avatar preserved.
    cached = await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([], {
          conversation: summary({
            lastSeq: 1,
            contact: { identityId: 'ct1', displayName: 'Lan', avatarDataUrl: null, avatarVersion: v1, idTail: '1234', partyId: null, partyName: null },
          }),
        });
      },
    });
    expect(calls).toEqual([{ conversationId: 'c1' }, { conversationId: 'c1', afterSeq: 1 }]);
    expect(cached.conversation.contact.avatarDataUrl).toBe(png1);

    // 3. Incremental poll reports a new non-null avatarVersion -> triggers one full refetch to load updated bytes.
    cached = await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      fetchDetail: async (input) => {
        calls.push(input);
        if (input.afterSeq !== undefined) {
          return makeDetail([], {
            conversation: summary({
              lastSeq: 1,
              contact: { identityId: 'ct1', displayName: 'Lan', avatarDataUrl: null, avatarVersion: v2, idTail: '1234', partyId: null, partyName: null },
            }),
          });
        }
        return makeDetail([msg(1)], {
          conversation: summary({
            lastSeq: 1,
            contact: { identityId: 'ct1', displayName: 'Lan', avatarDataUrl: png2, avatarVersion: v2, idTail: '1234', partyId: null, partyName: null },
          }),
        });
      },
    });
    expect(calls.slice(-2)).toEqual([{ conversationId: 'c1', afterSeq: 1 }, { conversationId: 'c1' }]);
    expect(cached.conversation.contact.avatarDataUrl).toBe(png2);

    // 4. Incremental poll reports avatarVersion: null (contact erased) -> clears avatarDataUrl immediately without full refetch.
    cached = await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([], {
          conversation: summary({
            lastSeq: 1,
            contact: { identityId: 'ct1', displayName: 'Lan', avatarDataUrl: null, avatarVersion: null, idTail: '1234', partyId: null, partyName: null },
          }),
        });
      },
    });
    expect(calls.at(-1)).toEqual({ conversationId: 'c1', afterSeq: 1 });
    expect(cached.conversation.contact.avatarDataUrl).toBeNull();
  });

  it('sends afterSeq on subsequent polls, falls back to full fetch on seq regression or forceFull/resync', async () => {
    const calls: Array<{ conversationId: string; afterSeq?: number }> = [];
    let cached: ConversationDetail | undefined;

    // 1. Initial load omits afterSeq.
    cached = await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([msg(1), msg(2)]);
      },
    });
    expect(calls).toEqual([{ conversationId: 'c1' }]);

    // 2. Next poll passes afterSeq=2 and merges msg(3).
    cached = await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([msg(3)], { conversation: summary({ lastSeq: 3 }) });
      },
    });
    expect(calls.at(-1)).toEqual({ conversationId: 'c1', afterSeq: 2 });
    expect(cached.messages.map((m) => m.seq)).toEqual([1, 2, 3]);

    // 3. Sequence regression (server lastSeq < afterSeq) triggers full fallback fetch.
    cached = await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      fetchDetail: async (input) => {
        calls.push(input);
        return input.afterSeq !== undefined
          ? makeDetail([], { conversation: summary({ lastSeq: 1 }) })
          : makeDetail([msg(1)], { conversation: summary({ lastSeq: 1 }) });
      },
    });
    expect(calls.slice(-2)).toEqual([{ conversationId: 'c1', afterSeq: 3 }, { conversationId: 'c1' }]);
    expect(cached.messages.map((m) => m.seq)).toEqual([1]);

    // 4. markConversationFullRefresh and markAllConversationsFullRefresh force one full fetch and only clear AFTER resolve without abort.
    markConversationFullRefresh('c1');
    expect(needsConversationFullRefresh('c1')).toBe(true);
    const ac = new AbortController();
    ac.abort();
    await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      signal: ac.signal,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([msg(1), msg(2)]);
      },
    });
    // Aborted full fetch keeps the flag set so a StrictMode/retry fetch still runs full.
    expect(needsConversationFullRefresh('c1')).toBe(true);

    // Resolving a full fetch clears the flag unless a newer markConversationFullRefresh arrived mid-flight.
    cached = await fetchConversationDetailIncremental('c1', {
      getCached: () => cached,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([msg(1), msg(2)]);
      },
    });
    expect(calls.at(-1)).toEqual({ conversationId: 'c1' });
    expect(needsConversationFullRefresh('c1')).toBe(false);

    // Switching to c2 and back to c1 forces full fetch on switch, then incremental on next poll.
    const cachedC2 = await fetchConversationDetailIncremental('c2', {
      getCached: () => makeDetail([msg(1)], { conversation: summary({ id: 'c2', lastSeq: 1 }) }),
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([msg(1)], { conversation: summary({ id: 'c2', lastSeq: 1 }) });
      },
    });
    expect(calls.at(-1)).toEqual({ conversationId: 'c2' });
    await fetchConversationDetailIncremental('c2', {
      getCached: () => cachedC2,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([], { conversation: summary({ id: 'c2', lastSeq: 1 }) });
      },
    });
    expect(calls.at(-1)).toEqual({ conversationId: 'c2', afterSeq: 1 });

    // markAllConversationsFullRefresh forces full refresh on c2 once.
    markAllConversationsFullRefresh();
    expect(needsConversationFullRefresh('c2')).toBe(true);
    await fetchConversationDetailIncremental('c2', {
      getCached: () => cachedC2,
      fetchDetail: async (input) => {
        calls.push(input);
        return makeDetail([msg(1)], { conversation: summary({ id: 'c2', lastSeq: 1 }) });
      },
    });
    expect(calls.at(-1)).toEqual({ conversationId: 'c2' });
    expect(needsConversationFullRefresh('c2')).toBe(false);
  });

  it('performs periodic full reconciliation when SSE is down without forcing full reads while SSE is live', async () => {
    const calls: Array<{ conversationId: string; afterSeq?: number }> = [];
    const base = makeDetail([msg(1), msg(2)]);
    const fetchDetail = async (input: { conversationId: string; afterSeq?: number }) => {
      calls.push(input);
      return input.afterSeq === undefined ? base : makeDetail([], { conversation: summary({ lastSeq: 2 }) });
    };

    // Initial load (full), followed by 2 incremental polls while SSE is down -> 3rd poll reconciles full (reconcileEvery: 2).
    await fetchConversationDetailIncremental('c1', { getCached: () => undefined, fetchDetail, streamLive: false, reconcileEvery: 2 });
    await fetchConversationDetailIncremental('c1', { getCached: () => base, fetchDetail, streamLive: false, reconcileEvery: 2 });
    await fetchConversationDetailIncremental('c1', { getCached: () => base, fetchDetail, streamLive: false, reconcileEvery: 2 });
    await fetchConversationDetailIncremental('c1', { getCached: () => base, fetchDetail, streamLive: false, reconcileEvery: 2 });
    await fetchConversationDetailIncremental('c1', { getCached: () => base, fetchDetail, streamLive: false, reconcileEvery: 2 });
    expect(calls).toEqual([
      { conversationId: 'c1' },
      { conversationId: 'c1', afterSeq: 2 },
      { conversationId: 'c1', afterSeq: 2 },
      { conversationId: 'c1' },
      { conversationId: 'c1', afterSeq: 2 },
    ]);

    // While SSE is live, repeated hint-driven fetches stay incremental (conversation_message handles in-place mutations).
    calls.length = 0;
    for (let i = 0; i < 4; i += 1) {
      await fetchConversationDetailIncremental('c1', { getCached: () => base, fetchDetail, streamLive: true, reconcileEvery: 2 });
    }
    expect(calls).toEqual([
      { conversationId: 'c1', afterSeq: 2 },
      { conversationId: 'c1', afterSeq: 2 },
      { conversationId: 'c1', afterSeq: 2 },
      { conversationId: 'c1', afterSeq: 2 },
    ]);
  });

  it('schedules one-shot refresh for composing TTL and replyWindowUntil while staying idle when nothing expires', () => {
    const now = Date.parse('2026-12-14T10:00:00.000Z');
    expect(nextConversationExpiryMs({ replyAllowed: true, replyWindowUntil: null, hasComposing: false, nowMs: now })).toBeNull();
    expect(nextConversationExpiryMs({ replyAllowed: false, replyWindowUntil: '2026-12-14T10:05:00.000Z', hasComposing: false, nowMs: now })).toBeNull();
    expect(nextConversationExpiryMs({ replyAllowed: false, replyWindowUntil: null, hasComposing: true, nowMs: now })).toBe(COMPOSING_EXPIRY_REFRESH_MS);
    expect(nextConversationExpiryMs({ replyAllowed: true, replyWindowUntil: '2026-12-14T10:00:30.000Z', hasComposing: false, nowMs: now })).toBe(31_000);
    // Earliest of composing (61s) vs reply window (31s) wins.
    expect(nextConversationExpiryMs({ replyAllowed: true, replyWindowUntil: '2026-12-14T10:00:30.000Z', hasComposing: true, nowMs: now })).toBe(31_000);
    // Slight past window (within clock-skew grace) retries gently; far-past window does not spin.
    expect(nextConversationExpiryMs({ replyAllowed: true, replyWindowUntil: '2026-12-14T09:59:50.000Z', hasComposing: false, nowMs: now })).toBe(15_000);
    expect(nextConversationExpiryMs({ replyAllowed: true, replyWindowUntil: '2026-12-14T09:50:00.000Z', hasComposing: false, nowMs: now })).toBeNull();
  });
});

describe('Inbox polling suppression when stream is live or tab is hidden (#8202)', () => {
  beforeEach(() => {
    state.streamLive = false;
    state.pageVisible = true;
    state.onBecomeVisibleCallbacks = [];
    state.queries = [];
    state.infiniteQueries = [];
    state.refetchCalls = 0;
    state.detail = makeDetail([msg(1), msg(2)]);
    clearConversationFullRefreshState();
  });

  it('computes polling interval across stream, visibility, search, and paused states', () => {
    expect(conversationPollInterval({ active: true, streamLive: false, pageVisible: true, intervalMs: POLL_MS })).toBe(POLL_MS);
    expect(conversationPollInterval({ active: true, streamLive: true, pageVisible: true, intervalMs: POLL_MS })).toBe(false);
    expect(conversationPollInterval({ active: true, streamLive: false, pageVisible: false, intervalMs: POLL_MS })).toBe(false);
    expect(conversationPollInterval({ active: true, streamLive: false, pageVisible: true, searching: true, intervalMs: POLL_MS })).toBe(false);
    expect(conversationPollInterval({ active: false, streamLive: false, pageVisible: true, intervalMs: POLL_MS })).toBe(false);
  });

  it('stops 6-second polling on list, counts, thread, and contact panel when SSE stream is live, and falls back when disconnected', () => {
    state.streamLive = true;
    wrap(<InboxScreen search={{}} onSearch={() => undefined} />);
    wrap(<ConversationThread conversationId="c1" onGone={() => undefined} />);
    wrap(<ContactPanel conversationId="c1" onOpen={() => undefined} onErased={() => undefined} />);
    expect(state.infiniteQueries[0]?.refetchInterval).toBe(false);
    const countsLive = state.queries.find((q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'conversations' && q.queryKey[1] === 'counts');
    expect(countsLive?.refetchInterval).toBe(false);
    const detailsLive = state.queries.filter((q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'conversations' && q.queryKey[1] === 'get');
    expect(detailsLive.length).toBeGreaterThanOrEqual(2);
    for (const q of detailsLive) expect(q.refetchInterval).toBe(false);

    // Disconnected stream falls back to POLL_MS (except when search `q` is set).
    state.streamLive = false;
    state.queries = [];
    state.infiniteQueries = [];
    wrap(<PagesProbe />);
    expect(state.infiniteQueries[0]?.refetchInterval).toBe(POLL_MS);
    state.infiniteQueries = [];
    wrap(<PagesProbe q="ship" />);
    expect(state.infiniteQueries[0]?.refetchInterval).toBe(false);
  });

  it('pauses polling while document is hidden and triggers immediate refresh when becoming visible again', () => {
    state.streamLive = false;
    state.pageVisible = false;
    wrap(<InboxScreen search={{}} onSearch={() => undefined} />);
    wrap(<ConversationThread conversationId="c1" onGone={() => undefined} />);
    expect(state.infiniteQueries[0]?.refetchInterval).toBe(false);
    const countsHidden = state.queries.find((q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'conversations' && q.queryKey[1] === 'counts');
    const detailHidden = state.queries.find((q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'conversations' && q.queryKey[1] === 'get');
    expect(countsHidden?.refetchInterval).toBe(false);
    expect(detailHidden?.refetchInterval).toBe(false);

    // Invoking the registered visibility-return callbacks triggers immediate refetch when stream is down.
    const callbacks = state.onBecomeVisibleCallbacks.filter((fn): fn is () => void => typeof fn === 'function');
    expect(callbacks.length).toBeGreaterThanOrEqual(3);
    for (const cb of callbacks) cb();
    expect(state.refetchCalls).toBe(callbacks.length);

    // When stream is live, visibility-return callbacks do not force redundant immediate refetches.
    state.streamLive = true;
    state.onBecomeVisibleCallbacks = [];
    state.refetchCalls = 0;
    wrap(<InboxScreen search={{}} onSearch={() => undefined} />);
    wrap(<ConversationThread conversationId="c1" onGone={() => undefined} />);
    for (const cb of state.onBecomeVisibleCallbacks) cb?.();
    expect(state.refetchCalls).toBe(0);
  });
});

describe('useDocumentVisible real visibilitychange listener (#8202)', () => {
  const harness = createScopedDomHarness();

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('reacts to document.hidden changes and invokes onBecomeVisible only on hidden -> visible transition', async () => {
    const { useDocumentVisible: realUseDocumentVisible } = await vi.importActual<typeof import('../src/lib/use-document-visible.ts')>(
      '../src/lib/use-document-visible.ts',
    );
    const body = harness.installScopedDom();
    const doc = globalThis.document as unknown as {
      hidden: boolean;
      oninput?: unknown;
      onchange?: unknown;
      addEventListener?: (type: string, fn: () => void, opts?: unknown) => void;
      removeEventListener?: (type: string, fn: () => void, opts?: unknown) => void;
    };
    doc.oninput = null;
    doc.onchange = null;
    const origAdd = doc.addEventListener?.bind(doc);
    const origRemove = doc.removeEventListener?.bind(doc);
    const listeners = new Set<() => void>();
    doc.hidden = false;
    doc.addEventListener = (type, fn, opts) => {
      if (type === 'visibilitychange') listeners.add(fn);
      else origAdd?.(type, fn, opts);
    };
    doc.removeEventListener = (type, fn, opts) => {
      if (type === 'visibilitychange') listeners.delete(fn);
      else origRemove?.(type, fn, opts);
    };
    const { createRoot } = await import('react-dom/client');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const seen: boolean[] = [];
    let returnedCount = 0;

    function Probe() {
      const visible = realUseDocumentVisible(() => {
        returnedCount += 1;
      });
      seen.push(visible);
      return <div data-visible={String(visible)} />;
    }

    await act(async () => {
      root.render(<Probe />);
    });
    expect(seen.at(-1)).toBe(true);
    expect(returnedCount).toBe(0);

    await act(async () => {
      doc.hidden = true;
      for (const fn of listeners) fn();
    });
    expect(seen.at(-1)).toBe(false);
    expect(returnedCount).toBe(0);

    await act(async () => {
      doc.hidden = false;
      for (const fn of listeners) fn();
    });
    expect(seen.at(-1)).toBe(true);
    expect(returnedCount).toBe(1);

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
    expect(listeners.size).toBe(0);
  });
});
