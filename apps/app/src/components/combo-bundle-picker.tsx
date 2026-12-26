// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Combo Bundle insertion picker for Quote Editor and Inbox Direct Order drawer (#12509, Wave G5).
// Expands an active combo bundle server-side (applying the customer's Price List when pricingMode = 'sum_lines',
// or exact Decimal proportional allocation when pricingMode = 'fixed_bundle_price') and returns ready line drafts.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ItemBundleExpandResult } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText, Field } from './ui.tsx';

export function ComboBundlePicker({
  partyId,
  currency,
  room,
  onInsert,
  compact = false,
}: {
  partyId?: string | null;
  currency: string;
  room: number;
  onInsert: (expanded: ItemBundleExpandResult) => void;
  compact?: boolean;
}) {
  const t = useTranslations('quotes.bundles');
  const { locale } = useLocaleSetting();
  const [selectedId, setSelectedId] = useState('');
  const activeCurrencyRef = useRef(currency);
  activeCurrencyRef.current = currency;

  const bundlesQuery = useQuery({
    ...orpc.crm.bundles.list.queryOptions({
      input: { status: 'active', currency, limit: 50 },
    }),
    retry: false,
    staleTime: 30_000,
  });

  const expandMutation = useMutation({
    mutationFn: (bundleId: string) =>
      client.crm.bundles.expand({
        bundleId,
        ...(partyId ? { partyId } : {}),
        currency,
      }),
    onSuccess: (expanded) => {
      // Drop stale expansion if user switched quote currency while the request was in flight.
      if (expanded.currency.trim().toUpperCase() !== activeCurrencyRef.current.trim().toUpperCase()) {
        return;
      }
      onInsert(expanded);
      setSelectedId('');
    },
  });

  const bundles = bundlesQuery.data?.items ?? [];
  if (bundles.length === 0) return null;

  const selected = bundles.find((b) => b.id === selectedId) ?? null;
  const tooManyLines = selected !== null && selected.lineCount > room;

  return (
    <div className="space-y-1.5" data-testid="combo-bundle-picker">
      <Field label={t('pickerLabel')}>
        {(c) => (
          <div className={compact ? 'flex flex-col gap-1.5' : 'flex flex-wrap items-center gap-2'}>
            <NativeSelect
              {...c}
              className="min-h-11 flex-1"
              value={selectedId}
              disabled={expandMutation.isPending || room <= 0}
              onChange={(e) => setSelectedId(e.target.value)}
              data-testid="combo-bundle-select"
            >
              <NativeSelectOption value="">{t('pickerPlaceholder')}</NativeSelectOption>
              {bundles.map((b) => (
                <NativeSelectOption key={b.id} value={b.id}>
                  {`${b.name} (${b.code}) · ${b.lineCount} · ${formatMoney(b.computedTotal, locale, b.currency)}`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={expandMutation.isPending}
              disabled={!selectedId || tooManyLines || room <= 0}
              onClick={() => selectedId && expandMutation.mutate(selectedId)}
              data-testid="combo-bundle-insert-btn"
            >
              {t('insertButton')}
            </Button>
          </div>
        )}
      </Field>
      {tooManyLines && (
        <p className="text-xs text-muted-foreground" role="status">
          {t('notEnoughRoom', { room: String(room), needed: String(selected.lineCount) })}
        </p>
      )}
      {expandMutation.error && <ErrorText>{errorMessage(expandMutation.error)}</ErrorText>}
    </div>
  );
}
