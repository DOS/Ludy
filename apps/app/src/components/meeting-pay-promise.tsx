// SPDX-License-Identifier: AGPL-3.0-only
// "Hẹn thanh toán" (#6098): shows the recorder a single verified payment-promise date found in published
// decisions or action items when a linked customer has overdue invoices. Step 1 handles explicit dates deterministically
// (AI-off compatible); when no explicit date is found and Vy is enabled, the recorder may click the AiActionButton
// trigger for Vy (`meetings.pay_promise`) to check relative expressions such as "thứ Sáu tuần sau". Nothing changes until
// the recorder explicitly clicks to call `finance.customer_collection.set` with `pausedUntil` only (preserving termsDays).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { PayPromiseVyAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { AiActionButton } from './ai-action-button.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  copyHandoffText,
  describePayPromisePauseEffect,
  formatPayPromisePlainText,
} from '../lib/meeting-handoffs-workbench.ts';
import { installedModules, subscribeOrgModules, useModulesVersion } from '../lib/org-modules.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

const READ_ONCE = { staleTime: 2 * 60_000, refetchOnWindowFocus: false } as const;

const RUN_CODES = [
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'PAY_PROMISE_TIMEOUT',
  'PAY_PROMISE_FAILED',
  'PAY_PROMISE_TOO_LONG',
  'PAY_PROMISE_BUSY',
  'PAY_PROMISE_UNPARSABLE',
] as const;

const TERMINAL_AI_ERROR_CODES = new Set<string>(['AI_BUDGET_EXHAUSTED', 'AI_STOPPED']);

const errorCodeOf = (error: unknown): string | null =>
  typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : null;

interface VyMutationVars {
  targetMeetingId: string;
  scopeKey: string;
  epoch: number;
  reqSeq: number;
  startedOrg: string | null;
}

interface VyOutcome {
  scopeKey: string;
  epoch: number;
  reqSeq: number;
  answer: PayPromiseVyAnswer | null;
  error: unknown;
}

interface PauseMutationContext {
  targetMeetingId: string;
  epoch: number;
  reqSeq: number;
  startedOrg: string | null;
  partyId: string;
  partyName: string;
  proposalKey: string;
}

export const payPromiseRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

export const payPromiseNoneKey = (dropped: number): 'vyNone' | 'vyUnchecked' => (dropped > 0 ? 'vyUnchecked' : 'vyNone');

const dayText = (day: string): string => day.split('-').reverse().join('/');

export const buildPayPromisePauseInput = (partyId: string, promisedOn: string) => ({
  partyId,
  pausedUntil: promisedOn,
  keepLongerPausedUntil: true,
});

export const resolvePayPromiseNotice = (
  partyName: string,
  requestedPausedUntil: string | null | undefined,
  savedPausedUntil: string | null,
): { partyName: string; date: string; alreadyLonger: boolean } | null => {
  const effectivePausedUntil = savedPausedUntil ?? requestedPausedUntil;
  if (!effectivePausedUntil) return null;
  return {
    partyName,
    date: dayText(effectivePausedUntil),
    alreadyLonger: Boolean(requestedPausedUntil && savedPausedUntil && savedPausedUntil > requestedPausedUntil),
  };
};

const installed = (): boolean => {
  try {
    const modules = installedModules();
    return modules.includes('meetings') && modules.includes('finance');
  } catch {
    return false;
  }
};

