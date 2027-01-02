// SPDX-License-Identifier: AGPL-3.0-only
// Channel, DM, and Object-linked Thread sidebar for Ludy Messenger (#9639, #13395, Refs #9274):
// DingTalk/Lark-style `Chat v` filter header + single `+` quick-create menu (search unified in GlobalTopBar Cmd+K).
import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerChannelView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import {
  MESSENGER_SIDEBAR_FILTERS,
  computeSidebarFilterCounts,
  filterChannelsBySidebarFilter,
  partitionChannels,
  type MessengerSidebarFilter,
} from '../../lib/messenger.ts';
import {
  createHoverPrefetchScheduler,
  type HoverPrefetchScheduler,
} from '../../lib/messenger-prefetch.ts';

export interface MessengerChannelSidebarProps {
  channels: readonly MessengerChannelView[];
  selectedChannelId: string | null;
  activeFilter?: MessengerSidebarFilter | undefined;
  onFilterChange?: ((filter: MessengerSidebarFilter) => void) | undefined;
  onSelectChannel: (channelId: string) => void;
  onPrefetchChannel?: ((channelId: string) => void) | undefined;
  onOpenCreateChannel: () => void;
  onOpenStartDm: () => void;
  canCreateChannel: boolean;
  isPending?: boolean | undefined;
  /** Desktop-only collapse action (Chat/Messenger is the only app keeping a desktop collapse toggle, #14472). */
  onCollapseDesktop?: (() => void) | undefined;
  collapseButtonRef?: Ref<HTMLButtonElement> | undefined;
}

const FILTER_SET: ReadonlySet<string> = new Set(MESSENGER_SIDEBAR_FILTERS);

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

