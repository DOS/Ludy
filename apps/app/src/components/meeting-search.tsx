// SPDX-License-Identifier: AGPL-3.0-only
// Search across the meetings a member can read (L2, #2589). A box on the meetings screen: words typed with or without Vietnamese marks find the transcript lines that hold all
// of them, in the meetings the caller reads only (the server decides, row by row); a hit shows the meeting, its date, the line and its time, and opens the transcript at that
// line. A plain search: no AI coworker takes part, no model is called, it works with AI off and there is nothing to approve. A search is a sensitive read that leaves an audit
// row, so it runs when the member asks (Enter or the button), not on every key.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  MEETING_SEARCH_HITS_MAX,
  MEETING_SEARCH_QUERY_MAX,
  type MeetingListItem,
  type MeetingSearchHit,
  type MeetingSearchResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  highlightInstantSearchText,
  parseDeepLinkSeconds,
} from '../lib/meeting-instant-search-highlight.ts';
import {
  SEARCH_STAGE_FILTERS,
  SEARCH_VIEW_MODES,
  copyInsightsText,
  filterSearchHits,
  formatSearchQuote,
  groupSearchHitsByMeeting,
  summarizeSearchHits,
  type SearchStageFilter,
  type SearchViewMode,
} from '../lib/meeting-insights-workbench.ts';
import {
  KNOWLEDGE_ARTIFACT_TYPES,
  KNOWLEDGE_MEETINGS_LIST_LIMIT,
  buildMeetingEntityMap,
  getKnowledgeCopy,
  resolveKnowledgeLocale,
  type KnowledgeEntityLink,
} from '../lib/meeting-knowledge-search.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

export const SEARCH_PAGE = 20;
export const MEETING_SEARCH_QUERY_MIN = 2;
const MAX_SEARCH_OFFSET = Math.max(0, MEETING_SEARCH_HITS_MAX - SEARCH_PAGE);
const LINE_BREAK_PATTERN = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const CONTROL_BIDI_PATTERN = /[\p{Cc}\p{Cf}]/gu;
const WHITESPACE_RUN_PATTERN = /\s+/g;

/** Strips NUL, control, and bidi format characters and collapses whitespace into a normalized query. */
export function cleanSearchText(raw: string): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(LINE_BREAK_PATTERN, ' ')
    .replace(CONTROL_BIDI_PATTERN, '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_PATTERN, ' ')
    .trim();
  if (cleaned.length <= MEETING_SEARCH_QUERY_MAX) return cleaned;
  let out = '';
  for (const cp of cleaned) {
    if (out.length + cp.length > MEETING_SEARCH_QUERY_MAX) break;
    out += cp;
  }
  return out.trim();
}

/** Clamps a transcript timestamp to finite non-negative seconds so clock formatting never emits NaN. */
export function safeSeconds(seconds: number): number {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
}

function safeClock(seconds: number): string {
  return clock(safeSeconds(seconds));
}

/** Formats an ISO timestamp only when parseable, returning an empty string on blank or invalid inputs. */
export function safeFormatDate(value: string | null | undefined, formatDate: (iso: string) => string): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed === '' || Number.isNaN(Date.parse(trimmed))) return '';
  try {
    return formatDate(trimmed);
  } catch {
    return '';
  }
}

/** Clamps a search paging offset into [0, MEETING_SEARCH_HITS_MAX - SEARCH_PAGE]. */
export function clampSearchOffset(offset: number): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.min(MAX_SEARCH_OFFSET, Math.trunc(offset)));
}

