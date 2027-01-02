// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile Messenger tab: 2-section Channels + Direct messages partitioning,
// search filtering, unread aggregation, message ordering/sending helpers, and org-switch cache wipe.

import { describe, expect, it } from 'vitest';
import {
  MESSENGER_MESSAGES_EN,
  MESSENGER_MESSAGES_VI,
} from '../src/screens/messenger/i18n-messenger.ts';
import {
  MESSENGER_MESSAGE_PAGE_LIMIT,
  buildMessengerThreadScopeKey,
  createInitialMessengerOlderPagesState,
  formatMessengerBadgeCount,
  formatMessengerChannelPrefix,
  hasMessengerHistoryGap,
  mergeMessengerMessages,
  mergeOlderMessengerPage,
  mergeSentMessage,
  orderMessengerMessages,
  partitionMessengerChannels,
  resolveMessengerSenderLabel,
  resolveMessengerThreadTimeline,
  resolveNextMessengerCursor,
  totalMessengerUnread,
  validateMessengerDraft,
  type MessengerChannelView,
  type MessengerMessageListResult,
  type MessengerMessageView,
} from '../src/screens/messenger/model.ts';
import { createMessengerPaginationController } from '../src/screens/messenger/pagination.ts';
import { wipeVyAndMessengerQueries } from '../src/screens/vy/model.ts';

