// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8A UI (#5420, B1): post-trip business expense reimbursement & sandboxed Ly receipt OCR
// on `/hr/my` (`HrSelfTripExpensesCard`) and manager/accountant review & settlement on `/hr/employees`
// (`HrManagerTripExpensesCard`).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_RECEIPT_OCR_ALLOWED_MIMES,
  HR_RECEIPT_OCR_MAX_BYTES,
  HR_TRIP_EXPENSE_CATEGORIES,
  HR_TRIP_EXPENSE_STATUSES,
  vietnamToday,
  type HrReceiptAttachmentMeta,
  type HrReceiptOcrAllowedMime,
  type HrReceiptOcrAutofillResult,
  type HrSelfTripExpenseDuplicateCheck,
  type HrTripExpenseCategory,
  type HrTripExpenseSettlementMode,
  type HrTripExpenseStatus,
  type HrTripExpenseView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  formatHrCanonicalForLocale,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
  useHrCurrencyDefault,
} from '../lib/hr-currency.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

const EXPENSE_STATUS_BADGE: Record<
  HrTripExpenseStatus,
  'secondary' | 'warning' | 'success' | 'destructive' | 'outline'
> = {
  draft: 'secondary',
  submitted: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
};

const invalidateHr = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

const normalizeAmountString = (raw: string, currency?: string, locale?: Locale) =>
  currency && locale
    ? normalizeHrCurrencyInput(raw, currency, locale, 2)
    : raw.replaceAll(',', '.').replace(/[^\d.]/g, '');

export function countFormDuplicateMatches(
  form: {
    invoiceNumber: string;
    amount: string;
    expenseOn: string;
    receiptSha256: string | null;
  },
  items: readonly HrTripExpenseView[],
  currency?: string,
  locale?: Locale,
): number {
  const normInv = form.invoiceNumber.trim().toLowerCase();
  const cleanedAmount = normalizeAmountString(form.amount.trim(), currency, locale);
  let parsedAmount: ReturnType<typeof money> | null = null;
  if (/^\d{1,12}(\.\d{1,2})?$/.test(cleanedAmount)) {
    try {
      const dec = money(cleanedAmount);
      if (dec.greaterThan(0)) parsedAmount = dec;
    } catch {
      parsedAmount = null;
    }
  }

  const matchedIds = new Set<string>();
  for (const item of items) {
    if (item.status !== 'draft' && item.status !== 'submitted' && item.status !== 'approved') {
      continue;
    }
    const itemNormInv = item.invoiceNumber?.trim().toLowerCase() ?? '';
    const tupleMatches =
      normInv.length > 0 &&
      itemNormInv === normInv &&
      item.expenseOn === form.expenseOn &&
      parsedAmount !== null &&
      money(item.amount).equals(parsedAmount);
    const shaMatches =
      form.receiptSha256 !== null &&
      item.receipt !== null &&
      item.receipt.sha256 === form.receiptSha256;
    if (tupleMatches || shaMatches) {
      matchedIds.add(item.id);
    }
  }
  return matchedIds.size;
}

function buildDuplicateProbeInput(
  form: {
    linked: boolean;
    hasApprovedTrips: boolean;
    invoiceNumber: string;
    amount: string;
    expenseOn: string;
    receiptSha256: string | null;
  },
  currency?: string,
  locale?: Locale,
): HrSelfTripExpenseDuplicateCheck | null {
  if (!form.linked || !form.hasApprovedTrips) return null;
  if (!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(form.expenseOn)) return null;
  const cleanedAmount = normalizeAmountString(form.amount.trim(), currency, locale);
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(cleanedAmount) || /^0+(\.0+)?$/.test(cleanedAmount)) {
    return null;
  }
  const trimmedInvoice = form.invoiceNumber.trim();
  if (!trimmedInvoice && !form.receiptSha256) return null;
  return {
    expenseOn: form.expenseOn,
    amount: cleanedAmount,
    ...(trimmedInvoice ? { invoiceNumber: trimmedInvoice } : {}),
    ...(form.receiptSha256 ? { receiptSha256: form.receiptSha256 } : {}),
  };
}

function selfDuplicateWarningText(
  t: ReturnType<typeof useTranslations<'hrMy.stage8a'>>,
  item: HrTripExpenseView,
): string {
  const count = Math.max(1, item.duplicateMatchCount);
  const hasInvoice = item.duplicateReasons.includes('invoice_tuple');
  const hasSha = item.duplicateReasons.includes('receipt_sha256');
  if (hasInvoice && hasSha) return t('duplicateItemBothWarning', { count });
  if (hasSha) return t('duplicateItemShaWarning', { count });
  return t('duplicateItemInvoiceWarning', { count });
}

