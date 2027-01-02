// SPDX-License-Identifier: AGPL-3.0-only
// Pure data model helpers for Ludy Mobile Messenger (Channels + Direct messages + thread view, issue #11057).

import type { LudyClient } from '@ludy/client';

export type MessengerChannelView = Awaited<ReturnType<LudyClient['messenger']['channelList']>>[number];
export type MessengerMessageListResult = Awaited<ReturnType<LudyClient['messenger']['messageList']>>;
export type MessengerMessageView = MessengerMessageListResult['items'][number];

export const MESSENGER_MESSAGE_MAX_LENGTH = 10_000;
export const MESSENGER_MESSAGE_PAGE_LIMIT = 50;

export interface MessengerThreadScope {
  readonly serverUrl: string;
  readonly orgSlug: string;
  readonly userId: string | null;
  readonly channelId: string;
}

export interface MessengerOlderPagesState {
  readonly scopeKey: string;
  readonly items: readonly MessengerMessageView[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly initialized: boolean;
  readonly loading: boolean;
  readonly error: boolean;
}

export interface ResolvedMessengerThreadTimeline {
  readonly messages: MessengerMessageView[];
  readonly nextCursor: string | null;
  readonly hasMoreOlder: boolean;
  readonly isLoadingOlder: boolean;
  readonly hasOlderError: boolean;
  readonly hasLoadedOlder: boolean;
}

export function buildMessengerThreadScopeKey(scope: MessengerThreadScope): string {
  return JSON.stringify([scope.serverUrl, scope.orgSlug, scope.userId ?? '', scope.channelId]);
}

export function createInitialMessengerOlderPagesState(scopeKey: string): MessengerOlderPagesState {
  return {
    scopeKey,
    items: [],
    nextCursor: null,
    hasMore: false,
    initialized: false,
    loading: false,
    error: false,
  };
}

/**
 * Resolves the next `beforeId` cursor for older-message pagination, guarding against
 * empty pages, blank cursors, and server cursor loops (`nextCursor === previousCursor`).
 */
export function resolveNextMessengerCursor(
  page: Pick<MessengerMessageListResult, 'items' | 'hasMore' | 'nextCursor'> | null | undefined,
  previousCursor?: string | null,
): string | null {
  if (!page || !page.hasMore || page.items.length === 0) {
    return null;
  }
  if (typeof page.nextCursor !== 'string') {
    return null;
  }
  const cursor = page.nextCursor.trim();
  if (cursor.length === 0) {
    return null;
  }
  if (previousCursor && cursor === previousCursor.trim()) {
    return null;
  }
  return cursor;
}

/**
 * Merges older and newer message snapshots, deduplicating by message ID so newer
 * versions (edits, soft deletes, reactions, sent replies) always win, and returns
 * messages in deterministic chronological order (oldest first).
 */
export function mergeMessengerMessages(
  olderItems: readonly MessengerMessageView[],
  newerItems: readonly MessengerMessageView[],
): MessengerMessageView[] {
  const byId = new Map<string, MessengerMessageView>();
  for (const item of olderItems) {
    byId.set(item.id, item);
  }
  for (const item of newerItems) {
    byId.set(item.id, item);
  }
  return orderMessengerMessages(Array.from(byId.values()));
}

/**
 * Merges a newly fetched older page into an already-loaded message collection,
 * keeping newer versions of any overlapping message IDs intact.
 */
export function mergeOlderMessengerPage(
  existingItems: readonly MessengerMessageView[],
  olderPageItems: readonly MessengerMessageView[],
): MessengerMessageView[] {
  return mergeMessengerMessages(olderPageItems, existingItems);
}

/**
 * Detects whether a fresh latest-page response jumped ahead by more than one page
 * with zero overlap against retained history, which would otherwise create a silent
 * gap in the middle of the thread.
 */
export function hasMessengerHistoryGap(
  retainedItems: readonly MessengerMessageView[],
  latestPage: Pick<MessengerMessageListResult, 'items' | 'hasMore'> | undefined,
  excludeOverlapIds?: ReadonlySet<string>,
): boolean {
  if (!latestPage || !latestPage.hasMore) return false;
  if (retainedItems.length === 0 || latestPage.items.length === 0) return false;

  const confirmedRetained = excludeOverlapIds?.size
    ? retainedItems.filter((item) => !excludeOverlapIds.has(item.id))
    : retainedItems;
  if (confirmedRetained.length === 0) return false;

  const confirmedLatest = excludeOverlapIds?.size
    ? latestPage.items.filter((item) => !excludeOverlapIds.has(item.id))
    : latestPage.items;
  if (confirmedLatest.length === 0) return false;

  const retainedIds = new Set(confirmedRetained.map((item) => item.id));
  for (const item of confirmedLatest) {
    if (retainedIds.has(item.id)) {
      return false;
    }
  }

  const orderedRetained = orderMessengerMessages(confirmedRetained);
  const orderedLatest = orderMessengerMessages(confirmedLatest);
  const newestRetained = orderedRetained[orderedRetained.length - 1];
  const oldestLatest = orderedLatest[0];
  if (!newestRetained || !oldestLatest) return false;

  const timeCmp = oldestLatest.createdAt.localeCompare(newestRetained.createdAt);
  if (timeCmp !== 0) return timeCmp > 0;
  return oldestLatest.id.localeCompare(newestRetained.id) > 0;
}

/**
 * Combines the live latest-page query result with paginated older-page state for the active scope.
 * Stale older-page state from a different channel/org/user scope is ignored synchronously.
 */
export function resolveMessengerThreadTimeline(
  latestPage: MessengerMessageListResult | undefined,
  olderState: MessengerOlderPagesState,
  activeScopeKey: string,
  channelId?: string,
): ResolvedMessengerThreadTimeline {
  const rawLatestItems = latestPage?.items ?? [];
  const latestItems = channelId
    ? rawLatestItems.filter((item) => item.channelId === channelId)
    : rawLatestItems;
  const scopedLatestPage =
    latestPage && channelId
      ? { items: latestItems, hasMore: latestPage.hasMore, nextCursor: latestPage.nextCursor }
      : latestPage;
  const scopeMatches = olderState.scopeKey === activeScopeKey;
  if (!scopeMatches || !olderState.initialized) {
    const nextCursor = resolveNextMessengerCursor(scopedLatestPage);
    return {
      messages: mergeMessengerMessages([], latestItems),
      nextCursor,
      hasMoreOlder: nextCursor !== null,
      isLoadingOlder: scopeMatches ? olderState.loading : false,
      hasOlderError: scopeMatches ? olderState.error : false,
      hasLoadedOlder: false,
    };
  }

  const messages = mergeMessengerMessages(olderState.items, latestItems);
  const nextCursor = olderState.hasMore ? olderState.nextCursor : null;
  return {
    messages,
    nextCursor,
    hasMoreOlder: nextCursor !== null,
    isLoadingOlder: olderState.loading,
    hasOlderError: olderState.error,
    hasLoadedOlder: true,
  };
}

export interface PartitionedMessengerChannels {
  readonly channels: MessengerChannelView[];
  readonly dms: MessengerChannelView[];
  readonly objectThreads: MessengerChannelView[];
}

function compareChannels(a: MessengerChannelView, b: MessengerChannelView): number {
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  const byTime = b.lastMessageAt.localeCompare(a.lastMessageAt);
  if (byTime !== 0) return byTime;
  return a.name.localeCompare(b.name);
}

/**
 * Partitions Messenger channels into Channels, Direct messages, and optional object-linked threads,
 * filtered by case-insensitive search query on name, slug, or description.
 */
export function partitionMessengerChannels(
  channels: readonly MessengerChannelView[],
  searchQuery = '',
): PartitionedMessengerChannels {
  const needle = searchQuery.trim().toLowerCase();
  const teamChannels: MessengerChannelView[] = [];
  const dms: MessengerChannelView[] = [];
  const objectThreads: MessengerChannelView[] = [];

  for (const channel of channels) {
    if (needle.length > 0) {
      const matchesName = channel.name.toLowerCase().includes(needle);
      const matchesSlug = channel.slug?.toLowerCase().includes(needle) ?? false;
      const matchesDesc = channel.description.toLowerCase().includes(needle);
      if (!matchesName && !matchesSlug && !matchesDesc) continue;
    }

    if (channel.kind === 'dm') {
      dms.push(channel);
    } else if (channel.objectType !== null && channel.objectId !== null) {
      objectThreads.push(channel);
    } else {
      teamChannels.push(channel);
    }
  }

  teamChannels.sort(compareChannels);
  dms.sort(compareChannels);
  objectThreads.sort(compareChannels);
  return { channels: teamChannels, dms, objectThreads };
}

/**
 * Aggregates unread message counts across all non-archived channels.
 */
export function totalMessengerUnread(channels: readonly MessengerChannelView[]): number {
  let total = 0;
  for (const channel of channels) {
    if (channel.archivedAt === null && channel.unreadCount > 0) {
      total += channel.unreadCount;
    }
  }
  return total;
}

export function formatMessengerChannelPrefix(channel: Pick<MessengerChannelView, 'kind'>): string {
  if (channel.kind === 'dm') return '@';
  if (channel.kind === 'private') return '🔒';
  return '#';
}

export function formatMessengerBadgeCount(count: number): string {
  if (count <= 0) return '0';
  return count > 99 ? '99+' : String(count);
}

/**
 * Returns messages sorted chronologically (oldest first) with deterministic ID tie-breaking.
 */
export function orderMessengerMessages(messages: readonly MessengerMessageView[]): MessengerMessageView[] {
  return [...messages].sort((a, b) => {
    const byTime = a.createdAt.localeCompare(b.createdAt);
    if (byTime !== 0) return byTime;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Idempotently appends or replaces a sent message by ID and preserves chronological order.
 */
export function mergeSentMessage(
  messages: readonly MessengerMessageView[],
  sent: MessengerMessageView,
): MessengerMessageView[] {
  const existingIndex = messages.findIndex((item) => item.id === sent.id);
  const next =
    existingIndex >= 0
      ? messages.map((item, idx) => (idx === existingIndex ? sent : item))
      : [...messages, sent];
  return orderMessengerMessages(next);
}

export function validateMessengerDraft(rawBody: string): { ok: true; body: string } | { ok: false } {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0 || trimmed.length > MESSENGER_MESSAGE_MAX_LENGTH) {
    return { ok: false };
  }
  return { ok: true, body: trimmed };
}

export function resolveMessengerSenderLabel(
  message: Pick<MessengerMessageView, 'senderKind' | 'authorUserId'>,
  currentUserId: string | null,
  labels: {
    you: string;
    vy: string;
    system: string;
    member: string;
  },
): string {
  if (message.senderKind === 'vy') return labels.vy;
  if (message.senderKind === 'system') return labels.system;
  if (currentUserId && message.authorUserId === currentUserId) return labels.you;
  return labels.member;
}
