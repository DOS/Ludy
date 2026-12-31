// SPDX-License-Identifier: AGPL-3.0-only
// The conversation screen (#2303, plan docs/plan/conversations.md section 11), one component for both inboxes: the list of
// threads with their New, Pending and Resolved tabs, the thread with its reply box, and the actions on it (assign, resolve,
// hide a comment, note). Social passes the comment kind (the comment inbox, and the threads under one post); Service will
// pass the direct kind. What a viewer may read is the database's decision, not this screen's: a thread the reader may not
// read is simply not in the list. A reply carries the last message its sender saw, so a newer one asks them to read it first.
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { useInfiniteQuery, useMutation, useQueries, useQuery, type QueryKey } from '@tanstack/react-query';
import { MoreHorizontalIcon } from './sign/sign-icons.tsx';
import { useLocale, useTranslations } from 'use-intl';
import { CONVERSATION_ATTACHMENTS_MAX, CONVERSATION_AVATARS_BATCH_MAX, CONVERSATION_DIRECT_READ_PERMISSION, CONVERSATION_DIRECT_WRITE_PERMISSION, CONVERSATION_FACEBOOK_DIRECT_MAX, CONVERSATION_INSTAGRAM_COMMENT_MAX, CONVERSATION_INSTAGRAM_DIRECT_MAX, CONVERSATION_NOTE_MAX, CONVERSATION_NOTE_MENTIONS_MAX, CONVERSATION_REPLY_MAX, CONVERSATION_SEARCH_OLDER_PAGES, CONVERSATION_SEARCH_OLDER_THREADS, CONVERSATION_SEARCH_PER_THREAD, CONVERSATION_THREADS_REPLY_MAX, CONVERSATION_WHATSAPP_REPLY_MAX, conversationCanResendUnknown, conversationRules, resolveConversationPostPermalink, type ConversationDetail, type ConversationIntent, type ConversationKind, type ConversationMessage, type ConversationPostContext, type ConversationStatus, type ConversationSummary, type DyHotLead, type SavedReplyView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@ludy/ui/components/dropdown-menu';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { Empty, ErrorText, Spinner } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { splitQuoted } from '../lib/email-text.ts';
import { channelsOfPosts, INBOX_PAGE_SIZE, inboxListInput, mergeConversationPages, nextConversationCursor } from '../lib/conversation-inbox.ts';
import {
  SOCIAL_IDLE_WARM_FALLBACK_MS,
  SOCIAL_IDLE_WARM_TIMEOUT_MS,
  createHoverPrefetchScheduler,
  prefetchSocialConversation,
  selectIdleWarmConversationIds,
  type HoverPrefetchScheduler,
} from '../lib/conversation-prefetch.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import {
  COMPOSING_EXPIRY_REFRESH_MS,
  conversationPollInterval,
  fetchConversationDetailIncremental,
  markConversationFullRefresh,
  nextConversationExpiryMs,
} from '../lib/conversation-detail-incremental.ts';
import { client, deleteConversationOutboundAttachment, errorMessage, orpc, queryClient, uploadConversationOutboundAttachment } from '../lib/api.ts';
import { formatFileSize } from '../lib/format.ts';
import { extractClipboardMediaFiles, validateOutboundFileForChannel } from '../lib/conversation-outbound-media.ts';
import { getConfig } from '../lib/auth.ts';
import { useStreamLive } from '../lib/stream-hook.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { appendQuoteMessage, canInsertQuoteLink } from '../lib/quote-reply.ts';
import { takeReplyHandoff } from '../lib/reply-handoff.ts';
import { ReplyHandlingTimer } from '../lib/reply-timing.ts';
import { handleInlineEscape, isFocusLost, useInlineDisclosureFocus, usePendingStatusTabFocus } from '../lib/conversation-focus.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { toast } from '../lib/toast.ts';
import { ConversationAvatar, customerInitials } from './conversation-avatar.tsx';
import { addMentionedUserId, filterMentionMembers, findActiveMentionQuery, insertMentionToken, type MentionRange } from '../lib/conversation-note-mentions.ts';
import { filterSlashReplies, findActiveSlashReplyQuery, insertSlashReplyToken, isSlashImeEvent, resolveSlashPopoverEscape, type SlashReplyRange } from '../lib/conversation-slash-replies.ts';
import { MessageAttachment } from './conversation-attachments.tsx';
import { OutboundAttachButton, OutboundAttachmentChips, type OutboundAttachmentDraft } from './conversation-outbound-attachments.tsx';
import { PersonalDataSection } from './conversation-erase.tsx';
import { DraftAskTrigger, DraftPanel, activeOrg, activeOrgEpoch, isSameOrgEpoch, refetchCancelledSnapshots, replyTextFor, restoreQueryCaches, snapshotQueryCaches, useSavedRepliesQuery, type QueryCacheClientOps, type QueryCacheSnapshot } from './conversation-drafts.tsx';
import { ConversationHelpInsert } from './conversation-help-insert.tsx';
import { DyHelpReplyCard, DyTriageBadge, HotLeadBadge, hotLeadFits, useHotLeads } from './conversation-dy-cskh.tsx';
import { ConversationPortalSuggest } from './conversation-portal-suggest.tsx';
import { installedModules } from '../lib/org-modules.ts';
import { IntentBadge, IntentBar, useCustomerAiState, useSpamSuggested } from './conversation-intent.tsx';
import { PaneError, ThreadSkeleton } from './conversation-states.tsx';
import { REPLY_INSERT_EVENT, type ReplyInsert } from './quote-send.tsx';
import { AiWrittenBadge } from './ai-written-badge.tsx';
import { DyActionBundleSection } from './dy-action-bundle-card.tsx';
import { ConversationProjectTaskPill } from './projects/conversation-project-task-pill.tsx';
import {
  findLatestInboundMessageId,
  useProjectsModuleInstalled,
} from '../lib/project-triage-ticket-loop.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';

export const STATUSES: readonly ConversationStatus[] = ['new', 'pending', 'resolved'];
// Fallback poll interval for lists, counts, and open threads when the SSE stream is down or unavailable (#8202).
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
  const hintKey =
    kind === 'email'
      ? 'unverifiedHint'
      : provider === 'bio_inquiry'
        ? 'unverifiedBioHint'
        : provider === 'web_inquiry'
          ? 'unverifiedWebInquiryHint'
          : provider === 'web_chat'
            ? 'unverifiedWebChatHint'
            : 'unverifiedOtherHint';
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

const SEND_ERRORS = ['ZALO_TOKEN', 'ZALO_NO_TOKEN', 'ZALO_QUOTA', 'ZALO_RATE_LIMIT', 'ZALO_NOT_FOLLOWER', 'ZALO_BLOCKED', 'ZALO_OA_ACCESS', 'ZALO_BAD_PARAM', 'ZALO_TEXT_LENGTH', 'ZALO_DIRECT_ONLY', 'ZALO_UNREACHABLE', 'ZALO_5XX', 'ZALO_NO_MESSAGE_ID', 'ZALO_BAD_ANSWER', 'FB_WINDOW_CLOSED', 'FB_PRIVATE_REPLIED', 'FB_RECIPIENT_UNAVAILABLE', 'FB_NOT_FOUND', 'FB_TEXT_LENGTH', 'FB_NO_MESSAGE_ID', 'WA_WINDOW_CLOSED', 'WA_131047', 'WA_TEXT_LENGTH', 'WA_UNDELIVERABLE', 'WA_131026', 'WA_RECIPIENT_NOT_ALLOWED', 'WA_131030', 'WA_NOT_DIRECT', 'WA_BAD_RECIPIENT', 'WA_NO_MESSAGE_ID', 'WA_FAILED', 'NO_WHATSAPP_TOKEN', 'BAD_PHONE_NUMBER_ID', 'WA_130429', 'WA_131048', 'WA_131056', 'WA_133016', 'WA_131005', 'WA_131031', 'WA_131037', 'WA_133010', 'IG_TEXT_LENGTH', 'IG_COMMENT_LENGTH', 'TELEGRAM_BOT_BLOCKED', 'TELEGRAM_USER_GONE', 'TELEGRAM_CHAT_NOT_FOUND', 'TELEGRAM_TOKEN_REFUSED', 'TELEGRAM_BUSINESS_REFUSED', 'BUSINESS_ACCOUNT_STOPPED', 'BUSINESS_ACCOUNT_READ_ONLY', 'THREADS_REPLY_CAP', 'THREADS_TEXT_LENGTH', 'YOUTUBE_QUOTA', 'YOUTUBE_RATE_LIMIT', 'YOUTUBE_TEXT_LENGTH', 'YOUTUBE_COMMENT_GONE', 'YOUTUBE_COMMENTS_OFF', 'YOUTUBE_RECONNECT', 'YOUTUBE_FORBIDDEN', 'YOUTUBE_TOKEN', 'YOUTUBE_BAD_REQUEST', 'NO_TOKEN', 'BAD_REPLY_ID', 'LATE_PUBLISH', 'CONTAINER_NOT_READY', 'NO_POST_ID', 'CONTAINER_PUBLISHED', 'NO_PAGE_TOKEN', 'BAD_PAGE_ID', 'BAD_IG_ID', 'BAD_COMMENT_ID', 'BAD_RECIPIENT_ID', 'CHANNEL_NOT_ACTIVE', 'CHANNEL_OWNER_LEFT', 'CREDENTIAL_ERROR', 'WORKER_LOST', 'ATTACHMENT_MISSING', 'SUPPRESSED', 'BOUNCED', 'COMPLAINED', 'MAIL_OFF', 'NO_ADDRESS', 'TEMPLATE_DATA', 'TEMPLATE_UNKNOWN', 'SEND_TIMEOUT', 'SEND_FAILED', 'OUTCOME_UNKNOWN'] as const;
const isKnownSendError = (code: string): code is (typeof SEND_ERRORS)[number] => (SEND_ERRORS as readonly string[]).includes(code);

const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });

const conversationQueryPrefix = (endpoint: 'list' | 'counts' | 'get', fallback: readonly string[]): QueryKey => {
  const convApi = orpc.conversations as
    | { list?: { key?: () => QueryKey }; counts?: { key?: () => QueryKey }; get?: { key?: () => QueryKey } }
    | undefined;
  const node = convApi?.[endpoint];
  return typeof node?.key === 'function' ? node.key() : fallback;
};

function queryInputOf(queryKey: readonly unknown[]): Record<string, unknown> | undefined {
  for (let i = queryKey.length - 1; i >= 0; i -= 1) {
    const part = queryKey[i];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const rec = part as Record<string, unknown>;
    if ('input' in rec && rec.input && typeof rec.input === 'object') {
      return rec.input as Record<string, unknown>;
    }
    return rec;
  }
  return undefined;
}

function inferReopenStatus(detail: ConversationDetail | undefined): ConversationStatus {
  const last = detail?.messages?.at(-1);
  return last?.direction === 'out' ? 'pending' : 'new';
}

type ListCacheShape = { pages?: Array<{ conversations?: ConversationSummary[] }>; conversations?: ConversationSummary[] };

function collectListRows(data: unknown): ConversationSummary[] {
  if (!data || typeof data !== 'object') return [];
  const obj = data as ListCacheShape;
  if (Array.isArray(obj.pages)) {
    return obj.pages.flatMap((p) => (Array.isArray(p?.conversations) ? p.conversations : []));
  }
  return Array.isArray(obj.conversations) ? obj.conversations : [];
}

function transformConversationList(
  data: unknown,
  mapPage: (rows: readonly ConversationSummary[], pageIndex: number, pageCount: number) => { rows: ConversationSummary[]; changed: boolean },
): { nextData: unknown; changed: boolean } {
  if (!data || typeof data !== 'object') return { nextData: data, changed: false };
  const obj = data as ListCacheShape;
  if (Array.isArray(obj.pages)) {
    const pageCount = obj.pages.length;
    let changed = false;
    const nextPages = obj.pages.map((page, pageIndex) => {
      if (!Array.isArray(page?.conversations)) return page;
      const res = mapPage(page.conversations, pageIndex, pageCount);
      if (!res.changed) return page;
      changed = true;
      return { ...page, conversations: res.rows };
    });
    return { nextData: changed ? { ...obj, pages: nextPages } : data, changed };
  }
  if (Array.isArray(obj.conversations)) {
    const res = mapPage(obj.conversations, 0, 1);
    return { nextData: res.changed ? { ...obj, conversations: res.rows } : data, changed: res.changed };
  }
  return { nextData: data, changed: false };
}

function matchesCountScope(
  info: { kind: ConversationKind; connectionId: string; postId: string | null },
  input: Record<string, unknown> | undefined,
): boolean {
  const kindFilter = input?.kind as ConversationKind | undefined;
  if (kindFilter && info.kind !== kindFilter) return false;
  const connFilter = input?.connectionId as string | undefined;
  if (connFilter && info.connectionId !== connFilter) return false;
  const postFilter = input?.externalPostId;
  if (typeof postFilter === 'string' && (info.kind !== 'comment_thread' || info.postId !== postFilter)) return false;
  const postsFilter = input?.posts;
  if (Array.isArray(postsFilter)) {
    if (!info.postId) return false;
    return postsFilter.some(
      (p) =>
        Boolean(p) &&
        typeof p === 'object' &&
        (p as { connectionId?: unknown }).connectionId === info.connectionId &&
        (p as { externalPostId?: unknown }).externalPostId === info.postId,
    );
  }
  return true;
}

function matchesIntentFilter(intent: ConversationIntent | null, filter: unknown): boolean {
  if (typeof filter !== 'string' || filter === '') return true;
  if (filter === 'none') return intent === null;
  return intent === filter;
}

type SnapshotRank = {
  lastSeq: number;
  updatedAt: number;
  isDetail: boolean;
};

type StaleApplyStamp = {
  origUpdatedAt: number;
  stampedUpdatedAt: number;
};

type LiveRowEntry = {
  row: ConversationSummary;
  rank: SnapshotRank;
  fromExternal: boolean;
};

type CacheEpochEntry = {
  epoch: symbol;
  lastData: unknown;
  lastUpdateCount: number | undefined;
  lastUpdatedAt: number;
};

type CacheSnapshotBaseline = {
  data: unknown;
  dataUpdateCount: number | undefined;
  dataUpdatedAt: number;
};

const cacheEpochTrackers = new WeakMap<object, Map<string, CacheEpochEntry>>();

function cacheTrackMap(qc: QueryCacheClientOps): Map<string, CacheEpochEntry> {
  let map = cacheEpochTrackers.get(qc);
  if (!map) {
    map = new Map<string, CacheEpochEntry>();
    cacheEpochTrackers.set(qc, map);
  }
  return map;
}

function readSnapshotBaseline(qc: QueryCacheClientOps, key: QueryKey): CacheSnapshotBaseline {
  const state = qc.getQueryState?.(key);
  return {
    data: typeof qc.getQueryData === 'function' ? qc.getQueryData(key) : undefined,
    dataUpdateCount: state?.dataUpdateCount,
    dataUpdatedAt: state?.dataUpdatedAt ?? 0,
  };
}

function cacheMatchesState(
  qc: QueryCacheClientOps,
  key: QueryKey,
  expected: { data: unknown; dataUpdateCount: number | undefined; dataUpdatedAt: number },
): boolean {
  if (typeof qc.getQueryData !== 'function') return false;
  const curData = qc.getQueryData(key);
  const state = qc.getQueryState?.(key);
  return (
    curData === expected.data &&
    state?.dataUpdateCount === expected.dataUpdateCount &&
    (state?.dataUpdatedAt ?? 0) === expected.dataUpdatedAt
  );
}

function isFresherRank(next: SnapshotRank, prev: SnapshotRank | undefined): boolean {
  if (!prev) return true;
  if (next.lastSeq !== prev.lastSeq) return next.lastSeq > prev.lastSeq;
  if (next.updatedAt !== prev.updatedAt) return next.updatedAt > prev.updatedAt;
  return next.isDetail && !prev.isDetail;
}

function effectiveUpdatedAt(
  qc: QueryCacheClientOps,
  key: QueryKey,
  staleAtApply?: ReadonlyMap<string, StaleApplyStamp>,
): number {
  const curUpdatedAt = qc.getQueryState?.(key)?.dataUpdatedAt ?? 0;
  if (!staleAtApply) return curUpdatedAt;
  const stamp = staleAtApply.get(JSON.stringify(key));
  if (stamp && curUpdatedAt === stamp.stampedUpdatedAt && stamp.stampedUpdatedAt > stamp.origUpdatedAt) {
    return stamp.origUpdatedAt;
  }
  return curUpdatedAt;
}

function recordStaleApplyStamp(
  qc: QueryCacheClientOps,
  key: QueryKey,
  origRank: SnapshotRank | undefined,
  bestRank: SnapshotRank | undefined,
  staleAtApply: Map<string, StaleApplyStamp>,
): void {
  if (!origRank || !bestRank || !isFresherRank(bestRank, origRank)) return;
  const stampedUpdatedAt = qc.getQueryState?.(key)?.dataUpdatedAt ?? 0;
  if (stampedUpdatedAt > origRank.updatedAt) {
    staleAtApply.set(JSON.stringify(key), { origUpdatedAt: origRank.updatedAt, stampedUpdatedAt });
  }
}

function writeOptimisticCacheData(
  qc: QueryCacheClientOps,
  key: QueryKey,
  nextData: unknown,
  origUpdatedAt: number,
): symbol {
  const keyId = JSON.stringify(key);
  const tracks = cacheTrackMap(qc);
  const prevTrack = tracks.get(keyId);
  const pre = readSnapshotBaseline(qc, key);
  const epoch =
    prevTrack &&
    pre.data === prevTrack.lastData &&
    pre.dataUpdateCount === prevTrack.lastUpdateCount &&
    pre.dataUpdatedAt === prevTrack.lastUpdatedAt
      ? prevTrack.epoch
      : Symbol('optimistic-cache-epoch');
  if (origUpdatedAt > 0) qc.setQueryData?.(key, nextData, { updatedAt: origUpdatedAt });
  else qc.setQueryData?.(key, nextData);
  const post = readSnapshotBaseline(qc, key);
  tracks.set(keyId, {
    epoch,
    lastData: post.data,
    lastUpdateCount: post.dataUpdateCount,
    lastUpdatedAt: post.dataUpdatedAt,
  });
  return epoch;
}

function isCacheInAppliedEpoch(qc: QueryCacheClientOps, key: QueryKey, expectedEpoch: symbol | undefined): boolean {
  if (!expectedEpoch) return false;
  const track = cacheTrackMap(qc).get(JSON.stringify(key));
  if (!track || track.epoch !== expectedEpoch) return false;
  return cacheMatchesState(qc, key, {
    data: track.lastData,
    dataUpdateCount: track.lastUpdateCount,
    dataUpdatedAt: track.lastUpdatedAt,
  });
}

function resolveFresherLive(
  liveById: ReadonlyMap<string, LiveRowEntry>,
  cid: string,
  saved: SavedRemovedListRow,
): LiveRowEntry | undefined {
  const liveEntry = liveById.get(cid);
  if (!liveEntry) return undefined;
  const savedRank: SnapshotRank = { lastSeq: saved.row.lastSeq, updatedAt: saved.updatedAt, isDetail: false };
  if (isFresherRank(liveEntry.rank, savedRank)) return liveEntry;
  if (
    liveEntry.fromExternal &&
    liveEntry.rank.lastSeq === savedRank.lastSeq &&
    liveEntry.rank.updatedAt >= savedRank.updatedAt
  ) {
    return liveEntry;
  }
  return undefined;
}

