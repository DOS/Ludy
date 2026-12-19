// SPDX-License-Identifier: AGPL-3.0-only
// The table of contents of a meeting on its page (#3844): chapters, each a short title and the time of the transcript line it starts at. Every reader of the meeting sees the published set and a click
// takes the transcript to that line; the recorder also writes their own draft by hand (a title and the line it starts at, picked from the transcript), which is shared with the minutes when they
// press Publish in the minutes box. Nothing here needs AI. Titles are shown as plain text.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { CHAPTER_TITLE_MAX, CHAPTERS_MAX, type Chapter } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  computeChapterSpans,
  copyAnalyticsText,
  filterChapters,
  formatChapterSpan,
  formatChaptersToc,
  transcriptDurationSeconds,
  type ChapterWithSpan,
} from '../lib/meeting-analytics-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// Reading chapters and the transcript are sensitive reads that leave an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

// The refusals the editor can explain in the person's language; any other error shows the generic message.
const REFUSALS = ['CHAPTER_NOT_ANCHORED', 'CHAPTER_DUPLICATE_SECOND', 'CHAPTER_TITLE_EMPTY', 'CHAPTER_TITLE_TOO_LONG', 'CHAPTER_TITLE_MULTILINE', 'CHAPTER_TITLE_CONTACT', 'CHAPTER_TITLE_CONTROL', 'CHAPTERS_ALREADY_COPIED', 'CHAPTERS_STALE', 'DRAFT_CHAPTERS_EXIST', 'DRAFT_NOT_REVIEWED'] as const;
type Refusal = (typeof REFUSALS)[number];
const refusalOf = (error: unknown): Refusal | null => {
  const e = error as { code?: unknown; data?: { code?: unknown } | null } | null;
  const code = typeof e?.code === 'string' && e.code !== '' ? e.code : e?.data?.code;
  return REFUSALS.find((r) => r === code) ?? null;
};

function isDraftStaleError(error: unknown): boolean {
  const e = error as { code?: unknown; data?: { code?: unknown } | null } | null;
  if (e?.code === 'DRAFT_STALE' || e?.data?.code === 'DRAFT_STALE') return true;
  return error instanceof Error && error.message === 'DRAFT_STALE';
}

interface Row {
  // Stable React key for this row: the server chapter id for loaded rows, or a monotonic local id for newly added rows.
  clientId: string;
  // True while the row is Vy's, unread (the badge only; the mark itself is the database's).
  vy: boolean;
  title: string;
  // The whole second of the line the chapter starts at, as the select holds it; '' while none is picked.
  second: string;
}

interface SaveChaptersPayload {
  targetMeetingId: string;
  chapters: Array<{ title: string; startSeconds: number }>;
  basedOn: string | undefined;
}

