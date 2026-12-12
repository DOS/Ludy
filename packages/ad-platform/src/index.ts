// SPDX-License-Identifier: AGPL-3.0-only
// Ad platforms (ADR-0040 point 3, plan docs/plan/ads.md section 5): the adapters behind the ads module. A connection and
// its sealed credential live in the kernel's channel layer (ADR-0025), one connection per ad account; a platform knows
// how to say which account a credential reaches and how to read an account's daily spend and results over a window.
// Read-only by design: the interface has no capability that creates or changes anything on the platform, and an
// adapter for a platform that also offers writes implements none of them. Each adapter declares the hosts its fetch is
// bound to (the offline sandbox reaches none); a real adapter builds its fetch with `allowlistedFetch` of
// @ludy/channel, which this package does not copy.
import { createHash, randomBytes } from 'node:crypto';

import { GoogleAdsPlatform } from './google.ts';
import { LinkedInAdsPlatform } from './linkedin-ads.ts';
import { MetaAdsPlatform } from './meta.ts';
import { withOAuthHubPlatform, type OAuthHubAdapterOption } from './oauth-hub-adapters.ts';
import { TikTokAdsPlatform } from './tiktok.ts';
import { XAdsPlatform } from './x-ads.ts';

export * from './meta.ts';
export * from './google.ts';
export * from './linkedin-ads.ts';
export * from './tiktok.ts';
export * from './x-ads.ts';
// Running ads (ADR-0043, W0b): the write connection's login and the writer. Their provider ids (`metawrite_ads`,
// `sandboxwrite_ads`) are not ad platforms of the readers' registry below: AD_PLATFORM_PROVIDERS, isAdPlatformProvider and
// adPlatforms() never see them.
export * from './meta-write-connector.ts';
export * from './meta-write.ts';
export * from './google-write-connector.ts';
export * from './google-write.ts';
export * from './tiktok-write-connector.ts';
export * from './tiktok-write.ts';
export * from './x-write-connector.ts';
export * from './x-write.ts';
export * from './x-activate.ts';
export * from './x-state.ts';
export * from './x-manage.ts';
export * from './sandbox-write.ts';
export * from './revokers.ts';
export * from './pausers.ts';
export * from './activators.ts';
export * from './managers.ts';
export * from './sandbox-manage.ts';
export * from './sandbox-activate.ts';
export * from './state-readers.ts';
export * from './sandbox-state.ts';
export * from './launch-writers.ts';
export * from './writer.ts';
export * from './oauth-hub.ts';
export * from './oauth-hub-connector.ts';
export * from './oauth-hub-adapters.ts';

// The provider ids a channel connection of an ad account names. `sandbox_ads` is the offline sandbox, `meta_ads` is Meta
// (plan slice A2); `google_ads`, `linkedin_ads`, `tiktok_ads` and `x_ads` join alongside it.
export const AD_PLATFORM_PROVIDERS = ['sandbox_ads', 'meta_ads', 'google_ads', 'linkedin_ads', 'tiktok_ads', 'x_ads'] as const;
export type AdPlatformId = (typeof AD_PLATFORM_PROVIDERS)[number];

export function isAdPlatformProvider(value: string): value is AdPlatformId {
  return (AD_PLATFORM_PROVIDERS as readonly string[]).includes(value);
}

// What a platform declares about itself, as static data: the days after which a figure no longer changes (Meta's
// Insights stop changing after 28 days, plan section 5.2), and the action types an owner may pick as "a result".
export interface AdPlatformCapabilities {
  // A day is settled once it is more than this many days before today in the account's time zone.
  revisionDays: number;
  // The keys of a row's `results` the screens offer as a result.
  resultKinds: readonly string[];
}

// The ad account a credential reaches, as the platform names it: its currency (ISO 4217) and the IANA time zone whose
// midnight bounds its days.
export interface AdPlatformAccount {
  externalAccountId: string;
  displayName: string;
  currency: string;
  timeZone: string;
}

