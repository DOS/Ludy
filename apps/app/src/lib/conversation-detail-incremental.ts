// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for incremental open-thread polling with `afterSeq` and stream/visibility-aware Inbox polling (#8202).
// Kept free of React imports so unit tests can verify cursor computation, delta merging, and polling intervals directly.
import type { ConversationDetail, ConversationMessage } from '@ludy/kernel-contract';

// Matches server CONVERSATION_MESSAGES_MAX so an open thread never grows without bound in memory.
export const CONVERSATION_DETAIL_MESSAGES_MAX = 500;
const FULL_REFRESH_CAP = 200;

// Per-conversation full-refresh flag version: peeked before fetch and cleared ONLY after a full fetch resolves without
// abort, so aborted StrictMode mounts, transient retries, or mid-flight invalidations never lose a required full read.
const pendingFullRefresh = new Map<string, number>();
const syncedResyncEpoch = new Map<string, number>();
let flagCounter = 0;
let resyncEpoch = 0;
let lastIncrementalConversationId: string | null = null;

function capMap<K, V>(map: Map<K, V>, key: K): void {
  if (map.size >= FULL_REFRESH_CAP && !map.has(key)) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
}

export function markConversationFullRefresh(conversationId: string): void {
  if (!conversationId) return;
  capMap(pendingFullRefresh, conversationId);
  flagCounter += 1;
  pendingFullRefresh.set(conversationId, flagCounter);
}

// Called when the SSE stream reconnects, collapses overflow into a resync, or receives a bulk STREAM_HINT_MANY_ID
// conversation hint: every open conversation performs one full reconciliation read on its next fetch.
export function markAllConversationsFullRefresh(): void {
  resyncEpoch += 1;
}

export function needsConversationFullRefresh(conversationId: string): boolean {
  if (!conversationId) return false;
  if (pendingFullRefresh.has(conversationId)) return true;
  if ((syncedResyncEpoch.get(conversationId) ?? 0) < resyncEpoch) return true;
  return lastIncrementalConversationId !== conversationId;
}

export function clearConversationFullRefreshState(): void {
  pendingFullRefresh.clear();
  syncedResyncEpoch.clear();
  flagCounter = 0;
  resyncEpoch = 0;
  lastIncrementalConversationId = null;
}

export function isUnsettledConversationMessage(message: Pick<ConversationMessage, 'sendState' | 'hideRequest'>): boolean {
  return message.sendState === 'queued' || message.sendState === 'sending' || message.hideRequest !== null;
}

// Computes the `afterSeq` cursor for polling an already-loaded conversation detail.
// When every cached message is settled, returns the highest cached seq (or `conversation.lastSeq` when empty) so
// unchanged polls return 0 messages. When any cached message still has an in-flight send or hide request, backs the
// cursor up right before the earliest unsettled seq so its settled state is picked up incrementally.
export function nextConversationAfterSeq(detail: ConversationDetail | undefined): number | undefined {
  if (!detail) return undefined;
  let minUnsettledSeq: number | null = null;
  let maxSeq: number | null = null;
  for (const m of detail.messages) {
    if (maxSeq === null || m.seq > maxSeq) maxSeq = m.seq;
    if (isUnsettledConversationMessage(m) && (minUnsettledSeq === null || m.seq < minUnsettledSeq)) {
      minUnsettledSeq = m.seq;
    }
  }
  if (minUnsettledSeq !== null) return Math.max(0, minUnsettledSeq - 1);
  if (maxSeq !== null) return maxSeq;
  return Math.max(0, detail.conversation.lastSeq);
}

