// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Ads write connection (ADR-0043 amendment #8074, issue #8084, slice W6b): a second channel connection beside the
// read-only `tiktok_ads` connection, with its own provider id (`tiktokwrite_ads`), its own TikTok for Business app
// credentials (CHANNEL_TIKTOK_ADS_WRITE_APP_ID / CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET), and its own sealed token.
//
// This file only handles TikTok Business Portal OAuth (`auth_code` -> `oauth2/access_token/`) and lists authorized
// advertiser accounts via read-only GET `advertiser/info/`. It lives apart from `tiktok.ts` so `tiktok.ts` stays 100%
// read-only, and `tiktokwrite_ads` is never registered in `AD_PLATFORM_PROVIDERS` or `adPlatforms()`.
import { createHmac } from 'node:crypto';
import type { AuthorizeInput, ConnectedAccount, ExchangeInput, Fetch, OAuthConnector } from '@ludy/channel';
import { ConnectorError } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import {
  TIKTOK_ADS_API_VERSION,
  TIKTOK_ADVERTISER_ID,
  normalizeTikTokTimeZone,
  tiktokHostsOnly,
  type TikTokAdsAppConfig,
} from './tiktok.ts';

export const TIKTOK_WRITE_PROVIDER = 'tiktokwrite_ads' as const;
export const TIKTOK_WRITE_SCOPES = ['reporting', 'campaign.management'] as const;

const APP_ID = /^[0-9A-Za-z_-]{4,64}$/;
const API_VERSION = /^v\d{1,3}(\.\d{1,2})?$/;
const MAX_ACCOUNTS = 200;
const ADVERTISER_INFO_BATCH = 100;
const ADVERTISER_FIELDS = JSON.stringify(['advertiser_id', 'name', 'currency', 'timezone', 'display_timezone', 'status']);

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isRecord(value) ? value : {});

export interface TikTokWriteSecret {
  accessToken: string;
  advertiserId: string;
}

export interface TikTokWriteConnectorOptions {
  fetch?: Fetch;
  version?: string;
}

class TikTokWriteHttpError extends Error {
  readonly status: number;
  readonly apiCode: number | undefined;

  constructor(status: number, apiCode: number | undefined) {
    super(`TikTok answered ${status}`);
    this.name = 'TikTokWriteHttpError';
    this.status = status;
    this.apiCode = apiCode;
  }
}

async function readTikTokJson(response: Response): Promise<Json> {
  const json = (await response.json().catch(() => null)) as unknown;
  const body = isRecord(json) ? json : null;
  const apiCode = typeof body?.code === 'number' && Number.isSafeInteger(body.code) ? body.code : undefined;
  if (!response.ok) throw new TikTokWriteHttpError(response.status, apiCode);
  if (!body || apiCode === undefined) throw new AdPlatformError('transient', 'BAD_RESPONSE');
  if (apiCode !== 0) throw new TikTokWriteHttpError(response.status, apiCode);
  return body;
}

function advertiserIdOf(value: unknown): string | null {
  const text =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? String(value)
        : '';
  return TIKTOK_ADVERTISER_ID.test(text) ? text : null;
}

function connectorError(error: unknown, codeStep = false): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof AdPlatformError) {
    if (error.kind === 'permission') return new ConnectorError('denied', 'TikTok refused the request', error.code);
    return new ConnectorError('provider', 'TikTok could not be read', error.code ?? error.kind);
  }
  if (error instanceof TikTokWriteHttpError) {
    const code = error.apiCode !== undefined ? String(error.apiCode) : String(error.status);
    if (codeStep && (error.apiCode === 40102 || error.apiCode === 40104 || error.apiCode === 40105 || error.apiCode === 40110)) {
      return new ConnectorError('invalid_grant', 'TikTok refused the authorization code', code);
    }
    if (error.apiCode === 40001 || error.apiCode === 40002 || error.status === 403 || error.apiCode === 40100 || error.apiCode === 51021 || error.status === 429) {
      return new ConnectorError('denied', 'TikTok refused the request', code);
    }
    return new ConnectorError('provider', 'TikTok refused the request', code);
  }
  return new ConnectorError('provider', 'TikTok could not be reached');
}

function grantedScopesOf(rawScope: unknown): string[] {
  if (!Array.isArray(rawScope)) return [...TIKTOK_WRITE_SCOPES];
  const stringScopes = rawScope
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    .map((entry) => entry.trim())
    .sort();
  return stringScopes.length > 0 ? [...new Set(stringScopes)] : [...TIKTOK_WRITE_SCOPES];
}

interface AdvertiserInfo {
  externalAccountId: string;
  displayName: string;
  currency: string | null;
  timeZone: string | null;
}

