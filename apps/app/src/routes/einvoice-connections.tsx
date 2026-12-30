// SPDX-License-Identifier: AGPL-3.0-only
// The e-invoice provider card in Settings (ADR-0044 point 2, issue #2501), with the finance module and only where the deployment offers a provider: owners and
// admins connect the org's own account at a provider (what they type is sealed on the server and never shown back), test the connection, pick the entity's
// default series and disconnect; every member reads the connections, their last test and the series. The card issues nothing and sends no invoice.
// The server enforces every rule; the screen offers only what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { EInvoiceConnection, EInvoiceProviderInfo, EInvoiceSeries, LegalEntity } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConnectorProbeStatus } from '../components/connector-probe-status.tsx';
import { EInvoiceSeriesBadge } from '../components/einvoice-series-badge.tsx';
import { IntegrationConfigDrawer, IntegrationSummaryCard } from '../components/finance/integration-config-drawer.tsx';
import { ErrorText, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { connectFieldKey, decodeSymbol, einvoiceCardShown, fieldIsSecret, seriesKindOf, seriesOf, STATE_KEYS, templateWord } from '../lib/einvoice-connections.ts';
import type { Role } from '../lib/members.ts';

const refresh = async () => {
  await queryClient.invalidateQueries({ queryKey: orpc.einvoice.connections.list.key() });
  await queryClient.invalidateQueries({ queryKey: orpc.einvoice.series.list.key() });
};

const STATUS_KEYS = { active: 'status.active', expired: 'status.expired', revoked: 'status.revoked', error: 'status.error' } as const;

// One series: its template and symbol, read in words, and whether it is the entity's default.
function SeriesRow({ series, canManage }: { series: EInvoiceSeries; canManage: boolean }) {
  const t = useTranslations('einvoiceConnections');
  const parts = decodeSymbol(series.symbol);
  const word = templateWord(series.templateNo);
  const setDefault = useMutation(orpc.einvoice.series.setDefault.mutationOptions({ onSuccess: refresh }));
  return (
    <li data-testid="einvoice-series" className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
      <span className="font-medium tabular-nums">{t('seriesLine', { template: series.templateNo, symbol: series.symbol })}</span>
      <EInvoiceSeriesBadge symbol={series.symbol} />
      <span className="text-muted-foreground">
        {word ? t(word) : t('templateOther', { template: series.templateNo })}
        {parts && ` · ${parts.coded ? t('symbolCoded') : t('symbolUncoded')} · ${t('symbolYear', { year: parts.year })} · ${t('symbolType', { letter: parts.typeLetter })}`}
      </span>
      {series.isDefault ? (
        <Badge variant="secondary" className="accounting-status-badge">{t('defaultSeries')}</Badge>
      ) : (
        canManage && (
          <Button loading={setDefault.isPending} size="sm" variant="ghost" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setDefault.mutate({ seriesId: series.id })}>
            {t('makeDefault')}
          </Button>
        )
      )}
      {setDefault.error && <ErrorText>{errorMessage(setDefault.error)}</ErrorText>}
    </li>
  );
}

