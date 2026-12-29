// SPDX-License-Identifier: AGPL-3.0-only
// Single message row for Ludy Messenger (#9639, #13436, Refs #9274, #13378):
// renders sender identity (human, AI coworker Vy/Ly/Uy/Dy with avatar + role + link to /$slug/agents,
// or system/app), @mention pills (@me, teammates, AI coworkers), unhired coworker notice card,
// inline R2/R3 Approval Card, object-linked record badge, reactions, edit/delete, and thread trigger.
import { Link } from '@tanstack/react-router';
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  COWORKER_ROSTER,
  type MessengerCoworkerKey,
  type MessengerMentionCandidateCoworker,
  type MessengerMessageView,
  type ProjectMessengerCardPreviewCard,
} from '@ludy/kernel-contract';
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
import {
  coworkerAvatarTone,
  coworkerInitial,
  detectUnhiredCoworkerNotice,
  stripMarkdownCodePreservingOffsets,
  tokenizeMessageMentions,
  type TokenizeMentionsContext,
} from '../../lib/messenger-mentions.ts';
import {
  parseMessengerInlineNodesWithCodeMask,
  parseMessengerMarkdownBlocksWithCodeMask,
  type MessengerInlineNode,
} from '../../lib/messenger-markdown.ts';
import { MessengerAppCard } from './app-card.tsx';
import { MessengerApprovalCard } from './approval-card.tsx';
import { MessengerRecordPreviewCard } from './record-preview-card.tsx';

function renderMentionedText(
  text: string,
  mentionContext: TokenizeMentionsContext,
  keyPrefix: string,
): ReactNode[] {
  const segments = tokenizeMessageMentions(text, mentionContext);
  return segments.map((segment, index) => {
    const key = `${keyPrefix}-m-${index}`;
    if (segment.kind === 'text') {
      return <Fragment key={key}>{segment.text}</Fragment>;
    }
    if (segment.kind === 'me') {
      return (
        <span
          key={key}
          data-mention-kind="me"
          className="inline-block rounded-md bg-primary/15 px-1.5 py-0.5 font-medium text-primary ring-1 ring-primary/30"
        >
          {segment.text}
        </span>
      );
    }
    if (segment.kind === 'coworker') {
      return (
        <span
          key={key}
          data-mention-kind="coworker"
          data-coworker-key={segment.coworkerKey}
          className="inline-block rounded-md bg-proposal/15 px-1.5 py-0.5 font-medium text-proposal ring-1 ring-proposal/30"
        >
          {segment.text}
        </span>
      );
    }
    return (
      <span
        key={key}
        data-mention-kind="human"
        className="inline-block rounded-md bg-secondary px-1.5 py-0.5 font-medium text-secondary-foreground"
      >
        {segment.text}
      </span>
    );
  });
}

