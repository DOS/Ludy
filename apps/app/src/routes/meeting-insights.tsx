// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated Team Meeting Intelligence & Coaching Trends route (/$slug/meetings/insights, #12574):
// resolves org.get first so viewer accounts render <Empty> and execute zero meeting RPCs.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import { useLocale } from 'use-intl';
import { buttonVariants } from '@ludy/ui/components/button';
import { MeetingTeamInsightsDashboard } from '../components/meeting-team-insights-dashboard.tsx';
import { Empty, ListSkeleton, LoadError, PageHeader } from '../components/ui.tsx';
import { orpc } from '../lib/api.ts';
import { resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import {
  getTeamInsightsCopy,
  parseMeetingInsightsSearch,
  resolveInsightsLocale,
  type MeetingInsightsSearch,
} from '../lib/meeting-team-insights.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export function MeetingInsightsPage() {
  const locale = resolveInsightsLocale(useLocale());
  const copy = getTeamInsightsCopy(locale);
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown> | undefined;

  const slug = resolveLinkedMeetingsSlug(params?.slug);
  const search = useMemo<MeetingInsightsSearch>(() => parseMeetingInsightsSearch(rawSearch), [rawSearch]);

  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: slug !== null });
  const isViewer = orgQuery.data?.role === 'viewer';

  const handleSearchChange = useCallback(
    (next: MeetingInsightsSearch) => {
      if (!slug) return;
      const cleaned = parseMeetingInsightsSearch({ ...next });
      void navigate({
        to: '/$slug/meetings/insights',
        params: { slug },
        search: cleaned,
        replace: true,
        resetScroll: false,
      });
    },
    [slug, navigate],
  );

  if (slug === null) return null;

  return (
    <div className="space-y-6" data-testid="meeting-insights-page">
      <PageHeader
        title={copy.pageTitle}
        subtitle={copy.pageSubtitle}
        actions={
          <Link
            to="/$slug/meetings"
            params={{ slug }}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: PHONE_TARGET,
            })}
            data-testid="insights-back-meetings"
          >
            {copy.backToMeetings}
          </Link>
        }
      />

      {orgQuery.error && !orgQuery.data ? (
        <LoadError
          error={orgQuery.error}
          refetch={() => void orgQuery.refetch()}
          isFetching={orgQuery.isFetching}
        />
      ) : orgQuery.isLoading || !orgQuery.data ? (
        <ListSkeleton rows={4} />
      ) : isViewer ? (
        <div data-testid="insights-page-viewer-denied">
          <Empty title={copy.viewerDeniedTitle} hint={copy.viewerDeniedDesc} />
        </div>
      ) : (
        <MeetingTeamInsightsDashboard
          key={slug}
          slug={slug}
          role={orgQuery.data.role}
          members={orgQuery.data.members}
          initialSearch={search}
          onSearchChange={handleSearchChange}
        />
      )}
    </div>
  );
}
