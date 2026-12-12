// SPDX-License-Identifier: AGPL-3.0-only
// Google Ads campaign writer (ADR-0043, #8074, #8082): creates campaigns, ad groups, creative assets, and
// responsive search ads, ALWAYS PAUSED. Uses atomic `googleAds:mutate` for multi-resource creates,
// pauses or archives existing objects (`PAUSED` or `REMOVED` only), and revokes refresh tokens via
// `oauth2.googleapis.com/revoke`. All hosts are pinned to `googleads.googleapis.com` and
// `oauth2.googleapis.com` over HTTPS with no redirects.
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
  resolveGoogleCountryGeoTargets,
  verifyGoogleWriteCustomer,
  type GoogleWriteClientConfig,
} from './google-write-connector.ts';
import {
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
const TAG_INLINE = /ludy:[0-9a-f]{10}/;
const COUNTRY_CODE = /^[A-Z]{2}$/;
const ISO_DATETIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[+-]\d{2}:?\d{2}|Z)$/;
const GOOGLE_OBJECTIVES = ['traffic'] as const;
const FIND_BY_TAG_MAX = 100;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const idString = (value: unknown): string =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'string' ? value : '';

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

function cleanLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  return cleanLine(text).slice(0, max).trim();
}

// Derives 3 distinct Responsive Search Ad headlines (<= 30 chars each) strictly from the human-approved
// headline and primaryText, without injecting unapproved language or placeholder text.
function buildHeadlines(headline: string, primaryText: string): Array<{ text: string }> {
  const h = clip(headline, 30);
  const p = cleanLine(primaryText);
  const sentences = p
    .split(/[.!?|•·\-–]+/)
    .map((part) => clip(part, 30))
    .filter((part) => part.length > 0);
  const words = p.split(' ').filter(Boolean);
  const secondSlice = words.length > 2 ? clip(words.slice(Math.floor(words.length / 2)).join(' '), 30) : '';
  const candidates = [
    h,
    ...sentences,
    clip(p, 30),
    secondSlice,
    clip(`${h} - ${clip(p, 26)}`, 30),
    clip(`${h}!`, 30),
    clip(`${h}.`, 30),
  ].filter((c) => c.length > 0);
  const unique: string[] = [];
  for (const c of candidates) {
    if (!unique.includes(c)) unique.push(c);
    if (unique.length === 3) break;
  }
  while (unique.length < 3) {
    const suffix = ` (${unique.length + 1})`;
    const next = `${h.slice(0, 30 - suffix.length).trim()}${suffix}`;
    if (!unique.includes(next)) unique.push(next);
    else break;
  }
  return unique.map((text) => ({ text }));
}

// Derives 2 distinct Responsive Search Ad descriptions (<= 90 chars each) strictly from the approved copy.
function buildDescriptions(primaryText: string, headline: string): Array<{ text: string }> {
  const d1 = clip(primaryText, 90);
  const combined = clip(`${headline}: ${primaryText}`, 90);
  const reversed = clip(`${primaryText} (${headline})`, 90);
  const d2 = combined !== d1 ? combined : reversed !== d1 ? reversed : clip(`${d1.slice(0, 88)}.`, 90);
  return [{ text: d1 }, { text: d2 }];
}

function validHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export type GoogleAdWriterOptions = GoogleWriteClientConfig & {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
};

export class GoogleAdWriter implements AdWriter {
  readonly provider = GOOGLE_WRITE_PROVIDER;
  // Google Search Responsive Search Ads are text-first; media is false so approved copy is never dropped.
  readonly capabilities: AdWriterCapabilities = Object.freeze({
    objectives: Object.freeze([...GOOGLE_OBJECTIVES]),
    currencies: GOOGLE_BUDGET_CURRENCIES,
    media: false,
  });
  private readonly client: GoogleWriteReadClient;
  private readonly fetch: Fetch;
  private readonly developerToken: string;
  private readonly hubBacked: boolean;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(options: GoogleAdWriterOptions) {
    this.hubBacked = 'hubBacked' in options && options.hubBacked === true;
    this.version = options.version ?? GOOGLE_WRITE_API_VERSION;
    this.developerToken = options.developerToken ?? '';
    this.fetch = googleHostsOnly(options.fetch);
    this.client = new GoogleWriteReadClient(options, options.fetch, this.version);
    this.now = options.now ?? (() => new Date());
  }

