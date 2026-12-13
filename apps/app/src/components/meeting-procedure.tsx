// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888): the recorder's own Vy reads the transcript once, on a click, and proposes a written procedure, a title and numbered steps that each show who does it (a speaker the transcript has) and
// the times of the transcript lines it rests on; a click on a time takes the transcript there. The proposal is SHOWN FIRST as "Đề xuất của Vy"; the run keeps the same proposal in its own private result and the
// answer carries the run's id. The one write is the recorder's explicit second click "Lưu thành ghi chú riêng", which sends the run's id and nothing else: the server copies the proposal it stored for that run, refuses
// it when the transcript changed since, and saves ONE private note linked to the meeting, and the card then links to that note. After a refusal for a changed transcript, or a run that is gone, the proposal is cleared.
// Texts are plain text. Absent when AI is off (the status says so), for a person who is not the recorder, and for a meeting with no transcript.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ProcedureAnswer, ProcedureSaved } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { MeetingSopVyDialogHost } from './meeting-sop-handoff.tsx';
import { NoteSopBadge } from './notes/note-sop-controls.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'PROCEDURE_TIMEOUT', 'PROCEDURE_FAILED', 'PROCEDURE_TOO_LONG', 'PROCEDURE_NO_TRANSCRIPT', 'PROCEDURE_BUSY', 'PROCEDURE_UNPARSABLE'] as const;
// The fixed code of a failed call, when the server sent one.
export const procedureErrorCodeOf = (error: unknown): string | null => (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : null);
// The refusals after which the proposal is no use: the lines changed since Vy wrote it, or the run's result is gone or unreadable. The recorder asks Vy again.
export const procedureGoneCodes: readonly string[] = ['PROCEDURE_STALE', 'PROCEDURE_RESULT_GONE', 'PROCEDURE_RESULT_INVALID'];
export const procedureRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';
// Whether a step rests on an earlier part of the transcript than the step before it (the earliest line each one cites): Vy ordered the steps by when the thing is done, which need not be the order of the talk (#7383).
export const procedureOutOfTalkOrder = (steps: readonly { cites: readonly number[] }[]): boolean =>
  steps.some((step, index) => {
    const previous = steps[index - 1];
    // A step with no cite (the contract requires one) has no earliest line to compare, so it never counts as out of order.
    if (previous === undefined || step.cites.length === 0 || previous.cites.length === 0) return false;
    return Math.min(...step.cites) < Math.min(...previous.cites);
  });

