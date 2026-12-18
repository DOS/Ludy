// SPDX-License-Identifier: AGPL-3.0-only
// "Hẹn thanh toán" (#6098): shows the recorder a single verified payment-promise date found in published
// decisions or action items when a linked customer has overdue invoices. Step 1 handles explicit dates deterministically
// (AI-off compatible); when no explicit date is found and Vy is enabled, the recorder may click the AiActionButton
// trigger for Vy (`meetings.pay_promise`) to check relative expressions such as "thứ Sáu tuần sau". Nothing changes until
// the recorder explicitly clicks to call `finance.customer_collection.set` with `pausedUntil` only (preserving termsDays).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { AiActionButton } from './ai-action-button.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  copyHandoffText,
  describePayPromisePauseEffect,
  formatPayPromisePlainText,
} from '../lib/meeting-handoffs-workbench.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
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
  useModulesVersion();
  const t = useTranslations('meetings.payPromise');
  const on = installed();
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
  const vy = useMutation({
    mutationFn: (targetMeetingId: string) => orpc.meetings.payPromise.vy.call({ meetingId: targetMeetingId }),
  });
  const prevMeetingIdRef = useRef(meetingId);
  const resetVyRef = useRef(vy.reset);
  resetVyRef.current = vy.reset;

  useEffect(() => {
    if (prevMeetingIdRef.current === meetingId) return;
    prevMeetingIdRef.current = meetingId;
    resetVyRef.current();
  }, [meetingId]);

  if (!on || !data || data.parties.length === 0) return null;

  if (data.proposal !== null) {
    return <PayPromiseCard key={meetingId} meetingId={meetingId} parties={data.parties} proposal={data.proposal} />;
  }

  if (!status.data?.enabled) return null;

  const vyScoped = vy.variables === meetingId;
  const vyPending = vyScoped && vy.isPending;
  const vyError = vyScoped ? vy.error : null;
  const vyAnswer = vyScoped ? vy.data : undefined;
  if (vyAnswer?.state === 'found' && vyAnswer.proposal !== null && !vyPending) {
    const resolvedParties = data.parties.length > 0 ? data.parties : vyAnswer.parties;
    return <PayPromiseCard key={meetingId} meetingId={meetingId} parties={resolvedParties} proposal={vyAnswer.proposal} />;
  }

  return (
    <section className="space-y-2 rounded-lg border border-border p-3" data-testid="meeting-pay-promise-vy-card">
      <div className="space-y-1">
        <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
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
        onClick={() => vy.mutate(meetingId)}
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
      {vyError && <ErrorText>{errorMessage(vyError)}</ErrorText>}
      {vyAnswer?.state === 'failed' && !vyPending && (
        <ErrorText data-testid="meeting-pay-promise-vy-failed">
          {`${t('vyFailed')} ${t(`codes.${payPromiseRunCodeOf(vyAnswer.errorCode)}`)}`}
        </ErrorText>
      )}
    </section>
  );
}

function PayPromiseCard({
  meetingId,
  parties,
  proposal,
}: {
  meetingId: string;
  parties: ReadonlyArray<{ partyId: string; name: string; pausedUntil: string | null }>;
  proposal: { promisedOn: string; citedLine: string };
}) {
  const t = useTranslations('meetings.payPromise');
  const partyFieldId = useId();
  const [pickedPartyId, setPickedPartyId] = useState<string>('');
  const [savedNotice, setSavedNotice] = useState<{ partyName: string; date: string; alreadyLonger: boolean } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const copy = useCopyFeedback(copyHandoffText);

  const party = parties.length === 1 ? parties[0] : parties.find((p) => p.partyId === pickedPartyId);
  const promisedLabel = dayText(proposal.promisedOn);
  const pauseEffect = describePayPromisePauseEffect(party, proposal.promisedOn);
  const alreadyPaused = pauseEffect.kind === 'already_covered';

  const pauseMutation = useMutation(
    orpc.paymentReminders.customer.set.mutationOptions({
      onSuccess: (res, vars) => {
        if (mountedRef.current) {
          const matched = parties.find((p) => p.partyId === vars.partyId);
          if (matched) {
            setSavedNotice(resolvePayPromiseNotice(matched.name, vars.pausedUntil, res.pausedUntil));
          }
        }
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.payPromise.check.key({ input: { meetingId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.customer.get.key({ input: { partyId: vars.partyId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.customer.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.paymentReminders.draft.key() });
      },
    }),
  );

  const canApply = party !== undefined && !alreadyPaused && !pauseMutation.isPending;

  const apply = () => {
    if (!canApply || !party) return;
    setSavedNotice(null);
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
    copy.run(plainText);
  };

  const previewText =
    pauseEffect.kind === 'new_pause' && party
      ? t('previewNew', { name: party.name, date: promisedLabel })
      : pauseEffect.kind === 'extends_pause' && party && pauseEffect.currentPausedUntil
        ? t('previewExtend', { name: party.name, current: dayText(pauseEffect.currentPausedUntil), date: promisedLabel })
        : pauseEffect.kind === 'already_covered' && pauseEffect.currentPausedUntil
          ? t('previewCovered', { date: dayText(pauseEffect.currentPausedUntil) })
          : t('previewPickCustomer');

  return (
    <section className="space-y-3 rounded-lg border border-border p-3" data-testid="meeting-pay-promise">
      <div className="space-y-1">
        <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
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
            value={pickedPartyId}
            onChange={(e) => {
              setPickedPartyId(e.target.value);
              setSavedNotice(null);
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
        <p className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground" data-testid="meeting-pay-promise-preview" data-pause-effect={pauseEffect.kind}>
          {previewText}
        </p>
      )}
      {!savedNotice && alreadyPaused && party?.pausedUntil && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="meeting-pay-promise-already-paused">
          {t('alreadyPaused', { name: party.name, date: dayText(party.pausedUntil) })}
        </p>
      )}
      {savedNotice && (
        <p
          className={savedNotice.alreadyLonger ? 'text-xs text-muted-foreground' : 'text-xs text-foreground'}
          role="status"
          data-testid={savedNotice.alreadyLonger ? 'meeting-pay-promise-already-paused' : 'meeting-pay-promise-saved'}
        >
          {t(savedNotice.alreadyLonger ? 'alreadyPaused' : 'saved', { name: savedNotice.partyName, date: savedNotice.date })}
        </p>
      )}
      {pauseMutation.isError && <ErrorText>{errorMessage(pauseMutation.error)}</ErrorText>}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="min-h-11 sm:min-h-9"
          disabled={!canApply}
          loading={pauseMutation.isPending}
          onClick={apply}
          data-testid="meeting-pay-promise-apply"
        >
          {t('apply', { date: promisedLabel })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          onClick={copyMemo}
          data-testid="meeting-pay-promise-copy"
        >
          {t('copy')}
        </Button>
      </div>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="meeting-pay-promise-copy-status">
        {copy.state === 'copied' ? t('copied') : copy.state === 'failed' ? t('copyFailed') : ''}
      </p>
    </section>
  );
}
