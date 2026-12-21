// SPDX-License-Identifier: AGPL-3.0-only
// "Còn bỏ ngỏ" (#4768): the recorder's own Vy reads the transcript once, on a click, and lists the questions that were asked and that it did not see answered, and the topics where a decision was raised and not taken.
// Each line shows the time of the transcript line it rests on and a click takes the transcript there. The answer lives only in this component's state: nothing is saved, shared or made a task from here. The one write
// is the recorder's own click "Thêm vào ghi chú của tôi", which appends the line to their own notes by the existing notes commands (theirs alone, they go with the meeting). Lines are plain text. Absent when AI is off
// (the status says so), for a person who is not the recorder, and for a meeting with no transcript.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { OpenPointsAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { appendNoteLine, noteLineFor } from '../lib/series-notes.ts';
import { errorMessage, orpc } from '../lib/api.ts';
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

function isAiStatusInvalidatingCode(code: unknown): boolean {
  return code === 'AI_BUDGET_EXHAUSTED' || code === 'AI_STOPPED';
}

function isAiStatusInvalidatingError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; data?: { code?: unknown } | null };
  return isAiStatusInvalidatingCode(record.code) || isAiStatusInvalidatingCode(record.data?.code);
}

interface OpenPointsRunVars {
  meetingId: string;
  epoch: number;
}

interface OpenPointsRunState {
  meetingId: string;
  epoch: number;
  pending: boolean;
  data: OpenPointsAnswer | undefined;
  error: unknown;
}

type BulkCarryStatus =
  | { kind: 'done'; count: number }
  | { kind: 'already' }
  | { kind: 'partial'; added: number; skipped: number }
  | { kind: 'full' }
  | null;

type CarryBusyState = { kind: 'all' } | { kind: 'point'; key: string } | null;

interface CarryToken {
  meetingId: string;
  epoch: number;
}

interface CarryLockController {
  tryAcquire: (meetingId: string, kind: 'all' | 'point', key?: string) => CarryToken | null;
  isCurrent: (meetingId: string, epoch: number) => boolean;
  release: (meetingId: string, epoch: number) => void;
}

interface CarryAllVars {
  entries: readonly IndexedOpenPoint[];
  meetingId: string;
  epoch: number;
}

interface CarryAllResult {
  plan: ReturnType<typeof planCarryAllOpenPoints> | null;
  saved: boolean;
  stale: boolean;
}

interface PointCarryResult {
  full: boolean;
  stale: boolean;
}

