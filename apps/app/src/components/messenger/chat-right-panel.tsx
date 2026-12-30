// SPDX-License-Identifier: AGPL-3.0-only
// Unified adaptive Right Sidebar for Ludy Messenger (#13782):
// single right slot shared by Profile, Channel Settings & Members, Files & Links, Pins, Thread, and Vy.
// Adaptive layout: Push on >= 1440px (Slack/Lark), Overlay with backdrop on < 1440px (DingTalk).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  COWORKER_ROSTER,
  type AiMeter as AiMeterData,
  type MessengerChannelView,
  type MessengerMentionCandidatesResult,
  type MessengerMessageSearchHit,
  type MessengerMessageView,
  type ProjectMessengerCardPreviewCard,
  type TodayItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import type { AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import type { Role } from '../../lib/members.ts';
import {
  extractLinksFromMessages,
  objectRecordPath,
} from '../../lib/messenger.ts';
import { captureCurrentOrg } from '../../lib/project-optimistic.ts';
import { formatFileSize } from '../../lib/format.ts';
import { fetchMessengerAttachmentBlob, triggerBlobDownload } from '../../lib/attachments.ts';
import { useLocale } from 'use-intl';
import type { Locale } from '../../i18n/locale.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';
import { VyDrawerBody } from '../vy-drawer.tsx';
import {
  MessengerImageThumbnail,
  MessengerLightboxModal,
  isSafeMessengerInlineImage,
  type LightboxImageState,
} from './message-attachments.tsx';
import type { MessengerProfileSubject } from './profile-popover.tsx';
import type { MessengerOrgMember } from './start-dm-dialog.tsx';
import { MessengerThreadPanel } from './thread-panel.tsx';
import { UserAvatar } from './user-avatar.tsx';

export type MessengerRightPanelState =
  | { readonly kind: 'profile'; readonly subject: MessengerProfileSubject }
  | { readonly kind: 'settings' }
  | { readonly kind: 'search' }
  | { readonly kind: 'files' }
  | { readonly kind: 'pins' }
  | { readonly kind: 'thread'; readonly parentMessage: MessengerMessageView }
  | { readonly kind: 'vy' };

const WIDE_DESKTOP_QUERY = '(min-width: 1440px)';

export function isWideDesktopViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(WIDE_DESKTOP_QUERY).matches
    : false;
}

/** SSR-safe breakpoint hook for adaptive right sidebar (Push >= 1440px, Overlay < 1440px). */
export function useIsWideDesktop(): boolean {
  const [isWide, setIsWide] = useState<boolean>(isWideDesktopViewport);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(WIDE_DESKTOP_QUERY);
    setIsWide(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setIsWide(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, []);

  return isWide;
}

function PanelHeader({
  title,
  leading,
  actions,
  onClose,
  closeLabel,
}: {
  title: string;
  leading?: ReactNode;
  actions?: ReactNode;
  onClose: () => void;
  closeLabel: string;
}) {
  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {leading ?? (
          <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          aria-label={closeLabel}
          className="min-h-11 min-w-11 shrink-0 md:min-h-8 md:min-w-8"
          data-testid="messenger-right-panel-close"
        >
          <NavIcon name="close" className="size-4" />
        </Button>
      </div>
    </header>
  );
}

function ProfilePanelBody({
  slug,
  subject,
  memberProfiles,
  onStartDm,
}: {
  slug: string;
  subject: MessengerProfileSubject;
  memberProfiles: ReadonlyMap<string, MessengerProfileSubject>;
  onStartDm: (userId: string) => void;
}) {
  const t = useTranslations('messenger.profile');
  const f = useFormat();

  const canDm = subject.kind === 'human' && !subject.isMe && Boolean(subject.canDirectMessage);
  const liveMemberProfile =
    subject.kind === 'human' ? memberProfiles.get(subject.id.toLowerCase()) : undefined;
  const resolvedAvatarFileId =
    subject.kind === 'human'
      ? liveMemberProfile
        ? liveMemberProfile.avatarFileId
        : subject.avatarFileId
      : undefined;

  const handleCopyEmail = async () => {
    if (!subject.email) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(subject.email);
        toast(t('emailCopied'), 'success');
      }
    } catch {
      toast(t('copyFailed'), 'error');
    }
  };

  return (
    <div className="space-y-4 p-4" data-testid="messenger-profile-panel">
      <div className="flex flex-col items-center space-y-2.5 pt-2 text-center">
        <UserAvatar
          name={subject.displayName}
          seed={subject.id}
          userId={subject.kind === 'human' ? (subject.userId ?? subject.id) : undefined}
          orgSlug={slug}
          avatarFileId={resolvedAvatarFileId}
          avatarUrl={subject.avatarUrl}
          avatarDataUrl={subject.avatarDataUrl}
          size="xl"
          rounded="2xl"
          isAi={subject.isAi}
          coworkerKey={subject.coworkerKey}
          isApp={subject.kind === 'app'}
          isSystem={subject.kind === 'system'}
          online={subject.online}
        />
        <div className="min-w-0 max-w-full">
          <div className="flex items-center justify-center gap-1.5">
            <h3 className="truncate text-base font-semibold text-foreground">
              {subject.displayName}
            </h3>
            {subject.isAi ? (
              <Badge variant="proposal" className="shrink-0 px-1.5 py-0 text-xs">
                {t('aiBadge')}
              </Badge>
            ) : null}
          </div>
          {subject.subtitle ? (
            <p className="mt-0.5 text-xs text-muted-foreground">{subject.subtitle}</p>
          ) : null}
        </div>
        {typeof subject.online === 'boolean' ? (
          <div className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
            <span
              aria-hidden="true"
              className={cn(
                'size-2 rounded-full',
                subject.online ? 'bg-success' : 'bg-muted-foreground/50',
              )}
            />
            <span>{subject.online ? t('online') : t('offline')}</span>
          </div>
        ) : null}
      </div>

      {subject.isMe ? (
        <Link
          to="/$slug/settings/security"
          params={{ slug }}
          hash="profile-avatar"
          className={cn(
            buttonVariants({ variant: 'outline', size: 'sm' }),
            'flex min-h-11 w-full items-center justify-center gap-1.5 text-xs md:min-h-9',
          )}
          data-testid="messenger-own-avatar-link"
        >
          <ProjectIcon name="edit" className="size-3.5" />
          <span>{t('changePhoto')}</span>
        </Link>
      ) : canDm ? (
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            onClick={() => onStartDm(subject.id)}
            className="min-h-11 flex-1 text-xs md:min-h-9"
            data-testid={`messenger-profile-panel-dm-${subject.id}`}
          >
            {t('directMessage')}
          </Button>
          {subject.email ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleCopyEmail()}
              className="min-h-11 px-3 text-xs md:min-h-9"
            >
              {t('copyEmail')}
            </Button>
          ) : null}
        </div>
      ) : subject.kind === 'coworker' ? (
        <Link
          to="/$slug/agents"
          params={{ slug }}
          className={cn(
            buttonVariants({ variant: 'default', size: 'sm' }),
            'flex min-h-11 w-full items-center justify-center gap-1.5 text-xs md:min-h-9',
          )}
        >
          <ProjectIcon name="externalLink" className="size-3.5" />
          <span>{t('openCoworkerSettings')}</span>
        </Link>
      ) : null}

      <div className="space-y-3 border-t border-border/60 pt-3 text-xs">
        <div className="font-semibold text-foreground">{t('contactHeading')}</div>
        {subject.roleLabel ? (
          <div>
            <div className="text-muted-foreground">{t('roleLabel')}</div>
            <div className="mt-0.5 font-medium text-foreground">{subject.roleLabel}</div>
          </div>
        ) : null}
        {subject.email ? (
          <div>
            <div className="text-muted-foreground">{t('emailLabel')}</div>
            <div className="mt-0.5 break-all font-medium text-primary">{subject.email}</div>
          </div>
        ) : null}
        {subject.joinedAt ? (
          <div>
            <div className="text-muted-foreground">{t('joinedLabel')}</div>
            <div className="mt-0.5 text-foreground">{f.date(subject.joinedAt)}</div>
          </div>
        ) : null}
        {!subject.roleLabel && !subject.email && !subject.joinedAt ? (
          <p className="text-muted-foreground">{t('noExtraInfo')}</p>
        ) : null}
      </div>
    </div>
  );
}

