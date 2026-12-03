// SPDX-License-Identifier: AGPL-3.0-only
// "Hẹn thanh toán" (#6098 step 1): shows the recorder a single verified payment-promise date found in published
// decisions or action items when a linked customer has overdue invoices. Nothing changes until the recorder clicks,
// which calls the existing Finance command `finance.customer_collection.set` with `pausedUntil` only (preserving termsDays).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';

const READ_ONCE = { staleTime: 2 * 60_000, refetchOnWindowFocus: false } as const;

const installed = (): boolean => {
  try {
    const modules = installedModules();
    return modules.includes('meetings') && modules.includes('finance');
  } catch {
    return false;
  }
};

const dayText = (day: string): string => day.split('-').reverse().join('/');

export function MeetingPayPromise({ meetingId }: { meetingId: string }) {
  useModulesVersion();
  const on = installed();
  const check = useQuery({
    ...orpc.meetings.payPromise.check.queryOptions({ input: { meetingId } }),
    enabled: on,
    ...READ_ONCE,
    retry: false,
  });
  const data = check.data;
  if (!on || !data || data.proposal === null || data.parties.length === 0) return null;
  return <PayPromiseCard meetingId={meetingId} parties={data.parties} proposal={data.proposal} />;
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
  const [pickedPartyId, setPickedPartyId] = useState<string>('');
  const [savedNotice, setSavedNotice] = useState<{ partyName: string; date: string } | null>(null);

  const party = parties.length === 1 ? parties[0] : parties.find((p) => p.partyId === pickedPartyId);
  const promisedLabel = dayText(proposal.promisedOn);
  const alreadyPaused = party !== undefined && party.pausedUntil !== null && party.pausedUntil >= proposal.promisedOn;

  const pauseMutation = useMutation(
    orpc.paymentReminders.customer.set.mutationOptions({
      onSuccess: (_res, vars) => {
        const matched = parties.find((p) => p.partyId === vars.partyId);
        if (matched && vars.pausedUntil) {
          setSavedNotice({ partyName: matched.name, date: dayText(vars.pausedUntil) });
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
    pauseMutation.mutate({ partyId: party.partyId, pausedUntil: proposal.promisedOn });
  };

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
          <label htmlFor="pay-promise-party" className="text-xs font-medium text-muted-foreground">
            {t('customerLabel')}
          </label>
          <NativeSelect
            id="pay-promise-party"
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
            {parties.map((p) => (
              <NativeSelectOption key={p.partyId} value={p.partyId}>
                {p.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      {!savedNotice && alreadyPaused && party?.pausedUntil && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="meeting-pay-promise-already-paused">
          {t('alreadyPaused', { name: party.name, date: dayText(party.pausedUntil) })}
        </p>
      )}
      {savedNotice && (
        <p className="text-xs text-foreground" role="status" data-testid="meeting-pay-promise-saved">
          {t('saved', { name: savedNotice.partyName, date: savedNotice.date })}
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
      </div>
    </section>
  );
}
