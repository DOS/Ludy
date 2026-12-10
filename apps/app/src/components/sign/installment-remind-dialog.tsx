// SPDX-License-Identifier: AGPL-3.0-only
// Human-approved installment payment reminder dialog (#7852, Wave 5 Package N / Slice 31):
// 1-tap Vy polite draft (works 100% with AI off via deterministic builder), human editable subject/body,
// Email send (human-approved) and Zalo OA copy/handoff tabs.
import { useMutation } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from '../ai-action-button.tsx';
import { FormDialog } from '../form-dialog.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import {
  signApi,
  type SignEnvelopeInstallmentRecordContract,
  type SignInstallmentBankSummaryContract,
} from '../../lib/sign-api.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import {
  buildInstallmentReminderText,
  buildInstallmentZaloHandoffText,
  formatInstallmentVndText,
} from '../../lib/sign-installment-reminder.ts';
import { toast } from '../../lib/toast.ts';

export interface InstallmentRemindDialogProps {
  envelopeId: string;
  envelopeTitle?: string | null | undefined;
  installment: SignEnvelopeInstallmentRecordContract;
  bank: SignInstallmentBankSummaryContract | null;
  onClose: () => void;
  queryKey: readonly ['sign', 'installments', string];
}

export function InstallmentRemindDialog({
  envelopeId,
  envelopeTitle,
  installment,
  bank,
  onClose,
  queryKey,
}: InstallmentRemindDialogProps) {
  const t = useTranslations('sign.installments');
  const locale = useLocale();
  const lang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const initialDraft = buildInstallmentReminderText({
    installmentSeq: installment.seq,
    installmentLabel: installment.label,
    amount: installment.amount,
    dueDate: installment.dueDate,
    paymentCode: installment.paymentCode,
    envelopeTitle: envelopeTitle ?? null,
    bank,
    language: lang,
  });

  const [channel, setChannel] = useState<'email' | 'zalo_oa'>('email');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [subject, setSubject] = useState(initialDraft.subject);
  const [message, setMessage] = useState(initialDraft.body);
  const [vyNotice, setVyNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const vyDraftMutation = useMutation({
    mutationFn: () =>
      signApi.draftInstallmentReminder({
        envelopeId,
        installmentId: installment.id,
        channel,
        language: lang,
      }),
    onSuccess: (res) => {
      setSubject(res.subject);
      setMessage(res.body);
      setLocalError(null);
      setVyNotice(res.proposedByAi ? t('remindVyDraftApplied') : t('remindDeterministicApplied'));
    },
  });

  const sendMutation = useMutation({
    mutationFn: () =>
      signApi.sendInstallmentReminder({
        envelopeId,
        installmentId: installment.id,
        channel,
        recipientEmail: channel === 'email' && recipientEmail.trim() ? recipientEmail.trim() : null,
        subject: channel === 'email' && subject.trim() ? subject.trim() : null,
        message: message.trim() || null,
        language: lang,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey });
      toast(channel === 'email' ? t('remindEmailSentToast') : t('remindZaloRecordedToast'), 'success');
      onClose();
    },
  });

  const handleCopyZaloText = async () => {
    const textToCopy =
      message.trim() ||
      buildInstallmentZaloHandoffText({
        installmentSeq: installment.seq,
        installmentLabel: installment.label,
        amount: installment.amount,
        dueDate: installment.dueDate,
        paymentCode: installment.paymentCode,
        envelopeTitle: envelopeTitle ?? null,
        bank,
        language: lang,
      });
    const ok = await copyTextToClipboard(textToCopy);
    if (ok) {
      toast(t('remindZaloCopiedToast'), 'success');
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLocalError(null);
    if (!message.trim()) {
      setLocalError(t('remindMessageRequired'));
      return;
    }
    sendMutation.mutate();
  };

  const amountDisplay = formatInstallmentVndText(installment.amount, lang);
  const busy = sendMutation.isPending || vyDraftMutation.isPending;

  return (
    <FormDialog
      title={t('remindDialogTitle', { seq: String(installment.seq), label: installment.label })}
      description={t('remindDialogSubtitle', {
        amount: amountDisplay,
        code: installment.paymentCode,
      })}
      testId="sign-installment-remind-dialog"
      submitTestId="sign-installment-remind-submit"
      busy={busy}
      dirty={message !== initialDraft.body || subject !== initialDraft.subject || recipientEmail.trim().length > 0}
      submitLabel={
        sendMutation.isPending
          ? t('remindSending')
          : channel === 'email'
            ? t('remindSendEmailAction')
            : t('remindRecordZaloAction')
      }
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      <div className="space-y-3">
        <div
          className="grid grid-cols-2 gap-2"
          role="tablist"
          aria-label={t('remindChannelLabel')}
        >
          <Button
            type="button"
            role="tab"
            aria-selected={channel === 'email'}
            variant={channel === 'email' ? 'default' : 'outline'}
            className="min-h-11"
            disabled={busy}
            onClick={() => setChannel('email')}
            data-testid="sign-installment-remind-tab-email"
          >
            {t('remindTabEmail')}
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={channel === 'zalo_oa'}
            variant={channel === 'zalo_oa' ? 'default' : 'outline'}
            className="min-h-11"
            disabled={busy}
            onClick={() => setChannel('zalo_oa')}
            data-testid="sign-installment-remind-tab-zalo"
          >
            {t('remindTabZalo')}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <AiActionButton
            aiModule="sign"
            size="sm"
            variant="outline"
            className="min-h-11"
            disabled={busy}
            onClick={() => vyDraftMutation.mutate()}
            data-testid="sign-installment-remind-vy-draft"
          >
            {vyDraftMutation.isPending ? t('remindVyDraftLoading') : t('remindVyDraftButton')}
          </AiActionButton>
          {channel === 'zalo_oa' ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="min-h-11"
              disabled={busy}
              onClick={() => void handleCopyZaloText()}
              data-testid="sign-installment-remind-copy-zalo"
            >
              {t('remindCopyZaloButton')}
            </Button>
          ) : null}
        </div>

        {vyNotice ? (
          <Alert data-testid="sign-installment-remind-vy-banner">
            <AlertDescription className="text-xs">{vyNotice}</AlertDescription>
          </Alert>
        ) : null}

        {channel === 'email' ? (
          <>
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-recipient-email`} className="text-xs">
                {t('remindRecipientEmailLabel')}
              </Label>
              <Input
                id={`${idPrefix}-recipient-email`}
                type="email"
                value={recipientEmail}
                onChange={(e) => setRecipientEmail(e.target.value)}
                placeholder={t('remindRecipientEmailPlaceholder')}
                disabled={busy}
                data-testid="sign-installment-remind-email-input"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-subject`} className="text-xs">
                {t('remindSubjectLabel')}
              </Label>
              <Input
                id={`${idPrefix}-subject`}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                disabled={busy}
                data-testid="sign-installment-remind-subject-input"
              />
            </div>
          </>
        ) : (
          <Alert>
            <AlertDescription className="text-xs">{t('remindZaloHandoffHint')}</AlertDescription>
          </Alert>
        )}

        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-message`} className="text-xs">
            {t('remindMessageLabel')}
          </Label>
          <Textarea
            id={`${idPrefix}-message`}
            rows={6}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            disabled={busy}
            data-testid="sign-installment-remind-message-input"
          />
          <p className="text-xs text-muted-foreground">{t('remindApprovalHint')}</p>
        </div>

        {localError ? <ErrorText>{localError}</ErrorText> : null}
        {vyDraftMutation.error ? <ErrorText>{errorMessage(vyDraftMutation.error)}</ErrorText> : null}
        {sendMutation.error ? <ErrorText>{errorMessage(sendMutation.error)}</ErrorText> : null}
      </div>
    </FormDialog>
  );
}
