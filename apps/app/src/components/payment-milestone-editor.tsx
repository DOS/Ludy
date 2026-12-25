// SPDX-License-Identifier: AGPL-3.0-only
// Reusable split-milestone & deposit payment schedule editor for Quote drafts and Sales Orders (#12627, Wave H1).
// - Default off (single 100% payment unchanged); 1-click presets 50/50, 30/40/30, 50/30/20 or custom 2..4 tranches.
// - All monetary splits use decimal.js (@ludy/l10n-vn money()) with remainder assigned to the final tranche.
// - Accessible keyboard controls, explicit labels, and >= 44px touch targets on mobile.
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  MILESTONE_DUE_KINDS,
  MILESTONE_MAX_COUNT,
  MILESTONE_MIN_COUNT,
  MILESTONE_PRESET_KEYS,
  MILESTONE_PRESET_PERCENTS,
  type MilestoneDueKind,
  type MilestonePresetKey,
  type QuotePaymentMilestone,
  type QuotePaymentMilestoneInput,
  type SalesOrderPaymentMilestone,
  type SalesOrderPaymentMilestoneInput,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText } from './ui.tsx';

interface DraftMilestoneRow {
  label: string;
  percent: string;
  amount: string;
  dueKind: MilestoneDueKind;
  dueDays: string;
  dueDate: string;
}

function minorUnits(currency: string): number {
  return CURRENCY_MINOR_UNITS[currency.trim().toUpperCase()] ?? 2;
}

function splitTotalByPercents(totalStr: string, percents: readonly number[], currency: string): string[] {
  const scale = minorUnits(currency);
  const total = money(totalStr);
  let running = money('0');
  const out: string[] = [];
  for (let i = 0; i < percents.length - 1; i += 1) {
    const share = total.times(percents[i]!).dividedBy(100).toDecimalPlaces(scale);
    running = running.plus(share);
    out.push(share.toFixed());
  }
  out.push(total.minus(running).toDecimalPlaces(scale).toFixed());
  return out;
}

function defaultLabel(index: number, count: number, locale: string): string {
  if (locale === 'en') {
    if (index === 0) return 'Deposit';
    if (index === count - 1) return 'Final balance';
    return `Installment ${index + 1}`;
  }
  if (index === 0) return 'Đặt cọc';
  if (index === count - 1) return 'Thanh toán đợt cuối';
  return `Đợt ${index + 1}`;
}

function buildPresetRows(preset: MilestonePresetKey, total: string, currency: string, locale: string): DraftMilestoneRow[] {
  const percents = MILESTONE_PRESET_PERCENTS[preset];
  const amounts = splitTotalByPercents(total, percents, currency);
  return percents.map((pct, idx) => ({
    label: defaultLabel(idx, percents.length, locale),
    percent: String(pct),
    amount: amounts[idx] ?? '0',
    dueKind: idx === 0 ? 'on_acceptance' : 'days_after_order',
    dueDays: idx === 0 ? '' : String(idx * 7),
    dueDate: '',
  }));
}

function fromQuoteMilestones(items: readonly QuotePaymentMilestone[]): DraftMilestoneRow[] {
  return items.map((m) => ({
    label: m.label,
    percent: m.percent ?? '',
    amount: m.amount,
    dueKind: m.dueKind,
    dueDays: m.dueDays !== null ? String(m.dueDays) : '',
    dueDate: m.dueDate ?? '',
  }));
}

function fromOrderMilestones(items: readonly SalesOrderPaymentMilestone[]): DraftMilestoneRow[] {
  return items.map((m) => ({
    label: m.label,
    percent: m.percent ?? '',
    amount: m.amount,
    dueKind: 'fixed_date',
    dueDays: '',
    dueDate: m.dueDate ?? '',
  }));
}

interface BaseProps {
  total: string;
  currency: string;
  disabled?: boolean;
  saving?: boolean;
  error?: string | null;
  testIdPrefix?: string;
}

type PaymentMilestoneEditorProps =
  | (BaseProps & {
      mode: 'quote';
      existing: readonly QuotePaymentMilestone[];
      onSave: (milestones: QuotePaymentMilestoneInput[]) => void;
    })
  | (BaseProps & {
      mode: 'order';
      existing: readonly SalesOrderPaymentMilestone[];
      onSave: (milestones: SalesOrderPaymentMilestoneInput[]) => void;
    });

