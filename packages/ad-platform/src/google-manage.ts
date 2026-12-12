// SPDX-License-Identifier: AGPL-3.0-only
// Google Ads management of a live launch's objects (ADR-0043, #3835, #8082): delegates every status
// change exclusively to `writer.setStatus` and `activator.activate` so no raw platform status word
// appears in this file. Budget and end-date updates target the campaign budget / campaign linked to
// the ad group, using exact Decimal micro-unit conversion.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import type { AdActivator } from './activators.ts';
import type { AdManager, ManageStatus, ManageTarget, ManagedRead } from './managers.ts';
import { GOOGLE_CUSTOMER_ID, googleHostsOnly } from './google.ts';
import {
  GOOGLE_WRITE_API_VERSION,
  GoogleWriteHttpError,
  GoogleWriteReadClient,
  googleAmountToMicros,
  googleMicrosToAmount,
  googleWriteError,
  parseGoogleWriteSecret,
  type GoogleWriteClientConfig,
} from './google-write-connector.ts';
import type { AdWriter, AdWriterAccount } from './writer.ts';

const NUMERIC_ID = /^\d{1,20}$/;
const AD_COMPOSITE_ID = /^(\d{1,20})_(\d{1,20})$/;
const ISO_DATETIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[+-]\d{2}:?\d{2}|Z)$/;
const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

function shiftCalendarDay(day: string, delta: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) throw new AdPlatformError('bad_request', 'TIME_INVALID');
  return new Date(ms + delta * 86_400_000).toISOString().slice(0, 10);
}

// Formats the midnight of the day after Google's inclusive `end_date` in the customer's IANA time zone
// (matching Ludy's `zonedMidnight` / `sameInstant` convention).
function endDateToExclusiveIso(endDate: string, timeZone: string | null): string | null {
  if (!CALENDAR_DAY.test(endDate)) return null;
  const nextDay = shiftCalendarDay(endDate, 1);
  if (!timeZone) return `${nextDay}T00:00:00+0000`;
  try {
    const probe = Date.parse(`${nextDay}T00:00:00Z`);
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(new Date(probe));
    const offsetText = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(offsetText);
    const offset = match ? `${match[1]}${match[2]}${match[3]}` : '+0000';
    return `${nextDay}T00:00:00${offset}`;
  } catch {
    return `${nextDay}T00:00:00+0000`;
  }
}

function validTargetId(object: ManageTarget): boolean {
  if (object.level === 'ad') return AD_COMPOSITE_ID.test(object.id);
  return NUMERIC_ID.test(object.id);
}

export type GoogleAdManagerOptions = GoogleWriteClientConfig & {
  writer: Pick<AdWriter, 'setStatus'>;
  activator: AdActivator;
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
};

export class GoogleAdManager implements AdManager {
  private readonly client: GoogleWriteReadClient;
  private readonly fetch: Fetch;
  private readonly developerToken: string;
  private readonly hubBacked: boolean;
  private readonly version: string;
  private readonly now: () => Date;
  private readonly writer: Pick<AdWriter, 'setStatus'>;
  private readonly activator: AdActivator;

  constructor(options: GoogleAdManagerOptions) {
    this.hubBacked = 'hubBacked' in options && options.hubBacked === true;
    this.version = options.version ?? GOOGLE_WRITE_API_VERSION;
    this.developerToken = options.developerToken ?? '';
    this.fetch = googleHostsOnly(options.fetch);
    this.client = new GoogleWriteReadClient(options, options.fetch, this.version);
    this.now = options.now ?? (() => new Date());
    this.writer = options.writer;
    this.activator = options.activator;
  }

  private async mutate(accessToken: string, customerId: string, resource: string, operations: unknown[], developerToken?: string): Promise<void> {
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
    const first = isRecord(json) && Array.isArray(json.results) && isRecord(json.results[0]) ? json.results[0] : null;
    if (typeof first?.resourceName !== 'string' || first.resourceName === '') throw new AdPlatformError('unknown', 'NOT_CHANGED');
  }

