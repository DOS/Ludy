// SPDX-License-Identifier: AGPL-3.0-only
// Recording HUD 1-click Live Moment Markers bar with Alt+1..5 hotkeys, FIFO persistence queue,
// live timestamped timeline strip, and post-meeting MeetingNotes categorized playback jump strip (#12745).
// Self-contained VI/EN copy via useLocale(); works 100% with AI off; zero coworker chat drawers or buttons.
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale } from 'use-intl';
import { NOTES_APPEND_TEXT_MAX, type Notes, type NotesAppended } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  LIVE_MARKER_CATALOG,
  LIVE_MARKER_COPY,
  MAX_RENDERED_LIVE_MARKERS,
  PARSED_LIVE_MARKER_CATEGORIES,
  appendLineToNotesBody,
  buildLiveMarkerScopeKey,
  clampMarkerElapsedSeconds,
  countLiveMomentMarkers,
  createScopedFifoQueue,
  dispatchMeetingLiveMarkerAppended,
  extractLiveMomentMarkers,
  filterLiveMomentMarkers,
  formatLiveMarkerAppendText,
  formatLiveMarkerNoteLine,
  formatMarkerClock,
  getLiveMarkerDefinition,
  getParsedMarkerCategoryLabel,
  hasLiveMarkerErrorCode,
  matchLiveMarkerShortcut,
  mergeNotesBodyWithSessionAppends,
  resolveLiveMarkerLocale,
  sanitizeLiveMarkerText,
  type LiveMarkerFilter,
  type LiveMarkerId,
  type ParsedLiveMarkerCategory,
  type ScopedFifoQueue,
  type SessionMarkerAppend,
} from '../lib/meeting-live-markers.ts';
import { getRecorderSnapshot, recorderElapsedMs, subscribeRecorder } from '../lib/recording-controller.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

interface MarkerAppendJob {
  readonly meetingId: string;
  readonly elapsedSeconds: number;
  readonly markerId: LiveMarkerId;
  readonly markerLabel: string;
  readonly timeLabel: string;
  readonly appendText: string;
}

function markerToneClass(category: ParsedLiveMarkerCategory): string {
  if (category === 'decision') return 'border-primary/30 text-foreground';
  if (category === 'pricing') return 'border-success/40 text-foreground';
  if (category === 'action') return 'border-label-blue/40 text-foreground';
  if (category === 'risk') return 'border-warning/50 text-foreground';
  if (category === 'question') return 'border-label-purple/40 text-foreground';
  return 'border-border text-foreground';
}

export interface MeetingLiveMarkersBarProps {
  className?: string | undefined;
}

export function MeetingLiveMarkersBar({ className }: MeetingLiveMarkersBarProps = {}) {
  const locale = resolveLiveMarkerLocale(useLocale());
  const copy = LIVE_MARKER_COPY[locale];
  const legendId = useId();
  const noteInputId = useId();

  const recorder = useSyncExternalStore(subscribeRecorder, getRecorderSnapshot, getRecorderSnapshot);
  const activeMeetingId =
    (recorder.phase === 'recording' || recorder.phase === 'paused') &&
    typeof recorder.meetingId === 'string' &&
    recorder.meetingId.trim() !== ''
      ? recorder.meetingId.trim()
      : null;
  const activeSlug = typeof recorder.slug === 'string' ? recorder.slug : '';

  if (activeMeetingId === null) return null;

  const scopeKey = buildLiveMarkerScopeKey(activeSlug, activeMeetingId, getCacheEpoch(queryClient));

  return (
    <ActiveMeetingLiveMarkersBar
      key={scopeKey}
      scopeKey={scopeKey}
      meetingId={activeMeetingId}
      slug={activeSlug}
      locale={locale}
      copy={copy}
      legendId={legendId}
      noteInputId={noteInputId}
      className={className}
    />
  );
}

interface ActiveMeetingLiveMarkersBarProps {
  scopeKey: string;
  meetingId: string;
  slug: string;
  locale: 'vi' | 'en';
  copy: (typeof LIVE_MARKER_COPY)['vi'];
  legendId: string;
  noteInputId: string;
  className?: string | undefined;
}

