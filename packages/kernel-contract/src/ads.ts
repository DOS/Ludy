// SPDX-License-Identifier: AGPL-3.0-only
// The ads module (issue #2217, plan docs/plan/ads.md, ADR-0040): the ad accounts an org connected and the daily spend and
// results their platforms report, read only. The inputs its commands and queries take and the views they return; the app
// reads the same types. Money is a decimal string, never a number (AGENTS.md); counts are whole numbers.
import { z } from 'zod';
import { AD_WRITABLE_PLATFORMS, zAdsBudget, zAdsCampaignPlan } from './ads-campaign.ts';
import { zAutopilotExpiresAt, zAutopilotMoney, zAutopilotRoas, zAutopilotShiftPct } from './ads-autopilot.ts';
import { zAdsManageSlot } from './ads-manage.ts';
import { zTimeZone } from './calendar.ts';
import { zAccountCode, zId, zLocalDate, zMoney } from './schemas.ts';

// An ad account's connection names its provider as a channel connection does (ADR-0025). Read providers are listed
// explicitly (kept equal to `@ludy/ad-platform` `AD_PLATFORM_PROVIDERS` by `ads-providers.test.ts`), alongside their
// write twins below, so a future Social provider whose id ends in `_ads` is not mistaken for an ad platform or hidden
// by Social screens (#2249).
export const AD_READ_PROVIDERS = ['sandbox_ads', 'meta_ads', 'google_ads', 'linkedin_ads', 'tiktok_ads', 'x_ads'] as const;
export type AdReadProviderId = (typeof AD_READ_PROVIDERS)[number];

// Running ads (ADR-0043, #2294, W0b): a second connection of an ad account, with its own sealed token, that can change campaigns. Its
// provider id is the read provider's own kind with a write twin: `metawrite_ads` beside `meta_ads`, `sandboxwrite_ads` beside `sandbox_ads`.
// A write connection is never an ad account of its own: it hangs off the account the read connection linked (`ad_account.write_connection_id`),
// and it never goes through `ads.account.link`. The readers (@ludy/ad-platform adPlatforms) never see these ids.
export const AD_WRITE_PROVIDERS = ['metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads'] as const;
export type AdWriteProviderId = (typeof AD_WRITE_PROVIDERS)[number];
export const isAdWriteProviderId = (provider: string): provider is AdWriteProviderId => (AD_WRITE_PROVIDERS as readonly string[]).includes(provider);

export const AD_PROVIDERS = [...AD_READ_PROVIDERS, ...AD_WRITE_PROVIDERS] as const;
export type AdProviderId = (typeof AD_PROVIDERS)[number];
export const isAdProviderId = (provider: string): provider is AdProviderId => (AD_PROVIDERS as readonly string[]).includes(provider);
// The read provider whose accounts a write provider's connections belong to.
export const READ_PROVIDER_OF_WRITE: Readonly<Record<AdWriteProviderId, string>> = {
  metawrite_ads: 'meta_ads',
  sandboxwrite_ads: 'sandbox_ads',
  googlewrite_ads: 'google_ads',
  tiktokwrite_ads: 'tiktok_ads',
  xwrite_ads: 'x_ads',
};
// The permissions that can change campaigns or the business behind them: a connection whose recorded scopes hold one is spend-capable.
export const ADS_SPEND_SCOPES = ['ads_management', 'business_management'] as const;

// Safe Meta Ads Manager billing link helper (#9890): accepts only strictly 1..32 ASCII digits
// (with an optional `act_` prefix) so malformed account IDs or URL/script payloads can never become a link.
export const META_ADS_BILLING_URL_BASE = 'https://adsmanager.facebook.com/ads/manager/account_settings/account_billing/';
const META_AD_ACCOUNT_DIGITS = /^(?:act_)?(\d{1,32})$/;

export function metaAdAccountNumericId(externalAccountId: string): string | null {
  const match = META_AD_ACCOUNT_DIGITS.exec(externalAccountId.trim());
  return match?.[1] ?? null;
}

export function metaAdAccountBillingUrl(externalAccountId: string): string | null {
  const digits = metaAdAccountNumericId(externalAccountId);
  if (!digits) return null;
  return `${META_ADS_BILLING_URL_BASE}?act=${digits}`;
}

// Months of history a first sync reads and the app keeps (plan section 2, owner answer Q4 of #2214).
export const ADS_BACKFILL_MONTHS = 13;
// The most rows one sync command takes, and so the most a job hands it per call (a month or so of a large account).
export const ADS_MAX_ROWS_PER_RUN = 20_000;
// The most days a summary spans.
export const ADS_SUMMARY_MAX_DAYS = 400;
// Meta ad attribution report bounds (#6825).
export const ADS_ATTRIBUTION_MAX_DAYS = 93;
export const ADS_ATTRIBUTION_CAMPAIGNS_DEFAULT = 20;
export const ADS_ATTRIBUTION_CAMPAIGNS_MAX = 50;
export const ADS_ATTRIBUTION_UNLINKED_ADS_MAX = 50;
// The most result keys a row carries.
export const ADS_RESULTS_MAX_KEYS = 50;
// A manual refresh of one account is refused when the last one is younger than this.
export const ADS_REQUEST_MIN_SECONDS = 60;
// Days the sync runs of an account are kept (the daily sweep prunes older ones).
export const ADS_SYNC_RUN_DAYS = 90;
// Days settled ads object state-read rows (ads.state:<launch>:<ms>) are kept in external_call;
// the newest settled row of each launch is always kept regardless of age (#3385, #3419).
export const ADS_STATE_READ_RETENTION_DAYS = 30;
// Default and maximum rows removed per ads.object.prune_state_reads command transaction (#3385).
export const ADS_STATE_READ_PRUNE_BATCH = 1000;
export const ADS_STATE_READ_PRUNE_MAX_BATCH = 5000;
// How a sync fails, as the channel layer types an error.
export const ADS_ERROR_KINDS = ['token_expired', 'permission', 'bad_request', 'rate_limited', 'transient', 'unknown'] as const;
export type AdsErrorKind = (typeof ADS_ERROR_KINDS)[number];
export const ADS_LEVELS = ['account', 'campaign'] as const;
export type AdsLevel = (typeof ADS_LEVELS)[number];
export const ADS_SANDBOX_CURRENCIES = ['VND', 'USD'] as const;

