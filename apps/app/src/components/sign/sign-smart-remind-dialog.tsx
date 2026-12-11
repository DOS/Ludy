// SPDX-License-Identifier: AGPL-3.0-only
// Vy Smart Remind Dialog (#6520, Slice 11b): target pending email signers, draft polite reminder copy with Vy,
// explicitly Apply into Subject/Message, and send only on explicit human click (works 100% with AI off).
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_REMINDER_TEMPLATE_CATEGORIES,
  SIGN_REMIND_MESSAGE_MAX,
  SIGN_REMIND_SUBJECT_MAX,
  type SignInviteDraftInput,
  type SignInviteDraftResult,
  type SignReminderTemplateCategory,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, orpc } from '../../lib/api.ts';
import type { SignSignerRecord } from '../../lib/sign-api.ts';
import {
  inferContractReminderCategory,
  interpolateReminderTemplate,
  resolveReminderTemplate,
} from '../../lib/sign-reminder-templates.ts';
import { getEligibleEmailRemindSigners } from '../../lib/sign-reminders.ts';
import { ErrorText } from '../ui.tsx';
import { VyInviteComposer } from './vy-invite-composer.tsx';

export const SMART_REMIND_ALL_TARGET = '__all__';

export function resolveSmartRemindSubmitTarget(
  targetSignerId: string,
  eligibleSigners: readonly SignSignerRecord[],
): { ok: true; signerId?: string | undefined } | { ok: false; reason: 'no_eligible' | 'unavailable' } {
  if (eligibleSigners.length === 0) {
    return { ok: false, reason: 'no_eligible' };
  }
  if (targetSignerId === SMART_REMIND_ALL_TARGET) {
    return { ok: true, signerId: undefined };
  }
  if (!eligibleSigners.some((s) => s.id === targetSignerId)) {
    return { ok: false, reason: 'unavailable' };
  }
  return { ok: true, signerId: targetSignerId };
}

export function isRemindRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const status = (err as { status?: unknown }).status;
  return code === 'SIGN_REMIND_RATE_LIMITED' || status === 429;
}

export interface SignSmartRemindDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  envelopeId: string;
  docTitle: string;
  signers: readonly SignSignerRecord[];
  initialSignerId?: string | null | undefined;
  sending?: boolean | undefined;
  sendError?: unknown;
  onSend: (input: {
    signerId?: string | undefined;
    subject: string | null;
    message: string | null;
  }) => Promise<unknown>;
  onRemindViaZalo?: ((signerId?: string) => void) | undefined;
  onCopyZaloReminder?:
    | ((input: { signerId?: string | undefined; customNote: string | null }) => Promise<void> | void)
    | undefined;
  onDraftOverride?: ((input: SignInviteDraftInput) => Promise<SignInviteDraftResult>) | undefined;
  initialDraftResult?: SignInviteDraftResult | null | undefined;
}

