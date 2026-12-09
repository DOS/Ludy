// SPDX-License-Identifier: AGPL-3.0-only
// Compact sender configuration editor for eSign interactive pricing table fields (Slice 19, #7723).
import { useTranslations } from 'use-intl';
import {
  SIGN_PRICING_TABLE_MAX_ADDONS,
  SIGN_PRICING_TABLE_MAX_PACKAGES,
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

function sanitizeDecimalDigits(raw: string): string {
  const cleaned = raw.replace(/[^0-9.]/g, '');
  const parts = cleaned.split('.');
  if (parts.length <= 1) return cleaned.slice(0, 15) || '0';
  return `${parts[0]!.slice(0, 15) || '0'}.${parts[1]!.slice(0, 4)}`;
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
      vatRate: typeof value.vatRate === 'string' ? value.vatRate : '10',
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

  const updatePackage = (index: number, patch: Partial<SignPricingTablePackage>) => {
    const nextPackages = config.packages.map((pkg, idx) => (idx === index ? { ...pkg, ...patch } : pkg));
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
    const nextAddons = config.addons.map((addon, idx) => (idx === index ? { ...addon, ...patch } : addon));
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
              className="h-6 px-2 text-xs tabular-nums max-md:min-h-11"
              onClick={() => onChange({ ...config, vatRate: rate })}
              data-testid={`pricing-vat-preset-${rate}`}
            >
              {rate}%
            </Button>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label className="text-xs font-medium text-muted-foreground">{t('packagesHeading')}</Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled || config.packages.length >= SIGN_PRICING_TABLE_MAX_PACKAGES}
            className="h-7 px-2 text-xs max-md:min-h-11"
            onClick={addPackage}
            data-testid="pricing-add-package-btn"
          >
            + {t('addPackage')}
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
                placeholder={t('packageNamePlaceholder')}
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
                className="h-8 w-28 font-mono text-xs tabular-nums max-md:min-h-11"
                onChange={(e) => updatePackage(idx, { unitPrice: sanitizeDecimalDigits(e.target.value) })}
                data-testid={`pricing-package-price-${idx}`}
              />
              {config.packages.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  className="h-8 px-2 text-xs text-muted-foreground hover:text-destructive max-md:min-h-11"
                  onClick={() => removePackage(idx)}
                  aria-label={t('removePackage')}
                >
                  ×
                </Button>
              ) : null}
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
          config.addons.map((addon, idx) => (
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
                  className="h-8 w-28 font-mono text-xs tabular-nums max-md:min-h-11"
                  onChange={(e) => updateAddon(idx, { unitPrice: sanitizeDecimalDigits(e.target.value) })}
                  data-testid={`pricing-addon-price-${idx}`}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  className="h-8 px-2 text-xs text-muted-foreground hover:text-destructive max-md:min-h-11"
                  onClick={() => removeAddon(idx)}
                  aria-label={t('removeAddon')}
                >
                  ×
                </Button>
              </div>
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={addon.allowQuantity === true}
                  disabled={disabled}
                  onCheckedChange={(checked) => {
                    const allow = Boolean(checked);
                    updateAddon(idx, {
                      allowQuantity: allow,
                      minQty: 0,
                      maxQty: allow ? Math.max(addon.maxQty ?? 10, 2) : 1,
                      defaultQty: 0,
                    });
                  }}
                />
                <span>{t('allowQuantityToggle')}</span>
              </label>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
