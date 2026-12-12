// SPDX-License-Identifier: AGPL-3.0-only
// Google Ads activation of a launch's objects (ADR-0043 points 4 and 5, #8082): separate class from
// `GoogleAdWriter` (`google-write.ts`, which creates paused objects and only pauses or removes them).
// This is the single file in the Google Ads adapter that sets status `ENABLED`, reachable only through
// the frozen `AdActivator` view (`activators.ts`) or `GoogleAdManager.changeStatus`.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import type { ActivateTarget, AdActivator, PlatformObjectStatus } from './activators.ts';
import { googleHostsOnly } from './google.ts';
import {
  GOOGLE_WRITE_API_VERSION,
  GoogleWriteHttpError,
  GoogleWriteReadClient,
  googleWriteError,
  parseGoogleWriteSecret,
  type GoogleWriteClientConfig,
} from './google-write-connector.ts';

const NUMERIC_ID = /^\d{1,20}$/;
const AD_COMPOSITE_ID = /^(\d{1,20})_(\d{1,20})$/;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

function statusOf(value: unknown): PlatformObjectStatus {
  if (value === 'ENABLED') return 'active';
  if (value === 'PAUSED') return 'paused';
  if (value === 'REMOVED') return 'archived';
  return 'other';
}

export type GoogleAdActivatorOptions = GoogleWriteClientConfig & {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
};

export class GoogleAdActivator implements AdActivator {
  private readonly client: GoogleWriteReadClient;
  private readonly fetch: Fetch;
  private readonly developerToken: string;
  private readonly hubBacked: boolean;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(options: GoogleAdActivatorOptions) {
    this.hubBacked = 'hubBacked' in options && options.hubBacked === true;
    this.version = options.version ?? GOOGLE_WRITE_API_VERSION;
    this.developerToken = options.developerToken ?? '';
    this.fetch = googleHostsOnly(options.fetch);
    this.client = new GoogleWriteReadClient(options, options.fetch, this.version);
    this.now = options.now ?? (() => new Date());
  }

  async activate(secret: string, object: ActivateTarget): Promise<void> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    const { customerId } = parsed;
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
      throw new AdPlatformError('bad_request', 'LEVEL_NOT_ACTIVATABLE');
    }
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const devToken = parsed.developerToken ?? this.developerToken;
      const response = await this.fetch(`https://googleads.googleapis.com/${this.version}/customers/${customerId}/${resource}:mutate`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(devToken !== '' ? { 'developer-token': devToken } : {}),
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ operations: [{ update: { resourceName, status: 'ENABLED' }, updateMask: 'status' }] }),
      });
      const json = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) throw new GoogleWriteHttpError(response.status, isRecord(json) ? json : Array.isArray(json) && isRecord(json[0]) ? json[0] : null);
      const first = isRecord(json) && Array.isArray(json.results) && isRecord(json.results[0]) ? json.results[0] : null;
      if (typeof first?.resourceName !== 'string' || first.resourceName === '') throw new AdPlatformError('unknown', 'NOT_CHANGED');
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async readStatus(secret: string, object: ActivateTarget): Promise<{ status: PlatformObjectStatus }> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    const { customerId } = parsed;
    let query: string;
    if (object.level === 'campaign') {
      if (!NUMERIC_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      query = `SELECT campaign.status FROM campaign WHERE campaign.id = ${object.id}`;
    } else if (object.level === 'ad_set') {
      if (!NUMERIC_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      query = `SELECT ad_group.status FROM ad_group WHERE ad_group.id = ${object.id}`;
    } else if (object.level === 'ad') {
      const match = AD_COMPOSITE_ID.exec(object.id);
      if (!match) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      query = `SELECT ad_group_ad.status FROM ad_group_ad WHERE ad_group.id = ${match[1]} AND ad_group_ad.ad.id = ${match[2]}`;
    } else {
      throw new AdPlatformError('bad_request', 'LEVEL_NOT_ACTIVATABLE');
    }
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const rows = await this.client.search(accessToken, customerId, query, undefined, parsed.developerToken);
      if (rows.length === 0) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      const row = rows[0];
      const rawStatus =
        object.level === 'campaign'
          ? objectOf(row?.campaign).status
          : object.level === 'ad_set'
            ? objectOf(row?.adGroup).status
            : objectOf(row?.adGroupAd).status;
      return { status: statusOf(rawStatus) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }
}
