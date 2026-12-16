// SPDX-License-Identifier: AGPL-3.0-only
// Optimistic React Query cache helpers for Project Comms & Inbox (#9215, Refs #9213).
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import {
  createOptimisticTxStore,
  extractOrpcQueryInput,
  getCacheEpoch,
  isQueryWritable,
  type OptimisticTxHandle,
} from './cache-epoch.ts';
import type {
  ProjectCommsBookmarkItem,
  ProjectCommsChannelItem,
  ProjectCommsChannelListResult,
  ProjectCommsInboxItem,
  ProjectCommsInboxListResult,
  ProjectCommsMessageItem,
  ProjectCommsThreadGetResult,
  ProjectCommsThreadItem,
  ProjectCommsThreadListResult,
} from '@ludy/kernel-contract';

const OPTIMISTIC_COMMS_MSG_PREFIX = 'optimistic-msg-';

export function isOptimisticCommsMessageId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_COMMS_MSG_PREFIX);
}

export function makeOptimisticCommsMessageId(): string {
  const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `${OPTIMISTIC_COMMS_MSG_PREFIX}${suffix}`;
}

interface CommsCacheKeys {
  commsKey: QueryKey;
  channelsListKey: QueryKey;
  threadsListKey: QueryKey;
  threadsGetKey: QueryKey;
  inboxListKey: QueryKey;
  bookmarksListKey?: QueryKey | undefined;
}

const commsTxStore = createOptimisticTxStore();

export function enqueueCommsTx(
  queryClient: QueryClient,
  options: {
    cancelKeys: readonly QueryKey[];
    snapshotKeys: readonly QueryKey[];
    apply: () => void;
  },
): Promise<OptimisticTxHandle | null> {
  return commsTxStore.snapshotAndEnqueue(queryClient, {
    cancelKeys: options.cancelKeys,
    rootKeys: options.snapshotKeys,
    apply: options.apply,
  });
}

export function updateCommsTx(
  queryClient: QueryClient,
  handle: OptimisticTxHandle | null | undefined,
  reconcile: () => void,
): void {
  commsTxStore.updateOp(queryClient, handle, reconcile);
}

export function rollbackCommsTx(
  queryClient: QueryClient,
  handle: OptimisticTxHandle | null | undefined,
): boolean {
  return commsTxStore.rollback(queryClient, handle);
}

export function settleCommsTx(
  queryClient: QueryClient,
  handle: OptimisticTxHandle | null | undefined,
  onAllSettled: () => void,
): void {
  commsTxStore.settle(queryClient, handle, onAllSettled);
}

function updateMatchingQueries<TData>(
  queryClient: QueryClient,
  rootKey: QueryKey,
  updater: (data: TData, queryKey: QueryKey) => TData,
): void {
  if (typeof queryClient.getQueriesData !== 'function' || typeof queryClient.setQueryData !== 'function') return;
  for (const [queryKey, data] of queryClient.getQueriesData<TData>({ queryKey: rootKey })) {
    if (!data || !isQueryWritable(queryClient, queryKey)) continue;
    queryClient.setQueryData<TData>(queryKey, updater(data, queryKey));
  }
}

