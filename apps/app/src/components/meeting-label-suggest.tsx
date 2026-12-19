// SPDX-License-Identifier: AGPL-3.0-only
// "Gợi ý nhãn" (#5010): the recorder's own Vy reads the meeting's title and the labels the recorder already uses (no transcript), on a click, and offers up to three labels. The suggestions live only in this component's
// state, nothing is stored; each is a chip of plain text (a React text node, never markup and never a link), and nothing changes until the recorder clicks one (the existing label add command) or none. Absent when AI
// is off (the status says so), when the person is not the recorder, and when the meeting has five labels already.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { useTranslations } from 'use-intl';
import { MEETING_LABELS_MAX, labelKey, type LabelSuggestAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { refreshLabels } from './meeting-labels.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import { planBulkLabelAccept } from '../lib/meeting-organization-workbench.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'LABEL_SUGGEST_TIMEOUT', 'LABEL_SUGGEST_FAILED', 'LABEL_SUGGEST_BUSY'] as const;
const runCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

type SuggestVars = {
  targetMeetingId: string;
  epoch: number;
};

type AddLabelVars = {
  targetMeetingId: string;
  label: string;
  epoch: number;
  writeSeq: number;
};

type BulkAddVars = {
  targetMeetingId: string;
  labelsToAdd: readonly string[];
  epoch: number;
  writeSeq: number;
};

type BulkStatusState = {
  text: string;
  isError: boolean;
};

/** The recorder's click on a suggestion: the existing label add command (the only thing that writes), then the labels of the meeting and the meetings list are read again. */
export async function addSuggestedLabel(meetingId: string, label: string): Promise<void> {
  await orpc.meetings.label.add.call({ meetingId, label });
  await refreshLabels(meetingId);
}

