// SPDX-License-Identifier: AGPL-3.0-only
// "Gợi ý tên" (#3947): the recorder's own Vy reads the transcript once, on a click, and offers up to three titles for the meeting. The candidates live only in this component's state, nothing is stored;
// each is plain text, and nothing changes until the recorder picks one (the rename command, audited) or none. Absent when AI is off (the status says so) or when the person is not the recorder.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { TitleAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import { copyOrganizationText, formatTitleCandidateForCopy } from '../lib/meeting-organization-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'TITLE_TIMEOUT', 'TITLE_FAILED', 'TITLE_TOO_LONG', 'TITLE_NO_TRANSCRIPT', 'TITLE_BUSY'] as const;
export const titleRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

type SuggestVars = {
  targetMeetingId: string;
  epoch: number;
};

type RenameVars = {
  targetMeetingId: string;
  title: string;
  index: number;
  epoch: number;
};

export function MeetingTitleSuggest({ meetingId, isRecorder, hasTranscript }: { meetingId: string; isRecorder: boolean; hasTranscript: boolean }) {
  return <MeetingTitleSuggestInner key={meetingId} meetingId={meetingId} isRecorder={isRecorder} hasTranscript={hasTranscript} />;
}

function MeetingTitleSuggestInner({ meetingId, isRecorder, hasTranscript }: { meetingId: string; isRecorder: boolean; hasTranscript: boolean }) {
  const t = useTranslations('meetings.titleSuggest');
  const tw = useTranslations('meetings.titleSuggest.workbench');
  const eligible = isRecorder && hasTranscript;
  const status = useQuery({ ...orpc.meetings.title.status.queryOptions({ input: { meetingId } }), enabled: eligible });
  const statusData = status.data && status.data.meetingId === meetingId ? status.data : undefined;
  const statusEnabled = Boolean(statusData?.enabled);
  const [dismissed, setDismissed] = useState(false);
  const [settledAnswer, setSettledAnswer] = useState<TitleAnswer | undefined>(undefined);
  const [suggestError, setSuggestError] = useState<unknown>(null);
  const [renameError, setRenameError] = useState<unknown>(null);
  const [renamed, setRenamed] = useState(false);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [activeSuggestEpoch, setActiveSuggestEpoch] = useState(0);
  const [activeRenameEpoch, setActiveRenameEpoch] = useState(0);
  const copy = useCopyFeedback(copyOrganizationText);
  const copyResetRef = useRef(copy.reset);
  copyResetRef.current = copy.reset;
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const eligibleRef = useRef(eligible);
  eligibleRef.current = eligible;
  const statusEnabledRef = useRef(statusEnabled);
  statusEnabledRef.current = statusEnabled;
  const prevEligibleRef = useRef(eligible);
  const mountedRef = useRef(true);
  const suggestEpochRef = useRef(0);
  const renameEpochRef = useRef(0);
  const suggestLockRef = useRef<number | null>(null);
  const renameLockRef = useRef<number | null>(null);
  // A pick or "none of these" removes the list and the button that held the focus: it goes back to the button that asked (WCAG 2.4.3).
  const runRef = useRef<HTMLButtonElement>(null);
  const hadAnswer = useRef(false);

  const isCurrentSuggestScope = (vars: SuggestVars): boolean =>
    mountedRef.current && eligibleRef.current && vars.targetMeetingId === meetingIdRef.current && vars.epoch === suggestEpochRef.current;

  const isCurrentRenameScope = (vars: RenameVars): boolean =>
    mountedRef.current && eligibleRef.current && vars.targetMeetingId === meetingIdRef.current && vars.epoch === renameEpochRef.current;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      suggestEpochRef.current += 1;
      renameEpochRef.current += 1;
      suggestLockRef.current = null;
      renameLockRef.current = null;
    };
  }, []);

  const suggest = useMutation({
    mutationFn: ({ targetMeetingId }: SuggestVars) =>
      orpc.meetings.title.suggest.call({ meetingId: targetMeetingId }),
    onMutate: (vars) => {
      if (!isCurrentSuggestScope(vars)) return;
      setDismissed(false);
      setSettledAnswer(undefined);
      setSuggestError(null);
      setRenameError(null);
      setRenamed(false);
      setCopiedIndex(null);
      copyResetRef.current();
    },
    onSuccess: (data, vars) => {
      if (!isCurrentSuggestScope(vars)) return;
      setSettledAnswer(data);
    },
    onError: (err, vars) => {
      if (!isCurrentSuggestScope(vars)) return;
      setSuggestError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (suggestLockRef.current === vars.epoch) {
        suggestLockRef.current = null;
      }
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.title.status.key({ input: { meetingId: vars.targetMeetingId } }),
      });
    },
  });
  const rename = useMutation({
    mutationFn: ({ targetMeetingId, title }: RenameVars) =>
      orpc.meetings.rename.call({ meetingId: targetMeetingId, title }),
    onMutate: (vars) => {
      if (!isCurrentRenameScope(vars)) return;
      setRenameError(null);
      setRenamed(false);
    },
    onSuccess: (_done, vars) => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId: vars.targetMeetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.search.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.ownerList.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.title.status.key({ input: { meetingId: vars.targetMeetingId } }) });
      if (!isCurrentRenameScope(vars)) return;
      setSettledAnswer(undefined);
      setRenamed(true);
      setCopiedIndex(null);
      copyResetRef.current();
    },
    onError: (err, vars) => {
      if (!isCurrentRenameScope(vars)) return;
      setRenameError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (renameLockRef.current === vars.epoch) {
        renameLockRef.current = null;
      }
    },
  });

  const suggestResetRef = useRef(suggest.reset);
  suggestResetRef.current = suggest.reset;
  const renameResetRef = useRef(rename.reset);
  renameResetRef.current = rename.reset;

  useEffect(() => {
    const wasEligible = prevEligibleRef.current;
    prevEligibleRef.current = eligible;
    if (!wasEligible || eligible) return;
    suggestEpochRef.current += 1;
    renameEpochRef.current += 1;
    suggestLockRef.current = null;
    renameLockRef.current = null;
    hadAnswer.current = false;
    setActiveSuggestEpoch(suggestEpochRef.current);
    setActiveRenameEpoch(renameEpochRef.current);
    setDismissed(false);
    setSettledAnswer(undefined);
    setSuggestError(null);
    setRenameError(null);
    setRenamed(false);
    setCopiedIndex(null);
    copyResetRef.current();
    suggestResetRef.current();
    renameResetRef.current();
  }, [eligible]);

  const answer = dismissed ? undefined : settledAnswer;
  const suggestPending = suggest.isPending && suggest.variables?.targetMeetingId === meetingId && suggest.variables?.epoch === activeSuggestEpoch;
  const renamePending = rename.isPending && rename.variables?.targetMeetingId === meetingId && rename.variables?.epoch === activeRenameEpoch;
  const busy = suggestPending || renamePending;
  useEffect(() => {
    if (!eligible) {
      hadAnswer.current = false;
      return;
    }
    if (answer) hadAnswer.current = true;
    // Only once the button can take the focus: a disabled button ignores it, and the chance would be spent.
    else if (hadAnswer.current && !busy) {
      hadAnswer.current = false;
      runRef.current?.focus();
    }
  }, [answer, busy, eligible]);

  const hasSurfacedSuggestError = suggestError !== null && suggestError !== undefined;
  const failedAnswer = answer?.state === 'failed' ? answer : undefined;
  const hasSurfacedFailure = hasSurfacedSuggestError || failedAnswer !== undefined;

  // The recorder alone, with a transcript to read, and only when this system lets Vy work (or when surfacing a just-failed metered run): otherwise no button and no word about it.
  if (!eligible) return null;
  if (!statusEnabled && !hasSurfacedFailure) return null;

  const handleSuggest = () => {
    if (!mountedRef.current || !eligibleRef.current || !statusEnabledRef.current || suggestLockRef.current !== null || renameLockRef.current !== null) return;
    const epoch = suggestEpochRef.current + 1;
    suggestEpochRef.current = epoch;
    suggestLockRef.current = epoch;
    setActiveSuggestEpoch(epoch);
    suggest.mutate({ targetMeetingId: meetingId, epoch });
  };

  const handlePick = (title: string, index: number) => {
    if (!mountedRef.current || !eligibleRef.current || suggestLockRef.current !== null || renameLockRef.current !== null) return;
    const epoch = renameEpochRef.current + 1;
    renameEpochRef.current = epoch;
    renameLockRef.current = epoch;
    setActiveRenameEpoch(epoch);
    rename.mutate({ targetMeetingId: meetingId, title, index, epoch });
  };

  const handleDismiss = () => {
    if (busy || suggestLockRef.current !== null || renameLockRef.current !== null) return;
    setDismissed(true);
    setRenameError(null);
    setCopiedIndex(null);
    copyResetRef.current();
  };

  const handleCopy = (title: string, index: number) => {
    if (suggestLockRef.current !== null || renameLockRef.current !== null) return;
    const clean = formatTitleCandidateForCopy(title);
    if (clean === '') {
      setCopiedIndex(null);
      copyResetRef.current();
      return;
    }
    copyResetRef.current();
    setCopiedIndex(index);
    copy.run(clean);
  };

  if (!statusEnabled) {
    return (
      <div className="mb-4 space-y-2" data-testid="title-suggest">
        {failedAnswer && (
          <TitleResult
            answer={failedAnswer}
            picking={null}
            onPick={() => undefined}
            onDismiss={handleDismiss}
          />
        )}
        {hasSurfacedSuggestError && <ErrorText>{errorMessage(suggestError)}</ErrorText>}
      </div>
    );
  }

  const suggestedTitlesCount = answer?.state === 'suggested' ? answer.titles.length : 0;
  const isEmptyAnswer = answer?.state === 'none' || (answer?.state === 'suggested' && answer.titles.length === 0);

  return (
    <div
      className="mb-4 space-y-2"
      data-testid="title-suggest"
      onKeyDown={(e) => {
        if (answer && !busy && e.key === 'Escape' && !isImeComposing(e)) {
          e.preventDefault();
          handleDismiss();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={runRef}
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={suggestPending}
          disabled={busy}
          onClick={handleSuggest}
          data-testid="title-suggest-run"
        >
          {t('button')}
        </Button>
        <span className="text-xs text-foreground">{t('note')}</span>
      </div>
      {/* One live region that is always in the page, so the changes are announced. */}
      <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
        {suggestPending && <p className="text-xs">{t('running')}</p>}
        {renamed && !answer && <p className="text-xs" data-testid="title-renamed">{t('renamed')}</p>}
        {copy.state === 'copied' && <p className="text-xs" data-testid="title-copy-status">{tw('copiedStatus')}</p>}
        {copy.state === 'failed' && <p className="text-xs" data-testid="title-copy-status">{tw('copyFailed')}</p>}
        {/* What the answer is, said once when it arrives; the list below it is not read out, the member moves to it (WCAG 4.1.3). */}
        {suggestedTitlesCount > 0 && <p className="sr-only">{t('found', { count: suggestedTitlesCount })}</p>}
        {isEmptyAnswer && <p className="sr-only">{t('none')}</p>}
      </div>
      {answer && (
        <TitleResult
          answer={answer}
          picking={renamePending ? (rename.variables?.index ?? null) : null}
          onPick={handlePick}
          onDismiss={handleDismiss}
          onCopy={handleCopy}
          copiedIndex={copy.state === 'copied' ? copiedIndex : null}
        />
      )}
      {hasSurfacedSuggestError && <ErrorText>{errorMessage(suggestError)}</ErrorText>}
      {renameError !== null && renameError !== undefined && <ErrorText>{errorMessage(renameError)}</ErrorText>}
    </div>
  );
}

// What the one answer shows: the candidates as plain text with a pick each and a way to pick none, or "no suggestion", or the fixed words of a failure. Nothing here writes: a pick calls `onPick`.
export function TitleResult({
  answer,
  picking,
  onPick,
  onDismiss,
  onCopy,
  copiedIndex = null,
}: {
  answer: TitleAnswer;
  picking: number | null;
  onPick: (title: string, index: number) => void;
  onDismiss: () => void;
  onCopy?: ((title: string, index: number) => void) | undefined;
  copiedIndex?: number | null | undefined;
}) {
  const t = useTranslations('meetings.titleSuggest');
  const tw = useTranslations('meetings.titleSuggest.workbench');
  const idPrefix = useId();
  if (answer.state === 'none' || (answer.state === 'suggested' && answer.titles.length === 0)) {
    return (
      <p className="text-sm text-foreground" data-testid="title-none">
        {t('none')}
      </p>
    );
  }
  if (answer.state === 'failed') {
    return (
      <div data-testid="title-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${titleRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }
  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-card p-3"
      data-testid="title-candidates"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !isImeComposing(e) && picking === null) {
          e.preventDefault();
          onDismiss();
        }
      }}
    >
      <p className="text-sm font-semibold text-foreground">{t('pickTitle')}</p>
      <ul className="space-y-2">
        {answer.titles.map((title, index) => {
          const candidateId = `${idPrefix}-title-candidate-${index}`;
          return (
            <li key={`${index}-${title}`} className="flex flex-wrap items-center gap-2" data-testid="title-candidate">
              {/* Plain text: a candidate is the model's words, never markup. */}
              <span id={candidateId} className="text-sm text-foreground">{title}</span>
              {/* The same words on every row: the candidate is each button's description, so a screen reader says which title it takes (WCAG 2.4.6). */}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="max-md:min-h-11"
                aria-describedby={candidateId}
                loading={picking === index}
                disabled={picking !== null}
                onClick={() => onPick(title, index)}
                data-testid="title-pick"
              >
                {t('use')}
              </Button>
              {onCopy && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-md:min-h-11"
                  aria-label={tw('copyAria', { title })}
                  disabled={picking !== null}
                  onClick={() => onCopy(title, index)}
                  data-testid="title-copy"
                >
                  {copiedIndex === index ? tw('copied') : tw('copy')}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {answer.dropped > 0 && <p className="text-xs text-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" disabled={picking !== null} onClick={onDismiss} data-testid="title-dismiss">
        {t('dismiss')}
      </Button>
    </div>
  );
}
