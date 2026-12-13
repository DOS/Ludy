// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 81 (#8503): "Send later" dialog. The member picks a Vietnam date and time (or taps Vy's
// suggested business-hours slot, a deterministic advisor that works with AI off), reviews a confirm
// step, and schedules the draft. Scheduling is the member's approval to send the draft as it is now.
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignEnvelopeScheduleSendResult } from '@ludy/kernel-contract';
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
import { errorMessage } from '../../lib/api.ts';
import {
  buildBusinessHoursPresets,
  formatIctDateInput,
  formatIctDateTime,
  formatIctTimeInput,
} from '../../lib/sign-business-hours.ts';
import { signApi } from '../../lib/sign-api.ts';
import { validateSendLaterSlot, type SendLaterSlotError } from '../../lib/sign-send-later.ts';
import { ErrorText } from '../ui.tsx';

export interface SendLaterDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  envelopeId: string;
  envelopeTitle: string;
  expiresAt: string | null | undefined;
  /** The current schedule when the member is changing the time; null for a first schedule. */
  currentScheduledAt: string | null;
  /** Count of signers who will receive the envelope (cc excluded). */
  recipientCount: number;
  /** True when some signer receives by direct link, whose links are created after the send. */
  hasLinkSigners: boolean;
  /** Saves unsaved draft edits before scheduling, so the schedule covers what the member sees. */
  beforeSchedule?: (() => Promise<void>) | undefined;
  onScheduled?: ((result: SignEnvelopeScheduleSendResult) => void | Promise<void>) | undefined;
  nowMs?: number | undefined;
}

type Step = 'pick' | 'confirm';

