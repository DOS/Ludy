// SPDX-License-Identifier: AGPL-3.0-only
// Google Ads read-only object state reader (ADR-0043, #3301, #8082): queries object delivery and
// policy status exclusively through read-only GAQL `POST .../googleAds:searchStream`.
// Never calls any write endpoint; turns platform reasons into short safe lowercase codes only.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import type { AdObjectStateSource, StateTarget } from './state-readers.ts';
import {
  GOOGLE_WRITE_API_VERSION,
  GoogleWriteReadClient,
  googleWriteError,
  parseGoogleWriteSecret,
  type GoogleWriteClientConfig,
} from './google-write-connector.ts';

const NUMERIC_ID = /^\d{1,20}$/;
const AD_COMPOSITE_ID = /^(\d{1,20})_(\d{1,20})$/;
const UPPER_STATUS = /^[A-Z_]{1,40}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const slug = (text: string, max: number): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max);

function reasonCode(reasons: unknown, approvalStatus: unknown): string | null {
  if (Array.isArray(reasons)) {
    for (const item of reasons) {
      if (typeof item === 'string') {
        const code = slug(item, 60);
        if (code !== '') return code;
      }
    }
  }
  if (typeof approvalStatus === 'string') {
    if (approvalStatus === 'UNDER_REVIEW') return 'in_review';
    if (approvalStatus === 'DISAPPROVED' || approvalStatus === 'AREA_OF_INTEREST_ONLY') {
      const code = slug(approvalStatus, 60);
      if (code !== '') return code;
    }
  }
  return null;
}

function effectiveStatus(primaryStatus: unknown, baseStatus: unknown, approvalStatus: unknown): string | null {
  if (approvalStatus === 'DISAPPROVED') return 'DISAPPROVED';
  if (approvalStatus === 'UNDER_REVIEW') return 'PENDING_REVIEW';
  const candidate = typeof primaryStatus === 'string' && primaryStatus !== '' && primaryStatus !== 'UNKNOWN' && primaryStatus !== 'UNSPECIFIED'
    ? primaryStatus
    : typeof baseStatus === 'string'
      ? baseStatus
      : '';
  return UPPER_STATUS.test(candidate) ? candidate : null;
}

export type GoogleAdStateReaderOptions = GoogleWriteClientConfig & {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
};

export class GoogleAdStateReader implements AdObjectStateSource {
  private readonly client: GoogleWriteReadClient;
  private readonly hubBacked: boolean;
  private readonly now: () => Date;

  constructor(options: GoogleAdStateReaderOptions) {
    this.hubBacked = 'hubBacked' in options && options.hubBacked === true;
    this.client = new GoogleWriteReadClient(options, options.fetch, options.version ?? GOOGLE_WRITE_API_VERSION);
    this.now = options.now ?? (() => new Date());
  }

  async readState(secret: string, object: StateTarget, signal?: AbortSignal): Promise<{ status: string; reason: string | null } | null> {
    if (signal?.aborted) throw new AdPlatformError('transient', 'TIMEOUT');
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    const { customerId } = parsed;
    let query: string;
    if (object.level === 'campaign') {
      if (!NUMERIC_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      query = `SELECT campaign.id, campaign.status, campaign.primary_status, campaign.primary_status_reasons FROM campaign WHERE campaign.id = ${object.id}`;
    } else if (object.level === 'ad_set') {
      if (!NUMERIC_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      query = `SELECT ad_group.id, ad_group.status, ad_group.primary_status, ad_group.primary_status_reasons FROM ad_group WHERE ad_group.id = ${object.id}`;
    } else if (object.level === 'ad') {
      const match = AD_COMPOSITE_ID.exec(object.id);
      if (!match) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      query = `SELECT ad_group_ad.ad.id, ad_group_ad.status, ad_group_ad.primary_status, ad_group_ad.primary_status_reasons, ad_group_ad.policy_summary.approval_status FROM ad_group_ad WHERE ad_group.id = ${match[1]} AND ad_group_ad.ad.id = ${match[2]}`;
    } else {
      throw new AdPlatformError('bad_request', 'LEVEL_NOT_READABLE');
    }
    try {
      const accessToken = await this.client.resolveAccessToken(parsed, signal);
      const rows = await this.client.search(accessToken, customerId, query, signal, parsed.developerToken);
      if (rows.length === 0) return null;
      const row = rows[0];
      if (object.level === 'campaign') {
        const c = objectOf(row?.campaign);
        const status = effectiveStatus(c.primaryStatus, c.status, undefined);
        if (status === null) throw new AdPlatformError('unknown', 'NO_STATUS');
        return { status, reason: reasonCode(c.primaryStatusReasons, undefined) };
      }
      if (object.level === 'ad_set') {
        const g = objectOf(row?.adGroup);
        const status = effectiveStatus(g.primaryStatus, g.status, undefined);
        if (status === null) throw new AdPlatformError('unknown', 'NO_STATUS');
        return { status, reason: reasonCode(g.primaryStatusReasons, undefined) };
      }
      const a = objectOf(row?.adGroupAd);
      const approval = objectOf(a.policySummary).approvalStatus;
      const status = effectiveStatus(a.primaryStatus, a.status, approval);
      if (status === null) throw new AdPlatformError('unknown', 'NO_STATUS');
      return { status, reason: reasonCode(a.primaryStatusReasons, approval) };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }
}