const zCurrency = z.string().regex(/^[A-Z]{3}$/);
// A spend as the platform reports it: a decimal string, at most six decimals.
const zSpend = z.string().regex(/^\d{1,16}(\.\d{1,6})?$/, 'non-negative decimal string');
const zCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
// An action's count as a decimal string.
const zResultCount = z.string().regex(/^\d{1,15}(\.\d{1,4})?$/, 'non-negative decimal string');
const zResults = z
  .record(z.string().min(1).max(100), zResultCount)
  .refine((r) => Object.keys(r).length <= ADS_RESULTS_MAX_KEYS, `at most ${ADS_RESULTS_MAX_KEYS} result keys`);

// One day of one object as an adapter reports it (@ludy/ad-platform AdDailyRow); the sync command checks the whole answer
// again, since an adapter's answer is external data.
export const zAdDailyRow = z.strictObject({
  level: z.enum(ADS_LEVELS),
  externalObjectId: z.string().min(1).max(200),
  objectName: z.string().max(300),
  day: zLocalDate,
  spend: zSpend,
  impressions: zCount,
  clicks: zCount,
  reach: zCount.nullable(),
  results: zResults,
});
export type AdDailyRowInput = z.infer<typeof zAdDailyRow>;

// An org owner or admin links a connection's ad account to a legal entity's books (the entity defaults to the org's).
export const zAdsAccountLink = z.strictObject({
  connectionId: zId,
  legalEntityId: zId.optional(),
  expenseAccountCode: zAccountCode.nullable().optional(),
  // A keyed hash of the platform user who granted the connection (@ludy/ad-platform platformUserHash), so the platform's data
  // deletion callback can find the accounts that person granted without the id being stored (plan section 9).
  // null: the platform did not name the person this time, so a hash kept from an earlier grant is dropped, not left to name someone
  // who did not grant this one. Left out: a link that says nothing of it (the sandbox, a link made again) keeps what is there.
  grantedByHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
});
export type AdsAccountLink = z.infer<typeof zAdsAccountLink>;

// The owner attaches a write connection (provider `metawrite_ads` or `sandboxwrite_ads`) to the ad account the read connection linked,
// while the org's switch is on (ADR-0043 point 3). grantedByHash as in zAdsAccountLink, kept apart from the read grant's.
export const zAdsAccountLinkWrite = z.strictObject({
  connectionId: zId,
  grantedByHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
});
export type AdsAccountLinkWrite = z.infer<typeof zAdsAccountLinkWrite>;

// An owner or admin deletes an account's stored figures and sync log (owner answer Q4 of #2214). A connected account reads its
// 13 months again; one whose connection is closed also loses its row.
export const zAdsAccountDeleteHistory = z.strictObject({ adAccountId: zId });
export type AdsAccountDeleteHistory = z.infer<typeof zAdsAccountDeleteHistory>;

export const zAdsAccountConfigure = z.strictObject({
  adAccountId: zId,
  legalEntityId: zId.optional(),
  // null clears it.
  expenseAccountCode: zAccountCode.nullable().optional(),
  resultKind: z.string().trim().min(1).max(100).nullable().optional(),
});
export type AdsAccountConfigure = z.infer<typeof zAdsAccountConfigure>;

// What a sync hands the command after it read a window: the account's own details (its currency and time zone, the
// platform's; the name stays the one the owner connected it under), the window it read, the day before which every day is final, and the rows. Every figure in the window that
// is not in the rows is removed (the platform no longer reports it).
export const zAdsSyncRecord = z.strictObject({
  adAccountId: zId,
  details: z.strictObject({ currency: zCurrency, timeZone: zTimeZone }),
  window: z.strictObject({ from: zLocalDate, to: zLocalDate }),
  // Days strictly before this are final; null: none is (a platform with no revision window reports none settled).
  settleBefore: zLocalDate.nullable(),
  rows: z.array(zAdDailyRow).max(ADS_MAX_ROWS_PER_RUN),
});
export type AdsSyncRecord = z.infer<typeof zAdsSyncRecord>;

export const zAdsSyncFailure = z.strictObject({
  adAccountId: zId,
  errorKind: z.enum(ADS_ERROR_KINDS),
  // The platform's error code, never its message (a message may carry a token or a name).
  errorCode: z.string().max(100).optional(),
  retryAt: z.iso.datetime({ offset: true }).optional(),
  window: z.strictObject({ from: zLocalDate, to: zLocalDate }).optional(),
});
export type AdsSyncFailure = z.infer<typeof zAdsSyncFailure>;