  async changeStatus(secret: string, object: ManageTarget, status: ManageStatus): Promise<void> {
    if (status === 'active') return this.activator.activate(secret, object);
    return this.writer.setStatus(secret, object, status);
  }

  async setBudget(secret: string, object: ManageTarget, account: AdWriterAccount, dailyBudget: string): Promise<void> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    const { customerId } = parsed;
    if (object.level !== 'ad_set') throw new AdPlatformError('bad_request', 'LEVEL_NOT_MANAGEABLE');
    if (!NUMERIC_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    const amountMicros = googleAmountToMicros(dailyBudget, account.currency);
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const rows = await this.client.search(
        accessToken,
        customerId,
        `SELECT ad_group.id, campaign.campaign_budget FROM ad_group WHERE ad_group.id = ${object.id}`,
        undefined,
        parsed.developerToken,
      );
      const budgetResourceName = objectOf(rows[0]?.campaign).campaignBudget;
      if (typeof budgetResourceName !== 'string' || !budgetResourceName.startsWith(`customers/${customerId}/campaignBudgets/`)) {
        throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      }
      await this.mutate(accessToken, customerId, 'campaignBudgets', [
        { update: { resourceName: budgetResourceName, amountMicros }, updateMask: 'amountMicros' },
      ], parsed.developerToken);
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async setEndTime(secret: string, object: ManageTarget, endTime: string): Promise<void> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    const { customerId } = parsed;
    if (object.level !== 'ad_set') throw new AdPlatformError('bad_request', 'LEVEL_NOT_MANAGEABLE');
    if (!NUMERIC_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    const match = ISO_DATETIME.exec(endTime);
    if (!match) throw new AdPlatformError('bad_request', 'TIME_INVALID');
    const endDate = shiftCalendarDay(match[1] as string, -1);
    const endDateTime = `${endDate} 23:59:59`;
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const rows = await this.client.search(
        accessToken,
        customerId,
        `SELECT ad_group.id, campaign.resource_name FROM ad_group WHERE ad_group.id = ${object.id}`,
        undefined,
        parsed.developerToken,
      );
      const campaignResourceName = objectOf(rows[0]?.campaign).resourceName;
      if (typeof campaignResourceName !== 'string' || !campaignResourceName.startsWith(`customers/${customerId}/campaigns/`)) {
        throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      }
      await this.mutate(accessToken, customerId, 'campaigns', [
        { update: { resourceName: campaignResourceName, endDateTime }, updateMask: 'endDateTime' },
      ], parsed.developerToken);
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }

  async read(secret: string, object: ManageTarget, account: AdWriterAccount): Promise<ManagedRead> {
    const parsed = parseGoogleWriteSecret(secret, this.hubBacked);
    const { customerId } = parsed;
    if (!validTargetId(object)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    if (!GOOGLE_CUSTOMER_ID.test(account.externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    if (customerId !== account.externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
    const { status } = await this.activator.readStatus(secret, object);
    if (object.level !== 'ad_set') return { status, dailyBudget: null, endTime: null };
    try {
      const accessToken = await this.client.resolveAccessToken(parsed);
      const rows = await this.client.search(
        accessToken,
        customerId,
        `SELECT ad_group.id, campaign.end_date_time, campaign_budget.amount_micros, customer.time_zone FROM ad_group WHERE ad_group.id = ${object.id}`,
        undefined,
        parsed.developerToken,
      );
      if (rows.length === 0) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
      const row = rows[0];
      const micros = objectOf(row?.campaignBudget).amountMicros;
      const dailyBudget = (typeof micros === 'string' && micros !== '') || typeof micros === 'number' ? googleMicrosToAmount(micros, account.currency) : null;
      const rawEndDateTime = objectOf(row?.campaign).endDateTime;
      const rawEndDay = typeof rawEndDateTime === 'string' ? rawEndDateTime.slice(0, 10) : '';
      const tz = objectOf(row?.customer).timeZone;
      const endTime = rawEndDay !== '' ? endDateToExclusiveIso(rawEndDay, typeof tz === 'string' ? tz : null) : null;
      return { status, dailyBudget, endTime };
    } catch (error) {
      throw googleWriteError(error, this.now);
    }
  }
}
