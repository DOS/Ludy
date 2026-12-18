// SPDX-License-Identifier: AGPL-3.0-only
// "Còn bỏ ngỏ" (#4768): the recorder's own Vy reads the transcript once, on a click, and lists the questions that were asked and that it did not see answered, and the topics where a decision was raised and not taken.
// Each line shows the time of the transcript line it rests on and a click takes the transcript there. The answer lives only in this component's state: nothing is saved, shared or made a task from here. The one write
// is the recorder's own click "Thêm vào ghi chú của tôi", which appends the line to their own notes by the existing notes commands (theirs alone, they go with the meeting). Lines are plain text. Absent when AI is off
// (the status says so), for a person who is not the recorder, and for a meeting with no transcript.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { OpenPointsAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { appendNoteLine, noteLineFor } from '../lib/series-notes.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  OPEN_POINT_KIND_FILTERS,
  copyAnalysisText,
  filterOpenPoints,
  formatOpenPointsPlainText,
  planCarryAllOpenPoints,
  summarizeOpenPoints,
  type IndexedOpenPoint,
  type OpenPointKindFilter,
} from '../lib/meeting-analysis-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'OPEN_POINTS_TIMEOUT', 'OPEN_POINTS_FAILED', 'OPEN_POINTS_TOO_LONG', 'OPEN_POINTS_NO_TRANSCRIPT', 'OPEN_POINTS_BUSY'] as const;
export const openPointsRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

type BulkCarryStatus =
  | { kind: 'done'; count: number }
  | { kind: 'already' }
  | { kind: 'partial'; added: number; skipped: number }
  | { kind: 'full' }
  | null;

