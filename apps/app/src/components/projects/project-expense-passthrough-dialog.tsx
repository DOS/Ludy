// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 2 (#10298): Lazy-mounted Pass-through Billable Expenses -> Finance Draft Invoice (or Finance-OFF manual ref) Dialog.
// Enforces strict lazy mount (zero queries when closed), zero Finance/Party queries when Finance OFF,
// exact per-line decimal.js ROUND_HALF_UP VND + VAT preview, and org/cache-epoch guards.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_EXPENSE_INVOICE_REF_MAX,
  isCalendarDate,
  isGlobalPack,
  vietnamToday,
  type ProjectBudgetCurrency,
  type ProjectExpenseCreatePassthroughInvoiceDraftResult,
  type ProjectExpensePassthroughLine,
  type ProjectMilestoneVatRate,
} from '@ludy/kernel-contract';
import { Decimal, defaultSalesVatRate, money, reducedRateApplies } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { parseExchangeRate } from '../../lib/exchange-rate.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX, projectVatRateOptions } from '../../lib/projects.ts';
import { createTimeEntryIdempotencyTracker, formatDecimalMoney } from '../../lib/projects-time.ts';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { PartyCombobox } from '../party-combobox.tsx';
import { ErrorText, RowsSkeleton, focusFirstInvalid } from '../ui.tsx';
import type { ExpenseVndPreviewErrorKey } from './project-expense-voucher-dialog.tsx';

const EINVOICE_UNIT_PRICE_MAX_INT_DIGITS = 12;

export type PassthroughVndPreviewResult =
  | { ok: true; subtotalVnd: string; vatVnd: string; totalVnd: string; parsedRate: string | null }
  | { ok: false; errorKey: ExpenseVndPreviewErrorKey };

function vatRateDecimal(vatRate: ProjectMilestoneVatRate): ReturnType<typeof money> {
  if (vatRate === '8%') return new Decimal('0.08');
  if (vatRate === '10%') return new Decimal('0.10');
  return new Decimal(0);
}

export function computePassthroughVndPreview(
  lines: readonly Pick<ProjectExpensePassthroughLine, 'amount' | 'currency'>[],
  currency: ProjectBudgetCurrency,
  vatRate: ProjectMilestoneVatRate,
  rawExchangeRate: string,
): PassthroughVndPreviewResult {
  if (lines.length === 0) {
    return { ok: true, subtotalVnd: '0', vatVnd: '0', totalVnd: '0', parsedRate: null };
  }

  let parsedRate: string | null = null;
  let rateDec: ReturnType<typeof money> | null = null;
  if (currency !== 'VND') {
    const trimmed = rawExchangeRate.trim();
    if (trimmed === '') {
      return { ok: false, errorKey: 'rateRequiredError' };
    }
    parsedRate = parseExchangeRate(trimmed);
    if (parsedRate === null) {
      return { ok: false, errorKey: 'rateInvalidError' };
    }
    try {
      rateDec = money(parsedRate);
    } catch {
      return { ok: false, errorKey: 'rateInvalidError' };
    }
    if (rateDec.lessThanOrEqualTo(0)) {
      return { ok: false, errorKey: 'rateInvalidError' };
    }
  }

  const vatDecimal = vatRateDecimal(vatRate);
  let subtotal = new Decimal(0);
  let vatTotal = new Decimal(0);
  for (const line of lines) {
    let amountDec: ReturnType<typeof money>;
    try {
      amountDec = money(line.amount);
    } catch {
      return { ok: false, errorKey: 'vndOutOfRangeError' };
    }
    if (amountDec.lessThanOrEqualTo(0)) {
      return { ok: false, errorKey: 'vndOutOfRangeError' };
    }
    const lineVnd =
      currency === 'VND' || rateDec === null
        ? amountDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
        : amountDec.mul(rateDec).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    if (lineVnd.lessThanOrEqualTo(0) || lineVnd.toFixed(0).length > EINVOICE_UNIT_PRICE_MAX_INT_DIGITS) {
      return { ok: false, errorKey: 'vndOutOfRangeError' };
    }
    const lineVat = lineVnd.mul(vatDecimal).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    subtotal = subtotal.plus(lineVnd);
    vatTotal = vatTotal.plus(lineVat);
  }

  const total = subtotal.plus(vatTotal);
  return {
    ok: true,
    subtotalVnd: subtotal.toFixed(0),
    vatVnd: vatTotal.toFixed(0),
    totalVnd: total.toFixed(0),
    parsedRate,
  };
}