function ActiveMeetingLiveMarkersBar({
  scopeKey,
  meetingId,
  slug,
  locale,
  copy,
  legendId,
  noteInputId,
  className,
}: ActiveMeetingLiveMarkersBarProps) {
  const notes = useQuery({
    ...orpc.meetings.results.notesGet.queryOptions({ input: { meetingId } }),
    ...READ_ONCE,
  });

  const [noteInput, setNoteInput] = useState('');
  const [activeMarkerId, setActiveMarkerId] = useState<LiveMarkerId>('decision');
  const [legendOpen, setLegendOpen] = useState(false);
  const [filter, setFilter] = useState<LiveMarkerFilter>('all');
  const [pendingCount, setPendingCount] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [lastError, setLastError] = useState<unknown>(null);
  const [sessionAppends, setSessionAppends] = useState<SessionMarkerAppend[]>([]);

  const noteInputRef = useRef(noteInput);
  noteInputRef.current = noteInput;
  const copyRef = useRef(copy);
  copyRef.current = copy;
  const mountedRef = useRef(true);
  const lastScopeRef = useRef(scopeKey);
  const queueRef = useRef<ScopedFifoQueue<MarkerAppendJob> | null>(null);

  const ensureQueue = useCallback((): ScopedFifoQueue<MarkerAppendJob> => {
    if (queueRef.current === null) {
      queueRef.current = createScopedFifoQueue<MarkerAppendJob, NotesAppended>({
        initialScopeKey: lastScopeRef.current,
        getCurrentScopeKey: () => {
          const snap = getRecorderSnapshot();
          return buildLiveMarkerScopeKey(snap.slug, snap.meetingId, getCacheEpoch(queryClient));
        },
        run: (job) =>
          orpc.meetings.notesAppend.call({
            meetingId: job.meetingId,
            elapsedSeconds: job.elapsedSeconds,
            text: job.appendText,
          }),
        onSuccess: (res, job) => {
          const line = formatLiveMarkerNoteLine(job.elapsedSeconds, job.appendText);
          const notesQueryKey = orpc.meetings.results.notesGet.queryKey({ input: { meetingId: job.meetingId } });
          queryClient.setQueryData<Notes>(notesQueryKey, (prev) => {
            if (prev === undefined) return undefined;
            return {
              meetingId: job.meetingId,
              body: appendLineToNotesBody(prev.body, line),
              updatedAt: res.updatedAt,
            };
          });
          dispatchMeetingLiveMarkerAppended({
            meetingId: job.meetingId,
            line,
            updatedAt: res.updatedAt,
          });
          if (!mountedRef.current) return;
          setSessionAppends((prev) => [...prev, { line, updatedAt: res.updatedAt }]);
          setLastError(null);
          setStatusMessage(copyRef.current.savedAnnouncement(job.markerLabel, job.timeLabel));
        },
        onError: (error) => {
          const isTooLong = hasLiveMarkerErrorCode(error, 'NOTES_TOO_LONG');
          if (mountedRef.current) {
            setLastError(error);
          }
          return isTooLong ? 'clear' : 'continue';
        },
        onStateChange: (nextState) => {
          if (mountedRef.current) {
            setPendingCount(nextState.pendingCount);
          }
        },
      });
    }
    return queueRef.current;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    ensureQueue();
    return () => {
      mountedRef.current = false;
      queueRef.current?.dispose();
      queueRef.current = null;
    };
  }, [ensureQueue]);

  // Reset FIFO queue and local state immediately whenever org, meeting, or cache epoch changes.
  useEffect(() => {
    if (lastScopeRef.current !== scopeKey) {
      lastScopeRef.current = scopeKey;
      queueRef.current?.reset(scopeKey);
      noteInputRef.current = '';
      setNoteInput('');
      setActiveMarkerId('decision');
      setLegendOpen(false);
      setFilter('all');
      setPendingCount(0);
      setStatusMessage('');
      setLastError(null);
      setSessionAppends([]);
    }
  }, [scopeKey]);

  const triggerMarker = useCallback(
    (markerId: LiveMarkerId) => {
      const snap = getRecorderSnapshot();
      const liveMeetingId = typeof snap.meetingId === 'string' ? snap.meetingId.trim() : '';
      const liveSlug = typeof snap.slug === 'string' ? snap.slug.trim() : '';
      if (
        (snap.phase !== 'recording' && snap.phase !== 'paused') ||
        liveMeetingId === '' ||
        liveMeetingId !== meetingId ||
        liveSlug !== slug.trim()
      ) {
        return;
      }
      const elapsedSeconds = clampMarkerElapsedSeconds(recorderElapsedMs());
      const def = getLiveMarkerDefinition(markerId);
      const rawNote = noteInputRef.current;
      const appendText = formatLiveMarkerAppendText(markerId, locale, rawNote);

      noteInputRef.current = '';
      setNoteInput('');
      setActiveMarkerId(markerId);
      setLastError(null);

      ensureQueue().enqueue({
        meetingId: liveMeetingId,
        elapsedSeconds,
        markerId,
        markerLabel: def.label[locale],
        timeLabel: formatMarkerClock(elapsedSeconds),
        appendText,
      });
    },
    [ensureQueue, locale, meetingId, slug],
  );

  const triggerMarkerRef = useRef(triggerMarker);
  triggerMarkerRef.current = triggerMarker;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onKeyDown = (event: KeyboardEvent) => {
      const matched = matchLiveMarkerShortcut(event);
      if (!matched) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      triggerMarkerRef.current(matched);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const combinedBody = useMemo(
    () => mergeNotesBodyWithSessionAppends(notes.data, sessionAppends),
    [notes.data, sessionAppends],
  );
  const allMarkers = useMemo(() => extractLiveMomentMarkers(combinedBody), [combinedBody]);
  const counts = useMemo(() => countLiveMomentMarkers(allMarkers), [allMarkers]);
  const effectiveFilter: LiveMarkerFilter =
    filter !== 'all' && counts[filter] === 0 ? 'all' : filter;
  const filteredMarkers = useMemo(
    () => filterLiveMomentMarkers(allMarkers, effectiveFilter),
    [allMarkers, effectiveFilter],
  );
  const hiddenCount = Math.max(0, filteredMarkers.length - MAX_RENDERED_LIVE_MARKERS);
  const visibleMarkers = useMemo(
    () => (hiddenCount > 0 ? filteredMarkers.slice(filteredMarkers.length - MAX_RENDERED_LIVE_MARKERS) : filteredMarkers),
    [filteredMarkers, hiddenCount],
  );

  const activeMarkerLabel = getLiveMarkerDefinition(activeMarkerId).label[locale];
  const errorText =
    lastError === null
      ? null
      : hasLiveMarkerErrorCode(lastError, 'NOTES_TOO_LONG')
        ? copy.notesTooLongError
        : errorMessage(lastError);

  return (
    <div
      className={`space-y-2.5 border-t border-border pt-3 ${className ?? ''}`.trim()}
      data-testid="live-markers-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">{copy.barTitle}</span>
          {pendingCount > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums" data-testid="live-markers-pending">
              {copy.savingCount(pendingCount)}
            </span>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-11 px-2 text-xs text-muted-foreground"
          aria-expanded={legendOpen}
          aria-controls={legendId}
          onClick={() => setLegendOpen((open) => !open)}
          data-testid="live-markers-legend-toggle"
        >
          {legendOpen ? copy.legendToggleHide : copy.legendToggleShow}
        </Button>
      </div>

      {legendOpen && (
        <div
          id={legendId}
          className="space-y-1.5 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
          data-testid="live-markers-legend"
        >
          <p className="font-medium text-foreground">{copy.legendHeading}</p>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {LIVE_MARKER_CATALOG.map((item) => (
              <li key={item.id} className="inline-flex items-center gap-1.5">
                <kbd className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs text-foreground">
                  {item.shortcut}
                </kbd>
                <span>{item.label[locale]}</span>
              </li>
            ))}
          </ul>
          <p>{copy.legendHint}</p>
        </div>
      )}

      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label={copy.chipsGroupLabel}
        data-testid="live-markers-chips"
      >
        {LIVE_MARKER_CATALOG.map((item) => {
          const isSelected = activeMarkerId === item.id;
          return (
            <Button
              key={item.id}
              type="button"
              size="sm"
              variant={isSelected ? 'secondary' : 'outline'}
              className={`min-h-11 gap-1.5 ${markerToneClass(item.id)}`}
              aria-keyshortcuts={item.shortcut}
              onClick={() => triggerMarker(item.id)}
              data-testid={`live-marker-btn-${item.id}`}
            >
              <span>{item.label[locale]}</span>
              <span className="font-mono text-xs text-muted-foreground" aria-hidden="true">
                {item.shortcut}
              </span>
            </Button>
          );
        })}
      </div>

      <div className="flex items-center gap-2">
        <Input
          id={noteInputId}
          type="text"
          className="min-h-11 text-sm"
          value={noteInput}
          maxLength={NOTES_APPEND_TEXT_MAX}
          aria-label={copy.noteInputLabel}
          placeholder={copy.noteInputPlaceholder(activeMarkerLabel)}
          onChange={(event) => {
            const nextValue = event.target.value;
            noteInputRef.current = nextValue;
            setNoteInput(nextValue);
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event) || event.repeat) return;
            if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
              event.preventDefault();
              if (sanitizeLiveMarkerText(noteInputRef.current) !== '') {
                triggerMarker(activeMarkerId);
              }
            }
          }}
          data-testid="live-markers-note-input"
        />
      </div>

      <p
        role="status"
        aria-live="polite"
        className={statusMessage !== '' ? 'text-xs text-muted-foreground' : 'sr-only'}
        data-testid="live-markers-status"
      >
        {statusMessage}
      </p>

      {errorText !== null && (
        <p role="alert" className="text-xs text-destructive" data-testid="live-markers-error">
          {errorText}
        </p>
      )}

      {allMarkers.length > 0 && (
        <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5" data-testid="live-markers-timeline">
          <p className="text-xs font-medium text-muted-foreground">{copy.timelineHeading}</p>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={copy.filterGroupLabel}
            data-testid="live-markers-filters"
          >
            <Button
              type="button"
              size="sm"
              variant={effectiveFilter === 'all' ? 'secondary' : 'outline'}
              className="min-h-11 text-xs"
              aria-pressed={effectiveFilter === 'all'}
              onClick={() => setFilter('all')}
              data-testid="live-markers-filter-all"
            >
              {copy.filterAll(counts.all)}
            </Button>
            {PARSED_LIVE_MARKER_CATEGORIES.map((category) => {
              const count = counts[category];
              if (count === 0) return null;
              const label = getParsedMarkerCategoryLabel(category, locale);
              const pressed = effectiveFilter === category;
              return (
                <Button
                  key={category}
                  type="button"
                  size="sm"
                  variant={pressed ? 'secondary' : 'outline'}
                  className="min-h-11 text-xs"
                  aria-pressed={pressed}
                  onClick={() => setFilter(category)}
                  data-testid={`live-markers-filter-${category}`}
                >
                  {copy.filterCategory(label, count)}
                </Button>
              );
            })}
          </div>
          {hiddenCount > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="live-markers-truncated">
              {copy.hiddenMarkersNotice(hiddenCount, visibleMarkers.length)}
            </p>
          )}
          <ul className="flex flex-wrap gap-1.5" data-testid="live-markers-list">
            {visibleMarkers.map((marker) => {
              const categoryLabel = getParsedMarkerCategoryLabel(marker.category, locale);
              return (
                <li
                  key={marker.id}
                  className={`inline-flex max-w-full items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs ${markerToneClass(marker.category)}`}
                  data-testid="live-marker-pill"
                  data-marker-category={marker.category}
                >
                  <span className="shrink-0 font-mono text-muted-foreground">{marker.timeLabel}</span>
                  <Badge variant="outline" className="shrink-0 text-xs">
                    {categoryLabel}
                  </Badge>
                  {marker.note !== '' && <span className="truncate text-foreground">{marker.note}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

export interface MeetingNotesMarkerStripProps {
  body: string;
  onSeek: (seconds: number) => void;
  resetKey?: string | undefined;
}

export function MeetingNotesMarkerStrip({ body, onSeek, resetKey }: MeetingNotesMarkerStripProps) {
  const locale = resolveLiveMarkerLocale(useLocale());
  const copy = LIVE_MARKER_COPY[locale];

  const [filter, setFilter] = useState<LiveMarkerFilter>('all');
  const lastResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (lastResetKeyRef.current !== resetKey) {
      lastResetKeyRef.current = resetKey;
      setFilter('all');
    }
  }, [resetKey]);

  const markers = useMemo(() => extractLiveMomentMarkers(body), [body]);
  const counts = useMemo(() => countLiveMomentMarkers(markers), [markers]);

  if (markers.length === 0) return null;

  const effectiveFilter: LiveMarkerFilter =
    filter !== 'all' && counts[filter] === 0 ? 'all' : filter;
  const filtered = filterLiveMomentMarkers(markers, effectiveFilter);
  const visible = filtered.slice(0, MAX_RENDERED_LIVE_MARKERS);
  const hiddenCount = Math.max(0, filtered.length - visible.length);

  return (
    <div
      className="space-y-2 rounded-md border border-border bg-muted/20 p-3 text-sm"
      data-testid="meeting-notes-marker-strip"
    >
      <p className="text-xs font-medium text-muted-foreground">{copy.postMeetingTitle}</p>
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label={copy.filterGroupLabel}
        data-testid="notes-marker-filters"
      >
        <Button
          type="button"
          size="sm"
          variant={effectiveFilter === 'all' ? 'secondary' : 'outline'}
          className="min-h-11 text-xs"
          aria-pressed={effectiveFilter === 'all'}
          onClick={() => setFilter('all')}
          data-testid="notes-marker-filter-all"
        >
          {copy.filterAll(counts.all)}
        </Button>
        {PARSED_LIVE_MARKER_CATEGORIES.map((category) => {
          const count = counts[category];
          if (count === 0) return null;
          const label = getParsedMarkerCategoryLabel(category, locale);
          const pressed = effectiveFilter === category;
          return (
            <Button
              key={category}
              type="button"
              size="sm"
              variant={pressed ? 'secondary' : 'outline'}
              className="min-h-11 text-xs"
              aria-pressed={pressed}
              onClick={() => setFilter(category)}
              data-testid={`notes-marker-filter-${category}`}
            >
              {copy.filterCategory(label, count)}
            </Button>
          );
        })}
      </div>
      {hiddenCount > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="notes-marker-truncated">
          {copy.postMeetingHiddenNotice(hiddenCount, visible.length)}
        </p>
      )}
      <div className="flex flex-wrap gap-1.5" data-testid="notes-marker-list">
        {visible.map((marker) => {
          const categoryLabel = getParsedMarkerCategoryLabel(marker.category, locale);
          return (
            <button
              key={marker.id}
              type="button"
              className={`inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5 text-left text-xs hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${markerToneClass(marker.category)}`}
              aria-label={copy.seekMarkerLabel(marker.timeLabel, categoryLabel, marker.note)}
              onClick={() => onSeek(marker.seconds)}
              data-testid="notes-marker-seek"
              data-marker-category={marker.category}
            >
              <span className="shrink-0 font-mono text-link underline underline-offset-2">{marker.timeLabel}</span>
              <Badge variant="outline" className="shrink-0 text-xs">
                {categoryLabel}
              </Badge>
              {marker.note !== '' && <span className="truncate text-foreground">{marker.note}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
