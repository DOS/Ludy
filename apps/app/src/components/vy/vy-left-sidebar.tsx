// SPDX-License-Identifier: AGPL-3.0-only
// Collapsible Left Vy Sidebar for /$slug/vy (#13277, docs/plan/vy-workspace-v2.md Slice 1).
// Houses "+ New conversation", real workspace shortcuts (Inbox with live badge, Agents, AI Connections),
// pinned threads (client-persisted in Slice 1, DB-backed in Slice 2), and recent Vy threads.
// Vy remains the sole conversational Q&A and task-dispatch coworker (no separate coworker drawers).
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { VyChannelView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { RepeatIcon } from '@ludy/ui/components/repeat-icon';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage } from '../../lib/api.ts';
import type { CoworkerThreadView } from '../../lib/coworker-chat.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { ErrorText } from '../ui.tsx';

export interface VyLeftSidebarProps {
  slug: string;
  gmName: string;
  threads: readonly CoworkerThreadView[];
  activeThreadId: string | null;
  draftNewThread: boolean;
  threadsLoading?: boolean | undefined;
  threadsError?: unknown;
  canStartNewThread: boolean;
  pendingApprovalsCount: number;
  routinesActive?: boolean | undefined;
  activeRoutinesCount?: number | undefined;
  onOpenRoutines?: (() => void) | undefined;
  showAiConnections?: boolean | undefined;
  pinnedThreadIds: readonly string[];
  onTogglePinThread: (threadId: string) => void;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  /** Personal topic channels / workstreams (#13588). */
  channels?: readonly VyChannelView[] | undefined;
  channelsLoading?: boolean | undefined;
  channelsError?: unknown;
  activeChannelId?: string | null | undefined;
  canManageChannels?: boolean | undefined;
  projectNamesById?: ReadonlyMap<string, string> | undefined;
  onSelectChannel?: ((channelId: string | null) => void) | undefined;
  onCreateChannel?: (() => void) | undefined;
  onRenameChannel?: ((channel: VyChannelView) => void) | undefined;
  onArchiveChannel?: ((channel: VyChannelView) => void) | undefined;
  onAssignThreadChannel?: ((threadId: string, channelId: string | null) => Promise<void> | void) | undefined;
  /** Desktop collapsed state (when true, desktop aside is hidden and expand trigger appears in center strip). */
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** Mobile (< lg) slide-over Sheet open state. */
  mobileOpen: boolean;
  onMobileOpenChange: (open: boolean) => void;
}

interface SidebarContentProps {
  slug: string;
  threads: readonly CoworkerThreadView[];
  activeThreadId: string | null;
  draftNewThread: boolean;
  threadsLoading: boolean;
  threadsError: unknown;
  canStartNewThread: boolean;
  pendingApprovalsCount: number;
  routinesActive: boolean;
  activeRoutinesCount: number;
  onOpenRoutines?: (() => void) | undefined;
  showAiConnections: boolean;
  pinnedThreadIds: readonly string[];
  onTogglePinThread: (threadId: string) => void;
  onSelectThread: (threadId: string) => void;
  onNewThread: () => void;
  channels: readonly VyChannelView[];
  channelsLoading: boolean;
  channelsError: unknown;
  activeChannelId: string | null;
  canManageChannels: boolean;
  projectNamesById?: ReadonlyMap<string, string> | undefined;
  onSelectChannel?: ((channelId: string | null) => void) | undefined;
  onCreateChannel?: (() => void) | undefined;
  onRenameChannel?: ((channel: VyChannelView) => void) | undefined;
  onArchiveChannel?: ((channel: VyChannelView) => void) | undefined;
  onAssignThreadChannel?: ((threadId: string, channelId: string | null) => Promise<void> | void) | undefined;
  onCollapseDesktop?: (() => void) | undefined;
  onCloseMobile?: (() => void) | undefined;
  closeLabel?: string | undefined;
}

const EMPTY_CHANNELS: readonly VyChannelView[] = [];

