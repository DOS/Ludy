// SPDX-License-Identifier: AGPL-3.0-only
// The conversation screen (#2303, plan docs/plan/conversations.md section 11), one component for both inboxes: the list of
// threads with their New, Pending and Resolved tabs, the thread with its reply box, and the actions on it (assign, resolve,
// hide a comment, note). Social passes the comment kind (the comment inbox, and the threads under one post); Service will
// pass the direct kind. What a viewer may read is the database's decision, not this screen's: a thread the reader may not
// read is simply not in the list. A reply carries the last message its sender saw, so a newer one asks them to read it first.
import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useInfiniteQuery, useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { CONVERSATION_DIRECT_READ_PERMISSION, CONVERSATION_DIRECT_WRITE_PERMISSION, CONVERSATION_FACEBOOK_DIRECT_MAX, CONVERSATION_INSTAGRAM_COMMENT_MAX, CONVERSATION_INSTAGRAM_DIRECT_MAX, CONVERSATION_NOTE_MAX, CONVERSATION_REPLY_MAX, CONVERSATION_SEARCH_OLDER_PAGES, CONVERSATION_SEARCH_OLDER_THREADS, CONVERSATION_SEARCH_PER_THREAD, CONVERSATION_THREADS_REPLY_MAX, CONVERSATION_WHATSAPP_REPLY_MAX, conversationCanResendUnknown, conversationRules, type ConversationAttachmentView, type ConversationDetail, type ConversationIntent, type ConversationKind, type ConversationMessage, type ConversationStatus, type ConversationSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { Empty, ErrorText, Spinner } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { splitQuoted } from '../lib/email-text.ts';
import { channelsOfPosts, INBOX_PAGE_SIZE, inboxListInput, mergeConversationPages, nextConversationCursor } from '../lib/conversation-inbox.ts';
import { client, errorMessage, fetchConversationImage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { appendQuoteMessage, canInsertQuoteLink } from '../lib/quote-reply.ts';
import { takeReplyHandoff } from '../lib/reply-handoff.ts';
import { ReplyHandlingTimer } from '../lib/reply-timing.ts';
import { handleInlineEscape, isFocusLost, useInlineDisclosureFocus, usePendingStatusTabFocus } from '../lib/conversation-focus.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { PersonalDataSection } from './conversation-erase.tsx';
import { DraftPanel, replyTextFor } from './conversation-drafts.tsx';
import { IntentBadge, IntentBar, useCustomerAiState, useSpamSuggested } from './conversation-intent.tsx';
import { PaneError, ThreadSkeleton } from './conversation-states.tsx';
import { REPLY_INSERT_EVENT, type ReplyInsert } from './quote-send.tsx';
import { AiWrittenBadge } from './ai-written-badge.tsx';

export const STATUSES: readonly ConversationStatus[] = ['new', 'pending', 'resolved'];
// Lists and the open thread are read again this often (the stream's hints do not carry conversations yet).
export const POLL_MS = 6_000;
// How often typing in the reply box tells the server (it takes one mark in 20 seconds, and a mark lives 60).
const COMPOSING_EVERY_MS = 30_000;

export interface PostRef {
  connectionId: string;
  externalPostId: string;
}

// The kernel's code of a refused call.
const codeOf = (error: unknown): string | null => ((error as { code?: unknown } | null)?.code as string | undefined) ?? null;

export function isConversationAccessDenied(error: unknown): boolean {
  const err = error as { code?: unknown; status?: unknown } | null;
  const code = typeof err?.code === 'string' ? err.code : null;
  // MFA_REQUIRED also returns HTTP 401, but means second-factor verification is owed rather than permission revocation:
  // keep the query in its error state (transiently unmounting PII) so afterMfaRefusal can auto-refetch once verified (#3673).
  if (code === 'MFA_REQUIRED') return false;
  if (code === 'CONVERSATION_NOT_FOUND' || code === 'FORBIDDEN' || code === 'UNAUTHORIZED' || code === 'NOT_FOUND') return true;
  const status = typeof err?.status === 'number' ? err.status : null;
  return status === 401 || status === 403 || status === 404;
}

// The codes a failed or unclear send is worded for; any other is shown as it is.
// The mark of an unconfirmed sender (#2439 email, #8160/#8164 bio inquiry and other non-email threads): the name and address or phone number may be anyone's.
// For email, the server sends `senderUnverified` only where the deployment can check senders at all (INBOUND_AUTHSERV_ID): without it every mail is unconfirmed, the mark would sit on all of them and mean nothing (#3636).
// For non-email unverified threads (such as bio_inquiry typed phone numbers), the server always sends `senderUnverified: true`.
// The explanation is a visible line (`explain`), not a hover title that touch and keyboard readers never get.
export function UnverifiedMark({ explain = false, kind = 'email', provider }: { explain?: boolean; kind?: ConversationKind; provider?: string }) {
  const t = useTranslations('conversations');
  const hintKey = kind === 'email' ? 'unverifiedHint' : provider === 'bio_inquiry' ? 'unverifiedBioHint' : 'unverifiedOtherHint';
  return (
    <>
      <span className="shrink-0 rounded border border-border px-1 text-xs leading-4 text-muted-foreground" data-testid="unverified-sender">
        {t('unverified')}
      </span>
      {explain && (
        <span className="basis-full text-xs text-muted-foreground" data-testid="unverified-explain">
          {t(hintKey)}
        </span>
      )}
    </>
  );
}

const SEND_ERRORS = ['ZALO_TOKEN', 'ZALO_NO_TOKEN', 'ZALO_QUOTA', 'ZALO_RATE_LIMIT', 'ZALO_NOT_FOLLOWER', 'ZALO_BLOCKED', 'ZALO_OA_ACCESS', 'ZALO_BAD_PARAM', 'ZALO_TEXT_LENGTH', 'ZALO_DIRECT_ONLY', 'ZALO_UNREACHABLE', 'ZALO_5XX', 'ZALO_NO_MESSAGE_ID', 'ZALO_BAD_ANSWER', 'FB_WINDOW_CLOSED', 'FB_PRIVATE_REPLIED', 'FB_RECIPIENT_UNAVAILABLE', 'FB_NOT_FOUND', 'FB_TEXT_LENGTH', 'FB_NO_MESSAGE_ID', 'WA_WINDOW_CLOSED', 'WA_131047', 'WA_TEXT_LENGTH', 'WA_UNDELIVERABLE', 'WA_131026', 'WA_RECIPIENT_NOT_ALLOWED', 'WA_131030', 'WA_NOT_DIRECT', 'WA_BAD_RECIPIENT', 'WA_NO_MESSAGE_ID', 'WA_FAILED', 'NO_WHATSAPP_TOKEN', 'BAD_PHONE_NUMBER_ID', 'WA_130429', 'WA_131048', 'WA_131056', 'WA_133016', 'WA_131005', 'WA_131031', 'WA_131037', 'WA_133010', 'IG_TEXT_LENGTH', 'IG_COMMENT_LENGTH', 'TELEGRAM_BOT_BLOCKED', 'TELEGRAM_USER_GONE', 'TELEGRAM_CHAT_NOT_FOUND', 'TELEGRAM_TOKEN_REFUSED', 'TELEGRAM_BUSINESS_REFUSED', 'BUSINESS_ACCOUNT_STOPPED', 'BUSINESS_ACCOUNT_READ_ONLY', 'THREADS_REPLY_CAP', 'THREADS_TEXT_LENGTH', 'YOUTUBE_QUOTA', 'YOUTUBE_RATE_LIMIT', 'YOUTUBE_TEXT_LENGTH', 'YOUTUBE_COMMENT_GONE', 'YOUTUBE_COMMENTS_OFF', 'YOUTUBE_RECONNECT', 'YOUTUBE_FORBIDDEN', 'YOUTUBE_TOKEN', 'YOUTUBE_BAD_REQUEST', 'NO_TOKEN', 'BAD_REPLY_ID', 'LATE_PUBLISH', 'CONTAINER_NOT_READY', 'NO_POST_ID', 'CONTAINER_PUBLISHED', 'NO_PAGE_TOKEN', 'BAD_PAGE_ID', 'BAD_IG_ID', 'BAD_COMMENT_ID', 'BAD_RECIPIENT_ID', 'CHANNEL_NOT_ACTIVE', 'CHANNEL_OWNER_LEFT', 'CREDENTIAL_ERROR', 'WORKER_LOST', 'SUPPRESSED', 'BOUNCED', 'COMPLAINED', 'MAIL_OFF', 'NO_ADDRESS', 'TEMPLATE_DATA', 'TEMPLATE_UNKNOWN', 'SEND_TIMEOUT', 'SEND_FAILED', 'OUTCOME_UNKNOWN'] as const;
const isKnownSendError = (code: string): code is (typeof SEND_ERRORS)[number] => (SEND_ERRORS as readonly string[]).includes(code);

const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });

export interface Member {
  userId: string;
  displayName: string | null;
  email: string;
}

export function canWriteDirectConversations(role: string | null | undefined, permissions: readonly string[] = []): boolean {
  if (role === 'owner' || role === 'admin') return true;
  return (
    role === 'member' &&
    permissions.includes(CONVERSATION_DIRECT_READ_PERMISSION) &&
    permissions.includes(CONVERSATION_DIRECT_WRITE_PERMISSION)
  );
}

export function useMe() {
  const org = useQuery(orpc.org.get.queryOptions());
  const me = useQuery(orpc.me.get.queryOptions());
  const role = org.data?.role;
  const permissions = org.data?.permissions ?? [];
  return {
    userId: me.data?.userId ?? null,
    members: (org.data?.members ?? []) as readonly Member[],
    canWrite: role === 'owner' || role === 'admin' || role === 'member',
    canWriteDirect: canWriteDirectConversations(role, permissions),
    isAdmin: role === 'owner' || role === 'admin',
  };
}

export function useContactName() {
  const t = useTranslations('conversations');
  return (c: ConversationSummary['contact']): string => c.partyName ?? c.displayName ?? t('anonymous', { tail: c.idTail });
}

type ListInput = ReturnType<typeof inboxListInput> & { posts?: Array<{ connectionId: string; externalPostId: string }> };

export interface VerifyQueryState {
  isFetching?: boolean | undefined;
  fetchStatus?: string | undefined;
  dataUpdateCount?: number | undefined;
  errorUpdateCount?: number | undefined;
  hasError?: boolean | undefined;
  dataUpdatedAt?: number | undefined;
}

export function isVerifyWaitingOffline(
  fetchStatus?: string,
  onLine: boolean | undefined = typeof navigator === 'undefined' ? undefined : navigator.onLine,
): boolean {
  return fetchStatus === 'paused' || onLine === false;
}