  private async mutate(accessToken: string, customerId: string, resource: string, operations: unknown[], developerToken?: string): Promise<Array<Record<string, unknown>>> {
    if (!GOOGLE_CUSTOMER_ID.test(customerId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    const devToken = developerToken ?? this.developerToken;
    const response = await this.fetch(`https://googleads.googleapis.com/${this.version}/customers/${customerId}/${resource}:mutate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(devToken !== '' ? { 'developer-token': devToken } : {}),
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

  // Atomic multi-resource transaction (`googleAds:mutate`): all operations succeed together or roll back together.
  private async mutateBundle(accessToken: string, customerId: string, mutateOperations: unknown[], developerToken?: string): Promise<Array<Record<string, unknown>>> {
    if (!GOOGLE_CUSTOMER_ID.test(customerId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    const devToken = developerToken ?? this.developerToken;
    const response = await this.fetch(`https://googleads.googleapis.com/${this.version}/customers/${customerId}/googleAds:mutate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(devToken !== '' ? { 'developer-token': devToken } : {}),
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ mutateOperations }),
    });
    const json = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw new GoogleWriteHttpError(response.status, isRecord(json) ? json : Array.isArray(json) && isRecord(json[0]) ? json[0] : null);
    if (!isRecord(json) || !Array.isArray(json.mutateOperationResponses)) throw new AdPlatformError('unknown', 'BAD_MUTATE_RESPONSE');
    return json.mutateOperationResponses.filter(isRecord);
  }

  async verify(secret: string, account: { externalAccountId: string; currency?: string }): Promise<AdWriterVerification> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const checked = await verifyGoogleWriteCustomer(this.client, accessToken, account.externalAccountId, account.currency, parsed.developerToken);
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
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    const { customerId } = parsed;
    const same = (a: unknown, b: string) => typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
    const regions: Array<{ country: string; name: string; key: string }> = [];
    const interests: Array<{ name: string; id: string }> = [];
    const unknown: string[] = [];
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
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
          undefined,
          parsed.developerToken,
        );
        const keys = new Set<string>();
        for (const row of rows) {
          const geo = objectOf(row.geoTargetConstant);
          const id = idString(geo.id);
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
          undefined,
          parsed.developerToken,
        );
        const ids = new Set<string>();
        for (const row of rows) {
          const ui = objectOf(row.userInterest);
          const id = idString(ui.userInterestId);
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
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (!(GOOGLE_OBJECTIVES as readonly string[]).includes(input.objective)) throw new AdPlatformError('bad_request', 'OBJECTIVE_UNSUPPORTED');
    // Minimal budget required by Google Ads to construct a PAUSED campaign; createAdSet overwrites it atomically
    // with the approved dailyBudget before the launch can reach the paused-complete / activation stage.
    const placeholderMicros = googleAmountToMicros('1', account.currency);
    const tempBudget = `customers/${account.externalAccountId}/campaignBudgets/-1`;
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const responses = await this.mutateBundle(accessToken, account.externalAccountId, [
        {
          campaignBudgetOperation: {
            create: {
              resourceName: tempBudget,
              name: `${input.name} budget`,
              amountMicros: placeholderMicros,
              deliveryMethod: 'STANDARD',
              explicitlyShared: false,
            },
          },
        },
        {
          campaignOperation: {
            create: {
              name: input.name,
              advertisingChannelType: 'SEARCH',
              networkSettings: {
                targetGoogleSearch: true,
                targetSearchNetwork: false,
                targetContentNetwork: false,
              },
              campaignBudget: tempBudget,
              manualCpc: {},
              containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
              status: 'PAUSED',
            },
          },
        },
      ], parsed.developerToken);
      const campaignResource = objectOf(responses[1]?.campaignResult).resourceName;
      return { id: extractResourceId(campaignResource, `customers/${account.externalAccountId}/campaigns/`) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async createAdSet(secret: string, account: AdWriterAccount, input: AdCreateAdSet): Promise<{ id: string }> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (!(GOOGLE_OBJECTIVES as readonly string[]).includes(input.objective)) throw new AdPlatformError('bad_request', 'OBJECTIVE_UNSUPPORTED');
    if (!NUMERIC_ID.test(input.campaignId)) throw new AdPlatformError('bad_request', 'BAD_CAMPAIGN');
    for (const region of input.targeting.regions) {
      if (!NUMERIC_ID.test(region.key)) throw new AdPlatformError('bad_request', 'BAD_TARGETING');
    }
    for (const interest of input.targeting.interests) {
      if (!NUMERIC_ID.test(interest.id)) throw new AdPlatformError('bad_request', 'BAD_TARGETING');
    }
    // Convert dailyBudget via exact Decimal micros before any network call.
    const amountMicros = googleAmountToMicros(input.dailyBudget, account.currency);
    const startDate = parseIsoDay(input.startTime);
    // Ludy's endTime is exclusive midnight of the day after the last flight day (launch-steps.ts `zonedMidnight`),
    // so Google Ads' inclusive endDateTime is `23:59:59` of the preceding calendar day.
    const endDate = shiftCalendarDay(parseIsoDay(input.endTime), -1);
    if (endDate < startDate) throw new AdPlatformError('bad_request', 'TIME_INVALID');
    const startDateTime = `${startDate} 00:00:00`;
    const endDateTime = `${endDate} 23:59:59`;
    const campaignResourceName = `customers/${account.externalAccountId}/campaigns/${input.campaignId}`;
    const tempAdGroup = `customers/${account.externalAccountId}/adGroups/-1`;
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const campaignRows = await this.client.search(
        accessToken,
        account.externalAccountId,
        `SELECT campaign.id, campaign.campaign_budget FROM campaign WHERE campaign.id = ${input.campaignId}`,
        undefined,
        parsed.developerToken,
      );
      const budgetResourceName = objectOf(campaignRows[0]?.campaign).campaignBudget;
      if (typeof budgetResourceName !== 'string' || !budgetResourceName.startsWith(`customers/${account.externalAccountId}/campaignBudgets/`)) {
        throw new AdPlatformError('bad_request', 'BAD_CAMPAIGN');
      }
      const countryGeoIds = await resolveGoogleCountryGeoTargets(this.client, accessToken, account.externalAccountId, input.targeting.countries, parsed.developerToken);
      const locationGeoIds = new Set<string>(countryGeoIds);
      for (const region of input.targeting.regions) locationGeoIds.add(region.key);
      const mutateOperations: unknown[] = [
        {
          campaignBudgetOperation: {
            update: { resourceName: budgetResourceName, amountMicros },
            updateMask: 'amountMicros',
          },
        },
        {
          campaignOperation: {
            update: { resourceName: campaignResourceName, startDateTime, endDateTime },
            updateMask: 'startDateTime,endDateTime',
          },
        },
        {
          adGroupOperation: {
            create: {
              resourceName: tempAdGroup,
              name: input.name,
              campaign: campaignResourceName,
              type: 'SEARCH_STANDARD',
              status: 'PAUSED',
            },
          },
        },
        ...[...locationGeoIds].map((geoId) => ({
          campaignCriterionOperation: {
            create: {
              campaign: campaignResourceName,
              location: { geoTargetConstant: `geoTargetConstants/${geoId}` },
            },
          },
        })),
        ...input.targeting.interests.map((interest) => ({
          adGroupCriterionOperation: {
            create: {
              adGroup: tempAdGroup,
              userInterest: { userInterestCategory: `customers/${account.externalAccountId}/userInterests/${interest.id}` },
            },
          },
        })),
      ];
      const responses = await this.mutateBundle(accessToken, account.externalAccountId, mutateOperations, parsed.developerToken);
      const adGroupResource = objectOf(responses[2]?.adGroupResult).resourceName;
      return { id: extractResourceId(adGroupResource, `customers/${account.externalAccountId}/adGroups/`) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async createCreative(secret: string, account: AdWriterAccount, input: AdCreateCreative): Promise<{ id: string }> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (input.media) throw new AdPlatformError('bad_request', 'MEDIA_UNSUPPORTED');
    const linkUrl = validHttpsUrl(input.linkUrl);
    if (!linkUrl) throw new AdPlatformError('bad_request', 'BAD_LINK');
    const headline = cleanLine(input.headline);
    const primaryText = cleanLine(input.primaryText);
    if (headline === '' || primaryText === '') throw new AdPlatformError('bad_request', 'BAD_CREATIVE');
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const results = await this.mutate(accessToken, account.externalAccountId, 'assets', [
        {
          create: {
            name: input.name,
            textAsset: {
              text: JSON.stringify({
                linkUrl,
                headline,
                primaryText,
                callToAction: input.callToAction,
              }),
            },
          },
        },
      ], parsed.developerToken);
      return { id: extractResourceId(results[0]?.resourceName, `customers/${account.externalAccountId}/assets/`) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async createAd(secret: string, account: AdWriterAccount, input: AdCreateAd): Promise<{ id: string }> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (!NUMERIC_ID.test(input.adSetId) || !NUMERIC_ID.test(input.creativeId)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const assetRows = await this.client.search(
        accessToken,
        account.externalAccountId,
        `SELECT asset.id, asset.name, asset.text_asset.text FROM asset WHERE asset.id = ${input.creativeId}`,
        undefined,
        parsed.developerToken,
      );
      const asset = objectOf(assetRows[0]?.asset);
      const rawText = objectOf(asset.textAsset).text;
      if (typeof rawText !== 'string' || rawText === '') throw new AdPlatformError('bad_request', 'BAD_CREATIVE');
      let decoded: { linkUrl?: unknown; headline?: unknown; primaryText?: unknown };
      try {
        decoded = JSON.parse(rawText) as { linkUrl?: unknown; headline?: unknown; primaryText?: unknown };
      } catch {
        throw new AdPlatformError('bad_request', 'BAD_CREATIVE');
      }
      const linkUrl = validHttpsUrl(decoded.linkUrl);
      const headline = typeof decoded.headline === 'string' ? cleanLine(decoded.headline) : '';
      const primaryText = typeof decoded.primaryText === 'string' ? cleanLine(decoded.primaryText) : '';
      if (!linkUrl || headline === '' || primaryText === '') throw new AdPlatformError('bad_request', 'BAD_CREATIVE');
      const tagMatch = TAG_INLINE.exec(input.name);
      const urlCustomParameters = tagMatch
        ? [
            { key: 'ludytag', value: tagMatch[0] },
            { key: 'ludyname', value: input.name.slice(0, 200) },
          ]
        : [{ key: 'ludyname', value: input.name.slice(0, 200) }];
      const results = await this.mutate(accessToken, account.externalAccountId, 'adGroupAds', [
        {
          create: {
            adGroup: `customers/${account.externalAccountId}/adGroups/${input.adSetId}`,
            ad: {
              finalUrls: [linkUrl],
              urlCustomParameters,
              responsiveSearchAd: {
                headlines: buildHeadlines(headline, primaryText),
                descriptions: buildDescriptions(primaryText, headline),
              },
            },
            status: 'PAUSED',
          },
        },
      ], parsed.developerToken);
      return { id: extractAdCompositeId(results[0]?.resourceName, `customers/${account.externalAccountId}/adGroupAds/`) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async findByTag(secret: string, account: AdWriterAccount, level: AdObjectLevel, tag: string): Promise<AdFoundObject[]> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (parsed.customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    if (!TAG.test(tag)) throw new AdPlatformError('bad_request', 'BAD_TAG');
    const query =
      level === 'campaign'
        ? `SELECT campaign.id, campaign.name FROM campaign WHERE campaign.name LIKE '%${tag}%' LIMIT 101`
        : level === 'ad_set'
          ? `SELECT ad_group.id, ad_group.name FROM ad_group WHERE ad_group.name LIKE '%${tag}%' LIMIT 101`
          : level === 'creative'
            ? `SELECT asset.id, asset.name FROM asset WHERE asset.name LIKE '%${tag}%' LIMIT 101`
            : `SELECT ad_group.id, ad_group_ad.ad.id, ad_group_ad.ad.url_custom_parameters FROM ad_group_ad WHERE ad_group_ad.ad.type = 'RESPONSIVE_SEARCH_AD' AND ad_group.name LIKE '%${tag}%' LIMIT 101`;
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const rows = await this.client.search(accessToken, account.externalAccountId, query, undefined, parsed.developerToken);
      if (rows.length > FIND_BY_TAG_MAX) throw new AdPlatformError('unknown', 'PAGED_ANSWER');
      const found: AdFoundObject[] = [];
      for (const row of rows) {
        if (level === 'campaign') {
          const item = objectOf(row.campaign);
          const id = idString(item.id);
          if (NUMERIC_ID.test(id) && typeof item.name === 'string' && item.name.includes(tag)) found.push({ id, name: item.name });
        } else if (level === 'ad_set') {
          const item = objectOf(row.adGroup);
          const id = idString(item.id);
          if (NUMERIC_ID.test(id) && typeof item.name === 'string' && item.name.includes(tag)) found.push({ id, name: item.name });
        } else if (level === 'creative') {
          const item = objectOf(row.asset);
          const id = idString(item.id);
          if (NUMERIC_ID.test(id) && typeof item.name === 'string' && item.name.includes(tag)) found.push({ id, name: item.name });
        } else {
          const adGroup = objectOf(row.adGroup);
          const ad = objectOf(objectOf(row.adGroupAd).ad);
          const adGroupId = idString(adGroup.id);
          const adId = idString(ad.id);
          if (!NUMERIC_ID.test(adGroupId) || !NUMERIC_ID.test(adId)) continue;
          const params = Array.isArray(ad.urlCustomParameters) ? ad.urlCustomParameters.filter(isRecord) : [];
          let tagParam = '';
          let nameParam = '';
          for (const p of params) {
            if (p.key === 'ludytag' && typeof p.value === 'string') tagParam = p.value;
            if (p.key === 'ludyname' && typeof p.value === 'string') nameParam = p.value;
          }
          if (tagParam === tag || nameParam.includes(tag)) {
            found.push({ id: `${adGroupId}_${adId}`, name: nameParam.includes(tag) ? nameParam : tag });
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
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    const { customerId } = parsed;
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
      const accessToken = await this.client.resolveAccessToken(parsed);
      const results = await this.mutate(accessToken, customerId, resource, [
        { update: { resourceName, status: googleStatus }, updateMask: 'status' },
      ], parsed.developerToken);
      if (typeof results[0]?.resourceName !== 'string' || results[0].resourceName === '') throw new AdPlatformError('unknown', 'NOT_CHANGED');
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }
}
