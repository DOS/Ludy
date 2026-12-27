// SPDX-License-Identifier: AGPL-3.0-only
// Recording HUD 1-click Live Moment Markers bar with Alt+1..5 hotkeys, module-level FIFO persistence queue,
// live timestamped timeline strip, and post-meeting MeetingNotes categorized playback jump strip (#12745).
// Self-contained VI/EN copy via useLocale(); works 100% with AI off; zero coworker chat drawers or buttons.
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  EMPTY_LIVE_MARKER_SESSION_SNAPSHOT,
  LIVE_MARKER_CATALOG,
  LIVE_MARKER_COPY,
  MAX_RENDERED_LIVE_MARKERS,
  PARSED_LIVE_MARKER_CATEGORIES,
  buildLiveMarkerScopeKey,
  clampMarkerElapsedSeconds,
  countLiveMomentMarkers,
  createLiveMarkerSessionManager,
  dispatchMeetingLiveMarkerAppended,
  extractLiveMomentMarkers,
  filterLiveMomentMarkers,
  formatLiveMarkerAppendText,
  formatMarkerClock,
  getLiveMarkerDefinition,
  getLiveScratchpadCoordinator,
  getParsedMarkerCategoryLabel,
  hasLiveMarkerErrorCode,
  liveMarkerToneClass,
  matchLiveMarkerShortcut,
  maxLiveMarkerNoteLength,
  mergeNotesBodyWithSessionAppends,
  registerLiveMarkerClearListener,
  resolveLiveMarkerLocale,
  sanitizeLiveMarkerText,
  type LiveMarkerFilter,
  type LiveMarkerId,
} from '../lib/meeting-live-markers.ts';
import { getRecorderSnapshot, recorderElapsedMs, subscribeRecorder } from '../lib/recording-controller.ts';
import { dismissToast, toast } from '../lib/toast.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const backgroundFailureToasts = new Map<string, number>();

function dismissBackgroundFailureToast(scopeKey: string): void {
  const existingId = backgroundFailureToasts.get(scopeKey);
  if (existingId !== undefined) {
    backgroundFailureToasts.delete(scopeKey);
    dismissToast(existingId);
  }
}

/**
 * Validates background draining strictly by tenant (`slug`) and `cacheEpoch` (which bumps on org switch and sign-out).
 * Intentionally does NOT reject when another meeting starts recording in the same org so meeting A's queued markers
 * finish draining cleanly; active-meeting fencing is enforced when enqueuing in `triggerMarker`.
 */
function isBackgroundMarkerScopeValid(scope: {
  readonly slug: string;
  readonly meetingId: string;
  readonly cacheEpoch: number;
}): boolean {
  if (getCacheEpoch(queryClient) !== scope.cacheEpoch) return false;
  const snap = getRecorderSnapshot();
  const snapSlug = typeof snap.slug === 'string' ? snap.slug.trim() : '';
  if (snapSlug !== '' && scope.slug !== '' && snapSlug !== scope.slug) return false;
  return true;
}