export function OfflineVerifyNotice({ testId = 'verify-offline' }: { testId?: string }) {
  const t = useTranslations('conversations.inbox');
  return (
    <div role="status" className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground" data-testid={testId}>
      {t('verifyingOffline')}
    </div>
  );
}

const activeFreshVerifies = new Map<string, { promise: Promise<unknown>; currentTick: boolean }>();

// Cancels an already in-flight stale request (only when cancelExisting is true) and starts or joins a fresh post-unpause
// verification fetch, sharing that single promise between sibling panes observing the same queryKey (#3673).
export function verifySharedRefetch(
  queryKey: readonly unknown[],
  refetch: () => Promise<unknown>,
  cancelExisting = false,
): Promise<unknown> {
  const keyId = JSON.stringify(queryKey);
  const existing = activeFreshVerifies.get(keyId);
  if (existing && (!cancelExisting || existing.currentTick)) return existing.promise;
  const qc = queryClient as { cancelQueries?: (filters: { queryKey: readonly unknown[]; exact: boolean }) => Promise<void> };
  const start = cancelExisting && typeof qc.cancelQueries === 'function' ? qc.cancelQueries({ queryKey, exact: true }).then(() => refetch()) : refetch();
  const entry: { promise: Promise<unknown>; currentTick: boolean } = {
    currentTick: true,
    promise: Promise.resolve(),
  };
  entry.promise = start.finally(() => {
    if (activeFreshVerifies.get(keyId) === entry) activeFreshVerifies.delete(keyId);
  });
  activeFreshVerifies.set(keyId, entry);
  queueMicrotask(() => {
    entry.currentTick = false;
  });
  return entry.promise;
}

export function verifyUpdateTotal(state: VerifyQueryState | undefined): number | null {
  if (!state || state.dataUpdateCount === undefined || state.errorUpdateCount === undefined) return null;
  return state.dataUpdateCount + state.errorUpdateCount;
}

// Reads counters and live fetchStatus from queryClient.getQueryState without reading tracked fields on QueryObserverResult during normal polling (#3673).
export function readVerifyQueryState(queryKey: readonly unknown[] | undefined, resultFetching?: boolean): VerifyQueryState | undefined {
  const cacheState = queryKey
    ? (
        queryClient as {
          getQueryState?: (key: readonly unknown[]) =>
            | {
                dataUpdateCount?: number;
                errorUpdateCount?: number;
                fetchStatus?: string;
                status?: string;
                error?: unknown;
                dataUpdatedAt?: number;
              }
            | undefined;
        }
      ).getQueryState?.(queryKey)
    : undefined;
  if (cacheState && cacheState.dataUpdateCount !== undefined && cacheState.errorUpdateCount !== undefined) {
    return {
      isFetching: Boolean(resultFetching) || cacheState.fetchStatus === 'fetching',
      fetchStatus: cacheState.fetchStatus,
      dataUpdateCount: cacheState.dataUpdateCount,
      errorUpdateCount: cacheState.errorUpdateCount,
      hasError: cacheState.status === 'error' || Boolean(cacheState.error),
      dataUpdatedAt: cacheState.dataUpdatedAt,
    };
  }
  return resultFetching !== undefined ? { isFetching: resultFetching } : undefined;
}

export function hasVerifySettled({
  state,
  minUpdates,
  refetchSettled,
}: {
  state: VerifyQueryState | undefined;
  minUpdates: number | null;
  refetchSettled: boolean;
}): boolean {
  if (!refetchSettled || state?.isFetching) return false;
  const total = verifyUpdateTotal(state);
  if (total !== null && minUpdates !== null) return total >= minUpdates;
  return true;
}

export function shouldMarkConversationRead(args: {
  threadVisible: boolean;
  unread: boolean;
  seen: number | null;
  lastMarkedSeq: number | null;
  inFlightSeq: number | null;
}): boolean {
  const highWater = Math.max(args.lastMarkedSeq ?? -1, args.inFlightSeq ?? -1);
  return args.threadVisible && args.unread && args.seen !== null && args.seen > highWater;
}

// Preserves the nearest scrollable containers' scrollTop (and optional window scrollY on narrow viewports) across
// temporary hidden/skeleton states without O(N) DOM measurements on scroll.
export function usePreserveParentScroll(
  contentRef: RefObject<HTMLElement | null>,
  hidden: boolean,
  mounted: boolean,
  scrollOnWindow = false,
): void {
  const savedTopsRef = useRef<number[]>([]);
  const savedWindowYRef = useRef(0);
  const wasHiddenRef = useRef(hidden);

  useEffect(() => {
    if (!mounted) return;
    const content = contentRef.current;
    const parents = [content?.parentElement ?? null, content?.parentElement?.parentElement ?? null].filter(
      (el): el is HTMLElement => el !== null,
    );
    const onScroll = () => {
      if (hidden) return;
      savedTopsRef.current = parents.map((p) => p.scrollTop);
      if (scrollOnWindow && typeof window !== 'undefined') savedWindowYRef.current = window.scrollY;
    };
    for (const p of parents) p.addEventListener('scroll', onScroll, { passive: true });
    if (scrollOnWindow && typeof window !== 'undefined') window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      for (const p of parents) p.removeEventListener('scroll', onScroll);
      if (scrollOnWindow && typeof window !== 'undefined') window.removeEventListener('scroll', onScroll);
    };
  }, [contentRef, hidden, mounted, scrollOnWindow]);

  useEffect(() => {
    if (wasHiddenRef.current && !hidden && mounted) {
      const content = contentRef.current;
      const parents = [content?.parentElement ?? null, content?.parentElement?.parentElement ?? null];
      savedTopsRef.current.forEach((top, i) => {
        const target = parents[i];
        if (target && top > 0) target.scrollTop = top;
      });
      if (scrollOnWindow && typeof window !== 'undefined' && savedWindowYRef.current > 0) {
        window.scrollTo({ top: savedWindowYRef.current, behavior: 'instant' });
      }
    }
    if (hidden) wasHiddenRef.current = true;
    else if (mounted) wasHiddenRef.current = false;
  }, [contentRef, hidden, mounted, scrollOnWindow]);
}

export const isThreadContentVisible = ({
  paused,
  verifyingAccess,
  isPending,
  error,
  hasData,
}: {
  paused: boolean;
  verifyingAccess: boolean;
  isPending: boolean;
  error: unknown;
  hasData: boolean;
}): boolean => !paused && !verifyingAccess && !isPending && !error && hasData;

// Re-verifies access before exposing stale cached data when a pane or list resumes from a paused state or deferred deep link (#3673).
// Subscribes to QueryCache only while verifying so normal polling never re-renders components on isFetching/dataUpdatedAt changes.
export function useVerifyUnpauseState(
  paused: boolean,
  refetch: (cancelExisting?: boolean) => Promise<unknown>,
  active = true,
  verifyOnMount = false,
  queryKey?: readonly unknown[],
  onBeforeRefetch?: () => number,
  hasData = true,
): { verifying: boolean; offline: boolean } {
  const queryKeyId = queryKey ? JSON.stringify(queryKey) : '';
  const liveState = readVerifyQueryState(queryKey);
  const initialTotal = verifyUpdateTotal(liveState);
  const [prevPaused, setPrevPaused] = useState(paused);
  const [verifyKeyId, setVerifyKeyId] = useState(queryKeyId);
  const [verifying, setVerifying] = useState(() => verifyOnMount && !paused && active && hasData);
  const [offline, setOffline] = useState(false);
  const [minUpdates, setMinUpdates] = useState<number | null>(() => (verifyOnMount && !paused && active && hasData && initialTotal !== null ? initialTotal + 1 : null));
  const [cancelExisting, setCancelExisting] = useState(() => verifyOnMount && !paused && active && hasData && liveState?.isFetching === true);
  const [verifyEpoch, setVerifyEpoch] = useState(() => (verifyOnMount && !paused && active && hasData ? 1 : 0));

  if (verifyKeyId !== queryKeyId) {
    setVerifyKeyId(queryKeyId);
    if (verifying && active) {
      // Keep verifying against the new queryKey's baseline so switching tabs/filters mid-verification never exposes unverified cache.
      setMinUpdates(initialTotal !== null ? initialTotal + 1 : null);
      setCancelExisting(liveState?.isFetching === true);
      setVerifyEpoch((n) => n + 1);
    } else if (verifying) {
      setVerifying(false);
      setOffline(false);
      setMinUpdates(null);
      setCancelExisting(false);
    }
  }
  if (prevPaused !== paused) {
    setPrevPaused(paused);
    if (prevPaused && !paused && active) {
      setVerifying(true);
      setMinUpdates(initialTotal !== null ? initialTotal + 1 : null);
      setCancelExisting(liveState?.isFetching === true);
      setVerifyEpoch((n) => n + 1);
    } else if (paused) {
      setVerifying(false);
      setOffline(false);
      setMinUpdates(null);
      setCancelExisting(false);
    }
  }
  if (!active && verifying) {
    setVerifying(false);
    setOffline(false);
    setMinUpdates(null);
    setCancelExisting(false);
  }
  const refetchNow = useRef(refetch);
  refetchNow.current = refetch;
  const beforeRef = useRef(onBeforeRefetch);
  beforeRef.current = onBeforeRefetch;
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;
  const minUpdatesRef = useRef(minUpdates);
  minUpdatesRef.current = minUpdates;
  const cancelExistingRef = useRef(cancelExisting);
  cancelExistingRef.current = cancelExisting;

  useEffect(() => {
    if (!verifying) {
      setOffline(false);
      return;
    }
    let cancelled = false;
    let attempts = 0;
    let refetchSettled = false;
    const targetKey = queryKeyRef.current;
    const targetKeyId = verifyKeyId;
    const extraUpdates = beforeRef.current?.() ?? 0;
    const forceCancelOnTrim = extraUpdates > 0;
    if (extraUpdates > 0 && minUpdatesRef.current !== null) {
      const adjusted = minUpdatesRef.current + extraUpdates;
      minUpdatesRef.current = adjusted;
      setMinUpdates(adjusted);
    }
    const syncOffline = (state = readVerifyQueryState(targetKey)) => {
      if (!cancelled) setOffline(isVerifyWaitingOffline(state?.fetchStatus));
    };
    syncOffline();
    const settleIfReady = (resFetching?: boolean): boolean => {
      const latest = readVerifyQueryState(targetKey, resFetching);
      if (hasVerifySettled({ state: latest, minUpdates: minUpdatesRef.current, refetchSettled })) {
        setVerifying(false);
        setOffline(false);
        return true;
      }
      syncOffline(latest);
      return false;
    };
    const onConn = () => syncOffline();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onConn);
      window.addEventListener('offline', onConn);
    }
    const unsubscribe = (
      queryClient as {
        getQueryCache?: () => { subscribe: (listener: (event: { query?: { queryKey?: readonly unknown[] } }) => void) => () => void };
      }
    )
      .getQueryCache?.()
      ?.subscribe((event) => {
        if (cancelled || !event.query?.queryKey || !targetKeyId) return;
        if (JSON.stringify(event.query.queryKey) === targetKeyId) {
          settleIfReady();
        }
      });
    const runVerify = () => {
      attempts += 1;
      void refetchNow
        .current(attempts === 1 && (cancelExistingRef.current || forceCancelOnTrim))
        .then((res) => {
          if (cancelled) return;
          const resFetching = (res as { isFetching?: boolean } | undefined)?.isFetching;
          refetchSettled = true;
          if (settleIfReady(resFetching)) return;
          const latest = readVerifyQueryState(targetKey, resFetching);
          if (!latest?.isFetching && verifyUpdateTotal(latest) !== null && minUpdatesRef.current !== null && attempts < 3) {
            runVerify();
          }
        })
        .catch(() => {
          if (cancelled) return;
          const latest = readVerifyQueryState(targetKey);
          if (!latest?.isFetching && verifyUpdateTotal(latest) === null) {
            setVerifying(false);
            setOffline(false);
          }
        });
    };
    runVerify();
    return () => {
      cancelled = true;
      unsubscribe?.();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onConn);
        window.removeEventListener('offline', onConn);
      }
      if (targetKeyId) activeFreshVerifies.delete(targetKeyId);
    };
  }, [verifying, verifyEpoch, verifyKeyId]);

  useEffect(() => {
    if (verifying) return;
    if (paused || !active || hasData) {
      setOffline(false);
      return;
    }
    let cancelled = false;
    const targetKey = queryKeyRef.current;
    const targetKeyId = verifyKeyId;
    const syncColdOffline = () => {
      if (cancelled) return;
      const latest = readVerifyQueryState(targetKey);
      setOffline(!latest?.hasError && isVerifyWaitingOffline(latest?.fetchStatus));
    };
    syncColdOffline();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', syncColdOffline);
      window.addEventListener('offline', syncColdOffline);
    }
    const unsubscribe = (
      queryClient as {
        getQueryCache?: () => { subscribe: (listener: (event: { query?: { queryKey?: readonly unknown[] } }) => void) => () => void };
      }
    )
      .getQueryCache?.()
      ?.subscribe((event) => {
        if (cancelled || !event.query?.queryKey || !targetKeyId) return;
        if (JSON.stringify(event.query.queryKey) === targetKeyId) {
          syncColdOffline();
        }
      });
    return () => {
      cancelled = true;
      unsubscribe?.();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', syncColdOffline);
        window.removeEventListener('offline', syncColdOffline);
      }
    };
  }, [verifying, paused, active, hasData, verifyKeyId]);

  return { verifying, offline };
}