export function SignSmartRemindDialog({
  open,
  onOpenChange,
  envelopeId,
  docTitle,
  signers,
  initialSignerId = null,
  sending = false,
  sendError,
  onSend,
  onRemindViaZalo,
  onCopyZaloReminder,
  onDraftOverride,
  initialDraftResult = null,
}: SignSmartRemindDialogProps) {
  const t = useTranslations('sign.reminders');
  const tTemplates = useTranslations('sign.reminderTemplates');
  const common = useTranslations('common');
  const locale: 'vi' | 'en' = useLocale().startsWith('en') ? 'en' : 'vi';
  const idPrefix = useId();

  const reminderOrpc = (
    orpc as { sign?: { reminderSettings?: typeof orpc.sign.reminderSettings } } | undefined
  )?.sign?.reminderSettings;

  const reminderSettingsQuery = useQuery(
    reminderOrpc
      ? {
          ...reminderOrpc.get.queryOptions({ input: {} }),
          enabled: open,
          retry: false,
        }
      : {
          queryKey: ['sign', 'reminderSettings', 'get', 'smart-remind-noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const savedTemplates = reminderSettingsQuery.data?.settings?.reminderTemplates;

  const eligibleSigners = useMemo(() => getEligibleEmailRemindSigners(signers), [signers]);
  const wasOpenRef = useRef(false);
  const prevInitialSignerIdRef = useRef(initialSignerId);

  const [targetSignerId, setTargetSignerId] = useState<string>(() => initialSignerId ?? SMART_REMIND_ALL_TARGET);
  const [templateCategory, setTemplateCategory] = useState<SignReminderTemplateCategory>(() =>
    inferContractReminderCategory(docTitle),
  );
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    const signerChanged = open && prevInitialSignerIdRef.current !== initialSignerId;
    wasOpenRef.current = open;
    prevInitialSignerIdRef.current = initialSignerId;
    if (!opening && !signerChanged) return;
    setTargetSignerId(initialSignerId ?? SMART_REMIND_ALL_TARGET);
    setTemplateCategory(inferContractReminderCategory(docTitle));
    setSubject('');
    setMessage('');
    setLocalError(null);
  }, [open, initialSignerId, docTitle]);

  const selectedSignerUnavailable =
    targetSignerId !== SMART_REMIND_ALL_TARGET && !eligibleSigners.some((s) => s.id === targetSignerId);

  const selectedSigner =
    targetSignerId === SMART_REMIND_ALL_TARGET
      ? eligibleSigners[0] ?? null
      : eligibleSigners.find((s) => s.id === targetSignerId) ?? null;

  const trimmedSubject = subject.trim();
  const trimmedMessage = message.trim();

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (sending) return;
    const targetResolution = resolveSmartRemindSubmitTarget(targetSignerId, eligibleSigners);
    if (!targetResolution.ok) return;

    if (trimmedSubject.length > SIGN_REMIND_SUBJECT_MAX) {
      setLocalError(t('validation.subjectTooLong', { max: String(SIGN_REMIND_SUBJECT_MAX) }));
      return;
    }
    if (trimmedMessage.length > SIGN_REMIND_MESSAGE_MAX) {
      setLocalError(t('validation.messageTooLong', { max: String(SIGN_REMIND_MESSAGE_MAX) }));
      return;
    }

    setLocalError(null);
    try {
      await onSend({
        ...(targetResolution.signerId !== undefined ? { signerId: targetResolution.signerId } : {}),
        subject: trimmedSubject.length > 0 ? trimmedSubject : null,
        message: trimmedMessage.length > 0 ? trimmedMessage : null,
      });
    } catch (err) {
      setLocalError(isRemindRateLimitError(err) ? t('smartRemind.rateLimitedError') : errorMessage(err));
    }
  };

  const displayedError =
    localError ??
    (sendError
      ? isRemindRateLimitError(sendError)
        ? t('smartRemind.rateLimitedError')
        : errorMessage(sendError)
      : null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        closeLabel={common('close')}
        data-testid="sign-smart-remind-dialog"
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{t('smartRemind.title')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {t('smartRemind.description')}
          </DialogDescription>
        </DialogHeader>

        {eligibleSigners.length === 0 ? (
          <div className="space-y-3">
            <Alert data-testid="smart-remind-empty-alert">
              <AlertDescription className="[overflow-wrap:anywhere]">
                {t('smartRemind.noEligibleSigners')}
              </AlertDescription>
            </Alert>
            <DialogFooter className="gap-2 pt-1">
              {onCopyZaloReminder ? (
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11"
                  onClick={() => {
                    void onCopyZaloReminder({
                      ...(initialSignerId ? { signerId: initialSignerId } : {}),
                      customNote: null,
                    });
                    onOpenChange(false);
                  }}
                  data-testid="smart-remind-copy-zalo-btn"
                >
                  {t('smartRemind.copyZaloReminderButton')}
                </Button>
              ) : null}
              {onRemindViaZalo ? (
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11"
                  onClick={() => {
                    onOpenChange(false);
                    onRemindViaZalo(initialSignerId ?? undefined);
                  }}
                  data-testid="smart-remind-zalo-btn"
                >
                  {t('smartRemind.remindViaZaloButton')}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
                data-testid="smart-remind-cancel-btn"
              >
                {t('smartRemind.cancelButton')}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
            {displayedError ? (
              <div data-testid="smart-remind-error">
                <ErrorText>{displayedError}</ErrorText>
              </div>
            ) : null}

            <div className="min-w-0 space-y-1.5">
              <Label htmlFor={`${idPrefix}-target`} className="text-xs font-medium">
                {t('smartRemind.targetLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-target`}
                className="min-h-11 w-full [&_select]:min-h-11"
                disabled={sending}
                value={selectedSignerUnavailable ? '' : targetSignerId}
                onChange={(e) => {
                  setTargetSignerId(e.target.value);
                  setLocalError(null);
                }}
                data-testid="smart-remind-target-select"
              >
                {selectedSignerUnavailable ? (
                  <NativeSelectOption value="" disabled>
                    {t('smartRemind.targetUnavailableOption')}
                  </NativeSelectOption>
                ) : null}
                <NativeSelectOption value={SMART_REMIND_ALL_TARGET}>
                  {t('smartRemind.targetAllOption', { count: String(eligibleSigners.length) })}
                </NativeSelectOption>
                {eligibleSigners.map((signer) => (
                  <NativeSelectOption key={signer.id} value={signer.id}>
                    {t('smartRemind.targetSignerOption', {
                      name: signer.name,
                      email: signer.email ?? '',
                    })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {selectedSignerUnavailable ? (
              <Alert variant="destructive" data-testid="smart-remind-unavailable-alert">
                <AlertDescription className="[overflow-wrap:anywhere]">
                  {t('smartRemind.targetUnavailableNotice')}
                </AlertDescription>
              </Alert>
            ) : null}

            <div className="min-w-0 space-y-1.5" data-testid="smart-remind-template-picker">
              <Label htmlFor={`${idPrefix}-template-category`} className="text-xs font-medium">
                {tTemplates('pickerLabel')}
              </Label>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <NativeSelect
                  id={`${idPrefix}-template-category`}
                  className="min-h-11 w-full flex-1 [&_select]:min-h-11"
                  disabled={sending}
                  value={templateCategory}
                  onChange={(e) => setTemplateCategory(e.target.value as SignReminderTemplateCategory)}
                  data-testid="smart-remind-template-select"
                >
                  {SIGN_REMINDER_TEMPLATE_CATEGORIES.map((category) => (
                    <NativeSelectOption key={category} value={category}>
                      {tTemplates(`categories.${category}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 shrink-0"
                  disabled={sending}
                  onClick={() => {
                    const tpl = resolveReminderTemplate(templateCategory, savedTemplates, locale);
                    const vars = {
                      signerName: selectedSigner?.name,
                      contractTitle: docTitle,
                    };
                    setSubject(
                      interpolateReminderTemplate(tpl.emailSubject, vars, locale).slice(0, SIGN_REMIND_SUBJECT_MAX),
                    );
                    setMessage(
                      interpolateReminderTemplate(tpl.emailBody, vars, locale).slice(0, SIGN_REMIND_MESSAGE_MAX),
                    );
                    setLocalError(null);
                  }}
                  data-testid="smart-remind-apply-template-btn"
                >
                  {tTemplates('applyButton')}
                </Button>
              </div>
            </div>

            <div className="min-w-0 space-y-1.5">
              <Label htmlFor={`${idPrefix}-subject`} className="text-xs font-medium">
                {t('smartRemind.subjectLabel')}
              </Label>
              <Input
                id={`${idPrefix}-subject`}
                className="min-h-11"
                maxLength={SIGN_REMIND_SUBJECT_MAX}
                disabled={sending}
                value={subject}
                placeholder={t('smartRemind.subjectPlaceholder')}
                onChange={(e) => {
                  setSubject(e.target.value);
                  setLocalError(null);
                }}
                data-testid="smart-remind-subject-input"
              />
            </div>

            <div className="min-w-0 space-y-1.5">
              <Label htmlFor={`${idPrefix}-message`} className="text-xs font-medium">
                {t('smartRemind.messageLabel')}
              </Label>
              <Textarea
                id={`${idPrefix}-message`}
                rows={3}
                maxLength={SIGN_REMIND_MESSAGE_MAX}
                disabled={sending}
                value={message}
                placeholder={t('smartRemind.messagePlaceholder')}
                onChange={(e) => {
                  setMessage(e.target.value);
                  setLocalError(null);
                }}
                data-testid="smart-remind-message-input"
              />
            </div>

            <VyInviteComposer
              envelopeId={envelopeId}
              docTitle={docTitle}
              recipientRoleLabel={selectedSigner?.roleLabel ?? undefined}
              recipientName={selectedSigner?.name}
              disabled={sending}
              defaultIsReminder
              showReminderToggle={false}
              triggerTestId="sign-smart-remind-vy-btn"
              testIdPrefix="sign-smart-remind-vy"
              onDraftOverride={onDraftOverride}
              initialResult={initialDraftResult}
              onApply={(draft) => {
                setSubject(draft.subject.slice(0, SIGN_REMIND_SUBJECT_MAX));
                setMessage(draft.message.slice(0, SIGN_REMIND_MESSAGE_MAX));
                setLocalError(null);
              }}
            />

            <DialogFooter className="flex-wrap gap-2 pt-1">
              {onCopyZaloReminder ? (
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11"
                  disabled={sending}
                  onClick={() => {
                    const targetId =
                      targetSignerId !== SMART_REMIND_ALL_TARGET ? targetSignerId : (initialSignerId ?? undefined);
                    void onCopyZaloReminder({
                      ...(targetId ? { signerId: targetId } : {}),
                      customNote: trimmedMessage.length > 0 ? trimmedMessage : null,
                    });
                    onOpenChange(false);
                  }}
                  data-testid="smart-remind-copy-zalo-btn"
                >
                  {t('smartRemind.copyZaloReminderButton')}
                </Button>
              ) : null}
              {onRemindViaZalo ? (
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11"
                  disabled={sending}
                  onClick={() => {
                    const targetId =
                      targetSignerId !== SMART_REMIND_ALL_TARGET ? targetSignerId : (initialSignerId ?? undefined);
                    onOpenChange(false);
                    onRemindViaZalo(targetId);
                  }}
                  data-testid="smart-remind-zalo-btn"
                >
                  {t('smartRemind.remindViaZaloButton')}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={sending}
                onClick={() => onOpenChange(false)}
                data-testid="smart-remind-cancel-btn"
              >
                {t('smartRemind.cancelButton')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                loading={sending}
                disabled={sending || selectedSignerUnavailable}
                data-testid="smart-remind-submit-btn"
              >
                {sending ? t('smartRemind.sendingButton') : t('smartRemind.sendButton')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