function queryKeySearchScope(queryKey: readonly unknown[] | undefined): string | undefined {
  if (!queryKey || queryKey.length === 0) return undefined;
  const last = queryKey[queryKey.length - 1];
  if (typeof last === 'object' && last !== null && 'searchScope' in last) {
    const value = (last as { searchScope?: unknown }).searchScope;
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

const QUICK_KNOWLEDGE_PILLS = KNOWLEDGE_ARTIFACT_TYPES.filter((type) => type !== 'moment');

function Hit({
  slug,
  hit,
  typed,
  hideMeetingTitle = false,
  entities,
  isCopied,
  onCopyQuote,
}: {
  slug: string;
  hit: MeetingSearchHit;
  typed: string;
  hideMeetingTitle?: boolean;
  entities?: readonly KnowledgeEntityLink[] | undefined;
  isCopied: boolean;
  onCopyQuote: (hit: MeetingSearchHit) => void;
}) {
  const t = useTranslations('meetings.contentSearch');
  const knowledgeCopy = getKnowledgeCopy(resolveKnowledgeLocale(useLocale()));
  const f = useFormat();
  const safeSec = safeSeconds(hit.startSeconds);
  const time = clock(safeSec);
  const deepLinkSec = parseDeepLinkSeconds(Math.floor(safeSec));
  const jumpSearch = {
    seg: hit.segmentId,
    ...(deepLinkSec !== null ? { t: deepLinkSec } : {}),
  };
  const heldDate = hideMeetingTitle ? '' : safeFormatDate(hit.heldAt, f.date);
  const quote = formatSearchQuote(hit, safeClock);
  const highlighted = highlightInstantSearchText(hit.text, typed);
  return (
    <li className="flex flex-col gap-2 p-3 sm:flex-row sm:items-start sm:justify-between">
      <Link
        to="/$slug/meetings/$id"
        params={{ slug, id: hit.meetingId }}
        search={jumpSearch}
        className="block min-w-0 flex-1 space-y-1.5 rounded transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 max-md:min-h-11"
        data-testid="meeting-search-hit"
      >
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {!hideMeetingTitle && <span className="min-w-0 break-words font-semibold text-foreground">{hit.meetingTitle}</span>}
          {!hideMeetingTitle && heldDate !== '' && <span>{heldDate}</span>}
          <span
            className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground tabular-nums"
            data-testid="meeting-search-timestamp"
          >
            [<span>{time}</span>]
          </span>
          {hit.speakerLabel !== '' && (
            <Badge variant="secondary" data-testid="meeting-search-speaker-badge">
              {hit.speakerLabel}
            </Badge>
          )}
          {hit.stage === 'draft' && <Badge variant="outline">{t('draft')}</Badge>}
          {!hideMeetingTitle &&
            entities &&
            entities.map((entity) => (
              <Badge
                key={`${entity.kind}:${entity.id}`}
                variant="outline"
                className="max-w-full truncate"
                data-testid="meeting-search-entity-pill"
                data-entity-kind={entity.kind}
              >
                {knowledgeCopy.entityKindLabels[entity.kind]}: {entity.name}
              </Badge>
            ))}
        </div>
        <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm">
          {highlighted.map((part, i) =>
            part.mark ? (
              <mark
                key={i}
                className={
                  part.exact
                    ? 'rounded bg-warning/35 px-0.5 font-medium text-foreground'
                    : 'rounded bg-warning/20 px-0.5 text-foreground'
                }
              >
                {part.text}
              </mark>
            ) : (
              <span key={i}>{part.text}</span>
            ),
          )}
        </p>
      </Link>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 self-start">
        <Link
          to="/$slug/meetings/$id"
          params={{ slug, id: hit.meetingId }}
          search={jumpSearch}
          className={buttonVariants({
            variant: 'outline',
            size: 'xs',
            className: 'shrink-0 max-md:min-h-11',
          })}
          data-testid="meeting-search-jump-time"
        >
          {knowledgeCopy.jumpAtTime(time)}
        </Link>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="shrink-0 max-md:min-h-11"
          disabled={quote.trim() === ''}
          onClick={() => onCopyQuote(hit)}
          data-testid="meeting-search-copy-quote"
        >
          {isCopied ? t('copiedQuote') : t('copyQuote')}
          <span className="sr-only">
            {' '}
            ({hit.meetingTitle}, {time})
          </span>
        </Button>
      </div>
    </li>
  );
}

export interface SearchResultsProps {
  slug: string;
  result: MeetingSearchResult;
  typed: string;
  page: number;
  busy?: boolean | undefined;
  entityMap?: ReadonlyMap<string, readonly KnowledgeEntityLink[]> | undefined;
  onPage: (delta: -1 | 1) => void;
}

// The hits of one page, with client-side stage filtering, flat/grouped layout, 1-click quote copy, paging and notes (none found, capped). Rendered from the answer alone.
export function SearchResults(props: SearchResultsProps) {
  return <SearchResultsInner key={props.slug} {...props} />;
}

function SearchResultsInner({ slug, result, typed, page, busy = false, entityMap, onPage }: SearchResultsProps) {
  const t = useTranslations('meetings.contentSearch');
  const knowledgeCopy = getKnowledgeCopy(resolveKnowledgeLocale(useLocale()));
  const f = useFormat();
  const safePage = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
  const [stageFilter, setStageFilter] = useState<SearchStageFilter>('all');
  const [viewMode, setViewMode] = useState<SearchViewMode>('flat');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef<string | null>(null);
  const pendingCopyRef = useRef<{ seq: number; id: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyInFlightRef.current = null;
      pendingCopyRef.current = null;
    };
  }, []);

  const copyQuoteText = useCallback(async (text: string) => {
    const current = pendingCopyRef.current;
    if (!current) return false;
    let ok = false;
    try {
      ok = await copyInsightsText(text);
    } catch {
      ok = false;
    } finally {
      if (current.seq === copySeqRef.current && copyInFlightRef.current === current.id) {
        copyInFlightRef.current = null;
      }
    }
    if (mountedRef.current && current.seq === copySeqRef.current) {
      setCopiedId(ok ? current.id : null);
    }
    return ok;
  }, []);
  const { state: copyState, run: runCopy, reset: resetCopy } = useCopyFeedback(copyQuoteText);
  const activeCopiedId = copyState === 'copied' ? copiedId : null;
  const copyStatus =
    activeCopiedId !== null
      ? t('copiedQuoteStatus')
      : copyState === 'failed'
        ? t('copyQuoteFailed')
        : null;

  const prevContextRef = useRef({ slug, typed, page: safePage });
  useEffect(() => {
    const prev = prevContextRef.current;
    if (prev.slug === slug && prev.typed === typed && prev.page === safePage) return;
    prevContextRef.current = { slug, typed, page: safePage };
    setStageFilter('all');
    setCopiedId(null);
    copySeqRef.current += 1;
    copyInFlightRef.current = null;
    pendingCopyRef.current = null;
    resetCopy();
  }, [slug, typed, safePage, resetCopy]);

  const summary = summarizeSearchHits(result.hits);
  const visibleHits = filterSearchHits(result.hits, stageFilter);
  const visibleMeetingCount = stageFilter === 'all' ? summary.meetingCount : summarizeSearchHits(visibleHits).meetingCount;
  const groups = viewMode === 'meeting' ? groupSearchHitsByMeeting(visibleHits) : [];

  const handleCopyQuote = (hit: MeetingSearchHit) => {
    const quote = formatSearchQuote(hit, safeClock);
    if (quote.trim() === '') return;
    if (copyInFlightRef.current === hit.segmentId) return;
    const seq = ++copySeqRef.current;
    copyInFlightRef.current = hit.segmentId;
    pendingCopyRef.current = { seq, id: hit.segmentId };
    setCopiedId(null);
    runCopy(quote);
  };

  const stageLabel = (stage: SearchStageFilter): string => {
    if (stage === 'published') return t('stagePublished', { count: summary.counts.published });
    if (stage === 'draft') return t('stageDraft', { count: summary.counts.draft });
    return t('stageAll', { count: summary.counts.all });
  };

  return (
    <div className="space-y-2">
      {result.hits.length === 0 ? (
        <p className="text-sm text-muted-foreground" role="status" aria-live="polite" data-testid="meeting-search-none">
          {t('none')}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <p role="status" aria-live="polite" data-testid="meeting-search-summary">
              {stageFilter === 'all'
                ? t('summary', { hits: summary.counts.all, meetings: summary.meetingCount })
                : t('summaryFiltered', { shown: visibleHits.length, total: summary.counts.all, meetings: visibleMeetingCount })}
            </p>
            <span role="status" aria-live="polite" data-testid="meeting-search-copy-status">
              {copyStatus}
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <fieldset role="group" className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0" data-testid="meeting-search-stage-filter">
              <legend className="sr-only">{t('stageFilterLabel')}</legend>
              {SEARCH_STAGE_FILTERS.map((stage) => (
                <Button
                  key={stage}
                  type="button"
                  size="sm"
                  variant={stageFilter === stage ? 'default' : 'outline'}
                  className="max-md:min-h-11"
                  aria-pressed={stageFilter === stage}
                  onClick={() => setStageFilter(stage)}
                  data-testid={`meeting-search-stage-${stage}`}
                >
                  {stageLabel(stage)}
                </Button>
              ))}
            </fieldset>
            <fieldset role="group" className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0" data-testid="meeting-search-view-mode">
              <legend className="sr-only">{t('viewModeLabel')}</legend>
              {SEARCH_VIEW_MODES.map((mode) => (
                <Button
                  key={mode}
                  type="button"
                  size="sm"
                  variant={viewMode === mode ? 'default' : 'outline'}
                  className="max-md:min-h-11"
                  aria-pressed={viewMode === mode}
                  onClick={() => setViewMode(mode)}
                  data-testid={`meeting-search-view-${mode}`}
                >
                  {mode === 'flat' ? t('viewFlat') : t('viewByMeeting')}
                </Button>
              ))}
            </fieldset>
          </div>
          {visibleHits.length === 0 ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-3 text-sm text-muted-foreground" data-testid="meeting-search-filter-empty">
              <span>{t('filterEmpty')}</span>
              <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setStageFilter('all')} data-testid="meeting-search-filter-reset">
                {t('filterReset')}
              </Button>
            </div>
          ) : viewMode === 'meeting' ? (
            <div className="space-y-2" data-testid="meeting-search-groups">
              {groups.map((group) => {
                const groupDate = safeFormatDate(group.heldAt, f.date);
                const groupEntities = entityMap?.get(group.meetingId.toLowerCase());
                return (
                  <section key={group.meetingId} className="overflow-hidden rounded-lg border border-border bg-card" data-testid="meeting-search-group">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2 text-xs">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="min-w-0 break-words font-semibold text-foreground">{group.meetingTitle}</span>
                        {groupDate !== '' && <span className="text-muted-foreground">{groupDate}</span>}
                        {groupEntities &&
                          groupEntities.map((entity) => (
                            <Badge
                              key={`${entity.kind}:${entity.id}`}
                              variant="outline"
                              className="max-w-full truncate"
                              data-testid="meeting-search-entity-pill"
                              data-entity-kind={entity.kind}
                            >
                              {knowledgeCopy.entityKindLabels[entity.kind]}: {entity.name}
                            </Badge>
                          ))}
                      </div>
                      <Badge variant="outline">{t('groupHits', { count: group.hits.length })}</Badge>
                    </div>
                    <ul className="divide-y">
                      {group.hits.map((hit) => (
                        <Hit
                          key={hit.segmentId}
                          slug={slug}
                          hit={hit}
                          typed={typed}
                          hideMeetingTitle
                          isCopied={activeCopiedId === hit.segmentId}
                          onCopyQuote={handleCopyQuote}
                        />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
          ) : (
            <ul className="divide-y rounded-lg border border-border bg-card">
              {visibleHits.map((hit) => (
                <Hit
                  key={hit.segmentId}
                  slug={slug}
                  hit={hit}
                  typed={typed}
                  entities={entityMap?.get(hit.meetingId.toLowerCase())}
                  isCopied={activeCopiedId === hit.segmentId}
                  onCopyQuote={handleCopyQuote}
                />
              ))}
            </ul>
          )}
        </>
      )}
      {result.capped && <p className="text-xs text-muted-foreground">{t('capped', { max: String(MEETING_SEARCH_HITS_MAX) })}</p>}
      {(safePage > 1 || result.hasMore) && (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            disabled={busy || safePage <= 1}
            onClick={() => {
              if (!busy) onPage(-1);
            }}
            data-testid="meeting-search-prev"
          >
            {t('previous')}
          </Button>
          <span className="text-xs text-muted-foreground">{t('page', { page: String(safePage) })}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            disabled={busy || !result.hasMore || result.capped}
            onClick={() => {
              if (!busy) onPage(1);
            }}
            data-testid="meeting-search-next"
          >
            {t('next')}
          </Button>
        </div>
      )}
    </div>
  );
}

export interface MeetingSearchProps {
  slug: string;
  label?: string | undefined;
  role?: string | undefined;
  meetings?: readonly MeetingListItem[] | undefined;
}

// `label` is the label chosen in the list's filter ('' for none): the search asks the server for the lines of the meetings that carry it (#4965), so a page is filled with them and paged by the server.
export function MeetingSearch({ slug, label = '', role, meetings }: MeetingSearchProps) {
  return <MeetingSearchInner key={slug} slug={slug} label={label} role={role} meetings={meetings} />;
}

function MeetingSearchInner({
  slug,
  label,
  role,
  meetings,
}: {
  slug: string;
  label: string;
  role?: string | undefined;
  meetings?: readonly MeetingListItem[] | undefined;
}) {
  const t = useTranslations('meetings.contentSearch');
  const knowledgeCopy = getKnowledgeCopy(resolveKnowledgeLocale(useLocale()));
  const queryClient = useQueryClient();
  const instanceId = useId();
  const inputId = `meeting-content-search-input-${instanceId}`;
  const labelId = `meeting-content-search-label-${instanceId}`;
  const quickFiltersId = `meeting-knowledge-quick-filters-${instanceId}`;
  const [text, setText] = useState('');
  const [asked, setAsked] = useState<{ q: string; offset: number; label: string } | null>(null);
  const [tooShort, setTooShort] = useState(false);
  const composingRef = useRef(false);

  const orgOptions = orpc.org.get.queryOptions();
  const cachedOrgQuery = useQuery({
    ...orgOptions,
    enabled: false,
  });
  const isViewer = (role ?? (cachedOrgQuery.data as { role?: string } | undefined)?.role) === 'viewer';

  // Read cached meetings.list({ limit: 200 }) passively (zero extra RPCs; populated by MeetingsPage) for Entity Pills (#12968).
  const listOptions = orpc.meetings.list.queryOptions({ input: { limit: KNOWLEDGE_MEETINGS_LIST_LIMIT } });
  const cachedMeetingsQuery = useQuery({
    ...listOptions,
    enabled: false,
  });
  const entityMap = useMemo(
    () =>
      buildMeetingEntityMap(
        meetings ?? (Array.isArray(cachedMeetingsQuery.data) ? cachedMeetingsQuery.data : undefined),
      ),
    [meetings, cachedMeetingsQuery.data],
  );

  const searchOptions = orpc.meetings.search.queryOptions({
    input: {
      q: asked?.q ?? '-',
      limit: SEARCH_PAGE,
      offset: asked?.offset ?? 0,
      ...(asked && asked.label !== '' ? { label: asked.label } : {}),
    },
  });
  const scopeKey = asked ? `${slug}\u0000${asked.q}\u0000${asked.label}` : null;
  const searchQueryKey = useMemo(
    () => [...searchOptions.queryKey, { orgSlug: slug, searchScope: scopeKey }],
    [searchOptions.queryKey, slug, scopeKey],
  );
  const query = useQuery({
    ...searchOptions,
    queryKey: searchQueryKey,
    // Carry previous page data only while paging the same org, query, and label so switching org/query/label never flashes stale hits.
    placeholderData: (previousData, previousQuery) =>
      previousData !== undefined && scopeKey !== null && queryKeySearchScope(previousQuery?.queryKey) === scopeKey
        ? previousData
        : undefined,
    enabled: !isViewer && asked !== null,
    // Audited sensitive read: zero cache retention, never auto-refetch on focus/reconnect (#12968).
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  // Security hygiene: immediately purge cached hits when search errors (e.g. access revocation).
  const searchFailed = query.error !== null;
  useEffect(() => {
    if (searchFailed) {
      queryClient.getQueryCache().find({ queryKey: searchQueryKey, exact: true })?.setState({ data: undefined });
    }
  }, [searchFailed, queryClient, searchQueryKey]);

  // The answer shown is the one for the label asked with: when the list's label filter changes, it ends, and a new search is the member's own click (each search leaves an audit row, so it never runs by itself).
  useEffect(() => {
    setAsked((a) => (a !== null && a.label !== label ? null : a));
  }, [label]);

  if (isViewer) {
    return (
      <section className="rounded-lg border border-border bg-card p-3 text-sm text-muted-foreground" data-testid="meeting-search-viewer-denied">
        {knowledgeCopy.viewerDeniedDesc}
      </section>
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (composingRef.current || isViewer) return;
    const q = cleanSearchText(text);
    if (Array.from(q).length < MEETING_SEARCH_QUERY_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    if (asked !== null && asked.q === q && asked.label === label && asked.offset === 0 && query.error !== null) {
      void query.refetch();
      return;
    }
    setAsked({ q, offset: 0, label });
  };
  const clear = () => {
    setAsked(null);
    setText('');
    setTooShort(false);
  };
  const handlePage = (delta: -1 | 1) => {
    if (query.isFetching || !asked) return;
    const currentOffset = asked.offset;
    setAsked((prev) => {
      if (!prev || prev.offset !== currentOffset) return prev;
      const next = clampSearchOffset(prev.offset + delta * SEARCH_PAGE);
      return next === prev.offset ? prev : { ...prev, offset: next };
    });
  };
  const result = asked ? query.data : undefined;
  const page = asked ? Math.floor(clampSearchOffset(asked.offset) / SEARCH_PAGE) + 1 : 1;
  const knowledgeQuery = cleanSearchText(text) || asked?.q || '';
  const knowledgeBaseSearch = knowledgeQuery !== '' ? { q: knowledgeQuery } : {};

  return (
    <section className="space-y-3" aria-labelledby={labelId} data-testid="meeting-content-search">
      <form className="flex flex-wrap items-end gap-2" onSubmit={submit} role="search">
        <div className="w-full max-w-sm space-y-1">
          <Label id={labelId} htmlFor={inputId}>
            {t('label')}
          </Label>
          <Input
            id={inputId}
            type="search"
            maxLength={MEETING_SEARCH_QUERY_MAX}
            placeholder={t('placeholder')}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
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
              if (e.key === 'Escape' && !isComposing && (text !== '' || asked !== null || tooShort)) {
                e.preventDefault();
                clear();
              }
            }}
          />
        </div>
        <Button type="submit" className="max-md:min-h-11" loading={query.isFetching && asked !== null}>
          {t('submit')}
        </Button>
        {asked && (
          <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={clear}>
            {t('clear')}
          </Button>
        )}
        <Link
          to="/$slug/meetings/knowledge"
          params={{ slug }}
          search={knowledgeBaseSearch}
          className={buttonVariants({
            variant: 'outline',
            size: 'sm',
            className: PHONE_TARGET,
          })}
          data-testid="meeting-search-open-knowledge"
        >
          {knowledgeCopy.openWorkbenchLink}
        </Link>
      </form>
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-labelledby={quickFiltersId}
        data-testid="meeting-search-knowledge-pills"
      >
        <span id={quickFiltersId} className="text-xs text-muted-foreground">
          {knowledgeCopy.quickFiltersLabel}
        </span>
        {QUICK_KNOWLEDGE_PILLS.map((artifactType) => (
          <Link
            key={artifactType}
            to="/$slug/meetings/knowledge"
            params={{ slug }}
            search={{ ...knowledgeBaseSearch, type: artifactType }}
            className={buttonVariants({
              variant: 'outline',
              size: 'xs',
              className: PHONE_TARGET,
            })}
            data-testid={`meeting-search-knowledge-pill-${artifactType}`}
          >
            {knowledgeCopy.typeLabels[artifactType]}
          </Link>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      {tooShort && <ErrorText>{t('tooShort')}</ErrorText>}
      {asked && query.error && <ErrorText>{errorMessage(query.error)}</ErrorText>}
      <div data-testid="meeting-search-results">
        {result && asked && !query.error && (
          <SearchResults
            key={slug}
            slug={slug}
            result={result}
            typed={asked.q}
            page={page}
            busy={query.isFetching}
            entityMap={entityMap}
            onPage={handlePage}
          />
        )}
      </div>
    </section>
  );
}
