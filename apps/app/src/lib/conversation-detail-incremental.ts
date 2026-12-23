// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for incremental open-thread polling with `afterSeq` and stream/visibility-aware Inbox polling (#8202).
// Kept free of React imports so unit tests can verify cursor computation, delta merging, and polling intervals directly.
import type { ConversationDetail, ConversationMessage } from '@ludy/kernel-contract';

// Matches server CONVERSATION_MESSAGES_MAX so an open thread never grows without bound in memory.
export const CONVERSATION_DETAIL_MESSAGES_MAX = 500;
// While the SSE stream is unavailable, perform one full reconciliation read after this many incremental polls (~60s at 6s polling)
// so in-place edits, hides, deletions, or stored attachments from other sessions are never missed without `conversation_message` hints.
export const FALLBACK_FULL_RECONCILE_EVERY = 10;
// Server composing markers live 60s without emitting a DB delete event on expiry; schedule a single refresh 1s past TTL while SSE is live.
export const COMPOSING_EXPIRY_REFRESH_MS = 61_000;
const MAX_EXPIRY_TIMER_MS = 2_000_000_000;
const CLOCK_SKEW_GRACE_MS = 60_000;
const CLOCK_SKEW_RETRY_MS = 15_000;
const FULL_REFRESH_CAP = 200;

// Per-conversation full-refresh flag version: peeked before fetch and cleared ONLY after a full fetch resolves without
// abort, so aborted StrictMode mounts, transient retries, or mid-flight invalidations never lose a required full read.
const pendingFullRefresh = new Map<string, number>();
const syncedResyncEpoch = new Map<string, number>();
const incrementalSinceFull = new Map<string, number>();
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
  incrementalSinceFull.clear();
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