// Running ads (ADR-0043, #2294): the spend caps, in the currency's own units as a decimal string above zero, never a number. A
// cap is set or raised by a proposal and lowered directly.
export const ADS_CAP_SCOPES = ['org', 'account'] as const;
export const ADS_CAP_PERIODS = ['daily', 'monthly'] as const;
const zCapAmount = z.string().regex(/^(?!0+(\.0+)?$)\d{1,15}(\.\d{1,2})?$/, 'a decimal above zero');
// A currency code of ISO 4217, from the platform's own list when available (a typo such as VDN is refused before it is a cap).
// React Native Hermes on Android does not expose `Intl.supportedValuesOf`, so guard it to avoid crashing at module load.
export function resolveSupportedIsoCurrencies(
  intlObj: { supportedValuesOf?: ((key: 'currency') => string[]) | undefined } | null | undefined,
): ReadonlySet<string> | null {
  if (!intlObj) return null;
  try {
    if (typeof intlObj.supportedValuesOf !== 'function') return null;
    const values = intlObj.supportedValuesOf('currency');
    return Array.isArray(values) && values.length > 0 ? new Set(values) : null;
  } catch {
    return null;
  }
}

const ISO_CURRENCIES: ReadonlySet<string> | null = resolveSupportedIsoCurrencies(typeof Intl !== 'undefined' ? Intl : undefined);
const zCapCurrency = zCurrency.refine((code) => (ISO_CURRENCIES ? ISO_CURRENCIES.has(code) : true), 'an ISO 4217 currency code');
// An org cap names no account, an account cap names one.
const capNamesAccount = (c: { scope: 'org' | 'account'; adAccountId?: string | undefined }) => (c.scope === 'org') === (c.adAccountId === undefined);
const capNamesAccountIssue = { message: 'an org cap names no account, an account cap names one', path: ['adAccountId'] };
// What a person asks for when setting or raising a cap (the proposal's request) ...
export const zAdsCapRequest = z
  .strictObject({ scope: z.enum(ADS_CAP_SCOPES), adAccountId: zId.optional(), period: z.enum(ADS_CAP_PERIODS), amount: zCapAmount, currency: zCapCurrency })
  .refine(capNamesAccount, capNamesAccountIssue);
export type AdsCapRequest = z.infer<typeof zAdsCapRequest>;
// ... and what lowering one takes: the currency is the cap's own.
export const zAdsCapLower = z
  .strictObject({ scope: z.enum(ADS_CAP_SCOPES), adAccountId: zId.optional(), period: z.enum(ADS_CAP_PERIODS), amount: zCapAmount })
  .refine(capNamesAccount, capNamesAccountIssue);
export type AdsCapLower = z.infer<typeof zAdsCapLower>;
// The same with the idempotency key of the API call.
export const zAdsCapLowerCall = z
  .strictObject({ scope: z.enum(ADS_CAP_SCOPES), adAccountId: zId.optional(), period: z.enum(ADS_CAP_PERIODS), amount: zCapAmount, idempotencyKey: zId })
  .refine(capNamesAccount, capNamesAccountIssue);

// The proposals that open the way to spend (ADR-0043 point 1): their kinds (the Inbox item's kind) and the payload each stores,
// which the target command reads back on approval. The names are display copies; the ids and amounts are the change.
export const ADS_WRITE_ENABLE_COMMAND = 'ads.write.enable';
export const ADS_ACCOUNT_ENABLE_COMMAND = 'ads.account.enable_write';
export const ADS_CAP_SET_COMMAND = 'ads.cap.set';
export const ADS_LAUNCHES_UNBLOCK_COMMAND = 'ads.launches.unblock';
export const ADS_PROPOSAL_KIND_PREFIX = 'ads.';
export const ADS_WRITE_ENABLE_KIND = 'ads.write_enable';
export const ADS_ACCOUNT_ENABLE_KIND = 'ads.account_enable';
export const ADS_CAP_SET_KIND = 'ads.cap_set';
export const ADS_LAUNCHES_UNBLOCK_KIND = 'ads.launches_unblock';
export const zAdsWriteEnablePayload = z.strictObject({});
export const zAdsAccountEnablePayload = z.strictObject({
  adAccountId: zId,
  adAccountName: z.string().max(200),
  // The moment of the last change of the org switches when the request was made (as text, with its microseconds): the approval
  // refuses when the switches changed since, so an org-level stop made after the request is not undone even if reopened later.
  // Optional so proposals created before this field was added still parse.
  settingUpdatedAt: z.string().min(1).max(64).optional(),
});
export const zAdsCapSetPayload = z
  .strictObject({
    scope: z.enum(ADS_CAP_SCOPES),
    adAccountId: zId.optional(),
    adAccountName: z.string().max(200).optional(),
    period: z.enum(ADS_CAP_PERIODS),
    amount: zCapAmount,
    currency: zCapCurrency,
    // The cap in force when it was asked for, for the approver to compare with; null when there was none.
    previous: z.string().nullable(),
    // The id of that cap row (null when none was in force; optional so older proposals still parse): compared at approval so
    // lowering and raising back to the same amount still detects a newer cap.
    previousId: zId.nullable().optional(),
    previousCurrency: z.string().nullable(),
  })
  .refine(capNamesAccount, capNamesAccountIssue);
// The moment of the last change of the switches when launches were blocked (as text, with its microseconds): the approval
// refuses when they changed since, so a stop made after the request is not undone by it.
export const zAdsLaunchesUnblockPayload = z.strictObject({ blockedSince: z.string().min(1).max(64) });

