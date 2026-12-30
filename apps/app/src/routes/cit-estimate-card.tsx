// SPDX-License-Identifier: AGPL-3.0-only
// The quarterly CIT estimate worksheet, on the Kế toán Tổng quan (#6710, slice 1): for one quarter of the chosen company, the profit before tax of the year to date, the rate used and why, the corporate income tax
// that gives, the part this quarter adds, and what the books already hold on 3334. Every figure and the rate come from the books (finance.cit.estimate) and the card says "ước tính" and what the estimate does not
// count; Ludy files nothing. The finance coworker's two sentences are read from the same figures and shown only when they came back, so with AI off the card is the same without them, with no gap and no notice.
// A person decides: nothing here writes. A household pays no CIT, so the screen does not mount this card for one.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CIT_TRUE_UP_FIRST_YEAR,
  DECREE132_CARRYFORWARD_MAX_ITEMS,
  vietnamToday,
  type CitInterestCarryforwardEntry,
  type CitYearInputView,
  type FinanceCitEstimate,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { citQuarterParts, citQuarters } from '../lib/cit-estimate.ts';
import { DateInput } from '../components/date-input.tsx';
import { HtkkXmlDraftCard } from '../components/finance/htkk-xml-draft-card.tsx';
import { ErrorText, LoadError } from '../components/ui.tsx';

function Figure({ label, value, hint }: { label: string; value: string; hint?: string | undefined }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-b py-2.5">
      <dt className="text-sm font-medium text-foreground">
        {label}
        {hint && <span className="block text-xs font-normal text-subtle-foreground">{hint}</span>}
      </dt>
      <dd className="font-sans text-sm tabular-nums whitespace-nowrap">{value}</dd>
    </div>
  );
}

// The worksheet of a read, with the coworker's text when it came back (none with AI off).
export function CitEstimateTable({ data, note }: { data: FinanceCitEstimate; note: string | null }) {
  const t = useTranslations('financeOverview.cit');
  const f = useFormat();
  const rate = data.rate;
  return (
    <>
      <p className="mb-2 flex flex-wrap items-center gap-2 text-xs text-subtle-foreground">
        <span className="accounting-status-badge rounded border px-1.5 py-0.5 font-semibold text-foreground" data-testid="cit-badge">
          {t('badge')}
        </span>
        <span>{t('period', { from: f.date(data.from), to: f.date(data.to) })}</span>
      </p>
      {!data.calendarYear && (
        <p className="mb-2 text-xs text-warning" data-testid="cit-fiscal-year">
          {t('fiscalYear')}
        </p>
      )}
      {!data.quarterEnded && (
        <p className="mb-2 text-xs text-warning" data-testid="cit-running">
          {t('running', { to: f.date(data.to) })}
        </p>
      )}
      {note !== null && (
        <div className="accounting-panel-reveal mb-4 rounded-md border bg-muted/40 p-3" data-testid="cit-note">
          <p className="text-xs font-medium text-muted-foreground">{t('note.by')}</p>
          <p className="mt-1 text-sm">{note}</p>
          <p className="mt-2 text-xs text-subtle-foreground">{t('note.caution')}</p>
        </div>
      )}
      {data.empty ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <dl data-testid="cit-figures">
          <Figure label={t('rows.profitYtd')} value={f.money(data.profitYtd, 'VND')} />
          <Figure label={t('rows.profitQuarter')} value={f.money(data.profitQuarter, 'VND')} />
          <Figure label={t('rows.rate')} value={rate.basis === 'exempt' ? t('rows.exempt') : `${f.decimal(rate.percent, 0)}%`} hint={t(rate.revenueSource === 'expected' && rate.basis !== 'standard_unknown_revenue' && rate.basis !== 'standard_related_company' ? `basisFirst.${rate.basis}` : `basis.${rate.basis}`, { revenue: rate.priorYearRevenue === null ? '' : f.money(rate.priorYearRevenue, 'VND') })} />
          <Figure label={t('rows.estimateYtd')} value={f.money(data.estimateYtd, 'VND')} hint={t('rows.estimateYtdHint')} />
          <Figure label={t('rows.estimateQuarter')} value={f.money(data.estimateQuarter, 'VND')} hint={t('rows.estimateQuarterHint')} />
          <Figure label={t('rows.booked')} value={f.money(data.booked.balance, 'VND')} hint={t('rows.bookedHint', { debit: f.money(data.booked.debit, 'VND'), credit: f.money(data.booked.credit, 'VND') })} />
        </dl>
      )}
      {rate.revenueSource === 'filed_return' && rate.unscaledRevenue === null && rate.priorYearRevenue !== null && (
        <p className="mt-3 text-xs text-subtle-foreground" data-testid="cit-revenue-filed">
          {t('rows.revenueFiled', { revenue: f.money(rate.priorYearRevenue, 'VND') })}
        </p>
      )}
      {rate.scaledMonths !== null && rate.unscaledRevenue !== null && rate.priorYearRevenue !== null && (
        <p className="mt-3 text-xs text-subtle-foreground" data-testid="cit-revenue-scaled">
          {t('rows.revenueScaled', { months: String(rate.scaledMonths), revenue: f.money(rate.unscaledRevenue, 'VND'), scaled: f.money(rate.priorYearRevenue, 'VND') })}
        </p>
      )}
      {rate.priorYearParts !== null && rate.priorYearRevenue !== null && (
        <p className="mt-3 text-xs text-subtle-foreground" data-testid="cit-revenue-base">
          {t('rows.revenueBase', {
            sold: f.money(rate.priorYearParts.sales, 'VND'),
            deductions: f.money(rate.priorYearParts.deductions, 'VND'),
            financial: f.money(rate.priorYearParts.financial, 'VND'),
            other: f.money(rate.priorYearParts.other, 'VND'),
            // The parts are the books' own figures: they add up to the revenue before any scaling.
            total: f.money(rate.unscaledRevenue ?? rate.priorYearRevenue, 'VND'),
          })}
        </p>
      )}
      {!data.empty && !/^0+(\.0+)?$/.test(data.booked.priorYearTrueUps) && (
        <p className="mt-2 text-xs text-subtle-foreground" data-testid="cit-true-ups">
          {t('rows.trueUps', { amount: f.money(data.booked.priorYearTrueUps, 'VND') })}
        </p>
      )}
      <p className="mt-3 text-xs text-subtle-foreground" data-testid="cit-source">
        {t('source', { source: rate.source })}
      </p>
      <div className="mt-3" data-testid="cit-not-counted">
        <p className="text-xs font-medium text-muted-foreground">{t('notCounted.title')}</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-subtle-foreground">
          {data.notCounted.map((key) => (
            <li key={key}>{t(`notCounted.${key}`)}</li>
          ))}
        </ul>
      </div>
      <p className="mt-3 text-xs text-subtle-foreground" data-testid="cit-rule80">
        {t('rule80')}
      </p>
      <p className="mt-3 text-xs text-subtle-foreground">{t('caution')}</p>
    </>
  );
}

