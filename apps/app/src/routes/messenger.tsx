// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger Phase 2B Web UI (/$slug/messenger, #9639, Refs #9274):
// channels (public/private), 1:1 DMs, object-linked threads, 1-click inline Approval Cards,
// optimistic send + rollback, real-time SSE refresh, and @Vy inline composer (Vy-only, DESIGN.md 1.1).
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  COWORKER_ROSTER,
  type MessengerChannelView,
  type MessengerMentionCandidateHuman,
  type MessengerMessageListResult,
  type MessengerMessageSearchHit,
  type MessengerMessageView,
  type MessengerObjectType,
  type ProjectMessengerCardPreviewCard,
  type ProjectMessengerCardPreviewEntry,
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
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { MessengerChannelSidebar } from '../components/messenger/channel-sidebar.tsx';
import {
  MessengerChatRightPanel,
  useIsWideDesktop,
  type MessengerRightPanelState,
} from '../components/messenger/chat-right-panel.tsx';
import { MoreHorizontalIcon } from '../components/sign/sign-icons.tsx';
import { SidebarResizeHandle } from '../components/sidebar-resize-handle.tsx';
import { hasOpenModalDialog } from '../lib/quick-add.ts';
import { useResizableSidebar } from '../lib/resizable-sidebar.ts';
import {
  DESKTOP_SUB_SIDEBAR_DEFAULT_WIDTH,
  isSidebarToggleShortcut,
  useMessengerSidebarCollapsed,
} from '../lib/sidebar-rail.ts';
import { CreateChannelDialog } from '../components/messenger/create-channel-dialog.tsx';
import { MessengerComposer } from '../components/messenger/message-composer.tsx';
import { MessengerMessageItem } from '../components/messenger/message-item.tsx';
import { MessengerWebhooksPanel } from '../components/messenger/messenger-webhooks-panel.tsx';
import { MessengerVyThreadPackagerDialog } from '../components/messenger/messenger-vy-thread-packager-dialog.tsx';
import type { MessengerProfileSubject } from '../components/messenger/profile-popover.tsx';
import { SaveMessengerThreadNoteDialog } from '../components/messenger/save-thread-note-dialog.tsx';
import { StartDmDialog, type MessengerOrgMember } from '../components/messenger/start-dm-dialog.tsx';
import { TaskFromMessengerMessageDialog } from '../components/messenger/task-from-message-dialog.tsx';
import { ErrorText, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../lib/cache-epoch.ts';
import { useNotesAppEnabled, useProjectsAppEnabled } from '../lib/cross-app-modules.ts';
import {
  buildOptimisticMessage,
  cardPreviewKey,
  chunkCardPreviewRefs,
  extractProjectTaskRefsFromMessages,
  findFirstUnreadMessageId,
  findLatestMessage,
  groupMessagesByDate,
  isNearTimelineBottom,
  isOptimisticMessageId,
  isSameMessageSenderGroup,
  objectRecordPath,
} from '../lib/messenger.ts';
import { mergeMentionCandidates } from '../lib/messenger-mentions.ts';
import {
  MESSENGER_PAGE_LIMIT,
  isUnreadCacheStale,
  messengerMessageListQueryKey,
  prefetchMessengerChannel,
  selectIdleWarmChannelIds,
} from '../lib/messenger-prefetch.ts';
import { installedModules } from '../lib/org-modules.ts';
import { useOrgPermissions } from '../lib/permissions.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import {
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
  isSaveDataEnabled,
} from '../lib/route-prefetch.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { toast } from '../lib/toast.ts';

export interface MessengerSearch {
  channel?: string | undefined;
  thread?: string | undefined;
  message?: string | undefined;
  objectType?: MessengerObjectType | undefined;
  objectId?: string | undefined;
}

type MobilePane = 'channels' | 'chat' | 'thread';

