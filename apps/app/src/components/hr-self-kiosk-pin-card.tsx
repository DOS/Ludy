// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38B Slice 3 (#10096): Employee Self-Service Kiosk PIN Card for /$slug/hr/my.
// Renders null when kiosk is disabled for the organization (zero clutter for orgs not using kiosk).
// Plaintext PIN is held strictly in transient React state and cleared immediately on submit or unmount.
import { HR_KIOSK_PIN_REGEX } from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';

export function HrSelfKioskPinCard({ enabled }: { enabled: boolean }) {
  const t = useTranslations('hrMy.kioskPin');
  const f = useFormat();

  const [formOpen, setFormOpen] = useState(false);
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      setPin('');
      setConfirmPin('');
      setSubmitError(null);
    };
  }, []);

  const statusQ = useQuery({
    ...orpc.hr.self.kiosk.pin.status.queryOptions({ input: {} }),
    enabled,
    retry: false,
    staleTime: 30_000,
  });

  const setPinMut = useMutation({
    gcTime: 0,
    mutationFn: (vars: Parameters<typeof client.hr.self.kiosk.pin.set>[0]) =>
      client.hr.self.kiosk.pin.set(vars),
    onMutate: () => {
      setSubmitError(null);
      return { startedOrg: getCurrentOrg() };
    },
    onSuccess: async (_res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setPin('');
      setConfirmPin('');
      setValidationError(null);
      setSubmitError(null);
      setFormOpen(false);
      toast(t('toastSaved'), 'success');
      await queryClient.invalidateQueries({ queryKey: orpc.hr.self.kiosk.pin.key() });
    },
    onError: (err, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      setPin('');
      setConfirmPin('');
      const msg = errorMessage(err);
      setSubmitError(msg);
      toast(msg, 'error');
    },
    onSettled: () => {
      // Purge plaintext PIN from TanStack Query mutation cache immediately after settlement.
      setPinMut.reset();
    },
  });

  if (!enabled || !statusQ.data?.kioskEnabled) return null;

  const status = statusQ.data;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const submittedPin = pin.trim();
    const submittedConfirm = confirmPin.trim();

    // Immediately wipe transient PIN values from state.
    setPin('');
    setConfirmPin('');
    setValidationError(null);

    if (!HR_KIOSK_PIN_REGEX.test(submittedPin)) {
      setValidationError(t('errorPinFormat'));
      return;
    }
    if (submittedPin !== submittedConfirm) {
      setValidationError(t('errorPinMismatch'));
      return;
    }

    setPinMut.mutate({ pin: submittedPin });
  };

  return (
    <Card className="block space-y-4 p-4" data-testid="hr-my-kiosk-pin-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
            {status.isLocked ? (
              <Badge variant="destructive" data-testid="hr-my-kiosk-pin-locked">
                {t('statusLocked')}
              </Badge>
            ) : status.hasPin ? (
              <Badge variant="default" data-testid="hr-my-kiosk-pin-active">
                {t('statusConfigured')}
              </Badge>
            ) : (
              <Badge variant="secondary" data-testid="hr-my-kiosk-pin-unset">
                {t('statusNotConfigured')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          onClick={() => {
            setFormOpen((cur) => !cur);
            setPin('');
            setConfirmPin('');
            setValidationError(null);
            setSubmitError(null);
          }}
          data-testid="hr-my-kiosk-pin-toggle"
        >
          {formOpen ? t('closeFormBtn') : status.hasPin ? t('changePinBtn') : t('setupPinBtn')}
        </Button>
      </div>

      <dl className="grid gap-3 rounded-md border p-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs text-muted-foreground">{t('kioskCodeLabel')}</dt>
          <dd className="font-mono font-medium text-foreground" data-testid="hr-my-kiosk-code-value">
            {status.kioskCode ?? t('kioskCodePending')}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('updatedAtLabel')}</dt>
          <dd className="text-muted-foreground tabular-nums">
            {status.updatedAt ? f.dateTime(status.updatedAt) : t('neverUpdated')}
          </dd>
        </div>
      </dl>

      {status.isLocked && (
        <p className="text-xs text-destructive" role="alert" data-testid="hr-my-kiosk-pin-locked-hint">
          {status.lockedUntil
            ? t('lockedUntilHint', { time: f.dateTime(status.lockedUntil) })
            : t('lockedContactHr')}
        </p>
      )}

      {formOpen && (
        <form onSubmit={handleSubmit} className="space-y-3 rounded-lg bg-muted/30 p-4" data-testid="hr-my-kiosk-pin-form">
          {!status.kioskCode && (
            <p className="text-xs text-muted-foreground">{t('autoAssignCodeHint')}</p>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="hr-my-kiosk-pin-input" className="text-xs text-muted-foreground">
                {t('newPinLabel')}
              </Label>
              <Input
                id="hr-my-kiosk-pin-input"
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={6}
                required
                value={pin}
                onChange={(e) => {
                  setValidationError(null);
                  setPin(e.target.value.replace(/\D/g, '').slice(0, 6));
                }}
                placeholder={t('pinPlaceholder')}
                className={`mt-1 font-mono ${PHONE_INPUT_TARGET}`}
                data-testid="hr-my-kiosk-pin-input"
              />
            </div>
            <div>
              <Label htmlFor="hr-my-kiosk-pin-confirm" className="text-xs text-muted-foreground">
                {t('confirmPinLabel')}
              </Label>
              <Input
                id="hr-my-kiosk-pin-confirm"
                type="password"
                inputMode="numeric"
                autoComplete="new-password"
                maxLength={6}
                required
                value={confirmPin}
                onChange={(e) => {
                  setValidationError(null);
                  setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 6));
                }}
                placeholder={t('confirmPinPlaceholder')}
                className={`mt-1 font-mono ${PHONE_INPUT_TARGET}`}
                data-testid="hr-my-kiosk-pin-confirm"
              />
            </div>
          </div>
          {validationError && <ErrorText>{validationError}</ErrorText>}
          {submitError && <ErrorText>{submitError}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              loading={setPinMut.isPending}
              disabled={!HR_KIOSK_PIN_REGEX.test(pin) || !HR_KIOSK_PIN_REGEX.test(confirmPin)}
              className={PHONE_TARGET}
              data-testid="hr-my-kiosk-pin-submit"
            >
              {t('saveBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => {
                setFormOpen(false);
                setPin('');
                setConfirmPin('');
                setValidationError(null);
                setSubmitError(null);
              }}
            >
              {t('cancelBtn')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