// The published list: a time, a title (as a jump button), and its computed duration span.
function ChapterList({
  chapters,
  onJump,
  jumpLabel,
  formatSpan,
}: {
  chapters: readonly ChapterWithSpan[];
  onJump: (seconds: number) => void;
  jumpLabel: string;
  formatSpan: (spanSeconds: number | null) => string | null;
}) {
  return (
    <ol className="space-y-1 text-sm" data-testid="chapter-list">
      {chapters.map((c) => {
        const span = formatSpan(c.spanSeconds);
        return (
          <li key={c.id} className="flex items-center justify-between gap-2">
            <button type="button" className="flex min-w-0 flex-1 items-baseline gap-3 rounded px-1 py-1 text-left hover:bg-muted max-md:min-h-11 max-md:items-center" title={jumpLabel} onClick={() => onJump(c.startSeconds)}>
              <span className="font-mono text-xs text-muted-foreground">{clock(c.startSeconds)}</span>
              <span>{c.title}</span>
            </button>
            {span && (
              <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums" data-testid="chapter-span">
                {span}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

// Published chapters toolbar (diacritic-insensitive quick-filter when >= 4 chapters, 1-click Copy TOC) and list.
// Keyed by `meetingId` so filter text and copy feedback reset cleanly when switching meetings.
function PublishedChaptersSection({
  chapters,
  isRecorder,
  onJump,
}: {
  chapters: readonly ChapterWithSpan[];
  isRecorder: boolean;
  onJump: (seconds: number) => void;
}) {
  const t = useTranslations('meetings.chapters');
  const [filterQuery, setFilterQuery] = useState('');
  const composingRef = useRef(false);
  const copy = useCopyFeedback(copyAnalyticsText);

  const showFilter = chapters.length >= 4;
  const visibleChapters = showFilter ? filterChapters(chapters, filterQuery) : chapters;
  const formatSpan = (spanSeconds: number | null) =>
    formatChapterSpan(spanSeconds, {
      seconds: (seconds) => t('spanSeconds', { seconds }),
      minutes: (minutes) => t('spanMinutes', { minutes }),
      hours: (hours) => t('spanHours', { hours }),
      hoursMinutes: (hours, minutes) => t('spanHoursMinutes', { hours, minutes }),
    });
  const tocText = formatChaptersToc(visibleChapters, { formatSpan });

  return (
    <div className="space-y-2">
      {isRecorder && <h3 className="text-xs font-medium text-muted-foreground">{t('publishedTitle')}</h3>}
      <div className="flex flex-wrap items-center gap-2">
        {showFilter && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              type="search"
              aria-label={t('filterLabel')}
              placeholder={t('filterPlaceholder')}
              value={filterQuery}
              maxLength={CHAPTER_TITLE_MAX}
              onChange={(e) => setFilterQuery(e.target.value)}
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
                if (e.key === 'Escape' && !isComposing && filterQuery !== '') {
                  e.preventDefault();
                  setFilterQuery('');
                }
              }}
              className="h-8 w-56 max-md:min-h-11"
              data-testid="chapters-filter"
            />
            {filterQuery !== '' && (
              <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setFilterQuery('')} data-testid="chapters-filter-clear">
                {t('filterClear')}
              </Button>
            )}
          </div>
        )}
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" disabled={tocText === ''} onClick={() => copy.run(tocText)} data-testid="chapters-copy-toc">
          {copy.state === 'copied' ? t('copiedToc') : t('copyToc')}
        </Button>
        <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="chapters-copy-status">
          {copy.state === 'copied' ? t('copiedTocStatus') : copy.state === 'failed' ? t('copyFailed') : null}
        </span>
      </div>
      {visibleChapters.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="chapters-filter-empty">
          <span>{t('filterEmpty')}</span>
          <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setFilterQuery('')} data-testid="chapters-filter-reset">
            {t('filterReset')}
          </Button>
        </div>
      ) : (
        <ChapterList chapters={visibleChapters} onJump={onJump} jumpLabel={t('jump')} formatSpan={formatSpan} />
      )}
    </div>
  );
}

// The recorder's editor: one row for each chapter, a title and the line it starts at.
function ChapterEditor({ meetingId, base, draftVersion }: { meetingId: string; base: readonly Chapter[]; draftVersion: string | undefined }) {
  const t = useTranslations('meetings.chapters');
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const savingRef = useRef(false);
  const nextRowIdRef = useRef(0);
  const transcript = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  // The lines a chapter may start at: the first line of each whole second.
  const lines: Array<{ second: number; label: string }> = [];
  for (const segment of transcript.data?.segments ?? []) {
    const second = Math.floor(segment.startSeconds);
    if (lines.some((l) => l.second === second)) continue;
    lines.push({ second, label: `${clock(second)} · ${segment.text.length > 60 ? `${segment.text.slice(0, 60)}…` : segment.text}` });
  }
  const initial: Row[] = base.map((c) => ({ clientId: c.id, vy: c.tainted, title: c.title, second: String(c.startSeconds) }));
  const [rows, setRows] = useState<Row[] | null>(null);
  const [saved, setSaved] = useState(false);
  const baseKey = JSON.stringify(base.map((c) => [c.id, c.title, c.startSeconds, c.tainted]));
  const prevBaseKeyRef = useRef(baseKey);
  useEffect(() => {
    if (prevBaseKeyRef.current !== baseKey) {
      prevBaseKeyRef.current = baseKey;
      setRows(null);
    }
  }, [baseKey]);
  const save = useMutation({
    mutationFn: (payload: SaveChaptersPayload) =>
      orpc.meetings.results.chaptersSave.call({
        meetingId: payload.targetMeetingId,
        chapters: payload.chapters,
        // The draft set this editor was given: one changed since (a redaction, an erase, a new draft) is refused, DRAFT_STALE (#5926).
        ...(payload.basedOn === undefined ? {} : { basedOn: payload.basedOn }),
      }),
    onSuccess: (_data, payload) => {
      if (mountedRef.current) {
        setRows(null);
        setSaved(true);
      }
      const input = { meetingId: payload.targetMeetingId };
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.chaptersGet.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input }) });
    },
    onError: (error, payload) => {
      if (isDraftStaleError(error)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.results.chaptersGet.key({ input: { meetingId: payload.targetMeetingId } }),
        });
      }
    },
    onSettled: () => {
      savingRef.current = false;
    },
  });
  const current = rows ?? initial;
  const change = (next: Row[]) => {
    if (savingRef.current || save.isPending) return;
    setSaved(false);
    if (save.isError || save.error !== null) save.reset();
    setRows(next);
  };
  const addRow = () => {
    if (savingRef.current || save.isPending) return;
    nextRowIdRef.current += 1;
    change([...current, { clientId: `local-${nextRowIdRef.current}`, vy: false, title: '', second: '' }]);
  };
  const complete = current.every((r) => r.title.trim() !== '' && r.second !== '');
  const handleSave = () => {
    if (savingRef.current || save.isPending || rows === null || !complete) return;
    savingRef.current = true;
    save.mutate({
      targetMeetingId: meetingId,
      chapters: current.map((r) => ({ title: r.title, startSeconds: Number(r.second) })),
      basedOn: draftVersion,
    });
  };
  const refusal = save.error ? refusalOf(save.error) : null;
  return (
    <div className="space-y-3" data-testid="chapter-editor">
      {current.length === 0 && <p className="text-sm text-muted-foreground">{lines.length === 0 ? t('noTranscript') : t('none')}</p>}
      {current.map((row) => (
        <div key={row.clientId} className="flex flex-wrap items-center gap-2" data-testid="chapter-row">
          <Input
            aria-label={t('titleLabel')}
            placeholder={t('titlePlaceholder')}
            value={row.title}
            maxLength={CHAPTER_TITLE_MAX}
            disabled={save.isPending}
            className="min-w-48 flex-1"
            onChange={(e) => change(current.map((r) => (r.clientId === row.clientId ? { ...r, title: e.target.value } : r)))}
          />
          <NativeSelect
            aria-label={t('lineLabel')}
            value={row.second}
            disabled={save.isPending}
            className="max-w-xs"
            onChange={(e) => change(current.map((r) => (r.clientId === row.clientId ? { ...r, second: e.target.value } : r)))}
          >
            <NativeSelectOption value="">{t('lineLabel')}</NativeSelectOption>
            {lines.map((l) => (
              <NativeSelectOption key={l.second} value={String(l.second)}>
                {l.label}
              </NativeSelectOption>
            ))}
            {/* A chapter saved at a second this transcript no longer has stays visible, so it can be moved or removed. */}
            {row.second !== '' && !lines.some((l) => String(l.second) === row.second) && <NativeSelectOption value={row.second}>{clock(Number(row.second))}</NativeSelectOption>}
          </NativeSelect>
          {row.vy && <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground" data-testid="chapter-vy-badge">{t('unreadBadge')}</span>}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11 max-md:min-w-11"
            aria-label={t('remove')}
            disabled={save.isPending}
            onClick={() => change(current.filter((r) => r.clientId !== row.clientId))}
          >
            ×
          </Button>
        </div>
      ))}
      {refusal ? <ErrorText>{t(`errors.${refusal}`)}</ErrorText> : save.error ? <ErrorText>{errorMessage(save.error)}</ErrorText> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={save.isPending || current.length >= CHAPTERS_MAX || lines.length === 0} onClick={addRow}>
          {t('add')}
        </Button>
        <Button type="button" size="sm" loading={save.isPending} disabled={save.isPending || rows === null || !complete} onClick={handleSave}>
          {t('save')}
        </Button>
      </div>
      <p role="status" aria-live="polite" className="text-sm empty:hidden">{saved ? t('saved') : null}</p>
    </div>
  );
}

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'CHAPTERS_TIMEOUT', 'CHAPTERS_FAILED', 'CHAPTERS_UNPARSABLE', 'CHAPTERS_EMPTY', 'CHAPTERS_TOO_LONG', 'CHAPTERS_NO_TRANSCRIPT'] as const;
const runCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

