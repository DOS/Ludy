// SPDX-License-Identifier: AGPL-3.0-only
// The writer of X Ads v12 (ADR-0043, #8085): works with the sealed token of an `xwrite_ads` write connection,
// pinned strictly to https on ads-api.x.com and api.x.com. Every campaign, line item, and promoted tweet created here
// is PAUSED (`entity_status: 'PAUSED'`), set last inside one helper so no caller input can override it. Creatives are
// created as nullcast (`nullcast=true`) promoted-only tweets carrying human-approved copy and link. `setStatus` sets
// only PAUSED or DELETED (for archive); switching an object on lives solely in x-activate.ts (`XAdActivator`).
// Budgets convert via Decimal micros (`xWriteMicros`).
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import { X_ACCOUNT_ID, xAdsHostsOnly } from './x-ads.ts';
import {
  X_WRITE_API_VERSION,
  X_WRITE_PROVIDER,
  X_WRITE_SCOPES,
  XWriteHttpError,
  parseXWriteCompositeId,
  parseXWriteCompositeIdForAccount,
  parseXWriteJson,
  parseXWriteSecret,
  validateXWriteApp,
  xWriteAccessToken,
  xWriteAccountId,
  xWriteBasicAuth,
  xWriteCompositeId,
  xWriteEntityId,
  xWriteError,
  xWriteMicros,
  xWriteRateLimitReset,
  xWriteUtcIso,
  type XWriteClientConfig,
} from './x-write-connector.ts';
import type {
  AdCreateAd,
  AdCreateAdSet,
  AdCreateCampaign,
  AdCreateCreative,
  AdFoundObject,
  AdObjectLevel,
  AdTargeting,
  AdTargetingQuery,
  AdTargetingResolution,
  AdWriter,
  AdWriterAccount,
  AdWriterCapabilities,
  AdWriterRevocation,
  AdWriterVerification,
} from './writer.ts';

const TARGETING_VALUE = /^[A-Za-z0-9_-]{1,64}$/;
const ISO_COUNTRY = /^[A-Z]{2}$/;
const TAG = /^ludy:[0-9a-f]{10}$/;
const MAX_FIND_PAGES = 10;
const FIND_PAGE_SIZE = '200';
const SEARCH_COUNT = '10';

function targetingValueOf(value: unknown): string | null {
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  return TARGETING_VALUE.test(text) ? text : null;
}

const X_OBJECTIVES = {
  traffic: 'WEBSITE_CLICKS',
  engagement: 'ENGAGEMENTS',
} as const;

const LEVEL_PATHS: Readonly<Record<AdObjectLevel, string>> = {
  campaign: 'campaigns',
  ad_set: 'line_items',
  creative: 'tweets',
  ad: 'promoted_tweets',
};

const STATUS_PATHS: Readonly<Record<'campaign' | 'ad_set' | 'ad', string>> = {
  campaign: 'campaigns',
  ad_set: 'line_items',
  ad: 'promoted_tweets',
};

// X Ads API v12 official AGE buckets, ordered by (min asc, max asc).
const X_AGE_BUCKETS: ReadonlyArray<{ min: number; max: number; value: string }> = [
  { min: 18, max: 24, value: 'AGE_18_TO_24' },
  { min: 18, max: 34, value: 'AGE_18_TO_34' },
  { min: 18, max: 49, value: 'AGE_18_TO_49' },
  { min: 18, max: 54, value: 'AGE_18_TO_54' },
  { min: 18, max: Number.POSITIVE_INFINITY, value: 'AGE_OVER_18' },
  { min: 21, max: 34, value: 'AGE_21_TO_34' },
  { min: 21, max: 49, value: 'AGE_21_TO_49' },
  { min: 21, max: 54, value: 'AGE_21_TO_54' },
  { min: 21, max: Number.POSITIVE_INFINITY, value: 'AGE_OVER_21' },
  { min: 25, max: 34, value: 'AGE_25_TO_34' },
  { min: 25, max: 49, value: 'AGE_25_TO_49' },
  { min: 25, max: 54, value: 'AGE_25_TO_54' },
  { min: 25, max: Number.POSITIVE_INFINITY, value: 'AGE_OVER_25' },
  { min: 35, max: 49, value: 'AGE_35_TO_49' },
  { min: 35, max: 54, value: 'AGE_35_TO_54' },
  { min: 35, max: Number.POSITIVE_INFINITY, value: 'AGE_OVER_35' },
  { min: 50, max: Number.POSITIVE_INFINITY, value: 'AGE_OVER_50' },
];

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export type XAdWriterOptions = XWriteClientConfig & {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
};

