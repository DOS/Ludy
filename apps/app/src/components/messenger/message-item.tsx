// SPDX-License-Identifier: AGPL-3.0-only
// Single message row for Ludy Messenger (#9639, Refs #9274):
// renders sender identity (human, Vy AI coworker, or system), body, inline Approval Card,
// object-linked record badge, reactions, edit/delete controls, and thread reply button.
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerMessageView, ProjectMessengerCardPreviewCard } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import {
  MESSENGER_QUICK_REACTIONS,
  cardPreviewKey,
  extractProjectTaskRefsFromMessage,
  isOptimisticMessageId,
  objectRecordPath,
} from '../../lib/messenger.ts';
import { MessengerAppCard } from './app-card.tsx';
import { MessengerApprovalCard } from './approval-card.tsx';
import { MessengerRecordPreviewCard } from './record-preview-card.tsx';

export interface MessengerMessageItemProps {
  slug: string;
  message: MessengerMessageView;
  gmName: string;
  currentUserId: string | undefined;
  memberNames: ReadonlyMap<string, string>;
  canApprove: boolean;
  canReact?: boolean | undefined;
  canModify?: boolean | undefined;
  canCreateTask?: boolean | undefined;
  projectsEnabled?: boolean | undefined;
  cardPreviews?: ReadonlyMap<string, ProjectMessengerCardPreviewCard | null> | undefined;
  hideThreadButton?: boolean | undefined;
  onToggleReaction: (messageId: string, emoji: string) => void;
  onOpenThread?: ((message: MessengerMessageView) => void) | undefined;
  onCreateTask?: ((message: MessengerMessageView) => void) | undefined;
  onEditMessage?: ((messageId: string, body: string) => void) | undefined;
  onDeleteMessage?: ((messageId: string) => void) | undefined;
  onApprovalDecided?: ((outcome: 'approved' | 'rejected', title: string) => void) | undefined;
  onAppCardReplyPrompt?: ((promptText: string) => void) | undefined;
}