// The recorder's own Vy writing the chapters: ask, wait for the one answer, then copy it into the draft with a click of their own. Shown to the recorder only, and only when this system lets Vy
// write (the status says so); nothing is shared from here, and the copied chapters stay marked as Vy's until the recorder confirms they read them.
function VyChapters({ meetingId, hasModelDraft }: { meetingId: string; hasModelDraft: boolean }) {
  const t = useTranslations('meetings.chapters');
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const askingRef = useRef(false);
  const copyingRef = useRef(false);
  const status = useQuery({
    ...orpc.meetings.results.chaptersStatus.queryOptions({ input: { meetingId } }),
    refetchOnWindowFocus: false,
  });
  const ask = useMutation({
    mutationFn: (targetMeetingId: string) => orpc.meetings.results.chaptersRun.call({ meetingId: targetMeetingId }),
    onSettled: () => {
      askingRef.current = false;
    },
  });
  const copy = useMutation({
    mutationFn: (vars: { targetMeetingId: string; runId: string }) =>
      orpc.meetings.results.chaptersCopy.call({ meetingId: vars.targetMeetingId, runId: vars.runId }),
    onSuccess: (_data, vars) => {
      if (mountedRef.current) ask.reset();
      const input = { meetingId: vars.targetMeetingId };
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.chaptersGet.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input }) });
    },
    onSettled: () => {
      copyingRef.current = false;
    },
  });
  if (!status.data?.enabled) return null;
  const answer = ask.data;
  const copyRefusal = copy.error ? refusalOf(copy.error) : null;
  const busy = ask.isPending || copy.isPending;
  const startAsk = () => {
    if (askingRef.current || copyingRef.current || busy) return;
    askingRef.current = true;
    copy.reset();
    ask.reset();
    ask.mutate(meetingId);
  };
  const startCopy = (runId: string) => {
    if (copyingRef.current || askingRef.current || busy) return;
    copyingRef.current = true;
    copy.mutate({ targetMeetingId: meetingId, runId });
  };
  return (
    <div className="space-y-2 rounded-lg border p-3" data-testid="vy-chapters">
      <p className="text-sm font-medium">{t('vy.title')}</p>
      <p className="text-xs text-muted-foreground">{t('vy.desc')}</p>
      {/* One live region that is always in the page, so the changes are announced. */}
      <div role="status" aria-live="polite" className="space-y-2 empty:mb-0">
        {ask.isPending && <p>{t('vy.running')}</p>}
        {answer?.state === 'ready' && !copy.isSuccess && <p data-testid="vy-chapters-ready">{t('vy.ready')}</p>}
        {copy.isSuccess && <p>{t('vy.copied')}</p>}
      </div>
      {answer?.state === 'ready' && !copy.isSuccess && (
        <div className="space-y-2">
          {hasModelDraft && <p className="text-xs text-muted-foreground">{t('vy.copyReplaces')}</p>}
          <Button type="button" size="sm" loading={copy.isPending} disabled={busy} onClick={() => startCopy(answer.runId)}>
            {t('vy.copy')}
          </Button>
        </div>
      )}
      {answer?.state === 'failed' && <ErrorText>{`${t('vy.failed')} ${t(`vy.codes.${runCodeOf(answer.errorCode)}`)}`}</ErrorText>}
      {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
      {copyRefusal ? <ErrorText>{t(`errors.${copyRefusal}`)}</ErrorText> : copy.error ? <ErrorText>{errorMessage(copy.error)}</ErrorText> : null}
      {!ask.isPending && answer?.state !== 'ready' && (
        <Button type="button" size="sm" variant={answer ? 'outline' : 'default'} disabled={busy} onClick={startAsk}>
          {answer ? t('vy.restart') : t('vy.start')}
        </Button>
      )}
    </div>
  );
}