function upsertLiveRow(
  liveById: Map<string, LiveRowEntry>,
  row: ConversationSummary,
  rank: SnapshotRank,
  fromExternal = false,
): void {
  const cur = liveById.get(row.id);
  const equalRank =
    cur !== undefined &&
    rank.lastSeq === cur.rank.lastSeq &&
    rank.updatedAt === cur.rank.updatedAt &&
    rank.isDetail === cur.rank.isDetail;
  if (isFresherRank(rank, cur?.rank) || (equalRank && fromExternal && !cur?.fromExternal)) {
    liveById.set(row.id, { row, rank, fromExternal });
  }
}

type SavedRemovedListRow = { row: ConversationSummary; pageIndex: number; rowIndex: number; updatedAt: number };

type AppliedStatusMutation = {
  prevStatus: ConversationStatus;
  nextStatus: ConversationStatus;
};

export interface OptimisticStatusResult {
  org: string | null;
  orgEpoch: number;
  action: 'resolve' | 'reopen';
  currentUserId: string | null;
  snapshots: QueryCacheSnapshot;
  statusMeta: Map<
    string,
    {
      prevStatus: ConversationStatus;
      nextStatus: ConversationStatus;
      statusKnown: boolean;
      kind: ConversationKind;
      connectionId: string;
      postId: string | null;
    }
  >;
  removedLists: Map<string, { key: QueryKey; removedById: Map<string, SavedRemovedListRow> }>;
  modifiedCounts: Map<string, Record<string, number>>;
  staleAtApply: Map<string, StaleApplyStamp>;
  snapshotStates: Map<string, CacheSnapshotBaseline>;
  keyEpochs: Map<string, symbol>;
  appliedDetailStatuses: Map<string, AppliedStatusMutation>;
  appliedListStatuses: Map<string, Map<string, AppliedStatusMutation>>;
}

function isExternalPostApplyUpdate(
  qc: QueryCacheClientOps,
  key: QueryKey,
  result: OptimisticStatusResult,
): boolean {
  const keyId = JSON.stringify(key);
  const writtenEpoch = result.keyEpochs.get(keyId);
  if (writtenEpoch !== undefined) {
    return !isCacheInAppliedEpoch(qc, key, writtenEpoch);
  }
  const snap = result.snapshotStates.get(keyId);
  if (!snap) return true;
  return !cacheMatchesState(qc, key, snap);
}

export async function applyOptimisticConversationStatus(
  conversationIds: readonly string[],
  action: 'resolve' | 'reopen',
  currentUserId: string | null = null,
): Promise<OptimisticStatusResult> {
  const org = activeOrg();
  const orgEpoch = activeOrgEpoch();
  const ids = new Set(conversationIds);
  const statusMeta: OptimisticStatusResult['statusMeta'] = new Map();
  const removedLists: OptimisticStatusResult['removedLists'] = new Map();
  const modifiedCounts: OptimisticStatusResult['modifiedCounts'] = new Map();
  const staleAtApply: OptimisticStatusResult['staleAtApply'] = new Map();
  const snapshotStates: OptimisticStatusResult['snapshotStates'] = new Map();
  const keyEpochs: OptimisticStatusResult['keyEpochs'] = new Map();
  const appliedDetailStatuses: OptimisticStatusResult['appliedDetailStatuses'] = new Map();
  const appliedListStatuses: OptimisticStatusResult['appliedListStatuses'] = new Map();
  if (ids.size === 0) {
    return {
      org,
      orgEpoch,
      action,
      currentUserId,
      snapshots: [],
      statusMeta,
      removedLists,
      modifiedCounts,
      staleAtApply,
      snapshotStates,
      keyEpochs,
      appliedDetailStatuses,
      appliedListStatuses,
    };
  }
  const snapshots = await snapshotQueryCaches(
    [
      conversationQueryPrefix('list', ['conversations', 'list']),
      conversationQueryPrefix('counts', ['conversations', 'counts']),
      conversationQueryPrefix('get', ['conversations', 'get']),
    ],
    (_key, data) => {
      if (data && typeof data === 'object' && 'conversation' in data && (data as ConversationDetail).conversation) {
        const d = data as ConversationDetail;
        return ids.has(d.conversation.id) || (Array.isArray(d.others) && d.others.some((o) => ids.has(o.id)));
      }
      return true;
    },
  );
  if (!isSameOrgEpoch(org, orgEpoch)) {
    return {
      org,
      orgEpoch,
      action,
      currentUserId,
      snapshots: [],
      statusMeta,
      removedLists,
      modifiedCounts,
      staleAtApply,
      snapshotStates,
      keyEpochs,
      appliedDetailStatuses,
      appliedListStatuses,
    };
  }

  const qc = queryClient as QueryCacheClientOps;
  const statusRank = new Map<string, SnapshotRank>();
  const preApplyDetailRanks = new Map<string, SnapshotRank>();
  const preApplyListRanks = new Map<string, SnapshotRank>();
  for (const [key, data] of snapshots) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    const keyId = JSON.stringify(key);
    const state = qc.getQueryState?.(key);
    const updatedAt = state?.dataUpdatedAt ?? 0;
    snapshotStates.set(keyId, {
      data,
      dataUpdateCount: state?.dataUpdateCount,
      dataUpdatedAt: updatedAt,
    });
    if ('conversation' in data && (data as ConversationDetail).conversation) {
      const detail = data as ConversationDetail;
      const c = detail.conversation;
      if (!ids.has(c.id)) continue;
      const rank: SnapshotRank = { lastSeq: c.lastSeq, updatedAt, isDetail: true };
      preApplyDetailRanks.set(keyId, rank);
      if (isFresherRank(rank, statusRank.get(c.id))) {
        statusRank.set(c.id, rank);
        statusMeta.set(c.id, {
          prevStatus: c.status,
          nextStatus: action === 'resolve' ? 'resolved' : inferReopenStatus(detail),
          statusKnown: true,
          kind: c.kind,
          connectionId: c.channel.connectionId,
          postId: c.postId,
        });
      }
    } else {
      for (const c of collectListRows(data)) {
        if (!ids.has(c.id)) continue;
        const rank: SnapshotRank = { lastSeq: c.lastSeq, updatedAt, isDetail: false };
        if (isFresherRank(rank, preApplyListRanks.get(keyId))) preApplyListRanks.set(keyId, rank);
        if (isFresherRank(rank, statusRank.get(c.id))) {
          statusRank.set(c.id, rank);
          statusMeta.set(c.id, {
            prevStatus: c.status,
            nextStatus: action === 'resolve' ? 'resolved' : 'new',
            statusKnown: action === 'resolve',
            kind: c.kind,
            connectionId: c.channel.connectionId,
            postId: c.postId,
          });
        }
      }
    }
  }

  if (typeof qc.setQueryData !== 'function') {
    return {
      org,
      orgEpoch,
      action,
      currentUserId,
      snapshots,
      statusMeta,
      removedLists,
      modifiedCounts,
      staleAtApply,
      snapshotStates,
      keyEpochs,
      appliedDetailStatuses,
      appliedListStatuses,
    };
  }

  for (const [key, data] of snapshots) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    const input = queryInputOf(key);
    if ('pages' in data || 'conversations' in data) {
      const listStatus = input?.status as ConversationStatus | undefined;
      const keyId = JSON.stringify(key);
      const entryUpdatedAt = qc.getQueryState?.(key)?.dataUpdatedAt ?? 0;
      const removedById = new Map<string, SavedRemovedListRow>();
      const appliedByRow = new Map<string, AppliedStatusMutation>();
      let bestListTargetRank: SnapshotRank | undefined;
      const { nextData, changed } = transformConversationList(data, (rows, pageIndex) => {
        let pageChanged = false;
        const out: ConversationSummary[] = [];
        rows.forEach((row, rowIndex) => {
          if (!ids.has(row.id)) {
            out.push(row);
            return;
          }
          const targetRank = statusRank.get(row.id);
          if (targetRank && isFresherRank(targetRank, bestListTargetRank)) bestListTargetRank = targetRank;
          const info = statusMeta.get(row.id);
          const nextStatus = info?.nextStatus ?? (action === 'resolve' ? 'resolved' : 'new');
          const statusKnown = info?.statusKnown ?? action === 'resolve';
          if (listStatus && (!statusKnown || listStatus !== nextStatus)) {
            removedById.set(row.id, { row, pageIndex, rowIndex, updatedAt: entryUpdatedAt });
            pageChanged = true;
            return;
          }
          if (row.status !== nextStatus) {
            appliedByRow.set(`${pageIndex}:${row.id}`, {
              prevStatus: row.status,
              nextStatus,
            });
            out.push({ ...row, status: nextStatus });
            pageChanged = true;
          } else {
            out.push(row);
          }
        });
        return { rows: out, changed: pageChanged };
      });
      if (changed) {
        if (removedById.size > 0) removedLists.set(keyId, { key, removedById });
        if (appliedByRow.size > 0) appliedListStatuses.set(keyId, appliedByRow);
        keyEpochs.set(keyId, writeOptimisticCacheData(qc, key, nextData, entryUpdatedAt));
        recordStaleApplyStamp(qc, key, preApplyListRanks.get(keyId), bestListTargetRank, staleAtApply);
      }
    } else if ('conversation' in data && (data as ConversationDetail).conversation) {
      const detail = data as ConversationDetail;
      const c = detail.conversation;
      const keyId = JSON.stringify(key);
      const entryUpdatedAt = qc.getQueryState?.(key)?.dataUpdatedAt ?? 0;
      const cInfo = statusMeta.get(c.id);
      const nextStatus = cInfo?.nextStatus ?? (action === 'resolve' ? 'resolved' : inferReopenStatus(detail));
      const convChanged = ids.has(c.id) && c.status !== nextStatus;
      let othersChanged = false;
      const nextOthers = Array.isArray(detail.others)
        ? detail.others.map((o) => {
            if (!ids.has(o.id)) return o;
            const oInfo = statusMeta.get(o.id);
            const oNext = oInfo?.nextStatus ?? (action === 'resolve' ? 'resolved' : o.status);
            if ((oInfo && !oInfo.statusKnown) || o.status === oNext) return o;
            othersChanged = true;
            return { ...o, status: oNext };
          })
        : detail.others;
      if (convChanged || othersChanged) {
        const nextConv = convChanged ? { ...c, status: nextStatus } : c;
        if (convChanged) {
          appliedDetailStatuses.set(keyId, {
            prevStatus: c.status,
            nextStatus,
          });
        }
        keyEpochs.set(
          keyId,
          writeOptimisticCacheData(
            qc,
            key,
            {
              ...detail,
              conversation: nextConv,
              others: othersChanged ? nextOthers : detail.others,
            },
            entryUpdatedAt,
          ),
        );
        recordStaleApplyStamp(qc, key, preApplyDetailRanks.get(keyId), statusRank.get(c.id), staleAtApply);
      }
    } else if ('new' in data && 'pending' in data && 'resolved' in data) {
      const counts = { ...(data as Record<string, number>) };
      let changed = false;
      for (const info of statusMeta.values()) {
        if (info.statusKnown && info.prevStatus === info.nextStatus) continue;
        if (!matchesCountScope(info, input)) continue;
        if ((counts[info.prevStatus] ?? 0) > 0) {
          counts[info.prevStatus] = counts[info.prevStatus]! - 1;
          changed = true;
        }
        if (info.statusKnown) {
          counts[info.nextStatus] = (counts[info.nextStatus] ?? 0) + 1;
          changed = true;
        }
      }
      if (changed) {
        qc.setQueryData(key, counts);
        const stored =
          typeof qc.getQueryData === 'function' ? (qc.getQueryData(key) as Record<string, number> | undefined) : undefined;
        modifiedCounts.set(JSON.stringify(key), stored ?? counts);
      }
    }
  }
  return {
    org,
    orgEpoch,
    action,
    currentUserId,
    snapshots,
    statusMeta,
    removedLists,
    modifiedCounts,
    staleAtApply,
    snapshotStates,
    keyEpochs,
    appliedDetailStatuses,
    appliedListStatuses,
  };
}

function snapshotLiveListRows(
  qc: QueryCacheClientOps,
  listEntries: ReadonlyArray<readonly [QueryKey, unknown]>,
  staleAtApply?: ReadonlyMap<string, StaleApplyStamp>,
  isExternal?: (key: QueryKey) => boolean,
): Map<string, LiveRowEntry> {
  const liveById = new Map<string, LiveRowEntry>();
  for (const [key, data] of listEntries) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    const updatedAt = effectiveUpdatedAt(qc, key, staleAtApply);
    const fromExternal = isExternal ? isExternal(key) : false;
    for (const row of collectListRows(data)) {
      upsertLiveRow(liveById, row, { lastSeq: row.lastSeq, updatedAt, isDetail: false }, fromExternal);
    }
  }
  return liveById;
}

export function rollbackOptimisticConversationStatus(
  result: OptimisticStatusResult | undefined,
  onlyIds?: readonly string[],
): void {
  if (!result || !isSameOrgEpoch(result.org, result.orgEpoch) || result.statusMeta.size === 0) return;
  const revertIds = new Set(onlyIds ?? result.statusMeta.keys());
  if (revertIds.size === 0) return;
  const qc = queryClient as QueryCacheClientOps;
  if (typeof qc.getQueriesData !== 'function' || typeof qc.setQueryData !== 'function') {
    if (!onlyIds) restoreQueryCaches(result.snapshots);
    return;
  }

  const listPrefix = conversationQueryPrefix('list', ['conversations', 'list']);
  const countsPrefix = conversationQueryPrefix('counts', ['conversations', 'counts']);
  const detailPrefix = conversationQueryPrefix('get', ['conversations', 'get']);
  const listEntries = qc.getQueriesData({ queryKey: listPrefix });

  // Merge active list rows and cached detail rows by freshness while tracking whether each snapshot came from a post-apply external write.
  const liveById = snapshotLiveListRows(qc, listEntries, result.staleAtApply, (k) => isExternalPostApplyUpdate(qc, k, result));
  for (const [key, data] of qc.getQueriesData({ queryKey: detailPrefix })) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    if ('conversation' in data && (data as ConversationDetail).conversation) {
      const detail = data as ConversationDetail;
      const c = detail.conversation;
      const keyId = JSON.stringify(key);
      const detailRank: SnapshotRank = {
        lastSeq: c.lastSeq,
        updatedAt: effectiveUpdatedAt(qc, key, result.staleAtApply),
        isDetail: true,
      };
      const detailIsExternal = isExternalPostApplyUpdate(qc, key, result);
      const applied = result.appliedDetailStatuses.get(keyId);
      const info = result.statusMeta.get(c.id);
      const statusKnown = Boolean(info?.statusKnown);
      const keyEpoch = result.keyEpochs.get(keyId);
      const canRevertDetail = applied ? isCacheInAppliedEpoch(qc, key, keyEpoch) : statusKnown && !detailIsExternal;
      const targetPrevStatus = info?.statusKnown ? info.prevStatus : applied?.prevStatus;
      const expectedNextStatus = info?.statusKnown ? info.nextStatus : applied?.nextStatus;
      const detailLive = liveById.get(c.id);
      const externalDetailOverride = Boolean(
        detailLive?.fromExternal &&
          targetPrevStatus !== undefined &&
          detailLive.row.status !== targetPrevStatus &&
          (detailLive.rank.lastSeq > c.lastSeq ||
            (detailLive.rank.lastSeq === c.lastSeq && detailLive.rank.updatedAt >= detailRank.updatedAt)),
      );
      const convMatches = Boolean(
        revertIds.has(c.id) &&
          canRevertDetail &&
          !externalDetailOverride &&
          targetPrevStatus !== undefined &&
          expectedNextStatus !== undefined &&
          c.status === expectedNextStatus &&
          targetPrevStatus !== expectedNextStatus,
      );
      let othersChanged = false;
      const nextOthers = Array.isArray(detail.others)
        ? detail.others.map((o) => {
            if (!revertIds.has(o.id)) return o;
            const oInfo = result.statusMeta.get(o.id);
            if (!oInfo || !oInfo.statusKnown || o.status !== oInfo.nextStatus || oInfo.prevStatus === oInfo.nextStatus) return o;
            othersChanged = true;
            return { ...o, status: oInfo.prevStatus };
          })
        : detail.others;
      const nextConv = convMatches && targetPrevStatus ? { ...c, status: targetPrevStatus } : c;
      if (!externalDetailOverride) {
        upsertLiveRow(liveById, nextConv, detailRank, detailIsExternal && !convMatches);
      }
      if (convMatches || othersChanged) {
        writeOptimisticCacheData(
          qc,
          key,
          { ...detail, conversation: nextConv, others: othersChanged ? nextOthers : detail.others },
          detailRank.updatedAt,
        );
      }
    }
  }

  for (const [key, data] of listEntries) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    const keyId = JSON.stringify(key);
    const entryUpdatedAt = effectiveUpdatedAt(qc, key, result.staleAtApply);
    const input = queryInputOf(key);
    const listStatus = input?.status as ConversationStatus | undefined;
    const assigneeFilter = input?.assignee as 'me' | 'none' | undefined;
    const intentFilter = input?.intent;
    const savedList = result.removedLists.get(keyId);
    const appliedList = result.appliedListStatuses.get(keyId);
    const keyEpoch = result.keyEpochs.get(keyId);
    const listInEpoch = keyEpoch === undefined ? true : isCacheInAppliedEpoch(qc, key, keyEpoch);
    const { nextData, changed } = transformConversationList(data, (rows, pageIndex, pageCount) => {
      let pageChanged = false;
      const seenIds = new Set<string>();
      const out = rows.map((row) => {
        seenIds.add(row.id);
        if (!revertIds.has(row.id)) return row;
        const applied = appliedList?.get(`${pageIndex}:${row.id}`);
        const info = result.statusMeta.get(row.id);
        const statusKnown = Boolean(info?.statusKnown);
        const canRevertRow = applied ? listInEpoch : statusKnown;
        const targetPrevStatus = info?.statusKnown ? info.prevStatus : applied?.prevStatus;
        const expectedNextStatus = info?.statusKnown ? info.nextStatus : applied?.nextStatus;
        const rowLive = liveById.get(row.id);
        const externalStatusOverrides = Boolean(
          rowLive?.fromExternal &&
            targetPrevStatus !== undefined &&
            rowLive.row.status !== targetPrevStatus &&
            (rowLive.rank.lastSeq > row.lastSeq ||
              (rowLive.rank.lastSeq === row.lastSeq && rowLive.rank.updatedAt >= entryUpdatedAt)),
        );
        if (
          !canRevertRow ||
          externalStatusOverrides ||
          targetPrevStatus === undefined ||
          expectedNextStatus === undefined ||
          row.status !== expectedNextStatus ||
          targetPrevStatus === expectedNextStatus
        ) {
          return row;
        }
        pageChanged = true;
        return { ...row, status: targetPrevStatus };
      });
      if (savedList && listInEpoch) {
        const toInsert = [...savedList.removedById.entries()]
          .filter(([cid, saved]) => {
            if (!revertIds.has(cid) || seenIds.has(cid)) return false;
            const info = result.statusMeta.get(cid);
            if (!info || listStatus !== info.prevStatus) return false;
            const liveEntry = resolveFresherLive(liveById, cid, saved);
            const live = liveEntry?.row;
            // Skip re-inserting stale removed rows if another cache moved to an unrelated status or a fresh server update settled reopen.
            if (liveEntry) {
              if (info.statusKnown && result.action === 'resolve') {
                if (liveEntry.row.status !== info.prevStatus && liveEntry.row.status !== info.nextStatus) return false;
              } else if (
                (liveEntry.fromExternal && liveEntry.row.status !== info.prevStatus) ||
                (!liveEntry.fromExternal && liveEntry.row.status !== info.prevStatus && liveEntry.row.status !== info.nextStatus)
              ) {
                return false;
              }
            }
            if (live && !matchesIntentFilter(live.intent, intentFilter)) return false;
            const targetAssignee = live ? live.assigneeUserId : saved.row.assigneeUserId;
            if (assigneeFilter === 'none' && targetAssignee !== null) return false;
            if (
              assigneeFilter === 'me' &&
              (result.currentUserId
                ? targetAssignee !== result.currentUserId
                : targetAssignee === null || (live !== undefined && live.assigneeUserId !== saved.row.assigneeUserId))
            ) {
              return false;
            }
            return saved.pageIndex === pageIndex || (pageIndex === 0 && saved.pageIndex >= pageCount);
          })
          .sort((a, b) => a[1].rowIndex - b[1].rowIndex);
        for (const [cid, saved] of toInsert) {
          const info = result.statusMeta.get(cid)!;
          const live = resolveFresherLive(liveById, cid, saved)?.row;
          const restored: ConversationSummary = live
            ? { ...saved.row, ...live, status: info.prevStatus }
            : { ...saved.row, status: info.prevStatus };
          out.splice(Math.min(saved.rowIndex, out.length), 0, restored);
          pageChanged = true;
        }
      }
      return { rows: out, changed: pageChanged };
    });
    if (changed) writeOptimisticCacheData(qc, key, nextData, entryUpdatedAt);
  }

  for (const [key, data] of qc.getQueriesData({ queryKey: countsPrefix })) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    if (!('new' in data && 'pending' in data && 'resolved' in data)) continue;
    const keyId = JSON.stringify(key);
    const written = result.modifiedCounts.get(keyId);
    if (!written) continue;
    if (data !== written) {
      void qc.invalidateQueries?.({ queryKey: key, exact: true });
      continue;
    }
    const input = queryInputOf(key);
    const counts = { ...(data as Record<string, number>) };
    let changed = false;
    for (const cid of revertIds) {
      const info = result.statusMeta.get(cid);
      if (!info || (info.statusKnown && info.prevStatus === info.nextStatus)) continue;
      if (!matchesCountScope(info, input)) continue;
      const liveEntry = liveById.get(cid);
      if (liveEntry) {
        if (info.statusKnown && result.action === 'resolve') {
          if (liveEntry.row.status !== info.nextStatus && liveEntry.row.status !== info.prevStatus) continue;
        } else if (
          (liveEntry.fromExternal && liveEntry.row.status !== info.prevStatus) ||
          (!liveEntry.fromExternal && liveEntry.row.status !== info.nextStatus && liveEntry.row.status !== info.prevStatus)
        ) {
          continue;
        }
      }
      counts[info.prevStatus] = (counts[info.prevStatus] ?? 0) + 1;
      changed = true;
      if (info.statusKnown && (counts[info.nextStatus] ?? 0) > 0) {
        counts[info.nextStatus] = counts[info.nextStatus]! - 1;
      }
    }
    if (changed) {
      qc.setQueryData(key, counts);
      const stored =
        typeof qc.getQueryData === 'function' ? (qc.getQueryData(key) as Record<string, number> | undefined) : undefined;
      result.modifiedCounts.set(keyId, stored ?? counts);
    }
  }
  if (!onlyIds) refetchCancelledSnapshots(result.snapshots);
}

