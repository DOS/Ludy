// SPDX-License-Identifier: AGPL-3.0-only
// Recurring Customer Invoices & Scheduled Payment-Link Drafts panel (Wave 25-5; Refs #12904).
// Mounted inside Sales Invoices (/sales-invoices). Fail-closed on orgMatchesSlug, resets local state on
// [slug, legalEntityId], computes line totals with decimal.js (@ludy/l10n-vn) across VND and Global ISO 4217
// currencies, and only generates unissued drafts / pending payment-link drafts requiring human approval.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  RECURRING_INVOICE_FREQUENCIES,
  RECURRING_INVOICE_MAX_LINES,
  vietnamToday,
  type FinanceRecurringInvoiceGenerateDraftsResult,
  type RecurringInvoiceFrequency,
  type RecurringInvoiceGenerationStatus,
  type RecurringInvoiceTemplateView,
} from '@ludy/kernel-contract';
import { Decimal, money, normalizeVatRate, ratePercent, writtenVatRate } from '@ludy/l10n-vn';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { PartyCombobox } from '../party-combobox.tsx';
import { DataTable, Empty, ErrorText, LoadError, TableSkeleton } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';

const VN_VAT_RATES = ['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'] as const;
const INTL_VAT_RATES = ['0%', '5%', '7%', '8%', '9%', '10%', '15%', '20%', 'KCT'] as const;
const RECURRING_MONTH_RE = /^20\d{2}-(0[1-9]|1[0-2])$/;

export function isValidRecurringPeriodMonth(value: string): boolean {
  return RECURRING_MONTH_RE.test(value);
}

export function recurringCurrencyMinorUnits(currency: string): number {
  const code = currency.trim().toUpperCase();
  return CURRENCY_MINOR_UNITS[code] ?? 2;
}

export interface RecurringLineDraft {
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  vatRate: string;
}

export interface RecurringTemplatePreview {
  subtotal: string;
  vatAmount: string;
  total: string;
  valid: boolean;
}

/** Pure decimal.js line-total calculator across VND and Global ISO 4217 currencies. */
export function computeRecurringTemplatePreview(
  lines: readonly RecurringLineDraft[],
  currency: string,
  international = false,
): RecurringTemplatePreview {
  const scale = recurringCurrencyMinorUnits(currency);
  let subtotal = money(0);
  let vatTotal = money(0);
  let valid = lines.length > 0;

  for (const line of lines) {
    try {
      const qty = money(line.quantity.trim() || '0');
      const price = money(line.unitPrice.trim() || '0');
      const rawVat = line.vatRate.trim() || '0%';
      const vatRate = international
        ? (normalizeVatRate(rawVat) ?? writtenVatRate(rawVat))
        : normalizeVatRate(rawVat);
      if (!qty.isFinite() || qty.lte(0) || !price.isFinite() || price.lt(0) || !vatRate) {
        valid = false;
        continue;
      }
      const amount = qty.times(price).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      const vat = amount.times(ratePercent(vatRate)).dividedBy(100).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      subtotal = subtotal.plus(amount);
      vatTotal = vatTotal.plus(vat);
    } catch {
      valid = false;
    }
  }

  return {
    subtotal: subtotal.toFixed(scale),
    vatAmount: vatTotal.toFixed(scale),
    total: subtotal.plus(vatTotal).toFixed(scale),
    valid,
  };
}

interface TemplateFormState {
  id: string | null;
  partyId: string;
  label: string;
  frequency: RecurringInvoiceFrequency;
  dayOfMonth: string;
  currency: string;
  autoPaymentLink: boolean;
  active: boolean;
  lines: RecurringLineDraft[];
}

const blankLine = (isGlobalOrg: boolean): RecurringLineDraft => ({
  description: '',
  unit: '',
  quantity: '1',
  unitPrice: '',
  vatRate: isGlobalOrg ? '0%' : '10%',
});

const blankTemplateForm = (defaultCurrency: string, isGlobalOrg: boolean): TemplateFormState => ({
  id: null,
  partyId: '',
  label: '',
  frequency: 'monthly',
  dayOfMonth: '5',
  currency: defaultCurrency.toUpperCase() || 'VND',
  autoPaymentLink: false,
  active: true,
  lines: [blankLine(isGlobalOrg)],
});

