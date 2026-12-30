// SPDX-License-Identifier: AGPL-3.0-only
// The marketplace card in Settings (ADR-0045 point 7, issue #2519), with the finance module and only where the deployment offers an adapter or the org already has a connection:
// owners and admins connect the org's own seller account (what they type is sealed on the server and never shown back), test the connection, pull the orders now and disconnect; every
// member reads the connections, when the orders were last pulled and how that ended. A pull only puts the orders in the Inbox for a member to confirm, exactly as a report file does:
// the card writes no order and moves no stock. A platform no adapter serves stays on the report file ("nhập file báo cáo"), with no connect button.
// The server enforces every rule; the screen offers only what can succeed and shows the server's reason otherwise.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { LegalEntity, MarketplaceAdapterInfo, MarketplaceConnection, MarketplacePlatformInfo, PosConnectInput, PosConnectionSummary, PosDraftProposalResult, PosPlatformKey, PosReconciliationPreview } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConnectorProbeStatus } from '../components/connector-probe-status.tsx';
import { IntegrationConfigDrawer, IntegrationSummaryCard } from '../components/finance/integration-config-drawer.tsx';
import { MarketplacePartnerPush } from '../components/marketplace-partner-push.tsx';
import { MarketplacePushHook } from '../components/marketplace-push-hook.tsx';
import { ShopeeAuthorize } from '../components/shopee-authorize.tsx';
import { ErrorText, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { rememberOAuthAttempt } from '../lib/oauth.ts';
import { adapterIdOf, authorizeStateKey, canAuthorize, canPollNow, connectablePlatforms, disconnectInput, fieldIsSecret, fieldLabelKey, incomePollStateKey, marketplaceCardShown, PLATFORM_KEYS, pollStateKey, reauthorizeNotice, reauthorizeNoticeKey, renewalFailingKey, signsShopeeInBrowser, testStateKey, wordsMode } from '../lib/marketplace-connections.ts';
import type { Role } from '../lib/members.ts';

const refresh = async () => {
  await queryClient.invalidateQueries({ queryKey: orpc.marketplace.connections.list.key() });
};

// A test the worker runs answers `queued`; its state reaches the list a moment later, so the card reads the list again every few seconds for up to this long.
const TEST_WATCH_MS = 3000;
const TEST_WATCH_TIMES = 10;

const STATUS_KEYS = { active: 'status.active', expired: 'status.expired', revoked: 'status.revoked', error: 'status.error' } as const;

export function DisconnectControls({
  ordersWaiting,
  confirming,
  discard,
  pending,
  onStart,
  onDiscardChange,
  onConfirm,
  onCancel,
}: {
  ordersWaiting: number;
  confirming: boolean;
  discard: boolean;
  pending: boolean;
  onStart: () => void;
  onDiscardChange: (discard: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('marketplaceConnections');
  const discardId = useId();
  if (!confirming) {
    return (
      <Button size="sm" variant="ghost" onClick={onStart}>
        {t('disconnect')}
      </Button>
    );
  }
  return (
    <>
      <span className="self-center text-xs text-muted-foreground">{t('disconnectConfirm')}</span>
      {ordersWaiting > 0 && (
        <Label htmlFor={discardId} className="min-h-11 text-xs font-normal text-muted-foreground">
          <Checkbox id={discardId} checked={discard} onCheckedChange={(checked) => onDiscardChange(checked === true)} />
          {t('discardWaiting', { count: String(ordersWaiting) })}
        </Label>
      )}
      <Button loading={pending} size="sm" variant="destructive" onClick={onConfirm}>
        {t('disconnectYes')}
      </Button>
      <Button size="sm" variant="ghost" onClick={onCancel}>
        {t('keep')}
      </Button>
    </>
  );
}

function ConnectionItem({
  connection,
  adapters,
  entities,
  canManage,
  orgSlug,
  onOneTimeSecretChange,
}: {
  connection: MarketplaceConnection;
  adapters: readonly MarketplaceAdapterInfo[];
  entities: readonly LegalEntity[];
  canManage: boolean;
  orgSlug: string;
  onOneTimeSecretChange?: (connectionId: string, visible: boolean) => void;
}) {
  const t = useTranslations('marketplaceConnections');
  const f = useFormat();
  const [confirming, setConfirming] = useState(false);
  // "Also discard what is still waiting" (#4240 S3b): off until the member ticks it.
  const [discard, setDiscard] = useState(false);
  // Each queued answer starts a new window (`round`), so a second click is watched for the full time; `silent` is a window that ended with no answer.
  const [watching, setWatching] = useState(false);
  const [round, setRound] = useState(0);
  const [silent, setSilent] = useState(false);
  const test = useMutation(
    orpc.marketplace.connections.test.mutationOptions({
      onSuccess: async (answer) => {
        // `queued`: the worker tests it and records the state; the answer of the offline adapter is the state itself.
        setSilent(false);
        setWatching('queued' in answer);
        if ('queued' in answer) setRound((n) => n + 1);
        await refresh();
      },
    }),
  );
  useEffect(() => {
    if (!watching) return undefined;
    let times = 0;
    const timer = setInterval(() => {
      times += 1;
      void refresh();
      if (times >= TEST_WATCH_TIMES) {
        setWatching(false);
        setSilent(true);
      }
    }, TEST_WATCH_MS);
    return () => clearInterval(timer);
  }, [watching, round]);
  const testedAtStart = connection.lastTestedAt;
  useEffect(() => {
    // A new test time on the row is the worker's answer: stop reading.
    setWatching(false);
    setSilent(false);
  }, [testedAtStart]);
  const pull = useMutation(orpc.marketplace.connections.pollNow.mutationOptions({ onSuccess: refresh }));
  const disconnect = useMutation(orpc.marketplace.connections.disconnect.mutationOptions({ onSuccess: refresh }));
  const setAutoConfirm = useMutation(orpc.marketplace.connections.setAutoConfirm.mutationOptions({ onSuccess: refresh }));
  const autoConfirmId = useId();
  // Authorize: the API answers the address of the platform's consent page with a state in it; the org is remembered under that state (the page the platform returns to has no org in its address), then the
  // browser goes there. Nothing is stored of the code: the return page hands it to the API.
  const authorize = useMutation(
    orpc.marketplace.connections.authorizeStart.mutationOptions({
      onSuccess: ({ authorizeUrl }) => {
        const state = new URL(authorizeUrl).searchParams.get('state');
        if (state) rememberOAuthAttempt(state, orgSlug);
        window.location.assign(authorizeUrl);
      },
    }),
  );
  const entity = entities.length > 1 ? entities.find((e) => e.id === connection.legalEntityId) : undefined;
  const live = connection.status === 'active';
  const notice = reauthorizeNotice(connection, new Date());
  // Whose words the lines below read (a partner seller has no key to check, #5577) and whether the connection can be authorized again (the words say "authorize again" or "connect again" by it).
  const mode = wordsMode(connection);
  const authorizable = canAuthorize(connection, adapters);
  const renewalKey = renewalFailingKey(connection, authorizable);
  return (
    <li className="py-3" data-testid="marketplace-connection">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm font-medium">{t(PLATFORM_KEYS[connection.platform])}</span>
        <Badge variant={live ? 'secondary' : 'outline'}>{t(STATUS_KEYS[connection.status])}</Badge>
        {entity && <span className="text-xs text-muted-foreground">{entity.name}</span>}
        <span className="text-xs text-muted-foreground">{connection.displayName}</span>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        {connection.lastTestState ? `${t(testStateKey(adapterIdOf(connection), connection.lastTestState, mode, authorizable) as never)}${connection.lastTestedAt ? ` · ${t('testedAt', { when: f.dateTime(connection.lastTestedAt) })}` : ''}` : t('neverTested')}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        {connection.lastPolledAt ? `${t('polledAt', { when: f.dateTime(connection.lastPolledAt) })}${connection.lastPollState ? ` · ${t(pollStateKey(connection, connection.lastPollState, authorizable) as never)}` : ''}` : t('neverPolled')}
      </p>
      {connection.lastIncomePolledAt && (
        <p className="mt-1 text-sm text-muted-foreground">
          {`${t('incomePolledAt', { when: f.dateTime(connection.lastIncomePolledAt) })}${connection.lastIncomePollState ? ` · ${t(incomePollStateKey(connection.lastIncomePollState, mode, authorizable) as never)}` : ''}`}
        </p>
      )}
      {connection.ordersWaiting > 0 && <p className="mt-1 text-sm text-muted-foreground">{t('ordersWaiting', { count: connection.ordersWaiting })}</p>}
      {canManage && (
        <div className="mt-2 flex flex-wrap gap-2">
          {live && (
            <Button loading={test.isPending} size="sm" variant="outline" onClick={() => test.mutate({ id: connection.id })}>
              {t('test')}
            </Button>
          )}
          {authorizable &&
            (signsShopeeInBrowser(connection) ? (
              // Shopee's consent address is signed with the partner key in this browser (#5471): the seller types the key again, and it never reaches the API. A connection on Ludy's own partner app (#5491, slice 3)
              // needs no signature and has no key to type, so the plain Authorize button below is used for it; this is decided by CONNECTION, so one the seller made with their own app keeps the retype step.
              <ShopeeAuthorize
                connectionId={connection.id}
                orgSlug={orgSlug}
                again={connection.authorizeState === 'authorized'}
                highlight={notice !== null}
                onDirtyChange={(dirty) => onOneTimeSecretChange?.(`shopee:${connection.id}`, dirty)}
              />
            ) : (
              <Button loading={authorize.isPending} size="sm" variant={notice ? 'default' : 'outline'} onClick={() => authorize.mutate({ id: connection.id })}>
                {t(connection.authorizeState === 'authorized' ? 'authorizeAgain' : 'authorize')}
              </Button>
            ))}
          {canPollNow(connection, adapters) && (
            <Button loading={pull.isPending} size="sm" variant="outline" onClick={() => pull.mutate({ id: connection.id })}>
              {t('pollNow')}
            </Button>
          )}
          <DisconnectControls
            ordersWaiting={connection.ordersWaiting}
            confirming={confirming}
            discard={discard}
            pending={disconnect.isPending}
            onStart={() => setConfirming(true)}
            onDiscardChange={setDiscard}
            onConfirm={() => disconnect.mutate(disconnectInput(connection, discard))}
            onCancel={() => {
              setConfirming(false);
              setDiscard(false);
            }}
          />
        </div>
      )}
      {canManage && live && (
        <div className="mt-2 space-y-1">
          <div className="flex items-center space-x-2">
            <Checkbox
              id={autoConfirmId}
              checked={connection.autoConfirm}
              disabled={setAutoConfirm.isPending}
              data-testid="marketplace-auto-confirm-toggle"
              onCheckedChange={(checked) => setAutoConfirm.mutate({ id: connection.id, autoConfirm: checked === true })}
            />
            <Label htmlFor={autoConfirmId} className="min-h-11 flex-1 cursor-pointer text-xs font-normal text-muted-foreground">
              {t('autoConfirmLabel')}
            </Label>
          </div>
          <p className="text-xs text-muted-foreground">
            {connection.platformConfirmed ? t('autoConfirmReadyNote') : t('autoConfirmNeedsManualNote')}
          </p>
        </div>
      )}
      {!canManage && live && connection.autoConfirm && (
        <p className="mt-1 text-xs text-muted-foreground">{t('autoConfirmReadOnlyOn')}</p>
      )}
      {/* The push address (#4348): only for an owner or admin, a live connection and an adapter this deployment can give an address for (the providers list says so: it pushes, the public URL is set, a broker runs). A
          connection on Ludy's own partner app (#5491) has no address to make: it is said below instead. An own-app connection of the same deployment still has its own. */}
      {canManage && live && connection.partnerApp !== true && adapters.find((a) => a.id === adapterIdOf(connection))?.push === true && (
        <MarketplacePushHook
          connection={connection}
          onOneTimeSecretVisibleChange={(visible) => onOneTimeSecretChange?.(connection.id, visible)}
        />
      )}
      {/* Ludy's own partner app (#5491): Ludy receives the marketplace's notifications at the app's one address when this deployment can (the providers list says it pushes), else the orders are read on the schedule, said in plain words. */}
      {live &&
        connection.partnerApp === true &&
        (adapters.find((a) => a.id === adapterIdOf(connection))?.push === true ? <MarketplacePartnerPush connection={connection} canManage={canManage} /> : <p className="mt-2 text-xs text-muted-foreground">{t('partnerPollNote')}</p>)}
      {watching && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {t('testQueued')}
        </p>
      )}
      {silent && !watching && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {t('testNoResult')}
        </p>
      )}
      {pull.isSuccess && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {t(connection.autoConfirm && connection.platformConfirmed ? 'pollQueuedAuto' : 'pollQueued')}
        </p>
      )}
      {connection.authorizeState && <p role="status" className="mt-1 text-sm text-muted-foreground">{t(authorizeStateKey(adapterIdOf(connection), connection.authorizeState) as never)}{connection.authorizeState === 'authorized' && connection.reauthorizeBy ? ` · ${t('reauthorizeBy', { when: f.dateTime(connection.reauthorizeBy) })}` : ''}</p>}
      {notice && connection.reauthorizeBy && (
        <p role="status" className="mt-1 text-sm font-medium" data-testid="reauthorize-notice">
          {t(reauthorizeNoticeKey(notice, authorizable, mode), { when: f.dateTime(connection.reauthorizeBy) })}
        </p>
      )}
      {renewalKey && (
        <p role="status" className="mt-1 text-sm font-medium" data-testid="renewal-failing">
          {t(renewalKey)}
        </p>
      )}
      {test.error && <ErrorText>{errorMessage(test.error)}</ErrorText>}
      {authorize.error && <ErrorText>{errorMessage(authorize.error)}</ErrorText>}
      {pull.error && <ErrorText>{errorMessage(pull.error)}</ErrorText>}
      {disconnect.error && <ErrorText>{errorMessage(disconnect.error)}</ErrorText>}
      {setAutoConfirm.error && <ErrorText>{errorMessage(setAutoConfirm.error)}</ErrorText>}
    </li>
  );
}