function ConnectionItem({ connection, series, entities, canManage }: { connection: EInvoiceConnection; series: readonly EInvoiceSeries[]; entities: readonly LegalEntity[]; canManage: boolean }) {
  const t = useTranslations('einvoiceConnections');
  const tSeries = useTranslations('einvoiceSeries');
  const f = useFormat();
  const [confirming, setConfirming] = useState(false);
  const test = useMutation(orpc.einvoice.connections.test.mutationOptions({ onSuccess: refresh }));
  const disconnect = useMutation(orpc.einvoice.connections.disconnect.mutationOptions({ onSuccess: refresh }));
  const entity = entities.length > 1 ? entities.find((e) => e.id === connection.legalEntityId) : undefined;
  const rows = seriesOf(series, connection);
  const hasNonCoded = rows.some((s) => seriesKindOf(s.symbol) === 'non_coded');
  const hasCashRegister = rows.some((s) => seriesKindOf(s.symbol) === 'cash_register');
  const ownerLeft = connection.statusReason === 'owner_left';
  const live = connection.status === 'active' && !ownerLeft;
  const badgeKey = ownerLeft ? 'status.owner_left' : STATUS_KEYS[connection.status];
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm font-medium">{connection.displayName}</span>
        <Badge variant={live ? 'secondary' : 'outline'} className="accounting-status-badge">{t(badgeKey)}</Badge>
        {entity && <span className="text-xs text-muted-foreground">{entity.name}</span>}
        <span className="text-xs text-muted-foreground tabular-nums">{t('sellerTaxCodeIs', { code: connection.sellerTaxCode })}</span>
      </div>
      {ownerLeft && (
        <p data-testid="einvoice-owner-left" className="mt-1 text-xs text-destructive">
          {t('ownerLeftNotice')}
        </p>
      )}
      <p className="mt-1 text-sm text-muted-foreground" role="status" aria-live="polite" data-testid="einvoice-test-status">
        {connection.lastTestState ? `${t(STATE_KEYS[connection.lastTestState])}${connection.lastTestedAt ? ` · ${t('testedAt', { when: f.dateTime(connection.lastTestedAt) })}` : ''}` : t('neverTested')}
      </p>
      {/* Registration (Decree 254, Circular 91 Art. 6): no adapter reports one today, so every connection says so in words and sends the seller to its provider; never a claim that the seller is registered (#5277). */}
      <p data-testid="einvoice-registration" className="mt-1 text-xs text-muted-foreground">
        {t('registrationNotice')}
      </p>
      {canManage && (
        <div className="mt-2 flex flex-wrap gap-2">
          {live && (
            <Button loading={test.isPending} size="sm" variant="outline" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => test.mutate({ id: connection.id })}>
              {t('test')}
            </Button>
          )}
          {confirming ? (
            <>
              <span className="self-center text-xs text-muted-foreground">{t('disconnectConfirm')}</span>
              <Button loading={disconnect.isPending} size="sm" variant="destructive" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => disconnect.mutate({ id: connection.id })}>
                {t('disconnectYes')}
              </Button>
              <Button size="sm" variant="ghost" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setConfirming(false)}>
                {t('keep')}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setConfirming(true)}>
              {t('disconnect')}
            </Button>
          )}
        </div>
      )}
      {test.error && <ErrorText>{errorMessage(test.error)}</ErrorText>}
      {disconnect.error && <ErrorText>{errorMessage(disconnect.error)}</ErrorText>}
      <p className="mt-3 text-xs font-medium text-muted-foreground">{t('seriesTitle')}</p>
      {rows.length === 0 ? (
        <p className="mt-1 text-sm text-subtle-foreground">{t('noSeries')}</p>
      ) : (
        <>
          <ul className="divide-y">
            {rows.map((s) => (
              <SeriesRow key={s.id} series={s} canManage={canManage && live} />
            ))}
          </ul>
          {hasNonCoded && (
            <p data-testid="einvoice-non-coded-notice" className="mt-2 text-xs text-muted-foreground">
              {tSeries('circular94Notice')}
            </p>
          )}
          {hasCashRegister && (
            <p data-testid="einvoice-cash-register-notice" className="mt-2 text-xs text-muted-foreground">
              {tSeries('circular91CashRegisterNotice')}
            </p>
          )}
        </>
      )}
    </li>
  );
}