export function MeetingOpenPoints({ meetingId, isRecorder, hasTranscript, onJump }: { meetingId: string; isRecorder: boolean; hasTranscript: boolean; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.openPoints');
  const queryClient = useQueryClient();
  const mountedRef = useRef(true);
  const activeMeetingIdRef = useRef(meetingId);
  const epochRef = useRef(0);
  const runningRef = useRef(false);
  const [runState, setRunState] = useState<OpenPointsRunState | null>(null);

  const status = useQuery({ ...orpc.meetings.openPoints.status.queryOptions({ input: { meetingId } }), enabled: isRecorder && hasTranscript });
  const statusData = status.data && status.data.meetingId === meetingId ? status.data : undefined;
  const canShow = isRecorder && hasTranscript && statusData?.enabled === true;
  const prevCanShowRef = useRef(canShow);

  const run = useMutation<OpenPointsAnswer, unknown, OpenPointsRunVars>({
    mutationFn: (vars) => orpc.meetings.openPoints.list.call({ meetingId: vars.meetingId }),
    onSuccess: (data, vars) => {
      if (!mountedRef.current || activeMeetingIdRef.current !== vars.meetingId || epochRef.current !== vars.epoch) {
        return;
      }
      setRunState({
        meetingId: vars.meetingId,
        epoch: vars.epoch,
        pending: false,
        data,
        error: null,
      });
      if (data.state === 'failed' && isAiStatusInvalidatingCode(data.errorCode)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.openPoints.status.key({ input: { meetingId: vars.meetingId } }),
        });
      }
    },
    onError: (error, vars) => {
      if (!mountedRef.current || activeMeetingIdRef.current !== vars.meetingId || epochRef.current !== vars.epoch) {
        return;
      }
      setRunState({
        meetingId: vars.meetingId,
        epoch: vars.epoch,
        pending: false,
        data: undefined,
        error,
      });
      if (isAiStatusInvalidatingError(error)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.openPoints.status.key({ input: { meetingId: vars.meetingId } }),
        });
      }
    },
    onSettled: (_data, _error, vars) => {
      if (activeMeetingIdRef.current !== vars.meetingId || epochRef.current !== vars.epoch) {
        return;
      }
      runningRef.current = false;
      if (!mountedRef.current) return;
      setRunState((prev) =>
        prev && prev.meetingId === vars.meetingId && prev.epoch === vars.epoch && prev.pending
          ? { ...prev, pending: false }
          : prev,
      );
    },
  });

  const resetRunRef = useRef(run.reset);
  useEffect(() => {
    resetRunRef.current = run.reset;
  }, [run.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      runningRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeMeetingIdRef.current === meetingId) return;
    activeMeetingIdRef.current = meetingId;
    epochRef.current += 1;
    runningRef.current = false;
    setRunState(null);
    resetRunRef.current();
  }, [meetingId]);

  useEffect(() => {
    const couldShow = prevCanShowRef.current;
    prevCanShowRef.current = canShow;
    if (couldShow && !canShow) {
      epochRef.current += 1;
      runningRef.current = false;
      setRunState(null);
      resetRunRef.current();
    }
  }, [canShow]);

  // The recorder alone, with a transcript to read, and only when this system lets Vy work: otherwise no card and no word about it.
  if (!canShow) return null;

  const matchesMeeting = runState !== null && runState.meetingId === meetingId;
  const isPending = matchesMeeting && runState.pending;
  const runError = matchesMeeting ? runState.error : null;
  const answer = matchesMeeting && !isPending ? runState.data : undefined;

  const handleRun = () => {
    if (activeMeetingIdRef.current !== meetingId) {
      activeMeetingIdRef.current = meetingId;
      epochRef.current += 1;
      runningRef.current = false;
    }
    const scopedMutationPending =
      run.isPending &&
      run.variables?.meetingId === meetingId &&
      run.variables?.epoch === epochRef.current;
    if (!mountedRef.current || runningRef.current || isPending || scopedMutationPending) return;
    const reqEpoch = epochRef.current + 1;
    epochRef.current = reqEpoch;
    runningRef.current = true;
    setRunState({
      meetingId,
      epoch: reqEpoch,
      pending: true,
      data: undefined,
      error: null,
    });
    try {
      run.mutate({ meetingId, epoch: reqEpoch });
    } catch (error) {
      if (activeMeetingIdRef.current === meetingId && epochRef.current === reqEpoch) {
        runningRef.current = false;
        if (mountedRef.current) {
          setRunState({
            meetingId,
            epoch: reqEpoch,
            pending: false,
            data: undefined,
            error,
          });
        }
      }
    }
  };

  return (
    <Card data-testid="meeting-open-points">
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
          loading={isPending}
          disabled={isPending}
          aria-busy={isPending}
          onClick={handleRun}
          data-testid="open-points-run"
        >
          {answer ? t('restart') : t('button')}
        </Button>
        {/* One live region that is always in the page, so the changes are announced. */}
        <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
          {isPending && <p className="text-xs">{t('running')}</p>}
          {/* What the answer is, said once when it arrives; the lists below it are not read out, the member moves to them (WCAG 4.1.3). */}
          {answer?.state === 'listed' && !isPending && <p className="sr-only">{t('found', { questions: answer.questions.length, decisions: answer.decisions.length })}</p>}
          {answer?.state === 'none' && !isPending && <p className="sr-only">{t('none')}</p>}
        </div>
        {runError != null && <ErrorText>{errorMessage(runError)}</ErrorText>}
        {answer && !isPending && runState !== null && (
          <OpenPointsResult key={`${meetingId}-${runState.epoch}`} answer={answer} meetingId={meetingId} onJump={onJump} />
        )}
      </CardContent>
    </Card>
  );
}

