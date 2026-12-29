// SPDX-License-Identifier: AGPL-3.0-only
// The MISA AMIS Kế toán card in Settings (#3875, S2 of #3854), with the finance module and only where the deployment offers the connector or the org already has a connection: owners and
// admins connect an entity by typing the access code they made in AMIS (it is sealed on the server and never shown back: the screen only says since when the connection exists) and
// disconnect it; every member reads the connections. The card sends nothing to AMIS: pushing vouchers is a later slice. The server enforces every rule; the screen offers only what can succeed.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { MISA_AMIS_PRODUCTS, type LegalEntity, type MisaAmisConnection, type MisaAmisProduct } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { IntegrationConfigDrawer, IntegrationSummaryCard } from '../components/finance/integration-config-drawer.tsx';
import { MisaAmisPreviewPanel } from '../components/misa-amis-preview-panel.tsx';
import { MisaAmisPushList } from '../components/misa-amis-push-panel.tsx';
import { ConnectorProbeStatus } from '../components/connector-probe-status.tsx';
import { ErrorText, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { connectableEntities, misaAmisCardShown } from '../lib/misa-amis-connections.ts';
import { pushOffer } from '../lib/misa-amis-push.ts';
import type { Role } from '../lib/members.ts';

const refresh = async () => {
  await queryClient.invalidateQueries({ queryKey: orpc.misaAmis.connections.list.key() });
};

const STATUS_KEYS = { active: 'status.active', expired: 'status.expired', revoked: 'status.revoked', error: 'status.error' } as const;
const TEST_STATE_KEYS = { works: 'testState.works', wrong_credentials: 'testState.wrong_credentials', unreachable: 'testState.unreachable' } as const;
// MISA ASP's connection (#4111, S2 of #4103) has its own words for a refused or unreachable test: they name ASP, not AMIS.
const TEST_STATE_KEYS_ASP = { works: 'testState.works', wrong_credentials: 'testStateAsp.wrong_credentials', unreachable: 'testStateAsp.unreachable' } as const;
// The test runs in the worker: after it is queued the list is read again every two seconds until the time of the last test changes, for half a minute at most.
const TEST_POLL_MS = 2000;
const TEST_WAIT_MS = 30_000;

function ConnectionItem({ connection, entities, canManage, pushOffered }: { connection: MisaAmisConnection; entities: readonly LegalEntity[]; canManage: boolean; pushOffered: boolean }) {
  const t = useTranslations('misaAmisConnections');
  const f = useFormat();
  const disconnect = useMutation(orpc.misaAmis.connections.disconnect.mutationOptions({ onSuccess: refresh }));
  // What the time of the last test was when the test was asked for: the answer has landed once it changes.
  const [waiting, setWaiting] = useState<{ from: string | null; until: number } | null>(null);
  const [slow, setSlow] = useState(false);
  const test = useMutation(
    orpc.misaAmis.connections.test.mutationOptions({
      onMutate: () => setSlow(false),
      onSuccess: () => setWaiting({ from: connection.lastTestedAt, until: Date.now() + TEST_WAIT_MS }),
    }),
  );
  // A result that lands late (a refetch on focus, say) takes the "no result yet" note away.
  useEffect(() => setSlow(false), [connection.lastTestedAt]);
  useEffect(() => {
    if (waiting === null) return;
    if (connection.lastTestedAt !== waiting.from) {
      setWaiting(null);
      return;
    }
    const timer = setInterval(() => {
      if (Date.now() > waiting.until) {
        setWaiting(null);
        setSlow(true);
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refresh();
    }, TEST_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, connection.lastTestedAt]);
  const entity = entities.length > 1 ? entities.find((e) => e.id === connection.legalEntityId) : undefined;
  return (
    <li className="py-3" data-testid="misa-amis-connection">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge variant="outline" data-testid="misa-amis-product">
          {t(`product.${connection.product}`)}
        </Badge>
        <Badge variant={connection.status === 'active' ? 'secondary' : 'outline'}>{t(STATUS_KEYS[connection.status])}</Badge>
        {entity && <span className="text-xs text-muted-foreground">{entity.name}</span>}
        <span className="text-xs text-muted-foreground">{t('connectedSince', { when: f.dateTime(connection.connectedAt) })}</span>
      </div>
      {/* A status region that exists before its text changes, so a screen reader announces the result (and the slow note) without moving focus. */}
      <div role="status">
        <p className="mt-1 text-sm text-muted-foreground" data-testid="misa-amis-test-state">
          {connection.lastTestState ? `${t((connection.product === 'asp' ? TEST_STATE_KEYS_ASP : TEST_STATE_KEYS)[connection.lastTestState])}${connection.lastTestedAt ? ` · ${t('testedAt', { when: f.dateTime(connection.lastTestedAt) })}` : ''}` : t('neverTested')}
        </p>
        {slow && <p className="mt-1 text-xs text-muted-foreground">{t('testSlow')}</p>}
      </div>
      {canManage && (
        <div className="mt-2 flex flex-wrap gap-2">
          {connection.status === 'active' && (
            <Button loading={test.isPending || waiting !== null} size="sm" variant="outline" className="min-h-11" onClick={() => test.mutate({ id: connection.id })}>
              {waiting !== null ? t('testing') : t('test')}
            </Button>
          )}
          <ConfirmDialog
            disabled={disconnect.isPending}
            title={t('disconnectConfirmTitle')}
            description={t('disconnectConfirm')}
            confirm={t('disconnectYes')}
            cancel={t('keep')}
            destructive
            render={
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11"
                loading={disconnect.isPending}
                disabled={disconnect.isPending}
                data-testid="misa-amis-disconnect"
              />
            }
            onConfirm={() => disconnect.mutate({ id: connection.id })}
          >
            {t('disconnect')}
          </ConfirmDialog>
        </div>
      )}
      {disconnect.error && <ErrorText>{errorMessage(disconnect.error)}</ErrorText>}
      {test.error && <ErrorText>{errorMessage(test.error)}</ErrorText>}
      {/* The preview and the check against the MISA catalogue belong to a connection of either product (#4152): the check reads the catalogue with the connection's own client, whatever the push switch says, so
          an ASP connection can be checked before the push to ASP is ever switched on (MISA_ASP_PUSH, #4113). The send button follows `pushOffered`, the switch of the connection's own product. */}
      {connection.status === 'active' && (
        <MisaAmisPreviewPanel legalEntityId={connection.legalEntityId} {...(canManage ? { checkConnectionId: connection.id } : {})} product={connection.product} defaults={{ service: connection.defaultServiceItemCode ?? null, sales: connection.defaultSalesItemCode ?? null, salesStock: connection.defaultSalesStockCode ?? null }} push={{ connectionId: connection.id, offer: pushOffer({ canManage, pushOffered, testState: connection.lastTestState }) }} />
      )}
      {/* What was pushed stays readable and settleable whatever the switch says (the routes are not gated by it): an ASP row still `sent` when the push is switched off has no result polling to end it, only the callback or this. */}
      {connection.status === 'active' && <MisaAmisPushList connectionId={connection.id} canManage={canManage} />}
      {connection.status === 'active' && connection.product === 'asp' && !pushOffered && (
        <p className="mt-2 text-xs text-subtle-foreground" data-testid="misa-asp-later">
          {t('aspLater')}
        </p>
      )}
    </li>
  );
}

// Connect: the entity (when the org has several without a connection) and the access code. What is typed goes to the server once, sealed there, and is cleared here at once.
function ConnectForm({
  entities,
  namesEntity,
  products,
  onDirtyChange,
}: {
  entities: readonly LegalEntity[];
  namesEntity: boolean;
  products: readonly MisaAmisProduct[];
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useTranslations('misaAmisConnections');
  const tp = useTranslations('connectorProbe');
  // The product is chosen only where the deployment offers both; with one, it is that one. A legal entity is on one product, never both (the server enforces it).
  const [chosen, setChosen] = useState<MisaAmisProduct>(products[0] ?? 'amis');
  const product = products.includes(chosen) ? chosen : (products[0] ?? 'amis');
  const productKey = useId();
  const defaultEntity = entities.find((e) => e.isDefault) ?? entities[0];
  const [entityId, setEntityId] = useState(defaultEntity?.id ?? '');
  const [accessCode, setAccessCode] = useState('');
  const entityKey = useId();
  const codeKey = useId();
  const entity = entities.find((e) => e.id === entityId) ?? defaultEntity;
  // Pre-save probe (#8835): gcTime: 0 so candidate access codes never linger in cache; input stays intact on failed probe so the user can fix a typo and re-test.
  const probe = useMutation({
    ...orpc.misaAmis.connections.testDraft.mutationOptions(),
    gcTime: 0,
  });
  const probeResetRef = useRef(probe.reset);
  probeResetRef.current = probe.reset;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(
    () => () => {
      setAccessCode('');
      probeResetRef.current();
      onDirtyChangeRef.current?.(false);
    },
    [],
  );
  useEffect(() => {
    onDirtyChangeRef.current?.(accessCode.trim() !== '');
  }, [accessCode]);
  const connect = useMutation({
    ...orpc.misaAmis.connections.connect.mutationOptions({
      onSuccess: async () => {
        setAccessCode('');
        probe.reset();
        await refresh();
      },
    }),
    gcTime: 0,
  });
  const testConnection = () => {
    if (accessCode.trim() === '') return;
    probe.mutate({
      legalEntityId: entity?.id ?? null,
      product,
      accessCode: accessCode.trim(),
    });
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    connect.mutate({ legalEntityId: entity?.id ?? null, product, accessCode });
  };
  return (
    <form className="mt-4 space-y-2" onSubmit={submit} aria-label={t(product === 'asp' ? 'connectTitleAsp' : 'connectTitle')} noValidate>
      <p className="text-xs font-medium text-muted-foreground">{t(product === 'asp' ? 'connectTitleAsp' : 'connectTitle')}</p>
      <div className="flex flex-wrap items-end gap-2">
        {products.length > 1 && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={productKey} className="text-xs font-normal text-muted-foreground">
              {t('productLabel')}
            </Label>
            <NativeSelect
              id={productKey}
              className="min-w-48 min-h-11 [&_select]:min-h-11"
              value={product}
              onChange={(e) => {
                setChosen(e.target.value as MisaAmisProduct);
                probe.reset();
              }}
            >
              {products.map((p) => (
                <NativeSelectOption key={p} value={p}>
                  {t(`product.${p}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {entities.length > 1 ? (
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
        ) : (
          // One entity left to connect: no choice to make, but when the org has several, the one that is connected is named.
          namesEntity &&
          entity && (
            <p className="self-center text-xs text-muted-foreground" data-testid="misa-amis-target">
              {t('entity')}: {entity.name}
            </p>
          )
        )}
        <div className="flex flex-col gap-1">
          <Label htmlFor={codeKey} className="text-xs font-normal text-muted-foreground">
            {t(product === 'asp' ? 'accessCodeAsp' : 'accessCode')}
          </Label>
          <Input
            id={codeKey}
            className="min-w-48 min-h-11"
            maxLength={500}
            autoComplete="new-password"
            type="password"
            value={accessCode}
            onChange={(e) => {
              setAccessCode(e.target.value);
              probe.reset();
            }}
          />
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11"
          loading={probe.isPending}
          disabled={accessCode.trim() === '' || probe.isPending || connect.isPending}
          onClick={testConnection}
          data-testid="misa-probe-button"
        >
          {probe.isPending ? tp('testing') : tp('button')}
        </Button>
        <Button loading={connect.isPending} disabled={accessCode.trim() === ''} type="submit" variant="outline" size="sm" className="min-h-11">
          {t('connect')}
        </Button>
      </div>
      <ConnectorProbeStatus result={probe.data} error={probe.error} />
      <p className="text-xs text-subtle-foreground">{t(product === 'asp' ? 'accessCodeNoteAsp' : 'accessCodeNote')}</p>
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

export function MisaAmisConnectionsCard({
  role,
  layout = 'drawer',
}: {
  role: Role;
  layout?: 'drawer' | 'inline';
}) {
  const t = useTranslations('misaAmisConnections');
  const tDrawer = useTranslations('integrationsHub.drawer');
  const headingId = useId();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const canManage = role === 'owner' || role === 'admin';
  const status = useQuery(orpc.misaAmis.status.queryOptions());
  const connections = useQuery(orpc.misaAmis.connections.list.queryOptions());
  const entities = useQuery({ ...orpc.legalEntities.list.queryOptions(), enabled: canManage });
  const list = connections.data ?? [];
  // Each product is offered only with its own ClientID on the deployment (#4111); the card draws when either is, or when the org already has a connection of either.
  const products = MISA_AMIS_PRODUCTS.filter((p) => (p === 'asp' ? status.data?.aspOffered === true : status.data?.offered === true));
  const offered = products.length > 0;
  // ASP in play (offered, or a connection of it exists): the card speaks of MISA, not of AMIS alone.
  const both = products.includes('asp') || list.some((c) => c.product === 'asp');
  const loading = status.isLoading || connections.isLoading || (canManage && entities.isLoading);
  const failure = status.error ?? connections.error ?? entities.error;
  // The connector is not offered and nothing is connected: nothing to show.
  if (!loading && !failure && !misaAmisCardShown(offered, list)) return null;
  const free = connectableEntities(entities.data ?? [], list);
  const cardTitle = both ? t('titleBoth') : t('title');
  const cardIntro = both ? t('introBoth') : t('intro');
  const needsAttention = (c: MisaAmisConnection) =>
    c.status !== 'active' || (c.lastTestState !== null && c.lastTestState !== 'works');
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
    <RowsSkeleton />
  ) : failure ? (
    <ErrorText>{errorMessage(failure)}</ErrorText>
  ) : (
    <>
      {!offered && <p className="mt-3 text-sm text-subtle-foreground">{t('off')}</p>}
      {list.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('noConnections')}</p>
      ) : (
        <ul className="mt-3 divide-y">
          {list.map((c) => (
            <ConnectionItem key={c.id} connection={c} entities={entities.data ?? []} canManage={canManage} pushOffered={c.product === 'asp' ? status.data?.aspPushOffered === true : status.data?.pushOffered === true} />
          ))}
        </ul>
      )}
      {canManage && offered && free.length > 0 && <ConnectForm key={`${products.join('+')}:${free.map((e) => e.id).join(',')}`} entities={free} namesEntity={(entities.data ?? []).length > 1} products={products} onDirtyChange={setFormDirty} />}
    </>
  );

  if (layout === 'inline') {
    return (
      <Card role="group" aria-labelledby={headingId} className="block p-4">
        <p id={headingId} className="text-sm font-medium text-muted-foreground">
          {cardTitle}
        </p>
        <p className="mt-2 text-sm text-muted-foreground">{cardIntro}</p>
        {body}
      </Card>
    );
  }

  return (
    <>
      <IntegrationSummaryCard
        role="group"
        ariaLabel={cardTitle}
        testId="misa-summary-card"
        triggerTestId="misa-open-drawer"
        title={cardTitle}
        description={failure ? errorMessage(failure) : cardIntro}
        statusLabel={summaryStatusLabel}
        statusVariant={summaryStatusVariant}
        meta={!failure && list.length > 0 ? <span>{list.map((c) => c.displayName).join(' · ')}</span> : undefined}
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
        title={cardTitle}
        description={cardIntro}
        statusLabel={summaryStatusLabel}
        statusVariant={summaryStatusVariant}
        closeLabel={tDrawer('closeLabel')}
        dirty={formDirty}
        dirtyGuardTitle={tDrawer('dirtyTitle')}
        dirtyDiscardLabel={tDrawer('dirtyDiscard')}
        dirtyKeepEditingLabel={tDrawer('dirtyKeep')}
        size="xl"
        testId="misa-config-drawer"
      >
        {body}
      </IntegrationConfigDrawer>
    </>
  );
}