export function MeetingOpenPoints({ meetingId, isRecorder, hasTranscript, onJump }: { meetingId: string; isRecorder: boolean; hasTranscript: boolean; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.openPoints');
  const status = useQuery({ ...orpc.meetings.openPoints.status.queryOptions({ input: { meetingId } }), enabled: isRecorder && hasTranscript });
  const run = useMutation({ mutationFn: () => orpc.meetings.openPoints.list.call({ meetingId }) });
  // The recorder alone, with a transcript to read, and only when this system lets Vy work: otherwise no card and no word about it.
  if (!isRecorder || !hasTranscript || !status.data?.enabled) return null;
  const answer = run.data;
  return (
    <Card data-testid="meeting-open-points">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button size="sm" variant={answer ? 'outline' : 'default'} className="max-md:min-h-11 focus-visible:ring-2" loading={run.isPending} disabled={run.isPending} onClick={() => run.mutate()} data-testid="open-points-run">
          {answer ? t('restart') : t('button')}
        </Button>
        {/* One live region that is always in the page, so the changes are announced. */}
        <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
          {run.isPending && <p className="text-xs">{t('running')}</p>}
          {/* What the answer is, said once when it arrives; the lists below it are not read out, the member moves to them (WCAG 4.1.3). */}
          {answer?.state === 'listed' && !run.isPending && <p className="sr-only">{t('found', { questions: answer.questions.length, decisions: answer.decisions.length })}</p>}
          {answer?.state === 'none' && !run.isPending && <p className="sr-only">{t('none')}</p>}
        </div>
        {run.error && <ErrorText>{errorMessage(run.error)}</ErrorText>}
        {answer && !run.isPending && <OpenPointsResult key={run.submittedAt} answer={answer} meetingId={meetingId} onJump={onJump} />}
      </CardContent>
    </Card>
  );
}

// What the one answer shows: the two lists, or "no suggestion", or the fixed words of a failure. A click on a time only moves the transcript; the only write is the recorder's own "add to my notes".
export function OpenPointsResult({ answer, meetingId, onJump }: { answer: OpenPointsAnswer; meetingId: string; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.openPoints');
  const [kindFilter, setKindFilter] = useState<OpenPointKindFilter>('all');
  const [carriedKeys, setCarriedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkStatus, setBulkStatus] = useState<BulkCarryStatus>(null);
  const copy = useCopyFeedback(copyAnalysisText);

  const markCarried = (keys: readonly string[]) => {
    if (keys.length === 0) return;
    setCarriedKeys((prev) => {
      const next = new Set(prev);
      for (const key of keys) next.add(key);
      return next;
    });
  };

  const carryAll = useMutation({
    mutationFn: async (entries: readonly IndexedOpenPoint[]) => {
      const notes = await orpc.meetings.results.notesGet.call({ meetingId });
      const plan = planCarryAllOpenPoints(
        notes?.body ?? '',
        entries,
        (kind, text) => t(`note.${kind}`, { text }),
        clock,
      );
      if (plan.addedKeys.length === 0) {
        return { plan, saved: false };
      }
      await orpc.meetings.results.notesSave.call({
        meetingId,
        body: plan.nextBody,
        basedOn: notes?.updatedAt ?? null,
      });
      return { plan, saved: true };
    },
    onSuccess: ({ plan, saved }) => {
      markCarried([...plan.addedKeys, ...plan.alreadyPresentKeys]);
      if (saved) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
      }
      if (plan.addedKeys.length > 0 && plan.hitLimit) {
        setBulkStatus({ kind: 'partial', added: plan.addedKeys.length, skipped: plan.skippedKeys.length });
      } else if (plan.addedKeys.length > 0) {
        setBulkStatus({ kind: 'done', count: plan.addedKeys.length });
      } else if (plan.hitLimit) {
        setBulkStatus({ kind: 'full' });
      } else {
        setBulkStatus({ kind: 'already' });
      }
    },
    onError: () => {
      setBulkStatus(null);
    },
  });

  if (answer.state === 'none') {
    return (
      <p className="text-sm text-muted-foreground" data-testid="open-points-none">
        {t('none')}
      </p>
    );
  }
  if (answer.state === 'failed') {
    return (
      <div data-testid="open-points-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${openPointsRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }

  const counts = summarizeOpenPoints(answer);
  const filtered = filterOpenPoints(answer, kindFilter);
  const visibleEntries: IndexedOpenPoint[] = [...filtered.questions, ...filtered.decisions];
  const uncarriedVisible = visibleEntries.filter((entry) => !carriedKeys.has(entry.key));

  const handleCopy = () => {
    const plainText = formatOpenPointsPlainText(filtered, clock, {
      title: t('title'),
      questions: t('questions'),
      decisions: t('decisions'),
    });
    copy.run(plainText);
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="open-points-answer">
      <div className="space-y-2 border-b border-border pb-3" data-testid="open-points-workbench">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterLabel')}>
            {OPEN_POINT_KIND_FILTERS.map((kind) => {
              const pressed = kindFilter === kind;
              return (
                <Button
                  key={kind}
                  type="button"
                  size="sm"
                  variant={pressed ? 'default' : 'outline'}
                  aria-pressed={pressed}
                  className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
                  onClick={() => setKindFilter(kind)}
                  data-open-points-filter={kind}
                >
                  {t(`workbench.filters.${kind}`, { count: String(counts[kind]) })}
                </Button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11 focus-visible:ring-2"
              disabled={visibleEntries.length === 0}
              onClick={handleCopy}
              data-open-points-copy="true"
            >
              {t('workbench.copy')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
              loading={carryAll.isPending}
              disabled={carryAll.isPending || uncarriedVisible.length === 0}
              onClick={() => {
                setBulkStatus(null);
                carryAll.mutate(uncarriedVisible);
              }}
              data-open-points-carry-all="true"
            >
              {visibleEntries.length > 0 && uncarriedVisible.length === 0
                ? t('workbench.allCarried')
                : t('workbench.carryAll', { count: String(uncarriedVisible.length) })}
            </Button>
          </div>
        </div>
        <div role="status" aria-live="polite" className="space-y-1 text-xs text-muted-foreground empty:hidden" data-testid="open-points-workbench-status">
          {copy.state === 'copied' && <p>{t('workbench.copied')}</p>}
          {copy.state === 'failed' && <p>{t('workbench.copyFailed')}</p>}
          {bulkStatus?.kind === 'done' && <p>{t('workbench.carryAllDone', { count: String(bulkStatus.count) })}</p>}
          {bulkStatus?.kind === 'already' && <p>{t('workbench.carryAllAlreadyPresent')}</p>}
          {bulkStatus?.kind === 'partial' && (
            <p>{t('workbench.carryAllPartial', { added: String(bulkStatus.added), skipped: String(bulkStatus.skipped) })}</p>
          )}
        </div>
        {bulkStatus?.kind === 'full' && <ErrorText>{t('notesFull')}</ErrorText>}
        {carryAll.error && <ErrorText>{errorMessage(carryAll.error)}</ErrorText>}
      </div>
      {visibleEntries.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="open-points-empty-filter">
          {t('workbench.emptyFilter')}
        </p>
      ) : (
        <>
          <Section kind="question" entries={filtered.questions} carriedKeys={carriedKeys} bulkPending={carryAll.isPending} onCarried={(key) => markCarried([key])} meetingId={meetingId} onJump={onJump} />
          <Section kind="decision" entries={filtered.decisions} carriedKeys={carriedKeys} bulkPending={carryAll.isPending} onCarried={(key) => markCarried([key])} meetingId={meetingId} onJump={onJump} />
        </>
      )}
      {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}

function Section({
  kind,
  entries,
  carriedKeys,
  bulkPending,
  onCarried,
  meetingId,
  onJump,
}: {
  kind: 'question' | 'decision';
  entries: readonly IndexedOpenPoint[];
  carriedKeys: ReadonlySet<string>;
  bulkPending: boolean;
  onCarried: (key: string) => void;
  meetingId: string;
  onJump: (seconds: number) => void;
}) {
  const t = useTranslations('meetings.openPoints');
  if (entries.length === 0) return null;
  return (
    <section className="space-y-1" data-testid={`open-points-${kind}s`}>
      <h3 className="text-sm font-semibold">{t(`${kind}s`)}</h3>
      <ul className="space-y-1">
        {entries.map((entry) => (
          <Point
            key={`${entry.point.seconds}-${entry.index}`}
            entry={entry}
            carried={carriedKeys.has(entry.key)}
            bulkPending={bulkPending}
            onCarried={() => onCarried(entry.key)}
            meetingId={meetingId}
            onJump={onJump}
          />
        ))}
      </ul>
    </section>
  );
}

function Point({
  entry,
  carried,
  bulkPending,
  onCarried,
  meetingId,
  onJump,
}: {
  entry: IndexedOpenPoint;
  carried: boolean;
  bulkPending: boolean;
  onCarried: () => void;
  meetingId: string;
  onJump: (seconds: number) => void;
}) {
  const t = useTranslations('meetings.openPoints');
  const [full, setFull] = useState(false);
  const { kind, index, point } = entry;
  const carry = useMutation({
    // The recorder's own notes are read and saved by the existing commands: the line goes at the end of what they have, once, and nothing is cut.
    mutationFn: async () => {
      const notes = await orpc.meetings.results.notesGet.call({ meetingId });
      const next = appendNoteLine(notes.body, noteLineFor(t(`note.${kind}`, { text: point.text }), clock(point.seconds)));
      if (next === null) {
        setFull(true);
        return null;
      }
      setFull(false);
      // The stamp of the notes it just read: a put into them (or an editor save) between this read and the save is refused as stale, and the click is made again on the new notes, not lost (#5881).
      return orpc.meetings.results.notesSave.call({ meetingId, body: next, basedOn: notes.updatedAt });
    },
    onSuccess: (done) => {
      if (!done) return;
      onCarried();
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
      // The button that held the focus is gone: the focus goes to its result.
      requestAnimationFrame(() => document.getElementById(`${id}-carried`)?.focus());
    },
  });
  // The index keeps the id unique when two points rest on the same transcript line.
  const id = `open-point-${kind}-${index}`;
  const isCarried = carried || (carry.isSuccess && Boolean(carry.data));
  return (
    <li className="flex flex-wrap items-baseline gap-2 text-sm" data-testid="open-points-line" data-kind={kind}>
      {/* Plain text: the line is the model's words, never markup. */}
      <span id={id}>{point.text}</span>
      <button
        type="button"
        className="inline-flex min-h-6 items-center rounded font-mono text-xs text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
        title={t('open', { time: clock(point.seconds) })}
        aria-label={t('open', { time: clock(point.seconds) })}
        onClick={() => onJump(point.seconds)}
        data-testid="open-points-jump"
      >
        {clock(point.seconds)}
      </button>
      {!isCarried && (
        <Button size="sm" variant="outline" className="max-md:min-h-11 focus-visible:ring-2" aria-describedby={id} loading={carry.isPending} disabled={carry.isPending || bulkPending} onClick={() => carry.mutate()} data-testid="open-points-carry">
          {t('carry')}
        </Button>
      )}
      <span id={`${id}-carried`} tabIndex={-1} role="status" className="text-xs text-muted-foreground">
        {isCarried ? t('carried') : null}
      </span>
      {full && <ErrorText>{t('notesFull')}</ErrorText>}
      {carry.error && <ErrorText>{errorMessage(carry.error)}</ErrorText>}
    </li>
  );
}
