// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in BYO Zalo ZNS & SMS OTP / signer push settings card (Wave 35B Slice 102, #10247, Gap A10).
// Disabled by default ($0 self-host parity); human owner/admin + fresh MFA step-up required for sensitive edits.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { SignMessagingSettingsSaveInput } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { StepUpPrompt } from '../two-factor.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface SignMessagingSettingsCardProps {
  slug?: string | null | undefined;
  role: string | null | undefined;
}

export function canManageSignMessaging(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function SignMessagingSettingsCard({ slug, role }: SignMessagingSettingsCardProps) {
  const t = useTranslations('sign.messaging');
  const idPrefix = useId();
  const canEdit = canManageSignMessaging(role);

  const messagingGetOpts = orpc.sign?.messagingSettings?.get?.queryOptions({ input: {} });
  const settingsQuery = useQuery({
    queryKey: messagingGetOpts?.queryKey ?? ['sign.messaging_settings.get.unavailable'],
    queryFn: messagingGetOpts?.queryFn ?? (async () => null),
    enabled: Boolean(messagingGetOpts),
  });
  const data = settingsQuery.data;

  const [znsEnabledDraft, setZnsEnabledDraft] = useState<boolean | undefined>(undefined);
  const [znsConnDraft, setZnsConnDraft] = useState<string | undefined>(undefined);
  const [znsOtpTplDraft, setZnsOtpTplDraft] = useState<string | undefined>(undefined);
  const [znsInviteTplDraft, setZnsInviteTplDraft] = useState<string | undefined>(undefined);
  const [znsReminderTplDraft, setZnsReminderTplDraft] = useState<string | undefined>(undefined);
  const [znsUnitCostDraft, setZnsUnitCostDraft] = useState<string | undefined>(undefined);
  const [znsCapDraft, setZnsCapDraft] = useState<string | undefined>(undefined);

  const [smsEnabledDraft, setSmsEnabledDraft] = useState<boolean | undefined>(undefined);
  const [smsUrlDraft, setSmsUrlDraft] = useState<string | undefined>(undefined);
  const [smsSecretDraft, setSmsSecretDraft] = useState<string>('');
  const [clearSecretDraft, setClearSecretDraft] = useState<boolean>(false);
  const [smsCapDraft, setSmsCapDraft] = useState<string | undefined>(undefined);

  const [pendingStepUpInput, setPendingStepUpInput] = useState<SignMessagingSettingsSaveInput | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const saveMutationOpts = orpc.sign?.messagingSettings?.save?.mutationOptions({
    onSuccess: () => {
      setZnsEnabledDraft(undefined);
      setZnsConnDraft(undefined);
      setZnsOtpTplDraft(undefined);
      setZnsInviteTplDraft(undefined);
      setZnsReminderTplDraft(undefined);
      setZnsUnitCostDraft(undefined);
      setZnsCapDraft(undefined);
      setSmsEnabledDraft(undefined);
      setSmsUrlDraft(undefined);
      setSmsSecretDraft('');
      setClearSecretDraft(false);
      setSmsCapDraft(undefined);
      setPendingStepUpInput(null);
      setValidationError(null);
      if (orpc.sign?.messagingSettings?.get) {
        void queryClient.invalidateQueries({ queryKey: orpc.sign.messagingSettings.get.queryKey({ input: {} }) });
      }
      toast(t('savedToast'));
    },
    onError: (err, variables) => {
      if (isStepUpRequired(err)) {
        setPendingStepUpInput(variables);
      }
    },
  });
  const saveMutation = useMutation(
    saveMutationOpts ?? {
      mutationFn: async (_input: SignMessagingSettingsSaveInput) => {
        throw new Error('sign.messaging_settings.save unavailable');
      },
    },
  );

  if (settingsQuery.isPending) {
    return (
      <Card data-testid="sign-messaging-settings-card" data-slug={slug ?? ''}>
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ListSkeleton rows={3} />
        </CardContent>
      </Card>
    );
  }

  if (settingsQuery.error || !data) {
    return (
      <Card data-testid="sign-messaging-settings-card" data-slug={slug ?? ''}>
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ErrorText>{errorMessage(settingsQuery.error)}</ErrorText>
        </CardContent>
      </Card>
    );
  }

  const znsEnabled = znsEnabledDraft ?? data.znsEnabled;
  const znsConnId = znsConnDraft ?? (data.znsChannelConnectionId ?? '');
  const znsOtpTpl = znsOtpTplDraft ?? (data.znsOtpTemplateId ?? '');
  const znsInviteTpl = znsInviteTplDraft ?? (data.znsInviteTemplateId ?? '');
  const znsReminderTpl = znsReminderTplDraft ?? (data.znsReminderTemplateId ?? '');
  const znsUnitCost = znsUnitCostDraft ?? data.znsUnitCostVnd;
  const znsCap = znsCapDraft ?? data.znsMonthlyCapVnd;

  const smsEnabled = smsEnabledDraft ?? data.smsEnabled;
  const smsUrl = smsUrlDraft ?? (data.smsWebhookUrl ?? '');
  const smsCap = smsCapDraft ?? String(data.smsMonthlyCap);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canEdit) return;
    setValidationError(null);

    const parsedSmsCap = Number.parseInt(smsCap.trim() || '0', 10);
    if (!Number.isInteger(parsedSmsCap) || parsedSmsCap < 0 || parsedSmsCap > 1_000_000) {
      setValidationError(t('invalidSmsCap'));
      return;
    }

    const payload: SignMessagingSettingsSaveInput = {
      znsEnabled,
      smsEnabled,
      znsChannelConnectionId: znsConnId.trim() ? znsConnId.trim() : null,
      znsOtpTemplateId: znsOtpTpl.trim() ? znsOtpTpl.trim() : null,
      znsInviteTemplateId: znsInviteTpl.trim() ? znsInviteTpl.trim() : null,
      znsReminderTemplateId: znsReminderTpl.trim() ? znsReminderTpl.trim() : null,
      znsUnitCostVnd: znsUnitCost.trim() || '0',
      znsMonthlyCapVnd: znsCap.trim() || '0',
      smsWebhookUrl: smsUrl.trim() ? smsUrl.trim() : null,
      ...(smsSecretDraft.trim() ? { smsWebhookSecret: smsSecretDraft.trim() } : {}),
      ...(clearSecretDraft ? { clearSmsWebhookSecret: true } : {}),
      smsMonthlyCap: parsedSmsCap,
    };

    saveMutation.mutate(payload);
  };

  return (
    <Card data-testid="sign-messaging-settings-card" data-slug={slug ?? ''}>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>{t('title')}</CardTitle>
            <CardDescription>{t('description')}</CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Badge variant={data.znsEnabled ? 'default' : 'secondary'}>
              {data.znsEnabled ? t('znsBadgeOn') : t('znsBadgeOff')}
            </Badge>
            <Badge variant={data.smsEnabled ? 'default' : 'secondary'}>
              {data.smsEnabled ? t('smsBadgeOn') : t('smsBadgeOff')}
            </Badge>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-6">
        <Alert>
          <AlertDescription>{t('confidentialNotice')}</AlertDescription>
        </Alert>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border p-3 text-sm" data-testid="sign-messaging-zns-usage">
            <p className="font-medium">{t('znsUsageTitle', { month: data.monthKey })}</p>
            <p className="mt-1 text-muted-foreground">
              {t('znsUsageLine', {
                spent: data.monthZnsSpentVnd,
                cap: data.znsMonthlyCapVnd,
                sent: String(data.monthZnsSent),
              })}
            </p>
          </div>
          <div className="rounded-lg border p-3 text-sm" data-testid="sign-messaging-sms-usage">
            <p className="font-medium">{t('smsUsageTitle', { month: data.monthKey })}</p>
            <p className="mt-1 text-muted-foreground">
              {t('smsUsageLine', {
                used: String(data.monthSmsCount),
                cap: String(data.smsMonthlyCap),
                sent: String(data.monthSmsSent),
              })}
            </p>
          </div>
        </div>

        {pendingStepUpInput ? (
          <StepUpPrompt
            action={t('stepUpReason')}
            onVerified={() => {
              const retry = pendingStepUpInput;
              setPendingStepUpInput(null);
              if (retry) saveMutation.mutate(retry);
            }}
            onCancel={() => setPendingStepUpInput(null)}
          />
        ) : null}

        <form onSubmit={handleSubmit} className="space-y-6">
          <section className="space-y-4 rounded-lg border p-4">
            <div className="flex min-h-11 items-center gap-3">
              <Checkbox
                id={`${idPrefix}-zns-enabled`}
                checked={znsEnabled}
                disabled={!canEdit}
                onCheckedChange={(checked) => setZnsEnabledDraft(checked === true)}
                data-testid="sign-messaging-zns-toggle"
              />
              <Label htmlFor={`${idPrefix}-zns-enabled`} className="cursor-pointer font-medium">
                {t('znsEnableLabel')}
              </Label>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-zns-conn`}>{t('znsConnectionLabel')}</Label>
                <NativeSelect
                  id={`${idPrefix}-zns-conn`}
                  value={znsConnId}
                  disabled={!canEdit}
                  className="min-h-11"
                  onChange={(e) => setZnsConnDraft(e.target.value)}
                >
                  <NativeSelectOption value="">{t('znsConnectionPlaceholder')}</NativeSelectOption>
                  {data.zaloConnections.map((conn) => (
                    <NativeSelectOption key={conn.id} value={conn.id}>
                      {conn.displayName} ({conn.status})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-zns-otp-tpl`}>{t('znsOtpTemplateLabel')}</Label>
                <Input
                  id={`${idPrefix}-zns-otp-tpl`}
                  value={znsOtpTpl}
                  disabled={!canEdit}
                  className="min-h-11"
                  placeholder="310001"
                  onChange={(e) => setZnsOtpTplDraft(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-zns-invite-tpl`}>{t('znsInviteTemplateLabel')}</Label>
                <Input
                  id={`${idPrefix}-zns-invite-tpl`}
                  value={znsInviteTpl}
                  disabled={!canEdit}
                  className="min-h-11"
                  placeholder="310002"
                  onChange={(e) => setZnsInviteTplDraft(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-zns-reminder-tpl`}>{t('znsReminderTemplateLabel')}</Label>
                <Input
                  id={`${idPrefix}-zns-reminder-tpl`}
                  value={znsReminderTpl}
                  disabled={!canEdit}
                  className="min-h-11"
                  placeholder="310003"
                  onChange={(e) => setZnsReminderTplDraft(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-zns-unit-cost`}>{t('znsUnitCostLabel')}</Label>
                <Input
                  id={`${idPrefix}-zns-unit-cost`}
                  inputMode="decimal"
                  value={znsUnitCost}
                  disabled={!canEdit}
                  className="min-h-11"
                  onChange={(e) => setZnsUnitCostDraft(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-zns-cap`}>{t('znsMonthlyCapLabel')}</Label>
                <Input
                  id={`${idPrefix}-zns-cap`}
                  inputMode="decimal"
                  value={znsCap}
                  disabled={!canEdit}
                  className="min-h-11"
                  onChange={(e) => setZnsCapDraft(e.target.value)}
                />
              </div>
            </div>
          </section>

          <section className="space-y-4 rounded-lg border p-4">
            <div className="flex min-h-11 items-center gap-3">
              <Checkbox
                id={`${idPrefix}-sms-enabled`}
                checked={smsEnabled}
                disabled={!canEdit}
                onCheckedChange={(checked) => setSmsEnabledDraft(checked === true)}
                data-testid="sign-messaging-sms-toggle"
              />
              <Label htmlFor={`${idPrefix}-sms-enabled`} className="cursor-pointer font-medium">
                {t('smsEnableLabel')}
              </Label>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor={`${idPrefix}-sms-url`}>{t('smsWebhookUrlLabel')}</Label>
                <Input
                  id={`${idPrefix}-sms-url`}
                  type="url"
                  value={smsUrl}
                  disabled={!canEdit}
                  className="min-h-11"
                  placeholder="https://sms.example.com/hooks/ludy-sign"
                  onChange={(e) => setSmsUrlDraft(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-sms-secret`}>{t('smsSecretLabel')}</Label>
                <Input
                  id={`${idPrefix}-sms-secret`}
                  type="password"
                  autoComplete="new-password"
                  value={smsSecretDraft}
                  disabled={!canEdit}
                  className="min-h-11"
                  placeholder={
                    data.smsCredentialConfigured
                      ? t('smsSecretConfiguredPlaceholder', { hint: data.smsCredentialHint ?? '****' })
                      : t('smsSecretPlaceholder')
                  }
                  onChange={(e) => {
                    setSmsSecretDraft(e.target.value);
                    if (e.target.value) setClearSecretDraft(false);
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-sms-cap`}>{t('smsMonthlyCapLabel')}</Label>
                <Input
                  id={`${idPrefix}-sms-cap`}
                  inputMode="numeric"
                  value={smsCap}
                  disabled={!canEdit}
                  className="min-h-11"
                  onChange={(e) => setSmsCapDraft(e.target.value)}
                />
              </div>
            </div>

            {canEdit && data.smsCredentialConfigured ? (
              <div className="flex min-h-11 items-center gap-3">
                <Checkbox
                  id={`${idPrefix}-sms-clear-secret`}
                  checked={clearSecretDraft}
                  onCheckedChange={(checked) => setClearSecretDraft(checked === true)}
                />
                <Label htmlFor={`${idPrefix}-sms-clear-secret`} className="cursor-pointer text-sm">
                  {t('smsClearSecretLabel')}
                </Label>
              </div>
            ) : null}
          </section>

          {validationError ? <ErrorText>{validationError}</ErrorText> : null}
          {saveMutation.error && !isStepUpRequired(saveMutation.error) ? (
            <ErrorText>{errorMessage(saveMutation.error)}</ErrorText>
          ) : null}

          {canEdit ? (
            <div className="flex justify-end">
              <Button
                type="submit"
                className="min-h-11"
                loading={saveMutation.isPending}
                data-testid="sign-messaging-save-btn"
              >
                {t('saveButton')}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('readOnlyHint')}</p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