const formFromTemplate = (tpl: RecurringInvoiceTemplateView): TemplateFormState => ({
  id: tpl.id,
  partyId: tpl.partyId,
  label: tpl.label,
  frequency: tpl.frequency,
  dayOfMonth: String(tpl.dayOfMonth),
  currency: tpl.currency,
  autoPaymentLink: tpl.autoPaymentLink,
  active: tpl.active,
  lines: tpl.lines.map((l) => ({
    description: l.description,
    unit: l.unit ?? '',
    quantity: l.quantity,
    unitPrice: l.unitPrice,
    vatRate: l.vatRate,
  })),
});

export interface RecurringInvoicesPanelProps {
  slug: string;
  legalEntityId: string | undefined;
  orgMatchesSlug: boolean;
  canManage: boolean;
  canGenerate: boolean;
  defaultCurrency: string;
  isGlobalOrg: boolean;
  onDraftsGenerated?: () => void;
  onOpenDraft?: (draftId: string) => void;
}

const STATUS_BADGE_VARIANT: Record<RecurringInvoiceGenerationStatus, 'default' | 'secondary' | 'outline'> = {
  not_generated: 'outline',
  draft: 'secondary',
  pending_approval: 'secondary',
  issued: 'default',
  rejected: 'outline',
};

export function RecurringInvoicesPanel({
  slug,
  legalEntityId,
  orgMatchesSlug,
  canManage,
  canGenerate,
  defaultCurrency,
  isGlobalOrg,
  onDraftsGenerated,
  onOpenDraft,
}: RecurringInvoicesPanelProps) {
  const t = useTranslations('salesInvoices.recurringPanel');
  const f = useFormat();
  const baseId = useId();
  const [month, setMonth] = useState<string>(() => vietnamToday().slice(0, 7));
  const [monthInput, setMonthInput] = useState<string>(() => month);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<TemplateFormState>(() => blankTemplateForm(defaultCurrency, isGlobalOrg));
  const [formError, setFormError] = useState<string | null>(null);
  const [removingTemplate, setRemovingTemplate] = useState<RecurringInvoiceTemplateView | null>(null);
  const [generateResult, setGenerateResult] = useState<FinanceRecurringInvoiceGenerateDraftsResult | null>(null);

  // Reset local form/selection state whenever org slug or legal entity changes.
  useEffect(() => {
    setFormOpen(false);
    setForm(blankTemplateForm(defaultCurrency, isGlobalOrg));
    setFormError(null);
    setRemovingTemplate(null);
    setGenerateResult(null);
    setMonthInput(month);
  }, [slug, legalEntityId, defaultCurrency, isGlobalOrg]);

  const templatesQuery = useQuery({
    ...orpc.financeRecurringInvoices.templatesList.queryOptions({
      input: {
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: orgMatchesSlug,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.financeRecurringInvoices.key() });
  };

  const saveMutation = useMutation({
    mutationFn: async (state: TemplateFormState) => {
      if (!orgMatchesSlug) throw new Error('Organization mismatch');
      const day = Number.parseInt(state.dayOfMonth, 10);
      if (!Number.isInteger(day) || day < 1 || day > 31) {
        throw new Error(t('errors.invalidDay'));
      }
      if (!state.partyId) {
        throw new Error(t('errors.customerRequired'));
      }
      if (!state.label.trim()) {
        throw new Error(t('errors.labelRequired'));
      }
      return client.financeRecurringInvoices.templateSet({
        ...(state.id ? { id: state.id } : {}),
        ...(legalEntityId ? { legalEntityId } : {}),
        partyId: state.partyId,
        label: state.label.trim(),
        frequency: state.frequency,
        dayOfMonth: day,
        currency: state.currency.toUpperCase(),
        autoPaymentLink: state.autoPaymentLink,
        active: state.active,
        lines: state.lines.map((line) => ({
          description: line.description.trim(),
          unit: line.unit.trim() === '' ? null : line.unit.trim(),
          quantity: line.quantity.trim(),
          unitPrice: line.unitPrice.trim(),
          vatRate: line.vatRate.trim(),
        })),
      });
    },
    onSuccess: () => {
      setFormOpen(false);
      setForm(blankTemplateForm(defaultCurrency, isGlobalOrg));
      setFormError(null);
      invalidate();
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const toggleActiveMutation = useMutation({
    mutationFn: async (tpl: RecurringInvoiceTemplateView) => {
      if (!orgMatchesSlug) throw new Error('Organization mismatch');
      return client.financeRecurringInvoices.templateSet({
        id: tpl.id,
        legalEntityId: tpl.legalEntityId,
        partyId: tpl.partyId,
        label: tpl.label,
        frequency: tpl.frequency,
        dayOfMonth: tpl.dayOfMonth,
        currency: tpl.currency,
        autoPaymentLink: tpl.autoPaymentLink,
        active: !tpl.active,
        lines: tpl.lines.map((l) => ({
          description: l.description,
          unit: l.unit,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          vatRate: l.vatRate,
        })),
      });
    },
    onSuccess: () => {
      invalidate();
    },
  });

  const removeMutation = useMutation({
    mutationFn: async (id: string) => {
      if (!orgMatchesSlug) throw new Error('Organization mismatch');
      return client.financeRecurringInvoices.templateRemove({
        id,
        ...(legalEntityId ? { legalEntityId } : {}),
      });
    },
    onSuccess: () => {
      setRemovingTemplate(null);
      invalidate();
    },
  });

  const generateMutation = useMutation({
    mutationFn: async (templateIds?: string[]) => {
      if (!orgMatchesSlug) throw new Error('Organization mismatch');
      return client.financeRecurringInvoices.generateDrafts({
        month,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(templateIds && templateIds.length > 0 ? { templateIds } : {}),
      });
    },
    onSuccess: (res) => {
      setGenerateResult(res);
      invalidate();
      if (res.created.length > 0) {
        onDraftsGenerated?.();
      }
    },
  });

  const templates = templatesQuery.data?.templates ?? [];
  const pendingDueCount = useMemo(
    () =>
      templates.filter(
        (tpl) => tpl.active && tpl.dueInPeriod && tpl.generationStatus === 'not_generated',
      ).length,
    [templates],
  );

  const preview = useMemo(
    () => computeRecurringTemplatePreview(form.lines, form.currency, isGlobalOrg),
    [form.lines, form.currency, isGlobalOrg],
  );

  const vatOptions = isGlobalOrg ? INTL_VAT_RATES : VN_VAT_RATES;
  const currencyOptions = useMemo(() => {
    const code = defaultCurrency.trim().toUpperCase() || 'VND';
    const list: string[] = [code];
    if (form.currency && !list.includes(form.currency)) list.push(form.currency);
    return list;
  }, [defaultCurrency, form.currency]);

  const openCreateForm = () => {
    setForm(blankTemplateForm(defaultCurrency, isGlobalOrg));
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (tpl: RecurringInvoiceTemplateView) => {
    setForm(formFromTemplate(tpl));
    setFormError(null);
    setFormOpen(true);
  };

  const updateLine = (index: number, patch: Partial<RecurringLineDraft>) => {
    setForm((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }));
  };

  const addLine = () => {
    setForm((prev) => {
      if (prev.lines.length >= RECURRING_INVOICE_MAX_LINES) return prev;
      return { ...prev, lines: [...prev.lines, blankLine(isGlobalOrg)] };
    });
  };

  const removeLine = (index: number) => {
    setForm((prev) => {
      if (prev.lines.length <= 1) return prev;
      return { ...prev, lines: prev.lines.filter((_, i) => i !== index) };
    });
  };

  return (
    <Card className="mb-4 overflow-hidden gap-0 py-0" data-testid="recurring-invoices-panel">
      <CardHeader className="flex flex-col gap-3 border-b py-3 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0 space-y-1">
          <CardTitle className="break-words text-sm font-medium">{t('title')}</CardTitle>
          <p className="break-words text-xs text-muted-foreground">{t('safetyNotice')}</p>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Label htmlFor={`${baseId}-month`} className="shrink-0 text-xs text-muted-foreground">
              {t('periodLabel')}
            </Label>
            <Input
              id={`${baseId}-month`}
              type="month"
              value={monthInput}
              onChange={(e) => {
                const next = e.target.value;
                setMonthInput(next);
                if (isValidRecurringPeriodMonth(next)) {
                  setMonth(next);
                  setGenerateResult(null);
                }
              }}
              onBlur={() => {
                if (!isValidRecurringPeriodMonth(monthInput)) {
                  setMonthInput(month);
                }
              }}
              className="min-h-11 w-full tabular-nums sm:w-40"
              data-testid="recurring-invoices-month"
            />
          </div>
          {canGenerate && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={!orgMatchesSlug || generateMutation.isPending || pendingDueCount === 0}
              loading={generateMutation.isPending}
              onClick={() => generateMutation.mutate(undefined)}
              data-testid="recurring-invoices-generate-all"
            >
              {t('generateAll', { count: pendingDueCount })}
            </Button>
          )}
          {canManage && (
            <Button
              type="button"
              className="min-h-11"
              disabled={!orgMatchesSlug || formOpen}
              onClick={openCreateForm}
              data-testid="recurring-invoices-new"
            >
              {t('addTemplate')}
            </Button>
          )}
        </div>
      </CardHeader>

      {generateResult && (
        <div className="border-b px-4 py-3" role="status" aria-live="polite" data-testid="recurring-invoices-generate-result">
          <Alert>
            <AlertDescription>
              <div>
                {t('generateSummary', {
                  created: generateResult.created.length,
                  skipped: generateResult.skipped.length,
                  failed: generateResult.failed.length,
                })}
              </div>
              {generateResult.failed.length > 0 && (
                <ul className="mt-1 list-disc pl-4 text-xs">
                  {generateResult.failed.map((item) => (
                    <li key={item.templateId}>{item.message}</li>
                  ))}
                </ul>
              )}
            </AlertDescription>
          </Alert>
        </div>
      )}

      {(generateMutation.error || toggleActiveMutation.error || removeMutation.error) && (
        <div className="border-b px-4 py-2">
          {generateMutation.error && <ErrorText>{errorMessage(generateMutation.error)}</ErrorText>}
          {toggleActiveMutation.error && <ErrorText>{errorMessage(toggleActiveMutation.error)}</ErrorText>}
          {removeMutation.error && <ErrorText>{errorMessage(removeMutation.error)}</ErrorText>}
        </div>
      )}

      {formOpen && canManage && (
        <form
          className="space-y-4 border-b bg-muted/20 p-4"
          data-testid="recurring-invoices-form"
          onSubmit={(e) => {
            e.preventDefault();
            setFormError(null);
            saveMutation.mutate(form);
          }}
        >
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-label`}>{t('fields.label')}</Label>
              <Input
                id={`${baseId}-label`}
                value={form.label}
                maxLength={120}
                required
                placeholder={t('fields.labelPlaceholder')}
                className="min-h-11"
                onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))}
                data-testid="recurring-invoice-label"
              />
            </div>

            <div className="min-w-0 space-y-1">
              <Label htmlFor={`${baseId}-customer`}>{t('fields.customer')}</Label>
              <PartyCombobox
                key={`${slug}:${legalEntityId ?? 'default'}`}
                value={form.partyId}
                onChange={(partyId) => setForm((prev) => ({ ...prev, partyId }))}
                noneLabel={t('fields.customerChoose')}
                enabled={orgMatchesSlug && formOpen}
                inputProps={{
                  id: `${baseId}-customer`,
                  required: true,
                  className: 'mt-0 min-h-11 focus-visible:ring-2 focus-visible:ring-ring',
                }}
                testId="recurring-invoice-customer"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${baseId}-frequency`}>{t('fields.frequency')}</Label>
              <NativeSelect
                id={`${baseId}-frequency`}
                value={form.frequency}
                className="min-h-11"
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, frequency: e.target.value as RecurringInvoiceFrequency }))
                }
                data-testid="recurring-invoice-frequency"
              >
                {RECURRING_INVOICE_FREQUENCIES.map((freq) => (
                  <NativeSelectOption key={freq} value={freq}>
                    {t(`frequencies.${freq}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-day`}>{t('fields.dayOfMonth')}</Label>
                <Input
                  id={`${baseId}-day`}
                  type="number"
                  min={1}
                  max={31}
                  required
                  value={form.dayOfMonth}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => setForm((prev) => ({ ...prev, dayOfMonth: e.target.value }))}
                  data-testid="recurring-invoice-day"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${baseId}-currency`}>{t('fields.currency')}</Label>
                <NativeSelect
                  id={`${baseId}-currency`}
                  value={form.currency}
                  className="min-h-11"
                  onChange={(e) => setForm((prev) => ({ ...prev, currency: e.target.value }))}
                  data-testid="recurring-invoice-currency"
                >
                  {currencyOptions.map((code) => (
                    <NativeSelectOption key={code} value={code}>
                      {code}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">{t('fields.lines')}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={form.lines.length >= RECURRING_INVOICE_MAX_LINES}
                onClick={addLine}
                data-testid="recurring-invoice-add-line"
              >
                {t('fields.addLine')}
              </Button>
            </div>

            {form.lines.map((line, idx) => (
              <div
                key={idx}
                className="grid grid-cols-1 gap-2 rounded-md border border-border bg-background p-3 md:grid-cols-12"
                data-testid={`recurring-invoice-line-${idx}`}
              >
                <div className="space-y-1 md:col-span-4">
                  <Label htmlFor={`${baseId}-line-desc-${idx}`}>{t('fields.lineDescription')}</Label>
                  <Input
                    id={`${baseId}-line-desc-${idx}`}
                    value={line.description}
                    required
                    className="min-h-11"
                    onChange={(e) => updateLine(idx, { description: e.target.value })}
                  />
                </div>
                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor={`${baseId}-line-qty-${idx}`}>{t('fields.lineQuantity')}</Label>
                  <Input
                    id={`${baseId}-line-qty-${idx}`}
                    inputMode="decimal"
                    value={line.quantity}
                    required
                    className="min-h-11 text-right tabular-nums"
                    onChange={(e) => updateLine(idx, { quantity: e.target.value })}
                  />
                </div>
                <div className="space-y-1 md:col-span-3">
                  <Label htmlFor={`${baseId}-line-price-${idx}`}>{t('fields.lineUnitPrice')}</Label>
                  <Input
                    id={`${baseId}-line-price-${idx}`}
                    inputMode="decimal"
                    value={line.unitPrice}
                    required
                    className="min-h-11 text-right tabular-nums"
                    onChange={(e) => updateLine(idx, { unitPrice: e.target.value })}
                  />
                </div>
                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor={`${baseId}-line-vat-${idx}`}>{t('fields.lineVatRate')}</Label>
                  <NativeSelect
                    id={`${baseId}-line-vat-${idx}`}
                    value={line.vatRate}
                    className="min-h-11"
                    onChange={(e) => updateLine(idx, { vatRate: e.target.value })}
                  >
                    {vatOptions.map((rate) => (
                      <NativeSelectOption key={rate} value={rate}>
                        {rate}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="flex items-end justify-end md:col-span-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11"
                    disabled={form.lines.length <= 1}
                    onClick={() => removeLine(idx)}
                  >
                    {t('fields.removeLine')}
                  </Button>
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2">
                <Checkbox
                  id={`${baseId}-autopay`}
                  checked={form.autoPaymentLink}
                  onCheckedChange={(checked) =>
                    setForm((prev) => ({ ...prev, autoPaymentLink: checked === true }))
                  }
                  data-testid="recurring-invoice-auto-payment-link"
                />
                <Label htmlFor={`${baseId}-autopay`} className="text-xs">
                  {t('fields.autoPaymentLink')}
                </Label>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox
                  id={`${baseId}-active`}
                  checked={form.active}
                  onCheckedChange={(checked) => setForm((prev) => ({ ...prev, active: checked === true }))}
                  data-testid="recurring-invoice-active"
                />
                <Label htmlFor={`${baseId}-active`} className="text-xs">
                  {t('fields.active')}
                </Label>
              </div>
            </div>

            <dl
              className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs"
              data-testid="recurring-invoice-preview-totals"
            >
              <div className="flex items-baseline gap-1">
                <dt className="text-muted-foreground">{t('preview.subtotal')}:</dt>
                <dd className="tabular-nums font-medium">{f.money(preview.subtotal, form.currency)}</dd>
              </div>
              <div className="flex items-baseline gap-1">
                <dt className="text-muted-foreground">{t('preview.vat')}:</dt>
                <dd className="tabular-nums font-medium">{f.money(preview.vatAmount, form.currency)}</dd>
              </div>
              <div className="flex items-baseline gap-1">
                <dt className="text-muted-foreground">{t('preview.total')}:</dt>
                <dd className="tabular-nums font-semibold text-foreground">{f.money(preview.total, form.currency)}</dd>
              </div>
            </dl>
          </div>

          {formError && <ErrorText>{formError}</ErrorText>}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setFormOpen(false);
                setFormError(null);
              }}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={!orgMatchesSlug || saveMutation.isPending || !preview.valid}
              loading={saveMutation.isPending}
              data-testid="recurring-invoice-save"
            >
              {form.id ? t('actions.saveChanges') : t('actions.create')}
            </Button>
          </div>
        </form>
      )}

      {!orgMatchesSlug || templatesQuery.isPending ? (
        <div className="p-4">
          <TableSkeleton columns={5} rows={3} rowClassName="min-h-11 py-2" />
        </div>
      ) : templatesQuery.error ? (
        <div className="p-4">
          <LoadError
            error={templatesQuery.error}
            refetch={templatesQuery.refetch}
            isFetching={templatesQuery.isFetching}
          />
        </div>
      ) : templates.length === 0 ? (
        <div className="p-4">
          <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
        </div>
      ) : (
        <div className="accounting-table-region [&>div]:rounded-none [&>div]:border-0">
          <DataTable
            stacked
            head={[t('columns.template'), t('columns.schedule'), t('columns.total'), t('columns.status'), '']}
            numeric={[2]}
          >
            {templates.map((tpl) => (
              <TableRow key={tpl.id} data-testid="recurring-invoice-row">
                <TableCell data-label={t('columns.template')} className="min-w-0">
                  <div className="break-words font-medium text-foreground">{tpl.label}</div>
                  {tpl.partyName && <div className="break-words text-xs text-muted-foreground">{tpl.partyName}</div>}
                </TableCell>
                <TableCell data-label={t('columns.schedule')} className="tabular-nums text-xs">
                  <div>
                    {t(`frequencies.${tpl.frequency}`)} · {t('dayLabel', { day: tpl.dayOfMonth })}
                  </div>
                  <div className="text-muted-foreground">{f.date(tpl.invoiceDate)}</div>
                </TableCell>
                <TableCell data-label={t('columns.total')} className="text-right tabular-nums">
                  <div className="whitespace-nowrap font-medium">{f.money(tpl.total, tpl.currency)}</div>
                  {tpl.autoPaymentLink && (
                    <Badge variant="outline" className="mt-1 text-xs">
                      {t('paymentLinkBadge')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell data-label={t('columns.status')}>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant={STATUS_BADGE_VARIANT[tpl.generationStatus]}>
                      {t(`statuses.${tpl.generationStatus}`)}
                    </Badge>
                    {!tpl.active && <Badge variant="outline">{t('inactiveBadge')}</Badge>}
                  </div>
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex flex-wrap items-center justify-end gap-1">
                    {tpl.einvoiceDraftId && onOpenDraft && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11"
                        onClick={() => onOpenDraft(tpl.einvoiceDraftId as string)}
                        data-testid="recurring-invoice-open-draft"
                      >
                        {t('actions.openDraft')}
                      </Button>
                    )}
                    {canGenerate && tpl.active && tpl.dueInPeriod && tpl.generationStatus === 'not_generated' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11"
                        disabled={!orgMatchesSlug || generateMutation.isPending}
                        onClick={() => generateMutation.mutate([tpl.id])}
                        data-testid="recurring-invoice-generate-one"
                      >
                        {t('actions.generateOne')}
                      </Button>
                    )}
                    {canManage && (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11"
                          disabled={!orgMatchesSlug || toggleActiveMutation.isPending}
                          onClick={() => toggleActiveMutation.mutate(tpl)}
                        >
                          {tpl.active ? t('actions.deactivate') : t('actions.activate')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11"
                          disabled={!orgMatchesSlug || formOpen}
                          onClick={() => openEditForm(tpl)}
                        >
                          {t('actions.edit')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11"
                          disabled={!orgMatchesSlug || removeMutation.isPending}
                          onClick={() => setRemovingTemplate(tpl)}
                        >
                          {t('actions.remove')}
                        </Button>
                      </>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        </div>
      )}

      <ConfirmDialog
        open={removingTemplate !== null}
        onOpenChange={(open) => {
          if (!open) setRemovingTemplate(null);
        }}
        title={t('confirmRemoveTitle')}
        description={t('confirmRemoveBody', { label: removingTemplate?.label ?? '' })}
        confirm={t('actions.remove')}
        cancel={t('actions.cancel')}
        destructive
        disabled={removeMutation.isPending}
        onConfirm={() => {
          if (removingTemplate) removeMutation.mutate(removingTemplate.id);
        }}
      />
    </Card>
  );
}
