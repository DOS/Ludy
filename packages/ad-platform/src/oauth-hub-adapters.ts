// SPDX-License-Identifier: AGPL-3.0-only
// Frozen adapter wrappers that resolve external OAuth hub pointer secrets on demand into
// transient in-memory provider secrets without modifying underlying narrowed views (ADR-0025, #8077).
// Direct OAuth secrets (non-hub) pass through untouched. No network calls live here; all hub
// HTTP requests remain strictly inside oauth-hub.ts.
import { AdPlatformError, type AdPlatform } from './index.ts';
import type { AdActivator } from './activators.ts';
import type { LaunchWriter } from './launch-writers.ts';
import type { AdManager } from './managers.ts';
import {
  oauthHubSlugOf,
  parseOAuthHubRef,
  type OAuthHubClient,
  type OAuthHubProviderId,
  type OAuthHubReadProviderId,
  type OAuthHubWriteProviderId,
} from './oauth-hub.ts';
import { PAUSE_LEVELS, type AdPauser, type PauseLaunchInput, type PauseLevel, type PauseListing, type PauseResult } from './pausers.ts';
import type { AdRevoker } from './revokers.ts';
import { STATE_READ_MAX, type AdStateReader, type StateFailure, type StateReadResult, type StateTarget } from './state-readers.ts';

const SAFE_ERROR_CODE = /^[A-Za-z0-9_.]{1,64}$/;

export type OAuthHubAccountWriteProviderId = 'googlewrite_ads' | 'tiktokwrite_ads';

export interface OAuthHubAdapterOption {
  client: OAuthHubClient;
  providers: readonly OAuthHubProviderId[];
  graphVersion?: string;
  googleDeveloperToken?: string;
}

interface ResolvedSecret {
  readonly isHub: boolean;
  readonly secret: string;
}

function metadataString(metadata: Readonly<Record<string, unknown>>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = metadata[key];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return undefined;
}

// Resolves a hub pointer into an access-token-only transient secret (never copies any field from the parsed ref).
async function resolveAccessTokenSecret(
  provider: OAuthHubProviderId,
  secret: string,
  client: OAuthHubClient,
  signal?: AbortSignal,
): Promise<ResolvedSecret> {
  const ref = parseOAuthHubRef(secret);
  if (ref === null) return { isHub: false, secret };
  if (ref.hubSlug !== oauthHubSlugOf(provider)) {
    throw new AdPlatformError('permission', 'PROVIDER_MISMATCH');
  }
  const cred = await client.resolveCredential(ref.hubSlug, ref.hubConnectionId, signal);
  return { isHub: true, secret: JSON.stringify({ accessToken: cred.access_token }) };
}

// Resolves a hub pointer into an account-scoped transient secret for Google Ads and TikTok Ads write adapters.
async function resolveAccountWriteSecret(
  provider: OAuthHubAccountWriteProviderId,
  secret: string,
  client: OAuthHubClient,
  signal?: AbortSignal,
): Promise<ResolvedSecret> {
  const ref = parseOAuthHubRef(secret);
  if (ref === null) return { isHub: false, secret };
  if (ref.hubSlug !== oauthHubSlugOf(provider)) {
    throw new AdPlatformError('permission', 'PROVIDER_MISMATCH');
  }
  const cred = await client.resolveCredential(ref.hubSlug, ref.hubConnectionId, signal);
  if (provider === 'googlewrite_ads') {
    const developerToken = metadataString(cred.metadata, 'developerToken', 'developer_token');
    return {
      isHub: true,
      secret: JSON.stringify({
        accessToken: cred.access_token,
        customerId: ref.externalAccountId,
        ...(developerToken ? { developerToken } : {}),
      }),
    };
  }
  return {
    isHub: true,
    secret: JSON.stringify({ accessToken: cred.access_token, advertiserId: ref.externalAccountId }),
  };
}

function errorSummary(error: unknown): { kind: AdPlatformError['kind']; code: string | null; retryAt: Date | null } {
  if (error instanceof AdPlatformError) {
    const code = error.code && SAFE_ERROR_CODE.test(error.code) ? error.code : null;
    return { kind: error.kind, code, retryAt: error.retryAt ?? null };
  }
  return { kind: 'unknown', code: 'HUB_ERROR', retryAt: null };
}

