// SPDX-License-Identifier: AGPL-3.0-only
// Thread side panel and object-linked thread view for Ludy Messenger (#9639, Refs #9274).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  MessengerMentionCandidatesResult,
  MessengerMessageListResult,
  MessengerMessageView,
  ProjectMessengerCardPreviewCard,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import type { AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { buildOptimisticMessage, isSameMessageSenderGroup, objectRecordPath } from '../../lib/messenger.ts';
import { SAFETY_POLL_MS, pollEvery } from '../../lib/stream-hook.ts';
import { toast } from '../../lib/toast.ts';
import { MessengerComposer } from './message-composer.tsx';
import { MessengerMessageItem } from './message-item.tsx';
import type { MessengerProfileSubject } from './profile-popover.tsx';

export interface MessengerThreadPanelProps {
  embedded?: boolean | undefined;
  slug: string;
  channelId: string;
  channelName: string;
  parentMessage: MessengerMessageView;
  gmName: string;
  currentUserId: string | undefined;
  currentUserDisplayName?: string | null | undefined;
  memberNames: ReadonlyMap<string, string>;
  memberProfiles?: ReadonlyMap<string, MessengerProfileSubject> | undefined;
  mentionCandidates?: MessengerMentionCandidatesResult | undefined;
  onMentionQueryChange?: ((query: string) => void) | undefined;
  canApprove: boolean;
  isOrgAdmin?: boolean | undefined;
  canManageCoworkers?: boolean | undefined;
  canSend: boolean;
  canCreateTask?: boolean | undefined;
  canSaveNote?: boolean | undefined;
  canPackageThread?: boolean | undefined;
  projectsEnabled?: boolean | undefined;
  cardPreviews?: ReadonlyMap<string, ProjectMessengerCardPreviewCard | null> | undefined;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiStatus: AiAvailabilityStatus;
  live: boolean;
  highlightedMessageId?: string | null | undefined;
  highlightSeq?: number | undefined;
  onHighlightTargetRendered?: ((messageId: string) => void) | undefined;
  onHighlightTargetMissing?: ((messageId: string) => void) | undefined;
  onClose: () => void;
  onOpenProfile?: ((subject: MessengerProfileSubject) => void) | undefined;
  onStartDm?: ((userId: string) => void) | undefined;
  onToggleReaction: (messageId: string, emoji: string) => void;
  onCreateTask?: ((message: MessengerMessageView) => void) | undefined;
  onSaveThreadNote?: ((rootMessageId: string) => void) | undefined;
  onOpenVyPackager?: ((rootMessageId: string) => void) | undefined;
  onThreadRepliesChange?: ((replies: readonly MessengerMessageView[]) => void) | undefined;
  onEditMessage: (messageId: string, body: string) => void;
  onDeleteMessage: (messageId: string) => void;
  onApprovalDecided: (outcome: 'approved' | 'rejected', title: string) => void;
  onReplySent: () => void;
}

export function MessengerThreadPanel({
  embedded = false,
  slug,
  channelId,
  channelName,
  parentMessage,
  gmName,
  currentUserId,
  currentUserDisplayName,
  memberNames,
  memberProfiles,
  mentionCandidates,
  onMentionQueryChange,
  canApprove,
  isOrgAdmin,
  canManageCoworkers = false,
  canSend,
  canCreateTask = false,
  canSaveNote = false,
  canPackageThread = false,
  projectsEnabled = false,
  cardPreviews,
  canUseVy,
  permissionsLoaded,
  aiStatus,
  live,
  highlightedMessageId = null,
  highlightSeq = 0,
  onHighlightTargetRendered,
  onHighlightTargetMissing,
  onClose,
  onOpenProfile,
  onStartDm,
  onToggleReaction,
  onCreateTask,
  onSaveThreadNote,
  onOpenVyPackager,
  onThreadRepliesChange,
  onEditMessage,
  onDeleteMessage,
  onApprovalDecided,
  onReplySent,
}: MessengerThreadPanelProps) {
  const t = useTranslations('messenger.thread');
  const tMsg = useTranslations('messenger.message');
  const tComposer = useTranslations('messenger.composer');
  const tObj = useTranslations('messenger.objectTypes');
  const tCh = useTranslations('messenger.channel');
  const tVyPackager = useTranslations('messenger.vyPackager');
  const [replyPrefill, setReplyPrefill] = useState<{
    parentMessageId: string;
    text: string;
    seq: number;
  } | null>(null);
  const threadScrollRef = useRef<HTMLDivElement>(null);
  const handledHighlightKeyRef = useRef<string | null>(null);
  const reportedMissingKeyRef = useRef<string | null>(null);

  const threadQueryOptions = orpc.messenger.messageList.queryOptions({
    input: { channelId, parentMessageId: parentMessage.id, limit: 100 },
  });

  const repliesQuery = useQuery({
    ...threadQueryOptions,
    refetchInterval: pollEvery(live, 15_000, SAFETY_POLL_MS),
  });

  const sendReply = useMutation(
    orpc.messenger.messageSend.mutationOptions({
      onMutate: async (variables) => {
        await queryClient.cancelQueries({ queryKey: threadQueryOptions.queryKey });
        const previous = queryClient.getQueryData<MessengerMessageListResult>(
          threadQueryOptions.queryKey,
        );
        const optimistic: MessengerMessageView = {
          ...buildOptimisticMessage({
            tempId: `optimistic-${Date.now()}`,
            channelId: variables.channelId,
            parentMessageId: variables.parentMessageId,
            body: variables.body,
            authorUserId: currentUserId ?? null,
          }),
          mentions: variables.mentions ?? [],
        };
        queryClient.setQueryData<MessengerMessageListResult>(threadQueryOptions.queryKey, (old) => ({
          items: [...(old?.items ?? []), optimistic],
          nextCursor: old?.nextCursor ?? null,
          hasMore: old?.hasMore ?? false,
        }));
        return { previous };
      },
      onError: (_err, _vars, ctx) => {
        if (ctx?.previous !== undefined) {
          queryClient.setQueryData(threadQueryOptions.queryKey, ctx.previous);
        }
        toast(tMsg('sendFailed'), 'error');
      },
      onSuccess: (result) => {
        onReplySent();
        const dispatches =
          result.coworkerDispatches && result.coworkerDispatches.length > 0
            ? result.coworkerDispatches
            : result.vyDispatch.status !== 'none'
              ? [{ coworkerKey: 'gm' as const, displayName: gmName, status: result.vyDispatch.status, replyMessageId: result.vyDispatch.replyMessageId, note: result.vyDispatch.note }]
              : [];
        for (const entry of dispatches) {
          if (entry.status === 'proposal_created') {
            toast(tComposer('coworkerProposalCreated', { name: entry.displayName }), 'success');
          } else if (entry.status === 'unhired') {
            toast(tComposer('coworkerUnhiredNotice', { name: entry.displayName }));
          } else if (entry.status === 'disabled') {
            toast(tComposer('vyDispatchDisabled', { name: entry.displayName }));
          } else if (entry.status === 'budget_exhausted') {
            toast(tComposer('vyDispatchBudget', { name: entry.displayName }));
          } else if (entry.status === 'kill_switched') {
            toast(tComposer('vyDispatchKillSwitched'));
          } else if (entry.status === 'not_allowed') {
            toast(tComposer('vyDispatchNotAllowed', { name: entry.displayName }), 'error');
          } else if (entry.status === 'failed') {
            toast(tComposer('vyDispatchFailed', { name: entry.displayName }), 'error');
          }
        }
      },
      onSettled: async () => {
        await queryClient.invalidateQueries({
          predicate: (q) => Array.isArray(q.queryKey[0]) && q.queryKey[0].join('.') === 'messenger.messageList',
        });
      },
    }),
  );

  const replies = useMemo(
    () => (repliesQuery.data?.items ?? []).toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [repliesQuery.data?.items],
  );

  useEffect(() => {
    onThreadRepliesChange?.(replies);
    return () => {
      onThreadRepliesChange?.([]);
    };
  }, [replies, onThreadRepliesChange]);

  useEffect(() => {
    if (!highlightedMessageId || !/^[a-zA-Z0-9_-]+$/.test(highlightedMessageId)) {
      handledHighlightKeyRef.current = null;
      reportedMissingKeyRef.current = null;
      return;
    }
    const scrollKey = `${parentMessage.id}:${highlightedMessageId}:${highlightSeq}`;
    if (handledHighlightKeyRef.current === scrollKey) return;
    const container = threadScrollRef.current;
    if (!container) return;
    const target = container.querySelector(`[data-testid="messenger-message-${highlightedMessageId}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      handledHighlightKeyRef.current = scrollKey;
      const reduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
      onHighlightTargetRendered?.(highlightedMessageId);
      return;
    }
    if (
      !repliesQuery.isPending &&
      !repliesQuery.isFetching &&
      !repliesQuery.isError &&
      highlightedMessageId !== parentMessage.id &&
      !replies.some((r) => r.id === highlightedMessageId) &&
      reportedMissingKeyRef.current !== scrollKey
    ) {
      reportedMissingKeyRef.current = scrollKey;
      onHighlightTargetMissing?.(highlightedMessageId);
    }
  }, [
    highlightedMessageId,
    highlightSeq,
    parentMessage.id,
    replies,
    repliesQuery.isPending,
    repliesQuery.isFetching,
    repliesQuery.isError,
    onHighlightTargetRendered,
    onHighlightTargetMissing,
  ]);

  const Container = embedded ? 'div' : 'aside';
  return (
    <Container
      aria-label={embedded ? undefined : t('title')}
      className={
        embedded
          ? 'flex h-full min-h-0 flex-col bg-background'
          : 'flex h-full min-h-0 flex-col border-l border-border/70 bg-card/30'
      }
      data-testid="messenger-thread-panel"
    >
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3">
        <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{t('title')}</h2>
        <div className="flex shrink-0 items-center gap-1">
          {canPackageThread && onOpenVyPackager ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenVyPackager(parentMessage.id)}
              aria-label={tVyPackager('trigger')}
              className="min-h-11 gap-1 px-2 text-xs motion-reduce:transition-none md:min-h-8"
              data-testid="messenger-thread-vy-packager-trigger"
            >
              <ProjectIcon name="sparkles" className="size-3.5 shrink-0 text-proposal" />
              <span className="hidden sm:inline">{tVyPackager('trigger')}</span>
            </Button>
          ) : null}
          {canSaveNote && onSaveThreadNote ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onSaveThreadNote(parentMessage.id)}
              aria-label={t('saveAsNote')}
              className="min-h-11 gap-1 px-2 text-xs motion-reduce:transition-none md:min-h-8"
              data-testid="messenger-thread-save-note-trigger"
            >
              <NavIcon name="notes" className="size-3.5 shrink-0" />
              <span className="hidden sm:inline">{t('saveAsNote')}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClose}
            aria-label={t('close')}
            className="min-h-11 min-w-11 px-2.5 text-xs motion-reduce:transition-none md:min-h-8 md:min-w-8"
            data-testid="messenger-thread-close"
          >
            ✕
          </Button>
        </div>
      </header>

      {parentMessage.objectType && parentMessage.objectId ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border/60 px-3 py-1.5">
          <Badge variant="outline" className="px-1.5 py-0 text-xs">
            {t('objectBanner', { type: tObj(parentMessage.objectType) })}
          </Badge>
          <Link
            to={objectRecordPath(slug, parentMessage.objectType, parentMessage.objectId) as never}
            className="text-xs text-link hover:underline"
          >
            {tCh('objectLinkLabel')}
          </Link>
        </div>
      ) : null}

      <div ref={threadScrollRef} className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="border-b border-border/60 pb-3">
          <MessengerMessageItem
            slug={slug}
            message={parentMessage}
            gmName={gmName}
            currentUserId={currentUserId}
            currentUserDisplayName={currentUserDisplayName}
            memberNames={memberNames}
            memberProfiles={memberProfiles}
            coworkers={mentionCandidates?.coworkers}
            canApprove={canApprove}
            isOrgAdmin={isOrgAdmin}
            canManageCoworkers={canManageCoworkers}
            canReact={canSend}
            canModify={canSend}
            canCreateTask={canCreateTask}
            projectsEnabled={projectsEnabled}
            cardPreviews={cardPreviews}
            highlighted={highlightedMessageId === parentMessage.id}
            hideThreadButton
            onToggleReaction={onToggleReaction}
            onCreateTask={onCreateTask}
            onEditMessage={onEditMessage}
            onDeleteMessage={onDeleteMessage}
            onApprovalDecided={onApprovalDecided}
            onOpenProfile={onOpenProfile}
            onStartDm={onStartDm}
            onAppCardReplyPrompt={(promptText) =>
              setReplyPrefill((prev) => ({
                parentMessageId: parentMessage.id,
                text: promptText,
                seq: (prev?.seq ?? 0) + 1,
              }))
            }
          />
        </div>

        <div className="mt-3 space-y-0.5">
          {repliesQuery.isPending ? (
            <RowsSkeleton />
          ) : repliesQuery.error ? (
            <ErrorText>{errorMessage(repliesQuery.error)}</ErrorText>
          ) : replies.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">{t('empty')}</p>
          ) : (
            replies.map((reply, idx) => (
              <MessengerMessageItem
                key={reply.id}
                slug={slug}
                message={reply}
                gmName={gmName}
                currentUserId={currentUserId}
                currentUserDisplayName={currentUserDisplayName}
                memberNames={memberNames}
                memberProfiles={memberProfiles}
                coworkers={mentionCandidates?.coworkers}
                compact={isSameMessageSenderGroup(idx > 0 ? replies[idx - 1] : null, reply)}
                highlighted={highlightedMessageId === reply.id}
                canApprove={canApprove}
                isOrgAdmin={isOrgAdmin}
                canManageCoworkers={canManageCoworkers}
                canReact={canSend}
                canModify={canSend}
                canCreateTask={canCreateTask}
                projectsEnabled={projectsEnabled}
                cardPreviews={cardPreviews}
                hideThreadButton
                onToggleReaction={onToggleReaction}
                onCreateTask={onCreateTask}
                onEditMessage={onEditMessage}
                onDeleteMessage={onDeleteMessage}
                onApprovalDecided={onApprovalDecided}
                onOpenProfile={onOpenProfile}
                onStartDm={onStartDm}
                onAppCardReplyPrompt={(promptText) =>
                  setReplyPrefill((prev) => ({
                    parentMessageId: parentMessage.id,
                    text: promptText,
                    seq: (prev?.seq ?? 0) + 1,
                  }))
                }
              />
            ))
          )}
        </div>
      </div>

      <MessengerComposer
        key={parentMessage.id}
        channelId={channelId}
        orgSlug={slug}
        channelName={channelName}
        placeholderOverride={t('placeholder')}
        gmName={gmName}
        canUseVy={canUseVy}
        permissionsLoaded={permissionsLoaded}
        aiStatus={aiStatus}
        mentionCandidates={mentionCandidates}
        onMentionQueryChange={onMentionQueryChange}
        currentUserId={currentUserId}
        disabled={!canSend}
        sending={sendReply.isPending}
        prefillDraft={replyPrefill && replyPrefill.parentMessageId === parentMessage.id ? replyPrefill : null}
        testIdPrefix="messenger-thread-composer"
        onSend={(body, mentions, attachmentFileIds, clientIdempotencyKey) => {
          setReplyPrefill(null);
          return sendReply.mutateAsync({
            channelId,
            parentMessageId: parentMessage.id,
            body,
            ...(mentions && mentions.length > 0 ? { mentions } : {}),
            ...(attachmentFileIds && attachmentFileIds.length > 0 ? { attachmentFileIds } : {}),
            clientIdempotencyKey:
              clientIdempotencyKey ??
              (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                ? crypto.randomUUID()
                : `reply-${Date.now()}`),
          });
        }}
      />
    </Container>
  );
}