export function MessengerMessageItem({
  slug,
  message,
  gmName,
  currentUserId,
  memberNames,
  canApprove,
  canReact = true,
  canModify = true,
  canCreateTask = false,
  projectsEnabled = false,
  cardPreviews,
  hideThreadButton = false,
  onToggleReaction,
  onOpenThread,
  onCreateTask,
  onEditMessage,
  onDeleteMessage,
  onApprovalDecided,
  onAppCardReplyPrompt,
}: MessengerMessageItemProps) {
  const t = useTranslations('messenger.message');
  const tObj = useTranslations('messenger.objectTypes');
  const tCh = useTranslations('messenger.channel');
  const f = useFormat();

  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.body);
  const [showPicker, setShowPicker] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const optimistic = isOptimisticMessageId(message.id);
  const isDeleted = message.deletedAt !== null;
  const recordRefs = useMemo(
    () => (projectsEnabled && !isDeleted ? extractProjectTaskRefsFromMessage(message, undefined, slug) : []),
    [projectsEnabled, isDeleted, message, slug],
  );
  const objectHandledByCard =
    projectsEnabled &&
    (message.objectType === 'project' || message.objectType === 'task') &&
    message.objectId !== null &&
    recordRefs.some((ref) => ref.kind === message.objectType && ref.id === message.objectId?.toLowerCase());
  const isVy = message.senderKind === 'vy';
  const isSystem = message.senderKind === 'system';
  const isApp = message.senderKind === 'app';
  const isOwn =
    message.senderKind === 'user' &&
    currentUserId !== undefined &&
    message.authorUserId === currentUserId;

  const senderLabel = isVy
    ? gmName
    : isApp
      ? message.appName?.trim() || t('appBadge')
      : isSystem
        ? t('system')
        : isOwn
          ? t('you')
          : (message.authorUserId ? memberNames.get(message.authorUserId) : null) ??
            t('unknownMember');

  const handleSaveEdit = () => {
    const trimmed = editDraft.trim();
    if (!trimmed || trimmed === message.body) {
      setEditing(false);
      return;
    }
    onEditMessage?.(message.id, trimmed);
    setEditing(false);
  };

  return (
    <article
      className={cn(
        'group rounded-lg px-3 py-2.5 transition-colors hover:bg-muted/35 motion-reduce:transition-none',
        isVy && 'bg-primary/5',
        optimistic && 'opacity-70',
      )}
      data-testid={`messenger-message-${message.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className={cn(
              'text-sm font-semibold',
              isVy ? 'text-primary' : 'text-foreground',
            )}
          >
            {senderLabel}
          </span>
          {isVy ? (
            <Badge variant="secondary" className="px-1.5 py-0 text-xs">
              {t('vyBadge')}
            </Badge>
          ) : isApp ? (
            <Badge variant="outline" className="px-1.5 py-0 text-xs">
              {t('appBadge')}
            </Badge>
          ) : null}
          <time
            dateTime={message.createdAt}
            className="text-xs tabular-nums text-muted-foreground"
          >
            {f.time(message.createdAt)}
          </time>
          {message.editedAt && !isDeleted ? (
            <span className="text-xs text-muted-foreground">({t('edited')})</span>
          ) : null}
          {optimistic ? (
            <span className="text-xs text-muted-foreground">{t('sending')}</span>
          ) : null}
        </div>

        {!optimistic && !isDeleted ? (
          <div className="flex shrink-0 items-center gap-1">
            {canReact ? (
              <button
                type="button"
                onClick={() => setShowPicker((prev) => !prev)}
                aria-label={t('addReaction')}
                aria-expanded={showPicker}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7 md:min-w-7"
                data-testid={`messenger-react-trigger-${message.id}`}
              >
                ☺
              </button>
            ) : null}
            {!hideThreadButton && onOpenThread ? (
              <button
                type="button"
                onClick={() => onOpenThread(message)}
                aria-label={t('replyInThread')}
                className="inline-flex min-h-11 items-center justify-center rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
                data-testid={`messenger-thread-trigger-${message.id}`}
              >
                {message.replyCount > 0
                  ? t('repliesCount', { count: String(message.replyCount) })
                  : t('replyInThread')}
              </button>
            ) : null}
            {canCreateTask && onCreateTask ? (
              <button
                type="button"
                onClick={() => onCreateTask(message)}
                className="inline-flex min-h-11 items-center justify-center rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
                data-testid={`messenger-create-task-trigger-${message.id}`}
              >
                {t('createTask')}
              </button>
            ) : null}
            {isOwn && canModify && onEditMessage ? (
              <button
                type="button"
                onClick={() => {
                  setEditDraft(message.body);
                  setConfirmingDelete(false);
                  setEditing(true);
                }}
                className="inline-flex min-h-11 items-center justify-center rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
              >
                {t('edit')}
              </button>
            ) : null}
            {isOwn && canModify && onDeleteMessage ? (
              confirmingDelete ? (
                <span className="inline-flex items-center gap-1">
                  <span className="text-xs text-muted-foreground">{t('deleteConfirm')}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingDelete(false);
                      onDeleteMessage(message.id);
                    }}
                    className="inline-flex min-h-11 items-center justify-center rounded-md px-2 text-xs font-medium text-destructive hover:bg-destructive/10 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
                  >
                    {t('delete')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmingDelete(false)}
                    className="inline-flex min-h-11 items-center justify-center rounded-md px-2 text-xs text-muted-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
                  >
                    {t('cancelEdit')}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(true)}
                  className="inline-flex min-h-11 items-center justify-center rounded-md px-2 text-xs text-destructive hover:bg-destructive/10 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
                >
                  {t('delete')}
                </button>
              )
            ) : null}
          </div>
        ) : null}
      </div>

      {isDeleted ? (
        <p className="mt-1 text-sm italic text-muted-foreground">{t('deleted')}</p>
      ) : editing ? (
        <div className="mt-2 space-y-2">
          <Textarea
            value={editDraft}
            onChange={(e) => setEditDraft(e.target.value)}
            rows={2}
            maxLength={10_000}
          />
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" onClick={handleSaveEdit} className="min-h-11 md:min-h-8">
              {t('saveEdit')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setEditing(false)}
              className="min-h-11 md:min-h-8"
            >
              {t('cancelEdit')}
            </Button>
          </div>
        </div>
      ) : (
        <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
          {message.body}
        </p>
      )}

      {!isDeleted && recordRefs.length > 0 ? (
        <div
          className="mt-2 flex flex-col gap-1.5"
          data-testid={`messenger-record-cards-${message.id}`}
        >
          {recordRefs.map((ref) => {
            const key = cardPreviewKey(ref.kind, ref.id);
            return (
              <MessengerRecordPreviewCard
                key={key}
                slug={slug}
                kind={ref.kind}
                id={ref.id}
                card={cardPreviews?.get(key) ?? null}
              />
            );
          })}
        </div>
      ) : null}

      {!isDeleted && !objectHandledByCard && message.objectType && message.objectId ? (
        <div className="mt-2">
          <Link
            to={objectRecordPath(slug, message.objectType, message.objectId) as never}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border/70 bg-background px-2.5 py-1 text-xs font-medium text-link hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
            data-testid={`messenger-object-link-${message.id}`}
          >
            <Badge variant="outline" className="px-1.5 py-0 text-xs">
              {tObj(message.objectType)}
            </Badge>
            <span>{tCh('objectLinkLabel')}</span>
          </Link>
        </div>
      ) : null}

      {!isDeleted && message.approvalCard ? (
        <MessengerApprovalCard
          slug={slug}
          card={message.approvalCard}
          canApprove={canApprove}
          onDecided={onApprovalDecided}
        />
      ) : null}

      {!isDeleted && message.appCard ? (
        <MessengerAppCard
          slug={slug}
          messageId={message.id}
          appName={message.appName ?? null}
          card={message.appCard}
          canInteract={canReact}
          onReplyPrompt={onAppCardReplyPrompt}
        />
      ) : null}

      {showPicker && canReact && !optimistic && !isDeleted ? (
        <div
          className="mt-2 flex flex-wrap items-center gap-1"
          role="group"
          aria-label={t('addReaction')}
        >
          {MESSENGER_QUICK_REACTIONS.map((emoji) => (
            <button
              key={emoji}
              type="button"
              onClick={() => {
                onToggleReaction(message.id, emoji);
                setShowPicker(false);
              }}
              aria-label={t('reactWith', { emoji })}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border border-border/70 bg-background text-sm hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8 md:min-w-8"
              data-testid={`messenger-quick-react-${message.id}-${emoji}`}
            >
              {emoji}
            </button>
          ))}
        </div>
      ) : null}

      {message.reactions.length > 0 && !isDeleted ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {message.reactions.map((reaction) => (
            <button
              key={reaction.emoji}
              type="button"
              disabled={optimistic || !canReact}
              onClick={() => {
                if (canReact) onToggleReaction(message.id, reaction.emoji);
              }}
              aria-pressed={reaction.reactedByMe}
              aria-label={t('reactWith', { emoji: reaction.emoji })}
              className={cn(
                'inline-flex min-h-11 items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs tabular-nums transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7',
                reaction.reactedByMe
                  ? 'border-primary/50 bg-primary/10 font-medium text-foreground'
                  : 'border-border/70 bg-background text-muted-foreground hover:bg-muted/60',
              )}
              data-testid={`messenger-reaction-${message.id}-${reaction.emoji}`}
            >
              <span>{reaction.emoji}</span>
              <span>{reaction.count}</span>
            </button>
          ))}
        </div>
      ) : null}
    </article>
  );
}