export function MeetingPayPromise({ meetingId }: { meetingId: string }) {
  const modulesVersion = useModulesVersion();
  const queryClient = useQueryClient();
  const t = useTranslations('meetings.payPromise');
  const vyHeadingId = useId();
  const on = installed();
  const activeOrg = getCurrentOrg();
  const orgScope = activeOrg ?? '';
  const scopeKey = `${orgScope}\0${modulesVersion}\0${meetingId}`;

  const check = useQuery({
    ...orpc.meetings.payPromise.check.queryOptions({ input: { meetingId } }),
    enabled: on,
    ...READ_ONCE,
    retry: false,
  });
  const data = check.data;
  const needsVy = on && data !== undefined && data.proposal === null && data.parties.length > 0;
  const status = useQuery({
    ...orpc.meetings.payPromise.status.queryOptions({ input: { meetingId } }),
    enabled: needsVy,
    ...READ_ONCE,
    retry: false,
  });

  const scopeEpochRef = useRef(0);
  const prevScopeKeyRef = useRef(scopeKey);
  const vyInFlightRef = useRef(false);
  const vyReqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const [vyOutcome, setVyOutcome] = useState<VyOutcome | null>(null);
  const [vyPendingScope, setVyPendingScope] = useState<{ scopeKey: string; epoch: number; reqSeq: number } | null>(null);

  const vy = useMutation({
    mutationFn: ({ targetMeetingId }: VyMutationVars) => orpc.meetings.payPromise.vy.call({ meetingId: targetMeetingId }),
    onSuccess: (answer, vars) => {
      if (
        !mountedRef.current ||
        vars.epoch !== scopeEpochRef.current ||
        vars.reqSeq !== vyReqSeqRef.current ||
        vars.startedOrg !== getCurrentOrg()
      ) {
        return;
      }
      setVyOutcome({ scopeKey: vars.scopeKey, epoch: vars.epoch, reqSeq: vars.reqSeq, answer, error: null });
      if (answer.state === 'failed' && answer.errorCode !== null && TERMINAL_AI_ERROR_CODES.has(answer.errorCode)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.payPromise.status.key({ input: { meetingId: vars.targetMeetingId } }),
        });
      }
    },
    onError: (error, vars) => {
      if (
        !mountedRef.current ||
        vars.epoch !== scopeEpochRef.current ||
        vars.reqSeq !== vyReqSeqRef.current ||
        vars.startedOrg !== getCurrentOrg()
      ) {
        return;
      }
      setVyOutcome({ scopeKey: vars.scopeKey, epoch: vars.epoch, reqSeq: vars.reqSeq, answer: null, error });
      const code = errorCodeOf(error);
      if (code !== null && TERMINAL_AI_ERROR_CODES.has(code)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.payPromise.status.key({ input: { meetingId: vars.targetMeetingId } }),
        });
      }
    },
    onSettled: (_data, _error, vars) => {
      if (vars.epoch !== scopeEpochRef.current || vars.reqSeq !== vyReqSeqRef.current) return;
      vyInFlightRef.current = false;
      if (mountedRef.current) {
        setVyPendingScope((prev) => (prev && prev.epoch === vars.epoch && prev.reqSeq === vars.reqSeq ? null : prev));
      }
    },
  });

  const resetVyRef = useRef(vy.reset);
  useEffect(() => {
    resetVyRef.current = vy.reset;
  }, [vy.reset]);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = subscribeOrgModules(() => {
      scopeEpochRef.current += 1;
    });
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      vyInFlightRef.current = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    scopeEpochRef.current += 1;
    vyInFlightRef.current = false;
    setVyPendingScope(null);
    setVyOutcome(null);
    resetVyRef.current();
  }, [scopeKey]);

  if (!on || !data || data.parties.length === 0) return null;

  if (data.proposal !== null) {
    return (
      <PayPromiseCard
        key={scopeKey}
        meetingId={meetingId}
        orgScope={orgScope}
        modulesVersion={modulesVersion}
        parties={data.parties}
        proposal={data.proposal}
      />
    );
  }

  if (!status.data?.enabled) return null;

  const activeOutcome = vyOutcome && vyOutcome.scopeKey === scopeKey ? vyOutcome : null;
  const vyPending = vyPendingScope !== null && vyPendingScope.scopeKey === scopeKey;
  const vyError = activeOutcome ? activeOutcome.error : null;
  const vyAnswer = activeOutcome ? (activeOutcome.answer ?? undefined) : undefined;
  if (vyAnswer?.state === 'found' && vyAnswer.proposal !== null && !vyPending) {
    const resolvedParties = data.parties.length > 0 ? data.parties : vyAnswer.parties;
    return (
      <PayPromiseCard
        key={scopeKey}
        meetingId={meetingId}
        orgScope={orgScope}
        modulesVersion={modulesVersion}
        parties={resolvedParties}
        proposal={vyAnswer.proposal}
      />
    );
  }

  const askVy = () => {
    if (vyInFlightRef.current || vyPending) return;
    const startedOrg = getCurrentOrg();
    vyInFlightRef.current = true;
    const epoch = scopeEpochRef.current;
    const reqSeq = ++vyReqSeqRef.current;
    setVyPendingScope({ scopeKey, epoch, reqSeq });
    setVyOutcome((prev) => (prev && prev.scopeKey === scopeKey && prev.answer ? { ...prev, error: null } : null));
    vy.mutate({ targetMeetingId: meetingId, scopeKey, epoch, reqSeq, startedOrg });
  };

  return (
    <section
      aria-labelledby={vyHeadingId}
      className="space-y-2 rounded-lg border border-border p-3"
      data-testid="meeting-pay-promise-vy-card"
    >
      <div className="space-y-1">
        <h3 id={vyHeadingId} className="text-sm font-medium text-foreground">
          {t('title')}
        </h3>
        <p className="text-xs text-muted-foreground">{t('askVyDesc')}</p>
      </div>
      <AiActionButton
        aiModule="meetings"
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11 sm:min-h-9"
        loading={vyPending}
        disabled={vyPending}
        onClick={askVy}
        data-testid="meeting-pay-promise-vy"
      >
        {vyAnswer ? t('askVyRetry') : t('askVy')}
      </AiActionButton>
      <div role="status" aria-live="polite" className="space-y-1 empty:hidden">
        {vyPending && <p className="text-xs text-muted-foreground">{t('vyRunning')}</p>}
        {vyAnswer?.state === 'none' && !vyPending && (
          <p className="text-xs text-muted-foreground" data-testid="meeting-pay-promise-vy-none">
            {t(payPromiseNoneKey(vyAnswer.dropped))}
          </p>
        )}
      </div>
      {vyError !== null ? <ErrorText>{errorMessage(vyError)}</ErrorText> : null}
      {vyAnswer?.state === 'failed' && !vyPending && (
        <div data-testid="meeting-pay-promise-vy-failed">
          <ErrorText>
            {`${t('vyFailed')} ${t(`codes.${payPromiseRunCodeOf(vyAnswer.errorCode)}`)}`}
          </ErrorText>
        </div>
      )}
    </section>
  );
}

