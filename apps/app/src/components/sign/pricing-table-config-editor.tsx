// SPDX-License-Identifier: AGPL-3.0-only
// Compact sender configuration editor for eSign interactive pricing table fields (Slice 19 #7723, Wave 34A #9928).
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_PRICING_NON_NEGATIVE_DECIMAL_PATTERN,
  SIGN_PRICING_TABLE_MAX_ADDONS,
  SIGN_PRICING_TABLE_MAX_PACKAGES,
  SIGN_PRICING_TABLE_MAX_QTY,
  type SignPricingSelectionMode,
  type SignPricingTableAddon,
  type SignPricingTableConfig,
  type SignPricingTablePackage,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { createDefaultPricingTableConfig } from '../../lib/sign-fields.ts';

interface PricingTableConfigEditorProps {
  value: SignPricingTableConfig | string[] | null | undefined;
  disabled?: boolean;
  onChange: (next: SignPricingTableConfig) => void;
}

const VAT_PRESETS = ['0', '8', '10'] as const;
const DISCOUNT_PRESETS = ['0', '5', '10'] as const;

function sanitizeDecimalDigits(raw: string): string {
  const cleaned = raw.replace(/[^0-9.]/g, '');
  const parts = cleaned.split('.');
  if (parts.length <= 1) return cleaned.slice(0, 15) || '0';
  return `${parts[0]!.slice(0, 15) || '0'}.${parts[1]!.slice(0, 4)}`;
}

function sanitizePercentDraft(raw: string): string {
  const cleaned = raw.replace(/[^0-9.]/g, '');
  if (!cleaned) return '';
  const dotIdx = cleaned.indexOf('.');
  if (dotIdx === -1) return cleaned.slice(0, 3);
  const intPart = cleaned.slice(0, dotIdx).slice(0, 3) || '0';
  const fracPart = cleaned.slice(dotIdx + 1).replace(/\./g, '').slice(0, 4);
  return `${intPart}.${fracPart}`;
}

function normalizePercentForCommit(raw: string): string {
  const draft = sanitizePercentDraft(raw);
  if (!draft || draft === '.') return '0';
  const trimmed = draft.endsWith('.') ? draft.slice(0, -1) : draft;
  if (!SIGN_PRICING_NON_NEGATIVE_DECIMAL_PATTERN.test(trimmed)) return '0';
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num > 100) return '100';
  return trimmed;
}

function parseClampedInt(raw: string, min: number, max: number): number {
  const digits = raw.replace(/[^0-9]/g, '');
  if (!digits) return min;
  const parsed = Number.parseInt(digits, 10);
  if (!Number.isFinite(parsed)) return min;
  return Math.min(max, Math.max(min, parsed));
}

interface QtyDraftInputProps {
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  onCommit: (next: number) => void;
  testId: string;
}

function QtyDraftInput({ value, min, max, disabled = false, onCommit, testId }: QtyDraftInputProps) {
  const [draft, setDraft] = useState<string>(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  return (
    <Input
      type="text"
      inputMode="numeric"
      value={draft}
      disabled={disabled}
      className="h-7 text-xs tabular-nums max-md:min-h-11"
      onChange={(e) => {
        const digits = e.target.value.replace(/[^0-9]/g, '').slice(0, 4);
        setDraft(digits);
        if (digits.length > 0) {
          const parsed = Number.parseInt(digits, 10);
          if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
            onCommit(parsed);
          }
        }
      }}
      onBlur={() => {
        const next = parseClampedInt(draft, min, max);
        setDraft(String(next));
        if (next !== value) {
          onCommit(next);
        }
      }}
      data-testid={testId}
    />
  );
}

function makeUniqueItemId(prefix: string, existingIds: readonly string[]): string {
  const used = new Set(existingIds);
  let idx = existingIds.length + 1;
  while (used.has(`${prefix}_${idx}`)) {
    idx += 1;
  }
  return `${prefix}_${idx}`;
}

function readDraftPricingTableConfig(
  value: SignPricingTableConfig | string[] | null | undefined,
): SignPricingTableConfig {
  if (value && !Array.isArray(value) && typeof value === 'object' && Array.isArray(value.packages)) {
    return {
      currency: 'VND',
      ...(value.selectionMode === 'multi' || value.selectionMode === 'single'
        ? { selectionMode: value.selectionMode }
        : {}),
      vatRate: typeof value.vatRate === 'string' ? value.vatRate : '10',
      ...(typeof value.discountPercent === 'string' && value.discountPercent.trim().length > 0
        ? { discountPercent: value.discountPercent }
        : {}),
      packages: value.packages.length > 0 ? value.packages : createDefaultPricingTableConfig().packages,
      addons: Array.isArray(value.addons) ? value.addons : [],
    };
  }
  return createDefaultPricingTableConfig();
}

