// SPDX-License-Identifier: AGPL-3.0-only
// Google Ads campaign writer (ADR-0043, #8074, #8082): creates campaigns, ad groups, creative assets, and
// responsive search ads, ALWAYS PAUSED. Pauses or archives existing objects (`PAUSED` or `REMOVED` only)
// and revokes refresh tokens via `oauth2.googleapis.com/revoke`. All hosts are pinned to
// `googleads.googleapis.com` and `oauth2.googleapis.com` over HTTPS with no redirects.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import { GOOGLE_CUSTOMER_ID, googleHostsOnly } from './google.ts';
import {
  GOOGLE_BUDGET_CURRENCIES,
  GOOGLE_WRITE_API_VERSION,
  GOOGLE_WRITE_PROVIDER,
  GOOGLE_WRITE_SCOPES,
  GoogleWriteHttpError,
  GoogleWriteReadClient,
  googleAmountToMicros,
  googleWriteError,
  parseGoogleRefreshToken,
  parseGoogleWriteSecret,
  verifyGoogleWriteCustomer,
  type GoogleWriteAppConfig,
} from './google-write-connector.ts';
import {
  adMediaKind,
  adMediaMaxBytes,
  type AdCreateAd,
  type AdCreateAdSet,
  type AdCreateCampaign,
  type AdCreateCreative,
  type AdFoundObject,
  type AdObjectLevel,
  type AdTargetingQuery,
  type AdTargetingResolution,
  type AdWriter,
  type AdWriterAccount,
  type AdWriterCapabilities,
  type AdWriterRevocation,
  type AdWriterVerification,
} from './writer.ts';