// The recorder's own confirmation that they read the chapters Vy wrote: the rows on screen that carry the mark, named exactly, lose it, and only then can the minutes be published.
function ConfirmRead({ meetingId, ids }: { meetingId: string; ids: string[] }) {
  const t = useTranslations('meetings.chapters');
  const confirmingRef = useRef(false);
  const review = useMutation({
    mutationFn: (payload: { targetMeetingId: string; ids: string[] }) =>
      orpc.meetings.results.review.call({ meetingId: payload.targetMeetingId, confirmed: true, ids: payload.ids }),
    onSuccess: (_data, payload) => {
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.results.chaptersGet.key({ input: { meetingId: payload.targetMeetingId } }),
      });
    },
    onSettled: () => {
      confirmingRef.current = false;
    },
  });
  const handleConfirm = () => {
    if (confirmingRef.current || review.isPending || ids.length === 0) return;
    confirmingRef.current = true;
    review.mutate({ targetMeetingId: meetingId, ids: [...ids] });
  };
  return (
    <div className="space-y-2" data-testid="chapters-unread">
      <p className="text-xs text-muted-foreground">{t('unreadNote')}</p>
      <Button type="button" size="sm" variant="outline" loading={review.isPending} disabled={review.isPending} onClick={handleConfirm}>
        {t('confirm')}
      </Button>
      {review.error && <ErrorText>{errorMessage(review.error)}</ErrorText>}
    </div>
  );
}

