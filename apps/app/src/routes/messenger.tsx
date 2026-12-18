// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger Phase 2B Web UI (/$slug/messenger, #9639, Refs #9274):
// channels (public/private), 1:1 DMs, object-linked threads, 1-click inline Approval Cards,
// optimistic send + rollback, real-time SSE refresh, and @Vy inline composer (Vy-only, DESIGN.md 1.1).
import { useInfiniteQuery, useMutation, useQuery, type InfiniteData } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  COWORKER_ROSTER,
  type MessengerChannelView,
  type MessengerMessageListResult,
  type MessengerMessageView,
  type MessengerObjectType,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { MessengerChannelSidebar } from '../components/messenger/channel-sidebar.tsx';
import { CreateChannelDialog } from '../components/messenger/create-channel-dialog.tsx';
import { MessengerComposer } from '../components/messenger/message-composer.tsx';
import { MessengerMessageItem } from '../components/messenger/message-item.tsx';
import { StartDmDialog, type MessengerOrgMember } from '../components/messenger/start-dm-dialog.tsx';
import { MessengerThreadPanel } from '../components/messenger/thread-panel.tsx';
import { ErrorText, RowsSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  buildOptimisticMessage,
  groupMessagesByDate,
  isOptimisticMessageId,
  objectRecordPath,
} from '../lib/messenger.ts';
import { useOrgPermissions } from '../lib/permissions.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { toast } from '../lib/toast.ts';

export interface MessengerSearch {
  channel?: string | undefined;
  thread?: string | undefined;
  objectType?: MessengerObjectType | undefined;
  objectId?: string | undefined;
}

type MobilePane = 'channels' | 'chat' | 'thread';