const liveMarkerSessionManager = createLiveMarkerSessionManager({
  isScopeValid: isBackgroundMarkerScopeValid,
  beforeAppend: async (job, opts) => {
    const coordinator = getLiveScratchpadCoordinator(job.meetingId);
    if (!coordinator) {
      return { release: () => undefined };
    }
    // Mark marker operation in flight BEFORE pre-append flush or retry probe starts so Stop/unmount
    // or a debounced autosave cannot race notesSave against notesAppend or retry deduplication.
    coordinator.setMarkerAppendInFlight(true);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      coordinator.setMarkerAppendInFlight(false);
    };
    const runFlush = async (): Promise<{
      readonly previousUpdatedAt?: string | null | undefined;
      readonly expectedBaseBody?: string | undefined;
      readonly skipRebase?: boolean | undefined;
    }> => {
      const flushed = await coordinator.flushBeforeMarkerAppend();
      if (flushed.dirtyFailed) {
        // Do NOT advance the server notes stamp while the scratchpad has an unsaved dirty draft that failed to flush;
        // surface the marker in failedJobs with Retry so user text is never orphaned into NOTES_STALE.
        throw flushed.error instanceof Error
          ? flushed.error
          : flushed.error ?? new Error('Scratchpad save failed before appending marker');
      }
      return flushed.ok
        ? {
            previousUpdatedAt: flushed.serverUpdatedAt ?? null,
            ...(typeof flushed.expectedBaseBody === 'string' ? { expectedBaseBody: flushed.expectedBaseBody } : {}),
          }
        : { skipRebase: true };
    };
    if (opts?.skipFlush) {
      const baseline = coordinator.readBaselineForMarkerAppend();
      return {
        ...(baseline.ok
          ? {
              previousUpdatedAt: baseline.serverUpdatedAt ?? null,
              expectedBaseBody: baseline.expectedBaseBody,
            }
          : { skipRebase: true }),
        flushDeferred: runFlush,
        release,
      };
    }
    try {
      const flushed = await runFlush();
      return { ...flushed, release };
    } catch (error) {
      release();
      throw error;
    }
  },
  runAppend: (job) =>
    orpc.meetings.notesAppend.call({
      meetingId: job.meetingId,
      elapsedSeconds: job.elapsedSeconds,
      text: job.appendText,
    }),
  verifyAppendedBody: async (job, expectedBody, expectedUpdatedAt) => {
    const notesGetCall = orpc.meetings.results.notesGet.call;
    if (typeof notesGetCall !== 'function') return false;
    const latest = await notesGetCall({ meetingId: job.meetingId });
    const latestBody = typeof latest?.body === 'string' ? latest.body : '';
    const latestUpdatedAt = typeof latest?.updatedAt === 'string' ? latest.updatedAt : null;
    return latestBody === expectedBody && latestUpdatedAt === expectedUpdatedAt;
  },
  checkAlreadyPersisted: async (job, expectedLine) => {
    const notesGetCall = orpc.meetings.results.notesGet.call;
    if (typeof notesGetCall !== 'function') return { persisted: false };
    const latest = await notesGetCall({ meetingId: job.meetingId });
    const latestBody = typeof latest?.body === 'string' ? latest.body : '';
    const latestUpdatedAt = typeof latest?.updatedAt === 'string' ? latest.updatedAt : null;
    if (latestUpdatedAt === null) return { persisted: false };
    if (job.baselineUpdatedAt) {
      const latestMs = Date.parse(latestUpdatedAt);
      const baseMs = Date.parse(job.baselineUpdatedAt);
      const isNewer =
        Number.isFinite(latestMs) && Number.isFinite(baseMs)
          ? latestMs > baseMs
          : latestUpdatedAt > job.baselineUpdatedAt;
      if (!isNewer) return { persisted: false };
    }
    const lines = latestBody.split('\n');
    return lines.includes(expectedLine) ? { persisted: true, updatedAt: latestUpdatedAt } : { persisted: false };
  },
  onAppended: (detail) => {
    dispatchMeetingLiveMarkerAppended(detail);
  },
  onDrainComplete: (scope) => {
    // Refresh authoritative (body, updatedAt) pair once after a write burst drains so we never stamp
    // a potentially stale cached body with a newer updatedAt and defeat NOTES_STALE protection.
    void queryClient.invalidateQueries({
      queryKey: orpc.meetings.results.notesGet.queryKey({ input: { meetingId: scope.meetingId } }),
    });
  },
  onBackgroundFailure: ({ scopeKey, failedCount, error, locale }) => {
    dismissBackgroundFailureToast(scopeKey);
    const copy = LIVE_MARKER_COPY[locale];
    const reason = hasLiveMarkerErrorCode(error, 'NOTES_TOO_LONG') ? copy.notesTooLongError : errorMessage(error);
    const message = copy.failedSummary(failedCount, reason);
    const toastId = toast(message, 'error', {
      action: {
        label: copy.retryFailed,
        run: () => {
          liveMarkerSessionManager.retryFailed(scopeKey);
        },
      },
    });
    backgroundFailureToasts.set(scopeKey, toastId);
  },
  onScopeRecovered: (scopeKey) => {
    dismissBackgroundFailureToast(scopeKey);
  },
});

registerLiveMarkerClearListener((clearedMeetingId) => {
  liveMarkerSessionManager.clearSessionAppendsForMeeting(clearedMeetingId);
});

/** Test-only reset for the module-level live marker FIFO session store and any open failure toasts. */
export function resetLiveMarkerSessionsForTests(): void {
  for (const scopeKey of Array.from(backgroundFailureToasts.keys())) {
    dismissBackgroundFailureToast(scopeKey);
  }
  liveMarkerSessionManager.clearAll();
}

interface MeetingLiveMarkersBarProps {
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
  const activeSlug = typeof recorder.slug === 'string' ? recorder.slug.trim() : '';

  if (activeMeetingId === null) return null;

  const cacheEpoch = getCacheEpoch(queryClient);
  const scopeKey = buildLiveMarkerScopeKey(activeSlug, activeMeetingId, cacheEpoch);