export interface OptimisticAssigneeResult {
  org: string | null;
  orgEpoch: number;
  snapshots: QueryCacheSnapshot;
  targetAssignee: string | null;
  assigneeMeta: Map<string, { prevAssignee: string | null }>;
  removedLists: Map<string, { key: QueryKey; removedById: Map<string, SavedRemovedListRow> }>;
  staleAtApply: Map<string, StaleApplyStamp>;
}

export async function applyOptimisticConversationAssignee(
  conversationIds: readonly string[],
  assigneeUserId: string | null,
  currentUserId: string | null,
): Promise<OptimisticAssigneeResult> {
  const org = activeOrg();
  const orgEpoch = activeOrgEpoch();
  const ids = new Set(conversationIds);
  const assigneeMeta: OptimisticAssigneeResult['assigneeMeta'] = new Map();
  const removedLists: OptimisticAssigneeResult['removedLists'] = new Map();
  const staleAtApply: OptimisticAssigneeResult['staleAtApply'] = new Map();
  if (ids.size === 0) return { org, orgEpoch, snapshots: [], targetAssignee: assigneeUserId, assigneeMeta, removedLists, staleAtApply };
  const snapshots = await snapshotQueryCaches(
    [
      conversationQueryPrefix('list', ['conversations', 'list']),
      conversationQueryPrefix('get', ['conversations', 'get']),
    ],
    (_key, data) => {
      if (data && typeof data === 'object' && 'conversation' in data && (data as ConversationDetail).conversation) {
        return ids.has((data as ConversationDetail).conversation.id);
      }
      return true;
    },
  );
  if (!isSameOrgEpoch(org, orgEpoch)) return { org, orgEpoch, snapshots: [], targetAssignee: assigneeUserId, assigneeMeta, removedLists, staleAtApply };

  const qc = queryClient as QueryCacheClientOps;
  const assigneeRank = new Map<string, SnapshotRank>();
  const preApplyDetailRanks = new Map<string, SnapshotRank>();
  const preApplyListRanks = new Map<string, SnapshotRank>();
  for (const [key, data] of snapshots) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    const keyId = JSON.stringify(key);
    const updatedAt = qc.getQueryState?.(key)?.dataUpdatedAt ?? 0;
    if ('conversation' in data && (data as ConversationDetail).conversation) {
      const c = (data as ConversationDetail).conversation;
      if (!ids.has(c.id)) continue;
      const rank: SnapshotRank = { lastSeq: c.lastSeq, updatedAt, isDetail: true };
      preApplyDetailRanks.set(keyId, rank);
      if (isFresherRank(rank, assigneeRank.get(c.id))) {
        assigneeRank.set(c.id, rank);
        assigneeMeta.set(c.id, { prevAssignee: c.assigneeUserId });
      }
    } else {
      for (const c of collectListRows(data)) {
        if (!ids.has(c.id)) continue;
        const rank: SnapshotRank = { lastSeq: c.lastSeq, updatedAt, isDetail: false };
        if (isFresherRank(rank, preApplyListRanks.get(keyId))) preApplyListRanks.set(keyId, rank);
        if (isFresherRank(rank, assigneeRank.get(c.id))) {
          assigneeRank.set(c.id, rank);
          assigneeMeta.set(c.id, { prevAssignee: c.assigneeUserId });
        }
      }
    }
  }

  if (typeof qc.setQueryData !== 'function') {
    return { org, orgEpoch, snapshots, targetAssignee: assigneeUserId, assigneeMeta, removedLists, staleAtApply };
  }

  for (const [key, data] of snapshots) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    const input = queryInputOf(key);
    if ('pages' in data || 'conversations' in data) {
      const assigneeFilter = input?.assignee as 'me' | 'none' | undefined;
      const keyId = JSON.stringify(key);
      const entryUpdatedAt = qc.getQueryState?.(key)?.dataUpdatedAt ?? 0;
      const removedById = new Map<string, SavedRemovedListRow>();
      let bestListTargetRank: SnapshotRank | undefined;
      const { nextData, changed } = transformConversationList(data, (rows, pageIndex) => {
        let pageChanged = false;
        const out: ConversationSummary[] = [];
        rows.forEach((row, rowIndex) => {
          if (!ids.has(row.id)) {
            out.push(row);
            return;
          }
          const targetRank = assigneeRank.get(row.id);
          if (targetRank && isFresherRank(targetRank, bestListTargetRank)) bestListTargetRank = targetRank;
          const outsideMeFilter =
            assigneeFilter === 'me' &&
            (currentUserId ? assigneeUserId !== currentUserId : assigneeUserId === null || assigneeUserId !== row.assigneeUserId);
          if ((assigneeFilter === 'none' && assigneeUserId !== null) || outsideMeFilter) {
            removedById.set(row.id, { row, pageIndex, rowIndex, updatedAt: entryUpdatedAt });
            pageChanged = true;
            return;
          }
          if (row.assigneeUserId !== assigneeUserId) {
            out.push({ ...row, assigneeUserId });
            pageChanged = true;
          } else {
            out.push(row);
          }
        });
        return { rows: out, changed: pageChanged };
      });
      if (changed) {
        if (removedById.size > 0) removedLists.set(keyId, { key, removedById });
        writeOptimisticCacheData(qc, key, nextData, entryUpdatedAt);
        recordStaleApplyStamp(qc, key, preApplyListRanks.get(keyId), bestListTargetRank, staleAtApply);
      }
    } else if ('conversation' in data && (data as ConversationDetail).conversation) {
      const detail = data as ConversationDetail;
      const entryUpdatedAt = qc.getQueryState?.(key)?.dataUpdatedAt ?? 0;
      if (ids.has(detail.conversation.id) && detail.conversation.assigneeUserId !== assigneeUserId) {
        writeOptimisticCacheData(
          qc,
          key,
          { ...detail, conversation: { ...detail.conversation, assigneeUserId } },
          entryUpdatedAt,
        );
        recordStaleApplyStamp(qc, key, preApplyDetailRanks.get(JSON.stringify(key)), assigneeRank.get(detail.conversation.id), staleAtApply);
      }
    }
  }
  return { org, orgEpoch, snapshots, targetAssignee: assigneeUserId, assigneeMeta, removedLists, staleAtApply };
}

export function rollbackOptimisticConversationAssignee(
  result: OptimisticAssigneeResult | undefined,
  onlyIds?: readonly string[],
): void {
  if (!result || !isSameOrgEpoch(result.org, result.orgEpoch) || result.assigneeMeta.size === 0) return;
  const revertIds = new Set(onlyIds ?? result.assigneeMeta.keys());
  if (revertIds.size === 0) return;
  const qc = queryClient as QueryCacheClientOps;
  if (typeof qc.getQueriesData !== 'function' || typeof qc.setQueryData !== 'function') {
    if (!onlyIds) restoreQueryCaches(result.snapshots);
    return;
  }

  const listPrefix = conversationQueryPrefix('list', ['conversations', 'list']);
  const detailPrefix = conversationQueryPrefix('get', ['conversations', 'get']);
  const listEntries = qc.getQueriesData({ queryKey: listPrefix });

  const liveById = snapshotLiveListRows(qc, listEntries, result.staleAtApply);
  for (const [key, data] of qc.getQueriesData({ queryKey: detailPrefix })) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    if ('conversation' in data && (data as ConversationDetail).conversation) {
      const detail = data as ConversationDetail;
      const c = detail.conversation;
      const detailRank: SnapshotRank = {
        lastSeq: c.lastSeq,
        updatedAt: effectiveUpdatedAt(qc, key, result.staleAtApply),
        isDetail: true,
      };
      const meta = result.assigneeMeta.get(c.id);
      const shouldRevert = Boolean(
        revertIds.has(c.id) && meta && c.assigneeUserId === result.targetAssignee && meta.prevAssignee !== result.targetAssignee,
      );
      const nextConv = shouldRevert && meta ? { ...c, assigneeUserId: meta.prevAssignee } : c;
      upsertLiveRow(liveById, nextConv, detailRank);
      if (shouldRevert) {
        writeOptimisticCacheData(qc, key, { ...detail, conversation: nextConv }, detailRank.updatedAt);
      }
    }
  }

  for (const [key, data] of listEntries) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    const entryUpdatedAt = effectiveUpdatedAt(qc, key, result.staleAtApply);
    const input = queryInputOf(key);
    const listStatus = input?.status as ConversationStatus | undefined;
    const intentFilter = input?.intent;
    const savedList = result.removedLists.get(JSON.stringify(key));
    const { nextData, changed } = transformConversationList(data, (rows, pageIndex, pageCount) => {
      let pageChanged = false;
      const seenIds = new Set<string>();
      const out = rows.map((row) => {
        seenIds.add(row.id);
        if (!revertIds.has(row.id)) return row;
        const meta = result.assigneeMeta.get(row.id);
        if (!meta || row.assigneeUserId !== result.targetAssignee || meta.prevAssignee === result.targetAssignee) return row;
        pageChanged = true;
        return { ...row, assigneeUserId: meta.prevAssignee };
      });
      if (savedList) {
        const toInsert = [...savedList.removedById.entries()]
          .filter(([cid, saved]) => {
            if (!revertIds.has(cid) || seenIds.has(cid)) return false;
            const live = resolveFresherLive(liveById, cid, saved)?.row;
            // If conversation status or intent concurrently moved away from this view, or assignee changed again, skip re-insertion.
            if (live && listStatus && live.status !== listStatus) return false;
            if (live && !matchesIntentFilter(live.intent, intentFilter)) return false;
            if (live && live.assigneeUserId !== result.targetAssignee && live.assigneeUserId !== result.assigneeMeta.get(cid)?.prevAssignee) {
              return false;
            }
            return saved.pageIndex === pageIndex || (pageIndex === 0 && saved.pageIndex >= pageCount);
          })
          .sort((a, b) => a[1].rowIndex - b[1].rowIndex);
        for (const [cid, saved] of toInsert) {
          const meta = result.assigneeMeta.get(cid)!;
          const live = resolveFresherLive(liveById, cid, saved)?.row;
          const restored: ConversationSummary = live
            ? { ...saved.row, ...live, assigneeUserId: meta.prevAssignee }
            : { ...saved.row, assigneeUserId: meta.prevAssignee };
          out.splice(Math.min(saved.rowIndex, out.length), 0, restored);
          pageChanged = true;
        }
      }
      return { rows: out, changed: pageChanged };
    });
    if (changed) writeOptimisticCacheData(qc, key, nextData, entryUpdatedAt);
  }
  if (!onlyIds) refetchCancelledSnapshots(result.snapshots);
}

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
    orgSlug: org.data?.slug ?? null,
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
    const parents = [content, content?.parentElement ?? null, content?.parentElement?.parentElement ?? null].filter(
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
      const parents = [content, content?.parentElement ?? null, content?.parentElement?.parentElement ?? null];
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

// Keeps already-loaded thread and contact panes visibly rendered while the Settings drawer is open or revalidating in the background (#13420).
// Masks cached data behind a skeleton only during a deferred initial mount verification (cold ?settings=true return) or when retrying after an error.
export function shouldMaskLoadedPane({
  initialVerifyPending,
  verifyingAccess,
  error,
}: {
  initialVerifyPending: boolean;
  verifyingAccess: boolean;
  error: unknown;
}): { showVerifyMask: boolean; hideContent: boolean } {
  const hasError = Boolean(error);
  const showVerifyMask = initialVerifyPending || (verifyingAccess && hasError);
  return {
    showVerifyMask,
    hideContent: showVerifyMask || hasError,
  };
}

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

  const startingVerify = prevPaused !== paused && prevPaused && !paused && active;
  return { verifying: verifying || startingVerify, offline };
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

export function conversationDetailQueryOptions(conversationId: string, streamLive = true) {
  const base = orpc.conversations.get.queryOptions({ input: { conversationId } });
  return {
    ...base,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const qc = queryClient as { getQueryData?: (key: readonly unknown[]) => ConversationDetail | undefined };
      const fetchDetail = (input: { conversationId: string; afterSeq?: number }, s?: AbortSignal) => {
        const fn = (
          client as {
            conversations?: {
              get?: (arg: { conversationId: string; afterSeq?: number }, opts?: { signal?: AbortSignal }) => Promise<ConversationDetail>;
            };
          }
        ).conversations?.get;
        if (typeof fn === 'function') return fn(input, s ? { signal: s } : undefined);
        return (base.queryFn as unknown as (ctx: { signal: AbortSignal }) => Promise<ConversationDetail>)({ signal: s ?? signal });
      };
      return fetchConversationDetailIncremental(conversationId, {
        getCached: () => (typeof qc.getQueryData === 'function' ? qc.getQueryData(base.queryKey) : undefined),
        fetchDetail,
        streamLive,
        signal,
      });
    },
  };
}

const CONVERSATION_AVATAR_CACHE_SOFT_MAX = 500;
const CONVERSATION_AVATAR_CACHE_HARD_MAX = 2_000;
const conversationAvatarCache = new Map<string, string>();

function conversationAvatarCacheKey(orgKey: string, c: ConversationSummary): string | null {
  const id = c.contact.identityId;
  const ver = c.contact.avatarVersion;
  if (!id || !ver) return null;
  // Scope by active org (or connectionId fallback, which is unique per org) + version so org switches and avatar updates never collide.
  return `${orgKey || c.channel.connectionId}:${id}:${ver}`;
}

function cacheConversationAvatar(key: string, dataUrl: string, activeKeys: ReadonlySet<string>): void {
  if (conversationAvatarCache.has(key)) {
    conversationAvatarCache.delete(key);
    conversationAvatarCache.set(key, dataUrl);
    return;
  }
  const targetMax = Math.min(CONVERSATION_AVATAR_CACHE_HARD_MAX, Math.max(CONVERSATION_AVATAR_CACHE_SOFT_MAX, activeKeys.size));
  if (conversationAvatarCache.size >= targetMax) {
    // Evict only inactive entries first so loaded rows never thrash or flicker back to initials.
    for (const candidate of conversationAvatarCache.keys()) {
      if (!activeKeys.has(candidate)) {
        conversationAvatarCache.delete(candidate);
        if (conversationAvatarCache.size < targetMax) break;
      }
    }
  }
  if (conversationAvatarCache.size >= CONVERSATION_AVATAR_CACHE_HARD_MAX) return;
  conversationAvatarCache.set(key, dataUrl);
}

