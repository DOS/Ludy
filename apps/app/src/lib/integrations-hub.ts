// SPDX-License-Identifier: AGPL-3.0-only
// Unified Integrations Hub catalog & external agent connectors client (#11756).
// Pure catalog helpers let unit tests verify categorization, live status aggregation,
// role gating, and standalone self-host fallback (zero external calls when unconfigured).
import type { GitProvider } from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { accessToken } from './auth.ts';
import { apiErrorFromResponse } from './errors.ts';
import { requestHeaders } from './org-access.ts';

export const INTEGRATION_CATEGORIES = [
  'communication',
  'calendar_meetings',
  'social_ads',
  'commerce',
  'finance_payments',
  'developer',
  'ai_mcp',
] as const;

export type IntegrationCategory = (typeof INTEGRATION_CATEGORIES)[number];

export type NativeIntegrationStatus = 'connected' | 'disconnected' | 'configure' | 'unknown' | 'module_off';

export type NativeIntegrationRoute =
  | '/$slug/social/channels'
  | '/$slug/settings/connections'
  | '/$slug/settings/sales'
  | '/$slug/settings/security'
  | '/$slug/settings/integrations'
  | '/$slug/ads'
  | '/$slug/sign/settings'
  | '/$slug/ai-connections'
  | '/$slug/agents';

export interface NativeIntegrationItem {
  id: string;
  category: IntegrationCategory;
  nameKey: string;
  descriptionKey: string;
  to: NativeIntegrationRoute;
  hash?: string | undefined;
  /** Set on a Git provider's card: it is connected and managed in a dialog on this screen, not on another one (#14106). */
  gitProvider?: GitProvider | undefined;
  requiredModules?: readonly string[] | undefined;
  /** True when the screen requires owner/admin role to manage org-wide config. */
  adminManaged: boolean;
  status: NativeIntegrationStatus;
  connectedCount: number;
}

export interface NativeIntegrationLiveCounts {
  messagingChannels: number;
  emailWebhooks: number;
  calendars: number;
  meetingPlatforms: number;
  socialChannels: number;
  adAccounts: number;
  marketplaces: number;
  bankFeeds: number;
  einvoice: number;
  misaAmis: number;
  gitGithub: number;
  gitGitlab: number;
  gitBitbucket: number;
  apiKeys: number;
  mcpGrants: number;
}

export interface BuildNativeCatalogInput {
  modules: readonly string[];
  counts: Partial<NativeIntegrationLiveCounts>;
  mcpEnabled: boolean;
  isGlobalPack?: boolean | undefined;
}

function hasAnyModule(installed: ReadonlySet<string>, required?: readonly string[]): boolean {
  if (!required || required.length === 0) return true;
  return required.some((mod) => installed.has(mod));
}

function resolveStatus(
  installed: ReadonlySet<string>,
  required: readonly string[] | undefined,
  count: number | undefined,
): NativeIntegrationStatus {
  if (!hasAnyModule(installed, required)) return 'module_off';
  if (count === undefined) return 'unknown';
  return count > 0 ? 'connected' : 'disconnected';
}