export function PricingTableConfigEditor({
  value,
  disabled = false,
  onChange,
}: PricingTableConfigEditorProps) {
  const t = useTranslations('sign.pricingTable');
  const config: SignPricingTableConfig = readDraftPricingTableConfig(value);
  const selectionMode: SignPricingSelectionMode = config.selectionMode === 'multi' ? 'multi' : 'single';
  const currentDiscount = config.discountPercent ?? '0';
  const [discountDraft, setDiscountDraft] = useState<string>(currentDiscount);

  useEffect(() => {
    setDiscountDraft(currentDiscount);
  }, [currentDiscount]);

  const setSelectionMode = (mode: SignPricingSelectionMode) => {
    if (disabled || mode === selectionMode) return;
    onChange({ ...config, selectionMode: mode });
  };

  const commitDiscountPercent = (raw: string) => {
    if (disabled) return;
    const normalized = normalizePercentForCommit(raw);
    setDiscountDraft(normalized);
    if (normalized === '0') {
      const { discountPercent: _removed, ...rest } = config;
      onChange(rest);
      return;
    }
    onChange({ ...config, discountPercent: normalized });
  };

  const handleDiscountDraftChange = (raw: string) => {
    if (disabled) return;
    const nextDraft = sanitizePercentDraft(raw);
    setDiscountDraft(nextDraft);
    if (nextDraft === '') {
      const { discountPercent: _removed, ...rest } = config;
      onChange(rest);
      return;
    }
    if (!nextDraft.endsWith('.') && SIGN_PRICING_NON_NEGATIVE_DECIMAL_PATTERN.test(nextDraft)) {
      const num = Number(nextDraft);
      if (Number.isFinite(num) && num >= 0 && num <= 100) {
        if (num === 0) {
          const { discountPercent: _removed, ...rest } = config;
          onChange(rest);
        } else {
          onChange({ ...config, discountPercent: nextDraft });
        }
      }
    }
  };

  const updatePackage = (index: number, patch: Partial<SignPricingTablePackage>) => {
    const nextPackages = config.packages.map((pkg, idx) => {
      if (idx !== index) return pkg;
      const merged: SignPricingTablePackage = { ...pkg, ...patch };
      if (merged.description === '') delete merged.description;
      if (merged.unitLabel === '') delete merged.unitLabel;
      return merged;
    });
    onChange({ ...config, packages: nextPackages });
  };

  const setSingleDefaultPackage = (index: number, checked: boolean) => {
    const nextPackages = config.packages.map((pkg, idx) => {
      if (idx === index) {
        return checked ? { ...pkg, defaultSelected: true } : { ...pkg, defaultSelected: false };
      }
      return checked ? { ...pkg, defaultSelected: false } : pkg;
    });
    onChange({ ...config, packages: nextPackages });
  };

  const addPackage = () => {
    if (disabled || config.packages.length >= SIGN_PRICING_TABLE_MAX_PACKAGES) return;
    const id = makeUniqueItemId(
      'pkg',
      config.packages.map((p) => p.id),
    );
    onChange({
      ...config,
      packages: [
        ...config.packages,
        {
          id,
          name: t('defaultPackageN', { index: String(config.packages.length + 1) }),
          unitPrice: '5000000',
          ...(selectionMode === 'multi' ? { optional: true } : {}),
        },
      ],
    });
  };

  const removePackage = (index: number) => {
    if (disabled || config.packages.length <= 1) return;
    onChange({
      ...config,
      packages: config.packages.filter((_, idx) => idx !== index),
    });
  };

  const updateAddon = (index: number, patch: Partial<SignPricingTableAddon>) => {
    const nextAddons = config.addons.map((addon, idx) => {
      if (idx !== index) return addon;
      const merged: SignPricingTableAddon = { ...addon, ...patch };
      if (merged.description === '') delete merged.description;
      if (merged.unitLabel === '') delete merged.unitLabel;
      return merged;
    });
    onChange({ ...config, addons: nextAddons });
  };

  const addAddon = () => {
    if (disabled || config.addons.length >= SIGN_PRICING_TABLE_MAX_ADDONS) return;
    const id = makeUniqueItemId(
      'addon',
      config.addons.map((a) => a.id),
    );
    onChange({
      ...config,
      addons: [
        ...config.addons,
        {
          id,
          name: t('defaultAddonN', { index: String(config.addons.length + 1) }),
          unitPrice: '1000000',
          allowQuantity: false,
          minQty: 0,
          maxQty: 1,
          defaultQty: 0,
        },
      ],
    });
  };

  const removeAddon = (index: number) => {
    if (disabled) return;
    onChange({
      ...config,
      addons: config.addons.filter((_, idx) => idx !== index),
    });
  };

  return (
    <div
      className="space-y-3 rounded-md border border-border bg-muted/20 p-2.5"
      data-testid="pricing-table-config-editor"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{t('editorHeading')}</span>
        <div className="flex items-center gap-1" role="group" aria-label={t('vatRateLabel')}>
          <span className="text-xs text-muted-foreground">{t('vatRateShort')}</span>
          {VAT_PRESETS.map((rate) => (
            <Button
              key={rate}
              type="button"
              size="sm"
              variant={config.vatRate === rate ? 'default' : 'outline'}
              disabled={disabled}
              className="h-6 px-2 text-xs tabular-nums max-md:min-h-11 max-md:min-w-11"
              onClick={() => onChange({ ...config, vatRate: rate })}
              data-testid={`pricing-vat-preset-${rate}`}
            >
              {rate}%
            </Button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('selectionModeLabel')}>
          <Button
            type="button"
            size="sm"
            variant={selectionMode === 'single' ? 'default' : 'outline'}
            disabled={disabled}
            className="h-7 px-2 text-xs max-md:min-h-11"
            onClick={() => setSelectionMode('single')}
            data-testid="pricing-mode-single"
          >
            {t('selectionModeSingle')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={selectionMode === 'multi' ? 'default' : 'outline'}
            disabled={disabled}
            className="h-7 px-2 text-xs max-md:min-h-11"
            onClick={() => setSelectionMode('multi')}
            data-testid="pricing-mode-multi"
          >
            {t('selectionModeMulti')}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('discountPercentLabel')}>
          <span className="text-xs text-muted-foreground">{t('discountLabelShort')}</span>
          {DISCOUNT_PRESETS.map((rate) => (
            <Button
              key={rate}
              type="button"
              size="sm"
              variant={currentDiscount === rate ? 'default' : 'outline'}
              disabled={disabled}
              className="h-6 px-2 text-xs tabular-nums max-md:min-h-11 max-md:min-w-11"
              onClick={() => commitDiscountPercent(rate)}
              data-testid={`pricing-discount-preset-${rate}`}
            >
              {rate}%
            </Button>
          ))}
          <Input
            type="text"
            inputMode="decimal"
            value={discountDraft}
            disabled={disabled}
            placeholder={t('discountCustomPlaceholder')}
            aria-label={t('discountPercentLabel')}
            className="h-7 w-16 text-xs tabular-nums max-md:min-h-11"
            onChange={(e) => handleDiscountDraftChange(e.target.value)}
            onBlur={() => commitDiscountPercent(discountDraft)}
            data-testid="pricing-discount-custom"
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label className="text-xs font-medium text-muted-foreground">
            {selectionMode === 'multi' ? t('itemsHeadingMulti') : t('packagesHeading')}
          </Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || config.packages.length >= SIGN_PRICING_TABLE_MAX_PACKAGES}
            className="h-7 px-2 text-xs max-md:min-h-11"
            onClick={addPackage}
            data-testid="pricing-add-package-btn"
          >
            + {selectionMode === 'multi' ? t('addItemMulti') : t('addPackage')}
          </Button>
        </div>
        {config.packages.map((pkg, idx) => (
          <div
            key={pkg.id}
            className="space-y-1.5 rounded border border-border bg-background p-2"
            data-testid={`pricing-package-row-${idx}`}
          >
            <div className="flex items-center gap-1.5">
              <Input
                type="text"
                value={pkg.name}
                disabled={disabled}
                maxLength={120}
                placeholder={selectionMode === 'multi' ? t('itemNamePlaceholder') : t('packageNamePlaceholder')}
                className="h-8 flex-1 text-xs max-md:min-h-11"
                onChange={(e) => updatePackage(idx, { name: e.target.value.slice(0, 120) })}
                data-testid={`pricing-package-name-${idx}`}
              />
              <Input
                type="text"
                inputMode="numeric"
                value={pkg.unitPrice}
                disabled={disabled}
                placeholder="5000000"
                aria-label={t('unitPriceVndLabel')}
                className="h-8 w-28 text-xs tabular-nums max-md:min-h-11"
                onChange={(e) => updatePackage(idx, { unitPrice: sanitizeDecimalDigits(e.target.value) })}
                data-testid={`pricing-package-price-${idx}`}
              />
              {config.packages.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  className="h-8 px-2 text-xs text-muted-foreground hover:text-destructive max-md:min-h-11 max-md:min-w-11"
                  onClick={() => removePackage(idx)}
                  aria-label={t('removePackage')}
                >
                  ×
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                type="text"
                value={pkg.description ?? ''}
                disabled={disabled}
                maxLength={300}
                placeholder={t('descriptionPlaceholder')}
                aria-label={t('descriptionPlaceholder')}
                className="h-7 min-w-0 flex-1 text-xs max-md:min-h-11"
                onChange={(e) => updatePackage(idx, { description: e.target.value.slice(0, 300) })}
                data-testid={`pricing-package-desc-${idx}`}
              />
              <Input
                type="text"
                value={pkg.unitLabel ?? ''}
                disabled={disabled}
                maxLength={32}
                placeholder={t('unitLabelPlaceholder')}
                aria-label={t('unitLabelAria')}
                className="h-7 w-28 text-xs max-md:min-h-11"
                onChange={(e) => updatePackage(idx, { unitLabel: e.target.value.slice(0, 32) })}
                data-testid={`pricing-package-unit-${idx}`}
              />
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {selectionMode === 'multi' ? (
                <>
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Checkbox
                      checked={pkg.optional === true}
                      disabled={disabled}
                      onCheckedChange={(checked) => {
                        const isOptional = Boolean(checked);
                        updatePackage(idx, {
                          optional: isOptional,
                          ...(isOptional ? {} : { defaultSelected: true }),
                        });
                      }}
                      data-testid={`pricing-package-optional-${idx}`}
                    />
                    <span>{t('optionalRowToggle')}</span>
                  </label>
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Checkbox
                      checked={pkg.optional !== true || pkg.defaultSelected === true}
                      disabled={disabled || pkg.optional !== true}
                      onCheckedChange={(checked) => updatePackage(idx, { defaultSelected: Boolean(checked) })}
                      data-testid={`pricing-package-default-${idx}`}
                    />
                    <span>{t('defaultSelectedToggle')}</span>
                  </label>
                </>
              ) : (
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Checkbox
                    checked={pkg.defaultSelected === true}
                    disabled={disabled}
                    onCheckedChange={(checked) => setSingleDefaultPackage(idx, Boolean(checked))}
                    data-testid={`pricing-package-default-${idx}`}
                  />
                  <span>{t('defaultSelectedToggle')}</span>
                </label>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label className="text-xs font-medium text-muted-foreground">{t('addonsHeading')}</Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || config.addons.length >= SIGN_PRICING_TABLE_MAX_ADDONS}
            className="h-7 px-2 text-xs max-md:min-h-11"
            onClick={addAddon}
            data-testid="pricing-add-addon-btn"
          >
            + {t('addAddon')}
          </Button>
        </div>
        {config.addons.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('addonsEmptyHint')}</p>
        ) : (
          config.addons.map((addon, idx) => {
            const minQty = addon.minQty ?? 0;
            const maxQty = addon.allowQuantity ? (addon.maxQty ?? 10) : 1;
            const defaultQty = addon.defaultQty ?? 0;
            return (
              <div
                key={addon.id}
                className="space-y-1.5 rounded border border-border bg-background p-2"
                data-testid={`pricing-addon-row-${idx}`}
              >
                <div className="flex items-center gap-1.5">
                  <Input
                    type="text"
                    value={addon.name}
                    disabled={disabled}
                    maxLength={120}
                    placeholder={t('addonNamePlaceholder')}
                    className="h-8 flex-1 text-xs max-md:min-h-11"
                    onChange={(e) => updateAddon(idx, { name: e.target.value.slice(0, 120) })}
                    data-testid={`pricing-addon-name-${idx}`}
                  />
                  <Input
                    type="text"
                    inputMode="numeric"
                    value={addon.unitPrice}
                    disabled={disabled}
                    placeholder="1000000"
                    aria-label={t('unitPriceVndLabel')}
                    className="h-8 w-28 text-xs tabular-nums max-md:min-h-11"
                    onChange={(e) => updateAddon(idx, { unitPrice: sanitizeDecimalDigits(e.target.value) })}
                    data-testid={`pricing-addon-price-${idx}`}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    className="h-8 px-2 text-xs text-muted-foreground hover:text-destructive max-md:min-h-11 max-md:min-w-11"
                    onClick={() => removeAddon(idx)}
                    aria-label={t('removeAddon')}
                  >
                    ×
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Input
                    type="text"
                    value={addon.description ?? ''}
                    disabled={disabled}
                    maxLength={300}
                    placeholder={t('descriptionPlaceholder')}
                    aria-label={t('descriptionPlaceholder')}
                    className="h-7 min-w-0 flex-1 text-xs max-md:min-h-11"
                    onChange={(e) => updateAddon(idx, { description: e.target.value.slice(0, 300) })}
                    data-testid={`pricing-addon-desc-${idx}`}
                  />
                  <Input
                    type="text"
                    value={addon.unitLabel ?? ''}
                    disabled={disabled}
                    maxLength={32}
                    placeholder={t('unitLabelPlaceholder')}
                    aria-label={t('unitLabelAria')}
                    className="h-7 w-28 text-xs max-md:min-h-11"
                    onChange={(e) => updateAddon(idx, { unitLabel: e.target.value.slice(0, 32) })}
                    data-testid={`pricing-addon-unit-${idx}`}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Checkbox
                      checked={addon.allowQuantity === true}
                      disabled={disabled}
                      onCheckedChange={(checked) => {
                        const allow = Boolean(checked);
                        const nextMin = allow ? minQty : Math.min(minQty, 1);
                        const nextMax = allow ? Math.max(addon.maxQty ?? 10, nextMin, 2) : 1;
                        const nextDef = Math.min(nextMax, Math.max(nextMin, defaultQty));
                        updateAddon(idx, {
                          allowQuantity: allow,
                          minQty: nextMin,
                          maxQty: nextMax,
                          defaultQty: nextDef,
                        });
                      }}
                      data-testid={`pricing-addon-allow-qty-${idx}`}
                    />
                    <span>{t('allowQuantityToggle')}</span>
                  </label>
                  {addon.allowQuantity !== true ? (
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Checkbox
                        checked={defaultQty >= 1}
                        disabled={disabled}
                        onCheckedChange={(checked) => updateAddon(idx, { defaultQty: checked ? 1 : 0 })}
                        data-testid={`pricing-addon-default-toggle-${idx}`}
                      />
                      <span>{t('defaultSelectedToggle')}</span>
                    </label>
                  ) : null}
                </div>
                {addon.allowQuantity === true ? (
                  <div className="grid grid-cols-3 gap-1.5">
                    <label className="space-y-0.5 text-xs text-muted-foreground">
                      <span>{t('minQtyLabel')}</span>
                      <QtyDraftInput
                        value={minQty}
                        min={0}
                        max={SIGN_PRICING_TABLE_MAX_QTY}
                        disabled={disabled}
                        onCommit={(nextMin) => {
                          const nextMax = Math.max(1, maxQty, nextMin);
                          const nextDef = Math.min(nextMax, Math.max(nextMin, defaultQty));
                          updateAddon(idx, { minQty: nextMin, maxQty: nextMax, defaultQty: nextDef });
                        }}
                        testId={`pricing-addon-min-qty-${idx}`}
                      />
                    </label>
                    <label className="space-y-0.5 text-xs text-muted-foreground">
                      <span>{t('maxQtyLabel')}</span>
                      <QtyDraftInput
                        value={maxQty}
                        min={1}
                        max={SIGN_PRICING_TABLE_MAX_QTY}
                        disabled={disabled}
                        onCommit={(nextMax) => {
                          const nextMin = Math.min(minQty, nextMax);
                          const nextDef = Math.min(nextMax, Math.max(nextMin, defaultQty));
                          updateAddon(idx, { minQty: nextMin, maxQty: nextMax, defaultQty: nextDef });
                        }}
                        testId={`pricing-addon-max-qty-${idx}`}
                      />
                    </label>
                    <label className="space-y-0.5 text-xs text-muted-foreground">
                      <span>{t('defaultQtyLabel')}</span>
                      <QtyDraftInput
                        value={defaultQty}
                        min={minQty}
                        max={maxQty}
                        disabled={disabled}
                        onCommit={(nextDef) => updateAddon(idx, { defaultQty: nextDef })}
                        testId={`pricing-addon-default-qty-${idx}`}
                      />
                    </label>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