// Merges an incremental `conversation.get({ conversationId, afterSeq })` response into the cached detail:
// - All thread metadata, notes, draft, suggestions, others, reply rules, and consent come fresh from `delta`.
// - Messages are merged by seq (and deduplicated by id if a merge moved a message), sorted ascending by seq, and
//   capped to the latest `maxMessages`.
export function mergeConversationDetail(
  prev: ConversationDetail | undefined,
  delta: ConversationDetail,
  afterSeq: number | undefined,
  maxMessages = CONVERSATION_DETAIL_MESSAGES_MAX,
): ConversationDetail {
  if (afterSeq === undefined || !prev || prev.conversation.id !== delta.conversation.id) {
    return delta;
  }
  if (delta.messages.length === 0) {
    return { ...delta, messages: prev.messages };
  }
  const incomingIds = new Set(delta.messages.map((m) => m.id));
  const bySeq = new Map<number, ConversationMessage>();
  for (const m of prev.messages) {
    if (!incomingIds.has(m.id)) bySeq.set(m.seq, m);
  }
  for (const m of delta.messages) {
    bySeq.set(m.seq, m);
  }
  const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const messages = merged.length > maxMessages ? merged.slice(-maxMessages) : merged;
  return { ...delta, messages };
}

export interface IncrementalDetailFetchDeps {
  getCached: () => ConversationDetail | undefined;
  fetchDetail: (input: { conversationId: string; afterSeq?: number }, signal?: AbortSignal) => Promise<ConversationDetail>;
  forceFull?: boolean;
  signal?: AbortSignal;
  maxMessages?: number;
}

function commitFullRefreshSynced(conversationId: string, startedFlagVersion: number | undefined, startedEpoch: number): void {
  if (startedFlagVersion !== undefined && pendingFullRefresh.get(conversationId) === startedFlagVersion) {
    pendingFullRefresh.delete(conversationId);
  }
  if (startedEpoch > 0) {
    capMap(syncedResyncEpoch, conversationId);
    const prevEpoch = syncedResyncEpoch.get(conversationId) ?? 0;
    if (startedEpoch > prevEpoch) syncedResyncEpoch.set(conversationId, startedEpoch);
  }
  lastIncrementalConversationId = conversationId;
}

// Fetches conversation detail incrementally when a cached copy for the currently active conversation exists and no
// full reconciliation is pending (switch, in-place message update/delete hint, local hide/settle, or stream resync).
// Full-refresh flags are committed only AFTER the full fetch resolves without abort.
export async function fetchConversationDetailIncremental(
  conversationId: string,
  deps: IncrementalDetailFetchDeps,
): Promise<ConversationDetail> {
  const startedFlagVersion = pendingFullRefresh.get(conversationId);
  const startedEpoch = resyncEpoch;
  const needsFull =
    deps.forceFull === true ||
    startedFlagVersion !== undefined ||
    (syncedResyncEpoch.get(conversationId) ?? 0) < startedEpoch ||
    lastIncrementalConversationId !== conversationId;

  const prev = needsFull ? undefined : deps.getCached();
  const sameThread = prev !== undefined && prev.conversation.id === conversationId;
  const afterSeq = sameThread ? nextConversationAfterSeq(prev) : undefined;
  const delta = await deps.fetchDetail(
    afterSeq === undefined ? { conversationId } : { conversationId, afterSeq },
    deps.signal,
  );
  if (afterSeq !== undefined && delta.conversation.lastSeq < afterSeq) {
    const full = await deps.fetchDetail({ conversationId }, deps.signal);
    if (!deps.signal?.aborted) {
      commitFullRefreshSynced(conversationId, startedFlagVersion, startedEpoch);
    }
    return full;
  }
  if (!deps.signal?.aborted) {
    if (afterSeq === undefined) {
      commitFullRefreshSynced(conversationId, startedFlagVersion, startedEpoch);
    } else {
      lastIncrementalConversationId = conversationId;
    }
  }
  return mergeConversationDetail(sameThread ? prev : undefined, delta, afterSeq, deps.maxMessages);
}

// Shared polling interval policy for Inbox list, counts, and open thread (#8202):
// - Never poll when inactive/paused, while the browser tab is hidden, while a search `q` is active, or while the SSE
//   stream is connected and delivering `conversation` hints.
// - Fall back to `intervalMs` only when the stream is down/unavailable and the view is active and visible.
export function conversationPollInterval({
  active,
  streamLive,
  pageVisible,
  searching = false,
  intervalMs,
}: {
  active: boolean;
  streamLive: boolean;
  pageVisible: boolean;
  searching?: boolean;
  intervalMs: number;
}): number | false {
  if (!active || !pageVisible || searching || streamLive) return false;
  return intervalMs;
}
