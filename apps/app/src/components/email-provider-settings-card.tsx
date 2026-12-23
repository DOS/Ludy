// SPDX-License-Identifier: AGPL-3.0-only
// Per-org opt-in BYO Email Provider Settings card on /$slug/email?tab=domains (#11940, Wave C5b).
// Zero-setup default is Ludy's platform mailer; owners (with fresh MFA step-up) can connect Resend, Amazon SES,
// or Postmark with sealed credentials, copy the org's isolated signed webhook URL, run a read-only connection test,
// or disconnect to return to platform default. Secrets are write-only and never returned or prefilled in the UI.
import { useId, useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  EMAIL_BYO_PROVIDERS,
  EMAIL_PROVIDER_SES_REGIONS,
  type EmailByoProvider,
  type EmailProviderAccountView,
  type EmailProviderConfigureCall,
  type EmailProviderGetResult,
  type EmailProviderSesRegion,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { CardSkeleton, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

export type EmailProviderStepUpAction = 'save' | 'test' | 'disconnect';

export interface EmailProviderSettingsViewProps {
  data: EmailProviderGetResult;
  saving: boolean;
  testing: boolean;
  disconnecting: boolean;
  saveError: unknown;
  testError: unknown;
  disconnectError: unknown;
  stepUpAction?: EmailProviderStepUpAction | null;
  onStepUpVerified?: () => void;
  onStepUpCancel?: () => void;
  onResetErrors?: () => void;
  onSave: (input: EmailProviderConfigureCall) => void;
  onTest: () => void;
  onDisconnect: () => void;
  initialEditing?: boolean;
}

function providerDisplayName(
  t: ReturnType<typeof useTranslations<'email.provider'>>,
  provider: EmailByoProvider,
): string {
  return t(`providers.${provider}`);
}

function initialProviderOf(account: EmailProviderAccountView | null): EmailByoProvider {
  return account?.provider ?? 'resend';
}

export function EmailProviderSettingsView({
  data,
  saving,
  testing,
  disconnecting,
  saveError,
  testError,
  disconnectError,
  stepUpAction = null,
  onStepUpVerified,
  onStepUpCancel,
  onResetErrors,
  onSave,
  onTest,
  onDisconnect,
  initialEditing = false,
}: EmailProviderSettingsViewProps) {
  const t = useTranslations('email.provider');
  const { dateTime } = useFormat();
  const baseId = useId();
  const account = data.account;

  const [editing, setEditing] = useState<boolean>(initialEditing);
  const [provider, setProvider] = useState<EmailByoProvider>(initialProviderOf(account));

  // Resend fields (secrets are write-only, never prefilled).
  const [resendApiKey, setResendApiKey] = useState('');
  const [resendWebhookSecret, setResendWebhookSecret] = useState('');
  const [clearResendWebhookSecret, setClearResendWebhookSecret] = useState(false);

  // Amazon SES fields.
  const [sesRegion, setSesRegion] = useState<EmailProviderSesRegion>(account?.sesRegion ?? 'ap-southeast-1');
  const [sesAccessKeyId, setSesAccessKeyId] = useState('');
  const [sesSecretAccessKey, setSesSecretAccessKey] = useState('');
  const [sesConfigurationSet, setSesConfigurationSet] = useState(account?.sesConfigurationSet ?? '');
  const [sesSnsTopicArn, setSesSnsTopicArn] = useState(account?.sesSnsTopicArn ?? '');

  // Postmark fields.
  const [postmarkServerToken, setPostmarkServerToken] = useState('');
  const [postmarkMessageStream, setPostmarkMessageStream] = useState(account?.postmarkMessageStream ?? '');
  const [postmarkBroadcastStream, setPostmarkBroadcastStream] = useState(account?.postmarkBroadcastStream ?? '');
  const [postmarkWebhookSecretHeader, setPostmarkWebhookSecretHeader] = useState(
    account?.postmarkWebhookSecretHeader ?? '',
  );
  const [postmarkWebhookSecret, setPostmarkWebhookSecret] = useState('');
  const [clearPostmarkWebhookSecret, setClearPostmarkWebhookSecret] = useState(false);
  const [postmarkWebhookUsername, setPostmarkWebhookUsername] = useState('');
  const [postmarkWebhookPassword, setPostmarkWebhookPassword] = useState('');
  const [clearPostmarkWebhookBasicAuth, setClearPostmarkWebhookBasicAuth] = useState(false);

  const [copiedWebhook, setCopiedWebhook] = useState(false);

  const isUpdatingSameProvider = account !== null && account.provider === provider;
  const webhookDisplayUrl = account ? (account.webhookUrl ?? account.webhookPath) : null;

  function openEditor() {
    onResetErrors?.();
    setProvider(initialProviderOf(account));
    setResendApiKey('');
    setResendWebhookSecret('');
    setClearResendWebhookSecret(false);
    setSesRegion(account?.sesRegion ?? 'ap-southeast-1');
    setSesAccessKeyId('');
    setSesSecretAccessKey('');
    setSesConfigurationSet(account?.sesConfigurationSet ?? '');
    setSesSnsTopicArn(account?.sesSnsTopicArn ?? '');
    setPostmarkServerToken('');
    setPostmarkMessageStream(account?.postmarkMessageStream ?? '');
    setPostmarkBroadcastStream(account?.postmarkBroadcastStream ?? '');
    setPostmarkWebhookSecretHeader(account?.postmarkWebhookSecretHeader ?? '');
    setPostmarkWebhookSecret('');
    setClearPostmarkWebhookSecret(false);
    setPostmarkWebhookUsername('');
    setPostmarkWebhookPassword('');
    setClearPostmarkWebhookBasicAuth(false);
    setEditing(true);
  }

  async function copyWebhookUrl() {
    if (!webhookDisplayUrl) return;
    try {
      await navigator.clipboard.writeText(webhookDisplayUrl);
      setCopiedWebhook(true);
      toast(t('webhookCopiedToast'));
      setTimeout(() => setCopiedWebhook(false), 2000);
    } catch {
      toast(t('webhookCopyErrorToast'));
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const idempotencyKey = crypto.randomUUID();
    if (provider === 'resend') {
      onSave({
        provider: 'resend',
        ...(resendApiKey.trim() ? { apiKey: resendApiKey.trim() } : {}),
        ...(resendWebhookSecret.trim() ? { webhookSecret: resendWebhookSecret.trim() } : {}),
        ...(clearResendWebhookSecret ? { clearWebhookSecret: true } : {}),
        idempotencyKey,
      });
      return;
    }
    if (provider === 'ses') {
      onSave({
        provider: 'ses',
        sesRegion,
        ...(sesAccessKeyId.trim() ? { accessKeyId: sesAccessKeyId.trim() } : {}),
        ...(sesSecretAccessKey.trim() ? { secretAccessKey: sesSecretAccessKey.trim() } : {}),
        sesConfigurationSet: sesConfigurationSet.trim() || null,
        sesSnsTopicArn: sesSnsTopicArn.trim() || null,
        idempotencyKey,
      });
      return;
    }
    onSave({
      provider: 'postmark',
      ...(postmarkServerToken.trim() ? { serverToken: postmarkServerToken.trim() } : {}),
      postmarkMessageStream: postmarkMessageStream.trim() || null,
      postmarkBroadcastStream: postmarkBroadcastStream.trim() || null,
      postmarkWebhookSecretHeader: postmarkWebhookSecretHeader.trim().toLowerCase() || null,
      ...(postmarkWebhookSecret.trim() ? { webhookSecret: postmarkWebhookSecret.trim() } : {}),
      ...(clearPostmarkWebhookSecret ? { clearWebhookSecret: true } : {}),
      ...(postmarkWebhookUsername.trim() ? { webhookUsername: postmarkWebhookUsername.trim() } : {}),
      ...(postmarkWebhookPassword.trim() ? { webhookPassword: postmarkWebhookPassword.trim() } : {}),
      ...(clearPostmarkWebhookBasicAuth ? { clearWebhookBasicAuth: true } : {}),
      idempotencyKey,
    });
  }

  const busy = saving || testing || disconnecting;
  const stepUpLabel =
    stepUpAction === 'save'
      ? t('stepUpSave')
      : stepUpAction === 'test'
        ? t('stepUpTest')
        : stepUpAction === 'disconnect'
          ? t('stepUpDisconnect')
          : null;

  return (
    <Card padding="md" className="space-y-4" data-testid="email-provider-settings-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant={data.mode === 'byo' ? (account?.status === 'auth_error' ? 'destructive' : 'secondary') : 'outline'}
            data-testid="email-provider-mode-badge"
          >
            {data.mode === 'byo' && account
              ? t('modeByoBadge', { provider: providerDisplayName(t, account.provider) })
              : t('modePlatformBadge')}
          </Badge>
          {account && (
            <Badge
              variant={account.status === 'auth_error' ? 'destructive' : 'secondary'}
              data-testid="email-provider-status-badge"
            >
              {t(`accountStatus.${account.status}`)}
            </Badge>
          )}
        </div>
      </div>

      {stepUpLabel ? (
        <div data-testid="email-provider-step-up">
          <StepUpPrompt
            action={stepUpLabel}
            onVerified={() => onStepUpVerified?.()}
            onCancel={() => onStepUpCancel?.()}
          />
        </div>
      ) : null}

      {account?.status === 'auth_error' && (
        <div
          role="alert"
          className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs"
          data-testid="email-provider-auth-error-alert"
        >
          <p className="font-medium text-destructive">{t('authErrorTitle')}</p>
          <p className="text-foreground">
            {t('authErrorBody', {
              provider: providerDisplayName(t, account.provider),
              code: account.lastErrorCode ?? 'AUTH_ERROR',
            })}
          </p>
        </div>
      )}

      {data.mode === 'platform' && !editing && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 p-4"
          data-testid="email-provider-platform-summary"
        >
          <div className="space-y-1 text-xs">
            <p className="font-medium text-foreground">{t('platformDefaultTitle')}</p>
            <p className="text-muted-foreground">{t('platformDefaultHint')}</p>
          </div>
          {data.canManage ? (
            <Button
              type="button"
              variant="outline"
              className={TOUCH_BUTTON}
              onClick={openEditor}
              data-testid="email-provider-connect-btn"
            >
              {t('connectButton')}
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="email-provider-owner-only-note">
              {t('ownerOnlyNote')}
            </p>
          )}
        </div>
      )}

      {account && !editing && (
        <div className="space-y-4 rounded-lg border border-border bg-card p-4" data-testid="email-provider-account-summary">
          <dl className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">{t('summary.provider')}</dt>
              <dd className="font-medium text-foreground">{providerDisplayName(t, account.provider)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('summary.credential')}</dt>
              <dd className="font-mono font-medium text-foreground" data-testid="email-provider-key-hint">
                {account.maskedKeyHint}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('summary.healthCheck')}</dt>
              <dd className="font-medium text-foreground">
                {t(`healthStatus.${account.lastHealthCheckStatus}`)}
                {account.lastHealthCheckAt ? ` · ${dateTime(account.lastHealthCheckAt)}` : ''}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t('summary.webhookStatus')}</dt>
              <dd className="font-medium text-foreground">
                {account.webhookConfigured ? t('webhookConfigured') : t('webhookNotConfigured')}
              </dd>
            </div>
          </dl>

          {account.provider === 'ses' && (
            <dl className="grid gap-3 border-t border-border pt-3 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">{t('fields.sesRegion')}</dt>
                <dd className="font-mono text-foreground">{account.sesRegion ?? '-'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('fields.sesConfigurationSet')}</dt>
                <dd className="font-mono text-foreground">{account.sesConfigurationSet ?? '-'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('fields.sesSnsTopicArn')}</dt>
                <dd className="break-all font-mono text-foreground">{account.sesSnsTopicArn ?? '-'}</dd>
              </div>
            </dl>
          )}

          {account.provider === 'postmark' && (
            <dl className="grid gap-3 border-t border-border pt-3 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">{t('fields.postmarkMessageStream')}</dt>
                <dd className="font-mono text-foreground">{account.postmarkMessageStream ?? 'outbound'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('fields.postmarkBroadcastStream')}</dt>
                <dd className="font-mono text-foreground">{account.postmarkBroadcastStream ?? 'broadcast'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('fields.postmarkWebhookHeader')}</dt>
                <dd className="font-mono text-foreground">
                  {account.postmarkWebhookSecretHeader ?? 'x-postmark-webhook-secret'}
                </dd>
              </div>
            </dl>
          )}

          {webhookDisplayUrl && (
            <div className="space-y-1.5 border-t border-border pt-3">
              <label htmlFor={`${baseId}-webhook-url`} className="block text-xs font-medium text-foreground">
                {t('webhookUrlLabel')}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id={`${baseId}-webhook-url`}
                  type="text"
                  readOnly
                  value={webhookDisplayUrl}
                  className="min-w-0 flex-1 font-mono text-xs"
                  data-testid="email-provider-webhook-url"
                />
                <Button
                  type="button"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  onClick={copyWebhookUrl}
                  data-testid="email-provider-copy-webhook-btn"
                >
                  {copiedWebhook ? t('copiedButton') : t('copyWebhookButton')}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">{t('webhookUrlHint')}</p>
            </div>
          )}

          {data.canManage ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <Button
                type="button"
                variant="outline"
                className={TOUCH_BUTTON}
                disabled={busy}
                onClick={onTest}
                data-testid="email-provider-test-btn"
              >
                {testing ? t('testingButton') : t('testButton')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className={TOUCH_BUTTON}
                disabled={busy}
                onClick={openEditor}
                data-testid="email-provider-edit-btn"
              >
                {t('editButton')}
              </Button>
              <ConfirmDialog
                title={t('disconnectDialogTitle')}
                description={t('disconnectDialogBody')}
                confirm={t('disconnectConfirm')}
                cancel={t('cancelButton')}
                destructive
                disabled={busy}
                onConfirm={onDisconnect}
                render={
                  <Button
                    type="button"
                    variant="destructive"
                    className={TOUCH_BUTTON}
                    data-testid="email-provider-disconnect-btn"
                  />
                }
              >
                {disconnecting ? t('disconnectingButton') : t('disconnectButton')}
              </ConfirmDialog>
            </div>
          ) : (
            <p className="border-t border-border pt-3 text-xs text-muted-foreground" data-testid="email-provider-owner-only-note">
              {t('ownerOnlyNote')}
            </p>
          )}

          {testError && !isStepUpRequired(testError) ? <ErrorText>{errorMessage(testError)}</ErrorText> : null}
          {disconnectError && !isStepUpRequired(disconnectError) ? <ErrorText>{errorMessage(disconnectError)}</ErrorText> : null}
        </div>
      )}

      {editing && data.canManage && (
        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-lg border border-border bg-card p-4"
          data-testid="email-provider-form"
        >
          <p className="text-xs text-muted-foreground">{t('mfaSecurityNote')}</p>

          <Field id={`${baseId}-provider`} label={t('fields.provider')}>
            {(control) => (
              <NativeSelect
                {...control}
                value={provider}
                onChange={(e) => setProvider(e.target.value as EmailByoProvider)}
                disabled={saving}
                data-testid="email-provider-select"
              >
                {EMAIL_BYO_PROVIDERS.map((item) => (
                  <NativeSelectOption key={item} value={item}>
                    {providerDisplayName(t, item)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>

          {provider === 'resend' && (
            <div className="space-y-3">
              <Field
                id={`${baseId}-resend-key`}
                label={t('fields.resendApiKey')}
                hint={isUpdatingSameProvider ? t('keepSecretHint', { hint: account.maskedKeyHint }) : t('fields.resendApiKeyHint')}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={resendApiKey}
                    onChange={(e) => setResendApiKey(e.target.value)}
                    placeholder="re_..."
                    required={!isUpdatingSameProvider}
                    disabled={saving}
                    data-testid="email-provider-resend-api-key"
                  />
                )}
              </Field>
              <Field
                id={`${baseId}-resend-webhook`}
                label={t('fields.resendWebhookSecret')}
                hint={t('fields.resendWebhookSecretHint')}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={resendWebhookSecret}
                    onChange={(e) => setResendWebhookSecret(e.target.value)}
                    placeholder="whsec_..."
                    disabled={saving || clearResendWebhookSecret}
                    data-testid="email-provider-resend-webhook-secret"
                  />
                )}
              </Field>
              {isUpdatingSameProvider && account.webhookConfigured && (
                <label className="flex min-h-[44px] items-center gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={clearResendWebhookSecret}
                    onCheckedChange={(checked) => {
                      const next = checked === true;
                      setClearResendWebhookSecret(next);
                      if (next) setResendWebhookSecret('');
                    }}
                    disabled={saving}
                  />
                  <span>{t('fields.clearWebhookSecret')}</span>
                </label>
              )}
            </div>
          )}

          {provider === 'ses' && (
            <div className="space-y-3">
              <Field id={`${baseId}-ses-region`} label={t('fields.sesRegion')}>
                {(control) => (
                  <NativeSelect
                    {...control}
                    value={sesRegion}
                    onChange={(e) => setSesRegion(e.target.value as EmailProviderSesRegion)}
                    disabled={saving}
                    data-testid="email-provider-ses-region"
                  >
                    {EMAIL_PROVIDER_SES_REGIONS.map((region) => (
                      <NativeSelectOption key={region} value={region}>
                        {region}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  id={`${baseId}-ses-access`}
                  label={t('fields.sesAccessKeyId')}
                  hint={isUpdatingSameProvider ? t('keepSecretHint', { hint: account.maskedKeyHint }) : undefined}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={sesAccessKeyId}
                      onChange={(e) => setSesAccessKeyId(e.target.value)}
                      placeholder="AKIA..."
                      required={!isUpdatingSameProvider}
                      disabled={saving}
                      data-testid="email-provider-ses-access-key"
                    />
                  )}
                </Field>
                <Field
                  id={`${baseId}-ses-secret`}
                  label={t('fields.sesSecretAccessKey')}
                  hint={isUpdatingSameProvider ? t('keepSecretOnlyHint') : undefined}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={sesSecretAccessKey}
                      onChange={(e) => setSesSecretAccessKey(e.target.value)}
                      required={!isUpdatingSameProvider}
                      disabled={saving}
                      data-testid="email-provider-ses-secret-key"
                    />
                  )}
                </Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  id={`${baseId}-ses-config-set`}
                  label={t('fields.sesConfigurationSet')}
                  hint={t('fields.optionalHint')}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="text"
                      value={sesConfigurationSet}
                      onChange={(e) => setSesConfigurationSet(e.target.value)}
                      placeholder="my-config-set"
                      disabled={saving}
                      data-testid="email-provider-ses-config-set"
                    />
                  )}
                </Field>
                <Field
                  id={`${baseId}-ses-sns-arn`}
                  label={t('fields.sesSnsTopicArn')}
                  hint={t('fields.sesSnsTopicArnHint')}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="text"
                      value={sesSnsTopicArn}
                      onChange={(e) => setSesSnsTopicArn(e.target.value)}
                      placeholder={`arn:aws:sns:${sesRegion}:123456789012:ses-events`}
                      disabled={saving}
                      data-testid="email-provider-ses-sns-arn"
                    />
                  )}
                </Field>
              </div>
            </div>
          )}

          {provider === 'postmark' && (
            <div className="space-y-3">
              <Field
                id={`${baseId}-pm-token`}
                label={t('fields.postmarkServerToken')}
                hint={isUpdatingSameProvider ? t('keepSecretHint', { hint: account.maskedKeyHint }) : undefined}
              >
                {(control) => (
                  <Input
                    {...control}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={postmarkServerToken}
                    onChange={(e) => setPostmarkServerToken(e.target.value)}
                    required={!isUpdatingSameProvider}
                    disabled={saving}
                    data-testid="email-provider-postmark-token"
                  />
                )}
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  id={`${baseId}-pm-stream`}
                  label={t('fields.postmarkMessageStream')}
                  hint={t('fields.optionalHint')}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="text"
                      value={postmarkMessageStream}
                      onChange={(e) => setPostmarkMessageStream(e.target.value)}
                      placeholder="outbound"
                      disabled={saving}
                    />
                  )}
                </Field>
                <Field
                  id={`${baseId}-pm-bstream`}
                  label={t('fields.postmarkBroadcastStream')}
                  hint={t('fields.optionalHint')}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="text"
                      value={postmarkBroadcastStream}
                      onChange={(e) => setPostmarkBroadcastStream(e.target.value)}
                      placeholder="broadcast"
                      disabled={saving}
                    />
                  )}
                </Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  id={`${baseId}-pm-wh-header`}
                  label={t('fields.postmarkWebhookHeader')}
                  hint={t('fields.optionalHint')}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="text"
                      value={postmarkWebhookSecretHeader}
                      onChange={(e) => setPostmarkWebhookSecretHeader(e.target.value)}
                      placeholder="x-postmark-webhook-secret"
                      disabled={saving}
                    />
                  )}
                </Field>
                <Field
                  id={`${baseId}-pm-wh-secret`}
                  label={t('fields.postmarkWebhookSecret')}
                  hint={t('fields.optionalHint')}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={postmarkWebhookSecret}
                      onChange={(e) => setPostmarkWebhookSecret(e.target.value)}
                      disabled={saving || clearPostmarkWebhookSecret}
                    />
                  )}
                </Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  id={`${baseId}-pm-basic-user`}
                  label={t('fields.postmarkWebhookUsername')}
                  hint={t('fields.optionalHint')}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="text"
                      autoComplete="off"
                      value={postmarkWebhookUsername}
                      onChange={(e) => setPostmarkWebhookUsername(e.target.value)}
                      disabled={saving || clearPostmarkWebhookBasicAuth}
                    />
                  )}
                </Field>
                <Field
                  id={`${baseId}-pm-basic-pass`}
                  label={t('fields.postmarkWebhookPassword')}
                  hint={t('fields.optionalHint')}
                >
                  {(control) => (
                    <Input
                      {...control}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={postmarkWebhookPassword}
                      onChange={(e) => setPostmarkWebhookPassword(e.target.value)}
                      disabled={saving || clearPostmarkWebhookBasicAuth}
                    />
                  )}
                </Field>
              </div>
              {isUpdatingSameProvider && account.webhookConfigured && (
                <div className="flex flex-wrap gap-4">
                  <label className="flex min-h-[44px] items-center gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={clearPostmarkWebhookSecret}
                      onCheckedChange={(checked) => {
                        const next = checked === true;
                        setClearPostmarkWebhookSecret(next);
                        if (next) setPostmarkWebhookSecret('');
                      }}
                      disabled={saving}
                    />
                    <span>{t('fields.clearWebhookSecret')}</span>
                  </label>
                  <label className="flex min-h-[44px] items-center gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={clearPostmarkWebhookBasicAuth}
                      onCheckedChange={(checked) => {
                        const next = checked === true;
                        setClearPostmarkWebhookBasicAuth(next);
                        if (next) {
                          setPostmarkWebhookUsername('');
                          setPostmarkWebhookPassword('');
                        }
                      }}
                      disabled={saving}
                    />
                    <span>{t('fields.clearWebhookBasicAuth')}</span>
                  </label>
                </div>
              )}
            </div>
          )}

          {saveError && !isStepUpRequired(saveError) ? <ErrorText>{errorMessage(saveError)}</ErrorText> : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              className={TOUCH_BUTTON}
              disabled={saving}
              data-testid="email-provider-save-btn"
            >
              {saving ? t('savingButton') : t('saveButton')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={TOUCH_BUTTON}
              disabled={saving}
              onClick={() => {
                onResetErrors?.();
                setEditing(false);
              }}
              data-testid="email-provider-cancel-btn"
            >
              {t('cancelButton')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

export function EmailProviderSettingsCard({ onProviderChanged }: { onProviderChanged?: () => void } = {}) {
  const t = useTranslations('email.provider');
  const query = useQuery(orpc.email.providerGet.queryOptions());
  const [stepUpAction, setStepUpAction] = useState<EmailProviderStepUpAction | null>(null);

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.email.providerGet.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.email.deliverabilityHealth.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.email.domains.key() }),
    ]);
  };

  const configure = useMutation(
    orpc.email.providerConfigure.mutationOptions({
      onSuccess: async () => {
        setStepUpAction(null);
        toast(t('savedToast'));
        onProviderChanged?.();
        await invalidate();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('save');
        }
      },
    }),
  );

  const testConn = useMutation(
    orpc.email.providerTest.mutationOptions({
      onSuccess: async (res) => {
        setStepUpAction(null);
        toast(res.ok ? t('testOkToast') : t('testFailedToast', { code: res.code }));
        await invalidate();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('test');
        }
      },
    }),
  );

  const disconnect = useMutation(
    orpc.email.providerDisconnect.mutationOptions({
      onSuccess: async () => {
        setStepUpAction(null);
        toast(t('disconnectedToast'));
        onProviderChanged?.();
        await invalidate();
      },
      onError: (err) => {
        if (isStepUpRequired(err)) {
          setStepUpAction('disconnect');
        }
      },
    }),
  );

  const handleResetErrors = () => {
    setStepUpAction(null);
    configure.reset();
    testConn.reset();
    disconnect.reset();
  };

  const handleStepUpVerified = () => {
    const action = stepUpAction;
    setStepUpAction(null);
    if (action === 'save' && configure.variables) {
      configure.mutate(configure.variables);
    } else if (action === 'test' && testConn.variables) {
      testConn.mutate(testConn.variables);
    } else if (action === 'disconnect' && disconnect.variables) {
      disconnect.mutate(disconnect.variables);
    }
  };

  if (query.isError) {
    return <ErrorText>{errorMessage(query.error)}</ErrorText>;
  }
  if (!query.data) {
    return <CardSkeleton />;
  }

  return (
    <EmailProviderSettingsView
      key={`${query.data.mode}:${query.data.account?.id ?? 'none'}:${query.data.account?.updatedAt ?? ''}`}
      data={query.data}
      saving={configure.isPending}
      testing={testConn.isPending}
      disconnecting={disconnect.isPending}
      saveError={configure.error}
      testError={testConn.error}
      disconnectError={disconnect.error}
      stepUpAction={stepUpAction}
      onStepUpVerified={handleStepUpVerified}
      onStepUpCancel={handleResetErrors}
      onResetErrors={handleResetErrors}
      onSave={(input) => configure.mutate(input)}
      onTest={() => testConn.mutate({ idempotencyKey: crypto.randomUUID() })}
      onDisconnect={() => disconnect.mutate({ idempotencyKey: crypto.randomUUID() })}
    />
  );
}