// The longest Facebook Page name a plan's card carries (#3344), in characters, after it is cut to one plain line.
export const ADS_PAGE_NAME_MAX = 200;
// A pending or decided proposal of this kind as the screens show it: what it changes, in one shape.
export const zAdsChange = z.discriminatedUnion('change', [
  z.object({ change: z.literal('write_enable') }),
  z.object({ change: z.literal('account_enable'), adAccountId: zId, adAccountName: z.string() }),
  z.object({
    change: z.literal('cap_set'),
    scope: z.enum(ADS_CAP_SCOPES),
    adAccountId: zId.nullable(),
    adAccountName: z.string().nullable(),
    period: z.enum(ADS_CAP_PERIODS),
    amount: z.string(),
    currency: zCurrency,
    previous: z.string().nullable(),
    previousCurrency: z.string().nullable(),
  }),
  z.object({ change: z.literal('launches_unblock') }),
  // A drafted campaign to run (W1, #2295): the whole plan and the largest amount it can spend, which is what the approver signs.
  z.object({
    change: z.literal('campaign_launch'),
    draftId: zId,
    adAccountId: zId,
    adAccountName: z.string(),
    amount: z.string(),
    currency: zCurrency,
    days: z.number().int(),
    plan: zAdsCampaignPlan,
    // Who wrote the plan and which fields the AI coworker drafted and nobody has changed since: AI output is tainted, and the card says it (DESIGN.md 2).
    origin: z.enum(['human', 'ai']),
    aiFields: z.array(z.string().max(64)),
    // The display name of the Facebook Page the plan runs as (#3344), read by the server when the card is read: the org's own active Page connection only,
    // one plain line (capped at ADS_PAGE_NAME_MAX code points, up to 2x UTF-16 code units), never a token or the platform's id. null when the plan names no
    // Page or the connection is not an active Page of the org; absent from a server that does not send it yet. Either way the card keeps its general words.
    // The Page's own words: data, never an instruction.
    pageName: z.string().max(ADS_PAGE_NAME_MAX * 2).nullable().optional(),
  }),
  // What can start or raise spend on a running ad (W4, #3835): the largest amount the launch can spend with the change is what the approver signs.
  z.object({
    change: z.literal('object_resume'),
    launchId: zId,
    adAccountId: zId,
    adAccountName: z.string(),
    campaignName: z.string(),
    slot: zAdsManageSlot,
    objectName: z.string(),
    currency: zCurrency,
    dailyBudget: z.string(),
    endOn: z.string(),
    amount: z.string(),
    previousAmount: z.string(),
  }),
  z.object({
    change: z.literal('budget_raise'),
    launchId: zId,
    adAccountId: zId,
    adAccountName: z.string(),
    campaignName: z.string(),
    currency: zCurrency,
    fromBudget: z.string(),
    toBudget: z.string(),
    endOn: z.string(),
    amount: z.string(),
    previousAmount: z.string(),
  }),
  z.object({
    change: z.literal('schedule_extend'),
    launchId: zId,
    adAccountId: zId,
    adAccountName: z.string(),
    campaignName: z.string(),
    currency: zCurrency,
    dailyBudget: z.string(),
    fromEndOn: z.string(),
    toEndOn: z.string(),
    amount: z.string(),
    previousAmount: z.string(),
  }),
  z.object({
    change: z.literal('autopilot_policy'),
    adAccountId: zId,
    adAccountName: z.string(),
    currency: zCurrency,
    resultKind: z.string(),
    weeklyCap: z.string(),
    monthlyCap: z.string(),
    targetCpa: z.string().nullable(),
    targetRoas: z.string().nullable(),
    maxZeroResultSpend: z.string(),
    autoPauseEnabled: z.boolean(),
    autoRebalanceEnabled: z.boolean(),
    maxShiftPct: z.string(),
    expiresAt: z.string().nullable(),
  }),
]);
export type AdsChange = z.infer<typeof zAdsChange>;
// `canLaunch` (#3675) is asked for a plan to launch only (null for every other request): whether this deployment has a launch writer for the plan's ad account, so the card
// never promises a launch the server will not make (ADS_LIVE_LAUNCH off, as a public deployment must have it, leaves an approved plan queued with its amount held and nothing created).
// It holds no secret and no provider id.
export const zAdsProposalView = z.object({
  change: zAdsChange.nullable(),
  canLaunch: z.boolean().nullable(),
  platform: z.enum(AD_WRITABLE_PLATFORMS).nullable().optional(),
});
export type AdsProposalView = z.infer<typeof zAdsProposalView>;

// Asking for one of those changes (the API call: owners for switches and caps, owners and admins for launches and running-ad
// changes; it makes a proposal in the Inbox, never the change).
export const zAdsChangeRequest = z.discriminatedUnion('change', [
  z.strictObject({ change: z.literal('write_enable'), idempotencyKey: zId }),
  z.strictObject({ change: z.literal('account_enable'), adAccountId: zId, idempotencyKey: zId }),
  z
    .strictObject({
      change: z.literal('cap_set'),
      scope: z.enum(ADS_CAP_SCOPES),
      adAccountId: zId.optional(),
      period: z.enum(ADS_CAP_PERIODS),
      amount: zCapAmount,
      currency: zCapCurrency,
      idempotencyKey: zId,
    })
    .refine(capNamesAccount, capNamesAccountIssue),
  z.strictObject({ change: z.literal('launches_unblock'), idempotencyKey: zId }),
  z.strictObject({ change: z.literal('campaign_launch'), draftId: zId, idempotencyKey: zId }),
  // Resuming a paused object, raising a daily budget and extending a schedule (W4, #3835): each is a proposal approved like a launch.
  z.strictObject({ change: z.literal('object_resume'), launchId: zId, slot: zAdsManageSlot, idempotencyKey: zId }),
  z.strictObject({ change: z.literal('budget_raise'), launchId: zId, dailyBudget: zAdsBudget, idempotencyKey: zId }),
  z.strictObject({ change: z.literal('schedule_extend'), launchId: zId, endOn: zLocalDate, idempotencyKey: zId }),
  // Activating or updating Uy Autopilot standing guardrail policy (Wave K4, #13209): R3 proposal approved like a spend cap.
  z.strictObject({
    change: z.literal('autopilot_policy'),
    adAccountId: zId,
    weeklyCap: zAutopilotMoney,
    monthlyCap: zAutopilotMoney,
    targetCpa: zAutopilotMoney.nullable().optional(),
    targetRoas: zAutopilotRoas.nullable().optional(),
    maxZeroResultSpend: zAutopilotMoney,
    autoPauseEnabled: z.boolean().default(true),
    autoRebalanceEnabled: z.boolean().default(false),
    maxShiftPct: zAutopilotShiftPct.default('20'),
    expiresAt: zAutopilotExpiresAt.nullable().optional(),
    idempotencyKey: zId,
  }),
]);
export type AdsChangeRequest = z.infer<typeof zAdsChangeRequest>;