export function MeetingLabelSuggest({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  return <MeetingLabelSuggestInner key={meetingId} meetingId={meetingId} isRecorder={isRecorder} />;
}

function MeetingLabelSuggestInner({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  const t = useTranslations('meetings.labelSuggest');
  const tw = useTranslations('meetings.labelSuggest.workbench');
  const baseId = useId();
  const resultsId = `${baseId}-results`;
  const status = useQuery({ ...orpc.meetings.label.suggestStatus.queryOptions({ input: { meetingId } }), enabled: isRecorder });
  const statusData = status.data && status.data.meetingId === meetingId ? status.data : undefined;
  // The same read as the labels panel's, so one request serves both and an add refreshes the count here.
  const labels = useQuery({ ...orpc.meetings.label.list.queryOptions({ input: { meetingId } }), enabled: isRecorder });
  const labelsData = labels.data && labels.data.meetingId === meetingId ? labels.data : undefined;
  const statusEnabled = Boolean(statusData?.enabled);
  const eligible = isRecorder && statusEnabled;
  const [dismissed, setDismissed] = useState(false);
  // The suggestions the recorder already took in this answer: they leave the chips, the others stay for the next click.
  const [taken, setTaken] = useState<readonly string[]>([]);
  const [settledAnswer, setSettledAnswer] = useState<LabelSuggestAnswer | undefined>(undefined);
  const [suggestError, setSuggestError] = useState<unknown>(null);
  const [addError, setAddError] = useState<unknown>(null);
  const [singleAdded, setSingleAdded] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<BulkStatusState | null>(null);
  const [activeSuggestEpoch, setActiveSuggestEpoch] = useState(0);
  const [activeWriteSeq, setActiveWriteSeq] = useState(0);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const eligibleRef = useRef(eligible);
  eligibleRef.current = eligible;
  const prevIsRecorderRef = useRef(isRecorder);
  const prevStatusEnabledRef = useRef(statusEnabled);
  const mountedRef = useRef(true);
  const suggestEpochRef = useRef(0);
  const writeSeqRef = useRef(0);
  const suggestLockRef = useRef<number | null>(null);
  const writeLockRef = useRef<number | null>(null);
  const focusIntentRef = useRef<'pick' | 'dismiss' | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const chipsContainerRef = useRef<HTMLDivElement>(null);
  const runRef = useRef<HTMLButtonElement>(null);
  const dismissRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);
  const hadChips = useRef(0);

  const isCurrentSuggestScope = (targetMeetingId: string, epoch: number): boolean =>
    mountedRef.current &&
    eligibleRef.current &&
    targetMeetingId === meetingIdRef.current &&
    epoch === suggestEpochRef.current;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      suggestEpochRef.current += 1;
      writeSeqRef.current += 1;
      suggestLockRef.current = null;
      writeLockRef.current = null;
      focusIntentRef.current = null;
    };
  }, []);

  const suggest = useMutation({
    mutationFn: ({ targetMeetingId }: SuggestVars) =>
      orpc.meetings.label.suggest.call({ meetingId: targetMeetingId }),
    onMutate: (vars) => {
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      setDismissed(false);
      setTaken([]);
      setSettledAnswer(undefined);
      setSuggestError(null);
      setAddError(null);
      setSingleAdded(false);
      setBulkStatus(null);
    },
    onSuccess: (data, vars) => {
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      setSettledAnswer(data);
    },
    onError: (err, vars) => {
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      setSuggestError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (suggestLockRef.current === vars.epoch) {
        suggestLockRef.current = null;
      }
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.label.suggestStatus.queryOptions({ input: { meetingId: vars.targetMeetingId } }).queryKey,
      });
    },
  });
  const add = useMutation({
    mutationFn: ({ targetMeetingId, label }: AddLabelVars) =>
      addSuggestedLabel(targetMeetingId, label),
    onMutate: (vars) => {
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      setSuggestError(null);
      setAddError(null);
      setBulkStatus(null);
    },
    onSuccess: (_done, vars) => {
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      focusIntentRef.current = 'pick';
      setTaken((now) => (now.includes(vars.label) ? now : [...now, vars.label]));
      setSingleAdded(true);
    },
    onError: (err, vars) => {
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      setAddError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (writeLockRef.current === vars.writeSeq) {
        writeLockRef.current = null;
      }
    },
  });
  const bulkAdd = useMutation({
    mutationFn: async ({ targetMeetingId, labelsToAdd, epoch }: BulkAddVars) => {
      const added: string[] = [];
      const failed: string[] = [];
      for (const label of labelsToAdd) {
        if (!isCurrentSuggestScope(targetMeetingId, epoch)) {
          break;
        }
        try {
          await orpc.meetings.label.add.call({ meetingId: targetMeetingId, label });
          added.push(label);
        } catch {
          failed.push(label);
        }
      }
      return { added, failed };
    },
    onMutate: (vars) => {
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      setSuggestError(null);
      setAddError(null);
      setSingleAdded(false);
      setBulkStatus(null);
    },
    onSuccess: (result, vars) => {
      if (result.added.length > 0) {
        void refreshLabels(vars.targetMeetingId);
      }
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      if (result.added.length > 0) {
        focusIntentRef.current = 'pick';
        setTaken((now) => {
          const next = [...now];
          for (const label of result.added) {
            if (!next.includes(label)) next.push(label);
          }
          return next;
        });
      }
      if (result.added.length > 0 && result.failed.length === 0) {
        setBulkStatus({ text: tw('bulkAdded', { count: String(result.added.length) }), isError: false });
      } else if (result.added.length > 0 && result.failed.length > 0) {
        setBulkStatus({
          text: tw('bulkPartial', { added: String(result.added.length), failed: String(result.failed.length) }),
          isError: false,
        });
      } else if (result.failed.length > 0) {
        setBulkStatus({ text: tw('bulkFailed'), isError: true });
      }
    },
    onError: (err, vars) => {
      if (!isCurrentSuggestScope(vars.targetMeetingId, vars.epoch)) return;
      setAddError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (writeLockRef.current === vars.writeSeq) {
        writeLockRef.current = null;
      }
    },
  });

  const suggestResetRef = useRef(suggest.reset);
  suggestResetRef.current = suggest.reset;
  const addResetRef = useRef(add.reset);
  addResetRef.current = add.reset;
  const bulkAddResetRef = useRef(bulkAdd.reset);
  bulkAddResetRef.current = bulkAdd.reset;

  useEffect(() => {
    const revokedRecorder = prevIsRecorderRef.current && !isRecorder;
    const revokedEnabled = prevStatusEnabledRef.current && !statusEnabled;
    prevIsRecorderRef.current = isRecorder;
    prevStatusEnabledRef.current = statusEnabled;
    if (!revokedRecorder && !revokedEnabled) return;
    suggestEpochRef.current += 1;
    writeSeqRef.current += 1;
    suggestLockRef.current = null;
    writeLockRef.current = null;
    focusIntentRef.current = null;
    hadChips.current = 0;
    setActiveSuggestEpoch(suggestEpochRef.current);
    setActiveWriteSeq(writeSeqRef.current);
    setSettledAnswer(undefined);
    setTaken([]);
    setDismissed(false);
    setSuggestError(null);
    setAddError(null);
    setSingleAdded(false);
    setBulkStatus(null);
    suggestResetRef.current();
    addResetRef.current();
    bulkAddResetRef.current();
  }, [isRecorder, statusEnabled]);

  const existingLabels = (labelsData?.labels ?? []).map((l) => l.label);
  const existingKeys = new Set(existingLabels.map(labelKey));
  const answer = dismissed ? undefined : settledAnswer;
  const shown =
    answer?.state === 'suggested'
      ? answer.labels.filter((l) => !taken.includes(l) && !existingKeys.has(labelKey(l)))
      : [];
  const bulkPlan = planBulkLabelAccept(existingLabels, shown, MEETING_LABELS_MAX);

  const suggesting =
    suggest.isPending &&
    suggest.variables?.targetMeetingId === meetingId &&
    suggest.variables?.epoch === activeSuggestEpoch;
  const adding =
    add.isPending &&
    add.variables?.targetMeetingId === meetingId &&
    add.variables?.epoch === activeSuggestEpoch &&
    add.variables?.writeSeq === activeWriteSeq;
  const bulkAdding =
    bulkAdd.isPending &&
    bulkAdd.variables?.targetMeetingId === meetingId &&
    bulkAdd.variables?.epoch === activeSuggestEpoch &&
    bulkAdd.variables?.writeSeq === activeWriteSeq;
  const busy = suggesting || adding || bulkAdding;

  // The pick that fills the meeting removes the whole panel: the focus then goes to a short status line that says it was added, so it is neither lost to the page nor left unannounced (WCAG 2.4.3, 4.1.3).
  const full = !!labelsData && labelsData.labels.length >= MEETING_LABELS_MAX;
  const fullRef = useRef(full);
  fullRef.current = full;
  const filledByPick = full && taken.length > 0;
  const applied = taken.length > 0 || singleAdded || Boolean(bulkStatus && !bulkStatus.isError);
  const hasOpenResult = Boolean(answer && (answer.state !== 'suggested' || shown.length > 0 || !applied));

  // A pick or "none of these" removes the chip or the list that held the focus (WCAG 2.4.3): it goes to the control that is still there, the button that asked once the list is gone.
  // Never steal focus when a background query refetch shrinks `shown` while the user is working elsewhere on the page.
  useEffect(() => {
    if (busy) return;
    const had = hadChips.current;
    hadChips.current = shown.length;
    if (filledByPick) return;
    const intent = focusIntentRef.current;
    if (shown.length >= had && intent !== 'dismiss') return;
    const activeEl = typeof document !== 'undefined' ? (document.activeElement as Node | null) : null;
    const insideChips = Boolean(chipsContainerRef.current && activeEl && chipsContainerRef.current.contains(activeEl));
    if (intent === null && !insideChips) return;
    focusIntentRef.current = null;
    if (shown.length > 0) dismissRef.current?.focus();
    else runRef.current?.focus();
  }, [shown.length, busy, filledByPick, dismissed]);

  useEffect(() => {
    if (!filledByPick) return;
    const intent = focusIntentRef.current;
    const activeEl = typeof document !== 'undefined' ? (document.activeElement as Node | null) : null;
    const insideContainer = Boolean(containerRef.current && activeEl && containerRef.current.contains(activeEl));
    if (intent !== 'pick' && !insideContainer) return;
    focusIntentRef.current = null;
    doneRef.current?.focus();
  }, [filledByPick]);

  // The recorder alone, only when this system lets Vy work and the meeting has room for a label: otherwise no button and no word about it.
  if (!eligible || !labelsData) return null;
  if (full) {
    return filledByPick ? (
      <p ref={doneRef} tabIndex={-1} role="status" className="text-xs" data-testid="label-suggest-added">
        {bulkStatus && !bulkStatus.isError ? bulkStatus.text : t('added')}
      </p>
    ) : null;
  }

  const handleSuggest = () => {
    if (
      !mountedRef.current ||
      !eligibleRef.current ||
      fullRef.current ||
      suggestLockRef.current !== null ||
      writeLockRef.current !== null
    ) {
      return;
    }
    const epoch = ++suggestEpochRef.current;
    suggestLockRef.current = epoch;
    focusIntentRef.current = null;
    setActiveSuggestEpoch(epoch);
    suggest.mutate({ targetMeetingId: meetingId, epoch });
  };

  const handlePick = (label: string) => {
    if (
      !mountedRef.current ||
      !eligibleRef.current ||
      fullRef.current ||
      suggestLockRef.current !== null ||
      writeLockRef.current !== null ||
      taken.includes(label) ||
      existingKeys.has(labelKey(label))
    ) {
      return;
    }
    const writeSeq = ++writeSeqRef.current;
    writeLockRef.current = writeSeq;
    setActiveWriteSeq(writeSeq);
    add.mutate({ targetMeetingId: meetingId, label, epoch: suggestEpochRef.current, writeSeq });
  };

  const handleAddAll = () => {
    if (
      !mountedRef.current ||
      !eligibleRef.current ||
      fullRef.current ||
      suggestLockRef.current !== null ||
      writeLockRef.current !== null ||
      bulkPlan.toAdd.length === 0
    ) {
      return;
    }
    const writeSeq = ++writeSeqRef.current;
    writeLockRef.current = writeSeq;
    setActiveWriteSeq(writeSeq);
    bulkAdd.mutate({
      targetMeetingId: meetingId,
      labelsToAdd: bulkPlan.toAdd,
      epoch: suggestEpochRef.current,
      writeSeq,
    });
  };

  const handleDismiss = () => {
    if (writeLockRef.current !== null) return;
    suggestEpochRef.current += 1;
    suggestLockRef.current = null;
    focusIntentRef.current = 'dismiss';
    setActiveSuggestEpoch(suggestEpochRef.current);
    setDismissed(true);
    setSettledAnswer(undefined);
    setTaken([]);
    setSuggestError(null);
    setAddError(null);
    setSingleAdded(false);
    setBulkStatus(null);
    suggestResetRef.current();
  };

  return (
    <div ref={containerRef} className="space-y-2" data-testid="label-suggest">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={runRef}
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          aria-controls={resultsId}
          aria-expanded={hasOpenResult}
          loading={suggesting}
          disabled={busy}
          onClick={handleSuggest}
          data-testid="label-suggest-run"
        >
          {t('button')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('note')}</span>
      </div>
      {/* One live region that is always in the page, so the changes are announced. */}
      <div role="status" aria-live="polite" aria-busy={suggesting} className="space-y-2 empty:hidden">
        {suggesting && <p className="text-xs">{t('running')}</p>}
        {singleAdded && answer && (
          <p className="text-xs" data-testid="label-suggest-added">
            {t('added')}
          </p>
        )}
        {bulkStatus && !bulkStatus.isError && (
          <p className="text-xs" data-testid="label-suggest-bulk-status">
            {bulkStatus.text}
          </p>
        )}
        {/* What the answer is, said once when it arrives; the chips below are not read out, the member moves to them (WCAG 4.1.3). */}
        {answer?.state === 'suggested' && shown.length > 0 && <p className="sr-only">{t('found', { count: shown.length })}</p>}
      </div>
      <div id={resultsId} ref={chipsContainerRef} className="empty:hidden">
        {answer && (
          <LabelSuggestResult
            answer={answer}
            shown={shown}
            applied={applied}
            picking={adding ? (add.variables?.label ?? null) : null}
            bulkAdding={bulkAdding}
            bulkCount={bulkPlan.toAdd.length}
            capacityCapped={bulkPlan.skippedCapacity > 0}
            remainingSlots={bulkPlan.remaining}
            onPick={handlePick}
            onAddAll={bulkPlan.toAdd.length > 0 ? handleAddAll : undefined}
            onDismiss={handleDismiss}
            dismissRef={dismissRef}
          />
        )}
      </div>
      {bulkStatus?.isError && (
        <ErrorText>
          <span data-testid="label-suggest-bulk-status">{bulkStatus.text}</span>
        </ErrorText>
      )}
      {suggestError !== null && suggestError !== undefined && <ErrorText>{errorMessage(suggestError)}</ErrorText>}
      {addError !== null && addError !== undefined && <ErrorText>{errorMessage(addError)}</ErrorText>}
    </div>
  );
}