function managerDuplicateWarningText(
  t: ReturnType<typeof useTranslations<'hrEmployees.stage8aExpenses'>>,
  item: HrTripExpenseView,
): string {
  const count = Math.max(1, item.duplicateMatchCount);
  const hasInvoice = item.duplicateReasons.includes('invoice_tuple');
  const hasSha = item.duplicateReasons.includes('receipt_sha256');
  if (hasInvoice && hasSha) return t('duplicateBothAlert', { count });
  if (hasSha) return t('duplicateShaAlert', { count });
  return t('duplicateInvoiceAlert', { count });
}

function encodeBytesBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(''));
}

function inferReceiptMimeType(file: File): HrReceiptOcrAllowedMime | null {
  if ((HR_RECEIPT_OCR_ALLOWED_MIMES as readonly string[]).includes(file.type)) {
    return file.type as HrReceiptOcrAllowedMime;
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return null;
}

export function HrSelfTripExpensesCard() {
  const t = useTranslations('hrMy.stage8a');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const receiptInputId = useId();
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [tripRequestId, setTripRequestId] = useState('');
  const [category, setCategory] = useState<HrTripExpenseCategory>('transport');
  const [expenseOn, setExpenseOn] = useState(() => vietnamToday());
  const [amount, setAmount] = useHrCurrencyDefault((c) => (c === 'VND' ? '350000' : ''));
  const [vendorName, setVendorName] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [description, setDescription] = useState('');
  const [receipt, setReceipt] = useState<HrReceiptAttachmentMeta | null>(null);
  const [ocrResult, setOcrResult] = useState<HrReceiptOcrAutofillResult | null>(null);
  const [ocrSuggested, setOcrSuggested] = useState(false);
  const [ocrClientError, setOcrClientError] = useState<string | null>(null);
  const [submitDuplicateCount, setSubmitDuplicateCount] = useState<number | null>(null);
  const skipSubmitDupClearRef = useRef(false);

  useEffect(() => {
    if (skipSubmitDupClearRef.current) {
      skipSubmitDupClearRef.current = false;
      return;
    }
    setSubmitDuplicateCount(null);
  }, [invoiceNumber, amount, expenseOn, receipt]);

  const listQuery = useQuery({
    ...orpc.hr.self.businessTripExpenses.list.queryOptions({ input: { limit: 100 } }),
    ...ONCE,
  });

  const approvedTrips = listQuery.data?.approvedTrips ?? [];
  const selectedTripId = tripRequestId || approvedTrips[0]?.id || '';
  const items = listQuery.data?.items ?? [];
  const totals = listQuery.data?.totals ?? {
    draftTotal: '0',
    submittedTotal: '0',
    approvedTotal: '0',
    rejectedTotal: '0',
  };
  const linked = Boolean(listQuery.data?.employeeId);

  const scanReceipt = useMutation({
    mutationFn: async (file: File) => {
      const mimeType = inferReceiptMimeType(file);
      if (!mimeType) {
        throw new Error(t('ocrUnsupportedFile'));
      }
      if (file.size === 0 || file.size > HR_RECEIPT_OCR_MAX_BYTES) {
        throw new Error(t('ocrFileTooLarge'));
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fileBase64 = encodeBytesBase64(bytes);
      bytes.fill(0);

      return client.hr.self.businessTripExpenses.ocrAutofill({
        ...(selectedTripId ? { tripRequestId: selectedTripId } : {}),
        fileName: file.name,
        mimeType,
        fileBase64,
      });
    },
    onSuccess: (res) => {
      setOcrClientError(null);
      setReceipt(res.receiptMeta);
      setOcrResult(res);
      const draft = res.draft;
      if (draft) {
        setOcrSuggested(true);
        setCategory(draft.category);
        if (draft.expenseOn) setExpenseOn(draft.expenseOn);
        if (draft.amount) setAmount(formatHrCanonicalForLocale(draft.amount, locale));
        if (draft.vendorName) setVendorName(draft.vendorName);
        if (draft.invoiceNumber) setInvoiceNumber(draft.invoiceNumber);
        if (draft.description) setDescription(draft.description);
      }
    },
    onError: (err) => {
      setOcrResult(null);
      setOcrClientError(errorMessage(err));
    },
  });

  const normalizedExpenseAmount = normalizeAmountString(amount.trim(), orgCurrency, locale);
  const expenseAmountValid =
    /^\d{1,12}(\.\d{1,2})?$/.test(normalizedExpenseAmount) &&
    !/^0+(?:\.0+)?$/.test(normalizedExpenseAmount);
  const expenseAmountInvalid = amount.trim() !== '' && !expenseAmountValid;

  const submitExpense = useMutation({
    mutationFn: (saveAsDraft: boolean) =>
      client.hr.self.businessTripExpenses.submit({
        tripRequestId: selectedTripId,
        category,
        expenseOn,
        amount: normalizedExpenseAmount,
        ...(vendorName.trim() ? { vendorName: vendorName.trim() } : {}),
        ...(invoiceNumber.trim() ? { invoiceNumber: invoiceNumber.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(receipt ? { receipt } : {}),
        ocrSuggested,
        saveAsDraft,
      }),
    onSuccess: async (res) => {
      const hasDup = res.duplicateWarning === true;
      skipSubmitDupClearRef.current = hasDup;
      setVendorName('');
      setInvoiceNumber('');
      setDescription('');
      setReceipt(null);
      setOcrResult(null);
      setOcrSuggested(false);
      setSubmitDuplicateCount(hasDup ? Math.max(1, res.duplicateMatchCount ?? 1) : null);
      await invalidateHr();
    },
  });

  const submitDraft = useMutation({
    mutationFn: (expenseId: string) => client.hr.self.businessTripExpenses.submitDraft({ expenseId }),
    onSuccess: async (res) => {
      setSubmitDuplicateCount(
        res.duplicateWarning ? Math.max(1, res.duplicateMatchCount ?? 1) : null,
      );
      await invalidateHr();
    },
  });

  const cancelExpense = useMutation({
    mutationFn: (expenseId: string) => client.hr.self.businessTripExpenses.cancel({ expenseId }),
    onSuccess: async () => {
      setSubmitDuplicateCount(null);
      await invalidateHr();
    },
  });

  const localDuplicateCount = countFormDuplicateMatches(
    {
      invoiceNumber,
      amount,
      expenseOn,
      receiptSha256: receipt?.sha256 ?? null,
    },
    items,
    orgCurrency,
    locale,
  );

  const probeInput = buildDuplicateProbeInput(
    {
      linked,
      hasApprovedTrips: approvedTrips.length > 0,
      invoiceNumber,
      amount,
      expenseOn,
      receiptSha256: receipt?.sha256 ?? null,
    },
    orgCurrency,
    locale,
  );
  const probeKey = probeInput ? JSON.stringify(probeInput) : '';
  const [debouncedProbe, setDebouncedProbe] = useState<HrSelfTripExpenseDuplicateCheck | null>(probeInput);

  useEffect(() => {
    const next: HrSelfTripExpenseDuplicateCheck | null = probeKey
      ? (JSON.parse(probeKey) as HrSelfTripExpenseDuplicateCheck)
      : null;
    const timer = setTimeout(() => {
      setDebouncedProbe(next);
    }, 250);
    return () => clearTimeout(timer);
  }, [probeKey]);

  const fallbackProbeInput: HrSelfTripExpenseDuplicateCheck = debouncedProbe ?? {
    expenseOn: '2026-01-01',
    amount: '1',
  };
  const remoteDuplicateQuery = useQuery({
    ...orpc.hr.self.businessTripExpenses.checkDuplicate.queryOptions({
      input: fallbackProbeInput,
    }),
    enabled: debouncedProbe !== null,
    retry: false,
    ...ONCE,
  });

  const formDuplicateCount = Math.max(
    localDuplicateCount,
    debouncedProbe !== null ? (remoteDuplicateQuery.data?.duplicateMatchCount ?? 0) : 0,
  );

  const handleReceiptChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || scanReceipt.isPending) return;
    setOcrClientError(null);
    scanReceipt.mutate(file);
  };

  const handleSubmitForm = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedTripId || !expenseAmountValid) return;
    submitExpense.mutate(false);
  };

  return (
    <Card className="p-6" data-testid="hr-self-trip-expense-card">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {linked && (
          <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-self-trip-expense-totals">
            {t('totalsSummary', {
              draft: f.money(totals.draftTotal),
              submitted: f.money(totals.submittedTotal),
              approved: f.money(totals.approvedTotal),
            })}
          </p>
        )}
      </div>

      {listQuery.error && <ErrorText>{errorMessage(listQuery.error)}</ErrorText>}

      {linked && approvedTrips.length === 0 && (
        <p className="mb-4 rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground" data-testid="hr-self-trip-expense-no-trips">
          {t('noApprovedTrips')}
        </p>
      )}

      {linked && approvedTrips.length > 0 && (
        <form onSubmit={handleSubmitForm} className="mb-6 space-y-4" data-testid="hr-self-trip-expense-form">
          <div className="rounded-lg border bg-muted/30 p-3" data-testid="hr-receipt-ocr-panel">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium text-foreground">{t('ocrTitle')}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('ocrNotice')}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileRef}
                  id={receiptInputId}
                  type="file"
                  accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
                  className="sr-only"
                  tabIndex={-1}
                  aria-hidden="true"
                  disabled={scanReceipt.isPending || submitExpense.isPending}
                  onChange={handleReceiptChange}
                  data-testid="hr-receipt-ocr-input"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  disabled={scanReceipt.isPending || submitExpense.isPending}
                  loading={scanReceipt.isPending}
                  onClick={() => fileRef.current?.click()}
                  data-testid="hr-receipt-ocr-upload"
                >
                  {scanReceipt.isPending ? t('ocrScanning') : t('ocrUploadBtn')}
                </Button>
                {receipt && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setReceipt(null);
                      setOcrResult(null);
                      setOcrSuggested(false);
                    }}
                    data-testid="hr-receipt-ocr-clear"
                  >
                    {t('ocrClearReceipt')}
                  </Button>
                )}
              </div>
            </div>
            {receipt && (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span data-testid="hr-receipt-attached-name">
                  {receipt.filename} ({Math.max(1, Math.ceil(receipt.sizeBytes / 1024))} KB)
                </span>
                {ocrResult?.draft && (
                  <Badge variant="warning" data-testid="hr-receipt-tainted-badge">
                    {t('ocrTaintedBadge')}
                  </Badge>
                )}
              </div>
            )}
            {ocrResult && (
              <p className="mt-1.5 text-xs text-muted-foreground" role="status" data-testid="hr-receipt-ocr-status">
                {ocrResult.draft?.ai.ok ? t('ocrAiUsed') : t('ocrDeterministicNotice')}
              </p>
            )}
            {ocrClientError && <ErrorText>{ocrClientError}</ErrorText>}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className={`space-y-1 sm:col-span-2 lg:col-span-3 ${PHONE_SELECT_TARGET}`}>
              <Label htmlFor="trip-exp-trip">{t('tripLabel')}</Label>
              <NativeSelect
                id="trip-exp-trip"
                value={selectedTripId}
                onChange={(e) => setTripRequestId(e.target.value)}
                data-testid="hr-self-trip-expense-trip-select"
              >
                {approvedTrips.map((tr) => (
                  <NativeSelectOption key={tr.id} value={tr.id}>
                    {t('tripOption', {
                      destination: tr.destination ?? '-',
                      start: tr.startOn,
                      end: tr.endOn,
                      reimbursed: f.money(tr.reimbursedApprovedTotal),
                      allowance: f.money(tr.estimatedAllowance),
                    })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className={`space-y-1 ${PHONE_SELECT_TARGET}`}>
              <Label htmlFor="trip-exp-category">{t('categoryLabel')}</Label>
              <NativeSelect
                id="trip-exp-category"
                value={category}
                onChange={(e) => setCategory(e.target.value as HrTripExpenseCategory)}
                data-testid="hr-self-trip-expense-category"
              >
                {HR_TRIP_EXPENSE_CATEGORIES.map((cat) => (
                  <NativeSelectOption key={cat} value={cat}>
                    {t(`categories.${cat}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="trip-expense-date">{t('expenseOnLabel')}</Label>
              <Input
                id="trip-expense-date"
                type="date"
                value={expenseOn}
                onChange={(e) => setExpenseOn(e.target.value)}
                required
                className={PHONE_TARGET}
                data-testid="hr-self-trip-expense-date"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="trip-exp-amount">{t('amountLabel', { currency: orgCurrency })}</Label>
              <Input
                id="trip-exp-amount"
                inputMode="decimal"
                value={amount}
                aria-invalid={expenseAmountInvalid || undefined}
                aria-describedby={expenseAmountInvalid ? 'trip-exp-amount-error' : undefined}
                onChange={(e) => setAmount(sanitizeHrMoneyInput(e.target.value))}
                required
                className={PHONE_TARGET}
                data-testid="hr-self-trip-expense-amount"
              />
              {expenseAmountInvalid && (
                <p
                  id="trip-exp-amount-error"
                  role="alert"
                  className="text-xs text-destructive"
                  data-testid="hr-self-trip-expense-amount-error"
                >
                  {t('amountInvalid')}
                </p>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="trip-exp-vendor">{t('vendorLabel')}</Label>
              <Input
                id="trip-exp-vendor"
                value={vendorName}
                onChange={(e) => setVendorName(e.target.value)}
                placeholder={t('vendorPlaceholder')}
                maxLength={200}
                className={PHONE_TARGET}
                data-testid="hr-self-trip-expense-vendor"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="trip-exp-invoice">{t('invoiceLabel')}</Label>
              <Input
                id="trip-exp-invoice"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                placeholder={t('invoicePlaceholder')}
                maxLength={100}
                className={PHONE_TARGET}
                data-testid="hr-self-trip-expense-invoice"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="trip-exp-desc">{t('descriptionLabel')}</Label>
              <Input
                id="trip-exp-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('descriptionPlaceholder')}
                maxLength={1000}
                className={PHONE_TARGET}
                data-testid="hr-self-trip-expense-desc"
              />
            </div>
          </div>

          {formDuplicateCount > 0 && (
            <p
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
              data-testid="hr-self-trip-expense-form-duplicate-warning"
            >
              {t('duplicateFormWarning', { count: formDuplicateCount })}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              loading={submitExpense.isPending && submitExpense.variables === false}
              disabled={submitExpense.isPending || !selectedTripId || !expenseAmountValid}
              className={PHONE_TARGET}
              data-testid="hr-self-trip-expense-submit"
            >
              {t('submitBtn')}
            </Button>
            <Button
              type="button"
              variant="outline"
              loading={submitExpense.isPending && submitExpense.variables === true}
              disabled={submitExpense.isPending || !selectedTripId || !expenseAmountValid}
              className={PHONE_TARGET}
              onClick={() => submitExpense.mutate(true)}
              data-testid="hr-self-trip-expense-save-draft"
            >
              {t('saveDraftBtn')}
            </Button>
          </div>
          {submitDuplicateCount !== null && (
            <p
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
              data-testid="hr-self-trip-expense-submit-duplicate-notice"
            >
              {t('duplicateSubmitNotice', { count: submitDuplicateCount })}
            </p>
          )}
          {submitExpense.error && <ErrorText>{errorMessage(submitExpense.error)}</ErrorText>}
        </form>
      )}

      <div className="space-y-2">
        <h3 className="text-sm font-medium">{t('myExpensesTitle')}</h3>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('myExpensesEmpty')}</p>
        ) : (
          <div className="space-y-2">
            {items.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm"
                data-testid="hr-self-trip-expense-item"
              >
                <div className="space-y-0.5">
                  <div className="font-medium">
                    {t(`categories.${item.category}`)} | {item.expenseOn} |{' '}
                    <span className="tabular-nums">{f.money(item.amount)}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {item.tripDestination ?? '-'}
                    {item.vendorName ? ` · ${item.vendorName}` : ''}
                    {item.invoiceNumber ? ` · #${item.invoiceNumber}` : ''}
                    {item.description ? ` · ${item.description}` : ''}
                  </p>
                  {item.settlementMode === 'payroll' && item.settlementMonth && (
                    <p className="text-xs text-muted-foreground">
                      {t('settlementPayroll', { month: item.settlementMonth })}
                    </p>
                  )}
                  {item.settlementMode === 'voucher' && (
                    <p className="text-xs text-muted-foreground">{t('settlementVoucher')}</p>
                  )}
                  {item.duplicateWarning && (
                    <p
                      role="status"
                      className="mt-1 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
                      data-testid="hr-self-trip-expense-duplicate-warning"
                    >
                      {selfDuplicateWarningText(t, item)}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {item.duplicateWarning && (
                    <Badge variant="warning" data-testid="hr-self-trip-expense-duplicate-badge">
                      {t('duplicateBadge')}
                    </Badge>
                  )}
                  <Badge variant={EXPENSE_STATUS_BADGE[item.status]}>{t(`statuses.${item.status}`)}</Badge>
                  {item.canSubmitDraft && (
                    <Button
                      type="button"
                      size="sm"
                      loading={submitDraft.isPending && submitDraft.variables === item.id}
                      disabled={submitDraft.isPending || cancelExpense.isPending}
                      aria-label={t('submitDraftAria', { date: item.expenseOn })}
                      className={PHONE_TARGET}
                      onClick={() => submitDraft.mutate(item.id)}
                      data-testid="hr-self-trip-expense-submit-draft"
                    >
                      {t('submitDraftBtn')}
                    </Button>
                  )}
                  {item.canCancel && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      loading={cancelExpense.isPending && cancelExpense.variables === item.id}
                      disabled={submitDraft.isPending || cancelExpense.isPending}
                      aria-label={t('cancelAria', { date: item.expenseOn })}
                      className={PHONE_TARGET}
                      onClick={() => cancelExpense.mutate(item.id)}
                      data-testid="hr-self-trip-expense-cancel"
                    >
                      {t('cancelBtn')}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {submitDraft.error && <ErrorText>{errorMessage(submitDraft.error)}</ErrorText>}
        {cancelExpense.error && <ErrorText>{errorMessage(cancelExpense.error)}</ErrorText>}
      </div>
    </Card>
  );
}

interface ExpenseApprovalDraftState {
  mode: HrTripExpenseSettlementMode;
  month: string;
  voucherType: 'bank_debit' | 'cash_payment';
  cashAccount: string;
  expenseAccount: string;
  note: string;
}

export function HrManagerTripExpensesCard(props: { legalEntityId?: string | undefined } = {}) {
  const t = useTranslations('hrEmployees.stage8aExpenses');
  const tm = useTranslations('hrMy.stage8a');
  const f = useFormat();

  const [statusFilter, setStatusFilter] = useState<string>('submitted');
  const [drafts, setDrafts] = useState<Record<string, ExpenseApprovalDraftState>>({});
  const [notice, setNotice] = useState<{ kind: 'payroll' | 'awaiting' | 'voucher'; month?: string } | null>(null);

  const listQuery = useQuery({
    ...orpc.hr.businessTrips.expenses.list.queryOptions({
      input: {
        ...(props.legalEntityId ? { legalEntityId: props.legalEntityId } : {}),
        ...(statusFilter ? { status: statusFilter as HrTripExpenseStatus } : {}),
        limit: 100,
      },
    }),
    ...ONCE,
  });

  const items = listQuery.data?.items ?? [];
  const totals = listQuery.data?.totals ?? {
    draftTotal: '0',
    submittedTotal: '0',
    approvedTotal: '0',
    rejectedTotal: '0',
  };
  const lockedMonths = new Set(listQuery.data?.lockedMonths ?? []);

  const getDraft = (item: HrTripExpenseView): ExpenseApprovalDraftState => {
    const cur = drafts[item.id];
    if (cur) return cur;
    return {
      mode: 'payroll',
      month: item.expenseOn.slice(0, 7),
      voucherType: 'bank_debit',
      cashAccount: '1121',
      expenseAccount: '6422',
      note: '',
    };
  };

  const updateDraft = (item: HrTripExpenseView, patch: Partial<ExpenseApprovalDraftState>) => {
    setDrafts((prev) => ({
      ...prev,
      [item.id]: { ...getDraft(item), ...patch },
    }));
  };

  const approveMutation = useMutation({
    mutationFn: ({ item, state }: { item: HrTripExpenseView; state: ExpenseApprovalDraftState }) => {
      const trimmedNote = state.note.trim();
      if (state.mode === 'payroll') {
        return client.hr.businessTrips.expenses.approve({
          expenseId: item.id,
          settlementMode: 'payroll',
          settlementMonth: state.month.trim(),
          ...(trimmedNote ? { note: trimmedNote } : {}),
        });
      }
      return client.hr.businessTrips.expenses.approve({
        expenseId: item.id,
        settlementMode: 'voucher',
        voucherType: state.voucherType,
        voucherDate: item.expenseOn,
        cashAccount: state.cashAccount.trim() || (state.voucherType === 'cash_payment' ? '1111' : '1121'),
        expenseAccount: state.expenseAccount.trim() || '6422',
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
    },
    onSuccess: async (res, vars) => {
      if (res.settlementMode === 'voucher') {
        setNotice({ kind: 'voucher' });
      } else {
        const month = res.settlementMonth ?? vars.state.month;
        setNotice({ kind: res.payrollSynced ? 'payroll' : 'awaiting', month });
      }
      await invalidateHr();
    },
  });

  const rejectMutation = useMutation({
    mutationFn: ({ expenseId, note }: { expenseId: string; note: string }) => {
      const trimmed = note.trim();
      return client.hr.businessTrips.expenses.reject({
        expenseId,
        ...(trimmed ? { note: trimmed } : {}),
      });
    },
    onSuccess: async () => {
      setNotice(null);
      await invalidateHr();
    },
  });

  return (
    <Card className="p-6" data-testid="hr-trip-expense-queue">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">{t('title')}</h3>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-trip-expense-totals">
            {t('totalsSummary', {
              submitted: f.money(totals.submittedTotal),
              approved: f.money(totals.approvedTotal),
              rejected: f.money(totals.rejectedTotal),
            })}
          </p>
          <div className={`flex items-center gap-2 ${PHONE_SELECT_TARGET}`}>
            <Label htmlFor="hr-trip-exp-status-filter" className="text-xs text-muted-foreground">
              {t('statusFilterLabel')}
            </Label>
            <NativeSelect
              id="hr-trip-exp-status-filter"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              data-testid="hr-trip-expense-status-filter"
            >
              <NativeSelectOption value="">{t('allStatuses')}</NativeSelectOption>
              {HR_TRIP_EXPENSE_STATUSES.map((st) => (
                <NativeSelectOption key={st} value={st}>
                  {tm(`statuses.${st}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
      </div>

      {listQuery.error && <ErrorText>{errorMessage(listQuery.error)}</ErrorText>}

      {notice && (
        <p role="status" className="mb-3 text-xs text-muted-foreground" data-testid="hr-trip-expense-notice">
          {notice.kind === 'voucher'
            ? t('approvedVoucherNotice')
            : notice.kind === 'payroll'
              ? t('approvedPayrollNotice', { month: notice.month ?? '' })
              : t('approvedAwaitingPayrollNotice', { month: notice.month ?? '' })}
        </p>
      )}

      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const st = getDraft(item);
            const payrollMonthLocked = st.mode === 'payroll' && lockedMonths.has(st.month.trim());
            const busy = approveMutation.isPending || rejectMutation.isPending;

            return (
              <div
                key={item.id}
                className="space-y-3 rounded-md border p-3 text-sm"
                data-testid="hr-trip-expense-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium">
                    {item.employeeName} | {tm(`categories.${item.category}`)} | {item.expenseOn} |{' '}
                    <span className="tabular-nums">{f.money(item.amount)}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {item.duplicateWarning && (
                      <Badge variant="warning" data-testid="hr-trip-expense-duplicate-badge">
                        {t('duplicateBadge', { count: Math.max(1, item.duplicateMatchCount) })}
                      </Badge>
                    )}
                    {item.ocrSuggested && <Badge variant="outline">{t('ocrBadge')}</Badge>}
                    {item.settlementMode === 'payroll' && item.settlementMonth && (
                      <Badge variant="secondary">
                        {t('settledPayrollBadge', { month: item.settlementMonth })}
                      </Badge>
                    )}
                    {item.settlementMode === 'voucher' && (
                      <Badge variant="secondary">{t('settledVoucherBadge')}</Badge>
                    )}
                    <Badge variant={EXPENSE_STATUS_BADGE[item.status]}>{tm(`statuses.${item.status}`)}</Badge>
                  </div>
                </div>

                {item.duplicateWarning && (
                  <p
                    role="alert"
                    className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
                    data-testid="hr-trip-expense-duplicate-warning"
                  >
                    {managerDuplicateWarningText(t, item)}
                  </p>
                )}

                <div className="space-y-0.5 text-xs text-muted-foreground">
                  <p>
                    {t('tripSummary', {
                      destination: item.tripDestination ?? '-',
                      start: item.tripStartOn,
                      end: item.tripEndOn,
                      allowance: f.money(item.tripEstimatedAllowance),
                    })}
                  </p>
                  {(item.vendorName || item.invoiceNumber || item.description) && (
                    <p>
                      {[
                        item.vendorName,
                        item.invoiceNumber ? `#${item.invoiceNumber}` : null,
                        item.description,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                  {item.receipt && (
                    <p>
                      {t('receiptLabel', {
                        filename: item.receipt.filename,
                        sizeKb: String(Math.max(1, Math.ceil(item.receipt.sizeBytes / 1024))),
                      })}
                    </p>
                  )}
                </div>

                {(item.canApprove || item.canReject) && (
                  <div className="space-y-2 border-t pt-2">
                    {item.canApprove && (
                      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                        <div className={`space-y-1 ${PHONE_SELECT_TARGET}`}>
                          <Label htmlFor={`exp-mode-${item.id}`} className="text-xs">
                            {t('settlementModeLabel')}
                          </Label>
                          <NativeSelect
                            id={`exp-mode-${item.id}`}
                            value={st.mode}
                            onChange={(e) =>
                              updateDraft(item, { mode: e.target.value as HrTripExpenseSettlementMode })
                            }
                            data-testid="hr-trip-expense-mode-select"
                          >
                            <NativeSelectOption value="payroll">{t('modePayroll')}</NativeSelectOption>
                            <NativeSelectOption value="voucher">{t('modeVoucher')}</NativeSelectOption>
                          </NativeSelect>
                        </div>

                        {st.mode === 'payroll' ? (
                          <div className="space-y-1">
                            <Label htmlFor={`exp-month-${item.id}`} className="text-xs">
                              {t('settlementMonthLabel')}
                            </Label>
                            <Input
                              id={`exp-month-${item.id}`}
                              value={st.month}
                              onChange={(e) => updateDraft(item, { month: e.target.value })}
                              placeholder="YYYY-MM"
                              className={PHONE_TARGET}
                              data-testid="hr-trip-expense-month-input"
                            />
                          </div>
                        ) : (
                          <>
                            <div className={`space-y-1 ${PHONE_SELECT_TARGET}`}>
                              <Label htmlFor={`exp-vtype-${item.id}`} className="text-xs">
                                {t('voucherTypeLabel')}
                              </Label>
                              <NativeSelect
                                id={`exp-vtype-${item.id}`}
                                value={st.voucherType}
                                onChange={(e) => {
                                  const vt = e.target.value as 'bank_debit' | 'cash_payment';
                                  updateDraft(item, {
                                    voucherType: vt,
                                    cashAccount: vt === 'cash_payment' ? '1111' : '1121',
                                  });
                                }}
                                data-testid="hr-trip-expense-voucher-type"
                              >
                                <NativeSelectOption value="bank_debit">
                                  {t('voucherBankDebit')}
                                </NativeSelectOption>
                                <NativeSelectOption value="cash_payment">
                                  {t('voucherCashPayment')}
                                </NativeSelectOption>
                              </NativeSelect>
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`exp-cash-${item.id}`} className="text-xs">
                                {t('cashAccountLabel')}
                              </Label>
                              <Input
                                id={`exp-cash-${item.id}`}
                                value={st.cashAccount}
                                onChange={(e) => updateDraft(item, { cashAccount: e.target.value })}
                                className={PHONE_TARGET}
                                data-testid="hr-trip-expense-cash-account"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`exp-acct-${item.id}`} className="text-xs">
                                {t('expenseAccountLabel')}
                              </Label>
                              <Input
                                id={`exp-acct-${item.id}`}
                                value={st.expenseAccount}
                                onChange={(e) => updateDraft(item, { expenseAccount: e.target.value })}
                                className={PHONE_TARGET}
                                data-testid="hr-trip-expense-expense-account"
                              />
                            </div>
                          </>
                        )}
                      </div>
                    )}

                    {payrollMonthLocked && (
                      <p className="text-xs font-medium text-warning" data-testid="hr-trip-expense-month-locked">
                        {t('monthLockedNotice', { month: st.month.trim() })}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <Label htmlFor={`exp-note-${item.id}`} className="sr-only">
                        {t('notePlaceholder')}
                      </Label>
                      <Input
                        id={`exp-note-${item.id}`}
                        value={st.note}
                        onChange={(e) => updateDraft(item, { note: e.target.value })}
                        placeholder={t('notePlaceholder')}
                        className={`max-w-xs ${PHONE_TARGET}`}
                        data-testid="hr-trip-expense-note"
                      />
                      {item.canApprove && (
                        <Button
                          type="button"
                          size="sm"
                          loading={approveMutation.isPending && approveMutation.variables?.item.id === item.id}
                          disabled={busy || payrollMonthLocked}
                          aria-label={t('approveAria', { name: item.employeeName })}
                          className={PHONE_TARGET}
                          onClick={() => approveMutation.mutate({ item, state: st })}
                          data-testid="hr-trip-expense-approve"
                        >
                          {t('approveBtn')}
                        </Button>
                      )}
                      {item.canReject && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          loading={rejectMutation.isPending && rejectMutation.variables?.expenseId === item.id}
                          disabled={busy}
                          aria-label={t('rejectAria', { name: item.employeeName })}
                          className={PHONE_TARGET}
                          onClick={() => rejectMutation.mutate({ expenseId: item.id, note: st.note })}
                          data-testid="hr-trip-expense-reject"
                        >
                          {t('rejectBtn')}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {approveMutation.error && <ErrorText>{errorMessage(approveMutation.error)}</ErrorText>}
      {rejectMutation.error && <ErrorText>{errorMessage(rejectMutation.error)}</ErrorText>}
    </Card>
  );
}
