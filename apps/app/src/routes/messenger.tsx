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
import { MoreHorizontalIcon } from '../components/sign/sign-icons.tsx';
import { DESKTOP_SUB_SIDEBAR_LG_WIDTH_CLASS } from '../lib/sidebar-rail.ts';
import { CreateChannelDialog } from '../components/messenger/create-channel-dialog.tsx';
import { MessengerComposer } from '../components/messenger/message-composer.tsx';
import { MessengerMessageItem } from '../components/messenger/message-item.tsx';
import { MessengerWebhooksPanel } from '../components/messenger/messenger-webhooks-panel.tsx';
import { MessengerVyThreadPackagerDialog } from '../components/messenger/messenger-vy-thread-packager-dialog.tsx';
import { SaveMessengerThreadNoteDialog } from '../components/messenger/save-thread-note-dialog.tsx';
import { StartDmDialog, type MessengerOrgMember } from '../components/messenger/start-dm-dialog.tsx';
import { TaskFromMessengerMessageDialog } from '../components/messenger/task-from-message-dialog.tsx';
import { MessengerThreadPanel } from '../components/messenger/thread-panel.tsx';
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
  groupMessagesByDate,
  isOptimisticMessageId,
  objectRecordPath,
} from '../lib/messenger.ts';
import { mergeMentionCandidates } from '../lib/messenger-mentions.ts';
import { useOrgPermissions } from '../lib/permissions.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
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
  const tc = useTranslations('common');
  const f = useFormat();

  const live = useStreamLive();
  const meQuery = useQuery(orpc.me.get.queryOptions());
  const currentUserId = meQuery.data?.userId;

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

  const members: readonly MessengerOrgMember[] = useMemo(
    () => orgDetail.data?.members ?? [],
    [orgDetail.data?.members],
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
  const [activeThreadId, setActiveThreadId] = useState<string | null>(search.thread ?? null);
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

  // Reset per-org selection when switching org slugs.
  const prevSlugRef = useRef(slug);
  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      setSelectedChannelId(search.channel ?? null);
      setActiveThreadId(search.thread ?? null);
      setComposerPrefill(null);
      setMentionQueryText('');
      setDebouncedMentionQuery('');
      setTaskDialogMessage(null);
      setSaveNoteState({ open: false });
      setVyPackagerState({ open: false });
      setThreadReplies([]);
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
      setSelectedChannelId(search.channel);
      setActiveThreadId(search.thread ?? null);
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
    for (const member of members) {
      const label = member.displayName?.trim() || member.email;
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
    return map;
  }, [members, mentionCandidates?.humans]);

  // Query key uses the ['messenger', 'messageList'] prefix so SSE invalidation (apps/app/src/lib/stream.ts)
  // and Approval Card invalidation refresh every loaded page automatically.
  const messagesQueryKey = useMemo(
    () =>
      activeChannel
        ? ([['messenger', 'messageList'], { type: 'infinite', input: { channelId: activeChannel.id, limit: 50 } }] as const)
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
            limit: 50,
          })
        : { items: [], nextCursor: null, hasMore: false },
    getNextPageParam: (lastPage) =>
      lastPage.hasMore && lastPage.nextCursor ? lastPage.nextCursor : undefined,
    enabled: Boolean(activeChannel),
    refetchInterval: pollEvery(live, 15_000, SAFETY_POLL_MS),
  });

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

  // Auto-load older pages (bounded to 10 pages) when a root ?message=<id> target sits beyond the initial 50 messages.
  const autoFetchTargetRef = useRef<{ key: string; pages: number }>({ key: '', pages: 0 });
  useEffect(() => {
    if (!search.message || search.thread || !activeChannel) return;
    if (messagesQuery.isPending || messagesQuery.isFetchingNextPage || !messagesQuery.hasNextPage) return;
    if (messages.some((m) => m.id === search.message)) return;
    const fetchKey = `${activeChannel.id}:${search.message}`;
    if (autoFetchTargetRef.current.key !== fetchKey) {
      autoFetchTargetRef.current = { key: fetchKey, pages: 0 };
    }
    if (autoFetchTargetRef.current.pages >= 10) return;
    autoFetchTargetRef.current.pages += 1;
    void messagesQuery.fetchNextPage();
  }, [
    search.message,
    search.thread,
    activeChannel,
    messages,
    messagesQuery.isPending,
    messagesQuery.isFetchingNextPage,
    messagesQuery.hasNextPage,
    messagesQuery.fetchNextPage,
  ]);

  // Scroll deep-linked ?message=<id> (from unified Cmd+K search) into view once rendered.
  useEffect(() => {
    if (!search.message || typeof document === 'undefined' || !/^[a-zA-Z0-9_-]+$/.test(search.message)) return;
    const target = document.querySelector(`[data-testid="messenger-message-${search.message}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [search.message, activeChannel?.id, messages, threadReplies]);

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

  // Mark active channel read whenever it has unread messages (retries only when a newer message arrives).
  const readMark = useMutation(
    orpc.messenger.readMark.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: channelsQueryOptions.queryKey });
      },
    }),
  );
  const { mutate: markChannelRead, isPending: readMarkPending } = readMark;

  const lastMarkedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeChannel || activeChannel.unreadCount <= 0) return;
    const latestReal = messages.find((m) => !isOptimisticMessageId(m.id));
    const markKey = `${activeChannel.id}:${latestReal?.id ?? activeChannel.lastMessageAt}`;
    if (lastMarkedRef.current === markKey || readMarkPending) return;
    lastMarkedRef.current = markKey;
    markChannelRead({
      channelId: activeChannel.id,
      ...(latestReal ? { lastReadMessageId: latestReal.id } : {}),
    });
  }, [activeChannel, messages, markChannelRead, readMarkPending]);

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
        }
        await queryClient.invalidateQueries({ queryKey: channelsQueryOptions.queryKey });
      },
    }),
  );

  const invalidateActiveMessages = async () => {
    if (activeChannel) {
      await queryClient.invalidateQueries({ queryKey: messagesQueryKey });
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

  const handleOpenThread = (message: MessengerMessageView) => {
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

  const handleCloseThread = () => {
    setActiveThreadId(null);
    setMobilePane('chat');
    prevSearchThreadRef.current = undefined;
    void navigate({
      to: '/$slug/messenger',
      params: { slug },
      search: activeChannel ? { channel: activeChannel.id } : {},
      replace: true,
    });
  };

  const canParticipate = permissionsLoaded && role !== 'viewer';
  const isOrgAdmin = role === 'owner' || role === 'admin';
  const canCreateChannel = canParticipate;
  const canCreateTask = canParticipate && projectsEnabled;
  const canSaveNote = canParticipate && notesEnabled;
  const canPackageThread = canParticipate && projectsEnabled;
  const canManageWebhooks = Boolean((role === 'owner' || role === 'admin') && activeChannel && activeChannel.kind !== 'dm');
  const hasChannelMenuActions = canPackageThread || canSaveNote || canManageWebhooks;
  const canSend = canParticipate && activeChannel !== null && activeChannel.archivedAt === null;
  const hasObjectFilter = Boolean(search.objectType && search.objectId);
  const effectiveMobilePane: MobilePane =
    mobilePane === 'thread' && !(activeChannel && activeThreadParent) ? 'chat' : mobilePane;

  return (
    <div
      className="flex h-[calc(100dvh-var(--shell-topbar-h))] min-h-0 flex-col overflow-hidden bg-background"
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
          className={cn(
            'min-h-0 w-full shrink-0 lg:block',
            DESKTOP_SUB_SIDEBAR_LG_WIDTH_CLASS,
            effectiveMobilePane === 'channels' ? 'block' : 'hidden',
          )}
        >
          <MessengerChannelSidebar
            channels={channels}
            selectedChannelId={activeChannel?.id ?? null}
            onSelectChannel={handleSelectChannel}
            onOpenCreateChannel={() => setCreateChannelOpen(true)}
            onOpenStartDm={() => setStartDmOpen(true)}
            canCreateChannel={canCreateChannel}
            isPending={channelsQuery.isPending}
          />
        </div>

        <section
          aria-label={activeChannel ? activeChannel.name : t('title')}
          className={cn(
            'min-h-0 min-w-0 flex-1 flex-col',
            effectiveMobilePane === 'chat' ? 'flex' : 'hidden lg:flex',
          )}
          data-testid="messenger-chat-pane"
        >
          {activeChannel ? (
            <>
              <header className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5 lg:h-12 lg:px-4 lg:py-0">
                <div className="flex min-w-0 items-center gap-2">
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

                <div className="flex shrink-0 items-center gap-1.5">
                  <Badge
                    variant={live ? 'secondary' : 'outline'}
                    className="shrink-0 text-xs"
                    data-testid="messenger-live-indicator"
                  >
                    {live ? t('liveConnected') : t('livePolling')}
                  </Badge>
                  {hasChannelMenuActions ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t('channel.moreActions')}
                            className="min-h-11 min-w-11 motion-reduce:transition-none md:min-h-8 md:min-w-8"
                            data-testid="messenger-channel-actions-menu-trigger"
                          />
                        }
                      >
                        <MoreHorizontalIcon className="size-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-60">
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
                  ) : null}
                </div>
              </header>

              <div
                className="app-shell-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3 lg:px-4"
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
                ) : messagesQuery.error ? (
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
                ) : groupedMessages.length === 0 ? (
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
                      <div key={group.dateKey} className="space-y-1">
                        <div className="flex items-center gap-3 py-1">
                          <div className="h-px flex-1 bg-border/60" />
                          <span className="text-xs font-medium text-muted-foreground">
                            {f.date(`${group.dateKey}T00:00:00`)}
                          </span>
                          <div className="h-px flex-1 bg-border/60" />
                        </div>
                        {group.messages.map((msg) => (
                          <MessengerMessageItem
                            key={msg.id}
                            slug={slug}
                            message={msg}
                            gmName={gmName}
                            currentUserId={currentUserId}
                            memberNames={memberNames}
                            coworkers={mentionCandidates?.coworkers}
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
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <MessengerComposer
                key={activeChannel.id}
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
                onSend={(body, mentions) => {
                  setComposerPrefill(null);
                  return sendMessage.mutateAsync({
                    channelId: activeChannel.id,
                    body,
                    ...(mentions && mentions.length > 0 ? { mentions } : {}),
                    clientIdempotencyKey:
                      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                        ? crypto.randomUUID()
                        : `msg-${Date.now()}`,
                  });
                }}
              />
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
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

        {activeChannel && activeThreadParent ? (
          <div
            className={cn(
              'min-h-0 w-full shrink-0 lg:block lg:w-80 xl:w-96',
              effectiveMobilePane === 'thread' ? 'block' : 'hidden',
            )}
          >
            <MessengerThreadPanel
              slug={slug}
              channelId={activeChannel.id}
              channelName={activeChannel.name}
              parentMessage={activeThreadParent}
              gmName={gmName}
              currentUserId={currentUserId}
              memberNames={memberNames}
              mentionCandidates={mentionCandidates}
              onMentionQueryChange={setMentionQueryText}
              canApprove={canApproveFinance}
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
              aiStatus={aiAvailability.status}
              live={live}
              onClose={handleCloseThread}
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
          </div>
        ) : null}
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
