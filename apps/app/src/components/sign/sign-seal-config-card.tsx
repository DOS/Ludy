// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in BYO PDF Document Sealing certificate settings card (Wave 37D Slice 106, #11286).
// Supports $0 self-signed default, PKCS#12 (.p12/.pfx or PEM key+cert), and CSC Cloud HSM API (SSL.com eSigner / Certum).
// Shows expiry countdown warning (<= 30 days) and optional metered Vy plain-Vietnamese seal explainer (100% AI-off parity).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type ChangeEvent, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  SignSealConfigDisableInput,
  SignSealConfigExplainResult,
  SignSealConfigUpsertInput,
  SignSealMode,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { StepUpPrompt } from '../two-factor.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface SignSealConfigCardProps {
  slug?: string | null | undefined;
  role: string | null | undefined;
}

export function canManageSignSealConfig(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read PKCS#12 file'));
    reader.readAsDataURL(file);
  });
}

export function SignSealConfigCard({ slug, role }: SignSealConfigCardProps) {
  const t = useTranslations('sign.sealConfig');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const idPrefix = useId();
  const canEdit = canManageSignSealConfig(role);
  const aiAvailability = useAiAvailability('sign');

  const getOpts = orpc.sign?.sealConfig?.get?.queryOptions({ input: {} });
  const configQuery = useQuery({
    queryKey: getOpts?.queryKey ?? ['sign.seal_config.get.unavailable'],
    queryFn: getOpts?.queryFn ?? (async () => null),
    enabled: Boolean(getOpts),
  });
  const data = configQuery.data;

  const [modeDraft, setModeDraft] = useState<SignSealMode | undefined>(undefined);
  const [enabledDraft, setEnabledDraft] = useState<boolean | undefined>(undefined);
  const [labelDraft, setLabelDraft] = useState<string | undefined>(undefined);
  const [pkcs12Base64, setPkcs12Base64] = useState<string>('');
  const [pkcs12Filename, setPkcs12Filename] = useState<string>('');
  const [pkcs12Passphrase, setPkcs12Passphrase] = useState<string>('');
  const [certPem, setCertPem] = useState<string>('');
  const [privateKeyPem, setPrivateKeyPem] = useState<string>('');
  const [cscBaseUrlDraft, setCscBaseUrlDraft] = useState<string | undefined>(undefined);
  const [cscCredIdDraft, setCscCredIdDraft] = useState<string | undefined>(undefined);
  const [cscApiSecret, setCscApiSecret] = useState<string>('');
  const [clearCredential, setClearCredential] = useState<boolean>(false);
  const [pendingStepUpAction, setPendingStepUpAction] = useState<
    | { kind: 'upsert'; input: SignSealConfigUpsertInput }
    | { kind: 'disable'; input: SignSealConfigDisableInput }
    | null
  >(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [explanation, setExplanation] = useState<SignSealConfigExplainResult | null>(null);

  const invalidateConfig = () => {
    if (orpc.sign?.sealConfig?.get) {
      void queryClient.invalidateQueries({ queryKey: orpc.sign.sealConfig.get.queryKey({ input: {} }) });
    }
  };

  const upsertMutationOpts = orpc.sign?.sealConfig?.upsert?.mutationOptions({
    onSuccess: () => {
      setModeDraft(undefined);
      setEnabledDraft(undefined);
      setLabelDraft(undefined);
      setPkcs12Base64('');
      setPkcs12Filename('');
      setPkcs12Passphrase('');
      setCertPem('');
      setPrivateKeyPem('');
      setCscBaseUrlDraft(undefined);
      setCscCredIdDraft(undefined);
      setCscApiSecret('');
      setClearCredential(false);
      setPendingStepUpAction(null);
      setValidationError(null);
      invalidateConfig();
      toast(t('savedToast'));
    },
    onError: (err, variables) => {
      if (isStepUpRequired(err)) {
        setPendingStepUpAction({ kind: 'upsert', input: variables });
      }
    },
  });
  const upsertMutation = useMutation(
    upsertMutationOpts ?? {
      mutationFn: async (_input: SignSealConfigUpsertInput) => {
        throw new Error('sign.seal_config.upsert unavailable');
      },
    },
  );

  const disableMutationOpts = orpc.sign?.sealConfig?.disable?.mutationOptions({
    onSuccess: () => {
      setModeDraft(undefined);
      setEnabledDraft(undefined);
      setPendingStepUpAction(null);
      setValidationError(null);
      invalidateConfig();
      toast(t('disabledToast'));
    },
    onError: (err, variables) => {
      if (isStepUpRequired(err)) {
        setPendingStepUpAction({ kind: 'disable', input: variables });
      }
    },
  });
  const disableMutation = useMutation(
    disableMutationOpts ?? {
      mutationFn: async (_input: SignSealConfigDisableInput) => {
        throw new Error('sign.seal_config.disable unavailable');
      },
    },
  );

  const explainMutationOpts = orpc.sign?.sealConfig?.explain?.mutationOptions({
    onSuccess: (result) => {
      setExplanation(result);
    },
  });
  const explainMutation = useMutation(
    explainMutationOpts ?? {
      mutationFn: async (_input: { language?: 'vi' | 'en' }) => {
        throw new Error('sign.seal_config.explain unavailable');
      },
    },
  );

  if (configQuery.isPending) {
    return (
      <Card data-testid="sign-seal-config-card" data-slug={slug ?? ''}>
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

  if (configQuery.error || !data) {
    return (
      <Card data-testid="sign-seal-config-card" data-slug={slug ?? ''}>
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ErrorText>{errorMessage(configQuery.error)}</ErrorText>
        </CardContent>
      </Card>
    );
  }

  const mode = modeDraft ?? data.mode;
  const enabled = enabledDraft ?? data.enabled;
  const label = labelDraft ?? (data.label ?? '');
  const cscBaseUrl = cscBaseUrlDraft ?? (data.cscBaseUrl ?? '');
  const cscCredId = cscCredIdDraft ?? (data.cscCredentialId ?? '');

  const handlePkcs12FileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      setPkcs12Base64('');
      setPkcs12Filename('');
      return;
    }
    if (file.size > 131_072) {
      setValidationError(t('fileTooLarge'));
      return;
    }
    try {
      const b64 = await readFileAsBase64(file);
      setPkcs12Base64(b64);
      setPkcs12Filename(file.name);
      setValidationError(null);
    } catch {
      setValidationError(t('fileReadError'));
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canEdit) return;
    setValidationError(null);

    if (mode === 'csc' && cscBaseUrl.trim() && !cscBaseUrl.trim().startsWith('https://')) {
      setValidationError(t('cscHttpsError'));
      return;
    }

    const payload: SignSealConfigUpsertInput = {
      mode,
      enabled: mode === 'self_signed' ? false : enabled,
      label: label.trim() ? label.trim() : null,
      ...(mode === 'pkcs12' && pkcs12Base64 ? { pkcs12Base64 } : {}),
      ...(mode === 'pkcs12' && pkcs12Passphrase ? { pkcs12Passphrase } : {}),
      ...(mode !== 'self_signed' && certPem.trim() ? { certPem: certPem.trim() } : {}),
      ...(mode === 'pkcs12' && privateKeyPem.trim() ? { privateKeyPem: privateKeyPem.trim() } : {}),
      ...(mode === 'csc' ? { cscBaseUrl: cscBaseUrl.trim() ? cscBaseUrl.trim() : null } : {}),
      ...(mode === 'csc' ? { cscCredentialId: cscCredId.trim() ? cscCredId.trim() : null } : {}),
      ...(mode === 'csc' && cscApiSecret.trim() ? { cscApiSecret: cscApiSecret.trim() } : {}),
      ...(clearCredential ? { clearCredential: true } : {}),
    };

    upsertMutation.mutate(payload);
  };

  const statusBadgeVariant =
    data.enabled && data.mode !== 'self_signed'
      ? data.expiryStatus === 'expired'
        ? 'destructive'
        : 'default'
      : 'secondary';

  const statusBadgeText =
    data.enabled && data.mode !== 'self_signed'
      ? data.mode === 'pkcs12'
        ? t('badgePkcs12Active')
        : t('badgeCscActive')
      : t('badgeSelfSigned');

  return (
    <Card data-testid="sign-seal-config-card" data-slug={slug ?? ''}>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <CardTitle>{t('title')}</CardTitle>
            <CardDescription>{t('description')}</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={statusBadgeVariant} data-testid="sign-seal-status-badge">
              {statusBadgeText}
            </Badge>
            {data.expiryStatus === 'expiring_soon' && data.daysUntilExpiry !== null ? (
              <Badge variant="outline" data-testid="sign-seal-expiry-warning-badge">
                {t('expiringSoonBadge', { days: String(data.daysUntilExpiry) })}
              </Badge>
            ) : null}
            {data.expiryStatus === 'expired' ? (
              <Badge variant="destructive" data-testid="sign-seal-expired-badge">
                {t('expiredBadge')}
              </Badge>
            ) : null}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        {data.expiryStatus === 'expiring_soon' && data.daysUntilExpiry !== null ? (
          <Alert role="status" data-testid="sign-seal-expiry-alert">
            <AlertDescription>
              {t('expiringSoonAlert', { days: String(data.daysUntilExpiry) })}
            </AlertDescription>
          </Alert>
        ) : null}

        {data.expiryStatus === 'expired' ? (
          <Alert variant="destructive" role="alert" data-testid="sign-seal-expired-alert">
            <AlertDescription>{t('expiredAlert')}</AlertDescription>
          </Alert>
        ) : null}

        {data.certSubject || data.certIssuer || data.certValidUntil ? (
          <div
            className="grid gap-2 rounded-lg border border-border bg-muted/30 p-3 text-xs sm:grid-cols-2"
            data-testid="sign-seal-cert-metadata"
          >
            {data.certSubject ? (
              <div className="min-w-0 break-words">
                <span className="font-medium text-foreground">{t('certSubjectLabel')}: </span>
                <span className="text-muted-foreground">{data.certSubject}</span>
              </div>
            ) : null}
            {data.certIssuer ? (
              <div className="min-w-0 break-words">
                <span className="font-medium text-foreground">{t('certIssuerLabel')}: </span>
                <span className="text-muted-foreground">{data.certIssuer}</span>
              </div>
            ) : null}
            {data.certSerial ? (
              <div className="min-w-0 break-all">
                <span className="font-medium text-foreground">{t('certSerialLabel')}: </span>
                <span className="text-muted-foreground">{data.certSerial}</span>
              </div>
            ) : null}
            {data.certValidUntil ? (
              <div>
                <span className="font-medium text-foreground">{t('certValidUntilLabel')}: </span>
                <span className="text-muted-foreground">{data.certValidUntil.slice(0, 10)}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <AiActionButton
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            aiModule="sign"
            loading={explainMutation.isPending}
            onClick={() => explainMutation.mutate({ language })}
            data-testid="sign-seal-vy-explain-btn"
          >
            {t('vyExplainButton')}
          </AiActionButton>
          {aiAvailability.status === 'off' ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11"
              loading={explainMutation.isPending}
              onClick={() => explainMutation.mutate({ language })}
              data-testid="sign-seal-deterministic-guide-btn"
            >
              {t('offlineGuideButton')}
            </Button>
          ) : null}
        </div>

        {explainMutation.error ? (
          <ErrorText>{errorMessage(explainMutation.error)}</ErrorText>
        ) : null}

        {explanation ? (
          <div
            className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm"
            data-testid="sign-seal-explanation-panel"
          >
            <p className="font-medium text-foreground">{explanation.summary}</p>
            <p className="text-xs text-muted-foreground">{explanation.adobeTrustStatus}</p>
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {explanation.renewalSteps.map((step, idx) => (
                <li key={idx}>{step}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {pendingStepUpAction ? (
          <StepUpPrompt
            action={t('stepUpReason')}
            onVerified={() => {
              const retry = pendingStepUpAction;
              setPendingStepUpAction(null);
              if (retry.kind === 'upsert') {
                upsertMutation.mutate(retry.input);
              } else {
                disableMutation.mutate(retry.input);
              }
            }}
            onCancel={() => setPendingStepUpAction(null)}
          />
        ) : null}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-mode`}>{t('modeLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-mode`}
                value={mode}
                disabled={!canEdit}
                className="min-h-11 w-full [&_select]:min-h-11"
                onChange={(e) => setModeDraft(e.target.value as SignSealMode)}
                data-testid="sign-seal-mode-select"
              >
                <NativeSelectOption value="self_signed">{t('modeSelfSigned')}</NativeSelectOption>
                <NativeSelectOption value="pkcs12">{t('modePkcs12')}</NativeSelectOption>
                <NativeSelectOption value="csc">{t('modeCsc')}</NativeSelectOption>
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-label`}>{t('labelField')}</Label>
              <Input
                id={`${idPrefix}-label`}
                className="min-h-11"
                disabled={!canEdit}
                placeholder={t('labelPlaceholder')}
                value={label}
                onChange={(e) => setLabelDraft(e.target.value)}
                data-testid="sign-seal-label-input"
              />
            </div>
          </div>

          {mode !== 'self_signed' ? (
            <div className="flex min-h-11 items-center gap-3">
              <Checkbox
                id={`${idPrefix}-enabled`}
                checked={enabled}
                disabled={!canEdit}
                onCheckedChange={(checked) => setEnabledDraft(checked === true)}
                data-testid="sign-seal-enabled-toggle"
              />
              <Label htmlFor={`${idPrefix}-enabled`} className="cursor-pointer font-medium">
                {t('enableByoLabel')}
              </Label>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('selfSignedNote')}</p>
          )}

          {mode === 'pkcs12' && canEdit ? (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-p12-file`}>{t('pkcs12FileLabel')}</Label>
                <Input
                  id={`${idPrefix}-p12-file`}
                  type="file"
                  accept=".p12,.pfx,application/x-pkcs12"
                  className="min-h-11"
                  onChange={(e) => void handlePkcs12FileChange(e)}
                  data-testid="sign-seal-p12-input"
                />
                {pkcs12Filename ? (
                  <p className="text-xs text-muted-foreground">{pkcs12Filename}</p>
                ) : data.credentialConfigured && data.credentialHint ? (
                  <p className="text-xs text-muted-foreground">
                    {t('storedCredentialHint', { hint: data.credentialHint })}
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-p12-pass`}>{t('pkcs12PassphraseLabel')}</Label>
                <Input
                  id={`${idPrefix}-p12-pass`}
                  type="password"
                  autoComplete="new-password"
                  className="min-h-11"
                  value={pkcs12Passphrase}
                  onChange={(e) => setPkcs12Passphrase(e.target.value)}
                  data-testid="sign-seal-p12-passphrase"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-cert-pem`}>{t('certPemLabel')}</Label>
                <Textarea
                  id={`${idPrefix}-cert-pem`}
                  rows={3}
                  className="min-h-20 font-mono text-xs"
                  placeholder="-----BEGIN CERTIFICATE-----"
                  value={certPem}
                  onChange={(e) => setCertPem(e.target.value)}
                  data-testid="sign-seal-cert-pem"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-key-pem`}>{t('privateKeyPemLabel')}</Label>
                <Textarea
                  id={`${idPrefix}-key-pem`}
                  rows={3}
                  className="min-h-20 font-mono text-xs"
                  placeholder="PKCS#8 PEM"
                  value={privateKeyPem}
                  onChange={(e) => setPrivateKeyPem(e.target.value)}
                  data-testid="sign-seal-key-pem"
                />
              </div>
            </div>
          ) : null}

          {mode === 'csc' && canEdit ? (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-csc-url`}>{t('cscBaseUrlLabel')}</Label>
                  <Input
                    id={`${idPrefix}-csc-url`}
                    className="min-h-11"
                    placeholder="https://cs-try.ssl.com"
                    value={cscBaseUrl}
                    aria-invalid={validationError === t('cscHttpsError') || undefined}
                    aria-describedby={validationError === t('cscHttpsError') ? `${idPrefix}-validation-error` : undefined}
                    onChange={(e) => setCscBaseUrlDraft(e.target.value)}
                    data-testid="sign-seal-csc-url"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-csc-cred-id`}>{t('cscCredentialIdLabel')}</Label>
                  <Input
                    id={`${idPrefix}-csc-cred-id`}
                    className="min-h-11"
                    value={cscCredId}
                    onChange={(e) => setCscCredIdDraft(e.target.value)}
                    data-testid="sign-seal-csc-cred-id"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-csc-secret`}>{t('cscApiSecretLabel')}</Label>
                <Input
                  id={`${idPrefix}-csc-secret`}
                  type="password"
                  autoComplete="new-password"
                  className="min-h-11"
                  value={cscApiSecret}
                  onChange={(e) => setCscApiSecret(e.target.value)}
                  data-testid="sign-seal-csc-secret"
                />
                {data.credentialConfigured && data.credentialHint ? (
                  <p className="text-xs text-muted-foreground">
                    {t('storedCredentialHint', { hint: data.credentialHint })}
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-csc-cert-pem`}>{t('certPemLabel')}</Label>
                <Textarea
                  id={`${idPrefix}-csc-cert-pem`}
                  rows={3}
                  className="min-h-20 font-mono text-xs"
                  placeholder="-----BEGIN CERTIFICATE-----"
                  value={certPem}
                  onChange={(e) => setCertPem(e.target.value)}
                  data-testid="sign-seal-csc-cert-pem"
                />
              </div>
            </div>
          ) : null}

          {canEdit && data.credentialConfigured && mode !== 'self_signed' ? (
            <div className="flex min-h-11 items-center gap-3">
              <Checkbox
                id={`${idPrefix}-clear-cred`}
                checked={clearCredential}
                onCheckedChange={(checked) => setClearCredential(checked === true)}
                data-testid="sign-seal-clear-cred"
              />
              <Label htmlFor={`${idPrefix}-clear-cred`} className="cursor-pointer text-xs">
                {t('clearCredentialLabel')}
              </Label>
            </div>
          ) : null}

          {validationError ? <ErrorText id={`${idPrefix}-validation-error`}>{validationError}</ErrorText> : null}
          {upsertMutation.error && !isStepUpRequired(upsertMutation.error) ? (
            <ErrorText>{errorMessage(upsertMutation.error)}</ErrorText>
          ) : null}
          {disableMutation.error && !isStepUpRequired(disableMutation.error) ? (
            <ErrorText>{errorMessage(disableMutation.error)}</ErrorText>
          ) : null}

          {canEdit ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                size="sm"
                className="min-h-11"
                loading={upsertMutation.isPending}
                data-testid="sign-seal-save-btn"
              >
                {t('saveButton')}
              </Button>
              {data.enabled && data.mode !== 'self_signed' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  loading={disableMutation.isPending}
                  onClick={() => disableMutation.mutate({ clearCredential: false })}
                  data-testid="sign-seal-disable-btn"
                >
                  {t('disableButton')}
                </Button>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('readOnlyNote')}</p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
