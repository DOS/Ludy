// SPDX-License-Identifier: AGPL-3.0-only
// eSign settings (/$slug/sign/settings, #3554, #3817):
//   1. CA digital signature settings (offline Sandbox PAdES for owners/admins, read-only status for members/viewers,
//      and Vietnamese public CA providers gated behind #62 legal review).
//   2. Member-private saved signature & initials profile (author-only RLS) and corporate/title PNG stamps.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { SIGN_EMBED_ORIGINS_MAX, normalizeSignEmbedOrigin, type SignBrandingSaveInput } from '@ludy/kernel-contract';
import { AiActionButton } from '../components/ai-action-button.tsx';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { PersonalCaWalkthrough } from '../components/sign/personal-ca-walkthrough.tsx';
import { PlaybookRulesCard } from '../components/sign/playbook-rules-card.tsx';
import { SignApprovalThresholdCard } from '../components/sign/sign-approval-threshold-card.tsx';
import { SignBrandingCard } from '../components/sign/sign-branding-card.tsx';
import { SignDepositProfileSettingsCard } from '../components/sign/sign-deposit-profile-card.tsx';
import { SignMessagingSettingsCard } from '../components/sign/sign-messaging-settings-card.tsx';
import { SignTemplateCatalogSettingsCard } from '../components/sign/sign-template-catalog-settings-card.tsx';
import { SignReminderSettingsCard } from '../components/sign/sign-reminder-settings-card.tsx';
import { SignReminderTemplatesCard } from '../components/sign/sign-reminder-templates-card.tsx';
import { SignSealConfigCard } from '../components/sign/sign-seal-config-card.tsx';
import { SignSettingsReadinessBar } from '../components/sign/sign-settings-readiness-bar.tsx';
import { SignaturePadModal } from '../components/sign/signature-pad-modal.tsx';
import { SignWebhooksSection } from '../components/sign/sign-webhooks-card.tsx';
import { SignDeveloperQuickstartCard } from '../components/sign-developer-quickstart.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { Empty, ErrorText, ListSkeleton, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import {
  signApi,
  type SignApiKeyRecord,
  type SignApiKeyScope,
  type SignCaConnectionRecord,
  type SignCaCredentialsInput,
  type SignCaProvider,
  type SignCaSettingsResult,
  type SignMemberSignatureItem,
  type SignOrgStampItem,
} from '../lib/sign-api.ts';
import {
  SIGNATURE_CAPTION_MAX_CHARS,
  sanitizeSignatureCaption,
} from '../features/sign/signature-caption.ts';
import {
  SIGNATURE_PHOTO_ACCEPT,
  cleanupSignatureOrStampImageFile,
  inspectPngDataUrlMetrics,
  rawBase64ToPngDataUrl,
  readPngFileAsDataUrl,
  stampTextToPngDataUrl,
  stripPngDataUrlPrefix,
  type SignatureImageMetrics,
} from '../lib/sign-signature.ts';
import {
  SIGN_SETTINGS_TAB_ID_BY_KIND,
  buildSignSettingsReadiness,
  groupSignSettingsNav,
  type SignSettingsNavItem,
  type SignSettingsTabKind,
} from '../lib/sign-settings-readiness.ts';
import { toast } from '../lib/toast.ts';

export const PUBLIC_CA_PROVIDERS: readonly Exclude<SignCaProvider, 'sandbox'>[] = [
  'vnpt_smartca',
  'viettel_mysign',
  'misa_wesign',
];

