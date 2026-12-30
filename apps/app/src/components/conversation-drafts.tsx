// SPDX-License-Identifier: AGPL-3.0-only
// The sales and customer-care coworker's reply drafts and the saved replies in the conversation screens (CV8, #2310, plan docs/plan/conversations.md section 5.6). The draft is
// tainted text a model wrote from a customer's message: the screen says so, shows it beside the reply box, and a person takes it into the box,
// edits it and sends it. Nothing is sent by the coworker. Without a model, or when it gave none, the reply box works as it always did and says nothing
// alarming. The saved replies are the org's own text, matched to the customer's words and offered next to the draft.
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  contactNameOf,
  fillSavedReplyPlaceholders,
  SAVED_REPLY_BODY_MAX,
  SAVED_REPLY_BOOKING_PLACEHOLDER,
  SAVED_REPLY_COMPANY_PLACEHOLDER,
  SAVED_REPLY_DEAL_PLACEHOLDER,
  SAVED_REPLY_NAME_PLACEHOLDER,
  SAVED_REPLY_PORTAL_URL_PLACEHOLDER,
  SAVED_REPLY_KEYWORDS_MAX,
  SAVED_REPLY_TITLE_MAX,
  type ConversationDetail,
  type ConversationDraftView,
  type SavedReplyView,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { AiActionButton } from './ai-action-button.tsx';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { canInsertQuoteLink } from '../lib/quote-reply.ts';
import { ErrorText, Spinner } from './ui.tsx';
import * as apiModule from '../lib/api.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { absoluteCustomerPortalUrl, getCustomerPortalLink } from '../lib/customer-portal-session.ts';
import { formatDateTime } from '../lib/format.ts';
import type { Locale } from '../i18n/locale.ts';

function readCacheEpoch(): number {
  try {
    const qc = (apiModule as { queryClient?: unknown }).queryClient;
    if (qc && typeof qc === 'object') {
      return getCacheEpoch(qc as QueryClient);
    }
  } catch {
    // Partial vi.mock namespace proxies may omit queryClient.
  }
  return 0;
}

// Patch queryClient.clear() eagerly when present so any org-switch clear increments the epoch immediately (#9366).
readCacheEpoch();

export const activeOrg = (): string | null => {
  let fn: (() => string | null) | undefined;
  try {
    // Partial vi.mock namespace proxies throw when reading omitted optional exports such as getCurrentOrg.
    fn = (apiModule as { getCurrentOrg?: () => string | null }).getCurrentOrg;
  } catch {
    return null;
  }
  return typeof fn === 'function' ? fn() : null;
};

export const activeOrgEpoch = (): number => readCacheEpoch();

export const isSameOrgEpoch = (
  expectedOrg: string | null | undefined,
  expectedEpoch: number | undefined,
): boolean => {
  if (expectedOrg !== activeOrg()) return false;
  if (expectedEpoch !== undefined && expectedEpoch !== activeOrgEpoch()) return false;
  return true;
};

export { contactNameOf };

// The text a saved reply or a draft puts in the reply box: its words with the customer's name, company, next booking time,
// and open deal title filled as plain text so the person reads the final text before pressing Send (#3102, #9086).
export function replyTextFor(
  body: string,
  detail: ConversationDetail,
  options?: { nextBookingTime?: string | null; locale?: Locale },
): string {
  const ctx = detail.savedReplyContext;
  const bookingText =
    options?.nextBookingTime !== undefined
      ? options.nextBookingTime
      : ctx?.nextBookingAt
        ? formatDateTime(ctx.nextBookingAt, options?.locale ?? 'vi')
        : null;
  const cachedPortal =
    canInsertQuoteLink(detail.conversation.kind) && ctx?.hasActivePortalLink && detail.conversation.contact?.partyId
      ? getCustomerPortalLink(activeOrg(), detail.conversation.contact.partyId, ctx.activePortalLinkId)
      : null;
  return fillSavedReplyPlaceholders(body, {
    contactName: contactNameOf(detail.conversation.contact),
    companyName: ctx?.companyName ?? null,
    nextBookingTime: bookingText,
    openDealTitle: ctx?.openDealTitle ?? null,
    portalUrl: cachedPortal ? absoluteCustomerPortalUrl(cachedPortal.path) : null,
  });
}

const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });

// Compact AI draft trigger + on-demand coworker info popover for the unified composer toolbar (#8796).
export function DraftAskTrigger({
  detail,
}: {
  detail: ConversationDetail;
}) {
  const t = useTranslations('conversations');
  const aiOn = getConfig().aiEnabled === true;
  const draft = detail.draft;
  const last = detail.messages.at(-1);
  const answerable = last !== undefined && last.direction === 'in' && !last.removed;
  const ask = useMutation({
    mutationFn: () => client.conversations.draftRequest({ conversationId: detail.conversation.id }),
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      refresh();
    },
  });
  if (!aiOn || !answerable || draft) return null;
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="conversation-draft-toolbar">
      <span data-testid="conversation-dy-intro">
        <InfoPopover label={t('draft.introInfoLabel')} side="top" align="end" className="size-7 md:min-h-7 md:min-w-7">
          {t('draft.introInfo')}
        </InfoPopover>
      </span>
      <AiActionButton
        aiModule="conversation"
        type="button"
        size="sm"
        className={cn('h-7 gap-1.5 rounded-md px-2 text-xs text-proposal hover:bg-proposal/10 hover:text-proposal', TOUCH_BUTTON)}
        variant="ghost"
        loading={ask.isPending}
        data-testid="conversation-draft-ask"
        onClick={() => ask.mutate()}
      >
        <NavIcon name="appAi" className="size-3.5" />
        {t('draft.askShort')}
      </AiActionButton>
      {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
    </div>
  );
}

