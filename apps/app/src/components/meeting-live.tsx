// SPDX-License-Identifier: AGPL-3.0-only
// The live pane of a meeting being recorded (L4a-2, #3110, ADR-0052): the recorder's own Vy transcribes the pieces uploaded while recording and the page shows
// them as a draft that the full transcript replaces. Shown only to the recorder of a meeting that opted into live notes. One ticker copies finished windows and
// starts the next; it never overlaps itself. Whatever happens here (no AI, no budget, an error) the recording itself is not affected.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { LiveAssembleState, LiveLine, LiveStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { assembleLivePieces, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import { resolveQuickTitleLocale } from '../lib/meeting-quick-title.ts';
import {
  extractRunningVyNotes,
  filterLiveTranscriptLines,
  formatLiveTranscriptPlainText,
  formatRunningVyNotesPlainText,
} from '../lib/meeting-record-workbench.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import { copyPlainText } from '../lib/open-actions-filters.ts';

// The cadence of the status poll and of the tick, in milliseconds, and of the running notes (ADR-0052: every five minutes, or on the recorder's click).
export const LIVE_POLL_MS = 10_000;
export const LIVE_NOTES_MS = 5 * 60_000;
const COPY_RESET_MS = 2_000;

// What the pane says about the state: a message key under `meetings.live` and the code, when the server stopped it.
export type LiveNotice = { key: 'notEnabled' | 'budget' | 'aiStopped' | 'otherStopped'; code: string | null } | null;

const LIVE_FAILURE_CODES = [
  'TRANSCRIBE_TIMEOUT',
  'TRANSCRIBE_RATE_LIMIT',
  'TRANSCRIBE_UNAVAILABLE',
  'TRANSCRIBE_NETWORK',
  'TRANSCRIBE_AUTH',
  'TRANSCRIBE_INVALID_REQUEST',
  'TRANSCRIBE_INVALID_RESPONSE',
  'TRANSCRIBE_FAILED',
  'TRANSCRIPT_EMPTY',
  'TRANSCRIPT_TOO_LONG',
  'TRANSCRIPT_RESULT_INVALID',
  'MEDIA_KEY_SHREDDED',
  'MEDIA_KEY_UNAVAILABLE',
  'AUDIO_NOT_FOUND',
  'MEETING_NO_AUDIO',
  'MEETING_NOT_FOUND',
  'VY_NOT_ALLOWED',
  'FORBIDDEN',
  'NOT_A_MEMBER',
  'MEMBER_NOT_ACTIVE',
  'AGENT_FORBIDDEN',
  'AGENT_NOT_ACTIVE',
  'AGENT_NOT_MEMBER_VY',
  'AGENT_RUN_NOT_LIVE',
  'TENANT_NOT_ACTIVE',
  'LIVE_NO_AUDIO',
  'LIVE_CLOSED',
  'LIVE_NOTES_NOT_ENABLED',
] as const;

export const liveFailureCodeOf = (code: string | null): (typeof LIVE_FAILURE_CODES)[number] | 'default' =>
  LIVE_FAILURE_CODES.find((c) => c === code) ?? 'default';

export function liveNotice(status: Pick<LiveStatus, 'enabled' | 'state' | 'errorCode'>): LiveNotice {
  if (!status.enabled) return { key: 'notEnabled', code: null };
  if (status.errorCode === 'AI_BUDGET_EXHAUSTED') return { key: 'budget', code: null };
  if (status.errorCode === 'AI_STOPPED') return { key: 'aiStopped', code: null };
  // The recorder's own stop is not a failure.
  if (status.errorCode === 'RUN_CANCELLED') return null;
  if (status.errorCode) return { key: 'otherStopped', code: status.errorCode };
  return null;
}

// Whether the pane polls and ticks: not before it started, and not once stopped.
export function liveActive(status: Pick<LiveStatus, 'enabled' | 'state'>): boolean {
  return status.enabled && (status.state === 'running' || status.state === 'waiting');
}

