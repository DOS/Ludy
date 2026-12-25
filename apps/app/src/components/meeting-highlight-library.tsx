// SPDX-License-Identifier: AGPL-3.0-only
// Highlight Clips Library UI (<MeetingHighlightLibrary />, Initiative 4K-2, #12969):
// Browse & filter key meeting moments by Customer, Deal, Project, 5+1 canonical marker kind + Highlight,
// Vietnam-timezone date range, and Vietnamese diacritic-tolerant keyword; opt-in private recorder markers;
// scrubbed citation copy with polite aria-live feedback; and explicit human-in-the-loop Quote & Email draft handoffs.
// Works 100% with AI off; strict Vy-only compliance; responsive across 1440px and 375px with 44px+ phone targets.
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import type { HighlightReelTargetKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Switch } from '@ludy/ui/components/switch';
import { useFormat } from '../i18n/provider.tsx';
import { formatSafeDate } from '../lib/linked-meetings-utils.ts';
import { formatClipParam } from '../lib/meeting-clips.ts';
import {
  PRIVATE_NOTES_FETCH_MAX,
  countHighlightClipsByKind,
  filterHighlightLibraryClips,
  formatLibraryClipRange,
  formatScrubbedClipCitation,
  getHighlightClipKindLabel,
  getHighlightClipKindToneClass,
  getHighlightLibraryCopy,
  type HighlightEntityOptionsByKind,
  type HighlightLibraryClip,
  type HighlightLibraryScopeKind,
} from '../lib/meeting-highlight-library.ts';
import {
  MEETING_REEL_CLIP_KIND_FILTERS,
  getMeetingReelCopy,
  parseReelMeetingIds,
  resolveReelLocale,
  resolveReelMediaKind,
  sanitizeReelQueryParam,
  type MeetingReelClipKindFilter,
  type MeetingReelDateRange,
  type MeetingReelSearch,
} from '../lib/meeting-reel.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { copyTranscriptQuote } from '../lib/transcript-search.ts';
import {
  InsertClipToEmailDraftDialog,
  InsertClipToQuoteDialog,
} from './meeting-clip-insert-dialogs.tsx';
import { Empty } from './ui.tsx';

export interface MeetingHighlightLibraryProps {
  readonly slug: string;
  readonly clips: readonly HighlightLibraryClip[];
  readonly search: MeetingReelSearch;
  readonly entityOptions: HighlightEntityOptionsByKind;
  readonly scopeKind: HighlightLibraryScopeKind;
  readonly onScopeKindChange: (nextScope: HighlightLibraryScopeKind) => void;
  readonly onUpdateSearch: (patch: Partial<MeetingReelSearch>) => void;
  readonly onPlayHighlightClip: (highlightId: string) => void;
  readonly includePrivateMarkers: boolean;
  readonly onIncludePrivateMarkersChange: (next: boolean) => void;
  readonly privateMarkersLoading: boolean;
  readonly privateMarkersError?: unknown;
  readonly onRetryPrivateMarkers?: (() => void) | undefined;
  readonly meetingsLinksError?: unknown;
  readonly onRetryMeetingsLinks?: (() => void) | undefined;
  readonly truncated?: boolean | undefined;
  readonly crmEnabled: boolean;
  readonly canWrite: boolean;
  readonly serverScopedTargetMatchesHighlights?: boolean | undefined;
  readonly serverScopedMeetingIds?: ReadonlySet<string> | undefined;
  readonly origin?: string | undefined;
}

const MAX_INLINE_ENTITY_LINKS = 3;

