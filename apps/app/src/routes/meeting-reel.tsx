// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated Highlight Clips Library & multi-meeting Highlight Reels page (/$slug/meetings/reel, #12393, #12969):
// supports calm library browsing/filtering by Customer/Deal/Project, 5+1 marker kind, date range, and Vietnamese keyword
// plus sequential playback in Player mode. Works 100% with AI off; viewers are refused cleanly before firing sensitive RPCs.
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import { HIGHLIGHT_REEL_LIMIT_MAX, type Notes } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { MeetingHighlightLibrary } from '../components/meeting-highlight-library.tsx';
import { MeetingHighlightReelPlayer } from '../components/meeting-highlight-reel-player.tsx';
import { Empty, ListSkeleton, LoadError, PageHeader } from '../components/ui.tsx';
import { orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { useCrmAppEnabled, useProjectsAppEnabled } from '../lib/cross-app-modules.ts';
import { resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import {
  PRIVATE_NOTES_CONCURRENCY,
  PRIVATE_NOTES_FETCH_MAX,
  buildHighlightLibraryClips,
  fetchScopedPrivateNotes,
  getHighlightLibraryCopy,
  mergeHighlightEntityOptions,
  selectRecorderOwnedMeetingIdsForPrivateNotes,
  type HighlightLibraryScopeKind,
} from '../lib/meeting-highlight-library.ts';
import {
  getMeetingReelCopy,
  parseMeetingReelSearch,
  parseReelMeetingIds,
  reelSearchToRpcInput,
  resolveMeetingReelView,
  resolveReelLocale,
  type MeetingReelSearch,
  type MeetingReelView,
} from '../lib/meeting-reel.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// Sensitive audited query: always refetch on mount so live redactions and added/removed highlights
// appear immediately when returning from a meeting detail page, while avoiding redundant audit rows on tab focus.
// gcTime 0: transcript lines and private notes never outlive the page in the query cache.
const REEL_QUERY_POLICY = {
  staleTime: 0,
  gcTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

const LAZY_ENTITY_QUERY_POLICY = {
  staleTime: 0,
  gcTime: 0,
  refetchOnWindowFocus: false,
  retry: false,
} as const;

async function invokeOrpcQuery<TData>(
  options: { readonly queryKey: readonly unknown[]; readonly queryFn?: unknown },
  queryClient: QueryClient,
  signal: AbortSignal,
): Promise<TData> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  if (typeof options.queryFn !== 'function') {
    throw new Error('Query function unavailable');
  }
  const fn = options.queryFn as (ctx: {
    readonly queryKey: readonly unknown[];
    readonly signal: AbortSignal;
    readonly meta: Record<string, unknown> | undefined;
    readonly client: QueryClient;
  }) => Promise<TData>;
  return await fn({
    queryKey: options.queryKey,
    signal,
    meta: undefined,
    client: queryClient,
  });
}

export function MeetingReelPage() {
  const locale = resolveReelLocale(useLocale());
  const copy = getMeetingReelCopy(locale);
  const libCopy = getHighlightLibraryCopy(locale);
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown> | undefined;

  const slug = resolveLinkedMeetingsSlug(params?.slug);
  const search = useMemo<MeetingReelSearch>(() => parseMeetingReelSearch(rawSearch), [rawSearch]);
  const activeView = useMemo<MeetingReelView>(() => resolveMeetingReelView(search), [search]);
  // Request the full bounded server slice (50) in both Library and Player modes so library filtering
  // sees the broadest server window and clips 31-50 opened from the library play cleanly in Player mode.
  const rpcInput = useMemo(
    () => reelSearchToRpcInput(search, HIGHLIGHT_REEL_LIMIT_MAX),
    [search],
  );

  const [scopeKind, setScopeKind] = useState<HighlightLibraryScopeKind>(() => search.targetKind ?? 'all');
  const latestSearchRef = useRef<MeetingReelSearch>(search);
  latestSearchRef.current = search;
  const searchTargetKindRef = useRef(search.targetKind);
  searchTargetKindRef.current = search.targetKind;
  const [includePrivateMarkers, setIncludePrivateMarkers] = useState<boolean>(false);
  const [privateNotesByMeeting, setPrivateNotesByMeeting] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [privateMarkersLoading, setPrivateMarkersLoading] = useState<boolean>(false);
  const [privateNotesError, setPrivateNotesError] = useState<unknown>(null);
  const [privateNotesRetryNonce, setPrivateNotesRetryNonce] = useState<number>(0);

  // Sync local scope selector whenever URL targetKind changes.
  useEffect(() => {
    if (search.targetKind) {
      setScopeKind(search.targetKind);
    }
  }, [search.targetKind]);

  // Clear private notes state and org-scoped filter state whenever the active org slug changes.
  useEffect(() => {
    setPrivateNotesByMeeting(new Map());
    setPrivateMarkersLoading(false);
    setPrivateNotesError(null);
    setIncludePrivateMarkers(false);
    setScopeKind(searchTargetKindRef.current ?? 'all');
  }, [slug]);

  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: slug !== null });
  const isViewer = orgQuery.data?.role === 'viewer';
  const allowed = slug !== null && orgQuery.data !== undefined && !isViewer;

  const crmEnabled = useCrmAppEnabled(allowed);
  const projectsEnabled = useProjectsAppEnabled(allowed);

  const reelQuery = useQuery({
    ...orpc.meetings.highlight.listReel.queryOptions({ input: rpcInput }),
    ...REEL_QUERY_POLICY,
    enabled: allowed,
  });

  const meetingsQuery = useQuery({
    ...orpc.meetings.list.queryOptions({ input: { limit: 200 } }),
    ...REEL_QUERY_POLICY,
    enabled: allowed && activeView === 'library',
  });

  const hasTargetScope = Boolean(search.targetKind && search.targetId);
  const scopedMeetingsInput = useMemo(() => {
    if (!search.targetKind || !search.targetId) return { limit: 200 };
    if (search.targetKind === 'party') return { limit: 200, partyId: search.targetId };
    if (search.targetKind === 'deal') return { limit: 200, dealId: search.targetId };
    return { limit: 200, projectId: search.targetId };
  }, [search.targetKind, search.targetId]);

  const scopedMeetingsQuery = useQuery({
    ...orpc.meetings.list.queryOptions({ input: scopedMeetingsInput }),
    ...REEL_QUERY_POLICY,
    enabled: allowed && activeView === 'library' && hasTargetScope,
  });

  const meQuery = useQuery({
    ...orpc.me.get.queryOptions(),
    enabled: allowed && activeView === 'library' && includePrivateMarkers,
    retry: false,
  });

  // Lazy entity options (only fetched for non-viewers in library mode when that scope is selected).
  const contactsQuery = useQuery({
    ...orpc.crm.contacts.list.queryOptions({ input: { limit: 50 } }),
    ...LAZY_ENTITY_QUERY_POLICY,
    enabled: allowed && activeView === 'library' && crmEnabled && scopeKind === 'party',
  });

  const dealsQuery = useQuery({
    ...orpc.crm.deals.list.queryOptions({ input: { limit: 50 } }),
    ...LAZY_ENTITY_QUERY_POLICY,
    enabled: allowed && activeView === 'library' && crmEnabled && scopeKind === 'deal',
  });

  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { limit: 50 } }),
    ...LAZY_ENTITY_QUERY_POLICY,
    enabled: allowed && activeView === 'library' && projectsEnabled && scopeKind === 'project',
  });

  // A failed refetch can mean revoked access or a redaction: drop the lines read before it, not only hide them.
  const queryClient = useQueryClient();
  const reelFailed = reelQuery.error !== null;
  useEffect(() => {
    if (!reelFailed) return;
    const { queryKey } = orpc.meetings.highlight.listReel.queryOptions({ input: rpcInput });
    queryClient.getQueryCache().find({ queryKey, exact: true })?.setState({ data: undefined });
  }, [reelFailed, queryClient, rpcInput]);

  const baseMeetings = useMemo(
    () => (Array.isArray(meetingsQuery.data) ? meetingsQuery.data : []),
    [meetingsQuery.data],
  );
  const scopedMeetings = useMemo(
    () => (hasTargetScope && Array.isArray(scopedMeetingsQuery.data) ? scopedMeetingsQuery.data : []),
    [hasTargetScope, scopedMeetingsQuery.data],
  );
  const meetings = useMemo(() => {
    if (scopedMeetings.length === 0) return baseMeetings;
    const seen = new Set<string>();
    const merged = [];
    for (const m of scopedMeetings) {
      seen.add(m.id);
      merged.push(m);
    }
    for (const m of baseMeetings) {
      if (!seen.has(m.id)) merged.push(m);
    }
    return merged;
  }, [baseMeetings, scopedMeetings]);
  const serverScopedMeetingIds = useMemo(
    () =>
      hasTargetScope && scopedMeetings.length > 0
        ? new Set(scopedMeetings.map((m) => m.id.trim().toLowerCase()))
        : undefined,
    [hasTargetScope, scopedMeetings],
  );
  const currentUserId = meQuery.data?.userId ?? null;

  const parsedMeetingIds = useMemo(
    () => parseReelMeetingIds(search.meetingIds),
    [search.meetingIds],
  );

  const useServerScopedList = hasTargetScope && scopedMeetings.length > 0;
  const recorderMeetingIds = useMemo(
    () =>
      selectRecorderOwnedMeetingIdsForPrivateNotes(
        useServerScopedList ? scopedMeetings : meetings,
        currentUserId,
        PRIVATE_NOTES_FETCH_MAX,
        {
          targetKind: search.targetKind,
          targetId: search.targetId,
          meetingIds: parsedMeetingIds.length > 0 ? parsedMeetingIds : undefined,
          serverScoped: useServerScopedList,
        },
      ),
    [
      useServerScopedList,
      scopedMeetings,
      meetings,
      currentUserId,
      search.targetKind,
      search.targetId,
      parsedMeetingIds,
    ],
  );

  // Opt-in recorder-only private notes fetch: capped at 15 meetings, concurrency 3, AbortSignal, zero cache persistence.
  useEffect(() => {
    if (!allowed || !includePrivateMarkers || activeView !== 'library' || recorderMeetingIds.length === 0) {
      setPrivateMarkersLoading(false);
      setPrivateNotesError(null);
      if (!includePrivateMarkers) {
        setPrivateNotesByMeeting(new Map());
      }
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const startedOrg = getCurrentOrg();
    if (slug !== null && startedOrg !== null && startedOrg !== slug) {
      setPrivateMarkersLoading(false);
      return;
    }
    setPrivateMarkersLoading(true);
    setPrivateNotesError(null);

    let failedCount = 0;
    let firstFailure: unknown = null;

    void fetchScopedPrivateNotes(
      recorderMeetingIds,
      async (meetingId, abortSignal) =>
        await invokeOrpcQuery<Notes>(
          orpc.meetings.results.notesGet.queryOptions({ input: { meetingId } }),
          queryClient,
          abortSignal,
        ),
      {
        concurrency: PRIVATE_NOTES_CONCURRENCY,
        signal,
        onFailure: (_meetingId, err) => {
          failedCount += 1;
          if (firstFailure === null) firstFailure = err;
        },
      },
    )
      .then((notesMap) => {
        if (signal.aborted) return;
        const currentOrg = getCurrentOrg();
        if (currentOrg !== startedOrg || (slug !== null && currentOrg !== null && currentOrg !== slug)) {
          return;
        }
        setPrivateNotesByMeeting(notesMap);
        if (failedCount > 0) {
          setPrivateNotesError(firstFailure ?? new Error('Failed to load private markers'));
        } else {
          setPrivateNotesError(null);
        }
        setPrivateMarkersLoading(false);
      })
      .catch((err) => {
        if (!signal.aborted) {
          setPrivateNotesError(err);
          setPrivateMarkersLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [
    allowed,
    includePrivateMarkers,
    activeView,
    recorderMeetingIds,
    queryClient,
    slug,
    privateNotesRetryNonce,
  ]);

  const updateSearch = useCallback(
    (patch: Partial<MeetingReelSearch>) => {
      if (!slug) return;
      const next = parseMeetingReelSearch({
        ...latestSearchRef.current,
        ...patch,
      } as Record<string, unknown>);
      latestSearchRef.current = next;
      void navigate({
        to: '/$slug/meetings/reel',
        params: { slug },
        search: next,
        replace: true,
        resetScroll: false,
      });
    },
    [slug, navigate],
  );

  const handleMineToggle = useCallback(
    (mine: boolean) => {
      updateSearch({ mine: mine ? true : undefined, clip: undefined });
    },
    [updateSearch],
  );

  const handleViewChange = useCallback(
    (nextView: MeetingReelView) => {
      if (nextView === activeView) return;
      if (nextView === 'library') {
        updateSearch({ view: 'library', clip: undefined });
      } else {
        updateSearch({ view: 'player' });
      }
    },
    [activeView, updateSearch],
  );

  const handlePlayHighlightClip = useCallback(
    (highlightId: string) => {
      updateSearch({ view: 'player', clip: highlightId });
    },
    [updateSearch],
  );

  const handleActiveClipChange = useCallback(
    (highlightId: string) => {
      if (search.clip === highlightId) return;
      updateSearch({ clip: highlightId });
    },
    [search.clip, updateSearch],
  );

  const handleRetryPrivateMarkers = useCallback(() => {
    if (meQuery.error) void meQuery.refetch();
    if (meetingsQuery.error) void meetingsQuery.refetch();
    if (hasTargetScope && scopedMeetingsQuery.error) void scopedMeetingsQuery.refetch();
    setPrivateNotesError(null);
    setPrivateNotesRetryNonce((n) => n + 1);
  }, [meQuery, meetingsQuery, hasTargetScope, scopedMeetingsQuery]);

  const handleRetryMeetingsLinks = useCallback(() => {
    if (meetingsQuery.error) void meetingsQuery.refetch();
    if (hasTargetScope && scopedMeetingsQuery.error) void scopedMeetingsQuery.refetch();
  }, [meetingsQuery, hasTargetScope, scopedMeetingsQuery]);

  const items = useMemo(() => reelQuery.data?.items ?? [], [reelQuery.data?.items]);

  const entityOptions = useMemo(
    () =>
      mergeHighlightEntityOptions({
        meetings,
        contacts: contactsQuery.data?.items,
        deals: dealsQuery.data?.items,
        projects: projectsQuery.data?.projects,
      }),
    [meetings, contactsQuery.data?.items, dealsQuery.data?.items, projectsQuery.data?.projects],
  );

  const libraryClips = useMemo(
    () =>
      buildHighlightLibraryClips({
        reelItems: items,
        meetings,
        privateNotesByMeeting: includePrivateMarkers ? privateNotesByMeeting : undefined,
        includePrivateMarkers,
        currentUserId,
      }),
    [items, meetings, includePrivateMarkers, privateNotesByMeeting, currentUserId],
  );

  if (slug === null) return null;

  const scopeBadgeLabel =
    search.targetKind === 'party'
      ? copy.scopeParty
      : search.targetKind === 'deal'
        ? copy.scopeDeal
        : search.targetKind === 'project'
          ? copy.scopeProject
          : search.meetingIds
            ? copy.scopeSelected(parseReelMeetingIds(search.meetingIds).length)
            : copy.scopeAll;

  return (
    <div className="space-y-6" data-testid="meeting-reel-page">
      <PageHeader
        title={copy.pageTitle}
        subtitle={copy.pageSubtitle}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" data-testid="reel-scope-badge">
              {scopeBadgeLabel}
            </Badge>
            <Link
              to="/$slug/meetings"
              params={{ slug }}
              className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
              data-testid="reel-back-meetings"
            >
              {copy.backToMeetings}
            </Link>
          </div>
        }
      />

      {orgQuery.isLoading ? (
        <ListSkeleton rows={3} />
      ) : orgQuery.error && !orgQuery.data ? (
        <LoadError error={orgQuery.error} refetch={() => void orgQuery.refetch()} isFetching={orgQuery.isFetching} />
      ) : isViewer ? (
        <Empty title={copy.viewerDeniedTitle} hint={copy.viewerDeniedDesc} />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              role="group"
              aria-label={libCopy.viewGroupLabel}
              className="flex flex-wrap items-center gap-2"
              data-testid="reel-view-toggle"
            >
              <Button
                type="button"
                size="sm"
                variant={activeView === 'library' ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={activeView === 'library'}
                onClick={() => handleViewChange('library')}
                data-testid="reel-view-library"
              >
                {libCopy.viewLibrary}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={activeView === 'player' ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={activeView === 'player'}
                onClick={() => handleViewChange('player')}
                data-testid="reel-view-player"
              >
                {libCopy.viewPlayer}
              </Button>
            </div>

            {activeView === 'player' && (
              <div
                role="group"
                aria-label={copy.filterGroupLabel}
                className="flex flex-wrap items-center gap-2"
                data-testid="reel-mine-filter"
              >
                <Button
                  type="button"
                  size="sm"
                  variant={search.mine !== true ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  aria-pressed={search.mine !== true}
                  onClick={() => handleMineToggle(false)}
                  data-testid="reel-filter-all"
                >
                  {copy.filterAll}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={search.mine === true ? 'default' : 'outline'}
                  className={PHONE_TARGET}
                  aria-pressed={search.mine === true}
                  onClick={() => handleMineToggle(true)}
                  data-testid="reel-filter-mine"
                >
                  {copy.filterMine}
                </Button>
              </div>
            )}
          </div>

          {reelQuery.error ? (
            <LoadError error={reelQuery.error} refetch={() => void reelQuery.refetch()} isFetching={reelQuery.isFetching} />
          ) : reelQuery.isLoading || !reelQuery.isFetchedAfterMount ? (
            // Data cached before this mount stays hidden until the server confirms it.
            <ListSkeleton rows={4} />
          ) : activeView === 'library' ? (
            <MeetingHighlightLibrary
              slug={slug}
              clips={libraryClips}
              search={search}
              entityOptions={entityOptions}
              scopeKind={scopeKind}
              onScopeKindChange={setScopeKind}
              onUpdateSearch={updateSearch}
              onPlayHighlightClip={handlePlayHighlightClip}
              includePrivateMarkers={includePrivateMarkers}
              onIncludePrivateMarkersChange={setIncludePrivateMarkers}
              privateMarkersLoading={privateMarkersLoading}
              privateMarkersError={
                includePrivateMarkers
                  ? (meQuery.error ??
                    (hasTargetScope ? scopedMeetingsQuery.error : null) ??
                    meetingsQuery.error ??
                    privateNotesError)
                  : null
              }
              onRetryPrivateMarkers={handleRetryPrivateMarkers}
              meetingsLinksError={
                meetingsQuery.error ?? (hasTargetScope ? scopedMeetingsQuery.error : null)
              }
              onRetryMeetingsLinks={handleRetryMeetingsLinks}
              truncated={reelQuery.data?.truncated === true}
              crmEnabled={crmEnabled}
              canWrite={!isViewer}
              serverScopedTargetMatchesHighlights={hasTargetScope}
              serverScopedMeetingIds={serverScopedMeetingIds}
            />
          ) : items.length === 0 ? (
            <Empty
              title={search.mine === true ? copy.emptyMineTitle : copy.emptyTitle}
              hint={search.mine === true ? copy.emptyMineDesc : copy.emptyDesc}
              action={
                search.mine === true ? (
                  <Button
                    type="button"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => handleMineToggle(false)}
                    data-testid="reel-empty-show-all"
                  >
                    {copy.showAllHighlights}
                  </Button>
                ) : (
                  <Link
                    to="/$slug/meetings"
                    params={{ slug }}
                    className={buttonVariants({ variant: 'outline', className: PHONE_TARGET })}
                  >
                    {copy.backToMeetings}
                  </Link>
                )
              }
            />
          ) : (
            <MeetingHighlightReelPlayer
              key={slug}
              slug={slug}
              items={items}
              truncated={reelQuery.data?.truncated}
              initialClipId={search.clip}
              search={search}
              onActiveClipChange={handleActiveClipChange}
            />
          )}
        </>
      )}
    </div>
  );
}