const NUMERIC_ID = /^\d{1,20}$/;
const AD_COMPOSITE_ID = /^(\d{1,20})_(\d{1,20})$/;
const TAG = /^ludy:[0-9a-f]{10}$/;
const COUNTRY_CODE = /^[A-Z]{2}$/;
const MEDIA_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const ISO_DATETIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:?\d{2}|Z)$/;
const GOOGLE_OBJECTIVES = ['traffic'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

function escapeGaql(value: string): string {
  const cleaned = value.trim();
  if (cleaned === '' || cleaned.length > 100 || /[\r\n\0]/.test(cleaned)) throw new AdPlatformError('bad_request', 'BAD_QUERY');
  return cleaned.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function shiftCalendarDay(day: string, delta: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) throw new AdPlatformError('bad_request', 'TIME_INVALID');
  return new Date(ms + delta * 86_400_000).toISOString().slice(0, 10);
}

function parseIsoDay(iso: string): string {
  const match = ISO_DATETIME.exec(iso);
  if (!match) throw new AdPlatformError('bad_request', 'TIME_INVALID');
  const day = match[1] as string;
  if (!Number.isFinite(Date.parse(`${day}T00:00:00Z`))) throw new AdPlatformError('bad_request', 'TIME_INVALID');
  return day;
}

function extractResourceId(resourceName: unknown, prefix: string): string {
  if (typeof resourceName !== 'string' || !resourceName.startsWith(prefix)) throw new AdPlatformError('unknown', 'NO_ID');
  const tail = resourceName.slice(prefix.length);
  if (!NUMERIC_ID.test(tail)) throw new AdPlatformError('unknown', 'NO_ID');
  return tail;
}

function extractAdCompositeId(resourceName: unknown, prefix: string): string {
  if (typeof resourceName !== 'string' || !resourceName.startsWith(prefix)) throw new AdPlatformError('unknown', 'NO_ID');
  const tail = resourceName.slice(prefix.length);
  const match = /^(\d{1,20})~(\d{1,20})$/.exec(tail);
  if (!match) throw new AdPlatformError('unknown', 'NO_ID');
  return `${match[1]}_${match[2]}`;
}

function clampText(text: string, max: number, fallback: string): string {
  const clean = text.replace(/[\r\n\t]+/g, ' ').trim();
  const out = (clean || fallback).slice(0, max).trim();
  return out || fallback.slice(0, max);
}

function buildHeadlines(headline: string, name: string): Array<{ text: string }> {
  const h1 = clampText(headline, 30, 'Learn more');
  const h2 = clampText(`${h1} now`, 30, 'Discover more');
  const h3 = clampText(name.replace(/\s*ludy:[0-9a-f]{10}.*$/, ''), 30, 'Visit website');
  const unique: string[] = [];
  for (const candidate of [h1, h2, h3, 'Shop now', 'Get started', 'Official site']) {
    if (!unique.includes(candidate)) unique.push(candidate);
    if (unique.length === 3) break;
  }
  return unique.map((text) => ({ text }));
}

function buildDescriptions(primaryText: string, headline: string): Array<{ text: string }> {
  const d1 = clampText(primaryText, 90, headline || 'Visit our website to learn more.');
  const d2 = clampText(headline ? `${headline} - ${primaryText}` : primaryText, 90, 'Explore details and offers online.');
  const second = d2 === d1 ? clampText(`${d1.slice(0, 78)} - Learn more`, 90, 'Learn more online.') : d2;
  return [{ text: d1 }, { text: second }];
}

export interface GoogleAdWriterOptions extends GoogleWriteAppConfig {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
}

export class GoogleAdWriter implements AdWriter {
  readonly provider = GOOGLE_WRITE_PROVIDER;
  readonly capabilities: AdWriterCapabilities = Object.freeze({
    objectives: Object.freeze([...GOOGLE_OBJECTIVES]),
    currencies: GOOGLE_BUDGET_CURRENCIES,
    media: true,
  });
  private readonly client: GoogleWriteReadClient;
  private readonly fetch: Fetch;
  private readonly developerToken: string;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(options: GoogleAdWriterOptions) {
    this.version = options.version ?? GOOGLE_WRITE_API_VERSION;
    this.developerToken = options.developerToken;
    this.fetch = googleHostsOnly(options.fetch);
    this.client = new GoogleWriteReadClient(options, options.fetch, this.version);
    this.now = options.now ?? (() => new Date());
  }

  private async mutate(accessToken: string, customerId: string, resource: string, operations: unknown[]): Promise<Array<Record<string, unknown>>> {
    if (!GOOGLE_CUSTOMER_ID.test(customerId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    const response = await this.fetch(`https://googleads.googleapis.com/${this.version}/customers/${customerId}/${resource}:mutate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'developer-token': this.developerToken,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ operations }),
    });
    const json = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw new GoogleWriteHttpError(response.status, isRecord(json) ? json : Array.isArray(json) && isRecord(json[0]) ? json[0] : null);
    if (!isRecord(json) || !Array.isArray(json.results)) throw new AdPlatformError('unknown', 'BAD_MUTATE_RESPONSE');
    return json.results.filter(isRecord);
  }

  async verify(secret: string, account: { externalAccountId: string; currency?: string }): Promise<AdWriterVerification> {
    const parsed = parseGoogleWriteSecret(secret);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    try {
      const accessToken = await this.client.accessToken(parsed.refreshToken);
      const checked = await verifyGoogleWriteCustomer(this.client, accessToken, account.externalAccountId, account.currency);
      return { canRunAds: checked.canRunAds, scopes: [...GOOGLE_WRITE_SCOPES] };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async revokeToken(secret: string): Promise<AdWriterRevocation> {
    const refreshToken = parseGoogleRefreshToken(secret);
    try {
      const response = await this.fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ token: refreshToken }).toString(),
      });
      if (response.ok) return { how: 'revoked' };
      const json = (await response.json().catch(() => null)) as unknown;
      const errCode = isRecord(json) && typeof json.error === 'string' ? json.error : undefined;
      if (response.status === 400 && errCode === 'invalid_token') return { how: 'already_invalid' };
      throw new GoogleWriteHttpError(response.status, isRecord(json) ? json : null);
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async resolveTargeting(secret: string, query: AdTargetingQuery): Promise<AdTargetingResolution> {
    const { refreshToken, customerId } = parseGoogleWriteSecret(secret);
    const same = (a: unknown, b: string) => typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
    const regions: Array<{ country: string; name: string; key: string }> = [];
    const interests: Array<{ name: string; id: string }> = [];
    const unknown: string[] = [];
    try {
      const accessToken = await this.client.accessToken(refreshToken);
      for (const region of query.regions) {
        if (!COUNTRY_CODE.test(region.country)) {
          unknown.push(`${region.name} (${region.country})`);
          continue;
        }
        const escaped = escapeGaql(region.name);
        const rows = await this.client.search(
          accessToken,
          customerId,
          `SELECT geo_target_constant.id, geo_target_constant.name, geo_target_constant.country_code FROM geo_target_constant WHERE geo_target_constant.country_code = '${region.country}' AND geo_target_constant.name = '${escaped}' LIMIT 10`,
        );
        const keys = new Set<string>();
        for (const row of rows) {
          const geo = objectOf(row.geoTargetConstant);
          const id = typeof geo.id === 'number' && Number.isSafeInteger(geo.id) ? String(geo.id) : typeof geo.id === 'string' ? geo.id : '';
          if (same(geo.name, region.name) && geo.countryCode === region.country && NUMERIC_ID.test(id)) keys.add(id);
        }
        if (keys.size === 1) regions.push({ country: region.country, name: region.name, key: [...keys][0] as string });
        else unknown.push(`${region.name} (${region.country})`);
      }
      for (const name of query.interests) {
        const escaped = escapeGaql(name);
        const rows = await this.client.search(
          accessToken,
          customerId,
          `SELECT user_interest.user_interest_id, user_interest.name FROM user_interest WHERE user_interest.name = '${escaped}' LIMIT 10`,
        );
        const ids = new Set<string>();
        for (const row of rows) {
          const ui = objectOf(row.userInterest);
          const id = typeof ui.userInterestId === 'number' && Number.isSafeInteger(ui.userInterestId) ? String(ui.userInterestId) : typeof ui.userInterestId === 'string' ? ui.userInterestId : '';
          if (same(ui.name, name) && NUMERIC_ID.test(id)) ids.add(id);
        }
        if (ids.size === 1) interests.push({ name, id: [...ids][0] as string });
        else unknown.push(name);
      }
      return { regions, interests, unknown };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async createCampaign(secret: string, account: AdWriterAccount, input: AdCreateCampaign): Promise<{ id: string }> {
    const parsed = parseGoogleWriteSecret(secret);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (!(GOOGLE_OBJECTIVES as readonly string[]).includes(input.objective)) throw new AdPlatformError('bad_request', 'OBJECTIVE_UNSUPPORTED');
    const placeholderMicros = googleAmountToMicros('1', account.currency);
    try {
      const accessToken = await this.client.accessToken(parsed.refreshToken);
      const budgetResults = await this.mutate(accessToken, account.externalAccountId, 'campaignBudgets', [
        {
          create: {
            name: `${input.name} budget`,
            amountMicros: placeholderMicros,
            deliveryMethod: 'STANDARD',
            explicitlyShared: false,
          },
        },
      ]);
      const budgetResourceName = budgetResults[0]?.resourceName;
      if (typeof budgetResourceName !== 'string' || !budgetResourceName.startsWith(`customers/${account.externalAccountId}/campaignBudgets/`)) {
        throw new AdPlatformError('unknown', 'NO_ID');
      }
      const campaignResults = await this.mutate(accessToken, account.externalAccountId, 'campaigns', [
        {
          create: {
            name: input.name,
            advertisingChannelType: 'SEARCH',
            campaignBudget: budgetResourceName,
            manualCpc: {},
            containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
            status: 'PAUSED',
          },
        },
      ]);
      return { id: extractResourceId(campaignResults[0]?.resourceName, `customers/${account.externalAccountId}/campaigns/`) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async createAdSet(secret: string, account: AdWriterAccount, input: AdCreateAdSet): Promise<{ id: string }> {
    const parsed = parseGoogleWriteSecret(secret);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (!(GOOGLE_OBJECTIVES as readonly string[]).includes(input.objective)) throw new AdPlatformError('bad_request', 'OBJECTIVE_UNSUPPORTED');
    if (!NUMERIC_ID.test(input.campaignId)) throw new AdPlatformError('bad_request', 'BAD_CAMPAIGN');
    // Convert dailyBudget via exact Decimal micros before any network call.
    const amountMicros = googleAmountToMicros(input.dailyBudget, account.currency);
    const startDate = parseIsoDay(input.startTime);
    const endDate = shiftCalendarDay(parseIsoDay(input.endTime), -1);
    if (endDate < startDate) throw new AdPlatformError('bad_request', 'TIME_INVALID');
    const campaignResourceName = `customers/${account.externalAccountId}/campaigns/${input.campaignId}`;
    try {
      const accessToken = await this.client.accessToken(parsed.refreshToken);
      const campaignRows = await this.client.search(
        accessToken,
        account.externalAccountId,
        `SELECT campaign.id, campaign.campaign_budget FROM campaign WHERE campaign.id = ${input.campaignId}`,
      );
      const budgetResourceName = objectOf(campaignRows[0]?.campaign).campaignBudget;
      if (typeof budgetResourceName !== 'string' || !budgetResourceName.startsWith(`customers/${account.externalAccountId}/campaignBudgets/`)) {
        throw new AdPlatformError('bad_request', 'BAD_CAMPAIGN');
      }
      await this.mutate(accessToken, account.externalAccountId, 'campaignBudgets', [
        { update: { resourceName: budgetResourceName, amountMicros }, updateMask: 'amountMicros' },
      ]);
      await this.mutate(accessToken, account.externalAccountId, 'campaigns', [
        { update: { resourceName: campaignResourceName, startDate, endDate }, updateMask: 'startDate,endDate' },
      ]);
      const adGroupResults = await this.mutate(accessToken, account.externalAccountId, 'adGroups', [
        {
          create: {
            name: input.name,
            campaign: campaignResourceName,
            type: 'SEARCH_STANDARD',
            status: 'PAUSED',
          },
        },
      ]);
      const adGroupId = extractResourceId(adGroupResults[0]?.resourceName, `customers/${account.externalAccountId}/adGroups/`);
      if (input.targeting.regions.length > 0) {
        await this.mutate(
          accessToken,
          account.externalAccountId,
          'campaignCriteria',
          input.targeting.regions.map((region) => ({
            create: {
              campaign: campaignResourceName,
              location: { geoTargetConstant: `geoTargetConstants/${region.key}` },
            },
          })),
        );
      }
      if (input.targeting.interests.length > 0) {
        const adGroupResourceName = `customers/${account.externalAccountId}/adGroups/${adGroupId}`;
        await this.mutate(
          accessToken,
          account.externalAccountId,
          'adGroupCriteria',
          input.targeting.interests.map((interest) => ({
            create: {
              adGroup: adGroupResourceName,
              userInterest: { userInterestCategory: `customers/${account.externalAccountId}/userInterests/${interest.id}` },
            },
          })),
        );
      }
      return { id: adGroupId };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async createCreative(secret: string, account: AdWriterAccount, input: AdCreateCreative): Promise<{ id: string }> {
    const parsed = parseGoogleWriteSecret(secret);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    let link: URL;
    try {
      link = new URL(input.linkUrl);
    } catch {
      throw new AdPlatformError('bad_request', 'BAD_LINK');
    }
    if (link.protocol !== 'https:' || link.username !== '' || link.password !== '') throw new AdPlatformError('bad_request', 'BAD_LINK');
    let assetCreate: Record<string, unknown>;
    if (input.media) {
      if (!MEDIA_NAME.test(input.media.name)) throw new AdPlatformError('bad_request', 'BAD_MEDIA_NAME');
      const kind = adMediaKind(input.media.contentType);
      if (kind !== 'image') throw new AdPlatformError('bad_request', 'MEDIA_UNSUPPORTED_MIME');
      if (input.media.bytes.byteLength === 0) throw new AdPlatformError('bad_request', 'MEDIA_EMPTY');
      if (input.media.bytes.byteLength > adMediaMaxBytes(kind)) throw new AdPlatformError('bad_request', 'MEDIA_TOO_LARGE');
      assetCreate = {
        name: input.name,
        finalUrls: [link.toString()],
        imageAsset: { data: Buffer.from(input.media.bytes).toString('base64') },
      };
    } else {
      assetCreate = {
        name: input.name,
        finalUrls: [link.toString()],
        textAsset: {
          text: JSON.stringify({ headline: input.headline, primaryText: input.primaryText, callToAction: input.callToAction }),
        },
      };
    }
    try {
      const accessToken = await this.client.accessToken(parsed.refreshToken);
      const results = await this.mutate(accessToken, account.externalAccountId, 'assets', [{ create: assetCreate }]);
      return { id: extractResourceId(results[0]?.resourceName, `customers/${account.externalAccountId}/assets/`) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async createAd(secret: string, account: AdWriterAccount, input: AdCreateAd): Promise<{ id: string }> {
    const parsed = parseGoogleWriteSecret(secret);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (!NUMERIC_ID.test(input.adSetId) || !NUMERIC_ID.test(input.creativeId)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    try {
      const accessToken = await this.client.accessToken(parsed.refreshToken);
      const assetRows = await this.client.search(
        accessToken,
        account.externalAccountId,
        `SELECT asset.id, asset.name, asset.final_urls, asset.text_asset.text FROM asset WHERE asset.id = ${input.creativeId}`,
      );
      const asset = objectOf(assetRows[0]?.asset);
      const finalUrls = Array.isArray(asset.finalUrls) ? asset.finalUrls.filter((u): u is string => typeof u === 'string' && u.startsWith('https://')) : [];
      if (finalUrls.length === 0) throw new AdPlatformError('bad_request', 'BAD_CREATIVE');
      let headline = '';
      let primaryText = '';
      const rawText = objectOf(asset.textAsset).text;
      if (typeof rawText === 'string' && rawText !== '') {
        try {
          const decoded = JSON.parse(rawText) as { headline?: unknown; primaryText?: unknown };
          if (typeof decoded.headline === 'string') headline = decoded.headline;
          if (typeof decoded.primaryText === 'string') primaryText = decoded.primaryText;
        } catch {
          primaryText = rawText;
        }
      }
      const results = await this.mutate(accessToken, account.externalAccountId, 'adGroupAds', [
        {
          create: {
            adGroup: `customers/${account.externalAccountId}/adGroups/${input.adSetId}`,
            ad: {
              name: input.name,
              finalUrls,
              responsiveSearchAd: {
                headlines: buildHeadlines(headline, input.name),
                descriptions: buildDescriptions(primaryText, headline),
              },
            },
            status: 'PAUSED',
          },
        },
      ]);
      return { id: extractAdCompositeId(results[0]?.resourceName, `customers/${account.externalAccountId}/adGroupAds/`) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async findByTag(secret: string, account: AdWriterAccount, level: AdObjectLevel, tag: string): Promise<AdFoundObject[]> {
    const parsed = parseGoogleWriteSecret(secret);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (!TAG.test(tag)) throw new AdPlatformError('bad_request', 'BAD_TAG');
    const query =
      level === 'campaign'
        ? `SELECT campaign.id, campaign.name FROM campaign WHERE campaign.name LIKE '%${tag}%'`
        : level === 'ad_set'
          ? `SELECT ad_group.id, ad_group.name FROM ad_group WHERE ad_group.name LIKE '%${tag}%'`
          : level === 'creative'
            ? `SELECT asset.id, asset.name FROM asset WHERE asset.name LIKE '%${tag}%'`
            : `SELECT ad_group.id, ad_group_ad.ad.id, ad_group_ad.ad.name FROM ad_group_ad WHERE ad_group_ad.ad.name LIKE '%${tag}%'`;
    try {
      const accessToken = await this.client.accessToken(parsed.refreshToken);
      const rows = await this.client.search(accessToken, account.externalAccountId, query);
      const found: AdFoundObject[] = [];
      for (const row of rows) {
        if (level === 'campaign') {
          const item = objectOf(row.campaign);
          const id = typeof item.id === 'string' ? item.id : '';
          if (NUMERIC_ID.test(id) && typeof item.name === 'string' && item.name.includes(tag)) found.push({ id, name: item.name });
        } else if (level === 'ad_set') {
          const item = objectOf(row.adGroup);
          const id = typeof item.id === 'string' ? item.id : '';
          if (NUMERIC_ID.test(id) && typeof item.name === 'string' && item.name.includes(tag)) found.push({ id, name: item.name });
        } else if (level === 'creative') {
          const item = objectOf(row.asset);
          const id = typeof item.id === 'string' ? item.id : '';
          if (NUMERIC_ID.test(id) && typeof item.name === 'string' && item.name.includes(tag)) found.push({ id, name: item.name });
        } else {
          const adGroup = objectOf(row.adGroup);
          const ad = objectOf(objectOf(row.adGroupAd).ad);
          const adGroupId = typeof adGroup.id === 'string' ? adGroup.id : '';
          const adId = typeof ad.id === 'string' ? ad.id : '';
          if (NUMERIC_ID.test(adGroupId) && NUMERIC_ID.test(adId) && typeof ad.name === 'string' && ad.name.includes(tag)) {
            found.push({ id: `${adGroupId}_${adId}`, name: ad.name });
          }
        }
      }
      return found;
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  // Pauses or removes an object (`PAUSED` or `REMOVED` only). Never starts spend.
  async setStatus(secret: string, object: { level: AdObjectLevel; id: string }, status: 'paused' | 'archived'): Promise<void> {
    const { refreshToken, customerId } = parseGoogleWriteSecret(secret);
    const googleStatus = status === 'paused' ? 'PAUSED' : status === 'archived' ? 'REMOVED' : null;
    if (googleStatus === null) throw new AdPlatformError('bad_request', 'STATUS_REFUSED');
    let resource: string;
    let resourceName: string;
    if (object.level === 'campaign') {
      if (!NUMERIC_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      resource = 'campaigns';
      resourceName = `customers/${customerId}/campaigns/${object.id}`;
    } else if (object.level === 'ad_set') {
      if (!NUMERIC_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      resource = 'adGroups';
      resourceName = `customers/${customerId}/adGroups/${object.id}`;
    } else if (object.level === 'ad') {
      const match = AD_COMPOSITE_ID.exec(object.id);
      if (!match) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      resource = 'adGroupAds';
      resourceName = `customers/${customerId}/adGroupAds/${match[1]}~${match[2]}`;
    } else {
      throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    }
    try {
      const accessToken = await this.client.accessToken(refreshToken);
      const results = await this.mutate(accessToken, customerId, resource, [
        { update: { resourceName, status: googleStatus }, updateMask: 'status' },
      ]);
      if (typeof results[0]?.resourceName !== 'string' || results[0].resourceName === '') throw new AdPlatformError('unknown', 'NOT_CHANGED');
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }
}