// Preserves cached co-commenter avatars across incremental `afterSeq` polls (#11991):
// overlays incoming delta avatars, drops any author present in `delta.messages` whose avatar was cleared/erased,
// and prunes entries no longer referenced by the retained messages (or matching the primary thread contact).
function mergeAuthorAvatars(
  prev: ConversationDetail,
  delta: ConversationDetail,
  messages: readonly ConversationMessage[],
): Record<string, string> | undefined {
  const primaryId = delta.conversation.contact.identityId;
  const next = new Map<string, string>();
  if (prev.authorAvatars) {
    for (const [id, url] of Object.entries(prev.authorAvatars)) next.set(id, url);
  }
  const deltaAvatars = delta.authorAvatars;
  for (const m of delta.messages) {
    if (m.authorIdentityId && m.authorIdentityId !== primaryId) {
      if (deltaAvatars && Object.hasOwn(deltaAvatars, m.authorIdentityId)) {
        next.set(m.authorIdentityId, deltaAvatars[m.authorIdentityId]!);
      } else {
        next.delete(m.authorIdentityId);
      }
    }
  }
  if (deltaAvatars) {
    for (const [id, url] of Object.entries(deltaAvatars)) {
      if (id !== primaryId) next.set(id, url);
    }
  }
  const activeIds = new Set<string>();
  for (const m of messages) {
    if (m.authorIdentityId && m.authorIdentityId !== primaryId) activeIds.add(m.authorIdentityId);
  }
  const out: Record<string, string> = {};
  for (const [id, url] of next) {
    if (activeIds.has(id)) out[id] = url;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// Preserves the thread contact's cached avatarDataUrl across incremental `afterSeq` polls (#11991) while
// `identityId` and non-null `avatarVersion` remain unchanged, so polls omit up-to-128 KiB payloads without flicker.
// When the contact's avatar is cleared/erased (`avatarVersion === null`), drops the cached avatarDataUrl immediately.
function mergeContactAvatar(
  prev: ConversationDetail,
  delta: ConversationDetail,
): ConversationDetail['conversation'] {
  const prevContact = prev.conversation.contact;
  const deltaContact = delta.conversation.contact;
  const deltaDataUrl = deltaContact.avatarDataUrl ?? null;
  const deltaVersion = deltaContact.avatarVersion ?? null;
  const prevDataUrl = prevContact.avatarDataUrl ?? null;
  const prevVersion = prevContact.avatarVersion ?? null;
  if (
    deltaDataUrl === null &&
    deltaVersion !== null &&
    prevDataUrl !== null &&
    prevContact.identityId === deltaContact.identityId &&
    prevVersion === deltaVersion
  ) {
    return {
      ...delta.conversation,
      contact: { ...deltaContact, avatarDataUrl: prevDataUrl },
    };
  }
  return delta.conversation;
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
  const { authorAvatars: _deltaAuthorAvatars, ...deltaRest } = delta;
  const conversation = mergeContactAvatar(prev, delta);
  if (delta.messages.length === 0) {
    const authorAvatars = mergeAuthorAvatars(prev, delta, prev.messages);
    return authorAvatars
      ? { ...deltaRest, conversation, messages: prev.messages, authorAvatars }
      : { ...deltaRest, conversation, messages: prev.messages };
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
  const authorAvatars = mergeAuthorAvatars(prev, delta, messages);
  return authorAvatars
    ? { ...deltaRest, conversation, messages, authorAvatars }
    : { ...deltaRest, conversation, messages };
}

export interface IncrementalDetailFetchDeps {
  getCached: () => ConversationDetail | undefined;
  fetchDetail: (input: { conversationId: string; afterSeq?: number }, signal?: AbortSignal) => Promise<ConversationDetail>;
  forceFull?: boolean;
  streamLive?: boolean;
  reconcileEvery?: number;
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
  incrementalSinceFull.delete(conversationId);
  lastIncrementalConversationId = conversationId;
}

// Fetches conversation detail incrementally when a cached copy for the currently active conversation exists and no
// full reconciliation is pending (switch, in-place message update/delete hint, local hide/settle, stream resync,
// or periodic fallback reconciliation when SSE is down). Full-refresh flags are committed only AFTER resolve without abort.
export async function fetchConversationDetailIncremental(
  conversationId: string,
  deps: IncrementalDetailFetchDeps,
): Promise<ConversationDetail> {
  const startedFlagVersion = pendingFullRefresh.get(conversationId);
  const startedEpoch = resyncEpoch;
  const reconcileLimit = deps.reconcileEvery ?? FALLBACK_FULL_RECONCILE_EVERY;
  const needsFallbackReconcile =
    deps.streamLive === false && reconcileLimit > 0 && (incrementalSinceFull.get(conversationId) ?? 0) >= reconcileLimit;
  const needsFull =
    deps.forceFull === true ||
    needsFallbackReconcile ||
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
  const deltaAvatarUrl = delta.conversation.contact.avatarDataUrl ?? null;
  const deltaAvatarVersion = delta.conversation.contact.avatarVersion ?? null;
  const prevAvatarUrl = prev?.conversation.contact.avatarDataUrl ?? null;
  const prevAvatarVersion = prev?.conversation.contact.avatarVersion ?? null;
  const contactAvatarChanged =
    sameThread &&
    afterSeq !== undefined &&
    deltaAvatarUrl === null &&
    deltaAvatarVersion !== null &&
    (prev.conversation.contact.identityId !== delta.conversation.contact.identityId ||
      prevAvatarVersion !== deltaAvatarVersion ||
      prevAvatarUrl === null);
  if (afterSeq !== undefined && (delta.conversation.lastSeq < afterSeq || contactAvatarChanged)) {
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
      if (deps.streamLive === false) {
        capMap(incrementalSinceFull, conversationId);
        incrementalSinceFull.set(conversationId, (incrementalSinceFull.get(conversationId) ?? 0) + 1);
      } else {
        incrementalSinceFull.delete(conversationId);
      }
    }
  }
  return mergeConversationDetail(sameThread ? prev : undefined, delta, afterSeq, deps.maxMessages);
}

// Computes the earliest one-shot refresh delay (in ms) for time-bounded conversation state that expires without a DB write
// while SSE is live: active composing markers (60s server TTL) and an open reply window (`replyWindowUntil`). Returns null
// when nothing is expiring so idle views run zero background timers.
export function nextConversationExpiryMs({
  replyAllowed = false,
  replyWindowUntil = null,
  hasComposing = false,
  nowMs = Date.now(),
}: {
  replyAllowed?: boolean;
  replyWindowUntil?: string | null;
  hasComposing?: boolean;
  nowMs?: number;
}): number | null {
  let delay: number | null = hasComposing ? COMPOSING_EXPIRY_REFRESH_MS : null;
  if (replyAllowed && replyWindowUntil) {
    const expiresAt = Date.parse(replyWindowUntil);
    if (Number.isFinite(expiresAt)) {
      const delta = expiresAt - nowMs;
      let windowDelay: number | null = null;
      if (delta > 0) {
        windowDelay = Math.min(MAX_EXPIRY_TIMER_MS, Math.max(1_000, delta + 1_000));
      } else if (delta > -CLOCK_SKEW_GRACE_MS) {
        windowDelay = CLOCK_SKEW_RETRY_MS;
      }
      if (windowDelay !== null) {
        delay = delay === null ? windowDelay : Math.min(delay, windowDelay);
      }
    }
  }
  return delay;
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
