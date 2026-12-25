// SPDX-License-Identifier: AGPL-3.0-only
// 72-hour envelope expiry countdown banner & 1-click +7 / +14 day deadline extension
// (Wave 46B, Slice 150, #12698). 100% deterministic / AI-off.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { SIGN_DEFAULT_EXPIRY_DAYS_MAX } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { useFormat } from '../../i18n/provider.tsx';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';

function resolveExtendExpiryErrorKey(err: unknown): 'versionConflict' | 'alreadyExpired' | 'invalidExpiry' | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  if (code === 'SIGN_VERSION_CONFLICT') return 'versionConflict';
  if (code === 'SIGN_ENVELOPE_EXPIRED' || code === 'SIGN_ENVELOPE_NOT_ACTIVE') return 'alreadyExpired';
  if (code === 'SIGN_INVALID_EXPIRY') return 'invalidExpiry';
  return null;
}

export const SIGN_EXPIRY_COUNTDOWN_WINDOW_HOURS = 72;
export const SIGN_EXPIRY_CRITICAL_HOURS = 24;
export const SIGN_EXPIRY_QUICK_EXTEND_DAYS = [7, 14] as const;

export type SignExpiryQuickExtendDays = (typeof SIGN_EXPIRY_QUICK_EXTEND_DAYS)[number];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const WINDOW_MS = SIGN_EXPIRY_COUNTDOWN_WINDOW_HOURS * HOUR_MS;
const LIVE_TICK_INTERVAL_MS = 60_000;

export type ExpiryCountdownKind = 'expired' | 'minutes' | 'hours' | 'days_hours';
export type ExpiryCountdownUrgency = 'expired' | 'critical' | 'warning';

export interface ExpiryCountdownState {
  readonly kind: ExpiryCountdownKind;
  readonly urgency: ExpiryCountdownUrgency;
  readonly remainingMs: number;
  readonly days: number;
  readonly hours: number;
  readonly minutes: number;
  readonly expiresAt: string | null;
}

/**
 * Pure deterministic 72-hour expiry countdown calculation for sent/in-progress/expired envelopes.
 * Returns null when the envelope is not pending/expired, has no valid deadline, or expires > 72h away.
 */
export function computeExpiryCountdownState(input: {
  readonly status: SignEnvelopeStatus;
  readonly expiresAt: string | null | undefined;
  readonly nowMs?: number | undefined;
}): ExpiryCountdownState | null {
  const rawExpiresAt = input.expiresAt?.trim() ?? '';
  const parsedMs = rawExpiresAt.length > 0 ? Date.parse(rawExpiresAt) : Number.NaN;
  const hasValidExpiresAt = Number.isFinite(parsedMs);
  const validExpiresAt = hasValidExpiresAt ? rawExpiresAt : null;

  if (input.status === 'expired') {
    return {
      kind: 'expired',
      urgency: 'expired',
      remainingMs: 0,
      days: 0,
      hours: 0,
      minutes: 0,
      expiresAt: validExpiresAt,
    };
  }

  if (input.status !== 'sent' && input.status !== 'in_progress') {
    return null;
  }

  if (!hasValidExpiresAt) {
    return null;
  }

  const nowMs = input.nowMs ?? Date.now();
  const remainingMs = parsedMs - nowMs;

  if (remainingMs <= 0) {
    return {
      kind: 'expired',
      urgency: 'expired',
      remainingMs: 0,
      days: 0,
      hours: 0,
      minutes: 0,
      expiresAt: validExpiresAt,
    };
  }

  if (remainingMs > WINDOW_MS) {
    return null;
  }

  const totalMinutes = Math.max(1, Math.ceil(remainingMs / MINUTE_MS));
  if (totalMinutes < 60) {
    return {
      kind: 'minutes',
      urgency: 'critical',
      remainingMs,
      days: 0,
      hours: 0,
      minutes: totalMinutes,
      expiresAt: validExpiresAt,
    };
  }

  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    return {
      kind: 'hours',
      urgency: 'critical',
      remainingMs,
      days: 0,
      hours: totalHours,
      minutes: totalMinutes % 60,
      expiresAt: validExpiresAt,
    };
  }

  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const urgency: ExpiryCountdownUrgency =
    remainingMs <= SIGN_EXPIRY_CRITICAL_HOURS * HOUR_MS ? 'critical' : 'warning';

  return {
    kind: 'days_hours',
    urgency,
    remainingMs,
    days,
    hours,
    minutes: 0,
    expiresAt: validExpiresAt,
  };
}

