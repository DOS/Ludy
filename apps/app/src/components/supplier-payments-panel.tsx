// SPDX-License-Identifier: AGPL-3.0-only
// The approved payments to suppliers waiting for the bank (#3113 S3b-2, #3700), for owners and admins: pick the payments and download one bank file (xlsx) to upload to the bank. Ludy never moves money.
// A sensitive read: it needs a second factor used in the last 5 minutes (the StepUpPrompt repeats the refused request). A refusal that belongs to one payment is shown on that payment's own row
// (by its id, never a holder, a number or an amount); a payment that already has a file asks for a confirmation before a second one is made, and that confirmation is audited.
// An approved payment can be cancelled with a reason (#7272, finance.supplier_payment.cancel, R2); a payment stopped because the supplier's account changed is listed so it can be asked for again.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { SupplierPayment } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { PaymentConfirm } from './supplier-payment-confirm.tsx';
import { SupplierVietQrSheet } from './supplier-vietqr-sheet.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText, Field, LoadError } from './ui.tsx';
import { apiFetch, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { ApiError } from '../lib/errors.ts';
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
      <Button ref={trigger} type="button" size="sm" variant="ghost" className="mt-1" onClick={() => setOpen(true)} aria-label={t('cancelOf', { name })} data-testid="supplier-payment-cancel">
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
        <Button type="submit" size="sm" variant="destructive" loading={cancel.isPending} disabled={trimmed === ''} data-testid="supplier-payment-cancel-confirm">
          {t('cancelConfirm')}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={cancel.isPending} onClick={close}>
          {t('cancelBack')}
        </Button>
      </div>
      {cancel.error && <ErrorText>{errorMessage(cancel.error)}</ErrorText>}
    </form>
  );
}

