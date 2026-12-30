// SPDX-License-Identifier: AGPL-3.0-only
// Single message row for Ludy Messenger (#9639, #13436, #13782, Refs #9274, #13378):
// renders real sender names and avatars (no "Bạn" label), consecutive Slack/Lark-style grouping,
// clickable avatar/name mini profile popover, row hover highlight + floating icon-only pill toolbar,
// @mention pills, unhired coworker notice card, inline Approval Card, reactions, edit, and confirm delete.
import { Link } from '@tanstack/react-router';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import {
  MESSENGER_QUICK_REACTIONS,
  buildMessengerMessagePermalink,
  cardPreviewKey,
  extractProjectTaskRefsFromMessage,
  isOptimisticMessageId,
  objectRecordPath,
} from '../../lib/messenger.ts';
import {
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
import { toast } from '../../lib/toast.ts';
import { MoreHorizontalIcon } from '../sign/sign-icons.tsx';
import { MailSourceLinks } from '../mail-source-links.tsx';
import { MessengerAppCard } from './app-card.tsx';
import { MessengerApprovalCard } from './approval-card.tsx';
import { MessengerMessageAttachments } from './message-attachments.tsx';
import { MessengerProfilePopover, type MessengerProfileSubject } from './profile-popover.tsx';
import { MessengerRecordPreviewCard } from './record-preview-card.tsx';
import { UserAvatar } from './user-avatar.tsx';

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
      className="mt-0.5 space-y-1.5 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]"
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

const TOOLBAR_QUICK_EMOJIS = MESSENGER_QUICK_REACTIONS.slice(0, 3);

export interface MessengerMessageItemProps {
  slug: string;
  message: MessengerMessageView;
  gmName: string;
  currentUserId: string | undefined;
  currentUserDisplayName?: string | null | undefined;
  memberNames: ReadonlyMap<string, string>;
  memberProfiles?: ReadonlyMap<string, MessengerProfileSubject> | undefined;
  coworkers?: readonly MessengerMentionCandidateCoworker[] | undefined;
  compact?: boolean | undefined;
  highlighted?: boolean | undefined;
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
  onStartDm?: ((userId: string) => void) | undefined;
  onOpenProfile?: ((subject: MessengerProfileSubject) => void) | undefined;
}

export function MessengerMessageItem({
  slug,
  message,
  gmName,
  currentUserId,
  currentUserDisplayName,
  memberNames,
  memberProfiles,
  coworkers,
  compact = false,
  highlighted = false,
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
  onStartDm,
  onOpenProfile,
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (confirmingDelete) {
      cancelDeleteRef.current?.focus({ preventScroll: true });
    }
  }, [confirmingDelete]);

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
    message.authorUserId !== null &&
    message.authorUserId.toLowerCase() === currentUserId.toLowerCase();

  const coworkerKey: MessengerCoworkerKey = message.coworkerKey ?? 'gm';
  const coworkerMeta = useMemo(
    () => (isVy ? coworkers?.find((cw) => cw.coworkerKey === coworkerKey) ?? null : null),
    [isVy, coworkers, coworkerKey],
  );
  const coworkerDisplayName =
    coworkerMeta?.displayName?.trim() ||
    (coworkerKey === 'gm' ? gmName : COWORKER_ROSTER[coworkerKey]);

  const humanProfile =
    !isVy && !isApp && !isSystem && message.authorUserId
      ? memberProfiles?.get(message.authorUserId.toLowerCase()) ?? null
      : null;

  const senderLabel = isVy
    ? coworkerDisplayName
    : isApp
      ? message.appName?.trim() || t('appBadge')
      : isSystem
        ? t('system')
        : humanProfile?.displayName?.trim() ||
          (message.authorUserId
            ? memberNames.get(message.authorUserId) ?? memberNames.get(message.authorUserId.toLowerCase())
            : null) ||
          (isOwn ? currentUserDisplayName?.trim() : null) ||
          t('unknownMember');

  const profileSubject = useMemo<MessengerProfileSubject | null>(() => {
    if (isVy) {
      return {
        kind: 'coworker',
        id: `coworker:${coworkerKey}`,
        displayName: coworkerDisplayName,
        subtitle: tCoworkerRole(coworkerKey),
        roleLabel: tCoworkerRole(coworkerKey),
        isAi: true,
        coworkerKey,
      };
    }
    if (!isApp && !isSystem && message.authorUserId) {
      if (humanProfile) return humanProfile;
      return {
        kind: 'human',
        id: message.authorUserId,
        displayName: senderLabel,
        isMe: isOwn,
        canDirectMessage: false,
      };
    }
    return null;
  }, [
    isVy,
    isApp,
    isSystem,
    coworkerKey,
    coworkerDisplayName,
    tCoworkerRole,
    message.authorUserId,
    humanProfile,
    senderLabel,
    isOwn,
    onStartDm,
  ]);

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

  const handleCopyLink = async () => {
    const origin =
      typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    const permalink = buildMessengerMessagePermalink(
      origin,
      slug,
      message.channelId,
      message.id,
      message.parentMessageId,
    );
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(permalink);
        toast(t('linkCopied'), 'success');
      } else {
        toast(t('copyLinkFailed'), 'error');
      }
    } catch {
      toast(t('copyLinkFailed'), 'error');
    }
  };

  const showToolbar = !optimistic && !isDeleted && !editing;
  const toolbarPinned = showPicker || menuOpen;
  const canDelete = isOwn && canModify && Boolean(onDeleteMessage);
  const canEdit = isOwn && canModify && Boolean(onEditMessage);
  const canReplyThread = !hideThreadButton && Boolean(onOpenThread);
  const canTask = canCreateTask && Boolean(onCreateTask);
  const timeText = f.time(message.createdAt);

  return (
    <article
      className={cn(
        'group relative rounded-lg px-3 transition-colors hover:bg-muted/40 focus-within:bg-muted/30 motion-reduce:transition-none',
        compact ? 'py-1' : 'pt-2.5 pb-1.5',
        isVy && 'bg-proposal/5',
        toolbarPinned && 'bg-muted/40',
        highlighted && 'bg-primary/10 ring-2 ring-primary/50',
        optimistic && 'opacity-70',
      )}
      data-testid={`messenger-message-${message.id}`}
      data-compact={compact ? 'true' : undefined}
      data-highlighted={highlighted ? 'true' : undefined}
      data-menu-open={toolbarPinned ? 'true' : undefined}
    >
      <div className="flex items-start gap-3">
        {/* Left avatar gutter (36x36 rounded-lg) or subtle hover timestamp when collapsed */}
        <div className="flex w-9 shrink-0 justify-center pt-0.5">
          {compact ? (
            <time
              dateTime={message.createdAt}
              className="pt-0.5 text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none"
            >
              {timeText}
            </time>
          ) : profileSubject ? (
            <MessengerProfilePopover
              slug={slug}
              subject={profileSubject}
              triggerLabel={t('openProfile', { name: senderLabel })}
              triggerTestId={`messenger-avatar-trigger-${message.id}`}
              onStartDm={onStartDm}
              onOpenFullProfile={onOpenProfile}
            >
              <UserAvatar
                name={senderLabel}
                seed={profileSubject.id}
                userId={profileSubject.kind === 'human' ? (profileSubject.userId ?? profileSubject.id) : undefined}
                orgSlug={slug}
                avatarFileId={profileSubject.kind === 'human' ? profileSubject.avatarFileId : undefined}
                avatarUrl={profileSubject.avatarUrl}
                avatarDataUrl={profileSubject.avatarDataUrl}
                size="md"
                rounded="lg"
                isAi={isVy}
                coworkerKey={coworkerKey}
                isApp={isApp}
                isSystem={isSystem}
                online={profileSubject.online}
              />
            </MessengerProfilePopover>
          ) : (
            <UserAvatar
              name={senderLabel}
              seed={message.authorUserId ?? message.appName ?? message.senderKind}
              size="md"
              rounded="lg"
              isApp={isApp}
              isSystem={isSystem}
            />
          )}
        </div>

        <div className="min-w-0 flex-1">
          {!compact ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {isVy ? (
                <>
                  <Link
                    to="/$slug/agents"
                    params={{ slug }}
                    aria-label={t('openCoworkerProfile', { name: coworkerDisplayName })}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-md pr-0.5 text-sm font-semibold text-primary hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-6"
                    data-testid={`messenger-coworker-link-${message.id}`}
                    data-coworker-key={coworkerKey}
                  >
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
              ) : profileSubject ? (
                <MessengerProfilePopover
                  slug={slug}
                  subject={profileSubject}
                  triggerLabel={t('openProfile', { name: senderLabel })}
                  triggerClassName="inline-flex min-h-11 items-center text-sm font-semibold text-foreground hover:underline md:min-h-6"
                  triggerTestId={`messenger-sender-trigger-${message.id}`}
                  onStartDm={onStartDm}
                  onOpenFullProfile={onOpenProfile}
                >
                  {senderLabel}
                </MessengerProfilePopover>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  <span>{senderLabel}</span>
                  {isApp ? (
                    <Badge variant="outline" className="px-1.5 py-0 text-xs">
                      {t('appBadge')}
                    </Badge>
                  ) : null}
                </span>
              )}
              <time
                dateTime={message.createdAt}
                className="text-xs tabular-nums text-muted-foreground"
              >
                {timeText}
              </time>
              {message.editedAt && !isDeleted ? (
                <span className="text-xs text-muted-foreground">({t('edited')})</span>
              ) : null}
              {optimistic ? (
                <span className="text-xs text-muted-foreground">{t('sending')}</span>
              ) : null}
            </div>
          ) : null}

          {isDeleted ? (
            <p className="mt-0.5 text-sm italic text-muted-foreground">{t('deleted')}</p>
          ) : editing ? (
            <div className="mt-1.5 space-y-2">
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
              className="mt-1.5 max-w-lg rounded-xl border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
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

          {!isDeleted && !editing ? <MailSourceLinks text={message.body} slug={slug} /> : null}

          {!isDeleted && !editing && message.attachments && message.attachments.length > 0 ? (
            <MessengerMessageAttachments
              slug={slug}
              channelId={message.channelId}
              attachments={message.attachments}
            />
          ) : null}

          {compact && !isDeleted && !editing && (message.editedAt || optimistic) ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {message.editedAt ? <span>({t('edited')})</span> : null}
              {optimistic ? <span>{t('sending')}</span> : null}
            </div>
          ) : null}

          {confirmingDelete && canDelete ? (
            <div
              role="alertdialog"
              aria-label={t('deleteConfirm')}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.stopPropagation();
                  setConfirmingDelete(false);
                }
              }}
              className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2"
              data-testid={`messenger-delete-confirm-${message.id}`}
            >
              <span className="text-xs font-medium text-destructive">{t('deleteConfirm')}</span>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => {
                  setConfirmingDelete(false);
                  onDeleteMessage?.(message.id);
                }}
                className="min-h-11 px-3 text-xs md:min-h-7"
                data-testid={`messenger-delete-confirm-btn-${message.id}`}
              >
                {t('delete')}
              </Button>
              <Button
                ref={cancelDeleteRef}
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setConfirmingDelete(false)}
                className="min-h-11 px-2.5 text-xs md:min-h-7"
              >
                {t('cancelEdit')}
              </Button>
            </div>
          ) : null}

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

          {((message.reactions.length > 0) || (message.replyCount > 0 && canReplyThread)) && !isDeleted ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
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
                    'inline-flex min-h-11 items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs tabular-nums transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-6',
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
              {message.replyCount > 0 && canReplyThread ? (
                <button
                  type="button"
                  onClick={() => onOpenThread?.(message)}
                  className="inline-flex min-h-11 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-primary hover:bg-primary/10 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-6"
                  data-testid={`messenger-replies-chip-${message.id}`}
                >
                  {t('repliesCount', { count: String(message.replyCount) })}
                </button>
              ) : null}
            </div>
          ) : null}

          {/* Floating icon-only pill toolbar (top-right edge on hover-capable desktop; inline reachable row on touch). */}
          {showToolbar ? (
            <div
              role="toolbar"
              aria-label={t('moreActions')}
              data-testid={`messenger-hover-toolbar-${message.id}`}
              className={cn(
                'flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-border/80 bg-popover p-0.5 shadow-sm transition-opacity duration-100 motion-reduce:transition-none',
                'md:flex-nowrap md:absolute md:top-[-14px] md:right-3 md:z-10',
                '[@media(hover:none)]:static [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:mt-1.5 [@media(hover:none)]:w-fit [@media(hover:none)]:max-w-full [@media(hover:none)]:flex-wrap [@media(hover:none)]:opacity-100 [@media(hover:none)]:shadow-none',
                toolbarPinned
                  ? 'opacity-100 pointer-events-auto'
                  : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100',
              )}
            >
              {canReact ? (
                <>
                  {TOOLBAR_QUICK_EMOJIS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => onToggleReaction(message.id, emoji)}
                      aria-label={t('reactWith', { emoji })}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-xs transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:min-w-7 [@media(hover:none)]:hidden"
                    >
                      {emoji}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => setShowPicker((prev) => !prev)}
                    aria-label={t('addReaction')}
                    aria-expanded={showPicker}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:min-w-7 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                    data-testid={`messenger-react-trigger-${message.id}`}
                  >
                    ☺
                  </button>
                </>
              ) : null}

              {canReact && (canReplyThread || canTask || canEdit) ? (
                <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-border" />
              ) : null}

              {canReplyThread ? (
                <button
                  type="button"
                  onClick={() => onOpenThread?.(message)}
                  aria-label={t('replyInThread')}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:min-w-7 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                  data-testid={`messenger-thread-trigger-${message.id}`}
                >
                  <NavIcon name="comments" className="size-3.5" />
                </button>
              ) : null}

              {canTask ? (
                <button
                  type="button"
                  onClick={() => onCreateTask?.(message)}
                  aria-label={t('createTask')}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:min-w-7 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                  data-testid={`messenger-create-task-trigger-${message.id}`}
                >
                  <ProjectIcon name="checklist" className="size-3.5" />
                </button>
              ) : null}

              {canEdit ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditDraft(message.body);
                    setConfirmingDelete(false);
                    setEditing(true);
                  }}
                  aria-label={t('edit')}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:min-w-7 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                  data-testid={`messenger-edit-trigger-${message.id}`}
                >
                  <ProjectIcon name="edit" className="size-3.5" />
                </button>
              ) : null}

              <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label={t('moreActions')}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-7 md:min-w-7 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11"
                      data-testid={`messenger-more-trigger-${message.id}`}
                    />
                  }
                >
                  <MoreHorizontalIcon className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" sideOffset={6} className="w-48">
                  <DropdownMenuItem
                    onClick={() => void handleCopyLink()}
                    data-testid={`messenger-copy-link-${message.id}`}
                  >
                    <ProjectIcon name="link" className="size-4 text-muted-foreground" />
                    <span>{t('copyLink')}</span>
                  </DropdownMenuItem>
                  {canDelete ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onClick={() => setConfirmingDelete(true)}
                        className="text-destructive focus:text-destructive"
                        data-testid={`messenger-delete-trigger-${message.id}`}
                      >
                        <ProjectIcon name="trash" className="size-4 text-destructive" />
                        <span>{t('delete')}</span>
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
}