export interface ExpiryCountdownExtendResult {
  readonly expiresAt?: string | null | undefined;
}

export interface ExpiryCountdownBannerProps {
  readonly orgSlug: string;
  readonly envelopeId: string;
  readonly sessionScopeKey?: string | null | undefined;
  readonly status: SignEnvelopeStatus;
  readonly expiresAt: string | null | undefined;
  readonly canExtendExpiry: boolean;
  readonly suppressExpired?: boolean | undefined;
  readonly onExtendDays?: ((days: SignExpiryQuickExtendDays) => Promise<ExpiryCountdownExtendResult | void>) | undefined;
  readonly onOpenCustomExtend?: (() => void) | undefined;
  readonly onRecoverExpired?: (() => void) | undefined;
  readonly nowMs?: number | undefined;
}

interface ExtendedConfirmationState {
  readonly days: SignExpiryQuickExtendDays;
  readonly previousExpiresAt: string | null;
  readonly newExpiresAt: string | null;
}

export function ExpiryCountdownBanner({
  orgSlug,
  envelopeId,
  sessionScopeKey,
  status,
  expiresAt,
  canExtendExpiry,
  suppressExpired = false,
  onExtendDays,
  onOpenCustomExtend,
  onRecoverExpired,
  nowMs,
}: ExpiryCountdownBannerProps) {
  const t = useTranslations('sign.expiryCountdown');
  const tExtendErrors = useTranslations('sign.reminders.extendExpiry.errors');
  const f = useFormat();

  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now());
  const [busyDays, setBusyDays] = useState<SignExpiryQuickExtendDays | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<ExtendedConfirmationState | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const fullScopeKey = `${orgSlug}\0${envelopeId}\0${sessionScopeKey ?? ''}`;
  const scopeKeyRef = useRef(fullScopeKey);
  const busyDaysRef = useRef<SignExpiryQuickExtendDays | null>(null);

  // Pin async feedback and busy state to the active org/envelope/session scope.
  useEffect(() => {
    scopeKeyRef.current = fullScopeKey;
    busyDaysRef.current = null;
    setBusyDays(null);
    setErrorText(null);
    setConfirmation(null);
    setAnnouncement('');
  }, [fullScopeKey]);

  const effectiveNowMs = nowMs ?? liveNowMs;

  const countdown = useMemo(
    () =>
      computeExpiryCountdownState({
        status,
        expiresAt,
        nowMs: effectiveNowMs,
      }),
    [status, expiresAt, effectiveNowMs],
  );

  // Clear stale confirmation if status closes or expiresAt changes externally to a different deadline.
  useEffect(() => {
    if (!confirmation) return;
    if (status !== 'sent' && status !== 'in_progress') {
      setConfirmation(null);
      return;
    }
    const normalizedCurrent = expiresAt?.trim() || null;
    if (
      normalizedCurrent !== confirmation.previousExpiresAt &&
      confirmation.newExpiresAt !== null &&
      normalizedCurrent !== confirmation.newExpiresAt
    ) {
      setConfirmation(null);
    }
  }, [confirmation, expiresAt, status]);

  // Clear stale extension error if expiresAt changes externally (e.g., via Custom date dialog or poll).
  useEffect(() => {
    setErrorText(null);
  }, [expiresAt]);

  // Refresh the live clock every minute for active pending envelopes with a valid deadline
  // so pages opened > 72h before expiry automatically enter the countdown window.
  const hasActivePendingDeadline =
    (status === 'sent' || status === 'in_progress') &&
    Boolean(expiresAt && Number.isFinite(Date.parse(expiresAt.trim())));
  const shouldTick = nowMs === undefined && hasActivePendingDeadline && countdown?.kind !== 'expired';
  useEffect(() => {
    if (!shouldTick) {
      return;
    }
    const timer = setInterval(() => {
      setLiveNowMs(Date.now());
    }, LIVE_TICK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [shouldTick]);

  const formatServerError = (err: unknown): string => {
    const key = resolveExtendExpiryErrorKey(err);
    if (key === 'versionConflict') return tExtendErrors('versionConflict');
    if (key === 'alreadyExpired') return tExtendErrors('alreadyExpired');
    if (key === 'invalidExpiry') {
      return tExtendErrors('invalidExpiry', { max: String(SIGN_DEFAULT_EXPIRY_DAYS_MAX) });
    }
    if (err instanceof Error && err.message) return err.message;
    return t('extendFailedFallback');
  };

  const handleExtendDays = async (days: SignExpiryQuickExtendDays) => {
    if (!onExtendDays || !canExtendExpiry || busyDaysRef.current !== null) return;
    const actionScope = scopeKeyRef.current;
    const previousExpiresAt = expiresAt?.trim() || null;
    busyDaysRef.current = days;
    setBusyDays(days);
    setErrorText(null);
    setAnnouncement(t('announceExtending', { days: String(days) }));

    try {
      const result = await onExtendDays(days);
      if (scopeKeyRef.current !== actionScope) return;
      const nextExpiresAt =
        result && typeof result === 'object' && typeof result.expiresAt === 'string' && result.expiresAt.length > 0
          ? result.expiresAt.trim()
          : null;
      setConfirmation({ days, previousExpiresAt, newExpiresAt: nextExpiresAt });
      setAnnouncement(t('announceExtended', { days: String(days) }));
    } catch (err) {
      if (scopeKeyRef.current !== actionScope) return;
      const msg = formatServerError(err);
      setErrorText(msg);
      setAnnouncement(msg);
    } finally {
      if (scopeKeyRef.current === actionScope) {
        busyDaysRef.current = null;
        setBusyDays(null);
      }
    }
  };

  // Show post-extension confirmation briefly even after the new deadline moves past the 72h window
  // (only while the envelope remains active).
  if (!countdown && confirmation && (status === 'sent' || status === 'in_progress')) {
    const feedbackText = confirmation.newExpiresAt
      ? t('extendedFeedback', {
          days: String(confirmation.days),
          time: f.dateTime(confirmation.newExpiresAt),
        })
      : t('extendedFeedbackNoDate', { days: String(confirmation.days) });

    return (
      <Card
        aria-label={t('sectionAria')}
        className="border-primary/30 bg-card shadow-sm"
        data-testid="expiry-countdown-banner"
      >
        <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div role="status" aria-live="polite" className="sr-only" data-testid="expiry-countdown-live">
            {announcement}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="success" data-testid="expiry-countdown-badge">
                {t('badgeExtended')}
              </Badge>
              <span className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                {t('titleExtended')}
              </span>
            </div>
            <p
              className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="expiry-countdown-success"
            >
              {feedbackText}
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 shrink-0"
            onClick={() => setConfirmation(null)}
            data-testid="expiry-countdown-dismiss-btn"
          >
            {t('dismissFeedbackButton')}
          </Button>
        </CardContent>
      </Card>
    );
  }

  // Keep the card and live region mounted while an extension request is still settling
  // even if a parent query invalidation already moved expiresAt beyond the 72h window.
  if (!countdown && busyDays !== null) {
    return (
      <Card
        aria-label={t('sectionAria')}
        className="border-border bg-card shadow-sm"
        data-testid="expiry-countdown-banner"
      >
        <CardContent className="p-4">
          <div role="status" aria-live="polite" className="sr-only" data-testid="expiry-countdown-live">
            {announcement}
          </div>
          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]" data-testid="expiry-countdown-busy">
            {t('extendingDays', { days: String(busyDays) })}
          </p>
        </CardContent>
      </Card>
    );
  }

  if (!countdown || (suppressExpired && countdown.kind === 'expired')) {
    return null;
  }

  const isExpired = countdown.kind === 'expired';
  const badgeVariant: 'destructive' | 'warning' =
    countdown.urgency === 'expired' || countdown.urgency === 'critical' ? 'destructive' : 'warning';
  const cardBorderClass =
    countdown.urgency === 'expired' || countdown.urgency === 'critical'
      ? 'border-destructive/40 bg-card shadow-sm'
      : 'border-border bg-card shadow-sm';

  let countdownText: string | null = null;
  if (countdown.kind === 'days_hours') {
    countdownText =
      countdown.hours > 0
        ? t('remainingDaysHours', { days: String(countdown.days), hours: String(countdown.hours) })
        : t('remainingDaysOnly', { days: String(countdown.days) });
  } else if (countdown.kind === 'hours') {
    countdownText =
      countdown.minutes > 0
        ? t('remainingHoursMinutes', { hours: String(countdown.hours), minutes: String(countdown.minutes) })
        : t('remainingHoursOnly', { hours: String(countdown.hours) });
  } else if (countdown.kind === 'minutes') {
    countdownText = t('remainingMinutesOnly', { minutes: String(countdown.minutes) });
  }

  const badgeText = isExpired
    ? t('badgeExpired')
    : countdown.urgency === 'critical'
      ? t('badgeUrgent')
      : t('badgeExpiringSoon');

  const deadlineText = countdown.expiresAt ? f.dateTime(countdown.expiresAt) : null;
  const descriptionText = isExpired
    ? deadlineText
      ? t('expiredAt', { time: deadlineText })
      : t('expiredGeneric')
    : deadlineText
      ? t('deadlineAt', { time: deadlineText })
      : null;

  const isBusy = busyDays !== null;

  return (
    <Card
      aria-label={t('sectionAria')}
      className={cardBorderClass}
      data-testid="expiry-countdown-banner"
    >
      <CardContent className="space-y-3 p-4">
        <div role="status" aria-live="polite" className="sr-only" data-testid="expiry-countdown-live">
          {announcement}
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={badgeVariant} data-testid="expiry-countdown-badge">
                {badgeText}
              </Badge>
              {countdownText ? (
                <Badge variant="outline" data-testid="expiry-countdown-remaining">
                  {countdownText}
                </Badge>
              ) : null}
              <h2 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                {isExpired ? t('titleExpired') : t('titleExpiring')}
              </h2>
            </div>

            {descriptionText ? (
              <p
                className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                data-testid="expiry-countdown-description"
              >
                {descriptionText}
              </p>
            ) : null}

            {isExpired && onRecoverExpired ? (
              <p
                className="text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                data-testid="expiry-countdown-expired-guidance"
              >
                {t('expiredGuidance')}
              </p>
            ) : !isExpired && !canExtendExpiry ? (
              <p
                className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                data-testid="expiry-countdown-readonly-hint"
              >
                {t('readOnlyHint')}
              </p>
            ) : null}
          </div>

          {!isExpired && canExtendExpiry && onExtendDays ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              {SIGN_EXPIRY_QUICK_EXTEND_DAYS.map((days) => {
                const isThisBusy = busyDays === days;
                return (
                  <Button
                    key={days}
                    type="button"
                    size="sm"
                    variant={days === 7 ? 'default' : 'outline'}
                    className="min-h-11 w-full sm:w-auto"
                    loading={isThisBusy}
                    disabled={isBusy}
                    onClick={() => void handleExtendDays(days)}
                    data-testid={`expiry-countdown-extend-${days}-btn`}
                  >
                    {isThisBusy
                      ? t('extendingDays', { days: String(days) })
                      : days === 7
                        ? t('extend7DaysButton')
                        : t('extend14DaysButton')}
                  </Button>
                );
              })}
              {onOpenCustomExtend ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11 w-full sm:w-auto"
                  disabled={isBusy}
                  onClick={() => {
                    setErrorText(null);
                    onOpenCustomExtend();
                  }}
                  data-testid="expiry-countdown-custom-btn"
                >
                  {t('customDeadlineButton')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {isExpired && onRecoverExpired ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 w-full sm:w-auto"
                onClick={onRecoverExpired}
                data-testid="expiry-countdown-recover-btn"
              >
                {t('recoverExpiredButton')}
              </Button>
            </div>
          ) : null}
        </div>

        {confirmation ? (
          <p
            className="text-xs font-medium text-foreground [overflow-wrap:anywhere]"
            data-testid="expiry-countdown-success"
          >
            {confirmation.newExpiresAt
              ? t('extendedFeedback', {
                  days: String(confirmation.days),
                  time: f.dateTime(confirmation.newExpiresAt),
                })
              : t('extendedFeedbackNoDate', { days: String(confirmation.days) })}
          </p>
        ) : null}

        {errorText ? (
          <Alert
            variant="destructive"
            className="border-destructive/30 bg-destructive/10"
            data-testid="expiry-countdown-error"
          >
            {errorText}
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