export function useVerifyOnUnpause(
  paused: boolean,
  refetch: (cancelExisting?: boolean) => Promise<unknown>,
  active = true,
  verifyOnMount = false,
  queryKey?: readonly unknown[],
  onBeforeRefetch?: () => number,
  hasData = true,
): boolean {
  return useVerifyUnpauseState(paused, refetch, active, verifyOnMount, queryKey, onBeforeRefetch, hasData).verifying;
}

export function shouldTrimPausedPages(paused: boolean, enabled: boolean, pageCount: number, hasError = false): boolean {
  return (paused || !enabled) && pageCount > 1 && !hasError;
}

export function trimInfinitePagesToFirst<T extends { pages: unknown[]; pageParams: unknown[] }>(data: T | undefined): { next: T | undefined; trimmed: boolean } {
  if (!data || data.pages.length <= 1) return { next: data, trimmed: false };
  return {
    next: { ...data, pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
    trimmed: true,
  };
}

const EMPTY_CONVERSATION_PAGES: ConversationSummary[] = [];

// The threads of a list as pages (#2339): the first page and every older page asked for with "load older", each read again every POLL_MS so the
// list stays live. A page starts after the last thread of the one before it (last message time and id), so a thread that moves up between two
// reads can land on two pages: it is shown once (mergeConversationPages).
export function useConversationPages(input: ListInput, { enabled = true, paused = false }: { enabled?: boolean; paused?: boolean } = {}) {
  const listOptions = orpc.conversations.list.infiniteOptions({
    input: (cursor: { at: string | null; id: string } | undefined) => ({ ...input, ...(cursor ? { before: cursor } : {}) }),
    initialPageParam: undefined as { at: string | null; id: string } | undefined,
    getNextPageParam: nextConversationCursor,
  });
  const listKeyId = JSON.stringify(listOptions.queryKey);
  const searching = typeof input.q === 'string' && input.q.trim() !== '';
  const [denied, setDenied] = useState<{ id: string; error: Error } | null>(null);
  const currentDenied = denied?.id === listKeyId ? denied.error : null;
  const pages = useInfiniteQuery({
    ...listOptions,
    enabled: enabled && !paused && !currentDenied,
    // A list of search results is not read again on a timer (#8202): the search runs on what the person typed, and a refresh on coming back to the tab or a change of the text reads it again.
    refetchInterval: enabled && !paused && !currentDenied && !searching ? POLL_MS : false,
    refetchOnWindowFocus: enabled && !paused && !currentDenied,
    refetchOnReconnect: enabled && !paused && !currentDenied,
  });
  const effectiveError = pages.error ?? (pages.data ? null : currentDenied);
  const accessDenied = isConversationAccessDenied(effectiveError);
  // Verify on unpause or deferred activation: trim any previously loaded older pages down to page 1 even when enabled is still false
  // (?settings=true return) so re-enabling only requests page 1, then users load older pages on demand.
  // Never run setQueryData over an errored list query (which in TanStack Query resets status='error' to 'success');
  // purge denied caches cleanly in two commits (disable observers first so cache removal never re-triggers a fetch)
  // and leave transient errors intact so subsequent visits still see the error until refetched (#3673).
  const applyPageTrim = (state = readVerifyQueryState(listOptions.queryKey)) => {
    let trimmed = false;
    const opts = typeof state?.dataUpdatedAt === 'number' && state.dataUpdatedAt > 0 ? { updatedAt: state.dataUpdatedAt } : {};
    queryClient.setQueryData(
      listOptions.queryKey,
      (old) => {
        const res = trimInfinitePagesToFirst(old);
        if (res.trimmed) trimmed = true;
        return res.next;
      },
      opts,
    );
    return trimmed;
  };
  const trimCachedPagesToFirst = () => {
    const state = readVerifyQueryState(listOptions.queryKey);
    if ((pages.data?.pages.length ?? 0) <= 1 || pages.error || state?.hasError) return 0;
    return applyPageTrim(state) ? 1 : 0;
  };
  useEffect(() => {
    let cancelled = false;
    const qc = queryClient as {
      cancelQueries?: (filters: { queryKey: readonly unknown[]; exact: boolean }) => Promise<void>;
      getQueryData?: (queryKey: readonly unknown[]) => unknown;
    };
    const purgeDenied = () => {
      if (cancelled) return;
      queryClient.removeQueries({ queryKey: listOptions.queryKey, exact: true });
    };
    if (!pages.error && pages.data && currentDenied) {
      setDenied(null);
      return;
    }
    if (currentDenied) {
      const live = readVerifyQueryState(listOptions.queryKey);
      if (pages.data !== undefined || isConversationAccessDenied(pages.error)) {
        if (live?.isFetching && typeof qc.cancelQueries === 'function') {
          void qc.cancelQueries({ queryKey: listOptions.queryKey, exact: true }).then(purgeDenied);
        } else {
          purgeDenied();
        }
      }
      return () => {
        cancelled = true;
      };
    }
    if (pages.error && isConversationAccessDenied(pages.error)) {
      setDenied({ id: listKeyId, error: pages.error });
      return;
    }
    if (!paused && enabled) return;
    const trimIfAllowed = () => {
      if (cancelled) return;
      const state = readVerifyQueryState(listOptions.queryKey);
      if (pages.error || state?.hasError) return;
      const cachedLen =
        (typeof qc.getQueryData === 'function'
          ? (qc.getQueryData(listOptions.queryKey) as { pages?: unknown[] } | undefined)?.pages?.length
          : pages.data?.pages.length) ?? 0;
      if (cachedLen > 1) applyPageTrim(state);
    };
    const live = readVerifyQueryState(listOptions.queryKey);
    if (live?.isFetching && typeof qc.cancelQueries === 'function') {
      void qc.cancelQueries({ queryKey: listOptions.queryKey, exact: true }).then(trimIfAllowed);
    } else if (shouldTrimPausedPages(paused, enabled, pages.data?.pages.length ?? 0, Boolean(pages.error) || Boolean(live?.hasError))) {
      trimIfAllowed();
    }
    return () => {
      cancelled = true;
    };
  }, [listKeyId, paused, enabled, currentDenied, pages.data?.pages.length, pages.error]); // eslint-disable-line react-hooks/exhaustive-deps
  const { verifying, offline: verifyingOffline } = useVerifyUnpauseState(
    paused || !enabled || Boolean(currentDenied),
    (cancelExisting) => verifySharedRefetch(listOptions.queryKey, () => pages.refetch({ cancelRefetch: false }), cancelExisting),
    enabled,
    false,
    listOptions.queryKey,
    trimCachedPagesToFirst,
    pages.data !== undefined,
  );
  const mergedItems = useMemo(() => mergeConversationPages(pages.data?.pages ?? []), [pages.data]);
  const items = accessDenied ? EMPTY_CONVERSATION_PAGES : mergedItems;
  const pageCount = accessDenied ? 0 : (pages.data?.pages.length ?? 0);
  // A search that read all of its window may have missed an older message (#8202): the first page says so.
  const searchPartial = !accessDenied && pages.data?.pages[0]?.searchPartial === true;
  return {
    items,
    searchPartial,
    pageCount,
    loaded: !accessDenied && enabled && pages.data !== undefined && !verifying,
    isPending: !accessDenied && (!enabled || (pages.data === undefined && pages.isPending) || verifying),
    verifying,
    verifyingOffline,
    error: effectiveError,
    hasMore: accessDenied ? false : pages.hasNextPage,
    loadingMore: accessDenied ? false : pages.isFetchingNextPage,
    loadFailed: !accessDenied && pages.isFetchNextPageError,
    loadMore: () => void pages.fetchNextPage(),
    retry: () => {
      if (currentDenied) {
        queryClient.removeQueries({ queryKey: listOptions.queryKey, exact: true });
        setDenied(null);
      } else {
        void pages.refetch();
      }
    },
  };
}

// "Load older conversations" under a list: shown only while the server says there are more.
// "Search older messages" (#8202): the threads the next slices of older messages match, one read per press, added to the search's own list. Asked only for a search, and forgotten when the
// search or a filter changes. A press is never repeated for a depth already read (the rows stay), and the last depth is CONVERSATION_SEARCH_OLDER_PAGES.
export function useOlderSearch(input: ListInput, enabled: boolean) {
  const searching = typeof input.q === 'string' && input.q.trim() !== '';
  const key = JSON.stringify(input);
  const [asked, setAsked] = useState<{ key: string; depth: number }>({ key, depth: 0 });
  const depth = searching && asked.key === key ? asked.depth : 0;
  const reads = useQueries({
    queries: Array.from({ length: depth }, (_, i) => ({
      ...orpc.conversations.list.queryOptions({ input: { ...input, olderPage: i + 1 } }),
      enabled,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    })),
  });
  const items = reads.flatMap((r) => r.data?.conversations ?? []);
  const loading = reads.some((r) => r.isPending || r.isFetching);
  return {
    items,
    depth,
    loading,
    failed: reads.some((r) => r.isError),
    exhausted: depth >= CONVERSATION_SEARCH_OLDER_PAGES && !loading,
    canAsk: searching && depth < CONVERSATION_SEARCH_OLDER_PAGES,
    ask: () => setAsked({ key, depth: Math.min(depth + 1, CONVERSATION_SEARCH_OLDER_PAGES) }),
  };
}

// The line under a search of messages: how far it looked, and the button that looks further, or that nothing is left to search.
export function SearchOlderMessages({ older, days }: { older: ReturnType<typeof useOlderSearch>; days: number }) {
  const t = useTranslations('conversations.inbox');
  const reached = CONVERSATION_SEARCH_PER_THREAD * (older.depth + 1);
  return (
    <div className="space-y-2 p-3" data-testid="inbox-search-older">
      <p className="text-sm text-muted-foreground" data-testid="inbox-search-partial">
        {older.depth === 0
          ? t('searchPartialHint', { limit: String(reached), days: String(days) })
          : t(older.exhausted ? 'searchOlderDone' : 'searchOlderHint', { limit: String(reached), days: String(days), threads: String(CONVERSATION_SEARCH_OLDER_THREADS) })}
      </p>
      {older.canAsk && (
        <Button type="button" size="sm" variant="outline" className={cn('w-full', TOUCH_BUTTON)} loading={older.loading} onClick={older.ask} data-testid="inbox-search-older-button">
          {t('searchOlder')}
        </Button>
      )}
      {older.failed && <ErrorText>{t('searchOlderFailed')}</ErrorText>}
    </div>
  );
}

export function LoadOlderConversations({ hasMore, loading, onLoad, failed }: { hasMore: boolean; loading: boolean; onLoad: () => void; failed?: boolean }) {
  const t = useTranslations('conversations');
  if (!hasMore) return null;
  return (
    <div className="space-y-1" data-testid="conversation-more">
      <Button type="button" size="sm" variant="outline" className={cn('w-full', TOUCH_BUTTON)} loading={loading} onClick={onLoad}>
        {t('loadOlder')}
      </Button>
      {failed && <ErrorText>{t('loadOlderFailed')}</ErrorText>}
    </div>
  );
}

export function ConversationInbox({ kind, posts, empty }: { kind: ConversationKind; posts?: readonly PostRef[] | undefined; empty?: string | undefined }) {
  const t = useTranslations('conversations');
  const [status, setStatus] = useState<ConversationStatus>('new');
  const [selected, setSelected] = useState<string | null>(null);
  // The channel the threads are narrowed to (#2339): the channels the posts are on, offered when there are two or more.
  const [channel, setChannel] = useState<string>('');
  const channelIds = useMemo(() => channelsOfPosts(posts ?? []), [posts]);
  const channels = useQuery({ ...orpc.channels.list.queryOptions({ input: {} }), enabled: channelIds.length > 1 });
  const offered = (channels.data ?? []).filter((c) => channelIds.includes(c.id));
  const narrowed = channel !== '' && channelIds.includes(channel) ? { connectionId: channel } : {};
  const postFilter = posts && posts.length > 0 ? { posts: posts.map((p) => ({ connectionId: p.connectionId, externalPostId: p.externalPostId })) } : {};
  const list = useConversationPages({ status, kind, limit: INBOX_PAGE_SIZE, ...narrowed, ...postFilter });
  const counts = useQuery({ ...orpc.conversations.counts.queryOptions({ input: { kind, ...narrowed, ...postFilter } }), refetchInterval: POLL_MS });
  const items = list.items;
  // The thread shown: the one chosen while it is still in the list or was opened from it, else the first.
  const openId = selected ?? items[0]?.id ?? null;
  const listRef = useRef<HTMLElement>(null);
  const threadSectionRef = useRef<HTMLElement>(null);
  const requestStatusTabFocus = usePendingStatusTabFocus(listRef, status, true);
  // The first thread of a tab is opened for good: answering it moves it to another tab, and it stays on screen.
  useEffect(() => {
    if (selected === null && items[0]) setSelected(items[0].id);
  }, [selected, items]);
  const handleGone = () => {
    const doc = threadSectionRef.current?.ownerDocument ?? (typeof document === 'undefined' ? undefined : document);
    if (isFocusLost(doc) || Boolean(doc?.activeElement && threadSectionRef.current?.contains(doc.activeElement))) {
      requestStatusTabFocus();
    }
    setSelected(null);
  };
  const handleErased = () => {
    requestStatusTabFocus();
    setSelected(null);
  };
  return (
    <div className="grid gap-4 md:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]" data-testid="conversation-inbox">
      <section ref={listRef} aria-label={t('listLabel')} className="min-w-0 space-y-3">
        {offered.length > 1 && (
          <label className="block text-xs font-medium text-muted-foreground">
            <span className="mb-1 block">{t('channelFilter')}</span>
            <NativeSelect
              value={channel}
              data-testid="conversation-channel"
              onChange={(e) => {
                setChannel(e.target.value);
                setSelected(null);
              }}
            >
              <option value="">{t('channelAll')}</option>
              {offered.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.displayName}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <Tabs
          value={status}
          onValueChange={(v) => {
            setStatus(v as ConversationStatus);
            setSelected(null);
          }}
        >
          <TabsList>
            {STATUSES.map((s) => (
              <TabsTrigger key={s} value={s} data-testid={`conversation-tab-${s}`}>
                {t(`status.${s}`)}
                {counts.data ? <span className="ml-1 text-xs text-muted-foreground tabular-nums">{counts.data[s]}</span> : null}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {list.isPending && <Spinner />}
        {Boolean(list.error) && <PaneError message={errorMessage(list.error)} onRetry={list.retry} testId="inbox-list-error" />}
        {list.loaded && items.length === 0 && <Empty title={empty ?? t(`empty.${status}`)} />}
        <ul className="divide-y divide-border rounded-md border border-border">
          {items.map((c) => (
            <ConversationListItem key={c.id} conversation={c} open={c.id === openId} onOpen={() => setSelected(c.id)} />
          ))}
        </ul>
        <LoadOlderConversations hasMore={list.hasMore} loading={list.loadingMore} failed={list.loadFailed} onLoad={list.loadMore} />
      </section>
      <section ref={threadSectionRef} aria-label={t('threadLabel')} className="min-w-0">
        {openId ? <ConversationThread key={openId} conversationId={openId} onGone={handleGone} onErased={handleErased} onOpenConversation={(id) => setSelected(id)} showErase /> : <Empty title={t('pick')} />}
      </section>
    </div>
  );
}

// One row of a list of threads: who, the last words, the channel, an unread dot, and the members who are typing a reply to it now (CV3).
export function ConversationListItem({ conversation: c, open, onOpen, suggested = null }: { conversation: ConversationSummary; open: boolean; onOpen: () => void; suggested?: ConversationIntent | null }) {
  const t = useTranslations('conversations');
  const f = useFormat();
  const contactName = useContactName();
  const { members } = useMe();
  return (
    <li data-conversation-id={c.id}>
      <button
        type="button"
        data-testid="conversation-item"
        aria-current={open ? 'true' : undefined}
        className={cn('flex w-full flex-col gap-0.5 px-3 py-2 text-left text-sm hover:bg-muted', open && 'bg-muted')}
        onClick={onOpen}
      >
        <span className="flex items-center justify-between gap-2">
          <span className={cn('truncate', c.unread ? 'font-semibold text-foreground' : 'text-foreground')}>{contactName(c.contact)}</span>
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            {c.unread && <span className="size-2 rounded-full bg-primary" role="img" aria-label={t('unread')} />}
            {c.lastMessageAt ? f.dateTime(c.lastMessageAt) : ''}
          </span>
        </span>
        {c.kind === 'email' && (
          // The sender chose the name shown above; the address is where the answer goes, so it always stands beside it.
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-testid="conversation-item-address">
            <span className="truncate">{c.contact.address}</span>
            {c.senderUnverified && <UnverifiedMark kind="email" provider={c.channel.provider} />}
          </span>
        )}
        {c.kind !== 'email' && c.senderUnverified && (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-testid="conversation-item-unverified">
            <UnverifiedMark kind={c.kind} provider={c.channel.provider} />
          </span>
        )}
        {c.kind === 'email' && c.subject && <span className={cn('truncate', c.unread ? 'font-medium text-foreground' : 'text-foreground')}>{c.subject}</span>}
        {c.kind === 'lead' && c.lead?.formName && (
          <span className={cn('truncate text-xs', c.unread ? 'font-medium text-foreground' : 'text-muted-foreground')} data-testid="conversation-item-lead-form">
            {c.lead.formName}
          </span>
        )}
        <span className="truncate text-muted-foreground">{c.preview || t('noText')}</span>
        <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate">
              {c.channel.displayName}
              {c.kind === 'direct' ? ` · ${t('kind.direct')}` : c.kind === 'lead' ? ` · ${t('kind.lead')}` : ''}
            </span>
            {c.marketplaceOrderNo && (
              <Badge variant="outline" className="max-w-44 truncate" data-testid="conversation-item-order">
                {t('marketplaceOrderShort', { orderNo: c.marketplaceOrderNo })}
              </Badge>
            )}
            {c.intent ? <IntentBadge intent={c.intent} applied /> : suggested ? <IntentBadge intent={suggested} applied={false} /> : null}
          </span>
          {c.composing.length > 0 && (
            <span className="shrink-0 text-primary" data-testid="conversation-composing-short">
              {t('composingShort', { names: composingNames(c.composing, members, t('someone')), count: c.composing.length })}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

const composingNames = (userIds: readonly string[], members: readonly Member[], fallback: string): string =>
  userIds.map((id) => members.find((m) => m.userId === id)?.displayName ?? members.find((m) => m.userId === id)?.email ?? fallback).join(', ');

// "Linh is replying", above the reply box.
function ComposingNote({ userIds, members }: { userIds: readonly string[]; members: readonly Member[] }) {
  const t = useTranslations('conversations');
  return (
    <p role="status" className="text-sm text-muted-foreground" data-testid="conversation-composing">
      {t('composing', { names: composingNames(userIds, members, t('someone')), count: userIds.length })}
    </p>
  );
}

// Read-only context card for a Meta Lead Ads submission (#8175): shows the form and ad metadata,
// reminds the team that form answers are external customer-typed data and that Meta Lead Ads has no reply path.
export function LeadCard({ conversation }: { conversation: ConversationSummary }) {
  const t = useTranslations('conversations');
  return (
    <section
      aria-label={t('lead.cardLabel')}
      data-testid="conversation-lead-card"
      className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline" data-testid="conversation-lead-badge">
          {t('kind.lead')}
        </Badge>
        <Badge variant="outline" data-testid="conversation-lead-readonly-badge">
          {t('lead.readOnlyBadge')}
        </Badge>
      </div>
      {(conversation.lead?.formName || conversation.lead?.adName) && (
        <dl className="grid gap-1 text-xs sm:grid-cols-2">
          {conversation.lead?.formName && (
            <div className="min-w-0">
              <dt className="text-muted-foreground">{t('lead.formLabel')}</dt>
              <dd className="truncate font-medium text-foreground" data-testid="conversation-lead-form-name">
                {conversation.lead.formName}
              </dd>
            </div>
          )}
          {conversation.lead?.adName && (
            <div className="min-w-0">
              <dt className="text-muted-foreground">{t('lead.adLabel')}</dt>
              <dd className="truncate font-medium text-foreground" data-testid="conversation-lead-ad-name">
                {conversation.lead.adName}
              </dd>
            </div>
          )}
        </dl>
      )}
      <p className="text-xs text-muted-foreground" data-testid="conversation-lead-readonly-hint">
        {t('lead.readOnlyHint')}
      </p>
    </section>
  );
}

// `showErase`: draws the personal-data section (erasing the customer) under the thread, for a screen that has no contact panel beside it.
// `paused`: holds auto-marking the thread read while a modal drawer covers the screen (#3673).
export function ConversationThread({
  conversationId,
  onGone,
  onErased,
  onOpenConversation,
  showErase = false,
  paused = false,
  verifyOnMount = false,
}: {
  conversationId: string;
  onGone: () => void;
  onErased?: () => void;
  onOpenConversation?: ((id: string) => void) | undefined;
  showErase?: boolean;
  paused?: boolean;
  verifyOnMount?: boolean;
}) {
  const t = useTranslations('conversations');
  const f = useFormat();
  const contactName = useContactName();
  const { userId, members, canWrite, canWriteDirect, isAdmin } = useMe();
  const detailOptions = orpc.conversations.get.queryOptions({ input: { conversationId } });
  const [denied, setDenied] = useState<{ id: string; error: Error } | null>(null);
  const currentDenied = denied?.id === conversationId ? denied.error : null;
  const detail = useQuery({
    ...detailOptions,
    enabled: !paused && !currentDenied,
    refetchInterval: paused || currentDenied ? false : POLL_MS,
    refetchOnWindowFocus: !paused && !currentDenied,
    refetchOnReconnect: !paused && !currentDenied,
  });
  const data = detail.data;
  // Re-verify access with a fresh post-unpause request (shared with ContactPanel via verifySharedRefetch) before showing private messages,
  // while keeping ReplyBox mounted across verifying/error states so typed text and live send mutations survive.
  const { verifying: verifyingAccess, offline: verifyingOffline } = useVerifyUnpauseState(
    paused || Boolean(currentDenied),
    (cancelExisting) => verifySharedRefetch(detailOptions.queryKey, () => detail.refetch({ cancelRefetch: false }), cancelExisting),
    true,
    verifyOnMount,
    detailOptions.queryKey,
    undefined,
    data !== undefined,
  );
  // The last message the sender has seen: where the thread stood when it was opened, and what they have since acknowledged.
  const [seen, setSeen] = useState<number | null>(null);
  const [markedConversationId, setMarkedConversationId] = useState(conversationId);
  const lastMarkedReadSeq = useRef<number | null>(null);
  const inFlightReadSeq = useRef<number | null>(null);
  if (markedConversationId !== conversationId) {
    setMarkedConversationId(conversationId);
    lastMarkedReadSeq.current = null;
    inFlightReadSeq.current = null;
  }
  const lastSeq = data?.conversation.lastSeq ?? null;
  const aiState = useCustomerAiState(!paused && canWrite && getConfig().aiEnabled === true, lastSeq);
  const aiOff = aiState === 'off';
  const threadVisible = isThreadContentVisible({ paused, verifyingAccess, isPending: detail.isPending, error: detail.error, hasData: data !== undefined });
  useEffect(() => {
    if (threadVisible && seen === null && lastSeq !== null) setSeen(lastSeq);
  }, [threadVisible, seen, lastSeq]);
  // Opening a thread reads it, for this member. Remember both committed and in-flight seqs so closing/reopening Settings or mobile back
  // never fires duplicate markRead mutations while still allowing retries after failures and updates when "Đã xem" advances `seen`.
  const markRead = useMutation({
    mutationFn: (seq: number) => {
      inFlightReadSeq.current = Math.max(inFlightReadSeq.current ?? -1, seq);
      return client.conversations.markRead({ conversationId, seq });
    },
    onSuccess: (_done, seq) => {
      lastMarkedReadSeq.current = Math.max(lastMarkedReadSeq.current ?? -1, seq);
      if (inFlightReadSeq.current !== null && inFlightReadSeq.current <= seq) inFlightReadSeq.current = null;
      refresh();
    },
    onError: (_err, seq) => {
      if (inFlightReadSeq.current !== null && inFlightReadSeq.current <= seq) inFlightReadSeq.current = null;
    },
  });
  const unread = data?.conversation.unread ?? false;
  // Marks what the member has seen, not what has arrived: a message that comes in while the thread is open stays unread until they
  // acknowledge it ("Đã xem"), which moves `seen`.
  useEffect(() => {
    if (
      shouldMarkConversationRead({
        threadVisible,
        unread,
        seen,
        lastMarkedSeq: lastMarkedReadSeq.current,
        inFlightSeq: inFlightReadSeq.current,
      }) &&
      seen !== null
    ) {
      markRead.mutate(seen);
    }
  }, [threadVisible, unread, seen]); // eslint-disable-line react-hooks/exhaustive-deps
  const effectiveError = detail.error ?? (data ? null : currentDenied);
  const accessDenied = isConversationAccessDenied(effectiveError);
  useEffect(() => {
    // A thread the reader may no longer read is removed from their screen and cache in two commits:
    // commit 1 pins `denied` across siblings so every observer passes `enabled: false`; commit 2 purges the cache
    // entry without triggering a sibling `QueryObserver.setOptions` refetch.
    if (!detail.error && data && currentDenied) {
      setDenied(null);
      return;
    }
    if (currentDenied) {
      if (data !== undefined || isConversationAccessDenied(detail.error)) {
        queryClient.removeQueries({ queryKey: detailOptions.queryKey, exact: true });
      }
      return;
    }
    if (detail.error && isConversationAccessDenied(detail.error)) {
      setDenied({ id: conversationId, error: detail.error });
    }
    if (codeOf(detail.error) === 'CONVERSATION_NOT_FOUND') {
      onGone();
      void Promise.resolve().then(() => queryClient.removeQueries({ queryKey: detailOptions.queryKey, exact: true }));
    }
  }, [conversationId, data, currentDenied, detail.error]); // eslint-disable-line react-hooks/exhaustive-deps
  const hideThreadContent = paused || verifyingAccess || Boolean(effectiveError);
  const threadRef = useRef<HTMLDivElement>(null);
  usePreserveParentScroll(threadRef, hideThreadContent, data !== undefined && !accessDenied, true);
  if (!accessDenied && (detail.isPending || ((paused || verifyingAccess) && !data))) {
    return !paused && verifyingOffline ? <OfflineVerifyNotice testId="thread-offline" /> : <ThreadSkeleton />;
  }
  if (!data || accessDenied) {
    return (
      <PaneError
        message={errorMessage(effectiveError)}
        onRetry={() => {
          if (currentDenied) setDenied(null);
          else void detail.refetch();
        }}
        testId="thread-error"
      />
    );
  }
  const c = data.conversation;
  const canWriteThread = canWrite && (c.kind === 'comment_thread' || canWriteDirect);
  const newer = seen !== null && c.lastSeq > seen;
  const showPrivateThread = !effectiveError;
  return (
    <>
      {(paused || verifyingAccess) && (verifyingAccess && !paused && verifyingOffline ? <OfflineVerifyNotice testId="thread-offline" /> : <ThreadSkeleton />)}
      {!paused && !verifyingAccess && detail.error && <PaneError message={errorMessage(detail.error)} onRetry={() => void detail.refetch()} testId="thread-error" />}
      <div ref={threadRef} className={hideThreadContent ? 'hidden' : 'space-y-4'} data-testid="conversation-thread">
      {showPrivateThread && (
        <>
          <header className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-foreground">{contactName(c.contact)}</h2>
              {c.kind === 'email' && (
                <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground" data-testid="conversation-address">
                  <span className="truncate">{c.contact.address}</span>
                  {c.senderUnverified && <UnverifiedMark explain kind="email" provider={c.channel.provider} />}
                </p>
              )}
              {c.kind !== 'email' && c.senderUnverified && (
                <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground" data-testid="conversation-unverified">
                  <UnverifiedMark explain kind={c.kind} provider={c.channel.provider} />
                </p>
              )}
              {c.kind === 'email' && c.subject && (
                <p className="truncate text-sm text-foreground" data-testid="conversation-subject">
                  {c.subject}
                </p>
              )}
              <p className="truncate text-xs text-muted-foreground">
                {c.channel.displayName}
                {c.contact.partyName && c.contact.displayName ? ` · ${c.contact.displayName}` : ''}
              </p>
              {c.marketplaceOrderNo && (
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="max-w-full truncate" data-testid="conversation-marketplace-order">
                    {t('marketplaceOrderBadge', { orderNo: c.marketplaceOrderNo })}
                  </Badge>
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={c.status === 'new' ? 'default' : 'outline'} data-testid="conversation-status">
                {t(`status.${c.status}`)}
              </Badge>
              {/* A one-person org has no one else to hand a thread to (#3637), so the control appears with two members or more, or when the thread already has someone in charge (who can then be changed or cleared). */}
              {canWriteThread && (members.length >= 2 || c.assigneeUserId !== null) && <AssignSelect conversation={c} members={members} />}
              {canWriteThread && <ResolveButton conversation={c} />}
            </div>
          </header>
          {canWriteThread ? <IntentBar conversation={c} paused={paused || hideThreadContent || aiState === 'pending'} aiOff={aiOff} /> : c.intent ? <IntentBadge intent={c.intent} applied /> : null}
          {data.parentId && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground" data-testid="conversation-parent-link">
              <span>{t('fromComment')}</span>
              {onOpenConversation && (
                <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" onClick={() => onOpenConversation(data.parentId as string)}>
                  {t('openParentComment')}
                </Button>
              )}
            </div>
          )}
          {data.gap && (
            <p role="note" className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground" data-testid="conversation-gap">
              {t('gap', { from: f.dateTime(data.gap.from), to: f.dateTime(data.gap.to) })}
            </p>
          )}
          {newer && (
            <div role="status" className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2 text-sm" data-testid="conversation-newer">
              <span>{t('newer')}</span>
              <Button type="button" size="sm" className={TOUCH_BUTTON} variant="outline" onClick={() => setSeen(c.lastSeq)}>
                {t('seenIt')}
              </Button>
            </div>
          )}
          {c.kind === 'lead' && <LeadCard conversation={c} />}
          <ol className="space-y-2" aria-label={t('messages')}>
            {data.messages.map((m) => (
              <MessageRow key={m.id} message={m} detail={data} members={members} userId={userId} canWrite={canWrite} canWriteDirect={canWriteDirect} contact={contactName(c.contact)} aiOff={aiOff} imageEnabled={!hideThreadContent} onOpenConversation={onOpenConversation} />
            ))}
          </ol>
          {c.composing.length > 0 && <ComposingNote userIds={c.composing} members={members} />}
        </>
      )}
      {canWriteThread && c.kind !== 'lead' && <ReplyBox detail={data} seen={seen ?? c.lastSeq} masked={Boolean(effectiveError)} onMoved={(seq) => setSeen(seq)} />}
      {showPrivateThread && (
        <>
          <Notes detail={data} members={members} canWrite={canWriteThread} />
          {showErase && isAdmin && !hideThreadContent && <PersonalDataSection detail={data} contactName={contactName(c.contact)} onErased={onErased ?? onGone} />}
        </>
      )}
      </div>
    </>
  );
}

function AssignSelect({ conversation, members }: { conversation: ConversationSummary; members: readonly Member[] }) {
  const t = useTranslations('conversations');
  const assign = useMutation({ mutationFn: (assigneeUserId: string | null) => client.conversations.assign({ conversationId: conversation.id, assigneeUserId }), onSuccess: refresh });
  return (
    <div>
      <NativeSelect size="sm" aria-label={t('assignee')} value={conversation.assigneeUserId ?? ''} disabled={assign.isPending} onChange={(e) => assign.mutate(e.target.value || null)}>
        <option value="">{t('unassigned')}</option>
        {members.map((m) => (
          <option key={m.userId} value={m.userId}>
            {m.displayName ?? m.email}
          </option>
        ))}
      </NativeSelect>
      {assign.error && <ErrorText>{errorMessage(assign.error)}</ErrorText>}
    </div>
  );
}

function ResolveButton({ conversation }: { conversation: ConversationSummary }) {
  const t = useTranslations('conversations');
  const resolve = useMutation({ mutationFn: () => client.conversations.resolve({ conversationId: conversation.id }), onSuccess: refresh });
  const reopen = useMutation({ mutationFn: () => client.conversations.reopen({ conversationId: conversation.id }), onSuccess: refresh });
  const resolved = conversation.status === 'resolved';
  const pending = resolve.isPending || reopen.isPending;
  const failure = resolved ? reopen.error : resolve.error;
  return (
    <>
    <Button type="button" size="lg" className={TOUCH_BUTTON} variant="outline" loading={pending} data-testid={resolved ? 'conversation-reopen' : 'conversation-resolve'} onClick={() => (resolved ? reopen.mutate() : resolve.mutate())}>
      {resolved ? t('reopen') : t('resolve')}
    </Button>
    {failure && <ErrorText>{errorMessage(failure)}</ErrorText>}
    </>
  );
}

// A customer's image, fetched with the member's own session (the route answers 404 to one who may not read the thread) and drawn as an image
// from an object URL: never as HTML. While it loads, or when it cannot be read, nothing is drawn and the message's placeholder text stands.
function MessageImage({ attachment, enabled = true }: { attachment: ConversationAttachmentView; enabled?: boolean }) {
  const t = useTranslations('conversations');
  const blob = useQuery({ queryKey: ['conversation-image', attachment.id], queryFn: () => fetchConversationImage(attachment.id), enabled, staleTime: Infinity, retry: false });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob.data) return;
    const next = URL.createObjectURL(blob.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob.data]);
  if (!url) return null;
  return (
    <img
      src={url}
      alt={t('imageAlt')}
      width={attachment.width ?? undefined}
      height={attachment.height ?? undefined}
      loading="lazy"
      className="h-auto max-h-72 w-auto max-w-full rounded-md border border-border"
      data-testid="conversation-image"
    />
  );
}

export function PrivateReplyForm({
  messageId,
  provider,
  onClose,
  onSent,
  onOpenConversation,
  textareaRef,
}: {
  messageId: string;
  provider: string;
  onClose: () => void;
  onSent?: () => void;
  onOpenConversation?: ((id: string) => void) | undefined;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const t = useTranslations('conversations');
  const [privateText, setPrivateText] = useState('');
  const privateReply = useMutation({
    mutationFn: () => client.conversations.replyPrivately({ messageId, body: privateText.trim() }),
    onSuccess: (done) => {
      setPrivateText('');
      onSent?.();
      onClose();
      refresh();
      if (onOpenConversation) onOpenConversation(done.conversationId);
    },
  });
  const cancel = () => {
    privateReply.reset();
    onClose();
  };
  return (
    <form
      className="space-y-2 border-t border-border pt-2"
      onKeyDown={(e) => handleInlineEscape(e, cancel, privateReply.isPending)}
      onSubmit={(e) => {
        e.preventDefault();
        if (privateText.trim()) privateReply.mutate();
      }}
    >
      <label className="block space-y-1">
        <span className="block text-sm font-medium text-foreground">{t('privateReplyLabel')}</span>
        <Textarea
          ref={textareaRef}
          rows={2}
          maxLength={provider === 'instagram' ? CONVERSATION_INSTAGRAM_DIRECT_MAX : CONVERSATION_FACEBOOK_DIRECT_MAX}
          value={privateText}
          placeholder={t('privateReplyPlaceholder')}
          onChange={(e) => setPrivateText(e.target.value)}
          data-testid="conversation-private-reply-text"
        />
      </label>
      <div className="flex gap-2">
        <Button type="submit" size="sm" className={TOUCH_BUTTON} loading={privateReply.isPending} disabled={privateText.trim() === ''} data-testid="conversation-private-reply-send">
          {t('privateReplySend')}
        </Button>
        <Button
          type="button"
          size="sm"
          className={TOUCH_BUTTON}
          variant="ghost"
          disabled={privateReply.isPending}
          data-testid="conversation-private-reply-cancel"
          onClick={cancel}
        >
          {t('cancel')}
        </Button>
      </div>
      {privateReply.error && <ErrorText>{errorMessage(privateReply.error)}</ErrorText>}
    </form>
  );
}

export function MessageRow({ message: m, detail, members, userId, canWrite, canWriteDirect = false, contact, aiOff = false, imageEnabled = true, onOpenConversation }: { message: ConversationMessage; detail: ConversationDetail; members: readonly Member[]; userId: string | null; canWrite: boolean; canWriteDirect?: boolean; contact: string; aiOff?: boolean; imageEnabled?: boolean; onOpenConversation?: ((id: string) => void) | undefined }) {
  const t = useTranslations('conversations');
  const f = useFormat();
  const mine = m.direction === 'out';
  const canWriteThread = canWrite && (detail.conversation.kind === 'comment_thread' || canWriteDirect);
  // A customer message names its own author (in a comment thread the replies are other people's), else the thread's contact.
  const customer = m.authorName ?? (m.authorTail ? t('anonymous', { tail: m.authorTail }) : contact);
  const author = mine ? (m.authorKind === 'member' ? (m.authorUserId === userId ? t('you') : (members.find((x) => x.userId === m.authorUserId)?.displayName ?? t('member'))) : t('platformSide')) : customer;
  const settle = useMutation({ mutationFn: (action: 'retry' | 'mark_sent') => client.conversations.settle({ messageId: m.id, action }), onSuccess: refresh });
  const hide = useMutation({ mutationFn: (hidden: boolean) => client.conversations.hide({ messageId: m.id, hidden }), onSuccess: refresh });
  const [privateOpen, setPrivateOpen] = useState(false);
  const [privateRestorable, setPrivateRestorable] = useState(true);
  const privateTriggerRef = useRef<HTMLButtonElement>(null);
  const privateTextRef = useRef<HTMLTextAreaElement>(null);
  const privateViewRef = useRef<HTMLButtonElement>(null);
  // Only where the platform's hide is confirmed (the provider's rules): Threads' is not until its live check (#3133). The thread says whether this channel's
  // grant allows it now (a YouTube channel without the comment scope shows no button, #3808); an older answer without the field keeps the provider's rule.
  const canHide = canWrite && detail.conversation.kind === 'comment_thread' && !mine && !m.removed && Boolean(conversationRules(detail.conversation.channel.provider)?.canHide) && detail.hideAllowed !== false;
  // Dy's suggestion that this thread is spam (read from the header's cache, no new model call): only a hint beside the button, a person clicks.
  // The suggestion is read for the thread's last customer message, so only that comment carries the hint.
  const lastCustomer = [...detail.messages].reverse().find((x) => x.direction === 'in' && !x.removed);
  const cachedSpam = useSpamSuggested(detail.conversation);
  const spamSuggested = !aiOff && cachedSpam && (lastCustomer?.id ?? m.id) === m.id;
  const supportsPrivateReply =
    detail.conversation.kind === 'comment_thread' &&
    !mine &&
    !m.removed &&
    (detail.conversation.channel.provider === 'facebook_page' ||
      detail.conversation.channel.provider === 'instagram' ||
      detail.conversation.channel.provider === 'sandbox');
  const withinPrivateWindow = Date.now() - Date.parse(m.sentAt) <= 7 * 24 * 3_600_000;
  const privateFormOpen = supportsPrivateReply && !m.privateReplyConversationId && canWriteDirect && withinPrivateWindow && privateOpen;
  useInlineDisclosureFocus({
    open: privateFormOpen,
    openTargetRef: privateTextRef,
    returnTargetRef: privateTriggerRef,
    fallbackReturn: () => privateViewRef.current,
    restoreOnClose: privateRestorable,
  });
  // An email from the customer: what they wrote this time, and the history and signature behind "show quoted text" (a display rule; the whole text is stored).
  const [showQuoted, setShowQuoted] = useState(false);
  const email = detail.conversation.kind === 'email' && !mine && !m.removed ? splitQuoted(m.body) : null;
  return (
    <li className={cn('flex', mine ? 'justify-end' : 'justify-start')} data-testid="conversation-message" data-direction={m.direction}>
      <div className={cn('max-w-[85%] space-y-1 rounded-lg border border-border px-3 py-2 text-sm', mine ? 'bg-muted' : 'bg-background', m.hidden && 'opacity-60')}>
        <p className="text-xs text-muted-foreground">
          {author} · {f.dateTime(m.sentAt)}
        </p>
        {m.removed ? <p className="italic text-muted-foreground">{t('removed')}</p> : <p className="whitespace-pre-wrap break-words text-foreground">{email ? email.fresh : m.body}</p>}
        {email && email.quoted !== '' && (
          <>
            <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" aria-expanded={showQuoted} data-testid="conversation-quoted-toggle" onClick={() => setShowQuoted((v) => !v)}>
              {t(showQuoted ? 'quoted.hide' : 'quoted.show')}
            </Button>
            {showQuoted && <p className="whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-muted-foreground" data-testid="conversation-quoted">{email.quoted}</p>}
          </>
        )}
        {!m.removed && m.attachments.map((a) => <MessageImage key={a.id} attachment={a} enabled={imageEnabled} />)}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {m.templateKind === 'zalo_share_info' && (
            <Badge variant="outline" data-testid="conversation-share-info-badge">
              {t('shareInfo.cardBadge')}
            </Badge>
          )}
          {m.sendState && m.sendState !== 'sent' && (
            <Badge variant={m.sendState === 'failed' || m.sendState === 'unknown' ? 'destructive' : 'outline'} data-testid="conversation-send-state">
              {t(`sendState.${m.sendState}`)}
            </Badge>
          )}
          {m.sendErrorCode && (m.sendState === 'failed' || m.sendState === 'unknown') && (
            <span className="text-muted-foreground">{isKnownSendError(m.sendErrorCode) ? t(`sendError.${m.sendErrorCode}`) : t(m.sendState === 'unknown' ? 'sendErrorUnknownGeneric' : 'sendErrorGeneric')}</span>
          )}
          {canWriteThread && (m.sendState === 'failed' || m.sendState === 'unknown') && (
            <>
              {/* An unclear send that nothing can be read back for (an email, WhatsApp) is never sent again by a button: a person looks and marks it sent. */}
              {!(m.sendState === 'unknown' && !conversationCanResendUnknown(detail.conversation.channel.provider, detail.conversation.kind)) && (
                <Button type="button" size="sm" className={TOUCH_BUTTON} variant="outline" loading={settle.isPending} onClick={() => settle.mutate('retry')}>
                  {m.sendState === 'unknown' ? t('sendAgainUnknown') : t('sendAgain')}
                </Button>
              )}
              {m.sendState === 'unknown' && (
                <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" loading={settle.isPending} onClick={() => settle.mutate('mark_sent')}>
                  {t('wasSent')}
                </Button>
              )}
            </>
          )}
          {m.hideUncertain ? (
            <Badge variant="outline" data-testid="conversation-hide-uncertain">{t('hideUncertain')}</Badge>
          ) : (
            m.hidden && <Badge variant="outline">{t('hidden')}</Badge>
          )}
          {m.hideRequest && <Badge variant="outline">{t(m.hideRequest === 'hide' ? 'hiding' : 'unhiding')}</Badge>}
          {m.hideErrorCode && !m.hideRequest && (!m.hideUncertain || m.hideRejected) && <span className="text-destructive">{t('hideFailed')}</span>}
          {canHide && m.hideRequest && m.hideErrorCode && (
            <Button type="button" size="sm" className={TOUCH_BUTTON} variant="outline" loading={hide.isPending} onClick={() => hide.mutate(m.hideRequest === 'hide')}>
              {t('hideAgain')}
            </Button>
          )}
          {canHide && !m.hideRequest && !m.hidden && spamSuggested && (
            <Badge variant="proposal" data-testid="conversation-hide-suggested">
              {t('hideSuggested')}
            </Badge>
          )}
          {canHide && !m.hideRequest && (
            <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" loading={hide.isPending} data-testid="conversation-hide" onClick={() => hide.mutate(!m.hidden)}>
              {m.hidden ? t('unhide') : t('hide')}
            </Button>
          )}
          {canHide && !m.hideRequest && m.hideUncertain && (
            <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" loading={hide.isPending} data-testid="conversation-hide-reverse" onClick={() => hide.mutate(m.hidden)}>
              {m.hidden ? t('hide') : t('unhide')}
            </Button>
          )}
          {supportsPrivateReply && m.privateReplyConversationId && (
            onOpenConversation ? (
              <Button ref={privateViewRef} type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" data-testid="conversation-private-reply-open" onClick={() => onOpenConversation(m.privateReplyConversationId as string)}>
                {t('privateReplyView')}
              </Button>
            ) : (
              <Badge variant="outline" data-testid="conversation-private-reply-badge">{t('privateReplySent')}</Badge>
            )
          )}
          {supportsPrivateReply && !m.privateReplyConversationId && canWriteDirect && withinPrivateWindow && (
            <Button
              ref={privateTriggerRef}
              type="button"
              size="sm"
              className={TOUCH_BUTTON}
              variant="ghost"
              aria-expanded={privateOpen}
              data-testid="conversation-private-reply-button"
              onClick={() => {
                setPrivateRestorable(true);
                setPrivateOpen((v) => !v);
              }}
            >
              {t('privateReplyOpen')}
            </Button>
          )}
        </div>
        {privateFormOpen && (
          <PrivateReplyForm
            messageId={m.id}
            provider={detail.conversation.channel.provider}
            textareaRef={privateTextRef}
            onSent={() => {
              if (onOpenConversation) setPrivateRestorable(false);
            }}
            onClose={() => setPrivateOpen(false)}
            onOpenConversation={onOpenConversation}
          />
        )}
        {(settle.error || hide.error) && <ErrorText>{errorMessage(settle.error ?? hide.error)}</ErrorText>}
      </div>
    </li>
  );
}

export function ReplyBox({ detail, seen, masked = false, onMoved }: { detail: ConversationDetail; seen: number; masked?: boolean; onMoved: (seq: number) => void }) {
  const t = useTranslations('conversations');
  const id = detail.conversation.id;
  const kind = detail.conversation.kind;
  const [text, setText] = useState('');
  const [movedNote, setMovedNote] = useState(false);
  // "Linh is replying": typing marks the thread for the others (the server keeps a mark for 60 seconds and takes one in 20; asking every 25 here is
  // enough). A failed mark is not worth a message.
  const lastMarked = useRef(0);
  // The draft or the saved reply the text in the box began from: the reply names it, so the draft is marked used (its length, coarse edit band
  // and bounded timing are kept, never the text) and the saved reply is counted. Typing everything away forgets it.
  const [from, setFrom] = useState<{ draftId?: string; savedReplyId?: string }>({});
  // Idle-safe active vs elapsed handling timer (#7951): pauses on hidden tabs, blur, and >60s inactivity so idle tabs never distort active_ms.
  const initialVisible = typeof document === 'undefined' ? true : document.visibilityState === 'visible';
  const initialFocused = typeof document === 'undefined' ? true : typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  const timerRef = useRef<ReplyHandlingTimer | null>(null);
  if (timerRef.current === null) {
    timerRef.current = new ReplyHandlingTimer(Date.now(), { visible: initialVisible, focused: initialFocused });
  }
  const liveDraftId = detail.draft?.state === 'live' ? detail.draft.id : null;
  const lastTimerKeyRef = useRef<string>(`${id}:${liveDraftId ?? ''}`);
  useEffect(() => {
    const nextKey = `${id}:${liveDraftId ?? ''}`;
    if (lastTimerKeyRef.current !== nextKey) {
      lastTimerKeyRef.current = nextKey;
      const visible = typeof document === 'undefined' ? true : document.visibilityState === 'visible';
      const focused = typeof document === 'undefined' ? true : typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      timerRef.current?.reset(Date.now(), { visible, focused });
    }
  }, [id, liveDraftId]);
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const onVisibility = () => timerRef.current?.setVisible(document.visibilityState === 'visible', Date.now());
    const onFocus = () => timerRef.current?.setFocused(true, Date.now());
    const onBlur = () => timerRef.current?.setFocused(false, Date.now());
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);
  const resetTimer = () => {
    const visible = typeof document === 'undefined' ? true : document.visibilityState === 'visible';
    const focused = typeof document === 'undefined' ? true : typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    timerRef.current?.reset(Date.now(), { visible, focused });
  };
  const takeTiming = () => timerRef.current?.snapshot(Date.now()) ?? { activeMs: 0, elapsedMs: 0 };
  // The longest reply this channel takes: the box stops typing there, and a quote message put in by code is checked against it too (#2827).
  const replyMax =
    detail.conversation.channel.provider === 'instagram'
      ? kind === 'direct'
        ? CONVERSATION_INSTAGRAM_DIRECT_MAX
        : CONVERSATION_INSTAGRAM_COMMENT_MAX
      : detail.conversation.channel.provider === 'threads'
        ? CONVERSATION_THREADS_REPLY_MAX
        : detail.conversation.channel.provider === 'whatsapp'
          ? CONVERSATION_WHATSAPP_REPLY_MAX
          : detail.conversation.channel.provider === 'facebook_page' && kind === 'direct'
            ? CONVERSATION_FACEBOOK_DIRECT_MAX
            : conversationRules(detail.conversation.channel.provider)?.replyMax ?? CONVERSATION_REPLY_MAX;
  const [insertTooLong, setInsertTooLong] = useState(false);
  // The listener below reads what is in the box now without being set up again at every keystroke.
  const textNow = useRef(text);
  textNow.current = text;
  // A quote link the contact panel offers (#2694): its message lands in this box for the person to read, edit and send. Nothing is sent from there.
  useEffect(() => {
    const onInsert = (event: Event) => {
      const { conversationId, text: inserted } = (event as CustomEvent<ReplyInsert>).detail;
      // A quote link is a private document's address: never into a public reply (a comment thread), whoever sends the event (#2827).
      if (conversationId !== id || !canInsertQuoteLink(kind)) return;
      // A message that would pass the channel's limit is not added (cutting it would cut the link): the box says so, and the draft stays as it is (#2827).
      const next = appendQuoteMessage(textNow.current, inserted, replyMax);
      setInsertTooLong(!next.fits);
      if (!next.fits) return;
      setText(next.text);
      setFrom({});
    };
    window.addEventListener(REPLY_INSERT_EVENT, onInsert);
    return () => window.removeEventListener(REPLY_INSERT_EVENT, onInsert);
  }, [id, kind, replyMax]);
  // A text another screen left for this thread while the Inbox opened (Meetings "Gửi qua Zalo", #3169): taken once when this thread's box appears, and put in like an inserted
  // message (read, edit, then Send; nothing is sent from here). It is dropped when it is old or was left for another thread (apps/app/src/lib/reply-handoff.ts).
  useEffect(() => {
    const left = takeReplyHandoff(id);
    if (left === null || !canInsertQuoteLink(kind)) return;
    const next = appendQuoteMessage(textNow.current, left, replyMax);
    setInsertTooLong(!next.fits);
    if (!next.fits) return;
    setText(next.text);
    setFrom({});
  }, [id, kind, replyMax]);
  const send = useMutation({
    mutationFn: () => {
      const timing = takeTiming();
      return client.conversations.reply({
        conversationId: id,
        body: text.trim(),
        lastSeenSeq: seen,
        ...from,
        activeMs: timing.activeMs,
        elapsedMs: timing.elapsedMs,
      });
    },
    onSuccess: (done) => {
      setText('');
      setFrom({});
      setMovedNote(false);
      resetTimer();
      onMoved(done.seq);
      refresh();
    },
    onError: async (error) => {
      // A newer message exists: show it, and let the sender press Send again once they have read it.
      if (codeOf(error) === 'CONVERSATION_MOVED') {
        const fresh = await client.conversations.get({ conversationId: id }).catch(() => null);
        if (fresh) {
          queryClient.setQueryData(orpc.conversations.get.queryOptions({ input: { conversationId: id } }).queryKey, fresh);
          // `seen` stays where it was: the banner's "Đã xem" is the sender's acknowledgement, and the draft is kept until then.
          setMovedNote(true);
        }
      }
    },
  });
  const requestInfo = useMutation({
    mutationFn: () => client.conversations.requestInfo({ conversationId: id }),
    onSuccess: (sent) => {
      onMoved(sent.seq);
      refresh();
    },
  });
  const reason = detail.reply.reason;
  // Past WhatsApp's 24 hours there is no Send button, and the reason says why (Ludy sends no paid template).
  if (!detail.reply.allowed) return masked ? null : <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">{t(reason === 'window_closed' && detail.conversation.channel.provider === 'whatsapp' ? 'replyBlocked.window_closed_whatsapp' : `replyBlocked.${reason ?? 'not_supported'}`)}</p>;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim()) send.mutate();
  };
  return (
    <form onSubmit={submit} className="space-y-2" aria-label={t('replyLabel')}>
      {!masked && (
        <>
          <p className="text-xs text-muted-foreground">
            {detail.conversation.kind === 'email'
              ? detail.conversation.contact.address
                ? t('replyEmailTo', { address: detail.conversation.contact.address })
                : t('replyEmail')
              : t(detail.conversation.kind === 'direct' ? 'replyPrivate' : 'replyPublic', { channel: detail.conversation.channel.displayName })}
          </p>
          {detail.conversation.kind === 'email' && detail.conversation.senderUnverified && (
            <p className="text-xs text-muted-foreground" data-testid="reply-unverified-note">
              {t('replyEmailUnverified')}
            </p>
          )}
          <DraftPanel
            detail={detail}
            onTimingSnapshot={takeTiming}
            onDraftDecided={resetTimer}
            onUse={(draft) => {
              // A draft may keep the saved reply's `{tên}` as a fill (#3102): it is filled here, as for a saved reply.
              timerRef.current?.markActivity(Date.now());
              setText(replyTextFor(draft.body ?? '', detail));
              setFrom({ draftId: draft.id });
            }}
            onUseSaved={(reply) => {
              // `{tên}` becomes the contact's name here, in the box, before Send (#3102); with no name it is dropped.
              timerRef.current?.markActivity(Date.now());
              setText(replyTextFor(reply.body, detail));
              // The text is now the saved reply's, so it no longer began from a draft.
              setFrom({ savedReplyId: reply.id });
            }}
          />
        </>
      )}
      <Textarea
        aria-label={t('replyLabel')}
        rows={3}
        maxLength={replyMax}
        value={text}
        placeholder={t('replyPlaceholder')}
        onFocus={() => timerRef.current?.markActivity(Date.now())}
        onKeyDown={() => timerRef.current?.markActivity(Date.now())}
        onChange={(e) => {
          timerRef.current?.markActivity(Date.now());
          setText(e.target.value);
          setInsertTooLong(false);
          if (e.target.value === '') setFrom({});
          else if (Date.now() - lastMarked.current > COMPOSING_EVERY_MS) {
            lastMarked.current = Date.now();
            void client.conversations.composing({ conversationId: id }).catch(() => undefined);
          }
        }}
        data-testid="conversation-reply-text"
      />
      <p className="text-xs text-muted-foreground" data-testid="conversation-reply-count">
        {t('replyCount', { left: String(Math.max(0, replyMax - text.length)), max: String(replyMax) })}
      </p>
      {insertTooLong && <ErrorText>{t('quoteTooLong', { max: String(replyMax) })}</ErrorText>}
      {movedNote && <p role="status" className="text-sm text-muted-foreground">{t('movedAfterSend')}</p>}
      {send.error && !movedNote && <ErrorText>{errorMessage(send.error)}</ErrorText>}
      {requestInfo.error && <ErrorText>{errorMessage(requestInfo.error)}</ErrorText>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="lg" className={TOUCH_BUTTON} loading={send.isPending} disabled={text.trim() === ''} data-testid="conversation-send">
          {t(detail.conversation.kind === 'email' ? 'sendEmail' : detail.conversation.kind === 'direct' ? 'sendPrivate' : 'sendPublic')}
        </Button>
        {!masked && detail.shareInfoAllowed === true && (
          <Button
            type="button"
            size="lg"
            variant="outline"
            className={TOUCH_BUTTON}
            loading={requestInfo.isPending}
            onClick={() => requestInfo.mutate()}
            data-testid="conversation-request-info"
          >
            {t('shareInfo.requestButton')}
          </Button>
        )}
      </div>
    </form>
  );
}

function Notes({ detail, members, canWrite }: { detail: ConversationDetail; members: readonly Member[]; canWrite: boolean }) {
  const t = useTranslations('conversations');
  const f = useFormat();
  const [text, setText] = useState('');
  const add = useMutation({
    mutationFn: () => client.conversations.note({ conversationId: detail.conversation.id, body: text.trim() }),
    onSuccess: () => {
      setText('');
      refresh();
    },
  });
  const names = useMemo(() => new Map(members.map((m) => [m.userId, m.displayName ?? m.email])), [members]);
  if (detail.notes.length === 0 && !canWrite) return null;
  return (
    <section className="space-y-2 border-t border-border pt-3" aria-label={t('notes')}>
      <h3 className="text-sm font-medium text-foreground">{t('notes')}</h3>
      <ul className="space-y-1">
        {detail.notes.map((n) => (
          <li key={n.id} className="rounded-md bg-muted px-3 py-2 text-sm" data-testid="conversation-note">
            <p className="whitespace-pre-wrap break-words text-foreground">{n.body}</p>
            <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              <span>
                {names.get(n.authorUserId) ?? t('member')} · {f.dateTime(n.createdAt)}
              </span>
              <AiWrittenBadge actorOrigin={n.actorOrigin} tainted={n.tainted} />
            </p>
          </li>
        ))}
      </ul>
      {canWrite && (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) add.mutate();
          }}
        >
          <Textarea aria-label={t('noteLabel')} rows={2} maxLength={CONVERSATION_NOTE_MAX} value={text} placeholder={t('notePlaceholder')} onChange={(e) => setText(e.target.value)} data-testid="conversation-note-text" />
          <Button type="submit" size="sm" className={TOUCH_BUTTON} variant="outline" loading={add.isPending} disabled={text.trim() === ''} data-testid="conversation-note-add">
            {t('addNote')}
          </Button>
        </form>
      )}
      {add.error && <ErrorText>{errorMessage(add.error)}</ErrorText>}
    </section>
  );
}

// A demo comment on a published post of the offline sandbox, for owners and admins: it takes the same way in a platform's
// notice does, and appears in the thread list in a moment.
export function SandboxCommentButton({ connectionId, postId }: { connectionId: string; postId: string }) {
  const t = useTranslations('conversations');
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useInlineDisclosureFocus({ open, openTargetRef: textareaRef, returnTargetRef: triggerRef });
  const make = useMutation({
    mutationFn: () => client.conversations.sandboxComment({ connectionId, postId, text: text.trim(), fromName: t('sandboxFrom') }),
    onSuccess: () => {
      setText('');
      setOpen(false);
      window.setTimeout(refresh, 1500);
    },
  });
  if (!open) {
    return (
      <Button ref={triggerRef} type="button" size="sm" className={TOUCH_BUTTON} variant="outline" data-testid="sandbox-comment-open" onClick={() => setOpen(true)}>
        {t('sandboxMake')}
      </Button>
    );
  }
  return (
    <form
      className="space-y-2"
      onKeyDown={(e) => handleInlineEscape(e, () => setOpen(false), make.isPending)}
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) make.mutate();
      }}
    >
      <Textarea ref={textareaRef} aria-label={t('sandboxText')} rows={2} maxLength={2000} value={text} placeholder={t('sandboxText')} onChange={(e) => setText(e.target.value)} data-testid="sandbox-comment-text" />
      <div className="flex gap-2">
        <Button type="submit" size="sm" className={TOUCH_BUTTON} loading={make.isPending} disabled={text.trim() === ''} data-testid="sandbox-comment-send">
          {t('sandboxSend')}
        </Button>
        <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" disabled={make.isPending} data-testid="sandbox-comment-cancel" onClick={() => setOpen(false)}>
          {t('cancel')}
        </Button>
      </div>
      {make.error && <ErrorText>{errorMessage(make.error)}</ErrorText>}
    </form>
  );
}