export const zAdsCapView = z.object({
  scope: z.enum(ADS_CAP_SCOPES),
  adAccountId: zId.nullable(),
  period: z.enum(ADS_CAP_PERIODS),
  amount: z.string(),
  currency: zCurrency,
  setBy: zId,
  setAt: z.string(),
});
export type AdsCapView = z.infer<typeof zAdsCapView>;

// The committed spend of one account's month (#3297, plan docs/plan/ads-write.md sections 3.3 and 8): what the launches that still commit can spend in the month
// (each one's daily budget times its days in it, the lock's own sum), the monthly cap in force and the room left, for the account (its cap against its own
// launches) and for the org (its cap against every launch of the currency), as decimal strings in the account's currency, never numbers and never converted.
// `cap` and `left` are null when that scope has no monthly cap; `left` is below zero when a cap was lowered under what is committed. `hasCap` is whether any cap,
// daily or monthly, the account's or the org's, is in force in the currency: none means every launch is refused until one is set. Owners and admins read it.
export const zAdsCommittedInput = z.strictObject({ adAccountId: zId, month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'a month as YYYY-MM') });
export type AdsCommittedInput = z.infer<typeof zAdsCommittedInput>;
export const zAdsCommittedLine = z.object({ committed: z.string(), cap: z.string().nullable(), left: z.string().nullable() });
export type AdsCommittedLine = z.infer<typeof zAdsCommittedLine>;
export const zAdsCommitted = z.object({
  adAccountId: zId,
  month: z.string(),
  currency: zCurrency,
  hasCap: z.boolean(),
  // A cap of the org or of this account is in another currency than the account's: local validation refuses every launch (`cap_currency`) until they match.
  capCurrencyMismatch: z.boolean(),
  account: zAdsCommittedLine,
  org: zAdsCommittedLine,
});
export type AdsCommitted = z.infer<typeof zAdsCommitted>;

// The removal of the app's permissions at the platform after a connection that runs ads was closed (W2-1, #2296, ADR-0043 point 4): still being tried
// ("pending": Ludy holds a sealed copy of the token for that alone, for at most 7 days) or given up ("gave_up": the copy is gone and the person removes the
// app in the platform's settings by hand). Ids, states and counts; never a token.
export const zAdsTokenRevokeView = z.object({
  id: zId,
  adAccountId: zId.nullable(),
  accountName: z.string().nullable(),
  provider: z.string(),
  externalAccountId: z.string(),
  kind: z.enum(['write', 'read_spend']),
  state: z.enum(['pending', 'gave_up']),
  giveUp: z.enum(['attempts', 'age', 'unrevocable']).nullable(),
  attempts: z.number().int(),
  nextAttemptAt: z.string().nullable(),
  lastErrorKind: z.enum(['rate_limited', 'transient', 'permission', 'bad_request', 'unknown']).nullable(),
  createdAt: z.string(),
});
export type AdsTokenRevokeView = z.infer<typeof zAdsTokenRevokeView>;

// The switches of running ads and the current caps (owners and admins read them).
export const zAdsWriteState = z.object({
  writeEnabled: z.boolean(),
  launchesBlocked: z.boolean(),
  updatedAt: z.string().nullable(),
  caps: z.array(zAdsCapView),
  // The requests waiting in the Inbox for approval, newest first (the card says so and links to them).
  pending: z.array(z.object({ proposalId: zId, change: zAdsChange, requestedAt: z.string() })),
  // The removals of the app's permissions at the platform still being tried, and the ones given up in the last 30 days, newest first.
  tokenRevokes: z.array(zAdsTokenRevokeView),
});
export type AdsWriteState = z.infer<typeof zAdsWriteState>;