// Hydrates Inbox list avatars once per `(org, identityId, avatarVersion)` via `conversations.avatars`,
// keeping `conversations.list` payloads tiny across 6s polls (#11991).
function useConversationListAvatars(items: readonly ConversationSummary[], enabled: boolean): ConversationSummary[] {
  const orgKey = activeOrg() ?? '';
  const [cacheVersion, setCacheVersion] = useState(0);
  const { missingIds, missingKeyById, activeKeys, batchKey } = useMemo(() => {
    void cacheVersion;
    const active = new Set<string>();
    const keyById = new Map<string, string>();
    const ids: string[] = [];
    for (const c of items) {
      const cacheKey = conversationAvatarCacheKey(orgKey, c);
      if (cacheKey) active.add(cacheKey);
    }
    let cachedActiveCount = 0;
    for (const key of active) {
      if (conversationAvatarCache.has(key)) cachedActiveCount += 1;
    }
    const remainingBudget = Math.max(0, CONVERSATION_AVATAR_CACHE_HARD_MAX - cachedActiveCount);
    const maxFetch = Math.min(CONVERSATION_AVATARS_BATCH_MAX, remainingBudget);
    for (const c of items) {
      if (ids.length >= maxFetch) break;
      if (c.contact.avatarDataUrl) continue;
      const id = c.contact.identityId;
      const cacheKey = conversationAvatarCacheKey(orgKey, c);
      if (!id || !cacheKey || conversationAvatarCache.has(cacheKey) || keyById.has(id)) continue;
      keyById.set(id, cacheKey);
      ids.push(id);
    }
    ids.sort();
    return {
      missingIds: ids,
      missingKeyById: keyById,
      activeKeys: active,
      batchKey: ids.map((id) => keyById.get(id) ?? id).join('|'),
    };
  }, [items, orgKey, cacheVersion]);

  const canFetch = enabled && missingIds.length > 0 && typeof client.conversations?.avatars === 'function';
  const fetched = useQuery({
    queryKey: ['conversation-list-avatars', orgKey, batchKey],
    queryFn: () => client.conversations.avatars({ identityIds: missingIds }),
    enabled: canFetch,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 2,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  useEffect(() => {
    const avatars = fetched.data?.avatars;
    if (!avatars) return;
    let added = false;
    for (const [id, cacheKey] of missingKeyById) {
      const dataUrl = avatars[id] ?? '';
      if (!conversationAvatarCache.has(cacheKey)) added = true;
      cacheConversationAvatar(cacheKey, dataUrl, activeKeys);
    }
    if (added) setCacheVersion((v) => v + 1);
  }, [fetched.data, missingKeyById, activeKeys]);

  return useMemo(() => {
    void cacheVersion;
    const fresh = fetched.data?.avatars;
    let changed = false;
    const next = items.map((c) => {
      if (c.contact.avatarDataUrl) return c;
      const id = c.contact.identityId;
      const cacheKey = conversationAvatarCacheKey(orgKey, c);
      if (!id || !cacheKey) return c;
      const dataUrl = (conversationAvatarCache.get(cacheKey) || fresh?.[id]) ?? null;
      if (!dataUrl) return c;
      changed = true;
      return { ...c, contact: { ...c.contact, avatarDataUrl: dataUrl } };
    });
    return changed ? next : (items as ConversationSummary[]);
  }, [items, orgKey, fetched.data, cacheVersion]);
}

// The threads of a list as pages (#2339): the first page and every older page asked for with "load older", refreshed on
// `conversation` stream hints while the SSE stream is live and falling back to POLL_MS only while disconnected and the
// tab is visible (#8202). A page starts after the last thread of the one before it (last message time and id), so a
// thread that moves up between two reads can land on two pages: it is shown once (mergeConversationPages).
export function useConversationPages(input: ListInput, { enabled = true, paused = false }: { enabled?: boolean; paused?: boolean } = {}) {
  const listOptions = orpc.conversations.list.infiniteOptions({
    input: (cursor: { at: string | null; id: string } | undefined) => ({ ...input, ...(cursor ? { before: cursor } : {}) }),
    initialPageParam: undefined as { at: string | null; id: string } | undefined,
    getNextPageParam: nextConversationCursor,
  });
  const listKeyId = JSON.stringify(listOptions.queryKey);
  const searching = typeof input.q === 'string' && input.q.trim() !== '';
  const streamLive = useStreamLive();
  const [denied, setDenied] = useState<{ id: string; error: Error } | null>(null);
  const currentDenied = denied?.id === listKeyId ? denied.error : null;
  const active = enabled && !paused && !currentDenied;
  const refetchPagesRef = useRef<(() => Promise<unknown>) | null>(null);
  const pageVisible = useDocumentVisible(() => {
    if (active && !streamLive && !searching) void refetchPagesRef.current?.();
  });
  const pages = useInfiniteQuery({
    ...listOptions,
    enabled: active,
    // Do not poll while `q` is set, while the tab is hidden, or while the SSE stream is live (#8202).
    refetchInterval: conversationPollInterval({ active, streamLive, pageVisible, searching, intervalMs: POLL_MS }),
    refetchOnWindowFocus: active,
    refetchOnReconnect: active,
  });
  refetchPagesRef.current = () => pages.refetch({ cancelRefetch: false });
  const listHasComposing = Boolean(pages.data?.pages.some((p) => p.conversations.some((c) => c.composing.length > 0)));
  useEffect(() => {
    if (!active || !streamLive || !pageVisible || searching || !listHasComposing) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      timer = setTimeout(() => {
        void refetchPagesRef.current?.().finally(() => {
          if (!cancelled) arm();
        });
      }, COMPOSING_EXPIRY_REFRESH_MS);
    };
    arm();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [active, streamLive, pageVisible, searching, listHasComposing]);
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
  const hydratedItems = useConversationListAvatars(mergedItems, active && !accessDenied);
  const items = accessDenied ? EMPTY_CONVERSATION_PAGES : hydratedItems;
  const pageCount = accessDenied ? 0 : (pages.data?.pages.length ?? 0);
  // A search that read all of its window may have missed an older message (#8202): the first page says so.
  const searchPartial = !accessDenied && pages.data?.pages[0]?.searchPartial === true;
  const hasData = !accessDenied && enabled && pages.data !== undefined;
  return {
    items,
    searchPartial,
    pageCount,
    hasData,
    loaded: hasData && !verifying,
    isPending: !accessDenied && (!enabled || (pages.data === undefined && pages.isPending)),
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
  const rawItems = useMemo(() => reads.flatMap((r) => r.data?.conversations ?? []), [reads]);
  const items = useConversationListAvatars(rawItems, enabled);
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

export function useSocialConversationPrefetch({
  items,
  openId,
  listReady,
  pageVisible,
  active = true,
  resetKey,
}: {
  items: readonly ConversationSummary[];
  openId: string | null;
  listReady: boolean;
  pageVisible: boolean;
  active?: boolean;
  resetKey: string;
}) {
  const currentOrgSlug = activeOrg();
  const currentOrgEpoch = activeOrgEpoch();
  const openIdRef = useRef<string | null>(openId);
  openIdRef.current = openId;
  const activeRef = useRef<boolean>(active);
  activeRef.current = active;
  const pendingIntentRef = useRef<{ id: string; org: string | null; epoch: number } | null>(null);
  const [activeSettledState, setActiveSettledState] = useState<{
    id: string;
    org: string | null;
    epoch: number;
  } | null>(null);
  const schedulerRef = useRef<HoverPrefetchScheduler | null>(null);

  const onDetailSettled = useCallback((id: string) => {
    const org = activeOrg();
    const epoch = activeOrgEpoch();
    setActiveSettledState((prev) =>
      prev && prev.id === id && prev.org === org && prev.epoch === epoch ? prev : { id, org, epoch },
    );
  }, []);

  const prefetchConversation = useCallback(
    (conversationId: string, expectedOrg: string | null, expectedEpoch: number) => {
      if (!expectedOrg || !isSameOrgEpoch(expectedOrg, expectedEpoch)) return Promise.resolve();
      return prefetchSocialConversation(
        {
          queryClient,
          orgSlug: expectedOrg,
          getCurrentOrg: () => (activeOrgEpoch() === expectedEpoch ? activeOrg() : null),
          getQueryOptions: (id) => orpc.conversations.get.queryOptions({ input: { conversationId: id } }),
          getEpoch: activeOrgEpoch,
        },
        conversationId,
      );
    },
    [],
  );

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((conversationId) => {
      const pending = pendingIntentRef.current;
      pendingIntentRef.current = null;
      if (!activeRef.current || conversationId === openIdRef.current) return;
      if (!pending || pending.id !== conversationId) return;
      void prefetchConversation(conversationId, pending.org, pending.epoch);
    });
    schedulerRef.current = scheduler;
    return () => {
      pendingIntentRef.current = null;
      scheduler.dispose();
      if (schedulerRef.current === scheduler) {
        schedulerRef.current = null;
      }
    };
  }, [prefetchConversation]);

  const schedulePrefetch = useCallback((conversationId: string) => {
    if (!activeRef.current || conversationId === openIdRef.current) return;
    pendingIntentRef.current = {
      id: conversationId,
      org: activeOrg(),
      epoch: activeOrgEpoch(),
    };
    schedulerRef.current?.schedule(conversationId);
  }, []);

  const cancelPrefetch = useCallback((conversationId?: string) => {
    if (conversationId === undefined || pendingIntentRef.current?.id === conversationId) {
      pendingIntentRef.current = null;
    }
    schedulerRef.current?.cancel(conversationId);
  }, []);

  useEffect(() => {
    pendingIntentRef.current = null;
    schedulerRef.current?.cancel();
  }, [openId, active, resetKey, currentOrgSlug, currentOrgEpoch]);

  const idleWarmIds = useMemo(
    () => selectIdleWarmConversationIds(items, openId),
    [items, openId],
  );
  const idleWarmKey = idleWarmIds.join(',');
  const idleWarmIdsRef = useRef(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;
  const activeSettled =
    openId !== null &&
    activeSettledState !== null &&
    activeSettledState.id === openId &&
    activeSettledState.org === currentOrgSlug &&
    activeSettledState.epoch === currentOrgEpoch;

  useEffect(() => {
    if (!active || !listReady || !activeSettled || !openId || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = currentOrgSlug;
    const originEpoch = currentOrgEpoch;
    if (!originSlug || !isSameOrgEpoch(originSlug, originEpoch)) return;

    type IdleCallbackWindow = Omit<Window, 'requestIdleCallback' | 'cancelIdleCallback'> & {
      requestIdleCallback?: ((callback: () => void, options?: { timeout: number }) => number) | undefined;
      cancelIdleCallback?: ((handle: number) => void) | undefined;
    };

    let cancelled = false;
    let idleHandle: number | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const idleWin = window as IdleCallbackWindow;

    const runIdleWarm = async () => {
      for (const targetId of targets) {
        if (cancelled || !activeRef.current) return;
        if (targetId === openIdRef.current) continue;
        if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
        if (!isSameOrgEpoch(originSlug, originEpoch)) return;
        await prefetchConversation(targetId, originSlug, originEpoch);
      }
    };

    if (typeof idleWin.requestIdleCallback === 'function') {
      idleHandle = idleWin.requestIdleCallback(
        () => {
          idleHandle = null;
          void runIdleWarm();
        },
        { timeout: SOCIAL_IDLE_WARM_TIMEOUT_MS },
      );
    } else {
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        void runIdleWarm();
      }, SOCIAL_IDLE_WARM_FALLBACK_MS);
    }

    return () => {
      cancelled = true;
      if (idleHandle !== null && typeof idleWin.cancelIdleCallback === 'function') {
        idleWin.cancelIdleCallback(idleHandle);
      }
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
    };
  }, [active, listReady, activeSettled, openId, pageVisible, resetKey, currentOrgSlug, currentOrgEpoch, idleWarmKey, prefetchConversation]);

  return { schedulePrefetch, cancelPrefetch, onDetailSettled };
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
  const streamLive = useStreamLive();
  const refetchCountsRef = useRef<(() => Promise<unknown>) | null>(null);
  const pageVisible = useDocumentVisible(() => {
    if (!streamLive) void refetchCountsRef.current?.();
  });
  const list = useConversationPages({ status, kind, limit: INBOX_PAGE_SIZE, ...narrowed, ...postFilter });
  const counts = useQuery({
    ...orpc.conversations.counts.queryOptions({ input: { kind, ...narrowed, ...postFilter } }),
    refetchInterval: conversationPollInterval({ active: true, streamLive, pageVisible, intervalMs: POLL_MS }),
  });
  refetchCountsRef.current = () => counts.refetch({ cancelRefetch: false });
  const items = list.items;
  const hotLeads = useHotLeads(items, list.loaded);
  // The thread shown: the one chosen while it is still in the list or was opened from it, else the first.
  const openId = selected ?? items[0]?.id ?? null;
  const listRef = useRef<HTMLElement>(null);
  const threadSectionRef = useRef<HTMLElement>(null);
  const requestStatusTabFocus = usePendingStatusTabFocus(listRef, status, true);
  const socialPrefetch = useSocialConversationPrefetch({
    items,
    openId,
    listReady: list.loaded,
    pageVisible,
    resetKey: `${status}|${channel}`,
  });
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
            <ConversationListItem
              key={c.id}
              conversation={c}
              open={c.id === openId}
              onOpen={() => setSelected(c.id)}
              onPrefetchIntent={() => socialPrefetch.schedulePrefetch(c.id)}
              onCancelPrefetchIntent={() => socialPrefetch.cancelPrefetch(c.id)}
              hotLead={hotLeads.get(c.id) ?? null}
            />
          ))}
        </ul>
        <LoadOlderConversations hasMore={list.hasMore} loading={list.loadingMore} failed={list.loadFailed} onLoad={list.loadMore} />
      </section>
      <section ref={threadSectionRef} aria-label={t('threadLabel')} className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border/70 bg-card">
        {openId ? <ConversationThread key={openId} conversationId={openId} onGone={handleGone} onErased={handleErased} onOpenConversation={(id) => setSelected(id)} onDetailSettled={socialPrefetch.onDetailSettled} showErase /> : <Empty title={t('pick')} />}
      </section>
    </div>
  );
}

// Show the character counter only once the author reaches 80% of the channel limit (#8796).
export function shouldShowReplyCount(length: number, max: number): boolean {
  return max > 0 && length >= Math.floor(max * 0.8);
}

function localDayKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatCompactTimestamp(iso: string | null, f: ReturnType<typeof useFormat>): string {
  if (!iso) return '';
  const today = localDayKey(new Date().toISOString());
  return localDayKey(iso) === today ? f.time(iso) : f.date(iso);
}

function formatDayDivider(iso: string, f: ReturnType<typeof useFormat>, todayLabel: string, yesterdayLabel: string): string {
  const key = localDayKey(iso);
  if (!key) return '';
  const now = new Date();
  const today = localDayKey(now.toISOString());
  if (key === today) return todayLabel;
  const yesterdayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (key === localDayKey(yesterdayDate.toISOString())) return yesterdayLabel;
  return f.date(iso);
}

type TimelineItem =
  | { kind: 'message'; at: string; order: number; message: ConversationMessage }
  | { kind: 'note'; at: string; order: number; note: ConversationDetail['notes'][number] };

function mergeTimelineItems(messages: readonly ConversationMessage[], notes: ConversationDetail['notes']): TimelineItem[] {
  const combined: TimelineItem[] = [
    ...messages.map((message, i) => ({ kind: 'message' as const, at: message.sentAt, order: i, message })),
    ...notes.map((note, i) => ({ kind: 'note' as const, at: note.createdAt, order: messages.length + i, note })),
  ];
  const ts = (iso: string): number => {
    const parsed = Date.parse(iso);
    return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
  };
  return combined.sort((a, b) => {
    const diff = ts(a.at) - ts(b.at);
    return diff !== 0 ? diff : a.order - b.order;
  });
}

/** Deterministic overdue-reply check for Inbox visual highlighting (#12124, Wave D4; works 100% with AI off). */
export function isConversationOverdue(
  c: Pick<ConversationSummary, 'status' | 'lastInboundAt'>,
  overdueReplyMinutes: number | null,
  nowMs: number = Date.now(),
): boolean {
  if (overdueReplyMinutes === null || c.status !== 'new' || !c.lastInboundAt) return false;
  const inboundMs = Date.parse(c.lastInboundAt);
  if (!Number.isFinite(inboundMs)) return false;
  return nowMs - inboundMs >= overdueReplyMinutes * 60_000;
}