// The year-end entry (#6710, slice 2), asked for on the fourth quarter of a year that has ended while part of the year's estimate is not yet credited to 3334. The server builds the voucher from the books (the amount is never sent)
// and a person approves it in the Inbox (R3, four-eyes, fresh MFA); nothing is posted here. Only the amount shown comes from the read.
export function CitProposeForm({ year, amount, pending, error, onSubmit }: { year: string; amount: string; pending: boolean; error: string | null; onSubmit: () => void }) {
  const t = useTranslations('financeOverview.cit.propose');
  const f = useFormat();
  return (
    <form
      className="accounting-panel-reveal mt-4 space-y-2 border-t pt-4"
      aria-label={t('title', { year })}
      data-testid="cit-propose"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="flex items-center gap-1.5">
        <h3 className="text-sm font-semibold">{t('title', { year })}</h3>
        <InfoPopover label={t('title', { year })} side="top" align="start">
          {t('introInfo', { year, amount: f.money(amount, 'VND') })}
        </InfoPopover>
      </div>
      <p className="text-xs text-subtle-foreground">{t('intro', { year, amount: f.money(amount, 'VND') })}</p>
      {error !== null && <ErrorText>{error}</ErrorText>}
      <Button loading={pending} type="submit" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" disabled={pending}>
        {t('submit')}
      </Button>
    </form>
  );
}

// What a person tells Ludy about a tax year (#6774): the day the company was set up (only in the year it names), and for the year being estimated the revenue it expects (a first period) and whether it is related to an enterprise
// that does not qualify for the reduced rates, for the year before the revenue of its filed return. Nothing is posted: it feeds the rate of the estimate above. Only an owner or an admin can save; the server says so to anyone else.
export type CitInputKind = 'thisYear' | 'priorYear';

// An optional whole amount in dong as typed (grouping dots, commas and spaces allowed, zero allowed): '' for none, null for one that is not a whole amount, else the digits.
export const citInputAmount = (typed: string): string | '' | null => {
  const text = typed.trim();
  if (text === '') return '';
  if (!/^\d+$/.test(text) && !/^\d{1,3}([.,\s]\d{3})+$/.test(text)) return null;
  const digits = text.replace(/[.,\s]/g, '');
  return /^(0|[1-9]\d{0,14})$/.test(digits) ? digits : null;
};

