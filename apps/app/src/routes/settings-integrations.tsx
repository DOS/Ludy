// SPDX-License-Identifier: AGPL-3.0-only
// Unified Integrations Hub (/{org}/settings/integrations, #11756):
// Lists all native Ludy integrations by category with live connected/disconnected status and
// 1-click navigation, plus the DOS Claw Connectors OAuth bridge when AGENT_GATEWAY_URL is active.
// In standalone self-hosted mode (externalAgentEnabled false/absent), zero DOS Cloud calls are made.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Suspense, lazy, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, type GitProvider } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { IntegrationConfigDrawer } from '../components/finance/integration-config-drawer.tsx';
import { ErrorText, LoadError, PageCanvas, PageHeader, PageSkeleton } from '../components/ui.tsx';
import { aiConnectionsVisible } from '../lib/agents.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import {
  INTEGRATION_CATEGORIES,
  buildNativeIntegrationsCatalog,
  canManageExternalConnectors,
  disconnectExternalConnector,
  isExternalConnectorsBridgeActive,
  listExternalConnectors,
  startExternalConnectorOAuth,
  type ExternalConnectorItem,
  type IntegrationCategory,
  type NativeIntegrationItem,
} from '../lib/integrations-hub.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';

const GitAccountsDialog = lazy(() =>
  import('../components/git-accounts-dialog.tsx').then((m) => ({ default: m.GitAccountsDialog })),
);