  return (
    <ActiveMeetingLiveMarkersBar
      key={scopeKey}
      scopeKey={scopeKey}
      meetingId={activeMeetingId}
      slug={activeSlug}
      cacheEpoch={cacheEpoch}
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
  cacheEpoch: number;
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
  cacheEpoch,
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

  const subscribeSession = useCallback(
    (listener: () => void) => liveMarkerSessionManager.subscribe(scopeKey, listener),
    [scopeKey],
  );
  const getSessionSnapshot = useCallback(
    () => liveMarkerSessionManager.getSnapshot(scopeKey),
    [scopeKey],
  );
  const session = useSyncExternalStore(
    subscribeSession,
    getSessionSnapshot,
    () => EMPTY_LIVE_MARKER_SESSION_SNAPSHOT,
  );

  const [noteInput, setNoteInput] = useState('');
  const [activeMarkerId, setActiveMarkerId] = useState<LiveMarkerId>('decision');
  const [legendOpen, setLegendOpen] = useState(false);
  const [filter, setFilter] = useState<LiveMarkerFilter>('all');

  const noteInputRef = useRef(noteInput);
  noteInputRef.current = noteInput;
  const notesUpdatedAtRef = useRef<string | null>(null);
  notesUpdatedAtRef.current = typeof notes.data?.updatedAt === 'string' ? notes.data.updatedAt : null;

  useEffect(() => {
    if (typeof notes.data?.updatedAt === 'string' && notes.data.updatedAt !== '') {
      liveMarkerSessionManager.acknowledgeServerUpdatedAt(scopeKey, notes.data.updatedAt);
    }
  }, [notes.data?.updatedAt, scopeKey]);

  useEffect(() => {
    liveMarkerSessionManager.pruneInvalidScopes();
    dismissBackgroundFailureToast(scopeKey);
    return () => {
      // If failed markers remain when Stop/unmount unmounts this bar, surface a persistent toast with Retry.
      queueMicrotask(() => {
        liveMarkerSessionManager.notifyBackgroundIfFailed(scopeKey);
      });
    };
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
        liveSlug !== slug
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

      liveMarkerSessionManager.enqueue({
        slug,
        meetingId: liveMeetingId,
        cacheEpoch,
        elapsedSeconds,
        markerId,
        markerLabel: def.label[locale],
        timeLabel: formatMarkerClock(elapsedSeconds),
        appendText,
        locale,
        baselineUpdatedAt: notesUpdatedAtRef.current,
      });
    },
    [cacheEpoch, locale, meetingId, slug],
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
    () => mergeNotesBodyWithSessionAppends(notes.data, session.sessionAppends),
    [notes.data, session.sessionAppends],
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
  const statusMessage =
    session.lastSaved !== null
      ? copy.savedAnnouncement(session.lastSaved.markerLabel, session.lastSaved.timeLabel)
      : '';
  const failedCount = session.failedJobs.length;
  const latestFailedError = failedCount > 0 ? session.failedJobs[failedCount - 1]?.error : null;
  const errorText =
    failedCount === 0
      ? null
      : copy.failedSummary(
          failedCount,
          hasLiveMarkerErrorCode(latestFailedError, 'NOTES_TOO_LONG')
            ? copy.notesTooLongError
            : errorMessage(latestFailedError),
        );

  return (
    <div
      className={`space-y-2.5 border-t border-border pt-3 ${className ?? ''}`.trim()}
      data-testid="live-markers-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">{copy.barTitle}</span>
          {session.pendingCount > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums" data-testid="live-markers-pending">
              {copy.savingCount(session.pendingCount)}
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
              className={`min-h-11 gap-1.5 ${liveMarkerToneClass(item.id)}`}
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
          maxLength={maxLiveMarkerNoteLength(locale)}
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
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          data-testid="live-markers-error"
        >
          <span className="min-w-0 flex-1">{errorText}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 text-xs"
              disabled={session.pendingCount > 0}
              onClick={() => liveMarkerSessionManager.retryFailed(scopeKey)}
              data-testid="live-markers-retry"
            >
              {copy.retryFailed}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 text-xs"
              onClick={() => liveMarkerSessionManager.dismissFailed(scopeKey)}
              data-testid="live-markers-dismiss-error"
            >
              {copy.dismissFailed}
            </Button>
          </div>
        </div>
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
                  className={`inline-flex max-w-full items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs ${liveMarkerToneClass(marker.category)}`}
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
