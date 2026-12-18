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
import { clock } from './meeting-transcript.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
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
import { MarkError, refreshHighlights, useHighlights } from './meeting-line-marks.tsx';

// The same query, with the same cache entry, as the transcript panel: a sensitive read that leaves one audit row, so no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
// The lines of a mark shown in the list before "and N more".
const SHOWN_LINES = 3;

type SaveNotesFeedback =
  | { highlightId: string; kind: 'saved' | 'alreadySaved' | 'tooLong' | 'stale' }
  | { highlightId: string; kind: 'error'; message: string };

type SaveNotesOutcome =
  | { kind: 'saved'; highlightId: string; body: string; updatedAt: string | null }
  | { kind: 'alreadySaved' | 'tooLong' | 'empty'; highlightId: string };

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
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    seqRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setStatus('idle');
  }, [text]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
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
          const seq = ++seqRef.current;
          void (async () => {
            const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
            const ok = await copyTranscriptQuote(text, clipboard);
            if (!mountedRef.current || seqRef.current !== seq) return;
            if (timerRef.current !== null) {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            if (ok) {
              setStatus('copied');
              timerRef.current = setTimeout(() => {
                if (!mountedRef.current || seqRef.current !== seq) return;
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

export function MeetingHighlights({
  meetingId,
  isRecorder,
  onJump,
  onNotesSaved,
}: {
  meetingId: string;
  isRecorder: boolean;
  onJump: (seconds: number) => void;
  onNotesSaved?: (saved: { body: string; updatedAt: string | null }) => void;
}) {
  const t = useTranslations('meetings.highlights');
  const list = useHighlights(meetingId);
  const transcript = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const [scope, setScope] = useState<HighlightScope>('all');
  const [error, setError] = useState<unknown>(null);
  const [saveFeedback, setSaveFeedback] = useState<SaveNotesFeedback | null>(null);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const saveInFlightRef = useRef(false);

  useEffect(() => {
    setScope('all');
    setError(null);
    setSaveFeedback(null);
  }, [meetingId]);

  const remove = useMutation({
    mutationFn: ({ highlightId, targetMeetingId }: { highlightId: string; targetMeetingId: string }) =>
      orpc.meetings.highlight.remove.call({ meetingId: targetMeetingId, highlightId }),
    onSuccess: (_res, vars) => {
      if (meetingIdRef.current === vars.targetMeetingId) {
        setSaveFeedback((prev) => (prev?.highlightId === vars.highlightId ? null : prev));
      }
      void refreshHighlights();
    },
    onError: (err, vars) => {
      if (meetingIdRef.current === vars.targetMeetingId) setError(err);
    },
  });

  const saveToNotes = useMutation({
    mutationFn: async ({
      highlight,
      formattedLines,
      targetMeetingId,
    }: {
      highlight: Highlight;
      formattedLines: string[];
      targetMeetingId: string;
    }): Promise<SaveNotesOutcome> => {
      if (formattedLines.length === 0) {
        return { kind: 'empty', highlightId: highlight.id };
      }
      const notes = await orpc.meetings.results.notesGet.call({ meetingId: targetMeetingId });
      const appended = appendHighlightLinesToNotes(notes.body, formattedLines, NOTES_BODY_MAX);
      if (!appended.ok) {
        return { kind: appended.reason === 'too_long' ? 'tooLong' : 'empty', highlightId: highlight.id };
      }
      const notesQueryKey = orpc.meetings.results.notesGet.queryOptions({ input: { meetingId: targetMeetingId } }).queryKey;
      if (appended.addedCount === 0) {
        queryClient.setQueryData(notesQueryKey, notes);
        return { kind: 'alreadySaved', highlightId: highlight.id };
      }
      // Pass the fresh updatedAt stamp as basedOn so concurrent edits are refused with NOTES_STALE instead of overwritten (#5786, #9701).
      const done = await orpc.meetings.results.notesSave.call({
        meetingId: targetMeetingId,
        body: appended.body,
        basedOn: notes.updatedAt,
      });
      const savedBody = done.saved ? appended.body : '';
      queryClient.setQueryData(notesQueryKey, { meetingId: targetMeetingId, body: savedBody, updatedAt: done.updatedAt });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.key() });
      return { kind: 'saved', highlightId: highlight.id, body: savedBody, updatedAt: done.updatedAt };
    },
    onSettled: () => {
      saveInFlightRef.current = false;
    },
    onSuccess: (outcome, vars) => {
      if (meetingIdRef.current !== vars.targetMeetingId) return;
      if (outcome.kind === 'saved') {
        setSaveFeedback({ highlightId: outcome.highlightId, kind: 'saved' });
        onNotesSaved?.({ body: outcome.body, updatedAt: outcome.updatedAt });
      } else if (outcome.kind === 'alreadySaved') {
        setSaveFeedback({ highlightId: outcome.highlightId, kind: 'alreadySaved' });
      } else if (outcome.kind === 'tooLong') {
        setSaveFeedback({ highlightId: outcome.highlightId, kind: 'tooLong' });
      }
    },
    onError: (err, vars) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'NOTES_STALE') {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
      }
      if (meetingIdRef.current !== vars.targetMeetingId) return;
      if (code === 'NOTES_STALE') {
        setSaveFeedback({ highlightId: vars.highlight.id, kind: 'stale' });
      } else {
        setSaveFeedback({ highlightId: vars.highlight.id, kind: 'error', message: errorMessage(err) });
      }
    },
  });

  const highlights = useMemo(() => (list.error || !list.data ? [] : list.data.highlights), [list.error, list.data]);
  // A failed transcript read shows the marks by their time alone, never lines of an earlier read.
  const segments = useMemo(
    () => (transcript.error ? [] : (transcript.data?.segments ?? [])),
    [transcript.error, transcript.data?.segments],
  );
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
              const time = h.endSeconds > h.startSeconds ? `${clock(h.startSeconds)} - ${clock(h.endSeconds)}` : clock(h.startSeconds);
              const who = h.mine ? t('you') : (h.markedBy ?? t('aMember'));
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
              return (
                <li key={h.id} className="space-y-1 py-2 text-sm" data-testid="highlight">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <button
                      type="button"
                      className="font-mono underline max-md:inline-flex max-md:min-h-11 max-md:items-center max-md:px-1"
                      aria-label={t('jump', { time })}
                      onClick={() => onJump(h.startSeconds)}
                    >
                      {time}
                    </button>
                    <span>{t('markedBy', { who })}</span>
                  </div>
                  {shown.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('noLines')}</p>
                  ) : (
                    <div className="space-y-0.5">
                      {shown.map((l) => (
                        <p key={`${l.id}`} className="whitespace-pre-wrap">
                          <span className="font-medium">{l.speakerLabel}: </span>
                          {l.text}
                        </p>
                      ))}
                      {lines.length > shown.length && (
                        <p className="text-xs text-muted-foreground">{t('moreLines', { count: lines.length - shown.length })}</p>
                      )}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {lines.length > 0 && <CopyButton text={copyText(lines, clock)} testId="highlight-copy" />}
                    {isRecorder && formattedNoteLines.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="max-md:min-h-11"
                        aria-label={t('saveToNotesAria', { time })}
                        data-testid="highlight-save-to-notes"
                        loading={saveToNotes.isPending && saveToNotes.variables?.highlight.id === h.id}
                        disabled={saveToNotes.isPending}
                        onClick={() => {
                          if (saveInFlightRef.current || saveToNotes.isPending) return;
                          saveInFlightRef.current = true;
                          setError(null);
                          setSaveFeedback(null);
                          saveToNotes.mutate({
                            highlight: h,
                            formattedLines: formattedNoteLines,
                            targetMeetingId: meetingId,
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
                        loading={remove.isPending && remove.variables?.highlightId === h.id}
                        onClick={() => {
                          setError(null);
                          remove.mutate({ highlightId: h.id, targetMeetingId: meetingId });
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
