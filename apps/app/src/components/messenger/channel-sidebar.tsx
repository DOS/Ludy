// SPDX-License-Identifier: AGPL-3.0-only
// Channel, DM, and Object-linked Thread sidebar for Ludy Messenger (#9639, Refs #9274).
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerChannelView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { partitionChannels } from '../../lib/messenger.ts';

export interface MessengerChannelSidebarProps {
  channels: readonly MessengerChannelView[];
  selectedChannelId: string | null;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  onSelectChannel: (channelId: string) => void;
  onOpenCreateChannel: () => void;
  onOpenStartDm: () => void;
  canCreateChannel: boolean;
  isPending?: boolean | undefined;
}

export function MessengerChannelSidebar({
  channels,
  selectedChannelId,
  searchQuery,
  onSearchChange,
  onSelectChannel,
  onOpenCreateChannel,
  onOpenStartDm,
  canCreateChannel,
  isPending = false,
}: MessengerChannelSidebarProps) {
  const t = useTranslations('messenger.sidebar');
  const tc = useTranslations('common');
  const tObj = useTranslations('messenger.objectTypes');

  const { channels: teamChannels, dms, objectThreads } = useMemo(
    () => partitionChannels(channels, searchQuery),
    [channels, searchQuery],
  );

  const renderChannelRow = (channel: MessengerChannelView, prefix: string) => {
    const active = channel.id === selectedChannelId;
    const hasUnread = channel.unreadCount > 0;
    return (
      <li key={channel.id}>
        <button
          type="button"
          onClick={() => onSelectChannel(channel.id)}
          aria-current={active ? 'true' : undefined}
          className={cn(
            'flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-9 md:py-1.5',
            active
              ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground dark:hover:bg-foreground/15 dark:hover:text-foreground'
              : hasUnread
                ? 'font-medium text-foreground hover:bg-foreground/[0.05]'
                : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
          )}
          data-testid={`messenger-channel-item-${channel.id}`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground">
              {prefix}
            </span>
            <span className="truncate">{channel.name}</span>
          </span>
          {hasUnread ? (
            <Badge
              variant="default"
              className="shrink-0 px-1.5 py-0 text-xs tabular-nums"
              aria-label={t('unreadBadge', { count: String(channel.unreadCount) })}
              data-testid={`messenger-unread-${channel.id}`}
            >
              {channel.unreadCount > 99 ? '99+' : channel.unreadCount}
            </Badge>
          ) : null}
        </button>
      </li>
    );
  };

  return (
    <aside
      aria-label={t('channelsHeading')}
      className="flex h-full min-h-0 flex-col border-r border-border/60 bg-background"
      data-testid="messenger-channel-sidebar"
    >
      <div className="border-b border-border/60 p-3">
        <Input
          type="search"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t('searchPlaceholder')}
          aria-label={t('searchPlaceholder')}
          className="min-h-11 md:min-h-9"
          data-testid="messenger-channel-search"
        />
      </div>

      <div className="app-shell-scroll min-h-0 flex-1 space-y-5 overflow-y-auto p-3">
        <section aria-labelledby="messenger-channels-heading" className="space-y-1">
          <div className="flex items-center justify-between px-1">
            <h2
              id="messenger-channels-heading"
              className="text-xs font-semibold text-muted-foreground"
            >
              {t('channelsHeading')}
            </h2>
            {canCreateChannel ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onOpenCreateChannel}
                className="min-h-11 min-w-11 px-2 text-xs motion-reduce:transition-none md:min-h-7 md:min-w-7"
                aria-label={t('createChannel')}
                data-testid="messenger-create-channel-btn"
              >
                +
              </Button>
            ) : null}
          </div>
          {isPending && channels.length === 0 ? (
            <div aria-busy="true" data-testid="messenger-channels-skeleton" className="space-y-1.5 px-1 py-1">
              <span className="sr-only">{tc('loading')}</span>
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-9 w-full rounded-xl" />
              ))}
            </div>
          ) : teamChannels.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('emptyChannels')}</p>
          ) : (
            <ul className="space-y-0.5">
              {teamChannels.map((ch) => renderChannelRow(ch, ch.kind === 'private' ? '🔒' : '#'))}
            </ul>
          )}
        </section>

        <section aria-labelledby="messenger-dms-heading" className="space-y-1">
          <div className="flex items-center justify-between px-1">
            <h2
              id="messenger-dms-heading"
              className="text-xs font-semibold text-muted-foreground"
            >
              {t('dmsHeading')}
            </h2>
            {canCreateChannel ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onOpenStartDm}
                className="min-h-11 min-w-11 px-2 text-xs motion-reduce:transition-none md:min-h-7 md:min-w-7"
                aria-label={t('startDm')}
                data-testid="messenger-start-dm-btn"
              >
                +
              </Button>
            ) : null}
          </div>
          {isPending && channels.length === 0 ? (
            <div aria-busy="true" className="space-y-1.5 px-1 py-1">
              <span className="sr-only">{tc('loading')}</span>
              {[0, 1].map((i) => (
                <Skeleton key={i} className="h-9 w-full rounded-lg" />
              ))}
            </div>
          ) : dms.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('emptyDms')}</p>
          ) : (
            <ul className="space-y-0.5">{dms.map((ch) => renderChannelRow(ch, '@'))}</ul>
          )}
        </section>

        {objectThreads.length > 0 ? (
          <section aria-labelledby="messenger-objects-heading" className="space-y-1">
            <div className="flex items-center justify-between px-1">
              <h2
                id="messenger-objects-heading"
                className="text-xs font-semibold text-muted-foreground"
              >
                {t('objectsHeading')}
              </h2>
            </div>
            <ul className="space-y-0.5">
              {objectThreads.map((ch) =>
                renderChannelRow(ch, ch.objectType ? `[${tObj(ch.objectType)}]` : '#'),
              )}
            </ul>
          </section>
        ) : null}
      </div>
    </aside>
  );
}