export function MessengerPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search = useSearch({ strict: false }) as MessengerSearch;
  const navigate = useNavigate();
  const t = useTranslations('messenger');
  const tNav = useTranslations('nav');
  const tc = useTranslations('common');
  const tRoles = useTranslations('roles');
  const f = useFormat();
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useMessengerSidebarCollapsed();
  const channelSidebarRef = useRef<HTMLDivElement>(null);
  const collapseSidebarBtnRef = useRef<HTMLButtonElement>(null);
  const expandSidebarBtnRef = useRef<HTMLButtonElement>(null);
  const channelsResize = useResizableSidebar({
    id: 'messenger-channels',
    minWidth: 180,
    defaultWidth: DESKTOP_SUB_SIDEBAR_DEFAULT_WIDTH,
    maxWidth: 360,
    reservedViewportWidth: 200 + 360,
  });

  const expandDesktopSidebar = useCallback(() => {
    setDesktopSidebarCollapsed(false);
    requestAnimationFrame(() => collapseSidebarBtnRef.current?.focus({ preventScroll: true }));
  }, [setDesktopSidebarCollapsed]);

  const collapseDesktopSidebar = useCallback(() => {
    setDesktopSidebarCollapsed(true);
    requestAnimationFrame(() => expandSidebarBtnRef.current?.focus({ preventScroll: true }));
  }, [setDesktopSidebarCollapsed]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const doc = typeof document !== 'undefined' ? document : null;
      const activeElement = doc?.activeElement ?? null;
      const isDesktop =
        typeof window === 'undefined' || !window.matchMedia
          ? true
          : window.matchMedia('(min-width: 1024px)').matches;
      if (
        !isSidebarToggleShortcut(event, {
          hasSecondary: true,
          modalOpen: hasOpenModalDialog(doc),
          isDesktop,
          activeElement,
        })
      ) {
        return;
      }
      event.preventDefault();
      const collapsingFromSidebar =
        !desktopSidebarCollapsed &&
        Boolean(activeElement) &&
        Boolean(channelSidebarRef.current?.contains(activeElement));
      const expandingFromExpandBtn =
        desktopSidebarCollapsed && activeElement === expandSidebarBtnRef.current;
      setDesktopSidebarCollapsed((prev) => !prev);
      if (collapsingFromSidebar) {
        requestAnimationFrame(() => expandSidebarBtnRef.current?.focus({ preventScroll: true }));
      } else if (expandingFromExpandBtn) {
        requestAnimationFrame(() => collapseSidebarBtnRef.current?.focus({ preventScroll: true }));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [desktopSidebarCollapsed, setDesktopSidebarCollapsed]);

  const live = useStreamLive();
  const meQuery = useQuery(orpc.me.get.queryOptions());
  const currentUserId = meQuery.data?.userId;
  const currentUserDisplayName =
    meQuery.data?.displayName?.trim() ||
    (meQuery.data?.email ? meQuery.data.email.split('@')[0] : null) ||
    null;

  const {
    orgDetail,
    role,
    permissionsLoaded,
    canUseVy,
    canApproveFinance,
  } = useOrgPermissions(true);

  const aiAvailability = useAiAvailability('messenger');
  const projectsEnabled = useProjectsAppEnabled();
  const notesEnabled = useNotesAppEnabled();

  const orgMembersMatchSlug = orgDetail.data?.slug === slug;
  const members: readonly MessengerOrgMember[] = useMemo(
    () => (orgMembersMatchSlug ? orgDetail.data?.members ?? [] : []),
    [orgMembersMatchSlug, orgDetail.data?.members],
  );

  const channelsQueryOptions = orpc.messenger.channelList.queryOptions({
    input: {
      ...(search.objectType && search.objectId
        ? { objectType: search.objectType, objectId: search.objectId }
        : {}),
      limit: 100,
    },
  });

  const activeQueryClient = useQueryClient();
  const keepPreviousOrgData = useMemo(
    () => createOrgScopedKeepPreviousData(activeQueryClient, slug, getCurrentOrg),
    [activeQueryClient, slug],
  );

  const channelsQuery = useQuery({
    ...channelsQueryOptions,
    staleTime: 30_000,
    placeholderData: keepPreviousOrgData,
    refetchInterval: pollEvery(live, 20_000, SAFETY_POLL_MS),
  });

  const channels = useMemo(() => channelsQuery.data ?? [], [channelsQuery.data]);

  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(search.channel ?? null);
  const selectedChannelIdRef = useRef<string | null>(selectedChannelId);
  selectedChannelIdRef.current = selectedChannelId;
  const isWideDesktop = useIsWideDesktop();
  const [activeThreadId, setActiveThreadId] = useState<string | null>(search.thread ?? null);
  const [rightPanelMode, setRightPanelMode] = useState<Exclude<MessengerRightPanelState, { kind: 'thread' }> | null>(null);
  const [createChannelOpen, setCreateChannelOpen] = useState(false);
  const [startDmOpen, setStartDmOpen] = useState(false);
  const [webhooksOpen, setWebhooksOpen] = useState(false);
  const [composerPrefill, setComposerPrefill] = useState<{
    channelId: string;
    text: string;
    seq: number;
  } | null>(null);
  const [mentionQueryText, setMentionQueryText] = useState('');
  const [debouncedMentionQuery, setDebouncedMentionQuery] = useState('');
  const [discoveredChannelHumans, setDiscoveredChannelHumans] = useState<{
    channelId: string;
    humans: readonly MessengerMentionCandidateHuman[];
  }>({ channelId: '', humans: [] });
  const [taskDialogMessage, setTaskDialogMessage] = useState<MessengerMessageView | null>(null);
  const [saveNoteState, setSaveNoteState] = useState<{ open: boolean; rootMessageId?: string | undefined }>({
    open: false,
  });
  const [vyPackagerState, setVyPackagerState] = useState<{
    open: boolean;
    rootMessageId?: string | undefined;
  }>({
    open: false,
  });
  const [threadReplies, setThreadReplies] = useState<readonly MessengerMessageView[]>([]);
  const handleThreadRepliesChange = useCallback((next: readonly MessengerMessageView[]) => {
    setThreadReplies((prev) => (prev.length === 0 && next.length === 0 ? prev : next));
  }, []);
  const [mobilePane, setMobilePane] = useState<MobilePane>(
    search.thread
      ? 'thread'
      : search.channel || (search.objectType && search.objectId)
        ? 'chat'
        : 'channels',
  );
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [jumpTarget, setJumpTarget] = useState<{ channelId: string; messageId: string; seq: number } | null>(null);
  const [jumpSeq, setJumpSeq] = useState(0);
  const jumpSeqRef = useRef(0);
  const [highlightState, setHighlightState] = useState<{ messageId: string | null; seq: number }>({
    messageId: null,
    seq: 0,
  });
  const highlightedMessageId = highlightState.messageId;
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledJumpKeyRef = useRef<string | null>(null);
  const handledThreadJumpKeyRef = useRef<string | null>(null);
  const lastMarkedRef = useRef<string | null>(null);
  const prevActiveChannelIdRef = useRef<string | null>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const didInitialScrollChannelRef = useRef<string | null>(null);
  const lastSeenNewestMessageIdRef = useRef<string | null>(null);
  const [hasNewMessagesBelow, setHasNewMessagesBelow] = useState(false);
  const [unreadSnapshot, setUnreadSnapshot] = useState<{
    channelId: string | null;
    captured: boolean;
    unreadCount: number;
    lastReadAt: string | null | undefined;
  }>({ channelId: null, captured: false, unreadCount: 0, lastReadAt: undefined });

  const scheduleHighlightClear = useCallback((messageId: string, delayMs = 3500) => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightState((prev) => (prev.messageId === messageId ? { ...prev, messageId: null } : prev));
    }, delayMs);
  }, []);

  const triggerHighlight = useCallback(
    (messageId: string, opts?: { deferClear?: boolean }) => {
      setHighlightState((prev) => ({ messageId, seq: prev.seq + 1 }));
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (opts?.deferClear) {
        // Fallback safety clear if a deep-linked thread reply never mounts.
        scheduleHighlightClear(messageId, 10_000);
      } else {
        scheduleHighlightClear(messageId, 3500);
      }
    },
    [scheduleHighlightClear],
  );

  const handleHighlightTargetRendered = useCallback(
    (messageId: string) => {
      scheduleHighlightClear(messageId, 3500);
    },
    [scheduleHighlightClear],
  );

  const handleHighlightTargetMissing = useCallback(
    (messageId: string) => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      setHighlightState((prev) => (prev.messageId === messageId ? { ...prev, messageId: null } : prev));
      toast(t('search.messageTooOld'), 'error');
    },
    [t],
  );

  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  // Reset per-org selection when switching org slugs.
  const prevSlugRef = useRef(slug);
  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      setSelectedChannelId(search.channel ?? null);
      setActiveThreadId(search.thread ?? null);
      setRightPanelMode(null);
      setComposerPrefill(null);
      setMentionQueryText('');
      setDebouncedMentionQuery('');
      setTaskDialogMessage(null);
      setSaveNoteState({ open: false });
      setVyPackagerState({ open: false });
      setThreadReplies([]);
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      handledJumpKeyRef.current = null;
      handledThreadJumpKeyRef.current = null;
      setJumpTarget(null);
      setHighlightState((prev) => ({ messageId: null, seq: prev.seq }));
      setHasNewMessagesBelow(false);
      setUnreadSnapshot({ channelId: null, captured: false, unreadCount: 0, lastReadAt: undefined });
      didInitialScrollChannelRef.current = null;
      lastSeenNewestMessageIdRef.current = null;
      isNearBottomRef.current = true;
      setMobilePane(
        search.thread
          ? 'thread'
          : search.channel || (search.objectType && search.objectId)
            ? 'chat'
            : 'channels',
      );
      setLiveAnnouncement('');
    }
  }, [slug, search.channel, search.thread, search.objectType, search.objectId]);

  const missingDeepLinkChannelId =
    search.channel && !channels.some((c) => c.id === search.channel) ? search.channel : null;
  const fallbackChannelQuery = useQuery({
    ...orpc.messenger.channelGet.queryOptions({
      input: { channelId: missingDeepLinkChannelId ?? '' },
    }),
    enabled: Boolean(missingDeepLinkChannelId) && !channelsQuery.isPending,
    retry: false,
    staleTime: 30_000,
  });

  // Keep channel/thread selection in sync ONLY when the URL search params themselves change
  // (never fighting local selection or stale/missing ?channel= UUIDs).
  const prevSearchChannelRef = useRef(search.channel);
  useEffect(() => {
    if (search.channel === prevSearchChannelRef.current) return;
    prevSearchChannelRef.current = search.channel;
    if (search.channel) {
      if (search.channel !== selectedChannelIdRef.current) {
        setSelectedChannelId(search.channel);
        setActiveThreadId(search.thread ?? null);
        setRightPanelMode(null);
      }
      setMobilePane(search.thread ? 'thread' : 'chat');
    }
  }, [search.channel, search.thread]);

  const prevSearchThreadRef = useRef(search.thread);
  useEffect(() => {
    if (search.thread === prevSearchThreadRef.current) return;
    prevSearchThreadRef.current = search.thread;
    setActiveThreadId(search.thread ?? null);
    if (search.thread) setMobilePane('thread');
  }, [search.thread]);

  // Reopen chat/thread pane on mobile when a Cmd+K message target changes inside the same channel.
  const prevSearchMessageRef = useRef(search.message);
  useEffect(() => {
    if (search.message === prevSearchMessageRef.current) return;
    prevSearchMessageRef.current = search.message;
    if (search.message) {
      setMobilePane(search.thread ? 'thread' : 'chat');
    }
  }, [search.message, search.thread]);

  // Auto-select default #general (or first available) channel when none is chosen yet.
  useEffect(() => {
    if (channels.length === 0) return;
    if (selectedChannelId && channels.some((c) => c.id === selectedChannelId)) return;
    if (selectedChannelId && selectedChannelId === missingDeepLinkChannelId) {
      if (fallbackChannelQuery.isPending || fallbackChannelQuery.data) return;
    }
    const preferred =
      (search.channel ? channels.find((c) => c.id === search.channel) : undefined) ??
      channels.find((c) => c.isDefault) ??
      channels[0];
    if (preferred) {
      setSelectedChannelId(preferred.id);
    }
  }, [
    channels,
    selectedChannelId,
    search.channel,
    missingDeepLinkChannelId,
    fallbackChannelQuery.isPending,
    fallbackChannelQuery.data,
  ]);

  const activeChannel: MessengerChannelView | null = useMemo(
    () =>
      channels.find((c) => c.id === selectedChannelId) ??
      (selectedChannelId && fallbackChannelQuery.data?.id === selectedChannelId
        ? fallbackChannelQuery.data
        : null),
    [channels, selectedChannelId, fallbackChannelQuery.data],
  );

  // Single bounded mentionCandidates query per active channel (channel teammates + 4 AI coworkers with live org names & readiness).
  const mentionCandidatesQuery = useQuery({
    ...orpc.messenger.mentionCandidates.queryOptions({
      input: { channelId: activeChannel?.id ?? '', limit: 50 },
    }),
    enabled: Boolean(activeChannel),
    staleTime: 30_000,
  });

  const rawBaseCandidates = activeChannel ? mentionCandidatesQuery.data : undefined;
  const baseMentionCandidates =
    rawBaseCandidates &&
    Array.isArray(rawBaseCandidates.humans) &&
    Array.isArray(rawBaseCandidates.coworkers)
      ? rawBaseCandidates
      : undefined;

  // Debounce active `@query` for large channels (>= 50 members) so server-side `q` search finds teammates beyond the first 50.
  const needsServerMentionSearch = (baseMentionCandidates?.humans.length ?? 0) >= 50;
  useEffect(() => {
    const trimmed = mentionQueryText.trim();
    if (!needsServerMentionSearch || trimmed.length === 0) {
      setDebouncedMentionQuery('');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedMentionQuery(trimmed);
    }, 180);
    return () => clearTimeout(timer);
  }, [mentionQueryText, needsServerMentionSearch]);

  const mentionSearchQuery = useQuery({
    ...orpc.messenger.mentionCandidates.queryOptions({
      input: { channelId: activeChannel?.id ?? '', q: debouncedMentionQuery, limit: 50 },
    }),
    enabled: Boolean(activeChannel && needsServerMentionSearch && debouncedMentionQuery.length > 0),
    staleTime: 30_000,
  });

  const rawSearchedCandidates =
    activeChannel && needsServerMentionSearch && debouncedMentionQuery.length > 0
      ? mentionSearchQuery.data
      : undefined;
  const searchedMentionCandidates =
    rawSearchedCandidates &&
    Array.isArray(rawSearchedCandidates.humans) &&
    Array.isArray(rawSearchedCandidates.coworkers)
      ? rawSearchedCandidates
      : undefined;

  // Retain server-searched teammates for the active channel so picking member #51+ and closing
  // the popover still allows resolveSubmissionMentions to validate their channel membership.
  const activeChannelId = activeChannel?.id ?? '';
  useEffect(() => {
    if (!activeChannelId || !searchedMentionCandidates || searchedMentionCandidates.humans.length === 0) {
      return;
    }
    setDiscoveredChannelHumans((prev) => {
      const existing = prev.channelId === activeChannelId ? prev.humans : [];
      const seen = new Set(existing.map((h) => h.userId.toLowerCase()));
      const additions = searchedMentionCandidates.humans.filter(
        (h) => !seen.has(h.userId.toLowerCase()),
      );
      if (additions.length === 0 && prev.channelId === activeChannelId) return prev;
      return { channelId: activeChannelId, humans: [...existing, ...additions] };
    });
  }, [activeChannelId, searchedMentionCandidates]);

  const mentionCandidates = useMemo(() => {
    const channelExtras =
      discoveredChannelHumans.channelId === activeChannelId && discoveredChannelHumans.humans.length > 0
        ? {
            humans: [...discoveredChannelHumans.humans],
            coworkers: searchedMentionCandidates?.coworkers ?? [],
          }
        : undefined;
    return mergeMentionCandidates(
      mergeMentionCandidates(baseMentionCandidates, channelExtras),
      searchedMentionCandidates,
    );
  }, [activeChannelId, baseMentionCandidates, discoveredChannelHumans, searchedMentionCandidates]);
  const gmName =
    mentionCandidates?.coworkers.find((cw) => cw.coworkerKey === 'gm')?.displayName ??
    COWORKER_ROSTER.gm;

  const memberNames = useMemo(() => {
    const map = new Map<string, string>();
    const currentLower = currentUserId?.toLowerCase() ?? null;
    for (const member of members) {
      const isMe = currentLower !== null && member.userId.toLowerCase() === currentLower;
      const label =
        member.displayName?.trim() ||
        (isMe ? currentUserDisplayName : null) ||
        member.email;
      map.set(member.userId, label);
      map.set(member.userId.toLowerCase(), label);
    }
    for (const human of mentionCandidates?.humans ?? []) {
      const label = human.displayName?.trim();
      if (label) {
        map.set(human.userId, label);
        map.set(human.userId.toLowerCase(), label);
      }
    }
    if (currentUserId && currentUserDisplayName && !map.has(currentUserId.toLowerCase())) {
      map.set(currentUserId, currentUserDisplayName);
      map.set(currentUserId.toLowerCase(), currentUserDisplayName);
    }
    return map;
  }, [members, mentionCandidates?.humans, currentUserId, currentUserDisplayName]);

  const canParticipate = permissionsLoaded && role !== 'viewer';

  const memberProfiles = useMemo(() => {
    const map = new Map<string, MessengerProfileSubject>();
    const currentLower = currentUserId?.toLowerCase() ?? null;
    for (const member of members) {
      const lowerId = member.userId.toLowerCase();
      const isMe = currentLower !== null && lowerId === currentLower;
      const label =
        member.displayName?.trim() ||
        (isMe ? currentUserDisplayName : null) ||
        member.email;
      const roleText = tRoles(member.role as 'owner' | 'admin' | 'member' | 'viewer');
      map.set(lowerId, {
        kind: 'human',
        id: member.userId,
        userId: member.userId,
        displayName: label,
        subtitle: roleText,
        roleLabel: roleText,
        email: member.email,
        avatarFileId: member.avatarFileId ?? null,
        isMe,
        canDirectMessage: !isMe && canParticipate,
      });
    }
    for (const human of mentionCandidates?.humans ?? []) {
      const lowerId = human.userId.toLowerCase();
      if (map.has(lowerId)) continue;
      const label = human.displayName?.trim();
      if (!label) continue;
      const isMe = currentLower !== null && lowerId === currentLower;
      const roleText = human.role === 'owner' ? t('settings.channelOwner') : null;
      map.set(lowerId, {
        kind: 'human',
        id: human.userId,
        userId: human.userId,
        displayName: label,
        subtitle: roleText,
        roleLabel: roleText,
        isMe,
        canDirectMessage: !isMe && canParticipate,
      });
    }
    if (currentUserId && currentLower && !map.has(currentLower)) {
      const fallbackName = currentUserDisplayName || meQuery.data?.email || t('message.unknownMember');
      map.set(currentLower, {
        kind: 'human',
        id: currentUserId,
        userId: currentUserId,
        displayName: fallbackName,
        subtitle: role ? tRoles(role) : null,
        roleLabel: role ? tRoles(role) : null,
        email: meQuery.data?.email ?? null,
        isMe: true,
        canDirectMessage: false,
      });
    }
    return map;
  }, [members, mentionCandidates?.humans, currentUserId, currentUserDisplayName, meQuery.data?.email, role, canParticipate, tRoles, t]);

  // Query key uses the ['messenger', 'messageList'] prefix so SSE invalidation (apps/app/src/lib/stream.ts)
  // and Approval Card invalidation refresh every loaded page automatically.
  const messagesQueryKey = useMemo(
    () =>
      activeChannel
        ? messengerMessageListQueryKey(activeChannel.id)
        : (['messenger', 'messageList', 'none'] as const),
    [activeChannel],
  );

  const messagesQuery = useInfiniteQuery<
    MessengerMessageListResult,
    Error,
    InfiniteData<MessengerMessageListResult>,
    typeof messagesQueryKey,
    string | undefined
  >({
    queryKey: messagesQueryKey,
    initialPageParam: undefined,
    queryFn: async ({ pageParam }) =>
      activeChannel
        ? client.messenger.messageList({
            channelId: activeChannel.id,
            ...(pageParam ? { beforeId: pageParam } : {}),
            limit: MESSENGER_PAGE_LIMIT,
          })
        : { items: [], nextCursor: null, hasMore: false },
    getNextPageParam: (lastPage) =>
      lastPage.hasMore && lastPage.nextCursor ? lastPage.nextCursor : undefined,
    enabled: Boolean(activeChannel),
    refetchInterval: pollEvery(live, 15_000, SAFETY_POLL_MS),
  });

  const prefetchChannel = useCallback(
    async (channelId: string): Promise<void> => {
      const originSlug = slug;
      const originEpoch = getCacheEpoch(activeQueryClient);
      await prefetchMessengerChannel(
        {
          queryClient: activeQueryClient,
          orgSlug: originSlug,
          getCurrentOrg,
          getEpoch: () => getCacheEpoch(activeQueryClient),
          fetchPage: async (targetChannelId) => {
            if (
              getCurrentOrg() !== originSlug ||
              getCacheEpoch(activeQueryClient) !== originEpoch
            ) {
              throw new Error('org_changed');
            }
            const page = await client.messenger.messageList({
              channelId: targetChannelId,
              limit: MESSENGER_PAGE_LIMIT,
            });
            if (
              getCurrentOrg() !== originSlug ||
              getCacheEpoch(activeQueryClient) !== originEpoch
            ) {
              throw new Error('org_changed');
            }
            return page;
          },
          staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
        },
        channelId,
      );
    },
    [activeQueryClient, slug],
  );

  const handlePrefetchChannel = useCallback(
    (channelId: string) => {
      void prefetchChannel(channelId);
    },
    [prefetchChannel],
  );

  const idleWarmIds = useMemo(
    () => selectIdleWarmChannelIds(channels, activeChannelId || null, 2),
    [channels, activeChannelId],
  );
  const idleWarmKey = idleWarmIds.join('\u0000');
  const idleWarmIdsRef = useRef<readonly string[]>(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;

  // Opportunistically warm up to 2 top non-active channels (unread prioritized) after the active channel loads.
  useEffect(() => {
    if (!channelsQuery.isSuccess || !messagesQuery.isSuccess || !activeChannelId) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;

    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (getCurrentOrg() !== originSlug) return;

    type IdleCallbackWindow = Omit<Window, 'requestIdleCallback' | 'cancelIdleCallback'> & {
      requestIdleCallback?: ((callback: () => void, options?: { timeout: number }) => number) | undefined;
      cancelIdleCallback?: ((handle: number) => void) | undefined;
    };

    let cancelled = false;
    let idleHandle: number | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const idleWin = window as IdleCallbackWindow;

    const runIdleWarm = async () => {
      for (const targetChannelId of targets) {
        if (cancelled) return;
        if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
        if (
          getCurrentOrg() !== originSlug ||
          getCacheEpoch(activeQueryClient) !== originEpoch
        ) {
          return;
        }
        await prefetchChannel(targetChannelId);
      }
    };

    if (typeof idleWin.requestIdleCallback === 'function') {
      idleHandle = idleWin.requestIdleCallback(
        () => {
          idleHandle = null;
          void runIdleWarm();
        },
        { timeout: 1_500 },
      );
    } else {
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        void runIdleWarm();
      }, 300);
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
  }, [
    slug,
    activeQueryClient,
    channelsQuery.isSuccess,
    messagesQuery.isSuccess,
    activeChannelId,
    idleWarmKey,
    prefetchChannel,
  ]);

  const messages = useMemo(() => {
    const pages = messagesQuery.data?.pages ?? [];
    const seen = new Set<string>();
    const merged: MessengerMessageView[] = [];
    for (const page of pages) {
      for (const msg of page.items) {
        if (seen.has(msg.id)) continue;
        seen.add(msg.id);
        merged.push(msg);
      }
    }
    return merged;
  }, [messagesQuery.data?.pages]);
  const groupedMessages = useMemo(() => groupMessagesByDate(messages), [messages]);

  const activeThreadParentInList: MessengerMessageView | null = useMemo(
    () => (activeThreadId ? messages.find((m) => m.id === activeThreadId) ?? null : null),
    [messages, activeThreadId],
  );
  const activeThreadParentQuery = useQuery({
    ...orpc.messenger.messageGet.queryOptions({
      input: {
        channelId: activeChannel?.id ?? '',
        messageId: activeThreadId ?? '',
      },
    }),
    enabled: Boolean(activeChannel && activeThreadId && !activeThreadParentInList),
    retry: false,
    staleTime: 30_000,
  });
  const activeThreadParent: MessengerMessageView | null =
    activeThreadParentInList ?? (activeThreadId ? activeThreadParentQuery.data ?? null : null);

  const activeRightPanel: MessengerRightPanelState | null = useMemo(() => {
    if (!activeChannel) return null;
    if (activeThreadParent) return { kind: 'thread', parentMessage: activeThreadParent };
    if (
      rightPanelMode?.kind === 'profile' &&
      rightPanelMode.subject.kind === 'human' &&
      !orgMembersMatchSlug
    ) {
      return {
        kind: 'profile',
        subject: { ...rightPanelMode.subject, avatarFileId: null },
      };
    }
    return rightPanelMode;
  }, [activeChannel, activeThreadParent, rightPanelMode, orgMembersMatchSlug]);

  const vyPanelOpen = activeRightPanel?.kind === 'vy';
  const effectiveMobilePane: MobilePane =
    mobilePane === 'thread' && !(activeChannel && activeThreadParent) ? 'chat' : mobilePane;
  const aiMeterQuery = useQuery({
    ...orpc.ai.meter.queryOptions({ input: {} }),
    enabled: vyPanelOpen,
    staleTime: 60_000,
  });
  const vyTodayQuery = useQuery({
    ...orpc.today.list.queryOptions(),
    enabled: vyPanelOpen,
    staleTime: 30_000,
  });

  const openDirectMessage = useMutation(
    orpc.messenger.dmOpen.mutationOptions({
      onMutate: () => ({ originOrg: captureCurrentOrg(), originEpoch: getCacheEpoch(queryClient) }),
      onSuccess: async (channel, _vars, ctx) => {
        if (
          ctx &&
          (captureCurrentOrg() !== ctx.originOrg || getCacheEpoch(queryClient) !== ctx.originEpoch)
        ) {
          return;
        }
        await queryClient.invalidateQueries({ queryKey: channelsQueryOptions.queryKey });
        if (
          ctx &&
          (captureCurrentOrg() !== ctx.originOrg || getCacheEpoch(queryClient) !== ctx.originEpoch)
        ) {
          return;
        }
        setRightPanelMode(null);
        handleSelectChannel(channel.id);
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  // Reset reading-ergonomics state when the active channel changes.
  // MUST run BEFORE auto-fetch, root-jump, and thread-jump effects so cached channels never lose highlights!
  useEffect(() => {
    const nextId = activeChannel?.id ?? null;
    if (prevActiveChannelIdRef.current !== nextId) {
      prevActiveChannelIdRef.current = nextId;
      didInitialScrollChannelRef.current = null;
      lastSeenNewestMessageIdRef.current = null;
      isNearBottomRef.current = true;
      lastMarkedRef.current = null;
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      handledJumpKeyRef.current = null;
      handledThreadJumpKeyRef.current = null;
      setHasNewMessagesBelow(false);
      setHighlightState((prev) => ({ messageId: null, seq: prev.seq }));
      setJumpTarget(null);
      setUnreadSnapshot({ channelId: null, captured: false, unreadCount: 0, lastReadAt: undefined });
    }
  }, [activeChannel?.id]);

  // Keep jumpTarget alive until router commits matching search.channel + search.message so clicking hit #2 never flashes back to hit #1.
  useEffect(() => {
    if (
      jumpTarget &&
      search.channel === jumpTarget.channelId &&
      search.message === jumpTarget.messageId
    ) {
      setJumpTarget(null);
    }
  }, [jumpTarget, search.channel, search.message]);

  // Auto-load older pages (bounded to 10 pages) when a root message jump target sits beyond the initial 50 messages.
  // Strictly scoped to activeChannel so channel switches never trigger false "too old" toasts or stale fetches.
  const urlJumpMessageId =
    activeChannel &&
    !search.thread &&
    search.message &&
    (!search.channel || search.channel === activeChannel.id)
      ? search.message
      : undefined;
  const activeJumpMessageId =
    jumpTarget && activeChannel && jumpTarget.channelId === activeChannel.id
      ? jumpTarget.messageId
      : urlJumpMessageId;
  const autoFetchTargetRef = useRef<{ key: string; pages: number }>({ key: '', pages: 0 });
  useEffect(() => {
    if (!activeJumpMessageId || search.thread || !activeChannel) return;
    if (
      messagesQuery.isPending ||
      messagesQuery.isFetching ||
      messagesQuery.isFetchingNextPage ||
      messagesQuery.isError
    ) {
      return;
    }
    if (messages.some((m) => m.id === activeJumpMessageId)) return;
    const fetchKey = `${activeChannel.id}:${activeJumpMessageId}`;
    const jumpKey = `${activeChannel.id}:${activeJumpMessageId}:${jumpSeq}`;
    if (handledJumpKeyRef.current === jumpKey) return;
    if (autoFetchTargetRef.current.key !== fetchKey) {
      autoFetchTargetRef.current = { key: fetchKey, pages: 0 };
    }
    if (!messagesQuery.hasNextPage || autoFetchTargetRef.current.pages >= 10) {
      handledJumpKeyRef.current = jumpKey;
      if (jumpTarget?.channelId === activeChannel.id && jumpTarget.messageId === activeJumpMessageId) {
        setJumpTarget(null);
      }
      toast(t('search.messageTooOld'), 'error');
      return;
    }
    autoFetchTargetRef.current.pages += 1;
    void messagesQuery.fetchNextPage();
  }, [
    activeJumpMessageId,
    jumpTarget,
    jumpSeq,
    search.thread,
    activeChannel,
    messages,
    messagesQuery.isPending,
    messagesQuery.isFetching,
    messagesQuery.isFetchingNextPage,
    messagesQuery.isError,
    messagesQuery.hasNextPage,
    messagesQuery.fetchNextPage,
    t,
  ]);

  // Trigger thread-reply highlight for URL deep links (?thread=...&message=...) such as Cmd+K hits and copied permalinks.
  useEffect(() => {
    if (!search.thread || !search.message) {
      handledThreadJumpKeyRef.current = null;
      return;
    }
    if (!activeChannel) return;
    if (search.channel && search.channel !== activeChannel.id) return;
    if (!/^[a-zA-Z0-9_-]+$/.test(search.message)) return;
    const threadJumpKey = `${activeChannel.id}:${search.thread}:${search.message}`;
    if (handledThreadJumpKeyRef.current === threadJumpKey) return;
    handledThreadJumpKeyRef.current = threadJumpKey;
    triggerHighlight(search.message, { deferClear: true });
  }, [activeChannel, search.channel, search.thread, search.message, triggerHighlight]);

  // Scroll deep-linked ?message=<id> or in-channel search jump target into view once rendered (exactly once per jump key).
  useEffect(() => {
    if (!activeJumpMessageId) {
      handledJumpKeyRef.current = null;
      return;
    }
    if (!activeChannel || typeof document === 'undefined' || !/^[a-zA-Z0-9_-]+$/.test(activeJumpMessageId)) {
      return;
    }
    const jumpKey = `${activeChannel.id}:${activeJumpMessageId}:${jumpSeq}`;
    if (handledJumpKeyRef.current === jumpKey) return;
    const container = timelineRef.current;
    // Wait until the chat timeline is visible (e.g. mobile starts on 'channels' pane with display:none / 0x0).
    if (!container || (container.scrollHeight === 0 && container.clientHeight === 0)) return;
    const target = container.querySelector(`[data-testid="messenger-message-${activeJumpMessageId}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      handledJumpKeyRef.current = jumpKey;
      const reduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
      triggerHighlight(activeJumpMessageId);
    }
  }, [activeJumpMessageId, jumpSeq, activeChannel, messages, effectiveMobilePane, triggerHighlight]);

  // Single batched live Project/Task card preview query (zero N+1, chunked <= 20, org & epoch fenced).
  const cardPreviewRefs = useMemo(
    () =>
      projectsEnabled
        ? extractProjectTaskRefsFromMessages([...messages, ...threadReplies], activeChannel, undefined, slug)
        : [],
    [projectsEnabled, messages, threadReplies, activeChannel, slug],
  );

  const cardPreviewRefKeys = useMemo(
    () => cardPreviewRefs.map((ref) => cardPreviewKey(ref.kind, ref.id)).toSorted(),
    [cardPreviewRefs],
  );

  const cacheEpoch = getCacheEpoch(queryClient);
  const cardPreviewQueryKey = useMemo(
    () => ['projects', 'messenger', 'cardPreview', slug, cacheEpoch, cardPreviewRefKeys.join(',')] as const,
    [slug, cacheEpoch, cardPreviewRefKeys],
  );
  const cardPreviewPlaceholderData = useMemo(
    () => createOrgScopedKeepPreviousData(queryClient, slug, () => captureCurrentOrg()),
    [slug, cacheEpoch],
  );

  const cardPreviewQuery = useQuery({
    queryKey: cardPreviewQueryKey,
    enabled: projectsEnabled && cardPreviewRefKeys.length > 0,
    retry: false,
    placeholderData: cardPreviewPlaceholderData,
    queryFn: async (): Promise<ReadonlyArray<ProjectMessengerCardPreviewEntry>> => {
      const originOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      const chunks = chunkCardPreviewRefs(cardPreviewRefs);
      if (chunks.length === 0) return [];
      const responses = await Promise.all(
        chunks.map((items) => orpc.projects.messenger.cardPreview.call({ items })),
      );
      if (captureCurrentOrg() !== originOrg || getCacheEpoch(queryClient) !== originEpoch) {
        return [];
      }
      return responses.flatMap((res) => res.items);
    },
  });

  const cardPreviews = useMemo<ReadonlyMap<string, ProjectMessengerCardPreviewCard | null>>(() => {
    const map = new Map<string, ProjectMessengerCardPreviewCard | null>();
    if (!projectsEnabled || !cardPreviewQuery.data) return map;
    for (const entry of cardPreviewQuery.data) {
      map.set(cardPreviewKey(entry.kind, entry.id), entry.card);
    }
    return map;
  }, [projectsEnabled, cardPreviewQuery.data]);

  const activeChannelCard = useMemo(() => {
    if (
      !projectsEnabled ||
      !activeChannel ||
      (activeChannel.objectType !== 'project' && activeChannel.objectType !== 'task') ||
      !activeChannel.objectId
    ) {
      return null;
    }
    return cardPreviews.get(cardPreviewKey(activeChannel.objectType, activeChannel.objectId)) ?? null;
  }, [projectsEnabled, activeChannel, cardPreviews]);

  const scrollTimelineToBottom = useCallback((behavior: 'auto' | 'smooth') => {
    const el = timelineRef.current;
    if (!el) return;
    const reduced =
      behavior === 'smooth' &&
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const resolvedBehavior = reduced ? 'auto' : behavior;
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: resolvedBehavior });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    isNearBottomRef.current = true;
    setHasNewMessagesBelow(false);
  }, []);

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    const nearBottom = isNearTimelineBottom(el.scrollTop, el.clientHeight, el.scrollHeight);
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setHasNewMessagesBelow(false);
    }
  }, []);

  const staleUnreadRefreshRef = useRef<{ key: string; beforeUpdatedAt: number } | null>(null);
  // Snapshot unread cursor BEFORE readMark clears activeChannel.unreadCount to 0.
  // When reopening a cached channel with unread messages, invalidate if lastMessageAt is newer than the cache and wait for refetch.
  useEffect(() => {
    if (!activeChannel || messagesQuery.isPending || messagesQuery.isError) return;
    if (unreadSnapshot.channelId === activeChannel.id && unreadSnapshot.captured) return;
    if (activeChannel.unreadCount > 0) {
      if (messagesQuery.isFetching && !messagesQuery.isFetchingNextPage) return;
      const refreshKey = `${slug}:${activeChannel.id}:${activeChannel.lastMessageAt ?? ''}`;
      if (isUnreadCacheStale(activeChannel.unreadCount, activeChannel.lastMessageAt, messagesQuery.dataUpdatedAt)) {
        if (staleUnreadRefreshRef.current?.key !== refreshKey) {
          staleUnreadRefreshRef.current = { key: refreshKey, beforeUpdatedAt: messagesQuery.dataUpdatedAt };
          void activeQueryClient.invalidateQueries({ queryKey: messagesQueryKey });
          return;
        }
        if (
          messagesQuery.dataUpdatedAt === staleUnreadRefreshRef.current.beforeUpdatedAt &&
          messagesQuery.fetchStatus !== 'paused'
        ) {
          return;
        }
      }
    }
    setUnreadSnapshot({
      channelId: activeChannel.id,
      captured: true,
      unreadCount: activeChannel.unreadCount,
      lastReadAt: activeChannel.lastReadAt,
    });
  }, [
    slug,
    activeQueryClient,
    activeChannel,
    messagesQueryKey,
    messagesQuery.isPending,
    messagesQuery.isError,
    messagesQuery.isFetching,
    messagesQuery.isFetchingNextPage,
    messagesQuery.dataUpdatedAt,
    messagesQuery.fetchStatus,
    unreadSnapshot.channelId,
    unreadSnapshot.captured,
  ]);

  const firstUnreadMessageId = useMemo(() => {
    if (!activeChannel || unreadSnapshot.channelId !== activeChannel.id || !unreadSnapshot.captured) {
      return null;
    }
    return findFirstUnreadMessageId(
      messages,
      unreadSnapshot.unreadCount,
      currentUserId,
      unreadSnapshot.lastReadAt,
      Boolean(messagesQuery.hasNextPage),
    );
  }, [
    activeChannel,
    unreadSnapshot.channelId,
    unreadSnapshot.captured,
    unreadSnapshot.unreadCount,
    unreadSnapshot.lastReadAt,
    messages,
    currentUserId,
    messagesQuery.hasNextPage,
  ]);

  // Auto-scroll to latest message on channel open, and on new messages ONLY when near bottom (or own send).
  useEffect(() => {
    if (!activeChannel || messagesQuery.isPending || messages.length === 0) return;
    const el = timelineRef.current;
    // Wait until the chat timeline is actually visible (e.g. mobile 'channels' pane is display:none / 0x0).
    if (!el || (el.scrollHeight === 0 && el.clientHeight === 0)) return;
    const latest = findLatestMessage(messages);
    if (!latest) return;

    if (didInitialScrollChannelRef.current !== activeChannel.id) {
      didInitialScrollChannelRef.current = activeChannel.id;
      lastSeenNewestMessageIdRef.current = latest.id;
      if (!activeJumpMessageId) {
        requestAnimationFrame(() => scrollTimelineToBottom('auto'));
      }
      return;
    }

    if (latest.id !== lastSeenNewestMessageIdRef.current) {
      lastSeenNewestMessageIdRef.current = latest.id;
      const isOwnOrOptimistic =
        isOptimisticMessageId(latest.id) ||
        (currentUserId !== undefined &&
          latest.authorUserId !== null &&
          latest.authorUserId.toLowerCase() === currentUserId.toLowerCase());
      if (isOwnOrOptimistic || isNearBottomRef.current) {
        requestAnimationFrame(() => scrollTimelineToBottom('smooth'));
      } else {
        setHasNewMessagesBelow(true);
      }
    }
  }, [
    activeChannel,
    messages,
    messagesQuery.isPending,
    activeJumpMessageId,
    currentUserId,
    effectiveMobilePane,
    scrollTimelineToBottom,
  ]);

  // Mark active channel read AFTER unread divider snapshot has been captured (retries only when a newer message arrives).
  const readMark = useMutation(
    orpc.messenger.readMark.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: channelsQueryOptions.queryKey });
      },
    }),
  );
  const { mutate: markChannelRead, isPending: readMarkPending } = readMark;

  useEffect(() => {
    if (!activeChannel || activeChannel.unreadCount <= 0) return;
    if (unreadSnapshot.channelId !== activeChannel.id || !unreadSnapshot.captured) return;
    const latestReal = messages.find((m) => !isOptimisticMessageId(m.id));
    const markKey = `${activeChannel.id}:${latestReal?.id ?? activeChannel.lastMessageAt}`;
    if (lastMarkedRef.current === markKey || readMarkPending) return;
    lastMarkedRef.current = markKey;
    markChannelRead({
      channelId: activeChannel.id,
      ...(latestReal ? { lastReadMessageId: latestReal.id } : {}),
    });
  }, [activeChannel, messages, unreadSnapshot.channelId, unreadSnapshot.captured, markChannelRead, readMarkPending]);

  const sendMessage = useMutation(
    orpc.messenger.messageSend.mutationOptions({
      onMutate: async (variables) => {
        if (!activeChannel) return { previous: undefined };
        await queryClient.cancelQueries({ queryKey: messagesQueryKey });
        const previous =
          queryClient.getQueryData<InfiniteData<MessengerMessageListResult>>(messagesQueryKey);
        const optimistic: MessengerMessageView = {
          ...buildOptimisticMessage({
            tempId: `optimistic-${Date.now()}`,
            channelId: variables.channelId,
            body: variables.body,
            authorUserId: currentUserId ?? null,
            objectType: variables.objectType,
            objectId: variables.objectId,
          }),
          mentions: variables.mentions ?? [],
        };
        queryClient.setQueryData<InfiniteData<MessengerMessageListResult>>(
          messagesQueryKey,
          (old) => {
            if (!old || old.pages.length === 0) {
              return {
                pages: [{ items: [optimistic], nextCursor: null, hasMore: false }],
                pageParams: [undefined],
              };
            }
            const [first, ...rest] = old.pages;
            return {
              ...old,
              pages: [{ ...first!, items: [optimistic, ...first!.items] }, ...rest],
            };
          },
        );
        return { previous };
      },
      onError: (_err, _vars, ctx) => {
        if (activeChannel && ctx?.previous !== undefined) {
          queryClient.setQueryData(messagesQueryKey, ctx.previous);
        }
        toast(t('message.sendFailed'), 'error');
      },
      onSuccess: (result) => {
        setLiveAnnouncement(t('live.messageSent'));
        const dispatches =
          result.coworkerDispatches && result.coworkerDispatches.length > 0
            ? result.coworkerDispatches
            : result.vyDispatch.status !== 'none'
              ? [{ coworkerKey: 'gm' as const, displayName: gmName, status: result.vyDispatch.status, replyMessageId: result.vyDispatch.replyMessageId, note: result.vyDispatch.note }]
              : [];

        for (const entry of dispatches) {
          if (entry.status === 'queued') {
            toast(t('composer.vyDispatchQueued', { name: entry.displayName }), 'success');
          } else if (entry.status === 'replied') {
            setLiveAnnouncement(t('composer.vyDispatchReplied', { name: entry.displayName }));
          } else if (entry.status === 'proposal_created') {
            toast(t('composer.coworkerProposalCreated', { name: entry.displayName }), 'success');
          } else if (entry.status === 'unhired') {
            toast(t('composer.coworkerUnhiredNotice', { name: entry.displayName }));
          } else if (entry.status === 'disabled') {
            toast(t('composer.vyDispatchDisabled', { name: entry.displayName }));
          } else if (entry.status === 'budget_exhausted') {
            toast(t('composer.vyDispatchBudget', { name: entry.displayName }));
          } else if (entry.status === 'kill_switched') {
            toast(t('composer.vyDispatchKillSwitched'));
          } else if (entry.status === 'not_allowed') {
            toast(t('composer.vyDispatchNotAllowed', { name: entry.displayName }), 'error');
          } else if (entry.status === 'failed') {
            toast(t('composer.vyDispatchFailed', { name: entry.displayName }), 'error');
          }
        }
      },
      onSettled: async () => {
        if (activeChannel) {
          await queryClient.invalidateQueries({ queryKey: messagesQueryKey });
          await queryClient.invalidateQueries({
            queryKey: orpc.messenger.attachmentList.queryOptions({
              input: { channelId: activeChannel.id, limit: 50 },
            }).queryKey,
          });
        }
        await queryClient.invalidateQueries({ queryKey: channelsQueryOptions.queryKey });
      },
    }),
  );

  const invalidateActiveMessages = async () => {
    if (activeChannel) {
      await queryClient.invalidateQueries({ queryKey: messagesQueryKey });
      await queryClient.invalidateQueries({
        queryKey: orpc.messenger.attachmentList.queryOptions({
          input: { channelId: activeChannel.id, limit: 50 },
        }).queryKey,
      });
    }
    if (activeChannel && activeThreadId) {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: orpc.messenger.messageList.queryOptions({
            input: { channelId: activeChannel.id, parentMessageId: activeThreadId, limit: 100 },
          }).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: orpc.messenger.messageGet.queryOptions({
            input: { channelId: activeChannel.id, messageId: activeThreadId },
          }).queryKey,
        }),
      ]);
    }
  };

  const toggleReaction = useMutation(
    orpc.messenger.reactionToggle.mutationOptions({
      onError: (err) => toast(errorMessage(err), 'error'),
      onSettled: invalidateActiveMessages,
    }),
  );

  const editMessage = useMutation(
    orpc.messenger.messageEdit.mutationOptions({
      onError: (err) => toast(errorMessage(err), 'error'),
      onSettled: invalidateActiveMessages,
    }),
  );

  const deleteMessage = useMutation(
    orpc.messenger.messageDelete.mutationOptions({
      onError: (err) => toast(errorMessage(err), 'error'),
      onSettled: invalidateActiveMessages,
    }),
  );

  const handleSelectChannel = (channelId: string) => {
    setSelectedChannelId(channelId);
    setActiveThreadId(null);
    setRightPanelMode(null);
    setJumpTarget(null);
    setComposerPrefill(null);
    setMentionQueryText('');
    setDebouncedMentionQuery('');
    setMobilePane('chat');
    const chosen = channels.find((c) => c.id === channelId);
    if (chosen) {
      setLiveAnnouncement(t('live.channelSelected', { name: chosen.name }));
    }
    void navigate({
      to: '/$slug/messenger',
      params: { slug },
      search: { channel: channelId },
      replace: true,
    });
  };

  const clearThreadSearchIfNeeded = () => {
    if (!activeThreadId && !search.thread) return;
    setActiveThreadId(null);
    prevSearchThreadRef.current = undefined;
    void navigate({
      to: '/$slug/messenger',
      params: { slug },
      search: activeChannel ? { channel: activeChannel.id } : {},
      replace: true,
    });
  };

  const handleToggleRightPanel = (kind: 'settings' | 'search' | 'files' | 'pins' | 'vy') => {
    const isSame = !activeThreadParent && rightPanelMode?.kind === kind;
    clearThreadSearchIfNeeded();
    setRightPanelMode(isSame ? null : { kind });
  };

  const handleSelectSearchHit = (hit: MessengerMessageSearchHit) => {
    prevSearchChannelRef.current = hit.channelId;
    if (hit.parentMessageId) {
      setRightPanelMode(null);
      setActiveThreadId(hit.parentMessageId);
      setMobilePane('thread');
      handledThreadJumpKeyRef.current = `${hit.channelId}:${hit.parentMessageId}:${hit.messageId}`;
      triggerHighlight(hit.messageId, { deferClear: true });
      prevSearchThreadRef.current = hit.parentMessageId;
      prevSearchMessageRef.current = hit.messageId;
      void navigate({
        to: '/$slug/messenger',
        params: { slug },
        search: {
          channel: hit.channelId,
          thread: hit.parentMessageId,
          message: hit.messageId,
        },
        replace: true,
      });
      return;
    }
    if (!isWideDesktop) {
      setRightPanelMode(null);
    }
    setMobilePane('chat');
    jumpSeqRef.current += 1;
    const nextSeq = jumpSeqRef.current;
    setJumpSeq(nextSeq);
    prevSearchMessageRef.current = hit.messageId;
    setJumpTarget({ channelId: hit.channelId, messageId: hit.messageId, seq: nextSeq });
    triggerHighlight(hit.messageId);
    void navigate({
      to: '/$slug/messenger',
      params: { slug },
      search: {
        channel: hit.channelId,
        message: hit.messageId,
      },
      replace: true,
    });
  };

  const handleOpenProfile = (subject: MessengerProfileSubject) => {
    clearThreadSearchIfNeeded();
    setRightPanelMode({ kind: 'profile', subject });
  };

  const handleOpenThread = (message: MessengerMessageView) => {
    setRightPanelMode(null);
    if (highlightedMessageId && highlightedMessageId !== message.id) {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      setHighlightState((prev) => ({ messageId: null, seq: prev.seq }));
    }
    setActiveThreadId(message.id);
    setMobilePane('thread');
    setLiveAnnouncement(t('live.threadOpened'));
    prevSearchThreadRef.current = message.id;
    void navigate({
      to: '/$slug/messenger',
      params: { slug },
      search: {
        ...(activeChannel ? { channel: activeChannel.id } : {}),
        thread: message.id,
      },
      replace: true,
    });
  };

  const handleCloseRightPanel = () => {
    setRightPanelMode(null);
    if (activeThreadId) {
      setActiveThreadId(null);
      setMobilePane('chat');
      prevSearchThreadRef.current = undefined;
      void navigate({
        to: '/$slug/messenger',
        params: { slug },
        search: activeChannel ? { channel: activeChannel.id } : {},
        replace: true,
      });
    }
  };

  const handleStartDm = (userId: string) => {
    if (!canParticipate || (currentUserId && userId.toLowerCase() === currentUserId.toLowerCase())) {
      return;
    }
    openDirectMessage.mutate({ peerUserId: userId });
  };

  const exitChannel = (exitedChannelId: string) => {
    if (selectedChannelIdRef.current !== exitedChannelId) return;
    setRightPanelMode(null);
    setActiveThreadId(null);
    const remaining = channels.filter((c) => c.id !== exitedChannelId);
    const fallback = remaining.find((c) => c.isDefault) ?? remaining[0] ?? null;
    setSelectedChannelId(fallback?.id ?? null);
    setMobilePane(fallback ? 'chat' : 'channels');
    void navigate({
      to: '/$slug/messenger',
      params: { slug },
      search: fallback ? { channel: fallback.id } : {},
      replace: true,
    });
  };

  const handleLeftChannel = exitChannel;
  const handleChannelArchived = exitChannel;

  const isOrgAdmin = role === 'owner' || role === 'admin';
  const canCreateChannel = canParticipate;
  const canCreateTask = canParticipate && projectsEnabled;
  const canSaveNote = canParticipate && notesEnabled;
  const canPackageThread = canParticipate && projectsEnabled;
  const canManageWebhooks = Boolean((role === 'owner' || role === 'admin') && activeChannel && activeChannel.kind !== 'dm');
  const hasChannelMenuActions = canPackageThread || canSaveNote || canManageWebhooks;
  const canSend = canParticipate && activeChannel !== null && activeChannel.archivedAt === null;
  const hasObjectFilter = Boolean(search.objectType && search.objectId);

  return (
    <div
      className="relative flex h-[calc(100dvh-var(--shell-topbar-h))] min-h-0 flex-col overflow-hidden bg-background md:h-auto md:flex-1"
      data-testid="messenger-page"
    >
      <ScreenTitle name={t('title')} />
      <h1 className="sr-only">{t('title')}</h1>

      {/* Polite live region for screen readers (WCAG 2.2 AA). */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="messenger-live-region"
      >
        {liveAnnouncement}
      </div>

      {/* Responsive 3-pane workspace: mobile toggles cleanly between channels, chat, and thread so nothing is hidden. */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={channelSidebarRef}
          data-collapsed={desktopSidebarCollapsed ? 'true' : 'false'}
          style={channelsResize.cssVarStyle}
          className={cn(
            'relative min-h-0 w-full shrink-0 lg:w-[var(--ludy-sidebar-w)]',
            desktopSidebarCollapsed ? 'lg:hidden' : 'lg:block',
            effectiveMobilePane === 'channels' ? 'block' : 'hidden',
          )}
        >
          <MessengerChannelSidebar
            channels={channels}
            selectedChannelId={activeChannel?.id ?? null}
            onSelectChannel={handleSelectChannel}
            onPrefetchChannel={handlePrefetchChannel}
            onOpenCreateChannel={() => setCreateChannelOpen(true)}
            onOpenStartDm={() => setStartDmOpen(true)}
            canCreateChannel={canCreateChannel}
            isPending={channelsQuery.isPending}
            onCollapseDesktop={collapseDesktopSidebar}
            collapseButtonRef={collapseSidebarBtnRef}
          />
          {!desktopSidebarCollapsed ? (
            <SidebarResizeHandle
              controller={channelsResize}
              label={tNav('sidebarResize.messenger')}
              breakpoint="lg"
            />
          ) : null}
        </div>

        <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <section
          aria-label={activeChannel ? activeChannel.name : t('title')}
          inert={Boolean(activeChannel && activeRightPanel && !isWideDesktop)}
          className={cn(
            'min-h-0 min-w-0 flex-1 flex-col',
            effectiveMobilePane === 'chat' || (effectiveMobilePane === 'thread' && activeRightPanel !== null)
              ? 'flex'
              : 'hidden lg:flex',
          )}
          data-testid="messenger-chat-pane"
        >
          {activeChannel ? (
            <>
              <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 lg:px-4">
                <div className="flex min-w-0 items-center gap-2">
                  {desktopSidebarCollapsed ? (
                    <Button
                      ref={expandSidebarBtnRef}
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={expandDesktopSidebar}
                      aria-label={t('sidebar.expandSidebar')}
                      aria-expanded="false"
                      data-testid="messenger-sidebar-expand"
                      className="hidden size-8 shrink-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground lg:inline-flex"
                    >
                      <NavIcon name="sidebarExpand" className="size-4" />
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setMobilePane('channels')}
                    className="min-h-11 px-2.5 text-xs motion-reduce:transition-none lg:hidden"
                    data-testid="messenger-mobile-back-channels"
                  >
                    ← {t('mobileChannelsButton')}
                  </Button>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h2 className="truncate text-sm font-semibold leading-tight text-foreground lg:text-base">
                        {activeChannel.kind === 'dm'
                          ? activeChannel.name
                          : `${activeChannel.kind === 'private' ? '🔒 ' : '#'}${activeChannel.name}`}
                      </h2>
                      {activeChannel.archivedAt ? (
                        <Badge variant="outline" className="text-xs">
                          {t('channel.archivedBadge')}
                        </Badge>
                      ) : null}
                      {activeChannel.objectType && activeChannel.objectId ? (
                        <Link
                          to={objectRecordPath(slug, activeChannel.objectType, activeChannel.objectId) as never}
                          className="inline-flex min-h-11 max-w-56 items-center gap-1 rounded-md border border-border/70 px-2 text-xs text-link hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none md:min-h-7"
                          data-testid="messenger-header-object-link"
                        >
                          <span className="truncate">
                            {activeChannelCard
                              ? activeChannelCard.kind === 'project'
                                ? activeChannelCard.name
                                : activeChannelCard.taskKey
                                  ? `${activeChannelCard.taskKey} ${activeChannelCard.title}`
                                  : activeChannelCard.title
                              : t(`objectTypes.${activeChannel.objectType}`)}
                          </span>
                        </Link>
                      ) : null}
                    </div>
                    {activeChannel.description ? (
                      <p className="truncate text-xs leading-tight text-muted-foreground">
                        {activeChannel.description}
                      </p>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <Badge
                    variant={live ? 'secondary' : 'outline'}
                    className="hidden shrink-0 text-xs sm:inline-flex"
                    data-testid="messenger-live-indicator"
                  >
                    {live ? t('liveConnected') : t('livePolling')}
                  </Badge>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => handleToggleRightPanel('search')}
                    aria-label={t('rightPanel.searchTitle')}
                    aria-pressed={activeRightPanel?.kind === 'search'}
                    className={cn(
                      'min-h-11 min-w-11 motion-reduce:transition-none md:min-h-8 md:min-w-8',
                      activeRightPanel?.kind === 'search' && 'bg-primary/10 text-primary',
                    )}
                    data-testid="messenger-header-search-btn"
                  >
                    <NavIcon name="search" className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => handleToggleRightPanel('settings')}
                    aria-label={t('rightPanel.settingsTitle')}
                    aria-pressed={activeRightPanel?.kind === 'settings'}
                    className={cn(
                      'min-h-11 min-w-11 motion-reduce:transition-none md:min-h-8 md:min-w-8',
                      activeRightPanel?.kind === 'settings' && 'bg-primary/10 text-primary',
                    )}
                    data-testid="messenger-header-settings-btn"
                  >
                    <ProjectIcon name="users" className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => handleToggleRightPanel('files')}
                    aria-label={t('rightPanel.filesTitle')}
                    aria-pressed={activeRightPanel?.kind === 'files'}
                    className={cn(
                      'min-h-11 min-w-11 motion-reduce:transition-none md:min-h-8 md:min-w-8',
                      activeRightPanel?.kind === 'files' && 'bg-primary/10 text-primary',
                    )}
                    data-testid="messenger-header-files-btn"
                  >
                    <ProjectIcon name="file" className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => handleToggleRightPanel('pins')}
                    aria-label={t('rightPanel.pinsTitle')}
                    aria-pressed={activeRightPanel?.kind === 'pins'}
                    className={cn(
                      'hidden min-h-11 min-w-11 motion-reduce:transition-none sm:inline-flex md:min-h-8 md:min-w-8',
                      activeRightPanel?.kind === 'pins' && 'bg-primary/10 text-primary',
                    )}
                    data-testid="messenger-header-pins-btn"
                  >
                    <ProjectIcon name="pin" className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => handleToggleRightPanel('vy')}
                    aria-label={gmName}
                    aria-pressed={activeRightPanel?.kind === 'vy'}
                    className={cn(
                      'min-h-11 gap-1 px-2 text-xs font-medium motion-reduce:transition-none md:min-h-8',
                      activeRightPanel?.kind === 'vy' && 'bg-proposal/15 text-proposal',
                    )}
                    data-testid="messenger-header-vy-btn"
                  >
                    <ProjectIcon name="sparkles" className="size-3.5 text-proposal" />
                    <span className="hidden sm:inline">{gmName}</span>
                  </Button>
                  <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t('channel.moreActions')}
                            className={cn(
                              'min-h-11 min-w-11 motion-reduce:transition-none md:min-h-8 md:min-w-8',
                              !hasChannelMenuActions && 'sm:hidden',
                            )}
                            data-testid="messenger-channel-actions-menu-trigger"
                          />
                        }
                      >
                        <MoreHorizontalIcon className="size-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-60">
                        <DropdownMenuItem
                          onClick={() => handleToggleRightPanel('pins')}
                          className="sm:hidden"
                          data-testid="messenger-channel-pins-menu-item"
                        >
                          <ProjectIcon name="pin" className="size-4 shrink-0" />
                          <span>{t('rightPanel.pinsTitle')}</span>
                        </DropdownMenuItem>
                        {hasChannelMenuActions ? (
                          <DropdownMenuSeparator className="sm:hidden" />
                        ) : null}
                        {canPackageThread ? (
                          <DropdownMenuItem
                            onClick={() => setVyPackagerState({ open: true })}
                            data-testid="messenger-channel-vy-packager-trigger"
                          >
                            <ProjectIcon name="sparkles" className="size-4 shrink-0 text-proposal" />
                            <span>{t('vyPackager.trigger')}</span>
                          </DropdownMenuItem>
                        ) : null}
                        {canSaveNote ? (
                          <DropdownMenuItem
                            onClick={() => setSaveNoteState({ open: true })}
                            data-testid="messenger-channel-save-note-trigger"
                          >
                            <NavIcon name="notes" className="size-4 shrink-0" />
                            <span>{t('channel.saveAsNote')}</span>
                          </DropdownMenuItem>
                        ) : null}
                        {canManageWebhooks && (canPackageThread || canSaveNote) ? (
                          <DropdownMenuSeparator />
                        ) : null}
                        {canManageWebhooks ? (
                          <DropdownMenuItem
                            onClick={() => setWebhooksOpen(true)}
                            data-testid="messenger-channel-webhooks-trigger"
                          >
                            <span>{t('channel.webhooks')}</span>
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                </div>
              </header>

              <div className="relative flex min-h-0 flex-1 flex-col">
                <div
                  ref={timelineRef}
                  onScroll={handleTimelineScroll}
                  className="app-shell-scroll min-h-0 flex-1 overflow-y-auto px-3 pt-4 pb-3 lg:px-4"
                  data-testid="messenger-timeline"
                >
                  {messagesQuery.isPending ? (
                    <div aria-busy="true" data-testid="messenger-timeline-skeleton" className="space-y-4 py-2">
                      <span className="sr-only">{tc('loading')}</span>
                      {[0, 1, 2, 3, 4].map((i) => (
                        <div key={i} className="flex items-start gap-3">
                          <Skeleton className="size-8 shrink-0 rounded-full" />
                          <div className="min-w-0 flex-1 space-y-2">
                            <Skeleton className="h-3.5 w-36" />
                            <Skeleton className="h-4 w-4/5 max-w-md" />
                            <Skeleton className="h-4 w-2/3 max-w-sm" />
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : messagesQuery.error && !messagesQuery.data ? (
                    <div className="space-y-2 p-4">
                      <ErrorText>{errorMessage(messagesQuery.error)}</ErrorText>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void messagesQuery.refetch()}
                        className="min-h-11 md:min-h-8"
                      >
                        {t('channel.retry')}
                      </Button>
                    </div>
                  ) : (
                    <>
                      {messagesQuery.error ? (
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2">
                          <ErrorText>{errorMessage(messagesQuery.error)}</ErrorText>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              void (messagesQuery.isFetchNextPageError
                                ? messagesQuery.fetchNextPage()
                                : messagesQuery.refetch())
                            }
                            className="min-h-11 shrink-0 md:min-h-8"
                          >
                            {t('channel.retry')}
                          </Button>
                        </div>
                      ) : null}
                      {groupedMessages.length === 0 ? (
                        <div className="flex h-full items-center justify-center p-6 text-center">
                          <p className="max-w-sm text-sm text-muted-foreground">
                            {t('channel.noMessages')}
                          </p>
                        </div>
                      ) : (
                        <div className="space-y-4">
                      {messagesQuery.hasNextPage ? (
                        <div className="flex justify-center">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            loading={messagesQuery.isFetchingNextPage}
                            disabled={messagesQuery.isFetchingNextPage}
                            onClick={() => void messagesQuery.fetchNextPage()}
                            className="min-h-11 md:min-h-8"
                            data-testid="messenger-load-older"
                          >
                            {t('channel.loadOlder')}
                          </Button>
                        </div>
                      ) : null}
                      {groupedMessages.map((group) => (
                        <div key={group.dateKey} className="space-y-0.5">
                          <div className="flex items-center gap-3 py-1.5">
                            <div className="h-px flex-1 bg-border/60" />
                            <span className="text-xs font-medium text-muted-foreground">
                              {f.date(`${group.dateKey}T00:00:00`)}
                            </span>
                            <div className="h-px flex-1 bg-border/60" />
                          </div>
                          {group.messages.map((msg, idx) => {
                            const showUnreadDivider =
                              unreadSnapshot.channelId === activeChannel.id &&
                              firstUnreadMessageId === msg.id;
                            return (
                              <div key={msg.id}>
                                {showUnreadDivider ? (
                                  <div
                                    role="separator"
                                    aria-label={t('timeline.unreadDivider')}
                                    className="my-2 flex items-center gap-2 py-1"
                                    data-testid="messenger-unread-divider"
                                  >
                                    <div className="h-px flex-1 bg-destructive/60" />
                                    <span className="shrink-0 rounded-full bg-destructive/10 px-2.5 py-0.5 text-xs font-semibold text-destructive">
                                      {t('timeline.unreadDivider')}
                                    </span>
                                    <div className="h-px flex-1 bg-destructive/60" />
                                  </div>
                                ) : null}
                                <MessengerMessageItem
                                  slug={slug}
                                  message={msg}
                                  gmName={gmName}
                                  currentUserId={currentUserId}
                                  currentUserDisplayName={currentUserDisplayName}
                                  memberNames={memberNames}
                                  memberProfiles={memberProfiles}
                                  coworkers={mentionCandidates?.coworkers}
                                  compact={
                                    !showUnreadDivider &&
                                    isSameMessageSenderGroup(idx > 0 ? group.messages[idx - 1] : null, msg)
                                  }
                                  highlighted={highlightedMessageId === msg.id}
                                  canApprove={canApproveFinance}
                                  isOrgAdmin={isOrgAdmin}
                                  canManageCoworkers={isOrgAdmin}
                                  canReact={canSend}
                                  canModify={canSend}
                                  canCreateTask={canCreateTask}
                                  projectsEnabled={projectsEnabled}
                                  cardPreviews={cardPreviews}
                                  onToggleReaction={(messageId, emoji) =>
                                    toggleReaction.mutate({ messageId, emoji })
                                  }
                                  onOpenThread={handleOpenThread}
                                  onCreateTask={(target) => setTaskDialogMessage(target)}
                                  onEditMessage={(messageId, body) =>
                                    editMessage.mutate({ messageId, body })
                                  }
                                  onDeleteMessage={(messageId) =>
                                    deleteMessage.mutate({ messageId })
                                  }
                                  onOpenProfile={handleOpenProfile}
                                  onStartDm={handleStartDm}
                                  onApprovalDecided={(outcome, title) =>
                                    setLiveAnnouncement(
                                      outcome === 'approved'
                                        ? t('live.approvalApproved', { title })
                                        : t('live.approvalRejected', { title }),
                                    )
                                  }
                                  onAppCardReplyPrompt={(promptText) => {
                                    if (!activeChannel || !canSend) return;
                                    // Prefill composer so the member explicitly reviews and sends untrusted card prompt text.
                                    setComposerPrefill((prev) => ({
                                      channelId: activeChannel.id,
                                      text: promptText,
                                      seq: (prev?.seq ?? 0) + 1,
                                    }));
                                  }}
                                />
                              </div>
                            );
                          })}
                        </div>
                      ))}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {hasNewMessagesBelow ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => scrollTimelineToBottom('smooth')}
                    aria-label={t('timeline.newMessagesAria')}
                    className="absolute bottom-3 left-1/2 z-10 min-h-11 -translate-x-1/2 gap-1.5 rounded-full px-4 text-xs font-semibold shadow-md motion-reduce:transition-none md:min-h-9"
                    data-testid="messenger-new-messages-pill"
                  >
                    <ProjectIcon name="arrowDown" className="size-3.5" />
                    <span>{t('timeline.newMessagesPill')}</span>
                  </Button>
                ) : null}
              </div>

              <MessengerComposer
                key={activeChannel.id}
                channelId={activeChannel.id}
                orgSlug={slug}
                channelName={activeChannel.name}
                isDm={activeChannel.kind === 'dm'}
                gmName={gmName}
                canUseVy={canUseVy}
                permissionsLoaded={permissionsLoaded}
                aiStatus={aiAvailability.status}
                mentionCandidates={mentionCandidates}
                onMentionQueryChange={setMentionQueryText}
                currentUserId={currentUserId}
                disabled={!canSend}
                sending={sendMessage.isPending}
                prefillDraft={
                  composerPrefill && composerPrefill.channelId === activeChannel.id
                    ? composerPrefill
                    : null
                }
                onSend={(body, mentions, attachmentFileIds, clientIdempotencyKey) => {
                  setComposerPrefill(null);
                  return sendMessage.mutateAsync({
                    channelId: activeChannel.id,
                    body,
                    ...(mentions && mentions.length > 0 ? { mentions } : {}),
                    ...(attachmentFileIds && attachmentFileIds.length > 0 ? { attachmentFileIds } : {}),
                    clientIdempotencyKey:
                      clientIdempotencyKey ??
                      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                        ? crypto.randomUUID()
                        : `msg-${Date.now()}`),
                  });
                }}
              />
            </>
          ) : (
            <div className="relative flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              {desktopSidebarCollapsed ? (
                <div className="hidden lg:absolute lg:top-2 lg:left-3 lg:flex lg:items-center">
                  <Button
                    ref={expandSidebarBtnRef}
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    onClick={expandDesktopSidebar}
                    aria-label={t('sidebar.expandSidebar')}
                    aria-expanded="false"
                    data-testid="messenger-sidebar-expand"
                    className="size-8 shrink-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
                  >
                    <NavIcon name="sidebarExpand" className="size-4" />
                  </Button>
                </div>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setMobilePane('channels')}
                className="min-h-11 lg:hidden"
              >
                {t('mobileBackToChannels')}
              </Button>
              <h2 className="text-base font-semibold text-foreground">
                {hasObjectFilter && search.objectType
                  ? t('channel.emptyObjectTitle', { type: t(`objectTypes.${search.objectType}`) })
                  : t('channel.emptyTitle')}
              </h2>
              <p className="max-w-sm text-sm text-muted-foreground">
                {hasObjectFilter && search.objectType
                  ? t('channel.emptyObjectBody', { type: t(`objectTypes.${search.objectType}`) })
                  : t('channel.emptyBody', { name: gmName })}
              </p>
              {hasObjectFilter && !channelsQuery.isPending && channels.length === 0 && canCreateChannel ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setCreateChannelOpen(true)}
                  className="min-h-11 px-4 md:min-h-9"
                  data-testid="messenger-create-object-channel-cta"
                >
                  {t('channel.createObjectChannel')}
                </Button>
              ) : null}
            </div>
          )}
        </section>

        {activeChannel && activeRightPanel ? (
          <MessengerChatRightPanel
            panel={activeRightPanel}
            orgId={orgDetail.data?.orgId}
            slug={slug}
            channel={activeChannel}
            messages={messages}
            gmName={gmName}
            currentUserId={currentUserId}
            currentUserDisplayName={currentUserDisplayName}
            members={members}
            memberNames={memberNames}
            memberProfiles={memberProfiles}
            mentionCandidates={mentionCandidates}
            onMentionQueryChange={setMentionQueryText}
            role={role}
            modules={installedModules()}
            aiMeter={aiMeterQuery.data}
            todayItems={vyTodayQuery.data?.items ?? []}
            todayLoading={vyTodayQuery.isPending}
            todayError={vyTodayQuery.isError}
            canApprove={canApproveFinance}
            isOrgAdmin={isOrgAdmin}
            canParticipate={canParticipate}
            canSend={canSend}
            canUseVy={canUseVy}
            permissionsLoaded={permissionsLoaded}
            aiStatus={aiAvailability.status}
            canCreateTask={canCreateTask}
            canSaveNote={canSaveNote}
            canPackageThread={canPackageThread}
            projectsEnabled={projectsEnabled}
            cardPreviews={cardPreviews}
            live={live}
            highlightedMessageId={highlightedMessageId}
            highlightSeq={highlightState.seq}
            onHighlightTargetRendered={handleHighlightTargetRendered}
            onHighlightTargetMissing={handleHighlightTargetMissing}
            onClose={handleCloseRightPanel}
            onOpenProfile={handleOpenProfile}
            onStartDm={handleStartDm}
            onOpenWebhooks={canManageWebhooks ? () => setWebhooksOpen(true) : undefined}
            onLeftChannel={handleLeftChannel}
            onChannelArchived={handleChannelArchived}
            onSelectSearchHit={handleSelectSearchHit}
            onToggleReaction={(messageId, emoji) =>
              toggleReaction.mutate({ messageId, emoji })
            }
            onCreateTask={(target) => setTaskDialogMessage(target)}
            onSaveThreadNote={(rootMessageId) => setSaveNoteState({ open: true, rootMessageId })}
            onOpenVyPackager={(rootMessageId) => setVyPackagerState({ open: true, rootMessageId })}
            onThreadRepliesChange={handleThreadRepliesChange}
            onEditMessage={(messageId, body) => editMessage.mutate({ messageId, body })}
            onDeleteMessage={(messageId) => deleteMessage.mutate({ messageId })}
            onApprovalDecided={(outcome, title) =>
              setLiveAnnouncement(
                outcome === 'approved'
                  ? t('live.approvalApproved', { title })
                  : t('live.approvalRejected', { title }),
              )
            }
            onReplySent={() => setLiveAnnouncement(t('live.messageSent'))}
          />
        ) : null}
        </div>
      </div>

      <CreateChannelDialog
        open={createChannelOpen}
        onOpenChange={setCreateChannelOpen}
        existingChannels={channels}
        objectType={search.objectType}
        objectId={search.objectId}
        onCreated={(created) => handleSelectChannel(created.id)}
      />

      <StartDmDialog
        open={startDmOpen}
        onOpenChange={setStartDmOpen}
        members={members}
        currentUserId={currentUserId}
        onOpened={(channel) => handleSelectChannel(channel.id)}
      />

      {activeChannel && (role === 'owner' || role === 'admin') && activeChannel.kind !== 'dm' ? (
        <MessengerWebhooksPanel
          open={webhooksOpen}
          onOpenChange={setWebhooksOpen}
          channel={activeChannel}
        />
      ) : null}

      {activeChannel && projectsEnabled ? (
        <TaskFromMessengerMessageDialog
          open={taskDialogMessage !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setTaskDialogMessage(null);
          }}
          slug={slug}
          channel={activeChannel}
          message={taskDialogMessage}
        />
      ) : null}

      {activeChannel && notesEnabled ? (
        <SaveMessengerThreadNoteDialog
          open={saveNoteState.open}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setSaveNoteState({ open: false });
          }}
          slug={slug}
          channel={activeChannel}
          rootMessageId={saveNoteState.rootMessageId}
          projectsEnabled={projectsEnabled}
        />
      ) : null}

      {activeChannel && projectsEnabled ? (
        <MessengerVyThreadPackagerDialog
          open={vyPackagerState.open}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setVyPackagerState({ open: false });
          }}
          slug={slug}
          channel={activeChannel}
          rootMessageId={vyPackagerState.rootMessageId}
          projectsEnabled={projectsEnabled}
          notesEnabled={notesEnabled}
        />
      ) : null}
    </div>
  );
}