export function canManageSignCa(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export interface LiveProviderFormState {
  label: string;
  certRef: string;
  spId: string;
  spPassword: string;
  clientId: string;
  clientSecret: string;
  clientKey: string;
  userId: string;
  profileId: string;
  serialNumber: string;
  username: string;
  password: string;
  taxCode: string;
  baseUrl: string;
}

function emptyLiveForm(label: string, certRef: string): LiveProviderFormState {
  return {
    label,
    certRef,
    spId: '',
    spPassword: '',
    clientId: '',
    clientSecret: '',
    clientKey: '',
    userId: '',
    profileId: '',
    serialNumber: '',
    username: '',
    password: '',
    taxCode: '',
    baseUrl: '',
  };
}

export function buildLiveCredentials(
  provider: Exclude<SignCaProvider, 'sandbox'>,
  form: LiveProviderFormState,
): SignCaCredentialsInput | null {
  const baseUrl = form.baseUrl.trim() || undefined;
  if (provider === 'vnpt_smartca') {
    if (!form.spId.trim() || !form.spPassword || !form.userId.trim()) return null;
    return {
      provider: 'vnpt_smartca',
      spId: form.spId.trim(),
      spPassword: form.spPassword,
      userId: form.userId.trim(),
      ...(form.serialNumber.trim() ? { serialNumber: form.serialNumber.trim() } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    };
  }
  if (provider === 'viettel_mysign') {
    if (!form.clientId.trim() || !form.clientSecret || !form.userId.trim() || !form.profileId.trim()) {
      return null;
    }
    return {
      provider: 'viettel_mysign',
      clientId: form.clientId.trim(),
      clientSecret: form.clientSecret,
      userId: form.userId.trim(),
      profileId: form.profileId.trim(),
      ...(baseUrl ? { baseUrl } : {}),
    };
  }
  if (!form.clientId.trim() || !form.clientKey || !form.username.trim() || !form.password) {
    return null;
  }
  return {
    provider: 'misa_wesign',
    clientId: form.clientId.trim(),
    clientKey: form.clientKey,
    username: form.username.trim(),
    password: form.password,
    ...(form.taxCode.trim() ? { taxCode: form.taxCode.trim() } : {}),
    ...(form.userId.trim() ? { userId: form.userId.trim() } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

export interface SignSettingsViewProps {
  role: string | null | undefined;
  settings: SignCaSettingsResult;
  scope?: 'org' | 'member';
  envelopesHref?: string | null | undefined;
  busyProvider?: SignCaProvider | null;
  onSaveSandbox?: (input: { label: string; certRef: string }) => void;
  onTestConnection?: (connectionId: string, provider: SignCaProvider) => void;
  onVerifyMisaOtp?: (connectionId: string, otp: string) => void;
  onDisableConnection?: (connectionId: string, provider: SignCaProvider) => void;
  onSaveLiveProvider?: (
    provider: Exclude<SignCaProvider, 'sandbox'>,
    input: { label: string; certRef: string; credentials: SignCaCredentialsInput },
  ) => void;
}

export function SignSettingsView({
  role,
  settings,
  scope = 'org',
  envelopesHref = null,
  busyProvider = null,
  onSaveSandbox,
  onTestConnection,
  onVerifyMisaOtp,
  onDisableConnection,
  onSaveLiveProvider,
}: SignSettingsViewProps) {
  const t = useTranslations('sign.ca');
  const f = useFormat();
  const isMemberScope = scope === 'member';
  const canEdit = isMemberScope ? Boolean(role && role !== 'viewer') : canManageSignCa(role);
  const idPrefix = isMemberScope ? 'member-ca' : 'ca';
  const testPrefix = isMemberScope ? 'sign-member-ca' : 'sign-ca';

  const byProvider = new Map<SignCaProvider, SignCaConnectionRecord>();
  for (const conn of settings.connections) {
    if (!byProvider.has(conn.provider)) {
      byProvider.set(conn.provider, conn);
    }
  }

  const sandboxConn = byProvider.get('sandbox') ?? null;
  const [sandboxLabel, setSandboxLabel] = useState(sandboxConn?.label ?? 'Sandbox PAdES');
  const [sandboxCertRef, setSandboxCertRef] = useState(sandboxConn?.certRef ?? 'sandbox-default');
  const [misaOtpCode, setMisaOtpCode] = useState('');

  useEffect(() => {
    if (sandboxConn) {
      setSandboxLabel(sandboxConn.label);
      setSandboxCertRef(sandboxConn.certRef);
    }
  }, [sandboxConn]);

  const [liveForms, setLiveForms] = useState<Record<Exclude<SignCaProvider, 'sandbox'>, LiveProviderFormState>>(() => ({
    vnpt_smartca: emptyLiveForm(
      byProvider.get('vnpt_smartca')?.label ?? 'VNPT SmartCA',
      byProvider.get('vnpt_smartca')?.certRef ?? 'vnpt-default',
    ),
    viettel_mysign: emptyLiveForm(
      byProvider.get('viettel_mysign')?.label ?? 'Viettel MySign',
      byProvider.get('viettel_mysign')?.certRef ?? 'viettel-default',
    ),
    misa_wesign: emptyLiveForm(
      byProvider.get('misa_wesign')?.label ?? 'MISA WeSign',
      byProvider.get('misa_wesign')?.certRef ?? 'misa-default',
    ),
  }));

  const updateLiveField = (
    provider: Exclude<SignCaProvider, 'sandbox'>,
    field: keyof LiveProviderFormState,
    value: string,
  ) => {
    setLiveForms((prev) => ({
      ...prev,
      [provider]: {
        ...prev[provider],
        [field]: value,
      },
    }));
  };

  return (
    <div className="space-y-6" data-testid={isMemberScope ? 'sign-member-ca-settings-section' : 'sign-settings-page'}>
      <div className="space-y-1">
        <h2 className="text-base font-semibold tracking-tight text-foreground">
          {isMemberScope ? t('memberTitle') : t('title')}
        </h2>
        <p className="text-sm text-muted-foreground">
          {isMemberScope ? t('memberSubtitle') : t('subtitle')}
        </p>
      </div>

      {!canEdit ? (
        <Alert data-testid={`${testPrefix}-readonly-banner`}>
          <AlertDescription>{isMemberScope ? t('memberReadOnlyNotice') : t('readOnlyNotice')}</AlertDescription>
        </Alert>
      ) : null}

      {isMemberScope ? (
        <PersonalCaWalkthrough
          sandboxConnection={sandboxConn}
          liveCaEnabled={settings.liveCaEnabled}
          canEdit={canEdit}
          busy={busyProvider === 'sandbox'}
          envelopesHref={envelopesHref}
          onEnableSandbox={
            onSaveSandbox
              ? () =>
                  onSaveSandbox({
                    label: sandboxLabel.trim() || 'Sandbox PAdES',
                    certRef: sandboxCertRef.trim() || 'sandbox-default',
                  })
              : undefined
          }
          onTestSandbox={
            onTestConnection ? (connectionId) => onTestConnection(connectionId, 'sandbox') : undefined
          }
        />
      ) : null}

      <Card data-testid={`${testPrefix}-sandbox-card`}>
        <CardHeader className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">{t('sandboxSectionTitle')}</CardTitle>
            <Badge
              variant={
                sandboxConn?.status === 'active'
                  ? 'success'
                  : sandboxConn?.status === 'disabled'
                    ? 'secondary'
                    : 'outline'
              }
              data-testid={`${testPrefix}-sandbox-status`}
            >
              {sandboxConn
                ? t(`connectionStatus.${sandboxConn.status}`)
                : t('connectionStatus.unconfigured')}
            </Badge>
          </div>
          <CardDescription>{t('sandboxDescription')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {sandboxConn?.lastTestState ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant={sandboxConn.lastTestState === 'works' ? 'success' : 'warning'}>
                {t(`testStates.${sandboxConn.lastTestState}`)}
              </Badge>
              {sandboxConn.lastTestedAt ? (
                <span>{t('lastTestedAt', { testedAt: f.dateTime(sandboxConn.lastTestedAt) })}</span>
              ) : null}
            </div>
          ) : null}

          {canEdit ? (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-sandbox-label`}>{t('labelField')}</Label>
                  <Input
                    id={`${idPrefix}-sandbox-label`}
                    value={sandboxLabel}
                    placeholder={t('labelPlaceholder')}
                    onChange={(e) => setSandboxLabel(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-sandbox-cert-ref`}>{t('certRefField')}</Label>
                  <Input
                    id={`${idPrefix}-sandbox-cert-ref`}
                    value={sandboxCertRef}
                    placeholder={t('certRefPlaceholder')}
                    onChange={(e) => setSandboxCertRef(e.target.value)}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 sm:min-h-9"
                  loading={busyProvider === 'sandbox'}
                  disabled={!sandboxLabel.trim()}
                  onClick={() =>
                    onSaveSandbox?.({
                      label: sandboxLabel.trim() || 'Sandbox PAdES',
                      certRef: sandboxCertRef.trim() || 'sandbox-default',
                    })
                  }
                  data-testid={`${testPrefix}-sandbox-save`}
                >
                  {sandboxConn?.status === 'active' ? t('saveButton') : t('enableSandboxButton')}
                </Button>

                {sandboxConn ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-9"
                    loading={busyProvider === 'sandbox'}
                    onClick={() => onTestConnection?.(sandboxConn.id, 'sandbox')}
                    data-testid={`${testPrefix}-sandbox-test`}
                  >
                    {t('testButton')}
                  </Button>
                ) : null}

                {sandboxConn?.status === 'active' ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-9"
                    loading={busyProvider === 'sandbox'}
                    onClick={() => onDisableConnection?.(sandboxConn.id, 'sandbox')}
                    data-testid={`${testPrefix}-sandbox-disable`}
                  >
                    {t('disableButton')}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : sandboxConn ? (
            <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
              <div>
                <span className="font-medium text-foreground">{t('labelField')}:</span> {sandboxConn.label}
              </div>
              <div>
                <span className="font-medium text-foreground">{t('certRefField')}:</span>{' '}
                <span className="font-mono">{sandboxConn.certRef}</span>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <div className="space-y-3">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold text-foreground">{t('publicCaSectionTitle')}</h2>
          <p className="text-xs text-muted-foreground">{t('publicCaDescription')}</p>
        </div>

        {!settings.liveCaEnabled ? (
          <Alert data-testid={`${testPrefix}-legal-gate-banner`}>
            <AlertDescription>{t('legalGateHint')}</AlertDescription>
          </Alert>
        ) : !settings.brokerAvailable && canEdit ? (
          <Alert data-testid={`${testPrefix}-broker-missing-banner`}>
            <AlertDescription>{t('brokerMissingNotice')}</AlertDescription>
          </Alert>
        ) : null}

        <div className="grid gap-4 md:grid-cols-3">
          {PUBLIC_CA_PROVIDERS.map((provider) => {
            const conn = byProvider.get(provider) ?? null;
            const form = liveForms[provider];
            const isBusy = busyProvider === provider;
            const builtCredentials = buildLiveCredentials(provider, form);

            return (
              <Card key={provider} data-testid={`${testPrefix}-provider-${provider}`}>
                <CardHeader className="space-y-1 pb-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="text-sm">{t(`providers.${provider}`)}</CardTitle>
                    {!settings.liveCaEnabled ? (
                      <Badge variant="brand" data-testid={`${testPrefix}-gated-badge-${provider}`}>
                        {t('legalGateBadge')}
                      </Badge>
                    ) : (
                      <Badge
                        variant={
                          conn?.status === 'active'
                            ? 'success'
                            : conn?.status === 'disabled'
                              ? 'secondary'
                              : 'outline'
                        }
                      >
                        {conn ? t(`connectionStatus.${conn.status}`) : t('connectionStatus.unconfigured')}
                      </Badge>
                    )}
                  </div>
                  <CardDescription className="text-xs">{t(`providerDescriptions.${provider}`)}</CardDescription>
                </CardHeader>

                {settings.liveCaEnabled ? (
                  <CardContent className="space-y-3 text-xs">
                    {conn?.lastTestState ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={conn.lastTestState === 'works' ? 'success' : 'warning'}>
                          {t(`testStates.${conn.lastTestState}`)}
                        </Badge>
                        {conn.lastTestedAt ? (
                          <span className="text-muted-foreground">
                            {t('lastTestedAt', { testedAt: f.dateTime(conn.lastTestedAt) })}
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    {canEdit ? (
                      <div className="space-y-2.5">
                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-${provider}-label`} className="text-xs">
                            {t('labelField')}
                          </Label>
                          <Input
                            id={`${idPrefix}-${provider}-label`}
                            value={form.label}
                            onChange={(e) => updateLiveField(provider, 'label', e.target.value)}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-${provider}-cert-ref`} className="text-xs">
                            {t('certRefField')}
                          </Label>
                          <Input
                            id={`${idPrefix}-${provider}-cert-ref`}
                            value={form.certRef}
                            onChange={(e) => updateLiveField(provider, 'certRef', e.target.value)}
                          />
                        </div>

                        {provider === 'vnpt_smartca' ? (
                          <>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-sp-id`} className="text-xs">
                                {t('spIdField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-sp-id`}
                                value={form.spId}
                                onChange={(e) => updateLiveField(provider, 'spId', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-sp-password`} className="text-xs">
                                {t('spPasswordField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-sp-password`}
                                type="password"
                                autoComplete="new-password"
                                value={form.spPassword}
                                onChange={(e) => updateLiveField(provider, 'spPassword', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-user-id`} className="text-xs">
                                {t('userIdField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-user-id`}
                                value={form.userId}
                                onChange={(e) => updateLiveField(provider, 'userId', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-serial`} className="text-xs">
                                {t('serialNumberField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-serial`}
                                value={form.serialNumber}
                                onChange={(e) => updateLiveField(provider, 'serialNumber', e.target.value)}
                              />
                            </div>
                          </>
                        ) : null}

                        {provider === 'viettel_mysign' ? (
                          <>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-client-id`} className="text-xs">
                                {t('clientIdField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-client-id`}
                                value={form.clientId}
                                onChange={(e) => updateLiveField(provider, 'clientId', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-client-secret`} className="text-xs">
                                {t('clientSecretField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-client-secret`}
                                type="password"
                                autoComplete="new-password"
                                value={form.clientSecret}
                                onChange={(e) => updateLiveField(provider, 'clientSecret', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-user-id`} className="text-xs">
                                {t('userIdField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-user-id`}
                                value={form.userId}
                                onChange={(e) => updateLiveField(provider, 'userId', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-profile-id`} className="text-xs">
                                {t('profileIdField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-profile-id`}
                                value={form.profileId}
                                onChange={(e) => updateLiveField(provider, 'profileId', e.target.value)}
                              />
                            </div>
                          </>
                        ) : null}

                        {provider === 'misa_wesign' ? (
                          <>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-client-id`} className="text-xs">
                                {t('clientIdField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-client-id`}
                                placeholder="Client ID"
                                value={form.clientId}
                                onChange={(e) => updateLiveField(provider, 'clientId', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-client-key`} className="text-xs">
                                {t('clientKeyField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-client-key`}
                                type="password"
                                autoComplete="new-password"
                                placeholder="Client Secret / Client Key"
                                value={form.clientKey}
                                onChange={(e) => updateLiveField(provider, 'clientKey', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-username`} className="text-xs">
                                {t('usernameField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-username`}
                                value={form.username}
                                onChange={(e) => updateLiveField(provider, 'username', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-password`} className="text-xs">
                                {t('passwordField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-password`}
                                type="password"
                                autoComplete="new-password"
                                value={form.password}
                                onChange={(e) => updateLiveField(provider, 'password', e.target.value)}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-${provider}-tax-code`} className="text-xs">
                                {t('taxCodeField')}
                              </Label>
                              <Input
                                id={`${idPrefix}-${provider}-tax-code`}
                                value={form.taxCode}
                                onChange={(e) => updateLiveField(provider, 'taxCode', e.target.value)}
                              />
                            </div>
                          </>
                        ) : null}

                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-${provider}-endpoint`} className="text-xs">
                            {t('endpointUrlField')}
                          </Label>
                          <Input
                            id={`${idPrefix}-${provider}-endpoint`}
                            value={form.baseUrl}
                            placeholder={provider === 'misa_wesign' ? 'https://developer.misa.vn/apis' : 'https://'}
                            aria-describedby={provider === 'misa_wesign' ? `${idPrefix}-misa_wesign-endpoint-hint` : undefined}
                            onChange={(e) => updateLiveField(provider, 'baseUrl', e.target.value)}
                          />
                          {provider === 'misa_wesign' ? (
                            <p id={`${idPrefix}-misa_wesign-endpoint-hint`} className="text-xs text-muted-foreground">
                              {t('misaEndpointHint')}
                            </p>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap gap-1.5 pt-1">
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11 sm:min-h-8"
                            loading={isBusy}
                            disabled={
                              !settings.brokerAvailable ||
                              !form.label.trim() ||
                              builtCredentials === null
                            }
                            onClick={() => {
                              if (!builtCredentials) return;
                              onSaveLiveProvider?.(provider, {
                                label: form.label.trim(),
                                certRef: form.certRef.trim() || `${provider}-default`,
                                credentials: builtCredentials,
                              });
                            }}
                            data-testid={`${testPrefix}-save-${provider}`}
                          >
                            {t('saveButton')}
                          </Button>
                          {conn?.status === 'active' ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 sm:min-h-8"
                              loading={isBusy}
                              onClick={() => onDisableConnection?.(conn.id, provider)}
                            >
                              {t('disableButton')}
                            </Button>
                          ) : null}
                        </div>
                        {provider === 'misa_wesign' && conn?.status === 'active' ? (
                          <div
                            className="mt-3 space-y-2 rounded-md border border-border bg-muted/40 p-3"
                            data-testid={`${testPrefix}-misa-otp-section`}
                          >
                            <Label
                              htmlFor={`${idPrefix}-misa_wesign-otp`}
                              className="block text-xs font-medium text-foreground"
                            >
                              {t('misaOtpPrompt')}
                            </Label>
                            <div className="flex flex-wrap items-center gap-2">
                              <Input
                                id={`${idPrefix}-misa_wesign-otp`}
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                maxLength={16}
                                className="min-h-11 w-full sm:w-40"
                                placeholder={t('misaOtpPlaceholder')}
                                value={misaOtpCode}
                                onChange={(e) => setMisaOtpCode(e.target.value)}
                                data-testid={`${testPrefix}-misa-otp-input`}
                              />
                              <Button
                                type="button"
                                size="sm"
                                className="min-h-11 w-full sm:w-auto"
                                loading={isBusy}
                                disabled={misaOtpCode.trim().length < 4}
                                onClick={() => {
                                  const clean = misaOtpCode.trim();
                                  if (clean.length < 4) return;
                                  onVerifyMisaOtp?.(conn.id, clean);
                                  setMisaOtpCode('');
                                }}
                                data-testid={`${testPrefix}-misa-otp-submit`}
                              >
                                {t('misaOtpSubmitButton')}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : conn ? (
                      <div className="text-muted-foreground">
                        <span className="font-medium text-foreground">{conn.label}</span> ({conn.certRef})
                      </div>
                    ) : null}
                  </CardContent>
                ) : null}
              </Card>
            );
          })}
        </div>
      </div>

      <p className="text-xs text-muted-foreground" data-testid={`${testPrefix}-usb-note`}>
        {t('usbTokenNotice')}
      </p>
    </div>
  );
}

type SignatureKitCheckDisplay = Awaited<ReturnType<typeof signApi.checkSignatureKit>>;

export function SignMemberSignaturesAndStampsSection({ slug }: { slug: string | null }) {
  const t = useTranslations('sign.settings');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const signAiAvailability = useAiAvailability('sign');

  const [editingKind, setEditingKind] = useState<'signature' | 'initials' | null>(null);
  const [deletingKind, setDeletingKind] = useState<'signature' | 'initials' | null>(null);
  const [archivingStamp, setArchivingStamp] = useState<SignOrgStampItem | null>(null);
  const [signatureCaption, setSignatureCaption] = useState('');

  const [stampSourceTab, setStampSourceTab] = useState<'generate' | 'upload'>('generate');
  const [stampTitle, setStampTitle] = useState('');
  const [stampSubtitle, setStampSubtitle] = useState('');
  const [stampKind, setStampKind] = useState<'company' | 'title' | 'custom'>('company');
  const [stampUploadFile, setStampUploadFile] = useState<File | null>(null);
  const [stampRemoveBackground, setStampRemoveBackground] = useState(true);
  const [uploadedPngDataUrl, setUploadedPngDataUrl] = useState<string | null>(null);
  const [uploadedStampMetrics, setUploadedStampMetrics] = useState<SignatureImageMetrics | null>(null);
  const [stampFormError, setStampFormError] = useState<string | null>(null);
  const [kitChecks, setKitChecks] = useState<Record<string, SignatureKitCheckDisplay>>({});
  const [checkingKitTarget, setCheckingKitTarget] = useState<string | null>(null);

  useEffect(() => {
    setEditingKind(null);
    setDeletingKind(null);
    setArchivingStamp(null);
    setSignatureCaption('');
    setStampTitle('');
    setStampSubtitle('');
    setStampUploadFile(null);
    setStampRemoveBackground(true);
    setUploadedPngDataUrl(null);
    setUploadedStampMetrics(null);
    setStampFormError(null);
    setKitChecks({});
    setCheckingKitTarget(null);
  }, [slug]);

  useEffect(() => {
    if (!stampUploadFile) return;
    let cancelled = false;
    setStampFormError(null);
    void cleanupSignatureOrStampImageFile(stampUploadFile, {
      mode: 'stamp',
      removeBackground: stampRemoveBackground,
    })
      .then((res) => {
        if (cancelled) return;
        setUploadedPngDataUrl(res.pngDataUrl);
        setUploadedStampMetrics(res.metrics);
        setKitChecks((prev) => {
          const next = { ...prev };
          delete next.stamp_draft;
          return next;
        });
      })
      .catch(async () => {
        // Fallback to raw PNG read when cleanup fails in minimal environments.
        try {
          const rawUrl = await readPngFileAsDataUrl(stampUploadFile);
          if (cancelled) return;
          setUploadedPngDataUrl(rawUrl);
          setUploadedStampMetrics(null);
        } catch {
          if (cancelled) return;
          setUploadedPngDataUrl(null);
          setUploadedStampMetrics(null);
          setStampFormError(t('stampPngInvalid'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [stampUploadFile, stampRemoveBackground, t]);

  const memberSigQuery = useQuery({
    queryKey: ['sign', 'member_signature', 'list', slug],
    queryFn: () => signApi.listMemberSignatures(),
  });

  const stampsQuery = useQuery({
    queryKey: ['sign', 'stamp', 'list', slug],
    queryFn: () => signApi.listStamps(),
  });

  const savedByKind = useMemo(() => {
    const map = new Map<'signature' | 'initials', SignMemberSignatureItem>();
    for (const item of memberSigQuery.data?.items ?? []) {
      map.set(item.kind, item);
    }
    return map;
  }, [memberSigQuery.data]);

  const upsertSigMutation = useMutation({
    mutationFn: (input: {
      kind: 'signature' | 'initials';
      signatureKind: 'draw' | 'type';
      signatureTypedText?: string | null;
      signaturePngBase64: string;
    }) => signApi.upsertMemberSignature(input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['sign', 'member_signature'] });
      toast(t('signatureSavedToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const deleteSigMutation = useMutation({
    mutationFn: (kind: 'signature' | 'initials') => signApi.deleteMemberSignature(kind),
    onSuccess: async () => {
      setDeletingKind(null);
      await queryClient.invalidateQueries({ queryKey: ['sign', 'member_signature'] });
      toast(t('signatureDeletedToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const createStampMutation = useMutation({
    mutationFn: (vars: {
      name: string;
      stampKind: 'company' | 'title' | 'custom';
      pngDataUrl: string;
    }) =>
      signApi.createStamp({
        name: vars.name,
        stampKind: vars.stampKind,
        stampPngBase64: stripPngDataUrlPrefix(vars.pngDataUrl),
      }),
    onSuccess: async () => {
      setStampTitle('');
      setStampSubtitle('');
      setStampUploadFile(null);
      setUploadedPngDataUrl(null);
      setUploadedStampMetrics(null);
      setStampFormError(null);
      setKitChecks((prev) => {
        const next = { ...prev };
        delete next.stamp_draft;
        return next;
      });
      await queryClient.invalidateQueries({ queryKey: ['sign', 'stamp'] });
      toast(t('stampCreatedToast'));
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setStampFormError(msg);
      toast(msg, 'error');
    },
  });

  const archiveStampMutation = useMutation({
    mutationFn: (stampId: string) => signApi.archiveStamp(stampId),
    onSuccess: async () => {
      setArchivingStamp(null);
      await queryClient.invalidateQueries({ queryKey: ['sign', 'stamp'] });
      toast(t('stampArchivedToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const generatedStampPreview = useMemo(
    () =>
      stampTitle.trim()
        ? stampTextToPngDataUrl(stampTitle, {
            subtitle: stampSubtitle,
            stampKind: stampKind === 'company' ? 'company' : 'title',
          })
        : null,
    [stampTitle, stampSubtitle, stampKind],
  );

  const handleUploadStampFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setStampFormError(null);
    setStampUploadFile(file);
    if (!stampTitle.trim()) {
      setStampTitle(file.name.replace(/\.(png|jpe?g)$/i, '').slice(0, 120));
    }
  };

  const runClarityCheck = async (params: {
    targetKey: string;
    assetKind: 'signature' | 'initials' | 'company_stamp' | 'title_stamp' | 'custom_stamp';
    label: string;
    pngDataUrl: string;
    cachedMetrics?: SignatureImageMetrics | null;
    includeAi: boolean;
  }) => {
    setCheckingKitTarget(params.targetKey);
    try {
      const metrics = params.cachedMetrics ?? (await inspectPngDataUrlMetrics(params.pngDataUrl));
      if (!metrics) {
        toast(t('clarityCheckUnavailable'), 'error');
        return;
      }
      const res = await signApi.checkSignatureKit({
        assetKind: params.assetKind,
        label: params.label.slice(0, 120),
        metrics,
        language,
        includeAi: params.includeAi,
      });
      setKitChecks((prev) => ({ ...prev, [params.targetKey]: res }));
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setCheckingKitTarget((prev) => (prev === params.targetKey ? null : prev));
    }
  };

  const renderClarityResult = (targetKey: string) => {
    const result = kitChecks[targetKey];
    if (!result) return null;
    return (
      <div
        className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-xs"
        data-testid={`clarity-check-result-${targetKey}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={result.readiness === 'ready' ? 'success' : 'warning'}>
              {result.readiness === 'ready' ? t('clarityReadyBadge') : t('clarityNeedsAttentionBadge')}
            </Badge>
            <span className="font-medium text-foreground tabular-nums">
              {t('clarityScoreLabel', { score: String(result.score) })}
            </span>
          </div>
          <Badge variant="outline">
            {result.proposedByAi ? t('claritySourceVy') : t('claritySourceDeterministic')}
          </Badge>
        </div>
        <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
          {result.tips.map((tip, idx) => (
            <li key={`${targetKey}-tip-${idx}`}>{tip}</li>
          ))}
        </ul>
      </div>
    );
  };

  const createStampInFlightRef = useRef(false);

  const handleCreateStamp = (event: FormEvent) => {
    event.preventDefault();
    if (createStampMutation.isPending || createStampInFlightRef.current) return;
    setStampFormError(null);
    const trimmedTitle = stampTitle.trim();
    if (!trimmedTitle) {
      setStampFormError(t('stampNameRequired'));
      return;
    }
    const pngDataUrl = stampSourceTab === 'upload' ? uploadedPngDataUrl : generatedStampPreview;
    if (!pngDataUrl) {
      setStampFormError(t('stampPngInvalid'));
      return;
    }
    createStampInFlightRef.current = true;
    createStampMutation.mutate(
      {
        name: trimmedTitle,
        stampKind,
        pngDataUrl,
      },
      {
        onSettled: () => {
          createStampInFlightRef.current = false;
        },
      },
    );
  };

  const canManageStamps = stampsQuery.data?.canManage ?? false;
  const stamps = stampsQuery.data?.items ?? [];
  const sanitizedSignatureCaption = sanitizeSignatureCaption(signatureCaption);

  return (
    <div className="space-y-6" data-testid="sign-settings-profiles-section">
      <Card data-testid="sign-settings-member-signatures-card">
        <CardHeader>
          <CardTitle>{t('memberSectionTitle')}</CardTitle>
          <CardDescription>{t('memberSectionHint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
          {memberSigQuery.isLoading ? (
            <ListSkeleton rows={2} />
          ) : memberSigQuery.error ? (
            <ErrorText>{errorMessage(memberSigQuery.error)}</ErrorText>
          ) : (
            (['signature', 'initials'] as const).map((kind) => {
              const saved = savedByKind.get(kind) ?? null;
              return (
                <div
                  key={kind}
                  className="flex flex-col justify-between gap-3 rounded-lg border border-border p-4"
                  data-testid={`member-signature-slot-${kind}`}
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {kind === 'signature' ? t('mySignatureLabel') : t('myInitialsLabel')}
                      </span>
                      <Badge variant={saved ? 'success' : 'outline'}>
                        {saved ? t('savedBadge') : t('notSavedBadge')}
                      </Badge>
                    </div>
                    <div
                      className={`flex h-28 items-center justify-center rounded-md border border-field-border p-2 ${
                        saved ? 'bg-image-surface' : 'bg-muted/30'
                      }`}
                    >
                      {saved ? (
                        <img
                          src={rawBase64ToPngDataUrl(saved.signaturePngBase64)}
                          alt={kind === 'signature' ? t('mySignatureLabel') : t('myInitialsLabel')}
                          className="max-h-full max-w-full object-contain"
                        />
                      ) : (
                        <span className="text-xs text-muted-foreground">{t('emptySignaturePreview')}</span>
                      )}
                    </div>
                  </div>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant={saved ? 'outline' : 'default'}
                        className="min-h-11"
                        onClick={() => setEditingKind(kind)}
                        data-testid={`member-signature-edit-${kind}`}
                      >
                        {saved ? t('replaceButton') : t('createButton')}
                      </Button>
                      {saved ? (
                        <>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            loading={checkingKitTarget === kind}
                            onClick={() =>
                              void runClarityCheck({
                                targetKey: kind,
                                assetKind: kind,
                                label: kind === 'signature' ? t('mySignatureLabel') : t('myInitialsLabel'),
                                pngDataUrl: rawBase64ToPngDataUrl(saved.signaturePngBase64),
                                includeAi: false,
                              })
                            }
                            data-testid={`member-signature-clarity-basic-${kind}`}
                          >
                            {t('clarityCheckBasicButton')}
                          </Button>
                          <AiActionButton
                            aiModule="sign"
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            loading={checkingKitTarget === kind}
                            onClick={() =>
                              void runClarityCheck({
                                targetKey: kind,
                                assetKind: kind,
                                label: kind === 'signature' ? t('mySignatureLabel') : t('myInitialsLabel'),
                                pngDataUrl: rawBase64ToPngDataUrl(saved.signaturePngBase64),
                                includeAi: signAiAvailability.status === 'ready',
                              })
                            }
                            data-testid={`member-signature-clarity-vy-${kind}`}
                          >
                            {t('clarityCheckVyButton')}
                          </AiActionButton>
                          <Button
                            type="button"
                            variant="destructive"
                            className="min-h-11"
                            onClick={() => setDeletingKind(kind)}
                            data-testid={`member-signature-delete-${kind}`}
                          >
                            {t('deleteSignatureButton')}
                          </Button>
                        </>
                      ) : null}
                    </div>
                    {renderClarityResult(kind)}
                  </div>
                </div>
              );
            })
          )}
          </div>

          <div
            className="space-y-2 rounded-lg border border-border bg-muted/20 p-4"
            data-testid="member-signature-caption-settings"
          >
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="member-signature-caption-input">{t('signatureCaptionLabel')}</Label>
              <span
                className="text-xs text-muted-foreground tabular-nums"
                data-testid="member-signature-caption-counter"
              >
                {Array.from(sanitizedSignatureCaption).length}/{SIGNATURE_CAPTION_MAX_CHARS}
              </span>
            </div>
            <Input
              id="member-signature-caption-input"
              className="min-h-11"
              maxLength={SIGNATURE_CAPTION_MAX_CHARS}
              placeholder={t('signatureCaptionPlaceholder')}
              aria-describedby="member-signature-caption-hint"
              value={signatureCaption}
              onChange={(e) => setSignatureCaption(e.target.value)}
              data-testid="member-signature-caption-input"
            />
            <p id="member-signature-caption-hint" className="text-xs text-muted-foreground">
              {t('signatureCaptionHint')}
            </p>
            {sanitizedSignatureCaption ? (
              <div
                className="flex flex-wrap items-center gap-2 rounded-md border border-field-border bg-background px-3 py-2 text-xs text-foreground"
                data-testid="member-signature-caption-preview"
              >
                <span className="text-muted-foreground">{t('signatureCaptionPreviewLabel')}</span>
                <span className="font-medium">{sanitizedSignatureCaption}</span>
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <Card data-testid="sign-settings-org-stamps-card">
        <CardHeader>
          <CardTitle>{t('stampsSectionTitle')}</CardTitle>
          <CardDescription>{t('stampsSectionHint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {stampsQuery.isLoading ? (
            <ListSkeleton rows={2} />
          ) : stampsQuery.error ? (
            <ErrorText>{errorMessage(stampsQuery.error)}</ErrorText>
          ) : (
            <>
              {canManageStamps ? (
                <form
                  onSubmit={handleCreateStamp}
                  className="space-y-4 rounded-lg border border-border bg-muted/20 p-4"
                  data-testid="org-stamp-create-form"
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="org-stamp-name-input">{t('stampNameLabel')}</Label>
                      <Input
                        id="org-stamp-name-input"
                        className="min-h-11"
                        placeholder={t('stampNamePlaceholder')}
                        value={stampTitle}
                        onChange={(e) => setStampTitle(e.target.value)}
                        data-testid="org-stamp-name-input"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="org-stamp-kind-select">{t('stampKindLabel')}</Label>
                      <NativeSelect
                        id="org-stamp-kind-select"
                        className="min-h-11 w-full"
                        value={stampKind}
                        onChange={(e) => setStampKind(e.target.value as 'company' | 'title' | 'custom')}
                        data-testid="org-stamp-kind-select"
                      >
                        <NativeSelectOption value="company">{t('stampKindCompany')}</NativeSelectOption>
                        <NativeSelectOption value="title">{t('stampKindTitle')}</NativeSelectOption>
                        <NativeSelectOption value="custom">{t('stampKindCustom')}</NativeSelectOption>
                      </NativeSelect>
                    </div>
                  </div>

                  <Tabs
                    value={stampSourceTab}
                    onValueChange={(next) => setStampSourceTab(next as 'generate' | 'upload')}
                  >
                    <TabsList className="grid h-auto w-full grid-cols-2 sm:max-w-sm">
                      <TabsTrigger value="generate" className="min-h-11" data-testid="org-stamp-tab-generate">
                        {t('stampTabGenerate')}
                      </TabsTrigger>
                      <TabsTrigger value="upload" className="min-h-11" data-testid="org-stamp-tab-upload">
                        {t('stampTabUpload')}
                      </TabsTrigger>
                    </TabsList>

                    <TabsContent value="generate" className="mt-3 space-y-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="org-stamp-subtitle-input">{t('stampSubtitleLabel')}</Label>
                        <Input
                          id="org-stamp-subtitle-input"
                          className="min-h-11"
                          placeholder={t('stampSubtitlePlaceholder')}
                          value={stampSubtitle}
                          onChange={(e) => setStampSubtitle(e.target.value)}
                          data-testid="org-stamp-subtitle-input"
                        />
                      </div>
                      <div
                        className={`flex h-32 items-center justify-center rounded-md border border-field-border p-2 ${
                          generatedStampPreview ? 'bg-image-surface' : 'bg-muted/30'
                        }`}
                      >
                        {generatedStampPreview ? (
                          <img
                            src={generatedStampPreview}
                            alt={stampTitle}
                            className="max-h-full max-w-full object-contain"
                          />
                        ) : (
                          <span className="text-xs text-muted-foreground">{t('stampNamePlaceholder')}</span>
                        )}
                      </div>
                    </TabsContent>

                    <TabsContent value="upload" className="mt-3 space-y-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="org-stamp-file-input">{t('stampUploadLabel')}</Label>
                        <Input
                          id="org-stamp-file-input"
                          type="file"
                          accept={SIGNATURE_PHOTO_ACCEPT}
                          className="min-h-11"
                          onChange={handleUploadStampFile}
                          data-testid="org-stamp-file-input"
                        />
                        <p className="text-xs text-muted-foreground">{t('stampUploadHint')}</p>
                      </div>
                      <label
                        htmlFor="org-stamp-remove-bg"
                        className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground"
                      >
                        <Checkbox
                          id="org-stamp-remove-bg"
                          checked={stampRemoveBackground}
                          onCheckedChange={(checked) => setStampRemoveBackground(Boolean(checked))}
                          data-testid="org-stamp-remove-bg"
                        />
                        <span>{t('stampRemoveBackgroundToggle')}</span>
                      </label>
                      {uploadedPngDataUrl ? (
                        <div className="space-y-2" data-testid="org-stamp-upload-preview">
                          <div className="flex h-32 items-center justify-center rounded-md border border-field-border bg-image-surface p-2">
                            <img
                              src={uploadedPngDataUrl}
                              alt={stampTitle || t('stampsSectionTitle')}
                              className="max-h-full max-w-full object-contain"
                            />
                          </div>
                          {uploadedStampMetrics ? (
                            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              <Badge variant="outline">
                                {uploadedStampMetrics.widthPx}x{uploadedStampMetrics.heightPx} px
                              </Badge>
                              <Badge variant="outline">
                                {Math.max(1, Math.round(uploadedStampMetrics.byteLength / 1024))} KB
                              </Badge>
                              <Badge
                                variant={uploadedStampMetrics.transparentRatio >= 0.25 ? 'success' : 'warning'}
                              >
                                {t('stampTransparentBgPercent', {
                                  percent: String(Math.round(uploadedStampMetrics.transparentRatio * 100)),
                                })}
                              </Badge>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </TabsContent>
                  </Tabs>

                  {(stampSourceTab === 'upload' ? uploadedPngDataUrl : generatedStampPreview) ? (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11"
                          loading={checkingKitTarget === 'stamp_draft'}
                          onClick={() => {
                            const previewUrl =
                              stampSourceTab === 'upload' ? uploadedPngDataUrl : generatedStampPreview;
                            if (!previewUrl) return;
                            void runClarityCheck({
                              targetKey: 'stamp_draft',
                              assetKind:
                                stampKind === 'company'
                                  ? 'company_stamp'
                                  : stampKind === 'title'
                                    ? 'title_stamp'
                                    : 'custom_stamp',
                              label: stampTitle.trim() || t('stampsSectionTitle'),
                              pngDataUrl: previewUrl,
                              cachedMetrics: stampSourceTab === 'upload' ? uploadedStampMetrics : null,
                              includeAi: false,
                            });
                          }}
                          data-testid="org-stamp-clarity-basic-btn"
                        >
                          {t('clarityCheckBasicButton')}
                        </Button>
                        <AiActionButton
                          aiModule="sign"
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11"
                          loading={checkingKitTarget === 'stamp_draft'}
                          onClick={() => {
                            const previewUrl =
                              stampSourceTab === 'upload' ? uploadedPngDataUrl : generatedStampPreview;
                            if (!previewUrl) return;
                            void runClarityCheck({
                              targetKey: 'stamp_draft',
                              assetKind:
                                stampKind === 'company'
                                  ? 'company_stamp'
                                  : stampKind === 'title'
                                    ? 'title_stamp'
                                    : 'custom_stamp',
                              label: stampTitle.trim() || t('stampsSectionTitle'),
                              pngDataUrl: previewUrl,
                              cachedMetrics: stampSourceTab === 'upload' ? uploadedStampMetrics : null,
                              includeAi: signAiAvailability.status === 'ready',
                            });
                          }}
                          data-testid="org-stamp-clarity-vy-btn"
                        >
                          {t('clarityCheckVyButton')}
                        </AiActionButton>
                      </div>
                      {renderClarityResult('stamp_draft')}
                    </div>
                  ) : null}

                  {stampFormError ? <ErrorText>{stampFormError}</ErrorText> : null}

                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      className="min-h-11"
                      loading={createStampMutation.isPending}
                      data-testid="org-stamp-submit-btn"
                    >
                      {t('addStampButton')}
                    </Button>
                  </div>
                </form>
              ) : (
                <Alert data-testid="org-stamp-readonly-notice">
                  <AlertDescription>{t('memberReadOnlyNotice')}</AlertDescription>
                </Alert>
              )}

              {stamps.length === 0 ? (
                <Empty title={t('emptyStampsTitle')} hint={t('emptyStampsHint')} />
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="org-stamp-list">
                  {stamps.map((stamp) => (
                    <div
                      key={stamp.id}
                      className="flex flex-col justify-between gap-3 rounded-lg border border-border p-3"
                      data-testid={`org-stamp-card-${stamp.id}`}
                    >
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <span className="truncate text-sm font-semibold text-foreground">{stamp.name}</span>
                          <Badge variant={stamp.status === 'active' ? 'brand' : 'outline'}>
                            {stamp.status === 'active' ? t('activeStampBadge') : t('archivedStampBadge')}
                          </Badge>
                        </div>
                        <div className="flex h-28 items-center justify-center rounded border border-field-border bg-image-surface p-2">
                          <img
                            src={rawBase64ToPngDataUrl(stamp.stampPngBase64)}
                            alt={stamp.name}
                            className="max-h-full max-w-full object-contain"
                          />
                        </div>
                      </div>
                      {canManageStamps && stamp.status === 'active' ? (
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11"
                          onClick={() => setArchivingStamp(stamp)}
                          data-testid={`org-stamp-archive-${stamp.id}`}
                        >
                          {t('archiveStampButton')}
                        </Button>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <SignaturePadModal
        open={editingKind !== null}
        mode={editingKind ?? 'signature'}
        defaultCaption={editingKind === 'signature' ? sanitizedSignatureCaption : ''}
        onOpenChange={(next) => !next && setEditingKind(null)}
        onConfirm={({ pngDataUrl, kind, typedText, caption }) => {
          if (!editingKind) return;
          if (editingKind === 'signature' && caption !== undefined) {
            setSignatureCaption(caption);
          }
          upsertSigMutation.mutate({
            kind: editingKind,
            signatureKind: kind === 'typed' ? 'type' : 'draw',
            ...(kind === 'typed' && typedText ? { signatureTypedText: typedText } : {}),
            signaturePngBase64: stripPngDataUrlPrefix(pngDataUrl),
          });
        }}
      />

      <ConfirmDialog
        open={deletingKind !== null}
        onOpenChange={(next) => !next && setDeletingKind(null)}
        title={t('deleteSignatureTitle')}
        description={t('deleteSignatureConfirm')}
        confirm={t('deleteSignatureButton')}
        destructive
        disabled={deleteSigMutation.isPending}
        onConfirm={() => {
          if (deletingKind) deleteSigMutation.mutate(deletingKind);
        }}
      />

      <ConfirmDialog
        open={archivingStamp !== null}
        onOpenChange={(next) => !next && setArchivingStamp(null)}
        title={t('archiveStampTitle')}
        description={t('archiveStampConfirm', { name: archivingStamp?.name ?? '' })}
        confirm={t('archiveStampButton')}
        destructive
        disabled={archiveStampMutation.isPending}
        onConfirm={() => {
          if (archivingStamp) archiveStampMutation.mutate(archivingStamp.id);
        }}
      />
    </div>
  );
}

export type SignApiKeyExpiryPreset = 'none' | '30d' | '90d' | '365d';

export function computeApiKeyExpiresAt(preset: SignApiKeyExpiryPreset, nowMs = Date.now()): string | null {
  if (preset === 'none') return null;
  const days = preset === '30d' ? 30 : preset === '90d' ? 90 : 365;
  return new Date(nowMs + days * 24 * 60 * 60 * 1000).toISOString();
}

const EMPTY_EMBED_ORIGINS: readonly string[] = [];

export interface SignApiKeysViewProps {
  role: string | null | undefined;
  orgSlug?: string | null;
  items: readonly SignApiKeyRecord[];
  createdSecret: string | null;
  creating?: boolean;
  revokingId?: string | null;
  createError?: unknown;
  embedEnabled?: boolean;
  embedAllowedOrigins?: readonly string[];
  apiDirectSendEnabled?: boolean;
  optionsReady?: boolean;
  savingOptions?: boolean;
  optionsError?: unknown;
  onSaveOptions?: (input: {
    embedEnabled: boolean;
    embedAllowedOrigins: string[];
    apiDirectSendEnabled: boolean;
  }) => void;
  onOptionsStepUpVerified?: () => void;
  onOptionsStepUpCancel?: () => void;
  onCreate: (input: { name: string; scopes: SignApiKeyScope[]; expiresAt: string | null }) => void;
  onStepUpVerified?: () => void;
  onStepUpCancel?: () => void;
  onDismissSecret: () => void;
  onCopySecret?: (secret: string) => void;
  onRevoke: (apiKeyId: string) => void;
}

export function SignApiKeysView({
  role,
  orgSlug = null,
  items,
  createdSecret,
  creating = false,
  revokingId = null,
  createError = null,
  embedEnabled = false,
  embedAllowedOrigins = EMPTY_EMBED_ORIGINS,
  apiDirectSendEnabled = false,
  optionsReady = true,
  savingOptions = false,
  optionsError = null,
  onSaveOptions,
  onOptionsStepUpVerified,
  onOptionsStepUpCancel,
  onCreate,
  onStepUpVerified,
  onStepUpCancel,
  onDismissSecret,
  onCopySecret,
  onRevoke,
}: SignApiKeysViewProps) {
  const t = useTranslations('sign.apiKeys');
  const f = useFormat();
  const canManage = canManageSignCa(role);

  const [keyName, setKeyName] = useState('');
  const [scopeRead, setScopeRead] = useState(true);
  const [scopeDraft, setScopeDraft] = useState(false);
  const [scopeSend, setScopeSend] = useState(false);
  const [expiryPreset, setExpiryPreset] = useState<SignApiKeyExpiryPreset>('90d');
  const [formError, setFormError] = useState<string | null>(null);
  const [revokingKey, setRevokingKey] = useState<SignApiKeyRecord | null>(null);

  const [draftEmbedEnabled, setDraftEmbedEnabled] = useState(embedEnabled);
  const [draftOrigins, setDraftOrigins] = useState<string[]>([...embedAllowedOrigins]);
  const [draftDirectSendEnabled, setDraftDirectSendEnabled] = useState(apiDirectSendEnabled);
  const [originInput, setOriginInput] = useState('');
  const [originError, setOriginError] = useState<string | null>(null);

  useEffect(() => {
    setDraftEmbedEnabled(embedEnabled);
  }, [embedEnabled]);

  const embedOriginsKey = embedAllowedOrigins.join('\n');
  useEffect(() => {
    setDraftOrigins(embedOriginsKey ? embedOriginsKey.split('\n') : []);
  }, [embedOriginsKey]);

  useEffect(() => {
    setDraftDirectSendEnabled(apiDirectSendEnabled);
    if (!apiDirectSendEnabled) {
      setScopeSend(false);
    }
  }, [apiDirectSendEnabled]);

  useEffect(() => {
    if (createdSecret) {
      setKeyName('');
    }
  }, [createdSecret]);

  const handleAddOrigin = () => {
    if (draftOrigins.length >= SIGN_EMBED_ORIGINS_MAX) {
      setOriginError(t('embedOriginLimit'));
      return;
    }
    const normalized = normalizeSignEmbedOrigin(originInput);
    if (!normalized) {
      setOriginError(t('embedOriginInvalid'));
      return;
    }
    setOriginError(null);
    setOriginInput('');
    if (!draftOrigins.includes(normalized)) {
      setDraftOrigins((prev) => [...prev, normalized].sort());
    }
  };

  const embedSnippet = useMemo(() => {
    const slugValue = orgSlug ?? 'your-org';
    const base = typeof window !== 'undefined' ? window.location.origin : 'https://app.ludy.vn';
    return `import { createLudySignEmbed } from '@ludy/sign';\n\nconst embed = createLudySignEmbed({\n  container: document.getElementById('sign-container')!,\n  baseUrl: '${base}',\n  orgSlug: '${slugValue}',\n  token: '<one-time-signing-token>',\n  onSigned: () => console.log('Signed'),\n});`;
  }, [orgSlug]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || creating) return;
    const trimmed = keyName.trim();
    if (!trimmed) {
      setFormError(t('nameRequired'));
      return;
    }
    const scopes: SignApiKeyScope[] = [];
    if (scopeRead) scopes.push('sign:read');
    if (scopeDraft) scopes.push('sign:draft');
    if (scopeSend && apiDirectSendEnabled) scopes.push('sign:send');
    if (scopes.length === 0) {
      setFormError(t('scopeRequired'));
      return;
    }
    setFormError(null);
    onCreate({
      name: trimmed,
      scopes,
      expiresAt: computeApiKeyExpiresAt(expiryPreset),
    });
  };

  const handleCopied = (secret: string) => {
    if (onCopySecret) {
      onCopySecret(secret);
      return;
    }
    toast(t('copiedSecretToast'));
  };

  return (
    <div className="space-y-4" data-testid="sign-api-keys-section">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      {!canManage ? (
        <Alert data-testid="sign-api-keys-readonly-notice">
          <AlertDescription>{t('memberReadOnlyNotice')}</AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-4">
          {createdSecret ? (
            <Card className="border-field-border" data-testid="sign-api-key-secret-banner">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">{t('createdBannerTitle')}</CardTitle>
                <CardDescription>{t('createdBannerHint')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <CopyField
                    value={createdSecret}
                    label={t('createdBannerTitle')}
                    copyLabel={t('copySecretButton')}
                    copiedLabel={t('copiedSecretToast')}
                    onCopied={handleCopied}
                    className="flex-1"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    onClick={onDismissSecret}
                    data-testid="sign-api-key-dismiss-btn"
                  >
                    {t('dismissSecretButton')}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">{t('createCardTitle')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <form className="space-y-4" onSubmit={handleSubmit} data-testid="sign-api-key-create-form">
                  <div className="space-y-1.5">
                    <Label htmlFor="sign-api-key-name-input">{t('nameLabel')}</Label>
                    <Input
                      id="sign-api-key-name-input"
                      className="min-h-11"
                      maxLength={120}
                      placeholder={t('namePlaceholder')}
                      value={keyName}
                      onChange={(e) => setKeyName(e.target.value)}
                      data-testid="sign-api-key-name-input"
                    />
                  </div>

                  <fieldset className="space-y-2">
                    <legend className="text-sm font-medium">{t('scopesLabel')}</legend>
                    <label
                      htmlFor="sign-api-key-scope-read"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="sign-api-key-scope-read"
                        checked={scopeRead}
                        onCheckedChange={(checked) => setScopeRead(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="sign-api-key-scope-read"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium">{t('scopeReadLabel')}</span>
                        <span className="block text-xs text-muted-foreground">{t('scopeReadHint')}</span>
                      </span>
                    </label>
                    <label
                      htmlFor="sign-api-key-scope-draft"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="sign-api-key-scope-draft"
                        checked={scopeDraft}
                        onCheckedChange={(checked) => setScopeDraft(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="sign-api-key-scope-draft"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium">{t('scopeDraftLabel')}</span>
                        <span className="block text-xs text-muted-foreground">{t('scopeDraftHint')}</span>
                      </span>
                    </label>
                    <label
                      htmlFor="sign-api-key-scope-send"
                      className={`flex min-h-11 items-start gap-3 rounded-md border border-field-border p-3 ${apiDirectSendEnabled ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}
                    >
                      <Checkbox
                        id="sign-api-key-scope-send"
                        checked={scopeSend && apiDirectSendEnabled}
                        disabled={!apiDirectSendEnabled}
                        onCheckedChange={(checked) => setScopeSend(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="sign-api-key-scope-send"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium">{t('scopeSendLabel')}</span>
                        <span className="block text-xs text-muted-foreground">
                          {apiDirectSendEnabled ? t('scopeSendHint') : t('scopeSendDisabledHint')}
                        </span>
                      </span>
                    </label>
                  </fieldset>

                  <div className="space-y-1.5">
                    <Label htmlFor="sign-api-key-expiry-select">{t('expiryLabel')}</Label>
                    <NativeSelect
                      id="sign-api-key-expiry-select"
                      className="min-h-11 w-full"
                      value={expiryPreset}
                      onChange={(e) => setExpiryPreset(e.target.value as SignApiKeyExpiryPreset)}
                      data-testid="sign-api-key-expiry-select"
                    >
                      <NativeSelectOption value="30d">{t('expiry30d')}</NativeSelectOption>
                      <NativeSelectOption value="90d">{t('expiry90d')}</NativeSelectOption>
                      <NativeSelectOption value="365d">{t('expiry365d')}</NativeSelectOption>
                      <NativeSelectOption value="none">{t('expiryNone')}</NativeSelectOption>
                    </NativeSelect>
                  </div>

                  {formError ? <ErrorText>{formError}</ErrorText> : null}

                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      className="min-h-11"
                      loading={creating}
                      data-testid="sign-api-key-create-btn"
                    >
                      {t('createButton')}
                    </Button>
                  </div>
                </form>
                {createError && isStepUpRequired(createError) ? (
                  <div data-testid="sign-api-key-step-up">
                    <StepUpPrompt
                      enroll={false}
                      action={t('stepUpCreate')}
                      onVerified={() => onStepUpVerified?.()}
                      onCancel={() => onStepUpCancel?.()}
                    />
                  </div>
                ) : null}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">{t('listCardTitle')}</CardTitle>
              </CardHeader>
              <CardContent>
                {items.length === 0 ? (
                  <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
                ) : (
                  <ul className="space-y-3" data-testid="sign-api-key-list">
                    {items.map((item) => {
                      const isRevoked = item.revokedAt !== null;
                      const isExpired = !isRevoked && item.expiresAt !== null && Date.parse(item.expiresAt) <= Date.now();
                      return (
                        <li
                          key={item.id}
                          className="flex flex-col justify-between gap-3 rounded-md border border-field-border p-3 sm:flex-row sm:items-center"
                          data-testid={`sign-api-key-row-${item.id}`}
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate font-medium text-sm">{item.name}</span>
                              <Badge variant={isRevoked || isExpired ? 'secondary' : 'default'}>
                                {isRevoked ? t('revokedBadge') : isExpired ? t('expiredBadge') : t('activeBadge')}
                              </Badge>
                              {item.scopes.map((scope) => (
                                <Badge key={scope} variant="outline" className="font-mono text-xs">
                                  {scope}
                                </Badge>
                              ))}
                            </div>
                            <p className="font-mono text-xs text-muted-foreground">{item.keyPrefix}...</p>
                            <p className="text-xs text-muted-foreground">
                              {t('createdOn', { date: f.dateTime(item.createdAt) })}
                              {' · '}
                              {item.lastUsedAt ? t('lastUsedOn', { date: f.dateTime(item.lastUsedAt) }) : t('neverUsed')}
                              {' · '}
                              {item.expiresAt ? t('expiresOn', { date: f.dateTime(item.expiresAt) }) : t('noExpiry')}
                            </p>
                          </div>
                          {!isRevoked ? (
                            <Button
                              type="button"
                              variant="outline"
                              className="min-h-11 shrink-0"
                              loading={revokingId === item.id}
                              onClick={() => setRevokingKey(item)}
                              data-testid={`sign-api-key-revoke-btn-${item.id}`}
                            >
                              {t('revokeButton')}
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>

          {onSaveOptions ? (
            <Card data-testid="sign-embed-and-send-options-card">
              <CardHeader>
                <CardTitle className="text-base">{t('optionsCardTitle')}</CardTitle>
                <CardDescription>{t('optionsCardDescription')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <label
                  htmlFor="sign-direct-send-toggle"
                  className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                >
                  <Checkbox
                    id="sign-direct-send-toggle"
                    checked={draftDirectSendEnabled}
                    onCheckedChange={(checked) => setDraftDirectSendEnabled(Boolean(checked))}
                    className="mt-1 shrink-0"
                    data-testid="sign-direct-send-toggle"
                  />
                  <span className="space-y-0.5 text-sm">
                    <span className="block font-medium">{t('directSendToggleLabel')}</span>
                    <span className="block text-xs text-muted-foreground">{t('directSendToggleHint')}</span>
                  </span>
                </label>

                <label
                  htmlFor="sign-embed-enabled-toggle"
                  className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                >
                  <Checkbox
                    id="sign-embed-enabled-toggle"
                    checked={draftEmbedEnabled}
                    onCheckedChange={(checked) => setDraftEmbedEnabled(Boolean(checked))}
                    className="mt-1 shrink-0"
                    data-testid="sign-embed-enabled-toggle"
                  />
                  <span className="space-y-0.5 text-sm">
                    <span className="block font-medium">{t('embedToggleLabel')}</span>
                    <span className="block text-xs text-muted-foreground">
                      {t('embedToggleHint', { slug: orgSlug ?? 'your-org' })}
                    </span>
                  </span>
                </label>

                {draftEmbedEnabled ? (
                  <div className="space-y-3 rounded-md border border-field-border p-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="sign-embed-origin-input">{t('embedOriginsLabel')}</Label>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <Input
                          id="sign-embed-origin-input"
                          className="min-h-11 flex-1"
                          placeholder={t('embedOriginPlaceholder')}
                          value={originInput}
                          onChange={(e) => setOriginInput(e.target.value)}
                          data-testid="sign-embed-origin-input"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11 shrink-0"
                          onClick={handleAddOrigin}
                          data-testid="sign-embed-origin-add-btn"
                        >
                          {t('embedOriginAddButton')}
                        </Button>
                      </div>
                      {originError ? <ErrorText>{originError}</ErrorText> : null}
                    </div>

                    {draftOrigins.length > 0 ? (
                      <ul className="space-y-2" data-testid="sign-embed-origins-list">
                        {draftOrigins.map((origin) => (
                          <li
                            key={origin}
                            className="flex items-center justify-between gap-2 rounded-md border border-field-border px-3 py-2 text-sm"
                          >
                            <span className="truncate font-mono text-xs">{origin}</span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="min-h-11 shrink-0"
                              aria-label={`${t('embedOriginRemoveButton')} ${origin}`}
                              onClick={() => setDraftOrigins((prev) => prev.filter((item) => item !== origin))}
                            >
                              {t('embedOriginRemoveButton')}
                            </Button>
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    <CopyField
                      value={embedSnippet}
                      label={t('embedSnippetLabel')}
                      copyLabel={t('embedSnippetCopyButton')}
                      copiedLabel={t('embedSnippetCopiedToast')}
                    />
                  </div>
                ) : null}

                <div className="flex justify-end">
                  <Button
                    type="button"
                    className="min-h-11"
                    disabled={!optionsReady}
                    loading={savingOptions}
                    onClick={() =>
                      onSaveOptions({
                        embedEnabled: draftEmbedEnabled,
                        embedAllowedOrigins: draftOrigins,
                        apiDirectSendEnabled: draftDirectSendEnabled,
                      })
                    }
                    data-testid="sign-embed-options-save-btn"
                  >
                    {t('optionsSaveButton')}
                  </Button>
                </div>

                {optionsError && isStepUpRequired(optionsError) ? (
                  <div data-testid="sign-embed-options-step-up">
                    <StepUpPrompt
                      enroll={false}
                      action={t('stepUpOptions')}
                      onVerified={() => onOptionsStepUpVerified?.()}
                      onCancel={() => onOptionsStepUpCancel?.()}
                    />
                  </div>
                ) : null}
              </CardContent>
            </Card>
          ) : null}
        </div>
      )}

      <ConfirmDialog
        open={revokingKey !== null}
        onOpenChange={(open) => {
          if (!open) setRevokingKey(null);
        }}
        title={t('revokeTitle')}
        description={t('revokeConfirm', { name: revokingKey?.name ?? '', prefix: revokingKey?.keyPrefix ?? '' })}
        confirm={t('revokeButton')}
        destructive
        disabled={revokingId !== null}
        onConfirm={() => {
          if (revokingKey) {
            const targetId = revokingKey.id;
            setRevokingKey(null);
            onRevoke(targetId);
          }
        }}
      />
    </div>
  );
}

export function SignApiKeysSection({ slug, role }: { slug: string | null; role: string | null | undefined }) {
  const t = useTranslations('sign.apiKeys');
  const canManage = canManageSignCa(role);
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const keysQuery = useQuery({
    queryKey: ['sign', 'api-keys', slug],
    queryFn: () => signApi.listApiKeys(),
    enabled: Boolean(slug && canManage),
  });

  const invalidateKeys = async () => {
    await queryClient.invalidateQueries({ queryKey: ['sign', 'api-keys', slug] });
  };

  const createMutation = useMutation({
    mutationFn: (input: { name: string; scopes: SignApiKeyScope[]; expiresAt: string | null }) =>
      signApi.createApiKey(input),
    onSuccess: async (res) => {
      setCreatedSecret(res.secret);
      toast(t('createdToast'));
      await invalidateKeys();
    },
    onError: (err) => {
      if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
    },
  });

  const createApiKeyInFlightRef = useRef(false);

  const resetCreateMutation = createMutation.reset;
  useEffect(() => {
    createApiKeyInFlightRef.current = false;
    setCreatedSecret(null);
    resetCreateMutation();
  }, [slug, resetCreateMutation]);

  const revokeMutation = useMutation({
    mutationFn: async (apiKeyId: string) => {
      setRevokingId(apiKeyId);
      return signApi.revokeApiKey(apiKeyId);
    },
    onSuccess: async () => {
      toast(t('revokedToast'));
      await invalidateKeys();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setRevokingId(null),
  });

  const brandingOrpc = (orpc as { sign?: { branding?: typeof orpc.sign.branding } } | undefined)?.sign?.branding;

  const brandingQuery = useQuery(
    brandingOrpc
      ? {
          ...brandingOrpc.get.queryOptions({ input: {} }),
          enabled: Boolean(slug && canManage),
        }
      : {
          queryKey: ['sign', 'branding', 'get', 'api-keys-noop'],
          queryFn: async () => ({ configured: false, branding: null }),
          enabled: false,
        },
  );

  const saveOptionsMutation = useMutation({
    mutationFn: async (opts: {
      embedEnabled: boolean;
      embedAllowedOrigins: string[];
      apiDirectSendEnabled: boolean;
    }) => {
      if (!brandingOrpc) throw new Error('sign.branding.save unavailable');
      if (!brandingQuery.isSuccess || !brandingQuery.data) {
        throw new Error('Branding settings have not finished loading yet');
      }
      const current = brandingQuery.data.branding;
      const payload: SignBrandingSaveInput = {
        displayName: current?.displayName ?? null,
        logoDataUrl: current?.logoDataUrl ?? null,
        accentColor: current?.accentColor ?? null,
        footerText: current?.footerText ?? null,
        defaultEmailGreeting: current?.defaultEmailGreeting ?? null,
        hideLudyBadge: current?.hideLudyBadge ?? false,
        embedEnabled: opts.embedEnabled,
        embedAllowedOrigins: opts.embedAllowedOrigins,
        apiDirectSendEnabled: opts.apiDirectSendEnabled,
      };
      return brandingOrpc.save.call(payload);
    },
    onSuccess: async () => {
      toast(t('optionsSavedToast'));
      if (brandingOrpc) {
        await queryClient.invalidateQueries({ queryKey: brandingOrpc.get.key() });
      }
    },
    onError: (err) => {
      if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
    },
  });

  if (canManage && keysQuery.isLoading) {
    return <ListSkeleton />;
  }
  if (canManage && keysQuery.error) {
    return <ErrorText>{errorMessage(keysQuery.error)}</ErrorText>;
  }

  return (
    <SignApiKeysView
      role={role}
      orgSlug={slug}
      items={keysQuery.data?.items ?? []}
      createdSecret={createdSecret}
      creating={createMutation.isPending}
      revokingId={revokingId}
      createError={createMutation.error}
      embedEnabled={brandingQuery.data?.branding?.embedEnabled ?? false}
      embedAllowedOrigins={brandingQuery.data?.branding?.embedAllowedOrigins ?? EMPTY_EMBED_ORIGINS}
      apiDirectSendEnabled={brandingQuery.data?.branding?.apiDirectSendEnabled ?? false}
      optionsReady={brandingQuery.isSuccess}
      savingOptions={saveOptionsMutation.isPending}
      optionsError={saveOptionsMutation.error}
      onSaveOptions={(opts) => saveOptionsMutation.mutate(opts)}
      onOptionsStepUpVerified={() =>
        saveOptionsMutation.variables && saveOptionsMutation.mutate(saveOptionsMutation.variables)
      }
      onOptionsStepUpCancel={() => saveOptionsMutation.reset()}
      onCreate={(input) => {
        if (createMutation.isPending || createApiKeyInFlightRef.current) return;
        createApiKeyInFlightRef.current = true;
        createMutation.mutate(input, {
          onSettled: () => {
            createApiKeyInFlightRef.current = false;
          },
        });
      }}
      onStepUpVerified={() => createMutation.variables && createMutation.mutate(createMutation.variables)}
      onStepUpCancel={() => createMutation.reset()}
      onDismissSecret={() => setCreatedSecret(null)}
      onRevoke={(apiKeyId) => revokeMutation.mutate(apiKeyId)}
    />
  );
}

function SettingsCollapsibleSection({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-20">
      <DisclosureCard title={title} defaultOpen>
        <div className="[&_[data-slot=card]]:border-0 [&_[data-slot=card]]:bg-transparent [&_[data-slot=card]]:py-2 [&_[data-slot=card]]:shadow-none [&_[data-slot=card]]:ring-0 [&_[data-slot=card-title]]:hidden">
          {children}
        </div>
      </DisclosureCard>
    </section>
  );
}

function SettingsNavIcon({ kind }: { kind: 'branding' | 'reminders' | 'profiles' | 'deposit' | 'playbook' | 'api-keys' | 'ca' | 'webhooks' }) {
  const common = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className: 'size-3.5 shrink-0 text-muted-foreground',
    'aria-hidden': true as const,
  };
  switch (kind) {
    case 'branding':
      return (
        <svg {...common}>
          <circle cx="13.5" cy="6.5" r="0.5" fill="currentColor" />
          <circle cx="17.5" cy="10.5" r="0.5" fill="currentColor" />
          <circle cx="8.5" cy="7.5" r="0.5" fill="currentColor" />
          <circle cx="6.5" cy="12.5" r="0.5" fill="currentColor" />
          <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H16c3.3 0 6-2.7 6-6 0-4.9-4.5-8.6-10-8.6z" />
        </svg>
      );
    case 'reminders':
      return (
        <svg {...common}>
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
      );
    case 'profiles':
      return (
        <svg {...common}>
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
      );
    case 'deposit':
      return (
        <svg {...common}>
          <rect width="20" height="14" x="2" y="5" rx="2" />
          <line x1="2" x2="22" y1="10" y2="10" />
        </svg>
      );
    case 'playbook':
      return (
        <svg {...common}>
          <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
        </svg>
      );
    case 'api-keys':
      return (
        <svg {...common}>
          <circle cx="7.5" cy="15.5" r="5.5" />
          <path d="m21 2-9.6 9.6" />
          <path d="m15.5 7.5 3 3L22 7l-3-3" />
        </svg>
      );
    case 'ca':
      return (
        <svg {...common}>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case 'webhooks':
      return (
        <svg {...common}>
          <path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2" />
          <path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06" />
          <path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8" />
        </svg>
      );
  }
}

function usePassiveQueryData<T>(queryKey: readonly unknown[]): T | undefined {
  const qc = useQueryClient();
  const subscribe = useCallback(
    (onStoreChange: () => void) => qc.getQueryCache().subscribe(() => onStoreChange()),
    [qc],
  );
  const getSnapshot = useCallback(() => qc.getQueryData<T>(queryKey), [qc, queryKey]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function SignSettingsPage() {
  const t = useTranslations('sign.ca');
  const tSettings = useTranslations('sign.settings');
  const tSettingsHub = useTranslations('sign.settingsHub');
  const tBranding = useTranslations('sign.branding');
  const tReminders = useTranslations('sign.reminders');
  const tDeposit = useTranslations('sign.depositProfile');
  const tPlaybook = useTranslations('sign.playbook');
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const settingsQuery = useQuery({
    queryKey: ['sign', 'ca-settings'],
    queryFn: () => signApi.getCaSettings(),
  });
  const [busyProvider, setBusyProvider] = useState<SignCaProvider | null>(null);
  const [busyMemberProvider, setBusyMemberProvider] = useState<SignCaProvider | null>(null);
  const [activeTab, setActiveTab] = useState<string>('settings-branding');
  const slug = (orgQuery.data as { slug?: string } | undefined)?.slug ?? null;
  const orgName = (orgQuery.data as { name?: string } | undefined)?.name ?? null;
  const memberSettingsQuery = useQuery({
    queryKey: ['sign', 'member-ca-settings', slug],
    queryFn: () => signApi.getMemberCaSettings(),
    enabled: Boolean(orgQuery.data && orgQuery.data.slug === slug),
  });
  const prevSlugForResetRef = useRef<string | null>(slug);
  const tabButtonRefs = useRef<Partial<Record<SignSettingsTabKind, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (prevSlugForResetRef.current === slug) return;
    prevSlugForResetRef.current = slug;
    setActiveTab('settings-branding');
  }, [slug]);

  // Passive cache-only subscriptions (0 extra network requests, never registers a queryFn
  // on the child queries) so the top readiness bar stays live when sections load or mutate.
  const brandingOrpc = (
    orpc as { sign?: { branding?: typeof orpc.sign.branding } } | undefined
  )?.sign?.branding;
  const reminderOrpc = (
    orpc as { sign?: { reminderSettings?: typeof orpc.sign.reminderSettings } } | undefined
  )?.sign?.reminderSettings;

  const memberSigKey = useMemo(() => ['sign', 'member_signature', 'list', slug] as const, [slug]);
  const stampsKey = useMemo(() => ['sign', 'stamp', 'list', slug] as const, [slug]);
  const brandingKey = useMemo(
    () =>
      brandingOrpc
        ? brandingOrpc.get.queryOptions({ input: {} }).queryKey
        : (['sign', 'branding', 'get', 'noop'] as const),
    [brandingOrpc],
  );
  const depositKey = useMemo(() => ['sign', 'deposit-profile', slug] as const, [slug]);
  const playbookKey = useMemo(() => ['sign', 'playbook-rules', slug] as const, [slug]);
  const reminderKey = useMemo(
    () =>
      reminderOrpc
        ? reminderOrpc.get.queryOptions({ input: {} }).queryKey
        : (['sign', 'reminderSettings', 'get', 'noop'] as const),
    [reminderOrpc],
  );
  const webhooksKey = useMemo(() => ['sign', 'webhooks'] as const, []);
  const apiKeysKey = useMemo(() => ['sign', 'api-keys', slug] as const, [slug]);

  const memberSigData = usePassiveQueryData<{ items?: readonly { kind?: string }[] }>(memberSigKey);
  const stampsData = usePassiveQueryData<{ items?: readonly { status?: string }[] }>(stampsKey);
  const brandingData = usePassiveQueryData<{ configured?: boolean }>(brandingKey);
  const depositData = usePassiveQueryData<{
    profile?: {
      bankCode?: string | null;
      accountNumber?: string | null;
      vietqrFileId?: string | null;
    } | null;
  }>(depositKey);
  const playbookData = usePassiveQueryData<{ items?: readonly { active?: boolean }[] }>(
    playbookKey,
  );
  const reminderData = usePassiveQueryData<{ configured?: boolean }>(reminderKey);
  const webhooksData = usePassiveQueryData<{ items?: readonly { enabled?: boolean }[] }>(
    webhooksKey,
  );
  const apiKeysData = usePassiveQueryData<{ items?: readonly { revokedAt?: string | null }[] }>(
    apiKeysKey,
  );

  const invalidateCa = async () => {
    await queryClient.invalidateQueries({ queryKey: ['sign', 'ca-settings'] });
  };

  const invalidateMemberCa = async () => {
    await queryClient.invalidateQueries({ queryKey: ['sign', 'member-ca-settings'] });
  };

  const memberSaveMutation = useMutation({
    mutationFn: async (input: {
      provider: SignCaProvider;
      label: string;
      certRef: string;
      credentials?: SignCaCredentialsInput;
    }) => {
      setBusyMemberProvider(input.provider);
      return signApi.saveMemberCaConnection({
        provider: input.provider,
        label: input.label,
        certRef: input.certRef,
        status: 'active',
        ...(input.credentials ? { credentials: input.credentials } : {}),
      });
    },
    onSuccess: async () => {
      toast(t('savedToast'));
      await invalidateMemberCa();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setBusyMemberProvider(null),
  });

  const memberTestMutation = useMutation({
    mutationFn: async (input: { connectionId: string; provider: SignCaProvider }) => {
      setBusyMemberProvider(input.provider);
      return signApi.testMemberCaConnection(input.connectionId);
    },
    onSuccess: async () => {
      toast(t('testedToast'));
      await invalidateMemberCa();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setBusyMemberProvider(null),
  });

  const memberVerifyMisaOtpMutation = useMutation({
    mutationFn: async (input: { connectionId: string; otp: string }) => {
      setBusyMemberProvider('misa_wesign');
      return signApi.verifyMemberMisaCaOtp(input);
    },
    onSuccess: async (result) => {
      if (result.lastTestState === 'works') {
        toast(t('misaOtpVerifiedToast'));
      } else {
        toast(t('misaOtpPrompt'), 'error');
      }
      await invalidateMemberCa();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setBusyMemberProvider(null),
  });

  const memberDisableMutation = useMutation({
    mutationFn: async (input: { connectionId: string; provider: SignCaProvider }) => {
      setBusyMemberProvider(input.provider);
      return signApi.disableMemberCaConnection(input.connectionId);
    },
    onSuccess: async () => {
      toast(t('disabledToast'));
      await invalidateMemberCa();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setBusyMemberProvider(null),
  });

  const saveMutation = useMutation({
    mutationFn: async (input: {
      provider: SignCaProvider;
      label: string;
      certRef: string;
      credentials?: SignCaCredentialsInput;
    }) => {
      setBusyProvider(input.provider);
      return signApi.saveCaConnection({
        provider: input.provider,
        label: input.label,
        certRef: input.certRef,
        status: 'active',
        ...(input.credentials ? { credentials: input.credentials } : {}),
      });
    },
    onSuccess: async () => {
      toast(t('savedToast'));
      await invalidateCa();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setBusyProvider(null),
  });

  const testMutation = useMutation({
    mutationFn: async (input: { connectionId: string; provider: SignCaProvider }) => {
      setBusyProvider(input.provider);
      return signApi.testCaConnection(input.connectionId);
    },
    onSuccess: async () => {
      toast(t('testedToast'));
      await invalidateCa();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setBusyProvider(null),
  });

  const verifyMisaOtpMutation = useMutation({
    mutationFn: async (input: { connectionId: string; otp: string }) => {
      setBusyProvider('misa_wesign');
      return signApi.verifyMisaCaOtp(input);
    },
    onSuccess: async (result) => {
      if (result.lastTestState === 'works') {
        toast(t('misaOtpVerifiedToast'));
      } else {
        toast(t('misaOtpPrompt'), 'error');
      }
      await invalidateCa();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setBusyProvider(null),
  });

  const disableMutation = useMutation({
    mutationFn: async (input: { connectionId: string; provider: SignCaProvider }) => {
      setBusyProvider(input.provider);
      return signApi.disableCaConnection(input.connectionId);
    },
    onSuccess: async () => {
      toast(t('disabledToast'));
      await invalidateCa();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setBusyProvider(null),
  });

  const canRenderProfilesSection =
    !orgQuery.isPending && Boolean(orgQuery.data?.role && orgQuery.data.role !== 'viewer');

  const navItems: SignSettingsNavItem[] = useMemo(
    () => [
      ...(!orgQuery.isPending
        ? [
            { id: 'settings-branding', kind: 'branding' as const, label: tSettings('navBranding') },
            { id: 'settings-reminders', kind: 'reminders' as const, label: tSettings('navReminders') },
          ]
        : []),
      ...(canRenderProfilesSection
        ? [
            { id: 'settings-profiles', kind: 'profiles' as const, label: tSettings('navProfiles') },
            { id: 'settings-deposit', kind: 'deposit' as const, label: tSettings('navDeposit') },
          ]
        : []),
      { id: 'settings-playbook', kind: 'playbook' as const, label: tSettings('navPlaybook') },
      { id: 'settings-api-keys', kind: 'api-keys' as const, label: tSettings('navApiKeys') },
      { id: 'settings-ca', kind: 'ca' as const, label: tSettings('navCa') },
      ...(!orgQuery.isPending
        ? [{ id: 'settings-webhooks', kind: 'webhooks' as const, label: tSettings('navWebhooks') }]
        : []),
    ],
    [orgQuery.isPending, canRenderProfilesSection, tSettings],
  );

  const groupedNav = useMemo(() => groupSignSettingsNav(navItems), [navItems]);

  const resolvedTab = navItems.some((item) => item.id === activeTab)
    ? activeTab
    : (navItems[0]?.id ?? 'settings-playbook');

  const activeTabKind = navItems.find((item) => item.id === resolvedTab)?.kind ?? null;

  const readiness = useMemo(
    () =>
      buildSignSettingsReadiness({
        hasPersonalSignature: (memberSigData?.items ?? []).some(
          (item) => item.kind === 'signature',
        ),
        activeOrgStampCount: (stampsData?.items ?? []).filter((stamp) => stamp.status === 'active')
          .length,
        brandingConfigured: Boolean(brandingData?.configured),
        hasDepositProfile: Boolean(
          depositData?.profile?.bankCode ||
            depositData?.profile?.accountNumber ||
            depositData?.profile?.vietqrFileId,
        ),
        activePlaybookRuleCount: (playbookData?.items ?? []).filter((rule) => rule.active).length,
        reminderSettingsConfigured: Boolean(reminderData?.configured),
        activeWebhookCount: (webhooksData?.items ?? []).filter((wh) => wh.enabled).length,
        activeApiKeyCount: (apiKeysData?.items ?? []).filter((key) => key.revokedAt === null)
          .length,
        availableTabKinds: navItems.map((item) => item.kind),
      }),
    [
      memberSigData,
      stampsData,
      brandingData,
      depositData,
      playbookData,
      reminderData,
      webhooksData,
      apiKeysData,
      navItems,
    ],
  );

  const handleJumpToTab = (kind: SignSettingsTabKind) => {
    const targetId = SIGN_SETTINGS_TAB_ID_BY_KIND[kind];
    if (!navItems.some((item) => item.id === targetId)) return;
    setActiveTab(targetId);
    tabButtonRefs.current[kind]?.focus();
  };

  return (
    <PageCanvas>
      <PageHeader title={tSettings('pageTitle')} subtitle={tSettings('pageSubtitle')} />

      {!orgQuery.isPending ? (
        <SignSettingsReadinessBar
          readiness={readiness}
          activeTabKind={activeTabKind}
          onJumpToTab={handleJumpToTab}
          isReadOnly={orgQuery.data?.role === 'viewer'}
          resetKey={slug}
        />
      ) : null}

      <Tabs value={resolvedTab} onValueChange={setActiveTab} className="space-y-6">
        <TabsList
          aria-label={tSettings('navLabel')}
          data-testid="sign-settings-nav"
          className="flex h-auto w-full max-w-full flex-col items-stretch gap-2 rounded-lg border border-border bg-muted/50 p-2 sm:flex-row sm:flex-wrap sm:items-start sm:gap-3 group-data-horizontal/tabs:h-auto"
        >
          {groupedNav.map((group) => (
            <div
              key={group.id}
              role="presentation"
              data-testid={`sign-settings-nav-group-${group.id}`}
              className="flex flex-col gap-1 sm:min-w-0"
            >
              <span
                aria-hidden="true"
                data-testid={`sign-settings-nav-group-label-${group.id}`}
                className="px-1.5 text-xs font-medium text-muted-foreground"
              >
                {tSettingsHub(`groups.${group.id}`)}
              </span>
              <div role="presentation" className="flex flex-wrap items-center gap-1">
                {group.items.map((item) => (
                  <TabsTrigger
                    key={item.id}
                    ref={(el) => {
                      tabButtonRefs.current[item.kind] = el;
                    }}
                    value={item.id}
                    className="flex-none px-3 py-1.5"
                    data-testid={`sign-settings-tab-${item.kind}`}
                  >
                    <SettingsNavIcon kind={item.kind} />
                    <span>{item.label}</span>
                  </TabsTrigger>
                ))}
              </div>
            </div>
          ))}
        </TabsList>

        {!orgQuery.isPending ? (
          <>
            <TabsContent value="settings-branding" keepMounted>
              <SettingsCollapsibleSection id="settings-branding" title={tBranding('title')}>
                <SignBrandingCard slug={slug} role={orgQuery.data?.role} orgName={orgName} />
              </SettingsCollapsibleSection>
            </TabsContent>
            <TabsContent value="settings-reminders" keepMounted>
              <SettingsCollapsibleSection id="settings-reminders" title={tReminders('title')}>
                <div className="space-y-6">
                  <SignReminderSettingsCard slug={slug} role={orgQuery.data?.role} />
                  <SignMessagingSettingsCard slug={slug} role={orgQuery.data?.role} />
                  <SignTemplateCatalogSettingsCard slug={slug} role={orgQuery.data?.role} />
                  <SignApprovalThresholdCard slug={slug} role={orgQuery.data?.role} />
                  <SignReminderTemplatesCard slug={slug} role={orgQuery.data?.role} orgName={orgName} />
                </div>
              </SettingsCollapsibleSection>
            </TabsContent>
          </>
        ) : null}

        {canRenderProfilesSection ? (
          <TabsContent value="settings-profiles" keepMounted>
            <section id="settings-profiles" className="scroll-mt-20">
              <SignMemberSignaturesAndStampsSection slug={slug} />
            </section>
          </TabsContent>
        ) : null}

        {canRenderProfilesSection ? (
          <TabsContent value="settings-deposit" keepMounted>
            <SettingsCollapsibleSection id="settings-deposit" title={tDeposit('title')}>
              <SignDepositProfileSettingsCard slug={slug} />
            </SettingsCollapsibleSection>
          </TabsContent>
        ) : null}

        <TabsContent value="settings-playbook" keepMounted>
          <SettingsCollapsibleSection id="settings-playbook" title={tPlaybook('settingsTitle')}>
            <PlaybookRulesCard slug={slug} role={orgQuery.data?.role} />
          </SettingsCollapsibleSection>
        </TabsContent>

        <TabsContent value="settings-api-keys" keepMounted>
          <section id="settings-api-keys" className="scroll-mt-20 space-y-6">
            <SignApiKeysSection slug={slug} role={orgQuery.data?.role} />
            <SignDeveloperQuickstartCard orgSlug={slug} />
          </section>
        </TabsContent>

        <TabsContent value="settings-ca" keepMounted>
          <section id="settings-ca" className="scroll-mt-20 space-y-8">
            {orgQuery.isPending || memberSettingsQuery.isPending ? (
              <ListSkeleton />
            ) : memberSettingsQuery.error ? (
              <ErrorText>{errorMessage(memberSettingsQuery.error)}</ErrorText>
            ) : (
              <SignSettingsView
                scope="member"
                envelopesHref={slug ? `/${slug}/sign/envelopes` : null}
                role={orgQuery.data?.role}
                settings={memberSettingsQuery.data}
                busyProvider={busyMemberProvider}
                onSaveSandbox={({ label, certRef }) =>
                  memberSaveMutation.mutate({ provider: 'sandbox', label, certRef })
                }
                onSaveLiveProvider={(provider, { label, certRef, credentials }) =>
                  memberSaveMutation.mutate({
                    provider,
                    label,
                    certRef,
                    credentials,
                  })
                }
                onTestConnection={(connectionId, provider) =>
                  memberTestMutation.mutate({ connectionId, provider })
                }
                onVerifyMisaOtp={(connectionId, otp) =>
                  memberVerifyMisaOtpMutation.mutate({ connectionId, otp })
                }
                onDisableConnection={(connectionId, provider) =>
                  memberDisableMutation.mutate({ connectionId, provider })
                }
              />
            )}

            <div className="border-t border-border pt-6 space-y-6">
              {!orgQuery.isPending ? (
                <SignSealConfigCard slug={slug} role={orgQuery.data?.role} />
              ) : null}
              {orgQuery.isPending || settingsQuery.isPending ? (
                <ListSkeleton />
              ) : settingsQuery.error ? (
                <ErrorText>{errorMessage(settingsQuery.error)}</ErrorText>
              ) : (
                <SignSettingsView
                  scope="org"
                  role={orgQuery.data?.role}
                  settings={settingsQuery.data}
                  busyProvider={busyProvider}
                  onSaveSandbox={({ label, certRef }) =>
                    saveMutation.mutate({ provider: 'sandbox', label, certRef })
                  }
                  onSaveLiveProvider={(provider, { label, certRef, credentials }) =>
                    saveMutation.mutate({
                      provider,
                      label,
                      certRef,
                      credentials,
                    })
                  }
                  onTestConnection={(connectionId, provider) =>
                    testMutation.mutate({ connectionId, provider })
                  }
                  onVerifyMisaOtp={(connectionId, otp) =>
                    verifyMisaOtpMutation.mutate({ connectionId, otp })
                  }
                  onDisableConnection={(connectionId, provider) =>
                    disableMutation.mutate({ connectionId, provider })
                  }
                />
              )}
            </div>
          </section>
        </TabsContent>

        {!orgQuery.isPending ? (
          <TabsContent value="settings-webhooks" keepMounted>
            <section id="settings-webhooks" className="scroll-mt-20">
              <SignWebhooksSection role={orgQuery.data?.role} />
            </section>
          </TabsContent>
        ) : null}
      </Tabs>
    </PageCanvas>
  );
}
