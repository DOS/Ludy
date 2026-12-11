// SPDX-License-Identifier: AGPL-3.0-only
// Vietnam business-hours send window advisor and local reminder planner for draft envelopes (#8143, Slice 61a).
// Renders strictly for draft envelopes, works 100% with AI off, and never claims unattended server auto-dispatch.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import {
  buildBusinessHoursPresets,
  buildBusinessHoursSendNote,
  buildSignSendPlanIcs,
  classifyVietnamBusinessHours,
  clearSignSendPlan,
  describeSendPlanTiming,
  downloadSignSendPlanIcs,
  formatIctDateInput,
  formatIctDateTime,
  formatIctTimeInput,
  loadSignSendPlan,
  rescheduleSignSendPlan,
  saveSignSendPlan,
  validateCustomIctSendSlot,
  type BusinessHoursPreset,
  type CustomIctSlotValidationError,
  type SignSendPlanChannel,
  type SignSendPlanRecord,
  type SignSendPlanScope,
} from '../../lib/sign-business-hours.ts';
import type { StorageLike } from '../../lib/storage-migrate.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export interface BusinessHoursSendPanelProps {
  envelopeId: string;
  envelopeTitle: string;
  envelopeStatus: SignEnvelopeStatus;
  orgId: string | null;
  userId: string | null;
  signerNames?: readonly string[] | undefined;
  canSendNow?: boolean | undefined;
  sendPending?: boolean | undefined;
  sendDisabledReason?: string | null | undefined;
  onSendNow?: (() => void) | undefined;
  nowMs?: number | undefined;
  storage?: StorageLike | null | undefined;
}

const CHANNEL_OPTIONS: readonly SignSendPlanChannel[] = ['both', 'zalo', 'email'];

