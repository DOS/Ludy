// SPDX-License-Identifier: AGPL-3.0-only
// The approved payments to suppliers waiting for the bank (#3113 S3b-2, #3700; batch cash-out summary, mixed-currency guard, Global clarity, and last4-only CSV #12691), for owners and admins:
// pick the payments and download one bank file (xlsx) to upload to the bank. Ludy never moves money.
// A sensitive read: it needs a second factor used in the last 5 minutes (the StepUpPrompt repeats the refused request). A refusal that belongs to one payment is shown on that payment's own row
// (by its id, never a holder, a number or an amount); a payment that already has a file asks for a confirmation before a second one is made, and that confirmation is audited.
// An approved payment can be cancelled with a reason (#7272, finance.supplier_payment.cancel, R2); a payment stopped because the supplier's account changed is listed so it can be asked for again.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SUPPLIER_PAYMENT_BANK_FILE_MAX,
  isGlobalPack,
  type SupplierPayment,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { PaymentConfirm } from './supplier-payment-confirm.tsx';
import { SupplierDisbursementPanel } from './supplier-disbursement-panel.tsx';
import { SupplierVietQrSheet } from './supplier-vietqr-sheet.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText, Field, LoadError } from './ui.tsx';
import { apiFetch, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { ApiError } from '../lib/errors.ts';
import { parseOrgPathname } from '../lib/org-path.ts';
import {
  approvedPaymentBatchCsvFilename,
  buildApprovedPaymentBatchCsv,
  downloadSupplierPlannerCsv,
  normalizeCurrencyCode,
  summarizeApprovedPaymentBatch,
  validatePaymentBatchCurrencyMix,
} from '../lib/supplier-payment-planner.ts';
import { useFormat } from '../i18n/provider.tsx';

// One approved payment's cancel: a button, then a short form that asks for the reason (kept in the books, not in the audit). Focus moves into the form and returns to the button when it closes.
export function PaymentCancel({ payment, name, onCancelled, defaultOpen = false }: { payment: SupplierPayment; name: string; onCancelled?: (paymentId: string) => void; defaultOpen?: boolean }) {
  const t = useTranslations('vendors.payments');
  const [open, setOpen] = useState(defaultOpen);
  const [reason, setReason] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useMutation(
    orpc.supplierPayment.cancel.mutationOptions({
      onSuccess: () => {
        setOpen(false);
        setReason('');
        onCancelled?.(payment.id);
      },
      // A refusal (the payment is no longer approved) means the list is out of date: read it again either way.
      onSettled: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.supplierPayment.key() });
      },
    }),
  );
  const close = () => {
    setOpen(false);
    cancel.reset();
    // The form is gone on the next render, so focus goes back to the button once it is there.
    setTimeout(() => trigger.current?.focus(), 0);
  };
  if (!open) {
    return (
      <Button
        ref={trigger}
        type="button"
        size="sm"
        variant="ghost"
        className="mt-1 min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen(true)}
        aria-label={t('cancelOf', { name })}
        data-testid="supplier-payment-cancel"
      >
        {t('cancel')}
      </Button>
    );
  }
  const trimmed = reason.trim();
  return (
    <form
      className="mt-2 space-y-2"
      aria-label={t('cancelOf', { name })}
      data-testid="supplier-payment-cancel-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (trimmed !== '' && !cancel.isPending) cancel.mutate({ paymentId: payment.id, reason: trimmed });
      }}
    >
      <p className="text-xs text-subtle-foreground">{payment.exportedAt !== null ? t('cancelExportedHint') : t('cancelHint')}</p>
      <Field label={t('cancelReason')}>
        {(control) => <Input {...control} autoFocus required aria-required="true" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} data-testid="supplier-payment-cancel-reason" />}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="sm"
          variant="destructive"
          className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          loading={cancel.isPending}
          disabled={trimmed === ''}
          data-testid="supplier-payment-cancel-confirm"
        >
          {t('cancelConfirm')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          disabled={cancel.isPending}
          onClick={close}
        >
          {t('cancelBack')}
        </Button>
      </div>
      {cancel.error && <ErrorText>{errorMessage(cancel.error)}</ErrorText>}
    </form>
  );
}

