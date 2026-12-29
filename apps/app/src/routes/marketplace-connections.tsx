// SPDX-License-Identifier: AGPL-3.0-only
// The marketplace card in Settings (ADR-0045 point 7, issue #2519), with the finance module and only where the deployment offers an adapter or the org already has a connection:
// owners and admins connect the org's own seller account (what they type is sealed on the server and never shown back), test the connection, pull the orders now and disconnect; every
// member reads the connections, when the orders were last pulled and how that ended. A pull only puts the orders in the Inbox for a member to confirm, exactly as a report file does:
// the card writes no order and moves no stock. A platform no adapter serves stays on the report file ("nhập file báo cáo"), with no connect button.
// The server enforces every rule; the screen offers only what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { LegalEntity, MarketplaceAdapterInfo, MarketplaceConnection, MarketplacePlatformInfo } from '@ludy/kernel-contract';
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
}: {
  role: Role;
  orgSlug: string;
  layout?: 'drawer' | 'inline';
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
  // No adapter on and nothing connected: nothing to show, so a deployment that offers none draws no card.
  if (!loading && !failure && !marketplaceCardShown(adapters, list)) return null;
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
      </IntegrationConfigDrawer>
    </>
  );
}