function VyLeftSidebarContent({
  slug,
  threads,
  activeThreadId,
  draftNewThread,
  threadsLoading,
  threadsError,
  canStartNewThread,
  pendingApprovalsCount,
  routinesActive,
  activeRoutinesCount,
  onOpenRoutines,
  showAiConnections,
  pinnedThreadIds,
  onTogglePinThread,
  onSelectThread,
  onNewThread,
  channels,
  channelsLoading,
  channelsError,
  activeChannelId,
  canManageChannels,
  projectNamesById,
  onSelectChannel,
  onCreateChannel,
  onRenameChannel,
  onArchiveChannel,
  onAssignThreadChannel,
  onCollapseDesktop,
  onCloseMobile,
  closeLabel,
}: SidebarContentProps) {
  const t = useTranslations('vyWorkspace.sidebar');
  const tChannels = useTranslations('vyWorkspace.channels');
  const tcChat = useTranslations('coworkerChat');
  const [searchQuery, setSearchQuery] = useState('');
  const [assigningThreadId, setAssigningThreadId] = useState<string | null>(null);
  const [assignBusyThreadId, setAssignBusyThreadId] = useState<string | null>(null);
  const [prevSlug, setPrevSlug] = useState(slug);
  if (slug !== prevSlug) {
    setPrevSlug(slug);
    setSearchQuery('');
    setAssigningThreadId(null);
  }
  const threadListContainerRef = useRef<HTMLDivElement>(null);
  const channelListContainerRef = useRef<HTMLDivElement>(null);

  const channelsById = useMemo(() => {
    const map = new Map<string, VyChannelView>();
    for (const ch of channels) map.set(ch.id, ch);
    return map;
  }, [channels]);

  const activeChannel = activeChannelId ? channelsById.get(activeChannelId) ?? null : null;

  const threadIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    threads.forEach((th, idx) => map.set(th.id, idx + 1));
    return map;
  }, [threads]);

  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();

  const { pinnedThreads, recentThreads } = useMemo(() => {
    const pinnedSet = new Set(pinnedThreadIds);
    const filtered = normalizedQuery
      ? threads.filter((thread) => {
          const fallbackLabel = tcChat('untitledThread', {
            index: String(threadIndexMap.get(thread.id) ?? 1),
          });
          const label = (thread.title?.trim() || fallbackLabel).toLocaleLowerCase();
          return label.includes(normalizedQuery);
        })
      : threads;

    const byId = new Map(filtered.map((th) => [th.id, th]));
    const pinned: CoworkerThreadView[] = [];
    for (const id of pinnedThreadIds) {
      const match = byId.get(id);
      if (match) pinned.push(match);
    }
    const recent = filtered.filter((th) => !pinnedSet.has(th.id));
    return { pinnedThreads: pinned, recentThreads: recent };
  }, [threads, pinnedThreadIds, normalizedQuery, tcChat, threadIndexMap]);

  const handleThreadListKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    const container = threadListContainerRef.current;
    if (!container) return;
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-vy-thread-item="true"]'),
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(event.currentTarget);
    if (currentIndex === -1) return;

    let nextIndex = currentIndex;
    if (event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % buttons.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = buttons.length - 1;
    }
    event.preventDefault();
    buttons[nextIndex]?.focus();
  };

  const handleChannelListKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    const container = channelListContainerRef.current;
    if (!container) return;
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-vy-channel-item="true"]'),
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(event.currentTarget);
    if (currentIndex === -1) return;

    let nextIndex = currentIndex;
    if (event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % buttons.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = buttons.length - 1;
    }
    event.preventDefault();
    buttons[nextIndex]?.focus();
  };

  const resolveScopeBadge = (channel: VyChannelView): string | null => {
    if (channel.scopeProjectId) {
      return projectNamesById?.get(channel.scopeProjectId) ?? tChannels('scopeProjectBadge');
    }
    if (channel.scopeApp) {
      return tChannels(`scopeApps.${channel.scopeApp}`);
    }
    return null;
  };

  const handleAssignThreadChange = async (threadId: string, nextValue: string) => {
    if (!onAssignThreadChannel || assignBusyThreadId !== null) return;
    setAssignBusyThreadId(threadId);
    try {
      await onAssignThreadChannel(threadId, nextValue || null);
      setAssigningThreadId(null);
      globalThis.setTimeout(() => {
        const trigger = threadListContainerRef.current?.querySelector<HTMLButtonElement>(
          `[data-testid="vy-sidebar-assign-channel-${threadId}"]`,
        );
        if (trigger) {
          trigger.focus();
          return;
        }
        const fallbackChannelBtn = activeChannelId
          ? channelListContainerRef.current?.querySelector<HTMLButtonElement>(
              `[data-testid="vy-sidebar-channel-${activeChannelId}"]`,
            )
          : channelListContainerRef.current?.querySelector<HTMLButtonElement>(
              '[data-testid="vy-channel-reset-all"]',
            );
        fallbackChannelBtn?.focus();
      }, 0);
    } finally {
      setAssignBusyThreadId((cur) => (cur === threadId ? null : cur));
    }
  };

  const renderThreadRow = (thread: CoworkerThreadView, isPinned: boolean) => {
    const selected = !draftNewThread && activeThreadId === thread.id;
    const index = threadIndexMap.get(thread.id) ?? 1;
    const label = thread.title?.trim() || tcChat('untitledThread', { index: String(index) });
    const assignedChannel = thread.channelId ? channelsById.get(thread.channelId) ?? null : null;
    const canAssign = Boolean(canManageChannels && onAssignThreadChannel && channels.length > 0);
    const isAssignOpen = assigningThreadId === thread.id;

    return (
      <li key={thread.id} className="group flex flex-col gap-1 rounded-xl">
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            data-vy-thread-item="true"
            data-testid={`vy-sidebar-thread-${thread.id}`}
            aria-current={selected ? 'true' : undefined}
            onClick={() => {
              onSelectThread(thread.id);
              onCloseMobile?.();
            }}
            onKeyDown={handleThreadListKeyDown}
            className={cn(
              'flex min-w-0 flex-1 items-center gap-1.5 rounded-xl px-3 py-1.5 text-left text-sm transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              PHONE_TARGET,
              selected
                ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground dark:hover:bg-foreground/15 dark:hover:text-foreground'
                : 'text-foreground/90 hover:bg-foreground/[0.05] hover:text-foreground',
            )}
          >
            <span className="min-w-0 flex-1 truncate">{label}</span>
            {!activeChannelId && assignedChannel ? (
              <span
                data-testid={`vy-thread-channel-tag-${thread.id}`}
                className="max-w-20 shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
              >
                #{assignedChannel.name}
              </span>
            ) : null}
          </button>
          {canAssign ? (
            <button
              type="button"
              aria-expanded={isAssignOpen}
              aria-label={tChannels('assignThreadLabel', { title: label })}
              data-testid={`vy-sidebar-assign-channel-${thread.id}`}
              onClick={() => setAssigningThreadId((cur) => (cur === thread.id ? null : thread.id))}
              className={cn(
                'inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-opacity motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-lg:opacity-100 max-md:min-h-11 max-md:min-w-11',
                isAssignOpen || assignedChannel
                  ? 'opacity-100 text-primary'
                  : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
              )}
            >
              <ProjectIcon name="tag" className="size-3.5" />
            </button>
          ) : null}
          <button
            type="button"
            aria-pressed={isPinned}
            aria-label={isPinned ? t('unpinThread', { title: label }) : t('pinThread', { title: label })}
            data-testid={`vy-sidebar-pin-${thread.id}`}
            onClick={() => onTogglePinThread(thread.id)}
            className={cn(
              'inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-opacity motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-lg:opacity-100 max-md:min-h-11 max-md:min-w-11',
              isPinned ? 'opacity-100 text-primary' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
            )}
          >
            <ProjectIcon name={isPinned ? 'pinOff' : 'pin'} className="size-3.5" />
          </button>
        </div>

        {isAssignOpen && canAssign ? (
          <div className="px-2 pb-1" data-testid={`vy-thread-channel-picker-${thread.id}`}>
            <NativeSelect
              size="sm"
              autoFocus
              aria-label={tChannels('assignThreadSelectLabel', { title: label })}
              value={thread.channelId ?? ''}
              disabled={assignBusyThreadId === thread.id}
              onChange={(event) => void handleAssignThreadChange(thread.id, event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setAssigningThreadId(null);
                  const trigger = threadListContainerRef.current?.querySelector<HTMLButtonElement>(
                    `[data-testid="vy-sidebar-assign-channel-${thread.id}"]`,
                  );
                  globalThis.setTimeout(() => trigger?.focus(), 0);
                }
              }}
              data-testid={`vy-thread-channel-select-${thread.id}`}
              className="w-full"
            >
              <NativeSelectOption value="">{tChannels('unassignedOption')}</NativeSelectOption>
              {channels.map((ch) => (
                <NativeSelectOption key={ch.id} value={ch.id}>
                  #{ch.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        ) : null}
      </li>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Top sidebar header */}
      <div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 lg:h-12">
        <span className="truncate text-sm font-semibold text-foreground">
          {t('title')}
        </span>
        {onCollapseDesktop ? (
          <button
            type="button"
            onClick={onCollapseDesktop}
            aria-label={t('collapse')}
            data-testid="vy-left-sidebar-collapse"
            className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <NavIcon name="sidebarCollapse" className="size-4" />
          </button>
        ) : onCloseMobile ? (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label={closeLabel ?? t('collapse')}
            data-testid="vy-left-sidebar-mobile-close"
            className={cn(
              'inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-w-11',
              PHONE_TARGET,
            )}
          >
            <NavIcon name="close" className="size-4" />
          </button>
        ) : null}
      </div>

      {/* Primary New conversation CTA */}
      <div className="shrink-0 px-3 pt-3 pb-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canStartNewThread}
          onClick={() => {
            onNewThread();
            onCloseMobile?.();
          }}
          data-testid="vy-sidebar-new-thread"
          className={cn('w-full justify-start gap-2 rounded-xl font-medium', PHONE_TARGET)}
        >
          <NavIcon name="add" className="size-4" />
          <span className="truncate">{t('newThread')}</span>
        </Button>
      </div>

      {/* Scrollable shortcuts + pinned/recent threads */}
      <div className="app-shell-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 pb-3">
        {/* Quick workspace shortcuts */}
        <nav aria-label={t('shortcutsHeading')} data-testid="vy-sidebar-shortcuts" className="space-y-0.5 px-1">
          <p className="px-2 py-1 text-xs font-medium text-subtle-foreground">
            {t('shortcutsHeading')}
          </p>
          <Link
            to="/$slug/inbox"
            params={{ slug }}
            onClick={() => onCloseMobile?.()}
            data-testid="vy-sidebar-shortcut-inbox"
            className={cn(
              'flex items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-sm text-foreground/90 transition-colors motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              PHONE_TARGET,
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <NavIcon name="inbox" className="size-4 text-muted-foreground" />
              <span className="truncate">{t('shortcutInbox')}</span>
            </span>
            {pendingApprovalsCount > 0 ? (
              <span
                data-testid="vy-sidebar-inbox-badge"
                className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 px-1.5 font-mono text-xs font-medium text-primary tabular-nums"
              >
                {pendingApprovalsCount}
              </span>
            ) : null}
          </Link>

          {onOpenRoutines ? (
            <button
              type="button"
              aria-current={routinesActive ? 'page' : undefined}
              onClick={() => {
                onOpenRoutines();
                onCloseMobile?.();
              }}
              data-testid="vy-sidebar-shortcut-routines"
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-left text-sm transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                PHONE_TARGET,
                routinesActive
                  ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground dark:hover:bg-foreground/15 dark:hover:text-foreground'
                  : 'text-foreground/90 hover:bg-foreground/[0.05] hover:text-foreground',
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <RepeatIcon
                  className={cn(
                    'size-4 shrink-0',
                    routinesActive ? 'text-primary dark:text-foreground' : 'text-muted-foreground',
                  )}
                />
                <span className="truncate">{t('shortcutRoutines')}</span>
              </span>
              {activeRoutinesCount > 0 ? (
                <span
                  data-testid="vy-sidebar-routines-badge"
                  className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 px-1.5 font-mono text-xs font-medium text-primary tabular-nums"
                >
                  {activeRoutinesCount}
                </span>
              ) : null}
            </button>
          ) : null}

          <Link
            to="/$slug/agents"
            params={{ slug }}
            onClick={() => onCloseMobile?.()}
            data-testid="vy-sidebar-shortcut-agents"
            className={cn(
              'flex items-center gap-2 rounded-xl px-3 py-1.5 text-sm text-foreground/90 transition-colors motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              PHONE_TARGET,
            )}
          >
            <NavIcon name="agents" className="size-4 text-muted-foreground" />
            <span className="truncate">{t('shortcutAgents')}</span>
          </Link>

          {showAiConnections ? (
            <Link
              to="/$slug/ai-connections"
              params={{ slug }}
              onClick={() => onCloseMobile?.()}
              data-testid="vy-sidebar-shortcut-connections"
              className={cn(
                'flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-foreground/90 transition-colors motion-reduce:transition-none hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                PHONE_TARGET,
              )}
            >
              <NavIcon name="aiConnections" className="size-4 text-muted-foreground" />
              <span className="truncate">{t('shortcutConnections')}</span>
            </Link>
          ) : null}
        </nav>

        {/* Personal Topic Channels / Workstreams (#13588) */}
        {onSelectChannel ? (
          <section
            ref={channelListContainerRef}
            aria-label={tChannels('heading')}
            data-testid="vy-sidebar-channels"
            className="space-y-0.5 px-1"
          >
            <div className="flex items-center justify-between gap-1 px-2 py-1">
              <p className="truncate text-xs font-medium text-subtle-foreground">
                {tChannels('heading')}
              </p>
              {canManageChannels && onCreateChannel ? (
                <button
                  type="button"
                  onClick={onCreateChannel}
                  aria-label={tChannels('create')}
                  data-testid="vy-sidebar-create-channel"
                  className={cn(
                    'inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 max-md:min-w-11',
                  )}
                >
                  <NavIcon name="add" className="size-3.5" />
                </button>
              ) : null}
            </div>

            {channelsError ? (
              <div className="px-2" data-testid="vy-sidebar-channels-error">
                <ErrorText>{errorMessage(channelsError)}</ErrorText>
              </div>
            ) : null}

            {channelsLoading ? (
              <div aria-busy="true" data-testid="vy-sidebar-channels-loading" className="space-y-1.5 px-2">
                <Skeleton className="h-7 w-full rounded-xl" />
                <Skeleton className="h-7 w-4/5 rounded-xl" />
              </div>
            ) : channels.length > 0 || activeChannelId !== null ? (
              <ul className="space-y-0.5">
                <li>
                  <button
                    type="button"
                    data-vy-channel-item="true"
                    data-testid="vy-channel-reset-all"
                    aria-pressed={activeChannelId === null}
                    onClick={() => {
                      onSelectChannel(null);
                      onCloseMobile?.();
                    }}
                    onKeyDown={handleChannelListKeyDown}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-sm transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      PHONE_TARGET,
                      activeChannelId === null
                        ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground dark:hover:bg-foreground/15 dark:hover:text-foreground'
                        : 'text-foreground/90 hover:bg-foreground/[0.05] hover:text-foreground',
                    )}
                  >
                    <span className="truncate">{tChannels('viewAll')}</span>
                  </button>
                </li>
                {channels.map((channel) => {
                  const selected = activeChannelId === channel.id;
                  const scopeBadge = resolveScopeBadge(channel);
                  return (
                    <li key={channel.id} className="group flex items-center gap-0.5 rounded-xl">
                      <button
                        type="button"
                        data-vy-channel-item="true"
                        data-testid={`vy-sidebar-channel-${channel.id}`}
                        aria-pressed={selected}
                        onClick={() => {
                          onSelectChannel(selected ? null : channel.id);
                          onCloseMobile?.();
                        }}
                        onKeyDown={handleChannelListKeyDown}
                        className={cn(
                          'flex min-w-0 flex-1 items-center gap-1.5 rounded-xl px-3 py-1.5 text-left text-sm transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                          PHONE_TARGET,
                          selected
                            ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground dark:hover:bg-foreground/15 dark:hover:text-foreground'
                            : 'text-foreground/90 hover:bg-foreground/[0.05] hover:text-foreground',
                        )}
                      >
                        <span aria-hidden="true" className="shrink-0 text-muted-foreground">#</span>
                        <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                        {scopeBadge ? (
                          <Badge
                            variant="secondary"
                            data-testid={`vy-channel-scope-${channel.id}`}
                            className="max-w-20 shrink-0 truncate px-1.5 text-xs"
                          >
                            {scopeBadge}
                          </Badge>
                        ) : null}
                        {channel.threadCount > 0 ? (
                          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                            {channel.threadCount}
                          </span>
                        ) : null}
                      </button>

                      {canManageChannels && onRenameChannel ? (
                        <button
                          type="button"
                          aria-label={tChannels('renameLabel', { name: channel.name })}
                          data-testid={`vy-channel-rename-${channel.id}`}
                          onClick={() => onRenameChannel(channel)}
                          className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground opacity-0 transition-opacity motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none group-hover:opacity-100 group-focus-within:opacity-100 max-lg:opacity-100 max-md:min-h-11 max-md:min-w-11"
                        >
                          <ProjectIcon name="edit" className="size-3.5" />
                        </button>
                      ) : null}

                      {canManageChannels && onArchiveChannel ? (
                        <button
                          type="button"
                          aria-label={tChannels('archiveLabel', { name: channel.name })}
                          data-testid={`vy-channel-archive-${channel.id}`}
                          onClick={() => onArchiveChannel(channel)}
                          className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground opacity-0 transition-opacity motion-reduce:transition-none hover:bg-muted hover:text-destructive focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none group-hover:opacity-100 group-focus-within:opacity-100 max-lg:opacity-100 max-md:min-h-11 max-md:min-w-11"
                        >
                          <ProjectIcon name="archive" className="size-3.5" />
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : canManageChannels && onCreateChannel ? (
              <button
                type="button"
                onClick={onCreateChannel}
                data-testid="vy-sidebar-create-channel-empty"
                className={cn(
                  'flex w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-foreground/[0.05] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                  PHONE_TARGET,
                )}
              >
                <NavIcon name="add" className="size-3.5" />
                <span className="truncate">{tChannels('create')}</span>
              </button>
            ) : null}
          </section>
        ) : null}

        {/* Active channel scope chip above thread list */}
        {activeChannel && onSelectChannel ? (
          <div
            data-testid="vy-sidebar-active-channel-chip"
            className="mx-1 flex items-center justify-between gap-1.5 rounded-lg bg-primary/10 px-2.5 py-1 text-xs text-primary dark:bg-foreground/10 dark:text-foreground"
          >
            <span className="min-w-0 truncate font-medium">
              <span aria-hidden="true" className="mr-0.5">#</span>
              {activeChannel.name}
            </span>
            <button
              type="button"
              onClick={() => onSelectChannel(null)}
              data-testid="vy-sidebar-channel-chip-reset"
              className={cn(
                'shrink-0 rounded px-1.5 py-0.5 text-xs font-medium underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                PHONE_TARGET,
              )}
            >
              {tChannels('viewAll')}
            </button>
          </div>
        ) : null}

        {/* Thread search filter when threads exist */}
        {threads.length > 0 ? (
          <div className="px-1">
            <div className="relative">
              <NavIcon
                name="search"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                aria-label={t('searchLabel')}
                placeholder={t('searchPlaceholder')}
                data-testid="vy-sidebar-search"
                className={cn('h-8 pl-8 text-xs', PHONE_TARGET)}
              />
            </div>
          </div>
        ) : null}

        {/* Pinned & Recent threads */}
        <div ref={threadListContainerRef} className="space-y-3 px-1">
          {threadsError ? (
            <div className="px-2" data-testid="vy-sidebar-threads-error">
              <ErrorText>{errorMessage(threadsError)}</ErrorText>
            </div>
          ) : null}

          {threadsLoading ? (
            <div aria-busy="true" data-testid="vy-sidebar-threads-loading" className="space-y-2 px-2">
              <span className="sr-only">{t('threadsLoading')}</span>
              <Skeleton className="h-7 w-full rounded-xl" />
              <Skeleton className="h-7 w-4/5 rounded-xl" />
              <Skeleton className="h-7 w-3/4 rounded-xl" />
            </div>
          ) : (
            <>
              {pinnedThreads.length > 0 ? (
                <section aria-label={t('pinnedHeading')} data-testid="vy-sidebar-pinned" className="space-y-0.5">
                  <p className="px-2 py-1 text-xs font-medium text-subtle-foreground">
                    {t('pinnedHeading')}
                  </p>
                  <ul className="space-y-0.5">
                    {pinnedThreads.map((thread) => renderThreadRow(thread, true))}
                  </ul>
                </section>
              ) : null}

              <section aria-label={t('recentHeading')} data-testid="vy-sidebar-recent" className="space-y-0.5">
                <p className="px-2 py-1 text-xs font-medium text-subtle-foreground">
                  {t('recentHeading')}
                </p>
                {recentThreads.length > 0 ? (
                  <ul className="space-y-0.5">
                    {recentThreads.map((thread) => renderThreadRow(thread, false))}
                  </ul>
                ) : pinnedThreads.length === 0 ? (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground" data-testid="vy-sidebar-threads-empty">
                    {normalizedQuery ? t('noMatchingThreads') : t('emptyThreads')}
                  </p>
                ) : null}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function VyLeftSidebar({
  slug,
  gmName,
  threads,
  activeThreadId,
  draftNewThread,
  threadsLoading = false,
  threadsError = null,
  canStartNewThread,
  pendingApprovalsCount,
  routinesActive = false,
  activeRoutinesCount = 0,
  onOpenRoutines,
  showAiConnections = true,
  pinnedThreadIds,
  onTogglePinThread,
  onSelectThread,
  onNewThread,
  channels = EMPTY_CHANNELS,
  channelsLoading = false,
  channelsError = null,
  activeChannelId = null,
  canManageChannels = false,
  projectNamesById,
  onSelectChannel,
  onCreateChannel,
  onRenameChannel,
  onArchiveChannel,
  onAssignThreadChannel,
  collapsed,
  onToggleCollapsed,
  mobileOpen,
  onMobileOpenChange,
}: VyLeftSidebarProps) {
  const t = useTranslations('vyWorkspace.sidebar');
  const tc = useTranslations('common');

  return (
    <>
      {!collapsed ? (
        <aside
          aria-label={t('landmarkLabel', { name: gmName })}
          data-testid="vy-left-sidebar"
          data-collapsed="false"
          className="hidden lg:flex lg:h-full lg:w-[232px] lg:shrink-0 lg:flex-col lg:border-r lg:border-border/60 lg:bg-background xl:w-[244px]"
        >
          <VyLeftSidebarContent
            slug={slug}
            threads={threads}
            activeThreadId={activeThreadId}
            draftNewThread={draftNewThread}
            threadsLoading={threadsLoading}
            threadsError={threadsError}
            canStartNewThread={canStartNewThread}
            pendingApprovalsCount={pendingApprovalsCount}
            routinesActive={routinesActive}
            activeRoutinesCount={activeRoutinesCount}
            onOpenRoutines={onOpenRoutines}
            showAiConnections={showAiConnections}
            pinnedThreadIds={pinnedThreadIds}
            onTogglePinThread={onTogglePinThread}
            onSelectThread={onSelectThread}
            onNewThread={onNewThread}
            channels={channels}
            channelsLoading={channelsLoading}
            channelsError={channelsError}
            activeChannelId={activeChannelId}
            canManageChannels={canManageChannels}
            projectNamesById={projectNamesById}
            onSelectChannel={onSelectChannel}
            onCreateChannel={onCreateChannel}
            onRenameChannel={onRenameChannel}
            onArchiveChannel={onArchiveChannel}
            onAssignThreadChannel={onAssignThreadChannel}
            onCollapseDesktop={onToggleCollapsed}
          />
        </aside>
      ) : null}

      <Sheet open={mobileOpen} onOpenChange={onMobileOpenChange}>
        <SheetContent
          side="left"
          showCloseButton={false}
          closeLabel={tc('close')}
          data-testid="vy-left-sidebar-sheet"
          className="w-[86vw] max-w-xs p-0 lg:hidden"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{t('landmarkLabel', { name: gmName })}</SheetTitle>
            <SheetDescription>{t('mobileDescription')}</SheetDescription>
          </SheetHeader>
          <VyLeftSidebarContent
            slug={slug}
            threads={threads}
            activeThreadId={activeThreadId}
            draftNewThread={draftNewThread}
            threadsLoading={threadsLoading}
            threadsError={threadsError}
            canStartNewThread={canStartNewThread}
            pendingApprovalsCount={pendingApprovalsCount}
            routinesActive={routinesActive}
            activeRoutinesCount={activeRoutinesCount}
            onOpenRoutines={onOpenRoutines}
            showAiConnections={showAiConnections}
            pinnedThreadIds={pinnedThreadIds}
            onTogglePinThread={onTogglePinThread}
            onSelectThread={onSelectThread}
            onNewThread={onNewThread}
            channels={channels}
            channelsLoading={channelsLoading}
            channelsError={channelsError}
            activeChannelId={activeChannelId}
            canManageChannels={canManageChannels}
            projectNamesById={projectNamesById}
            onSelectChannel={onSelectChannel}
            onCreateChannel={onCreateChannel}
            onRenameChannel={onRenameChannel}
            onArchiveChannel={onArchiveChannel}
            onAssignThreadChannel={onAssignThreadChannel}
            onCloseMobile={() => onMobileOpenChange(false)}
            closeLabel={tc('close')}
          />
        </SheetContent>
      </Sheet>
    </>
  );
}
