// SPDX-License-Identifier: AGPL-3.0-only
// Contact / Company Price List card (#12509, Wave G5).
// Displays the customer's effective Price List (explicit Contact override -> Loyalty Tier -> Default)
// and lets owners/admins assign or clear the explicit party_profile.price_list_id (members/viewers read-only).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { ErrorText } from './ui.tsx';

export function PartyPriceListCard({
  partyId,
  initialPriceListId = null,
  canManage,
}: {
  partyId: string;
  initialPriceListId?: string | null;
  canManage: boolean;
}) {
  const t = useTranslations('contacts.priceList');
  const selectId = useId();
  const org = useQuery(orpc.org.get.queryOptions());
  const baseCurrency = org.data?.baseCurrency ?? 'VND';

  const resolvedQuery = useQuery({
    ...orpc.crm.priceLists.resolveForParty.queryOptions({
      input: { partyId, currency: baseCurrency },
    }),
    retry: false,
    staleTime: 30_000,
  });

  const listsQuery = useQuery({
    ...orpc.crm.priceLists.list.queryOptions({
      input: { status: 'active', limit: 100 },
    }),
    enabled: canManage,
    retry: false,
    staleTime: 60_000,
  });

  const setMutation = useMutation({
    mutationFn: (priceListId: string | null) =>
      client.crm.priceLists.setPartyPriceList({ partyId, priceListId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.priceLists.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.get.queryOptions({ input: { partyId } }).queryKey });
      toast(t('savedToast'), 'success');
    },
  });

  const resolved = resolvedQuery.data?.activePriceList ?? null;
  const activeLists = listsQuery.data?.items ?? [];
  const currentExplicitId =
    resolved?.source === 'contact_price_list' ? (resolved.priceListId ?? '') : (initialPriceListId ?? '');

  return (
    <Card className="space-y-2.5 p-4" data-testid="party-price-list-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
        {resolved && resolved.source !== 'default' ? (
          <Badge variant="secondary" data-testid="party-price-list-badge">
            {resolved.source === 'contact_price_list'
              ? t('sourceContact', { name: resolved.priceListName ?? resolved.priceListCode ?? '' })
              : t('sourceLoyalty', {
                  tier: resolved.loyaltyTierName ?? '',
                  name: resolved.priceListName ?? resolved.priceListCode ?? '',
                })}
          </Badge>
        ) : (
          <Badge variant="outline" data-testid="party-price-list-badge">
            {t('sourceDefault')}
          </Badge>
        )}
      </div>

      {canManage ? (
        <div className="space-y-1">
          <Label htmlFor={selectId} className="text-xs text-muted-foreground">
            {t('assignLabel')}
          </Label>
          <NativeSelect
            id={selectId}
            className="min-h-11 w-full"
            disabled={setMutation.isPending}
            value={currentExplicitId}
            onChange={(e) => setMutation.mutate(e.target.value || null)}
            data-testid="party-price-list-select"
          >
            <NativeSelectOption value="">{t('autoFromTierOption')}</NativeSelectOption>
            {currentExplicitId !== '' && !activeLists.some((pl) => pl.id === currentExplicitId) && (
              <NativeSelectOption value={currentExplicitId}>{t('archivedAssignedOption')}</NativeSelectOption>
            )}
            {activeLists.map((pl) => (
              <NativeSelectOption key={pl.id} value={pl.id}>
                {`${pl.name} (${pl.code} · ${pl.currency})`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {setMutation.error && <ErrorText>{errorMessage(setMutation.error)}</ErrorText>}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {resolved && resolved.source !== 'default'
            ? t('readOnlyAssigned', { name: resolved.priceListName ?? resolved.priceListCode ?? '' })
            : t('readOnlyDefault')}
        </p>
      )}
    </Card>
  );
}