export function MessengerChannelSidebar({
  channels,
  selectedChannelId,
  activeFilter: controlledFilter,
  onFilterChange,
  onSelectChannel,
  onPrefetchChannel,
  onOpenCreateChannel,
  onOpenStartDm,
  canCreateChannel,
  isPending = false,
  onCollapseDesktop,
  collapseButtonRef,
}: MessengerChannelSidebarProps) {
  const t = useTranslations('messenger.sidebar');
  const tc = useTranslations('common');
  const tObj = useTranslations('messenger.objectTypes');

  const onPrefetchChannelRef = useRef(onPrefetchChannel);
  onPrefetchChannelRef.current = onPrefetchChannel;
  const selectedChannelIdRef = useRef(selectedChannelId);
  selectedChannelIdRef.current = selectedChannelId;
  const schedulerRef = useRef<HoverPrefetchScheduler | null>(null);

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((channelId) => {
      if (channelId !== selectedChannelIdRef.current) {
        onPrefetchChannelRef.current?.(channelId);
      }
    });
    schedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      if (schedulerRef.current === scheduler) {
        schedulerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    schedulerRef.current?.cancel();
  }, [selectedChannelId]);

  const [internalFilter, setInternalFilter] = useState<MessengerSidebarFilter>('all');
  const currentFilter = controlledFilter ?? internalFilter;

  const handleFilterChange = (next: string) => {
    if (!FILTER_SET.has(next)) return;
    const typed = next as MessengerSidebarFilter;
    if (controlledFilter === undefined) {
      setInternalFilter(typed);
    }
    onFilterChange?.(typed);
  };

  const filterCounts = useMemo(() => computeSidebarFilterCounts(channels), [channels]);
  const filteredChannels = useMemo(
    () => filterChannelsBySidebarFilter(channels, currentFilter),
    [channels, currentFilter],
  );
  const { channels: teamChannels, dms, objectThreads } = useMemo(
    () => partitionChannels(filteredChannels),
    [filteredChannels],
  );

  const filterOptions: readonly {
    id: MessengerSidebarFilter;
    label: string;
    icon: ReactNode;
    unreadCount: number;
  }[] = [
    {
      id: 'all',
      label: t('filters.all'),
      icon: <NavIcon name="messenger" className="size-4" />,
      unreadCount: filterCounts.allUnread,
    },
    {
      id: 'unread',
      label: t('filters.unread'),
      icon: <NavIcon name="settingsNotifications" className="size-4" />,
      unreadCount: filterCounts.unreadChannels,
    },
    {
      id: 'dm',
      label: t('filters.dm'),
      icon: <ProjectIcon name="user" className="size-4" />,
      unreadCount: filterCounts.dmUnread,
    },
    {
      id: 'group',
      label: t('filters.group'),
      icon: <ProjectIcon name="users" className="size-4" />,
      unreadCount: filterCounts.groupUnread,
    },
    {
      id: 'mentions',
      label: t('filters.mentions'),
      icon: <NavIcon name="atSign" className="size-4" />,
      unreadCount: filterCounts.mentionUnread,
    },
    {
      id: 'object',
      label: t('filters.object'),
      icon: <ProjectIcon name="link" className="size-4" />,
      unreadCount: filterCounts.objectUnread,
    },
  ];

  const activeFilterLabel = currentFilter === 'all' ? t('chatTitle') : t(`filters.${currentFilter}`);
  const headerUnreadCount =
    filterOptions.find((option) => option.id === currentFilter)?.unreadCount ?? filterCounts.allUnread;
  const totalVisible = teamChannels.length + dms.length + objectThreads.length;

  const renderChannelRow = (channel: MessengerChannelView, prefix: string) => {
    const active = channel.id === selectedChannelId;
    const hasUnread = channel.unreadCount > 0;
    const mentionCount = channel.unreadMentionCount ?? 0;
    const schedulePrefetch = () => {
      if (!active && onPrefetchChannelRef.current) {
        schedulerRef.current?.schedule(channel.id);
      }
    };
    const cancelPrefetch = () => {
      schedulerRef.current?.cancel(channel.id);
    };
    return (
      <li key={channel.id}>
        <button
          type="button"
          onClick={() => {
            schedulerRef.current?.cancel();
            onSelectChannel(channel.id);
          }}
          onPointerEnter={(event) => {
            if (event.pointerType === 'touch') return;
            schedulePrefetch();
          }}
          onPointerLeave={cancelPrefetch}
          onFocus={schedulePrefetch}
          onBlur={cancelPrefetch}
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
          <span className="flex shrink-0 items-center gap-1">
            {mentionCount > 0 ? (
              <Badge
                variant="secondary"
                className="shrink-0 px-1.5 py-0 text-xs font-semibold text-primary tabular-nums"
                aria-label={t('mentionBadge', { count: String(mentionCount) })}
                data-testid={`messenger-mention-${channel.id}`}
              >
                @
              </Badge>
            ) : null}
            {hasUnread ? (
              <Badge
                variant="default"
                className="shrink-0 px-1.5 py-0 text-xs tabular-nums"
                aria-label={t('unreadBadge', { count: String(channel.unreadCount) })}
                data-testid={`messenger-unread-${channel.id}`}
              >
                {formatBadgeCount(channel.unreadCount)}
              </Badge>
            ) : null}
          </span>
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
      <div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 lg:h-12">
        <DropdownMenu>
          <DropdownMenuTrigger
            type="button"
            data-testid="messenger-chat-filter-trigger"
            aria-label={t('filterMenuLabel', { current: activeFilterLabel })}
            className="inline-flex min-h-11 max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-sm font-semibold text-foreground transition-colors hover:bg-foreground/[0.06] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8"
          >
            <span className="truncate">{activeFilterLabel}</span>
            {headerUnreadCount > 0 ? (
              <Badge
                variant="secondary"
                className="shrink-0 px-1.5 py-0 text-xs font-medium tabular-nums"
                data-testid="messenger-filter-header-unread"
              >
                {formatBadgeCount(headerUnreadCount)}
              </Badge>
            ) : null}
            <NavIcon name="expand" className="size-3.5 shrink-0 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={6}
            className="w-60 rounded-xl p-1.5 shadow-md"
            data-testid="messenger-chat-filter-menu"
          >
            <DropdownMenuRadioGroup value={currentFilter} onValueChange={handleFilterChange}>
              {filterOptions.map((option) => (
                <DropdownMenuRadioItem
                  key={option.id}
                  value={option.id}
                  data-testid={`messenger-filter-option-${option.id}`}
                  className="justify-between rounded-lg pl-2.5 data-[checked]:bg-primary/10 data-[checked]:font-medium data-[checked]:text-primary dark:data-[checked]:bg-foreground/10 dark:data-[checked]:text-foreground"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span className="shrink-0 text-muted-foreground">{option.icon}</span>
                    <span className="truncate">{option.label}</span>
                  </span>
                  {option.unreadCount > 0 ? (
                    <Badge
                      variant="secondary"
                      className="ml-2 shrink-0 px-1.5 py-0 text-xs tabular-nums"
                      data-testid={`messenger-filter-count-${option.id}`}
                    >
                      {formatBadgeCount(option.unreadCount)}
                    </Badge>
                  ) : null}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>

        <div className="flex shrink-0 items-center gap-0.5">
          {canCreateChannel ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                type="button"
                data-testid="messenger-new-chat-btn"
                aria-label={t('newChatMenu')}
                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8 md:min-w-8"
              >
                <NavIcon name="add" className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                sideOffset={6}
                className="w-52 rounded-xl p-1.5 shadow-md"
                data-testid="messenger-new-chat-menu"
              >
                <DropdownMenuItem
                  data-testid="messenger-create-channel-btn"
                  onClick={onOpenCreateChannel}
                  className="rounded-lg px-2.5"
                >
                  <ProjectIcon name="users" className="size-4 text-muted-foreground" />
                  <span>{t('createGroupChannel')}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-testid="messenger-start-dm-btn"
                  onClick={onOpenStartDm}
                  className="rounded-lg px-2.5"
                >
                  <ProjectIcon name="user" className="size-4 text-muted-foreground" />
                  <span>{t('startDm')}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {onCollapseDesktop ? (
            <Button
              ref={collapseButtonRef}
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={onCollapseDesktop}
              aria-label={t('collapseSidebar')}
              aria-expanded="true"
              data-testid="messenger-sidebar-collapse"
              className="hidden size-8 shrink-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground lg:inline-flex"
            >
              <NavIcon name="sidebarCollapse" className="size-4" />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="app-shell-scroll min-h-0 flex-1 space-y-5 overflow-y-auto p-3">
        {isPending && channels.length === 0 ? (
          <div aria-busy="true" data-testid="messenger-channels-skeleton" className="space-y-1.5 px-1 py-1">
            <span className="sr-only">{tc('loading')}</span>
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-9 w-full rounded-xl" />
            ))}
          </div>
        ) : currentFilter !== 'all' && totalVisible === 0 ? (
          <div
            className="flex flex-col items-start gap-2 rounded-xl border border-dashed border-border/70 px-3 py-4"
            data-testid="messenger-filter-empty"
          >
            <p className="text-xs text-muted-foreground">{t(`emptyFiltered.${currentFilter}`)}</p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => handleFilterChange('all')}
              className="min-h-11 px-2 text-xs md:min-h-7"
              data-testid="messenger-filter-reset-btn"
            >
              {t('showAll')}
            </Button>
          </div>
        ) : (
          <>
            {(currentFilter === 'all' || teamChannels.length > 0) &&
            currentFilter !== 'dm' &&
            currentFilter !== 'object' ? (
              <section aria-labelledby="messenger-channels-heading" className="space-y-1">
                <div className="flex items-center justify-between px-1">
                  <h2
                    id="messenger-channels-heading"
                    className="text-xs font-semibold text-muted-foreground"
                  >
                    {t('channelsHeading')}
                  </h2>
                </div>
                {teamChannels.length === 0 ? (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('emptyChannels')}</p>
                ) : (
                  <ul className="space-y-0.5">
                    {teamChannels.map((ch) => renderChannelRow(ch, ch.kind === 'private' ? '🔒' : '#'))}
                  </ul>
                )}
              </section>
            ) : null}

            {(currentFilter === 'all' || dms.length > 0) &&
            currentFilter !== 'group' &&
            currentFilter !== 'object' ? (
              <section aria-labelledby="messenger-dms-heading" className="space-y-1">
                <div className="flex items-center justify-between px-1">
                  <h2
                    id="messenger-dms-heading"
                    className="text-xs font-semibold text-muted-foreground"
                  >
                    {t('dmsHeading')}
                  </h2>
                </div>
                {dms.length === 0 ? (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('emptyDms')}</p>
                ) : (
                  <ul className="space-y-0.5">{dms.map((ch) => renderChannelRow(ch, '@'))}</ul>
                )}
              </section>
            ) : null}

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
          </>
        )}
      </div>
    </aside>
  );
}