const MESSAGING_PROVIDERS = new Set(['zalo_oa', 'zalo', 'messenger', 'telegram', 'whatsapp', 'email', 'line', 'tiktok_shop', 'bio_inquiry', 'landing_page', 'web_chat', 'web_inquiry']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isSafeOAuthRedirectUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isActiveStatus(status: string | null | undefined): boolean {
  return status === 'active' || status === 'connected';
}

function ExternalConnectorCard({
  connector,
  orgId,
  orgSlug,
  canManage,
  vyActive,
  onMutated,
}: {
  connector: ExternalConnectorItem;
  orgId: string;
  orgSlug: string;
  canManage: boolean;
  vyActive: boolean;
  onMutated: () => void;
}) {
  const t = useTranslations('integrationsHub');
  const [actionError, setActionError] = useState<string | null>(null);

  const connectMutation = useMutation({
    mutationFn: async () => {
      const redirectUri = typeof window !== 'undefined' ? window.location.href : undefined;
      return startExternalConnectorOAuth({ orgId, orgSlug, connectorId: connector.id, redirectUri });
    },
    onSuccess: (res) => {
      if (typeof window !== 'undefined' && res.authorizationUrl && isSafeOAuthRedirectUrl(res.authorizationUrl)) {
        setActionError(null);
        window.location.assign(res.authorizationUrl);
      } else {
        setActionError(t('bridge.invalidAuthUrl'));
      }
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const disconnectMutation = useMutation({
    mutationFn: () => disconnectExternalConnector({ orgId, orgSlug, connectorId: connector.id }),
    onSuccess: () => {
      setActionError(null);
      onMutated();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const connected = connector.status === 'connected';
  const hasGrantToRevoke = connected || connector.status === 'expired' || connector.status === 'error';
  const badgeVariant = connected ? 'success' : connector.status === 'error' || connector.status === 'expired' ? 'destructive' : 'secondary';
  const statusLabel =
    connector.status === 'connected'
      ? t('status.connected')
      : connector.status === 'expired'
        ? t('status.expired')
        : connector.status === 'error'
          ? t('status.error')
          : t('status.disconnected');

  return (
    <Card padding="md" className="flex flex-col justify-between gap-3" data-testid={`dos-claw-connector-${connector.slug}`}>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{connector.name}</h3>
          <Badge variant={badgeVariant}>{statusLabel}</Badge>
        </div>
        {connector.description && <p className="text-xs text-subtle-foreground">{connector.description}</p>}
        {connector.accountLabel && (
          <p className="text-xs text-muted-foreground">{t('bridge.accountLabel', { account: connector.accountLabel })}</p>
        )}
      </div>

      <div className="space-y-2">
        {actionError && <ErrorText>{actionError}</ErrorText>}
        {canManage && (
          <div className="flex flex-wrap items-center gap-2">
            {!connected && (
              <Button
                type="button"
                variant="default"
                size="sm"
                className="min-h-11"
                disabled={connectMutation.isPending || !vyActive}
                onClick={() => connectMutation.mutate()}
              >
                {connector.status === 'expired' || connector.status === 'error' ? t('bridge.reconnect') : t('bridge.connect')}
              </Button>
            )}
            {hasGrantToRevoke && (
              <ConfirmDialog
                title={t('bridge.disconnectTitle', { name: connector.name })}
                description={t('bridge.disconnectDescription')}
                confirm={t('bridge.disconnect')}
                destructive
                disabled={disconnectMutation.isPending}
                onConfirm={() => disconnectMutation.mutate()}
                render={<Button type="button" variant="outline" size="sm" className="min-h-11" />}
              >
                {t('bridge.disconnect')}
              </ConfirmDialog>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

function DosClawConnectorsBridgeSection({
  orgId,
  orgSlug,
  role,
}: {
  orgId: string;
  orgSlug: string;
  role: string;
}) {
  const t = useTranslations('integrationsHub');
  const canManage = canManageExternalConnectors(role);
  const queryKey = ['external-connectors', orgId] as const;

  const connectorsQuery = useQuery({
    queryKey,
    queryFn: ({ signal }) => listExternalConnectors({ orgId, orgSlug, signal }),
    enabled: canManage,
  });

  const refresh = () => void queryClient.invalidateQueries({ queryKey });

  return (
    <section aria-labelledby="dos-claw-connectors-heading" className="space-y-3" data-testid="dos-claw-connectors-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="dos-claw-connectors-heading" className="text-base font-semibold text-foreground">
            {t('bridge.title')}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('bridge.lead')}</p>
        </div>
        <Badge variant="secondary">{t('bridge.cloudBadge')}</Badge>
      </div>

      <p className="text-xs text-subtle-foreground">{t('bridge.aiGovernanceNote')}</p>

      {!canManage ? (
        <Card padding="md" className="block">
          <p className="text-sm text-muted-foreground">{t('bridge.adminOnly')}</p>
        </Card>
      ) : connectorsQuery.isLoading ? (
        <Card padding="md" className="block">
          <p className="text-sm text-muted-foreground">{t('bridge.loading')}</p>
        </Card>
      ) : connectorsQuery.error ? (
        <Card padding="md" className="block space-y-2">
          <ErrorText>{errorMessage(connectorsQuery.error)}</ErrorText>
          <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={refresh}>
            {t('bridge.retry')}
          </Button>
        </Card>
      ) : !connectorsQuery.data?.enabled || connectorsQuery.data.connectors.length === 0 ? (
        <Card padding="md" className="block">
          <p className="text-sm text-muted-foreground">{t('bridge.empty')}</p>
        </Card>
      ) : (
        <div className="space-y-3">
          {!connectorsQuery.data.vyActive && (
            <Card padding="sm" className="block">
              <p className="text-xs text-muted-foreground">{t('bridge.vyInactiveNote')}</p>
            </Card>
          )}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {connectorsQuery.data.connectors.map((connector) => (
              <ExternalConnectorCard
                key={connector.id}
                connector={connector}
                orgId={orgId}
                orgSlug={orgSlug}
                canManage={canManage}
                vyActive={connectorsQuery.data.vyActive}
                onMutated={refresh}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function NativeIntegrationCard({
  item,
  orgSlug,
  canManage,
  onInspect,
  onManageGit,
}: {
  item: NativeIntegrationItem;
  orgSlug: string;
  canManage: boolean;
  onInspect: (item: NativeIntegrationItem) => void;
  onManageGit: (provider: GitProvider) => void;
}) {
  const gitProvider = item.gitProvider;
  const t = useTranslations('integrationsHub');
  const badgeVariant = item.status === 'connected' ? 'success' : 'secondary';
  const statusText =
    item.status === 'connected'
      ? t('status.connectedCount', { count: String(item.connectedCount) })
      : item.status === 'module_off'
        ? t('status.moduleOff')
        : item.status === 'configure'
          ? t('status.configure')
          : item.status === 'unknown'
            ? t('status.unknown')
            : t('status.disconnected');

  const actionLabel =
    item.status === 'module_off'
      ? t('actions.enableApp')
      : item.status === 'connected' || item.status === 'configure'
        ? t('actions.manage')
        : t('actions.connect');

  return (
    <Card padding="md" className="flex flex-col justify-between gap-3" data-testid={`integration-card-${item.id}`}>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t(item.nameKey as never)}</h3>
          <Badge variant={badgeVariant}>{statusText}</Badge>
        </div>
        <p className="text-xs text-subtle-foreground">{t(item.descriptionKey as never)}</p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-muted-foreground">{t(`categories.${item.category}` as never)}</span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11"
            onClick={() => onInspect(item)}
            data-testid={`integration-drawer-trigger-${item.id}`}
          >
            {t('drawer.viewDetails')}
          </Button>
          {item.status === 'module_off' ? (
            <Link
              to="/$slug/apps"
              params={{ slug: orgSlug }}
              search={{ manage: 1 }}
              className={`${buttonVariants({ variant: 'outline', size: 'sm' })} min-h-11`}
            >
              {actionLabel}
            </Link>
          ) : item.adminManaged && !canManage ? (
            <span className="text-xs text-subtle-foreground">{t('actions.adminOnly')}</span>
          ) : gitProvider ? (
            <Button
              type="button"
              variant={item.status === 'connected' ? 'outline' : 'default'}
              size="sm"
              className="min-h-11"
              onClick={() => onManageGit(gitProvider)}
              data-testid={`integration-manage-${item.id}`}
            >
              {actionLabel}
            </Button>
          ) : (
            <Link
              to={item.to}
              params={{ slug: orgSlug }}
              {...(item.hash ? { hash: item.hash } : {})}
              className={`${buttonVariants({ variant: item.status === 'connected' ? 'outline' : 'default', size: 'sm' })} min-h-11`}
            >
              {actionLabel}
            </Link>
          )}
        </div>
      </div>
    </Card>
  );
}

export function SettingsIntegrationsHubPage() {
  useModulesVersion();
  const t = useTranslations('integrationsHub');
  const [selectedCategory, setSelectedCategory] = useState<'all' | IntegrationCategory>('all');
  const [search, setSearch] = useState('');
  const [activeDrawerItem, setActiveDrawerItem] = useState<NativeIntegrationItem | null>(null);
  const [gitDialogProvider, setGitDialogProvider] = useState<GitProvider | null>(null);

  const org = useQuery(orpc.org.get.queryOptions());
  const modules = installedModules();
  const config = getConfig();
  const mcpEnabled = aiConnectionsVisible(config.mcpEnabled);
  const bridgeActive = isExternalConnectorsBridgeActive(config.externalAgentEnabled);

  const hasSocial = modules.includes('social');
  const hasEmail = modules.includes('email');
  const hasMeetings = modules.includes('meetings');
  const hasAds = modules.includes('ads');
  const hasFinance = modules.includes('finance');
  const hasProjects = modules.includes('projects');
  const canManage = canManageExternalConnectors(org.data?.role);
  const globalPack = org.data ? isGlobalPack(org.data) : false;

  const channelsQuery = useQuery({
    ...orpc.channels.list.queryOptions({ input: { includeMessaging: true } }),
    enabled: Boolean(org.data) && hasSocial,
  });
  const emailWebhooksQuery = useQuery({
    ...orpc.email.webhooks.list.queryOptions({ input: {} }),
    enabled: Boolean(org.data) && hasEmail && canManage,
  });
  const calendarsQuery = useQuery({
    ...orpc.calendar.connections.queryOptions(),
    enabled: Boolean(org.data),
  });
  const meetingPlatformsQuery = useQuery({
    ...orpc.meetingPlatform.connections.queryOptions(),
    enabled: Boolean(org.data) && hasMeetings,
  });
  const adsAccountsQuery = useQuery({
    ...orpc.ads.accounts.queryOptions(),
    enabled: Boolean(org.data) && hasAds,
  });
  const marketplaceQuery = useQuery({
    ...orpc.marketplace.connections.list.queryOptions(),
    enabled: Boolean(org.data) && hasFinance,
  });
  const bankFeedsQuery = useQuery({
    ...orpc.bankFeeds.connections.queryOptions(),
    enabled: Boolean(org.data) && hasFinance && canManage,
  });
  const orgApiKeysQuery = useQuery({
    ...orpc.org.apiKeys.list.queryOptions({ input: {} }),
    enabled: Boolean(org.data) && canManage,
  });
  const einvoiceQuery = useQuery({
    ...orpc.einvoice.connections.list.queryOptions(),
    enabled: Boolean(org.data) && hasFinance && !globalPack,
  });
  const misaAmisQuery = useQuery({
    ...orpc.misaAmis.connections.list.queryOptions(),
    enabled: Boolean(org.data) && hasFinance && !globalPack,
  });
  const gitAccountsQuery = useQuery({
    ...orpc.projects.github.accounts.queryOptions({ input: {} }),
    enabled: Boolean(org.data) && hasProjects && canManage,
  });
  const mcpGrantsQuery = useQuery({
    ...orpc.mcp.grant.list.queryOptions({ input: {} }),
    enabled: Boolean(org.data) && mcpEnabled,
  });

  const catalog = useMemo(() => {
    const channelRows = channelsQuery.data;
    const messagingCount = channelRows
      ? channelRows.filter(
          (row) =>
            isActiveStatus(row.status) &&
            (MESSAGING_PROVIDERS.has(row.provider) ||
              (row.provider === 'facebook_page' && row.chatState !== 'off')),
        ).length
      : undefined;
    const socialCount = channelRows
      ? channelRows.filter(
          (row) => isActiveStatus(row.status) && !MESSAGING_PROVIDERS.has(row.provider),
        ).length
      : undefined;

    const gitAccounts = gitAccountsQuery.data?.accounts;
    const gitCount = (provider: GitProvider) =>
      (gitAccounts ?? []).filter((a) => a.orgWide && a.gitProvider === provider && isActiveStatus(a.status)).length;

    const now = Date.now();
    return buildNativeIntegrationsCatalog({
      modules,
      mcpEnabled,
      isGlobalPack: globalPack,
      counts: {
        ...(messagingCount !== undefined ? { messagingChannels: messagingCount } : {}),
        ...(emailWebhooksQuery.data !== undefined
          ? { emailWebhooks: emailWebhooksQuery.data.items.filter((w) => w.enabled).length }
          : {}),
        ...(calendarsQuery.data !== undefined
          ? { calendars: calendarsQuery.data.filter((c) => isActiveStatus(c.status)).length }
          : {}),
        ...(meetingPlatformsQuery.data !== undefined
          ? { meetingPlatforms: meetingPlatformsQuery.data.filter((m) => isActiveStatus(m.status)).length }
          : {}),
        ...(socialCount !== undefined ? { socialChannels: socialCount } : {}),
        ...(adsAccountsQuery.data !== undefined
          ? { adAccounts: adsAccountsQuery.data.filter((a) => isActiveStatus(a.connectionStatus)).length }
          : {}),
        ...(marketplaceQuery.data !== undefined
          ? { marketplaces: marketplaceQuery.data.filter((m) => isActiveStatus(m.status)).length }
          : {}),
        ...(bankFeedsQuery.data !== undefined
          ? { bankFeeds: bankFeedsQuery.data.filter((b) => isActiveStatus(b.status)).length }
          : {}),
        ...(einvoiceQuery.data !== undefined
          ? { einvoice: einvoiceQuery.data.filter((e) => isActiveStatus(e.status)).length }
          : {}),
        ...(misaAmisQuery.data !== undefined
          ? { misaAmis: misaAmisQuery.data.filter((m) => isActiveStatus(m.status)).length }
          : {}),
        ...(gitAccounts !== undefined
          ? { gitGithub: gitCount('github'), gitGitlab: gitCount('gitlab'), gitBitbucket: gitCount('bitbucket') }
          : {}),
        ...(orgApiKeysQuery.data !== undefined
          ? { apiKeys: orgApiKeysQuery.data.items.filter((k) => k.revokedAt === null).length }
          : {}),
        ...(mcpGrantsQuery.data !== undefined
          ? { mcpGrants: mcpGrantsQuery.data.filter((g) => g.revokedAt === null && new Date(g.expiresAt).getTime() > now).length }
          : {}),
      },
    });
  }, [
    modules,
    mcpEnabled,
    globalPack,
    channelsQuery.data,
    emailWebhooksQuery.data,
    calendarsQuery.data,
    meetingPlatformsQuery.data,
    adsAccountsQuery.data,
    marketplaceQuery.data,
    bankFeedsQuery.data,
    einvoiceQuery.data,
    misaAmisQuery.data,
    gitAccountsQuery.data,
    orgApiKeysQuery.data,
    mcpGrantsQuery.data,
  ]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((item) => {
      if (selectedCategory !== 'all' && item.category !== selectedCategory) return false;
      if (q === '') return true;
      const name = String(t(item.nameKey as never)).toLowerCase();
      const desc = String(t(item.descriptionKey as never)).toLowerCase();
      return name.includes(q) || desc.includes(q) || item.id.includes(q);
    });
  }, [catalog, selectedCategory, search, t]);

  const countableItems = catalog.filter((item) => item.status === 'connected' || item.status === 'disconnected');
  const connectedNativeCount = countableItems.filter((item) => item.status === 'connected').length;

  if (org.isLoading) return <PageSkeleton body="cards" />;
  if (org.error) return <LoadError error={org.error} refetch={() => org.refetch()} isFetching={org.isFetching} />;
  if (!org.data) return null;

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <Link
            to="/$slug/settings/connections"
            params={{ slug: org.data.slug }}
            className={`${buttonVariants({ variant: 'outline', size: 'sm' })} min-h-11`}
          >
            {t('backToConnections')}
          </Link>
        }
      />

      <div className="space-y-8" data-testid="integrations-hub">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Badge variant="secondary" data-testid="integrations-hub-connected-count">
              {t('summary.connected', { count: String(connectedNativeCount), total: String(countableItems.length) })}
            </Badge>
          </div>
          <div className="w-full sm:w-72">
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchPlaceholder')}
              className="min-h-11"
              data-testid="integrations-hub-search"
            />
          </div>
        </div>

        <div
          role="group"
          aria-label={t('categoryFilterLabel')}
          className="flex flex-wrap gap-2"
          data-testid="integrations-hub-categories"
        >
          <Button
            type="button"
            aria-pressed={selectedCategory === 'all'}
            variant={selectedCategory === 'all' ? 'default' : 'outline'}
            size="sm"
            className="min-h-11"
            onClick={() => setSelectedCategory('all')}
          >
            {t('categories.all')} ({catalog.length})
          </Button>
          {INTEGRATION_CATEGORIES.map((category) => {
            const count = catalog.filter((item) => item.category === category).length;
            if (count === 0) return null;
            return (
              <Button
                key={category}
                type="button"
                aria-pressed={selectedCategory === category}
                variant={selectedCategory === category ? 'default' : 'outline'}
                size="sm"
                className="min-h-11"
                onClick={() => setSelectedCategory(category)}
              >
                {t(`categories.${category}` as never)} ({count})
              </Button>
            );
          })}
        </div>

        <section aria-labelledby="native-integrations-heading" className="space-y-3">
          <h2 id="native-integrations-heading" className="text-base font-semibold text-foreground">
            {t('nativeHeading')}
          </h2>
          {filteredItems.length === 0 ? (
            <Card padding="md" className="block">
              <p className="text-sm text-muted-foreground">{t('noMatches')}</p>
            </Card>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {filteredItems.map((item) => (
                <NativeIntegrationCard
                  key={item.id}
                  item={item}
                  orgSlug={org.data.slug}
                  canManage={canManage}
                  onInspect={setActiveDrawerItem}
                  onManageGit={setGitDialogProvider}
                />
              ))}
            </div>
          )}
        </section>

        {bridgeActive && (
          <DosClawConnectorsBridgeSection
            orgId={org.data.orgId}
            orgSlug={org.data.slug}
            role={org.data.role}
          />
        )}
      </div>

      {gitDialogProvider !== null && canManage && (
        <Suspense fallback={null}>
          <GitAccountsDialog
            key={gitDialogProvider}
            provider={gitDialogProvider}
            orgSlug={org.data.slug}
            onClose={() => setGitDialogProvider(null)}
          />
        </Suspense>
      )}

      <IntegrationConfigDrawer
        open={activeDrawerItem !== null}
        onClose={() => setActiveDrawerItem(null)}
        title={activeDrawerItem ? t(activeDrawerItem.nameKey as never) : ''}
        description={activeDrawerItem ? t(activeDrawerItem.descriptionKey as never) : undefined}
        statusLabel={
          activeDrawerItem
            ? activeDrawerItem.status === 'connected'
              ? t('status.connectedCount', { count: String(activeDrawerItem.connectedCount) })
              : activeDrawerItem.status === 'module_off'
                ? t('status.moduleOff')
                : activeDrawerItem.status === 'configure'
                  ? t('status.configure')
                  : activeDrawerItem.status === 'unknown'
                    ? t('status.unknown')
                    : t('status.disconnected')
            : undefined
        }
        statusVariant={activeDrawerItem?.status === 'connected' ? 'success' : 'secondary'}
        closeLabel={t('drawer.closeLabel')}
        testId="integrations-hub-config-drawer"
        footer={
          activeDrawerItem ? (
            activeDrawerItem.status === 'module_off' ? (
              <Link
                to="/$slug/apps"
                params={{ slug: org.data.slug }}
                search={{ manage: 1 }}
                onClick={() => setActiveDrawerItem(null)}
                className={`${buttonVariants({ variant: 'default', size: 'sm' })} min-h-11`}
              >
                {t('actions.enableApp')}
              </Link>
            ) : activeDrawerItem.adminManaged && !canManage ? (
              <span className="text-xs text-subtle-foreground">{t('actions.adminOnly')}</span>
            ) : activeDrawerItem.gitProvider ? (
              <Button
                type="button"
                size="sm"
                className="min-h-11"
                onClick={() => {
                  setGitDialogProvider(activeDrawerItem.gitProvider ?? null);
                  setActiveDrawerItem(null);
                }}
              >
                {activeDrawerItem.status === 'connected' ? t('actions.manage') : t('actions.connect')}
              </Button>
            ) : (
              <Link
                to={activeDrawerItem.to}
                params={{ slug: org.data.slug }}
                {...(activeDrawerItem.hash ? { hash: activeDrawerItem.hash } : {})}
                onClick={() => setActiveDrawerItem(null)}
                className={`${buttonVariants({ variant: 'default', size: 'sm' })} min-h-11`}
              >
                {t('drawer.openFullPage')}
              </Link>
            )
          ) : null
        }
      >
        {activeDrawerItem ? (
          <div className="space-y-4 text-sm">
            <dl className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-muted/30 p-3 sm:grid-cols-2">
              <div>
                <dt className="text-xs text-muted-foreground">{t('drawer.categoryLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  {t(`categories.${activeDrawerItem.category}` as never)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">{t('drawer.statusLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground">
                  {activeDrawerItem.status === 'connected'
                    ? t('status.connectedCount', { count: String(activeDrawerItem.connectedCount) })
                    : activeDrawerItem.status === 'module_off'
                      ? t('status.moduleOff')
                      : activeDrawerItem.status === 'configure'
                        ? t('status.configure')
                        : activeDrawerItem.status === 'unknown'
                          ? t('status.unknown')
                          : t('status.disconnected')}
                </dd>
              </div>
            </dl>
            <div className="rounded-lg border border-border bg-card p-3">
              <p className="text-xs font-semibold text-foreground">{t('drawer.hubOverviewTitle')}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t('drawer.hubOverviewHint')}</p>
            </div>
          </div>
        ) : null}
      </IntegrationConfigDrawer>
    </PageCanvas>
  );
}
