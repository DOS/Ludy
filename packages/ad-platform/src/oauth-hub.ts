// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral external OAuth hub client and Ads-scoped pointer codec (ADR-0025, #8077, #9255).
// Wraps @ludy/channel's shared hub client/codec so Ads packages keep their typed Ads provider
// allowlist and throw typed AdPlatformError values.
import {
  DEFAULT_OAUTH_HUB_APP_HEADER,
  DEFAULT_OAUTH_HUB_APP_ID,
  OAUTH_HUB_ADS_PROVIDERS,
  OAUTH_HUB_ADS_PROVIDER_SLUGS,
  OAUTH_HUB_ADS_READ_PROVIDERS,
  OAUTH_HUB_ADS_WRITE_PROVIDERS,
  OAUTH_HUB_APP_HEADER_PATTERN,
  OAUTH_HUB_APP_ID_PATTERN,
  OAUTH_HUB_UUID_PATTERN,
  OAuthHubClient as BaseOAuthHubClient,
  OAuthHubError,
  isOAuthHubAdsProvider,
  isOAuthHubWriteProvider,
  isValidOAuthHubAppHeader,
  normalizeOAuthHubBaseUrl,
  oauthHubSlugOf as baseOAuthHubSlugOf,
  parseOAuthHubRef as baseParseOAuthHubRef,
  serializeOAuthHubRef as baseSerializeOAuthHubRef,
  type OAuthHubAdsProviderId,
  type OAuthHubAdsSlug,
  type OAuthHubClientOptions,
  type OAuthHubCredential,
  type OAuthHubReadProviderId,
  type OAuthHubRef as BaseOAuthHubRef,
  type OAuthHubWriteProviderId,
} from '@ludy/channel';
import { AdPlatformError } from './index.ts';

export const OAUTH_HUB_READ_PROVIDERS = OAUTH_HUB_ADS_READ_PROVIDERS;
export const OAUTH_HUB_WRITE_PROVIDERS = OAUTH_HUB_ADS_WRITE_PROVIDERS;
export const OAUTH_HUB_PROVIDERS = OAUTH_HUB_ADS_PROVIDERS;
export const OAUTH_HUB_PROVIDER_SLUGS = OAUTH_HUB_ADS_PROVIDER_SLUGS;

export {
  DEFAULT_OAUTH_HUB_APP_HEADER,
  DEFAULT_OAUTH_HUB_APP_ID,
  OAUTH_HUB_APP_HEADER_PATTERN,
  OAUTH_HUB_APP_ID_PATTERN,
  OAUTH_HUB_UUID_PATTERN,
  isOAuthHubWriteProvider,
  isValidOAuthHubAppHeader,
  normalizeOAuthHubBaseUrl,
  type OAuthHubClientOptions,
  type OAuthHubCredential,
  type OAuthHubReadProviderId,
  type OAuthHubWriteProviderId,
};

export type OAuthHubProviderId = OAuthHubAdsProviderId;
export type OAuthHubSlug = OAuthHubAdsSlug;
export type OAuthHubRef = BaseOAuthHubRef<OAuthHubSlug>;

const ADS_HUB_SLUGS: ReadonlySet<string> = new Set(Object.values(OAUTH_HUB_PROVIDER_SLUGS));

export const isOAuthHubProvider = isOAuthHubAdsProvider;

export function isOAuthHubSlug(value: string): value is OAuthHubSlug {
  return ADS_HUB_SLUGS.has(value);
}

export function oauthHubSlugOf(provider: OAuthHubProviderId): OAuthHubSlug {
  return baseOAuthHubSlugOf(provider);
}

function asAdPlatformError(error: unknown): never {
  if (error instanceof AdPlatformError) throw error;
  if (error instanceof OAuthHubError) {
    throw new AdPlatformError(error.kind, error.code, error.retryAt);
  }
  throw error;
}

// Returns null for non-hub secrets (100% passthrough for direct OAuth credentials).
// Throws AdPlatformError('unknown', 'BAD_SECRET') only when kind === 'oauth_hub_ref' is malformed or non-Ads.
export function parseOAuthHubRef(secret: string): OAuthHubRef | null {
  let ref: BaseOAuthHubRef | null;
  try {
    ref = baseParseOAuthHubRef(secret);
  } catch (error) {
    asAdPlatformError(error);
  }
  if (ref === null) return null;
  if (!isOAuthHubSlug(ref.hubSlug)) {
    throw new AdPlatformError('unknown', 'BAD_SECRET');
  }
  return ref as OAuthHubRef;
}

export function serializeOAuthHubRef(ref: OAuthHubRef): string {
  if (!isOAuthHubSlug(ref.hubSlug)) {
    throw new AdPlatformError('unknown', 'BAD_SECRET');
  }
  try {
    return baseSerializeOAuthHubRef(ref);
  } catch (error) {
    asAdPlatformError(error);
  }
}

export class OAuthHubClient extends BaseOAuthHubClient {
  constructor(options: OAuthHubClientOptions) {
    super(options);
  }

  override async resolveCredential(hubSlug: OAuthHubSlug, connectionId: string, signal?: AbortSignal): Promise<OAuthHubCredential> {
    if (!isOAuthHubSlug(hubSlug)) throw new AdPlatformError('bad_request', 'BAD_PROVIDER');
    try {
      return await super.resolveCredential(hubSlug, connectionId, signal);
    } catch (error) {
      asAdPlatformError(error);
    }
  }

  override async revokeConnection(hubSlug: OAuthHubSlug, connectionId: string): Promise<{ how: 'revoked' | 'gone' }> {
    if (!isOAuthHubSlug(hubSlug)) throw new AdPlatformError('bad_request', 'BAD_PROVIDER');
    try {
      return await super.revokeConnection(hubSlug, connectionId);
    } catch (error) {
      asAdPlatformError(error);
    }
  }
}