export function buildNativeIntegrationsCatalog(input: BuildNativeCatalogInput): NativeIntegrationItem[] {
  const installed = new Set(input.modules);
  const c = input.counts;
  const globalPack = input.isGlobalPack === true;

  const items: NativeIntegrationItem[] = [
    // Communication
    {
      id: 'messaging-channels',
      category: 'communication',
      nameKey: 'items.messagingChannels.name',
      descriptionKey: 'items.messagingChannels.description',
      to: '/$slug/social/channels',
      requiredModules: ['social'],
      adminManaged: true,
      connectedCount: c.messagingChannels ?? 0,
      status: resolveStatus(installed, ['social'], c.messagingChannels),
    },
    {
      id: 'email-webhooks',
      category: 'communication',
      nameKey: 'items.emailWebhooks.name',
      descriptionKey: 'items.emailWebhooks.description',
      to: '/$slug/settings/connections',
      hash: 'email-webhooks',
      requiredModules: ['email'],
      adminManaged: true,
      connectedCount: c.emailWebhooks ?? 0,
      status: resolveStatus(installed, ['email'], c.emailWebhooks),
    },
    // Calendar & Meetings
    {
      id: 'external-calendars',
      category: 'calendar_meetings',
      nameKey: 'items.externalCalendars.name',
      descriptionKey: 'items.externalCalendars.description',
      to: '/$slug/settings/sales',
      hash: 'booking-settings',
      adminManaged: false,
      connectedCount: c.calendars ?? 0,
      status: resolveStatus(installed, undefined, c.calendars),
    },
    {
      id: 'meeting-platforms',
      category: 'calendar_meetings',
      nameKey: 'items.meetingPlatforms.name',
      descriptionKey: 'items.meetingPlatforms.description',
      to: '/$slug/settings/security',
      hash: 'meeting-platforms',
      requiredModules: ['meetings'],
      adminManaged: false,
      connectedCount: c.meetingPlatforms ?? 0,
      status: resolveStatus(installed, ['meetings'], c.meetingPlatforms),
    },
    // Social & Ads
    {
      id: 'social-channels',
      category: 'social_ads',
      nameKey: 'items.socialChannels.name',
      descriptionKey: 'items.socialChannels.description',
      to: '/$slug/social/channels',
      requiredModules: ['social'],
      adminManaged: true,
      connectedCount: c.socialChannels ?? 0,
      status: resolveStatus(installed, ['social'], c.socialChannels),
    },
    {
      id: 'ads-accounts',
      category: 'social_ads',
      nameKey: 'items.adsAccounts.name',
      descriptionKey: 'items.adsAccounts.description',
      to: '/$slug/ads',
      requiredModules: ['ads'],
      adminManaged: true,
      connectedCount: c.adAccounts ?? 0,
      status: resolveStatus(installed, ['ads'], c.adAccounts),
    },
    // Commerce
    {
      id: 'marketplaces',
      category: 'commerce',
      nameKey: 'items.marketplaces.name',
      descriptionKey: 'items.marketplaces.description',
      to: '/$slug/settings/connections',
      hash: 'integrations',
      requiredModules: ['finance'],
      adminManaged: true,
      connectedCount: c.marketplaces ?? 0,
      status: resolveStatus(installed, ['finance'], c.marketplaces),
    },
    // Finance & Payments
    {
      id: 'bank-feeds',
      category: 'finance_payments',
      nameKey: 'items.bankFeeds.name',
      descriptionKey: 'items.bankFeeds.description',
      to: '/$slug/settings/connections',
      hash: 'integrations',
      requiredModules: ['finance'],
      adminManaged: true,
      connectedCount: c.bankFeeds ?? 0,
      status: resolveStatus(installed, ['finance'], c.bankFeeds),
    },
    ...(!globalPack
      ? [
          {
            id: 'einvoice',
            category: 'finance_payments' as const,
            nameKey: 'items.einvoice.name',
            descriptionKey: 'items.einvoice.description',
            to: '/$slug/settings/connections' as const,
            hash: 'integrations',
            requiredModules: ['finance'],
            adminManaged: true,
            connectedCount: c.einvoice ?? 0,
            status: resolveStatus(installed, ['finance'], c.einvoice),
          },
          {
            id: 'misa-amis',
            category: 'finance_payments' as const,
            nameKey: 'items.misaAmis.name',
            descriptionKey: 'items.misaAmis.description',
            to: '/$slug/settings/connections' as const,
            hash: 'integrations',
            requiredModules: ['finance'],
            adminManaged: true,
            connectedCount: c.misaAmis ?? 0,
            status: resolveStatus(installed, ['finance'], c.misaAmis),
          },
        ]
      : []),
    {
      id: 'esign-ca',
      category: 'finance_payments',
      nameKey: 'items.esignCa.name',
      descriptionKey: 'items.esignCa.description',
      to: '/$slug/sign/settings',
      requiredModules: ['sign'],
      adminManaged: true,
      connectedCount: 0,
      status: hasAnyModule(installed, ['sign']) ? 'configure' : 'module_off',
    },
    // Developer
    {
      id: 'git-github',
      category: 'developer',
      nameKey: 'items.gitGithub.name',
      descriptionKey: 'items.gitGithub.description',
      to: '/$slug/settings/integrations',
      gitProvider: 'github',
      requiredModules: ['projects'],
      adminManaged: true,
      connectedCount: c.gitGithub ?? 0,
      status: resolveStatus(installed, ['projects'], c.gitGithub),
    },
    {
      id: 'git-gitlab',
      category: 'developer',
      nameKey: 'items.gitGitlab.name',
      descriptionKey: 'items.gitGitlab.description',
      to: '/$slug/settings/integrations',
      gitProvider: 'gitlab',
      requiredModules: ['projects'],
      adminManaged: true,
      connectedCount: c.gitGitlab ?? 0,
      status: resolveStatus(installed, ['projects'], c.gitGitlab),
    },
    {
      id: 'git-bitbucket',
      category: 'developer',
      nameKey: 'items.gitBitbucket.name',
      descriptionKey: 'items.gitBitbucket.description',
      to: '/$slug/settings/integrations',
      gitProvider: 'bitbucket',
      requiredModules: ['projects'],
      adminManaged: true,
      connectedCount: c.gitBitbucket ?? 0,
      status: resolveStatus(installed, ['projects'], c.gitBitbucket),
    },
    {
      id: 'org-api-keys',
      category: 'developer',
      nameKey: 'items.orgApiKeys.name',
      descriptionKey: 'items.orgApiKeys.description',
      to: '/$slug/settings/connections',
      hash: 'org-api-keys',
      adminManaged: true,
      connectedCount: c.apiKeys ?? 0,
      status: resolveStatus(installed, undefined, c.apiKeys),
    },
    // AI & MCP
    ...(input.mcpEnabled
      ? [
          {
            id: 'remote-mcp',
            category: 'ai_mcp' as const,
            nameKey: 'items.remoteMcp.name',
            descriptionKey: 'items.remoteMcp.description',
            to: '/$slug/ai-connections' as const,
            adminManaged: false,
            connectedCount: c.mcpGrants ?? 0,
            status: resolveStatus(installed, undefined, c.mcpGrants),
          },
        ]
      : []),
    {
      id: 'ai-coworkers',
      category: 'ai_mcp',
      nameKey: 'items.aiCoworkers.name',
      descriptionKey: 'items.aiCoworkers.description',
      to: '/$slug/agents',
      adminManaged: true,
      connectedCount: 0,
      status: 'configure',
    },
  ];

  return items;
}