export function SupplierPaymentsPanel({
  names,
  legalEntityId,
  slug,
}: {
  names: ReadonlyMap<string, string>;
  legalEntityId?: string | undefined;
  slug?: string | undefined;
}) {
  const t = useTranslations('vendors.payments');
  const tb = useTranslations('vendors.payments.batchSummary');
  const f = useFormat();
  const org = useQuery(orpc.org.get.queryOptions());
  const routeSlug =
    slug ??
    (typeof window !== 'undefined' && window.location?.pathname
      ? parseOrgPathname(window.location.pathname)?.slug
      : undefined);
  // Fail-closed org slug guard: never leak a previous org's rows, Global pack mode, VietQR entry, or exports across a tenant switch.
  const orgMatchesSlug =
    routeSlug === undefined || org.data?.slug === undefined || org.data.slug === routeSlug;
  const isGlobalOrg = Boolean(orgMatchesSlug && org.data && isGlobalPack(org.data));
  const preferredCurrency =
    orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : undefined;
  // Fail closed: only verified Vietnam-pack owners and admins can see or open VietQR scan-to-pay.
  const canScanVietQr = Boolean(
    orgMatchesSlug && !isGlobalOrg && (org.data?.role === 'owner' || org.data?.role === 'admin'),
  );
  const list = useQuery({
    ...orpc.supplierPayment.list.queryOptions({ input: {} }),
    enabled: orgMatchesSlug,
  });
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [reexport, setReexport] = useState(false);
  const [vietQrPaymentId, setVietQrPaymentId] = useState<string | null>(null);
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const vietQrTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({ slug: routeSlug, legalEntityId }));

  if (seenScope.slug !== routeSlug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug: routeSlug, legalEntityId });
    setPicked(new Set());
    setReexport(false);
    setVietQrPaymentId(null);
    setExportedCount(null);
  }

  const scopedList = useMemo(
    () => (orgMatchesSlug ? (list.data ?? []) : []),
    [orgMatchesSlug, list.data],
  );
  const approved = useMemo(
    () => scopedList.filter((p) => p.status === 'approved'),
    [scopedList],
  );
  const stale = useMemo(() => {
    // Stopped because the supplier's account changed after the approval: only a new request brings it back, so it is named here instead of vanishing.
    // A stale row stays in the list for good, so one whose invoice was asked for again and approved or paid is not shown.
    const live = new Set(
      scopedList
        .filter((p) => p.status === 'approved' || p.status === 'paid')
        .map((p) => p.purchaseDocumentId),
    );
    return scopedList.filter((p) => p.status === 'stale' && !live.has(p.purchaseDocumentId));
  }, [scopedList]);

  const activePicked = useMemo(() => {
    if (picked.size === 0) return picked;
    const valid = new Set(approved.map((p) => p.id));
    const next = new Set<string>();
    for (const id of picked) {
      if (valid.has(id)) next.add(id);
    }
    return next;
  }, [approved, picked]);

  // Advance render clock when the list refetches or when the earliest active 24-hour hold expires.
  const [clockNow, setClockNow] = useState(() => Date.now());
  const now = list.dataUpdatedAt > clockNow ? list.dataUpdatedAt : clockNow;
  useEffect(() => {
    let earliestFutureMs = Number.POSITIVE_INFINITY;
    for (const p of approved) {
      if (p.payableAfter === null) continue;
      const ms = Date.parse(p.payableAfter);
      if (Number.isFinite(ms) && ms > now && ms < earliestFutureMs) {
        earliestFutureMs = ms;
      }
    }
    const delayMs = earliestFutureMs - now;
    // Only schedule for holds expiring within 25 hours (avoids 32-bit setTimeout overflow on distant dates).
    if (!Number.isFinite(delayMs) || delayMs <= 0 || delayMs > 25 * 60 * 60 * 1000) return;
    const timer = setTimeout(() => setClockNow(Date.now()), delayMs + 50);
    return () => clearTimeout(timer);
  }, [approved, now]);
  const approvedSummary = useMemo(
    () => summarizeApprovedPaymentBatch(approved, undefined, now, preferredCurrency),
    [approved, now, preferredCurrency],
  );
  const downloadable = useMemo(
    () =>
      approved.filter(
        (p) =>
          p.exportedAt === null &&
          (p.payableAfter === null || !(Date.parse(p.payableAfter) > now)),
      ),
    [approved, now],
  );
  const downloadableSummary = useMemo(
    () => summarizeApprovedPaymentBatch(downloadable, undefined, now, preferredCurrency),
    [downloadable, now, preferredCurrency],
  );
  const selectedSummary = useMemo(
    () => summarizeApprovedPaymentBatch(approved, activePicked, now, preferredCurrency),
    [approved, activePicked, now, preferredCurrency],
  );
  const csvTargetRows = useMemo(
    () => (activePicked.size > 0 ? approved.filter((p) => activePicked.has(p.id)) : approved),
    [approved, activePicked],
  );

  const activeVietQrPayment = useMemo(
    () =>
      vietQrPaymentId === null ? null : (approved.find((p) => p.id === vietQrPaymentId) ?? null),
    [approved, vietQrPaymentId],
  );
  useEffect(() => {
    if (!canScanVietQr) setVietQrPaymentId(null);
  }, [canScanVietQr]);
  useEffect(() => {
    if (vietQrPaymentId !== null && activeVietQrPayment === null) {
      setVietQrPaymentId(null);
    }
  }, [vietQrPaymentId, activeVietQrPayment]);
  const resolveVietQrTrigger = useCallback(
    () => (vietQrTriggerRef.current?.isConnected ? vietQrTriggerRef.current : null),
    [],
  );
  const download = useMutation({
    mutationFn: async (again: boolean): Promise<boolean> => {
      if (!orgMatchesSlug || activePicked.size === 0) return false;
      const selectedRows = approved.filter((p) => activePicked.has(p.id));
      if (!validatePaymentBatchCurrencyMix(selectedRows).valid) return false;
      const ids = [...activePicked].join(',');
      const response = await apiFetch(
        `/api/supplier-payment-bank-file/payments.xlsx?ids=${encodeURIComponent(ids)}${again ? '&reexport=1' : ''}`,
      );
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('fileName');
      a.click();
      URL.revokeObjectURL(url);
      return true;
    },
    onSuccess: async (downloaded) => {
      if (!downloaded) return;
      setPicked(new Set());
      setReexport(false);
      await queryClient.invalidateQueries({ queryKey: orpc.supplierPayment.key() });
    },
  });
  const resetDownload = download.reset;
  useEffect(() => {
    resetDownload();
  }, [routeSlug, legalEntityId, resetDownload]);

  if (!orgMatchesSlug) return null;

  // A list that could not be read is not an empty one: say so and offer the retry, so a person does not think nothing waits to be paid (DESIGN.md 5.3).
  if (list.error && !list.data)
    return (
      <div className="mb-6">
        <LoadError error={list.error} refetch={() => list.refetch()} isFetching={list.isFetching} />
      </div>
    );
  if (approved.length === 0 && stale.length === 0) return null;

  const staleNames = [...new Set(stale.map((p) => names.get(p.partyId)?.trim() ?? ''))].filter(Boolean).join(', ');
  const stepUp = isStepUpRequired(download.error);
  const refusal = download.error instanceof ApiError ? download.error : null;
  const refused = refusal?.paymentId ?? null;
  const toggle = (id: string, on: boolean) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
    download.reset();
    setReexport(false);
    setExportedCount(null);
  };
  // Quick-select only immediately downloadable payments (not in 24h hold and not already exported),
  // capped at SUPPLIER_PAYMENT_BANK_FILE_MAX (200) so the selection never exceeds the bank file limit.
  // Re-export of previously exported payments stays strictly manual.
  const selectDownloadableByCurrency = (currencyCode: string | null) => {
    const clickNow = Date.now();
    setClockNow(clickNow);
    const next = new Set<string>();
    for (const p of approved) {
      if (next.size >= SUPPLIER_PAYMENT_BANK_FILE_MAX) break;
      const isHeld = p.payableAfter !== null && Date.parse(p.payableAfter) > clickNow;
      if (isHeld || p.exportedAt !== null) continue;
      if (currencyCode === null || normalizeCurrencyCode(p.currency) === currencyCode) {
        next.add(p.id);
      }
    }
    setPicked(next);
    download.reset();
    setReexport(false);
    setExportedCount(null);
  };
  const clearSelection = () => {
    setPicked(new Set());
    download.reset();
    setReexport(false);
    setExportedCount(null);
  };

  const hold = (p: SupplierPayment) => p.payableAfter !== null && new Date(p.payableAfter).getTime() > now;
  const csvButtonLabel = activePicked.size > 0 ? tb('exportCsvSelected') : tb('exportCsv');
  const csvButtonAria =
    activePicked.size > 0
      ? tb('exportCsvSelectedAria', { count: String(csvTargetRows.length) })
      : tb('exportCsvAria', { count: String(csvTargetRows.length) });

  const handleExportBatchCsv = () => {
    if (!orgMatchesSlug || csvTargetRows.length === 0) return;
    const csv = buildApprovedPaymentBatchCsv({
      payments: csvTargetRows,
      names,
      selectedIds: activePicked,
      nowMs: Date.now(),
      formatHoldUntil: (iso) => f.dateTime(iso),
      labels: {
        headers: {
          supplier: tb('csvHeaders.supplier'),
          bank: tb('csvHeaders.bank'),
          accountLast4: tb('csvHeaders.accountLast4'),
          currency: tb('csvHeaders.currency'),
          amount: tb('csvHeaders.amount'),
          holdStatus: tb('csvHeaders.holdStatus'),
          exportStatus: tb('csvHeaders.exportStatus'),
          confirmationStatus: tb('csvHeaders.confirmationStatus'),
          approvedDate: tb('csvHeaders.approvedDate'),
          selected: tb('csvHeaders.selected'),
        },
        yes: tb('csvYes'),
        no: tb('csvNo'),
        unnamedSupplier: t('vietqr.supplierLabel'),
        holdReady: tb('csvHoldReady'),
        holdActive: (when) => tb('csvHoldActive', { when }),
        notExported: tb('csvNotExported'),
        exportedTimes: (count) => tb('csvExportedTimes', { count: String(count) }),
        unconfirmed: tb('csvUnconfirmed'),
        confirmChannels: {
          phone_on_file: t('confirmChannel.phone_on_file'),
          in_person: t('confirmChannel.in_person'),
          email_on_file: t('confirmChannel.email_on_file'),
        },
      },
    });
    const singleCurrency =
      activePicked.size > 0 && selectedSummary.currencies.length === 1
        ? selectedSummary.currencies[0]
        : approvedSummary.currencies.length === 1
          ? approvedSummary.currencies[0]
          : undefined;
    const filename = approvedPaymentBatchCsvFilename({
      orgSlug: routeSlug ?? org.data?.slug,
      currency: singleCurrency,
      selectedOnly: activePicked.size > 0,
    });
    if (downloadSupplierPlannerCsv(filename, csv)) {
      setExportedCount(csvTargetRows.length);
    }
  };

  return (
    <section
      className="mb-6 rounded-md border border-border p-4 print:hidden"
      aria-label={t('title')}
      data-testid="supplier-payments"
    >
      <p className="sr-only" role="status" aria-live="polite" data-testid="supplier-payments-live-status">
        {exportedCount !== null ? tb('exportedCsvStatus', { count: String(exportedCount) }) : ''}
      </p>
      <h2 className="mb-1 text-sm font-semibold">{t('title')}</h2>
      {approved.length > 0 && (
        <p className="mb-3 text-sm text-muted-foreground" data-testid="supplier-payments-hint">
          {isGlobalOrg ? tb('hintGlobal') : t('hint')}
        </p>
      )}
      {approved.length > 0 && (
        <section
          aria-label={tb('stripLabel')}
          className="mb-3 space-y-2 rounded-lg border border-border bg-muted/25 px-3 py-2.5"
          data-testid="supplier-payments-batch-summary"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-foreground" data-testid="supplier-payments-selected-count">
                {activePicked.size > 0
                  ? tb('selectedCount', { count: activePicked.size })
                  : tb('noneSelected')}
              </span>
              {activePicked.size === 0 && (
                <span className="text-subtle-foreground">
                  ({tb('approvedTotal')}: {f.number(approvedSummary.selectedCount)})
                </span>
              )}
              {(activePicked.size > 0 ? selectedSummary : approvedSummary).heldCount > 0 && (
                <Badge variant="secondary" data-testid="supplier-payments-held-count">
                  {tb('heldCount', {
                    count: String(
                      (activePicked.size > 0 ? selectedSummary : approvedSummary).heldCount,
                    ),
                  })}
                </Badge>
              )}
              {(activePicked.size > 0 ? selectedSummary : approvedSummary).exportedCount > 0 && (
                <Badge variant="secondary" data-testid="supplier-payments-exported-count">
                  {tb('exportedCount', {
                    count: String(
                      (activePicked.size > 0 ? selectedSummary : approvedSummary).exportedCount,
                    ),
                  })}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {downloadableSummary.currencies.length === 1 && downloadableSummary.selectedCount > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={tb('selectAllAria', {
                    count: String(Math.min(downloadableSummary.selectedCount, SUPPLIER_PAYMENT_BANK_FILE_MAX)),
                  })}
                  onClick={() => selectDownloadableByCurrency(null)}
                  data-testid="supplier-payments-select-all"
                >
                  {tb('selectAll')}
                </Button>
              ) : (
                downloadableSummary.byCurrency.map((group) => {
                  const pickableCount = Math.min(group.count, SUPPLIER_PAYMENT_BANK_FILE_MAX);
                  return (
                    <Button
                      key={group.currency}
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={tb('selectCurrencyAria', {
                        currency: group.currency,
                        count: String(pickableCount),
                      })}
                      onClick={() => selectDownloadableByCurrency(group.currency)}
                      data-testid={`supplier-payments-pick-currency-${group.currency}`}
                    >
                      {tb('selectCurrency', { currency: group.currency })} ({pickableCount})
                    </Button>
                  );
                })
              )}
              {activePicked.size > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={clearSelection}
                  data-testid="supplier-payments-clear-selection"
                >
                  {tb('clearSelection')}
                </Button>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(activePicked.size > 0 ? selectedSummary : approvedSummary).byCurrency.map((group) => (
              <Badge
                key={group.currency}
                variant="secondary"
                className="font-mono text-xs tabular-nums"
                data-testid={`supplier-payments-currency-total-${group.currency}`}
              >
                {group.currency}: {f.money(group.totalAmount, group.currency)} ({group.count})
              </Badge>
            ))}
          </div>
          {(isGlobalOrg || approvedSummary.hasNonVnd) && (
            <p className="text-xs text-subtle-foreground" data-testid="supplier-payments-global-note">
              {tb('globalNonVndNote')}
            </p>
          )}
        </section>
      )}
      {selectedSummary.isMixedCurrency && (
        <div
          role="alert"
          className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
          data-testid="supplier-payments-mixed-currency-warning"
        >
          <p className="font-semibold">
            {tb('mixedCurrencyTitle', { currencies: selectedSummary.currencies.join(', ') })}
          </p>
          <p className="mt-0.5">{tb('mixedCurrencyBody')}</p>
        </div>
      )}
      <ul className="divide-y">
        {approved.map((p) => {
          const supplierName = names.get(p.partyId)?.trim() || t('vietqr.supplierLabel');
          return (
            <li key={p.id} className="py-2" data-testid="supplier-payment-row">
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <Checkbox
                  checked={activePicked.has(p.id)}
                  onCheckedChange={(on) => toggle(p.id, on === true)}
                  aria-label={t('pick', { name: supplierName })}
                  data-testid="supplier-payment-pick"
                />
                <span className="min-w-0 flex-1 break-words font-medium">{supplierName}</span>
                <span className="text-muted-foreground">
                  {p.bankName}{' '}
                  <span aria-hidden="true">{p.last4 === '****' ? '••••' : `••••${p.last4}`}</span>
                  <span className="sr-only">
                    {p.last4 === '****' ? t('accountErased') : t('accountEnding', { last4: p.last4 })}
                  </span>
                </span>
                <span className="tabular-nums">{f.money(p.amount, p.currency)}</span>
                {hold(p) && (
                  <span className="text-xs text-muted-foreground">
                    {t('heldUntil', { when: f.dateTime(p.payableAfter) })}
                  </span>
                )}
                {p.exportedAt !== null && (
                  <span className="text-xs text-muted-foreground">
                    {t('exported', { when: f.dateTime(p.exportedAt), count: String(p.exportCount) })}
                  </span>
                )}
              </div>
              {refused === p.id && (
                <p className="mt-1 text-sm text-destructive" role="alert" data-testid="supplier-payment-refusal">
                  {errorMessage(download.error)}
                  {refusal?.code === 'SUPPLIER_PAYMENT_ALREADY_EXPORTED' && refusal.exportedAt !== null
                    ? ` ${t('earlier', { when: f.dateTime(refusal.exportedAt) })}`
                    : ''}
                </p>
              )}
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {canScanVietQr && normalizeCurrencyCode(p.currency) === 'VND' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-1 min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={t('vietqr.openOf', { name: supplierName })}
                    data-testid="supplier-payment-vietqr"
                    onClick={(event) => {
                      vietQrTriggerRef.current = event.currentTarget;
                      setVietQrPaymentId(p.id);
                    }}
                  >
                    {t('vietqr.open')}
                  </Button>
                )}
                <PaymentCancel
                  payment={p}
                  name={supplierName}
                  onCancelled={(id) => {
                    // A cancelled payment leaves the list: it must not stay picked for the next bank file or open in VietQR.
                    setPicked((cur) => new Set([...cur].filter((x) => x !== id)));
                    setVietQrPaymentId((cur) => (cur === id ? null : cur));
                    download.reset();
                    setReexport(false);
                  }}
                />
                <PaymentConfirm payment={p} name={supplierName} />
              </div>
            </li>
          );
        })}
      </ul>
      {stale.length > 0 && (
        <p className="mt-3 text-sm text-warning" role="status" data-testid="supplier-payments-stale">
          {staleNames === ''
            ? t('staleBare', { count: stale.length })
            : t('stale', { count: stale.length, names: staleNames })}
        </p>
      )}
      {approved.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            loading={download.isPending}
            disabled={activePicked.size === 0 || selectedSummary.isMixedCurrency}
            onClick={() => download.mutate(reexport)}
            data-testid="supplier-payments-download"
          >
            {t('download')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={csvTargetRows.length === 0}
            aria-label={csvButtonAria}
            onClick={handleExportBatchCsv}
            data-testid="supplier-payments-export-csv"
          >
            {csvButtonLabel}
          </Button>
          {refusal?.code === 'SUPPLIER_PAYMENT_ALREADY_EXPORTED' && (
            <>
              <Button
                variant="outline"
                className="min-h-11 md:min-h-9 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                loading={download.isPending}
                onClick={() => {
                  setReexport(true);
                  download.mutate(true);
                }}
                data-testid="supplier-payments-reexport"
              >
                {t('reexport')}
              </Button>
              <span className="text-sm text-muted-foreground">{t('reexportHint')}</span>
            </>
          )}
        </div>
      )}
      {stepUp && (
        <StepUpPrompt
          action={t('stepUp')}
          onVerified={() => download.mutate(reexport)}
          onCancel={() => download.reset()}
        />
      )}
      {download.error && !stepUp && refused === null && (
        <ErrorText>{errorMessage(download.error)}</ErrorText>
      )}
      {canScanVietQr && (
        <SupplierVietQrSheet
          open={activeVietQrPayment !== null}
          payment={activeVietQrPayment}
          supplierName={
            activeVietQrPayment
              ? names.get(activeVietQrPayment.partyId)?.trim() || t('vietqr.supplierLabel')
              : ''
          }
          legalEntityId={legalEntityId}
          onClose={() => setVietQrPaymentId(null)}
          returnFocus={resolveVietQrTrigger}
          finalFocus={() => resolveVietQrTrigger() ?? true}
        />
      )}
      {orpc.disbursement && (
        <SupplierDisbursementPanel
          legalEntityId={legalEntityId}
          selectedPayments={approved.filter((p) => picked.has(p.id))}
          selectedIds={[...picked]}
          onSelectPaymentIds={(ids) => setPicked(new Set(ids))}
        />
      )}
    </section>
  );
}
