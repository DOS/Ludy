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
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ConnectorProbeStatus } from '../connector-probe-status.tsx';
import { StepUpPrompt } from '../two-factor.tsx';
import { ErrorText, FieldError, fieldControl, focusFirstInvalid, LoadError, useFieldErrors } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { serverOrigin } from '../../lib/api-base.ts';
import { hookAddress } from '../../lib/bank-feeds.ts';
import type { Role } from '../../lib/members.ts';
import { collectionWebhookUrl } from '../../lib/tingee-collection.ts';

const isStepUpError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'STEP_UP_REQUIRED';

export interface TingeeCollectionCardProps {
  role: Role;
  tingeeOffered: boolean;
}

export function TingeeCollectionCard({ role, tingeeOffered }: TingeeCollectionCardProps) {
  const t = useTranslations('tingeeCollection.settings');
  const canManage = role === 'owner' || role === 'admin';
  const [mode, setMode] = useState<PaymentCollectionProviderKey>(tingeeOffered ? 'tingee' : 'sandbox');
  const [clientId, setClientId] = useState('');
  const [secretToken, setSecretToken] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [sandboxProbeMessage, setSandboxProbeMessage] = useState<string | null>(null);
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false);
  const [rotatedHookUrl, setRotatedHookUrl] = useState<string | null>(null);
  const [pendingConnect, setPendingConnect] = useState<{ clientId: string; secretToken: string; displayName?: string | undefined } | null>(null);
  const [pendingRotateConnectionId, setPendingRotateConnectionId] = useState<string | null>(null);

  const headingId = useId();
  const clientIdId = useId();
  const secretId = useId();
  const displayNameId = useId();

  const org = useQuery(orpc.org.get.queryOptions());
  const intents = useQuery(orpc.paymentCollection.listIntents.queryOptions({ input: { limit: 100 } }));
  const vas = useQuery(orpc.paymentCollection.listVas.queryOptions({ input: { status: 'active', limit: 100 } }));
  const connections = useQuery({ ...orpc.bankFeeds.connections.queryOptions(), enabled: canManage && tingeeOffered });

  const tingeeConnection = (connections.data ?? []).find((c) => c.provider === 'bank_tingee' && c.status === 'active') ?? null;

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
      probeResetRef.current();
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

  const rotateHook = useMutation({
    ...orpc.bankFeeds.hookSet.mutationOptions({
      onSuccess: async (data) => {
        setRotateConfirmOpen(false);
        setPendingRotateConnectionId(null);
        setRotatedHookUrl(hookAddress(serverOrigin(), 'bank_tingee', data.key));
        await queryClient.invalidateQueries({ queryKey: orpc.bankFeeds.hook.key() });
      },
      onError: (err, vars) => {
        if (isStepUpError(err)) {
          setRotateConfirmOpen(false);
          setPendingRotateConnectionId(vars.connectionId);
        }
      },
    }),
    gcTime: 0,
  });

  const pendingIntentCount = (intents.data ?? []).filter((i) => i.status === 'pending').length;
  const paidIntentCount = (intents.data ?? []).filter((i) => i.status === 'paid').length;
  const activeVaCount = (vas.data ?? []).filter((v) => v.status === 'active').length;

  const orgId = org.data?.orgId ?? '';
  const webhookEndpoint = orgId ? collectionWebhookUrl(serverOrigin(), mode, orgId) : '';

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
          <h3 id={headingId} className="text-sm font-medium text-foreground">
            {t('title')}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">{t('intro')}</p>
        </div>
        <Badge variant={tingeeConnection ? 'brand' : 'secondary'} data-testid="tingee-collection-status">
          {tingeeConnection ? t('connectedBadge') : t('disconnectedBadge')}
        </Badge>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 @sm/tingee-settings:grid-cols-3">
        <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
          <p className="text-xs text-subtle-foreground">{t('statsIntents')}</p>
          <p className="mt-0.5 text-base font-semibold text-foreground tabular-nums" data-testid="tingee-stat-pending">
            {pendingIntentCount}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
          <p className="text-xs text-subtle-foreground">{t('statsPaid')}</p>
          <p className="mt-0.5 text-base font-semibold text-foreground tabular-nums" data-testid="tingee-stat-paid">
            {paidIntentCount}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
          <p className="text-xs text-subtle-foreground">{t('statsVas')}</p>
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

      <div className="mt-4 space-y-2">
        <p className="text-xs font-medium text-muted-foreground">{t('modeLabel')}</p>
        <SegmentedControl
          value={mode}
          onValueChange={(next) => {
            setMode(next as PaymentCollectionProviderKey);
            setSandboxProbeMessage(null);
          }}
          size="sm"
          aria-label={t('modeLabel')}
          data-testid="tingee-mode-toggle"
        >
          <SegmentedControlItem value="sandbox">{t('modeSandbox')}</SegmentedControlItem>
          <SegmentedControlItem value="tingee">{t('modeTingee')}</SegmentedControlItem>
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

      {webhookEndpoint && (
        <div className="mt-4 space-y-2 border-t border-border pt-3" data-testid="tingee-webhook-section">
          <p className="text-xs font-medium text-foreground">{t('webhookTitle')}</p>
          <p className="text-xs text-subtle-foreground">{t('webhookHint')}</p>
          <CopyField label={t('webhookCopyLabel')} value={webhookEndpoint} />
          {rotatedHookUrl && (
            <div className="space-y-1.5 pt-1" data-testid="tingee-webhook-rotated">
              <p className="text-xs text-positive" role="status">
                {t('webhookRotatedNotice')}
              </p>
              <CopyField value={rotatedHookUrl} />
            </div>
          )}
          {canManage && tingeeConnection && (
            <div className="pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                loading={rotateHook.isPending}
                onClick={() => setRotateConfirmOpen(true)}
                data-testid="tingee-webhook-rotate-button"
              >
                {t('webhookRotateButton')}
              </Button>
            </div>
          )}
          {rotateHook.error && !isStepUpError(rotateHook.error) && <ErrorText>{errorMessage(rotateHook.error)}</ErrorText>}
        </div>
      )}

      {rotateConfirmOpen && tingeeConnection && (
        <ConfirmDialog
          open={rotateConfirmOpen}
          onOpenChange={setRotateConfirmOpen}
          title={t('webhookRotateConfirmTitle')}
          description={t('webhookRotateConfirmBody')}
          confirm={t('webhookRotateConfirmAction')}
          destructive
          disabled={rotateHook.isPending}
          onConfirm={() => rotateHook.mutate({ connectionId: tingeeConnection.id })}
        />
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

      {pendingRotateConnectionId && (
        <StepUpPrompt
          action={t('webhookRotateConfirmTitle')}
          onVerified={() => {
            const connectionId = pendingRotateConnectionId;
            setPendingRotateConnectionId(null);
            rotateHook.mutate({ connectionId });
          }}
          onCancel={() => {
            setPendingRotateConnectionId(null);
            rotateHook.reset();
          }}
        />
      )}
    </Card>
  );
}
