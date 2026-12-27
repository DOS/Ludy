// SPDX-License-Identifier: AGPL-3.0-only
// Settings > Integrations > Tingee Collection card (Issue #9533):
// Sealed Client ID + Secret Token setup, 1-click Test-Before-Save probe, R3 step-up prompt,
// webhook URL copy and rotation, collection-only permission checklist, and offline sandbox mode.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { PaymentCollectionProviderKey } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { ConnectorProbeStatus } from '../connector-probe-status.tsx';
import { StepUpPrompt } from '../two-factor.tsx';
import { ErrorText, FieldError, fieldControl, focusFirstInvalid, LoadError, useFieldErrors } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { serverOrigin } from '../../lib/api-base.ts';
import type { Role } from '../../lib/members.ts';
import { collectionLiveWebhookUrl } from '../../lib/tingee-collection.ts';

const isStepUpError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'STEP_UP_REQUIRED';

export interface TingeeCollectionCardProps {
  role: Role;
  tingeeOffered: boolean;
}

export function TingeeCollectionCard({ role, tingeeOffered }: TingeeCollectionCardProps) {
  const t = useTranslations('tingeeCollection.settings');
  const tc = useTranslations('tingeeCollection');
  const f = useFormat();
  const canManage = role === 'owner' || role === 'admin';
  const [mode, setMode] = useState<PaymentCollectionProviderKey>(tingeeOffered ? 'tingee' : 'sandbox');
  const [clientId, setClientId] = useState('');
  const [secretToken, setSecretToken] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [sandboxProbeMessage, setSandboxProbeMessage] = useState<string | null>(null);
  const [pendingConnect, setPendingConnect] = useState<{ clientId: string; secretToken: string; displayName?: string | undefined } | null>(null);
  const [generatedHookKey, setGeneratedHookKey] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);

  const headingId = useId();
  const clientIdId = useId();
  const secretId = useId();
  const displayNameId = useId();

  const intents = useQuery(orpc.paymentCollection.listIntents.queryOptions({ input: { limit: 100 } }));
  const vas = useQuery(orpc.paymentCollection.listVas.queryOptions({ input: { status: 'active', limit: 100 } }));
  const connections = useQuery({ ...orpc.bankFeeds.connections.queryOptions(), enabled: canManage && tingeeOffered });

  const tingeeConnection = (connections.data ?? []).find((c) => c.provider === 'bank_tingee' && c.status === 'active') ?? null;

  const hookStatus = useQuery({
    ...orpc.paymentCollection.hookStatus.queryOptions({
      input: { connectionId: tingeeConnection?.id ?? '' },
    }),
    enabled: Boolean(canManage && tingeeOffered && tingeeConnection?.id),
  });

  const rotateHook = useMutation({
    ...orpc.paymentCollection.rotateHook.mutationOptions({
      onSuccess: async (res) => {
        setGeneratedHookKey(res.key);
        setConfirmRotate(false);
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.hookStatus.key() });
      },
    }),
    gcTime: 0,
  });
  const rotateResetRef = useRef(rotateHook.reset);
  rotateResetRef.current = rotateHook.reset;

  const fields = useFieldErrors<'clientId' | 'secretToken'>((field) => {
    if (field === 'clientId') return clientId.trim() ? null : t('clientIdNeeded');
    return secretToken.trim() ? null : t('secretNeeded');
  });

  // Pre-save 1-click probe: gcTime: 0 so candidate secrets never linger in query cache.
  const probe = useMutation({
    ...orpc.bankFeeds.testTingee.mutationOptions(),
    gcTime: 0,
  });
  const probeResetRef = useRef(probe.reset);
  probeResetRef.current = probe.reset;

  useEffect(
    () => () => {
      setClientId('');
      setSecretToken('');
      setPendingConnect(null);
      setGeneratedHookKey(null);
      setConfirmRotate(false);
      probeResetRef.current();
      rotateResetRef.current();
    },
    [],
  );

  const connect = useMutation({
    ...orpc.bankFeeds.connectTingee.mutationOptions({
      onSuccess: async () => {
        setClientId('');
        setSecretToken('');
        setDisplayName('');
        setPendingConnect(null);
        fields.reset();
        probe.reset();
        await queryClient.invalidateQueries({ queryKey: orpc.bankFeeds.connections.key() });
      },
      onError: (err, vars) => {
        setSecretToken('');
        if (isStepUpError(err)) {
          setPendingConnect(vars);
        } else {
          setPendingConnect(null);
        }
      },
    }),
    gcTime: 0,
  });

  const pendingIntentCount = (intents.data ?? []).filter((i) => i.status === 'pending').length;
  const paidIntentCount = (intents.data ?? []).filter((i) => i.status === 'paid').length;
  const activeVaCount = (vas.data ?? []).filter((v) => v.status === 'active').length;

  const origin = typeof window === 'undefined' ? '' : serverOrigin();
  const webhookEndpoint = canManage && generatedHookKey ? collectionLiveWebhookUrl(origin, 'tingee', generatedHookKey) : '';

  const runSandboxProbe = async () => {
    setSandboxProbeMessage(null);
    const [nextIntents, nextVas] = await Promise.all([intents.refetch(), vas.refetch()]);
    const intentCount = (nextIntents.data ?? []).filter((i) => i.status === 'pending').length;
    const vaCount = (nextVas.data ?? []).filter((v) => v.status === 'active').length;
    setSandboxProbeMessage(t('sandboxProbeOk', { intents: String(intentCount), vas: String(vaCount) }));
  };

  const runTingeeProbe = () => {
    if (!clientId.trim() || !secretToken.trim()) return;
    probe.mutate({ clientId: clientId.trim(), secretToken: secretToken.trim() });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['clientId', 'secretToken'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    connect.mutate({
      clientId: clientId.trim(),
      secretToken: secretToken.trim(),
      ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
    });
  };

  return (
    <Card
      className="@container/tingee-settings block p-4 transition-colors motion-reduce:transition-none"
      role="region"
      aria-labelledby={headingId}
      data-testid="tingee-collection-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 id={headingId} className="break-words text-sm font-medium text-foreground">
            {t('title')}
          </h3>
          <p className="mt-1 break-words text-xs text-muted-foreground">{t('intro')}</p>
        </div>
        <Badge variant={tingeeConnection ? 'brand' : 'secondary'} data-testid="tingee-collection-status">
          {tingeeConnection ? t('connectedBadge') : t('disconnectedBadge')}
        </Badge>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 @sm/tingee-settings:grid-cols-3">
        <div className="min-w-0 rounded-lg border border-border bg-muted/30 px-3 py-2">
          <p className="break-words text-xs text-subtle-foreground">{t('statsIntents')}</p>
          <p className="mt-0.5 text-base font-semibold text-foreground tabular-nums" data-testid="tingee-stat-pending">
            {pendingIntentCount}
          </p>
        </div>
        <div className="min-w-0 rounded-lg border border-border bg-muted/30 px-3 py-2">
          <p className="break-words text-xs text-subtle-foreground">{t('statsPaid')}</p>
          <p className="mt-0.5 text-base font-semibold text-foreground tabular-nums" data-testid="tingee-stat-paid">
            {paidIntentCount}
          </p>
        </div>
        <div className="min-w-0 rounded-lg border border-border bg-muted/30 px-3 py-2">
          <p className="break-words text-xs text-subtle-foreground">{t('statsVas')}</p>
          <p className="mt-0.5 text-base font-semibold text-foreground tabular-nums" data-testid="tingee-stat-vas">
            {activeVaCount}
          </p>
        </div>
      </div>

      {(intents.error || vas.error) && (
        <div className="mt-3">
          <LoadError
            error={intents.error ?? vas.error}
            refetch={() => Promise.all([intents.refetch(), vas.refetch()])}
            isFetching={intents.isFetching || vas.isFetching}
          />
        </div>
      )}

      <div className="mt-4 min-w-0 space-y-2">
        <p className="text-xs font-medium text-muted-foreground">{t('modeLabel')}</p>
        <SegmentedControl
          value={mode}
          onValueChange={(next) => {
            setMode(next as PaymentCollectionProviderKey);
            setSandboxProbeMessage(null);
          }}
          size="sm"
          className="max-w-full flex-wrap"
          aria-label={t('modeLabel')}
          data-testid="tingee-mode-toggle"
        >
          <SegmentedControlItem value="sandbox" className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
            {t('modeSandbox')}
          </SegmentedControlItem>
          <SegmentedControlItem value="tingee" className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
            {t('modeTingee')}
          </SegmentedControlItem>
        </SegmentedControl>
      </div>

      {mode === 'sandbox' ? (
        <div className="mt-3 space-y-3 rounded-lg border border-border bg-muted/20 p-3" data-testid="tingee-sandbox-panel">
          <p className="text-xs text-muted-foreground">{t('sandboxHint')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              loading={intents.isFetching || vas.isFetching}
              onClick={() => void runSandboxProbe()}
              data-testid="tingee-sandbox-probe-button"
            >
              {t('sandboxProbeButton')}
            </Button>
          </div>
          {sandboxProbeMessage && (
            <p className="text-xs font-medium text-positive" role="status" data-testid="tingee-sandbox-probe-status">
              {sandboxProbeMessage}
            </p>
          )}
        </div>
      ) : !canManage ? (
        <Alert className="mt-3">
          <AlertDescription>{t('readOnlyNotice')}</AlertDescription>
        </Alert>
      ) : !tingeeOffered ? (
        <Alert className="mt-3" data-testid="tingee-live-unavailable">
          <AlertDescription>{t('liveUnavailable')}</AlertDescription>
        </Alert>
      ) : (
        <form className="mt-4 space-y-3" onSubmit={handleSubmit} aria-label={t('title')} noValidate data-testid="tingee-collection-form">
          <div className="rounded-lg border border-border bg-muted/20 p-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">{t('guideTitle')}</p>
            <ol className="mt-1.5 list-decimal space-y-1 pl-4">
              <li>{t('guideStep1')}</li>
              <li>{t('guideStep2')}</li>
              <li>{t('guideStep3')}</li>
              <li>{t('guideStep4')}</li>
            </ol>
          </div>

          <div className="grid grid-cols-1 gap-3 @md/tingee-settings:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor={clientIdId} className="text-xs font-normal text-muted-foreground">
                {t('clientIdLabel')}
              </Label>
              <Input
                {...fieldControl(clientIdId, { error: Boolean(fields.of('clientId')) })}
                className="min-h-11"
                maxLength={200}
                autoComplete="off"
                spellCheck={false}
                value={clientId}
                onChange={(e) => {
                  setClientId(e.target.value);
                  fields.edit('clientId');
                  probe.reset();
                }}
                onBlur={(e) => fields.blur('clientId', e.target.value)}
                data-testid="tingee-collection-client-id"
              />
              <FieldError id={clientIdId}>{fields.of('clientId')}</FieldError>
            </div>

            <div className="flex flex-col gap-1">
              <Label htmlFor={secretId} className="text-xs font-normal text-muted-foreground">
                {t('secretLabel')}
              </Label>
              <Input
                {...fieldControl(secretId, { error: Boolean(fields.of('secretToken')) })}
                className="min-h-11"
                type="password"
                maxLength={200}
                autoComplete="new-password"
                spellCheck={false}
                value={secretToken}
                onChange={(e) => {
                  setSecretToken(e.target.value);
                  fields.edit('secretToken');
                  probe.reset();
                }}
                onBlur={(e) => fields.blur('secretToken', e.target.value)}
                data-testid="tingee-collection-secret"
              />
              <FieldError id={secretId}>{fields.of('secretToken')}</FieldError>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <Label htmlFor={displayNameId} className="text-xs font-normal text-muted-foreground">
              {t('displayNameLabel')}
            </Label>
            <Input
              id={displayNameId}
              className="min-h-11"
              maxLength={200}
              placeholder={t('displayNamePlaceholder')}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              loading={probe.isPending}
              disabled={!clientId.trim() || !secretToken.trim() || probe.isPending || connect.isPending}
              onClick={runTingeeProbe}
              data-testid="tingee-collection-probe-button"
            >
              {probe.isPending ? t('probing') : t('probeButton')}
            </Button>
            <Button
              type="submit"
              variant="default"
              className="min-h-11"
              loading={connect.isPending}
              disabled={probe.isPending || connect.isPending}
              data-testid="tingee-collection-save-button"
            >
              {t('saveButton')}
            </Button>
          </div>

          <ConnectorProbeStatus result={probe.data} error={probe.error} />
          {connect.error && !isStepUpError(connect.error) && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
        </form>
      )}

      {canManage && tingeeOffered && tingeeConnection && (
        <div className="mt-4 space-y-2.5 border-t border-border pt-3" data-testid="tingee-webhook-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">{t('webhookTitle')}</p>
            {hookStatus.data && (
              <Badge
                variant={hookStatus.data.stopped ? 'destructive' : hookStatus.data.exists ? 'brand' : 'outline'}
                data-testid="tingee-webhook-status-badge"
              >
                {hookStatus.data.stopped
                  ? t('webhookStopped')
                  : hookStatus.data.exists
                    ? t('webhookActive')
                    : t('webhookNotSet')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-subtle-foreground">{t('webhookHint')}</p>
          {hookStatus.data?.lastSeenAt && (
            <p className="text-xs text-subtle-foreground">
              {t('webhookLastSeen', { date: f.date(hookStatus.data.lastSeenAt) })}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {confirmRotate && hookStatus.data?.exists ? (
              <div className="w-full space-y-2 rounded-lg border border-border bg-muted/20 p-3" data-testid="tingee-webhook-rotate-confirm">
                <p className="text-xs font-medium text-foreground">{t('webhookRotateConfirmTitle')}</p>
                <p className="text-xs text-subtle-foreground">{t('webhookRotateConfirmBody')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    className="min-h-11"
                    loading={rotateHook.isPending}
                    onClick={() => rotateHook.mutate({ connectionId: tingeeConnection.id })}
                    data-testid="tingee-webhook-rotate-confirm-button"
                  >
                    {t('webhookRotateConfirmAction')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 min-w-11 focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={rotateHook.isPending}
                    onClick={() => setConfirmRotate(false)}
                    aria-label={tc('invoice.closePanel')}
                  >
                    ×
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                loading={rotateHook.isPending}
                onClick={() => {
                  if (hookStatus.data?.exists) {
                    setConfirmRotate(true);
                  } else {
                    rotateHook.mutate({ connectionId: tingeeConnection.id });
                  }
                }}
                data-testid="tingee-webhook-rotate-button"
              >
                {hookStatus.data?.exists ? t('webhookRotateButton') : t('webhookGenerateButton')}
              </Button>
            )}
          </div>
          {rotateHook.error && <ErrorText>{errorMessage(rotateHook.error)}</ErrorText>}
          {webhookEndpoint && (
            <div className="space-y-1.5" data-testid="tingee-webhook-generated">
              <p className="text-xs font-medium text-positive" role="status">
                {t('webhookRotatedNotice')}
              </p>
              <CopyField
                label={t('webhookCopyLabel')}
                value={webhookEndpoint}
                copyLabel={tc('copy')}
                copiedLabel={tc('copied')}
              />
            </div>
          )}
        </div>
      )}

      {pendingConnect && (
        <StepUpPrompt
          action={t('stepUpAction')}
          onVerified={() => {
            const payload = pendingConnect;
            setPendingConnect(null);
            connect.mutate(payload);
          }}
          onCancel={() => {
            setPendingConnect(null);
            setSecretToken('');
            connect.reset();
          }}
        />
      )}
    </Card>
  );
}
