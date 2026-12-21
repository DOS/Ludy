// SPDX-License-Identifier: AGPL-3.0-only
// Dynamic multi-line .docx quote table editor for eSign template instantiation (#6722):
// supports adding, editing, and removing up to 100 rows with decimal.js live totals preview
// (zero JS floating-point arithmetic; server recalculates authoritative totals on instantiate).
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import { CURRENCY_MINOR_UNITS, SIGN_QUOTE_TABLE_MAX_ROWS, type SignQuoteTableRowInput } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';

const DECIMAL_INPUT_RE = /^\d{1,16}(?:\.\d{1,4})?$/;
const HUNDRED = new Decimal(100);
type DecimalInstance = InstanceType<typeof Decimal>;

export function hasQuoteTableMergeVariables(mergeVariables: readonly string[]): boolean {
  return mergeVariables.some((v) => v.startsWith('items.'));
}

export function createEmptyQuoteRow(): SignQuoteTableRowInput {
  return {
    description: '',
    unit: '',
    quantity: '1',
    unitPrice: '0',
    discountPercent: '0',
    vatRate: '10',
  };
}

function parsePreviewDecimal(raw: string | undefined, fallback: string): DecimalInstance {
  const normalized = (raw ?? '').trim().replace(/\s+/g, '').replace(',', '.');
  if (!normalized || !DECIMAL_INPUT_RE.test(normalized)) {
    return new Decimal(fallback);
  }
  try {
    const value = new Decimal(normalized);
    return value.isFinite() ? value : new Decimal(fallback);
  } catch {
    return new Decimal(fallback);
  }
}

function formatQuoteAmount(value: DecimalInstance, scale: number, currency: string): string {
  const fixed = value.toFixed(scale);
  const dotIdx = fixed.indexOf('.');
  const whole = dotIdx === -1 ? fixed : fixed.slice(0, dotIdx);
  const frac = dotIdx === -1 ? '' : fixed.slice(dotIdx + 1);
  if (currency === 'VND') {
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return frac.length > 0 ? `${grouped},${frac}` : grouped;
  }
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac.length > 0 ? `${grouped}.${frac}` : grouped;
}

interface SignQuoteTableEditorProps {
  rows: readonly SignQuoteTableRowInput[];
  currency?: string | undefined;
  disabled?: boolean | undefined;
  aiSuggested?: boolean | undefined;
  onChangeRows: (next: SignQuoteTableRowInput[]) => void;
}