// The draft beside the reply box, the button that asks for one, and the saved replies that answer the customer's words. `onUse` takes the draft's text
// into the box (the reply that is then sent names the draft, so its length, coarse edit band and bounded timing are recorded, never the text);
// `onUseSaved` takes a saved reply's.
export function DraftPanel({
  detail,
  onUse,
  onUseSaved,
  onTimingSnapshot,
  onDraftDecided,
  showAskButton = true,
}: {
  detail: ConversationDetail;
  onUse: (draft: ConversationDraftView) => void;
  onUseSaved: (reply: SavedReplyView) => void;
  onTimingSnapshot?: (() => { activeMs: number; elapsedMs: number }) | undefined;
  onDraftDecided?: (() => void) | undefined;
  showAskButton?: boolean;
}) {
  const t = useTranslations('conversations');
  const aiOn = getConfig().aiEnabled === true;
  const draft = detail.draft;
  const last = detail.messages.at(-1);
  const answerable = last !== undefined && last.direction === 'in' && !last.removed;
  const ask = useMutation({
    mutationFn: (retry: boolean) => {
      const timing = retry ? onTimingSnapshot?.() : undefined;
      return client.conversations.draftRequest({
        conversationId: detail.conversation.id,
        ...(retry ? { retry: true } : {}),
        ...(timing ? { activeMs: timing.activeMs, elapsedMs: timing.elapsedMs } : {}),
      });
    },
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (_data, retry, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      if (retry) onDraftDecided?.();
      refresh();
    },
  });
  const discard = useMutation({
    mutationFn: (draftId: string) => {
      const timing = onTimingSnapshot?.();
      return client.conversations.draftDiscard({
        draftId,
        ...(timing ? { activeMs: timing.activeMs, elapsedMs: timing.elapsedMs } : {}),
      });
    },
    onMutate: () => ({ org: activeOrg(), orgEpoch: activeOrgEpoch() }),
    onSuccess: (_data, _vars, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      onDraftDecided?.();
      refresh();
    },
  });
  const showAsk = showAskButton && aiOn && !draft && answerable;
  if (!draft && !showAsk && detail.suggestions.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="conversation-draft-panel">
      {draft?.state === 'requested' && (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="conversation-draft-writing">
          <Spinner /> {t('draft.writing')}
        </p>
      )}
      {draft?.state === 'live' && draft.body !== null && (
        <ProposalSurface
          as="section"
          proposed
          className="space-y-2 rounded-xl p-3"
          aria-label={t('draft.title')}
          data-testid="conversation-draft"
        >
          <CoworkerAttribution
            coworker="sales"
            badgeLabel={t('draft.badge')}
            badgeTestId="conversation-draft-tainted"
            source={t('draft.hint')}
            tag="ai"
          />
          <p className="whitespace-pre-wrap break-words text-sm text-foreground" data-testid="conversation-draft-text">
            {draft.body}
          </p>
          <div className="flex flex-wrap gap-1.5">
            <Button type="button" size="sm" className={TOUCH_BUTTON} variant="outline" data-testid="conversation-draft-use" onClick={() => onUse(draft)}>
              {t('draft.use')}
            </Button>
            {aiOn && answerable && (
              <AiActionButton
                aiModule="conversation"
                type="button"
                size="sm"
                className={TOUCH_BUTTON}
                variant="ghost"
                loading={ask.isPending}
                disabled={discard.isPending}
                data-testid="conversation-draft-retry"
                onClick={() => ask.mutate(true)}
              >
                {t('draft.retry')}
              </AiActionButton>
            )}
            <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" loading={discard.isPending} disabled={ask.isPending} data-testid="conversation-draft-discard" onClick={() => discard.mutate(draft.id)}>
              {t('draft.discard')}
            </Button>
          </div>
          {(discard.error || ask.error) && <ErrorText>{errorMessage(discard.error ?? ask.error)}</ErrorText>}
        </ProposalSurface>
      )}
      {showAsk && <DraftAskTrigger detail={detail} />}
      {detail.suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" aria-label={t('draft.suggestions')} data-testid="conversation-suggestions">
          <span className="text-xs text-muted-foreground">{t('draft.suggestions')}</span>
          {detail.suggestions.map((s) => (
            <Tooltip key={s.id}>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="sm"
                    className={cn('h-7 rounded-full px-2.5 text-xs', TOUCH_BUTTON)}
                    variant="outline"
                    data-testid="conversation-suggestion"
                    onClick={() => onUseSaved(s)}
                  />
                }
              >
                {s.title}
              </TooltipTrigger>
              <TooltipContent className="max-w-xs whitespace-pre-wrap break-words">{s.body}</TooltipContent>
            </Tooltip>
          ))}
        </div>
      )}
    </div>
  );
}

