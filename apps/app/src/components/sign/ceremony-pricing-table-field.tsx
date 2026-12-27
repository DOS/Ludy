// SPDX-License-Identifier: AGPL-3.0-only
// Interactive PandaDoc-style pricing table selector for the public signing ceremony (Slice 19 #7723, Wave 34A #9928).
// Computes live Subtotal, Discount, VAT, Grand Total, and estimated VietQR deposit strictly via @ludy/l10n-vn Decimal.
import { useEffect, useMemo, useRef } from 'react';
import { useTranslations } from 'use-intl';
import {
  buildDefaultSignPricingTableSelection,
  evaluateSignPricingTable,
  formatSignNumericValue,
  zSignPricingTableSelection,
  type SignPricingSelectionMode,
  type SignPricingTableConfig,
  type SignPricingTableSelection,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { computePricingTableDepositBreakdown } from '../../lib/sign-pre-sign-summary.ts';

export { computePricingTableDepositBreakdown } from '../../lib/sign-pre-sign-summary.ts';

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

function resolveSelectedPackageIds(
  config: SignPricingTableConfig,
  selection: SignPricingTableSelection | null,
  mode: SignPricingSelectionMode,
): Set<string> {
  if (!selection) return new Set();
  if (mode === 'multi') {
    const ids =
      selection.packageIds !== undefined
        ? selection.packageIds
        : selection.packageId !== undefined
          ? [selection.packageId]
          : [];
    const set = new Set<string>(ids);
    for (const pkg of config.packages) {
      if (pkg.optional !== true) {
        set.add(pkg.id);
      }
    }
    return set;
  }
  const singleId = selection.packageId ?? selection.packageIds?.[0];
  return singleId ? new Set([singleId]) : new Set();
}

export function seedInitialAddons(
  config: SignPricingTableConfig,
  selection: SignPricingTableSelection | null,
): Record<string, number> {
  const addons: Record<string, number> = { ...selection?.addons };
  if (!selection) {
    for (const addon of config.addons) {
      const minQty = addon.minQty ?? 0;
      const maxQty = addon.allowQuantity ? (addon.maxQty ?? 10) : 1;
      const qty = Math.min(maxQty, Math.max(addon.defaultQty ?? 0, minQty));
      if (qty > 0) {
        addons[addon.id] = qty;
      }
    }
  }
  return addons;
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
  const mode: SignPricingSelectionMode = config.selectionMode === 'multi' ? 'multi' : 'single';
  const hasInitializedDefaultsRef = useRef(false);
  const hasUserEditedRef = useRef(false);

  const defaultSelection = useMemo(() => buildDefaultSignPricingTableSelection(config), [config]);
  const parsedSelection = useMemo(() => parseSelection(valueText), [valueText]);

  useEffect(() => {
    if (hasInitializedDefaultsRef.current) return;
    hasInitializedDefaultsRef.current = true;
    if (valueText && valueText.trim().length > 0) return;
    if (defaultSelection) {
      onChangeValueText(JSON.stringify(defaultSelection));
    }
  }, [defaultSelection, valueText, onChangeValueText]);

  const effectiveSelection =
    parsedSelection ?? (!hasUserEditedRef.current && (!valueText || valueText.trim().length === 0) ? defaultSelection : null);

  const selectedPackageIds = useMemo(
    () => resolveSelectedPackageIds(config, effectiveSelection, mode),
    [config, effectiveSelection, mode],
  );

  const computed = useMemo(() => {
    if (!effectiveSelection) return null;
    const res = evaluateSignPricingTable(config, effectiveSelection, Decimal);
    return res.ok ? res.result : null;
  }, [config, effectiveSelection]);

  const depositBreakdown = useMemo(
    () => (computed ? computePricingTableDepositBreakdown(computed.grandTotal, depositPercent) : null),
    [computed, depositPercent],
  );

  const emitSelection = (next: SignPricingTableSelection) => {
    hasUserEditedRef.current = true;
    onChangeValueText(JSON.stringify(next));
  };

  const seededAddons = useMemo(
    () => seedInitialAddons(config, effectiveSelection),
    [config, effectiveSelection],
  );

  const selectSinglePackage = (packageId: string) => {
    onFocus?.();
    emitSelection({ packageId, addons: seedInitialAddons(config, effectiveSelection) });
  };

  const toggleMultiPackage = (packageId: string) => {
    const target = config.packages.find((p) => p.id === packageId);
    if (!target || target.optional !== true) return;
    onFocus?.();
    const nextSet = new Set(selectedPackageIds);
    if (nextSet.has(packageId)) {
      nextSet.delete(packageId);
    } else {
      nextSet.add(packageId);
    }
    for (const pkg of config.packages) {
      if (pkg.optional !== true) {
        nextSet.add(pkg.id);
      }
    }
    const orderedIds = config.packages.filter((p) => nextSet.has(p.id)).map((p) => p.id);
    emitSelection({
      ...(orderedIds[0] ? { packageId: orderedIds[0] } : {}),
      packageIds: orderedIds,
      addons: seedInitialAddons(config, effectiveSelection),
    });
  };

  const setAddonQty = (addonId: string, nextQty: number) => {
    onFocus?.();
    const nextAddons: Record<string, number> = seedInitialAddons(config, effectiveSelection);
    if (nextQty <= 0) {
      delete nextAddons[addonId];
    } else {
      nextAddons[addonId] = nextQty;
    }

    if (mode === 'multi') {
      const nextSet = new Set(selectedPackageIds);
      for (const pkg of config.packages) {
        if (pkg.optional !== true) {
          nextSet.add(pkg.id);
        }
      }
      const orderedIds = config.packages.filter((p) => nextSet.has(p.id)).map((p) => p.id);
      emitSelection({
        ...(orderedIds[0] ? { packageId: orderedIds[0] } : {}),
        packageIds: orderedIds,
        addons: nextAddons,
      });
      return;
    }

    const activePkgId =
      effectiveSelection?.packageId ??
      config.packages.find((p) => p.defaultSelected)?.id ??
      config.packages[0]?.id;
    if (!activePkgId) return;
    emitSelection({ packageId: activePkgId, addons: nextAddons });
  };

  const hasDiscount =
    computed !== null &&
    typeof computed.discountAmount === 'string' &&
    computed.discountAmount !== '0';

  return (
    <div
      id={`ceremony-field-input-${fieldId}`}
      tabIndex={-1}
      className="w-full min-w-0 space-y-3 overflow-hidden"
      data-testid={`ceremony-pricing-table-${fieldId}`}
    >
      {mode === 'multi' ? (
        <div
          role="group"
          aria-label={label}
          className="space-y-2"
          data-testid={`ceremony-pricing-multi-group-${fieldId}`}
        >
          {config.packages.map((pkg) => {
            const isMandatory = pkg.optional !== true;
            const isSelected = isMandatory || selectedPackageIds.has(pkg.id);
            return (
              <button
                key={pkg.id}
                type="button"
                role="checkbox"
                aria-checked={isSelected}
                aria-disabled={isMandatory || undefined}
                onClick={() => toggleMultiPackage(pkg.id)}
                data-testid={`ceremony-pricing-pkg-${pkg.id}`}
                className={cn(
                  'flex min-h-11 w-full min-w-0 items-start gap-3 rounded-md border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  isSelected
                    ? 'border-primary bg-primary/5 text-foreground'
                    : 'border-border bg-card text-foreground hover:bg-muted/40',
                  isMandatory ? 'cursor-default opacity-95' : 'cursor-pointer',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border text-xs font-semibold',
                    isSelected
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-muted-foreground/50 bg-background text-transparent',
                  )}
                >
                  ✓
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="min-w-0 break-words text-sm font-semibold">{pkg.name}</span>
                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      {isMandatory ? (
                        <Badge variant="secondary" className="text-xs">
                          {t('mandatoryBadge')}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-xs">
                          {t('optionalBadge')}
                        </Badge>
                      )}
                      {!isMandatory && pkg.defaultSelected ? (
                        <Badge variant="secondary" className="text-xs">
                          {t('recommendedBadge')}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  {pkg.description ? (
                    <p className="w-full break-words text-xs text-muted-foreground">{pkg.description}</p>
                  ) : null}
                  <span className="block font-sans text-sm font-semibold tabular-nums whitespace-nowrap text-foreground">
                    {formatSignNumericValue(pkg.unitPrice, { decimals: 0, currency: 'VND' })}
                    {pkg.unitLabel ? (
                      <span className="ml-1 text-xs font-normal text-muted-foreground">/ {pkg.unitLabel}</span>
                    ) : null}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      ) : (
        <div
          role="radiogroup"
          aria-label={label}
          className="grid grid-cols-1 gap-2 sm:grid-cols-2"
        >
          {config.packages.map((pkg) => {
            const isSelected = selectedPackageIds.has(pkg.id);
            return (
              <button
                key={pkg.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => selectSinglePackage(pkg.id)}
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
                  ) : pkg.defaultSelected ? (
                    <Badge variant="secondary" className="shrink-0 text-xs">
                      {t('recommendedBadge')}
                    </Badge>
                  ) : null}
                </div>
                {pkg.description ? (
                  <p className="w-full break-words text-xs text-muted-foreground">{pkg.description}</p>
                ) : null}
                <span className="font-sans text-sm font-semibold tabular-nums whitespace-nowrap text-foreground">
                  {formatSignNumericValue(pkg.unitPrice, { decimals: 0, currency: 'VND' })}
                  {pkg.unitLabel ? (
                    <span className="ml-1 text-xs font-normal text-muted-foreground">/ {pkg.unitLabel}</span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {config.addons.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">{t('optionalAddonsHeading')}</p>
          <div className="space-y-1.5">
            {config.addons.map((addon) => {
              const qty = seededAddons[addon.id] ?? 0;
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
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate font-medium text-foreground">{addon.name}</p>
                      {minQty > 0 ? (
                        <Badge variant="secondary" className="text-xs">
                          {t('mandatoryBadge')}
                        </Badge>
                      ) : null}
                    </div>
                    {addon.description ? (
                      <p className="break-words text-xs text-muted-foreground">{addon.description}</p>
                    ) : null}
                    <p className="font-sans text-xs tabular-nums whitespace-nowrap text-muted-foreground">
                      + {formatSignNumericValue(addon.unitPrice, { decimals: 0, currency: 'VND' })}
                      {addon.unitLabel ? ` / ${addon.unitLabel}` : ''}
                      {addon.allowQuantity ? (
                        <span className="ml-2 text-muted-foreground">
                          ({t('qtyBoundsHint', { min: String(minQty), max: String(maxQty) })})
                        </span>
                      ) : null}
                    </p>
                  </div>
                  {addon.allowQuantity ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={qty <= minQty}
                        className="h-8 w-8 p-0 max-md:min-h-11 max-md:min-w-11"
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
                        className="h-8 w-8 p-0 max-md:min-h-11 max-md:min-w-11"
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
                      disabled={minQty >= 1 && qty >= 1}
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
            {hasDiscount ? (
              <div className="flex items-center justify-between gap-2 text-muted-foreground">
                <span>{t('discountLabel', { percent: computed.discountPercent ?? '0' })}</span>
                <span className="font-sans tabular-nums whitespace-nowrap" data-testid={`ceremony-pricing-discount-${fieldId}`}>
                  - {formatSignNumericValue(computed.discountAmount, { decimals: 0, currency: 'VND' })}
                </span>
              </div>
            ) : null}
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
            {depositBreakdown ? (
              <div
                className="mt-1.5 space-y-1 rounded-md border border-primary/25 bg-primary/5 p-2.5 text-xs"
                data-testid={`ceremony-pricing-deposit-breakdown-${fieldId}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 font-medium text-primary">
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {t('estimatedDepositLabel', { percent: String(depositBreakdown.depositPercent) })}
                  </span>
                  <span
                    className="font-sans font-semibold tabular-nums whitespace-nowrap"
                    data-testid={`ceremony-pricing-deposit-preview-${fieldId}`}
                  >
                    {formatSignNumericValue(depositBreakdown.depositAmount, { decimals: 0, currency: 'VND' })}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{t('remainingBalanceLabel')}</span>
                  <span
                    className="font-sans tabular-nums whitespace-nowrap"
                    data-testid={`ceremony-pricing-remaining-balance-${fieldId}`}
                  >
                    {formatSignNumericValue(depositBreakdown.remainingBalance, { decimals: 0, currency: 'VND' })}
                  </span>
                </div>
                <p className="text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                  {t('depositServerVerifiedNote')}
                </p>
              </div>
            ) : null}
          </>
        ) : (
          <p className="text-muted-foreground">
            {mode === 'multi' ? t('selectItemPromptMulti') : t('selectPackagePrompt')}
          </p>
        )}
      </div>
    </div>
  );
}
