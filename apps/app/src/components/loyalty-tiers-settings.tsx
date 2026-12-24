// SPDX-License-Identifier: AGPL-3.0-only
// Owner/Admin settings card for Customer Loyalty Tiers & LTV thresholds (#12391, Wave F5).
// Ships with zero-setup VN (VND) / Global defaults; owner/admin can adjust tier labels, minSpend thresholds,
// rolling_12m vs lifetime window mode, and badge accent colors, then recalculate all org parties.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  LOYALTY_ACCENT_COLORS,
  LOYALTY_TIER_NAME_MAX,
  LOYALTY_TIERS_MAX,
  LOYALTY_TIERS_MIN,
  LOYALTY_WINDOW_MODES,
  type LoyaltyAccentColor,
  type LoyaltyWindowMode,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { loyaltyBadgeVariant } from './loyalty-badge.tsx';
import { ErrorText } from './ui.tsx';

interface TierDraft {
  code: string;
  name: string;
  minSpend: string;
  accentColor: LoyaltyAccentColor;
  priceListId: string | null;
}

function slugifyTierCode(name: string, index: number): string {
  const folded = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  if (folded.length > 0 && /^[a-z]/.test(folded)) return folded;
  return `tier_${index + 1}`;
}

export function LoyaltyTiersSettings({ canManage }: { canManage: boolean }) {
  const t = useTranslations('contacts.loyalty.settings');
  const windowId = useId();

  const tiersQuery = useQuery({
    ...orpc.crm.loyalty.tiers.queryOptions({ input: {} }),
    retry: false,
  });

  const priceListsQuery = useQuery({
    ...orpc.crm.priceLists.list.queryOptions({ input: { status: 'active', limit: 100 } }),
    retry: false,
    staleTime: 60_000,
  });
  const activePriceLists = priceListsQuery.data?.items ?? [];

  const [windowMode, setWindowMode] = useState<LoyaltyWindowMode>('rolling_12m');
  const [rows, setRows] = useState<TierDraft[]>([]);
  const [dirty, setDirty] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!tiersQuery.data || dirty) return;
    setWindowMode(tiersQuery.data.windowMode);
    setRows(
      tiersQuery.data.tiers.map((tier) => ({
        code: tier.code,
        name: tier.name,
        minSpend: tier.minSpend,
        accentColor: tier.accentColor,
        priceListId: tier.priceListId ?? null,
      })),
    );
  }, [tiersQuery.data, dirty]);

  const saveMutation = useMutation({
    mutationFn: () =>
      client.crm.loyalty.saveTiers({
        windowMode,
        tiers: rows.map((row, index) => ({
          code: row.code.trim() || slugifyTierCode(row.name, index),
          name: row.name.trim(),
          minSpend: row.minSpend.trim() === '' ? '0' : row.minSpend.trim(),
          accentColor: row.accentColor,
          priceListId: row.priceListId,
        })),
      }),
    onSuccess: (saved) => {
      setDirty(false);
      setFormError(null);
      setWindowMode(saved.windowMode);
      setRows(
        saved.tiers.map((tier) => ({
          code: tier.code,
          name: tier.name,
          minSpend: tier.minSpend,
          accentColor: tier.accentColor,
          priceListId: tier.priceListId ?? null,
        })),
      );
      void queryClient.invalidateQueries({ queryKey: orpc.crm.loyalty.tiers.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.loyalty.getParty.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.priceLists.key() });
      toast(t('savedToast'), 'success');
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const recomputeMutation = useMutation({
    mutationFn: () => client.crm.loyalty.recompute({}),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.loyalty.getParty.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.list.key() });
      toast(t('recomputedToast', { count: String(res.recomputedCount) }), 'success');
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const updateRow = (index: number, patch: Partial<TierDraft>) => {
    setDirty(true);
    setFormError(null);
    setRows((prev) => prev.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  };

  const addRow = () => {
    if (rows.length >= LOYALTY_TIERS_MAX) return;
    setDirty(true);
    setRows((prev) => {
      const used = new Set(prev.map((r) => r.code));
      let n = prev.length + 1;
      while (used.has(`tier_${n}`)) n += 1;
      return [
        ...prev,
        {
          code: `tier_${n}`,
          name: '',
          minSpend: '0',
          accentColor: 'emerald',
          priceListId: null,
        },
      ];
    });
  };

  const removeRow = (index: number) => {
    if (rows.length <= LOYALTY_TIERS_MIN) return;
    setDirty(true);
    setRows((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage) return;
    const hasEmptyName = rows.some((r) => r.name.trim() === '');
    if (hasEmptyName) {
      setFormError(t('nameRequiredError'));
      return;
    }
    const hasZeroBase = rows.some((r) => /^0+(?:\.0+)?$/.test(r.minSpend.trim()));
    if (!hasZeroBase) {
      setFormError(t('baseZeroError'));
      return;
    }
    saveMutation.mutate();
  };

  const currency = tiersQuery.data?.currency ?? 'VND';

  return (
    <Card id="crm-loyalty-tiers" className="space-y-4 p-4" data-testid="loyalty-tiers-settings-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-foreground">{t('title')}</h3>
            {tiersQuery.data?.isDefault && <Badge variant="outline">{t('defaultBadge')}</Badge>}
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle', { currency })}</p>
        </div>
        {canManage && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={recomputeMutation.isPending}
            onClick={() => recomputeMutation.mutate()}
            data-testid="loyalty-recompute-btn"
          >
            {t('recomputeAction')}
          </Button>
        )}
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="max-w-xs space-y-1.5">
          <Label htmlFor={windowId}>{t('windowModeLabel')}</Label>
          <NativeSelect
            id={windowId}
            className="min-h-11 w-full"
            disabled={!canManage}
            value={windowMode}
            onChange={(e) => {
              setDirty(true);
              setWindowMode(e.target.value as LoyaltyWindowMode);
            }}
            data-testid="loyalty-window-mode-select"
          >
            {LOYALTY_WINDOW_MODES.map((mode) => (
              <NativeSelectOption key={mode} value={mode}>
                {t(`windowModes.${mode}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-2.5">
          {rows.map((row, idx) => (
            <div
              key={`${row.code}-${idx}`}
              className="grid gap-2 rounded-md border border-border p-3 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1.1fr)_auto] sm:items-end"
              data-testid={`loyalty-tier-row-${idx}`}
            >
              <div className="space-y-1">
                <Label htmlFor={`loyalty-name-${idx}`} className="text-xs text-muted-foreground">
                  {t('tierNameLabel')}
                </Label>
                <Input
                  id={`loyalty-name-${idx}`}
                  value={row.name}
                  maxLength={LOYALTY_TIER_NAME_MAX}
                  disabled={!canManage}
                  className="min-h-11"
                  onChange={(e) => updateRow(idx, { name: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`loyalty-min-${idx}`} className="text-xs text-muted-foreground">
                  {t('minSpendLabel', { currency })}
                </Label>
                <Input
                  id={`loyalty-min-${idx}`}
                  type="text"
                  inputMode="decimal"
                  value={row.minSpend}
                  disabled={!canManage}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => updateRow(idx, { minSpend: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`loyalty-color-${idx}`} className="text-xs text-muted-foreground">
                  {t('colorLabel')}
                </Label>
                <div className="flex items-center gap-2">
                  <NativeSelect
                    id={`loyalty-color-${idx}`}
                    className="min-h-11 flex-1"
                    disabled={!canManage}
                    value={row.accentColor}
                    onChange={(e) => updateRow(idx, { accentColor: e.target.value as LoyaltyAccentColor })}
                  >
                    {LOYALTY_ACCENT_COLORS.map((color) => (
                      <NativeSelectOption key={color} value={color}>
                        {t(`colors.${color}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <Badge variant={loyaltyBadgeVariant(row.accentColor)}>{row.name || row.code}</Badge>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`loyalty-pricelist-${idx}`} className="text-xs text-muted-foreground">
                  {t('priceListLabel')}
                </Label>
                <NativeSelect
                  id={`loyalty-pricelist-${idx}`}
                  className="min-h-11 w-full"
                  disabled={!canManage}
                  value={row.priceListId ?? ''}
                  onChange={(e) => updateRow(idx, { priceListId: e.target.value || null })}
                  data-testid={`loyalty-tier-pricelist-${idx}`}
                >
                  <NativeSelectOption value="">{t('priceListNone')}</NativeSelectOption>
                  {row.priceListId && !activePriceLists.some((pl) => pl.id === row.priceListId) && (
                    <NativeSelectOption value={row.priceListId}>{t('priceListArchivedOption')}</NativeSelectOption>
                  )}
                  {activePriceLists.map((pl) => (
                    <NativeSelectOption key={pl.id} value={pl.id}>
                      {`${pl.name} (${pl.code})`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              {canManage && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={PHONE_TARGET}
                  disabled={rows.length <= LOYALTY_TIERS_MIN}
                  onClick={() => removeRow(idx)}
                  aria-label={t('removeTierAria', { name: row.name || row.code })}
                >
                  {t('removeAction')}
                </Button>
              )}
            </div>
          ))}
        </div>

        {formError && <ErrorText>{formError}</ErrorText>}

        {canManage && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={rows.length >= LOYALTY_TIERS_MAX}
              onClick={addRow}
              data-testid="loyalty-add-tier-btn"
            >
              {t('addTierAction')}
            </Button>
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              loading={saveMutation.isPending}
              disabled={!dirty && !tiersQuery.data?.isDefault}
              data-testid="loyalty-save-tiers-btn"
            >
              {t('saveAction')}
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}