function renderInlineMarkdown(
  nodes: readonly MessengerInlineNode[],
  mentionContext: TokenizeMentionsContext,
  keyPrefix: string,
): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-n-${index}`;
    switch (node.kind) {
      case 'text':
        if (node.codeMasked) {
          return <Fragment key={key}>{node.text}</Fragment>;
        }
        return <Fragment key={key}>{renderMentionedText(node.text, mentionContext, key)}</Fragment>;
      case 'code':
        return (
          <code
            key={key}
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em] text-foreground"
          >
            {node.code}
          </code>
        );
      case 'bold':
        return (
          <strong key={key} className="font-semibold text-foreground">
            {renderInlineMarkdown(node.children, mentionContext, key)}
          </strong>
        );
      case 'italic':
        return (
          <em key={key} className="italic">
            {renderInlineMarkdown(node.children, mentionContext, key)}
          </em>
        );
      case 'strike':
        return (
          <del key={key} className="line-through opacity-80">
            {renderInlineMarkdown(node.children, mentionContext, key)}
          </del>
        );
      case 'link':
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            referrerPolicy="no-referrer"
            className="text-link underline underline-offset-2 hover:opacity-85"
          >
            {node.label}
          </a>
        );
    }
  });
}

function MessengerMarkdownBody({
  body,
  mentionContext,
  testId,
}: {
  body: string;
  mentionContext: TokenizeMentionsContext;
  testId?: string;
}) {
  const entries = useMemo(
    () => parseMessengerMarkdownBlocksWithCodeMask(body, stripMarkdownCodePreservingOffsets),
    [body],
  );
  if (entries.length === 0) return null;

  return (
    <div
      className="mt-1 space-y-1.5 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]"
      data-testid={testId}
    >
      {entries.map(({ block, masks }, blockIdx) => {
        const key = `blk-${blockIdx}`;
        if (block.kind === 'codeBlock') {
          return (
            <div
              key={key}
              className="overflow-x-auto rounded-lg border border-border/70 bg-muted/70 px-3 py-2 font-mono text-xs leading-relaxed text-foreground"
            >
              {block.lang ? (
                <div className="mb-1 text-xs font-medium text-muted-foreground">{block.lang}</div>
              ) : null}
              <pre className="m-0 font-mono text-xs leading-relaxed">
                <code>{block.code}</code>
              </pre>
            </div>
          );
        }
        if (block.kind === 'quote') {
          return (
            <blockquote
              key={key}
              className="whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-muted-foreground"
            >
              {renderInlineMarkdown(
                parseMessengerInlineNodesWithCodeMask(block.lines.join('\n'), masks[0]),
                mentionContext,
                `${key}-q`,
              )}
            </blockquote>
          );
        }
        if (block.kind === 'ul') {
          return (
            <ul key={key} className="list-disc space-y-0.5 pl-5">
              {block.items.map((item, itemIdx) => (
                <li key={`${key}-u-${itemIdx}`}>
                  {renderInlineMarkdown(
                    parseMessengerInlineNodesWithCodeMask(item, masks[itemIdx]),
                    mentionContext,
                    `${key}-u-${itemIdx}`,
                  )}
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === 'ol') {
          return (
            <ol
              key={key}
              start={block.start !== 1 ? block.start : undefined}
              className="list-decimal space-y-0.5 pl-5"
            >
              {block.items.map((item, itemIdx) => (
                <li key={`${key}-o-${itemIdx}`} value={item.value}>
                  {renderInlineMarkdown(
                    parseMessengerInlineNodesWithCodeMask(item.text, masks[itemIdx]),
                    mentionContext,
                    `${key}-o-${itemIdx}`,
                  )}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={key} className="whitespace-pre-wrap break-words">
            {renderInlineMarkdown(
              parseMessengerInlineNodesWithCodeMask(block.lines.join('\n'), masks[0]),
              mentionContext,
              `${key}-p`,
            )}
          </p>
        );
      })}
    </div>
  );
}

export interface MessengerMessageItemProps {
  slug: string;
  message: MessengerMessageView;
  gmName: string;
  currentUserId: string | undefined;
  memberNames: ReadonlyMap<string, string>;
  coworkers?: readonly MessengerMentionCandidateCoworker[] | undefined;
  canApprove: boolean;
  isOrgAdmin?: boolean | undefined;
  canManageCoworkers?: boolean | undefined;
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
  coworkers,
  canApprove,
  isOrgAdmin,
  canManageCoworkers = false,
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
  const tCoworkerRole = useTranslations('messenger.coworkers.roles');
  const tMentions = useTranslations('messenger.mentions');
  const tApproval = useTranslations('messenger.approval');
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

  const coworkerKey: MessengerCoworkerKey = message.coworkerKey ?? 'gm';
  const coworkerMeta = useMemo(
    () => (isVy ? coworkers?.find((cw) => cw.coworkerKey === coworkerKey) ?? null : null),
    [isVy, coworkers, coworkerKey],
  );
  const coworkerDisplayName =
    coworkerMeta?.displayName?.trim() ||
    (coworkerKey === 'gm' ? gmName : COWORKER_ROSTER[coworkerKey]);

  const senderLabel = isVy
    ? coworkerDisplayName
    : isApp
      ? message.appName?.trim() || t('appBadge')
      : isSystem
        ? t('system')
        : isOwn
          ? t('you')
          : (message.authorUserId ? memberNames.get(message.authorUserId) : null) ??
            t('unknownMember');

  const unhiredNoticeKind = useMemo(
    () => (isVy && !isDeleted && !message.approvalCard ? detectUnhiredCoworkerNotice(message.body) : null),
    [isVy, isDeleted, message.approvalCard, message.body],
  );

  const mentionContext = useMemo<TokenizeMentionsContext>(
    () => ({
      mentionedUserIds: message.mentions,
      currentUserId,
      memberNames,
      coworkers,
      gmName,
    }),
    [message.mentions, currentUserId, memberNames, coworkers, gmName],
  );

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
        isVy && 'bg-proposal/5',
        optimistic && 'opacity-70',
      )}
      data-testid={`messenger-message-${message.id}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {isVy ? (
            <>
              <Link
                to="/$slug/agents"
                params={{ slug }}
                aria-label={t('openCoworkerProfile', { name: coworkerDisplayName })}
                className="inline-flex min-h-11 items-center gap-2 rounded-md py-0.5 pr-1 text-sm font-semibold text-primary hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
                data-testid={`messenger-coworker-link-${message.id}`}
                data-coworker-key={coworkerKey}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'inline-flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold',
                    coworkerAvatarTone(coworkerKey),
                  )}
                >
                  {coworkerInitial(coworkerDisplayName, coworkerKey)}
                </span>
                <span>{coworkerDisplayName}</span>
              </Link>
              <Badge
                variant="outline"
                className="px-1.5 py-0 text-xs font-normal"
                data-testid={`messenger-coworker-role-${message.id}`}
              >
                {tCoworkerRole(coworkerKey)}
              </Badge>
              <Badge variant="proposal" className="px-1.5 py-0 text-xs">
                {t('vyBadge')}
              </Badge>
            </>
          ) : (
            <>
              <span className="text-sm font-semibold text-foreground">{senderLabel}</span>
              {isApp ? (
                <Badge variant="outline" className="px-1.5 py-0 text-xs">
                  {t('appBadge')}
                </Badge>
              ) : null}
            </>
          )}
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
      ) : unhiredNoticeKind ? (
        <div
          className="mt-2 max-w-lg rounded-xl border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          data-testid={`messenger-unhired-notice-${message.id}`}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={unhiredNoticeKind === 'unhired' ? 'warning' : 'outline'} className="text-xs">
              {unhiredNoticeKind === 'unhired' ? tMentions('notHiredBadge') : tMentions('disabledBadge')}
            </Badge>
            <span className="text-xs text-muted-foreground">{t('unhiredZeroTokenBadge')}</span>
          </div>
          <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
            {message.body}
          </p>
          <div className="mt-2.5">
            {canManageCoworkers ? (
              <Link
                to="/$slug/agents"
                params={{ slug }}
                className="inline-flex min-h-11 items-center rounded-md border border-border bg-background px-3 text-xs font-medium text-link hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8"
                data-testid={`messenger-unhired-cta-${message.id}`}
              >
                {t('unhiredManageCta', { name: coworkerDisplayName })}
              </Link>
            ) : (
              <p
                className="text-xs text-muted-foreground"
                data-testid={`messenger-unhired-readonly-${message.id}`}
              >
                {t('unhiredReadOnlyHint')}
              </p>
            )}
          </div>
        </div>
      ) : (
        <MessengerMarkdownBody
          body={message.body}
          mentionContext={mentionContext}
          testId={`messenger-message-body-${message.id}`}
        />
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
          isOrgAdmin={isOrgAdmin}
          coworkerName={isVy ? coworkerDisplayName : undefined}
          onDecided={onApprovalDecided}
        />
      ) : !isDeleted && message.approvalId ? (
        <div className="mt-2">
          <Link
            to="/$slug/inbox/$id"
            params={{ slug, id: message.approvalId }}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-proposal/40 bg-proposal/10 px-2.5 py-1 text-xs font-medium text-link hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8"
            data-testid={`messenger-approval-fallback-link-${message.approvalId}`}
          >
            <Badge variant="proposal" className="px-1.5 py-0 text-xs">
              {tApproval('badge')}
            </Badge>
            <span>{tApproval('openInboxForReview')}</span>
          </Link>
        </div>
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