export function SupplierPaymentsPanel({ names, legalEntityId }: { names: ReadonlyMap<string, string>; legalEntityId?: string | undefined }) {
  const t = useTranslations('vendors.payments');
  const f = useFormat();
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail closed: only verified owners and admins can see or open VietQR scan-to-pay.
  const canScanVietQr = org.data?.role === 'owner' || org.data?.role === 'admin';
  const list = useQuery(orpc.supplierPayment.list.queryOptions({ input: {} }));
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [reexport, setReexport] = useState(false);
  const [vietQrPaymentId, setVietQrPaymentId] = useState<string | null>(null);
  const vietQrTriggerRef = useRef<HTMLButtonElement | null>(null);
  const prevEntityRef = useRef(legalEntityId);
  const approved = useMemo(() => (list.data ?? []).filter((p) => p.status === 'approved'), [list.data]);
  const activeVietQrPayment = useMemo(
    () => (vietQrPaymentId === null ? null : (approved.find((p) => p.id === vietQrPaymentId) ?? null)),
    [approved, vietQrPaymentId],
  );
  useEffect(() => {
    if (prevEntityRef.current !== legalEntityId) {
      prevEntityRef.current = legalEntityId;
      setVietQrPaymentId(null);
    }
  }, [legalEntityId]);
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
    mutationFn: async (again: boolean) => {
      const ids = [...picked].join(',');
      const response = await apiFetch(`/api/supplier-payment-bank-file/payments.xlsx?ids=${encodeURIComponent(ids)}${again ? '&reexport=1' : ''}`);
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = t('fileName');
      a.click();
      URL.revokeObjectURL(url);
    },
    onSuccess: async () => {
      setPicked(new Set());
      setReexport(false);
      await queryClient.invalidateQueries({ queryKey: orpc.supplierPayment.key() });
    },
  });
  // Stopped because the supplier's account changed after the approval: only a new request brings it back, so it is named here instead of vanishing.
  // A stale row stays in the list for good, so one whose invoice was asked for again and approved or paid is not shown.
  const live = new Set((list.data ?? []).filter((p) => p.status === 'approved' || p.status === 'paid').map((p) => p.purchaseDocumentId));
  const stale = (list.data ?? []).filter((p) => p.status === 'stale' && !live.has(p.purchaseDocumentId));
  // A list that could not be read is not an empty one: say so and offer the retry, so a person does not think nothing waits to be paid (DESIGN.md 5.3).
  if (list.error && !list.data) return (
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
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
    download.reset();
    setReexport(false);
  };
  const now = Date.now();
  const hold = (p: SupplierPayment) => p.payableAfter !== null && new Date(p.payableAfter).getTime() > now;
  return (
    <section className="mb-6 rounded-md border border-border p-4 print:hidden" aria-label={t('title')} data-testid="supplier-payments">
      <h2 className="mb-1 text-sm font-semibold">{t('title')}</h2>
      {approved.length > 0 && <p className="mb-3 text-sm text-muted-foreground">{t('hint')}</p>}
      <ul className="divide-y">
        {approved.map((p) => {
          const supplierName = names.get(p.partyId)?.trim() || t('vietqr.supplierLabel');
          return (
            <li key={p.id} className="py-2" data-testid="supplier-payment-row">
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <Checkbox checked={picked.has(p.id)} onCheckedChange={(on) => toggle(p.id, on === true)} aria-label={t('pick', { name: supplierName })} data-testid="supplier-payment-pick" />
                <span className="min-w-0 flex-1 break-words font-medium">{supplierName}</span>
                <span className="text-muted-foreground">
                  {p.bankName}{' '}
                  <span aria-hidden="true">{p.last4 === '****' ? '••••' : `••••${p.last4}`}</span>
                  <span className="sr-only">{p.last4 === '****' ? t('accountErased') : t('accountEnding', { last4: p.last4 })}</span>
                </span>
                <span className="tabular-nums">{f.money(p.amount, p.currency)}</span>
                {hold(p) && <span className="text-xs text-muted-foreground">{t('heldUntil', { when: f.dateTime(p.payableAfter) })}</span>}
                {p.exportedAt !== null && <span className="text-xs text-muted-foreground">{t('exported', { when: f.dateTime(p.exportedAt), count: String(p.exportCount) })}</span>}
              </div>
              {refused === p.id && (
                <p className="mt-1 text-sm text-destructive" role="alert" data-testid="supplier-payment-refusal">
                  {errorMessage(download.error)}
                  {refusal?.code === 'SUPPLIER_PAYMENT_ALREADY_EXPORTED' && refusal.exportedAt !== null ? ` ${t('earlier', { when: f.dateTime(refusal.exportedAt) })}` : ''}
                </p>
              )}
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {canScanVietQr && p.currency.trim().toUpperCase() === 'VND' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-1 min-h-11"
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
          {staleNames === '' ? t('staleBare', { count: stale.length }) : t('stale', { count: stale.length, names: staleNames })}
        </p>
      )}
      {approved.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button variant="outline" loading={download.isPending} disabled={picked.size === 0} onClick={() => download.mutate(reexport)} data-testid="supplier-payments-download">
            {t('download')}
          </Button>
          {refusal?.code === 'SUPPLIER_PAYMENT_ALREADY_EXPORTED' && (
            <>
              <Button
                variant="outline"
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
      {stepUp && <StepUpPrompt action={t('stepUp')} onVerified={() => download.mutate(reexport)} onCancel={() => download.reset()} />}
      {download.error && !stepUp && refused === null && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      {canScanVietQr && (
        <SupplierVietQrSheet
          open={activeVietQrPayment !== null}
          payment={activeVietQrPayment}
          supplierName={activeVietQrPayment ? (names.get(activeVietQrPayment.partyId)?.trim() || t('vietqr.supplierLabel')) : ''}
          legalEntityId={legalEntityId}
          onClose={() => setVietQrPaymentId(null)}
          returnFocus={resolveVietQrTrigger}
          finalFocus={() => resolveVietQrTrigger() ?? true}
        />
      )}
    </section>
  );
}