export function MessengerPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search = useSearch({ strict: false }) as MessengerSearch;
  const navigate = useNavigate();
  const t = useTranslations('messenger');
  const f = useFormat();
  const gmName = COWORKER_ROSTER.gm;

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

  const members: readonly MessengerOrgMember[] = useMemo(
    () => orgDetail.data?.members ?? [],
    [orgDetail.data?.members],
  );

  const memberNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      map.set(member.userId, member.displayName?.trim() || member.email);
    }
    return map;
  }, [members]);

  const channelsQueryOptions = orpc.messenger.channelList.queryOptions({
    input: {
      ...(search.objectType && search.objectId
        ? { objectType: search.objectType, objectId: search.objectId }
        : {}),
      limit: 100,
    },
  });

  const channelsQuery = useQuery({
    ...channelsQueryOptions,
    refetchInterval: pollEvery(live, 20_000, SAFETY_POLL_MS),
  });

  const channels = useMemo(() => channelsQuery.data ?? [], [channelsQuery.data]);

  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(search.channel ?? null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(search.thread ?? null);
  const [searchQuery, setSearchQuery] = useState('');
  const [createChannelOpen, setCreateChannelOpen] = useState(false);
  const [startDmOpen, setStartDmOpen] = useState(false);
  const [mobilePane, setMobilePane] = useState<MobilePane>(search.channel ? 'chat' : 'channels');
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  // Reset per-org selection when switching org slugs.
  const prevSlugRef = useRef(slug);
  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      setSelectedChannelId(search.channel ?? null);
      setActiveThreadId(search.thread ?? null);
      setSearchQuery('');
      setMobilePane(search.channel ? 'chat' : 'channels');
      setLiveAnnouncement('');
    }
  }, [slug, search.channel, search.thread]);

  // Keep channel/thread selection in sync ONLY when the URL search params themselves change
  // (never fighting local selection or stale/missing ?channel= UUIDs).
  const prevSearchChannelRef = useRef(search.channel);
  useEffect(() => {
    if (search.channel === prevSearchChannelRef.current) return;
    prevSearchChannelRef.current = search.channel;
    if (search.channel && (channels.length === 0 || channels.some((c) => c.id === search.channel))) {
      setSelectedChannelId(search.channel);
      setMobilePane('chat');
    }
  }, [search.channel, channels]);

  const prevSearchThreadRef = useRef(search.thread);
  useEffect(() => {
    if (search.thread === prevSearchThreadRef.current) return;
    prevSearchThreadRef.current = search.thread;
    setActiveThreadId(search.thread ?? null);
    if (search.thread) setMobilePane('thread');
  }, [search.thread]);

  // Auto-select default #general (or first available) channel when none is chosen yet.
  useEffect(() => {
    if (channels.length === 0) return;
    if (selectedChannelId && channels.some((c) => c.id === selectedChannelId)) return;
    const preferred =
      (search.channel ? channels.find((c) => c.id === search.channel) : undefined) ??
      channels.find((c) => c.isDefault) ??
      channels[0];
    if (preferred) {
      setSelectedChannelId(preferred.id);
    }
  }, [channels, selectedChannelId, search.channel]);

  const activeChannel: MessengerChannelView | null = useMemo(
    () => channels.find((c) => c.id === selectedChannelId) ?? null,
    [channels, selectedChannelId],
  );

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

  const activeThreadParent: MessengerMessageView | null = useMemo(
    () => (activeThreadId ? messages.find((m) => m.id === activeThreadId) ?? null : null),
    [messages, activeThreadId],
  );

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
        const optimistic = buildOptimisticMessage({
          tempId: `optimistic-${Date.now()}`,
          channelId: variables.channelId,
          body: variables.body,
          authorUserId: currentUserId ?? null,
          objectType: variables.objectType,
          objectId: variables.objectId,
        });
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
        const dispatch = result.vyDispatch.status;
        if (dispatch === 'queued') {
          toast(t('composer.vyDispatchQueued', { name: gmName }), 'success');
        } else if (dispatch === 'replied') {
          setLiveAnnouncement(t('composer.vyDispatchReplied', { name: gmName }));
        } else if (dispatch === 'disabled') {
          toast(t('composer.vyDispatchDisabled', { name: gmName }));
        } else if (dispatch === 'budget_exhausted') {
          toast(t('composer.vyDispatchBudget', { name: gmName }));
        } else if (dispatch === 'kill_switched') {
          toast(t('composer.vyDispatchKillSwitched'));
        } else if (dispatch === 'not_allowed') {
          toast(t('composer.vyDispatchNotAllowed', { name: gmName }), 'error');
        } else if (dispatch === 'failed') {
          toast(t('composer.vyDispatchFailed', { name: gmName }), 'error');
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
      await queryClient.invalidateQueries({
        queryKey: orpc.messenger.messageList.queryOptions({
          input: { channelId: activeChannel.id, parentMessageId: activeThreadId, limit: 100 },
        }).queryKey,
      });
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
  const canCreateChannel = canParticipate;
  const canSend = canParticipate && activeChannel !== null && activeChannel.archivedAt === null;
  const effectiveMobilePane: MobilePane =
    mobilePane === 'thread' && !(activeChannel && activeThreadParent) ? 'chat' : mobilePane;

  return (
    <div
      className="flex h-[calc(100dvh-3.5rem)] min-h-0 flex-col overflow-hidden bg-background"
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
            'min-h-0 w-full shrink-0 lg:block lg:w-72',
            effectiveMobilePane === 'channels' ? 'block' : 'hidden',
          )}
        >
          <MessengerChannelSidebar
            channels={channels}
            selectedChannelId={activeChannel?.id ?? null}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            onSelectChannel={handleSelectChannel}
            onOpenCreateChannel={() => setCreateChannelOpen(true)}
            onOpenStartDm={() => setStartDmOpen(true)}
            canCreateChannel={canCreateChannel}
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
              <header className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2.5 lg:px-4">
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
                      <h2 className="truncate text-base font-semibold text-foreground">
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
                          className="inline-flex min-h-11 items-center gap-1 rounded-md border border-border/70 px-2 text-xs text-link hover:bg-muted/50 md:min-h-7"
                        >
                          <span>{t(`objectTypes.${activeChannel.objectType}`)}</span>
                        </Link>
                      ) : null}
                    </div>
                    {activeChannel.description ? (
                      <p className="truncate text-xs text-muted-foreground">
                        {activeChannel.description}
                      </p>
                    ) : null}
                  </div>
                </div>

                <Badge
                  variant={live ? 'secondary' : 'outline'}
                  className="shrink-0 text-xs"
                  data-testid="messenger-live-indicator"
                >
                  {live ? t('liveConnected') : t('livePolling')}
                </Badge>
              </header>

              <div
                className="min-h-0 flex-1 overflow-y-auto px-3 py-3 lg:px-4"
                data-testid="messenger-timeline"
              >
                {messagesQuery.isPending ? (
                  <RowsSkeleton />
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
                            canApprove={canApproveFinance}
                            canReact={canSend}
                            canModify={canSend}
                            onToggleReaction={(messageId, emoji) =>
                              toggleReaction.mutate({ messageId, emoji })
                            }
                            onOpenThread={handleOpenThread}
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
                          />
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <MessengerComposer
                channelName={activeChannel.name}
                isDm={activeChannel.kind === 'dm'}
                gmName={gmName}
                canUseVy={canUseVy}
                permissionsLoaded={permissionsLoaded}
                aiStatus={aiAvailability.status}
                disabled={!canSend}
                sending={sendMessage.isPending}
                onSend={(body) =>
                  sendMessage.mutateAsync({
                    channelId: activeChannel.id,
                    body,
                    clientIdempotencyKey:
                      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
                        ? crypto.randomUUID()
                        : `msg-${Date.now()}`,
                  })
                }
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
                {t('channel.emptyTitle')}
              </h2>
              <p className="max-w-sm text-sm text-muted-foreground">
                {t('channel.emptyBody', { name: gmName })}
              </p>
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
              canApprove={canApproveFinance}
              canSend={canSend}
              canUseVy={canUseVy}
              permissionsLoaded={permissionsLoaded}
              aiStatus={aiAvailability.status}
              live={live}
              onClose={handleCloseThread}
              onToggleReaction={(messageId, emoji) =>
                toggleReaction.mutate({ messageId, emoji })
              }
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
    </div>
  );
}