// One day of one object (the account, or a campaign) as the platform reports it, in the account's currency and time
// zone. Money is a decimal string, counts are whole numbers. `reach` is the platform's count of people for that day and
// is not additive: absent when the platform gives none. `results` maps an action type to its count as a decimal string.
export interface AdDailyRow {
  level: 'account' | 'campaign';
  externalObjectId: string;
  objectName: string;
  day: string;
  spend: string;
  impressions: number;
  clicks: number;
  reach: number | null;
  results: Readonly<Record<string, string>>;
}

// Why a read failed, as the channel layer types an error (ADR-0025): a refused token, a missing permission, a request the
// platform rejects, a rate limit (with the time to try again), a passing failure, or one nobody classified. The code is the
// platform's own code, never its message (a message may carry a token or a name).
export type AdPlatformErrorKind = 'token_expired' | 'permission' | 'bad_request' | 'rate_limited' | 'transient' | 'unknown';
export class AdPlatformError extends Error {
  readonly kind: AdPlatformErrorKind;
  readonly code: string | undefined;
  readonly retryAt: Date | undefined;
  constructor(kind: AdPlatformErrorKind, code?: string, retryAt?: Date) {
    super(`ad platform error: ${kind}${code ? ` ${code}` : ''}`);
    this.name = 'AdPlatformError';
    this.kind = kind;
    this.code = code;
    this.retryAt = retryAt;
  }
}

// A connected login: the account id the channel connection is keyed by, its name, and the secret the kernel seals.
// `secret` never leaves the server: the caller seals it with the credential broker and drops it.
export interface AdPlatformLogin {
  provider: AdPlatformId;
  externalAccountId: string;
  displayName: string;
  secret: string;
}

// One monthly billing invoice or credit memo issued by an ad platform (Ads slice D, #6735).
export interface AdPlatformInvoice {
  externalInvoiceId: string;
  month: string;
  issueDate: string | null;
  dueDate: string | null;
  amount: string;
  currency: string;
  invoiceType: 'invoice' | 'credit_memo';
  pdfUrl: string | null;
}

export interface AdPlatform {
  readonly id: AdPlatformId;
  // The hosts this adapter's fetch is bound to.
  readonly hosts: readonly string[];
  readonly capabilities: AdPlatformCapabilities;
  // The ad accounts the credential reaches (or the one account named, when the caller already knows its id).
  accounts(secret: string, externalAccountId?: string): Promise<AdPlatformAccount[]>;
  // The daily rows of an account for the days from `from` to `to`, both included (YYYY-MM-DD, in the account's time
  // zone). Days after today are never reported. Account rows and campaign rows come together.
  readDaily(secret: string, externalAccountId: string, range: { from: string; to: string }): Promise<AdDailyRow[]>;
  // Optional: monthly billing invoices issued by the platform for an account (e.g. Google Ads ListInvoices).
  listInvoices?(secret: string, externalAccountId: string, range: { fromMonth: string; toMonth: string }): Promise<AdPlatformInvoice[]>;
}