export type SavedReplyDraft = { id: string | null; title: string; body: string; keywords: string };

export type QueryCacheSnapshot = Array<[QueryKey, unknown]>;
export type QueryCacheClientOps = {
  cancelQueries?: (filters: { queryKey: QueryKey; exact?: boolean }) => Promise<void>;
  getQueriesData?: (filters: { queryKey: QueryKey }) => QueryCacheSnapshot;
  getQueryData?: (key: QueryKey) => unknown;
  getQueryState?: (key: QueryKey) => { status?: string; fetchStatus?: string; dataUpdatedAt?: number; dataUpdateCount?: number } | undefined;
  setQueryData?: (key: QueryKey, updater: unknown, options?: { updatedAt?: number }) => void;
  invalidateQueries?: (filters: { queryKey: QueryKey; exact?: boolean }) => Promise<void>;
};

const snapshotOrgs = new WeakMap<QueryCacheSnapshot, string | null>();
const snapshotEpochs = new WeakMap<QueryCacheSnapshot, number>();
const snapshotCancelledFetching = new WeakMap<QueryCacheSnapshot, QueryKey[]>();

function isSnapshotOrgEpochCurrent(snapshots: QueryCacheSnapshot): boolean {
  if (!snapshotOrgs.has(snapshots) && !snapshotEpochs.has(snapshots)) return true;
  return isSameOrgEpoch(snapshotOrgs.get(snapshots), snapshotEpochs.get(snapshots));
}

export async function snapshotQueryCaches(
  prefixes: readonly QueryKey[],
  shouldInclude?: (key: QueryKey, data: unknown) => boolean,
): Promise<QueryCacheSnapshot> {
  const org = activeOrg();
  const orgEpoch = activeOrgEpoch();
  const qc = queryClient as QueryCacheClientOps;
  if (typeof qc.getQueriesData !== 'function') {
    const empty: QueryCacheSnapshot = [];
    snapshotOrgs.set(empty, org);
    snapshotEpochs.set(empty, orgEpoch);
    snapshotCancelledFetching.set(empty, []);
    return empty;
  }
  const seen = new Set<string>();
  const candidateKeys: QueryKey[] = [];
  const fallbackData = new Map<string, unknown>();
  for (const queryKey of prefixes) {
    for (const [key, data] of qc.getQueriesData({ queryKey })) {
      const id = JSON.stringify(key);
      if (seen.has(id)) continue;
      seen.add(id);
      if (data === undefined || qc.getQueryState?.(key)?.status === 'error') continue;
      if (shouldInclude && !shouldInclude(key, data)) continue;
      candidateKeys.push(key);
      fallbackData.set(id, data);
    }
  }
  const cancelledFetching = candidateKeys.filter((key) => qc.getQueryState?.(key)?.fetchStatus === 'fetching');
  if (candidateKeys.length > 0 && typeof qc.cancelQueries === 'function') {
    await Promise.all(candidateKeys.map((queryKey) => qc.cancelQueries!({ queryKey, exact: true })));
  }
  if (!isSameOrgEpoch(org, orgEpoch)) {
    const empty: QueryCacheSnapshot = [];
    snapshotOrgs.set(empty, org);
    snapshotEpochs.set(empty, orgEpoch);
    snapshotCancelledFetching.set(empty, []);
    return empty;
  }
  const out: QueryCacheSnapshot = [];
  for (const key of candidateKeys) {
    if (qc.getQueryState?.(key)?.status === 'error') continue;
    const latest = typeof qc.getQueryData === 'function' ? qc.getQueryData(key) : fallbackData.get(JSON.stringify(key));
    if (latest === undefined) continue;
    out.push([key, latest]);
  }
  snapshotOrgs.set(out, org);
  snapshotEpochs.set(out, orgEpoch);
  snapshotCancelledFetching.set(out, cancelledFetching);
  return out;
}

export function refetchCancelledSnapshots(snapshots: QueryCacheSnapshot | undefined): void {
  if (!snapshots) return;
  if (!isSnapshotOrgEpochCurrent(snapshots)) return;
  const cancelledKeys = snapshotCancelledFetching.get(snapshots);
  if (!cancelledKeys || cancelledKeys.length === 0) return;
  snapshotCancelledFetching.delete(snapshots);
  const qc = queryClient as QueryCacheClientOps;
  if (typeof qc.invalidateQueries !== 'function') return;
  for (const queryKey of cancelledKeys) {
    if (qc.getQueryState?.(queryKey)?.status === 'error') continue;
    if (typeof qc.getQueryData === 'function' && qc.getQueryData(queryKey) === undefined) continue;
    void qc.invalidateQueries({ queryKey, exact: true });
  }
}

export function restoreQueryCaches(snapshots: QueryCacheSnapshot | undefined): void {
  if (!snapshots) return;
  if (!isSnapshotOrgEpochCurrent(snapshots)) return;
  const qc = queryClient as QueryCacheClientOps;
  if (snapshots.length > 0 && typeof qc.setQueryData === 'function') {
    for (const [key, data] of snapshots) {
      if (data === undefined || qc.getQueryState?.(key)?.status === 'error') continue;
      if (typeof qc.getQueryData === 'function') {
        const current = qc.getQueryData(key);
        if (current === undefined || current === data) continue;
      }
      qc.setQueryData(key, data);
    }
  }
  refetchCancelledSnapshots(snapshots);
}

