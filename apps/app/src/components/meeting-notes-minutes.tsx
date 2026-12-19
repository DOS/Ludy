// SPDX-License-Identifier: AGPL-3.0-only
// Drafts structured meeting minutes (summary, cited decisions, cited action items) from the recorder's typed notes when a meeting has no audio recording (#5129, L32).
// Never auto-applies or auto-publishes; applying requires the recorder's explicit click on "Áp dụng vào bản nháp", and publishing stays a separate click.
// The click is one server command (#5787, #5789): it writes the proposal as the model's text (tainted, so the recorder still reads it before it is shared), in one transaction,
// and asks before it replaces a draft of the recorder's own.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { NotesMinutesAnswer, NotesMinutesApply, NotesMinutesStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  copyWorkbenchText,
  formatNotesMinutesPlainText,
  summarizeNotesMinutesDraft,
} from '../lib/meeting-notes-focus-workbench.ts';

type CopyFeedbackState = 'idle' | 'copied' | 'failed';

// The status read is a gate for the button, not a live feed: no refetch on window focus (#10467). A write or an apply invalidates it for its own meeting.
const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;

const NOTES_MINUTES_RUN_CODES = [
  'NOTES_MINUTES_UNPARSABLE',
  'NOTES_MINUTES_TIMEOUT',
  'NOTES_MINUTES_FAILED',
  'NOTES_MINUTES_OFF',
  'NOTES_MINUTES_BUSY',
  'NOTES_MINUTES_HAS_TRANSCRIPT',
  'NOTES_MINUTES_NO_NOTES',
  'NOTES_MINUTES_REDACTED',
  'NOTES_MINUTES_PUBLISHED',
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'VY_NOT_ALLOWED',
  'VY_RUN_BUSY',
] as const;

export const notesMinutesRunCodeOf = (code: string | null): (typeof NOTES_MINUTES_RUN_CODES)[number] | 'default' =>
  NOTES_MINUTES_RUN_CODES.find((c) => c === code) ?? 'default';

// What the apply command takes: the run's id only (#5884). The server copies the proposal it stored for that run, never text from the screen. Null when the run stored nothing to apply.
export function buildApplyPayload(meetingId: string, answer: NotesMinutesAnswer, replace: boolean, draftVersion?: string): NotesMinutesApply | null {
  if (answer.runId === null) return null;
  return {
    meetingId,
    runId: answer.runId,
    replace,
    ...(replace && draftVersion !== undefined ? { draftVersion } : {}),
  };
}

// Whether the apply was refused because the recorder already has a draft of their own: the screen then asks before it replaces it.
export const isDraftExists = (error: unknown): boolean => typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'DRAFT_EXISTS';
// Whether a replace was refused because the draft changed after the recorder was asked: they are asked again, about the draft as it is now (#5802 review).
export const isDraftChanged = (error: unknown): boolean => typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'DRAFT_CHANGED';
// The version of the draft the refusal speaks of; the replace sends it back, so it replaces that draft and no other.
export const draftVersionOf = (error: unknown): string | undefined => {
  const data = typeof error === 'object' && error !== null ? (error as { data?: unknown }).data : undefined;
  const version = typeof data === 'object' && data !== null ? (data as { draftVersion?: unknown }).draftVersion : undefined;
  return typeof version === 'string' && version !== '' ? version : undefined;
};

