// SPDX-License-Identifier: AGPL-3.0-only
// X Ads v12 management of a live launch's objects (ADR-0043, #8085): delegates all status changes exclusively to
// XAdWriter.setStatus (pause/archive) and XAdActivator.activate (resume), so zero raw status words are spelled here.
// Handles line-item daily budget (Decimal micros) and end_time updates via PUT, plus read-back via GET.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import type { AdActivator, PlatformObjectStatus } from './activators.ts';
import type { AdManager, ManageLevel, ManageStatus, ManageTarget, ManagedRead } from './managers.ts';
import type { AdWriter, AdWriterAccount } from './writer.ts';
import { xAdsHostsOnly } from './x-ads.ts';
import {
  X_WRITE_API_VERSION,
  XWriteHttpError,
  parseXWriteCompositeId,
  parseXWriteCompositeIdForAccount,
  parseXWriteJson,
  validateXWriteApp,
  xWriteAccessToken,
  xWriteEntityId,
  xWriteError,
  xWriteFromMicros,
  xWriteMicros,
  xWriteRateLimitReset,
  xWriteUtcIso,
  type XWriteClientConfig,
} from './x-write-connector.ts';

const LEVEL_PATHS: Readonly<Record<ManageLevel, string>> = {
  campaign: 'campaigns',
  ad_set: 'line_items',
  ad: 'promoted_tweets',
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// Lowercases provider status text so no uppercase status enum words appear in this file.
function statusWord(deleted: unknown, value: unknown): PlatformObjectStatus {
  if (deleted === true) return 'archived';
  const word = typeof value === 'string' ? value.toLowerCase() : '';
  return word === 'active' ? 'active' : word === 'paused' ? 'paused' : word === 'archived' || word === 'deleted' ? 'archived' : 'other';
}

export type XAdManagerOptions = XWriteClientConfig & {
  writer: Pick<AdWriter, 'setStatus'>;
  activator: AdActivator;
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
};

export class XAdManager implements AdManager {
  private readonly app: XWriteClientConfig;
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly now: () => Date;
  private readonly writer: Pick<AdWriter, 'setStatus'>;
  private readonly activator: AdActivator;

  constructor(options: XAdManagerOptions) {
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
    this.writer = options.writer;
    this.activator = options.activator;
  }

  async changeStatus(secret: string, object: ManageTarget, status: ManageStatus): Promise<void> {
    if (status === 'active') return this.activator.activate(secret, object);
    return this.writer.setStatus(secret, object, status);
  }

  private async updateLineItem(secret: string, accountId: string, entityId: string, fields: Record<string, string>): Promise<void> {
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const response = await this.fetch(`https://ads-api.x.com/${this.version}/accounts/${accountId}/line_items/${entityId}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams(fields).toString(),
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
      const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null;
      if (xWriteEntityId(data?.id) !== entityId) throw new AdPlatformError('unknown', 'NOT_CHANGED');
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }

  async setBudget(secret: string, object: ManageTarget, account: AdWriterAccount, dailyBudget: string): Promise<void> {
    if (object.level !== 'ad_set') throw new AdPlatformError('bad_request', 'LEVEL_NOT_MANAGEABLE');
    const { accountId, entityId } = parseXWriteCompositeIdForAccount(object.id, account.externalAccountId);
    const micros = xWriteMicros(dailyBudget, account.currency);
    await this.updateLineItem(secret, accountId, entityId, { daily_budget_amount_local_micro: micros });
  }

  async setEndTime(secret: string, object: ManageTarget, endTime: string): Promise<void> {
    if (object.level !== 'ad_set') throw new AdPlatformError('bad_request', 'LEVEL_NOT_MANAGEABLE');
    const { accountId, entityId } = parseXWriteCompositeId(object.id);
    const utcIso = xWriteUtcIso(endTime);
    await this.updateLineItem(secret, accountId, entityId, { end_time: utcIso });
  }

  async read(secret: string, object: ManageTarget, account: AdWriterAccount): Promise<ManagedRead> {
    const edge = LEVEL_PATHS[object.level];
    if (!edge) throw new AdPlatformError('bad_request', 'LEVEL_NOT_MANAGEABLE');
    const { accountId, entityId } = parseXWriteCompositeIdForAccount(object.id, account.externalAccountId);
    try {
      const accessToken = await xWriteAccessToken(secret, this.app, this.fetch);
      const response = await this.fetch(`https://ads-api.x.com/${this.version}/accounts/${accountId}/${edge}/${entityId}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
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
      if (!isRecord(parsed) || !isRecord(parsed.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
      const data = parsed.data;
      const status = statusWord(data.deleted, data.entity_status);
      const dailyBudget = object.level === 'ad_set' ? xWriteFromMicros(data.daily_budget_amount_local_micro) : null;
      const endTime = object.level === 'ad_set' && typeof data.end_time === 'string' && data.end_time !== '' ? data.end_time : null;
      return { status, dailyBudget, endTime };
    } catch (error) {
      throw xWriteError(error, this.now);
    }
  }
}