export function canManageExternalConnectors(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function isExternalConnectorsBridgeActive(externalAgentEnabled: boolean | undefined): boolean {
  return externalAgentEnabled === true;
}

export interface ExternalConnectorItem {
  id: string;
  slug: string;
  name: string;
  category: string;
  description?: string | undefined;
  status: 'connected' | 'disconnected' | 'expired' | 'error';
  accountLabel?: string | null | undefined;
  connectedAt?: string | null | undefined;
  scopes?: readonly string[] | undefined;
}

export interface ExternalConnectorsListResponse {
  enabled: boolean;
  vyActive: boolean;
  connectors: ExternalConnectorItem[];
}

export interface ExternalConnectorRequestOptions {
  orgId: string;
  orgSlug?: string | null | undefined;
  signal?: AbortSignal | undefined;
  fetchImpl?: typeof fetch | undefined;
}

async function authorizedFetch(
  path: string,
  opts: ExternalConnectorRequestOptions,
  init: RequestInit = {},
): Promise<Response> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const baseHeaders = requestHeaders(await accessToken(), opts.orgSlug ?? null);
  const initHeaders = init.headers as Record<string, string> | undefined;
  const response = await fetchFn(apiUrl(path), {
    ...init,
    headers: { ...baseHeaders, ...initHeaders },
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  if (!response.ok) throw await apiErrorFromResponse(response);
  return response;
}

export async function listExternalConnectors(
  opts: ExternalConnectorRequestOptions,
): Promise<ExternalConnectorsListResponse> {
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/external-connectors`,
    opts,
  );
  return (await response.json()) as ExternalConnectorsListResponse;
}

export async function startExternalConnectorOAuth(
  opts: ExternalConnectorRequestOptions & { connectorId: string; redirectUri?: string | undefined },
): Promise<{ connectorId: string; authorizationUrl: string }> {
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/external-connectors/${encodeURIComponent(opts.connectorId)}/connect`,
    opts,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts.redirectUri ? { redirectUri: opts.redirectUri } : {}),
    },
  );
  return (await response.json()) as { connectorId: string; authorizationUrl: string };
}

export async function disconnectExternalConnector(
  opts: ExternalConnectorRequestOptions & { connectorId: string },
): Promise<{ connectorId: string; disconnected: boolean }> {
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/external-connectors/${encodeURIComponent(opts.connectorId)}`,
    opts,
    { method: 'DELETE' },
  );
  return (await response.json()) as { connectorId: string; disconnected: boolean };
}