// Selects the tightest X Ads v12 AGE bucket whose lower bound is never below approved ageMin.
// Fails closed if no valid bucket starts inside [ageMin, ageMax].
export function xAgeBucket(ageMin: number, ageMax: number): string {
  if (!Number.isInteger(ageMin) || !Number.isInteger(ageMax) || ageMin < 18 || ageMin > ageMax) {
    throw new AdPlatformError('bad_request', 'BAD_TARGETING_AGE');
  }
  const eligible = X_AGE_BUCKETS.filter((b) => b.min >= ageMin && b.min <= ageMax);
  if (eligible.length === 0) throw new AdPlatformError('bad_request', 'BAD_TARGETING_AGE');
  const minFloor = eligible[0]?.min as number;
  const atFloor = eligible.filter((b) => b.min === minFloor);
  const covering = atFloor.find((b) => b.max >= ageMax);
  return (covering ?? atFloor[atFloor.length - 1])?.value as string;
}

function buildTargetingBatch(
  lineItemId: string,
  locationValues: readonly string[],
  targeting: AdTargeting,
  ageBucket: string,
): Array<{ operation_type: 'Create'; params: Record<string, string> }> {
  const ops: Array<{ operation_type: 'Create'; params: Record<string, string> }> = [];
  const push = (targeting_type: string, targeting_value: string) => {
    ops.push({
      operation_type: 'Create',
      params: { line_item_id: lineItemId, targeting_type, targeting_value, operator_type: 'EQ' },
    });
  };
  for (const loc of locationValues) push('LOCATION', loc);
  if (targeting.gender === 'male') push('GENDER', '1');
  if (targeting.gender === 'female') push('GENDER', '2');
  push('AGE', ageBucket);
  for (const interest of targeting.interests) {
    if (TARGETING_VALUE.test(interest.id)) push('INTEREST', interest.id);
  }
  return ops;
}

function hasBatchErrors(answer: Record<string, unknown>): boolean {
  if (Array.isArray(answer.operation_errors) && answer.operation_errors.length > 0) return true;
  if (Array.isArray(answer.errors) && answer.errors.length > 0) return true;
  if (Array.isArray(answer.data)) {
    for (const entry of answer.data) {
      if (isRecord(entry) && Array.isArray(entry.errors) && entry.errors.length > 0) return true;
    }
  }
  return false;
}

export class XAdWriter implements AdWriter {
  readonly provider = X_WRITE_PROVIDER;
  readonly capabilities: AdWriterCapabilities = Object.freeze({
    objectives: Object.freeze(Object.keys(X_OBJECTIVES)) as AdWriterCapabilities['objectives'],
    currencies: null,
    media: false,
  });
  private readonly app: XWriteClientConfig;
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(options: XAdWriterOptions) {
    const version = options.version ?? X_WRITE_API_VERSION;
    validateXWriteApp(options, version);
    this.app =
      options.hubBacked === true
        ? {
            hubBacked: true,
            ...(options.clientId !== undefined ? { clientId: options.clientId } : {}),
            ...(options.clientSecret !== undefined ? { clientSecret: options.clientSecret } : {}),
          }
        : { clientId: options.clientId, clientSecret: options.clientSecret };
    this.fetch = xAdsHostsOnly(options.fetch);
    this.version = version;
    this.now = options.now ?? (() => new Date());
  }