// The deterministic flags of the Ads screen (#2378, owners and admins: they show spend): where the month's spend is heading against a cap,
// a day that spent far more than its share of a cap, and a campaign whose cost per result jumped. Each carries the numbers it is based on,
// as decimal strings in its own currency (never converted); nothing is moved or changed by a flag.
const zFlagScope = z.enum(['org', 'account']);
export const zAdsFlag = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pace'),
    scope: zFlagScope,
    adAccountId: zId.nullable(),
    accountName: z.string().nullable(),
    currency: zCurrency,
    cap: z.string(),
    spent: z.string(),
    projected: z.string(),
    elapsedDays: z.number().int(),
    daysInMonth: z.number().int(),
    // The first day of the month the pace is about, in the ad account's own time zone (an org flag takes the first judged account's): the key of the month, so a reader in another calendar never names a different month.
    month: zLocalDate,
    // The accounts of the cap's currency that were left out because they have not read yesterday yet (an org flag is about the others).
    skippedAccounts: z.number().int(),
  }),
  z.object({
    kind: z.literal('day'),
    scope: zFlagScope,
    adAccountId: zId.nullable(),
    accountName: z.string().nullable(),
    currency: zCurrency,
    period: z.enum(ADS_CAP_PERIODS),
    cap: z.string(),
    share: z.string(),
    day: zLocalDate,
    spend: z.string(),
    ratio: z.string(),
    skippedAccounts: z.number().int(),
  }),
  z.object({
    kind: z.literal('cpr'),
    adAccountId: zId,
    accountName: z.string(),
    campaignId: z.string(),
    campaignName: z.string(),
    currency: zCurrency,
    day: zLocalDate,
    recentCost: z.string(),
    medianCost: z.string(),
    ratio: z.string(),
    recentResults: z.string(),
    historyDays: z.number().int(),
  }),
]);
export type AdsFlag = z.infer<typeof zAdsFlag>;

// The thresholds of those flags, an org setting (#2378, owners and admins). Each is `null` until the org sets it, and the default
// applies then; the bounds are the database's own checks. A factor is a ratio above 1 and at most 10 with at most two decimals, a string
// (decimal arithmetic compares it exactly, never as a JS number).
export const ADS_FLAG_FACTOR = /^(?:1\.(?:0[1-9]|[1-9]\d?)|[2-9](?:\.\d{1,2})?|10(?:\.0{1,2})?)$/;
const zFlagFactor = z.string().regex(ADS_FLAG_FACTOR, 'a ratio above 1 and at most 10');
export const zAdsFlagSetting = z.strictObject({
  // Days of the month that must be over before the pace is judged against a cap.
  paceMinDays: z.number().int().min(1).max(15).nullable(),
  // A day flags above this many times its share of a cap.
  dayFactor: zFlagFactor.nullable(),
  // A campaign's cost per result over the last 3 days flags above this many times its median of the 14 days before.
  cprFactor: zFlagFactor.nullable(),
  // The least results in the last 3 days, and the least days with results in the history, for that rule to judge a campaign.
  cprMinResults: z.number().int().min(1).max(100000).nullable(),
  cprMinHistoryDays: z.number().int().min(3).max(14).nullable(),
});
export type AdsFlagSetting = z.infer<typeof zAdsFlagSetting>;
// The same with the idempotency key of the API call: every threshold is sent, and a `null` goes back to the default.
export const zAdsFlagSettingCall = zAdsFlagSetting.extend({ idempotencyKey: zId });
// What the org has set and the defaults it gets for the rest, so the screen shows both without carrying the numbers itself.
export const zAdsFlagSettings = z.object({
  set: zAdsFlagSetting,
  defaults: z.object({ paceMinDays: z.number().int(), dayFactor: z.string(), cprFactor: z.string(), cprMinResults: z.number().int(), cprMinHistoryDays: z.number().int() }),
  setAt: z.string().nullable(),
});
export type AdsFlagSettings = z.infer<typeof zAdsFlagSettings>;

export const zAdsSummaryInput =z.strictObject({ adAccountId: zId, from: zLocalDate, to: zLocalDate });
export type AdsSummaryInput = z.infer<typeof zAdsSummaryInput>;

export const ADS_MANAGED_SPEND_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
export const zAdsManagedSpendMonth = z.string().regex(ADS_MANAGED_SPEND_MONTH_PATTERN);

export const zAdsManagedSpendInput = z.strictObject({
  month: zAdsManagedSpendMonth.optional(),
  adAccountId: zId.optional(),
});
export type AdsManagedSpendInput = z.infer<typeof zAdsManagedSpendInput>;

export const zAdsManagedSpendCurrency = z.object({
  currency: z.string(),
  ludyManagedSpend: z.string(),
  externalSpend: z.string(),
  totalSpend: z.string(),
  managedCampaignCount: z.number().int().nonnegative(),
  externalCampaignCount: z.number().int().nonnegative(),
});
export type AdsManagedSpendCurrency = z.infer<typeof zAdsManagedSpendCurrency>;

export const zAdsManagedSpendSummary = z.object({
  month: zAdsManagedSpendMonth,
  currencies: z.array(zAdsManagedSpendCurrency),
});
export type AdsManagedSpendSummary = z.infer<typeof zAdsManagedSpendSummary>;

