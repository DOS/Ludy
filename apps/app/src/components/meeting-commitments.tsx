// SPDX-License-Identifier: AGPL-3.0-only
// "Ai cam kết làm gì" (#3954): the recorder's own Vy reads the transcript once, on a click, and lists for each speaker what they said they would do and what they said was decided. Each line shows the time of the
// transcript line it rests on and a click takes the transcript there. The answer lives only in this component's state: nothing is saved, shared or made a task from here. Lines are plain text; the speaker is the
// transcript's own label. Absent when AI is off (the status says so), for a person who is not the recorder, and for a meeting with no transcript.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { CommitmentsAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  COMMITMENT_KIND_FILTERS,
  copyAnalysisText,
  filterCommitments,
  formatCommitmentsPlainText,
  summarizeCommitments,
  type CommitmentKindFilter,
} from '../lib/meeting-analysis-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// Reading commitments status is a sensitive read: no refetch on window focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'COMMITMENTS_TIMEOUT', 'COMMITMENTS_FAILED', 'COMMITMENTS_TOO_LONG', 'COMMITMENTS_NO_TRANSCRIPT', 'COMMITMENTS_BUSY'] as const;
export const commitmentsRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

function safeSeekSeconds(seconds: number): number {
  return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 0;
}

interface MeetingCommitmentsProps {
  meetingId: string;
  isRecorder: boolean;
  hasTranscript: boolean;
  onJump: (seconds: number, speaker?: string) => void;
}

interface RunVariables {
  meetingId: string;
  epoch: number;
  scopeKey: string;
}

interface SettledCommitmentsAnswer {
  meetingId: string;
  scopeKey: string;
  answer: CommitmentsAnswer;
  runKey: number;
}

interface SettledCommitmentsError {
  meetingId: string;
  scopeKey: string;
  error: unknown;
}

interface SettledCopyState {
  answer: CommitmentsAnswer;
  filterKey: string;
  state: 'copied' | 'failed';
}

// Keyed wrapper guarantees a fresh mount whenever `meetingId` changes so private commitments from Meeting A can never leak under Meeting B.
export function MeetingCommitments({ meetingId, isRecorder, hasTranscript, onJump }: MeetingCommitmentsProps) {
  return <MeetingCommitmentsInner key={meetingId} meetingId={meetingId} isRecorder={isRecorder} hasTranscript={hasTranscript} onJump={onJump} />;
}