export function SignQuoteTableEditor({
  rows,
  currency = 'VND',
  disabled = false,
  aiSuggested = false,
  onChangeRows,
}: SignQuoteTableEditorProps) {
  const t = useTranslations('sign.templates.quoteTable');
  const normalizedCurrency = currency.trim().toUpperCase() || 'VND';
  const scale = CURRENCY_MINOR_UNITS[normalizedCurrency] ?? 2;

  const preview = useMemo(() => {
    let subtotalAcc = new Decimal(0);
    let vatAcc = new Decimal(0);
    const lineTotals: string[] = [];

    for (const row of rows) {
      const qty = parsePreviewDecimal(row.quantity, '0');
      const unitPrice = parsePreviewDecimal(row.unitPrice, '0');
      const discountRaw = parsePreviewDecimal(row.discountPercent, '0');
      const discountPct = discountRaw.gt(HUNDRED) ? HUNDRED : discountRaw;
      const vatRaw = parsePreviewDecimal(row.vatRate, '0');
      const vatPct = vatRaw.gt(HUNDRED) ? HUNDRED : vatRaw;

      const gross = qty.mul(unitPrice);
      const discount = gross.mul(discountPct).div(HUNDRED);
      const lineSubtotal = gross.sub(discount).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      const lineVat = lineSubtotal.mul(vatPct).div(HUNDRED).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      const lineTotal = lineSubtotal.add(lineVat).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);

      subtotalAcc = subtotalAcc.add(lineSubtotal);
      vatAcc = vatAcc.add(lineVat);
      lineTotals.push(formatQuoteAmount(lineTotal, scale, normalizedCurrency));
    }

    const subtotal = subtotalAcc.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const vatAmount = vatAcc.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const grandTotal = subtotal.add(vatAmount).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);

    return {
      lineTotals,
      subtotalDisplay: formatQuoteAmount(subtotal, scale, normalizedCurrency),
      vatDisplay: formatQuoteAmount(vatAmount, scale, normalizedCurrency),
      grandTotalDisplay: formatQuoteAmount(grandTotal, scale, normalizedCurrency),
    };
  }, [rows, scale, normalizedCurrency]);

  const updateRow = (idx: number, patch: Partial<SignQuoteTableRowInput>) => {
    if (disabled) return;
    onChangeRows(rows.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const addRow = () => {
    if (disabled || rows.length >= SIGN_QUOTE_TABLE_MAX_ROWS) return;
    onChangeRows([...rows, createEmptyQuoteRow()]);
  };

  const removeRow = (idx: number) => {
    if (disabled) return;
    onChangeRows(rows.filter((_, i) => i !== idx));
  };

  return (
    <div className="space-y-3 rounded-md border border-border bg-card p-3" data-testid="sign-quote-table-editor">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-medium text-foreground">
              {t('title', { count: String(rows.length), max: String(SIGN_QUOTE_TABLE_MAX_ROWS) })}
            </p>
            {aiSuggested ? (
              <Badge variant="secondary" data-testid="quote-table-ai-badge">
                {t('aiSuggestedBadge')}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">{t('hint')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11"
          disabled={disabled || rows.length >= SIGN_QUOTE_TABLE_MAX_ROWS}
          onClick={addRow}
          data-testid="quote-table-add-row-btn"
        >
          {t('addRowButton')}
        </Button>
      </div>

      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-border bg-muted/20 p-3 text-xs text-muted-foreground">
          {t('emptyHint')}
        </p>
      ) : (
        <div className="space-y-2.5">
          {rows.map((row, idx) => {
            const descId = `sign-quote-row-desc-${idx}`;
            const unitId = `sign-quote-row-unit-${idx}`;
            const qtyId = `sign-quote-row-qty-${idx}`;
            const priceId = `sign-quote-row-price-${idx}`;
            const discId = `sign-quote-row-discount-${idx}`;
            const vatId = `sign-quote-row-vat-${idx}`;
            return (
              <div
                key={idx}
                className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5"
                data-testid={`quote-table-row-${idx}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('rowHeading', { index: String(idx + 1) })}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="font-sans text-xs tabular-nums whitespace-nowrap text-muted-foreground" data-testid={`quote-row-${idx}-line-total`}>
                      {preview.lineTotals[idx]} {normalizedCurrency}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11"
                      disabled={disabled}
                      onClick={() => removeRow(idx)}
                      aria-label={t('removeRowAria', { index: String(idx + 1) })}
                      data-testid={`quote-table-remove-row-${idx}`}
                    >
                      {t('removeRowButton')}
                    </Button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor={descId}>{t('descriptionLabel')}</Label>
                    <Input
                      id={descId}
                      required
                      maxLength={300}
                      className="min-h-11"
                      disabled={disabled}
                      placeholder={t('descriptionPlaceholder')}
                      value={row.description}
                      onChange={(e) => updateRow(idx, { description: e.target.value })}
                      data-testid={`quote-row-${idx}-description`}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={unitId}>{t('unitLabel')}</Label>
                    <Input
                      id={unitId}
                      maxLength={40}
                      className="min-h-11"
                      disabled={disabled}
                      placeholder={t('unitPlaceholder')}
                      value={row.unit ?? ''}
                      onChange={(e) => updateRow(idx, { unit: e.target.value })}
                      data-testid={`quote-row-${idx}-unit`}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div className="space-y-1">
                    <Label htmlFor={qtyId}>{t('quantityLabel')}</Label>
                    <Input
                      id={qtyId}
                      required
                      inputMode="decimal"
                      className="min-h-11"
                      disabled={disabled}
                      value={row.quantity}
                      onChange={(e) => updateRow(idx, { quantity: e.target.value })}
                      data-testid={`quote-row-${idx}-quantity`}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={priceId}>{t('unitPriceLabel')}</Label>
                    <Input
                      id={priceId}
                      required
                      inputMode="decimal"
                      className="min-h-11"
                      disabled={disabled}
                      value={row.unitPrice}
                      onChange={(e) => updateRow(idx, { unitPrice: e.target.value })}
                      data-testid={`quote-row-${idx}-unit-price`}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={discId}>{t('discountLabel')}</Label>
                    <Input
                      id={discId}
                      inputMode="decimal"
                      className="min-h-11"
                      disabled={disabled}
                      value={row.discountPercent ?? '0'}
                      onChange={(e) => updateRow(idx, { discountPercent: e.target.value })}
                      data-testid={`quote-row-${idx}-discount`}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={vatId}>{t('vatLabel')}</Label>
                    <Input
                      id={vatId}
                      inputMode="decimal"
                      className="min-h-11"
                      disabled={disabled}
                      value={row.vatRate ?? '0'}
                      onChange={(e) => updateRow(idx, { vatRate: e.target.value })}
                      data-testid={`quote-row-${idx}-vat`}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div
        className="space-y-1 rounded-md border border-border bg-muted/30 p-2.5 text-xs"
        data-testid="quote-table-totals"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{t('subtotalLabel')}</span>
          <span className="font-sans font-medium tabular-nums whitespace-nowrap text-foreground" data-testid="quote-table-subtotal">
            {preview.subtotalDisplay} {normalizedCurrency}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{t('vatTotalLabel')}</span>
          <span className="font-sans font-medium tabular-nums whitespace-nowrap text-foreground" data-testid="quote-table-vat">
            {preview.vatDisplay} {normalizedCurrency}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-border pt-1.5">
          <span className="font-semibold text-foreground">{t('grandTotalLabel')}</span>
          <span className="font-sans text-sm font-semibold tabular-nums whitespace-nowrap text-foreground" data-testid="quote-table-grand-total">
            {preview.grandTotalDisplay} {normalizedCurrency}
          </span>
        </div>
        <p className="pt-1 text-xs text-muted-foreground">{t('serverAuthoritativeNote')}</p>
      </div>
    </div>
  );
}