function failedPauseResult(input: PauseLaunchInput, error: unknown): PauseResult {
  const why = errorSummary(error);
  const listing: PauseListing = { ok: false, kind: why.kind, code: why.code };
  const notTried: Array<{ level: PauseLevel; id: string }> = [];
  for (const level of PAUSE_LEVELS) {
    for (const known of input.known) {
      if (known.level === level) notTried.push({ level, id: known.id });
    }
  }
  return {
    listed: { campaign: listing, ad_set: listing, ad: listing },
    found: [],
    paused: [],
    failed: [],
    notTried,
    tokenRefused: why.kind === 'token_expired',
    retryAt: why.retryAt,
  };
}

function failedStateReadResult(objects: readonly StateTarget[], error: unknown): StateReadResult {
  const why = errorSummary(error);
  const failed: StateFailure[] = [];
  const seen = new Set<string>();
  for (const obj of objects.slice(0, STATE_READ_MAX)) {
    const key = `${obj.level}:${obj.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    failed.push({ id: obj.id, level: obj.level, kind: why.kind, code: why.code });
  }
  return {
    states: [],
    failed,
    tokenRefused: why.kind === 'token_expired',
    retryAt: why.retryAt,
  };
}

export function withOAuthHubPlatform(
  platform: AdPlatform,
  client: OAuthHubClient,
  provider: OAuthHubReadProviderId,
  hubPlatform?: AdPlatform,
): AdPlatform {
  const hubTarget = hubPlatform ?? platform;
  const hosts = Object.freeze([...new Set([...platform.hosts, ...hubTarget.hosts, client.host])]);
  const hasInvoices = typeof platform.listInvoices === 'function' || typeof hubTarget.listInvoices === 'function';
  const wrapped: AdPlatform = {
    id: platform.id,
    hosts,
    capabilities: platform.capabilities,
    accounts: async (secret, externalAccountId) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : platform).accounts(resolved.secret, externalAccountId);
    },
    readDaily: async (secret, externalAccountId, range) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : platform).readDaily(resolved.secret, externalAccountId, range);
    },
    ...(hasInvoices
      ? {
          listInvoices: async (secret: string, externalAccountId: string, range: { fromMonth: string; toMonth: string }) => {
            const resolved = await resolveAccessTokenSecret(provider, secret, client);
            const target = resolved.isHub ? hubTarget : platform;
            if (!target.listInvoices) return [];
            return target.listInvoices(resolved.secret, externalAccountId, range);
          },
        }
      : {}),
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubLaunchWriter(
  writer: LaunchWriter,
  client: OAuthHubClient,
  provider: OAuthHubWriteProviderId,
  hubWriter?: LaunchWriter,
): LaunchWriter {
  const hubTarget = hubWriter ?? writer;
  const wrapped: LaunchWriter = {
    capabilities: writer.capabilities,
    verify: async (secret, account) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).verify(resolved.secret, account);
    },
    resolveTargeting: async (secret, query) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).resolveTargeting(resolved.secret, query);
    },
    createCampaign: async (secret, account, input) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).createCampaign(resolved.secret, account, input);
    },
    createAdSet: async (secret, account, input) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).createAdSet(resolved.secret, account, input);
    },
    createCreative: async (secret, account, input) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).createCreative(resolved.secret, account, input);
    },
    createAd: async (secret, account, input) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).createAd(resolved.secret, account, input);
    },
    findByTag: async (secret, account, level, tag) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).findByTag(resolved.secret, account, level, tag);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubAccountLaunchWriter(
  writer: LaunchWriter,
  client: OAuthHubClient,
  provider: OAuthHubAccountWriteProviderId,
  hubWriter?: LaunchWriter,
): LaunchWriter {
  const hubTarget = hubWriter ?? writer;
  const wrapped: LaunchWriter = {
    capabilities: writer.capabilities,
    verify: async (secret, account) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).verify(resolved.secret, account);
    },
    resolveTargeting: async (secret, query) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).resolveTargeting(resolved.secret, query);
    },
    createCampaign: async (secret, account, input) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).createCampaign(resolved.secret, account, input);
    },
    createAdSet: async (secret, account, input) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).createAdSet(resolved.secret, account, input);
    },
    createCreative: async (secret, account, input) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).createCreative(resolved.secret, account, input);
    },
    createAd: async (secret, account, input) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).createAd(resolved.secret, account, input);
    },
    findByTag: async (secret, account, level, tag) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : writer).findByTag(resolved.secret, account, level, tag);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubPauser(
  pauser: AdPauser,
  client: OAuthHubClient,
  provider: OAuthHubWriteProviderId,
  hubPauser?: AdPauser,
): AdPauser {
  const hubTarget = hubPauser ?? pauser;
  const wrapped: AdPauser = {
    pauseLaunch: async (secret, account, input) => {
      let resolved: ResolvedSecret;
      try {
        resolved = await resolveAccessTokenSecret(provider, secret, client);
      } catch (error) {
        return failedPauseResult(input, error);
      }
      return (resolved.isHub ? hubTarget : pauser).pauseLaunch(resolved.secret, account, input);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubAccountPauser(
  pauser: AdPauser,
  client: OAuthHubClient,
  provider: OAuthHubAccountWriteProviderId,
  hubPauser?: AdPauser,
): AdPauser {
  const hubTarget = hubPauser ?? pauser;
  const wrapped: AdPauser = {
    pauseLaunch: async (secret, account, input) => {
      let resolved: ResolvedSecret;
      try {
        resolved = await resolveAccountWriteSecret(provider, secret, client);
      } catch (error) {
        return failedPauseResult(input, error);
      }
      return (resolved.isHub ? hubTarget : pauser).pauseLaunch(resolved.secret, account, input);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubActivator(
  activator: AdActivator,
  client: OAuthHubClient,
  provider: OAuthHubWriteProviderId,
  hubActivator?: AdActivator,
): AdActivator {
  const hubTarget = hubActivator ?? activator;
  const wrapped: AdActivator = {
    activate: async (secret, object) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : activator).activate(resolved.secret, object);
    },
    readStatus: async (secret, object) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : activator).readStatus(resolved.secret, object);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubAccountActivator(
  activator: AdActivator,
  client: OAuthHubClient,
  provider: OAuthHubAccountWriteProviderId,
  hubActivator?: AdActivator,
): AdActivator {
  const hubTarget = hubActivator ?? activator;
  const wrapped: AdActivator = {
    activate: async (secret, object) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : activator).activate(resolved.secret, object);
    },
    readStatus: async (secret, object) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : activator).readStatus(resolved.secret, object);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubStateReader(
  reader: AdStateReader,
  client: OAuthHubClient,
  provider: OAuthHubWriteProviderId,
  hubReader?: AdStateReader,
): AdStateReader {
  const hubTarget = hubReader ?? reader;
  const wrapped: AdStateReader = {
    readStates: async (secret, objects, signal) => {
      if (signal?.aborted) return failedStateReadResult(objects, new AdPlatformError('transient', 'TIMEOUT'));
      let resolved: ResolvedSecret;
      try {
        resolved = await resolveAccessTokenSecret(provider, secret, client, signal);
      } catch (error) {
        return failedStateReadResult(objects, error);
      }
      return (resolved.isHub ? hubTarget : reader).readStates(resolved.secret, objects, signal);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubAccountStateReader(
  reader: AdStateReader,
  client: OAuthHubClient,
  provider: OAuthHubAccountWriteProviderId,
  hubReader?: AdStateReader,
): AdStateReader {
  const hubTarget = hubReader ?? reader;
  const wrapped: AdStateReader = {
    readStates: async (secret, objects, signal) => {
      if (signal?.aborted) return failedStateReadResult(objects, new AdPlatformError('transient', 'TIMEOUT'));
      let resolved: ResolvedSecret;
      try {
        resolved = await resolveAccountWriteSecret(provider, secret, client, signal);
      } catch (error) {
        return failedStateReadResult(objects, error);
      }
      return (resolved.isHub ? hubTarget : reader).readStates(resolved.secret, objects, signal);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubManager(
  manager: AdManager,
  client: OAuthHubClient,
  provider: OAuthHubWriteProviderId,
  hubManager?: AdManager,
): AdManager {
  const hubTarget = hubManager ?? manager;
  const wrapped: AdManager = {
    changeStatus: async (secret, object, status) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : manager).changeStatus(resolved.secret, object, status);
    },
    setBudget: async (secret, object, account, dailyBudget) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : manager).setBudget(resolved.secret, object, account, dailyBudget);
    },
    setEndTime: async (secret, object, endTime) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : manager).setEndTime(resolved.secret, object, endTime);
    },
    read: async (secret, object, account) => {
      const resolved = await resolveAccessTokenSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : manager).read(resolved.secret, object, account);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubAccountManager(
  manager: AdManager,
  client: OAuthHubClient,
  provider: OAuthHubAccountWriteProviderId,
  hubManager?: AdManager,
): AdManager {
  const hubTarget = hubManager ?? manager;
  const wrapped: AdManager = {
    changeStatus: async (secret, object, status) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : manager).changeStatus(resolved.secret, object, status);
    },
    setBudget: async (secret, object, account, dailyBudget) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : manager).setBudget(resolved.secret, object, account, dailyBudget);
    },
    setEndTime: async (secret, object, endTime) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : manager).setEndTime(resolved.secret, object, endTime);
    },
    read: async (secret, object, account) => {
      const resolved = await resolveAccountWriteSecret(provider, secret, client);
      return (resolved.isHub ? hubTarget : manager).read(resolved.secret, object, account);
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubRevoker(
  directRevoker: AdRevoker | null,
  client: OAuthHubClient,
  provider: OAuthHubProviderId,
  hubPauser?: AdPauser,
): AdRevoker {
  const wrapped: AdRevoker = {
    revokeToken: async (secret) => {
      const ref = parseOAuthHubRef(secret);
      if (ref !== null) {
        if (ref.hubSlug !== oauthHubSlugOf(provider)) {
          throw new AdPlatformError('permission', 'PROVIDER_MISMATCH');
        }
        const res = await client.revokeConnection(ref.hubSlug, ref.hubConnectionId);
        return { how: res.how === 'gone' ? 'already_invalid' : 'revoked' };
      }
      if (directRevoker) return directRevoker.revokeToken(secret);
      throw new AdPlatformError('transient', 'NOT_REVOKED');
    },
    pauseLaunch: async (secret, account, input) => {
      let resolved: ResolvedSecret;
      try {
        resolved = await resolveAccessTokenSecret(provider, secret, client);
      } catch (error) {
        return failedPauseResult(input, error);
      }
      if (resolved.isHub) {
        const target = hubPauser ?? directRevoker;
        if (!target) return failedPauseResult(input, new AdPlatformError('unknown', 'NO_PAUSER'));
        return target.pauseLaunch(resolved.secret, account, input);
      }
      if (directRevoker) return directRevoker.pauseLaunch(secret, account, input);
      return failedPauseResult(input, new AdPlatformError('unknown', 'NO_PAUSER'));
    },
  };
  return Object.freeze(wrapped);
}

export function withOAuthHubAccountRevoker(
  directRevoker: AdRevoker | null,
  client: OAuthHubClient,
  provider: OAuthHubAccountWriteProviderId,
  hubPauser?: AdPauser,
): AdRevoker {
  const wrapped: AdRevoker = {
    revokeToken: async (secret) => {
      const ref = parseOAuthHubRef(secret);
      if (ref !== null) {
        if (ref.hubSlug !== oauthHubSlugOf(provider)) {
          throw new AdPlatformError('permission', 'PROVIDER_MISMATCH');
        }
        const res = await client.revokeConnection(ref.hubSlug, ref.hubConnectionId);
        return { how: res.how === 'gone' ? 'already_invalid' : 'revoked' };
      }
      if (directRevoker) return directRevoker.revokeToken(secret);
      throw new AdPlatformError('transient', 'NOT_REVOKED');
    },
    pauseLaunch: async (secret, account, input) => {
      let resolved: ResolvedSecret;
      try {
        resolved = await resolveAccountWriteSecret(provider, secret, client);
      } catch (error) {
        return failedPauseResult(input, error);
      }
      if (resolved.isHub) {
        const target = hubPauser ?? directRevoker;
        if (!target) return failedPauseResult(input, new AdPlatformError('unknown', 'NO_PAUSER'));
        return target.pauseLaunch(resolved.secret, account, input);
      }
      if (directRevoker) return directRevoker.pauseLaunch(secret, account, input);
      return failedPauseResult(input, new AdPlatformError('unknown', 'NO_PAUSER'));
    },
  };
  return Object.freeze(wrapped);
}
