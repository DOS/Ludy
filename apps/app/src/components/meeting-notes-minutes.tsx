// SPDX-License-Identifier: AGPL-3.0-only
// Drafts structured meeting minutes (summary, cited decisions, cited action items) from the recorder's typed notes when a meeting has no audio recording (#5129, L32).
// Never auto-applies or auto-publishes; applying requires the recorder's explicit click on "Áp dụng vào bản nháp", and publishing stays a separate click.
// The click is one server command (#5787, #5789): it writes the proposal as the model's text (tainted, so the recorder still reads it before it is shared), in one transaction,
// and asks before it replaces a draft of the recorder's own.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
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

const COPY_FEEDBACK_MS = 4000;
type CopyFeedbackState = 'idle' | 'copied' | 'failed';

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
}) {
  const t = useTranslations('meetings.notesMinutes');
  const f = useFormat();
  const estimate = status.estimate;
  const totalTokens = estimate ? estimate.inputTokens + estimate.outputTokens : 0;
  const estimateCost = estimate?.cost ?? null;
  const replaceNeeded = isDraftExists(applyError) || isDraftChanged(applyError);
  const replaceVersion = replaceNeeded ? draftVersionOf(applyError) : undefined;

  const copyScopeKey = `${meetingId}:${answer?.runId ?? ''}:${answer?.state ?? ''}`;
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState>('idle');
  const runButtonRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const latestScopeRef = useRef(copyScopeKey);
  latestScopeRef.current = copyScopeKey;
  const lastScopeRef = useRef(copyScopeKey);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (lastScopeRef.current !== copyScopeKey) {
      lastScopeRef.current = copyScopeKey;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setCopyFeedback('idle');
    }
  }, [copyScopeKey]);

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

  const handleCopyDraft = () => {
    if (plainPreview === '') return;
    const seq = (copySeqRef.current += 1);
    const activeScope = copyScopeKey;
    void copyWorkbenchText(plainPreview).then(
      (ok) => {
        if (!mountedRef.current || copySeqRef.current !== seq || latestScopeRef.current !== activeScope) return;
        setCopyFeedback(ok ? 'copied' : 'failed');
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          if (mountedRef.current && copySeqRef.current === seq && latestScopeRef.current === activeScope) {
            setCopyFeedback('idle');
          }
        }, COPY_FEEDBACK_MS);
      },
      () => {
        if (!mountedRef.current || copySeqRef.current !== seq || latestScopeRef.current !== activeScope) return;
        setCopyFeedback('failed');
      },
    );
  };

  const handleClear = () => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyFeedback('idle');
    onClear?.();
    runButtonRef.current?.focus();
  };

  return (
    <Card data-testid="meeting-notes-minutes" data-meeting-id={meetingId}>
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">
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
              disabled={running || applying}
              onClick={onRun}
            >
              {answer ? t('restart') : t('button')}
            </Button>
            {totalTokens > 0 && (
              <p className="text-xs text-muted-foreground">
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
              <p role="alert" className="text-sm text-destructive" data-testid="notes-minutes-replace-warning">
                {isDraftChanged(applyError) ? t('replaceChangedWarning') : t('replaceWarning')}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                className="min-h-11"
                loading={applying}
                disabled={applying || applied || answer.runId === null}
                variant={replaceNeeded ? 'destructive' : 'default'}
                onClick={() => onApply(answer, replaceNeeded, replaceVersion)}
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

export function MeetingNotesMinutes({ meetingId }: { meetingId: string }) {
  const [appliedState, setAppliedState] = useState<{ meetingId: string; runId: string } | null>(null);
  const mountedRef = useRef(true);
  const latestMeetingIdRef = useRef(meetingId);
  latestMeetingIdRef.current = meetingId;
  const lastMeetingIdRef = useRef(meetingId);
  const applySeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      applySeqRef.current += 1;
    };
  }, []);

  const status = useQuery(orpc.meetings.notesMinutes.status.queryOptions({ input: { meetingId } }));
  const write = useMutation({
    mutationFn: (vars: { meetingId: string }) => orpc.meetings.notesMinutes.write.call({ meetingId: vars.meetingId }),
    onMutate: (vars) => {
      if (mountedRef.current && latestMeetingIdRef.current === vars.meetingId) {
        setAppliedState(null);
      }
    },
  });
  const apply = useMutation({
    mutationFn: async (vars: {
      meetingId: string;
      draft: NotesMinutesAnswer;
      replace: boolean;
      draftVersion?: string | undefined;
      seq: number;
    }) => {
      const payload = buildApplyPayload(vars.meetingId, vars.draft, vars.replace, vars.draftVersion);
      if (payload === null) return null;
      try {
        return await orpc.meetings.notesMinutes.apply.call(payload);
      } finally {
        await queryClient.invalidateQueries({ queryKey: orpc.meetings.results.key() });
        await queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key() });
      }
    },
    onSuccess: (result, vars) => {
      if (result === null || vars.draft.runId === null) return;
      if (mountedRef.current && latestMeetingIdRef.current === vars.meetingId && applySeqRef.current === vars.seq) {
        setAppliedState({ meetingId: vars.meetingId, runId: vars.draft.runId });
      }
    },
  });

  const writeResetRef = useRef(write.reset);
  writeResetRef.current = write.reset;
  const applyResetRef = useRef(apply.reset);
  applyResetRef.current = apply.reset;

  useEffect(() => {
    if (lastMeetingIdRef.current !== meetingId) {
      lastMeetingIdRef.current = meetingId;
      applySeqRef.current += 1;
      writeResetRef.current();
      applyResetRef.current();
      setAppliedState(null);
    }
  }, [meetingId]);

  const isUnavailable = status.data !== undefined && !status.data.available;
  useEffect(() => {
    if (isUnavailable) {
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

  const writeMatches = write.variables?.meetingId === meetingId;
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
      onRun={() => {
        applySeqRef.current += 1;
        apply.reset();
        setAppliedState(null);
        write.mutate({ meetingId });
      }}
      onApply={(draft, replace, draftVersion) => {
        const seq = (applySeqRef.current += 1);
        apply.mutate({ meetingId, draft, replace, draftVersion, seq });
      }}
      onClear={() => {
        applySeqRef.current += 1;
        write.reset();
        apply.reset();
        setAppliedState(null);
      }}
    />
  );
}