function makeChannel(overrides: Partial<MessengerChannelView> = {}): MessengerChannelView {
  return {
    id: 'ch-1',
    kind: 'public',
    slug: 'general',
    name: 'Chung',
    description: 'Kênh chung công ty',
    objectType: null,
    objectId: null,
    isDefault: false,
    createdBy: 'u-1',
    lastMessageAt: '2026-12-21T08:00:00Z',
    messageCount: 10,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-21T08:00:00Z',
    isMember: true,
    memberRole: 'member',
    unreadCount: 0,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessengerMessageView> = {}): MessengerMessageView {
  return {
    id: 'msg-1',
    channelId: 'ch-1',
    parentMessageId: null,
    senderKind: 'user',
    authorUserId: 'u-1',
    body: 'Xin chào đội ngũ',
    mentions: [],
    mentionsVy: false,
    objectType: null,
    objectId: null,
    approvalId: null,
    approvalCard: null,
    replyCount: 0,
    reactions: [],
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-21T08:00:00Z',
    updatedAt: '2026-12-21T08:00:00Z',
    ...overrides,
  };
}

describe('mobile Messenger 2-section partitioning and search', () => {
  it('partitions into Channels, Direct messages, and optional object threads with default channel first', () => {
    const channels: MessengerChannelView[] = [
      makeChannel({
        id: 'ch-sales',
        kind: 'public',
        slug: 'sales',
        name: 'Kinh doanh',
        lastMessageAt: '2026-12-21T09:00:00Z',
      }),
      makeChannel({
        id: 'ch-general',
        kind: 'public',
        slug: 'general',
        name: 'Chung',
        isDefault: true,
        lastMessageAt: '2026-12-21T07:00:00Z',
      }),
      makeChannel({
        id: 'ch-private',
        kind: 'private',
        slug: 'finance-ops',
        name: 'Kế toán nội bộ',
        lastMessageAt: '2026-12-21T10:00:00Z',
      }),
      makeChannel({
        id: 'dm-an',
        kind: 'dm',
        slug: null,
        name: 'Nguyễn Văn An',
        lastMessageAt: '2026-12-21T09:30:00Z',
        unreadCount: 2,
      }),
      makeChannel({
        id: 'dm-binh',
        kind: 'dm',
        slug: null,
        name: 'Trần Thị Bình',
        lastMessageAt: '2026-12-21T11:00:00Z',
        unreadCount: 1,
      }),
      makeChannel({
        id: 'obj-inv',
        kind: 'private',
        slug: null,
        name: 'Hóa đơn #INV-001',
        objectType: 'invoice',
        objectId: '00000000-0000-4000-8000-000000000001',
        lastMessageAt: '2026-12-21T08:30:00Z',
      }),
    ];

    const partitioned = partitionMessengerChannels(channels);
    expect(partitioned.channels.map((c) => c.id)).toEqual(['ch-general', 'ch-private', 'ch-sales']);
    expect(partitioned.dms.map((c) => c.id)).toEqual(['dm-binh', 'dm-an']);
    expect(partitioned.objectThreads.map((c) => c.id)).toEqual(['obj-inv']);
  });

  it('filters across name, slug, and description case-insensitively', () => {
    const channels: MessengerChannelView[] = [
      makeChannel({ id: 'ch-1', slug: 'ops', name: 'Vận hành', description: 'Theo dõi giao hàng' }),
      makeChannel({ id: 'dm-1', kind: 'dm', slug: null, name: 'Minh Anh', description: '' }),
    ];

    expect(partitionMessengerChannels(channels, 'giao hàng').channels.map((c) => c.id)).toEqual(['ch-1']);
    expect(partitionMessengerChannels(channels, 'OPS').channels.map((c) => c.id)).toEqual(['ch-1']);
    expect(partitionMessengerChannels(channels, 'minh').dms.map((c) => c.id)).toEqual(['dm-1']);
    expect(partitionMessengerChannels(channels, 'minh').channels).toEqual([]);
  });
});

describe('mobile Messenger unread aggregation and prefixes', () => {
  it('sums unread counts for active non-archived channels only and caps badge at 99+', () => {
    const channels: MessengerChannelView[] = [
      makeChannel({ id: 'ch-1', unreadCount: 4 }),
      makeChannel({ id: 'dm-1', kind: 'dm', unreadCount: 7 }),
      makeChannel({ id: 'ch-archived', unreadCount: 50, archivedAt: '2026-12-20T00:00:00Z' }),
      makeChannel({ id: 'ch-zero', unreadCount: 0 }),
    ];

    expect(totalMessengerUnread(channels)).toBe(11);
    expect(formatMessengerBadgeCount(11)).toBe('11');
    expect(formatMessengerBadgeCount(99)).toBe('99');
    expect(formatMessengerBadgeCount(120)).toBe('99+');
  });

  it('formats channel prefixes for public, private, and dm', () => {
    expect(formatMessengerChannelPrefix({ kind: 'public' })).toBe('#');
    expect(formatMessengerChannelPrefix({ kind: 'private' })).toBe('🔒');
    expect(formatMessengerChannelPrefix({ kind: 'dm' })).toBe('@');
  });
});

describe('mobile Messenger messages ordering, sending, and sender labels', () => {
  it('orders messages chronologically and merges sent messages idempotently', () => {
    const m2 = makeMessage({ id: 'm-2', createdAt: '2026-12-21T08:05:00Z', body: 'Second' });
    const m1 = makeMessage({ id: 'm-1', createdAt: '2026-12-21T08:01:00Z', body: 'First' });
    const ordered = orderMessengerMessages([m2, m1]);
    expect(ordered.map((m) => m.id)).toEqual(['m-1', 'm-2']);

    const m3 = makeMessage({ id: 'm-3', createdAt: '2026-12-21T08:06:00Z', body: 'Third' });
    const withM3 = mergeSentMessage(ordered, m3);
    expect(withM3.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3']);

    // Idempotent duplicate send replaces by id rather than duplicating.
    const deduped = mergeSentMessage(withM3, { ...m3, body: 'Third updated' });
    expect(deduped).toHaveLength(3);
    expect(deduped[2]?.body).toBe('Third updated');
  });

  it('validates message drafts and resolves sender labels cleanly', () => {
    expect(validateMessengerDraft('   ')).toEqual({ ok: false });
    expect(validateMessengerDraft('  Chào cả nhóm  ')).toEqual({ ok: true, body: 'Chào cả nhóm' });

    const labels = { you: 'Bạn', vy: 'Vy', system: 'Hệ thống', member: 'Thành viên' };
    expect(resolveMessengerSenderLabel({ senderKind: 'vy', authorUserId: null }, 'u-1', labels)).toBe('Vy');
    expect(resolveMessengerSenderLabel({ senderKind: 'system', authorUserId: null }, 'u-1', labels)).toBe('Hệ thống');
    expect(resolveMessengerSenderLabel({ senderKind: 'user', authorUserId: 'u-1' }, 'u-1', labels)).toBe('Bạn');
    expect(resolveMessengerSenderLabel({ senderKind: 'user', authorUserId: 'u-2' }, 'u-1', labels)).toBe('Thành viên');
  });

  it('wipes messenger query cache on org switch', () => {
    const keys: Array<readonly unknown[]> = [];
    wipeVyAndMessengerQueries((filter) => keys.push(filter.queryKey));
    expect(keys).toContainEqual(['messenger']);
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('mobile Messenger older-message pagination (#11124)', () => {
  it('resolves nextCursor safely and guards against empty pages and cursor loops', () => {
    const m1 = makeMessage({ id: 'm-1' });
    expect(resolveNextMessengerCursor(undefined)).toBeNull();
    expect(resolveNextMessengerCursor({ items: [m1], hasMore: false, nextCursor: 'm-1' })).toBeNull();
    expect(resolveNextMessengerCursor({ items: [], hasMore: true, nextCursor: 'm-1' })).toBeNull();
    expect(resolveNextMessengerCursor({ items: [m1], hasMore: true, nextCursor: null })).toBeNull();
    expect(resolveNextMessengerCursor({ items: [m1], hasMore: true, nextCursor: '   ' })).toBeNull();
    expect(resolveNextMessengerCursor({ items: [m1], hasMore: true, nextCursor: ' m-1 ' })).toBe('m-1');
    // Server repeating the same cursor stops pagination to prevent an infinite loop.
    expect(resolveNextMessengerCursor({ items: [m1], hasMore: true, nextCursor: 'm-1' }, 'm-1')).toBeNull();
  });

  it('deduplicates overlapping pages by ID so newer edits and sent messages win', () => {
    const m1Old = makeMessage({ id: 'm-1', createdAt: '2026-12-21T08:01:00Z', body: 'Old 1' });
    const m2Old = makeMessage({ id: 'm-2', createdAt: '2026-12-21T08:02:00Z', body: 'Old 2' });
    const m2Edited = makeMessage({
      id: 'm-2',
      createdAt: '2026-12-21T08:02:00Z',
      body: 'Edited 2',
      editedAt: '2026-12-21T08:04:00Z',
    });
    const m3New = makeMessage({ id: 'm-3', createdAt: '2026-12-21T08:05:00Z', body: 'New 3' });

    const merged = mergeMessengerMessages([m2Old, m1Old], [m3New, m2Edited]);
    expect(merged.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(merged[1]?.body).toBe('Edited 2');
    expect(merged[1]?.editedAt).toBe('2026-12-21T08:04:00Z');

    const withOlder = mergeOlderMessengerPage([m2Edited, m3New], [m2Old, m1Old]);
    expect(withOlder.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(withOlder[1]?.body).toBe('Edited 2');
  });

  it('paginates multiple older pages via beforeId / nextCursor and guards against double-tap', async () => {
    const scopeKey = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-1',
    });

    const m1 = makeMessage({ id: 'm-001', channelId: 'ch-1', createdAt: '2026-12-21T08:01:00Z', body: 'First' });
    const m2 = makeMessage({ id: 'm-002', channelId: 'ch-1', createdAt: '2026-12-21T08:02:00Z', body: 'Second' });
    const m3 = makeMessage({ id: 'm-003', channelId: 'ch-1', createdAt: '2026-12-21T08:03:00Z', body: 'Third' });
    const m4 = makeMessage({ id: 'm-004', channelId: 'ch-1', createdAt: '2026-12-21T08:04:00Z', body: 'Fourth' });
    const m5 = makeMessage({ id: 'm-005', channelId: 'ch-1', createdAt: '2026-12-21T08:05:00Z', body: 'Fifth' });
    const foreign = makeMessage({ id: 'm-foreign', channelId: 'ch-other', createdAt: '2026-12-21T08:00:00Z', body: 'Wrong channel' });

    const latestPage: MessengerMessageListResult = {
      items: [m5, m4],
      nextCursor: 'm-004',
      hasMore: true,
    };

    const requests: Array<{ channelId: string; beforeId: string; limit: number }> = [];
    const firstOlderDeferred = createDeferred<MessengerMessageListResult>();

    const controller = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: async (input) => {
        requests.push(input);
        if (input.beforeId === 'm-004') {
          return firstOlderDeferred.promise;
        }
        return {
          items: [m1, foreign],
          nextCursor: null,
          hasMore: false,
        };
      },
    });

    // Initial state derives nextCursor from latestPage.
    const initialTimeline = resolveMessengerThreadTimeline(latestPage, controller.getState(), scopeKey);
    expect(initialTimeline.messages.map((m) => m.id)).toEqual(['m-004', 'm-005']);
    expect(initialTimeline.hasMoreOlder).toBe(true);
    expect(initialTimeline.nextCursor).toBe('m-004');
    expect(initialTimeline.hasLoadedOlder).toBe(false);

    // Concurrent double-tap only fires one RPC.
    const load1 = controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage });
    const duplicateLoad = controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage });
    expect(await duplicateLoad).toBe('skipped');
    expect(requests).toEqual([{ channelId: 'ch-1', beforeId: 'm-004', limit: MESSENGER_MESSAGE_PAGE_LIMIT }]);
    expect(controller.getState().loading).toBe(true);

    // Resolve page 2 (intentionally includes overlapping m4 to verify deduplication).
    firstOlderDeferred.resolve({
      items: [m4, m3, m2],
      nextCursor: 'm-002',
      hasMore: true,
    });
    expect(await load1).toBe('loaded');

    const afterPage2 = resolveMessengerThreadTimeline(latestPage, controller.getState(), scopeKey);
    expect(afterPage2.messages.map((m) => m.id)).toEqual(['m-002', 'm-003', 'm-004', 'm-005']);
    expect(afterPage2.hasMoreOlder).toBe(true);
    expect(afterPage2.nextCursor).toBe('m-002');
    expect(afterPage2.hasLoadedOlder).toBe(true);

    // Load final page 3 (foreign channel item must be filtered out).
    expect(await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage })).toBe('loaded');
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({ channelId: 'ch-1', beforeId: 'm-002', limit: MESSENGER_MESSAGE_PAGE_LIMIT });

    const afterPage3 = resolveMessengerThreadTimeline(latestPage, controller.getState(), scopeKey);
    expect(afterPage3.messages.map((m) => m.id)).toEqual(['m-001', 'm-002', 'm-003', 'm-004', 'm-005']);
    expect(afterPage3.hasMoreOlder).toBe(false);
    expect(afterPage3.nextCursor).toBeNull();
    expect(afterPage3.hasLoadedOlder).toBe(true);

    // Further loadOlder calls are skipped once history is exhausted.
    expect(await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage })).toBe('skipped');
    expect(requests).toHaveLength(2);
  });

  it('preserves boundary and newly arrived/sent messages when latestPage advances while loading older', async () => {
    const scopeKey = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-1',
    });

    const m1 = makeMessage({ id: 'm-1', channelId: 'ch-1', createdAt: '2026-12-21T08:01:00Z' });
    const m2 = makeMessage({ id: 'm-2', channelId: 'ch-1', createdAt: '2026-12-21T08:02:00Z' });
    const m3 = makeMessage({ id: 'm-3', channelId: 'ch-1', createdAt: '2026-12-21T08:03:00Z' });
    const m4 = makeMessage({ id: 'm-4', channelId: 'ch-1', createdAt: '2026-12-21T08:04:00Z' });
    const m5 = makeMessage({ id: 'm-5', channelId: 'ch-1', createdAt: '2026-12-21T08:05:00Z' });

    const pageAtRequest: MessengerMessageListResult = {
      items: [m4, m3],
      nextCursor: 'm-3',
      hasMore: true,
    };
    const deferred = createDeferred<MessengerMessageListResult>();
    const controller = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: () => deferred.promise,
    });

    const pending = controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage: pageAtRequest });

    // While older fetch is in flight, a new message m5 arrives and pushes m3 off the latest page window.
    const newerLatestPage: MessengerMessageListResult = {
      items: [m5, { ...m4, body: 'Edited while loading older' }],
      nextCursor: 'm-4',
      hasMore: true,
    };

    deferred.resolve({
      items: [m2, m1],
      nextCursor: null,
      hasMore: false,
    });
    expect(await pending).toBe('loaded');

    const timeline = resolveMessengerThreadTimeline(newerLatestPage, controller.getState(), scopeKey);
    // Zero gap: m3 is retained from pre-request snapshot, m4 reflects latest edit, m5 is appended at bottom.
    expect(timeline.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5']);
    expect(timeline.messages[3]?.body).toBe('Edited while loading older');
    expect(timeline.hasMoreOlder).toBe(false);
  });

  it('aborts and discards stale responses on channel switch and switching back', async () => {
    const scopeA = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-a',
    });
    const scopeB = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-b',
    });

    const aLatest: MessengerMessageListResult = {
      items: [makeMessage({ id: 'a-2', channelId: 'ch-a', createdAt: '2026-12-21T08:02:00Z' })],
      nextCursor: 'a-2',
      hasMore: true,
    };
    const bLatest: MessengerMessageListResult = {
      items: [makeMessage({ id: 'b-2', channelId: 'ch-b', createdAt: '2026-12-21T08:02:00Z' })],
      nextCursor: 'b-2',
      hasMore: true,
    };

    const deferredA = createDeferred<MessengerMessageListResult>();
    const signals: AbortSignal[] = [];

    const controller = createMessengerPaginationController({
      initialScopeKey: scopeA,
      fetchPage: (_input, opts) => {
        signals.push(opts.signal);
        return deferredA.promise;
      },
    });

    const loadA = controller.loadOlder({ scopeKey: scopeA, channelId: 'ch-a', latestPage: aLatest });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Switching to Channel B aborts Channel A's in-flight request and resets state immediately.
    controller.setScope(scopeB);
    expect(signals[0]?.aborted).toBe(true);
    expect(controller.getState()).toEqual(createInitialMessengerOlderPagesState(scopeB));

    // Even if user switches back to Channel A before the slow response resolves, stale response is ignored.
    controller.setScope(scopeA);
    deferredA.resolve({
      items: [makeMessage({ id: 'a-1', channelId: 'ch-a', createdAt: '2026-12-21T08:01:00Z' })],
      nextCursor: null,
      hasMore: false,
    });
    expect(await loadA).toBe('aborted');
    expect(controller.getState().initialized).toBe(false);
    expect(controller.getState().items).toEqual([]);

    // Synchronous scope guard in resolveMessengerThreadTimeline ignores mismatched scope state.
    const timelineB = resolveMessengerThreadTimeline(bLatest, controller.getState(), scopeB);
    expect(timelineB.messages.map((m) => m.id)).toEqual(['b-2']);
    expect(timelineB.hasMoreOlder).toBe(true);
  });

  it('discards stale rejections on channel switch without setting error on the new channel', async () => {
    const scopeA = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-a',
    });
    const scopeB = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-b',
    });

    const deferredA = createDeferred<MessengerMessageListResult>();
    const controller = createMessengerPaginationController({
      initialScopeKey: scopeA,
      fetchPage: () => deferredA.promise,
    });

    const loadA = controller.loadOlder({
      scopeKey: scopeA,
      channelId: 'ch-a',
      latestPage: {
        items: [makeMessage({ id: 'a-2', channelId: 'ch-a' })],
        nextCursor: 'a-2',
        hasMore: true,
      },
    });

    controller.setScope(scopeB);
    deferredA.reject(new Error('network reset'));
    expect(await loadA).toBe('aborted');
    expect(controller.getState().scopeKey).toBe(scopeB);
    expect(controller.getState().error).toBe(false);
    expect(controller.getState().loading).toBe(false);
  });

  it('preserves loaded messages and cursor on error and retries with the same beforeId', async () => {
    const scopeKey = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-1',
    });

    const m1 = makeMessage({ id: 'm-1', channelId: 'ch-1', createdAt: '2026-12-21T08:01:00Z' });
    const m2 = makeMessage({ id: 'm-2', channelId: 'ch-1', createdAt: '2026-12-21T08:02:00Z' });
    const m3 = makeMessage({ id: 'm-3', channelId: 'ch-1', createdAt: '2026-12-21T08:03:00Z' });

    const latestPage: MessengerMessageListResult = {
      items: [m3],
      nextCursor: 'm-3',
      hasMore: true,
    };

    const cursorsRequested: string[] = [];
    let attempt = 0;

    const controller = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: async (input) => {
        cursorsRequested.push(input.beforeId);
        attempt += 1;
        if (attempt === 1) {
          return { items: [m2], nextCursor: 'm-2', hasMore: true };
        }
        if (attempt === 2) {
          throw new Error('temporary network failure');
        }
        return { items: [m1], nextCursor: null, hasMore: false };
      },
    });

    // First older page succeeds.
    expect(await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage })).toBe('loaded');
    expect(resolveMessengerThreadTimeline(latestPage, controller.getState(), scopeKey).messages.map((m) => m.id)).toEqual([
      'm-2',
      'm-3',
    ]);

    // Second older page fails: previously loaded messages and nextCursor remain intact.
    expect(await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage })).toBe('error');
    const failedTimeline = resolveMessengerThreadTimeline(latestPage, controller.getState(), scopeKey);
    expect(failedTimeline.messages.map((m) => m.id)).toEqual(['m-2', 'm-3']);
    expect(failedTimeline.hasOlderError).toBe(true);
    expect(failedTimeline.hasMoreOlder).toBe(true);
    expect(failedTimeline.nextCursor).toBe('m-2');

    // Retry reuses the exact same beforeId ('m-2') and clears the error on success.
    expect(await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage })).toBe('loaded');
    expect(cursorsRequested).toEqual(['m-3', 'm-2', 'm-2']);

    const recoveredTimeline = resolveMessengerThreadTimeline(latestPage, controller.getState(), scopeKey);
    expect(recoveredTimeline.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(recoveredTimeline.hasOlderError).toBe(false);
    expect(recoveredTimeline.hasMoreOlder).toBe(false);
  });

  it('blocks pagination in read-only mode and clears loaded history on reset', async () => {
    const scopeKey = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-1',
    });
    const latestPage: MessengerMessageListResult = {
      items: [makeMessage({ id: 'm-2', channelId: 'ch-1', createdAt: '2026-12-21T08:02:00Z' })],
      nextCursor: 'm-2',
      hasMore: true,
    };

    let fetchCount = 0;
    const controller = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: async () => {
        fetchCount += 1;
        return {
          items: [makeMessage({ id: 'm-1', channelId: 'ch-1', createdAt: '2026-12-21T08:01:00Z' })],
          nextCursor: null,
          hasMore: false,
        };
      },
    });

    expect(
      await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage, isReadOnly: true }),
    ).toBe('skipped');
    expect(fetchCount).toBe(0);

    expect(await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage })).toBe('loaded');
    expect(controller.getState().items).toHaveLength(2);

    controller.reset(scopeKey);
    expect(controller.getState()).toEqual(createInitialMessengerOlderPagesState(scopeKey));
  });

  it('folds gradual multi-poll window advances without middle gaps and resets cleanly on >50-message jumps', async () => {
    const scopeKey = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-1',
    });

    const mk = (n: number) =>
      makeMessage({
        id: `m-${String(n).padStart(3, '0')}`,
        channelId: 'ch-1',
        createdAt: `2026-12-21T08:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`,
        body: `Message ${n}`,
      });

    const initialLatest: MessengerMessageListResult = {
      items: [mk(6), mk(5), mk(4)],
      nextCursor: 'm-004',
      hasMore: true,
    };

    const controller = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: async () => ({
        items: [mk(3), mk(2), mk(1)],
        nextCursor: null,
        hasMore: false,
      }),
    });

    expect(await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage: initialLatest })).toBe('loaded');

    // Gradual window advance #1 (overlaps on m-005..m-006, adds m-007..m-008).
    const poll1: MessengerMessageListResult = {
      items: [mk(8), mk(7), mk(6), mk(5)],
      nextCursor: 'm-005',
      hasMore: true,
    };
    expect(controller.syncLatestPage({ scopeKey, channelId: 'ch-1', latestPage: poll1 })).toBe('folded');
    expect(
      resolveMessengerThreadTimeline(poll1, controller.getState(), scopeKey, 'ch-1').messages.map((m) => m.id),
    ).toEqual(['m-001', 'm-002', 'm-003', 'm-004', 'm-005', 'm-006', 'm-007', 'm-008']);

    // Gradual window advance #2 pushes completely past the original initialLatest (m-006)
    // while still overlapping with folded poll1 (m-007..m-008): zero messages lost in the middle.
    const poll2: MessengerMessageListResult = {
      items: [mk(10), mk(9), mk(8), mk(7)],
      nextCursor: 'm-007',
      hasMore: true,
    };
    expect(controller.syncLatestPage({ scopeKey, channelId: 'ch-1', latestPage: poll2 })).toBe('folded');
    const afterGradual = resolveMessengerThreadTimeline(poll2, controller.getState(), scopeKey, 'ch-1');
    expect(afterGradual.messages.map((m) => m.id)).toEqual([
      'm-001',
      'm-002',
      'm-003',
      'm-004',
      'm-005',
      'm-006',
      'm-007',
      'm-008',
      'm-009',
      'm-010',
    ]);
    expect(afterGradual.hasMoreOlder).toBe(false);

    // Sudden jump of >1 full page (e.g. tab hidden while busy channel advanced to m-080..m-082):
    // no overlap with m-001..m-010 -> detects gap and resets older state so user can paginate seamlessly from m-080.
    const jumpedLatest: MessengerMessageListResult = {
      items: [mk(82), mk(81), mk(80)],
      nextCursor: 'm-080',
      hasMore: true,
    };
    expect(hasMessengerHistoryGap(controller.getState().items, jumpedLatest)).toBe(true);
    expect(controller.syncLatestPage({ scopeKey, channelId: 'ch-1', latestPage: jumpedLatest })).toBe('reset');

    const afterJump = resolveMessengerThreadTimeline(jumpedLatest, controller.getState(), scopeKey, 'ch-1');
    expect(afterJump.messages.map((m) => m.id)).toEqual(['m-080', 'm-081', 'm-082']);
    expect(afterJump.hasMoreOlder).toBe(true);
    expect(afterJump.nextCursor).toBe('m-080');
    expect(afterJump.hasLoadedOlder).toBe(false);
  });

  it('does not let a locally sent message mask a >50-message history gap', async () => {
    const scopeKey = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-1',
    });

    const mk = (n: number) =>
      makeMessage({
        id: `m-${String(n).padStart(3, '0')}`,
        channelId: 'ch-1',
        createdAt: `2026-12-21T09:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`,
        body: `Message ${n}`,
      });

    const initialLatest: MessengerMessageListResult = {
      items: [mk(6), mk(5), mk(4)],
      nextCursor: 'm-004',
      hasMore: true,
    };

    const controller = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: async () => ({
        items: [mk(3), mk(2), mk(1)],
        nextCursor: null,
        hasMore: false,
      }),
    });

    expect(await controller.loadOlder({ scopeKey, channelId: 'ch-1', latestPage: initialLatest })).toBe('loaded');

    // User sends m-090 locally while stale before the next poll arrives.
    const locallySent = mk(90);
    const excludeOverlapIds = new Set<string>([locallySent.id]);
    const cacheWithLocalSend: MessengerMessageListResult = {
      items: [locallySent, mk(6), mk(5), mk(4)],
      nextCursor: 'm-004',
      hasMore: true,
    };
    expect(
      controller.syncLatestPage({
        scopeKey,
        channelId: 'ch-1',
        latestPage: cacheWithLocalSend,
        excludeOverlapIds,
      }),
    ).toBe('folded');

    // Next server poll jumps past >1 full page and shares ONLY the locally sent m-090.
    const jumpedWithLocalSend: MessengerMessageListResult = {
      items: [locallySent, mk(89), mk(88)],
      nextCursor: 'm-088',
      hasMore: true,
    };
    expect(
      controller.syncLatestPage({
        scopeKey,
        channelId: 'ch-1',
        latestPage: jumpedWithLocalSend,
        excludeOverlapIds,
      }),
    ).toBe('reset');

    const afterReset = resolveMessengerThreadTimeline(jumpedWithLocalSend, controller.getState(), scopeKey, 'ch-1');
    expect(afterReset.messages.map((m) => m.id)).toEqual(['m-088', 'm-089', 'm-090']);
    expect(afterReset.hasMoreOlder).toBe(true);
    expect(afterReset.nextCursor).toBe('m-088');
  });

  it('folds overlapping polls arriving during first in-flight loadOlder and resets on in-flight jump', async () => {
    const scopeKey = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-1',
    });

    const mk = (n: number) =>
      makeMessage({
        id: `m-${String(n).padStart(3, '0')}`,
        channelId: 'ch-1',
        createdAt: `2026-12-21T10:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}Z`,
        body: `Message ${n}`,
      });

    // Scenario A: overlapping poll arrives during the first in-flight loadOlder,
    // then the next poll overlaps only with that mid-flight poll -> no false gap reset.
    const deferredA = createDeferred<MessengerMessageListResult>();
    const controllerA = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: () => deferredA.promise,
    });

    const initialLatest: MessengerMessageListResult = {
      items: [mk(6), mk(5), mk(4)],
      nextCursor: 'm-004',
      hasMore: true,
    };
    const pendingA = controllerA.loadOlder({ scopeKey, channelId: 'ch-1', latestPage: initialLatest });

    const midFlightPoll: MessengerMessageListResult = {
      items: [mk(8), mk(7), mk(6)],
      nextCursor: 'm-006',
      hasMore: true,
    };
    expect(controllerA.syncLatestPage({ scopeKey, channelId: 'ch-1', latestPage: midFlightPoll })).toBe('folded');

    deferredA.resolve({ items: [mk(3), mk(2), mk(1)], nextCursor: null, hasMore: false });
    expect(await pendingA).toBe('loaded');

    const nextPoll: MessengerMessageListResult = {
      items: [mk(10), mk(9), mk(8), mk(7)],
      nextCursor: 'm-007',
      hasMore: true,
    };
    expect(controllerA.syncLatestPage({ scopeKey, channelId: 'ch-1', latestPage: nextPoll })).toBe('folded');
    expect(
      resolveMessengerThreadTimeline(nextPoll, controllerA.getState(), scopeKey, 'ch-1').messages.map((m) => m.id),
    ).toEqual(['m-001', 'm-002', 'm-003', 'm-004', 'm-005', 'm-006', 'm-007', 'm-008', 'm-009', 'm-010']);

    // Scenario B: a >1-page jump arriving during the first in-flight loadOlder aborts and resets.
    const deferredB = createDeferred<MessengerMessageListResult>();
    const signalsB: AbortSignal[] = [];
    const controllerB = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: (_input, opts) => {
        signalsB.push(opts.signal);
        return deferredB.promise;
      },
    });
    const pendingB = controllerB.loadOlder({ scopeKey, channelId: 'ch-1', latestPage: initialLatest });
    const jumpedPoll: MessengerMessageListResult = {
      items: [mk(90), mk(89), mk(88)],
      nextCursor: 'm-088',
      hasMore: true,
    };
    expect(controllerB.syncLatestPage({ scopeKey, channelId: 'ch-1', latestPage: jumpedPoll })).toBe('reset');
    expect(signalsB[0]?.aborted).toBe(true);
    deferredB.resolve({ items: [mk(3), mk(2), mk(1)], nextCursor: null, hasMore: false });
    expect(await pendingB).toBe('aborted');
    expect(controllerB.getState()).toEqual(createInitialMessengerOlderPagesState(scopeKey));

    // Scenario C: cancelInFlight aborts in-flight load while preserving previously loaded older items.
    const deferredC = createDeferred<MessengerMessageListResult>();
    let attemptC = 0;
    const controllerC = createMessengerPaginationController({
      initialScopeKey: scopeKey,
      fetchPage: () => {
        attemptC += 1;
        if (attemptC === 1) {
          return Promise.resolve({ items: [mk(3)], nextCursor: 'm-003', hasMore: true });
        }
        return deferredC.promise;
      },
    });
    expect(await controllerC.loadOlder({ scopeKey, channelId: 'ch-1', latestPage: initialLatest })).toBe('loaded');
    const pendingC = controllerC.loadOlder({ scopeKey, channelId: 'ch-1', latestPage: initialLatest });
    controllerC.cancelInFlight();
    expect(controllerC.getState().loading).toBe(false);
    expect(controllerC.getState().items.map((m) => m.id)).toEqual(['m-003', 'm-004', 'm-005', 'm-006']);
    expect(controllerC.getState().nextCursor).toBe('m-003');
    deferredC.resolve({ items: [mk(2), mk(1)], nextCursor: null, hasMore: false });
    expect(await pendingC).toBe('aborted');
    expect(controllerC.getState().items.map((m) => m.id)).toEqual(['m-003', 'm-004', 'm-005', 'm-006']);
  });

  it('reports active-scope errors, suppresses aborted errors, and fails closed on access refusal', async () => {
    const scopeA = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-a',
    });
    const scopeB = buildMessengerThreadScopeKey({
      serverUrl: 'https://app.ludy.vn',
      orgSlug: 'acme',
      userId: 'u-1',
      channelId: 'ch-b',
    });

    const latestPage: MessengerMessageListResult = {
      items: [makeMessage({ id: 'a-3', channelId: 'ch-a', createdAt: '2026-12-21T08:03:00Z' })],
      nextCursor: 'a-3',
      hasMore: true,
    };

    const reportedErrors: unknown[] = [];
    let mode: 'ok' | 'transient' | 'forbidden' | 'deferred' = 'ok';
    const deferred = createDeferred<MessengerMessageListResult>();

    const controller = createMessengerPaginationController({
      initialScopeKey: scopeA,
      isAccessRefusal: (err) => err instanceof Error && err.message === 'FORBIDDEN',
      onError: (err) => reportedErrors.push(err),
      fetchPage: () => {
        if (mode === 'ok') {
          return Promise.resolve({
            items: [makeMessage({ id: 'a-2', channelId: 'ch-a', createdAt: '2026-12-21T08:02:00Z' })],
            nextCursor: 'a-2',
            hasMore: true,
          });
        }
        if (mode === 'transient') {
          return Promise.reject(new Error('NETWORK_TIMEOUT'));
        }
        if (mode === 'forbidden') {
          return Promise.reject(new Error('FORBIDDEN'));
        }
        return deferred.promise;
      },
    });

    // Load page 2 first so older history is populated.
    expect(await controller.loadOlder({ scopeKey: scopeA, channelId: 'ch-a', latestPage })).toBe('loaded');
    expect(controller.getState().items).toHaveLength(2);

    // Transient error fires onError and keeps history for retry.
    mode = 'transient';
    expect(await controller.loadOlder({ scopeKey: scopeA, channelId: 'ch-a', latestPage })).toBe('error');
    expect(reportedErrors).toHaveLength(1);
    expect(controller.getState().error).toBe(true);
    expect(controller.getState().items).toHaveLength(2);

    // Access refusal fails closed: wipes older history immediately and fires onError.
    mode = 'forbidden';
    expect(await controller.loadOlder({ scopeKey: scopeA, channelId: 'ch-a', latestPage })).toBe('refused');
    expect(reportedErrors).toHaveLength(2);
    expect(controller.getState()).toEqual(createInitialMessengerOlderPagesState(scopeA));

    // Stale/aborted rejection after channel switch must NOT fire onError.
    mode = 'deferred';
    const staleLoad = controller.loadOlder({ scopeKey: scopeA, channelId: 'ch-a', latestPage });
    controller.setScope(scopeB);
    deferred.reject(new Error('FORBIDDEN'));
    expect(await staleLoad).toBe('aborted');
    expect(reportedErrors).toHaveLength(2);
  });

  it('ships complete bilingual vi/en pagination copy without em or en dashes', () => {
    const paginationKeys = [
      'messenger.thread.loadOlder',
      'messenger.thread.loadOlderA11y',
      'messenger.thread.loadingOlder',
      'messenger.thread.loadOlderError',
      'messenger.thread.retryLoadOlder',
      'messenger.thread.retryLoadOlderA11y',
      'messenger.thread.historyStart',
    ] as const;

    for (const key of paginationKeys) {
      expect(MESSENGER_MESSAGES_VI[key].trim().length).toBeGreaterThan(0);
      expect(MESSENGER_MESSAGES_EN[key].trim().length).toBeGreaterThan(0);
      expect(MESSENGER_MESSAGES_VI[key]).not.toMatch(/[\u2014\u2013]/);
      expect(MESSENGER_MESSAGES_EN[key]).not.toMatch(/[\u2014\u2013]/);
    }
  });
});