export const zAdAccountView = z.object({
  id: zId,
  connectionId: zId,
  connectionStatus: z.enum(['active', 'expired', 'revoked', 'error']),
  // When the connection stopped being active, and why in one word: a paused account's screen says so and offers to connect it
  // again (null while the connection is active). The platform refused the token, or the member who connected it left, or an
  // owner or admin disconnected it, or the platform asked for its data to be deleted, or running ads was switched off while the
  // token could also change campaigns (`spend_scopes`: it was closed and dropped, and the owner reconnects it for reading).
  pausedSince: z.string().nullable(),
  pausedReason: z.enum(['token_expired', 'owner_left', 'disconnected', 'platform_deletion', 'spend_scopes', 'other']).nullable(),
  // When an active connection's refresh token has a known expiry (a Google Cloud consent screen still in Testing mode issues
  // refresh tokens that expire after 7 days; #2220): the screen warns before the connection stops. Null when the token does not
  // report a refresh expiry or the connection is not active.
  connectionExpiresAt: z.string().nullable(),
  // An owner enabled this account for running ads (ADR-0043). It does not yet mean ads can run: the org switch and a token that
  // can change campaigns (the write connection below) are needed too.
  writeEnabled: z.boolean(),
  // The write connection of this account (W0b): its status, or null when the account has none (it is read only). `canRunAds` is a
  // live write connection: the screen says "can run ads" for it and "read only" for the rest.
  writeConnectionStatus: z.enum(['active', 'expired', 'revoked', 'error']).nullable(),
  canRunAds: z.boolean(),
  // The permissions the connection's token holds beyond reading ad reports (empty for the sandbox and for a token that holds
  // only ads_read): the screen says when it can do more than read.
  extraScopes: z.array(z.string()),
  provider: z.string(),
  name: z.string(),
  // The platform's, from the first sync: null before it.
  currency: z.string().nullable(),
  timeZone: z.string().nullable(),
  legalEntityId: zId,
  expenseAccountCode: z.string().nullable(),
  resultKind: z.string().nullable(),
  // The result keys the platform's adapter offers; empty when this deployment has none for the provider.
  resultKinds: z.array(z.string()),
  backfillFrom: zLocalDate,
  settledThrough: zLocalDate.nullable(),
  syncedThrough: zLocalDate.nullable(),
  lastRunAt: z.string().nullable(),
  lastErrorKind: z.enum(ADS_ERROR_KINDS).nullable(),
  nextRunAt: z.string().nullable(),
});
export type AdAccountView = z.infer<typeof zAdAccountView>;
// Keeping read (ADR-0053, #3361): ad accounts (ids and state only, owner/admin) to disconnect, disable write, or delete history while Ads is off.
export const zAdAccountLiveView = z.object({
  id: zId,
  provider: z.string(),
  connectionStatus: z.enum(['active', 'expired', 'revoked', 'error']),
  writeEnabled: z.boolean(),
  writeConnectionStatus: z.enum(['active', 'expired', 'revoked', 'error']).nullable(),
  canRunAds: z.boolean(),
});
export type AdAccountLiveView = z.infer<typeof zAdAccountLiveView>;

// What a stretch of days adds up to: spend in the account's currency, whole counts, the count of the chosen result and the
// cost per result (spend over results, null when there is no result). Reach is not here: it is not additive.
export const zAdsMetric = z.object({
  spend: zMoney,
  impressions: z.number(),
  clicks: z.number(),
  results: z.string().nullable(),
  costPerResult: z.string().nullable(),
});
export type AdsMetric = z.infer<typeof zAdsMetric>;

export const zAdsSummary = z.object({
  adAccountId: zId,
  currency: z.string().nullable(),
  timeZone: z.string().nullable(),
  resultKind: z.string().nullable(),
  from: zLocalDate,
  to: zLocalDate,
  total: zAdsMetric,
  months: z.array(zAdsMetric.extend({ month: z.string().regex(/^\d{4}-\d{2}$/) })),
  campaigns: z.array(zAdsMetric.extend({ externalObjectId: z.string(), name: z.string() })),
  days: z.array(zAdsMetric.extend({ day: zLocalDate, reach: z.number().nullable(), settled: z.boolean() })),
  settledThrough: zLocalDate.nullable(),
  syncedThrough: zLocalDate.nullable(),
});
export type AdsSummary = z.infer<typeof zAdsSummary>;

export const zAdsSyncRunView = z.object({
  id: zId,
  status: z.enum(['ok', 'failed']),
  windowFrom: zLocalDate.nullable(),
  windowTo: zLocalDate.nullable(),
  rowsWritten: z.number(),
  errorKind: z.enum(ADS_ERROR_KINDS).nullable(),
  errorCode: z.string().nullable(),
  retryAt: z.string().nullable(),
  startedAt: z.string(),
});
export type AdsSyncRunView = z.infer<typeof zAdsSyncRunView>;

// The deterministic weekly comparison note on the Ads screen (#2220, plan section 9): for each currency the org's synced ad
// accounts report in (currencies are never added or compared across each other), the last 7 completed days vs the 7 days before,
// broken down by platform and naming the campaign whose spend moved the most. Read only; no model is called.
export const zAdsWeeklyPlatformNote = z.object({
  provider: z.string(),
  accountCount: z.number().int(),
  recentSpend: zMoney,
  priorSpend: zMoney,
  spendDelta: z.string(),
  resultKind: z.string().nullable(),
  recentResults: z.string().nullable(),
  priorResults: z.string().nullable(),
  recentCostPerResult: z.string().nullable(),
  priorCostPerResult: z.string().nullable(),
  cprDelta: z.string().nullable(),
});
export type AdsWeeklyPlatformNote = z.infer<typeof zAdsWeeklyPlatformNote>;

export const zAdsWeeklyCampaignMove = z.object({
  adAccountId: zId,
  accountName: z.string(),
  provider: z.string(),
  externalObjectId: z.string(),
  campaignName: z.string(),
  recentSpend: zMoney,
  priorSpend: zMoney,
  spendDelta: z.string(),
});
export type AdsWeeklyCampaignMove = z.infer<typeof zAdsWeeklyCampaignMove>;

export const zAdsWeeklyNote = z.object({
  currency: zCurrency,
  recentFrom: zLocalDate,
  recentTo: zLocalDate,
  priorFrom: zLocalDate,
  priorTo: zLocalDate,
  recentSpend: zMoney,
  priorSpend: zMoney,
  spendDelta: z.string(),
  platforms: z.array(zAdsWeeklyPlatformNote),
  topMover: zAdsWeeklyCampaignMove.nullable(),
  skippedAccounts: z.number().int(),
});
export type AdsWeeklyNote = z.infer<typeof zAdsWeeklyNote>;

