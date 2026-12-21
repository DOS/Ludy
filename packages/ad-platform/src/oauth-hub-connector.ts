// SPDX-License-Identifier: AGPL-3.0-only
// External OAuth hub connector and token refresher (ADR-0025, ADR-0043, #8077).
// Delegates OAuth authorization and token lifecycle to a configured external OAuth hub while
// enforcing Ludy's read/write scope separation and storing only sealed OAuthHubRef pointers
// (zero raw provider access or refresh tokens in Ludy's database).
import type { AuthorizeInput, ConnectedAccount, ConnectedAccountBillingWarning, ExchangeInput, OAuthConnector } from '@ludy/channel';
import { CONNECTED_ACCOUNT_BILLING_WARNINGS, ConnectorError } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import { LINKEDIN_ADS_FORBIDDEN_SCOPES } from './linkedin-ads.ts';
import { META_FORBIDDEN_SCOPES, inspectMetaAdAccountBilling } from './meta.ts';
import { META_WRITE_SCOPES } from './meta-write-connector.ts';
import {
  OAUTH_HUB_UUID_PATTERN,
  isOAuthHubProvider,
  isOAuthHubWriteProvider,
  oauthHubSlugOf,
  serializeOAuthHubRef,
  type OAuthHubClient,
  type OAuthHubCredential,
  type OAuthHubProviderId,
  type OAuthHubSlug,
} from './oauth-hub.ts';

const GOOGLE_ADS_SCOPE = 'https://www.googleapis.com/auth/adwords';
const META_FORBIDDEN_SCOPES_LOWER: ReadonlySet<string> = new Set(META_FORBIDDEN_SCOPES.map((s) => s.toLowerCase()));
const LINKEDIN_FORBIDDEN_SCOPES_LOWER: ReadonlySet<string> = new Set(LINKEDIN_ADS_FORBIDDEN_SCOPES.map((s) => s.toLowerCase()));
const TIKTOK_READ_ONLY_SCOPES: ReadonlySet<string> = new Set(['reporting', 'report.read', 'advertiser.read', 'ad.read', 'campaign.read']);
const TIKTOK_WRITE_SCOPE_PATTERN = /^(?:campaign\.management|ad\.manage|campaign\.manage|adgroup\.manage|ad_account\.manage|[a-z0-9_.-]+\.(?:manage|management|write))$/i;
const X_FORBIDDEN_READ_SCOPES: ReadonlySet<string> = new Set(['ads.write', 'tweet.write']);
const MAX_ACCOUNTS = 200;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return undefined;
}

function mapHubErrorToConnectorError(error: unknown): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof AdPlatformError) {
    if (error.kind === 'token_expired' || error.kind === 'bad_request') {
      return new ConnectorError('invalid_grant', 'OAuth hub rejected the connection', error.code);
    }
    if (error.kind === 'permission') {
      return new ConnectorError('denied', 'OAuth hub refused the required permission', error.code);
    }
    return new ConnectorError('provider', 'OAuth hub could not be reached', error.code ?? error.kind);
  }
  return new ConnectorError('provider', 'OAuth hub could not be reached');
}

function enforceScopes(provider: OAuthHubProviderId, scopes: readonly string[], spendScopesAllowed: boolean): void {
  const lowerScopes = new Set(scopes.map((s) => s.toLowerCase()));
  if (isOAuthHubWriteProvider(provider)) {
    if (provider === 'metawrite_ads') {
      if (!META_WRITE_SCOPES.every((required) => lowerScopes.has(required.toLowerCase()))) {
        throw new ConnectorError('denied', 'OAuth hub grant lacks required Meta Ads write permissions', 'MISSING_PERMISSION');
      }
      return;
    }
    if (provider === 'googlewrite_ads') {
      if (!lowerScopes.has(GOOGLE_ADS_SCOPE.toLowerCase())) {
        throw new ConnectorError('denied', 'OAuth hub grant lacks Google Ads write permission', 'MISSING_PERMISSION');
      }
      return;
    }
    if (provider === 'tiktokwrite_ads') {
      const hasWriteScope = scopes.some((s) => TIKTOK_WRITE_SCOPE_PATTERN.test(s));
      if (!hasWriteScope) {
        throw new ConnectorError('denied', 'OAuth hub grant lacks TikTok Ads write permission', 'MISSING_PERMISSION');
      }
      return;
    }
    if (provider === 'xwrite_ads') {
      if (!lowerScopes.has('ads.write')) {
        throw new ConnectorError('denied', 'OAuth hub grant lacks X Ads write permission', 'MISSING_PERMISSION');
      }
      return;
    }
  }

  // Read-only providers: refuse spend/write scopes when the org switch for running ads is off.
  if (spendScopesAllowed) return;

  if (provider === 'meta_ads') {
    const forbidden = scopes.filter((s) => META_FORBIDDEN_SCOPES_LOWER.has(s.toLowerCase()));
    if (forbidden.length > 0) {
      throw new ConnectorError('denied', `OAuth hub grant holds forbidden spend scopes: ${forbidden.join(', ')}`, 'WRITE_PERMISSION_GRANTED');
    }
    return;
  }
  if (provider === 'linkedin_ads') {
    const forbidden = scopes.filter((s) => LINKEDIN_FORBIDDEN_SCOPES_LOWER.has(s.toLowerCase()));
    if (forbidden.length > 0) {
      throw new ConnectorError('denied', `OAuth hub grant holds forbidden write scopes: ${forbidden.join(', ')}`, 'WRITE_PERMISSION_GRANTED');
    }
    return;
  }
  if (provider === 'tiktok_ads') {
    const forbidden = scopes.filter((s) => !TIKTOK_READ_ONLY_SCOPES.has(s.toLowerCase()));
    if (forbidden.length > 0) {
      throw new ConnectorError('denied', 'OAuth hub grant holds non-read-only TikTok scopes', 'WRITE_PERMISSION_GRANTED');
    }
    return;
  }
  if (provider === 'x_ads') {
    const forbidden = scopes.filter((s) => X_FORBIDDEN_READ_SCOPES.has(s.toLowerCase()));
    if (forbidden.length > 0) {
      throw new ConnectorError('denied', 'OAuth hub grant holds write scopes for a read-only X Ads connection', 'WRITE_PERMISSION_GRANTED');
    }
  }
}