export function applyOptimisticCommsCreateMessage(
  queryClient: QueryClient,
  keys: Pick<CommsCacheKeys, 'threadsGetKey' | 'threadsListKey'>,
  input: {
    projectId: string;
    threadId: string;
    body: string;
    mentions?: readonly string[] | undefined;
    linkedTaskId?: string | undefined;
  },
  optimisticId: string,
  authorUserId: string | null,
  now = new Date(),
): void {
  const nowIso = now.toISOString();
  const optimisticMessage: ProjectCommsMessageItem = {
    id: optimisticId,
    projectId: input.projectId,
    threadId: input.threadId,
    authorUserId,
    body: input.body,
    mentions: input.mentions ? [...input.mentions] : [],
    linkedTaskId: input.linkedTaskId ?? null,
    reactions: {},
    editedAt: null,
    deletedAt: null,
    scheduledFor: null,
    publishedAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  updateMatchingQueries<ProjectCommsThreadGetResult>(queryClient, keys.threadsGetKey, (data) => {
    if (data.thread.id !== input.threadId || data.thread.projectId !== input.projectId) return data;
    if (data.messages.some((m) => m.id === optimisticId)) return data;
    return {
      ...data,
      thread: {
        ...data.thread,
        messageCount: data.thread.messageCount + 1,
        lastMessageAt: nowIso,
        updatedAt: nowIso,
      },
      messages: [...data.messages, optimisticMessage],
    };
  });

  updateMatchingQueries<ProjectCommsThreadListResult>(queryClient, keys.threadsListKey, (data) => {
    if (data.projectId !== input.projectId) return data;
    return {
      ...data,
      threads: data.threads.map((th) =>
        th.id === input.threadId
          ? {
              ...th,
              messageCount: th.messageCount + 1,
              lastMessageAt: nowIso,
              updatedAt: nowIso,
            }
          : th,
      ),
    };
  });
}

export function reconcileOptimisticCommsMessage(
  queryClient: QueryClient,
  keys: Pick<CommsCacheKeys, 'threadsGetKey' | 'threadsListKey'>,
  tempId: string,
  result: { message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem },
  expectedEpoch?: number,
): void {
  if (expectedEpoch !== undefined && getCacheEpoch(queryClient) !== expectedEpoch) return;
  updateMatchingQueries<ProjectCommsThreadGetResult>(queryClient, keys.threadsGetKey, (data) => {
    if (data.thread.id !== result.thread.id) return data;
    const hasTemp = data.messages.some((m) => m.id === tempId);
    const hasReal = data.messages.some((m) => m.id === result.message.id);
    let nextMessages: ProjectCommsMessageItem[];
    if (hasTemp) {
      nextMessages = hasReal
        ? data.messages.filter((m) => m.id !== tempId)
        : data.messages.map((m) => (m.id === tempId ? result.message : m));
    } else if (!hasReal && !data.windowedAroundMessageId) {
      nextMessages = [...data.messages, result.message];
    } else {
      nextMessages = data.messages;
    }
    return {
      ...data,
      thread: result.thread,
      messages: nextMessages,
    };
  });

  updateMatchingQueries<ProjectCommsThreadListResult>(queryClient, keys.threadsListKey, (data) => {
    if (data.projectId !== result.thread.projectId) return data;
    return {
      ...data,
      threads: data.threads.map((th) => (th.id === result.thread.id ? result.thread : th)),
    };
  });
}

export function hasCommsUserReaction(
  queryClient: QueryClient,
  keys: Pick<CommsCacheKeys, 'threadsGetKey'>,
  input: { projectId: string; threadId: string; messageId: string; emoji: string },
  currentUserId: string | null,
): boolean {
  if (typeof queryClient.getQueriesData !== 'function') return false;
  const actorId = currentUserId ?? 'optimistic-user';
  for (const [, data] of queryClient.getQueriesData<ProjectCommsThreadGetResult>({ queryKey: keys.threadsGetKey })) {
    if (!data || data.thread.id !== input.threadId || data.thread.projectId !== input.projectId) continue;
    const msg = data.messages.find((item) => item.id === input.messageId);
    if (msg) {
      return (msg.reactions[input.emoji] ?? []).includes(actorId);
    }
  }
  return false;
}

export function applyOptimisticCommsReactMessage(
  queryClient: QueryClient,
  keys: Pick<CommsCacheKeys, 'threadsGetKey'>,
  input: { projectId: string; threadId: string; messageId: string; emoji: string },
  currentUserId: string | null,
  desiredReacted?: boolean | undefined,
): void {
  const actorId = currentUserId ?? 'optimistic-user';
  updateMatchingQueries<ProjectCommsThreadGetResult>(queryClient, keys.threadsGetKey, (data) => {
    if (data.thread.id !== input.threadId || data.thread.projectId !== input.projectId) return data;
    return {
      ...data,
      messages: data.messages.map((msg) => {
        if (msg.id !== input.messageId) return msg;
        const currentUsers = msg.reactions[input.emoji] ?? [];
        const hasReacted = currentUsers.includes(actorId);
        const shouldReact = desiredReacted !== undefined ? desiredReacted : !hasReacted;
        if (shouldReact === hasReacted) return msg;
        const nextUsers = shouldReact
          ? [...currentUsers, actorId]
          : currentUsers.filter((uid) => uid !== actorId);
        const nextReactions: Record<string, string[]> = { ...msg.reactions };
        if (nextUsers.length === 0) {
          delete nextReactions[input.emoji];
        } else {
          nextReactions[input.emoji] = nextUsers;
        }
        return { ...msg, reactions: nextReactions };
      }),
    };
  });
}

export function applyOptimisticCommsMarkRead(
  queryClient: QueryClient,
  keys: Pick<CommsCacheKeys, 'channelsListKey' | 'threadsListKey' | 'threadsGetKey' | 'inboxListKey'>,
  input: { projectId: string; threadId: string; muted?: boolean | undefined },
  now = new Date(),
): void {
  let clearedUnread = 0;
  let targetChannelId: string | null = null;
  let targetMuted = false;

  if (typeof queryClient.getQueriesData === 'function') {
    for (const [, data] of queryClient.getQueriesData<ProjectCommsThreadListResult>({ queryKey: keys.threadsListKey })) {
      if (data?.projectId !== input.projectId) continue;
      const th = data.threads.find((item) => item.id === input.threadId);
      if (th) {
        clearedUnread = Math.max(clearedUnread, th.unreadCount);
        targetChannelId = targetChannelId ?? th.channelId;
        targetMuted = targetMuted || th.muted;
      }
    }
    for (const [, data] of queryClient.getQueriesData<ProjectCommsThreadGetResult>({ queryKey: keys.threadsGetKey })) {
      if (data?.thread.id === input.threadId && data.thread.projectId === input.projectId) {
        clearedUnread = Math.max(clearedUnread, data.thread.unreadCount);
        targetChannelId = targetChannelId ?? data.thread.channelId;
        targetMuted = targetMuted || data.thread.muted || data.readCursor.muted;
      }
    }
    for (const [, data] of queryClient.getQueriesData<ProjectCommsInboxListResult>({ queryKey: keys.inboxListKey })) {
      const item = data?.items.find((entry) => entry.threadId === input.threadId && entry.projectId === input.projectId);
      if (item) {
        clearedUnread = Math.max(clearedUnread, item.unreadCount);
        targetChannelId = targetChannelId ?? item.channelId;
        targetMuted = targetMuted || item.muted;
      }
    }
  }

  const effectiveCleared = targetMuted || input.muted === true ? 0 : clearedUnread;
  const nowIso = now.toISOString();

  updateMatchingQueries<ProjectCommsThreadListResult>(queryClient, keys.threadsListKey, (data) => {
    if (data.projectId !== input.projectId) return data;
    return {
      ...data,
      threads: data.threads.map((th) =>
        th.id === input.threadId
          ? {
              ...th,
              ...(input.muted !== undefined ? { muted: input.muted } : { unreadCount: 0 }),
            }
          : th,
      ),
    };
  });

  updateMatchingQueries<ProjectCommsThreadGetResult>(queryClient, keys.threadsGetKey, (data) => {
    if (data.thread.id !== input.threadId || data.thread.projectId !== input.projectId) return data;
    return {
      ...data,
      thread: {
        ...data.thread,
        ...(input.muted !== undefined ? { muted: input.muted } : { unreadCount: 0 }),
      },
      readCursor: {
        ...data.readCursor,
        ...(input.muted !== undefined ? { muted: input.muted } : { lastReadAt: nowIso }),
      },
    };
  });

  if (input.muted === undefined && effectiveCleared > 0) {
    updateMatchingQueries<ProjectCommsChannelListResult>(queryClient, keys.channelsListKey, (data) => {
      if (data.projectId !== input.projectId) return data;
      const targetCh = targetChannelId ? data.channels.find((ch) => ch.id === targetChannelId) : undefined;
      const channelDelta = targetCh ? Math.min(targetCh.unreadCount, effectiveCleared) : 0;
      if (channelDelta <= 0) return data;
      return {
        ...data,
        unreadTotal: Math.max(0, data.unreadTotal - channelDelta),
        channels: data.channels.map((ch: ProjectCommsChannelItem) =>
          ch.id === targetChannelId
            ? { ...ch, unreadCount: Math.max(0, ch.unreadCount - channelDelta) }
            : ch,
        ),
      };
    });
  }

  updateMatchingQueries<ProjectCommsInboxListResult>(queryClient, keys.inboxListKey, (data, queryKey) => {
    const filter = extractOrpcQueryInput(queryKey)?.filter;
    const targetItem = data.items.find(
      (item: ProjectCommsInboxItem) => item.threadId === input.threadId && item.projectId === input.projectId,
    );
    if (!targetItem) return data;
    if (input.muted !== undefined) {
      return {
        ...data,
        items: data.items.map((item) =>
          item.threadId === input.threadId && item.projectId === input.projectId
            ? { ...item, muted: input.muted! }
            : item,
        ),
      };
    }
    const inboxDelta = targetMuted || targetItem.muted ? 0 : targetItem.unreadCount;
    const nextItems =
      filter === 'unread'
        ? data.items.filter((item) => !(item.threadId === input.threadId && item.projectId === input.projectId))
        : data.items.map((item) =>
            item.threadId === input.threadId && item.projectId === input.projectId
              ? { ...item, unreadCount: 0 }
              : item,
          );
    return {
      ...data,
      unreadTotal: Math.max(0, data.unreadTotal - inboxDelta),
      items: nextItems,
    };
  });
}

export function applyOptimisticCommsUpdateMessage(
  queryClient: QueryClient,
  keys: Pick<CommsCacheKeys, 'threadsGetKey' | 'bookmarksListKey'>,
  input: { projectId: string; threadId: string; messageId: string; body?: string | undefined; delete?: boolean | undefined },
  now = new Date(),
): void {
  const nowIso = now.toISOString();
  updateMatchingQueries<ProjectCommsThreadGetResult>(queryClient, keys.threadsGetKey, (data) => {
    if (data.thread.id !== input.threadId || data.thread.projectId !== input.projectId) return data;
    return {
      ...data,
      messages: data.messages.map((msg) => {
        if (msg.id !== input.messageId) return msg;
        if (input.delete) {
          return { ...msg, deletedAt: nowIso, updatedAt: nowIso };
        }
        if (input.body !== undefined) {
          return { ...msg, body: input.body, editedAt: nowIso, updatedAt: nowIso };
        }
        return msg;
      }),
    };
  });

  if (keys.bookmarksListKey) {
    updateMatchingQueries<{ items: ProjectCommsBookmarkItem[] }>(queryClient, keys.bookmarksListKey, (data) => {
      if (input.delete) {
        return {
          ...data,
          items: data.items.filter((bm) => bm.messageId !== input.messageId),
        };
      }
      if (input.body !== undefined) {
        return {
          ...data,
          items: data.items.map((bm) =>
            bm.messageId === input.messageId ? { ...bm, body: input.body! } : bm,
          ),
        };
      }
      return data;
    });
  }
}