export function PaymentMilestoneEditor(props: PaymentMilestoneEditorProps) {
  const { total, currency, disabled = false, saving = false, error = null, testIdPrefix = 'milestone' } = props;
  const t = useTranslations('quotes.orders.milestones');
  const { locale } = useLocaleSetting();

  const initialRows = useMemo(
    () => (props.mode === 'quote' ? fromQuoteMilestones(props.existing) : fromOrderMilestones(props.existing)),
    [props.mode, props.existing],
  );

  const [open, setOpen] = useState(props.existing.length > 0);
  const [rows, setRows] = useState<DraftMilestoneRow[]>(initialRows);

  useEffect(() => {
    setRows(initialRows);
    if (initialRows.length > 0) setOpen(true);
  }, [initialRows]);

  const totalValid = useMemo(() => {
    try {
      return money(total).greaterThan(0);
    } catch {
      return false;
    }
  }, [total]);

  const validation = useMemo(() => {
    if (rows.length === 0) {
      return { valid: true, sum: '0', diff: '0', reason: null as string | null };
    }
    if (rows.length < MILESTONE_MIN_COUNT || rows.length > MILESTONE_MAX_COUNT) {
      return { valid: false, sum: '0', diff: total, reason: t('countHint') };
    }
    if (!totalValid) {
      return { valid: false, sum: '0', diff: '0', reason: t('totalZeroHint') };
    }
    const scale = minorUnits(currency);
    let sum = money('0');
    for (const row of rows) {
      if (row.label.trim().length === 0) {
        return { valid: false, sum: sum.toFixed(), diff: total, reason: t('labelRequired') };
      }
      const rawAmt = row.amount.trim();
      if (!/^\d{1,16}(\.\d{1,4})?$/.test(rawAmt)) {
        return { valid: false, sum: sum.toFixed(), diff: total, reason: t('amountInvalid') };
      }
      const amt = money(rawAmt);
      if (amt.lessThanOrEqualTo(0) || !amt.equals(amt.toDecimalPlaces(scale))) {
        return { valid: false, sum: sum.toFixed(), diff: total, reason: t('amountInvalid') };
      }
      if (row.percent.trim() !== '') {
        if (!/^\d{1,3}(\.\d{1,4})?$/.test(row.percent.trim())) {
          return { valid: false, sum: sum.toFixed(), diff: total, reason: t('percentInvalid') };
        }
        const pct = money(row.percent.trim());
        if (pct.lessThanOrEqualTo(0) || pct.greaterThan(100)) {
          return { valid: false, sum: sum.toFixed(), diff: total, reason: t('percentInvalid') };
        }
      }
      if (props.mode === 'quote') {
        if (row.dueKind === 'days_after_order') {
          const trimmedDays = row.dueDays.trim();
          const daysNum = trimmedDays === '' ? Number.NaN : Number(trimmedDays);
          if (!Number.isInteger(daysNum) || daysNum < 0 || daysNum > 365) {
            return { valid: false, sum: sum.toFixed(), diff: total, reason: t('dueDaysInvalid') };
          }
        } else if (row.dueKind === 'fixed_date') {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(row.dueDate)) {
            return { valid: false, sum: sum.toFixed(), diff: total, reason: t('dueDateInvalid') };
          }
        }
      } else if (row.dueDate.trim() !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(row.dueDate.trim())) {
        return { valid: false, sum: sum.toFixed(), diff: total, reason: t('dueDateInvalid') };
      }
      sum = sum.plus(amt);
    }
    const target = money(total);
    const diff = target.minus(sum);
    if (!diff.isZero()) {
      return {
        valid: false,
        sum: sum.toFixed(),
        diff: diff.toFixed(),
        reason: t('sumMismatch', {
          sum: formatMoney(sum.toFixed(), locale, currency),
          total: formatMoney(target.toFixed(), locale, currency),
        }),
      };
    }
    return { valid: true, sum: sum.toFixed(), diff: '0', reason: null as string | null };
  }, [rows, total, totalValid, currency, props.mode, locale, t]);

  const applyPreset = (preset: MilestonePresetKey) => {
    if (!totalValid) return;
    setOpen(true);
    setRows(buildPresetRows(preset, total, currency, locale));
  };

  const handlePercentChange = (index: number, rawPercent: string) => {
    setRows((prev) => {
      const next = prev.map((r, i) => (i === index ? { ...r, percent: rawPercent } : r));
      if (!totalValid || !/^\d{1,3}(\.\d{1,4})?$/.test(rawPercent.trim())) return next;
      const pct = money(rawPercent.trim());
      if (pct.lessThanOrEqualTo(0) || pct.greaterThan(100)) return next;
      const scale = minorUnits(currency);
      const computed = money(total).times(pct).dividedBy(100).toDecimalPlaces(scale);
      next[index] = { ...next[index]!, amount: computed.toFixed() };
      return next;
    });
  };

  const handleAmountChange = (index: number, rawAmount: string) => {
    setRows((prev) => prev.map((r, i) => (i === index ? { ...r, amount: rawAmount, percent: '' } : r)));
  };

  const addTranche = () => {
    if (rows.length >= MILESTONE_MAX_COUNT || !totalValid) return;
    const count = rows.length + 1;
    const equalPct = Math.floor(100 / count);
    const percents = Array.from({ length: count }, (_, i) => (i === count - 1 ? 100 - equalPct * (count - 1) : equalPct));
    const amounts = splitTotalByPercents(total, percents, currency);
    setRows(
      percents.map((pct, idx) => ({
        label: rows[idx]?.label || defaultLabel(idx, count, locale),
        percent: String(pct),
        amount: amounts[idx] ?? '0',
        dueKind: rows[idx]?.dueKind ?? (idx === 0 ? 'on_acceptance' : 'days_after_order'),
        dueDays: rows[idx]?.dueDays ?? (idx === 0 ? '' : String(idx * 7)),
        dueDate: rows[idx]?.dueDate ?? '',
      })),
    );
  };

  const removeTranche = (index: number) => {
    if (rows.length <= MILESTONE_MIN_COUNT) return;
    setRows((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = () => {
    if (!validation.valid) return;
    if (props.mode === 'quote') {
      const payload: QuotePaymentMilestoneInput[] = rows.map((r) => ({
        label: r.label.trim(),
        percent: r.percent.trim() !== '' ? r.percent.trim() : null,
        amount: r.amount.trim(),
        dueKind: r.dueKind,
        dueDays: r.dueKind === 'days_after_order' ? Number(r.dueDays.trim()) : null,
        dueDate: r.dueKind === 'fixed_date' ? r.dueDate : null,
      }));
      props.onSave(payload);
    } else {
      const payload: SalesOrderPaymentMilestoneInput[] = rows.map((r) => ({
        label: r.label.trim(),
        percent: r.percent.trim() !== '' ? r.percent.trim() : null,
        amount: r.amount.trim(),
        dueDate: r.dueDate.trim() !== '' ? r.dueDate.trim() : null,
      }));
      props.onSave(payload);
    }
  };

  const handleClear = () => {
    setRows([]);
    setOpen(false);
    if (props.existing.length > 0) {
      props.onSave([]);
    }
  };

  return (
    <div
      className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3 text-xs"
      data-testid={`${testIdPrefix}-editor`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">{t('editorTitle')}</span>
          {props.existing.length > 0 && (
            <Badge variant="secondary" data-testid={`${testIdPrefix}-count-badge`}>
              {t('trancheCount', { count: String(props.existing.length) })}
            </Badge>
          )}
        </div>
        {!open ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={disabled || !totalValid}
            onClick={() => applyPreset('50_50')}
            data-testid={`${testIdPrefix}-enable`}
          >
            {t('enableButton')}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={PHONE_TARGET}
            disabled={disabled || saving}
            onClick={handleClear}
            data-testid={`${testIdPrefix}-clear`}
          >
            {t('clearButton')}
          </Button>
        )}
      </div>

      {!open && <p className="text-muted-foreground">{t('defaultSingleHint')}</p>}

      {open && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('presetsLabel')}>
            <span className="text-muted-foreground">{t('presetsLabel')}:</span>
            {MILESTONE_PRESET_KEYS.map((key) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={disabled || !totalValid}
                onClick={() => applyPreset(key)}
                data-testid={`${testIdPrefix}-preset-${key}`}
              >
                {MILESTONE_PRESET_PERCENTS[key].join(' / ')}%
              </Button>
            ))}
          </div>

          <div className="space-y-2">
            {rows.map((row, idx) => (
              <div
                key={idx}
                className="space-y-2 rounded-md border border-border bg-background p-2.5"
                data-testid={`${testIdPrefix}-row-${idx + 1}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{t('trancheHeading', { n: String(idx + 1) })}</span>
                  {rows.length > MILESTONE_MIN_COUNT && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      disabled={disabled || saving}
                      onClick={() => removeTranche(idx)}
                      data-testid={`${testIdPrefix}-remove-${idx + 1}`}
                    >
                      {t('removeTranche')}
                    </Button>
                  )}
                </div>

                <div className="grid gap-2 sm:grid-cols-3">
                  <label className="space-y-1">
                    <span className="text-muted-foreground">{t('labelField')}</span>
                    <Input
                      value={row.label}
                      maxLength={120}
                      disabled={disabled || saving}
                      onChange={(e) =>
                        setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, label: e.target.value } : r)))
                      }
                      data-testid={`${testIdPrefix}-label-${idx + 1}`}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-muted-foreground">{t('percentField')}</span>
                    <Input
                      value={row.percent}
                      inputMode="decimal"
                      placeholder="%"
                      disabled={disabled || saving}
                      onChange={(e) => handlePercentChange(idx, e.target.value)}
                      data-testid={`${testIdPrefix}-percent-${idx + 1}`}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-muted-foreground">{t('amountField')}</span>
                    <Input
                      value={row.amount}
                      inputMode="decimal"
                      disabled={disabled || saving}
                      onChange={(e) => handleAmountChange(idx, e.target.value)}
                      data-testid={`${testIdPrefix}-amount-${idx + 1}`}
                    />
                  </label>
                </div>

                {props.mode === 'quote' ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-muted-foreground">{t('dueKindField')}</span>
                      <NativeSelect
                        value={row.dueKind}
                        disabled={disabled || saving}
                        onChange={(e) => {
                          const nextKind = e.target.value as MilestoneDueKind;
                          setRows((prev) =>
                            prev.map((r, i) =>
                              i === idx
                                ? {
                                    ...r,
                                    dueKind: nextKind,
                                    dueDays: nextKind === 'days_after_order' ? r.dueDays || '7' : '',
                                    dueDate: nextKind === 'fixed_date' ? r.dueDate : '',
                                  }
                                : r,
                            ),
                          );
                        }}
                        data-testid={`${testIdPrefix}-due-kind-${idx + 1}`}
                      >
                        {MILESTONE_DUE_KINDS.map((k) => (
                          <option key={k} value={k}>
                            {t(`dueKind.${k}`)}
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                    {row.dueKind === 'days_after_order' && (
                      <label className="space-y-1">
                        <span className="text-muted-foreground">{t('dueDaysField')}</span>
                        <Input
                          type="number"
                          min={0}
                          max={365}
                          value={row.dueDays}
                          disabled={disabled || saving}
                          onChange={(e) =>
                            setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, dueDays: e.target.value } : r)))
                          }
                          data-testid={`${testIdPrefix}-due-days-${idx + 1}`}
                        />
                      </label>
                    )}
                    {row.dueKind === 'fixed_date' && (
                      <label className="space-y-1">
                        <span className="text-muted-foreground">{t('dueDateField')}</span>
                        <Input
                          type="date"
                          value={row.dueDate}
                          disabled={disabled || saving}
                          onChange={(e) =>
                            setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, dueDate: e.target.value } : r)))
                          }
                          data-testid={`${testIdPrefix}-due-date-${idx + 1}`}
                        />
                      </label>
                    )}
                  </div>
                ) : (
                  <label className="block space-y-1">
                    <span className="text-muted-foreground">{t('dueDateOptionalField')}</span>
                    <Input
                      type="date"
                      value={row.dueDate}
                      disabled={disabled || saving}
                      onChange={(e) =>
                        setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, dueDate: e.target.value } : r)))
                      }
                      data-testid={`${testIdPrefix}-due-date-${idx + 1}`}
                    />
                  </label>
                )}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {rows.length < MILESTONE_MAX_COUNT ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={disabled || saving || !totalValid}
                onClick={addTranche}
                data-testid={`${testIdPrefix}-add`}
              >
                {t('addTranche')}
              </Button>
            ) : (
              <span />
            )}
            <span className="tabular-nums text-muted-foreground" data-testid={`${testIdPrefix}-sum`}>
              {t('sumLabel', {
                sum: formatMoney(validation.sum, locale, currency),
                total: formatMoney(totalValid ? total : '0', locale, currency),
              })}
            </span>
          </div>

          {validation.reason && <ErrorText>{validation.reason}</ErrorText>}
          {error && <ErrorText>{error}</ErrorText>}

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              className={PHONE_TARGET}
              loading={saving}
              disabled={disabled || saving || !validation.valid || rows.length === 0}
              onClick={handleSubmit}
              data-testid={`${testIdPrefix}-save`}
            >
              {t('saveScheduleButton')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