export function BusinessHoursSendPanel({
  envelopeId,
  envelopeTitle,
  envelopeStatus,
  orgId,
  userId,
  signerNames,
  canSendNow = false,
  sendPending = false,
  sendDisabledReason = null,
  onSendNow,
  nowMs,
  storage,
}: BusinessHoursSendPanelProps) {
  const t = useTranslations('sign.businessHoursSend');
  const locale = useLocale();
  const lang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const [clockMs, setClockMs] = useState<number>(() => nowMs ?? Date.now());
  const effectiveNowMs = nowMs ?? clockMs;
  const effectiveNowMsRef = useRef<number>(effectiveNowMs);
  effectiveNowMsRef.current = effectiveNowMs;

  useEffect(() => {
    if (nowMs !== undefined) return;
    const timer = window.setInterval(() => {
      setClockMs(Date.now());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [nowMs]);

  const scope = useMemo<SignSendPlanScope | null>(() => {
    if (!orgId || !userId || !envelopeId) return null;
    return { orgId, userId, envelopeId };
  }, [orgId, userId, envelopeId]);

  const [savedPlan, setSavedPlan] = useState<SignSendPlanRecord | null>(() =>
    scope ? loadSignSendPlan(scope, { storage }) : null,
  );
  const [rescheduling, setRescheduling] = useState(false);
  const [channel, setChannel] = useState<SignSendPlanChannel>('both');

  const evaluation = useMemo(
    () => classifyVietnamBusinessHours(effectiveNowMs),
    [effectiveNowMs],
  );
  const presets = useMemo(
    () => buildBusinessHoursPresets(effectiveNowMs),
    [effectiveNowMs],
  );
  const defaultPreset = presets[0];

  const [customDate, setCustomDate] = useState<string>(() =>
    defaultPreset ? defaultPreset.ictDateInput : formatIctDateInput(effectiveNowMs),
  );
  const [customTime, setCustomTime] = useState<string>(() =>
    defaultPreset ? defaultPreset.ictTimeInput : formatIctTimeInput(effectiveNowMs),
  );
  const [customNote, setCustomNote] = useState<string>('');
  const [validationError, setValidationError] = useState<CustomIctSlotValidationError | null>(null);

  useEffect(() => {
    const loaded = scope ? loadSignSendPlan(scope, { storage }) : null;
    setSavedPlan(loaded);
    setRescheduling(false);
    setValidationError(null);
    if (loaded) {
      setChannel(loaded.channel);
      setCustomDate(formatIctDateInput(loaded.plannedAtMs));
      setCustomTime(formatIctTimeInput(loaded.plannedAtMs));
      setCustomNote(loaded.note);
    } else {
      const initialPreset = buildBusinessHoursPresets(effectiveNowMsRef.current)[0];
      if (initialPreset) {
        setCustomDate(initialPreset.ictDateInput);
        setCustomTime(initialPreset.ictTimeInput);
      }
      setCustomNote('');
    }
  }, [scope, storage]);

  if (envelopeStatus !== 'draft') {
    return null;
  }

  const nextOptimalFormatted = formatIctDateTime(evaluation.nextOptimalAtMs, lang);
  const activeTiming = savedPlan ? describeSendPlanTiming(savedPlan.plannedAtMs, effectiveNowMs) : null;
  const savedEvaluation = savedPlan ? classifyVietnamBusinessHours(savedPlan.plannedAtMs) : null;
  const showPlannerForm = !savedPlan || rescheduling;

  const formatCountdown = (days: number, hours: number, minutes: number): string => {
    if (days > 0) {
      return t('countdownDaysHours', { days: String(days), hours: String(hours) });
    }
    if (hours > 0) {
      return t('countdownHoursMinutes', { hours: String(hours), minutes: String(minutes) });
    }
    return t('countdownMinutes', { minutes: String(minutes) });
  };

  const handleApplyPreset = (preset: BusinessHoursPreset) => {
    if (!scope) {
      toast(t('storageUnavailable'), 'error');
      return;
    }
    const writer = savedPlan ? rescheduleSignSendPlan : saveSignSendPlan;
    const saved = writer(
      scope,
      {
        plannedAtMs: preset.plannedAtMs,
        channel,
        presetId: preset.id,
        note: customNote,
      },
      { storage, nowMs: effectiveNowMs },
    );
    if (!saved) {
      toast(t('storageUnavailable'), 'error');
      return;
    }
    setSavedPlan(saved);
    setRescheduling(false);
    setValidationError(null);
    setCustomDate(preset.ictDateInput);
    setCustomTime(preset.ictTimeInput);
    toast(t('savedToast', { time: formatIctDateTime(saved.plannedAtMs, lang) }), 'success');
  };

  const handleSaveCustomSlot = () => {
    if (!scope) {
      toast(t('storageUnavailable'), 'error');
      return;
    }
    const result = validateCustomIctSendSlot(customDate, customTime, effectiveNowMs);
    if (!result.ok) {
      setValidationError(result.error);
      return;
    }
    const writer = savedPlan ? rescheduleSignSendPlan : saveSignSendPlan;
    const saved = writer(
      scope,
      {
        plannedAtMs: result.plannedAtMs,
        channel,
        presetId: 'custom',
        note: customNote,
      },
      { storage, nowMs: effectiveNowMs },
    );
    if (!saved) {
      toast(t('storageUnavailable'), 'error');
      return;
    }
    setSavedPlan(saved);
    setRescheduling(false);
    setValidationError(null);
    toast(t('savedToast', { time: formatIctDateTime(saved.plannedAtMs, lang) }), 'success');
  };

  const handleCancelPlan = () => {
    if (!scope) return;
    clearSignSendPlan(scope, { storage });
    setSavedPlan(null);
    setRescheduling(false);
    setValidationError(null);
    toast(t('cancelledToast'), 'success');
  };

  const handleDownloadIcs = () => {
    if (!savedPlan) return;
    const envelopeUrl = typeof window !== 'undefined' ? window.location.href : undefined;
    const ics = buildSignSendPlanIcs({
      envelopeId,
      envelopeTitle,
      plannedAtMs: savedPlan.plannedAtMs,
      channel: savedPlan.channel,
      locale: lang,
      note: savedPlan.note,
      envelopeUrl,
      nowMs: effectiveNowMs,
    });
    const ok = downloadSignSendPlanIcs(ics);
    if (ok) {
      toast(t('icsDownloadedToast'), 'success');
    } else {
      toast(t('icsDownloadFailed'), 'error');
    }
  };

  const handleCopyNote = async () => {
    if (!savedPlan) return;
    const noteText = buildBusinessHoursSendNote({
      locale: lang,
      envelopeTitle,
      plannedAtMs: savedPlan.plannedAtMs,
      channel: savedPlan.channel,
      signerNames,
    });
    const copied = await copyTextToClipboard(noteText);
    if (copied) {
      toast(t('noteCopiedToast'), 'success');
    } else {
      toast(t('noteCopyFailed'), 'error');
    }
  };

  const advisoryTitle =
    evaluation.status === 'holiday' && evaluation.holidayCode
      ? t(`advisory.holidayTitles.${evaluation.holidayCode}`)
      : t(`advisory.statusTitles.${evaluation.status}`);

  return (
    <Card data-testid="sign-business-hours-send-panel">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="text-base">{t('title')}</CardTitle>
            <CardDescription>{t('subtitle')}</CardDescription>
          </div>
          <Badge
            variant={evaluation.isBusinessHours ? 'secondary' : 'outline'}
            data-testid="sign-business-hours-status-badge"
          >
            {evaluation.status === 'business_hours'
              ? t('statusBadges.inBusinessHours')
              : t(`statusBadges.${evaluation.status}`)}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {!evaluation.isBusinessHours ? (
          <Alert data-testid="sign-business-hours-advisory">
            <AlertTitle>{advisoryTitle}</AlertTitle>
            <AlertDescription>
              {t('advisory.recommendation', { nextWindow: nextOptimalFormatted })}
            </AlertDescription>
          </Alert>
        ) : null}

        <p
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          data-testid="sign-business-hours-honest-notice"
        >
          {t('honestNotice')}
        </p>

        {savedPlan && !rescheduling ? (
          <div
            className="space-y-3 rounded-md border border-border bg-background p-3"
            data-testid="sign-business-hours-planned-summary"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p className="text-xs text-muted-foreground">{t('plannedSlotLabel')}</p>
                <p className="text-sm font-medium text-foreground" data-testid="sign-business-hours-planned-time">
                  {formatIctDateTime(savedPlan.plannedAtMs, lang)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('channelSummary', { channel: t(`channels.${savedPlan.channel}`) })}
                </p>
              </div>
              {activeTiming ? (
                <Badge
                  variant={activeTiming.status === 'due' ? 'default' : 'secondary'}
                  data-testid="sign-business-hours-countdown-badge"
                >
                  {activeTiming.status === 'due'
                    ? t('dueNowBadge')
                    : formatCountdown(activeTiming.days, activeTiming.hours, activeTiming.minutes)}
                </Badge>
              ) : null}
            </div>

            {savedEvaluation && !savedEvaluation.isBusinessHours ? (
              <p className="text-xs text-muted-foreground" data-testid="sign-business-hours-planned-offhours-hint">
                {t('plannedOffHoursHint')}
              </p>
            ) : null}

            {savedPlan.note ? (
              <p className="text-xs text-muted-foreground">{t('savedNoteLabel', { note: savedPlan.note })}</p>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              {onSendNow ? (
                <Button
                  type="button"
                  className="min-h-11"
                  disabled={!canSendNow || sendPending}
                  loading={sendPending}
                  onClick={onSendNow}
                  data-testid="sign-business-hours-send-now-btn"
                >
                  {t('actions.sendNow')}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={handleDownloadIcs}
                data-testid="sign-business-hours-download-ics-btn"
              >
                {t('actions.downloadIcs')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => void handleCopyNote()}
                data-testid="sign-business-hours-copy-note-btn"
              >
                {t('actions.copyNote')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11"
                onClick={() => {
                  setChannel(savedPlan.channel);
                  setCustomDate(formatIctDateInput(savedPlan.plannedAtMs));
                  setCustomTime(formatIctTimeInput(savedPlan.plannedAtMs));
                  setCustomNote(savedPlan.note);
                  setValidationError(null);
                  setRescheduling(true);
                }}
                data-testid="sign-business-hours-reschedule-btn"
              >
                {t('actions.reschedule')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11"
                onClick={handleCancelPlan}
                data-testid="sign-business-hours-cancel-plan-btn"
              >
                {t('actions.cancelPlan')}
              </Button>
            </div>
            {sendDisabledReason && !canSendNow ? (
              <p className="text-xs text-muted-foreground">{sendDisabledReason}</p>
            ) : null}
          </div>
        ) : null}

        {showPlannerForm ? (
          <div className="space-y-3" data-testid="sign-business-hours-planner-form">
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-foreground">{t('channelLabel')}</p>
              <div className="flex flex-wrap gap-2" role="group" aria-label={t('channelLabel')}>
                {CHANNEL_OPTIONS.map((option) => (
                  <Button
                    key={option}
                    type="button"
                    size="sm"
                    variant={channel === option ? 'default' : 'outline'}
                    className="min-h-11"
                    aria-pressed={channel === option}
                    onClick={() => setChannel(option)}
                    data-testid={`sign-business-hours-channel-${option}`}
                  >
                    {t(`channels.${option}`)}
                  </Button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-foreground">{t('presetsLabel')}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {presets.map((preset) => (
                  <Button
                    key={preset.id}
                    type="button"
                    variant="outline"
                    className="min-h-11 h-auto justify-between gap-2 px-3 py-2 text-left"
                    disabled={!scope}
                    onClick={() => handleApplyPreset(preset)}
                    data-testid={`sign-business-hours-preset-${preset.id}`}
                  >
                    <span className="text-xs font-medium text-foreground">
                      {t(`presets.${preset.id}`)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {formatIctDateTime(preset.plannedAtMs, lang)}
                    </span>
                  </Button>
                ))}
              </div>
            </div>

            <div className="space-y-2 rounded-md border border-border p-3">
              <p className="text-xs font-medium text-foreground">{t('customSlotLabel')}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-date`}>{t('customDateLabel')}</Label>
                  <Input
                    id={`${idPrefix}-date`}
                    type="date"
                    className="min-h-11"
                    value={customDate}
                    onChange={(event) => {
                      setCustomDate(event.target.value);
                      setValidationError(null);
                    }}
                    data-testid="sign-business-hours-custom-date"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-time`}>{t('customTimeLabel')}</Label>
                  <Input
                    id={`${idPrefix}-time`}
                    type="time"
                    className="min-h-11"
                    value={customTime}
                    onChange={(event) => {
                      setCustomTime(event.target.value);
                      setValidationError(null);
                    }}
                    data-testid="sign-business-hours-custom-time"
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-note`}>{t('customNoteLabel')}</Label>
                <Input
                  id={`${idPrefix}-note`}
                  type="text"
                  className="min-h-11"
                  maxLength={500}
                  value={customNote}
                  placeholder={t('customNotePlaceholder')}
                  onChange={(event) => setCustomNote(event.target.value)}
                  data-testid="sign-business-hours-custom-note"
                />
              </div>

              {validationError ? (
                <ErrorText data-testid="sign-business-hours-validation-error">
                  {t(`errors.${validationError}`)}
                </ErrorText>
              ) : null}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11"
                  disabled={!scope}
                  onClick={handleSaveCustomSlot}
                  data-testid="sign-business-hours-save-custom-btn"
                >
                  {savedPlan ? t('actions.updatePlan') : t('actions.savePlan')}
                </Button>
                {rescheduling ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-11"
                    onClick={() => {
                      setRescheduling(false);
                      setValidationError(null);
                    }}
                    data-testid="sign-business-hours-keep-plan-btn"
                  >
                    {t('actions.keepCurrentPlan')}
                  </Button>
                ) : null}
                {onSendNow && !savedPlan ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={!canSendNow || sendPending}
                    loading={sendPending}
                    onClick={onSendNow}
                    data-testid="sign-business-hours-send-now-btn"
                  >
                    {t('actions.sendNow')}
                  </Button>
                ) : null}
              </div>
              {sendDisabledReason && !canSendNow && !savedPlan ? (
                <p className="text-xs text-muted-foreground">{sendDisabledReason}</p>
              ) : null}
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
