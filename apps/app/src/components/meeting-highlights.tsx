// SPDX-License-Identifier: AGPL-3.0-only
// Highlights on a meeting's page (#4819, #9701): the list of marks the caller may read, with All/Mine scope filter,
// 1-click chronological bulk copy, per-highlight jump/copy/remove, and (for the recorder only) 1-click "Save to my notes"
// with basedOn optimistic concurrency and NOTES_BODY_MAX enforcement. A mark holds no text: the lines come from the
// transcript query cache already read on the page, so a redacted line stays redacted and everything works with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { NOTES_BODY_MAX, type Highlight } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { cleanTranscriptText, clock } from './meeting-transcript.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import {
  appendHighlightLinesToNotes,
  copyText,
  countHighlightsByScope,
  filterHighlightsByScope,
  formatHighlightBullets,
  formatHighlightNoteLine,
  linesOf,
  type HighlightScope,
} from '../lib/highlights.ts';
import { copyTranscriptQuote } from '../lib/transcript-search.ts';
import {
  buildInternalClipUrl,
  formatClipTimestamp,
  resolveHighlightClipRange,
  type ActiveMeetingClip,
} from '../lib/meeting-clips.ts';
import { PlayIcon } from './meeting-ux-icons.tsx';
import { MarkError, useHighlights } from './meeting-line-marks.tsx';

// The same query, with the same cache entry, as the transcript panel: a sensitive read that leaves one audit row, so no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
// The lines of a mark shown in the list before "and N more".
const SHOWN_LINES = 3;

const MAX_ERROR_DEPTH = 6;
const MAX_ERROR_NODES = 32;
const ERROR_WRAPPER_KEYS = ['data', 'cause', 'error', 'response'] as const;

type OrgFence = {
  orgScope: string;
  cacheEpoch: number;
};

function readOrgScope(): string {
  const live = readLiveOrgSlug();
  const slug = live !== undefined ? live : getCurrentOrg();
  return typeof slug === 'string' ? slug.trim() : '';
}

function captureOrgFence(): OrgFence {
  return {
    orgScope: readOrgScope(),
    cacheEpoch: getCacheEpoch(queryClient),
  };
}

function isSameOrgFence(origin: OrgFence): boolean {
  return readOrgScope() === origin.orgScope && getCacheEpoch(queryClient) === origin.cacheEpoch;
}

const refreshMeetingHighlights = (targetMeetingId: string, origin: OrgFence) => {
  if (!isSameOrgFence(origin)) return;
  return queryClient.invalidateQueries({
    queryKey: orpc.meetings.highlight.list.queryOptions({ input: { meetingId: targetMeetingId } }).queryKey,
  });
};

const refreshMeetingNotes = (targetMeetingId: string, origin: OrgFence) => {
  if (!isSameOrgFence(origin)) return;
  void queryClient.invalidateQueries({
    queryKey: orpc.meetings.results.notesGet.queryOptions({ input: { meetingId: targetMeetingId } }).queryKey,
  });
  void queryClient.invalidateQueries({
    queryKey: orpc.meetings.notesMinutes.status.queryOptions({ input: { meetingId: targetMeetingId } }).queryKey,
  });
};

const refreshMeetingNotesOnly = (targetMeetingId: string, origin: OrgFence) => {
  if (!isSameOrgFence(origin)) return;
  void queryClient.invalidateQueries({
    queryKey: orpc.meetings.results.notesGet.queryOptions({ input: { meetingId: targetMeetingId } }).queryKey,
  });
};