// One call at a time: a tick asked for while another is in flight is dropped (returns false), so two windows are never copied or started at once.
export function createTickGate(): { run(call: () => Promise<unknown>): Promise<boolean> } {
  let inFlight = false;
  return {
    async run(call) {
      if (inFlight) return false;
      inFlight = true;
      try {
        await call();
      } finally {
        inFlight = false;
      }
      return true;
    },
  };
}

// What the recording-not-uploaded box shows: nothing while the final recording may still arrive (during and after the meeting, until the longest recording time has passed),
// nothing when there are no pieces or the recording exists (an expired meeting that kept its recording has no pieces left); the offer when the pieces can be joined; the reason
// when they cannot: no first piece, or the audio period ended while pieces were still kept.
export type AssembleView = 'none' | 'offer' | 'first_piece_missing' | 'expired';
export function assembleView(state: LiveAssembleState): AssembleView {
  if (state.available) return 'offer';
  if ((state.reason === 'first_piece_missing' || state.reason === 'expired') && state.pieces > 0) return state.reason;
  return 'none';
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

// A length or a position in seconds as the clock shows it; a value that is no time reads as the start.
const safeClock = (seconds: number): string => clock(Number.isFinite(seconds) && seconds >= 0 ? seconds : 0);

const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/gu;
// Controls, lone surrogates and the direction marks that can show a text in another order than it was said. Joiners stay: some emoji and scripts need them.
const UNSAFE_CHARS = /[\p{Cc}\p{Cs}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** A live line as it is shown: on one line, without control or direction characters, one form per letter (NFC). */
export function liveLineText(text: unknown): string {
  return typeof text === 'string' ? text.replace(LINE_BREAKS, ' ').replace(UNSAFE_CHARS, '').normalize('NFC') : '';
}

/** The missing pieces as the message names them, the first 20 in full; null when none is missing. */
export function liveGaps(missing: readonly number[]): { count: string; list: string } | null {
  const numbers = Array.isArray(missing) ? missing.filter(isCount) : [];
  if (numbers.length === 0) return null;
  return { count: String(numbers.length), list: numbers.slice(0, 20).join(', ') + (numbers.length > 20 ? ', ...' : '') };
}

// Merges newly polled live lines by seq so afterSeq polling appends incrementally without duplicates. A line without a usable seq has no place in the order and is dropped.
export function mergeLiveLines(existing: readonly LiveLine[], incoming: readonly LiveLine[]): LiveLine[] {
  const bySeq = new Map<number, LiveLine>();
  for (const lines of [existing, incoming]) {
    if (!Array.isArray(lines)) continue;
    for (const line of lines as readonly LiveLine[]) if (isCount(line?.seq)) bySeq.set(line.seq, line);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

// Fallback contiguous watermark when server nextAfterSeq is absent: stops before any seq gap so unfilled lines are never skipped.
function contiguousLiveSeq(lines: readonly LiveLine[], floor: number | null): number | null {
  let cursor = floor;
  let expected = (floor ?? -1) + 1;
  for (const line of lines) {
    if (line.seq < expected) continue;
    if (line.seq > expected) break;
    cursor = line.seq;
    expected += 1;
  }
  return cursor;
}

export function MeetingLive({ meetingId, liveNotes, isRecorder }: { meetingId: string; liveNotes: boolean; isRecorder: boolean }) {
  if (!liveNotes || !isRecorder) return null;
  // Another meeting or org is a new pane: its cursor, errors, search, timers and locks start over, and what is still in flight for the old one finds no state to write to.
  const orgScope = readOrgScope();
  const scopeKey = `${orgScope}:${meetingId}`;
  return <LivePane key={scopeKey} meetingId={meetingId} orgScope={orgScope} scopeKey={scopeKey} />;
}

function readOrgScope(): string {
  return (readLiveOrgSlug() ?? '').trim();
}

function LivePane({ meetingId, orgScope, scopeKey }: { meetingId: string; orgScope: string; scopeKey: string }) {
  const t = useTranslations('meetings.live');
  const common = useTranslations('common');
  const locale = resolveQuickTitleLocale(useLocale());
  const [searchQuery, setSearchQuery] = useState('');
  const [lastActionError, setLastActionError] = useState<unknown>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ target: 'transcript' | 'notes'; state: 'copied' | 'failed' } | null>(null);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const actionSeqRef = useRef(0);
  const lastErrorRef = useRef<{ seq: number; source: 'tick' | 'action' } | null>(null);
  const cursorRef = useRef<{ lines: LiveLine[]; lastSeq: number | null }>({ lines: [], lastSeq: null });
  const tickInFlightRef = useRef(false);
  const tickStartedAtSeqRef = useRef(0);
  const notesInFlightRef = useRef(false);
  const notesStartedAtSeqRef = useRef(0);
  // Start, stop and join exclude each other from the click itself: `isPending` is true only after the next render. Released once, when the request settled.
  const actionInFlightRef = useRef<'start' | 'stop' | 'assemble' | null>(null);
  const retryInFlightRef = useRef(false);
  const gateRef = useRef<ReturnType<typeof createTickGate> | null>(null);
  const notesGateRef = useRef<ReturnType<typeof createTickGate> | null>(null);

  // The API names the org at the time of the call, so an answer is checked against the org now, not only against the pane still being there.
  const sameOrg = useCallback(() => readOrgScope() === orgScope, [orgScope]);
  const isCurrent = useCallback(() => mountedRef.current && sameOrg(), [sameOrg]);

  const recordActionError = useCallback((err: unknown, source: 'tick' | 'action') => {
    lastErrorRef.current = { seq: ++actionSeqRef.current, source };
    setLastActionError(err);
  }, []);
  const clearActionError = useCallback(() => {
    lastErrorRef.current = null;
    setLastActionError(null);
  }, []);
  const clearActionErrorStartedAt = useCallback((startedAtSeq: number, onlySource?: 'tick') => {
    const current = lastErrorRef.current;
    if (current !== null && startedAtSeq >= current.seq && (!onlySource || current.source === onlySource)) {
      lastErrorRef.current = null;
      setLastActionError(null);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);
  const cachedResults = useQuery({
    ...orpc.meetings.results.get.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const baseQuery = orpc.meetings.liveStatus.queryOptions({ input: { meetingId } });
  const status = useQuery({
    ...baseQuery,
    queryFn: async ({ signal }) => {
      const startedAtSeq = actionSeqRef.current;
      const { lastSeq: afterSeq, lines: prevLines } = cursorRef.current;
      const next = await orpc.meetings.liveStatus.call(afterSeq === null ? { meetingId } : { meetingId, afterSeq }, { signal });
      const lines = mergeLiveLines(afterSeq === null ? [] : prevLines, next.lines);
      const lastSeq = next.nextAfterSeq === null || isCount(next.nextAfterSeq) ? next.nextAfterSeq : contiguousLiveSeq(lines, afterSeq);
      if (!signal.aborted && isCurrent()) {
        cursorRef.current = { lines, lastSeq };
        clearActionErrorStartedAt(startedAtSeq, 'tick');
      }
      return { ...next, lines };
    },
    refetchInterval: (q) => (q.state.data && liveActive(q.state.data) ? LIVE_POLL_MS : false),
  });
  // Every refresh names this meeting, so it is right after the pane is gone too; in another org there is nothing of this meeting to refresh.
  const refresh = useCallback(() => {
    if (!sameOrg()) return;
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.liveStatus.key({ input: { meetingId } }) });
  }, [meetingId, sameOrg]);
  const tick = useMutation({
    mutationFn: () => (gateRef.current ??= createTickGate()).run(() => orpc.meetings.liveTick.call({ meetingId })),
    onSuccess: (ran) => {
      if (!ran) return;
      if (isCurrent()) clearActionErrorStartedAt(tickStartedAtSeqRef.current, 'tick');
      refresh();
    },
    onError: (err) => {
      if (isCurrent()) recordActionError(err, 'tick');
    },
    onSettled: () => {
      tickInFlightRef.current = false;
    },
  });
  // The running notes are a call of their own, one at a time like the tick: the draft they write shows in the meeting's results, so those are refetched too.
  const notes = useMutation({
    mutationFn: () => (notesGateRef.current ??= createTickGate()).run(() => orpc.meetings.liveNotes.call({ meetingId })),
    onSuccess: (ran) => {
      if (!ran) return;
      if (isCurrent()) clearActionErrorStartedAt(notesStartedAtSeqRef.current);
      refresh();
      if (sameOrg()) void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input: { meetingId } }) });
    },
    onError: (err) => {
      if (isCurrent()) recordActionError(err, 'action');
    },
    onSettled: () => {
      notesInFlightRef.current = false;
    },
  });
  const onActionSuccess = () => {
    if (isCurrent()) clearActionError();
    refresh();
  };
  const onActionError = (err: unknown) => {
    if (isCurrent()) recordActionError(err, 'action');
  };
  const releaseAction = () => {
    actionInFlightRef.current = null;
  };
  // The recorder's click joins the live pieces into the recording (#3126): the page then shows the recording, and the pane the result.
  const assemble = useMutation({
    mutationFn: () => assembleLivePieces(meetingId),
    onSuccess: () => {
      onActionSuccess();
      if (!sameOrg()) return;
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
    },
    onError: onActionError,
    onSettled: releaseAction,
  });
  const start = useMutation({
    mutationFn: () => orpc.meetings.liveStart.call({ meetingId }),
    onSuccess: onActionSuccess,
    onError: onActionError,
    onSettled: releaseAction,
  });
  const stop = useMutation({
    mutationFn: () => orpc.meetings.liveStop.call({ meetingId }),
    onSuccess: onActionSuccess,
    onError: onActionError,
    onSettled: releaseAction,
  });

  const triggerTick = useCallback(() => {
    if (tickInFlightRef.current || !isCurrent()) return;
    tickStartedAtSeqRef.current = actionSeqRef.current;
    tickInFlightRef.current = true;
    tick.mutate();
  }, [isCurrent, tick.mutate]);

  const triggerNotes = useCallback(
    (clearExistingError: boolean) => {
      // Joining the pieces does not hold the notes back; starting or stopping does.
      if (notesInFlightRef.current || actionInFlightRef.current === 'start' || actionInFlightRef.current === 'stop' || !isCurrent()) return;
      if (clearExistingError) clearActionError();
      notesStartedAtSeqRef.current = actionSeqRef.current;
      notesInFlightRef.current = true;
      notes.mutate();
    },
    [clearActionError, isCurrent, notes.mutate],
  );

  const triggerAction = (action: 'start' | 'stop' | 'assemble', mutate: () => void) => {
    if (actionInFlightRef.current !== null || (action === 'stop' && notesInFlightRef.current) || !isCurrent()) return;
    clearActionError();
    actionInFlightRef.current = action;
    mutate();
  };

  const triggerRetry = () => {
    if (retryInFlightRef.current || status.isFetching || !isCurrent()) return;
    retryInFlightRef.current = true;
    void status.refetch().finally(() => {
      retryInFlightRef.current = false;
    });
  };

  const data = status.data;
  const active = data ? liveActive(data) : false;
  const rawLines = data?.lines;
  const shownLines = useMemo(() => (rawLines ?? []).map((line) => ({ ...line, text: liveLineText(line.text) })), [rawLines]);
  const filteredLines = useMemo(() => filterLiveTranscriptLines(shownLines, searchQuery), [shownLines, searchQuery]);
  const transcriptCopyText = useMemo(
    () => formatLiveTranscriptPlainText(filteredLines),
    [filteredLines],
  );
  const runningVyNotesText = useMemo(
    () =>
      data?.notesUpdatedAt
        ? formatRunningVyNotesPlainText(extractRunningVyNotes(cachedResults.data), locale)
        : '',
    [data?.notesUpdatedAt, cachedResults.data, locale],
  );
  const handleCopy = (target: 'transcript' | 'notes', text: string) => {
    if (text === '') return;
    const seq = ++copySeqRef.current;
    void (async () => {
      let ok = false;
      try {
        // Reading the clipboard itself throws in some embedded browsers.
        ok = await copyPlainText(text, typeof navigator === 'undefined' ? undefined : navigator.clipboard);
      } catch {
        ok = false;
      }
      if (!isCurrent() || copySeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopyFeedback({ target, state: 'copied' });
        copyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || copySeqRef.current !== seq) return;
          setCopyFeedback(null);
          copyTimerRef.current = null;
        }, COPY_RESET_MS);
      } else {
        setCopyFeedback({ target, state: 'failed' });
      }
    })();
  };
  const tickRef = useRef(triggerTick);
  const notesRef = useRef(() => triggerNotes(false));
  useEffect(() => {
    tickRef.current = triggerTick;
    notesRef.current = () => triggerNotes(false);
  }, [triggerTick, triggerNotes]);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => tickRef.current(), LIVE_POLL_MS);
    const notesId = setInterval(() => notesRef.current(), LIVE_NOTES_MS);
    return () => {
      clearInterval(id);
      clearInterval(notesId);
    };
  }, [active, scopeKey]);

  if (!data) {
    if (!status.error) return null;
    return (
      <Card data-testid="live-pane">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
          </div>
          <CardDescription className="text-xs text-muted-foreground">{t('draftNote')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <ErrorText>{errorMessage(status.error)}</ErrorText>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={status.isFetching}
            onClick={triggerRetry}
            data-testid="live-retry"
          >
            {common('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  }
  const notice = liveNotice(data);
  const error = status.error ?? lastActionError;
  const view = assembleView(data.assemble);
  const offerGaps = liveGaps(data.assemble.missing);
  const doneGaps = assemble.data ? liveGaps(assemble.data.missing) : null;
  return (
    <Card data-testid="live-pane">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
          {data.enabled && <Badge variant="outline">{t(`states.${data.state}`)}</Badge>}
        </div>
        <CardDescription className="text-xs text-muted-foreground">{t('draftNote')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {notice && (
          <div role="status" aria-live="polite" className="space-y-1" data-testid="live-notice">
            <p className="font-medium">{t(notice.key)}</p>
            {notice.code && <p className="text-xs text-muted-foreground">{t(`codes.${liveFailureCodeOf(notice.code)}`)}</p>}
            <p className="text-xs text-muted-foreground">{t('recordingContinues')}</p>
          </div>
        )}
        {error !== null && error !== undefined && <ErrorText>{errorMessage(error)}</ErrorText>}
        {data.enabled && <p className="text-xs text-muted-foreground" data-testid="live-page-open">{t('pageOpen')}</p>}
        {data.enabled && (
          <div className="flex flex-wrap gap-2">
            {(data.state === 'off' || data.state === 'stopped') && (
              <Button
                type="button"
                size="sm"
                className="max-md:min-h-11"
                loading={start.isPending}
                disabled={assemble.isPending}
                onClick={() => triggerAction('start', start.mutate)}
                data-testid="live-start"
              >
                {t('start')}
              </Button>
            )}
            {active && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  loading={notes.isPending}
                  disabled={stop.isPending}
                  onClick={() => triggerNotes(true)}
                  data-testid="live-notes-now"
                >
                  {t('notesNow')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  loading={stop.isPending}
                  disabled={notes.isPending || assemble.isPending}
                  onClick={() => triggerAction('stop', stop.mutate)}
                  data-testid="live-stop"
                >
                  {t('stop')}
                </Button>
              </>
            )}
          </div>
        )}
        {(view !== 'none' || assemble.data) && (
          <div role="status" aria-live="polite" className="space-y-2 rounded-md border p-3" data-testid="live-assemble">
            <p className="font-medium">{t('assemble.title')}</p>
            {assemble.data ? (
              <>
                <p>{t('assemble.done', { pieces: String(assemble.data.pieces), length: safeClock(assemble.data.lengthSeconds) })}</p>
                {doneGaps && <p data-testid="live-assemble-gaps">{t('assemble.doneGaps', doneGaps)}</p>}
              </>
            ) : view === 'offer' ? (
              <>
                <p>{t('assemble.offer', { pieces: String(data.assemble.pieces) })}</p>
                {offerGaps && <p data-testid="live-assemble-gaps">{t('assemble.gaps', offerGaps)}</p>}
                <p className="text-xs text-muted-foreground">{t('assemble.lateUpload')}</p>
                <Button
                  type="button"
                  size="sm"
                  className="max-md:min-h-11"
                  loading={assemble.isPending}
                  disabled={start.isPending || stop.isPending}
                  onClick={() => triggerAction('assemble', assemble.mutate)}
                  data-testid="live-assemble-button"
                >
                  {t('assemble.button')}
                </Button>
              </>
            ) : (
              view !== 'none' && <p className="text-xs text-muted-foreground">{t(`assemble.reasons.${view}`)}</p>
            )}
          </div>
        )}
        {data.enabled && data.lines.length === 0 && <p className="text-xs text-muted-foreground">{t('empty')}</p>}
        {((data.enabled && data.lines.length > 0) || runningVyNotesText !== '') && (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('copy.groupLabel')} data-testid="live-copy-actions">
            {data.enabled && data.lines.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                disabled={transcriptCopyText === ''}
                onClick={() => handleCopy('transcript', transcriptCopyText)}
                data-testid="live-copy-transcript"
              >
                {copyFeedback?.target === 'transcript' && copyFeedback.state === 'copied'
                  ? t('copy.copied')
                  : t('copy.transcript')}
              </Button>
            )}
            {runningVyNotesText !== '' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                onClick={() => handleCopy('notes', runningVyNotesText)}
                data-testid="live-copy-notes"
              >
                {copyFeedback?.target === 'notes' && copyFeedback.state === 'copied'
                  ? t('copy.copied')
                  : t('copy.notes')}
              </Button>
            )}
            <span
              role="status"
              aria-live="polite"
              className={copyFeedback?.state === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
              data-testid="live-copy-status"
            >
              {copyFeedback === null
                ? ''
                : copyFeedback.state === 'failed'
                  ? t('copy.failed')
                  : copyFeedback.target === 'notes'
                    ? t('copy.notesCopied')
                    : t('copy.transcriptCopied')}
            </span>
          </div>
        )}
        {data.enabled && data.lines.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-2" data-testid="live-search-bar">
              <Input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !isImeComposing(e) && searchQuery !== '') {
                    e.preventDefault();
                    setSearchQuery('');
                  }
                }}
                placeholder={t('search.placeholder')}
                aria-label={t('search.label')}
                className="min-w-0 flex-1 max-md:min-h-11"
                data-testid="live-search-input"
              />
              {searchQuery !== '' && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  aria-label={t('search.clearAria')}
                  onClick={() => setSearchQuery('')}
                  data-testid="live-search-clear"
                >
                  {t('search.clear')}
                </Button>
              )}
              <span
                role="status"
                aria-live="polite"
                className={searchQuery.trim() !== '' ? 'text-xs text-muted-foreground tabular-nums' : 'sr-only'}
                data-testid="live-search-count"
              >
                {searchQuery.trim() !== ''
                  ? t('search.matchCount', { matched: String(filteredLines.length), total: String(data.lines.length) })
                  : ''}
              </span>
            </div>
            {filteredLines.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="live-search-empty">
                {t('search.noMatches')}
              </p>
            ) : (
              <ul className="divide-y" data-testid="live-lines">
                {filteredLines.map((line) => (
                  <li key={line.id} className="space-y-1 py-2" data-testid="live-line">
                    <span className="font-mono text-xs text-muted-foreground" title={t('lineTime', { start: safeClock(line.startSeconds), end: safeClock(line.endSeconds) })}>
                      {safeClock(line.startSeconds)}
                    </span>
                    <p>{line.text}</p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