// What the one answer shows: the two lists, or "no suggestion", or the fixed words of a failure. A click on a time only moves the transcript; the only write is the recorder's own "add to my notes".
export function OpenPointsResult({ answer, meetingId, onJump }: { answer: OpenPointsAnswer; meetingId: string; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.openPoints');
  const queryClient = useQueryClient();
  const mountedRef = useRef(true);
  const activeMeetingIdRef = useRef(meetingId);
  const carryEpochRef = useRef(0);
  const carryLockRef = useRef(false);
  const prevScopeRef = useRef({ meetingId, answer });

  const [scopeVersion, setScopeVersion] = useState(0);
  const [kindFilter, setKindFilter] = useState<OpenPointKindFilter>('all');
  const [carriedKeys, setCarriedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkStatus, setBulkStatus] = useState<BulkCarryStatus>(null);
  const [carryBusy, setCarryBusy] = useState<CarryBusyState>(null);
  const [carryAllError, setCarryAllError] = useState<unknown>(null);
  const copy = useCopyFeedback(copyAnalysisText);
  const resetCopy = copy.reset;

  const carryLock = useMemo<CarryLockController>(
    () => ({
      tryAcquire: (reqMeetingId, kind, key) => {
        if (!mountedRef.current || carryLockRef.current) return null;
        if (activeMeetingIdRef.current !== reqMeetingId) {
          activeMeetingIdRef.current = reqMeetingId;
          carryEpochRef.current += 1;
        }
        const epoch = carryEpochRef.current + 1;
        carryEpochRef.current = epoch;
        carryLockRef.current = true;
        setCarryBusy(kind === 'all' ? { kind: 'all' } : { kind: 'point', key: key ?? '' });
        return { meetingId: reqMeetingId, epoch };
      },
      isCurrent: (reqMeetingId, reqEpoch) =>
        mountedRef.current &&
        activeMeetingIdRef.current === reqMeetingId &&
        carryEpochRef.current === reqEpoch,
      release: (reqMeetingId, reqEpoch) => {
        if (activeMeetingIdRef.current !== reqMeetingId || carryEpochRef.current !== reqEpoch) {
          return;
        }
        carryLockRef.current = false;
        if (!mountedRef.current) return;
        setCarryBusy(null);
      },
    }),
    [],
  );

  const markCarried = (keys: readonly string[]) => {
    if (keys.length === 0) return;
    setCarriedKeys((prev) => {
      const next = new Set(prev);
      for (const key of keys) next.add(key);
      return next;
    });
  };

  const carryAll = useMutation<CarryAllResult, unknown, CarryAllVars>({
    mutationFn: async (vars) => {
      const notes = await orpc.meetings.results.notesGet.call({ meetingId: vars.meetingId });
      if (!carryLock.isCurrent(vars.meetingId, vars.epoch)) {
        return { plan: null, saved: false, stale: true };
      }
      const plan = planCarryAllOpenPoints(
        notes?.body ?? '',
        vars.entries,
        (kind, text) => t(`note.${kind}`, { text }),
        clock,
      );
      if (plan.addedKeys.length === 0) {
        return { plan, saved: false, stale: false };
      }
      await orpc.meetings.results.notesSave.call({
        meetingId: vars.meetingId,
        body: plan.nextBody,
        basedOn: notes?.updatedAt ?? null,
      });
      return { plan, saved: true, stale: false };
    },
    onSuccess: ({ plan, saved, stale }, vars) => {
      if (saved) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.results.notesGet.key({ input: { meetingId: vars.meetingId } }),
        });
      }
      if (stale || plan === null || !carryLock.isCurrent(vars.meetingId, vars.epoch)) {
        return;
      }
      markCarried([...plan.addedKeys, ...plan.alreadyPresentKeys]);
      setCarryAllError(null);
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
    onError: (error, vars) => {
      if (!carryLock.isCurrent(vars.meetingId, vars.epoch)) {
        return;
      }
      setBulkStatus(null);
      setCarryAllError(error);
    },
    onSettled: (_data, _error, vars) => {
      carryLock.release(vars.meetingId, vars.epoch);
    },
  });

  const resetCarryAllRef = useRef(carryAll.reset);
  useEffect(() => {
    resetCarryAllRef.current = carryAll.reset;
  }, [carryAll.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      carryEpochRef.current += 1;
      carryLockRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevScopeRef.current.meetingId === meetingId && prevScopeRef.current.answer === answer) {
      return;
    }
    prevScopeRef.current = { meetingId, answer };
    activeMeetingIdRef.current = meetingId;
    carryEpochRef.current += 1;
    carryLockRef.current = false;
    setScopeVersion((prev) => prev + 1);
    setKindFilter('all');
    setCarriedKeys(new Set());
    setBulkStatus(null);
    setCarryBusy(null);
    setCarryAllError(null);
    resetCarryAllRef.current();
    resetCopy();
  }, [meetingId, answer, resetCopy]);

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
  const carryAllPending = carryBusy?.kind === 'all';
  const anyCarryBusy = carryBusy !== null;

  const handleCopy = () => {
    const plainText = formatOpenPointsPlainText(filtered, clock, {
      title: t('title'),
      questions: t('questions'),
      decisions: t('decisions'),
    });
    copy.run(plainText);
  };

  const handleCarryAll = () => {
    if (uncarriedVisible.length === 0) return;
    const token = carryLock.tryAcquire(meetingId, 'all');
    if (!token) return;
    setBulkStatus(null);
    setCarryAllError(null);
    try {
      carryAll.mutate({ entries: uncarriedVisible, meetingId: token.meetingId, epoch: token.epoch });
    } catch (error) {
      carryLock.release(token.meetingId, token.epoch);
      if (mountedRef.current) {
        setCarryAllError(error);
      }
    }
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
              loading={carryAllPending}
              disabled={anyCarryBusy || uncarriedVisible.length === 0}
              aria-busy={carryAllPending}
              onClick={handleCarryAll}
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
        {carryAllError != null && <ErrorText>{errorMessage(carryAllError)}</ErrorText>}
      </div>
      {visibleEntries.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="open-points-empty-filter">
          {t('workbench.emptyFilter')}
        </p>
      ) : (
        <>
          <Section
            kind="question"
            entries={filtered.questions}
            carriedKeys={carriedKeys}
            carryBusy={carryBusy}
            carryLock={carryLock}
            scopeVersion={scopeVersion}
            onCarried={(key) => markCarried([key])}
            meetingId={meetingId}
            onJump={onJump}
          />
          <Section
            kind="decision"
            entries={filtered.decisions}
            carriedKeys={carriedKeys}
            carryBusy={carryBusy}
            carryLock={carryLock}
            scopeVersion={scopeVersion}
            onCarried={(key) => markCarried([key])}
            meetingId={meetingId}
            onJump={onJump}
          />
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
  carryBusy,
  carryLock,
  scopeVersion,
  onCarried,
  meetingId,
  onJump,
}: {
  kind: 'question' | 'decision';
  entries: readonly IndexedOpenPoint[];
  carriedKeys: ReadonlySet<string>;
  carryBusy: CarryBusyState;
  carryLock: CarryLockController;
  scopeVersion: number;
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
            key={`${meetingId}-${scopeVersion}-${entry.point.seconds}-${entry.index}`}
            entry={entry}
            carried={carriedKeys.has(entry.key)}
            carryBusy={carryBusy}
            carryLock={carryLock}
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
  carryBusy,
  carryLock,
  onCarried,
  meetingId,
  onJump,
}: {
  entry: IndexedOpenPoint;
  carried: boolean;
  carryBusy: CarryBusyState;
  carryLock: CarryLockController;
  onCarried: () => void;
  meetingId: string;
  onJump: (seconds: number) => void;
}) {
  const t = useTranslations('meetings.openPoints');
  const queryClient = useQueryClient();
  const pointId = useId();
  const pointMountedRef = useRef(true);
  const focusRafRef = useRef<number | null>(null);
  const carriedStatusRef = useRef<HTMLSpanElement | null>(null);
  const [full, setFull] = useState(false);
  const [carryError, setCarryError] = useState<unknown>(null);
  const { kind, point } = entry;

  useEffect(() => {
    pointMountedRef.current = true;
    return () => {
      pointMountedRef.current = false;
      if (focusRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(focusRafRef.current);
      }
      focusRafRef.current = null;
    };
  }, []);

  const carry = useMutation<PointCarryResult, unknown, CarryToken>({
    // The recorder's own notes are read and saved by the existing commands: the line goes at the end of what they have, once, and nothing is cut.
    mutationFn: async (vars) => {
      const notes = await orpc.meetings.results.notesGet.call({ meetingId: vars.meetingId });
      if (!carryLock.isCurrent(vars.meetingId, vars.epoch)) {
        return { full: false, stale: true };
      }
      const next = appendNoteLine(notes?.body ?? '', noteLineFor(t(`note.${kind}`, { text: point.text }), clock(point.seconds)));
      if (next === null) {
        return { full: true, stale: false };
      }
      // The stamp of the notes it just read: a put into them (or an editor save) between this read and the save is refused as stale, and the click is made again on the new notes, not lost (#5881).
      await orpc.meetings.results.notesSave.call({
        meetingId: vars.meetingId,
        body: next,
        basedOn: notes?.updatedAt ?? null,
      });
      return { full: false, stale: false };
    },
    onSuccess: (result, vars) => {
      if (!result.stale && !result.full) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.results.notesGet.key({ input: { meetingId: vars.meetingId } }),
        });
      }
      if (result.stale || !carryLock.isCurrent(vars.meetingId, vars.epoch)) {
        return;
      }
      if (pointMountedRef.current) {
        setFull(result.full);
        setCarryError(null);
      }
      if (result.full) return;
      onCarried();
      // The button that held the focus is gone: the focus goes to its result while the row is still mounted.
      if (pointMountedRef.current && typeof requestAnimationFrame === 'function') {
        if (focusRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(focusRafRef.current);
        }
        focusRafRef.current = requestAnimationFrame(() => {
          focusRafRef.current = null;
          if (!pointMountedRef.current) return;
          carriedStatusRef.current?.focus();
        });
      }
    },
    onError: (error, vars) => {
      if (!pointMountedRef.current || !carryLock.isCurrent(vars.meetingId, vars.epoch)) {
        return;
      }
      setFull(false);
      setCarryError(error);
    },
    onSettled: (_data, _error, vars) => {
      carryLock.release(vars.meetingId, vars.epoch);
    },
  });

  const isThisPointPending = carryBusy?.kind === 'point' && carryBusy.key === entry.key;
  const anyCarryBusy = carryBusy !== null;

  const handleCarry = () => {
    if (carried) return;
    const token = carryLock.tryAcquire(meetingId, 'point', entry.key);
    if (!token) return;
    setFull(false);
    setCarryError(null);
    try {
      carry.mutate(token);
    } catch (error) {
      carryLock.release(token.meetingId, token.epoch);
      if (pointMountedRef.current) {
        setCarryError(error);
      }
    }
  };

  return (
    <li className="flex flex-wrap items-baseline gap-2 text-sm" data-testid="open-points-line" data-kind={kind}>
      {/* Plain text: the line is the model's words, never markup. */}
      <span id={pointId}>{point.text}</span>
      <button
        type="button"
        className="inline-flex min-h-6 items-center justify-center rounded font-mono text-xs text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:min-w-11"
        title={t('open', { time: clock(point.seconds) })}
        aria-label={t('open', { time: clock(point.seconds) })}
        onClick={() => onJump(point.seconds)}
        data-testid="open-points-jump"
      >
        {clock(point.seconds)}
      </button>
      {!carried && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11 focus-visible:ring-2"
          aria-describedby={pointId}
          loading={isThisPointPending}
          disabled={anyCarryBusy}
          aria-busy={isThisPointPending}
          onClick={handleCarry}
          data-testid="open-points-carry"
        >
          {t('carry')}
        </Button>
      )}
      <span ref={carriedStatusRef} tabIndex={-1} role="status" aria-live="polite" className="text-xs text-muted-foreground">
        {carried ? t('carried') : null}
      </span>
      {!carried && full && <ErrorText>{t('notesFull')}</ErrorText>}
      {!carried && carryError != null && <ErrorText>{errorMessage(carryError)}</ErrorText>}
    </li>
  );
}