function parseAdvertiser(raw: Json): AdvertiserInfo | null {
  const id = advertiserIdOf(raw.advertiser_id);
  if (id === null) return null;
  const displayName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : `TikTok Ads account ${id}`;
  const currency = typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency) ? raw.currency : null;
  const timeZone = normalizeTikTokTimeZone(raw);
  return { externalAccountId: id, displayName, currency, timeZone };
}

export class TikTokWriteConnector implements OAuthConnector {
  readonly provider = TIKTOK_WRITE_PROVIDER;
  readonly pkce = false;
  private readonly app: TikTokAdsAppConfig;
  private readonly fetch: Fetch;
  private readonly version: string;

  constructor(app: TikTokAdsAppConfig, options: TikTokWriteConnectorOptions = {}) {
    if (!APP_ID.test(app.appId)) throw new Error('invalid TikTok Ads write app id');
    if (!app.appSecret) throw new Error('missing TikTok Ads write app secret');
    const version = options.version ?? TIKTOK_ADS_API_VERSION;
    if (!API_VERSION.test(version)) throw new Error('invalid TikTok Ads API version');
    this.app = app;
    this.version = version;
    this.fetch = tiktokHostsOnly(options.fetch);
  }

  authorizeUrl(input: AuthorizeInput): string {
    const url = new URL('https://business-api.tiktok.com/portal/auth');
    url.searchParams.set('app_id', this.app.appId);
    url.searchParams.set('state', input.state);
    url.searchParams.set('redirect_uri', input.redirectUri);
    return url.toString();
  }

  private async advertiserInfo(accessToken: string, advertiserIds: readonly string[]): Promise<AdvertiserInfo[]> {
    const out: AdvertiserInfo[] = [];
    const seen = new Set<string>();
    const ids = advertiserIds.filter((id) => TIKTOK_ADVERTISER_ID.test(id)).slice(0, MAX_ACCOUNTS);
    for (let i = 0; i < ids.length; i += ADVERTISER_INFO_BATCH) {
      const batch = ids.slice(i, i + ADVERTISER_INFO_BATCH);
      const params = new URLSearchParams({
        advertiser_ids: JSON.stringify(batch),
        fields: ADVERTISER_FIELDS,
      });
      const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/advertiser/info/?${params.toString()}`, {
        method: 'GET',
        headers: { 'Access-Token': accessToken, accept: 'application/json' },
      });
      const body = await readTikTokJson(response);
      const list = objectOf(body.data).list;
      if (!Array.isArray(list)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
      for (const item of list) {
        if (!isRecord(item)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
        const parsed = parseAdvertiser(item);
        if (parsed && !seen.has(parsed.externalAccountId)) {
          seen.add(parsed.externalAccountId);
          out.push(parsed);
        }
      }
    }
    return out;
  }

  async exchange(input: ExchangeInput): Promise<ConnectedAccount[]> {
    const body = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/oauth2/access_token/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ app_id: this.app.appId, secret: this.app.appSecret, auth_code: input.code }),
    })
      .then((res) => readTikTokJson(res))
      .catch((error: unknown) => {
        throw connectorError(error, true);
      });
    const data = objectOf(body.data);
    const accessToken = typeof data.access_token === 'string' && data.access_token ? data.access_token : null;
    if (!accessToken) throw new ConnectorError('provider', 'TikTok answered without an access token');
    const scopes = grantedScopesOf(data.scope);
    const rawIds = Array.isArray(data.advertiser_ids) ? data.advertiser_ids : [];
    const advertiserIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of rawIds) {
      const id = advertiserIdOf(rawId);
      if (id && !seen.has(id)) {
        seen.add(id);
        advertiserIds.push(id);
        if (advertiserIds.length >= MAX_ACCOUNTS) break;
      }
    }
    if (advertiserIds.length === 0) return [];
    const accounts = await this.advertiserInfo(accessToken, advertiserIds).catch((error: unknown) => {
      throw connectorError(error);
    });
    // Domain-separated keyed hash of the shared access_token grant (never storing the raw token) so ADR-0043
    // pause-before-revoke protects sibling advertiser accounts that share this grant before revoking it.
    const grantedByHash = createHmac('sha256', this.app.appSecret).update(`tiktokwrite_ads:grant:${accessToken}`).digest('hex');
    return accounts
      .filter((a) => a.currency !== null && a.timeZone !== null)
      .map((a) => ({
        provider: TIKTOK_WRITE_PROVIDER,
        externalAccountId: a.externalAccountId,
        displayName: a.displayName,
        scopes: [...scopes],
        expiresAt: null,
        secret: JSON.stringify({ accessToken, advertiserId: a.externalAccountId } satisfies TikTokWriteSecret),
        grantedByHash,
      }));
  }
}