export function NotesMinutesBody({
  meetingId,
  status,
  answer,
  running,
  writeError,
  applying,
  applied,
  applyError,
  onRun,
  onApply,
  onClear,
  busy = false,
}: {
  meetingId: string;
  status: NotesMinutesStatus;
  answer: NotesMinutesAnswer | undefined;
  running: boolean;
  writeError: unknown;
  applying: boolean;
  applied: boolean;
  applyError: unknown;
  onRun: () => void;
  onApply: (draft: NotesMinutesAnswer, replace: boolean, draftVersion?: string) => void;
  onClear?: (() => void) | undefined;
  // True while a write or an apply the screen no longer shows (cleared mid-flight) has not settled yet: the buttons stay disabled until it has (#10467).
  busy?: boolean | undefined;
}) {
  const t = useTranslations('meetings.notesMinutes');
  const f = useFormat();
  const estimate = status.estimate;
  const totalTokens = estimate ? estimate.inputTokens + estimate.outputTokens : 0;
  const estimateCost = estimate?.cost ?? null;
  const replaceNeeded = isDraftExists(applyError) || isDraftChanged(applyError);
  const replaceVersion = replaceNeeded ? draftVersionOf(applyError) : undefined;

  const baseId = useId();
  const titleId = `${baseId}-title`;
  const estimateId = `${baseId}-estimate`;
  const replaceWarningId = `${baseId}-replace-warning`;

  const blockedMessage =
    status.reason === 'no_notes'
      ? t('blockedNoNotes')
      : status.reason === 'redacted'
        ? t('blockedRedacted')
        : status.reason === 'forbidden'
          ? t('blockedForbidden')
          : status.reason === 'paused'
            ? t('blockedPaused')
            : status.reason === 'budget'
              ? t('blockedBudget')
              : status.reason === 'published'
                ? t('blockedPublished')
                : null;

  const draftCounts = answer?.state === 'drafted' ? summarizeNotesMinutesDraft(answer) : null;
  const plainPreview =
    answer?.state === 'drafted'
      ? formatNotesMinutesPlainText(answer, {
          summaryHeading: t('summaryTitle'),
          decisionsHeading: t('decisionsTitle'),
          itemsHeading: t('itemsTitle'),
          unassignedLabel: t('noOwner'),
          citeLine: (line) => t('citeLine', { line: String(line) }),
        })
      : '';

  // The copy feedback belongs to the text that was copied: new text (even under the same run id) resets it (#10467).
  const copyScopeKey = `${meetingId}:${answer?.runId ?? ''}:${answer?.state ?? ''}:${plainPreview}`;
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState>('idle');
  const runButtonRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const latestScopeRef = useRef(copyScopeKey);
  const lastScopeRef = useRef(copyScopeKey);
  const copySeqRef = useRef(0);
  // One clipboard write at a time: a second click while one is in flight does nothing (#10467).
  const copyInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    latestScopeRef.current = copyScopeKey;
    if (lastScopeRef.current !== copyScopeKey) {
      lastScopeRef.current = copyScopeKey;
      copySeqRef.current += 1;
      copyInFlightRef.current = false;
      setCopyFeedback('idle');
    }
  }, [copyScopeKey]);

  const handleCopyDraft = () => {
    if (plainPreview === '' || copyInFlightRef.current) return;
    copyInFlightRef.current = true;
    const seq = (copySeqRef.current += 1);
    const activeScope = copyScopeKey;
    const settle = (next: CopyFeedbackState) => {
      if (copySeqRef.current === seq) copyInFlightRef.current = false;
      if (!mountedRef.current || copySeqRef.current !== seq || latestScopeRef.current !== activeScope) return;
      setCopyFeedback(next);
    };
    void copyWorkbenchText(plainPreview).then(
      (ok) => settle(ok ? 'copied' : 'failed'),
      () => settle('failed'),
    );
  };

  const handleClear = () => {
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    setCopyFeedback('idle');
    onClear?.();
    // Focus only a run button that is still there and enabled: a disabled or detached one would drop focus to the page (#10467).
    const runButton = runButtonRef.current;
    if (mountedRef.current && runButton !== null && !runButton.disabled && runButton.isConnected !== false) {
      runButton.focus();
    }
  };

  const runDescribedBy = totalTokens > 0 ? estimateId : undefined;

  return (
    <Card role="region" aria-labelledby={titleId} data-testid="meeting-notes-minutes" data-meeting-id={meetingId}>
      <CardHeader>
        <CardTitle id={titleId} role="heading" aria-level={2} className="text-base font-medium">
          {t('title')}
        </CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('hint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {blockedMessage !== null && <p className="text-sm text-muted-foreground">{blockedMessage}</p>}

        {status.available && (
          <div className="space-y-2">
            <Button
              ref={runButtonRef}
              type="button"
              variant="outline"
              className="min-h-11"
              loading={running}
              disabled={running || applying || busy}
              aria-describedby={runDescribedBy}
              onClick={onRun}
              data-testid="notes-minutes-run"
            >
              {answer ? t('restart') : t('button')}
            </Button>
            {totalTokens > 0 && (
              <p id={estimateId} className="text-xs text-muted-foreground" data-testid="notes-minutes-estimate">
                {estimateCost !== null
                  ? t('estimateCost', { tokens: f.number(totalTokens), cost: f.aiAmount(estimateCost) })
                  : t('estimateTokens', { tokens: f.number(totalTokens) })}
              </p>
            )}
          </div>
        )}

        <div role="status" aria-live="polite" className="space-y-1 text-sm">
          {running && <p className="text-muted-foreground">{t('running')}</p>}
          {applying && <p className="text-muted-foreground">{t('applying')}</p>}
          {applied && <p className="text-foreground">{t('applied')}</p>}
        </div>

        {Boolean(writeError) && <ErrorText>{errorMessage(writeError)}</ErrorText>}
        {Boolean(applyError) && !replaceNeeded && <ErrorText>{errorMessage(applyError)}</ErrorText>}

        {answer?.state === 'failed' && (
          <ErrorText>{`${t('failed')} ${t(`codes.${notesMinutesRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
        )}

        {answer?.state === 'none' && (
          <div className="space-y-1">
            <p className="text-sm text-muted-foreground">{t('empty')}</p>
            {answer.dropped > 0 && (
              <p className="text-xs text-muted-foreground">{t('dropped', { count: answer.dropped })}</p>
            )}
          </div>
        )}

        {answer?.state === 'drafted' && (
          <div className="space-y-3 rounded-lg border p-3" data-testid="notes-minutes-preview">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{t('fromVy')}</Badge>
              <span className="text-xs text-muted-foreground">{t('taintedNote')}</span>
            </div>

            {draftCounts !== null && (
              <p className="text-xs font-medium text-muted-foreground" data-testid="notes-minutes-section-summary">
                {draftCounts.hasSummary
                  ? t('workbench.summaryWithText', { decisions: draftCounts.decisions, items: draftCounts.items })
                  : t('workbench.summaryNoText', { decisions: draftCounts.decisions, items: draftCounts.items })}
              </p>
            )}

            {answer.summary !== '' && (
              <div className="space-y-1">
                <h3 className="text-xs font-medium text-muted-foreground">{t('summaryTitle')}</h3>
                <p className="text-sm">{answer.summary}</p>
              </div>
            )}

            {answer.decisions.length > 0 && (
              <div className="space-y-1.5">
                <h3 className="text-xs font-medium text-muted-foreground">{t('decisionsTitle')}</h3>
                <ul className="space-y-1.5 text-sm">
                  {answer.decisions.map((decision, idx) => (
                    <li key={`${decision.noteLine}-${idx}`} className="flex flex-wrap items-baseline gap-2">
                      <span>{decision.text}</span>
                      <Badge variant="secondary">{t('citeLine', { line: String(decision.noteLine) })}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {answer.items.length > 0 && (
              <div className="space-y-1.5">
                <h3 className="text-xs font-medium text-muted-foreground">{t('itemsTitle')}</h3>
                <ul className="space-y-1.5 text-sm">
                  {answer.items.map((item, idx) => (
                    <li key={`${item.noteLine}-${idx}`} className="flex flex-wrap items-baseline gap-2">
                      <span className="font-medium">{item.title}</span>
                      <span className="text-xs text-muted-foreground">
                        {[item.who || t('noOwner'), item.when].filter(Boolean).join(' · ')}
                      </span>
                      <Badge variant="secondary">{t('citeLine', { line: String(item.noteLine) })}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {answer.dropped > 0 && (
              <p className="text-xs text-muted-foreground">{t('dropped', { count: answer.dropped })}</p>
            )}

            {replaceNeeded && (
              <p id={replaceWarningId} role="alert" className="text-sm text-destructive" data-testid="notes-minutes-replace-warning">
                {isDraftChanged(applyError) ? t('replaceChangedWarning') : t('replaceWarning')}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                className="min-h-11"
                loading={applying}
                disabled={applying || applied || busy || running || answer.runId === null}
                variant={replaceNeeded ? 'destructive' : 'default'}
                aria-describedby={replaceNeeded ? replaceWarningId : undefined}
                onClick={() => onApply(answer, replaceNeeded, replaceVersion)}
                data-testid="notes-minutes-apply"
              >
                {replaceNeeded ? t('replaceButton') : t('applyButton')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={plainPreview === ''}
                onClick={handleCopyDraft}
                data-testid="notes-minutes-copy"
              >
                {t('workbench.copyPreview')}
              </Button>
              {onClear !== undefined && (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  disabled={applying}
                  onClick={handleClear}
                  data-testid="notes-minutes-clear"
                >
                  {t('workbench.clearPreview')}
                </Button>
              )}
            </div>
            <p
              role="status"
              aria-live="polite"
              className={copyFeedback === 'failed' ? 'text-xs text-destructive' : copyFeedback === 'copied' ? 'text-xs text-muted-foreground' : 'sr-only'}
              data-testid="notes-minutes-copy-status"
            >
              {copyFeedback === 'copied' ? t('workbench.copied') : copyFeedback === 'failed' ? t('workbench.copyFailed') : ''}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// Keyed by meeting: switching meetings mounts a fresh panel, so nothing an old meeting's run or apply settles can reach the new one (M1 -> M2 -> M1 included; #10467).
export function MeetingNotesMinutes({ meetingId }: { meetingId: string }) {
  return <MeetingNotesMinutesPanel key={meetingId} meetingId={meetingId} />;
}

type WriteVars = { meetingId: string; seq: number };
type ApplyVars = {
  meetingId: string;
  draft: NotesMinutesAnswer;
  replace: boolean;
  draftVersion?: string | undefined;
  seq: number;
};

function MeetingNotesMinutesPanel({ meetingId }: { meetingId: string }) {
  const [appliedState, setAppliedState] = useState<{ meetingId: string; runId: string } | null>(null);
  // True while a write or an apply is in flight, cleared or not: the buttons stay disabled until it settles.
  const [locked, setLocked] = useState(false);
  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  const writeSeqRef = useRef(0);
  const applySeqRef = useRef(0);
  // Synchronous locks: a same-tick double click cannot start a second metered write or a second apply, and a write and an apply never run at once (#10467).
  const writeInFlightRef = useRef(false);
  const applyInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    meetingIdRef.current = meetingId;
    return () => {
      mountedRef.current = false;
      writeSeqRef.current += 1;
      applySeqRef.current += 1;
    };
  }, [meetingId]);

  const status = useQuery({ ...orpc.meetings.notesMinutes.status.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const write = useMutation({
    mutationFn: (vars: WriteVars) => orpc.meetings.notesMinutes.write.call({ meetingId: vars.meetingId }),
    onSettled: (_data, _error, vars) => {
      // A run spends budget whatever it returns: the estimate and the reason are read again, for this meeting only.
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.key({ input: { meetingId: vars.meetingId } }) });
    },
  });
  const apply = useMutation({
    mutationFn: async (vars: ApplyVars) => {
      const payload = buildApplyPayload(vars.meetingId, vars.draft, vars.replace, vars.draftVersion);
      if (payload === null) return null;
      const result = await orpc.meetings.notesMinutes.apply.call(payload);
      // Only a written draft changes what the results and redaction screens read; a refusal (DRAFT_EXISTS, DRAFT_CHANGED) changed nothing (#10467).
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.meetings.results.key({ input: { meetingId: vars.meetingId } }) }),
        queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input: { meetingId: vars.meetingId } }) }),
        queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.key({ input: { meetingId: vars.meetingId } }) }),
      ]);
      return result;
    },
    onSuccess: (result, vars) => {
      if (result === null || vars.draft.runId === null) return;
      if (mountedRef.current && meetingIdRef.current === vars.meetingId && applySeqRef.current === vars.seq) {
        setAppliedState({ meetingId: vars.meetingId, runId: vars.draft.runId });
      }
    },
  });

  const writeResetRef = useRef(write.reset);
  const applyResetRef = useRef(apply.reset);
  useEffect(() => {
    writeResetRef.current = write.reset;
    applyResetRef.current = apply.reset;
  });

  const releaseLock = () => {
    if (mountedRef.current && !writeInFlightRef.current && !applyInFlightRef.current) setLocked(false);
  };

  // Losing availability drops the panel's work, except when the reason is the budget the last run just spent: that run's draft stays and can still be applied (#10467 review).
  const unavailableReason = status.data !== undefined && !status.data.available ? (status.data.reason ?? 'unavailable') : null;
  const isUnavailable = unavailableReason !== null && unavailableReason !== 'budget';
  useEffect(() => {
    if (isUnavailable) {
      writeSeqRef.current += 1;
      applySeqRef.current += 1;
      writeResetRef.current();
      applyResetRef.current();
      setAppliedState(null);
    }
  }, [isUnavailable]);

  if (status.isPending || status.error || !status.data) return null;
  if (status.data.reason === 'not_recorder' || status.data.reason === 'has_transcript' || status.data.reason === 'off') {
    return null;
  }

  // The seq refs are read here because every bump comes with a state change (reset, setLocked, mutate) that re-renders.
  // Only the latest run is shown: a run the recorder cleared, or one superseded by a later run, never repopulates the panel.
  const writeMatches = write.variables?.meetingId === meetingId && write.variables.seq === writeSeqRef.current;
  const activeAnswer = writeMatches ? write.data : undefined;
  const applyMatches =
    apply.variables?.meetingId === meetingId &&
    apply.variables?.seq === applySeqRef.current &&
    activeAnswer?.runId !== null &&
    activeAnswer?.runId !== undefined &&
    apply.variables?.draft.runId === activeAnswer.runId;
  const applied =
    activeAnswer?.runId !== null &&
    activeAnswer?.runId !== undefined &&
    appliedState?.meetingId === meetingId &&
    appliedState.runId === activeAnswer.runId;

  return (
    <NotesMinutesBody
      meetingId={meetingId}
      status={status.data}
      answer={activeAnswer}
      running={write.isPending && writeMatches}
      writeError={writeMatches ? write.error : null}
      applying={apply.isPending && applyMatches}
      applied={applied}
      applyError={applyMatches ? apply.error : null}
      busy={locked}
      onRun={() => {
        if (writeInFlightRef.current || applyInFlightRef.current) return;
        writeInFlightRef.current = true;
        setLocked(true);
        const seq = (writeSeqRef.current += 1);
        applySeqRef.current += 1;
        apply.reset();
        setAppliedState(null);
        write
          .mutateAsync({ meetingId, seq })
          .catch(() => undefined)
          .finally(() => {
            writeInFlightRef.current = false;
            releaseLock();
          });
      }}
      onApply={(draft, replace, draftVersion) => {
        if (applyInFlightRef.current || writeInFlightRef.current) return;
        applyInFlightRef.current = true;
        setLocked(true);
        const seq = (applySeqRef.current += 1);
        apply
          .mutateAsync({ meetingId, draft, replace, draftVersion, seq })
          .catch(() => undefined)
          .finally(() => {
            applyInFlightRef.current = false;
            releaseLock();
          });
      }}
      onClear={() => {
        writeSeqRef.current += 1;
        applySeqRef.current += 1;
        write.reset();
        apply.reset();
        setAppliedState(null);
      }}
    />
  );
}