export function MeetingProcedure({ slug, meetingId, isRecorder, hasTranscript, onJump }: { slug: string; meetingId: string; isRecorder: boolean; hasTranscript: boolean; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.procedure');
  const status = useQuery({ ...orpc.meetings.procedure.status.queryOptions({ input: { meetingId } }), enabled: isRecorder && hasTranscript });
  const save = useMutation({
    // The run's id only: the server copies the proposal it stored for that run and refuses it when the transcript changed since.
    mutationFn: (runId: string) => orpc.meetings.procedure.save.call({ meetingId, runId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      // The button that held the focus is gone: the focus goes to its result.
      requestAnimationFrame(() => document.getElementById('procedure-saved')?.focus());
    },
  });
  const run = useMutation({
    mutationFn: () => orpc.meetings.procedure.propose.call({ meetingId }),
    // A new proposal replaces the old one, and the old save result with it.
    onMutate: () => save.reset(),
  });
  // The recorder alone, with a transcript to read, and only when this system lets Vy work: otherwise no card and no word about it.
  if (!isRecorder || !hasTranscript || !status.data?.enabled) return null;
  // A proposal the server refused as out of date is cleared; its words stay below until the recorder asks Vy again.
  const cleared = procedureGoneCodes.includes(procedureErrorCodeOf(save.error) ?? '');
  const answer = cleared ? undefined : run.data;
  const proposal = answer?.proposal ?? null;
  return (
    <Card data-testid="meeting-procedure">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button size="sm" variant={answer ? 'outline' : 'default'} loading={run.isPending} disabled={run.isPending || save.isPending} onClick={() => run.mutate()} data-testid="procedure-run">
          {answer ? t('restart') : t('button')}
        </Button>
        {/* One live region that is always in the page, so the changes are announced. */}
        <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
          {run.isPending && <p className="text-xs">{t('running')}</p>}
          {/* What the answer is, said once when it arrives; the steps below it are not read out, the member moves to them (WCAG 4.1.3). */}
          {proposal && !run.isPending && <p className="sr-only">{t('found', { count: proposal.steps.length })}</p>}
          {answer && !proposal && !run.isPending && answer.reason !== 'failed' && <p className="sr-only">{t(answer.reason === 'refused' ? 'refused' : 'empty')}</p>}
        </div>
        {run.error && <ErrorText>{errorMessage(run.error)}</ErrorText>}
        {cleared && <ErrorText>{errorMessage(save.error)}</ErrorText>}
        {answer && !run.isPending && (
          <ProcedureResult
            answer={answer}
            slug={slug}
            onJump={onJump}
            onSave={() => answer?.runId && save.mutate(answer.runId)}
            saving={save.isPending}
            saved={save.data ?? null}
            saveError={save.error}
          />
        )}
      </CardContent>
    </Card>
  );
}

// What the one answer shows: the proposal with its two clicks, or the words for "no proposal" and for a failure. A click on a time only moves the transcript; the only write is the save.
export function ProcedureResult({
  answer,
  slug,
  onJump,
  onSave,
  saving,
  saved,
  saveError,
}: {
  answer: ProcedureAnswer;
  slug: string;
  onJump: (seconds: number) => void;
  onSave: () => void;
  saving: boolean;
  saved: ProcedureSaved | null;
  saveError: unknown;
}) {
  const t = useTranslations('meetings.procedure');
  const [sopState, setSopState] = useState<{ noteId: string; revision: number; reviewDueOn: string | null } | null>(null);
  const [sopVyOpen, setSopVyOpen] = useState(false);
  const effectiveRevision = saved ? (sopState?.noteId === saved.noteId ? sopState.revision : saved.revision) : null;
  const effectiveReviewDueOn = saved && sopState?.noteId === saved.noteId ? sopState.reviewDueOn : null;
  const proposal = answer.proposal;
  if (!proposal) {
    if (answer.reason === 'failed') {
      return (
        <div data-testid="procedure-failed">
          <ErrorText>{`${t('failed')} ${t(`codes.${procedureRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
        </div>
      );
    }
    return (
      <div className="space-y-1" data-testid={answer.reason === 'refused' ? 'procedure-refused' : 'procedure-empty'}>
        <p className="text-sm text-muted-foreground">{t(answer.reason === 'refused' ? 'refused' : 'empty')}</p>
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      </div>
    );
  }
  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="procedure-proposal">
      {/* Plain text: the title and the steps are the model's words, never markup. */}
      <p className="text-xs font-medium text-muted-foreground" data-testid="procedure-draft">
        {t('draft')}
      </p>
      <h3 className="text-sm font-semibold" data-testid="procedure-title">
        {proposal.title}
      </h3>
      {procedureOutOfTalkOrder(proposal.steps) && (
        <p className="text-xs text-muted-foreground" data-testid="procedure-order">
          {t('order')}
        </p>
      )}
      <ol className="list-decimal space-y-2 pl-5" aria-label={t('steps')}>
        {proposal.steps.map((step, index) => (
          <li key={`${index}-${step.cites.join('-')}`} className="space-y-1 text-sm" data-testid="procedure-step">
            <span>{step.text}</span>
            <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {step.who !== null && <span data-testid="procedure-who">{t('who', { who: step.who })}</span>}
              {step.cites.map((seconds) => (
                <button
                  key={seconds}
                  type="button"
                  className="inline-flex min-h-6 items-center font-mono text-xs text-link underline max-md:min-h-11"
                  title={t('open', { time: clock(seconds) })}
                  aria-label={t('open', { time: clock(seconds) })}
                  onClick={() => onJump(seconds)}
                  data-testid="procedure-jump"
                >
                  {clock(seconds)}
                </button>
              ))}
            </span>
          </li>
        ))}
      </ol>
      {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      {saved ? null : <p className="text-xs text-muted-foreground">{t('private')}</p>}
      {saved ? null : (
        <Button size="sm" loading={saving} disabled={saving} onClick={onSave} data-testid="procedure-save">
          {t('save')}
        </Button>
      )}
      <p id="procedure-saved" tabIndex={-1} role="status" className="text-xs text-muted-foreground empty:hidden" data-testid="procedure-saved">
        {saved ? t('saved') : null}
      </p>
      {saved && (
        <div className="flex flex-wrap items-center gap-2">
          <NoteSopBadge note={{ docKind: 'sop', sopStatus: 'draft', reviewOverdue: false }} />
          <Link to="/o/$slug/notes" params={{ slug }} search={{ note: saved.noteId }} className={`${PHONE_TARGET} inline-flex items-center text-sm font-medium text-link underline`} data-testid="procedure-note-link">
            {t('openNote')}
          </Link>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setSopVyOpen(true)}
            className="max-md:min-h-11"
            data-testid="procedure-standardize-sop-btn"
          >
            <ProjectIcon name="sparkles" className="size-3.5" />
            <span>{t('standardizeSop')}</span>
          </Button>
        </div>
      )}
      {saved && (
        <MeetingSopVyDialogHost
          slug={slug}
          noteId={saved.noteId}
          noteRevision={effectiveRevision}
          open={sopVyOpen}
          onOpenChange={setSopVyOpen}
          currentSopStatus="draft"
          currentReviewDueOn={effectiveReviewDueOn}
          successToast={t('standardizedSopToast')}
          onSuccess={(next) => {
            setSopState({
              noteId: saved.noteId,
              revision: next.revision,
              reviewDueOn: next.reviewDueOn,
            });
          }}
        />
      )}
      {saveError ? <ErrorText>{errorMessage(saveError)}</ErrorText> : null}
    </div>
  );
}