function PayPromiseCard({
  meetingId,
  orgScope,
  modulesVersion,
  parties,
  proposal,
}: {
  meetingId: string;
  orgScope: string;
  modulesVersion: number;
  parties: ReadonlyArray<{ partyId: string; name: string; pausedUntil: string | null }>;
  proposal: { promisedOn: string; citedLine: string };
}) {
  const queryClient = useQueryClient();
  const t = useTranslations('meetings.payPromise');
  const cardHeadingId = useId();
  const partyFieldId = useId();
  const previewId = useId();
  const alreadyPausedId = useId();
  const statusNoticeId = useId();
  const pauseErrorId = useId();

  const cardScopeKey = `${orgScope}\0${modulesVersion}\0${meetingId}`;
  const proposalKey = `${proposal.promisedOn}\0${proposal.citedLine}`;
  const [pickedPartyId, setPickedPartyId] = useState<string>('');
  const [savedNotice, setSavedNotice] = useState<{ partyName: string; date: string; alreadyLonger: boolean } | null>(null);
  const [pauseError, setPauseError] = useState<unknown>(null);
  const [pausePending, setPausePending] = useState(false);

  const effectivePickedPartyId =
    parties.length > 1 && pickedPartyId !== '' && parties.some((p) => p.partyId === pickedPartyId)
      ? pickedPartyId
      : '';
  const party = parties.length === 1 ? parties[0] : parties.find((p) => p.partyId === effectivePickedPartyId);
  const activePartyId = party?.partyId ?? null;
  const promisedLabel = dayText(proposal.promisedOn);
  const pauseEffect = describePayPromisePauseEffect(party, proposal.promisedOn);
  const alreadyPaused = pauseEffect.kind === 'already_covered';

  const mountedRef = useRef(true);
  const cardEpochRef = useRef(0);
  const pauseInFlightRef = useRef(false);
  const pauseReqSeqRef = useRef(0);
  const pendingPauseMetaRef = useRef<PauseMutationContext | null>(null);
  const activePartyIdRef = useRef<string | null>(activePartyId);
  const prevActivePartyIdRef = useRef<string | null>(activePartyId);
  const prevScopeKeyRef = useRef(cardScopeKey);
  const prevProposalKeyRef = useRef(proposalKey);
  const partiesRef = useRef(parties);

  const { state: copyState, run: runCopy, reset: resetCopy } = useCopyFeedback(copyHandoffText);

  const pauseMutation = useMutation(
    orpc.paymentReminders.customer.set.mutationOptions({
      onMutate: (vars): PauseMutationContext => {
        const meta = pendingPauseMetaRef.current;
        pendingPauseMetaRef.current = null;
        if (meta && meta.partyId === vars.partyId) {
          return meta;
        }
        const matched = partiesRef.current.find((p) => p.partyId === vars.partyId);
        return {
          targetMeetingId: meetingId,
          epoch: cardEpochRef.current,
          reqSeq: ++pauseReqSeqRef.current,
          startedOrg: getCurrentOrg(),
          partyId: vars.partyId,
          partyName: matched?.name ?? '',
          proposalKey: prevProposalKeyRef.current,
        };
      },
      onSuccess: (res, vars, context) => {
        if (!context) return;
        if (
          !mountedRef.current ||
          context.startedOrg !== getCurrentOrg() ||
          context.epoch !== cardEpochRef.current ||
          context.reqSeq !== pauseReqSeqRef.current
        ) {
          return;
        }
        if (
          activePartyIdRef.current === vars.partyId &&
          prevProposalKeyRef.current === context.proposalKey &&
          context.partyName !== ''
        ) {
          setSavedNotice(resolvePayPromiseNotice(context.partyName, vars.pausedUntil, res.pausedUntil));
        }
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.payPromise.check.key({ input: { meetingId: context.targetMeetingId } }),
        });
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.customer.get.key({ input: { partyId: vars.partyId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.customer.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.draft.key() });
      },
      onError: (err, vars, context) => {
        if (!context) return;
        if (
          !mountedRef.current ||
          context.startedOrg !== getCurrentOrg() ||
          context.epoch !== cardEpochRef.current ||
          context.reqSeq !== pauseReqSeqRef.current
        ) {
          return;
        }
        if (activePartyIdRef.current === vars.partyId && prevProposalKeyRef.current === context.proposalKey) {
          setPauseError(err);
        }
      },
      onSettled: (_res, _err, _vars, context) => {
        if (!context || (context.epoch === cardEpochRef.current && context.reqSeq === pauseReqSeqRef.current)) {
          pauseInFlightRef.current = false;
          if (mountedRef.current) {
            setPausePending(false);
          }
        }
      },
    }),
  );

  const resetPauseMutationRef = useRef(pauseMutation.reset);
  useEffect(() => {
    resetPauseMutationRef.current = pauseMutation.reset;
  }, [pauseMutation.reset]);

  useEffect(() => {
    partiesRef.current = parties;
  }, [parties]);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = subscribeOrgModules(() => {
      cardEpochRef.current += 1;
    });
    return () => {
      mountedRef.current = false;
      cardEpochRef.current += 1;
      pauseInFlightRef.current = false;
      pendingPauseMetaRef.current = null;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (prevScopeKeyRef.current === cardScopeKey) return;
    prevScopeKeyRef.current = cardScopeKey;
    cardEpochRef.current += 1;
    pauseInFlightRef.current = false;
    pendingPauseMetaRef.current = null;
    setPausePending(false);
    setPickedPartyId('');
    setSavedNotice(null);
    setPauseError(null);
    resetCopy();
    resetPauseMutationRef.current();
  }, [cardScopeKey, resetCopy]);

  useEffect(() => {
    if (pickedPartyId !== '' && !parties.some((p) => p.partyId === pickedPartyId)) {
      setPickedPartyId('');
    }
  }, [parties, pickedPartyId]);

  useEffect(() => {
    activePartyIdRef.current = activePartyId;
    if (prevActivePartyIdRef.current === activePartyId) return;
    prevActivePartyIdRef.current = activePartyId;
    setSavedNotice(null);
    setPauseError(null);
    resetCopy();
    if (!pauseInFlightRef.current) {
      resetPauseMutationRef.current();
    }
  }, [activePartyId, resetCopy]);

  useEffect(() => {
    if (prevProposalKeyRef.current === proposalKey) return;
    prevProposalKeyRef.current = proposalKey;
    setSavedNotice(null);
    setPauseError(null);
    resetCopy();
    if (!pauseInFlightRef.current) {
      resetPauseMutationRef.current();
    }
  }, [proposalKey, resetCopy]);

  const isPausePending = pausePending || pauseMutation.isPending;
  const canApply = party !== undefined && !alreadyPaused && !isPausePending;

  const apply = () => {
    if (!canApply || !party || pauseInFlightRef.current) return;
    pauseInFlightRef.current = true;
    const epoch = cardEpochRef.current;
    const reqSeq = ++pauseReqSeqRef.current;
    pendingPauseMetaRef.current = {
      targetMeetingId: meetingId,
      epoch,
      reqSeq,
      startedOrg: getCurrentOrg(),
      partyId: party.partyId,
      partyName: party.name,
      proposalKey,
    };
    setPausePending(true);
    setSavedNotice(null);
    setPauseError(null);
    pauseMutation.mutate(buildPayPromisePauseInput(party.partyId, proposal.promisedOn));
  };

  const copyMemo = () => {
    const plainText = formatPayPromisePlainText({
      customerName: party?.name ?? null,
      promisedOn: proposal.promisedOn,
      citedLine: proposal.citedLine,
      labels: {
        heading: t('title'),
        customer: t('copyCustomer'),
        promisedDate: t('copyPromisedDate'),
        cited: t('citedLabel'),
      },
    });
    runCopy(plainText);
  };

  const previewText =
    pauseEffect.kind === 'new_pause' && party
      ? t('previewNew', { name: party.name, date: promisedLabel })
      : pauseEffect.kind === 'extends_pause' && party && pauseEffect.currentPausedUntil
        ? t('previewExtend', { name: party.name, current: dayText(pauseEffect.currentPausedUntil), date: promisedLabel })
        : pauseEffect.kind === 'already_covered' && pauseEffect.currentPausedUntil
          ? t('previewCovered', { date: dayText(pauseEffect.currentPausedUntil) })
          : t('previewPickCustomer');

  const selectDescribedBy =
    [
      !savedNotice ? previewId : statusNoticeId,
      !savedNotice && alreadyPaused && party?.pausedUntil ? alreadyPausedId : null,
      pauseError !== null ? pauseErrorId : null,
    ]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <section
      aria-labelledby={cardHeadingId}
      className="space-y-3 rounded-lg border border-border p-3"
      data-testid="meeting-pay-promise"
    >
      <div className="space-y-1">
        <h3 id={cardHeadingId} className="text-sm font-medium text-foreground">
          {t('title')}
        </h3>
        <p className="text-xs text-muted-foreground">{t('desc')}</p>
      </div>
      <div className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground">{t('citedLabel')}</p>
        <blockquote className="rounded border-l-2 border-border bg-muted/40 px-3 py-2 text-sm text-foreground break-words" data-testid="meeting-pay-promise-cited">
          {proposal.citedLine}
        </blockquote>
      </div>
      {parties.length === 1 && party ? (
        <p className="text-xs text-muted-foreground">
          {t('customerSingle', { name: party.name })}
        </p>
      ) : (
        <div className="space-y-1">
          <label htmlFor={partyFieldId} className="text-xs font-medium text-muted-foreground">
            {t('customerLabel')}
          </label>
          <NativeSelect
            id={partyFieldId}
            className="w-full max-md:min-h-11"
            value={effectivePickedPartyId}
            disabled={isPausePending}
            aria-describedby={selectDescribedBy}
            onChange={(e) => {
              if (pauseInFlightRef.current || isPausePending) return;
              const nextPartyId = e.target.value;
              activePartyIdRef.current = nextPartyId || null;
              setPickedPartyId(nextPartyId);
              setSavedNotice(null);
              setPauseError(null);
              resetCopy();
              pauseMutation.reset();
            }}
            data-testid="meeting-pay-promise-party"
          >
            <NativeSelectOption value="" disabled>
              {t('pickCustomer')}
            </NativeSelectOption>
            {parties.map((p) => {
              const optionLabel =
                p.pausedUntil !== null && p.pausedUntil >= proposal.promisedOn
                  ? `${p.name} (${t('optionAlreadyPaused', { date: dayText(p.pausedUntil) })})`
                  : p.pausedUntil !== null
                    ? `${p.name} (${t('optionPausedUntil', { date: dayText(p.pausedUntil) })})`
                    : p.name;
              return (
                <NativeSelectOption key={p.partyId} value={p.partyId}>
                  {optionLabel}
                </NativeSelectOption>
              );
            })}
          </NativeSelect>
        </div>
      )}
      {!savedNotice && (
        <p
          id={previewId}
          className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
          data-testid="meeting-pay-promise-preview"
          data-pause-effect={pauseEffect.kind}
        >
          {previewText}
        </p>
      )}
      <div role="status" aria-live="polite" className="space-y-1 empty:hidden">
        {!savedNotice && alreadyPaused && party?.pausedUntil && (
          <p id={alreadyPausedId} className="text-xs text-muted-foreground" data-testid="meeting-pay-promise-already-paused">
            {t('alreadyPaused', { name: party.name, date: dayText(party.pausedUntil) })}
          </p>
        )}
        {savedNotice && (
          <p
            id={statusNoticeId}
            className={savedNotice.alreadyLonger ? 'text-xs text-muted-foreground' : 'text-xs text-foreground'}
            data-testid={savedNotice.alreadyLonger ? 'meeting-pay-promise-already-paused' : 'meeting-pay-promise-saved'}
          >
            {t(savedNotice.alreadyLonger ? 'alreadyPaused' : 'saved', { name: savedNotice.partyName, date: savedNotice.date })}
          </p>
        )}
      </div>
      {pauseError !== null ? <ErrorText id={pauseErrorId}>{errorMessage(pauseError)}</ErrorText> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="min-h-11 sm:min-h-9"
          disabled={!canApply}
          loading={isPausePending}
          onClick={apply}
          data-testid="meeting-pay-promise-apply"
        >
          {t('apply', { date: promisedLabel })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 sm:min-h-9"
          onClick={copyMemo}
          data-testid="meeting-pay-promise-copy"
        >
          {t('copy')}
        </Button>
      </div>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="meeting-pay-promise-copy-status">
        {copyState === 'copied' ? t('copied') : copyState === 'failed' ? t('copyFailed') : ''}
      </p>
    </section>
  );
}