// An optional founding date: '' for none; a date only when it falls in the year the form is for.
export const citInputDateValid = (typed: string, year: number): boolean => typed === '' || (/^\d{4}-\d{2}-\d{2}$/.test(typed) && Number(typed.slice(0, 4)) === year);

// A draft row for the 5-year FIFO prior disallowed net interest carry-forward table (#8646).
export interface CitCarryforwardDraftRow {
  originYear: string;
  remainingAmount: string;
}

export function parseCitCarryforwardRows(
  rows: readonly CitCarryforwardDraftRow[],
  taxYear: number,
): CitInterestCarryforwardEntry[] | null {
  if (rows.length > DECREE132_CARRYFORWARD_MAX_ITEMS) return null;
  const parsed: CitInterestCarryforwardEntry[] = [];
  for (const row of rows) {
    const yearStr = row.originYear.trim();
    const amtStr = row.remainingAmount.trim();
    if (yearStr === '' && amtStr === '') continue;
    if (!/^\d{4}$/.test(yearStr)) return null;
    const originYear = Number(yearStr);
    if (!Number.isInteger(originYear) || originYear < 2000 || originYear >= taxYear) return null;
    const whole = citInputAmount(amtStr);
    if (whole === null || whole === '') return null;
    parsed.push({ originYear, remainingAmount: whole });
  }
  return parsed;
}

