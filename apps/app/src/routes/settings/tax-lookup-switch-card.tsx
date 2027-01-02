// SPDX-License-Identifier: AGPL-3.0-only
// The company's tax code lookup switch (#7280, TC1 #4988): off by default; an owner or admin turns it on here, and the text says that the tax codes looked up are sent to an outside service.
// Shown only where the deployment has the lookup and only to those who may change it; the server enforces both (R1 command, owners and admins).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Switch } from '@ludy/ui/components/switch';
import { isPartyTaxLookupDeployed } from '../../components/tax-lookup-card.tsx';
import { ErrorText, LoadError } from '../../components/ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';

export function TaxLookupSwitchCard({ canManage }: { canManage: boolean }) {
  const t = useTranslations('settings.taxLookupSwitch');
  const id = useId();
  const deployed = isPartyTaxLookupDeployed() && canManage;
  const current = useQuery({ ...orpc.parties.taxLookupSwitch.get.queryOptions({ input: {} }), enabled: deployed });
  const set = useMutation(
    orpc.parties.taxLookupSwitch.set.mutationOptions({
      onSuccess: async (saved) => {
        // The saved value is the answer; the read after it only confirms, so a failed refetch cannot bring back the old one.
        queryClient.setQueryData(orpc.parties.taxLookupSwitch.get.queryOptions({ input: {} }).queryKey, saved);
        await queryClient.invalidateQueries({ queryKey: orpc.parties.taxLookupSwitch.get.key() });
      },
    }),
  );
  if (!deployed) return null;
  // While a change is saving the switch shows the asked value; on a refusal the saved one comes back.
  const checked = set.isPending && set.variables ? set.variables.enabled : (current.data?.enabled ?? false);
  return (
    <Card className="block min-w-0 p-5" data-testid="tax-lookup-switch-card">
      <div className="flex items-start justify-between gap-3 text-sm">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="text-sm font-semibold text-foreground">
              <label htmlFor={id} className="cursor-pointer">{t('label')}</label>
            </h2>
            <InfoPopover label={t('infoLabel')} side="top" align="start">
              <p className="font-medium text-foreground">{t('title')}</p>
              <p className="mt-1">{t('disclosure')}</p>
            </InfoPopover>
          </div>
          <p className="mt-1 break-words text-xs text-subtle-foreground" id={`${id}-disclosure`}>
            {t('hint')}
          </p>
        </div>
        <Switch
          id={id}
          checked={checked}
          // Not disabled while saving, so keyboard focus stays on it; a second change waits for the first.
          disabled={current.data === undefined}
          aria-label={t('label')}
          aria-describedby={`${id}-disclosure`}
          aria-busy={set.isPending || undefined}
          onCheckedChange={(next) => {
            if (!set.isPending) set.mutate({ enabled: next });
          }}
          data-testid="tax-lookup-switch"
        />
      </div>
      {set.isSuccess && !set.isPending && (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          {t('saved')}
        </p>
      )}
      {current.error && current.data === undefined && <LoadError error={current.error} refetch={() => void current.refetch()} isFetching={current.isFetching} />}
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </Card>
  );
}