function MeetingCommitmentsInner({ meetingId, isRecorder, hasTranscript, onJump }: MeetingCommitmentsProps) {
  const t = useTranslations('meetings.commitments');
  const status = useQuery({
    ...orpc.meetings.commitments.status.queryOptions({ input: { meetingId } }),
    ...READ_ONCE,
    enabled: isRecorder && hasTranscript,
  });
  const statusEnabled = Boolean(status.data?.enabled);
  const visible = isRecorder && hasTranscript && statusEnabled;
  const scopeKey = `${meetingId}:${isRecorder ? '1' : '0'}:${hasTranscript ? '1' : '0'}:${statusEnabled ? '1' : '0'}`;

  const [settledAnswer, setSettledAnswer] = useState<SettledCommitmentsAnswer | null>(null);
  const [runError, setRunError] = useState<SettledCommitmentsError | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);

  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const runEpochRef = useRef(0);
  const inFlightRef = useRef(false);
  const prevEffectScopeRef = useRef(scopeKey);

  const run = useMutation({
    mutationFn: ({ meetingId: targetMeetingId }: RunVariables) => orpc.meetings.commitments.list.call({ meetingId: targetMeetingId }),
    onMutate: ({ meetingId: targetMeetingId, epoch }) => {
      if (!mountedRef.current || meetingIdRef.current !== targetMeetingId || runEpochRef.current !== epoch) return;
      setSettledAnswer(null);
      setRunError(null);
      setIsRunning(true);
    },
    onSuccess: (data, { meetingId: targetMeetingId, epoch, scopeKey: targetScopeKey }) => {
      if (!mountedRef.current || meetingIdRef.current !== targetMeetingId || runEpochRef.current !== epoch || !visibleRef.current) return;
      setSettledAnswer({ meetingId: targetMeetingId, scopeKey: targetScopeKey, answer: data, runKey: epoch });
      setRunError(null);
    },
    onError: (err, { meetingId: targetMeetingId, epoch, scopeKey: targetScopeKey }) => {
      if (!mountedRef.current || meetingIdRef.current !== targetMeetingId || runEpochRef.current !== epoch || !visibleRef.current) return;
      setSettledAnswer(null);
      setRunError({ meetingId: targetMeetingId, scopeKey: targetScopeKey, error: err });
    },
    onSettled: (_data, _err, { meetingId: targetMeetingId, epoch }) => {
      if (runEpochRef.current === epoch && meetingIdRef.current === targetMeetingId) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setIsRunning(false);
        }
      }
    },
  });
  const { reset: resetRun } = run;

  // Reset immediately during render when scope changes so zero frames display stale commitments or errors.
  if (scopeKey !== prevScopeKey) {
    setPrevScopeKey(scopeKey);
    setSettledAnswer(null);
    setRunError(null);
    setIsRunning(false);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runEpochRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevEffectScopeRef.current === scopeKey) return;
    prevEffectScopeRef.current = scopeKey;
    runEpochRef.current += 1;
    inFlightRef.current = false;
    setSettledAnswer(null);
    setRunError(null);
    setIsRunning(false);
    resetRun();
  }, [scopeKey, resetRun]);

  const handleRun = () => {
    if (inFlightRef.current || isRunning || !visibleRef.current) return;
    inFlightRef.current = true;
    const epoch = ++runEpochRef.current;
    run.mutate({ meetingId, epoch, scopeKey });
  };

  const handleJump = useCallback(
    (seconds: number, speaker?: string) => {
      if (!mountedRef.current || meetingIdRef.current !== meetingId || !visibleRef.current) return;
      onJump(safeSeekSeconds(seconds), speaker);
    },
    [meetingId, onJump],
  );

  // The recorder alone, with a transcript to read, and only when this system lets Vy work: otherwise no card and no word about it.
  if (!visible) return null;

  const visibleAnswer =
    settledAnswer !== null && settledAnswer.meetingId === meetingId && settledAnswer.scopeKey === scopeKey ? settledAnswer : null;
  const answer = visibleAnswer?.answer ?? null;
  const activeError =
    runError !== null && runError.meetingId === meetingId && runError.scopeKey === scopeKey ? runError.error : null;

  return (
    <Card data-testid="meeting-commitments">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button
          type="button"
          size="sm"
          variant={answer ? 'outline' : 'default'}
          className="max-md:min-h-11 focus-visible:ring-2"
          loading={isRunning}
          disabled={isRunning}
          onClick={handleRun}
          data-testid="commitments-run"
        >
          {answer ? t('restart') : t('button')}
        </Button>
        {/* One live region that is always in the page, so the changes are announced. */}
        <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
          {isRunning && <p className="text-xs">{t('running')}</p>}
          {/* What the answer is, said once when it arrives; the list below it is not read out, the member moves to it (WCAG 4.1.3). */}
          {answer?.state === 'listed' && !isRunning && <p className="sr-only">{t('found', { lines: answer.speakers.reduce((n, speaker) => n + speaker.lines.length, 0), speakers: answer.speakers.length })}</p>}
          {answer?.state === 'none' && !isRunning && <p className="sr-only">{t('none')}</p>}
        </div>
        <div aria-live="polite" className="empty:hidden" data-testid="commitments-run-error">
          {activeError !== null && <ErrorText>{errorMessage(activeError)}</ErrorText>}
        </div>
        {visibleAnswer !== null && !isRunning && <CommitmentsResult key={`${meetingId}-${visibleAnswer.runKey}`} answer={visibleAnswer.answer} onJump={handleJump} />}
      </CardContent>
    </Card>
  );
}