interface ExtractedAccount {
  externalAccountId: string;
  displayName: string;
  grantedByHash?: string;
  metadata?: Readonly<Record<string, string>>;
  hasPaymentMethod?: boolean;
  billingWarning?: ConnectedAccountBillingWarning;
}

function isBillingWarning(value: unknown): value is ConnectedAccountBillingWarning {
  return typeof value === 'string' && (CONNECTED_ACCOUNT_BILLING_WARNINGS as readonly string[]).includes(value);
}

function extractMetaBilling(
  provider: OAuthHubProviderId,
  source: Record<string, unknown>,
): { hasPaymentMethod?: boolean; billingWarning?: ConnectedAccountBillingWarning } {
  if (provider !== 'meta_ads' && provider !== 'metawrite_ads') return {};
  const explicit =
    typeof source.hasPaymentMethod === 'boolean'
      ? source.hasPaymentMethod
      : typeof source.has_payment_method === 'boolean'
        ? source.has_payment_method
        : undefined;
  const rawWarning = source.billingWarning ?? source.billing_warning;
  const explicitWarning = isBillingWarning(rawWarning) ? rawWarning : undefined;
  if (explicit !== undefined) {
    const billingWarning = explicitWarning ?? (!explicit ? 'missing_payment_method' : undefined);
    return {
      hasPaymentMethod: explicit,
      ...(billingWarning ? { billingWarning } : {}),
    };
  }
  const hasRawMetaBillingKeys =
    'funding_source' in source ||
    'funding_source_details' in source ||
    'account_status' in source ||
    'disable_reason' in source;
  if (!hasRawMetaBillingKeys) return {};
  const inspected = inspectMetaAdAccountBilling({
    funding_source: source.funding_source,
    funding_source_details: source.funding_source_details,
    account_status: source.account_status,
    disable_reason: source.disable_reason,
  });
  return {
    hasPaymentMethod: inspected.hasPaymentMethod,
    ...(inspected.billingWarning ? { billingWarning: inspected.billingWarning } : {}),
  };
}