export function CitYearInputForm({
  kind,
  year,
  foundedOn,
  amount,
  related,
  registeredCharterCapital = '',
  hasRelatedPartyTransactions = false,
  carryforwardRows = [],
  amountValid,
  dateValid,
  charterCapitalValid = true,
  carryforwardValid = true,
  defaultAdvancedOpen = false,
  pending,
  saved,
  error,
  onFoundedOn,
  onAmount,
  onRelated,
  onRegisteredCharterCapital,
  onHasRelatedPartyTransactions,
  onCarryforwardRows,
  onSubmit,
}: {
  kind: CitInputKind;
  year: number;
  foundedOn: string;
  amount: string;
  related: boolean;
  registeredCharterCapital?: string | undefined;
  hasRelatedPartyTransactions?: boolean | undefined;
  carryforwardRows?: readonly CitCarryforwardDraftRow[] | undefined;
  amountValid: boolean;
  dateValid: boolean;
  charterCapitalValid?: boolean | undefined;
  carryforwardValid?: boolean | undefined;
  defaultAdvancedOpen?: boolean | undefined;
  pending: boolean;
  saved: boolean;
  error: string | null;
  onFoundedOn: (value: string) => void;
  onAmount: (value: string) => void;
  onRelated: (value: boolean) => void;
  onRegisteredCharterCapital?: ((value: string) => void) | undefined;
  onHasRelatedPartyTransactions?: ((value: boolean) => void) | undefined;
  onCarryforwardRows?: ((rows: CitCarryforwardDraftRow[]) => void) | undefined;
  onSubmit: () => void;
}) {
  const t = useTranslations('financeOverview.cit.inputs');
  const id = `cit-input-${kind}`;
  const first = kind === 'thisYear';
  const y = String(year);
  // A founding date is never in the future: the form's year, but no later than today.
  const today = vietnamToday();
  const maxDate = today < `${year}-12-31` ? today : `${year}-12-31`;
  const canAddCarryforward = carryforwardRows.length < DECREE132_CARRYFORWARD_MAX_ITEMS;
  const formValid = amountValid && dateValid && charterCapitalValid && carryforwardValid;
  return (
    <form
      className="space-y-2 rounded-md border p-3"
      aria-labelledby={`${id}-title`}
      data-testid={`cit-inputs-${kind}`}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <h3 id={`${id}-title`} className="text-sm font-medium">
        {t(first ? 'thisYear' : 'priorYear', { year: y })}
      </h3>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor={`${id}-founded`} className="leading-snug">
            {t('foundedOn', { year: y })}
          </Label>
          <DateInput id={`${id}-founded`} className="w-44" inputClassName="min-h-11 md:min-h-8 pointer-coarse:min-h-11" min={`${year}-01-01`} max={maxDate} value={foundedOn} aria-invalid={!dateValid} aria-describedby={dateValid ? undefined : `${id}-date-error`} onChange={onFoundedOn} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-amount`} className="leading-snug">
            {t(first ? 'expected' : 'filed', { year: y })}
          </Label>
          <Input id={`${id}-amount`} className="min-h-11 w-52 md:min-h-8 pointer-coarse:min-h-11" inputMode="numeric" autoComplete="off" value={amount} aria-invalid={!amountValid} aria-describedby={amountValid ? `${id}-hint` : `${id}-hint ${id}-amount-error`} onChange={(e) => onAmount(e.target.value)} />
        </div>
      </div>
      <p id={`${id}-hint`} className="text-xs text-subtle-foreground">
        {t(first ? 'expectedHint' : 'filedHint', { year: y })}
      </p>
      {first && (
        <div className="flex min-h-11 items-start gap-2 text-sm md:min-h-8 pointer-coarse:min-h-11">
          <Checkbox id={`${id}-related`} checked={related} onCheckedChange={(value) => onRelated(value === true)} />
          <Label htmlFor={`${id}-related`} className="text-sm leading-snug">
            {t('related')}
          </Label>
        </div>
      )}
      {first && (
        <DisclosureCard
          title={t('advancedToggle')}
          summary={t('advancedHint')}
          defaultOpen={defaultAdvancedOpen}
          data-testid="cit-inputs-advanced"
        >
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor={`${id}-charter-capital`} className="leading-snug">
                {t('registeredCharterCapital')}
              </Label>
              <Input
                id={`${id}-charter-capital`}
                className="min-h-11 w-full sm:w-64 md:min-h-8 pointer-coarse:min-h-11"
                inputMode="numeric"
                autoComplete="off"
                value={registeredCharterCapital}
                aria-invalid={!charterCapitalValid}
                onChange={(e) => onRegisteredCharterCapital?.(e.target.value)}
                data-testid="cit-input-registered-charter-capital"
              />
              <p className="text-xs text-subtle-foreground">{t('registeredCharterCapitalHint')}</p>
            </div>

            <div className="space-y-1">
              <div className="flex min-h-11 items-start gap-2 text-sm md:min-h-8 pointer-coarse:min-h-11">
                <Checkbox
                  id={`${id}-related-party-tx`}
                  checked={hasRelatedPartyTransactions}
                  onCheckedChange={(value) => onHasRelatedPartyTransactions?.(value === true)}
                  data-testid="cit-input-related-party-tx"
                />
                <Label htmlFor={`${id}-related-party-tx`} className="text-sm leading-snug">
                  {t('hasRelatedPartyTransactions')}
                </Label>
              </div>
              <p className="text-xs text-subtle-foreground">{t('hasRelatedPartyTransactionsHint')}</p>
            </div>

            <div className="space-y-2" data-testid="cit-input-carryforward-section">
              <div>
                <p className="text-xs font-medium text-foreground">{t('carryforwardTitle')}</p>
                <p className="text-xs text-subtle-foreground">{t('carryforwardHint', { year: y })}</p>
              </div>
              {carryforwardRows.map((row, idx) => (
                <div key={idx} className="flex flex-wrap items-end gap-2" data-testid={`cit-carryforward-row-${idx}`}>
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-cf-year-${idx}`} className="text-xs">
                      {t('carryforwardYear')}
                    </Label>
                    <Input
                      id={`${id}-cf-year-${idx}`}
                      className="min-h-11 w-28 md:min-h-8 pointer-coarse:min-h-11"
                      inputMode="numeric"
                      autoComplete="off"
                      value={row.originYear}
                      onChange={(e) => {
                        const next = carryforwardRows.map((item, i) => (i === idx ? { ...item, originYear: e.target.value } : item));
                        onCarryforwardRows?.(next);
                      }}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={`${id}-cf-amt-${idx}`} className="text-xs">
                      {t('carryforwardAmount')}
                    </Label>
                    <Input
                      id={`${id}-cf-amt-${idx}`}
                      className="min-h-11 w-44 md:min-h-8 pointer-coarse:min-h-11"
                      inputMode="numeric"
                      autoComplete="off"
                      value={row.remainingAmount}
                      onChange={(e) => {
                        const next = carryforwardRows.map((item, i) => (i === idx ? { ...item, remainingAmount: e.target.value } : item));
                        onCarryforwardRows?.(next);
                      }}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 min-w-11 md:min-h-8 md:min-w-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={t('carryforwardRemove', { year: row.originYear || String(idx + 1) })}
                    onClick={() => onCarryforwardRows?.(carryforwardRows.filter((_, i) => i !== idx))}
                  >
                    ×
                  </Button>
                </div>
              ))}
              {canAddCarryforward && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => onCarryforwardRows?.([...carryforwardRows, { originYear: String(year - 1), remainingAmount: '' }])}
                  data-testid="cit-carryforward-add-btn"
                >
                  {t('carryforwardAdd')}
                </Button>
              )}
            </div>
          </div>
        </DisclosureCard>
      )}
      {!dateValid && <ErrorText id={`${id}-date-error`}>{t('invalidDate', { year: y })}</ErrorText>}
      {(!amountValid || !charterCapitalValid) && <ErrorText id={`${id}-amount-error`}>{t('invalidAmount')}</ErrorText>}
      {!carryforwardValid && <ErrorText id={`${id}-carryforward-error`}>{t('carryforwardInvalid', { year: y })}</ErrorText>}
      {error !== null && <ErrorText>{error}</ErrorText>}
      {saved && error === null && (
        <p className="accounting-panel-reveal text-xs text-success" role="status" aria-live="polite" data-testid={`${id}-saved`}>
          {t('saved')}
        </p>
      )}
      <Button loading={pending} type="submit" size="sm" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" disabled={pending || !formValid}>
        {t('save')}
      </Button>
    </form>
  );
}

