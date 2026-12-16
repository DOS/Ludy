// SPDX-License-Identifier: AGPL-3.0-only
// Optimistic React Query cache helpers for Project Comms & Inbox (#9215, Refs #9213).
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { getCacheEpoch } from './cache-epoch.ts';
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

export const OPTIMISTIC_COMMS_MSG_PREFIX = 'optimistic-msg-';

export function isOptimisticCommsMessageId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_COMMS_MSG_PREFIX);
}

export function makeOptimisticCommsMessageId(): string {
  const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `${OPTIMISTIC_COMMS_MSG_PREFIX}${suffix}`;
}

export interface CommsCacheSnapshotEntry {
  queryKey: QueryKey;
  data: unknown;
}

export interface CommsCacheSnapshot {
  epoch: number;
  entries: readonly CommsCacheSnapshotEntry[];
}

export interface CommsCacheKeys {
  commsKey: QueryKey;
  channelsListKey: QueryKey;
  threadsListKey: QueryKey;
  threadsGetKey: QueryKey;
  inboxListKey: QueryKey;
  bookmarksListKey?: QueryKey | undefined;
}

const pendingCommsMutations = new WeakMap<object, { epoch: number; pending: number }>();

export function beginOptimisticCommsMutation(queryClient: QueryClient): number {
  const epoch = getCacheEpoch(queryClient);
  const state = pendingCommsMutations.get(queryClient);
  const nextCount = state && state.epoch === epoch ? state.pending + 1 : 1;
  pendingCommsMutations.set(queryClient, { epoch, pending: nextCount });
  return epoch;
}

export function endOptimisticCommsMutation(
  queryClient: QueryClient,
  onAllSettled: () => void,
  expectedEpoch?: number,
): void {
  const epoch = getCacheEpoch(queryClient);
  if (expectedEpoch !== undefined && expectedEpoch !== epoch) return;
  const state = pendingCommsMutations.get(queryClient);
  if (!state || state.epoch !== epoch) return;
  const next = Math.max(0, state.pending - 1);
  pendingCommsMutations.set(queryClient, { epoch, pending: next });
  if (next === 0) onAllSettled();
}

function extractCommsQueryInput(queryKey: QueryKey): Record<string, unknown> | null {
  for (let i = queryKey.length - 1; i >= 0; i -= 1) {
    const part = queryKey[i];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const obj = part as Record<string, unknown>;
    if (obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)) {
      return obj.input as Record<string, unknown>;
    }
    return obj;
  }
  return null;
}

function isQueryWritable(queryClient: QueryClient, queryKey: QueryKey): boolean {
  if (typeof queryClient.getQueryState !== 'function') return true;
  return queryClient.getQueryState(queryKey)?.status !== 'error';
}

export async function snapshotAndCancelCommsCaches(
  queryClient: QueryClient,
  cancelKeys: readonly QueryKey[],
  snapshotKeys: readonly QueryKey[],
): Promise<CommsCacheSnapshot> {
  if (typeof queryClient.cancelQueries === 'function') {
    await Promise.all(cancelKeys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
  }
  const epoch = getCacheEpoch(queryClient);
  const entries: CommsCacheSnapshotEntry[] = [];
  const seen = new Set<string>();
  if (typeof queryClient.getQueriesData !== 'function') return { epoch, entries };

  for (const rootKey of snapshotKeys) {
    for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: rootKey })) {
      if (data === undefined || !isQueryWritable(queryClient, queryKey)) continue;
      const sig = JSON.stringify(queryKey);
      if (seen.has(sig)) continue;
      seen.add(sig);
      entries.push({ queryKey, data });
    }
  }
  return { epoch, entries };
}

export function rollbackCommsCaches(
  queryClient: QueryClient,
  snapshot: CommsCacheSnapshot | undefined,
): void {
  if (!snapshot || typeof queryClient.setQueryData !== 'function') return;
  if (getCacheEpoch(queryClient) !== snapshot.epoch) return;
  for (const snap of snapshot.entries) {
    queryClient.setQueryData(snap.queryKey, snap.data);
  }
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

export function applyOptimisticCommsReactMessage(
  queryClient: QueryClient,
  keys: Pick<CommsCacheKeys, 'threadsGetKey'>,
  input: { projectId: string; threadId: string; messageId: string; emoji: string },
  currentUserId: string | null,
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
        const nextUsers = hasReacted
          ? currentUsers.filter((uid) => uid !== actorId)
          : [...currentUsers, actorId];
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
      const th = data?.threads.find((item) => item.id === input.threadId);
      if (th) {
        clearedUnread = Math.max(clearedUnread, th.unreadCount);
        targetChannelId = th.channelId;
        targetMuted = th.muted;
      }
    }
    for (const [, data] of queryClient.getQueriesData<ProjectCommsThreadGetResult>({ queryKey: keys.threadsGetKey })) {
      if (data?.thread.id === input.threadId) {
        clearedUnread = Math.max(clearedUnread, data.thread.unreadCount);
        targetChannelId = targetChannelId ?? data.thread.channelId;
        targetMuted = targetMuted || data.thread.muted || data.readCursor.muted;
      }
    }
    for (const [, data] of queryClient.getQueriesData<ProjectCommsInboxListResult>({ queryKey: keys.inboxListKey })) {
      const item = data?.items.find((entry) => entry.threadId === input.threadId);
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
    if (data.thread.id !== input.threadId) return data;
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
      return {
        ...data,
        unreadTotal: Math.max(0, data.unreadTotal - effectiveCleared),
        channels: data.channels.map((ch: ProjectCommsChannelItem) =>
          targetChannelId && ch.id === targetChannelId
            ? { ...ch, unreadCount: Math.max(0, ch.unreadCount - effectiveCleared) }
            : ch,
        ),
      };
    });
  }

  updateMatchingQueries<ProjectCommsInboxListResult>(queryClient, keys.inboxListKey, (data, queryKey) => {
    const filter = extractCommsQueryInput(queryKey)?.filter;
    const hasThread = data.items.some((item: ProjectCommsInboxItem) => item.threadId === input.threadId);
    if (!hasThread) return data;
    if (input.muted !== undefined) {
      return {
        ...data,
        items: data.items.map((item) =>
          item.threadId === input.threadId ? { ...item, muted: input.muted! } : item,
        ),
      };
    }
    const nextItems =
      filter === 'unread'
        ? data.items.filter((item) => item.threadId !== input.threadId)
        : data.items.map((item) => (item.threadId === input.threadId ? { ...item, unreadCount: 0 } : item));
    return {
      ...data,
      unreadTotal: Math.max(0, data.unreadTotal - effectiveCleared),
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
