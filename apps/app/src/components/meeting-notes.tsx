// SPDX-License-Identifier: AGPL-3.0-only
// "Ghi chú của tôi" (Meetings A5, #3163): the recorder's own rough notes of a meeting, theirs alone, saved without any AI. "Viết lại đầy đủ" asks the recorder's own Vy to expand them with the
// transcript into the sections of the meeting's template (or one block); what comes back is read here first, the recorder's own lines in one style and every line Vy added in another, "Vy thêm
// từ bản ghi", with the time of the transcript line it rests on, and only the recorder's own click copies it into their draft (where it stays Vy's text until the recorder has read it).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Textarea } from '@ludy/ui/components/textarea';
import { NOTES_BODY_MAX, type MinutesTemplateCopy } from '@ludy/kernel-contract';
import { ErrorText } from './ui.tsx';
import { codeText, sectionHeadingText } from './meeting-results.tsx';
import { clock } from './meeting-transcript.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

// Reading the notes and the expansion are sensitive reads that leave an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const NOTES_MAX = NOTES_BODY_MAX;

export type NoteTimestampPart =
  | { kind: 'text'; text: string }
  | { kind: 'timestamp'; label: string; seconds: number };

// Linear-time matcher for [mm:ss] or [h:mm:ss] tokens with no nested quantifiers or backtracking.
const NOTE_TIMESTAMP_RE = /\[(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\]/g;

/** Splits a note line into plain text and [mm:ss] / [hh:mm:ss] timestamp segments. */
export function parseNoteTimestamps(text: string): NoteTimestampPart[] {
  if (text === '') return [];
  const parts: NoteTimestampPart[] = [];
  let lastIndex = 0;
  NOTE_TIMESTAMP_RE.lastIndex = 0;
  for (const match of text.matchAll(NOTE_TIMESTAMP_RE)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      parts.push({ kind: 'text', text: text.slice(lastIndex, index) });
    }
    const first = Number(match[1]);
    const second = Number(match[2]);
    const third = match[3] !== undefined ? Number(match[3]) : null;
    const seconds = third !== null ? first * 3600 + second * 60 + third : first * 60 + second;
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
            className="inline-flex items-center rounded px-1 font-mono text-xs text-link underline underline-offset-2 hover:opacity-80 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11"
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
 * The input of a save: the text as the recorder wrote it and the `updatedAt` of the notes it was loaded from, so notes that changed since (a brief put into them, another tab) are refused with NOTES_STALE
 * instead of being overwritten by the older text (#5786).
 */
export function notesSaveInput(meetingId: string, text: string, loadedAt: string | null) {
  return { meetingId, body: text.trim(), basedOn: loadedAt };
}

/** A draft keeps the stamp of the notes it started from: a refetch that brings newer notes under an open draft must not move it, or the save would pass with the older text over the newer notes. */
export type NotesDraft = { text: string; basedOn: string | null };
/** What the draft is after a save that sent `sent`: gone when nothing was typed since, else the newer text kept and based on the stamp the save returned, so keystrokes made while it was in flight are not thrown away (and are not stale against it). */
export function draftAfterSave(draft: NotesDraft | null, sent: string, savedAt: string | null): NotesDraft | null {
  return draft !== null && draft.text !== sent ? { text: draft.text, basedOn: savedAt } : null;
}
/** The box limit is in code points like the server's; `maxLength` (UTF-16 units) is only the outer bound, twice the limit, since an astral character is two units. */
export const withinNotesLimit = (text: string): boolean => Array.from(text).length <= NOTES_MAX;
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
  const preview = useQuery({ ...orpc.meetings.results.enhancePreview.queryOptions({ input: { meetingId, runId } }), ...READ_ONCE });
  const copy = useMutation({
    mutationFn: () => orpc.meetings.results.copySummary.call({ meetingId, runId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key() });
      onCopied();
    },
  });
  if (preview.isPending) return null;
  if (preview.error) return <ErrorText>{errorMessage(preview.error)}</ErrorText>;
  const { enhanced, template, dropped } = preview.data;
  return (
    <div className="space-y-3 rounded-lg border p-3" data-testid="notes-preview">
      <p className="text-sm">{t('notes.ready')}</p>
      {enhanced.sections.map((section) => (
        <div key={section.key ?? 'all'} className="space-y-1">
          {section.key !== null && <h3 className="text-xs font-medium text-muted-foreground">{sectionHeadingText(t as unknown as (key: never) => string, template, minutesTemplate, section.key)}</h3>}
          <ul className="space-y-1 text-sm">
            {section.lines.map((line, i) => (
              <li key={`${i}-${line.text}`} className={line.own ? 'text-foreground' : 'rounded border border-dashed px-2 py-1 italic text-muted-foreground'} data-own={line.own ? 'true' : 'false'}>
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
                          className="inline-flex items-center rounded bg-muted px-1.5 font-mono text-xs not-italic underline underline-offset-2 hover:opacity-80 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11"
                          aria-label={t('notes.seekTo', { time: clock(line.seconds) })}
                          title={t('notes.chipTitle')}
                          onClick={() => onSeek(line.seconds!)}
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
      ))}
      {dropped > 0 && <p className="text-xs text-muted-foreground">{t('notes.dropped', { count: String(dropped) })}</p>}
      <p className="text-xs text-muted-foreground">{t('notes.copyReplaces')}</p>
      {copy.error && <ErrorText>{errorMessage(copy.error)}</ErrorText>}
      {copy.isSuccess ? <p role="status">{tr('vy.copied')}</p> : (
        <Button size="sm" loading={copy.isPending} onClick={() => copy.mutate()}>
          {tr('vy.copy')}
        </Button>
      )}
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
  const notes = useQuery({ ...orpc.meetings.results.notesGet.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const status = useQuery(orpc.meetings.results.summaryStatus.queryOptions({ input: { meetingId } }));
  const [draft, setDraft] = useState<NotesDraft | null>(null);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const saved = notes.data?.body ?? '';
  const text = draft?.text ?? saved;
  const dirty = draft !== null && draft.text.trim() !== saved.trim();
  const save = useMutation({
    mutationFn: () => orpc.meetings.results.notesSave.call(notesSaveInput(meetingId, text, draft ? draft.basedOn : (notes.data?.updatedAt ?? null))),
    onSuccess: (done) => {
      // The saved text goes into the cache before the draft is let go, so a keystroke right after the save starts from what was saved, not from the text before it.
      queryClient.setQueryData(orpc.meetings.results.notesGet.queryKey({ input: { meetingId } }), { meetingId, body: done.saved ? text.trim() : '', updatedAt: done.updatedAt });
      setDraft((d) => draftAfterSave(d, text, done.updatedAt));
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.key() });
    },
  });
  // Notes that changed since they were opened (a brief put into them): the save was refused, and the box offers the latest text instead of a silent overwrite (#5786).
  const stale = (save.error as { code?: string } | null)?.code === 'NOTES_STALE';
  const enhance = useMutation({ mutationFn: () => orpc.meetings.results.enhance.call({ meetingId }) });
  const lastEpochRef = useRef(redactedEpoch);
  const enhanceResetRef = useRef(enhance.reset);
  enhanceResetRef.current = enhance.reset;
  useEffect(() => {
    if (redactedEpoch !== lastEpochRef.current) {
      lastEpochRef.current = redactedEpoch;
      enhanceResetRef.current();
    }
  }, [redactedEpoch]);
  if (notes.isPending || notes.error) return notes.error ? <ErrorText>{errorMessage(notes.error)}</ErrorText> : null;
  const answer = enhance.data;
  const canEnhance = status.data?.enabled === true;
  const timestampLines = onSeek ? text.split('\n').filter((line) => line.trim() !== '') : [];
  const hasTimestampTokens = onSeek !== undefined && timestampLines.some((line) => parseNoteTimestamps(line).some((part) => part.kind === 'timestamp'));
  return (
    <Card data-testid="meeting-notes">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('notes.title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('notes.private')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Textarea ref={areaRef} aria-label={t('notes.title')} placeholder={t('notes.placeholder')} value={text} maxLength={NOTES_MAX * 2} rows={6} onChange={(e) => withinNotesLimit(e.target.value) && setDraft((d) => editNotes(d, e.target.value, notes.data?.updatedAt ?? null))} />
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
        {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
        {stale && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setDraft(null);
              save.reset();
              void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
              // The button goes away with the error: focus goes to the box, not to the page.
              areaRef.current?.focus();
            }}
          >
            {t('notes.reloadLatest')}
          </Button>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" loading={save.isPending} disabled={!dirty} onClick={() => save.mutate()}>
            {t('notes.save')}
          </Button>
          {canEnhance && (
            <Button size="sm" loading={enhance.isPending} disabled={saved.trim() === '' || dirty} onClick={() => enhance.mutate()}>
              {t('notes.enhance')}
            </Button>
          )}
        </div>
        {canEnhance && <p className="text-xs text-muted-foreground">{dirty ? t('notes.saveFirst') : t('notes.enhanceHint')}</p>}
        {enhance.isPending && <p role="status">{tr('vy.running')}</p>}
        {enhance.error && <ErrorText>{errorMessage(enhance.error)}</ErrorText>}
        {answer?.state === 'failed' && <ErrorText>{`${tr('vy.failed')} ${codeText(tr, answer.errorCode) ?? tr('vy.codes.default')}`}</ErrorText>}
        {answer?.state === 'ready' && <NotesPreviewPanel key={answer.runId} meetingId={meetingId} runId={answer.runId} onCopied={() => enhance.reset()} minutesTemplate={minutesTemplate} {...(onSeek ? { onSeek } : {})} />}
      </CardContent>
    </Card>
  );
}