function ChannelSettingsPanelBody({
  slug,
  channel,
  members,
  memberNames,
  memberProfiles,
  currentUserId,
  canParticipate,
  isOrgAdmin,
  onOpenProfile,
  onOpenWebhooks,
  onLeftChannel,
  onChannelArchived,
}: {
  slug: string;
  channel: MessengerChannelView;
  members: readonly MessengerOrgMember[];
  memberNames: ReadonlyMap<string, string>;
  memberProfiles: ReadonlyMap<string, MessengerProfileSubject>;
  currentUserId: string | undefined;
  canParticipate: boolean;
  isOrgAdmin: boolean;
  onOpenProfile: (subject: MessengerProfileSubject) => void;
  onOpenWebhooks?: (() => void) | undefined;
  onLeftChannel: (channelId: string) => void;
  onChannelArchived?: ((channelId: string) => void) | undefined;
}) {
  const t = useTranslations('messenger.settings');
  const tCh = useTranslations('messenger.channel');
  const tCreate = useTranslations('messenger.createDialog');
  const tRoles = useTranslations('roles');
  const [addingOpen, setAddingOpen] = useState(false);
  const [addSearch, setAddSearch] = useState('');
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editSnapshot, setEditSnapshot] = useState<{ name: string; description: string }>({
    name: channel.name,
    description: channel.description,
  });
  const [draftName, setDraftName] = useState(channel.name);
  const [draftDescription, setDraftDescription] = useState(channel.description);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const cancelArchiveRef = useRef<HTMLButtonElement>(null);
  const archiveTriggerRef = useRef<HTMLButtonElement>(null);
  const editTriggerRef = useRef<HTMLButtonElement>(null);
  const editNameInputRef = useRef<HTMLInputElement>(null);
  const archiveConfirmDescId = `messenger-archive-confirm-desc-${channel.id}`;

  const isDm = channel.kind === 'dm';
  const isArchived = channel.archivedAt !== null;
  const isChannelOwner = channel.memberRole === 'owner';
  // Matches backend rule in modules/messenger/src/channels.ts (update & archive).
  const canManageChannel =
    !isDm &&
    canParticipate &&
    (isChannelOwner || (channel.kind === 'public' && isOrgAdmin));
  const canAddMembers =
    !isDm &&
    canParticipate &&
    (channel.kind === 'public' || isChannelOwner);
  const canRemoveOthers =
    !isDm &&
    canParticipate &&
    (isChannelOwner || (channel.kind === 'public' && isOrgAdmin));
  const canLeave = !isDm && canParticipate && channel.isMember && Boolean(currentUserId);

  useEffect(() => {
    if (!editing) {
      setDraftName(channel.name);
      setDraftDescription(channel.description);
    }
  }, [channel.name, channel.description, editing]);

  useEffect(() => {
    if (editing) {
      editNameInputRef.current?.focus({ preventScroll: true });
    }
  }, [editing]);

  useEffect(() => {
    if (confirmArchive) {
      cancelArchiveRef.current?.focus({ preventScroll: true });
    }
  }, [confirmArchive]);

  const memberListQueryKey = orpc.messenger.memberList.queryOptions({
    input: { channelId: channel.id, limit: 200 },
  }).queryKey;

  const memberListQuery = useQuery({
    ...orpc.messenger.memberList.queryOptions({
      input: { channelId: channel.id, limit: 200 },
    }),
    enabled: !isDm,
    staleTime: 15_000,
  });

  const invalidateChannelQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        predicate: (q) => Array.isArray(q.queryKey[0]) && q.queryKey[0].join('.') === 'messenger.channelList',
      }),
      queryClient.invalidateQueries({
        predicate: (q) => Array.isArray(q.queryKey[0]) && q.queryKey[0].join('.') === 'messenger.channelGet',
      }),
    ]);
  };

  const invalidateMembers = async () => {
    await queryClient.invalidateQueries({ queryKey: memberListQueryKey });
    await queryClient.invalidateQueries({
      predicate: (q) => Array.isArray(q.queryKey[0]) && q.queryKey[0].join('.') === 'messenger.channelList',
    });
  };

  const updateChannel = useMutation(
    orpc.messenger.channelUpdate.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (_res, _vars, ctx) => {
        if (
          ctx &&
          (captureCurrentOrg() !== ctx.originOrg || getCacheEpoch(queryClient) !== ctx.originEpoch)
        ) {
          return;
        }
        setEditing(false);
        toast(t('channelUpdated'), 'success');
        await invalidateChannelQueries();
      },
      onError: (err, _vars, ctx) => {
        if (
          ctx &&
          (captureCurrentOrg() !== ctx.originOrg || getCacheEpoch(queryClient) !== ctx.originEpoch)
        ) {
          return;
        }
        const message =
          (err as { code?: unknown } | null)?.code === 'CONFLICT'
            ? tCreate('duplicateNameConflict')
            : errorMessage(err);
        toast(message, 'error');
      },
    }),
  );

  const archiveChannel = useMutation(
    orpc.messenger.channelArchive.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (_res, vars, ctx) => {
        if (
          ctx &&
          (captureCurrentOrg() !== ctx.originOrg || getCacheEpoch(queryClient) !== ctx.originEpoch)
        ) {
          return;
        }
        setConfirmArchive(false);
        if (vars.archived) {
          queryClient.removeQueries({ queryKey: memberListQueryKey });
          const originOrg = ctx?.originOrg;
          const originEpoch = ctx?.originEpoch;
          toast(t('channelArchived'), 'success', {
            action: {
              label: t('undoArchive'),
              run: () => {
                if (
                  originOrg !== undefined &&
                  originEpoch !== undefined &&
                  (captureCurrentOrg() !== originOrg || getCacheEpoch(queryClient) !== originEpoch)
                ) {
                  return;
                }
                void client.messenger
                  .channelArchive({ channelId: vars.channelId, archived: false })
                  .then(async () => {
                    if (
                      originOrg !== undefined &&
                      originEpoch !== undefined &&
                      (captureCurrentOrg() !== originOrg || getCacheEpoch(queryClient) !== originEpoch)
                    ) {
                      return;
                    }
                    toast(t('channelUnarchived'), 'success');
                    await invalidateChannelQueries();
                  })
                  .catch((err) => {
                    if (
                      originOrg !== undefined &&
                      originEpoch !== undefined &&
                      (captureCurrentOrg() !== originOrg || getCacheEpoch(queryClient) !== originEpoch)
                    ) {
                      return;
                    }
                    const message =
                      (err as { code?: unknown } | null)?.code === 'CONFLICT'
                        ? t('unarchiveConflict')
                        : errorMessage(err);
                    toast(message, 'error');
                  });
              },
            },
          });
          if (onChannelArchived) {
            onChannelArchived(vars.channelId);
          } else {
            onLeftChannel(vars.channelId);
          }
          void invalidateChannelQueries();
        } else {
          toast(t('channelUnarchived'), 'success');
          await invalidateChannelQueries();
        }
      },
      onError: (err, vars, ctx) => {
        if (
          ctx &&
          (captureCurrentOrg() !== ctx.originOrg || getCacheEpoch(queryClient) !== ctx.originEpoch)
        ) {
          return;
        }
        setConfirmArchive(false);
        const message =
          !vars.archived && (err as { code?: unknown } | null)?.code === 'CONFLICT'
            ? t('unarchiveConflict')
            : errorMessage(err);
        toast(message, 'error');
        requestAnimationFrame(() => archiveTriggerRef.current?.focus({ preventScroll: true }));
      },
    }),
  );

  const trimmedDraftName = draftName.trim();
  const nameChanged = trimmedDraftName !== editSnapshot.name;
  const descriptionChanged = draftDescription !== editSnapshot.description;
  const hasChannelChanges = nameChanged || descriptionChanged;
  const canSaveChannelEdit =
    trimmedDraftName.length >= 1 &&
    trimmedDraftName.length <= 120 &&
    draftDescription.length <= 500 &&
    hasChannelChanges &&
    !updateChannel.isPending;

  const handleCancelEdit = () => {
    setDraftName(channel.name);
    setDraftDescription(channel.description);
    setEditing(false);
    requestAnimationFrame(() => editTriggerRef.current?.focus({ preventScroll: true }));
  };

  const handleCancelArchive = () => {
    setConfirmArchive(false);
    requestAnimationFrame(() => archiveTriggerRef.current?.focus({ preventScroll: true }));
  };

  const addMember = useMutation(
    orpc.messenger.memberAdd.mutationOptions({
      onSuccess: async () => {
        toast(t('memberAdded'), 'success');
        setAddSearch('');
        await invalidateMembers();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const removeMember = useMutation(
    orpc.messenger.memberRemove.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (_res, vars, ctx) => {
        if (
          ctx &&
          (captureCurrentOrg() !== ctx.originOrg || getCacheEpoch(queryClient) !== ctx.originEpoch)
        ) {
          return;
        }
        if (currentUserId && vars.userId.toLowerCase() === currentUserId.toLowerCase()) {
          queryClient.removeQueries({ queryKey: memberListQueryKey });
          setConfirmLeave(false);
          toast(t('leftChannel'), 'success');
          onLeftChannel(vars.channelId);
          void queryClient.invalidateQueries({
            predicate: (q) => Array.isArray(q.queryKey[0]) && q.queryKey[0].join('.') === 'messenger.channelList',
          });
        } else {
          await invalidateMembers();
          toast(t('memberRemoved'), 'success');
        }
      },
      onError: (err, _vars, ctx) => {
        if (
          ctx &&
          (captureCurrentOrg() !== ctx.originOrg || getCacheEpoch(queryClient) !== ctx.originEpoch)
        ) {
          return;
        }
        setConfirmLeave(false);
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const channelMembers = memberListQuery.data ?? [];
  const memberIdSet = useMemo(
    () => new Set(channelMembers.map((m) => m.userId.toLowerCase())),
    [channelMembers],
  );

  const addableMembers = useMemo(() => {
    const needle = addSearch.trim().toLowerCase();
    return members.filter((m) => {
      if (memberIdSet.has(m.userId.toLowerCase())) return false;
      if (!needle) return true;
      return (
        (m.displayName?.toLowerCase().includes(needle) ?? false) ||
        m.email.toLowerCase().includes(needle)
      );
    });
  }, [members, memberIdSet, addSearch]);

  const channelKindLabel =
    channel.kind === 'dm'
      ? t('kindDm')
      : channel.kind === 'private'
        ? t('kindPrivate')
        : t('kindPublic');

  return (
    <div className="space-y-4 p-4 text-xs" data-testid="messenger-settings-panel">
      <div className="space-y-3 border-b border-border/60 pb-3">
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl border border-primary/30 bg-primary/15 text-base font-bold text-primary"
          >
            {channel.kind === 'dm' ? '@' : '#'}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h3 className="truncate text-sm font-semibold text-foreground">{channel.name}</h3>
              {isArchived ? (
                <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-xs">
                  {tCh('archivedBadge')}
                </Badge>
              ) : null}
            </div>
            <p className="text-muted-foreground">
              {channelKindLabel}
              {!isDm && channelMembers.length > 0
                ? ` · ${tCh('memberCount', { count: String(channelMembers.length) })}`
                : ''}
            </p>
          </div>
          {canManageChannel && !editing ? (
            <Button
              ref={editTriggerRef}
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setEditSnapshot({ name: channel.name, description: channel.description });
                setDraftName(channel.name);
                setDraftDescription(channel.description);
                setEditing(true);
              }}
              className="min-h-11 shrink-0 gap-1 px-2 text-xs md:min-h-8"
              data-testid="messenger-settings-edit-btn"
            >
              <ProjectIcon name="edit" className="size-3.5" />
              <span>{t('editChannel')}</span>
            </Button>
          ) : null}
        </div>

        {editing && canManageChannel ? (
          <form
            className="space-y-2.5 rounded-lg border border-border/70 bg-background/80 p-3"
            data-testid="messenger-settings-edit-form"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.stopPropagation();
                handleCancelEdit();
              }
            }}
            onSubmit={(event) => {
              event.preventDefault();
              if (!canSaveChannelEdit) return;
              updateChannel.mutate({
                channelId: channel.id,
                ...(nameChanged ? { name: trimmedDraftName } : {}),
                ...(descriptionChanged ? { description: draftDescription } : {}),
              });
            }}
          >
            <div className="space-y-1">
              <label htmlFor={`messenger-edit-name-${channel.id}`} className="block text-xs font-medium text-foreground">
                {t('nameLabel')}
              </label>
              <Input
                ref={editNameInputRef}
                id={`messenger-edit-name-${channel.id}`}
                value={draftName}
                maxLength={120}
                onChange={(e) => setDraftName(e.target.value)}
                placeholder={t('namePlaceholder')}
                className="min-h-11 text-xs md:min-h-8"
                data-testid="messenger-settings-name-input"
              />
              {trimmedDraftName.length === 0 ? (
                <p className="text-xs text-destructive">{t('nameRequired')}</p>
              ) : null}
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label htmlFor={`messenger-edit-desc-${channel.id}`} className="text-xs font-medium text-foreground">
                  {t('descriptionLabel')}
                </label>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t('descriptionCount', { count: String(draftDescription.length) })}
                </span>
              </div>
              <Textarea
                id={`messenger-edit-desc-${channel.id}`}
                value={draftDescription}
                maxLength={500}
                rows={3}
                onChange={(e) => setDraftDescription(e.target.value)}
                placeholder={t('descriptionPlaceholder')}
                className="resize-none text-xs"
                data-testid="messenger-settings-description-input"
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleCancelEdit}
                className="min-h-11 text-xs md:min-h-8"
                data-testid="messenger-settings-edit-cancel"
              >
                {t('cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={!canSaveChannelEdit}
                className="min-h-11 text-xs md:min-h-8"
                data-testid="messenger-settings-edit-save"
              >
                {updateChannel.isPending ? t('saving') : t('saveChanges')}
              </Button>
            </div>
          </form>
        ) : channel.description ? (
          <div className="space-y-1">
            <div className="font-semibold text-foreground">{t('descriptionHeading')}</div>
            <p className="leading-relaxed text-muted-foreground">{channel.description}</p>
          </div>
        ) : canManageChannel ? (
          <p className="text-muted-foreground">{t('noDescription')}</p>
        ) : null}
      </div>

      {!isDm ? (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-foreground">
              {t('membersHeading')}
              {channelMembers.length > 0 ? ` (${channelMembers.length})` : ''}
            </span>
            {canAddMembers ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setAddingOpen((prev) => !prev)}
                className="min-h-11 px-2 text-xs text-primary md:min-h-7"
                data-testid="messenger-settings-add-member-toggle"
              >
                {addingOpen ? t('cancel') : t('addMember')}
              </Button>
            ) : null}
          </div>

          {addingOpen && canAddMembers ? (
            <div className="space-y-2 rounded-lg border border-border/70 bg-background/80 p-2.5">
              <Input
                value={addSearch}
                onChange={(e) => setAddSearch(e.target.value)}
                placeholder={t('searchMembersPlaceholder')}
                aria-label={t('searchMembersPlaceholder')}
                className="min-h-11 text-xs md:min-h-8"
                data-testid="messenger-settings-add-member-search"
              />
              {addableMembers.length === 0 ? (
                <p className="py-2 text-center text-xs text-muted-foreground">
                  {t('noAddableMembers')}
                </p>
              ) : (
                <ul className="max-h-40 divide-y divide-border/50 overflow-y-auto">
                  {addableMembers.map((m) => {
                    const label = m.displayName?.trim() || m.email;
                    return (
                      <li key={m.userId} className="flex items-center justify-between gap-2 py-1.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <UserAvatar
                            name={label}
                            seed={m.userId}
                            userId={m.userId}
                            orgSlug={slug}
                            avatarFileId={m.avatarFileId}
                            size="xs"
                            rounded="md"
                          />
                          <span className="truncate font-medium text-foreground">{label}</span>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={addMember.isPending}
                          onClick={() =>
                            addMember.mutate({
                              channelId: channel.id,
                              userId: m.userId,
                              role: 'member',
                            })
                          }
                          className="min-h-11 shrink-0 px-2 text-xs md:min-h-7"
                          data-testid={`messenger-settings-add-${m.userId}`}
                        >
                          {t('addAction')}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}

          {memberListQuery.isPending ? (
            <div className="space-y-2">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-9 w-full rounded-lg" />
              ))}
            </div>
          ) : memberListQuery.error ? (
            <ErrorText>{errorMessage(memberListQuery.error)}</ErrorText>
          ) : channelMembers.length === 0 ? (
            <p className="text-muted-foreground">{t('emptyMembers')}</p>
          ) : (
            <ul className="space-y-1">
              {channelMembers.map((member) => {
                const profile = memberProfiles.get(member.userId.toLowerCase());
                const label =
                  profile?.displayName ??
                  memberNames.get(member.userId) ??
                  memberNames.get(member.userId.toLowerCase()) ??
                  t('memberFallback');
                const isSelf =
                  currentUserId !== undefined &&
                  member.userId.toLowerCase() === currentUserId.toLowerCase();
                const subject: MessengerProfileSubject = profile
                  ? { ...profile, joinedAt: member.joinedAt }
                  : {
                      kind: 'human',
                      id: member.userId,
                      displayName: label,
                      subtitle: member.role === 'owner' ? t('channelOwner') : tRoles('member'),
                      roleLabel: member.role === 'owner' ? t('channelOwner') : tRoles('member'),
                      isMe: isSelf,
                      canDirectMessage: !isSelf && canParticipate,
                      joinedAt: member.joinedAt,
                    };
                return (
                  <li
                    key={member.id}
                    className="flex items-center justify-between gap-2 rounded-lg px-1.5 py-1 hover:bg-muted/50"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenProfile(subject)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                      data-testid={`messenger-settings-member-${member.userId}`}
                    >
                      <UserAvatar
                        name={label}
                        seed={member.userId}
                        userId={member.userId}
                        orgSlug={slug}
                        avatarFileId={subject.avatarFileId}
                        avatarUrl={subject.avatarUrl}
                        avatarDataUrl={subject.avatarDataUrl}
                        size="sm"
                        rounded="lg"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-foreground">{label}</span>
                        {subject.email ? (
                          <span className="block truncate text-xs text-muted-foreground">
                            {subject.email}
                          </span>
                        ) : null}
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      {member.role === 'owner' ? (
                        <Badge variant="outline" className="px-1.5 py-0 text-xs">
                          {t('channelOwner')}
                        </Badge>
                      ) : null}
                      {canRemoveOthers && !isSelf ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={removeMember.isPending}
                          aria-label={t('removeMemberAria', { name: label })}
                          onClick={() =>
                            removeMember.mutate({
                              channelId: channel.id,
                              userId: member.userId,
                            })
                          }
                          className="min-h-11 min-w-11 text-muted-foreground hover:text-destructive md:min-h-7 md:min-w-7"
                        >
                          <NavIcon name="close" className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}

      {(!isDm && onOpenWebhooks && isOrgAdmin) || canManageChannel || canLeave ? (
        <div className="space-y-2 border-t border-border/60 pt-3">
          {!isDm && onOpenWebhooks && isOrgAdmin ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onOpenWebhooks}
              className="min-h-11 w-full justify-between text-xs md:min-h-8"
            >
              <span>{tCh('webhooks')}</span>
              <ProjectIcon name="chevronRight" className="size-3.5 text-muted-foreground" />
            </Button>
          ) : null}

          {canManageChannel ? (
            isArchived ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={archiveChannel.isPending}
                onClick={() => archiveChannel.mutate({ channelId: channel.id, archived: false })}
                className="min-h-11 w-full gap-1.5 text-xs md:min-h-8"
                data-testid="messenger-settings-unarchive-btn"
              >
                <ProjectIcon name="archive" className="size-3.5" />
                <span>{t('unarchiveChannel')}</span>
              </Button>
            ) : confirmArchive ? (
              <div
                role="alertdialog"
                aria-label={t('archiveChannel')}
                aria-describedby={archiveConfirmDescId}
                className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5"
                data-testid="messenger-settings-archive-confirm-box"
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                    event.stopPropagation();
                    handleCancelArchive();
                  }
                }}
              >
                <p id={archiveConfirmDescId} className="text-xs leading-relaxed font-medium text-destructive">
                  {t('archiveConfirm')}
                </p>
                <div className="flex gap-2">
                  <Button
                    ref={cancelArchiveRef}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleCancelArchive}
                    className="min-h-11 flex-1 text-xs md:min-h-8"
                    data-testid="messenger-settings-archive-cancel"
                  >
                    {t('cancel')}
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={archiveChannel.isPending}
                    onClick={() => archiveChannel.mutate({ channelId: channel.id, archived: true })}
                    className="min-h-11 flex-1 text-xs md:min-h-8"
                    data-testid="messenger-settings-archive-confirm"
                  >
                    {t('archiveChannel')}
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                ref={archiveTriggerRef}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setConfirmArchive(true)}
                className="min-h-11 w-full gap-1.5 border-destructive/40 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive md:min-h-8"
                data-testid="messenger-settings-archive-btn"
              >
                <ProjectIcon name="archive" className="size-3.5" />
                <span>{t('archiveChannel')}</span>
              </Button>
            )
          ) : null}

          {canLeave ? (
            confirmLeave ? (
              <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5">
                <p className="text-xs font-medium text-destructive">{t('leaveConfirm')}</p>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={removeMember.isPending}
                    onClick={() => {
                      if (!currentUserId) return;
                      removeMember.mutate({ channelId: channel.id, userId: currentUserId });
                    }}
                    className="min-h-11 flex-1 text-xs md:min-h-8"
                    data-testid="messenger-settings-leave-confirm"
                  >
                    {t('leaveChannel')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmLeave(false)}
                    className="min-h-11 text-xs md:min-h-8"
                  >
                    {t('cancel')}
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setConfirmLeave(true)}
                className="min-h-11 w-full border-destructive/40 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive md:min-h-8"
                data-testid="messenger-settings-leave-btn"
              >
                {t('leaveChannel')}
              </Button>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ChannelSearchPanelBody({
  slug,
  channel,
  memberNames,
  memberProfiles,
  gmName,
  onSelectHit,
}: {
  slug: string;
  channel: MessengerChannelView;
  memberNames: ReadonlyMap<string, string>;
  memberProfiles: ReadonlyMap<string, MessengerProfileSubject>;
  gmName: string;
  onSelectHit: (hit: MessengerMessageSearchHit) => void;
}) {
  const t = useTranslations('messenger.search');
  const f = useFormat();
  const [queryText, setQueryText] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const isArchived = channel.archivedAt !== null;

  useEffect(() => {
    if (!isArchived) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [isArchived]);

  useEffect(() => {
    const trimmed = queryText.trim();
    if (trimmed.length < 2) {
      setDebouncedQuery('');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedQuery(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [queryText]);

  const searchEnabled = !isArchived && debouncedQuery.length >= 2;
  const searchQuery = useQuery({
    ...orpc.messenger.messageSearch.queryOptions({
      input: {
        q: debouncedQuery.slice(0, 100),
        channelId: channel.id,
        limit: 20,
      },
    }),
    enabled: searchEnabled,
    staleTime: 15_000,
  });

  if (isArchived) {
    return (
      <div
        className="flex flex-col items-center justify-center space-y-2 p-6 text-center"
        data-testid="messenger-search-panel"
      >
        <ProjectIcon name="archive" className="size-7 text-muted-foreground/60" />
        <p className="text-xs text-muted-foreground" data-testid="messenger-search-archived">
          {t('archivedDisabled')}
        </p>
      </div>
    );
  }

  const hits = searchQuery.data?.hits ?? [];
  const trimmedCurrent = queryText.trim();

  return (
    <div className="flex h-full flex-col" data-testid="messenger-search-panel">
      <div className="shrink-0 border-b border-border/60 p-3">
        <div className="relative flex items-center">
          <NavIcon
            name="search"
            className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground"
          />
          <Input
            ref={inputRef}
            type="search"
            value={queryText}
            maxLength={100}
            onChange={(e) => setQueryText(e.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing && queryText.length > 0) {
                event.stopPropagation();
                setQueryText('');
                setDebouncedQuery('');
              }
            }}
            placeholder={t('placeholder')}
            aria-label={t('inputLabel')}
            className="min-h-11 pr-9 pl-8 text-xs md:min-h-9"
            data-testid="messenger-search-input"
          />
          {queryText.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('clearLabel')}
              onClick={() => {
                setQueryText('');
                setDebouncedQuery('');
                inputRef.current?.focus({ preventScroll: true });
              }}
              className="absolute right-0.5 min-h-11 min-w-11 text-muted-foreground hover:text-foreground md:min-h-7 md:min-w-7"
              data-testid="messenger-search-clear"
            >
              <NavIcon name="close" className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {trimmedCurrent.length < 2 ? (
          <p className="py-6 text-center text-xs text-muted-foreground" data-testid="messenger-search-hint">
            {t('minCharsHint')}
          </p>
        ) : searchQuery.isPending || debouncedQuery !== trimmedCurrent ? (
          <div aria-busy="true" className="space-y-2.5">
            {[0, 1, 2].map((i) => (
              <div key={i} className="space-y-1.5 rounded-lg border border-border/50 p-2.5">
                <Skeleton className="h-3 w-28" />
                <Skeleton className="h-3.5 w-full" />
              </div>
            ))}
          </div>
        ) : searchQuery.error ? (
          <div className="space-y-2 py-2">
            <ErrorText>{errorMessage(searchQuery.error)}</ErrorText>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void searchQuery.refetch()}
              className="min-h-11 text-xs md:min-h-8"
            >
              {t('retry')}
            </Button>
          </div>
        ) : hits.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center space-y-1.5 py-8 text-center"
            data-testid="messenger-search-empty"
          >
            <NavIcon name="search" className="size-6 text-muted-foreground/60" />
            <p className="text-xs font-medium text-foreground">{t('emptyTitle')}</p>
            <p className="max-w-60 text-xs text-muted-foreground">
              {t('emptyBody', { query: debouncedQuery })}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="px-1 text-xs text-muted-foreground">
              {t('resultCount', { count: String(hits.length) })}
            </p>
            <ul className="space-y-1.5" data-testid="messenger-search-results">
              {hits.map((hit) => {
                const authorLabel =
                  hit.senderKind === 'vy'
                    ? gmName
                    : hit.senderKind === 'system'
                      ? t('systemSender')
                      : hit.senderKind === 'app'
                        ? t('appSender')
                        : hit.authorUserId
                          ? memberNames.get(hit.authorUserId) ??
                            memberNames.get(hit.authorUserId.toLowerCase()) ??
                            t('unknownSender')
                          : t('unknownSender');
                const authorProfile =
                  hit.senderKind === 'user' && hit.authorUserId
                    ? memberProfiles.get(hit.authorUserId.toLowerCase()) ?? null
                    : null;
                return (
                  <li key={hit.messageId}>
                    <button
                      type="button"
                      onClick={() => onSelectHit(hit)}
                      className="flex min-h-11 w-full flex-col gap-1 rounded-lg border border-border/70 bg-background/70 p-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none"
                      data-testid={`messenger-search-hit-${hit.messageId}`}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <UserAvatar
                            name={authorLabel}
                            seed={hit.authorUserId ?? hit.senderKind}
                            userId={authorProfile ? (authorProfile.userId ?? authorProfile.id) : undefined}
                            orgSlug={slug}
                            avatarFileId={authorProfile?.avatarFileId}
                            size="xs"
                            rounded="md"
                            isAi={hit.senderKind === 'vy'}
                            isApp={hit.senderKind === 'app'}
                            isSystem={hit.senderKind === 'system'}
                          />
                          <span className="truncate text-xs font-medium text-foreground">
                            {authorLabel}
                          </span>
                        </div>
                        <time
                          dateTime={hit.createdAt}
                          className="shrink-0 text-xs tabular-nums text-muted-foreground"
                        >
                          {f.date(hit.createdAt)}
                        </time>
                      </div>
                      <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                        {hit.excerpt}
                      </p>
                      {hit.parentMessageId ? (
                        <Badge variant="outline" className="w-fit px-1.5 py-0 text-xs">
                          {t('threadReplyBadge')}
                        </Badge>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

function FilesLinksPanelBody({
  slug,
  channel,
  messages,
  memberNames,
  gmName,
  mentionCandidates,
}: {
  slug: string;
  channel: MessengerChannelView;
  messages: readonly MessengerMessageView[];
  memberNames: ReadonlyMap<string, string>;
  gmName: string;
  mentionCandidates?: MessengerMentionCandidatesResult | undefined;
}) {
  const t = useTranslations('messenger.files');
  const tAtt = useTranslations('messenger.attachments');
  const locale: Locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const [tab, setTab] = useState<'files' | 'links'>('links');
  const [lightbox, setLightbox] = useState<LightboxImageState | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const links = useMemo(() => extractLinksFromMessages(messages), [messages]);

  const filesQuery = useQuery({
    ...orpc.messenger.attachmentList.queryOptions({
      input: { channelId: channel.id, limit: 50 },
    }),
    staleTime: 15_000,
  });
  const sharedFiles = filesQuery.data?.items ?? [];

  const handleDownloadSharedFile = async (fileId: string, filename: string) => {
    setDownloadingId(fileId);
    try {
      const blob = await fetchMessengerAttachmentBlob(channel.id, fileId, slug);
      triggerBlobDownload(blob, filename);
    } catch {
      toast(tAtt('downloadFailed'), 'error');
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div className="flex h-full flex-col" data-testid="messenger-files-panel">
      <div
        role="tablist"
        aria-label={t('tabsLabel')}
        className="flex shrink-0 gap-4 border-b border-border/60 px-4 text-xs"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'links'}
          onClick={() => setTab('links')}
          className={cn(
            'relative min-h-11 py-2.5 font-medium transition-colors md:min-h-9',
            tab === 'links' ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
          )}
          data-testid="messenger-files-tab-links"
        >
          {t('linksTab', { count: String(links.length) })}
          {tab === 'links' ? (
            <span aria-hidden="true" className="absolute right-0 bottom-0 left-0 h-0.5 bg-primary" />
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'files'}
          onClick={() => setTab('files')}
          className={cn(
            'relative min-h-11 py-2.5 font-medium transition-colors md:min-h-9',
            tab === 'files' ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
          )}
          data-testid="messenger-files-tab-files"
        >
          {filesQuery.data
            ? filesQuery.data.hasMore
              ? t('filesTabCountMore', { count: String(sharedFiles.length) })
              : t('filesTabCount', { count: String(sharedFiles.length) })
            : t('filesTab')}
          {tab === 'files' ? (
            <span aria-hidden="true" className="absolute right-0 bottom-0 left-0 h-0.5 bg-primary" />
          ) : null}
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {tab === 'files' ? (
          filesQuery.isPending ? (
            <div aria-busy="true" className="space-y-2">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-14 w-full rounded-lg" />
              ))}
            </div>
          ) : filesQuery.error ? (
            <div className="space-y-2 py-2">
              <ErrorText>{errorMessage(filesQuery.error)}</ErrorText>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void filesQuery.refetch()}
                className="min-h-11 text-xs md:min-h-8"
              >
                {t('retry')}
              </Button>
            </div>
          ) : sharedFiles.length === 0 ? (
            <div className="flex flex-col items-center justify-center space-y-2 px-3 py-10 text-center">
              <ProjectIcon name="file" className="size-8 text-muted-foreground/60" />
              <p className="text-xs font-medium text-foreground">{t('emptyFilesTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('emptyFilesBody')}</p>
            </div>
          ) : (
            <div className="space-y-2">
              <ul className="space-y-2" data-testid="messenger-shared-files-list">
                {sharedFiles.map((file) => {
                  const authorLabel = file.authorUserId
                    ? memberNames.get(file.authorUserId) ??
                      memberNames.get(file.authorUserId.toLowerCase()) ??
                      t('unknownSender')
                    : t('unknownSender');
                  const isImage = isSafeMessengerInlineImage(file.contentType);
                  return (
                    <li
                      key={`${file.messageId}:${file.fileId}`}
                      className="flex items-center gap-2.5 rounded-lg border border-border/70 bg-background/70 p-2"
                      data-testid={`messenger-shared-file-${file.fileId}`}
                    >
                      {isImage ? (
                        <MessengerImageThumbnail
                          slug={slug}
                          channelId={channel.id}
                          attachment={file}
                          compact
                          onOpenLightbox={setLightbox}
                        />
                      ) : (
                        <div className="flex size-11 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                          <ProjectIcon name="file" className="size-4" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium text-foreground">{file.filename}</p>
                        <p className="mt-0.5 truncate text-xs tabular-nums text-muted-foreground">
                          {formatFileSize(file.sizeBytes, locale)} · {authorLabel} · {f.date(file.createdAt)}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={downloadingId === file.fileId}
                        onClick={() => void handleDownloadSharedFile(file.fileId, file.filename)}
                        aria-label={tAtt('downloadFile', { name: file.filename })}
                        className="min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground md:min-h-8 md:min-w-8"
                        data-testid={`messenger-shared-file-download-${file.fileId}`}
                      >
                        <ProjectIcon name="download" className="size-4" />
                      </Button>
                    </li>
                  );
                })}
              </ul>
              {filesQuery.data?.hasMore ? (
                <p className="px-1 text-center text-xs text-muted-foreground">
                  {t('recentFilesNote', { count: String(sharedFiles.length) })}
                </p>
              ) : null}
            </div>
          )
        ) : links.length === 0 ? (
          <div className="flex flex-col items-center justify-center space-y-2 px-3 py-10 text-center">
            <ProjectIcon name="link" className="size-8 text-muted-foreground/60" />
            <p className="text-xs font-medium text-foreground">{t('emptyLinksTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('emptyLinksBody')}</p>
          </div>
        ) : (
          <ul className="space-y-2">
            {links.map((item) => {
              const coworkerKey = item.coworkerKey ?? 'gm';
              const authorLabel =
                item.senderKind === 'vy'
                  ? mentionCandidates?.coworkers.find((cw) => cw.coworkerKey === coworkerKey)?.displayName?.trim() ||
                    (coworkerKey === 'gm' ? gmName : COWORKER_ROSTER[coworkerKey])
                  : item.authorUserId
                    ? memberNames.get(item.authorUserId) ??
                      memberNames.get(item.authorUserId.toLowerCase()) ??
                      t('unknownSender')
                    : item.appName ?? t('unknownSender');
              return (
                <li key={item.key}>
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    referrerPolicy="no-referrer"
                    className="block rounded-lg border border-border/70 bg-background/70 p-2.5 transition-colors hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                  >
                    <p className="truncate text-xs font-medium text-primary">{item.label}</p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {item.hostname} · {authorLabel} · {f.time(item.createdAt)}
                    </p>
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <MessengerLightboxModal image={lightbox} slug={slug} onClose={() => setLightbox(null)} />
    </div>
  );
}

function PinsPanelBody({
  slug,
  channel,
}: {
  slug: string;
  channel: MessengerChannelView;
}) {
  const t = useTranslations('messenger.pins');
  const tObj = useTranslations('messenger.objectTypes');
  const tCh = useTranslations('messenger.channel');

  return (
    <div className="space-y-3 p-4 text-xs" data-testid="messenger-pins-panel">
      {channel.description ? (
        <div className="space-y-1.5 rounded-xl border border-warning/40 bg-warning/10 p-3">
          <div className="font-semibold text-foreground">{t('channelPurposeHeading')}</div>
          <p className="leading-relaxed text-foreground">{channel.description}</p>
        </div>
      ) : null}

      {channel.objectType && channel.objectId ? (
        <div className="space-y-1.5 rounded-xl border border-border/70 bg-background/70 p-3">
          <div className="font-semibold text-foreground">{t('linkedRecordHeading')}</div>
          <Link
            to={objectRecordPath(slug, channel.objectType, channel.objectId) as never}
            className="inline-flex min-h-11 items-center gap-1.5 text-xs font-medium text-primary hover:underline md:min-h-7"
          >
            <Badge variant="outline" className="px-1.5 py-0 text-xs">
              {tObj(channel.objectType)}
            </Badge>
            <span>{tCh('objectLinkLabel')}</span>
          </Link>
        </div>
      ) : null}

      <div className="flex flex-col items-center justify-center space-y-2 rounded-xl border border-dashed border-border/70 px-3 py-8 text-center">
        <ProjectIcon name="pin" className="size-7 text-muted-foreground/60" />
        <p className="text-xs font-medium text-foreground">{t('emptyTitle')}</p>
        <p className="text-xs text-muted-foreground">{t('emptyBody')}</p>
      </div>
    </div>
  );
}

export interface MessengerChatRightPanelProps {
  panel: MessengerRightPanelState | null;
  orgId?: string | undefined;
  slug: string;
  channel: MessengerChannelView;
  messages: readonly MessengerMessageView[];
  gmName: string;
  currentUserId: string | undefined;
  currentUserDisplayName?: string | null | undefined;
  members: readonly MessengerOrgMember[];
  memberNames: ReadonlyMap<string, string>;
  memberProfiles: ReadonlyMap<string, MessengerProfileSubject>;
  mentionCandidates?: MessengerMentionCandidatesResult | undefined;
  onMentionQueryChange?: ((query: string) => void) | undefined;
  role: Role | undefined;
  modules: readonly string[];
  aiMeter?: AiMeterData | undefined;
  todayItems?: readonly TodayItem[] | undefined;
  todayLoading?: boolean | undefined;
  todayError?: boolean | undefined;
  canApprove: boolean;
  isOrgAdmin: boolean;
  canParticipate: boolean;
  canSend: boolean;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiStatus: AiAvailabilityStatus;
  canCreateTask: boolean;
  canSaveNote: boolean;
  canPackageThread: boolean;
  projectsEnabled: boolean;
  cardPreviews?: ReadonlyMap<string, ProjectMessengerCardPreviewCard | null> | undefined;
  live: boolean;
  highlightedMessageId?: string | null | undefined;
  highlightSeq?: number | undefined;
  onHighlightTargetRendered?: ((messageId: string) => void) | undefined;
  onHighlightTargetMissing?: ((messageId: string) => void) | undefined;
  onClose: () => void;
  onOpenProfile: (subject: MessengerProfileSubject) => void;
  onStartDm: (userId: string) => void;
  onOpenWebhooks?: (() => void) | undefined;
  onLeftChannel: (channelId: string) => void;
  onChannelArchived?: ((channelId: string) => void) | undefined;
  onSelectSearchHit?: ((hit: MessengerMessageSearchHit) => void) | undefined;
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

export function MessengerChatRightPanel({
  panel,
  orgId,
  slug,
  channel,
  messages,
  gmName,
  currentUserId,
  currentUserDisplayName,
  members,
  memberNames,
  memberProfiles,
  mentionCandidates,
  onMentionQueryChange,
  role,
  modules,
  aiMeter,
  todayItems = [],
  todayLoading = false,
  todayError = false,
  canApprove,
  isOrgAdmin,
  canParticipate,
  canSend,
  canUseVy,
  permissionsLoaded,
  aiStatus,
  canCreateTask,
  canSaveNote,
  canPackageThread,
  projectsEnabled,
  cardPreviews,
  live,
  highlightedMessageId = null,
  highlightSeq = 0,
  onHighlightTargetRendered,
  onHighlightTargetMissing,
  onClose,
  onOpenProfile,
  onStartDm,
  onOpenWebhooks,
  onLeftChannel,
  onChannelArchived,
  onSelectSearchHit,
  onToggleReaction,
  onCreateTask,
  onSaveThreadNote,
  onOpenVyPackager,
  onThreadRepliesChange,
  onEditMessage,
  onDeleteMessage,
  onApprovalDecided,
  onReplySent,
}: MessengerChatRightPanelProps) {
  const t = useTranslations('messenger.rightPanel');
  const tc = useTranslations('common');
  const tVy = useTranslations('nav.vyDrawer');
  const isWide = useIsWideDesktop();
  const asideRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const isOverlayOpen = panel !== null && !isWide;

  useEffect(() => {
    if (!panel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [panel, onClose]);

  useEffect(() => {
    if (!isOverlayOpen || typeof document === 'undefined') return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !asideRef.current?.contains(active)) {
      openerRef.current = active;
    }
    const rafId = requestAnimationFrame(() => {
      if (asideRef.current && !asideRef.current.contains(document.activeElement)) {
        const focusTarget =
          asideRef.current.querySelector<HTMLElement>('[data-testid="messenger-right-panel-close"]') ??
          asideRef.current;
        focusTarget.focus({ preventScroll: true });
      }
    });
    return () => {
      cancelAnimationFrame(rafId);
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && opener.isConnected) {
        requestAnimationFrame(() => opener.focus({ preventScroll: true }));
      }
    };
  }, [isOverlayOpen]);

  if (!panel) return null;

  const isOverlay = !isWide;
  const panelMode = isOverlay ? 'overlay' : 'push';

  const handleOverlayKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!isOverlay || event.key !== 'Tab' || !asideRef.current) return;
    const focusables = [...asideRef.current.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )].filter((el) => el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const panelTitle =
    panel.kind === 'profile'
      ? t('profileTitle')
      : panel.kind === 'settings'
        ? t('settingsTitle')
        : panel.kind === 'search'
          ? t('searchTitle')
          : panel.kind === 'files'
            ? t('filesTitle')
            : panel.kind === 'pins'
              ? t('pinsTitle')
              : panel.kind === 'thread'
                ? t('threadTitle')
                : gmName;

  return (
    <>
      {isOverlay ? (
        <div
          aria-hidden="true"
          onClick={onClose}
          className="absolute inset-0 z-20 bg-background/50 backdrop-blur-[1px]"
          data-testid="messenger-right-panel-backdrop"
        />
      ) : null}

      <aside
        ref={asideRef}
        tabIndex={isOverlay ? -1 : undefined}
        role={isOverlay ? 'dialog' : undefined}
        aria-modal={isOverlay ? true : undefined}
        aria-label={panelTitle}
        onKeyDown={handleOverlayKeyDown}
        data-testid="messenger-right-panel"
        data-panel-kind={panel.kind}
        data-panel-mode={panelMode}
        className={cn(
          'flex min-h-0 flex-col border-l border-border/70 bg-background outline-none',
          isOverlay
            ? 'absolute top-0 right-0 bottom-0 z-30 w-[340px] max-w-[92vw] shadow-sm'
            : 'relative w-[340px] shrink-0 xl:w-[360px]',
        )}
      >
        {panel.kind === 'thread' ? (
          <MessengerThreadPanel
            embedded
            slug={slug}
            channelId={channel.id}
            channelName={channel.name}
            parentMessage={panel.parentMessage}
            gmName={gmName}
            currentUserId={currentUserId}
            currentUserDisplayName={currentUserDisplayName}
            memberNames={memberNames}
            memberProfiles={memberProfiles}
            mentionCandidates={mentionCandidates}
            onMentionQueryChange={onMentionQueryChange}
            canApprove={canApprove}
            isOrgAdmin={isOrgAdmin}
            canManageCoworkers={isOrgAdmin}
            canSend={canSend}
            canCreateTask={canCreateTask}
            canSaveNote={canSaveNote}
            canPackageThread={canPackageThread}
            projectsEnabled={projectsEnabled}
            cardPreviews={cardPreviews}
            canUseVy={canUseVy}
            permissionsLoaded={permissionsLoaded}
            aiStatus={aiStatus}
            live={live}
            highlightedMessageId={highlightedMessageId}
            highlightSeq={highlightSeq}
            onHighlightTargetRendered={onHighlightTargetRendered}
            onHighlightTargetMissing={onHighlightTargetMissing}
            onClose={onClose}
            onOpenProfile={onOpenProfile}
            onStartDm={onStartDm}
            onToggleReaction={onToggleReaction}
            onCreateTask={onCreateTask}
            onSaveThreadNote={onSaveThreadNote}
            onOpenVyPackager={onOpenVyPackager}
            onThreadRepliesChange={onThreadRepliesChange}
            onEditMessage={onEditMessage}
            onDeleteMessage={onDeleteMessage}
            onApprovalDecided={onApprovalDecided}
            onReplySent={onReplySent}
          />
        ) : panel.kind === 'vy' ? (
          <>
            <PanelHeader
              title={gmName}
              leading={
                <CoworkerAttribution coworker="gm" name={gmName} showRole className="min-w-0" />
              }
              actions={
                <Link
                  to="/$slug/vy"
                  params={{ slug }}
                  aria-label={tVy('openFullPage')}
                  className={cn(
                    buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
                    'min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground md:min-h-8 md:min-w-8',
                  )}
                >
                  <ProjectIcon name="externalLink" className="size-4" />
                </Link>
              }
              onClose={onClose}
              closeLabel={tc('close')}
            />
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <VyDrawerBody
                orgId={orgId}
                slug={slug}
                open
                onClose={onClose}
                gmName={gmName}
                canUseVy={canUseVy}
                permissionsLoaded={permissionsLoaded}
                aiMeter={aiMeter}
                todayItems={todayItems}
                todayLoading={todayLoading}
                todayError={todayError}
                role={role}
                modules={modules}
                canApproveFinance={canApprove}
              />
            </div>
          </>
        ) : (
          <>
            <PanelHeader
              title={panelTitle}
              onClose={onClose}
              closeLabel={tc('close')}
            />
            <div className="app-shell-scroll min-h-0 flex-1 overflow-y-auto">
              {panel.kind === 'profile' ? (
                <ProfilePanelBody
                  slug={slug}
                  subject={panel.subject}
                  memberProfiles={memberProfiles}
                  onStartDm={onStartDm}
                />
              ) : panel.kind === 'settings' ? (
                <ChannelSettingsPanelBody
                  key={channel.id}
                  slug={slug}
                  channel={channel}
                  members={members}
                  memberNames={memberNames}
                  memberProfiles={memberProfiles}
                  currentUserId={currentUserId}
                  canParticipate={canParticipate}
                  isOrgAdmin={isOrgAdmin}
                  onOpenProfile={onOpenProfile}
                  onOpenWebhooks={onOpenWebhooks}
                  onLeftChannel={onLeftChannel}
                  onChannelArchived={onChannelArchived}
                />
              ) : panel.kind === 'search' ? (
                <ChannelSearchPanelBody
                  key={channel.id}
                  slug={slug}
                  channel={channel}
                  memberNames={memberNames}
                  memberProfiles={memberProfiles}
                  gmName={gmName}
                  onSelectHit={(hit) => onSelectSearchHit?.(hit)}
                />
              ) : panel.kind === 'files' ? (
                <FilesLinksPanelBody
                  key={channel.id}
                  slug={slug}
                  channel={channel}
                  messages={messages}
                  memberNames={memberNames}
                  gmName={gmName}
                  mentionCandidates={mentionCandidates}
                />
              ) : (
                <PinsPanelBody slug={slug} channel={channel} />
              )}
            </div>
          </>
        )}
      </aside>
    </>
  );
}