// The request one form sends: the row of its year is written as sent, so the facts the form does not show are sent as they are (the estimate year's form keeps the filed revenue of that row, the prior year's form keeps the
// expected revenue and the flag of its row). `whole` is the amount as parsed ('' for none).
export function citYearInputRequest(
  kind: CitInputKind,
  year: number,
  legalEntityId: string | undefined,
  view: CitYearInputView,
  draft: {
    foundedOn: string;
    whole: string;
    related: boolean;
    registeredCharterCapitalWhole?: string | undefined;
    hasRelatedPartyTransactions?: boolean | undefined;
    priorDisallowedInterestCarryforward?: readonly CitInterestCarryforwardEntry[] | undefined;
  },
) {
  const first = kind === 'thisYear';
  const amount = draft.whole === '' ? null : draft.whole;
  return {
    year,
    ...(legalEntityId ? { legalEntityId } : {}),
    foundedOn: draft.foundedOn === '' ? null : draft.foundedOn,
    expectedRevenue: first ? amount : view.expectedRevenue,
    filedRevenue: first ? view.filedRevenue : amount,
    relatedCompany: first ? draft.related : view.relatedCompany,
    ...(first && draft.registeredCharterCapitalWhole !== undefined
      ? { registeredCharterCapital: draft.registeredCharterCapitalWhole === '' ? null : draft.registeredCharterCapitalWhole }
      : {}),
    ...(first && draft.hasRelatedPartyTransactions !== undefined
      ? { hasRelatedPartyTransactions: draft.hasRelatedPartyTransactions }
      : {}),
    ...(first && draft.priorDisallowedInterestCarryforward !== undefined
      ? { priorDisallowedInterestCarryforward: [...draft.priorDisallowedInterestCarryforward] }
      : {}),
  };
}