function sameSavedReplyArrays(a: readonly SavedReplyView[], b: readonly SavedReplyView[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function updateSavedRepliesCaches(
  snapshots: QueryCacheSnapshot,
  mapReplies: (replies: readonly SavedReplyView[]) => SavedReplyView[],
  mapSuggestions?: (suggestions: readonly SavedReplyView[]) => SavedReplyView[],
): void {
  if (!isSnapshotOrgEpochCurrent(snapshots)) return;
  const qc = queryClient as QueryCacheClientOps;
  if (typeof qc.setQueryData !== 'function') return;
  for (const [key, data] of snapshots) {
    if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
    if ('replies' in data && Array.isArray((data as { replies?: unknown }).replies)) {
      const prev = data as { replies: SavedReplyView[] };
      const next = mapReplies(prev.replies);
      if (!sameSavedReplyArrays(prev.replies, next)) {
        qc.setQueryData(key, { ...prev, replies: next });
      }
    } else if (mapSuggestions && 'suggestions' in data && Array.isArray((data as { suggestions?: unknown }).suggestions)) {
      const prev = data as ConversationDetail;
      const next = mapSuggestions(prev.suggestions);
      if (!sameSavedReplyArrays(prev.suggestions, next)) {
        qc.setQueryData(key, { ...prev, suggestions: next });
      }
    }
  }
}

type SavedReplyRollbackTarget =
  | { mode: 'create'; optimisticId: string }
  | { mode: 'update' | 'delete'; id: string };

function revertSavedReplyList(
  currentList: SavedReplyView[],
  snapshotList: SavedReplyView[],
  target: SavedReplyRollbackTarget,
): SavedReplyView[] {
  if (target.mode === 'create') {
    return currentList.filter((r) => r.id !== target.optimisticId);
  }
  const snapIdx = snapshotList.findIndex((r) => r.id === target.id);
  if (snapIdx < 0) return currentList;
  const prevItem = snapshotList[snapIdx]!;
  if (target.mode === 'update') {
    return currentList.map((r) => (r.id === target.id ? prevItem : r));
  }
  if (currentList.some((r) => r.id === target.id)) return currentList;
  const next = [...currentList];
  next.splice(Math.min(snapIdx, next.length), 0, prevItem);
  return next;
}

function revertSavedReplyEntry(
  snapshots: QueryCacheSnapshot | undefined,
  expectedOrg: string | null | undefined,
  expectedEpoch: number | undefined,
  target: SavedReplyRollbackTarget,
): void {
  if (!snapshots) return;
  if (!isSameOrgEpoch(expectedOrg, expectedEpoch)) return;
  if (!isSnapshotOrgEpochCurrent(snapshots)) return;
  const qc = queryClient as QueryCacheClientOps;
  if (snapshots.length > 0 && typeof qc.setQueryData === 'function') {
    for (const [key, data] of snapshots) {
      if (!data || typeof data !== 'object' || qc.getQueryState?.(key)?.status === 'error') continue;
      const current = typeof qc.getQueryData === 'function' ? qc.getQueryData(key) : data;
      if (!current || typeof current !== 'object') continue;
      if (
        'replies' in data &&
        Array.isArray((data as { replies?: unknown }).replies) &&
        'replies' in current &&
        Array.isArray((current as { replies?: unknown }).replies)
      ) {
        const prevReplies = (data as { replies: SavedReplyView[] }).replies;
        const curObj = current as { replies: SavedReplyView[] };
        const nextReplies = revertSavedReplyList(curObj.replies, prevReplies, target);
        if (!sameSavedReplyArrays(curObj.replies, nextReplies)) {
          qc.setQueryData(key, { ...curObj, replies: nextReplies });
        }
      } else if (
        'suggestions' in data &&
        Array.isArray((data as { suggestions?: unknown }).suggestions) &&
        'suggestions' in current &&
        Array.isArray((current as { suggestions?: unknown }).suggestions)
      ) {
        const prevSuggestions = (data as ConversationDetail).suggestions;
        const curDetail = current as ConversationDetail;
        const nextSuggestions = revertSavedReplyList(curDetail.suggestions, prevSuggestions, target);
        if (!sameSavedReplyArrays(curDetail.suggestions, nextSuggestions)) {
          qc.setQueryData(key, { ...curDetail, suggestions: nextSuggestions });
        }
      }
    }
  }
  refetchCancelledSnapshots(snapshots);
}

// Holds the saved-reply draft and save/delete mutations so the Inbox page can keep them alive across settings drawer close/reopen.
export function useSavedRepliesState() {
  const [editing, setEditing] = useState<SavedReplyDraft | null>(null);
  const editSessionRef = useRef(0);
  const editingIdRef = useRef<string | null>(null);
  editingIdRef.current = editing?.id ?? null;
  const editingKindRef = useRef<'add' | 'edit' | null>(null);
  const returnReplyIdRef = useRef<string | null>(null);
  const savedRepliesKey = (): QueryKey =>
    (orpc.conversations as { savedReplies?: { key?: () => QueryKey } } | undefined)?.savedReplies?.key?.() ?? [
      'conversations',
      'savedReplies',
    ];
  const detailKey = (): QueryKey =>
    (orpc.conversations as { get?: { key?: () => QueryKey } } | undefined)?.get?.key?.() ?? ['conversations', 'get'];
  const detailHasSavedReply =
    (replyId: string) =>
    (_key: QueryKey, data: unknown): boolean => {
      if (!data || typeof data !== 'object' || !('suggestions' in data)) return true;
      const suggestions = (data as { suggestions?: unknown }).suggestions;
      return Array.isArray(suggestions) && suggestions.some((s) => Boolean(s && typeof s === 'object' && (s as { id?: unknown }).id === replyId));
    };
  const reload = () => {
    void queryClient.invalidateQueries({ queryKey: savedRepliesKey() });
    // Refresh open conversation details so DraftPanel suggestions reflect updated or deleted replies at once.
    void queryClient.invalidateQueries({ queryKey: detailKey() });
  };
  type SaveArgs = { session: number; id: string | null; title: string; body: string; keywords: string[] };
  const save = useMutation({
    mutationFn: async ({ id, title, body, keywords }: SaveArgs) => {
      const input = { title, body, keywords };
      if (id) {
        await client.conversations.updateSavedReply({ id, ...input });
        return { id };
      }
      const created = (await client.conversations.createSavedReply(input)) as { id?: string } | undefined;
      return { id: created?.id ?? null };
    },
    onMutate: async ({ session, id, title, body, keywords }) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const optimisticId = id ? null : `optimistic-${session}-${Date.now()}`;
      const snapshots = await snapshotQueryCaches(
        id ? [savedRepliesKey(), detailKey()] : [savedRepliesKey()],
        id ? detailHasSavedReply(id) : undefined,
      );
      if (isSameOrgEpoch(org, orgEpoch)) {
        updateSavedRepliesCaches(
          snapshots,
          (replies) =>
            id
              ? replies.map((r) => (r.id === id ? { ...r, title, body, keywords } : r))
              : [...replies, { id: optimisticId!, title, body, keywords, useCount: 0 }],
          id ? (suggestions) => suggestions.map((s) => (s.id === id ? { ...s, title, body, keywords } : s)) : undefined,
        );
      }
      return { org, orgEpoch, snapshots, optimisticId };
    },
    onError: (_error, vars, context) => {
      if (vars.id) {
        revertSavedReplyEntry(context?.snapshots, context?.org, context?.orgEpoch, { mode: 'update', id: vars.id });
      } else if (context?.optimisticId) {
        revertSavedReplyEntry(context?.snapshots, context?.org, context?.orgEpoch, { mode: 'create', optimisticId: context.optimisticId });
      }
    },
    onSuccess: (done, { session }, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      if (context?.optimisticId && done?.id) {
        const qc = queryClient as QueryCacheClientOps;
        const current = qc.getQueriesData?.({ queryKey: savedRepliesKey() }) ?? [];
        updateSavedRepliesCaches(current, (replies) =>
          replies.map((r) => (r.id === context.optimisticId ? { ...r, id: done.id! } : r)),
        );
      }
      if (editSessionRef.current === session) setEditing(null);
      reload();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => client.conversations.deleteSavedReply({ id }),
    onMutate: async (id) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const snapshots = await snapshotQueryCaches([savedRepliesKey(), detailKey()], detailHasSavedReply(id));
      if (isSameOrgEpoch(org, orgEpoch)) {
        updateSavedRepliesCaches(
          snapshots,
          (replies) => replies.filter((r) => r.id !== id),
          (suggestions) => suggestions.filter((s) => s.id !== id),
        );
      }
      return { org, orgEpoch, snapshots };
    },
    onError: (_error, id, context) => {
      revertSavedReplyEntry(context?.snapshots, context?.org, context?.orgEpoch, { mode: 'delete', id });
    },
    onSuccess: (_data, id, context) => {
      if (context && !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      if (editingIdRef.current === id) {
        // The deleted row's Edit button is about to leave the DOM, so direct post-close focus straight to the Add button instead.
        editingKindRef.current = 'add';
        returnReplyIdRef.current = null;
        if (!save.isPending) save.reset();
        editSessionRef.current += 1;
        setEditing(null);
      }
      reload();
    },
  });
  return { editing, setEditing, editSessionRef, editingKindRef, returnReplyIdRef, save, remove };
}

export type SavedRepliesState = ReturnType<typeof useSavedRepliesState>;

export const IME_ESCAPE_GRACE_MS = 100;

export type SavedReplyEscapeAction = 'ignore_ime' | 'bubble_to_sheet' | 'cancel_form';

// Safari can dispatch compositionend right before the Escape keydown that dismissed the IME candidate window, with isComposing already false.
export function resolveSavedReplyEscape({
  isComposing,
  nowMs,
  lastCompositionEndMs,
  savePending,
}: {
  isComposing: boolean;
  nowMs: number;
  lastCompositionEndMs: number;
  savePending: boolean;
}): SavedReplyEscapeAction {
  if (isComposing || nowMs - lastCompositionEndMs < IME_ESCAPE_GRACE_MS) return 'ignore_ime';
  if (savePending) return 'bubble_to_sheet';
  return 'cancel_form';
}

// Shared read hook for the org's saved replies so SavedRepliesPanel and the Inbox `/` composer autocomplete share one cache entry (#13811).
export function useSavedRepliesQuery(enabled = true) {
  const opts = orpc.conversations?.savedReplies?.queryOptions?.({ input: {} });
  const query = useQuery({
    ...(opts ?? {
      queryKey: ['conversations', 'savedReplies', {}] as const,
      queryFn: () => Promise.resolve({ replies: [] as SavedReplyView[] }),
    }),
    enabled: Boolean(opts) && enabled,
  });
  const data: unknown = query.data;
  const replies: readonly SavedReplyView[] =
    data && typeof data === 'object' && 'replies' in data && Array.isArray((data as { replies?: unknown }).replies)
      ? (data as { replies: SavedReplyView[] }).replies
      : [];
  return {
    replies,
    isLoading: Boolean(opts) && enabled && query.isLoading,
    isError: Boolean(opts) && enabled && query.isError,
    error: query.error,
    available: Boolean(opts),
  };
}

// The org's saved replies: a list with an edit form. Every member reads them; owners, admins and members write them.
export function SavedRepliesPanel({ canWrite, state }: { canWrite: boolean; state: SavedRepliesState }) {
  const t = useTranslations('conversations');
  const list = useQuery(orpc.conversations.savedReplies.queryOptions({ input: {} }));
  const { editing, setEditing, editSessionRef, editingKindRef, returnReplyIdRef, save, remove } = state;
  const editingKey = editing ? (editing.id ?? '__new__') : null;
  const titleInputRef = useRef<HTMLInputElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const compositionEndedAtRef = useRef(-Infinity);
  const wasEditingRef = useRef(false);
  const pendingReturnRef = useRef<{ kind: 'add' | 'edit' | null; replyId: string | null } | null>(null);
  // Restore focus synchronously on commit so FloatingFocusManager (restoreFocus: "popup") never sees activeElement === body
  // when the editing input unmounts, and keep the return target until the destination button is enabled (#3673).
  useLayoutEffect(() => {
    if (editingKey !== null) {
      wasEditingRef.current = true;
      pendingReturnRef.current = null;
      titleInputRef.current?.focus();
      return;
    }
    if (wasEditingRef.current) {
      wasEditingRef.current = false;
      pendingReturnRef.current = { kind: editingKindRef.current, replyId: returnReplyIdRef.current };
      editingKindRef.current = null;
      returnReplyIdRef.current = null;
    }
    const pending = pendingReturnRef.current;
    if (!pending) return;
    const target =
      pending.kind === 'add'
        ? addButtonRef.current
        : (pending.replyId ? editButtonRefs.current.get(pending.replyId) : null) ?? addButtonRef.current;
    if (!target?.isConnected || target.disabled) return;
    pendingReturnRef.current = null;
    target.focus();
  }, [editingKey, editingKindRef, returnReplyIdRef, save.isPending, remove.isPending, remove.variables]);
  const deletingCurrent = Boolean(editing?.id && remove.isPending && remove.variables === editing.id);
  const formLocked = save.isPending || deletingCurrent;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (formLocked || !editing) return;
    const title = editing.title.trim();
    const body = editing.body.trim();
    if (title === '' || body === '') return;
    const keywords = editing.keywords.split(',').map((k) => k.trim()).filter((k) => k !== '');
    save.mutate({ session: editSessionRef.current, id: editing.id, title, body, keywords });
  };
  const cancelEdit = () => {
    if (formLocked) return;
    save.reset();
    editSessionRef.current += 1;
    setEditing(null);
  };
  return (
    <section className="space-y-3" aria-label={t('saved.title')} data-testid="saved-replies">
      <div className="flex items-center gap-1.5">
        <p className="text-sm font-medium text-foreground">{t('saved.title')}</p>
        <InfoPopover label={t('saved.title')} title={t('saved.title')} side="bottom" align="start">
          <div className="space-y-1.5 text-xs">
            <p>{t('saved.hint')}</p>
            <p data-testid="saved-reply-name-hint">
              {t('saved.nameHint', { placeholder: SAVED_REPLY_NAME_PLACEHOLDER })}
            </p>
            <p data-testid="saved-reply-merge-hint">
              {t('saved.mergeHint', {
                company: SAVED_REPLY_COMPANY_PLACEHOLDER,
                booking: SAVED_REPLY_BOOKING_PLACEHOLDER,
                deal: SAVED_REPLY_DEAL_PLACEHOLDER,
                portal: SAVED_REPLY_PORTAL_URL_PLACEHOLDER,
              })}
            </p>
          </div>
        </InfoPopover>
      </div>
      {list.isError && <ErrorText>{errorMessage(list.error)}</ErrorText>}
      {list.data && list.data.replies.length === 0 && !editing && <p className="text-sm text-muted-foreground">{t('saved.empty')}</p>}
      <ul className="space-y-2">
        {list.data?.replies.map((r) => (
          <li key={r.id} className="space-y-1 rounded-md border border-border p-2 text-sm" data-testid="saved-reply">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">{r.title}</span>
              <span className="text-xs text-muted-foreground">{t('saved.used', { count: String(r.useCount) })}</span>
            </div>
            <p className="whitespace-pre-wrap break-words text-muted-foreground">{r.body}</p>
            {r.keywords.length > 0 && <p className="text-xs text-subtle-foreground">{t('saved.keywordsLine', { keywords: r.keywords.join(', ') })}</p>}
            {canWrite && (
              <div className="flex gap-2">
                <Button
                  ref={(el) => {
                    if (el) editButtonRefs.current.set(r.id, el);
                    else editButtonRefs.current.delete(r.id);
                  }}
                  type="button"
                  size="sm"
                  className={TOUCH_BUTTON}
                  variant="ghost"
                  disabled={r.id.startsWith('optimistic-') || save.isPending || (remove.isPending && remove.variables === r.id)}
                  onClick={() => {
                    if (r.id.startsWith('optimistic-') || save.isPending || (remove.isPending && remove.variables === r.id)) return;
                    save.reset();
                    editSessionRef.current += 1;
                    editingKindRef.current = 'edit';
                    returnReplyIdRef.current = r.id;
                    setEditing({ id: r.id, title: r.title, body: r.body, keywords: r.keywords.join(', ') });
                  }}
                >
                  {t('saved.edit')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className={TOUCH_BUTTON}
                  variant="ghost"
                  disabled={r.id.startsWith('optimistic-') || save.isPending || remove.isPending}
                  loading={remove.isPending && remove.variables === r.id}
                  onClick={() => {
                    if (!r.id.startsWith('optimistic-') && !save.isPending && !remove.isPending) remove.mutate(r.id);
                  }}
                >
                  {t('saved.delete')}
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
      {canWrite && !editing && (
        <Button
          ref={addButtonRef}
          type="button"
          size="sm"
          className={TOUCH_BUTTON}
          variant="outline"
          data-testid="saved-reply-add"
          disabled={save.isPending}
          onClick={() => {
            if (save.isPending) return;
            save.reset();
            editSessionRef.current += 1;
            editingKindRef.current = 'add';
            returnReplyIdRef.current = null;
            setEditing({ id: null, title: '', body: '', keywords: '' });
          }}
        >
          {t('saved.add')}
        </Button>
      )}
      {canWrite && editing && (
        <form
          onSubmit={submit}
          onCompositionStart={() => {
            compositionEndedAtRef.current = -Infinity;
          }}
          onCompositionEnd={() => {
            compositionEndedAtRef.current = Date.now();
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            const action = resolveSavedReplyEscape({
              isComposing: e.nativeEvent.isComposing,
              nowMs: Date.now(),
              lastCompositionEndMs: compositionEndedAtRef.current,
              savePending: formLocked,
            });
            if (action === 'ignore_ime') {
              compositionEndedAtRef.current = -Infinity;
              e.stopPropagation();
              e.nativeEvent.stopPropagation();
              return;
            }
            // When saving or deleting the active reply is pending, let Escape bubble to the Sheet so slow/offline requests never trap keyboard focus.
            if (action === 'bubble_to_sheet') return;
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopPropagation();
            cancelEdit();
          }}
          className="space-y-2 rounded-md border border-border p-3"
          data-testid="saved-reply-form"
        >
          <Label htmlFor="saved-title">{t('saved.titleLabel')}</Label>
          <Input ref={titleInputRef} id="saved-title" readOnly={formLocked} maxLength={SAVED_REPLY_TITLE_MAX} value={editing.title} onChange={(e) => { if (!formLocked) setEditing({ ...editing, title: e.target.value }); }} />
          <Label htmlFor="saved-body">{t('saved.bodyLabel')}</Label>
          <Textarea id="saved-body" rows={3} readOnly={formLocked} maxLength={SAVED_REPLY_BODY_MAX} value={editing.body} onChange={(e) => { if (!formLocked) setEditing({ ...editing, body: e.target.value }); }} />
          <Label htmlFor="saved-keywords">{t('saved.keywordsLabel')}</Label>
          <Input id="saved-keywords" readOnly={formLocked} aria-describedby="saved-keywords-hint" value={editing.keywords} placeholder={t('saved.keywordsPlaceholder')} onChange={(e) => { if (!formLocked) setEditing({ ...editing, keywords: e.target.value }); }} />
          <p id="saved-keywords-hint" className="text-xs text-subtle-foreground">{t('saved.keywordsHint', { max: String(SAVED_REPLY_KEYWORDS_MAX) })}</p>
          <div className="flex gap-2">
            <Button type="submit" size="sm" className={TOUCH_BUTTON} loading={save.isPending} disabled={formLocked || editing.title.trim() === '' || editing.body.trim() === ''} data-testid="saved-reply-save">
              {t('saved.save')}
            </Button>
            <Button type="button" size="sm" className={TOUCH_BUTTON} variant="ghost" disabled={formLocked} onClick={cancelEdit}>
              {t('cancel')}
            </Button>
          </div>
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
        </form>
      )}
      {save.error && !editing && <ErrorText>{errorMessage(save.error)}</ErrorText>}
    </section>
  );
}

export function SavedRepliesManager({ canWrite }: { canWrite: boolean }) {
  const state = useSavedRepliesState();
  return <SavedRepliesPanel canWrite={canWrite} state={state} />;
}

export function useAutoDraftState() {
  return useMutation({
    mutationFn: async (autoDraft: boolean) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.setAutoDraft({ autoDraft });
      return { org, orgEpoch, autoDraft };
    },
    onSuccess: async ({ org, orgEpoch, autoDraft }) => {
      // Do not cancel or write org B's (or a later org A epoch's) cache if the user switched orgs before org A's request resolved (#9366).
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ['conversation-intents'] }),
        queryClient.cancelQueries({ queryKey: ['conversation-contact-matches'] }),
      ]);
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      const autoDraftKey = orpc.conversations?.autoDraft?.queryOptions?.({ input: {} }).queryKey;
      if (autoDraftKey) queryClient.setQueryData(autoDraftKey, { autoDraft });
      if (!autoDraft) {
        // Purge cached AI intent and AI-ranked contact suggestions so stale AI order/badges vanish without waiting for another fetch.
        queryClient.removeQueries({ queryKey: ['conversation-intents'] });
        queryClient.removeQueries({ queryKey: ['conversation-contact-matches'] });
      } else {
        void queryClient.invalidateQueries({ queryKey: ['conversation-intents'] });
        void queryClient.invalidateQueries({ queryKey: ['conversation-contact-matches'] });
      }
      void queryClient.invalidateQueries({ queryKey: orpc.conversations.autoDraft.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.conversations.get.key() });
    },
  });
}

// Whether the coworker drafts when a new conversation arrives: every member sees the switch, owners and admins change it. A customer's message goes to the
// deployment's AI endpoint for a draft, which the hint says.
export function AutoDraftControl({ isAdmin, set }: { isAdmin: boolean; set: ReturnType<typeof useAutoDraftState> }) {
  const t = useTranslations('conversations');
  const aiOn = getConfig().aiEnabled === true;
  const current = useQuery({ ...orpc.conversations.autoDraft.queryOptions({ input: {} }), enabled: aiOn });
  if (!aiOn || !current.data) return null;
  return (
    <section className="space-y-1 text-sm" aria-label={t('autoDraft.label')} data-testid="auto-draft">
      <label className="flex min-h-6 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-2">
        <Checkbox checked={current.data.autoDraft} disabled={!isAdmin || set.isPending} data-testid="auto-draft-toggle" aria-label={t('autoDraft.label')} onCheckedChange={(on) => set.mutate(on === true)} />
        <span className="font-medium text-foreground">{t('autoDraft.label')}</span>
      </label>
      <p className="text-xs text-subtle-foreground">{t('autoDraft.hint')}</p>
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </section>
  );
}

export function AutoDraftSetting({ isAdmin }: { isAdmin: boolean }) {
  const set = useAutoDraftState();
  return <AutoDraftControl isAdmin={isAdmin} set={set} />;
}

export function useAutoAttachmentAiState() {
  return useMutation({
    mutationFn: async (autoAttachmentAi: boolean) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.setAutoAttachmentAi({ autoAttachmentAi });
      return { org, orgEpoch, autoAttachmentAi };
    },
    onSuccess: async ({ org, orgEpoch, autoAttachmentAi }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      const key = orpc.conversations?.autoAttachmentAi?.queryOptions?.({ input: {} }).queryKey;
      if (key) queryClient.setQueryData(key, { autoAttachmentAi });
      const autoKey = orpc.conversations?.autoAttachmentAi?.key?.();
      if (autoKey) void queryClient.invalidateQueries({ queryKey: autoKey });
      const getKey = orpc.conversations?.get?.key?.();
      if (getKey) void queryClient.invalidateQueries({ queryKey: getKey });
    },
  });
}

// Whether voice notes and PDF/Office customer files are transcribed/summarized automatically on arrival (#9833).
export function AutoAttachmentAiControl({ isAdmin, set }: { isAdmin: boolean; set: ReturnType<typeof useAutoAttachmentAiState> }) {
  const t = useTranslations('conversations');
  const aiOn = getConfig().aiEnabled === true;
  const opts = orpc.conversations?.autoAttachmentAi?.queryOptions?.({ input: {} });
  const current = useQuery({
    ...(opts ?? { queryKey: ['conversations', 'autoAttachmentAi'] as const, queryFn: () => Promise.resolve(undefined as { autoAttachmentAi: boolean } | undefined) }),
    enabled: aiOn,
  });
  if (!aiOn || !current.data) return null;
  return (
    <section className="space-y-1 text-sm" aria-label={t('autoAttachmentAi.label')} data-testid="auto-attachment-ai">
      <label className="flex min-h-6 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-2">
        <Checkbox
          checked={current.data.autoAttachmentAi}
          disabled={!isAdmin || set.isPending}
          data-testid="auto-attachment-ai-toggle"
          aria-label={t('autoAttachmentAi.label')}
          onCheckedChange={(on) => set.mutate(on === true)}
        />
        <span className="font-medium text-foreground">{t('autoAttachmentAi.label')}</span>
      </label>
      <p className="text-xs text-subtle-foreground">{t('autoAttachmentAi.hint')}</p>
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </section>
  );
}
