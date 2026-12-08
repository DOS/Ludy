// SPDX-License-Identifier: AGPL-3.0-only
// Confirming a supplier's new bank account (#7287, #3113 section 3): on an approved payment held because the account is new, an owner or admin records that they asked the supplier through a channel they already knew.
// It is evidence only: it never shortens the 24-hour hold. The command is R3 (a second factor used in the last 5 minutes), so the StepUpPrompt repeats the refused request.
import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { SUPPLIER_PAYMENT_CHANNELS } from '@ludy/kernel-contract';
import type { SupplierPayment } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';

type Channel = (typeof SUPPLIER_PAYMENT_CHANNELS)[number];

export function PaymentConfirm({ payment, name }: { payment: SupplierPayment; name: string }) {
  const t = useTranslations('vendors.payments');
  const f = useFormat();
  const [open, setOpen] = useState(false);
  const [channel, setChannel] = useState<Channel | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const hintId = useId();
  const confirm = useMutation(
    orpc.supplierPayment.confirmAccount.mutationOptions({
      onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.supplierPayment.key() }),
    }),
  );
  if (payment.confirmedAt !== null && payment.confirmedChannel !== null) {
    return (
      <p className="mt-1 text-xs text-muted-foreground" role="status" data-testid="supplier-payment-confirmed">
        {t('confirmed', { channel: t(`confirmedVia.${payment.confirmedChannel}`), when: f.dateTime(payment.confirmedAt) })}
      </p>
    );
  }
  if (payment.holdReason !== 'new_account') return null;
  const stepUp = isStepUpRequired(confirm.error);
  const close = () => {
    setOpen(false);
    setChannel(null);
    confirm.reset();
    // The form is gone on the next render, so focus goes back to the button that opened it once it is there.
    setTimeout(() => trigger.current?.focus(), 0);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (channel !== null) confirm.mutate({ paymentId: payment.id, channel });
  };
  if (!open) {
    return (
      <Button ref={trigger} type="button" size="sm" variant="outline" className="mt-1" onClick={() => setOpen(true)} aria-label={t('confirmOf', { name })} data-testid="supplier-payment-confirm">
        {t('confirm')}
      </Button>
    );
  }
  // The step-up prompt and the refusal sit beside the form, never inside it: the prompt is a form of its own.
  return (
    <div className="mt-2 space-y-2">
      <form className="space-y-2 rounded-md border border-border p-3 text-sm" onSubmit={submit} aria-label={t('confirmOf', { name })} aria-describedby={hintId} data-testid="supplier-payment-confirm-form">
        <p className="text-muted-foreground" id={hintId}>
          {t('confirmHint')}
        </p>
        <fieldset className="space-y-2" disabled={confirm.isPending || stepUp}>
          <legend className="text-xs font-medium text-foreground">{t('confirmChoice')}</legend>
          {SUPPLIER_PAYMENT_CHANNELS.map((value, index) => (
            <label key={value} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-foreground">
              <input type="radio" name={`confirm-channel-${payment.id}`} value={value} checked={channel === value} onChange={() => setChannel(value)} autoFocus={index === 0} />
              <span>{t(`confirmChannel.${value}`)}</span>
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" loading={confirm.isPending} disabled={channel === null || stepUp} data-testid="supplier-payment-confirm-save">
            {t('confirmSave')}
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={confirm.isPending} onClick={close}>
            {t('confirmBack')}
          </Button>
        </div>
      </form>
      {stepUp && channel !== null && <StepUpPrompt action={t('confirmStepUp')} onVerified={() => confirm.mutate({ paymentId: payment.id, channel })} onCancel={() => confirm.reset()} />}
      {confirm.error && !stepUp && <ErrorText>{errorMessage(confirm.error)}</ErrorText>}
    </div>
  );
}
