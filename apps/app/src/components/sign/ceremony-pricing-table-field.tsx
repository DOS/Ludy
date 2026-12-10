// SPDX-License-Identifier: AGPL-3.0-only
// Interactive PandaDoc-style pricing table selector for the public signing ceremony (Slice 19, #7723).
// Computes live Subtotal, VAT, Grand Total, and estimated VietQR deposit strictly via @ludy/l10n-vn Decimal.
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import {
  evaluateSignPricingTable,
  formatSignNumericValue,
  zSignPricingTableSelection,
  type SignPricingTableConfig,
  type SignPricingTableSelection,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';

interface CeremonyPricingTableFieldProps {
  fieldId: string;
  label: string;
  config: SignPricingTableConfig;
  valueText: string | undefined;
  depositPercent?: number | null | undefined;
  onFocus?: () => void;
  onChangeValueText: (nextJson: string) => void;
}

function parseSelection(raw: string | undefined): SignPricingTableSelection | null {
  if (!raw || !raw.trim().startsWith('{')) return null;
  try {
    const parsed = zSignPricingTableSelection.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function CeremonyPricingTableField({
  fieldId,
  label,
  config,
  valueText,
  depositPercent,
  onFocus,
  onChangeValueText,
}: CeremonyPricingTableFieldProps) {
  const t = useTranslations('sign.pricingTable');

  const selection = useMemo(() => parseSelection(valueText), [valueText]);

  const computed = useMemo(() => {
    if (!selection) return null;
    const res = evaluateSignPricingTable(config, selection, Decimal);
    return res.ok ? res.result : null;
  }, [config, selection]);

  const estimatedDeposit = useMemo(() => {
    if (!computed || !depositPercent || depositPercent <= 0) return null;
    try {
      const grand = new Decimal(computed.grandTotal);
      if (!grand.isFinite() || grand.lte(0)) return null;
      return grand.times(depositPercent).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    } catch {
      return null;
    }
  }, [computed, depositPercent]);

  const emitSelection = (next: SignPricingTableSelection) => {
    onChangeValueText(JSON.stringify(next));
  };

  const selectPackage = (packageId: string) => {
    onFocus?.();
    const currentAddons: Record<string, number> = { ...selection?.addons };
    if (!selection) {
      for (const addon of config.addons) {
        if ((addon.defaultQty ?? 0) > 0) {
          currentAddons[addon.id] = addon.defaultQty!;
        }
      }
    }
    emitSelection({ packageId, addons: currentAddons });
  };

  const setAddonQty = (addonId: string, nextQty: number) => {
    onFocus?.();
    const activePkgId =
      selection?.packageId ??
      config.packages.find((p) => p.defaultSelected)?.id ??
      config.packages[0]?.id;
    if (!activePkgId) return;
    const nextAddons: Record<string, number> = { ...selection?.addons };
    if (nextQty <= 0) {
      delete nextAddons[addonId];
    } else {
      nextAddons[addonId] = nextQty;
    }
    emitSelection({ packageId: activePkgId, addons: nextAddons });
  };

  return (
    <div
      id={`ceremony-field-input-${fieldId}`}
      tabIndex={-1}
      className="w-full min-w-0 space-y-3 overflow-hidden"
      data-testid={`ceremony-pricing-table-${fieldId}`}
    >
      <div
        role="radiogroup"
        aria-label={label}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2"
      >
        {config.packages.map((pkg) => {
          const isSelected = selection?.packageId === pkg.id;
          return (
            <button
              key={pkg.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              onClick={() => selectPackage(pkg.id)}
              data-testid={`ceremony-pricing-pkg-${pkg.id}`}
              className={cn(
                'flex min-h-11 w-full min-w-0 flex-col items-start justify-between gap-1 rounded-md border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                isSelected
                  ? 'border-primary bg-primary/5 text-foreground'
                  : 'border-border bg-card text-foreground hover:bg-muted/40',
              )}
            >
              <div className="flex w-full min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate text-sm font-semibold">{pkg.name}</span>
                {isSelected ? (
                  <Badge variant="default" className="shrink-0 text-xs">
                    {t('selectedBadge')}
                  </Badge>
                ) : null}
              </div>
              {pkg.description ? (
                <p className="w-full break-words text-xs text-muted-foreground">{pkg.description}</p>
              ) : null}
              <span className="font-sans text-sm font-semibold tabular-nums whitespace-nowrap text-foreground">
                {formatSignNumericValue(pkg.unitPrice, { decimals: 0, currency: 'VND' })}
              </span>
            </button>
          );
        })}
      </div>

      {config.addons.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">{t('optionalAddonsHeading')}</p>
          <div className="space-y-1.5">
            {config.addons.map((addon) => {
              const qty = selection?.addons[addon.id] ?? 0;
              const minQty = addon.minQty ?? 0;
              const maxQty = addon.allowQuantity ? (addon.maxQty ?? 10) : 1;
              return (
                <div
                  key={addon.id}
                  className={cn(
                    'flex min-h-11 w-full min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm',
                    qty > 0 ? 'border-primary/60 bg-primary/5' : 'border-border bg-card',
                  )}
                  data-testid={`ceremony-pricing-addon-${addon.id}`}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-foreground">{addon.name}</p>
                    <p className="font-sans text-xs tabular-nums whitespace-nowrap text-muted-foreground">
                      + {formatSignNumericValue(addon.unitPrice, { decimals: 0, currency: 'VND' })}
                    </p>
                  </div>
                  {addon.allowQuantity ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={qty <= minQty}
                        className="h-8 w-8 p-0 max-md:min-h-11 max-md:w-11"
                        onClick={() => setAddonQty(addon.id, Math.max(minQty, qty - 1))}
                        aria-label={t('decreaseAddonQty', { name: addon.name })}
                        data-testid={`ceremony-pricing-addon-dec-${addon.id}`}
                      >
                        -
                      </Button>
                      <span
                        className="w-7 text-center font-mono text-sm font-medium tabular-nums"
                        data-testid={`ceremony-pricing-addon-qty-${addon.id}`}
                      >
                        {qty}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={qty >= maxQty}
                        className="h-8 w-8 p-0 max-md:min-h-11 max-md:w-11"
                        onClick={() => setAddonQty(addon.id, Math.min(maxQty, qty + 1))}
                        aria-label={t('increaseAddonQty', { name: addon.name })}
                        data-testid={`ceremony-pricing-addon-inc-${addon.id}`}
                      >
                        +
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant={qty > 0 ? 'default' : 'outline'}
                      size="sm"
                      className="h-8 shrink-0 px-3 text-xs max-md:min-h-11"
                      aria-pressed={qty > 0}
                      onClick={() => setAddonQty(addon.id, qty > 0 ? 0 : 1)}
                      data-testid={`ceremony-pricing-addon-toggle-${addon.id}`}
                    >
                      {qty > 0 ? t('addonAdded') : t('addonAdd')}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <div
        aria-live="polite"
        className="space-y-1 rounded-md border border-border bg-muted/30 p-3 text-xs"
        data-testid={`ceremony-pricing-summary-${fieldId}`}
      >
        {computed ? (
          <>
            <div className="flex items-center justify-between gap-2 text-muted-foreground">
              <span>{t('subtotalLabel')}</span>
              <span className="font-sans tabular-nums whitespace-nowrap" data-testid={`ceremony-pricing-subtotal-${fieldId}`}>
                {formatSignNumericValue(computed.subtotal, { decimals: 0, currency: 'VND' })}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 text-muted-foreground">
              <span>{t('vatLabel', { rate: computed.vatRate })}</span>
              <span className="font-sans tabular-nums whitespace-nowrap" data-testid={`ceremony-pricing-vat-${fieldId}`}>
                {formatSignNumericValue(computed.vatAmount, { decimals: 0, currency: 'VND' })}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-border pt-1.5 text-sm font-semibold text-foreground">
              <span>{t('grandTotalLabel')}</span>
              <span className="font-sans tabular-nums whitespace-nowrap" data-testid={`ceremony-pricing-total-${fieldId}`}>
                {formatSignNumericValue(computed.grandTotal, { decimals: 0, currency: 'VND' })}
              </span>
            </div>
            {estimatedDeposit && depositPercent ? (
              <div className="flex items-center justify-between gap-2 pt-1 text-xs font-medium text-primary">
                <span>{t('estimatedDepositLabel', { percent: String(depositPercent) })}</span>
                <span className="font-sans tabular-nums whitespace-nowrap" data-testid={`ceremony-pricing-deposit-preview-${fieldId}`}>
                  {formatSignNumericValue(estimatedDeposit, { decimals: 0, currency: 'VND' })}
                </span>
              </div>
            ) : null}
          </>
        ) : (
          <p className="text-muted-foreground">{t('selectPackagePrompt')}</p>
        )}
      </div>
    </div>
  );
}
