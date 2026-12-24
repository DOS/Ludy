// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Meeting Knowledge Search Workbench UI (#12524): submit-only bounded 4-RPC search across
// Decisions, Open Actions, Payment Promises, Highlights, and Transcript Quotes, with viewer blocking,
// strict gcTime: 0 / staleTime: 0 cache hygiene, error data clearing, direct jump links, capped
// Highlight Reel CTA (50), plain-text brief copy (AI off), and draft-excluded Vy synthesis.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale } from 'use-intl';
import { HIGHLIGHT_REEL_MEETING_IDS_MAX } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Empty, ErrorText, ListSkeleton, LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { dispatchOpenVyDrawer } from '../lib/home-vy.ts';
import { isImeComposing } from '../lib/ime.ts';
import { formatSafeDate } from '../lib/linked-meetings-utils.ts';
import { formatClipTimestamp } from '../lib/meeting-clips.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import {
  KNOWLEDGE_ACTIONS_LIMIT,
  KNOWLEDGE_DECISIONS_LIMIT,
  KNOWLEDGE_FILTER_TABS,
  KNOWLEDGE_HIGHLIGHTS_LIMIT,
  KNOWLEDGE_QUERY_MAX,
  KNOWLEDGE_QUOTES_LIMIT,
  buildKnowledgeHits,
  buildVySynthesisPrompt,
  cleanKnowledgeQuery,
  collectReelMeetingIds,
  filterKnowledgeHits,
  formatKnowledgePlainBrief,
  getKnowledgeCopy,
  isKnowledgeArtifactType,
  isValidKnowledgeQuery,
  resolveKnowledgeLocale,
  summarizeKnowledgeHits,
  type KnowledgeFilterTab,
  type KnowledgeHit,
  type KnowledgeSourceType,
  type MeetingKnowledgeSearch,
} from '../lib/meeting-knowledge-search.ts';
import { markMatches } from '../lib/search-fold.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// Sensitive audited cross-meeting reads: zero retention in cache, never auto-refetch on focus/reconnect.
const KNOWLEDGE_QUERY_POLICY = {
  staleTime: 0,
  gcTime: 0,
  refetchOnMount: 'always',
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

export interface MeetingKnowledgeWorkbenchProps {
  slug: string;
  role?: string | undefined;
  initialQuery?: string | undefined;
  initialType?: KnowledgeFilterTab | undefined;
  onSearchChange?: ((search: MeetingKnowledgeSearch) => void) | undefined;
}

function jumpLabelFor(hit: KnowledgeHit, copy: ReturnType<typeof getKnowledgeCopy>): string {
  if (hit.type === 'highlight') return copy.jumpClip;
  if (hit.type === 'quote') return copy.jumpQuote;
  return copy.jumpSummary;
}

function KnowledgeHitCard({
  slug,
  hit,
  query,
  copy,
  formatDate,
}: {
  slug: string;
  hit: KnowledgeHit;
  query: string;
  copy: ReturnType<typeof getKnowledgeCopy>;
  formatDate: (iso: string) => string;
}) {
  const heldDate = formatSafeDate(hit.heldAt, formatDate);
  const timeText = hit.timestampSeconds !== null ? formatClipTimestamp(hit.timestampSeconds) : null;
  const marked = markMatches(hit.text, query);

  return (
    <li
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 sm:flex-row sm:items-start sm:justify-between"
      data-testid="knowledge-hit-item"
      data-hit-type={hit.type}
      data-payment-promise={hit.isPaymentPromise ? 'true' : 'false'}
      data-draft={hit.isDraft ? 'true' : 'false'}
    >
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{copy.typeLabels[hit.type]}</Badge>
          {hit.isPaymentPromise && (
            <Badge variant="default" data-testid="knowledge-payment-promise-badge">
              {copy.paymentPromiseBadge}
            </Badge>
          )}
          {hit.overdue && <Badge variant="destructive">{copy.overdueBadge}</Badge>}
          {hit.isDraft && (
            <Badge variant="outline" data-testid="knowledge-draft-badge">
              {copy.draftBadge}
            </Badge>
          )}
        </div>

        <p className="whitespace-pre-wrap break-words text-sm text-foreground">
          {marked.map((part, idx) =>
            part.mark ? (
              <mark key={idx} className="rounded bg-warning/25 px-0.5 text-foreground">
                {part.text}
              </mark>
            ) : (
              <span key={idx}>{part.text}</span>
            ),
          )}
        </p>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {hit.meetingTitle !== '' && <span className="font-medium text-foreground">{hit.meetingTitle}</span>}
          {heldDate !== null && <span>{heldDate}</span>}
          {timeText !== null && <span className="font-mono">{timeText}</span>}
          {hit.speakerOrOwner !== '' && <span>{hit.speakerOrOwner}</span>}
          {hit.dueDate !== null && (
            <span>
              {copy.duePrefix} {hit.dueDate}
            </span>
          )}
          {hit.promiseDates.length > 0 && (
            <span data-testid="knowledge-promise-dates">
              {copy.promiseDatePrefix} {hit.promiseDates.join(', ')}
            </span>
          )}
        </div>
      </div>

      <Link
        to="/$slug/meetings/$id"
        params={{ slug, id: hit.meetingId }}
        search={hit.jumpSearch}
        className={buttonVariants({
          variant: 'outline',
          size: 'sm',
          className: `${PHONE_TARGET} shrink-0 self-start`,
        })}
        data-testid="knowledge-hit-jump"
      >
        {jumpLabelFor(hit, copy)}
      </Link>
    </li>
  );
}

export function MeetingKnowledgeWorkbench(props: MeetingKnowledgeWorkbenchProps) {
  return <MeetingKnowledgeWorkbenchInner key={props.slug} {...props} />;
}

function MeetingKnowledgeWorkbenchInner({
  slug,
  role,
  initialQuery,
  initialType,
  onSearchChange,
}: MeetingKnowledgeWorkbenchProps) {
  const locale = resolveKnowledgeLocale(useLocale());
  const copy = getKnowledgeCopy(locale);
  const format = useFormat();
  const queryClient = useQueryClient();
  const instanceId = useId();
  const inputId = `meeting-knowledge-input-${instanceId}`;
  const labelId = `meeting-knowledge-label-${instanceId}`;

  const isViewer = role === 'viewer';
  const normalizedInitialQuery = cleanKnowledgeQuery(initialQuery ?? '');
  const autoSubmitInitial = !isViewer && isValidKnowledgeQuery(normalizedInitialQuery) ? normalizedInitialQuery : null;
  const normalizedInitialFilter: KnowledgeFilterTab =
    initialType && isKnowledgeArtifactType(initialType) ? initialType : 'all';

  const [draftText, setDraftText] = useState(normalizedInitialQuery);
  const [submitted, setSubmitted] = useState<{ query: string; run: number } | null>(() =>
    autoSubmitInitial !== null ? { query: autoSubmitInitial, run: 1 } : null,
  );
  const [activeFilter, setActiveFilter] = useState<KnowledgeFilterTab>(normalizedInitialFilter);
  const [tooShort, setTooShort] = useState(false);
  const [vyNotice, setVyNotice] = useState<string | null>(null);
  const composingRef = useRef(false);
  const lastSyncedUrlRef = useRef<{ q: string; type: KnowledgeFilterTab }>({
    q: normalizedInitialQuery,
    type: normalizedInitialFilter,
  });

  const canQuery = !isViewer && submitted !== null;
  const activeQuery = submitted?.query ?? '';
  const scopeTag = useMemo(
    () => ({ orgSlug: slug, knowledgeQuery: activeQuery, knowledgeRun: submitted?.run ?? 0 }),
    [slug, activeQuery, submitted?.run],
  );

  const decisionsBase = orpc.meetings.decisions.list.queryOptions({
    input: { q: activeQuery || undefined, limit: KNOWLEDGE_DECISIONS_LIMIT, offset: 0 },
  });
  const actionsBase = orpc.meetings.actionItems.openList.queryOptions({
    input: { q: activeQuery || undefined, limit: KNOWLEDGE_ACTIONS_LIMIT, offset: 0 },
  });
  const highlightsBase = orpc.meetings.highlight.listReel.queryOptions({
    input: { mineOnly: false, limit: KNOWLEDGE_HIGHLIGHTS_LIMIT },
  });
  const quotesBase = orpc.meetings.search.queryOptions({
    input: { q: activeQuery || '--', limit: KNOWLEDGE_QUOTES_LIMIT, offset: 0 },
  });

  const decisionsKey = useMemo(() => [...decisionsBase.queryKey, scopeTag], [decisionsBase.queryKey, scopeTag]);
  const actionsKey = useMemo(() => [...actionsBase.queryKey, scopeTag], [actionsBase.queryKey, scopeTag]);
  const highlightsKey = useMemo(() => [...highlightsBase.queryKey, scopeTag], [highlightsBase.queryKey, scopeTag]);
  const quotesKey = useMemo(() => [...quotesBase.queryKey, scopeTag], [quotesBase.queryKey, scopeTag]);

  const decisionsQuery = useQuery({
    ...decisionsBase,
    queryKey: decisionsKey,
    ...KNOWLEDGE_QUERY_POLICY,
    enabled: canQuery,
  });
  const actionsQuery = useQuery({
    ...actionsBase,
    queryKey: actionsKey,
    ...KNOWLEDGE_QUERY_POLICY,
    enabled: canQuery,
  });
  const highlightsQuery = useQuery({
    ...highlightsBase,
    queryKey: highlightsKey,
    ...KNOWLEDGE_QUERY_POLICY,
    enabled: canQuery,
  });
  const quotesQuery = useQuery({
    ...quotesBase,
    queryKey: quotesKey,
    ...KNOWLEDGE_QUERY_POLICY,
    enabled: canQuery,
  });

  // Security hygiene: immediately purge cached data on any query error so stale hits can never linger in cache.
  const decisionsFailed = decisionsQuery.error !== null;
  const actionsFailed = actionsQuery.error !== null;
  const highlightsFailed = highlightsQuery.error !== null;
  const quotesFailed = quotesQuery.error !== null;

  useEffect(() => {
    if (decisionsFailed) {
      queryClient.getQueryCache().find({ queryKey: decisionsKey, exact: true })?.setState({ data: undefined });
    }
  }, [decisionsFailed, queryClient, decisionsKey]);

  useEffect(() => {
    if (actionsFailed) {
      queryClient.getQueryCache().find({ queryKey: actionsKey, exact: true })?.setState({ data: undefined });
    }
  }, [actionsFailed, queryClient, actionsKey]);

  useEffect(() => {
    if (highlightsFailed) {
      queryClient.getQueryCache().find({ queryKey: highlightsKey, exact: true })?.setState({ data: undefined });
    }
  }, [highlightsFailed, queryClient, highlightsKey]);

  useEffect(() => {
    if (quotesFailed) {
      queryClient.getQueryCache().find({ queryKey: quotesKey, exact: true })?.setState({ data: undefined });
    }
  }, [quotesFailed, queryClient, quotesKey]);

  const { state: copyState, run: runCopy, reset: resetCopy } = useCopyFeedback(copyInsightsText);

  // Reconcile state when same-org URL search params change (e.g. browser Back/Forward or in-app links).
  useEffect(() => {
    const prev = lastSyncedUrlRef.current;
    if (prev.q === normalizedInitialQuery && prev.type === normalizedInitialFilter) return;
    lastSyncedUrlRef.current = { q: normalizedInitialQuery, type: normalizedInitialFilter };
    setActiveFilter(normalizedInitialFilter);
    setDraftText(normalizedInitialQuery);
    setTooShort(false);
    setVyNotice(null);
    resetCopy();
    if (!isViewer && isValidKnowledgeQuery(normalizedInitialQuery)) {
      setSubmitted((current) =>
        current?.query === normalizedInitialQuery
          ? current
          : { query: normalizedInitialQuery, run: (current?.run ?? 0) + 1 },
      );
    } else {
      setSubmitted(null);
    }
  }, [normalizedInitialQuery, normalizedInitialFilter, isViewer, resetCopy]);

  const syncUrl = useCallback(
    (nextQuery: string | null, nextFilter: KnowledgeFilterTab) => {
      lastSyncedUrlRef.current = { q: nextQuery ?? '', type: nextFilter };
      if (!onSearchChange) return;
      onSearchChange({
        ...(nextQuery ? { q: nextQuery } : {}),
        ...(nextFilter !== 'all' ? { type: nextFilter } : {}),
      });
    },
    [onSearchChange],
  );

  const runSearch = useCallback(
    (rawQuery: string) => {
      const cleaned = cleanKnowledgeQuery(rawQuery);
      if (!isValidKnowledgeQuery(cleaned)) {
        setTooShort(true);
        return;
      }
      setTooShort(false);
      setVyNotice(null);
      resetCopy();
      setDraftText(cleaned);
      setSubmitted((prev) => ({ query: cleaned, run: (prev?.run ?? 0) + 1 }));
      syncUrl(cleaned, activeFilter);
    },
    [activeFilter, resetCopy, syncUrl],
  );

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (composingRef.current || isViewer) return;
    runSearch(draftText);
  };

  const handleClear = () => {
    setDraftText('');
    setSubmitted(null);
    setTooShort(false);
    setVyNotice(null);
    resetCopy();
    syncUrl(null, activeFilter);
  };

  const handleFilterChange = (next: KnowledgeFilterTab) => {
    setActiveFilter(next);
    setVyNotice(null);
    resetCopy();
    syncUrl(submitted?.query ?? null, next);
  };

  const handleRetryFailed = () => {
    if (decisionsQuery.error) void decisionsQuery.refetch();
    if (actionsQuery.error) void actionsQuery.refetch();
    if (highlightsQuery.error) void highlightsQuery.refetch();
    if (quotesQuery.error) void quotesQuery.refetch();
  };

  const allHits = useMemo(() => {
    if (!canQuery) return [];
    return buildKnowledgeHits(
      {
        decisions: decisionsQuery.error ? undefined : decisionsQuery.data?.rows,
        actions: actionsQuery.error ? undefined : actionsQuery.data?.rows,
        highlights: highlightsQuery.error ? undefined : highlightsQuery.data?.items,
        quotes: quotesQuery.error ? undefined : quotesQuery.data?.hits,
      },
      activeQuery,
    );
  }, [
    canQuery,
    activeQuery,
    decisionsQuery.error,
    decisionsQuery.data,
    actionsQuery.error,
    actionsQuery.data,
    highlightsQuery.error,
    highlightsQuery.data,
    quotesQuery.error,
    quotesQuery.data,
  ]);

  const counts = useMemo(() => summarizeKnowledgeHits(allHits), [allHits]);
  const visibleHits = useMemo(() => filterKnowledgeHits(allHits, activeFilter), [allHits, activeFilter]);
  const visibleCounts = useMemo(
    () => (activeFilter === 'all' ? counts : summarizeKnowledgeHits(visibleHits)),
    [activeFilter, counts, visibleHits],
  );
  const reelScope = useMemo(() => collectReelMeetingIds(visibleHits), [visibleHits]);
  const vyPayload = useMemo(
    () =>
      buildVySynthesisPrompt({
        query: activeQuery,
        hits: visibleHits,
        locale,
        formatDate: format.date,
      }),
    [activeQuery, visibleHits, locale, format.date],
  );

  const failedSources: KnowledgeSourceType[] = [];
  if (decisionsQuery.error) failedSources.push('decision');
  if (actionsQuery.error) failedSources.push('action');
  if (highlightsQuery.error) failedSources.push('highlight');
  if (quotesQuery.error) failedSources.push('quote');

  const truncatedSources: KnowledgeSourceType[] = [];
  if (!decisionsQuery.error && (decisionsQuery.data?.hasMore || decisionsQuery.data?.capped)) {
    truncatedSources.push('decision');
  }
  if (!actionsQuery.error && actionsQuery.data?.hasMore) {
    truncatedSources.push('action');
  }
  if (!highlightsQuery.error && highlightsQuery.data?.truncated) {
    truncatedSources.push('highlight');
  }
  if (!quotesQuery.error && (quotesQuery.data?.hasMore || quotesQuery.data?.capped)) {
    truncatedSources.push('quote');
  }
  const hasTruncatedSources = truncatedSources.length > 0;
  const isHighlightOnlyTruncated =
    truncatedSources.length === 1 && truncatedSources[0] === 'highlight';
  const truncatedSourceLabels = truncatedSources
    .map((source) =>
      source === 'highlight'
        ? copy.truncatedHighlightsNote(KNOWLEDGE_HIGHLIGHTS_LIMIT)
        : copy.sourceNames[source],
    )
    .join(', ');
  const truncatedBannerText = isHighlightOnlyTruncated
    ? copy.truncatedHighlightsOnlyBanner(KNOWLEDGE_HIGHLIGHTS_LIMIT)
    : copy.truncatedNoticeBanner(truncatedSourceLabels);

  const isFetchingAny =
    canQuery &&
    (decisionsQuery.isFetching ||
      actionsQuery.isFetching ||
      highlightsQuery.isFetching ||
      quotesQuery.isFetching);

  const isInitialLoading =
    canQuery &&
    (decisionsQuery.isLoading ||
      actionsQuery.isLoading ||
      highlightsQuery.isLoading ||
      quotesQuery.isLoading) &&
    allHits.length === 0 &&
    failedSources.length === 0;

  const allFailed = canQuery && failedSources.length === 4;
  const firstError =
    decisionsQuery.error ?? actionsQuery.error ?? highlightsQuery.error ?? quotesQuery.error;

  const handleCopyBrief = () => {
    const plain = formatKnowledgePlainBrief({
      query: activeQuery,
      hits: visibleHits,
      locale,
      formatDate: format.date,
    });
    if (plain === '') return;
    runCopy(plain);
  };

  const handleSynthesizeWithVy = () => {
    if (vyPayload.includedCount === 0 || vyPayload.prompt === '') {
      setVyNotice(copy.vyOnlyDraftsNote);
      return;
    }
    dispatchOpenVyDrawer({ prompt: vyPayload.prompt });
    const notes: string[] = [copy.vyOpenedStatus];
    if (vyPayload.excludedDraftCount > 0) {
      notes.push(copy.vyDraftExcludedNote(vyPayload.excludedDraftCount));
    }
    if (vyPayload.includedCount < vyPayload.publishedTotal) {
      notes.push(copy.vyTruncatedNote(vyPayload.includedCount, vyPayload.publishedTotal));
    }
    setVyNotice(notes.join(' '));
  };

  if (isViewer) {
    return (
      <div data-testid="knowledge-viewer-denied">
        <Empty title={copy.viewerDeniedTitle} hint={copy.viewerDeniedDesc} />
      </div>
    );
  }

  const filterCountFor = (tab: KnowledgeFilterTab): number => {
    if (tab === 'all') return counts.all;
    return counts[tab];
  };

  const copyStatus =
    copyState === 'copied'
      ? copy.copiedBriefStatus
      : copyState === 'failed'
        ? copy.copyBriefFailed
        : null;

  return (
    <section className="space-y-5" aria-labelledby={labelId} data-testid="meeting-knowledge-workbench">
      <form className="flex flex-wrap items-end gap-2" onSubmit={handleSubmit} role="search">
        <div className="min-w-0 flex-1 space-y-1 sm:max-w-xl">
          <Label id={labelId} htmlFor={inputId}>
            {copy.searchLabel}
          </Label>
          <Input
            id={inputId}
            type="search"
            maxLength={KNOWLEDGE_QUERY_MAX}
            placeholder={copy.searchPlaceholder}
            value={draftText}
            onChange={(e) => {
              setDraftText(e.target.value);
              setTooShort(false);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onBlur={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              const isComposing = composingRef.current || isImeComposing(e);
              if (e.key === 'Enter' && isComposing) {
                e.preventDefault();
                return;
              }
              if (e.key === 'Escape' && !isComposing && (draftText !== '' || submitted !== null || tooShort)) {
                e.preventDefault();
                handleClear();
              }
            }}
            data-testid="knowledge-search-input"
          />
        </div>
        <Button
          type="submit"
          className={PHONE_TARGET}
          loading={isFetchingAny}
          data-testid="knowledge-search-submit"
        >
          {copy.submit}
        </Button>
        {(submitted !== null || draftText !== '') && (
          <Button
            type="button"
            variant="ghost"
            className={PHONE_TARGET}
            onClick={handleClear}
            data-testid="knowledge-search-clear"
          >
            {copy.clear}
          </Button>
        )}
      </form>

      <p className="text-xs text-muted-foreground">{copy.searchHint}</p>
      {tooShort && <ErrorText>{copy.tooShort}</ErrorText>}

      {submitted === null ? (
        <div className="space-y-4" data-testid="knowledge-idle-state">
          <Empty title={copy.idleTitle} hint={copy.idleHint} />
          <div className="flex flex-wrap items-center gap-2">
            {copy.suggestionQueries.map((suggestion) => (
              <Button
                key={suggestion}
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => runSearch(suggestion)}
                data-testid={`knowledge-suggestion-${suggestion}`}
              >
                {suggestion}
              </Button>
            ))}
          </div>
        </div>
      ) : allFailed && firstError ? (
        <LoadError
          error={firstError}
          refetch={handleRetryFailed}
          isFetching={isFetchingAny}
        />
      ) : isInitialLoading ? (
        <ListSkeleton rows={4} />
      ) : (
        <div className="space-y-4" data-testid="knowledge-results-section">
          {failedSources.length > 0 && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
              role="alert"
              data-testid="knowledge-partial-error"
            >
              <span>
                {copy.partialErrorBanner(
                  failedSources.map((source) => copy.sourceNames[source]).join(', '),
                )}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={isFetchingAny}
                onClick={handleRetryFailed}
                data-testid="knowledge-retry-failed"
              >
                {copy.retryFailed}
              </Button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <fieldset
              className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0"
              data-testid="knowledge-filter-group"
            >
              <legend className="sr-only">{copy.filterGroupLabel}</legend>
              {KNOWLEDGE_FILTER_TABS.map((tab) => {
                const label = tab === 'all' ? copy.filterAll : copy.typeLabels[tab];
                const count = filterCountFor(tab);
                const pressed = activeFilter === tab;
                return (
                  <Button
                    key={tab}
                    type="button"
                    size="sm"
                    variant={pressed ? 'default' : 'outline'}
                    className={PHONE_TARGET}
                    aria-pressed={pressed}
                    onClick={() => handleFilterChange(tab)}
                    data-testid={`knowledge-filter-${tab}`}
                  >
                    {label} ({count})
                  </Button>
                );
              })}
            </fieldset>
          </div>

          {hasTruncatedSources && (
            <div
              className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
              role="status"
              aria-live="polite"
              data-testid="knowledge-truncated-notice"
            >
              {truncatedBannerText}
            </div>
          )}

          {allHits.length === 0 ? (
            isFetchingAny ? (
              <ListSkeleton rows={4} />
            ) : (
              <Empty
                title={hasTruncatedSources ? copy.emptyPartialTitle : copy.emptyTitle}
                hint={hasTruncatedSources ? copy.emptyPartialHint : copy.emptyHint}
              />
            )
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p
                  className="text-xs text-muted-foreground"
                  role="status"
                  aria-live="polite"
                  data-testid="knowledge-summary"
                >
                  {activeFilter === 'all'
                    ? hasTruncatedSources
                      ? copy.summaryPartial(counts.all, counts.meetingCount)
                      : copy.summary(counts.all, counts.meetingCount)
                    : hasTruncatedSources
                      ? copy.summaryFilteredPartial(visibleHits.length, counts.all, visibleCounts.meetingCount)
                      : copy.summaryFiltered(visibleHits.length, counts.all, visibleCounts.meetingCount)}
                </p>

                <div className="flex flex-wrap items-center gap-2">
                  {reelScope.meetingIds.length > 0 && (
                    <Link
                      to="/$slug/meetings/reel"
                      params={{ slug }}
                      search={{ meetingIds: reelScope.meetingIds.join(',') }}
                      className={buttonVariants({
                        variant: 'outline',
                        size: 'sm',
                        className: PHONE_TARGET,
                      })}
                      data-testid="knowledge-compile-reel"
                    >
                      {copy.compileReel(reelScope.meetingIds.length)}
                    </Link>
                  )}

                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    disabled={visibleHits.length === 0}
                    onClick={handleCopyBrief}
                    data-testid="knowledge-copy-brief"
                  >
                    {copyState === 'copied' ? copy.copiedBrief : copy.copyBrief}
                  </Button>

                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className={PHONE_TARGET}
                    disabled={vyPayload.includedCount === 0}
                    onClick={handleSynthesizeWithVy}
                    data-testid="knowledge-synthesize-vy"
                  >
                    {copy.synthesizeVy}
                  </Button>
                </div>
              </div>

              {(reelScope.capped ||
                copyStatus !== null ||
                vyNotice !== null ||
                (visibleHits.length > 0 && vyPayload.includedCount === 0)) && (
                <div className="space-y-1 text-xs text-muted-foreground">
                  {reelScope.capped && (
                    <p data-testid="knowledge-reel-capped">
                      {copy.compileReelCapped(HIGHLIGHT_REEL_MEETING_IDS_MAX)}
                    </p>
                  )}
                  {copyStatus !== null && (
                    <p role="status" aria-live="polite" data-testid="knowledge-copy-status">
                      {copyStatus}
                    </p>
                  )}
                  {vyNotice !== null && (
                    <p role="status" aria-live="polite" data-testid="knowledge-vy-status">
                      {vyNotice}
                    </p>
                  )}
                  {visibleHits.length > 0 && vyPayload.includedCount === 0 && (
                    <p data-testid="knowledge-vy-draft-only-note">{copy.vyOnlyDraftsNote}</p>
                  )}
                </div>
              )}

              {visibleHits.length === 0 ? (
                <div
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground"
                  data-testid="knowledge-filter-empty"
                >
                  <span>{copy.filterEmpty}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => handleFilterChange('all')}
                    data-testid="knowledge-filter-reset"
                  >
                    {copy.filterReset}
                  </Button>
                </div>
              ) : (
                <ul className="space-y-3" data-testid="knowledge-hit-list">
                  {visibleHits.map((hit) => (
                    <KnowledgeHitCard
                      key={hit.key}
                      slug={slug}
                      hit={hit}
                      query={activeQuery}
                      copy={copy}
                      formatDate={format.date}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
