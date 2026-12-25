// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated multi-meeting Highlight Reels page (/$slug/meetings/reel, #12393): compiles highlights
// across a Customer, Deal, Project, selected meetings, or all accessible meetings via meetings.highlight.listReel
// and plays them sequentially. Works 100% with AI off; viewers are refused cleanly before firing the sensitive RPC.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo } from 'react';
import { useLocale } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { MeetingHighlightReelPlayer } from '../components/meeting-highlight-reel-player.tsx';
import { Empty, ListSkeleton, LoadError, PageHeader } from '../components/ui.tsx';
import { orpc } from '../lib/api.ts';
import { resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import {
  getMeetingReelCopy,
  parseMeetingReelSearch,
  parseReelMeetingIds,
  reelSearchToRpcInput,
  resolveReelLocale,
  type MeetingReelSearch,
} from '../lib/meeting-reel.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// Sensitive audited query: always refetch on mount so live redactions and added/removed highlights
// appear immediately when returning from a meeting detail page, while avoiding redundant audit rows on tab focus.
// gcTime 0: transcript lines never outlive the page in the query cache.
const REEL_QUERY_POLICY = {
  staleTime: 0,
  gcTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

export function MeetingReelPage() {
  const locale = resolveReelLocale(useLocale());
  const copy = getMeetingReelCopy(locale);
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown> | undefined;

  const slug = resolveLinkedMeetingsSlug(params?.slug);
  const search = useMemo<MeetingReelSearch>(() => parseMeetingReelSearch(rawSearch), [rawSearch]);
  const rpcInput = useMemo(() => reelSearchToRpcInput(search), [search]);

  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: slug !== null });
  const isViewer = orgQuery.data?.role === 'viewer';
  const allowed = slug !== null && orgQuery.data !== undefined && !isViewer;

  const reelQuery = useQuery({
    ...orpc.meetings.highlight.listReel.queryOptions({ input: rpcInput }),
    ...REEL_QUERY_POLICY,
    enabled: allowed,
  });

  // A failed refetch can mean revoked access or a redaction: drop the lines read before it, not only hide them.
  const queryClient = useQueryClient();
  const reelFailed = reelQuery.error !== null;
  useEffect(() => {
    if (!reelFailed) return;
    const { queryKey } = orpc.meetings.highlight.listReel.queryOptions({ input: rpcInput });
    queryClient.getQueryCache().find({ queryKey, exact: true })?.setState({ data: undefined });
  }, [reelFailed, queryClient, rpcInput]);

  const updateSearch = useCallback(
    (patch: Partial<MeetingReelSearch>) => {
      if (!slug) return;
      const next = parseMeetingReelSearch({ ...search, ...patch } as Record<string, unknown>);
      void navigate({
        to: '/$slug/meetings/reel',
        params: { slug },
        search: next,
        replace: true,
        resetScroll: false,
      });
    },
    [slug, search, navigate],
  );

  const handleMineToggle = useCallback(
    (mine: boolean) => {
      updateSearch({ mine: mine ? true : undefined, clip: undefined });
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

  const items = reelQuery.data?.items ?? [];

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

          {reelQuery.error ? (
            <LoadError error={reelQuery.error} refetch={() => void reelQuery.refetch()} isFetching={reelQuery.isFetching} />
          ) : reelQuery.isLoading || !reelQuery.isFetchedAfterMount ? (
            // Data cached before this mount stays hidden until the server confirms it.
            <ListSkeleton rows={4} />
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