export const zAdsAttributionInput = z.strictObject({
  adAccountId: zId.optional().describe('Optional Meta ad account id (from `ludy_ads_spend`) to filter campaigns by.'),
  from: zLocalDate.optional().describe('First day (YYYY-MM-DD, Vietnam calendar day, inclusive). Default: 29 days before `to`.'),
  to: zLocalDate.optional().describe('Last day (YYYY-MM-DD, Vietnam calendar day, inclusive). Default: today in Vietnam (Asia/Ho_Chi_Minh).'),
  limit: z.number().int().min(1).max(ADS_ATTRIBUTION_CAMPAIGNS_MAX).default(ADS_ATTRIBUTION_CAMPAIGNS_DEFAULT),
});
export type AdsAttributionInput = z.infer<typeof zAdsAttributionInput>;

export interface AdsAttributionCampaign {
  adAccountId: string;
  adAccountName: string;
  launchId: string | null;
  campaignExternalId: string;
  campaignName: string;
  currency: string | null;
  spend: string;
  conversations: number;
  wonDeals: number;
  wonAmount: string;
  costPerConversation: string | null;
  costPerWonDeal: string | null;
}

export interface AdsAttributionUnlinkedAd {
  referralAdId: string;
  conversations: number;
  wonDeals: number;
  wonAmount: string;
}

export interface AdsAttributionReport {
  from: string;
  to: string;
  crmAvailable: boolean;
  wonAmountCurrency: string;
  campaigns: AdsAttributionCampaign[];
  truncated: boolean;
  unlinkedAds: AdsAttributionUnlinkedAd[];
  unlinkedAdsTruncated: boolean;
  tainted: true;
}

// Platform-issued monthly billing invoices per ad account (Ads slice D, #6735).
export const ADS_INVOICE_TYPES = ['invoice', 'credit_memo'] as const;
export type AdInvoiceType = (typeof ADS_INVOICE_TYPES)[number];
export const ADS_MAX_INVOICES_PER_RUN = 500;
const zInvoiceMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');
const zInvoiceAmount = z.string().regex(/^-?\d{1,16}(\.\d{1,6})?$/, 'decimal string');
const zInvoicePdfUrl = z
  .string()
  .max(2000)
  .refine((u) => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '';
    } catch {
      return false;
    }
  }, 'https URL without embedded credentials');

export const zAdInvoiceInput = z.strictObject({
  externalInvoiceId: z.string().min(1).max(200),
  month: zInvoiceMonth,
  issueDate: zLocalDate.nullable(),
  dueDate: zLocalDate.nullable(),
  amount: zInvoiceAmount,
  currency: zCurrency,
  invoiceType: z.enum(ADS_INVOICE_TYPES),
  pdfUrl: zInvoicePdfUrl.nullable(),
});
export type AdInvoiceInput = z.infer<typeof zAdInvoiceInput>;

export const zAdsSyncInvoicesRecord = z.strictObject({
  adAccountId: zId,
  invoices: z.array(zAdInvoiceInput).max(ADS_MAX_INVOICES_PER_RUN),
});
export type AdsSyncInvoicesRecord = z.infer<typeof zAdsSyncInvoicesRecord>;

export const zAdsInvoicesListInput = z.strictObject({
  adAccountId: zId,
  fromMonth: zInvoiceMonth.optional(),
  toMonth: zInvoiceMonth.optional(),
});
export type AdsInvoicesListInput = z.infer<typeof zAdsInvoicesListInput>;

export const zAdInvoiceView = z.strictObject({
  id: zId,
  adAccountId: zId,
  externalInvoiceId: z.string(),
  month: zInvoiceMonth,
  issueDate: zLocalDate.nullable(),
  dueDate: zLocalDate.nullable(),
  amount: zInvoiceAmount,
  currency: zCurrency,
  invoiceType: z.enum(ADS_INVOICE_TYPES),
  pdfUrl: zInvoicePdfUrl.nullable(),
  fileId: zId.nullable(),
  fetchedAt: z.string(),
});
export type AdInvoiceView = z.infer<typeof zAdInvoiceView>;

// What Accounting needs to propose the expense voucher of one stored platform invoice (cross-app deep linking Wave 1A-1, #9129;
// docs/plan/cross-app-deep-linking.md section 4.2). Read in the caller's transaction, so org RLS and le_scope apply: an invoice
// outside the caller's entities is ADS_INVOICE_NOT_FOUND, the same answer as a missing one. The amount is a positive decimal string;
// invoiceType says which side it posts on (a credit memo is stored with a negative total and read here as its absolute value);
// a zero-total invoice is ADS_INVOICE_AMOUNT_ZERO (422).
export const zAdsInvoicePostingSourceInput = z.strictObject({ adInvoiceId: zId });
export type AdsInvoicePostingSourceInput = z.infer<typeof zAdsInvoicePostingSourceInput>;

export const zAdInvoicePostingSource = z.strictObject({
  adInvoiceId: zId,
  adAccountId: zId,
  provider: z.string(),
  accountName: z.string(),
  legalEntityId: zId,
  externalInvoiceId: z.string(),
  month: zInvoiceMonth,
  issueDate: zLocalDate.nullable(),
  amount: z
    .string()
    .regex(/^\d{1,16}(\.\d{1,6})?$/, 'positive decimal string')
    .refine((v) => /[1-9]/.test(v), 'positive decimal string'),
  currency: zCurrency,
  invoiceType: z.enum(ADS_INVOICE_TYPES),
  expenseAccountCode: z.string().nullable(),
  fileId: zId.nullable(),
});
export type AdInvoicePostingSource = z.infer<typeof zAdInvoicePostingSource>;