export function SendLaterDialog({
  open,
  onOpenChange,
  envelopeId,
  envelopeTitle,
  expiresAt,
  currentScheduledAt,
  recipientCount,
  hasLinkSigners,
  beforeSchedule,
  onScheduled,
  nowMs,
}: SendLaterDialogProps) {
  const t = useTranslations('sign.sendLater');
  const locale = useLocale();
  const lang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const dateId = `${idPrefix}-date`;
  const timeId = `${idPrefix}-time`;
  const hintId = `${idPrefix}-hint`;
  const errorId = `${idPrefix}-error`;

  const effectiveNow = nowMs ?? Date.now();
  // Vy's suggestion: the next Vietnam business-hours slot from the Slice 61a advisor (deterministic, no model call).
  const suggestion = useMemo(() => buildBusinessHoursPresets(effectiveNow)[0] ?? null, [effectiveNow]);
  const initialMs = currentScheduledAt ? Date.parse(currentScheduledAt) : (suggestion?.plannedAtMs ?? effectiveNow);

  const [step, setStep] = useState<Step>('pick');
  const [dateInput, setDateInput] = useState(() => formatIctDateInput(initialMs));
  const [timeInput, setTimeInput] = useState(() => formatIctTimeInput(initialMs));
  const [slotError, setSlotError] = useState<SendLaterSlotError | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmedAtMs, setConfirmedAtMs] = useState<number | null>(null);
  const [confirmedIso, setConfirmedIso] = useState<string | null>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);
  const confirmSummaryRef = useRef<HTMLParagraphElement>(null);
  // Switching steps unmounts the button that had focus, so focus moves on purpose: to the confirm
  // summary on Continue, back to the date field on Back (or when the re-check sends the member back).
  const focusAfterStepRef = useRef<Step | null>(null);
  const goToStep = (next: Step) => {
    focusAfterStepRef.current = next;
    setStep(next);
  };
  useEffect(() => {
    if (focusAfterStepRef.current !== step) return;
    focusAfterStepRef.current = null;
    if (step === 'confirm') confirmSummaryRef.current?.focus();
    else dateInputRef.current?.focus();
  }, [step]);

  // Each opening starts from the current schedule (changing the time) or Vy's suggestion (a first schedule).
  useEffect(() => {
    if (!open) return;
    const startMs = currentScheduledAt
      ? Date.parse(currentScheduledAt)
      : (buildBusinessHoursPresets(nowMs ?? Date.now())[0]?.plannedAtMs ?? (nowMs ?? Date.now()));
    setDateInput(formatIctDateInput(startMs));
    setTimeInput(formatIctTimeInput(startMs));
    setStep('pick');
    setSlotError(null);
    setSubmitError(null);
  }, [open, currentScheduledAt, nowMs]);

  const resetAndClose = (next: boolean) => {
    if (!next) {
      setStep('pick');
      setSlotError(null);
      setSubmitError(null);
      setConfirmedAtMs(null);
      setConfirmedIso(null);
    }
    onOpenChange(next);
  };

  const applySuggestion = () => {
    if (!suggestion) return;
    setDateInput(suggestion.ictDateInput);
    setTimeInput(suggestion.ictTimeInput);
    setSlotError(null);
  };

  const handleContinue = (event: FormEvent) => {
    event.preventDefault();
    const result = validateSendLaterSlot(dateInput, timeInput, nowMs ?? Date.now(), expiresAt);
    if (!result.ok) {
      setSlotError(result.error);
      return;
    }
    setSlotError(null);
    setSubmitError(null);
    setConfirmedAtMs(result.sendAtMs);
    setConfirmedIso(result.sendAtIso);
    goToStep('confirm');
  };

  const handleConfirm = async () => {
    if (!confirmedIso || pending) return;
    // Re-check right before the call: the confirm step may have stayed open past the minimum lead time.
    const recheck = validateSendLaterSlot(dateInput, timeInput, nowMs ?? Date.now(), expiresAt);
    if (!recheck.ok) {
      setSlotError(recheck.error);
      goToStep('pick');
      return;
    }
    setPending(true);
    setSubmitError(null);
    try {
      if (beforeSchedule) await beforeSchedule();
      const result = await signApi.scheduleEnvelopeSend({ envelopeId, sendAt: recheck.sendAtIso });
      await onScheduled?.(result);
      resetAndClose(false);
    } catch (err) {
      setSubmitError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const suggestionLabel = suggestion ? formatIctDateTime(suggestion.plannedAtMs, lang) : null;
  const confirmLabel = confirmedAtMs !== null ? formatIctDateTime(confirmedAtMs, lang) : '';

  return (
    <Dialog open={open} onOpenChange={resetAndClose}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md" closeLabel={t('cancel')} data-testid="sign-send-later-dialog">
        <DialogHeader>
          <DialogTitle>{currentScheduledAt ? t('changeTitle') : t('title')}</DialogTitle>
          <DialogDescription>{t('description', { title: envelopeTitle })}</DialogDescription>
        </DialogHeader>

        <div aria-live="polite" role="status" className="sr-only" data-testid="sign-send-later-live">
          {step === 'confirm' ? t('confirmLive', { time: confirmLabel }) : ''}
        </div>

        {step === 'pick' ? (
          <form onSubmit={handleContinue} className="space-y-3 text-sm" noValidate>
            {suggestion && suggestionLabel ? (
              <div className="space-y-1">
                <p className="text-xs font-medium text-muted-foreground">{t('vySuggestionLabel')}</p>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={applySuggestion}
                  aria-label={t('vySuggestionAria', { time: suggestionLabel })}
                  data-testid="sign-send-later-vy-chip"
                >
                  {t('vySuggestionChip', { time: suggestionLabel })}
                </Button>
                <p className="text-xs text-muted-foreground">{t('vySuggestionHint')}</p>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={dateId}>{t('dateLabel')}</Label>
                <Input
                  ref={dateInputRef}
                  id={dateId}
                  type="date"
                  className="min-h-11"
                  value={dateInput}
                  onChange={(e) => {
                    setDateInput(e.target.value);
                    setSlotError(null);
                  }}
                  aria-describedby={slotError ? `${hintId} ${errorId}` : hintId}
                  aria-invalid={slotError ? true : undefined}
                  required
                  data-testid="sign-send-later-date"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={timeId}>{t('timeLabel')}</Label>
                <Input
                  id={timeId}
                  type="time"
                  className="min-h-11"
                  value={timeInput}
                  onChange={(e) => {
                    setTimeInput(e.target.value);
                    setSlotError(null);
                  }}
                  aria-describedby={slotError ? `${hintId} ${errorId}` : hintId}
                  aria-invalid={slotError ? true : undefined}
                  required
                  data-testid="sign-send-later-time"
                />
              </div>
            </div>
            <p id={hintId} className="text-xs text-muted-foreground">
              {t('timezoneHint')}
            </p>
            {slotError ? (
              <div id={errorId} role="alert" data-testid="sign-send-later-error">
                <ErrorText>{t(`errors.${slotError}`)}</ErrorText>
              </div>
            ) : null}

            <DialogFooter>
              <Button type="button" variant="ghost" className="min-h-11" onClick={() => resetAndClose(false)}>
                {t('cancel')}
              </Button>
              <Button type="submit" className="min-h-11" data-testid="sign-send-later-continue">
                {t('continue')}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-3 text-sm" data-testid="sign-send-later-confirm-step">
            <p
              ref={confirmSummaryRef}
              tabIndex={-1}
              className="rounded-sm font-medium text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              data-testid="sign-send-later-confirm-summary"
            >
              {t('confirmSummary', { time: confirmLabel, count: recipientCount })}
            </p>
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              <li>{t('confirmApprovalNote')}</li>
              <li>{t('confirmEditNote')}</li>
              {hasLinkSigners ? <li data-testid="sign-send-later-link-note">{t('confirmLinkNote')}</li> : null}
            </ul>
            {submitError ? (
              <div role="alert" data-testid="sign-send-later-submit-error">
                <ErrorText>{submitError}</ErrorText>
              </div>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11"
                disabled={pending}
                onClick={() => goToStep('pick')}
                data-testid="sign-send-later-back"
              >
                {t('back')}
              </Button>
              <Button
                type="button"
                className="min-h-11"
                loading={pending}
                disabled={pending}
                onClick={() => void handleConfirm()}
                data-testid="sign-send-later-confirm"
              >
                {currentScheduledAt ? t('confirmChange') : t('confirm')}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