function readFieldSafely(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeErrorMessage(err: unknown): string {
  try {
    return errorMessage(err);
  } catch {
    return errorMessage(null);
  }
}

/** Detects NOTES_STALE across direct and nested oRPC data/cause/error/response wrappers with bounded depth and getter safety. */
export function isNotesStaleError(error: unknown): boolean {
  if (typeof error === 'string') return error.trim() === 'NOTES_STALE';
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false;
  const seen = new Set<object>();
  const queue: Array<{ node: object; depth: number }> = [{ node: error, depth: 0 }];
  for (let head = 0; head < queue.length && seen.size < MAX_ERROR_NODES; head += 1) {
    const current = queue[head]!;
    if (seen.has(current.node)) continue;
    seen.add(current.node);

    const code = readFieldSafely(current.node, 'code');
    if (typeof code === 'string' && code.trim() === 'NOTES_STALE') return true;
    const message = readFieldSafely(current.node, 'message');
    if (typeof message === 'string' && message.trim() === 'NOTES_STALE') return true;

    if (current.depth >= MAX_ERROR_DEPTH) continue;
    for (const key of ERROR_WRAPPER_KEYS) {
      const child = readFieldSafely(current.node, key);
      if (typeof child === 'string' && child.trim() === 'NOTES_STALE') return true;
      if (child !== null && (typeof child === 'object' || typeof child === 'function') && !seen.has(child)) {
        queue.push({ node: child, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

function safeHighlightSecond(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value === 0 ? 0 : value;
}

function cleanHighlightDisplayText(value: unknown): string {
  return typeof value === 'string' ? cleanTranscriptText(value) : '';
}

function cleanSingleLineText(value: unknown): string {
  return typeof value === 'string' ? cleanTranscriptText(value).replace(/\s+/gu, ' ') : '';
}

type SaveNotesFeedback =
  | { highlightId: string; kind: 'saved' | 'alreadySaved' | 'tooLong' | 'stale' }
  | { highlightId: string; kind: 'error'; message: string };

type SaveNotesOutcome =
  | { kind: 'saved'; highlightId: string; body: string; updatedAt: string | null }
  | { kind: 'alreadySaved' | 'tooLong' | 'empty' | 'aborted'; highlightId: string };

export function CopyButton({
  text,
  label,
  copiedLabel,
  copiedAnnouncement,
  failedAnnouncement,
  variant = 'ghost',
  disabled = false,
  testId,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  copiedAnnouncement?: string;
  failedAnnouncement?: string;
  variant?: 'ghost' | 'outline';
  disabled?: boolean;
  testId?: string;
}) {
  const t = useTranslations('meetings.highlights');
  const orgScope = readOrgScope();
  const cacheEpoch = getCacheEpoch(queryClient);
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const originRef = useRef<OrgFence>({ orgScope, cacheEpoch });
  originRef.current = { orgScope, cacheEpoch };

  useEffect(() => {
    seqRef.current += 1;
    copyInFlightRef.current = false;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setStatus('idle');
  }, [text, orgScope, cacheEpoch]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      copyInFlightRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const idleText = label ?? t('copy');
  const doneText = copiedLabel ?? t('copied');
  const liveText =
    status === 'copied'
      ? (copiedAnnouncement ?? doneText)
      : status === 'failed'
        ? (failedAnnouncement ?? t('copyFailed'))
        : '';

  return (
    <span className="inline-flex items-center">
      <Button
        type="button"
        size="sm"
        variant={variant}
        className="max-md:min-h-11"
        disabled={disabled || text === ''}
        {...(testId ? { 'data-testid': testId } : {})}
        onClick={() => {
          if (disabled || text === '' || copyInFlightRef.current) return;
          const origin = captureOrgFence();
          if (origin.orgScope !== originRef.current.orgScope || origin.cacheEpoch !== originRef.current.cacheEpoch) {
            return;
          }
          copyInFlightRef.current = true;
          const seq = ++seqRef.current;
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          void (async () => {
            let ok = false;
            try {
              const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
              ok = await copyTranscriptQuote(text, clipboard);
            } catch {
              ok = false;
            } finally {
              if (seqRef.current === seq) {
                copyInFlightRef.current = false;
              }
            }
            if (!mountedRef.current || seqRef.current !== seq || !isSameOrgFence(origin)) return;
            if (timerRef.current !== null) {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            if (ok) {
              setStatus('copied');
              timerRef.current = setTimeout(() => {
                if (!mountedRef.current || seqRef.current !== seq || !isSameOrgFence(origin)) return;
                setStatus('idle');
                timerRef.current = null;
              }, 2000);
            } else {
              setStatus('failed');
            }
          })();
        }}
      >
        {status === 'copied' ? doneText : idleText}
      </Button>
      <span
        className="sr-only"
        role="status"
        aria-live="polite"
        data-testid={testId ? `${testId}-status` : 'highlight-copy-status'}
      >
        {liveText}
      </span>
    </span>
  );
}

type MeetingHighlightsProps = {
  meetingId: string;
  isRecorder: boolean;
  onJump: (seconds: number) => void;
  onNotesSaved?: (saved: { body: string; updatedAt: string | null }) => void;
  onPlayClip?: (clip: ActiveMeetingClip) => void;
  mediaDurationSeconds?: number | null | undefined;
  baseUrl?: string | undefined;
  activeHighlightId?: string | null | undefined;
};

// Keyed by org and cache epoch so scope, errors, save feedback, and CopyButton state reset cleanly on org switch.
export function MeetingHighlights(props: MeetingHighlightsProps) {
  const orgScope = readOrgScope();
  const cacheEpoch = getCacheEpoch(queryClient);
  return (
    <MeetingHighlightsInner
      key={`${orgScope}\0${cacheEpoch}`}
      {...props}
      originOrg={orgScope}
      originCacheEpoch={cacheEpoch}
    />
  );
}

function MeetingHighlightsInner({
  meetingId,
  isRecorder,
  onJump,
  onNotesSaved,
  onPlayClip,
  mediaDurationSeconds,
  baseUrl,
  activeHighlightId,
  originOrg,
  originCacheEpoch,
}: MeetingHighlightsProps & {
  originOrg: string;
  originCacheEpoch: number;
}) {
  const t = useTranslations('meetings.highlights');
  const mountOrigin = useMemo<OrgFence>(() => ({ orgScope: originOrg, cacheEpoch: originCacheEpoch }), [originOrg, originCacheEpoch]);
  const list = useHighlights(meetingId);
  const transcript = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const [scope, setScope] = useState<HighlightScope>('all');
  const [error, setError] = useState<unknown>(null);
  const [saveFeedback, setSaveFeedback] = useState<SaveNotesFeedback | null>(null);
  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const lastMeetingIdRef = useRef(meetingId);
  const onNotesSavedRef = useRef(onNotesSaved);
  onNotesSavedRef.current = onNotesSaved;
  const saveInFlightRef = useRef(false);
  const saveSeqRef = useRef(0);
  const removeInFlightRef = useRef(false);
  const removeSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      saveSeqRef.current += 1;
      saveInFlightRef.current = false;
      removeSeqRef.current += 1;
      removeInFlightRef.current = false;
    };
  }, []);

  const remove = useMutation({
    mutationFn: ({
      highlightId,
      targetMeetingId,
    }: {
      highlightId: string;
      targetMeetingId: string;
      seq: number;
      origin: OrgFence;
    }) => orpc.meetings.highlight.remove.call({ meetingId: targetMeetingId, highlightId }),
    onSettled: (_data, _err, vars) => {
      if (isSameOrgFence(vars.origin) && meetingIdRef.current === vars.targetMeetingId && vars.seq === removeSeqRef.current) {
        removeInFlightRef.current = false;
      }
    },
    onSuccess: (_res, vars) => {
      if (!isSameOrgFence(vars.origin)) {
        return;
      }
      void refreshMeetingHighlights(vars.targetMeetingId, vars.origin);
      if (!mountedRef.current || meetingIdRef.current !== vars.targetMeetingId || vars.seq !== removeSeqRef.current) {
        return;
      }
      setError(null);
      setSaveFeedback((prev) => (prev?.highlightId === vars.highlightId ? null : prev));
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        !isSameOrgFence(vars.origin) ||
        meetingIdRef.current !== vars.targetMeetingId ||
        vars.seq !== removeSeqRef.current
      ) {
        return;
      }
      setError(err);
    },
  });

  const saveToNotes = useMutation({
    mutationFn: async ({
      highlight,
      formattedLines,
      targetMeetingId,
      origin,
    }: {
      highlight: Highlight;
      formattedLines: string[];
      targetMeetingId: string;
      seq: number;
      origin: OrgFence;
    }): Promise<SaveNotesOutcome> => {
      if (formattedLines.length === 0) {
        return { kind: 'empty', highlightId: highlight.id };
      }
      if (!isSameOrgFence(origin)) {
        return { kind: 'aborted', highlightId: highlight.id };
      }
      const notes = await orpc.meetings.results.notesGet.call({ meetingId: targetMeetingId });
      if (!isSameOrgFence(origin)) {
        return { kind: 'aborted', highlightId: highlight.id };
      }
      const appended = appendHighlightLinesToNotes(notes.body, formattedLines, NOTES_BODY_MAX);
      if (!appended.ok) {
        return { kind: appended.reason === 'too_long' ? 'tooLong' : 'empty', highlightId: highlight.id };
      }
      const notesQueryKey = orpc.meetings.results.notesGet.queryOptions({ input: { meetingId: targetMeetingId } }).queryKey;
      if (appended.addedCount === 0) {
        if (isSameOrgFence(origin)) {
          queryClient.setQueryData(notesQueryKey, notes);
        }
        return { kind: 'alreadySaved', highlightId: highlight.id };
      }
      // Pass the fresh updatedAt stamp as basedOn so concurrent edits are refused with NOTES_STALE instead of overwritten (#5786, #9701).
      const done = await orpc.meetings.results.notesSave.call({
        meetingId: targetMeetingId,
        body: appended.body,
        basedOn: notes.updatedAt,
      });
      const savedBody = done.saved ? appended.body : '';
      if (isSameOrgFence(origin)) {
        queryClient.setQueryData(notesQueryKey, { meetingId: targetMeetingId, body: savedBody, updatedAt: done.updatedAt });
        refreshMeetingNotes(targetMeetingId, origin);
      }
      return { kind: 'saved', highlightId: highlight.id, body: savedBody, updatedAt: done.updatedAt };
    },
    onSettled: (_data, _err, vars) => {
      if (isSameOrgFence(vars.origin) && meetingIdRef.current === vars.targetMeetingId && vars.seq === saveSeqRef.current) {
        saveInFlightRef.current = false;
      }
    },
    onSuccess: (outcome, vars) => {
      if (
        !mountedRef.current ||
        !isSameOrgFence(vars.origin) ||
        meetingIdRef.current !== vars.targetMeetingId ||
        vars.seq !== saveSeqRef.current
      ) {
        return;
      }
      if (outcome.kind === 'saved') {
        setSaveFeedback({ highlightId: outcome.highlightId, kind: 'saved' });
        onNotesSavedRef.current?.({ body: outcome.body, updatedAt: outcome.updatedAt });
      } else if (outcome.kind === 'alreadySaved') {
        setSaveFeedback({ highlightId: outcome.highlightId, kind: 'alreadySaved' });
      } else if (outcome.kind === 'tooLong') {
        setSaveFeedback({ highlightId: outcome.highlightId, kind: 'tooLong' });
      }
    },
    onError: (err, vars) => {
      const stale = isNotesStaleError(err);
      if (stale && isSameOrgFence(vars.origin)) {
        refreshMeetingNotesOnly(vars.targetMeetingId, vars.origin);
      }
      if (
        !mountedRef.current ||
        !isSameOrgFence(vars.origin) ||
        meetingIdRef.current !== vars.targetMeetingId ||
        vars.seq !== saveSeqRef.current
      ) {
        return;
      }
      if (stale) {
        setSaveFeedback({ highlightId: vars.highlight.id, kind: 'stale' });
      } else {
        setSaveFeedback({ highlightId: vars.highlight.id, kind: 'error', message: safeErrorMessage(err) });
      }
    },
  });

  const saveResetRef = useRef(saveToNotes.reset);
  saveResetRef.current = saveToNotes.reset;
  const removeResetRef = useRef(remove.reset);
  removeResetRef.current = remove.reset;

  useEffect(() => {
    if (lastMeetingIdRef.current === meetingId) return;
    lastMeetingIdRef.current = meetingId;
    saveSeqRef.current += 1;
    saveInFlightRef.current = false;
    removeSeqRef.current += 1;
    removeInFlightRef.current = false;
    saveResetRef.current();
    removeResetRef.current();
    setScope('all');
    setError(null);
    setSaveFeedback(null);
  }, [meetingId]);

  const savePending = saveToNotes.isPending && saveToNotes.variables?.targetMeetingId === meetingId;
  const removePending = remove.isPending && remove.variables?.targetMeetingId === meetingId;

  const highlights = useMemo(() => {
    if (list.error || !list.data) return [];
    if (typeof list.data.meetingId === 'string' && list.data.meetingId !== meetingId) return [];
    return Array.isArray(list.data.highlights) ? list.data.highlights : [];
  }, [list.error, list.data, meetingId]);
  // A failed transcript read shows the marks by their time alone, never lines of an earlier read.
  const segments = useMemo(() => {
    if (transcript.error || !transcript.data) return [];
    if (typeof transcript.data.meetingId === 'string' && transcript.data.meetingId !== meetingId) return [];
    return Array.isArray(transcript.data.segments) ? transcript.data.segments : [];
  }, [transcript.error, transcript.data, meetingId]);
  const scopeCounts = useMemo(() => countHighlightsByScope(highlights), [highlights]);
  const visibleHighlights = useMemo(() => filterHighlightsByScope(highlights, scope), [highlights, scope]);
  const bulkCopyText = useMemo(
    () => formatHighlightBullets(visibleHighlights, segments),
    [visibleHighlights, segments],
  );

  // Nothing to show with none (or when the list cannot be read, as after the text retention date): no empty card.
  if (list.error || !list.data || highlights.length === 0) return null;

  return (
    <Card data-testid="meeting-highlights">
      <CardHeader className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <CardTitle role="heading" aria-level={2} className="text-base font-medium">
              {t('title')}
            </CardTitle>
            <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
          </div>
          <CopyButton
            text={bulkCopyText}
            label={t('copyAll')}
            copiedLabel={t('copiedAll')}
            copiedAnnouncement={t('copiedAllStatus', { count: visibleHighlights.length })}
            variant="outline"
            disabled={visibleHighlights.length === 0 || bulkCopyText === ''}
            testId="highlights-copy-all"
          />
        </div>
        <div
          role="group"
          aria-label={t('scope.label')}
          className="flex flex-wrap items-center gap-1.5"
          data-testid="highlights-scope-filter"
        >
          <Button
            type="button"
            size="sm"
            variant={scope === 'all' ? 'default' : 'outline'}
            className="max-md:min-h-11"
            aria-pressed={scope === 'all'}
            data-testid="highlights-scope-all"
            onClick={() => setScope('all')}
          >
            {t('scope.all', { count: String(scopeCounts.all) })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={scope === 'mine' ? 'default' : 'outline'}
            className="max-md:min-h-11"
            aria-pressed={scope === 'mine'}
            data-testid="highlights-scope-mine"
            onClick={() => setScope('mine')}
          >
            {t('scope.mine', { count: String(scopeCounts.mine) })}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <MarkError error={error} />
        {visibleHighlights.length === 0 ? (
          <div
            className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
            data-testid="highlights-scope-empty"
          >
            <p>{t('scope.emptyMine')}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              data-testid="highlights-scope-reset"
              onClick={() => setScope('all')}
            >
              {t('scope.showAll')}
            </Button>
          </div>
        ) : (
          <ul className="divide-y">
            {visibleHighlights.map((h: Highlight) => {
              const lines = linesOf(h, segments);
              const shown = lines.slice(0, SHOWN_LINES);
              const formattedNoteLines =
                isRecorder && lines.length > 0
                  ? lines.map((line) => formatHighlightNoteLine(line)).filter((line) => line !== '')
                  : [];
              const validStart = safeHighlightSecond(h.startSeconds);
              const validEnd = safeHighlightSecond(h.endSeconds);
              const safeStart = validStart ?? 0;
              const time =
                validStart !== null && validEnd !== null && validEnd > validStart
                  ? `${clock(safeStart)} - ${clock(validEnd)}`
                  : clock(safeStart);
              const cleanedMarkedBy = cleanSingleLineText(h.markedBy);
              const who = h.mine ? t('you') : cleanedMarkedBy !== '' ? cleanedMarkedBy : t('aMember');
              const itemFeedback = saveFeedback?.highlightId === h.id ? saveFeedback : null;
              const statusText =
                itemFeedback?.kind === 'saved'
                  ? t('savedToNotes')
                  : itemFeedback?.kind === 'alreadySaved'
                    ? t('alreadyInNotes')
                    : null;
              const errorText =
                itemFeedback?.kind === 'tooLong'
                  ? t('saveToNotesTooLong')
                  : itemFeedback?.kind === 'stale'
                    ? t('saveToNotesStale')
                    : itemFeedback?.kind === 'error'
                      ? itemFeedback.message
                      : null;
              const transcriptReady = !transcript.isPending && !transcript.isError;
              const clipRange = transcriptReady ? resolveHighlightClipRange(h, segments, mediaDurationSeconds) : null;
              const clipRangeLabel = clipRange
                ? `${formatClipTimestamp(clipRange.startSeconds)} - ${formatClipTimestamp(clipRange.endSeconds)}`
                : '';
              const clipLabel = shown[0] ? cleanSingleLineText(shown[0].text) : '';
              const clipUrl = clipRange
                ? buildInternalClipUrl({
                    ...(baseUrl !== undefined ? { baseUrl } : {}),
                    startSeconds: clipRange.startSeconds,
                    endSeconds: clipRange.endSeconds,
                    highlightId: h.id,
                  })
                : '';
              const isActiveHighlight = Boolean(
                activeHighlightId && h.id.toLowerCase() === activeHighlightId.toLowerCase(),
              );
              return (
                <li
                  key={h.id}
                  className={
                    isActiveHighlight
                      ? 'space-y-1 rounded-md bg-primary/5 px-2 py-2 text-sm ring-1 ring-primary/30'
                      : 'space-y-1 py-2 text-sm'
                  }
                  data-active-highlight={isActiveHighlight ? 'true' : undefined}
                  data-testid="highlight"
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <button
                      type="button"
                      className="font-mono underline max-md:inline-flex max-md:min-h-11 max-md:min-w-11 max-md:items-center max-md:px-1"
                      aria-label={t('jump', { time })}
                      disabled={validStart === null}
                      onClick={() => {
                        if (validStart !== null) onJump(validStart);
                      }}
                    >
                      {time}
                    </button>
                    <span>{t('markedBy', { who })}</span>
                  </div>
                  {shown.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('noLines')}</p>
                  ) : (
                    <div className="space-y-0.5">
                      {shown.map((l) => {
                        const speaker = cleanSingleLineText(l.speakerLabel);
                        const lineText = cleanHighlightDisplayText(l.text);
                        return (
                          <p key={`${l.id}`} className="whitespace-pre-wrap">
                            {speaker !== '' && <span className="font-medium">{speaker}: </span>}
                            {lineText}
                          </p>
                        );
                      })}
                      {lines.length > shown.length && (
                        <p className="text-xs text-muted-foreground">{t('moreLines', { count: lines.length - shown.length })}</p>
                      )}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {onPlayClip && clipRange && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        aria-label={t('playClipAria', { range: clipRangeLabel })}
                        data-testid="highlight-play-clip"
                        onClick={() => {
                          onPlayClip({
                            startSeconds: clipRange.startSeconds,
                            endSeconds: clipRange.endSeconds,
                            highlightId: h.id,
                            ...(clipLabel !== '' ? { label: clipLabel } : {}),
                          });
                        }}
                      >
                        <PlayIcon className="size-3.5" />
                        <span>{t('playClip')}</span>
                      </Button>
                    )}
                    {clipUrl !== '' && (
                      <CopyButton
                        text={clipUrl}
                        label={t('copyClipLink')}
                        copiedLabel={t('copiedClipLink')}
                        copiedAnnouncement={t('copiedClipLinkStatus')}
                        testId="highlight-copy-clip-link"
                      />
                    )}
                    {lines.length > 0 && <CopyButton text={copyText(lines, clock)} testId="highlight-copy" />}
                    {isRecorder && formattedNoteLines.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="max-md:min-h-11"
                        aria-label={t('saveToNotesAria', { time })}
                        data-testid="highlight-save-to-notes"
                        loading={savePending && saveToNotes.variables?.highlight.id === h.id}
                        disabled={savePending}
                        onClick={() => {
                          if (saveInFlightRef.current || savePending || !isSameOrgFence(mountOrigin)) return;
                          saveInFlightRef.current = true;
                          const seq = ++saveSeqRef.current;
                          setError(null);
                          setSaveFeedback(null);
                          saveToNotes.mutate({
                            highlight: h,
                            formattedLines: formattedNoteLines,
                            targetMeetingId: meetingId,
                            seq,
                            origin: mountOrigin,
                          });
                        }}
                      >
                        {t('saveToNotes')}
                      </Button>
                    )}
                    {(h.mine || isRecorder) && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="max-md:min-h-11"
                        data-testid="highlight-remove"
                        loading={removePending && remove.variables?.highlightId === h.id}
                        disabled={removePending}
                        onClick={() => {
                          if (removeInFlightRef.current || removePending || !isSameOrgFence(mountOrigin)) return;
                          removeInFlightRef.current = true;
                          const seq = ++removeSeqRef.current;
                          setError(null);
                          remove.mutate({ highlightId: h.id, targetMeetingId: meetingId, seq, origin: mountOrigin });
                        }}
                      >
                        {t('remove')}
                      </Button>
                    )}
                  </div>
                  {isRecorder && (
                    <p
                      className="text-xs text-muted-foreground empty:hidden"
                      role="status"
                      aria-live="polite"
                      data-testid="highlight-save-status"
                    >
                      {statusText}
                    </p>
                  )}
                  {errorText !== null && (
                    <div data-testid="highlight-save-error">
                      <ErrorText>{errorText}</ErrorText>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