// Connect: the provider (when the deployment offers more than one), the entity it issues for (when the org has several), the seller's tax code (only when the entity
// has none), and the fields the provider names. What is typed goes to the server once, sealed there, and is cleared here at once.
function ConnectForm({
  providers,
  entities,
  onDirtyChange,
}: {
  providers: readonly EInvoiceProviderInfo[];
  entities: readonly LegalEntity[];
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useTranslations('einvoiceConnections');
  const tp = useTranslations('connectorProbe');
  const [providerId, setProviderId] = useState(providers[0]?.id ?? '');
  const defaultEntity = entities.find((e) => e.isDefault) ?? entities[0];
  const [entityId, setEntityId] = useState(defaultEntity?.id ?? '');
  const [taxCode, setTaxCode] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const providerKey = useId();
  const entityKey = useId();
  const taxKey = useId();
  const fieldsPrefix = useId();
  const provider = providers.find((p) => p.id === providerId) ?? providers[0];
  const entity = entities.find((e) => e.id === entityId) ?? defaultEntity;
  // Pre-save probe (#8836, PROBE-2): gcTime: 0 so candidate secrets never linger in cache; inputs stay intact on failed probe so the user can fix a typo and re-test.
  const probe = useMutation({
    ...orpc.einvoice.connections.testDraft.mutationOptions(),
    gcTime: 0,
  });
  const probeResetRef = useRef(probe.reset);
  probeResetRef.current = probe.reset;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(
    () => () => {
      setFields({});
      setTaxCode('');
      probeResetRef.current();
      onDirtyChangeRef.current?.(false);
    },
    [],
  );
  const isDirty = taxCode.trim() !== '' || Object.values(fields).some((v) => v.trim() !== '');
  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);
  const connect = useMutation({
    ...orpc.einvoice.connections.connect.mutationOptions({
      onSuccess: async () => {
        setFields({});
        setTaxCode('');
        probe.reset();
        connect.reset();
        await refresh();
      },
    }),
    gcTime: 0,
  });
  if (!provider) return null;
  const requiredFieldsFilled = provider.connectFields.every((name) => (fields[name] ?? '').trim() !== '');
  const testConnection = () => {
    if (!requiredFieldsFilled) return;
    probe.mutate({
      provider: provider.id,
      legalEntityId: entity?.id ?? null,
      sellerTaxCode: entity?.taxCode ? null : taxCode.trim() || null,
      fields: Object.fromEntries(provider.connectFields.map((name) => [name, (fields[name] ?? '').trim()])),
    });
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    connect.mutate({
      provider: provider.id,
      legalEntityId: entity?.id ?? null,
      sellerTaxCode: entity?.taxCode ? null : taxCode.trim() || null,
      fields: Object.fromEntries(provider.connectFields.map((name) => [name, fields[name] ?? ''])),
    });
  };
  return (
    <form className="mt-4 space-y-2" onSubmit={submit} aria-label={t('connectTitle')} noValidate>
      <p className="text-xs font-medium text-muted-foreground">{t('connectTitle')}</p>
      {provider.offline && <p className="text-xs text-subtle-foreground">{t('offlineNote')}</p>}
      <div className="flex flex-wrap items-end gap-2">
        {providers.length > 1 && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={providerKey} className="text-xs font-normal text-muted-foreground">
              {t('provider')}
            </Label>
            <NativeSelect
              id={providerKey}
              className="min-w-48 min-h-11 [&_select]:min-h-11"
              value={provider.id}
              onChange={(e) => {
                setProviderId(e.target.value);
                probe.reset();
              }}
            >
              {providers.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.offline ? t('providerOffline') : p.id}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {entities.length > 1 && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={entityKey} className="text-xs font-normal text-muted-foreground">
              {t('entity')}
            </Label>
            <NativeSelect
              id={entityKey}
              className="min-w-48 min-h-11 [&_select]:min-h-11"
              value={entity?.id ?? ''}
              onChange={(e) => {
                setEntityId(e.target.value);
                probe.reset();
              }}
            >
              {entities.map((e) => (
                <NativeSelectOption key={e.id} value={e.id}>
                  {e.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {entity && !entity.taxCode && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={taxKey} className="text-xs font-normal text-muted-foreground">
              {t('taxCode')}
            </Label>
            <Input
              id={taxKey}
              className="min-w-48 min-h-11"
              maxLength={20}
              inputMode="numeric"
              value={taxCode}
              onChange={(e) => {
                setTaxCode(e.target.value);
                probe.reset();
              }}
            />
          </div>
        )}
        {provider.connectFields.map((name, index) => {
          const fieldId = `${fieldsPrefix}-${index}`;
          const labelKey = connectFieldKey(name);
          return (
            <div key={name} className="flex flex-col gap-1">
              <Label htmlFor={fieldId} className="text-xs font-normal text-muted-foreground">
                {labelKey ? t(labelKey) : t('connectFields.fallback', { index: String(index + 1) })}
              </Label>
              <Input
                id={fieldId}
                className="min-w-48 min-h-11"
                maxLength={500}
                autoComplete="off"
                type={fieldIsSecret(name) ? 'password' : 'text'}
                value={fields[name] ?? ''}
                onChange={(e) => {
                  setFields((previous) => ({ ...previous, [name]: e.target.value }));
                  probe.reset();
                }}
              />
            </div>
          );
        })}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="einvoice-test-draft"
          loading={probe.isPending}
          disabled={!requiredFieldsFilled || probe.isPending}
          onClick={testConnection}
        >
          {probe.isPending ? tp('testing') : tp('buttonBeforeSave')}
        </Button>
        <Button loading={connect.isPending} type="submit" variant="outline" size="sm" className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
          {t('connect')}
        </Button>
      </div>
      <ConnectorProbeStatus result={probe.data} error={probe.error} />
      {provider.connectFields.length > 0 && <p className="text-xs text-subtle-foreground">{t('fieldsNote')}</p>}
      {entity && !entity.taxCode && <p className="text-xs text-subtle-foreground">{t('taxCodeHint')}</p>}
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

export function EInvoiceConnectionsCard({
  role,
  layout = 'drawer',
}: {
  role: Role;
  layout?: 'drawer' | 'inline';
}) {
  const t = useTranslations('einvoiceConnections');
  const tDrawer = useTranslations('integrationsHub.drawer');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const canManage = role === 'owner' || role === 'admin';
  const providers = useQuery(orpc.einvoice.providers.queryOptions());
  const connections = useQuery(orpc.einvoice.connections.list.queryOptions());
  const series = useQuery(orpc.einvoice.series.list.queryOptions());
  const entities = useQuery({ ...orpc.legalEntities.list.queryOptions(), enabled: canManage });
  const offered = providers.data ?? [];
  const list = connections.data ?? [];
  const loading = providers.isLoading || connections.isLoading || series.isLoading || (canManage && entities.isLoading);
  const failure = providers.error ?? connections.error ?? series.error ?? entities.error;
  // No provider on and nothing connected: nothing to show, so a deployment that offers none draws no card.
  if (!loading && !failure && !einvoiceCardShown(offered, list)) return null;

  const needsAttention = (c: EInvoiceConnection) =>
    c.status !== 'active' ||
    c.statusReason === 'owner_left' ||
    (c.lastTestState !== null && c.lastTestState !== 'works' && c.lastTestState !== 'signing_needs_person');
  const attentionCount = list.filter(needsAttention).length;
  const activeCount = list.filter((c) => !needsAttention(c)).length;
  const summaryStatusLabel = loading
    ? undefined
    : failure
      ? tDrawer('loadErrorStatus')
      : attentionCount > 0
        ? tDrawer('attentionSummary', { count: String(attentionCount) })
        : activeCount > 0
          ? tDrawer('connectedSummary', { count: String(activeCount) })
          : tDrawer('disconnectedSummary');
  const summaryStatusVariant = failure
    ? 'destructive'
    : attentionCount > 0
      ? 'warning'
      : activeCount > 0
        ? 'success'
        : 'secondary';
  const body = loading ? (
    <div aria-busy="true" className="mt-3" data-testid="einvoice-connections-skeleton">
      <RowsSkeleton rows={3} className="mt-0 accounting-shimmer" />
    </div>
  ) : failure ? (
    <div className="accounting-panel-reveal mt-3">
      <ErrorText>{errorMessage(failure)}</ErrorText>
    </div>
  ) : (
    <>
      {list.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('noConnections')}</p>
      ) : (
        <div className="accounting-table-region accounting-entry-reveal -mx-1 px-1">
          <ul className="mt-3 divide-y">
            {list.map((c) => (
              <ConnectionItem key={c.id} connection={c} series={series.data ?? []} entities={entities.data ?? []} canManage={canManage} />
            ))}
          </ul>
        </div>
      )}
      {canManage && <ConnectForm providers={offered} entities={entities.data ?? []} onDirtyChange={setFormDirty} />}
    </>
  );

  if (layout === 'inline') {
    return (
      <Card className="block p-4" role="region" aria-label={t('title')}>
        <p className="text-sm font-medium text-muted-foreground">{t('title')}</p>
        <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
        {body}
      </Card>
    );
  }

  return (
    <>
      <IntegrationSummaryCard
        role="region"
        ariaLabel={t('title')}
        testId="einvoice-summary-card"
        triggerTestId="einvoice-open-drawer"
        title={t('title')}
        description={failure ? errorMessage(failure) : t('intro')}
        statusLabel={summaryStatusLabel}
        statusVariant={summaryStatusVariant}
        meta={!failure && list.length > 0 ? <span className="tabular-nums">{list.map((c) => c.displayName).join(' · ')}</span> : undefined}
        actionLabel={canManage ? tDrawer('configure') : tDrawer('viewDetails')}
        actionVariant={failure || attentionCount > 0 ? 'default' : activeCount > 0 ? 'outline' : 'default'}
        onOpen={() => setDrawerOpen(true)}
      />
      <IntegrationConfigDrawer
        open={drawerOpen}
        onClose={() => {
          setFormDirty(false);
          setDrawerOpen(false);
        }}
        title={t('title')}
        description={t('intro')}
        statusLabel={summaryStatusLabel}
        statusVariant={summaryStatusVariant}
        closeLabel={tDrawer('closeLabel')}
        dirty={formDirty}
        dirtyGuardTitle={tDrawer('dirtyTitle')}
        dirtyDiscardLabel={tDrawer('dirtyDiscard')}
        dirtyKeepEditingLabel={tDrawer('dirtyKeep')}
        testId="einvoice-config-drawer"
      >
        {body}
      </IntegrationConfigDrawer>
    </>
  );
}