// One row of a list of threads: circular avatar + corner channel badge, bold customer name, compact timestamp, 1-line preview, and active selection highlight (#8796).
export function ConversationListItem({
  conversation: c,
  open,
  onOpen,
  onPrefetchIntent,
  onCancelPrefetchIntent,
  suggested = null,
  hotLead = null,
  overdueReplyMinutes = null,
  nowMs,
  selectable = false,
  selected = false,
  selectionDisabled = false,
  onToggleSelect,
}: {
  conversation: ConversationSummary;
  open: boolean;
  onOpen: () => void;
  onPrefetchIntent?: (() => void) | undefined;
  onCancelPrefetchIntent?: (() => void) | undefined;
  suggested?: ConversationIntent | null;
  hotLead?: DyHotLead | null;
  overdueReplyMinutes?: number | null;
  nowMs?: number;
  selectable?: boolean;
  selected?: boolean;
  selectionDisabled?: boolean;
  onToggleSelect?: () => void;
}) {
  const t = useTranslations('conversations');
  const f = useFormat();
  const contactName = useContactName();
  const { members } = useMe();
  const name = contactName(c.contact);
  const overdue = isConversationOverdue(c, overdueReplyMinutes, nowMs);
  const shownLead = hotLead && hotLeadFits(c.intent ?? suggested) ? hotLead : null;
  return (
    <li
      data-conversation-id={c.id}
      className={cn(
        'ludy-cv-row ludy-cv-item relative flex items-stretch rounded-xl transition-colors',
        open ? 'bg-primary/8 ring-1 ring-inset ring-primary/20' : selected ? 'bg-muted/50' : 'hover:bg-muted/60',
      )}
    >
      {selectable && (
        <div className="flex size-11 shrink-0 items-center justify-center pl-1 md:size-7 pointer-coarse:size-11">
          <Checkbox
            checked={selected}
            disabled={selectionDisabled}
            aria-label={t('inbox.bulk.selectItem', { name })}
            data-testid="conversation-select"
            className="pointer-coarse:after:-inset-3.5"
            onCheckedChange={() => {
              if (!selectionDisabled) onToggleSelect?.();
            }}
          />
        </div>
      )}
      <button
        type="button"
        data-testid="conversation-item"
        aria-current={open ? 'true' : undefined}
        className={cn(
          'flex min-w-0 flex-1 items-start gap-2.5 rounded-xl py-2.5 text-left text-sm focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none',
          selectable ? 'pr-2.5 pl-1' : 'px-2.5',
        )}
        onPointerEnter={() => {
          if (!open) onPrefetchIntent?.();
        }}
        onPointerLeave={() => {
          onCancelPrefetchIntent?.();
        }}
        onFocus={() => {
          if (!open) onPrefetchIntent?.();
        }}
        onBlur={() => {
          onCancelPrefetchIntent?.();
        }}
        onClick={() => {
          onCancelPrefetchIntent?.();
          onOpen();
        }}
      >
        <ConversationAvatar name={name} avatarUrl={c.contact.avatarDataUrl} provider={c.channel.provider} size="md" className="mt-0.5" />
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex items-center justify-between gap-2">
            <span className={cn('truncate text-sm', c.unread ? 'font-semibold text-foreground' : 'font-medium text-foreground')}>
              {name}
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
              {c.unread && <span className="size-2 rounded-full bg-primary" role="img" aria-label={t('unread')} />}
              {formatCompactTimestamp(c.lastMessageAt, f)}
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
          {c.kind === 'email' && c.subject && (
            <span className={cn('block truncate text-xs', c.unread ? 'font-medium text-foreground' : 'text-foreground/90')}>{c.subject}</span>
          )}
          {c.kind === 'lead' && c.lead?.formName && (
            <span className={cn('block truncate text-xs', c.unread ? 'font-medium text-foreground' : 'text-muted-foreground')} data-testid="conversation-item-lead-form">
              {c.lead.formName}
            </span>
          )}
          <span className={cn('block truncate text-xs', c.unread ? 'font-medium text-foreground/85' : 'text-muted-foreground')}>
            {c.preview || t('noText')}
          </span>
          <span className="flex items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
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
              {c.campaign && (
                <Badge variant="outline" className="max-w-44 truncate" data-testid="conversation-item-campaign">
                  {c.campaign.name ? t('campaignReplyBadge', { name: c.campaign.name }) : t('campaignReplyBadgeGeneric')}
                </Badge>
              )}
              {overdue && (
                <Badge variant="destructive" className="shrink-0" data-testid="conversation-overdue-badge">
                  {t('routing.overdueBadge')}
                </Badge>
              )}
              {/* One label per row: the narrow list has no room for the mark and the intent, and a hot lead already says the intent. */}
              {shownLead ? <HotLeadBadge lead={shownLead} /> : c.intent ? <IntentBadge intent={c.intent} applied /> : suggested ? <IntentBadge intent={suggested} applied={false} /> : null}
            </span>
            {c.composing.length > 0 && (
              <span className="shrink-0 text-primary" data-testid="conversation-composing-short">
                {t('composingShort', { names: composingNames(c.composing, members, t('someone')), count: c.composing.length })}
              </span>
            )}
          </span>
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

// Compact original post context card rendered at the top of comment_thread timelines (#13677).
// Shows excerpt (when synced/published via Ludy) and a validated https: link to the original post (with facebook_page fallback).
export function ConversationPostContextCard({
  provider,
  postId,
  postContext,
}: {
  provider: string;
  postId: string | null;
  postContext?: ConversationPostContext | null | undefined;
}) {
  const t = useTranslations('conversations.postContext');
  const permalink = resolveConversationPostPermalink({
    provider,
    postId,
    storedPermalink: postContext?.permalink,
  });
  const excerpt = postContext?.excerpt?.trim() || null;
  if (!excerpt && !permalink) return null;
  return (
    <section
      aria-label={t('label')}
      data-testid="conversation-post-context"
      className="rounded-xl border border-border/70 bg-card px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">{t('label')}</span>
        {permalink && (
          <a
            href={permalink}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t('openLinkAria')}
            data-testid="conversation-post-link"
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              TOUCH_BUTTON,
            )}
          >
            {t('openLink')}
          </a>
        )}
      </div>
      {excerpt ? (
        <p className="mt-1 line-clamp-2 break-words leading-relaxed text-muted-foreground" data-testid="conversation-post-excerpt">
          {excerpt}
        </p>
      ) : (
        <p className="mt-0.5 text-muted-foreground" data-testid="conversation-post-external-hint">
          {t('externalHint')}
        </p>
      )}
    </section>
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

// Banner shown when Uy has flagged a campaign reply as an opt-out/stop-sending request (#9834).
function SuppressionProposalBanner({
  proposal,
  orgSlug,
  isAdmin,
}: {
  proposal: NonNullable<ConversationDetail['suppressionProposal']>;
  orgSlug: string | null;
  isAdmin: boolean;
}) {
  const t = useTranslations('conversations');
  const marketingName = useCoworkerNames().marketing;
  const isOpen = proposal.status === 'pending' || proposal.status === 'approved';
  const text = isOpen
    ? t('suppressionBannerPending', { name: marketingName })
    : proposal.status === 'executed'
      ? t('suppressionBannerExecuted', { name: marketingName })
      : t('suppressionBannerClosed', { name: marketingName });
  return (
    <div
      role="note"
      data-testid="conversation-suppression-proposal"
      className={cn(
        'mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs',
        isOpen
          ? 'border-dashed border-proposal/60 bg-proposal/5 text-foreground'
          : 'border-border bg-muted/40 text-muted-foreground',
      )}
    >
      <p className="min-w-0 flex-1">{text}</p>
      {isAdmin && orgSlug && (
        <a
          href={`/${encodeURIComponent(orgSlug)}/inbox/${encodeURIComponent(proposal.id)}`}
          className="inline-flex min-h-11 shrink-0 items-center font-medium text-link underline"
          data-testid="conversation-suppression-proposal-link"
        >
          {isOpen ? t('suppressionBannerReview') : t('suppressionBannerView')}
        </a>
      )}
    </div>
  );
}

// `showErase`: draws the personal-data section (erasing the customer) under the thread, for a screen that has no contact panel beside it.
// `paused`: holds auto-marking the thread read while a modal drawer covers the screen (#3673).
export function ConversationThread({
  conversationId,
  onGone,
  onErased,
  onOpenConversation,
  onDetailSettled,
  headerActions,
  composerSignal,
  showErase = false,
  paused = false,
  verifyOnMount = false,
}: {
  conversationId: string;
  onGone: () => void;
  onErased?: () => void;
  onOpenConversation?: ((id: string) => void) | undefined;
  onDetailSettled?: ((id: string) => void) | undefined;
  headerActions?: ReactNode;
  composerSignal?: { conversationId?: string | undefined; mode: 'note' | 'reply'; seq: number } | null | undefined;
  showErase?: boolean;
  paused?: boolean;
  verifyOnMount?: boolean;
}) {
  const t = useTranslations('conversations');
  const f = useFormat();
  const contactName = useContactName();
  const { userId, orgSlug, members, canWrite, canWriteDirect, isAdmin } = useMe();
  const projectsModuleInstalled = useProjectsModuleInstalled();
  const streamLive = useStreamLive();
  const detailOptions = conversationDetailQueryOptions(conversationId, streamLive);
  const [denied, setDenied] = useState<{ id: string; error: Error } | null>(null);
  const [resolveError, setResolveError] = useState<{ id: string; error: unknown } | null>(null);
  const currentDenied = denied?.id === conversationId ? denied.error : null;
  const currentResolveError = resolveError?.id === conversationId ? resolveError.error : null;
  const active = !paused && !currentDenied;
  const refetchDetailRef = useRef<(() => Promise<unknown>) | null>(null);
  const pageVisible = useDocumentVisible(() => {
    if (active && !streamLive) {
      markConversationFullRefresh(conversationId);
      void refetchDetailRef.current?.();
    }
  });
  const detail = useQuery({
    ...detailOptions,
    enabled: active,
    refetchInterval: conversationPollInterval({ active, streamLive, pageVisible, intervalMs: POLL_MS }),
    refetchOnWindowFocus: active,
    refetchOnReconnect: active,
  });
  refetchDetailRef.current = () => detail.refetch({ cancelRefetch: false });
  const data = detail.data;
  const hasDetail = data !== undefined;
  const hasPendingAttachmentAi = Boolean(data?.messages.some((m) => m.attachments.some((a) => a.aiState === 'requested')));
  useEffect(() => {
    if (!active || !pageVisible || !hasPendingAttachmentAi) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      timer = setTimeout(() => {
        void refetchDetailRef.current?.().finally(() => {
          if (!cancelled) arm();
        });
      }, 2_000);
    };
    arm();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [active, pageVisible, hasPendingAttachmentAi]);
  const expiryReplyAllowed = data?.reply.allowed ?? false;
  const expiryReplyWindowUntil = data?.conversation.replyWindowUntil ?? null;
  const expiryHasComposing = (data?.conversation.composing.length ?? 0) > 0;
  useEffect(() => {
    if (!active || !streamLive || !pageVisible || !hasDetail) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      const delay = nextConversationExpiryMs({
        replyAllowed: expiryReplyAllowed,
        replyWindowUntil: expiryReplyWindowUntil,
        hasComposing: expiryHasComposing,
      });
      if (delay === null) return;
      timer = setTimeout(() => {
        void refetchDetailRef.current?.().finally(() => {
          if (!cancelled) arm();
        });
      }, delay);
    };
    arm();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [active, streamLive, pageVisible, hasDetail, expiryReplyAllowed, expiryReplyWindowUntil, expiryHasComposing]);
  // Re-verify access with a fresh post-unpause request (shared with ContactPanel via verifySharedRefetch) in the background on unpause,
  // masking cached content only on initial deferred verification (?settings=true cold entry) or errors while keeping ReplyBox mounted so typed text and live send mutations survive (#3673, #13420).
  const { verifying: verifyingAccess, offline: verifyingOffline } = useVerifyUnpauseState(
    paused || Boolean(currentDenied),
    (cancelExisting) => verifySharedRefetch(detailOptions.queryKey, () => detail.refetch({ cancelRefetch: false }), cancelExisting),
    true,
    verifyOnMount,
    detailOptions.queryKey,
    undefined,
    data !== undefined,
  );
  const [initialVerifyState, setInitialVerifyState] = useState(() => ({
    id: conversationId,
    pending: verifyOnMount && data !== undefined,
  }));
  if (initialVerifyState.id !== conversationId) {
    setInitialVerifyState({
      id: conversationId,
      pending: verifyOnMount && data !== undefined,
    });
  } else if (initialVerifyState.pending && !verifyingAccess && !paused) {
    setInitialVerifyState({ id: conversationId, pending: false });
  }
  const initialVerifyPending = initialVerifyState.id === conversationId ? initialVerifyState.pending : verifyOnMount && data !== undefined;
  // The last message the sender has seen: where the thread stood when it was opened, and what they have since acknowledged.
  const [seen, setSeen] = useState<number | null>(null);
  const [timelineFilter, setTimelineFilter] = useState<'all' | 'notes'>('all');
  const [markedConversationId, setMarkedConversationId] = useState(conversationId);
  const lastMarkedReadSeq = useRef<number | null>(null);
  const inFlightReadSeq = useRef<number | null>(null);
  if (markedConversationId !== conversationId) {
    setMarkedConversationId(conversationId);
    setTimelineFilter('all');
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
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (_done, seq, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      lastMarkedReadSeq.current = Math.max(lastMarkedReadSeq.current ?? -1, seq);
      if (inFlightReadSeq.current !== null && inFlightReadSeq.current <= seq) inFlightReadSeq.current = null;
      refresh();
    },
    onError: (_err, seq) => {
      if (inFlightReadSeq.current !== null && inFlightReadSeq.current <= seq) inFlightReadSeq.current = null;
    },
  });
  const tFaq = useTranslations('helpCenter.draftFromConversation');
  const draftFaq = useMutation({
    mutationFn: (id: string) => client.crm.helpCenter.draftFromConversation({ conversationId: id }),
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (res, _id, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      if (res.ai === 'used' && res.article) {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.helpCenter.key() });
        toast(tFaq('created'), 'success');
        if (typeof window !== 'undefined') {
          const orgMatch = /^((?:\/o)?\/[^/]+)/.exec(window.location.pathname);
          const base = orgMatch ? orgMatch[1] : context?.org ? `/${encodeURIComponent(context.org)}` : null;
          if (base) {
            const targetPath = `${base}/help-center?article=${encodeURIComponent(res.article.id)}&source=faq_draft`;
            window.history.pushState({}, '', targetPath);
            window.dispatchEvent(new PopStateEvent('popstate'));
          }
        }
        return;
      }
      const key =
        res.ai === 'budget'
          ? 'budget'
          : res.ai === 'words_off'
            ? 'wordsOff'
            : res.ai === 'no_text'
              ? 'noText'
              : res.ai === 'refused'
                ? 'refused'
                : res.ai === 'busy'
                  ? 'busy'
                  : res.ai === 'failed'
                    ? 'failed'
                    : 'off';
      toast(tFaq(key), 'error');
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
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
  const onDetailSettledRef = useRef(onDetailSettled);
  onDetailSettledRef.current = onDetailSettled;
  const activeDetailSettled = active && !detail.isPending && !verifyingAccess && data !== undefined;
  useEffect(() => {
    if (activeDetailSettled) {
      onDetailSettledRef.current?.(conversationId);
    }
  }, [activeDetailSettled, conversationId]);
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
  const pauseThreadEffects = paused || verifyingAccess || Boolean(effectiveError);
  const { showVerifyMask, hideContent: hideThreadContent } = shouldMaskLoadedPane({
    initialVerifyPending,
    verifyingAccess,
    error: effectiveError,
  });
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  usePreserveParentScroll(timelineScrollRef, hideThreadContent, data !== undefined && !accessDenied, true);
  if (!accessDenied && (detail.isPending || (((paused && !effectiveError) || verifyingAccess) && !data))) {
    return <div className="p-4">{!paused && verifyingOffline ? <OfflineVerifyNotice testId="thread-offline" /> : <ThreadSkeleton />}</div>;
  }
  if (!data || accessDenied) {
    return (
      <div className="p-4">
        <PaneError
          message={errorMessage(effectiveError)}
          onRetry={() => {
            if (currentDenied) setDenied(null);
            else void detail.refetch();
          }}
          testId="thread-error"
        />
      </div>
    );
  }
  const c = data.conversation;
  const canWriteThread = canWrite && (c.kind === 'comment_thread' || canWriteDirect);
  const newer = seen !== null && c.lastSeq > seen;
  const showPrivateThread = !effectiveError;
  const memberNames = new Map(members.map((m) => [m.userId, m.displayName ?? m.email]));
  const timeline = mergeTimelineItems(data.messages, data.notes);
  const filteredTimeline = timelineFilter === 'notes' ? timeline.filter((item) => item.kind === 'note') : timeline;
  const noteCount = data.notes.length;
  const name = contactName(c.contact);
  const canDraftFaq = canWriteThread && !aiOff && getConfig().aiEnabled === true && Boolean(installedModules()?.includes('crm'));
  const copyThreadLink = () => {
    if (typeof window === 'undefined' || !navigator.clipboard?.writeText) return;
    const orgMatch = /^((?:\/o)?\/[^/]+)/.exec(window.location.pathname);
    const url = orgMatch
      ? `${window.location.origin}${orgMatch[1]}/social/inbox?c=${encodeURIComponent(c.id)}`
      : window.location.href;
    void navigator.clipboard.writeText(url).then(() => toast(t('copiedThreadLink'))).catch(() => undefined);
  };
  return (
    <>
      {showVerifyMask && (
        <div className="p-4">
          {!paused && verifyingOffline ? <OfflineVerifyNotice testId="thread-offline" /> : <ThreadSkeleton />}
        </div>
      )}
      {!showVerifyMask && Boolean(effectiveError) && (
        <div className="p-4">
          <PaneError message={errorMessage(effectiveError)} onRetry={() => void detail.refetch()} testId="thread-error" />
        </div>
      )}
      <div className={hideThreadContent ? 'hidden' : 'flex min-h-0 flex-1 flex-col overflow-hidden'} data-testid="conversation-thread">
        {showPrivateThread && (
          <>
            <header className="shrink-0 bg-card">
              <div className="ludy-thread-header-row flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-1.5 xl:h-12 xl:flex-nowrap xl:py-0">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <ConversationAvatar name={name} avatarUrl={c.contact.avatarDataUrl} provider={c.channel.provider} size="sm" />
                  <h2 className="truncate text-sm font-semibold text-foreground">{name}</h2>
                  <Badge variant={c.status === 'new' ? 'brand' : c.status === 'resolved' ? 'success' : 'outline'} className="shrink-0" data-testid="conversation-status">
                    {t(`status.${c.status}`)}
                  </Badge>
                </div>
                <div className="ludy-thread-actions flex flex-wrap items-center gap-2 xl:shrink-0 xl:flex-nowrap">
                  {canWriteThread && (
                    <ResolveButton
                      conversation={c}
                      userId={userId}
                      onErrorChange={(err) => setResolveError(err === null ? null : { id: c.id, error: err })}
                    />
                  )}
                  {headerActions}
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t('moreActions')}
                          data-testid="conversation-thread-more"
                          className={cn(
                            'h-7 w-7 px-0 text-muted-foreground hover:text-foreground max-sm:min-w-11 pointer-coarse:min-w-11',
                            TOUCH_BUTTON,
                          )}
                        />
                      }
                    >
                      <MoreHorizontalIcon className="size-4" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={copyThreadLink}>{t('copyThreadLink')}</DropdownMenuItem>
                      {canDraftFaq && c.status === 'resolved' && (
                        <DropdownMenuItem
                          disabled={draftFaq.isPending}
                          onClick={() => draftFaq.mutate(c.id)}
                          data-testid="conversation-faq-draft-menu-item"
                        >
                          {draftFaq.isPending ? tFaq('loading') : tFaq('button')}
                        </DropdownMenuItem>
                      )}
                      {data.parentId && onOpenConversation && (
                        <DropdownMenuItem onClick={() => onOpenConversation(data.parentId as string)}>
                          {t('openParentComment')}
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
              <div className="space-y-2 border-b border-border/60 px-4 py-2">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <p className="truncate text-xs text-muted-foreground">
                    {c.channel.displayName}
                    {c.contact.partyName && c.contact.displayName ? ` · ${c.contact.displayName}` : ''}
                  </p>
                  {installedModules()?.includes('crm') && (
                    <DyTriageBadge
                      conversation={c}
                      canWrite={canWriteThread}
                      paused={paused || hideThreadContent || aiState === 'pending'}
                    />
                  )}
                  {c.marketplaceOrderNo && (
                    <Badge variant="outline" className="max-w-full truncate" data-testid="conversation-marketplace-order">
                      {t('marketplaceOrderBadge', { orderNo: c.marketplaceOrderNo })}
                    </Badge>
                  )}
                  {c.campaign && (
                    <Badge variant="outline" className="max-w-full truncate" data-testid="conversation-campaign-badge">
                      {c.campaign.name ? t('campaignReplyBadge', { name: c.campaign.name }) : t('campaignReplyBadgeGeneric')}
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SegmentedControl
                    size="sm"
                    value={timelineFilter}
                    onValueChange={(next) => setTimelineFilter(next === 'notes' ? 'notes' : 'all')}
                    aria-label={t('timelineFilterLabel')}
                    data-testid="conversation-timeline-filter"
                  >
                    <SegmentedControlItem
                      value="all"
                      data-testid="conversation-timeline-filter-all"
                      className={TOUCH_BUTTON}
                    >
                      {t('timelineFilterAll')}
                    </SegmentedControlItem>
                    <SegmentedControlItem
                      value="notes"
                      data-testid="conversation-timeline-filter-notes"
                      className={cn(TOUCH_BUTTON, timelineFilter === 'notes' && 'text-warning')}
                    >
                      <span>{t('timelineFilterNotes')}</span>
                      {noteCount > 0 && (
                        <span className="ml-1 rounded-full bg-warning/15 px-1.5 text-xs font-medium text-warning tabular-nums">
                          {noteCount}
                        </span>
                      )}
                    </SegmentedControlItem>
                  </SegmentedControl>
                  <div className="flex flex-wrap items-center gap-2">
                    {canWriteThread ? <IntentBar conversation={c} paused={pauseThreadEffects || aiState === 'pending'} aiOff={aiOff} /> : c.intent ? <IntentBadge intent={c.intent} applied /> : null}
                    {/* A one-person org has no one else to hand a thread to (#3637), so the control appears with two members or more, or when the thread already has someone in charge (who can then be changed or cleared). */}
                    {canWriteThread && (members.length >= 2 || c.assigneeUserId !== null) && <AssignSelect conversation={c} members={members} userId={userId} />}
                    {canDraftFaq && c.status === 'resolved' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        loading={draftFaq.isPending}
                        disabled={draftFaq.isPending}
                        onClick={() => draftFaq.mutate(c.id)}
                        data-testid="conversation-faq-draft-button"
                        className={cn('h-7 rounded-lg text-xs', TOUCH_BUTTON)}
                      >
                        {draftFaq.isPending ? tFaq('loading') : tFaq('button')}
                      </Button>
                    )}
                  </div>
                </div>
                {currentResolveError !== null && <ErrorText>{errorMessage(currentResolveError)}</ErrorText>}
                {((c.kind === 'email' && (c.contact.address || c.subject)) || c.senderUnverified) && (
                  <div className="space-y-0.5 text-xs text-muted-foreground">
                    {c.kind === 'email' && (
                      <p className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="conversation-address">
                        <span className="truncate">{c.contact.address}</span>
                        {c.senderUnverified && <UnverifiedMark explain kind="email" provider={c.channel.provider} />}
                      </p>
                    )}
                    {c.kind !== 'email' && c.senderUnverified && (
                      <p className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="conversation-unverified">
                        <UnverifiedMark explain kind={c.kind} provider={c.channel.provider} />
                      </p>
                    )}
                    {c.kind === 'email' && c.subject && (
                      <p className="truncate font-medium text-foreground" data-testid="conversation-subject">
                        {c.subject}
                      </p>
                    )}
                  </div>
                )}
                {!hideThreadContent && orgSlug && projectsModuleInstalled && (
                  <ConversationProjectTaskPill
                    slug={orgSlug}
                    conversationId={c.id}
                    conversationKind={c.kind}
                    channelProvider={c.channel.provider}
                    defaultTitle={c.subject ?? name}
                    sourceMessageId={findLatestInboundMessageId(data.messages)}
                    canWrite={canWriteThread}
                    paused={pauseThreadEffects}
                  />
                )}
                {!hideThreadContent && data.suppressionProposal && (
                  <SuppressionProposalBanner proposal={data.suppressionProposal} orgSlug={orgSlug} isAdmin={isAdmin} />
                )}
                {!hideThreadContent && !c.senderUnverified && c.contact.partyId !== null && (
                  <div className="pt-1">
                    <DyActionBundleSection
                      conversationId={c.id}
                      canEdit={canWriteThread}
                      compact
                      paused={pauseThreadEffects}
                      onReplyDraftReady={(draft) => {
                        window.dispatchEvent(
                          new CustomEvent<ReplyInsert>(REPLY_INSERT_EVENT, {
                            detail: {
                              conversationId: draft.conversationId ?? c.id,
                              text: draft.body,
                            },
                          }),
                        );
                      }}
                    />
                  </div>
                )}
              </div>
            </header>
            <div ref={timelineScrollRef} className="scroll-fade-y scroll-fade-6 scroll-py-6 min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain bg-muted/20 px-4 py-4">
              {data.parentId && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-card px-3 py-2 text-xs text-muted-foreground" data-testid="conversation-parent-link">
                  <span>{t('fromComment')}</span>
                  {onOpenConversation && (
                    <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" onClick={() => onOpenConversation(data.parentId as string)}>
                      {t('openParentComment')}
                    </Button>
                  )}
                </div>
              )}
              {data.gap && (
                <p role="note" className="rounded-xl border border-border/70 bg-card px-3 py-2 text-xs text-muted-foreground" data-testid="conversation-gap">
                  {t('gap', { from: f.dateTime(data.gap.from), to: f.dateTime(data.gap.to) })}
                </p>
              )}
              {newer && (
                <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/5 px-3 py-2 text-xs text-foreground" data-testid="conversation-newer">
                  <span>{t('newer')}</span>
                  <Button
                    type="button"
                    size="sm"
                    className={TOUCH_BUTTON}
                    variant="outline"
                    onClick={() => {
                      if (timelineFilter === 'notes') {
                        setTimelineFilter('all');
                        return;
                      }
                      setSeen(c.lastSeq);
                    }}
                  >
                    {t('seenIt')}
                  </Button>
                </div>
              )}
              {c.kind === 'comment_thread' && timelineFilter === 'all' && (
                <ConversationPostContextCard provider={c.channel.provider} postId={c.postId} postContext={data.postContext} />
              )}
              {c.kind === 'lead' && timelineFilter === 'all' && <LeadCard conversation={c} />}
              {timelineFilter === 'notes' && filteredTimeline.length === 0 ? (
                <p data-testid="conversation-notes-empty" className="py-8 text-center text-xs text-muted-foreground">
                  {t('timelineFilterNotesEmpty')}
                </p>
              ) : (
              <ol className="space-y-2" aria-label={t('messages')}>
                {filteredTimeline.map((item, idx) => {
                  const prevDay = idx > 0 ? localDayKey(filteredTimeline[idx - 1]!.at) : '';
                  const day = localDayKey(item.at);
                  const showDivider = day !== '' && day !== prevDay;
                  const dividerLabel = showDivider ? formatDayDivider(item.at, f, t('dayToday'), t('dayYesterday')) : '';
                  return (
                    <Fragment key={item.kind === 'message' ? `m:${item.message.id}` : `n:${item.note.id}`}>
                      {showDivider && dividerLabel && (
                        <li className="ludy-cv-row flex items-center justify-center py-1">
                          <span className="rounded-full border border-border/60 bg-card px-3 py-0.5 text-xs font-medium text-muted-foreground shadow-2xs">
                            {dividerLabel}
                          </span>
                        </li>
                      )}
                      {item.kind === 'message' ? (
                        <MessageRow
                          message={item.message}
                          detail={data}
                          members={members}
                          userId={userId}
                          canWrite={canWrite}
                          canWriteDirect={canWriteDirect}
                          contact={name}
                          aiOff={aiOff}
                          imageEnabled={!pauseThreadEffects}
                          onOpenConversation={onOpenConversation}
                        />
                      ) : (
                        <li className="ludy-cv-row flex justify-center" data-testid="conversation-note">
                          <div className="w-full max-w-xl rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-2.5 text-sm">
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
                              <span className="inline-flex items-center gap-1.5 font-medium text-warning">
                                <span
                                  aria-hidden="true"
                                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-warning/20 text-xs font-semibold text-warning"
                                >
                                  {customerInitials(memberNames.get(item.note.authorUserId) ?? t('member'))}
                                </span>
                                <NavIcon name="settingsSecurity" className="size-3 shrink-0" />
                                <span>{t('noteLabel')}</span>
                              </span>
                              <span className="flex flex-wrap items-center gap-x-2 text-muted-foreground tabular-nums">
                                <span>
                                  {memberNames.get(item.note.authorUserId) ?? t('member')} · {f.time(item.note.createdAt)}
                                </span>
                                <AiWrittenBadge actorOrigin={item.note.actorOrigin} tainted={item.note.tainted} />
                              </span>
                            </div>
                            <p className="mt-1.5 whitespace-pre-wrap break-words text-foreground">{item.note.body}</p>
                            {item.note.mentionedUserIds && item.note.mentionedUserIds.length > 0 && (
                              <div className="mt-2 flex flex-wrap items-center gap-1" data-testid="conversation-note-mentions">
                                {item.note.mentionedUserIds.map((uid) => (
                                  <span
                                    key={uid}
                                    data-testid="conversation-note-mention-chip"
                                    className="inline-flex items-center rounded-md border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-foreground"
                                  >
                                    @{memberNames.get(uid) ?? t('member')}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </li>
                      )}
                    </Fragment>
                  );
                })}
              </ol>
              )}
              {c.composing.length > 0 && <ComposingNote userIds={c.composing} members={members} />}
              {showErase && isAdmin && !hideThreadContent && <PersonalDataSection detail={data} contactName={name} onErased={onErased ?? onGone} />}
            </div>
          </>
        )}
        {canWriteThread && (
          <div className="shrink-0 border-t border-border/60 bg-card p-3">
            <ReplyBox
              detail={data}
              seen={seen ?? c.lastSeq}
              masked={Boolean(effectiveError)}
              paused={paused}
              enableNotes
              members={members}
              userId={userId}
              composerSignal={composerSignal}
              onMoved={(seq) => setSeen(seq)}
            />
          </div>
        )}
      </div>
    </>
  );
}

function AssignSelect({ conversation, members, userId = null }: { conversation: ConversationSummary; members: readonly Member[]; userId?: string | null | undefined }) {
  const t = useTranslations('conversations');
  const assign = useMutation({
    mutationFn: (assigneeUserId: string | null) => client.conversations.assign({ conversationId: conversation.id, assigneeUserId }),
    onMutate: async (assigneeUserId) => ({
      optimistic: await applyOptimisticConversationAssignee([conversation.id], assigneeUserId, userId),
    }),
    onError: (_error, _assigneeUserId, context) => rollbackOptimisticConversationAssignee(context?.optimistic),
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.optimistic.org, context.optimistic.orgEpoch)) return;
      refresh();
    },
  });
  return (
    <div className="max-w-full min-w-0">
      <NativeSelect size="sm" className="flex max-w-full items-center rounded-md text-xs md:h-7" aria-label={t('assignee')} value={conversation.assigneeUserId ?? ''} disabled={assign.isPending} onChange={(e) => assign.mutate(e.target.value || null)}>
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

function ResolveButton({
  conversation,
  userId = null,
  onErrorChange,
}: {
  conversation: ConversationSummary;
  userId?: string | null | undefined;
  onErrorChange?: ((error: unknown) => void) | undefined;
}) {
  const t = useTranslations('conversations');
  const resolve = useMutation({
    mutationFn: () => client.conversations.resolve({ conversationId: conversation.id }),
    onMutate: async () => {
      onErrorChange?.(null);
      return { optimistic: await applyOptimisticConversationStatus([conversation.id], 'resolve', userId) };
    },
    onError: (error, _vars, context) => {
      rollbackOptimisticConversationStatus(context?.optimistic);
      onErrorChange?.(error);
    },
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.optimistic.org, context.optimistic.orgEpoch)) return;
      onErrorChange?.(null);
      refresh();
    },
  });
  const reopen = useMutation({
    mutationFn: () => client.conversations.reopen({ conversationId: conversation.id }),
    onMutate: async () => {
      onErrorChange?.(null);
      return { optimistic: await applyOptimisticConversationStatus([conversation.id], 'reopen', userId) };
    },
    onError: (error, _vars, context) => {
      rollbackOptimisticConversationStatus(context?.optimistic);
      onErrorChange?.(error);
    },
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.optimistic.org, context.optimistic.orgEpoch)) return;
      onErrorChange?.(null);
      refresh();
    },
  });
  const resolved = conversation.status === 'resolved';
  const label = resolved ? t('reopen') : t('resolve');
  const pending = resolve.isPending || reopen.isPending;
  const failure = resolved ? reopen.error : resolve.error;
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              size="sm"
              aria-label={label}
              className={cn(
                'ludy-thread-resolve h-7 shrink-0 rounded-md px-2.5 text-xs pointer-coarse:min-w-11',
                TOUCH_BUTTON,
              )}
              variant={resolved ? 'outline' : 'default'}
              loading={pending}
              data-testid={resolved ? 'conversation-reopen' : 'conversation-resolve'}
              onClick={() => {
                if (pending) return;
                if (resolved) reopen.mutate();
                else resolve.mutate();
              }}
            />
          }
        >
          {resolved ? (
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="ludy-thread-resolve-icon size-3.5 shrink-0"
            >
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
              <path d="M3 3v5h5" />
            </svg>
          ) : (
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="ludy-thread-resolve-icon size-3.5 shrink-0"
            >
              <path d="M20 6 9 17l-5-5" />
            </svg>
          )}
          <span className="ludy-thread-resolve-label">{label}</span>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      {!onErrorChange && failure && <ErrorText>{errorMessage(failure)}</ErrorText>}
    </>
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
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (done, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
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
  const author = mine
    ? m.authorKind === 'member'
      ? m.authorUserId === userId
        ? t('you')
        : (members.find((x) => x.userId === m.authorUserId)?.displayName ?? t('member'))
      : m.isAutoReply
        ? t('autoReplyAuthor')
        : t('platformSide')
    : customer;
  const settle = useMutation({
    mutationFn: (action: 'retry' | 'mark_sent') => client.conversations.settle({ messageId: m.id, action }),
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      markConversationFullRefresh(detail.conversation.id);
      refresh();
    },
  });
  const hide = useMutation({
    mutationFn: (hidden: boolean) => client.conversations.hide({ messageId: m.id, hidden }),
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      markConversationFullRefresh(detail.conversation.id);
      refresh();
    },
  });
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
  const lastCustomer = detail.messages.findLast((x) => x.direction === 'in' && !x.removed);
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
  const hasMetaOrActions =
    m.isAutoReply === true ||
    m.templateKind === 'zalo_share_info' ||
    Boolean(m.sendState && m.sendState !== 'sent') ||
    Boolean(m.sendErrorCode && (m.sendState === 'failed' || m.sendState === 'unknown')) ||
    Boolean(m.hideUncertain || m.hidden || m.hideRequest || m.hideErrorCode) ||
    Boolean(canHide && !m.hideRequest) ||
    Boolean(supportsPrivateReply && (m.privateReplyConversationId || (canWriteDirect && withinPrivateWindow)));
  return (
    <li className={cn('ludy-cv-row group flex items-end gap-2 py-1', mine ? 'justify-end' : 'justify-start')} data-testid="conversation-message" data-direction={m.direction}>
      {!mine && (
        <ConversationAvatar
          name={customer}
          avatarUrl={
            (m.authorIdentityId ? detail.authorAvatars?.[m.authorIdentityId] : null) ??
            (m.authorIdentityId === detail.conversation.contact.identityId || detail.conversation.kind !== 'comment_thread'
              ? detail.conversation.contact.avatarDataUrl
              : null)
          }
          size="xs"
          showChannelBadge={false}
          className="mb-1"
        />
      )}
      <div className={cn('ludy-msg-bubble flex max-w-[82%] flex-col gap-1', mine ? 'items-end' : 'items-start')}>
        <div
          className={cn(
            'space-y-1.5 rounded-2xl border px-3.5 py-2.5 text-sm shadow-2xs',
            mine
              ? 'rounded-br-sm border-primary/20 bg-primary/10 text-foreground'
              : 'rounded-bl-sm border-border/70 bg-card text-foreground',
            m.hidden && 'opacity-60',
          )}
        >
          {m.removed ? (
            <p className="italic text-muted-foreground">{t('removed')}</p>
          ) : (
            <p className="whitespace-pre-wrap break-words text-foreground">{email ? email.fresh : m.body}</p>
          )}
          {email && email.quoted !== '' && (
            <>
              <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" aria-expanded={showQuoted} data-testid="conversation-quoted-toggle" onClick={() => setShowQuoted((v) => !v)}>
                {t(showQuoted ? 'quoted.hide' : 'quoted.show')}
              </Button>
              {showQuoted && <p className="whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-muted-foreground" data-testid="conversation-quoted">{email.quoted}</p>}
            </>
          )}
          {!m.removed &&
            m.attachments.map((a) => (
              <MessageAttachment
                key={a.id}
                attachment={a}
                enabled={imageEnabled}
                canWrite={canWrite}
                onAiRequested={() => {
                  markConversationFullRefresh(detail.conversation.id);
                  refresh();
                }}
              />
            ))}
        </div>
        <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-muted-foreground', mine && 'justify-end')}>
          <span className="tabular-nums">
            {author} ·{' '}
            <time dateTime={m.sentAt}>
              <span className="sr-only">{f.date(m.sentAt)} </span>
              {f.time(m.sentAt)}
            </time>
          </span>
          {mine && m.sendState === 'sent' && (
            <span className="text-muted-foreground">
              <span aria-hidden="true">✓</span>
              <span className="sr-only">{t('sendState.sent')}</span>
            </span>
          )}
          {hasMetaOrActions && (
            <div className="flex flex-wrap items-center gap-1.5">
              {m.isAutoReply && (
                <Badge variant="outline" data-testid="conversation-auto-reply-badge">
                  {m.autoReplyKind === 'faq'
                    ? t('autoReplyBadge.faq')
                    : m.autoReplyKind === 'comment_keyword'
                      ? t('autoReplyBadge.commentKeyword')
                      : t('autoReplyBadge.away')}
                </Badge>
              )}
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
              {canWriteThread && (m.sendState === 'failed' || m.sendState === 'unknown') && (() => {
                const isPartialMedia = typeof m.sendErrorCode === 'string' && m.sendErrorCode.endsWith('_PARTIAL_MEDIA');
                const isLostWithMedia =
                  m.sendState === 'unknown' &&
                  (m.sendErrorCode === 'WORKER_LOST' || m.sendErrorCode === 'ADAPTER_ERROR') &&
                  Boolean(m.attachments && m.attachments.length > 0);
                const isMissingMedia = m.sendState === 'failed' && m.sendErrorCode === 'ATTACHMENT_MISSING';
                const hideRetry =
                  isPartialMedia ||
                  isLostWithMedia ||
                  isMissingMedia ||
                  (m.sendState === 'unknown' && !conversationCanResendUnknown(detail.conversation.channel.provider, detail.conversation.kind));
                return (
                  <>
                    {/* An unclear send that nothing can be read back for (email, WhatsApp, or partial multi-part media) is never sent again by a button. */}
                    {!hideRetry && (
                      <Button type="button" size="sm" className={cn('h-6 px-2 text-xs', TOUCH_BUTTON)} variant="outline" loading={settle.isPending} onClick={() => settle.mutate('retry')}>
                        {m.sendState === 'unknown' ? t('sendAgainUnknown') : t('sendAgain')}
                      </Button>
                    )}
                    {(m.sendState === 'unknown' || isPartialMedia) && (
                      <Button type="button" size="sm" className={cn('h-6 px-2 text-xs', TOUCH_BUTTON)} variant="ghost" loading={settle.isPending} onClick={() => settle.mutate('mark_sent')}>
                        {t('wasSent')}
                      </Button>
                    )}
                  </>
                );
              })()}
              {m.hideUncertain ? (
                <Badge variant="outline" data-testid="conversation-hide-uncertain">{t('hideUncertain')}</Badge>
              ) : m.hidden && m.autoHiddenReason === 'vn_phone' ? (
                <Badge variant="secondary" data-testid="conversation-auto-hidden-phone">{t('autoHiddenPhoneBadge')}</Badge>
              ) : (
                m.hidden && <Badge variant="outline">{t('hidden')}</Badge>
              )}
              {m.hideRequest && <Badge variant="outline">{t(m.hideRequest === 'hide' ? 'hiding' : 'unhiding')}</Badge>}
              {m.hideErrorCode && !m.hideRequest && (!m.hideUncertain || m.hideRejected) && <span className="text-destructive">{t('hideFailed')}</span>}
              {canHide && m.hideRequest && m.hideErrorCode && (
                <Button type="button" size="sm" className={cn('h-6 px-2 text-xs', TOUCH_BUTTON)} variant="outline" loading={hide.isPending} onClick={() => hide.mutate(m.hideRequest === 'hide')}>
                  {t('hideAgain')}
                </Button>
              )}
              {canHide && !m.hideRequest && !m.hidden && spamSuggested && (
                <Badge variant="proposal" data-testid="conversation-hide-suggested">
                  {t('hideSuggested')}
                </Badge>
              )}
              {canHide && !m.hideRequest && (
                <Button
                  type="button"
                  size="sm"
                  className={cn(
                    'h-6 px-2 text-xs text-muted-foreground hover:text-foreground',
                    !hide.isPending && !m.hideErrorCode && !m.hideUncertain && !spamSuggested && !(m.hidden && m.autoHiddenReason === 'vn_phone') && 'hover-reveal',
                    TOUCH_BUTTON,
                  )}
                  variant="ghost"
                  loading={hide.isPending}
                  data-testid="conversation-hide"
                  onClick={() => hide.mutate(!m.hidden)}
                >
                  {m.hidden ? t('unhide') : t('hide')}
                </Button>
              )}
              {canHide && !m.hideRequest && m.hideUncertain && (
                <Button
                  type="button"
                  size="sm"
                  className={cn('h-6 px-2 text-xs text-muted-foreground hover:text-foreground', TOUCH_BUTTON)}
                  variant="ghost"
                  loading={hide.isPending}
                  data-testid="conversation-hide-reverse"
                  onClick={() => hide.mutate(m.hidden)}
                >
                  {m.hidden ? t('hide') : t('unhide')}
                </Button>
              )}
              {supportsPrivateReply && m.privateReplyConversationId && (
                onOpenConversation ? (
                  <Button ref={privateViewRef} type="button" size="sm" className={cn('h-6 px-2 text-xs', TOUCH_BUTTON)} variant="ghost" data-testid="conversation-private-reply-open" onClick={() => onOpenConversation(m.privateReplyConversationId as string)}>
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
                  className={cn(
                    'h-6 px-2 text-xs text-muted-foreground hover:text-foreground',
                    !privateOpen && 'hover-reveal',
                    TOUCH_BUTTON,
                  )}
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
          )}
        </div>
        {privateFormOpen && (
          <div className="w-full rounded-xl border border-border bg-card p-3 shadow-xs">
            <PrivateReplyForm
              messageId={m.id}
              provider={detail.conversation.channel.provider}
              textareaRef={privateTextRef}
              onSent={() => {
                markConversationFullRefresh(detail.conversation.id);
                if (onOpenConversation) setPrivateRestorable(false);
              }}
              onClose={() => setPrivateOpen(false)}
              onOpenConversation={onOpenConversation}
            />
          </div>
        )}
        {(settle.error || hide.error) && <ErrorText>{errorMessage(settle.error ?? hide.error)}</ErrorText>}
      </div>
    </li>
  );
}

export function ReplyBox({
  detail,
  seen,
  masked = false,
  paused = false,
  enableNotes = false,
  members = [],
  userId = null,
  composerSignal = null,
  onMoved,
}: {
  detail: ConversationDetail;
  seen: number;
  masked?: boolean;
  paused?: boolean;
  enableNotes?: boolean;
  members?: readonly Member[];
  userId?: string | null;
  composerSignal?: { conversationId?: string | undefined; mode: 'note' | 'reply'; seq: number } | null | undefined;
  onMoved: (seq: number) => void;
}) {
  const t = useTranslations('conversations');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const id = detail.conversation.id;
  const kind = detail.conversation.kind;
  const [composerMode, setComposerMode] = useState<'reply' | 'note'>(() => (kind === 'lead' ? 'note' : 'reply'));
  const [text, setText] = useState('');
  const [noteText, setNoteText] = useState('');
  const [mentionedUserIds, setMentionedUserIds] = useState<string[]>([]);
  const [mentionRange, setMentionRange] = useState<MentionRange | null>(null);
  const [mentionHighlight, setMentionHighlight] = useState(0);
  const [slashRange, setSlashRange] = useState<SlashReplyRange | null>(null);
  const [slashHighlight, setSlashHighlight] = useState(0);
  const [slashTooLong, setSlashTooLong] = useState(false);
  const [outboundItems, setOutboundItems] = useState<OutboundAttachmentDraft[]>([]);
  const [mediaNotice, setMediaNotice] = useState<string | null>(null);
  const outboundItemsRef = useRef<OutboundAttachmentDraft[]>([]);
  outboundItemsRef.current = outboundItems;
  const activeConversationIdRef = useRef(id);
  activeConversationIdRef.current = id;
  const outboundSeqRef = useRef(0);
  const removedOutboundIdsRef = useRef<Set<string>>(new Set());
  const inFlightOutboundServerIdsRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);
  const [movedNote, setMovedNote] = useState(false);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const replyInputRef = useRef<HTMLTextAreaElement>(null);
  const slashComposingRef = useRef(false);
  const slashCompositionEndedAtRef = useRef(-Infinity);
  const slashOptionRefs = useRef(new Map<string, HTMLButtonElement>());
  const mentionListboxId = useId();
  const slashListboxId = useId();
  const lastSignalSeqRef = useRef<number>(0);
  // Keep Reply mode active while masked (transient error) so in-progress reply text stays mounted.
  const activeMode: 'reply' | 'note' = enableNotes && !masked ? (kind === 'lead' ? 'note' : composerMode) : 'reply';
  const savedRepliesQuery = useSavedRepliesQuery(!paused && !masked && detail.reply.allowed && activeMode === 'reply');
  const mentionCandidates = useMemo(
    () => (activeMode === 'note' && mentionRange ? filterMentionMembers(members, mentionRange.query, userId) : []),
    [activeMode, mentionRange, members, userId],
  );
  const slashCandidates = useMemo(
    () => (activeMode === 'reply' && slashRange ? filterSlashReplies(savedRepliesQuery.replies, slashRange.query) : []),
    [activeMode, slashRange, savedRepliesQuery.replies],
  );
  const activeSlashIndex = slashCandidates.length > 0 ? Math.min(slashHighlight, slashCandidates.length - 1) : 0;
  const slashOpen =
    activeMode === 'reply' &&
    detail.reply.allowed &&
    !paused &&
    !masked &&
    slashRange !== null &&
    (slashCandidates.length > 0 || savedRepliesQuery.isLoading || savedRepliesQuery.isError || savedRepliesQuery.available);
  const slashHasOptions = slashOpen && slashCandidates.length > 0;
  const memberNames = useMemo(() => new Map(members.map((m) => [m.userId, m.displayName ?? m.email])), [members]);
  const prevConvIdRef = useRef(id);
  useEffect(() => {
    const prevId = prevConvIdRef.current;
    prevConvIdRef.current = id;
    if (prevId !== id) {
      setOutboundItems([]);
      setMediaNotice(null);
    }
    setMentionedUserIds([]);
    setMentionRange(null);
    setMentionHighlight(0);
    setSlashRange(null);
    setSlashHighlight(0);
    setSlashTooLong(false);
    slashComposingRef.current = false;
    slashCompositionEndedAtRef.current = -Infinity;
  }, [id]);
  useEffect(() => {
    if (activeMode !== 'reply' || paused) {
      setSlashRange(null);
      setSlashHighlight(0);
      slashComposingRef.current = false;
      slashCompositionEndedAtRef.current = -Infinity;
    }
  }, [activeMode, paused]);
  useEffect(() => {
    if (!slashHasOptions) return;
    const active = slashCandidates[activeSlashIndex];
    if (!active) return;
    slashOptionRefs.current.get(active.id)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeSlashIndex, slashCandidates, slashHasOptions]);
  useEffect(() => {
    if (!composerSignal || composerSignal.seq === lastSignalSeqRef.current) return;
    if (composerSignal.conversationId && composerSignal.conversationId !== id) return;
    lastSignalSeqRef.current = composerSignal.seq;
    const nextMode = composerSignal.mode === 'reply' && kind === 'lead' ? 'note' : composerSignal.mode;
    if (enableNotes) setComposerMode(nextMode);
    requestAnimationFrame(() => {
      if (nextMode === 'note' && enableNotes) noteInputRef.current?.focus();
      else replyInputRef.current?.focus();
    });
  }, [composerSignal, enableNotes, id, kind]);
  const syncMentionAtCaret = (value: string, cursor: number | null | undefined) => {
    const found = findActiveMentionQuery(value, cursor ?? value.length);
    setMentionRange((prev) =>
      prev && found && prev.start === found.start && prev.end === found.end && prev.query === found.query ? prev : found,
    );
    if (!found || !mentionRange || found.query !== mentionRange.query) {
      setMentionHighlight(0);
    }
  };
  const pickMention = (member: Member) => {
    const cursor = noteInputRef.current?.selectionStart;
    const activeRange =
      typeof cursor === 'number' ? findActiveMentionQuery(noteText, cursor) : mentionRange;
    if (!activeRange) {
      setMentionRange(null);
      setMentionHighlight(0);
      return;
    }
    if (mentionedUserIds.length >= CONVERSATION_NOTE_MENTIONS_MAX && !mentionedUserIds.includes(member.userId)) {
      setMentionRange(null);
      setMentionHighlight(0);
      return;
    }
    const { nextText, nextCursor } = insertMentionToken(noteText, activeRange, member);
    if (nextText.length > CONVERSATION_NOTE_MAX) {
      setMentionRange(null);
      setMentionHighlight(0);
      return;
    }
    setNoteText(nextText);
    setMentionedUserIds((prev) => addMentionedUserId(prev, member.userId, CONVERSATION_NOTE_MENTIONS_MAX));
    setMentionRange(null);
    setMentionHighlight(0);
    requestAnimationFrame(() => {
      const el = noteInputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange?.(nextCursor, nextCursor);
    });
  };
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
  const lastTimerKeyRef = useRef<string>(id);
  useEffect(() => {
    if (lastTimerKeyRef.current !== id) {
      lastTimerKeyRef.current = id;
      const visible = typeof document === 'undefined' ? true : document.visibilityState === 'visible';
      const focused = typeof document === 'undefined' ? true : typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      timerRef.current?.reset(Date.now(), { visible, focused });
    }
  }, [id]);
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
      setComposerMode('reply');
      setText(next.text);
      setFrom({});
      setSlashRange(null);
      setSlashHighlight(0);
      setSlashTooLong(false);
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
    setComposerMode('reply');
    setText(next.text);
    setFrom({});
    setSlashRange(null);
    setSlashHighlight(0);
    setSlashTooLong(false);
  }, [id, kind, replyMax]);
  const syncSlashAtCaret = (value: string, cursor: number | null | undefined) => {
    const found = findActiveSlashReplyQuery(value, cursor ?? value.length);
    setSlashRange((prev) =>
      prev && found && prev.start === found.start && prev.end === found.end && prev.query === found.query ? prev : found,
    );
    if (!found || !slashRange || found.query !== slashRange.query) {
      setSlashHighlight(0);
    }
  };
  const pickSlashReply = (reply: SavedReplyView) => {
    const cursor = replyInputRef.current?.selectionStart;
    const activeRange =
      typeof cursor === 'number' ? (findActiveSlashReplyQuery(textNow.current, cursor) ?? slashRange) : slashRange;
    if (!activeRange) {
      setSlashRange(null);
      setSlashHighlight(0);
      return;
    }
    const resolved = replyTextFor(reply.body, detail, { locale });
    const inserted = insertSlashReplyToken(textNow.current, activeRange, resolved, replyMax);
    if (!inserted.fits) {
      setSlashTooLong(true);
      setSlashRange(null);
      setSlashHighlight(0);
      return;
    }
    timerRef.current?.markActivity(Date.now());
    setInsertTooLong(false);
    setSlashTooLong(false);
    setText(inserted.nextText);
    setFrom((prev) => ({
      ...(prev.draftId ? { draftId: prev.draftId } : {}),
      ...(reply.id.startsWith('optimistic-') ? {} : { savedReplyId: reply.id }),
    }));
    setSlashRange(null);
    setSlashHighlight(0);
    requestAnimationFrame(() => {
      const el = replyInputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange?.(inserted.nextCursor, inserted.nextCursor);
    });
  };
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const item of outboundItemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        if (item.serverId && !inFlightOutboundServerIdsRef.current.has(item.serverId)) {
          void deleteConversationOutboundAttachment(id, item.serverId).catch(() => undefined);
        }
      }
    };
  }, [id]);
  const handlePickOutboundFiles = (files: File[]) => {
    const channelName = detail.conversation.channel.displayName;
    const provider = detail.conversation.channel.provider;
    let count = outboundItemsRef.current.filter((item) => item.status !== 'error').length;
    setMediaNotice(null);
    for (const file of files) {
      const check = validateOutboundFileForChannel({ file, provider, kind, existingCount: count });
      if (!check.ok) {
        if (check.reason === 'unsupported_channel') {
          setMediaNotice(t(kind === 'comment_thread' ? 'outboundMedia.unsupportedComment' : kind === 'lead' ? 'outboundMedia.unsupportedLead' : 'outboundMedia.unsupportedChannel'));
        } else if (check.reason === 'too_many') {
          setMediaNotice(t('outboundMedia.rejectTooMany', { max: String(CONVERSATION_ATTACHMENTS_MAX) }));
        } else if (check.reason === 'unsupported_type') {
          setMediaNotice(t('outboundMedia.rejectUnsupportedType', { channel: channelName }));
        } else {
          setMediaNotice(t('outboundMedia.rejectTooLarge', { max: formatFileSize(check.maxBytes ?? 0, locale), channel: channelName }));
        }
        continue;
      }
      count += 1;
      const localId = `out-${++outboundSeqRef.current}`;
      const previewUrl = check.mediaKind === 'image' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
      const targetConvId = id;
      const draft: OutboundAttachmentDraft = {
        localId,
        fileName: file.name || `${check.mediaKind}`,
        sizeBytes: file.size,
        mediaKind: check.mediaKind,
        previewUrl,
        status: 'uploading',
      };
      setOutboundItems((prev) => [...prev, draft]);
      void uploadConversationOutboundAttachment(targetConvId, file)
        .then((uploaded) => {
          if (unmountedRef.current || activeConversationIdRef.current !== targetConvId || removedOutboundIdsRef.current.has(localId)) {
            removedOutboundIdsRef.current.delete(localId);
            void deleteConversationOutboundAttachment(targetConvId, uploaded.id).catch(() => undefined);
            return;
          }
          setOutboundItems((prev) =>
            prev.map((item) =>
              item.localId === localId ? { ...item, status: 'ready', serverId: uploaded.id, fileName: uploaded.fileName ?? item.fileName } : item,
            ),
          );
        })
        .catch((err) => {
          if (unmountedRef.current || activeConversationIdRef.current !== targetConvId || removedOutboundIdsRef.current.has(localId)) {
            removedOutboundIdsRef.current.delete(localId);
            return;
          }
          setOutboundItems((prev) =>
            prev.map((item) => (item.localId === localId ? { ...item, status: 'error', errorText: errorMessage(err) } : item)),
          );
        });
    }
  };
  const handleRemoveOutboundItem = (localId: string) => {
    const target = outboundItemsRef.current.find((item) => item.localId === localId);
    if (!target) return;
    removedOutboundIdsRef.current.add(localId);
    if (target.previewUrl) URL.revokeObjectURL(target.previewUrl);
    if (target.serverId) void deleteConversationOutboundAttachment(id, target.serverId).catch(() => undefined);
    setOutboundItems((prev) => prev.filter((item) => item.localId !== localId));
  };
  const readyAttachmentIds = outboundItems.filter((item) => item.status === 'ready' && item.serverId).map((item) => item.serverId as string);
  const hasUploadingAttachments = outboundItems.some((item) => item.status === 'uploading');
  const hasErrorAttachments = outboundItems.some((item) => item.status === 'error');
  const send = useMutation({
    mutationFn: () => {
      const timing = takeTiming();
      for (const attId of readyAttachmentIds) inFlightOutboundServerIdsRef.current.add(attId);
      return client.conversations.reply({
        conversationId: id,
        body: text.trim(),
        ...(readyAttachmentIds.length > 0 ? { attachmentIds: readyAttachmentIds } : {}),
        lastSeenSeq: seen,
        ...from,
        activeMs: timing.activeMs,
        elapsedMs: timing.elapsedMs,
      });
    },
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch(), sentIds: [...readyAttachmentIds] }),
    onSuccess: (done, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      for (const item of outboundItemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      setOutboundItems([]);
      setMediaNotice(null);
      setText('');
      setFrom({});
      setSlashRange(null);
      setSlashHighlight(0);
      setSlashTooLong(false);
      setMovedNote(false);
      resetTimer();
      onMoved(done.seq);
      refresh();
    },
    onError: async (error, _vars, context) => {
      if (context?.sentIds) {
        for (const attId of context.sentIds) inFlightOutboundServerIdsRef.current.delete(attId);
      }
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      // A newer message exists: show it, and let the sender press Send again once they have read it.
      if (codeOf(error) === 'CONVERSATION_MOVED') {
        const fresh = await client.conversations.get({ conversationId: id }).catch(() => null);
        if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
        if (fresh) {
          queryClient.setQueryData(orpc.conversations.get.queryOptions({ input: { conversationId: id } }).queryKey, fresh);
          // `seen` stays where it was: the banner's "Đã xem" is the sender's acknowledgement, and the draft is kept until then.
          setMovedNote(true);
        }
      }
    },
  });
  const canSendReply =
    detail.reply.allowed &&
    !send.isPending &&
    !hasUploadingAttachments &&
    !hasErrorAttachments &&
    (text.trim() !== '' || readyAttachmentIds.length > 0);
  const addNote = useMutation({
    mutationFn: () =>
      client.conversations.note({
        conversationId: id,
        body: noteText.trim(),
        ...(mentionedUserIds.length > 0 ? { mentionedUserIds } : {}),
      }),
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      setNoteText('');
      setMentionedUserIds([]);
      setMentionRange(null);
      setMentionHighlight(0);
      refresh();
    },
  });
  const requestInfo = useMutation({
    mutationFn: () => client.conversations.requestInfo({ conversationId: id }),
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (sent, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      onMoved(sent.seq);
      refresh();
    },
  });
  const reason = detail.reply.reason;
  const blockedText = t(reason === 'window_closed' && detail.conversation.channel.provider === 'whatsapp' ? 'replyBlocked.window_closed_whatsapp' : `replyBlocked.${reason ?? 'not_supported'}`);
  // Past WhatsApp's 24 hours in standalone ReplyBox there is no Send button or textarea, and the reason says why (Ludy sends no paid template).
  if (!enableNotes && !detail.reply.allowed) {
    return masked ? null : <p className="rounded-xl border border-border bg-muted px-3 py-2 text-sm text-muted-foreground">{blockedText}</p>;
  }
  // Never leak blocked-channel or window status behind PaneError during transient refetch errors.
  if (masked && !detail.reply.allowed) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (activeMode === 'note') {
      if (noteText.trim() && !addNote.isPending) addNote.mutate();
      return;
    }
    if (canSendReply) send.mutate();
  };
  const showCount = activeMode === 'reply' ? shouldShowReplyCount(text.length, replyMax) : shouldShowReplyCount(noteText.length, CONVERSATION_NOTE_MAX);
  const activeMax = activeMode === 'reply' ? replyMax : CONVERSATION_NOTE_MAX;
  const activeLen = activeMode === 'reply' ? text.length : noteText.length;
  const isNearLimit = activeMax > 0 && activeLen >= Math.floor(activeMax * 0.95);
  return (
    <form
      onSubmit={submit}
      aria-label={activeMode === 'note' ? t('noteLabel') : t('replyLabel')}
      className={cn(
        'rounded-2xl border shadow-xs transition-colors focus-within:ring-2',
        activeMode === 'note'
          ? 'border-warning/40 bg-warning/5 focus-within:ring-warning/30'
          : 'border-border bg-background focus-within:ring-ring/30',
      )}
    >
      {!masked && (
        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5',
            activeMode === 'note' ? 'border-warning/25' : 'border-border/60',
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {enableNotes && (
              <SegmentedControl
                size="sm"
                value={activeMode}
                onValueChange={(next) => setComposerMode(next as 'reply' | 'note')}
                aria-label={t('composerModeLabel')}
              >
                {kind !== 'lead' && (
                  <SegmentedControlItem
                    value="reply"
                    data-testid="conversation-composer-tab-reply"
                    className={TOUCH_BUTTON}
                  >
                    {t('composerTabReply')}
                  </SegmentedControlItem>
                )}
                <SegmentedControlItem
                  value="note"
                  data-testid="conversation-composer-tab-note"
                  className={cn(TOUCH_BUTTON, activeMode === 'note' && 'text-warning')}
                >
                  {t('composerTabNote')}
                </SegmentedControlItem>
              </SegmentedControl>
            )}
            {activeMode === 'reply' && detail.reply.allowed && (
              <p className="truncate text-xs text-muted-foreground">
                {detail.conversation.kind === 'email'
                  ? detail.conversation.contact.address
                    ? t('replyEmailTo', { address: detail.conversation.contact.address })
                    : t('replyEmail')
                  : t(detail.conversation.kind === 'direct' ? 'replyPrivate' : 'replyPublic', { channel: detail.conversation.channel.displayName })}
              </p>
            )}
          </div>
          {activeMode === 'reply' && detail.reply.allowed && (
            <DraftAskTrigger detail={detail} />
          )}
        </div>
      )}
      {!masked && activeMode === 'reply' && detail.reply.allowed && (
        <>
          {detail.conversation.kind === 'email' && detail.conversation.senderUnverified && (
            <p className="border-b border-border/50 bg-warning/5 px-3 py-1.5 text-xs text-muted-foreground" data-testid="reply-unverified-note">
              {t('replyEmailUnverified')}
            </p>
          )}
          {(detail.draft || detail.suggestions.length > 0) && (
            <div className="border-b border-border/50 bg-muted/20 px-3 py-2">
              <DraftPanel
                detail={detail}
                showAskButton={false}
                onTimingSnapshot={takeTiming}
                onDraftDecided={resetTimer}
                onUse={(draft) => {
                  // A draft may keep merge placeholders (#3102, #9086): fill them in the composer before Send.
                  timerRef.current?.markActivity(Date.now());
                  setText(replyTextFor(draft.body ?? '', detail, { locale }));
                  setFrom({ draftId: draft.id });
                  setSlashRange(null);
                  setSlashHighlight(0);
                  setSlashTooLong(false);
                }}
                onUseSaved={(reply) => {
                  // Merge placeholders are substituted cleanly here before Send; missing/unlinked fields drop without raw braces.
                  timerRef.current?.markActivity(Date.now());
                  setText(replyTextFor(reply.body, detail, { locale }));
                  // The text is now the saved reply's, so it no longer began from a draft.
                  setFrom(reply.id.startsWith('optimistic-') ? {} : { savedReplyId: reply.id });
                  setSlashRange(null);
                  setSlashHighlight(0);
                  setSlashTooLong(false);
                }}
              />
            </div>
          )}
          {canInsertQuoteLink(kind) && detail.savedReplyContext?.hasActivePortalLink && (
            <ConversationPortalSuggest
              detail={detail}
              onInsert={(suggested) => {
                const next = appendQuoteMessage(textNow.current, suggested, replyMax);
                setInsertTooLong(!next.fits);
                if (!next.fits) return;
                timerRef.current?.markActivity(Date.now());
                setText(next.text);
                setFrom({});
                setSlashRange(null);
                setSlashHighlight(0);
                setSlashTooLong(false);
              }}
            />
          )}
          {installedModules()?.includes('crm') && (
            <DyHelpReplyCard
              detail={detail}
              paused={paused}
              onInsert={(suggested) => {
                const next = appendQuoteMessage(textNow.current, suggested, replyMax);
                setInsertTooLong(!next.fits);
                if (!next.fits) return false;
                timerRef.current?.markActivity(Date.now());
                setText(next.text);
                setFrom({});
                setSlashRange(null);
                setSlashHighlight(0);
                setSlashTooLong(false);
                replyInputRef.current?.focus();
                return true;
              }}
            />
          )}
        </>
      )}
      {activeMode === 'reply' && !detail.reply.allowed ? (
        <p className="px-3.5 py-3 text-xs text-muted-foreground">{blockedText}</p>
      ) : (
        <>
          <div className="relative px-3 pt-2 pb-1">
            {activeMode === 'note' && mentionRange && mentionCandidates.length > 0 && (
              <div
                id={mentionListboxId}
                role="listbox"
                aria-label={t('noteMentionListLabel')}
                data-testid="note-mention-popover"
                className="absolute right-3 bottom-full left-3 z-20 mb-1 max-h-48 overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-xs"
              >
                {mentionCandidates.map((member, idx) => {
                  const label = member.displayName ?? member.email;
                  const active = idx === mentionHighlight;
                  return (
                    <button
                      key={member.userId}
                      id={`${mentionListboxId}-opt-${member.userId}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-testid={`note-mention-option-${member.userId}`}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
                        TOUCH_BUTTON,
                        active ? 'bg-primary/10 font-medium text-foreground' : 'text-foreground hover:bg-muted/70',
                      )}
                      onMouseDown={(e) => {
                        e.preventDefault();
                      }}
                      onClick={() => pickMention(member)}
                    >
                      <span
                        aria-hidden="true"
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-warning/20 text-xs font-semibold text-warning"
                      >
                        {customerInitials(label)}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                      {member.displayName && <span className="truncate text-muted-foreground">{member.email}</span>}
                    </button>
                  );
                })}
              </div>
            )}
            {activeMode === 'note' ? (
              <>
                <Textarea
                  ref={noteInputRef}
                  aria-label={t('noteLabel')}
                  aria-expanded={Boolean(mentionRange && mentionCandidates.length > 0)}
                  aria-controls={mentionRange && mentionCandidates.length > 0 ? mentionListboxId : undefined}
                  aria-activedescendant={
                    mentionRange && mentionCandidates[mentionHighlight]
                      ? `${mentionListboxId}-opt-${mentionCandidates[mentionHighlight]!.userId}`
                      : undefined
                  }
                  rows={2}
                  maxLength={CONVERSATION_NOTE_MAX}
                  value={noteText}
                  placeholder={t('notePlaceholder')}
                  className="min-h-14 max-h-40 resize-none border-0 bg-transparent px-0 py-1 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
                  onKeyDown={(e) => {
                    if (mentionRange && mentionCandidates.length > 0) {
                      if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setMentionHighlight((prev) => (prev + 1) % mentionCandidates.length);
                        return;
                      }
                      if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setMentionHighlight((prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length);
                        return;
                      }
                      if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        const chosen = mentionCandidates[mentionHighlight] ?? mentionCandidates[0];
                        if (chosen) pickMention(chosen);
                        return;
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setMentionRange(null);
                        setMentionHighlight(0);
                        return;
                      }
                    }
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      if (noteText.trim() && !addNote.isPending) addNote.mutate();
                    }
                  }}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setNoteText(nextVal);
                    syncMentionAtCaret(nextVal, e.target.selectionStart);
                  }}
                  onClick={(e) => syncMentionAtCaret(e.currentTarget.value, e.currentTarget.selectionStart)}
                  onSelect={(e) => syncMentionAtCaret(e.currentTarget.value, e.currentTarget.selectionStart)}
                  onKeyUp={(e) => {
                    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape') {
                      return;
                    }
                    syncMentionAtCaret(e.currentTarget.value, e.currentTarget.selectionStart);
                  }}
                  data-testid="conversation-note-text"
                />
                {mentionedUserIds.length > 0 && (
                  <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="note-mention-selected">
                    {mentionedUserIds.map((uid) => {
                      const label = memberNames.get(uid) ?? t('member');
                      return (
                        <span
                          key={uid}
                          className="inline-flex items-center gap-1 rounded-md border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-foreground"
                        >
                          <span>@{label}</span>
                          <button
                            type="button"
                            aria-label={t('noteMentionRemove', { name: label })}
                            className={cn(
                              'inline-flex size-4 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-w-11 pointer-coarse:min-w-11',
                              TOUCH_BUTTON,
                            )}
                            onClick={() => setMentionedUserIds((prev) => prev.filter((idItem) => idItem !== uid))}
                          >
                            <NavIcon name="close" className="size-3" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <>
                {slashOpen && (
                  <div
                    data-testid="slash-reply-popover"
                    className="absolute right-3 bottom-full left-3 z-20 mb-1 max-h-56 overflow-x-hidden overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-sm"
                    onMouseDown={(e) => {
                      e.preventDefault();
                    }}
                  >
                    {slashHasOptions ? (
                      <>
                        <div
                          id={slashListboxId}
                          role="listbox"
                          aria-label={t('slashReply.listLabel')}
                          className="space-y-0.5"
                        >
                          {slashCandidates.map((reply, idx) => {
                            const active = idx === activeSlashIndex;
                            const preview = replyTextFor(reply.body, detail, { locale });
                            return (
                              <button
                                key={reply.id}
                                ref={(el) => {
                                  if (el) slashOptionRefs.current.set(reply.id, el);
                                  else slashOptionRefs.current.delete(reply.id);
                                }}
                                id={`${slashListboxId}-opt-${reply.id}`}
                                type="button"
                                role="option"
                                tabIndex={-1}
                                aria-selected={active}
                                data-testid={`slash-reply-option-${reply.id}`}
                                className={cn(
                                  'flex w-full min-w-0 flex-col items-start gap-0.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors',
                                  TOUCH_BUTTON,
                                  active ? 'bg-primary/10 text-foreground' : 'text-foreground hover:bg-muted/70',
                                )}
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                }}
                                onClick={() => pickSlashReply(reply)}
                              >
                                <span className="flex w-full min-w-0 items-center justify-between gap-2">
                                  <span className="min-w-0 flex-1 truncate font-medium">{reply.title}</span>
                                  {reply.keywords.length > 0 && (
                                    <span className="max-w-28 shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                                      {reply.keywords[0]}
                                    </span>
                                  )}
                                </span>
                                <span className="w-full min-w-0 truncate text-xs text-muted-foreground">{preview}</span>
                              </button>
                            );
                          })}
                        </div>
                        <p className="hidden border-t border-border/60 px-2.5 pt-1.5 pb-1 text-xs text-subtle-foreground sm:block">
                          {t('slashReply.hint')}
                        </p>
                      </>
                    ) : savedRepliesQuery.isLoading ? (
                      <p role="status" className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted-foreground" data-testid="slash-reply-loading">
                        <Spinner /> {t('slashReply.loading')}
                      </p>
                    ) : savedRepliesQuery.isError ? (
                      <p role="alert" className="px-2.5 py-2 text-xs text-destructive" data-testid="slash-reply-error">
                        {t('slashReply.loadError')}
                      </p>
                    ) : (
                      <p className="px-2.5 py-2 text-xs text-muted-foreground" data-testid="slash-reply-empty">
                        {slashRange && slashRange.query !== ''
                          ? t('slashReply.noMatch', { query: slashRange.query })
                          : t('slashReply.empty')}
                      </p>
                    )}
                  </div>
                )}
                <Textarea
                  ref={replyInputRef}
                  aria-label={t('replyLabel')}
                  role="combobox"
                  aria-haspopup="listbox"
                  aria-autocomplete="list"
                  aria-expanded={slashHasOptions}
                  aria-controls={slashHasOptions ? slashListboxId : undefined}
                  aria-activedescendant={
                    slashHasOptions && slashCandidates[activeSlashIndex]
                      ? `${slashListboxId}-opt-${slashCandidates[activeSlashIndex]!.id}`
                      : undefined
                  }
                  rows={2}
                  maxLength={replyMax}
                  value={text}
                  placeholder={t('replyPlaceholder')}
                  className="min-h-14 max-h-40 resize-none border-0 bg-transparent px-0 py-1 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
                  onFocus={() => timerRef.current?.markActivity(Date.now())}
                  onBlur={() => {
                    setSlashRange(null);
                    setSlashHighlight(0);
                  }}
                  onCompositionStart={() => {
                    slashComposingRef.current = true;
                    slashCompositionEndedAtRef.current = -Infinity;
                  }}
                  onCompositionEnd={(e) => {
                    slashComposingRef.current = false;
                    slashCompositionEndedAtRef.current = Date.now();
                    syncSlashAtCaret(e.currentTarget.value, e.currentTarget.selectionStart);
                  }}
                  onKeyDown={(e) => {
                    timerRef.current?.markActivity(Date.now());
                    if (slashOpen) {
                      if (e.key === 'Escape') {
                        const action = resolveSlashPopoverEscape({
                          isComposing: e.nativeEvent.isComposing,
                          keyCode: e.keyCode,
                          composing: slashComposingRef.current,
                          nowMs: Date.now(),
                          lastCompositionEndMs: slashCompositionEndedAtRef.current,
                        });
                        if (action === 'ignore_ime') {
                          slashCompositionEndedAtRef.current = -Infinity;
                          return;
                        }
                        e.preventDefault();
                        e.stopPropagation();
                        setSlashRange(null);
                        setSlashHighlight(0);
                        return;
                      }
                      if (slashHasOptions) {
                        if (e.key === 'ArrowDown' && !isSlashImeEvent(e, slashComposingRef.current)) {
                          e.preventDefault();
                          setSlashHighlight((prev) => (prev + 1) % slashCandidates.length);
                          return;
                        }
                        if (e.key === 'ArrowUp' && !isSlashImeEvent(e, slashComposingRef.current)) {
                          e.preventDefault();
                          setSlashHighlight((prev) => (prev - 1 + slashCandidates.length) % slashCandidates.length);
                          return;
                        }
                        if (
                          (e.key === 'Enter' || e.key === 'Tab') &&
                          !e.shiftKey &&
                          !e.metaKey &&
                          !e.ctrlKey &&
                          !e.altKey &&
                          !isSlashImeEvent(e, slashComposingRef.current)
                        ) {
                          e.preventDefault();
                          const chosen = slashCandidates[activeSlashIndex] ?? slashCandidates[0];
                          if (chosen) pickSlashReply(chosen);
                          return;
                        }
                      }
                    }
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isSlashImeEvent(e, slashComposingRef.current)) {
                      e.preventDefault();
                      if (slashOpen && (slashHasOptions || savedRepliesQuery.isLoading)) return;
                      if (canSendReply) send.mutate();
                    }
                  }}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    timerRef.current?.markActivity(Date.now());
                    setText(nextVal);
                    setInsertTooLong(false);
                    setSlashTooLong(false);
                    if (nextVal === '') {
                      setFrom({});
                      setSlashRange(null);
                      setSlashHighlight(0);
                    } else {
                      syncSlashAtCaret(nextVal, e.target.selectionStart);
                      if (Date.now() - lastMarked.current > COMPOSING_EVERY_MS) {
                        lastMarked.current = Date.now();
                        void client.conversations.composing({ conversationId: id }).catch(() => undefined);
                      }
                    }
                  }}
                  onClick={(e) => syncSlashAtCaret(e.currentTarget.value, e.currentTarget.selectionStart)}
                  onSelect={(e) => syncSlashAtCaret(e.currentTarget.value, e.currentTarget.selectionStart)}
                  onPaste={(e) => {
                    if (send.isPending) return;
                    // Spreadsheets/rich editors put both plain text and a rendered PNG on the clipboard: keep default text paste.
                    if (e.clipboardData?.getData('text/plain')) return;
                    const pasted = extractClipboardMediaFiles(e.clipboardData);
                    if (pasted.length === 0) return;
                    e.preventDefault();
                    timerRef.current?.markActivity(Date.now());
                    handlePickOutboundFiles(pasted);
                  }}
                  onKeyUp={(e) => {
                    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape') {
                      return;
                    }
                    syncSlashAtCaret(e.currentTarget.value, e.currentTarget.selectionStart);
                  }}
                  data-testid="conversation-reply-text"
                />
              </>
            )}
          </div>
          {activeMode === 'reply' && outboundItems.length > 0 && (
            <OutboundAttachmentChips items={outboundItems} disabled={send.isPending} onRemove={handleRemoveOutboundItem} />
          )}
          {(mediaNotice || insertTooLong || slashTooLong || movedNote || (send.error && !movedNote) || requestInfo.error || addNote.error) && (
            <div className="space-y-1 px-3 pb-1">
              {mediaNotice && <ErrorText>{mediaNotice}</ErrorText>}
              {insertTooLong && <ErrorText>{t('quoteTooLong', { max: String(replyMax) })}</ErrorText>}
              {slashTooLong && <ErrorText>{t('slashReply.tooLong', { max: String(replyMax) })}</ErrorText>}
              {movedNote && <p role="status" className="text-xs text-muted-foreground">{t('movedAfterSend')}</p>}
              {send.error && !movedNote && <ErrorText>{errorMessage(send.error)}</ErrorText>}
              {requestInfo.error && <ErrorText>{errorMessage(requestInfo.error)}</ErrorText>}
              {addNote.error && <ErrorText>{errorMessage(addNote.error)}</ErrorText>}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-1 pb-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {!masked && activeMode === 'reply' && detail.reply.allowed && (
                <OutboundAttachButton
                  provider={detail.conversation.channel.provider}
                  kind={kind}
                  disabled={send.isPending || hasUploadingAttachments || outboundItems.filter((item) => item.status !== 'error').length >= CONVERSATION_ATTACHMENTS_MAX}
                  onFilesPicked={handlePickOutboundFiles}
                />
              )}
              {!masked && activeMode === 'reply' && detail.reply.allowed && installedModules()?.includes('crm') && (
                <ConversationHelpInsert
                  onInsert={(snippet) => {
                    const next = appendQuoteMessage(textNow.current, snippet, replyMax);
                    setInsertTooLong(!next.fits);
                    if (!next.fits) return false;
                    setText(next.text);
                    setSlashRange(null);
                    setSlashHighlight(0);
                    setSlashTooLong(false);
                    replyInputRef.current?.focus();
                    return true;
                  }}
                />
              )}
              {!masked && activeMode === 'reply' && detail.shareInfoAllowed === true && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={cn('h-7 rounded-lg text-xs', TOUCH_BUTTON)}
                  loading={requestInfo.isPending}
                  onClick={() => requestInfo.mutate()}
                  data-testid="conversation-request-info"
                >
                  {t('shareInfo.requestButton')}
                </Button>
              )}
              <span className="hidden text-xs text-subtle-foreground sm:inline">
                {activeMode === 'note' ? t('shortcutNote') : t('shortcutSend')}
              </span>
              {showCount && (
                <p
                  aria-live="polite"
                  className={cn('text-xs tabular-nums', isNearLimit ? 'font-medium text-destructive' : 'text-warning')}
                  data-testid="conversation-reply-count"
                >
                  {t('replyCount', { left: String(Math.max(0, activeMax - activeLen)), max: String(activeMax) })}
                </p>
              )}
            </div>
            {activeMode === 'note' ? (
              <Button
                type="submit"
                size="sm"
                className={cn('h-8 rounded-lg px-3 text-xs', TOUCH_BUTTON)}
                loading={addNote.isPending}
                disabled={noteText.trim() === ''}
                data-testid="conversation-note-add"
              >
                {t('addNote')}
              </Button>
            ) : (
              <Button
                type="submit"
                size="sm"
                className={cn('h-8 rounded-lg px-3 text-xs', TOUCH_BUTTON)}
                loading={send.isPending}
                disabled={!canSendReply}
                data-testid="conversation-send"
              >
                {t(detail.conversation.kind === 'email' ? 'sendEmail' : detail.conversation.kind === 'direct' ? 'sendPrivate' : 'sendPublic')}
              </Button>
            )}
          </div>
        </>
      )}
    </form>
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
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      setText('');
      setOpen(false);
      window.setTimeout(() => {
        if (!context || isSameOrgEpoch(context.org, context.orgEpoch)) refresh();
      }, 1500);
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