export function MeetingHighlightLibrary({
  slug,
  clips,
  search,
  entityOptions,
  scopeKind,
  onScopeKindChange,
  onUpdateSearch,
  onPlayHighlightClip,
  includePrivateMarkers,
  onIncludePrivateMarkersChange,
  privateMarkersLoading,
  privateMarkersError,
  onRetryPrivateMarkers,
  meetingsLinksError,
  onRetryMeetingsLinks,
  truncated = false,
  crmEnabled,
  canWrite,
  serverScopedTargetMatchesHighlights = false,
  serverScopedMeetingIds,
  origin,
}: MeetingHighlightLibraryProps) {
  const locale = resolveReelLocale(useLocale());
  const copy = getHighlightLibraryCopy(locale);
  const reelCopy = getMeetingReelCopy(locale);
  const f = useFormat();

  const scopeSelectId = useId();
  const entitySelectId = useId();
  const rangeSelectId = useId();
  const searchInputId = useId();
  const privateToggleId = useId();

  const [copiedClipId, setCopiedClipId] = useState<string | null>(null);
  const [copyAnnouncement, setCopyAnnouncement] = useState<string>('');
  const [quoteDialogClip, setQuoteDialogClip] = useState<HighlightLibraryClip | null>(null);
  const [emailDialogClip, setEmailDialogClip] = useState<HighlightLibraryClip | null>(null);
  const [queryDraft, setQueryDraft] = useState<string>(() => search.q ?? '');

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef<number>(0);
  const queryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isComposingRef = useRef<boolean>(false);
  const lastCommittedQueryRef = useRef<string | null>(null);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (queryTimerRef.current !== null) {
        clearTimeout(queryTimerRef.current);
        queryTimerRef.current = null;
      }
    };
  }, []);

  // Keep local draft synced when URL search.q changes externally (e.g. reset filters or browser navigation),
  // comparing canonical sanitized values so echoes of our own debounced commit never overwrite continued typing.
  useEffect(() => {
    const incoming = search.q ?? '';
    if (lastCommittedQueryRef.current !== null && incoming === lastCommittedQueryRef.current) {
      lastCommittedQueryRef.current = null;
      return;
    }
    lastCommittedQueryRef.current = null;
    setQueryDraft((prev) => ((sanitizeReelQueryParam(prev) ?? '') === incoming ? prev : incoming));
  }, [search.q]);

  const commitQueryDraft = useCallback(
    (raw: string) => {
      if (queryTimerRef.current !== null) {
        clearTimeout(queryTimerRef.current);
        queryTimerRef.current = null;
      }
      const canonical = sanitizeReelQueryParam(raw) ?? '';
      const current = search.q ?? '';
      if (canonical === current) return;
      lastCommittedQueryRef.current = canonical;
      onUpdateSearch({ q: canonical === '' ? undefined : canonical });
    },
    [search.q, onUpdateSearch],
  );

  const scheduleQueryCommit = useCallback(
    (raw: string) => {
      if (queryTimerRef.current !== null) {
        clearTimeout(queryTimerRef.current);
      }
      queryTimerRef.current = setTimeout(() => {
        queryTimerRef.current = null;
        if (isComposingRef.current) return;
        commitQueryDraft(raw);
      }, 250);
    },
    [commitQueryDraft],
  );

  const parsedMeetingIds = useMemo(
    () => parseReelMeetingIds(search.meetingIds),
    [search.meetingIds],
  );
  const activeKind: MeetingReelClipKindFilter = search.kind ?? 'all';
  const activeRange: MeetingReelDateRange = search.range ?? 'all';
  const mineOnly = search.mine === true;

  const filterInput = useMemo(
    () => ({
      targetKind: search.targetKind,
      targetId: search.targetId,
      meetingIds: parsedMeetingIds.length > 0 ? parsedMeetingIds : undefined,
      mineOnly,
      kind: activeKind,
      range: activeRange,
      q: queryDraft,
    }),
    [search.targetKind, search.targetId, parsedMeetingIds, mineOnly, activeKind, activeRange, queryDraft],
  );

  const filterOptions = useMemo(
    () => ({ serverScopedTargetMatchesHighlights, serverScopedMeetingIds }),
    [serverScopedTargetMatchesHighlights, serverScopedMeetingIds],
  );

  const kindCounts = useMemo(
    () => countHighlightClipsByKind(clips, filterInput, filterOptions),
    [clips, filterInput, filterOptions],
  );

  const filteredClips = useMemo(
    () => filterHighlightLibraryClips(clips, filterInput, filterOptions),
    [clips, filterInput, filterOptions],
  );

  const serverHighlightCount = useMemo(
    () => clips.filter((clip) => !clip.isPrivate).length,
    [clips],
  );

  const currentScopeOptions = useMemo(() => {
    if (scopeKind === 'party') return entityOptions.party;
    if (scopeKind === 'deal') return entityOptions.deal;
    if (scopeKind === 'project') return entityOptions.project;
    return [];
  }, [scopeKind, entityOptions]);

  const scopeLabelText =
    scopeKind === 'party'
      ? copy.scopeParty
      : scopeKind === 'deal'
        ? copy.scopeDeal
        : scopeKind === 'project'
          ? copy.scopeProject
          : copy.scopeAll;

  const hasActiveFilters =
    Boolean(search.targetKind && search.targetId) ||
    parsedMeetingIds.length > 0 ||
    mineOnly ||
    activeKind !== 'all' ||
    activeRange !== 'all' ||
    queryDraft.trim() !== '';

  const handleScopeChange = (nextRaw: string) => {
    const nextScope: HighlightLibraryScopeKind =
      nextRaw === 'party' || nextRaw === 'deal' || nextRaw === 'project' ? nextRaw : 'all';
    onScopeKindChange(nextScope);
    if (nextScope === 'all') {
      onUpdateSearch({
        targetKind: undefined,
        targetId: undefined,
        meetingIds: undefined,
        clip: undefined,
      });
      return;
    }
    if (search.targetKind !== nextScope) {
      onUpdateSearch({ targetKind: undefined, targetId: undefined, clip: undefined });
    }
  };

  const handleEntityChange = (nextEntityId: string) => {
    if (scopeKind === 'all') return;
    const trimmed = nextEntityId.trim();
    if (trimmed === '') {
      onUpdateSearch({ targetKind: undefined, targetId: undefined, clip: undefined });
    } else {
      onUpdateSearch({
        targetKind: scopeKind as HighlightReelTargetKind,
        targetId: trimmed,
        meetingIds: undefined,
        clip: undefined,
      });
    }
  };

  const handleResetFilters = () => {
    if (queryTimerRef.current !== null) {
      clearTimeout(queryTimerRef.current);
      queryTimerRef.current = null;
    }
    setQueryDraft('');
    onScopeKindChange('all');
    onUpdateSearch({
      targetKind: undefined,
      targetId: undefined,
      meetingIds: undefined,
      mine: undefined,
      kind: undefined,
      range: undefined,
      q: undefined,
      clip: undefined,
    });
  };

  const handleCopyCitation = useCallback(
    (clip: HighlightLibraryClip) => {
      const text = formatScrubbedClipCitation(clip, locale);
      if (!text) return;
      const seq = ++copySeqRef.current;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      void (async () => {
        let ok = false;
        try {
          const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
          ok = await copyTranscriptQuote(text, clipboard);
        } catch {
          ok = false;
        }
        if (!mountedRef.current || copySeqRef.current !== seq) return;
        if (ok) {
          setCopiedClipId(clip.id);
          setCopyAnnouncement(copy.copiedCitationLive);
          copyTimerRef.current = setTimeout(() => {
            if (!mountedRef.current || copySeqRef.current !== seq) return;
            setCopiedClipId(null);
            copyTimerRef.current = null;
          }, 2200);
        } else {
          setCopiedClipId(null);
          setCopyAnnouncement(copy.copyCitationFailedLive);
        }
      })();
    },
    [locale, copy.copiedCitationLive, copy.copyCitationFailedLive],
  );

  return (
    <section
      aria-label={copy.libraryRegionLabel}
      className="min-w-0 space-y-5"
      data-testid="meeting-highlight-library"
    >
      {/* Filter bar */}
      <div
        className="space-y-3 rounded-xl border border-border bg-card p-3.5 sm:p-4"
        data-testid="highlight-library-filters"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-12">
          {/* Scope picker */}
          <div className="min-w-0 space-y-1 lg:col-span-2">
            <label htmlFor={scopeSelectId} className="block text-xs font-medium text-muted-foreground">
              {copy.scopeLabel}
            </label>
            <NativeSelect
              id={scopeSelectId}
              className="w-full"
              value={scopeKind}
              onChange={(e) => handleScopeChange(e.target.value)}
              data-testid="highlight-library-scope-select"
            >
              <option value="all">{copy.scopeAll}</option>
              <option value="party">{copy.scopeParty}</option>
              <option value="deal">{copy.scopeDeal}</option>
              <option value="project">{copy.scopeProject}</option>
            </NativeSelect>
          </div>

          {/* Entity selector */}
          {scopeKind !== 'all' && (
            <div className="min-w-0 space-y-1 lg:col-span-3">
              <label htmlFor={entitySelectId} className="block text-xs font-medium text-muted-foreground">
                {scopeLabelText}
              </label>
              <NativeSelect
                id={entitySelectId}
                className="w-full"
                aria-label={copy.entityLabel}
                value={search.targetKind === scopeKind && search.targetId ? search.targetId : ''}
                onChange={(e) => handleEntityChange(e.target.value)}
                data-testid="highlight-library-entity-select"
              >
                <option value="">{copy.entityAllOption(scopeLabelText)}</option>
                {currentScopeOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.count > 0 ? `${opt.name} ${copy.entityCountSuffix(opt.count)}` : opt.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
          )}

          {/* Date range selector */}
          <div className="min-w-0 space-y-1 lg:col-span-2">
            <label htmlFor={rangeSelectId} className="block text-xs font-medium text-muted-foreground">
              {copy.rangeLabel}
            </label>
            <NativeSelect
              id={rangeSelectId}
              className="w-full"
              value={activeRange}
              onChange={(e) => {
                const next = e.target.value as MeetingReelDateRange;
                onUpdateSearch({ range: next === 'all' ? undefined : next });
              }}
              data-testid="highlight-library-range-select"
            >
              <option value="all">{copy.rangeAll}</option>
              <option value="7d">{copy.range7d}</option>
              <option value="30d">{copy.range30d}</option>
              <option value="this_month">{copy.rangeThisMonth}</option>
            </NativeSelect>
          </div>

          {/* Vietnamese diacritic-tolerant keyword input */}
          <div className={`min-w-0 space-y-1 ${scopeKind !== 'all' ? 'lg:col-span-5' : 'lg:col-span-8'}`}>
            <label htmlFor={searchInputId} className="block text-xs font-medium text-muted-foreground">
              {copy.searchLabel}
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={searchInputId}
                type="search"
                value={queryDraft}
                placeholder={copy.searchPlaceholder}
                className={`min-w-0 flex-1 ${PHONE_TARGET}`}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  const val = e.currentTarget.value;
                  setQueryDraft(val);
                  scheduleQueryCommit(val);
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  setQueryDraft(val);
                  if (!isComposingRef.current) {
                    scheduleQueryCommit(val);
                  }
                }}
                onBlur={(e) => {
                  isComposingRef.current = false;
                  commitQueryDraft(e.currentTarget.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isComposingRef.current) {
                    commitQueryDraft(e.currentTarget.value);
                  }
                }}
                data-testid="highlight-library-search-input"
              />
              {queryDraft.trim() !== '' && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={`shrink-0 ${PHONE_TARGET}`}
                  onClick={() => {
                    setQueryDraft('');
                    commitQueryDraft('');
                  }}
                  data-testid="highlight-library-clear-search"
                >
                  {copy.clearSearch}
                </Button>
              )}
            </div>
          </div>
        </div>

        {/* 5+1 canonical marker chips + Highlight chip */}
        <div
          role="group"
          aria-label={copy.kindGroupLabel}
          className="flex flex-wrap items-center gap-1.5"
          data-testid="highlight-library-kind-chips"
        >
          {MEETING_REEL_CLIP_KIND_FILTERS.map((kind) => {
            const active = activeKind === kind;
            const label = getHighlightClipKindLabel(kind, locale);
            const count = kindCounts[kind];
            const toneClass = kind === 'all' ? '' : getHighlightClipKindToneClass(kind);
            return (
              <Button
                key={kind}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                className={`${PHONE_TARGET} ${!active ? toneClass : ''}`}
                aria-pressed={active}
                onClick={() => onUpdateSearch({ kind: kind === 'all' ? undefined : kind })}
                data-testid={`highlight-kind-chip-${kind}`}
              >
                <span>{label}</span>
                <span className="ml-1 text-xs opacity-75 tabular-nums">({count})</span>
              </Button>
            );
          })}
        </div>

        {/* Bottom filter row: Mine only, opt-in Private markers, count + reset */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              size="sm"
              variant={mineOnly ? 'default' : 'outline'}
              className={PHONE_TARGET}
              aria-pressed={mineOnly}
              onClick={() => onUpdateSearch({ mine: mineOnly ? undefined : true, clip: undefined })}
              data-testid="highlight-library-mine-toggle"
            >
              {copy.mineOnlyToggle}
            </Button>

            <div className="flex flex-wrap items-center gap-2">
              <Switch
                id={privateToggleId}
                checked={includePrivateMarkers}
                onCheckedChange={onIncludePrivateMarkersChange}
                aria-describedby={`${privateToggleId}-hint`}
                data-testid="highlight-library-private-toggle"
              />
              <label
                htmlFor={privateToggleId}
                className="cursor-pointer text-xs font-medium text-foreground"
              >
                {copy.privateMarkersToggle}
              </label>
              <span id={`${privateToggleId}-hint`} className="sr-only">
                {copy.privateMarkersHint(PRIVATE_NOTES_FETCH_MAX)}
              </span>
              {privateMarkersLoading && (
                <span className="text-xs text-muted-foreground" role="status" aria-live="polite">
                  {copy.privateMarkersLoading}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground tabular-nums" data-testid="highlight-library-count">
              {copy.resultsSummary(filteredClips.length, clips.length)}
            </span>
            {hasActiveFilters && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={handleResetFilters}
                data-testid="highlight-library-reset-filters"
              >
                {copy.clearFilters}
              </Button>
            )}
          </div>
        </div>

        {includePrivateMarkers && privateMarkersError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            data-testid="highlight-library-private-error"
          >
            <span>{copy.privateMarkersError}</span>
            {onRetryPrivateMarkers && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={onRetryPrivateMarkers}
                data-testid="highlight-library-private-retry"
              >
                {copy.privateMarkersRetry}
              </Button>
            )}
          </div>
        ) : !includePrivateMarkers && meetingsLinksError ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            data-testid="highlight-library-links-error"
          >
            <span>{copy.meetingsLinksError}</span>
            {onRetryMeetingsLinks && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={onRetryMeetingsLinks}
                data-testid="highlight-library-links-retry"
              >
                {copy.privateMarkersRetry}
              </Button>
            )}
          </div>
        ) : null}
      </div>

      {truncated && (
        <div
          role="status"
          className="rounded-md border border-border bg-muted/40 px-3.5 py-2 text-xs text-muted-foreground"
          data-testid="highlight-library-truncated-notice"
        >
          {copy.truncatedLibraryNotice(serverHighlightCount)}
        </div>
      )}

      {/* Live region for citation copy feedback */}
      <span
        className="sr-only"
        role="status"
        aria-live="polite"
        data-testid="highlight-library-copy-status"
      >
        {copyAnnouncement}
      </span>

      {/* Clips grid or empty state */}
      {filteredClips.length === 0 ? (
        <Empty
          title={hasActiveFilters ? copy.emptyFilteredTitle : reelCopy.emptyTitle}
          hint={
            hasActiveFilters
              ? truncated
                ? copy.truncatedEmptyHint(serverHighlightCount)
                : copy.emptyFilteredDesc
              : reelCopy.emptyDesc
          }
          action={
            hasActiveFilters ? (
              <Button
                type="button"
                variant="outline"
                className={PHONE_TARGET}
                onClick={handleResetFilters}
                data-testid="highlight-library-empty-reset"
              >
                {copy.clearFilters}
              </Button>
            ) : (
              <Link
                to="/$slug/meetings"
                params={{ slug }}
                className={buttonVariants({ variant: 'outline', className: PHONE_TARGET })}
              >
                {reelCopy.backToMeetings}
              </Link>
            )
          }
        />
      ) : (
        <div
          className="grid grid-cols-1 gap-4 xl:grid-cols-2"
          data-testid="highlight-library-grid"
        >
          {filteredClips.map((clip) => {
            const mediaKind = resolveReelMediaKind(clip);
            const dateLabel = formatSafeDate(clip.meetingStartedAt, f.date);
            const clipParam = formatClipParam(clip.startSeconds, clip.clipEndSeconds);
            const rangeText = formatLibraryClipRange(clip.startSeconds, clip.clipEndSeconds);
            const visibleLinks = clip.links.slice(0, MAX_INLINE_ENTITY_LINKS);
            const overflowLinksCount = Math.max(0, clip.links.length - MAX_INLINE_ENTITY_LINKS);
            const isCopied = copiedClipId === clip.id;

            return (
              <Card
                key={clip.id}
                className="flex min-w-0 flex-col justify-between"
                data-testid="highlight-library-card"
                data-clip-id={clip.id}
                data-clip-kind={clip.kind}
              >
                <CardHeader className="space-y-2 pb-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant="outline"
                      className={getHighlightClipKindToneClass(clip.kind)}
                      data-testid="clip-kind-badge"
                    >
                      {getHighlightClipKindLabel(clip.kind, locale)}
                    </Badge>
                    {clip.isPrivate && (
                      <Badge
                        variant="secondary"
                        className="border-warning/50 bg-warning/15 text-foreground"
                        data-testid="clip-private-badge"
                      >
                        {copy.privateBadge}
                      </Badge>
                    )}
                    <Badge variant="outline" className="font-mono text-xs tabular-nums">
                      {rangeText}
                    </Badge>
                    <Badge variant="outline">
                      {mediaKind === 'video'
                        ? reelCopy.mediaBadgeVideo
                        : mediaKind === 'audio'
                          ? reelCopy.mediaBadgeAudio
                          : reelCopy.mediaBadgeText}
                    </Badge>
                  </div>

                  <div className="min-w-0 space-y-1">
                    <CardTitle
                      role="heading"
                      aria-level={3}
                      className="break-words text-base font-semibold leading-snug"
                    >
                      {clip.meetingTitle || copy.unnamedMeeting}
                    </CardTitle>
                    <p className="text-xs text-muted-foreground">
                      {dateLabel !== null ? `${dateLabel} · ` : ''}
                      {reelCopy.markedBy(clip.mine ? reelCopy.you : clip.markedBy || reelCopy.aMember)}
                    </p>
                  </div>

                  {visibleLinks.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {visibleLinks.map((link) => (
                        <Badge
                          key={`${link.kind}:${link.id}`}
                          variant="secondary"
                          className="max-w-full truncate text-xs font-normal"
                        >
                          {link.name}
                        </Badge>
                      ))}
                      {overflowLinksCount > 0 && (
                        <Badge variant="outline" className="text-xs tabular-nums">
                          {copy.linkOverflow(overflowLinksCount)}
                        </Badge>
                      )}
                    </div>
                  )}
                </CardHeader>

                <CardContent className="flex flex-1 flex-col justify-between gap-4 pt-1">
                  <div className="min-w-0 space-y-2">
                    <blockquote className="rounded-lg border border-border/80 bg-muted/35 p-3 text-sm leading-relaxed text-foreground">
                      {clip.speakerLabel && (
                        <p className="mb-1 text-xs font-semibold text-muted-foreground">
                          {clip.speakerLabel}
                        </p>
                      )}
                      <p className="break-words">{clip.quote || reelCopy.noCaption}</p>
                    </blockquote>
                    {clip.captionPreview && (
                      <p className="break-words text-xs text-muted-foreground" data-testid="clip-caption-preview">
                        {clip.captionPreview}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
                    {clip.highlightId !== null ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        className={PHONE_TARGET}
                        onClick={() => onPlayHighlightClip(clip.highlightId!)}
                        data-testid="clip-action-play"
                      >
                        {copy.actionPlay}
                      </Button>
                    ) : (
                      <Link
                        to="/$slug/meetings/$id"
                        params={{ slug, id: clip.meetingId }}
                        search={{
                          tab: 'transcript',
                          ...(clipParam ? { clip: clipParam } : {}),
                        }}
                        className={buttonVariants({ variant: 'default', size: 'sm', className: PHONE_TARGET })}
                        data-testid="clip-action-play"
                      >
                        {copy.actionOpenMeetingClip}
                      </Link>
                    )}

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => handleCopyCitation(clip)}
                      data-testid="clip-action-copy-citation"
                    >
                      {isCopied ? copy.actionCopiedCitation : copy.actionCopyCitation}
                    </Button>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => setQuoteDialogClip(clip)}
                      data-testid="clip-action-insert-quote"
                    >
                      {copy.actionInsertQuote}
                    </Button>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => setEmailDialogClip(clip)}
                      data-testid="clip-action-insert-email"
                    >
                      {copy.actionInsertEmail}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Human-in-the-loop insert dialogs (mounted only when opened) */}
      {quoteDialogClip !== null && (
        <InsertClipToQuoteDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setQuoteDialogClip(null);
          }}
          clip={quoteDialogClip}
          slug={slug}
          locale={locale}
          crmEnabled={crmEnabled}
          canWrite={canWrite}
        />
      )}

      {emailDialogClip !== null && (
        <InsertClipToEmailDraftDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setEmailDialogClip(null);
          }}
          clip={emailDialogClip}
          slug={slug}
          locale={locale}
          origin={origin}
        />
      )}
    </section>
  );
}