  private async request(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    accessToken: string,
    body?: { form?: Record<string, string>; json?: unknown },
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
    };
    let encoded: string | undefined;
    if (body?.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      encoded = new URLSearchParams(body.form).toString();
    } else if (body?.json !== undefined) {
      headers['content-type'] = 'application/json';
      encoded = JSON.stringify(body.json);
    }
    const response = await this.fetch(`https://ads-api.x.com/${this.version}${path}`, {
      method,
      headers,
      ...(encoded !== undefined ? { body: encoded } : {}),
    });
    const rawText = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = parseXWriteJson(rawText);
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) throw new XWriteHttpError(response.status, isRecord(parsed) ? parsed : null, xWriteRateLimitReset(response));
    if (!isRecord(parsed)) throw new AdPlatformError('transient', 'BAD_STREAM');
    return parsed;
  }

  private async revokeSingleToken(token: string, hint: 'refresh_token' | 'access_token', primary: boolean): Promise<'revoked' | 'already_invalid'> {
    if (!this.app.clientId || !this.app.clientSecret) throw new AdPlatformError('transient', 'NOT_REVOKED');
    const response = await this.fetch('https://api.x.com/2/oauth2/revoke', {
      method: 'POST',
      headers: {
        authorization: xWriteBasicAuth({ clientId: this.app.clientId, clientSecret: this.app.clientSecret }),
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({ token, token_type_hint: hint }).toString(),
    });
    const json = (await response.json().catch(() => null)) as unknown;
    const obj = isRecord(json) ? json : null;
    if (!response.ok) {
      if (response.status === 400 && obj?.error === 'invalid_token') {
        if (primary) throw new AdPlatformError('token_expired', 'invalid_token');
        return 'already_invalid';
      }
      throw new XWriteHttpError(response.status, obj, xWriteRateLimitReset(response));
    }
    if (obj?.revoked === true) return 'revoked';
    if (obj?.revoked === false) {
      if (primary) throw new AdPlatformError('unknown', 'NOT_REVOKED');
      return 'already_invalid';
    }
    throw new AdPlatformError('unknown', 'NOT_REVOKED');
  }

  // Verifies the sealed token reaches the X Ads account, is not deleted/rejected, and matches the expected currency.
  async verify(secret: string, account: { externalAccountId: string; currency?: string }): Promise<AdWriterVerification> {
    if (!X_ACCOUNT_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const answer = await this.request('GET', `/accounts/${account.externalAccountId}`, accessToken);
      const data = isRecord(answer.data) ? answer.data : null;
      if (!data || data.deleted === true || xWriteAccountId(data.id) !== account.externalAccountId) {
        throw new AdPlatformError('permission', 'ACCOUNT_NOT_REACHED');
      }
      if (account.currency !== undefined) {
        if (account.currency.trim() === '' || typeof data.currency !== 'string' || data.currency.trim() === '') {
          throw new AdPlatformError('bad_request', 'CURRENCY_UNKNOWN');
        }
        if (data.currency !== account.currency) throw new AdPlatformError('bad_request', 'CURRENCY_MISMATCH');
      }
      const canRunAds = data.approval_status !== 'REJECTED';
      return { canRunAds, scopes: canRunAds ? [...X_WRITE_SCOPES] : [] };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  // Fail-closed token revocation at api.x.com/2/oauth2/revoke: refresh_token must confirm revoked=true;
  // only secondary access_token revocation tolerates already-expired/invalid_token once refresh_token is revoked.
  async revokeToken(secret: string): Promise<AdWriterRevocation> {
    const parsed = parseXWriteSecret(secret);
    try {
      await this.revokeSingleToken(parsed.refreshToken, 'refresh_token', true);
      if (parsed.accessToken) {
        await this.revokeSingleToken(parsed.accessToken, 'access_token', false);
      }
      return { how: 'revoked' };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  // One call site for every pausable object (campaign, line item, promoted tweet): entity_status is forced to PAUSED last.
  private async createPaused(
    accessToken: string,
    accountId: string,
    level: 'campaign' | 'ad_set' | 'ad',
    fields: Record<string, string>,
  ): Promise<{ entityId: string; compositeId: string }> {
    if (!X_ACCOUNT_ID.test(accountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    const form: Record<string, string> = { ...fields, entity_status: 'PAUSED' };
    const answer = await this.request('POST', `/accounts/${accountId}/${LEVEL_PATHS[level]}`, accessToken, { form });
    const data = isRecord(answer.data) ? answer.data : Array.isArray(answer.data) && isRecord(answer.data[0]) ? answer.data[0] : null;
    const entityId = xWriteEntityId(data?.id);
    if (!entityId) throw new AdPlatformError('unknown', 'NO_ID');
    return { entityId, compositeId: xWriteCompositeId(accountId, entityId) };
  }

  private async resolveFundingInstrumentId(accessToken: string, accountId: string, currency: string): Promise<string> {
    const answer = await this.request('GET', `/accounts/${accountId}/funding_instruments?with_deleted=false&count=20`, accessToken);
    if (!Array.isArray(answer.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
    for (const item of answer.data) {
      if (!isRecord(item)) continue;
      if (item.deleted === true || item.able_to_fund !== true || item.entity_status === 'DELETED') continue;
      if (typeof item.currency === 'string' && item.currency !== currency) continue;
      const fiId = xWriteEntityId(item.id);
      if (fiId) return fiId;
    }
    throw new AdPlatformError('bad_request', 'NO_FUNDING_INSTRUMENT');
  }

  private async resolvePromotableUserId(accessToken: string, accountId: string): Promise<string> {
    const answer = await this.request('GET', `/accounts/${accountId}/promotable_users?with_deleted=false&count=20`, accessToken);
    if (!Array.isArray(answer.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
    for (const item of answer.data) {
      if (!isRecord(item) || item.deleted === true) continue;
      const userId = xWriteEntityId(item.user_id);
      if (userId) return userId;
    }
    throw new AdPlatformError('bad_request', 'NO_PROMOTABLE_USER');
  }

  // Resolves location targeting values before line item creation: uses resolved region hashes, or resolves ISO-2 country
  // codes to X opaque location hashes via GET /targeting_criteria/locations?location_type=COUNTRIES. Fails closed if empty.
  private async resolveLocationValues(accessToken: string, targeting: AdTargeting): Promise<string[]> {
    const resolved: string[] = [];
    const seen = new Set<string>();
    if (targeting.regions.length > 0) {
      for (const region of targeting.regions) {
        if (!TARGETING_VALUE.test(region.key)) throw new AdPlatformError('bad_request', 'TARGETING_LOCATION_UNKNOWN');
        if (!seen.has(region.key)) {
          seen.add(region.key);
          resolved.push(region.key);
        }
      }
    } else {
      for (const country of targeting.countries) {
        if (!ISO_COUNTRY.test(country)) throw new AdPlatformError('bad_request', 'TARGETING_LOCATION_UNKNOWN');
        const params = new URLSearchParams({ location_type: 'COUNTRIES', country_code: country, count: SEARCH_COUNT });
        const answer = await this.request('GET', `/targeting_criteria/locations?${params.toString()}`, accessToken);
        const rows = Array.isArray(answer.data) ? answer.data : [];
        const keys = new Set<string>();
        for (const r of rows) {
          if (!isRecord(r) || typeof r.country_code !== 'string' || r.country_code.toUpperCase() !== country.toUpperCase()) continue;
          const tv = targetingValueOf(r.targeting_value);
          if (tv) keys.add(tv);
        }
        if (keys.size !== 1) throw new AdPlatformError('bad_request', 'TARGETING_LOCATION_UNKNOWN');
        const hash = [...keys][0] as string;
        if (!seen.has(hash)) {
          seen.add(hash);
          resolved.push(hash);
        }
      }
    }
    if (resolved.length === 0) throw new AdPlatformError('bad_request', 'TARGETING_LOCATION_REQUIRED');
    return resolved;
  }

  private async listTweetsById(accessToken: string, accountId: string): Promise<Map<string, string>> {
    const tweets = new Map<string, string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_FIND_PAGES; page++) {
      const params = new URLSearchParams({ with_deleted: 'false', count: FIND_PAGE_SIZE });
      if (cursor) params.set('cursor', cursor);
      const answer = await this.request('GET', `/accounts/${accountId}/tweets?${params.toString()}`, accessToken);
      if (!Array.isArray(answer.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
      for (const item of answer.data) {
        if (!isRecord(item) || item.deleted === true) continue;
        const tweetId = xWriteEntityId(item.id_str ?? item.id);
        if (!tweetId || tweets.has(tweetId)) continue;
        const label = typeof item.name === 'string' && item.name ? item.name : typeof item.text === 'string' ? item.text : typeof item.full_text === 'string' ? item.full_text : '';
        tweets.set(tweetId, label);
      }
      const next = typeof answer.next_cursor === 'string' && answer.next_cursor ? answer.next_cursor : undefined;
      if (!next || seenCursors.has(next)) return tweets;
      if (page + 1 >= MAX_FIND_PAGES) throw new AdPlatformError('unknown', 'PAGED_ANSWER');
      seenCursors.add(next);
      cursor = next;
    }
    return tweets;
  }

  async createCampaign(secret: string, account: AdWriterAccount, input: AdCreateCampaign): Promise<{ id: string }> {
    if (!Object.hasOwn(X_OBJECTIVES, input.objective)) throw new AdPlatformError('bad_request', 'OBJECTIVE_UNSUPPORTED');
    if (!X_ACCOUNT_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const fundingInstrumentId = await this.resolveFundingInstrumentId(accessToken, account.externalAccountId, account.currency);
      const created = await this.createPaused(accessToken, account.externalAccountId, 'campaign', {
        name: input.name,
        funding_instrument_id: fundingInstrumentId,
      });
      return { id: created.compositeId };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  async createAdSet(secret: string, account: AdWriterAccount, input: AdCreateAdSet): Promise<{ id: string }> {
    const objective = Object.hasOwn(X_OBJECTIVES, input.objective) ? X_OBJECTIVES[input.objective as keyof typeof X_OBJECTIVES] : undefined;
    if (!objective) throw new AdPlatformError('bad_request', 'OBJECTIVE_UNSUPPORTED');
    const campaign = parseXWriteCompositeIdForAccount(input.campaignId, account.externalAccountId);
    // Exact Decimal micro-currency conversion and age bucket validation before any HTTP call.
    const dailyMicros = xWriteMicros(input.dailyBudget, account.currency);
    const startTime = xWriteUtcIso(input.startTime);
    const endTime = xWriteUtcIso(input.endTime);
    const ageBucket = xAgeBucket(input.targeting.ageMin, input.targeting.ageMax);
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      // Resolve and validate location hashes before creating the line item so untargeted delivery is impossible.
      const locationValues = await this.resolveLocationValues(accessToken, input.targeting);
      const created = await this.createPaused(accessToken, account.externalAccountId, 'ad_set', {
        campaign_id: campaign.entityId,
        name: input.name,
        objective,
        product_type: 'PROMOTED_TWEETS',
        placements: 'ALL_ON_TWITTER',
        bid_strategy: 'AUTO',
        daily_budget_amount_local_micro: dailyMicros,
        start_time: startTime,
        end_time: endTime,
      });
      const targetingOps = buildTargetingBatch(created.entityId, locationValues, input.targeting, ageBucket);
      try {
        const batchAnswer = await this.request('POST', `/batch/accounts/${account.externalAccountId}/targeting_criteria`, accessToken, { json: targetingOps });
        if (hasBatchErrors(batchAnswer)) throw new AdPlatformError('bad_request', 'TARGETING_BATCH_FAILED');
      } catch (batchError) {
        // Best-effort archive the untargeted line item so findByTag on retry can never promote an untargeted line item.
        await this.request('PUT', `/accounts/${account.externalAccountId}/line_items/${created.entityId}`, accessToken, {
          form: { entity_status: 'DELETED' },
        }).catch(() => undefined);
        throw batchError;
      }
      return { id: created.compositeId };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  // Creates a nullcast (promoted-only, never organic) Tweet carrying the human-approved copy and https link.
  async createCreative(secret: string, account: AdWriterAccount, input: AdCreateCreative): Promise<{ id: string }> {
    if (!X_ACCOUNT_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (input.media) throw new AdPlatformError('bad_request', 'MEDIA_UNSUPPORTED');
    let link: URL;
    try {
      link = new URL(input.linkUrl);
    } catch {
      throw new AdPlatformError('bad_request', 'BAD_LINK');
    }
    if (link.protocol !== 'https:' || !link.hostname || link.username !== '' || link.password !== '') {
      throw new AdPlatformError('bad_request', 'BAD_LINK');
    }
    const text = [input.primaryText.trim(), input.headline.trim(), link.toString()].filter(Boolean).join('\n');
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const promotableUserId = await this.resolvePromotableUserId(accessToken, account.externalAccountId);
      const answer = await this.request('POST', `/accounts/${account.externalAccountId}/tweets`, accessToken, {
        form: {
          as_user_id: promotableUserId,
          text,
          nullcast: 'true',
          name: input.name,
        },
      });
      const data = isRecord(answer.data) ? answer.data : null;
      const tweetId = xWriteEntityId(data?.id_str ?? data?.id);
      if (!tweetId) throw new AdPlatformError('unknown', 'NO_ID');
      return { id: xWriteCompositeId(account.externalAccountId, tweetId) };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  // Binds the promoted-only Tweet ID to the paused Line Item via POST /promoted_tweets (entity_status=PAUSED).
  async createAd(secret: string, account: AdWriterAccount, input: AdCreateAd): Promise<{ id: string }> {
    const adSet = parseXWriteCompositeIdForAccount(input.adSetId, account.externalAccountId);
    const creative = parseXWriteCompositeIdForAccount(input.creativeId, account.externalAccountId);
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const created = await this.createPaused(accessToken, account.externalAccountId, 'ad', {
        line_item_id: adSet.entityId,
        tweet_ids: creative.entityId,
      });
      return { id: created.compositeId };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  // Lists objects of a level matching the launch tag (`ludy:<10-hex>`). Paginates up to MAX_FIND_PAGES and fails closed
  // with PAGED_ANSWER if additional pages remain so reconcile never treats a partial list as complete.
  async findByTag(secret: string, account: AdWriterAccount, level: AdObjectLevel, tag: string): Promise<AdFoundObject[]> {
    if (!X_ACCOUNT_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (!TAG.test(tag)) throw new AdPlatformError('bad_request', 'BAD_TAG');
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      if (level === 'creative') {
        const tweets = await this.listTweetsById(accessToken, account.externalAccountId);
        const out: AdFoundObject[] = [];
        for (const [tweetId, label] of tweets) {
          if (label.includes(tag)) out.push({ id: xWriteCompositeId(account.externalAccountId, tweetId), name: label });
        }
        return out;
      }

      if (level === 'ad') {
        const promoted: Array<{ id: string; tweetId: string | null; directName: string }> = [];
        const seenIds = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < MAX_FIND_PAGES; page++) {
          const params = new URLSearchParams({ with_deleted: 'false', count: FIND_PAGE_SIZE });
          if (cursor) params.set('cursor', cursor);
          const answer = await this.request('GET', `/accounts/${account.externalAccountId}/promoted_tweets?${params.toString()}`, accessToken);
          if (!Array.isArray(answer.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
          for (const item of answer.data) {
            if (!isRecord(item) || item.deleted === true) continue;
            const entityId = xWriteEntityId(item.id);
            if (!entityId || seenIds.has(entityId)) continue;
            seenIds.add(entityId);
            const tweetId = xWriteEntityId(item.tweet_id);
            const directName = typeof item.name === 'string' ? item.name : '';
            promoted.push({ id: entityId, tweetId, directName });
          }
          const next = typeof answer.next_cursor === 'string' && answer.next_cursor ? answer.next_cursor : undefined;
          if (!next || seenCursors.has(next)) break;
          if (page + 1 >= MAX_FIND_PAGES) throw new AdPlatformError('unknown', 'PAGED_ANSWER');
          seenCursors.add(next);
          cursor = next;
        }
        const needsTweetLookup = promoted.some((p) => !p.directName && p.tweetId !== null);
        const tweetsById = needsTweetLookup ? await this.listTweetsById(accessToken, account.externalAccountId) : new Map<string, string>();
        const found: AdFoundObject[] = [];
        for (const p of promoted) {
          const derived = p.tweetId ? (tweetsById.get(p.tweetId) ?? '') : '';
          const label = p.directName || derived.replace(/(ludy:[0-9a-f]{10}) creative ([1-3])$/, '$1 ad $2');
          if (label.includes(tag)) found.push({ id: xWriteCompositeId(account.externalAccountId, p.id), name: label });
        }
        return found;
      }

      const found: AdFoundObject[] = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_FIND_PAGES; page++) {
        const params = new URLSearchParams({ with_deleted: 'false', count: FIND_PAGE_SIZE });
        if (cursor) params.set('cursor', cursor);
        const answer = await this.request('GET', `/accounts/${account.externalAccountId}/${LEVEL_PATHS[level]}?${params.toString()}`, accessToken);
        if (!Array.isArray(answer.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
        for (const item of answer.data) {
          if (!isRecord(item) || item.deleted === true) continue;
          const entityId = xWriteEntityId(item.id);
          const name = typeof item.name === 'string' ? item.name : '';
          if (!entityId || !name.includes(tag) || seenIds.has(entityId)) continue;
          seenIds.add(entityId);
          found.push({ id: xWriteCompositeId(account.externalAccountId, entityId), name });
        }
        const next = typeof answer.next_cursor === 'string' && answer.next_cursor ? answer.next_cursor : undefined;
        if (!next || seenCursors.has(next)) return found;
        if (page + 1 >= MAX_FIND_PAGES) throw new AdPlatformError('unknown', 'PAGED_ANSWER');
        seenCursors.add(next);
        cursor = next;
      }
      return found;
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  // Read-only targeting resolution for regions and interests; ambiguous or missing names are returned in `unknown`.
  async resolveTargeting(secret: string, query: AdTargetingQuery): Promise<AdTargetingResolution> {
    const same = (a: unknown, b: string) => typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
    const regions: Array<{ country: string; name: string; key: string }> = [];
    const interests: Array<{ name: string; id: string }> = [];
    const unknown: string[] = [];
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      for (const region of query.regions) {
        const params = new URLSearchParams({ location_type: 'REGIONS', q: region.name, country_code: region.country, count: SEARCH_COUNT });
        const answer = await this.request('GET', `/targeting_criteria/locations?${params.toString()}`, accessToken);
        const rows = Array.isArray(answer.data) ? answer.data : [];
        const keys = new Set<string>();
        for (const r of rows) {
          if (!isRecord(r) || !same(r.name, region.name) || typeof r.country_code !== 'string' || r.country_code.toUpperCase() !== region.country.toUpperCase()) continue;
          const tv = targetingValueOf(r.targeting_value);
          if (tv) keys.add(tv);
        }
        if (keys.size === 1) regions.push({ country: region.country, name: region.name, key: [...keys][0] as string });
        else unknown.push(`${region.name} (${region.country})`);
      }
      for (const name of query.interests) {
        const params = new URLSearchParams({ q: name, count: SEARCH_COUNT });
        const answer = await this.request('GET', `/targeting_criteria/interests?${params.toString()}`, accessToken);
        const rows = Array.isArray(answer.data) ? answer.data : [];
        const ids = new Set<string>();
        for (const r of rows) {
          if (!isRecord(r) || !same(r.name, name)) continue;
          const tv = targetingValueOf(r.targeting_value);
          if (tv) ids.add(tv);
        }
        if (ids.size === 1) interests.push({ name, id: [...ids][0] as string });
        else unknown.push(name);
      }
      return { regions, interests, unknown };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  // Pauses or archives (DELETED on X Ads v12) an object created by this writer. Refuses any other status before any request.
  async setStatus(secret: string, object: { level: AdObjectLevel; id: string }, status: 'paused' | 'archived'): Promise<void> {
    if (object.level !== 'campaign' && object.level !== 'ad_set' && object.level !== 'ad') {
      throw new AdPlatformError('bad_request', 'LEVEL_NOT_SUPPORTED');
    }
    const { accountId, entityId } = parseXWriteCompositeId(object.id);
    const xStatus = status === 'paused' ? 'PAUSED' : status === 'archived' ? 'DELETED' : null;
    if (xStatus === null) throw new AdPlatformError('bad_request', 'STATUS_REFUSED');
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const answer = await this.request('PUT', `/accounts/${accountId}/${STATUS_PATHS[object.level]}/${entityId}`, accessToken, {
        form: { entity_status: xStatus },
      });
      const data = isRecord(answer.data) ? answer.data : null;
      if (xWriteEntityId(data?.id) !== entityId) throw new AdPlatformError('unknown', 'NOT_CHANGED');
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }
}
