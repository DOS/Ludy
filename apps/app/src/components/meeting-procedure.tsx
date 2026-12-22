// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888): the recorder's own Vy reads the transcript once, on a click, and proposes a written procedure, a title and numbered steps that each show who does it (a speaker the transcript has) and
// the times of the transcript lines it rests on; a click on a time takes the transcript there. The proposal is SHOWN FIRST as "Đề xuất của Vy"; the run keeps the same proposal in its own private result and the
// answer carries the run's id. The one write is the recorder's explicit second click "Lưu thành ghi chú riêng", which sends the run's id and nothing else: the server copies the proposal it stored for that run, refuses
// it when the transcript changed since, and saves ONE private note linked to the meeting, and the card then links to that note. After a refusal for a changed transcript, or a run that is gone, the proposal is cleared.
// Texts are plain text. Absent when AI is off (the status says so), for a person who is not the recorder, and for a meeting with no transcript.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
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
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  copyHandoffText,
  filterProcedureSteps,
  formatProcedurePlainText,
  summarizeProcedureSteps,
} from '../lib/meeting-handoffs-workbench.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'PROCEDURE_TIMEOUT', 'PROCEDURE_FAILED', 'PROCEDURE_TOO_LONG', 'PROCEDURE_NO_TRANSCRIPT', 'PROCEDURE_BUSY', 'PROCEDURE_UNPARSABLE'] as const;
// The refusals after which the proposal is no use: the lines changed since Vy wrote it, or the run's result is gone or unreadable. The recorder asks Vy again.
export const procedureGoneCodes: readonly string[] = ['PROCEDURE_STALE', 'PROCEDURE_RESULT_GONE', 'PROCEDURE_RESULT_INVALID'];
export const procedureRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';
// After one of these the card's own status is likely out of date (access, budget, Vy off, no transcript): it is read again.
const TERMINAL_CODES: readonly string[] = ['FORBIDDEN', 'VY_NOT_ALLOWED', 'NOT_FOUND', 'AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'PROCEDURE_NO_TRANSCRIPT', 'PROCEDURE_OFF'];
const TERMINAL_STATUSES: readonly unknown[] = [403, 404, 409, 422];

// One property of an unknown value; a getter that throws reads as absent.
function readField(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
// Where a wrapped oRPC or HTTP error can carry its code and status, outermost first.
function errorLayers(error: unknown): unknown[] {
  const cause = readField(error, 'cause');
  return [error, readField(error, 'data'), cause, readField(cause, 'data')];
}
const KNOWN_CODES: readonly string[] = [...procedureGoneCodes, ...RUN_CODES, ...TERMINAL_CODES];
// The fixed code of a failed call, when the server sent one. A code this card acts on wins over a wrapper's general one.
export const procedureErrorCodeOf = (error: unknown): string | null => {
  const codes: string[] = [];
  for (const layer of errorLayers(error)) {
    const code = readField(layer, 'code');
    if (typeof code === 'string' && code.trim() !== '') codes.push(code.trim());
  }
  return codes.find((code) => KNOWN_CODES.includes(code)) ?? codes[0] ?? null;
};
export const isTerminalProcedureError = (error: unknown): boolean =>
  TERMINAL_CODES.includes(procedureErrorCodeOf(error) ?? '') || errorLayers(error).some((layer) => TERMINAL_STATUSES.includes(readField(layer, 'status')));

const isTerminalAnswer = (answer: ProcedureAnswer | null | undefined): boolean =>
  answer?.proposal === null && answer.reason === 'failed' && TERMINAL_CODES.includes(answer.errorCode ?? '');

const isCiteSecond = (seconds: unknown): seconds is number => typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0;
const earliestCite = (cites: readonly number[]): number | null => {
  let earliest: number | null = null;
  for (const seconds of cites) {
    if (isCiteSecond(seconds) && (earliest === null || seconds < earliest)) earliest = seconds;
  }
  return earliest;
};
// Whether a step rests on an earlier part of the transcript than the step before it (the earliest line each one cites): Vy ordered the steps by when the thing is done, which need not be the order of the talk (#7383).
export const procedureOutOfTalkOrder = (steps: readonly { cites: readonly number[] }[]): boolean =>
  steps.some((step, index) => {
    const previous = steps[index - 1];
    if (previous === undefined) return false;
    // A step with no usable cite (the contract requires one) has no earliest line to compare, so it never counts as out of order.
    const current = earliestCite(step.cites);
    const before = earliestCite(previous.cites);
    return current !== null && before !== null && current < before;
  });

const LINE_BREAKS_RE = /[\t\n\v\f\r\u0085\u2028\u2029]+/gu;
// Controls, format and BiDi characters, lone surrogates, and what renders as nothing (fillers, variation selectors, tags).
const UNSEEN_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** One line of the model's words, safe to show and copy. Markup characters are kept: they are plain text here. */
export function sanitizeProcedureText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(LINE_BREAKS_RE, ' ').replace(UNSEEN_RE, '').normalize('NFC').trim();
}

/** The slug when it is safe as one path segment, else null: then nothing that leads into the workspace is shown. */
export function safeProcedureSlug(slug: unknown): string | null {
  if (typeof slug !== 'string') return null;
  const trimmed = slug.trim();
  if (trimmed === '' || /[\p{Cc}/\\]/u.test(trimmed) || trimmed.includes('..')) return null;
  return trimmed;
}

// The workspace and the cache a call was started under: an answer that lands after either changed belongs to neither the screen nor the cache of now.
type OrgFence = {
  orgSlug: string | null | undefined;
  cacheEpoch: number;
};
const readOrgFence = (): OrgFence => ({ orgSlug: readLiveOrgSlug(), cacheEpoch: getCacheEpoch(queryClient) });
function isSameOrgFence(fence: OrgFence): boolean {
  const now = readOrgFence();
  return now.orgSlug === fence.orgSlug && now.cacheEpoch === fence.cacheEpoch;
}

type ProcedureRunVars = {
  targetMeetingId: string;
  targetSlug: string;
  fence: OrgFence;
  epoch: number;
  runSeq: number;
};

type ProcedureSaveVars = {
  targetMeetingId: string;
  targetSlug: string;
  fence: OrgFence;
  runId: string;
  epoch: number;
};

type RunOutcome = {
  scopeKey: string;
  epoch: number;
  runSeq: number;
  answer: ProcedureAnswer | null;
  error: unknown;
};

type SaveOutcome = {
  scopeKey: string;
  epoch: number;
  saved: ProcedureSaved | null;
  error: unknown;
};

type PendingOp = {
  scopeKey: string;
  epoch: number;
  kind: 'run' | 'save';
};

export function MeetingProcedure({ slug, meetingId, isRecorder, hasTranscript, onJump }: { slug: string; meetingId: string; isRecorder: boolean; hasTranscript: boolean; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.procedure');
  const headingId = useId();
  const scopeKey = `${slug}\0${meetingId}`;
  const status = useQuery({ ...orpc.meetings.procedure.status.queryOptions({ input: { meetingId } }), enabled: isRecorder && hasTranscript });
  const entitled = isRecorder && hasTranscript;
  const visible = entitled && Boolean(status.data?.enabled);
  // Out of budget or paused is not a loss of access: the card hides, but a proposal already paid for is kept and comes back with it (saving it needs no budget).
  const kept = visible || (entitled && (status.data?.reason === 'budget' || status.data?.reason === 'paused'));

  const scopeEpochRef = useRef(0);
  const prevScopeKeyRef = useRef(scopeKey);
  const prevKeptRef = useRef(kept);
  const prevEntitledRef = useRef(entitled);
  const runInFlightRef = useRef(false);
  const saveInFlightRef = useRef(false);
  const runSeqRef = useRef(0);
  const focusRafRef = useRef<number | null>(null);
  const savedNoticeRef = useRef<HTMLParagraphElement | null>(null);

  const [runOutcome, setRunOutcome] = useState<RunOutcome | null>(null);
  const [saveOutcome, setSaveOutcome] = useState<SaveOutcome | null>(null);
  const [pendingOp, setPendingOp] = useState<PendingOp | null>(null);
  // Why the last click failed, for when that same reason hides the card: the person still reads it.
  const [notice, setNotice] = useState<{ scopeKey: string; message: string } | null>(null);

  const cancelPendingFocus = useCallback(() => {
    if (focusRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(focusRafRef.current);
      }
      focusRafRef.current = null;
    }
  }, []);

  const isCurrent = (vars: { epoch: number; fence: OrgFence }) => vars.epoch === scopeEpochRef.current && isSameOrgFence(vars.fence);
  // Only called for a call that is still current, so the status read again is this workspace's.
  const refreshStatus = (targetMeetingId: string) => {
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.procedure.status.key({ input: { meetingId: targetMeetingId } }) });
  };

  const save = useMutation({
    // The run's id only: the server copies the proposal it stored for that run and refuses it when the transcript changed since.
    mutationFn: ({ targetMeetingId, runId }: ProcedureSaveVars) =>
      orpc.meetings.procedure.save.call({ meetingId: targetMeetingId, runId }),
    onSuccess: (data, vars) => {
      if (!isCurrent(vars)) return;
      setSaveOutcome({
        scopeKey: `${vars.targetSlug}\0${vars.targetMeetingId}`,
        epoch: vars.epoch,
        saved: data,
        error: null,
      });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      // The button that held the focus is gone: the focus goes to its result.
      cancelPendingFocus();
      if (typeof requestAnimationFrame === 'function') {
        focusRafRef.current = requestAnimationFrame(() => {
          focusRafRef.current = null;
          if (!isCurrent(vars)) return;
          savedNoticeRef.current?.focus();
        });
      }
    },
    onError: (error, vars) => {
      if (!isCurrent(vars)) return;
      setSaveOutcome({
        scopeKey: `${vars.targetSlug}\0${vars.targetMeetingId}`,
        epoch: vars.epoch,
        saved: null,
        error,
      });
      if (isTerminalProcedureError(error)) refreshStatus(vars.targetMeetingId);
    },
    onSettled: (_data, _error, vars) => {
      // The epoch alone: a call the fence dropped still holds this card's lock, and must let it go.
      if (vars.epoch !== scopeEpochRef.current) return;
      saveInFlightRef.current = false;
      setPendingOp((prev) => (prev?.kind === 'save' && prev.epoch === vars.epoch ? null : prev));
    },
  });
  const run = useMutation({
    mutationFn: ({ targetMeetingId }: ProcedureRunVars) =>
      orpc.meetings.procedure.propose.call({ meetingId: targetMeetingId }),
    // A new proposal replaces the old one, and the old save result with it.
    onMutate: () => {
      save.reset();
    },
    onSuccess: (data, vars) => {
      if (!isCurrent(vars)) return;
      setRunOutcome({
        scopeKey: `${vars.targetSlug}\0${vars.targetMeetingId}`,
        epoch: vars.epoch,
        runSeq: vars.runSeq,
        answer: data,
        error: null,
      });
      if (isTerminalAnswer(data)) refreshStatus(vars.targetMeetingId);
    },
    onError: (error, vars) => {
      if (!isCurrent(vars)) return;
      setRunOutcome({
        scopeKey: `${vars.targetSlug}\0${vars.targetMeetingId}`,
        epoch: vars.epoch,
        runSeq: vars.runSeq,
        answer: null,
        error,
      });
      if (isTerminalProcedureError(error)) refreshStatus(vars.targetMeetingId);
    },
    onSettled: (_data, _error, vars) => {
      // The epoch alone: a call the fence dropped still holds this card's lock, and must let it go.
      if (vars.epoch !== scopeEpochRef.current) return;
      runInFlightRef.current = false;
      setPendingOp((prev) => (prev?.kind === 'run' && prev.epoch === vars.epoch ? null : prev));
    },
  });

  const resetRunRef = useRef(run.reset);
  const resetSaveRef = useRef(save.reset);

  useEffect(() => {
    resetRunRef.current = run.reset;
    resetSaveRef.current = save.reset;
  }, [run.reset, save.reset]);

  useEffect(() => {
    return () => {
      scopeEpochRef.current += 1;
      runInFlightRef.current = false;
      saveInFlightRef.current = false;
      cancelPendingFocus();
    };
  }, [cancelPendingFocus]);

  const resetCard = useCallback(() => {
    scopeEpochRef.current += 1;
    runInFlightRef.current = false;
    saveInFlightRef.current = false;
    cancelPendingFocus();
    setPendingOp(null);
    setRunOutcome(null);
    setSaveOutcome(null);
    setNotice(null);
    resetRunRef.current();
    resetSaveRef.current();
  }, [cancelPendingFocus]);

  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    resetCard();
  }, [scopeKey, resetCard]);

  const activeRunOutcome = runOutcome?.scopeKey === scopeKey ? runOutcome : null;
  const activeSaveOutcome = saveOutcome?.scopeKey === scopeKey ? saveOutcome : null;
  const terminalFailure = (() => {
    const error = activeSaveOutcome?.error ?? activeRunOutcome?.error ?? null;
    if (error !== null) return isTerminalProcedureError(error) ? errorMessage(error) : null;
    const failedAnswer = activeRunOutcome?.answer;
    if (!isTerminalAnswer(failedAnswer)) return null;
    return `${t('failed')} ${t(`codes.${procedureRunCodeOf(failedAnswer?.errorCode ?? null)}`)}`;
  })();

  // Access or AI went away: what the card held goes with it, so nothing old shows if they come back. A layout effect, so the reason takes the card's place with no empty frame between.
  useLayoutEffect(() => {
    if (!visible) cancelPendingFocus();
    if ((prevKeptRef.current && !kept) || (prevEntitledRef.current && !entitled)) resetCard();
    prevKeptRef.current = kept;
    prevEntitledRef.current = entitled;
    if (visible) setNotice(null);
    else if (entitled && terminalFailure !== null) setNotice({ scopeKey, message: terminalFailure });
  }, [visible, kept, entitled, terminalFailure, scopeKey, resetCard, cancelPendingFocus]);

  // The recorder alone, with a transcript to read, and only when this system lets Vy work: otherwise no card and no word about it, but for the failure of a click made just before Vy went away.
  if (!visible) {
    if (!entitled || notice?.scopeKey !== scopeKey) return null;
    return (
      <Card role="region" aria-labelledby={headingId} data-testid="meeting-procedure-notice">
        <CardHeader>
          <CardTitle id={headingId} role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        </CardHeader>
        <CardContent>
          <ErrorText>{notice.message}</ErrorText>
        </CardContent>
      </Card>
    );
  }
  const activeRunPending = pendingOp?.scopeKey === scopeKey && pendingOp.kind === 'run';
  const activeSavePending = pendingOp?.scopeKey === scopeKey && pendingOp.kind === 'save';
  const activeRunError = activeRunOutcome?.error ?? null;
  const activeSaveError = activeSaveOutcome?.error ?? null;
  const activeSaved = activeSaveOutcome?.saved ?? null;
  // A proposal the server refused as out of date is cleared; its words stay below until the recorder asks Vy again.
  const cleared = procedureGoneCodes.includes(procedureErrorCodeOf(activeSaveError) ?? '');
  const answer = cleared ? undefined : (activeRunOutcome?.answer ?? undefined);
  const proposal = answer?.proposal ?? null;

  const handleRun = () => {
    if (runInFlightRef.current || saveInFlightRef.current || activeRunPending || activeSavePending) return;
    runInFlightRef.current = true;
    const epoch = scopeEpochRef.current;
    const runSeq = ++runSeqRef.current;
    cancelPendingFocus();
    setSaveOutcome(null);
    setRunOutcome((prev) => (!cleared && prev && prev.scopeKey === scopeKey && prev.answer ? { ...prev, error: null } : null));
    setPendingOp({ scopeKey, epoch, kind: 'run' });
    run.mutate({ targetMeetingId: meetingId, targetSlug: slug, fence: readOrgFence(), epoch, runSeq });
  };

  const handleSave = () => {
    if (!answer?.runId || activeSaved !== null || saveInFlightRef.current || runInFlightRef.current || activeSavePending || activeRunPending) return;
    saveInFlightRef.current = true;
    const epoch = scopeEpochRef.current;
    setSaveOutcome(null);
    setPendingOp({ scopeKey, epoch, kind: 'save' });
    save.mutate({ targetMeetingId: meetingId, targetSlug: slug, fence: readOrgFence(), runId: answer.runId, epoch });
  };

  return (
    <Card role="region" aria-labelledby={headingId} data-testid="meeting-procedure">
      <CardHeader>
        <CardTitle id={headingId} role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button type="button" size="sm" variant={answer ? 'outline' : 'default'} className="max-md:min-h-11" loading={activeRunPending} disabled={activeRunPending || activeSavePending} onClick={handleRun} data-testid="procedure-run">
          {answer ? t('restart') : t('button')}
        </Button>
        {/* One live region that is always in the page, so the changes are announced. */}
        <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
          {activeRunPending && <p className="text-xs">{t('running')}</p>}
          {/* What the answer is, said once when it arrives; the steps below it are not read out, the member moves to them (WCAG 4.1.3). */}
          {proposal && !activeRunPending && <p className="sr-only">{t('found', { count: proposal.steps.length })}</p>}
          {answer && !proposal && !activeRunPending && answer.reason !== 'failed' && <p className="sr-only">{t(answer.reason === 'refused' ? 'refused' : 'empty')}</p>}
        </div>
        {activeRunError && <ErrorText>{errorMessage(activeRunError)}</ErrorText>}
        {cleared && <ErrorText>{errorMessage(activeSaveError)}</ErrorText>}
        {answer && !activeRunPending && activeRunOutcome && (
          <ProcedureResult
            key={`${scopeKey}-${activeRunOutcome.runSeq}`}
            answer={answer}
            slug={slug}
            onJump={onJump}
            onSave={handleSave}
            saving={activeSavePending}
            saved={activeSaved}
            saveError={activeSaveError}
            savedNoticeRef={savedNoticeRef}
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
  savedNoticeRef,
}: {
  answer: ProcedureAnswer;
  slug: string;
  onJump: (seconds: number) => void;
  onSave: () => void;
  saving: boolean;
  saved: ProcedureSaved | null;
  saveError: unknown;
  savedNoticeRef?: RefObject<HTMLParagraphElement | null> | undefined;
}) {
  const t = useTranslations('meetings.procedure');
  const [sopState, setSopState] = useState<{
    slug: string;
    noteId: string;
    proposal: ProcedureAnswer['proposal'];
    revision: number;
    reviewDueOn: string | null;
  } | null>(null);
  const [sopDialogContext, setSopDialogContext] = useState<{
    slug: string;
    noteId: string;
    proposal: ProcedureAnswer['proposal'];
    speaker: string | null;
  } | null>(null);
  const [selectedSpeaker, setSelectedSpeaker] = useState<string | null>(null);
  const savedNoteId = saved?.noteId ?? null;
  const safeSlug = safeProcedureSlug(slug);
  // One copy at a time: the lock is a ref, so a second click before the next render is refused too.
  const copyInFlightRef = useRef(false);
  const copySeqRef = useRef(0);
  const mountedRef = useRef(false);
  const [copying, setCopying] = useState(false);
  const copyLocked = useCallback(async (text: string) => {
    const seq = copySeqRef.current;
    try {
      return await copyHandoffText(text);
    } finally {
      if (mountedRef.current && seq === copySeqRef.current) {
        copyInFlightRef.current = false;
        setCopying(false);
      }
    }
  }, []);
  const { state: copyState, run: runCopy, reset: resetCopyFeedback } = useCopyFeedback(copyLocked);
  // What the button copies changed: the running copy no longer counts, for the lock and for the words under it.
  const resetCopy = useCallback(() => {
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    setCopying(false);
    resetCopyFeedback();
  }, [resetCopyFeedback]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyInFlightRef.current = false;
    };
  }, []);
  const prevProposalRef = useRef(answer.proposal);
  const prevSavedContextRef = useRef(`${slug}\0${savedNoteId ?? ''}`);
  const prevSpeakerRef = useRef(selectedSpeaker);

  useEffect(() => {
    if (prevProposalRef.current === answer.proposal) return;
    prevProposalRef.current = answer.proposal;
    setSelectedSpeaker(null);
    setSopDialogContext(null);
    setSopState(null);
    resetCopy();
  }, [answer.proposal, resetCopy]);

  useEffect(() => {
    const nextSavedContext = `${slug}\0${savedNoteId ?? ''}`;
    if (prevSavedContextRef.current === nextSavedContext) return;
    prevSavedContextRef.current = nextSavedContext;
    setSopDialogContext(null);
    setSopState(null);
    resetCopy();
  }, [slug, savedNoteId, resetCopy]);

  useEffect(() => {
    if (prevSpeakerRef.current === selectedSpeaker) return;
    prevSpeakerRef.current = selectedSpeaker;
    setSopDialogContext(null);
    resetCopy();
  }, [selectedSpeaker, resetCopy]);

  const sopVyOpen =
    sopDialogContext !== null &&
    savedNoteId !== null &&
    sopDialogContext.slug === slug &&
    sopDialogContext.noteId === savedNoteId &&
    sopDialogContext.proposal === answer.proposal &&
    sopDialogContext.speaker === selectedSpeaker;

  const setSopVyOpen = (open: boolean) => {
    if (open && savedNoteId !== null) {
      setSopDialogContext({ slug, noteId: savedNoteId, proposal: answer.proposal, speaker: selectedSpeaker });
    } else {
      setSopDialogContext(null);
    }
  };

  const matchingSopState =
    saved &&
    sopState &&
    sopState.slug === slug &&
    sopState.noteId === saved.noteId &&
    sopState.proposal === answer.proposal
      ? sopState
      : null;
  const effectiveRevision = saved ? (matchingSopState ? matchingSopState.revision : saved.revision) : null;
  const effectiveReviewDueOn = matchingSopState ? matchingSopState.reviewDueOn : null;
  // What is shown, counted, filtered and copied is one cleaned copy; `answer.proposal` itself stays the identity the state above compares.
  const proposal = useMemo(
    () =>
      answer.proposal && {
        title: sanitizeProcedureText(answer.proposal.title),
        steps: answer.proposal.steps.map((step) => ({
          ...step,
          text: sanitizeProcedureText(step.text),
          who: sanitizeProcedureText(step.who) || null,
          cites: step.cites.filter(isCiteSecond),
        })),
      },
    [answer.proposal],
  );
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

  const summary = summarizeProcedureSteps(proposal.steps);
  const effectiveSpeaker = selectedSpeaker !== null && summary.speakers.some((s) => s.who === selectedSpeaker) ? selectedSpeaker : null;
  const visibleSteps = filterProcedureSteps(proposal.steps, effectiveSpeaker);

  const handleCopy = () => {
    if (copyInFlightRef.current) return;
    const plainText = formatProcedurePlainText({
      title: proposal.title,
      steps: visibleSteps,
      formatTime: clock,
      labels: {
        doneBy: (who) => t('who', { who }),
      },
    });
    if (plainText !== '') {
      copyInFlightRef.current = true;
      copySeqRef.current += 1;
      setCopying(true);
    }
    runCopy(plainText);
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="procedure-proposal">
      {/* Plain text: the title and the steps are the model's words, never markup. */}
      <p className="text-xs font-medium text-muted-foreground" data-testid="procedure-draft">
        {t('draft')}
      </p>
      <h3 className="text-sm font-semibold" data-testid="procedure-title">
        {proposal.title}
      </h3>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground tabular-nums" data-testid="procedure-summary">
          {summary.speakers.length > 0
            ? t('summaryWithSpeakers', { steps: summary.totalSteps, speakers: summary.speakers.length })
            : t('summaryStepsOnly', { steps: summary.totalSteps })}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-md:min-h-11"
          // Stays focusable while it is off, so a keyboard user does not lose their place for the moment a copy takes.
          focusableWhenDisabled
          disabled={copying || visibleSteps.length === 0}
          onClick={handleCopy}
          data-procedure-copy="true"
        >
          {t('copy')}
        </Button>
      </div>
      {summary.speakers.length >= 2 && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filterSpeakerLabel')} data-testid="procedure-speaker-filters">
          <Button
            type="button"
            size="sm"
            variant={effectiveSpeaker === null ? 'default' : 'outline'}
            aria-pressed={effectiveSpeaker === null}
            className="max-md:min-h-11 tabular-nums"
            onClick={() => setSelectedSpeaker(null)}
            data-procedure-speaker="all"
          >
            {t('filterAll', { count: String(summary.totalSteps) })}
          </Button>
          {summary.speakers.map((speaker) => {
            const pressed = effectiveSpeaker === speaker.who;
            return (
              <Button
                key={speaker.who}
                type="button"
                size="sm"
                variant={pressed ? 'default' : 'outline'}
                aria-pressed={pressed}
                className="max-md:min-h-11 tabular-nums"
                onClick={() => setSelectedSpeaker(pressed ? null : speaker.who)}
                data-procedure-speaker={speaker.who}
              >
                {t('filterSpeaker', { who: speaker.who, count: String(speaker.count) })}
              </Button>
            );
          })}
        </div>
      )}
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="procedure-copy-status">
        {copyState === 'copied' ? t('copied') : copyState === 'failed' ? t('copyFailed') : ''}
      </p>
      {procedureOutOfTalkOrder(proposal.steps) && (
        <p className="text-xs text-muted-foreground" data-testid="procedure-order">
          {t('order')}
        </p>
      )}
      <ol className="list-decimal space-y-2 pl-5" aria-label={t('steps')}>
        {visibleSteps.map(({ stepNumber, step }) => (
          <li key={`${stepNumber}-${step.cites.join('-')}`} value={stepNumber} className="space-y-1 text-sm" data-testid="procedure-step" data-step-number={stepNumber}>
            <span>{step.text}</span>
            <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {step.who !== null && <span data-testid="procedure-who">{t('who', { who: step.who })}</span>}
              {step.cites.map((seconds, citeIndex) => (
                <button
                  key={`${seconds}-${citeIndex}`}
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
        <Button type="button" size="sm" className="max-md:min-h-11" loading={saving} disabled={saving} onClick={onSave} data-testid="procedure-save">
          {t('save')}
        </Button>
      )}
      <p ref={savedNoticeRef} tabIndex={-1} role="status" className="text-xs text-muted-foreground empty:hidden" data-testid="procedure-saved">
        {saved ? t('saved') : null}
      </p>
      {saved && safeSlug !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <NoteSopBadge note={{ docKind: 'sop', sopStatus: 'draft', reviewOverdue: false }} />
          <Link to="/$slug/notes" params={{ slug: safeSlug }} search={{ note: saved.noteId }} className={`${PHONE_TARGET} inline-flex items-center text-sm font-medium text-link underline`} data-testid="procedure-note-link">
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
      {saved && safeSlug !== null && (
        <MeetingSopVyDialogHost
          slug={safeSlug}
          noteId={saved.noteId}
          noteRevision={effectiveRevision}
          open={sopVyOpen}
          onOpenChange={setSopVyOpen}
          currentSopStatus="draft"
          currentReviewDueOn={effectiveReviewDueOn}
          successToast={t('standardizedSopToast')}
          onSuccess={(next) => {
            setSopState({
              slug,
              noteId: saved.noteId,
              proposal: answer.proposal,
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
