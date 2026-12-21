// SPDX-License-Identifier: AGPL-3.0-only
// Org-admin configurable quiet-customer reminder threshold (7..90 days, default 60 with zero setup; #9751).
// Immediately drives Quiet Customers list, engage.customer_quiet wake, and pre-meeting brief quiet-customer risk alerts.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { QUIET_CUSTOMER_DAYS_MAX, QUIET_CUSTOMER_DAYS_MIN } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ErrorText, Field } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

const settingKey = () => orpc.crm.quietCustomerSetting.get.queryKey({ input: {} });

export function QuietCustomerSetting() {
  const t = useTranslations('deals.quietCustomerSetting');
  const current = useQuery(orpc.crm.quietCustomerSetting.get.queryOptions({ input: {} }));
  const [days, setDays] = useState('');
  const [saved, setSaved] = useState(false);
  const quietCustomerDays = current.data?.quietCustomerDays;
  useEffect(() => {
    if (quietCustomerDays !== undefined) setDays(String(quietCustomerDays));
  }, [quietCustomerDays]);

  const set = useMutation(
    orpc.crm.quietCustomerSetting.set.mutationOptions({
      onSuccess: (data) => {
        queryClient.setQueryData(settingKey(), data);
        void queryClient.invalidateQueries({ queryKey: orpc.crm.nextSteps.quietCustomers.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.preMeetingBriefs.list.key() });
        setSaved(true);
      },
    }),
  );

  const value = /^\d{1,2}$/.test(days.trim()) ? Number(days.trim()) : null;
  const valid = value !== null && value >= QUIET_CUSTOMER_DAYS_MIN && value <= QUIET_CUSTOMER_DAYS_MAX;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid || value === null) return;
    setSaved(false);
    set.mutate({ quietCustomerDays: value });
  };

  return (
    <form onSubmit={submit} className="space-y-2 border-t border-border pt-4" data-testid="quiet-customer-setting">
      <p className="text-sm font-semibold text-foreground">{t('title')}</p>
      <p className="text-xs text-muted-foreground">
        {t('hint', { min: String(QUIET_CUSTOMER_DAYS_MIN), max: String(QUIET_CUSTOMER_DAYS_MAX) })}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t('days')} className="w-32">
          {(c) => (
            <Input
              {...c}
              inputMode="numeric"
              maxLength={2}
              value={days}
              className="max-md:min-h-11"
              onChange={(e) => {
                setDays(e.target.value);
                setSaved(false);
              }}
            />
          )}
        </Field>
        <Button
          type="submit"
          size="sm"
          disabled={!valid || current.isPending}
          loading={set.isPending}
          className="max-md:min-h-11 max-md:min-w-11"
        >
          {t('save')}
        </Button>
        {saved && (
          <span role="status" aria-live="polite" className="text-sm text-muted-foreground">
            {t('saved')}
          </span>
        )}
      </div>
      {days.trim() !== '' && !valid && (
        <ErrorText>{t('invalid', { min: String(QUIET_CUSTOMER_DAYS_MIN), max: String(QUIET_CUSTOMER_DAYS_MAX) })}</ErrorText>
      )}
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </form>
  );
}