// One form of the facts. The panel stays mounted while the estimate is read again after a save (the card keys it by entity and year only), so the saved line and the keyboard focus stay; the draft is set again from the
// facts as they are read when they change.
function CitYearInputPanel({ kind, year, legalEntityId, view }: { kind: CitInputKind; year: number; legalEntityId?: string | undefined; view: CitYearInputView }) {
  const first = kind === 'thisYear';
  const draftOf = (v: CitYearInputView) => ({
    foundedOn: v.foundedOn ?? '',
    amount: (first ? v.expectedRevenue : v.filedRevenue) ?? '',
    related: v.relatedCompany,
    registeredCharterCapital: v.registeredCharterCapital ?? '',
    hasRelatedPartyTransactions: v.hasRelatedPartyTransactions ?? false,
    carryforwardRows: (v.priorDisallowedInterestCarryforward ?? []).map((e) => ({
      originYear: String(e.originYear),
      remainingAmount: e.remainingAmount,
    })),
  });
  const viewKey = JSON.stringify(view);
  const [seen, setSeen] = useState(viewKey);
  const [foundedOn, setFoundedOn] = useState(view.foundedOn ?? '');
  const [amount, setAmount] = useState(draftOf(view).amount);
  const [related, setRelated] = useState(view.relatedCompany);
  const [registeredCharterCapital, setRegisteredCharterCapital] = useState(view.registeredCharterCapital ?? '');
  const [hasRelatedPartyTransactions, setHasRelatedPartyTransactions] = useState(view.hasRelatedPartyTransactions ?? false);
  const [carryforwardRows, setCarryforwardRows] = useState<CitCarryforwardDraftRow[]>(() => draftOf(view).carryforwardRows);
  if (seen !== viewKey) {
    setSeen(viewKey);
    const next = draftOf(view);
    setFoundedOn(next.foundedOn);
    setAmount(next.amount);
    setRelated(next.related);
    setRegisteredCharterCapital(next.registeredCharterCapital);
    setHasRelatedPartyTransactions(next.hasRelatedPartyTransactions);
    setCarryforwardRows(next.carryforwardRows);
  }
  const save = useMutation(orpc.financeCitEstimate.setYearInput.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  const whole = citInputAmount(amount);
  const dateOk = citInputDateValid(foundedOn, year);
  const charterCapitalWhole = first ? citInputAmount(registeredCharterCapital) : '';
  const parsedCarryforward = first ? parseCitCarryforwardRows(carryforwardRows, year) : [];
  return (
    <CitYearInputForm
      kind={kind}
      year={year}
      foundedOn={foundedOn}
      amount={amount}
      related={related}
      registeredCharterCapital={registeredCharterCapital}
      hasRelatedPartyTransactions={hasRelatedPartyTransactions}
      carryforwardRows={carryforwardRows}
      amountValid={whole !== null}
      dateValid={dateOk}
      charterCapitalValid={charterCapitalWhole !== null}
      carryforwardValid={parsedCarryforward !== null}
      pending={save.isPending}
      saved={save.isSuccess}
      error={save.error ? errorMessage(save.error) : null}
      onFoundedOn={(value) => {
        setFoundedOn(value);
        save.reset();
      }}
      onAmount={(value) => {
        setAmount(value);
        save.reset();
      }}
      onRelated={(value) => {
        setRelated(value);
        save.reset();
      }}
      onRegisteredCharterCapital={(value) => {
        setRegisteredCharterCapital(value);
        save.reset();
      }}
      onHasRelatedPartyTransactions={(value) => {
        setHasRelatedPartyTransactions(value);
        save.reset();
      }}
      onCarryforwardRows={(rows) => {
        setCarryforwardRows(rows);
        save.reset();
      }}
      onSubmit={() => {
        if (whole === null || !dateOk || charterCapitalWhole === null || parsedCarryforward === null) return;
        save.mutate(
          citYearInputRequest(kind, year, legalEntityId, view, {
            foundedOn,
            whole,
            related,
            ...(first
              ? {
                  registeredCharterCapitalWhole: charterCapitalWhole,
                  hasRelatedPartyTransactions,
                  priorDisallowedInterestCarryforward: parsedCarryforward,
                }
              : {}),
          }),
        );
      }}
    />
  );
}

// The correction of an earlier year's tax (#6774): the year and the extra tax found on that year's return. The server builds the voucher (Dr the CIT expense / Cr 3334, with the tag that keeps it out of this year's accrual)
// and a person approves it in the Inbox; nothing is posted here.
export function CitTrueUpForm({
  years,
  year,
  amount,
  valid,
  pending,
  error,
  onYear,
  onAmount,
  onSubmit,
}: {
  years: readonly number[];
  year: string;
  amount: string;
  valid: boolean;
  pending: boolean;
  error: string | null;
  onYear: (value: string) => void;
  onAmount: (value: string) => void;
  onSubmit: () => void;
}) {
  const t = useTranslations('financeOverview.cit.trueUp');
  return (
    <form
      className="accounting-panel-reveal mt-4 space-y-2 border-t pt-4"
      aria-label={t('title')}
      data-testid="cit-true-up"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="flex items-center gap-1.5">
        <h3 className="text-sm font-semibold">{t('title')}</h3>
        <InfoPopover label={t('title')} side="top" align="start">
          {t('introInfo')}
        </InfoPopover>
      </div>
      <p className="text-xs text-subtle-foreground">{t('intro')}</p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="cit-true-up-year">{t('year')}</Label>
          <NativeSelect id="cit-true-up-year" className="min-h-11 w-32 md:min-h-8 pointer-coarse:[&_select]:min-h-11" value={year} onChange={(e) => onYear(e.target.value)}>
            {years.map((value) => (
              <NativeSelectOption key={value} value={String(value)}>
                {value}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="cit-true-up-amount">{t('amount')}</Label>
          <Input id="cit-true-up-amount" className="min-h-11 w-48 md:min-h-8 pointer-coarse:min-h-11" inputMode="numeric" autoComplete="off" value={amount} aria-invalid={amount !== '' && !valid} aria-describedby={amount !== '' && !valid ? 'cit-true-up-invalid' : undefined} onChange={(e) => onAmount(e.target.value)} />
        </div>
      </div>
      {amount !== '' && !valid && <ErrorText id="cit-true-up-invalid">{t('invalid')}</ErrorText>}
      {error !== null && <ErrorText>{error}</ErrorText>}
      <Button loading={pending} type="submit" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" disabled={pending || !valid}>
        {t('submit')}
      </Button>
    </form>
  );
}

// The amount as typed (dots, commas and spaces are only grouping) in whole dong above zero, as the contract takes it.
// Only whole amounts: plain digits, or digits grouped by three with a dot, comma or space; a decimal part ("7,000,000.50") is refused rather than read as a hundred times the amount.
export const citTrueUpAmount = (typed: string): string | null => {
  const text = typed.trim();
  if (!/^\d+$/.test(text) && !/^\d{1,3}([.,\s]\d{3})+$/.test(text)) return null;
  const digits = text.replace(/[.,\s]/g, '');
  return /^[1-9]\d{0,14}$/.test(digits) ? digits : null;
};

function CitTrueUpPanel({ slug, legalEntityId, years }: { slug: string; legalEntityId?: string | undefined; years: readonly number[] }) {
  const t = useTranslations('financeOverview.cit.trueUp');
  const [year, setYear] = useState(() => String(years[0] ?? ''));
  const [amount, setAmount] = useState('');
  // One key per form: a retry of the same request returns the same proposal.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  if (request.data) {
    return (
      <Alert className="accounting-panel-reveal mt-4" role="status" aria-live="polite">
        <AlertDescription>
          {t('created', { year })}{' '}
          <Link to="/$slug/inbox/$id" params={{ slug, id: request.data.proposalId }} className="inline-flex min-h-11 items-center rounded-sm text-link underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11">
            {t('view')}
          </Link>
        </AlertDescription>
      </Alert>
    );
  }
  const whole = citTrueUpAmount(amount);
  return (
    <CitTrueUpForm
      years={years}
      year={year}
      amount={amount}
      valid={whole !== null}
      pending={request.isPending}
      error={request.error ? errorMessage(request.error) : null}
      onYear={setYear}
      onAmount={setAmount}
      onSubmit={() => {
        if (whole === null) return;
        request.mutate({ command: 'finance.journal_voucher.record', idempotencyKey, input: { citTrueUp: { year: Number(year), amount: whole, ...(legalEntityId ? { legalEntityId } : {}) } } });
      }}
    />
  );
}

function CitProposePanel({ slug, year, legalEntityId, amount }: { slug: string; year: string; legalEntityId?: string | undefined; amount: string }) {
  const t = useTranslations('financeOverview.cit.propose');
  // One key per form: a retry of the same request returns the same proposal.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  if (request.data) {
    return (
      <Alert className="accounting-panel-reveal mt-4" role="status" aria-live="polite">
        <AlertDescription>
          {t('created', { year })}{' '}
          <Link to="/$slug/inbox/$id" params={{ slug, id: request.data.proposalId }} className="inline-flex min-h-11 items-center rounded-sm text-link underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-0 pointer-coarse:min-h-11">
            {t('view')}
          </Link>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <CitProposeForm
      year={year}
      amount={amount}
      pending={request.isPending}
      error={request.error ? errorMessage(request.error) : null}
      onSubmit={() => request.mutate({ command: 'finance.journal_voucher.record', idempotencyKey, input: { cit: { year: Number(year), ...(legalEntityId ? { legalEntityId } : {}) } } })}
    />
  );
}

// The coworker's text: none at all unless it came back used, so with AI off the card has no gap and no notice. `version` is when the figures on screen were read: the text is asked again whenever they are, so it never sits
// beside figures it was not written from (the server keeps it by its facts, so asking again over the same figures costs no model call).
function useNote(input: { quarter: string; legalEntityId?: string }, enabled: boolean, version: number): string | null {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.financeCitEstimate.explain.queryOptions({ input: { ...input, lang } });
  const explain = useQuery({ ...base, queryKey: [...base.queryKey, version], enabled, staleTime: Infinity, retry: false });
  return explain.data?.ai === 'used' ? explain.data.text : null;
}

export function CitEstimateCard({ slug, legalEntityId, ready }: { slug: string; legalEntityId?: string | undefined; ready: boolean }) {
  const t = useTranslations('financeOverview.cit');
  const today = vietnamToday();
  const quarters = citQuarters(today);
  // The years whose tax can still be corrected: the three before this one (the form refuses a year not before the day's year), never before the first year the server takes.
  const trueUpYears = [1, 2, 3].map((back) => Number(today.slice(0, 4)) - back).filter((y) => y >= CIT_TRUE_UP_FIRST_YEAR);
  const [quarter, setQuarter] = useState(() => quarters[0] ?? '');
  const input = { quarter, ...(legalEntityId ? { legalEntityId } : {}) };
  // Before the rate table's first year there is nothing to estimate, so no read is made.
  const read = useQuery({ ...orpc.financeCitEstimate.get.queryOptions({ input }), enabled: ready && quarter !== '' });
  const data = read.data;
  const note = useNote(input, ready && data !== undefined && !data.empty, read.dataUpdatedAt);
  if (quarters.length === 0) return null;
  return (
    <section aria-labelledby="overview-cit" className="mt-8" data-testid="cit-estimate">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-1.5">
            <h2 id="overview-cit" className="text-sm font-semibold">
              {t('title')}
            </h2>
            <InfoPopover label={t('title')} side="bottom" align="start">
              {t('subtitleInfo')}
            </InfoPopover>
          </div>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <label className="flex items-center gap-2 text-xs text-subtle-foreground">
          <span className="whitespace-nowrap">{t('quarter.label')}</span>
          <NativeSelect className="min-h-11 w-44 md:min-h-8 pointer-coarse:[&_select]:min-h-11" value={quarter} onChange={(e) => setQuarter(e.target.value)}>
            {quarters.map((value) => (
              <NativeSelectOption key={value} value={value}>
                {t('quarterName', citQuarterParts(value))}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
      </div>
      <Card className="mt-3 p-4">
        <p className="sr-only" role="status" aria-live="polite" data-testid="cit-estimate-live-status">
          {read.isError ? '' : data ? `${t('quarterName', citQuarterParts(data.quarter))}, ${t('title')}` : t('loading')}
        </p>
        {read.isError ? (
          <LoadError error={read.error} refetch={read.refetch} isFetching={read.isFetching} />
        ) : !data ? (
          <div aria-busy="true" className="accounting-shimmer space-y-3" data-testid="cit-estimate-skeleton">
            <Skeleton className="h-4 w-56 max-w-full" />
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="flex items-center justify-between gap-4 border-b py-2.5">
                <Skeleton className="h-4 w-48 max-w-[65%]" />
                <Skeleton className="h-4 w-24" />
              </div>
            ))}
          </div>
        ) : (
          <div className="accounting-entry-reveal">
            <CitEstimateTable data={data} note={note} />
            <DisclosureCard title={t('inputs.title')} className="mt-4" data-testid="cit-inputs">
              <div className="flex items-center gap-1.5">
                <p className="text-xs text-subtle-foreground">{t('inputs.intro')}</p>
                <InfoPopover label={t('inputs.title')} side="top" align="start">
                  {t('inputs.introInfo')}
                </InfoPopover>
              </div>
              <div className="mt-3 grid gap-3 md:grid-cols-2">
                <CitYearInputPanel key={`this:${legalEntityId ?? ''}:${data.year}`} kind="thisYear" year={data.year} legalEntityId={legalEntityId} view={data.inputs.thisYear} />
                <CitYearInputPanel key={`prior:${legalEntityId ?? ''}:${data.year}`} kind="priorYear" year={data.year - 1} legalEntityId={legalEntityId} view={data.inputs.priorYear} />
              </div>
              <p className="mt-2 text-xs text-subtle-foreground">{t('inputs.ownerHint')}</p>
            </DisclosureCard>
            {trueUpYears.length > 0 && <CitTrueUpPanel key={`true-up:${legalEntityId ?? ''}`} slug={slug} legalEntityId={legalEntityId} years={trueUpYears} />}
            {data.calendarYear && data.quarterEnded && quarter.endsWith('-Q4') && !data.empty && !/^0+(\.0+)?$/.test(data.toBook) && (
              <CitProposePanel key={`${quarter}:${legalEntityId ?? ''}`} slug={slug} year={String(data.year)} legalEntityId={legalEntityId} amount={data.toBook} />
            )}
            <HtkkXmlDraftCard
              key={`${legalEntityId ?? ''}:${quarter}`}
              form="03/TNDN"
              legalEntityId={legalEntityId}
              citQuarter={quarter}
              disabled={!data.calendarYear || !data.quarterEnded || !quarter.endsWith('-Q4')}
              defaultPeriod={String(data.year)}
              defaultExpectedAmount={
                data.calendarYear && data.quarterEnded && quarter.endsWith('-Q4') && !data.empty ? data.toBook : ''
              }
            />
          </div>
        )}
      </Card>
    </section>
  );
}
