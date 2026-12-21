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

// Merges newly polled live lines by seq so afterSeq polling appends incrementally without duplicates.
export function mergeLiveLines(existing: readonly LiveLine[], incoming: readonly LiveLine[]): LiveLine[] {
  if (incoming.length === 0) return existing.slice();
  const bySeq = new Map<number, LiveLine>();
  for (const line of existing) bySeq.set(line.seq, line);
  for (const line of incoming) bySeq.set(line.seq, line);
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
  return <LivePane key={meetingId} meetingId={meetingId} />;
}

function LivePane({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.live');
  const common = useTranslations('common');
  const locale = resolveQuickTitleLocale(useLocale());
  const [searchQuery, setSearchQuery] = useState('');
  const [lastActionError, setLastActionError] = useState<unknown>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ target: 'transcript' | 'notes'; state: 'copied' | 'failed' } | null>(null);
  const copyMountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const actionSeqRef = useRef(0);
  const lastErrorRef = useRef<{ seq: number; source: 'tick' | 'action' } | null>(null);
  const cursorRef = useRef<{ meetingId: string; lines: LiveLine[]; lastSeq: number | null }>({
    meetingId,
    lines: [],
    lastSeq: null,
  });
  const activeMeetingIdRef = useRef<string | null>(meetingId);
  const tickInFlightRef = useRef(false);
  const tickStartedAtSeqRef = useRef(0);
  const notesInFlightRef = useRef(false);
  const notesStartedAtSeqRef = useRef(0);
  const startInFlightRef = useRef(false);
  const stopInFlightRef = useRef(false);
  const assembleInFlightRef = useRef(false);
  const gateRef = useRef<ReturnType<typeof createTickGate> | null>(null);
  const notesGateRef = useRef<ReturnType<typeof createTickGate> | null>(null);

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
    activeMeetingIdRef.current = meetingId;
    cursorRef.current = { meetingId, lines: [], lastSeq: null };
    tickInFlightRef.current = false;
    notesInFlightRef.current = false;
    startInFlightRef.current = false;
    stopInFlightRef.current = false;
    assembleInFlightRef.current = false;
    gateRef.current = null;
    notesGateRef.current = null;
    actionSeqRef.current += 1;
    lastErrorRef.current = null;
    setLastActionError(null);
    setSearchQuery('');
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyFeedback(null);
    return () => {
      if (activeMeetingIdRef.current === meetingId) {
        activeMeetingIdRef.current = null;
      }
    };
  }, [meetingId]);
  useEffect(() => {
    copyMountedRef.current = true;
    return () => {
      copyMountedRef.current = false;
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
      const sameMeeting = cursorRef.current.meetingId === meetingId;
      const afterSeq = sameMeeting ? cursorRef.current.lastSeq : null;
      const prevLines = sameMeeting ? cursorRef.current.lines : [];
      const next = await orpc.meetings.liveStatus.call(afterSeq === null ? { meetingId } : { meetingId, afterSeq }, { signal });
      const lines = afterSeq === null ? next.lines : mergeLiveLines(prevLines, next.lines);
      const lastSeq = next.nextAfterSeq !== undefined ? next.nextAfterSeq : contiguousLiveSeq(lines, afterSeq);
      if (!signal.aborted && activeMeetingIdRef.current === meetingId) {
        cursorRef.current = { meetingId, lines, lastSeq };
        clearActionErrorStartedAt(startedAtSeq, 'tick');
      }
      return { ...next, lines };
    },
    refetchInterval: (q) => (q.state.data && liveActive(q.state.data) ? LIVE_POLL_MS : false),
  });
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.liveStatus.key({ input: { meetingId } }) });
  }, [meetingId]);
  const tick = useMutation({
    mutationFn: async () => {
      let ran = false;
      try {
        ran = await (gateRef.current ??= createTickGate()).run(() => orpc.meetings.liveTick.call({ meetingId }));
        return ran;
      } catch (err) {
        tickInFlightRef.current = false;
        throw err;
      } finally {
        if (ran) tickInFlightRef.current = false;
      }
    },
    onSuccess: (ran) => {
      if (!ran) return;
      if (activeMeetingIdRef.current === meetingId) {
        clearActionErrorStartedAt(tickStartedAtSeqRef.current, 'tick');
      }
      refresh();
    },
    onError: (err) => {
      if (activeMeetingIdRef.current !== meetingId) return;
      recordActionError(err, 'tick');
    },
    onSettled: (ran, err) => {
      if (err || ran) tickInFlightRef.current = false;
    },
  });
  // The running notes are a call of their own, one at a time like the tick: the draft they write shows in the meeting's results, so those are refetched too.
  const notes = useMutation({
    mutationFn: async () => {
      let ran = false;
      try {
        ran = await (notesGateRef.current ??= createTickGate()).run(() => orpc.meetings.liveNotes.call({ meetingId }));
        return ran;
      } catch (err) {
        notesInFlightRef.current = false;
        throw err;
      } finally {
        if (ran) notesInFlightRef.current = false;
      }
    },
    onSuccess: (ran) => {
      if (!ran) return;
      if (activeMeetingIdRef.current === meetingId) {
        clearActionErrorStartedAt(notesStartedAtSeqRef.current);
      }
      refresh();
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input: { meetingId } }) });
    },
    onError: (err) => {
      if (activeMeetingIdRef.current !== meetingId) return;
      recordActionError(err, 'action');
    },
    onSettled: (ran, err) => {
      if (err || ran) notesInFlightRef.current = false;
    },
  });
  // The recorder's click joins the live pieces into the recording (#3126): the page then shows the recording, and the pane the result.
  const assemble = useMutation({
    mutationFn: async () => {
      try {
        return await assembleLivePieces(meetingId);
      } finally {
        assembleInFlightRef.current = false;
      }
    },
    onSuccess: () => {
      if (activeMeetingIdRef.current === meetingId) {
        clearActionError();
      }
      refresh();
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
    },
    onError: (err) => {
      if (activeMeetingIdRef.current !== meetingId) return;
      recordActionError(err, 'action');
    },
    onSettled: () => {
      assembleInFlightRef.current = false;
    },
  });
  const start = useMutation({
    mutationFn: async () => {
      try {
        return await orpc.meetings.liveStart.call({ meetingId });
      } finally {
        startInFlightRef.current = false;
      }
    },
    onSuccess: () => {
      if (activeMeetingIdRef.current === meetingId) {
        clearActionError();
      }
      refresh();
    },
    onError: (err) => {
      if (activeMeetingIdRef.current !== meetingId) return;
      recordActionError(err, 'action');
    },
    onSettled: () => {
      startInFlightRef.current = false;
    },
  });
  const stop = useMutation({
    mutationFn: async () => {
      try {
        return await orpc.meetings.liveStop.call({ meetingId });
      } finally {
        stopInFlightRef.current = false;
      }
    },
    onSuccess: () => {
      if (activeMeetingIdRef.current === meetingId) {
        clearActionError();
      }
      refresh();
    },
    onError: (err) => {
      if (activeMeetingIdRef.current !== meetingId) return;
      recordActionError(err, 'action');
    },
    onSettled: () => {
      stopInFlightRef.current = false;
    },
  });

  const triggerTick = useCallback(() => {
    if (tickInFlightRef.current || tick.isPending) return;
    tickStartedAtSeqRef.current = actionSeqRef.current;
    tickInFlightRef.current = true;
    tick.mutate();
  }, [tick.isPending, tick.mutate]);

  const triggerNotes = useCallback(
    (clearExistingError: boolean) => {
      if (notesInFlightRef.current || notes.isPending || stopInFlightRef.current || stop.isPending) return;
      if (clearExistingError) clearActionError();
      notesStartedAtSeqRef.current = actionSeqRef.current;
      notesInFlightRef.current = true;
      notes.mutate();
    },
    [clearActionError, notes.isPending, notes.mutate, stop.isPending],
  );

  const triggerStart = useCallback(() => {
    if (startInFlightRef.current || start.isPending) return;
    clearActionError();
    startInFlightRef.current = true;
    start.mutate();
  }, [clearActionError, start.isPending, start.mutate]);

  const triggerStop = useCallback(() => {
    if (stopInFlightRef.current || stop.isPending || notesInFlightRef.current || notes.isPending) return;
    clearActionError();
    stopInFlightRef.current = true;
    stop.mutate();
  }, [clearActionError, notes.isPending, stop.isPending, stop.mutate]);

  const triggerAssemble = useCallback(() => {
    if (assembleInFlightRef.current || assemble.isPending) return;
    clearActionError();
    assembleInFlightRef.current = true;
    assemble.mutate();
  }, [assemble.isPending, assemble.mutate, clearActionError]);

  const data = status.data;
  const active = data ? liveActive(data) : false;
  const rawLines = data?.lines;
  const filteredLines = useMemo(
    () => (rawLines ? filterLiveTranscriptLines(rawLines, searchQuery) : []),
    [rawLines, searchQuery],
  );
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
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
      const ok = await copyPlainText(text, clipboard);
      if (!copyMountedRef.current || copySeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopyFeedback({ target, state: 'copied' });
        copyTimerRef.current = setTimeout(() => {
          if (!copyMountedRef.current || copySeqRef.current !== seq) return;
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
  }, [active]);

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
            loading={status.isFetching}
            onClick={() => {
              if (!status.isFetching) void status.refetch();
            }}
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
  const gaps = (missing: number[]) => ({ count: String(missing.length), list: missing.slice(0, 20).join(', ') + (missing.length > 20 ? ', ...' : '') });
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
          <div role="status" className="space-y-1" data-testid="live-notice">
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
              <Button type="button" size="sm" loading={start.isPending} onClick={triggerStart} data-testid="live-start">
                {t('start')}
              </Button>
            )}
            {active && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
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
                  loading={stop.isPending}
                  disabled={notes.isPending}
                  onClick={triggerStop}
                  data-testid="live-stop"
                >
                  {t('stop')}
                </Button>
              </>
            )}
          </div>
        )}
        {(view !== 'none' || assemble.data) && (
          <div role="status" className="space-y-2 rounded-md border p-3" data-testid="live-assemble">
            <p className="font-medium">{t('assemble.title')}</p>
            {assemble.data ? (
              <>
                <p>{t('assemble.done', { pieces: String(assemble.data.pieces), length: clock(assemble.data.lengthSeconds) })}</p>
                {assemble.data.missing.length > 0 && <p data-testid="live-assemble-gaps">{t('assemble.doneGaps', gaps(assemble.data.missing))}</p>}
              </>
            ) : view === 'offer' ? (
              <>
                <p>{t('assemble.offer', { pieces: String(data.assemble.pieces) })}</p>
                {data.assemble.missing.length > 0 && <p data-testid="live-assemble-gaps">{t('assemble.gaps', gaps(data.assemble.missing))}</p>}
                <p className="text-xs text-muted-foreground">{t('assemble.lateUpload')}</p>
                <Button type="button" size="sm" loading={assemble.isPending} onClick={triggerAssemble} data-testid="live-assemble-button">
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
                    <span className="font-mono text-xs text-muted-foreground" title={t('lineTime', { start: clock(line.startSeconds), end: clock(line.endSeconds) })}>
                      {clock(line.startSeconds)}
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
