// SPDX-License-Identifier: AGPL-3.0-only
// X Ads v12 read-only object state reader (#8085): reads entity_status, approval_status, and reasons_not_servable
// via GET endpoints on ads-api.x.com. Never sends any write or mutation request. Tainted platform strings are
// reduced strictly to known uppercase enum codes or fixed fallback codes (never raw provider prose).
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import { readStatesWith, type AdObjectStateSource, type AdStateReader, type StateLevel, type StateReadResult, type StateTarget } from './state-readers.ts';
import { xAdsHostsOnly } from './x-ads.ts';
import {
  X_WRITE_API_VERSION,
  XWriteHttpError,
  parseXWriteCompositeId,
  parseXWriteJson,
  validateXWriteApp,
  xWriteAccessToken,
  xWriteError,
  xWriteRateLimitReset,
  type XWriteClientConfig,
} from './x-write-connector.ts';

const LEVEL_PATHS: Readonly<Record<StateLevel, string>> = {
  campaign: 'campaigns',
  ad_set: 'line_items',
  ad: 'promoted_tweets',
};

const VALID_STATUS = /^[A-Z_]{1,40}$/;
// Only strict uppercase enum codes from X Ads are prefixed and kept; arbitrary tainted prose falls back to a fixed code.
const STRICT_REASON_ENUM = /^[A-Z0-9_]{1,50}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// Maps X Ads approval_status and reasons_not_servable to a safe short code without keeping arbitrary prose.
export function xReasonOf(data: { approval_status?: unknown; reasons_not_servable?: unknown }): string | null {
  let sawUnrecognizedReason = false;
  if (Array.isArray(data.reasons_not_servable)) {
    for (const raw of data.reasons_not_servable) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (trimmed === '') continue;
      if (STRICT_REASON_ENUM.test(trimmed)) return `x_${trimmed.toLowerCase()}`;
      sawUnrecognizedReason = true;
    }
  }
  if (data.approval_status === 'REJECTED') return 'disapproved';
  if (data.approval_status === 'UNDER_REVIEW') return 'in_review';
  if (sawUnrecognizedReason) return 'not_servable';
  return null;
}

export type XAdStateReaderOptions = XWriteClientConfig & {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
};

export class XAdStateReader implements AdObjectStateSource, AdStateReader {
  private readonly app: XWriteClientConfig;
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(options: XAdStateReaderOptions) {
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

  async readState(secret: string, object: StateTarget, signal?: AbortSignal): Promise<{ status: string; reason: string | null } | null> {
    const edge = LEVEL_PATHS[object.level];
    if (!edge) throw new AdPlatformError('bad_request', 'LEVEL_NOT_READABLE');
    const { accountId, entityId } = parseXWriteCompositeId(object.id);
    if (signal?.aborted) throw new AdPlatformError('transient', 'TIMEOUT');
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch, signal);
      if (signal?.aborted) throw new AdPlatformError('transient', 'TIMEOUT');
      const response = await this.fetch(`https://ads-api.x.com/${this.version}/accounts/${accountId}/${edge}/${entityId}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        ...(signal ? { signal } : {}),
      });
      const rawText = await response.text().catch(() => '');
      let json: unknown = null;
      if (rawText) {
        try {
          json = parseXWriteJson(rawText);
        } catch {
          json = null;
        }
      }
      if (response.status === 404) return null;
      if (!response.ok) throw new XWriteHttpError(response.status, isRecord(json) ? json : null, xWriteRateLimitReset(response));
      if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_STREAM');
      const data = isRecord(json.data) ? json.data : null;
      if (!data || data.deleted === true) return null;
      const rawStatus = typeof data.entity_status === 'string' ? data.entity_status : '';
      if (!VALID_STATUS.test(rawStatus)) throw new AdPlatformError('unknown', 'NO_STATUS');
      return { status: rawStatus, reason: xReasonOf(data) };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  readStates(secret: string, objects: readonly StateTarget[], signal?: AbortSignal): Promise<StateReadResult> {
    return readStatesWith(this, secret, objects, signal);
  }
}