export type PassthroughValidationError =
  | ExpenseVndPreviewErrorKey
  | 'invoiceDateInvalidError'
  | 'invoiceRefRequiredError';

export interface ProjectExpensePassthroughDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  projectId: string;
  projectClientPartyId?: string | null | undefined;
  selectedExpenseIds?: readonly string[] | undefined;
  financeEnabled: boolean;
  onCompleted?: (() => void) | undefined;
}

function ProjectExpensePassthroughDialogContent({
  onOpenChange,
  slug,
  projectId,
  projectClientPartyId,
  selectedExpenseIds,
  financeEnabled,
  onCompleted,
}: Omit<ProjectExpensePassthroughDialogProps, 'open'>) {
  const t = useTranslations('projects.expenses');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const mountedRef = useRef(true);
  const idempotencyTrackerRef = useRef(createTimeEntryIdempotencyTracker());

  const [invoiceDate, setInvoiceDate] = useState<string>(() => vietnamToday());
  const [vatRateDraft, setVatRateDraft] = useState<ProjectMilestoneVatRate | null>(null);
  const [clientPartyIdDraft, setClientPartyIdDraft] = useState<string | null>(null);
  const [invoiceRefDraft, setInvoiceRefDraft] = useState<string | null>(null);
  const [exchangeRate, setExchangeRate] = useState('');
  const [legalEntityId, setLegalEntityId] = useState('');
  const [validationError, setValidationError] = useState<{ key: PassthroughValidationError; seq: number } | null>(null);
  const [submitted, setSubmitted] = useState<ProjectExpenseCreatePassthroughInvoiceDraftResult | null>(null);
  const validationSeqRef = useRef(0);

  const [snapshotSelectedIds] = useState<string[] | undefined>(() =>
    selectedExpenseIds && selectedExpenseIds.length > 0 ? [...selectedExpenseIds] : undefined,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const prevProjectIdRef = useRef(projectId);
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return;
    prevProjectIdRef.current = projectId;
    idempotencyTrackerRef.current.rotate();
    const today = vietnamToday();
    setVatRateDraft(null);
    setClientPartyIdDraft(null);
    setInvoiceRefDraft(null);
    setInvoiceDate(today);
    setExchangeRate('');
    setLegalEntityId('');
    setValidationError(null);
    setSubmitted(null);
  }, [projectId]);

  useEffect(() => {
    if (validationError) {
      focusFirstInvalid(formRef.current);
    }
  }, [validationError]);

  const handoffQuery = useQuery({
    ...orpc.projects.expenses.passthroughHandoff.queryOptions({
      input: {
        projectId,
        ...(snapshotSelectedIds ? { expenseIds: snapshotSelectedIds } : {}),
      },
    }),
    retry: false,
  });

  const handoff = handoffQuery.data;
  const effectiveFinanceEnabled = financeEnabled && (handoff?.financeEnabled ?? true);

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: effectiveFinanceEnabled && Boolean(slug),
    retry: false,
    staleTime: 60_000,
  });
  const orgLocalizationPack =
    slug && orgQuery.data?.slug === slug ? orgQuery.data.localizationPack : undefined;
  const isGlobalOrg = isGlobalPack(orgLocalizationPack);

  const entitiesQuery = useQuery({
    ...(effectiveFinanceEnabled
      ? orpc.bookEntities.list.queryOptions()
      : { queryKey: ['bookEntities', 'list', 'disabled-passthrough'] as const, queryFn: async () => [] }),
    enabled: effectiveFinanceEnabled,
    retry: false,
    staleTime: 60_000,
  });

  const createDraftMutation = useMutation(orpc.projects.expenses.createPassthroughInvoiceDraft.mutationOptions());

  const effectiveVatDate = isCalendarDate(invoiceDate) ? invoiceDate : vietnamToday();
  const vatRate: ProjectMilestoneVatRate = vatRateDraft ?? defaultSalesVatRate(effectiveVatDate);
  const vatRateOptions = projectVatRateOptions(effectiveVatDate, vatRate, orgLocalizationPack);
  const selectedVatExpired = !isGlobalOrg && vatRate === '8%' && !reducedRateApplies(effectiveVatDate);
  const vatWarningId = `${idPrefix}-vat-warning`;

  const entities = effectiveFinanceEnabled ? (entitiesQuery.data ?? []) : [];
  const clientPartyId = clientPartyIdDraft ?? handoff?.clientPartyId ?? projectClientPartyId ?? '';
  const invoiceRef = invoiceRefDraft ?? (effectiveFinanceEnabled ? '' : (handoff?.suggestedRef ?? ''));
  const requiresFx = effectiveFinanceEnabled && (handoff?.requiresExchangeRate === true || (handoff !== undefined && handoff.projectCurrency !== 'VND'));

  const vndPreview = useMemo(() => {
    if (!handoff || !effectiveFinanceEnabled) return null;
    return computePassthroughVndPreview(handoff.lines, handoff.projectCurrency, vatRate, exchangeRate);
  }, [handoff, effectiveFinanceEnabled, vatRate, exchangeRate]);

  const rotateOnEdit = () => {
    idempotencyTrackerRef.current.rotate();
    setValidationError(null);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!handoff || handoff.expenseCount === 0 || createDraftMutation.isPending || hasInvalidDate(event.currentTarget)) {
      return;
    }

    const trimmedRef = invoiceRef.trim();

    if (!effectiveFinanceEnabled) {
      if (trimmedRef === '') {
        setValidationError({ key: 'invoiceRefRequiredError', seq: ++validationSeqRef.current });
        return;
      }
      const originEpoch = getCacheEpoch(queryClient);
      const originLiveOrg = captureCurrentOrg();
      createDraftMutation.mutate(
        {
          projectId,
          expenseIds: handoff.expenseIds,
          invoiceRef: trimmedRef,
          idempotencyKey: idempotencyTrackerRef.current.current(),
        },
        {
          onSuccess: (res) => {
            if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) {
              if (mountedRef.current) onOpenChange(false);
              return;
            }
            idempotencyTrackerRef.current.rotate();
            void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
            void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
            onCompleted?.();
            if (mountedRef.current) setSubmitted(res);
          },
        },
      );
      return;
    }

    if (!isCalendarDate(invoiceDate.trim())) {
      setValidationError({ key: 'invoiceDateInvalidError', seq: ++validationSeqRef.current });
      return;
    }

    const preview = computePassthroughVndPreview(handoff.lines, handoff.projectCurrency, vatRate, exchangeRate);
    if (!preview.ok) {
      setValidationError({ key: preview.errorKey, seq: ++validationSeqRef.current });
      return;
    }

    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    createDraftMutation.mutate(
      {
        projectId,
        expenseIds: handoff.expenseIds,
        vatRate,
        clientPartyId: clientPartyId !== '' ? clientPartyId : null,
        ...(trimmedRef !== '' ? { invoiceRef: trimmedRef } : {}),
        ...(requiresFx && preview.parsedRate !== null ? { exchangeRate: preview.parsedRate } : {}),
        invoiceDate: invoiceDate.trim(),
        ...(legalEntityId !== '' ? { legalEntityId } : {}),
        idempotencyKey: idempotencyTrackerRef.current.current(),
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) {
            if (mountedRef.current) onOpenChange(false);
            return;
          }
          idempotencyTrackerRef.current.rotate();
          void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
          void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
          onCompleted?.();
          if (mountedRef.current) setSubmitted(res);
        },
      },
    );
  };

  const errId = `${idPrefix}-passthrough-error`;
  const errKey = validationError?.key ?? null;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        data-testid="project-expense-passthrough-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {effectiveFinanceEnabled ? t('passthroughDialogTitle') : t('passthroughManualTitle')}
          </DialogTitle>
          <DialogDescription>
            {effectiveFinanceEnabled ? t('passthroughDialogDesc') : t('passthroughManualDesc')}
          </DialogDescription>
        </DialogHeader>

        {submitted ? (
          <div className="space-y-4" data-testid="expense-passthrough-success">
            <Alert className="border-success/40 bg-success/10">
              <AlertDescription className="space-y-1 text-xs text-foreground">
                <p className="font-medium">
                  {submitted.mode === 'finance_draft'
                    ? t('passthroughSuccessDraftTitle')
                    : t('passthroughSuccessManualTitle')}
                </p>
                <p className="tabular-nums">
                  {t('passthroughSuccessDetail', {
                    count: String(submitted.expenseCount),
                    ref: submitted.invoiceRef,
                  })}
                </p>
                {submitted.financeDraftTotal && (
                  <p className="tabular-nums">
                    {t('passthroughSuccessDraftTotal', {
                      amount: formatDecimalMoney(submitted.financeDraftTotal, locale),
                    })}
                  </p>
                )}
              </AlertDescription>
            </Alert>
            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {common('close')}
              </Button>
              {submitted.mode === 'finance_draft' && slug && (
                <Link
                  to="/$slug/sales-invoices"
                  params={{ slug }}
                  className={buttonVariants({ variant: 'default', className: 'min-h-11' })}
                  data-testid="expense-passthrough-sales-invoices-link"
                >
                  {t('openSalesInvoicesLink')}
                </Link>
              )}
            </DialogFooter>
          </div>
        ) : handoffQuery.isPending ? (
          <RowsSkeleton rows={3} />
        ) : handoffQuery.error ? (
          <ErrorText>{errorMessage(handoffQuery.error)}</ErrorText>
        ) : !handoff || handoff.expenseCount === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="expense-passthrough-empty">
            {t('passthroughEmpty')}
          </p>
        ) : (
          <form ref={formRef} noValidate onSubmit={handleSubmit} className="space-y-4">
            <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/30 p-3 text-xs">
              <div>
                <dt className="text-subtle-foreground">{t('passthroughCountLabel')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="passthrough-count">
                  {t('passthroughCountValue', { count: handoff.expenseCount })}
                </dd>
              </div>
              <div>
                <dt className="text-subtle-foreground">{t('passthroughTotalLabel')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-primary tabular-nums" data-testid="passthrough-total">
                  {formatDecimalMoney(handoff.totalAmount, locale)} {handoff.projectCurrency}
                </dd>
              </div>
            </dl>

            <ul className="max-h-40 space-y-1.5 overflow-y-auto rounded-lg border border-border/70 bg-muted/15 p-2.5 text-xs">
              {handoff.lines.map((line) => (
                <li key={line.expenseId} className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-foreground">{line.title}</span>
                  <span className="shrink-0 font-medium text-foreground tabular-nums">
                    {formatDecimalMoney(line.amount, locale)} {line.currency}
                  </span>
                </li>
              ))}
            </ul>

            {handoff.truncated && (
              <Alert className="border-warning/40 bg-warning/10">
                <AlertDescription className="text-xs text-foreground">
                  {t('passthroughTruncated', { count: String(handoff.expenseCount) })}
                </AlertDescription>
              </Alert>
            )}

            {effectiveFinanceEnabled ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-buyer`} className="text-xs">
                    {t('passthroughBuyerLabel')}
                  </Label>
                  <PartyCombobox
                    value={clientPartyId}
                    onChange={(nextId) => {
                      rotateOnEdit();
                      setClientPartyIdDraft(nextId);
                    }}
                    noneLabel={t('voucherNoParty')}
                    inputProps={{
                      id: `${idPrefix}-buyer`,
                      className: 'min-h-11 text-xs',
                    }}
                    testId="expense-passthrough-buyer-picker"
                  />
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${idPrefix}-vat`} className="text-xs">
                      {t('passthroughVatLabel')}
                    </Label>
                    <NativeSelect
                      id={`${idPrefix}-vat`}
                      value={vatRate}
                      aria-describedby={selectedVatExpired ? vatWarningId : undefined}
                      onChange={(e) => {
                        rotateOnEdit();
                        setVatRateDraft(e.target.value as ProjectMilestoneVatRate);
                      }}
                      className="w-full text-xs [&>select]:min-h-11"
                      data-testid="expense-passthrough-vat-select"
                    >
                      {vatRateOptions.map((rate) => (
                        <NativeSelectOption key={rate} value={rate}>
                          {rate}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {selectedVatExpired && (
                      <p id={vatWarningId} className="text-xs text-destructive" data-testid="expense-passthrough-vat-warning">
                        {t('passthroughVatReducedExpiredWarning', { date: effectiveVatDate })}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={`${idPrefix}-invoice-date`} className="text-xs">
                      {t('passthroughInvoiceDateLabel')}
                    </Label>
                    <DateInput
                      id={`${idPrefix}-invoice-date`}
                      value={invoiceDate}
                      inputClassName="min-h-11"
                      aria-invalid={errKey === 'invoiceDateInvalidError' || undefined}
                      aria-describedby={errKey === 'invoiceDateInvalidError' ? errId : undefined}
                      onChange={(nextDate) => {
                        rotateOnEdit();
                        setInvoiceDate(nextDate);
                      }}
                      data-testid="expense-passthrough-date-input"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-invoice-ref`} className="text-xs">
                    {t('passthroughRefOptionalLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-invoice-ref`}
                    type="text"
                    maxLength={PROJECT_EXPENSE_INVOICE_REF_MAX}
                    value={invoiceRef}
                    placeholder={handoff.suggestedRef}
                    onChange={(e) => {
                      rotateOnEdit();
                      setInvoiceRefDraft(e.target.value);
                    }}
                    className="min-h-11 text-xs"
                    data-testid="expense-passthrough-ref-input"
                  />
                </div>

                {entities.length > 1 && (
                  <div className="space-y-1.5">
                    <Label htmlFor={`${idPrefix}-entity`} className="text-xs">
                      {t('legalEntityLabel')}
                    </Label>
                    <NativeSelect
                      id={`${idPrefix}-entity`}
                      value={legalEntityId}
                      onChange={(e) => {
                        rotateOnEdit();
                        setLegalEntityId(e.target.value);
                      }}
                      className="w-full text-xs [&>select]:min-h-11"
                      data-testid="expense-passthrough-entity-select"
                    >
                      <NativeSelectOption value="">{t('legalEntityDefault')}</NativeSelectOption>
                      {entities.map((ent) => (
                        <NativeSelectOption key={ent.id} value={ent.id}>
                          {ent.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}

                {requiresFx && (
                  <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3">
                    <div className="space-y-1.5">
                      <Label htmlFor={`${idPrefix}-fx-rate`} className="text-xs">
                        {t('exchangeRateLabel', { currency: handoff.projectCurrency })}
                      </Label>
                      <Input
                        id={`${idPrefix}-fx-rate`}
                        type="text"
                        inputMode="decimal"
                        value={exchangeRate}
                        placeholder={t('exchangeRatePlaceholder')}
                        aria-invalid={
                          errKey === 'rateRequiredError' ||
                          errKey === 'rateInvalidError' ||
                          errKey === 'vndOutOfRangeError' ||
                          undefined
                        }
                        aria-describedby={
                          errKey === 'rateRequiredError' ||
                          errKey === 'rateInvalidError' ||
                          errKey === 'vndOutOfRangeError'
                            ? errId
                            : undefined
                        }
                        onChange={(e) => {
                          rotateOnEdit();
                          setExchangeRate(e.target.value);
                        }}
                        className="min-h-11 bg-background text-xs tabular-nums"
                        data-testid="expense-passthrough-fx-input"
                      />
                    </div>
                    {vndPreview?.ok ? (
                      <div className="space-y-0.5 text-xs text-foreground tabular-nums" data-testid="expense-passthrough-vnd-preview">
                        <p>
                          {t('passthroughVndSubtotal', {
                            amount: formatDecimalMoney(vndPreview.subtotalVnd, locale),
                          })}
                        </p>
                        <p>
                          {t('passthroughVndTotal', {
                            vat: formatDecimalMoney(vndPreview.vatVnd, locale),
                            total: formatDecimalMoney(vndPreview.totalVnd, locale),
                          })}
                        </p>
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">{t('exchangeRateHint')}</p>
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                <Alert className="border-border bg-muted/30" data-testid="expense-passthrough-finance-off-hint">
                  <AlertDescription className="text-xs text-muted-foreground">
                    {t('passthroughFinanceOffHint')}
                  </AlertDescription>
                </Alert>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-manual-ref`} className="text-xs">
                    {t('passthroughManualRefLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-manual-ref`}
                    type="text"
                    maxLength={PROJECT_EXPENSE_INVOICE_REF_MAX}
                    value={invoiceRef}
                    placeholder={handoff.suggestedRef}
                    aria-invalid={errKey === 'invoiceRefRequiredError' || undefined}
                    aria-describedby={errKey === 'invoiceRefRequiredError' ? errId : undefined}
                    onChange={(e) => {
                      rotateOnEdit();
                      setInvoiceRefDraft(e.target.value);
                    }}
                    className="min-h-11 text-xs"
                    data-testid="expense-passthrough-ref-input"
                  />
                </div>
              </>
            )}

            {errKey && <ErrorText id={errId}>{t(errKey)}</ErrorText>}
            {createDraftMutation.error && <ErrorText>{errorMessage(createDraftMutation.error)}</ErrorText>}

            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={createDraftMutation.isPending}
                onClick={() => onOpenChange(false)}
              >
                {t('cancelBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={createDraftMutation.isPending}
                loading={createDraftMutation.isPending}
                data-testid="expense-passthrough-submit-btn"
              >
                {createDraftMutation.isPending
                  ? t('passthroughSubmittingBtn')
                  : effectiveFinanceEnabled
                    ? t('passthroughConfirmDraftBtn')
                    : t('passthroughConfirmManualBtn')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ProjectExpensePassthroughDialog(props: ProjectExpensePassthroughDialogProps) {
  if (!props.open) {
    return null;
  }
  return (
    <ProjectExpensePassthroughDialogContent
      onOpenChange={props.onOpenChange}
      slug={props.slug}
      projectId={props.projectId}
      projectClientPartyId={props.projectClientPartyId}
      selectedExpenseIds={props.selectedExpenseIds}
      financeEnabled={props.financeEnabled}
      onCompleted={props.onCompleted}
    />
  );
}