function buildRefMetadata(source: Record<string, unknown>, fallback: Record<string, unknown>): Readonly<Record<string, string>> | undefined {
  const out: Record<string, string> = {};
  const currency = firstNonEmptyString(source.currency, fallback.currency);
  const timezone = firstNonEmptyString(source.timezone, source.timeZone, source.time_zone, fallback.timezone, fallback.timeZone, fallback.time_zone);
  if (currency) out.currency = currency.slice(0, 16);
  if (timezone) out.timezone = timezone.slice(0, 64);
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractAccounts(provider: OAuthHubProviderId, cred: OAuthHubCredential): ExtractedAccount[] {
  const rootMeta = cred.metadata;
  const rootGrantedByHash = firstNonEmptyString(rootMeta.grantedByHash, rootMeta.granted_by_hash);
  const rawAccounts = Array.isArray(rootMeta.accounts) ? rootMeta.accounts : null;
  const out: ExtractedAccount[] = [];
  const seen = new Set<string>();

  if (rawAccounts && rawAccounts.length > 0) {
    for (const item of rawAccounts) {
      if (!isRecord(item)) continue;
      const id = firstNonEmptyString(item.externalAccountId, item.external_account_id, item.id);
      if (!id || id.length > 200 || seen.has(id)) continue;
      seen.add(id);
      const name = firstNonEmptyString(item.displayName, item.display_name, item.name) ?? `${provider} ${id}`;
      const grantedByHash = firstNonEmptyString(item.grantedByHash, item.granted_by_hash, rootGrantedByHash);
      const refMeta = buildRefMetadata(item, rootMeta);
      const billing = extractMetaBilling(provider, item);
      out.push({
        externalAccountId: id,
        displayName: name.slice(0, 200),
        ...(grantedByHash ? { grantedByHash: grantedByHash.slice(0, 128) } : {}),
        ...(refMeta ? { metadata: refMeta } : {}),
        ...(billing.hasPaymentMethod !== undefined ? { hasPaymentMethod: billing.hasPaymentMethod } : {}),
        ...(billing.billingWarning ? { billingWarning: billing.billingWarning } : {}),
      });
      if (out.length >= MAX_ACCOUNTS) break;
    }
    return out;
  }

  const singleId = firstNonEmptyString(cred.external_account_id, rootMeta.externalAccountId, rootMeta.external_account_id);
  if (!singleId || singleId.length > 200) return [];
  const name = firstNonEmptyString(rootMeta.displayName, rootMeta.display_name, rootMeta.name) ?? `${provider} ${singleId}`;
  const refMeta = buildRefMetadata(rootMeta, rootMeta);
  const billing = extractMetaBilling(provider, rootMeta);
  return [
    {
      externalAccountId: singleId,
      displayName: name.slice(0, 200),
      ...(rootGrantedByHash ? { grantedByHash: rootGrantedByHash.slice(0, 128) } : {}),
      ...(refMeta ? { metadata: refMeta } : {}),
      ...(billing.hasPaymentMethod !== undefined ? { hasPaymentMethod: billing.hasPaymentMethod } : {}),
      ...(billing.billingWarning ? { billingWarning: billing.billingWarning } : {}),
    },
  ];
}

export class OAuthHubConnector implements OAuthConnector {
  readonly provider: OAuthHubProviderId;
  readonly pkce = false;
  private readonly hubSlug: OAuthHubSlug;
  private readonly client: OAuthHubClient;

  constructor(provider: OAuthHubProviderId, client: OAuthHubClient) {
    if (!isOAuthHubProvider(provider)) throw new Error(`unsupported OAuth hub provider: ${String(provider)}`);
    this.provider = provider;
    this.hubSlug = oauthHubSlugOf(provider);
    this.client = client;
  }

  authorizeUrl(input: AuthorizeInput): string {
    const url = new URL(`${this.client.baseUrl}/oauth/${this.hubSlug}/connect`);
    if (url.origin !== this.client.pinnedOrigin) throw new Error('OAuth hub authorize URL escaped pinned origin');
    url.searchParams.set('app_id', this.client.appId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('state', input.state);
    return url.toString();
  }

  async exchange(input: ExchangeInput): Promise<ConnectedAccount[]> {
    if (!OAUTH_HUB_UUID_PATTERN.test(input.code)) {
      throw new ConnectorError('invalid_grant', 'OAuth hub returned an invalid connection id', 'BAD_CODE');
    }
    let cred: OAuthHubCredential;
    try {
      cred = await this.client.resolveCredential(this.hubSlug, input.code);
    } catch (error) {
      throw mapHubErrorToConnectorError(error);
    }

    enforceScopes(this.provider, cred.scopes, input.spendScopesAllowed === true);

    const accounts = extractAccounts(this.provider, cred);
    const expiresAt = cred.expires_at ? new Date(cred.expires_at) : null;
    const validExpiresAt = expiresAt && Number.isFinite(expiresAt.getTime()) ? expiresAt : null;

    return accounts.map((account) => ({
      provider: this.provider,
      externalAccountId: account.externalAccountId,
      displayName: account.displayName,
      scopes: [...cred.scopes],
      expiresAt: validExpiresAt,
      secret: serializeOAuthHubRef({
        kind: 'oauth_hub_ref',
        version: 1,
        hubSlug: this.hubSlug,
        hubConnectionId: cred.connectionId,
        externalAccountId: account.externalAccountId,
        ...(account.metadata ? { metadata: account.metadata } : {}),
      }),
      ...(account.grantedByHash ? { grantedByHash: account.grantedByHash } : {}),
      ...(account.hasPaymentMethod !== undefined ? { hasPaymentMethod: account.hasPaymentMethod } : {}),
      ...(account.billingWarning ? { billingWarning: account.billingWarning } : {}),
    }));
  }
}

export { OAuthHubRefresher, type OAuthHubRefresherOptions, type TokenRefresher } from '@ludy/channel';
