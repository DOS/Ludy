// SPDX-License-Identifier: AGPL-3.0-only
// X Ads v12 activation of a launch's paused objects (ADR-0043 points 4 and 5, #8085): PUT entity_status=ACTIVE on a single
// campaign, line item, or promoted tweet, and GET for reading status back. Isolated from XAdWriter (x-write.ts) so this file
// is the only X Ads source that sends ACTIVE; the activation job reaches it solely through the frozen view of activators.ts.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import type { ActivateLevel, ActivateTarget, AdActivator, PlatformObjectStatus } from './activators.ts';
import { xAdsHostsOnly } from './x-ads.ts';
import {
  X_WRITE_API_VERSION,
  XWriteHttpError,
  parseXWriteCompositeId,
  parseXWriteJson,
  validateXWriteApp,
  xWriteAccessToken,
  xWriteEntityId,
  xWriteError,
  xWriteRateLimitReset,
  type XWriteClientConfig,
} from './x-write-connector.ts';

const LEVEL_PATHS: Readonly<Record<ActivateLevel, string>> = {
  campaign: 'campaigns',
  ad_set: 'line_items',
  ad: 'promoted_tweets',
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const statusOf = (deleted: unknown, value: unknown): PlatformObjectStatus =>
  deleted === true ? 'archived' : value === 'ACTIVE' ? 'active' : value === 'PAUSED' ? 'paused' : value === 'DELETED' ? 'archived' : 'other';

export type XAdActivatorOptions = XWriteClientConfig & {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
};

export class XAdActivator implements AdActivator {
  private readonly app: XWriteClientConfig;
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(options: XAdActivatorOptions) {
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

  private async request(method: 'GET' | 'PUT', path: string, accessToken: string, form?: Record<string, string>): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
    };
    const response = await this.fetch(`https://ads-api.x.com/${this.version}${path}`, {
      method,
      headers,
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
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
    if (!response.ok) throw new XWriteHttpError(response.status, isRecord(json) ? json : null, xWriteRateLimitReset(response));
    if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_STREAM');
    return json;
  }

  async activate(secret: string, object: ActivateTarget): Promise<void> {
    const edge = LEVEL_PATHS[object.level];
    if (!edge) throw new AdPlatformError('bad_request', 'LEVEL_NOT_ACTIVATABLE');
    const { accountId, entityId } = parseXWriteCompositeId(object.id);
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const answer = await this.request('PUT', `/accounts/${accountId}/${edge}/${entityId}`, accessToken, { entity_status: 'ACTIVE' });
      const data = isRecord(answer.data) ? answer.data : null;
      if (xWriteEntityId(data?.id) !== entityId) throw new AdPlatformError('unknown', 'NOT_CHANGED');
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  async readStatus(secret: string, object: ActivateTarget): Promise<{ status: PlatformObjectStatus }> {
    const edge = LEVEL_PATHS[object.level];
    if (!edge) throw new AdPlatformError('bad_request', 'LEVEL_NOT_ACTIVATABLE');
    const { accountId, entityId } = parseXWriteCompositeId(object.id);
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const answer = await this.request('GET', `/accounts/${accountId}/${edge}/${entityId}`, accessToken);
      const data = isRecord(answer.data) ? answer.data : null;
      return { status: statusOf(data?.deleted, data?.entity_status) };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }
}
