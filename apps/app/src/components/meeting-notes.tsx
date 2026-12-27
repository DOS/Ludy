// SPDX-License-Identifier: AGPL-3.0-only
// "Ghi chú của tôi" (Meetings A5, #3163): the recorder's own rough notes of a meeting, theirs alone, saved without any AI. "Viết lại đầy đủ" asks the recorder's own Vy to expand them with the
// transcript into the sections of the meeting's template (or one block); what comes back is read here first, the recorder's own lines in one style and every line Vy added in another, "Vy thêm
// từ bản ghi", with the time of the transcript line it rests on, and only the recorder's own click copies it into their draft (where it stays Vy's text until the recorder has read it).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Textarea } from '@ludy/ui/components/textarea';
import { NOTES_BODY_MAX, type MinutesTemplateCopy } from '@ludy/kernel-contract';
import { ErrorText, LoadError } from './ui.tsx';
import { codeText, sectionHeadingText } from './meeting-results.tsx';
import { cleanTranscriptText, clock } from './meeting-transcript.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  LIVE_MARKER_COPY,
  MAX_RENDERED_LIVE_MARKERS,
  PARSED_LIVE_MARKER_CATEGORIES,
  countLiveMomentMarkers,
  extractLiveMomentMarkers,
  filterLiveMomentMarkers,
  getParsedMarkerCategoryLabel,
  liveMarkerToneClass,
  resolveLiveMarkerLocale,
  type LiveMarkerFilter,
} from '../lib/meeting-live-markers.ts';
import {
  NOTES_PREVIEW_FILTERS,
  copyWorkbenchText,
  countNotesPreviewLines,
  filterNotesPreviewSections,
  formatNotesPlainText,
  formatNotesPreviewPlainText,
  getNotesCharBudget,
  type NotesPreviewFilter,
} from '../lib/meeting-notes-focus-workbench.ts';

// Reading the notes and the expansion are sensitive reads that leave an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const NOTES_MAX = NOTES_BODY_MAX;
// The last second a time in the notes can point at: 24 hours.
const SEEK_SECONDS_MAX = 86_400;
const ERROR_CHAIN_MAX = 5;
// The whole block of tag characters, the unassigned ones included, as the server strips it.
const TAG_CHARS = /[\u{E0000}-\u{E007F}]/gu;
const cleanNoteText = (value: string): string => cleanTranscriptText(value.replace(TAG_CHARS, ''));

type CopyFeedbackState = 'idle' | 'copied' | 'failed';
type CopySummaryVars = { meetingId: string; runId: string; seq: number; scope: string };
type NotesSaveVars = { meetingId: string; text: string; basedOn: string | null; seq: number; scope: string };
type EnhanceVars = { meetingId: string; seq: number; redactedEpoch: number; scope: string };

// Which meeting of which org, under which life of the cache, a draft or a request belongs to. Read again when an answer lands: an answer from before an org switch must not touch the cache or the screen of the org shown now.
const notesScope = (meetingId: string): string => JSON.stringify([(getCurrentOrg() ?? '').trim(), getCacheEpoch(queryClient), meetingId]);

const isSeekSecond = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= SEEK_SECONDS_MAX;

// A property of a value that may be anything: undefined when there is none or when reading it throws.
function readField(value: unknown, field: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[field];
  } catch {
    return undefined;
  }
}

/** Whether an error carries `code` itself, in its `data`, or in an error it wraps (`cause`). */
export function hasErrorCode(error: unknown, code: string): boolean {
  let current = error;
  for (let depth = 0; depth < ERROR_CHAIN_MAX && current !== undefined && current !== null; depth += 1) {
    if (readField(current, 'code') === code || readField(readField(current, 'data'), 'code') === code) return true;
    current = readField(current, 'cause');
  }
  return false;
}

export type NoteTimestampPart =
  | { kind: 'text'; text: string }
  | { kind: 'timestamp'; label: string; seconds: number };