// Connect: the adapter (when the deployment offers more than one), the platform (an adapter serves), the entity it imports for (when the org has several) and the fields the adapter
// names. What is typed goes to the server once, sealed there, and is cleared here at once.
function ConnectForm({
  adapters,
  platforms,
  entities,
  onDirtyChange,
}: {
  adapters: readonly MarketplaceAdapterInfo[];
  platforms: readonly MarketplacePlatformInfo[];
  entities: readonly LegalEntity[];
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useTranslations('marketplaceConnections');
  const tp = useTranslations('connectorProbe');
  const [adapterId, setAdapterId] = useState(adapters[0]?.id ?? '');
  const adapter = adapters.find((a) => a.id === adapterId) ?? adapters[0];
  const served = connectablePlatforms(platforms).filter((p) => adapter?.platforms.includes(p.platform));
  const [platform, setPlatform] = useState(served[0]?.platform ?? 'shopee');
  const defaultEntity = entities.find((e) => e.isDefault) ?? entities[0];
  const [entityId, setEntityId] = useState(defaultEntity?.id ?? '');
  const [fields, setFields] = useState<Record<string, string>>({});
  const fieldLabel = (name: string): string => {
    const key = fieldLabelKey(name, (candidate) => t.has(candidate as never));
    return key === null ? name : t(key as never);
  };
  const adapterKey = useId();
  const platformKey = useId();
  const entityKey = useId();
  const fieldsPrefix = useId();
  const entity = entities.find((e) => e.id === entityId) ?? defaultEntity;
  const chosen = served.find((p) => p.platform === platform)?.platform ?? served[0]?.platform;
  // Pre-save probe (#8836, PROBE-2): gcTime: 0 so candidate secrets never linger in cache; inputs stay intact on failed probe so the user can fix a typo and re-test.
  const probe = useMutation({
    ...orpc.marketplace.connections.testDraft.mutationOptions(),
    gcTime: 0,
  });
  const probeResetRef = useRef(probe.reset);
  probeResetRef.current = probe.reset;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(
    () => () => {
      setFields({});
      probeResetRef.current();
      onDirtyChangeRef.current?.(false);
    },
    [],
  );
  const isDirty = Object.values(fields).some((v) => v.trim() !== '');
  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);
  const connect = useMutation({
    ...orpc.marketplace.connections.connect.mutationOptions({
      onSuccess: async () => {
        setFields({});
        probe.reset();
        await refresh();
      },
    }),
    gcTime: 0,
  });
  if (!adapter || !chosen) return null;
  const requiredFieldsFilled = adapter.connectFields.every((name) => (fields[name] ?? '').trim() !== '');
  const testConnection = () => {
    if (!requiredFieldsFilled) return;
    probe.mutate({
      adapter: adapter.id,
      platform: chosen,
      legalEntityId: entity?.id ?? null,
      fields: Object.fromEntries(adapter.connectFields.map((name) => [name, (fields[name] ?? '').trim()])),
    });
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    connect.mutate({
      adapter: adapter.id,
      platform: chosen,
      legalEntityId: entity?.id ?? null,
      fields: Object.fromEntries(adapter.connectFields.map((name) => [name, fields[name] ?? ''])),
    });
  };
  return (
    <form className="mt-4 space-y-2" onSubmit={submit} aria-label={t('connectTitle')} noValidate>
      <p className="text-xs font-medium text-muted-foreground">{t('connectTitle')}</p>
      {adapter.offline && <p className="text-xs text-subtle-foreground">{t('offlineNote')}</p>}
      <div className="flex flex-wrap items-end gap-2">
        {adapters.length > 1 && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={adapterKey} className="text-xs font-normal text-muted-foreground">
              {t('adapter')}
            </Label>
            <NativeSelect
              id={adapterKey}
              className="min-w-48 min-h-11 [&_select]:min-h-11"
              value={adapter.id}
              onChange={(e) => {
                setAdapterId(e.target.value);
                probe.reset();
              }}
            >
              {adapters.map((a) => (
                <NativeSelectOption key={a.id} value={a.id}>
                  {a.offline ? t('adapterOffline') : a.id}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="flex flex-col gap-1">
          <Label htmlFor={platformKey} className="text-xs font-normal text-muted-foreground">
            {t('platform')}
          </Label>
          <NativeSelect
            id={platformKey}
            className="min-w-48 min-h-11 [&_select]:min-h-11"
            value={chosen}
            onChange={(e) => {
              setPlatform(e.target.value as typeof chosen);
              probe.reset();
            }}
          >
            {served.map((p) => (
              <NativeSelectOption key={p.platform} value={p.platform}>
                {t(PLATFORM_KEYS[p.platform])}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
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
        {adapter.connectFields.map((name, index) => {
          const fieldId = `${fieldsPrefix}-${index}`;
          return (
            <div key={name} className="flex flex-col gap-1">
              <Label htmlFor={fieldId} className="text-xs font-normal text-muted-foreground">
                {fieldLabel(name)}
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
          className="min-h-11"
          data-testid="marketplace-test-draft"
          loading={probe.isPending}
          disabled={!requiredFieldsFilled || probe.isPending}
          onClick={testConnection}
        >
          {probe.isPending ? tp('testing') : tp('buttonBeforeSave')}
        </Button>
        <Button loading={connect.isPending} type="submit" variant="outline" size="sm" className="min-h-11">
          {t('connect')}
        </Button>
      </div>
      <ConnectorProbeStatus result={probe.data} error={probe.error} />
      {adapter.connectFields.length > 0 && <p className="text-xs text-subtle-foreground">{t('fieldsNote')}</p>}
      {/* Ludy's own partner app (#5491): there is nothing to type, the seller only authorizes after connecting. */}
      {adapter.partnerApp === true && <p className="text-xs text-subtle-foreground">{t('partnerAppNote')}</p>}
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

export function MarketplaceConnectionsCard({
  role,
  orgSlug,
  layout = 'drawer',
  posConnections,
  posPreviews,
  onPosTest,
  onPosSyncPreview,
}: {
  role: Role;
  orgSlug: string;
  layout?: 'drawer' | 'inline';
  posConnections?: readonly PosConnectionSummary[] | undefined;
  posPreviews?: Partial<Record<PosPlatformKey, PosReconciliationPreview>> | undefined;
  onPosTest?: ((connectionId: string) => void) | undefined;
  onPosSyncPreview?: ((connectionId: string) => void) | undefined;
}) {
  const t = useTranslations('marketplaceConnections');
  const tDrawer = useTranslations('integrationsHub.drawer');
  const headingId = useId();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const [visibleHookIds, setVisibleHookIds] = useState<ReadonlySet<string>>(() => new Set());
  const handleHookVisibleChange = (connectionId: string, visible: boolean) => {
    setVisibleHookIds((prev) => {
      const has = prev.has(connectionId);
      if (has === visible) return prev;
      const next = new Set(prev);
      if (visible) next.add(connectionId);
      else next.delete(connectionId);
      return next;
    });
  };
  const canManage = role === 'owner' || role === 'admin';
  const providers = useQuery(orpc.marketplace.providers.queryOptions());
  const connections = useQuery(orpc.marketplace.connections.list.queryOptions());
  const entities = useQuery({ ...orpc.legalEntities.list.queryOptions(), enabled: canManage });
  const adapters = providers.data?.adapters ?? [];
  const platforms = providers.data?.platforms ?? [];
  const list = connections.data ?? [];
  const loading = providers.isLoading || connections.isLoading || (canManage && entities.isLoading);
  const failure = providers.error ?? connections.error ?? entities.error;
  // No adapter on and nothing connected (and no POS connections supplied): nothing to show, so a deployment that offers none draws no card.
  if (!loading && !failure && !marketplaceCardShown(adapters, list) && (posConnections?.length ?? 0) === 0) return null;
  const now = new Date();
  const needsAttention = (c: MarketplaceConnection) =>
    c.status !== 'active' ||
    (c.lastTestState !== null && c.lastTestState !== 'works') ||
    (c.lastPollState !== null && c.lastPollState !== 'ok') ||
    Boolean(c.lastIncomePollState && c.lastIncomePollState !== 'ok') ||
    reauthorizeNotice(c, now) !== null ||
    renewalFailingKey(c, canAuthorize(c, adapters)) !== null;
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
      <ul className="mt-3 divide-y" aria-label={t('platformsTitle')}>
        {platforms.map((p) => {
          // Only the test adapter serves it: say there is a test version, not that the marketplace can be connected.
          const serving = adapters.filter((a) => a.platforms.includes(p.platform));
          const testOnly = serving.length > 0 && serving.every((a) => a.offline);
          return (
            <li key={p.platform} data-testid="marketplace-platform" data-adapter={p.adapter ? 'true' : 'false'} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
              <span className={p.adapter ? 'font-medium' : 'font-medium text-muted-foreground'}>{t(PLATFORM_KEYS[p.platform])}</span>
              {p.adapter ? <span className="text-muted-foreground">{t(testOnly ? 'adapterTest' : 'adapterOn')}</span> : <span className="text-subtle-foreground">{t('fileOnly')}</span>}
            </li>
          );
        })}
      </ul>
      {list.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('noConnections')}</p>
      ) : (
        <ul className="mt-3 divide-y">
          {list.map((c) => (
            <ConnectionItem
              key={c.id}
              connection={c}
              adapters={adapters}
              entities={entities.data ?? []}
              canManage={canManage}
              orgSlug={orgSlug}
              onOneTimeSecretChange={handleHookVisibleChange}
            />
          ))}
        </ul>
      )}
      {canManage && <ConnectForm adapters={adapters} platforms={platforms} entities={entities.data ?? []} onDirtyChange={setFormDirty} />}
    </>
  );

  if (layout === 'inline') {
    return (
      <Card role="group" aria-labelledby={headingId} className="block p-4">
        <p id={headingId} className="text-sm font-medium text-muted-foreground">
          {t('title')}
        </p>
        <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
        {body}
        {(posConnections !== undefined || posPreviews !== undefined || onPosTest !== undefined || onPosSyncPreview !== undefined) && (
          <PosConnectionsSection
            role={role}
            orgSlug={orgSlug}
            nested
            connections={posConnections}
            previews={posPreviews}
            onTest={onPosTest}
            onSyncPreview={onPosSyncPreview}
          />
        )}
      </Card>
    );
  }

  return (
    <>
      <IntegrationSummaryCard
        role="group"
        ariaLabel={t('title')}
        testId="marketplace-summary-card"
        triggerTestId="marketplace-open-drawer"
        title={t('title')}
        description={failure ? errorMessage(failure) : t('intro')}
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
          setVisibleHookIds(new Set());
          setDrawerOpen(false);
        }}
        title={t('title')}
        description={t('intro')}
        statusLabel={summaryStatusLabel}
        statusVariant={summaryStatusVariant}
        closeLabel={tDrawer('closeLabel')}
        dirty={formDirty || visibleHookIds.size > 0}
        dirtyGuardTitle={tDrawer('dirtyTitle')}
        dirtyDiscardLabel={tDrawer('dirtyDiscard')}
        dirtyKeepEditingLabel={tDrawer('dirtyKeep')}
        size="lg"
        testId="marketplace-config-drawer"
      >
        {body}
        {(posConnections !== undefined || posPreviews !== undefined || onPosTest !== undefined || onPosSyncPreview !== undefined) && (
          <PosConnectionsSection
            role={role}
            orgSlug={orgSlug}
            nested
            connections={posConnections}
            previews={posPreviews}
            onTest={onPosTest}
            onSyncPreview={onPosSyncPreview}
          />
        )}
      </IntegrationConfigDrawer>
    </>
  );
}

const POS_PINNED_HOSTS: Readonly<Record<PosPlatformKey, string>> = {
  kiotviet: 'public.kiotapi.com',
  sapo: '*.mysapo.net',
  haravan: 'apis.haravan.com',
};

const POS_PLATFORMS_ORDER: readonly PosPlatformKey[] = ['kiotviet', 'sapo', 'haravan'];

const refreshPos = async () => {
  await queryClient.invalidateQueries({ queryKey: orpc.marketplace.pos.list.key() });
};

function previousVietnamPeriodYm(): string {
  const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const year = vn.getUTCFullYear();
  const month = vn.getUTCMonth(); // 0-indexed: month equals previous 1-indexed month (except Jan -> Dec of prior year).
  if (month === 0) return `${year - 1}-12`;
  return `${year}-${String(month).padStart(2, '0')}`;
}

export interface PosConnectionActionsState {
  readonly previews: Partial<Record<PosPlatformKey, PosReconciliationPreview>>;
  readonly previewConnectionIds: Partial<Record<PosPlatformKey, string>>;
  readonly previewFetchingByPlatform: Partial<Record<PosPlatformKey, boolean>>;
  readonly previewErrorByPlatform: Partial<Record<PosPlatformKey, boolean>>;
  readonly onTest: (connectionId: string) => void;
  readonly onSyncPreview: (connectionId: string) => void;
  readonly pendingNotice: {
    readonly connectionId: string;
    readonly kind: 'test' | 'sync' | 'still_running';
    readonly periodYm?: string;
  } | null;
  readonly actionError: { readonly platform: PosPlatformKey; readonly error: unknown } | null;
}

/**
 * Picks at most one newest-synced active POS connection per platform.
 * Uses parsed timestamps with id tie-breaking so selection stays deterministic
 * and never falls back to an older shop when the newest shop's preview is missing, loading, or errored.
 */
export function selectLatestSyncedPosByPlatform(
  connections: readonly PosConnectionSummary[],
): Map<PosPlatformKey, PosConnectionSummary> {
  const latest = new Map<PosPlatformKey, PosConnectionSummary>();
  for (const conn of connections) {
    if (conn.status !== 'active' || conn.lastSyncedAt === null) continue;
    const existing = latest.get(conn.platform);
    if (!existing) {
      latest.set(conn.platform, conn);
      continue;
    }
    const nextMs = Date.parse(conn.lastSyncedAt);
    const prevMs = Date.parse(existing.lastSyncedAt ?? '');
    const isNewer =
      Number.isFinite(nextMs) && Number.isFinite(prevMs)
        ? nextMs > prevMs || (nextMs === prevMs && conn.id > existing.id)
        : conn.lastSyncedAt > (existing.lastSyncedAt ?? '') ||
          (conn.lastSyncedAt === existing.lastSyncedAt && conn.id > existing.id);
    if (isNewer) latest.set(conn.platform, conn);
  }
  return latest;
}

const POS_TEST_WATCH_TIMEOUT_MS = 45_000;
const POS_SYNC_WATCH_TIMEOUT_MS = 120_000;

/**
 * Wires saved POS connection re-test, 1-month sync preview, and preview queries through the worker queue
 * (Wave 40-2, Refs #13957). Tracks both lastTestedAt and lastSyncedAt so failed syncs clear the spinner
 * immediately, invalidates preview queries on new syncs, and shows a "still running" notice if sync exceeds 120s.
 */
export function usePosConnectionActions(connections: readonly PosConnectionSummary[] | undefined): PosConnectionActionsState {
  const list = connections ?? [];
  const [pendingNotice, setPendingNotice] = useState<{
    readonly connectionId: string;
    readonly kind: 'test' | 'sync';
    readonly baselineTestedAt: string | null;
    readonly baselineSyncedAt: string | null;
    readonly periodYm?: string;
    readonly startedAt: number;
  } | null>(null);
  const [stillRunning, setStillRunning] = useState<{
    readonly connectionId: string;
    readonly baselineTestedAt: string | null;
    readonly baselineSyncedAt: string | null;
    readonly periodYm?: string;
    readonly startedAt: number;
  } | null>(null);
  const [actionError, setActionError] = useState<{ readonly platform: PosPlatformKey; readonly error: unknown } | null>(null);
  const listRef = useRef(list);
  listRef.current = list;
  const prevSyncedAtRef = useRef<Map<string, string | null>>(new Map());

  // Invalidate preview query for every connection whose lastSyncedAt or lastPreviewSha256 changes (even if another click replaced pendingNotice).
  useEffect(() => {
    const prevMap = prevSyncedAtRef.current;
    for (const conn of list) {
      const stamp = `${conn.lastSyncedAt ?? ''}:${conn.lastPreviewSha256 ?? ''}`;
      const prev = prevMap.get(conn.id);
      if (prev !== undefined && conn.lastSyncedAt !== null && stamp !== prev) {
        void queryClient.invalidateQueries({
          queryKey: orpc.marketplace.pos.preview.queryKey({ input: { id: conn.id } }),
        });
      }
      prevMap.set(conn.id, stamp);
    }
  }, [list]);

  // Keep polling slowly after the initial 120s sync window and clear stillRunning once a result arrives.
  useEffect(() => {
    if (!stillRunning) return;
    const match = list.find((c) => c.id === stillRunning.connectionId);
    if (!match || match.status !== 'active') {
      setStillRunning(null);
      return;
    }
    const testedChanged = match.lastTestedAt !== null && match.lastTestedAt !== stillRunning.baselineTestedAt;
    const syncedChanged = match.lastSyncedAt !== null && match.lastSyncedAt !== stillRunning.baselineSyncedAt;
    if (testedChanged || syncedChanged) {
      setStillRunning(null);
      return;
    }
    const maxExtraMs = 3 * 60_000;
    if (Date.now() - stillRunning.startedAt > maxExtraMs) {
      return;
    }
    const timer = window.setInterval(() => {
      if (Date.now() - stillRunning.startedAt > maxExtraMs) {
        window.clearInterval(timer);
        return;
      }
      void refreshPos();
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [list, stillRunning]);

  useEffect(() => {
    if (!pendingNotice) return;
    const timeoutMs = pendingNotice.kind === 'sync' ? POS_SYNC_WATCH_TIMEOUT_MS : POS_TEST_WATCH_TIMEOUT_MS;
    const match = list.find((c) => c.id === pendingNotice.connectionId);
    if (!match || match.status !== 'active') {
      setPendingNotice(null);
      return;
    }
    const testedChanged = match.lastTestedAt !== null && match.lastTestedAt !== pendingNotice.baselineTestedAt;
    const syncedChanged = match.lastSyncedAt !== null && match.lastSyncedAt !== pendingNotice.baselineSyncedAt;
    if (pendingNotice.kind === 'test' && testedChanged) {
      setPendingNotice(null);
      return;
    }
    if (pendingNotice.kind === 'sync' && (syncedChanged || testedChanged)) {
      setPendingNotice(null);
      return;
    }
    if (Date.now() - pendingNotice.startedAt > timeoutMs) {
      if (pendingNotice.kind === 'sync') {
        setStillRunning({
          connectionId: pendingNotice.connectionId,
          baselineTestedAt: pendingNotice.baselineTestedAt,
          baselineSyncedAt: pendingNotice.baselineSyncedAt,
          startedAt: Date.now(),
          ...(pendingNotice.periodYm ? { periodYm: pendingNotice.periodYm } : {}),
        });
      }
      setPendingNotice(null);
      return;
    }
    const timer = window.setInterval(() => {
      const latest = listRef.current.find((c) => c.id === pendingNotice.connectionId);
      if (!latest || latest.status !== 'active') {
        setPendingNotice(null);
        return;
      }
      if (Date.now() - pendingNotice.startedAt > timeoutMs) {
        if (pendingNotice.kind === 'sync') {
          setStillRunning({
            connectionId: pendingNotice.connectionId,
            baselineTestedAt: pendingNotice.baselineTestedAt,
            baselineSyncedAt: pendingNotice.baselineSyncedAt,
            startedAt: Date.now(),
            ...(pendingNotice.periodYm ? { periodYm: pendingNotice.periodYm } : {}),
          });
        }
        setPendingNotice(null);
        return;
      }
      void refreshPos();
    }, TEST_WATCH_MS);
    return () => window.clearInterval(timer);
  }, [list, pendingNotice]);

  const latestSyncedByPlatform = selectLatestSyncedPosByPlatform(list);
  const selectedForPreview = [...latestSyncedByPlatform.values()]
    .filter((conn) => Boolean(conn.lastPreviewSha256))
    .sort((a, b) => a.platform.localeCompare(b.platform));
  const previewQueries = useQueries({
    queries: selectedForPreview.map((conn) => ({
      ...orpc.marketplace.pos.preview.queryOptions({ input: { id: conn.id } }),
      staleTime: 10_000,
      retry: false,
    })),
  });

  const previews: Partial<Record<PosPlatformKey, PosReconciliationPreview>> = {};
  const previewConnectionIds: Partial<Record<PosPlatformKey, string>> = {};
  const previewFetchingByPlatform: Partial<Record<PosPlatformKey, boolean>> = {};
  const previewErrorByPlatform: Partial<Record<PosPlatformKey, boolean>> = {};
  for (const [platform, conn] of latestSyncedByPlatform) {
    previewConnectionIds[platform] = conn.id;
  }
  selectedForPreview.forEach((conn, idx) => {
    const q = previewQueries[idx];
    previewConnectionIds[conn.platform] = conn.id;
    if (q?.data) {
      previews[conn.platform] = q.data;
    }
    previewFetchingByPlatform[conn.platform] = Boolean(q?.isFetching);
    previewErrorByPlatform[conn.platform] = Boolean(q?.isError);
  });

  const testMutation = useMutation(
    orpc.marketplace.pos.test.mutationOptions({
      onSuccess: async (_data, vars) => {
        setActionError(null);
        setStillRunning(null);
        const match = list.find((c) => c.id === vars.id);
        setPendingNotice({
          connectionId: vars.id,
          kind: 'test',
          baselineTestedAt: match?.lastTestedAt ?? null,
          baselineSyncedAt: match?.lastSyncedAt ?? null,
          startedAt: Date.now(),
        });
        await refreshPos();
      },
      onError: (err, vars) => {
        const match = listRef.current.find((c) => c.id === vars.id);
        if (match) setActionError({ platform: match.platform, error: err });
      },
    }),
  );

  const syncMutation = useMutation(
    orpc.marketplace.pos.syncPreview.mutationOptions({
      onSuccess: async (data, vars) => {
        setActionError(null);
        setStillRunning(null);
        const match = list.find((c) => c.id === vars.id);
        setPendingNotice({
          connectionId: vars.id,
          kind: 'sync',
          baselineTestedAt: match?.lastTestedAt ?? null,
          baselineSyncedAt: match?.lastSyncedAt ?? null,
          periodYm: data.periodYm,
          startedAt: Date.now(),
        });
        await refreshPos();
      },
      onError: (err, vars) => {
        const match = listRef.current.find((c) => c.id === vars.id);
        if (match) setActionError({ platform: match.platform, error: err });
      },
    }),
  );

  return {
    previews,
    previewConnectionIds,
    previewFetchingByPlatform,
    previewErrorByPlatform,
    onTest: (connectionId) => {
      setActionError(null);
      testMutation.mutate({ id: connectionId });
    },
    onSyncPreview: (connectionId) => {
      setActionError(null);
      syncMutation.mutate({ id: connectionId, periodYm: previousVietnamPeriodYm() });
    },
    pendingNotice: pendingNotice
      ? {
          connectionId: pendingNotice.connectionId,
          kind: pendingNotice.kind,
          ...(pendingNotice.periodYm ? { periodYm: pendingNotice.periodYm } : {}),
        }
      : stillRunning
        ? {
            connectionId: stillRunning.connectionId,
            kind: 'still_running' as const,
            ...(stillRunning.periodYm ? { periodYm: stillRunning.periodYm } : {}),
          }
        : null,
    actionError,
  };
}

function PosConnectForm({ platform }: { platform: PosPlatformKey }) {
  const t = useTranslations('marketplaceConnections.pos');
  const formId = useId();
  const [retailer, setRetailer] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [storeDomain, setStoreDomain] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [shopId, setShopId] = useState('');
  const [shopName, setShopName] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  const clearSecrets = () => {
    setClientSecret('');
    setApiSecret('');
    setAccessToken('');
  };

  useEffect(() => clearSecrets, []);

  const probe = useMutation({
    ...orpc.marketplace.pos.testDraft.mutationOptions(),
    gcTime: 0,
  });

  const connect = useMutation({
    ...orpc.marketplace.pos.connect.mutationOptions({
      onSuccess: async () => {
        clearSecrets();
        probe.reset();
        setSavedNotice(true);
        await refreshPos();
      },
    }),
    gcTime: 0,
  });

  const buildInput = (): PosConnectInput | null => {
    if (platform === 'kiotviet') {
      const r = retailer.trim();
      const cid = clientId.trim();
      const csec = clientSecret.trim();
      const tok = accessToken.trim();
      if (!r || (!tok && !(cid && csec))) return null;
      return {
        platform: 'kiotviet',
        retailer: r,
        ...(cid ? { clientId: cid } : {}),
        ...(csec ? { clientSecret: csec } : {}),
        ...(tok ? { accessToken: tok } : {}),
      };
    }
    if (platform === 'sapo') {
      const d = storeDomain.trim();
      const k = apiKey.trim();
      const s = apiSecret.trim();
      const tok = accessToken.trim();
      if (!d || (!tok && !(k && s))) return null;
      return {
        platform: 'sapo',
        storeDomain: d,
        ...(k ? { apiKey: k } : {}),
        ...(s ? { apiSecret: s } : {}),
        ...(tok ? { accessToken: tok } : {}),
      };
    }
    const sid = shopId.trim();
    const tok = accessToken.trim();
    const name = shopName.trim();
    if (!sid || !tok) return null;
    return {
      platform: 'haravan',
      shopId: sid,
      accessToken: tok,
      ...(name ? { shopName: name } : {}),
    };
  };

  const payload = buildInput();
  const platformName = t(`platforms.${platform}.name` as never);
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!payload) return;
    setSavedNotice(false);
    connect.mutate(payload);
  };

  return (
    <form
      className="space-y-2.5 rounded-md border p-3"
      aria-label={t('formTitle', { platform: platformName })}
      data-testid={`pos-connect-form-${platform}`}
      onSubmit={handleSubmit}
      noValidate
    >
      <p className="text-xs font-semibold text-foreground">{t('formTitle', { platform: platformName })}</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {platform === 'kiotviet' && (
          <>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${formId}-retailer`} className="text-xs font-normal text-muted-foreground">{t('retailerLabel')}</Label>
              <Input id={`${formId}-retailer`} className="min-h-11" autoComplete="off" value={retailer} onChange={(e) => { setRetailer(e.target.value); probe.reset(); setSavedNotice(false); }} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${formId}-client-id`} className="text-xs font-normal text-muted-foreground">{t('clientIdLabel')}</Label>
              <Input id={`${formId}-client-id`} className="min-h-11" autoComplete="off" value={clientId} onChange={(e) => { setClientId(e.target.value); probe.reset(); setSavedNotice(false); }} />
            </div>
            <div className="flex flex-col gap-1 sm:col-span-2">
              <Label htmlFor={`${formId}-client-secret`} className="text-xs font-normal text-muted-foreground">{t('clientSecretLabel')}</Label>
              <Input id={`${formId}-client-secret`} className="min-h-11" type="password" autoComplete="off" value={clientSecret} onChange={(e) => { setClientSecret(e.target.value); probe.reset(); setSavedNotice(false); }} />
            </div>
          </>
        )}
        {platform === 'sapo' && (
          <>
            <div className="flex flex-col gap-1 sm:col-span-2">
              <Label htmlFor={`${formId}-domain`} className="text-xs font-normal text-muted-foreground">{t('storeDomainLabel')}</Label>
              <Input id={`${formId}-domain`} className="min-h-11" autoComplete="off" placeholder="my-store.mysapo.net" value={storeDomain} onChange={(e) => { setStoreDomain(e.target.value); probe.reset(); setSavedNotice(false); }} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${formId}-api-key`} className="text-xs font-normal text-muted-foreground">{t('apiKeyLabel')}</Label>
              <Input id={`${formId}-api-key`} className="min-h-11" autoComplete="off" value={apiKey} onChange={(e) => { setApiKey(e.target.value); probe.reset(); setSavedNotice(false); }} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${formId}-api-secret`} className="text-xs font-normal text-muted-foreground">{t('apiSecretLabel')}</Label>
              <Input id={`${formId}-api-secret`} className="min-h-11" type="password" autoComplete="off" value={apiSecret} onChange={(e) => { setApiSecret(e.target.value); probe.reset(); setSavedNotice(false); }} />
            </div>
          </>
        )}
        {platform === 'haravan' && (
          <>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${formId}-shop-id`} className="text-xs font-normal text-muted-foreground">{t('shopIdLabel')}</Label>
              <Input id={`${formId}-shop-id`} className="min-h-11" autoComplete="off" value={shopId} onChange={(e) => { setShopId(e.target.value); probe.reset(); setSavedNotice(false); }} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${formId}-shop-name`} className="text-xs font-normal text-muted-foreground">{t('shopNameLabel')}</Label>
              <Input id={`${formId}-shop-name`} className="min-h-11" autoComplete="off" value={shopName} onChange={(e) => { setShopName(e.target.value); setSavedNotice(false); }} />
            </div>
          </>
        )}
        <div className="flex flex-col gap-1 sm:col-span-2">
          <Label htmlFor={`${formId}-token`} className="text-xs font-normal text-muted-foreground">{t('accessTokenLabel')}</Label>
          <Input id={`${formId}-token`} className="min-h-11" type="password" autoComplete="off" value={accessToken} onChange={(e) => { setAccessToken(e.target.value); probe.reset(); setSavedNotice(false); }} />
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11"
          loading={probe.isPending}
          disabled={!payload || probe.isPending}
          data-testid={`pos-test-draft-${platform}`}
          onClick={() => payload && probe.mutate(payload)}
        >
          {probe.isPending ? t('testingAction') : t('testAction')}
        </Button>
        <Button
          type="submit"
          size="sm"
          className="min-h-11"
          loading={connect.isPending}
          disabled={!payload || connect.isPending}
          data-testid={`pos-connect-submit-${platform}`}
        >
          {t('connectAction')}
        </Button>
      </div>
      <p className="text-xs text-subtle-foreground">{t('fieldsNote')}</p>
      {probe.data && (
        <p role="status" className="text-xs text-muted-foreground">
          {t(`testStates.${probe.data.state}` as never)}
        </p>
      )}
      {savedNotice && (
        <p role="status" className="text-xs text-success">
          {t('connectedOk', { platform: platformName })}
        </p>
      )}
      {probe.error && <ErrorText>{errorMessage(probe.error)}</ErrorText>}
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

function PosConnectionRowActions({
  conn,
  onTest,
  onSyncPreview,
  pendingNotice,
}: {
  conn: PosConnectionSummary;
  onTest?: ((connectionId: string) => void) | undefined;
  onSyncPreview?: ((connectionId: string) => void) | undefined;
  pendingNotice?: { readonly connectionId: string; readonly kind: 'test' | 'sync' | 'still_running'; readonly periodYm?: string } | null | undefined;
}) {
  const t = useTranslations('marketplaceConnections.pos');
  const [confirming, setConfirming] = useState(false);
  const disconnect = useMutation(
    orpc.marketplace.pos.disconnect.mutationOptions({
      onSuccess: async () => {
        setConfirming(false);
        await refreshPos();
      },
    }),
  );
  const rowNotice = pendingNotice && pendingNotice.connectionId === conn.id ? pendingNotice : null;
  const isBusy = rowNotice !== null && rowNotice.kind !== 'still_running';

  return (
    <div className="space-y-2 pt-1">
      <div className="flex flex-wrap gap-2">
        {conn.status === 'active' && onTest && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={rowNotice?.kind === 'test'}
            disabled={isBusy}
            data-testid={`pos-test-saved-${conn.id}`}
            onClick={() => onTest(conn.id)}
          >
            {rowNotice?.kind === 'test' ? t('testingAction') : t('testAction')}
          </Button>
        )}
        {conn.status === 'active' && onSyncPreview && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={rowNotice?.kind === 'sync'}
            disabled={isBusy}
            data-testid={`pos-sync-preview-${conn.id}`}
            onClick={() => onSyncPreview(conn.id)}
          >
            {t('syncPreviewAction')}
          </Button>
        )}
        {!confirming ? (
          <Button type="button" size="sm" variant="ghost" className="min-h-11" onClick={() => setConfirming(true)}>
            {t('disconnectAction')}
          </Button>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">{t('disconnectConfirm')}</span>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="min-h-11"
              loading={disconnect.isPending}
              onClick={() => disconnect.mutate({ id: conn.id })}
            >
              {t('disconnectYes')}
            </Button>
            <Button type="button" size="sm" variant="ghost" className="min-h-11" onClick={() => setConfirming(false)}>
              {t('keepAction')}
            </Button>
          </div>
        )}
      </div>
      {rowNotice && (
        <p role="status" className="text-xs text-muted-foreground">
          {rowNotice.kind === 'test'
            ? t('testQueuedNotice')
            : rowNotice.kind === 'still_running'
              ? t('syncStillRunningNotice')
              : t('syncPreviewQueuedNotice', { period: rowNotice.periodYm ?? previousVietnamPeriodYm() })}
        </p>
      )}
      {disconnect.error && <ErrorText>{errorMessage(disconnect.error)}</ErrorText>}
    </div>
  );
}

function PosDraftProposalCta({
  platform,
  connectionId,
  expectedPreviewSha256,
  previewReady,
  previewFetching = false,
  previewError = false,
  orgSlug,
}: {
  platform: PosPlatformKey;
  connectionId: string;
  expectedPreviewSha256?: string | null | undefined;
  previewReady: boolean;
  previewFetching?: boolean | undefined;
  previewError?: boolean | undefined;
  orgSlug?: string | undefined;
}) {
  const t = useTranslations('marketplaceConnections.pos');
  const locale = useLocale();
  const [result, setResult] = useState<PosDraftProposalResult | null>(null);
  const propose = useMutation(
    orpc.marketplace.pos.proposeDraft.mutationOptions({
      onSuccess: (data) => {
        setResult(data);
      },
    }),
  );

  return (
    <div className="space-y-2 border-t pt-2.5" data-testid={`pos-draft-proposal-${platform}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="min-h-11"
          loading={propose.isPending}
          disabled={propose.isPending || !previewReady || previewFetching || previewError}
          data-testid={`pos-propose-draft-${platform}`}
          onClick={() =>
            propose.mutate({
              id: connectionId,
              ...(expectedPreviewSha256 ? { expectedPreviewSha256 } : {}),
              lang: locale.startsWith('en') ? 'en' : 'vi',
            })
          }
        >
          {propose.isPending ? t('proposeDraftPending') : t('proposeDraftAction')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t('proposeDraftNoAutoPostNote')}</p>
      {propose.error && <ErrorText>{errorMessage(propose.error)}</ErrorText>}
      {result && (
        <div
          role="status"
          className="space-y-1.5 rounded-md border bg-background p-2.5 text-xs"
          data-testid={`pos-draft-proposal-result-${platform}`}
        >
          <p className="font-medium text-foreground">
            {result.alreadyPosted
              ? t('proposeDraftAlreadyPosted')
              : result.duplicate
                ? t('proposeDraftDuplicate')
                : t('proposeDraftCreated')}
          </p>
          {!result.alreadyPosted && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground">{t('proposeDraftMemoLabel')}</span>
                <Badge variant={result.ai === 'used' ? 'secondary' : 'outline'}>
                  {result.ai === 'used' ? t('proposeDraftMemoAiBadge') : t('proposeDraftMemoFallbackBadge')}
                </Badge>
              </div>
              <p className="leading-relaxed text-muted-foreground break-words">{result.memo}</p>
            </>
          )}
          {orgSlug && (
            <Link
              to="/$slug/inbox/$id"
              params={{ slug: orgSlug, id: result.proposalId }}
              className="inline-flex min-h-11 items-center rounded-sm text-xs font-medium text-primary underline underline-offset-4 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('proposeDraftOpenInbox')}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

export function PosPlatformDetailsBody({
  platform,
  connections,
  preview,
  previewConnectionId,
  previewFetching,
  previewError,
  canManage,
  canPropose,
  orgSlug,
  onTest,
  onSyncPreview,
  pendingNotice,
  actionError,
}: {
  platform: PosPlatformKey;
  connections: readonly PosConnectionSummary[];
  preview?: PosReconciliationPreview | undefined;
  previewConnectionId?: string | undefined;
  previewFetching?: boolean | undefined;
  previewError?: boolean | undefined;
  canManage: boolean;
  canPropose: boolean;
  orgSlug?: string | undefined;
  onTest?: ((connectionId: string) => void) | undefined;
  onSyncPreview?: ((connectionId: string) => void) | undefined;
  pendingNotice?: { readonly connectionId: string; readonly kind: 'test' | 'sync' | 'still_running'; readonly periodYm?: string } | null | undefined;
  actionError?: { readonly platform: PosPlatformKey; readonly error: unknown } | null | undefined;
}) {
  const t = useTranslations('marketplaceConnections.pos');
  const f = useFormat();
  const platformName = t(`platforms.${platform}.name` as never);
  const selectedConn =
    previewConnectionId !== undefined
      ? connections.find((c) => c.id === previewConnectionId && c.status === 'active')
      : selectLatestSyncedPosByPlatform(connections).get(platform);
  const matchedPreview = selectedConn && preview && preview.platform === platform ? preview : undefined;
  return (
    <div className="min-w-0 space-y-3 overflow-x-hidden">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{t('readOnlyBadge')}</Badge>
        <Badge variant="secondary">{t('noAutoPostBadge')}</Badge>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground break-words">
        {t('hostLabel')}: <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{POS_PINNED_HOSTS[platform]}</code>
      </p>
      <p className="text-xs leading-relaxed text-muted-foreground break-words">
        {t('readOnlyGuardrail', { platform: platformName })}
      </p>
      {connections.length === 0 ? (
        <p className="text-xs text-subtle-foreground break-words">
          {t('noConnectionYet', { platform: platformName })}
        </p>
      ) : (
        <ul className="divide-y rounded-md border px-3">
          {connections.map((conn) => {
            const testedOk = conn.status === 'active' && conn.lastTestState === 'works';
            const untested = conn.status === 'active' && conn.lastTestState === null;
            const badgeVariant = testedOk ? 'success' : untested ? 'secondary' : 'warning';
            const badgeLabel = testedOk
              ? t('statusConnected', { count: '1' })
              : untested
                ? t('statusSavedNotTested')
                : t('statusAttention');
            return (
              <li key={conn.id} className="space-y-1.5 py-3" data-testid={`pos-connection-${conn.id}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium break-words">{conn.displayName}</span>
                  <Badge variant={badgeVariant}>{badgeLabel}</Badge>
                </div>
                <p className="text-xs text-muted-foreground break-words">
                  {t('accountLabel', { account: conn.externalAccountId })}
                </p>
                {conn.lastTestState && (
                  <p className="text-xs text-muted-foreground break-words">
                    {t(`testStates.${conn.lastTestState}` as never)}
                    {conn.lastTestedAt ? ` · ${t('lastTested', { when: f.dateTime(conn.lastTestedAt) })}` : ''}
                  </p>
                )}
                {conn.lastSyncedAt && (
                  <p className="text-xs text-muted-foreground break-words">
                    {t('lastSynced', { when: f.dateTime(conn.lastSyncedAt) })}
                    {conn.lastOrderCount !== null ? ` · ${t('lastOrders', { count: String(conn.lastOrderCount) })}` : ''}
                  </p>
                )}
                {canManage && (
                  <PosConnectionRowActions conn={conn} onTest={onTest} onSyncPreview={onSyncPreview} pendingNotice={pendingNotice} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {actionError && actionError.platform === platform && <ErrorText>{errorMessage(actionError.error)}</ErrorText>}
      {canManage && <PosConnectForm platform={platform} />}
      {matchedPreview && selectedConn && (
        <div
          className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs"
          data-testid={`pos-preview-${platform}`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">{t('previewTitle', { period: matchedPreview.periodYm })}</span>
            <Badge variant="outline">{t('previewDraftBadge')}</Badge>
            <span
              className="text-xs font-medium text-muted-foreground break-words"
              data-testid={`pos-preview-shop-${platform}`}
            >
              {selectedConn.displayName} ({selectedConn.externalAccountId})
            </span>
          </div>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('previewGross')}</dt>
              <dd className="font-medium tabular-nums">{matchedPreview.grossRevenue} {matchedPreview.currencyCode}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('previewDiscounts')}</dt>
              <dd className="font-medium tabular-nums">{matchedPreview.returnsAndDiscounts} {matchedPreview.currencyCode}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('previewNetRevenue')}</dt>
              <dd className="font-medium tabular-nums">{matchedPreview.netRevenue} {matchedPreview.currencyCode}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('previewFees')}</dt>
              <dd className="font-medium tabular-nums">{matchedPreview.platformFees} {matchedPreview.currencyCode}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('previewShipping')}</dt>
              <dd className="font-medium tabular-nums">{matchedPreview.shippingFees} {matchedPreview.currencyCode}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('previewNetPayout')}</dt>
              <dd className="font-medium tabular-nums">{matchedPreview.netPayout} {matchedPreview.currencyCode}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('previewCod')}</dt>
              <dd className="font-medium tabular-nums">{matchedPreview.totalCodAmount} {matchedPreview.currencyCode}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{t('previewVariance')}</dt>
              <dd className="font-medium tabular-nums">
                {matchedPreview.reconciledVariance === null
                  ? t('previewVariancePending')
                  : `${matchedPreview.reconciledVariance} ${matchedPreview.currencyCode}`}
              </dd>
            </div>
          </dl>
          <p className="text-muted-foreground">{t('previewDraftLines', { count: String(matchedPreview.draftLines.length) })}</p>
          {matchedPreview.skippedOrderCount > 0 && (
            <p className="text-muted-foreground">{t('previewSkippedOrders', { count: String(matchedPreview.skippedOrderCount) })}</p>
          )}
          {matchedPreview.truncated && <p className="font-medium text-warning">{t('previewTruncated')}</p>}
          {matchedPreview.doubleTaxWarning && <p className="font-medium text-warning">{t('previewDoubleTaxWarning')}</p>}
          {matchedPreview.warnings.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
              {matchedPreview.warnings.map((warning, idx) => (
                <li key={`${idx}-${warning.slice(0, 24)}`} className="break-words">{warning}</li>
              ))}
            </ul>
          )}
          {matchedPreview.requiresAccountantSignOff && <p className="text-muted-foreground">{t('previewSignOffRequired')}</p>}
          {canPropose && (
            <PosDraftProposalCta
              key={`${selectedConn.id}:${selectedConn.lastPreviewSha256 ?? matchedPreview.periodYm}:${matchedPreview.netPayout}`}
              platform={platform}
              connectionId={selectedConn.id}
              expectedPreviewSha256={selectedConn.lastPreviewSha256}
              previewReady={Boolean(matchedPreview)}
              previewFetching={previewFetching}
              previewError={previewError}
              orgSlug={orgSlug}
            />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Compact read-only POS connector summary cards for KiotViet, Sapo, and Haravan (Wave 39-5, Refs #13903).
 * Uses #13840's IntegrationSummaryCard and IntegrationConfigDrawer when standalone, or clean expandable
 * panels when nested inside MarketplaceConnectionsCard's drawer so mobile focus never traps nested modals.
 */
export function PosConnectionsSection({
  role,
  orgSlug,
  nested = false,
  connections = [],
  previews,
  previewConnectionIds,
  previewFetchingByPlatform,
  previewErrorByPlatform,
  onTest,
  onSyncPreview,
  pendingNotice,
  actionError,
}: {
  role: Role;
  orgSlug?: string | undefined;
  nested?: boolean;
  connections?: readonly PosConnectionSummary[] | undefined;
  previews?: Partial<Record<PosPlatformKey, PosReconciliationPreview>> | undefined;
  previewConnectionIds?: Partial<Record<PosPlatformKey, string>> | undefined;
  previewFetchingByPlatform?: Partial<Record<PosPlatformKey, boolean>> | undefined;
  previewErrorByPlatform?: Partial<Record<PosPlatformKey, boolean>> | undefined;
  onTest?: ((connectionId: string) => void) | undefined;
  onSyncPreview?: ((connectionId: string) => void) | undefined;
  pendingNotice?: { readonly connectionId: string; readonly kind: 'test' | 'sync' | 'still_running'; readonly periodYm?: string } | null | undefined;
  actionError?: { readonly platform: PosPlatformKey; readonly error: unknown } | null | undefined;
}) {
  const t = useTranslations('marketplaceConnections.pos');
  const tDrawer = useTranslations('integrationsHub.drawer');
  const headingId = useId();
  const [activePlatform, setActivePlatform] = useState<PosPlatformKey | null>(null);
  const canManage = role === 'owner' || role === 'admin';
  const canPropose = role === 'owner' || role === 'admin' || role === 'member';

  const statusForPlatform = (platform: PosPlatformKey) => {
    const items = connections.filter((c) => c.platform === platform && c.status !== 'revoked');
    const attention = items.filter((c) => c.status !== 'active' || (c.lastTestState !== null && c.lastTestState !== 'works')).length;
    const testedOk = items.filter((c) => c.status === 'active' && c.lastTestState === 'works').length;
    if (attention > 0) return { label: t('statusAttention'), variant: 'warning' as const, items };
    if (testedOk > 0) return { label: t('statusConnected', { count: String(items.length) }), variant: 'success' as const, items };
    if (items.length > 0) return { label: t('statusSavedNotTested'), variant: 'secondary' as const, items };
    return { label: t('statusDisconnected'), variant: 'secondary' as const, items };
  };

  return (
    <section
      aria-labelledby={headingId}
      className={nested ? 'mt-4 min-w-0 space-y-3 border-t pt-4' : 'min-w-0 space-y-3'}
      data-testid="pos-connections-section"
    >
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h4 id={headingId} className="text-sm font-semibold text-foreground break-words">
            {t('sectionTitle')}
          </h4>
          <Badge variant="outline">{t('readOnlyBadge')}</Badge>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground break-words">{t('sectionIntro')}</p>
      </div>

      <div className="grid min-w-0 gap-3">
        {POS_PLATFORMS_ORDER.map((platform) => {
          const { label, variant, items } = statusForPlatform(platform);
          const name = t(`platforms.${platform}.name` as never);
          const desc = t(`platforms.${platform}.description` as never);
          if (nested) {
            const expanded = activePlatform === platform;
            return (
              <Card key={platform} padding="sm" className="min-w-0 space-y-2" data-testid={`pos-summary-card-${platform}`}>
                <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground break-words">{name}</span>
                      <Badge variant={variant}>{label}</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground break-words">{desc}</p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    aria-expanded={expanded}
                    data-testid={`pos-toggle-${platform}`}
                    onClick={() => setActivePlatform(expanded ? null : platform)}
                  >
                    {canManage ? t('configure') : t('viewDetails')}
                  </Button>
                </div>
                {expanded && (
                  <div className="border-t pt-3">
                    <PosPlatformDetailsBody
                      platform={platform}
                      connections={items}
                      preview={previews?.[platform]}
                      previewConnectionId={previewConnectionIds?.[platform]}
                      previewFetching={previewFetchingByPlatform?.[platform]}
                      previewError={previewErrorByPlatform?.[platform]}
                      canManage={canManage}
                      canPropose={canPropose}
                      orgSlug={orgSlug}
                      onTest={onTest}
                      onSyncPreview={onSyncPreview}
                      pendingNotice={pendingNotice}
                      actionError={actionError}
                    />
                  </div>
                )}
              </Card>
            );
          }
          return (
            <IntegrationSummaryCard
              key={platform}
              testId={`pos-summary-card-${platform}`}
              triggerTestId={`pos-open-drawer-${platform}`}
              title={name}
              description={desc}
              statusLabel={label}
              statusVariant={variant}
              meta={<span>{POS_PINNED_HOSTS[platform]}</span>}
              actionLabel={canManage ? t('configure') : t('viewDetails')}
              onOpen={() => setActivePlatform(platform)}
            />
          );
        })}
      </div>

      {!nested && activePlatform && (
        <IntegrationConfigDrawer
          open={activePlatform !== null}
          onClose={() => setActivePlatform(null)}
          title={t(`platforms.${activePlatform}.name` as never)}
          description={t(`platforms.${activePlatform}.description` as never)}
          statusLabel={statusForPlatform(activePlatform).label}
          statusVariant={statusForPlatform(activePlatform).variant}
          closeLabel={tDrawer('closeLabel')}
          size="lg"
          testId={`pos-config-drawer-${activePlatform}`}
        >
          <PosPlatformDetailsBody
            platform={activePlatform}
            connections={statusForPlatform(activePlatform).items}
            preview={previews?.[activePlatform]}
            previewConnectionId={previewConnectionIds?.[activePlatform]}
            previewFetching={previewFetchingByPlatform?.[activePlatform]}
            previewError={previewErrorByPlatform?.[activePlatform]}
            canManage={canManage}
            canPropose={canPropose}
            orgSlug={orgSlug}
            onTest={onTest}
            onSyncPreview={onSyncPreview}
            pendingNotice={pendingNotice}
            actionError={actionError}
          />
        </IntegrationConfigDrawer>
      )}
    </section>
  );
}
