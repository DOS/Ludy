// SPDX-License-Identifier: AGPL-3.0-only
// The org's switch for Dy's brief before a customer booking (#6512), for owners and admins: off until someone turns it on, and off again at any time. When on, Dy prepares each confirmed booking with a
// known contact in the 18 hours before it starts (read only; nothing is sent to the customer; the model call counts against the AI budget). What was prepared stays on its booking after it is turned off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Switch } from '@ludy/ui/components/switch';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

const settingKey = () => orpc.crm.bookings.prepSettings.queryKey({ input: {} });

export function BookingPrepSetting() {
  const t = useTranslations('bookings.prepSetting');
  const labelId = useId();
  const hintId = useId();
  const current = useQuery(orpc.crm.bookings.prepSettings.queryOptions({ input: {} }));
  const set = useMutation(
    orpc.crm.bookings.setPrepSettings.mutationOptions({
      onSuccess: (data) => {
        queryClient.setQueryData(settingKey(), data);
        // The booking screen asks again: it shows the card only while the answer is not off.
        void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.prep.key() });
      },
    }),
  );
  return (
    <div className="space-y-2 border-t border-border pt-4" data-testid="booking-prep-setting">
      <div className="flex items-center justify-between gap-3">
        <p id={labelId} className="text-sm font-semibold text-foreground">
          {t('title')}
        </p>
        <Switch
          checked={current.data?.enabled === true}
          disabled={current.isPending || set.isPending}
          aria-labelledby={labelId}
          aria-describedby={hintId}
          onCheckedChange={(checked) => set.mutate({ enabled: checked })}
        />
      </div>
      <p id={hintId} className="text-xs text-muted-foreground">
        {t('hint')}
      </p>
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </div>
  );
}