// Linear-time matcher for [mm:ss] or [h:mm:ss] tokens with no nested quantifiers or backtracking.
const NOTE_TIMESTAMP_RE = /\[(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\]/g;

/** Splits a note line into plain text and [mm:ss] / [hh:mm:ss] timestamp segments. A time past 24 hours is no place in a recording and stays text. */
export function parseNoteTimestamps(text: string): NoteTimestampPart[] {
  if (typeof text !== 'string' || text === '') return [];
  const parts: NoteTimestampPart[] = [];
  let lastIndex = 0;
  NOTE_TIMESTAMP_RE.lastIndex = 0;
  for (const match of text.matchAll(NOTE_TIMESTAMP_RE)) {
    const index = match.index ?? 0;
    const first = Number(match[1]);
    const second = Number(match[2]);
    const third = match[3] !== undefined ? Number(match[3]) : null;
    const seconds = third !== null ? first * 3600 + second * 60 + third : first * 60 + second;
    if (!isSeekSecond(seconds)) continue;
    if (index > lastIndex) {
      parts.push({ kind: 'text', text: text.slice(lastIndex, index) });
    }
    parts.push({ kind: 'timestamp', label: match[0], seconds });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) {
    parts.push({ kind: 'text', text: text.slice(lastIndex) });
  }
  return parts;
}

function renderNoteLine(line: string, onSeek: ((second: number) => void) | undefined, seekLabel: (time: string) => string) {
  if (!onSeek) return <span>{line}</span>;
  const parts = parseNoteTimestamps(line);
  if (parts.length === 0) return null;
  return (
    <span>
      {parts.map((part, idx) =>
        part.kind === 'text' ? (
          <span key={idx}>{part.text}</span>
        ) : (
          <button
            key={idx}
            type="button"
            className="inline-flex items-center rounded px-1 font-mono text-xs text-link underline underline-offset-2 hover:opacity-80 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11 max-md:min-w-11 max-md:justify-center"
            aria-label={seekLabel(part.label)}
            onClick={() => onSeek(part.seconds)}
            data-testid="notes-timestamp-seek"
          >
            {part.label}
          </button>
        ),
      )}
    </span>
  );
}

/**
 * The input of a save: the text as the recorder wrote it, without characters nobody sees (as the server stores it), and the `updatedAt` of the notes it was loaded from, so notes that changed since (a brief put into them, another tab) are refused with NOTES_STALE
 * instead of being overwritten by the older text (#5786).
 */
export function notesSaveInput(meetingId: string, text: string, loadedAt: string | null) {
  return { meetingId, body: cleanNoteText(text), basedOn: loadedAt };
}

/** A draft keeps the stamp of the notes it started from: a refetch that brings newer notes under an open draft must not move it, or the save would pass with the older text over the newer notes. */
export type NotesDraft = { text: string; basedOn: string | null };
/** What the draft is after a save that sent `sent`: gone when nothing was typed since, else the newer text kept and based on the stamp the save returned, so keystrokes made while it was in flight are not thrown away (and are not stale against it). */
export function draftAfterSave(draft: NotesDraft | null, sent: string, savedAt: string | null): NotesDraft | null {
  return draft !== null && draft.text !== sent ? { text: draft.text, basedOn: savedAt } : null;
}
/** The box limit is in code points like the server's; `maxLength` (UTF-16 units) is only the outer bound, twice the limit, since an astral character is two units. What counts is the text a save sends. */
export const withinNotesLimit = (text: string): boolean => Array.from(cleanNoteText(text)).length <= NOTES_MAX;
export function editNotes(draft: NotesDraft | null, text: string, loadedAt: string | null): NotesDraft {
  return { text, basedOn: draft ? draft.basedOn : loadedAt };
}

// `minutesTemplate` is the meeting's own copy of an organization's template (#3578): a custom run's section keys (s1, s2, ...) are headed by the titles in it, as text.
export function NotesPreviewPanel({
  meetingId,
  runId,
  onCopied,
  minutesTemplate = null,
  onSeek,
}: {
  meetingId: string;
  runId: string;
  onCopied: () => void;
  minutesTemplate?: MinutesTemplateCopy | null;
  onSeek?: (second: number) => void;
}) {
  const t = useTranslations('meetings');
  const tr = useTranslations('meetings.results');
  const scope = notesScope(meetingId);
  const previewKey = `${scope}:${runId}`;
  const [filter, setFilter] = useState<NotesPreviewFilter>('all');
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState>('idle');
  const mountedRef = useRef(true);
  const latestPreviewKeyRef = useRef(previewKey);
  latestPreviewKeyRef.current = previewKey;
  const lastPreviewKeyRef = useRef(previewKey);
  const onCopiedRef = useRef(onCopied);
  onCopiedRef.current = onCopied;
  const copySeqRef = useRef(0);
  const copyBusyRef = useRef(false);
  const copyInFlightRef = useRef(false);
  const copyMutationSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyMutationSeqRef.current += 1;
      copyInFlightRef.current = false;
    };
  }, []);

  const preview = useQuery({ ...orpc.meetings.results.enhancePreview.queryOptions({ input: { meetingId, runId } }), ...READ_ONCE });
  const copy = useMutation({
    mutationFn: (vars: CopySummaryVars) =>
      orpc.meetings.results.copySummary.call({ meetingId: vars.meetingId, runId: vars.runId }),
    onSuccess: (_data, vars) => {
      if (notesScope(vars.meetingId) !== vars.scope) return;
      const input = { meetingId: vars.meetingId };
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.queryKey({ input }) });
      if (
        mountedRef.current &&
        latestPreviewKeyRef.current === `${vars.scope}:${vars.runId}` &&
        copyMutationSeqRef.current === vars.seq
      ) {
        onCopiedRef.current();
      }
    },
    onSettled: (_data, _error, vars) => {
      if (copyMutationSeqRef.current === vars.seq) {
        copyInFlightRef.current = false;
      }
    },
  });
  const copyResetRef = useRef(copy.reset);
  copyResetRef.current = copy.reset;

  useEffect(() => {
    if (lastPreviewKeyRef.current !== previewKey) {
      lastPreviewKeyRef.current = previewKey;
      copySeqRef.current += 1;
      copyBusyRef.current = false;
      copyMutationSeqRef.current += 1;
      copyInFlightRef.current = false;
      setFilter('all');
      setCopyFeedback('idle');
      copyResetRef.current();
    }
  }, [previewKey]);

  if (preview.isPending) return null;
  if (preview.error) return <LoadError error={preview.error} refetch={() => preview.refetch()} isFetching={preview.isFetching} />;
  const { enhanced, template, dropped } = preview.data;
  // The lines Vy wrote are not trusted text: what is shown, counted and copied is each line without invisible or direction characters, on one line, with a time only when it is a real one.
  const sections = enhanced.sections.map((section) => ({
    ...section,
    lines: section.lines.map((line) => ({
      ...line,
      text: typeof line.text === 'string' ? cleanNoteText(line.text).replace(/\s+/gu, ' ') : '',
      seconds: isSeekSecond(line.seconds) ? line.seconds : null,
    })),
  }));
  const counts = countNotesPreviewLines(sections);
  const visibleSections = filterNotesPreviewSections(sections, filter);
  const copyMatches =
    copy.variables?.scope === scope &&
    copy.variables?.runId === runId &&
    copy.variables?.seq === copyMutationSeqRef.current;
  const copyPending = copy.isPending && copyMatches;
  const copySuccess = copy.isSuccess && copyMatches;
  const copyError = copyMatches ? copy.error : null;

  const triggerCopySummary = () => {
    if (copyInFlightRef.current || copyPending || notesScope(meetingId) !== scope) return;
    copyInFlightRef.current = true;
    const seq = (copyMutationSeqRef.current += 1);
    copy.mutate({ meetingId, runId, seq, scope });
  };

  const handleCopyPreview = () => {
    if (copyBusyRef.current) return;
    const plain = formatNotesPreviewPlainText(sections, {
      filter,
      sectionHeadingOf: (key) => sectionHeadingText(t as unknown as (key: never) => string, template, minutesTemplate, key),
      addedTag: t('notes.workbench.addedTag'),
      formatClock: clock,
    });
    if (plain === '') return;
    const seq = (copySeqRef.current += 1);
    const settle = (state: CopyFeedbackState) => {
      if (copySeqRef.current !== seq) return;
      copyBusyRef.current = false;
      if (mountedRef.current && notesScope(meetingId) === scope) setCopyFeedback(state);
    };
    copyBusyRef.current = true;
    void copyWorkbenchText(plain).then(
      (ok) => settle(ok ? 'copied' : 'failed'),
      () => settle('failed'),
    );
  };

  return (
    <div className="space-y-3 rounded-lg border p-3" data-testid="notes-preview">
      <p className="text-sm">{t('notes.ready')}</p>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('notes.workbench.filterLabel')} data-testid="notes-preview-filters">
        {NOTES_PREVIEW_FILTERS.map((kind) => {
          const active = filter === kind;
          const label =
            kind === 'all'
              ? t('notes.workbench.filterAll', { count: counts.all })
              : kind === 'own'
                ? t('notes.workbench.filterOwn', { count: counts.own })
                : t('notes.workbench.filterAdded', { count: counts.added });
          return (
            <Button
              key={kind}
              type="button"
              size="sm"
              variant={active ? 'secondary' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={active}
              onClick={() => {
                setFilter(kind);
                setCopyFeedback('idle');
              }}
              data-testid={`notes-preview-filter-${kind}`}
            >
              {label}
            </Button>
          );
        })}
      </div>
      {visibleSections.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="notes-preview-empty-filter">
          {t('notes.workbench.filterEmpty')}
        </p>
      ) : (
        visibleSections.map((section) => (
          <div key={section.key ?? 'all'} className="space-y-1">
            {section.key !== null && (
              <h3 className="text-xs font-medium text-muted-foreground">
                {sectionHeadingText(t as unknown as (key: never) => string, template, minutesTemplate, section.key)}
              </h3>
            )}
            <ul className="space-y-1 text-sm">
              {section.lines.map((line, i) => (
                <li key={`line-${i}`} className={line.own ? 'text-foreground' : 'rounded border border-dashed px-2 py-1 italic text-muted-foreground'} data-own={line.own ? 'true' : 'false'}>
                  {line.own ? (
                    renderNoteLine(line.text, onSeek, (time) => t('notes.seekTo', { time }))
                  ) : (
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">{t('notes.added')}</Badge>
                      {renderNoteLine(line.text, onSeek, (time) => t('notes.seekTo', { time }))}
                      {line.seconds !== null &&
                        (onSeek ? (
                          <button
                            type="button"
                            className="inline-flex items-center rounded bg-muted px-1.5 font-mono text-xs not-italic underline underline-offset-2 hover:opacity-80 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11 max-md:min-w-11 max-md:justify-center"
                            aria-label={t('notes.seekTo', { time: clock(line.seconds) })}
                            title={t('notes.chipTitle')}
                            onClick={() => {
                              if (line.seconds !== null) onSeek(line.seconds);
                            }}
                            data-testid="notes-chip-seek"
                          >
                            {clock(line.seconds)}
                          </button>
                        ) : (
                          <span className="rounded bg-muted px-1.5 font-mono text-xs not-italic" title={t('notes.chipTitle')}>
                            {clock(line.seconds)}
                          </span>
                        ))}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      {Number.isFinite(dropped) && dropped > 0 && <p className="text-xs text-muted-foreground">{t('notes.dropped', { count: String(dropped) })}</p>}
      <p className="text-xs text-muted-foreground">{t('notes.copyReplaces')}</p>
      {copyError && <ErrorText>{errorMessage(copyError)}</ErrorText>}
      <div className="flex flex-wrap items-center gap-2">
        {copySuccess ? (
          <p role="status" aria-live="polite">{tr('vy.copied')}</p>
        ) : (
          <Button
            type="button"
            size="sm"
            className="max-md:min-h-11"
            loading={copyPending}
            disabled={copyPending}
            onClick={triggerCopySummary}
            data-testid="notes-preview-copy-summary"
          >
            {tr('vy.copy')}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          disabled={visibleSections.length === 0}
          onClick={handleCopyPreview}
          data-testid="notes-preview-copy"
        >
          {t('notes.workbench.copyPreview')}
        </Button>
      </div>
      <p
        role="status"
        aria-live="polite"
        className={copyFeedback === 'failed' ? 'text-xs text-destructive' : copyFeedback === 'copied' ? 'text-xs text-muted-foreground' : 'sr-only'}
        data-testid="notes-preview-copy-status"
      >
        {copyFeedback === 'copied' ? t('notes.workbench.copied') : copyFeedback === 'failed' ? t('notes.workbench.copyFailed') : ''}
      </p>
    </div>
  );
}

export function MeetingNotes({
  meetingId,
  minutesTemplate = null,
  redactedEpoch = 0,
  onSeek,
}: {
  meetingId: string;
  minutesTemplate?: MinutesTemplateCopy | null;
  redactedEpoch?: number;
  onSeek?: (second: number) => void;
}) {
  const t = useTranslations('meetings');
  const tr = useTranslations('meetings.results');
  const charCountId = useId();
  const saveErrorId = useId();
  const scope = notesScope(meetingId);
  const notes = useQuery({ ...orpc.meetings.results.notesGet.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const status = useQuery(orpc.meetings.results.summaryStatus.queryOptions({ input: { meetingId } }));
  const [draftState, setDraftState] = useState<{ scope: string; draft: NotesDraft } | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState>('idle');
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const latestScopeRef = useRef(scope);
  latestScopeRef.current = scope;
  const lastScopeRef = useRef(scope);
  const copySeqRef = useRef(0);
  const copyBusyRef = useRef(false);
  const saveInFlightRef = useRef(false);
  const saveSeqRef = useRef(0);
  const enhanceInFlightRef = useRef(false);
  const enhanceSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      saveSeqRef.current += 1;
      saveInFlightRef.current = false;
      enhanceSeqRef.current += 1;
      enhanceInFlightRef.current = false;
    };
  }, []);

  const activeDraft = draftState?.scope === scope ? draftState.draft : null;
  const saved = notes.data?.body ?? '';
  const text = activeDraft?.text ?? saved;
  const cleanText = cleanNoteText(text);
  const dirty = activeDraft !== null && cleanText !== cleanNoteText(saved);
  const budget = getNotesCharBudget(cleanText, NOTES_MAX);

  const enhance = useMutation({
    mutationFn: (vars: EnhanceVars) => orpc.meetings.results.enhance.call({ meetingId: vars.meetingId }),
    onSettled: (_data, _error, vars) => {
      if (enhanceSeqRef.current === vars.seq) {
        enhanceInFlightRef.current = false;
      }
      if (notesScope(vars.meetingId) !== vars.scope) return;
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.results.summaryStatus.queryKey({ input: { meetingId: vars.meetingId } }),
      });
    },
  });
  const enhanceResetRef = useRef(enhance.reset);
  enhanceResetRef.current = enhance.reset;

  const save = useMutation({
    mutationFn: (vars: NotesSaveVars) =>
      orpc.meetings.results.notesSave.call(notesSaveInput(vars.meetingId, vars.text, vars.basedOn)),
    onSuccess: (done, vars) => {
      if (notesScope(vars.meetingId) !== vars.scope) return;
      // The saved text goes into the cache before the draft is let go, so a keystroke right after the save starts from what was saved, not from the text before it.
      const input = { meetingId: vars.meetingId };
      queryClient.setQueryData(orpc.meetings.results.notesGet.queryKey({ input }), {
        meetingId: vars.meetingId,
        body: done.saved ? cleanNoteText(vars.text) : '',
        updatedAt: done.updatedAt,
      });
      if (mountedRef.current && latestScopeRef.current === vars.scope && saveSeqRef.current === vars.seq) {
        // Notes changed on the server: any earlier Vy expansion preview or in-flight enhance run belongs to older note text.
        enhanceSeqRef.current += 1;
        enhanceInFlightRef.current = false;
        enhanceResetRef.current();
        setDraftState((prev) => {
          if (prev === null || prev.scope !== vars.scope) return prev;
          const next = draftAfterSave(prev.draft, vars.text, done.updatedAt);
          return next === null ? null : { scope: vars.scope, draft: next };
        });
      }
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.queryKey({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.queryKey({ input }) });
    },
    onSettled: (_data, _error, vars) => {
      if (saveSeqRef.current === vars.seq) {
        saveInFlightRef.current = false;
      }
    },
  });

  const saveResetRef = useRef(save.reset);
  saveResetRef.current = save.reset;

  useEffect(() => {
    if (lastScopeRef.current !== scope) {
      lastScopeRef.current = scope;
      copySeqRef.current += 1;
      copyBusyRef.current = false;
      saveSeqRef.current += 1;
      saveInFlightRef.current = false;
      enhanceSeqRef.current += 1;
      enhanceInFlightRef.current = false;
      setDraftState(null);
      setCopyFeedback('idle');
      saveResetRef.current();
      enhanceResetRef.current();
    }
  }, [scope]);

  const lastEpochRef = useRef(redactedEpoch);
  useEffect(() => {
    if (redactedEpoch !== lastEpochRef.current) {
      lastEpochRef.current = redactedEpoch;
      enhanceSeqRef.current += 1;
      enhanceInFlightRef.current = false;
      enhanceResetRef.current();
    }
  }, [redactedEpoch]);

  if (notes.error) return <LoadError error={notes.error} refetch={() => notes.refetch()} isFetching={notes.isFetching} />;
  if (notes.isPending) return null;

  const saveMatches = save.variables?.scope === scope && save.variables?.seq === saveSeqRef.current;
  const savePending = save.isPending && saveMatches;
  const saveError = saveMatches ? save.error : null;
  // Notes that changed since they were opened (a brief put into them): the save was refused, and the box offers the latest text instead of a silent overwrite (#5786).
  const stale = hasErrorCode(saveError, 'NOTES_STALE');

  const enhanceMatches =
    enhance.variables?.scope === scope &&
    enhance.variables?.redactedEpoch === redactedEpoch &&
    enhance.variables?.seq === enhanceSeqRef.current;
  const enhancePending = enhance.isPending && enhanceMatches;
  const enhanceError = enhanceMatches ? enhance.error : null;
  const answer = enhanceMatches ? enhance.data : undefined;
  const canEnhance = status.data?.enabled === true;
  const timestampLines = onSeek ? cleanText.split('\n').filter((line) => line.trim() !== '') : [];
  const hasTimestampTokens = onSeek !== undefined && timestampLines.some((line) => parseNoteTimestamps(line).some((part) => part.kind === 'timestamp'));
  const copyableNotes = formatNotesPlainText(cleanText);

  const triggerSave = () => {
    if (!dirty || saveInFlightRef.current || savePending || notesScope(meetingId) !== scope) return;
    saveInFlightRef.current = true;
    const seq = (saveSeqRef.current += 1);
    save.mutate({
      meetingId,
      text,
      basedOn: activeDraft ? activeDraft.basedOn : (notes.data?.updatedAt ?? null),
      seq,
      scope,
    });
  };

  const triggerEnhance = () => {
    if (!canEnhance || saved.trim() === '' || dirty || enhanceInFlightRef.current || enhancePending || notesScope(meetingId) !== scope) return;
    enhanceInFlightRef.current = true;
    const seq = (enhanceSeqRef.current += 1);
    enhance.mutate({ meetingId, seq, redactedEpoch, scope });
  };

  const handleCopyNotes = () => {
    if (copyableNotes === '' || copyBusyRef.current) return;
    const seq = (copySeqRef.current += 1);
    const settle = (state: CopyFeedbackState) => {
      if (copySeqRef.current !== seq) return;
      copyBusyRef.current = false;
      if (mountedRef.current && notesScope(meetingId) === scope) setCopyFeedback(state);
    };
    copyBusyRef.current = true;
    void copyWorkbenchText(copyableNotes).then(
      (ok) => settle(ok ? 'copied' : 'failed'),
      () => settle('failed'),
    );
  };

  const budgetClass =
    budget.atLimit
      ? 'text-xs font-medium text-destructive tabular-nums'
      : budget.nearLimit
        ? 'text-xs font-medium text-warning tabular-nums'
        : 'text-xs text-muted-foreground tabular-nums';

  return (
    <Card data-testid="meeting-notes">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('notes.title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('notes.private')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Textarea
          ref={areaRef}
          aria-label={t('notes.title')}
          aria-describedby={saveError ? `${charCountId} ${saveErrorId}` : charCountId}
          placeholder={t('notes.placeholder')}
          value={text}
          maxLength={NOTES_MAX * 2}
          rows={6}
          onKeyDown={(e) => {
            if (isImeComposing(e) || e.repeat) return;
            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
              e.preventDefault();
              triggerSave();
            }
          }}
          onChange={(e) => {
            const nextValue = e.target.value;
            if (!withinNotesLimit(nextValue)) return;
            setCopyFeedback('idle');
            setDraftState((prev) => ({
              scope,
              draft: editNotes(prev?.scope === scope ? prev.draft : null, nextValue, notes.data?.updatedAt ?? null),
            }));
          }}
        />
        <div id={charCountId} className="flex flex-wrap items-center justify-between gap-2" data-testid="meeting-notes-char-count" data-tone={budget.tone}>
          <span className={budgetClass}>
            {t('notes.workbench.charCount', { used: budget.used, max: budget.max })}
            {budget.atLimit
              ? ` · ${t('notes.workbench.limitReached')}`
              : budget.nearLimit
                ? ` · ${t('notes.workbench.nearLimit')}`
                : ''}
          </span>
          <span className="text-xs text-muted-foreground">{t('notes.workbench.saveShortcut')}</span>
        </div>
        {onSeek && <MeetingNotesMarkerStrip body={cleanText} onSeek={onSeek} resetKey={scope} />}
        {hasTimestampTokens && onSeek && (
          <div className="space-y-1 rounded-md border border-border bg-muted/30 p-3 text-sm" data-testid="meeting-notes-timestamps">
            <p className="text-xs font-medium text-muted-foreground">{t('notes.timestampsTitle')}</p>
            <ul className="space-y-1">
              {timestampLines.map((line, idx) => (
                <li key={idx} className="whitespace-pre-wrap break-words">
                  {renderNoteLine(line, onSeek, (time) => t('notes.seekTo', { time }))}
                </li>
              ))}
            </ul>
          </div>
        )}
        {saveError && (
          <ErrorText id={saveErrorId}>
            {errorMessage(stale && readField(saveError, 'code') !== 'NOTES_STALE' ? { code: 'NOTES_STALE' } : saveError)}
          </ErrorText>
        )}
        {stale && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            data-testid="meeting-notes-reload"
            onClick={() => {
              saveSeqRef.current += 1;
              saveInFlightRef.current = false;
              setDraftState(null);
              save.reset();
              void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.queryKey({ input: { meetingId } }) });
              // The button goes away with the error: focus goes to the box, not to the page.
              areaRef.current?.focus();
            }}
          >
            {t('notes.reloadLatest')}
          </Button>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={savePending}
            disabled={!dirty || savePending}
            onClick={triggerSave}
            data-testid="meeting-notes-save"
          >
            {t('notes.save')}
          </Button>
          {dirty && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              disabled={savePending}
              onClick={() => {
                if (saveInFlightRef.current || savePending) return;
                saveSeqRef.current += 1;
                saveInFlightRef.current = false;
                setDraftState(null);
                setCopyFeedback('idle');
                save.reset();
                areaRef.current?.focus();
              }}
              data-testid="meeting-notes-discard"
            >
              {t('notes.workbench.discard')}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            disabled={copyableNotes === ''}
            onClick={handleCopyNotes}
            data-testid="meeting-notes-copy"
          >
            {t('notes.workbench.copyNotes')}
          </Button>
          {canEnhance && (
            <Button
              type="button"
              size="sm"
              className="max-md:min-h-11"
              loading={enhancePending}
              disabled={saved.trim() === '' || dirty || enhancePending}
              onClick={triggerEnhance}
              data-testid="meeting-notes-enhance"
            >
              {t('notes.enhance')}
            </Button>
          )}
        </div>
        <p
          role="status"
          aria-live="polite"
          className={copyFeedback === 'failed' ? 'text-xs text-destructive' : copyFeedback === 'copied' ? 'text-xs text-muted-foreground' : 'sr-only'}
          data-testid="meeting-notes-copy-status"
        >
          {copyFeedback === 'copied' ? t('notes.workbench.copied') : copyFeedback === 'failed' ? t('notes.workbench.copyFailed') : ''}
        </p>
        {canEnhance && <p className="text-xs text-muted-foreground">{dirty ? t('notes.saveFirst') : t('notes.enhanceHint')}</p>}
        {enhancePending && <p role="status" aria-live="polite">{tr('vy.running')}</p>}
        {enhanceError && <ErrorText>{errorMessage(enhanceError)}</ErrorText>}
        {answer?.state === 'failed' && <ErrorText>{`${tr('vy.failed')} ${codeText(tr, answer.errorCode) ?? tr('vy.codes.default')}`}</ErrorText>}
        {answer?.state === 'ready' && (
          <NotesPreviewPanel
            key={`${scope}:${answer.runId}`}
            meetingId={meetingId}
            runId={answer.runId}
            onCopied={() => {
              enhanceSeqRef.current += 1;
              enhanceInFlightRef.current = false;
              enhance.reset();
            }}
            minutesTemplate={minutesTemplate}
            {...(onSeek ? { onSeek } : {})}
          />
        )}
      </CardContent>
    </Card>
  );
}

function MeetingNotesMarkerStrip({
  body,
  onSeek,
  resetKey,
}: {
  body: string;
  onSeek: (seconds: number) => void;
  resetKey?: string | undefined;
}) {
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
              className={`inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5 text-left text-xs hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${liveMarkerToneClass(marker.category)}`}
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