export function MeetingChapters({
  meetingId,
  isRecorder,
  onJump,
  redactedEpoch = 0,
  totalDurationSeconds,
}: {
  meetingId: string;
  isRecorder: boolean;
  onJump: (seconds: number) => void;
  redactedEpoch?: number;
  totalDurationSeconds?: number | null;
}) {
  const t = useTranslations('meetings.chapters');
  const chapters = useQuery({ ...orpc.meetings.results.chaptersGet.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  // Cache-only read of the transcript for last-chapter duration when available: enabled: false guarantees 0 extra RPCs.
  const cachedTranscript = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }), ...READ_ONCE, enabled: false });
  if (chapters.isPending) return null;
  if (chapters.error) return <ErrorText>{errorMessage(chapters.error)}</ErrorText>;
  const { draft, published } = chapters.data;
  // The draft rows on screen that Vy wrote and the recorder has not read: the confirmation names exactly these.
  const unreadIds = draft.filter((c) => c.tainted).map((c) => c.id);
  // A reader of a meeting with no published chapters sees no card at all.
  if (!isRecorder && published.length === 0) return null;
  const segments = !cachedTranscript.error && cachedTranscript.data ? cachedTranscript.data.segments : [];
  const effectiveDuration =
    totalDurationSeconds !== undefined && totalDurationSeconds !== null && Number.isFinite(totalDurationSeconds) && totalDurationSeconds > 0
      ? totalDurationSeconds
      : (transcriptDurationSeconds(segments, 'published') ?? transcriptDurationSeconds(segments));
  const publishedWithSpans = computeChapterSpans(published, effectiveDuration);
  return (
    <Card data-testid="meeting-chapters">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{isRecorder ? t('draftNote') : t('readerNote')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {publishedWithSpans.length > 0 && (
          <PublishedChaptersSection key={meetingId} chapters={publishedWithSpans} isRecorder={isRecorder} onJump={onJump} />
        )}
        {isRecorder && (
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">{t('draftTitle')}</h3>
            <VyChapters key={`vy-chapters-${meetingId}-${redactedEpoch}`} meetingId={meetingId} hasModelDraft={draft.some((c) => c.tainted)} />
            {unreadIds.length > 0 && <ConfirmRead key={`confirm-read-${meetingId}`} meetingId={meetingId} ids={unreadIds} />}
            {/* The draft if there is one, else a copy of the published set to edit (the next publish replaces it). */}
            <ChapterEditor key={meetingId} meetingId={meetingId} base={draft.length > 0 ? draft : published} draftVersion={chapters.data.draftVersion} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