// What the one answer shows: the lines grouped by speaker, or "no suggestion", or the fixed words of a failure. Nothing here writes: a click on a time only moves the transcript.
export function CommitmentsResult({ answer, onJump }: { answer: CommitmentsAnswer; onJump: (seconds: number, speaker?: string) => void }) {
  const t = useTranslations('meetings.commitments');
  const [kindFilter, setKindFilter] = useState<CommitmentKindFilter>('all');
  const [speakerFilter, setSpeakerFilter] = useState<string | null>(null);
  const [settledCopy, setSettledCopy] = useState<SettledCopyState | null>(null);

  const counts = summarizeCommitments(answer.speakers);
  const effectiveSpeaker = speakerFilter !== null && counts.speakers.some((s) => s.label === speakerFilter) ? speakerFilter : null;
  const copyFilterKey = `${kindFilter}:${effectiveSpeaker ?? ''}`;

  const mountedRef = useRef(true);
  const answerRef = useRef(answer);
  answerRef.current = answer;
  const copyFilterKeyRef = useRef(copyFilterKey);
  copyFilterKeyRef.current = copyFilterKey;
  const copySeqRef = useRef(0);
  const prevCopyScopeRef = useRef<{ answer: CommitmentsAnswer; filterKey: string }>({ answer, filterKey: copyFilterKey });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (prevCopyScopeRef.current.answer === answer && prevCopyScopeRef.current.filterKey === copyFilterKey) return;
    prevCopyScopeRef.current = { answer, filterKey: copyFilterKey };
    copySeqRef.current += 1;
    setSettledCopy(null);
  }, [answer, copyFilterKey]);

  const copyWithScope = useCallback(async (text: string) => {
    const filterKey = copyFilterKeyRef.current;
    const answerSnapshot = answerRef.current;
    const seq = ++copySeqRef.current;
    let ok = false;
    try {
      ok = await copyAnalysisText(text);
    } catch {
      ok = false;
    }
    if (mountedRef.current && copyFilterKeyRef.current === filterKey && answerRef.current === answerSnapshot && copySeqRef.current === seq) {
      setSettledCopy({ answer: answerSnapshot, filterKey, state: ok ? 'copied' : 'failed' });
    }
    return ok;
  }, []);
  const copy = useCopyFeedback(copyWithScope);

  const resetCopyState = (nextFilterKey: string) => {
    prevCopyScopeRef.current = { answer: answerRef.current, filterKey: nextFilterKey };
    copyFilterKeyRef.current = nextFilterKey;
    copySeqRef.current += 1;
    setSettledCopy(null);
  };

  if (answer.state === 'none') {
    return (
      <p className="text-sm text-muted-foreground" data-testid="commitments-none">
        {t('none')}
      </p>
    );
  }
  if (answer.state === 'failed') {
    return (
      <div data-testid="commitments-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${commitmentsRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }

  const visibleSpeakers = filterCommitments(answer.speakers, kindFilter, effectiveSpeaker);
  const copyStatus =
    copy.state !== 'idle' && settledCopy !== null && settledCopy.answer === answer && settledCopy.filterKey === copyFilterKey
      ? settledCopy.state
      : 'idle';

  const handleCopy = () => {
    const plainText = formatCommitmentsPlainText(visibleSpeakers, (seconds) => clock(safeSeekSeconds(seconds)), {
      title: t('title'),
      commitment: t('commitment'),
      decision: t('decision'),
    });
    if (plainText.trim() === '') return;
    copy.run(plainText);
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="commitments-answer">
      <div className="space-y-2 border-b border-border pb-3" data-testid="commitments-workbench">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground tabular-nums" data-testid="commitments-summary">
            {t('workbench.summary', {
              all: String(counts.all),
              action: String(counts.action),
              decision: String(counts.decision),
            })}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11 focus-visible:ring-2"
            disabled={visibleSpeakers.length === 0}
            onClick={handleCopy}
            data-commitments-copy="true"
          >
            {t('workbench.copy')}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterKindLabel')}>
          {COMMITMENT_KIND_FILTERS.map((kind) => {
            const pressed = kindFilter === kind;
            return (
              <Button
                key={kind}
                type="button"
                size="sm"
                variant={pressed ? 'default' : 'outline'}
                aria-pressed={pressed}
                className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
                onClick={() => {
                  if (kind === kindFilter) return;
                  resetCopyState(`${kind}:${effectiveSpeaker ?? ''}`);
                  setKindFilter(kind);
                }}
                data-commitments-filter={kind}
              >
                {t(`workbench.filters.${kind}`, { count: String(counts[kind]) })}
              </Button>
            );
          })}
        </div>
        {counts.speakers.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterSpeakerLabel')}>
            <Button
              type="button"
              size="sm"
              variant={effectiveSpeaker === null ? 'default' : 'outline'}
              aria-pressed={effectiveSpeaker === null}
              className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
              onClick={() => {
                if (effectiveSpeaker === null) return;
                resetCopyState(`${kindFilter}:`);
                setSpeakerFilter(null);
              }}
              data-commitments-speaker="all"
            >
              {t('workbench.allSpeakers', { count: String(counts.speakers.length) })}
            </Button>
            {counts.speakers.map((speaker) => {
              const pressed = effectiveSpeaker === speaker.label;
              return (
                <Button
                  key={speaker.label}
                  type="button"
                  size="sm"
                  variant={pressed ? 'default' : 'outline'}
                  aria-pressed={pressed}
                  className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
                  onClick={() => {
                    const next = pressed ? null : speaker.label;
                    if (next === effectiveSpeaker) return;
                    resetCopyState(`${kindFilter}:${next ?? ''}`);
                    setSpeakerFilter(next);
                  }}
                  data-commitments-speaker={speaker.label}
                >
                  {t('workbench.speakerPill', { speaker: speaker.label, count: String(speaker.count) })}
                </Button>
              );
            })}
          </div>
        )}
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="commitments-copy-status">
          {copyStatus === 'copied' ? t('workbench.copied') : copyStatus === 'failed' ? t('workbench.copyFailed') : ''}
        </p>
      </div>
      {visibleSpeakers.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="commitments-empty-filter">
          {t('workbench.emptyFilter')}
        </p>
      ) : (
        visibleSpeakers.map((speaker) => (
          <section key={speaker.label} className="space-y-1" data-testid="commitments-speaker">
            {/* Plain text: the label is the transcript's own, the lines are the model's words, never markup. */}
            <h3 className="text-sm font-semibold">{speaker.label}</h3>
            <ul className="space-y-1">
              {speaker.lines.map((line, index) => {
                const safeSeconds = safeSeekSeconds(line.seconds);
                const formattedTime = clock(safeSeconds);
                return (
                  <li key={`${safeSeconds}-${index}`} className="flex flex-wrap items-baseline gap-2 text-sm" data-testid="commitments-line" data-kind={line.kind}>
                    <span className="text-xs font-medium text-muted-foreground">{t(line.kind)}</span>
                    <span>{line.text}</span>
                    <button
                      type="button"
                      className="inline-flex min-h-6 min-w-6 items-center justify-center rounded font-mono text-xs text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:min-w-11"
                      title={t('open', { time: formattedTime })}
                      aria-label={t('open', { time: formattedTime })}
                      onClick={() => onJump(safeSeconds, speaker.label)}
                      data-testid="commitments-jump"
                    >
                      {formattedTime}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
      {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