// The adapters this deployment offers, by provider id: the sandbox when it is on (ADS_SANDBOX), Meta when the deployment
// has its app (CHANNEL_META_ADS_APP_ID and _SECRET). A real adapter is built here with its own fetch bound to its hosts.
export function adPlatforms(options: {
  sandbox: boolean;
  now?: () => Date;
  meta?: { appSecret: string; graphVersion?: string };
  google?: { clientId: string; clientSecret: string };
  linkedin?: { clientId: string; clientSecret: string; version?: string };
  tiktok?: boolean | { appId?: string; appSecret?: string; version?: string };
  x?: { clientId: string; clientSecret: string };
  oauthHub?: OAuthHubAdapterOption;
}): Readonly<Record<string, AdPlatform>> {
  const out: Record<string, AdPlatform> = {};
  if (options.sandbox) out.sandbox_ads = sandboxAdPlatform(options.now);
  if (options.meta) out.meta_ads = new MetaAdsPlatform({ ...options.meta, ...(options.now ? { now: options.now } : {}) });
  if (options.google) out.google_ads = new GoogleAdsPlatform({ ...options.google, ...(options.now ? { now: options.now } : {}) });
  if (options.linkedin) out.linkedin_ads = new LinkedInAdsPlatform({ ...options.linkedin, ...(options.now ? { now: options.now } : {}) });
  if (options.tiktok) {
    const version = typeof options.tiktok === 'object' ? options.tiktok.version : undefined;
    out.tiktok_ads = new TikTokAdsPlatform({ ...(version ? { version } : {}), ...(options.now ? { now: options.now } : {}) });
  }
  if (options.x) out.x_ads = new XAdsPlatform({ ...options.x, ...(options.now ? { now: options.now } : {}) });
  if (options.oauthHub) {
    const hub = options.oauthHub;
    const hubSet = new Set<string>(hub.providers);
    const nowOpt = options.now ? { now: options.now } : {};
    if (hubSet.has('meta_ads')) {
      const hubMeta = new MetaAdsPlatform({ appSecret: '', ...(hub.graphVersion ? { graphVersion: hub.graphVersion } : {}), ...nowOpt });
      out.meta_ads = withOAuthHubPlatform(out.meta_ads ?? hubMeta, hub.client, 'meta_ads', hubMeta);
    }
    if (hubSet.has('google_ads')) {
      const hubGoogle = new GoogleAdsPlatform({ hubBacked: true, ...nowOpt });
      out.google_ads = withOAuthHubPlatform(out.google_ads ?? hubGoogle, hub.client, 'google_ads', hubGoogle);
    }
    if (hubSet.has('linkedin_ads')) {
      const hubLinkedIn = new LinkedInAdsPlatform({ hubBacked: true, ...nowOpt });
      out.linkedin_ads = withOAuthHubPlatform(out.linkedin_ads ?? hubLinkedIn, hub.client, 'linkedin_ads', hubLinkedIn);
    }
    if (hubSet.has('tiktok_ads')) {
      const hubTikTok = out.tiktok_ads ?? new TikTokAdsPlatform(nowOpt);
      out.tiktok_ads = withOAuthHubPlatform(hubTikTok, hub.client, 'tiktok_ads', hubTikTok);
    }
    if (hubSet.has('x_ads')) {
      const hubX = new XAdsPlatform({ hubBacked: true, ...nowOpt });
      out.x_ads = withOAuthHubPlatform(out.x_ads ?? hubX, hub.client, 'x_ads', hubX);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// The offline sandbox. No network, so the connect and sync flow runs on a laptop and in tests. Its secret is random and
// sealed like any other, so the credential path is exercised end to end. Each login is one ad account in VND (time zone
// of Ho Chi Minh City) or USD (Los Angeles), so the screens meet both a whole-dong figure and cents, and two time zones.
// For a day it reports the same figures every time it is asked, except inside the revision window, where the figure
// drifts with the minute of the hour, as a real platform's recent days change (plan section 5.2).
export const SANDBOX_CURRENCIES = ['VND', 'USD'] as const;
export type SandboxCurrency = (typeof SANDBOX_CURRENCIES)[number];
const SANDBOX_TIME_ZONES: Readonly<Record<SandboxCurrency, string>> = { VND: 'Asia/Ho_Chi_Minh', USD: 'America/Los_Angeles' };
const SANDBOX_CAPABILITIES: AdPlatformCapabilities = { revisionDays: 3, resultKinds: ['purchase', 'lead'] };
const SANDBOX_CAMPAIGNS: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'sbx-camp-1', name: 'Khuyến mãi mùa hè' },
  { id: 'sbx-camp-2', name: 'Nhận diện thương hiệu' },
  { id: 'sbx-camp-3', name: 'Tin nhắn Messenger' },
];
// The most days one read covers, and the first day a sandbox account has any figure.
const SANDBOX_MAX_DAYS = 93;
const SANDBOX_FIRST_DAY = '2025-01-01';
const SECRET = /^sbx_[A-Za-z0-9_-]{43}$/;
const KEY = /^[A-Za-z0-9-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const SANDBOX_FIRST_MONTH = '2025-01';
const SANDBOX_MAX_INVOICE_MONTHS = 14;
const DAY_MS = 86_400_000;

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + delta;
  return `${String(Math.floor(idx / 12)).padStart(4, '0')}-${String((idx % 12) + 1).padStart(2, '0')}`;
}

function nextMonth(month: string): string {
  return shiftMonth(month, 1);
}

const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// Today in a time zone, as YYYY-MM-DD.
function todayIn(timeZone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

interface SandboxSecret {
  accessToken: string;
  currency: SandboxCurrency;
  // What the account id derives from: a caller's key (a retry of one connect is the same account) or a random one.
  key: string;
}

function parseSecret(secret: string): SandboxSecret {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new Error('sandbox ad platform: invalid secret');
  }
  const { accessToken, currency, key } = (parsed ?? {}) as { accessToken?: unknown; currency?: unknown; key?: unknown };
  if (typeof accessToken !== 'string' || !SECRET.test(accessToken) || !(SANDBOX_CURRENCIES as readonly unknown[]).includes(currency) || typeof key !== 'string' || !KEY.test(key)) {
    throw new Error('sandbox ad platform: invalid secret');
  }
  return { accessToken, currency: currency as SandboxCurrency, key };
}

const accountIdOf = (key: string) => `sbxads-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;

// A whole amount of the currency's smallest unit as a decimal string: dong, or cents with two decimals.
function money(units: number, currency: SandboxCurrency): string {
  if (currency === 'VND') return String(units);
  return `${Math.floor(units / 100)}.${String(units % 100).padStart(2, '0')}`;
}

export function sandboxAdPlatform(now: () => Date = () => new Date()): AdPlatform & { connect(input: { displayName: string; currency?: SandboxCurrency; key?: string }): AdPlatformLogin } {
  return {
    id: 'sandbox_ads',
    hosts: [],
    capabilities: SANDBOX_CAPABILITIES,
    connect({ displayName, currency = 'VND', key = randomBytes(16).toString('hex') }): AdPlatformLogin {
      if (!(SANDBOX_CURRENCIES as readonly string[]).includes(currency)) throw new Error('sandbox ad platform: unknown currency');
      if (!KEY.test(key)) throw new Error('sandbox ad platform: invalid key');
      const accessToken = `sbx_${randomBytes(32).toString('base64url')}`;
      const secret = JSON.stringify({ accessToken, currency, key } satisfies SandboxSecret);
      // Keyed by a key of the caller's, or a random one: a retry of one connect is the same account, any other is a new one.
      return { provider: 'sandbox_ads', externalAccountId: accountIdOf(key), displayName, secret };
    },
    async accounts(secret: string): Promise<AdPlatformAccount[]> {
      const { currency, key } = parseSecret(secret);
      return [{ externalAccountId: accountIdOf(key), displayName: `Sandbox ads ${currency}`, currency, timeZone: SANDBOX_TIME_ZONES[currency] }];
    },
    async readDaily(secret: string, externalAccountId: string, range: { from: string; to: string }): Promise<AdDailyRow[]> {
      const { accessToken, currency, key } = parseSecret(secret);
      if (externalAccountId !== accountIdOf(key)) throw new Error('sandbox ad platform: unknown account');
      if (!DAY.test(range.from) || !DAY.test(range.to) || Number.isNaN(dayMs(range.from)) || Number.isNaN(dayMs(range.to)) || range.from > range.to) {
        throw new Error('sandbox ad platform: invalid range');
      }
      if ((dayMs(range.to) - dayMs(range.from)) / DAY_MS >= SANDBOX_MAX_DAYS) throw new Error('sandbox ad platform: range too long');
      const at = now();
      const today = todayIn(SANDBOX_TIME_ZONES[currency], at);
      // Inside the revision window a figure drifts with the minute, up to four small steps, so it is read again.
      const drift = (at.getUTCMinutes() % 5) * (currency === 'VND' ? 1000 : 10);
      const unsettledFrom = isoDay(dayMs(today) - SANDBOX_CAPABILITIES.revisionDays * DAY_MS);
      const last = range.to < today ? range.to : today;
      const first = range.from > SANDBOX_FIRST_DAY ? range.from : SANDBOX_FIRST_DAY;
      const rows: AdDailyRow[] = [];
      for (let ms = dayMs(first); ms <= dayMs(last); ms += DAY_MS) {
        const day = isoDay(ms);
        let spend = 0;
        let impressions = 0;
        let clicks = 0;
        let reach = 0;
        let purchases = 0;
        let leads = 0;
        const campaigns: AdDailyRow[] = [];
        for (const campaign of SANDBOX_CAMPAIGNS) {
          const seed = createHash('sha256').update(`${accessToken}|${campaign.id}|${day}`).digest();
          // A campaign that did not run that day has no row, as a platform reports none.
          if ((seed[0] as number) % 7 === 0) continue;
          const base = currency === 'VND' ? 50_000 + (seed[1] as number) * 2_000 : 500 + (seed[1] as number) * 20;
          const units = base + (day >= unsettledFrom ? drift : 0);
          const shown = 800 + (seed[2] as number) * 40 + Math.floor(units / (currency === 'VND' ? 100 : 1));
          const clicked = Math.floor(shown / 30) + ((seed[3] as number) % 9);
          const people = Math.floor(shown * 0.6);
          const bought = (seed[4] as number) % 4;
          const generated = (seed[5] as number) % 6;
          campaigns.push({
            level: 'campaign',
            externalObjectId: campaign.id,
            objectName: campaign.name,
            day,
            spend: money(units, currency),
            impressions: shown,
            clicks: clicked,
            reach: people,
            results: { purchase: String(bought), lead: String(generated) },
          });
          spend += units;
          impressions += shown;
          clicks += clicked;
          // The people reached in a day overlap between campaigns, so the account's count is less than their sum.
          reach += Math.floor(people * 0.85);
          purchases += bought;
          leads += generated;
        }
        if (campaigns.length === 0) continue;
        rows.push({
          level: 'account',
          externalObjectId: externalAccountId,
          objectName: `Sandbox ads ${currency}`,
          day,
          spend: money(spend, currency),
          impressions,
          clicks,
          reach,
          results: { purchase: String(purchases), lead: String(leads) },
        });
        rows.push(...campaigns);
      }
      return rows;
    },
    async listInvoices(secret: string, externalAccountId: string, range: { fromMonth: string; toMonth: string }): Promise<AdPlatformInvoice[]> {
      const { accessToken, currency, key } = parseSecret(secret);
      if (externalAccountId !== accountIdOf(key)) throw new Error('sandbox ad platform: unknown account');
      if (!MONTH.test(range.fromMonth) || !MONTH.test(range.toMonth) || range.fromMonth > range.toMonth) {
        throw new Error('sandbox ad platform: invalid month range');
      }
      const todayMonth = todayIn(SANDBOX_TIME_ZONES[currency], now()).slice(0, 7);
      const lastCompletedMonth = shiftMonth(todayMonth, -1);
      const endMonth = range.toMonth < lastCompletedMonth ? range.toMonth : lastCompletedMonth;
      if (endMonth < SANDBOX_FIRST_MONTH || endMonth < range.fromMonth) return [];
      const trailingStart = shiftMonth(endMonth, -(SANDBOX_MAX_INVOICE_MONTHS - 1));
      let cur = range.fromMonth;
      if (cur < SANDBOX_FIRST_MONTH) cur = SANDBOX_FIRST_MONTH;
      if (cur < trailingStart) cur = trailingStart;
      const out: AdPlatformInvoice[] = [];
      while (cur <= endMonth) {
        const seed = createHash('sha256').update(`${accessToken}|invoice|${cur}`).digest();
        const units = currency === 'VND' ? 1_500_000 + (seed[0] as number) * 50_000 : 15_000 + (seed[0] as number) * 500;
        const issueMonth = nextMonth(cur);
        out.push({
          externalInvoiceId: `sbx-inv-${cur}`,
          month: cur,
          issueDate: `${issueMonth}-01`,
          dueDate: `${issueMonth}-15`,
          amount: money(units, currency),
          currency,
          invoiceType: 'invoice',
          pdfUrl: null,
        });
        cur = issueMonth;
      }
      return out;
    },
  };
}
