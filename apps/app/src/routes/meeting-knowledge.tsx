// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated Cross-Meeting Knowledge Search Workbench route (/$slug/meetings/knowledge, #12524):
// resolves org role before mounting the bounded 4-RPC workbench so viewer accounts execute zero RPCs.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import { useLocale } from 'use-intl';
import { buttonVariants } from '@ludy/ui/components/button';
import { MeetingKnowledgeWorkbench } from '../components/meeting-knowledge-workbench.tsx';
import { Empty, ListSkeleton, LoadError, PageHeader } from '../components/ui.tsx';
import { orpc } from '../lib/api.ts';
import { resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import {
  getKnowledgeCopy,
  parseMeetingKnowledgeSearch,
  resolveKnowledgeLocale,
  type MeetingKnowledgeSearch,
} from '../lib/meeting-knowledge-search.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export function MeetingKnowledgePage() {
  const locale = resolveKnowledgeLocale(useLocale());
  const copy = getKnowledgeCopy(locale);
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown> | undefined;

  const slug = resolveLinkedMeetingsSlug(params?.slug);
  const search = useMemo<MeetingKnowledgeSearch>(() => parseMeetingKnowledgeSearch(rawSearch), [rawSearch]);

  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: slug !== null });
  const isViewer = orgQuery.data?.role === 'viewer';

  const handleSearchChange = useCallback(
    (next: MeetingKnowledgeSearch) => {
      if (!slug) return;
      const cleaned = parseMeetingKnowledgeSearch({ ...next });
      void navigate({
        to: '/$slug/meetings/knowledge',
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
    <div className="space-y-6" data-testid="meeting-knowledge-page">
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
            data-testid="knowledge-back-meetings"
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
        <ListSkeleton rows={3} />
      ) : isViewer ? (
        <div data-testid="knowledge-page-viewer-denied">
          <Empty title={copy.viewerDeniedTitle} hint={copy.viewerDeniedDesc} />
        </div>
      ) : (
        <MeetingKnowledgeWorkbench
          key={slug}
          slug={slug}
          role={orgQuery.data?.role}
          initialQuery={search.q}
          initialType={search.type}
          onSearchChange={handleSearchChange}
        />
      )}
    </div>
  );
}