// What the one answer shows: the suggestions as chips of plain text, one real button each that takes it, and a way to take none; or "no suggestion", or the fixed words of a failure. Nothing here writes: a click calls `onPick`.
export function LabelSuggestResult({
  answer,
  shown,
  picking,
  onPick,
  onDismiss,
  dismissRef,
  bulkCount,
  bulkAdding = false,
  capacityCapped = false,
  remainingSlots,
  onAddAll,
  applied = false,
}: {
  answer: LabelSuggestAnswer;
  shown: readonly string[];
  picking: string | null;
  onPick: (label: string) => void;
  onDismiss: () => void;
  dismissRef?: React.Ref<HTMLButtonElement>;
  bulkCount?: number;
  bulkAdding?: boolean;
  capacityCapped?: boolean;
  remainingSlots?: number;
  onAddAll?: (() => void) | undefined;
  applied?: boolean;
}) {
  const t = useTranslations('meetings.labelSuggest');
  const tw = useTranslations('meetings.labelSuggest.workbench');
  const headingId = useId();
  if (answer.state === 'none') {
    return (
      <p className="text-sm text-muted-foreground" data-testid="label-suggest-none">
        {t('none')}
      </p>
    );
  }
  if (answer.state === 'failed') {
    return (
      <div data-testid="label-suggest-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${runCodeOf(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }
  if (shown.length === 0) {
    if (applied) return null;
    return (
      <p className="text-sm text-muted-foreground" data-testid="label-suggest-none">
        {t('none')}
      </p>
    );
  }
  const locked = picking !== null || bulkAdding;
  const showBulk = Boolean(onAddAll && shown.length > 1 && (bulkCount ?? 0) > 0);
  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-card p-3"
      data-testid="label-suggest-chips"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !isImeComposing(e) && !locked) {
          e.preventDefault();
          onDismiss();
        }
      }}
    >
      <p id={headingId} className="text-sm font-semibold">{t('pickLabel')}</p>
      <ul className="flex flex-wrap gap-2" aria-labelledby={headingId}>
        {labelChips(shown, locked ? (picking ?? '__bulk__') : null, onPick, (label) => t('add', { label }))}
      </ul>
      {capacityCapped && remainingSlots !== undefined && remainingSlots > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="label-suggest-capacity-note">
          {tw('capacityNote', { remaining: String(remainingSlots) })}
        </p>
      )}
      {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: answer.dropped })}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {showBulk && onAddAll && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="min-h-11"
            loading={bulkAdding}
            disabled={locked}
            onClick={onAddAll}
            data-testid="label-suggest-add-all"
          >
            {capacityCapped ? tw('addAllCapped', { count: String(bulkCount) }) : tw('addAll', { count: String(bulkCount) })}
          </Button>
        )}
        <Button ref={dismissRef} type="button" size="sm" variant="ghost" className="min-h-11" disabled={locked} onClick={onDismiss} data-testid="label-suggest-dismiss">
          {t('dismiss')}
        </Button>
      </div>
    </div>
  );
}

// The chips: one list item and one real button each, a text child and never markup (the model's words are tainted). The button's name says what the click does and its text is the label; it is at least 44 px
// high and wide at every width, so a finger lands on it. A plain function, not a component, so a test can read the elements and call their handlers.
export function labelChips(shown: readonly string[], picking: string | null, onPick: (label: string) => void, nameOf: (label: string) => string): ReactElement[] {
  return shown.map((label) => (
    <li key={label}>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11 min-w-11 rounded-full"
        aria-label={nameOf(label)}
        loading={picking === label}
        disabled={picking !== null}
        onClick={() => onPick(label)}
        data-testid="label-suggest-pick"
      >
        {label}
      </Button>
    </li>
  ));
}
